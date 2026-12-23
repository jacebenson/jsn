// Recapture one record's update-set entry through the platform's own update
// manager, the same background-script contract `forms set` and `lists set` use.
//
// The XML import that wrote the record captures only the fields in its upload.
// A client-side read-then-import of the whole record would overwrite concurrent
// edits and cannot prove the read saw every column. Instead, after the import
// commits, the platform reads the live record server-side and writes the
// complete update XML row into the verified capture set.
import { SaxesParser } from 'saxes';
import { readEffectiveUpdateSet } from './context.js';
import { rawFieldValue as raw } from './query-parse.js';

/** JSON as a script string literal, safe against quotes, newlines and a closing tag. */
function jsString(value) {
  return JSON.stringify(String(value ?? '')).replace(/</g, '\\u003c');
}

/**
 * Refuse before the write when the capture prerequisite cannot be met: the
 * command needs a verified update set, background-script access, and a session
 * whose effective update set is the one the task selected.
 */
export async function prepareRecordCapture(sdk, { table, set }) {
  if (!set?.sys_id) throw new Error(`No update set is selected to capture ${table}; nothing was written.`);
  if (typeof sdk.runBackgroundScript !== 'function') {
    throw new Error('the profile cannot run the background script that recaptures the record; nothing was written.');
  }
  if (sdk.baseURL && typeof sdk.request === 'function') {
    let effective;
    try { effective = await readEffectiveUpdateSet(sdk); }
    catch (error) { throw new Error(`could not verify the session's update set before capturing: ${error.message || String(error)}; nothing was written.`, { cause: error }); }
    if (effective.sys_id !== set.sys_id) {
      throw new Error(`the session's update set is "${effective.label || effective.sys_id}", not the selected "${set.name || set.sys_id}"; nothing was written.`);
    }
  }
}

// The script refuses unless the session update set is the intended one and the
// set is in progress, then asks GlideUpdateManager2 to save the live record,
// reads the update row already in that set, and prints the provider-generated
// GlideRecordXMLSerializer.serialize(gr) snapshot base64-encoded on one line.
// A read-only probe on dev506821 confirmed getXML is undefined while the global
// GlideRecordXMLSerializer and GlideStringUtil.base64Encode are callable. Node
// compares the decoded snapshot with the stored payload, so a no-op saveRecord
// leaving a stale row fails. It never moves a row from another set.
// The update manager names the row: a column whose own sys_update_name is NULL_<sys_id> is still filed as
// sys_dictionary_<table>_<column>. It also never saves a column whose dictionary attribute is saver_exempt=exempt_always
// (sys_mod_count and sizeclass on sys_dictionary, sys_class_path on sys_db_object), so the script reports those.
function captureScript({ table, sysId, set }) {
  return `(function () {
  var SET = ${jsString(set.sys_id)};
  var current = typeof gs.getPreference === 'function' ? String(gs.getPreference('sys_update_set') || '') : '';
  if (current !== SET) { gs.info('JSN_CAPTURE_ERROR session update set is ' + (current || '(none)') + ', not ' + SET); return; }
  var setGr = new GlideRecord('sys_update_set');
  if (!setGr.get(SET)) { gs.info('JSN_CAPTURE_ERROR update set not found: ' + SET); return; }
  if (String(setGr.getValue('state')) !== 'in progress') { gs.info('JSN_CAPTURE_ERROR update set not in progress: ' + SET); return; }
  var table = ${jsString(table)};
  var sysId = ${jsString(sysId)};
  var gr = new GlideRecord(table);
  if (!gr.get(sysId)) { gs.info('JSN_CAPTURE_ERROR not found: ' + table + ' ' + sysId); return; }
  var um = new GlideUpdateManager2();
  var name = String(um.getUpdateName(gr) || '');
  if (!name) { gs.info('JSN_CAPTURE_ERROR no update name: ' + table + ' ' + sysId); return; }
  um.saveRecord(gr);
  var snapshot = '';
  try {
    if (typeof GlideRecordXMLSerializer !== 'function') throw new Error('GlideRecordXMLSerializer unavailable');
    var serializer = new GlideRecordXMLSerializer();
    snapshot = String(serializer.serialize(gr) || '');
  } catch (e) { gs.info('JSN_CAPTURE_ERROR record XML snapshot unavailable: ' + String(e)); return; }
  if (!snapshot) { gs.info('JSN_CAPTURE_ERROR record XML snapshot unavailable: ' + table + ' ' + sysId); return; }
  var encoded = '';
  try {
    if (typeof GlideStringUtil === 'undefined' || typeof GlideStringUtil.base64Encode !== 'function') throw new Error('GlideStringUtil.base64Encode unavailable');
    encoded = String(GlideStringUtil.base64Encode(snapshot) || '');
  } catch (e) { gs.info('JSN_CAPTURE_ERROR snapshot encoding unavailable: ' + String(e)); return; }
  if (!encoded) { gs.info('JSN_CAPTURE_ERROR snapshot encoding unavailable: ' + table + ' ' + sysId); return; }
  var row = new GlideRecord('sys_update_xml');
  row.addQuery('name', name);
  row.addQuery('update_set', SET);
  row.query();
  if (!row.next()) { gs.info('JSN_CAPTURE_ERROR no update row named ' + name + ' in ' + SET); return; }
  gs.info('JSN_CAPTURE_ROW ' + name + '|' + table + '|' + sysId + '|' + row.getValue('update_set'));
  var exempt = [], fields = gr.getFields();
  for (var i = 0; i < fields.size(); i++) {
    if (String(fields.get(i).getED().getAttribute('saver_exempt')) === 'exempt_always') exempt.push(String(fields.get(i).getName()));
  }
  gs.info('JSN_CAPTURE_EXEMPT ' + exempt.join(','));
  gs.info('JSN_CAPTURE_SNAPSHOT_B64 ' + encoded);
  gs.info('JSN_CAPTURE_OK');
})();`;
}

