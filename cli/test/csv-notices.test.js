import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { OutputWriter } from '../src/output.js';

const RULES = [{ sys_id: 'a1', name: 'One, first', active: 'true' }, { sys_id: 'a2', name: 'Two', active: 'false' }, { sys_id: 'a3', name: 'Three', active: 'true' }];
const ROLES = [1, 2, 3].map(n => ({ sys_id: `r${n}`, user: { value: `u${n}`, display_value: `User ${n}` }, role: { value: `x${n}`, display_value: `role${n}` },
  inherited: { value: 'false', display_value: 'false' }, state: { value: 'active', display_value: 'Active' } }));

function cli(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'jsn-csv-notices-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const preload = path.join(directory, 'fixture.mjs');
  const env = { ...process.env, HOME: directory, XDG_CONFIG_HOME: directory, XDG_CACHE_HOME: directory,
    SERVICENOW_INSTANCE_URL: '', SERVICENOW_FORMAT: '', JSN_NO_HEADER: '1', JSN_NO_PROMPTS: '1',
    JSN_NO_VERSION_CHECK: '1', JSN_NO_SKILL_CHECK: '1' };
  return (rows, args) => {
    fs.writeFileSync(preload, `
      import { AuthManager } from ${JSON.stringify(new URL('../src/auth.js', import.meta.url).href)};
      AuthManager.prototype.createProfileProvider = () => ({ getCredentials: async () => ({ auth_method: 'gck', access_token: 'fixture' }) });
      const rows = ${JSON.stringify(rows)};
      globalThis.fetch = async req => {
        const url = new URL(req.url);
        if (req.method !== 'GET' || url.origin !== 'https://fixture.example.test') throw new Error('Unexpected request');
        if (url.pathname === '/api/now/table/sys_user') return Response.json({ result: [] });
        // Query validation cannot read the dictionary, so a dynamic term stays unverified with a warning.
        if (['/api/now/table/sys_dictionary', '/api/now/table/sys_db_object'].includes(url.pathname)) return Response.json({ error: { message: 'denied' } }, { status: 403 });
        if (!url.pathname.startsWith('/api/now/table/')) throw new Error('Unexpected path ' + url.pathname);
        return Response.json({ result: rows.slice(0, Number(url.searchParams.get('sysparm_limit'))) });
      };
    `);
    const result = spawnSync(process.execPath, ['--import', pathToFileURL(preload).href,
      fileURLToPath(new URL('../bin/jsn.js', import.meta.url)), ...args, '--instance', 'https://fixture.example.test'],
    { env, cwd: directory, encoding: 'utf8', timeout: 15000 });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    return { stdout: result.stdout, stderr: result.stderr };
  };
}

const MISSING = 'Warning: Column(s) not returned by ServiceNow (non-existent or restricted on sys_script): bogus_col. Run `jsn columns list --table sys_script` to inspect valid fields.\n';
const DYNAMIC = 'Warning: Query validation unsupported: This term uses platform dynamic/script syntax, which jsn does not evaluate. The query is left byte-identical; validation is unverified for this term.\n';

test('a list cut at --limit says so on stderr when its envelope spells the flag has_more', t => {
  const run = cli(t);
  assert.deepEqual(run(ROLES, ['userroles', 'list', '--limit', '2', '--csv']), {
    stdout: 'sys_id,user.user_name,role.name,inherited,state\nr1,,,false,Active\nr2,,,false,Active\n',
    stderr: 'CSV pagination: returned 2 records; total unknown; more available.\n',
  });
  assert.equal(run(ROLES, ['userroles', 'list', '--limit', '2', '--tsv']).stderr, 'TSV pagination: returned 2 records; total unknown; more available.\n');
  assert.equal(run(ROLES, ['userroles', 'list', '--limit', '3', '--csv']).stderr, '');
});

test('CSV and TSV print each warning once on stderr and leave the rows as they were', t => {
  const run = cli(t);
  const list = ['rules', 'list', '--limit', '2', '--columns', 'name,bogus_col,active'];
  const rows = 'sys_id,name,active\na1,"One, first",true\na2,Two,false\n';
  // The pagination line already says the list was cut, so the cut warning is not repeated.
  assert.deepEqual(run(RULES, [...list, '--csv']), { stdout: rows, stderr: `CSV pagination: returned 2 records; total unknown; more available.\n${MISSING}` });
  assert.deepEqual(run(RULES, [...list, '--query', 'sys_created_on<javascript:gs.daysAgoStart(3)', '--csv']),
    { stdout: rows, stderr: `CSV pagination: returned 2 records; total unknown; more available.\n${MISSING}${DYNAMIC}` });
  assert.deepEqual(run(RULES, [...list, '--tsv']), { stdout: 'sys_id\tname\tactive\na1\tOne, first\ttrue\na2\tTwo\tfalse\n',
    stderr: `TSV pagination: returned 2 records; total unknown; more available.\n${MISSING}` });
  assert.equal(run(RULES, ['rules', 'list', '--limit', '3', '--columns', 'name,active', '--csv']).stderr, '');
});

test('Markdown prints the command warnings on stderr, the cut warning included', t => {
  const run = cli(t);
  assert.equal(run(RULES, ['rules', 'list', '--limit', '2', '--columns', 'name,bogus_col,active', '--markdown']).stderr,
    `${MISSING}Warning: Only the first 2 records are listed; raise --limit for the rest.\n`);
});

test('an empty list prints a header of the requested or default columns', t => {
  const run = cli(t);
  assert.deepEqual(run([], ['rules', 'list', '--columns', 'name,active', '--csv']), { stdout: 'sys_id,name,active\n', stderr: '' });
  assert.deepEqual(run([], ['incidents', 'list', '--tsv']), { stdout: 'sys_id\tnumber\tshort_description\tpriority\tstate\tassigned_to\n', stderr: '' });
  assert.equal(run([], ['records', 'list', '--table', 'incident', '--columns', 'number,sys_id,state', '--no-count', '--csv']).stdout, 'sys_id,number,state\n');
  // Every field was asked for, so no header can be named.
  assert.equal(run([], ['records', 'list', '--table', 'incident', '--columns', '*', '--no-count', '--csv']).stdout, '');
});

test('a terminal --out save and a Markdown JSON block do not repeat a notice, and a failed save keeps its warnings', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'jsn-csv-notices-out-'));
  t.after(() => { process.exitCode = 0; fs.rmSync(directory, { recursive: true, force: true }); });
  const capture = (format, data, opts = {}, file) => {
    let stderr = '';
    const output = new OutputWriter({ format, writer: { isTTY: true, write: () => {} }, errorWriter: { write: text => { stderr += text; } } });
    if (file) output.setOutFile(path.join(directory, file));
    output.ok(data, opts);
    return stderr;
  };
  const cut = { records: [{ name: 'One' }], pagination: { limit: 1, hasMore: true }, warnings: ['Only the first 1 records are listed; raise --limit for the rest.', 'Other.'] };
  assert.equal(capture('csv', cut, {}, 'cut.csv'), 'CSV pagination: returned 1 records; total unknown; more available.\nWarning: Other.\n');
  // cut.csv exists now, so this save fails and prints the rows in full; the warnings go with them.
  assert.match(capture('csv', cut, {}, 'cut.csv'), /^CSV pagination: returned 1 records; total unknown; more available\.\nWarning: Other\.\nError: the result was not saved to /);
  assert.equal(capture('markdown', { name: 'One', warnings: ['In the block.'] }, { meta: { warnings: ['Meta.'] } }), 'Warning: Meta.\n');
});
