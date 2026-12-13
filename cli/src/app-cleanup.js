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
//     cannot widen the delete;
//   * an explicit anchor record (table + sys_id) from the project, and at
//     least one term whose value is the anchor's sys_id or one of its field
//     values. The instruction therefore names a record this build ships, not
//     an unrelated table.
//
// Unsafe or unanchored instructions are refused, never skipped: a skipped
// cleanup is exactly the silent loss this representation exists to prevent.

import { createHash } from 'node:crypto';

export const CLEANUP_QUERY_MAX = 1024;
export const CLEANUP_TERMS_MAX = 20;
export const CLEANUP_EXTENSION = '.cleanup.json';

const FIELD_NAME = /^[A-Za-z_][A-Za-z0-9_.]*$/;
// A value no operator can hide in: no `=`, `^`, `%`, comparison, negation or
// whitespace. SDK-generated keys and sys_ids satisfy this. A value that needs
// any of those is not an equality-safe cleanup term.
const SIMPLE_VALUE = /^[^=^%<>!~\s]+$/;

/** True for `records/<table>/<slug>.cleanup.json` — a scoped child cleanup. */
export function isCleanupFile(name) {
  return typeof name === 'string' && name.endsWith(CLEANUP_EXTENSION);
}

/** The map key for one cleanup: `<table>\u0000<query>` (neither holds NUL). */
export function cleanupKey(table, query) {
  return `${table}\u0000${query}`;
}

/**
 * Parse a cleanup query into equality terms.
 *
 * @param {string} query
 * @returns {{ok: true, terms: Array<{field: string, value: string}>}
 *   | {ok: false, reason: string}}
 */
export function parseCleanupQuery(query) {
  if (typeof query !== 'string' || query.trim() === '') {
    return { ok: false, reason: 'query is empty' };
  }
  if (query !== query.trim()) {
    return { ok: false, reason: 'query has leading or trailing whitespace' };
  }
  if (query.length > CLEANUP_QUERY_MAX) {
    return { ok: false, reason: `query is longer than ${CLEANUP_QUERY_MAX} characters` };
  }
  for (const character of query) {
    if (character === '\n' || character === '\r' || character === '\t') {
      return { ok: false, reason: 'query contains a line break or tab' };
    }
  }
  const parts = query.split('^');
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
    terms.push({ field, value });
  }
  return { ok: true, terms };
}

/**
 * Why `anchor` cannot scope this cleanup, or null when it can.
 *
 * The anchor is the project record the instruction belongs to. The SDK writes
 * `document_key=<parent sys_id>`; other tables name the parent by its update
 * key or name. Either way at least one term must carry a value the anchor
 * actually holds, so the instruction cannot point at another app's records.
 *
 * @param {{table: string, sys_id: string, fields?: object}} anchor
 * @param {Array<{field: string, value: string}>} terms
 * @returns {string|null}
 */
export function anchorScopeProblem(anchor, terms) {
  if (!anchor || typeof anchor !== 'object') return 'anchor is missing';
  if (anchor.table === undefined || !anchor.sys_id) return 'anchor has no record identity';
  const values = new Set([String(anchor.sys_id)]);
  for (const value of Object.values(anchor.fields ?? {})) values.add(String(value));
  if (!terms.some(term => values.has(term.value))) {
    return `no query term names ${anchor.table}/${anchor.sys_id}; a cleanup must be scoped to its anchor record`;
  }
  return null;
}

/** A deterministic file stem for one instruction: `cleanup-<8 hex>`. */
export function cleanupSlug(table, query) {
  return `cleanup-${createHash('sha1').update(cleanupKey(table, query), 'utf8').digest('hex').slice(0, 8)}`;
}

/** `records/<table>/<slug>.cleanup.json` for one validated instruction. */
export function cleanupFile(table, query) {
  return `records/${table}/${cleanupSlug(table, query)}${CLEANUP_EXTENSION}`;
}
