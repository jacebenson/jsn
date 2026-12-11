// Layout writes shared by `forms set` and `lists set`: resolve a view, check
// every name against the dictionary through the table hierarchy before the
// first write, and replace one layout's ordered element rows. Form Designer and
// the list slushbucket also save a layout by replacing its element rows; new
// rows go in first so a failed insert leaves the old layout whole.
import process from 'node:process';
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
  const formatters = form ? names.filter(name => name.endsWith('.xml')) : [];
  const fields = names.filter(name => !SPLITS.includes(name) && !formatters.includes(name));
  const unknown = names.filter(name => !form && (SPLITS.includes(name) || name.endsWith('.xml')));
  await lookup(table, fields.map(name => name.split('.')[0]));
  for (const name of fields) {
    let t = table;
    const segments = name.split('.');
    for (const [index, segment] of segments.entries()) {
      const [column] = await lookup(t, [segment]);
      const last = index === segments.length - 1;
      if (!column || (!last && !tableName(column.reference))) { unknown.push(name); break; }
      t = column.reference;
    }
  }
  const formatterIds = new Map();
  if (formatters.length) {
    const tables = [...await chain(table), 'global'];
    const rows = await read(sdk, 'sys_ui_formatter', `formatterIN${formatters.join(',')}^active=true^tableIN${tables.join(',')}`, 'sys_id,formatter,table');
    for (const name of formatters) {
      const nearest = tables.map(t => rows.filter(row => raw(row.formatter) === name && raw(row.table) === t)).find(found => found.length) || [];
      if (nearest.length > 1) throw errAmbiguous(`formatter ${name}`, nearest.map(row => raw(row.sys_id)));
      if (nearest.length) formatterIds.set(name, raw(nearest[0].sys_id));
      else unknown.push(name);
    }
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

// sys_ui_list and sys_ui_section are update_synch_custom: the list and form designers save them into an update set,
// and a Table API write to them or their elements is not captured. The layout's update record in the selected set is
// read before and after, so a write that left it missing or unchanged is never reported as success.
async function updateRecord(sdk, table, sysId, setId) {
  const parent = await sdk.get(table, sysId);
  if (!parent) throw new Error(`${table} ${sysId} could not be read`);
  const name = raw(parent.sys_update_name);
  if (!name) throw new Error(`${table} ${sysId} came back without a sys_update_name`);
  const rows = await sdk.listStrict('sys_update_xml', new URLSearchParams({
    sysparm_query: `update_set=${setId}^name=${name}`, sysparm_fields: 'sys_id,sys_mod_count,sys_updated_on', sysparm_limit: '2', sysparm_display_value: 'false',
  }));
  return { name, stamp: rows.map(row => `${raw(row.sys_id)}:${raw(row.sys_mod_count)}:${raw(row.sys_updated_on)}`).sort().join(',') };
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
    const capture = data.update_set ? `ServiceNow captures a layout saved in its list or form designer, not a Table API write, so after writing this checks update set "${data.update_set.name}" and exits 1 when the layout is not there.` : '';
    return app.ok({ ...data, dry_run: true, rerun: command, ...(capture ? { capture_note: capture } : {}), _formatted: `Dry run, nothing written.\n${lines.concat(capture || []).join('\n')}\nRerun with --yes to write: ${command}` },
      { summary: `Dry run: would set ${what} to ${plan.after.length} element(s)`, breadcrumbs: [{ action: 'set', cmd: command, description: 'Write this layout' }] });
  }
  const set = data.update_set;
  let before = '';
  if (set && layout.sys_id) {
    try { before = (await updateRecord(app.sdk, layout.table, layout.sys_id, set.sys_id)).stamp; }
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
    const parent = layout.sys_id || created.find(row => row.table === layout.table)?.sys_id;
    try {
      const after = await updateRecord(app.sdk, layout.table, parent, set.sys_id);
      capture = { update_set: set.name, record: after.name, captured: Boolean(after.stamp) && after.stamp !== before };
    } catch (error) { capture = { update_set: set.name, captured: null, error: error.message || String(error) }; }
    if (!capture.captured) process.exitCode = 1;
  }
  const out = { ...data, created, ...result, ...(capture ? { capture } : {}) };
  const missed = capture && !capture.captured;
  const why = !missed ? '' : capture.captured === null ? `its capture in update set "${set.name}" could not be read: ${capture.error}`
    : `update set "${set.name}" has no new or changed ${capture.record}, so the layout will not move with the set${layout.table === 'sys_ui_section' ? " (a sys_ui_form_sections row there holds the form and its section links, not the section's fields)" : ''}. Only ServiceNow's list and form designers capture a layout; save it there to add it`;
  const status = !result.verified ? `Incomplete or unverified: ${result.failed.length} failed; read back ${result.readback ? result.readback.join(', ') || '(empty)' : 'failed'}`
    : missed ? `Read back, but ${why}.` : 'Read back';
  return app.ok({ ...out, _formatted: `${lines.slice(0, 1).concat(lines.slice(2)).join('\n')}\n${status}` }, {
    summary: !result.verified ? `Layout write incomplete or unverified for ${what}: ${result.inserted.length} inserted, ${result.deleted.length} deleted, ${result.failed.length} failed`
      : missed ? `Layout written and read back but not captured for ${what}: ${why}`
        : `Set ${what} to ${result.readback.length} element(s), read back`,
    breadcrumbs: [{ action: 'show', cmd: show, description: 'Read the layout back' }],
  });
}
