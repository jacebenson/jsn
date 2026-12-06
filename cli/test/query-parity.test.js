import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { SDKClient } from '../src/sdk.js';
import { yargs } from '../src/cli-adapter.js';
import assert from 'node:assert/strict';
import { OutputWriter, resolvePath } from '../src/output.js';

function render(data, options = {}, outputOptions = {}) {
  let text = '';
  new OutputWriter({ format: 'json', writer: { write: chunk => { text += chunk; } }, ...options }).ok(data, outputOptions);
  return text;
}

test('machine JSON is compact and trims coaching; verbose restores legacy output', () => {
  const data = { records: [{ sys_id: 'fixture' }] };
  const options = { summary: 'One record', breadcrumbs: [{ action: 'list', cmd: 'jsn records list' }] };
  const compact = render(data, {}, options);
  assert.equal(compact.includes('\n  "'), false);
  assert.deepEqual(JSON.parse(compact), { ok: true, data });
  const verbose = render(data, { verbose: true }, options);
  assert.equal(verbose, JSON.stringify({ ok: true, data, ...options }, null, 2) + '\n');
});

test('selection shares the bracket/dot resolver and raw strings are shell-ready', () => {
  const data = { records: [{ sys_id: 'fixture' }] };
  assert.equal(render(data, { jqFilter: 'data.records[0].sys_id', raw: true }), 'fixture\n');
  assert.equal(render(data, { jqFilter: 'data.records.0.sys_id' }), '"fixture"\n');
  assert.equal(resolvePath({ data: [{ number: 'INC1' }] }, '.data[0].number'), 'INC1');
  assert.equal(render(data, { jqFilter: 'data.records', raw: true }), '[{"sys_id":"fixture"}]\n');
});

function fixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'jsn-query-parity-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const preload = path.join(directory, 'fixture.mjs');
  const requests = path.join(directory, 'requests.jsonl');
  fs.writeFileSync(preload, `
    import fs from 'node:fs';
    import { AuthManager } from ${JSON.stringify(new URL('../src/auth.js', import.meta.url).href)};
    AuthManager.prototype.createProfileProvider = () => ({ getCredentials: async () => ({ auth_method: 'gck', access_token: 'fixture' }) });
    const rows = Array.from({ length: 6 }, (_, i) => ({ sys_id: 'fixture-' + i, number: 'INC000' + i,
      name: 'Fixture ' + i, short_description: 'Example incident ' + i, active: i !== 5 }));
    globalThis.fetch = async req => {
      const url = new URL(req.url);
      if (url.origin !== 'https://fixture.example.test' || req.method !== 'GET') throw new Error('Unexpected request: ' + req.url);
      fs.appendFileSync(${JSON.stringify(requests)}, JSON.stringify({ url: req.url, method: req.method }) + ${JSON.stringify('\n')});
      const query = url.searchParams.get('sysparm_query') || '';
      const filtered = query.split('^').includes('active=true') ? rows.filter(r => r.active) : rows;
      if (url.pathname.startsWith('/api/now/stats/')) return Response.json({ result: { stats: { count: String(filtered.length) } } });
      if (!url.pathname.startsWith('/api/now/table/')) throw new Error('Unexpected path: ' + url.pathname);
      const offset = Number(url.searchParams.get('sysparm_offset') || 0);
      const limit = Number(url.searchParams.get('sysparm_limit') || 20);
      return Response.json({ result: filtered.slice(offset, offset + limit) });
    };
  `);
  const env = { ...process.env, HOME: directory, XDG_CONFIG_HOME: directory, XDG_CACHE_HOME: directory,
    SERVICENOW_INSTANCE_URL: '', SERVICENOW_FORMAT: '', JSN_NO_HEADER: '1', JSN_NO_PROMPTS: '1',
    JSN_NO_VERSION_CHECK: '1', JSN_NO_SKILL_CHECK: '1' };
  return {
    requests: () => fs.readFileSync(requests, 'utf8').trim().split('\n').map(line => JSON.parse(line)),
    run(args) {
      const result = spawnSync(process.execPath, ['--import', pathToFileURL(preload).href,
        fileURLToPath(new URL('../bin/jsn.js', import.meta.url)), ...args, '--instance', 'https://fixture.example.test'],
      { env, cwd: directory, encoding: 'utf8', timeout: 15000 });
      assert.equal(result.status, 0, result.stderr + result.stdout);
      assert.equal(result.stderr, '');
      return result.stdout;
    },
  };
}
const list = ['records', 'list', '--table', 'incident', '--columns', 'sys_id,number,short_description,active'];

