import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createYamlWorkflowMock, json } from './helpers/yaml-workflow-mock.js';
import { isMutationCommand } from '../src/mutations.js';

const id = c => c.repeat(32), hex = n => n.toString(16).padStart(32, '0');
const ref = (value, display_value) => ({ value, display_value });
const INTENT = ['--expect-scope', 'global', '--expect-update-set', 'Fixture Set'];
const IND = id('1'), IND_M = id('2'), CUBE = id('3'), BD_P = id('4'), BD_C = id('5'), BD_X = id('6'), BD_M = id('7'), BD_S = id('8');
const TS = id('9'), TS2 = id('a'), JOB = id('b'), JI = id('c'), SRC = id('d'), FLT = id('e'), META = id('f');
const AUTO = ref('1', 'Automated');

async function world(t) {
  const mock = await createYamlWorkflowMock(t, {
    tables: {
      sys_db_object: [{ sys_id: META, name: 'sys_metadata', super_class: '' }, { sys_id: hex(1), name: 'task', super_class: '' }, { sys_id: hex(2), name: 'incident', super_class: hex(1) },
        { sys_id: hex(3), name: 'pa_indicator_breakdowns', super_class: META }, { sys_id: hex(4), name: 'pa_job_indicator_breakdown_ex', super_class: META }, { sys_id: hex(5), name: 'pa_filters', super_class: META },
        { sys_id: hex(6), name: 'pa_indicator_breakdown_excl', super_class: META }, { sys_id: hex(7), name: 'pa_indicator_aggregate_excl', super_class: META }, { sys_id: hex(8), name: 'pa_manual_breakdowns', super_class: META },
        { sys_id: hex(9), name: 'sys_user_group', super_class: '' }, { sys_id: hex(12), name: 'problem', super_class: hex(99) }],
      sys_dictionary: [{ sys_id: hex(10), name: 'sys_user_group', element: 'manager', internal_type: 'reference', reference: 'sys_user' }, { sys_id: hex(11), name: 'sys_user_group', element: 'active', internal_type: 'boolean', reference: '' }],
      pa_indicators: [{ sys_id: IND, name: 'Open incidents', type: AUTO, cube: ref(CUBE, 'Incidents'), aggregate: ref('1', 'Count'), default_aggregate: ref(TS, '7d running SUM'), collect_breakdown_matrix: 'false' },
        { sys_id: hex(14), name: 'Open problems', type: AUTO, cube: ref(hex(13), 'Problems'), aggregate: ref('1', 'Count'), default_aggregate: '', collect_breakdown_matrix: 'false' },
        { sys_id: IND_M, name: 'Manual count', type: ref('3', 'Manual'), cube: '', aggregate: '', collect_breakdown_matrix: 'true' }],
      pa_cubes: [{ sys_id: CUBE, name: 'Incidents', facts_table: 'incident' }, { sys_id: hex(13), name: 'Problems', facts_table: 'problem' }],
      pa_breakdowns: [{ sys_id: BD_P, name: 'Priority', type: AUTO }, { sys_id: BD_C, name: 'Category', type: AUTO }, { sys_id: BD_X, name: 'Change type', type: AUTO },
        { sys_id: BD_M, name: 'Region', type: ref('2', 'Manual') }, { sys_id: BD_S, name: 'State', type: AUTO }],
      // Category maps on task, an ancestor of incident; Change type only on change_request.
      pa_breakdown_mappings: [{ sys_id: hex(20), breakdown: ref(BD_P, 'Priority'), facts_table: 'incident' }, { sys_id: hex(21), breakdown: ref(BD_C, 'Category'), facts_table: 'task' },
        { sys_id: hex(22), breakdown: ref(BD_X, 'Change type'), facts_table: 'change_request' }, { sys_id: hex(23), breakdown: ref(BD_S, 'State'), facts_table: 'incident' }],
      pa_indicator_breakdowns: [{ sys_id: hex(30), indicator: ref(IND, 'Open incidents'), breakdown: ref(BD_P, 'Priority'), order: '100', display: 'true', sys_scope: 'global' },
        { sys_id: hex(31), indicator: ref(IND, 'Open incidents'), breakdown: ref(BD_C, 'Category'), order: '200', display: 'true' }],
      pa_indicator_breakdown_excl: [{ sys_id: hex(40), indicator: ref(IND, 'Open incidents'), breakdown: ref(BD_C, 'Category'), breakdown_level2: ref(BD_S, 'State') }],
      pa_aggregates: [{ sys_id: TS, name: '7d running SUM' }, { sys_id: TS2, name: '28d running SUM' }],
      pa_indicator_aggregate_excl: [],
      sysauto_pa: [{ sys_id: JOB, name: 'Daily', active: 'true' }],
      pa_job_indicators: [{ sys_id: JI, job: ref(JOB, 'Daily'), indicator: ref(IND, 'Open incidents'), collect: ref('1', 'All breakdowns') }],
      pa_job_indicator_breakdown_ex: [{ sys_id: hex(50), job_indicator: ref(JI, 'Daily - Open incidents'), 'job_indicator.job': ref(JOB, 'Daily'), 'job_indicator.indicator': ref(IND, 'Open incidents'),
        'job_indicator.collect': ref('1', 'All breakdowns'), breakdown: ref(BD_C, 'Category') }],
      pa_manual_breakdowns: [{ sys_id: hex(60), breakdown: ref(BD_M, 'Region'), value: 'APAC', order: '10' }],
      pa_dimensions: [{ sys_id: SRC, name: 'Groups', facts_table: 'sys_user_group', conditions: 'active=true' }],
      pa_filters: [{ sys_id: FLT, dimension: ref(SRC, 'Groups'), title: 'Mine', filter: 'manager=nobody', roles: '' }],
      sys_user_role: [{ sys_id: hex(70), name: 'pa_viewer' }],
    },
    // Element counts: a filter on manager=nobody leaves no groups, anything else leaves three.
    route: req => req.pathname === '/api/now/stats/sys_user_group' ? json({ result: { stats: { count: req.query.includes('manager=nobody') ? '0' : '3' } } }) : undefined,
  });
  return { mock, run: (...args) => mock.run(['pa', ...args]), posts: table => mock.requests.filter(req => req.method !== 'GET' && req.pathname.startsWith(`/api/now/table/${table}`)) };
}

