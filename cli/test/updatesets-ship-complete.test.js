// Shipping an update set: export says when the set is not complete, and
// completing a named set judges the task's intent against that set.
import { it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';
import { once } from 'node:events';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { credKey } from '../src/auth/credential-store.js';
import { guardMutationContext } from '../src/mutation-context.js';
import { updateSetsCmd } from '../src/commands/updatesets.js';

const execute = promisify(execFile);
const cli = fileURLToPath(new URL('../bin/jsn.js', import.meta.url));
const FEATURE = 'f'.repeat(32), LANE = 'e'.repeat(32), USER = 'd'.repeat(32), APP = 'a'.repeat(32);

/** An instance where "snbench lane" is the current set and "Feature" (Global) is the set the task completes. */
function instance({ description = '', featureApp = 'global', duplicate = false, isDefault = 'false' } = {}) {
  const calls = [];
  const sets = {
    [FEATURE]: { sys_id: FEATURE, name: 'Feature', state: 'in progress', application: featureApp, description, is_default: isDefault },
    [LANE]: { sys_id: LANE, name: 'snbench lane', state: 'in progress', application: 'global', description: '', is_default: 'false' },
  };
  const wrap = row => Object.fromEntries(Object.entries(row).map(([key, value]) => [key, { value, display_value: value }]));
  function list(table, params) {
    const query = params.get('sysparm_query') || '';
    calls.push({ method: 'GET', table, query });
    if (table === 'sys_user') return [{ sys_id: USER, user_name: 'fixture-user', name: 'Fixture' }];
    if (table === 'sys_user_preference') return [{ value: query.includes('apps.current_app') ? 'global' : LANE, user: USER }];
    if (table === 'sys_scope') {
      if (query === 'sys_id=global') return [{ sys_id: 'global', scope: 'global', name: 'Global' }];
      if (query.startsWith('scope=x_other')) return [{ sys_id: APP, scope: 'x_other', name: 'Other' }];
      return [];
    }
    if (table === 'sys_update_set') {
      const byId = /^sys_id=([a-f0-9]{32})$/.exec(query)?.[1];
      if (byId) return sets[byId] ? [wrap(sets[byId])] : [];
      const name = /^name=(.*)$/.exec(query)?.[1];
      const rows = Object.values(sets).filter(row => row.name === name).map(wrap);
      return duplicate && rows.length ? [...rows, { ...rows[0], sys_id: { value: 'c'.repeat(32) } }] : rows;
    }
    return [];
  }
  const sdk = {
    baseURL: 'https://fixture.invalid',
    async list(table, params) { return list(table, params); },
    async listStrict(table, params) { return list(table, params); },
    async get(table, id) { calls.push({ method: 'GET', table, id }); return table === 'sys_update_set' ? sets[id] || null : table === 'sys_scope' && id === 'global' ? { sys_id: 'global', scope: 'global' } : null; },
    async request(endpoint, options = {}) {
      calls.push({ method: options.method || 'GET', picker: endpoint.split('/').at(-1) });
      return { result: { current: endpoint.endsWith('/application') ? 'global' : { sysId: LANE, name: 'snbench lane [Global]' } } };
    },
    async update(table, id, data) { calls.push({ method: 'PUT', table, id, data }); Object.assign(sets[id], data); return { sys_id: id, ...data }; },
  };
  let output;
  const app = { config: {}, session: { profileName: 'p' }, sdk, requireInstance() {}, ok(data, options) { output = { data, ...options }; } };
  const commands = [];
  const builder = { epilogue() { return builder; }, command(value) { commands.push(value); return builder; } };
  updateSetsCmd(fn => fn).builder(builder);
  const handler = commands.find(value => value.command === 'complete [name]').handler;
  // The wrapper's order: the capture-context guard, then the handler.
  async function complete(argv) {
    const full = { _: ['updatesets', 'complete'], notes: 'Adds the form', json: true, ...argv };
    await guardMutationContext(app, full);
    await handler(full, app);
  }
  return { app, calls, sets, handler, complete, output: () => output, writes: () => calls.filter(call => call.method !== 'GET') };
}

it('completing a named set that is not current passes when the intent names that set, and writes only that set', async () => {
  const f = instance();
  await f.complete({ name: 'Feature', expectScope: 'global', expectUpdateSet: 'Feature' });
  assert.deepEqual(f.writes(), [{ method: 'PUT', table: 'sys_update_set', id: FEATURE, data: { state: 'complete', description: '- Adds the form' } }]);
  assert.equal(f.output().data.state, 'complete');
  // Intent is judged against the named set, so the current selection is never read for it.
  assert.equal(f.calls.some(call => call.table === 'sys_user_preference'), false);
});

it('completing a named set refuses intent that names another set or scope, or is missing, and writes nothing', async () => {
  for (const [argv, message] of [
    [{ expectScope: 'global', expectUpdateSet: 'snbench lane' }, /^Intended update set does not match "Feature", the update set being completed\.$/],
    [{ expectScope: 'x_other', expectUpdateSet: 'Feature' }, /^Intended scope does not match the application of "Feature", the update set being completed\.$/],
    [{}, /^Noninteractive customization writes require intended scope and update set\.$/],
    [{ expectScope: 'global', expectUpdateSet: 'Feature', expectDomain: 'Customer' }, /^Effective domain cannot be proven/],
  ]) {
    const f = instance();
    await assert.rejects(f.complete({ name: 'Feature', ...argv, force: true }), error => {
      assert.equal(error.code, 'usage_error'); assert.match(error.message, message); return true;
    });
    assert.deepEqual(f.writes(), [], JSON.stringify(argv));
  }
});

it('a named set that is missing, ambiguous, in another application or a Default set still refuses with no write', async () => {
  for (const [options, name, message] of [
    [{}, 'Missing', /^Update set not found: Missing$/],
    [{ duplicate: true }, 'Feature', /^Multiple update sets named "Feature"/],
    [{ featureApp: APP }, 'Feature', /^Intended scope does not match the application of "Feature"/],
    [{ isDefault: 'true' }, 'Feature', /^Refusing to complete "Feature": it is a Default update set/],
  ]) {
    const f = instance(options);
    await assert.rejects(f.complete({ name, expectScope: 'global', expectUpdateSet: name, force: true }), { message });
    assert.deepEqual(f.writes(), [], name);
  }
});

it('completing refuses with no write when the name points at another set after the check passed', async () => {
  const f = instance();
  const argv = { _: ['updatesets', 'complete'], name: 'Feature', notes: 'Adds the form', json: true, expectScope: 'global', expectUpdateSet: 'Feature' };
  f.app.mutationContext = await guardMutationContext(f.app, argv);
  // Another session renames the verified set and gives its name to the lane set.
  f.sets[FEATURE].name = 'Feature (old)'; f.sets[LANE].name = 'Feature';
  await assert.rejects(f.handler(argv, f.app), { message: `Update set "Feature" is now ${LANE}, not ${FEATURE}, the set the context check verified. Nothing was completed; check the set's name and rerun.` });
  assert.deepEqual(f.writes(), []);
});

it('completing the current set without a name is still judged against the current selection', async () => {
  const f = instance();
  await assert.rejects(f.complete({ expectScope: 'global', expectUpdateSet: 'Feature' }), { message: 'Intended update set does not match fresh selected update set.' });
  assert.deepEqual(f.writes(), []);
});

it('appending notes to a set that has a description still asks, and does not call it destructive', async () => {
  const f = instance({ description: 'snbench parking' });
  await assert.rejects(f.complete({ name: 'Feature', expectScope: 'global', expectUpdateSet: 'Feature' }), error => {
    assert.equal(error.code, 'confirmation_required');
    assert.match(error.message, /^Append notes and complete "Feature"\? The existing Description is kept and the notes are added below it\./);
    assert.doesNotMatch(error.hint, /destructive/);
    assert.match(error.hint, /^This changes instance state\./);
    return true;
  });
  assert.deepEqual(f.writes(), []);
  await f.complete({ name: 'Feature', expectScope: 'global', expectUpdateSet: 'Feature', force: true });
  assert.deepEqual(f.writes().map(call => call.data.description), ['snbench parking\n\n- Adds the form']);
});

it('real CLI completes a named set that is not current, and refuses intent naming the current set with no write', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'jsn-ship-complete-'));
  const f = instance();
  const requests = [];
  const server = http.createServer(async (req, res) => {
    let body = ''; for await (const chunk of req) body += chunk;
    const url = new URL(req.url, 'http://fixture.invalid');
    requests.push({ method: req.method, path: url.pathname });
    res.setHeader('Content-Type', 'application/json');
    const send = result => res.end(JSON.stringify({ result }));
    if (url.pathname.includes('/concoursepicker/')) return send((await f.app.sdk.request(url.pathname)).result);
    const [table, id] = url.pathname.split('/').slice(4);
    if (req.method === 'PUT') return send(await f.app.sdk.update(table, id, JSON.parse(body)));
    if (id) return send(await f.app.sdk.get(table, id));
    if (table) return send(await f.app.sdk.list(table, url.searchParams));
    return send({});
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(async () => { await new Promise(resolve => server.close(resolve)); await fs.rm(dir, { recursive: true, force: true }); });
  const url = `http://127.0.0.1:${server.address().port}`;
  await fs.mkdir(path.join(dir, 'servicenow', 'credentials'), { recursive: true, mode: 0o700 });
  await fs.writeFile(path.join(dir, 'servicenow', 'config.json'), JSON.stringify({ default_profile: 'fixture', profiles: { fixture: { instance_url: url, username: 'fixture-user', auth_method: 'basic' } } }));
  await fs.writeFile(path.join(dir, 'servicenow', 'credentials', `${credKey(url, 'fixture-user')}.json`), JSON.stringify({ auth_method: 'basic', username: 'fixture-user', password: 'fixture-password' }), { mode: 0o600 });
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(SN_|SERVICENOW_|JSN_ALWAYS_WARM)/i.test(key)));
  Object.assign(env, { HOME: dir, XDG_CONFIG_HOME: dir, XDG_CACHE_HOME: dir, PATH: '', JSN_ALLOW_PLAINTEXT_CREDENTIAL_STORAGE: '1', JSN_NO_VERSION_CHECK: '1', JSN_NO_SKILL_CHECK: '1', JSN_NO_PROMPTS: '1' });
  const run = async args => {
    requests.length = 0;
    try { return { ...await execute(process.execPath, [cli, 'updatesets', 'complete', 'Feature', '--notes', 'Adds the form', '--expect-scope', 'global', ...args, '--json'], { cwd: dir, env, timeout: 15000 }), code: 0 }; }
    catch (error) { return error; }
  };
  const writes = () => requests.filter(r => !['GET', 'HEAD'].includes(r.method) && r.path !== '/angular.do');

  const refused = await run(['--expect-update-set', 'snbench lane']);
  assert.notEqual(refused.code, 0, refused.stdout + refused.stderr);
  assert.match(JSON.parse(refused.stdout).error, /does not match "Feature", the update set being completed/);
  assert.deepEqual(writes(), []);

  const done = await run(['--expect-update-set', 'Feature']);
  assert.equal(done.code, 0, done.stdout + done.stderr);
  const envelope = JSON.parse(done.stdout);
  assert.equal(envelope.data.state, 'complete');
  assert.equal(envelope.context.mutation.update_set.sys_id, FEATURE);
  assert.deepEqual(writes(), [{ method: 'PUT', path: `/api/now/table/sys_update_set/${FEATURE}` }]);
});
