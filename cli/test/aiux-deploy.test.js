// CLI-boundary outcome tests for `jsn aiux deploy`: built artifacts only,
// native guards, exact upserts, readback verification, and fail-closed parsing.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { once } from 'node:events';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { loopbackCredentialArgs, loopbackFixtureEnv } from './support/loopback-credential-fixture.mjs';

const execute = promisify(execFile);
const cli = fileURLToPath(new URL('../bin/jsn.js', import.meta.url));
const scopeId = 'a'.repeat(32);
const setId = 'b'.repeat(32);
const otherScope = 'c'.repeat(32);
const metaId = 'd'.repeat(32);
const userId = 'e'.repeat(32);
const intent = ['--expect-scope', 'x_fixture', '--expect-update-set', 'Feature'];

const hexId = (name) => Buffer.from(String(name)).toString('hex').padEnd(32, '0').slice(0, 32);

function nextRecordId(state) {
  state.seq += 1;
  return state.seq.toString(16).padStart(32, '0');
}

function matchesQuery(row, query) {
  if (!query) return true;
  return query.split('^').filter(Boolean).every((term) => {
    if (term.startsWith('ORDERBY')) return true;
    const index = term.indexOf('=');
    if (index < 0) return false;
    const field = term.slice(0, index);
    const value = term.slice(index + 1);
    return String(row[field] ?? '') === value;
  });
}

async function startFixture(t) {
  const state = {
    rows: new Map(), requests: [], writes: [], seq: 0,
    failTable: '', corrupt: null,
  };
  const server = http.createServer(async (req, res) => {
    let rawBody = '';
    for await (const chunk of req) rawBody += chunk;
    let body = null;
    if (rawBody) {
      try { body = JSON.parse(rawBody); } catch { body = rawBody; }
    }
    const url = new URL(req.url, 'http://fixture.invalid');
    const record = { method: req.method, path: url.pathname, query: url.searchParams.get('sysparm_query'), body };
    state.requests.push(record);
    res.setHeader('Content-Type', 'application/json');
    const send = (result, status = 200) => {
      res.statusCode = status;
      res.end(JSON.stringify({ result }));
    };
    const fail = (message, status = 500) => {
      res.statusCode = status;
      res.end(JSON.stringify({ error: { message, detail: message }, status: 'failure' }));
    };

    if (url.pathname === '/angular.do') return send({});
    if (url.pathname.endsWith('/concoursepicker/application')) return send({ current: scopeId });
    if (url.pathname.endsWith('/concoursepicker/updateset')) return send({ current: { sysId: setId, name: 'Feature' } });
    if (url.pathname.startsWith('/api/now/stats/')) return send({ stats: { count: '1' } });

    if (!url.pathname.startsWith('/api/now/table/')) return fail('Unexpected fixture route', 404);
    const parts = url.pathname.split('/').filter(Boolean);
    const table = parts[3];
    const sysId = parts[4];
    const query = url.searchParams.get('sysparm_query') || '';

    if (table === 'sys_user') return send([{ sys_id: userId, user_name: 'fixture', name: 'Fixture' }]);
    if (table === 'sys_user_preference') {
      const value = query.includes('apps.current_app') ? scopeId : setId;
      return send([{ value, user: userId }]);
    }
    if (table === 'sys_scope') {
      const scope = { sys_id: scopeId, scope: 'x_fixture', name: 'Fixture App' };
      return send(sysId ? scope : (query.includes('x_fixture') || query.includes('Fixture App') || query.includes(scopeId) ? [scope] : []));
    }
    if (table === 'sys_update_set') {
      const set = { sys_id: setId, name: 'Feature', application: scopeId, state: 'in progress' };
      return send(sysId ? set : (query.includes('Feature') || query.includes(setId) ? [set] : []));
    }
    if (table === 'sys_db_object') {
      if (sysId) {
        const name = sysId === metaId ? 'sys_metadata' : 'table';
        return send({ sys_id: sysId, name, super_class: '' });
      }
      const name = (query.match(/name=([^&^]+)/) || [])[1] || '';
      return send([{ sys_id: hexId(name), name, super_class: name === 'sys_metadata' ? '' : metaId }]);
    }

    const rows = state.rows.get(table) || [];
    if (req.method === 'GET' && sysId) {
      const found = rows.find((row) => row.sys_id === sysId);
      return found ? send(found) : fail(`No record ${table}/${sysId}`, 404);
    }
    if (req.method === 'GET') {
      const selected = rows.filter((row) => matchesQuery(row, query));
      const limit = Number(url.searchParams.get('sysparm_limit') || selected.length || 1000);
      const fieldsParam = url.searchParams.get('sysparm_fields');
      const requested = fieldsParam ? fieldsParam.split(',').map((field) => field.trim()).filter(Boolean) : null;
      const project = (row) => requested
        ? Object.fromEntries(requested.map((field) => [field, row[field]]).filter(([, value]) => value !== undefined))
        : row;
      res.setHeader('X-Total-Count', String(selected.length));
      return send(selected.slice(0, limit).map(project));
    }
    if (req.method === 'POST' || req.method === 'PUT' || req.method === 'PATCH') {
      if (state.failTable === table) return fail(`Synthetic ${table} failure`, 500);
      let stored;
      let action;
      if (req.method === 'POST') {
        stored = { sys_id: nextRecordId(state), sys_scope: scopeId, ...body };
        action = 'create';
      } else {
        const existing = rows.find((row) => row.sys_id === sysId);
        if (!existing) return fail(`No record ${table}/${sysId}`, 404);
        stored = { ...existing, ...body, sys_id: existing.sys_id };
        action = 'update';
      }
      if (state.corrupt && state.corrupt.table === table) stored = { ...stored, [state.corrupt.field]: state.corrupt.value };
      // Mimic the live provider's field bounds: sp_widget.name keeps 40 chars.
      if (table === 'sp_widget' && typeof stored.name === 'string') stored = { ...stored, name: stored.name.slice(0, 40) };
      const nextRows = action === 'create'
        ? [...rows, stored]
        : rows.map((row) => (row.sys_id === stored.sys_id ? stored : row));
      state.rows.set(table, nextRows);
      state.writes.push({ method: req.method, table, sys_id: stored.sys_id, action, body, stored });
      return send(stored, req.method === 'POST' ? 201 : 200);
    }
    return fail(`Unsupported ${req.method} ${url.pathname}`, 405);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });
  return { state, baseUrl };
}

