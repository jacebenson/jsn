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
import { readDependencyTree, formatPluginTree, TREE_LIMITS, listPlans, showPlan, formatPlan, formatPlans } from '../src/plugins.js';
import { pluginsCmd } from '../src/commands/plugins.js';
import { isMutationCommand } from '../src/mutations.js';
import { operationOf } from '../src/capabilities.js';
import { errAPI, errNetwork, errNotJSON } from '../src/errors.js';
import { compareInstanceInventory } from '../src/instance-inventory.js';
import { loopbackCredentialArgs, loopbackFixtureEnv } from './support/loopback-credential-fixture.mjs';

// Raw v_plugin values: active is active/inactive and requires is comma-separated plugin ids.
const plugin = (id, requires = [], extra = {}) => ({ id, name: `Name of ${id}`, version: '1.0.0', available_version: '1.0.0', active: 'active', state: 'published', requires: requires.join(','), scope: 'global', entitled: 'not_applicable', block_install: 'false', supports_rollback: 'true', has_demo_data: 'false', licensable: 'false', provider: 'ServiceNow', ...extra });
// root -> a, b, an unlisted id; a -> c, b (b is shared); c -> a (a cycle); b -> b (requires itself).
const graph = [
  plugin('com.example.root', ['com.example.a', 'com.example.b', 'com.hidden.core']),
  plugin('com.example.a', ['com.example.c', 'com.example.b']),
  plugin('com.example.b', ['com.example.b'], { active: 'inactive', block_install: 'true' }),
  plugin('com.example.c', ['com.example.a']),
];
function fixtureSdk(rows = graph, reply = found => found) {
  const calls = [];
  return { calls, listStrict: async (table, params) => {
    calls.push({ table, query: params.get('sysparm_query'), params });
    const ids = params.get('sysparm_query').replace(/^idIN/, '').split(',');
    return reply(rows.filter(row => ids.includes(row.id)), ids);
  } };
}

test('show reads one level per query by raw plugin id and names cycles, shared and unlisted plugins', async () => {
  const sdk = fixtureSdk();
  const data = await readDependencyTree(sdk, 'com.example.root');
  assert.deepEqual(sdk.calls.map(call => [call.table, call.query]), [['v_plugin', 'idINcom.example.root'], ['v_plugin', 'idINcom.example.a,com.example.b,com.hidden.core'], ['v_plugin', 'idINcom.example.c']]);
  for (const { params } of sdk.calls) {
    assert.equal(params.get('sysparm_display_value'), 'false');
    assert.ok(params.get('sysparm_fields').split(',').includes('requires'));
    assert.equal(Number(params.get('sysparm_limit')), params.get('sysparm_query').split(',').length);
  }
  assert.deepEqual(data.dependencies.map(dep => [dep.id, dep.depth, dep.listed, dep.active]), [['com.example.a', 1, true, true], ['com.example.b', 1, true, false], ['com.hidden.core', 1, false, null], ['com.example.c', 2, true, true]]);
  assert.equal(data.count, 4);
  assert.deepEqual(data.inactive, ['com.example.b']);
  assert.deepEqual(data.unlisted, ['com.hidden.core']);
  assert.deepEqual(data.cycles, [['com.example.c', 'com.example.a'], ['com.example.b', 'com.example.b']]);
  assert.equal(data.complete, true);
  assert.equal(data.plugin.block_install, false);
  assert.equal(data.dependencies[1].block_install, true);
  const text = formatPluginTree(data);
  assert.match(text, /Scope global, provider ServiceNow, state published, entitled not_applicable; rollback supported, no demo data, not licensable\n/);
  assert.match(text, /4 dependencies: 1 inactive, 1 not listed in v_plugin, 2 cycle\(s\)/);
  assert.match(text, /├─ com\.example\.a {2}Name of com\.example\.a 1\.0\.0, active\n│ {2}├─ com\.example\.c {2}.*\n│ {2}│ {2}└─ com\.example\.a \(cycle\)\n│ {2}└─ com\.example\.b {2}Name of com\.example\.b 1\.0\.0, INACTIVE, install blocked\n│ {2} {2} └─ com\.example\.b \(cycle\)\n├─ com\.example\.b \(shown above\)\n└─ com\.hidden\.core {2}not listed in v_plugin, state unknown/);
});

test('a plugin with no dependencies reads once; an id v_plugin does not list is not found', async () => {
  const lone = fixtureSdk([plugin('com.example.lone')]);
  const data = await readDependencyTree(lone, 'com.example.lone');
  assert.equal(lone.calls.length, 1);
  assert.equal(data.count, 0);
  assert.match(formatPluginTree(data), /\(no dependencies\)/);
  await assert.rejects(readDependencyTree(fixtureSdk(), 'com.example.absent'), error => error.code === 'not_found' && /Plugin not found: com\.example\.absent/.test(error.message) && /does not show it is absent or inactive/.test(error.hint));
});

test('invalid plugin ids are refused before any request', async () => {
  const sdk = fixtureSdk();
  for (const id of [undefined, '', 'bad^id', 'a,b', 'idINx y', 'x'.repeat(101)]) await assert.rejects(readDependencyTree(sdk, id), error => error.code === 'usage_error', String(id));
  assert.equal(sdk.calls.length, 0);
});

test('malformed, denied and inconsistent responses are never reported as a tree', async () => {
  const cases = {
    'display value for active': found => found.map(row => ({ ...row, active: 'Active' })),
    'unreadable id in requires': found => found.map(row => ({ ...row, requires: 'com.example.a^ORactive=true' })),
    'a row not asked for': found => [...found, plugin('com.example.other')],
    'the same row twice': found => [...found, ...found],
    'a row without an id': found => found.map(row => ({ ...row, id: '' })),
    'a non-object row': () => ['com.example.root'],
    // A field ACL can drop requires from the row; read as no requirements, the tree would look complete.
    'a row without requires': found => found.map(({ requires: _requires, ...row }) => row),
  };
  for (const [name, reply] of Object.entries(cases)) await assert.rejects(readDependencyTree(fixtureSdk(graph, reply), 'com.example.root'), /Malformed v_plugin response/, name);
  const denied = { listStrict: async () => { throw Object.assign(new Error('Forbidden'), { status: 403 }); } };
  await assert.rejects(readDependencyTree(denied, 'com.example.root'), /Forbidden/);
  let level = 0;
  const failsLater = fixtureSdk(graph, found => { if (++level === 2) throw Object.assign(new Error('Forbidden'), { status: 403 }); return found; });
  await assert.rejects(readDependencyTree(failsLater, 'com.example.root'), /Forbidden/);
});

