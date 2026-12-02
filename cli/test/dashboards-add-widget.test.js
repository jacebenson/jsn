import { test } from 'node:test';
import assert from 'node:assert/strict';
import { dashboardsCmd } from '../src/commands/dashboards.js';
import { isMutationCommand } from '../src/mutations.js';
import { errAPI } from '../src/errors.js';
import { makeApp } from './support/app-test-helpers.js';
import { captureCommands, findHandler, wrapHandler } from './support/command-test-helpers.js';

const handler = findHandler(captureCommands(dashboardsCmd(wrapHandler)), 'add-widget');
const id = n => n.toString(16).padStart(32, '0');
const DASH = id(1), TOP = id(2), TAB = id(3), CANVAS = id(4), OLD = id(5), TAB2 = id(6), CANVAS2 = id(7), NEW = id(50);
const SCORE = 'd24d53f60350de7a652caf3188a46ed2', BAR = '23051643b7e03010097cb81cde11a910', LIST = '2b1c080881e05dc63b917044290b233f';
const oldProps = JSON.stringify({ headerTitle: 'Old', dataSources: [{ id: 'd', sourceType: 'table', tableOrViewName: 'incident', filterQuery: '' }] });
const oldEntry = { sys_id: OLD, x: 0, y: 0, w: 12, h: 14, name: 'Old', component_id: SCORE, component_props: oldProps };
const dictionary = { priority: 'integer', reassignment_count: 'integer', short_description: 'string', number: 'string', assigned_to: 'reference' };

function board({ tabs = [{ sys_id: TAB, dashboard: DASH, name: 'Open work', order: '0', active: 'true' }], layout = JSON.stringify([oldEntry]) } = {}) {
  return {
    par_dashboard: [{ sys_id: DASH, name: 'Service desk', active: 'true' }],
    par_dashboard_tab: tabs,
    par_dashboard_canvas: [{ sys_id: TOP, dashboard: DASH, dashboard_tab: '', layout: '[]' }, ...tabs.map((tab, n) => ({ sys_id: n ? CANVAS2 : CANVAS, dashboard: DASH, dashboard_tab: tab.sys_id, layout: n ? '[]' : layout }))],
    par_dashboard_widget: [{ sys_id: OLD, canvas: CANVAS, name: 'Old', component: SCORE, stored_component: '', visualization: '', x: '0', y: '0', w: '12', h: '14', component_props: oldProps }],
    sys_ux_macroponent: [SCORE, BAR, '23051643b7e03010097cb81cde11a910', 'a2b0596cec6b9d49dd1ff9bf76b5084b', LIST].map(sysId => ({ sys_id: sysId })),
  };
}

// A small Table API over rows, plus the incident dictionary the field and filter checks read.
function fixture({ rows = board(), fail = {}, alter = {}, dict = dictionary } = {}) {
  const calls = [];
  const sdk = {
    listStrict: async (table, params, opts = {}) => {
      const query = params.get('sysparm_query');
      calls.push(['listStrict', table, query]);
      if (fail[table]) throw fail[table];
      if (table === 'sys_db_object') return query === 'name=incident' ? [{ sys_id: id(90), name: 'incident', super_class: '' }] : [];
      if (table === 'sys_dictionary') {
        const out = Object.entries(dict).map(([element, type]) => ({ name: 'incident', element, internal_type: type, reference: type === 'reference' ? 'sys_user' : '' }));
        if (opts.responseMetadata) opts.responseMetadata.total = out.length;
        return out;
      }
      const [first] = query.split('^');
      const like = /^nameLIKE(.*)/.exec(first);
      let found = rows[table] || [];
      if (like) found = found.filter(row => row.name.includes(like[1]));
      else if (/^[a-z_]+IN/.test(first) && !first.includes('=')) { const [field, list] = first.split('IN'); found = found.filter(row => list.split(',').includes(row[field])); }
      else if (first.includes('=')) { const [field, value] = first.split('='); found = found.filter(row => row[field] === value); }
      return (alter[table] || (x => x))(found, query).slice(0, Number(params.get('sysparm_limit')));
    },
    create: async (table, data) => {
      calls.push(['create', table, data]);
      if (fail.create) throw fail.create;
      const row = { sys_id: NEW, stored_component: '', visualization: '', ...data };
      (rows[table] ||= []).push(row);
      return row;
    },
    update: async (table, sysId, data) => {
      calls.push(['update', table, sysId, data]);
      if (fail.update) throw fail.update;
      Object.assign(rows[table].find(row => row.sys_id === sysId), data);
      return { sys_id: sysId, ...data };
    },
  };
  return { calls, rows, app: makeApp({ sdk }) };
}
const writes = calls => calls.filter(call => call[0] !== 'listStrict');
const argv = (extra = {}) => ({ dashboard: 'Service desk', type: 'score', table: 'incident', title: 'P1 open', filter: 'priority=1', _: ['dashboards', 'add-widget'], ...extra });
const scoreProps = { headerTitle: 'P1 open', dataSources: [{ id: 'data_source_1', label: 'P1 open', sourceType: 'table', tableOrViewName: 'incident', filterQuery: 'priority=1' }], metrics: [{ id: 'metric_1', dataSource: 'data_source_1', aggregateFunction: 'COUNT', axisId: 'primary' }] };

