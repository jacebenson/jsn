import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createYamlWorkflowMock, failure, json } from './helpers/yaml-workflow-mock.js';
import { isMutationCommand } from '../src/mutations.js';

const id = c => c.repeat(32);
const BOARD = id('1'), TAB = id('2'), TOP = id('3'), CANVAS = id('4'), TECH = id('5'), USED = id('6');
const FILTER = id('7'), CHART = id('8'), ROLE = id('9'), GROUP = id('a'), OWNER = id('b'), SHARED = id('c');
const tables = context => ({
  par_dashboard: [{ sys_id: BOARD, name: 'Desk', description: 'Work', active: 'true', grid: '24', sys_scope: context.scope }, { sys_id: TECH, name: 'Tech', active: 'true', experience: id('0'), sys_scope: context.scope }, { sys_id: USED, name: 'Used', active: 'true', sys_scope: context.scope }, { sys_id: id('d'), name: 'Elsewhere', active: 'true', sys_scope: id('e') }],
  par_dashboard_tab: [{ sys_id: TAB, dashboard: BOARD, name: 'Work', order: '0', active: 'true' }],
  par_dashboard_canvas: [{ sys_id: TOP, dashboard: BOARD, dashboard_tab: '', layout: '[]' }, { sys_id: CANVAS, dashboard: BOARD, dashboard_tab: TAB, layout: JSON.stringify([{ sys_id: FILTER, x: 0 }, { sys_id: CHART, x: 0 }]) }],
  par_dashboard_widget: [
    { sys_id: FILTER, canvas: CANVAS, name: 'Priority', component: id('d'), x: '0', y: '0', w: '6', h: '3', component_props: JSON.stringify({ filterName: 'Priority', targets: [{ type: 'table', table: { id: 'incident' }, field: { id: 'priority' } }], cascadingConfig: { filtersFollowing: [CHART] }, cascadeScope: CANVAS }) },
    { sys_id: CHART, canvas: CANVAS, name: 'Open', component: id('e'), x: '0', y: '3', w: '24', h: '16', component_props: JSON.stringify({ headerTitle: 'Open', dataSources: [{ id: 'd1', sourceType: 'table', tableOrViewName: 'incident', filterQuery: 'active=true' }] }) },
  ],
  par_dashboard_permission: [{ sys_id: OWNER, dashboard: BOARD, user: context.user, owner: 'true', can_read: 'true', can_write: 'true', can_share: 'true' }, { sys_id: SHARED, dashboard: BOARD, role: ROLE, owner: 'false', can_read: 'true', can_write: 'false', can_share: 'false' }],
  par_export_dashboard: [{ sys_id: id('f'), dashboard: USED }],
  sys_user_role: [{ sys_id: ROLE, name: 'itil' }],
  sys_user_group: [{ sys_id: GROUP, name: 'Desk team' }],
  sys_db_object: [{ sys_id: id('6'), name: 'incident', super_class: id('5') }, { sys_id: id('5'), name: 'task', super_class: '' }],
  sys_dictionary: [{ sys_id: id('7'), name: 'incident', element: 'priority', internal_type: 'integer', reference: '' }, { sys_id: id('8'), name: 'incident', element: 'opened_at', internal_type: 'glide_date_time', reference: '' }, { sys_id: id('a'), name: 'incident', element: 'reassignment_count', internal_type: 'integer', reference: '' }],
  // incident.priority's choices sit on task, as on an instance.
  sys_choice: [{ sys_id: id('9'), name: 'task', element: 'priority', value: '1', inactive: 'false' }],
  sys_ux_macroponent: [{ sys_id: '226449101138d0dff1abe0e1566c8b2a', name: 'Filter' }, { sys_id: 'd24d53f60350de7a652caf3188a46ed2', name: 'Single Score' }],
});

