import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { catalogCmd } from '../src/commands/catalog.js';
import { findHandler } from './support/command-test-helpers.js';

const ROWS = [
  { sys_id: 'a'.repeat(32), name: 'Laptop', short_description: 'A laptop', category: { value: 'c'.repeat(32), display_value: 'Hardware' }, active: 'true', sys_scope: { value: 'global', display_value: 'Global' } },
  { sys_id: 'b'.repeat(32), name: 'Monitor', short_description: 'A monitor', category: { value: 'c'.repeat(32), display_value: 'Hardware' }, active: 'true', sys_scope: { value: 'global', display_value: 'Global' } },
];

// The sdk answers with only the fields asked for, as the Table API does; an unknown field is left out.
function fixture(rows = ROWS) {
  const calls = [], output = [];
  const pick = (row, fields) => fields ? Object.fromEntries(fields.split(',').filter(f => f in row).map(f => [f, row[f]])) : row;
  const app = {
    config: {}, output: { getFormat: () => 'json' }, requireInstance() {}, getEffectiveInstance: () => 'https://fixture.example.test',
    sdk: { list: async (table, params) => { calls.push({ table, params: Object.fromEntries(params) }); return rows.map(r => pick(r, params.get('sysparm_fields'))); } },
    ok: (data, options) => output.push({ data, options }),
  };
  const run = argv => findHandler(catalogCmd(fn => fn), 'list')({ limit: 50, ...argv }, app);
  return { calls, output, run };
}

test('catalogitems list --columns sends the columns as sysparm_fields with sys_id first', async () => {
  const f = fixture();
  await f.run({ query: 'nameLIKElap', columns: 'sys_id,name,sys_scope' });
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].table, 'sc_cat_item');
  assert.equal(f.calls[0].params.sysparm_fields, 'sys_id,name,sys_scope');
  assert.equal(f.calls[0].params.sysparm_query, 'nameLIKElap^ORDERBYname');
  const { data } = f.output[0];
  assert.deepEqual(data.columns, ['sys_id', 'name', 'sys_scope']);
  assert.deepEqual(data.records[0], { sys_id: 'a'.repeat(32), name: 'Laptop', sys_scope: 'Global' });
  assert.equal('missing_columns' in data, false);
  assert.equal('warnings' in data, false);
});

test('catalogitems list --columns reports a column ServiceNow did not return, as other lists do', async () => {
  const f = fixture();
  await f.run({ columns: 'name,no_such_field' });
  const { data } = f.output[0];
  assert.deepEqual(data.missing_columns, ['no_such_field']);
  assert.deepEqual(data.records[0], { sys_id: 'a'.repeat(32), name: 'Laptop' });
  assert.equal(data.warnings.length, 1);
  assert.match(data.warnings[0], /^Column\(s\) not returned by ServiceNow \(non-existent or restricted on sc_cat_item\): no_such_field\. Run `jsn columns list --table sc_cat_item`/);
});

test('catalogitems list --columns "*" asks for every field and keeps the rows whole', async () => {
  const f = fixture();
  await f.run({ columns: '*' });
  assert.equal('sysparm_fields' in f.calls[0].params, false);
  assert.deepEqual(f.output[0].data.records[0], ROWS[0]);
});

test('catalogitems list --columns keeps the cut warning beside a missing-column warning', async () => {
  const f = fixture();
  await f.run({ columns: 'name,nope', limit: 1 });
  const { data } = f.output[0];
  assert.equal(data.records.length, 1);
  assert.equal(data.pagination.hasMore, true);
  assert.equal(data.warnings.length, 2);
  assert.match(data.warnings[0], /nope/);
  assert.match(data.warnings[1], /^Only the first 1 records/);
});

test('catalogitems list without --columns sends and returns what it did before', async () => {
  const f = fixture();
  await f.run({ category: 'Hardware' });
  assert.deepEqual(f.calls[0].params, { sysparm_query: 'category.titleLIKEHardware^ORDERBYname', sysparm_limit: '51', sysparm_display_value: 'all', sysparm_fields: 'name,short_description,category,active' });
  const { data, options } = f.output[0];
  assert.deepEqual(data.columns, ['name', 'short_description', 'category', 'active']);
  assert.deepEqual(data.records[0], { name: 'Laptop', short_description: 'A laptop', category: 'Hardware', active: 'true' });
  assert.equal(options.summary, '2 catalog item(s)');
});

test('the CLI accepts catalogitems list --columns and its --fields alias', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'jsn-catalogitems-columns-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const preload = path.join(directory, 'fixture.mjs'), requests = path.join(directory, 'requests.jsonl');
  fs.writeFileSync(preload, `
    import fs from 'node:fs';
    import { AuthManager } from ${JSON.stringify(new URL('../src/auth.js', import.meta.url).href)};
    AuthManager.prototype.createProfileProvider = () => ({ getCredentials: async () => ({ auth_method: 'gck', access_token: 'fixture' }) });
    globalThis.fetch = async req => {
      const url = new URL(req.url);
      if (url.origin !== 'https://fixture.example.test' || req.method !== 'GET') throw new Error('Unexpected request: ' + req.url);
      fs.appendFileSync(${JSON.stringify(requests)}, req.url + '\\n');
      return Response.json({ result: [{ sys_id: '${'a'.repeat(32)}', name: 'Laptop', sys_scope: { value: 'global', display_value: 'Global' } }] });
    };
  `);
  const env = { ...process.env, HOME: directory, XDG_CONFIG_HOME: directory, XDG_CACHE_HOME: directory,
    SERVICENOW_INSTANCE_URL: '', SERVICENOW_FORMAT: '', JSN_NO_HEADER: '1', JSN_NO_PROMPTS: '1', JSN_NO_VERSION_CHECK: '1', JSN_NO_SKILL_CHECK: '1' };
  for (const flag of ['--columns', '--fields']) {
    const result = spawnSync(process.execPath, ['--import', pathToFileURL(preload).href, fileURLToPath(new URL('../bin/jsn.js', import.meta.url)),
      'catalogitems', 'list', '--query', 'nameLIKElap', flag, 'sys_id,name,sys_scope', '--json', '--instance', 'https://fixture.example.test'],
    { env, cwd: directory, encoding: 'utf8', timeout: 15000 });
    assert.equal(result.status, 0, result.stderr + result.stdout);
    assert.deepEqual(JSON.parse(result.stdout).data.records, [{ sys_id: 'a'.repeat(32), name: 'Laptop', sys_scope: 'Global' }]);
  }
  const sent = fs.readFileSync(requests, 'utf8').trim().split('\n').map(u => new URL(u)).filter(u => u.pathname === '/api/now/table/sc_cat_item');
  assert.deepEqual(sent.map(u => u.searchParams.get('sysparm_fields')), ['sys_id,name,sys_scope', 'sys_id,name,sys_scope']);
});
