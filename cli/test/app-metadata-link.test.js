// Tests for the package wrapping decision (cli/src/app-metadata-link.js) and
// the sys_metadata_link documents app-build-package.js emits for it.
//
// The decision is asserted per supported table, and the coverage check is the
// same function the test uses — so adding a table to SUPPORTED_RECORD_TABLES
// without a decision fails here rather than being implied by a list that only
// the test knows about. The wrapper's shape is asserted by parsing the emitted
// document and its payload as XML, not by matching the writer's own string.
//
// Nothing here touches an instance: the project fixtures are directories, the
// build is pure, and the CLI cases run with jsn's version/skill checks off.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { SaxesParser } from 'saxes';
import { readAppProject } from '../src/app-project.js';
import {
  buildAppPackage, buildPackageZip, buildRecordXml, recordVerificationFields,
} from '../src/app-build-package.js';
import {
  METADATA, WRAPPED, SUPPORTED_RECORD_TABLES, buildMetadataLinkXml, decisionFor,
  defaultWrappedWarning, metadataLinkSysId, metadataLinkXmlPath, missingDecisions,
} from '../src/app-metadata-link.js';
import {
  writeAppProject, happyProjectSpec, cliEnv, SYS_ID_A, SYS_ID_B, APP_SYS_ID,
} from './support/app-project-fixtures.js';

const CLI = path.resolve('bin/jsn.js');
const NOW = new Date('2026-11-26T12:34:56Z');
const PACKAGE_APP_YAML = `export default ${JSON.stringify({
  version: 1,
  app: { name: 'Demo App', scope: 'x_1_demo', sys_id: APP_SYS_ID, version: '1.0.0' },
  backend: 'package',
  description: 'Demo app for tests',
}, null, 2)};\n`;
const GROUP_ID = 'c'.repeat(32);

/** A project with one metadata record and one record on a data table. */
function mixedProject(t) {
  const root = writeAppProject(t, happyProjectSpec({
    appYaml: PACKAGE_APP_YAML,
    records: {
      'sys_user_group/support': {
        sys_id: GROUP_ID,
        table: 'sys_user_group',
        fields: { name: 'Support', description: 'Owns the demo queue' },
      },
    },
  }));
  return { root, project: readAppProject(root) };
}

/** A project whose only extra record is on a table with no evidenced decision. */
function undecidedProject(t) {
  const root = writeAppProject(t, happyProjectSpec({
    appYaml: PACKAGE_APP_YAML,
    records: {
      'x_demo_undecided/unreviewed': {
        sys_id: GROUP_ID,
        table: 'x_demo_undecided',
        fields: { short_description: 'Not yet decided' },
      },
    },
  }));
  return { root, project: readAppProject(root) };
}

/** Parse one record_update document into its root, record element and values. */
function parseXml(xml) {
  const parser = new SaxesParser();
  const stack = [];
  const values = {};
  const attributes = {};
  let root = null;
  let record = null;
  let text = '';
  parser.on('error', error => { throw error; });
  parser.on('opentag', node => {
    stack.push(node.name);
    if (stack.length === 1) root = node.name;
    if (stack.length === 2) record = node.name;
    if (stack.length === 3) attributes[node.name] = node.attributes;
    text = '';
  });
  parser.on('text', value => { text += value; });
  parser.on('cdata', value => { text += value; });
  parser.on('closetag', node => {
    const name = typeof node === 'string' ? node : node.name;
    if (stack.length === 3) values[name] = text;
    stack.pop();
    text = '';
  });
  parser.write(xml).close();
  return { root, record, values, attributes, hasCdata: xml.includes('CDATA') };
}

/** The package entry for a record, by archive name. */
function entryFor(entries, name) {
  const found = entries.find(item => item.name === `/${name}`);
  assert.ok(found, `expected entry /${name} in ${entries.map(item => item.name).join(', ')}`);
  return found.bytes.toString('utf8');
}

// ── the decision table ───────────────────────────────────────────────────

test('every supported table has an explicit decision, and the coverage check catches a table added without one', () => {
  assert.ok(SUPPORTED_RECORD_TABLES.length > 0, 'the coverage list is not empty');

  // This is the assertion that fails when a supported table is added without a
  // decision. It is not decorative: missingDecisions() is the only coverage
  // mechanism in the module, and the next case drives the same function.
  assert.deepEqual(missingDecisions(SUPPORTED_RECORD_TABLES), [],
    'every supported table must be present in app-metadata-link.js');

  for (const table of SUPPORTED_RECORD_TABLES) {
    const decision = decisionFor(table);
    assert.equal(decision.explicit, true, `${table}: an explicit entry, not the default`);
    assert.ok([METADATA, WRAPPED].includes(decision.decision), `${table}: a known outcome`);
    assert.ok(decision.reason.length > 20, `${table}: carries the reason that decided it`);
    assert.match(decision.evidence, /sdk-core@4\.14\.3|command-families\.js/,
      `${table}: cites the evidence it was decided on`);
  }

  // Deliberate failure: a newly supported table with no entry is reported by
  // the same checker. If this ever returns [], the coverage assertion above is
  // vacuous and the test fails here instead.
  const withNewTable = [...SUPPORTED_RECORD_TABLES, 'sys_ui_policy_future'];
  assert.deepEqual(missingDecisions(withNewTable), ['sys_ui_policy_future'],
    'a table added to the supported list without a decision must be reported');
  assert.notDeepEqual(missingDecisions(withNewTable), []);
});

