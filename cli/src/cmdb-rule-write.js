// Write planned CMDB rule rows one by one, read each row back, and find who else a rule reaches. cmdb-rule-plan.js decides the changes.
import { boundedReads } from './bounded-reads.js';
import { raw, read, readChains, requireFields, unique } from './cmdb-reconcile-preview.js';
import { same, say } from './cmdb-rule-plan.js';
import { CodeAPI } from './errors.js';
import { quoteShellArg } from './helpers.js';

const MAX_DESCENDANTS = 5000;

/** The names of the classes that extend this one. */
export async function readSubclasses(sdk, name) {
  const query = Array.from({ length: 11 }, (_, level) => `${'super_class.'.repeat(level + 1)}name=${name}`).join('^NQ');
  return unique((await read(sdk, 'sys_db_object', query, ['name'], MAX_DESCENDANTS)).map(row => raw(row.name)).filter(Boolean));
}

/** Classes that extend this one, each with its ancestry; `unread` counts those whose ancestry could not be read. */
export async function readDescendants(sdk, name) {
  const found = await readSubclasses(sdk, name);
  const batches = Array.from({ length: Math.ceil(found.length / 100) }, (_, i) => found.slice(i * 100, i * 100 + 100));
  const chains = new Map((await boundedReads(batches, batch => readChains(sdk, batch))).flatMap(map => [...map]));
  return { chains, unread: found.length - chains.size };
}

const STILL_THERE = 'the row is still there';
const setFields = fields => Object.entries(fields).map(([key, value]) => ` --field ${quoteShellArg(`${key}=${value}`)}`).join('');
const undoOf = (change, suffix) => {
  if (change.op === 'insert') return `jsn records delete ${change.sys_id} --table ${change.table}${suffix}`;
  if (change.op === 'update') return `jsn records update ${change.sys_id} --table ${change.table}${setFields(change.from)}${suffix}`;
  return `jsn records create --table ${change.table}${setFields(change.from)}${suffix}`;
};

/**
 * Write each change in order and read the row back. The first failure or difference stops the rest, so the answer can say exactly
 * what was written, what was not tried, and the command that puts each written row back. `parent` is what the rows belong to, or null
 * when the first change creates it.
 */
export async function writeChanges(sdk, specs, changes, { parent = null, suffix = '' } = {}) {
  const results = [];
  for (const planned of changes) {
    const spec = specs.find(item => item.table === planned.table), link = spec.parent ? { [spec.parent]: parent } : {};
    const change = { ...planned, status: 'failed' };
    results.push(change);
    if (change.op === 'insert') change.fields = { ...link, ...planned.fields };
    if (change.op === 'delete') change.from = { ...link, ...planned.from };
    if (change.op === 'update') change.sys_id ||= parent;
    try {
      if (change.op === 'insert') change.sys_id = raw((await sdk.create(change.table, change.fields))?.sys_id) || null;
      else if (change.op === 'update') await sdk.update(change.table, change.sys_id, change.fields, { method: 'PATCH' });
      else await sdk.delete(change.table, change.sys_id);
    } catch (error) {
      // Only a refusal proves that nothing was written. A timeout, a dropped connection or a server error does not.
      const refused = error.status >= 400 && error.status < 500;
      Object.assign(change, refused ? { error: error.message } : { status: 'unconfirmed', error: `not refused, but not confirmed, so it may have been written: ${error.message}` });
      break;
    }
    change.status = 'unconfirmed';
    if (!change.sys_id) { change.error = 'the instance returned no sys_id, so the row may or may not exist'; break; }
    parent ||= change.sys_id;
    try {
      const fields = ['sys_id', ...Object.keys(change.fields || {})], [row] = requireFields(change.table, await read(sdk, change.table, `sys_id=${change.sys_id}`, fields, 1), fields);
      if (change.op === 'delete') { if (row) change.error = STILL_THERE; }
      else if (!row) change.error = 'the row was not found when read back';
      else {
        const different = Object.entries(change.fields).filter(([key, value]) => !same(spec.fields[key] || 'text', raw(row[key]), String(value)));
        if (different.length) change.error = `stored differently: ${different.map(([key, value]) => `${key} is ${say(spec.fields[key], raw(row[key]))}, not ${say(spec.fields[key], value)}`).join(', ')}`;
      }
    } catch (error) { change.error = `written, but could not be read back: ${error.message}`; }
    if (change.error) break;
    change.status = 'done';
  }
  // A delete that got no clear answer may have been made. Its row cannot be put back while it may still be there.
  const lost = results.at(-1);
  if (lost?.op === 'delete' && lost.status === 'unconfirmed' && lost.error !== STILL_THERE) lost.error += `. If the row is gone, put it back with: ${undoOf(lost, suffix)}`;
  const verified = results.length === changes.length && results.every(change => change.status === 'done');
  // Last written first. A rule made here takes its rows with it, and a delete that is not confirmed has nothing to put back yet.
  const written = results.filter(change => change.status === 'done' || (change.status === 'unconfirmed' && change.op !== 'delete' && change.sys_id));
  const made = written.find(change => change.op === 'insert' && !specs.find(item => item.table === change.table).parent);
  const not_tried = changes.slice(results.length).map(change => change.change), last = results.at(-1);
  return { changes: results, not_tried, verified, ...(verified ? {} : { restore: (made ? [made] : written.reverse()).map(change => undoOf(change, suffix)),
    error: `Stopped part way: ${results.filter(change => change.status === 'done').length} of ${changes.length} write(s) confirmed, ${not_tried.length} not tried. ${last.change}: ${last.error}` }) };
}

/** A removal's saved answer goes through the same checks as any file, so say now what apply would refuse in it. */
export async function warnOfSaved(planned, warnings) {
  try { await planned; } catch (error) {
    // The removal does not depend on this check, so a read that fails in it is a warning too.
    if (!error.problems && error.code !== CodeAPI) throw error;
    warnings.push(error.problems ? `apply would refuse the saved answer until this is fixed in it: ${error.problems.join(' ')}` : `The saved answer could not be checked, so apply may refuse it. ${error.message}`);
  }
}
