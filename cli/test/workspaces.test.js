import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

// Workspace inspection is verified against an injected fixture transport: a
// loopback Table API server holding the six tables the command joins. The
// fixture pins schema, joins and bounds; no live instance is needed or used.

const cliRoot = path.resolve(import.meta.dirname, '..');

function runProcess(executable, args, { cwd = cliRoot, env = process.env, timeoutMs = 30000, maxBytes = 4 * 1024 * 1024 } = {}) {
  return new Promise((resolve, reject) => {
    const start = performance.now();
    const child = spawn(executable, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = '', timedOut = false, overflow = false;
    const timer = setTimeout(() => { timedOut = true; child.kill('SIGKILL'); }, timeoutMs);
    const collect = stream => data => {
      if (stream === 'out') stdout += data; else stderr += data;
      if (Buffer.byteLength(stdout) + Buffer.byteLength(stderr) > maxBytes) { overflow = true; child.kill('SIGKILL'); }
    };
    child.stdout.on('data', collect('out')); child.stderr.on('data', collect('err'));
    child.on('error', error => { clearTimeout(timer); reject(error); });
    child.on('close', code => {
      clearTimeout(timer);
      let json; try { json = JSON.parse(stdout); } catch { /* asserted by caller */ }
      resolve({ exitCode: code ?? -1, stdout, stderr, json, durationMs: performance.now() - start, timedOut, overflow });
    });
  });
}

const id = char => char.repeat(32);

const WS = id('a');
const APP_CONFIG = id('b');
const SCOPE = id('c');
const SHELL = id('d');
const ROUTE_HOME = id('1');
const ROUTE_RECORD = id('2');
const ROUTE_EMPTY = id('3');
const ROUTE_UNLINKED = id('4');
const ST_HOME = id('5');
const ST_RECORD = id('6');
const ST_EMPTY = id('7');
const SCREEN_HOME = id('8');
const SCREEN_DANGLING = id('9');
const MAC_HOME = id('e');
const MAC_MISSING = id('f');
const DASHBOARD = id('0');
const CANVAS = 'abc'.padEnd(32, '1');
const WIDGET = 'def'.padEnd(32, '2');
const MAC_WIDGET = 'a1b'.padEnd(32, '3');
const WIDGET_VIS = 'fed'.padEnd(32, '2');
const VISUALIZATION = id('14');

const ref = (display, value) => ({ display_value: display, value });

function registryRow(overrides = {}) {
  return {
    sys_id: ref(WS, WS),
    title: ref('Demo Workspace', 'Demo Workspace'),
    path: ref('demo', 'demo'),
    page: ref('', ''),
    root_macroponent: ref('Workspace App Shell', SHELL),
    admin_panel: ref('UX App Configuration: Demo Experience', APP_CONFIG),
    admin_panel_table: ref('sys_ux_app_config', 'sys_ux_app_config'),
    parent_app: ref('Unified Navigation app shell', id('9a')),
    active: ref('true', 'true'),
    sys_scope: ref('Demo Scope', SCOPE),
    ...overrides,
  };
}

const tables = {
  sys_ux_page_registry: [registryRow()],
  sys_ux_app_config: [{
    sys_id: ref(APP_CONFIG, APP_CONFIG),
    name: ref('Demo Experience', 'Demo Experience'),
    landing_path: ref('home', 'home'),
    default_route_type: ref('', ''),
    active: ref('true', 'true'),
  }],
  sys_ux_app_route: [
    {
      sys_id: ref(ROUTE_HOME, ROUTE_HOME), name: ref('Home', 'Home'), route_type: ref('home', 'home'),
      order: ref('100', '100'), app_config: ref('Demo Experience', APP_CONFIG),
      screen_type: ref('Home Screen', ST_HOME), parent_macroponent: ref('Workspace App Shell', SHELL),
      description: ref('', ''),
    },
    {
      sys_id: ref(ROUTE_RECORD, ROUTE_RECORD), name: ref('Record', 'Record'), route_type: ref('record', 'record'),
      order: ref('200', '200'), app_config: ref('Demo Experience', APP_CONFIG),
      screen_type: ref('Record Screen', ST_RECORD), parent_macroponent: ref('', ''),
      description: ref('', ''),
    },
    {
      sys_id: ref(ROUTE_EMPTY, ROUTE_EMPTY), name: ref('Empty', 'Empty'), route_type: ref('empty', 'empty'),
      order: ref('300', '300'), app_config: ref('Demo Experience', APP_CONFIG),
      screen_type: ref('Unused Screen', ST_EMPTY), parent_macroponent: ref('', ''),
      description: ref('', ''),
    },
    {
      sys_id: ref(ROUTE_UNLINKED, ROUTE_UNLINKED), name: ref('Unlinked', 'Unlinked'), route_type: ref('unlinked', 'unlinked'),
      order: ref('400', '400'), app_config: ref('Demo Experience', APP_CONFIG),
      screen_type: ref('', ''), parent_macroponent: ref('', ''),
      description: ref('', ''),
    },
  ],
  sys_ux_screen: [
    {
      sys_id: ref(SCREEN_HOME, SCREEN_HOME), name: ref('Home default', 'Home default'),
      app_config: ref('Demo Experience', APP_CONFIG), screen_type: ref('Home Screen', ST_HOME),
      macroponent: ref('Home Page', MAC_HOME), active: ref('true', 'true'), order: ref('0', '0'),
    },
    {
      // The macroponent row for this screen is deliberately absent from the
      // fixture: a dangling reference must be reported, not rendered blank.
      sys_id: ref(SCREEN_DANGLING, SCREEN_DANGLING), name: ref('Record default', 'Record default'),
      app_config: ref('Demo Experience', APP_CONFIG), screen_type: ref('Record Screen', ST_RECORD),
      macroponent: ref('Deleted macroponent', MAC_MISSING), active: ref('true', 'true'), order: ref('0', '0'),
    },
  ],
  sys_ux_macroponent: [
    { sys_id: ref(SHELL, SHELL), name: ref('Workspace App Shell', 'Workspace App Shell'), category: ref('', ''), extends: ref('', ''), description: ref('', '') },
    { sys_id: ref(MAC_HOME, MAC_HOME), name: ref('Home Page', 'Home Page'), category: ref('', ''), extends: ref('', ''), description: ref('', '') },
    { sys_id: ref(MAC_WIDGET, MAC_WIDGET), name: ref('Score Card', 'Score Card'), category: ref('', ''), extends: ref('', ''), description: ref('', '') },
  ],
  sys_ux_page_property: [
    {
      sys_id: id('11'), name: ref('chrome_header', 'chrome_header'), type: ref('json', 'json'),
      value: ref('{"privatePage":{"searchEnabled":true}}', '{"privatePage":{"searchEnabled":true}}'),
      page: ref('Demo Workspace', WS), route: ref('', ''), suffix: ref('', ''), unique_name: ref('demo.root.chrome_header', 'demo.root.chrome_header'),
    },
    {
      sys_id: id('12'), name: ref('tablesSupportingSentiment', 'tablesSupportingSentiment'), type: ref('string', 'string'),
      value: ref('incident', 'incident'), page: ref('Demo Workspace', WS), route: ref('Record', ROUTE_RECORD),
      suffix: ref('tablesSupportingSentiment', 'tablesSupportingSentiment'), unique_name: ref('demo.route.tablesSupportingSentiment', 'demo.route.tablesSupportingSentiment'),
    },
  ],
  par_dashboard: [{
    sys_id: ref(DASHBOARD, DASHBOARD), name: ref('Ops Dashboard', 'Ops Dashboard'),
    experience: ref('Demo Workspace', WS), sys_ux_app_route: ref('Record', ROUTE_RECORD),
    sys_ux_screen: ref('Record default', SCREEN_DANGLING),
  }],
  par_dashboard_canvas: [{
    sys_id: ref(CANVAS, CANVAS), dashboard: ref('Ops Dashboard', DASHBOARD), dashboard_tab: ref('Overview', id('13')),
  }],
  par_dashboard_widget: [{
    sys_id: ref(WIDGET, WIDGET), name: ref('', ''), canvas: ref('', CANVAS),
    component: ref('Score Card', MAC_WIDGET), visualization: ref('', ''),
    x: ref('0', '0'), y: ref('0', '0'), w: ref('6', '6'), h: ref('4', '4'),
  }],
};

// Only the operators this command emits are implemented: field=value,
// fieldINv1,v2 and ORDERBYx (ignored, the command sorts in memory).
function matches(record, query) {
  return query.split('^').every(clause => {
    if (!clause || clause.startsWith('ORDERBY')) return true;
    const inMatch = /^([a-z0-9_]+)IN(.*)$/i.exec(clause);
    if (inMatch) {
      const wanted = new Set(inMatch[2].split(',').map(item => item.trim()));
      return wanted.has(String(record[inMatch[1]]?.value ?? record[inMatch[1]] ?? ''));
    }
    const eq = /^([a-z0-9_]+)=(.*)$/i.exec(clause);
    if (!eq) throw new Error(`fixture does not implement query clause: ${clause}`);
    return String(record[eq[1]]?.value ?? record[eq[1]] ?? '') === eq[2];
  });
}

function project(record, fields) {
  if (!fields) return record;
  return Object.fromEntries(Object.entries(record).filter(([key]) => fields.includes(key)));
}

async function fixture(t, { failTable = null, failStatus = 403, profile = {}, tables: overrides = {} } = {}) {
  const root = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'jsn-workspaces-'));
  const data = { ...tables, ...overrides };
  const requests = [];
  const server = http.createServer((request, response) => {
    const url = new URL(request.url, 'http://fixture');
    requests.push({ method: request.method, path: url.pathname, query: Object.fromEntries(url.searchParams) });
    response.setHeader('Content-Type', 'application/json');
    if (request.method === 'POST' && url.pathname === '/angular.do') {
      response.setHeader('x-usertoken-response', 'synthetic-session-token');
      response.end('{}');
      return;
    }
    if (request.method !== 'GET') {
      response.statusCode = 405;
      response.end('{"error":{"message":"mutation refused"}}');
      return;
    }
    const table = url.pathname.startsWith('/api/now/table/') ? url.pathname.slice('/api/now/table/'.length) : '';
    if (!data[table]) {
      response.statusCode = 404;
      response.end('{"error":{"message":"no such table"}}');
      return;
    }
    if (table === failTable) {
      response.statusCode = failStatus;
      response.end(JSON.stringify({ error: { message: 'fixture refuses this table' } }));
      return;
    }
    const query = url.searchParams.get('sysparm_query') || '';
    const fields = url.searchParams.get('sysparm_fields')?.split(',');
    const limit = Number(url.searchParams.get('sysparm_limit') || '20');
    const rows = data[table].filter(record => matches(record, query)).slice(0, limit)
      .map(record => project(record, fields));
    response.end(JSON.stringify({ result: rows }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const target = `http://127.0.0.1:${server.address().port}`;
  fs.mkdirSync(path.join(root, 'servicenow'));
  fs.writeFileSync(path.join(root, 'servicenow/config.json'), JSON.stringify({
    default_profile: 'fixture',
    profiles: { fixture: { instance_url: target, auth_method: 'basic', ...profile } },
  }));
  const env = { ...process.env, HOME: root, XDG_CONFIG_HOME: root, XDG_CACHE_HOME: path.join(root, 'cache'),
    JSN_DATA_HOME: path.join(root, 'data'), SN_USERNAME: 'fixture', SN_PASSWORD: 'fixture-secret',
    JSN_NO_HEADER: '1', JSN_NO_PROMPTS: '1', JSN_NO_VERSION_CHECK: '1', JSN_NO_SKILL_CHECK: '1',
    JSN_NO_DOCS_CHECK: '1', CI: '1' };
  for (const key of Object.keys(env)) if (/PROXY|^NODE_OPTIONS$|^SERVICENOW_/i.test(key)) delete env[key];
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(root, { recursive: true, force: true });
  });
  const run = (args, { json = true } = {}) => runProcess(
    process.execPath,
    [path.join(cliRoot, 'bin/jsn.js'), ...args, '--profile', 'fixture', ...(json ? ['--json'] : [])],
    { cwd: cliRoot, env });
  return { requests, run };
}

const tableRequests = (requests, table) => requests.filter(r => r.path === `/api/now/table/${table}`);

test('workspaces list reads sys_ux_page_registry with path, root app shell and scope', async t => {
  const f = await fixture(t);
  const result = await f.run(['workspaces', 'list', '--limit', '20']);
  assert.equal(result.exitCode, 0, result.stderr);
  assert.equal(result.json?.ok, true);
  const data = result.json.data;
  assert.equal(data.table, 'sys_ux_page_registry');
  assert.equal(data.count, 1);
  assert.deepEqual(data.records[0], {
    sys_id: WS,
    title: 'Demo Workspace',
    path: 'demo',
    active: true,
    scope: { sys_id: SCOPE, name: 'Demo Scope' },
    root_app_shell: { sys_id: SHELL, name: 'Workspace App Shell' },
    parent_app: { sys_id: id('9a'), name: 'Unified Navigation app shell' },
    app_shell_page: null,
    admin_panel_table: 'sys_ux_app_config',
    admin_panel_id: APP_CONFIG,
  });
  assert.deepEqual(data.pagination, { limit: 20, offset: 0, has_more: false });
  assert.equal(data.coverage.complete, true);

  const reads = tableRequests(f.requests, 'sys_ux_page_registry');
  assert.equal(reads.length, 1);
  assert.equal(reads[0].method, 'GET');
  assert.equal(reads[0].query.sysparm_limit, '21', 'one row of lookahead, not a count query');
  assert.equal(reads[0].query.sysparm_display_value, 'all');
  assert.ok(f.requests.every(r => r.method === 'GET' || r.path === '/angular.do'));
});

test('workspaces show joins app config, routes, screens and macroponents by raw sys_id', async t => {
  const f = await fixture(t);
  const result = await f.run(['workspaces', 'show', 'demo']);
  assert.equal(result.exitCode, 0, result.stderr);
  const data = result.json.data;
  assert.equal(data.matched_by, 'path');
  assert.equal(data.workspace.sys_id, WS);
  assert.equal(data.app_config.sys_id, APP_CONFIG);
  assert.equal(data.app_config_state, 'ok');

  const [home, record, empty, unlinked] = data.routes;
  assert.deepEqual(data.routes.map(route => route.sys_id), [ROUTE_HOME, ROUTE_RECORD, ROUTE_EMPTY, ROUTE_UNLINKED]);

  // Every join keeps the raw sys_id next to its display value.
  assert.deepEqual(home.screen_type, { sys_id: ST_HOME, name: 'Home Screen' });
  assert.equal(home.screens.length, 1);
  assert.deepEqual(home.screens[0].macroponent, { sys_id: MAC_HOME, name: 'Home Page' });
  assert.equal(home.screens[0].missing_macroponent, false);

  // A route with no screen is an explicit empty route, not a failed read.
  assert.equal(empty.screens_state, 'ok');
  assert.deepEqual(empty.screens, []);
  assert.equal(empty.screen_count, 0);

  // A route without a screen_type cannot resolve screens and says so.
  assert.equal(unlinked.screens_state, 'unlinked');
  assert.ok(data.coverage.notes.some(item => item.table === 'sys_ux_app_route' && item.reason.includes(ROUTE_UNLINKED)));

  // The screen read is scoped by app config *and* screen type, one read per
  // route that has a screen type (the unlinked route is skipped, not faked).
  const screens = tableRequests(f.requests, 'sys_ux_screen');
  assert.equal(screens.length, 3);
  for (const read of screens) assert.match(read.query.sysparm_query, /^app_config=.*\^screen_type=/);
  assert.equal(screens[0].query.sysparm_limit, '6', 'screens per route + lookahead');

  assert.equal(data.bounds.routes.limit, 25);
  assert.equal(data.bounds.screens_per_route.limit, 5);

  assert.equal(record.screens[0].sys_id, SCREEN_DANGLING);
  assert.equal(data.routes.length, 4);
});

test('a macroponent reference that resolves to nothing is reported, not blank', async t => {
  const f = await fixture(t);
  const result = await f.run(['workspaces', 'show', 'demo']);
  const data = result.json.data;
  const dangling = data.routes.find(route => route.sys_id === ROUTE_RECORD).screens[0];
  assert.deepEqual(dangling.macroponent, { sys_id: MAC_MISSING, name: null });
  assert.equal(dangling.missing_macroponent, true);
  assert.ok(data.coverage.notes.some(item => item.state === 'dangling_reference' && item.reason.includes(MAC_MISSING)));
  assert.equal(data.coverage.complete, false);
});

test('page properties and dashboard widgets are listed with route and component joins', async t => {
  const f = await fixture(t);
  const result = await f.run(['workspaces', 'show', 'demo']);
  const data = result.json.data;
  assert.equal(data.page_properties.length, 2);
  const header = data.page_properties.find(item => item.name === 'chrome_header');
  assert.equal(header.route, null);
  assert.equal(header.value, '{"privatePage":{"searchEnabled":true}}');
  const routeProperty = data.page_properties.find(item => item.name === 'tablesSupportingSentiment');
  assert.deepEqual(routeProperty.route, { sys_id: ROUTE_RECORD, name: 'Record' });

  assert.equal(data.dashboards.length, 1);
  const dashboard = data.dashboards[0];
  assert.deepEqual(dashboard.route, { sys_id: ROUTE_RECORD, name: null });
  assert.equal(dashboard.widgets.length, 1);
  assert.deepEqual(dashboard.widgets[0].component, { sys_id: MAC_WIDGET, name: 'Score Card' });
  assert.equal(dashboard.widgets[0].canvas_id, CANVAS);

  // Long property values are a bounded prefix with the full byte count.
  const long = await f.run(['workspaces', 'show', 'demo', '--properties', '1']);
  assert.equal(long.json.data.page_properties.length, 1);
  assert.equal(long.json.data.page_properties_truncated, true);
});

test('a table that cannot be read is a partial workspace with the table and reason', async t => {
  const f = await fixture(t, { failTable: 'sys_ux_screen', failStatus: 403 });
  const result = await f.run(['workspaces', 'show', 'demo']);
  assert.equal(result.exitCode, 0, result.stderr);
  const data = result.json.data;
  assert.equal(data.coverage.complete, false);
  assert.equal(data.coverage.components.screens, 'partial');
  assert.ok(data.coverage.notes.some(item => item.table === 'sys_ux_screen' && item.state === 'inaccessible'));
  // Routes are still listed; the screens of each route say they were not read.
  assert.equal(data.routes[0].screens_state, 'inaccessible');
  assert.deepEqual(data.routes[0].screens, []);
  assert.equal(data.page_properties.length, 2);
});

test('a failed workspace read names the table and the reason instead of an empty workspace', async t => {
  const f = await fixture(t, { failTable: 'sys_ux_page_registry', failStatus: 403 });
  const result = await f.run(['workspaces', 'show', 'demo']);
  assert.notEqual(result.exitCode, 0);
  const output = `${result.stdout}${result.stderr}`;
  assert.match(output, /sys_ux_page_registry/);
  assert.match(output, /inaccessible|403|HTTP 403/);

  const list = await f.run(['workspaces', 'list']);
  assert.notEqual(list.exitCode, 0, 'a list read that failed is not an empty page');
  assert.match(`${list.stdout}${list.stderr}`, /sys_ux_page_registry/);
});

test('an unknown workspace path fails with not_found, never an empty shell', async t => {
  const f = await fixture(t);
  const result = await f.run(['workspaces', 'show', 'not-a-workspace']);
  assert.equal(result.exitCode, 1);
  // not_found renders like every other failure: an envelope on stdout in JSON mode, prose on stderr otherwise.
  assert.match(`${result.stdout}${result.stderr}`, /not_found/);
  assert.match(`${result.stdout}${result.stderr}`, /workspace path not found: not-a-workspace/);
});

test('workspaces list and show work on a read-only profile with GET-only traffic', async t => {
  const f = await fixture(t, { profile: { read_only: true } });
  const list = await f.run(['workspaces', 'list']);
  assert.equal(list.exitCode, 0, list.stderr);
  assert.equal(list.json.data.count, 1);

  const show = await f.run(['workspaces', 'show', WS]);
  assert.equal(show.exitCode, 0, show.stderr);
  assert.equal(show.json.data.matched_by, 'sys_id');
  assert.equal(show.json.data.workspace.path, 'demo');
  assert.ok(f.requests.every(r => r.method === 'GET' || (r.method === 'POST' && r.path === '/angular.do')),
    'a read-only profile must only ever see GET table reads');
});

test('an unreadable app config is a partial workspace that still reads the independent tables', async t => {
  const f = await fixture(t, { failTable: 'sys_ux_app_config', failStatus: 403 });
  const result = await f.run(['workspaces', 'show', 'demo']);
  assert.equal(result.exitCode, 0, result.stderr);
  const data = result.json.data;
  assert.equal(data.app_config, null);
  assert.equal(data.app_config_state, 'inaccessible');
  assert.equal(data.coverage.complete, false);
  assert.equal(data.coverage.components.app_config, 'inaccessible');
  assert.equal(data.coverage.components.routes, 'inaccessible');
  assert.ok(data.coverage.notes.some(item => item.table === 'sys_ux_app_config'
    && item.state === 'inaccessible' && item.reason.includes('HTTP 403')));

  // Routes hang off the app config, so they are not even attempted; the reads
  // that do not depend on it still run.
  assert.deepEqual(data.routes, []);
  assert.equal(tableRequests(f.requests, 'sys_ux_app_route').length, 0);
  assert.equal(data.page_properties.length, 2);
  assert.equal(data.dashboards.length, 1);
  assert.equal(data.dashboards[0].widgets.length, 1);

  // The human line names the table's state instead of crashing or claiming routes.
  const human = await f.run(['workspaces', 'show', 'demo', '--styled'], { json: false });
  assert.equal(human.exitCode, 0, human.stderr);
  assert.match(human.stdout, /app config: not readable \(inaccessible\)/);
  assert.match(human.stdout, /sys_ux_app_config: inaccessible — inaccessible HTTP 403/);
});

test('a dashboard widget with no component but a visualization is kept in every format', async t => {
  const f = await fixture(t, {
    tables: {
      par_dashboard_widget: [
        ...tables.par_dashboard_widget,
        {
          sys_id: ref(WIDGET_VIS, WIDGET_VIS), name: ref('Visualization only', 'Visualization only'),
          canvas: ref('', CANVAS), component: ref('', ''), visualization: ref('Bar chart', VISUALIZATION),
          x: ref('6', '6'), y: ref('0', '0'), w: ref('6', '6'), h: ref('4', '4'),
        },
      ],
    },
  });
  const result = await f.run(['workspaces', 'show', 'demo']);
  assert.equal(result.exitCode, 0, result.stderr);
  const widgets = result.json.data.dashboards[0].widgets;
  assert.equal(widgets.length, 2);
  const visualOnly = widgets.find(widget => widget.sys_id === WIDGET_VIS);
  assert.equal(visualOnly.component, null);
  assert.deepEqual(visualOnly.visualization, { sys_id: VISUALIZATION, name: null });
  assert.equal(visualOnly.name, 'Visualization only');

  const human = await f.run(['workspaces', 'show', 'demo', '--styled'], { json: false });
  assert.equal(human.exitCode, 0, human.stderr);
  assert.match(human.stdout, new RegExp(`Visualization only \\[${WIDGET_VIS}\\] → no component reference \\(visualization ${VISUALIZATION}\\)`));
  // A widget that does have a component still renders it.
  assert.match(human.stdout, /→ Score Card \(/);
});

test('human output states the bounds and reads it used', async t => {
  const f = await fixture(t);
  const result = await f.run(['workspaces', 'show', 'demo', '--routes', '4', '--styled'], { json: false });
  assert.equal(result.exitCode, 0, result.stderr);
  assert.match(result.stdout, /Workspace: Demo Workspace/);
  assert.match(result.stdout, /▶ ROUTES \(4 shown, limit 4/);
  assert.match(result.stdout, /screens: none — no sys_ux_screen row has this app config and screen type/);
  assert.match(result.stdout, /macroponent reference unresolved/);
  assert.match(result.stdout, /Reads: \d+ table read\(s\)/);
  assert.match(result.stdout, /Bounds: routes ≤ 4/);
  assert.match(result.stdout, /Partial workspace/);
});
