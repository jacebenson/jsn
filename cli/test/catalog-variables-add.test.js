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
import { addCatalogVariable, formatCatalogVariableAdd } from '../src/catalog-variables.js';
import { catalogCmd } from '../src/commands/catalog.js';
import { isMutationCommand } from '../src/mutations.js';
import { operationOf } from '../src/capabilities.js';
import { captureCommands, findCommand, wrapHandler } from './support/command-test-helpers.js';
import { makeApp } from './support/app-test-helpers.js';
import { loopbackCredentialArgs, loopbackFixtureEnv } from './support/loopback-credential-fixture.mjs';

const id = n => n.toString(16).padStart(32, '0');
const field = (value, display = value) => ({ value, display_value: display });
const variable = (n, parent, name, type, order) => ({
  sys_id: field(id(n)), name: field(name), question_text: field(name), type: field(String(type)), order: field(String(order)), mandatory: field('false'), active: field('true'),
  reference: field(''), use_reference_qualifier: field('simple'), reference_qual: field(''), reference_qual_condition: field(''), dynamic_ref_qual: field(''), list_table: field(''),
  lookup_table: field(''), choice_table: field(''), choice_field: field(''), cat_item: field(''), variable_set: field(''), ...parent,
});
const own = { cat_item: field(id(1), 'Laptop request') };
const inSet = n => ({ variable_set: field(id(n), 'Set label') });
const link = (n, set, title, internal, order) => ({ sys_id: field(id(n)), sc_cat_item: field(id(1)), variable_set: field(id(set)), 'variable_set.title': field(title), 'variable_set.internal_name': field(internal), 'variable_set.type': field('one_to_many'), order: field(String(order)) });
const seed = () => ({
  sc_cat_item: [{ sys_id: field(id(1)), name: field('Laptop request') }],
  item_option_new: [variable(10, own, 'model', 6, 100), variable(11, own, 'Owner', 8, 250), variable(40, inSet(30), 'device', 6, 100), variable(41, inSet(30), 'colour', 6, 700), variable(42, inSet(31), 'extra', 6, 100)],
  io_set_item: [link(20, 30, 'Devices', 'devices', 300), link(21, 31, 'Extras', 'extras', 400), link(22, 32, 'Extras', 'extras_old', 500)],
  sys_db_object: [{ sys_id: field(id(60)), name: field('cmn_location') }],
  question_choice: [],
});

// Table API double: reads filter the seeded rows; creates store a row, so read-back sees what was written.
function fixtureSdk({ tables = seed(), onCreate } = {}) {
  const calls = [], writes = [];
  let next = 0x900;
  const listStrict = async (table, params) => {
    calls.push({ table, params });
    let rows = tables[table] ?? [];
    for (const clause of (params.get('sysparm_query') || '').split('^')) {
      const [, name, op, val] = clause.match(/^(\w+?)(=|IN|STARTSWITH|ENDSWITH)(.*)$/) || [];
      const match = { '=': v => v === val, IN: v => val.split(',').includes(v), STARTSWITH: v => v?.startsWith(val), ENDSWITH: v => v?.endsWith(val) }[op];
      if (name) rows = rows.filter(row => match(row[name]?.value));
    }
    return rows.slice(0, Number(params.get('sysparm_limit')));
  };
  const create = async (table, body) => {
    writes.push({ table, body });
    const custom = onCreate?.(table, body, writes.length);
    if (custom !== undefined) return custom;
    const row = Object.fromEntries(Object.entries(body).map(([k, v]) => [k, field(String(v))]));
    row.sys_id = field(id(next++));
    (tables[table] ||= []).push(table === 'item_option_new' ? { ...variable(0, {}, '', 0, 0), ...row } : row);
    return { sys_id: row.sys_id.value };
  };
  return { calls, writes, tables, listStrict, list: listStrict, create };
}
const spec = extra => ({ item: 'Laptop request', name: 'size', type: 'select_box', label: 'Size', choice: ['s=Small', 'l=Large'], ...extra });

