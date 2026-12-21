import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { once } from 'node:events';
import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { searchGraphQL, matchingRows } from '../src/codesearch-graphql.js';
import { CODESEARCH_CATALOG, CODESEARCH_UX_PAGES } from '../src/codesearch-catalog.js';
import { codesearchCmd, renderCodeSearch } from '../src/commands/codesearch.js';
import { credKey } from '../src/auth/credential-store.js';
import { isMutationCommand } from '../src/mutations.js';

const CLI = fileURLToPath(new URL('../bin/jsn.js', import.meta.url));
const env = { ...process.env, JSN_NO_VERSION_CHECK: '1', JSN_NO_SKILL_CHECK: '1', JSN_NO_PROMPTS: '1' };
const id = (n) => n.toString(16).padStart(32, '0');
const row = (n, extra = {}) => ({ sys_id: { value: id(n) }, name: { value: 'Fixture' }, script: { value: 'needle needle\ncontext only\nNEEDLE' }, description: { value: '' }, ...extra });
const response = (rows, table = 'sys_script_include') => ({ result: { data: { GlideRecord_Query: { [table]: { _results: rows } } } } });
function fixture(pages, configuration = []) {
  const calls = [];
  const app = { getEffectiveInstance: () => 'https://fixture.invalid', sdk: { request: async (url, options) => {
    calls.push({ url, options });
    if (!options) return { result: configuration };
    const query = JSON.parse(options.body).query;
    const offset = Number(query.match(/offset: (\d+)/)[1]);
    return typeof pages === 'function' ? pages(query, offset) : response(pages[offset] ?? []);
  } } };
  return { app, calls };
}
const search = (app, options = {}) => searchGraphQL(app, { term: 'needle', table: 'sys_script_include', ...options });

