// Field validation against the target table's dictionary (issue #767).
//
// An unknown XML element is ignored by the installer, so a typo'd field name
// used to ship as a "successful" deploy. These cases pin the two ways a build
// can check (an offline `--schema` cache and a read-only `--check-schema`
// dictionary read), the fact that a plain build says what it did not check, and
// the deploy rule that a schema rejection happens before the upload processor
// is asked to install anything.
//
// The CLI cases spawn bin/jsn.js with the shared fixture environment; the
// deploy and dictionary cases use a fake transport at the same SDK seam as
// cli/test/app-deploy.test.js. Nothing here resolves a hostname or opens a
// socket, and no case writes to an instance.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { SDKClient } from '../src/sdk.js';
import { readAppProject } from '../src/app-project.js';
import { deployAppPackage } from '../src/app-deploy.js';
import {
  checkRecordsAgainstSchema, loadSchemaFile, nearestColumn, normalizeSchema, readInstanceSchema,
  validateRecordsAgainstSchema,
} from '../src/app-schema.js';
import {
  writeAppProject, happyProjectSpec, cliEnv, SYS_ID_A, SYS_ID_B, APP_SYS_ID,
} from './support/app-project-fixtures.js';

// Resolve against this file, not the working directory: the suite runs from
// cli/ (npm test) and the brief's focused command runs from the repository
// root, and a spawned CLI must work from both.
const CLI = path.resolve(import.meta.dirname, '..', 'bin', 'jsn.js');
const INSTANCE = 'https://dev00000.service-now.com';

// The shared fixture app.yaml is an update-set project with no app.version.
const PACKAGE_APP_YAML = `export default ${JSON.stringify({
  version: 1,
  app: { name: 'Demo App', scope: 'x_1_demo', sys_id: APP_SYS_ID, version: '1.2.3' },
  backend: 'package',
}, null, 2)};\n`;

// Every column the fixture records use, plus the columns the rejection cases
// point at. `script` is a code field in both records.
function baseSchema(extra = {}) {
  return {
    version: 1,
    source: 'sys_dictionary',
    tables: {
      sys_script: {
        name: { type: 'string' },
        active: { type: 'boolean' },
        order: { type: 'integer' },
        condition: { type: 'string' },
        script: { type: 'script' },
        collection: { type: 'reference', reference: 'sys_db_object' },
        other_id: { type: 'reference', reference: 'sys_script_include' },
        assigned_to: { type: 'reference', reference: 'sys_user' },
        sys_scope: { type: 'reference', reference: 'sys_scope' },
      },
      sys_script_include: {
        name: { type: 'string' },
        api_name: { type: 'string' },
        script: { type: 'script' },
      },
      ...extra,
    },
  };
}

function writeSchema(t, doc) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsn-app-schema-file-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'schema.json');
  fs.writeFileSync(file, typeof doc === 'string' ? doc : JSON.stringify(doc, null, 2));
  return file;
}

function outDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsn-app-schema-out-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function runBuild(root, args, env = {}) {
  return spawnSync(process.execPath, [CLI, 'app', 'build', '--dir', root, '--json', ...args], {
    encoding: 'utf8', timeout: 30000, env: cliEnv(root, env),
  });
}

/**
 * A failing CLI run's message.
 *
 * `invalid_project` is a project error, not a usage error: the CLI prints it as
 * human text on stderr (the pre-existing contract these tests pin). A usage
 * error in --json mode is the structured envelope on stdout.
 */
function failure(run) {
  if (run.stdout.trim().startsWith('{')) {
    const envelope = JSON.parse(run.stdout);
    assert.equal(envelope.ok, false, run.stdout + run.stderr);
    return envelope;
  }
  assert.notEqual(run.status, 0, run.stdout + run.stderr);
  return { ok: false, code: 'invalid_project', error: run.stderr, hint: '' };
}

// ── the cache format ────────────────────────────────────────────────────

test('a versioned cache is normalized, and an empty table is known but unchecked', (t) => {
  const file = writeSchema(t, {
    version: 1,
    source: 'sys_dictionary',
    tables: { sys_script: { name: { type: 'string' }, script: { type: 'script' } }, sys_empty: {} },
  });
  const schema = loadSchemaFile(file);
  assert.deepEqual(schema, {
    version: 1,
    source: 'sys_dictionary',
    tables: {
      sys_script: { name: { type: 'string' }, script: { type: 'script' } },
      sys_empty: {},
    },
  });

  // A known table with no readable columns is unchecked, not a table of typos.
  const errors = validateRecordsAgainstSchema({
    app: { sys_id: APP_SYS_ID },
    records: [{ table: 'sys_empty', file: 'records/sys_empty/one.json', sys_id: SYS_ID_A, fields: { anything: 'x' }, code: {} }],
  }, schema);
  assert.deepEqual(errors, []);
  const outcome = checkRecordsAgainstSchema({
    app: { sys_id: APP_SYS_ID },
    records: [{ table: 'sys_empty', file: 'records/sys_empty/one.json', sys_id: SYS_ID_A, fields: {}, code: {} }],
  }, schema);
  assert.equal(outcome.checked, 0);
  assert.equal(outcome.tables, 1);
});

