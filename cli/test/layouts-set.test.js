// Contract: forms set and lists set replace one form section's or one list's
// ordered elements for a view. Every name is checked against the dictionary
// through the table hierarchy (and dot-walks through each reference) before the
// first write; a rejected plan writes nothing. Without --yes they preview the
// before and after. A write inserts the new rows, deletes the old ones only when
// every insert landed, reads the layout back, and exits 1 when anything failed.
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import process from 'node:process';
import { formsCmd } from '../src/commands/forms.js';
import { listsCmd } from '../src/commands/lists.js';
import { isMutationCommand } from '../src/mutations.js';
import { captureCommands } from './support/command-test-helpers.js';
import { makeApp } from './support/app-test-helpers.js';

const formsSet = captureCommands(formsCmd(fn => fn)).find(c => c.command === 'set <table>').handler;
const listsSet = captureCommands(listsCmd(fn => fn)).find(c => c.command === 'set <table>').handler;
const id = n => String(n).padStart(32, '0');
const TASK = id(1);
const INCIDENT = id(2);
const USER = id(3);

afterEach(() => { process.exitCode = 0; });

function fixture({ sections, elements, forms, links, lists, listElements, failCreate } = {}) {
  let next = 100;
  const store = {
    sys_ui_view: [{ sys_id: 'Default view', name: '', title: 'Default view' }],
    sys_db_object: [
      { sys_id: INCIDENT, name: 'incident', super_class: { value: TASK } },
      { sys_id: TASK, name: 'task', super_class: '' },
      { sys_id: USER, name: 'sys_user', super_class: '' },
    ],
    sys_dictionary: [
      { name: 'incident', element: 'caller_id', internal_type: 'reference', reference: 'sys_user' },
      { name: 'incident', element: 'category', internal_type: 'string', reference: '' },
      { name: 'task', element: 'number', internal_type: 'string', reference: '' },
      { name: 'task', element: 'short_description', internal_type: 'string', reference: '' },
      { name: 'sys_user', element: 'email', internal_type: 'email', reference: '' },
    ],
    sys_ui_formatter: [{ sys_id: id(50), formatter: 'activity.xml', table: 'global', active: 'true' }],
    sys_ui_section: sections ?? [{ sys_id: id(10), name: 'incident', caption: '', view: 'Default view', sys_scope: { value: 'global', display_value: 'Global' } }],
    sys_ui_element: elements ?? [
      { sys_id: id(20), sys_ui_section: id(10), element: 'number', type: '', position: '0' },
      { sys_id: id(21), sys_ui_section: id(10), element: 'category', type: '', position: '1' },
    ],
    sys_ui_form: forms ?? [{ sys_id: id(30), name: 'incident', view: 'Default view' }],
    sys_ui_form_section: links ?? [{ sys_id: id(31), sys_ui_form: id(30), sys_ui_section: id(10), position: '0' }],
    sys_ui_list: lists ?? [],
    sys_ui_list_element: listElements ?? [],
  };
  const reads = [];
  const writes = [];
  const value = v => (v && typeof v === 'object' ? v.value : v) ?? '';
  const holds = (row, c) => {
    let m;
    if ((m = /^([a-z_]+)ISEMPTY$/.exec(c))) return !value(row[m[1]]);
    if ((m = /^([a-z_]+)IN(.*)$/.exec(c))) return m[2].split(',').includes(value(row[m[1]]));
    if ((m = /^([a-z_]+)=(.*)$/.exec(c))) return value(row[m[1]]) === m[2];
    throw new Error(`fixture cannot read ${c}`);
  };
  // ^OR joins the clause before it; ^ joins the rest.
  const matches = (row, query) => query.split('^').filter(c => c && !c.startsWith('ORDERBY'))
    .reduce((groups, c) => (c.startsWith('OR') ? groups.at(-1).push(c.slice(2)) : groups.push([c]), groups), [])
    .every(group => group.some(c => holds(row, c)));
  const listStrict = async (table, params) => {
    const query = params.get('sysparm_query') || '';
    reads.push({ table, query });
    const rows = (store[table] || []).filter(row => matches(row, query));
    const order = /ORDERBY([a-z_]+)/.exec(query)?.[1];
    if (order) rows.sort((a, b) => Number(value(a[order])) - Number(value(b[order])));
    return rows.slice(0, Number(params.get('sysparm_limit') || 1000));
  };
  const sdk = {
    list: listStrict,
    listStrict,
    get: async () => ({ scope: 'global' }),
    create: async (table, data) => {
      writes.push({ op: 'create', table, data });
      if (failCreate?.(table, data)) throw new Error('HTTP 403 denied');
      const row = { sys_id: id(next++), ...data, position: data.position === undefined ? undefined : String(data.position) };
      store[table].push(row);
      return row;
    },
    update: async (table, sysID, data) => { writes.push({ op: 'update', table, sysID, data }); return {}; },
    delete: async (table, sysID) => {
      writes.push({ op: 'delete', table, sysID });
      store[table] = store[table].filter(row => row.sys_id !== sysID);
    },
  };
  const app = makeApp({ sdk });
  return { app, store, reads, writes };
}

