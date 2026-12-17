import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import {
  COMMAND_FAMILIES, YAML_WORKFLOW_TEST, classifyPath, listAllTests,
  parseNameStatus, runSelection, selectAffectedTests,
} from '../scripts/affected-tests.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const { load } = createRequire(new URL('../../cli/package.json', import.meta.url))('js-yaml');
const workflow = name => load(fs.readFileSync(path.join(root, '.github/workflows', name), 'utf8'));
const fileExists = file => fs.existsSync(path.join(root, file));
const allTests = listAllTests(root);

test('mapped command families select focused tests plus every offline YAML mock', () => {
  // Every declared family source and test reference exists in this checkout.
  for (const [name, family] of Object.entries(COMMAND_FAMILIES)) {
    assert.ok(family.tests.length > 0, `${name} must map to at least one test`);
    for (const testFile of family.tests) assert.ok(fileExists(testFile), `missing test ${testFile} in ${name}`);
    for (const source of family.sources) {
      if (source.endsWith('/')) assert.ok(fs.existsSync(path.join(root, source)), `missing source directory ${source}`);
      else assert.ok(fileExists(source), `missing source ${source}`);
    }
  }

  const auth = selectAffectedTests([{ status: 'M', path: 'cli/src/commands/auth.js' }], { fullTestFiles: allTests });
  assert.equal(auth.mode, 'affected');
  assert.equal(auth.fallbackReason, null);
  assert.deepEqual(auth.families, ['auth']);
  assert.ok(auth.selected.includes('cli/test/auth-creds.test.js'));
  assert.ok(auth.selected.includes(YAML_WORKFLOW_TEST), 'offline YAML workflow mocks always run');
  assert.ok(!auth.selected.includes('cli/test/records-bulk.test.js'), 'unrelated families are not selected');
  assert.ok(auth.selected.every(file => fileExists(file)));

  const added = selectAffectedTests([{ status: 'A', path: 'cli/src/flow-trigger-templates.js' }], { fullTestFiles: allTests });
  assert.equal(added.mode, 'affected');
  assert.deepEqual(added.families, ['flows']);
  assert.ok(added.selected.includes('cli/test/flow-trigger-template-create.test.js'));
  assert.ok(added.selected.includes(YAML_WORKFLOW_TEST));
});

test('changed tests run themselves while shared, dependency, fixture and unknown paths fall back full', () => {
  const changedTest = selectAffectedTests([{ status: 'M', path: 'cli/test/records-bulk.test.js' }], { fullTestFiles: allTests });
  assert.equal(changedTest.mode, 'affected');
  assert.deepEqual(changedTest.selected, ['cli/test/records-bulk.test.js', YAML_WORKFLOW_TEST].sort());
  const addedTest = selectAffectedTests([{ status: 'A', path: 'cli/test/new-contract.test.js' }], { fullTestFiles: allTests });
  assert.equal(addedTest.mode, 'affected');
  assert.deepEqual(addedTest.selected, ['cli/test/new-contract.test.js', YAML_WORKFLOW_TEST].sort());

  for (const shared of [
    'cli/src/cli.js',
    'cli/package.json',
    'cli/package-lock.json',
    'cli/scripts/test.mjs',
    'cli/test/helpers/yaml-workflow-mock.js',
    'cli/test/fixtures/fluent-build/flow.json',
    '.github/workflows/cli.yml',
    '.github/scripts/affected-tests.mjs',
    'site/app/models/user.rb',
    'root-unknown.config.js',
  ]) {
    const selection = selectAffectedTests([{ status: 'M', path: shared }], { fullTestFiles: allTests });
    assert.equal(selection.mode, 'full', `${shared} must fall back to full suite`);
    assert.ok(selection.fallbackReason, `${shared} must report a fallback reason`);
    assert.deepEqual(selection.selected, allTests);
  }

  assert.equal(classifyPath('cli/src/unknown-module.js').kind, 'fallback');
  assert.match(classifyPath('cli/src/unknown-module.js').reason, /shared or unknown CLI source/);
});

test('deletions, renames, copies, unhandled statuses and empty diffs fall back full', () => {
  for (const entry of [
    { status: 'D', path: 'cli/test/auth-creds.test.js' },
    { status: 'R100', oldPath: 'cli/src/commands/flows.js', path: 'cli/src/commands/flow.js' },
    { status: 'C100', oldPath: 'cli/test/mcp.test.js', path: 'cli/test/mcp-copy.test.js' },
    { status: 'T', path: 'cli/test/mcp.test.js' },
  ]) {
    const selection = selectAffectedTests([entry], { fullTestFiles: allTests });
    assert.equal(selection.mode, 'full', JSON.stringify(entry));
    assert.ok(selection.fallbackReason);
    assert.deepEqual(selection.selected, allTests);
  }
  const rename = selectAffectedTests([{ status: 'R100', oldPath: 'cli/src/commands/flows.js', path: 'cli/src/commands/flow.js' }], { fullTestFiles: allTests });
  assert.match(rename.fallbackReason, /renamed path/);
  const deleted = selectAffectedTests([{ status: 'D', path: 'cli/src/commands/auth.js' }], { fullTestFiles: allTests });
  assert.match(deleted.fallbackReason, /deleted path/);

  const empty = selectAffectedTests([], { fullTestFiles: allTests });
  assert.equal(empty.mode, 'full');
  assert.match(empty.fallbackReason, /no changed paths/);
  assert.deepEqual(empty.selected, allTests);
});

