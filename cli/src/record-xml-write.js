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
import { importUnloadXML, planUnloadImport, TABLE_NAME } from './record-xml.js';

const FIELD_NAME = /^[a-z][a-z0-9_]*$/i;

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
    .replaceAll("'", '&apos;');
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
    if (value !== null && typeof value === 'object' && !Array.isArray(value) && !('value' in value)) {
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
    if (depth === 3 && record) field = tag.name;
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
    if (landedValue !== value) throw errUsage(`Generated unload XML reads "${name}" back as "${landedValue}", not what was sent ("${value}").`);
  }
  const extra = Object.keys(landed.fields).filter(name => name !== 'sys_id' && !intended.has(name));
  if (extra.length) throw errUsage(`Generated unload XML added field(s) that were not sent: ${extra.join(', ')}.`);
  return landed;
}

/**
 * Build, prove, send, and require that the import reports every record present.
 * `problems` means the re-read could not confirm the write, so the caller must
 * not report success.
 */
export async function writeRecordViaImport(sdk, { table, sysId, data }) {
  const xml = buildRecordXML({ table, sysId, data });
  verifyRecordXML(xml, { table, sysId, data });
  const records = planUnloadImport(xml);
  const result = await importUnloadXML(sdk, xml, records);
  const problems = result.problems || [];
  if (problems.length) {
    const detail = problems.map(problem => `${problem.table} ${problem.sys_id || ''}: ${problem.status}`).join('; ');
    throw errUsage(`The XML import did not confirm the write (${detail}). The instance answers success even when it loads nothing; check the admin role and a UI session.`);
  }
  return { xml, result };
}
