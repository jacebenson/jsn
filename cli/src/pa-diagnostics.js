// jsn pa diagnostics: the PA Diagnostics plugin's checks, what they found, their runs, and running them.
// A diagnostic (pa_diagnostic) is a condition or script over one PA table. A run (pa_diagnostic_execution) writes
// one message per problem record (pa_diagnostic_log) and keeps pa_diagnostic_result as the current set of problem
// records: new ones are added and ones no longer found are deleted. The plugin ships its diagnostics read-only,
// so jsn never creates or edits one. Running goes through the Execute Diagnostics UI actions' own GlideAjax
// processor, and marking a message changes only its state, the one field its form lets an admin write.
import { errNotFound, errUsage } from './errors.js';
import { startRollbackWorker, unsure } from './eval-rollback.js';
import { SYS_ID, raw, shown, read, malformed, checkLimit, checkName, resolveOne } from './pa-health.js';

export const SEVERITIES = { error: 'error', warning: 'warning', info: 'info' };
export const MESSAGE_STATES = ['new', 'work_in_progress', 'fixed'];
const ROLE = 'sn_pa_diagnostics.pa_diagnostic';
const MAX_DIAGNOSTICS = 500;
const DIAG_FIELDS = 'sys_id,name,table,severity,active,advanced,log_when_empty';
const DIAG_DETAIL = `${DIAG_FIELDS},description,message,solution_description,condition,script`;
const RESULT_FIELDS = 'sys_id,pa_diagnostic,pa_diagnostic.severity,problem_table,problem_record,sys_created_on';
const LOG_FIELDS = 'sys_id,pa_diagnostic,pa_diagnostic.severity,pa_diagnostic_execution,problem_table,problem_record,state,sys_created_on';
const EXEC_FIELDS = 'sys_id,execution_date,state,record_table,record_id,diagnostics_executed,total_messages,error_messages,warning_messages,information_messages,sys_created_by';
const NOTHING = 'Nothing was changed.';
const int = value => { const n = Number(raw(value)); return raw(value) !== '' && Number.isFinite(n) ? n : null; };
const ref = value => raw(value) ? { sys_id: raw(value), name: shown(value) || raw(value) } : null;
const page = (rows, limit, offset) => ({ limit, offset, has_more: rows.length > limit, next_offset: rows.length > limit ? offset + limit : null });

function checkPage(limit, offset) {
  checkLimit(limit);
  if (!Number.isSafeInteger(offset) || offset < 0) throw errUsage('--offset must be a nonnegative integer.');
}
function checkSeverity(severity) {
  if (severity !== undefined && !SEVERITIES[severity]) throw errUsage('--severity must be error, warning or info.');
}
function checkTable(table) {
  if (table !== undefined && (typeof table !== 'string' || !/^[a-z][a-z0-9_]*$/.test(table))) throw errUsage('--table must be a table name such as pa_indicators.');
}
function checkSysId(value, what) {
  if (typeof value !== 'string' || !SYS_ID.test(value)) throw errUsage(`${what} must be a 32-character sys_id.`);
}

const diagnostic = row => ({ sys_id: raw(row.sys_id), name: shown(row.name), table: raw(row.table) || null, severity: raw(row.severity) || null,
  active: raw(row.active) === 'true', advanced: raw(row.advanced) === 'true', log_when_empty: raw(row.log_when_empty) === 'true' });
const problem = row => ({ table: raw(row.problem_table) || null, sys_id: raw(row.problem_record) || null, name: shown(row.problem_record) || null });
const finding = row => ({ sys_id: raw(row.sys_id), diagnostic: ref(row.pa_diagnostic), severity: raw(row['pa_diagnostic.severity']) || null, record: problem(row), found: raw(row.sys_created_on) });
const message = row => ({ sys_id: raw(row.sys_id), diagnostic: ref(row.pa_diagnostic), severity: raw(row['pa_diagnostic.severity']) || null, execution: raw(row.pa_diagnostic_execution) || null,
  record: problem(row), state: raw(row.state) || null, created: raw(row.sys_created_on) });
