import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { cataloguipoliciesCmd } from '../src/commands/cataloguipolicies.js';
import { isMutationCommand } from '../src/mutations.js';
import '../src/command-families.js';
import { makeApp } from './support/app-test-helpers.js';
import { captureCommands, findHandler, wrapHandler } from './support/command-test-helpers.js';

// cataloguipolicies create --item: the policy, its condition and its actions named by variable, written by
// one background script (the Table API drops an action's ui_policy and catalog_variable) and read back.
const handler = findHandler(captureCommands(cataloguipoliciesCmd(wrapHandler)), 'create');
const id = n => String(n).padStart(32, '0');
const ITEM = id(1), SET = id(2), TYPE = id(10), ASSET = id(11), NOTES = id(12), POLICY = id(90), ACTION = id(91);
const variables = [
  { sys_id: TYPE, name: 'request_type', cat_item: ITEM, variable_set: '' },
  { sys_id: ASSET, name: 'asset_tag', cat_item: ITEM, variable_set: '' },
  { sys_id: NOTES, name: 'notes', cat_item: '', variable_set: SET },
];

// stored: what the script's inserts leave on the instance; tamper changes one stored action field.
function fakeApp({ existing = false, duplicate = false, tamper = null, output = null } = {}) {
  const calls = [];
  const scripts = [];
  let policy = null, actions = [];
  const read = async (table, params) => {
    const query = params.get('sysparm_query');
    calls.push([table, query]);
    if (table === 'sc_cat_item') return query === 'name=Standard Laptop' || query === `sys_id=${ITEM}` ? [{ sys_id: ITEM, name: 'Standard Laptop' }] : [];
    if (table === 'io_set_item') return query === `sc_cat_item=${ITEM}` ? [{ variable_set: SET }] : [];
    if (table === 'item_option_new') return query === `cat_item=${ITEM}^ORvariable_setIN${SET}` ? [...variables, ...(duplicate ? [{ sys_id: id(13), name: 'notes', cat_item: ITEM, variable_set: '' }] : [])] : [];
    if (table === 'catalog_ui_policy') {
      if (query.startsWith('catalog_item=')) return existing ? [{ sys_id: id(80) }] : [];
      return policy && query === `sys_id=${POLICY}` ? [policy] : [];
    }
    if (table === 'catalog_ui_policy_action') return query === `ui_policy=${POLICY}` ? actions : [];
    return [];
  };
  const app = makeApp({ sdk: {
    list: (table, params) => read(table, params),
    listStrict: (table, params) => read(table, params),
    executeScript: async (script, scope) => {
      scripts.push([script, scope]);
      if (output !== null) return output;
      const plan = JSON.parse(script.match(/var plan = (.*);\n/)[1]);
      policy = { sys_id: POLICY, ...plan.policy };
      actions = plan.rows.map((row, index) => ({ sys_id: ACTION, ui_policy: POLICY, ...row, ...(tamper && index === 0 ? tamper : {}) }));
      return `*** Script: JSN_CATALOG_UI_POLICY_RESULT:${JSON.stringify({ policy: POLICY, actions: actions.map(a => a.sys_id), failed: null })}`;
    },
    create: async () => assert.fail('the guided create writes through the background script only'),
  } });
  return { app, calls, scripts };
}

const args = (extra = {}) => ({ item: 'Standard Laptop', name: 'Asset tag for hardware', when: 'request_type=hardware', action: ['asset_tag:visible,mandatory', 'notes:hidden'], 'on-load': true, reverse: true, yes: true, _: ['cataloguipolicies', 'create'], ...extra });

afterEach(() => { process.exitCode = undefined; });

