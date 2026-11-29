// Validate a record's fields against the target table's dictionary before an
// install request (issue #767).
//
// An unknown XML element is ignored by the installer, so a typo'd field name
// ships as a "successful" deploy and the value is simply lost. Both writers are
// therefore checked against a table dictionary, in one of two ways:
//
//   --schema <file>    a versioned offline cache, so a build stays fully local
//   --check-schema     a read-only sys_dictionary read from the selected
//                      instance (`jsn app deploy` always reads it, because it
//                      has an instance anyway)
//
// The cache file is JSON and versioned:
//
//   {
//     "version": 1,
//     "source": "sys_dictionary",
//     "tables": {
//       "sys_script": {
//         "name":       { "type": "string" },
//         "collection": { "type": "reference", "reference": "sys_db_object" }
//       }
//     }
//   }
//
// A table with an entry but no columns means "this table is known but no column
// is readable": its records are unchecked, not wrong. A table with no entry
// cannot be checked at all, and that is reported per record rather than
// pretending the fields are valid.
//
// Nothing here writes: `readInstanceSchema` only queries sys_db_object (for
// inheritance) and sys_dictionary.

import fs from 'node:fs';
import { errUsage } from './errors.js';
import { loadHierarchy } from './table-behavior.js';

export const SCHEMA_VERSION = 1;
export const SCHEMA_SOURCE = 'sys_dictionary';

// Columns every writer emits from the record identity and the application.
// A project may name them even though they have no readable dictionary row.
export const SYSTEM_FIELDS = Object.freeze(['sys_id', 'sys_scope', 'sys_update_name']);

const SYS_ID = /^[a-f0-9]{32}$/;
const PAGE_SIZE = 1000;
// A dictionary read is bounded: 500 pages is far beyond any real table and
// stops a misbehaving endpoint from paging forever.
const MAX_PAGES = 500;

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function oneLine(message) {
  return String(message || '').split('\n')[0].trim();
}

/** Raw text of a Table API value: a string, or a {value, display_value} pair. */
function text(row, field) {
  const value = row?.[field];
  if (value === null || value === undefined) return '';
  if (typeof value === 'object') {
    if (value.value !== null && value.value !== undefined) return String(value.value);
    if (value.display_value !== null && value.display_value !== undefined) return String(value.display_value);
    return '';
  }
  return String(value);
}

/**
 * Parse and validate a `--schema` cache document.
 *
 * Every rejection is a usage error that names the file: a cache jsn cannot
 * trust must never turn into "the project is valid".
 *
 * @param {unknown} doc — parsed JSON
 * @param {string} file — the path a human typed, used in every message
 * @returns {{version: number, source: string, tables: Object<string, Object<string, {type: string, reference?: string}>>}}
 */
export function normalizeSchema(doc, file) {
  const label = String(file ?? '');
  if (!isPlainObject(doc)) {
    throw errUsage(`The schema cache ${label} must be a JSON object with a "tables" mapping.`);
  }
  if (doc.version !== SCHEMA_VERSION) {
    let shown;
    try {
      shown = JSON.stringify(doc.version);
    } catch {
      shown = String(doc.version);
    }
    throw errUsage(`The schema cache ${label} has version ${shown}; this jsn reads version ${SCHEMA_VERSION}.`);
  }
  if (!isPlainObject(doc.tables)) {
    throw errUsage(`The schema cache ${label} has no "tables" object.`);
  }
  const tables = {};
  for (const [table, columns] of Object.entries(doc.tables)) {
    if (!isPlainObject(columns)) {
      throw errUsage(`The schema cache ${label} has an invalid column map for table "${table}" (expected an object).`);
    }
    const normalized = {};
    for (const [element, column] of Object.entries(columns)) {
      if (!isPlainObject(column)) {
        throw errUsage(`The schema cache ${label} has an invalid entry for ${table}.${element} `
          + '(expected an object with a "type").');
      }
      normalized[element] = {
        type: typeof column.type === 'string' && column.type ? column.type : 'unknown',
        ...(typeof column.reference === 'string' && column.reference
          ? { reference: column.reference } : {}),
      };
    }
    tables[table] = normalized;
  }
  return {
    version: SCHEMA_VERSION,
    source: typeof doc.source === 'string' && doc.source ? doc.source : SCHEMA_SOURCE,
    tables,
  };
}

/**
 * Read a versioned offline schema cache.
 *
 * @param {string} file
 * @returns {object} the normalized cache
 */
export function loadSchemaFile(file) {
  const label = String(file ?? '');
  if (!label) throw errUsage('The schema cache path is empty; pass --schema <file>.');
  let source;
  try {
    source = fs.readFileSync(label, 'utf8');
  } catch (error) {
    throw errUsage(`Cannot read the schema cache ${label} (${error.code || oneLine(error.message)}).`);
  }
  let doc;
  try {
    doc = JSON.parse(source);
  } catch (error) {
    throw errUsage(`The schema cache ${label} is not valid JSON (${oneLine(error.message)}).`);
  }
  return normalizeSchema(doc, label);
}

