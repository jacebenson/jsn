// A write that names a field the table does not have is accepted by the
// instance and silently ignored: no error, and a command that never compares
// the write back reports success. `-f condition=...` on sys_ui_policy — the
// column is `conditions` — is how a UI policy ends up with no condition at all
// while everyone involved believes it was set.
//
// The check is advisory and runs only on complete metadata. A denied or
// partial dictionary read must never turn a legitimate write into a refusal,
// so an unreadable table produces no opinion rather than a warning. Payload
// shape is different: an empty object or a key that cannot be a field name is
// wrong without asking the instance anything, so it is refused at every
// ingress before the metadata read.
//
// The same read refuses one write outright: a conditions field given its
// display text. jsn's default output shows contract_sla.start_condition as
// "Active = true .and. Priority = 1 - Critical"; the Table API stores that
// prose as the condition, which matches nothing, and the write-back check
// passes because the stored text is what was sent.
import { readTableMetadata, resolveField } from './query-metadata.js';
import { createQueryMetadataCache } from './query-cache.js';
import { metadataIdentity } from './query-validate.js';
import { errUsageHint } from './errors.js';
import { hidePasswords, isPasswordMask } from './password-mask.js';
import { listRecords, recordListParams } from './records-engine.js';
import { carryWrite } from './write-output.js';
import { isSysId, unwrapSysId } from './resolve-record.js';

const FIELD_NAME = /^[a-z][a-z0-9_]*$/i;

/** Field names the table actually has, closest first, for a name that does not. */
export function fieldSuggestions(table, metadata, element) {
  const owners = metadata?.hierarchy?.length ? metadata.hierarchy : [table];
  const names = new Set();
  for (const owner of owners) for (const name of Object.keys(metadata?.fields?.[owner] || {})) names.add(name);
  const target = String(element).toLowerCase();
  const head = target.slice(0, 3);
  return [...names]
    .filter(name => name !== element)
    .filter(name => name.toLowerCase().includes(target) || (head.length > 0 && name.toLowerCase().startsWith(head)))
    .slice(0, 3);
}

// A display condition opens with a capitalised label and a space ("State = Resolved") or joins
// terms with .and. / .or.; an encoded query opens with a lower-case field or an upper-case keyword.
const DISPLAY_CONDITION = /^\s*[A-Z][a-z][\w.]*\s|\s\.(?:and|or)\.\s/;

/**
 * Supplied fields that are not columns on the table, with suggestions, and the
 * conditions fields given display text. Returns empty lists whenever the answer
 * cannot be established: no fields, no SDK, or a table that is not visible.
 * Unknown fields also need complete metadata; a conditions field read is proof enough.
 * sys_ fields are checked like any other column: sys_class_name is real on task
 * and sys_bogus is not, and the payload decides whether a write happens.
 */
export async function checkFields(sdk, table, data, { refresh = false, cache, identity = {} } = {}) {
  if (!fieldNames(data).length || !table || typeof sdk?.list !== 'function') return { unknown: [], displayConditions: [] };
  return judgeFields(table, data, await readFieldMetadata(sdk, table, { refresh, cache, identity }));
}

const fieldNames = data => Object.keys(data || {}).filter(name => name !== 'sys_id' && FIELD_NAME.test(name));

// The advisory check never blocks or reports on a write it could not evaluate: an unreadable dictionary is null.
const lastRead = new WeakMap();
async function readFieldMetadata(sdk, table, options) {
  const metadata = await readDictionary(sdk, table, options);
  lastRead.set(sdk, { table, metadata });
  return metadata;
}

async function readDictionary(sdk, table, { refresh = false, cache, identity = {} }) {
  const metaCache = cache || createQueryMetadataCache({ identity });
  try {
    if (refresh) metaCache.refresh(table);
    const cached = refresh ? null : metaCache.get(table)?.payload;
    const metadata = cached || await readTableMetadata(sdk, table);
    if (!metadata?.fields) return null;
    if (!cached && metadata.state === 'observed' && metadata.complete !== false) metaCache.set(table, metadata);
    return metadata;
  } catch {
    return null;
  }
}

