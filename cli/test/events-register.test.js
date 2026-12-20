import { test } from 'node:test';
import assert from 'node:assert/strict';
import { needsMutationContext } from '../src/mutation-context.js';
import { createYamlWorkflowMock, json } from './helpers/yaml-workflow-mock.js';

const id = c => c.repeat(32);
const INTENT = ['--expect-scope', 'global', '--expect-update-set', 'Fixture Set'];
const PATH = '/api/now/table/sysevent_register';
const tables = () => ({
  sys_db_object: [{ sys_id: id('1'), name: 'u_order', super_class: '', sys_scope: 'global' }],
  sysevent_queue: [],
  sysevent_register: [{ sys_id: id('3'), event_name: 'order.taken', table: 'u_order' }],
});

let mock;
// The platform stamps the scope on a new row; the mock does not. keep() is what the instance stores.
const fixture = (t, { scope = 'global', scopeName = 'global', keep = row => row } = {}) => createYamlWorkflowMock(t, { context: { scope, scopeName }, tables: tables(), route: req => {
  if (req.pathname.endsWith('/sys_db_object') && req.query === 'name=nope') return json({ result: [] });
  if (req.method !== 'POST' || req.pathname !== PATH) return undefined;
  const row = keep({ ...req.json(), sys_id: id('4'), sys_scope: scope });
  mock.add('sysevent_register', row);
  return json({ result: row }, { status: 201 });
} }).then(created => (mock = created));

test('events register previews, then writes one registration in the intended context and reads it back', async t => {
  await fixture(t);
  const args = ['events', 'register', 'order.sent', '--table', 'u_order', '--fired-by', 'Order sent', '--queue', 'x_other.orders_1'];

  const preview = await mock.run([...args, ...INTENT]);
  assert.equal(preview.exit, 0, preview.stdout + preview.stderr);
  assert.equal(preview.data.dry_run, true);
  assert.match(preview.data.notes.join(), /No sysevent_queue record names the queue x_other\.orders_1/);
  assert.equal(preview.data.rerun, `jsn events register order.sent --table u_order --fired-by 'Order sent' --queue x_other.orders_1 --expect-scope global --expect-update-set 'Fixture Set' --yes --profile fixture`);
  assert.equal(mock.writes().length, 0);

  mock.add('sysevent_queue', { sys_id: id('5'), queue: 'x_other.orders_1' });
  const made = await mock.run([...args, '--yes', ...INTENT]);
  assert.equal(made.exit, 0, made.stdout + made.stderr);
  assert.deepEqual(made.data.notes, []);
  assert.deepEqual(mock.writes().map(r => [r.method, r.pathname, r.json()]), [['POST', PATH, { event_name: 'order.sent', table: 'u_order', queue: 'x_other.orders_1', fired_by: 'Order sent' }]]);
  assert.equal(made.data.event.sys_id, id('4'));

  // Without the intended scope and update set it is refused; raising an event still needs neither.
  const bare = await mock.run(['events', 'register', 'order.late', '--table', 'u_order', '--yes']);
  assert.notEqual(bare.exit, 0);
  assert.equal(mock.writes().length, 1);
  assert.deepEqual(['register', 'fire', 'reprocess'].map(sub => needsMutationContext({ _: ['events', sub] })), [true, false, false]);

  // A scoped app's event is <scope>.<suffix>, and may be about a table of another scope.
  await fixture(t, { scope: id('9'), scopeName: 'x_other' });
  const scoped = name => mock.run(['events', 'register', name, '--table', 'u_order', '--yes', '--expect-scope', id('9'), '--expect-update-set', 'Fixture Set']);
  const unprefixed = await scoped('order.sent');
  assert.notEqual(unprefixed.exit, 0);
  assert.match(unprefixed.stdout, /named x_other\.<name>, not order\.sent.*Use x_other\.order\.sent/);
  assert.equal(mock.writes().length, 0);
  const inApp = await scoped('x_other.order.sent');
  assert.equal(inApp.exit, 0, inApp.stdout + inApp.stderr);
  assert.deepEqual(mock.writes()[0].json(), { event_name: 'x_other.order.sent', suffix: 'order.sent', table: 'u_order' });
});

test('events register refuses a bad name, table or queue before any write, and fails when the saved row differs', async t => {
  let change = { table: '' };
  await fixture(t, { keep: row => ({ ...row, ...change }) });
  const refused = async (args, reason) => {
    const out = await mock.run(['events', 'register', ...args, '--yes', ...INTENT]);
    assert.notEqual(out.exit, 0, args.join(' '));
    assert.match(out.stdout, reason);
    assert.equal(mock.writes().length, 0, args.join(' '));
  };
  await refused(['order.taken', '--table', 'u_order'], /order\.taken is already registered, for u_order \(sysevent_register 3{32}\)/);
  await refused(['order sent', '--table', 'u_order'], /An event name holds/);
  await refused(['x'.repeat(41), '--table', 'u_order'], /41 characters; an event name holds 40/);
  await refused(['order.sent', '--table', 'u_order^active=true'], /--table must be one table name/);
  await refused(['order.sent', '--table', 'nope'], /No table named nope/);
  await refused(['order.sent', '--table', 'u_order', '--queue', 'My Queue'], /--queue holds up to 40 lowercase/);
  await refused(['order.sent', '--table', 'u_order', '--queue', 'q'.repeat(41)], /--queue holds up to 40/);
  await refused(['order.sent', '--table', 'u_order', '--description', 'x'.repeat(101)], /--description must be 1 to 100/);

  const save = () => mock.run(['events', 'register', 'order.sent', '--table', 'u_order', '--yes', ...INTENT]);
  const differs = await save();
  assert.equal(differs.exit, 1);
  assert.match(differs.stdout, /order\.sent was registered \(sysevent_register 4{32}\) but reads back different table/);
  mock.table('sysevent_register').length = 1;
  change = { sys_scope: id('9') };
  const elsewhere = await save();
  assert.equal(elsewhere.exit, 1);
  assert.match(elsewhere.stdout, /but not in global: its scope reads back 9{32}/);
});