test('git name-status parser is NUL-safe and preserves rename source paths', () => {
  const parsed = parseNameStatus('M\0cli/src/commands/auth.js\0R100\0cli/test/old name.test.js\0cli/test/new name.test.js\0A\0cli/test/added.test.js\0');
  assert.deepEqual(parsed, [
    { status: 'M', path: 'cli/src/commands/auth.js' },
    { status: 'A', path: 'cli/test/added.test.js' },
    { status: 'R100', oldPath: 'cli/test/old name.test.js', path: 'cli/test/new name.test.js' },
  ]);
});

test('explicit full-suite override logs and selects every offline test', () => {
  const logs = [];
  const selection = runSelection({ all: true, root, log: line => logs.push(line) });
  assert.equal(selection.mode, 'full');
  assert.equal(selection.fallbackReason, 'explicit full-suite override');
  assert.deepEqual(selection.selected, allTests);
  assert.ok(logs.some(line => line.includes('override: running the full CLI test suite')));
  assert.ok(logs.some(line => line.includes(`Selected tests (${allTests.length})`)));
});

test('selector errors fail loudly and never write an empty selection', () => {
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsn-selector-'));
  try {
    assert.throws(() => runSelection({ base: 'not-a-commit', head: 'HEAD', root, log: () => {} }), /could not diff/);
    const cli = spawnSync(process.execPath, ['.github/scripts/affected-tests.mjs', '--base', 'not-a-commit', '--head', 'HEAD', '--out', path.join(outDir, 'selected.json')], {
      cwd: root,
      encoding: 'utf8',
      env: { ...process.env, BASE_SHA: '', HEAD_SHA: '', JSN_SELECTED_TESTS_FILE: '', JSN_FULL_SUITE: '' },
    });
    assert.notEqual(cli.status, 0, 'selector CLI must fail nonzero when git diff fails');
    assert.match(cli.stderr, /affected-tests: could not diff/);
    assert.equal(fs.existsSync(path.join(outDir, 'selected.json')), false, 'failed selection writes no output');
  } finally {
    fs.rmSync(outDir, { recursive: true, force: true });
  }
});

test('workflows wire affected selection into PR CI on all three OS lanes without changing main or release gates', () => {
  const cli = workflow('cli.yml');
  const ci = workflow('ci.yml');
  const yamlLive = workflow('yaml-live-acceptance.yml');
  const triggers = document => document.on ?? document[true] ?? {};

  assert.equal(triggers(cli).workflow_call.inputs.full_suite.type, 'boolean');
  assert.equal(triggers(cli).workflow_dispatch.inputs.full_suite.type, 'boolean');
  const matrix = cli.jobs.cli.strategy.matrix.include.map(({ os: runnerOs, label }) => ({ os: runnerOs, label }));
  assert.deepEqual(matrix.map(({ label }) => label), ['ubuntu', 'macos', 'windows']);

  const checkout = cli.jobs.cli.steps.find(step => String(step.uses || '').startsWith('actions/checkout@'));
  assert.equal(checkout.with['fetch-depth'], 0, 'PR selection needs full merge-ref history for base/head diff');
  const selection = cli.jobs.cli.steps.find(step => step.name === 'Select affected tests');
  assert.equal(String(selection.if), "github.event_name == 'pull_request'");
  assert.match(selection.run, /affected-tests\.mjs/);
  assert.match(String(selection.env.JSN_SELECTED_TESTS_FILE), /jsn-selected-tests\.json/);
  assert.match(String(selection.env.BASE_SHA), /pull_request\.base\.sha/);
  assert.match(String(selection.env.HEAD_SHA), /pull_request\.head\.sha/);
  assert.match(String(selection.env.JSN_FULL_SUITE), /inputs\.full_suite/);

  const testSteps = cli.jobs.cli.steps.filter(step => String(step.run || '').startsWith('npm test'));
  assert.equal(testSteps.length, 2, 'both non-Windows and Windows test steps stay wired');
  for (const step of testSteps) {
    assert.match(String(step.env?.JSN_SELECTED_TESTS_FILE), /github\.event_name == 'pull_request'/);
  }
  assert.ok(cli.jobs.cli.steps.some(step => step.name === 'Check offline test count budget' && String(step.run).includes('check-test-budget.mjs')));

  const cliCall = ci.jobs.cli;
  assert.equal(cliCall.uses, './.github/workflows/cli.yml');
  assert.match(String(cliCall.with.full_suite), /full-cli-suite/);
  assert.match(String(cliCall.with.full_suite), /github\.event_name == 'pull_request'/);
  assert.equal(triggers(yamlLive).pull_request, undefined, 'live YAML gate remains manual/release only');
  assert.equal(fs.readFileSync(path.join(root, '.github/workflows/yaml-live-acceptance.yml'), 'utf8').includes('affected-tests'), false);
  for (const name of ['publish-prod.yml', 'release-prod.yml']) {
    assert.match(fs.readFileSync(path.join(root, '.github/workflows', name), 'utf8'), /npm test/, `${name} keeps the full suite`);
    assert.equal(fs.readFileSync(path.join(root, '.github/workflows', name), 'utf8').includes('affected-tests'), false);
  }
});
