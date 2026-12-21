import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createYamlWorkflowMock, json } from './helpers/yaml-workflow-mock.js';

const id = c => c.repeat(32);
const VIZ = id('1'), OWNER_ROW = id('2'), ITIL_ROW = id('3'), ITIL = id('4'), USER = id('5'), BOARD = id('6'), TAB = id('7'), CANVAS = id('8'), WIDGET = id('9'), EXPORT = id('a'), SCHEDULE = id('b');
const SCORE = 'd24d53f60350de7a652caf3188a46ed2';
const props = JSON.stringify({ headerTitle: 'Open', dataSources: [{ id: 'd1', sourceType: 'table', tableOrViewName: 'incident', filterQuery: 'active=true' }], metrics: [{ id: 'm1', dataSource: 'd1', aggregateFunction: 'COUNT' }] });

async function world(t, hide) {
  let mock;
  mock = await createYamlWorkflowMock(t, {
    route: req => {
      if (hide && req.method === 'GET' && req.pathname === `/api/now/table/${hide}`) return json({ result: [] }, { headers: { 'X-Total-Count': '1' } });
      // The instance deletes a visualisation's permission rows with it.
      const gone = req.method === 'DELETE' && req.pathname.match(/^\/api\/now\/table\/par_visualization\/(\w+)$/)?.[1];
      if (gone) { const rows = mock.table('par_visualization_permission'); for (let at = rows.length - 1; at >= 0; at--) if (rows[at].component === gone) rows.splice(at, 1); }
      return undefined;
    },
  });
  const c = mock.context;
  const tables = {
    par_visualization: [{ sys_id: VIZ, name: 'Open incidents', active: 'true', macroponent: SCORE, properties: props, sys_scope: c.scope }],
    par_visualization_permission: [{ sys_id: OWNER_ROW, component: VIZ, user: c.user, owner: 'true', write: 'true', can_share: 'true' }, { sys_id: ITIL_ROW, component: VIZ, role: ITIL, owner: 'false', write: 'false', can_share: 'true' }],
    sys_user: [{ sys_id: USER, user_name: 'beth', name: 'Beth', active: 'true' }],
    sys_user_role: [{ sys_id: ITIL, name: 'itil' }],
    sys_user_has_role: [{ sys_id: id('c'), user: USER, role: ITIL, state: 'active' }],
    par_dashboard: [{ sys_id: BOARD, name: 'Desk', active: 'true', sys_scope: c.scope }],
    par_dashboard_tab: [{ sys_id: TAB, dashboard: BOARD, name: 'Work', order: '0', active: 'true' }],
    par_dashboard_canvas: [{ sys_id: CANVAS, dashboard: BOARD, dashboard_tab: TAB, layout: JSON.stringify([{ sys_id: WIDGET }]) }],
    par_dashboard_widget: [{ sys_id: WIDGET, canvas: CANVAS, name: '', component: SCORE, stored_component: VIZ, x: '0', y: '0', w: '12', h: '14', component_props: props }],
    par_export_visualization: [{ sys_id: EXPORT, visualizations: `${id('e')},${VIZ}`, file_type: 'pdf' }],
    sysauto_par: [{ sys_id: SCHEDULE, name: 'Weekly', to_export: EXPORT, active: 'true' }],
    sys_ux_macroponent: [{ sys_id: SCORE, name: 'Single score' }],
    sys_dictionary: [{ sys_id: id('d'), name: 'incident', element: 'active', internal_type: 'boolean', reference: '' }, { sys_id: id('f'), name: 'incident', element: 'priority', internal_type: 'integer', reference: '' }],
  };
  for (const [table, rows] of Object.entries(tables)) for (const row of rows) mock.add(table, row);
  return { mock, run: (...args) => mock.run(['visualizations', ...args, '--expect-scope', 'global', '--expect-update-set', 'Fixture Set']) };
}

