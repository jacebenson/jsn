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
import { isMutationCommand } from '../src/mutations.js';
import { operationOf } from '../src/capabilities.js';
import { needsMutationContext } from '../src/mutation-context.js';
import '../src/command-families.js';
import '../src/commands/playbooks.js';
import { loopbackCredentialArgs, loopbackFixtureEnv } from './support/loopback-credential-fixture.mjs';

// Playbook, reusable trigger and subflow authoring write customization, so they
// take the read-only refusal and the capture-context guard that `flows create` takes.
const trigger = 'a'.repeat(32), set = 'b'.repeat(32), user = 'd'.repeat(32);
const WRITES = [
  ['playbooks', 'create', '--label', 'PB'],
  ['flows', 'triggers', 'create', '--name', 'T1'],
  ['flows', 'triggers', 'publish', trigger, '--table', 'incident'],
  ['flows', 'subflows', 'create', '--data', '{"name":"SF","scope":"global"}'],
];
const CONTROL = ['flows', 'create', '--data', '{"name":"F","scope":"global","trigger":{"type":"record_create","table":"incident"},"actions":[]}'];

const SCOPES = [{ sys_id: 'global', scope: 'global', name: 'Global' }, { sys_id: 'f'.repeat(32), scope: 'x_app', name: 'App' }, { sys_id: 'e'.repeat(32), scope: 'x_other', name: 'Other' }];
const [, xApp, xOther] = SCOPES;

// Answers the reads these commands and the capture-context guard make: the selected
// application is `current`, its update set Feature, and the reusable trigger lives in Global.
function answer(method, url, current) {
  const p = url.pathname, q = url.searchParams.get('sysparm_query') || '';
  if (p === '/api/now/table/sys_user') return [{ sys_id: user, user_name: 'fixture' }];
  if (p === '/api/now/table/sys_user_preference') return [{ value: q.includes('apps.current_app') ? current.sys_id : set, user }];
  if (p.startsWith('/api/now/table/sys_scope/')) return SCOPES.find(scope => p.endsWith(`/${scope.sys_id}`));
  if (p === '/api/now/table/sys_scope') return SCOPES.filter(scope => q === `sys_id=${scope.sys_id}` || q.startsWith(`scope=${scope.scope}^`));
  if (p.startsWith('/api/now/table/sys_update_set')) { const row = { sys_id: set, name: 'Feature', application: current.sys_id, state: 'in progress' }; return p.endsWith(set) ? row : [row]; }
  if (p === '/api/now/ui/concoursepicker/application') return { current: current.sys_id };
  if (p === '/api/now/ui/concoursepicker/updateset') return { current: { sysId: set } };
  if (p === '/api/now/table/sys_hub_trigger_template') return [{ sys_id: trigger, name: 'On incident', state: 'draft' }];
  if (p === `/api/now/table/sys_hub_trigger_template/${trigger}`) return { sys_id: trigger, name: 'On incident', sys_scope: 'global' };
  if (p === '/api/now/table/sys_pd_process_definition') return [{ sys_id: 'c'.repeat(32), label: 'PB', name: 'pb' }];
  if (method === 'GET' && p === `/api/now/hub/trigger/${trigger}`) return { data: { id: trigger, name: 'On incident', state: 'draft', type: 'record_create' } };
  return undefined;
}

