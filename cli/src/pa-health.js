// jsn pa health and jsn pa runs: Performance Analytics collection health, read-only.
// A job's runs are pa_job_logs (one per run, its state and run time), pa_job_run_stats (one per run, the error and
// warning codes, through pa_job_config, which names the job) and pa_indicator_source_run_stats (one per indicator
// source per run: start, end, records, scores, heap). Scores are pa_scores_l1, whose indicator column holds the
// indicator's integer id, not its sys_id. Nothing here runs, stops or changes a job.
import { errNotFound, errUsage } from './errors.js';

export const SYS_ID = /^[0-9a-f]{32}$/;
// Analytics Center's overview flags a job whose latest log is still collecting after an hour (AnalyticsOverviewUtils).
export const LONG_RUN_SECONDS = 3600;
// Days in one collection period, by pa_indicators.frequency; a score older than two periods is stale.
// Days between runs, by sysauto run_type; other run types (on demand, once, calendars) have no fixed period.
export const PERIOD_BY_RUN_TYPE = { daily: 1, weekly: 7, monthly: 31 };
export const PERIOD_DAYS = { 10: 1, 20: 7, 30: 14, 35: 28, 40: 31, 50: 62, 60: 92, 65: 92, 70: 183, 80: 366, 85: 366 };
const SOURCE_SCAN = 1000;
const MAX_JOBS = 500;
const MAX_LINKS = 2000;
const STATES = { ok: 'collected_ok', warning: 'collected_warning', error: 'collected_error' };
const JOB_FIELDS = 'sys_id,name,active,run_type';
const LOG_FIELDS = 'sys_id,job,state,run_time,completed,errors,warnings,sys_created_on';
const RUN_FIELDS = 'sys_id,job_config,job_config.job,job_config.no_of_indicators,job_config.no_of_indicator_sources,collection_state,node_name,errors,warnings,sys_created_on';
const SOURCE_FIELDS = 'sys_id,indicator_source,job_config,job_config.job,start_at,end_at,no_of_records_processed,l1_scores_count,l2_scores_count,total_count_distinct_scores,max_heap_memory,is_db_view,is_hsql';

export const raw = value => String((value && typeof value === 'object' ? value.value : value) ?? '');
export const shown = value => String((value && typeof value === 'object' ? value.display_value ?? value.value : value) ?? '');
const ref = value => raw(value) ? { sys_id: raw(value), name: shown(value) || raw(value) } : null;
const int = value => { const n = Number(raw(value)); return Number.isFinite(n) ? n : null; };
export const malformed = detail => Object.assign(new Error(`Malformed Performance Analytics response: ${detail}`), { code: 'malformed_response' });
// Raw glide_date_time values are UTC "YYYY-MM-DD HH:MM:SS"; a duration's raw value counts from 1970-01-01.
export const epoch = value => { const at = Date.parse(`${raw(value).replace(' ', 'T')}Z`); return Number.isNaN(at) ? null : at; };
const seconds = (start, end) => { const a = epoch(start), b = epoch(end); return a === null || b === null ? null : Math.max(0, Math.round((b - a) / 1000)); };
const codes = value => raw(value).replace(/^\[|\]$/g, '').split(',').map(code => code.trim()).filter(Boolean);

export async function read(sdk, table, query, fields, limit, offset = 0, opts) {
  const rows = await sdk.listStrict(table, new URLSearchParams({ sysparm_query: query, sysparm_fields: fields, sysparm_display_value: 'all', sysparm_limit: String(limit), sysparm_offset: String(offset) }), opts);
  if (!Array.isArray(rows) || rows.some(row => !row || typeof row !== 'object' || Array.isArray(row) || !SYS_ID.test(raw(row.sys_id)))) throw malformed(`expected ${table} rows with sys_ids`);
  return rows;
}

