// Issue #854: generic create/update must not write when nothing in the payload
// is a column, and a family's own payload keys must not be reported as
// unknown columns.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { buildDevCmd } from '../src/commands/_generic.js';
import { tableCreateHooks } from '../src/table-create.js';
import { findHandler } from './support/command-test-helpers.js';
import { makeApp } from './support/app-test-helpers.js';

const TABLE = 'u_widget';

// Tables the fake knows, by name: the columns each has. readTableMetadata reads
// sys_db_object ancestry then one sys_dictionary request per hierarchy, so the
// fake answers both from this map and reports a matching total.
function fakeSdk({ columns = {}, rows = {}, writes = [] } = {}) {
  const dict = table => (columns[table] ?? ['name']).map((element, index) => ({ sys_id: String(index + 1).repeat(32), name: table, element, internal_type: 'string', reference: '' }));
  const sdk = {
    writes,
    listStrict: async (table, params, options = {}) => {
      let result;
      const query = String(params.get('sysparm_query') ?? '');
      if (table === 'sys_db_object') {
        if (query.startsWith('nameSTARTSWITH')) result = [];
        else {
          const named = /^name=(\w+)$/.exec(query)?.[1];
          result = named ? [{ sys_id: 'd'.repeat(32), name: named, super_class: '' }] : [];
        }
      } else if (table === 'sys_dictionary') {
        const names = /^nameIN([^^]+)/.exec(query)?.[1]?.split(',') ?? [];
        result = names.flatMap(dict);
      } else {
        result = rows[table] ?? [];
      }
      if (options.responseMetadata) options.responseMetadata.total = result.length;
      return result;
    },
    list: async (table, params, options = {}) => sdk.listStrict(table, params, options),
    create: async (table, body) => { writes.push(['create', table, body]); return { sys_id: 'f'.repeat(32), ...body }; },
    update: async (table, id, body) => { writes.push(['update', table, id, body]); return { sys_id: id, ...body }; },
    delete: async (table, id) => { writes.push(['delete', table, id]); },
    aggregateCount: async () => 0,
  };
  return sdk;
}

const command = (options = {}) => buildDevCmd('widgets', TABLE, [], ['name'], fn => fn, { identifierField: 'name', ...options });

async function withStderr(fn) {
  const lines = [];
  const original = process.stderr.write;
  process.stderr.write = line => { lines.push(String(line)); return true; };
  try { await fn(); } finally { process.stderr.write = original; }
  return lines.join('');
}

describe('generic writes refuse a payload with no column the table has', () => {
  it('create writes nothing when every supplied field is not a column', async () => {
    const sdk = fakeSdk({ columns: { [TABLE]: ['name', 'value'] } });
    const app = makeApp({ sdk });
    const handler = findHandler(command(), 'create');
    await assert.rejects(handler({ field: ['u_bogus=1'] }, app), /is a column on u_widget/);
    assert.deepEqual(sdk.writes, []);
    assert.equal(app.outputCalls.length, 0);
  });

  it('update writes nothing when every supplied field is not a column', async () => {
    const sdk = fakeSdk({ columns: { [TABLE]: ['name', 'value'] }, rows: { [TABLE]: [{ sys_id: 'a'.repeat(32), name: 'demo-widget' }] } });
    const app = makeApp({ sdk });
    const handler = findHandler(command(), 'update');
    await assert.rejects(handler({ identifier: 'demo-widget', field: ['u_bogus=1'] }, app), /is a column on u_widget/);
    assert.deepEqual(sdk.writes, []);
  });

  it('create still writes and warns when one supplied field is a column', async () => {
    const sdk = fakeSdk({ columns: { [TABLE]: ['name', 'value'] } });
    const app = makeApp({ sdk });
    const handler = findHandler(command(), 'create');
    const stderr = await withStderr(() => handler({ field: ['name=demo', 'u_bogus=1'] }, app));
    assert.equal(sdk.writes.length, 1);
    assert.match(stderr, /"u_bogus" is not a column on u_widget/);
  });
});

describe('a family payload key is not an unknown column', () => {
  it('the tables family does not report its columns array as a missing column', async () => {
    const sdk = fakeSdk({ columns: { sys_db_object: ['name', 'label', 'super_class'] } });
    const app = makeApp({ sdk });
    const built = buildDevCmd('tables', 'sys_db_object', [], ['name'], fn => fn, {
      identifierField: 'name', ...tableCreateHooks,
      create: async (_argv, app, payload) => { app.ok({ planned: Object.keys(payload) }); },
    });
    const handler = findHandler(built, 'create');
    const stderr = await withStderr(() => handler({ data: JSON.stringify({ name: 'u_widget', label: 'Widget', columns: [{ name: 'u_a', type: 'string' }] }) }, app));
    assert.doesNotMatch(stderr, /"columns" is not a column/);
    assert.equal(app.outputCalls.length, 1);
  });
});

describe('the records command makes the same refusal', () => {
  it('create writes nothing when every supplied field is not a column', async () => {
    const { recordsCmd } = await import('../src/commands/records.js');
    const sdk = fakeSdk({ columns: { [TABLE]: ['name', 'value'] } });
    const app = makeApp({ sdk });
    const handler = findHandler(recordsCmd(fn => fn), 'create');
    await assert.rejects(handler({ table: TABLE, field: ['u_bogus=1'], 'write-mode': 'table' }, app), /is a column on u_widget/);
    assert.deepEqual(sdk.writes, []);
    assert.equal(app.outputCalls.length, 0);
  });
});
