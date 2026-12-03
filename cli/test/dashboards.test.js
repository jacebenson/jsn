import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { listDashboards, showDashboard, decodeWidgetProps, formatDashboard, formatDashboardList } from '../src/dashboards.js';
import { loopbackCredentialArgs, loopbackFixtureEnv } from './support/loopback-credential-fixture.mjs';

const id = n => n.toString(16).padStart(32, '0');
const field = (value, display = value) => ({ value, display_value: display });
const DASH = id(1), TAB_A = id(2), TAB_B = id(3), TOP = id(4), CANVAS_A = id(5), CANVAS_B = id(6);

const tableProps = JSON.stringify({
  headerTitle: 'Open P1 incidents',
  dataSources: [{ id: 'ds1', sourceType: 'table', tableOrViewName: 'incident', filterQuery: 'active=true^priority=1\n' }],
  metrics: [{ dataSource: 'ds1', aggregateFunction: 'COUNT' }, { dataSource: 'ds1', aggregateFunction: 'AVG', aggregateField: 'reassignment_count' }],
  groupBy: [{ groupBy: [{ dataSource: 'ds1', groupByField: 'assignment_group' }] }],
});
const indicatorProps = JSON.stringify({ headerTitle: 'Backlog', dataSources: [{ id: 'ds2', sourceType: 'indicator', uuid: { indicator: id(70), breakdowns: [] }, filter: '' }], metrics: [{ dataSource: 'ds2' }] });
const listProps = JSON.stringify({ listTitle: 'Newest', table: 'problem', query: 'active=true', columns: 'number,short_description' });
const filterProps = JSON.stringify({ filterName: 'Group', targets: [
  { type: 'table', table: { id: 'incident' }, field: { id: 'assignment_group' } },
  { type: 'table', payload: { table: 'interaction', field: 'type' } },
  { type: 'indicator', payload: { targetTable: 'sys_user_group', field: 'sys_id', breakdown: id(71) } },
] });

const widget = (n, canvas, component, props, extra = {}) => ({
  sys_id: field(id(n)), canvas: field(canvas, 'Canvas label, not a key'), name: field(`Widget ${n}`),
  component: field(id(90 + n), component), stored_component: field(''), visualization: field(''),
  x: field('0'), y: field(String(n)), w: field('12'), h: field('6'), component_props: field(props), ...extra,
});
const layout = ids => JSON.stringify(ids.map(sysId => ({ sys_id: sysId, x: 0, y: 0 })));
const tables = {
  par_dashboard: [
    { sys_id: field(DASH), name: field('Incident Overview'), description: field('Synthetic'), active: field('true'), experience: field(''), sys_scope: field(id(80), 'Global'), sys_updated_on: field('2026-01-01 00:00:00') },
  ],
  // Display labels on dashboard references deliberately name another dashboard: joins use raw values.
  par_dashboard_tab: [
    { sys_id: field(TAB_B), dashboard: field(DASH, 'Other Dashboard'), name: field('Second'), order: field('2'), active: field('true') },
    { sys_id: field(TAB_A), dashboard: field(DASH, 'Other Dashboard'), name: field('First'), order: field('1'), active: field('true') },
  ],
  par_dashboard_canvas: [
    { sys_id: field(CANVAS_B), dashboard: field(DASH, 'Other Dashboard'), dashboard_tab: field(TAB_B, 'First'), layout: field(layout([id(13), id(99)])) },
    { sys_id: field(CANVAS_A), dashboard: field(DASH), dashboard_tab: field(TAB_A), layout: field(layout([id(10), id(11), id(12)])) },
    { sys_id: field(TOP), dashboard: field(DASH), dashboard_tab: field(''), layout: field('[]') },
  ],
  par_dashboard_widget: [
    widget(10, CANVAS_A, 'Single score', tableProps),
    widget(11, CANVAS_A, 'Line', indicatorProps),
    widget(12, CANVAS_A, 'List - Simple', listProps),
    widget(13, CANVAS_B, 'Filter', filterProps),
  ],
};

