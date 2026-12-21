import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createYamlWorkflowMock, failure, json } from './helpers/yaml-workflow-mock.js';

const id = c => c.repeat(32);
const CUBE = id('1'), IND = id('2'), FORM = id('3'), ORPHAN = id('4'), STALE = id('5'), TWIN_A = id('6'), TWIN_B = id('7');
const PRIO = id('8'), GROUP = id('9'), DIM = id('a'), JOB = id('b'), OLD = id('c'), BAD = id('d'), ELEMENT = id('e');
const TASK = '1'.repeat(31) + 'f', INCIDENT = '2'.repeat(31) + 'f', LOG_OK = '3'.repeat(31) + 'f', LOG_BAD = '4'.repeat(31) + 'f', GONE = '5'.repeat(31) + 'f';
const dv = (value, display_value) => ({ value, display_value });
const today = new Date().toISOString().slice(0, 10).replaceAll('-', '');

async function world(t, { cards } = {}) {
  const s = { cards };
  const ind = (sys_id, name, type, idNo, more = {}) => ({ sys_id, name, type, frequency: '10', cube: type === '1' ? dv(CUBE, 'Open incidents') : '', aggregate: '1', field: '', unit: '', direction: '2', id: idNo, formula: '', ...more });
  const mock = await createYamlWorkflowMock(t, {
    tables: {
      sys_db_object: [{ sys_id: INCIDENT, name: 'incident', super_class: TASK }, { sys_id: TASK, name: 'task', super_class: '' }],
      pa_cubes: [{ sys_id: CUBE, name: 'Open incidents', facts_table: 'incident', frequency: '10', conditions: 'active=true' }],
      pa_indicators: [ind(IND, 'Number of open incidents', '1', '7'), ind(FORM, '% open', '2', '20', { formula: `[[${IND}]] / [[${GONE} / ${PRIO} / x]] * 100` }),
        ind(ORPHAN, 'Orphan', '1', '8'), ind(STALE, 'Stale', '1', '9'), ind(TWIN_A, 'Twin', '3', '10'), ind(TWIN_B, 'Twin', '3', '11')],
      pa_breakdowns: [{ sys_id: PRIO, name: 'Priority', type: '1', dimension: dv(DIM, 'Priorities') }, { sys_id: GROUP, name: 'Assignment group', type: '1', dimension: '' }],
      pa_dimensions: [{ sys_id: DIM, name: 'Priorities', facts_table: 'sys_choice', field: 'sys_id' }],
      pa_breakdown_mappings: [{ sys_id: id('f'), breakdown: dv(PRIO, 'Priority'), facts_table: 'task', field: 'priority', scripted: 'false' }],
      pa_indicator_breakdowns: [{ sys_id: '6'.repeat(31) + 'f', indicator: dv(IND, 'Number of open incidents'), breakdown: dv(PRIO, 'Priority'), display: 'true' },
        { sys_id: '7'.repeat(31) + 'f', indicator: dv(IND, 'Number of open incidents'), breakdown: dv(GROUP, 'Assignment group'), display: 'true' }],
      sysauto_pa: [{ sys_id: JOB, name: 'Daily', active: 'true', run_type: 'daily', score_operator: 'relative', score_relative_start: '1', score_relative_start_interval: 'days', score_relative_end: '0', score_relative_end_interval: 'days' },
        { sys_id: OLD, name: 'Old', active: 'false', run_type: 'daily' }, { sys_id: BAD, name: 'Broken', active: 'true', run_type: 'daily' }],
      pa_job_indicators: [{ sys_id: '8'.repeat(31) + 'f', job: dv(JOB, 'Daily'), indicator: dv(IND, 'Number of open incidents'), active: 'true', collect_indicator: 'true', collect: '1' },
        { sys_id: '9'.repeat(31) + 'f', job: dv(JOB, 'Daily'), indicator: dv(STALE, 'Stale'), active: 'true', collect_indicator: 'true', collect: '1' },
        { sys_id: 'a'.repeat(31) + 'f', job: dv(OLD, 'Old'), indicator: dv(ORPHAN, 'Orphan'), active: 'true', collect_indicator: 'true', collect: '1' }],
      pa_job_logs: [{ sys_id: LOG_OK, job: dv(JOB, 'Daily'), state: 'collected_ok', sys_created_on: '2026-12-21 01:00:00', inserts: '4', errors: '0', warnings: '0' },
        { sys_id: LOG_BAD, job: dv(BAD, 'Broken'), state: 'collected_error', sys_created_on: '2026-12-21 02:00:00', inserts: '0', errors: '2', warnings: '0' }],
      sys_trigger: [{ sys_id: 'b'.repeat(31) + 'f', document: 'sysauto_pa', document_key: JOB, next_action: '2026-12-22 01:00:00', state: 'Ready' }],
      pa_targets: [], pa_thresholds: [], pa_target_values: [],
    },
    route: req => {
      if (req.pathname === '/api/now/pa/scorecards') return s.cards ? s.cards(req.searchParams) : json({ result: [{ indicator: dv(req.searchParams.get('sysparm_uuid').slice(0, 32), ''), uuid: req.searchParams.get('sysparm_uuid'), value: 12, period: 'Dec 20', change: 2, changeperc: 20, frequency_label: 'Daily',
        scores: [{ start_at: '2026-12-20', value: 12 }, { start_at: '2026-12-19', value: 10 }, { start_at: '2026-12-18', value: null }] }] });
      if (req.pathname === '/api/now/stats/pa_scores_l1') return s.stats ? json(s.stats) : json({ result: [{ groupby_fields: [{ field: 'indicator', value: '7' }], stats: { max: { start_at: today } } }] });
      // Encoded-query operators the generic fixture does not evaluate.
      if (req.pathname === '/api/now/table/pa_job_logs' && /sys_created_on>=/.test(req.query)) return json({ result: mock.table('pa_job_logs').slice().reverse() });
      if (req.pathname === '/api/now/table/pa_job_log_rows') return json({ result: [{ sys_id: id('0'), joblog: dv(LOG_BAD, ''), level: '2', message: 'Invalid query conditions\n\tat com.snc', insert_sequence: '3' }] });
      return undefined;
    },
  });
  return { s, mock, run: (...args) => mock.run(['pa', ...args]) };
}

