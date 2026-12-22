import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const yaml = createRequire(new URL('../../cli/package.json', import.meta.url))('js-yaml');
const root = fileURLToPath(new URL('../../', import.meta.url));
const workflow = name => yaml.load(fs.readFileSync(path.join(root, '.github/workflows', name), 'utf8'));
const triggers = doc => doc.on ?? doc[true] ?? {};
const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

test('release prepare creates pending required checks and records a terminal validation result for the exact candidate', () => {
  assert.equal(fs.existsSync(path.join(root, '.github/workflows/release-pr-gate.yml')), false,
    'release validation runs inside the prepare workflow instead of a parallel gate workflow');
  const release = workflow('release-prod.yml');
  assert.equal(release.name, 'Release: Prepare production release');
  assert.deepEqual(Object.keys(triggers(release)), ['workflow_dispatch']);
  assert.deepEqual(triggers(release).workflow_dispatch.inputs.release_type.options, ['patch', 'minor', 'major']);
  const releaseTypeDescription = triggers(release).workflow_dispatch.inputs.release_type.description;
  assert.match(releaseTypeDescription, /authorizes.*disposable vendor-2.*writes/i,
    'manual Prepare dispatch must state its disposable vendor-2 write consequence');
  assert.match(releaseTypeDescription, /merging.*authorizes.*publication/i,
    'manual Prepare dispatch must state that merging the PR authorizes publication');

  const prepare = release.jobs.prepare;
  assert.equal(prepare.if, "github.repository == 'jacebenson/jsn' && github.ref == 'refs/heads/main'");
  assert.equal(prepare.outputs.sha, '${{ steps.release.outputs.sha }}');
  assert.equal(prepare.outputs.pr, '${{ steps.pr.outputs.pr }}');
  assert.equal(prepare.outputs.release_check_id, '${{ steps.pending.outputs.release_check_id }}');
  assert.equal(prepare.outputs.tests_check_id, '${{ steps.pending.outputs.tests_check_id }}');
  assert.equal(prepare.permissions.checks, 'write', 'prepare must create pending checks on the candidate');
  const prepareRun = prepare.steps.map(step => String(step.run || '')).join('\n');
  assert.match(prepareRun, /npm --prefix cli version/);
  assert.match(prepareRun, /gh pr list/);
  assert.match(prepareRun, /gh pr create/);
  assert.doesNotMatch(prepareRun, /git tag|HEAD:main|gh pr merge|publish-prod\.yml/);
  assert.doesNotMatch(prepareRun, /rerun Tests/i);

  const pending = prepare.steps.find(step => step.id === 'pending');
  assert.ok(pending, 'prepare must create pending required checks as soon as the candidate is known');
  assert.ok(prepare.steps.findIndex(step => step.id === 'pr') < prepare.steps.indexOf(pending),
    'pending checks are created after the candidate PR exists');
  assert.equal(pending.env.CANDIDATE_SHA, '${{ steps.release.outputs.sha }}');
  assert.equal(pending.env.PR_NUMBER, '${{ steps.pr.outputs.pr }}');
  const pendingRun = pending.run;
  assert.match(pendingRun, /--method POST/);
  assert.match(pendingRun, /for check_name in "Release validation" "Tests"/);
  assert.match(pendingRun, /head_sha="\$CANDIDATE_SHA"/);
  assert.match(pendingRun, /status=in_progress/);
  assert.match(pendingRun, /external_id="\$GITHUB_RUN_ID"/);
  assert.match(pendingRun, /check\.name !== process\.env\.EXPECTED_NAME/);
  assert.match(pendingRun, /check\.head_sha !== process\.env\.CANDIDATE_SHA/);
  assert.match(pendingRun, /check\.status !== "in_progress"/);
  assert.match(pendingRun, /release_check_id=/);
  assert.match(pendingRun, /tests_check_id=/);

  const cliValidation = release.jobs['cli-validation'];
  assert.equal(cliValidation.needs, 'prepare');
  assert.equal(cliValidation.uses, './.github/workflows/cli.yml');
  assert.equal(cliValidation.with.full_suite, true);
  assert.equal(cliValidation.with.ref, '${{ needs.prepare.outputs.sha }}');

  const live = release.jobs['live-acceptance'];
  assert.equal(live.needs, 'prepare');
  assert.equal(live.uses, './.github/workflows/yaml-live-acceptance.yml');
  assert.equal(live.with.sha, '${{ needs.prepare.outputs.sha }}');
  assert.equal(live.secrets, 'inherit');
  assert.equal(live['continue-on-error'], undefined);

  assert.equal(release.jobs.Tests, undefined, 'the gate must not add an ordinary Tests workflow job');
  const evidence = release.jobs.evidence;
  assert.equal(evidence.name, 'Record release validation result');
  assert.equal(evidence.if, "always() && github.repository == 'jacebenson/jsn' && github.ref == 'refs/heads/main'",
    'evidence must always publish a terminal result on canonical main');
  assert.deepEqual([...evidence.needs].sort(), ['cli-validation', 'live-acceptance', 'prepare']);
  assert.equal(evidence['continue-on-error'], undefined);
  assert.equal(evidence.permissions.contents, 'read');
  assert.equal(evidence.permissions.checks, 'write');
  const publishStep = evidence.steps.find(step => /check-runs\/\$check_id/.test(String(step.run || '')));
  assert.ok(publishStep, 'evidence job must complete the pending checks for the exact candidate');
  assert.equal(publishStep.env.CANDIDATE_SHA, '${{ needs.prepare.outputs.sha }}');
  assert.equal(publishStep.env.PR_NUMBER, '${{ needs.prepare.outputs.pr }}');
  assert.equal(publishStep.env.RELEASE_CHECK_ID, '${{ needs.prepare.outputs.release_check_id }}');
  assert.equal(publishStep.env.TESTS_CHECK_ID, '${{ needs.prepare.outputs.tests_check_id }}');
  assert.equal(publishStep.env.PREPARE, '${{ needs.prepare.result }}');
  assert.equal(publishStep.env.CLI, "${{ needs['cli-validation'].result }}");
  assert.equal(publishStep.env.LIVE, "${{ needs['live-acceptance'].result }}");
  const evidenceRun = publishStep.run;
  assert.match(evidenceRun, /for entry in "Release validation:\$RELEASE_CHECK_ID" "Tests:\$TESTS_CHECK_ID"/);
  assert.match(evidenceRun, /--method PATCH/);
  assert.doesNotMatch(evidenceRun, /--method POST/, 'evidence updates the pending checks instead of creating duplicate names');
  assert.doesNotMatch(evidenceRun, /head_sha=/, 'a check run keeps the candidate SHA set when pending');
  assert.match(evidenceRun, /status=completed/);
  assert.match(evidenceRun, /conclusion="\$conclusion"/);
  assert.match(evidenceRun, /if \[ "\$PREPARE" != success \] \|\| \[ "\$CLI" != success \] \|\| \[ "\$LIVE" != success \]; then/,
    'prepare failure must still produce a terminal failure conclusion');
  assert.doesNotMatch(evidenceRun, /test "\$PREPARE" = success/,
    'prepare failure must not exit before finalizing already-created pending checks');
  assert.match(evidenceRun, /if \[ -n "\$RELEASE_CHECK_ID\$TESTS_CHECK_ID" \]; then/,
    'existing check IDs are finalized whenever a candidate SHA is available');
  assert.match(evidenceRun, /if \[ -z "\$check_id" \]; then/);
  assert.match(evidenceRun, /conclusion=failure/);
  assert.match(evidenceRun, /test "\$conclusion" = success/, 'failed validation must still fail the evidence job');
  assert.match(evidenceRun, /external_id="\$GITHUB_RUN_ID"/);
  assert.match(evidenceRun, /check\.name !== process\.env\.EXPECTED_NAME/);
  assert.match(evidenceRun, /check\.head_sha !== process\.env\.CANDIDATE_SHA/);
  assert.match(evidenceRun, /check\.status !== "completed"/);
  assert.match(evidenceRun, /check\.conclusion !== process\.env\.EXPECTED_CONCLUSION/);
  assert.match(evidenceRun, /String\(check\.id\) !== process\.env\.EXPECTED_CHECK_ID/);
});