test('metadata tables are emitted as themselves and data tables are wrapped', () => {
  for (const table of ['sys_script', 'sys_script_include', 'sys_dictionary', 'sys_user_role']) {
    assert.equal(decisionFor(table).decision, METADATA, `${table}: already tracked as app metadata`);
  }
  for (const table of ['sys_user', 'sys_user_group', 'sys_attachment', 'sys_choice']) {
    assert.equal(decisionFor(table).decision, WRAPPED, `${table}: needs a snapshot to upgrade`);
  }
});

test('an undecided table defaults to wrapped and says the default was used', () => {
  const decision = decisionFor('sys_ui_policy_unknown_to_this_release');
  assert.equal(decision.decision, WRAPPED);
  assert.equal(decision.explicit, false);
  assert.match(decision.reason, /no per-table decision/);
  assert.ok(decision.evidence, 'the default still cites the document shape it emits');

  const warning = defaultWrappedWarning('sys_ui_policy_unknown_to_this_release');
  assert.match(warning, /"sys_ui_policy_unknown_to_this_release": no per-table wrapping decision/);
  assert.match(warning, /wrapped in a sys_metadata_link by default/);
  assert.match(warning, /cli\/src\/app-metadata-link\.js/);
});

// ── the emitted snapshot ─────────────────────────────────────────────────

test('a data-table record ships as a sys_metadata_link whose payload is the unchanged record', (t) => {
  const { project } = mixedProject(t);
  const { entries, warnings } = buildAppPackage(project, { now: NOW });
  const record = project.records.find(item => item.table === 'sys_user_group');

  const linkPath = metadataLinkXmlPath(record);
  assert.equal(linkPath, `update/sys_metadata_link_${metadataLinkSysId(record)}.xml`);
  assert.deepEqual(entries.map(item => item.name), [
    '/package_inventory.csv',
    `/scope/sys_app_${APP_SYS_ID}.xml`,
    `/update/sys_script_${SYS_ID_A}.xml`,
    `/update/sys_script_include_${SYS_ID_B}.xml`,
    `/${linkPath}`,
  ]);
  assert.equal(entries.some(item => item.name.endsWith(`/update/sys_user_group_${GROUP_ID}.xml`)), false,
    'the bare data-table document is not also emitted');

  // The explicit decision is not a default, so the build warns about nothing.
  assert.deepEqual(warnings, []);

  const doc = parseXml(entryFor(entries, linkPath));
  assert.equal(doc.root, 'record_update');
  assert.equal(doc.record, 'sys_metadata_link');
  assert.equal(doc.values.sys_id, metadataLinkSysId(record));
  assert.equal(doc.values.sys_scope, APP_SYS_ID);
  assert.equal(doc.attributes.sys_scope.display_value, 'x_1_demo');
  assert.equal(doc.values.sys_update_name, `sys_metadata_link_${metadataLinkSysId(record)}`);
  assert.equal(doc.values.directory, 'update', 'the "New Install and Upgrades" folder');
  assert.equal(doc.values.documentkey, GROUP_ID, 'the row the snapshot creates');
  assert.equal(doc.values.tablename, 'sys_user_group');
  assert.equal(doc.values.sys_name, 'Support', 'the label is the authored name');
  assert.equal(doc.hasCdata, false, 'the payload is escaped text, not CDATA');

  // The payload decodes to the record's identity and content: same sys_id,
  // same authored fields, same code — and no package bookkeeping, which is
  // what the reference snapshot payload carries.
  assert.equal(doc.values.payload, buildRecordXml(record, project.app, { packageFields: false }));
  const inner = parseXml(doc.values.payload);
  assert.equal(inner.root, 'record_update');
  assert.equal(inner.record, 'sys_user_group');
  const expected = recordVerificationFields(record, project.app)
    .filter(field => field.name !== 'sys_scope' && field.name !== 'sys_update_name');
  assert.deepEqual(Object.keys(inner.values), expected.map(field => field.name),
    'the payload carries every authored field, in document order');
  for (const field of expected) {
    assert.equal(inner.values[field.name], field.value, `${field.name}: payload value is unchanged`);
  }
  assert.equal(inner.values.sys_id, GROUP_ID);
  assert.equal(Object.hasOwn(inner.values, 'sys_scope'), false,
    'the installer scopes the row from the snapshot; the payload carries no write instruction');
  assert.equal(Object.hasOwn(inner.values, 'sys_update_name'), false);
});

