// `jsn app pull` — bring an existing application's metadata and code down into
// a record-format v1 project (issue #761).
//
// Read-only by construction: every request is a GET through sdk.listStrict /
// sdk.aggregateCount, and the only writes are to the local project directory.
//
// Where the inventory comes from
// ------------------------------
// `sys_metadata` is the instance's own list of the records that belong to a
// scope: one row per record, with its table (`sys_class_name`) and its
// `sys_update_name`. Each record is then read from its own table by `sys_id`.
//
// `sys_update_version` was the first candidate for this, and the instance
// proved it an incomplete inventory: a package-deployed application
// (`jsn app deploy`) writes no per-record version at all, and an application
// that was updated after a package install keeps a stale `DELETE` version as
// its newest `current` row while the record still exists. Reading the live rows
// through sys_metadata covers both cases; the version count is still measured,
// because an application with source control *and* captured updates is refused
// (KB0715422).
//
// Round trip
// ----------
// Field order, record order, slugs, code-file names and lifted fields are all
// derived from the inventory and the records, never from the clock or from
// directory iteration order, so a second pull of an unchanged application
// writes byte-identical files.
//
// Grouping (issue #764)
// ---------------------
// A record file may carry the records the platform installs with the parent in
// a `children` array (app-project.js). That grouping is source layout, so a
// pull reproduces the layout the project already has instead of flattening it:
// the project directory is read before planning (readProjectGrouping), and a
// pulled row that an existing record file lists as its child is written back
// into that same file, in that file's own child order, with its fields sorted
// like any other record's. Nothing else about the grouping changes.
//
// The pull never invents grouping. A row that no file lists stays its own
// record file, and a parent/child pair the install-unit table does not decide
// (app-install-unit.js) is never grouped, because the reader would refuse the
// file the pull wrote. A child the inventory no longer lists is dropped from
// the array and reported (it is a removal of authored text, so it needs
// --force, like any other record the application no longer has); a parent that
// loses every child becomes a normal record file.
//
// Stripping
// ---------
// Identity, audit and platform-managed columns are dropped: the record's sys_id
// is the file's identity, both writers derive sys_scope and sys_update_name
// from the project, and a `sys_*` column is the platform's to maintain. Keeping
// them would make the writers emit a second element for the same field.
//
// Code fields
// -----------
// A field whose dictionary type is one of CODE_TYPES is lifted into
// `code/<table>/<slug>.<field>.js` and referenced from the record's `code`
// object (record-format v1: a path relative to the project root). Every other
// value, including HTML, CSS and Jelly, stays a field: the format only lifts
// `.js`, and a value kept as a field still round-trips byte-for-byte.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import { AppError, errAPI, errUsage } from './errors.js';
import { APP_PROJECT_VERSION, GZIP_JSON_FIELDS, isCleanupFile, isTombstoneFile, parseAppJs, readAppProject, tombstoneKey } from './app-project.js';
import { extractRecordSource, recordSymbolName, topLevelDeclarations } from './app-record-js.js';
import { childInheritedFields, childPlacement } from './app-install-unit.js';
import { appJsText } from './app-init.js';
import { assertSafeExactMatch } from './helpers.js';
import { isSysId } from './resolve-record.js';

export const APP_TABLE = 'sys_app';
export const METADATA_TABLE = 'sys_metadata';
export const PAGE_SIZE = 100;
// A record that is only in sys_metadata_delete no longer exists; it is not a
// record the pull failed to read.
const META_DELETE_TABLE = 'sys_metadata_delete';

// Values the platform owns. A `sys_*` column is never authored, and `api_name`
// is a display name the platform derives from the record.
const PLATFORM_SYS_FIELDS = new Set([
  'sys_id',
  'sys_created_on',
  'sys_created_by',
  'sys_updated_on',
  'sys_updated_by',
  'sys_mod_count',
  'sys_scope',
  'sys_package',
  'sys_class_name',
  'sys_update_name',
  'sys_policy',
  'sys_replace_on_upgrade',
  'sys_customer_update',
  'sys_domain',
  'sys_domain_path',
  'sys_name',
  'sys_overrides',
  'sys_tags',
  'api_name',
  '_context',
]);

export function isStrippedField(name) {
  return PLATFORM_SYS_FIELDS.has(name);
}

// Dictionary types whose value is a JavaScript body. ServiceNow names the same
// thing several ways: `script` (Script), `script_plain` (Script (Plain)),
// `script_client` (Client Script) and `javascript`.
export const CODE_TYPES = Object.freeze([
  'script', 'script_plain', 'script_client', 'script_server', 'javascript',
]);
// Elements lifted even when the dictionary entry could not be read (an
// inherited column lives on a parent table, which this read does not walk).
export const SCRIPT_ELEMENTS = Object.freeze([
  'script', 'client_script', 'server_script', 'operation_script',
  'run_script', 'processing_script', 'action_script', 'condition_script',
]);

// Script columns with a name of their own, by the table that declares them, for
// a reader with no dictionary to ask (`app convert`).
const SCRIPT_COLUMNS = Object.freeze({
  catalog_ui_policy: ['script_false', 'script_true'],
  item_option_new: ['post_insert_script', 'read_script', 'save_script'],
  sc_cat_item: ['delivery_plan_script', 'entitlement_script'],
  sc_cat_item_producer: ['delivery_plan_script', 'entitlement_script', 'post_insert_script', 'save_script'],
  sc_category: ['entitlement_script'],
  sp_instance: ['placeholder_dimensions_script'],
  sp_rectangle_menu_item: ['record_script'],
  sp_widget: ['link'],
  sys_alias_templates: ['on_edit_script', 'post_process_script', 'pre_edit_script'],
  sys_data_source: ['data_loader', 'parallel_loading_script', 'parsing_script'],
  sys_dictionary: ['calculation'],
  sys_extension_point: ['example'],
  sys_module: ['content'],
  sys_relationship: ['apply_to', 'insert_callback', 'query_from', 'query_with'],
  sys_transform_entry: ['source_script'],
  sys_ui_action: ['client_script_v2'],
  sys_ui_context_menu: ['dynamic_actions_script', 'on_show_script'],
  sys_ui_list_control: ['columns_condition', 'edit_condition', 'empty_condition', 'filter_condition', 'link_condition', 'new_condition'],
  sys_ui_policy: ['script_false', 'script_true'],
  sysevent_email_action: ['advanced_condition'],
});

// `sys_variable_value.value` is a string to the dictionary whatever it holds; these
// platform step inputs make it a script: ATF Run Server Side Script, ATF Run UI
// Test Script, and the Flow Designer Script step.
const SCRIPT_VARIABLES = Object.freeze([
  '989d9e235324220002c6435723dc3484', 'e216835dffdf3210f972ffffffffff53', '71aa7f6647032200b4fad7527c9a719b',
]);

/** True when a column holds a script, judged without its dictionary type. */
export function isScriptColumn(table, element, variable) {
  return SCRIPT_ELEMENTS.includes(element)
    || (Object.hasOwn(SCRIPT_COLUMNS, table) && SCRIPT_COLUMNS[table].includes(element))
    || isStepScript(table, element, variable);
}

function isStepScript(table, element, variable) {
  return table === 'sys_variable_value' && element === 'value' && SCRIPT_VARIABLES.includes(variable);
}

const APP_FIELDS = 'sys_id,name,scope,version,short_description';
const META_FIELDS = 'sys_id,sys_class_name,sys_update_name,sys_name';
const SLUG_CLEAN = /[^A-Za-z0-9._-]+/g;

/** The raw value of a Table API cell that may be requested with display values. */
function cellValue(value) {
  return value && typeof value === 'object' ? (value.value ?? '') : (value ?? '');
}

function cellDisplay(value) {
  return value && typeof value === 'object' ? (value.display_value ?? '') : (value ?? '');
}

function text(value) {
  return typeof value === 'string' ? value : String(value ?? '');
}

/**
 * A paged read is ordered by sys_id.
 *
 * An unordered Table API page is not a stable read: the instance may return the
 * same row on two pages and omit another, and that overlap still adds up to the
 * aggregate count. Appending ORDERBYsys_id keeps any sort the caller asked for
 * (encoded-query orders are cumulative) and gives every page a unique tie
 * breaker, which is what makes offset paging deterministic. It is not snapshot
 * isolation: the instance still changes underneath a read.
 */
function orderedQuery(query) {
  const base = text(query).trim();
  return base ? `${base}^ORDERBYsys_id` : 'ORDERBYsys_id';
}

/**
 * Read every row of a query, and prove the read was the whole query.
 *
 * A page shorter than the requested size ends the read, and the aggregate count
 * is compared with what arrived. A short read is an error: a project built from
 * a truncated inventory would claim a fidelity it does not have.
 *
 * So is a repeated identity: with a stable order a row cannot legitimately
 * appear on two pages, so a duplicate means the read overlapped and some other
 * row was skipped, even when the row count still matches the count.
 *
 * @returns {Promise<{rows: object[], total: number|null, counted: boolean}>}
 */
export async function readAll(sdk, table, { query, fields, pageSize = PAGE_SIZE, display = 'false' }) {
  const ordered = orderedQuery(query);
  let total = null;
  let counted = false;
  try {
    const measured = await sdk.aggregateCount(table, query, { strict: true });
    if (Number.isSafeInteger(measured) && measured >= 0) {
      total = measured;
      counted = true;
    }
  } catch {
    // The Stats API is an extra permission on some instances. The read still
    // ends on a short page; the caller reports that the count was not measured.
  }

  const rows = [];
  const seen = new Set();
  for (let offset = 0; ; offset += pageSize) {
    const page = await sdk.listStrict(table, new URLSearchParams({
      sysparm_query: ordered,
      sysparm_fields: fields,
      sysparm_display_value: display,
      sysparm_limit: String(pageSize),
      sysparm_offset: String(offset),
    }));
    for (const row of page) {
      const id = text(row.sys_id).trim();
      if (!id) continue;
      if (seen.has(id)) {
        throw errAPI(200,
          `The instance returned ${table} row ${id} on more than one page while reading "${query}", `
          + 'so this read overlapped and cannot be trusted to be complete. '
          + 'Refusing to write a project from it; nothing was changed.');
      }
      seen.add(id);
    }
    rows.push(...page);
    if (page.length < pageSize) break;
  }

  if (counted && rows.length !== total) {
    throw errAPI(200,
      `The instance counted ${total} ${table} rows for this application but returned ${rows.length}. `
      + 'Refusing to write a project from a partial read; nothing was changed.');
  }
  return { rows, total, counted };
}

/** The application row for a scope, sys_id or name, exactly one of which it must match. */
export async function resolveApplication(sdk, identifier) {
  const wanted = text(identifier).trim();
  if (!wanted) throw errUsage('Name the application to pull: jsn app pull <scope|sys_id>.');
  // A value that would change the meaning of the encoded query (a comma, a
  // caret, a wildcard) is refused rather than escaped: an exact-match lookup
  // that could match another application is not an exact match.
  try {
    assertSafeExactMatch(wanted);
  } catch (error) {
    throw errUsage(error.message);
  }
  for (const table of [APP_TABLE, 'sys_scope']) {
    for (const field of ['sys_id', 'scope', 'name']) {
      const rows = await sdk.listStrict(table, new URLSearchParams({
        sysparm_query: `${field}=${wanted}`,
        sysparm_fields: APP_FIELDS,
        sysparm_display_value: 'false',
        sysparm_limit: '10',
      }));
      if (!rows.length) continue;
      if (rows.length === 1) return normalizeApp(rows[0]);
      // `scope=global` is shared by every Global application; the canonical
      // Global record is the one whose sys_id is the literal string "global".
      const canonical = rows.find(row => text(row.sys_id) === 'global');
      if (canonical) return normalizeApp(canonical);
      throw errUsage(`"${wanted}" matches ${rows.length} applications `
        + `(${rows.map(row => `${text(row.sys_id)} [${text(row.scope)}]`).join(', ')}). Pull one by sys_id.`);
    }
  }
  throw new AppError('not_found', `No application matches "${wanted}" on this instance.`,
    'List the applications with jsn records list --table sys_app, then pass the scope or sys_id.');
}

function normalizeApp(row) {
  const sysId = text(row.sys_id).trim();
  if (sysId !== 'global' && !isSysId(sysId)) {
    throw errUsage(`The application row returned sys_id "${sysId}", which is not an application identity. Nothing was read.`);
  }
  return {
    sys_id: sysId,
    name: text(row.name).trim() || sysId,
    scope: text(row.scope).trim() || (sysId === 'global' ? 'global' : ''),
    version: text(row.version).trim(),
    description: text(row.short_description).trim(),
  };
}

/**
 * A source-control link for the application.
 *
 * KB0715422: one application is moved either by update sets or by a repository,
 * never both. A linked repository plus captured updates is exactly that mix, so
 * it is refused with the repository named instead of picking a winner.
 */
export async function readRepositoryLink(sdk, appSysId) {
  const rows = await sdk.listStrict('sys_repo_config', new URLSearchParams({
    sysparm_query: `sys_app=${appSysId}`,
    sysparm_fields: 'sys_id,url,current_branch',
    sysparm_display_value: 'false',
    sysparm_limit: '10',
  }));
  return rows.map(row => ({ url: text(row.url), branch: text(row.current_branch) }));
}

/** How many captured update versions the application has, or null when unmeasurable. */
export async function countVersionRows(sdk, appSysId) {
  try {
    const measured = await sdk.aggregateCount('sys_update_version', `application=${appSysId}^state=current`, { strict: true });
    return Number.isSafeInteger(measured) && measured >= 0 ? measured : null;
  } catch {
    return null;
  }
}

/**
 * The instance's own list of the records in this scope.
 *
 * `sys_class_name` is read raw, so it is the record's table name. Deleted
 * records still carry a sys_metadata_delete row and are counted, not pulled.
 */
export async function readMetadataRecords(sdk, appSysId, { includePackage = false } = {}) {
  const scopeRead = await readAll(sdk, METADATA_TABLE, {
    query: `sys_scope=${appSysId}`, fields: META_FIELDS, pageSize: 500,
  });
  let rows = scopeRead.rows;
  let total = scopeRead.total;
  let counted = scopeRead.counted;
  if (includePackage) {
    // Global applications (sys_app with scope=global and a 32-char sys_id) own
    // records whose sys_package is the app's sys_id even when sys_scope is the
    // literal "global" (common for Flow Designer records).
    const pkgRead = await readAll(sdk, METADATA_TABLE, {
      query: `sys_package=${appSysId}`, fields: META_FIELDS, pageSize: 500,
    });
    const byId = new Map();
    for (const row of rows) byId.set(text(row.sys_id).trim(), row);
    for (const row of pkgRead.rows) {
      const id = text(row.sys_id).trim();
      if (id && !byId.has(id)) byId.set(id, row);
    }
    rows = [...byId.values()];
    counted = scopeRead.counted && pkgRead.counted;
    total = counted ? rows.length : null;
  }
  const records = [];
  let deleted = 0;
  for (const row of rows) {
    const table = text(row.sys_class_name).trim();
    const sysId = text(row.sys_id).trim();
    if (table === META_DELETE_TABLE) {
      deleted += 1;
      continue;
    }
    if (!isSysId(sysId)) {
      throw new AppError('unsupported_payload',
        `sys_metadata returned the record ${text(row.sys_update_name) || '(unnamed)'} with sys_id "${sysId}", `
        + 'which is not a record identity. Nothing was written.');
    }
    records.push({
      sys_id: sysId,
      table,
      update_name: text(row.sys_update_name).trim(),
      label: text(row.sys_name).trim(),
    });
  }
  return { records, total, counted, deleted, rows };
}

/**
 * The tables this application owns, split into metadata tables and data tables.
 *
 * A row of a table the application owns is business data: it is not part of the
 * project, and the report names those tables so the exclusion is visible.
 */
export async function readOwnedTables(sdk, appSysId) {
  const { rows } = await readAll(sdk, 'sys_db_object', {
    query: `sys_scope=${appSysId}`, fields: 'name,super_class', pageSize: 500, display: 'all',
  });
  const metadata = new Set();
  const data = new Set();
  for (const row of rows) {
    const name = text(cellValue(row.name)).trim();
    if (!name) continue;
    const parent = text(cellDisplay(row.super_class)).trim();
    if (parent === 'Application File' || parent === 'Metadata') metadata.add(name);
    else data.add(name);
  }
  return { metadata, data };
}

/**
 * The dictionary type of each field, for the tables being pulled.
 *
 * Only direct entries are read. An inherited column then falls back to the
 * script-element names below; anything else stays a field, which still
 * round-trips exactly.
 */
