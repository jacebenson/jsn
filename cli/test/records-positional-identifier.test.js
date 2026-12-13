import { test } from 'node:test';
import assert from 'node:assert/strict';
import { recordsCmd } from '../src/commands/records.js';

const SYS_ID = 'a'.repeat(32);
const NUMBER = 'INC0021343';
const commands = [];
recordsCmd(fn => fn).builder({ command(c) { commands.push(c); return this; } });
const handler = name => commands.find(c => c.command === `${name} <table> <identifier>`).handler;
// The defaults yargs would supply, so each handler reaches its record lookup.
const DEFAULTS = { history: { limit: 20 }, versions: { limit: 20 }, revert: { force: true, timeout: 60 }, journal: { limit: 20 }, references: { mode: 'data', limit: 20, maxRequests: 2000 } };

// list holds the record lookups; listStrict serves sys_audit and the dictionary reads.
function fixture({ record = null, dictionary = new Error('ACL denied') } = {}) {
  const calls = [];
  const out = [];
  const sdk = {
    async list(table, params) {
      const query = params.get('sysparm_query');
      calls.push({ table, query });
      return record && query === `number=${NUMBER}` ? [record] : [];
    },
    async listStrict(table, params) {
      calls.push({ table, query: params.get('sysparm_query') });
      if (table === 'sys_audit') return [{ sys_id: 'c'.repeat(32), tablename: 'incident', documentkey: SYS_ID, fieldname: 'assigned_to', oldvalue: 'b'.repeat(32), newvalue: '', user: 'admin', reason: '', sys_created_on: '2026-12-01 10:00:00' }];
      if (dictionary instanceof Error) throw dictionary;
      return [];
    },
  };
  const app = { config: {}, sdk, requireInstance() {}, ok: (data, meta) => out.push({ data, meta }), output: { getFormat: () => 'json' } };
  const run = (name, args) => handler(name)({ _: ['records', name], ...DEFAULTS[name], ...args }, app);
  return { calls, out, run };
}

test('history, versions, revert, journal and references find a task by the number a person gives, as records get does', async () => {
  for (const name of Object.keys(DEFAULTS)) {
    const { calls, run } = fixture();
    await assert.rejects(run(name, { table: 'incident', identifier: NUMBER }), { code: 'not_found' }, name);
    assert.deepEqual(calls.slice(0, 2), [{ table: 'incident', query: `number=${NUMBER}` }, { table: 'incident', query: `sys_id=${NUMBER}` }], name);
  }
});

test('history reads the audit rows of the incident its number names', async () => {
  const { calls, out, run } = fixture({ record: { sys_id: SYS_ID, sys_class_name: 'incident' } });
  await run('history', { table: 'incident', identifier: NUMBER });
  assert.equal(calls.find(call => call.table === 'sys_audit').query, `tablename=incident^documentkey=${SYS_ID}^ORDERBYDESCsys_created_on^ORDERBYDESCsys_id`);
  assert.deepEqual(out[0].data.record, { sys_id: SYS_ID, table: 'incident', found: true });
});

test('--identifier-field and a full sys_id keep their exact lookups, and a deleted record\'s history still reads by sys_id', async () => {
  const explicit = fixture();
  await assert.rejects(explicit.run('versions', { table: 'incident', identifier: NUMBER, identifierField: 'sys_id' }), { code: 'not_found' });
  assert.deepEqual(explicit.calls.map(call => call.query), [`sys_id=${NUMBER}`, `sys_idSTARTSWITH${NUMBER}`, `sys_idENDSWITH${NUMBER}`]);
  const deleted = fixture();
  await deleted.run('history', { table: 'incident', identifier: SYS_ID });
  assert.deepEqual(deleted.calls.filter(call => call.table === 'incident').map(call => call.query), [`sys_id=${SYS_ID}`]);
  assert.equal(deleted.calls.find(call => call.table === 'sys_audit').query.split('^')[1], `documentkey=${SYS_ID}`);
});

test('a table jsn does not know falls back to sys_id when the dictionary is unreadable, and an unsafe or blank identifier reads nothing', async () => {
  const { calls, run } = fixture();
  await assert.rejects(run('journal', { table: 'u_widget', identifier: 'WID0001' }), { code: 'not_found' });
  assert.equal(calls.filter(call => call.table === 'u_widget')[0].query, 'sys_id=WID0001');
  const unsafe = fixture();
  await assert.rejects(unsafe.run('history', { table: 'u_widget', identifier: 'WID0001^ORactive=true' }), /Unsafe identifier/);
  assert.deepEqual(unsafe.calls, []);
  const blank = fixture();
  await assert.rejects(blank.run('versions', { table: 'u_widget', identifier: ' ' }), /An identifier is required/);
  assert.deepEqual(blank.calls, []);
});
