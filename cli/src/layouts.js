// Layout writes shared by `forms set` and `lists set`: resolve a view, check
// every name against the dictionary through the table hierarchy before the
// first write, and replace one layout's ordered element rows. Form Designer and
// the list slushbucket also save a layout by replacing its element rows; new
// rows go in first so a failed insert leaves the old layout whole.
import process from 'node:process';
import { SaxesParser } from 'saxes';
import { readEffectiveUpdateSet } from './context.js';
import { quoteShellArg } from './helpers.js';
import { errAmbiguous, errNotFoundHint, errUsage, errUsageHint } from './errors.js';
import { rawFieldValue as raw } from './query-parse.js';
import { loadHierarchy, tableName } from './table-behavior.js';

export const SPLITS = ['.begin_split', '.split', '.end_split'];
// What forms set writes: a field (no type), a split, a formatter. Annotations, embedded lists and charts it cannot name.
export const FORM_ELEMENT_TYPES = ['', ...SPLITS, 'formatter'];
const SEGMENT = /^[A-Za-z_][A-Za-z0-9_]*$/;
const CAP = 1000;

const read = (sdk, table, query, fields, limit = CAP + 1) => sdk.listStrict(table, new URLSearchParams({
  sysparm_query: query, sysparm_fields: fields, sysparm_limit: String(limit), sysparm_display_value: 'false',
}));

export function layoutTable(value) {
  const table = tableName(value);
  if (!table) throw errUsage('<table> takes a table name, for example incident.');
  return table;
}

export function parseFields(value) {
  const names = String(value ?? '').split(',').map(name => name.trim()).filter(Boolean);
  if (!names.length) throw errUsage('--fields takes a comma-separated list of field names. No layout was written.');
  const repeated = names.filter((name, index) => !SPLITS.includes(name) && names.indexOf(name) !== index);
  if (repeated.length) throw errUsage(`${[...new Set(repeated)].join(', ')} appears more than once in --fields. No layout was written.`);
  return names;
}

/** A view by sys_id, then name, then title; the default view's sys_id is "Default view" and its name is empty. */
export async function resolveView(sdk, view) {
  const rows = await sdk.listStrict('sys_ui_view', new URLSearchParams({
    sysparm_limit: '10', sysparm_fields: 'sys_id,name,title', sysparm_query: `sys_id=${view}^ORname=${view}^ORtitle=${view}`,
  }));
  const text = (row, field) => String(raw(row?.[field]) ?? '');
  const matches = ['sys_id', 'name', 'title'].map(f => rows.filter(r => text(r, f) === view)).find(m => m.length) || [];
  if (matches.length > 1) throw errAmbiguous('view', matches.map(r => text(r, 'name')));
  if (!matches.length || !text(matches[0], 'sys_id')) throw errNotFoundHint('view', view, 'See view names and titles with: jsn views list');
  return { sys_id: text(matches[0], 'sys_id'), name: text(matches[0], 'name'), title: text(matches[0], 'title') };
}

/**
 * Each name as an element row: a field on the table or one it extends, a
 * dot-walk whose every hop but the last is a reference, or (forms only) a
 * split marker or an active formatter. Unknown names are refused together.
 */
