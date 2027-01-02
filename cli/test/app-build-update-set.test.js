// Tests for the update-set writer (cli/src/app-build-update-set.js).
//
// The importer's inspector is the contract: every envelope built here is fed
// back through inspectUpdateSetXML.
//
// Byte fidelity is asserted at the layer that exists in the real path: the
// envelope is parsed as XML, the payload string is taken from it, the payload
// is parsed as XML, and the recovered element text is compared to the original
// file bytes. Script bytes are never compared against a raw payload slice — a
// string comparison would pass on a layer the platform never sees.
//
// The CLI cases spawn bin/jsn.js with a network guard installed via
// NODE_OPTIONS so "local only" is proven, not asserted.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { inflateRawSync } from 'node:zlib';
import { SaxesParser } from 'saxes';
import { readAppProject } from '../src/app-project.js';
import {
  buildAppUpdateSet, buildUpdateSetDocument, serializeUpdateSetDocument,
  buildRecordPayload, escapeXmlText, updateSetTimestamp, derivedSysId, contentFingerprint,
} from '../src/app-build-update-set.js';
import { buildAppPackage, buildRecordXml } from '../src/app-build-package.js';
import { planFluentConversion } from '../src/app-convert.js';
import { applyProjectPlan, planProjectFiles, pullApplication, readProjectGrouping } from '../src/app-pull.js';
import { inspectUpdateSetXML } from '../src/update-set-xml.js';
import { cleanupFile } from '../src/app-cleanup.js';
import { appCmd } from '../src/commands/app.js';
import { deployAppPackage, fieldDifference, packagedDesignerRecords, verifyInstall } from '../src/app-deploy.js';
import { planAppPackage, planSummary } from '../src/app-plan.js';
import { quoteShellArg } from '../src/helpers.js';
import { createYamlWorkflowMock } from './helpers/yaml-workflow-mock.js';
import {
  writeAppProject, happyProjectSpec, cliEnv, TRICKY_SCRIPT, SIMPLE_RULE, SYS_ID_A, SYS_ID_B, APP_SYS_ID, DEFAULT_APP_JS,
  singleFileRecord, singleFileMetadata, sym, tombstoneMetadata,
} from './support/app-project-fixtures.js';
import { scenarioPackagedTableVerification } from './support/app-deploy-scenarios.js';

const CLI = path.resolve('bin/jsn.js');
const NOW = new Date('2026-11-26T12:34:56Z');

/**
 * A generic envelope reader: the same leaf-field shape inspectUpdateSetXML
 * allows, read back into the document model so the document can be
 * re-serialized. It deliberately does not validate — the inspector owns that.
 */
function readEnvelope(xml) {
  const parser = new SaxesParser();
  const stack = [];
  const sets = [];
  const updates = [];
  let current;
  let root;
  parser.on('opentag', (tag) => {
    stack.push(tag.name);
    if (stack.length === 1) root = { name: tag.name, attributes: { ...tag.attributes } };
    if (stack.length === 2) current = {};
    if (stack.length === 3) current[tag.name] = '';
  });
  const append = (value) => { if (stack.length === 3) current[stack[2]] += value; };
  parser.on('text', append);
  parser.on('cdata', append);
  parser.on('closetag', () => {
    if (stack.length === 2) (stack[1] === 'sys_remote_update_set' ? sets : updates).push(current);
    stack.pop();
  });
  parser.write(xml).close();
  return { unload_date: root.attributes.unload_date, set: sets[0], members: updates.map(fields => ({ fields })) };
}

/**
 * Field values as the *payload* parser sees them: character references decoded,
 * CDATA (if any) concatenated with text.
 *
 * This is the real path. The payload is XML the platform parses, so anything
 * asserted here is what a consumer actually receives.
 */
function payloadFields(payload) {
  const parser = new SaxesParser();
  const stack = [];
  const fields = {};
  parser.on('opentag', (tag) => {
    stack.push(tag.name);
    if (stack.length === 3) fields[tag.name] = '';
  });
  const append = (value) => { if (stack.length === 3) fields[stack[2]] += value; };
  parser.on('text', append);
  parser.on('cdata', append);
  parser.on('closetag', () => stack.pop());
  parser.write(payload).close();
  return fields;
}

/** Every record element of a payload, nested ones too: its table and each field's values, so a doubled field shows. */
function recordRows(payload) {
  const parser = new SaxesParser();
  const rows = [];
  let row = null, field = '';
  parser.on('opentag', (tag) => {
    if (tag.attributes.action && tag.attributes.version === undefined) { row = { table: tag.name }; rows.push(row); }
    else if (row) { field = tag.name; (row[field] ??= []).push(''); }
  });
  parser.on('text', (value) => { if (row && field) row[field][row[field].length - 1] += value; });
  parser.on('closetag', (tag) => { if (tag.name === field) field = ''; else if (row && tag.name === row.table) row = null; });
  parser.write(payload).close();
  return rows.map(({ sys_id: [sysId], ...rest }) => ({ ...rest, sys_id: sysId }));
}

/** Entries of an archive written by zip-writer, in archive order. */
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

function buildFixtureProject(t, overrides = {}) {
  const root = writeAppProject(t, happyProjectSpec(overrides));
  return readAppProject(root);
}

/**
 * Run one script body through the whole real path and hand back what a
 * consumer would receive:
 *
 *   record → payload string → envelope XML → parse envelope → payload string
 *   → parse payload → recovered `<script>` text
 *
 * Returns the recovered text, the raw file bytes, and both intermediate
 * strings so a test can assert what the transport looks like as well.
 */
function roundTripScript(t, text) {
  const record = {
    sys_id: SYS_ID_A,
    table: 'sys_script',
    fields: { name: 'Round Trip' },
    code: { script: 'code/rule.js' },
  };
  const root = writeAppProject(t, {
    code: { 'code/rule.js': text },
    records: { 'sys_script/rule': record },
  });
  const project = readAppProject(root);
  const { xml } = buildAppUpdateSet(project, { now: NOW });
  const payload = readEnvelope(xml).members[0].fields.payload;
  return {
    xml,
    payload,
    recovered: payloadFields(payload).script,
    fileBytes: fs.readFileSync(path.join(root, 'code', 'rule.js')),
  };
}

test('builds one envelope the importer accepts, with one member per record', (t) => {
  const project = buildFixtureProject(t);
  const { xml, inspection, document } = buildAppUpdateSet(project, { now: NOW });

  // The inspector is the contract; it reads names, ids, states and payloads.
  assert.equal(inspection.name, 'Demo App');
  assert.equal(inspection.state, 'loaded');
  assert.equal(inspection.count, 2);
  assert.deepEqual(inspection.summary, [
    { table: 'sys_script', action: 'INSERT_OR_UPDATE', count: 1 },
    { table: 'sys_script_include', action: 'INSERT_OR_UPDATE', count: 1 },
  ]);
  assert.deepEqual(inspection.members.map(member => member.name), [
    `sys_script_${SYS_ID_A}`,
    `sys_script_include_${SYS_ID_B}`,
  ]);

  // Set identity: derived from the app and its content, stable, and a loaded
  // retrieved set. The content part is why a changed build is a new set.
  // The owning app counts as content: a set built without it must not share an id.
  const owned = record => ({ ...record, fields: { ...record.fields, sys_package: APP_SYS_ID, sys_scope: APP_SYS_ID } });
  const fingerprint = contentFingerprint(project.records.map(owned));
  assert.deepEqual(document.set, {
    name: 'Demo App',
    application: APP_SYS_ID,
    application_name: 'Demo App',
    application_scope: 'x_1_demo',
    state: 'loaded',
    remote_sys_id: derivedSysId('jsn-app-set', 'x_1_demo', 'Demo App', 'source', fingerprint),
    release_date: '2026-11-26 12:34:56',
    sys_id: derivedSysId('jsn-app-set', 'x_1_demo', 'Demo App', 'retrieved', fingerprint),
  });
  assert.equal(document.unload_date, '2026-11-26 12:34:56');
  assert.match(xml, /^<\?xml version="1\.0" encoding="UTF-8"\?>\n<unload unload_date="2026-11-26 12:34:56">\n/);
  assert.equal((xml.match(/<sys_remote_update_set /g) || []).length, 1);
  assert.equal((xml.match(/<sys_update_xml action="INSERT_OR_UPDATE">/g) || []).length, 2);

  // Member metadata links every row back to the set.
  for (const member of inspection.members) {
    assert.notEqual(member.sys_id, document.set.sys_id);
    assert.equal(member.action, 'INSERT_OR_UPDATE');
  }
  for (const member of document.members) {
    assert.equal(member.fields.category, 'customer');
    assert.equal(member.fields.remote_update_set, document.set.sys_id);
    assert.equal(member.fields.application, APP_SYS_ID);
    assert.equal(member.fields.target_name, member.fields.name);
    assert.match(member.fields.sys_id, /^[a-f0-9]{32}$/);
  }
  assert.equal(new Set(document.members.map(member => member.fields.sys_id)).size, 2);

  // An import moves a member whose id it already holds out of the earlier set, so no build reuses one.
  const memberIds = label => buildUpdateSetDocument({ ...project, records: [{
    sys_id: SYS_ID_A, table: 'sys_dictionary', fields: { name: 'x_1_demo_loan', element: 'state' }, code: {},
    children: [{ sys_id: SYS_ID_B, table: 'sys_choice', fields: { name: 'x_1_demo_loan', element: 'state', value: '1', label } }],
  }] }, { now: NOW }).members.map(member => member.fields.sys_id);
  assert.equal(memberIds('Open').length, 2);
  // jsn 6.0.0 gave this record 8a91f5d69f7a979c. The payload is written differently now, so a rebuilt set is a new set to the target.
  assert.notEqual(contentFingerprint([{ sys_id: 'a'.repeat(32), table: 'sys_script', fields: { name: 'Rule' }, code: {} }]), '8a91f5d69f7a979c');
  assert.deepEqual(memberIds('Open').filter(sysId => memberIds('Opened').includes(sysId)), []);
});

test('the payload describes the record, its fields, and its script as escaped text', async (t) => {
  const project = buildFixtureProject(t);
  const payload = buildRecordPayload(project.records[0]);
  // `apply_defaults`: without it a commit leaves every column the record omits blank and its switches off.
  assert.match(payload, /^<record_update table="sys_script"><sys_script action="INSERT_OR_UPDATE" apply_defaults="true">/);
  assert.ok(payload.includes(`<sys_id>${SYS_ID_A}</sys_id>`));
  assert.ok(payload.includes('<name>Before Query</name>'));
  assert.ok(payload.includes('<active>true</active>'));
  assert.ok(payload.includes('<order>100</order>'));
  assert.ok(payload.includes('<condition>active=true</condition>'));
  // The script is escaped character data: CR is `&#13;`, `<` is `&lt;`, `&` is
  // `&amp;`, and `]]>` needs no special case because `>` is escaped too.
  assert.ok(payload.includes(`<script>${escapeXmlText(TRICKY_SCRIPT)}</script>`));
  assert.equal(payload.includes('CDATA'), false, 'no CDATA anywhere in the payload');
  assert.ok(payload.includes(']]&gt; framed'), ']]> travels as ordinary escaped data');
  assert.equal(payload.includes('\r'), false, 'no raw CR in the payload string');
  assert.ok(payload.endsWith('</sys_script></record_update>'));

  const { xml } = buildAppUpdateSet(project, { now: NOW });
  // The payload is escaped text in the envelope, never nested elements.
  assert.ok(xml.includes('&lt;record_update table="sys_script"&gt;'));
  assert.ok(!xml.includes('<record_update'));
  assert.equal(xml.includes('CDATA'), false, 'no CDATA in the envelope either');
  // Two levels of escaping: the payload's own `&#13;` is text in the envelope.
  assert.ok(xml.includes('&amp;#13;'), 'CR survives as a reference inside the escaped payload');

  // The platform resolves these by the name attribute; an id is left as it is.
  const table = value => ({ sys_id: SYS_ID_A, table: 'sys_db_object', fields: { name: 'x_1_demo_loan', super_class: value } });
  const writers = [buildRecordPayload, record => buildRecordXml(record, project.app)];
  for (const write of writers) {
    assert.ok(write(table('task')).includes('<super_class name="task">task</super_class>'));
    assert.ok(write(table(SYS_ID_B)).includes(`<super_class>${SYS_ID_B}</super_class>`));
    const other = { sys_db_object: { user_role: 'itil' }, sys_ui_action_view: { sys_ui_view: 'ess' } };
    assert.deepEqual(Object.entries(other).map(([name, fields]) => write({ sys_id: SYS_ID_A, table: name, fields }).match(/<(\w+) name="(\w+)">\2<\/\1>/)?.[0]),
      ['<user_role name="itil">itil</user_role>', '<sys_ui_view name="ess">ess</sys_ui_view>']);
    // Escaping keeps the attribute and text exact; a role's literal "NULL" is not a view sentinel.
    const contains = write({
      sys_id: SYS_ID_A, table: 'sys_user_role_contains',
      fields: { role: 'NULL', contains: 'A & B "quote" <tag>' },
    });
    assert.ok(contains.includes('<role name="NULL">NULL</role>'));
    assert.ok(contains.includes('<contains name="A &amp; B &quot;quote&quot; &lt;tag>">A &amp; B "quote" &lt;tag&gt;</contains>'));
  }
  const index = { sys_id: SYS_ID_B, table: 'sys_index', fields: { logical_table_name: 'x_1_demo_loan', table: 'x_1_demo_loan', col_name_string: 'due,state', index_col_name: 'due,state' } };
  // A package ships the table and its index as their own files: inside a snapshot the installer drops a parent given by name.
  const shipped = buildAppPackage({ app: { ...project.app, version: '1.0.0' }, records: [table('task'), index], tombstones: [] }, { now: NOW }).entries.filter(entry => entry.name.startsWith('/update/'));
  assert.deepEqual(shipped.map(entry => entry.name), [`/update/sys_db_object_${SYS_ID_A}.xml`, `/update/sys_index_${SYS_ID_B}.xml`]);
  const tableFile = shipped[0].bytes.toString('utf8');
  assert.ok(tableFile.includes(`<sys_id>${SYS_ID_A}</sys_id>`) && tableFile.includes('<super_class name="task">'), tableFile);
  // The instance answers with its own sys_id for that parent, so the readback compares the name.
  const readback = (parent, hidden = [], run = verifyInstall) => {
    const list = async (name, query) => (name === 'sys_app' ? [{ sys_id: APP_SYS_ID, name: 'Demo App', scope: 'x_1_demo', version: '1.0.0', active: 'true', js_level: 'es_latest', licensable: 'true', private: 'false', source: 'x_1_demo', trackable: 'true' }] : [Object.fromEntries(query.get('sysparm_fields').split(',').filter(field => !hidden.includes(field))
      .map(field => [field, { sys_id: SYS_ID_A, sys_scope: APP_SYS_ID, name: 'x_1_demo_loan', super_class: SYS_ID_B, 'super_class.name': parent }[field] ?? '']))]);
    return run({
      project: { app: { ...project.app, version: '1.0.0' }, records: [table('task')], tombstones: [] }, sdk: { list, listStrict: list },
      schema: { tables: { sys_db_object: { name: { type: 'string' }, super_class: { type: 'reference' } } } },
    });
  };
  assert.equal((await readback('task')).verified, 1);
  assert.match((await readback('cmdb_ci')).mismatches.at(-1), /super_class/);
  // A parent the instance does not show leaves the table unverified, with the reason.
  const unread = await readback('task', ['super_class.name']);
  assert.equal(unread.verified, 0);
  assert.deepEqual(unread.skipped, [`sys_db_object/${SYS_ID_A} super_class: the instance did not show super_class.name`]);
  // The preview compares the same name, so a deployed parent is no change.
  const planned = async (...args) => { const plan = await readback(...args, planAppPackage); return [plan.changes.flatMap(row => row.fields.map(field => field.field)), plan.unverified_fields]; };
  assert.deepEqual(await planned('task', []), [[], []]);
  assert.deepEqual(await planned('cmdb_ci', []), [['super_class'], []]);
  assert.deepEqual(await planned('task', ['super_class.name']), [[], unread.skipped]);
  assert.match(planSummary(await readback('task', ['super_class.name'], planAppPackage), 'fixture'),
    /could not be compared/);
  // A resumed deploy names what it could not compare too.
  const resumedDeploy = await readback('task', ['super_class.name'], input => deployAppPackage({
    ...input, resume: SYS_ID_B, sdk: { ...input.sdk, baseURL: '', request: async () => ({ result: { status: '2', status_label: 'Successful', percent_complete: 100 } }) },
  }));
  assert.deepEqual([resumedDeploy.records.verified, resumedDeploy.unverified_fields], [0, unread.skipped]);
  // The instance fills in an index's column ids from its column names, and shows the names to no one.
  const readIndex = (named, rows = 1) => verifyInstall({
    project: { app: project.app, records: [index], tombstones: [] },
    sdk: { list: async name => (name === 'sys_app' ? [] : [{ sys_id: SYS_ID_B, sys_scope: APP_SYS_ID, logical_table_name: 'x_1_demo_loan', table: SYS_ID_A, 'table.name': named, index_col_name: SYS_ID_A }].slice(0, rows)) },
  });
  const landed = await readIndex('x_1_demo_loan');
  assert.deepEqual([landed.verified, landed.skipped], [1, [`sys_index/${SYS_ID_B} col_name_string: not a column on this table`]]);
  assert.match((await readIndex('x_1_other')).mismatches.at(-1), /table/);
  // An index the table has already leaves no record, which is still a failed readback, with what to look for.
  const absent = await readIndex('x_1_demo_loan', 0);
  assert.deepEqual([absent.verified, absent.mismatches.length], [0, 2]);
  assert.match(absent.mismatches.at(-1), /returned 0\. The platform writes no record for an index x_1_demo_loan already has on due,state/);
  // jsn 6.0.0 wrote this record without the name, so its set must not be taken for this one.
  assert.notEqual(contentFingerprint([table('task')]), '5073d120919a3b30');

  // A list is loaded by the table named on its wrapper, and dropped without a domain.
  // A named view's wrapper carries the view's coalesced name; the inner <view> still carries its sys_id.
  const NAMED_VIEW = '9'.repeat(32), NAMED_VIEW_NAME = 'x_1_demo_loan_detailed';
  const viewNames = new Map([[NAMED_VIEW, NAMED_VIEW_NAME]]);
  const inline = document => document.replace(/^<\?xml[^>]*>/, '').replace(/>\s+</g, '><').trim();
  for (const [view, expected] of [
    ['Default view', ''], ['default_view', ''], ['NULL', ''],
    [NAMED_VIEW, NAMED_VIEW_NAME], ['named_string_view', 'named_string_view'],
  ]) {
    const list = { sys_id: SYS_ID_A, table: 'sys_ui_list', fields: { name: 'x_1_demo_loan', view } };
    const wrapper = `<sys_ui_list table="x_1_demo_loan" parent="" relationship="" sys_domain="global" view="${expected}">`;
    for (const document of [buildRecordPayload(list, [], viewNames), inline(buildRecordXml(list, project.app, { viewNames }))]) {
      assert.ok(document.startsWith(`<record_update>${wrapper}<sys_ui_list action="INSERT_OR_UPDATE" apply_defaults="true">`), document);
      assert.ok(document.includes(view === 'named_string_view' ? `<view name="${view}">${view}</view>` : `<view>${view}</view>`), document);
      assert.ok(document.endsWith('<sys_domain>global</sys_domain></sys_ui_list></sys_ui_list></record_update>'), document);
    }
  }
  assert.throws(() => buildRecordPayload({ sys_id: SYS_ID_A, table: 'sys_ui_list', fields: { name: 'x_1_demo_loan', view: '8'.repeat(32) } }, []), /sys_ui_view|view name/i);

  // So a column left blank on purpose stays in the record: this one's default is `create`.
  const sdk = fs.mkdtempSync(path.join(os.tmpdir(), 'jsn-sdk-blank-'));
  t.after(() => fs.rmSync(sdk, { recursive: true, force: true }));
  fs.mkdirSync(path.join(sdk, 'dist', 'app', 'update'), { recursive: true });
  fs.writeFileSync(path.join(sdk, 'now.config.json'), JSON.stringify({ scope: 'x_1_demo', scopeId: APP_SYS_ID, name: 'Demo App' }));
  fs.writeFileSync(path.join(sdk, 'dist', 'app', 'update', 'entry.xml'), '<record_update table="sys_transform_entry"><sys_transform_entry action="INSERT_OR_UPDATE">'
    + `<sys_id>${SYS_ID_A}</sys_id><choice_action/><source_field>u_name</source_field></sys_transform_entry></record_update>`);
  // The SDK also writes blanks that are no column at all, which a package deploy would refuse.
  for (const [table, element] of [['sc_cat_item', 'view'], ['sys_hub_trigger_instance_v2', 'category']]) {
    fs.writeFileSync(path.join(sdk, 'dist', 'app', 'update', `${table}.xml`), `<record_update table="${table}"><${table} action="INSERT_OR_UPDATE">`
      + `<sys_id>${derivedSysId(table)}</sys_id><comments/><${element}/><name>Laptop</name></${table}></record_update>`);
  }
  assert.deepEqual(planFluentConversion({ dir: sdk }).records.map(record => record.fields),
    [{ choice_action: '', source_field: 'u_name' }, { comments: '', name: 'Laptop' }, { comments: '', name: 'Laptop' }]);
  // A default view's made-up id becomes the literal default view; escaped names and a role's "NULL" stay exact.
  const namedSdk = writeSdkBuild(t, {
    sys_ui_list: [`<sys_ui_list action="INSERT_OR_UPDATE"><sys_id>${SYS_ID_A}</sys_id><name>x_1_demo_loan</name>`
      + `<view name="Default view">${SYS_ID_B}</view></sys_ui_list>`],
    sys_user_role_contains: [`<sys_user_role_contains action="INSERT_OR_UPDATE"><sys_id>${SYS_ID_A}</sys_id>`
      + `<role name="NULL">${SYS_ID_B}</role><contains name="A &amp; B &quot;quote&quot; &lt;tag&gt;">${'7'.repeat(32)}</contains>`
      + '</sys_user_role_contains>'],
  });
  const named = planFluentConversion({ dir: namedSdk.sdk }).records;
  assert.equal(named.find(record => record.table === 'sys_ui_list').fields.view, 'Default view');
  assert.deepEqual(named.find(record => record.table === 'sys_user_role_contains').fields,
    { role: 'NULL', contains: 'A & B "quote" <tag>' });
  // A pull keeps one too, whether the default is the table's own, a parent table's, a layout row's or an override's. Any other blank is left out.
  const [ENTRY, JOB, SECTION, ELEMENT, ASSET] = ['1', '2', '3', '4', '5'].map(digit => digit.repeat(32));
  const rows = {
    sys_app: [{ sys_id: APP_SYS_ID, name: 'Demo App', scope: 'x_1_demo', version: '1.0.0' }],
    sys_metadata: [['sys_transform_entry', ENTRY], ['sysauto_script', JOB], ['sys_ui_section', SECTION], ['x_1_demo_asset', ASSET]]
      .map(([table, sysId]) => ({ sys_id: sysId, sys_scope: APP_SYS_ID, sys_class_name: table, sys_update_name: `${table}_${sysId}` })),
    sys_transform_entry: [{ sys_id: ENTRY, choice_action: '', source_script: '', target_field: 'name' }],
    sysauto_script: [{ sys_id: JOB, name: 'Nightly', run_as: '', run_dayofmonth: '' }],
    sys_ui_section: [{ sys_id: SECTION, name: 'x_1_demo_loan' }],
    sys_ui_element: [{ sys_id: ELEMENT, sys_ui_section: SECTION, element: 'due', type: '', position: '0' }],
    x_1_demo_asset: [{ sys_id: ASSET, storage_location: '' }],
    sys_db_object: [{ name: 'sysauto_script', 'super_class.name': 'sysauto' }],
    sys_dictionary: [['sys_transform_entry', 'choice_action', 'create'], ['sysauto', 'run_as', 'javascript:gs.getUserID()'], ['sys_ui_element', 'type', 'element']]
      .map(([name, element, value]) => ({ name, element, internal_type: 'string', default_value: value })),
    sys_dictionary_override: [{ name: 'x_1_demo_asset', element: 'storage_location', base_table: 'x_1_demo_parent', default_value: 'Serial Cabinet', default_value_override: 'true' }],
  };
  const matches = query => row => query.split('^').every((term) => {
    const [, field, operator, wanted] = term.match(/^(\w+?)(=|IN)(.*)$/) ?? [];
    return !field || (operator === 'IN' ? wanted.split(',').includes(row[field]) : row[field] === wanted);
  });
  const { records } = await pullApplication({
    aggregateCount: async (table, query) => (rows[table] ?? []).filter(matches(query)).length,
    listStrict: async (table, params) => (rows[table] ?? []).filter(matches(params.get('sysparm_query'))),
  }, 'x_1_demo');
  const pulled = sysId => records.find(record => record.sys_id === sysId).fields;
  assert.deepEqual(pulled(ENTRY), { choice_action: '', target_field: 'name' });
  assert.deepEqual(pulled(JOB), { name: 'Nightly', run_as: '' });
  assert.equal(pulled(ELEMENT).type, '');
  assert.deepEqual(pulled(ASSET), { storage_location: '' });

  // The platform reads a switch left blank as false, which is no change; only a schema-established boolean column gets that reading.
  assert.deepEqual(fieldDifference({ name: 'u_note', value: '' }, 'false'), { code: false, package_value: '', instance_value: 'false' });
  assert.deepEqual(fieldDifference({ name: 'active', value: '' }, 'false'), { code: false, package_value: '', instance_value: 'false' });
  assert.equal(fieldDifference({ name: 'active', value: '', type: 'boolean' }, 'false'), null);
  assert.deepEqual(fieldDifference({ name: 'active', value: '', type: 'boolean' }, 'true'), { code: false, package_value: '', instance_value: 'true' });

  // The deploy command's read-only plan and post-install readback both receive the schema type: the string column differs, the boolean does not.
  const ITEM_STRING = '6'.repeat(32), ITEM_BOOL = '7'.repeat(32);
  const schemaPath = path.join(sdk, 'deploy-schema.json');
  fs.writeFileSync(schemaPath, JSON.stringify({
    version: 1, source: 'sys_dictionary',
    tables: { x_1_demo_item: { name: { type: 'string' }, u_note: { type: 'string' }, active: { type: 'boolean' } } },
    hierarchy: { x_1_demo_item: ['x_1_demo_item'] },
  }));
  const packageAppYaml = `export default ${JSON.stringify({
    version: 1,
    app: { name: 'Demo App', scope: 'x_1_demo', sys_id: APP_SYS_ID, version: '1.0.0' },
    backend: 'package',
  }, null, 2)};\n`;
  const packageProject = writeAppProject(t, {
    appYaml: packageAppYaml,
    records: {
      'x_1_demo_item/string': { sys_id: ITEM_STRING, table: 'x_1_demo_item', fields: { name: 'String', u_note: '' } },
      'x_1_demo_item/boolean': { sys_id: ITEM_BOOL, table: 'x_1_demo_item', fields: { name: 'Bool', active: '' } },
    },
  });
  const itemRows = () => [
    { sys_id: ITEM_STRING, sys_scope: APP_SYS_ID, name: 'String', u_note: 'false' },
    { sys_id: ITEM_BOOL, sys_scope: APP_SYS_ID, name: 'Bool', active: 'false' },
  ];
  const mock = await createYamlWorkflowMock(t, {
    tables: {
      sys_app: [{
        sys_id: APP_SYS_ID, active: 'true', js_level: 'es_latest', licensable: 'true', vendor_prefix: '1',
        name: 'Demo App', private: 'false', scope: 'x_1_demo', source: 'x_1_demo', trackable: 'true', version: '1.0.0',
      }],
      x_1_demo_item: itemRows(),
    },
  });
  const planRun = await mock.run(['app', 'deploy', '--dir', packageProject, '--plan', '--schema', schemaPath]);
  assert.equal(planRun.exit, 0, planRun.stdout);
  const stringChange = planRun.data.changes.find(change => change.table === 'x_1_demo_item' && change.sys_id === ITEM_STRING);
  assert.ok(stringChange, planRun.stdout);
  assert.deepEqual(stringChange.fields.filter(field => field.field === 'u_note'), [
    { field: 'u_note', code: false, package_value: '', instance_value: 'false' },
  ]);
  assert.equal(planRun.data.changes.find(change => change.table === 'x_1_demo_item' && change.sys_id === ITEM_BOOL), undefined);

  // The same comparison runs in the deploy readback: a resumed install reports the string mismatch and not the boolean.
  const trackerId = '8'.repeat(32);
  const NEW_TABLE = 'x_1_demo_new', NEW_TABLE_SYS = 'a'.repeat(32), NEW_COLUMN_SYS = 'b'.repeat(32), NEW_RECORD = 'c'.repeat(32);
  let readRows = itemRows();
  let newTableRows = [{ sys_id: NEW_RECORD, sys_scope: APP_SYS_ID, active: 'false' }];
  const fixtureSdk = {
    baseURL: 'https://fixture.invalid',
    async _warmSession() { return 'session=test'; },
    async list(table, params) {
      const query = String(params.get('sysparm_query') || '');
      if (table === 'sys_app' && query === 'scope=x_1_demo') {
        return [{ ...mock.table('sys_app')[0] }];
      }
      if (table === 'x_1_demo_item') {
        const id = query.match(/^sys_id=([0-9a-f]{32})$/)?.[1];
        if (id) return readRows.filter(row => row.sys_id === id);
      }
      if (table === NEW_TABLE) {
        const id = query.match(/^sys_id=([0-9a-f]{32})$/)?.[1];
        if (id) return newTableRows.filter(row => row.sys_id === id);
      }
      if (table === 'sys_db_object' && (query === `sys_id=${NEW_TABLE_SYS}` || query === `name=${NEW_TABLE}`)) {
        return [{ sys_id: NEW_TABLE_SYS, sys_scope: APP_SYS_ID, name: NEW_TABLE }];
      }
      if (table === 'sys_dictionary' && query === `sys_id=${NEW_COLUMN_SYS}`) {
        return [{
          sys_id: NEW_COLUMN_SYS, sys_scope: APP_SYS_ID, name: NEW_TABLE, element: 'active', internal_type: 'boolean',
        }];
      }
      return [];
    },
    async listStrict(table, params) {
      const query = String(params.get('sysparm_query') || '');
      if (table === 'sys_db_object' && query === 'name=x_1_demo_item') return [{ name: 'x_1_demo_item', super_class: '' }];
      if (table === 'sys_dictionary' && query.includes('nameINx_1_demo_item')) {
        return [
          { name: 'x_1_demo_item', element: 'name', internal_type: 'string' },
          { name: 'x_1_demo_item', element: 'u_note', internal_type: 'string' },
          { name: 'x_1_demo_item', element: 'active', internal_type: 'boolean' },
        ];
      }
      return [];
    },
    async rawRequest(endpoint, options = {}) {
      if (endpoint.includes('/api/now/appcreator/app/vendorprefix')) return JSON.stringify({ result: '' });
      if (endpoint.includes('/upload.do') && options.method === 'GET') {
        return '<form action="/sys_upload.do"><input name="sysparm_ck" value="csrf"><input name="attachFile" type="file"></form>';
      }
      if (endpoint.includes('/sn_appclient_upload_processor.do')) return JSON.stringify({ result: { executionTracker: trackerId } });
      throw new Error(`unexpected request ${endpoint}`);
    },
    async request() {
      return { result: { status: '2', status_label: 'Successful', percent_complete: 100 } };
    },
  };
  const deployApp = {
    sdk: fixtureSdk,
    _deployOptions: { tracker: { pollMs: 0, wait: async () => {} } },
  };
  const deployArgs = { dir: packageProject, resume: trackerId, yes: true, schema: schemaPath };
  await assert.rejects(appSubcommand('deploy').run(deployArgs, deployApp), (error) => {
    assert.equal(error.report?.mismatches?.some(line => line.includes(`${ITEM_STRING}`) && line.includes('u_note')), true, error.message);
    assert.equal(error.report?.mismatches?.some(line => line.includes(`${ITEM_BOOL}`)), false, error.message);
    return true;
  });
  readRows = [
    { sys_id: ITEM_STRING, sys_scope: APP_SYS_ID, name: 'String', u_note: '' },
    { sys_id: ITEM_BOOL, sys_scope: APP_SYS_ID, name: 'Bool', active: 'false' },
  ];
  const deployed = await appSubcommand('deploy').run(deployArgs, deployApp);
  assert.deepEqual([deployed.data.records.verified, deployed.data.records.total], [2, 2]);

  // A resumed install without --schema reads the dictionary, so a blank switch is still read as false.
  const resumed = await appSubcommand('deploy').run({ dir: packageProject, resume: trackerId, yes: true }, deployApp);
  assert.deepEqual([resumed.data.records.verified, resumed.data.records.total], [2, 2]);

  // A table the package creates has no instance dictionary row yet: the merged package schema supplies its boolean type for normal deploy readback.
  const createdSchemaPath = path.join(sdk, 'created-table-schema.json');
  fs.writeFileSync(createdSchemaPath, JSON.stringify({
    version: 1, source: 'sys_dictionary',
    tables: {
      sys_db_object: { name: { type: 'table_name' } },
      sys_dictionary: { name: { type: 'table_name' }, element: { type: 'string' }, internal_type: { type: 'string' } },
    },
    hierarchy: { sys_db_object: ['sys_db_object'], sys_dictionary: ['sys_dictionary'] },
  }));
  const createdProject = writeAppProject(t, {
    appYaml: packageAppYaml,
    records: {
      'sys_db_object/new': { sys_id: NEW_TABLE_SYS, table: 'sys_db_object', fields: { name: NEW_TABLE } },
      'sys_dictionary/active': {
        sys_id: NEW_COLUMN_SYS, table: 'sys_dictionary', fields: { name: NEW_TABLE, element: 'active', internal_type: 'boolean' },
      },
      [`${NEW_TABLE}/record`]: { sys_id: NEW_RECORD, table: NEW_TABLE, fields: { active: '' } },
    },
  });
  const createdDeployed = await appSubcommand('deploy').run({
    dir: createdProject, yes: true, schema: createdSchemaPath,
  }, deployApp);
  assert.deepEqual([createdDeployed.data.records.verified, createdDeployed.data.records.total], [3, 3]);
});