test('reads are bounded: ids chunk at 100, and a deep or wide tree stops and says it is incomplete', async () => {
  const wide = Array.from({ length: 150 }, (_, i) => `com.example.w${i}`);
  const chunked = fixtureSdk([plugin('com.example.root', wide), ...wide.map(id => plugin(id))]);
  assert.equal((await readDependencyTree(chunked, 'com.example.root')).count, 150);
  assert.deepEqual(chunked.calls.map(call => call.query.split(',').length), [1, 100, 50]);

  const chain = Array.from({ length: TREE_LIMITS.depth + 2 }, (_, i) => plugin(`com.example.p${i}`, [`com.example.p${i + 1}`]));
  const deep = fixtureSdk(chain);
  const cut = await readDependencyTree(deep, 'com.example.p0');
  assert.equal(deep.calls.length, TREE_LIMITS.depth + 1);
  assert.deepEqual([cut.complete, cut.limit_reached, cut.count], [false, 'depth', TREE_LIMITS.depth]);
  assert.match(formatPluginTree(cut), /INCOMPLETE, the depth limit \(50\) was reached[\s\S]*com\.example\.p51 {2}not read: tree limit reached/);

  const many = Array.from({ length: TREE_LIMITS.nodes }, (_, i) => `com.example.n${i}`);
  const huge = fixtureSdk([plugin('com.example.root', many)]);
  const capped = await readDependencyTree(huge, 'com.example.root');
  assert.equal(huge.calls.length, 1);
  assert.deepEqual([capped.complete, capped.limit_reached], [false, 'nodes']);
});

// Serves the inventory read (a count, then pages) and the tree read (exact ids) from one row set.
function inventorySdk(rows) {
  const calls = [];
  return { calls, baseURL: 'http://fixture', request: async () => (calls.push('count'), { result: { stats: { count: String(rows.length) } } }), listStrict: async (_table, params) => {
    const get = key => params instanceof URLSearchParams ? params.get(key) : params[key];
    const query = get('sysparm_query');
    calls.push(query);
    if (query.startsWith('idIN')) return rows.filter(row => query.slice(4).split(',').includes(row.id));
    return rows.slice(Number(get('sysparm_offset')), Number(get('sysparm_offset')) + 200);
  } };
}
const local = row => ({ sys_id: `local-${row.id}`, ...row });
const profiles = sdks => ({ config: { profiles: { pdi: { instance_url: 'https://pdi.example.test' }, vendor: { instance_url: 'https://vendor.example.test' } } }, getSDKForProfile: (_instance, { profileName }) => sdks[profileName] });

test('plugins compare <id> narrows the comparison to the plugin and its tree read on the source', async () => {
  const source = [...graph, plugin('com.example.unrelated')].map(local);
  const target = [plugin('com.example.root', [], { version: '2.0.0' }), graph[1], plugin('com.example.c', [], { active: 'inactive' }), plugin('com.example.unrelated'), plugin('com.example.extra'), plugin('com.hidden.core')].map(local);
  const sdks = { pdi: inventorySdk(source), vendor: inventorySdk(target) };
  const data = await compareInstanceInventory({ source: 'pdi', target: 'vendor', id: 'com.example.root', maxPages: 30 }, profiles(sdks), 'plugins', false);
  assert.deepEqual(data.records.map(row => [row.id, row.status]), [['com.example.a', 'matching'], ['com.example.b', 'source_only'], ['com.example.c', 'different'], ['com.example.root', 'different']]);
  assert.deepEqual(data.tree, { plugin: 'com.example.root', count: 4, complete: true, unlisted: ['com.hidden.core'] });
  assert.deepEqual(data.counts, { matching: 1, different: 2, source_only: 1, target_only: 0, unknown: 0 });
  assert.equal(data.complete, true);
  assert.equal(sdks.vendor.calls.some(query => typeof query === 'string' && query.startsWith('idIN')), false);
  assert.match(data._formatted, /Narrowed to com\.example\.root and the 4 plugins it requires on pdi; 1 not listed in v_plugin there are not compared/);

  const whole = await compareInstanceInventory({ source: 'pdi', target: 'vendor', maxPages: 30 }, profiles({ pdi: inventorySdk(source), vendor: inventorySdk(target) }), 'plugins', false);
  assert.equal(whole.records.length, 7);
  assert.equal(Object.hasOwn(whole, 'tree'), false);
  assert.doesNotMatch(whole._formatted, /Narrowed/);

  const chain = Array.from({ length: TREE_LIMITS.depth + 2 }, (_, i) => local(plugin(`com.example.p${i}`, [`com.example.p${i + 1}`])));
  const cut = await compareInstanceInventory({ source: 'pdi', target: 'vendor', id: 'com.example.p0', maxPages: 30 }, profiles({ pdi: inventorySdk(chain), vendor: inventorySdk(chain) }), 'plugins', false);
  assert.deepEqual([cut.complete, cut.tree.complete, cut.records.length], [false, false, TREE_LIMITS.depth + 1]);
  assert.match(cut._formatted, /\(INCOMPLETE tree\)[\s\S]*Complete visible inventories/);

  for (const [args, code] of [[{ id: 'bad^id' }, 'usage_error'], [{ id: 'com.example.root', maxPages: 0 }, 'usage_error'], [{ id: 'com.example.absent' }, 'not_found']]) {
    const failing = { pdi: inventorySdk(source), vendor: inventorySdk(target) };
    const label = JSON.stringify(args);
    await assert.rejects(compareInstanceInventory({ source: 'pdi', target: 'vendor', maxPages: 30, ...args }, profiles(failing), 'plugins', false), error => error.code === code, label);
    assert.equal(failing.vendor.calls.length, 0, label);
    assert.equal(failing.pdi.calls.length, code === 'usage_error' ? 0 : 1, label);
  }
});

