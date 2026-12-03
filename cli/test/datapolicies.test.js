import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import { isMutationCommand } from '../src/mutations.js';
import '../src/command-families.js';

// datapolicies is a record profile over sys_data_policy2. These run the real CLI over
// a mocked SDK: the table on the wire, the rules show lists from sys_data_policy_rule,
// and the capture-context check that runs before the one write.
const root = fileURLToPath(new URL('..', import.meta.url));
const policy = 'c'.repeat(32);
let dir;
before(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'jsn-datapolicies-'));
  writeFileSync(path.join(dir, 'fixture.mjs'), `
import { mock } from 'node:test';
import { appendFileSync } from 'node:fs';
import * as config from ${JSON.stringify(new URL('../src/config.js', import.meta.url).href)};
import * as sdk from ${JSON.stringify(new URL('../src/sdk.js', import.meta.url).href)};
globalThis.fetch = () => { throw new Error('No network permitted'); };
const scope = 'a'.repeat(32), set = 'b'.repeat(32), elsewhere = 'e'.repeat(32), policy = ${JSON.stringify(policy)};
const appScope = process.env.FIXTURE_APP_SCOPE || 'global';
const log = (method, ...args) => appendFileSync(process.env.FIXTURE_LOG, JSON.stringify([method, ...args]) + '\\n');
mock.module(${JSON.stringify(new URL('../src/config.js', import.meta.url).href)}, { namedExports: { ...config, loadConfig: () => ({ profiles: { fixture: { instance_url: 'https://fixture.invalid', username: 'fixture', auth_method: 'basic', read_only: process.env.FIXTURE_READONLY === '1' } }, activeProfile: 'fixture', defaultProfile: 'fixture' }) } });
const rule = (id, field, mandatory, disabled) => ({ sys_id: id.repeat(32), field, table: 'incident', mandatory, disabled });
class SDKClient {
  constructor() { this.baseURL = 'https://fixture.invalid'; }
  async list(table, params) {
    log('list', table, params.toString());
    if (table === 'sys_db_object') return [{ sys_id: 'dp-table', name: 'sys_data_policy2', super_class: 'metadata' }];
    if (table === 'sys_data_policy2') return [{ sys_id: { value: policy, display_value: policy }, short_description: 'Incident caller required', model_table: 'incident', active: 'true', sys_scope: { value: process.env.FIXTURE_RECORD_ELSEWHERE ? elsewhere : scope, display_value: 'Global' } }];
    if (table === 'sys_data_policy_rule') return process.env.FIXTURE_DENY_RULES ? Promise.reject(Object.assign(new Error('denied'), { status: 403 })) : [rule('1', 'caller_id', 'true', 'ignore'), rule('2', 'short_description', 'ignore', 'true')];
    if (table === 'sys_user') return [{ sys_id: 'user', user_name: 'fixture' }];
    if (table === 'sys_user_preference') return [{ value: params.get('sysparm_query').includes('apps.current_app') ? scope : set, user: 'user' }];
    if (table === 'sys_scope') return [{ sys_id: process.env.FIXTURE_MISMATCH ? 'd'.repeat(32) : scope, scope: appScope }];
    if (table === 'sys_update_set') return [{ sys_id: set, name: 'Policies' }];
    throw new Error('Unexpected list: ' + table);
  }
  async get(table, id) {
    log('get', table);
    if (table === 'sys_db_object') return { name: 'sys_metadata' };
    if (table === 'sys_scope') return { scope: id === elsewhere ? 'global' : appScope };
    if (table === 'sys_update_set') return { sys_id: set, name: 'Policies', application: scope, state: 'in progress' };
    throw new Error('Unexpected get: ' + table);
  }
  async request(endpoint, options) {
    log('request', endpoint, options);
    if (options.method !== 'GET') throw new Error('Unexpected mutation');
    return { result: { current: endpoint.endsWith('/application') ? scope : { sysId: set } } };
  }
  async create(table, data) {
    log('create', table, data);
    return { sys_id: 'created', ...data };
  }
  async update(table, id, data) {
    log('update', table, id, data);
    return { sys_id: id, ...data };
  }
  async delete(table, id) {
    log('delete', table, id);
  }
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
const intent = ['--expect-scope', 'global', '--expect-update-set', 'Policies'];

for (const alias of ['datapolicies', 'datapolicy', 'dp']) {
  test(`${alias} list reads sys_data_policy2 with the policy columns`, () => {
    const result = run([alias, 'list', '--json']);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    const output = JSON.parse(result.stdout);
    assert.equal(output.data.table, 'sys_data_policy2');
    assert.deepEqual(output.data.columns, ['short_description', 'model_table', 'active', 'sys_scope']);
    assert.equal(output.data.records[0].short_description, 'Incident caller required');
    const reads = result.calls.filter(call => call[0] === 'list' && call[1] === 'sys_data_policy2');
    assert.equal(reads.length, 1);
    assert.equal(new URLSearchParams(reads[0][2]).get('sysparm_fields'), 'sys_id,short_description,model_table,active,sys_scope');
  });
}

test('show finds a policy by its short description and lists its rules, joined on its raw sys_id', () => {
  const result = run(['datapolicies', 'show', 'Incident caller required', '--json']);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const lookup = result.calls.find(call => call[0] === 'list' && call[1] === 'sys_data_policy2');
  assert.match(new URLSearchParams(lookup[2]).get('sysparm_query'), /short_description=Incident caller required/);
  const rules = JSON.parse(result.stdout).data._essential.rules;
  assert.deepEqual(rules.records.map(row => [row.field, row.mandatory, row.disabled]), [['caller_id', 'true', 'ignore'], ['short_description', 'ignore', 'true']]);
  const reads = result.calls.filter(call => call[0] === 'list' && call[1] === 'sys_data_policy_rule');
  assert.equal(reads.length, 1);
  const params = new URLSearchParams(reads[0][2]);
  assert.equal(params.get('sysparm_query'), `sys_data_policy=${policy}^ORDERBYfield`);
  assert.equal(params.get('sysparm_fields'), 'sys_id,field,table,mandatory,disabled');
  assert.equal(params.get('sysparm_limit'), '101');
});

test('show prints the rules for people, and denied rules as unavailable rather than empty', () => {
  const human = run(['datapolicies', 'show', 'Incident caller required', '--styled']);
  assert.equal(human.status, 0, human.stdout + human.stderr);
  assert.match(human.stdout, /Essential: rules \(2 loaded\)[\s\S]*field: caller_id/);
  const denied = JSON.parse(run(['datapolicies', 'show', 'Incident caller required', '--json'], { FIXTURE_DENY_RULES: '1' }).stdout).data._essential.rules;
  assert.equal(denied.status, 'unavailable');
  assert.equal(denied.error.code, 'forbidden');
  assert.deepEqual(denied.records, []);
});

test('show --no-essential does not read the rules', () => {
  const result = run(['datapolicies', 'show', 'Incident caller required', '--no-essential', '--json']);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.ok(!result.calls.some(call => call[0] === 'list' && call[1] === 'sys_data_policy_rule'));
});

test('create checks the intended scope and update set, then writes one policy', () => {
  const fields = { short_description: 'Incident caller required', model_table: 'incident', conditions: 'active=true^priority=1', inherit: 'true' };
  const result = run(['datapolicies', 'create', ...Object.entries(fields).flatMap(([field, value]) => ['-f', `${field}=${value}`]), ...intent, '--json']);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.deepEqual(result.calls.filter(call => call[0] === 'create'), [['create', 'sys_data_policy2', fields]]);
  const first = result.calls.findIndex(call => call[0] === 'create');
  assert.ok(result.calls.slice(0, first).some(call => call[0] === 'list' && call[1] === 'sys_user_preference' && call[2].includes('sys_update_set')), 'the update set preference is read before the write');
  assert.equal(JSON.parse(result.stdout).data.sys_id, 'created');
});

for (const [label, family, args, env, code] of [
  ['read-only', 'datapolicies', intent, { FIXTURE_READONLY: '1' }, 'read_only'],
  ['read-only, through the alias', 'dp', intent, { FIXTURE_READONLY: '1' }, 'read_only'],
  ['missing intent', 'datapolicies', [], {}, 'usage_error'],
  ['scope mismatch', 'datapolicies', intent, { FIXTURE_MISMATCH: '1' }, 'usage_error'],
]) {
  test(`create refused by ${label} writes nothing`, () => {
    const result = run([family, 'create', '-f', 'short_description=Incident caller required', ...args, '--json'], env);
    assert.notEqual(result.status, 0);
    assert.equal(JSON.parse(result.stdout).code, code);
    assert.ok(!result.calls.some(call => call[0] === 'create' || (call[0] === 'request' && call[2].method !== 'GET')));
  });
}

for (const [verb, args] of [['update', ['Incident caller required', '-f', 'active=false']], ['delete', ['Incident caller required', '--force']]]) {
  test(`${verb} refused by a read-only profile writes nothing`, () => {
    const result = run(['datapolicies', verb, ...args, ...intent, '--json'], { FIXTURE_READONLY: '1' });
    assert.notEqual(result.status, 0);
    assert.equal(JSON.parse(result.stdout).code, 'read_only');
    assert.ok(!result.calls.some(call => !['list', 'get'].includes(call[0]) && !(call[0] === 'request' && call[2].method === 'GET')));
  });
}

test('update in the current application scope writes the one record it read', () => {
  const result = run(['datapolicies', 'update', 'Incident caller required', '-f', 'active=false', '--expect-scope', 'x_demo', '--expect-update-set', 'Policies', '--json'], { FIXTURE_APP_SCOPE: 'x_demo' });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.deepEqual(result.calls.filter(call => call[0] === 'update'), [['update', 'sys_data_policy2', policy, { active: 'false' }]]);
});

for (const [verb, args] of [['update', ['-f', 'active=false']], ['delete', ['--force']]]) {
  test(`${verb} of a policy in another scope than the current application is refused and writes nothing`, () => {
    const result = run(['datapolicies', verb, 'Incident caller required', ...args, '--expect-scope', 'x_demo', '--expect-update-set', 'Policies', '--json'], { FIXTURE_APP_SCOPE: 'x_demo', FIXTURE_RECORD_ELSEWHERE: '1' });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /record is in scope 'global', but your current scope is 'x_demo'/);
    assert.ok(!result.calls.some(call => ['update', 'delete'].includes(call[0])));
  });
}

test('create, update and delete are writes for the read-only profile and the mutation guard; list and show are reads', () => {
  for (const verb of ['create', 'update', 'delete']) assert.equal(isMutationCommand({ _: ['datapolicies', verb] }), true, verb);
  for (const verb of ['list', 'show']) assert.equal(isMutationCommand({ _: ['datapolicies', verb] }), false, verb);
});
