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
//     },
//     "hierarchy": { "sys_script": ["sys_script"] }
//   }
//
// `hierarchy` is optional in a hand-written cache: table -> [table, ancestors
// nearest-first]. It lets a reference accept a record whose table extends the
// declared one (a `task` reference may name an `incident`). Without it such a
// reference is unverified, not wrong.
//
// A table with an entry but no columns means "this table is known but no column
// is readable": its records are unchecked, not wrong — but deploy and a
// schema-checked build fail closed rather than upload them. A table with no
// entry cannot be checked at all, and that is reported per record rather than
// pretending the fields are valid.
//
// Nothing here writes: `readInstanceSchema` only queries sys_db_object (for
// inheritance) and sys_dictionary.

import fs from 'node:fs';
import { AppError, CodeAPI, CodeNetwork, errNetwork, errUsage } from './errors.js';
import { quoteShellArg } from './helpers.js';
import { projectRecords } from './app-install-unit.js';
import { PROJECT_ERROR_CODE, TABLE_NAME } from './app-project.js';
import { referencedName } from './app-named-reference.js';
import { loadHierarchy } from './table-behavior.js';
import { absent } from './discovery-core.js';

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
  // A hand-written cache may omit the hierarchy; absence is "unverified", not
  // an error. A hierarchy that is present must be table -> table-name array.
  let hierarchy;
  if (doc.hierarchy !== undefined) {
    if (!isPlainObject(doc.hierarchy)) {
      throw errUsage(`The schema cache ${label} has an invalid "hierarchy" map (expected an object of table-name arrays).`);
    }
    hierarchy = {};
    for (const [table, ancestors] of Object.entries(doc.hierarchy)) {
      if (!Array.isArray(ancestors) || ancestors.some(name => typeof name !== 'string' || name === '')) {
        throw errUsage(`The schema cache ${label} has an invalid hierarchy for table "${table}" `
          + '(expected an array of table names).');
      }
      hierarchy[table] = [...ancestors];
    }
  }
  return {
    version: SCHEMA_VERSION,
    source: typeof doc.source === 'string' && doc.source ? doc.source : SCHEMA_SOURCE,
    tables,
    ...(hierarchy ? { hierarchy } : {}),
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
  const schema = { version: SCHEMA_VERSION, source: SCHEMA_SOURCE, tables: {}, hierarchy: {} };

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
    // First the table itself, then its ancestors nearest-first. A reference
    // may legitimately name any of them.
    schema.hierarchy[table] = [...names];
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

function mergedProjectSchema(records, schema) {
  const instanceTables = isPlainObject(schema?.tables) ? schema.tables : {};
  const { tables, packageTables } = mergePackageTables(instanceTables, packageTablesFor(records));
  const hierarchy = isPlainObject(schema?.hierarchy) ? schema.hierarchy : {};
  const base = isPlainObject(schema) ? schema : { version: SCHEMA_VERSION, source: SCHEMA_SOURCE };
  return { schema: { ...base, tables, hierarchy }, packageTables };
}

/**
 * The schema a deploy uses for field checks and readback: the instance/cache
 * dictionary with the tables and columns the package itself creates merged in.
 * The instance stays authoritative where it knows a column.
 */
export function mergePackageSchema(project, schema) {
  return mergedProjectSchema(projectRecords(project), schema).schema;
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
 *  2. a packaged record whose table is not the column's reference table (or
 *     one of its ancestors, when the hierarchy is known)
 *  3. a sys_scope element carrying a foreign scope id
 *  4. any other sys_id on a reference column — external, unverified, not an
 *     error
 *
 * Tables the package itself creates (`sys_db_object`/`sys_dictionary` records)
 * are derived from those records and merged under the instance/cache schema,
 * so a package can deploy a table the target does not have yet. The instance
 * stays authoritative: packaged columns only fill what it does not know.
 *
 * @param {object} project — `{app, records}`: accepted records only
 * @param {object} schema — from loadSchemaFile() or readInstanceSchema()
 * @param {{rejected?: Array<{sys_id: string, file: string, reason: string}>}} [options]
 * @returns {{errors: string[], unverified: number, tables: number, checked: number,
 *   unchecked: Array<{table: string, file: string}>, package_tables: number, schema: object}}
 */
export function checkRecordsAgainstSchema(project, schema, { rejected = [] } = {}) {
  const errors = [];
  // A grouped child is a record the package installs, so its fields are checked
  // exactly like a top-level record's. Iterating only project.records let a
  // child field typo (fields.visibile) reach the package: the installer ignores
  // an element that is not a column, so the deploy looked successful and the
  // value was silently dropped.
  const records = projectRecords(project);
  const { schema: effective, packageTables } = mergedProjectSchema(records, schema);
  const tables = effective.tables;
  const hierarchy = effective.hierarchy;
  const packaged = new Map(records.map(record => [record.sys_id, record]).filter(([id]) => id));
  const rejectedById = new Map();
  for (const entry of rejected) {
    if (entry && typeof entry.sys_id === 'string' && entry.sys_id) rejectedById.set(entry.sys_id, entry);
  }
  const appSysId = typeof project?.app?.sys_id === 'string' ? project.app.sys_id.trim() : '';
  const usedTables = new Set();
  const uncheckedRecords = [];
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
    const noColumns = hasTable && Object.keys(columns).length === 0;
    const unchecked = !hasTable || noColumns;
    // A table whose dictionary returned no columns leaves these records
    // unverified. Deploy and a schema-checked build fail closed on them.
    if (noColumns) uncheckedRecords.push({ table, file: record.file });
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
      // The element named `sys_scope` always names the app's own scope record:
      // a foreign sys_id would move the row into someone else's application.
      // Other scope-referencing columns (`sys_scope_privilege.source_scope`,
      // `target_scope`) legitimately name another application's scope and fall
      // through to the ordinary reference checks.
      if (name === 'sys_scope') {
        if (value !== '' && appSysId && value !== appSysId) {
          errors.push(`${record.file}: ${label} carries sys_scope ${value}, `
            + `which is not this app's scope sys_id ${appSysId}`);
        }
        continue;
      }
      if (!known) continue;

      const target = SYS_ID.test(value) ? packaged.get(value) : null;
      if (column.type === 'reference' && column.reference && target && target.table !== column.reference) {
        // A reference accepts a record whose table extends the declared one
        // (a `task` reference may name an `incident`). Without a hierarchy in
        // a hand-written cache the ancestry cannot be checked from the package
        // alone, so that stays unverified instead of becoming a false reject.
        const ancestry = Object.hasOwn(hierarchy, target.table) ? hierarchy[target.table] : null;
        if (!Array.isArray(ancestry)) {
          unverified += 1;
          continue;
        }
        if (!ancestry.includes(column.reference)) {
          errors.push(`${record.file}: ${label} references ${target.file} (table ${target.table}), `
            + `but ${table}.${name} references ${column.reference}`);
          continue;
        }
      }
      if (column.type === 'reference' && !target && (SYS_ID.test(value) || referencedName(table, name, value))) unverified += 1;
    }

    for (const name of Object.keys(record.code ?? {}).sort()) {
      if (unchecked || Object.hasOwn(columns, name) || SYSTEM_FIELDS.includes(name)) continue;
      errors.push(unknownField(record, `code.${name}`, name, table, columns));
    }
  }
  return {
    errors, unverified, tables: usedTables.size, checked, unchecked: uncheckedRecords, package_tables: packageTables,
    schema: effective,
  };
}

