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
import { spWidgetsCmd } from '../src/commands/_simple.js';
import { isMutationCommand } from '../src/mutations.js';
import { errAPI } from '../src/errors.js';
import { makeApp } from './support/app-test-helpers.js';
import { captureCommands, findHandler, wrapHandler } from './support/command-test-helpers.js';

const handler = findHandler(captureCommands(spWidgetsCmd(wrapHandler)), 'create');
const id = c => c.repeat(32);
const W = id('a'), P1 = id('1'), P2 = id('2');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsn-spw-'));
test.after(() => fs.rmSync(dir, { recursive: true, force: true }));
const file = (name, text) => { const p = path.join(dir, name); fs.writeFileSync(p, text); return p; };
const PARTS = {
  template: ['<div>{{c.data.title}}</div>\n', 'template'],
  css: ['.x { color: red; }\n', 'css'],
  clientScript: ['api.controller = function() { var c = this; };\n', 'client_script'],
  serverScript: ['(function() { data.title = "Hi"; })();\n', 'script'],
  link: ['function link(scope, element) {}\n', 'link'],
  optionSchema: ['[{"name":"title","label":"Title","type":"string"}]', 'option_schema'],
};
const paths = Object.fromEntries(Object.entries(PARTS).map(([k, [text, field]]) => [k, file(field, text)]));
const PAYLOAD = { id: 'acme-hello', name: 'Acme hello', ...Object.fromEntries(Object.values(PARTS).map(([text, field]) => [field, text])) };
const FIELDS = 'sys_id,id,name,template,css,client_script,script,link,option_schema';

// tables maps a table to its listStrict answer: an array, a function of the query, or an Error.
function fixture({ tables = {}, createError = {} } = {}) {
  const calls = [];
  const rows = { sp_widget: [], m2m_sp_ng_pro_sp_widget: [] };
  const sdk = {
    listStrict: async (table, params) => {
      calls.push(['listStrict', table, Object.fromEntries(params)]);
      const t = tables[table] ?? rows[table] ?? [];
      if (t instanceof Error) throw t;
      return typeof t === 'function' ? t(params.get('sysparm_query'), rows) : t;
    },
    create: async (table, data) => {
      calls.push(['create', table, data]);
      if (createError[table]) throw createError[table];
      const row = { sys_id: table === 'sp_widget' ? W : id(String(rows[table].length + 5)), ...data };
      rows[table].push(row);
      return row;
    },
  };
  return { calls, rows, app: makeApp({ sdk }) };
}
const providers = q => [{ [`sys_id=${P1}`]: { sys_id: P1, name: 'acmeStore' }, 'name=acmeStore': { sys_id: P1, name: 'acmeStore' }, 'name=acmeFmt': { sys_id: P2, name: 'acmeFmt' } }[q]].filter(Boolean);
// The widget-id lookup sees no widget until the write, then the stored row.
const widgets = (q, rows) => q === 'id=acme-hello' ? [] : rows.sp_widget;
const argv = (extra = {}) => ({ id: 'acme-hello', name: 'Acme hello', ...paths, _: ['spwidgets', 'create'], ...extra });
const writes = calls => calls.filter(c => c[0] === 'create');

test('create is a mutation, --dry-run included, and the family stays read-only otherwise', () => {
  assert.equal(isMutationCommand({ _: ['spwidgets', 'create'] }), true);
  assert.equal(isMutationCommand({ _: ['spwidgets', 'create'], dryRun: true }), true);
  assert.equal(isMutationCommand({ _: ['spwidgets', 'list'] }), false);
  assert.equal(isMutationCommand({ _: ['spwidgets', 'update'] }), false);
});

