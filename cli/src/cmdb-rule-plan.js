// Plan a change to CMDB rule rows from an edited JSON file: check the file and compare it with what is stored. Nothing here writes; cmdb-rule-write.js does.
// A family describes its tables in a spec ({ kind, table, parent, fields, defaults, required, max, title }) and checks its own rules.
// `parent` is the column that ties a row to the rule or class it belongs to, and `max` the length of a text column.
import fs from 'node:fs';
import { boundedReads } from './bounded-reads.js';
import { NAME, raw, read, requireFields, unique } from './cmdb-reconcile-preview.js';
import { durationText, secondsOf } from './cmdb-reconciliation.js';
import { AppError, CodeAPI, CodeUsage, errUsage, errUsageHint } from './errors.js';
import { readWriteContext } from './intended-context.js';
import { needsApproval, selectionProblems } from './mutation-context.js';
import { readTableMetadata, resolveField } from './query-metadata.js';
import { validateEncodedQuery } from './query-validate.js';

const MAX_FILE_BYTES = 1024 * 1024;
const MAX_FILE_ROWS = 200;
const MAX_ROWS = 2000;
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
export const names = value => unique((Array.isArray(value) ? value : raw(value).split(',')).map(name => String(name).trim()).filter(Boolean));
// The platform appends ^EQ to a stored condition.
const plain = value => raw(value).trim().replace(/(\^EQ)+$/, '');

// Each type: file value to stored text (null when it does not fit), stored text to a file value, what to ask for, and the column length.
const TYPES = {
  text: { store: value => (typeof value === 'string' ? value.trim() : null), show: value => value, wants: 'text', same: (x, y) => x.trim() === y.trim() },
  condition: { store: value => (typeof value === 'string' ? value.trim() : null), show: value => value, wants: 'an encoded query', max: 1000, same: (x, y) => plain(x) === plain(y) },
  boolean: { store: value => (['true', 'false'].includes(String(value)) ? String(value) : null), show: value => value === 'true', wants: 'true or false', same: (x, y) => (x === 'true') === (y === 'true') },
  integer: { store: value => (value === '' ? '' : /^-?\d{1,9}$/.test(String(value)) ? String(Number(value)) : null), show: value => (value === '' ? null : Number(value)), wants: 'a whole number', same: (x, y) => (x === '' || y === '' ? x === y : Number(x) === Number(y)) },
  list: { store: value => (typeof value === 'string' || (Array.isArray(value) && value.every(name => typeof name === 'string')) ? names(value).join(',') : null), show: names, wants: 'a list of column names', max: 512, same: (x, y) => names(x).join() === names(y).join() },
};
// A Duration column is stored as a date counted from 1970-01-01.
const PERIOD = /^(?:(\d{1,5})d)?\s*(?:(\d{1,6})h)?\s*(?:(\d{1,7})m)?\s*(?:(\d{1,8})s)?$/;
TYPES.duration = { wants: 'a period such as 7d, 12h, 1d 12h or 0', show: value => (secondsOf(value) === null ? null : durationText(secondsOf(value))), say: value => durationText(secondsOf(value)), same: (x, y) => secondsOf(x) === secondsOf(y),
  store: value => {
    if (value === '') return '';
    const text = String(value).trim(), parts = text === '0' ? [0, 0, 0, 0, 0] : text && PERIOD.exec(text);
    return parts ? new Date([86400, 3600, 60, 1].reduce((sum, unit, i) => sum + unit * Number(parts[i + 1] || 0), 0) * 1000).toISOString().slice(0, 19).replace('T', ' ') : null;
  } };
export const say = (type, value) => JSON.stringify((TYPES[type]?.say || (text => text))(value));
export const same = (type, x, y) => (TYPES[type].same || ((a, b) => a === b))(x, y);

