import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import process from 'node:process';
import { tablesCmd } from '../src/commands/_simple.js';
import { isMutationCommand } from '../src/mutations.js';
import { writesNothing } from '../src/capabilities.js';

const id = character => character.repeat(32);
const TASK = id('a');
const USER = id('b');

// A Table API stand-in: reads answer from `tables`, creates land there, so the read-back sees them.
function fakeSdk({ failOn, rename } = {}) {
  const tables = {
    sys_db_object: [
      { sys_id: TASK, name: 'task', is_extendable: 'true' },
      { sys_id: USER, name: 'sys_user', is_extendable: 'false' },
    ],
    sys_glide_object: ['string', 'integer', 'choice', 'reference', 'boolean'].map(name => ({ name })),
    sys_dictionary: [], sys_choice: [],
  };
  const calls = [];
  const writes = [];
  let next = 0;
  return { calls, writes, tables,
    async listStrict(table, params) {
      calls.push({ method: 'list', table, query: params.get('sysparm_query') });
      const query = params.get('sysparm_query');
      const names = (query.match(/^nameIN([^^]*)/)?.[1] || '').split(',');
      const ids = query.match(/sys_id=(\w+)/)?.[1];
      return tables[table].filter(row => names.includes(row.name) || row.sys_id === ids);
    },
    async get(table, sysId) {
      calls.push({ method: 'get', table, sysId });
      return tables[table].find(row => row.sys_id === sysId) || null;
    },
    async create(table, data) {
      calls.push({ method: 'create', table });
      writes.push({ table, data });
      if (failOn?.(table, data)) throw new Error(`${table} insert denied`);
      const row = { ...data, sys_id: (++next).toString(16).padStart(32, '0'), sys_scope: 'global' };
      if (rename && table === 'sys_dictionary') row.element = `u_${data.element}`;
      (tables[table] ||= []).push(row);
      return row;
    },
  };
}

function createHandler() {
  const registered = new Map();
  const fake = new Proxy({}, { get: (target, key) => key === 'command' ? def => { registered.set(def.command, def); return fake; } : () => fake });
  tablesCmd(fn => fn).builder(fake);
  return registered.get('create').handler;
}
const handler = createHandler();

async function run(sdk, argv, app = {}) {
  const out = {};
  await handler({ _: ['tables', 'create'], ...argv }, { sdk, requireInstance() {}, getEffectiveInstance: () => 'https://example.service-now.com',
    output: { getFormat: () => 'json' }, ok(data, meta) { Object.assign(out, { data, meta }); }, ...app });
  return out;
}

const exitCode = process.exitCode;
afterEach(() => { process.exitCode = exitCode; });

const columns = [
  { name: 'u_status', type: 'choice', label: 'Status', choices: ['new', { value: 'done', label: 'Done' }] },
  { name: 'u_owner', type: 'reference', label: 'Owner', reference: 'sys_user', mandatory: true },
];

test('tables create is a mutation; with --dry-run it writes nothing', () => {
  assert.equal(isMutationCommand({ _: ['tables', 'create'] }), true);
  assert.equal(writesNothing({ _: ['tables', 'create'], 'dry-run': true }), true);
  assert.equal(writesNothing({ _: ['tables', 'create'] }), false);
});

test('creates the table, each column with its label, and a choice column\'s choices, then reads every record back', async () => {
  const sdk = fakeSdk();
  const { data, meta } = await run(sdk, { field: ['name=u_demo', 'label=Demo'], extends: 'task', column: ['u_size:integer:Size', 'u_note:string'], data: JSON.stringify({ columns }) });
  assert.deepEqual(sdk.writes.map(write => write.table), ['sys_db_object', 'sys_dictionary', 'sys_dictionary', 'sys_dictionary', 'sys_choice', 'sys_choice', 'sys_dictionary']);
  assert.deepEqual(sdk.writes[0].data, { name: 'u_demo', label: 'Demo', super_class: TASK });
  assert.deepEqual(sdk.writes[1].data, { name: 'u_demo', element: 'u_size', internal_type: 'integer', column_label: 'Size' });
  assert.equal(sdk.writes[2].data.column_label, 'u_note');
  assert.deepEqual(sdk.writes[3].data, { name: 'u_demo', element: 'u_status', internal_type: 'choice', column_label: 'Status', choice: '1' });
  assert.deepEqual(sdk.writes.slice(4, 6).map(write => write.data), [
    { name: 'u_demo', element: 'u_status', value: 'new', label: 'new', language: 'en', sequence: '10' },
    { name: 'u_demo', element: 'u_status', value: 'done', label: 'Done', language: 'en', sequence: '20' },
  ]);
  assert.deepEqual(sdk.writes[6].data, { name: 'u_demo', element: 'u_owner', internal_type: 'reference', column_label: 'Owner', reference: 'sys_user', mandatory: true });
  // Every record made is read back by its sys_id.
  assert.equal(sdk.calls.filter(call => call.method === 'get').length, 7);
  assert.equal(data.verified, true);
  assert.equal(data.written.length, 7);
  assert.equal(data.columns.length, 4);
  assert.equal(meta.summary, 'Created table u_demo with 4 column(s) and 2 choice(s); every record read back');
  assert.equal(process.exitCode, exitCode);
});