function fixtureSdk(overrides = {}) {
  const calls = [];
  return { calls, listStrict: async (table, params) => {
    calls.push({ table, params });
    if (overrides[table] instanceof Error) throw overrides[table];
    let rows = overrides[table] ?? tables[table] ?? [];
    if (!Array.isArray(rows)) return rows;
    const query = params.get('sysparm_query');
    const like = /^nameLIKE([^^]*)/.exec(query);
    const exact = /^name=([^^]*)/.exec(query);
    if (exact) rows = rows.filter(row => row.name.value.toLowerCase() === exact[1].toLowerCase());
    else if (query.startsWith('sys_id=')) rows = rows.filter(row => row.sys_id?.value === query.slice(7));
    else if (like) rows = rows.filter(row => row.name.value.toLowerCase().includes(like[1].toLowerCase()));
    else if (query.startsWith('dashboard=') && !overrides[table]) rows = rows.filter(row => row.dashboard.value === query.slice(10, 42));
    else if (query.startsWith('canvasIN') && !overrides[table]) rows = rows.filter(row => query.slice(8).split('^')[0].split(',').includes(row.canvas.value));
    const offset = Number(params.get('sysparm_offset'));
    return rows.slice(offset, offset + Number(params.get('sysparm_limit')));
  } };
}

test('list reads one bounded page with lookahead and a deterministic order', async () => {
  const two = [...tables.par_dashboard, { ...tables.par_dashboard[0], sys_id: field(id(40)), name: field('Zed'), active: field('false') }];
  const sdk = fixtureSdk({ par_dashboard: two });
  const data = await listDashboards(sdk, { limit: 1, query: 'active=true' });
  const params = sdk.calls[0].params;
  assert.equal(sdk.calls[0].table, 'par_dashboard');
  assert.equal(params.get('sysparm_query'), 'active=true^ORDERBYname^ORDERBYsys_id');
  assert.equal(params.get('sysparm_limit'), '2');
  assert.equal(params.get('sysparm_display_value'), 'all');
  assert.deepEqual(data.pagination, { limit: 1, offset: 0, has_more: true, next_offset: 1 });
  assert.deepEqual(data.records, [{ sys_id: DASH, name: 'Incident Overview', active: true, experience: null, scope: { sys_id: id(80), name: 'Global' }, updated_on: '2026-01-01 00:00:00' }]);
  assert.match(formatDashboardList(data), /Incident Overview {2}\[Global\]\nMore: --limit 1 --offset 1/);
});

