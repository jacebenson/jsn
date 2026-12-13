// `jsn app pull` — an application downloaded into a record-format v1 project (#761).
//
// Every case uses a fake instance: a table map plus the two SDK reads the pull
// makes. Nothing here opens a socket, and the read-only guarantee is asserted on
// the call log (no create, update, delete or raw request is ever made).

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { yargs } from '../src/cli-adapter.js';
import { appCmd } from '../src/commands/app.js';
import { readAppProject, readProjectTombstones } from '../src/app-project.js';
import { appJsText } from '../src/app-init.js';
import { buildPackageZip } from '../src/app-build-package.js';
import { SDKClient } from '../src/sdk.js';
import {
  applyProjectPlan, compareProjectPlan, isStrippedField, listProjectFiles, planProjectFiles,
  pullApplication, readAll, readMetadataRecords, readProjectGrouping, resolveApplication, splitRecordFields,
} from '../src/app-pull.js';

const APP = 'd'.repeat(32);
const INCLUDE = 'a'.repeat(32);
const DICTIONARY = 'b'.repeat(32);
const DELETED = 'c'.repeat(32);
const INSTANCE = 'https://dev00000.service-now.com';
const SCRIPT = 'var DemoUtils = Class.create();\nDemoUtils.prototype.ping = function () {\n  return "pong";\n};\n';

/** A row the pull reads with display values: `_display` overrides a cell's display text. */
function row(values) {
  return { ...values };
}

function wrapCell(value, display) {
  return { value: value === undefined ? '' : String(value), display_value: display === undefined ? String(value ?? '') : display };
}

/**
 * A fake instance: tables of rows, answered for the `=`/`IN` queries the pull
 * builds. `counts` forces an aggregate answer that disagrees with the rows.
 */
function fakeInstance({ tables = {}, counts = {}, fail = {} } = {}) {
  const calls = [];
  const matches = (record, query) => String(query || '').split('^').every((clause) => {
    if (!clause || clause.startsWith('ORDERBY')) return true;
    const valueOf = name => {
      const value = record[name];
      return value && typeof value === 'object' ? value.value : value;
    };
    const inMatch = clause.match(/^([A-Za-z_][A-Za-z0-9_]*)IN(.+)$/);
    if (inMatch) {
      const [, name, list] = inMatch;
      return list.split(',').includes(String(valueOf(name) ?? ''));
    }
    const [field, expression] = clause.split('=');
    if (expression === undefined) return true;
    return String(valueOf(field) ?? '') === expression;
  });

  const sdk = {
    calls,
    tables,
    async listStrict(table, params) {
      const query = params.get('sysparm_query') || '';
      const display = params.get('sysparm_display_value');
      // Paging is part of the wire contract: a mock that ignores `limit`/`offset`
      // cannot tell a complete read from a truncated one.
      const limit = Number(params.get('sysparm_limit') ?? 0) || 0;
      const offset = Number(params.get('sysparm_offset') ?? 0) || 0;
      calls.push({ method: 'listStrict', table, query, display, limit, offset });
      if (fail[table]) throw new Error(fail[table]);
      const matched = (tables[table] || []).filter(record => matches(record, query));
      const rows = matched.slice(offset, limit ? offset + limit : undefined);
      return rows.map((record) => {
        if (display !== 'all') return { ...record };
        const shaped = {};
        for (const [field, value] of Object.entries(record)) {
          if (field.startsWith('_')) continue;
          shaped[field] = wrapCell(value, record._display?.[field]);
        }
        return shaped;
      });
    },
    async aggregateCount(table, query) {
      calls.push({ method: 'aggregateCount', table, query });
      if (counts[table] !== undefined) return counts[table];
      if (fail[table]) throw new Error(fail[table]);
      return (tables[table] || []).filter(record => matches(record, query)).length;
    },
    async get() { throw new Error('the pull must not read through get'); },
    async create() { throw new Error('the pull must not create'); },
    async update() { throw new Error('the pull must not update'); },
    async delete() { throw new Error('the pull must not delete'); },
  };
  return sdk;
}

/** The instance the happy-path tests pull. */
function demoInstance(overrides = {}) {
  return fakeInstance({
    tables: {
      sys_app: [
        { sys_id: APP, name: 'Demo App', scope: 'x_1_demo', version: '1.2.3', short_description: 'A demo application', user_role: 'x_1_demo_user' },
      ],
      sys_repo_config: [],
      sys_metadata: [
        { sys_id: INCLUDE, sys_scope: APP, sys_class_name: 'sys_script_include', sys_update_name: `sys_script_include_${INCLUDE}`, sys_name: 'DemoUtils' },
        { sys_id: DICTIONARY, sys_scope: APP, sys_class_name: 'sys_dictionary', sys_update_name: `sys_dictionary_${DICTIONARY}`, sys_name: 'x_1_demo_cfg.name' },
        { sys_id: DELETED, sys_scope: APP, sys_class_name: 'sys_metadata_delete', sys_update_name: `sys_script_include_${DELETED}`, sys_name: 'Gone' },
      ],
      sys_db_object: [
        { sys_scope: APP, name: 'x_1_demo_cfg', super_class: '', _display: { super_class: '' } },
      ],
      sys_dictionary: [
        { name: 'sys_script_include', element: 'script', internal_type: 'script_plain' },
        { name: 'sys_script_include', element: 'name', internal_type: 'string' },
        { name: 'sys_dictionary', element: 'name', internal_type: 'string' },
        { name: 'sys_dictionary', element: 'element', internal_type: 'string' },
        { name: 'sys_dictionary', element: 'calculation', internal_type: 'script' },
      ],
      sys_script_include: [
        {
          sys_id: INCLUDE,
          name: 'DemoUtils',
          active: 'true',
          access: 'package_private',
          script: SCRIPT,
          sys_scope: APP,
          sys_package: 'p'.repeat(32),
          sys_update_name: `sys_script_include_${INCLUDE}`,
          sys_created_on: '2026-01-01 00:00:00',
          sys_updated_on: '2026-01-02 00:00:00',
          sys_mod_count: '4',
          api_name: 'x_1_demo.DemoUtils',
        },
      ],
      ...overrides.tables,
    },
    counts: overrides.counts,
    fail: overrides.fail,
  });
}

// The dictionary row and the dictionary *table* share a key in the map above;
// the record row lives in sys_dictionary_rows so the two reads stay separate.
function instance(overrides = {}) {
  const sdk = demoInstance(overrides);
  // A sys_dictionary record read: sys_id=<DICTIONARY> returns the row itself.
  const dictionaryRecords = [row({
    sys_id: DICTIONARY,
    name: 'x_1_demo_cfg',
    element: 'name',
    internal_type: 'string',
    column_label: 'Name',
    active: 'true',
    max_length: '40',
    sys_scope: APP,
  })];
  const original = sdk.listStrict.bind(sdk);
  sdk.listStrict = async (table, params) => {
    const query = params.get('sysparm_query') || '';
    // Dictionary *definitions* are read with nameIN…; the record read is sys_id=…
    if (table === 'sys_dictionary' && query.startsWith('sys_id=')) {
      sdk.calls.push({ method: 'listStrict', table, query, display: params.get('sysparm_display_value') });
      return dictionaryRecords.map((record) => {
        const shaped = {};
        for (const [field, value] of Object.entries(record)) shaped[field] = wrapCell(value);
        return shaped;
      });
    }
    return original(table, params);
  };
  return sdk;
}

function tempDir(t, label) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `jsn-app-pull-${label}-`));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const SECOND = 'e'.repeat(32);

/** A project whose only record intent is one committed deletion of INCLUDE. */
function tombstoneProject(t, dir) {
  fs.mkdirSync(path.join(dir, 'records', 'sys_script_include'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'code'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'app.js'), appJsText({
    name: 'Demo App', scope: 'x_1_demo', sysId: APP, version: '1.2.3',
    backend: 'update-set', description: 'A demo application',
  }), 'utf8');
  const file = path.join(dir, 'records', 'sys_script_include', 'DemoUtils.deleted.json');
  fs.writeFileSync(file, `${JSON.stringify({
    sys_id: INCLUDE, table: 'sys_script_include', deleted: true, name: 'DemoUtils',
  }, null, 2)}\n`, 'utf8');
  return { file, bytes: fs.readFileSync(file) };
}

/** The demo instance plus a second sys_script_include row in the same table. */
function instanceWithUnrelatedInclude() {
  return instance({
    tables: {
      sys_metadata: [
        { sys_id: INCLUDE, sys_scope: APP, sys_class_name: 'sys_script_include', sys_update_name: `sys_script_include_${INCLUDE}`, sys_name: 'DemoUtils' },
        { sys_id: SECOND, sys_scope: APP, sys_class_name: 'sys_script_include', sys_update_name: `sys_script_include_${SECOND}`, sys_name: 'OtherUtils' },
        { sys_id: DICTIONARY, sys_scope: APP, sys_class_name: 'sys_dictionary', sys_update_name: `sys_dictionary_${DICTIONARY}`, sys_name: 'x_1_demo_cfg.name' },
      ],
      sys_script_include: [
        { sys_id: INCLUDE, name: 'DemoUtils', active: 'true', script: SCRIPT, sys_scope: APP },
        { sys_id: SECOND, name: 'OtherUtils', active: 'true', script: 'var OtherUtils = Class.create();\n', sys_scope: APP },
      ],
    },
  });
}

test('a committed tombstone keeps its row out of the plan, and its file untouched', async (t) => {
  const dir = tempDir(t, 'tombstone-plan');
  const { file, bytes } = tombstoneProject(t, dir);

  assert.equal(readProjectTombstones(dir).size, 1, 'the deletion is read as intent');
  const plan = planProjectFiles(await pullApplication(instance(), 'x_1_demo'), {
    format: 'json',
    tombstones: readProjectTombstones(dir),
  });

  assert.equal([...plan.files.keys()].some(location => location.includes('DemoUtils')), false,
    'the tombstoned identity is not planned as a live record');
  assert.deepEqual(plan.tombstoned, [{
    table: 'sys_script_include',
    sys_id: INCLUDE,
    tombstone: 'records/sys_script_include/DemoUtils.deleted.json',
    instance_holds: true,
  }]);

  const applied = applyProjectPlan(dir, plan);
  assert.equal(fs.existsSync(path.join(dir, 'records/sys_script_include/DemoUtils.json')), false);
  assert.ok(applied.written.includes('records/sys_dictionary/x_1_demo_cfg.name.json'),
    'an unrelated record still pulls');
  assert.deepEqual(fs.readFileSync(file), bytes, 'the tombstone is byte-identical');
});

