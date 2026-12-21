// jsn pa audit: Performance Analytics configuration that will not collect, or collects nothing useful. Bounded Table API
// reads of indicators, sources, breakdown links and mappings, jobs and their logs, plus one Stats API read of the
// latest score date per indicator (pa_scores_l1 keys indicators by their integer id). A check whose reads were cut
// by a bound says so instead of reporting a clean result.
import { errUsage } from './errors.js';
import { CHOICES, SYS_ID, ancestry, choice, formulaRefs, malformed, raw, read, shown } from './pa-core.js';

const LIMIT = 5000;
const PERIOD_DAYS = { 10: 1, 20: 7, 30: 14, 35: 28, 40: 31, 50: 62, 60: 92, 65: 92, 70: 183, 80: 366, 85: 366 };
export const CHECKS = ['uncollected', 'failed-jobs', 'unmapped-breakdowns', 'broken-formulas', 'stale-scores'];

async function all(sdk, table, query, fields) {
  const rows = await read(sdk, table, query, `sys_id,${fields}`, LIMIT + 1);
  return { rows: rows.slice(0, LIMIT), partial: rows.length > LIMIT };
}

const day = date => date.toISOString().slice(0, 10).replaceAll('-', '');

export async function auditPa(sdk, { days = 7, periods = 3, now = new Date() } = {}) {
  if (!Number.isSafeInteger(days) || days < 1 || days > 90) throw errUsage('--days must be an integer from 1 to 90.');
  if (!Number.isSafeInteger(periods) || periods < 1 || periods > 100) throw errUsage('--periods must be an integer from 1 to 100.');
  const inds = await all(sdk, 'pa_indicators', 'ORDERBYname', 'name,type,frequency,cube,formula,id');
  const jobs = await all(sdk, 'sysauto_pa', '', 'name,active,collect');
  const links = await all(sdk, 'pa_job_indicators', '', 'indicator,job,active');
  const bdLinks = await all(sdk, 'pa_indicator_breakdowns', '', 'indicator,breakdown');
  const bds = await all(sdk, 'pa_breakdowns', '', 'name,type');
  const maps = await all(sdk, 'pa_breakdown_mappings', '', 'breakdown,facts_table');
  const cubes = await all(sdk, 'pa_cubes', '', 'name,facts_table');
  const since = new Date(now.getTime() - days * 86400000).toISOString().slice(0, 19).replace('T', ' ');
  const logs = await all(sdk, 'pa_job_logs', `sys_created_on>=${since}^ORDERBYDESCsys_created_on`, 'job,state,sys_created_on,errors');

  const byId = new Map(inds.rows.map(row => [raw(row.sys_id), row]));
  const activeJobs = new Map(jobs.rows.filter(job => raw(job.active) === 'true').map(job => [raw(job.sys_id), job]));
  const collected = new Set(links.rows.filter(link => raw(link.active) !== 'false' && activeJobs.has(raw(link.job))).map(link => raw(link.indicator)));
  const automated = inds.rows.filter(row => raw(row.type) === '1');
  const ind = row => ({ sys_id: raw(row.sys_id), name: shown(row.name) });
  const findings = {};

  const jobName = new Map(jobs.rows.map(job => [raw(job.sys_id), shown(job.name)]));
  findings.uncollected = { partial: inds.partial || jobs.partial || links.partial, items: automated.filter(row => !collected.has(raw(row.sys_id))).map(row => ({ ...ind(row), frequency: choice(CHOICES.frequency, row.frequency),
    inactive_jobs: [...new Set(links.rows.filter(link => raw(link.indicator) === raw(row.sys_id)).map(link => jobName.get(raw(link.job)) || raw(link.job)))] })) };

  const latest = new Map();
  for (const log of logs.rows) if (!latest.has(raw(log.job))) latest.set(raw(log.job), log);
  findings['failed-jobs'] = { partial: logs.partial || jobs.partial, items: [...latest].filter(([id, log]) => activeJobs.has(id) && (raw(log.state) === 'collected_error' || Number(raw(log.errors)) > 0))
    .map(([id, log]) => ({ sys_id: id, name: shown(activeJobs.get(id).name), log: raw(log.sys_id), state: choice(CHOICES.log_state, log.state), errors: Number(raw(log.errors)) || 0, started: raw(log.sys_created_on) })) };

  const tableOf = new Map(cubes.rows.map(cube => [raw(cube.sys_id), raw(cube.facts_table)]));
  const bdType = new Map(bds.rows.map(bd => [raw(bd.sys_id), raw(bd.type)]));
  const mapped = new Set(maps.rows.map(map => `${raw(map.breakdown)}|${raw(map.facts_table)}`));
  const chains = await ancestry(sdk, [...new Set(automated.map(row => tableOf.get(raw(row.cube))))]);
  findings['unmapped-breakdowns'] = { partial: inds.partial || bdLinks.partial || bds.partial || maps.partial || cubes.partial, items: bdLinks.rows.flatMap(link => {
    const row = byId.get(raw(link.indicator));
    const table = row && raw(row.type) === '1' ? tableOf.get(raw(row.cube)) : null;
    // External breakdowns are fed by API, so only automated and manual breakdowns need a mapping.
    if (!table || bdType.get(raw(link.breakdown)) === '3' || chains.get(table).some(up => mapped.has(`${raw(link.breakdown)}|${up}`))) return [];
    return [{ indicator: ind(row), breakdown: { sys_id: raw(link.breakdown), name: shown(link.breakdown) || null, exists: bdType.has(raw(link.breakdown)) }, facts_table: table }];
  }) };

  findings['broken-formulas'] = { partial: inds.partial, items: inds.rows.filter(row => raw(row.type) === '2').flatMap(row => {
    const refs = formulaRefs(raw(row.formula));
    const missing = [...new Set(refs.filter(r => !SYS_ID.test(r) || !byId.has(r)))];
    if (!raw(row.formula).trim()) return [{ ...ind(row), problem: 'empty formula', missing: [] }];
    return missing.length ? [{ ...ind(row), problem: 'references indicators that do not exist', missing }] : [];
  }) };

  const stats = await sdk.aggregate('pa_scores_l1', { query: 'breakdownISEMPTY', groupBy: ['indicator'], maximumFields: ['start_at'], count: false });
  // With no score rows the Stats API answers an empty list, which sdk.aggregate passes through bare.
  const groups = Array.isArray(stats) ? stats : stats?.groups;
  if (!Array.isArray(groups)) throw malformed('the Stats API returned no groups for pa_scores_l1');
  const lastScore = new Map(groups.map(group => [String(group?.groupby_fields?.[0]?.value ?? ''), String(group?.stats?.max?.start_at ?? '')]));
  findings['stale-scores'] = { partial: inds.partial || jobs.partial || links.partial, items: automated.filter(row => collected.has(raw(row.sys_id))).flatMap(row => {
    const last = lastScore.get(raw(row.id)) || null;
    const due = day(new Date(now.getTime() - (PERIOD_DAYS[raw(row.frequency)] ?? 1) * periods * 86400000));
    return !last || last < due ? [{ ...ind(row), frequency: choice(CHOICES.frequency, row.frequency), last_score: last ? `${last.slice(0, 4)}-${last.slice(4, 6)}-${last.slice(6, 8)}` : null }] : [];
  }) };

  const counts = Object.fromEntries(CHECKS.map(check => [check, findings[check].items.length]));
  return { checked: { indicators: inds.rows.length, jobs: jobs.rows.length, active_jobs: activeJobs.size, logs_since: since, periods }, counts, findings,
    ...(CHECKS.some(check => findings[check].partial) ? { warnings: [`More than ${LIMIT} rows in a table read; checks marked partial may miss findings.`] } : {}) };
}
