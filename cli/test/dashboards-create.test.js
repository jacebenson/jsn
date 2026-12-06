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
import { loopbackCredentialArgs, loopbackFixtureEnv } from './support/loopback-credential-fixture.mjs';
import { dashboardsCmd } from '../src/commands/dashboards.js';
import { isMutationCommand } from '../src/mutations.js';
import { errAPI } from '../src/errors.js';
import { addWidget, widgetProps } from '../src/dashboards-write.js';
import { SDKClient } from '../src/sdk.js';
import { makeApp } from './support/app-test-helpers.js';
import { captureCommands, findHandler, wrapHandler } from './support/command-test-helpers.js';

const handler = findHandler(captureCommands(dashboardsCmd(wrapHandler)), 'create');
const id = n => n.toString(16).padStart(32, '0');

// A tiny Table API: rows per table, answering the queries create and its read-back send.
function fixture({ tables = {}, createError = {}, alter = {} } = {}) {
  const calls = [];
  const rows = { par_dashboard: [], par_dashboard_tab: [], par_dashboard_canvas: [], par_dashboard_widget: [] };
  let next = 1;
  const sdk = {
    listStrict: async (table, params) => {
      const query = params.get('sysparm_query');
      calls.push(['listStrict', table, query]);
      if (tables[table] instanceof Error) throw tables[table];
      if (tables[table]) return tables[table];
      const [first] = query.split('^');
      const [field, value] = first.includes('IN') && !first.includes('=') ? [first.split('IN')[0], first.split('IN')[1].split(',')] : first.split('=');
      const found = rows[table].filter(row => Array.isArray(value) ? value.includes(row[field]) : row[field] === value);
      return (alter[table] || (x => x))(found).slice(0, Number(params.get('sysparm_limit')));
    },
    create: async (table, data) => {
      calls.push(['create', table, data]);
      if (createError[table]) throw createError[table];
      const row = { sys_id: id(next++), ...data };
      rows[table].push(row);
      return row;
    },
  };
  return { calls, rows, app: makeApp({ sdk }) };
}
const writes = calls => calls.filter(call => call[0] === 'create');
const argv = (extra = {}) => ({ name: 'Service desk', tab: 'Open work', _: ['dashboards', 'create'], ...extra });

test('create is a mutation; list and show stay reads', () => {
  assert.equal(isMutationCommand({ _: ['dashboards', 'create'] }), true);
  assert.equal(isMutationCommand({ _: ['dashboards', 'list'] }), false);
  assert.equal(isMutationCommand({ _: ['dashboards', 'show'] }), false);
});

test('without --yes it checks the name and writes nothing', async () => {
  const { calls, app } = fixture();
  await handler({ app, ...argv({ description: 'Queues' }) });
  assert.deepEqual(calls, [['listStrict', 'par_dashboard', 'name=Service desk']]);
  const { data, opts } = app.lastOk;
  assert.equal(data.preview, true);
  assert.deepEqual(data.dashboard, { name: 'Service desk', tab: 'Open work', description: 'Queues' });
  assert.equal(data.rerun, "jsn dashboards create 'Service desk' --tab 'Open work' --description Queues --yes");
  assert.match(opts.summary, /^Preview: .*nothing written$/);
});

test('--yes writes the dashboard, the canvas above its tabs, one tab and its canvas, then reads them back', async () => {
  const { calls, app } = fixture();
  await handler({ app, ...argv({ yes: true }) });
  assert.deepEqual(writes(calls), [
    ['create', 'par_dashboard', { name: 'Service desk', active: 'true', grid: '48' }],
    ['create', 'par_dashboard_canvas', { dashboard: id(1), layout: '[]' }],
    ['create', 'par_dashboard_tab', { dashboard: id(1), name: 'Open work', order: '0', active: 'true' }],
    ['create', 'par_dashboard_canvas', { dashboard: id(1), dashboard_tab: id(3), layout: '[]' }],
  ]);
  assert.deepEqual(calls.slice(5).map(call => call[2].split('^')[0]), [`sys_id=${id(1)}`, `dashboard=${id(1)}`, `dashboard=${id(1)}`, `canvasIN${id(2)},${id(4)}`], 'read back by raw sys_id');
  const { data, opts } = app.lastOk;
  assert.equal(data.created, true);
  assert.equal(data.dashboard.sys_id, id(1));
  assert.deepEqual(data.tabs.map(tab => tab.name), ['Open work']);
  assert.equal(opts.summary, 'Created dashboard "Service desk"; read back');
  assert.equal(opts.breadcrumbs[0].cmd, `jsn dashboards show ${id(1)}`);
});