// Live GlideRecordXMLSerializer output can carry empty synthetic
// action="delete_multiple" directives for related rows. Only these exact
// shapes are structural metadata, not record fields; retain element attributes
// so a real field or a malformed/nested directive cannot be mistaken for one.
const SYNTHETIC_DIRECTIVE_QUERIES = new Map([
  ['fx_price', sysId => `id=${sysId}`],
  ['sys_translated_text', sysId => `documentkey=${sysId}`],
]);

/**
 * Parse captured update XML or a serializer snapshot strictly. The update
 * payload needs one record_update root and one top-level table record with
 * action="INSERT_OR_UPDATE"; the GlideRecordXMLSerializer snapshot is the table
 * element itself. Both reject DOCTYPE, duplicate fields and a wrong sys_id,
 * allow only flat scalar fields, and a snapshot excludes only exact empty
 * delete_multiple directives absent from the stored capture. The platform puts a
 * label's record inside a second <sys_documentation> that has no action.
 */
function parseStrictRecordXml(xml, { table, sysId, snapshot = false }) {
  const parser = new SaxesParser();
  let depth = 0;
  let rootSeen = false;
  let record = null;
  let landed = null;
  let field = null;
  let snapshotField = null;
  let updateSibling = null;
  let wrapper = '';
  const syntheticSeen = new Set();
  const fail = message => { throw new Error(message); };
  const validateSyntheticDirective = entry => {
    const { name, attributes, value } = entry;
    const expectedQuery = SYNTHETIC_DIRECTIVE_QUERIES.get(name);
    const attrNames = Object.keys(attributes);
    const exact = expectedQuery && attrNames.length === 2
      && attributes.action === 'delete_multiple'
      && attributes.query === expectedQuery(sysId);
    if (!exact) fail(`captured record XML synthetic directive "${name}" is malformed`);
    if (value !== '') fail(`captured record XML synthetic directive "${name}" is not empty`);
    if (syntheticSeen.has(name)) fail(`captured record XML repeats synthetic directive "${name}"`);
    syntheticSeen.add(name);
  };
  const closeSnapshotField = () => {
    const { name, attributes, value } = snapshotField;
    const expectedQuery = SYNTHETIC_DIRECTIVE_QUERIES.get(name);
    const attrNames = Object.keys(attributes);
    const hasDirectiveAttribute = attrNames.includes('action') || attrNames.includes('query');
    if (expectedQuery && (hasDirectiveAttribute || attributes.action === 'delete_multiple')) {
      validateSyntheticDirective(snapshotField);
      return;
    }
    if (Object.hasOwn(record.fields, name)) fail(`captured serializer snapshot repeats field "${name}"`);
    record.fields[name] = value;
  };
  parser.on('doctype', () => fail('DOCTYPE is not allowed in captured record XML'));
  parser.on('opentag', tag => {
    if (!snapshot && depth === 1 && table === 'sys_documentation' && tag.name === table && !wrapper && !record && !landed && !('action' in tag.attributes)) {
      wrapper = 'open';
      return;
    }
    if (wrapper === 'closed') fail('captured record XML has more than one top-level record');
    depth++;
    if (depth === 1) {
      if (rootSeen) fail('captured record XML has more than one root');
      rootSeen = true;
      const expectedRoot = snapshot ? table : 'record_update';
      if (tag.name !== expectedRoot) fail(`captured record XML root is <${tag.name}>, not <${expectedRoot}>`);
      if (snapshot) record = { fields: {} };
    } else if (snapshot) {
      if (depth === 2) {
        if (!record) fail('captured serializer snapshot has a field outside its record');
        snapshotField = { name: tag.name, attributes: { ...tag.attributes }, value: '' };
      } else {
        fail('captured serializer snapshot nests XML inside a record field');
      }
    } else if (depth === 2) {
      if (tag.name === table) {
        if (record || landed) fail('captured record XML has more than one top-level record');
        if (tag.attributes.action !== 'INSERT_OR_UPDATE') {
          fail(`captured record XML action is "${tag.attributes.action || '(none)'}", not INSERT_OR_UPDATE`);
        }
        record = { fields: {} };
      } else if (SYNTHETIC_DIRECTIVE_QUERIES.has(tag.name)) {
        updateSibling = { name: tag.name, attributes: { ...tag.attributes }, value: '' };
      } else {
        fail(`captured record XML top-level record is <${tag.name}>, not <${table}>`);
      }
    } else if (depth === 3) {
      if (updateSibling) fail('captured record XML nests XML inside a synthetic directive');
      if (!record) fail('captured record XML has a field outside its record');
      field = tag.name;
      if (Object.hasOwn(record.fields, field)) fail(`captured record XML repeats field "${field}"`);
      record.fields[field] = '';
    } else {
      fail('captured record XML nests XML inside a record field');
    }
  });
  const text = value => {
    if (depth === 0) {
      if (value.trim()) fail('captured record XML has text outside its root');
    } else if (!snapshot && depth === 1) {
      if (value.trim()) fail('captured record XML has unexpected text outside its fields');
    } else if (!snapshot && depth === 2) {
      if (updateSibling) updateSibling.value += value;
      else if (value.trim()) fail('captured record XML has unexpected text outside its fields');
    } else if (!snapshot && depth === 3) {
      if (field) record.fields[field] += value;
    } else if (snapshot && depth === 2) {
      if (snapshotField) snapshotField.value += value;
    } else if (snapshot && depth === 1) {
      if (value.trim()) fail('captured serializer snapshot has unexpected text outside its fields');
    }
  };
  parser.on('text', text);
  parser.on('cdata', text);
  parser.on('closetag', () => {
    if (wrapper === 'open' && depth === 1) { wrapper = 'closed'; return; }
    if (snapshot) {
      if (depth === 2) { closeSnapshotField(); snapshotField = null; }
      if (depth === 1) { landed = record; record = null; }
    } else {
      if (depth === 3) field = null;
      if (depth === 2) {
        if (updateSibling) { validateSyntheticDirective(updateSibling); updateSibling = null; }
        else { landed = record; record = null; }
      }
    }
    depth--;
  });
  try { parser.write(xml).close(); }
  catch (error) { throw new Error(`could not parse captured record XML: ${error.message || error}`, { cause: error }); }
  if (!rootSeen) fail('captured record XML is empty');
  if (!landed) fail('captured record XML has no top-level record');
  if (typeof landed.fields.sys_id !== 'string' || landed.fields.sys_id !== sysId) {
    fail(`captured record XML sys_id is "${landed.fields.sys_id ?? '(none)'}", not ${sysId}`);
  }
  return { table, sysId, fields: landed.fields, synthetic: [...syntheticSeen] };
}

