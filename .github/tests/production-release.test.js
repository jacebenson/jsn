import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { createRequire } from 'node:module';
const yaml = createRequire(new URL('../../cli/package.json', import.meta.url))('js-yaml');
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';

const moduleUrl = new URL('../scripts/verify-production-release.mjs', import.meta.url);
const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'jsn-release-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const source = join(root, 'source');
  mkdirSync(source);
  git(source, 'init', '-b', 'main');
  git(source, 'config', 'user.name', 'Release test');
  git(source, 'config', 'user.email', 'release@example.invalid');
  mkdirSync(join(source, 'cli'));
  const commit = (version) => {
    writeFileSync(join(source, 'cli/package.json'), JSON.stringify({ version }));
    git(source, 'add', '.');
    git(source, 'commit', '-m', `release ${version}`);
    return git(source, 'rev-parse', 'HEAD');
  };
  const old = commit('1.0.0');
  git(source, 'tag', 'v1.0.0');
  const current = commit('1.1.0');
  git(source, 'tag', '-a', 'v1.1.0', '-m', 'annotated release');
  const remote = join(root, 'remote.git');
  git(root, 'clone', '--bare', source, remote);
  const checkout = join(root, 'checkout');
  git(root, 'clone', '--depth=1', '--no-tags', `file://${remote}`, checkout);
  return { root, source, remote, checkout, old, current, commit };
}

test('accepts an existing main tag and returns its immutable commit', async (t) => {
  const f = fixture(t);
  const { verifyProductionRelease } = await import(moduleUrl);
  const result = verifyProductionRelease({ cwd: f.checkout, remote: f.remote, tag: 'v1.1.0', eventName: 'workflow_dispatch', eventRef: 'refs/heads/main' });
  assert.deepEqual(result, { tag: 'v1.1.0', sha: f.current });
});

test('rejects non-production tag syntax before even accessing Git', async () => {
  const { verifyProductionRelease } = await import(moduleUrl);
  for (const tag of ['', 'main', 'v01.0.0', 'v1.0.0-dev.1', 'v1.0.0\n', '--upload-pack=bad', 'v1.0.0^{commit}']) {
    assert.throws(() => verifyProductionRelease({ cwd: '/does-not-exist', tag, eventName: 'workflow_dispatch', eventRef: 'refs/heads/main' }), /existing production version tag/, JSON.stringify(tag));
  }
});

test('production workflow gates publish on trusted-main verification and checks out only its SHA', () => {
  const workflow = yaml.load(readFileSync(new URL('../workflows/publish-prod.yml', import.meta.url), 'utf8'));
  const verify = workflow.jobs.verify;
  assert.ok(verify, 'a separate verification job must run before publish');
  assert.deepEqual(verify.permissions, { contents: 'read' });
  const bootstrap = verify.steps.find(step => step.uses?.startsWith('actions/checkout@'));
  assert.equal(bootstrap.with.repository, 'jacebenson/jsn');
  assert.equal(bootstrap.with.ref, 'main');
  assert.equal(bootstrap.with['fetch-depth'], 0);
  assert.equal(bootstrap.with['persist-credentials'], false);
  const gate = verify.steps.find(step => step.id === 'release');
  assert.equal(gate.env.RELEASE_TAG, '${{ inputs.tag || github.ref_name }}');
  assert.equal(gate.run, 'node .github/scripts/verify-production-release.mjs');
  assert.deepEqual([...workflow.jobs.publish.needs].sort(), ['validation', 'verify']);
  assert.equal(workflow.jobs.validation.needs, 'verify');
  assert.equal(workflow.jobs.validation.uses, './.github/workflows/cli.yml');
  assert.equal(workflow.jobs.validation.with.full_suite, true);
  assert.equal(workflow.jobs.validation.with.ref, '${{ needs.verify.outputs.sha }}');
  assert.equal(workflow.jobs.publish.environment, 'prod');
  assert.equal(workflow.jobs.publish.permissions['id-token'], 'write');
  const steps = workflow.jobs.publish.steps;
  assert.equal(steps[0].with.ref, '${{ needs.verify.outputs.sha }}');
  const versionIndex = steps.findIndex(step => step.name === 'Verify tag matches package version');
  assert.ok(versionIndex > 0 && versionIndex < steps.findIndex(step => step.run === 'npm ci'));
  assert.equal(steps[versionIndex].env.TAG_VERSION, '${{ needs.verify.outputs.tag }}');
  assert.equal(steps[versionIndex].env.RELEASE_SHA, '${{ needs.verify.outputs.sha }}');
  assert.match(steps[versionIndex].run, /git rev-parse HEAD/);
  assert.ok(steps.some(step => step.run === 'npm test'));
  assert.ok(steps.some(step => step.run === 'npm run lint'));
  const stateIndex = steps.findIndex(step => step.id === 'npm-state');
  const publishIndex = steps.findIndex(step => step.run === 'npm publish --access public --provenance --tag latest');
  assert.ok(stateIndex > versionIndex && publishIndex === stateIndex + 1, 'registry state check must run immediately before publish');
  assert.match(steps[stateIndex].run, /\.trusted-release-policy\/\.github\/scripts\/npm-release-state\.mjs/);
  assert.equal(steps[stateIndex].env.RELEASE_TAG, '${{ needs.verify.outputs.tag }}');
  assert.equal(steps[stateIndex].env.RELEASE_SHA, '${{ needs.verify.outputs.sha }}');
  assert.equal(steps[publishIndex].if, "steps.npm-state.outputs.publish == 'true'");
});

