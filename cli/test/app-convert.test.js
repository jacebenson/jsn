// `jsn app convert` — a Now SDK (Fluent) project's built XML into a jsn app
// project (issue #922).
//
// The fixtures under test/fixtures/fluent-build are the files `now-sdk build`
// (SDK 4.14.2) actually wrote for a two-record Fluent app: its sys_app row, a
// system property and a Script Include. They are copied into a temporary
// project per test, so nothing here reads or writes an instance.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { SaxesParser } from 'saxes';
import { readAppProject } from '../src/app-project.js';
import {
  listBuildXML, modelFromBuild, normalizeBareAttributes, parseRecordXML,
  planFluentConversion, readFluentConfig,
} from '../src/app-convert.js';
import { applyProjectPlan, planProjectFiles } from '../src/app-pull.js';
import { buildAppPackage } from '../src/app-build-package.js';
import { cliEnv } from './support/app-project-fixtures.js';

const CLI = path.resolve('bin/jsn.js');
const FIXTURE = path.resolve('test/fixtures/fluent-build');
const EDGE_FIXTURE = path.resolve('test/fixtures/fluent-build-edge');
const TABLE_FIXTURE = path.resolve('test/fixtures/fluent-build-table');
const APP_SYS_ID = 'a1b2c3d4e5f60718293a4b5c6d7e8f90';
const INCLUDE_SYS_ID = '2067e4026f5f4766af30f627091c1540';
const EDGE_INCLUDE_SYS_ID = 'f'.repeat(32);

function tempDir(t, label) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `jsn-app-convert-${label}-`));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** A copy of the real build output, in a fresh project directory. */
function fluentProject(t, label = 'project') {
  return fluentProjectFrom(t, FIXTURE, label);
}

/** A project built from a named fixture, in a fresh project directory. */
function fluentProjectFrom(t, fixture, label) {
  const root = tempDir(t, label);
  const project = path.join(root, 'fluent-app');
  // The fixture keeps the built files under `dist-app` because the repository
  // ignores any `dist/` directory; the test puts them where a build leaves them.
  fs.mkdirSync(path.join(project, 'dist'), { recursive: true });
  fs.copyFileSync(path.join(fixture, 'now.config.json'), path.join(project, 'now.config.json'));
  fs.cpSync(path.join(fixture, 'dist-app'), path.join(project, 'dist', 'app'), { recursive: true });
  return project;
}

function convert(t, args, env) {
  return spawnSync(process.execPath, [CLI, 'app', 'convert', ...args], {
    encoding: 'utf8',
    env: env ?? cliEnv(path.dirname(args[0] ?? '.')),
  });
}

test('converts a real build output into a project the reader accepts', (t) => {
  const project = fluentProject(t);
  const out = path.join(path.dirname(project), 'jsn-app');
  const result = convert(t, [project, '--out', out]);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const payload = JSON.parse(result.stdout);
  assert.equal(payload.ok, true);
  assert.equal(payload.data.scope, 'x_snc_probe');
  assert.equal(payload.data.app, 'Probe App');
  assert.equal(payload.data.sys_id, APP_SYS_ID);
  // The build's app row names no version, so it is not kept: a commit writes
  // the whole row and would blank the installed app's version.
  assert.deepEqual(payload.data.by_table, { sys_module: 1, sys_properties: 1, sys_script_include: 1 });

  const read = readAppProject(out);
  assert.equal(read.app.name, 'Probe App');
  assert.equal(read.app.scope, 'x_snc_probe');
  assert.equal(read.app.sys_id, APP_SYS_ID);
  assert.equal(read.records.length, 3);
  // The property and the Script Include keep the sys_id the SDK assigned, so a
  // deploy updates the row the Fluent build created rather than a second copy.
  const include = read.records.find(record => record.table === 'sys_script_include');
  assert.equal(include.sys_id, INCLUDE_SYS_ID);
  assert.equal(include.fields.name, 'ProbeUtils');
  assert.equal(include.fields.api_name, 'x_snc_probe.ProbeUtils');
});

test('lifts a script column into code/ and keeps it out of fields', (t) => {
  const project = fluentProject(t);
  const out = path.join(path.dirname(project), 'jsn-app');
  const result = convert(t, [project, '--out', out]);
  assert.equal(result.status, 0, result.stderr);
  const read = readAppProject(out);
  const include = read.records.find(record => record.table === 'sys_script_include');
  const lifted = include.code.script;
  assert.match(lifted.path, /^records\/sys_script_include\/.*\.js$/);
  assert.equal(include.fields.script, undefined);
  assert.match(lifted.text, /var ProbeUtils = Class\.create\(\);/);
  assert.match(lifted.text, /hello: function \(\) \{ return 'hi'; \}/);
  // The single-file .js record on disk carries the exact script text above export default.
  assert.ok(fs.readFileSync(path.join(out, lifted.path), 'utf8').startsWith(lifted.text));
});

test('drops the fields the build rebuilds from identity', (t) => {
  const project = fluentProject(t);
  const out = path.join(path.dirname(project), 'jsn-app');
  assert.equal(convert(t, [project, '--out', out]).status, 0);
  const read = readAppProject(out);
  for (const record of read.records) {
    assert.equal(record.fields.sys_update_name, undefined, record.table);
    assert.equal(record.fields.sys_scope, undefined, record.table);
    assert.equal(record.fields.sys_id, undefined, record.table);
  }
});