test('show joins tabs, canvases and widgets on raw sys_ids and decodes what each widget reads', async () => {
  const sdk = fixtureSdk();
  const data = await showDashboard(sdk, DASH);
  assert.deepEqual(sdk.calls.map(call => [call.table, call.params.get('sysparm_query'), call.params.get('sysparm_limit')]), [
    ['par_dashboard', `sys_id=${DASH}`, '1'],
    ['par_dashboard_tab', `dashboard=${DASH}^ORDERBYorder^ORDERBYsys_id`, '51'],
    ['par_dashboard_canvas', `dashboard=${DASH}^ORDERBYsys_id`, '52'],
    ['par_dashboard_widget', `canvasIN${CANVAS_B},${CANVAS_A},${TOP}^ORDERBYy^ORDERBYx^ORDERBYsys_id`, '101'],
  ]);
  assert.deepEqual(data.tabs.map(tab => tab.name), ['Second', 'First'], 'tabs keep the order the instance sorted them in');
  assert.deepEqual(data.canvases.map(canvas => canvas.tab?.name ?? null), [null, 'Second', 'First'], 'the canvas above the tabs comes first');
  assert.equal(data.canvases[1].tab.sys_id, TAB_B, 'the tab comes from the raw reference, not the display label');
  const [filter, score, line, list] = data.widgets;
  assert.equal(score.title, 'Open P1 incidents');
  assert.equal(score.tab, 'First');
  assert.deepEqual(score.component, { sys_id: id(100), name: 'Single score' });
  assert.deepEqual(score.reads, [{ source: 'table', table: 'incident', filter: 'active=true^priority=1', metrics: ['COUNT', 'AVG reassignment_count'], group_by: ['assignment_group'] }]);
  assert.deepEqual(line.reads, [{ source: 'indicator', indicator: id(70), breakdowns: [], filter: '', metrics: [], group_by: [] }]);
  assert.deepEqual(list.reads, [{ source: 'list', table: 'problem', filter: 'active=true', columns: 'number,short_description' }]);
  assert.deepEqual(filter.filters, [
    { type: 'table', table: 'incident', field: 'assignment_group' },
    { type: 'table', table: 'interaction', field: 'type' },
    { type: 'indicator', table: 'sys_user_group', field: 'sys_id', breakdown: id(71) },
  ]);
  assert.deepEqual(data.canvases[1].layout_mismatch, { layout_only: [id(99)], rows_only: [] });
  assert.equal(data.canvases[2].layout_mismatch, undefined);
  const human = formatDashboard(data);
  assert.match(human, /Above the tabs - 0 widget\(s\)\n\nTab: Second - 1 widget\(s\)\n {2}Layout and widget rows disagree: layout only 0+63; rows only -/);
  assert.match(human, /reads incident \(filter active=true\^priority=1; COUNT, AVG reassignment_count; by assignment_group\)/);
  assert.match(human, /reads indicator 0+46/);
  assert.match(human, /filters breakdown 0+47 on sys_user_group\.sys_id/);
});

test('widget props that are not a JSON object are reported on the widget, not dropped', () => {
  assert.deepEqual(decodeWidgetProps('{oops'), { reads: [], filters: [], props_error: 'component_props is not JSON' });
  assert.deepEqual(decodeWidgetProps('[1]'), { reads: [], filters: [], props_error: 'component_props is not a JSON object' });
  assert.deepEqual(decodeWidgetProps(''), { reads: [], filters: [] });
  assert.deepEqual(decodeWidgetProps(JSON.stringify({ label: 'Overview' })), { title: 'Overview', reads: [], filters: [] });
});

test('show finds a dashboard by name: the exact name first, else the one name containing it', async () => {
  const rows = [
    { ...tables.par_dashboard[0], sys_id: field(id(41)), name: field('Incident Overview Extra') },
    tables.par_dashboard[0],
  ];
  const sdk = fixtureSdk({ par_dashboard: rows });
  const data = await showDashboard(sdk, 'incident overview');
  assert.equal(data.dashboard.sys_id, DASH);
  assert.equal(sdk.calls[0].params.get('sysparm_query'), 'name=incident overview^ORDERBYsys_id');
  assert.equal(sdk.calls[0].params.get('sysparm_limit'), '2');
  assert.equal(sdk.calls[1].table, 'par_dashboard_tab', 'an exact match needs no second name read');
  const partial = fixtureSdk({ par_dashboard: rows });
  assert.equal((await showDashboard(partial, 'Extra')).dashboard.sys_id, id(41), 'one name containing the text is enough');
  assert.equal(partial.calls[1].params.get('sysparm_query'), 'nameLIKEExtra^ORDERBYname^ORDERBYsys_id');
  assert.equal(partial.calls[1].params.get('sysparm_limit'), '21');
  await assert.rejects(showDashboard(fixtureSdk({ par_dashboard: rows }), 'Incident'), error => error.code === 'ambiguous' && error.hint.includes(id(41)) && error.hint.includes(DASH) && !error.hint.includes('and more'));
  const twins = [tables.par_dashboard[0], { ...tables.par_dashboard[0], sys_id: field(id(43)) }];
  await assert.rejects(showDashboard(fixtureSdk({ par_dashboard: twins }), 'Incident Overview'), error => error.code === 'ambiguous' && /name is "Incident Overview"/.test(error.message));
  const crowd = Array.from({ length: 25 }, (_, n) => ({ ...tables.par_dashboard[0], sys_id: field(id(300 + n)), name: field(`Ops ${n}`) }));
  await assert.rejects(showDashboard(fixtureSdk({ par_dashboard: crowd }), 'Ops'), error => error.code === 'ambiguous' && error.hint.endsWith('and more?'));
  await assert.rejects(showDashboard(fixtureSdk(), 'Nope'), error => error.code === 'not_found');
  await assert.rejects(showDashboard(fixtureSdk(), id(42)), error => error.code === 'not_found');
});