test('without --yes it previews the planned variable and choices, writes nothing, and names the rerun', async () => {
  const sdk = fixtureSdk();
  const data = await addCatalogVariable(sdk, spec({ mandatory: true }));
  assert.deepEqual(sdk.writes, []);
  assert.equal(data.dry_run, true);
  assert.deepEqual(data.item, { table: 'sc_cat_item', sys_id: id(1), name: 'Laptop request' });
  assert.deepEqual(data.target, { table: 'sc_cat_item', sys_id: id(1), name: 'Laptop request' });
  assert.deepEqual(data.variable, { cat_item: id(1), name: 'size', question_text: 'Size', type: '5', order: '350', mandatory: 'true', active: 'true' });
  assert.deepEqual(data.choices, [{ value: 's', text: 'Small', order: '100', inactive: 'false' }, { value: 'l', text: 'Large', order: '200', inactive: 'false' }]);
  assert.match(formatCatalogVariableAdd(data), /^Would add size \(select_box, mandatory\) to Laptop request at order 350\n {2}choices: s \(Small\), l \(Large\)$/);
  assert.equal(isMutationCommand({ _: ['catalogitems', 'variables', 'add'] }), true);
  assert.equal(operationOf({ _: ['catalogitems', 'variables', 'add'] }), 'create');
  assert.equal(isMutationCommand({ _: ['catalogitems', 'variables'] }), false);
});

test('with --yes it writes the variable, then its choices in order, and reads both back', async () => {
  const sdk = fixtureSdk();
  const data = await addCatalogVariable(sdk, spec({ yes: true, order: 150 }));
  assert.deepEqual(sdk.writes.map(w => [w.table, w.body.value ?? w.body.name]), [['item_option_new', 'size'], ['question_choice', 's'], ['question_choice', 'l']]);
  assert.equal(sdk.writes[1].body.question, id(0x900));
  assert.deepEqual([data.dry_run, data.verified, data.failed, data.mismatches], [false, true, [], []]);
  assert.deepEqual([data.variable.sys_id, data.variable.name, data.variable.order, data.variable.choices.map(c => c.value)], [id(0x900), 'size', 150, ['s', 'l']]);
  const readBack = sdk.calls.slice(-2).map(call => [call.table, call.params.get('sysparm_query')]);
  assert.deepEqual(readBack, [['item_option_new', `sys_id=${id(0x900)}`], ['question_choice', `question=${id(0x900)}^ORDERBYorder`]]);
  assert.match(formatCatalogVariableAdd(data), new RegExp(`^Added size \\(select_box\\) to Laptop request at order 150: item_option_new ${id(0x900)}\\n {2}choices: s \\(Small\\), l \\(Large\\)$`));
});

test('a set is named by title, internal name or sys_id; the variable goes in the set, after its last', async () => {
  for (const set of ['Devices', 'devices', id(30)]) {
    const sdk = fixtureSdk();
    const data = await addCatalogVariable(sdk, { item: id(1), name: 'cost_center', type: 'string', label: 'Cost centre', set, yes: true });
    assert.deepEqual(sdk.writes.map(w => w.body), [{ variable_set: id(30), name: 'cost_center', question_text: 'Cost centre', type: '6', order: '800', mandatory: 'false', active: 'true' }]);
    assert.deepEqual([data.target, data.verified], [{ table: 'item_option_new_set', sys_id: id(30), name: 'Devices' }, true]);
  }
  const sdk = fixtureSdk();
  const ref = await addCatalogVariable(sdk, { item: id(1), name: 'site', type: 'reference', label: 'Site', reference: 'cmn_location', yes: true });
  assert.deepEqual(sdk.writes[0].body, { cat_item: id(1), name: 'site', question_text: 'Site', type: '8', order: '350', mandatory: 'false', active: 'true', reference: 'cmn_location' });
  assert.deepEqual(sdk.calls.find(call => call.table === 'sys_db_object').params.get('sysparm_query'), 'name=cmn_location');
  assert.equal(ref.variable.reference, 'cmn_location');
  const list = fixtureSdk();
  await addCatalogVariable(list, { item: id(1), name: 'sites', type: 'list_collector', label: 'Sites', reference: 'cmn_location', yes: true });
  assert.equal(list.writes[0].body.list_table, 'cmn_location');
  const empty = fixtureSdk({ tables: { ...seed(), item_option_new: [], io_set_item: [] } });
  await addCatalogVariable(empty, { item: id(1), name: 'first', type: '6', label: 'First', yes: true });
  assert.equal(empty.writes[0].body.order, '100');
});

