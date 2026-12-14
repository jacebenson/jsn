// jsn slas repair: rebuild the task SLAs on named records from their history, with the platform's own SLARepair
// script include, as the task form's Repair SLAs link does. The platform offers no REST API for a repair, so the
// write is one fixed background script that calls SLARepair.repairBySysId for each record; it takes no script text
// from the user, only validated table names and sys_ids. The preview is `slas why` for each record, which only reads.
import { AppError, CodeAPI, errUsage, errUsageHint } from './errors.js';
import { SYS_ID, TABLE, checkTask, findTask, taskSlas } from './slas.js';
import { whySlas } from './slas-why.js';

export const REPAIR_LIMIT = 20;
const MARK = 'JSN_SLA_REPAIR:';
const ENABLED = 'com.snc.sla.repair.enabled';
const NOTHING = 'Nothing was repaired.';
const OFF_HINT = `An admin turns it on under Service Level Management > Properties > SLA Repair (${ENABLED}).`;
const off = () => errUsageHint(`SLA repair is turned off on this instance: ${ENABLED} is not true. ${NOTHING}`, OFF_HINT);
const unknown = detail => new AppError(CodeAPI, `The SLA repair script ${detail}, so its outcome is unknown: it may have repaired some records. Read each record's task SLAs with jsn slas task <record> before running it again.`);
const raw = value => value && typeof value === 'object' ? String(value.value ?? '') : String(value ?? '');

// ES5, as background scripts run. The property is read again here, since it can change after the preview.
function repairScript(tasks) {
  return `(function () {
  var tasks = ${JSON.stringify(tasks)};
  var out = { enabled: gs.getProperty('${ENABLED}', 'false') == 'true', available: typeof SLARepair != 'undefined', tasks: [] };
  for (var i = 0; out.enabled && out.available && i < tasks.length; i++) {
    var row = { sys_id: tasks[i].sys_id, found: false, repaired: false, error: null };
    var task = new GlideRecord(tasks[i].table);
    if (task.get(tasks[i].sys_id)) {
      row.found = true;
      try { new SLARepair().repairBySysId(tasks[i].sys_id, tasks[i].table); row.repaired = true; }
      catch (e) { row.error = String(e && e.message ? e.message : e); }
    }
    out.tasks.push(row);
  }
  gs.print('${MARK}' + JSON.stringify(out));
})();`;
}

const brief = t => ({ sys_id: t.sys_id, definition: t.definition, stage: t.stage, active: t.active });
// A definition that should attach now: nothing attached, its start condition matches and nothing stops it.
// A definition with its own condition class decides for itself, so it is never predicted.
const shouldAttach = d => !d.task_slas.length && d.active && d.condition_class === 'SLAConditionBase'
  && d.conditions.start === true && d.conditions.stop !== true && d.conditions.cancel !== true;

async function readEnabled(sdk) {
  const rows = await sdk.listStrict('sys_properties', new URLSearchParams({ sysparm_query: `name=${ENABLED}`, sysparm_fields: 'sys_id,name,value', sysparm_display_value: 'false', sysparm_limit: '2' }));
  return Array.isArray(rows) && rows.some(row => raw(row?.name) === ENABLED && raw(row?.value) === 'true');
}

async function plan(sdk, identifiers) {
  if (!Array.isArray(identifiers) || !identifiers.length) throw errUsage(`Name at least one record to repair. ${NOTHING}`);
  if (identifiers.length > REPAIR_LIMIT) throw errUsage(`Name at most ${REPAIR_LIMIT} records in one repair. ${NOTHING}`);
  identifiers.forEach(identifier => checkTask(identifier));
  // Every record is found before anything else runs, so one that is missing or ambiguous stops the lot.
  const tasks = [];
  for (const identifier of identifiers) {
    const task = await findTask(sdk, identifier);
    if (!tasks.some(t => t.sys_id === task.sys_id)) tasks.push(task);
  }
  if (!tasks.every(t => SYS_ID.test(t.sys_id) && TABLE.test(t.table))) throw new AppError(CodeAPI, `A task read returned a malformed table or sys_id. ${NOTHING}`);
  if (!await readEnabled(sdk)) throw off();
  const records = [];
  for (const task of tasks) {
    const why = await whySlas(sdk, { task: task.sys_id });
    if (why.more || why.more_task_slas) throw errUsage(`${task.number || task.sys_id} has more than 100 SLA definitions or task SLAs, too many to preview in full. ${NOTHING}`);
    const { records: current } = await taskSlas(sdk, task.sys_id);
    const definitions = why.records.map(d => ({ sys_id: d.sys_id, name: d.name, attached: d.task_slas.length > 0, missing: shouldAttach(d), verdict: d.verdict }));
    records.push({ task, task_slas: current.map(brief), definitions, missing: definitions.filter(d => d.missing).map(d => ({ sys_id: d.sys_id, name: d.name })) });
  }
  return records;
}