async function world(t, deny, hide) {
  let mock;
  mock = await createYamlWorkflowMock(t, {
    route: req => {
      if (deny && req.method === deny.method && req.pathname === `/api/now/table/${deny.table}`) return failure(403, 'Insufficient rights');
      // An update the instance accepts but ignores: the row is returned unchanged.
      if (deny?.ignore && req.method === 'PUT' && req.pathname.startsWith(`/api/now/table/${deny.ignore}/`)) return json({ result: mock.table(deny.ignore).find(row => row.sys_id === req.pathname.split('/').pop()) });
      // ACLs dropping rows from a page: none returned while the count says one matched.
      if (hide && req.method === 'GET' && req.pathname === `/api/now/table/${hide}`) return json({ result: [] }, { headers: { 'X-Total-Count': '1' } });
      // The instance cascades a tab delete to its canvas and that canvas's widgets.
      const tab = req.method === 'DELETE' && req.pathname.match(/^\/api\/now\/table\/par_dashboard_tab\/(\w+)$/)?.[1];
      if (tab) for (const canvas of mock.table('par_dashboard_canvas').filter(row => row.dashboard_tab === tab)) {
        for (const [table, key, value] of [['par_dashboard_widget', 'canvas', canvas.sys_id], ['par_dashboard_canvas', 'sys_id', canvas.sys_id]]) {
          const rows = mock.table(table);
          for (let at = rows.length - 1; at >= 0; at--) if (rows[at][key] === value) rows.splice(at, 1);
        }
      }
      return undefined;
    },
  });
  for (const [table, rows] of Object.entries(tables(mock.context))) for (const row of rows) mock.add(table, row);
  const run = (...args) => mock.run(['dashboards', ...args, '--expect-scope', 'global', '--expect-update-set', 'Fixture Set']);
  return { mock, run };
}

