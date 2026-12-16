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
// set is in progress, then asks GlideUpdateManager2 to save the live record and
// reads back the update row already in that set. It never moves a row from
// another set.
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
  var row = new GlideRecord('sys_update_xml');
  row.addQuery('name', name);
  row.addQuery('update_set', SET);
  row.query();
  if (!row.next()) { gs.info('JSN_CAPTURE_ERROR no update row named ' + name + ' in ' + SET); return; }
  gs.info('JSN_CAPTURE_ROW ' + name + '|' + table + '|' + sysId + '|' + row.getValue('update_set'));
  gs.info('JSN_CAPTURE_OK');
})();`;
}

/** True when the update XML contains a record element for this table and sys_id. */
export function payloadMatchesRecord(xml, { table, sysId }) {
  const parser = new SaxesParser();
  const stack = [];
  const candidates = [];
  parser.on('opentag', tag => {
    stack.push(tag.name);
    if (tag.name === table) candidates.push({ depth: stack.length, sysId: '' });
  });
  const text = value => {
    if (stack.at(-1) !== 'sys_id') return;
    for (const candidate of candidates) if (stack.length === candidate.depth + 1) candidate.sysId += value;
  };
  parser.on('text', text);
  parser.on('cdata', text);
  parser.on('closetag', () => { stack.pop(); });
  try { parser.write(xml).close(); }
  catch (error) { throw new Error(`could not parse the captured update XML: ${error.message || error}`, { cause: error }); }
  return candidates.some(candidate => candidate.sysId === sysId);
}

/** Run the recapture script and prove the selected set now holds this record's update row. */
export async function captureRecordUpdate(sdk, { table, sysId, set }) {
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
  if (!payloadMatchesRecord(payload, { table, sysId })) throw new Error(`update set "${set.name || set.sys_id}" recaptured ${reported.name}, but its XML is not ${table} ${sysId}`);
  return { name: reported.name, update_set: set.name || set.sys_id, sys_id: raw(stored.sys_id) };
}
