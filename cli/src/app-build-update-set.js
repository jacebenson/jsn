// Serialize a validated app project into one update-set export envelope.
//
// The output is the "retrieved update set" XML that `jsn updatesets import`
// already understands: one `<unload>` root, exactly one
// `sys_remote_update_set` row in state `loaded`, and one `sys_update_xml`
// member per project record. `inspectUpdateSetXML` (update-set-xml.js) is the
// contract — this writer runs it over its own output before returning, so a
// project that validates always produces an envelope the importer accepts.
//
// Cell text (fields and lifted scripts) is escaped text character data, not
// CDATA: the payload is parsed as XML by the platform, and XML end-of-line
// normalization would turn a literal CR into LF before any consumer saw it.
// Escaping keeps CR as `&#13;`, which is exempt from that normalization.
//
// Tombstones (#763) become one DELETE member each, after every live record.
// Emitting them, rather than refusing them as the package backend's concern, is
// the honest choice here: `inspectUpdateSetXML` already accepts DELETE at both
// the envelope and the payload level, and `record-xml.js` already verifies a
// DELETE by the row being absent — so the importer path that would carry this
// artifact is the one that understands it. Refusing would make a removal
// unshippable for update-set projects while package projects could ship one,
// for no reason the format justifies.
//
// Query-scoped cleanups (#1098) are written the way the platform writes them:
// a `delete_multiple` element, with its `query` attribute, inside the payload
// of the record it is anchored to. The platform applies a payload in document
// order, so the instruction is written before the anchor record and its nested
// children: if it ran after a nested insert it would delete the rows the same
// payload just wrote. The anchor's member is also ordered before every other
// member that ships a row the cleanup's query matches; a member that merely
// carries the same table under another parent is not a dependency.
//
// The app's own row ships only as a project record (`app convert` keeps the
// one the SDK build writes). A committed sys_app update replaces the whole row:
// on dev485581 a row carrying only name, scope and version left the app
// inactive and blanked js_level, source and its license fields. So the build
// never writes one from app.js; it reports the version the record ships.
//
// Nothing here contacts an instance; the artifact is a local file.

import { createHash } from 'node:crypto';
import { inspectUpdateSetXML } from './update-set-xml.js';
import { AppError } from './errors.js';
import { childPlacement, nestedChoiceLists, projectInstallRecords, projectRecords } from './app-install-unit.js';
import { cleanupAnchorTerms } from './app-cleanup.js';
import { referencedName } from './app-named-reference.js';

// Element order is part of the output format: a document serializes the same
// way every time, and a parsed-then-reserialized document is byte-identical.
export const SET_FIELD_ORDER = Object.freeze([
  'name', 'application', 'application_name', 'application_scope', 'state',
  'remote_sys_id', 'release_date', 'sys_id',
]);
export const MEMBER_FIELD_ORDER = Object.freeze([
  'sys_id', 'name', 'category', 'action', 'application', 'remote_update_set',
  'target_name', 'type', 'payload',
]);

const HEX = /^[a-f0-9]{32}$/;

/** ServiceNow export timestamp: `YYYY-MM-DD HH:MM:SS` in UTC. */
export function updateSetTimestamp(date = new Date()) {
  const value = date instanceof Date ? date : new Date(date);
  const pad = part => String(part).padStart(2, '0');
  return `${value.getUTCFullYear()}-${pad(value.getUTCMonth() + 1)}-${pad(value.getUTCDate())} `
    + `${pad(value.getUTCHours())}:${pad(value.getUTCMinutes())}:${pad(value.getUTCSeconds())}`;
}

/**
 * A deterministic 32-hex sys_id for a value that has no instance identity.
 *
 * Imported rows need their own sys_id; deriving it from the project identity
 * keeps repeated builds of the same project byte-identical and keeps two
 * projects from colliding.
 */
export function derivedSysId(...parts) {
  return createHash('sha1').update(parts.join('\u0000'), 'utf8').digest('hex').slice(0, 32);
}

/**
 * Escape text for XML character data. Carriage returns survive as `&#13;`.
 *
 * XML end-of-line normalization rewrites a literal CR (or CRLF) to LF on input,
 * wherever it appears — including inside CDATA. Only a character reference is
 * exempt, so anything that must be byte-exact has to travel this way.
 */
export function escapeXmlText(value) {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('\r', '&#13;');
}

