import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createYamlWorkflowMock, failure, json } from './helpers/yaml-workflow-mock.js';

const id = c => c.repeat(32);
const BOARD = id('1'), TAB = id('2'), TOP = id('3'), CANVAS = id('4'), OTHER = id('5');
const USER = id('6'), GROUP = id('7'), ITIL = id('8'), ADMIN_ROLE = id('9'), VIZ = id('a'), INDICATOR = id('b'), BREAKDOWN = id('c');
const W = { filter: id('d'), incident: id('e'), change: id('f'), score: 'd'.repeat(31) + 'e', library: 'e'.repeat(31) + 'f', dead: 'f'.repeat(31) + 'a', gone: 'a'.repeat(31) + 'b' };
const widget = (sys_id, props, more = {}) => ({ sys_id, canvas: CANVAS, name: '', component: id('0'), x: '0', y: '0', w: '12', h: '8', component_props: JSON.stringify(props), ...more });
const source = (table, filterQuery = '') => ({ dataSources: [{ id: 'd1', sourceType: 'table', tableOrViewName: table, filterQuery }], metrics: [{ dataSource: 'd1', aggregateFunction: 'COUNT' }] });

// deny: a table whose reads are refused; hide: a table whose reads come back empty while the
// count says one row matched, as when ACLs drop rows from the page.
async function world(t, deny, hide) {
  return createYamlWorkflowMock(t, {
    route: req => req.method !== 'GET' ? undefined : req.pathname === `/api/now/table/${deny}` ? failure(403, 'Insufficient rights')
      : req.pathname === `/api/now/table/${hide}` ? json({ result: [] }, { headers: { 'X-Total-Count': '1' } }) : undefined,
    tables: {
      par_dashboard: [{ sys_id: BOARD, name: 'Desk', active: 'true' }, { sys_id: OTHER, name: 'Hidden', active: 'true' }],
      par_dashboard_tab: [{ sys_id: TAB, dashboard: BOARD, name: 'Work', order: '0', active: 'true' }],
      par_dashboard_canvas: [{ sys_id: TOP, dashboard: BOARD, dashboard_tab: '', layout: '' }, { sys_id: CANVAS, dashboard: BOARD, dashboard_tab: TAB, layout: JSON.stringify([{ sys_id: W.filter }, { sys_id: W.gone }]) }],
      par_dashboard_widget: [
        widget(W.filter, { filterName: 'Priority', filterComponentType: 'multiselect', datasource: { type: 'table', table: { id: 'incident' }, field: { id: 'priority' } }, targets: [{ type: 'table', table: { id: 'incident' }, field: { id: 'priority' } }, { type: 'table', table: { id: 'change_request' }, field: { id: 'priority' } }] }),
        widget(W.dead, { filterName: 'Problem', targets: [{ type: 'table', table: { id: 'problem' }, field: { id: 'state' } }] }),
        widget(W.incident, { headerTitle: 'Open', ...source('incident', 'active=true') }),
        widget(W.change, { headerTitle: 'Changes', followFilters: false, ...source('change_request') }),
        widget(W.score, { headerTitle: 'Old', ...source('u_gone') }),
        widget(W.library, {}, { stored_component: VIZ, name: 'By breakdown' }),
      ],
      par_component: [{ sys_id: VIZ, name: 'Lib', sys_class_name: 'par_visualization', properties: JSON.stringify({ dataSources: [{ id: 'd1', sourceType: 'indicator', uuid: { indicator: INDICATOR } }] }) }],
      pa_indicators: [{ sys_id: INDICATOR, name: 'Open incidents' }],
      pa_indicator_breakdowns: [{ sys_id: id('0'), indicator: INDICATOR, breakdown: BREAKDOWN }],
      sys_db_object: [{ sys_id: id('0'), name: 'incident' }, { sys_id: id('0'), name: 'change_request' }],
      sys_ux_macroponent: [{ sys_id: id('0'), name: 'Single score' }],
      par_dashboard_permission: [
        { sys_id: id('0'), dashboard: BOARD, role: ITIL, user: '', group: '', can_read: 'true', can_write: 'false', can_share: 'false', owner: 'false' },
        { sys_id: '0'.repeat(31) + '1', dashboard: BOARD, group: GROUP, user: '', role: '', can_read: 'true', can_write: 'true', can_share: 'false', owner: 'false' },
        { sys_id: '0'.repeat(31) + '2', dashboard: BOARD, user: id('3'), group: '', role: '', can_read: 'true', can_write: 'true', can_share: 'true', owner: 'true' },
      ],
      par_dashboard_visibility: [],
      par_dashboard_filter: [],
      sys_user: [{ sys_id: USER, user_name: 'beth', name: 'Beth', active: 'true' }, { sys_id: id('3'), user_name: 'old', name: 'Old', active: 'false' }],
      sys_user_has_role: [{ sys_id: id('0'), user: USER, role: ITIL, state: 'active' }, { sys_id: id('2'), user: USER, role: ADMIN_ROLE, state: 'requested' }],
      sys_user_grmember: [{ sys_id: id('0'), user: USER, group: GROUP }],
      sys_user_role: [{ sys_id: ITIL, name: 'itil' }, { sys_id: ADMIN_ROLE, name: 'dashboard_admin' }],
      sys_user_group: [{ sys_id: GROUP, name: 'Desk', active: 'true' }],
    },
  });
}

