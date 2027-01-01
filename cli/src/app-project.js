// Read and validate a jsn app project — record format v1 (issue #399).
//
// A project is a plain directory:
//
//   <project>/app.js                          project identity + deployment backend
//   <project>/records/<table>/<slug>.json       one record per file
//   <project>/records/<table>/<slug>.js         one record per file, script inline
//   <project>/records/<table>/<slug>.deleted.json  one committed deletion per file
//   <project>/code/<file>.js                    lifted script bodies
//
// A tombstone (issue #763) is the project's record of a deletion: a commit that
// records intent, not an inference from a missing file. A record that is simply
// absent stays live on every instance, so nothing in this reader ever treats a
// gap as a delete — only a `.deleted.json` file asks for one. Its shape is the
// record it replaced, closed the same way:
//
//   { "sys_id": "<32 hex>", "table": "<directory name>", "deleted": true,
//     "name": "LaptopUtils" }
//
// `sys_id` and `table` are required, `table` must equal the directory, and
// `deleted` must be the literal JSON `true` — `false`, `"true"` and a missing
// key are all refused so a half-edited tombstone cannot ship nothing quietly.
// `name` is optional: the record's display name at removal, kept so the
// identity stays readable in a diff. `fields`, `code` and `script` do not exist
// here (unknown keys are refused), and a tombstone may not share its sys_id or
// slug with a live record: the file that names the row and the file that
// deletes it are one identity in two states, never two copies at once.
//
// A `.js` record keeps the script and the metadata in one file:
//
//   var LaptopUtils = Class.create();
//   LaptopUtils.prototype.isStandard = function (model) { … };
//
//   export default {
//     sys_id: '22222222222222222222222222222222',
//     table: 'sys_script_include',
//     fields: { name: 'LaptopUtils', active: 'true' },
//     script: LaptopUtils,
//   };
//
// Everything above the `export default` statement is the script, byte-for-byte,
// edited and linted as ordinary JavaScript and never executed by the build. The
// default export must be the last statement.
//
// Extraction and the trailing-newline rule (implemented in app-record-js.js):
//
//   script = source.slice(0, start of "export")
//   if (script ends with "\r\n") drop those 2 characters
//   else if (script ends with "\n") drop that 1 character
//
// Nothing else is trimmed, rewritten or re-indented: a BOM, CRLF line endings
// and non-ASCII characters all survive, and a second trailing newline is part
// of the script (that is what "exactly one" means).
//
// `script: LaptopUtils` ships that body and requires the body to declare the
// named symbol at its top level, so renaming the class and forgetting the
// metadata breaks the build. `script: './shared/laptop-utils.js'` reads
// that file's bytes instead (relative to the project root, inside it, and it
// must exist). Any other string is one line of code. A string that looks like
// a path but names no file is an error — it is never silently used as script
// text.
//
// The metadata is parsed, not executed: only the object literal after
// `export default` is evaluated, in an empty `node:vm` context. A function
// value in it is rejected.
//
// `code: { <field>: <path> }` stays exactly what it was for the `.json` form
// (a path relative to the project root), and a record with several code fields
// (a widget's five) names one declaration for one field and paths for the rest.
// Only one
// field may claim the file body.
//
// A record file may also carry a `children` array (issue #764): records the
// platform installs as a unit with the parent, written in the same authored
// file so they cannot drift apart. A child is an object with `sys_id` and
// `table` required and `fields` optional. It has no `code`/`script` body and no
// `children` of its own: grouping is one level deep, and a child is a record,
// not another authored unit. Each child is validated exactly like a top-level
// record (SYS_ID, table name, field names and types, XML-valid text, duplicate
// sys_id across the whole project), and every parent/child pair must have an
// explicit placement decision in app-install-unit.js — a child table that is
// not a known child of the parent's table is a validation error naming the
// file, the parent table and the child table.
//
// `children` is source layout only. Whether a child travels inside the
// parent's update payload or as its own update member is decided per table in
// app-install-unit.js, never inferred here. The parsed record exposes
// `children` (with the same `file` the parent came from) so `jsn app pull` can
// write a grouped row back to that file: app-pull.js reads the layout with
// `readProjectGrouping` and reproduces it in `planProjectFiles`, keeping the
// file's own child order and sorting each child's fields like any other
// record's. A pull into a project with no grouping writes one file per record.
//
// This module only reads and validates; it never serializes and never touches
// an instance. app-build-update-set.js turns the returned project into the
// update-set export envelope the existing importer already accepts.
//
// Code files are read as UTF-8 and returned verbatim: no BOM stripping, no
// CRLF normalization, no trailing-newline change. Callers can assert byte
// equality by re-encoding the returned text.

import fs from 'node:fs';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import vm from 'node:vm';
import { AppError } from './errors.js';
import { extractRecordSource, hasCode, recordSymbolName, topLevelDeclarations } from './app-record-js.js';
import { childInheritedFields, childPlacement, projectRecords } from './app-install-unit.js';
import {
  CLEANUP_EXTENSION, cleanupAnchorTerms, cleanupKey, cleanupScopeProblem, isCleanupFile, parseCleanupQuery,
} from './app-cleanup.js';

export const APP_PROJECT_VERSION = 1;

// Human-readable install-timing policy on a record (#1086), mapped to
// ServiceNow's package directory names (KB0689588):
//   always   (default, omitted) -> update      (new installs and every upgrade)
//   new_only                    -> unload      (new installs, and every install from a file)
//   demo                        -> unload.demo (new installs with demo data)
export const INSTALL_DIRECTORIES = Object.freeze({
  always: 'update',
  new_only: 'unload',
  demo: 'unload.demo',
});

export function installDirectory(install) {
  return INSTALL_DIRECTORIES[install] ?? 'update';
}

// Flow Designer v2 tables store structured JSON payloads as base64-encoded gzip
// strings (`H4sI...`). Pull decodes them into readable JS objects/arrays, and
// the project reader re-encodes them on load so XML/package builds stay exact.
export const GZIP_JSON_FIELDS = Object.freeze(new Set([
  'sys_hub_trigger_instance_v2.trigger_inputs',
  'sys_hub_action_instance_v2.values',
  'sys_hub_sub_flow_instance_v2.values',
  'sys_hub_flow_logic_instance_v2.values',
]));
export const PROJECT_BACKENDS = ['update-set', 'package'];
export const APP_JS_KEYS = Object.freeze(['version', 'app', 'backend', 'description', 'grouping']);

/**
 * Parse an `app.js` project manifest (`export default { ... }`).
 * Evaluated in an isolated VM context so repeated reads never hit ESM cache
 * and project manifests have no ambient access to `process` or `fs`.
 */
export function parseAppJs(text) {
  const source = String(text).replace(/^\uFEFF/, '');
  const match = source.match(/^((?:\s|\/\/[^\r\n]*|\/\*[\s\S]*?\*\/)*)export\s+default\b/);
  if (!match) throw new SyntaxError('app.js must start with "export default"');
  const body = source.slice(match[0].length);
  return vm.runInNewContext(`const __app__ = ${body};\n__app__;`, Object.create(null), { timeout: 1000 });
}
export const APP_KEYS = Object.freeze(['name', 'scope', 'sys_id', 'version']);
export const RECORD_KEYS = Object.freeze(['sys_id', 'table', 'install', 'fields', 'code', 'script', 'children']);
// A child is a record, not a second authored unit: identity, table and fields
// only. `code`/`script` would need a body in the same file (already claimed by
// the parent) and `children` would make grouping recursive.
export const CHILD_KEYS = Object.freeze(['sys_id', 'table', 'fields', 'children']);
// A `.js` record file is metadata only when it ends with one of these.
export const RECORD_EXTENSIONS = Object.freeze(['.json', '.js']);
// A tombstone is a `.json` file whose name ends this way; it is the only thing
// in a project that asks for a delete.
export const TOMBSTONE_EXTENSION = '.deleted.json';
export const TOMBSTONE_KEYS = Object.freeze(['sys_id', 'table', 'deleted', 'name']);
// A scoped cleanup is a `.json` file whose name ends this way (issue #1098):
// the project's record of a Now SDK `delete_multiple` instruction.
export const CLEANUP_KEYS = Object.freeze(['table', 'cleanup', 'query', 'anchor_table', 'anchor_sys_id']);