test('creates the widget from files, links providers by raw sys_id, and reads both back', async () => {
  const { calls, app } = fixture({ tables: { sp_widget: widgets, sp_angular_provider: providers } });
  await handler({ app, ...argv({ provider: ['acmeStore', 'acmeFmt', P1] }) });
  assert.deepEqual(calls, [
    ['listStrict', 'sp_widget', { sysparm_query: 'id=acme-hello', sysparm_fields: 'sys_id,id,name', sysparm_limit: '1' }],
    ['listStrict', 'sp_angular_provider', { sysparm_query: 'name=acmeStore', sysparm_fields: 'sys_id,name', sysparm_limit: '2' }],
    ['listStrict', 'sp_angular_provider', { sysparm_query: 'name=acmeFmt', sysparm_fields: 'sys_id,name', sysparm_limit: '2' }],
    ['listStrict', 'sp_angular_provider', { sysparm_query: `sys_id=${P1}`, sysparm_fields: 'sys_id,name', sysparm_limit: '2' }],
    ['create', 'sp_widget', PAYLOAD],
    ['create', 'm2m_sp_ng_pro_sp_widget', { sp_widget: W, sp_angular_provider: P1 }],
    ['create', 'm2m_sp_ng_pro_sp_widget', { sp_widget: W, sp_angular_provider: P2 }],
    ['listStrict', 'sp_widget', { sysparm_query: `sys_id=${W}`, sysparm_fields: FIELDS, sysparm_limit: '2'}],
    ['listStrict', 'm2m_sp_ng_pro_sp_widget', { sysparm_query: `sp_widget=${W}`, sysparm_fields: 'sp_angular_provider', sysparm_limit: '3'}],
  ]);
  const { data, opts } = app.lastOk;
  assert.equal(data.dry_run, false);
  assert.deepEqual(data.widget, { sys_id: W, id: 'acme-hello', name: 'Acme hello', link: `https://dev.example.service-now.com/sp_widget.do?sys_id=${W}` });
  assert.deepEqual(data.fields, ['template', 'css', 'client_script', 'script', 'link', 'option_schema']);
  assert.deepEqual(data.providers, [{ sys_id: P1, name: 'acmeStore' }, { sys_id: P2, name: 'acmeFmt' }]);
  assert.equal(opts.summary, 'Created widget acme-hello with 6 parts and 2 Angular providers; read back');
  assert.equal(opts.breadcrumbs[0].cmd, 'jsn spwidgets show acme-hello --identifier-field id');
});

test('only the id and name are needed; parts left out keep the platform defaults', async () => {
  const { calls, app } = fixture({ tables: { sp_widget: widgets } });
  await handler({ app, id: 'acme-hello', name: 'Acme hello', _: ['spwidgets', 'create'] });
  assert.deepEqual(writes(calls), [['create', 'sp_widget', { id: 'acme-hello', name: 'Acme hello' }]]);
  assert.equal(calls.at(-1)[2].sysparm_fields, 'sys_id,id,name');
  assert.equal(app.lastOk.opts.summary, 'Created widget acme-hello with 0 parts and 0 Angular providers; read back');
});

test('--dry-run reads and validates everything and writes nothing', async () => {
  const { calls, app } = fixture({ tables: { sp_widget: widgets, sp_angular_provider: providers } });
  await handler({ app, ...argv({ provider: ['acmeStore'], dryRun: true }) });
  assert.deepEqual(writes(calls), []);
  assert.equal(calls.length, 2);
  const { data, opts } = app.lastOk;
  assert.equal(data.dry_run, true);
  assert.deepEqual(data.providers, [{ sys_id: P1, name: 'acmeStore' }]);
  assert.equal(opts.summary, 'Dry run: would create widget acme-hello with 6 parts and 1 Angular provider; nothing written');
});

test('rejected input writes nothing', async () => {
  const bad = file('bad.json', '[{"name": ');
  const obj = file('obj.json', '{"name":"title"}');
  const cases = [
    [{ id: '' }, /--id/],
    [{ id: 'a^ORid=b' }, /--id/],
    [{ id: 'x'.repeat(41) }, /--id/],
    [{ name: ' ' }, /--name/],
    [{ name: 'n'.repeat(41) }, /--name/],
    [{ template: path.join(dir, 'missing.html') }, /--template/],
    [{ css: dir }, /--css/],
    [{ optionSchema: bad }, /--option-schema.*JSON/],
    [{ optionSchema: obj }, /--option-schema.*array/],
    [{ provider: ['nope'] }, /No Angular provider "nope"/],
    [{ provider: ['a^ORname=b'] }, /--provider/],
    [{ provider: ['dup'] }, /2 Angular providers/],
  ];
  for (const [extra, message] of cases) {
    const dup = q => q === 'name=dup' ? [{ sys_id: P1, name: 'dup' }, { sys_id: P2, name: 'dup' }] : providers(q);
    const { calls, app } = fixture({ tables: { sp_widget: widgets, sp_angular_provider: dup } });
    await assert.rejects(handler({ app, ...argv(extra) }), err => err.code === 'usage_error' && message.test(err.message) && /Nothing was written/.test(err.message), JSON.stringify(extra));
    assert.deepEqual(writes(calls), [], JSON.stringify(extra));
  }
});