const refusals = [
  ['an unknown field', { fields: 'number,nope' }, /nope/],
  ['an unknown dot-walked hop', { fields: 'caller_id.nope' }, /caller_id\.nope/],
  ['a dot-walk through a field that is not a reference', { fields: 'category.name' }, /category\.name/],
  ['an unknown formatter', { fields: 'number,nope.xml' }, /nope\.xml/],
  ['a repeated field', { fields: 'number,number' }, /more than once/],
  ['no fields', { fields: ' , ' }, /--fields/],
  ['an unknown view', { fields: 'number', view: 'nope' }, /view not found/],
];

for (const [name, args, message] of refusals) {
  test(`forms set refuses ${name} and writes nothing`, async () => {
    const f = fixture();
    await assert.rejects(formsSet({ table: 'incident', view: 'Default view', section: '', yes: true, ...args }, f.app), message);
    assert.equal(f.writes.length, 0);
    assert.equal(f.app.lastOk, undefined);
  });
}

test('lists set refuses splits and formatters, which only forms hold, and writes nothing', async () => {
  for (const fields of ['number,.split', 'number,activity.xml']) {
    const f = fixture();
    await assert.rejects(listsSet({ table: 'incident', view: 'Default view', fields, yes: true }, f.app));
    assert.equal(f.writes.length, 0, fields);
  }
});

test('forms set previews the section before and after without writing', async () => {
  const f = fixture();
  await formsSet({ table: 'incident', view: 'Default view', section: '', fields: 'number,caller_id.email,.split,short_description,activity.xml' }, f.app);
  assert.equal(f.writes.length, 0);
  const data = f.app.lastOk.data;
  assert.equal(data.dry_run, true);
  assert.deepEqual(data.before, ['number', 'category']);
  assert.deepEqual(data.after, ['number', 'caller_id.email', '.split', 'short_description', 'activity.xml']);
  assert.match(data.rerun, /jsn forms set incident .*--yes/);
});

test('forms set --yes inserts the new rows, then deletes the old, and reads the section back', async () => {
  const f = fixture();
  await formsSet({ table: 'incident', view: 'Default view', section: '', fields: 'number,caller_id.email,.split,short_description,activity.xml', yes: true }, f.app);
  const creates = f.writes.filter(w => w.op === 'create');
  assert.deepEqual(creates.map(w => [w.table, w.data.element, w.data.type, w.data.sys_ui_formatter, w.data.position, w.data.sys_ui_section]), [
    ['sys_ui_element', 'number', undefined, undefined, 0, id(10)],
    ['sys_ui_element', 'caller_id.email', undefined, undefined, 1, id(10)],
    ['sys_ui_element', '.split', '.split', undefined, 2, id(10)],
    ['sys_ui_element', 'short_description', undefined, undefined, 3, id(10)],
    ['sys_ui_element', 'activity.xml', 'formatter', id(50), 4, id(10)],
  ]);
  assert.deepEqual(f.writes.filter(w => w.op === 'delete').map(w => w.sysID), [id(20), id(21)]);
  assert.ok(f.writes.findIndex(w => w.op === 'delete') > f.writes.findLastIndex(w => w.op === 'create'), 'old rows go only after every new row landed');
  assert.equal(f.app.lastOk.data.verified, true);
  assert.deepEqual(f.app.lastOk.data.readback, ['number', 'caller_id.email', '.split', 'short_description', 'activity.xml']);
  assert.equal(process.exitCode || 0, 0);
});