export function checkLimit(limit, max = 200) {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > max) throw errUsage(`--limit must be an integer from 1 to ${max}.`);
}
export function checkSince(days) {
  if (!Number.isSafeInteger(days) || days < 1 || days > 90) throw errUsage('--since must be a whole number of days from 1 to 90.');
}
export function checkName(value, flag) {
  if (typeof value !== 'string' || !value.trim() || /[\^\r\n]/.test(value)) throw errUsage(`${flag} must be a name or 32-character sys_id, with no ^ or line breaks.`);
  return value.trim();
}

// One record by sys_id or exact name; two of a name is refused rather than guessed.
export async function resolveOne(sdk, table, value, flag, what, fields = 'sys_id,name') {
  const id = checkName(value, flag);
  const bySysId = SYS_ID.test(id);
  const rows = await read(sdk, table, `${bySysId ? 'sys_id' : 'name'}=${id}^ORDERBYsys_id`, fields, 2);
  if (!rows.length) throw errNotFound(what, id);
  if (rows.length > 1) throw errUsage(`More than one ${what} is named ${id} (${rows.map(row => raw(row.sys_id)).join(', ')}). Pass a sys_id.`);
  if (bySysId ? raw(rows[0].sys_id) !== id : shown(rows[0].name).toLowerCase() !== id.toLowerCase()) throw malformed(`${table} returned ${raw(rows[0].sys_id)} for ${id}`);
  return rows[0];
}

function run(row) {
  return { sys_id: raw(row.sys_id), created: raw(row.sys_created_on), job: ref(row['job_config.job']), job_config: raw(row.job_config) || null,
    state: raw(row.collection_state).replace(/^collected_/, '') || null, errors: codes(row.errors), warnings: codes(row.warnings), node: raw(row.node_name) || null,
    indicators: int(row['job_config.no_of_indicators']), sources: int(row['job_config.no_of_indicator_sources']) };
}

function sourceRun(row) {
  return { sys_id: raw(row.sys_id), source: ref(row.indicator_source), job: ref(row['job_config.job']), job_config: raw(row.job_config) || null,
    start: raw(row.start_at) || null, end: raw(row.end_at) || null, seconds: seconds(row.start_at, row.end_at),
    records: int(row.no_of_records_processed), l1_scores: int(row.l1_scores_count), l2_scores: int(row.l2_scores_count), count_distinct_scores: int(row.total_count_distinct_scores),
    max_heap_mb: int(row.max_heap_memory), db_view: raw(row.is_db_view) === 'true', in_memory: raw(row.is_hsql) === 'true' };
}

const inWindow = days => `sys_created_on>=javascript:gs.daysAgoStart(${days})`;

export async function listRuns(sdk, { job, state, since = 7, limit = 20, offset = 0 } = {}) {
  checkSince(since); checkLimit(limit);
  if (!Number.isSafeInteger(offset) || offset < 0) throw errUsage('--offset must be a nonnegative integer.');
  if (state !== undefined && !STATES[state]) throw errUsage('--state must be ok, warning or error.');
  if (job !== undefined) checkName(job, '--job');
  const target = job === undefined ? null : await resolveOne(sdk, 'sysauto_pa', job, '--job', 'Performance Analytics job');
  const query = [inWindow(since), state && `collection_state=${STATES[state]}`, target && `job_config.job=${raw(target.sys_id)}`, 'ORDERBYDESCsys_created_on^ORDERBYsys_id'].filter(Boolean).join('^');
  const rows = await read(sdk, 'pa_job_run_stats', query, RUN_FIELDS, limit + 1, offset);
  const runs = rows.slice(0, limit).map(run);
  if (target && runs.some(item => item.job?.sys_id !== raw(target.sys_id))) throw malformed('pa_job_run_stats returned a run of another job');
  const more = rows.length > limit;
  return { since_days: since, ...(target ? { job: { sys_id: raw(target.sys_id), name: shown(target.name) } } : {}), ...(state ? { state } : {}), runs, count: runs.length,
    pagination: { limit, offset, has_more: more, next_offset: more ? offset + limit : null },
    ...(runs.length ? {} : { visibility: 'No readable runs in this window. ACLs can hide rows, so an empty page does not prove a job did not run.' }) };
}

