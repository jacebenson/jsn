import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveRecord } from '../src/resolve-record.js';
import { listRecords, updateRecord, deleteRecord } from '../src/records-engine.js';

const execute = promisify(execFile);
const cli = fileURLToPath(new URL('../bin/jsn.js', import.meta.url));
function memorySdk(rows, calls = []) {
  return { list: async (table, params) => {
    calls.push({ table, params: Object.fromEntries(params) });
    const query = params.get('sysparm_query');
    const [, field, op, value] = query.match(/^(\w+)(STARTSWITH|ENDSWITH|=)(.*)$/);
    return rows.filter(row => op === '=' ? row[field] === value : op === 'STARTSWITH'
      ? row[field]?.startsWith(value) : row[field]?.endsWith(value)).slice(0, Number(params.get('sysparm_limit')));
  } };
}
test('resolver preserves exact human precedence, supports legacy ids and disambiguates collisions', async () => {
  const rows = [{ sys_id: 'legacy-id', name: 'Other' }, { sys_id: 'other-id', name: 'legacy-id' }];
  const sdk = memorySdk(rows);
  assert.equal((await resolveRecord(sdk, { table: 'x_custom', identifier: 'legacy-id', matchField: 'name' })).sys_id, 'other-id');
  assert.equal((await resolveRecord(sdk, { table: 'x_custom', identifier: 'legacy-id', identifierField: 'sys_id' })).sys_id, 'legacy-id');
  assert.equal((await resolveRecord(sdk, { table: 'x_custom', identifier: 'legacy-id', matchField: 'number' })).sys_id, 'legacy-id');
});
test('exact, prefix and suffix lookups are bounded and never pick ambiguous or missing records', async () => {
  const rows = [{ sys_id: 'prefix-one-tail' }, { sys_id: 'prefix-two-other' }];
  const calls = [];
  const sdk = memorySdk(rows, calls);
  await assert.rejects(resolveRecord(sdk, { table: 'x_custom', identifier: 'prefix' }), error => {
    assert.equal(error.code, 'ambiguous'); assert.equal(error.resolution.mode, 'prefix');
    assert.equal(error.resolution.matches, 2); assert.equal(error.resolution.at_least, true); return true;
  });
  assert.equal((await resolveRecord(sdk, { table: 'x_custom', identifier: '-tail' })).sys_id, 'prefix-one-tail');
  await assert.rejects(resolveRecord(sdk, { table: 'x_custom', identifier: 'absent' }), error => {
    assert.equal(error.code, 'not_found'); assert.equal(error.resolution.mode, 'suffix');
    assert.equal(error.resolution.matches, 0); assert.equal(error.resolution.attempts.length, 3); return true;
  });
  await assert.rejects(resolveRecord(memorySdk([{ sys_id: 'same' }, { sys_id: 'same' }]), { table: 'x_custom', identifier: 'same' }), error => error.code === 'ambiguous' && error.resolution.mode === 'exact');
  assert.ok(calls.every(call => call.params.sysparm_limit === '2'));
});
test('display-only sys_id wrappers cannot become mutation destinations', async () => {
  let writes = 0;
  const sdk = { list: async () => [{ sys_id: { display_value: 'not-a-raw-id' } }],
    update: async () => { writes++; }, delete: async () => { writes++; } };
  await assert.rejects(updateRecord(sdk, { table: 'x_custom', identifier: 'Named', data: {} }), /no readable sys_id/);
  await assert.rejects(deleteRecord(sdk, { table: 'x_custom', identifier: 'Named' }), /no readable sys_id/);
  assert.equal(writes, 0);
});
test('explicit human fields do not fall back to partial ids and validation precedes reads', async () => {
  const calls = [], sdk = memorySdk([{ sys_id: 'has-fragment' }], calls);
  await assert.rejects(resolveRecord(sdk, { table: 'x_custom', identifier: 'fragment', identifierField: 'number' }), error => error.code === 'not_found');
  assert.equal(calls.length, 1);
  for (const opts of [{ table: 'x^ORbad' }, { identifierField: 'name^ORbad' }, { identifier: 'x^OR1=1' }]) {
    await assert.rejects(resolveRecord(sdk, { table: 'x_custom', identifier: 'safe', ...opts }));
  }
  assert.equal(calls.length, 1);
});
test('CRUD transport shares bounded resolution and retains raw reference values', async () => {
  const calls = [], sdk = memorySdk([{ sys_id: 'full-legacy', name: 'Named' }], calls);
  const writes = [];
  sdk.update = async (table, id, data) => { writes.push(['update', table, id, data]); return data; };
  sdk.delete = async (table, id) => writes.push(['delete', table, id]);
  await updateRecord(sdk, { table: 'x_custom', identifier: 'legacy', data: { active: true } });
  await deleteRecord(sdk, { table: 'x_custom', identifier: 'full-' });
  assert.deepEqual(writes, [['update', 'x_custom', 'full-legacy', { active: true }], ['delete', 'x_custom', 'full-legacy']]);
  await assert.rejects(updateRecord(sdk, { table: 'x_custom', identifier: 'missing', data: {} }));
  assert.equal(writes.length, 2);
  const parameters = new URLSearchParams({ sysparm_query: 'name=Named' });
  await listRecords(sdk, { table: 'x_custom', params: parameters, displayValues: 'both' });
  assert.equal(calls.at(-1).params.sysparm_display_value, 'all');
  assert.equal(parameters.has('sysparm_display_value'), false);
});

