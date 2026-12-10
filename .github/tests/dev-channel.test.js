import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
const yaml = createRequire(new URL('../../cli/package.json', import.meta.url))('js-yaml');

const load = name => yaml.load(readFileSync(new URL(`../workflows/${name}`, import.meta.url), 'utf8'));
const triggers = doc => doc.on ?? doc[true] ?? {};
const steps = job => job.steps ?? [];

const MERGE = 'a'.repeat(40);
const BUMP = 'b'.repeat(40);
const PARENT = 'c'.repeat(40);
const run = (sha, overrides = {}) => ({ id: 7, head_sha: sha, status: 'completed', conclusion: 'success', event: 'push', ...overrides });
const bySha = map => (_repo, sha) => map[sha] ?? [];
const described = map => sha => map[sha];

test('the dev publish reuses the commit CI validated instead of rerunning the suite', () => {
  const workflow = load('publish-dev.yml');
  const job = workflow.jobs.publish;
  const runs = steps(job).map(step => step.run ?? '');
  assert.ok(!runs.some(text => /\bnpm (ci|test)\b|npm run lint/.test(text)),
    'dev publishing must not repeat dependency installation, tests or lint that CI already ran');
  assert.equal(job.environment, 'dev');
  assert.equal(workflow.permissions.actions, 'read', 'reading the CI run needs actions: read');
  const checkout = steps(job).find(step => step.uses?.startsWith('actions/checkout@'));
  assert.equal(checkout.with['fetch-depth'], 0, 'the guard inspects the parent and its diff');
  const guardIndex = steps(job).findIndex(step => step.name === 'Verify CI passed for this commit');
  const publishIndex = steps(job).findIndex(step => step.name === 'Publish dev prerelease');
  assert.ok(guardIndex > 0 && guardIndex < publishIndex, 'the guard must run before publishing');
  // The guard must not run on whatever Node the runner image happens to ship.
  const nodeIndex = steps(job).findIndex(step => step.uses?.startsWith('actions/setup-node@'));
  assert.ok(nodeIndex > 0 && nodeIndex < guardIndex, 'setup-node must precede the guard');
  assert.match(steps(job)[guardIndex].run, /verify-dev-source\.mjs/, 'the guard must be the shared verifier');
  assert.match(steps(job)[publishIndex].run, /npm publish --access public --provenance --tag dev/);
});

test('the dev publish is refused until a post-merge CI run for that commit passed', async () => {
  const { verifyDevSource } = await import(new URL('../scripts/verify-dev-source.mjs', import.meta.url));
  const verify = ({ sha = MERGE, runs = {}, commits = {} }) => verifyDevSource({
    repo: 'jacebenson/jsn',
    sha,
    listRuns: bySha(runs),
    // Default: the commit really changed code, so no run cannot be inherited.
    describeCommit: described({ [MERGE]: { parents: [PARENT], changedFiles: ['cli/src/cli.js'] }, ...commits }),
  });

  assert.deepEqual(verify({ runs: { [MERGE]: [run(MERGE)] } }),
    { sha: MERGE, runId: 7, conclusion: 'success', via: 'ci' });

  for (const [name, input, message] of [
    ['no run and a code diff', {
      runs: { [MERGE]: [] },
      commits: { [MERGE]: { parents: [PARENT], changedFiles: ['cli/src/cli.js'] } },
    }, /not a version bump alone/],
    ['still running', { runs: { [MERGE]: [run(MERGE, { status: 'in_progress', conclusion: null })] } }, /still in_progress/],
    ['queued', { runs: { [MERGE]: [run(MERGE, { status: 'queued', conclusion: null })] } }, /still queued/],
    ['failed', { runs: { [MERGE]: [run(MERGE, { conclusion: 'failure' })] } }, /did not succeed \(failure\)/],
    ['only a pull-request run', { runs: { [MERGE]: [run(MERGE, { event: 'pull_request' })] } }, /did not succeed \(none\)/],
  ]) {
    assert.throws(() => verify(input), message, name);
  }

  for (const sha of ['', 'abc', 'A'.repeat(40), 'a'.repeat(40) + '\n', 'main']) {
    assert.throws(() => verify({ sha, runs: { [MERGE]: [run(MERGE)] } }),
      /full 40-character commit SHA/, JSON.stringify(sha));
  }

  // A rejected publish does not leave the verifier in a permissive state.
  assert.equal(verify({ runs: { [MERGE]: [run(MERGE)] } }).runId, 7);
});