export async function showRun(sdk, id) {
  if (typeof id !== 'string' || !SYS_ID.test(id)) throw errUsage('<run> must be the 32-character sys_id of a pa_job_run_stats row, from jsn pa runs list.');
  const rows = await read(sdk, 'pa_job_run_stats', `sys_id=${id}`, RUN_FIELDS, 1);
  if (!rows.length) throw errNotFound('Performance Analytics run', id);
  if (raw(rows[0].sys_id) !== id) throw malformed(`pa_job_run_stats returned ${raw(rows[0].sys_id)} for ${id}`);
  const data = run(rows[0]);
  if (!data.job_config) return { ...data, source_runs: [], source_runs_more: false };
  const sources = await read(sdk, 'pa_indicator_source_run_stats', `job_config=${data.job_config}^ORDERBYstart_at^ORDERBYsys_id`, SOURCE_FIELDS, 201);
  if (sources.some(row => raw(row.job_config) !== data.job_config)) throw malformed('pa_indicator_source_run_stats returned a source run of another run');
  return { ...data, source_runs: sources.slice(0, 200).map(sourceRun), source_runs_more: sources.length > 200 };
}

// Ranks source runs by how long they took; the table has no duration column, so the latest SOURCE_SCAN rows are ranked here.
export async function rankSourceRuns(sdk, { source, since = 7, limit = 20 } = {}) {
  checkSince(since); checkLimit(limit);
  const target = source === undefined ? null : await resolveOne(sdk, 'pa_cubes', source, '--source', 'indicator source');
  const query = [inWindow(since), target && `indicator_source=${raw(target.sys_id)}`, 'ORDERBYDESCsys_created_on^ORDERBYsys_id'].filter(Boolean).join('^');
  const rows = await read(sdk, 'pa_indicator_source_run_stats', query, SOURCE_FIELDS, SOURCE_SCAN + 1);
  const all = rows.slice(0, SOURCE_SCAN).map(sourceRun);
  if (target && all.some(item => item.source?.sys_id !== raw(target.sys_id))) throw malformed('pa_indicator_source_run_stats returned a run of another source');
  const ranked = all.filter(item => item.seconds !== null).sort((a, b) => b.seconds - a.seconds || a.sys_id.localeCompare(b.sys_id));
  return { since_days: since, ...(target ? { source: { sys_id: raw(target.sys_id), name: shown(target.name) } } : {}), considered: all.length, scan_truncated: rows.length > SOURCE_SCAN,
    source_runs: ranked.slice(0, limit), count: Math.min(limit, ranked.length) };
}

// --- health ---

async function count(sdk, table, query = '') {
  try { return { count: await sdk.aggregateCount(table, query, { strict: true }) }; }
  catch (error) { if ([400, 403, 404].includes(error.status)) return { count: null, not_read: `${table}: ${error.status === 403 ? 'not readable by this user' : 'not on this instance'}` }; throw error; }
}

async function latestLogs(sdk, since) {
  const rows = await read(sdk, 'pa_job_logs', `${inWindow(since)}^ORDERBYDESCsys_created_on^ORDERBYsys_id`, LOG_FIELDS, MAX_LINKS + 1);
  const latest = new Map();
  for (const row of rows.slice(0, MAX_LINKS)) if (!latest.has(raw(row.job))) latest.set(raw(row.job), row);
  const collecting = rows.slice(0, MAX_LINKS).filter(row => raw(row.state) === 'collecting');
  return { latest, collecting, truncated: rows.length > MAX_LINKS };
}

// Each job's last log ever, so a job with nothing in the window says when it last ran, or that it never has.
// A grouped Stats API reply is an array of groups (empty when nothing matched); anything else is malformed.
export function groupsOf(payload, table) {
  const groups = Array.isArray(payload) ? payload : payload?.groups;
  if (!Array.isArray(groups)) throw malformed(`${table} stats had no groups`);
  return groups;
}

