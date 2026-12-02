import test from 'node:test';
import assert from 'node:assert/strict';
import { reportsCmd } from '../src/commands/reports.js';
import { buildCLI } from '../src/cli.js';
import { isMutationCommand } from '../src/mutations.js';
import { needsMutationContext } from '../src/mutation-context.js';

const id = n => String(n).padStart(32, '0');
const TASK = id(1), INCIDENT = id(2), ME = id(30), ABEL = id(31), DESK = id(40), NETWORK = id(41), ITIL = id(50), NEW = id(99);
const dictionary = [
  { name: 'task', element: 'assignment_group', internal_type: 'reference', reference: 'sys_user_group' },
  { name: 'task', element: 'priority', internal_type: 'integer', reference: '' },
  { name: 'task', element: 'active', internal_type: 'boolean', reference: '' },
  { name: 'task', element: 'short_description', internal_type: 'string', reference: '' },
  { name: 'task', element: 'reassignment_count', internal_type: 'integer', reference: '' },
  { name: 'incident', element: 'caller_id', internal_type: 'reference', reference: 'sys_user' },
  { name: 'task', element: 'business_duration', internal_type: 'glide_duration', reference: '' },
].map((row, i) => ({ sys_id: id(100 + i), ...row }));
const TABLES = [{ sys_id: INCIDENT, name: 'incident', super_class: TASK }, { sys_id: TASK, name: 'task', super_class: '' }];
const eq = (query, field, rows) => rows.filter(row => query === `${field}=${row[field]}`);

function fixture({ existing = [], me = { sys_id: ME, user_name: 'admin', name: 'System Administrator' }, readBack = body => body, shareFails = [], count = 7, created = { sys_id: NEW } } = {}) {
  const commands = [];
  reportsCmd(fn => fn).builder({ strict() { return this; }, middleware() { return this; }, command(c) { commands.push(c); return this; } });
  const handler = commands.find(c => c.command === 'create').handler;
  const writes = [], counts = [];
  const shares = [];
  let report = null, data, meta = {};
  const rowsFor = (table, query) => {
    if (table === 'sys_db_object') return eq(query, 'name', TABLES).concat(eq(query, 'sys_id', TABLES));
    if (table === 'sys_dictionary') return dictionary;
    if (table === 'sys_report') return query === `sys_id=${NEW}` ? (report ? [report] : []) : existing.filter(row => query.startsWith(`title=${row.title}^`));
    if (table === 'sys_user_role') return eq(query, 'name', [{ sys_id: ITIL, name: 'itil' }]);
    if (table === 'sys_user_group') return eq(query, 'name', [{ sys_id: DESK, name: 'Service Desk' }, { sys_id: NETWORK, name: 'Network' }]).concat(eq(query, 'sys_id', [{ sys_id: DESK, name: 'Service Desk' }]));
    if (table === 'sys_user') return eq(query, 'user_name', [{ sys_id: ABEL, user_name: 'abel.tuter' }]);
    if (table === 'sys_report_users_groups') return query.startsWith(`report_id=${NEW}^`) ? shares : [];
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
      getCurrentUser: async () => me,
      aggregateCount: async (table, query, options) => { counts.push({ table, query, options }); if (count instanceof Error) throw count; return count; },
      create: async (table, body) => {
        writes.push({ table, body });
        if (table === 'sys_report') { report = { sys_id: NEW, ...readBack(body) }; return created; }
        const who = body.group_id || body.user_id;
        if (shareFails.includes(who)) throw Object.assign(new Error('Insufficient rights'), { status: 403 });
        shares.push({ sys_id: id(200 + shares.length), report_id: body.report_id, group_id: body.group_id || '', user_id: body.user_id || '' });
        return { sys_id: id(200 + shares.length) };
      },
      update: async () => assert.fail('create must not update'),
      delete: async () => assert.fail('create must not delete'),
    },
    ok(value, options = {}) { data = value; meta = options; },
  };
  return { writes, counts, app, get data() { return data; }, get meta() { return meta; },
    run: args => handler({ title: 'Open P1 by group', table: 'incident', type: 'bar', 'group-by': 'assignment_group', filter: 'active=true^priority=1', ...args }, app) };
}