test('real CLI resolves generic/ticket/factory reads and writes without subprocess dispatch or unsafe targets', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'jsn records engine '));
  let server;
  t.after(async () => {
    if (server?.listening) await new Promise(resolve => server.close(resolve));
    await fs.rm(directory, { recursive: true, force: true });
  });
  const rows = [{ sys_id: 'legacy-target', number: 'INC001', name: 'Named', short_description: 'Fixture',
    assigned_to: { value: 'raw-user', display_value: 'Display User' } },
  { sys_id: 'legacy-second', number: 'INC002', name: 'Second' }];
  const requests = [], writes = [];
  server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://fixture.invalid');
    requests.push({ method: req.method, url });
    const parts = url.pathname.split('/');
    res.setHeader('Content-Type', 'application/json');
    if (url.pathname === '/angular.do') { res.end('{}'); return; }
    if (url.pathname === '/api/now/table/sys_db_object') { res.end(JSON.stringify({ result: [{ sys_id: 'table', name: url.searchParams.get('sysparm_query').split('=')[1], super_class: '' }] })); return; }
    if (url.pathname.startsWith('/api/now/stats/')) { res.end(JSON.stringify({ result: { stats: { count: '2' } } })); return; }
    if (req.method !== 'GET') {
      let body = ''; for await (const chunk of req) body += chunk;
      writes.push({ method: req.method, id: parts[5], data: body ? JSON.parse(body) : null });
      res.end(JSON.stringify({ result: { ...rows[0], ...(body ? JSON.parse(body) : {}) } })); return;
    }
    let found;
    if (parts[5]) found = rows.find(row => row.sys_id === parts[5]);
    else {
      const query = url.searchParams.get('sysparm_query') || '';
      const match = query.match(/^(\w+)(STARTSWITH|ENDSWITH|=)([^^]*)/);
      found = match ? rows.filter(row => match[2] === '=' ? row[match[1]] === match[3]
        : match[2] === 'STARTSWITH' ? row[match[1]]?.startsWith(match[3]) : row[match[1]]?.endsWith(match[3])) : rows;
      const offset = Number(url.searchParams.get('sysparm_offset') || 0);
      found = found.slice(offset, offset + Number(url.searchParams.get('sysparm_limit') || 20));
    }
    const mode = url.searchParams.get('sysparm_display_value');
    const convert = row => row && Object.fromEntries(Object.entries(row).map(([key, value]) => [key,
      value && typeof value === 'object' ? mode === 'all' ? value : mode === 'true' ? value.display_value : value.value : value]));
    res.end(JSON.stringify({ result: Array.isArray(found) ? found.map(convert) : convert(found) }));
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const instance = `http://127.0.0.1:${server.address().port}`;
  await fs.mkdir(path.join(directory, 'servicenow'));
  await fs.writeFile(path.join(directory, 'servicenow', 'config.json'), JSON.stringify({ default_profile: 'other', profiles: {
    selected: { instance_url: instance, auth_method: 'basic', username: 'fixture', include_counts: true },
    other: { instance_url: 'http://example.invalid', auth_method: 'basic' },
    readonly: { instance_url: instance, auth_method: 'basic', read_only: true },
  } }));
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(SN_|SERVICENOW_)/i.test(key)));
  Object.assign(env, { JSN_DATA_HOME: path.join(directory, 'data'), XDG_CONFIG_HOME: directory, XDG_CACHE_HOME: directory, PATH: '', SN_USERNAME: 'fixture', SN_PASSWORD: 'fixture-secret',
    JSN_NO_VERSION_CHECK: '1', JSN_NO_SKILL_CHECK: '1', JSN_NO_PROMPTS: '1', JSN_NO_HEADER: '1' });
  async function run(args, code = 0, profile = 'selected') {
    let result;
    try { result = { ...await execute(process.execPath, [cli, '--profile', profile, ...args, '--json'], { cwd: directory, env, timeout: 15000 }), code: 0 }; }
    catch (error) { result = error; }
    assert.equal(result.code, code, result.stderr || result.stdout);
    assert.ok(!(result.stdout + result.stderr).includes('fixture-secret'));
    return JSON.parse(result.stdout);
  }
  // Pagination is a wire/output contract, not only a URLSearchParams unit test.
  for (const command of [['records', 'list', '--table', 'x_custom', '--no-count'], ['incidents', 'list']]) {
    const start = requests.length;
    const page = await run([...command, '--columns', 'number,assigned_to', '--limit', '1', '--offset', '1', '--display-values', 'both']);
    assert.equal(page.data.records[0].number, 'INC002');
    // A ticket read reports page fullness (records.length === limit) because it
    // has no count to compare against; the --no-count records read cannot know.
    const expectedPagination = command[0] === 'records'
      ? { limit: 1, offset: 1 }
      : { limit: 1, offset: 1, hasMore: true };
    assert.deepEqual(page.data.pagination, expectedPagination);
    const reads = requests.slice(start).filter(request => request.url.pathname.startsWith('/api/now/'));
    assert.equal(reads.length, 1, 'one page read, no count, metadata or eager relationships');
    assert.equal(reads[0].url.searchParams.get('sysparm_offset'), '1');
    assert.equal(reads[0].url.searchParams.get('sysparm_limit'), '1');
    assert.equal(reads[0].url.searchParams.get('sysparm_display_value'), 'all');
  }
  const countStart = requests.length;
  const counted = await run(['records', 'list', '--table', 'x_custom', '--limit', '1', '--offset', '1', '--count']);
  assert.equal(counted.data.pagination.total, 2);
  assert.equal(requests.slice(countStart).filter(request => request.url.pathname.startsWith('/api/now/')).length, 2, 'explicit count adds exactly one aggregate request');
  assert.equal(requests.at(-1).url.pathname, '/api/now/stats/x_custom');
  const base = ['records', 'get', '--table', 'x_custom', '--sys-id', 'legacy-target'];
  const before = requests.length;
  assert.equal((await run(base)).data.assigned_to, 'Display User');
  assert.equal(requests.slice(before).filter(r => r.url.pathname === '/api/now/table/x_custom').length, 1, 'generic exact get reuses its lookup result');
  assert.equal((await run([...base, '--display-values', 'raw'])).data.assigned_to, 'raw-user');
  assert.deepEqual((await run([...base, '--display-values', 'both'])).data.assigned_to, rows[0].assigned_to);
  assert.equal((await run(['records', 'get', '--table', 'incident', '--identifier', 'INC001', '--identifier-field', 'number'])).data.sys_id, 'legacy-target');
  assert.equal((await run(['incidents', 'show', 'INC001'])).data.assigned_to.value, 'raw-user');
  assert.equal((await run(['includes', 'show', 'Named'])).data.sys_id, 'legacy-target');
  const ambiguous = await run(['records', 'get', '--table', 'x_custom', '--sys-id', 'legacy-'], 1);
  assert.equal(ambiguous.code, 'ambiguous'); assert.equal(ambiguous.resolution.mode, 'prefix');
  const partial = await run(['records', 'update', '--table', 'x_custom', '--sys-id', 'target', '-f', 'short_description=Changed'], 1);
  assert.equal(partial.code, 'not_found'); assert.equal(partial.resolution.mode, 'exact'); assert.equal(writes.length, 0, 'a write never matches part of a sys_id');
  const absent = await run(['records', 'get', '--table', 'x_custom', '--sys-id', 'absent'], 1);
  assert.equal(absent.code, 'not_found'); assert.equal(absent.resolution.matches, 0);
  await run(['records', 'update', '--table', 'x_custom', '--sys-id', 'legacy-target', '-f', 'short_description=Changed']);
  assert.equal(writes.at(-1).id, 'legacy-target');
  await run(['incidents', 'update', 'INC001', '-f', 'short_description=Ticket']);
  assert.equal(writes.at(-1).id, 'legacy-target');
  const n = writes.length;
  await run(['records', 'delete', '--table', 'x_custom', '--sys-id', 'legacy-target'], 1);
  assert.equal(writes.length, n, 'unapproved delete cannot write');
  await run(['records', 'delete', '--table', 'x_custom', '--sys-id', 'legacy-target', '--force']);
  assert.equal(writes.at(-1).id, 'legacy-target');
  const count = requests.length;
  await run(['records', 'update', '--table', 'x_custom', '--sys-id', 'target', '-f', 'short_description=Blocked'], 1, 'readonly');
  assert.equal(requests.length, count, 'read-only guard blocks before any lookup or mutation');
  assert.ok(requests.filter(r => !r.url.searchParams.has('sysparm_fields') && r.url.searchParams.has('sysparm_query') && /^(?:sys_id|number|name)(?:=|STARTSWITH|ENDSWITH)/.test(r.url.searchParams.get('sysparm_query')))
    .every(r => r.url.searchParams.get('sysparm_limit') === '2'));
});