export async function readFieldTypes(sdk, tables) {
  const types = new Map();
  const defaults = new Map();
  const labels = new Map();
  const names = [...tables].filter(Boolean).sort();
  for (let index = 0; index < names.length; index += 20) {
    const chunk = names.slice(index, index + 20);
    const rows = await sdk.listStrict('sys_dictionary', new URLSearchParams({
      sysparm_query: `nameIN${chunk.join(',')}`,
      sysparm_fields: 'name,element,internal_type,default_value,column_label',
      sysparm_display_value: 'false',
      sysparm_limit: '10000',
    }));
    for (const row of rows) {
      const table = text(row.name);
      const element = text(row.element);
      if (!table || !element) continue;
      const internalType = text(row.internal_type);
      const defaultValue = text(row.default_value);
      const columnLabel = text(row.column_label).replace(/[\r\n]+/g, ' ').trim();
      const key = `${table}.${element}`;
      types.set(key, internalType);
      // Keep boolean fields (true/false) explicit so UI defaults (e.g. active=true)
      // never diverge from XML loader defaults. Omit non-boolean fields whose
      // value matches their sys_dictionary default_value (such as the unused
      // calculation script stub on sys_dictionary).
      if (internalType !== 'boolean' && defaultValue !== '') {
        defaults.set(key, defaultValue);
      }
      if (internalType === 'boolean' && columnLabel) {
        const normElem = element.toLowerCase().replace(/[^a-z0-9]+/g, '');
        const normLabel = columnLabel.toLowerCase().replace(/[^a-z0-9]+/g, '');
        if (normLabel && normLabel !== normElem) {
          labels.set(key, columnLabel);
        }
      }
    }
  }
  types.defaults = defaults;
  types.labels = labels;
  return types;
}

const PARENT_NAMES = Array.from({ length: 10 }, (_, level) => `${'super_class.'.repeat(level)}name`);

/**
 * `<table>.<column>` for every column an install fills in when a record leaves it
 * out: one with a default, its own or a parent table's. A blank there is a value.
 * A true/false column is never blank, so it is not one of them.
 */
export async function readFilledColumns(sdk, tables) {
  const names = [...tables].filter(Boolean).sort();
  const chains = new Map(names.map(name => [name, [name]]));
  const read = async (table, query, fields, limit) => sdk.listStrict(table, new URLSearchParams({
    sysparm_query: query, sysparm_fields: fields, sysparm_display_value: 'false', sysparm_limit: String(limit),
  }));
  for (let index = 0; index < names.length; index += 50) {
    for (const row of await read('sys_db_object', `nameIN${names.slice(index, index + 50).join(',')}`, PARENT_NAMES.join(','), 50)) {
      if (chains.has(text(row.name))) chains.set(text(row.name), PARENT_NAMES.map(field => text(row[field])).filter(Boolean));
    }
  }
  const owners = [...new Set([...chains.values()].flat())].sort();
  const columns = new Map(owners.map(owner => [owner, []]));
  const overrideColumns = new Map(owners.map(owner => [owner, []]));
  for (let index = 0; index < owners.length; index += 20) {
    const chunk = owners.slice(index, index + 20);
    for (const row of await read('sys_dictionary', `nameIN${chunk.join(',')}^elementISNOTEMPTY^default_valueISNOTEMPTY`, 'name,element,internal_type,default_value', 10000)) {
      if (text(row.default_value) && text(row.internal_type) !== 'boolean') columns.get(text(row.name))?.push(text(row.element));
    }
    // A dictionary override on this table or an ancestor also gives a blank an
    // install would fill in; it is not a sys_dictionary default row.
    for (const row of await read('sys_dictionary_override', `nameIN${chunk.join(',')}^elementISNOTEMPTY^default_value_override=true^default_valueISNOTEMPTY`, 'name,element,default_value', 10000)) {
      if (text(row.element) && text(row.default_value)) overrideColumns.get(text(row.name))?.push(text(row.element));
    }
  }
  return new Set([...chains].flatMap(([table, chain]) => chain.flatMap(owner => [
    ...columns.get(owner),
    ...overrideColumns.get(owner),
  ].map(element => `${table}.${element}`))));
}

/**
 * One record's readable values.
 *
 * The Table API answers with the columns the caller may read, so a column that
 * is missing from the response is reported by the caller against the
 * dictionary rather than being stored as an empty value.
 *
 * @returns {Promise<object|null>} raw field values, or null when the row is gone
 */
export async function readRecordRow(sdk, table, sysId) {
  const rows = await sdk.listStrict(table, new URLSearchParams({
    sysparm_query: `sys_id=${sysId}`,
    sysparm_display_value: 'all',
    sysparm_limit: '1',
  }));
  const row = rows[0];
  if (!row) return null;
  const values = {};
  for (const [field, value] of Object.entries(row)) {
    if (field === '_context') continue;
    values[field] = text(cellValue(value));
  }
  return values;
}

const PULL_BATCH_SIZE = 50;
const PULL_CONCURRENCY = 6;

function normalizeRecordRow(row) {
  const values = {};
  for (const [field, value] of Object.entries(row)) {
    if (field === '_context') continue;
    values[field] = text(cellValue(value));
  }
  return values;
}

async function readRecordBatch(sdk, table, entries) {
  const results = new Map();
  if (entries.length === 1) {
    const entry = entries[0];
    try {
      results.set(entry.sys_id, { ok: true, values: await readRecordRow(sdk, table, entry.sys_id) });
    } catch (error) {
      results.set(entry.sys_id, { ok: false, error });
    }
    return results;
  }

  try {
    const ids = entries.map(entry => entry.sys_id);
    const rows = await sdk.listStrict(table, new URLSearchParams({
      sysparm_query: `sys_idIN${ids.join(',')}`,
      sysparm_display_value: 'false',
      sysparm_limit: String(ids.length),
    }));
    const byId = new Map();
    for (const row of rows) {
      const id = text(cellValue(row.sys_id));
      if (id) byId.set(id, normalizeRecordRow(row));
    }
    for (const entry of entries) {
      results.set(entry.sys_id, { ok: true, values: byId.get(entry.sys_id) ?? null });
    }
    return results;
  } catch {
    // Fall back to per-record reads so each unreadable row keeps its own error.
    for (const entry of entries) {
      try {
        results.set(entry.sys_id, { ok: true, values: await readRecordRow(sdk, table, entry.sys_id) });
      } catch (error) {
        results.set(entry.sys_id, { ok: false, error });
      }
    }
    return results;
  }
}

async function runWithConcurrency(tasks, limit) {
  const results = new Array(tasks.length);
  let next = 0;
  const worker = async () => {
    while (next < tasks.length) {
      const current = next;
      next += 1;
      results[current] = await tasks[current]();
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, tasks.length) }, worker));
  return results;
}

/** The record's fields, minus the platform's, split into metadata and code. */
export function splitRecordFields(table, values, types) {
  const fields = {};
  const code = {};
  const defaults = types?.defaults instanceof Map ? types.defaults : null;
  for (const [element, value] of Object.entries(values)) {
    if (isStrippedField(element)) continue;
    const key = `${table}.${element}`;
    if (defaults && defaults.get(key) === value) continue;
    const type = types.get(key);
    const lift = type
      ? CODE_TYPES.includes(type) || isStepScript(table, element, values.variable)
      : isScriptColumn(table, element, values.variable);
    // A blank script gets no file, so one that stands against a default stays a field.
    if (lift && !(value === '' && types.filled?.has(key))) {
      // An empty script is a value, not an absence: the column exists on the
      // instance and holds nothing, so the record keeps it and the writers emit
      // an explicit empty element. Dropping it would make a script the pull
      // never saw indistinguishable from one the instance left blank.
      code[element] = value;
      continue;
    }
    // Blank where the column has a default is a value: left out, an install fills the default in.
    if (value === '' && !types?.filled?.has(key)) continue;
    fields[element] = value;
  }
  return { fields, code };
}

/** A file-safe, deterministic name for a record inside its table directory. */
export function recordSlug(record) {
  const fields = record.fields;
  const parts = [];
  const identity = fields.name
    || fields.u_name
    || fields.short_description
    || fields.u_short_description
    || fields.title
    || fields.sys_name
    || fields.number
    || fields.id;
  if (identity) parts.push(identity);
  if (record.table === 'sys_security_acl' && fields.operation) parts.push(fields.operation);
  // A dictionary row is identified by its table (name) and column (element);
  // documentation rows add the language they describe.
  if (fields.element) parts.push(fields.element);
  // An index has no name of its own: its table and its columns tell it apart.
  if (record.table === 'sys_index' && fields.col_name_string) parts.push(fields.logical_table_name, fields.col_name_string);
  if (fields.language) parts.push(fields.language);
  const cleaned = parts.join('.')
    .normalize('NFKC')
    .replace(SLUG_CLEAN, '-')
    .replace(/^[.-]+|[.-]+$/g, '')
    .slice(0, 120);
  return cleaned || record.sys_id;
}

function sortedObject(object) {
  return Object.fromEntries(Object.entries(object).sort(([left], [right]) => (
    left < right ? -1 : left > right ? 1 : 0
  )));
}

/**
 * Read the application's metadata and code into a model the planner can write.
 *
 * @param {object} sdk
 * @param {string} identifier — scope, sys_id or name
 * @param {{allowPartial?: boolean, allowMixed?: boolean}} [options]
 */