export function loadRuleFile(path) {
  let text;
  try {
    const stat = fs.statSync(path);
    if (!stat.isFile()) throw new Error('not a regular file');
    if (stat.size > MAX_FILE_BYTES) throw new Error(`larger than ${MAX_FILE_BYTES} bytes`);
    text = fs.readFileSync(path, 'utf8');
  } catch (error) { throw errUsage(`Cannot read ${path}: ${error.code === 'ENOENT' ? 'no such file' : error.message}.`); }
  let file;
  try { file = JSON.parse(text); } catch (error) { throw errUsage(`${path} is not valid JSON: ${error.message}`); }
  // A saved --json answer of the export carries the definition under "data".
  if (isObject(file) && file.ok === true && isObject(file.data)) file = file.data;
  // A saved answer of the remove carries what it deleted.
  if (isObject(file) && file.action === 'remove' && isObject(file.removed)) file = file.removed;
  if (!isObject(file)) throw errUsage(`${path} must hold one JSON object, as the export writes it.`);
  return file;
}

/** The class a file names, and no unknown top-level key. Everything else needs the class, so this stops at once. */
export function fileClass(file, keys) {
  if (typeof file.class !== 'string' || !NAME.test(file.class)) throw errUsage('The file must name its CI class, for example "class": "cmdb_ci_linux_server".');
  const extra = Object.keys(file).filter(key => key !== 'class' && !keys.includes(key));
  if (extra.length) throw errUsageHint(`The file has unknown key(s): ${extra.join(', ')}.`, `It may hold: class, ${keys.join(', ')}.`);
  return file.class.toLowerCase();
}

export function fileRow(spec, given, where, problems) {
  if (!isObject(given)) { problems.push(`${where} must be an object.`); return { where, sys_id: null, values: {}, invalid: Object.keys(spec.fields) }; }
  const values = {}, invalid = [];
  for (const [key, value] of Object.entries(given)) {
    if (key === 'sys_id') continue;
    const type = Object.hasOwn(spec.fields, key) ? spec.fields[key] : null;
    if (!type) { problems.push(`${where} has an unknown key "${key}". It may hold: sys_id, ${Object.keys(spec.fields).join(', ')}.`); continue; }
    const stored = TYPES[type].store(value === null && type !== 'boolean' ? '' : value);
    if (stored === null) { invalid.push(key); problems.push(`${where}: ${key} must be ${TYPES[type].wants}, not ${JSON.stringify(value)}.`); } else values[key] = stored;
  }
  return { where, sys_id: given.sys_id ? String(given.sys_id) : null, values, invalid };
}

export function fileRows(spec, given, key, problems) {
  if (given === undefined) return [];
  if (!Array.isArray(given)) { problems.push(`"${key}" must be a list.`); return []; }
  if (given.length > MAX_FILE_ROWS) throw errUsage(`"${key}" holds ${given.length} rows; at most ${MAX_FILE_ROWS} are taken from one file.`);
  return given.map((row, i) => fileRow(spec, row, `${key}[${i}]${isObject(row) && row[spec.mark] !== undefined ? ` (${spec.mark} ${row[spec.mark]})` : ''}`, problems));
}

export async function storedRows(sdk, spec, query) {
  const fields = ['sys_id', 'sys_scope', ...(spec.parent ? [spec.parent] : []), ...Object.keys(spec.fields)];
  return requireFields(spec.table, await read(sdk, spec.table, query, fields, MAX_ROWS), fields).map(row => ({
    sys_id: raw(row.sys_id), scope: raw(row.sys_scope), values: Object.fromEntries(Object.keys(spec.fields).map(key => [key, raw(row[key])])) }));
}

export const toFileRow = (spec, row, { ids = true } = {}) => ({ ...(ids ? { sys_id: row.sys_id } : {}), ...Object.fromEntries(Object.entries(spec.fields).map(([key, type]) => [key, TYPES[type].show(row.values[key])])) });

/**
 * Compare a file's rows with the stored ones. A key the file leaves out keeps its stored value; a stored row the file leaves out is
 * kept unless deleteMissing. `rows` is the result of the change, each with the names of its `edited` columns; `changes` is what to write.
 */