test('a re-serialized envelope is byte-identical and still inspects, and script text round-trips through the parsed payload', (t) => {
  const project = buildFixtureProject(t);
  const { xml } = buildAppUpdateSet(project, { now: NOW });

  const parsed = readEnvelope(xml);
  const again = serializeUpdateSetDocument(parsed);
  assert.equal(again, xml);
  assert.deepEqual(inspectUpdateSetXML(again), inspectUpdateSetXML(xml));

  // And the re-serialized payload still carries the script bytes exactly,
  // measured after the payload is parsed (the layer the platform sees).
  const payload = parsed.members[0].fields.payload;
  assert.equal(payloadFields(payload).script, TRICKY_SCRIPT);

  // Script text round-trips through the parsed payload, not the payload string.
  // Each case is a real file on disk; the assertion is on the text recovered
  // after parsing the envelope and then parsing the payload.
  const cases = {
    'CRLF with BOM, <, &, ]]>, unicode, trailing newline': TRICKY_SCRIPT,
    'lone CR (not followed by LF)': 'one\rtwo\rthree',
    'mixed CRLF, LF and lone CR': 'a\r\nb\nc\rd',
    'no trailing newline': 'gs.info(1);',
    'trailing newline present': 'gs.info(1);\n',
    'empty file': '',
  };

  for (const [label, text] of Object.entries(cases)) {
    const { payload, recovered, fileBytes, xml } = roundTripScript(t, text);
    assert.equal(payload.includes('CDATA'), false, `${label}: payload holds no CDATA`);
    assert.equal(xml.includes('\r'), false, `${label}: the envelope text holds no raw CR`);
    assert.equal(recovered, text, `${label}: recovered text equals the file text`);
    assert.ok(Buffer.from(recovered, 'utf8').equals(fileBytes),
      `${label}: recovered text re-encodes to the original file bytes`);
  }

  // A trailing newline is a difference, not decoration: adding one changes the
  // recovered text.
  const withNewline = roundTripScript(t, 'gs.info(1);\n').recovered;
  const withoutNewline = roundTripScript(t, 'gs.info(1);').recovered;
  assert.notEqual(withNewline, withoutNewline);
  assert.equal(withNewline.length - withoutNewline.length, 1);
});

test('field values are escaped and typed values stay literal', (t) => {
  const project = buildFixtureProject(t, {
    records: {
      'sys_script/before-query': {
        sys_id: SYS_ID_A,
        table: 'sys_script',
        fields: {
          name: 'A & B < C "quoted"',
          active: false,
          order: 0,
          condition: 'line one\r\nline two',
        },
        code: { script: 'code/before-query.js' },
      },
    },
  });
  const payload = buildRecordPayload(project.records[0]);
  assert.ok(payload.includes('<name>A &amp; B &lt; C "quoted"</name>'));
  assert.ok(payload.includes('<active>false</active>'));
  assert.ok(payload.includes('<order>0</order>'));
  assert.ok(payload.includes('<condition>line one&#13;\nline two</condition>'));

  const { xml } = buildAppUpdateSet(project, { now: NOW });
  const recovered = readEnvelope(xml).members[0].fields.payload;
  assert.equal(payloadFields(recovered).condition, 'line one\r\nline two',
    'the payload parser decodes the character reference, not lose it');
});

test('a project with app.sys_id references that scope, keeps ids deterministic, and publishes its actions in that scope', async (t) => {
  const sysId = 'c'.repeat(32);
  const spec = happyProjectSpec();
  spec.appYaml = spec.appYaml.replace(`"sys_id": "${APP_SYS_ID}"`, `"sys_id": "${sysId}"`);
  const project = buildFixtureProject(t, spec);

  const first = buildAppUpdateSet(project, { now: NOW });
  const second = buildAppUpdateSet(project, { now: NOW });
  assert.equal(first.xml, second.xml, 'the same project and timestamp serialize identically');
  assert.equal(first.document.set.application, sysId);
  assert.ok(first.document.members.every(member => member.fields.application === sysId));

  const later = buildAppUpdateSet(project, { now: new Date('2026-12-01T00:00:00Z') });
  assert.notEqual(later.xml, first.xml);
  assert.equal(later.document.set.application, sysId);
  assert.match(first.xml, new RegExp(`<application>${sysId}</application>`));

  // The platform saves a scoped action only for a call that names its app; without the scope it answers as below.
  const { activatePackagedDesignerRecords } = await import('../src/app-deploy.js');
  const action = { sys_id: SYS_ID_A, table: 'sys_hub_action_type_definition', fields: { name: 'Settle' } };
  let snapshot = '';
  const calls = [];
  const sdk = {
    baseURL: 'https://fixture.invalid',
    fetchResponse: async (url, { method, body }) => {
      const scope = new URL(url).searchParams.get('sysparm_transaction_scope');
      calls.push({ method, path: new URL(url).pathname, scope, actions: JSON.parse(body).actions.map(item => item.sys_id) });
      if (scope === sysId) snapshot = SYS_ID_B;
      const item = scope === sysId ? { sys_id: SYS_ID_A, status: 'success' }
        : { sys_id: SYS_ID_A, status: 'error', message: 'Cannot save Action Type with insufficient access level' };
      return new Response(JSON.stringify({ result: { summary: { total: 1 }, results: [item] } }), { status: snapshot ? 200 : 422 });
    },
    list: async () => [{ sys_id: SYS_ID_A, name: 'Settle', state: '', master_snapshot: snapshot }],
  };
  const { outcomes } = await activatePackagedDesignerRecords(sdk, { ...project, records: [action] });
  assert.deepEqual(outcomes.map(({ outcome, reason }) => ({ outcome, reason })), [{ outcome: 'published', reason: '' }]);
  assert.deepEqual(calls, [{ method: 'POST', path: '/api/now/wfa_fluent/activate_flows', scope: sysId, actions: [SYS_ID_A] }]);
});

test('timestamps, ids and package file names are stable and ServiceNow-shaped, and Global is only reachable as an explicit scope (#399)', (t) => {
  assert.equal(updateSetTimestamp(new Date('2026-01-02T03:04:05Z')), '2026-01-02 03:04:05');
  assert.match(derivedSysId('a', 'b'), /^[a-f0-9]{32}$/);
  assert.equal(derivedSysId('a', 'b'), derivedSysId('a', 'b'));
  assert.notEqual(derivedSysId('a', 'b'), derivedSysId('a', 'c'));
  assert.equal(buildUpdateSetDocument({ app: { name: 'X', scope: 'global' }, records: [] }, { now: NOW }).members.length, 0);

  // Global is only reachable as an explicit scope, never as a fallback (#399).
  // An explicit `scope: global` needs no sys_id and serializes as Global.
  const globalDocument = buildUpdateSetDocument(
    { app: { name: 'Global App', scope: 'global' }, records: [] }, { now: NOW });
  assert.equal(globalDocument.set.application, 'global');

  // A scoped app without a sys_id has no application to reference. The writer
  // refuses instead of silently claiming Global.
  assert.throws(
    () => buildUpdateSetDocument({ app: { name: 'Scoped App', scope: 'x_1_demo' }, records: [] }, { now: NOW }),
    (error) => {
      assert.equal(error.code, 'writer_error');
      assert.match(error.message, /app\.scope "x_1_demo" has no app\.sys_id/);
      return true;
    },
  );

  // The installer loads files by name and creates a table at the table's own dictionary row; a unique column that
  // loads later gets no unique index. The platform's name for that row sorts after every record id.
  const TABLE = 'x_1_demo_loan';
  const row = (digit, element) => ({ sys_id: digit.repeat(32), table: 'sys_dictionary', fields: { name: TABLE, ...element } });
  const entries = buildAppPackage(readAppProject(writeAppProject(t, {
    appYaml: versionedAppJs('1.0.0'),
    records: {
      'sys_db_object/loan': { sys_id: 'a'.repeat(32), table: 'sys_db_object', fields: { name: TABLE, label: 'Loan' } },
      'sys_dictionary/table': row('0', { element: '', internal_type: 'collection' }),
      'sys_dictionary/key': row('f', { element: 'key', internal_type: 'string', unique: 'true' }),
    },
  })), { now: NOW }).entries.filter(entry => entry.name.includes('sys_dictionary'));
  assert.deepEqual(entries.map(entry => entry.name).sort(), [`/update/sys_dictionary_${'f'.repeat(32)}.xml`, `/update/sys_dictionary_${TABLE}_null.xml`]);
  for (const entry of entries) {
    assert.ok(entry.bytes.includes(`<sys_update_name>${path.basename(entry.name, '.xml')}</sys_update_name>`), entry.name);
  }
});

test('a package installs a table after its unique column and refuses an unsafe or colliding dictionary file name', async (t) => {
  const TABLE = 'x_1_demo_loan';
  const records = {
    'sys_db_object/loan': {
      sys_id: 'a'.repeat(32), table: 'sys_db_object',
      fields: { name: TABLE, label: 'Loan', super_class: 'task' },
    },
    'sys_dictionary/table': { sys_id: '0'.repeat(32), table: 'sys_dictionary', fields: { name: TABLE, element: '', internal_type: 'collection' } },
    'sys_dictionary/key': { sys_id: 'f'.repeat(32), table: 'sys_dictionary', fields: { name: TABLE, element: 'key', internal_type: 'string', unique: 'true' } },
  };
  const root = writeAppProject(t, { appYaml: versionedAppJs('1.0.0'), records });
  const out = path.join(root, 'loan.zip');
  const built = await appSubcommand('build').run({ dir: root, out, backend: 'package' });
  assert.equal(built.data.backend, 'package');
  const entries = readZip(fs.readFileSync(out));
  const dictionary = entries.filter(entry => entry.name.startsWith('/update/sys_dictionary_'));
  const tablePath = `/update/sys_dictionary_${TABLE}_null.xml`;
  const columnPath = `/update/sys_dictionary_${'f'.repeat(32)}.xml`;
  assert.deepEqual(dictionary.map(entry => entry.name).sort(), [columnPath, tablePath]);
  assert.ok(columnPath < tablePath, 'the unique column loads before the table row that creates the table');
  const inventory = entries.find(entry => entry.name === '/package_inventory.csv').bytes.toString('utf8');
  assert.ok(inventory.includes(`update/sys_dictionary_${TABLE}_null.xml;`), inventory);
  assert.ok(inventory.includes(`update/sys_dictionary_${'f'.repeat(32)}.xml;`), inventory);
  // The table ships as its own update file, keeping its parent reference and identity direct.
  const objectPath = `/update/sys_db_object_${'a'.repeat(32)}.xml`;
  const objectEntry = entries.find(entry => entry.name === objectPath);
  assert.ok(objectEntry, `missing ${objectPath}`);
  assert.equal(entries.some(entry => entry.name.startsWith('/update/sys_metadata_link_')), false, 'the table is not wrapped');
  assert.ok(inventory.includes(`update/sys_db_object_${'a'.repeat(32)}.xml;`), inventory);
  assert.ok(entries.findIndex(entry => entry.name === objectPath) < entries.findIndex(entry => entry.name === columnPath),
    'the table record precedes its column records');
  const objectXml = objectEntry.bytes.toString('utf8');
  assert.ok(objectXml.includes(`<sys_id>${'a'.repeat(32)}</sys_id>`), objectXml);
  assert.ok(objectXml.includes(`<sys_scope display_value="x_1_demo">${APP_SYS_ID}</sys_scope>`), objectXml);
  assert.ok(objectXml.includes(`<sys_update_name>sys_db_object_${'a'.repeat(32)}</sys_update_name>`), objectXml);
  assert.ok(objectXml.includes('<super_class name="task">task</super_class>'), objectXml);
  const tableEntry = dictionary.find(entry => entry.name === tablePath);
  const columnEntry = dictionary.find(entry => entry.name === columnPath);
  const [tableRow] = recordRows(tableEntry.bytes.toString('utf8'));
  const [columnRow] = recordRows(columnEntry.bytes.toString('utf8'));
  assert.deepEqual(
    [tableRow.sys_id, tableRow.name, tableRow.internal_type, tableRow.sys_update_name],
    ['0'.repeat(32), [TABLE], ['collection'], [`sys_dictionary_${TABLE}_null`]],
  );
  assert.deepEqual(
    [columnRow.sys_id, columnRow.element, columnRow.unique, columnRow.sys_update_name],
    ['f'.repeat(32), ['key'], ['true'], [`sys_dictionary_${'f'.repeat(32)}`]],
  );

  const unsafe = writeAppProject(t, {
    appYaml: versionedAppJs('1.0.0'),
    records: {
      ...records,
      'sys_dictionary/table': {
        sys_id: '0'.repeat(32), table: 'sys_dictionary',
        fields: { name: '../escape', element: '', internal_type: 'collection' },
      },
    },
  });
  const unsafeOut = path.join(unsafe, 'unsafe.zip');
  await assert.rejects(appSubcommand('build').run({ dir: unsafe, out: unsafeOut, backend: 'package' }), (error) => {
    assert.equal(error.code, 'invalid_project');
    assert.ok(error.errors.some(line => line.includes('records/sys_dictionary/table.json')
      && line.includes('not a valid table name')), JSON.stringify(error.errors));
    return true;
  });
  assert.equal(fs.existsSync(unsafeOut), false, 'the refused build writes no artifact');

  const duplicate = writeAppProject(t, {
    appYaml: versionedAppJs('1.0.0'),
    records: {
      ...records,
      'sys_dictionary/table-again': {
        sys_id: '1'.repeat(32), table: 'sys_dictionary',
        fields: { name: TABLE, element: '', internal_type: 'collection' },
      },
    },
  });
  const duplicateOut = path.join(duplicate, 'duplicate.zip');
  await assert.rejects(appSubcommand('build').run({ dir: duplicate, out: duplicateOut, backend: 'package' }), (error) => {
    assert.equal(error.code, 'invalid_project');
    assert.ok(error.errors.some(line => line.includes('collides')
      && line.includes(`sys_dictionary_${TABLE}_null`)), JSON.stringify(error.errors));
    return true;
  });
  assert.equal(fs.existsSync(duplicateOut), false, 'the refused build writes no artifact');

  const unsafeTable = writeAppProject(t, {
    appYaml: versionedAppJs('1.0.0'),
    records: {
      ...records,
      'sys_db_object/loan': {
        sys_id: 'a'.repeat(32), table: 'sys_db_object',
        fields: { name: '../escape', label: 'Loan', super_class: 'task' },
      },
    },
  });
  const unsafeTableOut = path.join(unsafeTable, 'unsafe-table.zip');
  await assert.rejects(appSubcommand('build').run({ dir: unsafeTable, out: unsafeTableOut, backend: 'package' }), (error) => {
    assert.equal(error.code, 'invalid_project');
    assert.ok(error.errors.some(line => line.includes('records/sys_db_object/loan.json')
      && line.includes('not a valid table name')), JSON.stringify(error.errors));
    return true;
  });
  assert.equal(fs.existsSync(unsafeTableOut), false, 'the refused build writes no artifact');
});