// root (inactive) -> a (inactive), b (active), an unlisted id; a -> c (inactive), b; c -> a (a cycle); d -> c.
const installGraph = () => [
  plugin('com.example.root', ['com.example.a', 'com.example.b', 'com.hidden.core'], { active: 'inactive' }),
  plugin('com.example.a', ['com.example.c', 'com.example.b'], { active: 'inactive' }),
  plugin('com.example.b'),
  plugin('com.example.c', ['com.example.a'], { active: 'inactive' }),
  plugin('com.example.d', ['com.example.c'], { active: 'inactive' }),
];
const TRACKER = 'f'.repeat(32);
const accepted = { result: { links: { progress: { id: TRACKER, url: `https://example.test/api/sn_cicd/progress/${TRACKER}` } }, status: '0', status_label: 'Pending', error: '', percent_complete: 0 } };
function installFixture({ rows = installGraph(), activation = accepted, progress = ['2'], activates = true, readback } = {}) {
  const commands = [];
  pluginsCmd(fn => fn).builder({ command(c) { commands.push(c); return this; } });
  const handler = commands.find(c => c.command.startsWith('install ')).handler;
  const reads = fixtureSdk(rows), sent = [];
  let posted = false, data, options;
  const sdk = { baseURL: 'https://example.test', listStrict: async (table, params) => {
    if (posted && readback) return readback();
    return reads.listStrict(table, params);
  }, request: async (url, opts) => {
    sent.push({ url, method: opts.method });
    if (url.includes('/activate')) {
      posted = true;
      if (activates) for (const row of rows) row.active = 'active';
      if (activation instanceof Error) throw activation;
      return activation;
    }
    const next = progress.length > 1 ? progress.shift() : progress[0];
    if (next instanceof Error) throw next;
    return { result: { status: next, status_label: { 1: 'Running', 2: 'Successful', 3: 'Failed' }[next], status_message: next === '3' ? 'Plugin dependency failed' : '', error: '', percent_complete: next === '2' ? 100 : 40 } };
  } };
  const app = { sdk, requireInstance() {}, ok(value, opts) { data = value; options = opts; } };
  const run = argv => handler({ yes: false, timeout: 1800, pollInterval: 0, ...argv }, app);
  return { run, reads: reads.calls, sent, get data() { return data; }, get options() { return options; } };
}

test('plugins install and rollback are declared mutations, rollback a delete; show and compare are reads', () => {
  for (const verb of ['install', 'rollback']) assert.equal(isMutationCommand({ _: ['plugins', verb] }), true, verb);
  assert.equal(operationOf({ _: ['plugins', 'rollback'] }), 'delete');
  for (const verb of ['show', 'compare']) assert.equal(isMutationCommand({ _: ['plugins', verb] }), false, verb);
});

test('install previews by default: required plugins first, unlisted and cycles named, nothing sent', async () => {
  const one = installFixture();
  await one.run({ ids: ['com.example.root'] });
  assert.equal(one.sent.length, 0);
  assert.deepEqual([one.data.dry_run, one.data.sent], [true, false]);
  assert.deepEqual(one.data.plugins.map(p => [p.id, p.required_by_request]), [['com.example.c', true], ['com.example.a', true], ['com.example.root', false]]);
  assert.deepEqual(one.data.unlisted, ['com.hidden.core']);
  assert.deepEqual(one.data.cycles, [['com.example.c', 'com.example.a']]);
  assert.deepEqual(one.data.refusals, []);
  assert.equal(one.data.rerun, 'jsn plugins install com.example.root --yes');
  assert.match(one.options.summary, /^Dry run: 3 plugin\(s\) would be activated; nothing sent$/);
  assert.match(one.data._formatted, /preview, nothing sent\nPlugins to activate, required plugins first:\n {2}1\. com\.example\.c .*, required\n {2}2\. com\.example\.a .*\n {2}3\. com\.example\.root {2}Name of com\.example\.root 1\.0\.0\nNot listed in v_plugin, state unknown: com\.hidden\.core\nCycles, not followed: com\.example\.c -> com\.example\.a/);

  const several = installFixture();
  await several.run({ ids: ['com.example.d', 'com.example.root', 'com.example.d'] });
  assert.equal(several.sent.length, 0);
  assert.deepEqual(several.data.requested, ['com.example.d', 'com.example.root']);
  // a and c require each other; entered from d, the walk reaches c first, so a comes before it.
  assert.deepEqual(several.data.plugins.map(p => p.id), ['com.example.a', 'com.example.c', 'com.example.d', 'com.example.root']);
  assert.equal(several.data.rerun, null);

  const pinned = installFixture();
  await pinned.run({ ids: ['com.example.root'], profile: 'pdi', instance: 'https://pdi.example.test' });
  assert.equal(pinned.data.rerun, 'jsn plugins install com.example.root --yes --profile pdi --instance https://pdi.example.test');
  assert.deepEqual(pinned.options.breadcrumbs.map(b => b.cmd), [pinned.data.rerun]);
});

test('install refuses before sending: several ids with --yes, bad input, active, blocked and incomplete trees', async () => {
  for (const argv of [{ ids: ['com.example.root', 'com.example.d'], yes: true }, { ids: ['bad^id'] }, { ids: [] }, { ids: ['com.example.root'], timeout: 0 }, { ids: ['com.example.root'], pollInterval: 301 }]) {
    const f = installFixture();
    await assert.rejects(f.run(argv), error => error.code === 'usage_error', JSON.stringify(argv));
    assert.deepEqual([f.reads.length, f.sent.length], [0, 0], JSON.stringify(argv));
  }
  const absent = installFixture();
  await assert.rejects(absent.run({ ids: ['com.example.absent'], yes: true }), error => error.code === 'not_found');
  assert.equal(absent.sent.length, 0);
  const cases = {
    'already active': installGraph().map(row => row.id === 'com.example.root' ? { ...row, active: 'active' } : row),
    'it is required, inactive and its install is blocked': installGraph().map(row => row.id === 'com.example.c' ? { ...row, block_install: 'true' } : row),
    'install is blocked': installGraph().map(row => row.id === 'com.example.root' ? { ...row, block_install: 'true' } : row),
    // A field ACL can drop block_install; read as not blocked, a blocked plugin would pass the gate.
    'its install block could not be read': installGraph().map(row => row.id === 'com.example.c' ? { ...row, block_install: '' } : row),
    'its dependency tree is incomplete (the depth limit was reached)': Array.from({ length: TREE_LIMITS.depth + 2 }, (_, i) => plugin(i ? `com.example.p${i}` : 'com.example.root', [`com.example.p${i + 1}`], { active: 'inactive' })),
  };
  for (const [reason, rows] of Object.entries(cases)) {
    const preview = installFixture({ rows });
    await preview.run({ ids: ['com.example.root'] });
    assert.ok(preview.data.refusals.some(r => r.reason === reason), reason);
    assert.equal(preview.data.rerun, null, reason);
    assert.match(preview.options.summary, /^Dry run: nothing can be activated; refused: .*; nothing sent$/, reason);
    if (preview.data.plugins.length) assert.match(preview.data._formatted, /Plugins activation would need, required plugins first:/, reason);
    const sent = installFixture({ rows });
    await assert.rejects(sent.run({ ids: ['com.example.root'], yes: true }), error => error.code === 'usage_error' && error.message.includes(reason) && /Nothing was sent/.test(error.message), reason);
    assert.equal(sent.sent.length, 0, reason);
  }
});