async function lastRunEver(sdk) {
  const groups = groupsOf(await sdk.aggregate('pa_job_logs', { groupBy: ['job'], maximumFields: ['sys_created_on'] }), 'pa_job_logs');
  return new Map(groups.map(group => [String(group?.groupby_fields?.find(field => field.field === 'job')?.value ?? ''), String(group?.stats?.max?.sys_created_on ?? '')]));
}

function logItem(job, row, now) {
  const runTime = epoch(row.run_time);
  const started = epoch(row.sys_created_on);
  // A collecting log's run_time is written when it ends, so a running job's age is counted from its start.
  const elapsed = raw(row.state) === 'collecting' && started !== null ? Math.floor((now - started) / 1000) : runTime === null ? null : Math.floor(runTime / 1000);
  return { job: { sys_id: raw(job.sys_id), name: shown(job.name) }, log: raw(row.sys_id), started: raw(row.sys_created_on), state: raw(row.state).replace(/^collected_/, ''),
    seconds: elapsed, errors: int(row.errors), warnings: int(row.warnings) };
}

// On-demand and run-once jobs are not expected to keep scores current, so only scheduled jobs' indicators are judged.
const UNSCHEDULED = new Set(['on_demand', 'once']);
async function scoreAges(sdk, now) {
  const links = await read(sdk, 'pa_job_indicators', 'active=true^job.active=true^ORDERBYsys_id', 'sys_id,indicator,indicator.id,indicator.type,indicator.frequency,job,job.run_type', MAX_LINKS + 1);
  const indicators = new Map(), dangling = [];
  for (const row of links.slice(0, MAX_LINKS)) {
    const id = raw(row.indicator);
    const job = { sys_id: raw(row.job), name: shown(row.job) };
    // A link with no indicator, or whose indicator has no id, points at one that was deleted or that this user cannot read.
    if (!SYS_ID.test(id) || !raw(row['indicator.id'])) { dangling.push({ link: raw(row.sys_id), indicator: SYS_ID.test(id) ? id : null, job }); continue; }
    // Only automated indicators (type 1) have collected scores; formula indicators are computed when read.
    if (UNSCHEDULED.has(raw(row['job.run_type'])) || raw(row['indicator.type']) !== '1') continue;
    const entry = indicators.get(id) || { sys_id: id, name: shown(row.indicator), id: raw(row['indicator.id']), frequency: raw(row['indicator.frequency']), jobs: [] };
    entry.jobs.push(job);
    indicators.set(id, entry);
  }
  const groups = groupsOf(await sdk.aggregate('pa_scores_l1', { groupBy: ['indicator'], maximumFields: ['start_at'] }), 'pa_scores_l1');
  // pa_scores_l1.indicator holds the indicator's integer id, not its sys_id.
  const latest = new Map(groups.map(group => [String(group?.groupby_fields?.find(field => field.field === 'indicator')?.value ?? ''), String(group?.stats?.max?.start_at ?? '')]));
  const today = Math.floor(now / 86400000);
  const stale = [], missing = [];
  for (const item of indicators.values()) {
    const days = PERIOD_DAYS[item.frequency];
    const last = latest.get(item.id);
    if (!last) { missing.push({ ...item, latest_score: null }); continue; }
    const at = /^\d{8}$/.test(last) ? Date.UTC(+last.slice(0, 4), +last.slice(4, 6) - 1, +last.slice(6, 8)) / 86400000 : null;
    if (at === null) throw malformed(`pa_scores_l1 gave an unreadable latest date ${last}`);
    const age = today - at;
    if (days && age > 2 * days) stale.push({ ...item, latest_score: `${last.slice(0, 4)}-${last.slice(4, 6)}-${last.slice(6, 8)}`, age_days: age, period_days: days });
  }
  const order = (a, b) => (b.age_days ?? 0) - (a.age_days ?? 0) || a.name.localeCompare(b.name);
  return { checked: indicators.size, links_truncated: links.length > MAX_LINKS, stale: stale.sort(order), missing: missing.sort(order), dangling };
}

