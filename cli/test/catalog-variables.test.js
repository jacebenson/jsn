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
import { readCatalogVariables, formatCatalogVariables } from '../src/catalog-variables.js';
import { isMutationCommand } from '../src/mutations.js';
import { loopbackCredentialArgs, loopbackFixtureEnv } from './support/loopback-credential-fixture.mjs';

const id = n => n.toString(16).padStart(32, '0');
const field = (value, display = value) => ({ value, display_value: display });
const variable = (n, parent, name, type, order, extra = {}) => ({
  sys_id: field(id(n)), name: field(name), question_text: field(`${name} question`), type: field(String(type), 'Type label: not a join key'), order: field(String(order)),
  mandatory: field('false'), active: field('true'), reference: field(''), use_reference_qualifier: field('simple'), reference_qual: field(''), reference_qual_condition: field(''),
  dynamic_ref_qual: field(''), list_table: field(''), lookup_table: field(''), choice_table: field(''), choice_field: field(''), cat_item: field(''), variable_set: field(''), ...parent, ...extra,
});
const own = { cat_item: field(id(1), 'Laptop request') };
const inSet = n => ({ variable_set: field(id(n), 'Set label: not a join key') });
const choice = (n, question, value, text, order, inactive = 'false') => ({ sys_id: field(id(n)), question: field(id(question), 'Question label'), value: field(value), text: field(text), order: field(String(order)), inactive: field(inactive) });
const tables = {
  sc_cat_item: [{ sys_id: field(id(1)), name: field('Laptop request') }, { sys_id: field(id(2)), name: field('Twin') }, { sys_id: field(id(3)), name: field('Twin') }, { sys_id: field(id(4)), name: field('Empty item') }],
  item_option_new: [
    variable(10, own, 'model', 5, 100, { mandatory: field('true') }),
    variable(11, own, 'owner', 8, 200, { reference: field('sys_user', 'User'), reference_qual_condition: field('active=true') }),
    variable(12, own, 'notes', 2, 300, { active: field('false'), reference_qual_condition: field('ignored=because_not_a_reference') }),
    variable(13, own, 'watchers', 21, 400, { list_table: field('sys_user'), reference_qual: field('active=true^vip=true') }),
    variable(14, own, 'template', 18, 500, { lookup_table: field('sys_template'), use_reference_qualifier: field('advanced'), reference_qual: field('javascript:pick()') }),
    variable(40, inSet(30), 'cost_center', 6, 100),
    variable(41, inSet(31), 'device', 3, 100),
    variable(42, inSet(31), 'location', 8, 200, { reference: field('cmn_location'), use_reference_qualifier: field('advanced'), reference_qual: field('javascript:new LocFilter().get()') }),
    variable(44, inSet(31), 'quantity', 5, 300, { choice_table: field('sc_cart_item', 'Cart Item'), choice_field: field('quantity') }),
  ],
  io_set_item: [
    { sys_id: field(id(20)), sc_cat_item: field(id(1), 'Laptop request'), variable_set: field(id(30), 'standard_questions'), 'variable_set.title': field('Standard questions'), 'variable_set.internal_name': field('standard_questions'), 'variable_set.type': field('one_to_one', 'Single Row'), order: field('400') },
    { sys_id: field(id(21)), sc_cat_item: field(id(1), 'Laptop request'), variable_set: field(id(31), 'devices'), 'variable_set.title': field('Devices'), 'variable_set.internal_name': field('devices'), 'variable_set.type': field('one_to_many', 'Multi Row'), order: field('500') },
  ],
  question_choice: [
    choice(50, 10, 'mac', 'MacBook', 100), choice(51, 10, 'pc', 'ThinkPad', 200),
    choice(52, 41, 'phone', 'Phone', 100), choice(53, 41, 'tablet', 'Tablet', 200, 'true'),
  ],
};
function fixtureSdk(overrides = {}) {
  const calls = [];
  const listStrict = async (table, params) => {
    calls.push({ table, params });
    let rows = overrides[table] ?? tables[table] ?? [];
    for (const clause of (params.get('sysparm_query') || '').split('^')) {
      const [, name, op, val] = clause.match(/^(\w+?)(=|IN|STARTSWITH|ENDSWITH)(.*)$/) || [];
      const match = { '=': v => v === val, IN: v => val.split(',').includes(v), STARTSWITH: v => v?.startsWith(val), ENDSWITH: v => v?.endsWith(val) }[op];
      if (name) rows = rows.filter(row => match(row[name]?.value));
    }
    return rows.slice(0, Number(params.get('sysparm_limit')));
  };
  return { calls, listStrict, list: listStrict };
}
const queries = sdk => sdk.calls.map(call => [call.table, call.params.get('sysparm_query'), call.params.get('sysparm_limit')]);
// The table answers with these rows whatever the query, as a misbehaving instance would.
function answering(table, rows) {
  const sdk = fixtureSdk();
  const base = sdk.listStrict;
  sdk.listStrict = sdk.list = async (name, params) => name === table ? (sdk.calls.push({ table: name, params }), rows) : base(name, params);
  return sdk;
}

