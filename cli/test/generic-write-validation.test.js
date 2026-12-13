// Issue #854: generic create/update must not write when nothing in the payload
// is a column, and a family's own payload keys must not be reported as
// unknown columns.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { buildDevCmd } from '../src/commands/_generic.js';
import { buildTicketCommands } from '../src/commands/_ticket.js';
import { ticketsCmd } from '../src/commands/tickets.js';
import { groupsCmd } from '../src/commands/groups.js';
import { usersCmd } from '../src/commands/users.js';
import { tableCreateHooks } from '../src/table-create.js';
import { findHandler } from './support/command-test-helpers.js';
import { makeApp } from './support/app-test-helpers.js';

const TABLE = 'u_widget';

// Tables the fake knows, by name: the columns each has. readTableMetadata reads
// sys_db_object ancestry then one sys_dictionary request per hierarchy, so the
// fake answers both from this map and reports a matching total.
function fakeSdk({ columns = {}, rows = {}, writes = [], metadataDenied = false, count = 0 } = {}) {
  const dict = table => (columns[table] ?? ['name']).map((element, index) => ({ sys_id: String(index + 1).repeat(32), name: table, element, internal_type: 'string', reference: '' }));
  const sdk = {
    writes,
    counts: [],
    listStrict: async (table, params, options = {}) => {
      let result;
      const query = String(params.get('sysparm_query') ?? '');
      if (table === 'sys_db_object') {
        if (metadataDenied) throw Object.assign(new Error('403 Forbidden'), { status: 403 });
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
    aggregateCount: async (table, query) => { sdk.counts.push({ table, query }); return count; },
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

  it('create refuses an empty JSON payload before the write', async () => {
    const { recordsCmd } = await import('../src/commands/records.js');
    const sdk = fakeSdk({ columns: { [TABLE]: ['name', 'value'] } });
    const app = makeApp({ sdk });
    const handler = findHandler(recordsCmd(fn => fn), 'create');
    await assert.rejects(handler({ table: TABLE, data: '{}', 'write-mode': 'table' }, app), /no fields to write/i);
    assert.deepEqual(sdk.writes, []);
  });
});

describe('write-payload shape is checked at every generic ingress', () => {
  it('refuses an empty JSON payload instead of creating an empty record', async () => {
    const sdk = fakeSdk({ columns: { [TABLE]: ['name', 'value'] } });
    const app = makeApp({ sdk });
    const handler = findHandler(command(), 'create');
    await assert.rejects(handler({ data: '{}' }, app), /no fields to write/i);
    assert.deepEqual(sdk.writes, []);
    assert.equal(app.outputCalls.length, 0);
  });

  it('refuses a JSON key that cannot be a column name', async () => {
    const sdk = fakeSdk({ columns: { [TABLE]: ['name', 'value'] } });
    const app = makeApp({ sdk });
    const handler = findHandler(command(), 'create');
    await assert.rejects(handler({ data: '{"bad-field":1}' }, app), /"bad-field" is not a legal field name/);
    assert.deepEqual(sdk.writes, []);
  });

  it('refuses an empty payload on update', async () => {
    const sdk = fakeSdk({ columns: { [TABLE]: ['name', 'value'] }, rows: { [TABLE]: [{ sys_id: 'a'.repeat(32), name: 'demo-widget' }] } });
    const app = makeApp({ sdk });
    const handler = findHandler(command(), 'update');
    await assert.rejects(handler({ identifier: 'demo-widget', data: '{}' }, app), /no fields to write/i);
    assert.deepEqual(sdk.writes, []);
  });
});

describe('system fields are checked like any other column', () => {
  it('writes and warns when a real sys_ field accompanies an unknown field', async () => {
    const sdk = fakeSdk({ columns: { [TABLE]: ['name', 'sys_class_name'] } });
    const app = makeApp({ sdk });
    const handler = findHandler(command(), 'create');
    const stderr = await withStderr(() => handler({ field: ['sys_class_name=u_widget', 'u_bogus=1'] }, app));
    assert.equal(sdk.writes.length, 1);
    assert.match(stderr, /"u_bogus" is not a column on u_widget/);
  });

  it('refuses a bogus sys_ field when it is the whole payload', async () => {
    const sdk = fakeSdk({ columns: { [TABLE]: ['name', 'sys_class_name'] } });
    const app = makeApp({ sdk });
    const handler = findHandler(command(), 'create');
    await assert.rejects(handler({ field: ['sys_bogus=1'] }, app), /is a column on u_widget/);
    assert.deepEqual(sdk.writes, []);
  });
});

describe('metadata uncertainty stays advisory', () => {
  it('does not refuse or warn when the dictionary read is denied', async () => {
    const sdk = fakeSdk({ columns: { [TABLE]: ['name', 'value'] }, metadataDenied: true });
    const app = makeApp({ sdk });
    const handler = findHandler(command(), 'create');
    const stderr = await withStderr(() => handler({ field: ['u_bogus=1'] }, app));
    assert.equal(sdk.writes.length, 1);
    assert.equal(stderr, '');
  });
});

describe('ticket families run the same field check', () => {
  const task = () => fakeSdk({ columns: { task: ['number', 'short_description', 'sys_class_name'] }, rows: { task: [{ sys_id: 'b'.repeat(32), number: 'TKT001', short_description: 'demo' }] } });
  const ticketCommand = () => buildTicketCommands('task', 'tickets', 't', ['number', 'short_description'], {}, null, fn => fn);

  it('update refuses a payload of only unknown fields and writes nothing', async () => {
    const sdk = task();
    const app = makeApp({ sdk });
    const handler = findHandler(ticketCommand(), 'update');
    const stderr = await withStderr(() => assert.rejects(handler({ number: 'TKT001', field: ['u_bogus=1'] }, app), /is a column on task/));
    assert.deepEqual(sdk.writes, []);
    assert.doesNotMatch(stderr, /the rest of the write still applies/);
  });

  it('create warns about an unknown field beside a real one', async () => {
    const sdk = task();
    const app = makeApp({ sdk });
    const handler = findHandler(ticketCommand(), 'create');
    const stderr = await withStderr(() => handler({ description: 'new ticket', field: ['u_bogus=1'] }, app));
    assert.equal(sdk.writes.length, 1);
    assert.match(stderr, /"u_bogus" is not a column on task/);
  });

  it('the tickets command refuses an update of only unknown fields', async () => {
    const sdk = task();
    const app = makeApp({ sdk });
    const handler = findHandler(ticketsCmd(fn => fn), 'update');
    await assert.rejects(handler({ number: 'TKT001', field: ['u_bogus=1'] }, app), /is a column on task/);
    assert.deepEqual(sdk.writes, []);
  });
});

describe('bulk updates validate the --set payload before count, preview or mutation', () => {
  const rows = () => ({ [TABLE]: [{ sys_id: 'a'.repeat(32), name: 'demo', u_bogus: '1' }] });

  it('refuses an empty --set without counting or writing', async () => {
    const { recordsCmd } = await import('../src/commands/records.js');
    const sdk = fakeSdk({ columns: { [TABLE]: ['name', 'value'] }, rows: rows(), count: 1 });
    const app = makeApp({ sdk });
    const handler = findHandler(recordsCmd(fn => fn), 'bulk');
    await assert.rejects(handler({ table: TABLE, query: 'name=demo', set: '{}', execute: true, force: true, limit: 200 }, app), /no fields to write/i);
    assert.deepEqual(sdk.counts, []);
    assert.deepEqual(sdk.writes, []);
    assert.equal(app.outputCalls.length, 0);
  });

  it('refuses an all-unknown --set without counting or writing', async () => {
    const { recordsCmd } = await import('../src/commands/records.js');
    const sdk = fakeSdk({ columns: { [TABLE]: ['name', 'value'] }, rows: rows(), count: 1 });
    const app = makeApp({ sdk });
    const handler = findHandler(recordsCmd(fn => fn), 'bulk');
    await assert.rejects(handler({ table: TABLE, query: 'name=demo', set: '{"u_bogus":1}', execute: true, force: true, limit: 200 }, app), /is a column on u_widget/);
    assert.deepEqual(sdk.counts, []);
    assert.deepEqual(sdk.writes, []);
  });

  it('warns about an unknown key beside a known one and sends both, dropping neither silently', async () => {
    const { recordsCmd } = await import('../src/commands/records.js');
    const sdk = fakeSdk({ columns: { [TABLE]: ['name', 'value'] }, rows: rows(), count: 1 });
    const app = makeApp({ sdk });
    const handler = findHandler(recordsCmd(fn => fn), 'bulk');
    const stderr = await withStderr(() => handler({ table: TABLE, query: 'name=demo', set: '{"name":"renamed","u_bogus":1}', execute: true, force: true, limit: 200 }, app));
    assert.equal(sdk.writes.length, 1);
    assert.deepEqual(sdk.writes[0][3], { name: 'renamed', u_bogus: 1 });
    assert.match(stderr, /"u_bogus" is not a column on u_widget/);
    // The fake does not apply writes, so the read-back is unverified and the
    // handler signals exit 1; that is not the behaviour under test here.
    process.exitCode = 0;
  });
});

describe('a tables update does not skip its columns key as if create consumed it', () => {
  const tablesCommand = () => buildDevCmd('tables', 'sys_db_object', [], ['name'], fn => fn, {
    identifierField: 'name', ...tableCreateHooks,
  });

  it('refuses an update whose only key is the create-only columns array', async () => {
    const sdk = fakeSdk({ columns: { sys_db_object: ['name', 'label', 'super_class'] } });
    const app = makeApp({ sdk });
    const handler = findHandler(tablesCommand(), 'update');
    await assert.rejects(handler({ identifier: 'demo_table', data: JSON.stringify({ columns: [{ name: 'u_a' }] }) }, app), /is a column on sys_db_object/);
    assert.deepEqual(sdk.writes, []);
  });

  it('warns about columns beside a real key and still writes, without dropping either', async () => {
    const sdk = fakeSdk({ columns: { sys_db_object: ['name', 'label', 'super_class'] } });
    const app = makeApp({ sdk });
    const handler = findHandler(tablesCommand(), 'update');
    const stderr = await withStderr(() => handler({ identifier: 'demo_table', data: JSON.stringify({ label: 'Renamed', columns: [{ name: 'u_a' }] }) }, app));
    assert.equal(sdk.writes.length, 1);
    assert.deepEqual(sdk.writes[0][3], { label: 'Renamed', columns: [{ name: 'u_a' }] });
    assert.match(stderr, /"columns" is not a column on sys_db_object/);
  });
});

describe('other arbitrary-payload update commands share the field check', () => {
  it('groups update refuses an all-unknown payload and writes nothing', async () => {
    const sdk = fakeSdk({ columns: { sys_user_group: ['name', 'manager', 'description', 'email'] }, rows: { sys_user_group: [{ sys_id: 'a'.repeat(32), name: 'demo-group' }] } });
    const app = makeApp({ sdk });
    const handler = findHandler(groupsCmd(fn => fn), 'update');
    await assert.rejects(handler({ identifier: 'demo-group', field: ['u_bogus=1'] }, app), /is a column on sys_user_group/);
    assert.deepEqual(sdk.writes, []);
  });

  it('groups update warns and writes when one key is a column', async () => {
    const sdk = fakeSdk({ columns: { sys_user_group: ['name', 'manager', 'description', 'email'] }, rows: { sys_user_group: [{ sys_id: 'a'.repeat(32), name: 'demo-group' }] } });
    const app = makeApp({ sdk });
    const handler = findHandler(groupsCmd(fn => fn), 'update');
    const stderr = await withStderr(() => handler({ identifier: 'demo-group', field: ['description=updated', 'u_bogus=1'] }, app));
    assert.equal(sdk.writes.length, 1);
    assert.match(stderr, /"u_bogus" is not a column on sys_user_group/);
  });

  it('users update refuses an all-unknown payload and writes nothing', async () => {
    const sdk = fakeSdk({ columns: { sys_user: ['user_name', 'name', 'email'] }, rows: { sys_user: [{ sys_id: 'a'.repeat(32), user_name: 'demo.user' }] } });
    const app = makeApp({ sdk });
    const handler = findHandler(usersCmd(fn => fn), 'update');
    await assert.rejects(handler({ identifier: 'demo.user', field: ['u_bogus=1'] }, app), /is a column on sys_user/);
    assert.deepEqual(sdk.writes, []);
  });

  it('users update warns and writes when one key is a column', async () => {
    const sdk = fakeSdk({ columns: { sys_user: ['user_name', 'name', 'email'] }, rows: { sys_user: [{ sys_id: 'a'.repeat(32), user_name: 'demo.user' }] } });
    const app = makeApp({ sdk });
    const handler = findHandler(usersCmd(fn => fn), 'update');
    const stderr = await withStderr(() => handler({ identifier: 'demo.user', field: ['email=demo@example.com', 'u_bogus=1'] }, app));
    assert.equal(sdk.writes.length, 1);
    assert.match(stderr, /"u_bogus" is not a column on sys_user/);
  });
});

describe('group and user creates warn about a dropped key beside a required one', () => {
  it('groups create writes the required name and warns about the unknown key', async () => {
    const sdk = fakeSdk({ columns: { sys_user_group: ['name', 'manager', 'description', 'email'] } });
    const app = makeApp({ sdk });
    const handler = findHandler(groupsCmd(fn => fn), 'create');
    const stderr = await withStderr(() => handler({ name: 'demo-group', field: ['u_bogus=1'] }, app));
    assert.equal(sdk.writes.length, 1);
    assert.deepEqual(sdk.writes[0][2], { u_bogus: '1', name: 'demo-group' });
    assert.match(stderr, /"u_bogus" is not a column on sys_user_group/);
  });

  it('users create writes the required user_name and warns about the unknown key', async () => {
    const sdk = fakeSdk({ columns: { sys_user: ['user_name', 'name', 'email'] } });
    const app = makeApp({ sdk });
    const handler = findHandler(usersCmd(fn => fn), 'create');
    const stderr = await withStderr(() => handler({ username: 'demo.user', field: ['u_bogus=1'] }, app));
    assert.equal(sdk.writes.length, 1);
    assert.deepEqual(sdk.writes[0][2], { u_bogus: '1', user_name: 'demo.user' });
    assert.match(stderr, /"u_bogus" is not a column on sys_user/);
  });
});