export async function checkNames(sdk, table, names, { form = false } = {}) {
  const chains = new Map();
  const chain = async t => {
    if (!chains.has(t)) chains.set(t, (await loadHierarchy(sdk, t)).map(node => node.name));
    return chains.get(t);
  };
  const columns = new Map();
  const lookup = async (t, elements) => {
    const tables = await chain(t);
    const wanted = elements.filter(e => SEGMENT.test(e) && !columns.has(`${t}.${e}`));
    if (wanted.length) {
      const rows = await read(sdk, 'sys_dictionary', `nameIN${tables.join(',')}^elementIN${wanted.join(',')}`, 'name,element,internal_type,reference');
      for (const element of wanted) {
        const owners = rows.filter(row => raw(row.element) === element);
        const row = tables.map(name => owners.find(o => raw(o.name) === name)).find(Boolean);
        columns.set(`${t}.${element}`, row ? { reference: raw(row.reference) } : null);
      }
    }
    return elements.map(e => columns.get(`${t}.${e}`) ?? null);
  };
  const candidates = names.filter(name => !SPLITS.includes(name));
  const unknown = form ? [] : names.filter(name => SPLITS.includes(name));
  const validFields = new Set();
  await lookup(table, candidates.map(name => name.split('.')[0]));
  for (const name of candidates) {
    let t = table;
    const segments = name.split('.');
    let ok = true;
    for (const [index, segment] of segments.entries()) {
      const [column] = await lookup(t, [segment]);
      const last = index === segments.length - 1;
      if (!column || (!last && !tableName(column.reference))) { ok = false; break; }
      t = column.reference;
    }
    if (ok) validFields.add(name);
  }
  const formatterIds = new Map();
  if (form && candidates.length) {
    const tables = [...await chain(table), 'global'];
    const rows = await read(sdk, 'sys_ui_formatter', `formatterIN${candidates.join(',')}^active=true^tableIN${tables.join(',')}`, 'sys_id,formatter,table');
    for (const name of candidates) {
      const nearest = tables.map(t => rows.filter(row => raw(row.formatter) === name && raw(row.table) === t)).find(found => found.length) || [];
      if (nearest.length > 1) throw errAmbiguous(`formatter ${name}`, nearest.map(row => raw(row.sys_id)));
      if (nearest.length) formatterIds.set(name, raw(nearest[0].sys_id));
    }
  }
  for (const name of candidates) {
    const isField = validFields.has(name);
    const isFormatter = formatterIds.has(name);
    if (isField && isFormatter) throw errAmbiguous(`element ${name}`, [`field ${table}.${name}`, `formatter ${formatterIds.get(name)}`]);
    if (!isField && !isFormatter) unknown.push(name);
  }
  if (unknown.length) {
    throw errUsageHint(`Not a field of ${table} or a table it extends${form ? ', a split or an active formatter' : ''}: ${unknown.join(', ')}. No layout was written.`,
      `See the fields with: jsn columns list --table ${table}${form ? '. Splits are .begin_split, .split and .end_split; formatters are named as sys_ui_formatter stores them, for example activity.xml' : ''}`);
  }
  return names.map(name => SPLITS.includes(name) ? { element: name, type: name }
    : formatterIds.has(name) ? { element: name, type: 'formatter', sys_ui_formatter: formatterIds.get(name) } : { element: name });
}

/** One layout's element rows in order, refused when the read is capped. */
export async function readElements(sdk, table, parentField, parentId) {
  const rows = await read(sdk, table, `${parentField}=${parentId}^ORDERBYposition`, 'sys_id,element,type,sys_ui_formatter,position');
  if (rows.length > CAP) throw errUsage(`${table} has more than ${CAP} rows for this layout; refusing to replace it.`);
  return rows.map(row => ({
    sys_id: raw(row.sys_id),
    element: raw(row.element),
    type: raw(row.type),
    sys_ui_formatter: raw(row.sys_ui_formatter),
    position: Number(raw(row.position)) || 0,
  })).sort((a, b) => a.position - b.position);
}

/**
 * Insert the new rows, delete the old ones only when every insert landed (else
 * take the inserted ones out again), then read the layout back. Anything short of the exact order asked for exits 1.
 */
