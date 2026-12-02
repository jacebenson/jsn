import test from 'node:test';
import assert from 'node:assert/strict';
import { reportsCmd } from '../src/commands/reports.js';
import { buildCLI } from '../src/cli.js';
import { isMutationCommand } from '../src/mutations.js';
import { needsMutationContext } from '../src/mutation-context.js';

const id = n => String(n).padStart(32, '0');
const TASK = id(1), INCIDENT = id(2), ME = id(30), ABEL = id(31), DESK = id(40), NETWORK = id(41), REPORT = id(90), OTHER = id(91);
const dictionary = [
  { name: 'task', element: 'assignment_group', internal_type: 'reference', reference: 'sys_user_group' },
  { name: 'task', element: 'priority', internal_type: 'integer', reference: '' },
  { name: 'task', element: 'active', internal_type: 'boolean', reference: '' },
  { name: 'task', element: 'reassignment_count', internal_type: 'integer', reference: '' },
].map((row, i) => ({ sys_id: id(100 + i), ...row }));
const TABLES = [{ sys_id: INCIDENT, name: 'incident', super_class: TASK }, { sys_id: TASK, name: 'task', super_class: '' }];
const eq = (query, field, rows) => rows.filter(row => query === `${field}=${row[field]}`);
const stored = (extra = {}) => ({ sys_id: REPORT, title: 'Open P1 by group', table: 'incident', type: 'bar', field: 'assignment_group', aggregate: 'COUNT', sumfield: 'reassignment_count',
  filter: 'active=true^priority=1', user: 'GLOBAL', roles: '', ...extra });

function fixture({ report = stored(), shares = [], deleteFails = false, deleteIgnored = false, createThrows = false, foreign = false, readBack = body => body } = {}) {
  const commands = [];
  reportsCmd(fn => fn).builder({ strict() { return this; }, middleware() { return this; }, command(c) { commands.push(c); return this; } });
  const handler = commands.find(c => c.command === 'update <report>').handler;
  const writes = [];
  let row = { ...report }, held = shares.map(s => ({ ...s })), data, meta = {};
  const reports = () => [row, { ...stored(), sys_id: OTHER, title: 'Taken title' }];
  const rowsFor = (table, query) => {
    if (table === 'sys_db_object') return eq(query, 'name', TABLES).concat(eq(query, 'sys_id', TABLES));
    if (table === 'sys_dictionary') return dictionary;
    if (table === 'sys_report') return reports().filter(r => query.startsWith(`sys_id=${r.sys_id}`) || query.startsWith(`title=${r.title}^`));
    if (table === 'sys_user_group') return eq(query, 'name', [{ sys_id: DESK, name: 'Service Desk' }, { sys_id: NETWORK, name: 'Network' }]);
    if (table === 'sys_user') return eq(query, 'user_name', [{ sys_id: ABEL, user_name: 'abel.tuter' }]);
    if (table === 'sys_report_users_groups') return query.startsWith(`report_id=${REPORT}^`) ? (foreign ? [...held, { sys_id: id(299), report_id: OTHER, group_id: DESK, user_id: '' }] : held) : [];
    return [];
  };
  const list = async (table, params, opts = {}) => {
    const rows = rowsFor(table, params.get('sysparm_query'));
    if (opts.responseMetadata) opts.responseMetadata.total = rows.length;
    return rows;
  };
  const app = {
    requireInstance() {},
    getEffectiveInstance: () => 'https://fixture.invalid',
    mutationContext: { update_set: { name: 'Reports work', sys_id: id(70) } },
    sdk: {
      list, listStrict: list,
      getCurrentUser: async () => ({ sys_id: ME, user_name: 'admin' }),
      aggregateCount: async () => 3,
      create: async (table, body) => { writes.push({ op: 'create', table, body }); held.push({ sys_id: id(300 + held.length), report_id: body.report_id, group_id: body.group_id || '', user_id: body.user_id || '' }); if (createThrows) throw new Error('timed out'); return { sys_id: id(300) }; },
      update: async (table, sysId, body) => { writes.push({ op: 'update', table, sysId, body }); row = { ...row, ...readBack(body) }; return row; },
      delete: async (table, sysId) => { writes.push({ op: 'delete', table, sysId }); if (deleteFails) throw new Error('Insufficient rights'); if (!deleteIgnored) held = held.filter(s => s.sys_id !== sysId); },
    },
    ok(value, options = {}) { data = value; meta = options; },
  };
  return { writes, app, get data() { return data; }, get meta() { return meta; }, run: args => handler({ report: 'Open P1 by group', ...args }, app) };
}