test('evidence finalizes only existing pending checks to failure when prepare partially failed', () => {
  const release = workflow('release-prod.yml');
  const publishStep = release.jobs.evidence.steps.find(step => /check-runs\/\$check_id/.test(String(step.run || '')));
  assert.ok(publishStep);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsn-release-evidence-'));
  try {
    const bin = path.join(dir, 'bin');
    fs.mkdirSync(bin);
    const calls = path.join(dir, 'calls.jsonl');
    const gh = path.join(bin, 'gh');
    fs.writeFileSync(gh, `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
const endpoint = args.find(arg => arg.startsWith('repos/')) || '';
const id = endpoint.split('/').pop();
const conclusion = (args.find(arg => arg.startsWith('conclusion=')) || '').split('=')[1] || '';
const name = id === '101' ? 'Release validation' : 'Tests';
fs.appendFileSync(process.env.CALLS_FILE, JSON.stringify({ id, conclusion }) + '\\n');
process.stdout.write(JSON.stringify({
  id: Number(id), name, head_sha: process.env.CANDIDATE_SHA,
  status: 'completed', conclusion,
  external_id: process.env.GITHUB_RUN_ID,
  details_url: \`\${process.env.GITHUB_SERVER_URL}/\${process.env.GITHUB_REPOSITORY}/actions/runs/\${process.env.GITHUB_RUN_ID}\`,
}));
`, { mode: 0o755 });
    const baseEnv = {
      ...process.env,
      PATH: `${bin}:${process.env.PATH}`,
      CALLS_FILE: calls,
      GITHUB_REPOSITORY: 'jacebenson/jsn',
      GITHUB_RUN_ID: '777',
      GITHUB_SERVER_URL: 'https://github.com',
      CANDIDATE_SHA: 'a'.repeat(40),
      PR_NUMBER: '42',
    };
    const runEvidence = env => spawnSync('bash', ['-c', publishStep.run], {
      env: { ...baseEnv, ...env }, encoding: 'utf8',
    });
    const readCalls = () => fs.readFileSync(calls, 'utf8').trim().split('\n').map(line => JSON.parse(line));

    const partial = runEvidence({ PREPARE: 'failure', CLI: 'skipped', LIVE: 'skipped', RELEASE_CHECK_ID: '101', TESTS_CHECK_ID: '' });
    assert.notEqual(partial.status, 0, 'partial prepare failure must still fail the evidence job');
    assert.deepEqual(readCalls().map(call => [call.id, call.conclusion]), [['101', 'failure']],
      'the already-created pending check is finalized to failure without a false green');
    assert.match(partial.stdout + partial.stderr, /No pending Tests check run was recorded/);

    fs.writeFileSync(calls, '');
    const both = runEvidence({ PREPARE: 'success', CLI: 'success', LIVE: 'success', RELEASE_CHECK_ID: '101', TESTS_CHECK_ID: '202' });
    assert.equal(both.status, 0, both.stderr);
    assert.deepEqual(readCalls().map(call => [call.id, call.conclusion]), [['101', 'success'], ['202', 'success']]);

    fs.writeFileSync(calls, '');
    const failedLive = runEvidence({ PREPARE: 'success', CLI: 'success', LIVE: 'failure', RELEASE_CHECK_ID: '101', TESTS_CHECK_ID: '202' });
    assert.notEqual(failedLive.status, 0, 'failed live gate must fail evidence');
    assert.deepEqual(readCalls().map(call => [call.id, call.conclusion]), [['101', 'failure'], ['202', 'failure']]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('manual Prepare production release is the single release entry point; API-dispatched internals stay dispatchable', () => {
  assert.equal(workflow('release-prod.yml').name, 'Release: Prepare production release');
  assert.equal(triggers(workflow('yaml-live-acceptance.yml')).workflow_dispatch, undefined,
    'standalone YAML live acceptance dispatch is removed');
  assert.equal(triggers(workflow('cli.yml')).workflow_dispatch, undefined,
    'internal CLI validation is not a standalone release entry point');
  for (const name of ['publish-prod.yml', 'promote-main-to-dev.yml', 'publish-dev.yml', 'acceptance.yml']) {
    assert.ok(Object.hasOwn(triggers(workflow(name)), 'workflow_dispatch'), `${name} keeps the dispatch required by downstream API callers`);
  }
  for (const name of ['publish-prod.yml', 'promote-main-to-dev.yml', 'publish-dev.yml']) {
    assert.match(workflow(name).name, /^Internal:/, `${name} is labelled Internal`);
  }
});

function gateFixtures(sha = 'a'.repeat(40)) {
  const pr = 42;
  const runId = 777;
  const checkRun = {
    id: 99, name: 'Release validation', head_sha: sha, status: 'completed', conclusion: 'success',
    external_id: String(runId), details_url: `https://github.com/jacebenson/jsn/actions/runs/${runId}`,
    app: { slug: 'github-actions' },
  };
  const run = {
    id: runId, path: '.github/workflows/release-prod.yml', event: 'workflow_dispatch',
    head_branch: 'main', status: 'completed', conclusion: 'success',
  };
  return { sha, pr, runId, checkRun, run };
}

test('ordinary CI reports affected checks only on release PRs while the strict gate verifier still requires exact completed trusted-run metadata', async () => {
  const ci = workflow('ci.yml');
  assert.equal(ci.jobs.test.name,
    "${{ github.event_name == 'pull_request' && startsWith(github.head_ref, 'release/v') && 'Release PR checks' || 'Tests' }}",
    'generated release PRs must not race the authoritative Tests check produced by release-prod');
  assert.equal(ci.jobs.test.permissions, undefined, 'the aggregate needs no verifier API permissions');
  assert.equal(ci.jobs.test.steps.some(step => step.uses?.startsWith('actions/checkout@')), false,
    'the aggregate must not check out policy scripts for a premature release verifier');
  assert.equal(ci.jobs.test.steps.some(step => /verify-release-gate/.test(String(step.run || ''))), false,
    'ordinary PR CI must not invoke the release verifier before candidate validation completes');
  assert.deepEqual(ci.jobs.test.steps.map(step => step.name), ['Require successful checks for affected applications'],
    'the aggregate reports only ordinary affected application checks');

  const { verifyReleaseGate } = await import(new URL('../scripts/verify-release-gate.mjs', import.meta.url));
  const base = gateFixtures();
  const calls = [];
  const api = async (endpoint) => {
    calls.push(endpoint);
    if (endpoint.includes('/check-runs')) return { check_runs: [base.checkRun] };
    if (endpoint.endsWith(`/actions/runs/${base.runId}`)) return base.run;
    throw new Error(`unexpected API call ${endpoint}`);
  };
  const result = await verifyReleaseGate({ repo: 'jacebenson/jsn', sha: base.sha, pr: base.pr, api });
  assert.deepEqual(result, { sha: base.sha, pr: base.pr, runId: base.runId, checkRunId: 99 });
  assert.match(calls[0], /\/commits\/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\/check-runs\?check_name=Release%20validation&filter=latest/);
  assert.equal(calls[1], `repos/jacebenson/jsn/actions/runs/${base.runId}`);

  const runApi = (checkRun, run = base.run) => async (endpoint) => {
    if (endpoint.includes('/check-runs')) return { check_runs: checkRun ? [checkRun] : [] };
    if (endpoint.endsWith(`/actions/runs/${base.runId}`)) return run;
    throw new Error(`unexpected API call ${endpoint}`);
  };
  const cases = [
    ['missing check', null, base.run, /Release validation|check run/],
    ['pending check', { ...base.checkRun, status: 'in_progress', conclusion: null }, base.run, /completed|success/],
    ['failed check', { ...base.checkRun, conclusion: 'failure' }, base.run, /success/],
    ['stale check from prior candidate SHA', { ...base.checkRun, head_sha: 'b'.repeat(40) }, base.run, /candidate|head/],
    ['non-actions check app', { ...base.checkRun, app: { slug: 'attacker' } }, base.run, /GitHub Actions|github-actions/],
    ['malformed external id', { ...base.checkRun, external_id: 'not-a-run' }, base.run, /run id|external_id/],
    ['wrong details url', { ...base.checkRun, details_url: 'https://github.com/jacebenson/jsn/actions/runs/888' }, base.run, /details_url|run/],
    ['wrong workflow path', base.checkRun, { ...base.run, path: '.github/workflows/ci.yml' }, /workflow|release-prod/],
    ['pull request run', base.checkRun, { ...base.run, event: 'pull_request' }, /event|workflow_dispatch/],
    ['branch run', base.checkRun, { ...base.run, head_branch: 'release/v1.0.1' }, /main/],
    ['unfinished run', base.checkRun, { ...base.run, status: 'in_progress' }, /completed/],
    ['failed run', base.checkRun, { ...base.run, conclusion: 'failure' }, /conclusion|success/],
  ];
  for (const [name, checkRun, run, pattern] of cases) {
    await assert.rejects(
      () => verifyReleaseGate({ repo: 'jacebenson/jsn', sha: base.sha, pr: base.pr, api: runApi(checkRun, run) }),
      pattern,
      name,
    );
  }
});

test('release finalizer tags only merged version bumps and dispatches existing publish from main', () => {
  const finalize = workflow('release-finalize.yml');
  assert.deepEqual(Object.keys(triggers(finalize)), ['push']);
  assert.deepEqual(triggers(finalize).push.branches, ['main']);
  assert.ok(triggers(finalize).push.paths.includes('cli/package.json'));
  assert.ok(triggers(finalize).push.paths.includes('cli/package-lock.json'));
  assert.equal(finalize.concurrency.group, 'production-release');
  assert.equal(finalize.concurrency['cancel-in-progress'], false);
  const job = finalize.jobs.release;
  assert.equal(job.if, "github.repository == 'jacebenson/jsn' && github.ref == 'refs/heads/main'");
  const checkout = job.steps.find(step => step.uses?.startsWith('actions/checkout@'));
  assert.equal(checkout.with.ref, '${{ github.sha }}');
  assert.equal(checkout.with['fetch-depth'], 0);
  const run = job.steps.map(step => String(step.run || '')).join('\n');
  assert.match(run, /parent_version/);
  assert.match(run, /finalize-release\.mjs ensure-tag/);
  assert.match(run, /gh release create/);
  assert.match(run, /gh workflow run publish-prod\.yml --ref main -f tag="\$TAG"/);
  assert.match(run, /gh workflow run promote-main-to-dev\.yml --ref main/);
  assert.doesNotMatch(run, /gh workflow run acceptance\.yml/);
  assert.doesNotMatch(run, /HEAD:main|push origin main|npm publish/);

  const publish = workflow('publish-prod.yml');
  assert.deepEqual(publish.jobs.notify.needs, ['verify', 'publish']);
  assert.equal(publish.jobs.notify.permissions['pull-requests'], 'write');
  const notifyRun = publish.jobs.notify.steps.map(step => String(step.run || '')).join('\n');
  assert.match(notifyRun, /gh pr comment/);
  assert.match(notifyRun, /npmjs\.com\/package\/@jacebenson\/jsn\/v\//);
});

test('finalize ensures one immutable production tag and reuses it for the same commit', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsn-release-finalize-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const source = path.join(dir, 'source');
  fs.mkdirSync(source);
  git(source, 'init', '-b', 'main');
  git(source, 'config', 'user.name', 'Release test');
  git(source, 'config', 'user.email', 'release@example.invalid');
  fs.writeFileSync(path.join(source, 'README.md'), 'initial\n');
  git(source, 'add', '.');
  git(source, 'commit', '-m', 'initial');
  const sha = git(source, 'rev-parse', 'HEAD');
  const remote = path.join(dir, 'remote.git');
  git(dir, 'init', '--bare', remote);
  git(source, 'remote', 'add', 'origin', remote);

  const { ensureTag } = await import(new URL('../scripts/finalize-release.mjs', import.meta.url));
  const created = ensureTag({ cwd: source, tag: 'v1.0.1', sha, remote: 'origin' });
  assert.equal(created.created, true);
  assert.equal(created.sha, sha);
  const retried = ensureTag({ cwd: source, tag: 'v1.0.1', sha, remote: 'origin' });
  assert.equal(retried.created, false);
  assert.equal(retried.sha, sha);
  assert.throws(() => ensureTag({ cwd: source, tag: 'v1.0.1', sha: 'f'.repeat(40), remote: 'origin' }), /already points|expected/);
});
