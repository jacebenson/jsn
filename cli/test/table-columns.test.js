import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildCLI } from '../src/cli.js';
import { recordProfiles } from '../src/record-profiles.js';
import { scrapiCmd } from '../src/commands/scrapi.js';

// The columns each table has on a real instance, recorded from its dictionary. ServiceNow drops a
// column a table lacks: a default list warns and shows it empty, child rows lose the field, and a
// lookup on it matches every row ("Multiple ... found matching exact name").
const recorded = JSON.parse(readFileSync(new URL('./fixtures/table-columns.json', import.meta.url), 'utf8'));
const columnsOf = table => {
  assert.ok(recorded[table], `record the columns of ${table} in test/fixtures/table-columns.json`);
  return new Set(recorded[table].split(' '));
};

test('every table family lists, looks up and loads children by columns its table has', t => {
  const home = mkdtempSync(path.join(os.tmpdir(), 'jsn-table-columns-'));
  const prior = { XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME, XDG_CACHE_HOME: process.env.XDG_CACHE_HOME, JSN_DATA_HOME: process.env.JSN_DATA_HOME };
  t.after(() => {
    for (const [key, value] of Object.entries(prior)) if (value === undefined) delete process.env[key]; else process.env[key] = value;
    rmSync(home, { recursive: true, force: true });
  });
  Object.assign(process.env, { XDG_CONFIG_HOME: home, XDG_CACHE_HOME: home, JSN_DATA_HOME: home });
  const missing = [];
  const check = (where, table, fields) => {
    const have = columnsOf(table);
    for (const field of fields) if (!have.has(field)) missing.push(`${where}: ${table}.${field}`);
  };
  const families = buildCLI().commandRegistry().commands.filter(command => command.discovery);
  assert.ok(families.length > 40);
  for (const command of families) check(`${command.name} list`, command.discovery.table, command.discovery.defaultColumns);
  for (const profile of recordProfiles()) {
    check(`${profile.name} show`, profile.table, [profile.identifierField]);
    for (const child of profile.relationships.essential) {
      check(`${profile.name} ${child.name}`, child.table, [child.foreignKey, child.orderBy, ...(child.columns || [])].filter(Boolean));
    }
  }
  assert.deepEqual(missing, []);
});

test('scrapi list asks for columns sys_ws_operation has', async () => {
  const commands = [], calls = [];
  scrapiCmd(fn => fn).builder({ command(c) { commands.push(c); return this; } });
  const list = commands.find(c => c.command === 'list').handler;
  let data;
  await list({ limit: 5 }, {
    requireInstance() {}, getEffectiveInstance: () => 'https://fixture.invalid', ok(value) { data = value; },
    sdk: { list: async (table, params) => { calls.push([table, params.get('sysparm_fields')]); return []; } },
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], 'sys_ws_operation');
  const have = columnsOf('sys_ws_operation');
  assert.deepEqual(calls[0][1].split(',').filter(field => !have.has(field)), []);
  assert.deepEqual(data.columns, ['name', 'web_service_definition', 'http_method', 'operation_uri', 'sys_scope']);
});