test('a bare attribute the SDK writes is read as true, not refused as XML', () => {
  const xml = '<?xml version="1.0"?><record_update table="sys_app">'
    + '<sys_app action="INSERT_OR_UPDATE" apply_defaults><sys_id>' + APP_SYS_ID
    + '</sys_id><name>Probe App</name></sys_app></record_update>';
  const parsed = parseRecordXML(xml);
  assert.equal(parsed.records.length, 1);
  assert.equal(parsed.records[0].table, 'sys_app');
  assert.equal(parsed.records[0].values.get('name'), 'Probe App');
  // A quoted value that looks like a bare attribute is left alone.
  assert.match(normalizeBareAttributes('<a b="c" d>'), /b="c" d="true"/);
});

test('a record element with no sys_id is refused, not written blind', () => {
  const xml = '<record_update table="sys_properties"><sys_properties>'
    + '<name>x.probe</name></sys_properties></record_update>';
  const parsed = parseRecordXML(xml);
  const config = { scope: 'x_snc_probe', scopeId: APP_SYS_ID, name: 'Probe App' };
  assert.throws(
    () => modelFromBuild(parsed.records, config),
    /no sys_id/,
  );
});

test('a record nested inside its parent is converted as its own record', (t) => {
  const root = tempDir(t, 'nested');
  const project = path.join(root, 'fluent-app');
  fs.mkdirSync(path.join(project, 'dist', 'app', 'update'), { recursive: true });
  fs.writeFileSync(path.join(project, 'now.config.json'),
    JSON.stringify({ scope: 'x_snc_probe', scopeId: APP_SYS_ID, name: 'Probe App' }));
  fs.writeFileSync(path.join(project, 'dist', 'app', 'update', 'sys_ui_section_x.xml'),
    '<record_update table="sys_ui_section"><sys_ui_section action="INSERT_OR_UPDATE">'
    + `<sys_id>${'b'.repeat(32)}</sys_id><name>section</name>`
    + '<sys_ui_element action="INSERT_OR_UPDATE"><sys_id>' + 'c'.repeat(32) + '</sys_id>'
    + '<element>short_description</element></sys_ui_element></sys_ui_section></record_update>');
  const conversion = planFluentConversion({ dir: project });
  assert.deepEqual(conversion.records.map(record => record.table).sort(),
    ['sys_ui_element', 'sys_ui_section']);
});

test('a field that nests elements is refused by name instead of blanked', (t) => {
  const root = tempDir(t, 'nested-field');
  const project = path.join(root, 'fluent-app');
  fs.mkdirSync(path.join(project, 'dist', 'app', 'update'), { recursive: true });
  fs.writeFileSync(path.join(project, 'now.config.json'),
    JSON.stringify({ scope: 'x_snc_probe', scopeId: APP_SYS_ID, name: 'Probe App' }));
  // A value that carries elements of its own is not a record and not a string:
  // it has no `action`, so nothing here can be turned into a record.
  fs.writeFileSync(path.join(project, 'dist', 'app', 'update', 'sys_properties_x.xml'),
    '<record_update table="sys_properties"><sys_properties action="INSERT_OR_UPDATE">'
    + `<sys_id>${'b'.repeat(32)}</sys_id><name>x.probe</name>`
    + '<value><piece>one</piece></value></sys_properties></record_update>');
  assert.throws(
    () => planFluentConversion({ dir: project }),
    /nest elements/,
  );
});

test('every record in one record_update is converted, not just the first', () => {
  const xml = '<record_update>'
    + `<sys_variable_value action="INSERT_OR_UPDATE"><sys_id>${'1'.repeat(32)}</sys_id><value>one</value></sys_variable_value>`
    + `<sys_variable_value action="INSERT_OR_UPDATE"><sys_id>${'2'.repeat(32)}</sys_id><value>two</value></sys_variable_value>`
    + `<sys_variable_value action="INSERT_OR_UPDATE"><sys_id>${'3'.repeat(32)}</sys_id><value>three</value></sys_variable_value>`
    + '</record_update>';
  const parsed = parseRecordXML(xml);
  assert.deepEqual(parsed.records.map(record => record.values.get('value')), ['one', 'two', 'three']);
});

test('the SDK nested form section converts to its records without a wrapper', () => {
  const xml = '<record_update>'
    + `<sys_ui_section caption="Reviews" section_id="${'a'.repeat(32)}" table="incident" view="">`
    + `<sys_ui_element action="INSERT_OR_UPDATE"><sys_id>${'4'.repeat(32)}</sys_id>`
    + '<element>short_description</element><position>0</position></sys_ui_element>'
    + `<sys_ui_element action="INSERT_OR_UPDATE"><sys_id>${'5'.repeat(32)}</sys_id>`
    + '<element>assigned_to</element><position>1</position></sys_ui_element>'
    + `<sys_ui_section action="INSERT_OR_UPDATE"><sys_id>${'a'.repeat(32)}</sys_id>`
    + '<caption>Reviews</caption></sys_ui_section>'
    + '</sys_ui_section></record_update>';
  const parsed = parseRecordXML(xml);
  assert.deepEqual(parsed.records.map(record => record.table),
    ['sys_ui_element', 'sys_ui_element', 'sys_ui_section']);
  assert.deepEqual(parsed.records.map(record => record.values.get('element')).filter(Boolean),
    ['short_description', 'assigned_to']);
  assert.deepEqual(parsed.nested, [], 'the section wrapper is structure, not a field');
});