// ── single-file records ──────────────────────────────────────────────────

test('a single-file record builds the same envelope as the equivalent .json record', (t) => {
  const metadata = {
    sys_id: SYS_ID_A,
    table: 'sys_script',
    fields: { name: 'Before Query', active: true, order: 100, condition: 'active=true' },
  };
  const jsonRoot = writeAppProject(t, {
    code: { 'code/before-query.js': TRICKY_SCRIPT },
    records: { 'sys_script/before-query': { ...metadata, code: { script: 'code/before-query.js' } } },
  });
  const jsRoot = writeAppProject(t, {
    raw: {
      'records/sys_script/before-query.js':
        singleFileRecord(TRICKY_SCRIPT, { ...metadata, script: sym('DemoRule') }),
    },
  });

  const fromJson = buildAppUpdateSet(readAppProject(jsonRoot), { now: NOW });
  const fromJs = buildAppUpdateSet(readAppProject(jsRoot), { now: NOW });
  assert.equal(fromJs.xml, fromJson.xml, 'the two forms serialize to the same bytes');
  assert.deepEqual(fromJs.inspection, fromJson.inspection);
  assert.deepEqual(fromJs.document, fromJson.document);
});

test('a named script, a script path and a one-liner each reach the parsed payload byte for byte', (t) => {
  // The assertion is on the text recovered after the envelope is parsed and
  // then the payload is parsed — the layer a consumer actually sees.
  const root = writeAppProject(t, {
    raw: { 'records/sys_script/rule.js': singleFileRecord(TRICKY_SCRIPT, singleFileMetadata()) },
  });
  const { xml } = buildAppUpdateSet(readAppProject(root), { now: NOW });
  const payload = readEnvelope(xml).members[0].fields.payload;
  const recovered = payloadFields(payload).script;

  assert.equal(recovered, TRICKY_SCRIPT);
  assert.ok(recovered.startsWith('\uFEFF'), 'the BOM survives');
  assert.ok(recovered.includes('\r\n'), 'CRLF survives');
  assert.ok(recovered.includes(']]>'), '`]]>` survives');
  assert.ok(recovered.includes('中文 é'), 'unicode survives');

  const file = fs.readFileSync(path.join(root, 'records/sys_script/rule.js'));
  assert.ok(Buffer.from(recovered, 'utf8').equals(file.subarray(0, Buffer.byteLength(recovered, 'utf8'))),
    'the recovered text is a byte-exact prefix of the record file');
  assert.equal(payload.includes('CDATA'), false, 'no CDATA was introduced');

  // A script given as a path and as a one-liner reaches the payload too.
  const pathRoot = writeAppProject(t, {
    code: { 'shared/laptop-utils.js': 'gs.info("from a file");\n' },
    raw: {
      'records/sys_script_include/laptop-utils.js': singleFileRecord('',
        { sys_id: SYS_ID_B, table: 'sys_script_include', fields: { name: 'LaptopUtils' },
          script: './shared/laptop-utils.js' }),
    },
  });
  const pathPayload = readEnvelope(
    buildAppUpdateSet(readAppProject(pathRoot), { now: NOW }).xml).members[0].fields.payload;
  assert.equal(payloadFields(pathPayload).script, 'gs.info("from a file");\n');

  const inlineRoot = writeAppProject(t, {
    raw: {
      'records/sys_script/rule.js': singleFileRecord('',
        singleFileMetadata({ script: 'gs.info("a one-liner");' })),
    },
  });
  const inlinePayload = readEnvelope(
    buildAppUpdateSet(readAppProject(inlineRoot), { now: NOW }).xml).members[0].fields.payload;
  assert.equal(payloadFields(inlinePayload).script, 'gs.info("a one-liner");');
});

// ── CLI ──────────────────────────────────────────────────────────────────

const NETWORK_GUARD = `
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
const marker = process.env.JSN_NET_GUARD_FILE;
fs.writeFileSync(marker, 'installed\\n');
const deny = () => {
  fs.appendFileSync(marker, 'network\\n');
  throw new Error('network access is not allowed in this local-only proof');
};
http.request = deny;
http.get = deny;
https.request = deny;
https.get = deny;
globalThis.fetch = deny;
`;

function guardedEnv(t, root) {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'jsn-app-guard-'));
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
  const guard = path.join(scratch, 'network-guard.mjs');
  fs.writeFileSync(guard, NETWORK_GUARD);
  const marker = path.join(scratch, 'network-guard.log');
  return {
    marker,
    env: cliEnv(root, {
      NODE_OPTIONS: `--import ${pathToFileURL(guard).href}`,
      JSN_NET_GUARD_FILE: marker,
      // A black-hole instance: any instance call would fail *and* be recorded.
      SERVICENOW_INSTANCE_URL: 'http://127.0.0.1:1',
    }),
  };
}

/** One `jsn app` subcommand as registered: its help epilogue, and an in-process run. */
function appSubcommand(name) {
  const commands = new Map();
  const y = { command(definition) { commands.set(definition.command, definition); return y; } };
  appCmd(fn => fn).builder(y);
  const definition = commands.get(name);
  let help = '';
  const options = { epilogue(text) { help = text; return options; } };
  for (const method of ['option', 'positional']) options[method] = () => options;
  definition.builder(options);
  return {
    help,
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

/** The `records/<table>/<slug>.json` examples a help page or summary prints, parsed. */
function printedRecords(text) {
  return Object.fromEntries([...text.matchAll(/^ *(records\/\S+\.json).*\n( *\{[\s\S]*?\n? *\}) *$/gm)]
    .map(([, file, json]) => [file, JSON.parse(json)]));
}

test('jsn app build --out - --json emits the envelope and never takes a network path', (t) => {
  const root = writeAppProject(t, happyProjectSpec());
  const { marker, env } = guardedEnv(t, root);

  const run = spawnSync(process.execPath, [CLI, 'app', 'build', '--dir', root, '--out', '-', '--json'], {
    encoding: 'utf8', timeout: 30000, env,
  });
  assert.equal(run.status, 0, run.stderr);
  assert.equal(fs.readFileSync(marker, 'utf8'), 'installed\n',
    'the guard loaded and no HTTP transport was attempted');

  const envelope = JSON.parse(run.stdout);
  assert.equal(envelope.ok, true);
  assert.deepEqual(Object.keys(envelope.data).sort(), [
    'app', 'backend', 'bytes', 'checks', 'cleanups', 'deletes', 'out', 'scope', 'update_set', 'updates', 'version', 'warnings',
    'written_to_instance', 'xml',
  ]);
  // The fixture has no sys_app record, so no version ships, and the build says so.
  assert.equal(envelope.data.version, null);
  assert.deepEqual(envelope.data.warnings, ['no app version ships, because the project has no sys_app record for the app: committing the set leaves the installed app at the version it has']);
  // The default build is local-only and says the fields were not checked.
  assert.deepEqual(envelope.data.checks, {
    schema: { checked: false, reason: 'fully offline build: record fields were not validated' },
  });
  assert.equal(envelope.data.app, 'Demo App');
  assert.equal(envelope.data.scope, 'x_1_demo');
  assert.equal(envelope.data.backend, 'update-set');
  assert.equal(envelope.data.updates, 2);
  assert.equal(envelope.data.out, null);
  assert.equal(envelope.data.written_to_instance, false);
  assert.deepEqual(Object.keys(envelope.data.update_set).sort(), ['name', 'remote_sys_id', 'state', 'sys_id']);
  assert.equal(envelope.data.bytes, Buffer.byteLength(envelope.data.xml, 'utf8'));
  assert.equal(inspectUpdateSetXML(envelope.data.xml).count, 2);

  // Without --json the XML is the whole of stdout.
  const raw = spawnSync(process.execPath, [CLI, 'app', 'build', '--dir', root, '--out', '-'], {
    encoding: 'utf8', timeout: 30000, env: cliEnv(root),
  });
  assert.equal(raw.status, 0, raw.stderr);
  assert.ok(raw.stdout.startsWith('<?xml version="1.0" encoding="UTF-8"?>'), raw.stdout.slice(0, 80));
  assert.equal(raw.stdout.includes('written to any instance'), false);
  assert.equal(raw.stderr, 'Warning: no app version ships, because the project has no sys_app record for the app: committing the set leaves the installed app at the version it has\n', 'the warning reaches a pipe on stderr');
  assert.equal(inspectUpdateSetXML(raw.stdout).count, 2);

  // A list layout as the SDK converter writes it: element children grouped
  // inside the sys_ui_list record, with the default-list fields the SDK emits.
  const DEFAULT_LIST = '1'.repeat(32), NAMED_LIST = '2'.repeat(32), NAMED_VIEW = '3'.repeat(32);
  const ELEMENT_A = '4'.repeat(32), ELEMENT_B = '5'.repeat(32), ELEMENT_C = '6'.repeat(32);
  const listRoot = writeAppProject(t, {
    raw: {
      'records/sys_ui_list/x_1_demo_loan.js': `const defaults = { sys_ui_list_element: { average_value: "false", max_value: "false", min_value: "false", sum: "false" } };
export default {
  sys_id: "${DEFAULT_LIST}",
  table: "sys_ui_list",
  fields: { name: "x_1_demo_loan", sys_domain: "global", sys_name: "x_1_demo_loan", view: "Default view" },
  children: { sys_ui_list_element: [
    { fields: { ...defaults.sys_ui_list_element, element: "number", position: "0" }, sys_id: "${ELEMENT_A}" },
    { fields: { ...defaults.sys_ui_list_element, element: "asset", position: "1" }, sys_id: "${ELEMENT_B}" },
  ] },
};
`,
      'records/sys_ui_list/x_1_demo_loan-named.js': `export default {
  sys_id: "${NAMED_LIST}",
  table: "sys_ui_list",
  fields: { name: "x_1_demo_loan", sys_domain: "global", view: "${NAMED_VIEW}" },
  children: { sys_ui_list_element: [
    { fields: { average_value: "false", max_value: "false", min_value: "false", sum: "false", element: "number", position: "0" }, sys_id: "${ELEMENT_C}" },
  ] },
};
`,
      'records/sys_ui_view/detailed.js': `export default {
  sys_id: "${NAMED_VIEW}",
  table: "sys_ui_view",
  fields: { name: "x_1_demo_loan_detailed", title: "Detailed View" },
};
`,
    },
  });
  const listRun = spawnSync(process.execPath, [CLI, 'app', 'build', '--dir', listRoot, '--out', '-', '--json'], {
    encoding: 'utf8', timeout: 30000, env: cliEnv(listRoot),
  });
  assert.equal(listRun.status, 0, listRun.stderr);
  const listXml = JSON.parse(listRun.stdout).data.xml;
  const listInspection = inspectUpdateSetXML(listXml);
  assert.equal(listInspection.count, 3);
  assert.deepEqual(listInspection.summary.find(row => row.table === 'sys_ui_list'), { table: 'sys_ui_list', action: 'INSERT_OR_UPDATE', count: 2 });
  assert.deepEqual(listInspection.summary.find(row => row.table === 'sys_ui_view'), { table: 'sys_ui_view', action: 'INSERT_OR_UPDATE', count: 1 });
  assert.equal(listInspection.payload_operations.some(operation => operation.action === 'platform_default'), false,
    'the list wrapper is not counted as a second operation');
  const listPayload = sysId => readEnvelope(listXml).members.find(member => member.fields.name === `sys_ui_list_${sysId}`).fields.payload;
  const defaultPayload = listPayload(DEFAULT_LIST);
  assert.ok(defaultPayload.startsWith('<record_update><sys_ui_list table="x_1_demo_loan" parent="" relationship="" sys_domain="global" view=""><sys_ui_list action="INSERT_OR_UPDATE" apply_defaults="true">'), defaultPayload);
  assert.ok(defaultPayload.includes('<view>Default view</view>'));
  assert.ok(defaultPayload.includes(`<sys_ui_list_element action="INSERT_OR_UPDATE" apply_defaults="true"><sys_id>${ELEMENT_A}</sys_id>`));
  assert.ok(defaultPayload.endsWith('</sys_ui_list_element></sys_ui_list></record_update>'), defaultPayload);
  const namedPayload = listPayload(NAMED_LIST);
  assert.ok(namedPayload.startsWith('<record_update><sys_ui_list table="x_1_demo_loan" parent="" relationship="" sys_domain="global" view="x_1_demo_loan_detailed"><sys_ui_list action="INSERT_OR_UPDATE" apply_defaults="true">'), namedPayload);
  assert.ok(namedPayload.includes(`<view>${NAMED_VIEW}</view>`));
  assert.ok(namedPayload.endsWith('</sys_ui_list_element></sys_ui_list></record_update>'), namedPayload);
});

test('jsn app build writes the artifact, names the promotion commands, and says nothing reached an instance', (t) => {
  const root = writeAppProject(t, happyProjectSpec());
  const outDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'jsn-app-out-')));
  t.after(() => fs.rmSync(outDir, { recursive: true, force: true }));

  // No --out: the artifact is auto-named in the working directory.
  const run = spawnSync(process.execPath, [CLI, 'app', 'build', '--dir', root, '--styled'], {
    encoding: 'utf8', timeout: 30000, cwd: outDir, env: cliEnv(root),
  });
  assert.equal(run.status, 0, run.stderr);
  const artifact = path.join(outDir, 'Demo-App.xml');
  assert.ok(fs.existsSync(artifact), `expected ${artifact}`);
  assert.equal(inspectUpdateSetXML(fs.readFileSync(artifact, 'utf8')).count, 2);

  assert.ok(run.stdout.includes(artifact), run.stdout);
  // The emitted command quotes the path only when the shell needs it, so a
  // Windows path (backslashes) arrives quoted and a POSIX temp path does not.
  const emitted = run.stdout.replaceAll("'", '');
  assert.ok(emitted.includes(`jsn updatesets import ${artifact}`), run.stdout);
  assert.ok(run.stdout.includes('Nothing was written to any instance.'), run.stdout);
  assert.equal(run.stdout.split('no app version ships, because the project has no sys_app record for the app: committing the set leaves the installed app at the version it has').length - 1, 1, `the warning prints once: ${run.stdout}`);
});

test('jsn app build honours --get, and a rejected build names each misshapen file once and writes nothing', async (t) => {
  const root = writeAppProject(t, happyProjectSpec());
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsn-app-get-'));
  t.after(() => fs.rmSync(outDir, { recursive: true, force: true }));

  const run = spawnSync(process.execPath, [CLI, 'app', 'build', '--dir', root, '--out', path.join(outDir, 'app.xml'), '--get', 'data.updates'], {
    encoding: 'utf8', timeout: 30000, env: cliEnv(root),
  });
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stdout.trim(), '2');
  assert.ok(fs.existsSync(path.join(outDir, 'app.xml')));

  // Columns written at the top level are one mistake per file, not one per
  // column, and the line shows the shape that file should have.
  const flat = writeAppProject(t, {
    code: { 'code/rule.js': 'gs.info("x");\n' },
    records: {
      'sys_script/rule': { sys_id: SYS_ID_A, table: 'sys_script', name: 'Rule', collection: 'incident', when: 'before', order: 100, active: true, script: 'code/rule.js' },
      'sys_script/points-at-rule': { sys_id: SYS_ID_B, table: 'sys_script', fields: { name: 'Two typos' }, feilds: {}, scirpt: 'x' },
      'sys_ui_action/copied': {
        sys_id: 'c'.repeat(32), table: 'sys_ui_action', fields: { name: { value: 'Loan', display_value: 'Loan' }, order: { value: '100', display_value: '100' } },
      },
      'sys_db_object/loan': {
        sys_id: 'e'.repeat(32), table: 'sys_db_object', fields: { name: 'x_1_demo_loan' },
        children: [{ sys_id: 'f'.repeat(32), table: 'sys_dictionary', element: 'due', column_label: 'Due' }],
      },
      'sys_user_role/user': { name: 'x_1_demo.user', description: 'Demo' },
      'roles/admin': { table: 'sys_user_role', name: 'x_1_demo.admin' },
      'sys_app/demo': { sys_id: APP_SYS_ID, table: 'sys_app', name: 'Demo App', scope: 'x_1_demo', version: '1.0.0' },
    },
    raw: { 'records/sys_properties/limit.js': "export default { table: 'sys_properties', name: 'x_1_demo.limit', value: '5' };\n" },
  });
  const out = path.join(outDir, 'rejected.xml');
  await assert.rejects(appSubcommand('build').run({ dir: flat, out }), (error) => {
    assert.equal(error.code, 'invalid_project');
    assert.deepEqual(error.errors, [
      'records/roles/admin.json: no "fields" object, and unknown key "name"; column values go inside "fields": '
        + '{"sys_id":"<32 lowercase hex characters>","table":"sys_user_role","fields":{"name":"..."}}',
      'records/roles/admin.json: table "sys_user_role" does not match its directory records/roles',
      'records/sys_app/demo.json: no "fields" object, and unknown keys "name", "scope", "version"; column values go inside "fields": '
        + `{"sys_id":"${APP_SYS_ID}","table":"sys_app","fields":{"name":"..."}}`,
      'records/sys_db_object/loan.json: children[0]: unknown keys "element", "column_label"; column values go inside "fields"',
      'records/sys_properties/limit.js: no "fields" object, and unknown keys "name", "value"; column values go inside "fields": '
        + '{"sys_id":"<32 lowercase hex characters>","table":"sys_properties","fields":{"name":"..."}}',
      'records/sys_script/points-at-rule.json: unknown keys "feilds", "scirpt"',
      'records/sys_script/rule.json: no "fields" object, and unknown keys "name", "collection", "when" and 2 more; column values go inside "fields": '
        + `{"sys_id":"${SYS_ID_A}","table":"sys_script","fields":{"name":"..."},"script":"..."}`,
      'records/sys_ui_action/copied.json: fields "name", "order" must each be a string, number, or boolean',
      'records/sys_user_role/user.json: no "fields" object, and unknown keys "name", "description"; column values go inside "fields": '
        + '{"sys_id":"<32 lowercase hex characters>","table":"sys_user_role","fields":{"name":"..."}}',
    ]);
    return true;
  });
  assert.equal(fs.existsSync(out), false);
});

