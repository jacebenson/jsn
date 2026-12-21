import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createYamlWorkflowMock, failure, json } from './helpers/yaml-workflow-mock.js';
import { formatHealth, formatRun } from '../src/pa-health.js';

const id = c => c.repeat(32);
const JOB_A = id('a'), JOB_B = id('b'), JOB_C = id('c'), JOB_D = id('d'), JOB_E = 'e'.repeat(31) + 'a', JOB_F = 'f'.repeat(31) + 'a';
const IND_X = id('1'), IND_Y = id('2'), IND_GONE = id('3'), SOURCE = id('4'), CONFIG = id('5'), RUN = id('6'), OTHER = id('7');
const NOW = Date.parse('2026-12-21T12:00:00Z');
const job = (sys_id, name, run_type = 'daily') => ({ sys_id, name, active: 'true', run_type });
const log = (sys_id, jobId, state, created, more = {}) => ({ sys_id, job: { value: jobId, display_value: jobId }, state, run_time: '1970-01-01 00:00:20', completed: created, errors: '0', warnings: '0', sys_created_on: created, ...more });
const sourceRun = (sys_id, start, end, more = {}) => ({ sys_id, indicator_source: { value: SOURCE, display_value: 'Incidents.Open' }, job_config: CONFIG, 'job_config.job': { value: JOB_A, display_value: 'Daily A' },
  start_at: start, end_at: end, no_of_records_processed: '56', l1_scores_count: '25', l2_scores_count: '93', total_count_distinct_scores: '0', max_heap_memory: '819', is_db_view: 'false', is_hsql: 'true', ...more });

// Only exact field=value terms filter; window and ordering terms are recorded and checked by the tests.
const exact = (rows, query) => rows.filter(row => query.split('^').every(term => {
  const m = term.match(/^([a-z_.]+)=([^=]*)$/);
  if (!m || m[2].startsWith('javascript:')) return true;
  const value = row[m[1]];
  return String(value && typeof value === 'object' ? value.value : value) === m[2];
}));