test('update is a declared customization', () => {
  buildCLI();
  assert.equal(isMutationCommand({ _: ['reports', 'update', 'x'] }), true);
  assert.equal(needsMutationContext({ _: ['reports', 'update', 'x'] }), true);
});

test('without --yes it previews only the fields that change, and writes nothing', async () => {
  const f = fixture();
  f.app.sdk.getCurrentUser = async () => assert.fail('who can see it is not touched, so the signed-in user is not read');
  await f.run({ filter: 'active=true^priority<=2' });
  assert.deepEqual(f.writes, []);
  assert.deepEqual([f.data.dry_run, f.data.write, f.data.changes], [true, { filter: 'active=true^priority<=2' }, { filter: { from: 'active=true^priority=1', to: 'active=true^priority<=2' } }]);
  assert.equal(f.data.rerun, "jsn reports update 'Open P1 by group' --filter 'active=true^priority<=2' --yes");
  assert.match(f.data._formatted, new RegExp(`^Preview: would change "Open P1 by group" \\[${REPORT}\\]: filter active=true\\^priority=1 -> active=true\\^priority<=2; its filter matches 3 row\\(s\\) now\\.`));
});

test('--yes writes the changed fields only and reads them back', async () => {
  const f = fixture();
  await f.run({ yes: true, title: 'Open P1 and P2 by group', filter: '' });
  assert.deepEqual(f.writes, [{ op: 'update', table: 'sys_report', sysId: REPORT, body: { title: 'Open P1 and P2 by group', filter: '' } }]);
  assert.deepEqual([f.data.sys_id, f.data.verified, f.data.visible_to], [REPORT, true, 'everyone']);
  assert.match(f.data._formatted, /^Changed "Open P1 by group" \[0+90\]: title Open P1 by group -> Open P1 and P2 by group; filter active=true\^priority=1 -> \(empty\); its filter matches 3 row\(s\) now; update set Reports work\.$/);
  assert.equal(f.meta.breadcrumbs[0].cmd, `jsn reports show ${REPORT}`);
});

test('switching type writes only what matters: a score ignores its old group-by, a sum keeps its field', async () => {
  const score = fixture();
  await score.run({ yes: true, type: 'single_score' });
  assert.deepEqual(score.writes[0].body, { type: 'single_score' }, 'the old group-by is left, as the platform leaves it');
  const sum = fixture({ report: stored({ aggregate: 'SUM' }) });
  await sum.run({ yes: true, type: 'pie' });
  assert.deepEqual(sum.writes[0].body, { type: 'pie' }, 'the stored sum field still applies');
  const counted = fixture({ report: stored({ aggregate: 'SUM' }) });
  await counted.run({ yes: true, aggregate: 'count' });
  assert.deepEqual(counted.writes[0].body, { aggregate: 'COUNT' });
});

test('--groups and --users replace the share rows: missing ones are added, others deleted, then read back', async () => {
  const f = fixture({ shares: [{ sys_id: id(200), report_id: REPORT, group_id: DESK, user_id: '' }, { sys_id: id(201), report_id: REPORT, group_id: '', user_id: ABEL }] });
  await f.run({ yes: true, groups: 'Service Desk,Network' });
  assert.deepEqual(f.writes, [
    { op: 'update', table: 'sys_report', sysId: REPORT, body: { user: 'group' } },
    { op: 'delete', table: 'sys_report_users_groups', sysId: id(201) },
    { op: 'create', table: 'sys_report_users_groups', body: { report_id: REPORT, group_id: NETWORK } }]);
  assert.match(f.data._formatted, /user GLOBAL -> group; share with Network; remove 1 other share row\(s\)/);
  const me = fixture();
  await me.run({ yes: true, 'visible-to': 'me' });
  assert.deepEqual(me.writes[0].body, { user: ME });
});