test('a tombstone whose row the instance no longer has is not a conflict', async (t) => {
  const dir = tempDir(t, 'tombstone-gone');
  const { file, bytes } = tombstoneProject(t, dir);
  const sdk = instance({
    tables: {
      sys_metadata: [
        { sys_id: DICTIONARY, sys_scope: APP, sys_class_name: 'sys_dictionary', sys_update_name: `sys_dictionary_${DICTIONARY}`, sys_name: 'x_1_demo_cfg.name' },
      ],
      sys_script_include: [],
    },
  });

  const plan = planProjectFiles(await pullApplication(sdk, 'x_1_demo'), {
    tombstones: readProjectTombstones(dir),
  });
  assert.deepEqual(plan.tombstoned, []);
  applyProjectPlan(dir, plan);
  assert.deepEqual(fs.readFileSync(file), bytes, 'the tombstone is left alone');
});

test('an unrelated record in the same table still pulls beside a tombstone', async (t) => {
  const dir = tempDir(t, 'tombstone-sibling');
  const { file, bytes } = tombstoneProject(t, dir);
  const plan = planProjectFiles(await pullApplication(instanceWithUnrelatedInclude(), 'x_1_demo'), {
    format: 'json',
    tombstones: readProjectTombstones(dir),
  });

  const locations = [...plan.files.keys()].sort();
  assert.ok(locations.includes('records/sys_script_include/OtherUtils.json'),
    `the live sibling is planned: ${locations.join(', ')}`);
  assert.equal(locations.some(location => location.includes('DemoUtils')), false);

  applyProjectPlan(dir, plan);
  assert.ok(fs.existsSync(path.join(dir, 'records/sys_script_include/OtherUtils.json')));
  assert.deepEqual(fs.readFileSync(file), bytes);
});

test('strips only the platform’s own columns', () => {
  for (const field of ['sys_id', 'sys_scope', 'sys_update_name', 'sys_created_on', 'sys_tags', 'api_name', '_context']) {
    assert.equal(isStrippedField(field), true, `${field} is the platform's`);
  }
  for (const field of ['name', 'script', 'element', 'active', 'internal_type']) {
    assert.equal(isStrippedField(field), false, `${field} is authored`);
  }
});

test('a record splits into fields and lifted code by dictionary type', () => {
  const types = new Map([
    ['sys_script_include.script', 'script_plain'],
    ['sys_script_include.name', 'string'],
  ]);
  const split = splitRecordFields('sys_script_include', {
    sys_id: INCLUDE,
    name: 'DemoUtils',
    script: SCRIPT,
    active: 'true',
    empty_value: '',
  }, types);

  assert.deepEqual(split.fields, { name: 'DemoUtils', active: 'true' });
  assert.deepEqual(split.code, { script: SCRIPT });
});

test('an empty script is kept: the column exists and holds nothing', () => {
  const types = new Map([['sys_dictionary.calculation', 'script']]);
  const split = splitRecordFields('sys_dictionary', {
    name: 'x_1_demo_cfg',
    element: 'name',
    calculation: '',
    internal_type: 'string',
  }, types);

  assert.deepEqual(split.code, { calculation: '' }, 'the empty script is a value, not an absence');
  assert.deepEqual(split.fields, { name: 'x_1_demo_cfg', element: 'name', internal_type: 'string' },
    'empty metadata fields are still skipped');
});

test('an inherited script column is still lifted, by its element name', () => {
  const split = splitRecordFields('sys_ui_action', { name: 'Do', client_script: 'function () {}' }, new Map());
  assert.deepEqual(split.code, { client_script: 'function () {}' });
  assert.deepEqual(split.fields, { name: 'Do' });
});

test('the application resolves by scope and reports an ambiguous name', async () => {
  const sdk = instance();
  const app = await resolveApplication(sdk, 'x_1_demo');
  assert.equal(app.sys_id, APP);
  assert.equal(app.name, 'Demo App');
  assert.equal(app.version, '1.2.3');

  const ambiguous = fakeInstance({
    tables: {
      sys_app: [
        { sys_id: APP, name: 'Shared', scope: 'global' },
        { sys_id: 'f'.repeat(32), name: 'Shared', scope: 'x_2_shared' },
      ],
    },
  });
  await assert.rejects(resolveApplication(ambiguous, 'Shared'), (error) => {
    assert.equal(error.code, 'usage_error');
    assert.match(error.message, /matches 2 applications/);
    return true;
  });
});

test('an identifier that would change the query is refused, not escaped', async () => {
  await assert.rejects(resolveApplication(fakeInstance(), 'x_1_demo,global'), (error) => {
    assert.equal(error.code, 'usage_error');
    assert.match(error.message, /Unsafe identifier/);
    return true;
  });
});

test('a short read is an error, not an inventory', async () => {
  const sdk = fakeInstance({ tables: { sys_metadata: [] }, counts: { sys_metadata: 5 } });
  await assert.rejects(
    readAll(sdk, 'sys_metadata', { query: 'sys_scope=global', fields: 'sys_id' }),
    (error) => {
      assert.equal(error.code, 'api_error');
      assert.match(error.message, /counted 5 sys_metadata rows/);
      return true;
    });
});

test('inventory paging is ordered by sys_id and keeps the caller sort', async () => {
  const sdk = fakeInstance({ tables: { sys_metadata: [] } });
  await readAll(sdk, 'sys_metadata', { query: 'sys_scope=global', fields: 'sys_id' });
  await readAll(sdk, 'sys_metadata', { query: 'sys_scope=global^ORDERBYname', fields: 'sys_id' });
  const reads = sdk.calls.filter(call => call.method === 'listStrict');
  assert.equal(reads[0].query, 'sys_scope=global^ORDERBYsys_id');
  assert.equal(reads[1].query, 'sys_scope=global^ORDERBYname^ORDERBYsys_id');
});

test('a page that repeats a row is refused even when the count matches', async () => {
  const total = ['1', '2', '3', '4'].map(digit => digit.repeat(32));
  // Page two returns page one's first row again and never returns the last
  // record: four rows arrive for a stored count of four, so the row count alone
  // says the read is complete.
  const pages = [[{ sys_id: total[0] }, { sys_id: total[1] }], [{ sys_id: total[2] }, { sys_id: total[0] }]];
  const calls = [];
  const sdk = {
    async listStrict(table, params) {
      calls.push({ method: 'listStrict', table, query: params.get('sysparm_query'), offset: Number(params.get('sysparm_offset')) });
      return pages[calls.length - 1] || [];
    },
    async aggregateCount() { return 4; },
    async create() { calls.push({ method: 'create' }); throw new Error('the pull must not create'); },
    async update() { calls.push({ method: 'update' }); throw new Error('the pull must not update'); },
    async delete() { calls.push({ method: 'delete' }); throw new Error('the pull must not delete'); },
    async get() { calls.push({ method: 'get' }); throw new Error('the pull must not read through get'); },
  };

  await assert.rejects(
    readAll(sdk, 'sys_metadata', { query: 'sys_scope=global', fields: 'sys_id', pageSize: 2 }),
    (error) => {
      assert.equal(error.code, 'api_error');
      assert.match(error.message, new RegExp(`sys_metadata row ${total[0]} on more than one page`));
      assert.match(error.message, /nothing was changed/);
      return true;
    });
  assert.deepEqual(calls.filter(call => call.method !== 'listStrict'), []);
  assert.ok(calls.every(call => call.query === 'sys_scope=global^ORDERBYsys_id'));
});

test('deleted metadata rows are counted, not pulled', async () => {
  const sdk = instance();
  const metadata = await readMetadataRecords(sdk, APP);
  assert.equal(metadata.records.length, 2);
  assert.equal(metadata.deleted, 1);
  assert.deepEqual(metadata.records.map(entry => entry.table).sort(), ['sys_dictionary', 'sys_script_include']);
});

test('a pull reads every record and reports what it cannot represent', async () => {
  const sdk = instance();
  const model = await pullApplication(sdk, 'x_1_demo');

  assert.equal(model.app.sys_id, APP);
  assert.equal(model.records.length, 2);
  assert.deepEqual(model.metadata, { total: 3, counted: true, listed: 2, deleted: 1 });
  assert.deepEqual(model.businessTables, ['x_1_demo_cfg']);
  assert.deepEqual(model.unreadable, []);
  assert.deepEqual(model.notRepresentable, ['user_role']);

  const include = model.records.find(record => record.table === 'sys_script_include');
  assert.deepEqual(include.fields, { name: 'DemoUtils', active: 'true', access: 'package_private' });
  assert.deepEqual(include.code, { script: SCRIPT });

  const dictionary = model.records.find(record => record.table === 'sys_dictionary');
  assert.deepEqual(dictionary.fields, {
    name: 'x_1_demo_cfg', element: 'name', internal_type: 'string', column_label: 'Name',
    active: 'true', max_length: '40',
  });
  assert.deepEqual(dictionary.code, {});
});

test('a source-controlled application with captured updates is refused (KB0715422)', async () => {
  const sdk = instance({
    tables: { sys_repo_config: [{ sys_app: APP, sys_id: '1'.repeat(32), url: 'https://git.example/repo', current_branch: 'main' }] },
    counts: { sys_update_version: 12 },
  });
  await assert.rejects(pullApplication(sdk, 'x_1_demo'), (error) => {
    assert.equal(error.code, 'mixed_deployment');
    assert.match(error.message, /KB0715422/);
    assert.match(error.message, /git\.example/);
    return true;
  });
});

test('a source-controlled application with captured updates pulls when --allow-mixed is explicit', async () => {
  const sdk = instance({
    tables: { sys_repo_config: [{ sys_app: APP, sys_id: '1'.repeat(32), url: 'https://git.example/repo', current_branch: 'main' }] },
    counts: { sys_update_version: 12 },
  });
  const model = await pullApplication(sdk, 'x_1_demo', { allowMixed: true });
  assert.equal(model.app.scope, 'x_1_demo');
  assert.equal(model.records.length, 2);
});

