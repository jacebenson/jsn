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

// A busy session can answer a write with HTTP 202 and no body, and the instance never runs it.
const ID = 'a'.repeat(32);
const ROW = { sys_id: ID, number: 'INC0010001', short_description: 'x' };
const TABLE = { sys_id: 'd'.repeat(32), name: 'incident', label: 'Incident', super_class: '' };

// write(req) answers every non-GET Table API call as [status, body]; reads get the row.
async function withInstance(write, fn) {
  const calls = [];
  const server = createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      calls.push(`${req.method} ${req.url.split('?')[0]}`);
      let [status, body] = [200, '{}'];
      if (req.method !== 'GET' && req.url.startsWith('/api/now/table/')) [status, body] = write(req);
      else if (req.url.startsWith('/api/now/table/sys_db_object')) body = JSON.stringify({ result: [TABLE] });
      else if (req.url.startsWith('/api/')) body = JSON.stringify({ result: req.url.split('?')[0].endsWith(ID) ? ROW : [ROW] });
      res.writeHead(status, body ? { 'Content-Type': 'application/json' } : {});
      res.end(body);
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsn-empty-reply-'));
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

const CREATE = ['records', 'create', '--table', 'incident', '-f', 'short_description=x', '--force'];
const UPDATE = ['records', 'update', '--table', 'incident', '--sys-id', ID, '-f', 'short_description=y', '--force'];

test('a create answered with no record is an error, not success with null', async () => {
  await withInstance(() => [202, ''], async (run, calls) => {
    const result = await run([...CREATE, '--json']);
    assert.equal(result.code, 1);
    const out = JSON.parse(result.stdout);
    assert.equal(out.ok, false);
    assert.equal(out.code, 'empty_result');
    assert.equal(out.error, 'The instance sent back no record for the create on incident.');
    assert.match(out.hint, /may not have run[\s\S]*Check the record before re-running/);
    assert.equal(calls.filter(call => call === 'POST /api/now/table/incident').length, 1, 'the write is sent once, never replayed');

    const human = await run([...CREATE, '--format', 'styled']);
    assert.equal(human.code, 1);
    assert.match(human.stderr, /^Error: The instance sent back no record for the create on incident\.\n\nHint: /);
  });
});

test('an update or a table create answered 200 with an empty body is an error', async () => {
  await withInstance(() => [200, ''], async run => {
    const updated = await run([...UPDATE, '--json']);
    assert.equal(updated.code, 1);
    const out = JSON.parse(updated.stdout);
    assert.equal(out.code, 'empty_result');
    assert.equal(out.error, `The instance sent back no record for the update of incident ${ID}.`);
    assert.doesNotMatch(updated.stderr, /write-mode metadata/, 'no repair advice for fields that were never sent back');

    const created = await run(['incidents', 'create', '-f', 'short_description=x', '--force', '--json']);
    assert.equal(created.code, 1);
    assert.equal(JSON.parse(created.stdout).code, 'empty_result');
  });
});

test('a 204 delete stays a success, and a create that returns its record is unchanged', async () => {
  await withInstance(req => req.method === 'DELETE' ? [204, ''] : [201, JSON.stringify({ result: { ...ROW, sys_id: 'c'.repeat(32) } })], async run => {
    const deleted = await run(['records', 'delete', '--table', 'incident', '--sys-id', ID, '--force', '--json']);
    assert.equal(deleted.code, 0, deleted.stderr);
    assert.equal(JSON.parse(deleted.stdout).data.message, 'Record deleted');

    const created = await run([...CREATE, '--json']);
    assert.equal(created.code, 0, created.stderr);
    assert.equal(JSON.parse(created.stdout).data.sys_id, 'c'.repeat(32));
  });
});

// scopes create and updatesets create use the same createRecord; their customization guard needs more instance than this.
test('every command that prints the record it wrote refuses an empty reply', async () => {
  await withInstance(() => [202, ''], async run => {
    for (const args of [['tickets', 'create', '-f', 'short_description=x'], ['tickets', 'update', 'INC0010001', '-f', 'short_description=y'],
      ['incidents', 'update', 'INC0010001', '-f', 'short_description=y', '--force'], ['groups', 'create', '--name', 'snb-x'], ['groups', 'update', 'snb-x', '--description', 'y'],
      ['users', 'create', '--username', 'snb.x'], ['users', 'update', 'snb.x', '-f', 'title=y']]) {
      const result = await run([...args, '--yes', '--force', '--json']);
      assert.equal(result.code, 1, `${args.join(' ')}: ${result.stdout}${result.stderr}`);
      const out = JSON.parse(result.stdout);
      assert.equal(out.code, 'empty_result', `${args.join(' ')}: ${result.stdout}`);
      assert.equal(out.ok, false);
    }
  });
});
