import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { captureSourceState, evaluateSourceIdentity, parseExpectedSHA } from '../scripts/acceptance/source-identity.mjs';
import { EXPECTED_PASS_SCENARIOS, PINNED_BLOCKED, PENDING_LIVE_SCENARIOS, evaluateYamlGate } from '../scripts/acceptance/gate.mjs';
import { scrubText, scrubValue, writeSanitizedArtifacts } from '../scripts/acceptance/sanitize.mjs';
import { validateCandidate } from '../scripts/acceptance/yaml-live-guard.mjs';
import { liveConfiguration } from '../scripts/acceptance/yaml-live-acceptance.mjs';

const yaml = createRequire(new URL('../../cli/package.json', import.meta.url))('js-yaml');
const root = fileURLToPath(new URL('../../', import.meta.url));
const workflowPath = path.join(root, '.github/workflows/yaml-live-acceptance.yml');
const templatePath = path.join(root, '.github/pull_request_template.md');
const SHA = '0123456789abcdef0123456789abcdef01234567';

function tempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
function git(dir, ...args) {
  return execFileSync('git', args, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}
function repo(t) {
  const dir = tempDir(t, 'jsn-live-source-');
  git(dir, 'init', '-b', 'main');
  git(dir, 'config', 'user.name', 'Test');
  git(dir, 'config', 'user.email', 'test@example.invalid');
  fs.writeFileSync(path.join(dir, 'file.txt'), 'one\n');
  git(dir, 'add', '.');
  git(dir, 'commit', '-m', 'first');
  return { dir, sha: git(dir, 'rev-parse', 'HEAD') };
}

test('source identity records full git SHA and only accepts clean matching checkouts', (t) => {
  const { dir, sha } = repo(t);
  const start = captureSourceState(dir);
  assert.deepEqual({ head: start.head, clean: start.clean, error: start.error }, { head: sha, clean: true, error: null });
  const clean = evaluateSourceIdentity({ start, end: start, expectedSHA: sha });
  assert.equal(clean.git_head_sha, sha);
  assert.equal(clean.clean_worktree, true);
  assert.equal(clean.sha_matches_expected, true);
  assert.equal(clean.evidence_valid, true);
  assert.deepEqual(clean.invalid_reasons, []);

  assert.equal(parseExpectedSHA(undefined), null);
  assert.throws(() => parseExpectedSHA('abc'), /full 40-character/);
  assert.throws(() => parseExpectedSHA(sha.toUpperCase()), /full 40-character/);

  const stale = evaluateSourceIdentity({ start, end: start, expectedSHA: 'f'.repeat(40) });
  assert.equal(stale.sha_matches_expected, false);
  assert.equal(stale.evidence_valid, false);
  assert.match(stale.invalid_reasons.join('; '), /does not match expected/);

  const moved = evaluateSourceIdentity({ start, end: { head: 'f'.repeat(40), clean: true, error: null }, expectedSHA: sha });
  assert.equal(moved.head_unchanged, false);
  assert.equal(moved.clean_worktree, false);
  assert.equal(moved.evidence_valid, false);
  assert.match(moved.invalid_reasons.join('; '), /head changed/);

  fs.writeFileSync(path.join(dir, 'untracked.txt'), 'dirty\n');
  const dirty = captureSourceState(dir);
  assert.equal(dirty.clean, false);
  const dirtyResult = evaluateSourceIdentity({ start: dirty, end: dirty });
  assert.equal(dirtyResult.clean_worktree, false);
  assert.equal(dirtyResult.evidence_valid, false);
  assert.match(dirtyResult.invalid_reasons.join('; '), /dirty/);
});

test('run-all rejects a short or malformed --expect-sha before any CLI preflight', () => {
  const result = spawnSync(process.execPath, [
    path.join(root, '.github/scripts/acceptance/yaml-demo/run-all.mjs'),
    '--profile', 'selected', '--expect-instance', 'https://dev.example.com', '--expect-sha', 'abc',
  ], { cwd: root, encoding: 'utf8', timeout: 10000 });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /full 40-character/);
});