test('create is a declared customization; list and show stay reads', () => {
  buildCLI();
  assert.equal(isMutationCommand({ _: ['reports', 'create'] }), true);
  assert.equal(needsMutationContext({ _: ['reports', 'create'] }), true);
  for (const verb of ['list', 'show']) assert.equal(isMutationCommand({ _: ['reports', verb] }), false, verb);
});

test('without --yes it previews the record and the filter\'s row count, and writes nothing', async () => {
  const f = fixture();
  await f.run({});
  assert.deepEqual(f.writes, []);
  assert.equal(f.data.dry_run, true);
  assert.deepEqual(f.data.write, { title: 'Open P1 by group', table: 'incident', type: 'bar', field: 'assignment_group', aggregate: 'COUNT', sumfield: '', filter: 'active=true^priority=1', user: ME, roles: '' });
  assert.deepEqual([f.data.matches, f.counts], [7, [{ table: 'incident', query: 'active=true^priority=1', options: { strict: true } }]]);
  assert.equal(f.data.rerun, "jsn reports create --title 'Open P1 by group' --table incident --type bar --filter active=true^priority=1 --group-by assignment_group --yes");
  assert.match(f.data._formatted, /^Preview: would create bar report "Open P1 by group" on incident, count by assignment_group; visible to you only; its filter matches 7 incident row\(s\) now\./);
});

test('--yes writes one report private to the signed-in user and reads it back', async () => {
  const f = fixture();
  await f.run({ yes: true });
  assert.deepEqual(f.writes, [{ table: 'sys_report', body: { title: 'Open P1 by group', table: 'incident', type: 'bar', field: 'assignment_group', aggregate: 'COUNT', sumfield: '', filter: 'active=true^priority=1', user: ME, roles: '' } }]);
  assert.deepEqual([f.data.sys_id, f.data.verified, f.data.visible_to, f.data.update_set.name], [NEW, true, 'me', 'Reports work']);
  assert.match(f.data._formatted, new RegExp(`^Created bar report "Open P1 by group" on incident, count by assignment_group; visible to you only \\[${NEW}\\]; its filter matches 7 incident row\\(s\\) now; update set Reports work\\.$`));
  assert.equal(f.meta.breadcrumbs[0].cmd, `jsn reports show ${NEW}`);
});

test('everyone with roles, aggregates and scores write the platform\'s stored values', async () => {
  const f = fixture();
  await f.run({ yes: true, 'visible-to': 'everyone', roles: 'itil', type: 'pie', aggregate: 'avg', field: 'reassignment_count' });
  assert.deepEqual([f.writes[0].body.user, f.writes[0].body.roles, f.writes[0].body.aggregate, f.writes[0].body.sumfield], ['GLOBAL', 'itil', 'AVG', 'reassignment_count']);
  const duration = fixture();
  await duration.run({ yes: true, aggregate: 'avg', field: 'business_duration' });
  assert.deepEqual([duration.writes[0].body.aggregate, duration.writes[0].body.sumfield], ['AVG', 'business_duration'], 'average resolve time is the platform\'s own example');
  const score = fixture();
  await score.run({ yes: true, type: 'single_score', 'group-by': undefined, aggregate: 'count_distinct', field: 'caller_id', filter: undefined });
  assert.deepEqual(score.writes[0].body, { title: 'Open P1 by group', table: 'incident', type: 'single_score', field: '', aggregate: 'COUNT(DISTINCT', sumfield: 'caller_id', filter: '', user: ME, roles: '' });
  assert.equal(score.counts[0].query, '', 'a report with no filter counts every row');
  const list = fixture();
  await list.run({ yes: true, type: 'list', 'group-by': undefined });
  assert.equal(list.writes[0].body.type, 'list');
});

test('--groups and --users share it: user is group and one row each, read back', async () => {
  const f = fixture();
  await f.run({ yes: true, groups: 'Service Desk,Network', users: 'abel.tuter' });
  assert.deepEqual(f.writes.map(w => [w.table, w.body.user ?? w.body.group_id ?? '', w.body.user_id ?? '']), [
    ['sys_report', 'group', ''], ['sys_report_users_groups', DESK, ''], ['sys_report_users_groups', NETWORK, ''], ['sys_report_users_groups', '', ABEL]]);
  assert.ok(f.writes.slice(1).every(w => w.body.report_id === NEW));
  assert.deepEqual(f.data.shares, { groups: [{ sys_id: DESK, name: 'Service Desk' }, { sys_id: NETWORK, name: 'Network' }], users: [{ sys_id: ABEL, name: 'abel.tuter' }] });
  assert.match(f.data._formatted, /visible to the groups and users given \(Service Desk, Network, abel\.tuter\)/);
});

