// Query-scoped child cleanup, the semantics of a Now SDK `delete_multiple`
// instruction (issue #1098).
//
// `now-sdk build` writes a child table that it replaces wholesale as an
// instruction, not a record: `action="delete_multiple"` plus a `query` that
// names the parent whose rows are being cleared. The platform applies that
// instruction by deleting every row the query matches, then the build's child
// inserts put the current rows back. Without it, a child removed from source
// stays on the instance forever.
//
// A cleanup is not safe to carry as free text. The build writer can only turn
// it into a `delete_multiple` element, and that element deletes whatever the
// query names, so the format accepts only a validated, bounded, scoped query:
//
//   * one or more `field=value` terms joined by `^` — all ANDed, never `^OR`
//     or `^NQ`;
//   * no range/operator terms (`LIKE`, `STARTSWITH`, `IN`, `>`, …), so a typo
//     cannot widen the delete. One exception, last in the query:
//     `sys_idNOT IN<sys_id>,<sys_id>`, which the SDK writes for a flow's parts.
//     It names rows to keep, so it can only narrow the delete;
//   * an explicit anchor record (table + sys_id) from the project, and query
//     terms that name the field by which the cleaned rows reference that
//     anchor, with the anchor's own identity as the value. A cleanup therefore
//     clears only the rows that reference that one record; a term whose value
//     the anchor merely shares (a name, a label, a value column) can never widen
//     it to another parent's rows.
//
// Unsafe or unanchored instructions are refused, never skipped: a skipped
// cleanup is exactly the silent loss this representation exists to prevent.

import { createHash } from 'node:crypto';
import { INSTALL_UNIT_DECISIONS } from './app-install-unit.js';

export const CLEANUP_QUERY_MAX = 1024;
export const CLEANUP_TERMS_MAX = 20;
export const CLEANUP_KEEP_MAX = 1000;
export const CLEANUP_EXTENSION = '.cleanup.json';

const FIELD_NAME = /^[A-Za-z_][A-Za-z0-9_.]*$/;
// A value no operator can hide in: no `=`, `^`, `%`, comparison, negation or
// whitespace. SDK-generated keys and sys_ids satisfy this. A value that needs
// any of those is not an equality-safe cleanup term.
const SIMPLE_VALUE = /^[^=^%<>!~\s]+$/;
const KEEP_TERM = /\^sys_idNOT IN([^^]*)$/;
const SYS_ID = /^[a-f0-9]{32}$/;

/** True for `records/<table>/<slug>.cleanup.json` — a scoped child cleanup. */
export function isCleanupFile(name) {
  return typeof name === 'string' && name.endsWith(CLEANUP_EXTENSION);
}

/** The map key for one cleanup: `<table>\u0000<query>` (neither holds NUL). */
export function cleanupKey(table, query) {
  return `${table}\u0000${query}`;
}

/**
 * Parse a cleanup query into equality terms and the rows it keeps.
 *
 * `keep` holds the sys_ids of a closing `sys_idNOT IN` list. The length limit
 * covers the equality terms; the list has its own, because a flow names every
 * part it still has.
 *
 * @param {string} query
 * @returns {{ok: true, terms: Array<{field: string, value: string}>, keep: string[]}
 *   | {ok: false, reason: string}}
 */