test('forms set --yes on a new section creates it and links it after the form\'s last section', async () => {
  const f = fixture();
  await formsSet({ table: 'incident', view: 'Default view', section: 'Notes', fields: 'short_description', yes: true }, f.app);
  const creates = f.writes.filter(w => w.op === 'create');
  assert.deepEqual(creates[0], { op: 'create', table: 'sys_ui_section', data: { name: 'incident', view: 'Default view', caption: 'Notes' } });
  assert.deepEqual(creates[1].table, 'sys_ui_form_section');
  assert.deepEqual(creates[1].data, { sys_ui_form: id(30), sys_ui_section: f.store.sys_ui_section.at(-1).sys_id, position: 1 });
  assert.equal(creates[2].data.sys_ui_section, f.store.sys_ui_section.at(-1).sys_id);
  assert.equal(f.writes.filter(w => w.op === 'delete').length, 0);
  assert.equal(f.app.lastOk.data.verified, true);
});

test('forms set refuses two sections with the same caption before any write', async () => {
  const two = [id(10), id(11)].map(sys_id => ({ sys_id, name: 'incident', caption: '', view: 'Default view' }));
  const f = fixture({ sections: two });
  await assert.rejects(formsSet({ table: 'incident', view: 'Default view', section: '', fields: 'number', yes: true }, f.app), /Multiple/);
  assert.equal(f.writes.length, 0);
});

test('a failed insert keeps the old rows, takes out the rows that landed, reports it, and exits 1', async () => {
  const f = fixture({ failCreate: (table, data) => data.element === 'short_description' });
  await formsSet({ table: 'incident', view: 'Default view', section: '', fields: 'number,short_description', yes: true }, f.app);
  const data = f.app.lastOk.data;
  assert.equal(data.inserted.length, 1);
  assert.deepEqual(f.writes.filter(w => w.op === 'delete').map(w => w.sysID), [data.inserted[0].sys_id]);
  assert.deepEqual(data.rolled_back, [data.inserted[0].sys_id]);
  assert.deepEqual(data.readback, ['number', 'category']);
  assert.equal(data.verified, false);
  assert.match(data.failed[0].error, /403/);
  assert.match(f.app.lastOk.opts.summary, /incomplete/i);
  assert.equal(process.exitCode, 1);
});

test('lists set --yes creates the shared list when the view has none, and reads it back', async () => {
  const f = fixture();
  await listsSet({ table: 'incident', view: 'Default view', fields: 'number,caller_id.email,short_description', yes: true }, f.app);
  const creates = f.writes.filter(w => w.op === 'create');
  assert.deepEqual(creates[0], { op: 'create', table: 'sys_ui_list', data: { name: 'incident', view: 'Default view' } });
  const list = f.store.sys_ui_list[0].sys_id;
  assert.deepEqual(creates.slice(1).map(w => [w.table, w.data.list_id, w.data.element, w.data.position]), [
    ['sys_ui_list_element', list, 'number', 0],
    ['sys_ui_list_element', list, 'caller_id.email', 1],
    ['sys_ui_list_element', list, 'short_description', 2],
  ]);
  assert.equal(f.app.lastOk.data.verified, true);
  assert.equal(f.app.lastOk.data.before, null);
});

test('lists set --yes replaces an existing list\'s columns and reads only the shared list', async () => {
  const f = fixture({
    lists: [{ sys_id: id(40), name: 'incident', view: 'Default view', sys_user: '', parent: '' }],
    listElements: [{ sys_id: id(41), list_id: id(40), element: 'category', position: '0' }],
  });
  await listsSet({ table: 'incident', view: 'Default view', fields: 'number', yes: true }, f.app);
  assert.ok(f.reads.some(r => r.table === 'sys_ui_list' && r.query === 'name=incident^view=Default view^sys_userISEMPTY^parentISEMPTY'));
  assert.deepEqual(f.writes.map(w => [w.op, w.table]), [['create', 'sys_ui_list_element'], ['delete', 'sys_ui_list_element']]);
  assert.deepEqual(f.app.lastOk.data.before, ['category']);
  assert.deepEqual(f.app.lastOk.data.readback, ['number']);
});

