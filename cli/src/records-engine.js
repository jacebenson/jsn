// In-process CRUD transport shared by generic and specialized commands.
// Policy (confirmation, scope, payload and output shape) stays with callers.
import { resolveRecord, unwrapSysId } from './resolve-record.js';
import { errNoRecord, errUsage } from './errors.js';
import { tableReadParams } from './table-read-params.js';

export function displayValue(mode, fallback = 'all') {
  if (mode === undefined) return fallback;
  const values = { raw: 'false', display: 'true', both: 'all' };
  if (!Object.hasOwn(values, mode)) throw errUsage('display-values must be raw, display or both');
  return values[mode];
}

const DATE_TIME = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/;
const clock = text => /\d{1,2}:\d{2}:\d{2}/.exec(text)?.[0].padStart(8, '0');
const utcMinutes = text => Date.parse(`${text.replace(' ', 'T')}Z`) / 60000;
const utcOffset = minutes => `UTC${minutes < 0 ? '-' : '+'}${String(Math.floor(Math.abs(minutes) / 60)).padStart(2, '0')}:${String(Math.abs(minutes) % 60).padStart(2, '0')}`;

// Rows read with display values 'all' carry the raw UTC value beside the display value in the user's zone, so the offset costs no request.
// shortcut: a UTC user with a 12-hour time format reads as not UTC in the afternoon; parse AM/PM if that user turns up.
export function zoneWarnings(rows, utc = 'Pass --display-values raw for UTC.') {
  const fields = new Set(), offsets = new Set();
  for (const row of rows) for (const [field, cell] of Object.entries(row || {})) {
    const value = cell?.value, shown = cell?.display_value;
    if (!DATE_TIME.test(value) || typeof shown !== 'string' || !clock(shown) || clock(shown) === clock(value)) continue;
    fields.add(field);
    if (DATE_TIME.test(shown)) offsets.add(utcMinutes(shown) - utcMinutes(value));
  }
  if (!fields.size) return [];
  return [`Date-times (${[...fields].join(', ')}) are display values in the user's time zone${offsets.size ? ` (${[...offsets].map(utcOffset).join(', ')})` : ''}, not UTC. ${utc}`];
}

// Rows tied on every sort key can come back in a different order on each page, so one repeats and another is skipped.
// A sorted query ends on sys_id in its last key's direction, so an index on that key can still serve the sort; an unsorted one is left as the instance orders it.
export function sysIdTieBreak(query = '') {
  const keys = [...query.matchAll(/(?:^|(?<!\^)(?:\^\^)*\^)ORDERBY(DESC)?([^^]*)/g)]; // ^^ is a literal caret, so only an odd run of carets starts a clause
  if (!keys.length || keys.some(k => k[2] === 'sys_id')) return query;
  return `${query.replace(/\^+$/, r => r.length % 2 ? r.slice(1) : r)}^ORDERBY${keys.at(-1)[1] || ''}sys_id`;
}

export function recordListParams({ limit, offset, query, fields, displayValue: representation = 'all' } = {}) {
  const params = new URLSearchParams({ sysparm_display_value: representation });
  if (limit !== undefined) params.set('sysparm_limit', String(limit));
  if (offset !== undefined) params.set('sysparm_offset', String(offset));
  if (query) params.set('sysparm_query', query);
  if (fields) params.set('sysparm_fields', Array.isArray(fields) ? fields.join(',') : fields);
  return params;
}

export function listRecords(sdk, { table, params, displayValues, responseMetadata, ...options }) {
  const query = tableReadParams(params || recordListParams(options), sdk);
  if (displayValues !== undefined) query.set('sysparm_display_value', displayValue(displayValues));
  return responseMetadata ? sdk.list(table, query, { responseMetadata }) : sdk.list(table, query);
}

export function getRecord(sdk, options) {
  return resolveRecord(sdk, { ...options, displayValue: displayValue(options.displayValues, options.displayValue || 'all') });
}

// These print the record the write sent back, so no record back is an error. A caller
// that judges a write by reading it back calls sdk.create/update directly and gets null.
export async function createRecord(sdk, { table, data }) {
  const record = await sdk.create(table, data);
  if (!record) throw errNoRecord(`the create on ${table}`);
  return record;
}

function mutationId(record) {
  const id = unwrapSysId(record);
  if (!id) throw errUsage('The matched record has no readable sys_id; check field ACLs before retrying.');
  return id;
}

export async function updateRecord(sdk, { table, data, record, ...lookup }) {
  const resolved = record || await getRecord(sdk, { table, ...lookup });
  const id = mutationId(resolved);
  const updated = await sdk.update(table, id, data);
  if (!updated) throw errNoRecord(`the update of ${table} ${id}`);
  return updated;
}

export async function deleteRecord(sdk, { table, record, ...lookup }) {
  const resolved = record || await getRecord(sdk, { table, ...lookup });
  const id = mutationId(resolved);
  await sdk.delete(table, id);
  return id;
}

export function recordOptions(y, display = true) {
  const command = y.option('identifier-field', { type: 'string', describe: 'Exact field for disambiguation (sys_id, number, name, etc); no human-field partial matches' });
  return display ? command.option('display-values', { type: 'string', choices: ['raw', 'display', 'both'], describe: 'Reference values: raw, display or both; omitted preserves existing output' }) : command;
}