export function parseCleanupQuery(query) {
  if (typeof query !== 'string' || query.trim() === '') {
    return { ok: false, reason: 'query is empty' };
  }
  if (query !== query.trim()) {
    return { ok: false, reason: 'query has leading or trailing whitespace' };
  }
  const kept = KEEP_TERM.exec(query);
  const keep = kept ? kept[1].split(',') : [];
  if (keep.length > CLEANUP_KEEP_MAX) {
    return { ok: false, reason: `query keeps more than ${CLEANUP_KEEP_MAX} rows` };
  }
  if (!keep.every(sysId => SYS_ID.test(sysId))) {
    return { ok: false, reason: 'its sys_idNOT IN list must hold only sys_ids separated by commas' };
  }
  const scope = kept ? query.slice(0, kept.index) : query;
  if (scope.length > CLEANUP_QUERY_MAX) {
    return { ok: false, reason: `query is longer than ${CLEANUP_QUERY_MAX} characters` };
  }
  for (const character of query) {
    if (character === '\n' || character === '\r' || character === '\t') {
      return { ok: false, reason: 'query contains a line break or tab' };
    }
  }
  const parts = scope.split('^');
  if (parts.length > CLEANUP_TERMS_MAX) {
    return { ok: false, reason: `query has more than ${CLEANUP_TERMS_MAX} terms` };
  }
  const terms = [];
  for (const part of parts) {
    if (part === '') return { ok: false, reason: 'query has an empty term' };
    const equals = part.indexOf('=');
    if (equals <= 0) {
      return { ok: false, reason: `term "${part}" is not a field=value equality` };
    }
    const field = part.slice(0, equals);
    const value = part.slice(equals + 1);
    if (!FIELD_NAME.test(field)) {
      return { ok: false, reason: `term "${part}" has an invalid field name (only field=value equality is allowed)` };
    }
    if (!SIMPLE_VALUE.test(value)) {
      return { ok: false, reason: `term "${part}" uses an operator or an empty value; a cleanup may only use plain equality` };
    }
    // A second condition is not bound by the first one's parent or by the rows to
    // keep. The SDK joins one choice list's values with ^NQ, and keeps none there.
    if (field.startsWith('OR') || (kept && field.startsWith('NQ'))) {
      return { ok: false, reason: `term "${part}" joins another condition; every term must narrow the same delete` };
    }
    terms.push({ field, value });
  }
  return { ok: true, terms, keep };
}

// Fields that hold the sys_id of a row's parent, whatever table the parent is
// on: a value's step, a step's extended inputs, its pills, its inline scripts,
// a flow's connections, an action's error rules.
const PARENT_ID_FIELDS = Object.freeze({
  sys_variable_value: ['document_key'],
  sys_element_mapping: ['id'],
  sys_hub_alias_mapping: ['source_id'],
  sys_hub_step_ext_input: ['model_id'],
  sys_hub_step_ext_output: ['model_id'],
  sys_hub_input_scripts: ['instance'],
  sys_hub_action_status_metadata: ['action_type_id'],
  sys_hub_status_condition: ['action_status_metadata_id'],
});
// An action's input or output holds its default as a value of that variable. Any
// other variable (a test step's input) is set by rows of many parents.
const VARIABLE_OWNERS = Object.freeze(['sys_hub_action_input', 'sys_hub_action_output']);

/**
 * The fields by which a row of `childTable` references a record of
 * `parentTable`, or null when the pair has no declared relationship.
 *
 * Two sources are authoritative: the install-unit table's `inherit` map (the
 * same fields a grouped child inherits) and a project's custom `grouping` rule.
 * The tables in PARENT_ID_FIELDS additionally reference a parent of any table
 * by its sys_id, which is globally unique, so `document_key=<anchor sys_id>`
 * can only name that one record. When a pair has more than one, the one whose
 * fields the query names is the one it is held to. A table with no declared
 * relationship has no safe cleanup: guessing one from a shared value is exactly
 * the defect this function prevents.
 */
function cleanupRelationships(parentTable, childTable, grouping, terms) {
  const declared = INSTALL_UNIT_DECISIONS[parentTable]?.[childTable]?.inherit ?? {};
  const custom = grouping?.[parentTable]?.[childTable]?.fk;
  const known = [
    Object.entries(declared).map(([field, source]) => ({ field, source })),
    custom ? [{ field: custom, source: 'sys_id' }] : [],
    ...(Object.hasOwn(PARENT_ID_FIELDS, childTable) ? PARENT_ID_FIELDS[childTable] : []).map(field => [{ field, source: 'sys_id' }]),
    childTable === 'sys_variable_value' && VARIABLE_OWNERS.includes(parentTable) ? [{ field: 'variable', source: 'sys_id' }] : [],
  ].filter(fields => fields.length);
  return known.find(fields => fields.every(({ field }) => terms.some(term => term.field === field))) ?? known[0] ?? null;
}