test('a choice set wrapper that carries an action of its own is structure, not a record', () => {
  // The SDK writes a choice list as a sys_choice_set element, with its own action, holding the
  // sys_choice_set row and its sys_choice rows; the outer element has no sys_id and no columns.
  const xml = '<record_update>'
    + '<sys_choice_set action="INSERT_OR_UPDATE" field="state" table="x_probe_task" version="3" apply_defaults="true">'
    + `<sys_choice_set action="INSERT_OR_UPDATE" apply_defaults="true"><sys_id>${'6'.repeat(32)}</sys_id>`
    + '<element>state</element><name>x_probe_task</name></sys_choice_set>'
    + `<sys_choice action="INSERT_OR_UPDATE"><sys_id>${'7'.repeat(32)}</sys_id><value>open</value></sys_choice>`
    + `<sys_choice action="INSERT_OR_UPDATE"><sys_id>${'8'.repeat(32)}</sys_id><value>closed</value></sys_choice>`
    + '</sys_choice_set></record_update>';
  const parsed = parseRecordXML(xml);
  assert.deepEqual(parsed.records.map(record => `${record.table}/${record.sys_id[0]}`),
    ['sys_choice_set/6', 'sys_choice/7', 'sys_choice/8']);
  const model = modelFromBuild(parsed.records, { scope: 'x_probe', name: 'Probe' });
  assert.equal(model.records.length, 3);
});

test('a delete_multiple instruction becomes a scoped cleanup, not a skipped loss', (t) => {
  // An ATF step with inputs: the SDK clears the step's variable values, then writes them again.
  // The instruction must survive as a cleanup file and as a delete_multiple payload element,
  // ordered before the child inserts it is meant to precede.
  const step = 'c'.repeat(32);
  const childA = 'a'.repeat(32);
  const childB = 'b'.repeat(32);
  const root = tempDir(t, 'cleanup');
  const project = path.join(root, 'fluent-app');
  fs.mkdirSync(path.join(project, 'dist', 'app', 'update'), { recursive: true });
  fs.writeFileSync(path.join(project, 'now.config.json'),
    JSON.stringify({ scope: 'x_snc_probe', scopeId: APP_SYS_ID, name: 'Probe App' }));
  fs.writeFileSync(path.join(project, 'dist', 'app', 'update', 'sys_atf_step_x.xml'),
    '<record_update>'
    + `<sys_atf_step action="INSERT_OR_UPDATE"><sys_id>${step}</sys_id><order>1</order></sys_atf_step>`
    + `<sys_variable_value action="delete_multiple" query="document_key=${step}"/>`
    + `<sys_variable_value action="INSERT_OR_UPDATE"><sys_id>${childA}</sys_id>`
    + `<document>sys_atf_step</document><document_key>${step}</document_key><value>one</value></sys_variable_value>`
    + `<sys_variable_value action="INSERT_OR_UPDATE"><sys_id>${childB}</sys_id>`
    + `<document>sys_atf_step</document><document_key>${step}</document_key><value>two</value></sys_variable_value>`
    + '</record_update>');
  const out = path.join(root, 'jsn-app');
  const converted = convert(t, [project, '--out', out]);
  assert.equal(converted.status, 0, converted.stderr || converted.stdout);
  const payload = JSON.parse(converted.stdout);
  assert.equal(payload.data.cleanups, 1);
  assert.deepEqual(payload.data.skipped, []);
  assert.deepEqual(payload.data.by_table, { sys_atf_step: 1, sys_variable_value: 2 });

  const [cleanupFile] = fs.readdirSync(path.join(out, 'records', 'sys_variable_value'))
    .filter(name => name.endsWith('.cleanup.json'));
  assert.ok(cleanupFile, 'the instruction is written as a cleanup file');
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(out, 'records', 'sys_variable_value', cleanupFile), 'utf8')), {
    table: 'sys_variable_value',
    cleanup: true,
    query: `document_key=${step}`,
    anchor_table: 'sys_atf_step',
    anchor_sys_id: step,
  });
  const read = readAppProject(out);
  assert.deepEqual(read.cleanups.map(entry => [entry.table, entry.query, entry.anchor_table, entry.anchor_sys_id]),
    [['sys_variable_value', `document_key=${step}`, 'sys_atf_step', step]]);

  const built = spawnSync(process.execPath, [CLI, 'app', 'build', '--dir', out, '--out', path.join(out, 'build.xml')], {
    encoding: 'utf8',
    env: cliEnv(out),
  });
  assert.equal(built.status, 0, built.stderr || built.stdout);
  const xml = fs.readFileSync(path.join(out, 'build.xml'), 'utf8');
  assert.match(xml, /&lt;sys_variable_value action="delete_multiple" query="document_key=/);
  // The anchor member precedes every member of the table it clears.
  assert.ok(xml.indexOf(`<name>sys_atf_step_${step}</name>`) < xml.indexOf(`<name>sys_variable_value_${childA}</name>`));
  assert.ok(xml.indexOf(`<name>sys_atf_step_${step}</name>`) < xml.indexOf(`<name>sys_variable_value_${childB}</name>`));
  const inspection = JSON.parse(built.stdout).data;
  assert.equal(inspection.cleanups, 1);
});

test('an unsafe or unanchored delete_multiple is refused, and convert writes nothing', (t) => {
  const step = 'c'.repeat(32);
  const config = { scope: 'x_snc_probe', scopeId: APP_SYS_ID, name: 'Probe App' };
  const instruction = query => parseRecordXML('<record_update>'
    + `<sys_atf_step action="INSERT_OR_UPDATE"><sys_id>${step}</sys_id><order>1</order></sys_atf_step>`
    + `<sys_variable_value action="delete_multiple" query="${query}"/>`
    + '</record_update>').records;
  for (const query of ['', 'name=x^ORname=y', 'nameLIKEabc', `document_key=${step}^ORDERBYname`]) {
    assert.throws(() => modelFromBuild(instruction(query), config), /unsafe or malformed|no record this build converts/,
      `query ${JSON.stringify(query)} must be refused`);
  }
  // A query that names no converted record is refused rather than anchored to nothing.
  assert.throws(
    () => modelFromBuild(instruction('document_key=' + 'f'.repeat(32)), config),
    /names no record this build converts/,
  );

  const root = tempDir(t, 'unsafe-cleanup');
  const project = path.join(root, 'fluent-app');
  fs.mkdirSync(path.join(project, 'dist', 'app'), { recursive: true });
  fs.writeFileSync(path.join(project, 'now.config.json'),
    JSON.stringify({ scope: 'x_snc_probe', scopeId: APP_SYS_ID, name: 'Probe App' }));
  fs.writeFileSync(path.join(project, 'dist', 'app', 'bad.xml'),
    '<record_update><sys_variable_value action="delete_multiple" query="nameLIKEabc"/></record_update>');
  const out = path.join(root, 'jsn-app');
  const result = convert(t, [project, '--out', out]);
  assert.notEqual(result.status, 0);
  assert.equal(JSON.parse(result.stdout).code, 'unsupported_cleanup');
  assert.ok(!fs.existsSync(out), 'a refused conversion writes no project');
});