test('pa link reads: indicator breakdowns, exclusions, manual elements and element filters with what they leave, and the link audit', async t => {
  const { mock, run } = await world(t);
  const out = async (...args) => { const r = await run(...args, '--json'); assert.equal(r.exit, 0, r.stdout + r.stderr); return JSON.parse(r.stdout).data; };
  const links = await out('indicatorbreakdowns', 'list', '--indicator', 'Open incidents');
  assert.deepEqual(links.records.map(r => [r.breakdown.name, r.order]), [['Priority', 100], ['Category', 200]]);
  assert.deepEqual((await out('matrixexclusions', 'list', '--indicator', IND)).records.map(r => [r.breakdown.name, r.breakdown_level2.name]), [['Category', 'State']]);
  assert.deepEqual((await out('jobexclusions', 'list')).records.map(r => [r['job_indicator.job'].name, r.breakdown.name]), [['Daily', 'Category']]);
  assert.deepEqual((await out('manualelements', 'list', '--breakdown', 'Region')).records.map(r => r.value), ['APAC']);
  const filter = await out('elementfilters', 'show', 'Mine');
  assert.deepEqual([filter.record.filter, filter.facts_table, filter.matches], ['manager=nobody', 'sys_user_group', 0]);
  // The count joins the breakdown source's own condition to the filter's.
  assert.ok(mock.requests.some(req => req.pathname === '/api/now/stats/sys_user_group' && req.query === 'active=true^manager=nobody'));
  const audit = await out('config-audit', '--check', 'filters,exclusions');
  assert.deepEqual(audit.findings.filters.map(f => [f.name, f.finding]), [['Mine', 'leaves no elements of Groups that this profile can read']]);
  // State is excluded with Category but is not on the indicator; the job collects all breakdowns, so its exclusion does nothing.
  assert.deepEqual(audit.findings.exclusions.map(f => [f.name, f.finding]), [['Open incidents: Category x State', 'names a breakdown no longer on the indicator'],
    ['Daily - Open incidents: Category', 'does nothing: the job collects "All breakdowns"']]);
});

