import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createYamlWorkflowMock, json } from './helpers/yaml-workflow-mock.js';
import { isMutationCommand } from '../src/mutations.js';

const id = c => c.repeat(32), hex = n => n.toString(16).padStart(32, '0');
const ref = (value, display_value) => ({ value, display_value });
const INTENT = ['--expect-scope', 'global', '--expect-update-set', 'Fixture Set'];
const G_DESK = id('1'), G_EMPTY = id('2'), IND_A = id('3'), IND_B = id('4'), IND_FISCAL = id('5'), BG = id('6'), B_LOW = id('7'), B_HIGH = id('8');
const UNIT = id('9'), SCRIPT = id('a'), TS = id('b'), RED = id('c'), GREEN = id('d'), META = id('e'), TAGS = id('f');
const field = (name, element, internal_type = 'string', reference = '') => ({ sys_id: `${name}${element}`.padEnd(32, '0').slice(0, 32), name, element, internal_type, reference });

async function world(t, more = {}) {
  const mock = await createYamlWorkflowMock(t, {
    tables: {
      // pa_tags is an application file (extends sys_metadata), so its writes need the capture context; pa_units is not.
      sys_db_object: [{ sys_id: TAGS, name: 'pa_tags', super_class: META }, { sys_id: META, name: 'sys_metadata', super_class: '' }, { sys_id: id('0'), name: 'incident', super_class: '' }],
      sys_dictionary: [field('incident', 'opened_at', 'glide_date_time'), field('incident', 'priority', 'integer'), field('incident', 'assigned_to', 'reference', 'sys_user')],
      pa_tags: [{ sys_id: G_DESK, label: 'Desk', description: '', sys_scope: 'global' }, { sys_id: G_EMPTY, label: 'Empty', description: '', sys_scope: 'global' }],
      pa_indicators: [{ sys_id: IND_A, name: 'Open incidents', calendar: 'standard', calendar_freq: '', unit: UNIT, default_aggregate: TS, script: '' },
        { sys_id: IND_B, name: 'New incidents', calendar: '', calendar_freq: '', unit: '', script: SCRIPT }, { sys_id: IND_FISCAL, name: 'Fiscal incidents', calendar: 'fiscal', calendar_freq: 'month', unit: '', script: '' }],
      pa_m2m_indicator_tags: [{ sys_id: hex(16), tag: ref(G_DESK, 'Desk'), indicator: ref(IND_A, 'Open incidents'), order: '10' }],
      pa_units: [{ sys_id: UNIT, name: 'Count', format: '{0}' }],
      pa_scripts: [{ sys_id: SCRIPT, name: 'Age', table: 'incident', arguments: 'opened_at', script: 'days(current.opened_at, score_end);', description: '' }],
      pa_breakdown_mappings: [{ sys_id: hex(17), breakdown: ref(hex(18), 'Age'), facts_table: 'incident', script: SCRIPT }],
      pa_bucket_groups: [{ sys_id: BG, name: 'Age (days)', description: '' }],
      pa_buckets: [{ sys_id: B_LOW, name: '0-5', bucket_group: ref(BG, 'Age (days)'), start: '0', end: '5' }, { sys_id: B_HIGH, name: '10+', bucket_group: ref(BG, 'Age (days)'), start: '10', end: '' }],
      pa_aggregates: [{ sys_id: TS, name: '7d running SUM', func: 'Sum', range: '7', interval: 'Day', order: '10' }],
      pa_indicator_aggregate_excl: [],
      sys_report_color: [{ sys_id: RED, name: 'Red', color: '#f00' }, { sys_id: GREEN, name: 'Green', color: '#0f0' }],
      pa_target_color_schemes: [], pa_chart_color_schemes: [], pa_calendars_retention: [],
    },
    route: more.route,
  });
  return { mock, run: (...args) => mock.run(['pa', ...args]), posts: table => mock.requests.filter(req => req.method !== 'GET' && req.pathname.startsWith(`/api/now/table/${table}`)) };
}