test('a cleanup query scoped by a shared value, not a parent reference, is refused', (t) => {
  // `value=shared` matches every parent's child rows that carry that value, not
  // one parent's rows. Conversion must not pick whichever record happens to
  // hold "shared" as an anchor.
  const step = 'c'.repeat(32);
  const config = { scope: 'x_snc_probe', scopeId: APP_SYS_ID, name: 'Probe App' };
  const records = parseRecordXML('<record_update>'
    + `<sys_hub_step_instance action="INSERT_OR_UPDATE"><sys_id>${step}</sys_id>`
    + '<label>Step</label><value>shared</value></sys_hub_step_instance>'
    + '<sys_variable_value action="delete_multiple" query="value=shared"/>'
    + '</record_update>').records;
  assert.throws(() => modelFromBuild(records, config), /names no record this build converts/);

  const root = tempDir(t, 'shared-value-cleanup');
  const project = path.join(root, 'fluent-app');
  fs.mkdirSync(path.join(project, 'dist', 'app'), { recursive: true });
  fs.writeFileSync(path.join(project, 'now.config.json'),
    JSON.stringify({ scope: 'x_snc_probe', scopeId: APP_SYS_ID, name: 'Probe App' }));
  fs.writeFileSync(path.join(project, 'dist', 'app', 'bad.xml'),
    '<record_update>'
    + `<sys_hub_step_instance action="INSERT_OR_UPDATE"><sys_id>${step}</sys_id><value>shared</value></sys_hub_step_instance>`
    + '<sys_variable_value action="delete_multiple" query="value=shared"/>'
    + '</record_update>');
  const out = path.join(root, 'jsn-app');
  const result = convert(t, [project, '--out', out]);
  assert.notEqual(result.status, 0);
  assert.equal(JSON.parse(result.stdout).code, 'unsupported_cleanup');
  assert.ok(!fs.existsSync(out), 'a refused conversion writes no project');
});

test('unknown dictionary internal types get the fallback length even for object prototype names', () => {
  const id = 'd'.repeat(32);
  const xml = '<record_update table="sys_dictionary"><sys_dictionary>'
    + `<sys_id>${id}</sys_id><element>probe</element><internal_type>__proto__</internal_type><max_length/>`
    + '</sys_dictionary></record_update>';
  const model = modelFromBuild(parseRecordXML(xml).records, { scope: 'x_probe', name: 'Probe' });
  assert.equal(model.records[0].fields.max_length, '40');
});

test('a record the build deletes converts to a tombstone and builds as a DELETE, never an insert', (t) => {
  // `now-sdk build` writes a record removed from source as action="DELETE" holding only its
  // identity. Converted as a live record it would ship an insert of a blank row.
  const project = fluentProject(t, 'deleted');
  const gone = 'e'.repeat(32);
  const dir = path.join(project, 'dist', 'app', 'author_elective_update');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `sys_app_module_${gone}.xml`),
    '<?xml version="1.0"?><record_update table="sys_app_module">'
    + `<sys_app_module action="DELETE" apply_defaults="true"><sys_id>${gone}</sys_id>`
    + `<sys_scope display_value="x_snc_probe">${APP_SYS_ID}</sys_scope>`
    + `<sys_update_name>sys_app_module_${gone}</sys_update_name></sys_app_module></record_update>`);
  const out = path.join(path.dirname(project), 'jsn-app');
  const converted = convert(t, [project, '--out', out]);
  assert.equal(converted.status, 0, converted.stderr || converted.stdout);
  assert.equal(JSON.parse(converted.stdout).data.tombstones, 1);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(out, 'records', 'sys_app_module', `${gone}.deleted.json`), 'utf8')),
    { sys_id: gone, table: 'sys_app_module', deleted: true });
  assert.ok(!fs.readdirSync(path.join(out, 'records', 'sys_app_module')).some(name => !name.endsWith('.deleted.json')),
    'no live record file for the deleted row');
  const built = spawnSync(process.execPath, [CLI, 'app', 'build', '--dir', out, '--out', path.join(out, 'build.xml')], {
    encoding: 'utf8',
    env: cliEnv(out),
  });
  assert.equal(built.status, 0, built.stderr || built.stdout);
  const xml = fs.readFileSync(path.join(out, 'build.xml'), 'utf8');
  assert.match(xml, new RegExp(`<name>sys_app_module_${gone}</name>[^]*?<action>DELETE</action>`));
  assert.match(xml, /sys_app_module action="DELETE"/);
  assert.doesNotMatch(xml, /sys_app_module action="INSERT_OR_UPDATE"/);
});