function validAggregate() {
  const pass = EXPECTED_PASS_SCENARIOS.length;
  const blockedCount = Object.keys(PINNED_BLOCKED).length;
  return {
    ok: true,
    status: 'PASS',
    results: EXPECTED_PASS_SCENARIOS.map(test => ({ test, status: 'PASS' })),
    blocked: Object.entries(PINNED_BLOCKED).map(([test, pinned]) => ({
      test, status: 'BLOCKED', reason: pinned.reason, confirmed: true,
    })),
    aggregate: { paths_total: pass + blockedCount, pass, fail: 0, blocked: blockedCount },
    cleanup: { ok: true, context_restored: true },
    source: {
      git_head_sha: SHA, clean_worktree: true, evidence_valid: true,
      expected_sha: SHA, sha_matches_expected: true, invalid_reasons: [],
    },
  };
}

test('gate expected scenario inventory matches yaml-demo scenario directories', () => {
  const demoDir = path.join(root, '.github/scripts/acceptance/yaml-demo');
  const discovered = fs.readdirSync(demoDir, { withFileTypes: true })
    .filter(entry => entry.isDirectory())
    .map(entry => entry.name)
    .filter(name => fs.existsSync(path.join(demoDir, name, 'scenario.yaml')) && !PENDING_LIVE_SCENARIOS.includes(name))
    .sort();
  const expected = [...EXPECTED_PASS_SCENARIOS, ...Object.keys(PINNED_BLOCKED)];
  assert.equal(new Set(expected).size, expected.length, 'expected scenario inventory contains duplicates');
  assert.equal(EXPECTED_PASS_SCENARIOS.filter(test => Object.hasOwn(PINNED_BLOCKED, test)).length, 0, 'pinned BLOCKED scenarios must not also be expected PASS scenarios');
  assert.deepEqual([...expected].sort(), discovered);
  for (const pending of PENDING_LIVE_SCENARIOS) {
    assert.ok(fs.existsSync(path.join(demoDir, pending, 'scenario.yaml')), `pending-live scenario ${pending} must exist`);
    assert.ok(!expected.includes(pending), `pending-live scenario ${pending} must not be in the required gate inventory`);
  }
});

