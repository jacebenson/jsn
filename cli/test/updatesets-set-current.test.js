import { it } from 'node:test';
import assert from 'node:assert/strict';
import { updateSetsCmd } from '../src/commands/updatesets.js';
import { errAPI } from '../src/errors.js';

const TARGET = 'a'.repeat(32);
const OTHER = 'b'.repeat(32);

// The instance's update-set picker answers a PUT naming the set it already
// has selected with this 400 (dev485581, 6 Dec 2026).
const ALREADY_CURRENT = 'com.glide.ui.concourse.ConcoursePickerGenerator$ConcoursePickerException: Cannot set update set as current';

function fixture({ current = OTHER, picker = null } = {}) {
  const calls = [];
  let output;
  const app = {
    sdk: {
      baseURL: 'https://example.invalid',
      async list(table, params) {
        calls.push({ table, query: params.get('sysparm_query') });
        if (table === 'sys_update_set') {
          return [{ sys_id: { value: TARGET, display_value: TARGET }, name: { value: 'Feature', display_value: 'Feature' }, application: { value: 'global', display_value: 'Global' }, state: { value: 'in progress', display_value: 'In progress' } }];
        }
        if (table === 'sys_user') return [{ sys_id: 'user' }];
        return [];
      },
      async request(endpoint, options = {}) {
        const name = new URL(endpoint).pathname.split('/').at(-1);
        const body = options.body && JSON.parse(options.body);
        calls.push({ picker: name, method: options.method, body });
        if (name === 'application') return { result: { current: 'global' } };
        if (picker) return picker;
        if (options.method === 'PUT') {
          if (body.sysId === current) throw errAPI(400, ALREADY_CURRENT);
          current = body.sysId;
        }
        return { result: { current: { sysId: current, name: current === TARGET ? 'Feature [Global]' : 'Other [Global]' } } };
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

it('never reports success when the current set cannot be read', async () => {
  const f = fixture({ picker: { result: {} } });
  await assert.rejects(() => f.command.handler({ name: 'Feature' }, f.app), /Invalid update-set picker response/);
  assert.deepEqual(writes(f.calls), []);
  assert.equal(f.output(), undefined);
});