async function world(t) {
  const s = { tables: {
    sysauto_pa: [job(JOB_A, 'Daily A'), job(JOB_B, 'Daily B'), job(JOB_C, 'Daily C'), job(JOB_D, 'Backfill D', 'on_demand'), job(JOB_E, 'Weekly E', 'weekly'), job(JOB_F, 'Hourly F')],
    pa_job_logs: [log(id('e'), JOB_A, 'collected_error', '2026-12-21 08:00:00', { errors: '2' }), log(id('f'), JOB_A, 'collected_ok', '2026-12-20 08:00:00'),
      log(id('8'), JOB_B, 'collecting', '2026-12-21 09:00:00')],
    pa_active_jobs: [],
    pa_job_indicators: [
      { sys_id: id('9'), indicator: { value: IND_X, display_value: 'Open incidents' }, 'indicator.id': '7', 'indicator.type': '1', 'indicator.frequency': '10', job: { value: JOB_A, display_value: 'Daily A' }, 'job.run_type': 'daily', active: 'true', 'job.active': 'true' },
      { sys_id: id('0'), indicator: { value: IND_Y, display_value: 'Closed incidents' }, 'indicator.id': '8', 'indicator.type': '1', 'indicator.frequency': '10', job: { value: JOB_B, display_value: 'Daily B' }, 'job.run_type': 'daily', active: 'true', 'job.active': 'true' },
      // A formula indicator and an on-demand job's indicator have no collected scores to judge.
      { sys_id: id('e').replace(/e$/, 'f'), indicator: { value: id('b').replace(/b$/, 'c'), display_value: 'Ratio' }, 'indicator.id': '9', 'indicator.type': '2', 'indicator.frequency': '10', job: { value: JOB_A, display_value: 'Daily A' }, 'job.run_type': 'daily', active: 'true', 'job.active': 'true' },
      { sys_id: id('f').replace(/f$/, 'a'), indicator: { value: id('c').replace(/c$/, 'b'), display_value: 'Backfill' }, 'indicator.id': '10', 'indicator.type': '1', 'indicator.frequency': '10', job: { value: JOB_D, display_value: 'Backfill D' }, 'job.run_type': 'on_demand', active: 'true', 'job.active': 'true' },
      { sys_id: id('a').replace(/a$/, 'b'), indicator: { value: IND_GONE, display_value: '' }, 'indicator.id': '', job: { value: JOB_A, display_value: 'Daily A' }, 'job.run_type': 'daily', active: 'true', 'job.active': 'true' }],
    pa_indicator_source_run_stats: [sourceRun(id('c').replace(/c$/, 'd'), '2026-12-21 08:00:00', '2026-12-21 08:00:05'), sourceRun(id('d').replace(/d$/, 'e'), '2026-12-21 08:01:00', '2026-12-21 08:02:30')],
    pa_job_run_stats: [{ sys_id: RUN, job_config: CONFIG, 'job_config.job': { value: JOB_A, display_value: 'Daily A' }, 'job_config.no_of_indicators': '21', 'job_config.no_of_indicator_sources': '14',
      collection_state: 'collected_error', node_name: 'node1', errors: '[ERROR_INVALID_CONFIG]', warnings: '[]', sys_created_on: '2026-12-21 08:00:16' }],
    pa_diagnostic_execution: [{ sys_id: id('f').replace(/f$/, '0'), execution_date: '2026-12-20 23:00:00', state: 'completed', diagnostics_executed: '41', error_messages: '6', warning_messages: '139', information_messages: '168', total_messages: '313' }],
    pa_cubes: [{ sys_id: SOURCE, name: 'Incidents.Open' }],
  }, fail: {} };
  const mock = await createYamlWorkflowMock(t, { route: req => {
    const [, kind, table] = req.pathname.match(/^\/api\/now\/(table|stats)\/([a-z_0-9]+)$/) || [];
    if (!table || !(table in s.tables) && kind === 'table') return undefined;
    if (s.fail[table]) return s.fail[table];
    if (kind === 'stats') {
      if (s.ungrouped === table) return json({ result: { stats: { count: '3' } } });
      if (table === 'pa_job_logs') return json({ result: [{ stats: { max: { sys_created_on: '2026-12-21 08:00:00' } }, groupby_fields: [{ field: 'job', value: JOB_A }] }, { stats: { max: { sys_created_on: '2026-12-21 06:00:00' } }, groupby_fields: [{ field: 'job', value: JOB_F }] }] });
      if (table === 'pa_scores_l1') return json({ result: [{ stats: { max: { start_at: '20261211' } }, groupby_fields: [{ field: 'indicator', value: '7' }] }] });
      return json({ result: { stats: { count: table === 'pa_cached_scores' ? '6' : '0' } } });
    }
    const rows = s.unfiltered === table ? s.tables[table] : exact(s.tables[table], req.query);
    return json({ result: rows.slice(0, Number(req.searchParams.get('sysparm_limit')) || undefined) }, { headers: { Date: new Date(NOW).toUTCString() } });
  } });
  return { s, mock, run: (...args) => mock.run(['pa', ...args]) };
}

