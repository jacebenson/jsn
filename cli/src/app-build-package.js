// Build a native ServiceNow app package (a ZIP) from a validated app project.
//
// The layout matches what `now-sdk build` + `pack` produce, so the artifact can
// be installed with the platform's own "Install from file" path:
//
//   /package_inventory.csv                 manifest: build scope, app version,
//                                          type, format version, and one
//                                          `<path>;<sha256>` line per file
//   /dictionary/<table>.xml                table bootstrap descriptor with pinned
//                                          db_object_id (issue #1349)
//   /scope/sys_app_<sys_id>.xml            the application record
//   /update/<table>_<sys_id>.xml           one record_update document per record
//                                          (INSERT_OR_UPDATE) or tombstone
//                                          (DELETE) — issue #763
//   /update/sys_dictionary_<table>_null.xml  a table's own dictionary row
//
// Entry names carry a leading slash — that is what the reference archive
// contains, and zip-writer writes names verbatim. The inventory lists the same
// paths without it.
//
// Cell text is escaped character data, never CDATA, and every byte of a script
// body travels through `escapeXmlText` — the same helper the update-set writer
// uses. A literal CR would be normalized to LF by any XML parser, so it is
// emitted as `&#13;`; `]]>` needs no special case because `>` is escaped too.
// The result is that a script re-read from the archive is byte-identical to the
// file it came from (BOM, CRLF, unicode and all).
//
// Nothing here contacts an instance. `now` is accepted for contract symmetry
// with the other writers; no entry byte depends on the clock, so the zip
// container (zip-writer) is where the clock actually lands.
//
// The field lists below are also what `jsn app deploy` reads back and compares
// after an install. They are the single description of "what this package
// says", so the writer cannot drift from the verifier: the XML builders consume
// the same lists, and a test asserts the produced documents carry exactly them.
//
// Not every record can ship as a bare `<record_update>`. A row on a table that
// does not extend `sys_metadata` is not reapplied by an upgrade, so it travels
// as a Metadata Snapshot instead: one `sys_metadata_link` document whose payload
// is the record's own identity and fields (app-metadata-link.js holds the
// decision and the row's shape). A `new_only` or `demo` row ships bare whatever
// its table, except a `new_only` row on a table or column this package creates, which
// would load before it exists. Install and upgrade both apply the payload, and
// the readback still reads the record's own table — verification compares the
// same recordVerificationFields either way, because the wrapped row's content is
// unchanged.

import { createHash } from 'node:crypto';
import { escapeXmlText, escapeXmlAttribute, derivedSysId, fieldElement, listWrapper, listViewNames } from './app-build-update-set.js';
import { referencedName } from './app-named-reference.js';
import {
  METADATA, WRAPPED, buildMetadataLinkXml, decisionFor, defaultWrappedWarning, metadataLinkXmlPath,
} from './app-metadata-link.js';
import { errInvalidProject, installDirectory, TABLE_NAME } from './app-project.js';
import { childPlacement, nestedChoiceLists, projectInstallRecords, projectRecords } from './app-install-unit.js';
import { dictionaryXmlPath, planTableDescriptors } from './app-table-descriptor.js';
import { writeZip } from './zip-writer.js';

/** The inventory's `#version` line: the package format, not the app version. */
export const PACKAGE_FORMAT_VERSION = '1.0.0';
export const INVENTORY_PATH = 'package_inventory.csv';
export const SCOPE_DIR = 'scope';
export const UPDATE_DIR = 'update';

// Instances name scopes like `global`, `x_1234_demo` and `sn_vendor_app`.
const SCOPE_NAME = /^[A-Za-z][A-Za-z0-9_.-]*$/;
// A version is an identity, not free text: it lands in a filename and in the
// manifest, so path separators and whitespace are refused up front.
const VERSION_NAME = /^[A-Za-z0-9][A-Za-z0-9._+-]*$/;
// Fields the package writer generates for every record. A project that sets
// one of these would get a second element carrying a different value.
const RESERVED_RECORD_FIELDS = ['sys_scope', 'sys_update_name'];

/**
 * The application sys_id a package scopes its records to.
 *
 * A scoped project always names one (app-project requires it). A Global
 * project has no scope record to inherit, so a stable id is derived from the
 * project identity — the same trick the update-set writer uses for ids that
 * have no instance identity, which keeps rebuilds byte-identical.
 */
export function packageAppSysId(app) {
  if (typeof app.sys_id === 'string' && app.sys_id) return app.sys_id;
  return derivedSysId('jsn-app-package', app.scope ?? '', app.name ?? '');
}

/** `scope/sys_app_<sys_id>.xml` — the inventory's path, no leading slash. */
export function scopeXmlPath(app) {
  return `${SCOPE_DIR}/sys_app_${packageAppSysId(app)}.xml`;
}

/**
 * `<table>_<sys_id>`, except a table's own dictionary row, which takes the platform's name for it.
 *
 * The installer loads files by name, and creates a table when that row loads. A unique column that loads
 * after it gets no unique index, and a list column gets a side table that an uninstall leaves broken, so
 * the row's name must sort after every record id.
 */
function packageUpdateName(record) {
  return isTableDictionaryRow(record)
    ? `sys_dictionary_${record.fields.name}_null`
    : `${record.table}_${record.sys_id}`;
}

/** True for the table-level sys_dictionary row whose file name comes from its table name. */
function isTableDictionaryRow(record) {
  const { name, element } = record.fields ?? {};
  return record.table === 'sys_dictionary' && Boolean(name) && !element;
}

/** `update/<table>_<sys_id>.xml` — the inventory's path, no leading slash. */
export function recordXmlPath(record) {
  return `${installDirectory(record.install)}/${packageUpdateName(record)}.xml`;
}

/**
 * The tombstones a package carries, in the reader's stable order.
 *
 * One accessor so the build, the plan and the deploy gate all answer "does
 * this package delete anything?" from the same place: a flag derived separately
 * in three modules could drift, and the deploy gate is the wrong place to be
 * wrong about a delete.
 *
 * @param {object} project — from readAppProject()
 * @returns {Array<object>}
 */
export function packagedDeletes(project) {
  return Array.isArray(project?.tombstones) ? project.tombstones : [];
}

/** Replace anything a filename cannot carry, so a default name stays in `cwd`. */
function fileSegment(value) {
  const cleaned = String(value ?? '').normalize('NFKC')
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/^[.-]+|[.-]+$/g, '')
    .slice(0, 180);
  return cleaned || 'app';
}