test('CLI -q filters records and generic commands, -S/quiet stay data-only', t => {
  const f = fixture(t);
  for (const command of [list, ['properties', 'list', '--columns', 'sys_id,name,active']]) {
    const result = JSON.parse(f.run([...command, '-q', 'active=true', '--json']));
    assert.equal(result.data.count, 5);
    assert.ok(result.data.records.every(r => r.active === true || r.active === 'true'));
  }
  for (const flag of ['-S', '--quiet', '--format=quiet']) {
    const result = JSON.parse(f.run([...list, '-q', 'active=true', flag]));
    assert.equal(result.count, 5);
    assert.equal(Object.hasOwn(result, 'ok'), false);
    assert.equal(Object.hasOwn(result, 'data'), false);
  }
  const urls = f.requests().filter(r => new URL(r.url).pathname.startsWith('/api/now/table/')
    && !/\/sys_(?:db_object|dictionary|user)$/.test(new URL(r.url).pathname));
  assert.ok(urls.length >= 5);
  assert.ok(urls.every(r => new URL(r.url).searchParams.get('sysparm_query').split('^').includes('active=true')));
});

test('CLI -q is checked against the table the subcommand reads', t => {
  const f = fixture(t);
  f.run(['snippets', 'save', 'mine', '--table', 'incident', '--query', 'number=INC0001', '--json']);
  for (const [table, ...command] of [
    ['sys_flow_context', 'flows', 'executions'],
    ['sys_update_set', 'updatesets', 'list'],
    ['sys_update_set_source', 'updatesets', 'sources'],
    ['sys_update_set_source', 'updatesets', 'source-list'],
    ['sys_hub_action_type_definition', 'actions', 'list'],
    ['scan_check', 'scan', 'checks', 'list'],
    ['scan_linter_check', 'scan', 'checks', 'list', '--type', 'linter'],
    ['scan_check_suite', 'scan', 'suites', 'list'],
    ['syslog_transaction', 'perf', 'transactions', 'top'],
    ['syslog_transaction', 'perf', 'transactions', 'top', '--table', 'incident'],
    ['sn_customerservice_case', 'cases', 'list'],
    ['sn_hr_core_case', 'cases', 'list', '--hr'],
    ['sn_customerservice_case', 'cases', 'search', 'printer'],
    ['incident', 'snippets', 'run', 'mine'],
  ]) {
    const { data } = JSON.parse(f.run([...command, '-q', 'active=true', '--json']));
    // The empty fixture record makes actions list warn about unreturned columns too.
    if (command[0] === 'actions') assert.match(data.warnings.shift(), /^Column\(s\) not returned/);
    // The fixture proves no metadata, so each term's warning names the table whose metadata was asked for.
    assert.equal(data.warnings.length, command[1] === 'search' ? 3 : 1, command.join(' '));
    for (const warning of data.warnings) assert.match(warning, new RegExp(`Table metadata for ${table} `), command.join(' '));
    assert.ok(f.requests().some(r => new URL(r.url).pathname.endsWith('/sys_db_object') && new URL(r.url).searchParams.get('sysparm_query').includes(`name=${table}`)), command.join(' '));
  }
  const before = f.requests().length;
  f.run(['snippets', 'run', 'mine', '--json']);
  assert.deepEqual(f.requests().slice(before).map(r => new URL(r.url).pathname), ['/api/now/table/incident']);
});