for (const [label, tag] of [['lightweight old ancestor', 'v1.0.0'], ['annotated current tag', 'v1.1.0']]) {
  test(`accepts ${label} from a shallow checkout without local tags`, async (t) => {
    const f = fixture(t);
    const { verifyProductionRelease } = await import(moduleUrl);
    assert.equal(git(f.checkout, 'rev-parse', '--is-shallow-repository'), 'true');
    assert.throws(() => git(f.checkout, 'rev-parse', '--verify', `refs/tags/${tag}`));
    const result = verifyProductionRelease({ cwd: f.checkout, remote: f.remote, tag, eventName: 'workflow_dispatch', eventRef: 'refs/heads/main' });
    assert.equal(result.sha, tag === 'v1.0.0' ? f.old : f.current);
    assert.equal(git(f.checkout, 'rev-parse', '--is-shallow-repository'), 'false');
    git(f.checkout, 'checkout', '--detach', result.sha);
    // A subsequently moved tag cannot change the selected checkout.
    git(f.source, 'tag', '-f', tag, f.old);
    git(f.source, 'push', '--force', f.remote, `refs/tags/${tag}`);
    assert.equal(git(f.checkout, 'rev-parse', 'HEAD'), result.sha);
  });
}

for (const scenario of ['off-main', 'mismatch', 'branch-only', 'missing', 'malformed', 'shell input', 'dispatch branch', 'push changed', 'push branch']) {
  test(`rejects ${scenario} before a candidate script or publish mock runs`, async (t) => {
    const f = fixture(t);
    const { verifyProductionRelease } = await import(moduleUrl);
    let tag = 'v1.1.0';
    let eventName = 'workflow_dispatch';
    let eventRef = 'refs/heads/main';
    let eventSha;
    if (scenario === 'off-main') {
      git(f.source, 'checkout', '-b', 'side');
      f.commit('2.0.0');
      tag = 'v2.0.0';
      git(f.source, 'tag', tag);
      git(f.source, 'push', f.remote, `refs/tags/${tag}`);
    }
    if (scenario === 'mismatch') {
      tag = 'v9.0.0';
      git(f.source, 'tag', tag);
      git(f.source, 'push', f.remote, `refs/tags/${tag}`);
    }
    if (scenario === 'branch-only') {
      tag = 'v3.0.0';
      git(f.source, 'branch', tag);
      git(f.source, 'push', f.remote, `refs/heads/${tag}`);
    }
    if (scenario === 'missing') tag = 'v8.0.0';
    if (scenario === 'malformed') tag = 'refs/tags/v1.1.0';
    const marker = join(f.root, 'candidate-script-ran');
    if (scenario === 'shell input') tag = `v1.1.0; touch ${marker}`;
    if (scenario === 'dispatch branch') eventRef = 'refs/heads/side';
    if (scenario.startsWith('push')) {
      eventName = 'push';
      eventRef = scenario === 'push branch' ? 'refs/heads/main' : 'refs/tags/v1.1.0';
      eventSha = f.old;
    }
    const publish = () => {
      verifyProductionRelease({ cwd: f.checkout, remote: f.remote, tag, eventName, eventRef, eventSha });
      writeFileSync(marker, 'publish mock');
    };
    const reasons = {
      'off-main': /not an ancestor of canonical main/,
      mismatch: /does not match cli\/package.json/,
      'branch-only': /Couldn't find remote ref|couldn't find remote ref/i,
      missing: /Couldn't find remote ref|couldn't find remote ref/i,
      malformed: /existing production version tag/,
      'shell input': /existing production version tag/,
      'dispatch branch': /Dispatch production publishing from main/,
      'push changed': /no longer matches the tag push SHA/,
      'push branch': /Expected a version tag push/,
    };
    assert.throws(publish, reasons[scenario]);
    assert.equal(existsSync(marker), false);
  });
}