test('pa health flags failing, long-running and idle scheduled jobs, stale, unscored and dangling indicators, and reads only', async t => {
  const { s, mock, run } = await world(t);
  const out = await run('health', '--since', '3', '--limit', '5');
  assert.equal(out.exit, 0, out.stdout + out.stderr);
  const d = out.data;
  // A failed latest run is flagged; an older good run does not hide it; an on-demand job that never ran is not a finding.
  assert.deepEqual(d.jobs.failing.items.map(i => [i.job.sys_id, i.errors, i.log]), [[JOB_A, 2, id('e')]]);
  // A still-collecting latest log counts from its start on the instance's clock: three hours, so it is long-running.
  assert.deepEqual(d.jobs.long_running.items.map(i => [i.job.sys_id, i.seconds]), [[JOB_B, 10800]]);
  assert.deepEqual(d.jobs.not_run_in_window.items.map(i => [i.job.sys_id, i.last_run]), [[JOB_C, null]]);
  // A weekly job is not due in a three-day window; a job whose latest log fell past the rows read ran, so it is not idle.
  assert.equal(d.jobs.not_due_in_window, 2);
  assert.deepEqual(d.jobs.latest_run_not_read.items.map(i => i.job.sys_id), [JOB_F]);
  assert.deepEqual(d.slowest_sources.items.map(i => i.seconds), [90, 5]);
  // The score's indicator column holds the integer id, so X (id 7, ten days old, daily) is stale and Y (id 8) has none.
  assert.deepEqual(d.scores.stale.items.map(i => [i.sys_id, i.latest_score, i.age_days]), [[IND_X, '2026-12-11', 10]]);
  assert.deepEqual(d.scores.never_scored.items.map(i => i.sys_id), [IND_Y]);
  assert.deepEqual(d.scores.missing_indicators.items.map(i => i.indicator), [IND_GONE]);
  assert.deepEqual([d.diagnostics.errors, d.cache.cached_score_sets, d.flagged], [6, 6, 6]);
  assert.match(mock.requestsTo('GET', '/api/now/table/pa_job_logs')[0].query, /^sys_created_on>=javascript:gs\.daysAgoStart\(3\)\^ORDERBYDESCsys_created_on/);
  assert.equal(mock.requestsTo('GET', '/api/now/table/sysauto_pa')[0].query, 'active=true^ORDERBYname^ORDERBYsys_id');
  assert.match(formatHealth(d), /Jobs whose latest run ended in error: 1\n {2}Daily A: 2 error\(s\)[\s\S]*Daily C \(daily\): never ran[\s\S]*Open incidents: latest 2026-12-11 \(10 days; collected every 1 day\(s\)\)[\s\S]*Daily A links indicator 3{32}/);
  assert.equal(mock.writes().length, 0);
  // An ungrouped stats reply would make every indicator look unscored: it is an error.
  s.ungrouped = 'pa_scores_l1';
  assert.match((await run('health')).stdout, /pa_scores_l1 stats had no groups/);
  delete s.ungrouped;
  // No readable job is never reported as healthy.
  s.tables.sysauto_pa = [];
  const hidden = await run('health');
  assert.match(hidden.data.visibility, /does not show that collection is healthy/);

  // Bad bounds are refused before any request.
  const before = mock.requests.length;
  for (const args of [['--since', '0'], ['--since', '91'], ['--limit', '0'], ['--since', '1.5']]) {
    const bad = await run('health', ...args);
    assert.notEqual(bad.exit, 0, args.join(' '));
    assert.match(bad.stdout + bad.stderr, /--since must be|--limit must be/);
  }
  assert.equal(mock.requests.length, before);
});

