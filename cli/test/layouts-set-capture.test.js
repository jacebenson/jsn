// Contract: forms set and lists set write layouts through the Table API, but
// sys_ui_list and sys_ui_section are update_synch_custom and are not captured
// by a plain Table API write. So after a write that read back, each command
// captures the layout with a GlideUpdateManager2 background script (the same
// background-script service `jsn eval` uses), moves its sys_update_xml rows into
// the selected update set, and reads the update XML back. Success requires the
// payload to name the parent and every element; a capture that is denied, lands
// in another set, is stale, or omits an element exits 1 and is never success.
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
const OTHER = id(8);

afterEach(() => { process.exitCode = 0; });

function fixture({ sections = [], elements = [], lists = [], listElements = [], updates = [], capture = false, captureReadFails = false } = {}) {
  const mode = capture === true ? 'ok' : capture || 'ok';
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
  const scripts = [];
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
  const scriptString = pattern => JSON.parse(pattern.exec(scripts.at(-1))[1]);
  // A designer save or GlideUpdateManager2 run records the parent (and elements) in the set here.
  const runCapture = () => {
    const set = scriptString(/var SET = ("(?:[^"\\]|\\.)*");/);
    const table = scriptString(/var table = ("(?:[^"\\]|\\.)*");/);
    const parentId = scriptString(/parent\.get\(("(?:[^"\\]|\\.)*")\)/);
    const parentName = scriptString(/name: ("(?:[^"\\]|\\.)*") \}\);/);
    if (mode === 'denied') return { output: 'JSN_CAPTURE_ERROR capture is not permitted for this profile\nJSN_CAPTURE_OK\n', execution_id: null };
    const elTable = table === 'sys_ui_list' ? 'sys_ui_list_element' : 'sys_ui_element';
    const elField = table === 'sys_ui_list' ? 'list_id' : 'sys_ui_section';
    const names = (store[elTable] || []).filter(row => value(row[elField]) === parentId).map(row => value(row.element));
    const payload = omit => `<record><sys_id>${parentId}</sys_id><name>${table}</name><update_name>${parentName}</update_name>`
      + names.filter(name => name !== omit).map(name => `<element>${name}</element>`).join('') + '</record>';
    let row = store.sys_update_xml.find(r => r.name === parentName && r.update_set === set);
    if (mode !== 'stale') {
      const target = mode === 'wrong-set' ? OTHER : set;
      const body = payload(mode === 'missing-element' ? names[names.length - 1] : null);
      if (row) Object.assign(row, { update_set: target, payload: body, sys_mod_count: String(Number(row.sys_mod_count) + 1), sys_updated_on: '2026-01-01 00:00:01' });
      else { row = { sys_id: id(next++), name: parentName, update_set: target, sys_mod_count: '0', sys_updated_on: '2026-01-01 00:00:01', payload: body }; store.sys_update_xml.push(row); }
    }
    const shown = row ? [`JSN_CAPTURE_ROW ${row.name}|${table}|${parentId}|${row.update_set}`] : [];
    return { output: `${shown.join('\n')}\nJSN_CAPTURE_OK\n`, execution_id: null };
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
      const row = { sys_id: id(next++), ...data };
      store[table].push(row);
      return row;
    },
    update: async (table, sysID, data) => { writes.push({ op: 'update', table, sysID, data }); return {}; },
    delete: async (table, sysID) => {
      writes.push({ op: 'delete', table, sysID });
      store[table] = store[table].filter(row => row.sys_id !== sysID);
    },
    runBackgroundScript: async script => { scripts.push(script); return runCapture(); },
  };
  const app = makeApp({ sdk, mutationContext: { update_set: { name: 'keys', sys_id: SET } } });
  return { app, store, reads, writes, scripts };
}

test('lists set captures a new list and its columns into the selected set with GlideUpdateManager2', async () => {
  const { app, store, writes, scripts } = fixture({ capture: true });
  await listsSet({ table: 'incident', fields: 'number,category', view: 'Default view', yes: true }, app);
  const { data, opts } = app.lastOk;
  assert.equal(process.exitCode ?? 0, 0, opts.summary);
  assert.equal(data.verified, true);
  assert.deepEqual(data.capture, { update_set: 'keys', record: 'sys_ui_list_incident_null', captured: true, elements: 2 });
  assert.match(opts.summary, /captured into update set "keys"/);
  const script = scripts.at(-1);
  assert.match(script, /new GlideUpdateManager2\(\)/);
  assert.match(script, new RegExp(`var SET = "${SET}"`));
  assert.match(script, /sys_ui_list_element/);
  const row = store.sys_update_xml.find(r => r.name === 'sys_ui_list_incident_null');
  assert.equal(row.update_set, SET);
  assert.match(row.payload, /<element>number<\/element>/);
  assert.match(row.payload, /<element>category<\/element>/);
  assert.equal(writes.filter(w => w.table === 'sys_ui_list_element').length, 2);
});

