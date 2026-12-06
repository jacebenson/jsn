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

const hint = 'Find the table by name or label: jsn tables list --query "nameLIKEjournal^ORlabelLIKEjournal" --columns name,label';

test('real CLI names an unknown table and points to tables list, on a read and before any write', async () => {
  const calls = [];
  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://fixture.invalid');
    calls.push({ method: req.method, pathname: url.pathname, query: url.searchParams.get('sysparm_query') });
    res.setHeader('Content-Type', 'application/json');
    // What the Table API sends for a table that does not exist.
    if (url.pathname.startsWith('/api/now/table/sys_journal_entry') || url.pathname.startsWith('/api/now/stats/sys_journal_entry')) { res.statusCode = 400; return res.end(JSON.stringify({ error: { message: 'Invalid table sys_journal_entry', detail: null }, status: 'failure' })); }
    res.end(JSON.stringify({ result: [] }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsn-unknown-table-'));
  fs.mkdirSync(path.join(dir, 'servicenow'));
  fs.writeFileSync(path.join(dir, 'servicenow/config.json'), JSON.stringify({ default_profile: 'fixture', profiles: { fixture: { instance_url: `http://127.0.0.1:${server.address().port}`, auth_method: 'basic' } } }));
  const env = loopbackFixtureEnv({ HOME: dir, XDG_CONFIG_HOME: dir, XDG_CACHE_HOME: dir, JSN_DATA_HOME: path.join(dir, 'data'), SN_USERNAME: 'fixture', SN_PASSWORD: 'fixture-secret', JSN_NO_VERSION_CHECK: '1', JSN_NO_SKILL_CHECK: '1', JSN_NO_HEADER: '1', JSN_NO_PROMPTS: '1' });
  const cli = fileURLToPath(new URL('../bin/jsn.js', import.meta.url));
  const run = args => promisify(execFile)(process.execPath, [...loopbackCredentialArgs, cli, ...args], { env, cwd: dir, timeout: 20000 }).catch(error => error);
  try {
    for (const args of [['records', 'list', '--table', 'sys_journal_entry'], ['records', 'aggregate', '--table', 'sys_journal_entry', '--count']]) {
      const read = await run([...args, '--json']);
      assert.equal(read.code, 1, args.join(' '));
      assert.deepEqual(JSON.parse(read.stdout), { ok: false, error: 'API error (status 400): Invalid table sys_journal_entry: no table has that name on this instance.', code: 'api_error', hint });
    }
    const styled = await run(['records', 'list', '--table', 'sys_journal_entry', '--format', 'styled']);
    assert.equal(styled.stderr, `Error: API error (status 400): Invalid table sys_journal_entry: no table has that name on this instance.\n\nHint: ${hint}\n`);

    for (const args of [['records', 'create', '--table', 'sys_journal_entry', '--data', '{"value":"x"}'], ['records', 'update', '--table', 'sys_journal_entry', '--sys-id', 'a'.repeat(32), '--data', '{"value":"x"}', '--force']]) {
      calls.length = 0;
      const write = await run([...args, '--json']);
      assert.equal(write.code, 2, args.join(' '));
      assert.deepEqual(JSON.parse(write.stdout), { ok: false, error: 'No table named sys_journal_entry is readable on this instance.', code: 'usage_error', hint });
      assert.deepEqual(calls.filter(call => call.pathname !== '/angular.do').map(call => `${call.method} ${call.pathname} ${call.query}`), ['GET /api/now/table/sys_db_object name=sys_journal_entry']);
    }
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