test('pa runs list, show and sources join by raw sys_ids, refuse bad ids before reading, and never report a denied or foreign read as success', async t => {
  const { s, mock, run } = await world(t);
  const listed = await run('runs', 'list', '--job', 'Daily A', '--state', 'error');
  assert.equal(listed.exit, 0, listed.stdout + listed.stderr);
  assert.deepEqual(listed.data.runs.map(r => [r.sys_id, r.state, r.errors, r.indicators, r.job.sys_id]), [[RUN, 'error', ['ERROR_INVALID_CONFIG'], 21, JOB_A]]);
  assert.match(mock.requestsTo('GET', '/api/now/table/pa_job_run_stats')[0].query, new RegExp(`daysAgoStart\\(7\\)\\^collection_state=collected_error\\^job_config\\.job=${JOB_A}\\^`));

  const shown = await run('runs', 'show', RUN);
  assert.equal(shown.exit, 0, shown.stdout + shown.stderr);
  assert.deepEqual(shown.data.source_runs.map(r => r.seconds), [5, 90]);
  assert.equal(mock.requestsTo('GET', '/api/now/table/pa_indicator_source_run_stats').at(-1).query, `job_config=${CONFIG}^ORDERBYstart_at^ORDERBYsys_id`);
  assert.match(formatRun(shown.data), /^Daily A: error at 2026-12-21 08:00:16 UTC on node1, 21 indicator\(s\) from 14 source\(s\)\.\nErrors: ERROR_INVALID_CONFIG\n\nSource runs: 2\n {2}Incidents\.Open: 5s, 56 record\(s\), 25 score\(s\) \+ 93 second-level, heap 819 MB/);

  const ranked = await run('runs', 'sources', '--source', 'Incidents.Open', '--limit', '1');
  assert.deepEqual([ranked.exit, ranked.data.considered, ranked.data.source_runs.map(r => r.seconds)], [0, 2, [90]]);

  const before = mock.requests.length;
  for (const args of [['show', 'abc'], ['list', '--job', 'A^active=true'], ['list', '--state', 'stuck'], ['list', '--limit', '201'], ['sources', '--source', ' ']]) {
    const bad = await run('runs', ...args);
    assert.notEqual(bad.exit, 0, args.join(' '));
  }
  assert.equal(mock.requests.length, before);

  // A run of another job under --job, a denied read and a missing run are errors, not data.
  s.tables.pa_job_run_stats[0]['job_config.job'] = { value: OTHER, display_value: 'Other' };
  s.unfiltered = 'pa_job_run_stats';
  assert.match((await run('runs', 'list', '--job', JOB_A)).stdout, /run of another job/);
  assert.match((await run('runs', 'show', id('9'))).stdout, /returned 6{32} for 9{32}/);
  delete s.unfiltered;
  s.fail.pa_job_run_stats = failure(403, 'ACL denied');
  const denied = await run('runs', 'list');
  assert.deepEqual([denied.exit !== 0, /ACL denied|403/.test(denied.stdout + denied.stderr)], [true, true]);
  delete s.fail.pa_job_run_stats;
  assert.match((await run('runs', 'show', id('9'))).stdout, /not found/);
  assert.equal(mock.writes().length, 0);
});

// KPI Signals: configuration rows key indicators by integer id, so the fixture carries the dot-walked sys_ids jsn reads.
async function signalsWorld(t) {
  const IND = id('1'), BD = id('2'), DIM = id('3'), EL = id('4'), PROC = id('5'), SIG = id('6'), BASE = id('7');
  const s = { procs: {}, tables: {
    pa_indicators: [{ sys_id: IND, name: 'Open incidents', type: '1' }], pa_breakdowns: [{ sys_id: BD, name: 'Priority', dimension: DIM }],
    pa_indicator_breakdowns: [{ sys_id: id('8'), indicator: IND, breakdown: BD }], pa_dimensions: [{ sys_id: DIM, facts_table: 'sys_choice' }], sys_choice: [{ sys_id: EL }],
    pa_xmr_processes: [], pa_xmr_signals: [], pa_xmr_signal_actions: [], pa_xmr_baselines: [{ sys_id: BASE, start_at: '20261118', point_count: '5', x_bar: '48', r_bar: '2.6', trend: '', reset_type: { value: '1', display_value: 'User' } }],
    sys_properties: [{ sys_id: id('9'), name: 'pa.xmr.processes.limit', value: '1000' }],
  }, fail: {} };
  const proc = uuid => s.procs[uuid] || { active: false, baselinePoints: 14, trendMethod: 'SIMPLE_REGRESSION', responsibleUsers: [], reminderCount: 2, stabilityFactor: 2, incomplete: false };
  const row = (uuid, p) => { const [ind, bd, el] = uuid.split(':'); return { sys_id: PROC, indicator: { value: '29', display_value: 'Open incidents' }, 'indicator.sys_id': ind, breakdown: bd ? 'Priority' : '', 'breakdown.sys_id': bd || '', element: el || '',
    breakdown_level2: '', aggregate: '', active: String(p.active), start_at: p.baselineStart || '', baseline_points: String(p.baselinePoints), trend_method: p.trendMethod === 'NONE' ? '0' : '1', responsible_users: p.responsibleUsers.map(u => u.sysId).join(',') }; };
  const mock = await createYamlWorkflowMock(t, { route: req => {
    const api = req.pathname.match(/^\/api\/now\/pa\/predictive\/([0-9a-f:]+)\/(process|signals)(?:\/([0-9a-f]{32})\/actions)?$/);
    if (api) {
      const [, uuid, kind, signal] = api;
      if (kind === 'process' && req.method === 'GET') return json({ result: proc(uuid) });
      if (kind === 'process' && req.method === 'PATCH') {
        const body = req.json(), p = { ...proc(uuid) };
        p.active = body.active; if (body.baselineStart) p.baselineStart = body.baselineStart; if (body.trendMethod) p.trendMethod = body.trendMethod;
        if (body.baselinePoints !== undefined && !s.ignorePoints) p.baselinePoints = body.baselinePoints;
        p.responsibleUsers = [...p.responsibleUsers.filter(u => !body.responsibleUsers.remove.some(r => r.sysId === u.sysId)), ...body.responsibleUsers.add];
        s.procs[uuid] = p; s.tables.pa_xmr_processes = [row(uuid, p)];
        return json({ result: p });
      }
      if (kind === 'signals' && !signal) {
        s.tables.pa_xmr_signals.push({ sys_id: SIG, process: PROC, 'process.indicator': { value: '29', display_value: 'Open incidents' }, 'process.indicator.sys_id': IND, 'process.breakdown.sys_id': '', 'process.element': '',
          signal_type: '2', start_at: '20261212', end_at: '20261218', length: '7', score: '53', active: 'true', baseline: BASE });
        return json({ result: [{ sysId: SIG, active: true, signalType: 'LONG_RUN', text: '7 consecutive scores are above the average value.' }] });
      }
      s.tables.pa_xmr_signals.find(r => r.sys_id === signal).active = 'false';
      s.tables.pa_xmr_signal_actions.push({ sys_id: id('a'), signal, action_type: req.json().action === 'dismiss' ? '2' : '1', note: req.json().note, sys_created_by: 'fixture' });
      return json({ result: {} });
    }
    const [, kind, table] = req.pathname.match(/^\/api\/now\/(table|stats)\/([a-z_0-9]+)$/) || [];
    if (!table || !(table in s.tables)) return undefined;
    if (s.fail[table]) return s.fail[table];
    if (kind === 'stats') return json({ result: [{ stats: { count: '1', max: { start_at: '20261212' } }, groupby_fields: [{ field: 'process', value: PROC }] }] });
    return json({ result: exact(s.tables[table], req.query).slice(0, Number(req.searchParams.get('sysparm_limit')) || undefined) });
  } });
  return { s, mock, ids: { IND, BD, EL, PROC, SIG }, run: (...args) => mock.run(['pa', 'signals', ...args]) };
}