test('--query and a filter flag both reach the request, joined with AND; each alone is unchanged', t => {
  const active = 'stateINQUEUED,IN_PROGRESS,CONTINUE_SYNC,WAITING,PAUSED,PAUSED_IN_DEBUG';
  for (const [table, args, expected] of [
    ['sc_cat_item', ['catalogitems', 'list', '--category', 'Hardware'], 'category.titleLIKEHardware^ORDERBYname'],
    ['sc_cat_item', ['catalogitems', 'list', '--query', 'active=true'], 'active=true^ORDERBYname'],
    ['sc_cat_item', ['catalogitems', 'list', '--category', 'Hardware', '--query', 'active=true'], 'category.titleLIKEHardware^active=true^ORDERBYname'],
    ['sys_flow_context', ['flows', 'executions', '--active'], `${active}^ORDERBYDESCsys_created_on`],
    ['sys_flow_context', ['flows', 'executions', '--query', 'nameLIKEa'], 'nameLIKEa^ORDERBYDESCsys_created_on'],
    ['sys_flow_context', ['flows', 'executions', '--active', '--query', 'nameLIKEa'], `${active}^nameLIKEa^ORDERBYDESCsys_created_on`],
  ]) {
    const f = fixture(t);
    f.run([...args, '--json']);
    const sent = f.requests().filter(r => new URL(r.url).pathname === `/api/now/table/${table}`);
    assert.deepEqual(sent.map(r => new URL(r.url).searchParams.get('sysparm_query')), [expected], args.join(' '));
  }
});

test('CLI -q without query support fails clearly instead of silently ignoring it', () => {
  const result = spawnSync(process.execPath, [fileURLToPath(new URL('../bin/jsn.js', import.meta.url)),
    'version', '-q', 'active=true', '--json'], { encoding: 'utf8', env: { ...process.env, JSN_NO_VERSION_CHECK: '1', JSN_NO_SKILL_CHECK: '1' } });
  assert.equal(result.status, 2);
  assert.match(JSON.parse(result.stdout).error, /-q.*--query.*not supported/);
});

test('CLI compact/verbose JSON and bracket/dotted/raw selection', t => {
  const f = fixture(t);
  const help = f.run(['--all-commands', '--help']);
  assert.match(help, /--select, --get/);
  assert.match(help, /--include-reference-links\s+Include/);
  const compact = f.run([...list, '--json']);
  const value = JSON.parse(compact);
  assert.equal(compact.includes('\n  "'), false);
  assert.equal(Object.hasOwn(value, 'breadcrumbs'), false);
  assert.equal(Object.hasOwn(value, 'summary'), false);
  const verbose = f.run([...list, '--json', '--verbose']);
  assert.ok(verbose.includes('\n  "'));
  assert.ok(JSON.parse(verbose).breadcrumbs.length > 0);
  assert.match(JSON.parse(verbose).summary, /record/);
  const bracket = f.run([...list, '--select', 'data.records[0].sys_id']);
  assert.equal(bracket, f.run([...list, '--select', 'data.records.0.sys_id']));
  assert.equal(JSON.parse(bracket), 'fixture-0');
  assert.equal(f.run([...list, '--select', 'data.records[0].sys_id', '--raw']), 'fixture-0\n');
  assert.equal(f.run([...list, '--get', 'data.records[0].sys_id', '--raw']), 'fixture-0\n');
});

test('CLI reference links default off at transport, opt-in omits the parameter', t => {
  const f = fixture(t);
  f.run([...list, '--json', '--no-count']);
  f.run([...list, '--json', '--no-count', '--include-reference-links']);
  const requests = f.requests();
  assert.equal(requests.length, 2);
  assert.equal(new URL(requests[0].url).searchParams.get('sysparm_exclude_reference_link'), 'true');
  assert.equal(new URL(requests[1].url).searchParams.has('sysparm_exclude_reference_link'), false);
});

