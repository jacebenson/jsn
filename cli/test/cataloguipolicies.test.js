import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';

// cataloguipolicies is a record profile over catalog_ui_policy. These run the real CLI over a
// mocked SDK: the policy found by its short description, and the actions show lists.
const root = fileURLToPath(new URL('..', import.meta.url));
const policy = 'c'.repeat(32);
let dir;
before(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'jsn-cataloguipolicies-'));
  writeFileSync(path.join(dir, 'fixture.mjs'), `
import { mock } from 'node:test';
import { appendFileSync } from 'node:fs';
import * as config from ${JSON.stringify(new URL('../src/config.js', import.meta.url).href)};
import * as sdk from ${JSON.stringify(new URL('../src/sdk.js', import.meta.url).href)};
globalThis.fetch = () => { throw new Error('No network permitted'); };
const policy = ${JSON.stringify(policy)}, item = 'a'.repeat(32), set = 'b'.repeat(32);
const log = (method, ...args) => appendFileSync(process.env.FIXTURE_LOG, JSON.stringify([method, ...args]) + '\\n');
mock.module(${JSON.stringify(new URL('../src/config.js', import.meta.url).href)}, { namedExports: { ...config, loadConfig: () => ({ profiles: { fixture: { instance_url: 'https://fixture.invalid', username: 'fixture', auth_method: 'basic', read_only: true } }, activeProfile: 'fixture', defaultProfile: 'fixture' }) } });
const action = (id, variable, visible, mandatory) => ({ sys_id: id.repeat(32), variable, visible, mandatory, disabled: 'ignore', cleared: 'false', value_action: 'ignore' });
class SDKClient {
  constructor() { this.baseURL = 'https://fixture.invalid'; }
  async list(table, params) {
    log('list', table, params.toString());
    if (table === 'sys_db_object') return [{ sys_id: 'cup-table', name: 'catalog_ui_policy', super_class: 'sys_ui_policy' }];
    if (table === 'sc_cat_item') return params.get('sysparm_query') === 'name=Laptop' ? [{ sys_id: item, name: 'Laptop' }] : [];
    if (table === 'io_set_item') return [{ sys_id: 'd'.repeat(32), sc_cat_item: { value: item, display_value: 'Laptop' }, variable_set: { value: set, display_value: 'Delivery' }, 'variable_set.title': { value: 'Delivery', display_value: 'Delivery' } }];
    if (table === 'catalog_ui_policy' && params.get('sysparm_query').startsWith('catalog_item=' + item + '^ORvariable_setIN' + set + '^')) return [{ sys_id: { value: policy, display_value: policy }, short_description: 'Home address only for Home', catalog_item: { value: '', display_value: '' }, variable_set: { value: set, display_value: 'Delivery' }, active: 'true' }];
    if (table === 'catalog_ui_policy') return params.get('sysparm_query').includes('Asset tag for hardware') ? [{ sys_id: { value: policy, display_value: policy }, short_description: 'Asset tag for hardware', catalog_item: 'Laptop', active: 'true' }] : [];
    if (table === 'catalog_ui_policy_action') return process.env.FIXTURE_DENY ? Promise.reject(Object.assign(new Error('denied'), { status: 403 })) : [action('1', 'asset_tag', 'true', 'true'), action('2', 'notes', 'false', 'ignore')];
    throw new Error('Unexpected list: ' + table);
  }
  async listStrict(table, params) { return this.list(table, params); }
  async get(table) { log('get', table); return { name: 'sys_metadata' }; }
  async request(endpoint, options) { log('request', endpoint, options); throw new Error('Unexpected request'); }
}
mock.module(${JSON.stringify(new URL('../src/sdk.js', import.meta.url).href)}, { namedExports: { ...sdk, SDKClient } });
`);
});
after(() => rmSync(dir, { recursive: true, force: true }));

function run(args, env = {}) {
  const log = path.join(dir, 'calls.jsonl');
  writeFileSync(log, '');
  const result = spawnSync(process.execPath, ['--experimental-test-module-mocks', '--import', pathToFileURL(path.join(dir, 'fixture.mjs')).href, path.join(root, 'bin/jsn.js'), ...args], {
    cwd: dir, timeout: 10000, encoding: 'utf8',
    env: { ...process.env, XDG_CONFIG_HOME: dir, XDG_CACHE_HOME: dir, JSN_DATA_HOME: path.join(dir, 'data'), JSN_NO_HEADER: '1', JSN_NO_PROMPTS: '1', JSN_NO_VERSION_CHECK: '1', JSN_NO_SKILL_CHECK: '1', FIXTURE_LOG: log, ...env },
  });
  assert.ifError(result.error);
  return { ...result, calls: readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)) };
}

test('show finds a policy by its short description and lists its actions in order, joined on its raw sys_id', () => {
  const result = run(['cataloguipolicies', 'show', 'Asset tag for hardware', '--json']);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const lookup = result.calls.find(call => call[0] === 'list' && call[1] === 'catalog_ui_policy');
  assert.match(new URLSearchParams(lookup[2]).get('sysparm_query'), /^short_description=Asset tag for hardware/);
  const actions = JSON.parse(result.stdout).data._essential.actions;
  assert.deepEqual(actions.records.map(row => [row.variable, row.visible, row.mandatory]), [['asset_tag', 'true', 'true'], ['notes', 'false', 'ignore']]);
  const reads = result.calls.filter(call => call[0] === 'list' && call[1] === 'catalog_ui_policy_action');
  assert.equal(reads.length, 1);
  const params = new URLSearchParams(reads[0][2]);
  assert.equal(params.get('sysparm_query'), `ui_policy=${policy}^ORDERBYorder`);
  assert.equal(params.get('sysparm_fields'), 'sys_id,variable,catalog_variable,visible,mandatory,disabled,cleared,value_action');
});

test('show prints the actions for people, and denied actions as unavailable rather than empty', () => {
  const human = run(['cataloguipolicies', 'show', 'Asset tag for hardware', '--styled']);
  assert.equal(human.status, 0, human.stdout + human.stderr);
  assert.match(human.stdout, /Essential: actions \(2 loaded\)[\s\S]*variable: asset_tag/);
  const denied = JSON.parse(run(['cataloguipolicies', 'show', 'Asset tag for hardware', '--json'], { FIXTURE_DENY: '1' }).stdout).data._essential.actions;
  assert.equal(denied.status, 'unavailable');
  assert.deepEqual(denied.records, []);
});

test('list --item lists the policies on the item\'s variable sets with its own, each showing its set', () => {
  const result = run(['cataloguipolicies', 'list', '--item', 'Laptop', '--json']);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const { data } = JSON.parse(result.stdout);
  assert.deepEqual(data.records.map(row => [row.short_description, row.variable_set]), [['Home address only for Home', 'Delivery']]);
  assert.deepEqual(data.variable_sets, [{ sys_id: 'b'.repeat(32), title: 'Delivery' }]);
  assert.match(data.note, /^Policies on the variable set "Delivery" are listed too/);
});
