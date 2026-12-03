import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { cataloguipoliciesCmd } from '../src/commands/cataloguipolicies.js';
import { isMutationCommand } from '../src/mutations.js';
import '../src/command-families.js';
import { makeApp } from './support/app-test-helpers.js';
import { captureCommands, findHandler, wrapHandler } from './support/command-test-helpers.js';

// add-action writes one catalog_ui_policy_action through a background script (the Table API drops its
// ui_policy and catalog_variable); remove-action deletes over the Table API, then server side if the row stays.
const commands = captureCommands(cataloguipoliciesCmd(wrapHandler));
const add = findHandler(commands, 'add-action');
const remove = findHandler(commands, 'remove-action');
const id = n => String(n).padStart(32, '0');
const ITEM = id(1), TYPE = id(10), ASSET = id(11), POLICY = id(90), OTHER = id(91);
const variables = [{ sys_id: TYPE, name: 'request_type', cat_item: ITEM }, { sys_id: ASSET, name: 'asset_tag', cat_item: ITEM }];

// rows: the policy's stored actions; tamper alters what the add script stores; deny makes the Table API delete throw;
// sticky makes it a silent no-op; stuck makes the server-side delete one too.
// context: the verified capture context; failRead makes the action read-back after the add script throw.
function fakeApp({ rows = [], tamper = null, deny = false, sticky = false, stuck = false, context, failRead = false } = {}) {
  const calls = [], scripts = [], deletes = [];
  let stored = rows.map(row => ({ ui_policy: POLICY, ...row }));
  const read = async (table, params) => {
    const query = params.get('sysparm_query');
    calls.push([table, query]);
    if (table === 'catalog_ui_policy') return ['short_description=Asset tag for hardware', `sys_id=${POLICY}`].includes(query) ? [{ sys_id: POLICY, short_description: 'Asset tag for hardware', applies_to: 'item', catalog_item: ITEM, variable_set: '', ...(params.get('sysparm_fields')?.split(',').includes('sys_scope') ? { sys_scope: 'x_app' } : {}) }] : [];
    if (table === 'io_set_item') return [];
    if (table === 'item_option_new') return query === `cat_item=${ITEM}` ? variables : [];
    if (table === 'catalog_ui_policy_action') {
      if (failRead && scripts.length) throw new Error('HTTP 500');
      const by = query.match(/^ui_policy=(\w+)(?:\^catalog_variable=(.+))?$/);
      if (by) return stored.filter(row => row.ui_policy === by[1] && (!by[2] || row.catalog_variable === by[2]));
      const ids = query.match(/^sys_idIN(.+)$/)?.[1].split(',') ?? [];
      return stored.filter(row => ids.includes(row.sys_id));
    }
    return [];
  };
  const app = makeApp({ ...(context ? { mutationContext: context } : {}), sdk: {
    list: read, listStrict: read,
    executeScript: async (script, scope) => {
      scripts.push([script, scope]);
      const plan = JSON.parse(script.match(/var plan = (.*?);\n/)[1]);
      if (plan.ids) { if (!stuck) stored = stored.filter(row => !(plan.ids.includes(row.sys_id) && row.ui_policy === plan.policy)); return ''; }
      const made = plan.rows.map((row, index) => ({ sys_id: id(200 + index), ui_policy: plan.policy_id, ...row, ...(tamper ?? {}) }));
      stored.push(...made);
      return `JSN_CATALOG_UI_POLICY_RESULT:${JSON.stringify({ policy: plan.policy_id, actions: made.map(row => row.sys_id), failed: null })}`;
    },
    delete: async (table, sysId) => {
      deletes.push([table, sysId]);
      if (deny) throw Object.assign(new Error('Access forbidden'), { status: 403 });
      if (!sticky) stored = stored.filter(row => row.sys_id !== sysId);
    },
    create: async () => assert.fail('actions are never created over the Table API'),
    update: async () => assert.fail('nothing is updated'),
  } });
  return { app, calls, scripts, deletes, stored: () => stored };
}

