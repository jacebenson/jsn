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
// GlideRecord.getXML() snapshot of the live record. Node compares that snapshot
// with the stored payload, so a no-op saveRecord leaving a stale row fails.
// It never moves a row from another set.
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
  var name = String(gr.getValue('sys_update_name') || '');
  if (!name) { gs.info('JSN_CAPTURE_ERROR no update name: ' + table + ' ' + sysId); return; }
  var um = new GlideUpdateManager2();
  um.saveRecord(gr);
  var snapshot = typeof gr.getXML === 'function' ? String(gr.getXML() || '') : '';
  if (!snapshot) { gs.info('JSN_CAPTURE_ERROR record XML snapshot unavailable: ' + table + ' ' + sysId); return; }
  var row = new GlideRecord('sys_update_xml');
  row.addQuery('name', name);
  row.addQuery('update_set', SET);
  row.query();
  if (!row.next()) { gs.info('JSN_CAPTURE_ERROR no update row named ' + name + ' in ' + SET); return; }
  gs.info('JSN_CAPTURE_ROW ' + name + '|' + table + '|' + sysId + '|' + row.getValue('update_set'));
  gs.info('JSN_CAPTURE_SNAPSHOT_BEGIN');
  gs.info(snapshot);
  gs.info('JSN_CAPTURE_SNAPSHOT_END');
  gs.info('JSN_CAPTURE_OK');
})();`;
}

/**
 * Parse the captured update XML strictly: one record_update root, one top-level
 * record matching table/action/sys_id, scalar field elements only, no DOCTYPE.
 * Also used for the provider-generated GlideRecord.getXML() snapshot.
 */
export function parseCapturedRecord(xml, { table, sysId }) {
  const parser = new SaxesParser();
  let depth = 0;
  let rootSeen = false;
  let record = null;
  let landed = null;
  let field = null;
  const fail = message => { throw new Error(message); };
  parser.on('doctype', () => fail('DOCTYPE is not allowed in captured record XML'));
  parser.on('opentag', tag => {
    depth++;
    if (depth === 1) {
      if (rootSeen) fail('captured record XML has more than one root');
      rootSeen = true;
      if (tag.name !== 'record_update') fail(`captured record XML root is <${tag.name}>, not <record_update>`);
    } else if (depth === 2) {
      if (record || landed) fail('captured record XML has more than one top-level record');
      if (tag.name !== table) fail(`captured record XML top-level record is <${tag.name}>, not <${table}>`);
      if (tag.attributes.action !== 'INSERT_OR_UPDATE') {
        fail(`captured record XML action is "${tag.attributes.action || '(none)'}", not INSERT_OR_UPDATE`);
      }
      record = { fields: {} };
    } else if (depth === 3) {
      if (!record) fail('captured record XML has a field outside its record');
      field = tag.name;
      if (Object.hasOwn(record.fields, field)) fail(`captured record XML repeats field "${field}"`);
      record.fields[field] = '';
    } else {
      fail('captured record XML nests XML inside a record field');
    }
  });
  const text = value => {
    if (depth === 2) {
      if (value.trim()) fail('captured record XML has unexpected text outside its fields');
    } else if (depth === 3 && field) {
      record.fields[field] += value;
    }
  };
  parser.on('text', text);
  parser.on('cdata', text);
  parser.on('closetag', () => {
    if (depth === 3) field = null;
    if (depth === 2) { landed = record; record = null; }
    depth--;
  });
  try { parser.write(xml).close(); }
  catch (error) { throw new Error(`could not parse captured record XML: ${error.message || error}`, { cause: error }); }
  if (!rootSeen) fail('captured record XML is empty');
  if (!landed) fail('captured record XML has no top-level record');
  if (typeof landed.fields.sys_id !== 'string' || landed.fields.sys_id !== sysId) {
    fail(`captured record XML sys_id is "${landed.fields.sys_id ?? '(none)'}", not ${sysId}`);
  }
  return { table, sysId, fields: landed.fields };
}

function compareCapturedFields(captured, snapshot, { table, sysId, expectedFields = [] }) {
  const differences = [];
  for (const field of new Set([...Object.keys(captured.fields), ...Object.keys(snapshot.fields)])) {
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
  const match = /(?:^|\n)JSN_CAPTURE_SNAPSHOT_BEGIN\r?\n([\s\S]*?)\r?\nJSN_CAPTURE_SNAPSHOT_END(?:\r?\n|$)/.exec(text);
  if (!match) throw new Error('the capture background script returned no live record XML snapshot');
  return match[1].trim();
}

/** Run the recapture script and prove the selected set holds the current complete record. */
export async function captureRecordUpdate(sdk, { table, sysId, set, expectedFields = [] }) {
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
  const snapshot = parseCapturedRecord(snapshotFromOutput(text), { table, sysId });
  compareCapturedFields(captured, snapshot, { table, sysId, expectedFields });
  return { name: reported.name, update_set: set.name || set.sys_id, sys_id: raw(stored.sys_id) };
}
