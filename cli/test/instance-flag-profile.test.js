// --instance <url> without --profile takes the saved profile for that instance:
// its read-only flag applies and errors name it. No saved profile keeps the default's settings.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loopbackCredentialArgs, loopbackFixtureEnv } from './support/loopback-credential-fixture.mjs';

const cli = fileURLToPath(new URL('../bin/jsn.js', import.meta.url));

async function instance() {
  const calls = [];
  const server = createServer((req, res) => { calls.push(`${req.method} ${new URL(req.url, 'http://fixture.invalid').pathname}`); res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify({ result: [] })); });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return { calls, url: `http://127.0.0.1:${server.address().port}`, close: () => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); } };
}

async function withInstances(profiles, fn) {
  const [a, b, c] = [await instance(), await instance(), await instance()];
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'jsn-instance-flag-')));
  fs.mkdirSync(path.join(home, 'servicenow'));
  fs.writeFileSync(path.join(home, 'servicenow/config.json'), JSON.stringify({ default_profile: 'dev', profiles: profiles({ a: a.url, b: b.url }) }));
  const env = loopbackFixtureEnv({ HOME: home, XDG_CONFIG_HOME: home, XDG_CACHE_HOME: home, JSN_DATA_HOME: path.join(home, 'data'), SN_USERNAME: 'fixture', SN_PASSWORD: 'fixture-secret', JSN_NO_VERSION_CHECK: '1', JSN_NO_SKILL_CHECK: '1', JSN_NO_HEADER: '1', JSN_NO_PROMPTS: '1' });
  const run = args => promisify(execFile)(process.execPath, [...loopbackCredentialArgs, cli, ...args], { env, cwd: home, timeout: 20000 }).then(r => ({ code: 0, ...r }), e => e);
  try { await fn({ run, a, b, c }); } finally {
    await Promise.all([a.close(), b.close(), c.close()]);
    fs.rmSync(home, { recursive: true, force: true });
  }
}

const create = ['records', 'create', '--table', 'incident', '-f', 'short_description=x', '--yes', '--json'];

test('real CLI: -i <url> of a read-only profile refuses a write by that profile name, before any request', async () => {
  await withInstances(({ a, b }) => ({ dev: { instance_url: a, auth_method: 'basic' }, prod: { instance_url: b, auth_method: 'basic', read_only: true } }), async ({ run, a, b }) => {
    for (const url of [b.url, `${b.url}/`]) {
      const r = await run([...create, '-i', url]);
      assert.equal(r.code, 1, r.stdout);
      assert.deepEqual(JSON.parse(r.stdout), { ok: false, error: 'Profile "prod" is read-only. Mutations are blocked.', code: 'read_only', hint: 'Switch to a write-enabled profile first:\n  jsn auth switch <name>' });
    }
    assert.deepEqual([...a.calls, ...b.calls], [], 'no request reached either instance');
    const read = await run(['records', 'list', '--table', 'incident', '--limit', '1', '--json', '-i', b.url]);
    assert.equal(read.code, 0, read.stderr);
    assert.deepEqual(a.calls, [], 'the read went to the -i instance only');
    assert.ok(b.calls.includes('GET /api/now/table/incident'), b.calls.join());
  });
});

test('real CLI: -i <url> with no saved profile keeps the default profile settings', async () => {
  await withInstances(({ a, b }) => ({ dev: { instance_url: a, auth_method: 'basic', read_only: true }, prod: { instance_url: b, auth_method: 'basic' } }), async ({ run, a, b, c }) => {
    const r = await run([...create, '-i', c.url]);
    assert.equal(r.code, 1, r.stdout);
    assert.equal(JSON.parse(r.stdout).error, 'Profile "dev" is read-only. Mutations are blocked.');
    assert.deepEqual([...a.calls, ...b.calls, ...c.calls], [], 'the refused write sent nothing');
    const read = await run(['records', 'list', '--table', 'incident', '--limit', '1', '--json', '-i', c.url]);
    assert.equal(read.code, 0, read.stderr);
    assert.deepEqual([...a.calls, ...b.calls], [], 'the read went to the -i instance only');
    assert.ok(c.calls.includes('GET /api/now/table/incident'), c.calls.join());
  });
});

test('real CLI: -i <url> shared by two saved profiles asks for --profile and sends nothing', async () => {
  await withInstances(({ a, b }) => ({ dev: { instance_url: a, auth_method: 'basic' }, 'prod-ro': { instance_url: b, auth_method: 'basic', read_only: true }, 'prod-admin': { instance_url: b, auth_method: 'basic' } }), async ({ run, a, b }) => {
    const r = await run([...create, '-i', b.url]);
    assert.equal(r.code, 2, r.stdout);
    assert.deepEqual(JSON.parse(r.stdout), { ok: false, error: `Several saved profiles use ${b.url}: prod-ro, prod-admin.`, code: 'usage_error', hint: 'Choose one with --profile <name>.' });
    assert.deepEqual([...a.calls, ...b.calls], []);
    // auth login's own [instance] argument still adds another user on that instance.
    const login = await run(['auth', 'login', b.url, '--name', 'third', '--print-url', '--json']);
    assert.equal(login.code, 0, login.stdout);
    assert.ok(JSON.parse(login.stdout).data.authorization_url, login.stdout);
    assert.deepEqual([...a.calls, ...b.calls], []);
  });
});
