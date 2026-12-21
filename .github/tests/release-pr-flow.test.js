import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const yaml = createRequire(new URL('../../cli/package.json', import.meta.url))('js-yaml');
const root = fileURLToPath(new URL('../../', import.meta.url));
const workflow = name => yaml.load(fs.readFileSync(path.join(root, '.github/workflows', name), 'utf8'));
const triggers = doc => doc.on ?? doc[true] ?? {};
const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsn-release-pr-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const source = path.join(dir, 'source');
  fs.mkdirSync(path.join(source, 'cli'), { recursive: true });
  git(source, 'init', '-b', 'main');
  git(source, 'config', 'user.name', 'Release test');
  git(source, 'config', 'user.email', 'release@example.invalid');
  const writePackage = version => {
    fs.writeFileSync(path.join(source, 'cli/package.json'), JSON.stringify({ name: '@jacebenson/jsn', version }, null, 2) + '\n');
    fs.writeFileSync(path.join(source, 'cli/package-lock.json'), JSON.stringify({
      name: '@jacebenson/jsn', version, lockfileVersion: 3, requires: true,
      packages: { '': { name: '@jacebenson/jsn', version } },
    }, null, 2) + '\n');
  };
  writePackage('1.0.0');
  fs.writeFileSync(path.join(source, 'cli/CHANGELOG.md'), '# Changelog\n\n- initial\n');
  fs.writeFileSync(path.join(source, 'cli/README.md'), 'initial\n');
  git(source, 'add', '.');
  git(source, 'commit', '-m', 'initial');
  git(source, 'tag', 'v1.0.0');
  fs.writeFileSync(path.join(source, 'cli/README.md'), 'feature\n');
  git(source, 'add', '.');
  git(source, 'commit', '-m', 'feat: add release flow');
  const remote = path.join(dir, 'remote.git');
  git(dir, 'init', '--bare', remote);
  git(source, 'remote', 'add', 'origin', remote);
  git(source, 'push', '-u', 'origin', 'main');
  git(source, 'push', 'origin', 'v1.0.0');
  return { dir, source, remote, writePackage };
}

async function createRelease(t, fx, options = {}) {
  const mod = await import(new URL('../scripts/prepare-release.mjs', import.meta.url));
  const result = mod.prepareRelease({ cwd: fx.source, releaseType: options.bump ?? 'patch', date: options.date ?? '2026-12-21' });
  const branch = options.branch ?? result.branch;
  git(fx.source, 'checkout', '-b', branch);
  git(fx.source, 'add', 'cli/package.json', 'cli/package-lock.json', 'cli/CHANGELOG.md', '.github/release-intent.json');
  git(fx.source, 'commit', '-m', `chore: release ${result.tag}`);
  const sha = git(fx.source, 'rev-parse', 'HEAD');
  git(fx.source, 'push', 'origin', `${branch}:refs/heads/${branch}`);
  return { ...result, branch, sha };
}

function prFor(rel, overrides = {}) {
  return {
    number: 42,
    state: 'open',
    merged_at: null,
    merge_commit_sha: null,
    base: { ref: 'main', repo: { full_name: 'jacebenson/jsn' } },
    head: { ref: rel.branch, sha: rel.sha, repo: { full_name: 'jacebenson/jsn' } },
    user: { login: 'github-actions[bot]', type: 'Bot' },
    ...overrides,
  };
}

async function mergeRelease(fx, rel, prOverrides = {}) {
  git(fx.source, 'push', 'origin', `${rel.sha}:refs/pull/42/head`);
  git(fx.source, 'checkout', 'main');
  git(fx.source, 'merge', '--no-ff', rel.branch, '-m', `Merge pull request #42 from jacebenson/${rel.branch}`);
  const sha = git(fx.source, 'rev-parse', 'HEAD');
  git(fx.source, 'push', 'origin', 'main');
  const pr = prFor(rel, {
    state: 'closed',
    merged_at: '2026-12-21T12:00:00Z',
    merge_commit_sha: sha,
    ...prOverrides,
  });
  return { sha, pr, prs: [pr] };
}

