import { test } from 'node:test';
import assert from 'node:assert/strict';
import { declareCapabilities } from '../src/capabilities.js';
import { guardMutationContext } from '../src/mutation-context.js';

declareCapabilities('roundsfixture', { mutationSubcommands: ['create'], transactionScopeOption: 'scope' });
const SCOPE = 'a'.repeat(32), SET = 'b'.repeat(32), USER = 'c'.repeat(32), OTHER = 'd'.repeat(32);
const argv = { _: ['roundsfixture', 'create'], expectScope: 'x_fixture', expectUpdateSet: 'Feature', scope: 'x_fixture' };

// Nothing is answered until every read already sent is in, so each release is one round trip.
function fixture({ preferenceUser = { value: USER }, answers = {} } = {}) {
  const rounds = [];
  let held = [];
  const preference = params => [Object.fromEntries(Object.entries({ value: params.get('sysparm_query').includes('apps.current_app') ? SCOPE : SET, user: preferenceUser }).filter(([field]) => params.get('sysparm_fields').split(',').includes(field)))];
  const scope = { sys_id: SCOPE, scope: 'x_fixture' };
  const set = { sys_id: SET, name: 'Feature', application: SCOPE, state: 'in progress' };
  const reply = (name, value) => new Promise((resolve, reject) => {
    if (!held.length) setImmediate(() => {
      const round = held; held = [];
      rounds.push(round.map(r => r.name));
      round.forEach(r => r.release());
    });
    held.push({ name, release: () => { const answer = name in answers ? answers[name] : value; if (answer instanceof Error) reject(answer); else resolve(answer); } });
  });
  const app = { config: {}, session: { profileName: 'p' }, sdk: {
    baseURL: 'https://fixture.invalid',
    list: (table, params) => {
      const query = params.get('sysparm_query');
      if (table === 'sys_user') return reply('user', [{ sys_id: USER, user_name: 'fixture' }]);
      if (table === 'sys_user_preference') return reply(`preference ${query}`, preference(params));
      return reply(`intended ${table}`, [table === 'sys_scope' ? { ...scope, sys_id: query.includes('x_other') ? OTHER : SCOPE } : set]);
    },
    get: table => reply(`selected ${table}`, table === 'sys_scope' ? scope : set),
    request: endpoint => reply(`picker ${endpoint.split('/').pop()}`, { result: { current: endpoint.endsWith('/application') ? SCOPE : { sysId: SET } } }),
  } };
  return { app, rounds };
}

test('the capture guard reads everything in two rounds', async () => {
  const { app, rounds } = fixture();
  const context = await guardMutationContext(app, argv);
  assert.equal(context.verified, true);
  assert.equal(context.application_id, SCOPE);
  assert.equal(context.update_set.sys_id, SET);
  assert.deepEqual(rounds.map(r => r.toSorted()), [
    ['intended sys_scope', 'intended sys_scope', 'intended sys_update_set', 'picker application', 'picker updateset',
      'preference user=javascript:gs.getUserID()^name=apps.current_app', 'preference user=javascript:gs.getUserID()^name=sys_update_set', 'user'],
    ['selected sys_scope', 'selected sys_update_set'],
  ]);
});

test('a saved selection that does not name the signed-in user is refused', async () => {
  for (const preferenceUser of [{ value: OTHER }, OTHER, '', null]) {
    const { app, rounds } = fixture({ preferenceUser });
    await assert.rejects(guardMutationContext(app, { ...argv, force: true }), error => {
      assert.equal(error.code, 'usage_error');
      assert.match(error.message, /saved application scope does not belong to fixture/);
      return true;
    });
    assert.equal(rounds.length, 1, 'the selection is not resolved');
  }
});

// Each row fails, or answers wrongly, along with every check after it: the first still decides the message.
test('reads sent together are still checked in order', async () => {
  const down = new Error('read failed');
  const late = { 'picker application': down, 'picker updateset': down };
  const set = { ...late, 'intended sys_update_set': [] };
  const scope = { ...set, 'intended sys_scope': [{ sys_id: OTHER }] };
  for (const [answers, message] of [
    [{ ...scope, user: [] }, /Current user is unknown/],
    [{ ...scope, 'selected sys_update_set': { sys_id: SET, name: 'Feature', application: OTHER, state: 'in progress' } }, /belong to different applications/],
    [{ ...scope, 'selected sys_update_set': { sys_id: SET, name: 'Feature', application: SCOPE, state: 'complete' } }, /not in progress/],
    [scope, /Intended scope does not match/],
    [set, /Intended sys_update_set is missing/],
    [late, /read failed/],
    [{ 'picker updateset': { result: { current: { sysId: OTHER } } } }, /Effective session context is unknown or differs/],
    [{ 'picker application': { result: {} } }, /Effective session context is unknown or differs/],
  ]) {
    await assert.rejects(guardMutationContext(fixture({ answers }).app, { ...argv, force: true }), message);
  }
});

test('a transaction scope other than the selected one is refused', async () => {
  await assert.rejects(guardMutationContext(fixture().app, { ...argv, scope: 'x_other', force: true }), /Command transaction scope differs/);
});

test('a missing intent or an unsupported domain is refused before any read', async () => {
  for (const extra of [{ expectScope: undefined }, { expectUpdateSet: undefined }, { expectDomain: 'Customer' }]) {
    const { app, rounds } = fixture();
    await assert.rejects(guardMutationContext(app, { ...argv, ...extra }), { code: 'usage_error' });
    await new Promise(setImmediate);
    assert.deepEqual(rounds, []);
  }
});