test('install --yes activates one plugin, waits on its tracker and verifies every activated plugin on v_plugin', async () => {
  const f = installFixture({ progress: ['1', '2'] });
  await f.run({ ids: ['com.example.root'], yes: true });
  assert.deepEqual(f.sent.map(s => [s.method ?? 'GET', s.url]), [['POST', 'https://example.test/api/sn_cicd/plugin/com.example.root/activate'], ['GET', `https://example.test/api/sn_cicd/progress/${TRACKER}`], ['GET', `https://example.test/api/sn_cicd/progress/${TRACKER}`]]);
  assert.equal(f.reads.at(-1).query, 'idINcom.example.c,com.example.a,com.example.root');
  assert.deepEqual([f.data.verified, f.data.still_inactive, f.data.succeeded], [true, [], true]);
  assert.equal(f.options.summary, 'Activated com.example.root and 2 required plugin(s); verified on v_plugin');
  assert.match(f.data._formatted, /tracker f{32}, Successful[\s\S]*Verified: v_plugin shows all 3 active\./);
});

test('install --yes follows a tracker that came back with a warning, since the activation was queued', async () => {
  // dev485581 answered a licensable plugin's activation with this error text and a tracker, then activated it.
  const warning = '[WARNING] Plugin being activated requires a license, will not allow activation in production';
  const f = installFixture({ activation: { result: { ...accepted.result, error: warning } } });
  await f.run({ ids: ['com.example.root'], yes: true });
  assert.equal(f.sent.filter(s => s.url.includes('/activate')).length, 1);
  assert.deepEqual([f.data.verified, f.data.activation_warning], [true, warning]);
  assert.match(f.data._formatted, /\nInstance warning: \[WARNING\] Plugin being activated requires a license/);
});

test('install --yes never reports a rejected, failed, unreadable or unverified activation as success', async () => {
  const forbidden = () => Object.assign(new Error('Forbidden'), { status: 403 });
  const cases = [
    ['api_error', { activation: { result: 'text' } }],
    ['plugin_activation_rejected', { activation: { result: { error: 'Plugin ID is not valid', status: '3' } } }],
    ['plugin_activation_unknown', { activation: { result: { status: '0', links: {} } } }],
    // No answer is not a rejection: a load balancer's 5xx, a timeout or a dropped connection may follow an accepted request.
    ['plugin_activation_unknown', { activation: errAPI(500, 'snow_adc') }],
    ['plugin_activation_unknown', { activation: errNetwork(new Error('Request timed out')) }],
    ['plugin_activation_unknown', { activation: new TypeError('fetch failed') }],
    ['plugin_activation_unknown', { activation: errNotJSON(200, '{"result":{"links"', { mutation: true }) }],
    ['api_error', { activation: errAPI(404, 'Plugin ID is not valid') }],
    ['plugin_activation_failed', { progress: ['3'] }],
    ['plugin_activation_failed', { progress: ['3'], readback: () => { throw forbidden(); } }],
    ['plugin_progress_unavailable', { progress: [forbidden()] }],
    ['plugin_verification_failed', { activates: false }],
    ['plugin_readback_unavailable', { readback: () => { throw forbidden(); } }],
  ];
  for (const [code, options] of cases) {
    const f = installFixture(options);
    // Every recovery hint keeps the selectors, so following one reads the instance that ran the activation.
    await assert.rejects(f.run({ ids: ['com.example.root'], yes: true, profile: 'vendor' }), error => error.code === code && (code === 'api_error' || /plugins show com\.example\.root --profile vendor/.test(error.hint)), code);
    assert.equal(f.sent.filter(s => s.url.includes('/activate')).length, 1, code);
    assert.equal(f.data, undefined, code);
  }
});

test('an activation still running when the wait ends keeps its tracker, is not verified, exits 1 and is not resent', async () => {
  const sdk = installFixture({ progress: ['1'] });
  await sdk.run({ ids: ['com.example.root'], yes: true, timeout: 1, pollInterval: 1 });
  try {
    assert.equal(process.exitCode, 1);
    assert.deepEqual([sdk.data.wait_timed_out, sdk.data.verified, sdk.data.tracker_id], [true, false, TRACKER]);
    assert.equal(sdk.sent.filter(s => s.url.includes('/activate')).length, 1);
    assert.match(sdk.options.summary, /still running after 1s \(tracker f{32}\); not verified/);
  } finally { process.exitCode = undefined; }
});

// leaf requires base; child requires leaf and came in with leaf's activation; near names a longer id that contains leaf's.
const CTX = 'c'.repeat(32), OLDER = '1'.repeat(32), NEWER = 'e'.repeat(32), LEAF_DOC = '7'.repeat(32), CHILD_DOC = '8'.repeat(32);
const ctxRow = (sys_id, number, id, state = 'recorded') => ({ sys_id: { value: sys_id, display_value: sys_id }, number: { value: number, display_value: number }, state: { value: state, display_value: { recorded: 'Finished recording', rolled_back: 'Rolled back' }[state] ?? state }, type: { value: 'plugin', display_value: 'Plugin Activation/Upgrade' }, to_version: { value: id, display_value: id }, sys_created_on: { value: '2026-12-21 12:27:24', display_value: '2026-12-21 04:27:24' } });
const rollbackRows = () => [plugin('com.example.leaf', ['com.example.base']), plugin('com.example.base'), plugin('com.example.child', ['com.example.leaf']), plugin('com.example.near', ['com.example.leaf.extra']), plugin('com.example.gone', ['com.example.leaf'], { active: 'inactive' })];
const rollbackContexts = () => [ctxRow(CTX, 'BAK0000002', 'com.example.leaf'), ctxRow(OLDER, 'BAK0000001', 'com.example.base')];
const sequence = (doc, context = CTX) => ({ document_id: { value: doc, display_value: doc }, context: { value: context, display_value: 'BAK0000002' } });
const rollbackGroups = [['sys_plugins', 'insert', 4], ['sys_properties', 'update', 2], ['sys_padlock', 'delete', 1]].map(([table, operation, count]) => ({ stats: { count: String(count) }, groupby_fields: [{ field: 'target_class_name', value: table }, { field: 'operation', value: operation }] }));
function rollbackFixture({ rows = rollbackRows(), contexts = rollbackContexts(), sequences = [sequence(LEAF_DOC), sequence(LEAF_DOC), sequence(CHILD_DOC), sequence(CHILD_DOC)], sysPlugins = [{ sys_id: LEAF_DOC, source: 'com.example.leaf' }, { sys_id: CHILD_DOC, source: 'com.example.child' }], groups = rollbackGroups, rollback = accepted, progress = ['2'], rollsBack = row => { row.active = 'inactive'; }, contextRollsBack = true, contextReply, readback } = {}) {
  const commands = [];
  pluginsCmd(fn => fn).builder({ command(c) { commands.push(c); return this; } });
  const handler = commands.find(c => c.command.startsWith('rollback ')).handler;
  const reads = [], sent = [];
  let posted = false, data, options;
  const sdk = { baseURL: 'https://example.test', aggregate: async (table, opts) => (reads.push({ table, query: opts.query }), { groups }), listStrict: async (table, params) => {
    const query = params.get('sysparm_query');
    reads.push({ table, query, limit: params.get('sysparm_limit') });
    if (posted && readback) readback(table);
    if (table === 'v_plugin') return query.startsWith('idIN') ? rows.filter(row => query.slice(4).split(',').includes(row.id)) : rows.filter(row => row.active === 'active' && row.requires.includes(query.split('requiresLIKE')[1]));
    if (table === 'sys_rollback_sequence') return sequences;
    if (table === 'sys_plugins') return sysPlugins.filter(row => query.slice(8).split(',').includes(row.sys_id));
    if (contextReply) return contextReply(query);
    const id = query.match(/to_version=([^^]+)/)?.[1], sysId = query.match(/^sys_id=(\w+)/)?.[1];
    return contexts.filter(row => sysId ? row.sys_id.value === sysId : id ? row.to_version.value === id : row.state.value === 'recorded').slice(0, 1);
  }, request: async (url, opts) => {
    sent.push({ url, method: opts.method });
    if (url.endsWith('/rollback')) {
      posted = true;
      if (rollsBack) rows.filter(row => ['com.example.leaf', 'com.example.child'].includes(row.id)).forEach(rollsBack);
      if (rollsBack && contextRollsBack) contexts[0].state.value = 'rolled_back';
      if (rollback instanceof Error) throw rollback;
      return rollback;
    }
    const next = progress.length > 1 ? progress.shift() : progress[0];
    if (next instanceof Error) throw next;
    return { result: { status: next, status_label: { 1: 'Running', 2: 'Successful', 3: 'Failed' }[next], status_message: next === '3' ? 'Rollback failed' : '', error: '', percent_complete: next === '2' ? 100 : 40 } };
  } };
  const app = { sdk, requireInstance() {}, ok(value, opts) { data = value; options = opts; } };
  const run = argv => handler({ id: 'com.example.leaf', yes: false, timeout: 1800, pollInterval: 0, ...argv }, app);
  return { run, reads, sent, posts: () => sent.filter(s => s.method === 'POST').length, get data() { return data; }, get options() { return options; } };
}

