import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { OutputWriter } from '../src/output.js';

function render(format, data) {
  let stdout = '', stderr = '';
  new OutputWriter({ format, writer: { write: s => { stdout += s; } }, errorWriter: { write: s => { stderr += s; } } }).ok(data, { summary: 'Not a row' });
  return { stdout, stderr };
}

test('CSV and TSV headers take every row\'s keys, in first-seen order, and leave missing cells empty', () => {
  assert.deepEqual(render('csv', [{ a: 1 }, { a: 2, b: 3 }]), { stdout: 'a,b\n1,\n2,3\n', stderr: '' });
  assert.deepEqual(render('tsv', [{ a: 1 }, { a: 2, b: 3 }]), { stdout: 'a\tb\n1\t\n2\t3\n', stderr: '' });
  assert.deepEqual(render('csv', { records: [{ a: 1, c: 2 }, { b: 3, a: 4 }] }), { stdout: 'a,c,b\n1,2,\n4,,3\n', stderr: '' });
  // Rows sharing one set of keys keep the first row's header, whatever order later rows list them in.
  assert.deepEqual(render('csv', [{ a: 1, b: 2 }, { b: 3, a: 4 }]), { stdout: 'a,b\n1,2\n4,3\n', stderr: '' });
  assert.deepEqual(render('tsv', { records: [{ a: 1, b: 2 }, { b: 3, a: 4 }] }), { stdout: 'a\tb\n1\t2\n4\t3\n', stderr: '' });
  // A row without a column named like an inherited property gets an empty cell, not Object.prototype's value.
  assert.deepEqual(render('csv', [{ name: 'A' }, { name: 'B', constructor: 'custom' }]), { stdout: 'name,constructor\nA,\nB,custom\n', stderr: '' });
});

const ROLE = '282bf1fac6112285017366cb5f867469';
const USER_A = '46d44a23a9fe19810012d100cca80666';
const USER_B = '46e1c2f0a9fe1981005c9d1f2a2b3c4d';
const GROUP = '477a05d153013010b846ddeeff7b1225';

function cli(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'jsn-delimited-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const requests = path.join(directory, 'requests.log');
  const preload = path.join(directory, 'fixture.mjs');
  fs.writeFileSync(preload, `
    import fs from 'node:fs';
    import { AuthManager } from ${JSON.stringify(new URL('../src/auth.js', import.meta.url).href)};
    AuthManager.prototype.createProfileProvider = () => ({ getCredentials: async () => ({ auth_method: 'gck', access_token: 'fixture' }) });
    const tables = {
      sys_user_role: [{ sys_id: ${JSON.stringify(ROLE)}, name: 'itil', description: 'ITIL', elevated_privilege: 'false', sys_scope: 'global' }],
      // Beth sorts first and holds the role directly; Fred holds it through a group, so only his row has group and group_name.
      sys_user_has_role: [
        { sys_id: 'row-a', user: ${JSON.stringify(USER_A)}, role: ${JSON.stringify(ROLE)}, granted_by: '', included_in_role: '', included_in_role_instance: '', inherited: 'false', inh_count: '', state: 'active' },
        { sys_id: 'row-b', user: ${JSON.stringify(USER_B)}, role: ${JSON.stringify(ROLE)}, granted_by: ${JSON.stringify(GROUP)}, included_in_role: '', included_in_role_instance: '', inherited: 'true', inh_count: '1', state: 'active' },
      ],
      sys_user: [
        { sys_id: ${JSON.stringify(USER_A)}, user_name: 'beth.anglin', name: 'Beth Anglin', active: 'true', web_service_access_only: 'false', locked_out: 'false' },
        { sys_id: ${JSON.stringify(USER_B)}, user_name: 'fred.luddy', name: 'Fred Luddy', active: 'true', web_service_access_only: 'false', locked_out: 'false' },
      ],
      sys_user_group: [{ sys_id: ${JSON.stringify(GROUP)}, name: 'Service Desk' }],
      // ServiceNow can omit a key from one row; records list fills it in before any writer sees the rows.
      incident: [
        { sys_id: 'inc-1', number: 'INC1', short_description: 'Printer, jammed' },
        { sys_id: 'inc-2', number: 'INC2', assigned_to: { display_value: 'Beth Anglin', value: ${JSON.stringify(USER_A)} } },
      ],
    };
    globalThis.fetch = async req => {
      const url = new URL(req.url);
      fs.appendFileSync(${JSON.stringify(requests)}, req.method + ' ' + url.pathname + '\\n');
      if (req.method !== 'GET' || url.origin !== 'https://fixture.example.test') throw new Error('Unexpected request');
      if (url.pathname === '/api/now/stats/incident') return Response.json({ result: { stats: { count: '2' } } });
      if (url.pathname === '/api/now/stats/sys_user_has_role') return Response.json({ result: [{ stats: { count: '1' } }, { stats: { count: '1' } }] });
      const rows = tables[url.pathname.replace('/api/now/table/', '')];
      if (!rows) throw new Error('Unexpected path ' + url.pathname);
      return Response.json({ result: rows });
    };
  `);
  const env = { ...process.env, HOME: directory, XDG_CONFIG_HOME: directory, XDG_CACHE_HOME: directory,
    SERVICENOW_INSTANCE_URL: '', SERVICENOW_FORMAT: '', JSN_NO_HEADER: '1', JSN_NO_PROMPTS: '1', CI: '1',
    JSN_NO_VERSION_CHECK: '1', JSN_NO_SKILL_CHECK: '1' };
  return args => {
    fs.rmSync(requests, { force: true });
    const result = spawnSync(process.execPath, ['--import', pathToFileURL(preload).href,
      fileURLToPath(new URL('../bin/jsn.js', import.meta.url)), ...args, '--instance', 'https://fixture.example.test'],
    { env, cwd: directory, encoding: 'utf8', timeout: 15000 });
    return { status: result.status, stdout: result.stdout, stderr: result.stderr, requests: fs.existsSync(requests) ? fs.readFileSync(requests, 'utf8').trim().split('\n') : [] };
  };
}

test('roles holders --csv keeps the group columns a later row adds', t => {
  const header = 'sys_id,user,user_name,name,active,web_service_access_only,via,inherited,inh_count,state,role_sys_id,user_readable,group,group_name';
  assert.deepEqual(cli(t)(['roles', 'holders', 'itil', '--csv']), {
    status: 0,
    stdout: `${header}\nrow-a,${USER_A},beth.anglin,Beth Anglin,true,false,direct,false,,active,${ROLE},true,,\nrow-b,${USER_B},fred.luddy,Fred Luddy,true,false,group,true,1,active,${ROLE},true,${GROUP},Service Desk\n`,
    stderr: '',
    requests: ['GET /api/now/table/sys_user_role', 'GET /api/now/stats/sys_user_has_role', 'GET /api/now/table/sys_user_has_role', 'GET /api/now/table/sys_user', 'GET /api/now/table/sys_user_group'],
  });
});

test('records list --csv stays byte for byte what main wrote, since records list already fills missing columns', t => {
  assert.deepEqual(cli(t)(['records', 'list', '--table', 'incident', '--columns', 'number,short_description,assigned_to', '--csv']), {
    status: 0,
    stdout: 'sys_id,number,short_description,assigned_to\ninc-1,INC1,"Printer, jammed",\ninc-2,INC2,,Beth Anglin\n',
    stderr: '',
    requests: ['GET /api/now/table/incident', 'GET /api/now/stats/incident'],
  });
});