test('jsn app build accepts the record files the help and app init show, and the single-file form', async (t) => {
  const project = fs.mkdtempSync(path.join(os.tmpdir(), 'jsn-app-shapes-'));
  t.after(() => fs.rmSync(project, { recursive: true, force: true }));
  const created = await appSubcommand('init').run({ dir: project, name: 'Loans', scope: 'x_1234_my_app', 'sys-id': APP_SYS_ID });
  const shown = created.data.record_examples;
  assert.equal(Object.keys(shown).length, 2);
  for (const text of [created.summary, appSubcommand('init').help, appSubcommand('build').help]) {
    assert.deepEqual(printedRecords(text), shown);
  }
  const rule = Object.values(shown).find(record => record.code);
  for (const [file, record] of Object.entries(shown)) {
    fs.mkdirSync(path.dirname(path.join(project, file)), { recursive: true });
    fs.writeFileSync(path.join(project, file), JSON.stringify(record));
  }
  fs.writeFileSync(path.join(project, rule.code.script), SIMPLE_RULE);
  const built = await appSubcommand('build').run({ dir: project, out: path.join(project, 'loans.xml') });
  assert.equal(built.data.updates, 2);
  const payloads = readEnvelope(fs.readFileSync(built.data.out, 'utf8')).members.map(member => payloadFields(member.fields.payload));
  assert.ok(payloads.some(fields => fields.script === SIMPLE_RULE), 'the code file is the shipped script');

  const body = "var LaptopUtils = Class.create();\n"
    + 'LaptopUtils.prototype.isStandard = function (model) {\n'
    + "  return ['T14', 'X1'].indexOf(model) > -1;\n"
    + '};\n';
  const source = `${body}\nexport default {\n`
    + `  sys_id: '${SYS_ID_A}',\n`
    + "  table: 'sys_script_include',\n"
    + "  fields: { name: 'LaptopUtils', active: 'true', access: 'package_private' },\n"
    + '  script: LaptopUtils,\n'
    + '};\n';
  const root = writeAppProject(t, {
    raw: { 'records/sys_script_include/LaptopUtils.js': source },
  });

  const run = spawnSync(process.execPath, [CLI, 'app', 'build', '--dir', root, '--out', '-', '--json'], {
    encoding: 'utf8', timeout: 30000, env: cliEnv(root),
  });
  assert.equal(run.status, 0, run.stderr);

  const envelope = JSON.parse(run.stdout);
  assert.equal(envelope.data.updates, 1);
  const inspection = inspectUpdateSetXML(envelope.data.xml);
  assert.equal(inspection.count, 1);
  const payload = readEnvelope(envelope.data.xml).members[0].fields.payload;
  const fields = payloadFields(payload);
  assert.equal(fields.name, 'LaptopUtils');
  assert.equal(fields.active, 'true');
  assert.equal(fields.access, 'package_private');
  assert.equal(fields.script, body);

  // A pull writes a script in a column of any name as a file. A module's own default
  // export stays in it, an empty script gets no file, and a second pull changes nothing.
  const [MODULE, POLICY, ACTION, ITEM, SCRIPT_STEP, PLAIN_STEP] = ['1', '2', '3', '4', '5', '6'].map(digit => digit.repeat(32));
  const [RATE, ON_CONDITION, ENTITLED] = ['const rate = 2;\r\nexport default rate;\r\n', 'function onCondition() {}', 'function entitled() {}'];
  const STEP_SCRIPT = 'stepResult.setOutputMessage(1);\r\n';
  const PLAIN_VALUE = 'plain step output';
  const rows = {
    sys_app: [{ sys_id: APP_SYS_ID, name: 'Loans', scope: 'x_1234_my_app', version: '1.0.0' }],
    sys_metadata: [['sys_module', MODULE], ['sys_ui_policy', POLICY], ['sys_ui_policy_action', ACTION], ['sc_cat_item_producer', ITEM],
      ['sys_variable_value', SCRIPT_STEP], ['sys_variable_value', PLAIN_STEP]]
      .map(([table, sysId]) => ({ sys_id: sysId, sys_scope: APP_SYS_ID, sys_class_name: table, sys_update_name: `${table}_${sysId}` })),
    sys_module: [{ sys_id: MODULE, path: 'src/rate.js', content: RATE }],
    sys_ui_policy: [{ sys_id: POLICY, short_description: 'Hide', script_true: ON_CONDITION, script_false: '' }],
    sys_ui_policy_action: [{ sys_id: ACTION, ui_policy: POLICY, field: 'state' }],
    sc_cat_item_producer: [{ sys_id: ITEM, name: 'Loan', entitlement_script: ENTITLED }],
    sys_variable_value: [
      { sys_id: SCRIPT_STEP, document: 'sys_atf_step', variable: '989d9e235324220002c6435723dc3484', value: STEP_SCRIPT },
      { sys_id: PLAIN_STEP, document: 'sys_atf_step', variable: '11111111111111111111111111111111', value: PLAIN_VALUE },
    ],
    sys_dictionary: [['sys_module', 'content', 'script'], ['sys_ui_policy', 'script_true', 'script_plain'],
      ['sys_ui_policy', 'script_false', 'script_plain'], ['sys_variable_value', 'value', 'string']]
      .map(([name, element, type]) => ({ name, element, internal_type: type, default_value: element === 'script_false' ? ON_CONDITION : '' })),
  };
  const matches = query => row => query.split('^').filter(term => !term.startsWith('ORDERBY')).every((term) => {
    const [, field, operator, wanted] = term.match(/^(\w+?)(=|ISNOTEMPTY|IN)(.*)$/);
    if (operator === 'ISNOTEMPTY') return Boolean(row[field]);
    return operator === 'IN' ? wanted.split(',').includes(row[field]) : row[field] === wanted;
  });
  const sdk = {
    aggregateCount: async (table, query) => (rows[table] ?? []).filter(matches(query)).length,
    listStrict: async (table, params) => (rows[table] ?? []).filter(matches(params.get('sysparm_query'))),
  };
  const pulled = path.join(project, 'pulled');
  const pull = () => appSubcommand('pull [application]').run({ application: 'x_1234_my_app', dir: pulled }, { sdk, requireInstance() {} });
  const files = () => Object.fromEntries(fs.readdirSync(pulled, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile())
    .map(entry => path.join(entry.parentPath, entry.name)).map(file => [path.relative(pulled, file), fs.readFileSync(file, 'utf8')]));
  await pull();
  const first = files();
  assert.deepEqual(readAppProject(pulled).records.flatMap(({ table, code }) => Object.entries(code).map(([field, script]) => [`${table}.${field}`, script.text])).sort(), [
    ['sc_cat_item_producer.entitlement_script', ENTITLED],
    ['sys_module.content', RATE],
    ['sys_ui_policy.script_true', ON_CONDITION],
    ['sys_variable_value.value', STEP_SCRIPT],
  ]);
  // A foreign variable value is data, not a script, and stays in fields.
  const plainStep = readAppProject(pulled).records.find(record => record.sys_id === PLAIN_STEP);
  assert.equal(plainStep.fields.value, PLAIN_VALUE);
  assert.deepEqual(Object.keys(plainStep.code), []);
  // Left out, this blank would take the column's default at the next install.
  assert.equal(readAppProject(pulled).records.find(record => record.table === 'sys_ui_policy').fields.script_false, '');
  const pulledOut = path.join(project, 'pulled.xml');
  const builtPulled = await appSubcommand('build').run({ dir: pulled, out: pulledOut });
  const pulledPayloads = readEnvelope(fs.readFileSync(builtPulled.data.out, 'utf8')).members
    .map(member => payloadFields(member.fields.payload));
  assert.equal(pulledPayloads.find(fields => fields.sys_id === MODULE).content, RATE);
  assert.equal(pulledPayloads.find(fields => fields.sys_id === POLICY).script_true, ON_CONDITION);
  assert.equal(pulledPayloads.find(fields => fields.sys_id === SCRIPT_STEP).value, STEP_SCRIPT);
  assert.equal(pulledPayloads.find(fields => fields.sys_id === PLAIN_STEP).value, PLAIN_VALUE);
  await pull();
  assert.deepEqual(files(), first);
  // jsn 6.0.0 kept this script in the record's fields: the same value in another place is no local edit, and a changed one is.
  const old = Object.keys(first).find(file => file.startsWith(path.join('records', 'sc_cat_item_producer')));
  const inFields = script => fs.writeFileSync(path.join(pulled, old), `export default ${JSON.stringify({ sys_id: ITEM, table: 'sc_cat_item_producer', fields: { name: 'Loan', entitlement_script: script } })};\n`);
  inFields(ENTITLED);
  await pull();
  assert.deepEqual(files(), first);
  inFields('function mine() {}');
  await assert.rejects(pull(), { code: 'local_edits' });

  // In a package, a row every upgrade reapplies travels in a snapshot; a new-install or demo row travels as itself. `unload` loads
  // before `update` creates the app's own tables and columns, so a new-install row that needs one waits in `update` as a snapshot,
  // after the package's table and column definitions. Ownership, escaping and archive order are checked on the parsed payloads.
  const own = 'x_example_clerk';
  const user = (n, install, table = 'sys_user', fields = {}) => ({
    sys_id: String(n).repeat(32), table, install, fields: { user_name: `clerk.${n}`, ...fields },
  });
  const packageEntries = buildAppPackage(readAppProject(writeAppProject(t, {
    appYaml: versionedAppJs('1.0.0'),
    records: {
      [`sys_db_object/${own}`]: { sys_id: '6'.repeat(32), table: 'sys_db_object', fields: { name: own, label: 'Clerk' } },
      'sys_dictionary/group-user-name': { sys_id: '8'.repeat(32), table: 'sys_dictionary', fields: { name: 'sys_user_group', element: 'user_name', internal_type: 'string' } },
      'sys_dictionary/flow-user-name': { sys_id: 'f'.repeat(32), table: 'sys_dictionary', fields: { name: 'sys_hub_flow', element: 'user_name', internal_type: 'string' } },
      'sys_dictionary/incident-user-name': { sys_id: 'e'.repeat(32), table: 'sys_dictionary', fields: { name: 'incident', element: 'user_name', internal_type: 'string' } },
      'sys_user/always': user(1, 'always'),
      'sys_user/new-only': user(2, 'new_only'),
      'sys_user/demo': user(3, 'demo', 'sys_user', { first_name: 'A & <B>' }),
      [`${own}/new-only`]: user(4, 'new_only', own, { first_name: 'Cook & <Serve>' }),
      [`${own}/demo`]: user(5, 'demo', own),
      'sys_user_group/new-only': user(7, 'new_only', 'sys_user_group'),
      'sys_hub_flow/new-only': user(9, 'new_only', 'sys_hub_flow', { first_name: 'Flow & <Meta>' }),
      'incident/new-only': { sys_id: 'a'.repeat(32), table: 'incident', install: 'new_only', fields: { short_description: 'Inc & <New>', user_name: 'clerk.8' } },
    },
  })), { now: NOW }).entries.map((entry, index) => ({ entry, index }));
  const shipped = new Map();
  for (const { entry, index } of packageEntries) {
    if (!entry.name.endsWith('.xml') || !entry.bytes.includes('clerk.') && !entry.bytes.includes('A &amp;')) continue;
    const xml = entry.bytes.toString('utf8');
    const [outer] = recordRows(xml);
    const inner = outer.table === 'sys_metadata_link' ? recordRows(outer.payload[0])[0] : outer;
    const name = inner.user_name?.[0] ?? 'clerk.3';
    shipped.set(name, { folder: entry.name.split('/')[1], outer, inner, xml, index });
  }
  const rowFor = name => {
    const found = shipped.get(name);
    assert.ok(found, `missing packaged row ${name}`);
    return found;
  };
  assert.deepEqual([...shipped.keys()].sort(), [
    'clerk.1', 'clerk.2', 'clerk.3', 'clerk.4', 'clerk.5', 'clerk.7', 'clerk.8', 'clerk.9',
  ]);
  const definitionIndex = (table, element) => packageEntries.find(({ entry }) => {
    if (!entry.name.includes('/update/sys_dictionary_')) return false;
    const xml = entry.bytes.toString('utf8');
    return xml.includes(`<name>${table}</name>`) && xml.includes(`<element>${element}</element>`);
  })?.index;
  for (const [name, row] of [
    ['clerk.1', ['update', 'sys_metadata_link', 'update', 'sys_user']],
    ['clerk.2', ['unload', 'sys_user', undefined, 'sys_user']],
    ['clerk.3', ['unload.demo', 'sys_user', undefined, 'sys_user']],
    ['clerk.4', ['update', 'sys_metadata_link', 'unload', own]],
    ['clerk.5', ['unload.demo', own, undefined, own]],
    ['clerk.7', ['update', 'sys_metadata_link', 'unload', 'sys_user_group']],
    ['clerk.8', ['update', 'sys_metadata_link', 'unload', 'incident']],
    ['clerk.9', ['update', 'sys_metadata_link', 'unload', 'sys_hub_flow']],
  ]) {
    const found = rowFor(name);
    assert.deepEqual([found.folder, found.outer.table, found.outer.directory?.[0], found.inner.table], row, name);
    assert.deepEqual(found.outer.sys_scope, [APP_SYS_ID], `${name} names this app`);
    assert.equal(found.inner.sys_scope?.[0], APP_SYS_ID, `${name} payload names this app`);
    if (found.outer.table === 'sys_metadata_link') {
      assert.equal(found.inner.sys_update_name, undefined, `${name} snapshot leaves the update name to the installer`);
      assert.equal(found.outer.sys_update_name?.[0], `sys_metadata_link_${found.outer.sys_id}`);
    } else {
      assert.equal(found.inner.sys_update_name?.[0], `${found.inner.table}_${found.inner.sys_id}`);
    }
  }
  assert.deepEqual(rowFor('clerk.3').xml.match(/<first_name>[^<]+/)?.[0], '<first_name>A &amp; &lt;B&gt;');
  assert.equal(rowFor('clerk.4').outer.payload[0].includes('Cook &amp; &lt;Serve&gt;'), true);
  assert.equal(rowFor('clerk.9').outer.payload[0].includes('Flow &amp; &lt;Meta&gt;'), true);
  // The table's column definition is before the row on that table, even when incident sorts before sys_dictionary.
  assert.ok(definitionIndex('incident', 'user_name') < rowFor('clerk.8').index);
  assert.ok(definitionIndex('sys_user_group', 'user_name') < rowFor('clerk.7').index);
  assert.ok(definitionIndex('sys_hub_flow', 'user_name') < rowFor('clerk.9').index);
  const tableDefinition = packageEntries.find(({ entry }) =>
    entry.name === `/update/sys_db_object_${'6'.repeat(32)}.xml`);
  assert.ok(tableDefinition?.entry.bytes.toString('utf8').includes(`<name>${own}</name>`),
    'the new table ships unwrapped as its own update file');
  assert.ok(tableDefinition.index < rowFor('clerk.4').index, 'the new table definition precedes its new_only row');

  // Plan and readback skip demo rows without --demo-data and name them instead of calling them missing.
  const demoProject = readAppProject(writeAppProject(t, {
    appYaml: versionedAppJs('1.0.0'),
    records: { 'sys_user/always': user(1, 'always'), 'sys_user/demo': user(2, 'demo') },
  }));
  const planSdk = {
    async listStrict(table, query) {
      if (table === 'sys_user' && query.get('sysparm_query') === `sys_id=${'1'.repeat(32)}`) {
        return [{
          sys_id: '1'.repeat(32), sys_scope: APP_SYS_ID,
          sys_update_name: `sys_user_${'1'.repeat(32)}`, user_name: 'clerk.1',
        }];
      }
      return [];
    },
  };
  const planSchema = { tables: { sys_user: { user_name: { type: 'string' } } }, hierarchy: {} };
  const skippedPlan = async demoData => planAppPackage({ sdk: planSdk, project: demoProject, schema: planSchema, demoData });
  const withoutDemo = await skippedPlan(false);
  assert.deepEqual(withoutDemo.adds.filter(row => row.table === 'sys_user'), []);
  assert.deepEqual(withoutDemo.skipped_records, [`sys_user/${'2'.repeat(32)} (install: demo; --demo-data not requested)`]);
  assert.match(planSummary(withoutDemo, 'fixture'), /records skipped for demo data \(1\)/);
  const withDemo = await skippedPlan(true);
  assert.deepEqual(withDemo.skipped_records, []);
  assert.deepEqual(withDemo.adds.filter(row => row.table === 'sys_user').map(row => row.sys_id), ['2'.repeat(32)]);
  const demoFlow = [{ sys_id: '3'.repeat(32), table: 'sys_hub_flow', install: 'demo', fields: { name: 'Demo flow' } }];
  assert.deepEqual(packagedDesignerRecords({ records: demoFlow }), []);
  assert.deepEqual(packagedDesignerRecords({ records: demoFlow }, { demoData: true }).map(item => item.sys_id), ['3'.repeat(32)]);
});

test('app pull keeps ATF step inputs and related list entries with their owners, and reports unreadable children', async (t) => {
  const [TEST, STEP, OTHER_STEP, INPUT, PLAIN_INPUT, OTHER_INPUT, WRONG_INPUT, MAPPING, OTHER_MAPPING, WRONG_MAPPING,
    LIST, EMPTY_LIST, OTHER_LIST, ENTRY, OTHER_ENTRY] = ['5', '6', '7', '8', '9', 'a', 'b', 'c', 'd', 'e', 'f', '0', '1', '2', '3']
    .map(digit => digit.repeat(32));
  const SCRIPT_VARIABLE = '989d9e235324220002c6435723dc3484';
  const STEP_SCRIPT = 'stepResult.setOutputMessage(1);\r\n// A & <B> ]]>\r\n';
  const rows = {
    sys_app: [{ sys_id: APP_SYS_ID, name: 'Loans', scope: 'x_1234_my_app', version: '1.0.0' }],
    sys_metadata: [
      ['sys_atf_test', TEST], ['sys_atf_step', STEP], ['sys_ui_related_list', LIST], ['sys_ui_related_list', EMPTY_LIST],
    ].map(([table, sysId]) => ({ sys_id: sysId, sys_scope: APP_SYS_ID, sys_class_name: table, sys_update_name: `${table}_${sysId}` })),
    sys_atf_test: [{ sys_id: TEST, name: 'Loan is approved' }],
    sys_atf_step: [{ sys_id: STEP, test: TEST, order: '1' }],
    sys_ui_related_list: [LIST, EMPTY_LIST].map(sysId => ({ sys_id: sysId, name: 'x_1234_my_app_loan', view: 'Default view' })),
    sys_variable_value: [
      { sys_id: INPUT, document: 'sys_atf_step', document_key: STEP, variable: SCRIPT_VARIABLE, value: STEP_SCRIPT, order: '1' },
      { sys_id: PLAIN_INPUT, document: 'sys_atf_step', document_key: STEP, variable: '11111111111111111111111111111111', value: 'plain step output', order: '2' },
      { sys_id: OTHER_INPUT, document: 'sys_atf_step', document_key: OTHER_STEP, variable: SCRIPT_VARIABLE, value: 'other step', order: '3' },
      { sys_id: WRONG_INPUT, document: 'sys_hub_action_instance', document_key: STEP, variable: SCRIPT_VARIABLE, value: 'wrong owner', order: '4' },
    ],
    sys_element_mapping: [
      { sys_id: MAPPING, table: 'var__m_atf_input_variable', id: STEP, field: 'record', value: `{{step['${TEST}'].record_id}}` },
      { sys_id: OTHER_MAPPING, table: 'var__m_atf_input_variable', id: OTHER_STEP, field: 'record', value: 'other' },
      { sys_id: WRONG_MAPPING, table: 'var__m_sys_hub_action_input', id: STEP, field: 'record', value: 'wrong owner' },
    ],
    sys_ui_related_list_entry: [
      { sys_id: ENTRY, list_id: LIST, related_list: 'x_1234_my_app_payment.loan', position: '0' },
      { sys_id: OTHER_ENTRY, list_id: OTHER_LIST, related_list: 'x_1234_my_app_payment.loan', position: '0' },
    ],
  };
  const matches = query => row => query.split('^').filter(term => !term.startsWith('ORDERBY')).every((term) => {
    const [, field, operator, wanted] = term.match(/^(\w+?)(=|ISNOTEMPTY|IN)(.*)$/);
    if (operator === 'ISNOTEMPTY') return Boolean(row[field]);
    return operator === 'IN' ? wanted.split(',').includes(row[field]) : row[field] === wanted;
  });
  const requests = [];
  const sdk = {
    aggregateCount: async (table, query) => (rows[table] ?? []).filter(matches(query)).length,
    listStrict: async (table, params) => {
      requests.push({ table, query: params.get('sysparm_query') });
      return (rows[table] ?? []).filter(matches(params.get('sysparm_query')));
    },
  };
  const project = fs.mkdtempSync(path.join(os.tmpdir(), 'jsn-app-pull-atf-'));
  t.after(() => fs.rmSync(project, { recursive: true, force: true }));
  const pull = async (dir, extraArgs = {}, activeSdk = sdk) => appSubcommand('pull [application]').run(
    { application: 'x_1234_my_app', dir: path.join(project, dir), ...extraArgs },
    { sdk: activeSdk, requireInstance() {} },
  );
  const files = (dir) => Object.fromEntries(fs.readdirSync(dir, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile())
    .map(entry => path.join(entry.parentPath, entry.name)).map(file => [path.relative(dir, file), fs.readFileSync(file, 'utf8')]));

  const pulled = await pull('pulled');
  assert.deepEqual(pulled.data.excluded.empty_children, []);
  const childQueries = requests.filter(request => ['sys_variable_value', 'sys_element_mapping', 'sys_ui_related_list_entry'].includes(request.table));
  assert.ok(childQueries.some(request => request.table === 'sys_variable_value'
    && request.query.includes('document=sys_atf_step') && request.query.includes(`document_keyIN${STEP}`)), JSON.stringify(childQueries));
  assert.ok(childQueries.some(request => request.table === 'sys_element_mapping'
    && request.query.includes('table=var__m_atf_input_variable') && request.query.includes(`idIN${STEP}`)), JSON.stringify(childQueries));
  assert.ok(childQueries.some(request => request.table === 'sys_ui_related_list_entry'
    && request.query.includes('list_idIN') && request.query.includes(LIST)), JSON.stringify(childQueries));

  const before = readAppProject(path.join(project, 'pulled'));
  const topIds = before.records.map(record => record.sys_id);
  for (const id of [INPUT, PLAIN_INPUT, MAPPING, ENTRY]) assert.equal(topIds.includes(id), false, `${id} is grouped, not a top-level record`);
  const step = before.records.find(record => record.sys_id === STEP);
  assert.deepEqual(step.children.map(child => [child.table, child.sys_id]).sort(), [
    ['sys_element_mapping', MAPPING],
    ['sys_variable_value', INPUT],
    ['sys_variable_value', PLAIN_INPUT],
  ].sort());
  const scriptInput = step.children.find(child => child.sys_id === INPUT);
  assert.equal(scriptInput.fields.document_key, STEP);
  assert.equal(scriptInput.fields.value, STEP_SCRIPT);
  assert.deepEqual(Object.keys(scriptInput.code), []);
  assert.equal(step.children.find(child => child.sys_id === PLAIN_INPUT).fields.value, 'plain step output');
  const mapping = step.children.find(child => child.sys_id === MAPPING);
  assert.deepEqual([mapping.fields.id, mapping.fields.field], [STEP, 'record']);
  const list = before.records.find(record => record.sys_id === LIST);
  assert.deepEqual(list.children.map(child => [child.table, child.sys_id, child.fields.list_id]), [['sys_ui_related_list_entry', ENTRY, LIST]]);
  assert.deepEqual(before.records.find(record => record.sys_id === EMPTY_LIST).children, []);
  const allIds = [];
  const visit = record => { allIds.push(record.sys_id); for (const child of record.children ?? []) visit(child); };
  before.records.forEach(visit);
  for (const id of [OTHER_STEP, OTHER_INPUT, WRONG_INPUT, OTHER_MAPPING, WRONG_MAPPING, OTHER_LIST, OTHER_ENTRY]) {
    assert.equal(allIds.includes(id), false, `${id} belongs to another owner and is not pulled`);
  }

  const firstFiles = files(path.join(project, 'pulled'));
  await pull('pulled');
  assert.deepEqual(files(path.join(project, 'pulled')), firstFiles, 'the second pull keeps the grouped files byte-identical');

  const built = await appSubcommand('build').run({ dir: path.join(project, 'pulled'), out: path.join(project, 'pulled.xml') });
  assert.equal(built.data.updates, 4, 'only the four parent records are update members');
  const members = readEnvelope(fs.readFileSync(built.data.out, 'utf8')).members;
  for (const id of [INPUT, PLAIN_INPUT, MAPPING, ENTRY]) {
    assert.equal(members.some(member => member.fields.name.includes(id)), false, `${id} ships inside its parent, not as a member`);
  }
  const stepPayload = members.find(member => member.fields.name === `sys_atf_step_${STEP}`).fields.payload;
  assert.equal((stepPayload.match(/<sys_variable_value /g) ?? []).length, 2, 'the step carries both inputs once');
  assert.ok(stepPayload.includes(`<sys_id>${INPUT}</sys_id>`));
  assert.ok(stepPayload.includes(`<value>${escapeXmlText(STEP_SCRIPT)}</value>`), 'the script input keeps its bytes');
  assert.ok(stepPayload.includes(`<sys_id>${MAPPING}</sys_id>`));
  assert.ok(stepPayload.includes('<field>record</field>'));
  const listPayload = members.find(member => member.fields.name === `sys_ui_related_list_${LIST}`).fields.payload;
  assert.ok(listPayload.includes(`<sys_ui_related_list_entry action="INSERT_OR_UPDATE"`));
  assert.ok(listPayload.includes(`<sys_id>${ENTRY}</sys_id>`));
  assert.ok(listPayload.includes('<related_list>x_1234_my_app_payment.loan</related_list>'));
  assert.equal((listPayload.match(/<sys_ui_related_list_entry /g) ?? []).length, 1, 'the list carries its entry once');

  const failingSdk = {
    ...sdk,
    listStrict: async (table, params) => {
      if (table === 'sys_element_mapping') throw new Error('403 Forbidden');
      return sdk.listStrict(table, params);
    },
  };
  const failedDir = path.join(project, 'failed');
  await assert.rejects(pull('failed', {}, failingSdk), (error) => {
    assert.equal(error.code, 'layout_read_failed');
    assert.match(error.message, /sys_element_mapping rows belonging to sys_atf_step could not be read: 403 Forbidden/);
    return true;
  });
  assert.equal(fs.existsSync(failedDir), false, 'a refused pull writes no project');
  const partial = await pull('partial', { partial: true }, failingSdk);
  assert.match(partial.summary, /layout rows not read \(1\) — pulled with --partial: sys_element_mapping for sys_atf_step/);

  rows.sys_variable_value = [];
  const unread = await pull('unread');
  assert.match(unread.summary, /no sys_variable_value rows came back for 1 sys_atf_step record\(s\)/);
  assert.deepEqual(unread.data.excluded.empty_children, [{ table: 'sys_variable_value', parentTable: 'sys_atf_step', parents: 1 }]);
});

test('a single-file .js record name never collides with another record folder', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsn-app-slug-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const plan = planProjectFiles({
    app: { name: 'Loans', scope: 'x_1234_my_app', sys_id: APP_SYS_ID, version: '1.0.0' },
    records: [
      { sys_id: '1'.repeat(32), table: 'sys_ui_policy', fields: { short_description: 'Same' }, code: { script_true: 'function onShow() {}' } },
      { sys_id: '2'.repeat(32), table: 'sys_ui_policy', fields: { short_description: 'Same.js' }, code: { script_true: 'g_form.hide();' } },
    ],
  });
  assert.deepEqual([...plan.files.keys()].sort(), [
    'records/sys_ui_policy/Same.js',
    `records/sys_ui_policy/Same.js-${'2'.repeat(8)}/index.js`,
    `records/sys_ui_policy/Same.js-${'2'.repeat(8)}/script_true.js`,
  ]);
  applyProjectPlan(dir, plan, { force: true });
  assert.deepEqual(readAppProject(dir).records.map(record => record.sys_id).sort(), ['1'.repeat(32), '2'.repeat(32)]);
});

test('an unknown backend is refused explicitly, never silently downgraded to update-set', (t) => {
  // `package` is implemented (cli/test/app-build-package.test.js); a backend
  // this build does not know must still fail as a usage error, not fall back to
  // the update-set writer.
  const root = writeAppProject(t, happyProjectSpec());
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsn-app-package-'));
  t.after(() => fs.rmSync(outDir, { recursive: true, force: true }));
  const out = path.join(outDir, 'app.xml');

  for (const backend of ['bundle', 'zip']) {
    const run = spawnSync(process.execPath, [CLI, 'app', 'build', '--dir', root, '--out', out,
      '--backend', backend], { encoding: 'utf8', timeout: 30000, env: cliEnv(root) });
    assert.equal(run.status, 2, run.stderr);
    // A piped run renders usage failures as the machine envelope on stdout,
    // where the quotes around the name are JSON-escaped.
    const output = `${run.stdout}${run.stderr}`;
    assert.match(output, /Unknown backend/, output);
    assert.ok(output.includes(backend), `${backend} is named in the refusal: ${output}`);
    assert.match(output, /Supported: update-set, package/, output);
    assert.equal(fs.existsSync(out), false);
  }
});