const execution = row => ({ sys_id: raw(row.sys_id), executed: raw(row.execution_date), state: raw(row.state) || null,
  record: raw(row.record_table) ? { table: raw(row.record_table), sys_id: raw(row.record_id) || null } : null, by: raw(row.sys_created_by) || null,
  diagnostics: int(row.diagnostics_executed), total: int(row.total_messages), errors: int(row.error_messages), warnings: int(row.warning_messages), information: int(row.information_messages) });

// Open findings per diagnostic, from the Stats API; an unreadable count is an error, not zero.
async function findingCounts(sdk, query = '') {
  const { groups } = await sdk.aggregate('pa_diagnostic_result', { query, groupBy: ['pa_diagnostic'] }) || {};
  if (!Array.isArray(groups)) throw malformed('pa_diagnostic_result stats had no groups');
  const counts = new Map();
  for (const group of groups) {
    const id = String(group?.groupby_fields?.find(field => field.field === 'pa_diagnostic')?.value ?? '');
    const count = Number(group?.stats?.count);
    if (!Number.isSafeInteger(count)) throw malformed('pa_diagnostic_result stats gave an unreadable count');
    counts.set(id, count);
  }
  return counts;
}

export async function listDiagnostics(sdk, { table, severity, inactive = false } = {}) {
  checkTable(table); checkSeverity(severity);
  const query = [inactive ? '' : 'active=true', table && `table=${table}`, severity && `severity=${severity}`, 'ORDERBYname^ORDERBYsys_id'].filter(Boolean).join('^');
  const rows = await read(sdk, 'pa_diagnostic', query, DIAG_FIELDS, MAX_DIAGNOSTICS + 1);
  if (rows.length > MAX_DIAGNOSTICS) throw errUsage(`More than ${MAX_DIAGNOSTICS} diagnostics match; narrow with --table or --severity.`);
  const counts = await findingCounts(sdk);
  const diagnostics = rows.map(row => ({ ...diagnostic(row), findings: counts.get(raw(row.sys_id)) ?? 0 }));
  return { diagnostics, count: diagnostics.length, findings: diagnostics.reduce((sum, item) => sum + item.findings, 0) };
}

export async function showDiagnostic(sdk, value) {
  const row = await resolveOne(sdk, 'pa_diagnostic', value, '<diagnostic>', 'PA diagnostic', DIAG_DETAIL);
  const id = raw(row.sys_id);
  const results = await read(sdk, 'pa_diagnostic_result', `pa_diagnostic=${id}^ORDERBYDESCsys_created_on^ORDERBYsys_id`, RESULT_FIELDS, 21);
  if (results.some(result => raw(result.pa_diagnostic) !== id)) throw malformed('pa_diagnostic_result returned a finding of another diagnostic');
  const counts = await findingCounts(sdk, `pa_diagnostic=${id}`);
  return { ...diagnostic(row), description: shown(row.description) || null, message: shown(row.message) || null, solution: shown(row.solution_description) || null,
    condition: raw(row.condition) || null, script: raw(row.script) || null, findings: counts.get(id) ?? 0, latest_findings: results.slice(0, 20).map(finding) };
}

export async function listFindings(sdk, { diagnostic: diag, severity, table, record, limit = 50, offset = 0 } = {}) {
  checkSeverity(severity); checkTable(table); checkPage(limit, offset);
  if (record !== undefined) checkSysId(record, '--record');
  if (diag !== undefined) checkName(diag, '--diagnostic');
  const target = diag === undefined ? null : await resolveOne(sdk, 'pa_diagnostic', diag, '--diagnostic', 'PA diagnostic');
  const query = [target && `pa_diagnostic=${raw(target.sys_id)}`, severity && `pa_diagnostic.severity=${severity}`, table && `problem_table=${table}`, record && `problem_record=${record}`,
    'ORDERBYpa_diagnostic.severity^ORDERBYpa_diagnostic.name^ORDERBYsys_id'].filter(Boolean).join('^');
  const rows = await read(sdk, 'pa_diagnostic_result', query, RESULT_FIELDS, limit + 1, offset);
  const findings = rows.slice(0, limit).map(finding);
  if (target && findings.some(item => item.diagnostic?.sys_id !== raw(target.sys_id))) throw malformed('pa_diagnostic_result returned a finding of another diagnostic');
  if (record && findings.some(item => item.record.sys_id !== record)) throw malformed('pa_diagnostic_result returned a finding on another record');
  return { ...(target ? { diagnostic: { sys_id: raw(target.sys_id), name: shown(target.name) } } : {}), findings, count: findings.length, pagination: page(rows, limit, offset) };
}