test('dashboards update, clone and delete preview without writing, write only with --yes, remap a clone to its own ids, and refuse bad input before any write', async t => {
  const { mock, run } = await world(t);
  await import('../src/cli.js');
  const { mutationPaths, operationOf } = await import('../src/capabilities.js');
  const paths = mutationPaths();
  for (const verb of ['update', 'clone', 'duplicate', 'delete', 'share', 'unshare']) assert.equal(isMutationCommand({ _: ['dashboards', verb] }, paths), true, verb);
  // Aliases map to the same operation as the verb they stand for, so preference guards cannot be sidestepped.
  assert.deepEqual(['clone', 'duplicate', 'add-filter', 'share', 'unshare', 'tabs rename', 'widgets resize'].map(verb => operationOf({ _: ['dashboards', ...verb.split(' ')] })), ['create', 'create', 'create', 'update', 'delete', 'update', 'update']);

  const preview = await run('update', 'Desk', '--name', 'Desk 2');
  assert.deepEqual([preview.exit, preview.data.preview, preview.data.before, preview.data.changes, mock.writes().length], [0, true, { name: 'Desk' }, { name: 'Desk 2' }, 0]);
  const renamed = await run('update', BOARD, '--name', 'Desk 2', '--active', 'false', '--yes');
  assert.equal(renamed.exit, 0, renamed.stdout + renamed.stderr);
  assert.deepEqual(mock.writes().map(req => [req.method, req.pathname, req.json()]), [['PUT', `/api/now/table/par_dashboard/${BOARD}`, { name: 'Desk 2', active: 'false' }]]);

  const clone = await run('clone', 'Desk 2', '--name', 'Desk copy', '--yes');
  assert.equal(clone.exit, 0, clone.stdout + clone.stderr);
  const posts = mock.writes().filter(req => req.method === 'POST').map(req => [req.pathname.split('/').pop(), req.json()]);
  assert.equal(posts[0][1].grid, '24', 'the copy keeps the source grid');
  assert.deepEqual(posts.map(([table]) => table), ['par_dashboard', 'par_dashboard_tab', 'par_dashboard_canvas', 'par_dashboard_canvas', 'par_dashboard_widget', 'par_dashboard_widget', 'par_dashboard_permission']);
  const copy = posts[0][1].sys_id, [newFilter, newChart] = posts.slice(4, 6).map(([, body]) => body);
  const newCanvas = posts.find(([table, body]) => table === 'par_dashboard_canvas' && body.dashboard_tab).at(1);
  // Layouts, filter links and parents point at the copies; no source id survives in any copied row.
  assert.deepEqual(JSON.parse(newCanvas.layout).map(item => item.sys_id), [newFilter.sys_id, newChart.sys_id]);
  assert.deepEqual([JSON.parse(newFilter.component_props).cascadingConfig.filtersFollowing, JSON.parse(newFilter.component_props).cascadeScope, newFilter.canvas], [[newChart.sys_id], newCanvas.sys_id, newCanvas.sys_id]);
  assert.equal(posts.some(([, body]) => [BOARD, TAB, CANVAS, TOP, FILTER, CHART].some(old => JSON.stringify(body).includes(old))), false);
  assert.deepEqual(posts.at(-1)[1], { sys_id: posts.at(-1)[1].sys_id, dashboard: copy, user: mock.context.user, owner: 'true', can_read: 'true', can_write: 'true', can_share: 'true' });
  assert.equal(clone.data.dashboard.sys_id, copy);

  // A source in another scope is only read, so it clones into the selected scope.
  const elsewhere = await run('clone', 'Elsewhere', '--name', 'Elsewhere copy', '--yes');
  assert.equal(elsewhere.exit, 0, elsewhere.stdout + elsewhere.stderr);
  // Refusals write nothing: bad names, a technical dashboard, a taken name, an exported dashboard, an unchanged value.
  const before = mock.writes().length;
  for (const [args, why] of [[['update', BOARD], /Give --name/], [['update', BOARD, '--name', 'a^b'], /--name must be/], [['update', BOARD, '--name', 'Used'], /already named .{0,2}Used/], [['clone', TECH, '--name', 'X'], /technical dashboard/],
    [['clone', BOARD, '--name', 'Desk copy'], /already named .{0,2}Desk copy/], [['delete', USED, '--yes'], /exported by 1 scheduled export/], [['update', BOARD, '--active', 'false', '--yes'], /already has those values/]]) {
    const out = await run(...args);
    assert.notEqual(out.exit, 0, args.join(' '));
    assert.match(out.stdout + out.stderr, why);
  }
  assert.equal(mock.writes().length, before);

  mock.table('par_dashboard').find(row => row.sys_id === copy).sys_scope = mock.context.scope; // the instance stamps the scope on insert
  const gone = await run('delete', copy, '--yes');
  assert.notEqual(gone.exit, 0, 'the mock does not cascade, so the leftover tab is reported, never a clean delete');
  assert.match(gone.stdout + gone.stderr, /was deleted but rows remain/);

  // A clone that fails part way names the rows written and how to remove them, and exits nonzero.
  const partial = await world(t, { method: 'POST', table: 'par_dashboard_widget' });
  const failed = await partial.run('clone', BOARD, '--name', 'Half', '--yes');
  assert.notEqual(failed.exit, 0);
  assert.match(failed.stdout + failed.stderr, /only partly written .*4 of 7 rows\. Delete it with: jsn dashboards delete [0-9a-f]{32} --yes/);
});

