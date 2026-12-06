// updatesets show reads the set once: the name lookup asks for every field the detail prints.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { formatUpdateSetDetail, updateSetsCmd } from '../src/commands/updatesets.js';
import { captureCommands } from './support/command-test-helpers.js';

// The detail's testing guidance reads the global jsn config, so point it at an empty folder.
let root;
const saved = {};
before(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'jsn-updatesets-show-'));
  for (const key of ['HOME', 'XDG_CONFIG_HOME']) { saved[key] = process.env[key]; process.env[key] = path.join(root, key); }
});
after(() => {
  for (const [key, value] of Object.entries(saved)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  fs.rmSync(root, { recursive: true, force: true });
});

const SET = '1'.repeat(32);
const cell = value => ({ value, display_value: value });
const FULL = {
  sys_id: cell(SET), name: cell('Lane set'), state: cell('in progress'), application: { value: 'global', display_value: 'Global' },
  'application.scope': cell('global'), parent: cell(''), description: cell('Fixture set'),
  sys_created_on: cell('2026-12-01 10:00:00'), sys_updated_on: cell('2026-12-02 11:00:00'),
};

function fixture() {
  const requests = [];
  let shown;
  async function list(table, params) {
    const query = params.get('sysparm_query') || '';
    requests.push({ table, query, fields: params.get('sysparm_fields') });
    if (table === 'sys_update_xml') return [{ name: 'sys_script_1.xml', type: 'Business Rule', sys_updated_on: '2026-12-02 11:00:00' }];
    if (query === 'name=Lane set' || query === `sys_id=${SET}`) return [FULL];
    if (query === `parent=${SET}^ORDERBYname`) return [];
    throw new Error(`unexpected query: ${table} ${query}`);
  }
  return {
    requests,
    shown: () => shown,
    app: {
      sdk: { list }, requireInstance() {}, getEffectiveInstance: () => 'https://dev.service-now.com',
      output: { getFormat: () => 'json' }, ok(data) { shown = data; },
    },
  };
}

test('updatesets show reads the set once and prints what the second read gave', async () => {
  const show = captureCommands(updateSetsCmd(fn => fn)).find(command => command.command === 'show <name>');
  const run = fixture();
  await show.handler({ name: 'Lane set' }, run.app);
  const sets = run.requests.filter(request => request.table === 'sys_update_set');
  assert.deepEqual(sets.map(request => request.query), ['name=Lane set', `parent=${SET}^ORDERBYname`]);
  assert.equal(sets[0].fields, 'sys_id,name,state,application,application.scope,parent,description,sys_created_on,sys_updated_on');

  // A row holding only the lookup's four fields is read again, and both paths give the same detail.
  const reread = fixture();
  const detail = await formatUpdateSetDetail(reread.app, { sys_id: cell(SET), name: cell('Lane set'), application: FULL.application, state: cell('in progress') });
  assert.equal(reread.requests.filter(request => request.query === `sys_id=${SET}`).length, 1);
  assert.deepEqual(run.shown(), detail);
  assert.equal(run.shown()._formatted, detail._formatted);
  assert.equal(detail.application, 'Global/global');
});