// One GraphQL request for several tables: each table's rows, or a thrown failure for the whole request.
const tablesIn = (query) => [...query.matchAll(/(\w+)\(queryConditions/g)].map((match) => match[1]);
const groups = (rows) => (query) => ({ result: { data: { GlideRecord_Query: Object.fromEntries([...query.matchAll(/(\w+)\(queryConditions: "(?:\\.|[^"\\])*", pagination: \{limit: \d+, offset: (\d+)/g)]
  .map(([, table, offset]) => [table, { _results: rows(table, Number(offset)) }])) } } });
const hit = (table, n) => ({ sys_id: { value: id(n) }, ...Object.fromEntries(CODESEARCH_CATALOG[table].map((field) => [field, { value: 'needle' }])) });
const queriesOf = (calls) => calls.filter((call) => call.options).map((call) => JSON.parse(call.options.body).query);
// The whole-catalog default: UI Builder page tables wait for --include-ux.
const CATALOG = Object.keys(CODESEARCH_CATALOG).filter((table) => !CODESEARCH_UX_PAGES.includes(table));

test('public command registration preserves options and read-only classification', async () => {
  for (const args of [['codesearch', '--help'], ['codesearch', 'search', '--help']]) {
    const result = spawnSync(process.execPath, [CLI, ...args], { env, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /search/);
    if (args.length > 2) for (const option of ['table', 'scope', 'limit', 'search-group', 'all-scopes', 'max-pages', 'max-requests']) assert.ok(result.stdout.includes(`--${option}`));
    if (args.length > 2) assert.match(result.stdout, /--include-ux +Also search UI Builder page JSON/);
  }
  // The short root page lists it among the common commands, with a summary that fits the 80-column page.
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'jsn-codesearch-help-'));
  const root = spawnSync(process.execPath, [CLI, '--help'], { env: { ...env, HOME: dir, XDG_CONFIG_HOME: dir, XDG_CACHE_HOME: dir, JSN_DATA_HOME: dir }, encoding: 'utf8' });
  assert.equal(root.status, 0, root.stderr);
  assert.match(root.stdout.split('ALL COMMANDS BY GROUP')[0], /^ {2}codesearch +Find text in scripts and other code across the instance$/m);
  assert.notEqual(spawnSync(process.execPath, [CLI, 'codesearch', 'search', '--json'], { env }).status, 0);
  codesearchCmd((fn) => fn);
  assert.equal(isMutationCommand({ _: ['codesearch', 'search', 'needle'] }), false);
});

test('literal matches count occurrences, not surrounding context or just lines', () => {
  const rows = matchingRows(row(1), 'sys_script_include', ['script'], 'needle');
  assert.deepEqual(rows, [{ table: 'sys_script_include', name: 'Fixture', field: 'script', lines: '1,3', matches: 3, context: 'needle needle', sys_id: id(1) }]);
  assert.equal(matchingRows(row(1), 't', ['script'], '.*').length, 0);
  assert.equal(matchingRows({ sys_id: { value: id(1) }, label: { value: 'Open needle' } }, 't', ['label'], 'needle')[0].name, 'Open needle');
  assert.throws(() => matchingRows(row(1), 't', ['script'], ''));
  // A minified line shows the text around the match; a JSON field names each matching key or value by its path.
  const long = matchingRows({ sys_id: { value: id(1) }, script: { value: `${'a'.repeat(1000)}needle${'b'.repeat(1000)}` } }, 't', ['script'], 'needle')[0].context;
  assert.ok(long.length < 250 && long.includes('needle'), long);
  const composition = JSON.stringify([{ elementId: 'list_1', definition: { id: 'x' } }, { elementId: 'Needle_card', 'needle-style': { color: 'red' }, data: { items: [{ label: 'open', definition: 'a\nc.needle()' }] } }], null, 4);
  const [json] = matchingRows({ sys_id: { value: id(1) }, name: { value: 'Page' }, composition: { value: composition } }, 'sys_ux_macroponent', ['composition'], 'needle');
  assert.deepEqual(json.paths, [{ path: 'composition[1].elementId', context: 'Needle_card' }, { path: 'composition[1]["needle-style"]', context: '{"color":"red"}' }, { path: 'composition[1].data.items[0].definition', context: 'c.needle()' }]);
  assert.equal(json.context, 'composition[1].elementId: Needle_card');
  // A key that holds the term shows the first line of its value, and a field keeps at most 50 paths with their total.
  const many = matchingRows({ sys_id: { value: id(1) }, data: { value: JSON.stringify({ needleScript: 'function y() {\n  c();\n}', list: Array.from({ length: 60 }, () => 'needle') }) } }, 't', ['data'], 'needle')[0];
  assert.deepEqual([many.paths[0], many.paths.length, many.pathCount], [{ path: 'data.needleScript', context: 'function y() {' }, 50, 61]);
  assert.match(renderCodeSearch({ recordCount: 1, fieldCount: 1, matchCount: 61, status: 'complete', records: [many], coverage: [], configuration: { status: 'complete' }, hint: '' }), /\n {4}and 51 more path\(s\) \(up to 50 in --json\)\n/);
  assert.equal(json.matches, 3);
  const page = renderCodeSearch({ recordCount: 1, fieldCount: 1, matchCount: 3, status: 'complete', records: [json], coverage: [], configuration: { status: 'complete' }, hint: '' });
  assert.match(page, /\n {4}composition\[1\]\.data\.items\[0\]\.definition: c\.needle\(\)\n/);
  // Unparseable JSON, and a term that matches only across JSON punctuation, keep the line view.
  for (const text of ['{"elementId": "needle"', '{"a":"needle","b":1}']) {
    const [plain] = matchingRows({ sys_id: { value: id(1) }, data: { value: text } }, 't', ['data'], text.endsWith('}') ? 'needle","b' : 'needle');
    assert.equal(plain.paths, undefined);
    assert.equal(plain.context, text);
  }
});

test('short pages advance by requested window, not returned count; gaps in IDs are legal', async () => {
  const { app, calls } = fixture({ 0: [row(1)], 250: [row(300)], 500: [] });
  const data = await search(app);
  assert.equal(data.status, 'complete');
  assert.equal(data.recordCount, 2);
  assert.equal(data.fieldCount, 2);
  assert.equal(data.matchCount, 6);
  assert.equal(data.coverage[0].pages, 3);
  assert.deepEqual(calls.slice(1).map((call) => Number(JSON.parse(call.options.body).query.match(/offset: (\d+)/)[1])), [0, 250, 500]);
  for (const call of calls.slice(1)) {
    assert.equal(call.options.method, 'POST');
    const query = JSON.parse(call.options.body).query;
    assert.match(query, /^query \{/);
    assert.match(query, /nameLIKEneedle\^ORscriptLIKEneedle\^ORdescriptionLIKEneedle\^ORDERBYsys_id/);
    assert.doesNotMatch(query, /mutation/);
  }
  // Bundles come back whole, so their table reads ten matching records a page.
  const bundles = fixture((query, offset) => response(offset < 20 ? [row(offset + 1, { name: { value: 'bundle' } })] : [], 'sys_ux_lib_source_script'));
  assert.equal((await search(bundles.app, { table: 'sys_ux_lib_source_script' })).recordCount, 2);
  assert.deepEqual(queriesOf(bundles.calls).map((query) => query.match(/limit: (\d+), offset: (\d+)/).slice(1).join(' ')), ['10 0', '10 10', '10 20']);
});

test('whole-catalog budgets disclose every unsearched source', async () => {
  const { app, calls } = fixture(groups(() => []));
  const data = await search(app, { table: undefined, maxRequests: 2 });
  assert.equal(data.coverage.length, CATALOG.length);
  assert.equal(data.coverage.filter((source) => source.status === 'complete').length, 10);
  assert.ok(data.coverage.slice(10).every((source) => source.reason === 'request budget'));
  assert.equal(data.status, 'partial');
  assert.equal(calls.length, 2);
  // UI Builder page tables are left out by default and the output says so; --include-ux or --table reads them.
  assert.deepEqual(data.skipped, ['sys_ux_component_preset', 'sys_ux_controller_preset', 'sys_ux_macroponent', 'sys_ux_screen']);
  assert.ok(queriesOf(calls).every((query) => !tablesIn(query).some((table) => CODESEARCH_UX_PAGES.includes(table))));
  assert.match(renderCodeSearch(data), /\nUI Builder pages not searched \(sys_ux_component_preset, sys_ux_controller_preset, sys_ux_macroponent, sys_ux_screen\); add --include-ux to search them\n/);
  const all = fixture(groups(() => []));
  const included = await search(all.app, { table: undefined, includeUx: true });
  assert.deepEqual([included.coverage.length, included.skipped, included.status], [Object.keys(CODESEARCH_CATALOG).length, undefined, 'complete']);
  assert.doesNotMatch(renderCodeSearch(included), /not searched/);
  const named = fixture({});
  assert.equal((await search(named.app, { table: 'sys_ux_macroponent' })).skipped, undefined);
  assert.match(queriesOf(named.calls)[0], /^query \{ GlideRecord_Query \{ sys_ux_macroponent\(/);
});

test('the catalog is searched ten tables a request with at most four requests in flight', async () => {
  let inFlight = 0;
  let most = 0;
  const { app, calls } = fixture({});
  const answer = groups((table, offset) => (['sys_script', 'sys_script_include'].includes(table) && !offset ? [hit(table, 1)] : []));
  app.sdk.request = async (url, options) => {
    calls.push({ url, options });
    if (!options) return { result: [] };
    most = Math.max(most, ++inFlight);
    await new Promise((resolve) => setTimeout(resolve, 5));
    inFlight--;
    return answer(JSON.parse(options.body).query);
  };
  const data = await search(app, { table: undefined });
  assert.equal(data.status, 'complete');
  assert.deepEqual(data.coverage.map((source) => source.table), CATALOG);
  assert.deepEqual([...new Set(data.records.map((item) => item.table))], ['sys_script', 'sys_script_include']);
  const queries = queriesOf(calls).map(tablesIn);
  assert.deepEqual(queries.map((tables) => tables.length), [...Array(Math.ceil(CATALOG.length / 10)).keys()].map((n) => Math.min(10, CATALOG.length - n * 10)).concat(2));
  assert.deepEqual(queries.slice(0, -1).flat(), CATALOG);
  assert.equal(most, 4);
  assert.ok(calls.slice(1).every((call) => call.options.timeout === 20000));
});

test('one table that fails its group is found by halving and the rest of the group is still searched', async () => {
  const { app, calls } = fixture((query) => (tablesIn(query).includes('bsm_action') ?
    { errors: [{ message: "Validation error (UnknownArgument@[GlideRecord_Query/bsm_action]) : Unknown field argument 'queryConditions'" }] } : groups((table, offset) => (offset ? [] : [hit(table, 1)]))(query)));
  const data = await search(app, { table: undefined, limit: 1000 });
  const broken = data.coverage.filter((source) => source.status !== 'complete');
  assert.deepEqual(broken.map((source) => [source.table, source.status]), [['bsm_action', 'unsupported']]);
  assert.match(broken[0].reason, /Unknown field argument/);
  assert.equal(data.status, 'partial');
  assert.deepEqual(data.records.map((item) => item.table).filter((table, n, all) => table !== all[n - 1]), CATALOG.filter((table) => table !== 'bsm_action'));
  assert.deepEqual(queriesOf(calls).map(tablesIn).filter((tables) => tables.includes('bsm_action')).map((tables) => tables.length), [10, 5, 3, 2, 1]);
});

test('a transient group failure is retried in halves, not lost', async () => {
  let failed = false;
  const { app, calls } = fixture((query) => {
    if (!failed) { failed = true; throw new Error('HTTP 500 gateway'); }
    return groups((table, offset) => (offset ? [] : [hit(table, 1)]))(query);
  });
  const data = await search(app, { table: undefined, limit: 1000 });
  assert.equal(data.status, 'complete');
  assert.equal(data.recordCount, CATALOG.length);
  assert.ok(queriesOf(calls).map(tablesIn).some((tables) => tables.length === 5));
});

test('a slow table is isolated in one step and three slow tables or rate limits stop the search', async () => {
  const timeout = () => Object.assign(new Error('The instance did not answer within 20s.'), { code: 'network_error' });
  const one = fixture((query) => {
    if (tablesIn(query).includes('sys_dictionary')) throw timeout();
    return groups(() => [])(query);
  });
  const isolated = await search(one.app, { table: undefined });
  assert.deepEqual(isolated.coverage.filter((source) => source.status !== 'complete').map((source) => source.table), ['sys_dictionary']);
  assert.match(isolated.coverage.find((source) => source.table === 'sys_dictionary').reason, /did not answer within 20s/);
  for (const failure of [timeout, () => Object.assign(new Error('Too many requests'), { status: 429 }), () => new Error('Transaction cancelled: maximum execution time exceeded')]) {
    const all = fixture(() => { throw failure(); });
    const data = await search(all.app, { table: undefined });
    assert.equal(data.status, 'partial');
    assert.equal(queriesOf(all.calls).filter((query) => tablesIn(query).length > 1).length, 4, 'the fifth group is not sent');
    assert.ok(queriesOf(all.calls).filter((query) => tablesIn(query).length === 1).length <= (failure().status === 429 ? 3 : 6), 'nothing starts after the third slow request; at most three others were in flight');
    assert.ok(data.coverage.some((source) => /^Stopped: 3 requests were rate limited, or were for one table and took over 20s/.test(source.reason)));
    assert.ok(data.coverage.every((source) => source.status === 'partial'));
  }
});

test('slow groups do not stop the search when their tables are not slow alone, and a table asked for by name keeps the ordinary timeout', async () => {
  const { app, calls } = fixture((query) => {
    if (tablesIn(query).length > 1) throw Object.assign(new Error('The instance did not answer within 20s.'), { code: 'network_error' });
    return groups((table, offset) => (offset ? [] : [hit(table, 1)]))(query);
  });
  const data = await search(app, { table: undefined, limit: 1000 });
  assert.equal(data.status, 'complete');
  assert.equal(data.recordCount, CATALOG.length);
  assert.equal(queriesOf(calls).filter((query) => tablesIn(query).length > 1).length, Math.ceil(CATALOG.length / 10), 'tables of a slow group are read alone from then on');

  // A table asked for by name keeps the ordinary request timeout.
  const named = fixture({ 0: [row(1)] });
  await search(named.app);
  assert.ok(named.calls.slice(1).every((call) => !Object.hasOwn(call.options, 'timeout')));
});

test('an unreadable row costs its own table, not the others in the request', async () => {
  const { app } = fixture(groups((table, offset) => (offset ? [] : table === 'sys_script' ? [null] : [hit(table, 1)])));
  const data = await search(app, { table: undefined, limit: 1000 });
  assert.deepEqual(data.coverage.filter((source) => source.status !== 'complete').map((source) => [source.table, source.reason]), [['sys_script', 'GraphQL returned an unreadable row']]);
  assert.equal(data.recordCount, CATALOG.length - 1);
});

test('access denial stops the lanes from starting another request', async () => {
  const { app, calls } = fixture((query) => (tablesIn(query).includes('bsm_action') ? { errors: [{ message: 'Forbidden' }] } : groups((table) => [hit(table, 1)])(query)));
  await assert.rejects(search(app, { table: undefined }), /Forbidden/);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(queriesOf(calls).length, 4);
});

test('the record limit keeps catalog order and skips only tables later than the ones that filled it', async () => {
  const { app, calls } = fixture(groups((table, offset) => (offset ? [] : table === 'sys_script' ? [hit(table, 1), hit(table, 2), hit(table, 3)] : table === 'sys_script_include' ? [hit(table, 4)] : [])));
  const data = await search(app, { table: undefined, limit: 2 });
  assert.deepEqual([...new Set(data.records.map((item) => `${item.table} ${item.sys_id}`))], [`sys_script ${id(1)}`, `sys_script ${id(2)}`]);
  assert.equal(data.recordCount, 2);
  assert.deepEqual(data.coverage.filter((source) => source.reason === 'record limit').map((source) => source.table), ['sys_script', 'sys_script_include']);
  assert.equal(data.status, 'partial');
  assert.equal(queriesOf(calls).length, Math.ceil(CATALOG.length / 10));
  // Both tables finish in the same round, and the earlier one's second page takes the later one's place.
  const late = await search(fixture(groups((table, offset) => (table === 'sys_script' && offset <= 250 ? [hit(table, offset + 1)] : table === 'sys_script_include' && !offset ? [hit(table, 9)] : []))).app, { table: undefined, limit: 2 });
  assert.deepEqual([...new Set(late.records.map((item) => item.sys_id))], [id(1), id(251)]);
  assert.equal(late.coverage.find((source) => source.table === 'sys_script_include').reason, 'record limit');
  assert.equal(late.coverage.find((source) => source.table === 'sys_script_include').status, 'partial');
});

test('record, page and request budgets explicitly preserve partial results', async () => {
  for (const [options, reason, expected] of [[{ limit: 1 }, /record limit/, 1], [{ maxPages: 1 }, /page budget/, 2], [{ maxRequests: 1 }, /request budget/, 0]]) {
    const { app, calls } = fixture({ 0: [row(1), row(2)] });
    const data = await search(app, options);
    assert.equal(data.status, 'partial');
    assert.equal(data.recordCount, expected);
    assert.match(data.coverage[0].reason, reason);
    assert.ok(calls.length <= (options.maxRequests ?? 1000));
  }
});

test('a table with more matching fields than one call can take as arguments is reported whole', async () => {
  const { app } = fixture((query, offset) => response(offset < 70000 ? Array.from({ length: 1000 }, (_, n) => hit('sys_script_include', offset + n + 1)) : []));
  const data = await search(app, { limit: 100000, pageSize: 1000, maxPages: 100 });
  const fields = CODESEARCH_CATALOG.sys_script_include.length;
  assert.equal(data.recordCount, 70000);
  assert.equal(data.records.length, 70000 * fields);
  assert.equal(data.status, 'complete');
  assert.deepEqual([data.records[0].sys_id, data.records.at(-1).sys_id], [id(1), id(70000)]);
});

test('duplicates, reversed IDs, missing identities and missing fields never claim complete', async () => {
  for (const bad of [row(1), row(0), { ...row(2), sys_id: undefined }, { ...row(2), description: undefined }]) {
    const broken = JSON.parse(JSON.stringify(bad));
    const { app } = fixture({ 0: [row(1)], 250: [broken] });
    const data = await search(app);
    assert.equal(data.status, 'partial');
    assert.equal(data.recordCount, 1);
    assert.match(data.coverage[0].reason, /pagination|requested field/);
  }
});

test('a record with an unreadable field is counted and the rest of the table is still searched', async () => {
  const locked = { sys_id: { value: id(2) }, name: { value: 'Locked needle' }, script: null, description: { value: '' } };
  const { app } = fixture({ 0: [row(1), locked, row(3)], 250: [row(4)] });
  const data = await search(app);
  assert.deepEqual([...new Set(data.records.map((item) => item.sys_id))], [1, 2, 3, 4].map(id));
  assert.deepEqual(data.records.filter((item) => item.sys_id === id(2)).map((item) => item.field), ['name']);
  assert.equal(data.coverage[0].fetched, 4);
  assert.equal(data.coverage[0].unreadable, 1);
  assert.equal(data.coverage[0].status, 'partial');
  assert.equal(data.status, 'partial');
  assert.match(renderCodeSearch(data), /sys_script_include: partial \(1 record\(s\) with a field that could not be read: script\)/);
  assert.equal(renderCodeSearch(data).match(/could not be read/g).length, 1);
  const limited = await search(fixture({ 0: [locked, row(3)] }).app, { limit: 1 });
  assert.match(limited.coverage[0].reason, /record limit/);
  assert.equal(limited.coverage[0].unreadable, 1);
  assert.match(renderCodeSearch(limited), /partial \(record limit\)\n {4}1 record\(s\) with a field that could not be read: script\n/);
});

test('a null scope never lets an unscoped record into a scoped search', async () => {
  const { app } = fixture({ 0: [row(1, { sys_scope: null })] });
  const data = await search(app, { scope: 'x_app' });
  assert.equal(data.recordCount, 0);
  assert.match(data.coverage[0].reason, /requested field/);
});

test('GraphQL and JSN 2xx error envelopes and unreadable payloads are not empty success', async () => {
  for (const payload of [{ errors: [{ message: 'provider failed' }] }, { result: { errors: [{ message: 'provider failed' }], data: {} } }, { ok: false, error: { message: 'failed' } }, { result: { error: { message: 'failed' } } }, {}, { result: { data: { GlideRecord_Query: { sys_script_include: { _results: null } } } } }]) {
    const { app } = fixture(() => payload);
    const data = await search(app);
    assert.equal(data.status, 'partial');
    assert.equal(data.records.length, 0);
    assert.ok(data.coverage[0].reason);
  }
});

test('schema validation exposes unavailable fields and searches supported fields at same offset', async () => {
  const { app, calls } = fixture((query, offset) => query.includes('description { value }') ?
    { result: { errors: [{ message: 'Cannot query field "description" on type "sys_script_include".' }] } } : response(offset ? [] : [{ sys_id: { value: id(1) }, name: { value: 'needle' }, script: { value: '' } }]));
  const data = await search(app);
  assert.equal(data.status, 'partial');
  assert.deepEqual(data.coverage[0].unsupportedFields, ['description']);
  assert.equal(data.records.length, 1);
  assert.match(renderCodeSearch(data), /Unsupported fields: description/);
  assert.equal(calls.length, 4);
  const unsupported = fixture(() => ({ errors: [{ message: 'Cannot query field "sys_script_include" on type "GlideRecord_Query".' }] }));
  assert.equal((await search(unsupported.app)).status, 'unsupported');
});

test('configured tables, extra fields and filters are additive and scope-constrained on every NQ branch', async () => {
  const configuration = [{ table: 'u_code', search_fields: 'title,u_script', additional_filter: 'active=true^NQcategory=custom^EQ' }];
  const { app, calls } = fixture((query, offset) => response(offset ? [] : [{ sys_id: { value: id(1) }, sys_scope: { value: id(20) }, title: { value: 'Needle' }, u_script: { value: 'needle' } }], 'u_code'), configuration);
  const data = await search(app, { table: 'u_code', scope: 'x_app', allScopes: false });
  assert.equal(data.recordCount, 1);
  assert.equal(data.fieldCount, 2);
  assert.equal(data.status, 'complete');
  assert.match(new URL(calls[0].url).searchParams.get('sysparm_query'), /search_group.name=sn_devstudio.Studio Search Group/);
  const query = JSON.parse(calls[1].options.body).query;
  assert.match(query, /active=true\^sys_scope.scope=x_app\^titleLIKEneedle\^ORu_scriptLIKEneedle\^NQcategory=custom\^sys_scope.scope=x_app\^titleLIKEneedle\^ORu_scriptLIKEneedle/);
  const existing = fixture(() => response([]), [{ table: 'sys_script_include', search_fields: 'u_script', additional_filter: 'active=true' }]);
  const report = await search(existing.app);
  assert.deepEqual(report.coverage[0].fields, ['name', 'script', 'description', 'u_script']);
  assert.match(JSON.parse(existing.calls[1].options.body).query, /active=true/);
});

test('configuration unavailable or malformed is partial, ACL/auth denial aborts without fallback', async () => {
  for (const failure of [new Error('404 not found'), new Error('Unreadable response')]) {
    const { app } = fixture({});
    const original = app.sdk.request;
    app.sdk.request = (url, options) => options ? original(url, options) : Promise.reject(failure);
    assert.equal((await search(app)).configuration.status, 'partial');
  }
  const malformed = fixture({}, [{ table: 'u_code', search_fields: 'u_script' }]);
  assert.equal((await search(malformed.app)).status, 'partial');
  for (const error of [new Error('401 Unauthorized'), new Error('403 Forbidden'), Object.assign(new Error('No saved credentials'), { code: 'auth_error' })]) {
    const { app, calls } = fixture({});
    app.sdk.request = async () => { throw error; };
    await assert.rejects(search(app), error);
    assert.equal(calls.length, 0);
  }
  for (const payload of [{ errors: [{ message: 'Forbidden' }] }, { result: { errors: [{ message: 'rejected', extensions: { code: 'ACCESS_DENIED' } }] } }]) {
    const { app, calls } = fixture(() => payload);
    await assert.rejects(search(app), /Forbidden|access denied/);
    assert.equal(calls.length, 2);
  }
  const unauthenticated = fixture(() => ({ errors: [{ message: 'expired', extensions: { code: 'UNAUTHENTICATED' } }] }));
  await assert.rejects(search(unauthenticated.app), { code: 'auth_error' });
});

test('invalid terms, identifiers and budgets fail before any transport call; quoted terms remain data', async () => {
  for (const options of [{ term: '' }, { term: 'x^NQsys_idISNOTEMPTY' }, { term: 'x\nfoo' }, { term: 'javascript:gs.info(1)' }, { scope: 'x^ORactive=true' }, { table: 'x) { sys_id' }, { limit: 0 }, { pageSize: 0.5 }, { maxPages: Infinity }, { maxRequests: 10001 }, { allScopes: false }]) {
    const { app, calls } = fixture({});
    await assert.rejects(search(app, options), { code: 'usage_error' });
    assert.equal(calls.length, 0);
  }
  const { app, calls } = fixture({});
  await search(app, { term: 'a"\\b' });
  const query = JSON.parse(calls[1].options.body).query;
  const encoded = JSON.parse(query.match(/queryConditions: ("(?:\\.|[^"\\])*"), pagination/)[1]);
  assert.equal(encoded, 'nameLIKEa"\\b^ORscriptLIKEa"\\b^ORdescriptionLIKEa"\\b^ORDERBYsys_id');
});

test('historical catalog is explicit, broad and does not include Flow internals', () => {
  assert.ok(Object.keys(CODESEARCH_CATALOG).length >= 45);
  for (const table of ['sp_widget', 'sys_variable_value', 'sys_dictionary', 'wf_activity_definition', 'sys_script_include', 'sys_ui_page']) assert.ok(CODESEARCH_CATALOG[table]);
  for (const table of ['sys_ux_client_script', 'sys_ux_client_script_include', 'sys_ux_data_broker_transform', 'sys_ux_data_broker_scriptlet', 'sys_ux_data_broker_graphql', 'sys_ux_lib_source_script', 'sys_ux_screen_condition', 'sys_ux_screen_type_condition_script', 'sys_ux_sitemap_definition', 'sys_graphql_resolver', 'sys_script_vtable']) assert.ok(CODESEARCH_CATALOG[table]?.includes('script'), table);
  for (const [table, field] of [['sys_ux_macroponent', 'composition'], ['sys_ux_macroponent', 'internal_event_mappings'], ['sys_ux_screen', 'macroponent_config'], ['sys_ux_component_preset', 'event_handlers'], ['sys_ux_controller_preset', 'connected_controller_event_handlers'], ['sys_ux_interoperable_route', 'interoperable_scripted_condition'], ['sys_ux_composite_datasource', 'encoded_query_script'], ['sys_ux_widget', 'component'], ['sys_ux_widget_action', 'action_handler'], ['sys_ux_diagnostic_rule', 'test_script']]) assert.ok(CODESEARCH_CATALOG[table]?.includes(field), `${table}.${field}`);
  for (const field of ['client_script', 'server_script', 'script_condition']) assert.ok(CODESEARCH_CATALOG.sys_declarative_action_assignment?.includes(field), field);
  assert.equal(CODESEARCH_CATALOG.sys_hub_flow, undefined);
  assert.ok(CODESEARCH_CATALOG.content_block_programmatic.includes('programmatic_content'));
  assert.deepEqual(CODESEARCH_CATALOG.sys_filter_option_dynamic, ['label', 'script_reference_id', 'script']);
  assert.ok(CODESEARCH_CATALOG.sysevent_in_email_action.includes('filter_condition'));
});

test('configured scripts and ordering directives never execute or drop restrictions', async () => {
  for (const filter of ['name=javascript:gs.info(1)', 'active=true^ORDERBYname', 'ORDERBYname', 'active=true^EQ^name=test']) {
    const { app, calls } = fixture({}, [{ table: 'sys_script_include', search_fields: 'script', additional_filter: filter }]);
    const data = await search(app);
    assert.equal(data.status, 'partial');
    assert.match(data.coverage[0].reason, /query control directives/);
    assert.equal(calls.length, 1);
  }
});

test('real CLI authenticates a read-only profile and preserves every output format plus extraction', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'jsn-codesearch-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const calls = [];
  let denied = false;
  const server = http.createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    calls.push({ path: req.url, method: req.method, auth: req.headers.authorization, body });
    res.setHeader('Content-Type', 'application/json');
    if (req.url.startsWith('/angular.do')) { res.end(JSON.stringify({ result: 'fixture' })); return; }
    if (req.url.startsWith('/api/now/table/sn_codesearch_table')) { res.end(JSON.stringify({ result: [] })); return; }
    if (req.url === '/api/now/graphql') {
      if (denied) { res.end(JSON.stringify({ result: { errors: [{ message: 'Forbidden by ACL' }] } })); return; }
      const offset = Number(JSON.parse(body).query.match(/offset: (\d+)/)[1]);
      res.end(JSON.stringify(response(offset ? [] : [row(1)]))); return;
    }
    res.end('{}');
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const instance = `http://127.0.0.1:${server.address().port}`;
  const configDir = path.join(dir, 'servicenow');
  await fs.mkdir(path.join(configDir, 'credentials'), { recursive: true, mode: 0o700 });
  const config = JSON.stringify({ default_profile: 'fixture', profiles: { fixture: { instance_url: instance, username: 'fixture', auth_method: 'basic', read_only: true } } });
  await fs.writeFile(path.join(configDir, 'config.json'), config);
  await fs.writeFile(path.join(configDir, 'credentials', `${credKey(instance, 'fixture')}.json`), JSON.stringify({ auth_method: 'basic', username: 'fixture', password: 'offline-fixture' }), { mode: 0o600 });
  const environment = { ...env, PATH: '', JSN_ALLOW_PLAINTEXT_CREDENTIAL_STORAGE: '1', HOME: dir, XDG_CONFIG_HOME: dir, XDG_CACHE_HOME: dir, JSN_DATA_HOME: dir, JSN_NO_HEADER: '1' };
  for (const key of Object.keys(environment)) if (/^(SN_|SERVICENOW_)/i.test(key)) delete environment[key];
  const execute = promisify(execFile);
  const run = (args) => execute(process.execPath, [CLI, 'codesearch', 'search', 'needle', '--table', 'sys_script_include', ...args], { env: environment, timeout: 20000 });
  const json = JSON.parse((await run(['--json'])).stdout);
  assert.equal(json.data.status, 'complete');
  assert.equal(json.data.matchCount, 3);
  assert.equal(Object.hasOwn(json.data, '_formatted'), false);
  assert.equal((await run(['--get', 'data.recordCount'])).stdout.trim(), '1');
  for (const format of ['auto', 'json', 'styled', 'markdown', 'csv', 'quiet']) {
    const result = await run(['--format', format]);
    if (['auto', 'json'].includes(format)) assert.equal(JSON.parse(result.stdout).data.recordCount, 1);
    if (format === 'styled') {
      assert.match(result.stdout, /1 record\(s\), 1 field\(s\), 3 match\(es\) — complete/);
      assert.match(result.stdout, /jsn flows search/);
      if (process.env.JSN_CODESEARCH_CAPTURE) await fs.writeFile(process.env.JSN_CODESEARCH_CAPTURE, result.stdout);
    }
    if (['markdown', 'csv'].includes(format)) assert.match(result.stdout, /sys_script_include/);
  }
  assert.ok(calls.some((call) => call.auth === `Basic ${Buffer.from('fixture:offline-fixture').toString('base64')}`));
  assert.ok(calls.every((call) => call.method === 'GET' || (call.method === 'POST' && (call.path === '/api/now/graphql' || call.path.startsWith('/angular.do')))));
  assert.ok(calls.filter((call) => call.path === '/api/now/graphql').every((call) => JSON.parse(call.body).query.startsWith('query {')));
  assert.ok(calls.every((call) => !call.path.includes('sn_codesearch/code_search') && !call.path.includes('processflow')));
  assert.equal(await fs.readFile(path.join(configDir, 'config.json'), 'utf8'), config);
  denied = true;
  await assert.rejects(run(['--json']), (error) => {
    assert.notEqual(error.code, 0);
    assert.match(error.stdout + error.stderr, /Forbidden by ACL/);
    assert.equal(JSON.parse(error.stdout || error.stderr).ok, false);
    return true;
  });
});