export async function pullApplication(sdk, identifier, { allowPartial = false, allowMixed = false } = {}) {
  const app = await resolveApplication(sdk, identifier);
  const repositories = await readRepositoryLink(sdk, app.sys_id);
  const versionRows = await countVersionRows(sdk, app.sys_id);

  if (repositories.length && !allowMixed) {
    const where = repositories.map(entry => `${entry.url}${entry.branch ? ` (${entry.branch})` : ''}`).join(', ');
    if (versionRows === null) {
      // The refusal below needs the count. An unmeasurable count is not a zero:
      // a source-controlled application that also moves by update sets is
      // exactly the mix KB0715422 forbids, so an unknown answer refuses too.
      throw new AppError('unverified_deployment',
        `Application "${app.name}" (${app.scope}) is linked to a repository (${where}), and its captured `
        + 'update-version count could not be measured, so jsn cannot tell whether it also moves by update sets '
        + '(KB0715422). Nothing was written.',
        'Re-run with an account that can count sys_update_version, or detach the application from source control.');
    }
    if (versionRows > 0) {
      throw new AppError('mixed_deployment',
        `Application "${app.name}" (${app.scope}) is linked to a repository (${where}) and also holds `
        + `${versionRows} captured update versions. KB0715422: an application moves by update sets or by a `
        + 'repository, never both, so jsn cannot tell which one is the source of truth. Nothing was written.',
        'Pull from the repository with its own tooling, or detach the application from source control first.');
    }
  }

  const includePackage = app.scope === 'global' && app.sys_id !== 'global';
  const metadata = await readMetadataRecords(sdk, app.sys_id, { includePackage });
  const owned = await readOwnedTables(sdk, app.sys_id);
  const tables = new Set(metadata.records.map(record => record.table));
  const types = await readFieldTypes(sdk, tables);
  types.filled = await readFilledColumns(sdk, tables);

  const records = [];
  const unreadable = [];
  const businessData = [];
  const hiddenFields = new Map();

  const toFetch = [];
  for (const entry of metadata.records) {
    if (owned.data.has(entry.table)) {
      businessData.push(entry);
    } else {
      toFetch.push(entry);
    }
  }

  const byTable = new Map();
  for (const entry of toFetch) {
    const list = byTable.get(entry.table) ?? [];
    list.push(entry);
    byTable.set(entry.table, list);
  }

  const batchTasks = [];
  for (const [table, entries] of byTable) {
    for (let i = 0; i < entries.length; i += PULL_BATCH_SIZE) {
      const chunk = entries.slice(i, i + PULL_BATCH_SIZE);
      batchTasks.push(async () => ({ table, results: await readRecordBatch(sdk, table, chunk) }));
    }
  }

  const batchOutputs = await runWithConcurrency(batchTasks, PULL_CONCURRENCY);
  const fetched = new Map();
  for (const { table, results } of batchOutputs) {
    for (const [sysId, outcome] of results) {
      fetched.set(`${table}:${sysId}`, outcome);
    }
  }

  for (const entry of toFetch) {
    const outcome = fetched.get(`${entry.table}:${entry.sys_id}`);
    if (!outcome || !outcome.ok) {
      unreadable.push({
        table: entry.table,
        sys_id: entry.sys_id,
        name: entry.update_name,
        reason: outcome?.error?.message ?? 'the record could not be read',
      });
      continue;
    }
    const values = outcome.values;
    if (!values) {
      unreadable.push({ table: entry.table, sys_id: entry.sys_id, name: entry.update_name, reason: 'the record is no longer on the instance' });
      continue;
    }
    // A column the caller cannot read never reaches the record, so the pull
    // says which ones it could not see instead of writing them as empty.
    const missing = [...types.keys()]
      .filter(key => key.startsWith(`${entry.table}.`))
      .map(key => key.slice(entry.table.length + 1))
      .filter(field => !Object.hasOwn(values, field));
    if (missing.length) {
      const known = hiddenFields.get(entry.table) ?? new Set();
      for (const field of missing) known.add(field);
      hiddenFields.set(entry.table, known);
    }
    const split = splitRecordFields(entry.table, values, types);
    records.push({ sys_id: entry.sys_id, table: entry.table, fields: split.fields, code: split.code, name: entry.update_name });
  }

const LAYOUT_CHILD_TABLES = Object.freeze([
  // `requireChildren` marks a table whose parent exists only to hold children: a
  // section holds elements, a list view holds columns, a form holds sections. A
  // flow action with no steps yet is a normal state, so its children may be
  // empty without meaning the read was filtered.
  { parentTable: 'sys_ui_section', childTable: 'sys_ui_element', fk: 'sys_ui_section', fields: 'sys_id,sys_ui_section,element,type,position', orderBy: 'position', requireChildren: true },
  { parentTable: 'sys_ui_list', childTable: 'sys_ui_list_element', fk: 'list_id', fields: 'sys_id,list_id,element,position,average_value,max_value,min_value,sum', orderBy: 'position', requireChildren: true },
  { parentTable: 'sys_ui_form', childTable: 'sys_ui_form_section', fk: 'sys_ui_form', fields: 'sys_id,sys_ui_form,sys_ui_section,position', orderBy: 'position', requireChildren: true },
  { parentTable: 'sys_hub_action_type_definition', childTable: 'sys_hub_step_instance', fk: 'action', fields: 'sys_id,action,label,step_type,order,cid,active', orderBy: 'order' },
  { parentTable: 'sys_hub_action_type_definition', childTable: 'sys_hub_action_input', fk: 'model', orderBy: 'sys_id' },
  { parentTable: 'sys_hub_action_type_definition', childTable: 'sys_hub_action_output', fk: 'model', orderBy: 'sys_id' },
  { parentTable: 'sys_hub_action_type_snapshot', childTable: 'sys_hub_step_instance', fk: 'action', fields: 'sys_id,action,label,step_type,order,cid,active', orderBy: 'order' },
  { parentTable: 'sys_hub_action_type_snapshot', childTable: 'sys_hub_action_input', fk: 'model', orderBy: 'sys_id' },
  { parentTable: 'sys_hub_action_type_snapshot', childTable: 'sys_hub_action_output', fk: 'model', orderBy: 'sys_id' },
  { parentTable: 'sys_hub_step_instance', childTable: 'sys_hub_step_ext_input', fk: 'model', orderBy: 'sys_id' },
  { parentTable: 'sys_hub_step_instance', childTable: 'sys_hub_step_ext_output', fk: 'model', orderBy: 'sys_id' },
  // Flow Designer flows and snapshots carry their triggers, action/subflow
  // instances, logic blocks, stages and variables in non-sys_metadata tables
  // (both legacy v1 and modern v2 tables).
  { parentTable: 'sys_hub_flow', childTable: 'sys_hub_trigger_instance', fk: 'flow', orderBy: 'sys_id' },
  { parentTable: 'sys_hub_flow', childTable: 'sys_hub_trigger_instance_v2', fk: 'flow', orderBy: 'sys_id' },
  { parentTable: 'sys_hub_flow', childTable: 'sys_hub_action_instance', fk: 'flow', orderBy: 'order' },
  { parentTable: 'sys_hub_flow', childTable: 'sys_hub_action_instance_v2', fk: 'flow', orderBy: 'order' },
  { parentTable: 'sys_hub_flow', childTable: 'sys_hub_sub_flow_instance', fk: 'flow', orderBy: 'order' },
  { parentTable: 'sys_hub_flow', childTable: 'sys_hub_sub_flow_instance_v2', fk: 'flow', orderBy: 'order' },
  { parentTable: 'sys_hub_flow', childTable: 'sys_hub_flow_logic', fk: 'flow', orderBy: 'order' },
  { parentTable: 'sys_hub_flow', childTable: 'sys_hub_flow_logic_instance_v2', fk: 'flow', orderBy: 'order' },
  { parentTable: 'sys_hub_flow', childTable: 'sys_hub_flow_stage', fk: 'flow', orderBy: 'order' },
  { parentTable: 'sys_hub_flow', childTable: 'sys_hub_flow_input', fk: 'model', orderBy: 'sys_id' },
  { parentTable: 'sys_hub_flow', childTable: 'sys_hub_flow_output', fk: 'model', orderBy: 'sys_id' },
  { parentTable: 'sys_hub_flow', childTable: 'sys_hub_flow_variable', fk: 'model', orderBy: 'sys_id' },
  { parentTable: 'sys_hub_flow', childTable: 'sys_hub_pill_compound', fk: 'attached_to', orderBy: 'sys_id' },
  { parentTable: 'sys_hub_flow', childTable: 'sys_flow_cat_variable_model', fk: 'id', orderBy: 'sys_id' },
  { parentTable: 'sys_hub_flow', childTable: 'sys_flow_trigger_plan', fk: 'plan_id', orderBy: 'sys_id' },
  { parentTable: 'sys_hub_flow_snapshot', childTable: 'sys_hub_trigger_instance', fk: 'flow', orderBy: 'sys_id' },
  { parentTable: 'sys_hub_flow_snapshot', childTable: 'sys_hub_trigger_instance_v2', fk: 'flow', orderBy: 'sys_id' },
  { parentTable: 'sys_hub_flow_snapshot', childTable: 'sys_hub_action_instance', fk: 'flow', orderBy: 'order' },
  { parentTable: 'sys_hub_flow_snapshot', childTable: 'sys_hub_action_instance_v2', fk: 'flow', orderBy: 'order' },
  { parentTable: 'sys_hub_flow_snapshot', childTable: 'sys_hub_sub_flow_instance', fk: 'flow', orderBy: 'order' },
  { parentTable: 'sys_hub_flow_snapshot', childTable: 'sys_hub_sub_flow_instance_v2', fk: 'flow', orderBy: 'order' },
  { parentTable: 'sys_hub_flow_snapshot', childTable: 'sys_hub_flow_logic', fk: 'flow', orderBy: 'order' },
  { parentTable: 'sys_hub_flow_snapshot', childTable: 'sys_hub_flow_logic_instance_v2', fk: 'flow', orderBy: 'order' },
  { parentTable: 'sys_hub_flow_snapshot', childTable: 'sys_hub_flow_stage', fk: 'flow', orderBy: 'order' },
  { parentTable: 'sys_hub_flow_snapshot', childTable: 'sys_hub_flow_input', fk: 'model', orderBy: 'sys_id' },
  { parentTable: 'sys_hub_flow_snapshot', childTable: 'sys_hub_flow_output', fk: 'model', orderBy: 'sys_id' },
  { parentTable: 'sys_hub_flow_snapshot', childTable: 'sys_hub_flow_variable', fk: 'model', orderBy: 'sys_id' },
  { parentTable: 'sys_hub_flow_snapshot', childTable: 'sys_hub_pill_compound', fk: 'attached_to', orderBy: 'sys_id' },
  { parentTable: 'sys_hub_flow_snapshot', childTable: 'sys_flow_cat_variable_model', fk: 'id', orderBy: 'sys_id' },
  // Grandchildren: step scripts, input values (sys_variable_value) and data
  // pills (sys_element_mapping) for flow/action instances and steps.
  { parentTable: 'sys_hub_step_instance', childTable: 'sys_variable_value', fk: 'document_key', orderBy: 'order' },
  { parentTable: 'sys_hub_step_instance', childTable: 'sys_element_mapping', fk: 'id', orderBy: 'sys_id' },
  { parentTable: 'sys_hub_action_instance', childTable: 'sys_variable_value', fk: 'document_key', orderBy: 'order' },
  { parentTable: 'sys_hub_action_instance', childTable: 'sys_element_mapping', fk: 'id', orderBy: 'sys_id' },
  { parentTable: 'sys_hub_trigger_instance', childTable: 'sys_variable_value', fk: 'document_key', orderBy: 'order' },
  { parentTable: 'sys_hub_trigger_instance', childTable: 'sys_element_mapping', fk: 'id', orderBy: 'sys_id' },
  { parentTable: 'sys_hub_sub_flow_instance', childTable: 'sys_variable_value', fk: 'document_key', orderBy: 'order' },
  { parentTable: 'sys_hub_sub_flow_instance', childTable: 'sys_element_mapping', fk: 'id', orderBy: 'sys_id' },
  { parentTable: 'sys_hub_flow_logic', childTable: 'sys_variable_value', fk: 'document_key', orderBy: 'order' },
  { parentTable: 'sys_hub_flow_logic', childTable: 'sys_element_mapping', fk: 'id', orderBy: 'sys_id' },
  // An ATF step keeps its inputs, script included, the same two ways. The table
  // and document type are part of the query: both child tables are shared by
  // other parents, and a row naming another document is not this step's input.
  { parentTable: 'sys_atf_step', childTable: 'sys_variable_value', fk: 'document_key', orderBy: 'order',
    match: { document: 'sys_atf_step' }, expectChildren: true },
  { parentTable: 'sys_atf_step', childTable: 'sys_element_mapping', fk: 'id', orderBy: 'sys_id',
    match: { table: 'var__m_atf_input_variable' } },
  { parentTable: 'sys_ui_related_list', childTable: 'sys_ui_related_list_entry', fk: 'list_id', orderBy: 'position' },
]);

const LAYOUT_PAGE_SIZE = 1000;
const LAYOUT_MAX_PAGES = 100;

const DICTIONARY_CHILD_TABLES = new Set([
  'sys_hub_flow_input', 'sys_hub_flow_output', 'sys_hub_flow_variable',
  'sys_hub_action_input', 'sys_hub_action_output',
  'sys_hub_step_ext_input', 'sys_hub_step_ext_output',
]);

async function readLayoutChildRecords(sdk, records, { allowPartial = false, defaults = null } = {}) {
  const extra = [];
  const skipped = [];
  const empty = [];
  const seen = new Set(records.map(r => `${r.table}:${r.sys_id}`));
  const present = new Set(records.map(r => r.table));
  const childTables = LAYOUT_CHILD_TABLES.filter(spec => present.has(spec.parentTable) && present.add(spec.childTable)).map(spec => spec.childTable);
  const filled = await readFilledColumns(sdk, new Set(childTables));
  // A layout read that fails is not "the form has no elements": the parents are
  // written either way, so swallowing the error ships a project that claims a
  // complete layout it does not have. Refuse the pull instead, unless the caller
  // asked for a partial read and the rows are reported as skipped.
  const refuse = (spec, reason) => {
    if (!allowPartial) {
      throw new AppError('layout_read_failed',
        `${spec.childTable} rows belonging to ${spec.parentTable} could not be read: ${reason}\n`
        + 'A project written without them would claim a complete layout it does not have. Nothing was written.',
        `Ask an instance admin for read access to ${spec.childTable}, or re-run with --partial to pull the rest.`);
    }
    skipped.push({ table: spec.childTable, parentTable: spec.parentTable, reason });
  };
  for (const spec of LAYOUT_CHILD_TABLES) {
    const parentIds = [...records, ...extra].filter(r => r.table === spec.parentTable).map(r => r.sys_id);
    if (!parentIds.length) continue;
    for (let i = 0; i < parentIds.length; i += PULL_BATCH_SIZE) {
      const chunk = parentIds.slice(i, i + PULL_BATCH_SIZE);
      let read = 0;
      let failed = false;
      // One GET capped at 1,000 rows truncates a large layout silently, so the
      // read pages until a short page proves the end.
      for (let page = 0; page < LAYOUT_MAX_PAGES; page += 1) {
        let rows;
        try {
          const matchTerms = Object.entries(spec.match ?? {}).map(([field, value]) => `${field}=${value}`);
          const params = new URLSearchParams({
            sysparm_query: [`${spec.fk}IN${chunk.join(',')}`, ...matchTerms, `ORDERBY${spec.orderBy}`].join('^'),
            sysparm_display_value: 'false',
            sysparm_limit: String(LAYOUT_PAGE_SIZE),
            sysparm_offset: String(page * LAYOUT_PAGE_SIZE),
          });
          if (spec.fields) params.set('sysparm_fields', spec.fields);
          rows = await sdk.listStrict(spec.childTable, params);
        } catch (error) {
          refuse(spec, firstLine(error?.message ?? error));
          failed = true;
          break;
        }
        read += rows.length;
        for (const row of rows) {
          const sysId = text(cellValue(row.sys_id));
          if (!isSysId(sysId) || seen.has(`${spec.childTable}:${sysId}`)) continue;
          // A server or transport that returns a row outside the requested
          // owners, or of another document type, must not attach it here.
          const owner = text(cellValue(row[spec.fk]));
          if (owner && !chunk.includes(owner)) continue;
          if (Object.entries(spec.match ?? {}).some(([field, expected]) => {
            const actual = text(cellValue(row[field]));
            return actual !== '' && actual !== expected;
          })) continue;
          seen.add(`${spec.childTable}:${sysId}`);
          const fields = {};
          for (const [key, val] of Object.entries(row)) {
            if (isStrippedField(key)) continue;
            const s = text(cellValue(val));
            if (s === '' && !filled.has(`${spec.childTable}.${key}`)) continue;
            if (defaults) {
              const def = defaults.get(`${spec.childTable}.${key}`)
                ?? (DICTIONARY_CHILD_TABLES.has(spec.childTable) ? defaults.get(`sys_dictionary.${key}`) : undefined);
              if (def !== undefined && def.replace(/\r\n/g, '\n') === s.replace(/\r\n/g, '\n')) continue;
            }
            if (GZIP_JSON_FIELDS.has(`${spec.childTable}.${key}`) && s.startsWith('H4sI')) {
              try {
                fields[key] = JSON.parse(gunzipSync(Buffer.from(s, 'base64')).toString('utf8'));
                continue;
              } catch {
                // Fall back to raw base64 string if payload is not valid gzipped JSON.
              }
            }
            fields[key] = s;
          }
          extra.push({ sys_id: sysId, table: spec.childTable, fields, code: {}, name: '' });
        }
        if (rows.length < LAYOUT_PAGE_SIZE) break;
        if (page === LAYOUT_MAX_PAGES - 1) {
          refuse(spec, `${LAYOUT_MAX_PAGES * LAYOUT_PAGE_SIZE} rows is this pull's paging ceiling and the read was not finished`);
        }
      }
      // A row-level read ACL does not fail: the table API answers 200 with an
      // empty result array, so a refused read of `sys_ui_element` looks exactly
      // like a section with no elements. Writing that out empties every form on
      // the application and calls it a success, so a chunk that proves nothing
      // is reported instead of trusted.
      if (!failed && read === 0 && spec.requireChildren) {
        refuse(spec, `0 rows came back for ${chunk.length} ${spec.parentTable} parent(s), so the layout is unreadable rather than empty`);
      }
      // A step can have no input, so this is said and not refused.
      if (!failed && read === 0 && spec.expectChildren) empty.push({ table: spec.childTable, parentTable: spec.parentTable, parents: chunk.length });
    }
  }
  return { extra, skipped, empty };
}

  if (unreadable.length && !allowPartial) {
    const listed = unreadable.slice(0, 10).map(entry => `  - ${entry.table} ${entry.sys_id}: ${entry.reason}`).join('\n');
    const more = unreadable.length > 10 ? `\n  ... and ${unreadable.length - 10} more` : '';
    throw new AppError('unreadable_records',
      `${unreadable.length} of the application's ${metadata.records.length} records could not be read:\n${listed}${more}\n`
      + 'A project written without them would claim a completeness it does not have. Nothing was written.',
      'Ask an instance admin for read access to those tables, or re-run with --partial to pull what is readable.');
  }

async function annotateChoiceDefaultComments(sdk, records) {
  const defaultCandidates = records.filter(r => (
    r.table === 'sys_dictionary'
    && r.fields?.name
    && r.fields?.element
    && r.fields?.default_value
    && (r.fields?.internal_type === 'choice' || (r.fields?.choice && r.fields.choice !== '0'))
  ));
  const choiceFieldCandidates = records.filter(r => (
    r.table === 'sys_dictionary' && r.fields?.choice !== undefined && r.fields.choice !== ''
  ));
  if (!defaultCandidates.length && !choiceFieldCandidates.length) return;
  const tableNames = [...new Set([
    ...defaultCandidates.map(r => r.fields.name),
    ...(choiceFieldCandidates.length ? ['sys_dictionary'] : []),
  ])].sort();
  const labels = new Map();
  try {
    for (let i = 0; i < tableNames.length; i += 20) {
      const chunk = tableNames.slice(i, i + 20);
      const rows = await sdk.listStrict('sys_choice', new URLSearchParams({
        sysparm_query: `nameIN${chunk.join(',')}^inactive=false`,
        sysparm_fields: 'name,element,value,label',
        sysparm_display_value: 'false',
        sysparm_limit: '10000',
      }));
      for (const row of rows) {
        const key = `${text(row.name)}.${text(row.element)}.${text(row.value)}`;
        const label = text(row.label).replace(/[\r\n]+/g, ' ').trim();
        if (label && !labels.has(key)) labels.set(key, label);
      }
    }
  } catch {
    return;
  }
  for (const record of defaultCandidates) {
    const val = record.fields.default_value;
    const label = labels.get(`${record.fields.name}.${record.fields.element}.${val}`);
    if (label && label !== val) {
      record.fieldComments = { ...(record.fieldComments ?? {}), default_value: label };
    }
  }
  for (const record of choiceFieldCandidates) {
    const val = record.fields.choice;
    const label = labels.get(`sys_dictionary.choice.${val}`);
    if (label && label !== val) {
      record.fieldComments = { ...(record.fieldComments ?? {}), choice: label };
    }
  }
}

async function readChoiceRecords(sdk, records, { allowPartial = false } = {}) {
  const choiceSets = records.filter(r => r.table === 'sys_choice_set' && r.fields?.name && r.fields?.element);
  if (!choiceSets.length) return { extra: [], replacedSetIds: new Set(), skipped: [] };
  const tableNames = [...new Set(choiceSets.map(r => r.fields.name))].sort();
  const wantedPairs = new Set(choiceSets.map(r => `${r.fields.name}:${r.fields.element}`));
  const seen = new Set(records.filter(r => r.table === 'sys_choice').map(r => r.sys_id));
  const extra = [];
  const skipped = [];
  for (let i = 0; i < tableNames.length; i += 20) {
    const chunk = tableNames.slice(i, i + 20);
    let rows;
    try {
      rows = await sdk.listStrict('sys_choice', new URLSearchParams({
        sysparm_query: `nameIN${chunk.join(',')}^ORDERBYsequence`,
        sysparm_display_value: 'false',
        sysparm_limit: '10000',
      }));
    } catch (error) {
      if (!allowPartial) {
        throw new AppError('layout_read_failed',
          `sys_choice rows belonging to sys_choice_set could not be read: ${firstLine(error?.message ?? error)}\n`
          + 'A project written without them would drop the table choices. Nothing was written.',
          'Ask an instance admin for read access to sys_choice, or re-run with --partial to pull the rest.');
      }
      skipped.push({ table: 'sys_choice', parentTable: 'sys_choice_set', reason: firstLine(error?.message ?? error) });
      return { extra: [], replacedSetIds: new Set(), skipped };
    }
    for (const row of rows) {
      const sysId = text(cellValue(row.sys_id));
      const name = text(cellValue(row.name));
      const element = text(cellValue(row.element));
      if (!isSysId(sysId) || seen.has(sysId) || !wantedPairs.has(`${name}:${element}`)) continue;
      seen.add(sysId);
      const fields = {};
      for (const [key, val] of Object.entries(row)) {
        if (isStrippedField(key)) continue;
        const s = text(cellValue(val));
        if (s !== '') fields[key] = s;
      }
      extra.push({ sys_id: sysId, table: 'sys_choice', fields, code: {}, name: '' });
    }
  }
  const replacedSetIds = extra.length ? new Set(choiceSets.map(r => r.sys_id)) : new Set();
  return { extra, replacedSetIds, skipped };
}

  const layout = await readLayoutChildRecords(sdk, records, { allowPartial, defaults: types.defaults });
  records.push(...layout.extra);
  const choices = await readChoiceRecords(sdk, records, { allowPartial });
  if (choices.replacedSetIds.size) {
    for (let i = records.length - 1; i >= 0; i -= 1) {
      if (records[i].table === 'sys_choice_set' && choices.replacedSetIds.has(records[i].sys_id)) {
        records.splice(i, 1);
      }
    }
  }
  records.push(...choices.extra);
async function annotateFlowReferenceComments(sdk, records) {
  const refSpecs = [
    { childTable: 'sys_hub_action_instance_v2', field: 'action_type', targetTable: 'sys_hub_action_type_base' },
    { childTable: 'sys_hub_action_instance', field: 'action_type', targetTable: 'sys_hub_action_type_base' },
    { childTable: 'sys_hub_trigger_instance_v2', field: 'trigger_definition', targetTable: 'sys_hub_trigger_definition' },
    { childTable: 'sys_hub_trigger_instance', field: 'trigger_definition', targetTable: 'sys_hub_trigger_definition' },
    { childTable: 'sys_hub_sub_flow_instance_v2', field: 'subflow', targetTable: 'sys_hub_flow' },
    { childTable: 'sys_hub_sub_flow_instance', field: 'subflow', targetTable: 'sys_hub_flow' },
    { childTable: 'sys_hub_flow_logic_instance_v2', field: 'logic_definition', targetTable: 'sys_hub_flow_logic_definition' },
    { childTable: 'sys_hub_flow_logic', field: 'logic_definition', targetTable: 'sys_hub_flow_logic_definition' },
  ];
  const byTarget = new Map();
  for (const spec of refSpecs) {
    for (const record of records) {
      if (record.table !== spec.childTable) continue;
      const id = record.fields?.[spec.field];
      if (!isSysId(id)) continue;
      const set = byTarget.get(spec.targetTable) ?? new Set();
      set.add(id);
      byTarget.set(spec.targetTable, set);
    }
  }
  if (!byTarget.size) return;
  const names = new Map();
  for (const [targetTable, ids] of byTarget) {
    const idList = [...ids].sort();
    try {
      for (let i = 0; i < idList.length; i += 50) {
        const chunk = idList.slice(i, i + 50);
        const rows = await sdk.listStrict(targetTable, new URLSearchParams({
          sysparm_query: `sys_idIN${chunk.join(',')}`,
          sysparm_fields: 'sys_id,name',
          sysparm_display_value: 'false',
          sysparm_limit: String(chunk.length),
        }));
        for (const row of rows) {
          const id = text(cellValue(row.sys_id));
          const name = text(cellValue(row.name)).replace(/[\r\n]+/g, ' ').trim();
          if (id && name) names.set(`${targetTable}:${id}`, name);
        }
      }
    } catch {
      // Best-effort annotation only.
    }
  }
  for (const spec of refSpecs) {
    for (const record of records) {
      if (record.table !== spec.childTable) continue;
      const id = record.fields?.[spec.field];
      const name = names.get(`${spec.targetTable}:${id}`);
      if (name) {
        record.fieldComments = { ...(record.fieldComments ?? {}), [spec.field]: name };
      }
    }
  }
}

  await annotateChoiceDefaultComments(sdk, records);
  await annotateFlowReferenceComments(sdk, records);
  if (types.labels?.size) {
    for (const record of records) {
      for (const key of Object.keys(record.fields ?? {})) {
        if (record.fieldComments?.[key]) continue;
        const label = types.labels.get(`${record.table}.${key}`)
          ?? (DICTIONARY_CHILD_TABLES.has(record.table) ? types.labels.get(`sys_dictionary.${key}`) : undefined);
        if (label) {
          record.fieldComments = { ...(record.fieldComments ?? {}), [key]: label };
        }
      }
    }
  }

  // The application row itself is app.js; the fields app.js cannot carry are
  // reported rather than dropped quietly.
  let appFields = {};
  try {
    appFields = (await readRecordRow(sdk, APP_TABLE, app.sys_id)) ?? {};
  } catch {
    // The application row was already read; this only fills the report.
  }
  const notRepresentable = Object.keys(appFields)
    .filter(field => !isStrippedField(field) && !['name', 'scope', 'version', 'short_description', 'source'].includes(field))
    .filter(field => appFields[field] !== '')
    .sort();

  return {
    app,
    repositories,
    records,
    unreadable,
    layoutSkipped: layout.skipped,
    layoutEmpty: layout.empty,
    businessData,
    businessTables: [...owned.data].sort(),
    hiddenFields: Object.fromEntries([...hiddenFields].map(([table, fields]) => [table, [...fields].sort()])),
    notRepresentable,
    metadata: {
      total: metadata.total,
      counted: metadata.counted,
      listed: metadata.records.length,
      deleted: metadata.deleted,
    },
    versions: versionRows,
  };
}