/**
 * What a write sent or the instance's raw reply to it, for printing: the write's own dictionary read says which
 * fields are passwords. With no readable dictionary, one read of the written record shows which the platform masks.
 */
export async function hideWrittenPasswords(app, table, values) {
  if (!values || typeof values !== 'object') return values;
  const last = lastRead.get(app.sdk);
  const metadata = last?.table === table ? last.metadata : typeof app.sdk.list === 'function' ? await readFieldMetadata(app.sdk, table, { identity: metadataIdentity(app) }) : null;
  const shown = hidePasswords(values, field => (metadata ? resolveField(metadata, table, field)?.type : ''));
  const id = unwrapSysId(values);
  if (Object.keys(metadata?.fields || {}).length || !isSysId(id) || typeof app.sdk.list !== 'function') return carryWrite(values, shown);
  const rows = await listRecords(app.sdk, { table, params: recordListParams({ query: `sys_id=${id}`, limit: 1 }) }).catch(() => []);
  const row = Array.isArray(rows) ? rows[0] : null;
  return carryWrite(values, Object.fromEntries(Object.entries(shown).map(([field, value]) => [field, value && isPasswordMask(row?.[field]?.value) ? row[field].value : value])));
}

function judgeFields(table, data, metadata) {
  const fields = fieldNames(data);
  try {
    if (!metadata) return { unknown: [], displayConditions: [] };
    const complete = metadata.state === 'observed' && metadata.complete !== false;
    return {
      unknown: complete ? fields.filter(field => !resolveField(metadata, table, field)).map(field => ({ field, suggestions: fieldSuggestions(table, metadata, field) })) : [],
      displayConditions: fields.filter(field => resolveField(metadata, table, field)?.type === 'conditions'
        && typeof data[field] === 'string' && DISPLAY_CONDITION.test(data[field])),
    };
  } catch {
    return { unknown: [], displayConditions: [] };
  }
}

/** The warning line for one unknown field. */
export function unknownFieldWarning(table, { field, suggestions }) {
  const hint = suggestions?.length ? ` (did you mean "${suggestions[0]}"?)` : '';
  return `field "${field}" is not a column on ${table}${hint}; the instance drops it without error and the rest of the write still applies`;
}

function raiseDisplayConditions(table, displayConditions) {
  const names = displayConditions.map(field => `"${field}"`).join(', ');
  throw errUsageHint(`${table} ${names} ${displayConditions.length > 1 ? 'are conditions fields' : 'is a conditions field'} and the value is its display text; ServiceNow would store that text as the condition, which matches nothing. Nothing was written.`,
    `Send the encoded query (field=value^field2=value). Read the current one with: jsn records show --table ${table} <sys_id> --display-values raw --columns ${displayConditions.join(',')}`);
}

/** Print the advisory for every field the table does not have; refuse a condition's display text before any write. */
export async function writeUnknownFieldWarnings(app, table, data, { refresh = false } = {}) {
  const { unknown, displayConditions } = await checkFields(app?.sdk, table, data, { refresh, identity: metadataIdentity(app) });
  if (displayConditions.length) raiseDisplayConditions(table, displayConditions);
  for (const entry of unknown) process.stderr.write(`⚠ ${unknownFieldWarning(table, entry)}\n`);
  return unknown;
}

