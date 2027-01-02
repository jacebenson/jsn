// Issue #1349 — table bootstrap descriptors in the package backend.
//
// The fixture under test/fixtures/table-bootstrap is a tiny coherent inherited
// table project converted from an actual Now SDK 4.15.0 build. Both tables
// explicitly author read/create/update/delete access flags and explicit column
// max lengths, so the actual SDK /dictionary/*.xml files beside it are the SDK
// semantic reference for the supported explicit-policy subset. Unsupported
// parity cases (omitted access, external parent, indexes) are tested as honest
// fallback behavior, not as SDK byte parity.
//
// These are CLI-boundary outcomes: the real app command builds the zip, and the
// assertions read the archive, its inventory hashes and the descriptor XML a
// platform install consumes.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { inflateRawSync } from 'node:zlib';
import { SaxesParser } from 'saxes';
import { appCmd } from '../src/commands/app.js';
import { deployAppPackage } from '../src/app-deploy.js';
import { buildPackageZip, scopeVerificationFields } from '../src/app-build-package.js';
import { readAppProject } from '../src/app-project.js';
import { createYamlWorkflowMock, json, html, failure } from './helpers/yaml-workflow-mock.js';
import { writeAppProject, cliEnv, APP_SYS_ID } from './support/app-project-fixtures.js';

const CLI = path.resolve('bin/jsn.js');
const FIXTURE = path.resolve('test/fixtures/table-bootstrap');
const TABLE = 'x_1_demo_plain';
const APP_VERSION_YAML = `export default ${JSON.stringify({
  version: 1,
  app: { name: 'Demo App', scope: 'x_1_demo', sys_id: APP_SYS_ID, version: '1.0.0' },
  backend: 'package',
}, null, 2)};\n`;

function readZip(bytes) {
  const entries = [];
  let offset = 0;
  while (offset + 30 <= bytes.length && bytes.readUInt32LE(offset) === 0x04034b50) {
    const method = bytes.readUInt16LE(offset + 8);
    const compressedSize = bytes.readUInt32LE(offset + 18);
    const nameLength = bytes.readUInt16LE(offset + 26);
    const extraLength = bytes.readUInt16LE(offset + 28);
    const start = offset + 30 + nameLength + extraLength;
    const name = bytes.subarray(offset + 30, offset + 30 + nameLength).toString('utf8');
    const data = bytes.subarray(start, start + compressedSize);
    entries.push({ name, bytes: method === 8 ? inflateRawSync(data) : Buffer.from(data) });
    offset = start + compressedSize;
  }
  return entries;
}

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsn-table-descriptor-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** One `jsn app` subcommand as registered, invoked in-process like the CLI handler. */
function appSubcommand(name) {
  const commands = new Map();
  const y = { command(definition) { commands.set(definition.command, definition); return y; } };
  appCmd(fn => fn).builder(y);
  const definition = commands.get(name);
  return {
    async run(argv, app = {}) {
      let result;
      await definition.handler(argv, {
        ok: (data, extra = {}) => { result = { data, ...extra }; },
        requireInstance() {},
        getEffectiveInstance() { return 'https://fixture.invalid'; },
        ...app,
      });
      return result;
    },
  };
}

/** Parse a `<database>` descriptor into semantic content, independent of order. */
function dictionarySemantics(xml) {
  const parser = new SaxesParser();
  let depth = 0;
  const state = { table: null, columns: [], indexes: [] };
  let column = null;
  let choiceGroup = false;
  let index = null;
  parser.on('opentag', (tag) => {
    depth += 1;
    if (depth === 2 && tag.name === 'element') state.table = { ...tag.attributes };
    else if (depth === 3 && tag.name === 'element') {
      column = { attrs: { ...tag.attributes }, choices: [] };
      state.columns.push(column);
    } else if (depth === 3 && tag.name === 'index') {
      index = { attrs: { ...tag.attributes }, columns: [] };
      state.indexes.push(index);
    } else if (depth === 4 && tag.name === 'choice') {
      choiceGroup = true;
    } else if (depth === 4 && tag.name === 'element' && index) {
      index.columns.push(tag.attributes.name);
    } else if (depth === 5 && tag.name === 'element' && column && choiceGroup) {
      column.choices.push({ ...tag.attributes });
    }
  });
  parser.on('closetag', () => {
    if (depth === 4) choiceGroup = false;
    if (depth === 3) { column = null; index = null; }
    depth -= 1;
  });
  parser.write(xml).close();
  assert.equal(state.table?.type, 'collection');
  const bySequence = (left, right) => {
    const a = Number(left.sequence);
    const b = Number(right.sequence);
    if (Number.isFinite(a) && Number.isFinite(b) && a !== b) return a - b;
    return String(left.value ?? '').localeCompare(String(right.value ?? ''));
  };
  return {
    table: state.table,
    columns: state.columns
      .map(item => ({ attrs: item.attrs, choices: item.choices.slice().sort(bySequence) }))
      .sort((left, right) => String(left.attrs.name).localeCompare(String(right.attrs.name))),
    indexes: state.indexes
      .map(item => ({ attrs: item.attrs, columns: item.columns.slice() }))
      .sort((left, right) => JSON.stringify(left).localeCompare(JSON.stringify(right))),
  };
}

function parseDescriptorOrdered(xml) {
  const parser = new SaxesParser();
  let depth = 0;
  const state = { table: null, columns: [] };
  let column = null;
  let choiceGroup = false;
  parser.on('opentag', (tag) => {
    depth += 1;
    if (depth === 2 && tag.name === 'element') state.table = { ...tag.attributes };
    else if (depth === 3 && tag.name === 'element') {
      column = { attrs: { ...tag.attributes }, choices: [] };
      state.columns.push(column);
    } else if (depth === 4 && tag.name === 'choice') choiceGroup = true;
    else if (depth === 5 && tag.name === 'element' && column && choiceGroup) {
      column.choices.push({ ...tag.attributes });
    }
  });
  parser.on('closetag', () => {
    if (depth === 4) choiceGroup = false;
    if (depth === 3) column = null;
    depth -= 1;
  });
  parser.write(xml).close();
  return state;
}

function baseTableRecords(overrides = {}, { access = true, table = TABLE } = {}) {
  const fields = {
    name: table, label: 'Plain', access: 'public', is_extendable: 'false', scriptable_table: 'false',
    ...(access ? {
      read_access: 'true', create_access: 'false', update_access: 'true', delete_access: 'false',
    } : {}),
  };
  const records = {
    'sys_db_object/plain': { sys_id: '1'.repeat(32), table: 'sys_db_object', fields },
    'sys_dictionary/collection': {
      sys_id: '2'.repeat(32), table: 'sys_dictionary',
      fields: {
        name: table, element: '', internal_type: 'collection', audit: 'false', read_only: 'false', text_index: 'false',
      },
    },
    'sys_dictionary/state': {
      sys_id: '3'.repeat(32), table: 'sys_dictionary',
      fields: {
        name: table, element: 'state', internal_type: 'string', column_label: 'State', active: 'true', audit: 'false',
        unique: 'false', mandatory: 'false', read_only: 'false', display: 'false', function_field: 'false',
        spell_check: 'false', xml_view: 'false', table_reference: 'false', text_index: 'false', element_reference: 'false',
        primary: 'false', use_dynamic_default: 'false', use_dependent_field: 'false', max_length: '40',
      },
    },
  };
  for (const [key, value] of Object.entries(overrides)) {
    if (value === null) delete records[key];
    else records[key] = value;
  }
  return records;
}

