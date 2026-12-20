import { it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { DATA_RECORDS_NOTE, updateSetsCmd } from '../src/commands/updatesets.js';

function fixture({ missing = false, denied = false, ineffective = false, selectionDenied = false, previous = { name: 'Earlier work' } } = {}) {
  const calls = [];
  let currentScope = 'global';
  let currentSet = 'previous-set';
  let appPreference = '';
  let output;
  const app = {
    sdk: {
      baseURL: 'https://example.invalid',
      async list(table, params) {
        calls.push({ table, query: params.get('sysparm_query') });
        if (table === 'sys_user') return [{ sys_id: 'user' }];
        if (table === 'sys_user_preference') return appPreference ? [{ sys_id: 'app-preference', value: appPreference }] : [];
        if (table === 'sys_update_set') return [{ sys_id: 'previous-set', state: { value: 'in progress', display_value: 'In progress' }, is_default: 'false', ...previous }];
        if (table === 'sys_scope' && !missing) {
          return [{ sys_id: { value: 'scope-id', display_value: 'Workspace' }, scope: 'sn_sow' }];
        }
        return [];
      },
      async request(endpoint, options = {}) {
        const picker = new URL(endpoint).pathname.split('/').at(-1);
        calls.push({ picker, method: options.method, body: options.body && JSON.parse(options.body) });
        if (picker === 'application') {
          if (denied) throw new Error('scope denied');
          if (options.method === 'PUT' && !ineffective) currentScope = JSON.parse(options.body).app_id;
          return { result: { current: currentScope } };
        }
        if (selectionDenied) throw new Error('set denied');
        if (options.method === 'PUT') currentSet = JSON.parse(options.body).sysId;
        return { result: { current: { sysId: currentSet } } };
      },
      async create(table, data) {
        calls.push({ create: table, data });
        if (table === 'sys_user_preference') { appPreference = data.value; return { sys_id: 'app-preference', ...data }; }
        return { sys_id: 'created-set', ...data };
      },
      async update(table, id, data) {
        calls.push({ update: table, id, data });
        if (table === 'sys_user_preference') appPreference = data.value;
        return { sys_id: id, ...data };
      },
    },
    ok(data, options) { output = { data, ...options }; },
  };
  const commands = [];
  const cli = { epilogue() { return cli; }, command(value) { commands.push(value); return cli; } };
  updateSetsCmd(fn => fn).builder(cli);
  return { app, calls, command: commands.find(value => value.command === 'create'), output: () => output };
}

const SESSION_NOTE = "Current only in jsn's session and saved as your preference; other open signed-in sessions for the same user (such as a separate browser) keep their own selection until they reselect it or sign in again.";

it('advertises --scope and the jsn-session caveat through the executable help', () => {
  const result = spawnSync(process.execPath, ['bin/jsn.js', 'updatesets', 'create', '--help'], {
    encoding: 'utf8', env: { ...process.env, JSN_NO_VERSION_CHECK: '1', JSN_NO_SKILL_CHECK: '1' },
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /--scope/);
  assert.ok(result.stdout.replace(/\s+/g, ' ').includes(SESSION_NOTE), result.stdout);
});

it('resolves and verifies scope before creating, then selects the new set', async () => {
  const f = fixture();
  await f.command.handler({ name: 'Feature', scope: 'sn_sow' }, f.app);
  const operations = f.calls.filter(call => call.picker || call.create);
  assert.deepEqual(operations, [
    // Read before the scope switch, which can change the capture set.
    { picker: 'updateset', method: 'GET', body: undefined },
    { picker: 'application', method: 'PUT', body: { app_id: 'scope-id' } },
    { picker: 'application', method: 'GET', body: undefined },
    // The selection is saved for the next invocation too, so the set is
    // created in the app the platform resolves from the persisted scope.
    { create: 'sys_user_preference', data: { user: 'user', name: 'apps.current_app', value: 'scope-id' } },
    { create: 'sys_update_set', data: { name: 'Feature', description: 'Feature', state: 'in progress', application: 'scope-id' } },
    { picker: 'updateset', method: 'PUT', body: { sysId: 'created-set' } },
    { picker: 'updateset', method: 'GET', body: undefined },
  ]);
  assert.equal(f.output().data.sys_id, 'created-set');
  assert.deepEqual(f.output().data.previous_update_set, { name: 'Earlier work', sys_id: 'previous-set' });
  assert.equal(f.output().data.switch_back, 'jsn updatesets set previous-set');
  assert.ok(f.output().breadcrumbs.some(b => b.cmd === 'jsn updatesets set previous-set'));
  assert.match(f.output().summary, /was "Earlier work"/);
  // No profile to remember the earlier set under, so the step back is the caller's.
  assert.equal(f.output().data.note, `When this work is done, put "Earlier work" back as current: jsn updatesets set previous-set. ${SESSION_NOTE} ${DATA_RECORDS_NOTE}`);
  assert.ok(f.output().summary.includes(SESSION_NOTE));
  // A Default set or a closed one is nothing to go back to: it is named, with no advice to select it.
  for (const previous of [{ name: 'Default', is_default: 'true' }, { name: 'Shipped', state: 'complete' }, { name: 'Dropped', state: 'ignore' }]) {
    const g = fixture({ previous });
    await g.command.handler({ name: 'Feature' }, g.app);
    assert.deepEqual(g.output().data.previous_update_set, { name: previous.name, sys_id: 'previous-set' });
    assert.equal(g.output().data.note, `${SESSION_NOTE} ${DATA_RECORDS_NOTE}`);
    assert.equal(Object.hasOwn(g.output().data, 'switch_back'), false);
    assert.deepEqual(g.output().breadcrumbs.map(b => b.action), ['set', 'complete']);
  }
});

for (const [options, scope, message] of [
  [{ missing: true }, 'missing', /Scope not found/],
  [{ denied: true }, 'sn_sow', /scope denied/],
  [{ ineffective: true }, 'sn_sow', /selection was not applied/],
  [{}, '', /scope.*empty/i],
  [{}, '   ', /scope.*empty/i],
  [{}, 'sn_sow^ORactive=true', /unsafe|invalid|encoded/i],
]) {
  it(`refuses creation for scope ${JSON.stringify(scope)} with ${JSON.stringify(options)}`, async () => {
    const f = fixture(options);
    await assert.rejects(() => f.command.handler({ name: 'Feature', scope }, f.app), message);
    assert.equal(f.calls.some(call => call.create || (call.picker === 'updateset' && call.method === 'PUT')), false);
    // A scope refused as input sends nothing at all.
    if (!Object.keys(options).length) assert.equal(f.calls.length, 0);
    assert.equal(f.output(), undefined);
  });
}

it('preserves creation without --scope and does not switch application', async () => {
  const f = fixture();
  await f.command.handler({ name: 'Feature' }, f.app);
  assert.equal(f.calls.some(call => call.table === 'sys_scope' || call.picker === 'application'), false);
  assert.deepEqual(f.calls.find(call => call.create).data, { name: 'Feature', description: 'Feature', state: 'in progress' });
});

it('reports successful creation separately from failed update-set selection', async () => {
  const f = fixture({ selectionDenied: true });
  await f.command.handler({ name: 'Feature', scope: 'sn_sow' }, f.app);
  assert.equal(f.output().data.sys_id, 'created-set');
  assert.match(f.output().summary, /not selected as current: set denied/);
  assert.equal(f.output().data.switch_back, undefined);
  assert.equal(f.output().data.note, DATA_RECORDS_NOTE);
});