test('jsn app build is registered local-only, and a deploy uploads only a scope the instance may author', async (t) => {
  const { buildCLI } = await import('../src/cli.js');
  const { collectCapabilities, noInstanceCommands, mutationPaths } = await import('../src/capabilities.js');
  const { isMutationCommand } = await import('../src/mutations.js');
  buildCLI([]);

  const app = collectCapabilities().get('app');
  // Building is local-only; deploying and uninstalling are mutations.
  assert.equal(app.noInstance, true);
  assert.deepEqual(app.mutationSubcommands, ['deploy', 'uninstall']);
  assert.ok(noInstanceCommands().has('app'));
  assert.deepEqual(mutationPaths().filter(pattern => pattern[0] === 'app'), [['app', 'deploy'], ['app', 'uninstall']]);
  assert.equal(isMutationCommand({ _: ['app', 'build'] }), false);
  // `remove` writes a local tombstone and deletes a local file; no instance is
  // contacted, so a read-only profile can run it and it is not a mutation path.
  assert.equal(isMutationCommand({ _: ['app', 'remove'], target: 'sys_script_include/x' }), false);
  assert.equal(isMutationCommand({ _: ['app', 'add'], table: 'sys_script_include' }), false);
  assert.equal(isMutationCommand({ _: ['app', 'deploy'] }), true);

  // The instance's own code is 111. x_1_demo installs only where the vendor codes the instance may author name "1".
  const { deployAppPackage } = await import('../src/app-deploy.js');
  const project = buildFixtureProject(t);
  const schema = { tables: Object.fromEntries(project.records.map(record => [record.table,
    Object.fromEntries([...Object.keys(record.fields), ...Object.keys(record.code ?? {})].map(column => [column, { type: 'string' }]))])) };
  const deploy = async ({ companyKeys, rows, prefix = 'x_111_' } = {}) => {
    const requests = [];
    const sdk = {
      baseURL: 'https://test.service-now.com',
      _warmSession: async () => '',
      list: async (table) => {
        if (table !== 'sys_properties') return [];
        if (companyKeys === null) throw new Error('403');
        if (rows !== undefined) return rows;
        return [{ name: 'sn_appauthor.all_company_keys', value: companyKeys }];
      },
      rawRequest: async (url, { method }) => {
        requests.push(`${method} ${url}`);
        if (url.endsWith('/vendorprefix')) return JSON.stringify({ result: prefix });
        return method === 'GET' ? '<form action="/sys_upload.do"><input name="sysparm_ck" value="token"><input name="attachFile"></form>' : '';
      },
    };
    const error = await deployAppPackage({ sdk, project, built: { zip: Buffer.from('zip') }, schema }).catch(thrown => thrown);
    return { error: error.message, uploads: requests.slice(1), upload: requests.find(request => request.startsWith('POST')) };
  };
  // The property is a literal comma-separated list such as "111,ent"; missing,
  // unreadable and malformed answers authorize nothing.
  const refused = [
    ['an unlisted code', { companyKeys: '111,11' }],
    ['a whitespace-padded token', { companyKeys: '111, 1' }],
    ['an empty value', { companyKeys: '' }],
    ['a non-string value', { companyKeys: 1 }],
    ['a missing property', { rows: [] }],
    ['an unreadable property', { companyKeys: null }],
    ['a malformed response envelope', { rows: { result: [{ name: 'sn_appauthor.all_company_keys', value: '1' }] } }],
  ];
  for (const [label, input] of refused) {
    const { error, uploads } = await deploy(input);
    assert.match(error, /uses vendor prefix "1".*"1" is not among the vendor codes read from sn_appauthor\.all_company_keys/, label);
    assert.deepEqual(uploads, [], `${label}: a refused scope never reaches the upload form`);
  }
  // The platform registers scopes under its own code only, so a listed scope uploads without asking for that.
  assert.match((await deploy({ companyKeys: '111,1' })).upload, /sn_appclient_upload_processor\.do\?(?!.*sysparm_register_scope)/);
  assert.match((await deploy({ companyKeys: '1', prefix: 'x_1_' })).upload, /sn_appclient_upload_processor\.do\?.*sysparm_register_scope=true/);
});

test('the set identity follows the content, so a changed build is a new set', (t) => {
  const project = buildFixtureProject(t);
  const first = buildUpdateSetDocument(project, { now: NOW });
  const same = buildUpdateSetDocument(project, { now: NOW });
  assert.equal(same.set.sys_id, first.set.sys_id, 'an unchanged rebuild keeps its id');
  assert.deepEqual(same.members.map(member => member.fields.sys_id), first.members.map(member => member.fields.sys_id));

  // Importing the same id answers `already_loaded`, so a changed script under
  // an unchanged id would leave the target holding the old payload.
  const edited = {
    ...project,
    records: project.records.map(record => ({
      ...record,
      code: Object.fromEntries(Object.entries(record.code).map(([name, entry]) => [name, { ...entry, text: `${entry.text}\n// edited` }])),
    })),
  };
  const changed = buildUpdateSetDocument(edited, { now: NOW });
  assert.notEqual(changed.set.sys_id, first.set.sys_id);
  assert.notEqual(changed.members[0].fields.sys_id, first.members[0].fields.sys_id);
});

// ── committed tombstones (#763) ──────────────────────────────────────────
//
// The update-set backend ships deletes rather than refusing tombstoned
// projects: the importer's inspector accepts DELETE at both the member and the
// payload level, and `record-xml.js` already verifies a DELETE by absence, so
// the promotion path is the one that understands this artifact.

const GONE_SYS_ID = 'c'.repeat(32);

test('a tombstone becomes one DELETE member after every live record', (t) => {
  const root = writeAppProject(t, happyProjectSpec({
    tombstones: {
      'sys_script_include/laptop-utils': tombstoneMetadata({ sys_id: GONE_SYS_ID, name: 'LaptopUtils' }),
    },
  }));
  const project = readAppProject(root);
  const { document, inspection, xml } = buildAppUpdateSet(project, { now: NOW });

  assert.deepEqual(inspection.members.map(member => member.action),
    ['INSERT_OR_UPDATE', 'INSERT_OR_UPDATE', 'DELETE'],
    'the deletes follow the records they may reference');
  assert.equal(inspection.count, 3);

  const member = document.members.at(-1).fields;
  assert.equal(member.action, 'DELETE');
  assert.equal(member.name, `sys_script_include_${GONE_SYS_ID}`);
  assert.equal(member.target_name, `sys_script_include_${GONE_SYS_ID}`);
  assert.equal(member.payload, '<record_update table="sys_script_include">'
    + `<sys_script_include action="DELETE"><sys_id>${GONE_SYS_ID}</sys_id></sys_script_include>`
    + '</record_update>');

  // The inspector parses the payload too, so the DELETE row is visible to the
  // importer that would apply it — and it agreed with the member or threw.
  assert.deepEqual(inspection.payload_operations.find(operation => operation.action === 'DELETE'),
    { table: 'sys_script_include', action: 'DELETE', count: 1 });
  assert.deepEqual(inspection.summary.find(row => row.action === 'DELETE'),
    { table: 'sys_script_include', action: 'DELETE', count: 1 });
  assert.ok(xml.includes('<action>DELETE</action>'));
});

test('adding a tombstone changes the set identity so the delete cannot be "already loaded"', (t) => {
  const plain = buildFixtureProject(t);
  const withDelete = readAppProject(writeAppProject(t, happyProjectSpec({
    tombstones: {
      'sys_script_include/laptop-utils': tombstoneMetadata({ sys_id: GONE_SYS_ID, name: 'LaptopUtils' }),
    },
  })));

  const before = buildUpdateSetDocument(plain, { now: NOW });
  const after = buildUpdateSetDocument(withDelete, { now: NOW });
  assert.notEqual(after.set.sys_id, before.set.sys_id,
    'a project that gained a delete is a different set, not a rebuild of the old one');
  assert.notEqual(after.set.remote_sys_id, before.set.remote_sys_id);
});
// ── query-scoped child cleanup (issue #1098) ─────────────────────────────
//
// The rehearsal below applies each generated envelope the way the platform
// does: members in document order, each payload element in order, and a
// delete_multiple element removes every row of its table whose fields satisfy
// the query. The platform behavior itself was verified live on dev506821; this
// test pins the artifact's semantics and ordering. The two cases below
// (a cleanup anchored below a snapshot, two grouped owners with their own
// cleanups) change only which anchor identities are resolved and which member
// dependencies are drawn: the emitted element, its query and its position
// inside the owner's payload are unchanged, so they need no new live run and
// no new live result is claimed for them.

/**
 * Every record/instruction element in one payload, in document (pre-)order.
 *
 * A payload nests: a Flow action holds its steps, and a step holds its variable
 * values. The platform applies those elements in document order, so the reader
 * has to keep the nesting rather than flatten it or treat a child record as a
 * field of its parent.
 */
function payloadOperations(payload) {
  const parser = new SaxesParser();
  const operations = [];
  const stack = [];
  const openOperation = () => [...stack].reverse().find(frame => frame.kind === 'operation');
  parser.on('opentag', (tag) => {
    if (tag.attributes && Object.hasOwn(tag.attributes, 'action')) {
      const operation = {
        table: tag.name,
        action: tag.attributes.action,
        query: tag.attributes.query || '',
        fields: {},
      };
      operations.push(operation);
      stack.push({ kind: 'operation', operation });
      return;
    }
    const parent = openOperation();
    if (parent) parent.operation.fields[tag.name] = '';
    stack.push({ kind: 'field', name: tag.name });
  });
  const append = (value) => {
    const top = stack[stack.length - 1];
    if (top?.kind !== 'field') return;
    const parent = openOperation();
    if (parent) parent.operation.fields[top.name] += value;
  };
  parser.on('text', append);
  parser.on('cdata', append);
  parser.on('closetag', () => stack.pop());
  parser.write(payload).close();
  return operations;
}

function applyEnvelope(xml, state) {
  const termMatch = (row, query) => query.split('^').every((term) => {
    if (term.startsWith('sys_idNOT IN')) return !term.slice('sys_idNOT IN'.length).split(',').includes(row.fields.sys_id);
    const equals = term.indexOf('=');
    return String(row.fields?.[term.slice(0, equals)] ?? '') === term.slice(equals + 1);
  });
  const apply = (operation) => {
    if (operation.action === 'delete_multiple') {
      for (const [key, row] of [...state]) {
        if (row.table === operation.table && termMatch(row, operation.query)) state.delete(key);
      }
      return;
    }
    const key = `${operation.table}/${operation.fields.sys_id}`;
    if (operation.action === 'DELETE') state.delete(key);
    else state.set(key, { table: operation.table, fields: operation.fields });
  };
  for (const member of readEnvelope(xml).members) {
    for (const operation of payloadOperations(member.fields.payload)) apply(operation);
  }
}

/** A Now SDK project as `now-sdk build` leaves it: now.config.json and dist/app/update/*.xml. */
function writeSdkBuild(t, files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'jsn-sdk-build-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const update = path.join(root, 'sdk', 'dist', 'app', 'update');
  fs.mkdirSync(update, { recursive: true });
  fs.writeFileSync(path.join(root, 'sdk', 'now.config.json'),
    JSON.stringify({ scope: 'x_test_app', scopeId: APP_SYS_ID, name: 'Test App' }));
  for (const [name, elements] of Object.entries(files)) {
    fs.writeFileSync(path.join(update, `${name}.xml`),
      `<?xml version="1.0" encoding="UTF-8"?><record_update table="${name}">${elements.join('')}</record_update>`);
  }
  return { sdk: path.join(root, 'sdk'), out: path.join(root, 'out') };
}

const sdkRow = (table, sysId, fields = {}, action = 'INSERT_OR_UPDATE') => `<${table} action="${action}"><sys_id>${sysId}</sys_id>`
  + `${Object.entries(fields).map(([name, value]) => `<${name}>${escapeXmlText(value)}</${name}>`).join('')}</${table}>`;
const sdkClear = (table, query) => `<${table} action="delete_multiple" query="${query}"/>`;
const runApp = (project, args) => spawnSync(process.execPath, [CLI, 'app', ...args, '--json'], {
  encoding: 'utf8', timeout: 30000, env: cliEnv(path.dirname(project.out)),
});

test('an upgrade removes only the children source dropped, for a hand-written project and for a converted Now SDK flow build', (t) => {
  const STEP = 'c'.repeat(32);
  const CHILD_A = 'a'.repeat(32);
  const CHILD_B = 'b'.repeat(32);
  const OTHER_PARENT = 'd'.repeat(32);
  const OTHER_CHILD = 'e'.repeat(32);
  const query = `document_key=${STEP}`;
  const cleanup = {
    table: 'sys_variable_value',
    cleanup: true,
    query,
    anchor_table: 'sys_atf_step',
    anchor_sys_id: STEP,
  };
  const projectFor = (children) => readAppProject(writeAppProject(t, {
    records: {
      'sys_atf_step/step': { sys_id: STEP, table: 'sys_atf_step', fields: { order: '1' } },
      ...children,
    },
    raw: { [cleanupFile('sys_variable_value', query)]: `${JSON.stringify(cleanup, null, 2)}\n` },
  }));

  const v1 = buildAppUpdateSet(projectFor({
    'sys_variable_value/a': { sys_id: CHILD_A, table: 'sys_variable_value', fields: { document: 'sys_atf_step', document_key: STEP, value: 'keep' } },
    'sys_variable_value/b': { sys_id: CHILD_B, table: 'sys_variable_value', fields: { document: 'sys_atf_step', document_key: STEP, value: 'remove' } },
  }), { now: NOW });
  assert.deepEqual(v1.inspection.payload_operations, [
    { table: 'sys_variable_value', action: 'delete_multiple', count: 1 },
    { table: 'sys_atf_step', action: 'INSERT_OR_UPDATE', count: 1 },
    { table: 'sys_variable_value', action: 'INSERT_OR_UPDATE', count: 2 },
  ]);

  const state = new Map([
    [`sys_atf_step/${OTHER_PARENT}`, { table: 'sys_atf_step', fields: { sys_id: OTHER_PARENT, order: '2' } }],
    [`sys_variable_value/${OTHER_CHILD}`, {
      table: 'sys_variable_value', fields: { sys_id: OTHER_CHILD, document: 'sys_atf_step', document_key: OTHER_PARENT, value: 'unrelated' },
    }],
  ]);
  applyEnvelope(v1.xml, state);
  assert.equal(state.get(`sys_variable_value/${CHILD_A}`).fields.value, 'keep');
  assert.equal(state.get(`sys_variable_value/${CHILD_B}`).fields.value, 'remove');

  // Version two: the source dropped child B. The build emits the cleanup and
  // the retained child only.
  const v2 = buildAppUpdateSet(projectFor({
    'sys_variable_value/a': { sys_id: CHILD_A, table: 'sys_variable_value', fields: { document: 'sys_atf_step', document_key: STEP, value: 'keep' } },
  }), { now: NOW });
  applyEnvelope(v2.xml, state);

  assert.ok(state.has(`sys_atf_step/${STEP}`), 'the anchor survives');
  assert.equal(state.get(`sys_variable_value/${CHILD_A}`).fields.value, 'keep');
  assert.ok(!state.has(`sys_variable_value/${CHILD_B}`), 'the removed child is gone');
  assert.ok(state.has(`sys_atf_step/${OTHER_PARENT}`), 'an unrelated parent is untouched');
  assert.equal(state.get(`sys_variable_value/${OTHER_CHILD}`).fields.value, 'unrelated');
  assert.equal(state.size, 4);

  // The clears a Now SDK build writes for a flow, its parts and a deleted step.
  {
    const id = character => character.repeat(32);
    const [FLOW, ACTION, STEP, GONE_STEP, KEPT, DROPPED, OTHER, INPUT, RULES] = ['1', '2', '3', '4', '5', '6', '7', '8', '9'].map(id);
    const OFFERS = '\uFEFFconst Offers = { note: "A & B <tag> ]]>" };\r\nmodule.exports = Offers;\r\n';
    const CHILD = id('a2').slice(32);
    const PLAIN = id('af').slice(32);
    const CHILD_SCRIPT = 'stepResult.setOutputMessage(2);\r\n';
    const PLAIN_VALUE = 'plain step output';
    const [CHOICE, SNAPSHOT, FLOW_CHOICE] = ['12', '13', '14'].map(pair => pair.repeat(16));
    const project = writeSdkBuild(t, {
      // The flow names the parts it still has, so the clear leaves them alone.
      sys_hub_flow: [
        sdkClear('sys_hub_action_instance_v2', `flow=${FLOW}^sys_idNOT IN${KEPT}`),
        sdkRow('sys_hub_flow', FLOW, { name: 'Flow' }),
        sdkRow('sys_hub_flow_snapshot', SNAPSHOT, { parent_flow: FLOW, name: 'Flow' }),
        `<sys_choice field="f" table="var__m_sys_hub_flow_input_${SNAPSHOT}">${sdkRow('sys_choice', FLOW_CHOICE, { name: `var__m_sys_hub_flow_input_${SNAPSHOT}`, element: 'f', value: 'approved' })}</sys_choice>`,
        sdkClear('sys_element_mapping', `id=${KEPT}`),
        sdkClear('sys_hub_alias_mapping', `source_id=${KEPT}`),
        sdkRow('sys_hub_action_instance_v2', KEPT, { flow: FLOW, order: '1' }),
      ],
      // A removed step's values are cleared in the file that deletes it.
      sys_hub_action_type_definition: [
        sdkRow('sys_hub_action_type_definition', ACTION, { name: 'Action' }),
        sdkRow('sys_hub_step_instance', STEP, { action: ACTION, label: 'Step' }),
        // A grouped child has no code key, so its script stays in its fields.
        sdkRow('sys_variable_value', CHILD, { document_key: STEP, variable: '989d9e235324220002c6435723dc3484', value: CHILD_SCRIPT }),
        sdkRow('sys_documentation', id('a'), { name: `var__m_sys_hub_action_input_${ACTION}`, label: 'Input' }),
        sdkClear('sys_variable_value', `document_key=${GONE_STEP}`),
        sdkRow('sys_hub_step_instance', GONE_STEP, {}, 'DELETE'),
        // SDK 4.15.0: an input's default, a step's extended inputs and the action's error rules.
        sdkRow('sys_hub_action_input', INPUT, { model: ACTION, element: 'd' }),
        `<sys_choice field="d" table="var__m_sys_hub_action_input_${ACTION}">${sdkRow('sys_choice', CHOICE, { name: `var__m_sys_hub_action_input_${ACTION}`, element: 'd', value: 'approved' })}</sys_choice>`,
        sdkClear('sys_variable_value', `variable=${INPUT}`),
        sdkClear('sys_hub_step_ext_input', `model_id=${STEP}^sys_idNOT IN${KEPT}`),
        sdkClear('sys_hub_input_scripts', `instance=${STEP}^sys_idNOT IN${KEPT}`),
        sdkClear('sys_hub_action_status_metadata', `action_type_id=${ACTION}^sys_idNOT IN${RULES}`),
        sdkRow('sys_hub_action_status_metadata', RULES, { action_type_id: ACTION }),
        sdkClear('sys_hub_status_condition', `action_status_metadata_id=${RULES}`),
      ],
      // Script in a column that is not called `script`: a file with one declaration, and one with none.
      sys_module: [sdkRow('sys_module', id('ab').slice(32), { path: 'src/offers.js', content: OFFERS })],
      sys_variable_value: [sdkRow('sys_variable_value', id('ad').slice(32), {
        document: 'sys_atf_step', variable: '989d9e235324220002c6435723dc3484', value: 'stepResult.setOutputMessage(1);',
      }),
      // A foreign variable value is data, not a script.
      sdkRow('sys_variable_value', PLAIN, { document: 'sys_atf_step', variable: '11111111111111111111111111111111', value: PLAIN_VALUE })],
      sys_ui_policy: [sdkRow('sys_ui_policy', id('ac').slice(32), { short_description: 'Hide', script_true: 'g_form.setDisplay(1);' })],
      // The SDK makes up an id for a parent table it does not ship; the name beside it is what resolves.
      sys_db_object: [
        sdkRow('sys_db_object', id('89').slice(32), { name: 'x_test_app_order', super_class: OTHER }).replace('<super_class>', '<super_class name="task">'),
        sdkRow('sys_db_object', id('98').slice(32), { name: 'x_test_app_line', super_class: id('89').slice(32) }).replace('<super_class>', '<super_class name="x_test_app_order">'),
      ],
    });

    // Demo data stays demo data when its script is the file.
    const DEMO = id('ae').slice(32);
    fs.mkdirSync(path.join(project.sdk, 'dist', 'app', 'unload.demo'));
    fs.writeFileSync(path.join(project.sdk, 'dist', 'app', 'unload.demo', 'demo.xml'),
      `<record_update>${sdkRow('sys_script_client', DEMO, { name: 'Demo', script: 'function onLoad() {}' })}</record_update>`);

    // The SDK declares an index only here, beside the columns; document_id is the parent table's, so it has no column row.
    // The platform makes the indexes on buyer and code itself, and never writes a record sent for them. It makes a plain one on seller.
    const dictionary = path.join(project.sdk, 'dist', 'app', 'dictionary');
    fs.mkdirSync(dictionary);
    fs.writeFileSync(path.join(dictionary, 'x_test_app_order.xml'), '<?xml version="1.0"?><database><element name="x_test_app_order" type="collection" extends="task">'
      + '<element name="sku" type="string"/><element name="buyer" type="reference"/><element name="seller" type="reference"/><element name="code" type="string" unique="true"/>'
      + '<index name="buyer" unique="false"><element name="buyer"/></index><index name="code" unique="true"><element name="code"/></index>'
      + '<index name="seller" unique="true"><element name="seller"/></index><index name="sku_doc" unique="true"><element name="sku"/><element name="document_id"/></index>'
      + '<index name="sku_only" unique="false"><element name="sku"/></index></element></database>');

    const converted = runApp(project, ['convert', project.sdk, '--out', project.out]);
    assert.equal(converted.status, 0, converted.stderr);
    assert.deepEqual(JSON.parse(converted.stdout).data.skipped.map(({ name, reason }) => [name, reason]),
      ['buyer', 'code'].map(column => [`x_test_app_order.${column}`, 'an index the platform makes itself']));
    assert.deepEqual(readAppProject(project.out).records.filter(record => record.install).map(record => [record.table, record.install]), [['sys_script_client', 'demo']]);
    const scripts = readAppProject(project.out).records.flatMap(({ table, slug, code }) => (
      Object.entries(code).map(([field, script]) => [`${table}.${field}`, script.path.replace(`records/${table}/${slug}`, '<record>'), script.text])));
    assert.deepEqual(scripts, [
      ['sys_module.content', '<record>.js', OFFERS],
      ['sys_script_client.script', '<record>.js', 'function onLoad() {}'],
      ['sys_ui_policy.script_true', './script_true.js', 'g_form.setDisplay(1);'],
      ['sys_variable_value.value', './value.js', 'stepResult.setOutputMessage(1);'],
    ]);
    const convertedProject = readAppProject(project.out);
    const convertedAction = convertedProject.records.find(record => record.sys_id === ACTION);
    const childStep = convertedAction.children.find(child => child.sys_id === STEP);
    const childScript = childStep.children.find(child => child.sys_id === CHILD);
    assert.equal(childScript.fields.value, CHILD_SCRIPT);
    assert.deepEqual(Object.keys(childScript.code), []);
    assert.equal(convertedProject.records.some(record => record.sys_id === CHILD), false);
    assert.equal(fs.existsSync(path.join(project.out, 'records', 'sys_variable_value', CHILD)), false);
    assert.equal(convertedProject.records.find(record => record.sys_id === PLAIN).fields.value, PLAIN_VALUE);
    assert.deepEqual(Object.keys(convertedProject.records.find(record => record.sys_id === PLAIN).code), []);
    const artifact = path.join(path.dirname(project.out), 'app.xml');
    const built = runApp(project, ['build', '--dir', project.out, '--out', artifact]);
    assert.equal(built.status, 0, built.stderr);
    const indexes = readAppProject(project.out).records.filter(record => record.table === 'sys_index');
    const index = (columns, unique) => ({
      col_name_string: columns, index_col_name: columns, logical_table_name: 'x_test_app_order', table: 'x_test_app_order', unique_index: unique,
    });
    assert.deepEqual(indexes.map(record => record.fields), [index('seller', 'true'), index('sku,document_id', 'true'), index('sku', 'false')]);
    assert.deepEqual(fs.readdirSync(path.join(project.out, 'records', 'sys_index')).map(name => path.parse(name).name),
      ['x_test_app_order.seller', 'x_test_app_order.sku-document_id', 'x_test_app_order.sku']);
    const parents = [...fs.readFileSync(artifact, 'utf8').matchAll(/&lt;super_class.*?\/super_class&gt;/g)].map(match => match[0]);
    assert.deepEqual(parents.sort(), [
      '&lt;super_class name="task"&gt;task&lt;/super_class&gt;',
      `&lt;super_class&gt;${id('89').slice(32)}&lt;/super_class&gt;`,
    ]);

    const row = (table, sysId, fields) => [`${table}/${sysId}`, { table, fields: { sys_id: sysId, ...fields } }];
    const state = new Map([
      row('sys_hub_action_instance_v2', KEPT, { flow: FLOW }),
      row('sys_hub_action_instance_v2', DROPPED, { flow: FLOW }),
      row('sys_hub_action_instance_v2', OTHER, { flow: OTHER }),
      row('sys_element_mapping', id('b'), { id: KEPT }),
      row('sys_element_mapping', id('c'), { id: OTHER }),
      row('sys_hub_alias_mapping', id('d'), { source_id: KEPT }),
      row('sys_hub_alias_mapping', id('e'), { source_id: OTHER }),
      row('sys_hub_step_instance', GONE_STEP, { action: ACTION }),
      row('sys_variable_value', id('f'), { document_key: GONE_STEP }),
      row('sys_variable_value', id('0'), { document_key: OTHER }),
      row('sys_variable_value', DROPPED, { document_key: OTHER, variable: INPUT }),
      ...[[KEPT, STEP], [DROPPED, STEP], [OTHER, OTHER]].map(([sysId, parent]) => row('sys_hub_step_ext_input', sysId, { model_id: parent })),
      ...[[KEPT, STEP], [DROPPED, STEP], [OTHER, OTHER]].map(([sysId, parent]) => row('sys_hub_input_scripts', sysId, { instance: parent })),
      ...[[DROPPED, ACTION], [OTHER, OTHER]].map(([sysId, parent]) => row('sys_hub_action_status_metadata', sysId, { action_type_id: parent })),
      ...[[DROPPED, RULES], [OTHER, OTHER]].map(([sysId, parent]) => row('sys_hub_status_condition', sysId, { action_status_metadata_id: parent })),
    ]);
    const envelope = fs.readFileSync(artifact, 'utf8');
    // The platform drops the choices of an input whose action loads after them, so they travel in the action's own update.
    assert.deepEqual([...envelope.matchAll(/<target_name>([^<]*)<\/target_name>/g)].map(match => match[1]).filter(name => /choice/.test(name)), []);
    // A choice bare beside its input is dropped too; the platform keeps it inside the list element the SDK writes.
    const payloads = readEnvelope(envelope).members.map(member => member.fields.payload);
    const { records } = readAppProject(project.out);
    const appIdentity = { scope: 'x_test_app', sys_id: APP_SYS_ID };
    for (const [owner, table, field, choice] of [[ACTION, `var__m_sys_hub_action_input_${ACTION}`, 'd', CHOICE], [FLOW, `var__m_sys_hub_flow_input_${SNAPSHOT}`, 'f', FLOW_CHOICE]]) {
      const list = new RegExp(`<sys_choice field="${field}" table="${table}">\\s*<sys_choice action="INSERT_OR_UPDATE"[^>]*>\\s*<sys_id>${choice}<`);
      assert.match(payloads.find(payload => payload.includes(`<sys_id>${owner}<`)), list);
      const ownerXml = buildRecordXml(records.find(record => record.sys_id === owner), appIdentity);
      assert.match(ownerXml, list);
      const listXml = ownerXml.slice(ownerXml.indexOf(`<sys_choice field="${field}"`));
      assert.doesNotMatch(listXml, /<sys_scope|<sys_update_name/, 'a choice row is not an application file');
    }
    // A standalone snapshot is its own document; its choices must not repeat in the action's.
    const STANDALONE_SNAPSHOT = 'ab'.repeat(16), STANDALONE_CHOICE = 'cd'.repeat(16);
    const actionRecord = records.find(record => record.sys_id === ACTION);
    const withStandaloneSnapshot = {
      ...actionRecord,
      children: [...(actionRecord.children ?? []), {
        sys_id: STANDALONE_SNAPSHOT, table: 'sys_hub_action_type_snapshot', fields: { parent_action: ACTION },
        children: [{
          sys_id: STANDALONE_CHOICE, table: 'sys_choice',
          fields: { name: `var__m_sys_hub_action_input_${STANDALONE_SNAPSHOT}`, element: 'd', value: 'standalone' },
        }],
      }],
    };
    assert.doesNotMatch(buildRecordXml(withStandaloneSnapshot, appIdentity), new RegExp(STANDALONE_CHOICE));
    applyEnvelope(envelope, state);
    assert.equal(state.get(`sys_module/${id('ab').slice(32)}`).fields.content, OFFERS);
    assert.equal(state.get(`sys_variable_value/${CHILD}`).fields.value, CHILD_SCRIPT);
    assert.equal(state.get(`sys_variable_value/${PLAIN}`).fields.value, PLAIN_VALUE);
    assert.deepEqual([...state.keys()].sort(), [
      ...indexes.map(record => `sys_index/${record.sys_id}`),
      `sys_choice/${CHOICE}`,
      `sys_choice/${FLOW_CHOICE}`,
      `sys_db_object/${id('89').slice(32)}`,
      `sys_db_object/${id('98').slice(32)}`,
      `sys_documentation/${id('a')}`,
      `sys_element_mapping/${id('c')}`,
      `sys_hub_action_instance_v2/${KEPT}`,
      `sys_hub_action_instance_v2/${OTHER}`,
      `sys_hub_action_status_metadata/${RULES}`,
      `sys_hub_action_status_metadata/${OTHER}`,
      `sys_hub_action_input/${INPUT}`,
      `sys_hub_action_type_definition/${ACTION}`,
      `sys_hub_alias_mapping/${id('e')}`,
      `sys_hub_flow/${FLOW}`,
      `sys_hub_flow_snapshot/${SNAPSHOT}`,
      `sys_hub_input_scripts/${KEPT}`,
      `sys_hub_input_scripts/${OTHER}`,
      `sys_hub_status_condition/${OTHER}`,
      `sys_hub_step_ext_input/${KEPT}`,
      `sys_hub_step_ext_input/${OTHER}`,
      `sys_hub_step_instance/${STEP}`,
      `sys_module/${id('ab').slice(32)}`,
      `sys_script_client/${DEMO}`,
      `sys_ui_policy/${id('ac').slice(32)}`,
      `sys_variable_value/${CHILD}`,
      `sys_variable_value/${PLAIN}`,
      `sys_variable_value/${id('0')}`,
      `sys_variable_value/${id('ad').slice(32)}`,
    ].sort());
  }
});

