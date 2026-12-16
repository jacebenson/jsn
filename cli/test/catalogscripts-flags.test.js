import { describe, it, afterEach } from 'node:test';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { yargs } from '../src/cli-adapter.js';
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
const DUPE_A = 'c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5';
const DUPE_B = 'c6c6c6c6c6c6c6c6c6c6c6c6c6c6c6c6';
const CS = 'd1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1';
const items = [{ sys_id: ITEM, name: 'Laptop' }, { sys_id: OTHER, name: 'Laptop Bag' }];
const variables = [
  { sys_id: TYPE_VAR, name: 'request_type', cat_item: ITEM, variable_set: '' },
  { sys_id: TAG_VAR, name: 'asset_tag', cat_item: ITEM, variable_set: '' },
  { sys_id: SET_VAR, name: 'colour', cat_item: '', variable_set: SET },
  { sys_id: 'c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4', name: 'bag_size', cat_item: OTHER, variable_set: '' },
  { sys_id: DUPE_A, name: 'duplicate', cat_item: ITEM, variable_set: '' },
  { sys_id: DUPE_B, name: 'duplicate', cat_item: ITEM, variable_set: '' },
];
const scriptFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'jsn-cs-')), 'onchange.js');
fs.writeFileSync(scriptFile, "function onChange(control, oldValue, newValue, isLoading) {\n  if (newValue == 'software') g_form.clearValue('asset_tag');\n}\n");

