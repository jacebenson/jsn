import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const root = fileURLToPath(new URL('../../', import.meta.url));
const { load } = createRequire(new URL('../../cli/package.json', import.meta.url))('js-yaml');
const workflow = name => load(fs.readFileSync(path.join(root, '.github/workflows', name), 'utf8'));
const triggers = document => document.on ?? document[true] ?? {};
const steps = job => job.steps ?? [];
const SELECTION_PATH = '${{ runner.temp }}/jsn-selected-tests.json';
const FULL_SUITE_ENV = "${{ github.event_name == 'workflow_dispatch' || inputs.full_suite == true }}";

function testStep(cli, name) {
  const step = steps(cli.jobs.cli).find(candidate => candidate.name === name);
  assert.ok(step, `missing CLI workflow step: ${name}`);
  return step;
}

test('PR and ordinary main CI run full Ubuntu and explicit focused macOS/Windows selections', () => {
  const cli = workflow('cli.yml');
  const ci = workflow('ci.yml');
  const cliSource = fs.readFileSync(path.join(root, '.github/workflows/cli.yml'), 'utf8');

  const call = triggers(cli).workflow_call;
  assert.equal(call.inputs.full_suite.type, 'boolean');
  assert.equal(call.inputs.full_suite.default, false);
  assert.equal(call.inputs.full_suite.required, false);
  assert.equal(triggers(cli).workflow_dispatch?.inputs, undefined, 'manual dispatch is always the full suite');
  assert.equal(triggers(cli).pull_request, undefined);
  assert.equal(triggers(cli).push, undefined);

  assert.deepEqual(cli.jobs.cli.strategy.matrix.include.map(({ label }) => label), ['ubuntu', 'macos', 'windows']);
  assert.match(String(cli.jobs.cli['runs-on']), /local-windows/);
  assert.match(String(cli.jobs.cli['runs-on']), /local-macos/);
  assert.equal(cli.jobs.cli.env.JSN_CI_FULL_SUITE, FULL_SUITE_ENV);

  const ubuntu = testStep(cli, 'Run CLI test suite (Ubuntu)');
  assert.equal(ubuntu.if, "runner.os == 'Linux'");
  assert.equal(ubuntu.env.JSN_TEST_COUNT_FILE, '${{ runner.temp }}/jsn-test-count.json');
  assert.equal(ubuntu.env.JSN_SELECTED_TESTS_FILE, undefined);
  assert.match(String(ubuntu.run), /npm test -- --test-shard=\$\{\{ matrix\.shard \}\}/);

  const select = testStep(cli, 'Select focused platform CLI tests');
  assert.equal(select.if, "runner.os != 'Linux' && env.JSN_CI_FULL_SUITE != 'true'");
  assert.equal(select.env.JSN_SELECTED_TESTS_FILE, SELECTION_PATH);
  assert.match(String(select.run), /node \.\.\/\.github\/scripts\/platform-cli-tests\.mjs/);
  assert.match(String(select.run), /--platform \$\{\{ matrix\.label \}\}/);
  assert.match(String(select.run), new RegExp(`--out "${SELECTION_PATH.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}"`));

  const mac = testStep(cli, 'Run CLI test suite (macOS selected)');
  assert.equal(mac.if, "runner.os == 'macOS' && env.JSN_CI_FULL_SUITE != 'true'");
  assert.equal(mac.env.JSN_SELECTED_TESTS_FILE, SELECTION_PATH);
  assert.match(String(mac.run), /npm test -- --test-shard=\$\{\{ matrix\.shard \}\}/);

  const macFull = testStep(cli, 'Run CLI test suite (macOS full)');
  assert.equal(macFull.if, "runner.os == 'macOS' && env.JSN_CI_FULL_SUITE == 'true'");
  assert.equal(macFull.env?.JSN_SELECTED_TESTS_FILE, undefined);

  const windows = testStep(cli, 'Run CLI test suite (Windows selected)');
  assert.equal(windows.if, "runner.os == 'Windows' && env.JSN_CI_FULL_SUITE != 'true'");
  assert.equal(windows.env.JSN_SELECTED_TESTS_FILE, SELECTION_PATH);
  assert.match(String(windows.run), /npm test -- --test-shard=\$\{\{ matrix\.shard \}\} --test-concurrency=5/);

  const windowsFull = testStep(cli, 'Run CLI test suite (Windows full)');
  assert.equal(windowsFull.if, "runner.os == 'Windows' && env.JSN_CI_FULL_SUITE == 'true'");
  assert.equal(windowsFull.env?.JSN_SELECTED_TESTS_FILE, undefined);
  assert.match(String(windowsFull.run), /--test-concurrency=5/);

  const order = name => steps(cli.jobs.cli).findIndex(step => step.name === name);
  assert.ok(order('Select focused platform CLI tests') < order('Run CLI test suite (macOS selected)'));
  assert.ok(order('Select focused platform CLI tests') < order('Run CLI test suite (Windows selected)'));

  assert.equal(cliSource.includes('JSN_FULL_SUITE'), false, 'selection never relies on the full-suite runner override');
  assert.equal(cliSource.includes('affected-tests'), false, 'PR CI does not invoke the affected-path selector');
  assert.equal(cliSource.includes('Select affected tests'), false);
  for (const step of steps(cli.jobs.cli)) {
    if (String(step.run || '').startsWith('npm test')) assert.equal(step.env?.JSN_FULL_SUITE, undefined);
  }

  const budget = cli.jobs.cli.steps.find(step => step.name === 'Check offline test count budget');
  assert.ok(budget, 'Ubuntu lane keeps the budget check');
  assert.equal(budget.if, 'matrix.lint');
  assert.match(String(budget.run), /check-test-budget\.mjs/);
  assert.match(String(budget.run), /jsn-test-count\.json/);
  assert.ok(steps(cli.jobs.cli).some(step => step.run === 'npm run lint' && step.if === 'matrix.lint'));
  assert.ok(steps(cli.jobs.cli).some(step => step.run === 'npm pack --dry-run' && step.if === 'matrix.lint'));

  const cliCall = ci.jobs.cli;
  assert.equal(cliCall.uses, './.github/workflows/cli.yml');
  assert.deepEqual(cliCall.with, { full_suite: false }, 'PR/main CI explicitly stays on the selected platform policy');
  const ciSource = fs.readFileSync(path.join(root, '.github/workflows/ci.yml'), 'utf8');
  assert.equal(ciSource.includes('full-cli-suite'), false, 'no PR label can alter the platform policy');
  assert.equal(ciSource.includes('affected-tests'), false);
});

