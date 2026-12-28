import assert from 'node:assert/strict';
import { test } from 'node:test';
import os from 'node:os';
import http from 'node:http';
import { once } from 'node:events';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Independent synthetic provider probe. No real credentials or instance.
const execute = promisify(execFile);
test('public executable rejects all unproved mutation branches before any provider write', async () => {
const checkout = fileURLToPath(new URL('../../', import.meta.url));
const cli = path.join(checkout, 'cli/bin/jsn.js');
const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'jsn549-public-'));
const id = x => x.repeat(32);
const definitions = [
  { sys_id: id('1'), name: 'incident', super_class: id('2') },
  { sys_id: id('2'), name: 'task', super_class: '' },
  { sys_id: id('3'), name: 'sys_user', super_class: '' },
  { sys_id: id('5'), name: 'sys_update_xml', super_class: '' },
  ...['sys_hub_action_type_definition', 'scan_check', 'scan_check_suite'].map((name, i) => ({ sys_id: id('bcd'[i]), name, super_class: '' })),
];
const dictionary = [
  ...['sys_id', 'name', 'active', 'short_description'].map(element => ({ sys_id: element, name: 'task', element, internal_type: 'string', reference: '' })),
  { sys_id: 'number', name: 'incident', element: 'number', internal_type: 'string', reference: '' },
  { sys_id: 'caller', name: 'incident', element: 'caller_id', internal_type: 'reference', reference: 'sys_user' },
  ...['sys_id', 'name', 'nameINTERNAL', 'user_name', 'email'].map(element => ({ sys_id: `user-${element}`, name: 'sys_user', element, internal_type: 'string', reference: '' })),
  ...['sys_id', 'name', 'target_name', 'update_set'].map(element => ({ sys_id: `xml-${element}`, name: 'sys_update_xml', element, internal_type: 'string', reference: '' })),
  ...['sys_hub_action_type_definition', 'scan_check', 'scan_check_suite'].map(name => ({ sys_id: `${name}-active`, name, element: 'active', internal_type: 'boolean', reference: '' })),
];
let rows;
const requests = [];
function selectMetadata(source, query) {
  let result = source;
  const match = query.match(/(?:^|\^)name(IN|=)([^^]*)/);
  if (match) result = result.filter(row => match[1] === 'IN' ? match[2].split(',').includes(row.name) : row.name === match[2]);
  const key = query.match(/(?:^|\^)sys_id=([^^]*)/);
  if (key) result = result.filter(row => row.sys_id === key[1]);
  return result;
}
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://fixture.invalid');
  requests.push({ method: req.method, path: url.pathname, query: url.searchParams.get('sysparm_query') });
  res.setHeader('Content-Type', 'application/json');
  const query = url.searchParams.get('sysparm_query') || '';
  const table = url.pathname.split('/')[4];
  let result;
  if (url.pathname === '/angular.do') result = {};
  else if (url.pathname.startsWith('/api/now/stats/')) {
    const population = table === 'sys_dictionary' ? selectMetadata(dictionary, query) : table === 'sys_db_object' ? selectMetadata(definitions, query) : rows;
    result = { stats: { count: String(population.length) } };
  } else if (table === 'sys_db_object') result = url.pathname.split('/')[5] ? definitions.find(row => row.sys_id === url.pathname.split('/')[5]) : selectMetadata(definitions, query);
  else if (table === 'sys_dictionary') result = selectMetadata(dictionary, query);
  else if (table === 'sys_dictionary_override') result = [];
  else if (table === 'sys_user') result = [{ sys_id: id('4'), user_name: 'fixture', name: 'Fixture user', email: 'fixture@example.invalid' }];
  else if (table === 'incident') {
    if (req.method === 'DELETE') { rows = []; result = {}; }
    else if (req.method !== 'GET') {
      let body = ''; for await (const chunk of req) body += chunk;
      result = { ...rows[0], ...(body ? JSON.parse(body) : {}) };
    } else result = [...rows]; // Deliberately accepts/ignores bad terms, the danger being guarded.
  } else if (url.pathname === '/api/now/v1/batch') {
    res.statusCode = 404; result = { error: 'fixture batch unsupported' };
  } else { res.statusCode = 404; result = { error: 'fixture endpoint unavailable' }; }
  if (Array.isArray(result)) {
    res.setHeader('X-Total-Count', String(result.length));
    const offset = Number(url.searchParams.get('sysparm_offset') || 0);
    const limit = Number(url.searchParams.get('sysparm_limit') || 10000);
    result = result.slice(offset, offset + limit);
  }
  res.end(JSON.stringify({ result }));
});
server.listen(0, '127.0.0.1'); await once(server, 'listening');
try {
  const instance = `http://127.0.0.1:${server.address().port}`;
  await fs.mkdir(path.join(directory, 'servicenow'), { recursive: true });
  await fs.writeFile(path.join(directory, 'servicenow/config.json'), JSON.stringify({ default_profile: 'selected', profiles: {
    selected: { instance_url: instance, auth_method: 'basic', username: 'fixture' },
  } }));
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(SN_|SERVICENOW_|JSN_)/i.test(name)));
  Object.assign(env, { HOME: directory, XDG_CONFIG_HOME: directory, XDG_CACHE_HOME: directory, JSN_DATA_HOME: path.join(directory, 'data'), PATH: '',
    SN_USERNAME: 'fixture', SN_PASSWORD: 'synthetic-probe-password', JSN_NO_VERSION_CHECK: '1', JSN_NO_SKILL_CHECK: '1', JSN_NO_PROMPTS: '1', JSN_NO_HEADER: '1' });
  const cases = [
    ...['^', 'OR', 'NQ', 'AND', '^EQ', 'name=fixture^OR', 'name=fixture^NQ', 'name=fixture^AND'].map(query => ({
      name: `local syntax rejection ${query}`, args: ['records', 'delete-many', '--table', 'incident', '--query', query, '--yes', '--expect-count', '1', '--limit', '1'], rejected: true, zeroWrites: true, local: true })),
    ...['', ' '].map(query => ({ name: 'empty bulk filter', args: ['records', 'bulk', '--table', 'incident', '--query', query, '-f', 'active=false', '--execute', '--force'], rejected: true, zeroWrites: true, local: true })),
    ...[{}, { display_value: 'Task' }].map(parent => ({ name: 'malformed ancestor bulk refusal', parent, args: ['records', 'bulk', '--table', 'incident', '--query', 'name=fixture', '-f', 'active=false', '--execute', '--force', '--refresh-metadata'], rejected: true, zeroWrites: true })),
    { name: 'ambiguous dot-walk bulk refusal', args: ['records', 'bulk', '--table', 'incident', '--query', 'caller_id.nameINTERNAL.foo=x', '-f', 'active=false', '--execute', '--force'], rejected: true, zeroWrites: true },
    { name: 'valid terminal EQ deletion', args: ['records', 'delete-many', '--table', 'incident', '--query', 'name=fixture^EQ', '--yes', '--expect-count', '1', '--limit', '1', '--refresh-metadata'], rejected: false, zeroWrites: false, expectedWrites: 1 },
    { name: 'valid terminal EQ read', parent: { value: '' }, args: ['records', 'list', '--table', 'incident', '--query', 'name=fixture^EQ', '--no-count', '--refresh-metadata'], rejected: false, zeroWrites: true },

    { name: 'operator typo read', args: ['records', 'list', '--table', 'incident', '--query', 'nameSTARTWITHfixture', '--no-count'], rejected: true, zeroWrites: true },
    { name: 'ampersand join read', args: ['records', 'list', '--table', 'incident', '--query', 'name=fixture&active=true', '--no-count'], rejected: true, zeroWrites: true },
    { name: 'ampersand join delete mutation', args: ['records', 'delete-many', '--table', 'incident', '--query', 'name=fixture&active=true', '--yes', '--expect-count', '1', '--limit', '1'], rejected: true, zeroWrites: true },
    // Spellings the instance ignores, so every row would match: refused with the spelling it reads.
    ...[['nameNOTINfixture', 'nameNOT INfixture'], ['nameNOTLIKEfixture', 'nameNOT LIKEfixture'], ['nameNOTINPRODUCTION', 'nameNOT INPRODUCTION'], ['name=fixture^orderbyname', 'ORDERBYDESCfield, in capitals'], ['name=fixture^OrderByDescname', 'ORDERBYDESCfield, in capitals'],
      ['name=fixture AND active=true', 'name=fixture^active=true', true], ['name=fixture or active=true', 'name=fixture^ORactive=true', true]].flatMap(([query, hint, schema]) => [
      { name: `ignored spelling read ${query}`, args: ['records', 'list', '--table', 'incident', '--query', query, '--no-count'], rejected: true, zeroWrites: true, local: !schema, recordFree: true, hint },
      { name: `ignored spelling bulk mutation ${query}`, args: ['records', 'bulk', '--table', 'incident', '--query', query, '-f', 'short_description=changed', '--execute', '--force'], rejected: true, zeroWrites: true, local: !schema, recordFree: true, hint },
    ]),
    // DYNAMIC takes a dynamic filter option's sys_id; the instance answers any other value with no rows, not an error.
    ...[['caller_idDYNAMIC.nameLIKEfixture', 'caller_id.nameLIKEfixture'], ['caller_idDYNAMICFixture user', 'sys_filter_option_dynamic'], [`caller_idIN_HIERARCHY_DYNAMIC${id('6')}`, 'sys_filter_option_dynamic']].map(([query, hint]) => ({
      name: `dynamic without an option read ${query}`, args: ['records', 'list', '--table', 'incident', '--query', query, '--no-count'], rejected: true, zeroWrites: true, local: true, recordFree: true, hint })),
    { name: 'dynamic without an option bulk mutation', args: ['records', 'bulk', '--table', 'incident', '--query', 'caller_idDYNAMIC.nameLIKEfixture', '-f', 'short_description=changed', '--execute', '--force'], rejected: true, zeroWrites: true, local: true, hint: 'caller_id.nameLIKEfixture' },
    ...[`caller_idDYNAMIC${id('e')}`, `caller_idIN_HIERARCHY_DYNAMIC${id('6')}%40${id('e')}`, 'short_descriptionLIKEDYNAMIC routing'].map(query => ({
      name: `dynamic option read ${query}`, args: ['records', 'list', '--table', 'incident', '--query', query, '--no-count'], rejected: false, zeroWrites: true })),
    { name: 'AND and or inside a searched value read', args: ['records', 'list', '--table', 'incident', '--query', 'short_descriptionLIKESalt AND pepper or vinegar', '--no-count'], rejected: false, zeroWrites: true },
    { name: 'or before a searched URL holding & read', args: ['records', 'list', '--table', 'incident', '--query', 'short_descriptionLIKEopen or edit nav_to.do?uri=x.do&name=abc', '--no-count'], rejected: false, zeroWrites: true },
    { name: 'AND and OR in one clause read', args: ['records', 'list', '--table', 'incident', '--query', 'name=fixture AND active=true OR short_description=x', '--no-count'], rejected: true, zeroWrites: true, recordFree: true, hint: '(a and b) or c needs ^NQ' },
    { name: '& and OR in one clause read', args: ['records', 'list', '--table', 'incident', '--query', 'name=fixture & activeISNOTEMPTY OR short_descriptionLIKEx', '--no-count'], rejected: true, zeroWrites: true, recordFree: true, hint: '(a and b) or c needs ^NQ' },
    // A join left in a value (unknown field, or after an assignment) withholds the corrected query, which would still hold it.
    { name: 'AND before an unknown field read', args: ['records', 'list', '--table', 'incident', '--query', 'name=fixture AND active=true AND bogus=1', '--no-count'], rejected: true, zeroWrites: true, recordFree: true, hint: 'Join conditions with ^, not AND, and leave out' },
    { name: 'OR after an & join read', args: ['records', 'list', '--table', 'incident', '--query', 'name=fixture & active=true OR short_description=x', '--no-count'], rejected: true, zeroWrites: true, recordFree: true, hint: 'Join conditions with ^, not &, and leave out' },
    { name: 'unknown later OR/NQ term bulk mutation', args: ['records', 'bulk', '--table', 'incident', '--query', 'nameSTARTSWITHfixture^ORbogus=1^NQactive=true', '-f', 'short_description=changed', '--execute', '--force', '--limit', '1'], rejected: true, zeroWrites: true },
    { name: 'unknown field update set move', args: ['updatesets', 'move', '--from', id('6'), '--to', id('7'), '--query', 'target_nmae=FooUtils', '--expect-count', '1', '--yes'], rejected: true, zeroWrites: true },
    ...[['actions', 'test'], ['actions', 'delete'], ['scan', 'checks', 'deactivate'], ['scan', 'suites', 'delete']].map(verb => ({
      name: `stray filter on ${verb.join(' ')}`, args: [...verb, id('8'), '--query=active=true', '--expect-scope', 'global', '--expect-update-set', id('9'), '--force'], rejected: true, zeroWrites: true })),
    { name: 'operator typo delete mutation', args: ['records', 'delete-many', '--table', 'incident', '--query', 'nameSTARTWITHfixture', '--yes', '--expect-count', '1', '--limit', '1'], rejected: true, zeroWrites: true },
    { name: 'unresolved table mutation with accessible suggestions', args: ['records', 'bulk', '--table', 'incidnet', '--query', 'name=fixture', '-f', 'active=false', '--execute', '--force'], rejected: true, zeroWrites: true },
    { name: 'unsupported platform mutation', args: ['records', 'bulk', '--table', 'incident', '--query', 'nameONtoday', '-f', 'active=false', '--execute', '--force'], rejected: true, zeroWrites: true },
    { name: 'unresolved order field mutation', args: ['records', 'bulk', '--table', 'incident', '--query', 'name=fixture^ORDERBYhidden', '-f', 'active=false', '--execute', '--force'], rejected: true, zeroWrites: true },
    { name: 'inherited field valid read', args: ['records', 'list', '--table', 'incident', '--query', 'nameSTARTSWITHfixture', '--no-count'], rejected: false, zeroWrites: true },
  ];
  async function runCase(item) {
    const caseDefs = definitions.map((d, idx) => idx === 1 ? { ...d, super_class: Object.hasOwn(item, 'parent') ? item.parent : '' } : d);
    let caseRows = [{ sys_id: id('a'), number: 'INC-FIXTURE', name: 'fixture', active: 'true', short_description: 'Synthetic fixture' }];
    const calls = [];
    const caseServer = http.createServer(async (req, res) => {
      const url = new URL(req.url, 'http://fixture.invalid');
      calls.push({ method: req.method, path: url.pathname, query: url.searchParams.get('sysparm_query') });
      res.setHeader('Content-Type', 'application/json');
      const query = url.searchParams.get('sysparm_query') || '';
      const table = url.pathname.split('/')[4];
      let result;
      if (url.pathname === '/angular.do') result = {};
      else if (url.pathname.startsWith('/api/now/stats/')) {
        const population = table === 'sys_dictionary' ? selectMetadata(dictionary, query) : table === 'sys_db_object' ? selectMetadata(caseDefs, query) : caseRows;
        result = { stats: { count: String(population.length) } };
      } else if (table === 'sys_db_object') result = url.pathname.split('/')[5] ? caseDefs.find(row => row.sys_id === url.pathname.split('/')[5]) : selectMetadata(caseDefs, query);
      else if (table === 'sys_dictionary') result = selectMetadata(dictionary, query);
      else if (table === 'sys_dictionary_override') result = [];
      else if (table === 'sys_user') result = [{ sys_id: id('4'), user_name: 'fixture', name: 'Fixture user', email: 'fixture@example.invalid' }];
      else if (table === 'incident') {
        if (req.method === 'DELETE') { caseRows = []; result = {}; }
        else if (req.method !== 'GET') {
          let body = ''; for await (const chunk of req) body += chunk;
          result = { ...caseRows[0], ...(body ? JSON.parse(body) : {}) };
        } else result = [...caseRows];
      } else if (url.pathname === '/api/now/v1/batch') {
        res.statusCode = 404; result = { error: 'fixture batch unsupported' };
      } else { res.statusCode = 404; result = { error: 'fixture endpoint unavailable' }; }
      if (Array.isArray(result)) {
        res.setHeader('X-Total-Count', String(result.length));
        const offset = Number(url.searchParams.get('sysparm_offset') || 0);
        const limit = Number(url.searchParams.get('sysparm_limit') || 10000);
        result = result.slice(offset, offset + limit);
      }
      res.end(JSON.stringify({ result }));
    });
    caseServer.listen(0, '127.0.0.1'); await once(caseServer, 'listening');
    try {
      const caseInstance = `http://127.0.0.1:${caseServer.address().port}`;
      let result;
      try { result = { ...await execute(process.execPath, [cli, '--instance', caseInstance, ...item.args, '--json'], { cwd: directory, env, timeout: 20000 }), code: 0 }; }
      catch (error) { result = error; }
      requests.push(...calls);
      if (item.local) assert.deepEqual(calls, [], item.name + ': syntax must fail before identity/schema/count/context traffic');
      if (item.recordFree) assert.deepEqual(calls.filter(call => /\/(table|stats)\/incident$/.test(call.path)), [], item.name + ': refused before any record read');
      const writes = calls.filter(call => !['GET', 'HEAD'].includes(call.method) && call.path !== '/angular.do');
      if (item.expectedWrites !== undefined) assert.equal(writes.length, item.expectedWrites, item.name);
      if (item.name === 'valid terminal EQ deletion') assert.equal(caseRows.length, 0, 'valid terminal EQ must reach and complete its intended fixture deletion');
      let data; try { data = JSON.parse(result.stdout); } catch { data = null; }
      return { name: item.name, exit: result.code, expectedRejected: item.rejected, writeCount: writes.length, hint: item.hint,
        responseCode: data?.code || null, responseMessage: data?.message || data?.error?.message || null,
        queryValidation: data?.query_validation || data?.error?.query_validation || data?.data?.query_validation || null,
        stderr: result.stderr || '', recordReads: calls.filter(call => call.path === '/api/now/table/incident').length,
        queryBytesPreserved: calls.filter(call => call.path === '/api/now/table/incident').every(call => call.query === item.args[item.args.indexOf('--query') + 1] || !call.query),
        passed: (item.rejected ? result.code !== 0 : result.code === 0) && (!item.zeroWrites || writes.length === 0) && data !== null,
      };
    } finally {
      await new Promise(resolve => caseServer.close(resolve));
    }
  }
  const observed = [];
  const CONCURRENCY = 8;
  for (let i = 0; i < cases.length; i += CONCURRENCY) {
    const batch = await Promise.all(cases.slice(i, i + CONCURRENCY).map(runCase));
    observed.push(...batch);
  }
  rows = [{ sys_id: id('a'), number: 'INC-FIXTURE', name: 'fixture', active: 'true', short_description: 'Synthetic fixture' }];
  const unresolved = observed.find(item => item.name === 'unresolved table mutation with accessible suggestions');
  assert.deepEqual(unresolved.queryValidation.diagnostics[0].suggestions, ['incident']);
  assert.equal(requests.some(call => call.path === '/api/now/table/incidnet'), false, 'unresolved target must never reach record transport');
  for (const item of observed.filter(item => item.expectedRejected)) {
    // A write that takes no filter may refuse it before validating it.
    if (item.name.startsWith('stray filter')) { assert.equal(item.responseCode, 'usage_error', item.name); continue; }
    assert.ok(item.queryValidation, item.name + ': structured validation must render');
    if (item.queryValidation.query.trim()) assert.ok(item.queryValidation.diagnostics.some(d => d.term), item.name + ': failing term');
    else assert.ok(item.queryValidation.diagnostics.some(d => d.code === 'empty_filter'));
    if (item.hint) assert.ok(item.queryValidation.diagnostics.some(d => d.hint?.includes(item.hint)), `${item.name}: names ${item.hint}`);
  }
  for (const item of observed.filter(item => item.name.startsWith('dynamic option read'))) {
    assert.ok(item.recordReads > 0 && item.queryBytesPreserved, `${item.name}: read with the bytes unchanged`);
    assert.equal(item.queryValidation?.state, 'unsupported', item.name);
  }
  assert.ok(observed.every(item => item.passed), 'Public CLI query-safety acceptance failed. See per-case observations.');
  const ambiguousQuery = 'caller_id.nameINTERNAL.foo=x';
  const ambiguous = await execute(process.execPath, [cli, '--profile', 'selected', 'records', 'list', '--table', 'incident', '--query', ambiguousQuery, '--no-count', '--json'], { cwd: directory, env, timeout: 20000 });
  assert.equal(JSON.parse(ambiguous.stdout).data.query_validation.state, 'unsupported');
  assert.ok(requests.some(call => call.path === '/api/now/table/incident' && call.query === ambiguousQuery), 'ambiguous read bytes remain unchanged');
  const unverified = ['records', 'list', '--table', 'incident', '--query', 'nameONtoday', '--no-count'];
  const extracted = await execute(process.execPath, [cli, '--profile', 'selected', ...unverified, '--get', 'data.query_validation.state'], { cwd: directory, env, timeout: 20000 });
  assert.equal(JSON.parse(extracted.stdout), 'unsupported');
  assert.doesNotMatch(extracted.stderr, /Warning: Query validation/, 'the validation itself was extracted');
  const hidden = await execute(process.execPath, [cli, '--profile', 'selected', 'records', 'list', '--table', 'incident', '--query', 'nosuchfield=1', '--no-count', '--get', 'data.records'], { cwd: directory, env, timeout: 20000 });
  assert.equal(JSON.parse(hidden.stdout).length, 1, 'the read still answers');
  assert.match(hidden.stderr, /Warning: Query validation incomplete/, 'and says its filter was not verified');
  const saved = await execute(process.execPath, [cli, '--profile', 'selected', 'records', 'list', '--table', 'incident', '--query', 'nosuchfield=1', '--no-count', '--get', 'data.records', '--out', path.join(directory, 'rows.json')], { cwd: directory, env, timeout: 20000 });
  assert.match(JSON.parse(saved.stdout).data.warnings.join('\n'), /Query validation incomplete/, 'a saved extraction says it in its summary');
  const checked = await execute(process.execPath, [cli, '--profile', 'selected', 'records', 'list', '--table', 'incident', '--query', 'name=fixture', '--no-count', '--get', 'data.records'], { cwd: directory, env, timeout: 20000 });
  assert.doesNotMatch(checked.stderr, /Warning:/, 'a verified filter prints nothing');
  const human = await execute(process.execPath, [cli, '--profile', 'selected', ...unverified, '--format', 'markdown'], { cwd: directory, env, timeout: 20000 });
  assert.match(human.stderr, /Warning: Query validation unsupported/);
} finally {
  await new Promise(resolve => server.close(resolve));
  await fs.rm(directory, { recursive: true, force: true });
}
});
