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
      sys_dictionary: [['task', 'priority', 'integer'], ['task', 'active', 'boolean'], ['task', 'assignment_group', 'reference', 'sys_user_group'], ['task', 'short_description', 'string'], ['incident', 'reopen_count', 'integer']]
        .map(([name, element, internal_type, reference = ''], n) => ({ sys_id: id(String(n)).slice(0, 31) + 'd', name, element, internal_type, reference })),
      pa_units: [{ sys_id: '0'.repeat(31) + 'e', name: '#' }],
      pa_cubes: [{ sys_id: CUBE, name: 'Open incidents', facts_table: 'incident', frequency: '10', conditions: 'active=true', sys_scope: 'global' }],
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
      // Dictionary rows an ACL hides: the count includes them, the rows do not.
      if (s.hiddenDictionary && req.pathname === '/api/now/table/sys_dictionary') {
        const names = (/nameIN([^^]+)/.exec(req.query)?.[1] ?? '').split(','), rows = mock.table('sys_dictionary').filter(r => names.includes(r.name));
        return json({ result: rows }, { headers: { 'X-Total-Count': String(rows.length + s.hiddenDictionary) } });
      }
      // Encoded-query operators the generic fixture does not evaluate.
      if (req.pathname === '/api/now/table/pa_job_logs' && /sys_created_on>=/.test(req.query)) return json({ result: mock.table('pa_job_logs').slice().reverse() });
      if (req.pathname === '/sys.scripts.do') {
        if (req.method === 'GET') return { status: 200, headers: { 'content-type': 'text/html' }, body: '<html><input name="sysparm_ck" type="hidden" value="ck"></html>' };
        s.ran = (s.ran || 0) + 1;
        // Execute Now only queues the job: its log appears on the second read, so the first read still finds the last run.
        if (s.started !== false) s.queued = () => mock.table('pa_job_logs').unshift({ sys_id: '6'.repeat(31) + 'e', job: dv(JOB, 'Daily'), state: s.runState || 'collected_ok', sys_created_on: '2026-12-21 09:00:00', inserts: '31', updates: '0', deletes: '0', errors: '0', warnings: '0' });
        return { status: 200, headers: { 'content-type': 'text/html' }, body: `<html><PRE>*** Script: JSN_PA_RUN:${JSON.stringify({ found: true, allowed: s.allowed !== false, collecting: null, started: s.started !== false }).replace(/"/g, '&quot;')}<BR></PRE></html>` };
      }
      if (req.pathname === '/api/now/table/pa_job_logs' && s.queued && (s.reads = (s.reads || 0) + 1) === 2) { s.queued(); s.queued = null; s.reads = 0; }
      if (s.keep && req.method === 'PATCH' && req.pathname.startsWith(`/api/now/table/${s.keep.table}/`)) {
        const row = mock.table(s.keep.table).find(r => r.sys_id === req.pathname.split('/').pop());
        return json({ result: row });
      }
      if (req.pathname === '/api/now/table/pa_targets' && req.query.includes('breakdownISEMPTY')) {
        const ind = /indicator=(\w{32})/.exec(req.query)[1];
        return json({ result: mock.table('pa_targets').filter(r => (r.indicator?.value ?? r.indicator) === ind && !(r.breakdown?.value ?? r.breakdown)) });
      }
      if (req.pathname === '/api/now/table/pa_job_log_rows') return json({ result: !req.query.startsWith(`joblog=${LOG_BAD}`) ? [] : [{ sys_id: id('0'), joblog: dv(LOG_BAD, ''), level: '2', message: 'Invalid query conditions\n\tat com.snc', insert_sequence: '3' }] });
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

const INTENT = ['--expect-scope', 'global', '--expect-update-set', 'Fixture Set'];