async function lastDiagnostics(sdk) {
  try {
    const [row] = await read(sdk, 'pa_diagnostic_execution', 'ORDERBYDESCexecution_date^ORDERBYsys_id', 'sys_id,execution_date,state,record_table,diagnostics_executed,error_messages,warning_messages,information_messages,total_messages', 1);
    return row ? { sys_id: raw(row.sys_id), executed: raw(row.execution_date), state: raw(row.state), record_table: raw(row.record_table) || null,
      diagnostics: int(row.diagnostics_executed), errors: int(row.error_messages), warnings: int(row.warning_messages), information: int(row.information_messages), total: int(row.total_messages) } : null;
  } catch (error) {
    if ([400, 403, 404].includes(error.status)) return { not_read: error.status === 403 ? 'pa_diagnostic_execution is not readable by this user' : 'PA diagnostics (com.snc.pa.diagnostics) is not on this instance' };
    throw error;
  }
}

export async function readHealth(sdk, { since = 7, limit = 10 } = {}) {
  checkSince(since); checkLimit(limit, 100);
  // Ages are measured on the instance's clock, from its reply's Date header, so a skewed local clock cannot age a job.
  const clock = {};
  const jobRows = await read(sdk, 'sysauto_pa', 'active=true^ORDERBYname^ORDERBYsys_id', JOB_FIELDS, MAX_JOBS + 1, 0, { responseClock: clock });
  const now = Date.parse(clock.date || '') || Date.now();
  if (jobRows.length > MAX_JOBS) throw errUsage(`More than ${MAX_JOBS} active Performance Analytics jobs; health was not computed.`);
  const jobs = new Map(jobRows.map(row => [raw(row.sys_id), row]));
  const logs = await latestLogs(sdk, since);
  const ever = await lastRunEver(sdk);
  const windowStart = now - since * 86400000;
  const failing = [], warning = [], long = [], quiet = [], notDue = [], unread = [];
  for (const [id, job] of jobs) {
    const row = logs.latest.get(id);
    if (!row) {
      const item = { job: { sys_id: id, name: shown(job.name) }, run_type: raw(job.run_type), last_run: ever.get(id) || null };
      const last = epoch(item.last_run);
      // Its latest log is past the newest MAX_LINKS read, so it ran in the window but its state was not read.
      if (last !== null && last >= windowStart) unread.push(item);
      // A job runs on a schedule only for these run types; one whose period is longer than the window is not due.
      else if (PERIOD_BY_RUN_TYPE[item.run_type] && since >= PERIOD_BY_RUN_TYPE[item.run_type]) quiet.push(item);
      else notDue.push(item);
      continue;
    }
    const item = logItem(job, row, now);
    if (item.state === 'error') failing.push(item);
    else if (item.state === 'warning') warning.push(item);
    else if (item.state === 'collecting' && item.seconds !== null && item.seconds >= LONG_RUN_SECONDS) long.push(item);
  }
  // Collecting now: logs still collecting, wherever the job stands, plus the in-memory collections pa_active_jobs lists.
  const running = logs.collecting.map(row => logItem(jobs.get(raw(row.job)) || { sys_id: row.job, name: row.job }, row, now));
  let active = [], activeNotRead = null;
  try { active = await read(sdk, 'pa_active_jobs', 'ORDERBYsys_created_on', 'sys_id,job_id,sys_created_on', 51); }
  catch (error) { if (![400, 403, 404].includes(error.status)) throw error; activeNotRead = `pa_active_jobs: ${error.status === 403 ? 'not readable by this user' : 'not on this instance'}`; }
  const sources = await rankSourceRuns(sdk, { since, limit });
  const scores = await scoreAges(sdk, now);
  const diagnostics = await lastDiagnostics(sdk);
  const cache = { cached_score_sets: await count(sdk, 'pa_cached_scores'), single_score_rows: await count(sdk, 'pa_dm_single_score_cache') };
  const top = list => ({ items: list.slice(0, limit), count: list.length });
  const flagged = failing.length + warning.length + long.length + quiet.length + scores.stale.length + scores.missing.length + scores.dangling.length;
  const partial = logs.truncated || scores.links_truncated;
  return { since_days: since, active_jobs: jobs.size, logs_truncated: logs.truncated, partial,
    ...(jobs.size ? {} : { visibility: 'No readable active Performance Analytics jobs. ACLs can hide rows, so this does not show that collection is healthy.' }),
    jobs: { failing: top(failing), warning: top(warning), long_running: top(long), running_now: { items: running.slice(0, limit), count: running.length, active_job_rows: active.slice(0, 50).map(row => ({ sys_id: raw(row.sys_id), job_id: raw(row.job_id), job: shown(jobs.get(raw(row.job_id))?.name) || null, since: raw(row.sys_created_on) })), active_job_rows_more: active.length > 50, ...(activeNotRead ? { not_read: activeNotRead } : {}) },
      not_run_in_window: top(quiet), not_due_in_window: notDue.length, latest_run_not_read: top(unread) },
    slowest_sources: { items: sources.source_runs, considered: sources.considered, scan_truncated: sources.scan_truncated },
    scores: { indicators_checked: scores.checked, links_truncated: scores.links_truncated, stale: top(scores.stale), never_scored: top(scores.missing), missing_indicators: top(scores.dangling) },
    diagnostics, cache: { cached_score_sets: cache.cached_score_sets.count, single_score_rows: cache.single_score_rows.count, ...(cache.cached_score_sets.not_read || cache.single_score_rows.not_read ? { not_read: [cache.cached_score_sets.not_read, cache.single_score_rows.not_read].filter(Boolean) } : {}) },
    flagged };
}