/**
 * Read the dictionary for each table, read-only, from the selected instance.
 *
 * Each table is expanded through its hierarchy so an inherited column counts as
 * a real column. Only `type` and `reference` are kept: the check needs the
 * shape, not the labels, defaults or lengths.
 *
 * @param {object} sdk — authenticated reader (listStrict)
 * @param {string[]} tables — record tables to read
 * @returns {Promise<object>} the same shape as a cache file
 */
export async function readInstanceSchema(sdk, tables) {
  if (!sdk || typeof sdk.listStrict !== 'function') {
    throw errUsage('Reading a table dictionary needs an authenticated instance connection.');
  }
  const requested = [...new Set((tables || []).filter(name => typeof name === 'string' && name))].sort();
  const schema = { version: SCHEMA_VERSION, source: SCHEMA_SOURCE, tables: {} };

  for (const table of requested) {
    let names;
    try {
      names = (await loadHierarchy(sdk, table)).map(node => node.name);
    } catch (error) {
      // A table that does not exist has no dictionary to read; the record check
      // reports it by name. A permission or transport failure is not hidden.
      if (error?.code === 'usage_error') continue;
      throw error;
    }
    const rank = new Map(names.map((name, index) => [name, index]));
    const columns = {};
    const columnRank = new Map();
    for (let page = 0; ; page += 1) {
      const rows = await sdk.listStrict('sys_dictionary', new URLSearchParams({
        // elementISNOTEMPTY drops the table-level rows; ORDERBY keeps the pages
        // stable so a second page never repeats or skips a column.
        sysparm_query: `nameIN${names.join(',')}^elementISNOTEMPTY^active=true^ORDERBYname^ORDERBYelement`,
        sysparm_fields: 'name,element,internal_type,reference',
        sysparm_display_value: 'false',
        sysparm_limit: String(PAGE_SIZE),
        sysparm_offset: String(page * PAGE_SIZE),
      }));
      const batch = Array.isArray(rows) ? rows : [];
      for (const row of batch) {
        const element = text(row, 'element');
        if (!element) continue; // a table-level row names no column
        const owner = text(row, 'name');
        const ownerRank = rank.get(owner);
        if (ownerRank === undefined) continue;
        // The table's own definition wins over an ancestor's; iterating a page
        // in name order would otherwise let only ancestors land first.
        if (columnRank.has(element) && columnRank.get(element) <= ownerRank) continue;
        const reference = text(row, 'reference');
        columns[element] = {
          type: text(row, 'internal_type') || 'unknown',
          ...(reference ? { reference } : {}),
        };
        columnRank.set(element, ownerRank);
      }
      if (batch.length < PAGE_SIZE) break;
      if (page + 1 >= MAX_PAGES) {
        throw new Error(`sys_dictionary for ${table} did not end within ${MAX_PAGES} pages.`);
      }
    }
    schema.tables[table] = columns;
  }
  return schema;
}

/** Levenshtein distance, bounded by the caller's threshold. */
function editDistance(left, right) {
  if (left === right) return 0;
  const previous = Array.from({ length: right.length + 1 }, (_, index) => index);
  for (let row = 1; row <= left.length; row += 1) {
    let diagonal = previous[0];
    previous[0] = row;
    for (let column = 1; column <= right.length; column += 1) {
      const above = previous[column];
      previous[column] = Math.min(
        previous[column] + 1,
        previous[column - 1] + 1,
        diagonal + (left[row - 1] === right[column - 1] ? 0 : 1),
      );
      diagonal = above;
    }
  }
  return previous[right.length];
}

/**
 * The nearest column name within a small edit distance, or '' when nothing is
 * close. Ties resolve lexicographically so the suggestion is deterministic.
 */
export function nearestColumn(name, columns) {
  const limit = name.length <= 3 ? 1 : name.length <= 8 ? 2 : 3;
  let best = '';
  let bestDistance = limit + 1;
  for (const candidate of [...columns].sort()) {
    const distance = editDistance(name, candidate);
    if (distance < bestDistance) {
      best = candidate;
      bestDistance = distance;
    }
  }
  return bestDistance <= limit ? best : '';
}

function unknownField(record, label, name, table, columns) {
  const nearest = nearestColumn(name, Object.keys(columns));
  return `${record.file}: ${label} is not a column on ${table}`
    + (nearest ? ` (did you mean "${nearest}"?)` : '');
}

