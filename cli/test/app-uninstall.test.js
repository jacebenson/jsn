// `jsn app uninstall` — native scoped application deletion (issue #1135).
//
// The route is the one the sys_app Delete UI action drives: the hidden
// hierarchical_progress_viewer calls com.snc.apps.AppsAjaxProcessor.start with
// sysparm_function=deleteApplication and the app's exact sys_id. It needs an
// authenticated UI session (Cookie + X-UserToken) and admin; the worker returns
// a sys_execution_tracker id that must be polled to a terminal state, then the
// exact sys_app/sys_scope/sys_package rows must be read back absent.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { buildCLI } from '../src/cli.js';
import { collectCapabilities, mutationPaths } from '../src/capabilities.js';
import { isMutationCommand } from '../src/mutations.js';

const CLI = path.resolve('bin/jsn.js');
const APP_ID = 'b'.repeat(32);
const SCOPE = 'x_8821_probe';
const PROGRESS_ID = 'c'.repeat(32);

function loopbackInstance(t, { state = 'Successful', message = 'Application deleted', rows = null, currentApp = APP_ID } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'jsn-app-uninstall-'));
  const requests = [];
  const tables = rows ?? {
    sys_app: [{ sys_id: APP_ID, name: 'JSN Probe App', scope: SCOPE, version: '1.0.0', uninstall_blocked: 'false', sn_managed: 'false' }],
    sys_scope: [{ sys_id: APP_ID, scope: SCOPE, name: 'JSN Probe App' }],
    sys_package: [{ sys_id: APP_ID, name: 'JSN Probe App' }],
    sys_execution_tracker: [{ sys_id: PROGRESS_ID, state, message }],
  };
  const server = http.createServer((request, response) => {
    const url = new URL(request.url, 'http://fixture');
    requests.push({ method: request.method, path: url.pathname, query: Object.fromEntries(url.searchParams) });
    response.setHeader('Content-Type', 'application/json');
    if (url.pathname.includes('angular.do')) {
      response.setHeader('Set-Cookie', 'JSESSIONID=fixture-session; Path=/');
      response.setHeader('x-usertoken-response', 'fixture-token');
      response.end(JSON.stringify({ status: 'success', session_token: 'fixture-token' }));
      return;
    }
    if (request.method === 'GET' && url.pathname === '/api/now/ui/concoursepicker/application') {
      response.end(JSON.stringify({ result: { current: currentApp } }));
      return;
    }
    if (request.method === 'POST' && url.pathname === '/xmlhttp.do') {
      // The native delete has happened by the time the worker starts.
      delete tables.sys_app;
      delete tables.sys_scope;
      delete tables.sys_package;
      response.setHeader('Content-Type', 'application/xml');
      response.end(`<?xml version="1.0" encoding="UTF-8"?><xml answer="${PROGRESS_ID}" sysparm_name="start" sysparm_processor="com.snc.apps.AppsAjaxProcessor"></xml>`);
      return;
    }
    if (request.method !== 'GET') {
      response.statusCode = 405;
      response.end(JSON.stringify({ error: { message: 'fixture refuses this write' } }));
      return;
    }
    const prefix = '/api/now/table/';
    if (!url.pathname.startsWith(prefix)) {
      response.statusCode = 404;
      response.end(JSON.stringify({ error: { message: 'not a table route' } }));
      return;
    }
    const rest = url.pathname.slice(prefix.length).split('/');
    const table = rest[0];
    if (rows && !tables[table]) {
      response.statusCode = 404;
      response.end(JSON.stringify({ error: { message: 'no such table' } }));
      return;
    }
    const all = tables[table] ?? [];
    if (rest[1]) {
      const row = all.find(item => String(item.sys_id) === rest[1]);
      if (!row) {
        response.statusCode = 404;
        response.end(JSON.stringify({ error: { message: 'not found' } }));
      } else {
        response.end(JSON.stringify({ result: row }));
      }
      return;
    }
    const query = url.searchParams.get('sysparm_query') || '';
    const limit = Number(url.searchParams.get('sysparm_limit') || '20');
    const matches = all.filter(row => query.split('^').filter(Boolean).every(clause => {
      if (/^ORDERBY/i.test(clause)) return true;
      const [field, ...restValue] = clause.split('=');
      return String(row[field] ?? '') === restValue.join('=');
    })).slice(0, limit);
    response.end(JSON.stringify({ result: matches }));
  });
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => {
    fs.mkdirSync(path.join(root, 'servicenow'));
    fs.writeFileSync(path.join(root, 'servicenow/config.json'), JSON.stringify({
      default_profile: 'fixture',
      profiles: { fixture: { instance_url: `http://127.0.0.1:${server.address().port}`, auth_method: 'basic' } },
    }));
    const env = {
      ...process.env,
      HOME: root,
      XDG_CONFIG_HOME: root,
      XDG_CACHE_HOME: path.join(root, 'cache'),
      JSN_DATA_HOME: path.join(root, 'data'),
      SN_USERNAME: 'fixture',
      SN_PASSWORD: 'fixture-secret',
      JSN_NO_HEADER: '1',
      JSN_NO_PROMPTS: '1',
      JSN_NO_VERSION_CHECK: '1',
      JSN_NO_SKILL_CHECK: '1',
      JSN_NO_DOCS_CHECK: '1',
      CI: '1',
    };
    for (const key of Object.keys(env)) if (/PROXY|^NODE_OPTIONS$|^SERVICENOW_/i.test(key)) delete env[key];
    t.after(async () => {
      await new Promise(done => server.close(done));
      fs.rmSync(root, { recursive: true, force: true });
    });
    const run = args => new Promise(done => {
      const child = spawn(process.execPath, [CLI, ...args, '--profile', 'fixture', '--json'], { cwd: path.resolve('.'), env });
      let stdout = '', stderr = '';
      child.stdout.on('data', chunk => { stdout += chunk; });
      child.stderr.on('data', chunk => { stderr += chunk; });
      child.on('close', status => {
        let json;
        try { json = JSON.parse(stdout); } catch { /* asserted by callers */ }
        done({ status, stdout, stderr, json });
      });
    });
    resolve({ requests, run, tables });
  }));
}