test('pa reads indicators, breakdowns, jobs and scores by raw sys_id, follows table ancestry for mappings, and sends nothing for bad input', async t => {
  const { s, mock, run } = await world(t);
  const shown = await run('indicators', 'show', 'Number of open incidents');
  assert.equal(shown.exit, 0, shown.stdout + shown.stderr);
  // A mapping on task covers an indicator on incident; the group breakdown has none.
  assert.deepEqual(shown.data.breakdowns.map(b => [b.name, b.mapped, b.mapped_on]), [['Priority', true, 'task'], ['Assignment group', false, null]]);
  assert.deepEqual(shown.data.jobs.map(j => [j.sys_id, j.job_active, j.last_log.sys_id, j.last_log.state]), [[JOB, true, LOG_OK, 'collected']]);
  assert.deepEqual(shown.data.latest, { value: 12, period: 'Dec 20', change: 2, change_percent: 20, target: null, recent: [{ date: '2026-12-19', value: 10 }, { date: '2026-12-20', value: 12 }] });

  const scores = await run('scores', IND, '--from', '2026-12-01', '--to', '2026-12-20', '--breakdown', 'Priority', '--element', ELEMENT);
  assert.equal(scores.exit, 0, scores.stdout + scores.stderr);
  const asked = mock.requestsTo('GET', '/api/now/pa/scorecards').at(-1).searchParams;
  assert.deepEqual(Object.fromEntries(asked), { sysparm_uuid: `${IND}:${PRIO}:${ELEMENT}`, sysparm_display: 'all', sysparm_include_scores: 'true', sysparm_from: '2026-12-01T00:00:00', sysparm_to: '2026-12-20T23:59:59' });

  const listed = await run('indicators', 'list', '--type', 'automated', '--scores');
  assert.equal(listed.exit, 0, listed.stdout + listed.stderr);
  assert.deepEqual(listed.data.records.map(r => [r.name, r.source.facts_table, r.breakdowns.length, r.jobs.map(j => `${j.name}:${j.active}`).join(), r.latest.value]),
    [['Number of open incidents', 'incident', 2, 'Daily:true', 12], ['Orphan', 'incident', 0, 'Old:false', 12], ['Stale', 'incident', 0, 'Daily:true', 12]]);

  const breakdown = await run('breakdowns', 'show', PRIO);
  assert.deepEqual(breakdown.data.indicators.map(i => [i.sys_id, i.mapped]), [[IND, true]]);
  const job = await run('jobs', 'show', 'Daily');
  assert.deepEqual([job.data.job.next_run, job.data.job.range, job.data.indicators.map(i => i.sys_id)], ['2026-12-22 01:00:00', { operator: 'relative', start: 1, start_unit: 'days', end: 0, end_unit: 'days' }, [IND, STALE]]);

  // Refused before any request: bad dates, an element with no breakdown, a ^ in a name, a log that is not a sys_id.
  const before = mock.requests.length;
  for (const [args, why] of [[['scores', IND, '--from', '2026-13-01'], /--from must be a date/], [['scores', IND, '--element', ELEMENT], /--element needs --breakdown/],
    [['scores', IND, '--from', '2026-12-20', '--to', '2026-12-01'], /--from must be on or before --to/], [['indicators', 'show', 'a^b'], /without \^/], [['jobs', 'log', 'Daily', '--log', 'x'], /--log must be a job log sys_id/],
    [['targets', 'list', '--indicator', IND, '--limit', '0'], /--limit must be/], [['indicators', 'list', '--source', 'Open incidents', '--name', 'a^b'], /without \^/]]) {
    const out = await run(...args);
    assert.notEqual(out.exit, 0, args.join(' '));
    assert.match(out.stdout + out.stderr, why);
  }
  assert.equal(mock.requests.length, before);

  // Two indicators with one name is ambiguous, never a guess; a malformed Scorecards answer is an error, not an empty result.
  const twin = await run('indicators', 'show', 'Twin');
  assert.equal(twin.envelope.code, 'ambiguous');
  s.cards = () => json({ result: { scores: [] } });
  const broken = await run('scores', IND);
  assert.equal(broken.ok, false);
  assert.match(broken.stdout + broken.stderr, /Scorecards API returned no result list/);
});