/**
 * A slug no other record in the table has, compared without case.
 *
 * macOS and Windows are case-insensitive, so `Room` and `room` are one file
 * there. A single-file record `foo.js` and a folder record `foo.js/` are also
 * one path, so a stem ending `.js` also reserves its stem without that suffix
 * and a stem reserves `<stem>.js`. A collision is resolved from the record's own
 * sys_id, never from the order records arrived in, so the same project is
 * produced every time.
 */
function allocateSlug(taken, record) {
  const base = recordSlug(record);
  const key = value => value.toLowerCase();
  const clashes = (value) => {
    const name = key(value);
    return taken.has(name)
      || taken.has(`${name}.js`)
      || (name.endsWith('.js') && taken.has(name.slice(0, -'.js'.length)));
  };
  const allocate = (value) => {
    if (clashes(value)) return false;
    taken.add(key(value));
    return true;
  };
  if (allocate(base)) return base;
  const short = `${base}-${record.sys_id.slice(0, 8)}`;
  if (allocate(short)) return short;
  const full = `${base}-${record.sys_id}`;
  if (!allocate(full)) {
    throw new AppError('duplicate_slug',
      `Two records in ${record.table} resolve to the same file name (${base}) and the same identity. `
      + 'Nothing was written.');
  }
  return full;
}

/**
 * The files a pulled application becomes: `app.js`, one JSON record per
 * record (or one record file per grouping the project already declares), and
 * one `.js` file per lifted code field.
 *
 * A record whose identity (`table` + `sys_id`) has a committed tombstone is
 * left out of the plan. The tombstone is the project's delete intent for that
 * row, and a pull must never overwrite that intent by writing the identity
 * back as a live record. Such a record is reported in `tombstoned` so the
 * caller can say the instance still holds a row the project has deleted.
 *
 * Grouping is source layout too: `grouping` is the layout read from the project
 * on disk (`readProjectGrouping`), and a pulled row that an existing record file
 * lists as its child is written back into that file. Without it every record is
 * its own file.
 *
 * @param {object} model — from pullApplication
 * @param {{backend?: string, tombstones?: Map<string,object>, grouping?: object|null}} [options]
 * @returns {{appJs: string, manifest: object, files: Map<string, string>,
 *   identity: object, tombstoned: object[], grouping: {grouped: object[], dropped: object[], ungrouped: object[]}}}
 */
const EXTRA_ASSET_FIELDS = Object.freeze({
  sp_widget: Object.freeze({ template: '.html', css: '.scss' }),
  sp_page: Object.freeze({ css: '.scss' }),
  sp_theme: Object.freeze({ css_variables: '.scss' }),
  sp_css: Object.freeze({ css: '.scss' }),
  sys_ui_page: Object.freeze({ html: '.html' }),
  sys_ui_macro: Object.freeze({ xml: '.xml' }),
});

function serializeChildTree(node) {
  const mergedFields = { ...node.record.fields };
  for (const [field, value] of Object.entries(node.record.code ?? {})) {
    if (value !== '') mergedFields[field] = value;
  }
  const out = {
    sys_id: node.record.sys_id,
    table: node.record.table,
    fields: sortedObject(mergedFields),
  };
  if (node.record.fieldComments) {
    Object.defineProperty(out, 'fieldComments', { value: node.record.fieldComments, enumerable: false });
  }
  if (node.children.length) {
    out.children = node.children.map(serializeChildTree);
  }
  return out;
}

/**
 * Automatically group well-known parent/child hierarchies on a fresh pull:
 *   - sys_db_object -> sys_dictionary -> sys_dictionary_override
 *   - sp_page -> sp_container -> sp_row -> sp_column -> sp_instance
 *   - sys_ui_policy -> sys_ui_policy_action
 *   - sys_security_acl -> sys_security_acl_role
 */
function autoGroupRecords(ordered, claimedByDisk, customGrouping = null) {
  const nodes = new Map(ordered.map(record => [recordIdentity(record), { record, children: [] }]));
  const grouped = new Set();

  const tablesByName = new Map();
  const dictsByTableAndElement = new Map();
  const byTableAndId = new Map();

  for (const record of ordered) {
    const id = recordIdentity(record);
    if (claimedByDisk.has(id)) continue;
    byTableAndId.set(`${record.table}:${record.sys_id}`, nodes.get(id));
    if (record.table === 'sys_db_object' && record.fields.name) {
      tablesByName.set(record.fields.name, nodes.get(id));
    }
    if (record.table === 'sys_dictionary' && record.fields.name && record.fields.element) {
      dictsByTableAndElement.set(`${record.fields.name}:${record.fields.element}`, nodes.get(id));
    }
  }

  const flowVariableOwner = name => /^var__m_sys_hub_(?:flow|action)_(?:input|output|variable)_([0-9a-f]{32})$/.exec(name ?? '')?.[1];
  const attach = (parentNode, childRecord) => {
    const childId = recordIdentity(childRecord);
    if (!parentNode || claimedByDisk.has(childId) || grouped.has(childId)) return;
    parentNode.children.push(nodes.get(childId));
    grouped.add(childId);
  };

  for (const record of ordered) {
    if (record.table === 'sys_dictionary_override' && record.fields.name && record.fields.element) {
      attach(dictsByTableAndElement.get(`${record.fields.name}:${record.fields.element}`), record);
    } else if ((record.table === 'sys_documentation' || record.table === 'sys_choice') && flowVariableOwner(record.fields.name)) {
      const ownerId = flowVariableOwner(record.fields.name);
      attach(byTableAndId.get(`sys_hub_flow:${ownerId}`)
        ?? byTableAndId.get(`sys_hub_flow_snapshot:${ownerId}`)
        ?? byTableAndId.get(`sys_hub_action_type_definition:${ownerId}`)
        ?? byTableAndId.get(`sys_hub_action_type_snapshot:${ownerId}`), record);
    } else if (record.table === 'sys_documentation' && record.fields.name) {
      if (record.fields.element) {
        attach(dictsByTableAndElement.get(`${record.fields.name}:${record.fields.element}`)
          ?? tablesByName.get(record.fields.name), record);
      } else {
        attach(tablesByName.get(record.fields.name), record);
      }
    } else if ((record.table === 'sys_choice_set' || record.table === 'sys_choice') && record.fields.name) {
      attach((record.fields.element ? dictsByTableAndElement.get(`${record.fields.name}:${record.fields.element}`) : null)
        ?? tablesByName.get(record.fields.name), record);
    } else if (record.table === 'ua_table_licensing_config' && record.fields.name) {
      attach(tablesByName.get(record.fields.name), record);
    } else if (record.table === 'sys_number' && record.fields.category) {
      attach(tablesByName.get(record.fields.category), record);
    } else if (record.table === 'sys_dictionary' && record.fields.name) {
      attach(tablesByName.get(record.fields.name), record);
    } else if (record.table === 'sp_instance' && record.fields.sp_column) {
      attach(byTableAndId.get(`sp_column:${record.fields.sp_column}`), record);
    } else if (record.table === 'sp_column' && record.fields.sp_row) {
      attach(byTableAndId.get(`sp_row:${record.fields.sp_row}`), record);
    } else if (record.table === 'sp_row' && record.fields.sp_container) {
      attach(byTableAndId.get(`sp_container:${record.fields.sp_container}`), record);
    } else if (record.table === 'sp_container' && record.fields.sp_page) {
      attach(byTableAndId.get(`sp_page:${record.fields.sp_page}`), record);
    } else if (record.table === 'sys_ui_policy_action' && record.fields.ui_policy) {
      attach(byTableAndId.get(`sys_ui_policy:${record.fields.ui_policy}`), record);
    } else if (record.table === 'sys_security_acl_role' && record.fields.sys_security_acl) {
      attach(byTableAndId.get(`sys_security_acl:${record.fields.sys_security_acl}`), record);
    } else if ((record.table === 'sys_hub_action_input' || record.table === 'sys_hub_action_output') && record.fields.model) {
      attach(byTableAndId.get(`sys_hub_action_type_definition:${record.fields.model}`)
        ?? byTableAndId.get(`sys_hub_action_type_snapshot:${record.fields.model}`), record);
    } else if (record.table === 'sys_hub_step_instance' && record.fields.action) {
      attach(byTableAndId.get(`sys_hub_action_type_definition:${record.fields.action}`)
        ?? byTableAndId.get(`sys_hub_action_type_snapshot:${record.fields.action}`), record);
    } else if ((record.table === 'sys_hub_step_ext_input' || record.table === 'sys_hub_step_ext_output') && record.fields.model) {
      attach(byTableAndId.get(`sys_hub_step_instance:${record.fields.model}`), record);
    } else if (record.table === 'sys_hub_action_type_snapshot' && record.fields.parent_action) {
      attach(byTableAndId.get(`sys_hub_action_type_definition:${record.fields.parent_action}`), record);
    } else if (record.table === 'sys_hub_flow_snapshot' && record.fields.parent_flow) {
      attach(byTableAndId.get(`sys_hub_flow:${record.fields.parent_flow}`), record);
    } else if (record.table === 'sys_hub_pill_compound' && record.fields.attached_to) {
      attach(byTableAndId.get(`sys_hub_flow:${record.fields.attached_to}`)
        ?? byTableAndId.get(`sys_hub_flow_snapshot:${record.fields.attached_to}`), record);
    } else if (record.table === 'sys_flow_cat_variable_model' && record.fields.id) {
      attach(byTableAndId.get(`sys_hub_flow:${record.fields.id}`)
        ?? byTableAndId.get(`sys_hub_flow_snapshot:${record.fields.id}`), record);
    } else if (record.table === 'sys_flow_trigger_plan' && record.fields.plan_id) {
      attach(byTableAndId.get(`sys_hub_flow:${record.fields.plan_id}`), record);
    } else if ((record.table === 'sys_hub_trigger_instance' || record.table === 'sys_hub_trigger_instance_v2'
      || record.table === 'sys_hub_action_instance' || record.table === 'sys_hub_action_instance_v2'
      || record.table === 'sys_hub_sub_flow_instance' || record.table === 'sys_hub_sub_flow_instance_v2'
      || record.table === 'sys_hub_flow_logic' || record.table === 'sys_hub_flow_logic_instance_v2'
      || record.table === 'sys_hub_flow_stage') && record.fields.flow) {
      attach(byTableAndId.get(`sys_hub_flow:${record.fields.flow}`)
        ?? byTableAndId.get(`sys_hub_flow_snapshot:${record.fields.flow}`), record);
    } else if ((record.table === 'sys_hub_flow_input' || record.table === 'sys_hub_flow_output'
      || record.table === 'sys_hub_flow_variable') && record.fields.model) {
      attach(byTableAndId.get(`sys_hub_flow:${record.fields.model}`)
        ?? byTableAndId.get(`sys_hub_flow_snapshot:${record.fields.model}`), record);
    } else if (record.table === 'sys_variable_value' && record.fields.document_key) {
      const key = record.fields.document_key;
      const document = record.fields.document ?? '';
      const flowOwner = () => byTableAndId.get(`sys_hub_step_instance:${key}`)
        ?? byTableAndId.get(`sys_hub_action_instance:${key}`)
        ?? byTableAndId.get(`sys_hub_trigger_instance:${key}`)
        ?? byTableAndId.get(`sys_hub_sub_flow_instance:${key}`)
        ?? byTableAndId.get(`sys_hub_flow_logic:${key}`);
      const owner = document === 'sys_atf_step'
        ? byTableAndId.get(`sys_atf_step:${key}`)
        : (flowOwner() ?? (document ? null : byTableAndId.get(`sys_atf_step:${key}`)));
      attach(owner, record);
    } else if (record.table === 'sys_element_mapping' && record.fields.id) {
      const key = record.fields.id;
      const table = record.fields.table ?? '';
      const flowOwner = () => byTableAndId.get(`sys_hub_step_instance:${key}`)
        ?? byTableAndId.get(`sys_hub_action_instance:${key}`)
        ?? byTableAndId.get(`sys_hub_trigger_instance:${key}`)
        ?? byTableAndId.get(`sys_hub_sub_flow_instance:${key}`)
        ?? byTableAndId.get(`sys_hub_flow_logic:${key}`);
      const owner = table === 'var__m_atf_input_variable'
        ? byTableAndId.get(`sys_atf_step:${key}`)
        : (flowOwner() ?? (table ? null : byTableAndId.get(`sys_atf_step:${key}`)));
      attach(owner, record);
    } else if (record.table === 'sys_properties_category_m2m' && record.fields.category) {
      attach(byTableAndId.get(`sys_properties_category:${record.fields.category}`), record);
    } else if (record.table === 'sys_embedded_tour_step' && record.fields.guide) {
      attach(byTableAndId.get(`sys_embedded_tour_guide:${record.fields.guide}`), record);
    } else if (record.table === 'sys_app_module' && record.fields.application) {
      attach(byTableAndId.get(`sys_app_application:${record.fields.application}`), record);
    } else if (record.table === 'sys_ui_element' && record.fields.sys_ui_section) {
      attach(byTableAndId.get(`sys_ui_section:${record.fields.sys_ui_section}`), record);
    } else if (record.table === 'sys_ui_list_element' && record.fields.list_id) {
      attach(byTableAndId.get(`sys_ui_list:${record.fields.list_id}`), record);
    } else if (record.table === 'sys_ui_form_section' && record.fields.sys_ui_form) {
      attach(byTableAndId.get(`sys_ui_form:${record.fields.sys_ui_form}`), record);
    } else if (record.table === 'sys_ui_related_list_entry' && record.fields.list_id) {
      attach(byTableAndId.get(`sys_ui_related_list:${record.fields.list_id}`), record);
    } else if (customGrouping) {
      for (const [parentTable, childrenMap] of Object.entries(customGrouping)) {
        const rule = childrenMap?.[record.table];
        if (rule?.fk && record.fields[rule.fk]) {
          attach(byTableAndId.get(`${parentTable}:${record.fields[rule.fk]}`), record);
          break;
        }
      }
    }
  }

  return { nodes, grouped };
}