/** The default artifact name: `<scope>-<version>.zip`. */
export function packageFileName(app) {
  return `${fileSegment(app.scope)}-${fileSegment(app.version)}.zip`;
}

/** The app's own row, when the project carries it: `jsn app convert` keeps the SDK build's whole row in records/sys_app. */
export function appRowOf(project) {
  return (project?.records ?? []).find(record => record.table === 'sys_app' && record.sys_id === project.app?.sys_id);
}

/** Every record the package carries as a document of its own. The app's row ships as the scope document instead. */
export function packagedRecords(project) {
  const appRow = appRowOf(project);
  return projectRecords(project).filter(record => record !== appRow);
}

const LIST_TABLE = 'sys_ui_list';
const LIST_ELEMENT_TABLE = 'sys_ui_list_element';

/**
 * Put separately authored list columns back inside their owning list.
 *
 * A `sys_ui_list_element` is not application metadata and the platform
 * reapplies list columns by loading the owning `sys_ui_list` document, which
 * must contain its columns. A project may still author each column as its own
 * top-level record file; source layout does not change what the package
 * installs. Match only an exact `fields.list_id` to a packaged `sys_ui_list`
 * sys_id, never by table name, view or domain. A missing or foreign owner is
 * refused rather than merged into a lookalike list, and duplicate identities
 * are refused rather than emitted twice.
 *
 * Existing children and their order stay untouched; separate columns follow
 * them in reader order, with their fields and identities unchanged.
 *
 * @param {object} project
 * @returns {{records: object[], errors: string[]}}
 */
function groupListElementRecords(project) {
  const errors = [];
  const records = project?.records ?? [];
  const ownersById = new Map();
  for (const record of records) {
    if (record?.table !== LIST_TABLE) continue;
    const sysId = String(record.sys_id ?? '');
    const owners = ownersById.get(sysId) ?? [];
    owners.push(record);
    ownersById.set(sysId, owners);
  }
  for (const [sysId, owners] of ownersById) {
    if (owners.length < 2) continue;
    const labels = owners.map(owner => owner.file ?? `${LIST_TABLE}/${sysId}`).join(', ');
    errors.push(`duplicate sys_ui_list sys_id ${sysId} (${labels}) makes list_id ownership ambiguous; `
      + 'keep one list owner for each set of columns');
  }

  const elementIds = new Map();
  for (const record of projectRecords(project)) {
    if (record?.table !== LIST_ELEMENT_TABLE) continue;
    const sysId = String(record.sys_id ?? '');
    const first = elementIds.get(sysId);
    if (first) {
      const at = record.file ?? `${LIST_ELEMENT_TABLE}/${sysId}`;
      const owner = first.file ?? `${LIST_ELEMENT_TABLE}/${sysId}`;
      errors.push(`${at}: duplicate sys_ui_list_element sys_id ${sysId} (already used by ${owner}); `
        + 'a list column can appear only once');
      continue;
    }
    elementIds.set(sysId, record);
  }

  const additions = new Map();
  const grouped = new Set();
  for (const record of records) {
    if (record?.table !== LIST_ELEMENT_TABLE) continue;
    const at = record.file ?? `records/${LIST_ELEMENT_TABLE}/${record.sys_id}.json`;
    const rawListId = record.fields?.list_id;
    const listId = rawListId === undefined || rawListId === null ? '' : String(rawListId);
    if (!listId) {
      errors.push(`${at}: sys_ui_list_element has no list_id naming a packaged sys_ui_list; `
        + 'a separate list column needs its owning list in the same package');
      continue;
    }
    const owners = ownersById.get(listId) ?? [];
    if (owners.length === 0) {
      errors.push(`${at}: sys_ui_list_element list_id "${listId}" does not name a sys_ui_list in this package; `
        + 'refusing to attach it to a different list');
      continue;
    }
    if (owners.length > 1) continue; // the duplicate owner is already reported
    const owner = owners[0];
    const elementDirectory = installDirectory(record.install);
    const ownerDirectory = installDirectory(owner.install);
    if (elementDirectory !== ownerDirectory) {
      errors.push(`${at}: sys_ui_list_element install directory "${elementDirectory}" differs from owning `
        + `sys_ui_list ${owner.sys_id} directory "${ownerDirectory}"; a list column cannot change directory `
        + 'by moving inside its owner document');
      continue;
    }
    const elements = additions.get(owner) ?? [];
    elements.push(record);
    additions.set(owner, elements);
    grouped.add(record);
  }

  if (errors.length || additions.size === 0) return { records, errors };
  const normalized = records
    .filter(record => !grouped.has(record))
    .map(record => additions.has(record)
      ? { ...record, children: [...(record.children ?? []), ...additions.get(record)] }
      : record);
  return { records: normalized, errors };
}

/**
 * Explicit `sys_index` records that name an index the platform makes itself.
 *
 * A single unique column gets a unique index with the column, and a single
 * reference column gets a plain index with the column. The platform never
 * writes a `sys_index` record for either, so shipping one makes a deploy report
 * the authored row missing after install. `jsn app convert` already drops and
 * lists those declarations from SDK builds; a hand-authored project must choose
 * one declaration instead of shipping both. Refuse here rather than hiding the
 * absent record or weakening verification.
 *
 * Only an exact single-column match for the platform-made index counts: a
 * canonical `unique_index=true` on a canonical `unique=true` column, or a
 * canonical `unique_index=false` on an `internal_type=reference` column. A
 * different index on that column (a plain index on a unique column, or a unique
 * index on a reference column), a composite index, and a record whose table,
 * column or flags are missing or not canonical booleans are not proven to be
 * platform-made and stay packageable.
 *
 * @param {object} project
 * @returns {string[]}
 */