test('prepareRelease writes only version, lockfile, release notes and release marker', async (t) => {
  const fx = fixture(t);
  const { prepareRelease } = await import(new URL('../scripts/prepare-release.mjs', import.meta.url));
  const base = git(fx.source, 'rev-parse', 'HEAD');
  const result = prepareRelease({ cwd: fx.source, releaseType: 'patch', date: '2026-12-21' });
  assert.equal(result.version, '1.0.1');
  assert.equal(result.tag, 'v1.0.1');
  assert.equal(result.branch, 'release/v1.0.1');
  assert.equal(result.baseSha, base);
  const pkg = JSON.parse(fs.readFileSync(path.join(fx.source, 'cli/package.json'), 'utf8'));
  const lock = JSON.parse(fs.readFileSync(path.join(fx.source, 'cli/package-lock.json'), 'utf8'));
  assert.equal(pkg.version, '1.0.1');
  assert.equal(lock.version, '1.0.1');
  assert.equal(lock.packages[''].version, '1.0.1');
  const notes = fs.readFileSync(path.join(fx.source, 'cli/CHANGELOG.md'), 'utf8');
  assert.match(notes, /^# Changelog\n\n## v1\.0\.1 - 2026-12-21/);
  assert.match(notes, /feat: add release flow/);
  assert.match(notes, /- initial/);
  const marker = JSON.parse(fs.readFileSync(path.join(fx.source, '.github/release-intent.json'), 'utf8'));
  assert.deepEqual(marker, {
    schema: 1, version: '1.0.1', tag: 'v1.0.1', bump: 'patch',
    base_version: '1.0.0', base_sha: base, notes_file: 'cli/CHANGELOG.md',
  });
  assert.throws(() => prepareRelease({ cwd: fx.source, releaseType: 'nonsense' }), /release type|patch|minor|major/i);
});

test('verifyReleasePr accepts a canonical generated release PR on current main', async (t) => {
  const fx = fixture(t);
  const rel = await createRelease(t, fx);
  const { verifyReleasePr } = await import(new URL('../scripts/verify-release-pr.mjs', import.meta.url));
  const result = verifyReleasePr({
    cwd: fx.source, sha: rel.sha, ref: `refs/heads/${rel.branch}`,
    pr: prFor(rel), remote: fx.remote,
  });
  assert.equal(result.tag, rel.tag);
  assert.equal(result.sha, rel.sha);
  assert.equal(result.marker.version, rel.version);
});

test('verifyReleasePr rejects untrusted, stale and non-release changes', async (t) => {
  const { verifyReleasePr } = await import(new URL('../scripts/verify-release-pr.mjs', import.meta.url));
  const cases = [
    ['feature branch name', pr => ({ ...pr, head: { ...pr.head, ref: 'feature/v1.0.1' } }), /release branch|release\/v/],
    ['human author', pr => ({ ...pr, user: { login: 'outside-contributor', type: 'User' } }), /github-actions/],
    ['fork head', pr => ({ ...pr, head: { ...pr.head, repo: { full_name: 'someone/jsn' } } }), /canonical repository|fork/],
    ['non-main base', pr => ({ ...pr, base: { ...pr.base, ref: 'dev' } }), /main/],
    ['head sha mismatch', pr => ({ ...pr, head: { ...pr.head, sha: 'f'.repeat(40) } }), /head SHA|does not match/],
  ];
  for (const [name, mutatePr, pattern] of cases) {
    await t.test(name, async (t2) => {
      const fx = fixture(t2);
      const rel = await createRelease(t2, fx);
      assert.throws(() => verifyReleasePr({
        cwd: fx.source, sha: rel.sha, ref: `refs/heads/${rel.branch}`,
        pr: mutatePr(prFor(rel)), remote: fx.remote,
      }), pattern);
    });
  }

  await t.test('prepared release not on branch', async (t2) => {
    const fx = fixture(t2);
    const rel = await createRelease(t2, fx);
    git(fx.source, 'checkout', 'main');
    git(fx.source, 'push', 'origin', 'main:refs/heads/empty-release');
    assert.throws(() => verifyReleasePr({
      cwd: fx.source, sha: rel.sha, ref: 'refs/heads/empty-release',
      pr: prFor({ ...rel, branch: 'empty-release' }), remote: fx.remote,
    }), /release branch|release\/v|branch/);
  });

  await t.test('stale main is rejected until the release branch includes it', async (t2) => {
    const fx = fixture(t2);
    const rel = await createRelease(t2, fx);
    fs.writeFileSync(path.join(fx.source, 'cli/README.md'), 'later main work\n');
    git(fx.source, 'checkout', 'main');
    git(fx.source, 'add', '.');
    git(fx.source, 'commit', '-m', 'feat: later main');
    git(fx.source, 'push', 'origin', 'main');
    assert.throws(() => verifyReleasePr({
      cwd: fx.source, sha: rel.sha, ref: `refs/heads/${rel.branch}`,
      pr: prFor(rel), remote: fx.remote,
    }), /current main|up to date|not an ancestor/);
  });

  await t.test('extra non-release file is rejected even with a valid marker', async (t2) => {
    const fx = fixture(t2);
    const rel = await createRelease(t2, fx);
    fs.mkdirSync(path.join(fx.source, 'cli/src'), { recursive: true });
    fs.writeFileSync(path.join(fx.source, 'cli/src/evil.js'), 'export {};\n');
    git(fx.source, 'add', '.');
    git(fx.source, 'commit', '-m', 'hide code in release PR');
    const sha = git(fx.source, 'rev-parse', 'HEAD');
    git(fx.source, 'push', 'origin', `${rel.branch}:refs/heads/${rel.branch}`);
    assert.throws(() => verifyReleasePr({
      cwd: fx.source, sha, ref: `refs/heads/${rel.branch}`,
      pr: prFor({ ...rel, sha }), remote: fx.remote,
    }), /release changes|unexpected|allowed/);
  });

  await t.test('extra package manifest change is rejected', async (t2) => {
    const fx = fixture(t2);
    const rel = await createRelease(t2, fx);
    const pkgPath = path.join(fx.source, 'cli/package.json');
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
    pkg.description = 'smuggled';
    fs.writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + '\n');
    git(fx.source, 'add', '.');
    git(fx.source, 'commit', '-m', 'tamper package');
    const sha = git(fx.source, 'rev-parse', 'HEAD');
    git(fx.source, 'push', 'origin', `${rel.branch}:refs/heads/${rel.branch}`);
    assert.throws(() => verifyReleasePr({
      cwd: fx.source, sha, ref: `refs/heads/${rel.branch}`,
      pr: prFor({ ...rel, sha }), remote: fx.remote,
    }), /package\.json|version/);
  });
});