test('an unreadable record blocks the pull unless --partial is explicit', async () => {
  const sdk = instance({ fail: { sys_script_include: 'ACL restricted' } });
  await assert.rejects(pullApplication(sdk, 'x_1_demo'), (error) => {
    assert.equal(error.code, 'unreadable_records');
    assert.match(error.message, /sys_script_include/);
    assert.match(error.hint, /--partial/);
    return true;
  });

  const partial = instance({ fail: { sys_script_include: 'ACL restricted' } });
  const model = await pullApplication(partial, 'x_1_demo', { allowPartial: true });
  assert.equal(model.records.length, 1, 'the readable record is still written');
  assert.equal(model.unreadable.length, 1);
  assert.match(model.unreadable[0].reason, /ACL restricted/);
});

test('the plan is deterministic, with stable slugs and code paths', async () => {
  const sdk = instance();
  const model = await pullApplication(sdk, 'x_1_demo');
  const first = planProjectFiles(model, { backend: 'package', format: 'json' });
  const second = planProjectFiles(model, { backend: 'package', format: 'json' });

  assert.deepEqual([...first.files.keys()].sort(), [
    'code/sys_script_include/DemoUtils.script.js',
    'records/sys_dictionary/x_1_demo_cfg.name.json',
    'records/sys_script_include/DemoUtils.json',
  ]);
  for (const [location, contents] of first.files) {
    assert.equal(second.files.get(location), contents, `${location} is byte-identical on a re-plan`);
  }
  const record = JSON.parse(first.files.get('records/sys_script_include/DemoUtils.json'));
  assert.deepEqual(record, {
    sys_id: INCLUDE,
    table: 'sys_script_include',
    fields: { access: 'package_private', active: 'true', name: 'DemoUtils' },
    code: { script: 'code/sys_script_include/DemoUtils.script.js' },
  });
  assert.match(first.appJs, /"backend": "package"/);
  assert.match(first.appJs, new RegExp(`"sys_id": "${APP}"`));
});

test('two records with the same display name get distinct files, by identity', () => {
  const model = {
    app: { name: 'Demo', scope: 'x_1_demo', sys_id: APP, version: '1.0.0', description: '' },
    records: [
      { sys_id: INCLUDE, table: 'sys_ui_section', fields: { name: 'room' }, code: {} },
      { sys_id: 'f'.repeat(32), table: 'sys_ui_section', fields: { name: 'room' }, code: {} },
    ],
  };
  const plan = planProjectFiles(model, { format: 'json' });
  const locations = [...plan.files.keys()].filter(location => location.startsWith('records/')).sort();
  assert.deepEqual(locations, [
    `records/sys_ui_section/room-${'f'.repeat(8)}.json`,
    'records/sys_ui_section/room.json',
  ]);
});

test('a name that differs only by case is still one file on a case-insensitive disk', () => {
  const model = {
    app: { name: 'Demo', scope: 'x_1_demo', sys_id: APP, version: '1.0.0', description: '' },
    records: [
      { sys_id: INCLUDE, table: 'sys_ui_section', fields: { name: 'Room' }, code: {} },
      { sys_id: 'f'.repeat(32), table: 'sys_ui_section', fields: { name: 'room' }, code: {} },
    ],
  };
  const plan = planProjectFiles(model, { format: 'json' });
  const locations = [...plan.files.keys()].filter(location => location.startsWith('records/')).sort();
  assert.equal(locations.length, 2);
  assert.equal(new Set(locations.map(location => location.toLowerCase())).size, 2,
    `case-only differences collide on macOS and Windows: ${locations.join(', ')}`);
  assert.ok(locations.includes('records/sys_ui_section/Room.json'));
  assert.ok(locations.includes(`records/sys_ui_section/room-${'f'.repeat(8)}.json`));
});

test('a fresh plan writes the project, and the second apply writes nothing', async (t) => {
  const dir = tempDir(t, 'apply');
  const sdk = instance();
  const model = await pullApplication(sdk, 'x_1_demo');
  const plan = planProjectFiles(model, { format: 'json' });

  const first = applyProjectPlan(dir, plan);
  assert.deepEqual(first.written.sort(), [
    'app.js',
    'code/sys_script_include/DemoUtils.script.js',
    'records/sys_dictionary/x_1_demo_cfg.name.json',
    'records/sys_script_include/DemoUtils.json',
  ]);
  assert.equal(first.unchanged, 0);

  const project = readAppProject(dir);
  assert.equal(project.app.scope, 'x_1_demo');
  assert.equal(project.records.length, 2);
  assert.equal(project.records.find(record => record.table === 'sys_script_include').code.script.text, SCRIPT);

  const second = applyProjectPlan(dir, plan);
  assert.deepEqual(second.written, []);
  assert.equal(second.unchanged, 3);
  assert.equal(second.removed.length, 0);
});

test('a local edit blocks the pull by name, and --force replaces it', async (t) => {
  const dir = tempDir(t, 'local-edit');
  const sdk = instance();
  const model = await pullApplication(sdk, 'x_1_demo');
  const plan = planProjectFiles(model, { format: 'json' });
  applyProjectPlan(dir, plan);

  const edited = path.join(dir, 'code/sys_script_include/DemoUtils.script.js');
  fs.writeFileSync(edited, 'var DemoUtils = Class.create(); // local edit\n', 'utf8');
  const extra = path.join(dir, 'records/sys_script_include/Extra.json');
  fs.writeFileSync(extra, '{}\n', 'utf8');

  const comparison = compareProjectPlan(dir, plan);
  assert.deepEqual(comparison.edited, ['code/sys_script_include/DemoUtils.script.js']);
  assert.deepEqual(comparison.extra, ['records/sys_script_include/Extra.json']);

  assert.throws(() => applyProjectPlan(dir, plan), (error) => {
    assert.equal(error.code, 'local_edits');
    assert.match(error.message, /code\/sys_script_include\/DemoUtils\.script\.js/);
    assert.match(error.message, /Extra\.json/);
    assert.match(error.hint, /--force/);
    return true;
  });
  assert.equal(fs.readFileSync(edited, 'utf8'), 'var DemoUtils = Class.create(); // local edit\n',
    'the refused pull does not touch the local edit');

  const forced = applyProjectPlan(dir, plan, { force: true });
  assert.deepEqual(forced.written, ['code/sys_script_include/DemoUtils.script.js']);
  assert.deepEqual(forced.removed, ['records/sys_script_include/Extra.json']);
  assert.equal(forced.replaced, true);
  assert.equal(fs.readFileSync(edited, 'utf8'), SCRIPT, 'the forced pull restores the instance bytes');
  assert.equal(fs.existsSync(extra), false);
});

test('a dry run reports the plan and writes nothing', async (t) => {
  const dir = tempDir(t, 'dry-run');
  const sdk = instance();
  const plan = planProjectFiles(await pullApplication(sdk, 'x_1_demo'));

  const applied = applyProjectPlan(dir, plan, { dryRun: true });
  assert.equal(applied.written.length, 3);
  assert.deepEqual(fs.readdirSync(dir), []);
});

test('a source-controlled application whose version count cannot be measured is refused', async () => {
  const sdk = instance({
    tables: { sys_repo_config: [{ sys_app: APP, sys_id: '1'.repeat(32), url: 'https://git.example/repo' }] },
    fail: { sys_update_version: 'the Stats API is not readable' },
  });
  await assert.rejects(pullApplication(sdk, 'x_1_demo'), (error) => {
    assert.equal(error.code, 'unverified_deployment');
    assert.match(error.message, /could not be measured/);
    assert.match(error.message, /KB0715422/);
    return true;
  });

  // A measured zero is a confirmed answer, not an unknown one.
  const zero = instance({
    tables: { sys_repo_config: [{ sys_app: APP, sys_id: '1'.repeat(32), url: 'https://git.example/repo' }] },
    counts: { sys_update_version: 0 },
  });
  const model = await pullApplication(zero, 'x_1_demo');
  assert.equal(model.records.length, 2);
});

test('a local manifest change is a conflict, and --force replaces the manifest', async (t) => {
  const dir = tempDir(t, 'manifest');
  const plan = planProjectFiles(await pullApplication(instance(), 'x_1_demo'));
  applyProjectPlan(dir, plan);

  const manifest = path.join(dir, 'app.js');
  fs.writeFileSync(manifest, fs.readFileSync(manifest, 'utf8').replace('"backend": "update-set"', '"backend": "package"'), 'utf8');

  const comparison = compareProjectPlan(dir, plan);
  assert.equal(comparison.appJs, 'differs');
  assert.match(comparison.detail, /backend/);
  assert.throws(() => applyProjectPlan(dir, plan), (error) => {
    assert.equal(error.code, 'local_edits');
    assert.match(error.message, /app\.js/);
    return true;
  });
  assert.match(fs.readFileSync(manifest, 'utf8'), /"backend": "package"/, 'the refusal changes nothing');

  const forced = applyProjectPlan(dir, plan, { force: true });
  assert.ok(forced.written.includes('app.js'));
  assert.match(fs.readFileSync(manifest, 'utf8'), /"backend": "update-set"/);

  // An identical manifest is left untouched.
  const again = compareProjectPlan(dir, plan);
  assert.equal(again.appJs, 'match');
});