test('dashboards share and unshare add, change and remove one permission row, and never touch an owner row', async t => {
  const { mock, run } = await world(t);
  const added = await run('share', BOARD, '--group', 'Desk team', '--write', '--yes');
  assert.equal(added.exit, 0, added.stdout + added.stderr);
  assert.deepEqual(mock.writes().map(req => req.json()), [{ dashboard: BOARD, group: GROUP, owner: 'false', can_read: 'true', can_write: 'true', can_share: 'false' }]);
  const changed = await run('share', BOARD, '--role', 'itil', '--share', '--yes');
  assert.deepEqual([changed.exit, changed.data.action, mock.writes().at(-1).method, mock.writes().at(-1).pathname], [0, 'update', 'PUT', `/api/now/table/par_dashboard_permission/${SHARED}`]);
  const removed = await run('unshare', BOARD, '--role', ROLE, '--yes');
  assert.deepEqual([removed.exit, mock.writes().at(-1).method, mock.table('par_dashboard_permission').some(row => row.sys_id === SHARED)], [0, 'DELETE', false]);

  const dashboardReads = () => mock.requests.filter(req => req.pathname.startsWith('/api/now/table/par_')).length;
  const before = dashboardReads(), writes = mock.writes().length;
  for (const args of [['share', BOARD, '--yes'], ['share', BOARD, '--role', 'itil', '--group', 'x', '--yes'], ['unshare', BOARD, '--user', 'a,b', '--yes']]) {
    const out = await run(...args);
    assert.match(out.stdout + out.stderr, /Give exactly one of|must be a name or sys_id/);
  }
  assert.equal(dashboardReads(), before, 'subject flags are checked before the dashboard is read');
  for (const [args, why] of [[['unshare', BOARD, '--user', mock.context.user, '--yes'], /owns .{0,2}Desk.{0,2}; jsn does not change or remove an owner row/], [['unshare', BOARD, '--role', 'itil', '--yes'], /is not shared with role itil/], [['share', BOARD, '--group', 'Desk team', '--write', '--yes'], /already shared/]]) {
    const out = await run(...args);
    assert.notEqual(out.exit, 0);
    assert.match(out.stdout + out.stderr, why);
  }
  assert.equal(mock.writes().length, writes);
  // A permission row ACLs hide is never taken as absent: share refuses rather than add a second row.
  const hidden = await world(t, null, 'par_dashboard_permission');
  const blind = await hidden.run('share', BOARD, '--role', 'itil', '--yes');
  assert.deepEqual([blind.exit !== 0, /hidden from this profile by ACLs/.test(blind.stdout + blind.stderr), hidden.mock.writes().length], [true, true, 0]);
});