test('rollback previews the plugin, its context, what comes down with it and what the context undoes, and refuses before sending', async () => {
  const f = rollbackFixture();
  await f.run({ profile: 'pdi' });
  assert.equal(f.sent.length, 0);
  assert.deepEqual(f.reads.map(r => [r.table, r.query]), [['v_plugin', 'idINcom.example.leaf'], ['sys_rollback_context', 'type=plugin^to_version=com.example.leaf^ORDERBYDESCsys_created_on'], ['sys_rollback_context', 'type=plugin^state=recorded^ORDERBYDESCsys_created_on'],
    ['sys_rollback_sequence', `context=${CTX}^target_class_name=sys_plugins^operation=insert`], ['sys_plugins', `sys_idIN${LEAF_DOC},${CHILD_DOC}`], ['sys_rollback_sequence', `context=${CTX}`], ['v_plugin', 'active=active^requiresLIKEcom.example.leaf'], ['v_plugin', 'active=active^requiresLIKEcom.example.child']]);
  assert.deepEqual([f.data.dry_run, f.data.sent, f.data.refusals, f.data.comes_down, f.data.total], [true, false, [], ['com.example.child'], 7]);
  assert.deepEqual(f.data.dependents, [{ id: 'com.example.child', name: 'Name of com.example.child', requires: 'com.example.leaf', comes_down: true }]);
  assert.deepEqual([f.data.rollback_context.number, f.data.rollback_context.state, f.data.plugin.has_demo_data], ['BAK0000002', 'recorded', false]);
  assert.equal(f.data.rerun, 'jsn plugins rollback com.example.leaf --yes --profile pdi');
  assert.equal(f.options.summary, 'Dry run: rolling back com.example.leaf undoes 7 recorded row operation(s) and 1 more plugin(s); nothing sent');
  assert.match(f.data._formatted, /^Rollback of com\.example\.leaf: preview, nothing sent\nName of com\.example\.leaf 1\.0\.0, active; supports rollback; no demo data\nRollback context BAK0000002 \[c{32}\], Finished recording, recorded 2026-12-21 12:27:24\nComes down with it \(activated in the same context\): com\.example\.child\nActive plugins that require it or a plugin activated with it: com\.example\.child \(comes down with it\)\nRecorded in the context and undone: 7 row operation\(s\) across 3 table\(s\): 4 insert\(s\) deleted, 2 update\(s\) and 1 delete\(s\) restored\.[^\n]*\n {2}4 {2}insert {2}sys_plugins/);

  for (const argv of [{ id: 'bad^id' }, { timeout: 0 }, { pollInterval: 301 }]) {
    const bad = rollbackFixture();
    await assert.rejects(bad.run({ ...argv, yes: true }), error => error.code === 'usage_error', JSON.stringify(argv));
    assert.deepEqual([bad.reads.length, bad.sent.length], [0, 0], JSON.stringify(argv));
  }
  const absent = rollbackFixture();
  await assert.rejects(absent.run({ id: 'com.example.absent', yes: true }), error => error.code === 'not_found');
  assert.equal(absent.sent.length, 0);
  const leaf = extra => rollbackRows().map(row => row.id === 'com.example.leaf' ? { ...row, ...extra } : row);
  const cases = {
    'it is not active': { rows: leaf({ active: 'inactive' }) },
    'it does not support rollback': { rows: leaf({ supports_rollback: 'false' }) },
    // A field ACL can drop supports_rollback; read as supported, a plugin without rollback would pass the gate.
    'its rollback support could not be read': { rows: leaf({ supports_rollback: '' }) },
    'no plugin rollback context records its activation or upgrade': { contexts: [ctxRow(OLDER, 'BAK0000001', 'com.example.base')] },
    'its rollback context BAK0000002 is Rolled back, not Finished recording': { contexts: [ctxRow(CTX, 'BAK0000002', 'com.example.leaf', 'rolled_back'), ctxRow(OLDER, 'BAK0000001', 'com.example.base')] },
    // The platform's own denial: "This context is not the most recent recorded".
    'only the newest plugin rollback context can be rolled back, and BAK0000003 (com.example.base) is newer than BAK0000002': { contexts: [ctxRow(NEWER, 'BAK0000003', 'com.example.base'), ...rollbackContexts()] },
    'active plugins that require it or a plugin activated with it would stay active: com.example.other': { rows: [...rollbackRows(), plugin('com.example.other', ['com.example.base', 'com.example.leaf'])] },
    // A plugin activated with it comes down too, so what requires that one blocks as well.
    'active plugins that require it or a plugin activated with it would stay active: com.example.late (requires com.example.child)': { rows: [...rollbackRows(), plugin('com.example.late', ['com.example.child'])] },
    'more than 500 active plugins name it or a plugin activated with it in requires': { rows: [...rollbackRows(), ...Array.from({ length: 501 }, (_, i) => plugin(`com.example.d${i}`, ['com.example.leaf.extra']))] },
    'the plugins BAK0000002 activated could not all be read': { sysPlugins: [{ sys_id: LEAF_DOC, source: 'com.example.leaf' }] },
  };
  for (const [reason, options] of Object.entries(cases)) {
    const preview = rollbackFixture(options);
    await preview.run({});
    assert.ok(preview.data.refusals.some(r => r.startsWith(reason)), reason);
    assert.deepEqual([preview.data.rerun, preview.options.breadcrumbs], [null, []], reason);
    assert.match(preview.options.summary, /^Dry run: com\.example\.leaf cannot be rolled back: .*; nothing sent$/, reason);
    const sent = rollbackFixture(options);
    await assert.rejects(sent.run({ yes: true }), error => error.code === 'usage_error' && error.message.includes(reason) && /Nothing was sent/.test(error.message), reason);
    assert.equal(sent.sent.length, 0, reason);
  }
  const malformed = {
    // A server that ignores the to_version filter must not pass another plugin's context off as this one's.
    "asked for com.example.leaf's context, got com.example.base's": { contextReply: () => [ctxRow(OLDER, 'BAK0000001', 'com.example.base')] },
    'a sequence row of BAK0000002 belongs to another context': { sequences: [sequence(LEAF_DOC, OLDER)] },
    'is not a plugin context': { contexts: [{ ...ctxRow(CTX, 'BAK0000002', 'com.example.leaf'), type: { value: 'scripts_bg' } }] },
    'Unreadable operation counts for rollback context BAK0000002': { groups: [{ stats: { count: 'x' }, groupby_fields: [] }] },
  };
  for (const [name, options] of Object.entries(malformed)) {
    const f2 = rollbackFixture(options);
    await assert.rejects(f2.run({ yes: true }), error => error.message.includes(name), name);
    assert.equal(f2.sent.length, 0, name);
  }
});