async function fixture(readOnly, current = SCOPES[0]) {
  const calls = [];
  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://fixture.invalid');
    calls.push({ method: req.method, pathname: url.pathname });
    res.setHeader('Content-Type', 'application/json');
    if (url.pathname === '/angular.do') { res.setHeader('Set-Cookie', 'JSESSIONID=fixture; Path=/'); res.setHeader('X-UserToken-Response', 'fixture-token'); return res.end('{}'); }
    const result = answer(req.method, url, current);
    if (result === undefined) { res.statusCode = 404; return res.end(JSON.stringify({ error: { message: `No fixture for ${req.method} ${url.pathname}` } })); }
    res.end(JSON.stringify({ result }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsn-flow-authoring-guards-'));
  fs.mkdirSync(path.join(dir, 'servicenow'));
  fs.writeFileSync(path.join(dir, 'servicenow/config.json'), JSON.stringify({ default_profile: 'fixture', profiles: { fixture: { instance_url: `http://127.0.0.1:${server.address().port}`, auth_method: 'basic', read_only: readOnly } } }));
  const env = loopbackFixtureEnv({ HOME: dir, XDG_CONFIG_HOME: dir, XDG_CACHE_HOME: dir, JSN_DATA_HOME: path.join(dir, 'data'), SN_USERNAME: 'fixture', SN_PASSWORD: 'fixture-secret', JSN_NO_VERSION_CHECK: '1', JSN_NO_SKILL_CHECK: '1', JSN_NO_HEADER: '1', JSN_NO_PROMPTS: '1' });
  const cli = fileURLToPath(new URL('../bin/jsn.js', import.meta.url));
  const execute = promisify(execFile);
  const run = args => execute(process.execPath, [...loopbackCredentialArgs, cli, ...args, '--json'], { env, cwd: dir, timeout: 20000 })
    .then(r => ({ code: 0, ...r }), error => error);
  const close = async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  };
  return { calls, run, close };
}

// Every request but a read and the session sign-in POST.
const writes = calls => calls.filter(call => call.method !== 'GET' && call.pathname !== '/angular.do');

test('the registry classes each authoring write as a mutation and its reads as reads', () => {
  for (const [args, operation] of [[WRITES[0], 'create'], [WRITES[1], 'create'], [WRITES[2], 'update'], [WRITES[3], 'create']]) {
    const _ = args.filter(arg => !arg.startsWith('-') && !arg.startsWith('{') && arg !== trigger && !['PB', 'T1', 'incident'].includes(arg));
    assert.equal(isMutationCommand({ _ }), true, _.join(' '));
    assert.equal(operationOf({ _ }), operation, _.join(' '));
  }
  for (const _ of [['flows', 'triggers', 'list'], ['flows', 'triggers', 'show', trigger], ['flows', 'triggers'], ['flows', 'subflows'], ['playbooks', 'list'], ['playbooks', 'show', 'PB'], ['playbooks', 'activities']]) {
    assert.equal(isMutationCommand({ _ }), false, _.join(' '));
  }
  // flows settings levels capture nothing, but who a flow runs as is the flow record, so --run-as is held like flows update.
  const settings = ['flows', 'settings', 'F'];
  assert.deepEqual([needsMutationContext({ _: settings, reporting: 'BASIC' }), needsMutationContext({ _: settings, 'run-as': 'system' }), needsMutationContext({ _: ['flows', 'update', 'F'] })], [false, true, true]);
});

test('a read-only profile refuses each authoring write before any request, and still runs the reads', async () => {
  const { calls, run, close } = await fixture(true);
  try {
    for (const args of WRITES) {
      const refused = await run(args);
      assert.equal(refused.code, 1, args.join(' '));
      assert.equal(JSON.parse(refused.stdout).code, 'read_only', args.join(' '));
    }
    assert.deepEqual(calls, []);
    for (const args of [['flows', 'triggers', 'list'], ['flows', 'triggers', 'show', trigger], ['playbooks', 'list']]) {
      const read = await run(args);
      assert.equal(read.code, 0, `${args.join(' ')}: ${read.stdout}${read.stderr}`);
    }
    assert.ok(calls.length > 0);
    assert.deepEqual(writes(calls), []);
  } finally { await close(); }
});

test('a writable profile holds each authoring write at the capture-context guard, as it holds flows create', async () => {
  const { calls, run, close } = await fixture(false);
  try {
    const held = await run(CONTROL);
    assert.equal(held.code, 2, held.stdout + held.stderr);
    const expected = JSON.parse(held.stdout);
    assert.match(expected.error, /require intended scope and update set/);
    for (const args of WRITES) {
      const refused = await run(args);
      assert.equal(refused.code, 2, args.join(' '));
      const output = JSON.parse(refused.stdout);
      assert.deepEqual({ code: output.code, error: output.error }, { code: expected.code, error: expected.error }, args.join(' '));
    }
    assert.deepEqual(writes(calls), []);
  } finally { await close(); }
});

test('with the intended scope and update set proven, each authoring write gets past the guard to its first write', async () => {
  const { calls, run, close } = await fixture(false);
  const firstWrite = {
    playbooks: '/api/now/graphql',
    'flows triggers create': '/api/now/hub/trigger',
    'flows triggers publish': `/api/now/hub/trigger/publish/${trigger}`,
    'flows subflows create': '/api/now/processflow/flow',
  };
  try {
    for (const args of WRITES) {
      const before = calls.length;
      await run([...args, '--expect-scope', 'global', '--expect-update-set', 'Feature']);
      const sent = calls.slice(before);
      const key = args[0] === 'playbooks' ? 'playbooks' : args.slice(0, 3).join(' ');
      assert.ok(sent.some(call => call.pathname === '/api/now/ui/concoursepicker/updateset'), `${key} did not verify the capture context`);
      assert.equal(writes(sent)[0]?.pathname, firstWrite[key], key);
    }
  } finally { await close(); }
});

test('a playbook or trigger aimed at another scope than the proven one is refused before it writes', async () => {
  const { calls, run, close } = await fixture(false);
  try {
    for (const args of [WRITES[0], WRITES[1]]) {
      const refused = await run([...args, '--scope', 'x_other', '--expect-scope', 'global', '--expect-update-set', 'Feature']);
      assert.equal(refused.code, 2, args.join(' '));
      assert.match(JSON.parse(refused.stdout).error, /transaction scope differs from verified intended scope/, args.join(' '));
    }
    // A manifest names its own scope; it is held to the proven one the same way.
    for (const args of [['playbooks', 'create', '--data', JSON.stringify({ label: 'PB', scope: xOther.sys_id })], ['flows', 'triggers', 'create', '--data', JSON.stringify({ name: 'T1', scope: xOther.sys_id })]]) {
      const refused = await run([...args, '--expect-scope', 'global', '--expect-update-set', 'Feature']);
      assert.equal(refused.code, 2, args.join(' '));
      assert.match(JSON.parse(refused.stdout).error, /manifest scope is unknown or differs from verified intended scope/, args.join(' '));
    }
    assert.deepEqual(writes(calls), []);
  } finally { await close(); }
});

test('in a scoped application, a manifest in that scope gets through, while Global defaults and a Global trigger are refused', async () => {
  const { calls, run, close } = await fixture(false, xApp);
  const expect = ['--expect-scope', 'x_app', '--expect-update-set', 'Feature'];
  try {
    for (const [args, first] of [[['playbooks', 'create', '--data', JSON.stringify({ label: 'PB', scope: xApp.sys_id })], '/api/now/graphql'], [['flows', 'triggers', 'create', '--data', JSON.stringify({ name: 'T1', scope: xApp.sys_id })], '/api/now/hub/trigger']]) {
      const before = calls.length;
      await run([...args, ...expect]);
      assert.equal(writes(calls.slice(before))[0]?.pathname, first, args.join(' '));
    }
    const before = calls.length;
    for (const args of [['playbooks', 'create', '--label', 'PB'], ['flows', 'triggers', 'create', '--name', 'T1'], ['flows', 'triggers', 'publish', trigger, '--table', 'incident']]) {
      const refused = await run([...args, ...expect]);
      assert.equal(refused.code, 2, args.join(' '));
      assert.match(JSON.parse(refused.stdout).error, /scope is unknown or differs from verified intended scope/, args.join(' '));
    }
    assert.deepEqual(writes(calls.slice(before)), []);
  } finally { await close(); }
});
