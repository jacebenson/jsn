// Contract: forms set and lists set write layouts through the Table API, and
// sys_ui_list and sys_ui_section are update_synch_custom tables, which only the
// platform's list and form designers save into an update set. So after a write
// that read back, each command reads the layout's sys_update_xml row in the
// selected update set, before and after. A write that left no new or changed
// row there exits 1 and names the record that was not captured; it is never
// reported as success.
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import process from 'node:process';
import { formsCmd } from '../src/commands/forms.js';
import { listsCmd } from '../src/commands/lists.js';
import { captureCommands } from './support/command-test-helpers.js';
import { makeApp } from './support/app-test-helpers.js';

const formsSet = captureCommands(formsCmd(fn => fn)).find(c => c.command === 'set <table>').handler;
const listsSet = captureCommands(listsCmd(fn => fn)).find(c => c.command === 'set <table>').handler;
const id = n => String(n).padStart(32, '0');
const TASK = id(1);
const INCIDENT = id(2);
const SET = id(9);

afterEach(() => { process.exitCode = 0; });

function fixture({ sections = [], elements = [], lists = [], listElements = [], updates = [], capture = false, captureReadFails = false } = {}) {
  let next = 100;
  const store = {
    sys_ui_view: [{ sys_id: 'Default view', name: '', title: 'Default view' }],
    sys_db_object: [
      { sys_id: INCIDENT, name: 'incident', super_class: { value: TASK } },
      { sys_id: TASK, name: 'task', super_class: '' },
    ],
    sys_dictionary: [
      { name: 'incident', element: 'category', internal_type: 'string', reference: '' },
      { name: 'task', element: 'number', internal_type: 'string', reference: '' },
    ],
    sys_ui_formatter: [],
    sys_ui_section: sections,
    sys_ui_element: elements,
    sys_ui_form: [],
    sys_ui_form_section: [],
    sys_ui_list: lists,
    sys_ui_list_element: listElements,
    sys_update_xml: updates,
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
  const matches = (row, query) => query.split('^').filter(c => c && !c.startsWith('ORDERBY'))
    .reduce((groups, c) => (c.startsWith('OR') ? groups.at(-1).push(c.slice(2)) : groups.push([c]), groups), [])
    .every(group => group.some(c => holds(row, c)));
  const listStrict = async (table, params) => {
    const query = params.get('sysparm_query') || '';
    reads.push({ table, query });
    if (table === 'sys_update_xml' && captureReadFails) throw new Error('HTTP 403 denied');
    const rows = (store[table] || []).filter(row => matches(row, query));
    const order = /ORDERBY([a-z_]+)/.exec(query)?.[1];
    if (order) rows.sort((a, b) => Number(value(a[order])) - Number(value(b[order])));
    return rows.slice(0, Number(params.get('sysparm_limit') || 1000));
  };
  // What the platform would store as the layout's update name.
  const updateName = (table, row) => table === 'sys_ui_list' ? `sys_ui_list_${row.name}_null` : `sys_ui_section_${row.sys_id}`;
  // With capture on, an element write lands its layout's update record in the set, as a designer save does.
  const captureParent = (table, parentId) => {
    const row = store[table].find(r => r.sys_id === parentId);
    const name = updateName(table, row);
    const old = store.sys_update_xml.find(r => r.name === name && r.update_set === SET);
    if (old) old.sys_mod_count = String(Number(old.sys_mod_count) + 1);
    else store.sys_update_xml.push({ sys_id: id(next++), name, update_set: SET, sys_mod_count: '0' });
  };
  const sdk = {
    list: listStrict,
    listStrict,
    get: async (table, sysID) => {
      reads.push({ table, sysID });
      const row = (store[table] || []).find(r => r.sys_id === sysID);
      return row ? { ...row, sys_update_name: updateName(table, row) } : null;
    },
    create: async (table, data) => {
      writes.push({ op: 'create', table, data });
      const row = { sys_id: id(next++), ...data, position: data.position === undefined ? undefined : String(data.position) };
      store[table].push(row);
      if (capture && table === 'sys_ui_list_element') captureParent('sys_ui_list', data.list_id);
      if (capture && table === 'sys_ui_element') captureParent('sys_ui_section', data.sys_ui_section);
      return row;
    },
    update: async (table, sysID, data) => { writes.push({ op: 'update', table, sysID, data }); return {}; },
    delete: async (table, sysID) => {
      writes.push({ op: 'delete', table, sysID });
      store[table] = store[table].filter(row => row.sys_id !== sysID);
    },
  };
  const app = makeApp({ sdk, mutationContext: { update_set: { name: 'keys', sys_id: SET } } });
  return { app, store, reads, writes };
}

test('lists set exits 1 and names the list when a new list is written but not captured in the update set', async () => {
  const { app, writes } = fixture();
  await listsSet({ table: 'incident', fields: 'number,category', view: 'Default view', yes: true }, app);
  const { data, opts } = app.lastOk;
  assert.equal(process.exitCode, 1);
  assert.equal(data.verified, true, 'the layout itself was written and read back');
  assert.deepEqual(data.capture, { update_set: 'keys', record: 'sys_ui_list_incident_null', captured: false });
  assert.match(opts.summary, /not captured/);
  assert.match(opts.summary, /sys_ui_list_incident_null/);
  assert.match(opts.summary, /keys/);
  assert.doesNotMatch(opts.summary, /^Set /);
  assert.equal(writes.filter(w => w.table === 'sys_ui_list_element').length, 2);
});

test('forms set exits 1 when the section already had an update record and the write did not change it', async () => {
  const { app } = fixture({
    sections: [{ sys_id: id(10), name: 'incident', caption: '', view: 'Default view', sys_scope: { value: 'global', display_value: 'Global' } }],
    elements: [{ sys_id: id(20), sys_ui_section: id(10), element: 'number', type: '', position: '0' }],
    updates: [{ sys_id: id(40), name: `sys_ui_section_${id(10)}`, update_set: SET, sys_mod_count: '3' }],
  });
  await formsSet({ table: 'incident', fields: 'category,number', section: '', view: 'Default view', yes: true }, app);
  const { data, opts } = app.lastOk;
  assert.equal(process.exitCode, 1);
  assert.deepEqual(data.capture, { update_set: 'keys', record: `sys_ui_section_${id(10)}`, captured: false });
  assert.match(opts.summary, /not captured/);
  assert.match(opts.summary, /sys_ui_form_sections row there holds the form and its section links, not the section's fields/);
});

test('both commands report success when the layout lands in the update set', async () => {
  for (const [run, args] of [
    [listsSet, { table: 'incident', fields: 'number,category', view: 'Default view', yes: true }],
    [formsSet, { table: 'incident', fields: 'number,category', section: '', view: 'Default view', yes: true }],
  ]) {
    const { app } = fixture({ capture: true });
    await run(args, app);
    const { data, opts } = app.lastOk;
    assert.equal(process.exitCode ?? 0, 0, opts.summary);
    assert.equal(data.capture.captured, true);
    assert.match(opts.summary, /^Set /);
  }
});

test('a capture read that fails is never reported as success', async () => {
  const { app } = fixture({ capture: true, captureReadFails: true });
  await listsSet({ table: 'incident', fields: 'number', view: 'Default view', yes: true }, app);
  const { data } = app.lastOk;
  assert.equal(process.exitCode, 1);
  assert.equal(data.capture.captured, null);
  assert.match(data.capture.error, /403/);
});

test('a capture that cannot be read before the write refuses and writes nothing', async () => {
  const { app, writes } = fixture({
    captureReadFails: true,
    lists: [{ sys_id: id(60), name: 'incident', view: 'Default view', sys_scope: { value: 'global', display_value: 'Global' } }],
    listElements: [{ sys_id: id(61), list_id: id(60), element: 'number', type: '', position: '0' }],
  });
  await assert.rejects(listsSet({ table: 'incident', fields: 'category', view: 'Default view', yes: true }, app), /update set "keys" before writing: HTTP 403 denied\. No layout was written\./);
  assert.equal(writes.length, 0);
});

test('a preview says the write is checked for capture and reads no update records', async () => {
  const { app, reads, writes } = fixture();
  await listsSet({ table: 'incident', fields: 'number', view: 'Default view', yes: false }, app);
  assert.equal(writes.length, 0);
  assert.equal(reads.filter(r => r.table === 'sys_update_xml').length, 0);
  assert.equal(app.lastOk.data.dry_run, true);
  assert.match(app.lastOk.data.capture_note, /not a Table API write.*update set "keys"/);
});