test('a linked destination inside the project is refused before anything is written', async (t) => {
  if (process.platform === 'win32') {
    t.skip('creating a directory link needs privileges on Windows');
    return;
  }
  const dir = tempDir(t, 'link');
  const outside = tempDir(t, 'outside');
  fs.symlinkSync(outside, path.join(dir, 'records'), 'dir');

  const plan = planProjectFiles(await pullApplication(instance(), 'x_1_demo'));
  assert.throws(() => applyProjectPlan(dir, plan), (error) => {
    assert.equal(error.code, 'write_error');
    assert.match(error.message, /leaves the project root/);
    return true;
  });
  assert.deepEqual(fs.readdirSync(outside), [], 'nothing was written through the link');
});
test('a project that belongs to another application is refused', async (t) => {
  const dir = tempDir(t, 'other-app');
  fs.writeFileSync(path.join(dir, 'app.js'), appJsText({
    name: 'Other App',
    scope: 'x_2_other',
    sysId: 'f'.repeat(32),
    backend: 'update-set',
  }), 'utf8');

  const plan = planProjectFiles(await pullApplication(instance(), 'x_1_demo'));
  assert.throws(() => applyProjectPlan(dir, plan), (error) => {
    assert.equal(error.code, 'local_edits');
    assert.match(error.message, /app\.js/);
    assert.match(error.message, /x_2_other/);
    return true;
  });
  assert.match(fs.readFileSync(path.join(dir, 'app.js'), 'utf8'), /x_2_other/);
});

// ── grouping (issue #764) ───────────────────────────────────────────────
//
// Grouping a parent and its install-unit children in one record file is source
// layout (app-project.js), so a pull reproduces the layout the project already
// has instead of flattening it. Every case reads an injected instance model:
// no socket, no credential, no instance.

const POLICY = '5'.repeat(32);
const ACTION_A = '6'.repeat(32);
const ACTION_B = '7'.repeat(32);
// The manifest this application pulls to, byte for byte: the round trip
// compares app.js too, so it is built from the same writer the pull uses.
const GROUPED_APP_YAML = appJsText({
  name: 'Demo App', scope: 'x_1_demo', sysId: APP, version: '1.2.3', backend: 'package',
});

function policyRow(fields = { short_description: 'Demo policy', table: 'incident' }) {
  return { table: 'sys_ui_policy', sys_id: POLICY, fields };
}

function actionRow(sysId, field, visible) {
  return { table: 'sys_ui_policy_action', sys_id: sysId, fields: { field, ui_policy: POLICY, visible } };
}

/** The parent record file: canonical key and field order, children last. */
function policyRecord(children) {
  return {
    sys_id: POLICY,
    table: 'sys_ui_policy',
    fields: { short_description: 'Demo policy', table: 'incident' },
    ...(children.length ? { children } : {}),
  };
}

/** A grouped child as a record file writes it: identity, table, sorted fields. */
function groupedChild(row) {
  return {
    sys_id: row.sys_id,
    table: row.table,
    fields: Object.fromEntries(Object.entries(row.fields).sort(([left], [right]) => (left < right ? -1 : 1))),
  };
}

/** The instance rows for a set of records, each with its own sys_metadata row. */
function instanceOf(rows) {
  const tables = {
    sys_app: [{ sys_id: APP, name: 'Demo App', scope: 'x_1_demo', version: '1.2.3' }],
    sys_repo_config: [],
    sys_db_object: [],
    sys_dictionary: [],
    sys_metadata: [],
  };
  for (const row of rows) {
    (tables[row.table] ??= []).push({ sys_id: row.sys_id, sys_scope: APP, ...row.fields });
    tables.sys_metadata.push({
      sys_id: row.sys_id,
      sys_scope: APP,
      sys_class_name: row.table,
      sys_update_name: `${row.table}_${row.sys_id}`,
      sys_name: row.fields.name ?? '',
    });
  }
  return fakeInstance({ tables });
}