function stripInheritedFields(parentTable, parentRecord, child) {
  const inherited = childInheritedFields(parentTable, child.table, parentRecord);
  const stripped = {};
  for (const [key, value] of Object.entries(child.fields ?? {})) {
    if (Object.hasOwn(inherited, key) && inherited[key] === value) continue;
    stripped[key] = value;
  }
  return stripped;
}

// A generated `const <name> = …` is TypeScript-free JavaScript that the project
// reader parses on the way back in, so the name can be no reserved word. The
// short list this replaces let a column named `case` (and `new`, `package`,
// `this`, …) produce a file the pull itself could not read.
const RESERVED_IDENTIFIERS = new Set([
  'await', 'break', 'case', 'catch', 'class', 'const', 'continue', 'debugger',
  'default', 'delete', 'do', 'else', 'enum', 'export', 'extends', 'false',
  'finally', 'for', 'function', 'if', 'implements', 'import', 'in',
  'instanceof', 'interface', 'let', 'new', 'null', 'package', 'private',
  'protected', 'public', 'return', 'static', 'super', 'switch', 'this',
  'throw', 'true', 'try', 'typeof', 'var', 'void', 'while', 'with', 'yield',
  // Not reserved, but a binding of this name shadows a global or a literal the
  // generated file and any script around it may rely on.
  'arguments', 'eval', 'NaN', 'Infinity', 'undefined',
]);

function toSafeIdentifier(raw, fallback, usedNames) {
  let base = String(raw || '').replace(/[^a-zA-Z0-9_$]/g, '_').replace(/^(\d)/, '_$1');
  if (!base || RESERVED_IDENTIFIERS.has(base)) {
    base = fallback;
  }
  if (!usedNames.has(base)) {
    usedNames.add(base);
    return base;
  }
  let n = 2;
  while (usedNames.has(`${base}_${n}`)) n += 1;
  const unique = `${base}_${n}`;
  usedNames.add(unique);
  return unique;
}

const JS_IDENTIFIER = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

function jsKey(key) {
  return JS_IDENTIFIER.test(key) ? key : JSON.stringify(key);
}

const CHILD_LEAD_FIELDS = [
  'sequence', 'name', 'label', 'column_label', 'element', 'title',
  'short_description', 'operation', 'value', 'order', 'position',
];

function orderChildFields(fields) {
  const ordered = {};
  for (const key of CHILD_LEAD_FIELDS) {
    if (Object.hasOwn(fields, key)) ordered[key] = fields[key];
  }
  for (const key of Object.keys(fields).sort()) {
    if (!Object.hasOwn(ordered, key)) ordered[key] = fields[key];
  }
  return ordered;
}

const CHILD_IDENTITY_FIELDS = new Set(CHILD_LEAD_FIELDS);

function computeSharedDefaults(strippedList) {
  if (strippedList.length < 2) return null;
  const firstKeys = Object.keys(strippedList[0]);
  const shared = {};
  for (const key of firstKeys) {
    if (CHILD_IDENTITY_FIELDS.has(key)) continue;
    let trueCount = 0;
    let falseCount = 0;
    let allBool = true;
    let allSame = true;
    const firstVal = strippedList[0][key];
    for (const fields of strippedList) {
      const val = fields[key];
      if (val !== firstVal) allSame = false;
      if (val === 'true') trueCount += 1;
      else if (val === 'false') falseCount += 1;
      else allBool = false;
    }
    if (allBool) {
      shared[key] = trueCount >= falseCount ? 'true' : 'false';
    } else if (allSame && typeof firstVal === 'string' && firstVal.length <= 250) {
      shared[key] = firstVal;
    }
  }
  const keys = Object.keys(shared).sort();
  if (keys.length < 2) return null;
  const ordered = {};
  for (const key of keys) ordered[key] = shared[key];
  return ordered;
}

function formatFieldsObject(fields, indent, { comments = null, spreadName = null, hoistParameter = null } = {}) {
  const pad = ' '.repeat(indent);
  const lines = [];
  if (spreadName) lines.push(`${pad}  ...${spreadName},`);
  for (const [key, item] of Object.entries(fields)) {
    const comment = comments && comments[key] ? ` // ${comments[key]}` : '';
    lines.push(`${pad}  ${jsKey(key)}: ${jsValue(item, indent + 2, null, hoistParameter)},${comment}`);
  }
  if (!lines.length) return '{}';
  return `{\n${lines.join('\n')}\n${pad}}`;
}

function formatCompactLeafChild(entryObj, fieldComments = null, spreadName = null) {
  if (fieldComments && Object.keys(fieldComments).length) return null;
  const fields = entryObj.fields ?? {};
  const entries = Object.entries(fields);
  const simple = entries.every(([, v]) => typeof v === 'string' && !v.includes('\n') && v.length <= 60);
  if (!simple || entries.length > 5) return null;
  const parts = [];
  if (spreadName) parts.push(`...${spreadName}`);
  for (const [k, v] of entries) parts.push(`${jsKey(k)}: ${JSON.stringify(v)}`);
  const fieldsText = parts.length ? `fields: { ${parts.join(', ')} }, ` : '';
  return `{ ${fieldsText}sys_id: ${JSON.stringify(entryObj.sys_id)} }`;
}

function sortChildrenByPosition(list) {
  return [...list].sort((a, b) => {
    const pa = Number(a.fields?.sequence ?? a.fields?.position ?? a.fields?.order);
    const pb = Number(b.fields?.sequence ?? b.fields?.position ?? b.fields?.order);
    if (Number.isFinite(pa) && Number.isFinite(pb) && pa !== pb) return pa - pb;
    return String(a.sys_id).localeCompare(String(b.sys_id));
  });
}

/**
 * Emit a `.js` record whose `children` are grouped by table name as an object
 * (`children: { sys_dictionary: [...], ... }`), with inherited parent foreign
 * keys stripped and nested children lifted to top-level `const` bindings.
 */
function computeObjectArrayDefaults(objList, skipKeys = new Set()) {
  if (objList.length < 2) return null;
  const keyCounts = new Map();
  for (const obj of objList) {
    for (const [k, v] of Object.entries(obj)) {
      if (skipKeys.has(k)) continue;
      if (v !== null && typeof v === 'object' && !(Array.isArray(v) && v.length === 0)) continue;
      const sig = JSON.stringify(v);
      const map = keyCounts.get(k) ?? new Map();
      map.set(sig, (map.get(sig) ?? 0) + 1);
      keyCounts.set(k, map);
    }
  }
  const shared = {};
  for (const [key, counts] of keyCounts) {
    // Only hoist keys present on EVERY object in the group so spreading never
    // introduces a key an object did not originally carry.
    let total = 0;
    let bestSig = null;
    let bestCount = 0;
    for (const [sig, count] of counts) {
      total += count;
      if (count > bestCount) {
        bestCount = count;
        bestSig = sig;
      }
    }
    if (total === objList.length && bestCount >= Math.ceil(objList.length / 2)) {
      shared[key] = JSON.parse(bestSig);
    }
  }
  const keys = Object.keys(shared).sort();
  if (keys.length < 2) return null;
  const ordered = {};
  for (const key of keys) ordered[key] = shared[key];
  return ordered;
}

function collectFlowPayloadObjects(children, outParams, outTriggerInputs, outActionValues) {
  for (const child of children || []) {
    const trigList = child.fields?.trigger_inputs;
    if (Array.isArray(trigList)) {
      for (const entry of trigList) {
        if (entry && typeof entry === 'object' && !Array.isArray(entry) && entry.parameter && typeof entry.parameter === 'object') {
          outTriggerInputs.push(entry);
          outParams.push(entry.parameter);
        }
      }
    }
    const valList = child.fields?.values;
    if (Array.isArray(valList)) {
      for (const entry of valList) {
        if (entry && typeof entry === 'object' && !Array.isArray(entry) && entry.parameter && typeof entry.parameter === 'object') {
          outActionValues.push(entry);
          outParams.push(entry.parameter);
        }
      }
    }
    if (child.children) collectFlowPayloadObjects(child.children, outParams, outTriggerInputs, outActionValues);
  }
}

const FLOW_CHILD_TABLE_ORDER = [
  'sys_hub_trigger_instance_v2', 'sys_hub_trigger_instance',
  'sys_hub_action_instance_v2', 'sys_hub_action_instance',
  'sys_hub_flow_logic_instance_v2', 'sys_hub_flow_logic',
  'sys_hub_sub_flow_instance_v2', 'sys_hub_sub_flow_instance',
  'sys_hub_flow_stage',
  'sys_hub_flow_input', 'sys_hub_flow_output', 'sys_hub_flow_variable',
  'sys_documentation',
  'sys_hub_flow_snapshot',
];

function sortChildTableNames(parentTable, tableNames) {
  if (parentTable !== 'sys_hub_flow' && parentTable !== 'sys_hub_flow_snapshot') {
    return [...tableNames].sort();
  }
  const rank = new Map(FLOW_CHILD_TABLE_ORDER.map((t, i) => [t, i]));
  return [...tableNames].sort((a, b) => {
    const ra = rank.has(a) ? rank.get(a) : 999;
    const rb = rank.has(b) ? rank.get(b) : 999;
    return ra !== rb ? ra - rb : a.localeCompare(b);
  });
}

function formatFlowOutlineComment(document) {
  if (document.table !== 'sys_hub_flow' || !Array.isArray(document.children)) return '';
  const lines = [];
  const name = document.fields?.name || document.sys_id;
  const status = document.fields?.status ? ` (${document.fields.status})` : '';
  lines.push(`Flow: ${name}${status}`);

  const triggers = document.children.filter(c => c.table === 'sys_hub_trigger_instance_v2' || c.table === 'sys_hub_trigger_instance');
  for (const trig of triggers) {
    const tName = trig.fields?.name || trig.fields?.trigger_type || 'Trigger';
    const tType = trig.fields?.trigger_type ? ` [${trig.fields.trigger_type}]` : '';
    const tableInput = Array.isArray(trig.fields?.trigger_inputs)
      ? trig.fields.trigger_inputs.find(i => i?.name === 'table')?.value
      : '';
    const onTable = tableInput ? ` on ${tableInput}` : '';
    lines.push(`Trigger: ${tName}${tType}${onTable}`);
  }

  const stepTables = new Set([
    'sys_hub_action_instance_v2', 'sys_hub_action_instance',
    'sys_hub_flow_logic_instance_v2', 'sys_hub_flow_logic',
    'sys_hub_sub_flow_instance_v2', 'sys_hub_sub_flow_instance',
  ]);
  const steps = document.children
    .filter(c => stepTables.has(c.table))
    .sort((a, b) => (Number(a.fields?.order) || 0) - (Number(b.fields?.order) || 0));

  if (steps.length) {
    lines.push('Steps:');
    const byUiId = new Map(steps.filter(s => s.fields?.ui_id).map(s => [s.fields.ui_id, s]));
    const depthOf = (step) => {
      let d = 0;
      let cur = step.fields?.parent_ui_id;
      const seen = new Set();
      while (cur && byUiId.has(cur) && !seen.has(cur)) {
        seen.add(cur);
        d += 1;
        cur = byUiId.get(cur).fields?.parent_ui_id;
      }
      return d;
    };
    for (const step of steps) {
      const order = step.fields?.order || '?';
      const indent = '  '.repeat(depthOf(step));
      const label = step.fieldComments?.action_type
        || step.fieldComments?.logic_definition
        || step.fieldComments?.subflow
        || step.fields?.name
        || step.table;
      const note = step.fields?.comment && step.fields.comment !== label
        ? ` — ${step.fields.comment}`
        : '';
      lines.push(`  ${indent}${order}. ${label}${note}`);
      const vals = Array.isArray(step.fields?.values) ? step.fields.values : [];
      for (const entry of vals) {
        if (!entry || typeof entry !== 'object') continue;
        const val = entry.displayValue || entry.value;
        if (val === undefined || val === null || val === '') continue;
        const keyLabel = entry.label || entry.parameter?.label || entry.name;
        if (!keyLabel) continue;
        const oneLine = String(val).replace(/\s+/g, ' ').trim();
        const clipped = oneLine.length > 100 ? `${oneLine.slice(0, 97)}...` : oneLine;
        lines.push(`  ${indent}   ${keyLabel}: ${clipped}`);
      }
    }
  }
  return `/*\n${lines.map(l => ` * ${l}`).join('\n')}\n */\n\n`;
}