test('CLI pagination hasMore uses count and offset, no-count makes no extra call', t => {
  const f = fixture(t);
  assert.equal(JSON.parse(f.run([...list, '-q', 'active=true', '--limit', '3', '--json'])).data.pagination.hasMore, true);
  const short = JSON.parse(f.run([...list, '-q', 'active=true', '--limit', '3', '--offset', '3', '--json'])).data;
  assert.equal(short.count, 2);
  assert.equal(short.pagination.hasMore, false);
  assert.equal(short.pagination.total, 5);
  const before = f.requests().length;
  const uncounted = JSON.parse(f.run([...list, '--no-count', '--json'])).data.pagination;
  assert.equal(Object.hasOwn(uncounted, 'hasMore'), false);
  assert.equal(f.requests().length - before, 1);
});

test('core ticket commands publish hasMore from page fullness', t => {
  const f = fixture(t);
  const full = JSON.parse(f.run(['incidents', 'list', '-q', 'active=true', '--limit', '3', '--json'])).data.pagination;
  assert.equal(full.hasMore, true);
  const short = JSON.parse(f.run(['incidents', 'list', '-q', 'active=true', '--limit', '3', '--offset', '3', '--json'])).data.pagination;
  assert.equal(short.hasMore, false, 'a short page cannot have more');
  const tickets = JSON.parse(f.run(['tickets', 'list', '-q', 'active=true', '--limit', '3', '--json'])).data.pagination;
  assert.equal(tickets.hasMore, true);
});

test('a sorted list ends its sort on sys_id, in the last key\'s direction, so tied rows keep one order across pages', t => {
  const f = fixture(t);
  const sent = (command, table) => {
    f.run([...command, '--json']);
    return new URL(f.requests().filter(r => new URL(r.url).pathname === `/api/now/table/${table}`).at(-1).url).searchParams.get('sysparm_query');
  };
  for (const [query, expected] of [
    ['active=true^ORDERBYpriority', 'active=true^ORDERBYpriority^ORDERBYsys_id'],
    ['ORDERBYDESCpriority', 'ORDERBYDESCpriority^ORDERBYDESCsys_id'],
    ['ORDERBYpriority^', 'ORDERBYpriority^ORDERBYsys_id'],
    ['ORDERBYpriority^ORDERBYsys_id', 'ORDERBYpriority^ORDERBYsys_id'],
    ['ORDERBYDESCsys_id^active=true', 'ORDERBYDESCsys_id^active=true'],
    ['active=true', 'active=true'],
  ]) assert.equal(sent([...list, '-q', query, '--offset', '10'], 'incident'), expected, query);
  assert.equal(sent(['incidents', 'list'], 'incident'), 'ORDERBYDESCsys_updated_on^ORDERBYDESCsys_id');
  assert.equal(sent(['incidents', 'list', '-q', 'ORDERBYpriority', '--offset', '10'], 'incident'), 'ORDERBYpriority^ORDERBYDESCsys_updated_on^ORDERBYDESCsys_id');
  assert.equal(sent(['tickets', 'list'], 'task'), 'ORDERBYDESCsys_updated_on^ORDERBYDESCsys_id');
  assert.equal(sent(['cmdb', 'list', '-q', 'ORDERBYname', '--offset', '10'], 'cmdb_ci'), 'ORDERBYname^ORDERBYsys_id');
  assert.equal(sent(['cmdb', 'list'], 'cmdb_ci'), null);
  // ^^ is a literal caret: sort words inside a value neither add a sort nor stand in for the sys_id key.
  for (const [query, expected] of [
    ['nameLIKEa^^ORDERBYname', 'nameLIKEa^^ORDERBYname'],
    ['nameLIKEa^^ORDERBYsys_id^ORDERBYname', 'nameLIKEa^^ORDERBYsys_id^ORDERBYname^ORDERBYsys_id'],
    ['nameLIKEa^^^ORDERBYDESCname', 'nameLIKEa^^^ORDERBYDESCname^ORDERBYDESCsys_id'],
  ]) assert.equal(sent(['cmdb', 'list', '-q', query], 'cmdb_ci'), expected, query);
  assert.equal(sent(['properties', 'list'], 'sys_properties'), 'ORDERBYDESCsys_updated_on^ORDERBYDESCsys_id');
});

