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
// both fields land. The record write is the same transport as `jsn records
// import`, no eval; update-tracked records are recaptured separately through
// the platform's update manager (record-capture.js).
import crypto from 'node:crypto';
import { SaxesParser } from 'saxes';
import { errUsage } from './errors.js';
import { rawFieldValue as raw } from './query-parse.js';
import { importUnloadXML, planUnloadImport, TABLE_NAME } from './record-xml.js';

const FIELD_NAME = /^[a-z][a-z0-9_]*$/i;

// The import names the update row of a column or a label from attributes on the row element (attribute: field), as the
// platform's own update XML has them, never from the fields inside it. Without them it files the change under
// sys_dictionary_null_null or sys_documentation_null__null, and a column row that also lacks its name leaves a
// sys_db_object record with no name, which then stops its app being deleted (dev516729).
const ROW_ATTRIBUTES = new Map([
  ['sys_dictionary', { element: 'element', table: 'name' }],
  ['sys_documentation', { element: 'element', language: 'language', table: 'name' }],
]);

/** The attributes this record's row element needs: a supplied value first, then the record as it stands. */
function rowAttributes({ table, data, record }) {
  const attributes = {}, missing = [];
  const value = field => String(raw(data?.[field] ?? record?.[field]) ?? '');
  // A table's own label and dictionary row have no element, and that row's type is collection.
  const optional = table === 'sys_documentation' || value('internal_type') === 'collection' ? 'element' : '';
  for (const [attribute, field] of Object.entries(ROW_ATTRIBUTES.get(table) || {})) {
    attributes[attribute] = value(field);
    if (!attributes[attribute] && field !== optional) missing.push(field);
  }
  if (missing.length) throw errUsage(`A ${table} record needs ${missing.join(' and ')}: the XML import files the change under the names the record gives. Nothing was written.`);
  return attributes;
}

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
export function buildRecordXML({ table, sysId, data, attributes = {} }) {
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
    `<${table} action="INSERT_OR_UPDATE"${Object.entries(attributes).map(([name, value]) => ` ${name}="${escapeXML(value)}"`).join('')}>`, `<sys_id>${sysId}</sys_id>`, ...entries,
    `</${table}>`, '</unload>', ''].join('\n');
}

/**
 * Parse the document back and require it to say exactly what we meant to send.
 * The import reads text nodes, so an escaping slip or a dropped field would
 * land a wrong value with a 200 from the instance; this proves the document
 * before any byte is uploaded. Mirror of `inspectUnloadXML`, which only keeps
 * sys_* fields for its post-write re-read.
 */
export function verifyRecordXML(xml, { table, sysId, data, attributes = {} }) {
  const parser = new SaxesParser();
  const records = [];
  let depth = 0, record = null, field = '';
  parser.on('doctype', () => { throw errUsage('DOCTYPE is not allowed in unload XML'); });
  parser.on('opentag', tag => {
    depth++;
    if (depth === 1 && tag.name !== 'unload') throw errUsage('Expected unload XML with an <unload> root');
    if (depth === 2) record = { table: tag.name, action: tag.attributes.action || '', attributes: { ...tag.attributes }, fields: {} };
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

  for (const [name, value] of Object.entries(attributes)) {
    if (landed.attributes[name] !== value) throw errUsage(`Generated unload XML does not carry attribute "${name}" faithfully.`);
  }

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
 * upload error is never reconciled. An update passes the current `record`, which
 * names a column or label whose own name is not among the supplied fields.
 */
export async function writeRecordViaImport(sdk, { table, sysId, data, record, verify }) {
  const attributes = rowAttributes({ table, data, record });
  const xml = buildRecordXML({ table, sysId, data, attributes });
  verifyRecordXML(xml, { table, sysId, data, attributes });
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