export function compareRows(spec, stored, wanted, { deleteMissing = false, problems }) {
  const known = new Map(stored.map(row => [row.sys_id, row])), used = new Set(), rows = [], changes = [];
  for (const row of wanted) {
    const before = row.sys_id && known.get(row.sys_id);
    if (row.sys_id && !before) { problems.push(`${row.where}: no ${spec.kind} ${row.sys_id} is stored for this class. Remove the sys_id to add the row as new, or export again.`); continue; }
    if (row.sys_id && used.has(row.sys_id)) { problems.push(`${row.where}: sys_id ${row.sys_id} is in the file twice.`); continue; }
    used.add(row.sys_id);
    const values = { ...(before ? before.values : spec.defaults), ...row.values };
    const twin = !before && !row.invalid.length && stored.find(item => Object.keys(spec.fields).every(key => values[key] !== undefined && same(spec.fields[key], item.values[key], values[key])));
    if (twin) { problems.push(`${row.where}: this ${spec.kind} is stored already. Give it "sys_id": "${twin.sys_id}", or leave it out.`); continue; }
    const fields = Object.fromEntries(Object.keys(spec.fields).filter(key => (before ? !same(spec.fields[key], before.values[key], values[key]) : values[key] !== undefined)).map(key => [key, values[key]]));
    const changed = !before || Object.keys(fields).length > 0;
    if (changed) for (const key of spec.required) if (!values[key] && (!before || Object.hasOwn(fields, key)) && !row.invalid.includes(key)) problems.push(`${row.where} needs ${key}.`);
    for (const [key, value] of Object.entries(fields)) {
      const max = spec.max?.[key] || TYPES[spec.fields[key]].max;
      if (max && value.length > max) problems.push(`${row.where}: ${key} is ${value.length} characters long, and the column holds ${max}.`);
    }
    rows.push({ ...row, values, changed, added: !before, edited: Object.keys(fields) });
    if (!before) changes.push({ op: 'insert', kind: spec.kind, table: spec.table, change: `+ ${spec.kind} ${spec.title(values)}`, fields });
    else if (changed) changes.push({ op: 'update', kind: spec.kind, table: spec.table, sys_id: row.sys_id, change: `~ ${spec.kind} ${spec.title(before.values)}: ${Object.keys(fields).map(key => `${key} ${say(spec.fields[key], before.values[key])} -> ${say(spec.fields[key], fields[key])}`).join(', ')}`,
      fields, from: Object.fromEntries(Object.keys(fields).map(key => [key, before.values[key]])) });
  }
  const missing = stored.filter(row => !used.has(row.sys_id));
  if (deleteMissing) changes.push(...missing.map(row => deletion(spec, row)));
  else rows.push(...missing.map(row => ({ where: `the stored ${spec.kind} ${spec.title(row.values)}`, sys_id: row.sys_id, values: row.values, invalid: [], changed: false, added: false, edited: [] })));
  return { rows, changes, kept: deleteMissing ? [] : missing.map(row => ({ kind: spec.kind, sys_id: row.sys_id, row: spec.title(row.values) })) };
}

export const deletion = (spec, row) => ({ op: 'delete', kind: spec.kind, table: spec.table, sys_id: row.sys_id, change: `- ${spec.kind} ${spec.title(row.values)}`, from: { ...row.values } });

/** Every problem at once, so one round of edits can fix them all. */
export function refuseProblems(problems) {
  const found = unique(problems);
  if (found.length) throw Object.assign(new AppError(CodeUsage, `${found.length} problem(s) in the file. Nothing was written.\n${found.map(text => `- ${text}`).join('\n')}`, 'Fix them in the file, then plan again.'), { problems: found });
}