function writeRecord(root, table, slug, record) {
  const file = path.join(root, 'records', table, `${slug}.json`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(record, null, 2)}\n`);
}

async function pullInto(root, rows) {
  const model = await pullApplication(instanceOf(rows), 'x_1_demo');
  const grouping = readProjectGrouping(root);
  return { model, grouping, plan: planProjectFiles(model, { backend: 'package', grouping, format: 'json' }) };
}

function snapshotProject(root) {
  const files = new Map();
  for (const file of listProjectFiles(root)) files.set(file, fs.readFileSync(path.join(root, file)));
  files.set('app.js', fs.readFileSync(path.join(root, 'app.js')));
  return files;
}

test('a pull into a grouped project reproduces it byte for byte', async (t) => {
  const dir = tempDir(t, 'grouped-round-trip');
  fs.writeFileSync(path.join(dir, 'app.js'), GROUPED_APP_YAML);
  // Authored order is not sys_id order: the pull keeps the file's own order.
  const children = [groupedChild(actionRow(ACTION_B, 'state', 'true')), groupedChild(actionRow(ACTION_A, 'priority', 'false'))];
  writeRecord(dir, 'sys_ui_policy', 'policy', policyRecord(children));
  const before = snapshotProject(dir);

  // The authored project builds: the grouping is a real project shape, not a
  // fixture the pull alone understands.
  const project = readAppProject(dir);
  assert.ok(buildPackageZip(project, { now: new Date('2026-11-26T12:34:56Z') }).zip.length > 0);

  const { model, plan } = await pullInto(dir, [policyRow(), actionRow(ACTION_A, 'priority', 'false'), actionRow(ACTION_B, 'state', 'true')]);
  assert.equal(model.records.length, 3, 'the instance carries the parent and both children');
  assert.deepEqual([...plan.files.keys()], ['records/sys_ui_policy/policy.json'],
    'the two children are written into the parent file, not beside it');
  assert.deepEqual(plan.grouping.grouped, [
    { file: 'records/sys_ui_policy/policy.json', table: 'sys_ui_policy', sys_id: POLICY, children: 2 },
  ]);

  const applied = applyProjectPlan(dir, plan);
  assert.deepEqual(applied.written, [], 'nothing differs from the authored project');
  assert.equal(applied.unchanged, 1);

  const after = snapshotProject(dir);
  assert.deepEqual([...after.keys()].sort(), [...before.keys()].sort());
  for (const [file, bytes] of before) {
    assert.ok(after.get(file).equals(bytes), `${file} is byte-identical`);
  }
});

test('a pull into a project with no grouping stays one file per record', async (t) => {
  const dir = tempDir(t, 'grouped-flat');
  const { plan } = await pullInto(dir, [policyRow(), actionRow(ACTION_A, 'priority', 'true')]);

  assert.deepEqual([...plan.files.keys()].sort(), [
    'records/sys_ui_policy/Demo-policy.json',
    `records/sys_ui_policy_action/${ACTION_A}.json`,
  ], 'nothing on disk claims the action, so it is its own file');
  assert.deepEqual(plan.grouping, { grouped: [], dropped: [], ungrouped: [] });
  const parent = JSON.parse(plan.files.get('records/sys_ui_policy/Demo-policy.json'));
  assert.equal(Object.hasOwn(parent, 'children'), false, 'the pull does not invent a grouping');
});

test('a child the project does not list is written as its own file', async (t) => {
  const dir = tempDir(t, 'grouped-unlisted');
  fs.writeFileSync(path.join(dir, 'app.js'), GROUPED_APP_YAML);
  writeRecord(dir, 'sys_ui_policy', 'policy', policyRecord([groupedChild(actionRow(ACTION_A, 'priority', 'true'))]));

  const { plan } = await pullInto(dir, [policyRow(), actionRow(ACTION_A, 'priority', 'true'), actionRow(ACTION_B, 'state', 'true')]);

  assert.deepEqual([...plan.files.keys()].sort(), [
    'records/sys_ui_policy/policy.json',
    `records/sys_ui_policy_action/${ACTION_B}.json`,
  ], 'the listed child stays grouped; the unlisted one is its own record');
  const action = JSON.parse(plan.files.get(`records/sys_ui_policy_action/${ACTION_B}.json`));
  assert.equal(action.table, 'sys_ui_policy_action');
  assert.equal(Object.hasOwn(action, 'children'), false);
  assert.deepEqual(plan.grouping.dropped, []);
});

test('a grouped child the instance no longer has is dropped, and reported', async (t) => {
  const dir = tempDir(t, 'grouped-removed');
  fs.writeFileSync(path.join(dir, 'app.js'), GROUPED_APP_YAML);
  writeRecord(dir, 'sys_ui_policy', 'policy', policyRecord([
    groupedChild(actionRow(ACTION_A, 'priority', 'true')),
    groupedChild(actionRow(ACTION_B, 'state', 'true')),
  ]));

  const { plan } = await pullInto(dir, [policyRow(), actionRow(ACTION_A, 'priority', 'true')]);
  assert.deepEqual(plan.grouping.dropped, [{
    file: 'records/sys_ui_policy/policy.json',
    parent_table: 'sys_ui_policy',
    parent_sys_id: POLICY,
    table: 'sys_ui_policy_action',
    sys_id: ACTION_B,
  }]);

  // Removing a line the project authored is a local change like any other: it
  // needs --force, and the refusal writes nothing.
  assert.throws(() => applyProjectPlan(dir, plan), (error) => {
    assert.equal(error.code, 'local_edits');
    assert.match(error.message, /records\/sys_ui_policy\/policy\.json/);
    return true;
  });
  const untouched = JSON.parse(fs.readFileSync(path.join(dir, 'records/sys_ui_policy/policy.json'), 'utf8'));
  assert.equal(untouched.children.length, 2, 'the refused pull does not drop the child');

  applyProjectPlan(dir, plan, { force: true });
  const written = JSON.parse(fs.readFileSync(path.join(dir, 'records/sys_ui_policy/policy.json'), 'utf8'));
  assert.deepEqual(written.children.map(child => child.sys_id), [ACTION_A], 'the parent keeps the child it still has');
  assert.equal(written.table, 'sys_ui_policy', 'the parent stays a normal record');
  assert.equal(readAppProject(dir).records[0].children.length, 1);
});

test('a parent that lost every grouped child is written as a normal record', async (t) => {
  const dir = tempDir(t, 'grouped-last-child');
  fs.writeFileSync(path.join(dir, 'app.js'), GROUPED_APP_YAML);
  writeRecord(dir, 'sys_ui_policy', 'policy', policyRecord([groupedChild(actionRow(ACTION_A, 'priority', 'true'))]));

  const { plan } = await pullInto(dir, [policyRow()]);
  assert.deepEqual(plan.grouping.grouped, []);
  assert.deepEqual(plan.grouping.dropped.map(entry => entry.sys_id), [ACTION_A]);

  applyProjectPlan(dir, plan, { force: true });
  const written = JSON.parse(fs.readFileSync(path.join(dir, 'records/sys_ui_policy/policy.json'), 'utf8'));
  assert.equal(Object.hasOwn(written, 'children'), false, 'no empty children array is left behind');
  assert.equal(readAppProject(dir).records.length, 1);
});

test('pulling a grouped project twice is idempotent', async (t) => {
  const dir = tempDir(t, 'grouped-idempotent');
  fs.writeFileSync(path.join(dir, 'app.js'), GROUPED_APP_YAML);
  writeRecord(dir, 'sys_ui_policy', 'policy', policyRecord([groupedChild(actionRow(ACTION_A, 'priority', 'true'))]));

  // The instance disagrees about one field, so the first pull rewrites the
  // parent file — and must keep the child in it.
  const rows = [policyRow({ short_description: 'Changed on the instance', table: 'incident' }), actionRow(ACTION_A, 'priority', 'true')];
  const first = await pullInto(dir, rows);
  applyProjectPlan(dir, first.plan, { force: true });
  const afterFirst = fs.readFileSync(path.join(dir, 'records/sys_ui_policy/policy.json'), 'utf8');
  assert.deepEqual(JSON.parse(afterFirst).children.map(child => child.sys_id), [ACTION_A]);

  const second = await pullInto(dir, rows);
  assert.deepEqual([...second.plan.files.keys()], ['records/sys_ui_policy/policy.json']);
  const applied = applyProjectPlan(dir, second.plan);
  assert.deepEqual(applied.written, [], 'the second pull writes nothing');
  assert.equal(applied.removed.length, 0);
  assert.equal(fs.readFileSync(path.join(dir, 'records/sys_ui_policy/policy.json'), 'utf8'), afterFirst);
});

test('a file that claims a child which cannot be grouped keeps it in its own file', async (t) => {
  const dir = tempDir(t, 'grouped-unpairable');
  fs.writeFileSync(path.join(dir, 'app.js'), GROUPED_APP_YAML);
  // A script include is not a known child of a UI policy: the project is
  // invalid, and the pull must not write the pairing back.
  writeRecord(dir, 'sys_ui_policy', 'policy', policyRecord([
    { sys_id: INCLUDE, table: 'sys_script_include', fields: { name: 'DemoUtils' } },
  ]));

  const { plan } = await pullInto(dir, [
    policyRow(),
    { table: 'sys_script_include', sys_id: INCLUDE, fields: { name: 'DemoUtils' } },
  ]);
  assert.equal(plan.grouping.ungrouped.length, 1);
  assert.match(plan.grouping.ungrouped[0].reason, /no install-unit decision/);
  assert.deepEqual([...plan.files.keys()].sort(), [
    'records/sys_script_include/DemoUtils.json',
    'records/sys_ui_policy/policy.json',
  ]);
  assert.equal(Object.hasOwn(JSON.parse(plan.files.get('records/sys_ui_policy/policy.json')), 'children'), false);
});

// ── destination reservation (#763, #764) ────────────────────────────────
//
// A pull writes files into a project that already has intent on disk. Two
// destinations must never be taken by a derived name: a tombstone's
// `<slug>.deleted.json`, and a code path another record already authored.

test('a live record named like a tombstone does not take the tombstone path', async (t) => {
  const dir = tempDir(t, 'tombstone-name');
  fs.writeFileSync(path.join(dir, 'app.js'), GROUPED_APP_YAML);
  const tombstoneFile = path.join(dir, 'records', 'sys_script_include', 'DemoUtils.deleted.json');
  fs.mkdirSync(path.dirname(tombstoneFile), { recursive: true });
  fs.writeFileSync(tombstoneFile, `${JSON.stringify({
    sys_id: INCLUDE, table: 'sys_script_include', deleted: true, name: 'DemoUtils',
  }, null, 2)}\n`);

  // The instance still holds a live record whose name derives exactly the
  // tombstone's file stem. Writing it back unchanged would replace the committed
  // delete with a record, so the live record is the one that moves.
  const model = await pullApplication(instanceOf([
    { table: 'sys_script_include', sys_id: SECOND, fields: { name: 'DemoUtils.deleted' } },
  ]), 'x_1_demo');
  const tombstones = readProjectTombstones(dir);
  const grouping = readProjectGrouping(dir);
  const plan = planProjectFiles(model, { backend: 'package', tombstones, grouping, format: 'json' });

  assert.equal(plan.files.has('records/sys_script_include/DemoUtils.deleted.json'), false,
    'the tombstone path is never a plan destination');
  const live = [...plan.files.keys()].filter(location => location.startsWith('records/sys_script_include/'));
  assert.equal(live.length, 1, JSON.stringify(live));
  assert.match(live[0], /^records\/sys_script_include\/DemoUtils\.deleted-[0-9a-f]{8}\.json$/);

  applyProjectPlan(dir, plan, { force: true });
  assert.deepEqual(JSON.parse(fs.readFileSync(tombstoneFile, 'utf8')), {
    sys_id: INCLUDE, table: 'sys_script_include', deleted: true, name: 'DemoUtils',
  }, 'the delete intent is still on disk');
});

test('a generated code path never overwrites an authored one', async (t) => {
  const dir = tempDir(t, 'code-reservation');
  fs.writeFileSync(path.join(dir, 'app.js'), GROUPED_APP_YAML);
  const authored = 'code/sys_script_include/DemoUtils.script.js';
  fs.mkdirSync(path.join(dir, 'code', 'sys_script_include'), { recursive: true });
  fs.writeFileSync(path.join(dir, authored), '// authored by the helper record\n');
  writeRecord(dir, 'sys_script_include', 'helper', {
    sys_id: INCLUDE,
    table: 'sys_script_include',
    fields: { name: 'Helper' },
    code: { script: authored },
  });

  // This record's derived name is also DemoUtils, so its generated code path is
  // the authored one. The reservation makes the generated file move instead of
  // replacing the helper's script.
  const model = await pullApplication(instanceOf([
    { table: 'sys_script_include', sys_id: SECOND, fields: { name: 'DemoUtils', script: '// generated' } },
  ]), 'x_1_demo');
  const grouping = readProjectGrouping(dir);
  const plan = planProjectFiles(model, { backend: 'package', grouping, format: 'json' });

  assert.equal(plan.files.has(authored), false, 'the authored path is not rewritten');
  assert.equal(fs.readFileSync(path.join(dir, authored), 'utf8'), '// authored by the helper record\n');
  const generated = [...plan.files.keys()].filter(location => location.startsWith('code/sys_script_include/'));
  assert.deepEqual(generated, [`code/sys_script_include/DemoUtils-${SECOND.slice(0, 8)}.script.js`]);
  assert.equal(plan.files.get(generated[0]), '// generated');
});

test('a .js parent keeps its children through pull', async (t) => {
  const dir = tempDir(t, 'single-file-group');
  fs.writeFileSync(path.join(dir, 'app.js'), GROUPED_APP_YAML);
  const file = path.join(dir, 'records', 'sys_ui_policy', 'policy.js');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, [
    'export default {',
    `  sys_id: '${POLICY}',`,
    "  table: 'sys_ui_policy',",
    "  fields: { short_description: 'Demo policy', table: 'incident' },",
    '  children: [',
    '    {',
    `      sys_id: '${ACTION_A}',`,
    "      table: 'sys_ui_policy_action',",
    "      fields: { field: 'priority', ui_policy: '" + POLICY + "', visible: 'true' },",
    '    },',
    '  ],',
    '};',
    '',
  ].join('\n'));

  const { plan } = await pullInto(dir, [policyRow(), actionRow(ACTION_A, 'priority', 'true')]);
  assert.deepEqual([...plan.files.keys()], ['records/sys_ui_policy/policy.js'],
    'the parent stays a single-file record; the child is written into it');
  assert.deepEqual(plan.grouping.grouped, [
    { file: 'records/sys_ui_policy/policy.js', table: 'sys_ui_policy', sys_id: POLICY, children: 1 },
  ]);

  applyProjectPlan(dir, plan, { force: true });
  const project = readAppProject(dir);
  assert.equal(project.records.length, 1);
  assert.deepEqual(project.records[0].children.map(child => child.sys_id), [ACTION_A]);
  assert.equal(project.records[0].file, 'records/sys_ui_policy/policy.js');
});

// ── the command ─────────────────────────────────────────────────────────

async function runPull(args, app) {
  await yargs(['app', ...args]).strictCommands().strictOptions()
    .option('json', { type: 'boolean' }).option('format', { type: 'string' })
    .option('get', { type: 'string' })
    .option('profile', { type: 'string' }).option('instance', { type: 'string' })
    .command(appCmd(handler => argv => handler(argv, app)))
    .fail((message, error) => { throw error || new Error(message); }).parse();
}

function commandApp(sdk) {
  const app = {
    sdk,
    ok: (data, opts) => { app.reported = { data, opts }; },
    requireInstance: () => {},
    getEffectiveInstance: () => INSTANCE,
    output: { getFormat: () => 'json' },
    config: { profiles: {}, activeProfile: null },
  };
  return app;
}

test('jsn app pull downloads the application and writes only local files', async (t) => {
  const dir = tempDir(t, 'command');
  const sdk = instance();
  const app = commandApp(sdk);

  await runPull(['pull', 'x_1_demo', '--dir', dir, '--json'], app);

  const { data } = app.reported;
  assert.equal(data.app, 'Demo App');
  assert.equal(data.scope, 'x_1_demo');
  assert.equal(data.records.total, 2);
  assert.equal(data.code_files, 0);
  assert.equal(data.written_to_instance, false);
  assert.equal(data.dry_run, false);
  assert.deepEqual(data.written.sort(), [
    'app.js',
    'records/sys_dictionary/x_1_demo_cfg.name.js',
    'records/sys_script_include/DemoUtils.js',
  ]);
  assert.deepEqual(data.excluded.deleted, 1);
  assert.deepEqual(data.excluded.business_data_tables, ['x_1_demo_cfg']);
  assert.equal(readAppProject(dir).records.length, 2);

  // Read-only on the instance: the pulls the fake exposes are the only calls,
  // and no mutating method on the client was reached.
  assert.ok(sdk.calls.every(call => ['listStrict', 'aggregateCount'].includes(call.method)),
    `unexpected call: ${JSON.stringify(sdk.calls.map(call => call.method))}`);
  assert.ok(sdk.calls.filter(call => call.table === 'sys_metadata').length >= 1);
});

test('jsn app pull reports the grouping it reproduced', async (t) => {
  const dir = tempDir(t, 'command-grouped');
  fs.writeFileSync(path.join(dir, 'app.js'), GROUPED_APP_YAML);
  writeRecord(dir, 'sys_ui_policy', 'policy', policyRecord([groupedChild(actionRow(ACTION_A, 'priority', 'true'))]));
  const app = commandApp(instanceOf([policyRow(), actionRow(ACTION_A, 'priority', 'true')]));

  await runPull(['pull', 'x_1_demo', '--dir', dir, '--json'], app);

  const { data } = app.reported;
  assert.equal(data.records.total, 2);
  assert.deepEqual(data.written, [], 'the grouped project is already what the instance holds');
  assert.deepEqual(data.grouping.grouped, [
    { file: 'records/sys_ui_policy/policy.json', table: 'sys_ui_policy', sys_id: POLICY, children: 1 },
  ]);
  assert.deepEqual(data.grouping.dropped, []);
  assert.deepEqual(data.grouping.ungrouped, []);
});

test('jsn app pull without an application names the candidates and writes nothing', async (t) => {
  const dir = tempDir(t, 'no-target');
  const sdk = instance();
  await assert.rejects(runPull(['pull', '--dir', dir, '--json'], commandApp(sdk)), (error) => {
    assert.equal(error.code, 'usage_error');
    assert.match(error.message, /needs an application/);
    assert.match(error.hint, /x_1_demo/);
    return true;
  });
  assert.deepEqual(fs.readdirSync(dir), []);
});

test('a real SDKClient never reaches the network for a pull that fails on its first read', async () => {
  // The seam proof: the module only calls listStrict/aggregateCount, so a client
  // whose requests all fail still fails as a read, not as a write.
  const client = new SDKClient(INSTANCE, { getAuthHeader: () => 'Basic x' });
  const attempted = [];
  client.request = async (endpoint, options) => {
    attempted.push({ endpoint, method: options?.method });
    throw new Error('offline');
  };
  await assert.rejects(pullApplication(client, 'x_1_demo'));
  assert.ok(attempted.length > 0);
  assert.ok(attempted.every(entry => entry.method === 'GET'), JSON.stringify(attempted.map(entry => entry.method)));
});

/** Restore the process-wide exit status the command layer sets on a conflict. */
function captureExitCode(t) {
  const before = process.exitCode;
  t.after(() => { process.exitCode = before; });
}

test('jsn app pull never writes a tombstoned row back, and exits 1', async (t) => {
  captureExitCode(t);
  process.exitCode = 0;
  const dir = tempDir(t, 'tombstone-command');
  const { file, bytes } = tombstoneProject(t, dir);
  const app = commandApp(instance());

  // --force is the destructive path: it must still not remove the tombstone.
  await runPull(['pull', 'x_1_demo', '--dir', dir, '--force', '--json'], app);

  const { data, opts } = app.reported;
  assert.deepEqual(data.tombstoned, [{
    table: 'sys_script_include',
    sys_id: INCLUDE,
    tombstone: 'records/sys_script_include/DemoUtils.deleted.json',
    instance_holds: true,
  }]);
  assert.equal(data.records.total, 1, 'only the live record is counted as pulled');
  assert.equal(fs.existsSync(path.join(dir, 'records/sys_script_include/DemoUtils.json')), false,
    'the deleted identity is not re-created');
  assert.ok(fs.existsSync(file), '--force cleanup leaves the tombstone in place');
  assert.deepEqual(fs.readFileSync(file), bytes, 'the tombstone is byte-identical');

  assert.equal(process.exitCode, 1, 'a skipped row the instance still holds fails the pull (documented)');
  assert.match(opts.summary, /NOT written/);
  assert.match(opts.summary, /delete the row on the instance and re-pull/);
  assert.match(opts.summary, /remove the tombstone deliberately/);
});

test('jsn app pull leaves a tombstone whose row is gone alone, and exits 0', async (t) => {
  captureExitCode(t);
  process.exitCode = 0;
  const dir = tempDir(t, 'tombstone-command-gone');
  const { file, bytes } = tombstoneProject(t, dir);
  const sdk = instance({
    tables: {
      sys_metadata: [
        { sys_id: DICTIONARY, sys_scope: APP, sys_class_name: 'sys_dictionary', sys_update_name: `sys_dictionary_${DICTIONARY}`, sys_name: 'x_1_demo_cfg.name' },
      ],
      sys_script_include: [],
    },
  });
  const app = commandApp(sdk);

  await runPull(['pull', 'x_1_demo', '--dir', dir, '--json'], app);

  assert.deepEqual(app.reported.data.tombstoned, [], 'no row on the instance means no conflict');
  assert.equal(app.reported.data.records.total, 1);
  assert.equal(process.exitCode, 0);
  assert.ok(fs.existsSync(file));
  assert.deepEqual(fs.readFileSync(file), bytes, 'the tombstone is untouched');
  assert.doesNotMatch(app.reported.opts.summary, /NOT written/);
});

// ── the .js layout and its read guarantees (issue #1000) ─────────────────
//
// Four defects the reader, the writer and the pull shared: a layout read that
// failed or truncated was written out as if complete, a reserved word became a
// binding the reader could not parse, a const-only script include lost its
// body, and `grouping:` in app.js was accepted and ignored.

const SECTION = `${'0'.repeat(31)}1`;
const TABLE_ID = `${'0'.repeat(31)}2`;
const CASE_COLUMN = `${'0'.repeat(31)}3`;
const CASE_OVERRIDE = `${'0'.repeat(31)}4`;
const HUB = `${'0'.repeat(31)}5`;
const ACTION_INPUT = `${'0'.repeat(31)}6`;
const CONST_INCLUDE = `${'0'.repeat(31)}7`;

/** A fake instance with an app row and exactly the tables a case names. */
function instanceWith(tables) {
  return fakeInstance({
    tables: {
      sys_app: [{ sys_id: APP, name: 'Demo App', scope: 'x_1_demo', version: '1.2.3' }],
      sys_repo_config: [],
      sys_db_object: [],
      sys_dictionary: [],
      sys_metadata: [],
      ...tables,
    },
  });
}

test('a refused layout read refuses the pull and writes nothing', async (t) => {
  const dir = tempDir(t, 'layout-refused');
  const sdk = instanceWith({
    sys_metadata: [
      { sys_id: SECTION, sys_scope: APP, sys_class_name: 'sys_ui_section', sys_update_name: `sys_ui_section_${SECTION}`, sys_name: 'Reviews' },
    ],
    sys_ui_section: [{ sys_id: SECTION, caption: 'Reviews', table: 'incident', view: '' }],
  });
  const listStrict = sdk.listStrict.bind(sdk);
  sdk.listStrict = async (table, params) => {
    if (table === 'sys_ui_element') {
      sdk.calls.push({ method: 'listStrict', table, query: params.get('sysparm_query') });
      throw new Error('ACL restricted');
    }
    return listStrict(table, params);
  };

  await assert.rejects(
    runPull(['pull', 'x_1_demo', '--dir', dir, '--json'], commandApp(sdk)),
    (error) => {
      assert.equal(error.code, 'layout_read_failed');
      assert.match(error.message, /sys_ui_element/);
      assert.match(error.hint, /--partial/);
      return true;
    },
  );
  assert.deepEqual(fs.readdirSync(dir), [], 'a refused layout writes nothing');
});

test('a layout read refused under --partial is reported, not silently empty', async (t) => {
  const dir = tempDir(t, 'layout-partial');
  const sdk = instanceWith({
    sys_metadata: [
      { sys_id: SECTION, sys_scope: APP, sys_class_name: 'sys_ui_section', sys_update_name: `sys_ui_section_${SECTION}`, sys_name: 'Reviews' },
    ],
    sys_ui_section: [{ sys_id: SECTION, caption: 'Reviews', table: 'incident', view: '' }],
  });
  const listStrict = sdk.listStrict.bind(sdk);
  sdk.listStrict = async (table, params) => {
    if (table === 'sys_ui_element') throw new Error('ACL restricted');
    return listStrict(table, params);
  };

  const app = commandApp(sdk);
  await runPull(['pull', 'x_1_demo', '--dir', dir, '--partial', '--json'], app);

  assert.equal(app.reported.data.written_to_instance, false);
  assert.match(app.reported.opts.summary, /layout rows not read \(1\)/);
  assert.match(app.reported.opts.summary, /sys_ui_element for sys_ui_section/);
});

test('a layout past one page is read to the end, not truncated', async () => {
  const elements = Array.from({ length: 1001 }, (_, index) => ({
    sys_id: (0x1000 + index).toString(16).padStart(32, '0'),
    sys_ui_section: SECTION,
    element: `field_${index}`,
    position: String(index),
  }));
  const sdk = instanceWith({
    sys_metadata: [
      { sys_id: SECTION, sys_scope: APP, sys_class_name: 'sys_ui_section', sys_update_name: `sys_ui_section_${SECTION}`, sys_name: 'Reviews' },
    ],
    sys_ui_section: [{ sys_id: SECTION, caption: 'Reviews', table: 'incident', view: '' }],
    sys_ui_element: elements,
  });

  const model = await pullApplication(sdk, 'x_1_demo');
  assert.equal(model.records.filter(record => record.table === 'sys_ui_element').length, 1001);

  const pages = sdk.calls.filter(call => call.table === 'sys_ui_element').map(call => call.offset);
  assert.deepEqual(pages, [0, 1000], 'the second page is read from the offset the first one stopped at');
});

test('a column named for a reserved word pulls and reads back', async (t) => {
  const dir = tempDir(t, 'reserved-word');
  const model = await pullApplication(instanceOf([
    { table: 'sys_db_object', sys_id: TABLE_ID, fields: { name: 'incident' } },
    { table: 'sys_dictionary', sys_id: CASE_COLUMN, fields: { name: 'incident', element: 'case', internal_type: 'string', column_label: 'Case' } },
    { table: 'sys_dictionary_override', sys_id: CASE_OVERRIDE, fields: { name: 'incident', element: 'case', base_table: 'task' } },
  ]), 'x_1_demo');

  const plan = planProjectFiles(model, { backend: 'package' });
  const text = plan.files.get('records/sys_db_object/incident.js');
  assert.ok(text, `expected one grouped file, got ${[...plan.files.keys()].join(', ')}`);
  assert.doesNotMatch(text, /const case =/, 'a reserved word is never a generated binding');
  assert.match(text, /const sys_dictionary = /);

  applyProjectPlan(dir, plan, { force: true });
  const project = readAppProject(dir);
  assert.equal(project.records.length, 1);
  const column = project.records[0].children[0];
  assert.equal(column.table, 'sys_dictionary');
  assert.equal(column.fields.element, 'case');
  assert.equal(column.children[0].table, 'sys_dictionary_override');
});

test('a script include whose whole body is one const pulls and reads back', async (t) => {
  const dir = tempDir(t, 'const-body');
  const body = "const EdgeConstants = { STATE: 'open', MAX: 5 };";
  const sdk = instanceOf([
    {
      table: 'sys_script_include',
      sys_id: CONST_INCLUDE,
      fields: { name: 'EdgeConstants', active: 'true', access: 'package_private', script: body },
    },
  ]);
  sdk.tables.sys_dictionary.push({ name: 'sys_script_include', element: 'script', internal_type: 'script_plain' });

  const model = await pullApplication(sdk, 'x_1_demo');
  const plan = planProjectFiles(model, { backend: 'package' });
  assert.deepEqual([...plan.files.keys()], ['records/sys_script_include/EdgeConstants.js']);

  applyProjectPlan(dir, plan, { force: true });
  const project = readAppProject(dir);
  assert.equal(project.records[0].code.script.text, body,
    'the declaration is the script, not envelope metadata to be dropped');
});

test('an app.js grouping rule reaches the pull plan', async (t) => {
  const dir = tempDir(t, 'grouping-rule');
  // The action input names its parent in `u_model`; the built-in rule keys on
  // `model`, so only the project's own rule can join these two records.
  const rows = [
    { table: 'sys_hub_action_type_definition', sys_id: HUB, fields: { name: 'Do the thing', active: 'true' } },
    { table: 'sys_hub_action_input', sys_id: ACTION_INPUT, fields: { label: 'Input one', element: 'target', u_model: HUB } },
  ];

  const plain = planProjectFiles(await pullApplication(instanceOf(rows), 'x_1_demo'), { backend: 'package' });
  assert.equal(plain.files.size, 2, 'no rule, no grouping');

  fs.writeFileSync(path.join(dir, 'app.js'), appJsText({
    name: 'Demo App',
    scope: 'x_1_demo',
    sysId: APP,
    version: '1.2.3',
    backend: 'update-set',
    grouping: { sys_hub_action_type_definition: { sys_hub_action_input: { fk: 'u_model', placement: 'nested' } } },
  }));

  const app = commandApp(instanceOf(rows));
  await runPull(['pull', 'x_1_demo', '--dir', dir, '--json'], app);

  assert.deepEqual(fs.readdirSync(path.join(dir, 'records')), ['sys_hub_action_type_definition'],
    'the child is written into its parent file');
  const project = readAppProject(dir);
  assert.equal(project.records.length, 1);
  assert.equal(project.records[0].children.length, 1);
  assert.equal(project.records[0].children[0].table, 'sys_hub_action_input');
});

test('a layout read that comes back empty for existing parents refuses the pull', async (t) => {
  // A row-level read ACL does not fail: the table API answers 200 with an empty
  // result array. A refused read was already fatal, but this one looked exactly
  // like a section with no elements, so every form on the application was
  // written empty and the pull called it a success.
  const dir = tempDir(t, 'layout-empty');
  const sdk = instanceWith({
    sys_metadata: [
      { sys_id: SECTION, sys_scope: APP, sys_class_name: 'sys_ui_section', sys_update_name: `sys_ui_section_${SECTION}`, sys_name: 'Reviews' },
    ],
    sys_ui_section: [{ sys_id: SECTION, caption: 'Reviews', table: 'incident', view: '' }],
    sys_ui_element: [],
  });

  await assert.rejects(
    runPull(['pull', 'x_1_demo', '--dir', dir, '--json'], commandApp(sdk)),
    (error) => {
      assert.equal(error.code, 'layout_read_failed');
      assert.match(error.message, /sys_ui_element/);
      assert.match(error.message, /0 rows/);
      assert.match(error.hint, /--partial/);
      return true;
    },
  );
  assert.deepEqual(fs.readdirSync(dir), [], 'a layout read that proved nothing writes nothing');
});

test('a plan the reader refuses leaves nothing on disk', async (t) => {
  const dir = tempDir(t, 'plan-unreadable');
  const model = await pullApplication(instanceOf([
    { table: 'sys_db_object', sys_id: TABLE_ID, fields: { name: 'incident' } },
  ]), 'x_1_demo');
  const plan = planProjectFiles(model, { backend: 'package' });
  const location = [...plan.files.keys()].find(file => file.endsWith('.js'));
  assert.ok(location, `expected a record file, got ${[...plan.files.keys()].join(', ')}`);
  // The writer's own output is the thing that has to read back: a record file the
  // reader refuses must stop the pull before the first write, not after it.
  plan.files.set(location, plan.files.get(location)
    .replace('export default {', 'export default { "script": NotADeclaration,'));

  await assert.throws(
    () => applyProjectPlan(dir, plan),
    (error) => {
      assert.equal(error.code, 'plan_unreadable');
      assert.match(error.message, new RegExp(location));
      return true;
    },
  );
  assert.deepEqual(fs.readdirSync(dir), [], 'a plan that does not read back writes nothing');
});

// ── a project written before the .js default (issue #1000, gap 1) ────────
//
// The pull shipped since 5.7.1, so every project it wrote holds the same records
// in the older layout: one `.json` per record with scripts lifted into `code/`.
// Byte comparison called every one of those files a local edit and the only way
// past it was --force, which also discards edits that were never uploaded.

/** What a project says about its records: identity, fields and script text. */
function recordDigest(project) {
  const entries = [];
  const visit = (record) => {
    entries.push(JSON.stringify({
      table: record.table,
      sys_id: record.sys_id,
      fields: record.fields,
      code: Object.fromEntries(Object.entries(record.code ?? {}).map(([field, value]) => [field, value.text])),
      children: (record.children ?? []).map(child => child.sys_id),
    }));
    for (const child of record.children ?? []) visit(child);
  };
  for (const record of project.records) visit(record);
  return entries.sort();
}

test('a project in the older layout re-pulls without --force and changes no record', async (t) => {
  const dir = tempDir(t, 'layout-upgrade');
  const model = await pullApplication(instance(), 'x_1_demo');
  applyProjectPlan(dir, planProjectFiles(model, { backend: 'package', format: 'json' }), { force: true });
  assert.ok(listProjectFiles(dir).some(file => file.endsWith('.json')), 'the fixture starts in the old layout');
  const recordsBefore = recordDigest(readAppProject(dir));

  const applied = applyProjectPlan(dir, planProjectFiles(model, { backend: 'package' }));

  assert.equal(applied.migrated, true);
  assert.equal(applied.replaced, false, 'nothing was discarded, so nothing was replaced');
  assert.equal(listProjectFiles(dir).filter(file => file.endsWith('.json')).length, 0, 'every record is in the current layout');
  assert.deepEqual(recordDigest(readAppProject(dir)), recordsBefore, 'no record changed');
  const emptyDirectories = [];
  const walk = (directory) => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const target = path.join(directory, entry.name);
      walk(target);
      if (!fs.readdirSync(target).length) emptyDirectories.push(target);
    }
  };
  walk(path.join(dir, 'records'));
  assert.deepEqual(emptyDirectories, [], 'the old layout leaves no empty directories behind');

  const again = applyProjectPlan(dir, planProjectFiles(model, { backend: 'package' }));
  assert.equal(again.written.length, 0, 'the migrated project is the plan, byte for byte');
  assert.equal(again.migrated, false);
});

test('an edit that was never uploaded still blocks the upgrade', async (t) => {
  const dir = tempDir(t, 'layout-upgrade-edit');
  const model = await pullApplication(instance(), 'x_1_demo');
  applyProjectPlan(dir, planProjectFiles(model, { backend: 'package', format: 'json' }), { force: true });

  const file = path.join(dir, 'records/sys_script_include/DemoUtils.json');
  const document = JSON.parse(fs.readFileSync(file, 'utf8'));
  document.fields.access = 'public';
  fs.writeFileSync(file, `${JSON.stringify(document, null, 2)}\n`);

  assert.throws(
    () => applyProjectPlan(dir, planProjectFiles(model, { backend: 'package' })),
    (error) => {
      assert.equal(error.code, 'local_edits');
      assert.match(error.message, /DemoUtils/);
      return true;
    },
  );
});

test('a record the instance no longer has blocks the upgrade instead of being deleted', async (t) => {
  const dir = tempDir(t, 'layout-upgrade-extra');
  const model = await pullApplication(instance(), 'x_1_demo');
  applyProjectPlan(dir, planProjectFiles(model, { backend: 'package', format: 'json' }), { force: true });
  writeRecord(dir, 'sys_ui_policy', 'stray', {
    sys_id: `${'9'.repeat(32)}`,
    table: 'sys_ui_policy',
    fields: { short_description: 'Stray policy' },
  });

  assert.throws(
    () => applyProjectPlan(dir, planProjectFiles(model, { backend: 'package' })),
    (error) => {
      assert.equal(error.code, 'local_edits');
      assert.match(error.message, /stray/);
      return true;
    },
  );
  assert.ok(fs.existsSync(path.join(dir, 'records/sys_ui_policy/stray.json')), 'the file is still there');
});

test('a global application discovers sys_metadata rows by sys_package even when sys_scope is global', async (t) => {
  const dir = tempDir(t, 'global-app-package');
  const GLOBAL_APP = 'e'.repeat(32);
  const FLOW_ID = 'f'.repeat(32);
  const sdk = fakeInstance({
    tables: {
      sys_app: [
        { sys_id: GLOBAL_APP, name: 'AI in a Box', scope: 'global', version: '3.1.7', short_description: 'Global app' },
      ],
      sys_repo_config: [],
      sys_metadata: [
        // Record with both sys_scope and sys_package set to the app (must be deduplicated)
        { sys_id: INCLUDE, sys_scope: GLOBAL_APP, sys_package: GLOBAL_APP, sys_class_name: 'sys_script_include', sys_update_name: `sys_script_include_${INCLUDE}`, sys_name: 'BoxUtil' },
        // Flow Designer record in a global app: sys_scope is literal "global", sys_package is the app sys_id
        { sys_id: FLOW_ID, sys_scope: 'global', sys_package: GLOBAL_APP, sys_class_name: 'sys_hub_flow', sys_update_name: `sys_hub_flow_${FLOW_ID}`, sys_name: 'Run AI Agent' },
      ],
      sys_db_object: [],
      sys_dictionary: [
        { name: 'sys_script_include', element: 'script', internal_type: 'script_plain' },
      ],
      sys_script_include: [
        row({ sys_id: INCLUDE, name: 'BoxUtil', script: SCRIPT }),
      ],
      sys_hub_flow: [
        row({ sys_id: FLOW_ID, name: 'Run AI Agent', status: 'published', type: 'flow' }),
      ],
    },
  });

  const model = await pullApplication(sdk, 'global');
  const ids = model.records.map(r => r.sys_id);
  assert.equal(ids.filter(id => id === INCLUDE).length, 1, 'overlapping sys_scope/sys_package row is deduplicated');
  assert.ok(ids.includes(FLOW_ID), 'flow with sys_scope=global and sys_package=<app> is pulled');

  applyProjectPlan(dir, planProjectFiles(model, { backend: 'package' }));
  const project = readAppProject(dir);
  assert.ok(project.records.some(r => r.table === 'sys_hub_flow' && r.sys_id === FLOW_ID));
});

test('pulling a flow fetches its non-metadata children and their variable values and element mappings', async (t) => {
  const dir = tempDir(t, 'flow-children');
  const FLOW_ID = '1'.repeat(32);
  const TRIGGER_ID = '2'.repeat(32);
  const ACTION_INST_ID = '3'.repeat(32);
  const LOGIC_ID = '4'.repeat(32);
  const VAR_VAL_ID = '5'.repeat(32);
  const MAPPING_ID = '6'.repeat(32);

  const sdk = fakeInstance({
    tables: {
      sys_app: [
        { sys_id: APP, name: 'Demo App', scope: 'x_1_demo', version: '1.0.0', short_description: '' },
      ],
      sys_repo_config: [],
      sys_metadata: [
        { sys_id: FLOW_ID, sys_scope: APP, sys_class_name: 'sys_hub_flow', sys_update_name: `sys_hub_flow_${FLOW_ID}`, sys_name: 'Demo Flow' },
      ],
      sys_db_object: [],
      sys_dictionary: [],
      sys_hub_flow: [
        row({ sys_id: FLOW_ID, name: 'Demo Flow', status: 'published', type: 'flow' }),
      ],
      sys_hub_trigger_instance: [
        row({ sys_id: TRIGGER_ID, flow: FLOW_ID, trigger_definition: '7'.repeat(32), comment: 'On create' }),
      ],
      sys_hub_action_instance: [
        row({ sys_id: ACTION_INST_ID, flow: FLOW_ID, action_type: '8'.repeat(32), order: '1', comment: 'Log it' }),
      ],
      sys_hub_flow_logic: [
        row({ sys_id: LOGIC_ID, flow: FLOW_ID, logic_definition: '9'.repeat(32), order: '2', comment: 'If active' }),
      ],
      sys_variable_value: [
        row({ sys_id: VAR_VAL_ID, document: 'sys_hub_action_instance', document_key: ACTION_INST_ID, variable: 'a'.repeat(32), value: 'hello world', order: '100' }),
      ],
      sys_element_mapping: [
        row({ sys_id: MAPPING_ID, table: 'var__m_sys_hub_action_input_8', id: ACTION_INST_ID, field: 'message', value: '{{trigger.current.short_description}}' }),
      ],
    },
  });

  const model = await pullApplication(sdk, 'x_1_demo');
  const tables = new Set(model.records.map(r => r.table));
  assert.ok(tables.has('sys_hub_flow'));
  assert.ok(tables.has('sys_hub_trigger_instance'));
  assert.ok(tables.has('sys_hub_action_instance'));
  assert.ok(tables.has('sys_hub_flow_logic'));
  assert.ok(tables.has('sys_variable_value'));
  assert.ok(tables.has('sys_element_mapping'));

  applyProjectPlan(dir, planProjectFiles(model, { backend: 'package' }));
  const project = readAppProject(dir);
  const allRecords = [];
  const walk = (list) => {
    for (const r of list || []) {
      allRecords.push(r);
      walk(r.children);
    }
  };
  walk(project.records);
  assert.ok(allRecords.some(r => r.table === 'sys_variable_value' && r.sys_id === VAR_VAL_ID));
  assert.ok(allRecords.some(r => r.table === 'sys_element_mapping' && r.sys_id === MAPPING_ID));
  assert.ok(buildPackageZip(project, { now: new Date('2026-11-26T12:34:56Z') }).zip.length > 0);
});

test('pulling a flow action fetches step instances and their sys_variable_value scripts', async () => {
  const ACTION_ID = '1'.repeat(32);
  const STEP_ID = '2'.repeat(32);
  const VAR_VAL_ID = '3'.repeat(32);

  const sdk = fakeInstance({
    tables: {
      sys_app: [
        { sys_id: APP, name: 'Demo App', scope: 'x_1_demo', version: '1.0.0', short_description: '' },
      ],
      sys_repo_config: [],
      sys_metadata: [
        { sys_id: ACTION_ID, sys_scope: APP, sys_class_name: 'sys_hub_action_type_definition', sys_update_name: `sys_hub_action_type_definition_${ACTION_ID}`, sys_name: 'Run Script' },
      ],
      sys_db_object: [],
      sys_dictionary: [],
      sys_hub_action_type_definition: [
        row({ sys_id: ACTION_ID, name: 'Run Script', access: 'public' }),
      ],
      sys_hub_step_instance: [
        row({ sys_id: STEP_ID, action: ACTION_ID, label: 'Execute', step_type: '4'.repeat(32), order: '1', cid: 'step-1', active: 'true' }),
      ],
      sys_variable_value: [
        row({ sys_id: VAR_VAL_ID, document: 'sys_hub_step_instance', document_key: STEP_ID, variable: '5'.repeat(32), value: '(function execute(inputs, outputs) {})(inputs, outputs);', order: '100' }),
      ],
    },
  });

  const model = await pullApplication(sdk, 'x_1_demo');
  assert.ok(model.records.some(r => r.table === 'sys_hub_step_instance' && r.sys_id === STEP_ID));
  assert.ok(model.records.some(r => r.table === 'sys_variable_value' && r.sys_id === VAR_VAL_ID));
});

test('a refused flow child table read refuses the pull unless --partial is passed', async () => {
  const FLOW_ID = '1'.repeat(32);
  const sdk = fakeInstance({
    tables: {
      sys_app: [
        { sys_id: APP, name: 'Demo App', scope: 'x_1_demo', version: '1.0.0', short_description: '' },
      ],
      sys_repo_config: [],
      sys_metadata: [
        { sys_id: FLOW_ID, sys_scope: APP, sys_class_name: 'sys_hub_flow', sys_update_name: `sys_hub_flow_${FLOW_ID}`, sys_name: 'Demo Flow' },
      ],
      sys_db_object: [],
      sys_dictionary: [],
      sys_hub_flow: [
        row({ sys_id: FLOW_ID, name: 'Demo Flow', status: 'published', type: 'flow' }),
      ],
    },
    fail: {
      sys_hub_action_instance: 'ACL denied on sys_hub_action_instance',
    },
  });

  await assert.rejects(
    () => pullApplication(sdk, 'x_1_demo'),
    (error) => {
      assert.equal(error.code, 'layout_read_failed');
      assert.match(error.message, /sys_hub_action_instance/);
      return true;
    },
  );

  const partial = await pullApplication(sdk, 'x_1_demo', { allowPartial: true });
  assert.ok(partial.layoutSkipped.some(item => item.table === 'sys_hub_action_instance'));
});

test('resolveApplication falls back to sys_scope and pulls v2 Flow Designer child tables', async (t) => {
  const dir = tempDir(t, 'scope-fallback-v2-flow');
  const FLOW_ID = '1'.repeat(32);
  const TRIG_V2_ID = '2'.repeat(32);
  const sdk = fakeInstance({
    tables: {
      sys_app: [],
      sys_scope: [
        { sys_id: APP, name: 'Card & Book Exchange', scope: 'x_1_cardbook', version: '1.0.0', short_description: '' },
      ],
      sys_repo_config: [],
      sys_metadata: [
        { sys_id: FLOW_ID, sys_scope: APP, sys_class_name: 'sys_hub_flow', sys_update_name: `sys_hub_flow_${FLOW_ID}`, sys_name: 'Notify New Listing' },
      ],
      sys_db_object: [],
      sys_dictionary: [],
      sys_hub_flow: [
        row({ sys_id: FLOW_ID, name: 'Notify New Listing', status: 'draft', type: 'flow', version: '2' }),
      ],
      sys_hub_trigger_instance_v2: [
        row({ sys_id: TRIG_V2_ID, flow: FLOW_ID, trigger_type: 'record_create', trigger_inputs: 'table=x_1_cardbook_listing' }),
      ],
    },
  });

  const model = await pullApplication(sdk, 'x_1_cardbook');
  assert.equal(model.app.scope, 'x_1_cardbook');
  assert.ok(model.records.some(r => r.table === 'sys_hub_trigger_instance_v2' && r.sys_id === TRIG_V2_ID));

  applyProjectPlan(dir, planProjectFiles(model, { backend: 'package' }));
  const project = readAppProject(dir);
  assert.ok(buildPackageZip(project, { now: new Date('2026-11-26T12:34:56Z') }).zip.length > 0);
});