describe('cataloguipolicies create', () => {
  it('previews and writes nothing without --yes, then writes the policy and IO:<sys_id> actions in one script and reads them back', async () => {
    const preview = fakeApp();
    await handler({ ...args({ yes: false }), app: preview.app });
    assert.deepEqual(preview.scripts, []);
    assert.equal(preview.app.lastOk.data.dry_run, true);
    assert.equal(preview.app.lastOk.data.policy.catalog_conditions, `IO:${TYPE}=hardware^EQ`);

    const { app, scripts } = fakeApp();
    await handler({ ...args(), app });
    assert.equal(scripts.length, 1);
    const plan = JSON.parse(scripts[0][0].match(/var plan = (.*);\n/)[1]);
    assert.deepEqual(plan.policy, { active: 'true', short_description: 'Asset tag for hardware', applies_to: 'item', catalog_item: ITEM, catalog_conditions: `IO:${TYPE}=hardware^EQ`, on_load: 'true', reverse_if_false: 'true' });
    assert.deepEqual(plan.rows, [
      { catalog_variable: `IO:${ASSET}`, catalog_item: ITEM, visible: 'true', mandatory: 'true', disabled: 'ignore', cleared: 'false' },
      { catalog_variable: `IO:${NOTES}`, catalog_item: ITEM, visible: 'false', mandatory: 'ignore', disabled: 'ignore', cleared: 'false' },
    ]);
    assert.match(scripts[0][0], /a\.setValue\('ui_policy', out\.policy\)/);
    assert.equal(app.lastOk.data.verified, true);
    assert.notEqual(process.exitCode, 1);
  });

  it('writes --no-on-load, --no-reverse and != conditions joined with ^', async () => {
    const { app, scripts } = fakeApp();
    await handler({ ...args({ when: 'request_type!=software^asset_tag=X1', 'on-load': false, reverse: false }), app });
    const plan = JSON.parse(scripts[0][0].match(/var plan = (.*);\n/)[1]);
    assert.equal(plan.policy.catalog_conditions, `IO:${TYPE}!=software^IO:${ASSET}=X1^EQ`);
    assert.equal(plan.policy.on_load, 'false');
    assert.equal(plan.policy.reverse_if_false, 'false');
  });

  it('refuses anything outside the --when and --action forms before any request', async () => {
    for (const extra of [{ when: 'request_type=hardware^ORrequest_type=software' }, { when: 'request_type LIKE hard' }, { action: ['asset_tag'] }, { action: ['asset_tag:visible,hidden'] },
      { action: ['asset_tag:shown'] }, { action: ['asset_tag:visible', 'asset_tag:mandatory'] }, { 'variable-set': 'Laptop bits' }, { item: undefined },
      { name: 'a^b' }, { field: ['catalog_item=x'] }, { field: ['sys_scope=x_other'] }]) {
      const { app, calls, scripts } = fakeApp();
      await assert.rejects(handler({ ...args(extra), app }), /Nothing was written/, JSON.stringify(extra));
      assert.deepEqual(calls, [], JSON.stringify(extra));
      assert.deepEqual(scripts, []);
    }
  });

  it('refuses an unknown or repeated variable and a name already used on the item, writing nothing', async () => {
    for (const [options, extra, pattern] of [[{}, { action: ['serial:visible'] }, /no variable named serial.*Nothing was written/s], [{ duplicate: true }, {}, /2 variables are named notes/],
      [{ existing: true }, {}, /already has a catalog UI policy named/], [{}, { when: 'nosuch=1' }, /--when nosuch: no variable named nosuch/]]) {
      const { app, scripts } = fakeApp(options);
      await assert.rejects(handler({ ...args(extra), app }), pattern);
      assert.deepEqual(scripts, []);
    }
  });

  it('exits nonzero when an action reads back differently or the script output is unreadable', async () => {
    const { app } = fakeApp({ tamper: { mandatory: 'ignore' } });
    await handler({ ...args(), app });
    assert.equal(app.lastOk.data.verified, false);
    assert.match(app.lastOk.data.mismatches.join(), /mandatory reads back "ignore", sent "true"/);
    assert.equal(process.exitCode, 1);
    const lost = fakeApp({ output: 'Script ran' });
    await assert.rejects(handler({ ...args(), app: lost.app }), /outcome is unknown/);
  });

  it('keeps the plain -f insert without --item and update --name, and is a mutation', async () => {
    const created = [];
    const app = makeApp({ sdk: { list: async () => [], create: async (table, body) => { created.push([table, body]); return { sys_id: POLICY, ...body }; } } });
    await handler({ name: 'Raw policy', field: ['applies_to=item'], 'on-load': true, reverse: true, yes: false, _: ['cataloguipolicies', 'create'], app });
    assert.deepEqual(created, [['catalog_ui_policy', { applies_to: 'item', short_description: 'Raw policy' }]]);
    await assert.rejects(handler({ name: 'Raw', 'on-load': false, reverse: true, _: ['cataloguipolicies', 'create'], app }), /need --item or --variable-set/);
    const update = findHandler(captureCommands(cataloguipoliciesCmd(wrapHandler)), 'update');
    const updated = [];
    const edit = makeApp({ sdk: { list: async table => table === 'catalog_ui_policy' ? [{ sys_id: POLICY, short_description: 'Old', sys_scope: 'global' }] : [], update: async (table, sysId, body) => { updated.push([table, sysId, body]); return { sys_id: sysId, ...body }; } } });
    await update({ identifier: POLICY, name: 'Renamed', _: ['cataloguipolicies', 'update'], app: edit });
    assert.deepEqual(updated, [['catalog_ui_policy', POLICY, { short_description: 'Renamed' }]]);
    assert.equal(isMutationCommand({ _: ['cataloguipolicies', 'create'] }), true);
  });
});
