// Deliberate release/coverage invariants: docs/DECISIONS.md, CI validation ownership.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';
import { load } from 'js-yaml';

const root = new URL('../../', import.meta.url);
const read = (name) => load(fs.readFileSync(new URL(`.github/workflows/${name}.yml`, root), 'utf8'));
const workflows = Object.fromEntries(['ci', 'docs-site', 'docs-snapshot', 'promote-main-to-dev', 'publish-dev', 'publish-prod', 'release-prod'].map(name => [name, read(name)]));
const commands = job => job.steps.filter(step => step.run).map(step => step.run).join('\n');

const MASKED_VERIFICATION_STEP = /(?:^|[;&\n])\s*(?:npm\s+(?:--prefix\s+\S+\s+)?(?:test|run\s+(?:lint|test(?::\S+)?))|node\s+[^\n]*--test\b)[^\n]*(?:\|\s*(?:grep|head|tail|sed|awk|tee|cat)\b|\|\|\s*(?:true|:)\b)/m;

function validateVerificationExitStatus(w) {
  for (const [workflowName, workflow] of Object.entries(w)) {
    for (const [jobName, job] of Object.entries(workflow.jobs || {})) {
      for (const step of job.steps || []) {
        if (!step.run) continue;
        assert.doesNotMatch(
          step.run,
          MASKED_VERIFICATION_STEP,
          `${workflowName}.${jobName} step "${step.name || '(unnamed)'}" must not mask test/lint exit status`,
        );
      }
    }
  }
}

function validate(w) {
  validateVerificationExitStatus(w);
  const ci = w.ci;
  assert.equal(ci.concurrency.group, 'ci-${{ github.event.pull_request.number || github.run_id }}');
  assert.equal(ci.concurrency['cancel-in-progress'], "${{ github.event_name == 'pull_request' }}");
  const cliMatrix = ci.jobs.cli.strategy.matrix.include;
  assert.ok(Array.isArray(cliMatrix), 'ci.jobs.cli must define matrix.include entries');
  const assertCompleteShards = (os) => {
    const entries = cliMatrix.filter(entry => entry.os === os && entry.lane === 'suite');
    const shards = entries.map(entry => entry.shard);
    assert.ok(shards.length >= 1, `${os} suite must run at least one shard`);
    const expected = Array.from({ length: shards.length }, (_, i) => `${i + 1}/${shards.length}`);
    assert.deepEqual(shards, expected, `${os} shards must form a complete 1/N..N/N set`);
    return entries;
  };
  const ubuntuSuites = assertCompleteShards('ubuntu-latest');
  assert.ok(ubuntuSuites.some(entry => entry.lint === true), 'Ubuntu suite must run lint and pack');
  assertCompleteShards('windows-2022');
  assert.ok(
    cliMatrix.some(entry => entry.os === 'windows-2022' && entry.lane === 'windows-credentials'),
    'Windows native credential manager lane must be present in ci.jobs.cli',
  );
  assert.match(commands(ci.jobs.cli), /npm test -- --test-shard=\$\{\{ matrix\.shard \}\}/);
  assert.match(commands(ci.jobs.cli), /node --test test\/windows-credential-native\.test\.js/);
  // The Keychain backend (#571) can only be verified against a real
  // /usr/bin/security, so macOS gets a scoped job rather than the full suite,
  // which is not macOS-clean yet. The repository is public: the runner is free.
  assert.equal(ci.jobs['macos-keychain']['runs-on'], 'macos-latest');
  assert.match(commands(ci.jobs['macos-keychain']), /node .*--test test\/macos-keychain\.test\.js/);
  assert.equal(ci.jobs.site.uses, './.github/workflows/docs-site.yml');
  assert.equal(ci.jobs.site.needs, 'changes');
  assert.equal(ci.jobs.site.if, "needs.changes.outputs.site == 'true'");
  assert.ok(ci.jobs.test.needs.includes('site'));
  assert.equal(ci.jobs.test.if, 'always()');
  assert.match(commands(ci.jobs.test), /test "\$SITE" = success \|\| test "\$SITE" = skipped/);
  const docs = w['docs-site'];
  assert.deepEqual(Object.keys(docs.on).sort(), ['workflow_call', 'workflow_dispatch']);
  const steps = docs.jobs.site.steps;
  const run = commands(docs.jobs.site);
  assert.equal((run.match(/docker build /g) || []).length, 1);
  assert.match(run, /--entrypoint bin\/test/);
  assert.match(run, /--test test\/sync-docs.test.mjs test\/markdown.test.mjs/);
  assert.match(run, /docker cp .*preserved-urls.json/);
  const artifact = steps.find(step => step.uses?.startsWith('actions/upload-artifact@'));
  assert.equal(artifact.with.path, 'site/tmp/preserved-urls.json');
  assert.equal(artifact.with['if-no-files-found'], 'error');
  for (const name of ['docs-snapshot', 'promote-main-to-dev', 'publish-dev', 'publish-prod', 'release-prod']) {
    assert.equal(w[name].concurrency['cancel-in-progress'], false, name);
    assert.ok(!('workflow_run' in w[name].on), name);
  }
  for (const [name, environment] of [['publish-dev', 'dev'], ['publish-prod', 'prod']]) {
    assert.equal(w[name].permissions['id-token'], 'write');
    assert.equal(w[name].permissions.contents, 'read');
    assert.equal(w[name].jobs.publish.environment, environment);
    assert.match(commands(w[name].jobs.publish), /npm test/);
    assert.match(commands(w[name].jobs.publish), /npm run lint/);
  }
  assert.match(commands(w['publish-prod'].jobs.publish), /test "\$tag_version" = "\$package_version"/);
  assert.deepEqual(Object.keys(w['release-prod'].on), ['workflow_dispatch']);
  assert.deepEqual(w['release-prod'].on.workflow_dispatch.inputs.release_type.options, ['patch', 'minor', 'major']);
  assert.match(commands(w['release-prod'].jobs.release), /gh workflow run publish-prod.yml --ref main -f tag="\$TAG"/);
  assert.match(commands(w['promote-main-to-dev'].jobs.promote), /gh workflow run publish-dev.yml --ref dev/);
}