function platformMadeIndexConflicts(project) {
  const errors = [];
  const canonicalBoolean = (value) => {
    if (value === true || value === 'true') return true;
    if (value === false || value === 'false') return false;
    return null;
  };
  const columns = new Map();
  for (const record of projectRecords(project)) {
    if (record?.table !== 'sys_dictionary') continue;
    const table = typeof record.fields?.name === 'string' ? record.fields.name : '';
    const element = typeof record.fields?.element === 'string' ? record.fields.element : '';
    if (!table || !element) continue;
    const unique = canonicalBoolean(record.fields?.unique) === true;
    const reference = record.fields?.internal_type === 'reference';
    if (!unique && !reference) continue;
    const key = `${table}\0${element}`;
    const list = columns.get(key) ?? [];
    list.push({ record, table, element, unique, reference });
    columns.set(key, list);
  }
  if (columns.size === 0) return errors;

  for (const record of projectRecords(project)) {
    if (record?.table !== 'sys_index') continue;
    const table = typeof record.fields?.logical_table_name === 'string' ? record.fields.logical_table_name : '';
    if (!table) continue;
    const columnList = record.fields?.col_name_string;
    if (typeof columnList !== 'string') continue;
    const elements = columnList.split(',').map(name => name.trim());
    if (elements.length !== 1 || !elements[0]) continue;
    const matches = columns.get(`${table}\0${elements[0]}`) ?? [];
    if (matches.length === 0) continue;
    const indexUnique = canonicalBoolean(record.fields?.unique_index);
    let source;
    let kind;
    if (indexUnique === true) {
      source = matches.find(item => item.unique);
      kind = 'unique';
    } else if (indexUnique === false) {
      source = matches.find(item => item.reference);
      kind = 'reference';
    } else {
      continue;
    }
    if (!source) continue;
    const at = record.file ?? `${record.table}/${record.sys_id}`;
    const sourceAt = source.record.file ?? `${source.record.table}/${source.record.sys_id}`;
    const key = `${source.table}.${source.element}`;
    if (kind === 'unique') {
      errors.push(`${at}: sys_index declares unique_index=true on ${key}, but ${sourceAt} sets that column unique=true `
        + 'and the platform makes the unique index with the column, skipping this sys_index record; a deploy would '
        + 'report it missing. Keep the column declaration and remove this record, or set the column unique=false '
        + 'to install the explicit sys_index record.');
    } else {
      errors.push(`${at}: sys_index declares unique_index=false on ${key}, but ${sourceAt} declares that single `
        + 'reference column; the platform makes the plain index with the column and skips this sys_index record, '
        + 'so a deploy would report it missing. Remove the record; set the column unique=true if the index must be '
        + 'unique.');
    }
  }
  return errors;
}

/**
 * Why this project cannot be packaged, in one ordered list.
 *
 * `readAppProject` already rejects a scoped project without an application
 * sys_id; it does not require `app.version` at all, because an update-set
 * export carries a version only in a sys_app record. A package does — the version is the app's
 * identity on the target instance and is written into both the scope record and
 * the inventory — so the check lives here and the failures are aggregated the
 * same way the reader aggregates its own.
 *
 * @param {object} project — from readAppProject()
 * @returns {string[]}
 */
