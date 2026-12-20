import { test } from 'node:test';
import assert from 'node:assert/strict';
import { needsMutationContext } from '../src/mutation-context.js';
import { createYamlWorkflowMock, json } from './helpers/yaml-workflow-mock.js';

const id = c => c.repeat(32);
const INTENT = ['--expect-scope', 'global', '--expect-update-set', 'Fixture Set'];
const PATH = '/api/now/table/sysevent_register';
const tables = () => ({
  sys_db_object: [{ sys_id: id('1'), name: 'u_order', super_class: '', sys_scope: 'global' }, { sys_id: id('2'), name: 'x_other_order', super_class: '', sys_scope: id('9') }],
  sysevent_register: [{ sys_id: id('3'), event_name: 'order.taken', table: 'u_order' }],
});

test('events register previews, then writes one registration in the intended context and reads it back', async t => {
  const mock = await createYamlWorkflowMock(t, { tables: tables() });
  const args = ['events', 'register', 'order.sent', '--table', 'u_order', '--fired-by', 'Order sent', '--queue', 'orders'];

  const preview = await mock.run([...args, ...INTENT]);
  assert.equal(preview.exit, 0, preview.stdout + preview.stderr);
  assert.equal(preview.data.dry_run, true);
  assert.equal(preview.data.rerun, `jsn events register order.sent --table u_order --fired-by 'Order sent' --queue orders --expect-scope global --expect-update-set 'Fixture Set' --yes --profile fixture`);
  assert.equal(mock.writes().length, 0);

  const made = await mock.run([...args, '--yes', ...INTENT]);
  assert.equal(made.exit, 0, made.stdout + made.stderr);
  assert.deepEqual(mock.writes().map(r => [r.method, r.pathname, r.json()]), [['POST', PATH, { event_name: 'order.sent', table: 'u_order', queue: 'orders', fired_by: 'Order sent' }]]);
  assert.equal(made.data.event.sys_id, mock.table('sysevent_register')[1].sys_id);

  // Without the intended scope and update set it is refused; raising an event still needs neither.
  const bare = await mock.run(['events', 'register', 'order.late', '--table', 'u_order', '--yes']);
  assert.notEqual(bare.exit, 0);
  assert.equal(mock.writes().length, 1);
  assert.deepEqual(['register', 'fire', 'reprocess'].map(sub => needsMutationContext({ _: ['events', sub] })), [true, false, false]);
});

test('events register refuses a taken name or a wrong table before any write, and fails when the saved row differs', async t => {
  const mock = await createYamlWorkflowMock(t, { tables: tables(), route: req => {
    if (req.method !== 'POST' || req.pathname !== PATH) return undefined;
    const row = { ...req.json(), sys_id: id('4'), table: '' };
    mock.add('sysevent_register', row);
    return json({ result: row }, { status: 201 });
  } });
  const refused = async (args, reason) => {
    const out = await mock.run(['events', 'register', ...args, '--yes', ...INTENT]);
    assert.notEqual(out.exit, 0, args.join(' '));
    assert.match(out.stdout, reason);
    assert.equal(mock.writes().length, 0, args.join(' '));
  };
  await refused(['order.taken', '--table', 'u_order'], /order\.taken is already registered, for u_order \(sysevent_register 3{32}\)/);
  await refused(['order sent', '--table', 'u_order'], /An event name holds/);
  await refused(['order.sent', '--table', 'u_order^active=true'], /--table must be one table name/);
  await refused(['order.sent', '--table', 'u_order', '--queue', 'My Queue'], /--queue holds lowercase/);
  await refused(['order.sent', '--table', 'u_order', '--description', 'x'.repeat(101)], /--description must be 1 to 100/);
  await refused(['order.sent', '--table', 'x_other_order'], /Table x_other_order scope/);

  const differs = await mock.run(['events', 'register', 'order.sent', '--table', 'u_order', '--yes', ...INTENT]);
  assert.equal(differs.exit, 1);
  assert.match(differs.stdout, /order\.sent was registered \(sysevent_register 4{32}\) but reads back different table/);

  // In a scoped app a name without the scope in front is allowed, and pointed out.
  const scoped = await createYamlWorkflowMock(t, { context: { scope: id('9'), scopeName: 'x_other' }, tables: tables() });
  const named = async name => (await scoped.run(['events', 'register', name, '--table', 'x_other_order', '--expect-scope', id('9'), '--expect-update-set', 'Fixture Set'])).data.notes;
  assert.match((await named('order.sent')).join(), /does not start with x_other\./);
  assert.deepEqual(await named('x_other.order.sent'), []);
});
