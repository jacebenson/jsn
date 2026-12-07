// Outcome tests for the global HTTP request budget (--timeout / JSN_HTTP_TIMEOUT).
//
// The contract is observable at the CLI boundary: a stalling instance must make
// the command give up at the configured budget with a network_error that names
// the budget, a bad value must be a usage error before any request is sent, and
// an unconfigured run must keep the built-in default.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

const execute = promisify(execFile);
const cli = fileURLToPath(new URL('../bin/jsn.js', import.meta.url));

/** A server that records the request and never answers. */
async function stallingServer() {
  const requests = [];
  const sockets = new Set();
  const server = http.createServer((request) => { requests.push(request.url); });
  server.on('connection', (socket) => { sockets.add(socket); socket.on('close', () => sockets.delete(socket)); });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    requests,
    close: () => new Promise((resolve) => { for (const socket of sockets) socket.destroy(); server.close(resolve); }),
  };
}

async function fixture() {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'jsn-http-timeout-'));
  const env = Object.fromEntries(Object.entries(process.env)
    .filter(([key]) => !key.startsWith('SN_') && !key.startsWith('SERVICENOW_') && !key.startsWith('JSN_HTTP_TIMEOUT')));
  Object.assign(env, {
    HOME: directory,
    XDG_CONFIG_HOME: directory,
    PATH: '',
    JSN_ALLOW_PLAINTEXT_CREDENTIAL_STORAGE: '1',
    JSN_NO_VERSION_CHECK: '1',
    JSN_NO_SKILL_CHECK: '1',
    JSN_NO_PROMPTS: '1',
    SN_USERNAME: 'fixture-user',
    SN_PASSWORD: 'fixture-password',
  });
  return { directory, env };
}

async function run(env, args) {
  const started = Date.now();
  let output;
  try {
    output = { ...await execute(process.execPath, [cli, ...args], { env, timeout: 20000 }), code: 0 };
  } catch (error) {
    output = error;
  }
  return { ...output, elapsedMs: Date.now() - started };
}

describe('stalling requests respect the configured budget', { concurrency: true }, () => {
  it('--timeout bounds the request and the error names the budget and the knob', async () => {
    const server = await stallingServer();
    const { env } = await fixture();
    try {
      const result = await run(env, ['records', 'list', '--table', 'incident', '--instance', server.url, '--timeout', '1', '--json']);
      assert.notEqual(result.code, 0, 'a stalled request must not exit 0');
      const payload = JSON.parse(result.stdout);
      assert.equal(payload.ok, false);
      assert.equal(payload.code, 'network_error');
      assert.match(payload.error, /did not answer within 1s/);
      assert.match(payload.hint, /--timeout/);
      assert.match(payload.hint, /JSN_HTTP_TIMEOUT/);
      assert.ok(result.elapsedMs < 15000, `took ${result.elapsedMs}ms; the 1s budget was not applied`);
      assert.ok(server.requests.length > 0, 'the request must actually reach the instance');
    } finally {
      await server.close();
    }
  });

  it('JSN_HTTP_TIMEOUT bounds the request when no flag is passed', async () => {
    const server = await stallingServer();
    const { env } = await fixture();
    try {
      const result = await run({ ...env, JSN_HTTP_TIMEOUT: '1' }, ['records', 'list', '--table', 'incident', '--instance', server.url, '--json']);
      assert.notEqual(result.code, 0);
      assert.match(JSON.parse(result.stdout).error, /did not answer within 1s/);
      assert.ok(result.elapsedMs < 15000, `took ${result.elapsedMs}ms; the env budget was not applied`);
    } finally {
      await server.close();
    }
  });

  it('the flag wins over the environment', async () => {
    const server = await stallingServer();
    const { env } = await fixture();
    try {
      const result = await run({ ...env, JSN_HTTP_TIMEOUT: '30' }, ['records', 'list', '--table', 'incident', '--instance', server.url, '--timeout', '1', '--json']);
      assert.match(JSON.parse(result.stdout).error, /did not answer within 1s/);
      assert.ok(result.elapsedMs < 15000, `took ${result.elapsedMs}ms; the flag did not override the env`);
    } finally {
      await server.close();
    }
  });
});