export async function replaceElements(sdk, { table, parentField, parentId, old, rows }) {
  const inserted = [];
  const deleted = [];
  const failed = [];
  for (const [position, row] of rows.entries()) {
    try {
      const sysId = raw((await sdk.create(table, { [parentField]: parentId, ...row, position }))?.sys_id);
      if (!sysId) throw new Error('the created row came back without a sys_id');
      inserted.push({ sys_id: sysId, element: row.element });
    } catch (error) { failed.push({ element: row.element, error: error.message || String(error) }); break; }
  }
  // A half-written layout would show beside the old one, so the rows that landed come out again.
  const rolledBack = [];
  if (failed.length) {
    for (const row of inserted) {
      try { await sdk.delete(table, row.sys_id); rolledBack.push(row.sys_id); }
      catch (error) { failed.push({ sys_id: row.sys_id, element: row.element, error: `rollback: ${error.message || String(error)}` }); }
    }
  } else {
    for (const row of old) {
      try { await sdk.delete(table, row.sys_id); deleted.push(row.sys_id); }
      catch (error) { failed.push({ sys_id: row.sys_id, element: row.element, error: error.message || String(error) }); }
    }
  }
  let readback = null;
  let readbackRows = null;
  let verificationError;
  try {
    readbackRows = await readElements(sdk, table, parentField, parentId);
    readback = readbackRows.map(row => row.element);
  } catch (error) { verificationError = error.message || String(error); }
  const matches = Array.isArray(readbackRows) && readbackRows.length === rows.length && readbackRows.every((got, i) => {
    const want = rows[i];
    return got.element === (want.element ?? '')
      && got.type === (want.type ?? '')
      && got.sys_ui_formatter === (want.sys_ui_formatter ?? '');
  });
  const verified = !failed.length && matches;
  if (!verified) process.exitCode = 1;
  return { inserted, deleted, ...(rolledBack.length ? { rolled_back: rolledBack } : {}), failed, readback, verified, ...(verificationError ? { verification_error: verificationError } : {}) };
}

export async function readOwn(sdk, table, query, what) {
  const rows = await sdk.listStrict(table, new URLSearchParams({
    sysparm_query: query, sysparm_fields: 'sys_id,caption,position,sys_scope', sysparm_limit: String(CAP + 1), sysparm_display_value: 'all',
  }));
  if (rows.length > CAP) throw errUsage(`More than ${CAP} ${what} rows match; refusing to guess which layout to replace.`);
  return rows;
}

export function single(rows, what) {
  if (rows.length > 1) throw errAmbiguous(what, rows.map(row => raw(row.sys_id)));
  return rows[0] || null;
}

function updateSetOf(app) {
  const context = app.mutationContext;
  return context?.update_set ? { name: context.update_set.name, sys_id: context.update_set.sys_id } : null;
}

/** JSON as a script string literal, safe against quotes, newlines and a closing tag. */
function jsString(value) {
  return JSON.stringify(String(value ?? '')).replace(/</g, '\\u003c');
}

// The reader face lists saveRecord, but its second argument is not a documented contract, and
// saveRecord records into the session's update set. The script refuses unless that session set is
// the intended one, then reads only rows already in that set; it never moves a row from elsewhere.
// It runs after the layout read back, under the same background-script service jsn eval uses.
function captureScript({ table, parentId, parentName, set, elementField, elementParent }) {
  const section = 'sys_ui_section';
  const list = 'sys_ui_list';
  const isList = table === list;
  return `(function () {
  var SET = ${jsString(set.sys_id)};
  var current = typeof gs.getPreference === 'function' ? String(gs.getPreference('sys_update_set') || '') : '';
  if (current !== SET) { gs.info('JSN_CAPTURE_ERROR session update set is ' + (current || '(none)') + ', not ' + SET); return; }
  var setGr = new GlideRecord('sys_update_set');
  if (!setGr.get(SET)) { gs.info('JSN_CAPTURE_ERROR update set not found: ' + SET); return; }
  if (String(setGr.getValue('state')) !== 'in progress') { gs.info('JSN_CAPTURE_ERROR update set not in progress: ' + SET); return; }
  var table = ${isList ? jsString(list) : jsString(section)};
  var parent = new GlideRecord(table);
  if (!parent.get(${jsString(parentId)})) { gs.info('JSN_CAPTURE_ERROR not found: ' + table + ' ' + ${jsString(parentId)}); return; }
  var um = new GlideUpdateManager2();
  var saved = [];
  saved.push({ table: table, sys_id: parent.getUniqueValue(), name: ${jsString(parentName)} });
  um.saveRecord(parent);
  var kids = new GlideRecord(${isList ? jsString('sys_ui_list_element') : jsString('sys_ui_element')});
  kids.addQuery(${isList ? jsString(elementField) : jsString(elementField)}, ${jsString(elementParent)});
  kids.orderBy('position');
  kids.query();
  while (kids.next()) {
    saved.push({ table: kids.getTableName(), sys_id: kids.getUniqueValue(), name: kids.getTableName() + '_' + kids.getUniqueValue() });
    um.saveRecord(kids);
  }
  for (var i = 0; i < saved.length; i++) {
    var entry = saved[i];
    var row = new GlideRecord('sys_update_xml');
    row.addQuery('name', entry.name);
    row.addQuery('update_set', SET);
    row.query();
    if (!row.next()) { gs.info('JSN_CAPTURE_ERROR no update row named ' + entry.name + ' in ' + SET); return; }
    gs.info('JSN_CAPTURE_ROW ' + entry.name + '|' + entry.table + '|' + entry.sys_id + '|' + row.getValue('update_set'));
  }
  gs.info('JSN_CAPTURE_OK');
})();`;
}