function formatRecordWithGroupedChildren(document) {
  const usedNames = new Set();
  const declarations = [];
  const defaultEntries = [];
  const defaultKeyUsed = new Set();
  const defaultsBySignature = new Map();
  const paramEntries = [];
  const paramKeyUsed = new Set();
  const paramBySignature = new Map();

  const registerDefault = (preferredKey, valueObj, comments = null) => {
    let key = preferredKey;
    let n = 2;
    while (defaultKeyUsed.has(key)) {
      key = `${preferredKey}_${n}`;
      n += 1;
    }
    defaultKeyUsed.add(key);
    defaultEntries.push({ key, valueObj, comments });
    return `defaults.${jsKey(key)}`;
  };

  const allParams = [];
  const allTriggerInputs = [];
  const allActionValues = [];
  collectFlowPayloadObjects(document.children, allParams, allTriggerInputs, allActionValues);
  const paramDefaults = computeObjectArrayDefaults(allParams, new Set(['id', 'name', 'label', 'type', 'typeLabel', 'order']));
  const triggerInputDefaults = computeObjectArrayDefaults(allTriggerInputs, new Set(['id', 'name', 'value', 'displayValue', 'parameter', 'label', 'order', 'internalType']));
  const actionValueDefaults = computeObjectArrayDefaults(allActionValues, new Set(['id', 'name', 'value', 'displayValue', 'parameter', 'label', 'order']));
  const paramDefaultsRef = paramDefaults ? registerDefault('param', paramDefaults) : null;
  const triggerInputDefaultsRef = triggerInputDefaults ? registerDefault('trigger_input', triggerInputDefaults) : null;
  const actionValueDefaultsRef = actionValueDefaults ? registerDefault('action_value', actionValueDefaults) : null;
  const triggerInputSet = new Set(allTriggerInputs);
  const actionValueSet = new Set(allActionValues);

  const formatWithDefaults = (obj, indent, defaultsObj, defaultsRef, hoistParam) => {
    const pad = ' '.repeat(indent);
    const lines = [];
    if (defaultsRef) lines.push(`${pad}  ...${defaultsRef},`);
    for (const [key, item] of Object.entries(obj)) {
      if (defaultsObj && Object.hasOwn(defaultsObj, key) && JSON.stringify(defaultsObj[key]) === JSON.stringify(item)) {
        continue;
      }
      if (key === 'parameter' && hoistParam) {
        const ref = hoistParam(item);
        if (ref) {
          lines.push(`${pad}  ${jsKey(key)}: ${ref},`);
          continue;
        }
      }
      lines.push(`${pad}  ${jsKey(key)}: ${jsValue(item, indent + 2, null, hoistParam)},`);
    }
    return `{\n${lines.join('\n')}\n${pad}}`;
  };

  const hoistParameter = (paramObj) => {
    if (!paramObj || typeof paramObj !== 'object' || Array.isArray(paramObj)) return null;
    const sig = JSON.stringify(paramObj);
    if (paramBySignature.has(sig)) return paramBySignature.get(sig);
    const base = String(paramObj.name || paramObj.id || 'item').replace(/[^a-zA-Z0-9_$]/g, '_').replace(/^(\d)/, '_$1') || 'item';
    let key = base;
    let n = 2;
    while (paramKeyUsed.has(key)) {
      key = `${base}_${n}`;
      n += 1;
    }
    paramKeyUsed.add(key);
    const ref = `params.${jsKey(key)}`;
    paramBySignature.set(sig, ref);
    const body = paramDefaultsRef
      ? formatWithDefaults(paramObj, 2, paramDefaults, paramDefaultsRef, null)
      : jsValue(paramObj, 2);
    paramEntries.push(`  ${jsKey(key)}: ${body},`);
    return ref;
  };
  hoistParameter.formatEntry = (entryObj, indent) => {
    if (triggerInputDefaultsRef && triggerInputSet.has(entryObj)) {
      return formatWithDefaults(entryObj, indent, triggerInputDefaults, triggerInputDefaultsRef, hoistParameter);
    }
    if (actionValueDefaultsRef && actionValueSet.has(entryObj)) {
      return formatWithDefaults(entryObj, indent, actionValueDefaults, actionValueDefaultsRef, hoistParameter);
    }
    return null;
  };

  const formatChildrenObject = (parentTable, parentRecord, children, indent) => {
    const pad = ' '.repeat(indent);
    const byTable = new Map();
    for (const child of children) {
      const list = byTable.get(child.table) ?? [];
      list.push(child);
      byTable.set(child.table, list);
    }
    const tableLines = [];
    for (const table of sortChildTableNames(parentTable, byTable.keys())) {
      const sorted = sortChildrenByPosition(byTable.get(table));
      const strippedList = sorted.map(child => orderChildFields(stripInheritedFields(parentTable, parentRecord, child)));
      const sharedDefaults = computeSharedDefaults(strippedList);
      let defaultsVarName = null;
      if (sharedDefaults) {
        const sig = `${table}:${JSON.stringify(sharedDefaults)}`;
        if (defaultsBySignature.has(sig)) {
          defaultsVarName = defaultsBySignature.get(sig);
        } else {
          const sharedComments = {};
          for (const key of Object.keys(sharedDefaults)) {
            const c = sorted.find(ch => ch.fieldComments?.[key])?.fieldComments?.[key];
            if (c) sharedComments[key] = c;
          }
          defaultsVarName = registerDefault(table, sharedDefaults, Object.keys(sharedComments).length ? sharedComments : null);
          defaultsBySignature.set(sig, defaultsVarName);
        }
      }
      let hasCompactLeaf = false;
      const items = sorted.map((child, idx) => {
        const rawStripped = strippedList[idx];
        const stripped = sharedDefaults
          ? Object.fromEntries(Object.entries(rawStripped).filter(([k, v]) => sharedDefaults[k] !== v))
          : rawStripped;
        const hasGrandchildren = Array.isArray(child.children) && child.children.length > 0;
        const isCollection = child.table === 'sys_dictionary' && child.fields?.internal_type === 'collection' && !child.fields?.element;
        const isFlowStep = parentTable === 'sys_hub_flow' && (
          child.table === 'sys_hub_trigger_instance_v2' || child.table === 'sys_hub_trigger_instance'
          || child.table === 'sys_hub_action_instance_v2' || child.table === 'sys_hub_action_instance'
          || child.table === 'sys_hub_flow_logic_instance_v2' || child.table === 'sys_hub_flow_logic'
          || child.table === 'sys_hub_sub_flow_instance_v2' || child.table === 'sys_hub_sub_flow_instance'
        );
        if (hasGrandchildren || isCollection || isFlowStep) {
          let hint;
          if (isCollection) {
            hint = '_collection';
          } else if (isFlowStep) {
            const isTrig = child.table.startsWith('sys_hub_trigger_instance');
            const label = child.fieldComments?.action_type
              || child.fieldComments?.logic_definition
              || child.fieldComments?.subflow
              || child.fields?.name
              || child.fields?.trigger_type
              || table;
            const orderPad = child.fields?.order ? String(child.fields.order).padStart(2, '0') : '';
            hint = isTrig ? `trigger_${label}` : `step_${orderPad}_${label}`;
          } else {
            hint = child.fields?.element || child.fields?.name || child.fields?.id || table;
          }
          const varName = toSafeIdentifier(hint.toLowerCase(), table, usedNames);
          const entries = [
            ...((Object.keys(stripped).length || defaultsVarName)
              ? [`  fields: ${formatFieldsObject(stripped, 2, { comments: child.fieldComments, spreadName: defaultsVarName, hoistParameter })},`]
              : []),
            `  sys_id: ${JSON.stringify(child.sys_id)},`,
            ...(hasGrandchildren ? [`  children: ${formatChildrenObject(child.table, child, child.children, 2)},`] : []),
          ];
          declarations.push(`const ${varName} = {\n${entries.join('\n')}\n};`);
          return varName;
        }
        const entryObj = {
          ...(Object.keys(stripped).length ? { fields: stripped } : {}),
          sys_id: child.sys_id,
        };
        const compact = formatCompactLeafChild(entryObj, child.fieldComments, defaultsVarName);
        if (compact) {
          hasCompactLeaf = true;
          return compact;
        }
        if (defaultsVarName || (child.fieldComments && Object.keys(child.fieldComments).length)) {
          const pad4 = ' '.repeat(indent + 4);
          const lines = [
            ...((Object.keys(stripped).length || defaultsVarName)
              ? [`${pad4}  fields: ${formatFieldsObject(stripped, indent + 6, { comments: child.fieldComments, spreadName: defaultsVarName, hoistParameter })},`]
              : []),
            `${pad4}  sys_id: ${JSON.stringify(child.sys_id)},`,
          ];
          return `{\n${lines.join('\n')}\n${pad4}}`;
        }
        return jsValue(entryObj, indent + 4, null, hoistParameter);
      });
      const allRefs = !hasCompactLeaf && items.every(item => !item.includes('\n'));
      const listText = allRefs
        ? `[${items.join(', ')}]`
        : `[\n${items.map(item => `${pad}    ${item},`).join('\n')}\n${pad}  ]`;
      tableLines.push(`${pad}  ${jsKey(table)}: ${listText},`);
    }
    return `{\n${tableLines.join('\n')}\n${pad}}`;
  };

  const childrenBlock = formatChildrenObject(document.table, document, document.children, 2);
  const topEntries = Object.entries(document).map(([key, value]) => (
    key === 'children'
      ? `  children: ${childrenBlock},`
      : `  ${jsKey(key)}: ${jsValue(value, 2, key === 'fields' ? document.fieldComments : null)},`
  ));
  const outline = formatFlowOutlineComment(document);
  const splitDefaults = document.table === 'sys_hub_flow' && (defaultEntries.length || paramEntries.length);
  if (splitDefaults) {
    const helperDecls = [];
    const imports = [];
    if (defaultEntries.length) {
      const lines = defaultEntries.map(({ key, valueObj, comments }) => (
        `  ${jsKey(key)}: ${jsValue(valueObj, 2, comments)},`
      ));
      helperDecls.push(`export const defaults = {\n${lines.join('\n')}\n};`);
      imports.push('defaults');
    }
    if (paramEntries.length) {
      helperDecls.push(`export const params = {\n${paramEntries.join('\n')}\n};`);
      imports.push('params');
    }
    const importLine = `import { ${imports.join(', ')} } from './defaults.js';\n\n`;
    const bodyPrefix = declarations.length ? `${declarations.join('\n\n')}\n\n` : '';
    return {
      indexText: `${outline}${importLine}${bodyPrefix}export default {\n${topEntries.join('\n')}\n};\n`,
      defaultsText: `${helperDecls.join('\n\n')}\n`,
    };
  }
  const topDecls = [];
  if (defaultEntries.length) {
    const lines = defaultEntries.map(({ key, valueObj, comments }) => (
      `  ${jsKey(key)}: ${jsValue(valueObj, 2, comments)},`
    ));
    topDecls.push(`const defaults = {\n${lines.join('\n')}\n};`);
  }
  if (paramEntries.length) {
    topDecls.push(`const params = {\n${paramEntries.join('\n')}\n};`);
  }
  topDecls.push(...declarations);
  const prefix = topDecls.length ? `${topDecls.join('\n\n')}\n\n` : '';
  return `${outline}${prefix}export default {\n${topEntries.join('\n')}\n};\n`;
}

/**
 * The scripts a module and another record both hold: `table/sys_id.field` → the module's identity.
 *
 * A Now SDK build sends each `src/server` file twice, as a sys_module and inside the script include,
 * business rule or other record made from it. One file for both keeps an edit from reaching only one.
 * Any other two records with equal text are two scripts, and a text two modules hold names neither.
 * A grouped parent that already has a place for its script keeps it: that is authored layout.
 */
function moduleScripts(records, parents) {
  const modules = Map.groupBy(records.filter(record => record.table === 'sys_module' && record.code.content), record => record.code.content);
  const shared = new Map();
  for (const record of records) {
    if (record.table === 'sys_module') continue;
    const authored = authoredCodePaths(parents.get(recordIdentity(record)));
    for (const [element, value] of Object.entries(record.code)) {
      const owners = modules.get(value);
      if (owners?.length !== 1 || authored[element]) continue;
      shared.set(`${recordIdentity(record)}.${element}`, recordIdentity(owners[0]));
    }
  }
  return shared;
}

export function planProjectFiles(model, {
  backend = 'update-set', tombstones = new Map(), cleanups = new Map(), grouping = null, format = 'js', customGrouping = null,
} = {}) {
  const files = new Map();
  const used = new Map();
  const tombstoned = [];
  const ordered = [...model.records].sort((left, right) => (
    left.table.localeCompare(right.table) || left.sys_id.localeCompare(right.sys_id)
  )).filter((record) => {
    const tombstone = tombstones.get(tombstoneKey(record.table, record.sys_id));
    if (!tombstone) return true;
    tombstoned.push({
      table: record.table,
      sys_id: record.sys_id,
      tombstone: tombstone.file,
      instance_holds: true,
    });
    return false;
  });
  const byIdentity = new Map(ordered.map(record => [recordIdentity(record), record]));
  const layout = resolveGrouping(grouping, byIdentity);
  const auto = format === 'js'
    ? autoGroupRecords(ordered, new Set([...layout.grouped, ...layout.parents.keys()]), customGrouping)
    : { nodes: new Map(), grouped: new Set() };

  // A parent file's own name is source layout: it is kept exactly, and reserved
  // before any derived slug so a record whose derived name collides with it is
  // the one that moves, not the authored file.
  for (const parent of layout.parents.values()) {
    const taken = used.get(parent.record.table) ?? new Set();
    used.set(parent.record.table, taken);
    taken.add(parent.stem.toLowerCase());
  }

  // A tombstone's file name is a destination of its own:
  // records/<table>/<slug>.deleted.json. A live record whose derived slug is
  // exactly that stem (a record genuinely named "DemoUtils.deleted") would
  // write over the tombstone and silently erase the delete intent, so every
  // tombstone stem is reserved before any live slug is allocated and the live
  // record is the one that takes a different name.
  for (const tombstone of tombstones.values()) {
    const taken = used.get(tombstone.table) ?? new Set();
    used.set(tombstone.table, taken);
    taken.add(tombstoneStem(tombstone).toLowerCase());
  }

  // A cleanup file is a destination of its own too: a live record whose derived
  // slug collides with `cleanup-<hash>` would write over the instruction and
  // silently erase the cleanup.
  for (const cleanup of cleanups.values()) {
    const taken = used.get(cleanup.table) ?? new Set();
    used.set(cleanup.table, taken);
    const stem = cleanup.file.split('/').pop().slice(0, -'.cleanup.json'.length);
    taken.add(stem.toLowerCase());
  }

  // Authored code paths are layout owned by the record that names them. Every
  // one in the project is reserved before a generated path is allocated, so a
  // generated `code/<table>/<slug>.<field>.js` can never replace a script
  // another record already points at (the later write would win, silently).
  const authoredPaths = grouping?.codePaths instanceof Map ? grouping.codePaths : new Map();

  // A grouped child is written into its parent's file below, never as a file
  // of its own and never consuming a slug in its table.
  const topLevel = ordered.filter(record => !layout.grouped.has(recordIdentity(record)) && !auto.grouped.has(recordIdentity(record)));
  // Every slug is known before a file is written: a record may name a module's file ahead of the module.
  const slugs = new Map(topLevel.map((record) => {
    const identity = recordIdentity(record);
    const taken = used.get(record.table) ?? new Set();
    used.set(record.table, taken);
    return [identity, layout.parents.get(identity)?.stem ?? allocateSlug(taken, record)];
  }));
  const shared = format === 'js' ? moduleScripts(topLevel, layout.parents) : new Map();
  const sharedModules = new Set(shared.values());
  const sharedPath = (identity, element) => {
    const owner = shared.get(`${identity}.${element}`);
    return owner && `records/sys_module/${slugs.get(owner)}/content.js`;
  };

  for (const record of topLevel) {
    const identity = recordIdentity(record);
    const parent = layout.parents.get(identity) ?? null;
    const slug = slugs.get(identity);

    const autoNode = auto.nodes.get(identity);
    const children = parent
      ? parent.children.map(child => ({
        sys_id: child.sys_id,
        table: child.table,
        fields: sortedObject(child.fields),
      }))
      : (autoNode?.children.length ? autoNode.children.map(serializeChildTree) : []);

    // Fresh records in default `.js` format: single `.js` file when there are
    // 0 code files of its own or 1 script with a top-level declaration, and a folder
    // (`records/<table>/<slug>/index.js` + sibling files) when there are
    // multiple code/asset files or a script without a top-level declaration.
    if (!parent && format === 'js') {
      const fields = { ...record.fields };
      const assets = [];
      const code = {};
      for (const element of Object.keys(record.code).sort()) {
        const location = sharedPath(identity, element);
        if (location) code[element] = location;
        else if (record.code[element] !== '') {
          assets.push({ field: element, ext: '.js', text: record.code[element] });
        }
      }
      const extraAssets = EXTRA_ASSET_FIELDS[record.table] ?? {};
      for (const [field, ext] of Object.entries(extraAssets)) {
        if (typeof fields[field] === 'string' && fields[field] !== '') {
          assets.push({ field, ext, text: fields[field] });
          delete fields[field];
        }
      }

      if (assets.length === 0) {
        const document = {
          sys_id: record.sys_id,
          table: record.table,
          ...(record.install ? { install: record.install } : {}),
          fields: sortedObject(fields),
          ...(Object.keys(code).length ? { code } : {}),
          ...(children.length ? { children } : {}),
        };
        const formatted = children.length
          ? formatRecordWithGroupedChildren(document)
          : singleFileRecordText({ body: '' }, document, null);
        if (formatted && typeof formatted === 'object') {
          files.set(`records/${record.table}/${slug}/index.js`, formatted.indexText);
          files.set(`records/${record.table}/${slug}/defaults.js`, formatted.defaultsText);
        } else {
          files.set(`records/${record.table}/${slug}.js`, formatted);
        }
        continue;
      }

      if (assets.length === 1 && assets[0].ext === '.js' && !Object.keys(code).length && !sharedModules.has(identity)) {
        const decls = topLevelDeclarations(assets[0].text);
        if (decls.length > 0) {
          const claim = { field: assets[0].field, name: decls[0] };
          const document = {
            sys_id: record.sys_id,
            table: record.table,
            ...(record.install ? { install: record.install } : {}),
            fields: sortedObject(fields),
            ...claimedCode(claim),
            ...(children.length ? { children } : {}),
          };
          // A module with a default export of its own can't sit above the record's.
          const text = singleFileRecordText({ body: assets[0].text }, document, claim);
          if (extractRecordSource(text).body === assets[0].text) {
            files.set(`records/${record.table}/${slug}.js`, text);
            continue;
          }
        }
      }

      const folder = `records/${record.table}/${slug}`;
      for (const asset of assets) {
        const fileName = `${asset.field}${asset.ext}`;
        files.set(`${folder}/${fileName}`, asset.text);
        code[asset.field] = `./${fileName}`;
      }
      const document = {
        sys_id: record.sys_id,
        table: record.table,
        ...(record.install ? { install: record.install } : {}),
        fields: sortedObject(fields),
        code: sortedObject(code),
        ...(children.length ? { children } : {}),
      };
      const formatted = children.length
        ? formatRecordWithGroupedChildren(document)
        : singleFileRecordText({ body: '' }, document, null);
      if (formatted && typeof formatted === 'object') {
        files.set(`${folder}/index.js`, formatted.indexText);
        files.set(`${folder}/defaults.js`, formatted.defaultsText);
      } else {
        files.set(`${folder}/index.js`, formatted);
      }
      continue;
    }

    const code = {};
    const authoredCode = authoredCodePaths(parent);
    // A `.js` parent's body is layout too: when the field it names still holds
    // exactly that text, the pull writes the field back as the same inline
    // declaration, so the file stays a single-file record instead of growing a
    // lifted copy of its own body.
    const claim = parent?.extension === '.js' ? bodyClaim(parent.document) : null;
    // An empty body cannot satisfy an identifier claim (the reader refuses that
    // file), so a claim only keeps the body when there is one.
    const keepsBody = claim !== null && parent.body !== ''
      && typeof record.code[claim.field] === 'string'
      && record.code[claim.field] === parent.body;
    for (const element of Object.keys(record.code).sort()) {
      if (keepsBody && element === claim.field) continue;
      // A code path the project already names is layout too: keeping it is what
      // makes a grouped parent's file byte-identical after a pull.
      const authored = authoredCode[element];
      const location = sharedPath(identity, element);
      if (location) {
        code[element] = location;
        continue;
      }
      // The first pull writes no file for an empty script; neither does the next.
      if (!authored && record.code[element] === '') continue;
      code[element] = authored ?? allocateCodePath(record, slug, element, files, authoredPaths);
      files.set(code[element], record.code[element]);
    }

    const document = {
      sys_id: record.sys_id,
      table: record.table,
      fields: sortedObject(record.fields),
      ...(keepsBody && claim.field === 'script' ? claimedCode(claim) : {}),
      ...(Object.keys(code).length || (keepsBody && claim.field !== 'script')
        ? { code: sortedObject({ ...code, ...(keepsBody ? claimedCode(claim).code : {}) }) } : {}),
      ...(children.length ? { children } : {}),
    };
    const location = parent ? parent.file : `records/${record.table}/${slug}.json`;
    files.set(location, parent?.extension === '.js'
      ? singleFileRecordText(parent, document, keepsBody ? claim : null)
      : `${JSON.stringify(document, null, 2)}\n`);
  }

  const manifest = {
    version: APP_PROJECT_VERSION,
    app: {
      name: model.app.name,
      scope: model.app.scope,
      ...(model.app.sys_id !== 'global' ? { sys_id: model.app.sys_id } : {}),
      ...(model.app.version ? { version: model.app.version } : {}),
    },
    backend,
    ...(model.app.description ? { description: model.app.description } : {}),
  };
  return {
    appJs: appJsText({
      name: model.app.name,
      scope: model.app.scope,
      sysId: model.app.sys_id === 'global' ? '' : model.app.sys_id,
      version: model.app.version || undefined,
      backend,
      description: model.app.description,
      grouping: customGrouping ?? undefined,
    }),
    manifest,
    files,
    identity: { name: model.app.name, scope: model.app.scope, sys_id: model.app.sys_id },
    tombstoned,
    grouping: {
      grouped: [...layout.parents.values()].filter(parent => parent.children.length).map(parent => ({
        file: parent.file,
        table: parent.record.table,
        sys_id: parent.record.sys_id,
        children: parent.children.length,
      })),
      dropped: layout.dropped,
      ungrouped: layout.ungrouped,
    },
  };
}