/**
 * The tables and columns a package creates, derived from its own records.
 *
 * A package that ships `sys_db_object` and `sys_dictionary` rows installs those
 * tables itself. Before that install the target has no dictionary for them, so
 * without this the package could never deploy a table it creates. Only the
 * declared columns are known; a table with an object row but no dictionary
 * rows is known with no columns and remains unchecked.
 *
 * @param {Array<object>} records
 * @returns {Object<string, Object<string, {type: string, reference?: string}>>}
 */
export function packageTablesFor(records) {
  const derived = {};
  for (const record of Array.isArray(records) ? records : []) {
    const fields = isPlainObject(record?.fields) ? record.fields : {};
    const table = typeof fields.name === 'string' ? fields.name.trim() : '';
    if (!table) continue;
    if (record.table === 'sys_db_object') {
      if (!derived[table]) derived[table] = {};
      continue;
    }
    if (record.table !== 'sys_dictionary') continue;
    const element = typeof fields.element === 'string' ? fields.element.trim() : '';
    if (!element) continue; // a table-level row names no column
    if (!derived[table]) derived[table] = {};
    const reference = typeof fields.reference === 'string' ? fields.reference.trim() : '';
    derived[table][element] = {
      type: typeof fields.internal_type === 'string' && fields.internal_type
        ? fields.internal_type : 'unknown',
      ...(reference ? { reference } : {}),
    };
  }
  return derived;
}

/**
 * The tables the project writes a sys_db_object record for without the table's
 * own dictionary row (no `element`, type `collection`). The platform makes a new
 * table from that row: without it the table record and its columns land, and the
 * table itself is never made.
 *
 * @param {object} project
 * @returns {Array<{file: string, table: string}>}
 */
export function tablesWithoutOwnRow(project) {
  const records = projectRecords(project);
  const named = (table, test) => records.filter(record => record.table === table && test(record.fields ?? {}))
    .map(record => ({ file: record.file, table: String(record.fields?.name ?? '').trim() }))
    .filter(entry => TABLE_NAME.test(entry.table));
  const own = new Set(named('sys_dictionary', fields => !String(fields.element ?? '').trim() && fields.internal_type === 'collection').map(entry => entry.table));
  return named('sys_db_object', () => true).filter(entry => !own.has(entry.table));
}

