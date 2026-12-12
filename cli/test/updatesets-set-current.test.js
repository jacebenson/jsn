import { it } from 'node:test';
import assert from 'node:assert/strict';
import { updateSetsCmd } from '../src/commands/updatesets.js';
import { errAPI } from '../src/errors.js';

const TARGET = 'a'.repeat(32);
const OTHER = 'b'.repeat(32);

// The instance's update-set picker answers a PUT naming the set it already
// has selected with this 400 (dev485581, 6 Dec 2026).
const ALREADY_CURRENT = 'com.glide.ui.concourse.ConcoursePickerGenerator$ConcoursePickerException: Cannot set update set as current';

function fixture({ current = OTHER, picker = null, restores = null } = {}) {
  const calls = [];
  let output;
  const app = {
    sdk: {
      baseURL: 'https://example.invalid',
      async list(table, params) {
        calls.push({ table, query: params.get('sysparm_query') });
        if (table === 'sys_update_set') {
          const [id, name] = params.get('sysparm_query') === `sys_id=${OTHER}` ? [OTHER, 'Default'] : [TARGET, 'Feature'];
          return [{ sys_id: { value: id, display_value: id }, name: { value: name, display_value: name }, application: { value: 'global', display_value: 'Global' }, state: { value: 'in progress', display_value: 'In progress' } }];
        }
        if (table === 'sys_user') return [{ sys_id: 'user' }];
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
          current = body.sysId;
        }
        return { result: { current: { sysId: current, name: current === TARGET ? 'Feature [Global]' : 'Default [Global]' } } };
      },
      async create(table, data) { calls.push({ create: table, data }); return { sys_id: 'row', ...data }; },
      async update(table, id, data) { calls.push({ update: table, id, data }); return { sys_id: id, ...data }; },
    },
    ok(data, options) { output = { data, ...options }; },
  };
  const commands = [];
  const cli = { epilogue() { return cli; }, command(value) { commands.push(value); return cli; } };
  updateSetsCmd(fn => fn).builder(cli);
  return { app, calls, command: commands.find(value => value.command === 'set [name]'), output: () => output };
}

const writes = calls => calls.filter(call => call.create || call.update || call.method === 'PUT');

it('returns ok without writing when the named set is already current', async () => {
  const f = fixture({ current: TARGET });
  await f.command.handler({ name: 'Feature' }, f.app);
  assert.deepEqual(writes(f.calls), []);
  assert.equal(f.output().data.sys_id, TARGET);
  assert.equal(f.output().data.already_current, true);
  assert.match(f.output().summary, /already current/);
});

it('names no previous set when the set was already current', async () => {
  // After create selected the set, a set naming it must not replace the set create reported with the set itself.
  const f = fixture({ current: TARGET });
  await f.command.handler({ name: 'Feature' }, f.app);
  assert.equal(Object.hasOwn(f.output().data, 'previous_update_set'), false);
  assert.equal(Object.hasOwn(f.output().data, 'switch_back'), false);
  assert.doesNotMatch(f.output().summary, /was "/);
  assert.doesNotMatch(f.output().data.note, /put .* back/);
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
  assert.deepEqual(writes(f.calls).map(({ picker, body }) => ({ picker, body })), [{ picker: 'application', body: { app_id: 'global' } }]);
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
  // Agents read the note, not a bare key, so the step back leads it.
  assert.ok(f.output().data.note.startsWith(`When this work is done, put "Default" back as current: jsn updatesets set ${OTHER}. An update set captures configuration`));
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