test('app uninstall is a declared mutation and its plan is read-only', () => {
  buildCLI([]);
  const caps = collectCapabilities().get('app');
  assert.ok(caps.mutationSubcommands.includes('uninstall'));
  assert.deepEqual(caps.mutationReadOnlyFlags.uninstall, ['plan']);
  assert.equal(isMutationCommand({ _: ['app', 'uninstall'], application: SCOPE }), true);
  assert.equal(isMutationCommand({ _: ['app', 'uninstall'], application: SCOPE, plan: true }), false);
  assert.ok(mutationPaths().some(pattern => pattern[0] === 'app' && pattern[1] === 'uninstall'));
});

test('--plan resolves the exact scope read-only and never calls the delete processor', async t => {
  const instance = await loopbackInstance(t);
  const result = await instance.run(['app', 'uninstall', SCOPE, '--plan']);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(result.json.ok, true);
  assert.equal(result.json.data.plan, true);
  assert.equal(result.json.data.written_to_instance, false);
  assert.equal(result.json.data.sys_id, APP_ID);
  assert.equal(result.json.data.scope, SCOPE);
  assert.equal(instance.requests.some(call => call.path === '/xmlhttp.do'), false);
  assert.ok(instance.requests.every(call => call.method === 'GET' || call.path.includes('angular.do')));
});

test('refuses a name-shaped selector and an unconfirmed run before any delete call', async t => {
  const instance = await loopbackInstance(t);
  const named = await instance.run(['app', 'uninstall', 'JSN Probe App']);
  assert.notEqual(named.status, 0);
  assert.equal(named.json?.ok, false);
  assert.equal(instance.requests.some(call => call.path === '/xmlhttp.do'), false);

  const unconfirmed = await instance.run(['app', 'uninstall', SCOPE]);
  assert.equal(unconfirmed.status, 1, unconfirmed.stdout + unconfirmed.stderr);
  assert.equal(unconfirmed.json.code, 'confirmation_required');
  assert.equal(instance.requests.some(call => call.path === '/xmlhttp.do'), false);
  assert.equal(instance.tables.sys_app.length, 1);
});

test('uninstall posts the native processor request once, polls the tracker, and verifies absent rows', async t => {
  const instance = await loopbackInstance(t);
  const result = await instance.run(['app', 'uninstall', APP_ID, '--yes']);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(result.json.ok, true);
  assert.equal(result.json.data.uninstalled, true);
  assert.equal(result.json.data.progress_id, PROGRESS_ID);
  assert.equal(result.json.data.tracker.state, 'successful');
  assert.deepEqual(result.json.data.readback, { sys_app: 'absent', sys_scope: 'absent', sys_package: 'absent' });

  const deletes = instance.requests.filter(call => call.path === '/xmlhttp.do');
  assert.equal(deletes.length, 1);
  assert.equal(deletes[0].method, 'POST');
  assert.deepEqual(deletes[0].query, {
    sysparm_processor: 'com.snc.apps.AppsAjaxProcessor',
    sysparm_name: 'start',
    sysparm_function: 'deleteApplication',
    sysparm_sys_id: APP_ID,
    sysparm_delete_all: 'true',
    sysparm_delete_ide_source_files: 'true',
    sysparm_progress_name: 'Deleting application',
    sysparm_show_done_button: 'true',
    sysparm_ajax_processor: 'com.snc.apps.AppsAjaxProcessor',
  });
  // Exact identity lookups only: never a loose name query.
  const reads = instance.requests.filter(call => call.path.startsWith('/api/now/table/sys_app'));
  assert.ok(reads.length > 0);
  assert.ok(reads.every(call => /^sys_id=[0-9a-f]{32}(\^ORscope=[A-Za-z0-9_.-]+)?$/.test(call.query.sysparm_query || '')
    || /^scope=[A-Za-z0-9_.-]+$/.test(call.query.sysparm_query || '')));
});

test('refuses a foreign session scope before starting the native delete worker', async t => {
  const instance = await loopbackInstance(t, { currentApp: 'global' });
  const result = await instance.run(['app', 'uninstall', SCOPE, '--yes']);
  assert.notEqual(result.status, 0);
  assert.match(result.json.error, /current application scope/);
  assert.match(result.json.hint, /jsn scopes set x_8821_probe/);
  assert.equal(instance.requests.some(call => call.path === '/xmlhttp.do'), false);
  assert.equal(instance.tables.sys_app.length, 1);
});

test('a failed tracker is reported once and never retried', async t => {
  const instance = await loopbackInstance(t, { state: 'Failed', message: "You do not have permission to delete application 'JSN Probe App'" });
  const result = await instance.run(['app', 'uninstall', SCOPE, '--yes']);
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.json.error, /permission to delete application/);
  assert.equal(instance.requests.filter(call => call.path === '/xmlhttp.do').length, 1);
});