test('add-widget is a mutation', () => {
  assert.equal(isMutationCommand({ _: ['dashboards', 'add-widget'] }), true);
});

test('without --yes it checks everything and writes nothing', async () => {
  const { calls, app } = fixture();
  await handler({ app, ...argv() });
  assert.deepEqual(writes(calls), []);
  const tables = calls.map(call => call[1]);
  for (const table of ['par_dashboard', 'par_dashboard_tab', 'par_dashboard_canvas', 'par_dashboard_widget', 'sys_db_object', 'sys_dictionary', 'sys_ux_macroponent']) assert.ok(tables.includes(table), table);
  const { data, opts } = app.lastOk;
  assert.equal(data.preview, true);
  assert.deepEqual(data.widget, { type: 'score', component: SCORE, title: 'P1 open', x: 0, y: 14, w: 12, h: 14, component_props: scoreProps });
  assert.match(opts.summary, /^Preview: .*nothing written$/);
});

test('--yes writes one widget row, appends it to the tab layout, and reads both back', async () => {
  const { calls, app, rows } = fixture();
  await handler({ app, ...argv({ yes: true }) });
  const json = JSON.stringify(scoreProps);
  assert.deepEqual(writes(calls), [
    ['create', 'par_dashboard_widget', { canvas: CANVAS, name: 'P1 open', component: SCORE, component_props: json, x: '0', y: '14', w: '12', h: '14' }],
    ['update', 'par_dashboard_canvas', CANVAS, { layout: JSON.stringify([oldEntry, { sys_id: NEW, x: 0, y: 14, w: 12, h: 14, name: 'P1 open', component_id: SCORE, component_props: json }]) }],
  ]);
  assert.equal(rows.par_dashboard_canvas[0].layout, '[]', 'the canvas above the tabs is untouched');
  const { data, opts } = app.lastOk;
  assert.equal(data.added, true);
  assert.equal(data.widget.sys_id, NEW);
  assert.deepEqual(data.widget.reads, [{ source: 'table', table: 'incident', filter: 'priority=1', metrics: ['COUNT'], group_by: [] }]);
  assert.equal(opts.summary, 'Added widget "P1 open"; read back');
});