export function parseCapturedRecord(xml, { table, sysId }) {
  return parseStrictRecordXml(xml, { table, sysId });
}

export function parseSerializedSnapshot(xml, { table, sysId }) {
  return parseStrictRecordXml(xml, { table, sysId, snapshot: true });
}

function compareCapturedFields(captured, snapshot, { table, sysId, expectedFields = [], supplied = [], exempt = [] }) {
  const differences = [];
  for (const field of new Set([...Object.keys(captured.fields), ...Object.keys(snapshot.fields)])) {
    if (exempt.includes(field) && !supplied.includes(field) && !Object.hasOwn(captured.fields, field)) continue;
    if (!Object.hasOwn(captured.fields, field) || !Object.hasOwn(snapshot.fields, field)
      || captured.fields[field] !== snapshot.fields[field]) differences.push(field);
  }
  if (differences.length) {
    const shown = differences.slice(0, 5).join(', ');
    const more = differences.length > 5 ? `, and ${differences.length - 5} more` : '';
    throw new Error(`capture does not match the live record snapshot for ${table} ${sysId} (field(s): ${shown}${more}); the update-set entry may be stale or incomplete`);
  }
  for (const field of expectedFields) {
    if (!Object.hasOwn(snapshot.fields, field)) {
      throw new Error(`the live record snapshot for ${table} ${sysId} omits supplied field "${field}", so persisted capture cannot be proved`);
    }
    if (!Object.hasOwn(captured.fields, field) || captured.fields[field] !== snapshot.fields[field]) {
      throw new Error(`capture omits supplied persisted field "${field}" for ${table} ${sysId}`);
    }
  }
}