test('pa config reads list and show groups, buckets with their gaps, scripts with their users, time series, and the config audit', async t => {
  const { run } = await world(t);
  const groups = await run('groups', 'list', '--limit', '1');
  assert.equal(groups.exit, 0, groups.stdout + groups.stderr);
  assert.deepEqual([groups.data.records.map(r => r.label), groups.data.pagination], [['Desk'], { limit: 1, offset: 0, has_more: true, next_offset: 1 }]);
  const desk = await run("groups", "show", "Desk");
  assert.deepEqual(desk.data.indicators, [{ link: hex(16), sys_id: IND_A, name: 'Open incidents', order: 10 }]);
  const members = await run('groupmembers', 'list', '--indicator', 'Open incidents');
  assert.deepEqual(members.data.records.map(r => [r.tag.sys_id, r.indicator.sys_id]), [[G_DESK, IND_A]]);
  const group = await run('bucketgroups', 'show', 'Age (days)');
  assert.deepEqual([group.data.buckets.map(b => [b.name, b.start, b.end]), group.data.gaps, group.data.overlaps], [[['0-5', 0, 5], ['10+', 10, null]], [{ from: 5, to: 10, after: '0-5', before: '10+' }], []]);
  const script = await run('scripts', 'show', SCRIPT);
  assert.deepEqual([script.data.script, script.data.indicators.map(i => i.name), script.data.mappings.map(m => m.facts_table)], ['days(current.opened_at, score_end);', ['New incidents'], ['incident']]);
  const series = await run('timeseries', 'show', '7d running SUM');
  assert.deepEqual([series.data.default_for.map(i => i.name), series.data.excluded_by], [['Open incidents'], []]);
  const audit = await run('config-audit', '--check', 'buckets,groups,scripts');
  assert.deepEqual(Object.fromEntries(Object.entries(audit.data.findings).map(([k, v]) => [k, v.map(f => `${f.name}: ${f.finding}`)])),
    { buckets: ['Age (days): gap: 5 to 10 falls in no bucket (between 0-5 and 10+)'], groups: ['Empty: no indicators'], scripts: [] });
  const wrong = await run('config-audit', '--check', 'buckets,units');
  assert.match(wrong.stdout + wrong.stderr, /--check takes buckets, groups, scripts, .*; not units/);
});

