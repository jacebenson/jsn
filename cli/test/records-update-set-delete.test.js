import { test } from 'node:test';
import assert from 'node:assert/strict';
import { recordsCmd } from '../src/commands/records.js';
import { errAPI } from '../src/errors.js';

const SET = '6c4cec0c479d5b50adfb0b02d16d43d0';
const ACL_BODY = JSON.stringify({
  error: { message: 'Operation Failed', detail: 'ACL Exception Delete Failed due to security constraints' },
  status: 'failure',
});

function fixture({
  record = { sys_id: SET, name: 'PDI dedup spike', state: 'Ignore', is_default: 'false' },
  members = 24,
  current = null,
  deleteError = errAPI(403, ACL_BODY, { mutation: true, authMethod: 'oauth' }),
} = {}) {
  const commands = [];
  const builder = { command(c) { commands.push(c); return this; } };
  recordsCmd(fn => fn).builder(builder);
  const handler = commands.find(c => c.command === 'delete [record]').handler;
  const calls = [];
  const app = {
    config: {},
    sdk: {
      list: async (table, params) => {
        calls.push(['list', table, Object.fromEntries(params)]);
        return [record];
      },
      aggregateCount: async (table, query) => {
        calls.push(['aggregateCount', table, query]);
        return members;
      },
      request: async (url) => {
        calls.push(['request', url]);
        return { result: { current: { sysId: current || 'f'.repeat(32) } } };
      },
      delete: async (table, id) => {
        calls.push(['delete', table, id]);
        throw deleteError;
      },
    },
    ok() { throw new Error('a refused delete must not report success'); },
  };
  return {
    calls,
    run: (args = {}) => handler({ _: ['records', 'delete'], 'sys-id': SET, force: true, table: 'sys_update_set', ...args }, app),
  };
}

test('records delete on an ignored update set with customer updates explains the platform ACL and how to remove it', async () => {
  const f = fixture();
  await assert.rejects(f.run(), (error) => {
    assert.equal(error.status, 403);
    assert.match(error.hint, /platform update set delete ACL/);
    assert.match(error.hint, /24 customer update\(s\)/);
    assert.match(error.hint, new RegExp(`jsn records delete-many --table sys_update_xml --query update_set=${SET} --expect-count 24 --yes`));
    assert.match(error.hint, /not a role or security_admin elevation problem/i);
    assert.match(error.hint, /Ignore/);
    assert.doesNotMatch(error.hint, /--elevate|jsn elevate enable/);
    return true;
  });
  assert.deepEqual(f.calls.filter(call => call[0] === 'delete'), [['delete', 'sys_update_set', SET]]);
  assert.deepEqual(f.calls.filter(call => call[0] === 'aggregateCount'), [['aggregateCount', 'sys_update_xml', `update_set=${SET}`]]);
});

test('records delete names Default and current-set reasons instead of suggesting member deletion', async () => {
  const defaultSet = fixture({ record: { sys_id: SET, name: 'Default', state: 'In progress', is_default: 'true' } });
  await assert.rejects(defaultSet.run(), (error) => {
    assert.match(error.hint, /Default update set/);
    assert.match(error.hint, /never allows deleting one/);
    assert.doesNotMatch(error.hint, /records delete-many/);
    return true;
  });

  const currentSet = fixture({ members: 0, current: SET });
  await assert.rejects(currentSet.run(), (error) => {
    assert.match(error.hint, /current update set/);
    assert.match(error.hint, /jsn updatesets set/);
    assert.doesNotMatch(error.hint, /records delete-many/);
    return true;
  });
});

test('records delete keeps the generic 403 hint for other tables and other refusal reasons', async () => {
  const original = errAPI(403, ACL_BODY, { mutation: true, authMethod: 'oauth' });
  const otherTable = fixture({ deleteError: original });
  await assert.rejects(otherTable.run({ table: 'incident' }), error => error === original && /An ACL\/role/.test(error.hint));

  const otherReason = errAPI(403, JSON.stringify({ error: { message: 'Operation Failed', detail: 'ACL Restricted' } }), { mutation: true, authMethod: 'oauth' });
  const updateSet = fixture({ deleteError: otherReason });
  await assert.rejects(updateSet.run(), error => error === otherReason && /An ACL\/role/.test(error.hint));
});
