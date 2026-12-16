// Write one record through the platform's XML import (the UI's Import XML),
// for fields the Table API silently refuses.
//
// The Table API drops a supplied field instead of erroring when the field's
// write ACL denies the caller and when a choice field rejects the value
// (no sys_choice rows, or a value outside the list). catalog_ui_policy_action
// hits both: `ui_policy` carries deny create/write ACLs with admin_overrides
// off, and `catalog_variable` is a choice field with an empty choice list, so
// `records create` produces a half-built row with no error. The import
// servlet writes the record in system context and skips business rules, so
// both fields land. Same transport as `jsn records import`, no eval.
import crypto from 'node:crypto';
import { SaxesParser } from 'saxes';
import { errUsage } from './errors.js';
import { getStringField, JOURNAL_ELEMENTS } from './helpers.js';
import { readTableMetadata } from './query-metadata.js';
import { importUnloadXML, planUnloadImport, TABLE_NAME } from './record-xml.js';

const FIELD_NAME = /^[a-z][a-z0-9_]*$/i;
// The platform rewrites these on a save. Sending the old values would make the
// import look stale and make verifyUnloadImport compare against values the
// write itself changes.
const VOLATILE_FIELDS = new Set(['sys_updated_on', 'sys_updated_by', 'sys_mod_count']);
// Journal fields read back as rendered journal text, not a value that can be
// written back without creating another journal entry.
const OMITTED_FIELDS = new Set([...VOLATILE_FIELDS, ...JOURNAL_ELEMENTS]);

/** A fresh 32-hex sys_id, so an imported create keeps a verifiable identity. */
export function newRecordSysId() {
  return crypto.randomUUID().replace(/-/g, '');
}

function escapeXML(value) {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;')
    // A parser normalizes a literal CR to LF, so CRLF would not read back as
    // sent; a character reference survives that normalization. Ampersands are
    // escaped first, or this reference would be escaped too.
    .replaceAll('\r', '&#13;');
}

/**
 * One-record <unload> document.
 * Values must be scalars: a reference is its sys_id string, because the import
 * reads text nodes and cannot take a nested object.
 */
export function buildRecordXML({ table, sysId, data }) {
  if (!TABLE_NAME.test(table || '')) throw errUsage(`Invalid table name: ${table}`);
  if (!/^[a-f0-9]{32}$/i.test(sysId || '')) throw errUsage('A 32-character sys_id is required to write through the XML import.');
  const entries = [];
  for (const [field, value] of Object.entries(data || {})) {
    if (field === 'sys_id') continue;
    if (!FIELD_NAME.test(field)) throw errUsage(`Invalid field name for the XML import: ${field}`);
    // An array has no text-node form; reject it instead of dropping it while
    // the rest of the payload uploads.
    if (Array.isArray(value)) throw errUsage(`Field "${field}" must be a scalar (a reference as its sys_id) to write through the XML import; an array is not.`);
    if (value !== null && typeof value === 'object' && !('value' in value)) {
      throw errUsage(`Field "${field}" must be a scalar (a reference as its sys_id) to write through the XML import.`);
    }
    const scalar = value !== null && typeof value === 'object' ? value.value : value;
    if (scalar === null || scalar === undefined) continue;
    if (typeof scalar === 'object') throw errUsage(`Field "${field}" must be a scalar (a reference as its sys_id) to write through the XML import.`);
    entries.push(`<${field}>${escapeXML(scalar)}</${field}>`);
  }
  if (!entries.length) throw errUsage('No fields to write; the XML import needs at least one field besides sys_id.');
  return ['<?xml version="1.0" encoding="UTF-8"?>', '<unload>',
    `<${table} action="INSERT_OR_UPDATE">`, `<sys_id>${sysId}</sys_id>`, ...entries,
    `</${table}>`, '</unload>', ''].join('\n');
}

/**
 * Table metadata must be complete before a record snapshot can be checked
 * against it. An ACL-limited or partial dictionary read cannot prove the
 * snapshot holds every field, so refuse before any write.
 */