test('convert and pull keep a server script once, in its module, and every record made from it names that file', (t) => {
  const MODULE = 'x_demo-0.0.1-src-server-';
  const LOANS = 'function dueDate() { return 1; }\nexport { dueDate };\n';
  const [HIDE, SHOW, SAME, TWIN] = ['hide', 'show', 'same', 'twin'].map(name => `function ${name}() {}\n`);
  const include = (n, name, script) => sdkRow('sys_script_include', n.repeat(16), { name, script });
  const project = writeSdkBuild(t, {
    sys_module: [['a1', 'loans', LOANS], ['a2', 'hide', HIDE], ['a3', 'alone', 'function alone() {}\n'], ['a4', 'twin-a', TWIN], ['a5', 'twin-b', TWIN]]
      .map(([n, file, content]) => sdkRow('sys_module', n.repeat(16), { path: `src/${file}.js`, sys_name: `${MODULE}${file}.js`, content })),
    sys_script_include: [include('b1', 'Loans', LOANS), include('b2', 'SameA', SAME), include('b3', 'SameB', SAME), include('b4', 'Twin', TWIN)],
    // Written ahead of sys_module; then two parents grouped with an action, one with a script of its own as well.
    sc_cat_item_producer: [sdkRow('sc_cat_item_producer', 'c1'.repeat(16), { name: 'Loan', script: LOANS })],
    sys_ui_policy: [sdkRow('sys_ui_policy', 'd1'.repeat(16), { short_description: 'Hide', script_true: HIDE, script_false: SHOW }),
      sdkRow('sys_ui_policy', 'e1'.repeat(16), { short_description: 'Only', script_true: HIDE })],
    sys_ui_policy_action: [['d1', 'd2'], ['e1', 'e2']]
      .map(([policy, n]) => sdkRow('sys_ui_policy_action', n.repeat(16), { ui_policy: policy.repeat(16), field: 'state' })),
  });
  const read = () => Object.fromEntries(readAppProject(project.out).records.flatMap(({ table, slug, code }) => (
    Object.entries(code).map(([field, script]) => [`${table}/${slug}.${field}`, [script.path, script.text]]))));
  const converted = runApp(project, ['convert', project.sdk, '--out', project.out]);
  assert.equal(converted.status, 0, converted.stderr);
  const [loansFile, hideFile] = ['loans', 'hide'].map(name => `records/sys_module/${MODULE}${name}.js/content.js`);
  const first = read();
  assert.deepEqual(first, {
    'sc_cat_item_producer/Loan.script': [loansFile, LOANS],
    [`sys_module/${MODULE}alone.js.content`]: [`records/sys_module/${MODULE}alone.js.js`, 'function alone() {}\n'],
    [`sys_module/${MODULE}hide.js.content`]: ['./content.js', HIDE],
    [`sys_module/${MODULE}loans.js.content`]: ['./content.js', LOANS],
    // Equal text that no module holds, or that two modules hold, stays with each record.
    [`sys_module/${MODULE}twin-a.js.content`]: [`records/sys_module/${MODULE}twin-a.js.js`, TWIN],
    [`sys_module/${MODULE}twin-b.js.content`]: [`records/sys_module/${MODULE}twin-b.js.js`, TWIN],
    'sys_script_include/Loans.script': [loansFile, LOANS],
    'sys_script_include/SameA.script': ['records/sys_script_include/SameA.js', SAME],
    'sys_script_include/SameB.script': ['records/sys_script_include/SameB.js', SAME],
    'sys_script_include/Twin.script': ['records/sys_script_include/Twin.js', TWIN],
    'sys_ui_policy/Hide.script_false': ['./script_false.js', SHOW],
    'sys_ui_policy/Hide.script_true': [hideFile, HIDE],
    'sys_ui_policy/Only.script_true': [hideFile, HIDE],
  });

  // One edit reaches every record the script travels in.
  const edited = LOANS.replace('return 1', 'return 2');
  fs.writeFileSync(path.join(project.out, loansFile), edited);
  const artifact = path.join(path.dirname(project.out), 'app.xml');
  assert.equal(runApp(project, ['build', '--dir', project.out, '--out', artifact]).status, 0);
  const built = readEnvelope(fs.readFileSync(artifact, 'utf8')).members.map(member => payloadFields(member.fields.payload));
  const sent = (n, field) => built.find(fields => fields.sys_id === n.repeat(16))[field];
  assert.deepEqual([sent('a1', 'content'), sent('b1', 'script'), sent('c1', 'script'), sent('b2', 'script')], [edited, edited, edited, SAME]);
  fs.writeFileSync(path.join(project.out, loansFile), LOANS);

  // A pull of the same records writes nothing, and a project from before this layout moves to it without a local edit.
  const { app, records } = planFluentConversion({ dir: project.sdk });
  const pull = (rows = records, options = {}) => applyProjectPlan(project.out,
    planProjectFiles({ app, records: rows }, { grouping: readProjectGrouping(project.out) }), options);
  const idle = pull();
  assert.deepEqual([idle.written, idle.removed], [[], []]);
  fs.rmSync(path.join(project.out, 'records/sys_script_include/Loans.js'));
  fs.writeFileSync(path.join(project.out, 'records/sys_script_include/Loans.js'), singleFileRecord(LOANS,
    { sys_id: 'b1'.repeat(16), table: 'sys_script_include', fields: { name: 'Loans' }, script: sym('dueDate') }));
  assert.equal(pull().migrated, true);
  assert.deepEqual(read(), first);

  // Once the instance's two copies differ they are two scripts, and the pull does not overwrite either quietly.
  const drifted = records.map(record => (record.sys_id === 'b1'.repeat(16) ? { ...record, code: { script: edited } } : record));
  assert.throws(() => pull(drifted), { code: 'local_edits' });
  assert.deepEqual(read(), first);
  pull(drifted, { force: true });
  assert.deepEqual([read()['sys_script_include/Loans.script'], read()[`sys_module/${MODULE}loans.js.content`]],
    [['records/sys_script_include/Loans.js', edited], ['./content.js', LOANS]]);

  // A parent grouped by hand keeps the place its author chose: the module's file, one under code/, or its own body.
  const grouped = path.join(project.out, 'records/sys_ui_policy/Only');
  const children = [{ sys_id: 'e2'.repeat(16), table: 'sys_ui_policy_action', fields: { field: 'state', ui_policy: 'e1'.repeat(16) } }];
  for (const [extension, script, kept] of [['json', hideFile, hideFile], ['json', 'code/only.js', 'code/only.js'], ['js', sym('hide'), 'records/sys_ui_policy/Only.js']]) {
    for (const old of ['.js', '.json']) fs.rmSync(`${grouped}${old}`, { force: true });
    const document = { sys_id: 'e1'.repeat(16), table: 'sys_ui_policy', fields: { short_description: 'Only' }, code: { script_true: script }, children };
    fs.writeFileSync(path.join(project.out, 'code/only.js'), HIDE);
    fs.writeFileSync(`${grouped}.${extension}`, extension === 'js' ? singleFileRecord(HIDE, document) : JSON.stringify(document));
    pull(records, { force: true });
    assert.deepEqual(read()['sys_ui_policy/Only.script_true'], [kept, HIDE]);
  }
});

test('convert refuses malformed or duplicate declared indexes before writing a project', (t) => {
  const built = writeSdkBuild(t, {});
  const dictionary = path.join(built.sdk, 'dist', 'app', 'dictionary');
  fs.mkdirSync(dictionary);
  const write = (body) => fs.writeFileSync(path.join(dictionary, 'x_test_app_order.xml'),
    '<?xml version="1.0"?><database><element name="x_test_app_order" type="collection">'
    + '<element name="sku" type="string"/><element name="code" type="string" unique="true"/>'
    + `${body}</element></database>`);
  const rejects = (body, pattern) => {
    write(body);
    assert.throws(() => planFluentConversion({ dir: built.sdk }), pattern, body);
  };
  // The platform fails the whole install when index_col_name is empty, so convert must not invent one.
  rejects('<index name="empty_index" unique="false"></index>', /index "empty_index"[^\n]*no columns/);
  // A unique flag convert does not understand must never silently become a plain index.
  rejects('<index name="odd_unique" unique="TRUE"><element name="sku"/></index>',
    /index "odd_unique" on x_test_app_order has an unsupported unique value "TRUE"/);
  rejects('<index name="bad_column" unique="false"><element name="sku,name"/></index>',
    /index "bad_column" on x_test_app_order has an invalid column name "sku,name"/);
  rejects('<index name="same_twice" unique="false"><element name="sku"/><element name="sku"/></index>',
    /index "same_twice" on x_test_app_order lists column "sku" twice/);
  rejects('<index name="first" unique="false"><element name="sku"/></index>'
    + '<index name="second" unique="true"><element name="sku"/></index>',
  /two index declarations for x_test_app_order on \(sku\):[^\n]*sys_index has no name/);
});

test('a cleanup anchored to a top-level record runs before its nested child inserts', (t) => {
  // A Flow Designer step carries its variable values nested inside its own
  // update document. A cleanup appended after those inserts would delete the
  // children the same payload just wrote.
  const STEP = 'c'.repeat(32);
  const CHILD_A = 'a'.repeat(32);
  const CHILD_B = 'b'.repeat(32);
  const query = `document_key=${STEP}`;
  const cleanup = {
    table: 'sys_variable_value',
    cleanup: true,
    query,
    anchor_table: 'sys_hub_step_instance',
    anchor_sys_id: STEP,
  };
  const projectFor = (children) => readAppProject(writeAppProject(t, {
    records: {
      'sys_hub_step_instance/step': {
        sys_id: STEP,
        table: 'sys_hub_step_instance',
        fields: { label: 'Step' },
        children,
      },
    },
    raw: { [cleanupFile('sys_variable_value', query)]: `${JSON.stringify(cleanup, null, 2)}\n` },
  }));

  const v1 = buildAppUpdateSet(projectFor([
    { sys_id: CHILD_A, table: 'sys_variable_value', fields: { value: 'keep' } },
    { sys_id: CHILD_B, table: 'sys_variable_value', fields: { value: 'remove' } },
  ]), { now: NOW });
  assert.deepEqual(v1.inspection.payload_operations, [
    { table: 'sys_variable_value', action: 'delete_multiple', count: 1 },
    { table: 'sys_hub_step_instance', action: 'INSERT_OR_UPDATE', count: 1 },
    { table: 'sys_variable_value', action: 'INSERT_OR_UPDATE', count: 2 },
  ], 'the instruction precedes the record whose nested children it clears');

  const state = new Map();
  applyEnvelope(v1.xml, state);
  assert.ok(state.has(`sys_variable_value/${CHILD_A}`), 'the first version inserts child A');
  assert.ok(state.has(`sys_variable_value/${CHILD_B}`), 'the first version inserts child B');

  const v2 = buildAppUpdateSet(projectFor([
    { sys_id: CHILD_A, table: 'sys_variable_value', fields: { value: 'keep' } },
  ]), { now: NOW });
  assert.notEqual(v2.document.set.sys_id, v1.document.set.sys_id,
    'dropping a nested child is a new set, not an already-loaded rebuild');
  applyEnvelope(v2.xml, state);

  assert.ok(state.has(`sys_hub_step_instance/${STEP}`), 'the anchor survives');
  assert.equal(state.get(`sys_variable_value/${CHILD_A}`).fields.value, 'keep',
    'the retained nested child is inserted after the cleanup, not deleted by it');
  assert.ok(!state.has(`sys_variable_value/${CHILD_B}`), 'the removed nested child is gone');
});

test('a cleanup anchored to a nested record is carried in its install unit', (t) => {
  // A pulled Flow action groups its steps as nested children; the step's own
  // variable values are nested under the step. The cleanup belongs to that
  // step, which is not a top-level install record of its own.
  const ACTION = '1'.repeat(32);
  const STEP = 'c'.repeat(32);
  const CHILD_A = 'a'.repeat(32);
  const CHILD_B = 'b'.repeat(32);
  const query = `document_key=${STEP}`;
  const root = writeAppProject(t, {
    records: {
      'sys_hub_action_type_definition/action': {
        sys_id: ACTION,
        table: 'sys_hub_action_type_definition',
        fields: { name: 'Action' },
        children: [{
          sys_id: STEP,
          table: 'sys_hub_step_instance',
          fields: { label: 'Step' },
          children: [
            { sys_id: CHILD_A, table: 'sys_variable_value', fields: { value: 'keep' } },
          ],
        }],
      },
    },
    raw: {
      [cleanupFile('sys_variable_value', query)]: `${JSON.stringify({
        table: 'sys_variable_value', cleanup: true, query,
        anchor_table: 'sys_hub_step_instance', anchor_sys_id: STEP,
      }, null, 2)}\n`,
    },
  });
  const project = readAppProject(root);
  const built = buildAppUpdateSet(project, { now: NOW });
  assert.deepEqual(built.inspection.payload_operations, [
    { table: 'sys_variable_value', action: 'delete_multiple', count: 1 },
    { table: 'sys_hub_action_type_definition', action: 'INSERT_OR_UPDATE', count: 1 },
    { table: 'sys_hub_step_instance', action: 'INSERT_OR_UPDATE', count: 1 },
    { table: 'sys_variable_value', action: 'INSERT_OR_UPDATE', count: 1 },
  ], 'the nested anchor rides in its parent install unit');

  const state = new Map([
    [`sys_variable_value/${CHILD_B}`, {
      table: 'sys_variable_value', fields: { document_key: STEP, value: 'remove' },
    }],
  ]);
  applyEnvelope(built.xml, state);
  assert.ok(state.has(`sys_hub_action_type_definition/${ACTION}`), 'the action installs');
  assert.ok(!state.has(`sys_variable_value/${CHILD_B}`), 'the cleanup clears the removed step value');
  assert.ok(state.has(`sys_variable_value/${CHILD_A}`), 'the current step value survives');
  assert.equal(state.get(`sys_variable_value/${CHILD_A}`).fields.document_key, STEP,
    'the nested value still references the step');
});

test('a cleanup scoped by a value the anchor merely shares is refused', (t) => {
  // `value=shared` matches many unrelated parents' children. Only the field
  // that references the anchor can scope a cleanup, never a value the anchor
  // happens to hold.
  const STEP = 'c'.repeat(32);
  const query = 'value=shared';
  const root = writeAppProject(t, {
    records: {
      'sys_hub_step_instance/step': {
        sys_id: STEP, table: 'sys_hub_step_instance', fields: { label: 'Step', value: 'shared' },
      },
    },
    raw: {
      [cleanupFile('sys_variable_value', query)]: `${JSON.stringify({
        table: 'sys_variable_value', cleanup: true, query,
        anchor_table: 'sys_hub_step_instance', anchor_sys_id: STEP,
      }, null, 2)}\n`,
    },
  });
  assert.throws(() => readAppProject(root), /document_key|references|scoped/);
});