test('dashboards tabs, widgets and add-filter keep each canvas layout in step, leave an empty layout empty, and refuse the last tab', async t => {
  const { mock, run } = await world(t);
  const layout = canvas => JSON.parse(mock.table('par_dashboard_canvas').find(row => row.sys_id === canvas).layout || 'null');
  // Previews and refusals write nothing.
  for (const args of [['tabs', 'add', 'Desk', '--name', 'Later'], ['widgets', 'move', 'Desk', CHART, '--x', '4'], ['add-filter', 'Desk', '--name', 'P', '--field', 'incident.priority'], ['tabs', 'add', 'Desk', '--name', 'work', '--yes'], ['widgets', 'move', 'Desk', CHART, '--x', '40', '--yes']]) {
    const out = await run(...args);
    assert.equal(mock.writes().length, 0, `${args.join(' ')}: ${out.stdout}${out.stderr}`);
  }
  const added = await run('tabs', 'add', 'Desk', '--name', 'Later', '--yes');
  assert.equal(added.exit, 0, added.stdout + added.stderr);
  const later = mock.table('par_dashboard_tab').find(row => row.name === 'Later');
  const laterCanvas = mock.table('par_dashboard_canvas').find(row => row.dashboard_tab === later.sys_id);
  assert.deepEqual([later.order, laterCanvas.layout], ['1', '[]']);

  // A canvas laid out from rows (empty layout, widgets present) keeps its empty layout through a move within it.
  mock.table('par_dashboard_canvas').find(row => row.sys_id === CANVAS).layout = '';
  const writes = mock.writes().length;
  const rowsMove = await run('widgets', 'move', 'Desk', FILTER, '--y', '2', '--yes');
  assert.equal(rowsMove.exit, 0, rowsMove.stdout + rowsMove.stderr);
  assert.deepEqual([layout(CANVAS), mock.writes().slice(writes).map(req => req.pathname.split('/')[4])], [null, ['par_dashboard_widget']]);
  const score = await run('add-widget', 'Desk', '--tab', 'Work', '--type', 'score', '--table', 'incident', '--title', 'Count', '--yes');
  assert.deepEqual([score.exit, layout(CANVAS), mock.writes().slice(writes).map(req => req.method)], [0, null, ['PUT', 'POST']], score.stdout + score.stderr);
  mock.table('par_dashboard_widget').splice(mock.table('par_dashboard_widget').findIndex(row => row.name === 'Count'), 1);
  mock.table('par_dashboard_canvas').find(row => row.sys_id === CANVAS).layout = JSON.stringify([{ sys_id: FILTER, x: 0, y: 2, w: 6, h: 3 }, { sys_id: CHART, x: 0, y: 3, w: 24, h: 16 }]);

  const moved = await run('widgets', 'move', 'Desk', CHART, '--x', '24', '--yes');
  assert.equal(moved.exit, 0, moved.stdout + moved.stderr);
  assert.deepEqual(layout(CANVAS).map(item => [item.sys_id, item.x]).sort(), [[CHART, 24], [FILTER, 0]].sort());
  const laterScore = await run('add-widget', 'Desk', '--tab', 'Later', '--type', 'score', '--table', 'incident', '--title', 'Later', '--yes');
  assert.equal(laterScore.exit, 0, laterScore.stdout + laterScore.stderr);
  const LATER = mock.table('par_dashboard_widget').find(row => row.name === 'Later').sys_id;
  const nudged = await run('widgets', 'resize', 'Desk', FILTER, '--x', '6', '--width', '8', '--yes');
  assert.equal(nudged.exit, 0, nudged.stdout + nudged.stderr);
  assert.deepEqual(layout(CANVAS).find(item => item.sys_id === FILTER), { sys_id: FILTER, x: 6, y: 2, w: 8, h: 3 }, 'the editor\'s own entry is kept, with only the place changed');

  const filter = await run('add-filter', 'Desk', '--name', 'Priority', '--field', 'incident.priority', '--yes');
  assert.equal(filter.exit, 0, filter.stdout + filter.stderr);
  const props = JSON.parse(mock.writes().find(req => req.method === 'POST' && req.json()?.component === '226449101138d0dff1abe0e1566c8b2a').json().component_props);
  assert.deepEqual([props.filterName, props.datasource.payload, props.targets, props.cascadeScope, layout(TOP).length], ['Priority', { table: 'incident', field: 'priority', primaryKey: null, fieldType: 'choice' }, [{ type: 'table', payload: { table: 'incident', field: 'priority', primaryKey: null } }], TOP, 1]);
  const writesBefore = mock.writes().length;
  const when = await run('add-filter', 'Desk', '--name', 'When', '--field', 'incident.opened_at', '--yes');
  assert.match(when.stdout + when.stderr, /glide_date_time field; add-filter makes choice-list and reference filters only/);

  const renamed = await run('tabs', 'rename', 'Desk', 'Later', '--name', 'Next', '--yes');
  assert.equal(renamed.exit, 0, renamed.stdout + renamed.stderr);
  const removed = await run('tabs', 'remove', 'Desk', 'Next', '--yes');
  assert.deepEqual([removed.exit, removed.data.widgets_removed.map(item => item.sys_id), mock.table('par_dashboard_widget').some(row => row.sys_id === LATER)], [0, [LATER], false]);
  const last = await run('tabs', 'remove', 'Desk', 'Work', '--yes');
  assert.match(last.stdout + last.stderr, /only tab; a dashboard keeps at least one/);
  const noChoices = await run('add-filter', 'Desk', '--name', 'Count', '--field', 'incident.reassignment_count', '--yes');
  assert.match(noChoices.stdout + noChoices.stderr, /reassignment_count has no choice list/);
  assert.equal(mock.writes().length, writesBefore + 2, 'only the rename and the tab removal wrote, one request each');

  // A move the instance ignores is caught before any layout copy changes.
  const stubborn = await world(t, { ignore: 'par_dashboard_widget' });
  const ignored = await stubborn.run('widgets', 'move', 'Desk', CHART, '--x', '10', '--yes');
  assert.deepEqual([ignored.exit !== 0, /reads back at another place; no layout copy was changed/.test(ignored.stdout + ignored.stderr), stubborn.mock.writes().map(req => req.pathname.split('/')[4])], [true, true, ['par_dashboard_widget']]);
});