// --- human output ---

const dur = s => s === null || s === undefined ? '?' : s >= 3600 ? `${Math.floor(s / 3600)}h ${Math.floor(s % 3600 / 60)}m` : s >= 60 ? `${Math.floor(s / 60)}m ${s % 60}s` : `${s}s`;
const more = (part, what) => part.count > part.items.length ? `  ... ${part.count - part.items.length} more ${what}` : null;

export function formatHealth(data) {
  if (data.visibility) return data.visibility;
  const lines = [`Performance Analytics health, last ${data.since_days} day(s): ${data.active_jobs} active job(s), ${data.flagged} finding(s)${data.partial ? ', partial' : ''}.`];
  if (data.logs_truncated) lines.push(`Only the newest ${MAX_LINKS} job logs in the window were read; ${data.jobs.latest_run_not_read.count} job(s) ran but their latest state was not read. Use a shorter --since.`);
  if (data.scores.links_truncated) lines.push(`Only the first ${MAX_LINKS} indicator links of active jobs were judged for stale scores.`);
  const section = (title, part, line, what) => {
    lines.push('', `${title}: ${part.count}`);
    for (const item of part.items) lines.push(`  ${line(item)}`);
    const tail = more(part, what); if (tail) lines.push(tail);
  };
  section('Jobs whose latest run ended in error', data.jobs.failing, i => `${i.job.name}: ${i.errors ?? '?'} error(s), started ${i.started} UTC [log ${i.log}]`, 'jobs');
  section('Jobs whose latest run ended with warnings', data.jobs.warning, i => `${i.job.name}: ${i.warnings ?? '?'} warning(s), started ${i.started} UTC [log ${i.log}]`, 'jobs');
  section('Jobs collecting for an hour or more', data.jobs.long_running, i => `${i.job.name}: ${dur(i.seconds)} since ${i.started} UTC`, 'jobs');
  section('Collecting now', data.jobs.running_now, i => `${i.job.name}: ${dur(i.seconds)} since ${i.started} UTC`, 'collections');
  section('Scheduled jobs with no run in the window', data.jobs.not_run_in_window, i => `${i.job.name} (${i.run_type}): ${i.last_run ? `last ran ${i.last_run} UTC` : 'never ran'}`, 'jobs');
  if (data.jobs.running_now.not_read) lines.push(`  (${data.jobs.running_now.not_read})`);
  lines.push('', `Slowest source runs (of ${data.slowest_sources.considered}${data.slowest_sources.scan_truncated ? ', the latest only' : ''}):`);
  for (const s of data.slowest_sources.items) lines.push(`  ${s.source?.name || '?'}: ${dur(s.seconds)}, ${s.records ?? '?'} record(s), in ${s.job?.name || '?'} at ${s.start} UTC`);
  section('Indicators whose latest score is older than two collection periods', data.scores.stale, i => `${i.name}: latest ${i.latest_score} (${i.age_days} days; collected every ${i.period_days} day(s))`, 'indicators');
  section('Indicators collected by a scheduled job that have no score', data.scores.never_scored, i => `${i.name} (in ${i.jobs.map(j => j.name).join(', ')})`, 'indicators');
  section('Job links to an indicator that is deleted or not readable', data.scores.missing_indicators, i => `${i.job.name} links indicator ${i.indicator} [pa_job_indicators ${i.link}]`, 'links');
  const d = data.diagnostics;
  lines.push('', !d ? 'PA diagnostics: never run.' : d.not_read ? `PA diagnostics: ${d.not_read}.` : `PA diagnostics, last run ${d.executed} UTC (${d.state}): ${d.errors} error(s), ${d.warnings} warning(s), ${d.information} information message(s).`);
  lines.push(`Score cache: ${data.cache.cached_score_sets ?? '?'} cached score set(s), ${data.cache.single_score_rows ?? '?'} single-score row(s).`);
  return lines.join('\n');
}