// dropVariable: the server write leaves cat_variable empty, as the Table API does.
function fakeApp({ dropVariable = false, links = [[ITEM, SET]], existingType = 'onChange' } = {}) {
  const writes = [];
  const rows = new Map([[CS, { sys_id: CS, name: 'Clear tag', cat_item: ITEM, variable_set: '', applies_to: 'item', type: existingType, cat_variable: `IO:${TYPE_VAR}`, ui_type: '10' }]]);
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
      if (table === 'item_option_new') return variables.filter(v => query.startsWith(`name=${v.name}^`) || query.startsWith(`sys_id=${v.sys_id}^`));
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
    assert.equal(plain.app.lastOk.opts.breadcrumbs[0].cmd, 'jsn catalogscripts show Load');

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
    await assert.rejects(handler('update')({ app, identifier: 'Clear tag', item: 'Laptop Bag' }), /give --variable/);
    assert.deepEqual(writes, []);
  });

  it('through the real parser, update takes --variable-set and --ui-type; a bad --ui-type is refused before anything runs', async () => {
    const seen = [];
    await yargs(['catalogscripts', 'update', 'Clear tag', '--variable-set', 'devices', '--variable', 'colour', '--ui-type', 'mobile']).command(catalogscriptsCmd(_fn => argv => { seen.push(argv); })).parse();
    const { app, writes } = fakeApp();
    await handler('update')({ ...seen[0], app });
    assert.deepEqual(writes[0][1].fields, { variable_set: SET, applies_to: 'set', cat_item: '', cat_variable: `IO:${SET_VAR}`, ui_type: '1' });
    const cli = fileURLToPath(new URL('../bin/jsn.js', import.meta.url));
    const env = { ...process.env, JSN_NO_VERSION_CHECK: '1', JSN_NO_SKILL_CHECK: '1' };
    const bad = await promisify(execFile)(process.execPath, [cli, 'catalogscripts', 'update', 'Clear tag', '--ui-type', 'bogus'], { env, timeout: 15000 }).then(() => null, error => error);
    assert.ok(bad && bad.code !== 0, 'a bad --ui-type exits nonzero');
    assert.match(`${bad.stdout}${bad.stderr}`, /ui-type/);
  });

  it('lists the flags in catalogscripts create and update help', async () => {
    const cli = fileURLToPath(new URL('../bin/jsn.js', import.meta.url));
    const env = { ...process.env, JSN_NO_VERSION_CHECK: '1', JSN_NO_SKILL_CHECK: '1' };
    for (const verb of ['create', 'update']) {
      const { stdout } = await promisify(execFile)(process.execPath, [cli, 'catalogscripts', verb, '--help'], { env, timeout: 15000 });
      for (const flag of ['--name', '--item', '--variable-set', '--type', '--variable', '--ui-type', '--script-file']) assert.match(stdout, new RegExp(flag), `${verb} ${flag}`);
    }
  });

  it('exits nonzero when the read-back does not show cat_variable', async () => {
    const { app, writes } = fakeApp({ dropVariable: true });
    await handler('create')({ app, name: 'Clear tag', item: 'Laptop', type: 'onChange', variable: 'request_type' });
    assert.equal(writes.length, 1);
    assert.equal(app.lastOk.data.verified, false);
    assert.deepEqual(app.lastOk.data.mismatches.map(m => m.field), ['cat_variable']);
    assert.equal(process.exitCode, 1);
  });

  it('create --variable infers onChange only when type is omitted; an explicit incompatible type is refused before writes', async () => {
    const seen = [];
    await yargs(['catalogscripts', 'create', '--name', 'Clear tag', '--item', 'Laptop', '--variable', 'request_type'])
      .command(catalogscriptsCmd(_fn => argv => { seen.push(argv); })).parse();
    assert.equal(seen[0].type, undefined);
    const inferred = fakeApp();
    await handler('create')({ ...seen[0], app: inferred.app });
    assert.equal(inferred.writes.length, 1);
    assert.equal(inferred.writes[0][0], 'server');
    assert.deepEqual(inferred.writes[0][1].fields, {
      name: 'Clear tag', cat_item: ITEM, applies_to: 'item', variable_set: '', type: 'onChange', cat_variable: `IO:${TYPE_VAR}`,
    });

    const explicit = fakeApp();
    await assert.rejects(handler('create')({ app: explicit.app, name: 'x', item: 'Laptop', type: 'onLoad', variable: 'request_type' }), /onChange/);
    assert.deepEqual(explicit.writes, []);
  });

  it('--variable accepts a literal variable sys_id only on the item, its attached variable sets or the set; duplicate names stay refused', async () => {
    const own = fakeApp();
    await handler('create')({ app: own.app, name: 'By id', item: 'Laptop', type: 'onChange', variable: TYPE_VAR });
    assert.equal(own.writes[0][1].fields.cat_variable, `IO:${TYPE_VAR}`);

    const attached = fakeApp();
    await handler('update')({ app: attached.app, identifier: 'Clear tag', variable: SET_VAR });
    assert.deepEqual(attached.writes, [['server', { table: 'catalog_script_client', sys_id: CS, fields: { cat_variable: `IO:${SET_VAR}` } }, 'global']]);

    const directSet = fakeApp();
    await handler('create')({ app: directSet.app, name: 'Colour', 'variable-set': 'devices', type: 'onChange', variable: SET_VAR });
    assert.equal(directSet.writes[0][1].fields.cat_variable, `IO:${SET_VAR}`);

    const rejected = fakeApp();
    await assert.rejects(handler('create')({ app: rejected.app, name: 'x', item: 'Laptop', type: 'onChange', variable: 'c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4' }), /c4c4.*Laptop/s);
    await assert.rejects(handler('create')({ app: rejected.app, name: 'x', item: 'Laptop', type: 'onChange', variable: 'IO:not-a-sysid' }), /--variable/);
    await assert.rejects(handler('create')({ app: rejected.app, name: 'x', item: 'Laptop', type: 'onChange', variable: 'duplicate' }), /2 variables named duplicate/);
    assert.deepEqual(rejected.writes, []);
  });

  it('update --variable keeps the current type unless an explicit change is supplied; an incompatible type requires switching to onChange', async () => {
    const implicit = fakeApp({ existingType: 'onLoad' });
    await assert.rejects(handler('update')({ app: implicit.app, identifier: 'Clear tag', variable: 'asset_tag' }), /onChange/);
    assert.deepEqual(implicit.writes, []);

    const same = fakeApp({ existingType: 'onLoad' });
    await assert.rejects(handler('update')({ app: same.app, identifier: 'Clear tag', type: 'onLoad', variable: 'asset_tag' }), /onChange/);
    assert.deepEqual(same.writes, []);

    const switched = fakeApp({ existingType: 'onLoad' });
    await handler('update')({ app: switched.app, identifier: 'Clear tag', type: 'onChange', variable: 'asset_tag' });
    assert.deepEqual(switched.writes, [['server', { table: 'catalog_script_client', sys_id: CS, fields: { type: 'onChange', cat_variable: `IO:${TAG_VAR}` } }, 'global']]);
  });
});