/** Parse the platform's update XML: the parent record's sys_id plus its ordered child rows. */
export function parseLayoutPayload(xml, table) {
  const childTable = table === 'sys_ui_list' ? 'sys_ui_list_element' : 'sys_ui_element';
  const parser = new SaxesParser();
  const parentIds = [];
  const children = [];
  const stack = [];
  const tables = [];
  let child = null;
  parser.on('error', error => { throw new Error(`could not parse the update XML: ${error.message}`); });
  parser.on('opentag', tag => {
    stack.push(tag.name);
    if (tag.name === table) tables.push({ sysId: '' });
    if (tag.name === childTable) child = { element: '', type: '', position: '' };
  });
  const text = value => {
    const top = stack.at(-1);
    if (child) { if (['element', 'type', 'position'].includes(top)) child[top] += value; return; }
    if (top === 'sys_id' && tables.length) tables.at(-1).sysId += value;
  };
  parser.on('text', text);
  parser.on('cdata', text);
  parser.on('closetag', tag => {
    if (child && tag.name === childTable) { children.push(child); child = null; }
    if (tag.name === table) { const ctx = tables.pop(); if (ctx?.sysId) parentIds.push(ctx.sysId); }
    stack.pop();
  });
  try { parser.write(xml).close(); }
  catch (error) { throw new Error(`could not parse the update XML: ${error.message || error}`, { cause: error }); }
  return { parentIds, children };
}

// sys_ui_list and sys_ui_section are update_synch_custom: a Table API write to them or their elements is
// not captured on its own. The layout's update name is read before the write (refusing if it cannot be
// read), then captureLayout runs GlideUpdateManager2 for the parent and elements in the selected set
// (refusing if the session set differs) and parses the update XML back. Anything short of the exact
// ordered elements in that set's payload exits 1 and is never reported as success.
async function updateRecord(sdk, table, sysId, setId) {
  const parent = await sdk.get(table, sysId);
  if (!parent) throw new Error(`${table} ${sysId} could not be read`);
  const name = raw(parent.sys_update_name);
  if (!name) throw new Error(`${table} ${sysId} came back without a sys_update_name`);
  const rows = await readUpdateRows(sdk, setId, name);
  return { name, sys_id: sysId, stamp: stampOf(rows) };
}

function stampOf(rows) {
  return rows.map(row => `${raw(row.sys_id)}:${raw(row.sys_mod_count)}:${raw(row.sys_updated_on)}`).sort().join(',');
}

export async function readUpdateRows(sdk, setId, name) {
  return sdk.listStrict('sys_update_xml', new URLSearchParams({
    sysparm_query: `update_set=${setId}^name=${name}`,
    sysparm_fields: 'sys_id,name,update_set,sys_mod_count,sys_updated_on,payload',
    sysparm_limit: '5',
    sysparm_display_value: 'false',
  }));
}