/** Escape a value used inside double quotes. */
export function escapeXmlAttribute(value) {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('"', '&quot;')
    .replaceAll('\t', '&#9;')
    .replaceAll('\n', '&#10;')
    .replaceAll('\r', '&#13;');
}

/**
 * The inert `<record_update>` document for one record, as a plain string.
 *
 * Cell text — including lifted script bodies — is emitted as escaped text
 * character data, never CDATA: the payload is itself XML that the platform
 * parses, and XML normalizes a literal CR inside CDATA to LF before any
 * consumer sees it. Escaped data has no such hazard (`]]>` becomes `]]&gt;`,
 * so the CDATA terminator needs no special case), and a CR stays a `&#13;`
 * character reference all the way through.
 *
 * `payload` is escaped once more when it is placed in the envelope: the
 * inspector reads it as text, never as nested envelope elements.
 */
export function buildRecordPayload(record, cleanups = [], viewNames = null) {
  // Instructions first: a record's own payload may nest children of the table
  // the cleanup clears, and the platform applies the document in order.
  const body = cleanups.map(buildCleanupElement).join('') + recordPayloadElements(record);
  const list = listWrapper(record, viewNames);
  if (list) return `<record_update><${list}>${body}</sys_ui_list></record_update>`;
  return `<record_update table="${escapeXmlAttribute(record.table)}">${body}</record_update>`;
}

/** Coalesced view names by sys_ui_view sys_id from the project's own records. */
export function listViewNames(records) {
  const names = new Map();
  for (const record of records ?? []) {
    if (record?.table !== 'sys_ui_view') continue;
    const id = String(record.sys_id ?? '').trim().toLowerCase();
    const name = String(record.fields?.name ?? '');
    if (id && name) names.set(id, name);
  }
  return names;
}

/**
 * The element the platform wraps a list layout in, or null for any other record.
 *
 * A list is loaded by the table named on this element, not by its row: without
 * it a commit writes the columns, drops the list they belong to and still
 * reports success. As the SDK's list plugin writes it, `view` carries the
 * view's coalesced name (its sys_ui_view record name) for a named view and is
 * blank only for the Default view (or NULL); the inner <view> field still
 * carries the view sys_id.
 */
export function listWrapper(record, viewNames = null) {
  if (record.table !== 'sys_ui_list') return null;
  const attribute = name => `${name}="${escapeXmlAttribute(record.fields?.[name] ?? '')}"`;
  const view = String(record.fields?.view ?? '');
  let wrapperView = '';
  if (!['', 'Default view', 'default_view', 'NULL'].includes(view)) {
    const resolved = viewNames?.get(view.toLowerCase());
    if (resolved !== undefined) {
      wrapperView = resolved;
    } else if (!/^[0-9a-f]{32}$/i.test(view)) {
      wrapperView = view;
    } else if (String(record.fields?.view_name ?? '') !== '') {
      wrapperView = String(record.fields.view_name);
    } else {
      throw new AppError('invalid_project',
        `List layout for table "${record.fields?.name ?? ''}" references sys_ui_view ${view}, `
        + 'but the project carries no sys_ui_view record for it, so its coalesced view name cannot be written.',
        'Add the sys_ui_view record with its name to records/sys_ui_view/, or set fields.view to the view name.');
    }
  }
  return `sys_ui_list table="${escapeXmlAttribute(record.fields?.name ?? '')}" ${attribute('parent')} `
    + `${attribute('relationship')} sys_domain="${escapeXmlAttribute(record.fields?.sys_domain || 'global')}" `
    + `view="${escapeXmlAttribute(wrapperView)}"`;
}

/** One field element; a reference the platform resolves by name also carries that name. */
export function fieldElement(table, name, value) {
  const target = referencedName(table, name, value);
  return `<${name}${target ? ` name="${escapeXmlAttribute(target)}"` : ''}>${escapeXmlText(value)}</${name}>`;
}

/**
 * The record element and its fields. Nested children are additional record
 * elements in the same document (issue #764): the payload is the install unit,
 * so a nested child must not also become its own update member. Standalone
 * children never reach this function; the builder emits them separately.
 *
 * `apply_defaults` asks the platform to give a column the record leaves out its
 * own default, as the package build and `now-sdk build` do. A payload the
 * platform captures carries every column and has no need of it; without it a
 * commit leaves those columns blank and those switches off.
 */