test('bar and donut group by a field and may aggregate a number field; a list takes columns', async () => {
  const bar = fixture();
  await handler({ app: bar.app, ...argv({ type: 'bar', metric: 'avg', field: 'reassignment_count', groupBy: 'assigned_to', yes: true }) });
  const barProps = JSON.parse(writes(bar.calls)[0][2].component_props);
  assert.equal(writes(bar.calls)[0][2].component, BAR);
  assert.deepEqual(barProps.metrics, [{ id: 'metric_1', dataSource: 'data_source_1', aggregateFunction: 'AVG', aggregateField: 'reassignment_count', axisId: 'primary' }]);
  assert.deepEqual(barProps.groupBy, [{ groupBy: [{ dataSource: 'data_source_1', groupByField: 'assigned_to' }], maxNumberOfGroups: 10, showOthers: false }]);
  assert.deepEqual([writes(bar.calls)[0][2].w, writes(bar.calls)[0][2].h], ['24', '16']);

  const list = fixture();
  await handler({ app: list.app, ...argv({ type: 'list', columns: 'number, short_description', tab: 'open WORK', width: 30, yes: true }) });
  const created = writes(list.calls)[0][2];
  assert.equal(created.component, LIST);
  assert.equal(created.w, '30');
  assert.deepEqual(JSON.parse(created.component_props), { table: 'incident', listTitle: 'P1 open', columns: 'number,short_description', query: 'priority=1', fixedQuery: '', groupByField: '', limit: 20 });
  assert.deepEqual(list.app.lastOk.data.widget.reads, [{ source: 'list', table: 'incident', filter: 'priority=1', columns: 'number,short_description' }]);
});

test('the widget goes below the lowest widget, whether the row or the layout copy says so', async () => {
  const rows = board();
  rows.par_dashboard_widget.push({ ...rows.par_dashboard_widget[0], sys_id: id(8), y: '20', h: '10' });
  const lower = fixture({ rows });
  await handler({ app: lower.app, ...argv() });
  assert.equal(lower.app.lastOk.data.widget.y, 30, 'a row missing from the layout copy still counts');
  const listed = fixture({ rows: board({ layout: JSON.stringify([oldEntry, { sys_id: id(9), y: 40, h: 5 }]) }) });
  await handler({ app: listed.app, ...argv() });
  assert.equal(listed.app.lastOk.data.widget.y, 45, 'an entry only in the layout copy still counts');
});

test('rejected input sends no request', async () => {
  for (const [extra, message] of [
    [{ type: 'pie' }, /--type/], [{ table: 'Incident;' }, /--table/], [{ title: ' ' }, /--title/], [{ title: 'a^b' }, /--title/],
    [{ type: 'list', columns: 'number', metric: 'COUNT' }, /A list takes --columns/], [{ type: 'list' }, /needs --columns/],
    [{ columns: 'number' }, /--columns is for --type list/], [{ groupBy: 'priority' }, /score takes no --group-by/], [{ type: 'donut' }, /needs --group-by/],
    [{ metric: 'MEDIAN' }, /--metric/], [{ field: 'priority' }, /COUNT takes none/], [{ metric: 'SUM' }, /required/],
    [{ width: 0 }, /--width/], [{ width: 49 }, /--width/], [{ height: 101 }, /--height/],
  ]) {
    const { calls, app } = fixture();
    await assert.rejects(handler({ app, ...argv({ yes: true, ...extra }) }), error => error.code === 'usage_error' && message.test(error.message) && /Nothing was written/.test(error.message), JSON.stringify(extra));
    assert.deepEqual(calls, [], JSON.stringify(extra));
  }
});

