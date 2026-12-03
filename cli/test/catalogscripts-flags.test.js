import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { catalogscriptsCmd } from '../src/commands/catalogscripts.js';
import { makeApp } from './support/app-test-helpers.js';
import { captureCommands, findHandler, wrapHandler } from './support/command-test-helpers.js';

const handler = name => findHandler(captureCommands(catalogscriptsCmd(wrapHandler)), name);
const ITEM = 'a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1';
const OTHER = 'a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2';
const SET = 'b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1';
const TYPE_VAR = 'c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1';
const TAG_VAR = 'c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2';
const SET_VAR = 'c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3';
const CS = 'd1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1';
const items = [{ sys_id: ITEM, name: 'Laptop' }, { sys_id: OTHER, name: 'Laptop Bag' }];
const variables = [
  { sys_id: TYPE_VAR, name: 'request_type', cat_item: ITEM, variable_set: '' },
  { sys_id: TAG_VAR, name: 'asset_tag', cat_item: ITEM, variable_set: '' },
  { sys_id: SET_VAR, name: 'colour', cat_item: '', variable_set: SET },
  { sys_id: 'c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4', name: 'bag_size', cat_item: OTHER, variable_set: '' },
];
const scriptFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'jsn-cs-')), 'onchange.js');
fs.writeFileSync(scriptFile, "function onChange(control, oldValue, newValue, isLoading) {\n  if (newValue == 'software') g_form.clearValue('asset_tag');\n}\n");

// dropVariable: the server write leaves cat_variable empty, as the Table API does.
function fakeApp({ dropVariable = false, links = [[ITEM, SET]] } = {}) {
  const writes = [];
  const rows = new Map([[CS, { sys_id: CS, name: 'Clear tag', cat_item: ITEM, variable_set: '', applies_to: 'item', type: 'onChange', cat_variable: '', ui_type: '10' }]]);
  const app = makeApp({ mutationContext: { application_id: 'global' }, sdk: {
    list: async (table, params) => {
      const query = params.get('sysparm_query');
      if (table === 'sc_cat_item') return items.filter(i => query === `name=${i.name}` || query === `sys_id=${i.sys_id}`);
      if (table === 'item_option_new_set') return query === `internal_name=devices` || query === `sys_id=${SET}` ? [{ sys_id: SET, internal_name: 'devices' }] : [];
      if (table === 'catalog_script_client') return [...rows.values()].filter(r => query === `name=${r.name}` || query === `sys_id=${r.sys_id}`);
      return [];
    },
    listStrict: async (table, params) => {
      const query = params.get('sysparm_query');
      if (table === 'io_set_item') return links.filter(([item]) => query === `sc_cat_item=${item}`).map(([, set]) => ({ variable_set: set }));
      // Every variable of that name, wherever it lives: the command must keep only the ones on its item or set.
      if (table === 'item_option_new') return variables.filter(v => query.startsWith(`name=${v.name}^`));
      if (table === 'catalog_script_client') return [...rows.values()].filter(r => query === `sys_id=${r.sys_id}`);
      return [];
    },
    create: async (table, data) => { writes.push(['create', table, data]); rows.set('new1', { sys_id: 'new1', ...data }); return { sys_id: 'new1', ...data }; },
    update: async (table, id, data) => { writes.push(['update', table, id, data]); return { sys_id: id, ...data }; },
    executeScript: async (script, scope) => {
      const plan = JSON.parse(script.match(/^var plan = (.*);$/m)[1]);
      writes.push(['server', plan, scope]);
      const id = plan.sys_id || 'new2';
      rows.set(id, { ...(rows.get(id) || { sys_id: id }), ...plan.fields, ...(dropVariable ? { cat_variable: '' } : {}) });
      return `*** Script: JSN_CATALOG_SCRIPT_RESULT:${JSON.stringify({ sys_id: id, error: '' })}`;
    },
  } });
  return { app, writes, rows };
}

afterEach(() => { process.exitCode = undefined; });