export async function listExecutions(sdk, { limit = 20, offset = 0 } = {}) {
  checkPage(limit, offset);
  const rows = await read(sdk, 'pa_diagnostic_execution', 'ORDERBYDESCexecution_date^ORDERBYsys_id', EXEC_FIELDS, limit + 1, offset);
  const executions = rows.slice(0, limit).map(execution);
  return { executions, count: executions.length, pagination: page(rows, limit, offset) };
}

export async function showExecution(sdk, id, { limit = 50, offset = 0 } = {}) {
  checkSysId(id, '<execution>'); checkPage(limit, offset);
  const [row] = await read(sdk, 'pa_diagnostic_execution', `sys_id=${id}`, EXEC_FIELDS, 1);
  if (!row) throw errNotFound('PA diagnostics run', id);
  if (raw(row.sys_id) !== id) throw malformed(`pa_diagnostic_execution returned ${raw(row.sys_id)} for ${id}`);
  const logs = await read(sdk, 'pa_diagnostic_log', `pa_diagnostic_execution=${id}^ORDERBYpa_diagnostic.severity^ORDERBYpa_diagnostic.name^ORDERBYsys_id`, LOG_FIELDS, limit + 1, offset);
  const messages = logs.slice(0, limit).map(message);
  if (messages.some(item => item.execution !== id)) throw malformed('pa_diagnostic_log returned a message of another run');
  return { ...execution(row), messages, pagination: page(logs, limit, offset) };
}

// --- run ---

// The diagnostics a run would evaluate, chosen the way PADiagnostics._getDiagnostic chooses them: active, and on the table
// when one is passed, with or without a record. A record only narrows which rows each diagnostic evaluates.
export async function planRun(sdk, { diagnostics = [], table, record } = {}) {
  checkTable(table);
  if (record !== undefined && table === undefined) throw errUsage('--record needs --table, the table the record is on.');
  if (record !== undefined) checkSysId(record, '--record');
  const names = [...new Set(diagnostics.map(value => checkName(value, '--diagnostic')))];
  const chosen = [];
  for (const name of names) chosen.push(await resolveOne(sdk, 'pa_diagnostic', name, '--diagnostic', 'PA diagnostic', DIAG_FIELDS));
  for (const row of chosen) {
    if (raw(row.active) !== 'true') throw errUsage(`Diagnostic ${shown(row.name)} is inactive, so the platform would skip it. ${NOTHING}`);
    if (table && raw(row.table) !== table) throw errUsage(`Diagnostic ${shown(row.name)} checks ${raw(row.table)}, not ${table}, so the platform would skip it. ${NOTHING}`);
  }
  let target = null;
  if (record) {
    const [row] = await read(sdk, table, `sys_id=${record}`, 'sys_id', 1);
    if (!row) throw errUsage(`No readable ${table} record ${record}. ${NOTHING}`);
    if (raw(row.sys_id) !== record) throw malformed(`${table} returned ${raw(row.sys_id)} for ${record}`);
    target = { table, sys_id: record };
  }
  const query = ['active=true', table && `table=${table}`, chosen.length && `sys_idIN${chosen.map(row => raw(row.sys_id)).join(',')}`, 'ORDERBYname^ORDERBYsys_id'].filter(Boolean).join('^');
  const rows = await read(sdk, 'pa_diagnostic', query, DIAG_FIELDS, MAX_DIAGNOSTICS + 1);
  if (!rows.length) throw errUsage(`No active diagnostic checks ${table || 'any table'}. ${NOTHING}`);
  if (chosen.length && rows.some(row => !chosen.some(c => raw(c.sys_id) === raw(row.sys_id)))) throw malformed('pa_diagnostic returned a diagnostic that was not asked for');
  const scope = record ? `${table} record ${record}` : table ? `every ${table} record` : 'every record they check';
  return { diagnostics: rows.slice(0, MAX_DIAGNOSTICS).map(diagnostic), all: !chosen.length, table: table || null, record: target, scope };
}