test('pa audit finds uncollected indicators, failed jobs, unmapped breakdowns, broken formulas and stale scores, and jobs log reads only warnings and errors', async t => {
  const { s, mock, run } = await world(t);
  const audit = await run('audit');
  assert.equal(audit.exit, 0, audit.stdout + audit.stderr);
  const f = audit.data.findings;
  assert.deepEqual(f.uncollected.items.map(i => [i.sys_id, i.inactive_jobs]), [[ORPHAN, ['Old']]]);
  assert.deepEqual(f['failed-jobs'].items.map(i => [i.sys_id, i.log, i.errors]), [[BAD, LOG_BAD, 2]]);
  assert.deepEqual(f['unmapped-breakdowns'].items.map(i => [i.indicator.sys_id, i.breakdown.sys_id, i.facts_table]), [[IND, GROUP, 'incident']]);
  assert.deepEqual(f['broken-formulas'].items.map(i => [i.sys_id, i.missing]), [[FORM, [GONE]]]);
  // Indicator 7 scored today; Stale (id 9) never scored; Orphan is not collected, so it is not stale.
  assert.deepEqual(f['stale-scores'].items.map(i => [i.sys_id, i.last_score]), [[STALE, null]]);
  assert.equal(mock.writes().length, 0);
  // An instance with no score rows answers an empty list: every collected indicator is stale, and the audit still runs.
  s.stats = { result: [] };
  const empty = await run('audit', '--check', 'stale-scores');
  assert.deepEqual(empty.data.findings['stale-scores'].items.map(i => i.sys_id), [IND, STALE]);

  const log = await run('jobs', 'log', 'Broken');
  assert.equal(log.exit, 0, log.stdout + log.stderr);
  assert.match(mock.requestsTo('GET', '/api/now/table/pa_job_log_rows').at(-1).query, new RegExp(`^joblog=${LOG_BAD}\\^level>=1\\^`));
  assert.deepEqual([log.data.log.state, log.data.rows], ['collected with errors', [{ level: 'error', message: 'Invalid query conditions\n\tat com.snc', at: null }]]);
});

