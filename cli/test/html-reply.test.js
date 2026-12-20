import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loopbackCredentialArgs, loopbackFixtureEnv } from './support/loopback-credential-fixture.mjs';

// A sleeping PDI, a proxy or a sign-in page answers HTTP 200 with a web page instead of JSON.
const ID = 'a'.repeat(32);
const HIBERNATING = '<!DOCTYPE html><html><head><title>Instance Hibernating page</title></head><body><h1>Your instance is hibernating</h1></body></html>';
const SIGN_IN = '<html><head><title>Sign in</title></head><body><form method="post"></form></body></html>';
const ROWS = JSON.stringify({ result: [{ sys_id: ID, number: 'INC0010001', short_description: 'x' }] });
// The create path reads the table's ancestry first.
const TABLE = JSON.stringify({ result: [{ sys_id: 'd'.repeat(32), name: 'incident', label: 'Incident', super_class: '' }] });
const good = req => req.url.startsWith('/api/now/table/sys_db_object') ? TABLE : req.url.startsWith('/api/') ? ROWS : '{}';

async function withInstance(reply, fn) {
  const calls = [];
  const server = createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      calls.push(`${req.method} ${req.url.split('?')[0]}`);
      const body = reply(req);
      res.writeHead(200, { 'Content-Type': body.startsWith('<') ? 'text/html;charset=UTF-8' : 'application/json' });
      res.end(body);
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsn-html-reply-'));
  fs.mkdirSync(path.join(dir, 'servicenow'));
  fs.writeFileSync(path.join(dir, 'servicenow/config.json'), JSON.stringify({ default_profile: 'fixture', profiles: { fixture: { instance_url: `http://127.0.0.1:${server.address().port}`, auth_method: 'basic', username: 'fixture' } } }));
  const env = loopbackFixtureEnv({ HOME: dir, XDG_CONFIG_HOME: dir, XDG_CACHE_HOME: dir, JSN_DATA_HOME: path.join(dir, 'data'), SN_USERNAME: 'fixture', SN_PASSWORD: 'fixture-secret', JSN_NO_VERSION_CHECK: '1', JSN_NO_SKILL_CHECK: '1', JSN_NO_HEADER: '1', JSN_NO_PROMPTS: '1' });
  const cli = fileURLToPath(new URL('../bin/jsn.js', import.meta.url));
  const run = args => new Promise(resolve => {
    execFile(process.execPath, [...loopbackCredentialArgs, cli, ...args], { env, cwd: dir, timeout: 20000 }, (error, stdout, stderr) => resolve({ code: error ? error.code : 0, stdout, stderr }));
  });
  try { await fn(run, calls); } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const api = req => req.url.startsWith('/api/');
const LIST = ['records', 'list', '--table', 'incident', '--limit', '1', '--json'];

test('a hibernating instance is a JSON error that says it is asleep and how to wake it', async () => {
  await withInstance(() => HIBERNATING, async run => {
    for (const args of [LIST, ['updatesets', 'list', '--limit', '1', '--json'], ['incidents', 'show', 'INC0010001', '--json']]) {
      const result = await run(args);
      assert.equal(result.code, 1, args.join(' '));
      const out = JSON.parse(result.stdout);
      assert.equal(out.ok, false);
      assert.equal(out.code, 'api_error');
      assert.equal(out.error, 'The instance answered with a web page, not JSON (HTTP 200): it is hibernating.');
      assert.match(out.hint, /developer\.servicenow\.com/);
      assert.doesNotMatch(result.stdout + result.stderr, /Unexpected token|is not valid JSON|<html|<!doctype/i);
    }
  });
});

test('a sign-in or proxy page is a JSON error that names the page and what to do', async () => {
  await withInstance(req => api(req) ? SIGN_IN : good(req), async run => {
    const result = await run(LIST);
    assert.equal(result.code, 1);
    const out = JSON.parse(result.stdout);
    assert.equal(out.code, 'api_error');
    assert.equal(out.error, 'The instance answered with a web page, not JSON (HTTP 200): "Sign in".');
    assert.match(out.hint, /asleep, signed out, or behind a proxy/);
    assert.doesNotMatch(out.hint, /confirm whether the write applied/i);

    const human = await run([...LIST.slice(0, -1), '--format', 'styled']);
    assert.equal(human.code, 1);
    assert.match(human.stderr, /^Error: The instance answered with a web page, not JSON \(HTTP 200\): "Sign in"\./);
    assert.doesNotMatch(human.stderr, /Unexpected token/);
  });
});

test('terminal control characters in the page title are not echoed', async () => {
  await withInstance(req => api(req) ? '<html><head><title>Sign\x1b[2J\x1b]0;owned\x07 in</title></head></html>' : good(req), async run => {
    const human = await run([...LIST.slice(0, -1), '--format', 'styled']);
    assert.equal(human.code, 1);
    assert.doesNotMatch(human.stderr, /[^\P{Cc}\n]/u);
    assert.match(human.stderr, /"Sign \[2J \]0;owned in"/);
  });
});

test('a web page after a write says to check whether the write applied', async () => {
  await withInstance(req => req.method === 'POST' && api(req) ? SIGN_IN : good(req), async (run, calls) => {
    const result = await run(['records', 'create', '--table', 'incident', '-f', 'short_description=x', '--force', '--json']);
    assert.equal(result.code, 1);
    const out = JSON.parse(result.stdout);
    assert.equal(out.code, 'api_error');
    assert.match(out.hint, /Confirm whether the write applied before re-running it/);
    assert.equal(calls.filter(call => call === 'POST /api/now/table/incident').length, 1, 'the write is sent once, never replayed');
  });
});

test('a reply cut short is a JSON error with its size, not a JavaScript parse error', async () => {
  await withInstance(req => api(req) ? ROWS.slice(0, -10) : good(req), async run => {
    const result = await run(LIST);
    assert.equal(result.code, 1);
    const out = JSON.parse(result.stdout);
    assert.equal(out.code, 'api_error');
    assert.equal(out.error, `The instance reply is not valid JSON (HTTP 200, ${ROWS.length - 10} bytes).`);
    assert.doesNotMatch(result.stdout + result.stderr, /Unterminated string|Unexpected end/);
  });
});

test('a good JSON reply is unchanged', async () => {
  await withInstance(good, async run => {
    const result = await run(LIST);
    assert.equal(result.code, 0, result.stderr);
    const out = JSON.parse(result.stdout);
    assert.equal(out.ok, true);
    assert.equal(out.data.records[0].number, 'INC0010001');
  });
});
