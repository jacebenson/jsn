import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createYamlWorkflowMock, failure, json } from './helpers/yaml-workflow-mock.js';

const id = c => c.repeat(32);
const INTENT = ['--expect-scope', 'global', '--expect-update-set', 'Fixture Set'];
const tables = () => ({
  sp_page: [{ sys_id: id('1'), id: 'acme-taken', title: 'Taken' }], sp_container: [], sp_row: [], sp_column: [], sp_instance: [],
  sp_widget: [{ sys_id: id('2'), id: 'acme-hello', name: 'Acme hello' }, { sys_id: id('3'), id: '', name: 'No id', data_table: 'sp_instance_link' }], sp_instance_link: [],
  // Reaching sys_metadata is what makes the capture guard apply to sp_page.
  sys_db_object: [{ sys_id: id('8'), name: 'sys_metadata', super_class: '' }, { sys_id: id('9'), name: 'sp_page', super_class: id('8') }],
  sys_user_role: [{ sys_id: id('4'), name: 'itil' }, { sys_id: id('5'), name: 'x_acme.agent' }],
});
const PAGE = ['sppages', 'create', '--id', 'acme-home', '--widget', 'acme-hello'];
const table = request => request.pathname.split('/').pop();

test('sppages create checks first, then writes the page, container, row, column and widget instance and reads them back', async t => {
  const mock = await createYamlWorkflowMock(t, { tables: tables() });
  const run = (...args) => mock.run([...args, ...INTENT]);

  const refuse = async (args, reason) => {
    const out = await run('sppages', 'create', ...args);
    assert.notEqual(out.exit, 0, args.join(' '));
    assert.match(out.stdout + out.stderr, reason);
    assert.equal(mock.writes().length, 0, args.join(' '));
  };
  await refuse(['--id', 'has space', '--widget', 'acme-hello'], /--id must be 1 to 40 characters/);
  await refuse(['--id', 'acme-taken', '--widget', 'acme-hello'], /1{32} already uses --id acme-taken.*Nothing was written/);
  await refuse(['--id', 'acme-home', '--widget', 'missing'], /No Service Portal widget has the id \\?"missing/);
  await refuse(['--id', 'acme-home', '--widget', 'a^ORid=b'], /--widget/);
  await refuse([...PAGE.slice(2), '--roles', 'itil,nobody'], /No role named nobody.*Nothing was written/);
  await refuse([...PAGE.slice(2), '--roles', ' , '], /--roles/);
  await refuse([...PAGE.slice(2), '--roles', `itil,${'x'.repeat(96)}`], /--roles is 101 characters; a page holds 100/);
  await refuse([...PAGE.slice(2), '--title', 'x'.repeat(101)], /--title must be 1 to 100/);

  // The dry run is a read: no intended context, and the selected one is left alone.
  const dry = await mock.run([...PAGE, '--roles', 'itil', '--dry-run']);
  assert.equal(dry.exit, 0, dry.stdout + dry.stderr);
  assert.equal(dry.data.dry_run, true);
  assert.notEqual((await mock.run(PAGE)).exit, 0, 'the write itself still needs the context');
  assert.equal(mock.writes().length, 0);

  const made = await run(...PAGE, '--title', 'Acme home', '--roles', 'itil, x_acme.agent');
  assert.equal(made.exit, 0, made.stdout + made.stderr);
  const [page, container, row, column, instance] = ['sp_page', 'sp_container', 'sp_row', 'sp_column', 'sp_instance'].map(name => mock.table(name).at(-1).sys_id);
  assert.deepEqual(mock.writes().map(r => [r.method, table(r), r.json()]), [
    ['POST', 'sp_page', { id: 'acme-home', title: 'Acme home', roles: 'itil,x_acme.agent' }],
    ['POST', 'sp_container', { sp_page: page, order: '1', width: 'container' }],
    ['POST', 'sp_row', { sp_container: container, order: '1' }],
    ['POST', 'sp_column', { sp_row: row, order: '1', size: '12' }],
    ['POST', 'sp_instance', { sp_column: column, sp_widget: id('2'), order: '1' }],
  ]);
  assert.equal(made.data.page.sys_id, page);
  assert.equal(made.data.instance, instance);

  // By sys_id a widget with no id works, and the title falls back to the id.
  const plain = await run('sppages', 'create', '--id', 'acme-two', '--widget', id('3'));
  assert.equal(plain.exit, 0, plain.stdout + plain.stderr);
  assert.deepEqual(mock.writes()[5].json(), { id: 'acme-two', title: 'acme-two' });
  assert.equal(table(mock.writes()[9]), 'sp_instance_link', 'the widget names its own instance table');
});

test('sppages create names every record a failed step leaves behind, and fails when a record reads back different', async t => {
  let broken = 'sp_column', reparent = false;
  const mock = await createYamlWorkflowMock(t, { tables: tables(), route: req => {
    if (req.method !== 'POST') return undefined;
    if (broken === 'empty') return json({ result: { id: 'acme-blank' } }, { status: 201 });
    if (table(req) === broken) return failure(403, 'ACL says no');
    if (table(req) !== 'sp_row' || !reparent) return undefined;
    const row = { ...req.json(), sys_id: id('6'), sp_container: id('7') };
    mock.add('sp_row', row);
    return json({ result: row }, { status: 201 });
  } });
  const partial = await mock.run([...PAGE, ...INTENT]);
  assert.equal(partial.exit, 1);
  assert.equal(partial.ok, false);
  const [page, container, row] = ['sp_page', 'sp_container', 'sp_row'].map(name => mock.table(name).at(-1).sys_id);
  assert.match(partial.stdout, new RegExp(`Page acme-home is only partly created: the column failed.*Created: sp_page ${page}, sp_container ${container}, sp_row ${row}\\..*records delete --table sp_page --sys-id ${page}`));
  assert.equal(mock.writes().length, 4, 'nothing is written after the failed step');

  broken = 'sp_page';
  const none = await mock.run(['sppages', 'create', '--id', 'acme-none', '--widget', 'acme-hello', ...INTENT]);
  assert.equal(none.exit, 1);
  assert.match(none.stdout, /ACL says no/);
  assert.doesNotMatch(none.stdout, /partly created/);

  broken = 'empty';
  const unnamed = await mock.run(['sppages', 'create', '--id', 'acme-blank', '--widget', 'acme-hello', ...INTENT]);
  assert.equal(unnamed.exit, 1);
  assert.match(unnamed.stdout, /no sys_id; check jsn sppages show acme-blank/);

  // The instance accepts every step but keeps the row on another container.
  broken = '';
  reparent = true;
  const differs = await mock.run(['sppages', 'create', '--id', 'acme-three', '--widget', 'acme-hello', ...INTENT]);
  assert.equal(differs.exit, 1);
  assert.match(differs.stdout, /Page acme-three was created.*but the row reads back different sp_container/);
});