function fixtureHome(t, baseUrl, { withReadOnly = false } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'jsn-aiux-deploy-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  fs.mkdirSync(path.join(home, 'servicenow'), { recursive: true });
  const profiles = {
    writer: { instance_url: baseUrl, auth_method: 'basic' },
    ...(withReadOnly ? { ro: { instance_url: baseUrl, auth_method: 'basic', read_only: true } } : {}),
  };
  fs.writeFileSync(path.join(home, 'servicenow', 'config.json'), JSON.stringify({
    default_profile: 'writer', active_profile: 'writer', profiles,
  }));
  return home;
}

async function runCli(args, home) {
  const env = loopbackFixtureEnv({
    HOME: home, XDG_CONFIG_HOME: home, XDG_CACHE_HOME: home, JSN_DATA_HOME: path.join(home, 'data'),
    PATH: '', SN_USERNAME: 'fixture', SN_PASSWORD: 'fixture-secret',
    JSN_NO_VERSION_CHECK: '1', JSN_NO_SKILL_CHECK: '1', JSN_NO_HEADER: '1', JSN_NO_PROMPTS: '1',
  });
  try {
    const { stdout, stderr } = await execute(process.execPath, [...loopbackCredentialArgs, cli, ...args], {
      cwd: home, env, timeout: 20000, maxBuffer: 20 * 1024 * 1024,
    });
    return { code: 0, stdout, stderr };
  } catch (error) {
    return { code: typeof error.code === 'number' ? error.code : 1, stdout: error.stdout || '', stderr: error.stderr || '' };
  }
}