export function validatePackageTarget(project, { allowTombstones = false } = {}) {
  const errors = [];
  const app = project?.app;
  if (!app || typeof app !== 'object') {
    return ['app: the project has no app identity to package'];
  }

  const scope = typeof app.scope === 'string' ? app.scope.trim() : '';
  // Validation trims, but the writers and buildInventory read the stored
  // value: " global " would be labelled scoped and written with its spaces.
  if (typeof app.scope === 'string' && app.scope !== scope) {
    errors.push('app.js: app.scope must not have leading or trailing whitespace');
  }
  if (!scope) {
    errors.push('app.js: app.scope is required to package an app');
  } else if (!SCOPE_NAME.test(scope)) {
    errors.push(`app.js: app.scope "${scope}" is not a valid scope name `
      + '(letters, digits, "_", "." and "-" only)');
  }

  if (typeof app.version === 'string' && app.version !== app.version.trim()) {
    errors.push('app.js: app.version must not have leading or trailing whitespace');
  }
  if (app.version === undefined || app.version === null
    || (typeof app.version === 'string' && app.version.trim() === '')) {
    errors.push('app.js: app.version is required for the package backend '
      + '(a packaged app carries a version on the target instance)');
  } else if (typeof app.version !== 'string' || !VERSION_NAME.test(app.version.trim())) {
    // A non-string never earned a print: JSON.stringify throws on a YAML alias
    // that refers to itself, and the reader must reach its diagnostics instead.
    let shown;
    try {
      shown = JSON.stringify(app.version);
    } catch {
      shown = `of type ${Array.isArray(app.version) ? 'sequence' : typeof app.version}`;
    }
    errors.push(`app.js: app.version ${shown} is not a packageable version `
      + '(expected a string like "1.0.0": letters, digits, ".", "_", "+" and "-", with no spaces or path separators)');
  }

  const sysId = typeof app.sys_id === 'string' ? app.sys_id.trim() : '';
  if (scope && scope !== 'global' && !sysId) {
    errors.push('app.js: app.sys_id is required when app.scope is "' + scope + '": '
      + 'a scoped package must name the application sys_id its records scope to');
  }

  // The carried app row becomes the scope document, so its identity and version must agree
  // with app.js before anything is built, including whitespace the reader trims away.
  const appRow = appRowOf(project);
  if (appRow) {
    for (const key of ['name', 'scope', 'version']) {
      const expected = String(app[key] ?? '');
      const actual = String(appRow.fields?.[key] ?? '');
      if (actual !== expected) {
        errors.push(`${appRow.file}: fields.${key} "${actual}" differs from app.${key} "${expected}" in app.js; `
          + 'a package ships the app row as its scope document, so set both to the same value');
      }
    }
    const rowScope = appRow.fields && Object.prototype.hasOwnProperty.call(appRow.fields, 'sys_scope')
      ? String(appRow.fields.sys_scope).trim() : '';
    const appSysId = packageAppSysId(app);
    if (rowScope && rowScope !== appSysId) {
      errors.push(`${appRow.file}: fields.sys_scope "${rowScope}" is not this app's sys_id "${appSysId}" in app.js; `
        + 'a package carries only its own application row');
    }
  }

  // The writer emits these from the record identity and the application, so a
  // user-supplied copy would be appended after the generated one and appear
  // twice in the payload; a readback then compares one returned value against
  // two declared ones and can never agree. Children are records too, so the
  // same names are refused inside them (a child has no code fields).
  for (const record of packagedRecords(project)) {
    const at = record.child ? `${record.file} (child ${record.table}/${record.sys_id})` : record.file;
    for (const name of RESERVED_RECORD_FIELDS) {
      if (record.fields && Object.prototype.hasOwnProperty.call(record.fields, name)) {
        errors.push(`${at}: fields.${name} is written by the package backend `
          + '(it comes from the record identity and the application); remove it from the record');
      }
      // The writer emits code fields after the reserved ones, so the same name
      // there would put the element in the payload twice.
      if (record.code && Object.prototype.hasOwnProperty.call(record.code, name)) {
        errors.push(`${at}: code.${name} is written by the package backend `
          + '(it comes from the record identity and the application); remove it from the record');
      }
    }
    if (record.code && Object.prototype.hasOwnProperty.call(record.code, 'sys_id')) {
      errors.push(`${at}: code.sys_id is written by the package backend; remove it from the record`);
    }
  }

  // A package installs one application, so only that application's row has a place in it.
  for (const record of packagedRecords(project)) {
    if (record.table === 'sys_app') {
      errors.push(`${record.file}: a package carries one app row, and this one is not the app in app.js `
        + `(sys_id "${sysId}"). Remove the record`);
    }
  }

  // A table record names the table it defines; a partial update may omit the name. Keep a
  // given name a valid table name (never a path) before a deploy probes it.
  for (const record of packagedRecords(project)) {
    if (record.table !== 'sys_db_object' || !Object.prototype.hasOwnProperty.call(record.fields ?? {}, 'name')) continue;
    const at = record.child ? `${record.file} (child ${record.table}/${record.sys_id})` : record.file;
    const name = record.fields.name;
    if (typeof name !== 'string' || !TABLE_NAME.test(name)) {
      errors.push(`${at}: fields.name ${JSON.stringify(name)} is not a valid table name for a sys_db_object record `
        + '(use lowercase letters, digits and "_", starting with a letter)');
    }
  }

  // The table's own dictionary row is named after the table in the archive.
  // Keep that name a valid table name (never a path) and refuse two rows for one table.
  const dictionaryTables = new Map();
  for (const record of packagedRecords(project)) {
    if (!isTableDictionaryRow(record)) continue;
    const at = record.child ? `${record.file} (child ${record.table}/${record.sys_id})` : record.file;
    const name = record.fields?.name;
    if (typeof name !== 'string' || !TABLE_NAME.test(name)) {
      errors.push(`${at}: fields.name ${JSON.stringify(name)} is not a valid table name for the table's own `
        + 'sys_dictionary row (use lowercase letters, digits and "_", starting with a letter)');
      continue;
    }
    if (dictionaryTables.has(name)) {
      errors.push(`${at}: fields.name "${name}" collides with ${dictionaryTables.get(name)}; `
        + `both are the table's own sys_dictionary row and would share the package update name sys_dictionary_${name}_null`);
    } else {
      dictionaryTables.set(name, at);
    }
  }

  // Grouping is only valid for a pair the install unit declares. The reader
  // already refuses an unknown child table; this is the build's own refusal for
  // a project object that did not come from the reader. Naming both tables is
  // the actionable part: a new table needs an explicit placement decision.
  for (const record of projectRecords(project)) {
    const at = record.child ? `${record.file} (child ${record.table}/${record.sys_id})` : record.file;
    for (const child of record.children ?? []) {
      if (childPlacement(record.table, child.table) === null) {
        errors.push(`${at}: child table "${child.table}" is not a known child of "${record.table}"`);
      }
    }
  }

  // Separate sys_ui_list_element files are grouped into their owner list below;
  // an element with no packaged owner, a foreign owner or a duplicate identity
  // cannot be made upgrade-safe without guessing.
  errors.push(...groupListElementRecords(project).errors);

  // A single unique or reference column makes its index on install, so an
  // explicit sys_index for that same platform-made index is skipped and can
  // never be verified. Refuse the duplicate instead of emitting a failing
  // package, while keeping both supported declarations available on their own.
  errors.push(...platformMadeIndexConflicts(project));

  // ServiceNow's app package installer ignores action="DELETE" members in
  // /update/*.xml (#791). Refuse tombstones at package build time rather than
  // shipping a DELETE document that silently does nothing on install.
  if (!allowTombstones) {
    for (const tombstone of packagedDeletes(project)) {
      const at = tombstone.file ?? `records/${tombstone.table}/${tombstone.slug ?? tombstone.sys_id}.deleted.json`;
      errors.push(`${at}: the package backend cannot delete ${tombstone.table}/${tombstone.sys_id} `
        + '(ServiceNow\'s app package installer ignores action="DELETE" members). '
        + 'Use the update-set backend (jsn app build --backend update-set) to ship deletes, '
        + `or delete the record on the instance (jsn records delete --table ${tombstone.table} --sys-id ${tombstone.sys_id}) `
        + 'and remove the local tombstone file');
    }
  }

  // A query-scoped cleanup is an instruction the package installer does not
  // apply either. Shipping the package without it would keep a child the source
  // removed, which is the silent loss #1098 is about; the update-set backend is
  // the path that carries it.
  for (const cleanup of project?.cleanups ?? []) {
    errors.push(`${cleanup.file}: the package backend cannot carry the query-scoped cleanup `
      + `for ${cleanup.table} ("${cleanup.query}"). `
      + 'Use the update-set backend (jsn app build --backend update-set) to ship delete_multiple cleanup');
  }

  // Complete authored tables get bootstrap descriptors; ambiguous or malformed
  // table definitions are refused before anything is emitted.
  errors.push(...planTableDescriptors(project).errors);

  return errors;
}

/**
 * The `<sys_app>` element's fields, in document order.
 *
 * This is the description of the application row the package installs — and
 * therefore exactly what a deploy reads back and compares. Values are the text
 * the XML carries (`true`, `es_latest`, …), not JavaScript types: the instance
 * column holds text, so comparing text keeps readback honest.
 *
 * @param {object} project
 * @returns {Array<{name: string, value: string}>}
 */
/**
 * The vendor a custom application declares in `sys_app`.
 *
 * ServiceNow names scopes `x_<vendor>_<app>`; the vendor is that middle
 * segment. A `global` or unprefixed scope has no vendor to claim, so it stays
 * empty rather than inventing one.
 */
export function vendorFor(app) {
  const scope = String(app?.scope ?? '').trim();
  const match = /^x_([a-z0-9]+)_/i.exec(scope);
  return match ? match[1].toLowerCase() : '';
}