test('a read-back that disagrees is never reported as success', async () => {
  const f = fixture();
  f.app.sdk.delete = async (table, sysID) => { f.writes.push({ op: 'delete', table, sysID }); };
  await listsSet({ table: 'incident', view: 'Default view', fields: 'number', yes: true }, f.app);
  await formsSet({ table: 'incident', view: 'Default view', section: '', fields: 'short_description', yes: true }, f.app);
  assert.equal(f.app.lastOk.data.verified, false);
  assert.equal(process.exitCode, 1);
});

test('forms set and lists set are mutations, so a read-only profile refuses them', () => {
  assert.equal(isMutationCommand({ _: ['forms', 'set'] }), true);
  assert.equal(isMutationCommand({ _: ['lists', 'set'] }), true);
  assert.equal(isMutationCommand({ _: ['forms', 'show'] }), false);
  assert.equal(isMutationCommand({ _: ['lists', 'show'] }), false);
});

test('forms set refuses a field another section of the form already holds, and writes nothing', async () => {
  const f = fixture();
  await assert.rejects(formsSet({ table: 'incident', view: 'Default view', section: 'Notes', fields: 'category,short_description', yes: true }, f.app), /category already sits in another section/);
  assert.equal(f.writes.length, 0);
});

test('forms set refuses a section caption that differs only in case, and writes nothing', async () => {
  const f = fixture({ sections: [{ sys_id: id(10), name: 'incident', caption: 'Notes', view: 'Default view' }] });
  await assert.rejects(formsSet({ table: 'incident', view: 'Default view', section: 'notes', fields: 'number', yes: true }, f.app), /--section "Notes"/);
  assert.equal(f.writes.length, 0);
});

test('forms set refuses a section holding rows --fields cannot name, so they are never deleted', async () => {
  const f = fixture({ elements: [
    { sys_id: id(20), sys_ui_section: id(10), element: 'number', type: '', position: '0' },
    { sys_id: id(22), sys_ui_section: id(10), element: id(60), type: 'annotation', position: '1' },
  ] });
  await assert.rejects(formsSet({ table: 'incident', view: 'Default view', section: '', fields: 'number', yes: true }, f.app), /annotation/);
  assert.equal(f.writes.length, 0);
});

test('a fresh view gets the sys_ui_form a designer save makes, with the section linked to it', async () => {
  const f = fixture({ sections: [], elements: [], forms: [], links: [] });
  await formsSet({ table: 'incident', view: 'Default view', section: '', fields: 'number', yes: true }, f.app);
  const creates = f.writes.filter(w => w.op === 'create');
  assert.deepEqual(creates.map(w => w.table), ['sys_ui_form', 'sys_ui_section', 'sys_ui_form_section', 'sys_ui_element']);
  assert.deepEqual(creates[2].data, { sys_ui_form: f.store.sys_ui_form[0].sys_id, sys_ui_section: f.store.sys_ui_section[0].sys_id, position: 0 });
  assert.equal(f.app.lastOk.data.verified, true);
});

test('a create that answers without a sys_id is a failure, and the old rows stay', async () => {
  const f = fixture();
  const create = f.app.sdk.create;
  f.app.sdk.create = async (table, data) => (data.element === 'short_description' ? null : create(table, data));
  await listsSet({ table: 'incident', view: 'Default view', fields: 'number', yes: true }, f.app);
  await formsSet({ table: 'incident', view: 'Default view', section: '', fields: 'number,short_description', yes: true }, f.app);
  assert.equal(f.app.lastOk.data.verified, false);
  assert.match(f.app.lastOk.data.failed[0].error, /without a sys_id/);
  assert.deepEqual(f.app.lastOk.data.readback, ['number', 'category']);
  assert.equal(process.exitCode, 1);
});