/** Column and condition checks against sys_dictionary, one metadata read per table. */
export function columnChecks(sdk, problems, warnings) {
  const tables = new Map();
  const load = async table => { if (!tables.has(table)) tables.set(table, await readTableMetadata(sdk, table)); return tables.get(table); };
  // The condition checker takes a cache; this one holds what was read for this plan, so nothing older than the plan decides it.
  const cache = { get: table => (tables.has(table) ? { payload: tables.get(table) } : null), set: (table, metadata) => tables.set(table, metadata), refresh: () => {} };
  // Hidden dictionary rows are the only gap: a column that is found is still good.
  const usable = metadata => metadata.state === 'observed' || Boolean(metadata.hidden);
  return {
    preload: wanted => boundedReads(unique(wanted.filter(table => NAME.test(table))), load),
    async table(where, table) {
      const metadata = NAME.test(table) ? await load(table) : { state: 'invalid', reason: 'that is not a table name' };
      if (usable(metadata)) return metadata;
      // The table is there, or the read itself failed: that says nothing about the file.
      if (metadata.state === 'unavailable' || metadata.hierarchy?.length) throw new AppError(CodeAPI, `The columns of table ${table} could not be read: ${metadata.reason || metadata.state}.`, 'The file cannot be checked without them, and nothing was written. Try again, or use a user who can read sys_db_object and sys_dictionary.');
      problems.push(`${where}: the columns of table ${table} cannot be checked: ${metadata.reason || metadata.state}.${metadata.suggestions?.length ? ` Did you mean ${metadata.suggestions.join(', ')}?` : ''}`);
      return null;
    },
    columns(where, key, metadata, columns) {
      for (const column of columns) {
        if (column.includes('.')) problems.push(`${where}: ${key} takes columns of ${metadata.table} itself, not the dot-walked ${column}.`);
        else if (!resolveField(metadata, metadata.table, column)) problems.push(`${where}: ${metadata.table} has no column ${column} (${key})${metadata.hidden ? ` that you can read; ${metadata.hidden} of its dictionary rows are hidden from you` : ''}.`);
      }
    },
    async condition(where, table, query) {
      if (!plain(query)) return;
      const checked = await validateEncodedQuery({ sdk, table, query: plain(query), cache });
      const wrong = checked.diagnostics.filter(item => item.severity === 'error' || ['unknown_field', 'text_search'].includes(item.code));
      if (wrong.length) problems.push(...wrong.map(item => `${where}: condition on ${table}: ${item.message}`));
      else if (checked.state !== 'valid') warnings.push(`${where}: its condition could not be checked in full (${checked.diagnostics[0]?.message || checked.state}).`);
    },
  };
}

/** Where a write would go now. A plan still answers when the selection cannot be read. */
export async function readTarget(sdk, scopes, warnings) {
  let context;
  try { context = await readWriteContext(sdk); } catch (error) { warnings.push(`The selected scope and update set could not be read, so where this would be saved is unknown: ${error.message}`); return null; }
  warnings.push(...selectionProblems(context), ...(needsApproval(context) ? ['The selected update set is Default in Global. Select a dedicated update set first.'] : []));
  if (scopes.length > 1) warnings.push('These rows belong to more than one application, so no selected scope can write them all. Change them in CI Class Manager.');
  else if (scopes.some(scope => scope !== context.application_id)) warnings.push(`What would change belongs to another application than the selected scope ${context.scope}, so the write would be refused. Select that application first.`);
  return { scope: context.scope, update_set: context.update_set.name };
}

export function formatPlan(data, formatView) {
  const lines = data.changes.map(change => `  ${change.change}${change.status && change.status !== 'done' ? `  [${change.status}: ${change.error}]` : ''}`);
  if (data.kept?.length) lines.push('', `Not in the file, and kept (--delete-missing removes rows missing from a list the file holds): ${data.kept.map(row => `${row.kind} ${row.row}`).join('; ')}`);
  if (data.not_tried?.length) lines.push('', 'Not tried:', ...data.not_tried.map(change => `  ${change}`));
  if (data.restore?.length) lines.push('', 'To put back what was written:', ...data.restore.map(command => `  ${command}`));
  if (data.warnings?.length) lines.push('', ...data.warnings.map(text => `Warning: ${text}`));
  if (data.target) lines.push('', `Scope ${data.target.scope}; update set ${data.target.update_set}`);
  if (data.after) lines.push('', data.action === 'none' ? 'The class uses' : 'Afterwards', formatView(data.after));
  // After the delete this is the only copy, and the styled view would not show it otherwise.
  if (data.removed && 'verified' in data) lines.push('', 'What was deleted, as a file that apply takes:', JSON.stringify(data.removed, null, 2));
  return lines.join('\n').replace(/^\n+/, '');
}