test('a canvas layout that is not a JSON list is reported as such, not as a disagreement', async () => {
  for (const layout of ['{oops', '{}']) {
    const canvases = [{ ...tables.par_dashboard_canvas[1], layout: field(layout) }];
    const data = await showDashboard(fixtureSdk({ par_dashboard_canvas: canvases }), DASH);
    assert.equal(data.canvases[0].layout_error, 'layout is not a JSON list');
    assert.equal(data.canvases[0].layout_mismatch, undefined);
    assert.match(formatDashboard(data), /Canvas layout is not a JSON list/);
  }
  const orphan = [{ ...tables.par_dashboard_canvas[1], dashboard_tab: field(id(88)) }];
  assert.match(formatDashboard(await showDashboard(fixtureSdk({ par_dashboard_canvas: orphan }), DASH)), /tab 0+58 was not returned for this dashboard/);
  const odd = JSON.stringify({ dataSources: [{ id: 'x', sourceType: 'table' }], targets: [{ type: 'pa' }] });
  const human = formatDashboard(await showDashboard(fixtureSdk({ par_dashboard_widget: [widget(10, CANVAS_A, 'Line', odd)] }), DASH));
  assert.match(human, /reads \(table source with no table\)/);
  assert.match(human, /filters \(pa target\)/);
  assert.doesNotMatch(human, /null/);
});

test('rejected input sends no request', async () => {
  for (const [label, run] of [
    ['limit 0', sdk => listDashboards(sdk, { limit: 0 })],
    ['limit 101', sdk => listDashboards(sdk, { limit: 101 })],
    ['offset -1', sdk => listDashboards(sdk, { offset: -1 })],
    ['widgets 0', sdk => showDashboard(sdk, DASH, { widgets: 0 })],
    ['widgets 501', sdk => showDashboard(sdk, DASH, { widgets: 501 })],
    ['empty name', sdk => showDashboard(sdk, '  ')],
    ['caret in name', sdk => showDashboard(sdk, 'x^active=false')],
    ['line break in name', sdk => showDashboard(sdk, 'x\nactive=false')],
  ]) {
    const sdk = fixtureSdk();
    await assert.rejects(run(sdk), error => error.code === 'usage_error', label);
    assert.equal(sdk.calls.length, 0, label);
  }
});

test('missing, denied and malformed replies are errors, never an empty dashboard', async () => {
  const denied = Object.assign(new Error('Forbidden'), { status: 403 });
  const malformed = /Malformed table response/;
  const cases = [
    [{ par_dashboard: denied }, /Forbidden/],
    [{ par_dashboard_widget: denied }, /Forbidden/],
    [{ par_dashboard: { result: 'not a list' } }, malformed],
    [{ par_dashboard_tab: [null] }, malformed],
    [{ par_dashboard_canvas: [{ dashboard: field(DASH) }] }, malformed],
    [{ par_dashboard_tab: [{ ...tables.par_dashboard_tab[0], dashboard: field(id(77), DASH) }] }, /par_dashboard_tab returned a row whose dashboard/],
    [{ par_dashboard_canvas: [{ ...tables.par_dashboard_canvas[0], dashboard: field(id(77), DASH) }] }, /par_dashboard_canvas returned a row whose dashboard/],
    [{ par_dashboard_widget: [widget(10, id(77), 'Line', '{}')] }, /par_dashboard_widget returned a row whose canvas/],
  ];
  for (const [overrides, expected] of cases) await assert.rejects(showDashboard(fixtureSdk(overrides), DASH), expected, JSON.stringify(Object.keys(overrides)));
  const other = { listStrict: async () => [tables.par_dashboard[0]] };
  await assert.rejects(showDashboard(other, id(42)), /returned a row whose sys_id/);
  await assert.rejects(listDashboards(fixtureSdk({ par_dashboard: denied })), /Forbidden/);
});

