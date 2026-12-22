// Contract: forms set and lists set write layouts through the Table API, but
// sys_ui_list and sys_ui_section are update_synch_custom and are not captured
// by a plain Table API write. So after a write that read back, each command
// captures the layout with a GlideUpdateManager2 background script (the same
// background-script service `jsn eval` uses). The script refuses to run unless
// the session's update set is the intended one, records the parent and every
// element, and only reads update rows already in that set; it never moves a row
// from another set. jsn then parses the update XML and requires the exact parent
// and ordered child elements/types/positions, so a denial, wrong set, foreign
// or stale row, or a partial/reshuffled capture exits 1 and is never success.
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import process from 'node:process';
import vm from 'node:vm';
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

function fixture({ sections = [], elements = [], formatters = [], lists = [], listElements = [], updates = [], mutatePayload = null, sessionSet = SET, effectiveSet = SET, denyAfterScript = false } = {}) {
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
    sys_ui_formatter: formatters,
    sys_ui_section: sections,
    sys_ui_element: elements,
    sys_ui_form: [],
    sys_ui_form_section: [],
    sys_ui_list: lists,
    sys_ui_list_element: listElements,
    sys_update_xml: updates,
    sys_update_set: [
      { sys_id: SET, name: 'keys', state: 'in progress', application: 'global' },
      { sys_id: OTHER, name: 'other', state: 'in progress', application: 'global' },
    ],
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
    if (table === 'sys_update_xml' && listStrict.deny) throw new Error('HTTP 403 denied');
    const rows = (store[table] || []).filter(row => matches(row, query));
    const order = /ORDERBY([a-z_]+)/.exec(query)?.[1];
    if (order) rows.sort((a, b) => Number(value(a[order])) - Number(value(b[order])));
    return rows.slice(0, Number(params.get('sysparm_limit') || 1000));
  };
  listStrict.deny = false;
  const updateName = (table, row) => table === 'sys_ui_list'
    ? `sys_ui_list_${row.name}_${(store.sys_ui_view.find(v => v.sys_id === value(row.view))?.name) || 'null'}`
    : table === 'sys_ui_section' ? `sys_ui_section_${row.sys_id}` : `${table}_${row.sys_id}`;
  const esc = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  // A realistic background-script sandbox: GlideRecord/GlideUpdateManager2/gs run the emitted
  // script against this store, and saveRecord writes into the session's update set only.
  const runScript = script => {
    scripts.push(script);
    const out = [];
    class GlideRecord {
      constructor(table) { this.table = table; this._row = null; this._rows = []; this._i = -1; this._q = []; this._order = []; }
      get(sysID) { this._row = (store[this.table] || []).find(r => r.sys_id === sysID) || null; return Boolean(this._row); }
      getUniqueValue() { return this._row?.sys_id || ''; }
      getTableName() { return this.table; }
      getValue(field) { return value(this._row?.[field]); }
      setValue(field, v) { if (this._row) this._row[field] = v; }
      update() {}
      addQuery(field, v) { this._q.push([field, v]); }
      orderBy(field) { this._order.push([field, 1]); }
      orderByDesc(field) { this._order.push([field, -1]); }
      query() {
        this._rows = (store[this.table] || []).filter(r => this._q.every(([f, v]) => value(r[f]) === v));
        for (const [f, dir] of this._order.slice().reverse()) this._rows.sort((a, b) => (value(a[f]) < value(b[f]) ? -1 : value(a[f]) > value(b[f]) ? 1 : 0) * dir);
        this._i = -1;
      }
      next() { this._i += 1; this._row = this._rows[this._i] || null; return Boolean(this._row); }
    }
    const childrenOf = (table, parentId) => {
      const field = table === 'sys_ui_list' ? 'list_id' : 'sys_ui_section';
      const childTable = table === 'sys_ui_list' ? 'sys_ui_list_element' : 'sys_ui_element';
      return (store[childTable] || []).filter(r => value(r[field]) === parentId)
        .map(r => ({ table: childTable, element: value(r.element), type: childTable === 'sys_ui_list_element' ? '' : value(r.type), position: value(r.position), sys_id: r.sys_id }));
    };
    const payloadOf = (table, parent) => {
      let kids = childrenOf(table, parent.sys_id);
      if (mutatePayload) kids = mutatePayload(kids, table);
      const childTable = table === 'sys_ui_list' ? 'sys_ui_list_element' : 'sys_ui_element';
      const body = kids.map(k => `<${childTable} action="INSERT_OR_UPDATE"><element>${esc(k.element)}</element>`
        + (childTable === 'sys_ui_element' ? `<type>${esc(k.type)}</type>` : '')
        + `<position>${esc(k.position)}</position><sys_id>${k.sys_id}</sys_id></${childTable}>`).join('');
      return `<record_update><${table} sys_domain="global">${body}<${table} action="INSERT_OR_UPDATE"><sys_id>${parent.sys_id}</sys_id><name>${esc(value(parent.name))}</name></${table}></${table}></record_update>`;
    };
    class GlideUpdateManager2 {
      saveRecord(gr) {
        const table = gr.getTableName();
        const row = (store[table] || []).find(r => r.sys_id === gr.getUniqueValue());
        if (!row) return null;
        const name = updateName(table, row);
        const payload = payloadOf(table, row);
        const old = (store.sys_update_xml || []).find(r => r.name === name && value(r.update_set) === sessionSet);
        if (old) { old.payload = payload; old.sys_mod_count = String(Number(old.sys_mod_count || 0) + 1); }
        else store.sys_update_xml.push({ sys_id: id(next++), name, update_set: sessionSet, sys_mod_count: '0', sys_updated_on: '2026-01-01 00:00:01', payload });
        return { ok: true };
      }
    }
    const sandbox = {
      GlideRecord, GlideUpdateManager2,
      gs: { info: line => out.push(String(line)), getPreference: name => (name === 'sys_update_set' ? sessionSet : '') },
      JSON, String, Array, Object, Number, console,
    };
    vm.runInNewContext(script, sandbox, { timeout: 5000 });
    if (denyAfterScript) listStrict.deny = true;
    return { output: `${out.join('\n')}\n`, execution_id: null };
  };
  const sdk = {
    baseURL: 'https://dev.example.service-now.com',
    request: async () => ({ result: { current: { sysId: effectiveSet, name: effectiveSet === SET ? 'keys' : 'other', displayValue: effectiveSet === SET ? 'keys' : 'other' } } }),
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
      return row;
    },
    update: async (table, sysID, data) => { writes.push({ op: 'update', table, sysID, data }); return {}; },
    delete: async (table, sysID) => {
      writes.push({ op: 'delete', table, sysID });
      store[table] = store[table].filter(row => row.sys_id !== sysID);
    },
    runBackgroundScript: async script => runScript(script),
  };
  const app = makeApp({ sdk, mutationContext: { update_set: { name: 'keys', sys_id: SET }, application_id: 'global' } });
  return { app, store, reads, writes, scripts };
}