export async function assertCompleteTableMetadata(sdk, table) {
  if (!TABLE_NAME.test(table || '')) throw errUsage(`Invalid table name: ${table}`);
  const metadata = await readTableMetadata(sdk, table);
  if (metadata.state !== 'observed' || metadata.complete !== true) {
    throw errUsage(`Cannot read the complete column metadata for ${table} (${metadata.reason || metadata.state}); the record snapshot cannot be proved complete, so nothing was written.`);
  }
  return metadata;
}

function rawRecordValue(value) {
  if (value === null || value === undefined) return '';
  if (typeof value === 'object') {
    if (!Array.isArray(value) && Object.hasOwn(value, 'value')) return value.value ?? '';
  }
  return value;
}

/**
 * Read the current record as raw field values and prove the read covers every
 * column the table declares. The XML import captures the whole record, so a
 * partial snapshot would replace a complete update-set entry with a broken one.
 * Volatile update timestamps are omitted so the import sets them itself.
 */
export async function readCompleteRecord(sdk, { table, sysId, metadata }) {
  if (!/^[a-f0-9]{32}$/i.test(sysId || '')) throw errUsage('A 32-character sys_id is required to read the record.');
  const declaredByTable = metadata || await assertCompleteTableMetadata(sdk, table);
  let rows;
  try {
    rows = await sdk.listStrict(table, new URLSearchParams({
      sysparm_query: `sys_id=${sysId}`,
      sysparm_limit: '1',
      sysparm_display_value: 'false',
      sysparm_exclude_reference_link: 'true',
    }));
  } catch (error) {
    throw errUsage(`Could not read ${table} ${sysId} to build the complete record; nothing was written (${error.message || error}).`);
  }
  if (!Array.isArray(rows) || rows.length !== 1 || getStringField(rows[0], 'sys_id') !== sysId) {
    throw errUsage(`Could not read one complete ${table} record for ${sysId}; nothing was written.`);
  }
  const row = rows[0];
  const declared = new Set();
  for (const fields of Object.values(declaredByTable.fields || {})) for (const name of Object.keys(fields)) declared.add(name);
  const missing = [...declared].filter(name => !OMITTED_FIELDS.has(name) && !Object.hasOwn(row, name));
  if (missing.length) {
    const shown = missing.slice(0, 5).join(', ');
    const more = missing.length > 5 ? `, and ${missing.length - 5} more` : '';
    throw errUsage(`${table} ${sysId} is missing ${missing.length} field(s) its column metadata declares (${shown}${more}); the read may be ACL-limited, so the snapshot is not complete and nothing was written.`);
  }
  const snapshot = {};
  for (const [field, value] of Object.entries(row)) {
    if (field === 'sys_id' || OMITTED_FIELDS.has(field)) continue;
    if (!FIELD_NAME.test(field)) throw errUsage(`The ${table} record has a field name the XML import cannot carry: ${field}; nothing was written.`);
    const scalar = rawRecordValue(value);
    if (Array.isArray(scalar) || (scalar !== null && typeof scalar === 'object')) {
      throw errUsage(`Field "${field}" on ${table} is not a scalar (a reference as its sys_id), so the complete record cannot be sent through the XML import; nothing was written.`);
    }
    snapshot[field] = scalar;
  }
  return snapshot;
}

/**
 * Parse the document back and require it to say exactly what we meant to send.
 * The import reads text nodes, so an escaping slip or a dropped field would
 * land a wrong value with a 200 from the instance; this proves the document
 * before any byte is uploaded. Mirror of `inspectUnloadXML`, which only keeps
 * sys_* fields for its post-write re-read.
 */
