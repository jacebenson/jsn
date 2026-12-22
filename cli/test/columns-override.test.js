import { test } from 'node:test';
import assert from 'node:assert/strict';
import { formatColumnOverride } from '../src/column-override.js';
import { createYamlWorkflowMock, json } from './helpers/yaml-workflow-mock.js';

const id = c => c.repeat(32);
const INTENT = ['--expect-scope', 'global', '--expect-update-set', 'Fixture Set'];
const FILES = '/api/now/table/sys_dictionary_override';
const column = (sysId, name, element, extra = {}) => ({ sys_id: sysId, name, element, internal_type: 'string', default_value: '', mandatory: 'false', attributes: '', reference: '', reference_qual: '', ...extra });
// u_van extends u_vehicle extends u_asset. u_asset holds u_state, u_cost and u_owner; u_vehicle overrides u_state and holds u_plate.
const tables = () => ({
  sys_db_object: [
    { sys_id: id('1'), name: 'sys_metadata', super_class: '', sys_scope: 'global' },
    { sys_id: id('2'), name: 'sys_dictionary', super_class: id('1'), sys_scope: 'global' },
    { sys_id: id('3'), name: 'u_asset', super_class: '', sys_scope: 'global' },
    { sys_id: id('4'), name: 'u_vehicle', super_class: id('3'), sys_scope: 'global' },
    { sys_id: id('5'), name: 'u_van', super_class: id('4'), sys_scope: 'global' },
    { sys_id: id('6'), name: 'x_app_van', super_class: id('4'), sys_scope: id('9') },
  ],
  sys_dictionary: [
    column(id('a'), 'u_asset', 'u_state', { default_value: 'requested' }), column(id('b'), 'u_asset', 'u_cost'),
    column(id('c'), 'u_asset', 'u_owner', { internal_type: 'reference', reference: 'sys_user', use_reference_qualifier: 'simple', reference_qual_condition: 'active=true', reference_qual: 'stale' }), column(id('d'), 'u_vehicle', 'u_plate'),
    column(id('0'), 'u_vehicle', 'u_owner', { internal_type: 'reference', reference: 'sys_user', use_reference_qualifier: 'simple', reference_qual_condition: 'vip=true', attributes: 'own=1' }), // CMDB classes keep a copy like this; u_asset is still the base
  ],
  sys_dictionary_override: [{ sys_id: id('e'), sys_scope: 'global', name: 'u_vehicle', element: 'u_state', base_table: 'u_asset', default_value: 'parked', default_value_override: 'true', mandatory: 'false', mandatory_override: 'false' }],
});