// Payload shape needs no instance read: an empty write and a key that cannot
// name a column are wrong on their face. Refusing them here covers every
// ingress that shares this check, including `--data '{}'` and keys like
// "bad-field" that the field-name filter would otherwise drop unexamined.
function checkPayloadShape(table, data, action) {
  const names = Object.keys(data || {});
  const invalid = names.filter(name => !FIELD_NAME.test(name));
  if (invalid.length) {
    const shown = invalid.map(name => `"${name}"`).join(', ');
    throw errUsageHint(`${shown} ${invalid.length > 1 ? 'are' : 'is'} not a legal field name on ${table}: a column name starts with a letter and holds only letters, digits and underscores. Nothing was written.`,
      `List the table's columns with: jsn columns list --table ${table}`);
  }
  const masked = names.filter(name => isPasswordMask(data[name]?.value ?? data[name]));
  if (masked.length) {
    throw errUsageHint(`${masked.map(name => `"${name}"`).join(', ')} on ${table} holds the text jsn prints in place of a password, not a password. Nothing was written.`,
      'Leave the field out to keep the stored password, or give the new one.');
  }
  if (!names.length) {
    const effect = action === 'create' ? 'the write would create an empty record' : 'the update would change nothing';
    throw errUsageHint(`The payload has no fields to write on ${table}, so ${effect}. Nothing was written.`,
      `List the table's columns with: jsn columns list --table ${table}`);
  }
}

/**
 * The field-name check every generic write runs before it sends anything.
 *
 * Unknown fields are advisory while at least one supplied field is a column:
 * the instance drops only the unknown ones. A payload with no column at all is
 * refused outright — the Table API would still accept it, leaving an empty
 * record on create and a needless revision on update — and the advisory is not
 * printed for a refused write, so it cannot claim the rest of it applies.
 * `ownedFields` names the payload keys a family's own create hook consumes
 * (tables create takes a `columns` array), which are not columns and must not
 * be counted.
 */
export async function checkWriteFields(app, table, data, { action = 'write', refresh = false, ownedFields = [] } = {}) {
  checkPayloadShape(table, data, action);
  const owned = new Set(ownedFields);
  const checked = owned.size ? Object.fromEntries(Object.entries(data || {}).filter(([field]) => !owned.has(field))) : data;
  const { unknown, displayConditions } = await checkFields(app?.sdk, table, checked, { refresh, identity: metadataIdentity(app) });
  if (displayConditions.length) raiseDisplayConditions(table, displayConditions);
  refuseNoColumn(table, checked, unknown, action);
  for (const entry of unknown) process.stderr.write(`⚠ ${unknownFieldWarning(table, entry)}\n`);
  return unknown;
}

function refuseNoColumn(table, data, unknown, action) {
  const supplied = Object.keys(data || {}).filter(field => field !== 'sys_id');
  if (unknown.length && supplied.length && supplied.every(field => unknown.some(entry => entry.field === field))) {
    const names = supplied.map(field => `"${field}"`).join(', ');
    const effect = action === 'create' ? 'the write would create an empty record' : 'the update would change nothing';
    throw errUsageHint(`None of the supplied fields (${names}) is a column on ${table}, so ${effect}. Nothing was written.`,
      `List the table's columns with: jsn columns list --table ${table}`);
  }
}

/**
 * checkWriteFields for a batch of writes to one table: each payload is refused as its own write
 * would be, naming its 1-based entry. The dictionary is read once, even when it is unreadable, and
 * each unknown field is warned once, after every payload has passed.
 */
export async function checkBatchWriteFields(app, table, payloads, { action = 'write', refresh = false } = {}) {
  const entry = (index, check) => {
    try { check(); } catch (error) { error.message = `Entry ${index + 1}: ${error.message}`; throw error; }
  };
  payloads.forEach((data, index) => entry(index, () => checkPayloadShape(table, data, action)));
  const metadata = table && typeof app?.sdk?.list === 'function' ? await readFieldMetadata(app.sdk, table, { refresh, identity: metadataIdentity(app) }) : null;
  const unknown = new Map();
  payloads.forEach((data, index) => entry(index, () => {
    const found = judgeFields(table, data, metadata);
    if (found.displayConditions.length) raiseDisplayConditions(table, found.displayConditions);
    refuseNoColumn(table, data, found.unknown, action);
    for (const field of found.unknown) unknown.set(field.field, field);
  }));
  for (const field of unknown.values()) process.stderr.write(`⚠ ${unknownFieldWarning(table, field)}\n`);
  return [...unknown.values()];
}
