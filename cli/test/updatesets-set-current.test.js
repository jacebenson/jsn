import { it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { updateSetsCmd } from '../src/commands/updatesets.js';
import { errAPI } from '../src/errors.js';
import { createYamlWorkflowMock } from './helpers/yaml-workflow-mock.js';

const TARGET = 'a'.repeat(32);
const OTHER = 'b'.repeat(32);
const SESSION_NOTE = "Current only in jsn's session and saved as your preference; other open signed-in sessions for the same user (such as a separate browser) keep their own selection until they reselect it or sign in again.";

// The instance's update-set picker answers a PUT naming the set it already
// has selected with this 400 (dev485581, 6 Dec 2026).
const ALREADY_CURRENT = 'com.glide.ui.concourse.ConcoursePickerGenerator$ConcoursePickerException: Cannot set update set as current';

// `saved` is the sys_user_preference row a new session starts from: a picker PUT moves it, a scope switch need not.
function fixture({ current = OTHER, saved = current, picker = null, restores = null, other = {} } = {}) {
  const calls = [];
  let output;
  const app = {
    sdk: {
      baseURL: 'https://example.invalid',
      async list(table, params) {
        calls.push({ table, query: params.get('sysparm_query') });
        if (table === 'sys_update_set') {
          if (!other && params.get('sysparm_query') === `sys_id=${OTHER}`) return []; // deleted with its app
          const [id, name] = params.get('sysparm_query') === `sys_id=${OTHER}` ? [OTHER, 'Default'] : [TARGET, 'Feature'];
          return [{ sys_id: { value: id, display_value: id }, name: { value: name, display_value: name }, application: { value: 'global', display_value: 'Global' }, state: { value: 'in progress', display_value: 'In progress' }, is_default: 'false', ...(id === OTHER ? other : {}) }];
        }
        if (table === 'sys_user') return [{ sys_id: 'user' }];
        if (table === 'sys_user_preference' && params.get('sysparm_query') === 'user=user^name=sys_update_set') return saved ? [{ sys_id: 'saved-set', value: saved }] : [];
        return [];
      },
      async request(endpoint, options = {}) {
        const name = new URL(endpoint).pathname.split('/').at(-1);
        const body = options.body && JSON.parse(options.body);
        calls.push({ picker: name, method: options.method, body });
        if (name === 'application') {
          // Selecting a scope brings back the set the user last had in it.
          if (options.method === 'PUT' && restores) current = restores;
          return { result: { current: 'global' } };
        }
        if (picker) return picker;
        if (options.method === 'PUT') {
          if (body.sysId === current) throw errAPI(400, ALREADY_CURRENT);
          current = saved = body.sysId;
        }
        return { result: { current: { sysId: current, name: current === TARGET ? 'Feature [Global]' : 'Default [Global]' } } };
      },
      async get(table, id) { return other && table === 'sys_update_set' && id === OTHER ? { sys_id: id, name: 'Default', ...other } : null; },
      async create(table, data) { calls.push({ create: table, data }); if (data.name === 'sys_update_set') saved = data.value; return { sys_id: 'row', ...data }; },
      async update(table, id, data) { calls.push({ update: table, id, data }); if (id === 'saved-set') saved = data.value; return { sys_id: id, ...data }; },
    },
    ok(data, options) { output = { data, ...options }; },
  };
  const commands = [];
  const cli = { epilogue() { return cli; }, command(value) { commands.push(value); return cli; } };
  updateSetsCmd(fn => fn).builder(cli);
  return { app, calls, command: commands.find(value => value.command === 'set [name]'), output: () => output, saved: () => saved };
}

const writes = calls => calls.filter(call => call.create || call.update || call.method === 'PUT');

it('advertises the jsn-session caveat in set help', () => {
  const result = spawnSync(process.execPath, ['bin/jsn.js', 'updatesets', 'set', '--help'], {
    encoding: 'utf8', env: { ...process.env, JSN_NO_VERSION_CHECK: '1', JSN_NO_SKILL_CHECK: '1' },
  });
  assert.equal(result.status, 0, result.stderr);
  assert.ok(result.stdout.replace(/\s+/g, ' ').includes(SESSION_NOTE), result.stdout);
});

it('returns ok without writing only when the session and the saved preference both name the set', async () => {
  const f = fixture({ current: TARGET });
  await f.command.handler({ name: 'Feature' }, f.app);
  assert.deepEqual(writes(f.calls), []);
  assert.equal(f.output().data.sys_id, TARGET);
  assert.equal(f.output().data.already_current, true);
  assert.match(f.output().summary, /already current/);
  assert.ok(f.output().data.note.startsWith(SESSION_NOTE));
  assert.ok(f.output().summary.includes(SESSION_NOTE));
  // After create selected the set, a set naming it must not replace the set create reported with the set itself.
  assert.equal(Object.hasOwn(f.output().data, 'previous_update_set'), false);
  assert.equal(Object.hasOwn(f.output().data, 'switch_back'), false);
  assert.doesNotMatch(f.output().summary, /was "/);
  assert.doesNotMatch(f.output().data.note, /put .* back/);
  // Uninstalling an app left the session on this set and the preference on the app's ignored Default (dev485581, 19 Dec 2026).
  for (const [other, name] of [[{ state: 'ignore' }, 'Default'], [null, OTHER]]) {
    const g = fixture({ current: TARGET, saved: OTHER, other });
    await g.command.handler({ name: 'Feature' }, g.app);
    assert.equal(g.saved(), TARGET);
    assert.deepEqual(writes(g.calls).map(({ picker, update, data }) => picker || { update, data }), ['application', { update: 'sys_user_preference', data: { value: TARGET } }]);
    assert.equal(g.output().data.already_current, false);
    assert.deepEqual(g.output().data.previous_update_set, { name, sys_id: OTHER });
    assert.equal(Object.hasOwn(g.output().data, 'switch_back'), false);
  }
  // Nothing saved: the write guard refuses that and sends the reader here, so the selection is saved. There is no previous set to name.
  const h = fixture({ current: TARGET, saved: null });
  await h.command.handler({ name: 'Feature' }, h.app);
  assert.equal(h.saved(), TARGET);
  assert.deepEqual([h.output().data.already_current, Object.hasOwn(h.output().data, 'previous_update_set')], [false, false]);
  assert.match(h.output().summary, /^Current update set: Feature — scope switched to Global\n/);
  // A preference that does not keep the value is never reported as selected.
  const k = fixture({ current: TARGET, saved: OTHER });
  k.app.sdk.update = async () => ({});
  await assert.rejects(() => k.command.handler({ name: 'Feature' }, k.app), /could not be saved for the user/);
  assert.equal(k.output(), undefined);
});

it('still switches scope and set when another set is current', async () => {
  const f = fixture({ current: OTHER });
  await f.command.handler({ name: 'Feature' }, f.app);
  assert.deepEqual(writes(f.calls).map(({ picker, body }) => ({ picker, body })), [
    { picker: 'application', body: { app_id: 'global' } },
    { picker: 'updateset', body: { sysId: TARGET } },
  ]);
  assert.equal(f.output().data.already_current, false);
  assert.match(f.output().summary, /^Current update set: Feature/);
});

it('does not ask the picker again when switching scope already selected the set', async () => {
  const f = fixture({ current: OTHER, restores: TARGET });
  await f.command.handler({ name: TARGET }, f.app);
  // The switch moved the session only, so the saved preference is brought to the same set.
  assert.deepEqual(writes(f.calls).map(({ picker, update, body, data }) => ({ [picker || update]: body || data })), [{ application: { app_id: 'global' } }, { sys_user_preference: { value: TARGET } }]);
  assert.equal(f.saved(), TARGET);
  assert.equal(f.output().data.sys_id, TARGET);
  assert.equal(f.output().data.already_current, false);
  assert.deepEqual(f.output().data.previous_update_set, { name: 'Default', sys_id: OTHER });
  assert.match(f.output().summary, /^Current update set: Feature — scope switched to Global \(was "Default"\)/);
});

it('names the set that was current before and how to switch back to it', async () => {
  const f = fixture({ current: OTHER });
  await f.command.handler({ name: 'Feature' }, f.app);
  // By sys_id: every application has its own "Default".
  assert.deepEqual(f.output().data.previous_update_set, { name: 'Default', sys_id: OTHER });
  assert.equal(f.output().data.switch_back, `jsn updatesets set ${OTHER}`);
  assert.deepEqual(f.output().breadcrumbs.map(b => b.cmd), [`jsn updatesets set ${OTHER}`]);
  assert.match(f.output().summary, /was "Default"/);
  assert.ok(f.output().summary.includes(SESSION_NOTE));
  // Agents read the note, not a bare key, so the step back leads it.
  assert.equal(f.output().data.note, `When this work is done, put "Default" back as current: jsn updatesets set ${OTHER}. ${SESSION_NOTE}`);
  // Completing a set moves the session to a Default set, and selecting the next one must not send the work back there, nor to a closed set.
  for (const other of [{ is_default: 'true' }, { state: 'complete' }, { state: 'ignore' }]) {
    const g = fixture({ current: OTHER, other });
    await g.command.handler({ name: 'Feature' }, g.app);
    assert.deepEqual(g.output().data.previous_update_set, { name: 'Default', sys_id: OTHER });
    assert.equal(Object.hasOwn(g.output().data, 'switch_back'), false);
    assert.deepEqual(g.output().breadcrumbs, []);
    assert.ok(g.output().data.note.startsWith(SESSION_NOTE));
  }
});

it('selects a set named by its sys_id', async () => {
  const f = fixture({ current: OTHER });
  await f.command.handler({ name: TARGET }, f.app);
  assert.ok(f.calls.some(call => call.table === 'sys_update_set' && call.query === `sys_id=${TARGET}`));
  assert.deepEqual(writes(f.calls).at(-1), { picker: 'updateset', method: 'PUT', body: { sysId: TARGET } });
  assert.equal(f.output().data.update_set, 'Feature');
});

it('never reports success when the current set cannot be read', async () => {
  const f = fixture({ picker: { result: {} } });
  await assert.rejects(() => f.command.handler({ name: 'Feature' }, f.app), /Invalid update-set picker response/);
  assert.deepEqual(writes(f.calls), []);
  assert.equal(f.output(), undefined);
});

// Selecting a scope can move the capture set, and selecting a set moves the scope: each JSON result names the other change.
it('scopes set reports the update set the platform moved to; updatesets set reports the scope it selected', async t => {
  const appId = 'd'.repeat(32), appDefault = 'c'.repeat(32), fixtureSet = 'e'.repeat(32);
  let mock;
  const route = req => {
    if (req.method === 'PUT' && req.pathname.endsWith('/concoursepicker/application') && req.json()?.app_id === appId) {
      Object.assign(mock.context, { updateSet: appDefault, updateSetName: 'Default' });
      mock.table('sys_user_preference').find(row => row.name === 'sys_update_set').value = appDefault;
    }
  };
  mock = await createYamlWorkflowMock(t, { route, tables: {
    sys_scope: [{ sys_id: appId, scope: 'x_snb_app', name: 'Snb App' }],
    sys_update_set: [{ sys_id: appDefault, name: 'Default', state: 'in progress', application: appId }],
  } });
  const scoped = await mock.run(['scopes', 'set', 'x_snb_app']);
  assert.equal(scoped.exit, 0, scoped.stdout + scoped.stderr);
  assert.deepEqual([scoped.data.update_set, scoped.data.previous_update_set], [{ name: 'Default', sys_id: appDefault }, { name: 'Fixture Set', sys_id: fixtureSet }]);
  const back = await mock.run(['updatesets', 'set', 'Fixture Set']);
  assert.equal(back.exit, 0, back.stdout + back.stderr);
  assert.deepEqual(back.data.scope, { name: 'global', sys_id: 'global' });
  const again = await mock.run(['scopes', 'set', 'global']);
  assert.deepEqual([again.data.update_set, Object.hasOwn(again.data, 'previous_update_set')], [{ name: 'Fixture Set', sys_id: fixtureSet }, false]);
});