// Validation failures are a local input problem, not a usage mistake in the
// command line: `jsn app build` exits 1 (not the usage class's exit 2) and
// lists every error at once.
export const PROJECT_ERROR_CODE = 'invalid_project';

const SYS_ID = /^[a-f0-9]{32}$/;
export const TABLE_NAME = /^[a-z][a-z0-9_]*$/;
// Field and code keys become XML element names in the payload. ServiceNow
// columns always satisfy this; a name that does not is a project mistake the
// writer would otherwise only discover from the importer contract.
const FIELD_NAME = /^[A-Za-z_][A-Za-z0-9_.-]*$/;
// Characters that can appear in a relative path we are willing to read. A
// `script` string that contains a separator and nothing outside this set is
// treated as a path, so a missing file is reported instead of being silently
// emitted as one line of script text. A space is included: `code/my rule.js`
// is a real file name, and only characters no file name needs — `(`, `;`, `{`,
// quotes — mark a value as inline code.
const PATH_CHARS = /^[A-Za-z0-9._~@+\\/ \t-]+$/;
// The XML 1.0 Char production. Everything else — NUL and the other C0 controls,
// lone surrogates, U+FFFE/U+FFFF — cannot be carried in a document at all, so a
// field or script holding one is refused instead of being stripped or escaped
// into an artifact the importer would reject.
const XML_INVALID = /[^\t\n\r\u0020-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/u;

/** `U+0001` for the first character XML cannot represent, or null when all can. */
function invalidXmlCharacter(text) {
  const match = XML_INVALID.exec(text);
  return match ? `U+${match[0].codePointAt(0).toString(16).toUpperCase().padStart(4, '0')}` : null;
}

/** One aggregated, ordered validation failure. */
export function errInvalidProject(errors) {
  const list = [...errors];
  const noun = list.length === 1 ? 'error' : 'errors';
  const error = new AppError(PROJECT_ERROR_CODE,
    `Invalid app project (${list.length} ${noun}):\n${list.map(item => `  - ${item}`).join('\n')}`,
    'Fix the listed files and re-run "jsn app build". Nothing was written.');
  error.errors = list;
  return error;
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function oneLine(message) {
  return String(message || '').split('\n')[0].trim();
}

/** Relative, forward-slash path or null when it escapes the project root. */
function insideRoot(root, target) {
  const relative = path.relative(root, target);
  if (path.isAbsolute(relative) || relative === '..' || relative.startsWith(`..${path.sep}`)) return null;
  return relative.split(path.sep).join('/');
}

/** Read a project file that must be an ordinary file inside the project root. */
function readProjectFile(root, file) {
  const stats = fs.statSync(file); // ENOENT / EACCES as before
  // A FIFO or a device would block or stream; only files and directories are
  // input, and a directory still reports EISDIR from the read.
  if (!stats.isFile() && !stats.isDirectory()) throw Object.assign(new Error('not a regular file'), { code: 'ENOTREG' });
  // A link inside the project can point outside it, so read the canonical path.
  const realFile = containedRealPath(root, file);
  if (realFile === null) throw Object.assign(new Error('the path leaves the project through a link'), { code: 'EOUTSIDE' });
  return readUtf8(realFile);
}

function readUtf8(file) {
  // Buffer.toString('utf8') keeps a leading BOM and every original byte of a
  // valid UTF-8 file, which is exactly what lifted script bodies need — but it
  // replaces a malformed byte with U+FFFD, silently shipping different bytes
  // than the author wrote. Decode strictly and let the caller report the file.
  const bytes = fs.readFileSync(file);
  try {
    // ignoreBOM keeps the BOM in the string, as Buffer.toString('utf8') does.
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw Object.assign(new Error('the file is not valid UTF-8'), { code: 'EINVALIDUTF8' });
  }
}

/**
 * A `script` string that names a file we cannot read looks like a path.
 *
 * Existence is checked first, so this only decides what to do when nothing is
 * there: a path-shaped string is an error, anything else is script text.
 */
function looksLikePath(value) {
  // A string holding characters no path can contain is inline JavaScript, not a
  // missing file: `script: '/^active$/.test(value);'` is not an absolute path.
  if (!PATH_CHARS.test(value.trim())) return false;
  if (path.isAbsolute(value)) return true;
  if (/^\.\.?[\\/]/.test(value)) return true;
  if (/\.(?:js|cjs|mjs)$/i.test(value)) return true;
  return /[\\/]/.test(value) && PATH_CHARS.test(value);
}

/**
 * Read a project and collect every validation error, in a stable order.
 *
 * `project` stays null when anything is invalid, exactly as before. Two
 * additive fields let a caller that has more checks to run (the schema
 * validation of #767) work from a rejected project without changing any
 * existing message:
 *
 *   records   the records that passed their own metadata checks, in reader
 *             order — the same list `project.records` holds on success
 *   rejected  one `{ sys_id, file, reason }` per rejected record file
 *             (`sys_id` is '' when the file's identity itself was unreadable)
 *
 * @param {string} [dir] — project directory (default '.')
 * @returns {{ project: object|null, errors: string[], records: object[], rejected: Array<{sys_id: string, file: string, reason: string}> }}
 */
export function validateAppProject(dir = '.') {
  const root = path.resolve(dir);
  const errors = [];
  const project = { root, app: {}, backend: '', description: '', records: [], tombstones: [], cleanups: [] };

  const appJsFile = path.join(root, 'app.js');
  let doc;
  let manifestFailed = false;
  try {
    const text = readProjectFile(root, appJsFile);
    try {
      doc = parseAppJs(text);
    } catch (error) {
      manifestFailed = true;
      errors.push(`app.js: invalid JS (${oneLine(error.message)})`);
    }
  } catch (error) {
    manifestFailed = true;
    errors.push(`app.js: cannot read app.js (${error.code || oneLine(error.message)})`);
  }

  if (!manifestFailed && !isPlainObject(doc)) {
    errors.push('app.js: expected a mapping with version, app, backend and description');
    doc = null;
  }

  if (doc) {
    for (const key of Object.keys(doc)) {
      if (!APP_JS_KEYS.includes(key)) errors.push(`app.js: unknown key "${key}"`);
    }
    if (doc.version !== APP_PROJECT_VERSION) errors.push(`app.js: version must be ${APP_PROJECT_VERSION}`);

    if (!isPlainObject(doc.app)) {
      errors.push('app.js: app must be a mapping with name and scope');
    } else {
      for (const key of Object.keys(doc.app)) {
        if (!APP_KEYS.includes(key)) errors.push(`app.js: unknown app key "${key}"`);
      }
      if (typeof doc.app.name !== 'string' || !doc.app.name.trim()) errors.push('app.js: app.name is required');
      if (typeof doc.app.scope !== 'string' || !doc.app.scope.trim()) errors.push('app.js: app.scope is required');
      if (doc.app.sys_id !== undefined && (typeof doc.app.sys_id !== 'string' || !SYS_ID.test(doc.app.sys_id))) {
        errors.push('app.js: app.sys_id must be 32 lowercase hexadecimal characters');
      }
      // Issue #399: Global is an explicit project target, never the implicit
      // fallback for a scoped app. Without the application sys_id the writer
      // would have to invent one, and the set would silently claim Global.
      const scope = typeof doc.app.scope === 'string' ? doc.app.scope.trim() : '';
      // Both values land in the <sys_app> document (the scope also in an
      // attribute), so a character XML cannot carry is refused here rather than
      // escaped into an artifact the importer would reject.
      for (const [label, text] of [['name', doc.app.name], ['scope', scope]]) {
        const invalid = typeof text === 'string' ? invalidXmlCharacter(text) : null;
        if (invalid) errors.push(`app.js: app.${label} contains ${invalid}, which XML cannot represent`);
      }
      // Only a string is an application sys_id. Coercing a rejected value would
      // satisfy the presence check below with something that is not an id, so a
      // YAML number or boolean stays one diagnostic, not two.
      const sysId = typeof doc.app.sys_id === 'string' ? doc.app.sys_id.trim() : '';
      if (scope && scope !== 'global' && !sysId) {
        errors.push(`app.js: app.sys_id is required when app.scope is "${scope}": `
          + 'a scoped app must name its application sys_id (Global is never an implicit fallback)');
      }
      project.app = {
        ...(typeof doc.app.name === 'string' ? { name: doc.app.name } : {}),
        ...(typeof doc.app.scope === 'string' ? { scope } : {}),
        ...(typeof doc.app.sys_id === 'string' ? { sys_id: doc.app.sys_id } : {}),
        ...(doc.app.version !== undefined ? { version: doc.app.version } : {}),
      };
    }

    if (!PROJECT_BACKENDS.includes(doc.backend)) {
      errors.push(`app.js: backend must be one of: ${PROJECT_BACKENDS.join(', ')}`);
    } else {
      project.backend = doc.backend;
    }
    if (typeof doc.description === 'string') project.description = doc.description;
    if (doc.grouping !== undefined) {
      if (!isPlainObject(doc.grouping)) {
        errors.push('app.js: grouping must be a mapping of parent table to child table rules');
      } else {
        const customGrouping = {};
        for (const [parentTable, childrenMap] of Object.entries(doc.grouping)) {
          if (!TABLE_NAME.test(parentTable) || !isPlainObject(childrenMap)) {
            errors.push(`app.js: grouping.${parentTable} must be a mapping of child tables`);
            continue;
          }
          customGrouping[parentTable] = {};
          for (const [childTable, rule] of Object.entries(childrenMap)) {
            if (!TABLE_NAME.test(childTable) || !isPlainObject(rule) || typeof rule.fk !== 'string' || !FIELD_NAME.test(rule.fk)) {
              errors.push(`app.js: grouping.${parentTable}.${childTable} must specify a valid "fk" field name`);
              continue;
            }
            const placement = rule.placement === 'nested' ? 'nested' : 'standalone';
            customGrouping[parentTable][childTable] = { fk: rule.fk, placement };
          }
        }
        project.grouping = customGrouping;
      }
    }
  }

  const recordsDir = path.join(root, 'records');
  let tables = [];
  try {
    tables = fs.readdirSync(recordsDir, { withFileTypes: true })
      .filter(entry => entry.isDirectory()).map(entry => entry.name).sort();
  } catch (error) {
    errors.push(`records: directory is missing or unreadable (${error.code || oneLine(error.message)})`);
  }

  const seenSysIds = new Map();
  const rejected = [];
  const accepted = [];
  const pendingCleanups = [];
  // app.js names an application row, and that row has an id like any other: a
  // record reusing it would ship two definitions of the same sys_id. The one
  // exception is the app's own row in records/sys_app (checked below).
  if (project.app.sys_id) seenSysIds.set(project.app.sys_id, 'app.js');
  for (const table of tables) {
    const tableDir = path.join(recordsDir, table);
    let files;
    try {
      files = fs.readdirSync(tableDir, { withFileTypes: true })
        .flatMap((entry) => {
          if (entry.isDirectory()) {
            const indexPath = path.join(tableDir, entry.name, 'index.js');
            try {
              if (fs.statSync(indexPath).isFile()) return [`${entry.name}/index.js`];
            } catch {
              // ignore non-record subdirectories
            }
            return [];
          }
          if (isCleanupFile(entry.name) || isTombstoneFile(entry.name)
            || RECORD_EXTENSIONS.some(extension => entry.name.endsWith(extension))) {
            return [entry.name];
          }
          return [];
        })
        .sort();
    } catch (error) {
      errors.push(`records/${table}: directory is unreadable (${error.code || oneLine(error.message)})`);
      continue;
    }
    // Live records are validated before this table's tombstones, and the order
    // is part of the diagnostics: when a sys_id or slug is claimed twice the
    // message names the live file as the owner, which is the file an author
    // edits. The build itself is order-independent — a project with both files
    // is invalid either way.
    const liveSlugs = new Map();
    for (const file of files.filter(name => !isTombstoneFile(name) && !isCleanupFile(name))) {
      const before = errors.length;
      const record = validateRecord({ root, table, tableDir, file, errors, seenSysIds, customGrouping: project.grouping });
      if (record) {
        project.records.push(record);
        liveSlugs.set(record.slug, record.file);
      }
      // A record file that produced any diagnostic is rejected: the build cannot
      // ship it, and the schema check (#767) must be able to name it when
      // another record points at its sys_id.
      if (errors.length > before) {
        rejected.push({ sys_id: record?.sys_id || '', file: `records/${table}/${file}`, reason: errors[before] });
      } else if (record) {
        accepted.push(record);
      }
    }
    for (const file of files.filter(isCleanupFile)) {
      pendingCleanups.push({ table, tableDir, file });
    }
    for (const file of files.filter(isTombstoneFile)) {
      const tombstone = validateTombstone({ root, table, tableDir, file, errors, seenSysIds, liveSlugs });
      if (tombstone) project.tombstones.push(tombstone);
    }
  }

  // A cleanup is anchored to another table's record, so it is validated after
  // every table's live records are known. Refusing an unresolved anchor is the
  // point: a cleanup with no parent would delete rows no record in this build
  // owns. The index is every record the build carries, at any depth — the same
  // set the writer installs (a Flow action snapshot's step is two levels below
  // its member) — so the reader and the writer agree on what is live.
  const liveByIdentity = new Map();
  for (const record of projectRecords(project)) {
    liveByIdentity.set(`${record.table}\u0000${record.sys_id}`, record);
  }
  // The build also ships a deleted record's cleanup, in its DELETE member.
  for (const tombstone of project.tombstones) {
    liveByIdentity.set(`${tombstone.table}\u0000${tombstone.sys_id}`, { ...tombstone, deleted: true });
  }
  const seenCleanups = new Map();
  for (const pending of pendingCleanups) {
    const cleanup = validateCleanup({ ...pending, root, errors, liveByIdentity, seenCleanups, grouping: project.grouping });
    if (cleanup) project.cleanups.push(cleanup);
  }

  // `jsn app convert` keeps the SDK build's whole app row in records/sys_app:
  // an update-set commit writes every field of a sys_app row, and one rebuilt
  // from app.js alone would blank the rest. app.js names the same app, so the
  // two must agree on what they share.
  // A row that was already refused has its own error, so it is not read here.
  const appRow = accepted.find(record => record.table === 'sys_app' && record.sys_id === project.app.sys_id);
  if (appRow && !String(appRow.fields?.version ?? '').trim()) {
    errors.push(`${appRow.file}: fields.version is required, because a commit writes the whole row `
      + 'and a row without one blanks the installed app\'s version');
  } else if (appRow) {
    for (const key of ['name', 'scope', 'version']) {
      const inApp = String(project.app[key] ?? '').trim();
      const inRow = String(appRow.fields?.[key] ?? '').trim();
      if (inApp !== inRow) {
        errors.push(`${appRow.file}: fields.${key} "${inRow}" differs from app.${key} "${inApp}" in app.js; `
          + 'a commit writes the record\'s, so set both to the same value');
      }
    }
  }

  return { project: errors.length ? null : project, errors, records: accepted, rejected };
}

/** True for `records/<table>/<slug>.deleted.json` — the one file that asks for a delete. */
export function isTombstoneFile(name) {
  return name.endsWith(TOMBSTONE_EXTENSION);
}

/** True for `records/<table>/<slug>.cleanup.json` — a scoped child cleanup. */
export { isCleanupFile };

/** One deletion identity as a map key: `<table>\u0000<sys_id>` (neither value holds NUL). */
export function tombstoneKey(table, sysId) {
  return `${table}\u0000${sysId}`;
}

/**
 * The project's committed cleanups, by `<table>\u0000<query>`.
 *
 * `jsn app convert` reads this before planning so a cleanup the next build no
 * longer emits is a local edit like any other file the plan lacks. A malformed
 * file is skipped here — `readAppProject` is where a project reports its own
 * errors — exactly as a malformed tombstone is.
 *
 * @returns {Map<string, {table: string, query: string, file: string}>}
 */
export function readProjectCleanups(dir = '.') {
  const root = path.resolve(dir);
  const cleanups = new Map();
  let tables;
  try {
    tables = fs.readdirSync(path.join(root, 'records'), { withFileTypes: true })
      .filter(entry => entry.isDirectory())
      .map(entry => entry.name)
      .sort();
  } catch {
    return cleanups;
  }
  for (const table of tables) {
    const tableDir = path.join(root, 'records', table);
    let files;
    try {
      files = fs.readdirSync(tableDir).filter(isCleanupFile).sort();
    } catch {
      continue;
    }
    for (const name of files) {
      let raw;
      try {
        raw = JSON.parse(fs.readFileSync(path.join(tableDir, name), 'utf8'));
      } catch {
        continue;
      }
      if (!isPlainObject(raw) || raw.cleanup !== true) continue;
      if (raw.table !== table || !TABLE_NAME.test(table)) continue;
      const parsed = parseCleanupQuery(raw.query);
      if (!parsed.ok) continue;
      cleanups.set(cleanupKey(table, raw.query), {
        table,
        query: raw.query,
        file: `records/${table}/${name}`,
      });
    }
  }
  return cleanups;
}

/**
 * The project's committed deletions, by identity.
 *
 * `jsn app pull` reads this before planning so an instance row can never be
 * written back as a live record over the commit that deleted it. Only a file
 * that would validate as a deletion takes part: the directory names the table,
 * `deleted` must be the literal `true`, and `sys_id` must be a record identity.
 * A malformed tombstone is skipped here — `readAppProject` is where a project
 * reports its own errors — and pull's cleanup still never treats any
 * `.deleted.json` file as an unmanaged record to remove.
 *
 * @returns {Map<string, {table: string, sys_id: string, file: string, name?: string}>}
 */
export function readProjectTombstones(dir = '.') {
  const root = path.resolve(dir);
  const tombstones = new Map();
  let tables;
  try {
    tables = fs.readdirSync(path.join(root, 'records'), { withFileTypes: true })
      .filter(entry => entry.isDirectory())
      .map(entry => entry.name)
      .sort();
  } catch {
    return tombstones;
  }
  for (const table of tables) {
    const tableDir = path.join(root, 'records', table);
    let files;
    try {
      files = fs.readdirSync(tableDir).filter(isTombstoneFile).sort();
    } catch {
      continue;
    }
    for (const name of files) {
      let raw;
      try {
        raw = JSON.parse(fs.readFileSync(path.join(tableDir, name), 'utf8'));
      } catch {
        continue;
      }
      if (!isPlainObject(raw) || raw.deleted !== true) continue;
      if (typeof raw.sys_id !== 'string' || !SYS_ID.test(raw.sys_id)) continue;
      if (raw.table !== table || !TABLE_NAME.test(table)) continue;
      tombstones.set(tombstoneKey(table, raw.sys_id), {
        table,
        sys_id: raw.sys_id,
        file: `records/${table}/${name}`,
        ...(typeof raw.name === 'string' && raw.name.trim() ? { name: raw.name } : {}),
      });
    }
  }
  return tombstones;
}

/** `<slug>` for a record at `<slug>.json`, `<slug>.js` or `<slug>/index.js`. */
function recordSlug(file) {
  return file.endsWith('/index.js') ? file.slice(0, -'/index.js'.length) : file.slice(0, -path.extname(file).length);
}

function validateRecord(context) {
  return context.file.endsWith('.js')
    ? validateSingleFileRecord(context)
    : validateJsonRecord(context);
}

function validateJsonRecord({ root, table, tableDir, file, errors, seenSysIds, customGrouping }) {
  const filePath = path.join(tableDir, file);
  const display = `records/${table}/${file}`;
  let raw;
  try {
    const text = readProjectFile(root, filePath);
    try {
      raw = JSON.parse(text);
    } catch (error) {
      errors.push(`${display}: invalid JSON (${oneLine(error.message)})`);
      return null;
    }
  } catch (error) {
    errors.push(`${display}: cannot read file (${error.code || oneLine(error.message)})`);
    return null;
  }
  if (!isPlainObject(raw)) {
    errors.push(`${display}: expected a JSON object`);
    return null;
  }
  return assembleRecord({ root, table, file, display, raw, errors, seenSysIds, body: null, customGrouping });
}

function validateSingleFileRecord({ root, table, tableDir, file, errors, seenSysIds, customGrouping }) {
  const display = `records/${table}/${file}`;
  let source;
  try {
    source = readProjectFile(root, path.join(tableDir, file));
  } catch (error) {
    errors.push(`${display}: cannot read file (${error.code || oneLine(error.message)})`);
    return null;
  }

  const extracted = extractRecordSource(source, { dir: path.dirname(path.join(tableDir, file)) });
  if (!extracted.ok) {
    errors.push(`${display}: ${extracted.error}`);
    return null;
  }
  return assembleRecord({
    root, table, file, display, raw: extracted.metadata, errors, seenSysIds, body: extracted.body, customGrouping,
  });
}

/**
 * Validate one committed deletion: `records/<table>/<slug>.deleted.json`.
 *
 * The key set is closed exactly like a record's, and `deleted` must be the
 * literal JSON `true`. Both rules exist so a half-edited file fails loudly: a
 * typo (`delete: true`, `deleted: "true"`) would otherwise sit in the project
 * looking authoritative while the package shipped no delete at all — the one
 * failure mode a tombstone cannot afford, because its only job is to remove a
 * row that every other mechanism leaves alone.
 *
 * `name` is metadata for a human reading the diff. It never reaches the
 * payload (a DELETE carries the identity and nothing else), so it is not
 * XML-checked.
 */
function validateTombstone({ root, table, tableDir, file, errors, seenSysIds, liveSlugs }) {
  const display = `records/${table}/${file}`;
  const slug = file.slice(0, -TOMBSTONE_EXTENSION.length);
  let raw;
  try {
    const text = readProjectFile(root, path.join(tableDir, file));
    try {
      raw = JSON.parse(text);
    } catch (error) {
      errors.push(`${display}: invalid JSON (${oneLine(error.message)})`);
      return null;
    }
  } catch (error) {
    errors.push(`${display}: cannot read file (${error.code || oneLine(error.message)})`);
    return null;
  }
  if (!isPlainObject(raw)) {
    errors.push(`${display}: expected a JSON object`);
    return null;
  }

  for (const key of Object.keys(raw)) {
    if (!TOMBSTONE_KEYS.includes(key)) errors.push(`${display}: unknown key "${key}"`);
  }

  // One identity, one file. A record and its tombstone in the same directory
  // describe the same row in two states; keeping both would leave the build
  // shipping an INSERT_OR_UPDATE and a DELETE for one sys_id, and the winner
  // would depend on archive order.
  if (liveSlugs.has(slug)) {
    errors.push(`${display}: slug "${slug}" is still a live record (${liveSlugs.get(slug)}); `
      + 'a tombstone replaces that file, it never accompanies it');
  }

  const sysId = raw.sys_id;
  if (typeof sysId !== 'string' || !SYS_ID.test(sysId)) {
    errors.push(`${display}: sys_id must be 32 lowercase hexadecimal characters`);
  } else if (seenSysIds.has(sysId)) {
    errors.push(`${display}: duplicate sys_id ${sysId} (already used by ${seenSysIds.get(sysId)})`);
  } else {
    seenSysIds.set(sysId, display);
  }

  if (typeof raw.table !== 'string' || !raw.table) {
    errors.push(`${display}: table is required`);
  } else if (raw.table !== table) {
    errors.push(`${display}: table "${raw.table}" does not match its directory records/${table}`);
  } else if (!TABLE_NAME.test(table)) {
    errors.push(`${display}: table "${table}" is not a valid table name`);
  }

  // `!== true` on purpose: "true", 1, {} and a missing key are all refusals,
  // never coerced. A tombstone is an explicit act, so anything short of the
  // literal is a project error rather than a lenient reading.
  if (raw.deleted !== true) {
    errors.push(`${display}: deleted must be the literal JSON true `
      + '(a tombstone is a deletion someone committed, not an inference)');
  }

  if (raw.name !== undefined && (typeof raw.name !== 'string' || raw.name.trim() === '')) {
    errors.push(`${display}: name must be a non-empty string when present`);
  }

  return {
    table,
    slug,
    file: display,
    sys_id: typeof sysId === 'string' ? sysId : '',
    ...(typeof raw.name === 'string' && raw.name.trim() ? { name: raw.name } : {}),
  };
}

/**
 * Validate one scoped cleanup: `records/<table>/<slug>.cleanup.json`.
 *
 * The file carries an instruction, not a row, so it has no sys_id of its own.
 * Its identity is the table plus the query; a second file naming the same pair
 * would ship the same delete twice. `anchor_table`/`anchor_sys_id` name the
 * project record the instruction belongs to, and the query must be equality-only
 * and name the field by which the cleared rows reference that anchor (its
 * identity value). The writer then nests the instruction in that record's
 * update payload, ahead of the build's inserts, so the platform clears the
 * child rows before they are written again.
 */
function validateCleanup({ root, table, tableDir, file, errors, liveByIdentity, seenCleanups, grouping }) {
  const display = `records/${table}/${file}`;
  const slug = file.slice(0, -CLEANUP_EXTENSION.length);
  let raw;
  try {
    const text = readProjectFile(root, path.join(tableDir, file));
    try {
      raw = JSON.parse(text);
    } catch (error) {
      errors.push(`${display}: invalid JSON (${oneLine(error.message)})`);
      return null;
    }
  } catch (error) {
    errors.push(`${display}: cannot read file (${error.code || oneLine(error.message)})`);
    return null;
  }
  if (!isPlainObject(raw)) {
    errors.push(`${display}: expected a JSON object`);
    return null;
  }
  for (const key of Object.keys(raw)) {
    if (!CLEANUP_KEYS.includes(key)) errors.push(`${display}: unknown key "${key}"`);
  }
  if (raw.table !== table) {
    errors.push(`${display}: table "${raw.table ?? ''}" does not match its directory records/${table}`);
  } else if (!TABLE_NAME.test(table)) {
    errors.push(`${display}: table "${table}" is not a valid table name`);
  }
  if (raw.cleanup !== true) {
    errors.push(`${display}: cleanup must be the literal JSON true `);
  }
  const parsed = parseCleanupQuery(raw.query);
  if (!parsed.ok) {
    errors.push(`${display}: query ${typeof raw.query === 'string' ? `"${raw.query}" ` : ''}is unsafe: ${parsed.reason}`);
  }
  let anchor = null;
  const anchorTable = typeof raw.anchor_table === 'string' ? raw.anchor_table.trim() : '';
  const anchorSysId = typeof raw.anchor_sys_id === 'string' ? raw.anchor_sys_id.trim() : '';
  if (!anchorTable || !TABLE_NAME.test(anchorTable)) {
    errors.push(`${display}: anchor_table must be a valid table name`);
  }
  if (!SYS_ID.test(anchorSysId)) {
    errors.push(`${display}: anchor_sys_id must be 32 lowercase hexadecimal characters`);
  }
  if (anchorTable && SYS_ID.test(anchorSysId)) {
    if (anchorTable === table) {
      errors.push(`${display}: a cleanup must be anchored to a different table than the rows it clears`);
    } else {
      anchor = liveByIdentity.get(`${anchorTable}\u0000${anchorSysId}`) ?? null;
      if (!anchor) {
        errors.push(`${display}: anchor ${anchorTable}/${anchorSysId} is not a record this project ships or deletes; ` +
          'a cleanup must belong to one of them');
      }
    }
  }
  if (anchor && parsed.ok) {
    const problem = cleanupScopeProblem(anchor, table, parsed.terms, grouping);
    if (problem) errors.push(`${display}: ${problem}`);
    // A deletion ships after every live record, so its cleanup would remove a row this build has just written.
    const terms = !problem && anchor.deleted ? cleanupAnchorTerms(anchor, table, raw.query, grouping) : null;
    const cleared = terms && [...liveByIdentity.values()].find(record => record.table === table && !record.deleted
      && !parsed.keep.includes(record.sys_id) && terms.every(term => String(record.fields?.[term.field] ?? '') === term.value));
    if (cleared) {
      errors.push(`${display}: the project deletes ${anchorTable}/${anchorSysId} but still holds a ${table} row that belongs to it `
        + `(${cleared.sys_id}); remove that row, or remove the deletion`);
    }
  }
  if (typeof raw.query === 'string' && raw.query.trim()) {
    const key = cleanupKey(table, raw.query);
    if (seenCleanups.has(key)) {
      errors.push(`${display}: duplicate cleanup for ${table} query "${raw.query}" (already in ${seenCleanups.get(key)})`);
    } else {
      seenCleanups.set(key, display);
    }
  }
  return {
    table,
    slug,
    file: display,
    query: typeof raw.query === 'string' ? raw.query : '',
    anchor_table: anchorTable,
    anchor_sys_id: anchorSysId,
  };
}

/**
 * The two record files an author writes most, keyed by path: columns only, and
 * columns with the script in a code file. The help and `jsn app init` print
 * these, so there is one copy to keep true.
 */
export function recordExamples(scope = 'x_1234_my_app') {
  return {
    'records/sys_user_role/loan-user.json': {
      sys_id: '11111111111111111111111111111111',
      table: 'sys_user_role',
      fields: { name: scope === 'global' ? 'loan_user' : `${scope}.loan_user`, description: 'Can request a loan' },
    },
    'records/sys_script/set-priority.json': {
      sys_id: '22222222222222222222222222222222',
      table: 'sys_script',
      fields: { name: 'Set priority', collection: 'incident', when: 'before', action_insert: 'true', active: 'true' },
      code: { script: 'code/set-priority.js' },
    },
  };
}

/** The examples as text: a path, what it is, then JSON that can be pasted as it stands. */
export function formatRecordExamples(scope) {
  return 'Write one file per record. Column values go inside "fields", "table" matches the directory, and a code\n'
    + 'path starts at the project root. Give each record its own sys_id: 32 random lowercase hex characters.\n'
    + Object.entries(recordExamples(scope)).map(([file, record]) => (
      `  ${file}${record.code ? `  (script in ${record.code.script})` : ''}\n`
      + `    { ${Object.entries(record).map(([key, value]) => `"${key}": ${JSON.stringify(value)}`).join(',\n      ')} }\n`
    )).join('');
}

/** `keys "a", "b", "c" and 4 more`, so a wide record stays one readable line. */
function named(noun, names) {
  const shown = names.slice(0, 3).map(name => `"${name}"`).join(', ');
  return `${noun}${names.length > 1 ? 's' : ''} ${shown}${names.length > 3 ? ` and ${names.length - 3} more` : ''}`;
}

/**
 * Validate one record's metadata and resolve every code field to its text.
 *
 * `body` is the script above the default export for a `.js` record, and null
 * for a `.json` record (which has no file body to claim).
 */
function assembleRecord({ root, table, file, display, raw, errors, seenSysIds, body, customGrouping }) {
  const sysId = raw.sys_id;
  const unknown = Object.keys(raw).filter(key => !RECORD_KEYS.includes(key));
  if (unknown.length && raw.fields === undefined) {
    // Columns at the top level: the whole file has the wrong shape, so it is one
    // error that shows the right one. Its other checks would only repeat that.
    const validId = typeof sysId === 'string' && SYS_ID.test(sysId);
    const ownTable = typeof raw.table === 'string' && raw.table ? raw.table : table;
    // `script` and `code` stay beside `fields`: a path moved into it would ship
    // as the script's text.
    const shape = {
      sys_id: validId ? sysId : '<32 lowercase hex characters>', table: ownTable, fields: { name: '...' },
      ...(raw.script === undefined ? {} : { script: '...' }), ...(raw.code === undefined ? {} : { code: { script: 'code/...' } }),
    };
    errors.push(`${display}: no "fields" object, and ${named('unknown key', unknown)}; `
      + `column values go inside "fields": ${JSON.stringify(shape)}`);
    if (ownTable !== table) errors.push(`${display}: table "${ownTable}" does not match its directory records/${table}`);
    if (validId && !seenSysIds.has(sysId)) seenSysIds.set(sysId, display);
    return { table, slug: recordSlug(file), file: display, sys_id: validId ? sysId : '', fields: {}, code: {}, children: [] };
  }
  if (unknown.length) errors.push(`${display}: ${named('unknown key', unknown)}`);

  if (typeof sysId !== 'string' || !SYS_ID.test(sysId)) {
    errors.push(`${display}: sys_id must be 32 lowercase hexadecimal characters`);
  } else if (seenSysIds.has(sysId) && !(table === 'sys_app' && seenSysIds.get(sysId) === 'app.js')) {
    errors.push(`${display}: duplicate sys_id ${sysId} (already used by ${seenSysIds.get(sysId)})`);
  } else {
    seenSysIds.set(sysId, display);
  }

  if (typeof raw.table !== 'string' || !raw.table) {
    errors.push(`${display}: table is required`);
  } else if (raw.table !== table) {
    errors.push(`${display}: table "${raw.table}" does not match its directory records/${table}`);
  } else if (!TABLE_NAME.test(table)) {
    errors.push(`${display}: table "${table}" is not a valid table name`);
  }

  const fieldValue = raw.fields === undefined ? {} : raw.fields;
  const fields = validateFieldMap({ display, prefix: '', table, fields: fieldValue, errors });

  const resolved = resolveCodeFields({ root, display, raw, fields,
    errors, allowBody: body !== null, body: body || '', declarations: body ? topLevelDeclarations(body) : [] });

  const claims = resolved.filter(entry => entry.body).map(entry => entry.name);
  // A `.js` record ships the body above `export default` only when a field
  // names a declaration in it. With neither a claim nor a path elsewhere, the
  // code would be dropped and the metadata shipped alone, so refuse it here.
  if (body !== null && claims.length === 0 && resolved.length === 0 && hasCode(body)) {
    errors.push(`${display}: the script body above "export default" is not used by any field `
      + '(name a declaration with script or code.<field>, or point that field at a .js file)');
  }
  if (claims.length > 1) {
    errors.push(`${display}: fields ${claims.map(name => `"${name}"`).join(' and ')} `
      + 'both claim the file body; only one field may name a declaration');
  }
  if (claims.length === 1 && body === '') {
    errors.push(`${display}: field "${claims[0]}" names a declaration but the script body is empty `
      + '(there is no code above "export default")');
  }
  for (const entry of resolved) {
    if (entry.body) entry.text = body ?? '';
  }
  for (const entry of resolved) {
    if (typeof entry.text !== 'string') continue;
    const invalid = invalidXmlCharacter(entry.text);
    if (invalid) errors.push(`${display}: code.${entry.name} contains ${invalid}, which XML cannot represent`);
  }

  let install;
  if (raw.install !== undefined) {
    if (typeof raw.install !== 'string' || !Object.hasOwn(INSTALL_DIRECTORIES, raw.install)) {
      errors.push(`${display}: install must be one of "always", "new_only", or "demo"`);
    } else if (raw.install !== 'always') {
      install = raw.install;
    }
  }
  return {
    table,
    slug: recordSlug(file),
    file: display,
    sys_id: typeof sysId === 'string' ? sysId : '',
    ...(install ? { install } : {}),
    fields: { ...fields },
    code: Object.fromEntries(resolved.map(entry => [entry.name, { path: entry.path, text: entry.text }])),
    children: validateChildren({
      display,
      parentTable: table,
      parentRecord: { sys_id: typeof sysId === 'string' ? sysId : '', fields },
      raw,
      errors,
      seenSysIds,
      customGrouping,
    }),
  };
}

/**
 * Field names and values, exactly as a top-level record validates them.
 *
 * `prefix` is the child context (`child <table>/<sys_id>: `) when the fields
 * belong to a child; a top-level record passes ''. The function returns a copy
 * so callers never mutate the parsed document, and an empty object when the
 * value is not a mapping (the error is already recorded).
 */
function validateFieldMap({ display, prefix, table = '', fields, errors }) {
  if (!isPlainObject(fields)) {
    errors.push(`${display}: ${prefix}fields must be an object`);
    return {};
  }
  const normalized = {};
  const notScalar = [];
  for (const [name, value] of Object.entries(fields)) {
    if (!FIELD_NAME.test(name)) errors.push(`${display}: ${prefix}field "${name}" is not a valid field name`);
    if (table && GZIP_JSON_FIELDS.has(`${table}.${name}`) && value !== null && typeof value === 'object') {
      normalized[name] = gzipSync(JSON.stringify(value)).toString('base64');
      continue;
    }
    if (!['string', 'number', 'boolean'].includes(typeof value)) {
      notScalar.push(name);
    } else if (typeof value === 'string') {
      const invalid = invalidXmlCharacter(value);
      if (invalid) errors.push(`${display}: ${prefix}field "${name}" contains ${invalid}, which XML cannot represent`);
    }
    normalized[name] = value;
  }
  // One line however many columns hold an object: a row copied with
  // {value, display_value} pairs is one mistake, not one per column.
  if (notScalar.length) {
    errors.push(`${display}: ${prefix}${named('field', notScalar)} must ${notScalar.length > 1 ? 'each ' : ''}be a string, number, or boolean`);
  }
  return normalized;
}

/**
 * Validate a record file's `children` array (issue #764).
 *
 * One level only: a child has identity, table and fields, and no body of its
 * own. Every child is added to the same `seenSysIds` map as the top-level
 * records, so a child that reuses any record's sys_id is reported exactly like
 * a duplicate top-level record. A pair with no explicit placement decision is
 * refused here, before the build, naming the file, the parent table and the
 * child table.
 */
function validateChildren({ display, parentTable, parentRecord, raw, errors, seenSysIds, customGrouping }) {
  if (raw.children === undefined) return [];
  const children = [];
  if (Array.isArray(raw.children)) {
    raw.children.forEach((rawChild, index) => {
      const child = validateChild({
        display, parentTable, parentRecord, at: `children[${index}]`, defaultTable: '', rawChild, errors, seenSysIds, customGrouping,
      });
      if (child) children.push(child);
    });
    return children;
  }
  if (isPlainObject(raw.children)) {
    for (const [childTable, list] of Object.entries(raw.children)) {
      if (!Array.isArray(list)) {
        errors.push(`${display}: children.${childTable} must be an array`);
        continue;
      }
      list.forEach((rawChild, index) => {
        const child = validateChild({
          display, parentTable, parentRecord, at: `children.${childTable}[${index}]`,
          defaultTable: childTable, rawChild, errors, seenSysIds, customGrouping,
        });
        if (child) children.push(child);
      });
    }
    return children;
  }
  errors.push(`${display}: children must be an array or an object keyed by table name`);
  return [];
}

function validateChild({ display, parentTable, parentRecord, at, defaultTable, rawChild, errors, seenSysIds, customGrouping }) {
  if (!isPlainObject(rawChild)) {
    errors.push(`${display}: ${at} must be an object`);
    return null;
  }

  const unknown = Object.keys(rawChild).filter(key => !CHILD_KEYS.includes(key));
  for (const key of unknown.filter(name => name === 'code' || name === 'script')) {
    errors.push(`${display}: ${at}: a child record cannot carry "${key}" (a child is a record, not a second file body)`);
  }
  const stray = unknown.filter(key => key !== 'code' && key !== 'script');
  if (stray.length) {
    errors.push(`${display}: ${at}: ${named('unknown key', stray)}${rawChild.fields === undefined ? '; column values go inside "fields"' : ''}`);
  }

  const tableName = typeof rawChild.table === 'string' && rawChild.table ? rawChild.table : defaultTable;
  const rawSysId = typeof rawChild.sys_id === 'string' ? rawChild.sys_id : '';
  const label = `child ${tableName || '(no table)'}${rawSysId ? `/${rawSysId}` : ''}`;

  if (typeof rawChild.sys_id !== 'string' || !SYS_ID.test(rawChild.sys_id)) {
    errors.push(`${display}: ${at} (${label}): sys_id must be 32 lowercase hexadecimal characters`);
  } else if (seenSysIds.has(rawChild.sys_id)) {
    errors.push(`${display}: ${at} (${label}): duplicate sys_id ${rawChild.sys_id} `
      + `(already used by ${seenSysIds.get(rawChild.sys_id)})`);
  } else {
    // Record where the id was claimed: a later top-level record or another
    // child that reuses it must name this child, not just the file.
    seenSysIds.set(rawChild.sys_id, `${display} ${at}`);
  }

  const customRule = customGrouping?.[parentTable]?.[tableName] ?? null;
  if (!tableName) {
    errors.push(`${display}: ${at} (${label}): table is required`);
  } else if (!TABLE_NAME.test(tableName)) {
    errors.push(`${display}: ${at} (${label}): table "${tableName}" is not a valid table name`);
  } else if (childPlacement(parentTable, tableName) === null && !customRule) {
    errors.push(`${display}: ${at} (${label}): child table "${tableName}" `
      + `is not a known child of "${parentTable}"`);
  }

  const fieldValue = rawChild.fields === undefined ? {} : rawChild.fields;
  const explicitFields = validateFieldMap({ display, prefix: `${label}: `, table: tableName, fields: fieldValue, errors });
  // A child's link to its parent is the install unit's to state, not the
  // author's to restate: `inherit` names the field the platform fills from the
  // parent's sys_id. It applies to every child that names its own table, and
  // every child in a pulled project does, so it cannot be gated on the table
  // being implied. Dropped here, the key never reaches the built payload and the
  // platform creates the row with an empty reference: on a form, elements that
  // belong to no section.
  const inherited = tableName
    ? (customRule && parentRecord?.sys_id
      ? { [customRule.fk]: parentRecord.sys_id }
      : childInheritedFields(parentTable, tableName, parentRecord))
    : {};
  for (const [field, value] of Object.entries(inherited)) {
    if (Object.hasOwn(explicitFields, field) && explicitFields[field] !== value) {
      errors.push(`${display}: ${at} (${label}) sets ${field} to "${explicitFields[field]}", but it is `
        + `a child of ${parentTable} ${parentRecord?.sys_id ?? ''} in this file, which supplies "${value}"`);
    }
  }
  const fields = { ...inherited, ...explicitFields };
  const nestedChildren = tableName && TABLE_NAME.test(tableName)
    ? validateChildren({
      display, parentTable: tableName, parentRecord: { sys_id: rawSysId, fields }, raw: rawChild, errors, seenSysIds, customGrouping,
    })
    : [];

  return {
    table: tableName,
    // The parent's file is the only place a pull can write this child back to;
    // `child` distinguishes it from a top-level record in diagnostics.
    file: display,
    child: true,
    sys_id: rawSysId,
    fields,
    code: {},
    ...(nestedChildren.length ? { children: nestedChildren } : {}),
  };
}

/**
 * Resolve `code` and `script` to one entry per code field.
 *
 * `code.<field>` is a path, or in a `.js` record the name of a declaration in
 * the file body (`code.script: LaptopUtils`), the same named-declaration form
 * `script` uses. `script` is sugar for the field named `script` and
 * additionally accepts one line of code.
 */
function resolveCodeFields({ root, display, raw, fields, errors, allowBody, body, declarations }) {
  const resolved = [];
  const names = new Set();

  const code = raw.code === undefined ? {} : raw.code;
  const codeIsObject = isPlainObject(code);
  if (!codeIsObject) errors.push(`${display}: code must be an object`);

  if (codeIsObject) {
    for (const [name, value] of Object.entries(code)) {
      if (!FIELD_NAME.test(name)) errors.push(`${display}: field "${name}" is not a valid field name`);
      // Both writers emit <sys_id> from the record identity, so a code field of
      // that name would put the element in the payload twice.
      if (name === 'sys_id') {
        errors.push(`${display}: code.sys_id is written from the record identity; remove it from the record`);
        continue;
      }
      if (Object.hasOwn(fields, name)) {
        errors.push(`${display}: field "${name}" is defined in both fields and code`);
      }
      names.add(name);
      const symbol = recordSymbolName(value);
      if (symbol) {
        const problem = checkClaimedSymbol({ display, label: `code.${name}`, symbol,
          allowBody, body, declarations });
        if (problem) errors.push(problem);
        else resolved.push({ name, path: display, text: null, body: true, symbol });
        continue;
      }
      if (typeof value !== 'string' || !value.trim()) {
        errors.push(`${display}: code.${name} must name a declaration in this file, `
          + 'or be a .js path relative to the project root');
        continue;
      }
      const entry = resolveCodePath({ root, display, label: `code.${name}`, value, errors });
      if (entry) resolved.push({ name, ...entry });
    }
  }

  if (raw.script === undefined) return resolved;

  const name = 'script';
  if (names.has(name)) {
    errors.push(`${display}: field "script" is defined in both code and script`);
  } else if (Object.hasOwn(fields, name)) {
    errors.push(`${display}: field "script" is defined in both fields and script`);
  }
  names.add(name);

  const scriptSymbol = recordSymbolName(raw.script);
  if (scriptSymbol) {
    const problem = checkClaimedSymbol({ display, label: 'script', symbol: scriptSymbol,
      allowBody, body, declarations });
    if (problem) errors.push(problem);
    else resolved.push({ name, path: display, text: null, body: true, symbol: scriptSymbol });
    return resolved;
  }

  if (typeof raw.script !== 'string' || !raw.script.trim()) {
    errors.push(`${display}: script must name a declaration in this file, `
      + 'or be a .js path relative to the project root');
    return resolved;
  }
  const entry = resolveScriptValue({ root, display, value: raw.script, errors });
  if (entry) resolved.push({ name, ...entry });
  return resolved;
}

/**
 * A code field that names a declaration: only a `.js` record has a body, and
 * the body must declare that exact name, so a rename cannot silently detach the
 * metadata from the code.
 */
function checkClaimedSymbol({ display, label, symbol, allowBody, body, declarations }) {
  if (!allowBody) {
    return `${display}: ${label} names "${symbol}", but a .json record has no script body `
      + '(the body is the code above the default export in a .js record)';
  }
  if (!declarations.includes(symbol)) {
    const found = declarations.length ? declarations.map(name => `"${name}"`).join(', ') : 'none';
    return `${display}: ${label} names "${symbol}", which is not declared at the top level of `
      + `this file (found: ${found})`;
  }
  if (body.trim() === '') {
    return `${display}: ${label} names "${symbol}" but the script body is empty`;
  }
  return null;
}

/** A `code.<field>` value: a path relative to the project root, always. */
/**
 * The real path of `candidate` when it is inside the real project root, else null.
 *
 * `insideRoot()` compares written paths, which a symlink in the project can
 * escape: `code/x.js -> ~/.aws/credentials` passes the lexical check and then
 * `readFileSync` follows the link. Resolve both the file and the root before
 * reading anything the build embeds in an artifact.
 */
function containedRealPath(root, candidate) {
  let realFile;
  let realRoot;
  try {
    realRoot = fs.realpathSync(root);
    realFile = fs.realpathSync(candidate);
  } catch {
    return null;
  }
  const relative = path.relative(realRoot, realFile);
  // A parent segment is ".." alone or ".." followed by a separator; a file
  // legitimately named "..notes.js" inside the root must not be refused.
  if (relative === '' || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) return null;
  return realFile;
}

const ALLOWED_CODE_EXTENSIONS = new Set(['.js', '.html', '.css', '.scss', '.json', '.xml']);

function resolveCodePath({ root, display, label, value, errors }) {
  if (path.isAbsolute(value)) {
    errors.push(`${display}: ${label} must be relative to the project root, not absolute (${value})`);
    return null;
  }
  const baseDir = value.startsWith('./')
    ? path.dirname(path.join(root, display))
    : root;
  const resolvedPath = path.resolve(baseDir, value);
  const inside = insideRoot(root, resolvedPath);
  if (inside === null) {
    errors.push(`${display}: ${label} escapes the project root (${value})`);
    return null;
  }
  if (!ALLOWED_CODE_EXTENSIONS.has(path.extname(resolvedPath))) {
    errors.push(`${display}: ${label} must point to a supported code file (${[...ALLOWED_CODE_EXTENSIONS].join(', ')}) (${value})`);
    return null;
  }
  try {
    if (!fs.statSync(resolvedPath).isFile()) throw Object.assign(new Error('not a file'), { code: 'ENOENT' });
    const realFile = containedRealPath(root, resolvedPath);
    if (realFile === null) {
      errors.push(`${display}: ${label} resolves outside the project root through a link (${value})`);
      return null;
    }
    // Read the path containment was proved for, not the written one: a link
    // swapped between the check and the read would otherwise carry the build
    // outside the project. `realFile` has no links left to follow.
    return { path: value, text: readUtf8(realFile) };
  } catch (error) {
    errors.push(`${display}: ${label} file not found: ${inside} (${error.code || oneLine(error.message)})`);
    return null;
  }
}

/**
 * A top-level `script` value: an existing file's bytes, or one line of code.
 *
 * A string that resolves to an existing file is a path. A string that looks
 * like a path and does not resolve to a file is an error — never script text.
 */
function resolveScriptValue({ root, display, value, errors }) {
  // A value holding characters no file name needs is one line of code, never a
  // reference: `script: '/^active$/.test(value);'` must reach the fallback
  // below instead of failing as an absolute path. Anything path-shaped,
  // including names with spaces, is resolved and read first.
  if (!PATH_CHARS.test(value.trim())) return { path: null, text: value };
  if (path.isAbsolute(value)) {
    errors.push(`${display}: script must be relative to the project root, not absolute (${value})`);
    return null;
  }
  const resolvedPath = path.resolve(root, value);
  const inside = insideRoot(root, resolvedPath);
  if (inside === null) {
    errors.push(`${display}: script escapes the project root (${value})`);
    return null;
  }

  let stats = null;
  try {
    stats = fs.statSync(resolvedPath);
  } catch {
    // nothing exists at that path; a string may still be one line of code
  }

  if (stats) {
    const realFile = containedRealPath(root, resolvedPath);
    if (realFile === null) {
      errors.push(`${display}: script resolves outside the project root through a link (${value})`);
      return null;
    }
    if (!stats.isFile()) {
      errors.push(`${display}: script path is not a file: ${inside}`);
      return null;
    }
    if (path.extname(resolvedPath) !== '.js') {
      errors.push(`${display}: script path must point to a .js file (${value})`);
      return null;
    }
    // A file can pass both checks and still fail the read (EACCES). Report it
    // with the other project errors instead of throwing out of validation. The
    // read uses the canonical path containment was proved for, never the link.
    try {
      return { path: value, text: readUtf8(realFile) };
    } catch (error) {
      errors.push(`${display}: script cannot be read (${error.code || oneLine(error.message)})`);
      return null;
    }
  }

  if (looksLikePath(value)) {
    errors.push(`${display}: script path does not exist: ${value} `
      + '(a string that looks like a file path must name a file in the project)');
    return null;
  }
  return { path: null, text: value };
}

/**
 * Read a project and throw one aggregated error when anything is invalid.
 *
 * @param {string} [dir] — project directory (default '.')
 * @returns {object} project: { root, app, backend, description, records }
 *   Each record carries `fields` and `code` ({ field: { path, text } }).
 */
export function readAppProject(dir = '.') {
  const { project, errors } = validateAppProject(dir);
  if (errors.length) throw errInvalidProject(errors);
  return project;
}

/**
 * The `grouping:` rules an app.js declares, as a pull needs them.
 *
 * Best effort, like `readProjectGrouping`: a pull runs before anything is
 * written and must not refuse because a project file is malformed — `jsn app
 * build` reports that in full. A missing or unreadable app.js, or one with no
 * `grouping`, returns `null` and the pull behaves exactly as it did before the
 * key was honoured. The rules are validated by the same table, field and
 * placement rules the reader applies, so anything returned here is a rule the
 * project reader accepts.
 */
export function readAppYamlGrouping(dir = '.') {
  let doc;
  try {
    doc = parseAppJs(fs.readFileSync(path.join(path.resolve(dir), 'app.js'), 'utf8'));
  } catch {
    return null;
  }
  if (!isPlainObject(doc) || !isPlainObject(doc.grouping)) return null;
  const rules = {};
  for (const [parentTable, childrenMap] of Object.entries(doc.grouping)) {
    if (!TABLE_NAME.test(parentTable) || !isPlainObject(childrenMap)) continue;
    for (const [childTable, rule] of Object.entries(childrenMap)) {
      if (!TABLE_NAME.test(childTable) || !isPlainObject(rule)) continue;
      if (typeof rule.fk !== 'string' || !FIELD_NAME.test(rule.fk)) continue;
      rules[parentTable] ??= {};
      rules[parentTable][childTable] = {
        fk: rule.fk,
        placement: rule.placement === 'nested' ? 'nested' : 'standalone',
      };
    }
  }
  return Object.keys(rules).length ? rules : null;
}