test('a malformed cache is a usage error naming the file', (t) => {
  const cases = [
    ['not json at all {', /is not valid JSON/],
    [{ version: 2, tables: {} }, /has version 2/],
    [{ version: 1 }, /has no "tables" object/],
    [{ version: 1, tables: [] }, /has no "tables" object/],
    [{ version: 1, tables: { sys_script: 'nope' } }, /invalid column map for table "sys_script"/],
    [{ version: 1, tables: { sys_script: { name: 'string' } } }, /invalid entry for sys_script\.name/],
    [{ version: 1, tables: {}, hierarchy: [] }, /invalid "hierarchy" map/],
    [{ version: 1, tables: {}, hierarchy: { incident: 'task' } }, /invalid hierarchy for table "incident"/],
    [{ version: 1, tables: {}, hierarchy: { incident: ['task', 1] } }, /invalid hierarchy for table "incident"/],
    [[], /must be a JSON object/],
  ];
  for (const [doc, pattern] of cases) {
    const file = writeSchema(t, doc);
    assert.throws(() => loadSchemaFile(file), error => {
      assert.equal(error.code, 'usage_error');
      assert.match(error.message, /schema cache/);
      assert.ok(error.message.includes(file), `message must name ${file}: ${error.message}`);
      assert.match(error.message, pattern);
      return true;
    });
  }
});

test('the nearest column suggestion is bounded and deterministic', () => {
  const columns = ['name', 'active', 'order', 'condition', 'script', 'collection'];
  assert.equal(nearestColumn('nam', columns), 'name');
  assert.equal(nearestColumn('actve', columns), 'active');
  assert.equal(nearestColumn('scrupt', columns), 'script');
  assert.equal(nearestColumn('completely_unrelated', columns), '');
  assert.equal(nearestColumn('zzz', columns), '');
});

// ── build: a schema that passes, and the flags ──────────────────────────

test('a build with a schema validates every record and reports the counts', (t) => {
  const root = writeAppProject(t, happyProjectSpec({ appYaml: PACKAGE_APP_YAML }));
  const schema = writeSchema(t, baseSchema());
  const dir = outDir(t);
  const run = runBuild(root, ['--backend', 'package', '--schema', schema, '--out', path.join(dir, 'demo.zip')]);
  assert.equal(run.status, 0, run.stderr);

  const envelope = JSON.parse(run.stdout);
  assert.equal(envelope.ok, true);
  assert.deepEqual(envelope.data.checks, {
    schema: {
      checked: true,
      source: 'file',
      file: schema,
      tables: 2,
      records_checked: 2,
      unverified_references: 0,
    },
  });
  assert.ok(fs.existsSync(path.join(dir, 'demo.zip')));
});

test('the human summary says what a fully offline build did not check', (t) => {
  const root = writeAppProject(t, happyProjectSpec());
  const dir = outDir(t);
  const run = spawnSync(process.execPath, [CLI, 'app', 'build', '--dir', root, '--out', path.join(dir, 'app.xml'), '--styled'], {
    encoding: 'utf8', timeout: 30000, env: cliEnv(root),
  });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /schema: not checked \(fully offline build: record fields were not validated\)/);
});

test('a reference accepts a packaged record on a child table', (t) => {
  const schema = writeSchema(t, {
    ...baseSchema({
      incident: {
        short_description: { type: 'string' },
        parent_task: { type: 'reference', reference: 'task' },
        caller: { type: 'reference', reference: 'sys_user' },
      },
    }),
    hierarchy: { incident: ['incident', 'task'] },
  });
  const records = {
    'incident/parent': {
      sys_id: '3'.repeat(32), table: 'incident',
      fields: { short_description: 'Parent', parent_task: '4'.repeat(32) },
    },
    'incident/child': { sys_id: '4'.repeat(32), table: 'incident', fields: { short_description: 'Child' } },
  };

  const root = writeAppProject(t, happyProjectSpec({ appYaml: PACKAGE_APP_YAML, records }));
  const dir = outDir(t);
  const run = runBuild(root, ['--backend', 'package', '--schema', schema, '--out', path.join(dir, 'demo.zip')]);
  assert.equal(run.status, 0, run.stdout + run.stderr);
  const envelope = JSON.parse(run.stdout);
  assert.equal(envelope.data.checks.schema.unverified_references, 0, 'the ancestor is a valid target');
  assert.ok(fs.existsSync(path.join(dir, 'demo.zip')));
});

test('without a hierarchy a child-table reference is unverified, not rejected', (t) => {
  const schema = writeSchema(t, baseSchema({
    incident: {
      short_description: { type: 'string' },
      parent_task: { type: 'reference', reference: 'task' },
    },
  }));
  const root = writeAppProject(t, happyProjectSpec({
    appYaml: PACKAGE_APP_YAML,
    records: {
      'incident/parent': {
        sys_id: '3'.repeat(32), table: 'incident',
        fields: { short_description: 'Parent', parent_task: '4'.repeat(32) },
      },
      'incident/child': { sys_id: '4'.repeat(32), table: 'incident', fields: { short_description: 'Child' } },
    },
  }));
  const dir = outDir(t);
  const run = runBuild(root, ['--backend', 'package', '--schema', schema, '--out', path.join(dir, 'demo.zip')]);
  assert.equal(run.status, 0, run.stdout + run.stderr);
  const envelope = JSON.parse(run.stdout);
  assert.equal(envelope.data.checks.schema.unverified_references, 1);
});