test('an id already in use is refused before any write', async () => {
  const { calls, app } = fixture({ tables: { sp_widget: [{ sys_id: id('9'), id: 'acme-hello', name: 'Old' }] } });
  await assert.rejects(handler({ app, ...argv() }), err => err.code === 'usage_error' && /already uses --id acme-hello/.test(err.message) && /jsn spwidgets show acme-hello --identifier-field id/.test(err.hint));
  assert.deepEqual(writes(calls), []);
});

test('denied and malformed reads before the write never write or report success', async () => {
  for (const tables of [
    { sp_widget: errAPI(403, 'denied') },
    { sp_widget: widgets, sp_angular_provider: errAPI(403, 'denied') },
    { sp_widget: widgets, sp_angular_provider: () => [{ sys_id: 'short', name: 'acmeStore' }] },
    { sp_widget: widgets, sp_angular_provider: () => [{ sys_id: P2, name: 'other' }] },
  ]) {
    const { calls, app } = fixture({ tables });
    await assert.rejects(handler({ app, ...argv({ provider: [P1] }) }));
    assert.deepEqual(writes(calls), []);
    assert.equal(app.lastOk, undefined);
  }
});

test('a read-back that differs, or a link that fails, names the widget and is never a success', async () => {
  const changed = fixture({ tables: { sp_widget: (q, rows) => q === 'id=acme-hello' ? [] : [{ ...rows.sp_widget[0], css: '' }] } });
  await assert.rejects(handler({ app: changed.app, ...argv() }), err => /acme-hello \(a{32}\)/.test(err.message) && /css/.test(err.message));
  assert.equal(changed.app.lastOk, undefined);

  const gone = fixture({ tables: { sp_widget: () => [] } });
  await assert.rejects(handler({ app: gone.app, ...argv() }), err => /did not read back/.test(err.message));

  const link = fixture({ tables: { sp_widget: widgets, sp_angular_provider: providers }, createError: { m2m_sp_ng_pro_sp_widget: errAPI(403, 'denied') } });
  await assert.rejects(handler({ app: link.app, ...argv({ provider: ['acmeStore'] }) }), err => /acme-hello \(a{32}\)/.test(err.message) && /acmeStore/.test(err.message));
  assert.equal(link.app.lastOk, undefined);

  const unlinked = fixture({ tables: { sp_widget: widgets, sp_angular_provider: providers, m2m_sp_ng_pro_sp_widget: [] } });
  await assert.rejects(handler({ app: unlinked.app, ...argv({ provider: ['acmeStore'] }) }), err => /not linked/.test(err.message) && /acmeStore/.test(err.message));
});

test('real CLI: a read-only profile refuses create, --dry-run too, before any request; help and the family list name it', async () => {
  const calls = [];
  const server = createServer((req, res) => { calls.push(new URL(req.url, 'http://fixture.invalid').pathname); res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify({ result: [] })); });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'jsn-spwidgets-create-')));
  fs.mkdirSync(path.join(home, 'servicenow'));
  fs.writeFileSync(path.join(home, 'servicenow/config.json'), JSON.stringify({ default_profile: 'fixture', profiles: { fixture: { instance_url: `http://127.0.0.1:${server.address().port}`, auth_method: 'basic', read_only: true } } }));
  const env = loopbackFixtureEnv({ HOME: home, XDG_CONFIG_HOME: home, XDG_CACHE_HOME: home, JSN_DATA_HOME: path.join(home, 'data'), SN_USERNAME: 'fixture', SN_PASSWORD: 'fixture-secret', JSN_NO_VERSION_CHECK: '1', JSN_NO_SKILL_CHECK: '1', JSN_NO_HEADER: '1', JSN_NO_PROMPTS: '1' });
  const cli = fileURLToPath(new URL('../bin/jsn.js', import.meta.url));
  const run = args => promisify(execFile)(process.execPath, [...loopbackCredentialArgs, cli, 'spwidgets', ...args], { env, cwd: home, timeout: 20000 });
  try {
    for (const args of [['create', '--id', 'acme-hello', '--name', 'Acme hello', '--json'], ['create', '--id', 'acme-hello', '--name', 'Acme hello', '--dry-run', '--json']]) {
      const error = await run(args).then(() => null, e => e);
      assert.ok(error, JSON.stringify(args));
      assert.equal(JSON.parse(error.stdout).code, 'read_only', JSON.stringify(args));
    }
    assert.deepEqual(calls.filter(p => p.startsWith('/api/now/table/')), [], 'refused before any table request');
    assert.match((await run(['create', '--help'])).stdout, /--client-script +File holding the client controller[\s\S]*--provider[\s\S]*--dry-run/);
    assert.match((await run([])).stdout, /create +Create a widget from files/);
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(home, { recursive: true, force: true });
  }
});
