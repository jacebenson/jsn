// Build a native ServiceNow app package (a ZIP) from a validated app project.
//
// The layout matches what `now-sdk build` + `pack` produce, so the artifact can
// be installed with the platform's own "Install from file" path:
//
//   /package_inventory.csv                 manifest: build scope, app version,
//                                          type, format version, and one
//                                          `<path>;<sha256>` line per file
//   /scope/sys_app_<sys_id>.xml            the application record
//   /update/<table>_<sys_id>.xml           one record_update document per record
//                                          (INSERT_OR_UPDATE) or tombstone
//                                          (DELETE) — issue #763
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

import { createHash } from 'node:crypto';
import { escapeXmlText, escapeXmlAttribute, derivedSysId } from './app-build-update-set.js';
import { errInvalidProject } from './app-project.js';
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

/** `update/<table>_<sys_id>.xml` — the inventory's path, no leading slash. */
export function recordXmlPath(record) {
  return `${UPDATE_DIR}/${record.table}_${record.sys_id}.xml`;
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

/**
 * Why this project cannot be packaged, in one ordered list.
 *
 * `readAppProject` already rejects a scoped project without an application
 * sys_id; it does not require `app.version` at all, because an update-set
 * export carries no version. A package does — the version is the app's
 * identity on the target instance and is written into both the scope record and
 * the inventory — so the check lives here and the failures are aggregated the
 * same way the reader aggregates its own.
 *
 * @param {object} project — from readAppProject()
 * @returns {string[]}
 */
export function validatePackageTarget(project) {
  const errors = [];
  const app = project?.app;
  if (!app || typeof app !== 'object') {
    return ['app: the project has no app identity to package'];
  }

  const scope = typeof app.scope === 'string' ? app.scope.trim() : '';
  // Validation trims, but the writers and buildInventory read the stored
  // value: " global " would be labelled scoped and written with its spaces.
  if (typeof app.scope === 'string' && app.scope !== scope) {
    errors.push('app.yaml: app.scope must not have leading or trailing whitespace');
  }
  if (!scope) {
    errors.push('app.yaml: app.scope is required to package an app');
  } else if (!SCOPE_NAME.test(scope)) {
    errors.push(`app.yaml: app.scope "${scope}" is not a valid scope name `
      + '(letters, digits, "_", "." and "-" only)');
  }

  if (typeof app.version === 'string' && app.version !== app.version.trim()) {
    errors.push('app.yaml: app.version must not have leading or trailing whitespace');
  }
  if (app.version === undefined || app.version === null
    || (typeof app.version === 'string' && app.version.trim() === '')) {
    errors.push('app.yaml: app.version is required for the package backend '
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
    errors.push(`app.yaml: app.version ${shown} is not a packageable version `
      + '(expected a string like "1.0.0": letters, digits, ".", "_", "+" and "-", with no spaces or path separators)');
  }

  const sysId = typeof app.sys_id === 'string' ? app.sys_id.trim() : '';
  if (scope && scope !== 'global' && !sysId) {
    errors.push('app.yaml: app.sys_id is required when app.scope is "' + scope + '": '
      + 'a scoped package must name the application sys_id its records scope to');
  }

  // The writer emits these from the record identity and the application, so a
  // user-supplied copy would be appended after the generated one and appear
  // twice in the payload; a readback then compares one returned value against
  // two declared ones and can never agree.
  for (const record of project.records ?? []) {
    for (const name of RESERVED_RECORD_FIELDS) {
      if (record.fields && Object.prototype.hasOwnProperty.call(record.fields, name)) {
        errors.push(`${record.file}: fields.${name} is written by the package backend `
          + '(it comes from the record identity and the application); remove it from the record');
      }
      // The writer emits code fields after the reserved ones, so the same name
      // there would put the element in the payload twice.
      if (record.code && Object.prototype.hasOwnProperty.call(record.code, name)) {
        errors.push(`${record.file}: code.${name} is written by the package backend `
          + '(it comes from the record identity and the application); remove it from the record');
      }
    }
    if (record.code && Object.prototype.hasOwnProperty.call(record.code, 'sys_id')) {
      errors.push(`${record.file}: code.sys_id is written by the package backend; remove it from the record`);
    }
  }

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
export function scopeVerificationFields(project) {
  const app = project.app;
  const sysId = packageAppSysId(app);
  return [
    { name: 'sys_id', value: String(sysId) },
    // Write instructions, not readable attributes: the instance stores the scope
    // as `scope` and does not echo a sys_update_name on sys_app, so comparing
    // these two on readback would report a disagreement on every successful
    // install. They stay in the document and out of the comparison.
    { name: 'sys_scope', value: String(sysId), verify: false },
    { name: 'sys_update_name', value: `sys_app_${sysId}`, verify: false },
    { name: 'active', value: 'true' },
    { name: 'js_level', value: 'es_latest' },
    { name: 'licensable', value: 'true' },
    { name: 'name', value: String(app.name ?? '') },
    { name: 'private', value: 'false' },
    { name: 'scope', value: String(app.scope) },
    { name: 'source', value: String(app.scope) },
    { name: 'trackable', value: 'true' },
    { name: 'version', value: String(app.version) },
  ];
}

/**
 * One record's fields, in document order: identity and scope reference first,
 * then the record's authored fields, then its code fields.
 *
 * Same contract as scopeVerificationFields: this is what the XML writes and
 * what a deploy compares. Code values keep their exact text, so a readback
 * comparison is byte-for-byte.
 *
 * @param {object} record — from readAppProject()
 * @param {object} app
 * @returns {Array<{name: string, value: string, code?: boolean}>}
 */
export function recordVerificationFields(record, app) {
  const fields = [
    { name: 'sys_id', value: String(record.sys_id) },
    { name: 'sys_scope', value: String(packageAppSysId(app)) },
    // Platform bookkeeping: an instance recomputes this on update (for
    // sys_dictionary it becomes <table>_<element>), so comparing it against the
    // value the package carried reports a disagreement on every redeploy of an
    // unchanged project. It stays in the payload and out of the comparison.
    { name: 'sys_update_name', value: `${record.table}_${record.sys_id}`, verify: false },
  ];
  for (const [name, value] of Object.entries(record.fields ?? {})) {
    if (name === 'sys_id' || RESERVED_RECORD_FIELDS.includes(name)) continue; // emitted once, from the identity
    fields.push({ name, value: String(value) });
  }
  for (const [name, entry] of Object.entries(record.code ?? {})) {
    fields.push({ name, value: String(entry.text), code: true });
  }
  return fields;
}

/** The `<sys_app>` document: the application record the package installs. */
export function buildScopeXml(project) {
  const app = project.app;
  const lines = [
    '<?xml version="1.0"?>',
    '<record_update table="sys_app">',
    '  <sys_app action="INSERT_OR_UPDATE" apply_defaults="true">',
  ];
  for (const field of scopeVerificationFields(project)) {
    // The one field that also carries the scope's name for a human reader.
    lines.push(field.name === 'sys_scope'
      ? `    <sys_scope display_value="${escapeXmlAttribute(app.scope)}">${escapeXmlText(field.value)}</sys_scope>`
      : `    <${field.name}>${escapeXmlText(field.value)}</${field.name}>`);
  }
  lines.push('  </sys_app>', '</record_update>', '');
  return lines.join('\n');
}

/**
 * One `<record_update>` document for a record.
 *
 * Element order is fixed by recordVerificationFields. A reserialization of the
 * same project is therefore byte-identical.
 */
export function buildRecordXml(record, app) {
  const table = record.table;
  const lines = [
    '<?xml version="1.0"?>',
    `<record_update table="${escapeXmlAttribute(table)}">`,
    `  <${table} action="INSERT_OR_UPDATE" apply_defaults="true">`,
  ];
  for (const field of recordVerificationFields(record, app)) {
    lines.push(field.name === 'sys_scope'
      ? `    <sys_scope display_value="${escapeXmlAttribute(app.scope)}">${escapeXmlText(field.value)}</sys_scope>`
      : `    <${field.name}>${escapeXmlText(field.value)}</${field.name}>`);
  }
  lines.push(`  </${table}>`, '</record_update>', '');
  return lines.join('\n');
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
  const lines = [
    `#build=${app.scope}`,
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
  const dependencies = new Map(records.map(record => [record.sys_id,
    dependenciesOf(record, position)]));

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
  for (const [name, value] of Object.entries(record.fields ?? {})) {
    if (name === 'sys_id') continue;
    const target = String(value);
    if (target === record.sys_id) continue; // a self reference needs nothing
    if (position.has(target) && !found.includes(target)) found.push(target);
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
 * @param {object} project — from readAppProject()
 * @param {{now?: Date}} [options]
 * @returns {{entries: Array<{name: string, bytes: Buffer}>, inventory: string,
 *   cycles: string[][], deletes: Array<object>}}
 */
export function buildAppPackage(project, { now = new Date() } = {}) {
  const errors = validatePackageTarget(project);
  if (errors.length) throw errInvalidProject(errors);

  // Fail on an unusable clock here rather than after the caller has started
  // writing, so "nothing was written" stays true for every rejection.
  const clock = now instanceof Date ? now : new Date(now);
  if (Number.isNaN(clock.getTime())) {
    throw errInvalidProject(['build: the injected clock is not a valid date']);
  }

  const app = project.app;
  const deletes = packagedDeletes(project);
  const { ordered, cycles } = orderRecordsByReferences(project.records);
  const files = [
    { name: scopeXmlPath(app), bytes: Buffer.from(buildScopeXml(project), 'utf8') },
    ...ordered.map(record => ({
      name: recordXmlPath(record),
      bytes: Buffer.from(buildRecordXml(record, app), 'utf8'),
    })),
    ...deletes.map(tombstone => ({
      name: recordXmlPath(tombstone),
      bytes: Buffer.from(buildDeleteXml(tombstone), 'utf8'),
    })),
  ];

  const inventory = buildInventory({ app, files });
  const entries = [
    // Every archive entry carries the leading slash, the inventory included.
    { name: `/${INVENTORY_PATH}`, bytes: Buffer.from(inventory, 'utf8') },
    ...files.map(file => ({ name: `/${file.name}`, bytes: file.bytes })),
  ];
  return { entries, inventory, cycles, deletes };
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
 * @param {{now?: Date}} [options]
 * @returns {{entries: Array<{name: string, bytes: Buffer}>, inventory: string, zip: Buffer}}
 */
export function buildPackageZip(project, { now = new Date() } = {}) {
  const built = buildAppPackage(project, { now });
  return { ...built, zip: writeZip(built.entries, { now }) };
}