/** Run the capture background script and read the update payloads back from the selected set. */
export async function captureLayout(sdk, { table, parent, elements, set }) {
  const setName = set?.name || set?.sys_id || '(none)';
  if (!set?.sys_id) throw new Error('no update set was selected to capture into');
  if (!sdk.runBackgroundScript) throw new Error('the profile cannot run the background script that captures a layout');
  const parentId = parent.sys_id;
  const parentName = raw(parent.name);
  if (!parentId || !parentName) throw new Error(`the layout's ${table} record has no sys_id or update name`);
  if (sdk.baseURL && typeof sdk.request === 'function') {
    let effective;
    try { effective = await readEffectiveUpdateSet(sdk); }
    catch (error) { throw new Error(`could not verify the session's update set before capturing: ${error.message || String(error)}`, { cause: error }); }
    if (effective.sys_id !== set.sys_id) throw new Error(`the session's update set is "${effective.label || effective.sys_id}", not the selected "${setName}"`);
  }
  const script = captureScript({
    table, parentId, parentName, set,
    elementField: table === 'sys_ui_list' ? 'list_id' : 'sys_ui_section',
    elementParent: parentId,
  });
  const { output } = await sdk.runBackgroundScript(script, '', { finished: /JSN_CAPTURE_OK/ });
  const text = String(output || '');
  const error = /JSN_CAPTURE_ERROR (.*)/.exec(text)?.[1];
  if (error) throw new Error(`the capture background script stopped: ${error.trim()}`);
  if (!/JSN_CAPTURE_OK/.test(text)) throw new Error('the capture background script did not finish');
  const rows = [...text.matchAll(/JSN_CAPTURE_ROW ([^|\n]*)\|([^|\n]*)\|([^|\n]*)\|([^|\n]*)/g)]
    .map(m => ({ name: m[1], table: m[2], sys_id: m[3], update_set: m[4] }));
  if (!rows.length) throw new Error('the capture background script recorded no update rows');
  for (const row of rows) {
    if (row.update_set !== set.sys_id) throw new Error(`captured ${row.name || `${row.table} ${row.sys_id}`} into update set ${row.update_set || '(none)'}, not the selected ${setName}`);
  }
  if (!rows.some(row => row.name === parentName)) throw new Error(`the capture background script did not record ${parentName}`);
  // Read the actual row back through the ordinary transport; the script's report is not the proof.
  const stored = (await readUpdateRows(sdk, set.sys_id, parentName)).find(row => raw(row.name) === parentName);
  if (!stored) throw new Error(`update set "${setName}" has no ${parentName} update row after the capture`);
  if (raw(stored.update_set) !== set.sys_id) throw new Error(`update set "${setName}" has ${parentName} filed under ${raw(stored.update_set) || '(none)'}, not the selected set`);
  const payload = String(raw(stored.payload) ?? '');
  if (!payload) throw new Error(`update set "${setName}" captured ${parentName} with an empty payload`);
  const parsed = parseLayoutPayload(payload, table);
  if (!parsed.parentIds.includes(parentId)) throw new Error(`update set "${setName}" captured ${parentName}, but its XML is not that ${table} record`);
  const expected = elements.filter(Boolean).map(row => ({ element: String(row.element ?? ''), type: String(row.type ?? '') }));
  const actual = parsed.children.slice().sort((a, b) => Number(a.position) - Number(b.position));
  if (actual.length !== expected.length) {
    throw new Error(`update set "${setName}" captured ${actual.length} element(s) for ${parentName}, not the ${expected.length} written`);
  }
  for (const [index, want] of expected.entries()) {
    const got = actual[index];
    if (Number(got.position) !== index) throw new Error(`update set "${setName}" captured ${parentName} out of order: position ${got.position} at index ${index}`);
    if (got.element !== want.element) throw new Error(`update set "${setName}" captured element "${got.element}" at position ${index}, not "${want.element}"`);
    if ((got.type || '') !== want.type) throw new Error(`update set "${setName}" captured ${want.element} with type "${got.type || ''}", not "${want.type}"`);
  }
  return {
    name: parentName,
    sys_id: raw(stored.sys_id),
    stamp: stampOf([stored]),
    elements: expected.map(row => row.element),
  };
}

/**
 * Preview unless --yes; else run `write` (the parent rows, then
 * replaceElements) and report. A parent row that fails is reported with what
 * was created before it, never as success; so is a layout the selected update
 * set did not capture.
 */