test('gate rejects empty, incomplete, duplicate, missing, and stray scenario reports', () => {
  const empty = validAggregate();
  empty.results = [];
  empty.aggregate = { paths_total: 2, pass: 0, fail: 0, blocked: 2 };
  const emptyResult = evaluateYamlGate(empty, { expectedSHA: SHA });
  assert.equal(emptyResult.ok, false);
  assert.match(emptyResult.errors.join('; '), /missing expected PASS scenario: 5-import-transform-dedup/);
  assert.match(emptyResult.errors.join('; '), new RegExp(`result count 0 does not match expected ${EXPECTED_PASS_SCENARIOS.length} runnable scenarios`));

  const incomplete = validAggregate();
  const dropped = incomplete.results.pop();
  incomplete.aggregate.paths_total -= 1;
  incomplete.aggregate.pass -= 1;
  const incompleteResult = evaluateYamlGate(incomplete, { expectedSHA: SHA });
  assert.equal(incompleteResult.ok, false);
  assert.match(incompleteResult.errors.join('; '), new RegExp(`missing expected PASS scenario: ${dropped.test}`));
  assert.match(incompleteResult.errors.join('; '), new RegExp(`result count ${EXPECTED_PASS_SCENARIOS.length - 1} does not match expected ${EXPECTED_PASS_SCENARIOS.length} runnable scenarios`));

  const duplicatePass = validAggregate();
  duplicatePass.results.push({ test: EXPECTED_PASS_SCENARIOS[0], status: 'PASS' });
  duplicatePass.aggregate.paths_total += 1;
  duplicatePass.aggregate.pass += 1;
  const duplicatePassResult = evaluateYamlGate(duplicatePass, { expectedSHA: SHA });
  assert.equal(duplicatePassResult.ok, false);
  assert.match(duplicatePassResult.errors.join('; '), new RegExp(`duplicate PASS scenario: ${EXPECTED_PASS_SCENARIOS[0]}`));

  const duplicateBlocked = validAggregate();
  duplicateBlocked.blocked.push({ ...duplicateBlocked.blocked[0] });
  duplicateBlocked.aggregate.paths_total += 1;
  duplicateBlocked.aggregate.blocked += 1;
  const duplicateBlockedResult = evaluateYamlGate(duplicateBlocked, { expectedSHA: SHA });
  assert.equal(duplicateBlockedResult.ok, false);
  assert.match(duplicateBlockedResult.errors.join('; '), new RegExp(`duplicate BLOCKED scenario: ${Object.keys(PINNED_BLOCKED)[0]}`));

  const missingBlocked = validAggregate();
  missingBlocked.blocked.pop();
  missingBlocked.aggregate.paths_total -= 1;
  missingBlocked.aggregate.blocked -= 1;
  const missingBlockedResult = evaluateYamlGate(missingBlocked, { expectedSHA: SHA });
  assert.equal(missingBlockedResult.ok, false);
  assert.match(missingBlockedResult.errors.join('; '), new RegExp(`missing expected BLOCKED scenario: ${Object.keys(PINNED_BLOCKED).at(-1)}`));

  const strayPass = validAggregate();
  strayPass.results.push({ test: Object.keys(PINNED_BLOCKED)[0], status: 'PASS' });
  strayPass.aggregate.paths_total += 1;
  strayPass.aggregate.pass += 1;
  const strayPassResult = evaluateYamlGate(strayPass, { expectedSHA: SHA });
  assert.equal(strayPassResult.ok, false);
  assert.match(strayPassResult.errors.join('; '), new RegExp(`unexpected PASS result for pinned BLOCKED scenario: ${Object.keys(PINNED_BLOCKED)[0]}`));

  const unexpectedPass = validAggregate();
  unexpectedPass.results.push({ test: '12-new-scenario', status: 'PASS' });
  unexpectedPass.aggregate.paths_total += 1;
  unexpectedPass.aggregate.pass += 1;
  const unexpectedPassResult = evaluateYamlGate(unexpectedPass, { expectedSHA: SHA });
  assert.equal(unexpectedPassResult.ok, false);
  assert.match(unexpectedPassResult.errors.join('; '), /unexpected PASS scenario not in expected inventory: 12-new-scenario/);

  const unexpectedBlocked = validAggregate();
  unexpectedBlocked.blocked.push({ test: '12-new-scenario', status: 'BLOCKED', reason: 'new prerequisite', confirmed: true });
  unexpectedBlocked.aggregate.paths_total += 1;
  unexpectedBlocked.aggregate.blocked += 1;
  const unexpectedBlockedResult = evaluateYamlGate(unexpectedBlocked, { expectedSHA: SHA });
  assert.equal(unexpectedBlockedResult.ok, false);
  assert.match(unexpectedBlockedResult.errors.join('; '), /unexpected BLOCKED scenario not in pinned allowlist: 12-new-scenario/);

  const missingResultWithIntactCounts = validAggregate();
  missingResultWithIntactCounts.results = missingResultWithIntactCounts.results.slice(0, -1);
  missingResultWithIntactCounts.results.push({ test: '12-new-scenario', status: 'PASS' });
  const missingResultResult = evaluateYamlGate(missingResultWithIntactCounts, { expectedSHA: SHA });
  assert.equal(missingResultResult.ok, false);
  assert.match(missingResultResult.errors.join('; '), new RegExp(`missing expected PASS scenario: ${EXPECTED_PASS_SCENARIOS.at(-1)}`));
  assert.match(missingResultResult.errors.join('; '), /unexpected PASS scenario not in expected inventory: 12-new-scenario/);
});