test('a known hierarchy still rejects a reference the target does not extend', (t) => {
  const schema = writeSchema(t, {
    ...baseSchema({
      incident: {
        short_description: { type: 'string' },
        caller: { type: 'reference', reference: 'sys_user' },
      },
    }),
    hierarchy: { incident: ['incident', 'task'] },
  });
  const root = writeAppProject(t, happyProjectSpec({
    appYaml: PACKAGE_APP_YAML,
    records: {
      'incident/parent': {
        sys_id: '3'.repeat(32), table: 'incident',
        fields: { short_description: 'Parent', caller: '4'.repeat(32) },
      },
      'incident/child': { sys_id: '4'.repeat(32), table: 'incident', fields: { short_description: 'Child' } },
    },
  }));
  const run = runBuild(root, ['--backend', 'package', '--schema', schema, '--out', path.join(outDir(t), 'demo.zip')]);
  assert.equal(run.status, 1, run.stdout + run.stderr);
  const envelope = failure(run);
  assert.match(envelope.error, /records\/incident\/parent\.json: fields\.caller references/);
  assert.match(envelope.error, /but incident\.caller references sys_user/);
});


// ── build: every rejection case ─────────────────────────────────────────

test('a typo\'d field name fails, names the file and suggests the column', (t) => {
  const root = writeAppProject(t, happyProjectSpec({
    appYaml: PACKAGE_APP_YAML,
    records: {
      'sys_script/before-query': {
        sys_id: SYS_ID_A,
        table: 'sys_script',
        fields: { nam: 'Before Query', active: true },
        code: { script: 'code/before-query.js' },
      },
    },
  }));
  const schema = writeSchema(t, baseSchema());
  const dir = outDir(t);
  const out = path.join(dir, 'demo.zip');
  const run = runBuild(root, ['--backend', 'package', '--schema', schema, '--out', out]);
  assert.equal(run.status, 1, run.stdout + run.stderr);

  const envelope = failure(run);
  assert.equal(envelope.code, 'invalid_project');
  assert.match(envelope.error, /records\/sys_script\/before-query\.json/);
  assert.match(envelope.error, /fields\.nam is not a column on sys_script/);
  assert.match(envelope.error, /did you mean "name"\?/);
  assert.deepEqual(fs.readdirSync(dir), [], 'a rejected build writes no artifact');
});

test('a typo\'d code field name fails the same way', (t) => {
  const root = writeAppProject(t, happyProjectSpec({
    appYaml: PACKAGE_APP_YAML,
    records: {
      'sys_script/before-query': {
        sys_id: SYS_ID_A,
        table: 'sys_script',
        fields: { name: 'Before Query' },
        code: { scrpt: 'code/before-query.js' },
      },
    },
  }));
  const schema = writeSchema(t, baseSchema());
  const dir = outDir(t);
  const run = runBuild(root, ['--backend', 'package', '--schema', schema, '--out', path.join(dir, 'demo.zip')]);
  assert.equal(run.status, 1, run.stdout + run.stderr);

  const envelope = failure(run);
  assert.match(envelope.error, /records\/sys_script\/before-query\.json/);
  assert.match(envelope.error, /code\.scrpt is not a column on sys_script/);
  assert.match(envelope.error, /did you mean "script"\?/);
  assert.deepEqual(fs.readdirSync(dir), []);
});

test('a package supplies the dictionary for a table it creates', (t) => {
  const table = 'x_1_demo_thing';
  const schema = writeSchema(t, baseSchema({
    sys_db_object: { name: { type: 'string' } },
    sys_dictionary: {
      name: { type: 'string' },
      element: { type: 'string' },
      internal_type: { type: 'string' },
      reference: { type: 'string' },
    },
  }));
  const root = writeAppProject(t, happyProjectSpec({
    appYaml: PACKAGE_APP_YAML,
    records: {
      'sys_db_object/demo-thing': { sys_id: '3'.repeat(32), table: 'sys_db_object', fields: { name: table } },
      'sys_dictionary/demo-thing-name': {
        sys_id: '4'.repeat(32), table: 'sys_dictionary',
        fields: { name: table, element: 'name', internal_type: 'string' },
      },
      [`${table}/one`]: { sys_id: '5'.repeat(32), table, fields: { name: 'One' } },
    },
  }));
  const dir = outDir(t);
  const run = runBuild(root, ['--backend', 'package', '--schema', schema, '--out', path.join(dir, 'demo.zip')]);
  assert.equal(run.status, 0, run.stdout + run.stderr);

  const envelope = JSON.parse(run.stdout);
  assert.equal(envelope.data.checks.schema.package_tables, 1);
  // The two fixture records plus the package table's record.
  assert.equal(envelope.data.checks.schema.records_checked, 5);
  assert.ok(fs.existsSync(path.join(dir, 'demo.zip')));

  // The package dictionary covers only the table it declares: a record on any
  // other table is still rejected.
  const badRoot = writeAppProject(t, happyProjectSpec({
    appYaml: PACKAGE_APP_YAML,
    records: {
      'sys_db_object/demo-thing': { sys_id: '3'.repeat(32), table: 'sys_db_object', fields: { name: table } },
      'x_1_demo_other/one': { sys_id: '4'.repeat(32), table: 'x_1_demo_other', fields: { name: 'One' } },
    },
  }));
  const bad = runBuild(badRoot, ['--backend', 'package', '--schema', schema, '--out', path.join(outDir(t), 'demo.zip')]);
  assert.equal(bad.status, 1, bad.stdout + bad.stderr);
  assert.match(failure(bad).error, /table "x_1_demo_other" is not in the schema/);
});

