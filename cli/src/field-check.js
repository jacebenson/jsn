// A write that names a field the table does not have is accepted by the
// instance and silently ignored: no error, and a command that never compares
// the write back reports success. `-f condition=...` on sys_ui_policy — the
// column is `conditions` — is how a UI policy ends up with no condition at all
// while everyone involved believes it was set.
//
// The check is advisory and runs only on complete metadata. A denied or
// partial dictionary read must never turn a legitimate write into a refusal,
// so an unreadable table produces no opinion rather than a warning.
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
 */
export async function checkFields(sdk, table, data, { refresh = false, cache, identity = {} } = {}) {
  const none = { unknown: [], displayConditions: [] };
  const fields = Object.keys(data || {}).filter(name => name !== 'sys_id' && !name.startsWith('sys_') && FIELD_NAME.test(name));
  if (!fields.length || !table || typeof sdk?.list !== 'function') return none;
  const metaCache = cache || createQueryMetadataCache({ identity });
  try {
    if (refresh) metaCache.refresh(table);
    const cached = refresh ? null : metaCache.get(table)?.payload;
    const metadata = cached || await readTableMetadata(sdk, table);
    if (!metadata?.fields) return none;
    const complete = metadata.state === 'observed' && metadata.complete !== false;
    if (!cached && complete) metaCache.set(table, metadata);
    return {
      unknown: complete ? fields.filter(field => !resolveField(metadata, table, field)).map(field => ({ field, suggestions: fieldSuggestions(table, metadata, field) })) : [],
      displayConditions: fields.filter(field => resolveField(metadata, table, field)?.type === 'conditions'
        && typeof data[field] === 'string' && DISPLAY_CONDITION.test(data[field])),
    };
  } catch {
    // The advisory check never blocks or reports on a write it could not evaluate.
    return none;
  }
}

/** The warning line for one unknown field. */
export function unknownFieldWarning(table, { field, suggestions }) {
  const hint = suggestions?.length ? ` (did you mean "${suggestions[0]}"?)` : '';
  return `field "${field}" is not a column on ${table}${hint}; the instance drops it without error and the rest of the write still applies`;
}

/** Print the advisory for every field the table does not have; refuse a condition's display text before any write. */
export async function writeUnknownFieldWarnings(app, table, data, { refresh = false } = {}) {
  const { unknown, displayConditions } = await checkFields(app?.sdk, table, data, { refresh, identity: metadataIdentity(app) });
  if (displayConditions.length) {
    const names = displayConditions.map(field => `"${field}"`).join(', ');
    throw errUsageHint(`${table} ${names} ${displayConditions.length > 1 ? 'are conditions fields' : 'is a conditions field'} and the value is its display text; ServiceNow would store that text as the condition, which matches nothing. Nothing was written.`,
      `Send the encoded query (field=value^field2=value). Read the current one with: jsn records show --table ${table} <sys_id> --display-values raw --columns ${displayConditions.join(',')}`);
  }
  for (const entry of unknown) process.stderr.write(`⚠ ${unknownFieldWarning(table, entry)}\n`);
  return unknown;
}

/**
 * The field-name check every generic write runs before it sends anything.
 *
 * Unknown fields are advisory while at least one supplied field is a column:
 * the instance drops only the unknown ones. A payload with no column at all is
 * refused outright — the Table API would still accept it, leaving an empty
 * record on create and a needless revision on update. `ownedFields` names the
 * payload keys a family's own create hook consumes (tables create takes a
 * `columns` array), which are not columns and must not be counted.
 */
export async function checkWriteFields(app, table, data, { action = 'write', refresh = false, ownedFields = [] } = {}) {
  const owned = new Set(ownedFields);
  const checked = owned.size ? Object.fromEntries(Object.entries(data || {}).filter(([field]) => !owned.has(field))) : data;
  const unknown = await writeUnknownFieldWarnings(app, table, checked, { refresh });
  if (!unknown.length) return unknown;
  const supplied = Object.keys(checked || {}).filter(field => field !== 'sys_id' && !field.startsWith('sys_'));
  if (!supplied.length || !supplied.every(field => unknown.some(entry => entry.field === field))) return unknown;
  const names = supplied.map(field => `"${field}"`).join(', ');
  const effect = action === 'create' ? 'the write would create an empty record' : 'the update would change nothing';
  throw errUsageHint(`None of the supplied fields (${names}) is a column on ${table}, so ${effect}. Nothing was written.`,
    `List the table's columns with: jsn columns list --table ${table}`);
}