/** `table/sys_id`: the identity both the inventory and a grouping name a record by. */
function recordIdentity(record) {
  return `${record.table}/${record.sys_id}`;
}

/**
 * The code paths a grouped parent's file already names, by field.
 *
 * Reusing them keeps a pulled parent byte-identical. Only `code/…` paths are
 * honoured: a record may point a code field at any `.js` inside the project,
 * and rewriting that file with a lifted script would overwrite something the
 * pull has no business owning.
 */
function authoredCodePaths(parent) {
  const paths = {};
  const code = parent?.document?.code;
  if (!code || typeof code !== 'object' || Array.isArray(code)) return paths;
  for (const [element, value] of Object.entries(code)) {
    if (typeof value === 'string' && value.startsWith('code/')) paths[element] = value;
  }
  return paths;
}

/** The `<slug>.deleted` stem a tombstone's file name reserves in its table. */
function tombstoneStem(tombstone) {
  const name = path.basename(String(tombstone?.file ?? ''));
  return name.endsWith('.json') ? name.slice(0, -'.json'.length) : name;
}

/**
 * The code field a `.js` record's body is attributed to, from its metadata.
 *
 * A single-file record ships its body through `script: Ident` or
 * `code.<field>: Ident` — a bare declaration name. A path is not a claim: it
 * names a file the pull may keep pointing at, never the body above `export
 * default`.
 *
 * @returns {{field: string, name: string}|null}
 */
function bodyClaim(document) {
  const script = recordSymbolName(document?.script);
  if (script) return { field: 'script', name: script };
  const code = document?.code;
  if (!code || typeof code !== 'object' || Array.isArray(code)) return null;
  for (const [field, value] of Object.entries(code)) {
    const name = recordSymbolName(value);
    if (name) return { field, name };
  }
  return null;
}

/**
 * A generated code path no other record owns.
 *
 * `code/<table>/<slug>.<field>.js` is also a name an authored record may
 * already use. The reservation map holds every authored path, so a generated
 * one moves to `<slug>-<sys_id8>` (then the full id) instead of replacing a
 * script the pull does not own.
 */
function allocateCodePath(record, slug, element, files, authoredPaths) {
  const identity = recordIdentity(record);
  for (const base of [slug, `${slug}-${record.sys_id.slice(0, 8)}`, `${slug}-${record.sys_id}`]) {
    const candidate = `code/${record.table}/${base}.${element}.js`;
    const owner = authoredPaths.get(candidate.toLowerCase());
    // `files` catches a path an earlier record already wrote this plan; the
    // reservation catches one a record later in the order authored.
    if (!files.has(candidate) && (!owner || owner === identity)) return candidate;
  }
  throw new AppError('duplicate_slug',
    `Two records in ${record.table} resolve to the same code file `
    + `(code/${record.table}/${slug}.${element}.js) and the same identity. Nothing was written.`);
}

