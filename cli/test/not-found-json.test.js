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

test('real CLI prints a not_found as the JSON error on stdout, naming the identifier the user gave', async () => {
  const server = createServer((req, res) => {
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ result: [] })); // Nothing exists.
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsn-not-found-'));
  fs.mkdirSync(path.join(dir, 'servicenow'));
  fs.writeFileSync(path.join(dir, 'servicenow/config.json'), JSON.stringify({ default_profile: 'fixture', profiles: { fixture: { instance_url: `http://127.0.0.1:${server.address().port}`, auth_method: 'basic', read_only: true } } }));
  const env = loopbackFixtureEnv({ HOME: dir, XDG_CONFIG_HOME: dir, XDG_CACHE_HOME: dir, JSN_DATA_HOME: path.join(dir, 'data'), SN_USERNAME: 'fixture', SN_PASSWORD: 'fixture-secret', JSN_NO_VERSION_CHECK: '1', JSN_NO_SKILL_CHECK: '1', JSN_NO_HEADER: '1', JSN_NO_PROMPTS: '1' });
  const cli = fileURLToPath(new URL('../bin/jsn.js', import.meta.url));
  const run = args => promisify(execFile)(process.execPath, [...loopbackCredentialArgs, cli, ...args], { env, cwd: dir, timeout: 20000 }).catch(error => error);
  try {
    const json = await run(['flows', 'show', 'nosuchflow', '--json']);
    assert.equal(json.code, 1);
    assert.equal(json.stderr, '');
    assert.deepEqual(JSON.parse(json.stdout), { ok: false, error: 'flow not found: nosuchflow', code: 'not_found', hint: 'The identifier "nosuchflow" was not found. Check the name or sys_id.' });
    // A piped stdout is JSON mode too; a command's own hint is kept.
    const piped = await run(['atf', 'steps', 'nosuchtest']);
    assert.equal(piped.code, 1);
    assert.equal(piped.stderr, '');
    assert.deepEqual(JSON.parse(piped.stdout), { ok: false, error: 'ATF test not found: nosuchtest', code: 'not_found', hint: 'Check the ATF test exists and you have access to it.' });
    const styled = await run(['flows', 'show', 'nosuchflow', '--format', 'styled']);
    assert.equal(styled.code, 1);
    assert.equal(styled.stdout, '');
    assert.equal(styled.stderr, 'Error (not_found): flow not found: nosuchflow\n\nHint: The identifier "nosuchflow" was not found. Check the name or sys_id.\n');
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