test('explicit-policy inherited fixture descriptors match the actual SDK artifacts', (t) => {
  const tmp = tempDir(t);
  const out = path.join(tmp, 'bootstrap.zip');
  const run = spawnSync(process.execPath, [
    CLI, 'app', 'build', '--dir', path.join(FIXTURE, 'project'), '--backend', 'package', '--out', out, '--json',
  ], { encoding: 'utf8', timeout: 30000, env: cliEnv(tmp) });
  assert.equal(run.status, 0, run.stdout + run.stderr);
  assert.equal(JSON.parse(run.stdout).ok, true);

  const entries = readZip(fs.readFileSync(out));
  assert.deepEqual(entries.map(entry => entry.name).slice(0, 4), [
    '/package_inventory.csv',
    '/dictionary/x_8821_bwt_child.xml',
    '/dictionary/x_8821_bwt_parent.xml',
    '/scope/sys_app_c3d4e5f60718293a4b5c6d7e8f90a1b2.xml',
  ]);
  const inventory = entries[0].bytes.toString('utf8').trimEnd().split('\n');
  assert.deepEqual(inventory.slice(0, 4), [
    '#build=c3d4e5f60718293a4b5c6d7e8f90a1b2',
    '#appVersion=1.0.0',
    '#type=scoped',
    '#version=1.0.0',
  ]);
  const listed = inventory.slice(4).map(line => line.split(';'));
  assert.deepEqual(listed.map(([name]) => name), entries.slice(1).map(entry => entry.name.replace(/^\//, '')));
  for (const [name, hash] of listed) {
    const entry = entries.find(item => item.name === `/${name}`);
    assert.ok(entry, `inventory names ${name}`);
    assert.equal(hash, createHash('sha256').update(entry.bytes).digest('hex'), `${name} hash`);
  }

  for (const table of ['x_8821_bwt_child', 'x_8821_bwt_parent']) {
    const built = entries.find(entry => entry.name === `/dictionary/${table}.xml`).bytes.toString('utf8');
    const actual = fs.readFileSync(path.join(FIXTURE, 'sdk-dictionary', `${table}.xml`), 'utf8');
    assert.deepEqual(dictionarySemantics(built), dictionarySemantics(actual), `${table} matches explicit SDK semantics`);
  }

  const parent = dictionarySemantics(entries.find(entry => entry.name === '/dictionary/x_8821_bwt_parent.xml').bytes.toString('utf8'));
  const child = dictionarySemantics(entries.find(entry => entry.name === '/dictionary/x_8821_bwt_child.xml').bytes.toString('utf8'));
  assert.equal(parent.table.db_object_id, '00cef0ed38f242fab6242284248f872a');
  assert.equal(child.table.db_object_id, '5e3ec7a8d7bf44e5ab8f8469821817be');
  assert.equal(parent.table.display, 'note');
  assert.equal(parent.table.read_access, 'true');
  assert.equal(parent.table.create_access, 'false');
  assert.equal(parent.table.update_access, 'true');
  assert.equal(parent.table.delete_access, 'false');
  assert.equal(parent.table.ws_access, 'true');
  assert.equal(child.table.extends, 'x_8821_bwt_parent');
  assert.equal(child.table.read_access, 'true');
  assert.equal(child.table.create_access, 'true');
  assert.equal(child.table.update_access, 'false');
  assert.equal(child.table.delete_access, 'false');
  const columns = dict => Object.fromEntries(dict.columns.map(item => [item.attrs.name, item]));
  const parentColumns = columns(parent);
  assert.equal(parentColumns.owner.attrs.type, 'reference');
  assert.equal(parentColumns.owner.attrs.reference, 'sys_user');
  assert.equal(parentColumns.owner.attrs.max_length, '32');
  assert.equal(parentColumns.count.attrs.type, 'integer');
  assert.equal(parentColumns.count.attrs.max_length, '40');
  assert.equal(parentColumns.category.attrs.type, 'choice');
  assert.deepEqual(parentColumns.category.choices.map(choice => [choice.value, choice.sequence, choice.language]), [
    ['alpha', '0', 'en'],
    ['beta', '1', 'en'],
  ]);
});

test('omitted access falls back to update records without a descriptor and absent fields are not synthesized', async (t) => {
  const explicit = 'x_1_demo_explicit';
  const omitted = 'x_1_demo_omitted';
  const records = {
    ...baseTableRecords({}, { table: explicit }),
    'sys_db_object/omitted': {
      sys_id: '4'.repeat(32), table: 'sys_db_object',
      fields: { name: omitted, label: 'Omitted', access: 'public', is_extendable: 'false' },
    },
    'sys_dictionary/omitted-collection': {
      sys_id: '5'.repeat(32), table: 'sys_dictionary',
      fields: { name: omitted, element: '', internal_type: 'collection' },
    },
    'sys_dictionary/omitted-state': {
      sys_id: '6'.repeat(32), table: 'sys_dictionary',
      fields: { name: omitted, element: 'state', internal_type: 'string', column_label: 'State', max_length: '40' },
    },
    'sys_dictionary/omitted-state-duplicate': {
      sys_id: '7'.repeat(32), table: 'sys_dictionary',
      fields: { name: omitted, element: 'state', internal_type: 'string', column_label: 'State duplicate' },
    },
  };
  const root = writeAppProject(t, { appYaml: APP_VERSION_YAML, records });
  const out = path.join(root, 'artifact.zip');
  const built = await appSubcommand('build').run({ dir: root, out, backend: 'package' });
  assert.equal(built.data.backend, 'package');
  const entries = readZip(fs.readFileSync(out));
  const names = entries.map(entry => entry.name);
  assert.ok(names.includes(`/dictionary/${explicit}.xml`), 'explicit policy table gets a descriptor');
  assert.equal(names.some(name => name.includes(omitted)), true, 'omitted table ships its update rows');
  assert.equal(names.some(name => name === `/dictionary/${omitted}.xml`), false,
    'omitted-policy table keeps the update path without a descriptor');
  assert.equal(names.some(name => name.startsWith('/dictionary/') && name !== `/dictionary/${explicit}.xml`), false);

  const descriptor = parseDescriptorOrdered(
    entries.find(entry => entry.name === `/dictionary/${explicit}.xml`).bytes.toString('utf8'),
  );
  for (const synthesized of ['caller_access', 'attributes', 'create_roles', 'read_roles', 'write_roles', 'delete_roles']) {
    assert.equal(Object.hasOwn(descriptor.table, synthesized), false, `table omitted ${synthesized} must stay absent`);
  }
  for (const column of descriptor.columns) {
    for (const synthesized of ['attributes', 'create_roles', 'read_roles', 'write_roles', 'delete_roles']) {
      assert.equal(Object.hasOwn(column.attrs, synthesized), false, `column omitted ${synthesized} must stay absent`);
    }
  }
  assert.ok(names.some(name => /^\/update\/sys_db_object_/.test(name)));
  assert.ok(names.some(name => /^\/update\/sys_dictionary_/.test(name)));
});

test('descriptor field preservation keeps explicit max_length, input order, choice language absence, and index route', async (t) => {
  const TABLEF = 'x_1_demo_fields';
  const records = {
    'sys_db_object/fields': {
      sys_id: '1'.repeat(32), table: 'sys_db_object',
      fields: {
        name: TABLEF, label: 'Fields', access: 'public', is_extendable: 'false', scriptable_table: 'false',
        read_access: 'true', create_access: 'false', update_access: 'true', delete_access: 'false',
      },
      children: [
        {
          sys_id: '3'.repeat(32), table: 'sys_dictionary',
          fields: {
            name: TABLEF, element: 'z_col', internal_type: 'integer', column_label: 'Z col', active: 'true',
            audit: 'false', unique: 'false', mandatory: 'false', read_only: 'false', display: 'false',
            function_field: 'false', spell_check: 'false', xml_view: 'false', table_reference: 'false',
            text_index: 'false', element_reference: 'false', primary: 'false', use_dynamic_default: 'false',
            use_dependent_field: 'false', max_length: '40',
          },
          children: [
            { sys_id: 'a'.repeat(32), table: 'sys_choice', fields: { name: TABLEF, element: 'z_col', value: 'z-opt', label: 'Z opt', sequence: '1' } },
            { sys_id: 'b'.repeat(32), table: 'sys_choice', fields: { name: TABLEF, element: 'z_col', value: 'a-opt', label: 'A opt', sequence: '0', language: 'fr' } },
          ],
        },
        {
          sys_id: '4'.repeat(32), table: 'sys_dictionary',
          fields: {
            name: TABLEF, element: 'a_col', internal_type: 'reference', column_label: 'A col', reference: 'sys_user',
            reference_floats: 'false', active: 'true', audit: 'false', unique: 'false', mandatory: 'false',
            read_only: 'false', display: 'false', function_field: 'false', spell_check: 'false', xml_view: 'false',
            table_reference: 'false', text_index: 'false', element_reference: 'false', primary: 'false',
            use_dynamic_default: 'false', use_dependent_field: 'false', max_length: '32',
          },
        },
        {
          sys_id: '2'.repeat(32), table: 'sys_dictionary',
          fields: { name: TABLEF, element: '', internal_type: 'collection', audit: 'false', read_only: 'false', text_index: 'false' },
        },
      ],
    },
    'sys_index/code': {
      sys_id: '8'.repeat(32), table: 'sys_index',
      fields: { logical_table_name: TABLEF, table: TABLEF, col_name_string: 'z_col', index_col_name: 'z_col', unique_index: 'true' },
    },
  };
  const root = writeAppProject(t, { appYaml: APP_VERSION_YAML, records });
  const out = path.join(root, 'artifact.zip');
  await appSubcommand('build').run({ dir: root, out, backend: 'package' });
  const entries = readZip(fs.readFileSync(out));
  const descriptorEntry = entries.find(entry => entry.name === `/dictionary/${TABLEF}.xml`);
  assert.ok(descriptorEntry, 'descriptor is packaged');
  const descriptorXml = descriptorEntry.bytes.toString('utf8');
  assert.equal(/<index\b/.test(descriptorXml), false, 'descriptor does not synthesize index elements');
  for (const name of ['z_col', 'a_col']) assert.ok(descriptorXml.includes(`<element name="${name}"`), name);
  const descriptor = parseDescriptorOrdered(descriptorXml);
  assert.deepEqual(descriptor.columns.map(column => column.attrs.name), ['z_col', 'a_col'], 'input column order preserved');
  assert.equal(descriptor.columns[0].attrs.max_length, '40');
  assert.equal(descriptor.columns[1].attrs.max_length, '32');
  assert.deepEqual(descriptor.columns[0].choices.map(choice => choice.value), ['z-opt', 'a-opt'], 'input choice order preserved');
  assert.equal(Object.hasOwn(descriptor.columns[0].choices[0], 'language'), false,
    'missing choice language stays absent');
  assert.equal(descriptor.columns[0].choices[1].language, 'fr');
  const indexEntries = entries.filter(entry => entry.name.startsWith('/update/sys_index_'));
  assert.equal(indexEntries.length, 1, 'existing sys_index update route keeps exactly one record');

  // Add a second logical choice for the same value/language/dependent_value.
  const duplicateChoice = {
    ...records['sys_db_object/fields'],
    children: records['sys_db_object/fields'].children.map(child => (
      child.sys_id === '3'.repeat(32)
        ? { ...child, children: [...child.children, { sys_id: 'c'.repeat(32), table: 'sys_choice', fields: { name: TABLEF, element: 'z_col', value: 'z-opt', label: 'Z duplicate', sequence: '2', language: 'en' } }] }
        : child
    )),
  };
  const duplicateChoiceRoot = writeAppProject(t, {
    appYaml: APP_VERSION_YAML,
    records: { ...records, 'sys_db_object/fields': duplicateChoice },
  });
  const duplicateChoiceOut = path.join(duplicateChoiceRoot, 'duplicate-choice.zip');
  await assert.rejects(
    appSubcommand('build').run({ dir: duplicateChoiceRoot, out: duplicateChoiceOut, backend: 'package' }),
    (error) => {
      assert.equal(error.code, 'invalid_project');
      assert.ok(error.errors.some(line => /duplicate[\s\S]*choice|x_1_demo_fields\.z_col[\s\S]*z-opt/i.test(line)),
        JSON.stringify(error.errors));
      return true;
    },
  );
  assert.equal(fs.existsSync(duplicateChoiceOut), false);
});

test('package build refuses a sys_index record for an index a unique or reference column already makes', async (t) => {
  const TABLEI = 'x_1_demo_indexed';
  const index = (uniqueIndex) => ({
    'sys_index/state': {
      sys_id: '8'.repeat(32), table: 'sys_index',
      fields: {
        logical_table_name: TABLEI, table: TABLEI, col_name_string: 'state',
        index_col_name: 'state', unique_index: uniqueIndex,
      },
    },
  });
  const column = fields => ({
    'sys_dictionary/state': {
      sys_id: '3'.repeat(32), table: 'sys_dictionary',
      fields: { name: TABLEI, element: 'state', max_length: '40', ...fields },
    },
  });
  const cases = [
    {
      label: 'equivalent unique index',
      records: baseTableRecords({ ...column({ internal_type: 'string', unique: 'true' }), ...index('true') }, { table: TABLEI }),
      pattern: /records\/sys_index\/state\.json:[\s\S]*unique_index=true[\s\S]*records\/sys_dictionary\/state\.json[\s\S]*unique=true[\s\S]*platform makes/,
    },
    {
      label: 'canonical boolean unique index',
      records: baseTableRecords({
        ...column({ internal_type: 'string', unique: true }),
        ...index(true),
      }, { table: TABLEI }),
      pattern: /records\/sys_index\/state\.json:[\s\S]*unique_index=true[\s\S]*records\/sys_dictionary\/state\.json[\s\S]*unique=true[\s\S]*platform makes/,
    },
    {
      label: 'equivalent non-unique index on a reference column',
      records: baseTableRecords({ ...column({ internal_type: 'reference', reference: 'sys_user', unique: 'false' }), ...index('false') }, { table: TABLEI }),
      pattern: /records\/sys_index\/state\.json:[\s\S]*unique_index=false[\s\S]*records\/sys_dictionary\/state\.json[\s\S]*reference column[\s\S]*platform makes/,
    },
  ];
  for (const scenario of cases) {
    const root = writeAppProject(t, { appYaml: APP_VERSION_YAML, records: scenario.records });
    const out = path.join(root, 'collision.zip');
    await assert.rejects(appSubcommand('build').run({ dir: root, out, backend: 'package' }), (error) => {
      assert.equal(error.code, 'invalid_project', scenario.label);
      assert.ok(error.errors.some(line => scenario.pattern.test(line)),
        `${scenario.label}: ${JSON.stringify(error.errors)}`);
      return true;
    });
    assert.equal(fs.existsSync(out), false, `${scenario.label}: no artifact`);
  }
});

test('package build keeps unique enforcement through either a unique column or an explicit sys_index record', async (t) => {
  const TABLEI = 'x_1_demo_indexed';
  const build = async (records) => {
    const root = writeAppProject(t, { appYaml: APP_VERSION_YAML, records });
    const out = path.join(root, 'artifact.zip');
    await appSubcommand('build').run({ dir: root, out, backend: 'package' });
    return readZip(fs.readFileSync(out));
  };
  const collection = {
    'sys_dictionary/collection': {
      sys_id: '2'.repeat(32), table: 'sys_dictionary',
      fields: { name: TABLEI, element: '', internal_type: 'collection' },
    },
  };
  const column = fields => ({
    ...collection,
    'sys_dictionary/state': {
      sys_id: '3'.repeat(32), table: 'sys_dictionary',
      fields: { name: TABLEI, element: 'state', internal_type: 'string', max_length: '40', ...fields },
    },
  });
  const index = (columns, { uniqueIndex = 'true', indexColumns = 'f'.repeat(32) } = {}) => ({
    'sys_index/state': {
      sys_id: '8'.repeat(32), table: 'sys_index',
      fields: {
        logical_table_name: TABLEI, table: TABLEI, col_name_string: columns,
        index_col_name: indexColumns, unique_index: uniqueIndex,
      },
    },
  });

  const byUniqueColumn = await build(baseTableRecords(column({ unique: 'true' }), { table: TABLEI }));
  const descriptor = byUniqueColumn.find(entry => entry.name === `/dictionary/${TABLEI}.xml`).bytes.toString('utf8');
  assert.match(descriptor, /<element name="state"[^>]* unique="true"/);
  assert.equal(byUniqueColumn.some(entry => entry.name.startsWith('/update/sys_index_')), false);

  const byExplicitIndex = await build(baseTableRecords(
    { ...column({ unique: 'false' }), ...index('state') }, { table: TABLEI },
  ));
  const explicitDescriptor = byExplicitIndex.find(entry => entry.name === `/dictionary/${TABLEI}.xml`).bytes.toString('utf8');
  assert.match(explicitDescriptor, /<element name="state"[^>]* unique="false"/);
  const explicitIndex = byExplicitIndex.find(entry => entry.name.startsWith('/update/sys_index_'));
  assert.ok(explicitIndex);
  assert.match(explicitIndex.bytes.toString('utf8'), /<unique_index>true<\/unique_index>/);

  const composite = await build(baseTableRecords(
    {
      ...column({ unique: 'true' }),
      ...index('state, code', { indexColumns: `${'f'.repeat(32)},${'e'.repeat(32)}` }),
    },
    { table: TABLEI },
  ));
  const compositeIndex = composite.find(entry => entry.name.startsWith('/update/sys_index_'));
  assert.ok(compositeIndex, 'a distinct composite index on a unique column stays packaged');
  assert.match(compositeIndex.bytes.toString('utf8'), /<col_name_string>state, code<\/col_name_string>/);
});

test('package build allows explicit indexes that are not the platform-made single-column index', async (t) => {
  const TABLEI = 'x_1_demo_indexed';
  const column = (slug, sysId, fields) => ({
    [`sys_dictionary/${slug}`]: {
      sys_id: sysId, table: 'sys_dictionary',
      fields: { name: TABLEI, element: slug, max_length: '40', ...fields },
    },
  });
  const index = (slug, sysId, fields = {}) => ({
    [`sys_index/${slug}`]: {
      sys_id: sysId, table: 'sys_index',
      fields: {
        logical_table_name: TABLEI, table: TABLEI, col_name_string: slug,
        index_col_name: 'f'.repeat(32), ...fields,
      },
    },
  });
  const records = baseTableRecords({
    ...column('state', '3'.repeat(32), { internal_type: 'string', unique: 'true' }),
    ...index('state', '8'.repeat(32), { unique_index: 'false' }),
    ...column('owner', '4'.repeat(32), { internal_type: 'reference', reference: 'sys_user', unique: 'false' }),
    ...index('owner', '9'.repeat(32), { unique_index: 'true' }),
    ...column('code', '5'.repeat(32), { internal_type: 'string', unique: 'true' }),
    ...index('code', 'a'.repeat(32)),
    ...column('flag', '6'.repeat(32), { internal_type: 'string', unique: 'TRUE' }),
    ...index('flag', 'b'.repeat(32), { unique_index: 'TRUE' }),
  }, { table: TABLEI });
  const root = writeAppProject(t, { appYaml: APP_VERSION_YAML, records });
  const out = path.join(root, 'artifact.zip');
  await appSubcommand('build').run({ dir: root, out, backend: 'package' });
  const entries = readZip(fs.readFileSync(out));
  const indexXml = Object.fromEntries(entries
    .filter(entry => entry.name.startsWith('/update/sys_index_'))
    .map(entry => [entry.name, entry.bytes.toString('utf8')]));
  assert.equal(Object.keys(indexXml).length, 4, 'all four distinct explicit indexes stay packaged');
  assert.match(indexXml[`/update/sys_index_${'8'.repeat(32)}.xml`], /<unique_index>false<\/unique_index>/);
  assert.match(indexXml[`/update/sys_index_${'9'.repeat(32)}.xml`], /<unique_index>true<\/unique_index>/);
  assert.doesNotMatch(indexXml[`/update/sys_index_${'a'.repeat(32)}.xml`], /<unique_index>/,
    'a missing unique_index stays missing');
  assert.match(indexXml[`/update/sys_index_${'b'.repeat(32)}.xml`], /<unique_index>TRUE<\/unique_index>/,
    'a noncanonical boolean is preserved, not treated as a proven unique flag');
});

test('package deploy and plan refuse a platform-made sys_index conflict before upload', async (t) => {
  const records = baseTableRecords({
    'sys_dictionary/state': {
      sys_id: '3'.repeat(32), table: 'sys_dictionary',
      fields: { name: TARGET_TABLE, element: 'state', internal_type: 'string', max_length: '40', unique: 'true' },
    },
    'sys_index/state': {
      sys_id: '8'.repeat(32), table: 'sys_index',
      fields: {
        logical_table_name: TARGET_TABLE, table: TARGET_TABLE, col_name_string: 'state',
        index_col_name: 'state', unique_index: 'true',
      },
    },
  }, { table: TARGET_TABLE });
  const root = writeAppProject(t, {
    appYaml: APP_VERSION_YAML,
    records,
    raw: { 'schema.json': `${JSON.stringify(targetSchema(), null, 2)}\n` },
  });
  const schema = path.join(root, 'schema.json');
  const mock = await targetMock(t);
  const pattern = /records\/sys_index\/state\.json:[\s\S]*unique_index=true[\s\S]*records\/sys_dictionary\/state\.json[\s\S]*platform makes/;

  const plan = await mock.run(['app', 'deploy', '--dir', root, '--plan', '--schema', schema]);
  assert.equal(plan.exit, 1, plan.stdout + plan.stderr);
  assert.match(plan.envelope?.error ?? plan.stdout + plan.stderr, pattern);

  const deployed = await mock.run(['app', 'deploy', '--dir', root, '--schema', schema, '--yes'], { setupApp: fastDeploy });
  assert.equal(deployed.exit, 1, deployed.stdout + deployed.stderr);
  assert.match(deployed.envelope?.error ?? deployed.stdout + deployed.stderr, pattern);
  assert.equal(mock.requests.some(req => req.pathname.includes('upload')), false, 'no upload request');
  assert.deepEqual(mock.writes(), [], 'no writes');
  assert.equal(fs.readdirSync(root).filter(name => name.endsWith('.zip')).length, 0, 'no artifact');
});

test('external parent and malformed descriptor inputs preserve build compatibility only where safe', async (t) => {
  const external = baseTableRecords({
    'sys_db_object/plain': {
      sys_id: '1'.repeat(32), table: 'sys_db_object',
      fields: {
        name: TABLE, label: 'Plain', access: 'public', is_extendable: 'false', scriptable_table: 'false',
        super_class: 'f'.repeat(32),
        read_access: 'true', create_access: 'false', update_access: 'true', delete_access: 'false',
      },
    },
  });
  const externalRoot = writeAppProject(t, { appYaml: APP_VERSION_YAML, records: external });
  const externalOut = path.join(externalRoot, 'external.zip');
  await appSubcommand('build').run({ dir: externalRoot, out: externalOut, backend: 'package' });
  const externalEntries = readZip(fs.readFileSync(externalOut));
  assert.equal(externalEntries.some(entry => entry.name === `/dictionary/${TABLE}.xml`), false,
    'external valid parent sys_id skips the descriptor');
  assert.ok(externalEntries.some(entry => entry.name === `/update/sys_db_object_${'1'.repeat(32)}.xml`),
    'update path stays');

  const cases = [
    {
      label: 'malformed parent',
      records: baseTableRecords({
        'sys_db_object/plain': {
          sys_id: '1'.repeat(32), table: 'sys_db_object',
          fields: {
            name: TABLE, label: 'Plain', access: 'public', super_class: 'not a table',
            read_access: 'true', create_access: 'false', update_access: 'true', delete_access: 'false',
          },
        },
      }),
      pattern: /super_class[\s\S]*valid table name/,
    },
    {
      label: 'duplicate dictionary column',
      records: baseTableRecords({
        'sys_dictionary/state-again': {
          sys_id: '7'.repeat(32), table: 'sys_dictionary',
          fields: { name: TABLE, element: 'state', internal_type: 'string' },
        },
      }),
      pattern: /x_1_demo_plain\.state[\s\S]*collides/,
    },
    {
      label: 'duplicate table definition path',
      records: baseTableRecords({
        'sys_db_object/plain-again': {
          sys_id: '8'.repeat(32), table: 'sys_db_object', fields: { name: TABLE, label: 'Plain again' },
        },
      }),
      pattern: /collides[\s\S]*dictionary\/x_1_demo_plain\.xml/,
    },
    {
      label: 'invalid column name',
      records: baseTableRecords({
        'sys_dictionary/state': {
          sys_id: '3'.repeat(32), table: 'sys_dictionary',
          fields: { name: TABLE, element: 'State', internal_type: 'string' },
        },
      }),
      pattern: /not a valid column name/,
    },
    {
      label: 'column has no internal_type',
      records: baseTableRecords({
        'sys_dictionary/state': {
          sys_id: '3'.repeat(32), table: 'sys_dictionary',
          fields: { name: TABLE, element: 'state', column_label: 'State' },
        },
      }),
      pattern: /internal_type/,
    },
    {
      label: 'table outside app-owned naming',
      records: baseTableRecords({
        'sys_db_object/plain': {
          sys_id: '1'.repeat(32), table: 'sys_db_object',
          fields: {
            name: 'x_other_plain', label: 'Other', access: 'public',
            read_access: 'true', create_access: 'false', update_access: 'true', delete_access: 'false',
          },
        },
        'sys_dictionary/collection': {
          sys_id: '2'.repeat(32), table: 'sys_dictionary',
          fields: { name: 'x_other_plain', element: '', internal_type: 'collection' },
        },
        'sys_dictionary/state': {
          sys_id: '3'.repeat(32), table: 'sys_dictionary',
          fields: { name: 'x_other_plain', element: 'state', internal_type: 'string', max_length: '40' },
        },
      }),
      pattern: /x_other_plain[\s\S]*(?:owned|scope|prefix)/,
    },
  ];
  for (const scenario of cases) {
    const root = writeAppProject(t, { appYaml: APP_VERSION_YAML, records: scenario.records });
    const out = path.join(root, 'refused.zip');
    await assert.rejects(appSubcommand('build').run({ dir: root, out, backend: 'package' }), (error) => {
      assert.equal(error.code, 'invalid_project', scenario.label);
      assert.ok(error.errors.some(line => scenario.pattern.test(line)),
        `${scenario.label}: ${JSON.stringify(error.errors)}`);
      return true;
    });
    assert.equal(fs.existsSync(out), false, `${scenario.label}: no artifact`);
  }
});

const TARGET_TABLE = 'x_1_demo_plain';

function targetSchema() {
  const boolean = { type: 'boolean' };
  return {
    version: 1,
    source: 'sys_dictionary',
    tables: {
      sys_db_object: {
        name: { type: 'string' }, label: { type: 'string' }, access: { type: 'string' },
        is_extendable: boolean, scriptable_table: boolean,
        read_access: boolean, create_access: boolean, update_access: boolean, delete_access: boolean,
      },
      sys_dictionary: {
        name: { type: 'table_name' }, element: { type: 'string' }, internal_type: { type: 'string' },
        column_label: { type: 'string' }, active: boolean, audit: boolean, unique: boolean, mandatory: boolean,
        read_only: boolean, display: boolean, function_field: boolean, spell_check: boolean, xml_view: boolean,
        table_reference: boolean, text_index: boolean, element_reference: boolean, primary: boolean,
        use_dynamic_default: boolean, use_dependent_field: boolean, max_length: { type: 'integer' },
      },
    },
    hierarchy: {},
  };
}

function targetProject(t) {
  const root = writeAppProject(t, {
    appYaml: APP_VERSION_YAML,
    records: baseTableRecords({}, { table: TARGET_TABLE }),
    raw: { 'schema.json': `${JSON.stringify(targetSchema(), null, 2)}\n` },
  });
  return { root, schema: path.join(root, 'schema.json') };
}

async function targetMock(t, { rows = [], fail = null } = {}) {
  let mock;
  mock = await createYamlWorkflowMock(t, {
    context: { scope: 'x_1_demo', scopeName: 'Demo App' },
    tables: {
      sys_scope: [{ sys_id: 'a'.repeat(32), scope: 'x_1_demo', name: 'Demo App' }],
      sys_properties: [{ sys_id: '1'.repeat(32), name: 'sn_appauthor.all_company_keys', value: '1' }],
    },
    route: req => {
      if (req.method === 'GET' && req.pathname === '/api/now/table/sys_db_object'
        && req.query === `name=${TARGET_TABLE}`) {
        if (fail) return fail;
        return json({ result: rows });
      }
      if (req.pathname === '/api/now/appcreator/app/vendorprefix') return json({ result: 'x_1_' });
      if (req.pathname === '/upload.do') {
        return html('<form action="/sys_upload.do" method="post"><input name="sysparm_ck" type="hidden" value="fixture-csrf"><input type="file" name="attachFile"></form>');
      }
      if (req.pathname === '/sn_appclient_upload_processor.do' && req.method === 'POST') {
        return json({ executionTracker: 'f'.repeat(32) });
      }
      if (req.pathname.startsWith('/api/sn_cicd/progress/')) {
        return json({ result: { status: '2', status_label: 'Successful', percent_complete: 100, status_message: 'Application installed successfully' } });
      }
      return undefined;
    },
  });
  return mock;
}

const fastDeploy = app => {
  app._deployOptions = {
    ...(app._deployOptions ?? {}),
    tracker: { ...(app._deployOptions?.tracker ?? {}), wait: async () => {} },
  };
};

test('descriptor-bearing deploy and plan refuse unsafe target table identity before upload', async (t) => {
  const { root, schema } = targetProject(t);
  const allowed = [
    { label: 'new table', rows: [] },
    { label: 'same authored identity and scope', rows: [{ sys_id: '1'.repeat(32), name: TARGET_TABLE, sys_scope: APP_SYS_ID }] },
  ];
  for (const scenario of allowed) {
    const mock = await targetMock(t, { rows: scenario.rows });
    const plan = await mock.run(['app', 'deploy', '--dir', root, '--plan', '--schema', schema]);
    assert.equal(plan.exit, 0, `${scenario.label}: ${plan.stdout}${plan.stderr}`);
    assert.equal(plan.data.problems.some(line => /descriptor|sys_db_object/.test(line)), false,
      `${scenario.label}: ${JSON.stringify(plan.data.problems)}`);
    assert.ok(mock.requests.some(req => req.method === 'GET' && req.pathname === '/api/now/table/sys_db_object'
      && req.query === `name=${TARGET_TABLE}`), `${scenario.label}: target table read by name`);
    assert.deepEqual(mock.writes(), []);
  }

  const conflicts = [
    {
      label: 'different sys_id',
      rows: [{ sys_id: '9'.repeat(32), name: TARGET_TABLE, sys_scope: APP_SYS_ID }],
      pattern: /different sys_id|different id/i,
    },
    {
      label: 'foreign scope',
      rows: [{ sys_id: '1'.repeat(32), name: TARGET_TABLE, sys_scope: 'f'.repeat(32) }],
      pattern: /scope/i,
    },
    {
      label: 'unreadable scope',
      rows: [{ sys_id: '1'.repeat(32), name: TARGET_TABLE }],
      pattern: /scope/i,
    },
    {
      label: 'ambiguous duplicate rows',
      rows: [
        { sys_id: '1'.repeat(32), name: TARGET_TABLE, sys_scope: APP_SYS_ID },
        { sys_id: '9'.repeat(32), name: TARGET_TABLE, sys_scope: APP_SYS_ID },
      ],
      pattern: /2 rows|exactly one/i,
    },
    {
      label: 'read failure',
      fail: failure(403, 'ACL Restricted'),
      pattern: /could not be read|ACL Restricted|403/i,
    },
  ];
  for (const scenario of conflicts) {
    const mock = await targetMock(t, { rows: scenario.rows ?? [], fail: scenario.fail ?? null });
    const plan = await mock.run(['app', 'deploy', '--dir', root, '--plan', '--schema', schema]);
    assert.equal(plan.exit, 1, `${scenario.label} plan: ${plan.stdout}${plan.stderr}`);
    assert.ok(plan.data.problems.some(line => scenario.pattern.test(line)),
      `${scenario.label} plan problems: ${JSON.stringify(plan.data.problems)}`);
    assert.deepEqual(mock.writes(), [], `${scenario.label} plan writes nothing`);

    const deployed = await mock.run(['app', 'deploy', '--dir', root, '--schema', schema, '--yes'], { setupApp: fastDeploy });
    assert.equal(deployed.exit, 1, `${scenario.label} deploy: ${deployed.stdout}${deployed.stderr}`);
    assert.equal(deployed.envelope.ok, false, scenario.label);
    assert.ok(scenario.pattern.test(deployed.envelope.error ?? deployed.stdout + deployed.stderr),
      `${scenario.label} deploy error: ${deployed.envelope.error ?? deployed.stdout + deployed.stderr}`);
    assert.equal(mock.requestsTo('POST', '/sn_appclient_upload_processor.do').length, 0,
      `${scenario.label}: no upload request`);
    assert.deepEqual(mock.writes(), [], `${scenario.label}: zero writes`);
  }
});

// --- Live-correction outcomes (#1349) ---------------------------------------
// The IDs and installed rows below are the sanitized readback from the
// dev366743 package deploy: the parent descriptor table's sys_choice_set
// carrier 89a97148… was absent by id while exactly the two authored sys_choice
// rows were installed, and the omitted-access root's fallback collection row
// c5247961… came back with the platform default attributes string
// "enforce_dot_walk_cross_scope_access=true" for an uploaded blank value.

const LIVE_SCOPE = 'x_8821_bw01';
const LIVE_APP_ID = '3c43ca12eac2e8bdaf40f31579e199d9';
const LIVE_PARENT = 'x_8821_bw01_parent';
const LIVE_PARENT_ID = 'f2254ae49124972891011448225fee2a';
const LIVE_CATEGORY_UPLOAD = '3b50d996f65cc3d32e6e9067d4cdb84c';
const LIVE_CATEGORY_ACTUAL = '3e692d1593a9179016c8fd18dd03d6cb';
const LIVE_COLLECTION_UPLOAD = 'c7dd1e5801517d8005af109ac3da0198';
const LIVE_COLLECTION_ACTUAL = 'f6692d1593a9179016c8fd18dd03d6bf';
const LIVE_CARRIER = '89a971482e3e395a674e15e2702a7a15';
const LIVE_ALPHA = {
  sys_id: 'd1a9bd6423fcaa79afdb5d81b07edcac',
  fields: { inactive: 'false', language: 'en', sequence: '0', label: 'Alpha', value: 'alpha' },
};
const LIVE_BETA = {
  sys_id: '60154da701c334fb4220ce77cb519205',
  fields: { inactive: 'false', language: 'en', sequence: '1', label: 'Beta', value: 'beta' },
};
const LIVE_ROOT = 'x_8821_bw01_root';
const LIVE_ROOT_ID = '0f37edadf90b43f4fe4ff9609cb985ad';
const LIVE_ROOT_COLLECTION = 'c5247961507459deda8a0d0eb5837a30';
const LIVE_ROOT_TITLE = '1fbd51aa0bff859c28ee25430b321809';
const LIVE_PLATFORM_ATTRIBUTES = 'enforce_dot_walk_cross_scope_access=true';
const LIVE_APP_YAML = `export default ${JSON.stringify({
  version: 1,
  app: { name: 'Bootstrap Writer Live 01', scope: LIVE_SCOPE, sys_id: LIVE_APP_ID, version: '1.0.0' },
  backend: 'package',
}, null, 2)};\n`;

const COLUMN_FIELDS = {
  active: 'true', attributes: '', audit: 'false', create_roles: '', delete_roles: '', read_only: 'false',
  read_roles: '', text_index: 'false', write_roles: '', column_label: 'Category', element: 'category',
  choice: '3', default_value: 'alpha', display: 'false', function_field: 'false', internal_type: 'choice',
  mandatory: 'false', max_length: '40', primary: 'false', spell_check: 'false', table_reference: 'false',
  unique: 'false', use_dynamic_default: 'false', use_dependent_field: 'false', use_reference_qualifier: 'simple',
  xml_view: 'false',
};
const COLLECTION_FIELDS = {
  active: 'true', attributes: '', audit: 'false', create_roles: '', delete_roles: '', element: '',
  internal_type: 'collection', read_only: 'false', read_roles: '', sizeclass: '', text_index: 'false', write_roles: '',
};
const TITLE_FIELDS = {
  active: 'true', attributes: '', audit: 'false', create_roles: '', delete_roles: '', column_label: 'Title',
  element: 'title', internal_type: 'string', max_length: '40', read_only: 'false', read_roles: '',
  mandatory: 'false', primary: 'false', spell_check: 'false', table_reference: 'false', text_index: 'false',
  unique: 'false', use_dynamic_default: 'false', use_dependent_field: 'false', write_roles: '', xml_view: 'false',
};

function liveSchema() {
  const string = { type: 'string' };
  const boolean = { type: 'boolean' };
  return {
    version: 1,
    source: 'sys_dictionary',
    tables: {
      sys_db_object: {
        name: string, label: string, access: string, is_extendable: boolean, scriptable_table: boolean,
        ws_access: boolean, read_access: boolean, create_access: boolean, update_access: boolean, delete_access: boolean,
      },
      sys_dictionary: {
        name: string, element: string, internal_type: string, column_label: string, active: boolean, audit: boolean,
        unique: boolean, mandatory: boolean, read_only: boolean, display: boolean, function_field: boolean,
        spell_check: boolean, xml_view: boolean, table_reference: boolean, text_index: boolean,
        element_reference: boolean, primary: boolean, use_dynamic_default: boolean, use_dependent_field: boolean,
        use_reference_qualifier: string, max_length: { type: 'integer' }, attributes: string, choice: string,
        default_value: string, create_roles: string, read_roles: string, write_roles: string, delete_roles: string,
        sizeclass: string,
      },
      sys_choice_set: {
        name: string, element: string, sys_class_name: string, sys_name: string, sys_package: string, extra_semantics: string,
      },
      sys_choice: {
        name: string, element: string, inactive: boolean, language: string, sequence: { type: 'integer' },
        label: string, value: string,
      },
    },
    hierarchy: {},
  };
}

function liveAppRow() {
  return {
    sys_id: LIVE_APP_ID, name: 'Bootstrap Writer Live 01', scope: LIVE_SCOPE, version: '1.0.0',
    active: 'true', js_level: 'es_latest', licensable: 'true', vendor_prefix: '8821', private: 'false',
    source: LIVE_SCOPE, trackable: 'true',
  };
}

function carrierProject(t, {
  explicitAccess = true, columnAttributes = '', carrierFields = null, carrierChoices = null,
  extraRecords = {},
} = {}) {
  const access = explicitAccess
    ? { read_access: 'true', create_access: 'false', update_access: 'true', delete_access: 'false' }
    : {};
  const records = {
    'sys_db_object/parent': {
      sys_id: LIVE_PARENT_ID, table: 'sys_db_object',
      fields: {
        name: LIVE_PARENT, label: 'Bootstrap Live Parent', access: 'public', is_extendable: 'true',
        scriptable_table: 'false', ws_access: 'true', ...access,
      },
      children: {
        sys_dictionary: [
          {
            sys_id: LIVE_CATEGORY_UPLOAD, table: 'sys_dictionary',
            fields: {
              name: LIVE_PARENT, ...COLUMN_FIELDS, attributes: columnAttributes,
              internal_type: 'choice', column_label: 'Category',
            },
            children: {
              sys_choice: (carrierChoices ?? [LIVE_ALPHA, LIVE_BETA]).map(choice => ({
                sys_id: choice.sys_id, table: 'sys_choice', fields: { ...choice.fields },
              })),
              sys_choice_set: [{
                sys_id: LIVE_CARRIER, table: 'sys_choice_set',
                fields: carrierFields ?? {
                  sys_class_name: 'sys_choice_set', sys_name: 'category', sys_package: LIVE_APP_ID,
                },
              }],
            },
          },
          {
            sys_id: LIVE_COLLECTION_UPLOAD, table: 'sys_dictionary',
            fields: { name: LIVE_PARENT, ...COLLECTION_FIELDS },
          },
        ],
      },
    },
    ...extraRecords,
  };
  const root = writeAppProject(t, {
    appYaml: LIVE_APP_YAML,
    records,
    raw: { 'schema.json': `${JSON.stringify(liveSchema(), null, 2)}\n` },
  });
  return { root, schema: path.join(root, 'schema.json') };
}

function rootAttributeProject(t, { collectionAttributes = '', titleAttributes = '' } = {}) {
  const records = {
    'sys_db_object/root': {
      sys_id: LIVE_ROOT_ID, table: 'sys_db_object',
      fields: {
        name: LIVE_ROOT, label: 'Bootstrap Live Root Omitted', access: 'public', is_extendable: 'false',
        scriptable_table: 'false',
      },
      children: {
        sys_dictionary: [
          {
            sys_id: LIVE_ROOT_TITLE, table: 'sys_dictionary',
            fields: { name: LIVE_ROOT, ...TITLE_FIELDS, attributes: titleAttributes },
          },
          {
            sys_id: LIVE_ROOT_COLLECTION, table: 'sys_dictionary',
            fields: { name: LIVE_ROOT, ...COLLECTION_FIELDS, attributes: collectionAttributes },
          },
        ],
      },
    },
  };
  const root = writeAppProject(t, {
    appYaml: LIVE_APP_YAML,
    records,
    raw: { 'schema.json': `${JSON.stringify(liveSchema(), null, 2)}\n` },
  });
  return { root, schema: path.join(root, 'schema.json') };
}

function actualCarrierRows({
  choices = [LIVE_ALPHA, LIVE_BETA], carrierRows = [], actualOverrides = {}, childRow = row => row,
} = {}) {
  const dictionary = [
    {
      sys_id: LIVE_COLLECTION_ACTUAL, sys_scope: LIVE_APP_ID, name: LIVE_PARENT, ...COLLECTION_FIELDS,
      ...(actualOverrides.collection ?? {}),
    },
    {
      sys_id: LIVE_CATEGORY_ACTUAL, sys_scope: LIVE_APP_ID, name: LIVE_PARENT, ...COLUMN_FIELDS,
      element: 'category', column_label: 'Category', internal_type: 'choice',
      ...(actualOverrides.category ?? {}),
    },
  ];
  return {
    sys_app: [liveAppRow()],
    sys_db_object: [{
      sys_id: LIVE_PARENT_ID, sys_scope: LIVE_APP_ID, name: LIVE_PARENT, label: 'Bootstrap Live Parent',
      access: 'public', is_extendable: 'true', scriptable_table: 'false', ws_access: 'true',
      read_access: 'true', create_access: 'false', update_access: 'true', delete_access: 'false',
    }],
    sys_dictionary: dictionary,
    sys_choice: choices.map(choice => childRow({
      sys_id: choice.sys_id, ...choice.fields, name: LIVE_PARENT, element: 'category',
    })),
    sys_choice_set: carrierRows,
  };
}

function actualRootRows({ collectionAttributes = LIVE_PLATFORM_ATTRIBUTES, titleAttributes = '' } = {}) {
  return {
    sys_app: [liveAppRow()],
    sys_db_object: [{
      sys_id: LIVE_ROOT_ID, sys_scope: LIVE_APP_ID, name: LIVE_ROOT, label: 'Bootstrap Live Root Omitted',
      access: 'public', is_extendable: 'false', scriptable_table: 'false',
    }],
    sys_dictionary: [
      {
        sys_id: LIVE_ROOT_COLLECTION, sys_scope: LIVE_APP_ID, name: LIVE_ROOT, ...COLLECTION_FIELDS,
        attributes: collectionAttributes,
      },
      {
        sys_id: LIVE_ROOT_TITLE, sys_scope: LIVE_APP_ID, name: LIVE_ROOT, ...TITLE_FIELDS,
        attributes: titleAttributes,
      },
    ],
    sys_choice: [],
    sys_choice_set: [],
  };
}

async function liveInstallMock(t, tables, extraRoute = null) {
  let mock;
  mock = await createYamlWorkflowMock(t, {
    context: { scope: LIVE_SCOPE, scopeName: 'Bootstrap Writer Live 01' },
    tables: {
      ...tables,
      sys_scope: [{ sys_id: LIVE_APP_ID, scope: LIVE_SCOPE, name: 'Bootstrap Writer Live 01' }],
      sys_properties: [{ sys_id: '1'.repeat(32), name: 'sn_appauthor.all_company_keys', value: '8821' }],
    },
    route: req => {
      const custom = extraRoute?.(req);
      if (custom) return custom;
      if (req.pathname === '/api/now/appcreator/app/vendorprefix') return json({ result: 'x_8821_' });
      if (req.pathname === '/upload.do') {
        return html('<form action="/sys_upload.do" method="post"><input name="sysparm_ck" type="hidden" value="fixture-csrf"><input type="file" name="attachFile"></form>');
      }
      if (req.pathname === '/sn_appclient_upload_processor.do' && req.method === 'POST') {
        return json({ executionTracker: 'f'.repeat(32) });
      }
      if (req.pathname.startsWith('/api/sn_cicd/progress/')) {
        return json({ result: { status: '2', status_label: 'Successful', percent_complete: 100, status_message: 'Application installed successfully' } });
      }
      return undefined;
    },
  });
  return mock;
}

test('descriptor carrier verifies only through exact unique child choices and plan/deploy agree', async (t) => {
  const { root, schema } = carrierProject(t);
  const live = await liveInstallMock(t, actualCarrierRows());

  const plan = await live.run(['app', 'deploy', '--dir', root, '--plan', '--schema', schema]);
  assert.equal(plan.exit, 0, plan.stdout + plan.stderr);
  assert.deepEqual(plan.data.problems, []);
  assert.deepEqual(plan.data.adds, []);
  assert.deepEqual(plan.data.changes, []);
  assert.equal(plan.data.counts.unchanged, 7);
  assert.deepEqual(live.writes(), [], 'the preview writes nothing');

  const deployed = await live.run(['app', 'deploy', '--dir', root, '--schema', schema, '--yes'], { setupApp: fastDeploy });
  assert.equal(deployed.exit, 0, deployed.stdout + deployed.stderr);
  assert.equal(deployed.envelope.ok, true);
  assert.deepEqual(deployed.data.records, { verified: 6, total: 6 });
});

test('descriptor carrier does not excuse missing, wrong or extra child choices', async (t) => {
  const { root, schema } = carrierProject(t);
  const scenarios = [
    { label: 'missing choice', choices: [LIVE_ALPHA], choice: LIVE_BETA.sys_id, field: null },
    {
      label: 'wrong choice field',
      choices: [{ ...LIVE_ALPHA }, { ...LIVE_BETA, fields: { ...LIVE_BETA.fields, label: 'Wrong' } }],
      choice: LIVE_BETA.sys_id,
      field: 'label',
    },
    {
      label: 'extra child choice',
      choices: [...[LIVE_ALPHA, LIVE_BETA], {
        sys_id: 'e'.repeat(32),
        fields: { inactive: 'false', language: 'en', sequence: '2', label: 'Gamma', value: 'gamma' },
      }],
      choice: null,
      field: null,
    },
  ];
  for (const scenario of scenarios) {
    const live = await liveInstallMock(t, actualCarrierRows({ choices: scenario.choices }));
    const plan = await live.run(['app', 'deploy', '--dir', root, '--plan', '--schema', schema]);
    assert.equal(plan.exit, 0, `${scenario.label} plan: ${plan.stdout}${plan.stderr}`);
    assert.ok(plan.data.adds.some(row => row.table === 'sys_choice_set' && row.sys_id === LIVE_CARRIER),
      `${scenario.label} plan must not accept the carrier: ${JSON.stringify(plan.data.adds)}`);
    if (scenario.choice && scenario.field) {
      assert.ok(plan.data.changes.some(row => row.table === 'sys_choice' && row.sys_id === scenario.choice
        && row.fields.some(field => field.field === scenario.field)),
      `${scenario.label} plan change: ${JSON.stringify(plan.data.changes)}`);
    }

    const deployed = await live.run(['app', 'deploy', '--dir', root, '--schema', schema, '--yes'], { setupApp: fastDeploy });
    assert.equal(deployed.exit, 1, `${scenario.label} deploy: ${deployed.stdout}${deployed.stderr}`);
    assert.equal(deployed.envelope.ok, false, scenario.label);
    assert.match(deployed.envelope.error, new RegExp(`sys_choice_set/${LIVE_CARRIER}`), scenario.label);
    if (scenario.choice && scenario.field) {
      assert.match(deployed.envelope.error, new RegExp(`sys_choice/${scenario.choice} ${scenario.field}: uploaded`), scenario.label);
    }
  }
});

test('non-descriptor choice carriers keep their exact existing verification', async (t) => {
  const { root, schema } = carrierProject(t, { explicitAccess: false });
  const live = await liveInstallMock(t, actualCarrierRows());
  const plan = await live.run(['app', 'deploy', '--dir', root, '--plan', '--schema', schema]);
  assert.equal(plan.exit, 0, plan.stdout + plan.stderr);
  assert.deepEqual(plan.data.adds.map(row => `${row.table}/${row.sys_id}`), [`sys_choice_set/${LIVE_CARRIER}`]);
  assert.deepEqual(plan.data.changes, []);

  const deployed = await live.run(['app', 'deploy', '--dir', root, '--schema', schema, '--yes'], { setupApp: fastDeploy });
  assert.equal(deployed.exit, 1, deployed.stdout + deployed.stderr);
  assert.match(deployed.envelope.error, new RegExp(`sys_choice_set/${LIVE_CARRIER}: expected exactly one record, the instance returned 0`));
});

test('fallback collection attributes accept only the captured exact platform default', async (t) => {
  const { root, schema } = rootAttributeProject(t);
  const live = await liveInstallMock(t, actualRootRows());
  const plan = await live.run(['app', 'deploy', '--dir', root, '--plan', '--schema', schema]);
  assert.equal(plan.exit, 0, plan.stdout + plan.stderr);
  assert.deepEqual(plan.data.adds, []);
  assert.deepEqual(plan.data.changes, []);
  assert.deepEqual(plan.data.problems, []);

  const deployed = await live.run(['app', 'deploy', '--dir', root, '--schema', schema, '--yes'], { setupApp: fastDeploy });
  assert.equal(deployed.exit, 0, deployed.stdout + deployed.stderr);
  assert.equal(deployed.envelope.ok, true);
  assert.deepEqual(deployed.data.records, { verified: 3, total: 3 });
});

test('nonempty, arbitrary or non-collection attributes still fail readback', async (t) => {
  const scenarios = [
    {
      label: 'authored false',
      project: () => rootAttributeProject(t, { collectionAttributes: 'false' }),
      rows: () => actualRootRows(),
      row: LIVE_ROOT_COLLECTION,
      uploaded: 'false',
      instance: LIVE_PLATFORM_ATTRIBUTES,
    },
    {
      label: 'arbitrary extras',
      project: () => rootAttributeProject(t),
      rows: () => actualRootRows({ collectionAttributes: `${LIVE_PLATFORM_ATTRIBUTES},extra=true` }),
      row: LIVE_ROOT_COLLECTION,
      uploaded: '',
      instance: `${LIVE_PLATFORM_ATTRIBUTES},extra=true`,
    },
    {
      label: 'non-collection row',
      project: () => rootAttributeProject(t),
      rows: () => actualRootRows({ titleAttributes: LIVE_PLATFORM_ATTRIBUTES }),
      row: LIVE_ROOT_TITLE,
      uploaded: '',
      instance: LIVE_PLATFORM_ATTRIBUTES,
    },
  ];
  for (const scenario of scenarios) {
    const { root, schema } = scenario.project();
    const live = await liveInstallMock(t, scenario.rows());
    const plan = await live.run(['app', 'deploy', '--dir', root, '--plan', '--schema', schema]);
    assert.equal(plan.exit, 0, `${scenario.label} plan: ${plan.stdout}${plan.stderr}`);
    const change = plan.data.changes.find(item => item.table === 'sys_dictionary' && item.sys_id === scenario.row);
    assert.ok(change, `${scenario.label} plan change: ${JSON.stringify(plan.data.changes)}`);
    assert.deepEqual(change.fields, [{
      field: 'attributes', code: false, package_value: scenario.uploaded, instance_value: scenario.instance,
    }], `${scenario.label} plan field`);

    const deployed = await live.run(['app', 'deploy', '--dir', root, '--schema', schema, '--yes'], { setupApp: fastDeploy });
    assert.equal(deployed.exit, 1, `${scenario.label} deploy: ${deployed.stdout}${deployed.stderr}`);
    assert.match(deployed.envelope.error,
      new RegExp(`sys_dictionary/${scenario.row} attributes: uploaded ${JSON.stringify(scenario.uploaded)}, instance has ${JSON.stringify(scenario.instance)}`),
      scenario.label);
  }
});

test('descriptor carrier fallback declines unsupported carriers, unread or unbound children, and uncovered elements', async (t) => {
  const ghostChoice = {
    sys_id: 'c'.repeat(32), table: 'sys_choice',
    fields: {
      name: LIVE_PARENT, element: 'ghost', inactive: 'false', language: 'en', sequence: '0', label: 'Ghost', value: 'ghost',
    },
  };
  const ghostCarrier = {
    sys_id: 'e'.repeat(32), table: 'sys_choice_set',
    fields: {
      name: LIVE_PARENT, element: 'ghost', sys_class_name: 'sys_choice_set', sys_name: 'ghost', sys_package: LIVE_APP_ID,
    },
  };
  const scenarios = [
    {
      label: 'unsupported carrier fields',
      carrierId: LIVE_CARRIER,
      projectOptions: {
        carrierFields: {
          sys_class_name: 'not_a_choice_set', sys_name: 'not_category', sys_package: 'f'.repeat(32),
          extra_semantics: 'keep',
        },
      },
      tables: () => actualCarrierRows(),
    },
    {
      label: 'unread child fields',
      carrierId: LIVE_CARRIER,
      projectOptions: {},
      tables: () => actualCarrierRows({ childRow: row => ({ sys_id: row.sys_id }) }),
    },
    {
      label: 'unbound name/element',
      carrierId: LIVE_CARRIER,
      projectOptions: {},
      tables: () => actualCarrierRows({
        childRow: row => Object.fromEntries(
          Object.entries(row).filter(([key]) => key !== 'name' && key !== 'element'),
        ),
      }),
    },
    {
      label: 'element absent from descriptor column choices',
      carrierId: ghostCarrier.sys_id,
      projectOptions: { extraRecords: { 'sys_choice/ghost': ghostChoice, 'sys_choice_set/ghost': ghostCarrier } },
      tables: () => {
        const rows = actualCarrierRows();
        rows.sys_choice.push({ ...ghostChoice.fields, sys_id: ghostChoice.sys_id });
        return rows;
      },
    },
  ];
  for (const scenario of scenarios) {
    const { root, schema } = carrierProject(t, scenario.projectOptions);
    const live = await liveInstallMock(t, scenario.tables());
    const plan = await live.run(['app', 'deploy', '--dir', root, '--plan', '--schema', schema]);
    assert.equal(plan.exit, 0, `${scenario.label} plan: ${plan.stdout}${plan.stderr}`);
    assert.ok(plan.data.adds.some(row => row.table === 'sys_choice_set' && row.sys_id === scenario.carrierId),
      `${scenario.label} plan must not accept carrier ${scenario.carrierId}: ${JSON.stringify(plan.data.adds)}`);

    const deployed = await live.run(['app', 'deploy', '--dir', root, '--schema', schema, '--yes'], { setupApp: fastDeploy });
    assert.equal(deployed.exit, 1, `${scenario.label} deploy: ${deployed.stdout}${deployed.stderr}`);
    assert.match(deployed.envelope.error, new RegExp(`sys_choice_set/${scenario.carrierId}`), scenario.label);
  }
});

test('missing carrier absence is proved with a strict read, not a malformed lenient envelope', async (t) => {
  const { root, schema } = carrierProject(t);
  const live = await liveInstallMock(t, actualCarrierRows(), req => (
    req.method === 'GET' && req.pathname === '/api/now/table/sys_choice_set' ? json({}) : undefined
  ));
  const plan = await live.run(['app', 'deploy', '--dir', root, '--plan', '--schema', schema]);
  assert.equal(plan.exit, 1, plan.stdout + plan.stderr);
  assert.ok(plan.data.problems.some(line => line.includes(`sys_choice_set/${LIVE_CARRIER}`)),
    JSON.stringify(plan.data.problems));

  const deployed = await live.run(['app', 'deploy', '--dir', root, '--schema', schema, '--yes'], { setupApp: fastDeploy });
  assert.equal(deployed.exit, 1, deployed.stdout + deployed.stderr);
  assert.match(deployed.envelope.error, new RegExp(`sys_choice_set/${LIVE_CARRIER}`));
});

test('collection attributes normalize only when the actual row proves the collection key shape', async (t) => {
  const scenarios = [
    {
      label: 'missing element/internal_type',
      mutate: (row) => { delete row.element; delete row.internal_type; },
    },
    {
      label: 'non-collection shape',
      mutate: (row) => { row.element = 'title'; row.internal_type = 'string'; },
    },
    {
      label: 'different name key',
      mutate: (row) => { row.name = 'other_table'; },
    },
  ];
  for (const scenario of scenarios) {
    const { root, schema } = rootAttributeProject(t);
    const tables = actualRootRows();
    scenario.mutate(tables.sys_dictionary.find(row => row.sys_id === LIVE_ROOT_COLLECTION));
    const live = await liveInstallMock(t, tables);
    const plan = await live.run(['app', 'deploy', '--dir', root, '--plan', '--schema', schema]);
    assert.equal(plan.exit, 0, `${scenario.label} plan: ${plan.stdout}${plan.stderr}`);
    const change = plan.data.changes.find(item => item.table === 'sys_dictionary' && item.sys_id === LIVE_ROOT_COLLECTION);
    assert.ok(change?.fields.some(field => field.field === 'attributes'),
      `${scenario.label} plan must report attributes: ${JSON.stringify(plan.data.changes)}`);

    const deployed = await live.run(['app', 'deploy', '--dir', root, '--schema', schema, '--yes'], { setupApp: fastDeploy });
    assert.equal(deployed.exit, 1, `${scenario.label} deploy: ${deployed.stdout}${deployed.stderr}`);
    assert.match(deployed.envelope.error,
      new RegExp(`sys_dictionary/${LIVE_ROOT_COLLECTION} attributes: uploaded ""`), scenario.label);
  }
});


test('carrier fallback is not offered for a supplied built artifact that differs from project entries', async (t) => {
  const { root } = carrierProject(t);
  const project = readAppProject(root);
  const built = buildPackageZip(project);
  const custom = { ...built, entries: built.entries.filter(entry => !entry.name.startsWith('/dictionary/')) };
  const tables = actualCarrierRows();
  tables.sys_app = [Object.fromEntries(scopeVerificationFields(project).map(field => [field.name, field.value]))];
  const filterRows = (table, params) => {
    const rows = tables[table] ?? [];
    const query = params?.get?.('sysparm_query') ?? '';
    if (!query) return rows;
    return rows.filter(row => query.split('^').filter(Boolean).every((clause) => {
      if (clause === 'elementISEMPTY') return !row.element;
      const at = clause.indexOf('=');
      if (at < 0) return true;
      return String(row[clause.slice(0, at)] ?? '') === clause.slice(at + 1);
    }));
  };
  let uploads = 0;
  const sdk = {
    baseURL: 'https://fixture.invalid',
    _warmSession: async () => '',
    list: async (table, params) => filterRows(table, params),
    listStrict: async (table, params) => filterRows(table, params),
    request: async () => ({ result: { status: '2', status_label: 'Successful', percent_complete: 100 } }),
    rawRequest: async (url) => {
      if (url.includes('/vendorprefix')) return JSON.stringify({ result: 'x_8821_' });
      if (url.includes('/upload.do')) {
        return '<form action="/sys_upload.do" method="post"><input name="sysparm_ck" type="hidden" value="fixture-csrf"><input type="file" name="attachFile"></form>';
      }
      if (url.includes('/sn_appclient_upload_processor.do')) {
        uploads += 1;
        return JSON.stringify({ executionTracker: 'f'.repeat(32) });
      }
      return '';
    },
  };
  const error = await deployAppPackage({
    sdk, project, built: custom, schema: liveSchema(),
    options: { tracker: { wait: async () => {} }, rerun: 'jsn app deploy' },
  }).catch(thrown => thrown);
  assert.match(error.message, new RegExp(`sys_choice_set/${LIVE_CARRIER}`));
  assert.equal(uploads, 1);
});