test('lists set captures a new list and its columns, and leaves a foreign update row untouched', async () => {
  const { app, store, writes } = fixture({
    updates: [{ sys_id: id(70), name: 'sys_ui_list_incident_null', update_set: OTHER, sys_mod_count: '4', sys_updated_on: '2026-12-31 00:00:00', payload: '<record_update><element>number</element></record_update>' }],
  });
  await listsSet({ table: 'incident', fields: 'number,category', view: 'Default view', yes: true }, app);
  const { data, opts } = app.lastOk;
  assert.equal(process.exitCode ?? 0, 0, opts.summary);
  assert.equal(data.capture.captured, true);
  assert.equal(data.capture.record, 'sys_ui_list_incident_null');
  const mine = store.sys_update_xml.find(r => r.update_set === SET && r.name === 'sys_ui_list_incident_null');
  assert.ok(mine, 'a row landed in the intended set');
  assert.match(mine.payload, /<element>number<\/element>/);
  assert.match(mine.payload, /<element>category<\/element>/);
  const foreign = store.sys_update_xml.find(r => r.sys_id === id(70));
  assert.equal(foreign.update_set, OTHER, 'the foreign row was never moved');
  assert.equal(foreign.payload, '<record_update><element>number</element></record_update>', 'the foreign payload was never rewritten');
  assert.equal(writes.filter(w => w.table === 'sys_ui_list_element').length, 2);
});

