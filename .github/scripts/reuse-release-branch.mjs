// Validate an abandoned generated version bump before a lease-protected retry.
import fs from 'node:fs';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';

try {
  const [sha, tag, prsFile] = process.argv.slice(2);
  assert.match(sha || '', /^[a-f0-9]{40}$/);
  assert.match(tag || '', /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/);
  const git = (...args) => execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const prs = JSON.parse(fs.readFileSync(prsFile, 'utf8'));
  assert.ok(Array.isArray(prs));
  for (const pr of prs) {
    assert.equal(pr.state, 'CLOSED', 'previous release PR must be closed, not open or merged');
    assert.equal(pr.mergedAt, null, 'merged release branches cannot be reused');
    // gh CLI reports the GitHub Actions app as `app/github-actions` with
    // is_bot=true (see closed release PR lookup); older fixtures used the
    // REST-style bot login. Accept only these exact automation identities.
    const automated = pr.author?.login === 'github-actions[bot]' ||
      (pr.author?.login === 'app/github-actions' && pr.author?.is_bot === true);
    assert.ok(automated, 'previous PR must belong to release automation');
  }
  assert.equal(git('tag', '--list', tag), '', 'release tag already exists');
  assert.equal(git('show', '-s', '--format=%ae', sha), '41898282+github-actions[bot]@users.noreply.github.com');
  assert.equal(git('show', '-s', '--format=%s', sha), `chore: release ${tag}`);
  assert.equal(git('rev-list', '--parents', '-n', '1', sha).split(' ').length, 2, 'release bump must have one parent');
  git('merge-base', '--is-ancestor', `${sha}^`, 'refs/remotes/origin/main');
  assert.deepEqual(git('diff', '--name-only', `${sha}^`, sha).split('\n').sort(), ['cli/package-lock.json', 'cli/package.json']);
  const version = tag.slice(1);
  for (const file of ['cli/package.json', 'cli/package-lock.json']) {
    const before = JSON.parse(git('show', `${sha}^:${file}`));
    const after = JSON.parse(git('show', `${sha}:${file}`));
    assert.notEqual(before.version, version);
    assert.equal(after.version, version);
    after.version = before.version;
    if (file.endsWith('package-lock.json')) {
      assert.equal(after.packages[''].version, version);
      after.packages[''].version = before.packages[''].version;
    }
    assert.deepEqual(after, before, 'release branch contains changes beyond the version bump');
  }
  console.log(`Safe to retry abandoned release branch at ${sha}`);
} catch (error) {
  console.error(`Refusing release branch reuse: ${error.message}`);
  process.exitCode = 1;
}