test('lists the item\'s own variables and each attached set\'s, with choices, joined on raw sys_ids', async () => {
  const sdk = fixtureSdk();
  const data = await readCatalogVariables(sdk, 'Laptop request');
  assert.deepEqual(queries(sdk), [
    ['sc_cat_item', 'name=Laptop request', '2'],
    ['item_option_new', `cat_item=${id(1)}^ORDERBYorder`, '501'],
    ['io_set_item', `sc_cat_item=${id(1)}^variable_setISNOTEMPTY^ORDERBYorder`, '51'],
    ['item_option_new', `variable_setIN${id(30)},${id(31)}^ORDERBYorder`, '1001'],
    ['question_choice', `questionIN${id(10)},${id(41)},${id(44)}^ORDERBYorder`, '1001'],
  ]);
  assert.ok(sdk.calls.slice(1).every(call => call.params.get('sysparm_display_value') === 'all'));
  assert.equal(sdk.calls[1].params.get('sysparm_fields'), 'sys_id,name,question_text,type,order,mandatory,active,reference,use_reference_qualifier,reference_qual,reference_qual_condition,dynamic_ref_qual,list_table,lookup_table,choice_table,choice_field,cat_item,variable_set');
  assert.equal(sdk.calls[2].params.get('sysparm_fields'), 'sys_id,sc_cat_item,variable_set,variable_set.title,variable_set.internal_name,variable_set.type,order');
  assert.equal(sdk.calls[4].params.get('sysparm_fields'), 'sys_id,question,value,text,order,inactive');
  assert.deepEqual(data.item, { table: 'sc_cat_item', sys_id: id(1), name: 'Laptop request' });
  assert.equal(data.count, 9);
  assert.deepEqual([data.variables.count, data.variables.has_more], [5, false]);
  assert.deepEqual(data.variables.records[0], { sys_id: id(10), name: 'model', question: 'model question', type: 5, friendly_type: 'select_box', order: 100, mandatory: true, active: true,
    choices: [{ value: 'mac', label: 'MacBook', order: 100, inactive: false }, { value: 'pc', label: 'ThinkPad', order: 200, inactive: false }] });
  assert.deepEqual(data.variables.records[1], { sys_id: id(11), name: 'owner', question: 'owner question', type: 8, friendly_type: 'reference', order: 200, mandatory: false, active: true,
    reference: 'sys_user', reference_qualifier: 'active=true', reference_qualifier_type: 'simple' });
  assert.deepEqual(data.variables.records[2], { sys_id: id(12), name: 'notes', question: 'notes question', type: 2, friendly_type: 'multi_line_text', order: 300, mandatory: false, active: false });
  assert.deepEqual(data.variables.records.slice(3).map(v => [v.name, v.friendly_type, v.list_table ?? v.lookup_table, v.reference_qualifier, v.reference_qualifier_type]), [
    ['watchers', 'list_collector', 'sys_user', 'active=true^vip=true', undefined], ['template', 'lookup_select_box', 'sys_template', 'javascript:pick()', undefined]]);
  assert.deepEqual(data.variable_sets.records.map(set => [set.sys_id, set.title, set.internal_name, set.type, set.multi_row, set.order, set.variables.map(v => v.name)]), [
    [id(30), 'Standard questions', 'standard_questions', 'one_to_one', false, 400, ['cost_center']],
    [id(31), 'Devices', 'devices', 'one_to_many', true, 500, ['device', 'location', 'quantity']],
  ]);
  assert.deepEqual(data.variable_sets.records[1].variables[0].choices.map(c => [c.value, c.inactive]), [['phone', false], ['tablet', true]]);
  assert.deepEqual(['choices', 'choice_table', 'choice_field'].map(key => data.variable_sets.records[1].variables[2][key]), [[], 'sc_cart_item', 'quantity']);
  assert.deepEqual([data.variable_sets.records[1].variables[1].reference_qualifier, data.variable_sets.records[1].variables[1].reference_qualifier_type], ['javascript:new LocFilter().get()', 'advanced']);
  assert.deepEqual([data.variable_sets.has_more, data.set_variables, data.choices], [false, { table: 'item_option_new', count: 4, has_more: false }, { table: 'question_choice', count: 4, has_more: false }]);
  const human = formatCatalogVariables(data);
  assert.match(human, /^Laptop request\nsc_cat_item 0+1\n\nVariables \(5\):\n {4}100 {2}model {2}select_box, mandatory {2}model question\n {11}choices: mac \(MacBook\), pc \(ThinkPad\)\n {4}200 {2}owner {2}reference {2}owner question\n {11}reference: sys_user where active=true\n {4}300 {2}notes {2}multi_line_text, inactive {2}notes question\n {4}400 {2}watchers {2}list_collector {2}watchers question\n {11}reference: sys_user where active=true\^vip=true\n {4}500 {2}template {2}lookup_select_box {2}template question\n {11}reference: sys_template where javascript:pick\(\)\n\n/);
  assert.match(human, /\n\nVariable set Standard questions \(standard_questions, single-row, order 400\):\n {4}100 {2}cost_center {2}single_line_text {2}cost_center question\n\nVariable set Devices \(devices, multi-row, order 500\):\n {4}100 {2}device {2}multiple_choice {2}device question\n {11}choices: phone \(Phone\), tablet \(Tablet, inactive\)\n {4}200 {2}location {2}reference {2}location question\n {11}reference: cmn_location where javascript:new LocFilter\(\)\.get\(\) \(advanced\)\n {4}300 {2}quantity {2}select_box {2}quantity question\n {11}choices from: sc_cart_item\.quantity$/);
});

