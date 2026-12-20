import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import process from 'node:process';
import { tablesCmd } from '../src/commands/_simple.js';

const id = character => character.repeat(32);
const TASK = id('a');
const ITIL = id('c');
const OPERATIONS = ['create', 'read', 'write', 'delete'];

// A Table API stand-in. Creates land in `tables`, so the read-back sees them. A sys_db_object insert keeps its
// label with each word capitalised when it is the table's name in other capitals, as the platform does, and one with
// create_access_controls true gets the four table ACLs for its user_role, as the platform's business rule writes them.
function fakeSdk({ platformAcls = true, roles = [{ sys_id: ITIL, name: 'itil' }], aclReadError, stored = () => ({}) } = {}) {
  const tables = {
    sys_db_object: [{ sys_id: TASK, name: 'task', is_extendable: 'true' }],
    sys_glide_object: ['string', 'integer', 'glide_date', 'glide_date_time', 'date', 'datetime'].map(name => ({ name })),
    sys_user_role: [...roles],
    sys_security_acl: [], sys_security_acl_role: [], sys_dictionary: [], sys_choice: [],
  };
  const calls = [];
  let next = 0;
  const newId = () => (++next).toString(16).padStart(32, '0');
  const matches = (row, clause) => {
    const [, field, op, value] = clause.match(/^(\w+?)(IN|=)(.*)$/);
    return op === 'IN' ? value.split(',').includes(row[field]) : row[field] === value;
  };
  return { calls, tables,
    writes: () => calls.filter(call => call.method === 'create'),
    async listStrict(table, params) {
      const query = params.get('sysparm_query');
      calls.push({ method: 'list', table, query });
      if (table === 'sys_security_acl' && aclReadError) throw new Error(aclReadError);
      return tables[table].filter(row => query.split('^OR').some(part => part.split('^').every(clause => matches(row, clause))));
    },
    async get(table, sysId) {
      calls.push({ method: 'get', table, sysId });
      return tables[table].find(row => row.sys_id === sysId) || null;
    },
    async create(table, data) {
      calls.push({ method: 'create', table, data: { ...data } });
      const row = { ...data, ...(table === 'sys_db_object' && data.label?.toLowerCase() === data.name.replace(/^u_/, '').replaceAll('_', ' ') ? { label: data.label.replace(/\b[a-z]/g, letter => letter.toUpperCase()) } : {}), ...stored(table), sys_id: newId(), sys_scope: 'global' };
      tables[table].push(row);
      if (table === 'sys_db_object' && data.create_access_controls === 'true' && data.user_role && platformAcls) {
        for (const operation of OPERATIONS) {
          const acl = { sys_id: newId(), name: data.name, operation, type: 'record', active: 'true' };
          tables.sys_security_acl.push(acl);
          tables.sys_security_acl_role.push({ sys_id: newId(), sys_security_acl: acl.sys_id, sys_user_role: data.user_role });
        }
      }
      return row;
    },
  };
}

const registered = new Map();
const fake = new Proxy({}, { get: (target, key) => key === 'command' ? def => { registered.set(def.command, def); return fake; } : () => fake });
tablesCmd(fn => fn).builder(fake);
const handler = registered.get('create').handler;

async function run(sdk, argv, { context = { verified: true, scope: 'global', application_id: 'global' }, format = 'json' } = {}) {
  const out = {};
  await handler({ _: ['tables', 'create'], ...argv }, { sdk, mutationContext: context, requireInstance() {}, getEffectiveInstance: () => 'https://example.service-now.com',
    output: { getFormat: () => format }, ok(data, meta) { Object.assign(out, { data, meta }); } });
  return out;
}

const exitCode = process.exitCode;
afterEach(() => { process.exitCode = exitCode; });