test('a cleanup with no anchor, a query wider than its parent, or a shipped row it would clear is refused before writing', (t) => {
  const STEP = 'c'.repeat(32);
  const query = `document_key=${STEP}`;
  const root = writeAppProject(t, {
    records: {
      'sys_variable_value/a': { sys_id: 'a'.repeat(32), table: 'sys_variable_value', fields: { document_key: STEP, value: 'keep' } },
    },
    raw: {
      [cleanupFile('sys_variable_value', query)]: `${JSON.stringify({
        table: 'sys_variable_value', cleanup: true, query,
        anchor_table: 'sys_atf_step', anchor_sys_id: STEP,
      }, null, 2)}\n`,
    },
  });
  assert.throws(() => readAppProject(root), /anchor sys_atf_step\/[a-f0-9]+ is not a record this project ships or deletes/);

  {
    const id = character => character.repeat(32);
    const flow = query => ({ sys_hub_flow: [sdkClear('sys_hub_action_instance_v2', query), sdkRow('sys_hub_flow', id('1'), { name: 'Flow' })] });
    for (const [query, reason] of [
      [`flow=${id('1')}^sys_idNOT IN`, /NOT IN list must hold only sys_ids/],
      [`flow=${id('1')}^sys_idNOT INjavascript:x`, /NOT IN list must hold only sys_ids/],
      [`flow=${id('1')}^sys_idIN${id('2')}`, /is not a field=value equality/],
      [`sys_idNOT IN${id('2')}`, /is not a field=value equality/],
      [`sys_idNOT IN${id('2')}^flow=${id('1')}`, /is not a field=value equality/],
      [`flow=${id('3')}`, /names no record this build converts/],
      [`flow=${id('1')}^ORactive=true`, /joins another condition/],
      [`flow=${id('1')}^NQactive=true^sys_idNOT IN${id('2')}`, /joins another condition/],
    ]) assert.throws(() => planFluentConversion({ dir: writeSdkBuild(t, flow(query)).sdk }), reason, query);

    // `variable` names a value's parent only for an action's input or output: a test step's input is set by every test.
    const project = (query, anchor_table, records, raw = {}) => () => readAppProject(writeAppProject(t, { records, raw: { ...raw,
      [cleanupFile('sys_variable_value', query)]: `${JSON.stringify({ table: 'sys_variable_value', cleanup: true, query, anchor_table, anchor_sys_id: id('4') }, null, 2)}\n` } }));
    assert.throws(project(`variable=${id('4')}`, 'atf_input_variable', {
      'atf_input_variable/input': { sys_id: id('4'), table: 'atf_input_variable', fields: { element: 'table' } },
    }), /names no document_key term/);

    // A project that deletes a step and still ships one of its values has no safe order, unless the clear keeps that value.
    const value = { 'sys_variable_value/kept': { sys_id: id('5'), table: 'sys_variable_value', fields: { document_key: id('4'), value: 'still here' } } };
    const gone = { 'records/sys_hub_step_instance/step.deleted.json': `${JSON.stringify(tombstoneMetadata({ sys_id: id('4'), table: 'sys_hub_step_instance' }), null, 2)}\n` };
    assert.throws(project(`document_key=${id('4')}`, 'sys_hub_step_instance', value, gone), /still holds a sys_variable_value row/);
    assert.throws(project(`document_key=${id('4')}^sys_idNOT IN${id('6')}`, 'sys_hub_step_instance', value, gone), /still holds a sys_variable_value row/);
    assert.equal(project(`document_key=${id('4')}^sys_idNOT IN${id('5')}`, 'sys_hub_step_instance', value, gone)().cleanups.length, 1);
  }
});

test('a cleanup anchored below a snapshot is read and ordered by its install unit', (t) => {
  // A pulled Flow action nests action → snapshot → step → value, and the
  // snapshot is a standalone install member whose step is nested. The reader
  // has to resolve the anchor at that depth just as the writer does, or a
  // valid project is refused with "anchor is not a record this project ships".
  const ACTION = '1'.repeat(32);
  const SNAP = '2'.repeat(32);
  const STEP = 'c'.repeat(32);
  const KEEP = 'a'.repeat(32);
  const STALE = 'b'.repeat(32);
  const query = `document_key=${STEP}`;
  const root = writeAppProject(t, {
    records: {
      'sys_hub_action_type_definition/action': {
        sys_id: ACTION,
        table: 'sys_hub_action_type_definition',
        fields: { name: 'Action' },
        children: [{
          sys_id: SNAP,
          table: 'sys_hub_action_type_snapshot',
          fields: {},
          children: [{
            sys_id: STEP,
            table: 'sys_hub_step_instance',
            fields: { label: 'Step' },
            children: [{ sys_id: KEEP, table: 'sys_variable_value', fields: { value: 'keep' } }],
          }],
        }],
      },
    },
    raw: {
      [cleanupFile('sys_variable_value', query)]: `${JSON.stringify({
        table: 'sys_variable_value', cleanup: true, query,
        anchor_table: 'sys_hub_step_instance', anchor_sys_id: STEP,
      }, null, 2)}\n`,
    },
  });

  // The read is a CLI outcome too: the build must not reject a project whose
  // anchor sits two levels under the emitted member.
  const run = spawnSync(process.execPath, [CLI, 'app', 'build', '--dir', root, '--out', '-', '--json'], {
    encoding: 'utf8', timeout: 30000, env: cliEnv(root),
  });
  assert.equal(run.status, 0, run.stderr);
  const envelope = JSON.parse(run.stdout);
  assert.equal(envelope.ok, true);
  assert.equal(envelope.data.cleanups, 1);

  const built = buildAppUpdateSet(readAppProject(root), { now: NOW });
  assert.deepEqual(built.inspection.payload_operations, [
    { table: 'sys_hub_action_type_definition', action: 'INSERT_OR_UPDATE', count: 1 },
    { table: 'sys_variable_value', action: 'delete_multiple', count: 1 },
    { table: 'sys_hub_action_type_snapshot', action: 'INSERT_OR_UPDATE', count: 1 },
    { table: 'sys_hub_step_instance', action: 'INSERT_OR_UPDATE', count: 1 },
    { table: 'sys_variable_value', action: 'INSERT_OR_UPDATE', count: 1 },
  ], 'the cleanup rides in the snapshot member and precedes its nested step rows');

  const state = new Map([
    [`sys_variable_value/${STALE}`, { table: 'sys_variable_value', fields: { document_key: STEP, value: 'stale' } }],
  ]);
  applyEnvelope(built.xml, state);
  assert.ok(!state.has(`sys_variable_value/${STALE}`), 'the removed value is cleared');
  assert.equal(state.get(`sys_variable_value/${KEEP}`).fields.value, 'keep',
    'the retained value is written after the cleanup, not deleted by it');
});

test('two install units each carrying their own cleanup are not a cycle', (t) => {
  // Two grouped Flow actions each own one step cleanup. Their identities are
  // disjoint: a cleanup scoped to step S1 never touches step S2's rows, so no
  // member order is required between them. Treating "contains a row of the
  // cleared table" as the dependency made each action wait on the other.
  const A1 = '1'.repeat(32);
  const A2 = '2'.repeat(32);
  const S1 = 'c'.repeat(32);
  const S2 = 'e'.repeat(32);
  const KEEP1 = 'a'.repeat(32);
  const KEEP2 = 'b'.repeat(32);
  const STALE1 = 'f'.repeat(32);
  const STALE2 = '9'.repeat(32);
  const action = (id, name, step, value) => ({
    sys_id: id,
    table: 'sys_hub_action_type_definition',
    fields: { name },
    children: [{
      sys_id: step,
      table: 'sys_hub_step_instance',
      fields: { label: name },
      children: [{ sys_id: value, table: 'sys_variable_value', fields: { value: name } }],
    }],
  });
  const cleanup = (step) => `${JSON.stringify({
    table: 'sys_variable_value', cleanup: true, query: `document_key=${step}`,
    anchor_table: 'sys_hub_step_instance', anchor_sys_id: step,
  }, null, 2)}\n`;
  const root = writeAppProject(t, {
    records: {
      'sys_hub_action_type_definition/a1': action(A1, 'A1', S1, KEEP1),
      'sys_hub_action_type_definition/a2': action(A2, 'A2', S2, KEEP2),
    },
    raw: {
      [cleanupFile('sys_variable_value', `document_key=${S1}`)]: cleanup(S1),
      [cleanupFile('sys_variable_value', `document_key=${S2}`)]: cleanup(S2),
    },
  });

  const built = buildAppUpdateSet(readAppProject(root), { now: NOW });
  assert.deepEqual(built.inspection.payload_operations, [
    { table: 'sys_variable_value', action: 'delete_multiple', count: 2 },
    { table: 'sys_hub_action_type_definition', action: 'INSERT_OR_UPDATE', count: 2 },
    { table: 'sys_hub_step_instance', action: 'INSERT_OR_UPDATE', count: 2 },
    { table: 'sys_variable_value', action: 'INSERT_OR_UPDATE', count: 2 },
  ], 'each member carries its own cleanup and keeps the project order');

  const state = new Map([
    [`sys_variable_value/${STALE1}`, { table: 'sys_variable_value', fields: { document_key: S1, value: 'stale' } }],
    [`sys_variable_value/${STALE2}`, { table: 'sys_variable_value', fields: { document_key: S2, value: 'stale' } }],
  ]);
  applyEnvelope(built.xml, state);
  assert.ok(!state.has(`sys_variable_value/${STALE1}`), 'the first action clears its own removed value');
  assert.ok(!state.has(`sys_variable_value/${STALE2}`), 'the second action clears its own removed value');
  assert.ok(state.has(`sys_variable_value/${KEEP1}`), 'the first action keeps its current value');
  assert.ok(state.has(`sys_variable_value/${KEEP2}`), 'the second action keeps its current value');
});

test('a member that rows the cleanup would delete still waits for its owner', (t) => {
  // A value stored at top level that references the anchor is a row the
  // cleanup's query matches. It is not the anchor's own member, so the owner
  // must run first: otherwise the cleanup deletes the row this build ships.
  // Narrowing the edge must not drop a dependency that really exists.
  const STEP = 'c'.repeat(32);
  const OWN_CHILD = 'a'.repeat(32);
  const TOP_LEVEL_ROW = 'b'.repeat(32);
  const query = `document_key=${STEP}`;
  const root = writeAppProject(t, {
    records: {
      'sys_hub_step_instance/step': {
        sys_id: STEP,
        table: 'sys_hub_step_instance',
        fields: { label: 'Step' },
        children: [{ sys_id: OWN_CHILD, table: 'sys_variable_value', fields: { value: 'own' } }],
      },
      'sys_variable_value/extra': {
        sys_id: TOP_LEVEL_ROW,
        table: 'sys_variable_value',
        fields: { document_key: STEP, value: 'extra' },
      },
    },
    raw: {
      [cleanupFile('sys_variable_value', query)]: `${JSON.stringify({
        table: 'sys_variable_value', cleanup: true, query,
        anchor_table: 'sys_hub_step_instance', anchor_sys_id: STEP,
      }, null, 2)}\n`,
    },
  });

  const built = buildAppUpdateSet(readAppProject(root), { now: NOW });
  assert.deepEqual(built.inspection.payload_operations, [
    { table: 'sys_variable_value', action: 'delete_multiple', count: 1 },
    { table: 'sys_hub_step_instance', action: 'INSERT_OR_UPDATE', count: 1 },
    { table: 'sys_variable_value', action: 'INSERT_OR_UPDATE', count: 2 },
  ], 'the cleanup is the first operation, before every value row it would match');

  const state = new Map();
  applyEnvelope(built.xml, state);
  assert.ok(state.has(`sys_variable_value/${TOP_LEVEL_ROW}`),
    'the top-level row survives because the cleanup already ran');
  assert.ok(state.has(`sys_variable_value/${OWN_CHILD}`), 'the nested row survives');
});


// ── grouped records (issue #764) ─────────────────────────────────────────
//
// The update-set envelope follows the same per-table placement as the package:
// every evidenced pair ships its child as its own member, including a UI policy
// action (SDK builds and exported update sets both keep it separate from the
// policy). The inspector counts update members, so a child that some future
// table nests would appear in payload_operations rather than in `count`.

test('children follow their install unit in the update-set envelope, and children of any depth reach the package', (t) => {
  const POLICY_ID = 'e'.repeat(32);
  const ACTION_ID = 'f'.repeat(32);
  const ACL_ID = '1'.repeat(32);
  const ROLE_ID = '2'.repeat(32);
  const root = writeAppProject(t, {
    records: {
      'sys_ui_policy/policy': {
        sys_id: POLICY_ID,
        table: 'sys_ui_policy',
        fields: { short_description: 'Demo policy' },
        children: [{ sys_id: ACTION_ID, table: 'sys_ui_policy_action', fields: { field: 'priority', ui_policy: POLICY_ID } }],
      },
      'sys_security_acl/acl': {
        sys_id: ACL_ID,
        table: 'sys_security_acl',
        fields: { name: 'x_demo_task' },
        children: [{ sys_id: ROLE_ID, table: 'sys_security_acl_role', fields: { sys_security_acl: ACL_ID } }],
      },
    },
  });
  const project = readAppProject(root);
  const { inspection, xml } = buildAppUpdateSet(project, { now: NOW });

  assert.equal(inspection.count, 4, 'policy, action, ACL and ACL role are each a member');
  assert.deepEqual(inspection.members.map(member => member.name), [
    `sys_security_acl_${ACL_ID}`,
    `sys_security_acl_role_${ROLE_ID}`,
    `sys_ui_policy_${POLICY_ID}`,
    `sys_ui_policy_action_${ACTION_ID}`,
  ]);
  assert.ok(inspection.payload_operations.some(op => op.table === 'sys_security_acl_role' && op.count === 1));
  const policyMember = readEnvelope(xml).members.find(member => member.fields.name === `sys_ui_policy_${POLICY_ID}`);
  assert.equal(policyMember.fields.payload.includes('<sys_ui_policy_action'),
    false, 'the policy payload carries only the policy');

  // Action > step > step input: the package carries the input inside the action's own payload, as the update set does.
  const INPUT_ID = '3'.repeat(32), STEP_ID = '4'.repeat(32);
  const nested = readAppProject(writeAppProject(t, {
    appYaml: versionedAppJs('1.0.0'),
    records: {
      'sys_hub_action_type_definition/action': {
        sys_id: SYS_ID_A,
        table: 'sys_hub_action_type_definition',
        fields: { name: 'Demo action' },
        children: [{
          sys_id: STEP_ID, table: 'sys_hub_step_instance', fields: { action: SYS_ID_A },
          children: [{ sys_id: INPUT_ID, table: 'sys_hub_step_ext_input', fields: { element: 'batch_id', model: STEP_ID } }],
        }],
      },
    },
  }));
  const expected = ['sys_hub_action_type_definition', 'sys_hub_step_instance', 'sys_hub_step_ext_input'];
  const tables = document => recordRows(document).map(row => row.table);
  assert.deepEqual(tables(readEnvelope(buildAppUpdateSet(nested, { now: NOW }).xml).members[0].fields.payload), expected);
  const action = buildAppPackage(nested, { now: NOW }).entries.filter(entry => entry.name.includes(SYS_ID_A) || entry.bytes.includes(SYS_ID_A));
  assert.equal(action.length, 1);
  const [link] = recordRows(action[0].bytes.toString('utf8'));
  assert.deepEqual(tables(link.payload[0]), expected);

  // The package artifact, through the real CLI: a wrapped action and an unwrapped flow each carry
  // their grandchildren once, in order, with XML special characters escaped and readable back.
  const FLOW_ID = '1'.repeat(32), SNAPSHOT_ID = '2'.repeat(32), INSTANCE_ID = '5'.repeat(32), CHOICE_ID = '6'.repeat(32);
  const fixture = writeAppProject(t, {
    appYaml: versionedAppJs('1.0.0'),
    records: {
      'sys_hub_action_type_definition/action': {
        sys_id: SYS_ID_A, table: 'sys_hub_action_type_definition', fields: { name: 'Demo action' },
        children: [{
          sys_id: STEP_ID, table: 'sys_hub_step_instance', fields: { action: SYS_ID_A },
          children: [{ sys_id: INPUT_ID, table: 'sys_hub_step_ext_input', fields: { element: 'batch & <id>', model: STEP_ID, label: 'A & B' } }],
        }, {
          sys_id: CHOICE_ID, table: 'sys_choice',
          fields: { name: `var__m_sys_hub_action_input_${SYS_ID_A}`, element: 'mode', value: 'fast' },
        }],
      },
      'sys_hub_flow/flow': {
        sys_id: FLOW_ID, table: 'sys_hub_flow', fields: { name: 'Demo flow' },
        children: [{
          sys_id: SNAPSHOT_ID, table: 'sys_hub_flow_snapshot', fields: { parent_flow: FLOW_ID },
          children: [{ sys_id: INSTANCE_ID, table: 'sys_hub_action_instance', fields: { flow: SNAPSHOT_ID, label: 'Instance & <1>' } }],
        }],
      },
    },
  });
  const out = path.join(fixture, 'nested.zip');
  const run = spawnSync(process.execPath, [CLI, 'app', 'build', '--dir', fixture, '--backend', 'package', '--out', out, '--json'], {
    encoding: 'utf8', timeout: 30000, env: cliEnv(fixture),
  });
  assert.equal(run.status, 0, run.stdout + run.stderr);
  const built = JSON.parse(run.stdout).data;
  assert.equal(built.records, 7, 'the build counts all nested grandchildren');
  assert.equal(built.entries, 4, 'inventory, scope, wrapped action and unwrapped flow');
  const entries = readZip(fs.readFileSync(out));
  assert.equal(entries[0].name, '/package_inventory.csv');
  assert.equal(entries[1].name, `/scope/sys_app_${APP_SYS_ID}.xml`);
  assert.match(entries[2].name, /^\/update\/sys_metadata_link_[0-9a-f]{32}\.xml$/);
  assert.equal(entries[3].name, `/update/sys_hub_flow_${FLOW_ID}.xml`);

  const [wrappedLink] = recordRows(entries[2].bytes.toString('utf8'));
  assert.equal(wrappedLink.table, 'sys_metadata_link');
  assert.deepEqual(wrappedLink.sys_scope, [APP_SYS_ID]);
  assert.deepEqual(wrappedLink.directory, ['update']);
  assert.deepEqual(wrappedLink.documentkey, [SYS_ID_A]);
  assert.deepEqual(wrappedLink.tablename, ['sys_hub_action_type_definition']);
  assert.deepEqual(wrappedLink.sys_name, ['Demo action']);
  assert.deepEqual(wrappedLink.payload.length, 1);
  assert.match(entries[2].name, new RegExp(`^/update/sys_metadata_link_${wrappedLink.sys_id}\\.xml$`));
  assert.deepEqual(wrappedLink.sys_update_name, [`sys_metadata_link_${wrappedLink.sys_id}`]);

  const wrappedRows = recordRows(wrappedLink.payload[0]);
  assert.deepEqual(wrappedRows.map(row => row.table), [...expected, 'sys_choice']);
  assert.deepEqual(wrappedRows.map(row => row.sys_id), [SYS_ID_A, STEP_ID, INPUT_ID, CHOICE_ID]);
  assert.deepEqual(wrappedRows[2].element, ['batch & <id>']);
  assert.deepEqual(wrappedRows[2].label, ['A & B']);
  assert.deepEqual(wrappedRows.filter(row => row.table !== 'sys_choice').map(row => row.sys_scope), [[APP_SYS_ID], [APP_SYS_ID], [APP_SYS_ID]],
    'the wrapped record and its nested descendants name this app');
  assert.equal(wrappedRows[0].sys_update_name, undefined, 'the snapshot payload leaves the update name to the installer');
  assert.deepEqual([wrappedRows[3].sys_scope, wrappedRows[3].sys_update_name], [undefined, undefined],
    'a nested choice row remains unowned');
  const duplicateFields = rows => rows.flatMap(row => Object.entries(row)
    .filter(([name, values]) => !['sys_id', 'table'].includes(name) && (!Array.isArray(values) || values.length !== 1))
    .map(([name]) => `${row.table}.${name}`));
  assert.deepEqual(duplicateFields([wrappedLink, ...wrappedRows]), [], 'no field is emitted twice');

  const flowRows = recordRows(entries[3].bytes.toString('utf8'));
  assert.deepEqual(flowRows.map(row => row.table), ['sys_hub_flow', 'sys_hub_flow_snapshot', 'sys_hub_action_instance']);
  assert.deepEqual(flowRows.map(row => row.sys_id), [FLOW_ID, SNAPSHOT_ID, INSTANCE_ID]);
  assert.deepEqual(flowRows[2].label, ['Instance & <1>']);
  assert.deepEqual(flowRows.map(row => row.sys_scope), [[APP_SYS_ID], [APP_SYS_ID], [APP_SYS_ID]]);
  assert.deepEqual(duplicateFields(flowRows), [], 'a direct metadata document emits no field twice');

  // The build's own check refuses an unknown child pair at any depth, not only in the reader.
  const malformed = {
    app: nested.app,
    backend: 'package',
    records: [{
      file: 'records/sys_hub_action_type_definition/action.json',
      table: 'sys_hub_action_type_definition', sys_id: SYS_ID_A, fields: {}, code: {},
      children: [{
        file: 'records/sys_hub_action_type_definition/action.json', child: true,
        table: 'sys_hub_step_instance', sys_id: STEP_ID, fields: {}, code: {},
        children: [{
          file: 'records/sys_hub_action_type_definition/action.json', child: true,
          table: 'sys_script', sys_id: '9'.repeat(32), fields: { name: 'bad grandchild' }, code: {},
        }],
      }],
    }],
  };
  assert.throws(() => buildAppPackage(malformed, { now: NOW }), (error) => {
    assert.equal(error.code, 'invalid_project');
    assert.ok(error.errors.some(line => line.includes('child table "sys_script" is not a known child of "sys_hub_step_instance"')),
      JSON.stringify(error.errors));
    return true;
  });

  // A wrapped row cannot name another scope itself: the package owns it and refuses before writing.
  const foreignFixture = writeAppProject(t, {
    appYaml: versionedAppJs('1.0.0'),
    records: {
      'sys_hub_flow_input/reason': {
        sys_id: '7'.repeat(32), table: 'sys_hub_flow_input',
        fields: { name: 'reason', element: 'reason', sys_scope: SYS_ID_B },
      },
    },
  });
  const refusedOut = path.join(foreignFixture, 'refused.zip');
  const refused = spawnSync(process.execPath, [CLI, 'app', 'build', '--dir', foreignFixture, '--backend', 'package', '--out', refusedOut, '--json'], {
    encoding: 'utf8', timeout: 30000, env: cliEnv(foreignFixture),
  });
  assert.equal(refused.status, 1, refused.stdout + refused.stderr);
  assert.match(refused.stdout + refused.stderr, /fields\.sys_scope is written by the package backend/);
  assert.equal(fs.existsSync(refusedOut), false, 'the refused build writes no artifact');
});