test('dashboards access names the rows that give a user each right, and refuses a bad --user or a denied read without reporting access', async t => {
  const mock = await world(t);
  const out = await mock.run(['dashboards', 'access', BOARD, '--user', 'beth']);
  assert.equal(out.exit, 0, out.stdout + out.stderr);
  assert.deepEqual(out.data.rows.map(row => [row.subject.type, row.read, row.write, row.share]), [['role', true, false, false], ['group', true, true, false], ['user', true, true, true]]);
  assert.deepEqual([out.data.admins_only, out.data.user.read, out.data.user.write, out.data.user.share, out.data.user.why.write], [false, true, true, false, `row ${'0'.repeat(31)}1`]);
  // The group row is matched by the membership's raw sys_id; an admin role answers for every right.
  mock.table('sys_user_has_role').push({ sys_id: id('1'), user: USER, role: ADMIN_ROLE, state: 'active' });
  const admin = await mock.run(['dashboards', 'access', BOARD, '--user', USER]);
  assert.deepEqual([admin.data.user.admin_role, admin.data.user.share, admin.data.user.why.share], ['dashboard_admin', true, 'role dashboard_admin']);
  const none = await mock.run(['dashboards', 'access', OTHER]);
  assert.deepEqual([none.exit, none.data.rows, none.data.admins_only], [0, [], true]);

  const before = mock.requests.length;
  for (const bad of [' ', 'beth^active=false']) {
    const refused = await mock.run(['dashboards', 'access', BOARD, '--user', bad]);
    assert.notEqual(refused.exit, 0);
    assert.match(refused.stdout + refused.stderr, /--user must be/);
  }
  assert.equal(mock.requests.length, before);
  const hidden = await (await world(t, null, 'par_dashboard_permission')).run(['dashboards', 'access', OTHER]);
  assert.deepEqual([hidden.exit, hidden.data.hidden_rows, hidden.data.admins_only], [0, 1, null]);
  const denied = await (await world(t, 'par_dashboard_permission')).run(['dashboards', 'access', BOARD]);
  assert.deepEqual([denied.exit !== 0, denied.ok], [true, false]);
});

test('dashboards filters and audit match targets to the widgets that read them, and audit names missing sources, admin-only dashboards and stale rows', async t => {
  const mock = await world(t);
  const shown = await mock.run(['dashboards', 'show', BOARD]);
  const lib = shown.data.widgets.find(item => item.sys_id === W.library);
  assert.deepEqual([lib.reads_from, lib.reads[0].indicator, lib.follows_filters, shown.data.widgets.find(item => item.sys_id === W.change).follows_filters], ['library', INDICATOR, true, false]);
  // An empty layout is laid out from the rows, never compared; the tab's stale copy is.
  const canvas = sysId => shown.data.canvases.find(item => item.sys_id === sysId);
  assert.deepEqual([canvas(TOP).laid_out_from_rows, Boolean(canvas(TOP).layout_mismatch), canvas(CANVAS).laid_out_from_rows, canvas(CANVAS).layout_mismatch.layout_only], [true, false, undefined, [W.gone]]);

  const filters = await mock.run(['dashboards', 'filters', BOARD]);
  assert.equal(filters.exit, 0, filters.stdout + filters.stderr);
  const [priority, problem] = filters.data.filters;
  // change_request is read only by a widget that ignores filters, so that target narrows nothing.
  assert.deepEqual(priority.targets.map(target => [target.table, target.applies_to.map(item => item.sys_id)]), [['incident', [W.incident]], ['change_request', []]]);
  assert.deepEqual([priority.source, priority.applies_to_nothing, problem.applies_to_nothing], [{ table: 'incident', field: 'priority' }, false, true]);

  const audit = await mock.run(['dashboards', 'audit']);
  assert.equal(audit.exit, 0, audit.stdout + audit.stderr);
  const kinds = audit.data.findings.map(item => `${item.dashboard.name}:${item.kind}`).sort();
  assert.deepEqual(kinds, ['Desk:filter_applies_to_nothing', 'Desk:layout_mismatch', 'Desk:missing_table', 'Desk:permission_subject_inactive', 'Hidden:admins_only']);
  // The empty layout above the tabs is no finding; the tab's copy names a widget with no row and misses five.
  assert.match(audit.data.findings.find(item => item.kind === 'layout_mismatch').detail, new RegExp(`layout only ${W.gone}; rows only (${'[0-9a-f]{32}'}, ){4}[0-9a-f]{32}$`));

  // Bounds are checked before any request, and a denied read fails rather than reporting a clean audit.
  const before = mock.requests.length;
  assert.notEqual((await mock.run(['dashboards', 'audit', '--limit', '101'])).exit, 0);
  assert.equal(mock.requests.length, before);
  // A lookup ACLs trimmed reports nothing missing from it; hidden permission rows leave admin-only unjudged.
  const trimmed = await (await world(t, null, 'sys_db_object')).run(['dashboards', 'audit']);
  assert.deepEqual([trimmed.data.hidden_rows, trimmed.data.findings.some(item => item.kind === 'missing_table')], [{ sys_db_object: 1 }, false]);
  const unjudged = await (await world(t, null, 'par_dashboard_permission')).run(['dashboards', 'audit']);
  assert.equal(unjudged.data.findings.some(item => item.kind === 'admins_only'), false);
  const denied = await (await world(t, 'sys_db_object')).run(['dashboards', 'audit']);
  assert.deepEqual([denied.exit !== 0, denied.ok], [true, false]);
});