const ownRowCommand = (project, table) => `jsn app add sys_dictionary --dir ${quoteShellArg(project.root)} -f name=${table} -f internal_type=collection`;

/** What a build that does not refuse can say: offline it cannot tell a new table from a change to one the instance has. */
export const ownRowWarnings = project => tablesWithoutOwnRow(project).map(({ file, table }) => `${file}: no sys_dictionary record for the table ${table} itself. `
  + `If ${table} is new on the target, it may not be created without one: ${ownRowCommand(project, table)}`);

const TABLE_PROBE_TRANSPORT_CODES = new Set([
  'ECONNREFUSED', 'ENOTFOUND', 'ETIMEDOUT', 'ECONNRESET', 'EHOSTUNREACH', 'ENETUNREACH', 'EAI_AGAIN',
]);

/**
 * Keep the table context and the SDK error contract for a failed table probe.
 *
 * A missing table is evidence about the table, but every other failure to read
 * it (ACL, authentication, transport, malformed reply) is that error, not
 * evidence about the table's contents. Keep its code, status, hint and cause,
 * and add which table could not be checked.
 *
 * @param {unknown} error
 * @param {string} context
 * @returns {Error}
 */
export function tableProbeFailure(error, context) {
  const detail = String(error?.message || error);
  const message = `${context}: ${detail}`;
  const transportCode = error?.cause?.code || error?.code;
  const network = error instanceof AppError
    ? error.code === CodeNetwork
    : TABLE_PROBE_TRANSPORT_CODES.has(transportCode) || /^fetch failed$/i.test(detail);
  if (error instanceof AppError || (typeof error?.code === 'string' && error.code && !network)) {
    error.message = message;
    return error;
  }
  if (network) {
    const hint = errNetwork(error).hint;
    return new AppError(CodeNetwork, message, hint, 0, error);
  }
  return new AppError(CodeAPI, message, '', Number(error?.status) || 0, error);
}

/** Of these tables, the ones the instance does not have. A table it refuses to show is there: an unknown name is answered first; any other read failure keeps its classification. */
export async function absentTables(sdk, tables) {
  const missing = [];
  for (const table of new Set(tables)) {
    try {
      await sdk.listStrict(table, new URLSearchParams({ sysparm_fields: 'sys_id', sysparm_limit: '1' }));
    } catch (error) {
      if (absent(error)) missing.push(table);
      else if (error?.status !== 403) throw tableProbeFailure(error, `Could not tell whether the instance has the table ${table}`);
    }
  }
  return missing;
}

/** One error for each new table this project would install without creating. Reads the instance only for a table with no row of its own. */
export async function newTableErrors(sdk, project) {
  const entries = tablesWithoutOwnRow(project);
  const missing = new Set(await absentTables(sdk, entries.map(entry => entry.table)));
  return entries.filter(entry => missing.has(entry.table)).map(({ file, table }) => `${file}: the instance has no table ${table}, `
    + `and the project has no sys_dictionary record for the table itself, so installing it would not create the table. Add one: ${ownRowCommand(project, table)}`);
}

/**
 * Merge package-derived tables under the target schema. The instance/cache is
 * authoritative where it knows a column; packaged rows only fill gaps.
 *
 * @returns {{tables: object, packageTables: number}} packageTables counts the
 *   tables the target schema did not know at all
 */
function mergePackageTables(instanceTables, derived) {
  const tables = {};
  for (const [table, columns] of Object.entries(instanceTables)) {
    tables[table] = { ...columns };
  }
  let packageTables = 0;
  for (const [table, columns] of Object.entries(derived)) {
    if (!Object.hasOwn(tables, table)) {
      tables[table] = { ...columns };
      packageTables += 1;
      continue;
    }
    for (const [element, column] of Object.entries(columns)) {
      if (!Object.hasOwn(tables[table], element)) tables[table][element] = column;
    }
  }
  return { tables, packageTables };
}

/**
 * The `invalid_project` failure for records whose dictionary returned no
 * columns. Shared by deploy and a schema-checked build so they cannot diverge.
 *
 * @param {Array<{table: string, file: string}>} unchecked
 * @returns {AppError}
 */
export function uncheckedRecordsError(unchecked) {
  const list = Array.isArray(unchecked) ? unchecked : [];
  const noun = list.length === 1 ? 'record' : 'records';
  const determiner = list.length === 1 ? 'this' : 'these';
  const lines = list.map(({ table, file }) => `  - ${file}: no columns were read for table "${table}"`).join('\n');
  return new AppError(
    PROJECT_ERROR_CODE,
    `Invalid app project (${list.length} unchecked ${noun}): the table dictionary returned no columns, `
    + `so ${determiner} ${noun} could not be checked:\n${lines}`,
    'The account may need read access to sys_dictionary (and sys_db_object for table inheritance), '
    + 'or pass --schema <file> with an offline dictionary cache, then re-run.',
  );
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