test('pa signals reads configurations and signals by raw sys_id, previews every write, writes only through the KPI Signals API, and reads each write back', async t => {
  const { s, mock, ids, run } = await signalsWorld(t);
  const api = () => mock.requests.filter(r => r.pathname.startsWith('/api/now/pa/predictive') && r.method !== 'GET');
  // Bad input is refused before any request.
  const before = mock.requests.length;
  for (const args of [['list', '--state', 'stuck'], ['list', '--type', 'spike'], ['list', '--from', '2026-13-01'], ['config', ids.IND, '--element', ids.EL], ['config', ids.IND, '--breakdown', ids.BD, '--element', 'Critical'],
    ['enable', ids.IND, '--points', '4'], ['enable', ids.IND, '--trend', 'cubic'], ['enable', ids.IND, '--baseline-start', '2999-01-01'], ['dismiss', 'abc', '--note', 'x'], ['dismiss', ids.SIG, '--note', ' ']]) {
    const bad = await run(...args);
    assert.notEqual(bad.exit, 0, args.join(' '));
  }
  assert.equal(mock.requests.length, before);

  // Unconfigured: config shows the API's defaults; disable and detect refuse; enable previews the signed-in user as responsible.
  const fresh = await run('config', 'Open incidents');
  assert.deepEqual([fresh.exit, fresh.data.configured, fresh.data.settings.baseline_points, fresh.data.uuid], [0, false, 14, ids.IND]);
  for (const verb of ['disable', 'detect']) assert.match((await run(verb, ids.IND, '--yes')).stdout, /not (configured|active)/);
  assert.match((await run('enable', ids.IND, '--breakdown', ids.BD, '--element', id('c'))).stdout, /No sys_choice record c{32}/);
  const preview = await run('enable', ids.IND, '--points', '5');
  assert.deepEqual([preview.exit, preview.data.dry_run, preview.data.changes.map(c => c.field)], [0, true, ['active', 'baseline_points', 'responsible_users']]);
  assert.equal(preview.data.changes[2].add[0].sys_id, mock.context.user);
  assert.equal(api().length, 0);

  const enabled = await run('enable', ids.IND, '--points', '5', '--trend', 'none', '--yes');
  assert.equal(enabled.exit, 0, enabled.stdout);
  assert.deepEqual(api()[0].json(), { active: true, baselinePoints: 5, trendMethod: 'NONE', responsibleUsers: { add: [{ name: 'Fixture User', sysId: mock.context.user }], remove: [] } });
  assert.deepEqual([enabled.data.ok, enabled.data.after.trend, enabled.data.configuration.sys_id], [true, 'none', ids.PROC]);
  assert.equal(mock.writes().filter(w => w.pathname.startsWith('/api/now/table/')).length, 0);
  // A setting that does not read back is a failure, not success.
  s.ignorePoints = true;
  const unsaved = await run('enable', ids.IND, '--points', '9', '--yes');
  assert.deepEqual([unsaved.exit, unsaved.data.mismatches], [1, ['baseline points read back 5']]);
  delete s.ignorePoints;

  const detected = await run('detect', ids.IND, '--yes');
  assert.deepEqual([detected.exit, detected.data.new_signals.map(x => [x.sys_id, x.type])], [0, [[ids.SIG, 'long run']]]);
  const listed = await run('list', '--indicator', 'Open incidents', '--type', 'long-run', '--from', '2026-12-01');
  assert.deepEqual(listed.data.signals.map(x => x.sys_id), [ids.SIG]);
  assert.match(mock.requestsTo('GET', '/api/now/table/pa_xmr_signals').at(-1).query, new RegExp(`^active=true\\^signal_type=2\\^process\\.indicator\\.sys_id=${ids.IND}\\^start_at>=20261201\\^ORDERBYDESCstart_at`));
  const summary = await run('summary');
  assert.deepEqual([summary.data.active, summary.data.open_signals, summary.data.configuration_limit, summary.data.indicators[0].indicator.sys_id], [1, 1, 1000, ids.IND]);

  const dismissPreview = await run('dismiss', ids.SIG, '--note', 'Holiday backlog');
  assert.deepEqual([dismissPreview.data.dry_run, api().length], [true, 2]);
  const dismissed = await run('dismiss', ids.SIG, '--note', 'Holiday backlog', '--yes');
  assert.deepEqual([dismissed.exit, api().at(-1).json(), dismissed.data.after.open, dismissed.data.after.actions.map(a => a.action)], [0, { action: 'dismiss', note: 'Holiday backlog' }, false, ['dismissed']]);
  assert.match((await run('reset-baseline', ids.SIG, '--note', 'again', '--yes')).stdout, /already closed/);
  assert.equal(api().length, 3);
  // Reopened, the same signal takes a baseline reset that defaults to the signal's first date and the configuration's points.
  s.tables.pa_xmr_signals[0].active = 'true';
  const reset = await run('reset-baseline', ids.SIG, '--note', 'New intake', '--yes');
  assert.deepEqual([reset.exit, api().at(-1).json(), reset.data.after.actions.map(a => a.action)], [0, { action: 'ACCEPT', note: 'New intake', baselineStart: '2026-12-12', baselinePoints: 5 }, ['dismissed', 'baseline reset']]);
  assert.equal(api().at(-1).pathname, `/api/now/pa/predictive/${ids.IND}/signals/${ids.SIG}/actions`);

  s.fail.pa_xmr_signals = failure(403, 'ACL denied');
  const denied = await run('list');
  assert.deepEqual([denied.exit !== 0, /ACL denied|403/.test(denied.stdout + denied.stderr)], [true, true]);
  const { isMutationCommand } = await import('../src/mutations.js');
  for (const verb of ['enable', 'disable', 'detect', 'dismiss', 'reset-baseline']) assert.equal(isMutationCommand({ _: ['pa', 'signals', verb] }), true, verb);
});