test('pa writes preview without writing, refuse what the platform would refuse before any request, and read every field back', async t => {
  const { s, mock, run } = await world(t);
  // Previews write nothing and give the rerun; a formula's names become sys_ids as the form stores them.
  const formula = await run('indicators', 'create', '--name', 'Share', '--formula', '[[Number of open incidents]] / [[Stale]] * 100', ...INTENT);
  assert.equal(formula.exit, 0, formula.stdout + formula.stderr);
  assert.deepEqual(formula.data.records, [{ table: 'pa_indicators', fields: { name: 'Share', type: '2', frequency: '10', formula: `[[${IND}]] / [[${STALE}]] * 100` } }]);
  assert.match(formula.data.rerun, /--yes/);
  assert.equal(mock.writes().length, 0);

  // Refused with nothing written, each for the platform's reason: a frequency unlike the source's, a count with a field,
  // a sum of a string, conditions on a field the table lacks, a taken name, a breakdown with no mapping on the facts
  // table's ancestry, a formula in a job, a second target, a range that runs backwards.
  mock.add('pa_targets', { sys_id: id('0'), indicator: dv(IND, 'Number of open incidents'), breakdown: '', element: '' });
  for (const [args, why] of [
    [['indicators', 'create', '--name', 'X', '--source', 'Open incidents', '--frequency', 'weekly'], /takes its source's frequency/],
    [['indicators', 'create', '--name', 'X', '--source', 'Open incidents', '--field', 'priority'], /count takes none/],
    [['indicators', 'create', '--name', 'X', '--source', 'Open incidents', '--aggregate', 'sum', '--field', 'short_description'], /is a string field/],
    [['indicators', 'create', '--name', 'X', '--source', 'Open incidents', '--conditions', 'u_nope=1'], /u_nope/],
    [['indicators', 'create', '--name', 'Stale', '--source', 'Open incidents'], /already named ..?Stale/],
    [['indicators', 'add-breakdown', 'Orphan', '--breakdown', 'Assignment group'], /no mapping on incident or a table it extends \(task\)/],
    [['jobs', 'add-indicator', 'Daily', '--indicator', '% open'], /a job collects only automated indicators/],
    [['targets', 'create', '--indicator', IND, '--value', '5', '--from', '2027-01-01'], /already has a target/],
    [['jobs', 'create', '--name', 'H', '--start-ago', '1', '--end-ago', '5'], /--end-ago must be at most --start-ago/],
    [['thresholds', 'create', '--indicator', IND, '--condition', 'all_time_high', '--value', '3'], /takes no --value/],
    [['indicators', 'update', IND, '--formula', `[[Stale / Priority / High]]`], /by sys_id/],
  ]) {
    const out = await run(...args, '--yes', ...INTENT);
    assert.notEqual(out.exit, 0, args.join(' '));
    assert.match(out.stdout + out.stderr, why, `${args.join(' ')}: exit ${out.exit}`);
  }
  assert.equal(mock.writes().length, 0);
  // Input alone settles it before the job is read.
  const reads = mock.requestsTo('GET', '/api/now/table/sysauto_pa').length;
  const late = await run('jobs', 'update', 'Daily', '--time', '25:00', '--yes', ...INTENT);
  assert.deepEqual([late.exit, mock.requestsTo('GET', '/api/now/table/sysauto_pa').length], [2, reads]);

  // A mapping on task covers an indicator on incident, so the breakdown can be assigned.
  const assigned = await run('indicators', 'add-breakdown', 'Orphan', '--breakdown', 'Priority', '--hidden', '--yes', ...INTENT);
  assert.equal(assigned.exit, 0, assigned.stdout + assigned.stderr);
  assert.deepEqual([assigned.data.verified, mock.table('pa_indicator_breakdowns').at(-1).display], [true, 'false']);
  const created = await run('indicators', 'create', '--name', 'P1', '--source', 'Open incidents', '--aggregate', 'sum', '--field', 'reopen_count', '--conditions', 'priority=1', '--unit', '#', '--yes', ...INTENT);
  assert.equal(created.exit, 0, created.stdout + created.stderr);
  const row = mock.table('pa_indicators').at(-1);
  assert.deepEqual([row.cube, row.frequency, row.aggregate, row.field, row.conditions, row.unit], [CUBE, '10', '2', 'reopen_count', 'priority=1', '0'.repeat(31) + 'e']);
  // An update sends only what changes, and a field that reads back differently exits 1 and names it.
  const same = await run('indicators', 'update', created.data.sys_id, '--conditions', 'priority=1', '--yes', ...INTENT);
  assert.match(same.stdout + same.stderr, /Nothing to change/);
  const target = await run('targets', 'create', '--indicator', 'P1', '--value', '5', '--from', '2027-01-01', '--yes', ...INTENT);
  assert.equal(target.exit, 0, target.stdout + target.stderr);
  assert.deepEqual(mock.table('pa_target_values').map(v => [v.target, v.value, v.target_at]), [[target.data.sys_id, '5', '20270101']]);
  Object.assign(mock.table('pa_target_values')[0], { target: target.data.sys_id, target_review: '20270401' });
  mock.table('pa_targets').at(-1).sys_scope = 'global';
  // A value's range runs to its review date inclusive, as the platform's date rule checks it.
  const overlap = await run('targets', 'update', target.data.sys_id, '--value', '4', '--from', '2027-04-01', '--yes', ...INTENT);
  assert.match(overlap.stdout + overlap.stderr, /overlaps 20270401/);
  const next = await run('targets', 'update', target.data.sys_id, '--value', '4', '--from', '2027-04-02', '--yes', ...INTENT);
  assert.deepEqual([next.exit, next.data?.sys_id, mock.table('pa_target_values').length], [0, target.data.sys_id, 2]);
  // A business rule that keeps its own value is caught on readback: exit 1, naming the field.
  s.keep = { table: 'pa_cubes', field: 'conditions' };
  const drift = await run('sources', 'update', 'Open incidents', '--conditions', 'active=false', '--yes', ...INTENT);
  assert.deepEqual([drift.exit, drift.data.verified, drift.data.records[0].differs], [1, false, [{ field: 'conditions', sent: 'active=false', stored: 'active=true' }]]);
  const job = await run('jobs', 'create', '--name', 'History', '--run', 'on_demand', '--start-ago', '30', '--end-ago', '0', '--yes', ...INTENT);
  assert.deepEqual([job.exit, mock.table('sysauto_pa').at(-1).score_relative_start, mock.table('sysauto_pa').at(-1).score_relative_end], [0, '30', '0']);
  // One incident or task dictionary row hidden by an ACL is no truncation: a visible field is used, and a field that
  // cannot be seen is named on its own, never covered by a "limit reached" refusal.
  s.hiddenDictionary = 1;
  const visible = await run('indicators', 'create', '--name', 'Reopened', '--source', 'Open incidents', '--aggregate', 'sum', '--field', 'reopen_count', ...INTENT);
  assert.equal(visible.exit, 0, visible.stdout + visible.stderr);
  const unseen = await run('indicators', 'create', '--name', 'Reopened', '--source', 'Open incidents', '--aggregate', 'sum', '--field', 'u_secret', ...INTENT);
  assert.match(unseen.stdout + unseen.stderr, /--field u_secret is not among the incident fields this profile can read: 1 of its dictionary rows are hidden by ACLs/);
  assert.doesNotMatch(unseen.stdout + unseen.stderr, /limit/);
});

test('pa jobs run previews the range, refuses a job that collects nothing, runs Execute Now once, and waits for the new log', async t => {
  const { s, mock, run } = await world(t);
  const preview = await run('jobs', 'run', 'Daily');
  assert.equal(preview.exit, 0, preview.stdout + preview.stderr);
  assert.deepEqual([preview.data.indicators.length, preview.data.last_run.sys_id, s.ran], [2, LOG_OK, undefined]);
  const empty = await run('jobs', 'run', 'Broken', '--yes');
  assert.match(empty.stdout + empty.stderr, /collects no indicator/);
  assert.equal(s.ran, undefined);

  const ran = await run('jobs', 'run', 'Daily', '--yes', '--timeout', '10');
  assert.equal(ran.exit, 0, ran.stdout + ran.stderr);
  assert.deepEqual([s.ran, ran.data.finished, ran.data.log.sys_id, ran.data.log.inserts], [1, true, '6'.repeat(31) + 'e', 31]);
  assert.match(decodeURIComponent(mock.requestsTo('POST', '/sys.scripts.do').at(-1).bodyText.replace(/\+/g, ' ')), new RegExp(`SncTriggerSynchronizer.executeNow\\(gr\\)[\\s\\S]*gr.get\\('${JOB}'\\)|gr.get\\('${JOB}'\\)[\\s\\S]*executeNow`));
  assert.equal(mock.writes().filter(w => w.pathname.includes('/api/now/table/')).length, 0);

  // A run the platform refuses, or one that ends in errors, exits 1.
  s.allowed = false; s.started = false;
  const denied = await run('jobs', 'run', 'Daily', '--yes');
  assert.match(denied.stdout + denied.stderr, /does not let this user run/);
  assert.deepEqual([denied.exit, s.ran], [2, 2]);
  s.allowed = true; s.started = true; s.runState = 'collected_error';
  mock.table('pa_job_logs').shift();
  const failed = await run('jobs', 'run', 'Daily', '--yes', '--timeout', '10');
  assert.deepEqual([failed.exit, failed.data?.log?.state], [1, 'collected with errors']);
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