test('visualizations show who has one and where it is used, create, update, share and delete one, and dashboards add-widget places one', async t => {
  const { mock, run } = await world(t);
  const shown = await mock.run(['viz', 'show', 'Open incidents', '--user', 'beth']);
  assert.equal(shown.exit, 0, shown.stdout + shown.stderr);
  const d = shown.data;
  assert.deepEqual([d.reads[0].table, d.permissions.map(row => [row.sys_id, row.write, row.share]), d.user.why, d.usage.dashboards[0].dashboard.sys_id, d.usage.exports],
    ['incident', [[OWNER_ROW, true, true], [ITIL_ROW, false, true]], { read: `row ${ITIL_ROW}`, write: null, share: `row ${ITIL_ROW}` }, BOARD, [{ sys_id: EXPORT, schedule: { sys_id: SCHEDULE, name: 'Weekly', active: true }, file_type: 'pdf' }]]);

  // Bad input, and a visualisation in use, write nothing; neither does a preview.
  for (const [args, why] of [[['create', '--name', 'X', '--type', 'score', '--table', 'In Cident', '--yes'], /--table must be a table name/], [['share', VIZ, '--role', 'itil', '--user', 'beth', '--yes'], /exactly one of/],
    [['delete', VIZ, '--yes'], /placed in 1 dashboard widget\(s\) and 1 scheduled export/], [['update', VIZ, '--name', 'Open incidents', '--yes'], /already has those values/], [['create', '--name', 'New', '--type', 'score', '--table', 'incident'], /"preview":true/]]) {
    const out = await run(...args);
    assert.match(out.stdout + out.stderr, why, args.join(' '));
  }
  assert.equal(mock.writes().length, 0);

  const made = await run('create', '--name', 'New', '--type', 'score', '--table', 'incident', '--filter', 'active=true', '--yes');
  assert.equal(made.exit, 0, made.stdout + made.stderr);
  const [viz, owner] = mock.writes().map(req => [req.pathname.split('/')[4], req.json()]);
  const newId = made.data.result.visualization.sys_id;
  assert.deepEqual([viz[0], viz[1].macroponent, JSON.parse(viz[1].properties).dataSources[0].filterQuery, owner], ['par_visualization', SCORE, 'active=true', ['par_visualization_permission', { component: newId, user: mock.context.user, owner: 'true', write: 'true', can_share: 'true' }]]);
  mock.table('par_visualization').find(row => row.sys_id === newId).sys_scope = mock.context.scope; // the instance stamps the scope

  const filtered = await run('update', newId, '--filter', 'active=true^priority=1', '--name', 'New P1', '--yes');
  assert.equal(filtered.exit, 0, filtered.stdout + filtered.stderr);
  assert.equal(JSON.parse(mock.writes().at(-1).json().properties).dataSources[0].filterQuery, 'active=true^priority=1');
  // A list keeps its query at the top of its props, and --filter changes that.
  const list = await run('create', '--name', 'Open list', '--type', 'list', '--table', 'incident', '--columns', 'priority', '--yes');
  const listId = list.data.result.visualization.sys_id;
  mock.table('par_visualization').find(row => row.sys_id === listId).sys_scope = mock.context.scope;
  const listed = await run('update', listId, '--filter', 'priority=1', '--yes');
  assert.deepEqual([listed.exit, JSON.parse(mock.writes().at(-1).json().properties).query], [0, 'priority=1'], listed.stdout + listed.stderr);
  const shared = await run('share', newId, '--role', 'itil', '--write', '--yes');
  assert.deepEqual([shared.exit, mock.writes().at(-1).json()], [0, { component: newId, role: ITIL, owner: 'false', write: 'true', can_share: 'false' }]);
  const unshared = await run('unshare', newId, '--role', 'itil', '--yes');
  assert.deepEqual([unshared.exit, mock.writes().at(-1).method], [0, 'DELETE']);
  const ownerOut = await run('unshare', newId, '--user', mock.context.user, '--yes');
  assert.match(ownerOut.stdout + ownerOut.stderr, /jsn does not change or remove an owner row/);
  mock.table('par_export_visualization')[0].visualizations += `,${newId}`;
  assert.match((await run('delete', newId, '--yes')).stdout, /placed in 0 dashboard widget\(s\) and 1 scheduled export/);
  mock.table('par_export_visualization')[0].visualizations = VIZ;
  const deleted = await run('delete', newId, '--yes');
  assert.deepEqual([deleted.exit, mock.table('par_visualization').some(row => row.sys_id === newId)], [0, false]);

  // A library visualisation placed on a dashboard keeps its component and props, and names it.
  const placed = await mock.run(['dashboards', 'add-widget', 'Desk', '--visualization', 'Open incidents', '--tab', 'Work', '--yes', '--expect-scope', 'global', '--expect-update-set', 'Fixture Set']);
  assert.equal(placed.exit, 0, placed.stdout + placed.stderr);
  const widget = mock.writes().find(req => req.method === 'POST' && req.pathname.endsWith('/par_dashboard_widget')).json();
  assert.deepEqual([widget.component, widget.stored_component, widget.component_props, widget.y], [SCORE, VIZ, props, '14']);
  const mixed = await mock.run(['dashboards', 'add-widget', 'Desk', '--visualization', 'Open incidents', '--title', 'Mine', '--tab', 'Work', '--expect-scope', 'global', '--expect-update-set', 'Fixture Set']);
  assert.match(mixed.stdout + mixed.stderr, /takes no --type, --table, --title/);

  // A permission row ACLs hide stops a share rather than add a second row.
  const hidden = await world(t, 'par_visualization_permission');
  const blind = await hidden.run('share', VIZ, '--role', 'itil', '--yes');
  assert.deepEqual([blind.exit !== 0, /hidden from this profile by ACLs/.test(blind.stdout + blind.stderr), hidden.mock.writes().length], [true, true, 0]);
});