export function scopeVerificationFields(project) {
  const app = project.app;
  const sysId = packageAppSysId(app);
  const fields = [
    { name: 'sys_id', value: String(sysId) },
    // No `sys_scope` or `sys_update_name`: `sys_app` has neither column. The
    // application's scope is its `scope` field and its identity is the sys_id.
    // Emitting them made the installer treat the package as an application it
    // could not resolve ("Unable to install third party application").
    { name: 'active', value: 'true' },
    { name: 'js_level', value: 'es_latest' },
    { name: 'licensable', value: 'true' },
    // `vendor_prefix` is what tells the installer this row is a custom
    // application rather than a third-party package: ServiceNow drops a
    // `vendor` element on the floor (the column is read-only) and leaves
    // `vendor_prefix` empty, and the installer then refuses the upload with
    // "Unable to install third party application". A scoped project's prefix is
    // the scope's vendor segment (x_acme_thing -> acme); a global project has
    // none, so it stays blank.
    { name: 'vendor_prefix', value: vendorFor(app), verify: false },
    { name: 'name', value: String(app.name ?? '') },
    { name: 'private', value: 'false' },
    { name: 'scope', value: String(app.scope) },
    { name: 'source', value: String(app.scope) },
    { name: 'trackable', value: 'true' },
    { name: 'version', value: String(app.version) },
  ];
  // The row the project carries wins over the values above; the reader has
  // already refused one whose name, scope or version differs from app.js.
  for (const [name, value] of Object.entries(appRowOf(project)?.fields ?? {})) {
    if (name === 'sys_id' || RESERVED_RECORD_FIELDS.includes(name)) continue;
    const field = fields.find(entry => entry.name === name);
    if (field) field.value = String(value);
    else fields.push({ name, value: String(value) });
  }
  return fields;
}

/**
 * One record's fields, in document order: identity and scope reference first,
 * then the record's authored fields, then its code fields.
 *
 * Same contract as scopeVerificationFields: this is what the XML writes and
 * what a deploy compares. Code values keep their exact text, so a readback
 * comparison is byte-for-byte. `readAs` is the column that answers a reference
 * held by name: the instance stores the sys_id it resolved.
 *
 * @param {object} record — from readAppProject()
 * @param {object} app
 * @returns {Array<{name: string, value: string, code?: boolean, readAs?: string}>}
 */
export function recordVerificationFields(record, app) {
  const fields = [
    { name: 'sys_id', value: String(record.sys_id) },
    { name: 'sys_scope', value: String(packageAppSysId(app)) },
    // Platform bookkeeping: an instance recomputes this on update (for
    // sys_dictionary it becomes <table>_<element>), so comparing it against the
    // value the package carried reports a disagreement on every redeploy of an
    // unchanged project. It stays in the payload and out of the comparison.
    { name: 'sys_update_name', value: packageUpdateName(record), verify: false },
  ];
  for (const [name, value] of Object.entries(record.fields ?? {})) {
    if (name === 'sys_id' || RESERVED_RECORD_FIELDS.includes(name)) continue; // emitted once, from the identity
    // The platform rewrites an index's column list to its own dictionary sys_ids
    // from col_name_string, which no role can read: a deploy lists that one as unverified.
    if (record.table === 'sys_index' && name === 'index_col_name') fields.push({ name, value: String(value), verify: false });
    else fields.push({ name, value: String(value), ...(referencedName(record.table, name, value) && { readAs: `${name}.name` }) });
  }
  // The installer drops a list that does not say which domain it is in.
  if (record.table === 'sys_ui_list' && !record.fields?.sys_domain) fields.push({ name: 'sys_domain', value: 'global' });
  for (const [name, entry] of Object.entries(record.code ?? {})) {
    fields.push({ name, value: String(entry.text), code: true });
  }
  return fields;
}

/** The `<sys_app>` document: the application record the package installs. */
export function buildScopeXml(project) {
  const lines = [
    '<?xml version="1.0"?>',
    '<record_update table="sys_app">',
    '  <sys_app action="INSERT_OR_UPDATE" apply_defaults="true">',
  ];
  for (const field of scopeVerificationFields(project)) {
    lines.push(`    <${field.name}>${escapeXmlText(field.value)}</${field.name}>`);
  }
  lines.push('  </sys_app>', '</record_update>', '');
  return lines.join('\n');
}

/**
 * One `<record_update>` document for a record.
 *
 * Element order is fixed by recordVerificationFields. A reserialization of the
 * same project is therefore byte-identical.
 *
 * `packageFields: false` is the shape a Metadata Snapshot payload has: the
 * record without `sys_update_name`, which the installer computes itself. The
 * scope stays in, because the installer adds it on some tables only: on
 * a dev instance a sys_alias shipped without one got the app's, and a flow's inputs,
 * steps and stages landed with a blank scope. A table with no such column
 * ignores the element.
 *
 * Nested children (issue #764) are sibling record elements inside the same
 * `<record_update>`: that is the platform's own multi-record payload shape, and
 * the parent/child placement is already decided by app-install-unit.js. They
 * nest to any depth: an action's step carries its own inputs and outputs.
 * Standalone children never appear here; the builder emits them as their own
 * documents.
 *
 * @param {object} record — from readAppProject()
 * @param {object} app
 * @param {{packageFields?: boolean, placement?: Function}} [options]
 * @returns {string}
 */
export function buildRecordXml(record, app, { packageFields = true, placement = childPlacement, viewNames = null } = {}) {
  const table = record.table;
  const fields = packageFields
    ? recordVerificationFields(record, app)
    : recordVerificationFields(record, app).filter(field => field.name !== 'sys_update_name');
  const list = listWrapper(record, viewNames);
  const lines = [
    '<?xml version="1.0"?>',
    ...(list ? ['<record_update>', `<${list}>`] : [`<record_update table="${escapeXmlAttribute(table)}">`]),
    ...recordElementLines(record, app, fields),
  ];
  const addNested = (parent) => {
    for (const child of parent.children ?? []) {
      if (placement(parent.table, child.table) !== 'nested') continue;
      // sys_choice children of sys_dictionary are emitted as a dedicated
      // /update/sys_choice_<table>_<element>.xml <sys_choice_set> document.
      if (child.table === 'sys_choice') continue;
      lines.push(...recordElementLines(child, app));
      addNested(child);
    }
  };
  addNested(record);
  // A flow's choices sit one level down, on its snapshot. Follow only nested
  // placement: a standalone child's choices belong to its own document.
  const collectChoiceLists = (parent) => [
    ...nestedChoiceLists(parent),
    ...(parent.children ?? [])
      .filter(child => child.table !== 'sys_choice' && placement(parent.table, child.table) === 'nested')
      .flatMap(collectChoiceLists),
  ];
  // A choice is not an application file; its choice set or list element names
  // the app, so the row carries neither package field.
  const choiceRowFields = row => recordVerificationFields(row, app)
    .filter(field => field.name !== 'sys_scope' && field.name !== 'sys_update_name');
  for (const { table: owner, field, rows } of collectChoiceLists(record)) {
    lines.push(`  <sys_choice field="${escapeXmlAttribute(field)}" table="${escapeXmlAttribute(owner)}">`,
      ...rows.flatMap(row => recordElementLines(row, app, choiceRowFields(row))), '  </sys_choice>');
  }
  if (list) lines.push('</sys_ui_list>');
  lines.push('</record_update>', '');
  return lines.join('\n');
}