export async function previewOrWrite(app, argv, { plan, what, rerun, show, layout, write }) {
  const lines = [`${what}, view ${plan.view}`, `Before: ${plan.before ? plan.before.join(', ') || '(empty)' : '(no layout of its own)'}`, `After:  ${plan.after.join(', ')}`];
  if (plan.creates.length) lines.push(`Creates: ${plan.creates.join(', ')}`);
  if (plan.note) lines.push(plan.note);
  const command = rerun.map(quoteShellArg).join(' ');
  const data = { ...plan, update_set: updateSetOf(app) };
  if (!argv.yes) {
    const capture = data.update_set ? `ServiceNow captures a layout saved in its list or form designer, not a Table API write, so after writing this captures the layout into update set "${data.update_set.name}" with a GlideUpdateManager2 background script, parses the update XML and checks the exact ordered fields, and exits 1 when it cannot.` : '';
    return app.ok({ ...data, dry_run: true, rerun: command, ...(capture ? { capture_note: capture } : {}), _formatted: `Dry run, nothing written.\n${lines.concat(capture || []).join('\n')}\nRerun with --yes to write: ${command}` },
      { summary: `Dry run: would set ${what} to ${plan.after.length} element(s)`, breadcrumbs: [{ action: 'set', cmd: command, description: 'Write this layout' }] });
  }
  const set = data.update_set;
  if (!set) throw errUsage(`No update set is selected, so ${what} cannot be captured. Select one with jsn updatesets set, then retry. No layout was written.`);
  if (set && app.sdk.baseURL && typeof app.sdk.request === 'function') {
    let effective;
    try { effective = await readEffectiveUpdateSet(app.sdk); }
    catch (error) { throw errUsage(`Could not verify the session's update set before writing: ${error.message || String(error)}. No layout was written.`); }
    if (effective.sys_id !== set.sys_id) throw errUsage(`The session's update set is "${effective.label || effective.sys_id}", not the selected "${set.name}". No layout was written.`);
  }
  if (set && layout.sys_id) {
    try { await updateRecord(app.sdk, layout.table, layout.sys_id, set.sys_id); }
    catch (error) { throw errUsage(`Could not read the capture of ${what} in update set "${set.name}" before writing: ${error.message || String(error)}. No layout was written.`); }
  }
  const created = [];
  let result;
  try { result = await write(created); }
  catch (error) {
    process.exitCode = 1;
    return app.ok({ ...data, created, failed: [{ error: error.message || String(error) }], verified: false },
      { summary: `Layout write incomplete for ${what}: ${created.length} parent row(s) created before the failure` });
  }
  let capture;
  if (set && result.verified) {
    const parentId = result.parent?.sys_id || layout.sys_id;
    const expected = layout.elements || plan.after.map(element => ({ element }));
    try {
      const parent = await updateRecord(app.sdk, layout.table, parentId, set.sys_id);
      const after = await captureLayout(app.sdk, { table: layout.table, parent: { sys_id: parent.sys_id, name: parent.name }, elements: expected, set });
      capture = { update_set: set.name, record: after.name, captured: true, elements: after.elements.length };
    } catch (error) { capture = { update_set: set.name, captured: null, error: error.message || String(error) }; }
    if (!capture.captured) process.exitCode = 1;
  }
  const out = { ...data, created, ...result, ...(capture ? { capture } : {}) };
  const missed = capture && !capture.captured;
  const why = !missed ? '' : `its capture in update set "${set.name}" could not be run or verified: ${capture.error}`;
  const status = !result.verified ? `Incomplete or unverified: ${result.failed.length} failed; read back ${result.readback ? result.readback.join(', ') || '(empty)' : 'failed'}`
    : missed ? `Read back, but ${why}.`
      : `Read back and captured into update set "${set.name}"`;
  return app.ok({ ...out, _formatted: `${lines.slice(0, 1).concat(lines.slice(2)).join('\n')}\n${status}` }, {
    summary: !result.verified ? `Layout write incomplete or unverified for ${what}: ${result.inserted.length} inserted, ${result.deleted.length} deleted, ${result.failed.length} failed`
      : missed ? `Layout written and read back but not captured for ${what}: ${why}`
        : `Set ${what} to ${result.readback.length} element(s), read back and captured into update set "${set.name}"`,
    breadcrumbs: [{ action: 'show', cmd: show, description: 'Read the layout back' }],
  });
}
