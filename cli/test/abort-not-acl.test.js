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

// A rule name may hold any character a shell treats specially.
const awkward = 'Don\'t close "open" $tasks `x` \\ yet';
// The 403 bodies the Table API sends when a write is refused.
const refusals = {
  cmn_schedule_span: { message: 'Operation Failed', detail: "Operation against file 'cmn_schedule_span' was aborted by Business Rule 'Schedule Item validate^ff824c63c3f0935068353eec050131b8'. Business Rule Stack:Schedule Item validate" },
  sys_atf_test_suite_test: { message: 'Operation Failed', detail: 'Data Policy Exception: The following fields are mandatory: Test suite' },
  change_request: { message: 'Operation Failed', detail: `Operation against file 'change_request' was aborted by Business Rule '${awkward}^0123456789abcdef0123456789abcdef'. Business Rule Stack:${awkward}` },
  incident: { message: 'Operation Failed', detail: 'ACL Exception Insert Failed due to security constraints' },
};

test('real CLI names a business rule abort or a data policy refusal, and keeps the ACL hint for an ACL denial', async () => {
  const calls = [];
  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://fixture.invalid');
    calls.push(`${req.method} ${url.pathname}`);
    res.setHeader('Content-Type', 'application/json');
    const table = url.pathname.split('/')[4];
    // Each table is a plain data table, so the write reaches the instance.
    if (req.method === 'GET' && table === 'sys_db_object') return res.end(JSON.stringify({ result: [{ sys_id: 'd'.repeat(32), name: (url.searchParams.get('sysparm_query').match(/name=(\w+)/) || [])[1], super_class: '' }] }));
    if (req.method === 'POST' && refusals[table]) { res.statusCode = 403; return res.end(JSON.stringify({ error: refusals[table], status: 'failure' })); }
    res.end(JSON.stringify({ result: [] }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsn-abort-'));
  fs.mkdirSync(path.join(dir, 'servicenow'));
  fs.writeFileSync(path.join(dir, 'servicenow/config.json'), JSON.stringify({ default_profile: 'fixture', profiles: { fixture: { instance_url: `http://127.0.0.1:${server.address().port}`, auth_method: 'basic' } } }));
  const env = loopbackFixtureEnv({ HOME: dir, XDG_CONFIG_HOME: dir, XDG_CACHE_HOME: dir, JSN_DATA_HOME: path.join(dir, 'data'), SN_USERNAME: 'fixture', SN_PASSWORD: 'fixture-secret', JSN_NO_VERSION_CHECK: '1', JSN_NO_SKILL_CHECK: '1', JSN_NO_HEADER: '1', JSN_NO_PROMPTS: '1' });
  const cli = fileURLToPath(new URL('../bin/jsn.js', import.meta.url));
  const run = args => promisify(execFile)(process.execPath, [...loopbackCredentialArgs, cli, ...args], { env, cwd: dir, timeout: 20000 }).catch(error => error);
  const create = async table => {
    calls.length = 0;
    const result = await run(['records', 'create', '--table', table, '--data', '{"name":"x"}', '--json']);
    assert.equal(result.code, 1, table);
    assert.deepEqual(calls.filter(call => !call.startsWith('GET') && !call.endsWith('/angular.do')), [`POST /api/now/table/${table}`]);
    return JSON.parse(result.stdout);
  };
  try {
    assert.deepEqual(await create('cmn_schedule_span'), { ok: false, code: 'forbidden', status: 403,
      error: `Refused by business rule "Schedule Item validate" (HTTP 403): Operation Failed: ${refusals.cmn_schedule_span.detail}`,
      hint: 'The rule aborted the write; this is not an ACL or a login problem. Read it: jsn rules list --table cmn_schedule_span --query \'name=Schedule Item validate\'. The id after ^ in the reply is not the rule\'s sys_id.' });
    assert.deepEqual(await create('sys_atf_test_suite_test'), { ok: false, code: 'forbidden', status: 403,
      error: 'Refused by a data policy (HTTP 403): Operation Failed: Data Policy Exception: The following fields are mandatory: Test suite',
      hint: 'A data policy refused the write; this is not an ACL or a login problem. Supply the mandatory fields it names, or leave out the read-only ones, then retry. The policies: jsn datapolicies list --table <table> --query active=true' });
    const quoted = await create('change_request');
    assert.equal(quoted.error.split(' (HTTP 403)')[0], `Refused by business rule "${awkward}"`);
    // One single-quoted argument, so a shell passes the name through unchanged.
    assert.ok(quoted.hint.includes(` --query 'name=Don'\\''t close "open" $tasks \`x\` \\ yet'. `), quoted.hint);
    const acl = await create('incident');
    assert.equal(acl.error, 'Access forbidden (HTTP 403): Operation Failed: ACL Exception Insert Failed due to security constraints');
    assert.match(acl.hint, /^An ACL\/role, a cross-scope access policy and a field-level restriction can all refuse this way;.*rerun it with --elevate <role>/);
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
