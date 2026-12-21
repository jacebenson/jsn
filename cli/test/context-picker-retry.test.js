// #1137: concurrent commands on one profile share a ServiceNow UI session, and
// the session picker can transiently answer without a readable selection. A
// transient malformed/empty read is not evidence of any selection; re-reading a
// bounded number of times may recover, but exhausting the bound must refuse
// exactly as before and never write.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { updateSetsCmd } from '../src/commands/updatesets.js';
import { scopesCmd } from '../src/commands/scopes.js';
import { guardMutationContext } from '../src/mutation-context.js';
import { declareCapabilities } from '../src/capabilities.js';

const SCOPE = 'a'.repeat(32), SET = 'b'.repeat(32), USER = 'd'.repeat(32);
const applicationReply = current => ({ result: { current } });
const updateSetReply = current => ({ result: { current } });
const validRecords = () => ({ sys_id: SET, name: 'Feature', state: 'in progress', application: SCOPE });

function fixture({ appReplies = [], setReplies = [], setPreferences = [], setRecords = [], userReplies = [], listReplies = {}, getReplies = {}, canDrop = true } = {}) {
  const calls = [], state = { dropped: false, dropCount: 0 };
  const listReads = {};
  let appReads = 0, setReads = 0, setPreferenceReads = 0, setRecordReads = 0, userReads = 0, output;
  const listTable = {
    sys_scope: [() => [{ sys_id: SCOPE, scope: 'x_fixture', name: 'Fixture' }]],
    sys_update_set: [() => [{ sys_id: SET, name: 'Feature', state: 'in progress', application: SCOPE }]],
    ...listReplies,
  };
  const sdk = {
    baseURL: 'https://fixture.invalid',
    async list(table, params) {
      const query = params.get('sysparm_query');
      calls.push({ method: 'GET', table, query });
      if (table === 'sys_user') {
        const reply = userReplies[Math.min(userReads, userReplies.length - 1)];
        userReads += 1;
        return reply ? reply(state) : [{ sys_id: USER, user_name: 'fixture-user' }];
      }
      if (table === 'sys_user_preference') {
        const scopeRow = query.includes('apps.current_app');
        if (!scopeRow) {
          const reply = setPreferences[Math.min(setPreferenceReads, setPreferences.length - 1)];
          setPreferenceReads += 1;
          if (reply) return reply(state);
        }
        return [{ value: scopeRow ? SCOPE : SET, user: USER }];
      }
      if (listTable[table]) {
        const index = listReads[table] = (listReads[table] || 0) + 1;
        return listTable[table][Math.min(index - 1, listTable[table].length - 1)](state);
      }
      return [];
    },
    async get(table, id) {
      calls.push({ method: 'GET', table, id });
      if (getReplies[table]) {
        const index = listReads[`get:${table}`] = (listReads[`get:${table}`] || 0) + 1;
        return getReplies[table][Math.min(index - 1, getReplies[table].length - 1)](state);
      }
      if (table === 'sys_scope') return { sys_id: id, scope: 'x_fixture' };
      if (table === 'sys_update_set') {
        const reply = setRecords[Math.min(setRecordReads, setRecords.length - 1)];
        setRecordReads += 1;
        return reply ? reply(state) : validRecords();
      }
      return null;
    },
    async request(endpoint, options = {}) {
      const picker = endpoint.split('/').at(-1);
      calls.push({ method: options.method, picker, readOnly: options.readOnly });
      if (picker === 'application') {
        const reply = appReplies[Math.min(appReads, appReplies.length - 1)];
        appReads += 1;
        return reply ? reply(state) : applicationReply(SCOPE);
      }
      const reply = setReplies[Math.min(setReads, setReplies.length - 1)];
      setReads += 1;
      return reply ? reply(state) : updateSetReply({ sysId: SET, name: 'Feature' });
    },
    async create() { calls.push({ method: 'POST' }); },
    async update() { calls.push({ method: 'PATCH' }); },
  };
  if (canDrop) sdk.dropCachedSession = async () => {
    if (state.dropCount++ === 0) state.dropped = true;
    return true;
  };
  const app = { sdk, requireInstance() {}, ok(data, options) { output = { data, ...options }; } };
  const currentHandler = factory => {
    const commands = [];
    const y = { epilogue: () => y, command: value => { commands.push(value); return y; } };
    factory(fn => fn).builder(y);
    return commands.find(value => value.command === 'current').handler;
  };
  return { sdk, app, calls, state, output: () => output, currentHandler };
}