test('gate accepts only zero FAIL with the pinned confirmed BLOCKED allowlist and valid clean source', () => {
  const aggregate = validAggregate();
  const ok = evaluateYamlGate(aggregate, { expectedSHA: SHA });
  assert.equal(ok.ok, true, ok.errors.join('; '));
  assert.deepEqual(ok.counts, { pass: EXPECTED_PASS_SCENARIOS.length, fail: 0, blocked: Object.keys(PINNED_BLOCKED).length });
  assert.deepEqual(ok.blocked.map(item => item.test).sort(), Object.keys(PINNED_BLOCKED).sort());

  const failed = validAggregate();
  failed.aggregate.fail = 1;
  failed.aggregate.pass -= 1;
  failed.results[0] = { ...failed.results[0], status: 'FAIL' };
  assert.equal(evaluateYamlGate(failed, { expectedSHA: SHA }).ok, false);

  const unexpected = validAggregate();
  unexpected.blocked.push({ test: '12-new-scenario', status: 'BLOCKED', reason: 'new prerequisite', confirmed: true });
  unexpected.aggregate.paths_total += 1;
  unexpected.aggregate.blocked += 1;
  const unexpectedResult = evaluateYamlGate(unexpected, { expectedSHA: SHA });
  assert.equal(unexpectedResult.ok, false);
  assert.match(unexpectedResult.errors.join('; '), /unexpected BLOCKED/);

  const renamed = validAggregate();
  renamed.blocked[0].reason = 'some other reason';
  assert.equal(evaluateYamlGate(renamed, { expectedSHA: SHA }).ok, false);

  const unconfirmed = validAggregate();
  unconfirmed.blocked[0].confirmed = false;
  assert.equal(evaluateYamlGate(unconfirmed, { expectedSHA: SHA }).ok, false);

  const dirty = validAggregate();
  dirty.source.clean_worktree = false;
  dirty.source.evidence_valid = false;
  dirty.source.invalid_reasons = ['worktree dirty at start'];
  const dirtyResult = evaluateYamlGate(dirty, { expectedSHA: SHA });
  assert.equal(dirtyResult.ok, false);
  assert.match(dirtyResult.errors.join('; '), /source evidence invalid/);

  const stale = validAggregate();
  stale.source.git_head_sha = 'f'.repeat(40);
  assert.equal(evaluateYamlGate(stale, { expectedSHA: SHA }).ok, false);

  const badCleanup = validAggregate();
  badCleanup.cleanup.context_restored = false;
  assert.equal(evaluateYamlGate(badCleanup, { expectedSHA: SHA }).ok, false);

  assert.equal(evaluateYamlGate(null, { expectedSHA: SHA }).ok, false);
});

test('sanitized artifacts scrub origin, host and secrets and keep per-scenario reports', (t) => {
  const dir = tempDir(t, 'jsn-live-sanitize-');
  const source = path.join(dir, 'source');
  const target = path.join(dir, 'target');
  fs.mkdirSync(source);
  const origin = 'https://dev12345.service-now.com';
  const token = 'access-token-value-123';
  const refresh = 'refresh-token-value-456';
  fs.writeFileSync(path.join(source, 'aggregate.md'), `# run\nOrigin ${origin} host dev12345.service-now.com token ${token}\n`);
  fs.writeFileSync(path.join(source, 'aggregate.json'), JSON.stringify({
    command: ['node', 'run-all.mjs', '--expect-instance', origin], token, nested: { refresh, sha: SHA },
  }));
  fs.writeFileSync(path.join(source, 'report-group.json'), JSON.stringify({ ok: true, origin, argv: ['--profile', 'acceptance-ci'] }));
  const gate = { ok: true, errors: [`instance ${origin} rejected`] };
  const result = writeSanitizedArtifacts({ sourceDir: source, targetDir: target, origin, secrets: [token, refresh], gate });
  assert.ok(result.files.includes('aggregate.md'));
  assert.ok(result.files.includes('aggregate.json'));
  assert.ok(result.files.includes('gate.json'));
  assert.ok(result.files.includes('sanitized-reports/report-group.json'));
  for (const relative of result.files) {
    const text = fs.readFileSync(path.join(target, relative), 'utf8');
    assert.equal(text.includes(origin), false, `${relative} leaked origin`);
    assert.equal(text.includes('dev12345.service-now.com'), false, `${relative} leaked host`);
    assert.equal(text.includes(token), false, `${relative} leaked access token`);
    assert.equal(text.includes(refresh), false, `${relative} leaked refresh token`);
  }
  assert.match(fs.readFileSync(path.join(target, 'aggregate.md'), 'utf8'), /\[instance-origin\]/);
  assert.equal(scrubText(`x ${token} y`, { secrets: [token] }), 'x [secret] y');
  assert.deepEqual(scrubValue({ a: [token] }, { secrets: [token] }), { a: ['[secret]'] });
});