test('boolean adds a check box, and yes_no still adds the Yes/No select box', async () => {
  for (const [type, code] of [['boolean', '7'], ['check_box', '7'], ['yes_no', '1'], ['yesno', '1']]) {
    const sdk = fixtureSdk();
    const data = await addCatalogVariable(sdk, { item: id(1), name: 'parking', type, label: 'Parking', yes: true });
    assert.equal(sdk.writes[0].body.type, code, type);
    assert.equal(data.variable.friendly_type, code === '7' ? 'check_box' : 'yes_no', type);
  }
});

test('catalogitems create --variable makes a boolean a check box and keeps yes_no a Yes/No select box', async () => {
  const create = findCommand(catalogCmd(wrapHandler), 'create');
  const sdk = fixtureSdk();
  const app = makeApp({ sdk });
  await create.handler({ app, name: 'Parking permit', variable: ['parking:boolean:Parking', 'agree:yes_no:I agree'], _: ['catalogitems', 'create'] }, app);
  assert.deepEqual(sdk.writes.filter(w => w.table === 'item_option_new').map(w => [w.body.name, w.body.type]), [['parking', 7], ['agree', 1]]);
});

test('every refusal comes before the first write, and a bad spec makes no request at all', async () => {
  const local = [
    [{ name: '9lives' }, /--name/], [{ name: 'has space' }, /--name/], [{ name: '' }, /--name/],
    [{ label: '  ' }, /--label/], [{ type: 'bogus' }, /Unknown --type bogus/], [{ type: 'lookup_select_box', choice: [] }, /lookup table/], [{ type: '18', choice: [] }, /lookup table/], [{ type: 'container_start' }, /layout/], [{ type: '11' }, /layout/],
    [{ type: 'string' }, /--choice applies only/], [{ choice: ['nolabel'] }, /value=label/], [{ choice: ['=Empty'] }, /value=label/], [{ choice: ['s=Small', 's=Again'] }, /twice/],
    [{ type: 'reference', choice: [] }, /--reference <table> is required/], [{ type: 'string', choice: [], reference: 'sys_user' }, /--reference applies only/],
    [{ type: 'reference', choice: [], reference: 'bad table' }, /--reference/], [{ order: -1 }, /--order/], [{ order: 1.5 }, /--order/], [{ order: Number.NaN }, /--order/],
    [{ item: 'a^ORname=b' }, /./],
  ];
  for (const [extra, message] of local) {
    const sdk = fixtureSdk();
    await assert.rejects(addCatalogVariable(sdk, spec({ yes: true, ...extra })), message, JSON.stringify(extra));
    assert.deepEqual([sdk.calls.length, sdk.writes.length], [0, 0], JSON.stringify(extra));
  }
  const remote = [
    [{ name: 'model' }, /already has a variable named model/], [{ name: 'OWNER' }, /already has a variable named Owner/], [{ name: 'colour' }, /already has a variable named colour in set Devices/],
    [{ set: 'Nope' }, /not attached.*Devices \(devices\), Extras \(extras\), Extras \(extras_old\)/], [{ set: 'Extras' }, /More than one variable set/],
    [{ type: 'reference', choice: [], reference: 'no_such_table' }, /No table named no_such_table/], [{ item: 'No such item' }, e => e.code === 'not_found'],
  ];
  for (const [extra, message] of remote) {
    const sdk = fixtureSdk();
    await assert.rejects(addCatalogVariable(sdk, spec({ yes: true, ...extra })), message, JSON.stringify(extra));
    assert.equal(sdk.writes.length, 0, JSON.stringify(extra));
  }
  const many = seed();
  many.item_option_new = Array.from({ length: 501 }, (_, i) => variable(0x1000 + i, own, `v${i}`, 6, i));
  const capped = fixtureSdk({ tables: many });
  await assert.rejects(addCatalogVariable(capped, spec({ yes: true })), /more variables than one read returns/);
  assert.equal(capped.writes.length, 0);
});