test('an undecided table is wrapped and its default is surfaced once in the build result', (t) => {
  const { project } = undecidedProject(t);
  const { entries, warnings } = buildAppPackage(project, { now: NOW });
  const record = project.records.find(item => item.table === 'x_demo_undecided');

  assert.deepEqual(entries.map(item => item.name), [
    '/package_inventory.csv',
    `/scope/sys_app_${APP_SYS_ID}.xml`,
    `/update/sys_script_${SYS_ID_A}.xml`,
    `/update/sys_script_include_${SYS_ID_B}.xml`,
    `/${metadataLinkXmlPath(record)}`,
  ]);
  assert.deepEqual(warnings, [defaultWrappedWarning('x_demo_undecided')]);

  const doc = parseXml(entryFor(entries, metadataLinkXmlPath(record)));
  assert.equal(doc.values.directory, 'update');
  assert.equal(doc.values.tablename, 'x_demo_undecided');
  assert.equal(doc.values.sys_name, GROUP_ID, 'no name/title/sys_name field falls back to the id');
});

test('a metadata-table record is not wrapped and produces no warning', (t) => {
  const root = writeAppProject(t, happyProjectSpec({ appYaml: PACKAGE_APP_YAML }));
  const project = readAppProject(root);
  const { entries, warnings } = buildAppPackage(project, { now: NOW });

  assert.deepEqual(warnings, []);
  assert.ok(entries.some(item => item.name === `/update/sys_script_${SYS_ID_A}.xml`));
  assert.equal(entries.some(item => item.name.includes('sys_metadata_link')), false);
});

test('a rebuild of a package with a wrapped record is byte-identical', (t) => {
  const { project } = mixedProject(t);
  const first = buildAppPackage(project, { now: NOW });
  const second = buildAppPackage(project, { now: NOW });

  assert.deepEqual(first.entries.map(item => item.name), second.entries.map(item => item.name));
  first.entries.forEach((item, index) => {
    assert.ok(item.bytes.equals(second.entries[index].bytes), `${item.name}: entry bytes are stable`);
  });
  assert.equal(first.inventory, second.inventory);
  assert.deepEqual(first.warnings, second.warnings);

  // The link sys_id is derived from the record, not from the clock or a random
  // source: a redeploy updates the same snapshot instead of adding another.
  const record = project.records.find(item => item.table === 'sys_user_group');
  assert.equal(metadataLinkSysId(record), metadataLinkSysId({ ...record }));
  assert.equal(buildMetadataLinkXml({
    record, app: project.app, appSysId: APP_SYS_ID,
    innerXml: buildRecordXml(record, project.app, { packageFields: false }),
  }), entryFor(first.entries, metadataLinkXmlPath(record)));

  assert.ok(buildPackageZip(project, { now: NOW }).zip.equals(buildPackageZip(project, { now: NOW }).zip));
});

// ── the refusal path ─────────────────────────────────────────────────────

test('a wrapped decision with no evidenced payload refuses the build with the documented message', (t) => {
  const { project } = mixedProject(t);
  assert.throws(
    () => buildAppPackage(project, {
      now: NOW,
      // The seam models the one future mistake the guard exists for: an entry
      // that says "wrap it" without saying where the shape came from.
      wrapping: () => ({ decision: WRAPPED, reason: 'test', evidence: null, explicit: true }),
    }),
    (error) => {
      assert.equal(error.code, 'invalid_project');
      assert.match(error.message, /the sys_metadata_link payload for this table is not yet evidenced/);
      assert.match(error.message, /sys_user_group/);
      return true;
    },
  );
});

// ── the CLI surfaces the default ─────────────────────────────────────────

test('jsn app build reports a defaulted wrapping decision in JSON and in the summary', (t) => {
  const { root } = undecidedProject(t);
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsn-app-link-out-'));
  t.after(() => fs.rmSync(outDir, { recursive: true, force: true }));
  const env = cliEnv(root);

  const json = spawnSync(process.execPath, [CLI, 'app', 'build', '--dir', root, '--backend', 'package',
    '--out', path.join(outDir, 'demo.zip'), '--json'], { encoding: 'utf8', timeout: 30000, env });
  assert.equal(json.status, 0, json.stderr);
  const envelope = JSON.parse(json.stdout);
  assert.equal(envelope.ok, true);
  assert.deepEqual(envelope.data.warnings, [defaultWrappedWarning('x_demo_undecided')]);

  const text = spawnSync(process.execPath, [CLI, 'app', 'build', '--dir', root, '--backend', 'package',
    '--out', path.join(outDir, 'demo.zip'), '--format', 'styled'], { encoding: 'utf8', timeout: 30000, env });
  assert.equal(text.status, 0, text.stderr);
  // A pipe defaults to the JSON envelope; `styled` is the human summary path.
  const plain = text.stdout.split(String.fromCharCode(27)).join('').replace(/\[[0-9;]*m/g, '');
  assert.match(plain, /warning: table "x_demo_undecided": no per-table wrapping decision/);
});