export function formatRuns(data) {
  if (!data.runs.length) return data.visibility;
  return data.runs.map(r => `${r.created} UTC  ${(r.state || '?').padEnd(9)} ${r.job?.name || '?'}  ${r.indicators ?? '?'} indicator(s)${r.errors.length ? `  errors: ${r.errors.join(', ')}` : ''}${r.warnings.length ? `  warnings: ${r.warnings.join(', ')}` : ''}  [${r.sys_id}]`).join('\n');
}

export function formatRun(data) {
  const lines = [`${data.job?.name || 'Unknown job'}: ${data.state || '?'} at ${data.created} UTC on ${data.node || '?'}, ${data.indicators ?? '?'} indicator(s) from ${data.sources ?? '?'} source(s).`];
  if (data.errors.length) lines.push(`Errors: ${data.errors.join(', ')}`);
  if (data.warnings.length) lines.push(`Warnings: ${data.warnings.join(', ')}`);
  lines.push('', `Source runs: ${data.source_runs.length}${data.source_runs_more ? ' (first 200)' : ''}`);
  for (const s of data.source_runs) lines.push(`  ${s.source?.name || '?'}: ${dur(s.seconds)}, ${s.records ?? '?'} record(s), ${s.l1_scores ?? '?'} score(s)${s.l2_scores ? ` + ${s.l2_scores} second-level` : ''}, heap ${s.max_heap_mb ?? '?'} MB${s.db_view ? ', database view' : ''}`);
  return lines.join('\n');
}

export function formatSourceRuns(data) {
  const head = `Slowest of ${data.considered} source run(s) in the last ${data.since_days} day(s)${data.scan_truncated ? ' (the latest only)' : ''}:`;
  return [head, ...data.source_runs.map(s => `  ${dur(s.seconds).padStart(8)}  ${s.source?.name || '?'}  ${s.records ?? '?'} record(s)  ${s.job?.name || '?'}  ${s.start} UTC  [${s.sys_id}]`)].join('\n');
}