test('every refused input writes nothing, and the checks that need no instance read nothing', async () => {
  const local = [
    [{ title: '  ' }, /nonempty --title/], [{ table: 'incident.x' }, /--table must be a table name/], [{ filter: '^ORDERBYnumber' }, /needs at least one condition/], [{ title: 'a\nb' }, /line breaks/], [{ type: 'line' }, /--type must be one of .*use jsn records create/], [{ aggregate: 'median' }, /--aggregate must be one of/],
    [{ 'group-by': 'assigned_to.department' }, /dot-walked/], [{ aggregate: 'sum' }, /needs --field/], [{ field: 'priority' }, /give --aggregate/],
    [{ type: 'list', 'group-by': undefined, aggregate: 'sum', field: 'priority' }, /list report .* no --aggregate/], [{ 'group-by': undefined }, /bar report needs --group-by/],
    [{ type: 'single_score' }, /single_score .* no --group-by/], [{ 'visible-to': 'team' }, /--visible-to takes me or everyone/],
    [{ 'visible-to': 'everyone', groups: 'Network' }, /not both/], [{ roles: 'itil' }, /--roles narrows a report visible to everyone/],
  ];
  for (const [args, message] of local) {
    const f = fixture();
    const reads = [];
    const listed = f.app.sdk.list;
    f.app.sdk.list = f.app.sdk.listStrict = async (...a) => { reads.push(a[0]); return listed(...a); };
    await assert.rejects(f.run(args), message, JSON.stringify(args));
    assert.deepEqual([f.writes.length, reads.length, f.counts.length], [0, 0, 0], JSON.stringify(args));
  }
  const remote = [
    [{ title: 'Taken' }, /already exists/, { existing: [{ sys_id: id(98), title: 'Taken' }] }], [{ table: 'no_such_table' }, /Cannot verify table no_such_table/],
    [{ 'group-by': 'nope' }, /incident has no field nope \(--group-by\)/], [{ aggregate: 'max', field: 'nope' }, /no field nope \(--field\)/],
    [{ aggregate: 'sum', field: 'short_description' }, /short_description is string; --aggregate sum needs a number field/],
    [{ filter: 'no_field=1' }, /no_field/], [{ 'visible-to': 'everyone', roles: 'itil,ghost' }, /ghost/], [{ groups: 'Service Desk,Ghosts' }, /Ghosts/],
    [{ users: 'nobody' }, /nobody/], [{}, /Cannot tell which user is signed in/, { me: null }],
    [{}, /stats down/, { count: new Error('stats down') }],
  ];
  for (const [args, message, options] of remote) {
    const f = fixture(options);
    await assert.rejects(f.run({ yes: true, ...args }), message, JSON.stringify(args));
    assert.equal(f.writes.length, 0, JSON.stringify(args));
  }
});

test('a write that does not read back, and a share row that fails, exit nonzero after the write', async () => {
  const drift = fixture({ readBack: body => ({ ...body, filter: 'active=true' }) });
  await assert.rejects(drift.run({ yes: true }), /Write-back verification failed for sys_report\/0+99: filter\. The report may exist/);
  assert.equal(drift.writes.length, 1);
  const lost = fixture({ readBack: () => ({}) });
  await assert.rejects(lost.run({ yes: true }), /Write-back verification failed/);
  const blank = fixture({ created: {} });
  await assert.rejects(blank.run({ yes: true }), /returned no sys_id/);
  assert.equal(blank.writes.length, 1);
  const unread = fixture();
  const listed = unread.app.sdk.listStrict;
  unread.app.sdk.listStrict = async (table, ...rest) => table === 'sys_report_users_groups' ? Promise.reject(new Error('Forbidden')) : listed(table, ...rest);
  await assert.rejects(unread.run({ yes: true, groups: 'Network' }), /Report 0+99 was written, but its share rows could not be read back \(Forbidden\)/);
  const denied = fixture({ shareFails: [NETWORK] });
  await assert.rejects(denied.run({ yes: true, groups: 'Service Desk,Network' }), /was written, but its sharing is not as asked; not shared with Network; failed: Network \(Insufficient rights\)/);
  assert.equal(denied.writes.length, 3);
});