test('the pinned-checkout version step stops before npm on wrong SHA or version', (t) => {
  const f = fixture(t);
  const workflow = yaml.load(readFileSync(new URL('../workflows/publish-prod.yml', import.meta.url), 'utf8'));
  const versionStep = workflow.jobs.publish.steps.find(step => step.name === 'Verify tag matches package version');
  const marker = join(f.root, 'npm-called');
  const bin = join(f.root, 'bin');
  mkdirSync(bin);
  writeFileSync(join(bin, 'npm'), `#!/bin/sh\nprintf called > '${marker}'\n`, { mode: 0o755 });
  for (const [sha, tag, accepted] of [[f.current, 'v1.1.0', true], [f.old, 'v1.1.0', false], [f.current, 'v1.0.0', false]]) {
    rmSync(marker, { force: true });
    const result = spawnSync('bash', ['-e', '-c', `${versionStep.run}\nnpm publish`], {
      cwd: join(f.checkout, 'cli'), encoding: 'utf8',
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, TAG_VERSION: tag, RELEASE_SHA: sha },
    });
    assert.equal(result.status === 0, accepted, result.stderr);
    assert.equal(existsSync(marker), accepted);
  }
});

test('release automation tags the verified merged commit and dispatches publish from main without pushing main', () => {
  const release = yaml.load(readFileSync(new URL('../workflows/release-finalize.yml', import.meta.url), 'utf8'));
  const steps = release.jobs.release.steps;
  const tag = steps.findIndex(step => /finalize-release\.mjs ensure-tag/.test(String(step.run || '')));
  const dispatch = steps.findIndex(step => step.run === 'gh workflow run publish-prod.yml --ref main -f tag="$TAG"');
  assert.ok(tag >= 0 && dispatch > tag);
  assert.equal(steps.some(step => /HEAD:main|\bpush origin main\b/.test(String(step.run || ''))), false);
});

test('tag pushes bind both lightweight and annotated tags to their event commit', async (t) => {
  const f = fixture(t);
  const { verifyProductionRelease } = await import(moduleUrl);
  for (const [tag, eventSha] of [['v1.0.0', f.old], ['v1.1.0', f.current]]) {
    assert.equal(verifyProductionRelease({ cwd: f.checkout, remote: f.remote, tag, eventName: 'push', eventRef: `refs/tags/${tag}`, eventSha }).sha, eventSha);
  }
});