test('verifyReleaseMerge accepts an authorized merge of the generated release PR', async (t) => {
  const fx = fixture(t);
  const rel = await createRelease(t, fx);
  const merged = await mergeRelease(fx, rel);
  const { verifyReleaseMerge } = await import(new URL('../scripts/verify-release-merge.mjs', import.meta.url));
  const result = verifyReleaseMerge({
    cwd: fx.source, sha: merged.sha, eventName: 'push', eventRef: 'refs/heads/main',
    eventSha: merged.sha, prs: merged.prs, remote: fx.remote,
  });
  assert.equal(result.release, true);
  assert.equal(result.tag, rel.tag);
  assert.equal(result.sha, merged.sha);
  assert.equal(result.pr, 42);
});

test('verifyReleaseMerge rejects untrusted or changed merge provenance', async (t) => {
  const { verifyReleaseMerge } = await import(new URL('../scripts/verify-release-merge.mjs', import.meta.url));

  await t.test('no merged pull request', async (t2) => {
    const fx = fixture(t2);
    const rel = await createRelease(t2, fx);
    const merged = await mergeRelease(fx, rel);
    assert.throws(() => verifyReleaseMerge({
      cwd: fx.source, sha: merged.sha, eventName: 'push', eventRef: 'refs/heads/main',
      eventSha: merged.sha, prs: [], remote: fx.remote,
    }), /merged pull request/);
  });

  await t.test('human author cannot publish a marker-bearing PR', async (t2) => {
    const fx = fixture(t2);
    const rel = await createRelease(t2, fx);
    const merged = await mergeRelease(fx, rel, { user: { login: 'jacebenson', type: 'User' } });
    assert.throws(() => verifyReleaseMerge({
      cwd: fx.source, sha: merged.sha, eventName: 'push', eventRef: 'refs/heads/main',
      eventSha: merged.sha, prs: merged.prs, remote: fx.remote,
    }), /github-actions/);
  });

  await t.test('merged tree must match the approved PR head tree', async (t2) => {
    const fx = fixture(t2);
    const rel = await createRelease(t2, fx);
    const merged = await mergeRelease(fx, rel);
    const pr = { ...merged.pr, head: { ...merged.pr.head, sha: git(fx.source, 'rev-parse', 'main~1') } };
    assert.throws(() => verifyReleaseMerge({
      cwd: fx.source, sha: merged.sha, eventName: 'push', eventRef: 'refs/heads/main',
      eventSha: merged.sha, prs: [pr], remote: fx.remote,
    }), /tree|approved/);
  });

  await t.test('candidate not on canonical main is rejected', async (t2) => {
    const fx = fixture(t2);
    const rel = await createRelease(t2, fx);
    assert.throws(() => verifyReleaseMerge({
      cwd: fx.source, sha: rel.sha, eventName: 'push', eventRef: 'refs/heads/main',
      eventSha: rel.sha, prs: [prFor(rel, { state: 'closed', merged_at: '2026-12-21T12:00:00Z', merge_commit_sha: rel.sha })],
      remote: fx.remote,
    }), /ancestor of canonical main|not on main/);
  });

  await t.test('event ref and sha must match a main push', async (t2) => {
    const fx = fixture(t2);
    const rel = await createRelease(t2, fx);
    const merged = await mergeRelease(fx, rel);
    assert.throws(() => verifyReleaseMerge({
      cwd: fx.source, sha: merged.sha, eventName: 'workflow_dispatch', eventRef: 'refs/heads/feature',
      eventSha: merged.sha, prs: merged.prs, remote: fx.remote,
    }), /main/);
    assert.throws(() => verifyReleaseMerge({
      cwd: fx.source, sha: merged.sha, eventName: 'push', eventRef: 'refs/heads/main',
      eventSha: 'f'.repeat(40), prs: merged.prs, remote: fx.remote,
    }), /tag push|event SHA|immutable|push SHA/);
  });

  await t.test('ordinary main commits without a release marker change are ignored', async (t2) => {
    const fx = fixture(t2);
    const { detectReleaseCommit } = await import(new URL('../scripts/verify-release-merge.mjs', import.meta.url));
    assert.equal(detectReleaseCommit({ cwd: fx.source, sha: git(fx.source, 'rev-parse', 'HEAD') }).release, false);
  });
});