test('a table with no dictionary entry fails naming the record file', (t) => {
  const root = writeAppProject(t, happyProjectSpec({
    appYaml: PACKAGE_APP_YAML,
    records: {
      'sys_typo/one': {
        sys_id: 'c'.repeat(32),
        table: 'sys_typo',
        fields: { name: 'Nowhere' },
      },
    },
  }));
  const schema = writeSchema(t, baseSchema());
  const run = runBuild(root, ['--backend', 'package', '--schema', schema, '--out', path.join(outDir(t), 'demo.zip')]);
  assert.equal(run.status, 1, run.stdout + run.stderr);

  const envelope = failure(run);
  assert.match(envelope.error, /records\/sys_typo\/one\.json: table "sys_typo" is not in the schema/);
  assert.match(envelope.error, /cannot be checked/);
});

test('a reference to a record file the project rejected fails naming both files', (t) => {
  const root = writeAppProject(t, happyProjectSpec({
    appYaml: PACKAGE_APP_YAML,
    records: {
      'sys_script/before-query': {
        sys_id: SYS_ID_A,
        table: 'sys_script',
        fields: { name: 'Before Query', other_id: SYS_ID_B },
        code: { script: 'code/before-query.js' },
      },
      // Rejected by the project reader: a field value must be a scalar.
      'sys_script_include/demo-helper': {
        sys_id: SYS_ID_B,
        table: 'sys_script_include',
        fields: { name: 'DemoHelper', api_name: { nested: true } },
        code: { script: 'code/demo-helper.js' },
      },
    },
  }));
  const schema = writeSchema(t, baseSchema());
  const run = runBuild(root, ['--backend', 'package', '--schema', schema, '--out', path.join(outDir(t), 'demo.zip')]);
  assert.equal(run.status, 1, run.stdout + run.stderr);

  const envelope = failure(run);
  // The local error that rejected the file, and the reference that points at it.
  assert.match(envelope.error, /records\/sys_script_include\/demo-helper\.json: field "api_name" must be a string/);
  assert.match(envelope.error, /records\/sys_script\/before-query\.json: fields\.other_id references b{32}/);
  assert.match(envelope.error, /a record this project rejected \(records\/sys_script_include\/demo-helper\.json:/);
});

test('a reference to a packaged record on the wrong table fails', (t) => {
  const root = writeAppProject(t, happyProjectSpec({
    appYaml: PACKAGE_APP_YAML,
    records: {
      'sys_script/before-query': {
        sys_id: SYS_ID_A,
        table: 'sys_script',
        fields: { name: 'Before Query', collection: SYS_ID_B },
        code: { script: 'code/before-query.js' },
      },
    },
  }));
  // The cache names the target table's real ancestry. Without a hierarchy the
  // same reference is unverified by design (pinned in the child-table tests
  // below); here the ancestry is known and sys_db_object is not in it.
  const schema = writeSchema(t, { ...baseSchema(), hierarchy: { sys_script_include: ['sys_script_include'] } });
  const run = runBuild(root, ['--backend', 'package', '--schema', schema, '--out', path.join(outDir(t), 'demo.zip')]);
  assert.equal(run.status, 1, run.stdout + run.stderr);

  const envelope = failure(run);
  assert.match(envelope.error, /records\/sys_script\/before-query\.json: fields\.collection references/);
  assert.match(envelope.error, /records\/sys_script_include\/demo-helper\.json \(table sys_script_include\)/);
  assert.match(envelope.error, /but sys_script\.collection references sys_db_object/);
});

test('a foreign sys_scope value fails naming the record and the scope id', (t) => {
  const foreign = 'f'.repeat(32);
  const root = writeAppProject(t, happyProjectSpec({
    records: {
      'sys_script/before-query': {
        sys_id: SYS_ID_A,
        table: 'sys_script',
        fields: { name: 'Before Query', sys_scope: foreign },
        code: { script: 'code/before-query.js' },
      },
    },
  }));
  const schema = writeSchema(t, baseSchema());
  const dir = outDir(t);
  const run = runBuild(root, ['--schema', schema, '--out', path.join(dir, 'app.xml')]);
  assert.equal(run.status, 1, run.stdout + run.stderr);

  const envelope = failure(run);
  assert.match(envelope.error, /records\/sys_script\/before-query\.json: fields\.sys_scope carries sys_scope f{32}/);
  assert.match(envelope.error, new RegExp(`not this app's scope sys_id ${APP_SYS_ID}`));
  assert.deepEqual(fs.readdirSync(dir), []);
});

test('a scope reference other than sys_scope is not an ownership check', () => {
  const foreign = 'f'.repeat(32);
  const schema = normalizeSchema(baseSchema({
    sys_scope_privilege: {
      source_scope: { type: 'reference', reference: 'sys_scope' },
      target_scope: { type: 'reference', reference: 'sys_scope' },
    },
  }), 'schema.json');
  const privilege = checkRecordsAgainstSchema({
    app: { sys_id: APP_SYS_ID },
    records: [{
      table: 'sys_scope_privilege',
      file: 'records/sys_scope_privilege/cross-scope.json',
      sys_id: SYS_ID_A,
      fields: { source_scope: APP_SYS_ID, target_scope: foreign },
      code: {},
    }],
  }, schema);
  // A cross-scope privilege row is supposed to name another application's
  // scope: both ids are references to records outside the package.
  assert.deepEqual(privilege.errors, []);
  assert.equal(privilege.unverified, 2);

  // The element actually named sys_scope keeps the ownership comparison.
  const owned = checkRecordsAgainstSchema({
    app: { sys_id: APP_SYS_ID },
    records: [{
      table: 'sys_script',
      file: 'records/sys_script/before-query.json',
      sys_id: SYS_ID_A,
      fields: { sys_scope: foreign },
      code: {},
    }],
  }, normalizeSchema(baseSchema(), 'schema.json'));
  assert.deepEqual(owned.errors, [
    `records/sys_script/before-query.json: fields.sys_scope carries sys_scope ${foreign}, `
    + `which is not this app's scope sys_id ${APP_SYS_ID}`,
  ]);
});

test('an external reference is counted as unverified, not rejected', (t) => {
  const external = 'e'.repeat(32);
  const root = writeAppProject(t, happyProjectSpec({
    appYaml: PACKAGE_APP_YAML,
    records: {
      'sys_script/before-query': {
        sys_id: SYS_ID_A,
        table: 'sys_script',
        fields: { name: 'Before Query', assigned_to: external },
        code: { script: 'code/before-query.js' },
      },
    },
  }));
  const schema = writeSchema(t, baseSchema());
  const dir = outDir(t);
  const run = runBuild(root, ['--backend', 'package', '--schema', schema, '--out', path.join(dir, 'demo.zip')]);
  assert.equal(run.status, 0, run.stderr);

  const envelope = JSON.parse(run.stdout);
  assert.equal(envelope.data.checks.schema.checked, true);
  assert.equal(envelope.data.checks.schema.records_checked, 2);
  assert.equal(envelope.data.checks.schema.unverified_references, 1);
  assert.ok(fs.existsSync(path.join(dir, 'demo.zip')));
});

test('--schema and --check-schema together are a usage error', (t) => {
  const root = writeAppProject(t, happyProjectSpec({ appYaml: PACKAGE_APP_YAML }));
  const schema = writeSchema(t, baseSchema());
  const run = runBuild(root, ['--backend', 'package', '--schema', schema, '--check-schema']);
  assert.equal(run.status, 2, run.stdout + run.stderr);

  const envelope = failure(run);
  assert.equal(envelope.code, 'usage_error');
  assert.match(envelope.error, /--schema and --check-schema cannot be combined/);
});

// ── the live dictionary read ────────────────────────────────────────────

/** A fake reader: a two-level hierarchy, a table-level row, and two pages. */
function dictionarySdk() {
  const calls = [];
  const sdk = {
    async listStrict(table, params) {
      const query = String(params.get('sysparm_query') || '');
      calls.push({ table, query, offset: params.get('sysparm_offset'), limit: params.get('sysparm_limit') });
      if (table === 'sys_db_object') {
        if (query === 'name=incident') {
          return [{
            name: 'incident',
            sys_id: '1'.repeat(32),
            super_class: { value: '2'.repeat(32) },
          }];
        }
        return [{ name: 'task', sys_id: '2'.repeat(32) }];
      }
      if (table === 'sys_dictionary') {
        const offset = Number(params.get('sysparm_offset') || 0);
        if (offset === 0) {
          // A full page: the reader must ask for the next one.
          const rows = [{ name: 'incident', element: '', internal_type: 'collection', reference: '' }];
          for (let index = 0; index < 999; index += 1) {
            rows.push({ name: 'incident', element: `c${index}`, internal_type: 'string', reference: '' });
          }
          return rows;
        }
        return [
          { name: 'task', element: 'inherited_field', internal_type: 'string', reference: '' },
          { name: 'task', element: 'caller', internal_type: 'reference', reference: 'sys_user' },
          // The child's own definition wins over an inherited one.
          { name: 'incident', element: 'inherited_field', internal_type: 'integer', reference: '' },
        ];
      }
      return [];
    },
  };
  return { sdk, calls };
}

test('the live read expands inheritance and pages through the dictionary', async () => {
  const { sdk, calls } = dictionarySdk();
  const schema = await readInstanceSchema(sdk, ['incident']);

  assert.deepEqual(schema.tables.incident.inherited_field, { type: 'integer' });
  assert.deepEqual(schema.tables.incident.caller, { type: 'reference', reference: 'sys_user' });
  assert.deepEqual(schema.hierarchy, { incident: ['incident', 'task'] });
  assert.equal(Object.hasOwn(schema.tables.incident, ''), false, 'table-level rows are skipped');
  assert.equal(Object.keys(schema.tables.incident).length, 1001);

  const dictionaryCalls = calls.filter(call => call.table === 'sys_dictionary');
  assert.equal(dictionaryCalls.length, 2, 'a full page must be followed by the next');
  assert.equal(dictionaryCalls[1].offset, '1000');
  assert.match(dictionaryCalls[0].query, /nameINincident,task/);
  assert.match(dictionaryCalls[0].query, /elementISNOTEMPTY\^active=true/);
  assert.equal(calls.filter(call => call.table === 'sys_db_object').length, 2, 'the hierarchy is walked to its root');
});

// ── deploy: the schema gate comes before the upload ─────────────────────

const DEPLOY_DICTIONARY = {
  sys_script: {
    name: { type: 'string' }, active: { type: 'boolean' }, order: { type: 'integer' },
    condition: { type: 'string' }, script: { type: 'script' },
  },
  sys_script_include: { name: { type: 'string' }, api_name: { type: 'string' }, script: { type: 'script' } },
};

/** A deploy transport whose upload seam records (or refuses) every request. */
function deploySdk({ dictionary = DEPLOY_DICTIONARY, readError = null } = {}) {
  const calls = [];
  const sdk = new SDKClient(INSTANCE, null);
  sdk._warmSession = async () => {
    calls.push({ kind: 'session' });
    return 'JSESSIONID=session-cookie';
  };
  sdk.rawRequest = async url => {
    calls.push({ kind: 'raw', url });
    throw new Error('the upload processor must never be reached by a rejected schema');
  };
  sdk.listStrict = async (table, params) => {
    calls.push({ kind: 'schema', table });
    if (readError) throw readError;
    if (table === 'sys_db_object') {
      const name = String(params.get('sysparm_query') || '').replace(/^name=/, '');
      return dictionary[name] ? [{ name }] : [];
    }
    if (table === 'sys_dictionary') {
      const names = (String(params.get('sysparm_query') || '').match(/^nameIN([^^]+)/)?.[1] || '').split(',');
      return names.flatMap(name => Object.entries(dictionary[name] || {})
        .map(([element, column]) => ({ name, element, internal_type: column.type, reference: column.reference || '' })));
    }
    return [];
  };
  return { sdk, calls };
}

function typoProject(t) {
  const root = writeAppProject(t, happyProjectSpec({
    appYaml: PACKAGE_APP_YAML,
    records: {
      'sys_script/before-query': {
        sys_id: SYS_ID_A,
        table: 'sys_script',
        fields: { nam: 'Before Query' },
        code: { script: 'code/before-query.js' },
      },
    },
  }));
  return readAppProject(root);
}

test('a deploy with a typo\'d field reads the dictionary, then fails before any upload', async (t) => {
  const project = typoProject(t);
  const { sdk, calls } = deploySdk();

  await assert.rejects(deployAppPackage({ sdk, project }), error => {
    assert.equal(error.code, 'invalid_project');
    assert.match(error.message, /records\/sys_script\/before-query\.json/);
    assert.match(error.message, /fields\.nam is not a column on sys_script/);
    assert.match(error.message, /did you mean "name"\?/);
    return true;
  });

  // The dictionary was read first; the session was never warmed and the upload
  // processor was never called. Two tables means two hierarchy reads and two
  // dictionary reads.
  assert.deepEqual(calls.map(call => call.kind), ['schema', 'schema', 'schema', 'schema']);
  assert.equal(calls.some(call => call.kind === 'raw'), false, 'zero upload requests');
  assert.equal(calls.some(call => call.kind === 'session'), false, 'no session warm-up');
});

test('a deploy fails closed when the dictionary returned no columns', async (t) => {
  const project = typoProject(t);
  const { sdk, calls } = deploySdk({ dictionary: { ...DEPLOY_DICTIONARY, sys_script: {} } });

  await assert.rejects(deployAppPackage({ sdk, project }), error => {
    assert.equal(error.code, 'invalid_project');
    assert.match(error.message, /records\/sys_script\/before-query\.json/);
    assert.match(error.message, /table "sys_script"/);
    assert.match(error.message, /dictionary returned no columns/);
    assert.match(error.hint, /sys_dictionary/);
    assert.match(error.hint, /--schema/);
    return true;
  });
  assert.equal(calls.some(call => call.kind === 'raw'), false, 'zero upload requests');
  assert.equal(calls.some(call => call.kind === 'session'), false, 'no session warm-up');
});

test('a deploy --schema rejects a typo with zero requests of any kind', async (t) => {
  const project = typoProject(t);
  const { sdk, calls } = deploySdk();
  const schema = normalizeSchema(baseSchema(), 'schema.json');

  await assert.rejects(deployAppPackage({ sdk, project, schema }), /fields\.nam is not a column/);
  assert.deepEqual(calls, [], 'an offline cache means the deploy needs no read at all');
});

test('an unreadable dictionary is a hard deploy failure, never a silent skip', async (t) => {
  const project = typoProject(t);
  const denied = Object.assign(new Error('Read access denied for sys_dictionary'), { status: 403 });
  const { sdk, calls } = deploySdk({ readError: denied });

  await assert.rejects(deployAppPackage({ sdk, project }), error => {
    assert.equal(error.code, 'api_error');
    assert.match(error.message, /not uploaded/);
    assert.match(error.hint, /read access/);
    assert.match(error.hint, /sys_dictionary/);
    assert.match(error.hint, /--schema/);
    return true;
  });
  assert.equal(calls.some(call => call.kind === 'raw'), false, 'a failed read must not upload');
});

// ── build --check-schema: the declared read, and nothing else ───────────

/** A build-side fake reader for the fixture tables. */
function buildSchemaSdk({ readError = null } = {}) {
  const calls = [];
  const sdk = {
    async listStrict(table, params) {
      calls.push({ kind: 'schema', table });
      if (readError) throw readError;
      const query = String(params.get('sysparm_query') || '');
      if (table === 'sys_db_object') {
        const name = query.replace(/^name=/, '');
        return DEPLOY_DICTIONARY[name] ? [{ name }] : [];
      }
      if (table === 'sys_dictionary') {
        const names = (query.match(/^nameIN([^^]+)/)?.[1] || '').split(',');
        return names.flatMap(name => Object.entries(DEPLOY_DICTIONARY[name] || {})
          .map(([element, column]) => ({ name, element, internal_type: column.type, reference: column.reference || '' })));
      }
      return [];
    },
    async rawRequest() {
      calls.push({ kind: 'raw' });
      throw new Error('a build must never take a transport path');
    },
  };
  return { sdk, calls };
}

async function runAppCommand(subcommand, args, app) {
  const { yargs } = await import('../src/cli-adapter.js');
  const { appCmd } = await import('../src/commands/app.js');
  await yargs(['app', subcommand, ...args]).strictCommands().strictOptions()
    .option('json', { type: 'boolean' }).option('format', { type: 'string' })
    .option('get', { type: 'string' })
    .option('profile', { type: 'string' }).option('instance', { type: 'string' })
    .command(appCmd(handler => argv => handler(argv, app)))
    .fail((message, error) => { throw error || new Error(message); }).parse();
}

async function runBuildCommand(args, app) {
  return runAppCommand('build', args, app);
}

test('a schema-checked build fails closed when the dictionary returned no columns', (t) => {
  const root = writeAppProject(t, happyProjectSpec({
    appYaml: PACKAGE_APP_YAML,
    records: {
      'sys_script/before-query': {
        sys_id: SYS_ID_A, table: 'sys_script', fields: { name: 'Before Query' },
      },
    },
  }));
  const schema = writeSchema(t, baseSchema({ sys_script: {} }));
  const dir = outDir(t);
  const run = runBuild(root, ['--backend', 'package', '--schema', schema, '--out', path.join(dir, 'demo.zip')]);
  assert.equal(run.status, 1, run.stdout + run.stderr);

  const envelope = failure(run);
  assert.equal(envelope.code, 'invalid_project');
  assert.match(envelope.error, /records\/sys_script\/before-query\.json/);
  assert.match(envelope.error, /no columns were read for table "sys_script"/);
  assert.match(envelope.error, /dictionary returned no columns/);
  assert.deepEqual(fs.readdirSync(dir), [], 'a rejected build writes no artifact');
});

test('a package with no records has nothing to check', () => {
  const outcome = checkRecordsAgainstSchema(
    { app: { sys_id: APP_SYS_ID }, records: [] },
    normalizeSchema(baseSchema(), 'schema.json'),
  );
  assert.deepEqual(outcome, {
    errors: [], unverified: 0, tables: 0, checked: 0, unchecked: [], package_tables: 0,
  });
});

test('jsn app schema writes a cache that an offline build then accepts', async (t) => {
  const root = writeAppProject(t, happyProjectSpec({ appYaml: PACKAGE_APP_YAML }));
  const dir = outDir(t);
  const cache = path.join(dir, 'schema.json');
  const { sdk, calls } = buildSchemaSdk();
  const reports = [];
  const app = {
    sdk,
    requireInstance: () => {},
    getEffectiveInstance: () => INSTANCE,
    ok: (data, opts) => { reports.push({ data, opts }); },
    config: { profiles: {}, activeProfile: null },
  };

  await runAppCommand('schema', ['--dir', root, '--out', cache, '--json'], app);

  const report = reports.at(-1);
  assert.equal(report.data.written_to_instance, false);
  assert.deepEqual(report.data.tables.names, ['sys_script', 'sys_script_include']);
  assert.equal(report.data.records, 2);
  // The suggested next command has to name both paths in the shell the reader
  // is in, so it is quoted by the same helper; assert the paths survive the
  // quoting rather than pinning one platform's quotes.
  const next = report.data.next_commands[0];
  const unquoted = next.replace(/'/g, '');
  assert.ok(next.startsWith('jsn app build --dir '), next);
  assert.ok(unquoted.includes(root), `the suggested build names the project: ${next}`);
  assert.ok(unquoted.includes(cache), `the suggested build names the cache: ${next}`);
  assert.equal(calls.some(call => call.kind === 'raw'), false, 'the producer only reads');

  // The file is a cache the validator accepts, and it carries the columns the
  // records need — not merely valid JSON.
  const written = JSON.parse(fs.readFileSync(cache, 'utf8'));
  assert.equal(written.version, 1);
  assert.deepEqual(Object.keys(written.tables).sort(), ['sys_script', 'sys_script_include']);
  assert.deepEqual(Object.keys(written.tables.sys_script).sort(),
    Object.keys(DEPLOY_DICTIONARY.sys_script).sort());

  const offline = [];
  const offlineApp = {
    sdk: { async listStrict() { throw new Error('an offline build must not read the instance'); } },
    requireInstance: () => { throw new Error('an offline build must not require an instance'); },
    getEffectiveInstance: () => INSTANCE,
    ok: (data, opts) => { offline.push({ data, opts }); },
    config: { profiles: {}, activeProfile: null },
  };
  await runBuildCommand(['--dir', root, '--backend', 'package', '--out', path.join(dir, 'demo.zip'),
    '--schema', cache, '--json'], offlineApp);
  assert.deepEqual(offline.at(-1).data.checks, {
    schema: { checked: true, source: 'file', file: cache, tables: 2, records_checked: 2, unverified_references: 0 },
  });
});

test('jsn app schema writes no cache when the dictionary is unreadable', async (t) => {
  const root = writeAppProject(t, happyProjectSpec({ appYaml: PACKAGE_APP_YAML }));
  const dir = outDir(t);
  const denied = Object.assign(new Error('Read access denied for sys_dictionary'), { status: 403 });
  const { sdk } = buildSchemaSdk({ readError: denied });
  const app = {
    sdk,
    requireInstance: () => {},
    getEffectiveInstance: () => INSTANCE,
    ok: () => { throw new Error('a failed read must not report a written cache'); },
    config: { profiles: {}, activeProfile: null },
  };

  await assert.rejects(
    runAppCommand('schema', ['--dir', root, '--out', path.join(dir, 'schema.json'), '--json'], app),
    error => {
      assert.match(error.message, /No schema cache was written/);
      assert.match(error.hint, /sys_dictionary/);
      return true;
    },
  );
  assert.deepEqual(fs.readdirSync(dir), [], 'a failed read leaves no cache behind');
});

test('jsn app build --check-schema performs only the declared read', async (t) => {
  const root = writeAppProject(t, happyProjectSpec({ appYaml: PACKAGE_APP_YAML }));
  const dir = outDir(t);
  const out = path.join(dir, 'demo.zip');
  const { sdk, calls } = buildSchemaSdk();
  let reported = null;
  let required = 0;
  const app = {
    sdk,
    requireInstance: () => { required += 1; },
    getEffectiveInstance: () => INSTANCE,
    ok: (data, opts) => { reported = { data, opts }; },
    config: { profiles: {}, activeProfile: null },
  };

  await runBuildCommand(['--dir', root, '--backend', 'package', '--out', out, '--json', '--check-schema'], app);

  assert.equal(required, 1, 'the build declares that it needs an instance');
  assert.deepEqual(reported.data.checks, {
    schema: {
      checked: true,
      source: 'instance',
      tables: 2,
      records_checked: 2,
      unverified_references: 0,
    },
  });
  assert.match(reported.opts.summary, /schema: 2 table\(s\) from instance, 2 records checked, 0 unverified references/);
  const readTables = calls.filter(call => call.kind === 'schema').map(call => call.table);
  // The dictionary, then the installed app's version: sys_app by scope, and
  // sys_store_app when the scope has no sys_app row (this fake has neither).
  assert.deepEqual([...new Set(readTables)], ['sys_db_object', 'sys_dictionary', 'sys_app', 'sys_store_app']);
  assert.equal(calls.some(call => call.kind === 'raw'), false, 'the declared read is the only instance contact');
  assert.ok(fs.existsSync(out), 'the local artifact is still written');
});

test('jsn app build --check-schema fails loudly when the dictionary is unreadable', async (t) => {
  const root = writeAppProject(t, happyProjectSpec({ appYaml: PACKAGE_APP_YAML }));
  const dir = outDir(t);
  const denied = Object.assign(new Error('Read access denied for sys_dictionary'), { status: 403 });
  const { sdk } = buildSchemaSdk({ readError: denied });
  const app = {
    sdk,
    requireInstance: () => {},
    getEffectiveInstance: () => INSTANCE,
    ok: () => { throw new Error('a failed schema read must not report success'); },
    config: { profiles: {}, activeProfile: null },
  };

  await assert.rejects(
    runBuildCommand(['--dir', root, '--backend', 'package', '--out', path.join(dir, 'demo.zip'), '--json', '--check-schema'], app),
    error => {
      assert.equal(error.code, 'api_error');
      assert.match(error.message, /were not validated, so nothing was built/);
      assert.match(error.hint, /sys_dictionary/);
      return true;
    },
  );
  assert.deepEqual(fs.readdirSync(dir), [], 'a failed check writes no artifact');
});