test('pa config writes preview unless --yes, write and read back, keep the capture guard on application files, and refuse bad input before writing', async t => {
  let mangle = false;
  const { mock, run, posts } = await world(t, { route: req => {
    if (mangle && req.method === 'POST' && req.pathname === '/api/now/table/pa_units') { mock.add('pa_units', { ...req.json(), sys_id: hex(32), format: '{0} x' }); return json({ result: { sys_id: hex(32) } }, { status: 201 }); }
    // An instance that answers a name lookup with another record.
    if (req.method === 'GET' && req.pathname === '/api/now/table/pa_units' && req.query.startsWith('name=Ghost')) return json({ result: [{ sys_id: hex(40), name: 'Count', format: '{0}' }] });
    return undefined;
  } });
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'jsn-pa-'));
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
  const good = path.join(scratch, 'good.js'), sneaky = path.join(scratch, 'sneaky.js');
  fs.writeFileSync(good, 'current.opened_at.getGlideObject();');
  fs.writeFileSync(sneaky, 'current.opened_at; current.assigned_to;');
  const walk = path.join(scratch, 'walk.js');
  fs.writeFileSync(walk, "current.getValue('opened_at'); current.assigned_to.department;");

  assert.deepEqual([['groups', 'create'], ['groupmembers', 'add'], ['buckets', 'update'], ['groups', 'list'], ['timeseries', 'show'], ['config-audit']].map(path => isMutationCommand({ _: ['pa', ...path] })), [true, true, true, false, false, false]);
  // An application-file table needs intent; preview writes nothing and names the command that writes.
  const refused = await run('groups', 'create', '--label', 'Ops', '--yes');
  assert.notEqual(refused.exit, 0);
  assert.match(refused.stdout + refused.stderr, /intended scope and update set/);
  const preview = await run('groups', 'create', '--label', 'Ops', ...INTENT);
  assert.equal(preview.exit, 0, preview.stdout + preview.stderr);
  assert.deepEqual([preview.data.dry_run, preview.data.fields, preview.data.rerun], [true, { label: 'Ops' }, "jsn pa groups create --label Ops --expect-scope global --expect-update-set 'Fixture Set' --yes --profile fixture"]);
  assert.equal(posts('pa_tags').length, 0);
  const made = await run('groups', 'create', '--label', 'Ops', ...INTENT, '--yes');
  assert.deepEqual([made.exit, made.data.verified, posts('pa_tags').map(req => req.json())], [0, true, [{ label: 'Ops' }]]);

  // Operational tables write with no capture context; an update sends only what changes, and nothing when nothing does.
  const unit = await run('units', 'update', 'Count', '--template', '{0} items', '--yes');
  assert.deepEqual([unit.exit, posts('pa_units').map(req => [req.method, req.json()])], [0, [['PATCH', { format: '{0} items' }]]]);
  const same = await run('units', 'update', 'Count', '--template', '{0} items', '--yes');
  assert.deepEqual([same.exit, same.data.unchanged, posts('pa_units').length], [0, true, 1]);
  mangle = true;
  const differs = await run('units', 'create', '--name', 'Items', '--template', '{0} i', '--yes');
  assert.deepEqual([differs.exit, differs.data.verified, differs.data.differ], [1, false, [{ field: 'format', sent: '{0} i', got: '{0} x' }]]);
  mangle = false;

  const bucket = await run('buckets', 'create', '--group', 'Age (days)', '--name', '5-8', '--start', '5', '--end', '8', '--yes');
  assert.deepEqual([bucket.exit, bucket.data.warnings], [0, ['values from 8 up to 10 fall in no bucket (between 5-8 and 10+)']]);
  const scheme = await run('targetschemes', 'create', '--name', 'Strict', '--from', '-10,-5,0,5', '--colors', `Red,Red,${GREEN},Green,Green`, '--yes');
  assert.deepEqual([scheme.exit, posts('pa_target_color_schemes')[0].json()], [0, { name: 'Strict', range_from_1: '-10', range_from_2: '-5', range_from_3: '0', range_from_4: '5',
    range_color_1: RED, range_color_2: RED, range_color_3: GREEN, range_color_4: GREEN, range_end_color: GREEN }]);
  const script = await run('scripts', 'create', '--name', 'Age 2', '--table', 'incident', '--fields', 'opened_at', '--script-file', good, '--yes');
  assert.deepEqual([script.exit, posts('pa_scripts')[0].json().arguments], [0, 'opened_at']);
  // A dot-walked field counts by its first column, and a method on current is not a column.
  const walked = await run('scripts', 'create', '--name', 'Age 3', '--table', 'incident', '--fields', 'opened_at,assigned_to.department', '--script-file', walk, '--yes');
  assert.deepEqual([walked.exit, posts('pa_scripts')[1].json().arguments], [0, 'opened_at,assigned_to.department'], walked.stdout + walked.stderr);

  // Every refusal sends no write at all, and one the flags alone decide reads no PA table either.
  const writes = mock.writes().length;
  const paReads = () => mock.requests.filter(req => req.pathname.startsWith('/api/now/table/pa_')).length;
  for (const [args, why, local] of [
    [['groupmembers', 'add', '--group', 'Desk', '--indicator', 'Open incidents'], /already in Desk/],
    [['groupmembers', 'add', '--group', 'Desk', '--indicator', 'Fiscal incidents'], /uses calendar fiscal\/month, but Open incidents in the group uses standard/],
    [['groupmembers', 'add', '--group', 'Nope', '--indicator', 'Open incidents'], /No indicator group is named .{1,2}Nope/],
    [['groups', 'create', '--label', 'Desk'], /named .{1,2}Desk.{1,2} already exists/],
    [['units', 'create', '--name', 'Bad', '--template', 'items'], /--template must hold \{0\}/, 'local'],
    [['units', 'update', 'Count', '--template', 'nope'], /--template must hold \{0\}/, 'local'],
    [['units', 'create', '--name', 'A^ORname=Count', '--template', '{0}'], /--name must be one line without \^/, 'local'],
    [['buckets', 'create', '--group', BG, '--name', 'x', '--start', '3', '--end', '12'], /overlaps 0-5, 5-8, 10\+/],
    [['buckets', 'create', '--group', BG, '--name', 'x', '--start', '9', '--end', '9'], /--start 9 must be below --end 9/],
    [['buckets', 'create', '--group', BG, '--name', 'x', '--start', 'ten'], /--start must be a number/, 'local'],
    [['scripts', 'create', '--name', 'S', '--table', 'incident', '--fields', 'opened_at', '--script-file', sneaky], /reads current\.assigned_to, which is not in --fields/],
    [['scripts', 'create', '--name', 'S', '--table', 'incident', '--fields', 'nope', '--script-file', good], /incident has no field nope/],
    [['scripts', 'update', 'Age', '--table', 'problem'], /facts table cannot change: 1 indicator\(s\) and 1 breakdown mapping\(s\) use this script/],
    [['targetschemes', 'create', '--name', 'T', '--from', '0,5,5,10', '--colors', 'Red,Red,Red,Red,Red'], /Range limit 3 \(5\) must be higher than range limit 2 \(5\)/],
    [['chartschemes', 'create', '--name', 'C', '--colors', 'Red'], /--colors needs 2 to 32/, 'local'],
    [['units', 'update', 'Count'], /Give at least one field to change/, 'local'],
    [['units', 'update', 'Ghost', '--template', '{0} g'], /asked for Ghost, got Count/],
  ]) {
    const before = paReads();
    const out = await run(...args, ...INTENT, '--yes');
    assert.notEqual(out.exit, 0, args.join(' '));
    assert.match(out.stdout + out.stderr, why, args.join(' '));
    if (local) assert.equal(paReads(), before, `${args.join(' ')} read a PA table`);
  }
  assert.equal(mock.writes().length, writes);
});