test('forms set captures an existing section and every field it now holds', async () => {
  const { app, store, scripts } = fixture({
    capture: 'ok',
    sections: [{ sys_id: id(10), name: 'incident', caption: '', view: 'Default view', sys_scope: { value: 'global', display_value: 'Global' } }],
    elements: [{ sys_id: id(20), sys_ui_section: id(10), element: 'number', type: '', position: '0' }],
  });
  await formsSet({ table: 'incident', fields: 'category,number', section: '', view: 'Default view', yes: true }, app);
  const { data, opts } = app.lastOk;
  assert.equal(process.exitCode ?? 0, 0, opts.summary);
  assert.equal(data.capture.captured, true);
  assert.equal(data.capture.record, `sys_ui_section_${id(10)}`);
  assert.match(scripts.at(-1), /sys_ui_section/);
  const row = store.sys_update_xml.find(r => r.name === `sys_ui_section_${id(10)}`);
  assert.equal(row.update_set, SET);
  assert.match(row.payload, /<element>category<\/element>/);
  assert.match(row.payload, /<element>number<\/element>/);
});

test('a capture the profile is denied exits 1 and names the set', async () => {
  const { app } = fixture({ capture: 'denied' });
  await listsSet({ table: 'incident', fields: 'number,category', view: 'Default view', yes: true }, app);
  const { data, opts } = app.lastOk;
  assert.equal(process.exitCode, 1);
  assert.equal(data.verified, true, 'the layout itself was written and read back');
  assert.equal(data.capture.captured, null);
  assert.match(data.capture.error, /not permitted/);
  assert.match(opts.summary, /not captured/);
  assert.match(opts.summary, /keys/);
});

test('a capture that lands in another update set exits 1 rather than report success', async () => {
  const { app } = fixture({ capture: 'wrong-set' });
  await listsSet({ table: 'incident', fields: 'number', view: 'Default view', yes: true }, app);
  const { data, opts } = app.lastOk;
  assert.equal(process.exitCode, 1);
  assert.equal(data.capture.captured, null);
  assert.match(data.capture.error, new RegExp(OTHER));
  assert.match(opts.summary, /not captured/);
});

test('a capture whose XML omits an element exits 1 and names it', async () => {
  const { app } = fixture({ capture: 'missing-element' });
  await listsSet({ table: 'incident', fields: 'number,category', view: 'Default view', yes: true }, app);
  const { data } = app.lastOk;
  assert.equal(process.exitCode, 1);
  assert.equal(data.capture.captured, null);
  assert.match(data.capture.error, /category/);
});

test('an existing stale update row is not reported as success', async () => {
  const { app } = fixture({
    capture: 'stale',
    lists: [{ sys_id: id(60), name: 'incident', view: 'Default view', sys_scope: { value: 'global', display_value: 'Global' } }],
    listElements: [{ sys_id: id(61), list_id: id(60), element: 'number', type: '', position: '0' }],
    updates: [{ sys_id: id(62), name: 'sys_ui_list_incident_null', update_set: SET, sys_mod_count: '1', sys_updated_on: '2025-01-01 00:00:00', payload: '<record><element>number</element></record>' }],
  });
  await listsSet({ table: 'incident', fields: 'category', view: 'Default view', yes: true }, app);
  const { data, opts } = app.lastOk;
  assert.equal(process.exitCode, 1);
  assert.equal(data.capture.captured, null);
  assert.match(data.capture.error, /category/);
  assert.match(opts.summary, /not captured/);
});

test('a capture that cannot be read before the write refuses and writes nothing', async () => {
  const { app, writes, scripts } = fixture({
    captureReadFails: true,
    lists: [{ sys_id: id(60), name: 'incident', view: 'Default view', sys_scope: { value: 'global', display_value: 'Global' } }],
    listElements: [{ sys_id: id(61), list_id: id(60), element: 'number', type: '', position: '0' }],
  });
  await assert.rejects(listsSet({ table: 'incident', fields: 'category', view: 'Default view', yes: true }, app), /update set "keys" before writing: HTTP 403 denied\. No layout was written\./);
  assert.equal(writes.length, 0);
  assert.equal(scripts.length, 0, 'no capture script runs before the write is refused');
});

test('a preview says the write is captured with GlideUpdateManager2 and reads no update records', async () => {
  const { app, reads, writes, scripts } = fixture();
  await listsSet({ table: 'incident', fields: 'number', view: 'Default view', yes: false }, app);
  assert.equal(writes.length, 0);
  assert.equal(scripts.length, 0);
  assert.equal(reads.filter(r => r.table === 'sys_update_xml').length, 0);
  assert.equal(app.lastOk.data.dry_run, true);
  assert.match(app.lastOk.data.capture_note, /update set "keys".*GlideUpdateManager2/);
});