function snapshotFromOutput(text) {
  const match = /JSN_CAPTURE_SNAPSHOT_B64 ([A-Za-z0-9+/=]+)/.exec(text);
  if (!match) throw new Error('the capture background script returned no live record XML snapshot');
  const encoded = match[1];
  let decoded;
  try { decoded = Buffer.from(encoded, 'base64').toString('utf8'); }
  catch (error) { throw new Error('the capture snapshot is not valid base64', { cause: error }); }
  if (!decoded || Buffer.from(decoded, 'utf8').toString('base64') !== encoded) {
    throw new Error('the capture snapshot is not valid base64');
  }
  return decoded;
}

/** Run the recapture script and prove the selected set holds the current complete record. */
export async function captureRecordUpdate(sdk, { table, sysId, set, expectedFields = [], supplied = expectedFields }) {
  if (!set?.sys_id) throw new Error(`No update set is selected to capture ${table} ${sysId}.`);
  if (typeof sdk.runBackgroundScript !== 'function') throw new Error('the profile cannot run the background script that recaptures the record.');
  const script = captureScript({ table, sysId, set });
  const { output } = await sdk.runBackgroundScript(script, '', { finished: /JSN_CAPTURE_OK/ });
  const text = String(output || '');
  const scriptFailure = /JSN_CAPTURE_ERROR (.*)/.exec(text)?.[1];
  if (scriptFailure) throw new Error(`the capture background script stopped: ${scriptFailure.trim()}`);
  if (!/JSN_CAPTURE_OK/.test(text)) throw new Error('the capture background script did not finish');
  const rows = [...text.matchAll(/JSN_CAPTURE_ROW ([^|\n]*)\|([^|\n]*)\|([^|\n]*)\|([^|\n]*)/g)]
    .map(match => ({ name: match[1], table: match[2], sys_id: match[3], update_set: match[4] }));
  if (!rows.length) throw new Error('the capture background script recorded no update row');
  const reported = rows.find(row => row.table === table && row.sys_id === sysId && row.update_set === set.sys_id);
  if (!reported) {
    const elsewhere = rows.find(row => row.table === table && row.sys_id === sysId);
    if (elsewhere) throw new Error(`captured ${elsewhere.name || `${table} ${sysId}`} into update set ${elsewhere.update_set || '(none)'}, not the selected ${set.name || set.sys_id}`);
    throw new Error(`the capture background script did not record ${table} ${sysId} in update set "${set.name || set.sys_id}"`);
  }
  if (!reported.name) throw new Error(`the capture background script recorded ${table} ${sysId} without an update name`);
  // Read the stored row through ordinary transport; the script's report is not the proof.
  const storedRows = await sdk.listStrict('sys_update_xml', new URLSearchParams({
    sysparm_query: `update_set=${set.sys_id}^name=${reported.name}`,
    sysparm_fields: 'sys_id,name,update_set,sys_mod_count,sys_updated_on,payload',
    sysparm_limit: '5',
    sysparm_display_value: 'false',
  }));
  const stored = storedRows.find(row => raw(row.name) === reported.name);
  if (!stored) throw new Error(`update set "${set.name || set.sys_id}" has no ${reported.name} update row after the recapture`);
  if (raw(stored.update_set) !== set.sys_id) throw new Error(`update set "${set.name || set.sys_id}" has ${reported.name} filed under ${raw(stored.update_set) || '(none)'}, not the selected set`);
  const payload = String(raw(stored.payload) ?? '');
  if (!payload) throw new Error(`update set "${set.name || set.sys_id}" recaptured ${reported.name} with an empty payload`);
  const captured = parseCapturedRecord(payload, { table, sysId });
  const snapshot = parseSerializedSnapshot(snapshotFromOutput(text), { table, sysId });
  const exempt = (/JSN_CAPTURE_EXEMPT ([a-z0-9_,]+)/.exec(text)?.[1] || '').split(',');
  compareCapturedFields(captured, snapshot, { table, sysId, expectedFields, supplied, exempt });
  return { name: reported.name, update_set: set.name || set.sys_id, sys_id: raw(stored.sys_id) };
}