export async function requireDiagnosticRole(sdk) {
  const rows = await sdk.listStrict('sys_user_has_role', new URLSearchParams({ sysparm_query: `user=javascript:gs.getUserID()^role.nameINadmin,${ROLE}`, sysparm_fields: 'sys_id', sysparm_limit: '1' }));
  if (!Array.isArray(rows)) throw malformed('sys_user_has_role did not return rows');
  if (!rows.length) throw errUsage(`Running diagnostics needs the ${ROLE} role, as the Execute Diagnostics actions do. ${NOTHING}`);
}

// Starts PADiagnosticsAjax.start, the Execute Diagnostic, Execute Diagnostics and Execute All actions' processor,
// follows its execution tracker, then reads the run it recorded and the messages it wrote.
export async function runDiagnostics(sdk, plan, options = {}) {
  await requireDiagnosticRole(sdk);
  const check = 'jsn pa diagnostics history';
  const params = { sysparm_scope: 'sn_pa_diagnostics', sysparm_ajax_processor_all: plan.all ? 'true' : 'false',
    sysparm_ajax_processor_sys_id: plan.all ? '' : plan.diagnostics.map(item => item.sys_id).join(','),
    sysparm_ajax_processor_table: plan.table || '', sysparm_ajax_processor_record_id: plan.record?.sys_id || '' };
  const started = await startRollbackWorker(sdk, params, { processor: 'sn_pa_diagnostics.PADiagnosticsAjax', noun: 'diagnostics run', check,
    refused: answer => /permission/i.test(answer || '') ? `The instance refused to start the diagnostics: ${answer}. ${NOTHING}` : null, ...options });
  const { progressId, status, message: trackerMessage, result, lost } = started;
  let outcome;
  try { outcome = JSON.parse(result || '{}') || {}; } catch { outcome = {}; }
  const id = String(outcome.url || '').match(/([0-9a-f]{32})\s*$/)?.[1];
  if (status !== 'successful' || !id) throw unsure(`The diagnostics run ended ${status}${trackerMessage ? ` (${trackerMessage})` : ''}${id ? '' : ' and named no run'}. Check ${check}.`, check);
  let run;
  try { run = await showExecution(sdk, id, { limit: 200 }); } catch (error) { throw lost(error); }
  return { ...plan, ran: true, progress_id: progressId, seconds: Number(outcome.timeTaken) || null, cancelled: outcome.cancelled === true, execution: run };
}

// --- mark ---

export async function planMark(sdk, ids, state) {
  if (!MESSAGE_STATES.includes(state)) throw errUsage(`--state must be ${MESSAGE_STATES.join(', ')}. ${NOTHING}`);
  const list = [...new Set(ids)];
  if (!list.length || list.length > 100) throw errUsage(`Name 1 to 100 messages. ${NOTHING}`);
  for (const id of list) checkSysId(id, '<message>');
  const rows = await read(sdk, 'pa_diagnostic_log', `sys_idIN${list.join(',')}^ORDERBYsys_id`, LOG_FIELDS, list.length + 1);
  const found = new Map(rows.map(row => [raw(row.sys_id), row]));
  if (rows.some(row => !list.includes(raw(row.sys_id)))) throw malformed('pa_diagnostic_log returned a message that was not asked for');
  const missing = list.filter(id => !found.has(id));
  if (missing.length) throw errUsage(`No readable diagnostic message ${missing.join(', ')}. ${NOTHING}`);
  const messages = list.map(id => message(found.get(id)));
  return { state, messages, changes: messages.filter(item => item.state !== state).map(item => item.sys_id) };
}

export async function applyMark(sdk, plan) {
  const done = [], failed = [];
  for (const id of plan.changes) {
    try {
      await sdk.update('pa_diagnostic_log', id, { state: plan.state }, { method: 'PATCH' });
      const [row] = await read(sdk, 'pa_diagnostic_log', `sys_id=${id}`, 'sys_id,state', 1);
      if (raw(row?.sys_id) !== id || raw(row?.state) !== plan.state) failed.push({ sys_id: id, error: `reads back as ${raw(row?.state) || 'nothing'}` });
      else done.push(id);
    } catch (error) {
      failed.push({ sys_id: id, error: error.message });
    }
  }
  return { ...plan, updated: done, failed, ok: !failed.length };
}

// --- human output ---