export function verifyRecordXML(xml, { table, sysId, data }) {
  const parser = new SaxesParser();
  const records = [];
  let depth = 0, record = null, field = '';
  parser.on('doctype', () => { throw errUsage('DOCTYPE is not allowed in unload XML'); });
  parser.on('opentag', tag => {
    depth++;
    if (depth === 1 && tag.name !== 'unload') throw errUsage('Expected unload XML with an <unload> root');
    if (depth === 2) record = { table: tag.name, action: tag.attributes.action || '', fields: {} };
    // An empty element emits no text event, so seed the value here; otherwise
    // clearing a field to "" would read back as a missing field.
    if (depth === 3 && record) { field = tag.name; record.fields[field] = ''; }
  });
  const text = value => { if (depth === 3 && record && field) record.fields[field] = (record.fields[field] ?? '') + value; };
  parser.on('text', text);
  parser.on('cdata', text);
  parser.on('closetag', () => { if (depth === 2 && record) { records.push(record); record = null; } depth--; });
  try { parser.write(xml).close(); } catch (error) { throw errUsage(`Generated unload XML does not parse: ${error.message}`); }

  if (records.length !== 1) throw errUsage(`Generated unload XML holds ${records.length} records; exactly one was written.`);
  const [landed] = records;
  if (landed.table !== table) throw errUsage(`Generated unload XML names ${landed.table}, not ${table}.`);
  if (landed.action !== 'INSERT_OR_UPDATE') throw errUsage(`Generated unload XML uses action "${landed.action}".`);
  if (landed.fields.sys_id !== sysId) throw errUsage(`Generated unload XML carries sys_id "${landed.fields.sys_id}", not ${sysId}.`);

  const intended = new Map();
  for (const [name, value] of Object.entries(data || {})) {
    if (name === 'sys_id' || value === null || value === undefined) continue;
    const scalar = value !== null && typeof value === 'object' ? value.value : value;
    if (scalar === null || scalar === undefined || typeof scalar === 'object') continue;
    intended.set(name, String(scalar));
  }
  for (const [name, value] of intended) {
    const landedValue = landed.fields[name];
    if (landedValue === undefined) throw errUsage(`Generated unload XML dropped field "${name}".`);
    // Field name only: the values may be secrets or customer data, and this
    // message reaches stderr.
    if (landedValue !== value) throw errUsage(`Generated unload XML does not carry field "${name}" faithfully.`);
  }
  const extra = Object.keys(landed.fields).filter(name => name !== 'sys_id' && !intended.has(name));
  if (extra.length) throw errUsage(`Generated unload XML added field(s) that were not sent: ${extra.join(', ')}.`);
  return landed;
}

/**
 * Build, prove, send, and require that the import reports every record present
 * with every supplied value.
 *
 * Three separate failures, none of which may be reported as success:
 * - the document does not parse back as sent (before any request),
 * - the post-import re-read cannot find the record (`problems`),
 * - the upload itself errored (`upload_error`) and the supplied values are not
 *   confirmed on the record. A lost response after a committed load lands here,
 *   so the value check is what separates "uploaded, reply lost" from "failed".
 *
 * `verify` returns the caller's own write-back mismatches; without it an
 * upload error is never reconciled.
 */
export async function writeRecordViaImport(sdk, { table, sysId, data, verify }) {
  const xml = buildRecordXML({ table, sysId, data });
  verifyRecordXML(xml, { table, sysId, data });
  const records = planUnloadImport(xml);
  const result = await importUnloadXML(sdk, xml, records);
  const problems = result.problems || [];
  if (problems.length) {
    const detail = problems.map(problem => `${problem.table} ${problem.sys_id || ''}: ${problem.status}`).join('; ');
    throw errUsage(`The XML import did not confirm the write (${detail}). The instance answers success even when it loads nothing; check the admin role and a UI session.`);
  }
  const mismatches = verify ? await verify() : [];
  if (result.upload_error && (!verify || mismatches.length)) {
    const fields = mismatches.length ? ` Unconfirmed field(s): ${mismatches.map(m => m.field).join(', ')}.` : '';
    throw errUsage(`The XML upload failed (${result.upload_error}) and the re-read does not confirm the supplied values.${fields}`);
  }
  return { xml, result, mismatches };
}