test('rollback --yes rolls back one plugin, waits on its tracker and verifies it on v_plugin and its context; never reports a failure as success', async () => {
  const f = rollbackFixture({ progress: ['1', '2'] });
  await f.run({ yes: true });
  assert.deepEqual(f.sent.map(s => [s.method, s.url]), [['POST', 'https://example.test/api/sn_cicd/plugin/com.example.leaf/rollback'], ['GET', `https://example.test/api/sn_cicd/progress/${TRACKER}`], ['GET', `https://example.test/api/sn_cicd/progress/${TRACKER}`]]);
  assert.deepEqual(f.reads.slice(-2).map(r => r.query), ['idINcom.example.leaf,com.example.child', `sys_id=${CTX}`]);
  assert.deepEqual([f.data.verified, f.data.not_rolled_back, f.data.context_state, f.data.after], [true, [], 'rolled_back', { active: false, version: '1.0.0' }]);
  assert.equal(f.options.summary, 'Rolled back com.example.leaf and 1 plugin(s) activated with it; verified on v_plugin and BAK0000002');
  assert.match(f.data._formatted, /tracker f{32}, Successful\nBefore: [\s\S]*Now: com\.example\.leaf inactive at 1\.0\.0; rollback context BAK0000002 reads rolled_back\.\nVerified: v_plugin shows com\.example\.leaf rolled back with 1 plugin\(s\), and BAK0000002 is rolled_back\.$/);
  // An upgrade's rollback leaves the plugin active at the version before it.
  const upgrade = rollbackFixture({ rows: rollbackRows().filter(row => row.id !== 'com.example.child'), sequences: [], rollsBack: row => { if (row.id === 'com.example.leaf') row.version = '0.9.0'; } });
  await upgrade.run({ yes: true });
  assert.deepEqual([upgrade.data.verified, upgrade.data.after], [true, { active: true, version: '0.9.0' }]);

  const forbidden = () => Object.assign(new Error('Forbidden'), { status: 403 });
  const cases = [
    ['api_error', { rollback: { result: 'text' } }],
    ['plugin_rollback_rejected', { rollback: { result: { error: 'No rollback context found', status: '3' } } }],
    ['plugin_rollback_unknown', { rollback: { result: { status: '0', links: {} } } }],
    ['plugin_rollback_unknown', { rollback: errAPI(500, 'snow_adc') }],
    ['plugin_rollback_unknown', { rollback: errNetwork(new Error('Request timed out')) }],
    ['api_error', { rollback: errAPI(409, 'Conflict') }],
    ['plugin_rollback_failed', { progress: ['3'] }],
    ['plugin_progress_unavailable', { progress: [forbidden()] }],
    ['plugin_rollback_verification_failed', { rollsBack: null }],
    // A plugin that came down but whose context still reads recorded is not a finished rollback.
    ['plugin_rollback_verification_failed', { contextRollsBack: false }],
    ['plugin_readback_unavailable', { readback: () => { throw forbidden(); } }],
  ];
  for (const [code, options] of cases) {
    const failing = rollbackFixture(options);
    await assert.rejects(failing.run({ yes: true, profile: 'vendor' }), error => error.code === code && (code === 'api_error' || /--profile vendor/.test(error.hint)), code);
    assert.equal(failing.posts(), 1, code);
    assert.equal(failing.data, undefined, code);
  }
  const slow = rollbackFixture({ progress: ['1'] });
  await slow.run({ yes: true, timeout: 1, pollInterval: 1 });
  try {
    assert.equal(process.exitCode, 1);
    assert.deepEqual([slow.data.wait_timed_out, slow.data.verified, slow.posts()], [true, false, 1]);
    assert.match(slow.options.summary, /still running after 1s \(tracker f{32}\); not verified/);
  } finally { process.exitCode = undefined; }
});

const PLAN = 'a'.repeat(32), OTHER = 'b'.repeat(32);
const dv = (value, display = value) => ({ value, display_value: display });
const planRecord = (sys_id = PLAN, name = 'auto-upgrade-1') => ({ sys_id: dv(sys_id), name: dv(name), state: dv('partial_install', 'Partial Install'), notes: dv('Two items'), rollback_context: dv('c'.repeat(32), 'BAK0001204'), sys_updated_on: dv('2026-11-20 19:54:10') });
const itemRecord = (n, extra = {}) => ({ sys_id: dv(String(n).padStart(32, 'd')), batch_install_plan: dv(PLAN, 'auto-upgrade-1'), id: dv(`com.example.i${n}`), name: dv(`Item ${n}`), type: dv('plugin', 'Plugin'), version: dv('1.0.0'), state: dv('installed', 'Installed'), reason: dv(''), status_message: dv(''), demo_data: dv('false'), ...extra });
const planItems = [itemRecord(1, { state: dv('failed', 'Failed'), reason: dv('PLUGIN_DEPENDENCY_UNAVAILABLE', 'Plugin Dependency Unavailable'), status_message: dv('com.hidden.core is not available') }), itemRecord(2, { demo_data: dv('true') })];
function planSdk({ plans = [planRecord()], items = planItems, fail } = {}) {
  const calls = [];
  return { calls, listStrict: async (table, params) => {
    calls.push({ table, query: params.get('sysparm_query'), limit: params.get('sysparm_limit'), display: params.get('sysparm_display_value') });
    if (fail?.(table)) throw Object.assign(new Error('Forbidden'), { status: 403 });
    if (table === 'sys_batch_install_item') return items;
    const query = params.get('sysparm_query');
    return query.startsWith('ORDERBY') ? plans : plans.filter(plan => query === `sys_id=${plan.sys_id.value}` || query === `name=${plan.name.value}`);
  } };
}