test('a tombstone the build no longer deletes is refused on re-run, and --force removes it', (t) => {
  // A record deleted in one build and back (same sys_id) in the next: the old tombstone and the
  // new live file would both claim it, and the project would no longer build.
  const project = fluentProject(t, 'revived');
  const include = fs.readdirSync(path.join(project, 'dist', 'app', 'update'))
    .find(name => name.includes(INCLUDE_SYS_ID));
  const live = fs.readFileSync(path.join(project, 'dist', 'app', 'update', include), 'utf8');
  fs.writeFileSync(path.join(project, 'dist', 'app', 'update', include),
    '<?xml version="1.0"?><record_update table="sys_script_include">'
    + `<sys_script_include action="DELETE"><sys_id>${INCLUDE_SYS_ID}</sys_id></sys_script_include></record_update>`);
  const out = path.join(path.dirname(project), 'jsn-app');
  assert.equal(convert(t, [project, '--out', out]).status, 0);
  const tombstone = path.join(out, 'records', 'sys_script_include', `${INCLUDE_SYS_ID}.deleted.json`);
  assert.ok(fs.existsSync(tombstone));

  fs.writeFileSync(path.join(project, 'dist', 'app', 'update', include), live);
  const before = fs.readdirSync(path.join(out, 'records', 'sys_script_include')).sort();
  const refused = convert(t, [project, '--out', out]);
  assert.notEqual(refused.status, 0);
  assert.equal(JSON.parse(refused.stdout).code, 'local_edits');
  assert.match(refused.stdout + refused.stderr, new RegExp(`${INCLUDE_SYS_ID}\\.deleted\\.json`));
  assert.deepEqual(fs.readdirSync(path.join(out, 'records', 'sys_script_include')).sort(), before, 'nothing written');

  // A forced conversion can still fail during plan validation. It must not delete
  // stale tombstones before proving the new project is readable.
  fs.writeFileSync(path.join(project, 'dist', 'app', 'update', include), live.replaceAll('sys_script_include', 'Foo'));
  const invalid = convert(t, [project, '--out', out, '--force']);
  assert.equal(invalid.status, 1, invalid.stdout || invalid.stderr);
  assert.equal(JSON.parse(invalid.stdout).code, 'plan_unreadable');
  assert.ok(fs.existsSync(tombstone), 'failed conversion leaves the stale tombstone untouched');

  fs.writeFileSync(path.join(project, 'dist', 'app', 'update', include), live);
  const forced = convert(t, [project, '--out', out, '--force']);
  assert.equal(forced.status, 0, forced.stderr || forced.stdout);
  assert.ok(!fs.existsSync(tombstone));
  const built = spawnSync(process.execPath, [CLI, 'app', 'build', '--dir', out, '--out', path.join(out, 'build.xml')], {
    encoding: 'utf8',
    env: cliEnv(out),
  });
  assert.equal(built.status, 0, built.stderr || built.stdout);
});

test('forced stale-tombstone cleanup cannot follow a records symlink outside the project', (t) => {
  if (process.platform === 'win32') t.skip('directory symlinks are unavailable without extra privileges');
  const project = fluentProject(t, 'tombstone-link');
  const out = path.join(path.dirname(project), 'jsn-app');
  assert.equal(convert(t, [project, '--out', out]).status, 0);

  const outside = path.join(path.dirname(project), 'outside-records');
  const tableDir = path.join(outside, 'x_probe_thing');
  fs.mkdirSync(tableDir, { recursive: true });
  const id = 'f'.repeat(32);
  const tombstone = path.join(tableDir, `${id}.deleted.json`);
  fs.writeFileSync(tombstone, JSON.stringify({ sys_id: id, table: 'x_probe_thing', deleted: true }));
  fs.rmSync(path.join(out, 'records'), { recursive: true });
  fs.symlinkSync(outside, path.join(out, 'records'), 'dir');

  const result = convert(t, [project, '--out', out, '--force']);
  assert.equal(result.status, 1, result.stdout || result.stderr);
  assert.equal(JSON.parse(result.stdout).code, 'write_error');
  assert.ok(fs.existsSync(tombstone), 'external tombstone remains untouched');
});

test('two files for one record are refused rather than one silently winning', (t) => {
  const root = tempDir(t, 'duplicate');
  const project = path.join(root, 'fluent-app');
  const update = path.join(project, 'dist', 'app', 'update');
  fs.mkdirSync(update, { recursive: true });
  fs.writeFileSync(path.join(project, 'now.config.json'),
    JSON.stringify({ scope: 'x_snc_probe', scopeId: APP_SYS_ID, name: 'Probe App' }));
  const one = '<record_update table="sys_properties"><sys_properties>'
    + `<sys_id>${'d'.repeat(32)}</sys_id><name>x.probe</name></sys_properties></record_update>`;
  fs.writeFileSync(path.join(update, 'a.xml'), one);
  fs.writeFileSync(path.join(update, 'b.xml'), one);
  assert.throws(
    () => planFluentConversion({ dir: project }),
    /appears twice/,
  );
});

test('an unbuilt project is refused with the command that produces the XML', (t) => {
  const root = tempDir(t, 'unbuilt');
  const project = path.join(root, 'fluent-app');
  fs.mkdirSync(project, { recursive: true });
  fs.writeFileSync(path.join(project, 'now.config.json'),
    JSON.stringify({ scope: 'x_snc_probe', scopeId: APP_SYS_ID, name: 'Probe App' }));
  assert.throws(
    () => planFluentConversion({ dir: project }),
    /now-sdk build/,
  );
});

test('a directory that is not a Now SDK project is refused by name', (t) => {
  const project = tempDir(t, 'not-fluent');
  assert.throws(
    () => readFluentConfig(project),
    /No now\.config\.json/,
  );
});

test('--out inside the SDK project is refused', (t) => {
  const project = fluentProject(t);
  const result = convert(t, [project, '--out', path.join(project, 'converted')]);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr + result.stdout, /inside the Now SDK project/);
});