test('a write that cannot be confirmed, a failed choice or a read-back mismatch is never success', async () => {
  const noId = fixtureSdk({ onCreate: () => ({}) });
  const lost = await addCatalogVariable(noId, spec({ yes: true }));
  assert.deepEqual([noId.writes.length, lost.verified, lost.variable], [1, false, null]);
  assert.match(lost.failed[0].error, /no sys_id/);
  assert.match(formatCatalogVariableAdd(lost), new RegExp(`^Add incomplete:[^]*may have landed[^]*jsn catalogitems variables ${id(1)}$`));
  const choiceFails = fixtureSdk({ onCreate: (table, body) => { if (table === 'question_choice' && body.value === 'l') throw new Error('Synthetic insert denied'); } });
  const partial = await addCatalogVariable(choiceFails, spec({ yes: true }));
  assert.deepEqual([partial.verified, partial.failed], [false, [{ choice: 'l', error: 'Synthetic insert denied' }]]);
  assert.deepEqual(partial.variable.choices.map(c => c.value), ['s']);
  // A choice whose create came back empty is judged by the read-back, so one that landed is confirmed.
  const quiet = fixtureSdk();
  const store = quiet.create;
  quiet.create = async (table, body) => { const row = await store(table, body); return table === 'question_choice' && body.value === 'l' ? null : row; };
  const landed = await addCatalogVariable(quiet, spec({ yes: true }));
  assert.deepEqual([landed.verified, landed.failed, landed.mismatches], [true, [], []]);
  const drift = fixtureSdk();
  const create = drift.create;
  drift.create = async (table, body) => create(table, table === 'item_option_new' ? { ...body, mandatory: 'false' } : body);
  const changed = await addCatalogVariable(drift, spec({ yes: true, mandatory: true }));
  assert.deepEqual([changed.verified, changed.mismatches], [false, ['mandatory: wrote true, read false']]);
  const order = fixtureSdk();
  const createChoice = order.create;
  order.create = async (table, body) => createChoice(table, table === 'question_choice' && body.value === 'l' ? { ...body, inactive: 'true' } : body);
  const deactivated = await addCatalogVariable(order, spec({ yes: true }));
  assert.deepEqual([deactivated.verified, deactivated.mismatches], [false, ['choice l: wrote Large, order 200, inactive false; read Large, order 200, inactive true']]);
  const denied = fixtureSdk();
  const before = denied.listStrict;
  denied.listStrict = denied.list = async (table, params) => {
    if (denied.writes.length && table === 'question_choice') throw Object.assign(new Error('Synthetic read denied'), { status: 403 });
    return before(table, params);
  };
  const orphan = await addCatalogVariable(denied, spec({ yes: true }));
  assert.deepEqual([orphan.verified, orphan.sys_id, orphan.mismatches], [false, id(0x900), ['read-back failed: Synthetic read denied']]);
  assert.match(formatCatalogVariableAdd(orphan), new RegExp(`written as item_option_new ${id(0x900)}; check with: jsn catalogitems variables ${id(1)}$`));
  const gone = fixtureSdk();
  const read = gone.listStrict;
  gone.listStrict = gone.list = async (table, params) => (params.get('sysparm_query').startsWith('sys_id=') && table === 'item_option_new' ? [] : read(table, params));
  const unseen = await addCatalogVariable(gone, spec({ yes: true }));
  assert.deepEqual([unseen.verified, unseen.mismatches], [false, ['the variable did not read back']]);
});