function recordPayloadElements(record) {
  const table = record.table;
  const openAttrs = ['action="INSERT_OR_UPDATE"', 'apply_defaults="true"'];
  if (table === 'sys_dictionary' && record.fields?.name) {
    openAttrs.push(`element="${escapeXmlAttribute(record.fields.element ?? '')}"`);
    openAttrs.push(`table="${escapeXmlAttribute(record.fields.name)}"`);
  }
  const parts = [
    `<${table} ${openAttrs.join(' ')}>`,
    `<sys_id>${escapeXmlText(record.sys_id)}</sys_id>`,
  ];
  for (const [name, value] of Object.entries(record.fields)) {
    if (name === 'sys_id') continue; // emitted once, from the record identity
    parts.push(fieldElement(table, name, value));
  }
  // A commit drops a list that does not say which domain it is in.
  if (table === 'sys_ui_list' && !record.fields.sys_domain) parts.push('<sys_domain>global</sys_domain>');
  for (const [name, entry] of Object.entries(record.code ?? {})) {
    parts.push(`<${name}>${escapeXmlText(entry.text)}</${name}>`);
  }
  parts.push(`</${table}>`);
  for (const child of record.children ?? []) {
    if (child.table === 'sys_choice') continue;
    if (childPlacement(record.table, child.table) === 'nested') {
      parts.push(recordPayloadElements(child));
    }
  }
  for (const { table: owner, field, rows } of nestedChoiceLists(record)) {
    parts.push(`<sys_choice field="${escapeXmlAttribute(field)}" table="${escapeXmlAttribute(owner)}">${rows.map(recordPayloadElements).join('')}</sys_choice>`);
  }
  return parts.join('');
}

/**
 * The inert `<record_update>` document that deletes one tombstoned row
 * (issue #763).
 *
 * A DELETE carries the identity and nothing else: the row is being removed, so
 * restating fields would describe state that is about to stop existing. The
 * action is written on both the member and the payload row because
 * `inspectUpdateSetXML` requires them to agree — the envelope cannot claim a
 * delete while the payload says INSERT_OR_UPDATE, or the importer would apply
 * whichever half it read last.
 */
export function buildDeletePayload(tombstone, cleanups = []) {
  const table = tombstone.table;
  const parts = [
    `<record_update table="${escapeXmlAttribute(table)}">`,
    ...cleanups.map(buildCleanupElement),
    `<${table} action="DELETE">`,
    `<sys_id>${escapeXmlText(tombstone.sys_id)}</sys_id>`,
    `</${table}>`,
    '</record_update>',
  ];
  return parts.join('');
}

/**
 * One scoped child cleanup as the platform's own instruction element.
 *
 * `<table action="delete_multiple" query="…"/>` is what `now-sdk build` writes
 * and what a retrieved update set carries; the platform deletes every row the
 * query matches. The query is already validated by app-cleanup.js as plain,
 * scoped equality that at most names rows to keep, so nothing widens it here.
 */
export function buildCleanupElement(cleanup) {
  return `<${cleanup.table} action="delete_multiple" `
    + `query="${escapeXmlAttribute(cleanup.query)}"/>`;
}

function contentTerms(record) {
  return [
    record.table,
    record.sys_id,
    // A reference written by name is a different payload from the same text written as a value.
    Object.entries(record.fields ?? {}).map(([name, value]) => [name, String(value), ...(referencedName(record.table, name, value) ? ['name'] : [])]),
    Object.entries(record.code ?? {}).map(([name, entry]) => [name, entry.text]),
    // A child is content too: grouping changes the payload, so a project that
    // only edits a child must not reuse the set id of the previous build
    // (`already_loaded` would keep the stale payload). Descendants are part of
    // a child for the same reason: a Flow action's step holds its own values.
    ...(record.children?.length ? [record.children.map(contentTerms)] : []),
  ];
}

/**
 * A stable fingerprint of everything the set carries.
 *
 * The instance keeps an update set by its sys_id, and `importUpdateSet`
 * answers `already_loaded` for one it already holds. An identity derived only
 * from the app name and scope therefore made a rebuilt set with a changed
 * script unimportable: the target kept the first payload. The fingerprint
 * keeps an identical retry idempotent while a changed build is a new set.
 *
 * Tombstones are part of the fingerprint for the same reason a changed field
 * is: adding a delete to a project otherwise rebuilt the same set id, and the
 * target answered "already loaded" with the pre-delete payload.
 *
 * So is the way a record is written: a set built before `apply_defaults` and
 * the list wrapper is repaired by building the same project again, which the
 * target must not mistake for the set it holds.
 */