test('manual validation and release cuts run full suite on all three platforms, and publishing waits for it', () => {
  const cli = workflow('cli.yml');
  assert.equal(triggers(cli).workflow_dispatch?.inputs, undefined, 'manual CLI validation is full on all three platforms');

  const release = workflow('release-prod.yml');
  const releaseValidation = release.jobs['cli-validation'];
  assert.ok(releaseValidation, 'release pull request preparation needs an all-platform CLI validation job');
  assert.equal(releaseValidation.needs, 'prepare');
  assert.equal(releaseValidation.uses, './.github/workflows/cli.yml');
  assert.equal(releaseValidation.with.full_suite, true);
  assert.equal(releaseValidation.with.ref, '${{ needs.prepare.outputs.sha }}');
  assert.deepEqual([...release.jobs.evidence.needs].sort(), ['cli-validation', 'live-acceptance', 'prepare']);
  const live = release.jobs['live-acceptance'];
  assert.equal(live.needs, 'prepare');
  assert.equal(live.uses, './.github/workflows/yaml-live-acceptance.yml');
  assert.equal(live.with.sha, '${{ needs.prepare.outputs.sha }}');
  assert.equal(live.secrets, 'inherit');
  assert.equal(live['continue-on-error'], undefined);
  assert.equal(release.jobs.Tests, undefined);
  assert.equal(release.jobs.evidence.name, 'Record successful release validation');

  const publish = workflow('publish-prod.yml');
  const publishValidation = publish.jobs.validation;
  assert.ok(publishValidation, 'production publishing needs an all-platform CLI validation job');
  assert.equal(publishValidation.needs, 'verify');
  assert.equal(publishValidation.uses, './.github/workflows/cli.yml');
  assert.equal(publishValidation.with.full_suite, true);
  assert.equal(publishValidation.with.ref, '${{ needs.verify.outputs.sha }}');
  assert.deepEqual([...publish.jobs.publish.needs].sort(), ['validation', 'verify']);
  assert.equal(publish.jobs.publish.environment, 'prod');
  assert.equal(publish.jobs.publish.permissions['id-token'], 'write');
  const checkout = publish.jobs.publish.steps.find(step => step.uses?.startsWith('actions/checkout@'));
  assert.equal(checkout.with.ref, '${{ needs.verify.outputs.sha }}');

  const dev = workflow('publish-dev.yml');
  const devGuard = steps(dev.jobs.publish).find(step => step.name === 'Verify CI passed for this commit');
  assert.ok(devGuard, 'dev publishing keeps its post-merge CI guard');
  assert.match(String(devGuard.run), /verify-dev-source\.mjs/);
  assert.ok(steps(dev.jobs.publish).some(step => /npm publish --access public --provenance --tag dev/.test(String(step.run))));
});

