// loadHierarchy dot-walks super_class: one sys_db_object read for a chain of up to 8 tables.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadHierarchy } from '../src/table-behavior.js';

const sysId = n => String(n).padStart(32, '0');

/** A sys_db_object fake that answers dot-walked fields; walks through a table in `hidden` come back empty. */
function chainSdk(tables, hidden = new Set()) {
  const byId = new Map(tables.map(table => [table.sys_id, table]));
  const calls = [];
  return {
    calls,
    async listStrict(table, params) {
      assert.equal(table, 'sys_db_object');
      const query = params.get('sysparm_query');
      calls.push(query);
      const [field, value] = query.split('=');
      const row = tables.find(candidate => candidate[field] === value);
      if (!row) return [];
      return [Object.fromEntries(params.get('sysparm_fields').split(',').map(path => {
        const parts = path.split('.');
        let record = row;
        for (const step of parts.slice(0, -1)) record = record?.[step] && !hidden.has(record[step]) ? byId.get(record[step]) : undefined;
        const cell = String(record?.[parts.at(-1)] ?? '');
        return [path, { value: cell, display_value: cell }];
      }))];
    },
  };
}

const chain = length => Array.from({ length }, (_, i) => ({ sys_id: sysId(i + 1), name: `t${i}`, label: `T${i}`, super_class: i + 1 < length ? sysId(i + 2) : '' }));
const nodes = tables => tables.map(({ sys_id, name, label }) => ({ name, sys_id, label }));

test('loadHierarchy reads a chain of up to 8 tables in one request', async () => {
  const tables = chain(6);
  const sdk = chainSdk(tables);
  assert.deepEqual(await loadHierarchy(sdk, 't0'), nodes(tables));
  assert.deepEqual(sdk.calls, ['name=t0']);
});

test('a longer chain continues from the last table the request reached', async () => {
  const tables = chain(10);
  const sdk = chainSdk(tables);
  assert.deepEqual(await loadHierarchy(sdk, 't0'), nodes(tables));
  assert.deepEqual(sdk.calls, ['name=t0', `sys_id=${sysId(9)}`]);
});

test('a parent the dot-walk cannot read is read by sys_id, as before', async () => {
  const tables = chain(4);
  const sdk = chainSdk(tables, new Set([sysId(3)]));
  assert.deepEqual(await loadHierarchy(sdk, 't0'), nodes(tables));
  assert.deepEqual(sdk.calls, ['name=t0', `sys_id=${sysId(3)}`]);
  await assert.rejects(() => loadHierarchy(chainSdk(tables.slice(0, 2), new Set([sysId(3)])), 't0'), /Table hierarchy not found or not accessible: t0/);
});

test('cycles, unsafe parents and chains past 32 tables are still refused', async () => {
  const loop = chain(3);
  loop[2].super_class = sysId(1);
  await assert.rejects(() => loadHierarchy(chainSdk(loop), 't0'), /Invalid or cyclic table hierarchy/);
  const unsafe = chain(2);
  unsafe[1].super_class = 'x^active=true';
  await assert.rejects(() => loadHierarchy(chainSdk(unsafe), 't0'), /Invalid parent table reference/);
  const deep = chainSdk(chain(33));
  await assert.rejects(() => loadHierarchy(deep, 't0'), /Table hierarchy exceeds 32 levels: t0/);
  assert.equal(deep.calls.length, 4);
  assert.equal((await loadHierarchy(chainSdk(chain(32)), 't0')).length, 32);
});