const writes = calls => calls.filter(call => !['GET', 'HEAD'].includes(call.method || '') && !call.table && !call.picker);
const pickerGets = (calls, picker) => calls.filter(call => call.picker === picker && call.method === 'GET');

test('scopes current recovers from one transient malformed application picker response, with no writes', async () => {
  const f = fixture({ appReplies: [() => applicationReply(undefined), () => applicationReply(SCOPE)] });
  process.exitCode = undefined;
  try { await f.currentHandler(scopesCmd)({}, f.app); } finally { assert.equal(process.exitCode, undefined); process.exitCode = undefined; }
  const { data } = f.output();
  assert.equal(data.writes_ready, true);
  assert.equal(data.session.scope_sys_id, SCOPE);
  assert.deepEqual(data.problems, []);
  assert.equal(pickerGets(f.calls, 'application').length, 2);
  assert.ok(f.calls.filter(call => call.picker).every(call => call.method === 'GET' && call.readOnly === true));
  assert.deepEqual(writes(f.calls), []);
});

test('updatesets current recovers from one transient malformed update-set picker response, and a permanently malformed one still refuses', async () => {
  const f = fixture({ setReplies: [() => updateSetReply(null), () => updateSetReply({ sysId: SET, name: 'Feature' })] });
  process.exitCode = undefined;
  try { await f.currentHandler(updateSetsCmd)({}, f.app); } finally { assert.equal(process.exitCode, undefined); process.exitCode = undefined; }
  const { data } = f.output();
  assert.equal(data.writes_ready, true);
  assert.equal(data.session.update_set_sys_id, SET);
  assert.equal(pickerGets(f.calls, 'updateset').length, 2);
  assert.deepEqual(writes(f.calls), []);

  // A permanently malformed picker response still refuses after a bounded number of reads, with no writes.
  const stuck = fixture({ appReplies: [() => applicationReply(undefined)], canDrop: false });
  process.exitCode = undefined;
  try { await stuck.currentHandler(scopesCmd)({}, stuck.app); } finally { assert.equal(process.exitCode, 1); process.exitCode = undefined; }
  const refused = stuck.output().data;
  assert.equal(refused.writes_ready, false);
  assert.match(refused.problems.join('\n'), /session picker could not be read/);
  assert.equal(pickerGets(stuck.calls, 'application').length, 3);
  assert.deepEqual(writes(stuck.calls), []);
});

test('abandons a shared cached session and re-reads when a picker stays malformed on the cached session', async () => {
  const f = fixture({ appReplies: [state => applicationReply(state.dropped ? SCOPE : undefined)] });
  process.exitCode = undefined;
  try { await f.currentHandler(scopesCmd)({}, f.app); } finally { assert.equal(process.exitCode, undefined); process.exitCode = undefined; }
  assert.equal(f.output().data.writes_ready, true);
  assert.equal(f.output().data.session.scope_sys_id, SCOPE);
  assert.equal(f.state.dropCount, 1);
  assert.equal(pickerGets(f.calls, 'application').length, 2);
  assert.deepEqual(writes(f.calls), []);
});

test('re-reads transiently empty or incomplete context on a fresh session after abandoning the shared one', async () => {
  const unknownUser = fixture({ userReplies: [state => state.dropped ? [{ sys_id: USER, user_name: 'fixture-user' }] : []] });
  process.exitCode = undefined;
  try { await unknownUser.currentHandler(scopesCmd)({}, unknownUser.app); } finally { assert.equal(process.exitCode, undefined); process.exitCode = undefined; }
  assert.equal(unknownUser.output().data.writes_ready, true);
  assert.equal(unknownUser.state.dropCount, 1);
  assert.deepEqual(writes(unknownUser.calls), []);

  const emptyPreference = fixture({ setPreferences: [state => state.dropped ? [{ value: SET, user: USER }] : []] });
  process.exitCode = undefined;
  try { await emptyPreference.currentHandler(updateSetsCmd)({}, emptyPreference.app); } finally { assert.equal(process.exitCode, undefined); process.exitCode = undefined; }
  assert.equal(emptyPreference.output().data.writes_ready, true);
  assert.equal(emptyPreference.state.dropCount, 1);
  assert.deepEqual(writes(emptyPreference.calls), []);

  const incompleteRecord = fixture({ setRecords: [state => state.dropped ? validRecords() : null] });
  process.exitCode = undefined;
  try { await incompleteRecord.currentHandler(scopesCmd)({}, incompleteRecord.app); } finally { assert.equal(process.exitCode, undefined); process.exitCode = undefined; }
  assert.equal(incompleteRecord.output().data.writes_ready, true);
  assert.equal(incompleteRecord.state.dropCount, 1);
  assert.deepEqual(writes(incompleteRecord.calls), []);
});