/** The record element and its fields, in the fixed verification order. */
function recordElementLines(record, app, fields = recordVerificationFields(record, app)) {
  const table = record.table;
  const lines = [`  <${table} action="INSERT_OR_UPDATE" apply_defaults="true">`];
  for (const field of fields) {
    lines.push(field.name === 'sys_scope'
      ? `    <sys_scope display_value="${escapeXmlAttribute(app.scope)}">${escapeXmlText(field.value)}</sys_scope>`
      : `    ${fieldElement(table, field.name, field.value)}`);
  }
  lines.push(`  </${table}>`);
  return lines;
}

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

/**
 * The `<record_update>` document that deletes one tombstoned row.
 *
 * The shape is the platform's DELETE convention, which `record-xml.js` already
 * accepts on import (`ACTIONS` there is INSERT_OR_UPDATE and DELETE, and its
 * verifier treats a DELETE row as landed when the row is gone):
 *
 *   <record_update table="t"><t action="DELETE"><sys_id>…</sys_id></t></record_update>
 *
 * Exactly one `sys_id` element and nothing else: a DELETE names the row, it
 * does not restate the fields — the instance's row is being removed, so any
 * other element would describe state that will not exist. For the same reason
 * there is no `apply_defaults`.
 *
 * @param {{table: string, sys_id: string}} tombstone — from readAppProject()
 * @returns {string}
 */
export function buildDeleteXml(tombstone) {
  const table = tombstone.table;
  const lines = [
    '<?xml version="1.0"?>',
    `<record_update table="${escapeXmlAttribute(table)}">`,
    `  <${table} action="DELETE">`,
    `    <sys_id>${escapeXmlText(tombstone.sys_id)}</sys_id>`,
    `  </${table}>`,
    '</record_update>',
    '',
  ];
  return lines.join('\n');
}

/**
 * The manifest. Header order and spelling are the reference artifact's; the
 * checksums are over the exact bytes stored in the archive, so a consumer can
 * verify an entry without trusting the writer.
 *
 * @param {{app: object, files: Array<{name: string, bytes: Buffer}>}} input
 * @returns {string}
 */
export function buildInventory({ app, files }) {
  const type = app.scope === 'global' ? 'global' : 'scoped';
  // `#build` is the application's sys_id for a scoped app, not its scope name:
  // the installer resolves the upload against that identity, and a scope name
  // there makes it treat the package as an unresolvable third-party app
  // ("Unable to install third party application '<scope>'"). Global has no
  // application row, so it keeps the scope word. The SDK's own packer writes
  // the same value (`generatePackageInventoryFromDirectory`: scopeId unless the
  // scope is global).
  const build = type === 'global' ? app.scope : packageAppSysId(app);
  const lines = [
    `#build=${build}`,
    `#appVersion=${app.version}`,
    `#type=${type}`,
    `#version=${PACKAGE_FORMAT_VERSION}`,
  ];
  for (const file of files) {
    lines.push(`${file.name};${sha256(file.bytes)}`);
  }
  return `${lines.join('\n')}\n`;
}

/**
 * Order records so a reference target is installed before the record holding it.
 *
 * The installer applies update documents in archive order. A field whose value
 * is another packaged record's sys_id therefore points at a record that may not
 * exist yet, and the platform resolves that differently depending on version and
 * on whether the row already exists — a reference to a record written later can
 * come back empty. Ordering the dependency first removes that reliance.
 *
 * A packaged table or column is also defined before the rows that need it: a
 * sys_dictionary row waits for the sys_db_object row naming its table, and a
 * record on a table waits for that table's packaged sys_db_object and
 * sys_dictionary rows. Both travel as update documents so a new_only row on a
 * new table or column loads after its definition even when the table name sorts
 * before sys_dictionary.
 *
 * Only values that are the sys_id of another record in *this* package count.
 * References to records outside the package (sys_user, a platform table) cannot
 * be ordered and are left alone.
 *
 * A cycle cannot be ordered. Its members keep their source order and are
 * reported, so the build can say so instead of shipping a silent surprise; the
 * installer resolves an in-package cycle on a clean install, but that is its
 * behaviour to guarantee, not something a package should depend on.
 *
 * @param {Array<object>} records — from readAppProject(), in the reader's order
 * @returns {{ordered: Array<object>, cycles: string[][]}}
 */
export function orderRecordsByReferences(records) {
  const position = new Map(records.map((record, index) => [record.sys_id, index]));
  const tableDefinitions = new Map();
  const columnDefinitions = new Map();
  const addDefinition = (map, name, sysId) => {
    if (!name || !sysId) return;
    const list = map.get(name);
    if (list) {
      if (!list.includes(sysId)) list.push(sysId);
    } else {
      map.set(name, [sysId]);
    }
  };
  for (const record of records) {
    if (record.table === 'sys_db_object') addDefinition(tableDefinitions, String(record.fields?.name ?? ''), record.sys_id);
    if (record.table === 'sys_dictionary') addDefinition(columnDefinitions, String(record.fields?.name ?? ''), record.sys_id);
  }
  const schemaDependencies = (record) => {
    const found = [];
    const add = (sysId) => {
      if (sysId && sysId !== record.sys_id && position.has(sysId) && !found.includes(sysId)) found.push(sysId);
    };
    // A column row belongs to the table it describes, so the table exists first.
    if (record.table === 'sys_dictionary') {
      for (const sysId of tableDefinitions.get(String(record.fields?.name ?? '')) ?? []) add(sysId);
    } else {
      for (const source of projectRecords({ records: [record] })) {
        if (source.table === 'sys_dictionary') {
          for (const sysId of tableDefinitions.get(String(source.fields?.name ?? '')) ?? []) add(sysId);
          continue;
        }
        for (const sysId of tableDefinitions.get(source.table) ?? []) add(sysId);
        for (const sysId of columnDefinitions.get(source.table) ?? []) add(sysId);
      }
    }
    return found.sort((left, right) => position.get(left) - position.get(right));
  };
  const dependencies = new Map(records.map(record => [record.sys_id,
    [...new Set([...dependenciesOf(record, position), ...schemaDependencies(record)])]
      .sort((left, right) => position.get(left) - position.get(right))]));

  // Strongly connected components (Tarjan). Edges point from a record to the
  // records it references, so a component completes only after every component
  // it depends on: emitting components in completion order installs
  // dependencies first.
  const index = new Map();
  const low = new Map();
  const stack = [];
  const onStack = new Set();
  const components = [];
  let counter = 0;

  const connect = (sysId) => {
    index.set(sysId, counter);
    low.set(sysId, counter);
    counter += 1;
    stack.push(sysId);
    onStack.add(sysId);
    for (const dependencyId of dependencies.get(sysId)) {
      if (!index.has(dependencyId)) {
        connect(dependencyId);
        low.set(sysId, Math.min(low.get(sysId), low.get(dependencyId)));
      } else if (onStack.has(dependencyId)) {
        low.set(sysId, Math.min(low.get(sysId), index.get(dependencyId)));
      }
    }
    if (low.get(sysId) === index.get(sysId)) {
      const members = [];
      let popped;
      do {
        popped = stack.pop();
        onStack.delete(popped);
        members.push(popped);
      } while (popped !== sysId);
      components.push(members);
    }
  };

  for (const record of records) {
    if (!index.has(record.sys_id)) connect(record.sys_id);
  }

  const bySource = (left, right) => position.get(left) - position.get(right);
  const ordered = [];
  const cycles = [];
  for (const members of components) {
    // A component is either a single record with no self reference, or a
    // reference cycle. A cycle has no internal order the installer can honour,
    // so its members keep the project's own order; components still appear
    // dependency first.
    const sorted = members.slice().sort(bySource);
    for (const sysId of sorted) ordered.push(records[position.get(sysId)]);
    if (members.length > 1) cycles.push([...sorted, sorted[0]]);
  }

  return { ordered, cycles };
}