test('--role with a new name makes the role, writes user_role and create_access_controls, and reads back the four ACLs', async () => {
  const sdk = fakeSdk();
  const { data, meta } = await run(sdk, { field: ['name=u_demo', 'label=demo'], extends: 'task', column: ['u_size:integer:Size'], role: 'u_demo_user' });
  const writes = sdk.writes();
  assert.deepEqual(writes.map(call => call.table), ['sys_user_role', 'sys_db_object', 'sys_dictionary']);
  assert.deepEqual(writes[0].data, { name: 'u_demo_user' });
  const role = sdk.tables.sys_user_role.find(row => row.name === 'u_demo_user');
  assert.equal(writes[1].data.user_role, role.sys_id);
  assert.equal(writes[1].data.create_access_controls, 'true');
  assert.deepEqual(data.role, { name: 'u_demo_user', sys_id: role.sys_id, created: true });
  assert.deepEqual(data.access_controls.map(acl => acl.operation).sort(), [...OPERATIONS].sort());
  assert.ok(data.access_controls.every(acl => acl.active === 'true' && acl.roles.length === 1 && acl.roles[0] === role.sys_id));
  assert.equal(data.sys_id, writes[1] && sdk.tables.sys_db_object.find(row => row.name === 'u_demo').sys_id);
  assert.equal(data.verified, true);
  assert.equal(meta.meta, undefined);
  assert.match(meta.summary, /^Created table u_demo with 1 column\(s\) and 0 choice\(s\), and role u_demo_user with create, read, write and delete ACLs; every record read back$/);
  assert.ok(meta.breadcrumbs.some(crumb => crumb.cmd === 'jsn grouproles add --group <group> --role u_demo_user'));
  assert.equal(process.exitCode, exitCode);

  // Only the case of the table's own label may differ.
  for (const [table, field, sent, stored] of [['sys_db_object', 'label', 'demo', 'Other'], ['sys_dictionary', 'column_label', 'Size', 'size']]) {
    const other = await run(fakeSdk({ stored: name => name === table ? { [field]: stored } : {} }), { field: ['name=u_demo', 'label=demo'], column: ['u_size:integer:Size'], role: 'itil' });
    assert.deepEqual([other.data.verified, other.data.mismatches.map(item => [item.table, item.field, item.sent, item.stored]), process.exitCode], [false, [[table, field, sent, stored]], 1]);
  }
});

test('--role naming an existing role reuses it, and a dry run says what it would do and writes nothing', async () => {
  const sdk = fakeSdk();
  const dry = await run(sdk, { field: ['name=u_demo'], role: 'itil', dryRun: true });
  assert.equal(sdk.writes().length, 0);
  assert.deepEqual(dry.data.role, { name: 'itil', sys_id: ITIL, created: false });
  assert.match(dry.meta.summary, /^Dry run: would create table u_demo with 0 column\(s\) and 0 choice\(s\), with create, read, write and delete ACLs for existing role itil; nothing written$/);

  const { data } = await run(sdk, { field: ['name=u_demo'], role: 'itil' });
  assert.deepEqual(sdk.writes().map(call => call.table), ['sys_db_object']);
  assert.equal(sdk.writes()[0].data.user_role, ITIL);
  assert.equal(data.verified, true);
  assert.deepEqual(data.role, { name: 'itil', sys_id: ITIL, created: false });
});

test('without --role the table is made, and the output says plainly it has no ACLs of its own', async () => {
  const sdk = fakeSdk();
  const { data, meta } = await run(sdk, { field: ['name=u_demo'], extends: 'task' }, { format: 'styled' });
  assert.deepEqual(sdk.writes().map(call => call.table), ['sys_db_object']);
  assert.ok(sdk.calls.some(call => call.method === 'list' && call.table === 'sys_security_acl' && call.query === 'name=u_demo^type=record'));
  assert.deepEqual(data.access_controls, []);
  assert.equal(data.verified, true);
  const warning = 'u_demo has no ACLs of its own, so only admin can read or change its records, beyond what the ACLs on task allow. jsn tables create --role <name> has the platform make create, read, write and delete ACLs for a role, as the New Table form does.';
  assert.deepEqual(meta.meta.warnings, [warning]);
  assert.match(data._formatted, /Access: no ACLs of its own/);
  assert.equal(process.exitCode, exitCode);

  const dry = await run(fakeSdk(), { field: ['name=u_other'], dryRun: true });
  assert.deepEqual(dry.meta.meta.warnings, ['u_other would have no ACLs of its own, so only admin could read or change its records. jsn tables create --role <name> has the platform make create, read, write and delete ACLs for a role, as the New Table form does.']);

  // Setting the two fields by hand is the platform's own route to the ACLs, so it gets no warning.
  const manual = await run(fakeSdk(), { field: ['name=u_other', 'create_access_controls=true', `user_role=${ITIL}`], dryRun: true }, { format: 'styled' });
  assert.equal(manual.meta.meta, undefined);
  assert.match(manual.data._formatted, /Access: create_access_controls is true, so the platform writes ACLs for user_role/);
});