it('a bad budget is a usage error before any request is sent', async () => {
  const server = await stallingServer();
  const { env } = await fixture();
  try {
    await Promise.all(['abc', '0', '-5', '1.5'].map(async (bad) => {
      const [flagged, fromEnv] = await Promise.all([
        run(env, ['records', 'list', '--table', 'incident', '--instance', server.url, '--timeout', bad, '--json']),
        run({ ...env, JSN_HTTP_TIMEOUT: bad }, ['records', 'list', '--table', 'incident', '--instance', server.url, '--json']),
      ]);
      assert.equal(flagged.code, 2, `--timeout ${bad} should be a usage error`);
      assert.equal(JSON.parse(flagged.stdout).code, 'usage_error');
      assert.equal(fromEnv.code, 2, `JSN_HTTP_TIMEOUT=${bad} should be a usage error`);
      assert.match(JSON.parse(fromEnv.stdout).error, /JSN_HTTP_TIMEOUT/);
    }));
    assert.equal(server.requests.length, 0, 'a rejected budget must not reach the instance');
  } finally {
    await server.close();
  }
});

it('a command with its own --timeout keeps it and does not read the HTTP budget from the flag', async () => {
  const { env } = await fixture();
  // records watch declares its own numeric --timeout (0 = until interrupted).
  // 1.5 is a legal value there and must never be validated as an HTTP budget.
  const own = await run(env, ['records', 'watch', '--timeout', '1.5', '--table', 'incident', '--json']);
  assert.equal(own.code, 2, own.stderr || own.stdout);
  assert.doesNotMatch(JSON.parse(own.stdout).error, /whole number of seconds/);
  // Help short-circuits before middleware, so a bad env cannot break discovery.
  const help = await run({ ...env, JSN_HTTP_TIMEOUT: 'abc' }, ['records', 'watch', '--help']);
  assert.equal(help.code, 0, help.stderr || help.stdout);
});

it('browser-session verification shares the resolved budget', async () => {
  const { AuthManager } = await import('../src/auth.js');
  const sockets = new Set();
  const slow = http.createServer((request, response) => {
    setTimeout(() => {
      response.setHeader('Content-Type', 'application/json');
      response.end(JSON.stringify({ result: [{ user_name: 'fixture-user' }] }));
    }, 150);
  });
  slow.on('connection', (socket) => { sockets.add(socket); socket.on('close', () => sockets.delete(socket)); });
  slow.listen(0, '127.0.0.1');
  await once(slow, 'listening');
  const instance = `http://127.0.0.1:${slow.address().port}`;
  const creds = { access_token: 'fixture-token', cookies: 'fixture=1' };
  try {
    const auth = new AuthManager({ getEffectiveInstance: () => instance });
    auth.setHttpTimeout(1000);
    const verified = await auth._verifyBrowserSession(instance, creds, 'fixture-user');
    assert.equal(verified.username, 'fixture-user');

    auth.setHttpTimeout(50);
    const started = Date.now();
    await assert.rejects(
      () => auth._verifyBrowserSession(instance, creds, 'fixture-user'),
      /Could not test the browser session/,
    );
    assert.ok(Date.now() - started < 1000, 'the auth budget was not applied');
  } finally {
    for (const socket of sockets) socket.destroy();
    await new Promise((resolve) => slow.close(resolve));
  }
});

it('an unset budget keeps the built-in default', async () => {
  const { env } = await fixture();
  const result = await run({ ...env, JSN_HTTP_TIMEOUT: '' }, ['version', '--json']);
  assert.equal(result.code, 0, result.stderr || result.stdout);
  assert.equal(JSON.parse(result.stdout).data.version.length > 0, true);
  // No instance configured means no request: an unset budget must never be
  // synthesized into a value that changes defaults.
  const records = await run(env, ['records', 'list', '--table', 'incident', '--json']);
  assert.equal(records.code, 2, 'no instance is a usage error, unchanged by the timeout work');
});