const PAYLOAD_SHAPE = 'apply_defaults';
export function contentFingerprint(records, tombstones = [], cleanups = []) {
  const canonical = records.map(contentTerms);
  const deletes = tombstones.map(tombstone => [tombstone.table, tombstone.sys_id, 'DELETE']);
  // A changed cleanup is a changed payload: reusing a set id the target already
  // holds would keep the old instruction (`already_loaded`).
  const cleanupTerms = cleanups.map(cleanup => [
    cleanup.table, cleanup.query, cleanup.anchor_table, cleanup.anchor_sys_id, 'delete_multiple',
  ]);
  return createHash('sha256')
    .update(JSON.stringify([PAYLOAD_SHAPE, ...canonical, ...deletes, ...cleanupTerms]))
    .digest('hex').slice(0, 16);
}

/** One record identity as a map key: `<table>\u0000<sys_id>`. */
function recordIdentity(record) {
  return `${record.table}\u0000${record.sys_id}`;
}

/**
 * Every record an install unit carries, mapped to the top-level member that
 * emits it.
 *
 * A cleanup may be anchored to a nested record (a Flow action's step), which is
 * not a member of its own: the instruction has to ride in the member that
 * installs it. `found` is every record the project emits, so an anchor that is
 * not installed at all is still refused.
 */
function indexInstallUnits(records) {
  const owner = new Map();
  const found = new Map();
  const visit = (record, rootKey) => {
    const key = recordIdentity(record);
    const root = rootKey ?? key;
    found.set(key, record);
    owner.set(key, root);
    for (const child of record.children ?? []) visit(child, root);
  };
  for (const record of records) visit(record, null);
  return { owner, found };
}

/**
 * True when this member's payload inserts a row of `table` that every
 * relationship term matches — a row this cleanup's query would delete.
 *
 * A row of the same table under another parent carries a different value in
 * that field (it references its own parent), so it is not part of this
 * cleanup's scope and needs no ordering edge.
 */
function insertsClearedRow(record, table, terms) {
  if (record.table === table
    && terms.every(term => String(record.fields?.[term.field] ?? '') === term.value)) return true;
  return (record.children ?? []).some(child => insertsClearedRow(child, table, terms));
}

/**
 * Order live install units so every cleanup instruction precedes every row the
 * cleanup would delete.
 *
 * The platform applies members in document order, and a cleanup deletes by
 * query: if a row the query matches were inserted first, the cleanup would
 * remove it. Within the anchor's own payload the writer puts the instruction
 * first (`buildRecordPayload`), so a member that both anchors a cleanup and
 * nests rows of the cleared table needs no edge to itself. An anchor nested
 * inside a member is owned by that member.
 *
 * A dependency is not "this member ships the cleared table" — two grouped
 * actions that each own a step cleanup would then wait on each other for no
 * reason. It is "this member ships a row the query actually matches", decided
 * by the anchor's declared reference fields and its own values: the scopes of
 * two anchors are disjoint, so a row under one never matches the other's
 * query.
 *
 * A deleted record can anchor a cleanup too. Its DELETE member is written after
 * every live record, so it takes no place in this order; the project reader
 * refuses a project that still ships a row such a cleanup would clear.
 *
 * The order is a stable topological sort — records without a constraint keep
 * their project order — and a constraint cycle is a writer defect, never
 * guessed around.
 *
 * @returns {{records: object[], cleanupsByOwner: Map<string, object[]>}}
 */