test('a widget page past --widgets says so and skips the layout comparison', async () => {
  const data = await showDashboard(fixtureSdk(), DASH, { widgets: 2 });
  assert.equal(data.widget_count, 2);
  assert.deepEqual(data.pagination, { limit: 2, has_more: true });
  assert.ok(data.canvases.every(canvas => !canvas.layout_mismatch), 'a partial widget read cannot prove the layout copy wrong');
  assert.match(formatDashboard(data), /More widgets than --widgets 2/);
  const many = Array.from({ length: 51 }, (_, n) => ({ ...tables.par_dashboard_tab[0], sys_id: field(id(200 + n)) }));
  await assert.rejects(showDashboard(fixtureSdk({ par_dashboard_tab: many }), DASH), /more than 50 tabs/);
});

test('real CLI: read-only profile, JSON, --get, human output and strict validation', async () => {
  const calls = [];
  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://fixture.invalid');
    calls.push(url.pathname);
    res.setHeader('Content-Type', 'application/json');
    if (!url.pathname.startsWith('/api/now/table/')) return res.end(JSON.stringify({ result: [] }));
    Promise.resolve(fixtureSdk().listStrict(url.pathname.split('/').pop(), url.searchParams)).then(rows => res.end(JSON.stringify({ result: rows })));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsn-dashboards-'));
  fs.mkdirSync(path.join(dir, 'servicenow'));
  fs.writeFileSync(path.join(dir, 'servicenow/config.json'), JSON.stringify({ default_profile: 'fixture', profiles: { fixture: { instance_url: `http://127.0.0.1:${server.address().port}`, auth_method: 'basic', read_only: true } } }));
  const env = loopbackFixtureEnv({ HOME: dir, XDG_CONFIG_HOME: dir, XDG_CACHE_HOME: dir, JSN_DATA_HOME: path.join(dir, 'data'), SN_USERNAME: 'fixture', SN_PASSWORD: 'fixture-secret', JSN_NO_VERSION_CHECK: '1', JSN_NO_SKILL_CHECK: '1', JSN_NO_HEADER: '1', JSN_NO_PROMPTS: '1' });
  const cli = fileURLToPath(new URL('../bin/jsn.js', import.meta.url));
  const run = args => promisify(execFile)(process.execPath, [...loopbackCredentialArgs, cli, ...args], { env, cwd: dir, timeout: 20000 });
  try {
    const listed = JSON.parse((await run(['dashboards', 'list', '--json'])).stdout);
    assert.equal(listed.ok, true);
    assert.equal(listed.data.records[0].sys_id, DASH);
    const shown = JSON.parse((await run(['dashboard', 'show', 'Incident Overview', '--json'])).stdout);
    assert.equal(shown.data.widgets.length, 4);
    const get = await run(['dashboards', 'show', DASH, '--get', 'data.widgets.1.reads.0.table']);
    assert.equal(JSON.parse(get.stdout), 'incident');
    const human = await run(['dashboards', 'show', DASH, '--format', 'styled']);
    assert.match(human.stdout, /Tab: First - 3 widget\(s\)/);
    const before = calls.length;
    for (const args of [['show', DASH, '--widgets', '0'], ['list', '--limit', '0'], ['list', '--typo'], ['create', 'x'], ['show']]) {
      await assert.rejects(run(['dashboards', ...args, '--json']), undefined, JSON.stringify(args));
    }
    assert.equal(calls.length, before, 'rejected invocations send nothing');
  } finally {
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