const assetAction = { sys_id: id(50), catalog_variable: `IO:${ASSET}`, visible: 'true', mandatory: 'true', disabled: 'ignore', cleared: 'false' };
const otherPolicyAction = { sys_id: id(51), ui_policy: OTHER, catalog_variable: `IO:${ASSET}`, visible: 'false', mandatory: 'ignore', disabled: 'ignore', cleared: 'false' };

afterEach(() => { process.exitCode = undefined; });

describe('cataloguipolicies add-action', () => {
  it('previews without --yes, then writes the policy\'s raw sys_id and IO:<sys_id> server side and reads the action back', async () => {
    const preview = fakeApp();
    await add({ app: preview.app, policy: 'Asset tag for hardware', variable: 'asset_tag', set: 'visible,mandatory', yes: false, _: ['cataloguipolicies', 'add-action'] });
    assert.deepEqual(preview.scripts, []);
    assert.equal(preview.app.lastOk.data.dry_run, true);
    assert.match(preview.app.lastOk.data.rerun, /jsn cataloguipolicies add-action 'Asset tag for hardware' asset_tag --set visible,mandatory --yes/);

    const { app, scripts, stored } = fakeApp();
    await add({ app, policy: 'Asset tag for hardware', variable: 'asset_tag', set: 'hidden,readonly', yes: true, _: ['cataloguipolicies', 'add-action'] });
    const plan = JSON.parse(scripts[0][0].match(/var plan = (.*);\n/)[1]);
    assert.equal(plan.policy_id, POLICY);
    assert.deepEqual(plan.rows, [{ catalog_variable: `IO:${ASSET}`, catalog_item: ITEM, visible: 'false', mandatory: 'ignore', disabled: 'true', cleared: 'false' }]);
    assert.equal(stored().length, 1);
    assert.equal(app.lastOk.data.verified, true);
    assert.notEqual(process.exitCode, 1);
  });

  it('refuses before any request a bad setting or variable name, and refuses a variable that already has an action, writing nothing', async () => {
    for (const [variable, set] of [['asset_tag', 'visible,hidden'], ['asset_tag', 'shown'], ['asset_tag', ''], ['asset_tag^ORx', 'visible']]) {
      const { app, calls, scripts } = fakeApp();
      await assert.rejects(add({ app, policy: 'Asset tag for hardware', variable, set, yes: true }), /Nothing was written/);
      assert.deepEqual(calls, []);
      assert.deepEqual(scripts, []);
    }
    const { app, scripts } = fakeApp({ rows: [assetAction, otherPolicyAction] });
    await assert.rejects(add({ app, policy: 'Asset tag for hardware', variable: 'asset_tag', set: 'visible', yes: true }), /already has an action on asset_tag/);
    await assert.rejects(add({ app, policy: 'Asset tag for hardware', variable: 'serial', set: 'visible', yes: true }), /no variable named serial/);
    assert.deepEqual(scripts, []);
  });

  it('exits nonzero when the action reads back differently, or the read-back fails after the write', async () => {
    const { app } = fakeApp({ tamper: { mandatory: 'false' } });
    await add({ app, policy: 'Asset tag for hardware', variable: 'request_type', set: 'mandatory', yes: true, _: ['cataloguipolicies', 'add-action'] });
    assert.equal(app.lastOk.data.verified, false);
    assert.equal(process.exitCode, 1);
    process.exitCode = undefined;
    const failed = fakeApp({ failRead: true });
    await add({ app: failed.app, policy: 'Asset tag for hardware', variable: 'request_type', set: 'mandatory', yes: true, _: ['cataloguipolicies', 'add-action'] });
    assert.equal(failed.app.lastOk.data.sys_id, id(200));
    assert.match(failed.app.lastOk.data.mismatches[0], /readback failed: HTTP 500/);
    assert.equal(process.exitCode, 1);
  });
});