test('the customization-write guard re-reads table ancestry and exact context records on a fresh session', async () => {
  declareCapabilities('fixture', { mutationSubcommands: ['create'] });
  declareCapabilities('recordfixture', { mutationSubcommands: ['update'], mutationContext: 'table' });
  const ancestry = fixture({
    listReplies: { sys_db_object: [() => [{ sys_id: '12345678901234567890123456789012', name: 'sys_script_include', super_class: { value: 'parent' } }]] },
    getReplies: { sys_db_object: [state => state.dropped ? { name: 'sys_metadata' } : null] },
  });
  const context = await guardMutationContext(
    { ...ancestry.app, config: {}, session: { profileName: 'p' } },
    { _: ['recordfixture', 'update'], table: 'sys_script_include', expectScope: SCOPE, expectUpdateSet: SET },
  );
  assert.equal(context.verified, true);
  assert.equal(ancestry.state.dropCount, 1);
  assert.deepEqual(writes(ancestry.calls), []);

  const exactSet = fixture({ listReplies: { sys_update_set: [state => state.dropped ? [{ sys_id: SET, name: 'Feature', state: 'in progress', application: SCOPE }] : []] } });
  const second = await guardMutationContext(
    { ...exactSet.app, config: {}, session: { profileName: 'p' } },
    { _: ['fixture', 'create'], expectScope: SCOPE, expectUpdateSet: SET },
  );
  assert.equal(second.verified, true);
  assert.equal(exactSet.state.dropCount, 1);
  assert.deepEqual(writes(exactSet.calls), []);
});

test('the customization-write guard retries a transient malformed picker read and still verifies, or refuses when it persists', async () => {
  declareCapabilities('fixture', { mutationSubcommands: ['create'] });
  const argv = { _: ['fixture', 'create'], expectScope: SCOPE, expectUpdateSet: SET };
  const recovering = fixture({ appReplies: [() => applicationReply(undefined), () => applicationReply(SCOPE)] });
  const context = await guardMutationContext({ ...recovering.app, config: {}, session: { profileName: 'p' } }, argv);
  assert.equal(context.verified, true);
  assert.equal(pickerGets(recovering.calls, 'application').length, 2);
  assert.deepEqual(writes(recovering.calls), []);

  const refusing = fixture({ appReplies: [() => applicationReply(undefined)] });
  await assert.rejects(
    guardMutationContext({ ...refusing.app, config: {}, session: { profileName: 'p' } }, argv),
    error => error.code === 'usage_error' && /Effective session context is unknown/.test(error.message),
  );
  assert.equal(pickerGets(refusing.calls, 'application').length, 3);
  assert.deepEqual(writes(refusing.calls), []);
});

test('current reads recover from a transiently empty update-set preference or incomplete capture record, still refusing when it persists', async () => {
  const transientPreference = fixture({ setPreferences: [() => [], () => [{ value: SET, user: USER }]] });
  process.exitCode = undefined;
  try { await transientPreference.currentHandler(updateSetsCmd)({}, transientPreference.app); }
  finally { assert.equal(process.exitCode, undefined); process.exitCode = undefined; }
  assert.equal(transientPreference.output().data.writes_ready, true);
  assert.equal(transientPreference.output().data.update_set.sys_id, SET);
  assert.ok(transientPreference.calls.filter(call => call.table === 'sys_user_preference' && !call.query.includes('apps.current_app')).length >= 2);
  assert.deepEqual(writes(transientPreference.calls), []);

  const missing = fixture({ setPreferences: [() => []] });
  await assert.rejects(missing.currentHandler(scopesCmd)({}, missing.app), /No update set is selected for fixture-user/);
  assert.deepEqual(writes(missing.calls), []);

  const transientRecord = fixture({ setRecords: [() => null, validRecords] });
  process.exitCode = undefined;
  try { await transientRecord.currentHandler(scopesCmd)({}, transientRecord.app); }
  finally { assert.equal(process.exitCode, undefined); process.exitCode = undefined; }
  assert.equal(transientRecord.output().data.writes_ready, true);
  assert.ok(transientRecord.calls.filter(call => call.table === 'sys_update_set' && call.method === 'GET').length >= 2);
  assert.deepEqual(writes(transientRecord.calls), []);

  const incomplete = fixture({ setRecords: [() => ({ sys_id: SET, name: 'Feature' })] });
  await assert.rejects(incomplete.currentHandler(scopesCmd)({}, incomplete.app), /Capture context is incomplete or unreadable/);
  assert.deepEqual(writes(incomplete.calls), []);
});
