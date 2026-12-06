import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, mkdirSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { once } from 'node:events';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import os from 'node:os';
import path from 'node:path';
import { buildCLI } from '../src/cli.js';
import { recordProfiles } from '../src/record-profiles.js';
import { scrapiCmd } from '../src/commands/scrapi.js';

// The columns each table has on a real instance, recorded from its dictionary. ServiceNow drops a
// column a table lacks: a default list warns and shows it empty, child rows lose the field, and a
// lookup on it matches every row ("Multiple ... found matching exact name").
const recorded = JSON.parse(readFileSync(new URL('./fixtures/table-columns.json', import.meta.url), 'utf8'));
const columnsOf = table => {
  assert.ok(recorded[table], `record the columns of ${table} in test/fixtures/table-columns.json`);
  return new Set(recorded[table].split(' '));
};

test('every table family lists, looks up and loads children by columns its table has', t => {
  const home = mkdtempSync(path.join(os.tmpdir(), 'jsn-table-columns-'));
  const prior = { XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME, XDG_CACHE_HOME: process.env.XDG_CACHE_HOME, JSN_DATA_HOME: process.env.JSN_DATA_HOME };
  t.after(() => {
    for (const [key, value] of Object.entries(prior)) if (value === undefined) delete process.env[key]; else process.env[key] = value;
    rmSync(home, { recursive: true, force: true });
  });
  Object.assign(process.env, { XDG_CONFIG_HOME: home, XDG_CACHE_HOME: home, JSN_DATA_HOME: home });
  const missing = [];
  const check = (where, table, fields) => {
    const have = columnsOf(table);
    for (const field of fields) if (!have.has(field)) missing.push(`${where}: ${table}.${field}`);
  };
  const families = buildCLI().commandRegistry().commands.filter(command => command.discovery);
  assert.ok(families.length > 40);
  for (const command of families) check(`${command.name} list`, command.discovery.table, command.discovery.defaultColumns);
  for (const profile of recordProfiles()) {
    check(`${profile.name} show`, profile.table, [profile.identifierField]);
    for (const child of profile.relationships.essential) {
      check(`${profile.name} ${child.name}`, child.table, [child.foreignKey, child.orderBy, ...(child.columns || [])].filter(Boolean));
    }
  }
  assert.deepEqual(missing, []);
});

test('scrapi list asks for columns sys_ws_operation has', async () => {
  const commands = [], calls = [];
  scrapiCmd(fn => fn).builder({ command(c) { commands.push(c); return this; } });
  const list = commands.find(c => c.command === 'list').handler;
  let data;
  await list({ limit: 5 }, {
    requireInstance() {}, getEffectiveInstance: () => 'https://fixture.invalid', ok(value) { data = value; },
    sdk: { list: async (table, params) => { calls.push([table, params.get('sysparm_fields')]); return []; } },
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], 'sys_ws_operation');
  const have = columnsOf('sys_ws_operation');
  assert.deepEqual(calls[0][1].split(',').filter(field => !have.has(field)), []);
  assert.deepEqual(data.columns, ['name', 'web_service_definition', 'http_method', 'operation_uri', 'sys_scope']);
});

test('show looks a record up by a field its table has: triggers by event_name, sppages by id, uxlists by title', async t => {
  const home = mkdtempSync(path.join(os.tmpdir(), 'jsn-lookup-field-'));
  const requests = [];
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://fixture.invalid'); requests.push(url);
    res.setHeader('Content-Type', 'application/json');
    if (url.pathname === '/angular.do') { res.end('{}'); return; }
    res.end(JSON.stringify({ result: [{ sys_id: 'a'.repeat(32) }] }));
  });
  t.after(async () => { if (server.listening) await new Promise(resolve => server.close(resolve)); rmSync(home, { recursive: true, force: true }); });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  mkdirSync(path.join(home, 'servicenow'));
  writeFileSync(path.join(home, 'servicenow', 'config.json'), JSON.stringify({ profiles: { selected: { instance_url: `http://127.0.0.1:${server.address().port}`, auth_method: 'basic' } } }));
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(SN_|SERVICENOW_)/i.test(key)));
  Object.assign(env, { XDG_CONFIG_HOME: home, XDG_CACHE_HOME: home, JSN_DATA_HOME: home, PATH: '', SN_USERNAME: 'fixture', SN_PASSWORD: 'fixture-secret', JSN_NO_VERSION_CHECK: '1', JSN_NO_SKILL_CHECK: '1', JSN_NO_PROMPTS: '1', JSN_NO_HEADER: '1' });
  const cli = fileURLToPath(new URL('../bin/jsn.js', import.meta.url));
  for (const [family, table, query] of [['triggers', 'sysevent_register', 'event_name=incident.inserted'], ['sppages', 'sp_page', 'id=index'], ['uxlists', 'sys_ux_list', 'title=CI Identifier']]) {
    requests.length = 0;
    const result = await promisify(execFile)(process.execPath, [cli, '--profile', 'selected', family, 'show', query.split('=')[1], '--json'], { cwd: home, env, timeout: 15000 });
    assert.equal(JSON.parse(result.stdout).ok, true, family);
    const lookup = requests.find(url => url.pathname === `/api/now/table/${table}` && url.searchParams.has('sysparm_query'));
    assert.equal(lookup?.searchParams.get('sysparm_query'), query, family);
  }
});
