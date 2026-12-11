import test from 'node:test';
import assert from 'node:assert/strict';
import { notificationsCmd } from '../src/commands/notifications.js';
import { buildCLI } from '../src/cli.js';
import { isMutationCommand } from '../src/mutations.js';
import { needsMutationContext } from '../src/mutation-context.js';

const id = n => String(n).padStart(32, '0');
const TASK = id(1), INCIDENT = id(2), USER = id(30), GROUP = id(40), TEMPLATE = id(50), NEW = id(99);
const dictionary = [
  { name: 'task', element: 'assigned_to', internal_type: 'reference', reference: 'sys_user' },
  { name: 'task', element: 'assignment_group', internal_type: 'reference', reference: 'sys_user_group' },
  { name: 'task', element: 'watch_list', internal_type: 'glide_list', reference: 'sys_user' },
  { name: 'task', element: 'short_description', internal_type: 'string', reference: '' },
  { name: 'task', element: 'location', internal_type: 'reference', reference: 'cmn_location' },
  { name: 'task', element: 'priority', internal_type: 'integer', reference: '' },
  { name: 'incident', element: 'caller_id', internal_type: 'reference', reference: 'sys_user' },
].map((row, i) => ({ sys_id: id(100 + i), ...row }));

function rowsFor(table, query) {
  const eq = (field, rows) => rows.filter(row => query === `${field}=${row[field]}`);
  if (table === 'sys_db_object') return eq('name', [{ sys_id: INCIDENT, name: 'incident', super_class: TASK }, { sys_id: TASK, name: 'task', super_class: '' }])
    .concat(eq('sys_id', [{ sys_id: INCIDENT, name: 'incident', super_class: TASK }, { sys_id: TASK, name: 'task', super_class: '' }]));
  if (table === 'sys_dictionary') return dictionary;
  if (table === 'sysevent_register') return eq('event_name', [{ sys_id: id(60), event_name: 'incident.assigned', table: 'incident' }, { sys_id: id(61), event_name: 'problem.assigned', table: 'problem' }]);
  if (table === 'sys_user') return eq('user_name', [{ sys_id: USER, user_name: 'abel.tuter' }]).concat(eq('sys_id', [{ sys_id: USER, user_name: 'abel.tuter' }]));
  if (table === 'sys_user_group') return eq('name', [{ sys_id: GROUP, name: 'Service Desk' }]);
  if (table === 'sysevent_email_template') return eq('name', [{ sys_id: TEMPLATE, name: 'Branded', collection: 'task' }, { sys_id: id(51), name: 'Problem only', collection: 'problem' }]);
  return [];
}

function fixture() {
  const commands = [];
  notificationsCmd(fn => fn).builder({ command(c) { commands.push(c); return this; } });
  const handler = commands.find(c => c.command.startsWith('create')).handler;
  const writes = [];
  let stored = null, data, meta = {};
  const list = async (table, params, opts = {}) => {
    if (table === 'sysevent_email_action') return stored && params.get('sysparm_query') === `sys_id=${NEW}` ? [stored] : [];
    const rows = rowsFor(table, params.get('sysparm_query'));
    if (opts.responseMetadata) opts.responseMetadata.total = rows.length;
    return rows;
  };
  const app = {
    requireInstance() {},
    getEffectiveInstance: () => 'https://fixture.invalid',
    sdk: {
      list, listStrict: list,
      create: async (table, body) => { writes.push({ table, body }); stored = { sys_id: NEW, ...Object.fromEntries(Object.entries(body).map(([k, v]) => [k, String(v)])) }; return stored; },
      update: async () => assert.fail('create must not update'),
      delete: async () => assert.fail('create must not delete'),
    },
    ok(value, options = {}) { data = value; meta = options; },
  };
  return { writes, app, setStored: fn => { const create = app.sdk.create; app.sdk.create = async (...args) => fn(await create(...args)); }, get data() { return data; }, get summary() { return meta.summary; },
    run: args => handler({ name: 'Assigned to me', table: 'incident', users: undefined, ...args }, app) };
}

const base = { on: 'insert,update', condition: 'priority=1', fields: 'assigned_to', subject: 'Incident ${number}', body: '<p>${short_description}</p>' };

test('create and its --dry-run are declared: create needs capture context, a dry run is a read', () => {
  buildCLI();
  assert.equal(isMutationCommand({ _: ['notifications', 'create', 'x'] }), true);
  assert.equal(isMutationCommand({ _: ['notifications', 'create', 'x'], 'dry-run': true }), false);
  assert.equal(needsMutationContext({ _: ['notifications', 'create', 'x'] }), true);
  assert.equal(needsMutationContext({ _: ['notifications', 'create', 'x'], 'dry-run': true }), false);
  assert.equal(needsMutationContext({ _: ['notifications', 'preview', 'x'] }), false);
});