test('forms set captures an existing section in the order written and resolves non-.xml formatters', async () => {
  const veditorId = id(30);
  const checklistId = id(31);
  const activityId = id(32);
  const { app, writes } = fixture({
    formatters: [
      { sys_id: veditorId, formatter: 'com_glideapp_servicecatalog_veditor', table: 'incident', active: 'true' },
      { sys_id: checklistId, formatter: 'inline_checklist_macro', table: 'task', active: 'true' },
      { sys_id: activityId, formatter: 'activity.xml', table: 'global', active: 'true' },
      { sys_id: id(33), formatter: 'inactive_macro', table: 'task', active: 'false' },
    ],
    sections: [{ sys_id: id(10), name: 'incident', caption: '', view: 'Default view', sys_scope: { value: 'global', display_value: 'Global' } }],
    elements: [
      { sys_id: id(20), sys_ui_section: id(10), element: 'number', type: '', position: '0' },
      { sys_id: id(21), sys_ui_section: id(10), element: 'category', type: '', position: '1' },
    ],
  });
  await formsSet({
    table: 'incident',
    fields: 'category,com_glideapp_servicecatalog_veditor,inline_checklist_macro,activity.xml,number',
    section: '',
    view: 'Default view',
    yes: true,
  }, app);
  const { data, opts } = app.lastOk;
  assert.equal(process.exitCode, 0, opts.summary);
  assert.equal(data.capture.captured, true);
  assert.equal(data.capture.record, `sys_ui_section_${id(10)}`);
  const created = writes.filter(w => w.op === 'create' && w.table === 'sys_ui_element').map(w => w.data);
  assert.deepEqual(
    created.map(r => [r.element, r.type ?? '', r.sys_ui_formatter ?? '']),
    [
      ['category', '', ''],
      ['com_glideapp_servicecatalog_veditor', 'formatter', veditorId],
      ['inline_checklist_macro', 'formatter', checklistId],
      ['activity.xml', 'formatter', activityId],
      ['number', '', ''],
    ],
  );

  // Ambiguous name (matches both a dictionary field and an active formatter) refuses with zero writes.
  const ambig = fixture({
    formatters: [{ sys_id: id(34), formatter: 'category', table: 'incident', active: 'true' }],
    sections: [{ sys_id: id(10), name: 'incident', caption: '', view: 'Default view', sys_scope: { value: 'global', display_value: 'Global' } }],
  });
  await assert.rejects(
    () => formsSet({ table: 'incident', fields: 'number,category', section: '', view: 'Default view', yes: true }, ambig.app),
    err => err.code === 'ambiguous' && /category/.test(err.message),
  );
  assert.equal(ambig.writes.length, 0);

  // Inactive formatters and unknown names refuse with zero writes.
  const bad = fixture({
    formatters: [{ sys_id: id(33), formatter: 'inactive_macro', table: 'task', active: 'false' }],
    sections: [{ sys_id: id(10), name: 'incident', caption: '', view: 'Default view', sys_scope: { value: 'global', display_value: 'Global' } }],
  });
  await assert.rejects(
    () => formsSet({ table: 'incident', fields: 'number,inactive_macro,not_a_field', section: '', view: 'Default view', yes: true }, bad.app),
    err => /inactive_macro/.test(err.message) && /not_a_field/.test(err.message),
  );
  assert.equal(bad.writes.length, 0);
});

test('a capture whose XML has the right elements in the wrong order exits 1', async () => {
  const { app } = fixture({ mutatePayload: kids => kids.slice().reverse().map((k, i) => ({ ...k, position: String(i) })) });
  await listsSet({ table: 'incident', fields: 'number,category', view: 'Default view', yes: true }, app);
  const { data } = app.lastOk;
  assert.equal(process.exitCode, 1);
  assert.equal(data.capture.captured, null);
  assert.match(data.capture.error, /order|position|element/i);
});

test('a substring match is not proof: phone_number does not satisfy number', async () => {
  const { app } = fixture({ mutatePayload: () => [{ table: 'sys_ui_list_element', element: 'phone_number', type: '', position: '0', sys_id: id(80) }] });
  await listsSet({ table: 'incident', fields: 'number', view: 'Default view', yes: true }, app);
  const { data } = app.lastOk;
  assert.equal(process.exitCode, 1);
  assert.equal(data.capture.captured, null);
});