test('plugins plans lists the newest plans with a lookahead, and shows one plan with its items joined on the raw sys_id', async () => {
  const many = Array.from({ length: 3 }, (_, i) => planRecord(String(i).repeat(32), `plan-${i}`));
  const list = planSdk({ plans: many });
  const listed = await listPlans(list, { limit: 2 });
  assert.deepEqual(list.calls, [{ table: 'sys_batch_install_plan', query: 'ORDERBYDESCsys_updated_on', limit: '3', display: 'all' }]);
  assert.deepEqual([listed.count, listed.pagination.hasMore, listed.records[0].name], [2, true, 'plan-0']);
  assert.match(formatPlans(listed), /^2026-11-20 19:54:10 {2}partial_install {2}plan-0 {2}0{32} {2}Two items\n[\s\S]*More plans exist; raise --limit \(now 2\)\.$/);
  assert.equal(formatPlans(await listPlans(planSdk({ plans: [] }))), 'No batch install plans this profile can read. ACLs can hide rows, so this does not prove there are none.');
  assert.match(formatPlan(await showPlan(planSdk({ items: [] }), PLAN)), /No items this profile can read \(ACLs can hide rows\), 0 failed or invalid/);

  for (const identifier of ['auto-upgrade-1', PLAN]) {
    const sdk = planSdk();
    const data = await showPlan(sdk, identifier);
    assert.deepEqual(sdk.calls.map(call => [call.table, call.query, call.limit]), [['sys_batch_install_plan', identifier === PLAN ? `sys_id=${PLAN}` : 'name=auto-upgrade-1', '2'], ['sys_batch_install_item', `batch_install_plan=${PLAN}^ORDERBYname`, '1001']]);
    assert.deepEqual(data.plan, { sys_id: PLAN, name: 'auto-upgrade-1', state: 'partial_install', notes: 'Two items', rollback_context: 'c'.repeat(32), rollback_context_name: 'BAK0001204', updated: '2026-11-20 19:54:10' });
    assert.deepEqual(data.items.map(item => [item.id, item.state, item.reason, item.demo_data]), [['com.example.i1', 'failed', 'PLUGIN_DEPENDENCY_UNAVAILABLE', false], ['com.example.i2', 'installed', null, true]]);
    assert.deepEqual([data.count, data.complete, data.failed], [2, true, ['com.example.i1']]);
  }
  assert.deepEqual((await showPlan(planSdk({ items: [...planItems, itemRecord(3, { state: dv('invalid', 'Invalid') })] }), PLAN)).failed, ['com.example.i1', 'com.example.i3']);
  assert.match(formatPlan(await showPlan(planSdk(), PLAN)), /auto-upgrade-1 \[a{32}\] partial_install[\s\S]*Rollback context BAK0001204; Two items\n2 item\(s\), 1 failed or invalid\n {2}failed {2}plugin {2}Item 1 \[com\.example\.i1\] 1\.0\.0 {2}PLUGIN_DEPENDENCY_UNAVAILABLE: com\.hidden\.core is not available/);
});

test('plugins plans refuses bad input before reading, and never reports a missing, ambiguous, denied or foreign row as a plan', async () => {
  for (const limit of [0, 201, 1.5]) {
    const sdk = planSdk();
    await assert.rejects(listPlans(sdk, { limit }), error => error.code === 'usage_error');
    assert.equal(sdk.calls.length, 0);
  }
  for (const identifier of ['', 'a^ORsys_id!=x', 'two\nlines', 'x'.repeat(101)]) {
    const sdk = planSdk();
    await assert.rejects(showPlan(sdk, identifier), error => error.code === 'usage_error', JSON.stringify(identifier));
    assert.equal(sdk.calls.length, 0);
  }
  const missing = planSdk();
  await assert.rejects(showPlan(missing, 'nope'), error => error.code === 'not_found' && /Batch install plan not found: nope/.test(error.message));
  assert.equal(missing.calls.length, 1);
  const twice = planSdk({ plans: [planRecord(), planRecord(OTHER)] });
  await assert.rejects(showPlan(twice, 'auto-upgrade-1'), error => error.code === 'usage_error' && error.message.includes(OTHER));
  assert.equal(twice.calls.length, 1);
  const cases = {
    'a plan row without a sys_id': { plans: [{ ...planRecord(), sys_id: dv('') }] },
    'an item of another plan': { items: [itemRecord(1, { batch_install_plan: dv(OTHER) })] },
    'an item joined by display value': { items: [itemRecord(1, { batch_install_plan: dv('auto-upgrade-1') })] },
    'an item without a sys_id': { items: [itemRecord(1, { sys_id: dv('') })] },
  };
  for (const [name, options] of Object.entries(cases)) await assert.rejects(showPlan(planSdk(options), 'auto-upgrade-1'), /Malformed batch install plan response/, name);
  await assert.rejects(listPlans(planSdk({ plans: [{ ...planRecord(), sys_id: dv('') }] })), /Malformed batch install plan response/);
  // A server that ignores the query must not pass another plan off as the one asked for.
  const ignoring = { calls: [], listStrict: async table => { ignoring.calls.push(table); return [planRecord(OTHER, 'auto-upgrade-2')]; } };
  for (const identifier of ['auto-upgrade-1', PLAN]) await assert.rejects(showPlan(ignoring, identifier), /Malformed batch install plan response: asked for/, identifier);
  assert.deepEqual(ignoring.calls, ['sys_batch_install_plan', 'sys_batch_install_plan']);
  // Instance name matching ignores case, so the check does too.
  assert.equal((await showPlan({ listStrict: async table => table === 'sys_batch_install_item' ? planItems : [planRecord()] }, 'AUTO-UPGRADE-1')).plan.sys_id, PLAN);
  for (const table of ['sys_batch_install_plan', 'sys_batch_install_item']) await assert.rejects(showPlan(planSdk({ fail: t => t === table }), PLAN), /Forbidden/, table);
  const huge = await showPlan(planSdk({ items: Array.from({ length: 1001 }, (_, i) => itemRecord(i)) }), PLAN);
  assert.deepEqual([huge.count, huge.complete], [1000, false]);
  assert.match(formatPlan(huge), /INCOMPLETE, only the first 1000 were read/);
});