test('CI owns automatic website validation without weakening release boundaries', () => validate(workflows));

test('workflow guards reject regressions and pass after restoration', () => {
  const mutations = [
    w => { w.ci.concurrency['cancel-in-progress'] = true; },
    w => { w['publish-prod'].concurrency['cancel-in-progress'] = true; },
    w => { w['docs-site'].on.push = { branches: ['main'] }; },
    w => { w['docs-site'].jobs.site.steps = w['docs-site'].jobs.site.steps.filter(step => !step.run?.includes('--entrypoint bin/test')); },
    w => { w['docs-site'].jobs.site.steps = w['docs-site'].jobs.site.steps.filter(step => !step.run?.includes('test/markdown.test.mjs')); },
    w => { w['publish-dev'].jobs.publish.environment = 'prod'; },
    w => { w['release-prod'].on.push = {}; },
    w => { w.ci.jobs.cli.steps = [...w.ci.jobs.cli.steps, { name: 'masked', run: 'npm test | tail -n 20' }]; },
    w => { w.ci.jobs.cli.steps = [...w.ci.jobs.cli.steps, { name: 'swallowed', run: 'npm run lint || true' }]; },
    w => { w.ci.jobs.cli.strategy.matrix.include = w.ci.jobs.cli.strategy.matrix.include.filter(e => e.shard !== '2/2'); },
    w => { w.ci.jobs.cli.strategy.matrix.include = w.ci.jobs.cli.strategy.matrix.include.filter(e => e.shard !== '4/4'); },
    w => { w.ci.jobs.cli.strategy.matrix.include = w.ci.jobs.cli.strategy.matrix.include.filter(e => e.lane !== 'windows-credentials'); },
  ];
  for (const mutate of mutations) {
    const changed = structuredClone(workflows);
    mutate(changed);
    assert.throws(() => validate(changed), assert.AssertionError);
    validate(workflows);
  }
});

test('.coderabbit.yaml parses cleanly and stays in low-noise review mode', () => {
  const config = load(fs.readFileSync(new URL('.coderabbit.yaml', root), 'utf8'));
  assert.equal(config.reviews.profile, 'quiet');
  assert.equal(config.reviews.auto_review.auto_incremental_review, false);
  assert.equal(config.chat.auto_reply, false);
  assert.equal(config.reviews.tools.eslint.enabled, false);
  assert.equal(config.reviews.tools.markdownlint.enabled, false);
});