function writeArtifact(home, name, {
  html = '<!DOCTYPE html>\n<html><head><meta charset="utf-8"><link rel="stylesheet" href="./app.css"></head>\n<body><div class="fixture" data-id="7">Hello</div><script type="module" src="./app.js"></script></body></html>\n',
  css = ':root { --accent: #123456; }\nbody { color: white; }\n.jsn-aiux-root { display: block; }\n',
  js = 'export const fixture = true;\nconsole.log("fixture </script> ok");\n',
  description = 'Fixture artifact',
  extras = {},
  entry = 'dist/index.html',
} = {}) {
  const root = path.join(home, name);
  const entryDir = path.dirname(path.join(root, entry));
  fs.mkdirSync(entryDir, { recursive: true });
  fs.writeFileSync(path.join(root, 'aiux.json'), JSON.stringify({ name, description }));
  fs.writeFileSync(path.join(root, entry), html);
  if (css !== null) fs.writeFileSync(path.join(entryDir, 'app.css'), css);
  if (js !== null) fs.writeFileSync(path.join(entryDir, 'app.js'), js);
  for (const [file, content] of Object.entries(extras)) {
    const target = path.join(entryDir, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content);
  }
  return root;
}

function json(result, label) {
  try {
    return JSON.parse(result.stdout);
  } catch {
    assert.fail(`${label}: expected JSON stdout (exit ${result.code}): ${result.stdout}\n${result.stderr}`);
  }
}

async function scenarioDryRunAndGuard(t) {
  const { state, baseUrl } = await startFixture(t);
  const home = fixtureHome(t, baseUrl, { withReadOnly: true });
  const artifact = writeArtifact(home, 'aiux_fixture');

  const dry = await runCli(['aiux', 'deploy', artifact, '--dry-run', '--json'], home);
  assert.equal(dry.code, 0, dry.stdout + dry.stderr);
  const data = json(dry, 'dry-run').data;
  assert.equal(data.dry_run, true);
  assert.equal(data.target, 'uipage');
  assert.equal(data.name, 'aiux_fixture');
  assert.match(data.entry, /dist[\\/]index\.html$/);
  assert.ok(data.bytes > 0);
  assert.ok(data.inlined_assets.includes('dist/app.css'));
  assert.ok(data.inlined_assets.includes('dist/app.js'));
  assert.equal(data.has_aiux_json, true);

  const got = await runCli(['aiux', 'deploy', artifact, '--dry-run', '--get', 'data.dry_run'], home);
  assert.equal(got.code, 0, got.stdout + got.stderr);
  assert.equal(got.stdout.trim(), 'true');

  const roDry = await runCli(['aiux', 'deploy', artifact, '--dry-run', '--profile', 'ro', '--json'], home);
  assert.equal(roDry.code, 0, roDry.stdout + roDry.stderr);
  assert.equal(json(roDry, 'read-only dry-run').data.dry_run, true);

  const refused = await runCli(['aiux', 'deploy', artifact, '--profile', 'ro', '--json'], home);
  assert.notEqual(refused.code, 0);
  assert.equal(json(refused, 'read-only refusal').code, 'read_only');
  assert.match(json(refused, 'read-only refusal').error, /read-only/i);

  const discovery = await runCli(['aiux', '--json'], home);
  assert.equal(discovery.code, 0, discovery.stdout + discovery.stderr);
  assert.match(discovery.stdout, /deploy/);

  const help = await runCli(['aiux', 'deploy', '--help'], home);
  assert.equal(help.code, 0, help.stdout + help.stderr);
  for (const flag of ['--target', '--name', '--description', '--public', '--dry-run', 'Vite']) {
    assert.ok(help.stdout.includes(flag), `${flag} missing from help:\n${help.stdout}`);
  }
  assert.equal(state.requests.length, 0, 'dry-run, guard and help must send no HTTP requests');
}