/** The anchor's value for one relationship source (`sys_id` or `fields.<name>`). */
function anchorRelationshipValue(anchor, source) {
  if (source === 'sys_id') return String(anchor.sys_id ?? '');
  if (typeof source === 'string' && source.startsWith('fields.')) {
    return String(anchor.fields?.[source.slice('fields.'.length)] ?? '');
  }
  return '';
}

/**
 * Why `anchor` cannot scope this cleanup, or null when it can.
 *
 * A cleanup deletes every row its query matches, so its query has to name the
 * one parent it belongs to. At least one term must be the field by which the
 * cleaned table references the anchor, with the anchor's own identity as the
 * value. Every declared reference field is required: a composite key (a
 * choice's table plus element) that omitted one half would clear another
 * parent's rows too.
 *
 * @param {{table: string, sys_id: string, fields?: object}} anchor
 * @param {string} cleanupTable — the table whose rows the cleanup clears
 * @param {Array<{field: string, value: string}>} terms
 * @param {object|null} [grouping] — the project's custom grouping rules
 * @returns {string|null}
 */
export function cleanupScopeProblem(anchor, cleanupTable, terms, grouping = null) {
  if (!anchor || typeof anchor !== 'object') return 'anchor is missing';
  if (anchor.table === undefined || !anchor.sys_id) return 'anchor has no record identity';
  if (anchor.table === cleanupTable) {
    return `a cleanup for ${cleanupTable} is anchored to the same table, so it would clear its own record`;
  }
  const relationships = cleanupRelationships(anchor.table, cleanupTable, grouping, terms);
  if (!relationships) {
    return `a ${cleanupTable} row is not a declared child of ${anchor.table}, so no query term references that anchor`;
  }
  for (const relationship of relationships) {
    const matches = terms.filter(term => term.field === relationship.field);
    if (matches.length === 0) {
      return `query names no ${relationship.field} term, the field by which a ${cleanupTable} row references `
        + `${anchor.table}/${anchor.sys_id}`;
    }
    const expected = anchorRelationshipValue(anchor, relationship.source);
    if (!expected) {
      return `anchor ${anchor.table}/${anchor.sys_id} has no value for ${relationship.field} to scope the cleanup`;
    }
    if (!matches.every(term => term.value === expected)) {
      return `query term ${relationship.field}=... does not name anchor ${anchor.table}/${anchor.sys_id}`;
    }
  }
  return null;
}

/**
 * The field/value pairs a cleanup query must name to clear only `anchor`'s rows.
 *
 * One entry per declared relationship field, carrying the anchor's own value.
 * A row of the cleaned table that matches every entry belongs to `anchor`; one
 * that misses an entry belongs to another parent, so a writer can tell a member
 * whose rows this cleanup would delete from one that merely ships the same
 * table. Returns null for the shapes the reader refuses: no declared
 * relationship, the same table, or an anchor with no value for a field.
 *
 * @param {{table: string, sys_id: string, fields?: object}} anchor
 * @param {string} cleanupTable
 * @param {string} query — the cleanup's query, which picks the relationship
 * @param {object|null} [grouping] — the project's custom grouping rules
 * @returns {Array<{field: string, value: string}>|null}
 */
export function cleanupAnchorTerms(anchor, cleanupTable, query, grouping = null) {
  if (!anchor || typeof anchor !== 'object' || !anchor.table || !anchor.sys_id) return null;
  if (anchor.table === cleanupTable) return null;
  const relationships = cleanupRelationships(anchor.table, cleanupTable, grouping, parseCleanupQuery(query).terms ?? []);
  if (!relationships) return null;
  const terms = [];
  for (const { field, source } of relationships) {
    const value = anchorRelationshipValue(anchor, source);
    if (!value) return null;
    terms.push({ field, value });
  }
  return terms;
}

/** A deterministic file stem for one instruction: `cleanup-<8 hex>`. */
export function cleanupSlug(table, query) {
  return `cleanup-${createHash('sha1').update(cleanupKey(table, query), 'utf8').digest('hex').slice(0, 8)}`;
}

/** `records/<table>/<slug>.cleanup.json` for one validated instruction. */
export function cleanupFile(table, query) {
  return `records/${table}/${cleanupSlug(table, query)}${CLEANUP_EXTENSION}`;
}