/** sys_ids this record's fields point at, ordered by the record's position. */
function dependenciesOf(record, position) {
  const found = [];
  // A nested child installs with its parent, so a reference the child carries
  // is still a reference of this install unit and must be ordered the same way.
  for (const source of projectRecords({ records: [record] })) {
    for (const [name, value] of Object.entries(source.fields ?? {})) {
      if (name === 'sys_id') continue;
      const target = String(value);
      if (target === source.sys_id) continue; // a self reference needs nothing
      if (position.has(target) && !found.includes(target)) found.push(target);
    }
  }
  // Independent dependencies tie-break on where their record sits in the
  // project, not on the order of the fields that mention them.
  return found.sort((left, right) => position.get(left) - position.get(right));
}

/**
 * Build the package: the archive entries, and the inventory text they carry.
 *
 * Entries are ordered inventory-first, then the scope record, then one update
 * document per project record — dependency first, and otherwise in the reader's
 * stable order (tables and files sorted) — and the tombstones last. The clock
 * does not reach an entry, so an unchanged project always produces the same
 * entry bytes.
 *
 * Deletes last is deliberate. The installer applies update documents in archive
 * order, so a DELETE that ran before the live records would remove a row a
 * later INSERT_OR_UPDATE still references, and a delete that ran before a
 * re-add would be undone by it. Putting every delete after every add/update
 * also means an install that dies halfway has added or changed records and not
 * yet removed any — the recoverable direction.
 *
 * A record whose table has an evidenced `METADATA` decision ships as its own
 * document. Every other record ships as a `sys_metadata_link` snapshot, because
 * a bare row outside `sys_metadata` is never changed by an upgrade. A table with
 * no per-table decision still wraps — that is the safe direction — and the
 * returned `warnings` names it, so the build can say what it defaulted.
 *
 * `wrapping` is the seam a test uses to prove the refusal path; production
 * always classifies through app-metadata-link.js. An `wrapped` decision without
 * evidence refuses the whole build before any entry exists, so a future entry
 * can never ship guessed XML.
 *
 * @param {object} project — from readAppProject()
 * @param {{now?: Date, wrapping?: (table: string) => object}} [options]
 * @returns {{entries: Array<{name: string, bytes: Buffer}>, inventory: string,
 *   cycles: string[][], warnings: string[], deletes: Array<object>}}
 */