test('dispatch guard accepts canonical reachable commits and refuses forks, wrong repo/ref and malformed SHA', (t) => {
  const { dir, sha } = repo(t);
  git(dir, 'update-ref', 'refs/remotes/origin/main', sha);
  assert.equal(validateCandidate({ cwd: dir, sha, repo: 'jacebenson/jsn', ref: 'refs/heads/main' }).sha, sha);
  assert.throws(() => validateCandidate({ cwd: dir, sha, repo: 'someone/fork', ref: 'refs/heads/main' }), /Repository guard/);
  assert.throws(() => validateCandidate({ cwd: dir, sha, repo: 'jacebenson/jsn', ref: 'refs/heads/feature' }), /default branch/);
  assert.throws(() => validateCandidate({ cwd: dir, sha, repo: 'jacebenson/jsn', ref: 'refs/heads/release/v1.0.0' }), /default branch/);
  assert.throws(() => validateCandidate({ cwd: dir, sha, repo: 'jacebenson/jsn', ref: 'refs/heads/release/not-semver' }), /default branch/);
  assert.throws(() => validateCandidate({ cwd: dir, sha: 'abc', repo: 'jacebenson/jsn', ref: 'refs/heads/main' }), /full 40-character/);

  git(dir, 'checkout', '-b', 'fork-like');
  fs.writeFileSync(path.join(dir, 'fork.txt'), 'fork\n');
  git(dir, 'add', '.');
  git(dir, 'commit', '-m', 'fork-only');
  const forkSHA = git(dir, 'rev-parse', 'HEAD');
  const forkResult = (() => {
    try { validateCandidate({ cwd: dir, sha: forkSHA, repo: 'jacebenson/jsn', ref: 'refs/heads/main' }); return null; }
    catch (error) { return error; }
  })();
  assert.ok(forkResult);
  assert.match(forkResult.message, /fork PR heads are not accepted/);

  git(dir, 'update-ref', 'refs/remotes/origin/fork-like', forkSHA);
  assert.equal(validateCandidate({ cwd: dir, sha: forkSHA, repo: 'jacebenson/jsn', ref: 'refs/heads/main' }).sha, forkSHA);
  git(dir, 'update-ref', 'refs/remotes/origin/release/v1.0.0', forkSHA);
  assert.equal(validateCandidate({ cwd: dir, sha: forkSHA, repo: 'jacebenson/jsn', ref: 'refs/heads/main' }).sha, forkSHA);
});

test('live workflow configuration validates protected environment variables without exposing secrets', () => {
  assert.throws(() => liveConfiguration({}), /NOT CONFIGURED/);
  assert.throws(() => liveConfiguration({ JSN_VERIFY_ENABLED: 'true', SERVICENOW_INSTANCE_URL: 'http://dev.example.com', CANDIDATE_SHA: SHA }), /invalid instance origin/);
  assert.throws(() => liveConfiguration({ JSN_VERIFY_ENABLED: 'true', SERVICENOW_INSTANCE_URL: 'https://dev.example.com', SERVICENOW_OAUTH_TOKEN: 'token', CANDIDATE_SHA: 'abc' }), /full 40-character/);
  assert.deepEqual(liveConfiguration({
    JSN_VERIFY_ENABLED: 'true', SERVICENOW_INSTANCE_URL: 'https://dev.example.com/',
    SERVICENOW_OAUTH_TOKEN: 'token', CANDIDATE_SHA: SHA,
  }), { origin: 'https://dev.example.com', sha: SHA });
});