function orderForCleanups(records, cleanups, grouping = null, tombstones = []) {
  const { owner, found } = indexInstallUnits(records);
  const deleted = new Map(tombstones.map(tombstone => [recordIdentity(tombstone), tombstone]));
  const predecessors = new Map(records.map(record => [recordIdentity(record), new Set()]));
  const cleanupsByOwner = new Map();
  for (const cleanup of cleanups) {
    const anchorKey = `${cleanup.anchor_table}\u0000${cleanup.anchor_sys_id}`;
    const anchor = found.get(anchorKey) ?? deleted.get(anchorKey);
    if (!anchor) {
      throw new AppError('writer_error',
        `cleanup for ${cleanup.table} names anchor ${cleanup.anchor_table}/${cleanup.anchor_sys_id}, `
        + 'which is not a record the project ships or deletes',
        'This is a jsn defect, not a project problem. Nothing was written.');
    }
    if (cleanup.anchor_table === cleanup.table) {
      throw new AppError('writer_error',
        `cleanup for ${cleanup.table} is anchored to the same table, so it would clear its own record`,
        'This is a jsn defect; the project reader refuses this shape. Nothing was written.');
    }
    // Which rows this query clears, in the anchor's own terms. Unknown here
    // means the reader's declared-relationship check was bypassed, so refuse
    // rather than guess an order that could delete a row this build ships.
    const terms = cleanupAnchorTerms(anchor, cleanup.table, cleanup.query, grouping);
    if (!terms) {
      throw new AppError('writer_error',
        `cleanup for ${cleanup.table} names anchor ${cleanup.anchor_table}/${cleanup.anchor_sys_id}, `
        + 'but the pair declares no reference field to scope the query',
        'This is a jsn defect, not a project problem. Nothing was written.');
    }
    const ownerKey = owner.get(anchorKey) ?? anchorKey;
    const owned = cleanupsByOwner.get(ownerKey) ?? [];
    owned.push(cleanup);
    cleanupsByOwner.set(ownerKey, owned);
    if (!found.has(anchorKey)) continue;
    for (const record of records) {
      const targetKey = recordIdentity(record);
      // The instruction runs before this payload's own inserts.
      if (targetKey === ownerKey) continue;
      if (!insertsClearedRow(record, cleanup.table, terms)) continue;
      predecessors.get(targetKey).add(ownerKey);
    }
  }
  const remaining = new Set(records.map(recordIdentity));
  const ordered = [];
  while (remaining.size) {
    let picked = null;
    for (const record of records) {
      const key = recordIdentity(record);
      if (!remaining.has(key)
        || ![...predecessors.get(key)].every(parent => !remaining.has(parent))) continue;
      picked = record;
      break;
    }
    if (!picked) {
      throw new AppError('writer_error',
        'cleanup anchors form a cycle, so no safe member order exists',
        'This is a jsn defect, not a project problem. Nothing was written.');
    }
    remaining.delete(recordIdentity(picked));
    ordered.push(picked);
  }
  return { records: ordered, cleanupsByOwner };
}

function uniqueSysId(seed, used) {
  let attempt = 0;
  for (;;) {
    const candidate = attempt === 0 ? derivedSysId(seed) : derivedSysId(seed, String(attempt));
    if (HEX.test(candidate) && !used.has(candidate)) return candidate;
    attempt += 1;
  }
}

/**
 * The `<application>` reference for the set and for every member.
 *
 * Issue #399 makes Global an explicit project target: a scoped app must name
 * its application sys_id, so there is no implicit fallback here. Validation
 * rejects a scoped project without one; reaching this throw means a caller
 * bypassed validation, not a project problem.
 */
function applicationReference(app) {
  if (app.sys_id) return app.sys_id;
  if (app.scope === 'global') return 'global';
  throw new AppError('writer_error',
    `app.scope "${app.scope}" has no app.sys_id`,
    'A scoped app must name its application sys_id; Global is never an implicit fallback. '
    + 'This is a jsn defect, not a project problem. Nothing was written.');
}

/** The app's own row is the package; a choice is not an application file, and its choice set names the app. */
const UNOWNED_TABLES = Object.freeze(['sys_app', 'sys_choice']);

/**
 * The record, and every nested child, naming the application that owns it.
 *
 * A commit writes the row whole, so a payload with no sys_package empties the
 * package of a record the app already had and puts a new one in Global. A value
 * in the record file wins.
 */
function withOwningApp(record, application) {
  const children = record.children?.map(child => withOwningApp(child, application));
  const owner = UNOWNED_TABLES.includes(record.table) ? {}
    : { sys_package: record.fields?.sys_package || application, sys_scope: record.fields?.sys_scope || application };
  return { ...record, fields: { ...record.fields, ...owner }, ...(children ? { children } : {}) };
}