test('an item with no variables, sets or choice questions reads only what it needs and says so', async () => {
  const sdk = fixtureSdk();
  const data = await readCatalogVariables(sdk, id(4));
  assert.deepEqual(queries(sdk).map(q => q.slice(0, 2)), [['sc_cat_item', `sys_id=${id(4)}`], ['item_option_new', `cat_item=${id(4)}^ORDERBYorder`], ['io_set_item', `sc_cat_item=${id(4)}^variable_setISNOTEMPTY^ORDERBYorder`]]);
  assert.equal(data.count, 0);
  assert.match(formatCatalogVariables(data), /^Empty item\nsc_cat_item 0+4\n\nNo variables were readable: the item has none, or ACLs hide them\.$/);
  await assert.rejects(readCatalogVariables(fixtureSdk(), 'Twin'), /Multiple Catalog item/);
  await assert.rejects(readCatalogVariables(fixtureSdk(), 'No such item'), e => e.code === 'not_found');
});

test('long reads say more exist', async () => {
  const many = Array.from({ length: 505 }, (_, i) => variable(1000 + i, own, `v${i}`, 6, i));
  const capped = await readCatalogVariables(fixtureSdk({ item_option_new: many, io_set_item: [] }), id(1));
  assert.deepEqual([capped.variables.count, capped.variables.has_more], [500, true]);
  assert.match(formatCatalogVariables(capped), /More variables exist on the item than the 500 read\./);
  const sets = Array.from({ length: 55 }, (_, i) => ({ ...tables.io_set_item[0], sys_id: field(id(3000 + i)), variable_set: field(id(4000 + i)) }));
  const setVars = Array.from({ length: 1005 }, (_, i) => variable(5000 + i, inSet(4000), `s${i}`, 6, i));
  const wide = await readCatalogVariables(fixtureSdk({ io_set_item: sets, item_option_new: [...tables.item_option_new.slice(0, 3), ...setVars] }), id(1));
  assert.deepEqual([wide.variable_sets.count, wide.variable_sets.has_more, wide.set_variables.count, wide.set_variables.has_more], [50, true, 1000, true]);
  const choices = Array.from({ length: 1005 }, (_, i) => choice(7000 + i, 10, `c${i}`, `C${i}`, i));
  const full = await readCatalogVariables(fixtureSdk({ question_choice: choices }), id(1));
  assert.deepEqual([full.choices.count, full.choices.has_more], [1000, true]);
  const human = formatCatalogVariables({ ...wide, choices: full.choices });
  assert.match(human, /More variable sets are attached than the 50 read\./);
  assert.match(human, /More set variables exist than the 1000 read; any set may show fewer\./);
  assert.match(human, /More choices exist than the 1000 read; any question may show fewer\./);
});