describe('catalogscripts named flags', () => {
  it('create with --variable writes server side, with the variable as IO:<sys_id>, and reads every field back', async () => {
    const { app, writes } = fakeApp();
    await handler('create')({ app, name: 'Clear tag', item: 'Laptop', type: 'onChange', variable: 'request_type', 'ui-type': 'all', 'script-file': scriptFile });
    assert.equal(writes.length, 1);
    const [kind, plan, scope] = writes[0];
    assert.equal(kind, 'server');
    assert.equal(scope, 'global');
    assert.deepEqual(plan, { table: 'catalog_script_client', sys_id: '', fields: {
      name: 'Clear tag', cat_item: ITEM, applies_to: 'item', variable_set: '', type: 'onChange', cat_variable: `IO:${TYPE_VAR}`, ui_type: '10', script: fs.readFileSync(scriptFile, 'utf8'),
    } });
    assert.equal(app.lastOk.data.verified, true);
    assert.notEqual(process.exitCode, 1);
  });

  it('create without --variable stays on the Table API; a variable resolves on a variable set, given directly or attached to the item', async () => {
    const plain = fakeApp();
    await handler('create')({ app: plain.app, name: 'Load', item: 'Laptop', type: 'onLoad', 'ui-type': 'desktop' });
    assert.deepEqual(plain.writes, [['create', 'catalog_script_client', { name: 'Load', cat_item: ITEM, applies_to: 'item', variable_set: '', type: 'onLoad', ui_type: '0' }]]);

    const set = fakeApp();
    await handler('create')({ app: set.app, name: 'Colour', 'variable-set': 'devices', type: 'onChange', variable: 'colour' });
    assert.deepEqual(set.writes[0][1].fields, { name: 'Colour', variable_set: SET, applies_to: 'set', cat_item: '', type: 'onChange', cat_variable: `IO:${SET_VAR}` });

    const viaSet = fakeApp();
    await handler('create')({ app: viaSet.app, name: 'Colour', item: 'Laptop', type: 'onChange', variable: 'colour' });
    assert.equal(viaSet.writes[0][1].fields.cat_variable, `IO:${SET_VAR}`);
  });

  it('update --variable on an onChange script sends only the variable, server side', async () => {
    const { app, writes } = fakeApp();
    await handler('update')({ app, identifier: 'Clear tag', variable: 'asset_tag' });
    assert.deepEqual(writes, [['server', { table: 'catalog_script_client', sys_id: CS, fields: { cat_variable: `IO:${TAG_VAR}` } }, 'global']]);
    assert.equal(app.lastOk.data.verified, true);
  });

  it('refuses before any write: item and set together, a variable on a non-onChange script, a variable the item does not have, an unreadable script file', async () => {
    const { app, writes } = fakeApp();
    await assert.rejects(handler('create')({ app, name: 'x', item: 'Laptop', 'variable-set': 'devices', type: 'onLoad' }), /--item or --variable-set, not both/);
    await assert.rejects(handler('create')({ app, name: 'x', item: 'Laptop', type: 'onLoad', variable: 'request_type' }), /onChange/);
    await assert.rejects(handler('create')({ app, name: 'x', item: 'Laptop', type: 'onChange', variable: 'bag_size' }), /bag_size.*Laptop/s);
    await assert.rejects(handler('create')({ app, name: 'x', item: 'Laptop', type: 'onChange', variable: 'request_type', 'script-file': '/no/such/file.js' }), /script-file/);
    assert.deepEqual(writes, []);
  });

  it('exits nonzero when the read-back does not show cat_variable', async () => {
    const { app, writes } = fakeApp({ dropVariable: true });
    await handler('create')({ app, name: 'Clear tag', item: 'Laptop', type: 'onChange', variable: 'request_type' });
    assert.equal(writes.length, 1);
    assert.equal(app.lastOk.data.verified, false);
    assert.deepEqual(app.lastOk.data.mismatches.map(m => m.field), ['cat_variable']);
    assert.equal(process.exitCode, 1);
  });
});
