import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const repoRoot = path.resolve(new URL('../..', import.meta.url).pathname);
const scriptPath = path.join(repoRoot, '.github', 'scripts', 'check-site-docs-registry.mjs');

function runGuard(targetDir) {
  return spawnSync(process.execPath, [scriptPath, targetDir], { encoding: 'utf8' });
}

test('site docs registry guard passes on the repository', () => {
  const result = runGuard(repoRoot);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /Site docs registry check passed/);
});

test('site docs registry guard rejects unregistered files and accepts registered ones', () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'jsn-site-docs-guard-'));
  const write = (rel, content) => {
    const full = path.join(cwd, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
  };

  try {
    write('site/config/guides.json', JSON.stringify({ install: 'guides/install.md' }, null, 2));
    write('site/data/showcase-data.json', JSON.stringify([{ id: 'code', docs: 'features/code.md' }], null, 2));
    write('site/docs/README.md', '# Docs\n');
    write('site/docs/guides/install.md', '# Install\n');
    write('site/docs/features/code.md', '# Code\n');

    let result = runGuard(cwd);
    assert.equal(result.status, 0, result.stdout + result.stderr);

    // Unregistered file must fail.
    write('site/docs/guides/unapproved.md', '# Unapproved\n');
    result = runGuard(cwd);
    assert.notEqual(result.status, 0, 'unregistered file under site/docs/ must fail');
    assert.match(result.stderr, /Unregistered file\(s\) under site\/docs\//);
    assert.match(result.stderr, /site\/docs\/guides\/unapproved\.md/);

    // Registering it in site/config/guides.json makes it pass.
    write(
      'site/config/guides.json',
      JSON.stringify({ install: 'guides/install.md', unapproved: 'guides/unapproved.md' }, null, 2),
    );
    result = runGuard(cwd);
    assert.equal(result.status, 0, result.stdout + result.stderr);
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('ci.yml runs site docs registration guard in changes job before change selection', () => {
  const ciYml = fs.readFileSync(path.join(repoRoot, '.github', 'workflows', 'ci.yml'), 'utf8');
  const guardIdx = ciYml.indexOf('node .github/scripts/check-site-docs-registry.mjs');
  const changesIdx = ciYml.indexOf('node .github/scripts/changed-components.mjs');
  assert.ok(guardIdx !== -1, 'ci.yml must invoke check-site-docs-registry.mjs');
  assert.ok(changesIdx !== -1, 'ci.yml must invoke changed-components.mjs');
  assert.ok(guardIdx < changesIdx, 'site docs registration guard must run before changed-components.mjs');
});