test('create writes an inactive record-triggered notification and reads it back', async () => {
  const f = fixture();
  await f.run({ ...base, users: 'abel.tuter', groups: 'Service Desk', fields: 'assigned_to,watch_list,caller_id' });
  assert.equal(f.writes.length, 1);
  assert.equal(f.writes[0].table, 'sysevent_email_action');
  assert.deepEqual(f.writes[0].body, {
    name: 'Assigned to me', collection: 'incident', active: false, generation_type: 'engine', action_insert: true, action_update: true,
    condition: 'priority=1', recipient_users: USER, recipient_groups: GROUP, recipient_fields: 'assigned_to,watch_list,caller_id',
    subject: 'Incident ${number}', message_html: '<p>${short_description}</p>',
  });
  assert.equal(f.data.sys_id, NEW);
  assert.equal(f.data.verified, true);
  assert.match(f.summary, /inactive/);
});

test('--active and an event trigger with a template are written as given', async () => {
  const f = fixture();
  await f.run({ event: 'incident.assigned', fields: 'assigned_to', template: 'Branded', active: true });
  assert.deepEqual(f.writes[0].body, {
    name: 'Assigned to me', collection: 'incident', active: true, generation_type: 'event', event_name: 'incident.assigned',
    action_insert: false, action_update: false, recipient_fields: 'assigned_to', template: TEMPLATE,
  });
});

test('--dry-run validates everything and writes nothing', async () => {
  const f = fixture();
  await f.run({ ...base, 'dry-run': true });
  assert.equal(f.writes.length, 0);
  assert.equal(f.data.dry_run, true);
  assert.equal(f.data.write.active, false);
});

test('rejected input writes nothing', async () => {
  const cases = [
    [{ ...base, name: ' ' }, /name/],
    [{ ...base, table: 'bad table' }, /table/i],
    [{ ...base, table: 'no_such_table' }, /no_such_table/],
    [{ ...base, on: undefined }, /--event or --on/],
    [{ ...base, event: 'incident.assigned' }, /--event or --on/],
    [{ ...base, on: 'delete' }, /--on/],
    [{ ...base, on: undefined, event: 'no.such.event' }, /registered event not found: no.such.event/],
    [{ ...base, on: undefined, event: 'problem.assigned' }, /problem/],
    [{ ...base, condition: 'no_such_field=1' }, /no_such_field/],
    [{ ...base, fields: undefined }, /recipient/],
    [{ ...base, fields: 'short_description' }, /short_description/],
    [{ ...base, fields: 'location' }, /location/],
    [{ ...base, fields: 'assigned_to.manager' }, /dot-walk/],
    // Lookups name no --identifier-field: create has no such flag.
    [{ ...base, users: 'nobody' }, { message: 'user not found: nobody', hint: 'No accessible record matched. Check the table/ACLs, or supply the exact user_name or a full sys_id. To find a user_name from a full name, run: jsn users list --query nameLIKEnobody' }],
    [{ ...base, groups: 'No Group' }, { message: 'group not found: No Group', hint: 'No accessible record matched. Check the table/ACLs, or supply the exact name or a full sys_id.' }],
    [{ ...base, subject: undefined }, /--subject/],
    [{ ...base, body: undefined }, /--body/],
    [{ ...base, template: 'Branded' }, /--template/],
    [{ ...base, subject: undefined, body: undefined, template: 'Missing' }, /Missing/],
    [{ ...base, subject: undefined, body: undefined, template: 'Problem only' }, /problem/],
  ];
  for (const [args, message] of cases) {
    const f = fixture();
    await assert.rejects(f.run(args), message, JSON.stringify(args));
    assert.equal(f.writes.length, 0, JSON.stringify(args));
  }
});

test('a write the read-back cannot confirm exits nonzero after one write', async () => {
  const noId = fixture();
  noId.setStored(() => ({}));
  await assert.rejects(noId.run(base), /no sys_id/);
  assert.equal(noId.writes.length, 1);
  const drifted = fixture();
  drifted.setStored(row => Object.assign(row, { active: 'true' }));
  await assert.rejects(drifted.run(base), /verification failed.*active/);
  assert.equal(drifted.writes.length, 1);
});

test('the event name is written as registered, whatever case was typed', async () => {
  const f = fixture();
  f.app.sdk.list = (orig => async (table, params, opts) => table === 'sysevent_register' && params.get('sysparm_query') === 'event_name=Incident.Assigned'
    ? [{ sys_id: id(60), event_name: 'incident.assigned', table: 'incident' }] : orig(table, params, opts))(f.app.sdk.list);
  await f.run({ event: 'Incident.Assigned', fields: 'assigned_to', subject: 's', body: 'b' });
  assert.equal(f.writes[0].body.event_name, 'incident.assigned');
});