test('--dry-run reports the conversion and writes nothing', (t) => {
  const project = fluentProject(t);
  const out = path.join(path.dirname(project), 'jsn-app');
  const result = convert(t, [project, '--out', out, '--dry-run']);
  assert.equal(result.status, 0, result.stderr);
  const payload = JSON.parse(result.stdout);
  assert.equal(payload.data.dry_run, true);
  assert.equal(payload.data.records, 3);
  assert.equal(fs.existsSync(out), false);
});

test('a second run over its own output is a no-op, not a rewrite', (t) => {
  const project = fluentProject(t);
  const out = path.join(path.dirname(project), 'jsn-app');
  assert.equal(convert(t, [project, '--out', out]).status, 0);
  const second = convert(t, [project, '--out', out]);
  assert.equal(second.status, 0, second.stderr);
  const payload = JSON.parse(second.stdout);
  assert.equal(payload.data.written, 0);
  assert.equal(payload.data.removed, 0);
});

test('the plan writes app.js, records/ and code/ in the pull layout', (t) => {
  const project = fluentProject(t);
  const config = readFluentConfig(project);
  assert.deepEqual(config, { scope: 'x_snc_probe', scopeId: APP_SYS_ID, name: 'Probe App' });
  const conversion = planFluentConversion({ dir: project });
  const plan = planProjectFiles({ app: conversion.app, records: conversion.records });
  assert.match(plan.appJs, /"name": "Probe App"/);
  assert.ok([...plan.files.keys()].every(location => (
    location.startsWith('records/') || location.startsWith('code/')
  )));
  assert.equal(conversion.skipped.length, 0);
  assert.equal(listBuildXML(conversion.buildRoot).length, 4);
});

test('the converted project builds without an instance', (t) => {
  const project = fluentProject(t);
  const out = path.join(path.dirname(project), 'jsn-app');
  assert.equal(convert(t, [project, '--out', out]).status, 0);
  const built = spawnSync(process.execPath, [CLI, 'app', 'build', '--dir', out, '--out', path.join(out, 'build.xml')], {
    encoding: 'utf8',
    env: cliEnv(out),
  });
  assert.equal(built.status, 0, built.stderr || built.stdout);
  const payload = JSON.parse(built.stdout);
  assert.equal(payload.data.updates, 3);
  assert.equal(payload.data.written_to_instance, false);
  const xml = fs.readFileSync(path.join(out, 'build.xml'), 'utf8');
  assert.match(xml, /x_snc_probe\.ProbeUtils/);
  assert.match(xml, /x_snc_probe\.probe\.enabled/);
});

test('a column the build leaves without a length gets the length the SDK uses for its type', (t) => {
  // `now-sdk build` (4.11.2) writes an empty <max_length/> for a column whose
  // source names no maxLength. A retrieved set with no length previews each
  // column the instance already has as "Invalid new length (-1)".
  const project = fluentProjectFrom(t, TABLE_FIXTURE, 'table');
  const out = path.join(path.dirname(project), 'jsn-app');
  const result = convert(t, [project, '--out', out]);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const artifact = path.join(out, 'build.xml');
  const built = spawnSync(process.execPath, [CLI, 'app', 'build', '--dir', out, '--out', artifact], {
    encoding: 'utf8',
    env: cliEnv(out),
  });
  assert.equal(built.status, 0, built.stderr || built.stdout);
  const lengths = {};
  const appRows = [];
  for (const [, payload] of fs.readFileSync(artifact, 'utf8').matchAll(/<payload>([\s\S]*?)<\/payload>/g)) {
    const text = payload.replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&amp;', '&');
    const column = /<sys_dictionary [^>]*element="([^"]*)"/.exec(text);
    if (column) lengths[column[1] || '(table)'] = /<max_length>([^<]*)<\/max_length>/.exec(text)?.[1] ?? null;
    if (text.startsWith('<record_update table="sys_app">')) appRows.push(text);
  }
  // The lengths dev485581 holds for these columns after an SDK install; a
  // declared maxLength is kept, and the table's own row gets none.
  assert.deepEqual(lengths, { '(table)': null, key_number: '40', borrower: '32', loaned_on: '40', note: '100' });
  // The SDK build's app row ships whole, with its version: a commit writes
  // every field of it, so a field left out would be blanked on the instance.
  assert.equal(JSON.parse(built.stdout).data.version, '1.0.0');
  assert.equal(appRows.length, 1);
  for (const element of ['<version>1.0.0</version>', '<active>true</active>', '<js_level>es_latest</js_level>',
    '<source>x_snc_loans</source>', '<runtime_access_tracking>permissive</runtime_access_tracking>',
    '<sys_scope>b1c2d3e4f5a60718293a4b5c6d7e8f90</sys_scope>', '<sys_update_name>sys_app_b1c2d3e4f5a60718293a4b5c6d7e8f90</sys_update_name>']) {
    assert.ok(appRows[0].includes(element), `${element} in ${appRows[0]}`);
  }
});

test('bare-attribute normalization leaves CDATA and quoted values untouched', () => {
  // A quoted value with a space is a label, not two attributes: the third
  // word used to be rewritten as a bare attribute and truncate the value.
  assert.equal(
    normalizeBareAttributes('<a display_value="My Probe App" apply_defaults>'),
    '<a display_value="My Probe App" apply_defaults="true">',
  );
  // Script text inside CDATA is not markup: tag-like strings must survive
  // byte for byte, or the emitted JavaScript is silently invalid.
  const cdata = '<script><![CDATA[var t = "<input disabled>";]]></script>';
  assert.equal(normalizeBareAttributes(cdata), cdata);
  // Single quotes and processing instructions are likewise opaque.
  assert.equal(
    normalizeBareAttributes(`<x a="b" note='c d' f><?pi value="e f"?></x>`),
    `<x a="b" note='c d' f="true"><?pi value="e f"?></x>`,
  );
});