test('reusable live workflow, release gate and PR template encode the required contract', () => {
  const workflow = yaml.load(fs.readFileSync(workflowPath, 'utf8'));
  assert.deepEqual(Object.keys(workflow.on).sort(), ['workflow_call', 'workflow_dispatch']);
  assert.equal(workflow.on.workflow_call.inputs.sha.required, true);
  assert.equal(workflow.on.workflow_call.inputs.sha.type, 'string');
  assert.equal(workflow.on.workflow_dispatch.inputs.sha.required, true);
  assert.equal(workflow.on.workflow_dispatch.inputs.sha.type, 'string');
  assert.deepEqual(workflow.permissions, { contents: 'read' });
  assert.equal(workflow.jobs.validate.if, "github.repository == 'jacebenson/jsn' && github.ref == 'refs/heads/main'");
  assert.equal(workflow.jobs.validate.steps.some(step => /verify-release-branch/.test(String(step.run || ''))), false);
  assert.equal(workflow.jobs.approval.environment, 'release-acceptance-approval');
  assert.equal(workflow.jobs.approval.needs, 'validate');
  assert.equal(workflow.jobs.approval.if, "github.repository == 'jacebenson/jsn' && github.ref == 'refs/heads/main'");
  assert.equal(workflow.jobs.approval['continue-on-error'], undefined);
  assert.equal(JSON.stringify(workflow.jobs.approval).includes('secrets.'), false, 'approval job must not reference secrets');
  assert.equal(workflow.jobs.approval.steps.some(step => String(step.uses || '').startsWith('actions/checkout@')), false, 'approval job must not check out candidate code');
  const approvalCheck = workflow.jobs.approval.steps.find(step => /environments\/release-acceptance-approval/.test(String(step.run || '')));
  assert.ok(approvalCheck, 'approval job must reverify required reviewers on the dedicated environment');
  assert.match(approvalCheck.run, /required_reviewers/);
  assert.equal(approvalCheck.run.includes('environments/vendor-2'), false);
  assert.equal(workflow.jobs['live-yaml'].environment, 'vendor-2');
  assert.equal(workflow.jobs['live-yaml']['continue-on-error'], undefined);
  assert.deepEqual([...workflow.jobs['live-yaml'].needs].sort(), ['approval', 'validate']);
  const liveJob = JSON.stringify(workflow.jobs['live-yaml']);
  assert.equal(liveJob.includes('required_reviewers'), false, 'live job must not own required reviewer verification');
  assert.equal(liveJob.includes('release-acceptance-approval'), false, 'live job must not use the approval environment');
  assert.match(workflow.jobs['live-yaml'].steps.find(step => step.name === 'Verify exact clean candidate checkout').run, /git status --porcelain/);
  const uses = [...workflow.jobs.validate.steps, ...workflow.jobs.approval.steps, ...workflow.jobs['live-yaml'].steps].map(step => step.uses).filter(Boolean);
  assert.ok(uses.filter(use => use.startsWith('actions/checkout@')).every(use => /@[a-f0-9]{40}\b/.test(use)));
  assert.ok(uses.filter(use => use.startsWith('actions/setup-node@')).every(use => /@[a-f0-9]{40}\b/.test(use)));

  const routine = yaml.load(fs.readFileSync(path.join(root, '.github/workflows/acceptance.yml'), 'utf8'));
  const routineTarget = yaml.load(fs.readFileSync(path.join(root, '.github/workflows/acceptance-target.yml'), 'utf8'));
  assert.equal(JSON.stringify(routine).includes('release-acceptance-approval'), false, 'routine acceptance must stay unattended');
  assert.equal(JSON.stringify(routineTarget).includes('release-acceptance-approval'), false, 'routine acceptance target must not require release approval');
  assert.equal(routine.jobs['vendor-2'].with.target, 'vendor-2');
  assert.equal(routine.jobs['vendor-2'].environment, undefined);
  assert.equal(routineTarget.jobs.acceptance.environment, '${{ inputs.target }}');
  const routineProtection = routineTarget.jobs.acceptance.steps.find(step => step.id === 'protection');
  assert.match(routineProtection.run, /environments\/pdi/);
  assert.equal(routineProtection.run.includes('environments/vendor-2'), false, 'routine vendor-2 reads must not wait for required reviewers');
  assert.equal(routineProtection.run.includes('environments/vendor-1'), false);
  const liveEnv = workflow.jobs['live-yaml'].steps.find(step => step.id === 'live').env;
  assert.equal(liveEnv.CANDIDATE_SHA, '${{ needs.validate.outputs.sha }}');
  assert.equal(liveEnv.JSN_VERIFY_ENABLED, '${{ vars.JSN_VERIFY_ENABLED }}');
  assert.equal(liveEnv.SERVICENOW_INSTANCE_URL, '${{ vars.JSN_INSTANCE_URL }}');
  assert.equal(liveEnv.SERVICENOW_OAUTH_TOKEN, '${{ secrets.JSN_OAUTH_TOKEN }}');
  assert.equal(liveEnv.SERVICENOW_OAUTH_REFRESH_TOKEN, '${{ secrets.JSN_OAUTH_REFRESH_TOKEN }}');
  assert.equal(liveEnv.SERVICENOW_OAUTH_CLIENT_ID, '${{ vars.JSN_OAUTH_CLIENT_ID }}');

  const release = yaml.load(fs.readFileSync(path.join(root, '.github/workflows/release-prod.yml'), 'utf8'));
  assert.equal(release.jobs.prepare.steps.find(step => step.uses?.startsWith('actions/checkout@')).with.ref, 'main');
  assert.equal(release.jobs.prepare.steps.find(step => step.uses?.startsWith('actions/checkout@')).with.repository, 'jacebenson/jsn');
  const gate = release.jobs['live-acceptance'];
  assert.equal(gate.needs, 'prepare');
  assert.equal(gate.uses, './.github/workflows/yaml-live-acceptance.yml');
  assert.equal(gate.with.sha, '${{ needs.prepare.outputs.sha }}');
  assert.equal(gate.secrets, 'inherit');
  assert.equal(gate['continue-on-error'], undefined);
  const cliValidation = release.jobs['cli-validation'];
  assert.equal(cliValidation.needs, 'prepare');
  assert.equal(cliValidation.uses, './.github/workflows/cli.yml');
  assert.equal(cliValidation.with.full_suite, true);
  assert.equal(cliValidation.with.ref, '${{ needs.prepare.outputs.sha }}');
  assert.equal(release.jobs.Tests, undefined);
  const evidence = release.jobs.evidence;
  assert.equal(evidence.name, 'Record successful release validation');
  assert.deepEqual([...evidence.needs].sort(), ['cli-validation', 'live-acceptance', 'prepare']);
  assert.equal(evidence['continue-on-error'], undefined);
  assert.equal(evidence.permissions.checks, 'write');

  const template = fs.readFileSync(templatePath, 'utf8');
  for (const phrase of [
    '## Live YAML acceptance evidence', 'Tested full git head SHA', 'Exact command', 'Result counts',
    'Cleanup and original context restored', 'Sanitized `aggregate.md`', 'PR comment',
    '## New coverage decision', 'offline mocked workflow test', 'live YAML E2E scenario',
    'Most behavior', 'scenario-to-mock coverage map', 'pinned BLOCKED allowlist',
  ]) assert.ok(template.includes(phrase), `PR template missing: ${phrase}`);
});