test('rejected input writes nothing and sends no request', async () => {
  for (const [extra, message] of [
    [{ name: '  ' }, /dashboard name/], [{ name: 'x'.repeat(101) }, /dashboard name/], [{ name: 'a^name=b' }, /dashboard name/], [{ name: 'a\nb' }, /dashboard name/],
    [{ tab: '' }, /--tab/], [{ tab: 'a^b' }, /--tab/], [{ description: 'd'.repeat(4001) }, /--description/],
  ]) {
    const { calls, app } = fixture();
    await assert.rejects(handler({ app, ...argv({ yes: true, ...extra }) }), error => error.code === 'usage_error' && message.test(error.message) && /Nothing was written/.test(error.message), JSON.stringify(extra));
    assert.deepEqual(calls, [], JSON.stringify(extra));
  }
});

test('a name already in use, a denied or a malformed name check is refused before any write', async () => {
  const taken = fixture({ tables: { par_dashboard: [{ sys_id: id(9), name: 'Service desk' }] } });
  await assert.rejects(handler({ app: taken.app, ...argv({ yes: true }) }), error => error.code === 'usage_error' && /already named "Service desk"/.test(error.message) && error.hint.includes(id(9)));
  for (const tables of [{ par_dashboard: errAPI(403, 'denied') }, { par_dashboard: { result: 'x' } }]) {
    const { calls, app } = fixture({ tables });
    await assert.rejects(handler({ app, ...argv({ yes: true }) }));
    assert.deepEqual(writes(calls), []);
    assert.equal(app.lastOk, undefined);
  }
  assert.deepEqual(writes(taken.calls), []);
});

test('a failed or unconfirmed step names what was written and is never a success', async () => {
  const first = fixture({ createError: { par_dashboard: errAPI(500, 'down') } });
  await assert.rejects(handler({ app: first.app, ...argv({ yes: true }) }), /down/);
  assert.equal(first.app.lastOk, undefined);

  const tab = fixture({ createError: { par_dashboard_tab: errAPI(403, 'denied') } });
  await assert.rejects(handler({ app: tab.app, ...argv({ yes: true }) }), error => /only partly created/.test(error.message) && error.message.includes(`par_dashboard ${id(1)}`) && error.message.includes(`par_dashboard_canvas ${id(2)}`));
  assert.equal(tab.app.lastOk, undefined);

  const noId = fixture();
  noId.app.sdk.create = async () => ({});
  await assert.rejects(handler({ app: noId.app, ...argv({ yes: true }) }), /returned no sys_id/);

  const renamed = fixture({ alter: { par_dashboard_tab: found => found.map(row => ({ ...row, name: 'Other' })) } });
  await assert.rejects(handler({ app: renamed.app, ...argv({ yes: true }) }), error => error.message.includes(`(${id(1)}) was created but reads back differently`));
  assert.equal(renamed.app.lastOk, undefined);

  const gone = fixture({ alter: { par_dashboard: found => found.length && found[0].sys_id ? [] : found } });
  await assert.rejects(handler({ app: gone.app, ...argv({ yes: true }) }), /was created but did not read back/);
});