describe('cataloguipolicies remove-action', () => {
  it('previews, then deletes only this policy\'s action on the variable over the Table API and reads back', async () => {
    const preview = fakeApp({ rows: [assetAction, otherPolicyAction] });
    await remove({ app: preview.app, policy: 'Asset tag for hardware', variable: 'asset_tag', yes: false, _: ['cataloguipolicies', 'remove-action'] });
    assert.deepEqual(preview.deletes, []);
    const { app, deletes, scripts, stored } = fakeApp({ rows: [assetAction, otherPolicyAction] });
    await remove({ app, policy: 'Asset tag for hardware', variable: 'asset_tag', yes: true, _: ['cataloguipolicies', 'remove-action'] });
    assert.deepEqual(deletes, [['catalog_ui_policy_action', assetAction.sys_id]]);
    assert.deepEqual(scripts, []);
    assert.deepEqual(stored().map(row => row.sys_id), [otherPolicyAction.sys_id]);
    assert.equal(app.lastOk.data.deleted_by, 'table_api');
    assert.equal(app.lastOk.data.verified, true);
  });

  it('falls back to a server-side delete when the Table API refuses or leaves the row, exits nonzero if it stays, and refuses a variable with no action', async () => {
    for (const options of [{ deny: true }, { sticky: true }]) {
      const { app, scripts, stored } = fakeApp({ rows: [assetAction, otherPolicyAction], ...options });
      await remove({ app, policy: 'Asset tag for hardware', variable: 'asset_tag', yes: true, _: ['cataloguipolicies', 'remove-action'] });
      assert.equal(scripts.length, 1);
      assert.deepEqual(JSON.parse(scripts[0][0].match(/var plan = (.*?);\n/)[1]), { policy: POLICY, ids: [assetAction.sys_id] });
      assert.deepEqual(stored().map(row => row.sys_id), [otherPolicyAction.sys_id]);
      assert.equal(app.lastOk.data.deleted_by, 'background_script');
      assert.equal(app.lastOk.data.verified, true);
    }
    const stuck = fakeApp({ rows: [assetAction], sticky: true, stuck: true });
    await remove({ app: stuck.app, policy: 'Asset tag for hardware', variable: 'asset_tag', yes: true, _: ['cataloguipolicies', 'remove-action'] });
    assert.equal(stuck.app.lastOk.data.verified, false);
    assert.deepEqual(stuck.app.lastOk.data.remaining, [assetAction.sys_id]);
    assert.equal(process.exitCode, 1);
    process.exitCode = undefined;
    const { app, deletes, scripts } = fakeApp({ rows: [otherPolicyAction] });
    await assert.rejects(remove({ app, policy: 'Asset tag for hardware', variable: 'asset_tag', yes: true }), /has no action on asset_tag/);
    assert.deepEqual(deletes, []);
    assert.deepEqual(scripts, []);
  });

  it('both verbs refuse a bad variable name before any request, and a policy outside the verified scope before any write', async () => {
    const bad = fakeApp({ rows: [assetAction] });
    await assert.rejects(remove({ app: bad.app, policy: 'Asset tag for hardware', variable: 'asset_tag^ORx', yes: true }), /Nothing was written/);
    assert.deepEqual([bad.calls, bad.scripts, bad.deletes], [[], [], []]);
    for (const verb of [add, remove]) {
      const { app, scripts, deletes } = fakeApp({ rows: verb === remove ? [assetAction] : [], context: { verified: true, application_id: 'global' } });
      await assert.rejects(verb({ app, policy: 'Asset tag for hardware', variable: 'asset_tag', set: 'visible', yes: true }), /scope/);
      assert.deepEqual([scripts, deletes], [[], []]);
    }
    const same = fakeApp({ rows: [assetAction], context: { verified: true, application_id: 'x_app' } });
    await remove({ app: same.app, policy: 'Asset tag for hardware', variable: 'asset_tag', yes: true, _: ['cataloguipolicies', 'remove-action'] });
    assert.equal(same.app.lastOk.data.verified, true);
  });

  it('are mutations', () => {
    assert.equal(isMutationCommand({ _: ['cataloguipolicies', 'add-action'] }), true);
    assert.equal(isMutationCommand({ _: ['cataloguipolicies', 'remove-action'] }), true);
  });
});