test('pa snapshots read the records behind a score and compare two dates by raw sys_id, and clean only what the preview counted, behind --yes and --limit', async t => {
  const R = n => n.toString(16).padStart(32, '0');
  const snap = (sys_id, date, list, more = {}) => ({ sys_id, indicator: dv(IND, 'Number of open incidents'), breakdown: '', element: '', breakdown_level2: '', element_level2: '', start_at: date, job_sys_id: JOB, sys_ids: list.join(','), ...more });
  const s = { fail: {} };
  // Terms jsn sends on pa_snapshots: =, ISEMPTY, <, >= and <=; ordering is ignored.
  const match = (row, query) => query.split('^').every(term => {
    const m = term.match(/^([a-z_]+)(ISEMPTY|>=|<=|<|=)(.*)$/);
    if (!m) return true;
    const v = String(row[m[1]]?.value ?? row[m[1]] ?? '');
    return m[2] === 'ISEMPTY' ? v === '' : m[2] === '=' ? v === m[3] : m[2] === '<' ? v < m[3] : m[2] === '>=' ? v >= m[3] : v <= m[3];
  });
  const mock = await createYamlWorkflowMock(t, {
    tables: {
      pa_cubes: [{ sys_id: CUBE, name: 'Open incidents', facts_table: 'incident' }], pa_breakdowns: [{ sys_id: PRIO, name: 'Priority', type: '1' }],
      pa_indicators: [{ sys_id: IND, name: 'Number of open incidents', type: '1', frequency: '10', cube: CUBE, collect_records: 'true', override_periods: 'false', snapshot_periods: '' }],
      sys_properties: [{ sys_id: id('f'), name: 'com.snc.pa.dc.keep_snapshots_for.frequency', value: '183;26;13;10;15;8;5;5;5;3;3' }],
      incident: [R(1), R(2), R(3)].map((sys_id, i) => ({ sys_id, number: `INC00${i + 1}`, short_description: `Case ${i + 1}` })),
      pa_snapshots: [snap(id('1'), '20261201', [R(1), R(2), R(9)]), snap(id('2'), '20261220', [R(2), R(3)]), snap(id('3'), '20261220', [R(1)], { breakdown: dv(PRIO, 'Priority'), element: dv(ELEMENT, '1 - Critical') }),
        snap(id('4'), '20250101', [R(1)]), snap(id('5'), '20250102', [R(2)])],
    },
    route: req => {
      if (s.fail[req.pathname]) return s.fail[req.pathname];
      const rows = mock.table('pa_snapshots');
      if (req.pathname === '/api/now/table/pa_snapshots' && req.method === 'GET') return json({ result: rows.filter(r => s.unfiltered || match(r, req.query)).slice(0, Number(req.searchParams.get('sysparm_limit'))) });
      if (req.pathname === '/api/now/stats/pa_snapshots') {
        const hit = rows.filter(r => match(r, req.searchParams.get('sysparm_query')));
        if (!req.searchParams.get('sysparm_group_by')) return json({ result: { stats: { count: String(hit.length) } } });
        return json({ result: hit.length ? [{ groupby_fields: [{ field: 'indicator', value: IND }], stats: { count: String(hit.length), min: { start_at: hit[0].start_at }, max: { start_at: hit.at(-1).start_at } } }] : [] });
      }
      return undefined;
    },
  });
  const run = (...args) => mock.run(['pa', 'snapshots', ...args]);

  const before = mock.requests.length;
  for (const args of [['list', '--element', ELEMENT], ['list', '--from', '2026-02-30'], ['records', IND], ['records', IND, '--date', '2026-12-20', '--fields', 'number;x'], ['compare', IND, '--from', '2026-12-20', '--to', '2026-12-01'],
    ['show', 'abc'], ['clean'], ['clean', '--before', '2025-01-03', '--limit', '0']]) assert.notEqual((await run(...args)).exit, 0, args.join(' '));
  assert.equal(mock.requests.length, before);

  const listed = await run('list', '--indicator', 'Number of open incidents', '--from', '2026-12-01');
  assert.deepEqual(listed.data.snapshots.map(x => x.sys_id), [id('1'), id('2'), id('3')]);
  const shown = await run('show', id('1'));
  assert.deepEqual([shown.data.records, shown.data.table, shown.data.retention], [3, 'incident', { periods: 183, from: 'com.snc.pa.dc.keep_snapshots_for.frequency' }]);
  // The records behind a score come from the facts table; an id that does not read back is counted, not dropped.
  const recs = await run('records', IND, '--date', '2026-12-01');
  assert.deepEqual([recs.data.total, recs.data.records.map(r => r.number ?? 'unreadable')], [3, ['INC001', 'INC002', 'unreadable']]);
  assert.match(mock.requestsTo('GET', '/api/now/table/incident').at(-1).searchParams.get('sysparm_query'), new RegExp(`^sys_idIN${R(1)},${R(2)},${R(9)}$`));
  assert.equal((await run('records', IND, '--date', '2026-12-20', '--breakdown', PRIO, '--element', ELEMENT)).data.records[0].sys_id, R(1));
  const cmp = await run('compare', 'Number of open incidents', '--from', '2026-12-01', '--to', '2026-12-20');
  assert.deepEqual([cmp.data.moved_out.records.map(r => r.sys_id), cmp.data.shared, cmp.data.moved_in.records.map(r => r.number)], [[R(1), R(9)], 1, ['INC003']]);
  assert.match((await run('records', IND, '--date', '2026-12-02')).stdout, /not found/i);

  // Clean previews, refuses over --limit, and deletes exactly the rows counted.
  const preview = await run('clean', '--before', '2025-01-03');
  assert.deepEqual([preview.exit, preview.data.total, preview.data.indicators[0].retention.periods, mock.writes().length], [0, 2, 183, 0]);
  assert.match((await run('clean', '--before', '2025-01-03', '--limit', '1', '--yes')).stdout, /more than --limit 1/);
  assert.equal(mock.writes().length, 0);
  const cleaned = await run('clean', '--before', '2025-01-03', '--indicator', IND, '--yes');
  assert.deepEqual([cleaned.exit, cleaned.data.deleted, cleaned.data.remaining], [0, 2, 0]);
  assert.deepEqual(mock.writes().map(w => `${w.method} ${w.pathname}`), [`DELETE /api/now/table/pa_snapshots/${id('4')}`, `DELETE /api/now/table/pa_snapshots/${id('5')}`]);
  assert.deepEqual(mock.table('pa_snapshots').map(r => r.sys_id), [id('1'), id('2'), id('3')]);
  // A list that comes back outside its filter is an error, not data.
  s.unfiltered = true;
  assert.match((await run('list', '--indicator', IND, '--breakdown', PRIO, '--element', ELEMENT)).stdout, /outside the filter/);
  delete s.unfiltered;
  // A delete the instance refuses stops the run, exits 1 and says what is left.
  mock.table('pa_snapshots').push(snap(id('6'), '20250101', [R(1)]), snap(id('7'), '20250102', [R(2)]));
  s.fail[`/api/now/table/pa_snapshots/${id('6')}`] = failure(403, 'ACL denied');
  const partial = await run('clean', '--before', '2025-01-03', '--yes');
  assert.deepEqual([partial.exit, partial.data.ok, partial.data.failed.map(f => f.sys_id), partial.data.deleted, partial.data.remaining], [1, false, [id('6')], 0, 2]);
  s.fail['/api/now/table/pa_snapshots'] = failure(403, 'ACL denied');
  const denied = await run('list');
  assert.deepEqual([denied.exit !== 0, /ACL denied|403/.test(denied.stdout + denied.stderr)], [true, true]);
  const { isMutationCommand } = await import('../src/mutations.js');
  assert.equal(isMutationCommand({ _: ['pa', 'snapshots', 'clean'] }), true);
});