test('whitespace around an attribute equals sign keeps the quoted value', () => {
  const xml = '<record_update table="x"><x>'
    + '<label display_value = "My Probe App">ok</label>'
    + '</x></record_update>';
  // Whitespace before and after `=` is valid XML; the value stays one quoted
  // string rather than being split into bare attributes.
  assert.equal(normalizeBareAttributes(xml), xml);
  const parsed = parseRecordXML(xml);
  assert.equal(parsed.records.length, 1);
  assert.equal(parsed.records[0].values.get('label'), 'ok');
});

test('tabs and newlines around equals keep double and single quoted values', () => {
  const spaced = '<a first\t=\t"My Probe App" second\n=\n\'John Q Smith\' third>';
  assert.equal(
    normalizeBareAttributes(spaced),
    '<a first\t=\t"My Probe App" second\n=\n\'John Q Smith\' third="true">',
  );
  const mixed = '<a first = "My Probe App" second \t=\t \'John Q Smith\' bare>';
  assert.equal(
    normalizeBareAttributes(mixed),
    '<a first = "My Probe App" second \t=\t \'John Q Smith\' bare="true">',
  );
  const parsed = parseRecordXML('<record_update table="x"><x>'
    + '<label display_value \t=\n "My Probe App">ok</label>'
    + '</x></record_update>');
  assert.equal(parsed.records[0].values.get('label'), 'ok');
});

test('a build with CDATA script text and a multiword label converts and builds, not corrupts', (t) => {
  const project = fluentProjectFrom(t, EDGE_FIXTURE, 'edge-project');
  const out = path.join(path.dirname(project), 'jsn-app');
  const result = convert(t, [project, '--out', out]);
  assert.equal(result.status, 0, result.stderr || result.stdout);

  const read = readAppProject(out);
  const include = read.records.find(record => record.table === 'sys_script_include');
  assert.equal(include.sys_id, EDGE_INCLUDE_SYS_ID);
  // The label's third word must not become an injected attribute.
  assert.equal(include.fields.created_by, '0123456789abcdef0123456789abcdef');
  // CDATA text is carried verbatim: no `disabled="true"`, no rewritten tags.
  assert.equal(include.code.script.text,
    'var template = "<input disabled>";\n'
    + 'var label = "<a display_value=\\"My Probe App\\" apply_defaults>";\n'
    + 'function render() { return template + label; }');

  const artifact = path.join(out, 'Edge-App.xml');
  const built = spawnSync(process.execPath,
    [CLI, 'app', 'build', '--dir', out, '--out', artifact], {
      encoding: 'utf8',
      env: cliEnv(out),
    });
  assert.equal(built.status, 0, built.stderr || built.stdout);
  const xml = fs.readFileSync(artifact, 'utf8');
  // The built envelope parses: an injected attribute or a split label would
  // surface here as well as in the script assertion below.
  const parser = new SaxesParser();
  const parseErrors = [];
  parser.on('error', error => parseErrors.push(error.message));
  parser.write(xml).close();
  assert.deepEqual(parseErrors, []);
  assert.match(xml, /<sys_update_xml action="INSERT_OR_UPDATE">/);
  // The script body is escaped, never rewritten into an attribute value.
  assert.doesNotMatch(xml, /disabled=&(amp;)?quot;true/);
  assert.match(xml, /My Probe App/);
});