test('pa link writes check what the forms check before writing, and add what they allow', async t => {
  const { mock, run, posts } = await world(t);

  // A breakdown mapped on an ancestor of the indicator source's facts table is accepted.
  const added = await run('indicatorbreakdowns', 'add', '--indicator', 'Open incidents', '--breakdown', 'State', '--order', '300', ...INTENT, '--yes');
  assert.deepEqual([added.exit, posts('pa_indicator_breakdowns')[0].json()], [0, { indicator: IND, breakdown: BD_S, order: '300' }], added.stdout + added.stderr);
  // Once the family has loaded, every write verb is a mutation, so a read-only profile refuses it.
  for (const path of [['pa', 'indicatorbreakdowns', 'add'], ['pa', 'indicatorbreakdowns', 'update'], ['pa', 'matrixexclusions', 'add'], ['pa', 'timeseriesexclusions', 'add'], ['pa', 'jobexclusions', 'add'],
    ['pa', 'manualelements', 'create'], ['pa', 'elementfilters', 'update']]) assert.equal(isMutationCommand({ _: path }), true, path.join(' '));
  const moved = await run('indicatorbreakdowns', 'update', hex(30), '--order', '150', '--no-display', ...INTENT, '--yes');
  assert.equal(moved.exit, 0, moved.stdout + moved.stderr);
  assert.deepEqual([moved.exit, posts('pa_indicator_breakdowns')[1].json()], [0, { order: '150', display: 'false' }], moved.stdout + moved.stderr);
  const pair = await run('matrixexclusions', 'add', '--indicator', IND, '--breakdown', 'State', '--with', 'Priority', ...INTENT, '--yes');
  assert.deepEqual([pair.exit, posts('pa_indicator_breakdown_excl')[0].json()], [0, { indicator: IND, breakdown: BD_S, breakdown_level2: BD_P }], pair.stdout + pair.stderr);
  assert.match(pair.stdout + pair.stderr, /does not collect a breakdown matrix/);
  const job = await run('jobexclusions', 'add', '--job', 'Daily', '--indicator', 'Open incidents', '--breakdown', 'Priority', ...INTENT, '--yes');
  assert.deepEqual([job.exit, posts('pa_job_indicator_breakdown_ex')[0].json()], [0, { job_indicator: JI, breakdown: BD_P }], job.stdout + job.stderr);
  assert.match(job.stdout + job.stderr, /no effect until it is set to .{1,2}Exclude these breakdowns/);
  const series = await run('timeseriesexclusions', 'add', '--indicator', 'Open incidents', '--timeseries', '28d running SUM', ...INTENT, '--yes');
  assert.deepEqual([series.exit, posts('pa_indicator_aggregate_excl')[0].json()], [0, { indicator: IND, aggregate: TS2 }]);
  const element = await run('manualelements', 'create', '--breakdown', 'Region', '--value', 'EMEA', '--order', '20', ...INTENT, '--yes');
  assert.deepEqual([element.exit, posts('pa_manual_breakdowns')[0].json()], [0, { breakdown: BD_M, value: 'EMEA', order: '20' }]);
  const flt = await run('elementfilters', 'create', '--source', 'Groups', '--title', 'Nobody', '--filter', 'manager=nobody^active=true', '--roles', 'pa_viewer', ...INTENT, '--yes');
  assert.deepEqual([flt.exit, posts('pa_filters')[0].json()], [0, { dimension: SRC, title: 'Nobody', filter: 'manager=nobody^active=true', roles: 'pa_viewer' }], flt.stdout + flt.stderr);
  assert.match(flt.stdout + flt.stderr, /leaves no elements of Groups/);

  const writes = mock.writes().length;
  for (const [args, why] of [
    [['indicatorbreakdowns', 'add', '--indicator', 'Open incidents', '--breakdown', 'Priority'], /Priority is already a breakdown of Open incidents/],
    [['indicatorbreakdowns', 'add', '--indicator', 'Open incidents', '--breakdown', 'Change type'], /Change type has no mapping on incident or task.*it maps change_request/],
    // problem's parent cannot be read, so a missing mapping cannot be judged.
    [['indicatorbreakdowns', 'add', '--indicator', 'Open problems', '--breakdown', 'Change type'], /Cannot confirm that Change type maps on problem or a table it extends/],
    [['matrixexclusions', 'add', '--indicator', IND, '--breakdown', 'Priority', '--with', 'Priority'], /a matrix pair needs two breakdowns/],
    [['matrixexclusions', 'add', '--indicator', IND, '--breakdown', 'Priority', '--with', 'Change type'], /Change type is not a breakdown of Open incidents/],
    [['matrixexclusions', 'add', '--indicator', IND, '--breakdown', 'State', '--with', 'Category'], /already leaves out State with Category/],
    [['timeseriesexclusions', 'add', '--indicator', IND, '--timeseries', '7d running SUM'], /is the default time series of Open incidents/],
    [['jobexclusions', 'add', '--job', 'Daily', '--indicator', 'Manual count', '--breakdown', 'Priority'], /Daily does not collect Manual count/],
    [['jobexclusions', 'add', '--job', 'Daily', '--indicator', IND, '--breakdown', 'Change type'], /Change type is not a breakdown of Open incidents/],
    [['jobexclusions', 'add', '--job', 'Daily', '--indicator', IND, '--breakdown', 'Category'], /already leaves out Category for Open incidents/],
    [['manualelements', 'create', '--breakdown', 'Priority', '--value', 'P1'], /Priority is a Automated breakdown; only a Manual breakdown/],
    [['manualelements', 'create', '--breakdown', 'Region', '--value', 'apac'], /Region already has the element APAC/],
    [['elementfilters', 'create', '--source', 'Groups', '--title', 'Bad', '--filter', 'nosuchfield=1'], /--filter is not a condition jsn can check on sys_user_group/],
    [['elementfilters', 'create', '--source', 'Groups', '--title', 'Bad', '--filter', 'active=true', '--roles', 'nope'], /No role named nope/],
  ]) {
    const result = await run(...args, ...INTENT, '--yes');
    assert.notEqual(result.exit, 0, args.join(' '));
    assert.match(result.stdout + result.stderr, why, args.join(' '));
  }
  assert.equal(mock.writes().length, writes);
});