test('list and listStrict preserve explicit reference parameters and never mutate input', async () => {
  const sdk = new SDKClient('https://fixture.example.test', null);
  const seen = [];
  sdk.request = async (url, options) => { seen.push({ url: new URL(url), options }); return { result: [{ sys_id: 'fixture' }] }; };
  for (const method of ['list', 'listStrict']) {
    const params = new URLSearchParams({ sysparm_limit: '1' });
    assert.deepEqual(await sdk[method]('incident', params), [{ sys_id: 'fixture' }]);
    assert.equal(seen.at(-1).url.searchParams.get('sysparm_exclude_reference_link'), 'true');
    assert.equal(params.has('sysparm_exclude_reference_link'), false);
    await sdk[method]('incident', { sysparm_exclude_reference_link: 'false' });
    assert.equal(seen.at(-1).url.searchParams.get('sysparm_exclude_reference_link'), 'false');
    sdk.includeReferenceLinks = true;
    await sdk[method]('incident');
    assert.equal(seen.at(-1).url.searchParams.has('sysparm_exclude_reference_link'), false);
    await sdk[method]('incident', { sysparm_exclude_reference_link: 'true' });
    assert.equal(seen.at(-1).url.searchParams.get('sysparm_exclude_reference_link'), 'true');
    sdk.includeReferenceLinks = false;
  }
});

test('every query declaration publishes -q through the shared adapter', async () => {
  const { buildCLI } = await import('../src/cli.js');
  const cli = buildCLI();
  let declarations = 0;
  function visit(node, commandPath = []) {
    node.build();
    if (node.options.has('query')) {
      declarations++;
      assert.ok(node.options.get('query').alias.includes('q'), commandPath.join(' '));
    }
    for (const child of node.children) visit(child, [...commandPath, child.name]);
  }
  visit(cli.root);
  assert.ok(declarations > 20);
  let argv;
  await yargs(['list', '-q', 'active=true']).command({ command: 'list', builder: y => y.option('query', { type: 'string', alias: 'filter' }), handler: v => { argv = v; } }).parse();
  assert.equal(argv.query, 'active=true');
  assert.equal(argv.filter, 'active=true');
});

test('trimmed fixture JSON is at least 40% smaller than the pre-parity envelope', async t => {
  const f = fixture(t);
  const envelope = JSON.parse(f.run([...list, '-q', 'active=true', '--json', '--verbose']));
  const options = { summary: envelope.summary, breadcrumbs: envelope.breadcrumbs };
  // The pre-parity serializer (0fb7f5f) was exactly this shape: every key always
  // present, two-space indentation, no compact form. Restating that formula keeps
  // the comparison tied to the real fixture data without depending on clone depth
  // or git availability in CI.
  const legacy = JSON.stringify({ ok: true, data: envelope.data, ...options }, null, 2) + '\n';
  const compact = render(envelope.data, {}, options);
  assert.ok(legacy.includes('\n  "ok"'));
  assert.equal(compact.includes('\n  "'), false);
  const before = Buffer.byteLength(legacy), after = Buffer.byteLength(compact);
  t.diagnostic(JSON.stringify({ baselineBytes: before, compactBytes: after, reduction: 1 - after / before,
    estimatedTokensBefore: before / 4, estimatedTokensAfter: after / 4 }));
  assert.ok(after <= before * 0.6, `${after} must be <= 60% of ${before}`);
});