const label = { error: 'Error', warning: 'Warning', info: 'Information' };
const rec = r => r?.table ? `${r.table} ${r.name && r.name !== r.sys_id ? `"${r.name}" ` : ''}[${r.sys_id || 'the table'}]` : 'no record';

export function formatDiagnostics(data) {
  if (!data.diagnostics.length) return 'No diagnostics match.';
  return [...data.diagnostics.map(d => `${(label[d.severity] || d.severity || '?').padEnd(11)} ${String(d.findings).padStart(4)} open  ${d.name} (${d.table})${d.active ? '' : ' [inactive]'}  [${d.sys_id}]`),
    '', `${data.count} diagnostic(s), ${data.findings} open finding(s).`].join('\n');
}

export function formatDiagnostic(data) {
  const lines = [`${data.name} [${data.sys_id}]`, `${label[data.severity] || data.severity} on ${data.table}, ${data.active ? 'active' : 'inactive'}, ${data.advanced ? 'script' : data.log_when_empty ? 'flags when no record matches' : 'flags each matching record'}.`];
  if (data.description) lines.push('', data.description);
  if (data.solution) lines.push('', `Solution: ${data.solution}`);
  if (data.condition && !data.advanced) lines.push('', `Condition: ${data.condition}`);
  lines.push('', `Open findings: ${data.findings}`);
  for (const f of data.latest_findings) lines.push(`  ${rec(f.record)} since ${f.found} UTC`);
  return lines.join('\n');
}

export function formatFindings(data) {
  if (!data.findings.length) return 'No open findings match.';
  return data.findings.map(f => `${(label[f.severity] || '?').padEnd(11)} ${f.diagnostic?.name || '?'}: ${rec(f.record)}`).join('\n');
}

export function formatExecutions(data) {
  if (!data.executions.length) return 'PA diagnostics have never run here.';
  return data.executions.map(e => `${e.executed} UTC  ${(e.state || '?').padEnd(9)} ${e.diagnostics ?? '?'} diagnostic(s): ${e.errors ?? '?'} error(s), ${e.warnings ?? '?'} warning(s), ${e.information ?? '?'} information${e.record ? `  on ${e.record.table} ${e.record.sys_id || ''}` : ''}  [${e.sys_id}]`).join('\n');
}

export function formatExecution(data) {
  const lines = [`Run ${data.sys_id} at ${data.executed} UTC: ${data.state}, ${data.diagnostics ?? '?'} diagnostic(s), ${data.total ?? '?'} message(s) (${data.errors ?? '?'} error, ${data.warnings ?? '?'} warning, ${data.information ?? '?'} information)${data.record ? ` on ${data.record.table} ${data.record.sys_id || ''}` : ''}.`];
  for (const m of data.messages) lines.push(`  ${(label[m.severity] || '?').padEnd(11)} ${m.diagnostic?.name || '?'}: ${rec(m.record)} (${m.state})  [${m.sys_id}]`);
  if (data.pagination.has_more) lines.push(`  ... more: --offset ${data.pagination.next_offset}`);
  return lines.join('\n');
}

export function formatRun(data) {
  const head = `${data.all ? 'All active diagnostics' : `${data.diagnostics.length} diagnostic(s)`}${data.table ? ` on ${data.table}` : ''}, checking ${data.scope}`;
  if (!data.ran) return [`Preview: would run ${head}:`, ...data.diagnostics.map(d => `  ${d.name} (${d.table})`),
    'The run writes a message per problem record found, adds new findings and deletes findings no longer found for the diagnostics and record it checks.', NOTHING].join('\n');
  return `Ran ${head} in ${data.seconds ?? '?'}s${data.cancelled ? ' (cancelled)' : ''}.\n${formatExecution(data.execution)}`;
}

export function formatMark(data) {
  const name = data.state.replace(/_/g, ' ');
  if (!('updated' in data)) return [`Preview: would mark ${data.changes.length} of ${data.messages.length} message(s) ${name}:`, ...data.messages.map(m => `  ${m.diagnostic?.name || '?'}: ${rec(m.record)} is ${m.state}${data.changes.includes(m.sys_id) ? '' : ' (already)'}`), NOTHING].join('\n');
  return [`Marked ${data.updated.length} message(s) ${name}.`, ...data.failed.map(f => `  Not marked ${f.sys_id}: ${f.error}`)].join('\n');
}