test('every refusal writes nothing', async () => {
  const cases = [
    [{ report: 'No such report' }, /not found/], [{}, /reports update changes .* reports only/, { report: stored({ type: 'line' }) }],
    [{ title: 'Taken title' }, /A report titled Taken title already exists \(0+91\)/], [{}, /Nothing to change/], [{ filter: 'active=true^priority=1' }, /Nothing to change/],
    [{ type: 'trend' }, /--type must be one of/], [{ type: 'single_score', 'group-by': 'priority' }, /takes no --group-by/], [{ type: 'list', aggregate: 'sum', field: 'priority' }, /takes no --aggregate/],
    [{ 'group-by': 'nope' }, /no field nope/], [{ filter: 'nope=1' }, /nope/], [{ groups: 'Ghosts' }, /Ghosts/], [{ roles: 'itil' }, /give --visible-to everyone/],
    [{ 'visible-to': 'me', groups: 'Network' }, /not both/],
  ];
  for (const [args, message, options] of cases) {
    const f = fixture(options);
    await assert.rejects(f.run({ yes: true, ...args }), message, JSON.stringify(args));
    assert.equal(f.writes.length, 0, JSON.stringify(args));
  }
  const own = fixture();
  await own.run({ yes: true, title: 'Open P1 by group', filter: 'priority=1' });
  assert.deepEqual(own.writes[0].body, { filter: 'priority=1' }, 'its own title is not a clash');
});

test('a change that does not read back, or sharing that does not stick, exits nonzero after the write', async () => {
  const drift = fixture({ readBack: body => ({ ...body, filter: 'active=true' }) });
  await assert.rejects(drift.run({ yes: true, filter: 'priority=2' }), /Write-back verification failed for sys_report\/0+90: filter/);
  const stuck = fixture({ deleteFails: true, shares: [{ sys_id: id(201), report_id: REPORT, group_id: '', user_id: ABEL }] });
  await assert.rejects(stuck.run({ yes: true, groups: 'Network' }), new RegExp(`its sharing is not as asked; still shared with ${ABEL}; failed: share row 0+201 \\(Insufficient rights\\)`));
  const kept = fixture({ deleteIgnored: true, shares: [{ sys_id: id(201), report_id: REPORT, group_id: '', user_id: ABEL }] });
  await assert.rejects(kept.run({ yes: true, groups: 'Network' }), new RegExp(`its sharing is not as asked; still shared with ${ABEL}\\. Inspect`), 'a delete that answers but leaves the row');
  const late = fixture({ createThrows: true });
  await assert.rejects(late.run({ yes: true, groups: 'Network' }), /its sharing is not as asked; failed: Network \(timed out\)\. Inspect/, 'a failed write is reported even when the row appears');
  const foreign = fixture({ foreign: true });
  await assert.rejects(foreign.run({ yes: true, groups: 'Network' }), /did not return the share rows of 0+90/);
  assert.equal(foreign.writes.length, 0, 'a share row of another report stops the plan before any write');
});

test('what the report already holds is not checked again: a dynamic filter, a twin title, a dot-walked group-by', async () => {
  const dynamic = fixture({ report: stored({ filter: 'assigned_to=javascript:gs.getUserID()^opened_atONToday@javascript:gs.beginningOfToday()@javascript:gs.endOfToday()' }) });
  await dynamic.run({ yes: true, title: 'My P1 today' });
  assert.deepEqual(dynamic.writes[0].body, { title: 'My P1 today' });
  await assert.rejects(fixture({ report: stored({ filter: 'assigned_to=javascript:gs.getUserID()' }) }).run({ yes: true, filter: 'assigned_to=javascript:gs.getUserID()^priority=2' }), /unsupported/, 'a new dynamic filter is still refused');
  const ordered = fixture({ report: stored({ filter: 'ORDERBYpriority' }) });
  await ordered.run({ yes: true, title: 'All by group' });
  assert.deepEqual(ordered.writes[0].body, { title: 'All by group' }, 'a stored filter of ordering only');
  const twin = fixture({ report: stored({ title: 'Taken title' }) });
  await twin.run({ report: REPORT, yes: true, filter: 'priority=2' });
  assert.deepEqual(twin.writes[0].body, { filter: 'priority=2' });
  const walked = fixture({ report: stored({ field: 'assignment_group.manager' }) });
  await walked.run({ yes: true, filter: 'priority=2' });
  assert.deepEqual(walked.writes[0].body, { filter: 'priority=2' });
  await assert.rejects(fixture().run({ yes: true, 'group-by': 'assignment_group.manager' }), /dot-walked/, 'a new dot-walk is still refused');
});

test('a stale stored value is never carried into a new aggregate or chart', async () => {
  const sum = fixture();
  await assert.rejects(sum.run({ yes: true, aggregate: 'sum' }), /--aggregate sum needs --field/, 'the leftover sumfield of a Count report');
  const bar = fixture({ report: stored({ type: 'single_score' }) });
  await assert.rejects(bar.run({ yes: true, type: 'bar' }), /needs --group-by/, 'the leftover field of a single score');
  assert.equal(sum.writes.length + bar.writes.length, 0);
});