test('real CLI: a read-only profile refuses create, preview included, before any request', async () => {
  const calls = [];
  const server = createServer((req, res) => { calls.push(new URL(req.url, 'http://fixture.invalid').pathname); res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify({ result: [] })); });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'jsn-dashboards-create-')));
  fs.mkdirSync(path.join(home, 'servicenow'));
  fs.writeFileSync(path.join(home, 'servicenow/config.json'), JSON.stringify({ default_profile: 'fixture', profiles: { fixture: { instance_url: `http://127.0.0.1:${server.address().port}`, auth_method: 'basic', read_only: true } } }));
  const env = loopbackFixtureEnv({ HOME: home, XDG_CONFIG_HOME: home, XDG_CACHE_HOME: home, JSN_DATA_HOME: path.join(home, 'data'), SN_USERNAME: 'fixture', SN_PASSWORD: 'fixture-secret', JSN_NO_VERSION_CHECK: '1', JSN_NO_SKILL_CHECK: '1', JSN_NO_HEADER: '1', JSN_NO_PROMPTS: '1' });
  const cli = fileURLToPath(new URL('../bin/jsn.js', import.meta.url));
  const run = args => promisify(execFile)(process.execPath, [...loopbackCredentialArgs, cli, 'dashboards', ...args], { env, cwd: home, timeout: 20000 });
  const runAlias = args => promisify(execFile)(process.execPath, [...loopbackCredentialArgs, cli, 'dashboard', ...args], { env, cwd: home, timeout: 20000 });
  try {
    for (const args of [['create', 'Service desk', '--json'], ['create', 'Service desk', '--yes', '--json'], ['--alias', 'create', 'Service desk', '--yes', '--json'], ['add-widget', 'Service desk', '--type', 'score', '--table', 'incident', '--title', 'P1', '--json']]) {
      const error = await (args[0] === '--alias' ? runAlias(args.slice(1)) : run(args)).then(() => null, e => e);
      assert.ok(error, JSON.stringify(args));
      assert.equal(JSON.parse(error.stdout).code, 'read_only', JSON.stringify(args));
    }
    assert.deepEqual(calls.filter(p => p.startsWith('/api/now/table/')), [], 'refused before any table request');
    assert.match((await run(['create', '--help'])).stdout, /--tab[\s\S]*--yes/);
    assert.match((await run(['--help'])).stdout, /create <name> +Create a dashboard with one tab/);
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('add-widget whose layout update comes back empty is judged by its read-back', async () => {
  const f = fixture();
  f.rows.par_dashboard.push({ sys_id: id(21), name: 'Service desk', active: 'true' });
  f.rows.par_dashboard_tab.push({ sys_id: id(23), dashboard: id(21), name: 'Open work', canvas: id(24), order: '100' });
  f.rows.par_dashboard_canvas.push({ sys_id: id(24), dashboard: id(21), layout: '[]' });
  // The real client's update, with the instance landing the write and answering with no body.
  const sdk = new SDKClient('https://dev00000.service-now.com', { getAuthHeader: () => 'Basic x' });
  Object.assign(sdk, { listStrict: f.app.sdk.listStrict, create: f.app.sdk.create });
  sdk.request = async (endpoint, { method, body }) => {
    const [table, sysId] = new URL(endpoint).pathname.split('/').slice(-2);
    f.calls.push([method, table, sysId]);
    Object.assign(f.rows[table].find(row => row.sys_id === sysId), JSON.parse(body));
    return null;
  };
  const props = widgetProps('score', { table: 'incident', filter: 'active=true', title: 'P1', metric: 'COUNT' });
  const plan = { dashboard: { sys_id: id(21) }, tab: { name: 'Open work' }, canvas: id(24), layout: [], kind: 'score', component: id(9), title: 'P1', props, x: 0, y: 0, w: 12, h: 8 };
  const result = await addWidget(sdk, plan);
  assert.equal(result.widget.canvas_id, id(24));
  assert.deepEqual(f.calls.filter(call => call[0] === 'PUT').map(call => call[1]), ['par_dashboard_canvas']);
});
