import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('../scripts/reuse-release-branch.mjs', import.meta.url));
test('release retry reuses only an unpublished bot version bump with no open or merged PR', t => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'jsn-release-retry-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
  git('init', '-q');
  git('config', 'user.name', 'github-actions[bot]');
  git('config', 'user.email', '41898282+github-actions[bot]@users.noreply.github.com');
  fs.mkdirSync(path.join(cwd, 'cli'));
  const write = version => {
    fs.writeFileSync(path.join(cwd, 'cli/package.json'), JSON.stringify({ name: 'fixture', version }));
    fs.writeFileSync(path.join(cwd, 'cli/package-lock.json'), JSON.stringify({ name: 'fixture', version, packages: { '': { name: 'fixture', version } } }));
  };
  write('1.0.0'); git('add', '.'); git('commit', '-qm', 'base');
  git('update-ref', 'refs/remotes/origin/main', 'HEAD');
  write('1.0.1'); git('add', '.'); git('commit', '-qm', 'chore: release v1.0.1');
  const sha = git('rev-parse', 'HEAD');
  const prs = path.join(cwd, 'prs.json');
  const run = (records, candidate = sha) => {
    fs.writeFileSync(prs, JSON.stringify(records));
    return spawnSync(process.execPath, [script, candidate, 'v1.0.1', prs], { cwd, encoding: 'utf8' });
  };
  assert.equal(run([{ state: 'CLOSED', mergedAt: null, author: { login: 'github-actions[bot]' } }]).status, 0);
  assert.equal(run([]).status, 0, 'failed PR creation can also retry');
  for (const record of [
    { state: 'OPEN', mergedAt: null, author: { login: 'github-actions[bot]' } },
    { state: 'MERGED', mergedAt: 'date', author: { login: 'github-actions[bot]' } },
    { state: 'CLOSED', mergedAt: null, author: { login: 'someone-else' } },
  ]) assert.notEqual(run([record]).status, 0);
  git('tag', 'v1.0.1');
  assert.notEqual(run([]).status, 0, 'published tag refuses reuse');
  git('tag', '-d', 'v1.0.1');
  fs.writeFileSync(path.join(cwd, 'unrelated.txt'), 'do not overwrite');
  git('add', '.'); git('commit', '-qm', 'chore: release v1.0.1');
  assert.notEqual(run([], git('rev-parse', 'HEAD')).status, 0, 'unrelated branch changes refuse reuse');
  assert.equal(git('rev-parse', sha), sha, 'validation never rewrites commits');
});