test('conversion advertises the update-set promotion path, not app deploy', (t) => {
  const project = fluentProjectFrom(t, EDGE_FIXTURE, 'edge-commands');
  const out = path.join(path.dirname(project), 'jsn-app');
  const result = convert(t, [project, '--out', out]);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const payload = JSON.parse(result.stdout);
  const commands = payload.data.next_commands;
  assert.ok(Array.isArray(commands) && commands.length > 1, JSON.stringify(commands));

  // The converted project's backend is update-set; `app deploy` refuses it.
  assert.equal(readAppProject(out).backend, 'update-set');
  assert.ok(commands.every(command => !command.includes('app deploy')),
    `advertised a deploy the backend refuses: ${commands.join(' | ')}`);
  assert.match(commands[0], /^jsn app build --dir .+ --out .+Edge-App\.xml['"]?$/);
  assert.ok(commands.some(command => command.startsWith('jsn updatesets import ')));
  assert.ok(commands.some(command => command.startsWith('jsn updatesets preview ')));
  assert.ok(commands.some(command => command.startsWith('jsn updatesets commit ')));

  // The advertised build produces the artifact the advertised import names.
  const built = spawnSync(process.execPath,
    [CLI, 'app', 'build', '--dir', out, '--out', path.join(out, 'Edge-App.xml')], {
      encoding: 'utf8',
      env: cliEnv(out),
    });
  assert.equal(built.status, 0, built.stderr || built.stdout);
  assert.equal(fs.existsSync(path.join(out, 'Edge-App.xml')), true);

  // `updatesets import` is a real command, so the hint is not a dead end.
  const help = spawnSync(process.execPath, [CLI, 'updatesets', 'import', '--help'], {
    encoding: 'utf8',
    env: cliEnv(out),
  });
  assert.equal(help.status, 0, help.stderr || help.stdout);
});

test('conversion drops known Now SDK non-column XML fields and reports them (#1082)', (t) => {
  const dir = tempDir(t, 'sdk-non-columns');
  fs.writeFileSync(path.join(dir, 'now.config.json'), JSON.stringify({
    scope: 'x_1_demo',
    scopeId: 'a'.repeat(32),
    name: 'Demo App',
  }));
  const updateDir = path.join(dir, 'dist/app/update');
  fs.mkdirSync(updateDir, { recursive: true });
  fs.writeFileSync(path.join(updateDir, 'sys_choice_demo.xml'), `<?xml version="1.0" encoding="UTF-8"?>
<record_update>
  <sys_choice action="INSERT_OR_UPDATE">
    <sys_id>${'1'.repeat(32)}</sys_id>
    <name>x_1_demo_item</name>
    <element>status</element>
    <label>Open</label>
    <value>open</value>
    <inactive_on_update>false</inactive_on_update>
  </sys_choice>
</record_update>`);
  fs.writeFileSync(path.join(updateDir, 'sys_hub_action_instance_v2_demo.xml'), `<?xml version="1.0" encoding="UTF-8"?>
<record_update>
  <sys_hub_action_instance_v2 action="INSERT_OR_UPDATE">
    <sys_id>${'2'.repeat(32)}</sys_id>
    <active>true</active>
    <order>1</order>
  </sys_hub_action_instance_v2>
</record_update>`);
  fs.writeFileSync(path.join(updateDir, 'sys_hub_step_instance_demo.xml'), `<?xml version="1.0" encoding="UTF-8"?>
<record_update>
  <sys_hub_step_instance action="INSERT_OR_UPDATE">
    <sys_id>${'3'.repeat(32)}</sys_id>
    <active>true</active>
    <label>Script step</label>
  </sys_hub_step_instance>
</record_update>`);
  fs.writeFileSync(path.join(updateDir, 'sys_transform_map_demo.xml'), `<?xml version="1.0" encoding="UTF-8"?>
<record_update>
  <sys_transform_map action="INSERT_OR_UPDATE">
    <sys_id>${'4'.repeat(32)}</sys_id>
    <name>Import Map</name>
    <coalesce>false</coalesce>
  </sys_transform_map>
</record_update>`);

  const plan = planFluentConversion({ dir });
  const byTable = new Map(plan.records.map(r => [r.table, r]));
  assert.equal(Object.hasOwn(byTable.get('sys_choice').fields, 'inactive_on_update'), false);
  assert.equal(Object.hasOwn(byTable.get('sys_hub_action_instance_v2').fields, 'active'), false);
  assert.equal(Object.hasOwn(byTable.get('sys_hub_step_instance').fields, 'active'), false);
  assert.equal(Object.hasOwn(byTable.get('sys_transform_map').fields, 'coalesce'), false);
  assert.deepEqual(plan.dropped_non_columns, [
    { table: 'sys_choice', field: 'inactive_on_update', count: 1 },
    { table: 'sys_hub_action_instance_v2', field: 'active', count: 1 },
    { table: 'sys_hub_step_instance', field: 'active', count: 1 },
    { table: 'sys_transform_map', field: 'coalesce', count: 1 },
  ]);
});

test('conversion preserves unload and unload.demo folders as install: new_only / demo and package build routes them (#1086)', (t) => {
  const dir = tempDir(t, 'sdk-folders');
  fs.writeFileSync(path.join(dir, 'now.config.json'), JSON.stringify({
    scope: 'x_1_demo',
    scopeId: 'a'.repeat(32),
    name: 'Demo App',
  }));
  for (const [folder, table, id, field, value] of [
    ['update', 'sys_script_include', '1'.repeat(32), 'name', 'AlwaysUtil'],
    ['unload', 'sys_alias', '2'.repeat(32), 'name', 'NewInstallAlias'],
    ['unload.demo', 'sys_properties', '3'.repeat(32), 'name', 'x_1_demo.demo_flag'],
  ]) {
    const outDir = path.join(dir, 'dist/app', folder);
    fs.mkdirSync(outDir, { recursive: true });
    fs.writeFileSync(path.join(outDir, `${table}_${id}.xml`), `<?xml version="1.0" encoding="UTF-8"?>
<record_update>
  <${table} action="INSERT_OR_UPDATE">
    <sys_id>${id}</sys_id>
    <${field}>${value}</${field}>
  </${table}>
</record_update>`);
  }

  const converted = planFluentConversion({ dir, backend: 'package' });
  const byId = new Map(converted.records.map(r => [r.sys_id, r]));
  assert.equal(byId.get('1'.repeat(32)).install, undefined);
  assert.equal(byId.get('2'.repeat(32)).install, 'new_only');
  assert.equal(byId.get('3'.repeat(32)).install, 'demo');

  const out = path.join(path.dirname(dir), 'jsn-folders-app');
  const filePlan = planProjectFiles({
    app: { ...converted.app, version: '1.0.0' },
    records: converted.records,
    tombstones: converted.tombstones,
  }, { backend: 'package' });
  applyProjectPlan(out, filePlan);
  const project = readAppProject(out);
  const projById = new Map(project.records.map(r => [r.sys_id, r]));
  assert.equal(projById.get('2'.repeat(32)).install, 'new_only');
  assert.equal(projById.get('3'.repeat(32)).install, 'demo');

  const pkg = buildAppPackage(project);
  const entryNames = pkg.entries.map(e => e.name);
  assert.ok(entryNames.some(n => n.startsWith('/update/') && n.includes('1'.repeat(32))), entryNames.join(', '));
  const unloadEntry = pkg.entries.find(e => e.name.startsWith('/unload/'));
  assert.ok(unloadEntry, entryNames.join(', '));
  assert.match(unloadEntry.bytes.toString('utf8'), /<directory>unload<\/directory>/);
  assert.ok(entryNames.some(n => n.startsWith('/unload.demo/') && n.includes('3'.repeat(32))), entryNames.join(', '));
});