test('package build groups separate list element files into their exact owning lists, and refuses bad or duplicate owners', (t) => {
  const DEFAULT_LIST = '1'.repeat(32);
  const NAMED_LIST = '2'.repeat(32);
  const NUMBER_ELEMENT = '3'.repeat(32);
  const ASSET_ELEMENT = '4'.repeat(32);
  const CUSTOMER_ELEMENT = '5'.repeat(32);
  const FOREIGN_LIST = 'f'.repeat(32);
  const list = (sysId, view) => ({
    sys_id: sysId,
    table: 'sys_ui_list',
    fields: { name: 'x_1_demo_loan', view, sys_domain: 'global', sys_name: 'x_1_demo_loan' },
  });
  const element = (sysId, listId, name, position) => ({
    sys_id: sysId,
    table: 'sys_ui_list_element',
    fields: {
      average_value: 'false', max_value: 'false', min_value: 'false', sum: 'false',
      list_id: listId, element: name, position: String(position),
    },
  });
  const defaultElement = element(NUMBER_ELEMENT, DEFAULT_LIST, 'number', 0);
  const assetElement = element(ASSET_ELEMENT, DEFAULT_LIST, 'asset', 1);
  const customerElement = element(CUSTOMER_ELEMENT, NAMED_LIST, 'customer', 0);
  const build = (name, records) => {
    const root = writeAppProject(t, { appYaml: versionedAppJs('1.0.0'), records });
    const out = path.join(root, `${name}.zip`);
    const run = spawnSync(process.execPath, [CLI, 'app', 'build', '--dir', root, '--backend', 'package', '--out', out, '--json'], {
      encoding: 'utf8', timeout: 30000, env: cliEnv(root),
    });
    assert.equal(run.status, 0, run.stdout + run.stderr);
    const envelope = JSON.parse(run.stdout);
    return { entries: readZip(fs.readFileSync(out)), records: envelope.data.records, warnings: envelope.data.warnings };
  };

  // Two lists for the same table and two authored layouts (children nested vs.
  // separate top-level element files) describe the same package install unit.
  const separate = build('separate', {
    'sys_ui_list/loan-default': list(DEFAULT_LIST, 'Default view'),
    'sys_ui_list/loan-detailed': list(NAMED_LIST, 'Detailed'),
    'sys_ui_list_element/01-number': defaultElement,
    'sys_ui_list_element/02-asset': assetElement,
    'sys_ui_list_element/03-customer': customerElement,
  });
  const grouped = build('grouped', {
    'sys_ui_list/loan-default': {
      ...list(DEFAULT_LIST, 'Default view'),
      children: { sys_ui_list_element: [defaultElement, assetElement] },
    },
    'sys_ui_list/loan-detailed': {
      ...list(NAMED_LIST, 'Detailed'),
      children: { sys_ui_list_element: [customerElement] },
    },
  });

  assert.equal(separate.records, 5);
  assert.equal(grouped.records, 5);
  assert.equal(separate.entries.some(entry => entry.name.includes('sys_metadata_link')), false,
    'list columns must not become standalone metadata links');
  assert.deepEqual(separate.warnings ?? [], [], 'a grouped list column needs no default-wrapping warning');
  assert.deepEqual(grouped.warnings ?? [], []);
  assert.equal(separate.entries.some(entry => entry.name.includes('/update/sys_ui_list_element_')), false,
    'list columns must not get their own update document');
  assert.deepEqual(separate.entries.map(entry => entry.name), grouped.entries.map(entry => entry.name));
  for (const entry of separate.entries.filter(item => item.name.startsWith('/update/'))) {
    const counterpart = grouped.entries.find(item => item.name === entry.name);
    assert.ok(counterpart, `grouped layout has ${entry.name}`);
    assert.deepEqual(
      recordRows(entry.bytes.toString('utf8')),
      recordRows(counterpart.bytes.toString('utf8')),
      `${entry.name}: same packaged records, identities and fields`,
    );
  }
  const defaultRows = separate.entries.find(entry => entry.name === `/update/sys_ui_list_${DEFAULT_LIST}.xml`).bytes.toString('utf8');
  const namedRows = separate.entries.find(entry => entry.name === `/update/sys_ui_list_${NAMED_LIST}.xml`).bytes.toString('utf8');
  assert.match(defaultRows, /<sys_ui_list table="x_1_demo_loan" [^>]*view="">/);
  assert.match(namedRows, /<sys_ui_list table="x_1_demo_loan" [^>]*view="Detailed">/);
  assert.deepEqual(recordRows(defaultRows).map(row => [row.table, row.sys_id, row.list_id?.[0], row.element?.[0], row.position?.[0]]), [
    ['sys_ui_list', DEFAULT_LIST, undefined, undefined, undefined],
    ['sys_ui_list_element', NUMBER_ELEMENT, DEFAULT_LIST, 'number', '0'],
    ['sys_ui_list_element', ASSET_ELEMENT, DEFAULT_LIST, 'asset', '1'],
  ]);
  assert.deepEqual(recordRows(namedRows).map(row => [row.table, row.sys_id, row.list_id?.[0], row.element?.[0], row.position?.[0]]), [
    ['sys_ui_list', NAMED_LIST, undefined, undefined, undefined],
    ['sys_ui_list_element', CUSTOMER_ELEMENT, NAMED_LIST, 'customer', '0'],
  ], 'only the element whose list_id is this exact list joins it');

  // A separate element must name a packaged list; a lookalike table/view must not receive it.
  const foreignRoot = writeAppProject(t, {
    appYaml: versionedAppJs('1.0.0'),
    records: {
      'sys_ui_list/loan-default': list(DEFAULT_LIST, 'Default view'),
      'sys_ui_list_element/foreign': element(NUMBER_ELEMENT, FOREIGN_LIST, 'number', 0),
    },
  });
  assert.throws(() => buildAppPackage(readAppProject(foreignRoot), { now: NOW }), (error) => {
    assert.equal(error.code, 'invalid_project');
    assert.ok(error.errors.some(line => line.includes('sys_ui_list_element/foreign') && line.includes(FOREIGN_LIST) && line.includes('sys_ui_list')),
      JSON.stringify(error.errors));
    return true;
  });
  const missingRoot = writeAppProject(t, {
    appYaml: versionedAppJs('1.0.0'),
    records: {
      'sys_ui_list/loan-default': list(DEFAULT_LIST, 'Default view'),
      'sys_ui_list_element/no-owner': {
        sys_id: NUMBER_ELEMENT,
        table: 'sys_ui_list_element',
        fields: { element: 'number', position: '0' },
      },
    },
  });
  const installMismatchRoot = writeAppProject(t, {
    appYaml: versionedAppJs('1.0.0'),
    records: {
      'sys_ui_list/loan-default': {
        ...list(DEFAULT_LIST, 'Default view'),
        install: 'demo',
      },
      'sys_ui_list_element/always': defaultElement,
    },
  });
  assert.throws(() => buildAppPackage(readAppProject(installMismatchRoot), { now: NOW }), (error) => {
    assert.equal(error.code, 'invalid_project');
    assert.ok(error.errors.some(line => line.includes('sys_ui_list_element/always') && line.includes('install directory')),
      JSON.stringify(error.errors));
    return true;
  });
  assert.throws(() => buildAppPackage(readAppProject(missingRoot), { now: NOW }), (error) => {
    assert.equal(error.code, 'invalid_project');
    assert.ok(error.errors.some(line => line.includes('sys_ui_list_element/no-owner') && line.includes('list_id')),
      JSON.stringify(error.errors));
    return true;
  });

  // Duplicate element identity, whether from two owners or a grouped and separate copy, is refused.
  const valid = readAppProject(writeAppProject(t, {
    appYaml: versionedAppJs('1.0.0'),
    records: {
      'sys_ui_list/loan-default': {
        ...list(DEFAULT_LIST, 'Default view'),
        children: { sys_ui_list_element: [defaultElement] },
      },
    },
  }));
  const duplicateElement = {
    ...valid,
    records: [...valid.records, {
      file: 'records/sys_ui_list_element/duplicate.json',
      table: 'sys_ui_list_element',
      sys_id: NUMBER_ELEMENT,
      fields: { ...defaultElement.fields },
      code: {},
    }],
  };
  assert.throws(() => buildAppPackage(duplicateElement, { now: NOW }), (error) => {
    assert.equal(error.code, 'invalid_project');
    assert.ok(error.errors.some(line => line.includes('duplicate sys_ui_list_element') && line.includes(NUMBER_ELEMENT)),
      JSON.stringify(error.errors));
    return true;
  });
  const ambiguousOwner = {
    ...valid,
    records: [...valid.records, {
      ...list(DEFAULT_LIST, 'Default view'),
      file: 'records/sys_ui_list/loan-default-duplicate.json',
    }],
  };
  assert.throws(() => buildAppPackage(ambiguousOwner, { now: NOW }), (error) => {
    assert.equal(error.code, 'invalid_project');
    assert.ok(error.errors.some(line => line.includes('duplicate sys_ui_list') && line.includes(DEFAULT_LIST)),
      JSON.stringify(error.errors));
    return true;
  });
});
// ── the app version ships in the app's own record ────────────────────────
//
// A committed sys_app update replaces the whole row: on dev485581 a row with
// only name, scope and version left the app inactive and blanked js_level,
// source and its license fields. So the version ships only in a full sys_app
// record (app convert keeps the SDK build's), and the build says which.

const APP_ROW = {
  sys_id: APP_SYS_ID,
  table: 'sys_app',
  fields: {
    name: 'Demo App', scope: 'x_1_demo', version: '1.1.0', active: 'true', js_level: 'es_latest',
    source: 'x_1_demo', runtime_access_tracking: 'permissive', package_json: 'x_1_demo/demo/1.1.0/package.json',
    short_description: 'Demo & <loan> "app"', user_role: SYS_ID_A,
    enforce_license: 'enforce', license_category: 'customer', license_model: 'subscription',
    scoped_administration: 'true',
  },
};

function versionedAppJs(version) {
  return DEFAULT_APP_JS.replace(`"sys_id": "${APP_SYS_ID}"`, `"sys_id": "${APP_SYS_ID}",\n    "version": ${JSON.stringify(version)}`);
}

test('jsn app build ships the sys_app record whole in a set or a package, names the version it carries, and puts every other record in the app', async (t) => {
  const root = writeAppProject(t, happyProjectSpec({ appYaml: versionedAppJs('1.1.0'), records: { 'sys_app/demo-app': APP_ROW } }));
  const out = path.join(root, 'app.xml');
  const run = spawnSync(process.execPath, [CLI, 'app', 'build', '--dir', root, '--out', out, '--styled'], {
    encoding: 'utf8', timeout: 30000, env: cliEnv(root),
  });
  assert.equal(run.status, 0, run.stderr);
  assert.ok(run.stdout.includes('  app version 1.1.0 ships in records/sys_app/demo-app.json; '
    + 'committing the set gives the installed app this version\n'), run.stdout);
  assert.equal(run.stdout.includes('⚠'), false, run.stdout);

  const member = readEnvelope(fs.readFileSync(out, 'utf8')).members.find(m => m.fields.name === `sys_app_${APP_SYS_ID}`);
  assert.ok(member, 'the app row is a member');
  assert.equal(member.fields.application, APP_SYS_ID);
  assert.deepEqual(payloadFields(member.fields.payload), { sys_id: APP_SYS_ID, ...APP_ROW.fields },
    'every field of the row, so the commit blanks none of them');

  // The package carries the same row, once, as its scope document. Another app's row has no place in it.
  const packaged = buildAppPackage(readAppProject(root), { now: NOW }).entries.filter(entry => entry.bytes.includes('<sys_app '));
  assert.deepEqual(packaged.map(entry => path.basename(entry.name)), [`sys_app_${APP_SYS_ID}.xml`]);
  assert.deepEqual(payloadFields(packaged[0].bytes.toString('utf8')), { sys_id: APP_SYS_ID, vendor_prefix: '1', trackable: 'true', private: 'false', licensable: 'true', ...APP_ROW.fields });
  // A preview compares that row as the app, never again as a record of its own.
  const held = { sys_id: APP_SYS_ID, vendor_prefix: '1', trackable: 'true', private: 'false', licensable: 'true', ...APP_ROW.fields, active: 'false' };
  const project = readAppProject(root);
  const plan = await planAppPackage({
    sdk: { listStrict: async table => (table === 'sys_app' ? [held] : []) }, project,
    schema: { tables: Object.fromEntries(project.records.map(record => [record.table, Object.fromEntries(Object.keys({ ...record.fields, ...record.code }).map(name => [name, { type: 'string' }]))])) },
  });
  assert.deepEqual(plan.changes, [{ table: 'sys_app', sys_id: APP_SYS_ID, file: 'records/sys_app/demo-app.json', fields: plan.changes[0].fields }]);
  assert.deepEqual(plan.adds.map(row => row.table), project.records.filter(record => record.table !== 'sys_app').map(record => record.table));
  const other = readAppProject(root);
  other.records.push({ ...other.records.find(record => record.table === 'sys_app'), sys_id: SYS_ID_A, file: 'records/sys_app/other.json' });
  assert.throws(() => buildAppPackage(other, { now: NOW }), /records\/sys_app\/other\.json: a package carries one app row/);

  // The package refuses an app row that disagrees with app.js, including whitespace the reader ignores,
  // or that claims another application's scope, before it builds or uploads anything.
  const mismatch = readAppProject(root);
  mismatch.records.find(record => record.table === 'sys_app').fields.version = '1.1.0 ';
  assert.throws(() => buildAppPackage(mismatch, { now: NOW }), /fields\.version .* differs from app\.version/);
  await assert.rejects(deployAppPackage({ sdk: {}, project: mismatch }), error => (
    error.code === 'invalid_project' && error.errors.some(line => /fields\.version .* differs from app\.version/.test(line))
  ));
  const foreign = readAppProject(root);
  foreign.records.find(record => record.table === 'sys_app').fields.sys_scope = SYS_ID_B;
  assert.throws(() => buildAppPackage(foreign, { now: NOW }), /fields\.sys_scope .* is not this app's sys_id/);

  // The same commit empties the package of any record that names none, and puts a new one in Global
  // (dev516729), so every other record of a scoped app names it. A Global project's records are left alone.
  const TABLE = 'x_1_demo_loan';
  const id = n => String(n).repeat(32);
  const records = {
    'sys_app/demo-app': APP_ROW,
    'sys_db_object/loan': { sys_id: id(1), table: 'sys_db_object', fields: { name: TABLE, label: 'Loan' } },
    'sys_dictionary/state': {
      sys_id: id(2), table: 'sys_dictionary', fields: { name: TABLE, element: 'state', internal_type: 'choice', max_length: '40' },
      children: [{ sys_id: id(3), table: 'sys_choice', fields: { name: TABLE, element: 'state', label: 'Out', value: 'out' } }],
    },
    'sys_documentation/state': { sys_id: id(4), table: 'sys_documentation', fields: { name: TABLE, element: 'state', language: 'en', label: 'State' } },
    'sys_ui_section/loan': {
      sys_id: id(5), table: 'sys_ui_section', fields: { name: TABLE },
      children: [{ sys_id: id(6), table: 'sys_ui_element', fields: { sys_ui_section: id(5), element: 'state' } }],
    },
    'sys_script_include/authored': { sys_id: id(7), table: 'sys_script_include', fields: { name: 'Authored', sys_package: id(8) } },
  };
  const members = (spec) => {
    const root = writeAppProject(t, spec);
    const out = path.join(root, 'app.xml');
    const run = spawnSync(process.execPath, [CLI, 'app', 'build', '--dir', root, '--out', out, '--json'], {
      encoding: 'utf8', timeout: 30000, env: cliEnv(root),
    });
    assert.equal(run.status, 0, run.stdout + run.stderr);
    return readEnvelope(fs.readFileSync(out, 'utf8')).members;
  };
  const rows = spec => members(spec).flatMap(member => recordRows(member.fields.payload));
  const owners = list => Object.fromEntries(list.map(row => [row.sys_id[0], [row.table, row.sys_package, row.sys_scope]]));

  const scoped = rows({ appYaml: versionedAppJs('1.1.0'), records, code: {} }).filter(row => row.table !== 'sys_choice_set');
  // A package names the scope on every row too, inside a snapshot's payload as well: the installer adds one on some tables only.
  const { 'sys_app/demo-app': _row, ...withoutAppRow } = records;
  const { sys_package: _package, ...include } = withoutAppRow['sys_script_include/authored'].fields;
  const flow = { sys_id: id(9), table: 'sys_hub_flow_input', fields: { name: 'reason', element: 'reason' } };
  const wrappedProject = readAppProject(writeAppProject(t, { appYaml: versionedAppJs('1.1.0'), code: {}, records: {
    ...withoutAppRow, 'sys_script_include/authored': { ...withoutAppRow['sys_script_include/authored'], fields: include }, 'sys_hub_flow_input/reason': flow,
  } }));
  const documents = buildAppPackage(wrappedProject, { now: NOW }).entries.filter(entry => entry.name.startsWith('/update/') && !entry.name.includes('sys_choice_'))
    .map(entry => recordRows(entry.bytes.toString('utf8')));
  const wrapped = documents.flatMap(([row]) => row.table === 'sys_metadata_link' ? recordRows(row.payload[0]) : []);
  assert.ok(wrapped.some(row => row.table === 'sys_hub_flow_input'));
  assert.deepEqual([...documents.flat(), ...wrapped].filter(row => row.sys_scope?.[0] !== APP_SYS_ID), []);

  assert.deepEqual(owners(scoped), {
    d: ['sys_app', undefined, undefined], // the app's row is the package
    1: ['sys_db_object', [APP_SYS_ID], [APP_SYS_ID]],
    2: ['sys_dictionary', [APP_SYS_ID], [APP_SYS_ID]],
    3: ['sys_choice', undefined, undefined], // not an application file; its choice set names the app
    4: ['sys_documentation', [APP_SYS_ID], [APP_SYS_ID]],
    5: ['sys_ui_section', [APP_SYS_ID], [APP_SYS_ID]],
    6: ['sys_ui_element', [APP_SYS_ID], [APP_SYS_ID]],
    7: ['sys_script_include', [id(8)], [APP_SYS_ID]], // a value in the record file is the author's
  });

  // The import refuses a set holding any member the target already has, so a changed build shares none with the last one.
  const ids = version => members({ appYaml: versionedAppJs(version), records: { ...records, 'sys_app/demo-app': { ...APP_ROW, fields: { ...APP_ROW.fields, version } } }, code: {} }).map(member => member.fields.sys_id);
  const [first, second] = [ids('1.1.0'), ids('1.2.0')];
  assert.equal(first.length, second.length);
  assert.deepEqual(second.filter(member => first.includes(member)), []);

  const { 'sys_app/demo-app': _app, 'sys_script_include/authored': _authored, ...plain } = records;
  const appYaml = DEFAULT_APP_JS.replace('"x_1_demo"', '"global"').replace(/,\s*"sys_id": "[^"]+"/, '');
  const global = rows({ appYaml, records: plain, code: {} }).filter(row => row.table !== 'sys_choice_set');
  assert.equal(global.length, 6);
  assert.deepEqual(global.filter(row => row.sys_package || row.sys_scope), []);
});

test('an app.js version that differs from the sys_app record, and a new table with no dictionary row of its own, are refused before anything is written', async (t) => {
  const root = writeAppProject(t, happyProjectSpec({ appYaml: versionedAppJs('1.2.0'), records: { 'sys_app/demo-app': APP_ROW } }));
  const out = path.join(root, 'app.xml');
  const run = spawnSync(process.execPath, [CLI, 'app', 'build', '--dir', root, '--out', out, '--json'], {
    encoding: 'utf8', timeout: 30000, env: cliEnv(root),
  });
  assert.equal(run.status, 1, run.stdout);
  assert.match(run.stdout + run.stderr, /records\/sys_app\/demo-app\.json: fields\.version \\"1\.1\.0\\" differs from app\.version \\"1\.2\.0\\" in app\.js/);
  assert.equal(fs.existsSync(out), false, 'no artifact');

  // The installer makes a new table from the table's own sys_dictionary row. Without one the
  // sys_db_object record and the columns land, every record verifies, and there is no table.
  const TABLE = 'x_1_demo_loan';
  const table = { sys_id: '1'.repeat(32), table: 'sys_db_object', fields: { name: TABLE, label: 'Loan' } };
  const column = { sys_id: '2'.repeat(32), table: 'sys_dictionary', fields: { name: TABLE, element: 'state', internal_type: 'string' } };
  const own = { sys_id: '3'.repeat(32), table: 'sys_dictionary', fields: { name: TABLE, internal_type: 'collection' } };
  const project = (records, backend = 'package') => writeAppProject(t, {
    appYaml: versionedAppJs('1.1.0').replace(/"backend": "[^"]+"/, `"backend": "${backend}"`), records, code: {},
  });
  const without = { 'sys_db_object/loan': table, 'sys_dictionary/state': column };
  const complete = { ...without, 'sys_dictionary/loan': own };
  const columns = { name: {}, label: {}, element: {}, internal_type: {} };
  const schema = { tables: { sys_db_object: columns, sys_dictionary: columns }, hierarchy: {} };
  // An instance that answers a read of the table as `status` says, and records anything past the checks.
  const instance = (status) => {
    const calls = [];
    const limits = [];
    return {
      calls,
      limits,
      baseURL: 'https://demo.example',
      async listStrict(name, params) {
        calls.push(name);
        if (name === 'sys_db_object' && params.get('sysparm_query')?.startsWith('name=')) return [{ name: params.get('sysparm_query').slice(5), sys_id: '9'.repeat(32) }];
        if (name === 'sys_dictionary' && params.get('sysparm_query')?.startsWith('nameIN')) return Object.keys(columns).map(element => ({ name: params.get('sysparm_query').split(/nameIN|\^/)[1], element, internal_type: 'string' }));
        if (name === TABLE) limits.push(params.get('sysparm_limit'));
        if (name === TABLE && status) throw Object.assign(new Error(status === 400 ? `Invalid table ${TABLE}` : 'Access denied'), { status });
        return [];
      },
      async list(name) { calls.push(name); return []; },
      async rawRequest(url) { calls.push(`raw ${url}`); throw Object.assign(new Error('past the checks'), { status: 404 }); },
      async _warmSession() { calls.push('session'); throw new Error('past the checks'); },
    };
  };
  const refusal = ({ root: dir }) => `records/sys_db_object/loan.json: the instance has no table ${TABLE}, and the project has no sys_dictionary record for the table itself, `
    + `so installing it would not create the table. Add one: jsn app add sys_dictionary --dir ${quoteShellArg(dir)} -f name=${TABLE} -f internal_type=collection`;
  const read = records => readAppProject(project(records));
  const deploy = (sdk, records, loaded = read(records)) => deployAppPackage({ sdk, project: loaded, schema });
  const bare = read(without);

  const missing = instance(400);
  await assert.rejects(deploy(missing, null, bare), error => error.code === 'invalid_project' && assert.deepEqual(error.errors, [refusal(bare)]) === undefined);
  assert.deepEqual([missing.calls, missing.limits], [[TABLE], ['1']], 'one bounded read, and no upload');
  await assert.rejects(deploy(instance(400), { ...without, 'sys_dictionary/loan': { ...own, fields: { ...own.fields, internal_type: 'string' } } }), { code: 'invalid_project' });
  assert.deepEqual((await planAppPackage({ sdk: instance(400), project: bare, schema })).problems, [refusal(bare)]);
  const checked = path.join(root, 'checked.zip');
  const app = sdk => ({ sdk, requireInstance() {}, getEffectiveInstance: () => 'https://demo.example' });
  const check = (dir, sdk) => appSubcommand('build').run({ dir, out: checked, checkSchema: true, 'check-schema': true }, app(sdk));
  await assert.rejects(check(bare.root, instance(400)), error => assert.deepEqual(error.errors, [refusal(bare)]) === undefined);
  assert.equal(fs.existsSync(checked), false, 'no artifact');

  // The table's own row, a table the instance has, and one it has but will not show all go on to the upload.
  for (const [status, records] of [[400, complete], [0, without], [403, without]]) {
    await assert.rejects(deploy(instance(status), records), /past the checks/);
  }
  // A read that failed for another reason is neither.
  const down = instance(500);
  const unread = `Could not tell whether the instance has the table ${TABLE}: Access denied`;
  await assert.rejects(deploy(down, without), { status: 500, message: unread });
  assert.deepEqual(down.calls, [TABLE]);
  const typo = read({ ...without, 'sys_dictionary/state': { ...column, fields: { ...column.fields, colour: 'red' } } });
  const { problems } = await planAppPackage({ sdk: instance(500), project: typo, schema });
  assert.equal(problems.length, 2);
  assert.match(problems[0], /colour/);
  assert.equal(problems[1], unread, 'the field problem is kept');

  // Without an instance a build cannot tell a new table from a change to an old one, so it says what to add.
  // An update set is only ever warned about.
  for (const backend of ['package', 'update-set']) {
    const about = result => (result.data.warnings ?? []).filter(line => line.includes(TABLE));
    const build = dir => appSubcommand('build').run({ dir, out: path.join(root, `app-${backend}`) });
    const dir = project(without, backend);
    const warning = `records/sys_db_object/loan.json: no sys_dictionary record for the table ${TABLE} itself. `
      + `If ${TABLE} is new on the target, it may not be created without one: jsn app add sys_dictionary --dir ${quoteShellArg(dir)} -f name=${TABLE} -f internal_type=collection`;
    assert.deepEqual(about(await build(dir)), [warning], backend);
    assert.deepEqual(about(await build(project(complete, backend))), [], backend);
    if (backend === 'update-set') assert.deepEqual(about(await check(dir, instance(400))), [warning], 'checked update set');
  }

  // After the install the table is probed by the name on the installed row.
  const verifyInstance = status => {
    const loaded = read(complete);
    return {
      async list(name, params) {
        if (name === 'sys_app') return [];
        const query = params.get('sysparm_query') || '';
        const sysId = query.startsWith('sys_id=') ? query.slice('sys_id='.length) : '';
        const record = loaded.records.find(entry => entry.table === name && entry.sys_id === sysId);
        return record ? [{ sys_id: sysId, sys_scope: APP_SYS_ID, ...record.fields }] : [];
      },
      async listStrict(name) {
        if (name === TABLE) {
          if (status) throw Object.assign(new Error(status === 400 ? `Invalid table ${TABLE}` : 'Access denied'), { status });
          return [];
        }
        return [];
      },
    };
  };
  const gone = new RegExp(`sys_db_object/${table.sys_id}: the installed table ${TABLE} does not exist: Invalid table ${TABLE}`);
  const mismatches = async status => (await verifyInstall({ sdk: verifyInstance(status), project: read(complete), before: new Map() })).mismatches;
  assert.ok((await mismatches(400)).some(line => gone.test(line)));
  assert.ok(!(await mismatches(0)).some(line => gone.test(line)));

  await scenarioPackagedTableVerification(t);
});