/** A JS literal for record metadata, indented to sit inside the default export. */
function jsValue(value, indent, comments = null, hoistParameter = null) {
  const pad = ' '.repeat(indent);
  if (Array.isArray(value)) {
    if (!value.length) return '[]';
    return `[\n${value.map(item => `${pad}  ${jsValue(item, indent + 2, null, hoistParameter)},`).join('\n')}\n${pad}]`;
  }
  if (value && typeof value === 'object') {
    if (!comments && hoistParameter?.formatEntry) {
      const formattedEntry = hoistParameter.formatEntry(value, indent);
      if (formattedEntry) return formattedEntry;
    }
    const entries = Object.entries(value);
    if (!entries.length) return '{}';
    return `{\n${entries.map(([key, item]) => {
      const comment = comments && comments[key] ? ` // ${comments[key]}` : '';
      if (key === 'parameter' && hoistParameter) {
        const ref = hoistParameter(item);
        if (ref) return `${pad}  ${jsKey(key)}: ${ref},${comment}`;
      }
      return `${pad}  ${jsKey(key)}: ${jsValue(item, indent + 2, null, hoistParameter)},${comment}`;
    }).join('\n')}\n${pad}}`;
  }
  return JSON.stringify(value);
}

/**
 * A single-file `.js` record: the authored body, then the metadata.
 *
 * The body is kept byte for byte (extraction removed exactly one line ending
 * before `export default`, so the same ending is restored). When `claim` is
 * given, that field is written as the bare declaration name again, which is
 * what makes the file a record the reader attributes its body to.
 */
function singleFileRecordText(parent, document, claim) {
  const separator = String(parent.body ?? '').endsWith('\r\n') ? '\r\n' : '\n';
  const body = parent.body ? `${parent.body}${separator}` : '';
  const claims = (key, value) => claim && key === claim.field && value === claim.name;
  const entries = Object.entries(document).map(([key, value]) => {
    if (claims(key, value)) return `  ${JSON.stringify(key)}: ${claim.name},`;
    if (key === 'code' && claim && claims(claim.field, value[claim.field])) {
      return `  "code": {\n${Object.entries(value).map(([field, target]) => (
        `    ${JSON.stringify(field)}: ${claims(field, target) ? target : JSON.stringify(target)},`)).join('\n')}\n  },`;
    }
    return `  ${JSON.stringify(key)}: ${jsValue(value, 2)},`;
  });
  return `${body}export default {\n${entries.join('\n')}\n};\n`;
}

/** Where a record names the declaration in its own body: `script` has a key of its own, any other column goes under `code`. */
function claimedCode(claim) {
  return claim.field === 'script' ? { script: claim.name } : { code: { [claim.field]: claim.name } };
}

/** A record file whose `children` array is source layout, as the project states it. */
function groupedFile(document) {
  const table = text(document.table).trim();
  const sysId = text(document.sys_id).trim();
  if (!table || !sysId) return null;
  if (!Array.isArray(document.children)) return null;
  const children = [];
  for (const child of document.children) {
    if (!child || typeof child !== 'object' || Array.isArray(child)) continue;
    const childTable = text(child.table).trim();
    const childSysId = text(child.sys_id).trim();
    if (!childTable || !childSysId) continue;
    if (children.some(entry => entry.table === childTable && entry.sys_id === childSysId)) continue;
    children.push({ table: childTable, sys_id: childSysId });
  }
  return { table, sys_id: sysId, children };
}

/**
 * One record file on disk, in the shape it was authored.
 *
 * A `.json` record parses as JSON; a `.js` record goes through the same
 * parser the project reader uses (app-record-js.js), which keeps the script
 * body and the metadata apart. A file that does not parse is skipped: this is
 * pre-pull discovery, and `jsn app build` is where a broken file is reported.
 *
 * @returns {{document: object, extension: string, body: string|null}|null}
 */
function readRecordDocument(root, file) {
  if (!file.startsWith('records/')) return null;
  const extension = path.extname(file);
  if (extension !== '.json' && extension !== '.js') return null;
  let source;
  try {
    source = fs.readFileSync(path.join(root, file), 'utf8');
  } catch {
    return null;
  }
  if (extension === '.json') {
    let document;
    try {
      document = JSON.parse(source);
    } catch {
      return null;
    }
    if (!document || typeof document !== 'object' || Array.isArray(document)) return null;
    return { document, extension, body: null };
  }
  const extracted = extractRecordSource(source);
  if (!extracted.ok) return null;
  return { document: extracted.metadata, extension, body: extracted.body };
}

/**
 * The grouping the project on disk already expresses: parent file → the
 * (table, sys_id) pairs it carries in `children`, plus every authored code
 * path.
 *
 * Best effort by design. This runs before the pull writes anything, and a
 * record file that does not parse is a local problem `jsn app build` reports in
 * full — not a reason to refuse a pull that would fix it.
 *
 * Both record shapes take part: a `.js` parent carries its `children` in the
 * same default-export metadata as a `.json` one (the reader keeps the file's
 * shape), so skipping it would flatten a grouped `.js` project into one file
 * per record. The parser returns the metadata without executing the body.
 *
 * `codePaths` is a reservation map (`code/...` path, lowercased → owning
 * `table/sys_id`) built from every record file, not only the parents: a
 * generated code file must never replace a path another record already owns.
 *
 * @returns {{parents: Map<string, object>, children: Map<string, string>,
 *   codePaths: Map<string, string>}}
 *   `parents` is keyed by project-relative file path, `children` by
 *   `table/sys_id` and pointing at the file that claims it.
 */
export function readProjectGrouping(root) {
  const parents = new Map();
  const children = new Map();
  const codePaths = new Map();
  for (const file of listProjectFiles(root)) {
    const parsed = readRecordDocument(root, file);
    if (!parsed) continue;
    const table = text(parsed.document.table).trim();
    const sysId = text(parsed.document.sys_id).trim();
    if (table && sysId) {
      const identity = `${table}/${sysId}`;
      // `code.<field>` and the `script` sugar can both name a path. Only a
      // project-relative `code/…` path can collide with a generated one.
      const authored = [
        ...Object.values(parsed.document.code ?? {}),
        ...(typeof parsed.document.script === 'string' ? [parsed.document.script] : []),
      ];
      for (const value of authored) {
        if (typeof value !== 'string' || !value.startsWith('code/')) continue;
        // Two records naming one path is an invalid project; the project's own
        // listing order decides the owner, so the reservation is never random.
        if (!codePaths.has(value.toLowerCase())) codePaths.set(value.toLowerCase(), identity);
      }
    }
    const grouped = groupedFile(parsed.document);
    if (!grouped || !grouped.children.length) continue;
    // A grouping only reproduces its own file when the file is the record's own
    // slot in the project. A file under another table's directory is an invalid
    // project the reader refuses; the pull does not build on it.
    const stem = path.basename(file).slice(0, -parsed.extension.length);
    if (file !== `records/${grouped.table}/${stem}${parsed.extension}`) continue;
    parents.set(file, {
      file,
      stem,
      extension: parsed.extension,
      document: parsed.document,
      body: parsed.body,
      ...grouped,
    });
    for (const child of grouped.children) {
      const identity = `${child.table}/${child.sys_id}`;
      // Two files claiming one child is an invalid project; the project's own
      // listing order decides, so the choice is never arbitrary.
      if (!children.has(identity)) children.set(identity, file);
    }
  }
  return { parents, children, codePaths };
}

/**
 * Resolve the project's stated grouping against the rows this pull has.
 *
 * A pair is honoured only when both records are in the inventory and the
 * install-unit table decides the pair: the reader refuses a grouped table it
 * has no decision for, so writing one would produce a project that cannot be
 * build. A listed child the inventory does not carry is reported (with
 * --partial, an unreadable record is not in the inventory either, and is
 * reported the same way), and a child that cannot live in a record file (it
 * carries a code field) is left as its own file and reported rather than
 * silently dropped.
 *
 * @returns {{parents: Map<string, object>, grouped: Set<string>,
 *   dropped: object[], ungrouped: object[]}}
 */
function resolveGrouping(grouping, byIdentity) {
  const parents = new Map();
  const grouped = new Set();
  const dropped = [];
  const ungrouped = [];
  const stated = [...(grouping?.parents?.values() ?? [])]
    .sort((left, right) => (left.file < right.file ? -1 : left.file > right.file ? 1 : 0));
  // A record another file claims as a child is not a parent file of its own:
  // that project already repeats a sys_id, which the reader refuses.
  const claimed = new Set();
  for (const parent of stated) {
    for (const child of parent.children) claimed.add(`${child.table}/${child.sys_id}`);
  }

  for (const parent of stated) {
    if (claimed.has(`${parent.table}/${parent.sys_id}`)) continue;
    const record = byIdentity.get(`${parent.table}/${parent.sys_id}`);
    // The instance no longer has the parent: its file is removed like any other
    // record the application no longer has, and the children are not grouped.
    if (!record) continue;
    const planned = {
      file: parent.file,
      stem: parent.stem,
      extension: parent.extension,
      document: parent.document,
      body: parent.body,
      record,
      children: [],
    };
    for (const child of parent.children) {
      const identity = `${child.table}/${child.sys_id}`;
      // One child belongs to one file. Two files claiming it is an invalid
      // project; the project's own listing already decided which file keeps it,
      // so the pull writes the pair once instead of repeating a sys_id.
      if (grouping?.children && grouping.children.get(identity) !== parent.file) continue;
      const childRecord = byIdentity.get(identity);
      if (!childRecord) {
        dropped.push({
          file: parent.file,
          parent_table: parent.table,
          parent_sys_id: parent.sys_id,
          table: child.table,
          sys_id: child.sys_id,
        });
        continue;
      }
      if (childPlacement(parent.table, child.table) === null) {
        ungrouped.push({
          file: parent.file,
          table: child.table,
          sys_id: child.sys_id,
          reason: `no install-unit decision pairs ${child.table} with ${parent.table}`,
        });
        continue;
      }
      if (Object.keys(childRecord.code ?? {}).length) {
        ungrouped.push({
          file: parent.file,
          table: child.table,
          sys_id: child.sys_id,
          reason: 'a grouped child cannot carry a code field, so it stays its own file',
        });
        continue;
      }
      planned.children.push(childRecord);
      grouped.add(identity);
    }
    parents.set(`${parent.table}/${parent.sys_id}`, planned);
  }

  const byLocation = (left, right) => (left.file.localeCompare(right.file)
    || left.table.localeCompare(right.table)
    || left.sys_id.localeCompare(right.sys_id));
  return {
    parents,
    grouped,
    dropped: dropped.sort(byLocation),
    ungrouped: ungrouped.sort(byLocation),

  };
}

/**
 * Every live project file under records/ and code/, as a project-relative path.
 *
 * A tombstone is a committed deletion, not an unmanaged record: it is never
 * listed here, so cleanup never treats it as extra and never removes it. A
 * scoped cleanup is the same kind of committed instruction.
 */
export function listProjectFiles(root) {
  const found = [];
  const walk = (directory) => {
    let entries;
    try {
      entries = fs.readdirSync(directory, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name))) {
      const target = path.join(directory, entry.name);
      if (entry.isDirectory()) walk(target);
      else if (entry.isFile() && /\.(json|js)$/.test(entry.name)
        && !isTombstoneFile(entry.name) && !isCleanupFile(entry.name)) {
        found.push(path.relative(root, target).split(path.sep).join('/'));
      }
    }
  };
  for (const directory of ['records', 'code']) walk(path.join(root, directory));
  return found;
}

/**
 * What the project on disk says about its own identity, without reading records.
 *
 * A project whose records do not validate is not a reason to refuse a pull that
 * would fix them, so this reads `app.js` alone.
 */
function readLocalIdentity(root) {
  const file = path.join(root, 'app.js');
  if (!fs.existsSync(file)) return { state: 'create' };
  try {
    const document = parseAppJs(fs.readFileSync(file, 'utf8'));
    if (!document || typeof document !== 'object' || Array.isArray(document)) {
      return { state: 'unreadable', reason: 'app.js is not a mapping' };
    }
    return { state: 'present', app: document };
  } catch (error) {
    return { state: 'unreadable', reason: firstLine(error.message) };
  }
}

function firstLine(message) {
  return text(message).split('\n')[0].trim();
}

/**
 * Compare the plan with what is already on disk.
 *
 * `edited` files differ from what the instance holds (an unuploaded local edit),
 * `extra` files are in the project but not on the instance, and `appJs`
 * reports whether the local manifest says what this pull would write. The
 * manifest is compared by content, not by formatting: an `app.js` that
 * declares a different backend or version is a local change like any other.
 */
export function compareProjectPlan(root, plan) {
  const edited = [];
  const missing = [];
  for (const [location, contents] of plan.files) {
    const file = path.join(root, location);
    if (!fs.existsSync(file)) {
      missing.push(location);
      continue;
    }
    if (!fs.readFileSync(file).equals(Buffer.from(contents, 'utf8'))) edited.push(location);
  }
  const extra = listProjectFiles(root).filter(location => !plan.files.has(location)).sort();
  const local = readLocalIdentity(root);
  let appJs = local.state;
  let detail = '';
  if (local.state === 'present') {
    const changed = manifestChanges(local.app, plan.manifest);
    appJs = changed.length ? 'differs' : 'match';
    if (changed.length) {
      const named = local.app.app && typeof local.app.app === 'object' ? local.app.app : {};
      const identity = changed.some(key => key.startsWith('app.'));
      detail = `app.js differs from the instance in: ${changed.join(', ')}`
        + (identity ? ` (the file names "${text(named.name)}" [${text(named.scope)}])` : '');
    }
  }
  if (local.state === 'unreadable') detail = local.reason;
  return { edited, missing, extra, appJs, detail };
}

/** The manifest keys whose value on disk differs from what the pull would write. */
function manifestChanges(local, manifest) {
  const changed = [];
  const same = (left, right) => text(left ?? '') === text(right ?? '');
  if (!same(local.version, manifest.version)) changed.push('version');
  if (!same(local.backend, manifest.backend)) changed.push('backend');
  if (!same(local.description, manifest.description)) changed.push('description');
  const localApp = local.app && typeof local.app === 'object' ? local.app : {};
  for (const key of ['name', 'scope', 'sys_id', 'version']) {
    if (!same(localApp[key], manifest.app[key])) changed.push(`app.${key}`);
  }
  return changed;
}

/** The project root as a real path, created when it does not exist yet. */
function ensureProjectRoot(root) {
  fs.mkdirSync(root, { recursive: true });
  return fs.realpathSync(root);
}

/** The nearest directory at or above `target` that exists on disk. */
function existingAncestor(target) {
  let current = path.dirname(target);
  for (;;) {
    if (fs.existsSync(current)) return current;
    const parent = path.dirname(current);
    if (parent === current) return current;
    current = parent;
  }
}

/**
 * Refuse a destination that a link inside the project points outside it.
 *
 * The reader already canonicalizes paths before reading; the writer has to do
 * the same, or `records/<table>` could be a link to a directory the project does
 * not own and the pull would write through it. The check runs against the
 * nearest existing ancestor, so a missing directory cannot hide a linked parent.
 */
function assertInsideProject(realRoot, target) {
  const ancestor = fs.realpathSync(existingAncestor(target));
  const relative = path.relative(realRoot, ancestor);
  if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new AppError('write_error',
      `${target} is reached through a link that leaves the project root (${realRoot}). Nothing was written.`,
      'Remove the link, or pull into a project directory that is a real directory.');
  }
}

/** Write one file through a same-directory temp file, so a failure leaves no partial file. */
function writeFileAtomic(realRoot, target, contents) {
  assertInsideProject(realRoot, target);
  const directory = path.dirname(target);
  fs.mkdirSync(directory, { recursive: true });
  // The directory may have appeared between the check and the mkdir; prove the
  // real one is still inside the project before anything is written into it.
  const realDirectory = fs.realpathSync(directory);
  const relative = path.relative(realRoot, realDirectory);
  if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new AppError('write_error',
      `${target} is reached through a link that leaves the project root (${realRoot}). Nothing was written.`,
      'Remove the link, or pull into a project directory that is a real directory.');
  }
  const temporary = path.join(realDirectory, `.${path.basename(target)}.${process.pid}.tmp`);
  try {
    fs.writeFileSync(temporary, contents, { flag: 'w' });
    fs.renameSync(temporary, target);
  } catch (error) {
    try { fs.rmSync(temporary, { force: true }); } catch { /* nothing to clean up */ }
    throw new AppError('write_error', `Cannot write ${target}: ${error.message}`);
  }
}

/** Write a plan into a directory of its own, so it can be read back as a project. */
function writePlanInto(dir, plan) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'app.js'), plan.appJs);
  // A project the reader accepts always has both, even when it holds nothing:
  // an empty application is still a project.
  for (const directory of ['records', 'code']) fs.mkdirSync(path.join(dir, directory), { recursive: true });
  for (const [location, contents] of plan.files) {
    const target = path.join(dir, location);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, contents);
  }
}

/**
 * Prove the plan reads back before a byte of it reaches the project.
 *
 * The reader, the build and every writer read the project back, so the pull's
 * own output has to survive that read. Rendering it into a scratch directory and
 * reading it there catches a resource name the reader refuses, a script that
 * names nothing, or a record that cannot be assembled — while the project on
 * disk is still untouched. Reading the project after the write instead left the
 * half-written project on disk with a message about it.
 */
function assertPlanReadsBack(plan) {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'jsn-plan-check-'));
  try {
    writePlanInto(scratch, plan);
    readAppProject(scratch);
  } catch (error) {
    const listed = Array.isArray(error?.errors) ? error.errors : [];
    const detail = listed.length
      ? `\n${listed.slice(0, 10).map(entry => `  - ${entry}`).join('\n')}`
        + (listed.length > 10 ? `\n  ... and ${listed.length - 10} more` : '')
      : ` ${firstLine(error?.message ?? error)}`;
    throw new AppError('plan_unreadable',
      `The project this pull would write does not read back:${detail}\nNothing was written.`,
      'This is a defect in jsn, not in the project or the instance: report it with the record named above.');
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

/**
 * What a project says about the instance, independent of how it says it.
 *
 * File names, folders, whether a grouped parent carries its children, and
 * whether a script sits in `fields`, inside its record file or in `code/` are all layout. A
 * project written before the `.js` default holds the same records in another
 * shape, which is why comparing bytes alone calls every one of its files a
 * local edit.
 */
function digestOfProject(project) {
  const entries = [];
  const visit = (record) => {
    entries.push({
      identity: `${record.table}/${record.sys_id}`,
      fields: sortedObject({ ...record.fields, ...Object.fromEntries(
        Object.entries(record.code ?? {}).map(([field, value]) => [field, value?.text ?? '']),
      ) }),
    });
    // A record is the same record whether it sits in its own file or inside a
    // parent's `children`: where it is written is layout, being written is not.
    for (const child of record.children ?? []) visit(child);
  };
  for (const record of project.records) visit(record);
  entries.sort((left, right) => left.identity.localeCompare(right.identity));
  return JSON.stringify(entries);
}

/**
 * Whether the only difference between this project and the plan is layout.
 *
 * Proved, not assumed, and in three parts:
 *
 * 1. the project on disk and the plan read back to the same records;
 * 2. every file the plan does not contain is either the same bytes under another
 *    name, or the file a record both projects hold is written in;
 * 3. the plan applied to a copy of the project reads back to those same records.
 *
 * Together they say no record and no script is lost. Anything else, including a
 * record the instance no longer has, fails and the caller refuses as before.
 */
function isLayoutOnlyChange(root, plan) {
  const planned = fs.mkdtempSync(path.join(os.tmpdir(), 'jsn-plan-'));
  const applied = fs.mkdtempSync(path.join(os.tmpdir(), 'jsn-applied-'));
  try {
    writePlanInto(planned, plan);
    const plannedProject = readAppProject(planned);
    const diskProject = readAppProject(root);
    const plannedDigest = digestOfProject(plannedProject);
    if (digestOfProject(diskProject) !== plannedDigest) return false;

    const plannedIdentities = new Set();
    const fileIdentities = new Map();
    const index = (record) => {
      plannedIdentities.add(`${record.table}/${record.sys_id}`);
      for (const child of record.children ?? []) index(child);
    };
    for (const record of plannedProject.records) index(record);

    const ownFile = (record) => {
      fileIdentities.set(record.file, `${record.table}/${record.sys_id}`);
      for (const child of record.children ?? []) ownFile(child);
    };
    for (const record of diskProject.records) ownFile(record);

    const plannedTexts = new Set(plan.files.values());
    // A script lifted into `code/` in the old layout may now sit inside its
    // record file. Its text surviving there is what makes the move a move.
    const scriptTexts = new Set();
    const collectScripts = (record) => {
      for (const value of Object.values(record.code ?? {})) {
        if (typeof value?.text === 'string' && value.text !== '') scriptTexts.add(value.text);
      }
      for (const child of record.children ?? []) collectScripts(child);
    };
    for (const record of diskProject.records) collectScripts(record);

    for (const extra of listProjectFiles(root)) {
      if (plan.files.has(extra)) continue;
      const contents = fs.readFileSync(path.join(root, extra), 'utf8');
      const moved = plannedTexts.has(contents) || scriptTexts.has(contents);
      const supersededRecord = plannedIdentities.has(fileIdentities.get(extra));
      if (!moved && !supersededRecord) return false;
    }

    fs.cpSync(root, applied, { recursive: true });
    writePlanInto(applied, plan);
    const keep = new Set(plan.files.keys());
    for (const file of listProjectFiles(applied)) {
      if (!keep.has(file)) fs.rmSync(path.join(applied, file));
    }
    return digestOfProject(readAppProject(applied)) === plannedDigest;
  } catch {
    // A project that does not read back has nothing to reconcile: the caller's
    // local-edits refusal is the honest answer.
    return false;
  } finally {
    fs.rmSync(planned, { recursive: true, force: true });
    fs.rmSync(applied, { recursive: true, force: true });
  }
}

/**
 * Remove the directories a pull emptied.
 *
 * A migration from the older layout rewrites `records/<table>/<slug>.json` into
 * `<table>/<slug>/index.js` and lifts scripts back into record files, which can
 * leave a table directory with nothing in it. An empty directory is not part of a
 * project; leaving one behind makes a clean pull look half-finished.
 */
function pruneEmptyDirectories(root) {
  // `records/` and `code/` are the project's own shape (app-init writes both):
  // only the table and folder directories under them are a pull's leftovers.
  const keep = new Set([path.join(root, 'records'), path.join(root, 'code')]);
  const walk = (directory) => {
    let entries;
    try {
      entries = fs.readdirSync(directory, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) if (entry.isDirectory()) walk(path.join(directory, entry.name));
    if (keep.has(directory)) return;
    try {
      if (!fs.readdirSync(directory).length) fs.rmdirSync(directory);
    } catch {
      // Not empty, or already gone: either way nothing to prune.
    }
  };
  for (const directory of keep) walk(directory);
}

/**
 * Write the plan, refusing by default to overwrite local work.
 *
 * @param {string} root
 * @param {object} plan — from planProjectFiles
 * @param {{force?: boolean, dryRun?: boolean, removeFiles?: string[]}} options
 */
export function applyProjectPlan(root, plan, { force = false, dryRun = false, removeFiles = [] } = {}) {
  const comparison = compareProjectPlan(root, plan);
  const conflicts = [...comparison.edited, ...comparison.extra];
  if (comparison.appJs === 'differs') conflicts.unshift('app.js');
  if (comparison.appJs === 'unreadable') {
    throw new AppError('invalid_project',
      `${path.join(root, 'app.js')} cannot be read (${comparison.detail}), so jsn cannot tell whether this `
      + 'directory already holds another application. Nothing was written.',
      'Fix or move app.js, then re-run.');
  }
  // Before anything in the project is touched: the plan has to be a project the
  // reader accepts. Otherwise a resource name the reader refuses is reported
  // only after its file is already on disk, which is a project half-written by
  // its own writer.
  //
  // A pull that writes no record file has nothing to half-write, and the read of
  // the project at the end of it already proves the whole plan reads back, so the
  // scratch render is skipped when nothing is about to be written. That keeps a
  // re-pull of an unchanged project as cheap as it was.
  const recordWrites = comparison.missing.length + comparison.edited.length;
  if (recordWrites > 0) assertPlanReadsBack(plan);
  let migrated = false;
  if (conflicts.length && !force) {
    // A project written before the `.js` default holds the same records in
    // another layout. Re-shaping it loses no authored work, so it is not a local
    // change; anything else still stops the pull before a byte is written. A
    // manifest that differs is never reconciled: it carries the project's
    // identity, backend and version.
    if (comparison.appJs !== 'differs' && isLayoutOnlyChange(root, plan)) {
      migrated = true;
    } else {
      const listed = conflicts.slice(0, 20).map(entry => `  - ${entry}`).join('\n');
      const more = conflicts.length > 20 ? `\n  ... and ${conflicts.length - 20} more` : '';
      throw new AppError('local_edits',
        `${conflicts.length} local change(s) would be lost:\n${listed}${more}\n`
        + (comparison.appJs === 'differs' ? `The local project is not this application: ${comparison.detail}.\n` : '')
        + 'A pulled project is compared with the instance exactly as the instance holds it, so these are either '
        + 'edits that were never uploaded or records the application no longer has. Nothing was written.',
        'Re-run with --force to replace the project with what the instance holds.');
    }
  }

  const written = [];
  const removed = [];
  const realRoot = dryRun ? null : ensureProjectRoot(root);
  // Validate every explicitly requested removal before the first project write.
  // In particular, a tombstone discovered through a symlink must not escape the
  // project root even when a caller has already decided to overwrite local state.
  if (!dryRun) {
    for (const location of removeFiles) assertInsideProject(realRoot, path.join(root, location));
  }
  const write = (location, contents) => {
    if (!dryRun) writeFileAtomic(realRoot, path.join(root, location), contents);
    written.push(location);
  };

  if (comparison.appJs === 'create' || comparison.appJs === 'differs') write('app.js', plan.appJs);
  for (const location of [...plan.files.keys()].sort()) {
    // An unchanged file is left untouched: rewriting it would change its mtime
    // and make an idempotent pull look like a write.
    if (!comparison.missing.includes(location) && !comparison.edited.includes(location)) continue;
    write(location, plan.files.get(location));
  }
  for (const location of removeFiles) {
    if (!dryRun) {
      try {
        fs.rmSync(path.join(root, location));
      } catch (error) {
        throw new AppError('write_error',
          `Cannot remove ${location} from the project: ${error.message}. `
          + 'Files written before it are in place; nothing on the instance was changed.');
      }
    }
    removed.push(location);
  }
  for (const location of comparison.extra) {
    if (!dryRun) {
      const target = path.join(root, location);
      assertInsideProject(realRoot, target);
      try {
        fs.rmSync(target);
      } catch (error) {
        // A removal that did not happen must not be reported as one: the call
        // stops here, with the project in the state it was actually left in.
        throw new AppError('write_error',
          `Cannot remove ${location} from the project: ${error.message}. `
          + 'Files written before it are in place; nothing on the instance was changed.');
      }
    }
    removed.push(location);
  }

  if (!dryRun) {
    // An empty application still gets the directory layout the reader requires,
    // so a project created by a pull is the same shape as one created by init.
    for (const directory of ['records', 'code']) fs.mkdirSync(path.join(root, directory), { recursive: true });
    pruneEmptyDirectories(root);
    // The writers read the project back before building, so the pull proves it
    // produced something the rest of the family accepts.
    readAppProject(root);
  }

  return {
    written,
    removed,
    unchanged: plan.files.size - comparison.missing.length - comparison.edited.length,
    replaced: conflicts.length > 0 && !migrated,
    migrated,
    appJs: comparison.appJs,
  };
}