test('rows of another record, denied and malformed replies are errors, never an empty list', async () => {
  await assert.rejects(readCatalogVariables(answering('sc_cat_item', [{ sys_id: field(''), name: field('Laptop request') }]), 'Laptop request'), /no readable sys_id/);
  await assert.rejects(readCatalogVariables(answering('item_option_new', [variable(10, { cat_item: field(id(98), 'Laptop request') }, 'model', 5, 100)]), id(1)), /another item/);
  await assert.rejects(readCatalogVariables(answering('io_set_item', [{ ...tables.io_set_item[0], sc_cat_item: field(id(98), 'Laptop request') }]), id(1)), /another item/);
  await assert.rejects(readCatalogVariables(answering('io_set_item', [{ ...tables.io_set_item[0], variable_set: field('', '') }]), id(1)), /no variable set/);
  const strays = fixtureSdk({ item_option_new: [...tables.item_option_new] });
  const listStrict = strays.listStrict;
  strays.listStrict = async (table, params) => (table === 'item_option_new' && params.get('sysparm_query').startsWith('variable_setIN') ? [variable(43, inSet(98), 'stray', 6, 1)] : listStrict(table, params));
  await assert.rejects(readCatalogVariables(strays, id(1)), /another variable set/);
  await assert.rejects(readCatalogVariables(answering('question_choice', [choice(50, 98, 'mac', 'MacBook', 100)]), id(1)), /another question/);
  await assert.rejects(readCatalogVariables(answering('item_option_new', [variable(10, own, 'model', 5, 100, { sys_id: field('') })]), id(1)), /no sys_id/);
  for (const status of [403, 404]) {
    const error = Object.assign(new Error('Synthetic read denied'), { status });
    const sdk = fixtureSdk();
    sdk.listStrict = async () => { throw error; };
    await assert.rejects(readCatalogVariables(sdk, id(1)), e => e === error);
  }
  await assert.rejects(readCatalogVariables(answering('item_option_new', [null]), id(1)), /Malformed/);
  await assert.rejects(readCatalogVariables(answering('question_choice', [[]]), id(1)), /Malformed/);
  assert.equal(isMutationCommand({ _: ['catalogitems', 'variables'] }), false);
});

test('real CLI lists variables on a read-only profile, and rejects bad input before any request', async () => {
  const calls = [];
  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://fixture.invalid');
    calls.push({ method: req.method, pathname: url.pathname });
    res.setHeader('Content-Type', 'application/json');
    if (!url.pathname.startsWith('/api/now/table/')) { res.statusCode = 404; return res.end(JSON.stringify({ error: { message: 'Requested URI does not represent any resource' } })); }
    Promise.resolve(fixtureSdk().listStrict(url.pathname.split('/').pop(), url.searchParams)).then(rows => res.end(JSON.stringify({ result: rows })));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsn-catalog-variables-'));
  fs.mkdirSync(path.join(dir, 'servicenow'));
  fs.writeFileSync(path.join(dir, 'servicenow/config.json'), JSON.stringify({ default_profile: 'fixture', profiles: { fixture: { instance_url: `http://127.0.0.1:${server.address().port}`, auth_method: 'basic', read_only: true } } }));
  const env = loopbackFixtureEnv({ HOME: dir, XDG_CONFIG_HOME: dir, XDG_CACHE_HOME: dir, JSN_DATA_HOME: path.join(dir, 'data'), SN_USERNAME: 'fixture', SN_PASSWORD: 'fixture-secret', JSN_NO_VERSION_CHECK: '1', JSN_NO_SKILL_CHECK: '1', JSN_NO_HEADER: '1', JSN_NO_PROMPTS: '1' });
  const cli = fileURLToPath(new URL('../bin/jsn.js', import.meta.url));
  const execute = promisify(execFile);
  const run = args => execute(process.execPath, [...loopbackCredentialArgs, cli, ...args], { env, cwd: dir, timeout: 20000 });
  try {
    const envelope = JSON.parse((await run(['catalogitems', 'variables', 'Laptop request', '--json'])).stdout);
    assert.equal(envelope.ok, true);
    assert.deepEqual(envelope.data.variables.records.map(v => v.name), ['model', 'owner', 'notes', 'watchers', 'template']);
    const human = await run(['catalogitems', 'variables', id(1), '--format', 'styled']);
    assert.match(human.stdout, /Variable set Devices \(devices, multi-row, order 500\):/);
    const get = await run(['catalogitems', 'variables', id(1), '--get', 'data.variable_sets.records.1.variables.0.choices.1.value']);
    assert.equal(JSON.parse(get.stdout), 'tablet');
    const none = await run(['catalogitems', 'variables', 'No such item', '--json']).catch(error => error);
    assert.equal(none.code, 1);
    assert.match(none.stdout + none.stderr, /not_found/);
    const before = calls.length;
    for (const args of [['a^ORname=b'], [id(1), '--typo']]) {
      await assert.rejects(run(['catalogitems', 'variables', ...args, '--json']), undefined, JSON.stringify(args));
    }
    assert.equal(calls.length, before);
    assert.deepEqual(calls.filter(call => call.method !== 'GET' && call.pathname !== '/angular.do'), []);
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