test('rejected input reads and writes nothing', async () => {
  const cases = [
    { field: ['name=U-Demo'] },
    { field: ['label=Demo'] },
    { field: ['name=u_demo'], column: ['u_size'] },
    { field: ['name=u_demo'], column: ['u size:string'] },
    { field: ['name=u_demo'], column: ['u_a:string', 'u_a:integer'] },
    { field: ['name=u_demo'], column: ['u_owner:reference:Owner'] },
    { field: ['name=u_demo', 'columns=u_a'] },
    { field: ['name=u_demo'], extends: 'Task Table' },
    { data: JSON.stringify({ name: 'u_demo', columns: [{ name: 'u_a' }] }) },
    { data: JSON.stringify({ name: 'u_demo', columns: [{ name: 'u_a', type: 'string', element: 'u_b' }] }) },
    { data: JSON.stringify({ name: 'u_demo', columns: [{ name: 'u_a', type: 'string', max_length: { value: 1 } }] }) },
    { data: JSON.stringify({ name: 'u_demo', columns: [{ name: 'u_a', type: 'choice', choices: 'a,b' }] }) },
    { data: JSON.stringify({ name: 'u_demo', columns: [{ name: 'u_a', type: 'choice', choices: ['a', 'a'] }] }) },
    { data: JSON.stringify({ name: 'u_demo', columns: [{ name: 'u_a', type: 'reference', reference: 'sys user' }] }) },
  ];
  for (const argv of cases) {
    const sdk = fakeSdk();
    await assert.rejects(run(sdk, argv), undefined, JSON.stringify(argv));
    assert.equal(sdk.calls.length, 0, JSON.stringify(argv));
  }
});

test('what the instance rules out is refused before the first write', async () => {
  const cases = [
    [{ field: ['name=task'] }, /Table task already exists/],
    [{ field: ['name=u_demo'], column: ['u_a:strng'] }, /Unknown column type strng/],
    [{ field: ['name=u_demo'], extends: 'u_nope' }, /Parent table u_nope was not found/],
    [{ field: ['name=u_demo'], extends: 'sys_user' }, /sys_user is not extendable/],
    [{ data: JSON.stringify({ name: 'u_demo', columns: [{ name: 'u_a', type: 'reference', reference: 'u_nope' }] }) }, /u_a references u_nope, which was not found/],
  ];
  for (const [argv, message] of cases) {
    const sdk = fakeSdk();
    await assert.rejects(run(sdk, argv), message);
    assert.equal(sdk.writes.length, 0, JSON.stringify(argv));
  }
});

test('a name outside the verified scope\'s prefix is refused before the first write', async () => {
  const sdk = fakeSdk();
  await assert.rejects(run(sdk, { field: ['name=u_demo'] }, { mutationContext: { verified: true, scope: 'x_acme_app', application_id: id('c') } }), /must start with x_acme_app_/);
  await assert.rejects(run(sdk, { field: ['name=x_acme_app_demo'] }, { mutationContext: { verified: true, scope: 'global', application_id: 'global' } }), /must start with u_/);
  await assert.rejects(run(sdk, { field: ['name=u_demo'], column: ['status:string'] }, { mutationContext: { verified: true, scope: 'global', application_id: 'global' } }), /Column status must start with u_/);
  assert.equal(sdk.writes.length, 0);
});

test('--dry-run checks against the instance and writes nothing', async () => {
  const sdk = fakeSdk();
  const { data, meta } = await run(sdk, { field: ['name=u_demo'], column: ['u_size:integer:Size'], 'dry-run': true, dryRun: true });
  assert.equal(sdk.writes.length, 0);
  assert.equal(data.dry_run, true);
  assert.deepEqual(data.table, { name: 'u_demo' });
  assert.equal(data.columns[0].element, 'u_size');
  assert.match(meta.summary, /^Dry run: would create table u_demo with 1 column\(s\)/);
});

test('a failed insert reports every record made, stops, and exits nonzero', async () => {
  const sdk = fakeSdk({ failOn: (table, data) => table === 'sys_dictionary' && data.element === 'u_b' });
  const { data, meta } = await run(sdk, { field: ['name=u_demo'], column: ['u_a:string', 'u_b:string', 'u_c:string'] });
  assert.deepEqual(sdk.writes.map(write => write.data.element ?? write.data.name), ['u_demo', 'u_a', 'u_b']);
  assert.deepEqual(data.written.map(record => record.table), ['sys_db_object', 'sys_dictionary']);
  assert.equal(data.verified, false);
  assert.match(data.error, /sys_dictionary insert denied/);
  assert.match(meta.summary, /^Create incomplete or unverified: 2 record\(s\) made/);
  assert.equal(process.exitCode, 1);
});

test('a record the instance stored differently is reported and exits nonzero', async () => {
  const sdk = fakeSdk({ rename: true });
  const { data } = await run(sdk, { field: ['name=u_demo'], column: ['a:string'] });
  assert.equal(data.verified, false);
  assert.deepEqual(data.mismatches, [{ table: 'sys_dictionary', sys_id: data.written[1].sys_id, field: 'element', sent: 'a', stored: 'u_a' }]);
  assert.equal(process.exitCode, 1);
});

test('a column may reference the table it is created on', async () => {
  const sdk = fakeSdk();
  const { data } = await run(sdk, { data: JSON.stringify({ name: 'u_demo', columns: [{ name: 'u_parent', type: 'reference', reference: 'u_demo' }] }) });
  assert.equal(data.verified, true);
  assert.equal(sdk.writes[1].data.reference, 'u_demo');
});