test('real CLI shows the tree read-only with JSON, --get, human output and strict validation', async () => {
  const calls = [];
  const instance = inventorySdk(graph.map(local));
  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://fixture.invalid');
    calls.push({ method: req.method, pathname: url.pathname });
    res.setHeader('Content-Type', 'application/json');
    if (url.pathname === '/api/now/stats/v_plugin') return instance.request().then(body => res.end(JSON.stringify(body)));
    if (url.pathname.startsWith('/api/now/table/sys_batch_install_')) return planSdk().listStrict(url.pathname.split('/').pop(), url.searchParams).then(rows => res.end(JSON.stringify({ result: rows })));
    if (url.pathname !== '/api/now/table/v_plugin') return res.end(JSON.stringify({ result: [] }));
    instance.listStrict('v_plugin', url.searchParams).then(rows => res.end(JSON.stringify({ result: rows })));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'jsn-plugins-')));
  fs.mkdirSync(path.join(dir, 'servicenow'));
  fs.writeFileSync(path.join(dir, 'servicenow/config.json'), JSON.stringify({ default_profile: 'fixture', profiles: { fixture: { instance_url: `http://127.0.0.1:${server.address().port}`, auth_method: 'basic', read_only: true }, writable: { instance_url: `http://127.0.0.1:${server.address().port}`, auth_method: 'basic' } } }));
  const env = loopbackFixtureEnv({ HOME: dir, XDG_CONFIG_HOME: dir, XDG_CACHE_HOME: dir, JSN_DATA_HOME: path.join(dir, 'data'), SN_USERNAME: 'fixture', SN_PASSWORD: 'fixture-secret', JSN_NO_VERSION_CHECK: '1', JSN_NO_SKILL_CHECK: '1', JSN_NO_HEADER: '1', JSN_NO_PROMPTS: '1' });
  const cli = fileURLToPath(new URL('../bin/jsn.js', import.meta.url));
  const run = args => promisify(execFile)(process.execPath, [...loopbackCredentialArgs, cli, ...args], { env, cwd: dir, timeout: 20000 });
  try {
    const shown = JSON.parse((await run(['plugins', 'show', 'com.example.root', '--json'])).stdout);
    assert.equal(shown.ok, true);
    assert.deepEqual(shown.data.unlisted, ['com.hidden.core']);
    assert.deepEqual(JSON.parse((await run(['plugins', 'show', 'com.example.root', '--get', 'data.inactive'])).stdout), ['com.example.b']);
    const human = await run(['plugins', 'show', 'com.example.root', '--format', 'styled']);
    assert.match(human.stdout, /Name of com\.example\.root \[com\.example\.root\] 1\.0\.0, active[\s\S]*└─ com\.hidden\.core {2}not listed in v_plugin/);
    const narrowed = JSON.parse((await run(['plugins', 'compare', 'com.example.root', '--source', 'fixture', '--target', 'fixture', '--json'])).stdout);
    assert.deepEqual([narrowed.data.tree.plugin, narrowed.data.records.length, narrowed.data.counts.matching], ['com.example.root', 4, 4]);
    const before = calls.length;
    for (const args of [['show', 'bad^id'], ['show'], ['show', 'com.example.root', '--typo'], ['compare', 'com.example.a', 'com.example.b', '--source', 'fixture', '--target', 'fixture']]) await assert.rejects(run(['plugins', ...args, '--json']), undefined, JSON.stringify(args));
    // jsn compare and jsn store compare take no id, so a stray one is refused rather than ignored.
    for (const args of [['compare'], ['store', 'compare']]) await assert.rejects(run([...args, 'com.example.a', '--source', 'fixture', '--target', 'fixture', '--json']), error => error.code === 2, JSON.stringify(args));
    assert.equal(calls.length, before);
    await assert.rejects(run(['plugins', 'show', 'com.example.absent', '--json']), error => error.code === 1 && JSON.parse(error.stdout).code === 'not_found' && /^Plugin not found: com\.example\.absent$/.test(JSON.parse(error.stdout).error) && /does not show it is absent or inactive/.test(JSON.parse(error.stdout).hint));
    const installBefore = calls.length;
    await assert.rejects(run(['plugins', 'install', 'com.example.root', '--json']), error => error.code !== 0 && /read.only/i.test(error.stderr + error.stdout));
    assert.equal(calls.length, installBefore);
    const preview = JSON.parse((await run(['plugins', 'install', 'com.example.root', '--profile', 'writable', '--json'])).stdout);
    assert.deepEqual([preview.ok, preview.data.sent, preview.data.refusals], [true, false, [{ id: 'com.example.root', reason: 'already active' }, { id: 'com.example.b', reason: 'it is required, inactive and its install is blocked' }]]);
    await assert.rejects(run(['plugins', 'install', 'com.example.root', 'com.example.a', '--yes', '--profile', 'writable', '--json']), error => /one plugin at a time/.test(error.stderr + error.stdout));
    await assert.rejects(run(['plugins', 'rollback', 'com.example.root', '--json']), error => error.code !== 0 && /read.only/i.test(error.stderr + error.stdout));
    await assert.rejects(run(['plugins', 'rollback', 'com.example.root', '--yes', '--profile', 'writable', '--json']), error => error.code === 2 && /^Not rolled back: com\.example\.root: no plugin rollback context records [^\n]*Nothing was sent\.$/.test(JSON.parse(error.stdout).error));
    assert.ok(!calls.some(call => call.pathname.startsWith('/api/sn_cicd/')));
    assert.equal(JSON.parse((await run(['plugins', 'plans', '--json'])).stdout).data.count, 1);
    assert.match((await run(['plugins', 'plans', '--csv'])).stdout, /^sys_id,name,state,[^\n]*\na{32},auto-upgrade-1,partial_install,/);
    assert.deepEqual(JSON.parse((await run(['plugins', 'plans', 'auto-upgrade-1', '--get', 'data.failed'])).stdout), ['com.example.i1']);
    assert.match((await run(['plugins', 'plans', PLAN, '--format', 'styled'])).stdout, /2 item\(s\), 1 failed or invalid/);
    const reads = calls.filter(call => call.pathname.startsWith('/api/now/table/'));
    assert.ok(reads.length && reads.every(call => call.method === 'GET' && ['v_plugin', 'sys_batch_install_plan', 'sys_batch_install_item', 'sys_rollback_context'].includes(call.pathname.split('/').pop())));
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