async function scenarioUiPageUpsert(t) {
  const { state, baseUrl } = await startFixture(t);
  const home = fixtureHome(t, baseUrl);
  const artifact = writeArtifact(home, 'aiux_fixture');

  const created = await runCli(['aiux', 'deploy', artifact, '--target', 'uipage', '--json', ...intent], home);
  assert.equal(created.code, 0, created.stdout + created.stderr);
  const first = json(created, 'create');
  assert.equal(first.data.action, 'created');
  assert.equal(first.data.table, 'sys_ui_page');
  assert.equal(first.data.name, 'aiux_fixture');
  assert.match(first.data.sys_id, /^[0-9a-f]{32}$/);
  const post = state.writes.find((write) => write.method === 'POST');
  assert.equal(post.table, 'sys_ui_page');
  assert.equal(post.body.name, 'aiux_fixture');
  assert.equal(post.body.description, 'Fixture artifact');
  assert.equal(post.body.direct, 'true');
  assert.match(post.body.html, /<\?xml/);
  assert.match(post.body.html, /<j:jelly/);
  assert.match(post.body.html, /<style>/);
  assert.match(post.body.html, /--accent: #123456/);
  assert.match(post.body.html, /<div class="fixture"/);
  assert.doesNotMatch(post.body.html, /<script\b/i);
  assert.doesNotMatch(post.body.html, /src="\.\/app\.js"/);
  assert.match(post.body.client_script, /type = "module"/);
  const encoded = post.body.client_script.match(/atob\("([^"]+)"\)/);
  assert.ok(encoded, 'client script must decode the bundled module');
  assert.match(Buffer.from(encoded[1], 'base64').toString('utf8'), /fixture = true/);
  assert.equal(state.rows.get('sys_ui_page').length, 1);

  const redeployed = await runCli(['aiux', 'deploy', artifact, '--target', 'uipage', '--json', ...intent], home);
  assert.equal(redeployed.code, 0, redeployed.stdout + redeployed.stderr);
  const second = json(redeployed, 'redeploy');
  assert.equal(second.data.action, 'updated');
  assert.equal(second.data.sys_id, first.data.sys_id);
  assert.equal(state.writes.filter((write) => write.method === 'POST').length, 1);
  const update = state.writes.find((write) => write.method === 'PUT');
  assert.equal(update.table, 'sys_ui_page');
  assert.equal(update.sys_id, first.data.sys_id);
  assert.deepEqual(update.body, post.body);
  assert.equal(state.rows.get('sys_ui_page').length, 1);

  const got = await runCli(['aiux', 'deploy', artifact, '--target', 'uipage', '--get', 'data.action', ...intent], home);
  assert.equal(got.code, 0, got.stdout + got.stderr);
  assert.equal(JSON.parse(got.stdout), 'updated');
}

async function scenarioRefusals(t) {
  const { state, baseUrl } = await startFixture(t);
  const home = fixtureHome(t, baseUrl);
  const cases = [];

  cases.push(['missing local script', writeArtifact(home, 'missing_js', {
    html: '<html><head></head><body><script type="module" src="./missing.js"></script></body></html>\n',
    js: null,
  }), /missing|not found|asset/i]);
  cases.push(['remote script', writeArtifact(home, 'remote_js', {
    html: '<html><head></head><body><script type="module" src="https://cdn.example/app.js"></script></body></html>\n',
  }), /remote|external|https|unsupported/i]);
  cases.push(['CSS url asset', writeArtifact(home, 'css_url', {
    css: 'body { background: url(./hero.png); }\n',
  }), /url|CSS|unsupported|hero\.png/i]);
  cases.push(['CSS import', writeArtifact(home, 'css_import', {
    css: '@import "./other.css";\n',
  }), /@import|CSS|unsupported/i]);
  cases.push(['modulepreload link', writeArtifact(home, 'preload_link', {
    html: '<html><head><link rel="stylesheet" href="./app.css"><link rel="modulepreload" href="./app.js"></head><body><script type="module" src="./app.js"></script></body></html>\n',
  }), /link|modulepreload|unsupported/i]);

  const traversal = writeArtifact(home, 'traversal_js', {
    html: '<html><head><link rel="stylesheet" href="./app.css"></head><body><script type="module" src="../outside.js"></script></body></html>\n',
  });
  fs.writeFileSync(path.join(home, 'outside.js'), 'console.log("outside");\n');
  cases.push(['path traversal', traversal, /escape|outside|artifact/i]);

  const symlinked = writeArtifact(home, 'symlink_js');
  fs.rmSync(path.join(symlinked, 'dist', 'app.js'));
  fs.symlinkSync(path.join(home, 'outside.js'), path.join(symlinked, 'dist', 'app.js'));
  cases.push(['symlink escape', symlinked, /escape|outside|artifact/i]);

  for (const [label, artifact, pattern] of cases) {
    const result = await runCli(['aiux', 'deploy', artifact, '--json', ...intent], home);
    assert.notEqual(result.code, 0, `${label}: expected refusal`);
    assert.match(json(result, label).error, pattern, label);
    assert.equal(state.writes.length, 0, `${label}: refusal must not write`);
  }

  const valid = writeArtifact(home, 'aiux_fixture');
  state.rows.set('sys_ui_page', [
    { sys_id: '1'.repeat(32), name: 'aiux_fixture', sys_scope: scopeId },
    { sys_id: '2'.repeat(32), name: 'aiux_fixture', sys_scope: scopeId },
  ]);
  const ambiguous = await runCli(['aiux', 'deploy', valid, '--json', ...intent], home);
  assert.notEqual(ambiguous.code, 0, ambiguous.stdout);
  assert.match(json(ambiguous, 'ambiguous').error, /ambiguous|more than one/i);
  assert.equal(state.writes.length, 0, 'ambiguous target must not write');

  state.rows.set('sys_ui_page', [{ sys_id: '3'.repeat(32), name: 'aiux_fixture', sys_scope: otherScope }]);
  const foreign = await runCli(['aiux', 'deploy', valid, '--json', ...intent], home);
  assert.notEqual(foreign.code, 0, foreign.stdout);
  assert.match(json(foreign, 'foreign scope').error, /scope/i);
  assert.equal(state.writes.length, 0, 'foreign-scope target must not write');

  const wrongContext = await runCli(['aiux', 'deploy', valid, '--json', '--expect-scope', 'x_fixture', '--expect-update-set', 'Wrong'], home);
  assert.notEqual(wrongContext.code, 0, wrongContext.stdout);
  assert.equal(json(wrongContext, 'context refusal').code, 'usage_error');
  assert.equal(state.writes.length, 0, 'context refusal must not write');

  state.rows.delete('sys_ui_page');
  state.rows.set('sp_page', [
    { sys_id: '4'.repeat(32), id: 'aiux_fixture', sys_scope: scopeId },
    { sys_id: '5'.repeat(32), id: 'aiux_fixture', sys_scope: scopeId },
  ]);
  const ambiguousGraph = await runCli(['aiux', 'deploy', valid, '--target', 'spwidget', '--json', ...intent], home);
  assert.notEqual(ambiguousGraph.code, 0, ambiguousGraph.stdout);
  assert.match(json(ambiguousGraph, 'ambiguous graph').error, /ambiguous|more than one/i);
  assert.equal(state.writes.length, 0, 'ambiguous widget graph must fail before any write');

  // A foreign-scope sp_instance in an otherwise matching graph refuses during
  // preflight, before widget or page writes.
  const graph = {
    widget: '6'.repeat(32), page: '7'.repeat(32), container: '8'.repeat(32),
    row: '9'.repeat(32), column: '0'.repeat(32), instance: '1'.repeat(32),
  };
  state.rows.clear();
  state.rows.set('sp_widget', [{ sys_id: graph.widget, id: 'aiux_fixture', name: 'Fixture artifact', sys_scope: scopeId }]);
  state.rows.set('sp_page', [{ sys_id: graph.page, id: 'aiux_fixture', title: 'Fixture artifact', sys_scope: scopeId }]);
  state.rows.set('sp_container', [{ sys_id: graph.container, sp_page: graph.page, order: '1', width: 'container-fluid', sys_scope: scopeId }]);
  state.rows.set('sp_row', [{ sys_id: graph.row, sp_container: graph.container, order: '1', sys_scope: scopeId }]);
  state.rows.set('sp_column', [{ sys_id: graph.column, sp_row: graph.row, order: '1', size: '12', sys_scope: scopeId }]);
  state.rows.set('sp_instance', [{ sys_id: graph.instance, sp_column: graph.column, sp_widget: graph.widget, order: '1', sys_scope: otherScope }]);
  const foreignInstance = await runCli(['aiux', 'deploy', valid, '--target', 'spwidget', '--json', ...intent], home);
  assert.notEqual(foreignInstance.code, 0, foreignInstance.stdout);
  assert.match(json(foreignInstance, 'foreign sp_instance').error, /scope/i);
  assert.equal(state.writes.length, 0, 'foreign-scope graph row must fail preflight with zero writes');
}

async function scenarioSpwidgetGraph(t) {
  const { state, baseUrl } = await startFixture(t);
  const home = fixtureHome(t, baseUrl);
  const artifact = writeArtifact(home, 'aiux_fixture', {
    html: '<!DOCTYPE html>\n<html><head><meta charset="utf-8"><link rel="stylesheet" href="./app.css"></head>\n<body><div class="fixture" data-id="7">Hello</div><script type="module" src="./app.js"></script><script type="module">window.fixtureInline = true;</script></body></html>\n',
    css: ':root { --accent: red; }\nbody { margin: 0; }\n',
    js: 'export const first = 1;\n',
  });

  const created = await runCli(['aiux', 'deploy', artifact, '--target', 'spwidget', '--json', ...intent], home);
  assert.equal(created.code, 0, created.stdout + created.stderr);
  const first = json(created, 'spwidget create');
  assert.equal(first.data.action, 'created');
  assert.equal(first.data.table, 'sp_widget');
  assert.equal(first.data.sp_page.path, '/sp?id=aiux_fixture');
  assert.deepEqual(state.writes.map((write) => write.table), ['sp_widget', 'sp_page', 'sp_container', 'sp_row', 'sp_column', 'sp_instance']);
  const [widgetWrite, pageWrite, containerWrite, rowWrite, columnWrite, instanceWrite] = state.writes;
  const widget = widgetWrite.body;
  assert.equal(widget.id, 'aiux_fixture');
  assert.equal(widget.name, 'Fixture artifact');
  assert.equal(widget.css, '');
  assert.match(widget.template, /\.jsn-aiux-root \{ --accent: red; \}/);
  assert.match(widget.template, /\.jsn-aiux-root \{ margin: 0; \}/);
  assert.match(widget.template, /<div class="fixture"/);
  assert.doesNotMatch(widget.template, /fixtureInline|<script\b/i);
  const chunkList = widget.client_script.match(/var chunks = (\[[^\n]+\]);/);
  assert.ok(chunkList, 'multiple scripts must be emitted as an ordered chunk list');
  const chunks = JSON.parse(chunkList[1]).map((chunk) => Buffer.from(chunk, 'base64').toString('utf8'));
  assert.deepEqual(chunks, ['export const first = 1;\n', 'window.fixtureInline = true;']);
  assert.match(widget.client_script, /for \(var n = 0; n < chunks\.length; n\+\+\)/);
  assert.equal(pageWrite.body.id, 'aiux_fixture');
  assert.equal(pageWrite.body.title, 'Fixture artifact');
  assert.equal(containerWrite.body.sp_page, first.data.sp_page.page_sys_id);
  assert.equal(containerWrite.body.order, '1');
  assert.equal(containerWrite.body.width, 'container-fluid');
  assert.equal(rowWrite.body.sp_container, containerWrite.sys_id);
  assert.equal(rowWrite.body.order, '1');
  assert.equal(columnWrite.body.sp_row, rowWrite.sys_id);
  assert.equal(columnWrite.body.order, '1');
  assert.equal(columnWrite.body.size, '12');
  assert.equal(instanceWrite.body.sp_column, columnWrite.sys_id);
  assert.equal(instanceWrite.body.sp_widget, first.data.sys_id);
  assert.equal(instanceWrite.body.order, '1');
  for (const table of ['sp_widget', 'sp_page', 'sp_container', 'sp_row', 'sp_column', 'sp_instance']) {
    assert.equal(state.rows.get(table).length, 1, `${table} must have one row`);
  }

  const beforeRedeploy = state.writes.length;
  const redeployed = await runCli(['aiux', 'deploy', artifact, '--target', 'spwidget', '--json', ...intent], home);
  assert.equal(redeployed.code, 0, redeployed.stdout + redeployed.stderr);
  const second = json(redeployed, 'spwidget redeploy');
  assert.equal(second.data.action, 'updated');
  assert.equal(second.data.sys_id, first.data.sys_id);
  assert.deepEqual(second.data.sp_page, first.data.sp_page);
  const redeployWrites = state.writes.slice(beforeRedeploy);
  assert.deepEqual(redeployWrites.map((write) => [write.method, write.table]), [
    ['PUT', 'sp_widget'], ['PUT', 'sp_page'], ['PUT', 'sp_instance'],
  ]);
  for (const write of redeployWrites) {
    assert.equal(write.action, 'update');
    assert.equal(write.sys_id, state.rows.get(write.table)[0].sys_id);
  }
  for (const table of ['sp_widget', 'sp_page', 'sp_container', 'sp_row', 'sp_column', 'sp_instance']) {
    assert.equal(state.rows.get(table).length, 1, `${table} must not duplicate on redeploy`);
  }
}

async function scenarioReadbackAndPartialFailure(t) {
  const { state, baseUrl } = await startFixture(t);
  const home = fixtureHome(t, baseUrl);
  const artifact = writeArtifact(home, 'aiux_fixture');

  state.corrupt = { table: 'sys_ui_page', field: 'html', value: 'corrupted by fixture' };
  const mismatch = await runCli(['aiux', 'deploy', artifact, '--target', 'uipage', '--json', ...intent], home);
  assert.notEqual(mismatch.code, 0, 'readback mismatch must fail');
  const mismatchEnvelope = json(mismatch, 'readback mismatch');
  const pageSysId = state.rows.get('sys_ui_page')[0].sys_id;
  assert.match(mismatchEnvelope.error, /read.?back|verif/i);
  assert.match(mismatchEnvelope.error, /html/);
  assert.ok(mismatchEnvelope.error.includes(pageSysId), mismatchEnvelope.error);

  state.corrupt = null;
  state.rows.delete('sys_ui_page');
  state.writes.length = 0;
  state.failTable = 'sp_page';
  const partial = await runCli(['aiux', 'deploy', artifact, '--target', 'spwidget', '--json', ...intent], home);
  assert.notEqual(partial.code, 0, 'sp_page failure must fail the deploy');
  const partialEnvelope = json(partial, 'partial failure');
  const widget = state.rows.get('sp_widget')[0];
  assert.ok(widget, 'widget was written before sp_page failed');
  assert.match(partialEnvelope.error, /partial|already written|written/i);
  assert.ok(partialEnvelope.error.includes(widget.sys_id), partialEnvelope.error);
  assert.ok(partialEnvelope.error.includes('sp_widget'), partialEnvelope.error);
}

async function scenarioLongMetadataDescription(t) {
  const { state, baseUrl } = await startFixture(t);
  const home = fixtureHome(t, baseUrl);
  const description = 'AIUX production Vite instance-down SP widget';
  const artifact = writeArtifact(home, 'aiux_fixture', { description });

  const created = await runCli(['aiux', 'deploy', artifact, '--target', 'spwidget', '--json', ...intent], home);
  assert.equal(created.code, 0, created.stdout + created.stderr);
  const widgetWrite = state.writes.find((write) => write.table === 'sp_widget');
  assert.ok(widgetWrite.body.name.length <= 40, `widget name must fit the provider bound: ${widgetWrite.body.name}`);
  assert.equal(widgetWrite.body.name, description.slice(0, 40));
  assert.equal(widgetWrite.body.description, description, 'full metadata description must not be lost when the display name is bounded');
  const stored = state.rows.get('sp_widget')[0];
  assert.equal(stored.name, description.slice(0, 40));
  assert.equal(stored.description, description);

  const redeployed = await runCli(['aiux', 'deploy', artifact, '--target', 'spwidget', '--json', ...intent], home);
  assert.equal(redeployed.code, 0, redeployed.stdout + redeployed.stderr);
  assert.equal(json(redeployed, 'long metadata redeploy').data.action, 'updated');
  assert.equal(state.rows.get('sp_widget').length, 1);
}

test('aiux deploy: built artifact guards, upserts, spwidget graph, readback and partial failures', async (t) => {
  await scenarioDryRunAndGuard(t);
  await scenarioUiPageUpsert(t);
  await scenarioRefusals(t);
  await scenarioSpwidgetGraph(t);
  await scenarioReadbackAndPartialFailure(t);
  await scenarioLongMetadataDescription(t);
});