/**
 * Check every record's fields (and code field names) against the dictionary.
 *
 * Errors are ordered like the project reader's: record order (table, file),
 * then field name. Each field produces at most one diagnostic, so a typo is one
 * line a human can act on.
 *
 * Reference rules, in the order they are decided per field:
 *
 *  1. a sys_id naming a record file the project rejected — the author meant a
 *     packaged record and it is not in the package
 *  2. a packaged record whose table is not the column's reference table
 *  3. a sys_scope element/reference carrying a foreign scope id
 *  4. any other sys_id on a reference column — external, unverified, not an
 *     error
 *
 * @param {object} project — `{app, records}`: accepted records only
 * @param {object} schema — from loadSchemaFile() or readInstanceSchema()
 * @param {{rejected?: Array<{sys_id: string, file: string, reason: string}>}} [options]
 * @returns {{errors: string[], unverified: number, tables: number, checked: number}}
 */
export function checkRecordsAgainstSchema(project, schema, { rejected = [] } = {}) {
  const errors = [];
  const tables = isPlainObject(schema?.tables) ? schema.tables : {};
  const records = Array.isArray(project?.records) ? project.records : [];
  const packaged = new Map(records.map(record => [record.sys_id, record]).filter(([id]) => id));
  const rejectedById = new Map();
  for (const entry of rejected) {
    if (entry && typeof entry.sys_id === 'string' && entry.sys_id) rejectedById.set(entry.sys_id, entry);
  }
  const appSysId = typeof project?.app?.sys_id === 'string' ? project.app.sys_id.trim() : '';
  const usedTables = new Set();
  let unverified = 0;
  let checked = 0;

  for (const record of records) {
    const table = record.table;
    const hasTable = Object.hasOwn(tables, table) && isPlainObject(tables[table]);
    if (hasTable) usedTables.add(table);
    if (!hasTable) {
      errors.push(`${record.file}: table "${table}" is not in the schema, so its fields cannot be checked`);
    }
    // A known table with no readable columns is unchecked, not a table of
    // typos. Reference integrity is dictionary-independent and still runs.
    const columns = hasTable ? tables[table] : {};
    const unchecked = !hasTable || Object.keys(columns).length === 0;
    if (!unchecked) checked += 1;

    for (const name of Object.keys(record.fields ?? {}).sort()) {
      const label = `fields.${name}`;
      const value = String(record.fields[name]);
      const known = Object.hasOwn(columns, name);
      if (!unchecked && !known && !SYSTEM_FIELDS.includes(name)) {
        errors.push(unknownField(record, label, name, table, columns));
        continue;
      }

      const rejectedEntry = SYS_ID.test(value) ? rejectedById.get(value) : null;
      if (rejectedEntry) {
        errors.push(`${record.file}: ${label} references ${value}, a record this project rejected `
          + `(${rejectedEntry.file}: ${rejectedEntry.reason})`);
        continue;
      }
      if (unchecked) continue;

      // `sys_scope` and `sys_update_name` are written from the identity, so they
      // have no dictionary row of their own; every other check needs the column.
      const column = known ? columns[name] : {};
      // A scope column always names the app's own scope record: a foreign
      // sys_id would move the row into someone else's application.
      if (name === 'sys_scope' || column.reference === 'sys_scope') {
        if (value !== '' && appSysId && value !== appSysId) {
          errors.push(`${record.file}: ${label} carries sys_scope ${value}, `
            + `which is not this app's scope sys_id ${appSysId}`);
        }
        continue;
      }
      if (!known) continue;

      const target = SYS_ID.test(value) ? packaged.get(value) : null;
      if (column.type === 'reference' && column.reference && target && target.table !== column.reference) {
        errors.push(`${record.file}: ${label} references ${target.file} (table ${target.table}), `
          + `but ${table}.${name} references ${column.reference}`);
        continue;
      }
      if (column.type === 'reference' && SYS_ID.test(value) && !target) unverified += 1;
    }

    for (const name of Object.keys(record.code ?? {}).sort()) {
      if (unchecked || Object.hasOwn(columns, name) || SYSTEM_FIELDS.includes(name)) continue;
      errors.push(unknownField(record, `code.${name}`, name, table, columns));
    }
  }
  return { errors, unverified, tables: usedTables.size, checked };
}

/**
 * The error list only, in the shape the brief specifies.
 *
 * @param {object} project
 * @param {object} schema
 * @param {{rejected?: Array}} [options]
 * @returns {string[]}
 */
export function validateRecordsAgainstSchema(project, schema, options = {}) {
  return checkRecordsAgainstSchema(project, schema, options).errors;
}

/**
 * The one-line human description of what a build did or did not check.
 *
 * @param {{checked: boolean, source?: string, file?: string, tables?: number, records_checked?: number, unverified_references?: number}} checks
 * @returns {string}
 */
export function formatSchemaCheck(checks) {
  if (!checks?.checked) {
    return 'schema: not checked (fully offline build: record fields were not validated)';
  }
  const from = checks.source === 'instance' ? 'instance' : checks.file || 'file';
  const records = checks.records_checked === 1 ? 'record' : 'records';
  const references = checks.unverified_references === 1 ? 'reference' : 'references';
  return `schema: ${checks.tables} table(s) from ${from}, ${checks.records_checked} ${records} checked, `
    + `${checks.unverified_references} unverified ${references}`;
}