/**
 * The app version this set ships, from the project's own sys_app record.
 *
 * `reason` says why none ships; it is null for a Global project, which has no
 * app row and nothing to explain. `file` names the record that carries it.
 */
export function shippedAppVersion(project) {
  const app = project.app;
  if (app.scope === 'global') return { version: null, file: null, reason: null };
  const row = project.records.find(record => record.table === 'sys_app' && record.sys_id === app.sys_id);
  if (!row) return { version: null, file: null, reason: 'the project has no sys_app record for the app' };
  // The reader refuses an app row without a version.
  return { version: String(row.fields.version).trim(), file: row.file, reason: null };
}

/**
 * Build the envelope document model (no XML text yet).
 *
 * @param {object} project — from readAppProject()
 * @param {{now?: Date}} [options]
 * @returns {{unload_date: string, set: object, members: Array<{fields: object}>}}
 */
export function buildUpdateSetDocument(project, { now = new Date() } = {}) {
  const timestamp = updateSetTimestamp(now);
  const name = project.app.name;
  const application = applicationReference(project.app);
  const tombstones = Array.isArray(project.tombstones) ? project.tombstones : [];
  const cleanups = Array.isArray(project.cleanups) ? project.cleanups : [];
  // Content-scoped identity: a changed build gets a new set, an identical one
  // keeps its id and stays idempotent on re-import. Tombstones are part of it:
  // a project that gained a delete must not reuse a set id the target already
  // holds, or the import answers "already loaded" and the delete never lands.
  // The owning app is part of it for the same reason: a set built before jsn
  // named it holds the same project under the id the target already loaded.
  // A Global record's package can be the plugin that shipped it, so it is left.
  const installRecords = project.app.scope === 'global' ? projectInstallRecords(project)
    : projectInstallRecords(project).map(record => withOwningApp(record, application));
  const fingerprint = contentFingerprint(installRecords, tombstones, cleanups);
  const setSysId = derivedSysId('jsn-app-set', project.app.scope, name, 'retrieved', fingerprint);
  const remoteSysId = derivedSysId('jsn-app-set', project.app.scope, name, 'source', fingerprint);
  const used = new Set([setSysId]);

  const updateMemberName = (row) => {
    if (row.table === 'sys_dictionary' && row.fields?.name) {
      return `sys_dictionary_${row.fields.name}_${row.fields.element || 'null'}`;
    }
    if (row.table === 'sys_documentation' && row.fields?.name) {
      return `sys_documentation_${row.fields.name}_${row.fields.element || ''}_${row.fields.language || 'en'}`;
    }
    return `${row.table}_${row.sys_id}`;
  };

  const updateMemberType = (table) => {
    if (table === 'sys_db_object') return 'Table';
    if (table === 'sys_dictionary') return 'Dictionary';
    return '';
  };

  const memberOf = (row, action, payload) => {
    // Member ids carry the export identity too: a renamed app changes the set
    // ids, and members seeded only by record identity would already exist.
    const memberId = uniqueSysId(`jsn-app-member:${fingerprint}:${row.table}:${row.sys_id}`, used);
    used.add(memberId);
    const updateName = updateMemberName(row);
    const updateType = updateMemberType(row.table);
    return {
      fields: {
        sys_id: memberId,
        name: updateName,
        category: 'customer',
        action,
        application,
        remote_update_set: setSysId,
        target_name: updateName,
        ...(updateType ? { type: updateType } : {}),
        payload,
      },
    };
  };

  const choiceSetMembers = [];
  for (const record of installRecords) {
    if (record.table !== 'sys_dictionary') continue;
    const choices = (record.children ?? []).filter(c => c.table === 'sys_choice');
    if (!choices.length) continue;
    const tableName = record.fields?.name || '';
    const element = record.fields?.element || '';
    if (!tableName || !element) continue;
    const updateName = `sys_choice_${tableName}_${element}`;
    const choiceSetId = uniqueSysId(`choice-set:${updateName}`, used);
    used.add(choiceSetId);
    const memberId = uniqueSysId(`jsn-app-member:${fingerprint}:sys_choice:${updateName}`, used);
    used.add(memberId);
    const setXml = `<sys_choice_set action="INSERT_OR_UPDATE">`
      + `<element>${escapeXmlText(element)}</element>`
      + `<name>${escapeXmlText(tableName)}</name>`
      + `<sys_class_name>sys_choice_set</sys_class_name>`
      + `<sys_id>${choiceSetId}</sys_id>`
      + `<sys_name>${escapeXmlText(element)}</sys_name>`
      + `<sys_package>${escapeXmlText(application)}</sys_package>`
      + `<sys_scope>${escapeXmlText(application)}</sys_scope>`
      + `<sys_update_name>${escapeXmlText(updateName)}</sys_update_name>`
      + `</sys_choice_set>`;
    const choiceRowsXml = choices.map(c => recordPayloadElements(c)).join('');
    const payload = `<?xml version="1.0" encoding="UTF-8"?>`
      + `<record_update>`
      + `<sys_choice action="INSERT_OR_UPDATE" field="${escapeXmlText(element)}" table="${escapeXmlText(tableName)}" version="3">`
      + `${setXml}${choiceRowsXml}`
      + `</sys_choice></record_update>`;
    choiceSetMembers.push({
      fields: {
        sys_id: memberId,
        name: updateName,
        category: 'customer',
        action: 'INSERT_OR_UPDATE',
        application,
        remote_update_set: setSysId,
        target_name: updateName,
        type: 'Choice list',
        payload,
      },
    });
  }

  // A cleanup rides in the payload of the install unit that carries its anchor,
  // and that unit is ordered before every other member holding a row the
  // cleanup's query matches. Instructions are emitted before the unit's own
  // records so a nested child insert cannot be deleted by a cleanup in the same
  // payload.
  const { records: orderedRecords, cleanupsByOwner } = orderForCleanups(installRecords, cleanups, project.grouping, tombstones);
  const viewNames = listViewNames(projectRecords(project));
  const members = [
    ...orderedRecords.map(record => memberOf(record, 'INSERT_OR_UPDATE',
      buildRecordPayload(record, cleanupsByOwner.get(recordIdentity(record)) ?? [], viewNames))),
    ...choiceSetMembers,
    ...tombstones.map(tombstone => memberOf(tombstone, 'DELETE',
      buildDeletePayload(tombstone, cleanupsByOwner.get(recordIdentity(tombstone)) ?? []))),
  ];

  return {
    unload_date: timestamp,
    set: {
      name,
      application,
      application_name: name,
      application_scope: project.app.scope,
      state: 'loaded',
      remote_sys_id: remoteSysId,
      release_date: timestamp,
      sys_id: setSysId,
    },
    members,
  };
}