function npmFixture(t, version = '1.2.0') {
  const dir = mkdtempSync(join(tmpdir(), 'jsn-npm-state-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: '@jacebenson/jsn', version }) + '\n');
  return dir;
}

function npmRegistryFixture({ version = '1.2.0', published = false, latest = null, provenance = true, workflowPath = '.github/workflows/publish-prod.yml', repo = 'https://github.com/jacebenson/jsn', eventName = 'workflow_dispatch' } = {}) {
  const hex = 'ab'.repeat(32);
  const integrity = `sha512-${Buffer.from(hex, 'hex').toString('base64')}`;
  const encoded = '@jacebenson%2Fjsn';
  const tags = latest ? { latest } : { node: '0.2.0' };
  const statement = {
    _type: 'https://in-toto.io/Statement/v1',
    subject: [{ name: `pkg:npm/${encoded}@${version}`, digest: { sha512: hex } }],
    predicateType: 'https://slsa.dev/provenance/v1',
    predicate: {
      buildDefinition: {
        buildType: 'https://slsa-framework.github.io/github-actions-buildtypes/workflow/v1',
        externalParameters: { workflow: { ref: 'refs/heads/main', repository: repo, path: workflowPath } },
        internalParameters: { github: { event_name: eventName } },
        resolvedDependencies: [{ uri: 'git+https://github.com/jacebenson/jsn@refs/heads/main', digest: { gitCommit: 'c'.repeat(40) } }],
      },
      runDetails: { builder: { id: 'https://github.com/actions/runner/github-hosted' } },
    },
  };
  const attestation = {
    predicateType: 'https://slsa.dev/provenance/v1',
    bundle: { dsseEnvelope: { payload: Buffer.from(JSON.stringify(statement)).toString('base64') } },
  };
  const versionMeta = {
    name: '@jacebenson/jsn', version,
    dist: {
      integrity,
      attestations: provenance ? {
        url: `https://registry.npmjs.org/-/npm/v1/attestations/${encoded}@${version}`,
        provenance: { predicateType: 'https://slsa.dev/provenance/v1' },
      } : undefined,
    },
  };
  const urls = {
    tags: `https://registry.npmjs.org/-/package/${encoded}/dist-tags`,
    version: `https://registry.npmjs.org/${encoded}/${version}`,
    attestation: `https://registry.npmjs.org/-/npm/v1/attestations/${encoded}@${version}`,
  };
  const responses = new Map([
    [urls.tags, latest === 'missing' ? { status: 404, ok: false } : { status: 200, ok: true, body: tags }],
    [urls.version, published ? { status: 200, ok: true, body: versionMeta } : { status: 404, ok: false }],
  ]);
  if (published && provenance) responses.set(urls.attestation, { status: 200, ok: true, body: { attestations: [attestation] } });
  const fetch = async (url) => {
    const response = responses.get(url);
    if (!response) return { status: 500, ok: false, json: async () => ({ error: `unexpected ${url}` }) };
    return { status: response.status, ok: response.ok, json: async () => response.body };
  };
  return { urls, fetch, version, hex, integrity, statement };
}

test('npm release state allows a new version and safely no-ops current or older published retries', async (t) => {
  const { releasePublishPlan } = await import(new URL('../scripts/npm-release-state.mjs', import.meta.url));
  const cwd = npmFixture(t, '1.2.0');
  const fresh = npmRegistryFixture({ latest: '1.1.0' });
  assert.deepEqual(
    await releasePublishPlan({ cwd, tag: 'v1.2.0', sha: 'a'.repeat(40), fetch: fresh.fetch }),
    { publish: true, reason: 'new-version', version: '1.2.0', latest: '1.1.0' },
  );
  const first = npmRegistryFixture({ latest: 'missing' });
  assert.equal((await releasePublishPlan({ cwd, tag: 'v1.2.0', sha: 'a'.repeat(40), fetch: first.fetch })).publish, true);

  const current = npmRegistryFixture({ published: true, latest: '1.2.0' });
  assert.deepEqual(
    await releasePublishPlan({ cwd, tag: 'v1.2.0', sha: 'a'.repeat(40), fetch: current.fetch }),
    { publish: false, reason: 'already-published-current-latest', version: '1.2.0', latest: '1.2.0' },
  );
  const older = npmRegistryFixture({ published: true, latest: '1.3.0' });
  assert.deepEqual(
    await releasePublishPlan({ cwd, tag: 'v1.2.0', sha: 'a'.repeat(40), fetch: older.fetch }),
    { publish: false, reason: 'already-published-newer-latest', version: '1.2.0', latest: '1.3.0' },
  );
});

test('npm release state fails closed on uncertain provenance, older unpublished version and registry errors', async (t) => {
  const { releasePublishPlan } = await import(new URL('../scripts/npm-release-state.mjs', import.meta.url));
  const cwd = npmFixture(t, '1.2.0');
  const sha = 'a'.repeat(40);
  const run = fixture => releasePublishPlan({ cwd, tag: 'v1.2.0', sha, fetch: fixture.fetch });
  const cases = [
    ['published without provenance', npmRegistryFixture({ published: true, latest: '1.2.0', provenance: false }), /provenance|attestation/],
    ['provenance wrong workflow', npmRegistryFixture({ published: true, latest: '1.2.0', workflowPath: '.github/workflows/evil.yml' }), /workflow|publish-prod/],
    ['provenance wrong repository', npmRegistryFixture({ published: true, latest: '1.2.0', repo: 'https://github.com/someone/jsn' }), /repository|jacebenson/],
    ['unpublished older than latest', npmRegistryFixture({ published: false, latest: '1.3.0' }), /latest|backwards|1\.3\.0/],
    ['published with older latest', npmRegistryFixture({ published: true, latest: '1.1.0' }), /latest|older|dist-tag/],
    ['published without latest tag', npmRegistryFixture({ published: true, latest: null }), /latest/],
    ['registry error', { fetch: async () => { throw new Error('registry unavailable'); } }, /registry unavailable/],
  ];
  for (const [name, fixture, pattern] of cases) {
    await assert.rejects(() => run(fixture), pattern, name);
  }
  const badTags = npmRegistryFixture({ latest: '1.2.0' });
  await assert.rejects(() => releasePublishPlan({
    cwd, tag: 'v1.2.0', sha,
    fetch: async url => url.includes('dist-tags') ? { status: 200, ok: true, json: async () => [] } : badTags.fetch(url),
  }), /dist-tags/);
  const badJson = npmRegistryFixture({ latest: '1.2.0' });
  await assert.rejects(() => releasePublishPlan({
    cwd, tag: 'v1.2.0', sha,
    fetch: async url => url.includes('dist-tags') ? { status: 200, ok: true, json: async () => { throw new Error('bad json'); } } : badJson.fetch(url),
  }), /dist-tags|json/i);
});