export function buildAppPackage(project, { now = new Date(), wrapping = decisionFor } = {}) {
  const errors = validatePackageTarget(project);
  if (errors.length) throw errInvalidProject(errors);

  // Fail on an unusable clock here rather than after the caller has started
  // writing, so "nothing was written" stays true for every rejection.
  const clock = now instanceof Date ? now : new Date(now);
  if (Number.isNaN(clock.getTime())) {
    throw errInvalidProject(['build: the injected clock is not a valid date']);
  }

  const app = project.app;
  const appSysId = packageAppSysId(app);
  const deletes = packagedDeletes(project);
  const { descriptors } = planTableDescriptors(project);
  const dictionaryFiles = descriptors.map(({ table, xml }) => ({
    name: dictionaryXmlPath(table),
    bytes: Buffer.from(xml, 'utf8'),
  }));
  // Every record the project carries: a grouped child is a record like any
  // other for ordering, wrapping and verification.
  const appRow = appRowOf(project);
  const records = project.records.filter(record => record !== appRow);
  const listGrouping = groupListElementRecords({ ...project, records });
  if (listGrouping.errors.length) throw errInvalidProject(listGrouping.errors);
  const { ordered, cycles } = orderRecordsByReferences(
    projectInstallRecords({ ...project, records: listGrouping.records }),
  );

  // Classify every record before emitting anything: a decision this build
  // cannot evidence must refuse the package as a whole, not half-emit it.
  const decisions = new Map();
  const refusals = [];
  for (const record of ordered) {
    const decision = wrapping(record.table);
    decisions.set(record.sys_id, decision);
    const label = record.file ?? `${record.table}/${record.sys_id}`;
    if (decision.decision !== METADATA && decision.decision !== WRAPPED) {
      refusals.push(`${label}: unknown wrapping decision "${decision.decision}" for table "${record.table}"`);
    } else if (decision.decision === WRAPPED && !decision.evidence) {
      refusals.push(`${label}: the sys_metadata_link payload for this table is not yet evidenced `
        + `(table "${record.table}"); nothing was emitted`);
    }
  }
  if (refusals.length) throw errInvalidProject(refusals);

  const warnings = [];
  const warns = new Set();

  // Issue #1085: ServiceNow's app package installer refuses sys_choice inside
  // sys_metadata_link ("Skipped Error"). Collect both nested sys_choice
  // children of sys_dictionary and standalone sys_choice records with
  // (name, element) and emit one native /update/sys_choice_<table>_<element>.xml
  // document per (table, element) pair wrapping them in <sys_choice_set>.
  const choiceGroups = new Map();
  const addChoiceToGroup = (tableName, element, choice) => {
    const key = `${tableName}\0${element}`;
    let group = choiceGroups.get(key);
    if (!group) {
      group = { tableName, element, choices: [] };
      choiceGroups.set(key, group);
    }
    group.choices.push(choice);
  };
  for (const record of ordered) {
    if (record.table === 'sys_dictionary') {
      const tableName = record.fields?.name || '';
      const element = record.fields?.element || '';
      if (tableName && element) {
        for (const child of record.children ?? []) {
          if (child.table === 'sys_choice') {
            addChoiceToGroup(tableName, element, child);
          }
        }
      }
    }
  }

  const ownTables = new Set(ordered.filter(record => record.table === 'sys_db_object').map(record => record.fields?.name));
  const ownColumns = new Set(projectRecords(project).filter(record => record.table === 'sys_dictionary').map(({ fields }) => `${fields?.name}.${fields?.element}`));
  const viewNames = listViewNames(projectRecords(project));
  const recordFiles = [];
  for (const record of ordered) {
    if (record.table === 'sys_choice' && record.fields?.name && record.fields?.element) {
      addChoiceToGroup(record.fields.name, record.fields.element, record);
      continue;
    }
    const decision = decisions.get(record.sys_id);
    // A snapshot exists so an upgrade reapplies the row. The installer reapplies
    // `unload` and `unload.demo` itself, and the demo load can skip a snapshot
    // while reporting success, so those rows ship plain, as the Now SDK ships them.
    // `unload` loads before `update` creates this package's tables and columns, and a
    // row or value with nowhere to go is dropped unreported, so that row waits in
    // `update` as a snapshot.
    const beforeItsTable = record.install === 'new_only'
      && (ownTables.has(record.table) || Object.keys({ ...record.fields, ...record.code }).some(name => ownColumns.has(`${record.table}.${name}`)));
    // A row that needs a table or column this package creates waits in update even when its table is metadata.
    if (!beforeItsTable && (decision.decision === METADATA || installDirectory(record.install) !== UPDATE_DIR)) {
      recordFiles.push({ name: recordXmlPath(record), bytes: Buffer.from(buildRecordXml(record, app, { viewNames }), 'utf8') });
      continue;
    }
    // One warning per table: two defaulted rows on the same table are one
    // maintainer decision, and the summary should not repeat it per record.
    if (decision.explicit !== true && !warns.has(record.table)) {
      warns.add(record.table);
      warnings.push(defaultWrappedWarning(record.table));
    }
    // The payload names the row's scope and leaves out sys_update_name; see
    // buildRecordXml.
    const innerXml = buildRecordXml(record, app, { packageFields: false, viewNames });
    recordFiles.push({
      name: metadataLinkXmlPath(beforeItsTable ? { ...record, install: 'always' } : record),
      bytes: Buffer.from(buildMetadataLinkXml({ record, app, appSysId, innerXml }), 'utf8'),
    });
  }

  const choiceSetFiles = [...choiceGroups.values()]
    .sort((a, b) => a.tableName.localeCompare(b.tableName) || a.element.localeCompare(b.element))
    .map(({ tableName, element, choices }) => {
      const updateName = `sys_choice_${tableName}_${element}`;
      const choiceSetId = derivedSysId('jsn-app-choice-set', appSysId, updateName);
      const lines = [
        '<?xml version="1.0" encoding="UTF-8"?>',
        '<record_update>',
        `  <sys_choice action="INSERT_OR_UPDATE" field="${escapeXmlAttribute(element)}" table="${escapeXmlAttribute(tableName)}" version="3">`,
        '    <sys_choice_set action="INSERT_OR_UPDATE">',
        `      <element>${escapeXmlText(element)}</element>`,
        `      <name>${escapeXmlText(tableName)}</name>`,
        '      <sys_class_name>sys_choice_set</sys_class_name>',
        `      <sys_id>${choiceSetId}</sys_id>`,
        `      <sys_name>${escapeXmlText(element)}</sys_name>`,
        `      <sys_package>${escapeXmlText(appSysId)}</sys_package>`,
        `      <sys_scope display_value="${escapeXmlAttribute(app.scope)}">${escapeXmlText(appSysId)}</sys_scope>`,
        `      <sys_update_name>${escapeXmlText(updateName)}</sys_update_name>`,
        '    </sys_choice_set>',
      ];
      for (const choice of choices) {
        const fields = recordVerificationFields(choice, app)
          .filter(field => field.name !== 'sys_scope' && field.name !== 'sys_update_name');
        lines.push('    <sys_choice action="INSERT_OR_UPDATE">');
        for (const field of fields) {
          lines.push(`      <${field.name}>${escapeXmlText(field.value)}</${field.name}>`);
        }
        lines.push('    </sys_choice>');
      }
      lines.push('  </sys_choice>', '</record_update>', '');
      return {
        name: `${UPDATE_DIR}/${updateName}.xml`,
        bytes: Buffer.from(lines.join('\n'), 'utf8'),
      };
    });

  const files = [
    // Bootstrap descriptors come before the records they create. Apps without
    // tables produce no dictionary files and keep the previous archive layout
    // byte for byte.
    ...dictionaryFiles,
    { name: scopeXmlPath(app), bytes: Buffer.from(buildScopeXml(project), 'utf8') },
    ...recordFiles,
    ...choiceSetFiles,
    // Tombstones last: the installer applies entries in order, so every add and
    // update lands before any delete removes a row they might reference.
    ...deletes.map(tombstone => ({
      name: recordXmlPath(tombstone),
      bytes: Buffer.from(buildDeleteXml(tombstone), 'utf8'),
    })),
  ];
  warnings.sort();

  const inventory = buildInventory({ app, files });
  const entries = [
    // Every archive entry carries the leading slash, the inventory included.
    { name: `/${INVENTORY_PATH}`, bytes: Buffer.from(inventory, 'utf8') },
    ...files.map(file => ({ name: `/${file.name}`, bytes: file.bytes })),
  ];
  return { entries, inventory, cycles, warnings, deletes };
}

/**
 * The artifact bytes: entries, manifest text and the zip container.
 *
 * `jsn app build --backend package` writes this zip, and `jsn app deploy`
 * uploads it. Both call this one function, so the deployed archive is the
 * artifact the build command produces — not a second assembly of the same
 * parts that could drift.
 *
 * @param {object} project — from readAppProject()
 * @param {{now?: Date, wrapping?: (table: string) => object}} [options]
 * @returns {{entries: Array<{name: string, bytes: Buffer}>, inventory: string,
 *   warnings: string[], zip: Buffer}}
 */
export function buildPackageZip(project, { now = new Date(), wrapping = decisionFor } = {}) {
  const built = buildAppPackage(project, { now, wrapping });
  return { ...built, zip: writeZip(built.entries, { now }) };
}