test('a write addressed by text only part of a sys_id matches is refused before any write; reads keep the fallback', async t => {
  const { contextArgs, contextResponse } = await import('./helpers/intended-context.js');
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'jsn exact writes '));
  let server;
  t.after(async () => {
    if (server?.listening) await new Promise(resolve => server.close(resolve));
    await fs.rm(directory, { recursive: true, force: true });
  });
  // sys_ids are hex, so a name such as ada and a bare number such as 10 are valid fragments of one.
  const USER = '714e5fbe3bbe3a50e1716b8aa4e45ada', INC = '10a1b2c3d4e5f60718293a4b5c6d7e8f', ROLE = 'abc0b2c3d4e5f60718293a4b5c6d7e8f';
  const ticket = { sys_id: INC, number: 'INC0012345', short_description: 'Payroll is down', state: '2' };
  const tables = {
    sys_user: [{ sys_id: USER, user_name: 'mms-service-account', name: 'MMS Service Account', active: 'true', locked_out: 'true', password_needs_reset: 'false',
      failed_attempts: '5', last_login_time: '', web_service_access_only: 'false', internal_integration_user: 'false' }],
    incident: [ticket], task: [ticket],
    sys_user_role: [{ sys_id: ROLE, name: 'x_payroll.approver', sys_scope: 'global' }],
    sc_cat_item: [{ sys_id: ROLE, name: 'Report a security incident' }],
    ...Object.fromEntries(['sys_script_fix', 'sys_hub_flow', 'sys_hub_action_type_definition', 'scan_check', 'scan_check_suite', 'ecc_agent'].map(name => [name, [{ sys_id: ROLE, name: 'Named', sys_scope: 'global', active: 'true' }]])),
    sys_user_grmember: [{ sys_id: ROLE, user: USER, group: INC }],
  };
  const requests = [];
  server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://fixture.invalid');
    const query = url.searchParams.get('sysparm_query') || '';
    let body = ''; for await (const chunk of req) body += chunk;
    requests.push({ method: req.method, path: url.pathname, query });
    res.setHeader('Content-Type', 'application/json');
    if (!url.pathname.startsWith('/api/')) { res.end('{}'); return; }
    const [, , , , table, id] = url.pathname.split('/');
    const context = !(table === 'sys_user' && !/user_name=fixture|javascript/.test(query)) && contextResponse(url);
    if (context) { res.end(JSON.stringify(context)); return; }
    if (table === 'sys_db_object') { res.end(JSON.stringify({ result: [{ sys_id: 'd'.repeat(32), name: query.split('=')[1], super_class: '' }] })); return; }
    if (url.pathname.endsWith('/submit_producer')) { res.end(JSON.stringify({ result: { sys_id: 'f'.repeat(32), number: 'SIR0001', table: 'sn_si_incident' } })); return; }
    const rows = tables[table] || [];
    if (req.method !== 'GET') { res.end(JSON.stringify({ result: { ...rows.find(row => row.sys_id === id), ...(body ? JSON.parse(body) : {}) } })); return; }
    if (id) { res.end(JSON.stringify({ result: rows.find(row => row.sys_id === id) || null })); return; }
    const [, field, op, value] = query.match(/^(\w+)(STARTSWITH|ENDSWITH|=)([^^]*)/) || [];
    const found = rows.filter(row => op === '=' ? row[field] === value : op === 'STARTSWITH' ? row[field]?.startsWith(value) : row[field]?.endsWith(value));
    res.end(JSON.stringify({ result: found.slice(0, Number(url.searchParams.get('sysparm_limit') || 20)) }));
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  await fs.mkdir(path.join(directory, 'servicenow'));
  await fs.writeFile(path.join(directory, 'servicenow', 'config.json'), JSON.stringify({ default_profile: 'selected', profiles: {
    selected: { instance_url: `http://127.0.0.1:${server.address().port}`, auth_method: 'basic', username: 'fixture' } } }));
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(SN_|SERVICENOW_)/i.test(key)));
  Object.assign(env, { JSN_DATA_HOME: path.join(directory, 'data'), XDG_CONFIG_HOME: directory, XDG_CACHE_HOME: directory, PATH: '', SN_USERNAME: 'fixture', SN_PASSWORD: 'fixture-secret',
    JSN_NO_VERSION_CHECK: '1', JSN_NO_SKILL_CHECK: '1', JSN_NO_PROMPTS: '1', JSN_NO_HEADER: '1' });
  async function run(args, code = 0) {
    const start = requests.length;
    let result;
    try { result = { ...await execute(process.execPath, [cli, ...args, '--json'], { cwd: directory, env, timeout: 15000 }), code: 0 }; }
    catch (error) { result = error; }
    assert.equal(result.code, code, `${args.join(' ')}: ${result.stderr || result.stdout}`);
    const sent = requests.slice(start);
    return { ...JSON.parse(result.stdout || '{}'), stderr: result.stderr, writes: sent.filter(r => r.method !== 'GET' && r.path !== '/angular.do'), partial: sent.filter(r => /^sys_id(STARTSWITH|ENDSWITH)/.test(r.query)) };
  }

  for (const args of [
    ['users', 'update', 'ada', '-f', 'active=false'], ['users', 'delete', 'ada', '--force'],
    ['incidents', 'update', '10', '-f', 'state=7'], ['incidents', 'delete', '10', '--force'],
    ['tickets', 'update', '10', '-f', 'state=7'], ['tickets', 'delete', '10', '--force'],
    ['roles', 'update', 'abc', '-f', 'description=Changed', ...contextArgs], ['roles', 'delete', 'abc', '--force', ...contextArgs],
    ['flows', 'delete', 'abc', '--force', ...contextArgs], ['actions', 'delete', 'abc', '--force', ...contextArgs],
    ['scan', 'checks', 'delete', 'abc', '--force', ...contextArgs], ['fixscripts', 'run', 'abc', '--yes', ...contextArgs],
    ['catalogitems', 'variables', 'add', 'abc', '--name', 'reason', '--type', 'single_line_text', '--label', 'Reason', '--yes', ...contextArgs],
    ['records', 'revert', 'incident', '10', '--force'], ['users', 'unlock', 'ada', '--yes'],
    ['flows', 'publish', 'abc', '--force', ...contextArgs], ['flows', 'update', 'abc', '--data', '{}', '--force', ...contextArgs],
    ['flows', 'clone', 'abc', '--name', 'Copy', '--force', ...contextArgs], ['flows', 'unlock', 'abc', '--force'], ['flows', 'settings', 'abc', '--logging', 'WARN', '--yes'],
    ['actions', 'update', 'abc', '--data', '{}', ...contextArgs], ['actions', 'test', 'abc', '--force'],
    ['scan', 'checks', 'update', 'abc', '-f', 'name=Changed', ...contextArgs], ['scan', 'checks', 'activate', 'abc', ...contextArgs],
    ['scan', 'suites', 'add-check', 'abc', '--check', 'Named', ...contextArgs], ['scan', 'suites', 'remove-check', 'Named', '--check', 'abc', ...contextArgs],
    ['scan', 'run', '--scope', 'global', '--suite', 'abc', ...contextArgs],
    ['midservers', 'remove', 'abc', '--force'], ['midservers', 'validate', 'abc'], ['midservers', 'execute', 'abc', '--command', 'hostname'],
    ['catalogitems', 'create', '--name', 'abc', '--variables', '{}', ...contextArgs],
    ['records', 'update', '--table', 'incident', '--sys-id', '10', '-f', 'state=7'],
    ['records', 'delete', '--table', 'incident', '--sys-id', '10', '--force'],
  ]) {
    const refused = await run(args, 1);
    assert.equal(refused.code, 'not_found', `${args.join(' ')}: ${refused.stderr}`);
    assert.deepEqual([refused.writes, refused.partial], [[], []], args.join(' '));
    assert.equal(refused.resolution.mode, 'exact');
    assert.doesNotMatch(refused.hint, /longer/, 'a write never suggests a longer fragment');
  }

  // An unconfirmed delete's hint reads the row the delete would take, exactly.
  const hinted = await run(['records', 'delete', '--table', 'sys_user_grmember', '--sys-id', 'abc'], 1);
  assert.deepEqual([hinted.code, hinted.writes, hinted.partial], ['confirmation_required', [], []]);

  // The same text still finds the record on a read, as before.
  assert.equal((await run(['users', 'show', 'ada'])).data.sys_id, USER);
  assert.equal((await run(['incidents', 'show', '10'])).data.sys_id, INC);
  assert.equal((await run(['roles', 'show', 'abc'])).data.sys_id, ROLE);
  assert.equal((await run(['records', 'get', '--table', 'incident', '--sys-id', '10'])).data.sys_id, INC);
  assert.equal((await run(['flows', 'settings', 'abc'])).data.flow.sys_id, ROLE, 'flows settings with no level only reads');

  // An exact name or number and a full sys_id still write.
  for (const [args, method, target] of [
    [['users', 'update', 'mms-service-account', '-f', 'active=false'], 'PUT', `/sys_user/${USER}`],
    [['users', 'delete', USER, '--force'], 'DELETE', `/sys_user/${USER}`],
    [['incidents', 'update', 'INC0012345', '-f', 'state=7'], 'PUT', `/incident/${INC}`],
    [['tickets', 'delete', INC, '--force'], 'DELETE', `/task/${INC}`],
    [['roles', 'delete', 'x_payroll.approver', '--force', ...contextArgs], 'DELETE', `/sys_user_role/${ROLE}`],
    [['catalogitems', 'create', '--name', 'Report a security incident', '--variables', '{}', ...contextArgs], 'POST', `/items/${ROLE}/submit_producer`],
    [['records', 'update', '--table', 'incident', '--sys-id', INC, '-f', 'state=7'], 'PUT', `/incident/${INC}`],
  ]) {
    const { writes } = await run(args);
    assert.deepEqual(writes.map(w => [w.method, w.path.endsWith(target)]), [[method, true]], args.join(' '));
  }
});