test('a same-state rerun passes', async () => {
  const { app } = fixture();
  await listsSet({ table: 'incident', fields: 'number,category', view: 'Default view', yes: true }, app);
  assert.equal(process.exitCode ?? 0, 0, app.lastOk.opts.summary);
  assert.equal(app.lastOk.data.capture.captured, true);
  await listsSet({ table: 'incident', fields: 'number,category', view: 'Default view', yes: true }, app);
  assert.equal(process.exitCode, 0, app.lastOk.opts.summary);
  assert.equal(app.lastOk.data.capture.captured, true);
});

test('the capture script refuses when the session update set is not the intended one', async () => {
  const { app, store } = fixture({
    sessionSet: OTHER,
    updates: [{ sys_id: id(71), name: 'sys_ui_list_incident_null', update_set: OTHER, sys_mod_count: '2', sys_updated_on: '2025-01-01 00:00:00', payload: '<record_update/>' }],
  });
  await listsSet({ table: 'incident', fields: 'number', view: 'Default view', yes: true }, app);
  const { data } = app.lastOk;
  assert.equal(process.exitCode, 1);
  assert.equal(data.capture.captured, null);
  assert.match(data.capture.error, /update set/);
  const foreign = store.sys_update_xml.find(r => r.sys_id === id(71));
  assert.equal(foreign.update_set, OTHER, 'no cross-set move');
  assert.equal(foreign.payload, '<record_update/>');
});

test('an effective set that differs from the intended set refuses before writing or capturing', async () => {
  const { app, writes, scripts } = fixture({ effectiveSet: OTHER });
  await assert.rejects(listsSet({ table: 'incident', fields: 'number', view: 'Default view', yes: true }, app), /effective|session|update set/i);
  assert.equal(writes.length, 0);
  assert.equal(scripts.length, 0);
});

test('a capture that cannot be read before the write refuses and writes nothing', async () => {
  const { app, writes, scripts } = fixture({
    lists: [{ sys_id: id(60), name: 'incident', view: 'Default view', sys_scope: { value: 'global', display_value: 'Global' } }],
    listElements: [{ sys_id: id(61), list_id: id(60), element: 'number', type: '', position: '0' }],
  });
  const base = app.sdk.listStrict;
  app.sdk.listStrict = async (table, params) => (table === 'sys_update_xml' ? Promise.reject(new Error('HTTP 403 denied')) : base(table, params));
  await assert.rejects(listsSet({ table: 'incident', fields: 'category', view: 'Default view', yes: true }, app), /update set "keys" before writing: HTTP 403 denied\. No layout was written\./);
  assert.equal(writes.length, 0);
  assert.equal(scripts.length, 0);
});

test('a capture whose post-read is denied exits 1', async () => {
  const { app } = fixture({ denyAfterScript: true });
  await listsSet({ table: 'incident', fields: 'number', view: 'Default view', yes: true }, app);
  assert.equal(process.exitCode, 1);
  assert.equal(app.lastOk.data.capture.captured, null);
  assert.match(app.lastOk.data.capture.error, /403/);
});

test('a --yes write with no selected update set refuses before writing', async () => {
  const { app, writes, scripts } = fixture();
  app.mutationContext = undefined;
  await assert.rejects(listsSet({ table: 'incident', fields: 'number', view: 'Default view', yes: true }, app), /No update set is selected.*No layout was written\./);
  assert.equal(writes.length, 0);
  assert.equal(scripts.length, 0);
});

test('a preview says the write is captured and reads or writes nothing', async () => {
  const { app, reads, writes, scripts } = fixture();
  await listsSet({ table: 'incident', fields: 'number', view: 'Default view', yes: false }, app);
  assert.equal(writes.length, 0);
  assert.equal(scripts.length, 0);
  assert.equal(reads.filter(r => r.table === 'sys_update_xml').length, 0);
  assert.equal(app.lastOk.data.dry_run, true);
  assert.match(app.lastOk.data.capture_note, /update set "keys".*GlideUpdateManager2/);
});