test('the handler sets a nonzero exit for an unconfirmed add and builds the rerun from the resolved spec', async () => {
  const variables = findCommand(catalogCmd(wrapHandler), 'variables');
  const add = findCommand(captureCommands(variables), 'add');
  assert.ok(add, 'variables add is nested under variables');
  const preview = makeApp({ sdk: fixtureSdk() });
  await add.handler({ app: preview, item: 'Laptop request', name: 'size', type: 'select_box', label: 'Size', choice: ['s=Small'], mandatory: true, yes: false, expectScope: 'global', expectUpdateSet: 'Catalog work', _: ['catalogitems', 'variables', 'add'] }, preview);
  assert.equal(preview.lastOk.data.rerun, "jsn catalogitems variables add 'Laptop request' --name size --type select_box --label Size --mandatory --choice s=Small --order 350 --expect-scope global --expect-update-set 'Catalog work' --yes");
  assert.match(preview.lastOk.opts.summary, /^Preview: add size to Laptop request; nothing written/);
  const failing = makeApp({ sdk: fixtureSdk({ onCreate: () => ({}) }) });
  const before = process.exitCode;
  try {
    await add.handler({ app: failing, item: 'Laptop request', name: 'size', type: 'string', label: 'Size', yes: true, _: ['catalogitems', 'variables', 'add'] }, failing);
    assert.equal(process.exitCode, 1);
    assert.match(failing.lastOk.opts.summary, /^Add incomplete/);
  } finally { process.exitCode = before; }
});

test('real CLI refuses add on a read-only profile with no request, and still reads variables', async () => {
  const calls = [];
  const sdk = fixtureSdk();
  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://fixture.invalid');
    calls.push({ method: req.method, pathname: url.pathname });
    res.setHeader('Content-Type', 'application/json');
    if (!url.pathname.startsWith('/api/now/table/')) { res.statusCode = 404; return res.end(JSON.stringify({ error: { message: 'Requested URI does not represent any resource' } })); }
    Promise.resolve(sdk.listStrict(url.pathname.split('/').pop(), url.searchParams)).then(rows => res.end(JSON.stringify({ result: rows })));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsn-catalog-variables-add-'));
  fs.mkdirSync(path.join(dir, 'servicenow'));
  fs.writeFileSync(path.join(dir, 'servicenow/config.json'), JSON.stringify({ default_profile: 'fixture', profiles: { fixture: { instance_url: `http://127.0.0.1:${server.address().port}`, auth_method: 'basic', read_only: true } } }));
  const env = loopbackFixtureEnv({ HOME: dir, XDG_CONFIG_HOME: dir, XDG_CACHE_HOME: dir, JSN_DATA_HOME: path.join(dir, 'data'), SN_USERNAME: 'fixture', SN_PASSWORD: 'fixture-secret', JSN_NO_VERSION_CHECK: '1', JSN_NO_SKILL_CHECK: '1', JSN_NO_HEADER: '1', JSN_NO_PROMPTS: '1' });
  const cli = fileURLToPath(new URL('../bin/jsn.js', import.meta.url));
  const execute = promisify(execFile);
  const run = args => execute(process.execPath, [...loopbackCredentialArgs, cli, ...args], { env, cwd: dir, timeout: 20000 });
  try {
    for (const yes of [[], ['--yes']]) {
      const refused = await run(['catalogitems', 'variables', 'add', 'Laptop request', '--name', 'size', '--type', 'string', '--label', 'Size', ...yes, '--json']).catch(error => error);
      assert.equal(refused.code, 1, JSON.stringify(yes));
      assert.match(refused.stdout + refused.stderr, /read-only/i);
    }
    assert.deepEqual(calls.filter(call => call.pathname.startsWith('/api/now/table/')), []);
    assert.deepEqual(sdk.writes, []);
    const help = await run(['catalogitems', 'variables', 'add', '--help']);
    for (const option of ['--name', '--type', '--label', '--mandatory', '--choice', '--reference', '--order', '--set', '--yes']) assert.match(help.stdout, new RegExp(option));
    const envelope = JSON.parse((await run(['catalogitems', 'variables', 'Laptop request', '--json'])).stdout);
    assert.deepEqual(envelope.data.variables.records.map(v => v.name), ['model', 'Owner']);
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