test('a release bump inherits its parent run only when nothing but the version changed', async () => {
  const { verifyDevSource } = await import(new URL('../scripts/verify-dev-source.mjs', import.meta.url));
  const verify = (runs, commit) => verifyDevSource({
    repo: 'jacebenson/jsn', sha: BUMP, listRuns: bySha(runs), describeCommit: described({ [BUMP]: commit }),
  });
  const bump = { parents: [PARENT], changedFiles: ['cli/package.json', 'cli/package-lock.json'] };

  assert.deepEqual(verify({ [PARENT]: [run(PARENT)] }, bump),
    { sha: BUMP, runId: 7, conclusion: 'success', via: 'version-bump', validatedSha: PARENT });

  for (const [name, runs, commit, message] of [
    ['parent run failed', { [PARENT]: [run(PARENT, { conclusion: 'failure' })] }, bump, /parent .* did not succeed \(failure\)/],
    ['parent still running', { [PARENT]: [run(PARENT, { status: 'in_progress', conclusion: null })] }, bump, /still in_progress for parent/],
    ['no parent run', { [PARENT]: [] }, bump, /parent .* did not succeed \(none\)/],
    ['code changed with the bump', { [PARENT]: [run(PARENT)] },
      { parents: [PARENT], changedFiles: ['cli/package.json', 'cli/src/cli.js'] }, /not a version bump alone: cli\/src\/cli\.js/],
    ['merge commit', { [PARENT]: [run(PARENT)] }, { parents: [PARENT, MERGE], changedFiles: [] }, /not a single-parent version bump/],
  ]) {
    assert.throws(() => verify(runs, commit), message, name);
  }
});

test('dev promotion runs after the matching main CI success, not on the raw push', () => {
  const workflow = load('promote-main-to-dev.yml');
  const on = triggers(workflow);
  assert.equal(on.push, undefined, 'a raw main push must not promote ahead of CI');
  assert.deepEqual(on.workflow_run, { workflows: ['CI: Pull Requests & Main'], types: ['completed'] });
  const job = workflow.jobs.promote;
  const condition = String(job.if).replace(/\s+/g, ' ');
  assert.match(condition, /workflow_run\.conclusion == 'success'/);
  assert.match(condition, /workflow_run\.head_branch == 'main'/);
  // A pull request opened from a fork branch named main also reports
  // head_branch main; without the event check it starts a runner that skips.
  assert.match(condition, /workflow_run\.event == 'push'/);
  assert.match(condition, /workflow_dispatch/);

  // Decide diffs against origin/dev and Promote takes its lease base from the
  // same ref, so both branches must be fetched before either runs.
  const decision = steps(job).findIndex(step => step.name === 'Decide whether this run still describes the main tip');
  const fetchIndex = steps(job).findIndex(step => step.name === 'Fetch main and dev');
  assert.ok(fetchIndex > 0 && fetchIndex < decision, 'origin/dev must be fetched before the diff');
  assert.match(steps(job)[fetchIndex].run, /git fetch origin main dev/);

  const promote = steps(job).find(step => step.name === 'Promote main to dev');
  const publish = steps(job).find(step => step.name === 'Publish promoted dev package');
  assert.equal(promote.if, "steps.decide.outputs.promote == 'true'");
  assert.equal(publish.if, "steps.decide.outputs.promote == 'true'");
  assert.match(promote.run, /--force-with-lease=refs\/heads\/dev:\$expected_dev_sha/);
  assert.match(publish.run, /gh workflow run publish-dev\.yml --ref dev/);
});