test('verifyReleaseBranch accepts generated release branch and rejects feature refs', async (t) => {
  const fx = fixture(t);
  const rel = await createRelease(t, fx);
  const { verifyReleaseBranch } = await import(new URL('../scripts/verify-release-branch.mjs', import.meta.url));
  const result = verifyReleaseBranch({ cwd: fx.source, sha: rel.sha, ref: `refs/heads/${rel.branch}`, remote: fx.remote });
  assert.equal(result.tag, rel.tag);
  assert.throws(() => verifyReleaseBranch({
    cwd: fx.source, sha: rel.sha, ref: 'refs/heads/feature/v1.0.1', remote: fx.remote,
  }), /release branch|release\/v/);
  assert.throws(() => verifyReleaseBranch({
    cwd: fx.source, sha: rel.sha, ref: 'refs/heads/release/v9.9.9', remote: fx.remote,
  }), /branch|candidate/);
});

test('finalize ensures one immutable production tag and extracts approved notes', async (t) => {
  const fx = fixture(t);
  const rel = await createRelease(t, fx);
  const { ensureTag, extractReleaseNotes } = await import(new URL('../scripts/finalize-release.mjs', import.meta.url));
  assert.match(extractReleaseNotes({ cwd: fx.source, sha: rel.sha, tag: rel.tag }), /^## v1\.0\.1 - 2026-12-21\n\n- [a-f0-9]+ feat: add release flow/m);
  const created = ensureTag({ cwd: fx.source, tag: rel.tag, sha: rel.sha, remote: 'origin' });
  assert.equal(created.created, true);
  assert.equal(created.sha, rel.sha);
  assert.equal(git(fx.source, 'ls-remote', '--tags', 'origin', `refs/tags/${rel.tag}`).split(/\s/)[0], rel.sha);
  const retried = ensureTag({ cwd: fx.source, tag: rel.tag, sha: rel.sha, remote: 'origin' });
  assert.equal(retried.created, false);
  assert.equal(retried.sha, rel.sha);
  assert.throws(() => ensureTag({ cwd: fx.source, tag: rel.tag, sha: 'f'.repeat(40), remote: 'origin' }), /already points|expected/);
  assert.equal(git(fx.source, 'ls-remote', '--tags', 'origin', `refs/tags/${rel.tag}`).split(/\s/)[0], rel.sha);
});

test('release workflows gate release PR creation, merge and publication on trusted provenance', () => {
  const prepare = workflow('release-prod.yml');
  const gate = workflow('release-pr-gate.yml');
  const finalize = workflow('release-finalize.yml');
  const publish = workflow('publish-prod.yml');

  assert.equal(Object.hasOwn(triggers(prepare), 'push'), false, 'prepare never runs on push');
  assert.deepEqual(Object.keys(triggers(prepare)), ['workflow_dispatch']);
  assert.deepEqual(triggers(prepare).workflow_dispatch.inputs.release_type.options, ['patch', 'minor', 'major']);
  assert.deepEqual(prepare.permissions, { actions: 'write', contents: 'write', 'pull-requests': 'write' });
  assert.equal(prepare.concurrency.group, 'production-release');
  assert.equal(prepare.concurrency['cancel-in-progress'], false);
  const prepareRun = prepare.jobs.prepare.steps.map(step => String(step.run || '')).join('\n');
  assert.match(prepareRun, /prepare-release\.mjs/);
  assert.match(prepareRun, /gh pr create/);
  assert.match(prepareRun, /gh pr list/);
  assert.match(prepareRun, /gh workflow run release-pr-gate\.yml --ref/);
  assert.doesNotMatch(prepareRun, /npm version|git tag|HEAD:main|gh pr merge|publish-prod\.yml/);

  assert.equal(gate.jobs.validate.steps.find(step => step.uses?.startsWith('actions/checkout@')).with.repository, 'jacebenson/jsn');
  assert.equal(gate.jobs.validate.steps.find(step => step.uses?.startsWith('actions/checkout@')).with.ref, 'main');
  assert.ok(gate.jobs.validate.steps.some(step => /verify-release-pr\.mjs/.test(String(step.run || ''))));
  const cliValidation = gate.jobs['cli-validation'];
  assert.equal(cliValidation.needs, 'validate');
  assert.equal(cliValidation.uses, './.github/workflows/cli.yml');
  assert.equal(cliValidation.with.full_suite, true);
  assert.equal(cliValidation.with.ref, '${{ inputs.sha }}');
  const live = gate.jobs['live-acceptance'];
  assert.equal(live.needs, 'validate');
  assert.equal(live.uses, './.github/workflows/yaml-live-acceptance.yml');
  assert.equal(live.with.sha, '${{ inputs.sha }}');
  assert.equal(live.secrets, 'inherit');
  assert.equal(live['continue-on-error'], undefined);
  assert.equal(gate.jobs.Tests.name, 'Tests');
  assert.deepEqual([...gate.jobs.Tests.needs].sort(), ['cli-validation', 'live-acceptance', 'validate']);
  assert.equal(gate.jobs.Tests['continue-on-error'], undefined);

  assert.equal(Object.hasOwn(triggers(finalize), 'push'), true);
  assert.deepEqual(triggers(finalize).push.branches, ['main']);
  assert.ok(triggers(finalize).push.paths.includes('.github/release-intent.json'));
  assert.ok(triggers(finalize).workflow_dispatch.inputs.sha.required);
  assert.equal(finalize.concurrency.group, 'production-release');
  const verify = finalize.jobs.verify;
  assert.equal(verify.steps.find(step => step.uses?.startsWith('actions/checkout@')).with.ref, 'main');
  assert.equal(verify.steps.find(step => step.uses?.startsWith('actions/checkout@')).with.repository, 'jacebenson/jsn');
  assert.ok(verify.steps.some(step => /verify-release-merge\.mjs/.test(String(step.run || ''))));
  const release = finalize.jobs.release;
  assert.equal(release.needs, 'verify');
  assert.equal(release.if, "needs.verify.outputs.release == 'true'");
  const finalizeRun = release.steps.map(step => String(step.run || '')).join('\n');
  assert.match(finalizeRun, /finalize-release\.mjs/);
  assert.match(finalizeRun, /gh workflow run publish-prod\.yml --ref main -f tag="\$TAG"/);
  assert.match(finalizeRun, /gh workflow run promote-main-to-dev\.yml --ref main/);
  assert.match(finalizeRun, /gh workflow run acceptance\.yml --ref "\$TAG"/);
  assert.doesNotMatch(finalizeRun, /HEAD:main|push origin main|git push origin main/);
  assert.equal(release.steps.find(step => /gh workflow run acceptance\.yml/.test(String(step.run || '')))['continue-on-error'], true);

  // OIDC publishing identity and protected environments are not changed.
  assert.equal(publish.name, 'Release (auto): Publish npm @latest');
  assert.equal(publish.jobs.publish.environment, 'prod');
  assert.equal(publish.jobs.publish.permissions['id-token'], 'write');
  const liveWorkflow = workflow('yaml-live-acceptance.yml');
  assert.equal(liveWorkflow.jobs['live-yaml'].environment, 'vendor-2');
  assert.equal(liveWorkflow.jobs['live-yaml']['continue-on-error'], undefined);
});