test('when the platform writes no ACLs for the role, the create is reported unverified and exits 1', async () => {
  const sdk = fakeSdk({ platformAcls: false });
  const { data, meta } = await run(sdk, { field: ['name=u_demo'], role: 'u_demo_user' });
  assert.deepEqual(sdk.writes().map(call => call.table), ['sys_user_role', 'sys_db_object']);
  assert.equal(data.verified, false);
  assert.deepEqual(data.missing_acls, OPERATIONS);
  assert.match(meta.summary, /^Create incomplete or unverified: 2 record\(s\) made; no create, read, write or delete ACL for role u_demo_user was found$/);
  assert.equal(process.exitCode, 1);
});

test('an ACL read that fails, or a role row with no sys_id, is never reported as success', async () => {
  const failed = await run(fakeSdk({ aclReadError: 'HTTP 403 Forbidden' }), { field: ['name=u_demo'], role: 'u_demo_user' }, { format: 'styled' });
  assert.equal(failed.data.verified, false);
  assert.equal(failed.data.access_error, 'HTTP 403 Forbidden');
  assert.match(failed.meta.summary, /^Create incomplete or unverified: 2 record\(s\) made; ACLs could not be read back: HTTP 403 Forbidden$/);
  assert.match(failed.data._formatted, /Access: role u_demo_user \(new\); ACLs could not be read back/);
  assert.equal(process.exitCode, 1);
  process.exitCode = exitCode;

  const unread = await run(fakeSdk({ aclReadError: 'HTTP 500' }), { field: ['name=u_demo'] }, { format: 'styled' });
  assert.deepEqual(unread.meta.meta.warnings, ['Could not read back the ACLs on u_demo: HTTP 500']);
  assert.doesNotMatch(unread.data._formatted, /no ACLs of its own/);

  const blank = await run(fakeSdk({ roles: [{ sys_id: '', name: 'itil' }] }), { field: ['name=u_demo'], role: 'itil' });
  assert.equal(blank.data.verified, false);
  assert.equal(process.exitCode, 1);
});

test('date and datetime column types are stored and verified as glide_date and glide_date_time', async () => {
  const sdk = fakeSdk();
  const { data } = await run(sdk, { field: ['name=u_event'], column: ['u_day:date:Day', 'u_at:datetime:At'] });
  const dictionaries = sdk.writes().filter(call => call.table === 'sys_dictionary');
  assert.deepEqual(dictionaries.map(call => call.data.internal_type), ['glide_date', 'glide_date_time']);
  assert.deepEqual(data.columns.map(column => column.internal_type), ['glide_date', 'glide_date_time']);
  assert.equal(data.verified, true);
  assert.equal(process.exitCode, exitCode);
});

test('a bad --role is refused before any write', async () => {
  const cases = [
    [{ field: ['name=u_demo', 'user_role=itil'], role: 'itil' }, {}, /Give --role or user_role and create_access_controls in -f\/--data, not both\. No change was made\./],
    [{ field: ['name=u_demo'], role: 'has space' }, {}, /Role name "has space"/],
    [{ field: ['name=u_demo'], role: '' }, {}, /Role name ""/],
    [{ field: ['name=u_demo'], role: id('d') }, {}, new RegExp(`Role ${id('d')} was not found\\. No change was made\\.`)],
    [{ field: ['name=u_demo'], role: 'twin' }, { sdk: { roles: [{ sys_id: id('7'), name: 'twin' }, { sys_id: id('8'), name: 'twin' }] } }, /More than one role is named twin\. Give its sys_id\. No change was made\./],
    [{ field: ['name=x_app_demo'], role: 'demo_user' }, { context: { verified: true, scope: 'x_app', application_id: id('e') } }, /New role demo_user must start with x_app\., the prefix of the selected scope x_app\. No change was made\./],
  ];
  for (const [argv, options, message] of cases) {
    const sdk = fakeSdk(options.sdk);
    await assert.rejects(run(sdk, argv, options), message);
    assert.equal(sdk.writes().length, 0, `no write for ${JSON.stringify(argv)}`);
  }
});