test('platform selection emits non-empty validated files and a visible count', () => {
  const script = path.join(root, '.github/scripts/platform-cli-tests.mjs');
  const allTests = [];
  const collect = directory => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const file = path.join(directory, entry.name);
      if (entry.isDirectory()) collect(file);
      else if (entry.isFile() && entry.name.endsWith('.test.js')) allTests.push(path.relative(root, file).split(path.sep).join('/'));
    }
  };
  collect(path.join(root, 'cli', 'test'));

  const expected = [
    'cli/test/app-add.test.js',
    'cli/test/app-build-update-set.test.js',
    'cli/test/cli-e2e.test.js',
    'cli/test/config-trust-persistence.test.js',
    'cli/test/credential-storage-platform.test.js',
    'cli/test/credential-storage-relative-path.test.js',
    'cli/test/credential-store.test.js',
    'cli/test/credential-transport-security.test.js',
    'cli/test/docs-root-containment.test.js',
    'cli/test/extensions.test.js',
    'cli/test/session-cache-cli.test.js',
    'cli/test/session-cache-e2e.test.js',
  ];

  for (const platform of ['macos', 'windows']) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), `jsn-platform-${platform}-`));
    try {
      const out = path.join(dir, 'selected.json');
      const result = spawnSync(process.execPath, [script, '--platform', platform, '--out', out], {
        cwd: root, encoding: 'utf8', env: { ...process.env, GITHUB_STEP_SUMMARY: '' },
      });
      assert.equal(result.status, 0, result.stderr + result.stdout);
      const visible = String(result.stdout).match(/Selected (\d+) platform-specific CLI test files/);
      assert.ok(visible, `selection must print a visible file count for ${platform}: ${result.stdout}`);

      const selection = JSON.parse(fs.readFileSync(out, 'utf8'));
      assert.ok(Array.isArray(selection.selected), 'selection file has a selected array');
      assert.equal(selection.selected.length, Number(visible[1]), 'printed count matches the selection file');
      assert.ok(selection.selected.length > 0, `${platform} selection must never be empty`);
      assert.ok(selection.selected.length < allTests.length, `${platform} selection must stay focused, not the full suite`);
      assert.deepEqual(selection.selected, [...new Set(selection.selected)].sort(), 'selection is deduplicated and sorted');
      for (const file of selection.selected) {
        assert.ok(expected.includes(file) || (platform === 'macos' && file === 'cli/test/auth-escape.test.js'), `unexpected selection path: ${file}`);
        assert.match(file, /^cli\/test\/.+\.test\.js$/);
        assert.equal(file.includes('..'), false);
        assert.ok(fs.statSync(path.join(root, file)).isFile(), `missing selected test: ${file}`);
      }
      for (const required of expected) assert.ok(selection.selected.includes(required), `${platform} selection missing ${required}`);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsn-platform-invalid-'));
  try {
    const out = path.join(dir, 'selected.json');
    const invalid = spawnSync(process.execPath, [script, '--platform', 'ubuntu', '--out', out], { cwd: root, encoding: 'utf8' });
    assert.notEqual(invalid.status, 0, 'an unsupported platform fails instead of falling back to the full suite');
    assert.match(invalid.stderr, /platform-cli-tests/);
    assert.equal(fs.existsSync(out), false, 'failed selection writes no selection file');
    const missingOut = spawnSync(process.execPath, [script, '--platform', 'windows'], { cwd: root, encoding: 'utf8' });
    assert.notEqual(missingOut.status, 0, 'missing output path fails instead of running without selection');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