test('columns override works out the base table, previews first and adds to an existing override, and refuses what cannot work before any write or fails when the saved record differs', async t => {
  const mock = await createYamlWorkflowMock(t, { tables: tables() });
  const run = (...args) => mock.run(['columns', 'override', ...args, ...INTENT]);

  const preview = await run('u_van.u_state', '--default', 'awaiting_keys');
  assert.equal(preview.exit, 0, preview.stdout + preview.stderr);
  assert.equal(mock.writes().length, 0);
  assert.equal(preview.data.dry_run, true);
  assert.equal(preview.data.action, 'create');
  assert.equal(preview.data.column.base_table, 'u_asset');
  // The value in force today is the parent's override, not the dictionary entry's.
  assert.deepEqual(preview.data.changes, [{ field: 'default_value', inherited: 'parked', inherited_from: 'u_vehicle', from: null, to: 'awaiting_keys' }]);
  assert.equal(preview.data.rerun, `jsn columns override u_van.u_state --default awaiting_keys --expect-scope global --expect-update-set 'Fixture Set' --yes --profile fixture`);

  // With no override above, the nearest copy of the column counts, and a simple qualifier is not in reference_qual.
  const owner = await run('u_van.u_owner', '--reference-qual', 'x=1', '--attributes', 'y=1');
  assert.equal(owner.data.column.base_table, 'u_asset');
  assert.deepEqual(owner.data.changes.map(c => [c.inherited, c.inherited_from]), [['vip=true', 'u_vehicle'], ['own=1', 'u_vehicle']]);
  assert.match(formatColumnOverride(owner.data), /These attributes replace every attribute the column inherits\./);
  // Blank attributes leave the inherited ones in force: the reply says so for a blank value given, and looks past a blank one above.
  mock.table('sys_dictionary_override').push({ sys_id: id('f'), sys_scope: 'global', name: 'u_vehicle', element: 'u_owner', base_table: 'u_asset', attributes: ' ', attributes_override: 'true' });
  const blank = await run('u_van.u_owner', '--attributes', '');
  mock.table('sys_dictionary_override').pop();
  assert.equal(owner.data.note, undefined);
  assert.equal(blank.data.note, 'With no attributes, the override leaves the inherited ones in force. Give at least one to replace them.');
  assert.ok(formatColumnOverride(blank.data).includes(`attributes: own=1 (from u_vehicle) -> (empty)\n${blank.data.note}\n`));

  const created = await run('u_van.u_state', '--default', 'awaiting_keys', '--yes');
  assert.equal(created.exit, 0, created.stdout + created.stderr);
  assert.deepEqual(mock.writes().map(r => [r.method, r.pathname, r.json()]), [['POST', FILES, { name: 'u_van', element: 'u_state', base_table: 'u_asset', default_value: 'awaiting_keys', default_value_override: 'true' }]]);
  const row = created.data.override.sys_id;
  mock.table('sys_dictionary_override')[1].sys_scope = 'global'; // the platform stamps it; the mock does not
  assert.equal(created.data.verified, true);

  // The second aspect goes on the same record, and the first is left alone.
  const updated = await run('u_van.u_state', '--mandatory', '--yes');
  assert.equal(updated.exit, 0, updated.stdout + updated.stderr);
  assert.deepEqual([mock.writes()[1].method, mock.writes()[1].pathname, mock.writes()[1].json()], ['PUT', `${FILES}/${row}`, { mandatory: 'true', mandatory_override: 'true' }]);
  assert.equal(mock.table('sys_dictionary_override').length, 2);
  assert.equal(mock.table('sys_dictionary_override')[1].default_value, 'awaiting_keys');

  const again = await run('u_van.u_state', '--default', 'sold');
  assert.deepEqual(again.data.changes, [{ field: 'default_value', inherited: 'parked', inherited_from: 'u_vehicle', from: 'awaiting_keys', to: 'sold' }]);

  const same = await run('u_van.u_state', '--mandatory', '--yes');
  assert.equal(same.exit, 0, same.stdout + same.stderr);
  assert.equal(same.data.action, 'none');
  assert.equal(mock.writes().length, 2);

  // An override saved without its base table does nothing: naming it again repairs it, even when the value already matches.
  Object.assign(mock.table('sys_dictionary_override')[1], { base_table: '' });
  const repaired = await run('u_van.u_state', '--mandatory', '--yes');
  assert.equal(repaired.exit, 0, repaired.stdout + repaired.stderr);
  assert.deepEqual(mock.writes()[2].json(), { base_table: 'u_asset' });
  assert.match(formatColumnOverride(repaired.data), /Updated the override of u_van\.u_state, a column from u_asset[\s\S]*named no table that holds the column, so it had no effect/);
  assert.match(formatColumnOverride(preview.data), /Would create[\s\S]*default value: parked \(from u_vehicle\) -> awaiting_keys[\s\S]*Run: jsn columns override/);
  {
    let stored = body => body;
    const mock = await createYamlWorkflowMock(t, { tables: tables(), route: req => {
      if (req.method !== 'POST' || req.pathname !== FILES) return undefined;
      const row = { sys_id: id('f'), ...stored(req.json()) };
      mock.add('sys_dictionary_override', row);
      return json({ result: row }, { status: 201 });
    } });
    const refused = async (args, reason) => {
      const out = await mock.run(['columns', 'override', ...args, '--yes', ...INTENT]);
      assert.notEqual(out.exit, 0, args.join(' '));
      assert.match(out.stdout, reason);
      assert.equal(mock.writes().length, 0, args.join(' '));
    };
    await refused(['u_van', '--default', 'x'], /<table>\.<column>/);
    await refused(['u_van.u_state'], /--default, --mandatory, --reference-qual or --attributes/);
    await refused(['u_van.u_owner', '--reference-qual', 'x'.repeat(256)], /256 characters; an override holds 255/);
    await refused(['u_vehicle.u_plate', '--default', 'x'], /u_plate is defined on u_vehicle itself.*jsn columns update d{32}/);
    await refused(['u_van.u_missing', '--default', 'x'], /u_van does not inherit a column u_missing/);
    await refused(['u_asset.u_state', '--default', 'x'], /u_state is defined on u_asset itself/);
    await refused(['u_van.u_state', '--reference-qual', 'active=true'], /not a reference/);
    await refused(['x_app_van.u_state', '--default', 'x'], /scope/i);
    mock.add('sys_dictionary_override', { sys_id: id('6'), sys_scope: id('9'), name: 'u_vehicle', element: 'u_cost', base_table: 'u_asset' });
    await refused(['u_vehicle.u_cost', '--default', '1'], /Existing override/);
    const pair = ['7', '8'].map(c => ({ sys_id: id(c), name: 'u_van', element: 'u_cost', base_table: 'u_asset' }));
    mock.add('sys_dictionary_override', pair[0]); mock.add('sys_dictionary_override', pair[1]);
    await refused(['u_van.u_cost', '--mandatory'], /2 overrides.*7{32}, 8{32}/);

    // The instance answered 201 but kept something else.
    stored = body => ({ ...body, base_table: '' });
    const differs = await mock.run(['columns', 'override', 'u_van.u_owner', '--attributes', 'ref_auto_completer=AJAXTableCompleter', '--yes', ...INTENT]);
    assert.equal(differs.exit, 1);
    assert.equal(differs.ok, false);
    assert.deepEqual(mock.writes()[0].json(), { name: 'u_van', element: 'u_owner', base_table: 'u_asset', attributes: 'ref_auto_completer=AJAXTableCompleter', attributes_override: 'true' });
    assert.match(differs.stdout, /f{32}.*reads back different base_table/);
    stored = body => ({ ...body, sys_id: 'not-a-record' });
    const unsaved = await mock.run(['columns', 'override', 'u_vehicle.u_owner', '--default', 'x', '--yes', ...INTENT]);
    assert.equal(unsaved.exit, 1);
    assert.match(unsaved.stdout, /returned no sys_id/);
  }
});
