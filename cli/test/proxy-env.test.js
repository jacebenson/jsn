// Offline outcome tests for Node's environment proxy support (NODE_USE_ENV_PROXY).
//
// Node >= 24 only reads HTTP_PROXY/HTTPS_PROXY/NO_PROXY when the process started
// with the opt-in, so a user who exported a proxy gets an opaque "fetch failed".
// The contract is observable at the CLI boundary: with the opt-in the request
// reaches the proxy, a NO_PROXY match bypasses it, and without the opt-in the
// network error names NODE_USE_ENV_PROXY=1 instead of leaving it a mystery.

import { it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { proxyEnvState, proxyHint, errNetwork } from '../src/errors.js';

const execute = promisify(execFile);
const cli = fileURLToPath(new URL('../bin/jsn.js', import.meta.url));

/** A proxy stub that answers every request with an empty Table API result. */
async function proxyStub() {
  const requests = [];
  const server = http.createServer((request, response) => {
    requests.push(request.url);
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ result: [] }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    requests,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

async function fixture() {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'jsn-proxy-env-'));
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(SN_|SERVICENOW_|JSN_|NODE_USE_ENV_PROXY$)/.test(key)
    && !/_PROXY$/i.test(key)));
  Object.assign(env, {
    HOME: directory,
    XDG_CONFIG_HOME: directory,
    PATH: '',
    JSN_ALLOW_PLAINTEXT_CREDENTIAL_STORAGE: '1',
    JSN_ALLOW_INSECURE_HTTP: '1',
    JSN_NO_VERSION_CHECK: '1',
    JSN_NO_SKILL_CHECK: '1',
    JSN_NO_PROMPTS: '1',
    SN_USERNAME: 'fixture-user',
    SN_PASSWORD: 'fixture-password',
  });
  return { directory, env };
}

async function run(env, args) {
  try {
    const output = await execute(process.execPath, [cli, ...args], { env, timeout: 20000 });
    return { ...output, code: 0 };
  } catch (error) {
    return error;
  }
}

it('detects a configured proxy without the launch opt-in', () => {
  assert.deepEqual(proxyEnvState({ HTTP_PROXY: 'http://proxy.example:8080' }), { configured: true, optIn: false });
  assert.deepEqual(proxyEnvState({ https_proxy: 'http://proxy.example:8080', NODE_USE_ENV_PROXY: '1' }), { configured: true, optIn: true });
  assert.deepEqual(proxyEnvState({ HTTP_PROXY: '   ' }), { configured: false, optIn: false });
  assert.deepEqual(proxyEnvState({}), { configured: false, optIn: false });
});

it('names the opt-in only when a proxy is configured and ignored', () => {
  assert.doesNotMatch(proxyHint({}), /NODE_USE_ENV_PROXY/);
  assert.match(proxyHint({ HTTPS_PROXY: 'http://proxy.example:8080' }), /NODE_USE_ENV_PROXY=1/);
  assert.doesNotMatch(proxyHint({ HTTPS_PROXY: 'http://proxy.example:8080', NODE_USE_ENV_PROXY: '1' }), /NODE_USE_ENV_PROXY/);
});

it('a network error carries the proxy hint only when the opt-in is missing', () => {
  const saved = { ...process.env };
  try {
    process.env.HTTP_PROXY = 'http://proxy.example:8080';
    delete process.env.NODE_USE_ENV_PROXY;
    const ignored = errNetwork(new Error('fetch failed'));
    assert.equal(ignored.code, 'network_error');
    assert.match(ignored.hint, /NODE_USE_ENV_PROXY=1/);

    process.env.NODE_USE_ENV_PROXY = '1';
    assert.doesNotMatch(errNetwork(new Error('fetch failed')).hint, /NODE_USE_ENV_PROXY/);

    delete process.env.HTTP_PROXY;
    delete process.env.NODE_USE_ENV_PROXY;
    assert.doesNotMatch(errNetwork(new Error('fetch failed')).hint, /NODE_USE_ENV_PROXY/);
  } finally {
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved);
  }
});

it('with the opt-in the CLI sends its request through the proxy', async () => {
  const proxy = await proxyStub();
  const { env } = await fixture();
  try {
    const result = await run({ ...env, NODE_USE_ENV_PROXY: '1', HTTP_PROXY: proxy.url, HTTPS_PROXY: proxy.url },
      ['rest', '--table', 'incident', '--instance', 'http://instance.invalid', '--json']);
    assert.equal(result.code, 0, result.stderr || result.stdout);
    assert.ok(proxy.requests.some((url) => url.includes('/api/now/table/incident')),
      `the proxy must receive the table request, saw ${JSON.stringify(proxy.requests)}`);
  } finally {
    await proxy.close();
  }
});

it('a NO_PROXY match bypasses the proxy', async () => {
  const proxy = await proxyStub();
  const { env } = await fixture();
  try {
    // The instance host is loopback port 1, which always refuses; if NO_PROXY
    // worked the request never reaches the stub and fails at the socket.
    const result = await run({
      ...env,
      NODE_USE_ENV_PROXY: '1',
      HTTP_PROXY: proxy.url,
      HTTPS_PROXY: proxy.url,
      NO_PROXY: '127.0.0.1',
    }, ['rest', '--table', 'incident', '--instance', 'http://127.0.0.1:1', '--json']);
    assert.notEqual(result.code, 0, 'a refused connection must not exit 0');
    const payload = JSON.parse(result.stdout);
    assert.equal(payload.code, 'network_error');
    assert.doesNotMatch(payload.hint, /NODE_USE_ENV_PROXY/, 'the opt-in is already active, so it is not the problem');
    assert.equal(proxy.requests.length, 0, `NO_PROXY must bypass the proxy, saw ${JSON.stringify(proxy.requests)}`);
  } finally {
    await proxy.close();
  }
});

it('without the opt-in the failure tells the user to set NODE_USE_ENV_PROXY=1', async () => {
  const proxy = await proxyStub();
  const { env } = await fixture();
  try {
    // Proxy configured in the environment but Node is not reading it: the CLI
    // connects directly to the refused port and must name the missing opt-in.
    const result = await run({ ...env, HTTP_PROXY: proxy.url, HTTPS_PROXY: proxy.url },
      ['rest', '--table', 'incident', '--instance', 'http://127.0.0.1:1', '--json']);
    assert.notEqual(result.code, 0);
    const payload = JSON.parse(result.stdout);
    assert.equal(payload.code, 'network_error');
    assert.match(payload.hint, /NODE_USE_ENV_PROXY=1/);
    assert.equal(proxy.requests.length, 0, 'without the opt-in nothing may reach the proxy');
  } finally {
    await proxy.close();
  }
});