function parse(output, records) {
  const line = String(output ?? '').match(/JSN_SLA_REPAIR:(\{[^\r\n]*\})/);
  if (!line) throw unknown('printed no result');
  let out;
  try { out = JSON.parse(line[1]); } catch { throw unknown('printed a malformed result'); }
  if (out?.enabled === false) throw off();
  if (out?.available === false) throw new AppError(CodeAPI, `The SLARepair script include is not on this instance (it comes with the SLA plugins). ${NOTHING}`);
  const rowOk = (r, i) => r && r.sys_id === records[i].task.sys_id && typeof r.found === 'boolean' && typeof r.repaired === 'boolean' && (r.error === null || typeof r.error === 'string');
  if (out?.enabled !== true || out.available !== true || !Array.isArray(out.tasks) || out.tasks.length !== records.length || !out.tasks.every(rowOk)) throw unknown('printed a result that does not match the records sent');
  return out.tasks;
}

const defs = rows => [...new Map(rows.filter(t => t.definition?.sys_id).map(t => [t.definition.sys_id, { sys_id: t.definition.sys_id, name: t.definition.name }])).values()];
const without = (list, other) => list.filter(d => !other.some(o => o.sys_id === d.sys_id));

export async function repairSlas(sdk, { tasks: identifiers, yes = false } = {}) {
  const records = await plan(sdk, identifiers);
  if (!yes) return { dry_run: true, writes_performed: false, records, count: records.length, missing: records.reduce((n, r) => n + r.missing.length, 0) };
  const sent = records.map(r => ({ table: r.task.table, sys_id: r.task.sys_id }));
  const { output, execution_id: execution } = await sdk.runBackgroundScript(repairScript(sent), 'global', { finished: /JSN_SLA_REPAIR:\{/ });
  const results = parse(output, records);
  const rows = [];
  for (const [i, r] of records.entries()) {
    const result = results[i];
    const before = r.task_slas;
    // A repair that threw may have deleted rows before it stopped, so any record it reached is read back.
    const after = result.found ? (await taskSlas(sdk, r.task.sys_id)).records.map(brief) : before;
    const stillMissing = without(r.missing, defs(after));
    const same = before.length > 0 && before.length === after.length && before.every(t => after.some(a => a.sys_id === t.sys_id));
    const status = !result.repaired ? 'not_repaired' : same ? 'unverified' : stillMissing.length ? 'still_missing' : 'repaired';
    rows.push({ task: r.task, status, error: result.found ? result.error : 'The record was not there when the repair ran.', before, after,
      added: without(defs(after), defs(before)), removed: without(defs(before), defs(after)), still_missing: stillMissing });
  }
  const repaired = rows.filter(r => r.status === 'repaired').length;
  return { dry_run: false, writes_performed: results.some(r => r.found), execution, records: rows, count: rows.length, repaired, ok: repaired === rows.length };
}

const label = task => `${task.number || task.sys_id} (${task.table}) [${task.sys_id}]`;
const names = list => list.map(d => d.name || d.sys_id).join(', ');
const slaCount = n => `${n} task SLA${n === 1 ? '' : 's'}`;
const WHAT = 'A repair deletes every task SLA on each record and rebuilds them from the record\'s history with the platform\'s SLARepair, as the Repair SLAs link does: start times come from the history, any SLA flows run again and can notify, and the platform writes an SLA repair log.';
const STATUS = {
  not_repaired: r => `not repaired: ${r.error || 'the platform reported an error'}`,
  unverified: () => 'unverified: the task SLAs are the same rows as before, so the repair did not rebuild them; check its SLA repair log',
  still_missing: r => `repaired, but ${names(r.still_missing)} is still missing; run jsn slas why ${r.task.sys_id}`,
  repaired: () => 'repaired',
};

export function formatSlaRepair(data) {
  if (data.dry_run) {
    const lines = [`Dry run: SLA repair on ${data.count} record(s); nothing was written.`];
    for (const r of data.records) {
      const now = r.task_slas.length ? `${slaCount(r.task_slas.length)} now (${names(defs(r.task_slas))})` : 'no task SLAs now';
      lines.push(`  ${label(r.task)}: ${now}; ${r.missing.length ? `would attach ${names(r.missing)}` : 'nothing missing'}`);
    }
    lines.push(WHAT, ...(data.rerun ? [`Repair with: ${data.rerun}`] : []), 'A definition is named as one it would attach when its start condition matches the record as saved and nothing stops it; jsn slas why <record> says why each one does or does not.');
    return lines.join('\n');
  }
  const lines = [`SLA repair on ${data.count} record(s): ${data.repaired} repaired.`];
  for (const r of data.records) {
    const changes = [r.added.length && `added ${names(r.added)}`, r.removed.length && `removed ${names(r.removed)}`].filter(Boolean).join('; ');
    lines.push(`  ${label(r.task)}: ${STATUS[r.status](r)}${changes ? `; ${changes}` : ''}; now ${slaCount(r.after.length)}`);
  }
  if (data.execution) lines.push(`The repair ran with a rollback context; jsn eval rollback ${data.execution} previews undoing it.`);
  return lines.join('\n');
}