/** Serialize an envelope document model to XML text. */
export function serializeUpdateSetDocument(document) {
  const lines = ['<?xml version="1.0" encoding="UTF-8"?>',
    `<unload unload_date="${escapeXmlAttribute(document.unload_date)}">`,
    '  <sys_remote_update_set action="INSERT_OR_UPDATE">'];
  for (const key of SET_FIELD_ORDER) {
    const value = document.set?.[key];
    if (value === undefined || value === null || value === '') continue;
    lines.push(`    <${key}>${escapeXmlText(value)}</${key}>`);
  }
  lines.push('  </sys_remote_update_set>');
  for (const member of document.members) {
    lines.push('  <sys_update_xml action="INSERT_OR_UPDATE">');
    for (const key of MEMBER_FIELD_ORDER) {
      const value = member.fields?.[key];
      if (value === undefined || value === null || value === '') continue;
      lines.push(`    <${key}>${escapeXmlText(value)}</${key}>`);
    }
    lines.push('  </sys_update_xml>');
  }
  lines.push('</unload>', '');
  return lines.join('\n');
}

/**
 * Build and self-check one update-set export envelope for a project.
 *
 * @param {object} project — from readAppProject()
 * @param {{now?: Date}} [options]
 * @returns {{xml: string, document: object, inspection: object}}
 */
export function buildAppUpdateSet(project, { now = new Date() } = {}) {
  const document = buildUpdateSetDocument(project, { now });
  const xml = serializeUpdateSetDocument(document);
  try {
    return { xml, document, inspection: inspectUpdateSetXML(xml) };
  } catch (error) {
    // A validated project can only reach this through a writer defect: the
    // importer contract rejected output this module produced.
    throw new AppError('writer_error',
      `Generated update set XML failed the importer contract: ${error.message}`,
      'This is a jsn defect, not a project problem. Nothing was written.',
      0, error);
  }
}