test('a tab, table, field, filter or component that does not check out is refused before any write', async () => {
  const twoTabs = board({ tabs: [{ sys_id: TAB, dashboard: DASH, name: 'Open work', order: '0', active: 'true' }, { sys_id: TAB2, dashboard: DASH, name: 'Closed', order: '1', active: 'true' }] });
  const many = board();
  many.par_dashboard_widget = Array.from({ length: 501 }, (_, n) => ({ ...many.par_dashboard_widget[0], sys_id: id(1000 + n) }));
  for (const [options, extra, message] of [
    [{}, { dashboard: 'Nope' }, /not found/],
    [{}, { dashboard: 'Service' }, /No dashboard is named "Service"; the nearest is "Service desk"/],
    [{}, { tab: 'Closed' }, /No tab "Closed"; the dashboard's tabs: "Open work"/],
    [{ rows: twoTabs }, {}, /Name the tab with --tab/],
    [{ rows: board({ layout: '{"bad":' }) }, {}, /layout of tab "Open work" is not a JSON list/],
    [{ rows: many }, {}, /more than 500 widgets/],
    [{}, { table: 'no_table' }, /Table no_table could not be checked/],
    [{}, { type: 'bar', groupBy: 'nope' }, /--group-by nope is not a field of incident/],
    [{}, { type: 'bar', groupBy: 'caller.name' }, /--group-by caller.name is not a field/],
    [{}, { type: 'list', columns: 'number,nope' }, /--columns nope is not a field/],
    [{}, { metric: 'SUM', field: 'short_description' }, /not a number field/],
    [{}, { filter: 'nosuchfield=1' }, /nosuchfield/],
    [{ rows: { ...board(), sys_ux_macroponent: [] } }, {}, /no Single score component/],
    [{ fail: { sys_dictionary: errAPI(403, 'denied') } }, {}, /could not be checked/],
    [{ alter: { par_dashboard_canvas: (found, query) => query.startsWith('sys_id=') ? found.map(row => ({ ...row, dashboard: id(77) })) : found } }, {}, /Malformed par_dashboard_canvas response/],
  ]) {
    const { calls, app } = fixture(options);
    await assert.rejects(handler({ app, ...argv({ yes: true, ...extra }) }), message, JSON.stringify(extra));
    assert.deepEqual(writes(calls), [], JSON.stringify(extra));
    assert.equal(app.lastOk, undefined);
  }
});

test('a verified write context in another scope is refused before any write; the same scope, by sys_id, passes', async () => {
  for (const [scope, ok] of [[id(88), false], [id(89), true]]) {
    const rows = board();
    rows.par_dashboard[0].sys_scope = id(89);
    const { calls, app } = fixture({ rows });
    app.mutationContext = { verified: true, application_id: scope };
    const run = handler({ app, ...argv({ yes: true, ...(ok ? { dashboard: DASH } : {}) }) });
    if (ok) { await run; assert.equal(app.lastOk.data.added, true); continue; }
    await assert.rejects(run, /Dashboard scope is unknown or differs/);
    assert.deepEqual(writes(calls), []);
  }
});

test('a write that fails or reads back differently names the widget and is never a success', async () => {
  const noId = fixture();
  noId.app.sdk.create = async () => ({});
  await assert.rejects(handler({ app: noId.app, ...argv({ yes: true }) }), /returned no sys_id/);

  const layout = fixture({ fail: { update: errAPI(403, 'denied') } });
  await assert.rejects(handler({ app: layout.app, ...argv({ yes: true }) }), error => error.message.includes(`(${NEW}) was added`) && /layout was not updated/.test(error.message) && error.message.includes(CANVAS));
  assert.equal(layout.app.lastOk, undefined);

  const moved = fixture({ alter: { par_dashboard_widget: found => found.map(row => row.sys_id === NEW ? { ...row, y: '99' } : row) } });
  await assert.rejects(handler({ app: moved.app, ...argv({ yes: true }) }), error => error.message.includes(`(${NEW}) was added`) && /reads back differently/.test(error.message));
  assert.equal(moved.app.lastOk, undefined);

  const rewritten = fixture({ alter: { par_dashboard_widget: found => found.map(row => row.sys_id === NEW ? { ...row, component_props: oldProps } : row) } });
  await assert.rejects(handler({ app: rewritten.app, ...argv({ yes: true }) }), /reads back differently/);

  const missing = fixture({ alter: { par_dashboard_widget: found => found.filter(row => row.sys_id !== NEW) } });
  await assert.rejects(handler({ app: missing.app, ...argv({ yes: true }) }), /it is not on the dashboard/);

  const unlisted = fixture();
  unlisted.app.sdk.update = async () => ({});
  await assert.rejects(handler({ app: unlisted.app, ...argv({ yes: true }) }), /reads back differently/, 'a layout copy that misses the widget is not a success');
});
