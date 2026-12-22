import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';

const policy = new URL('../../cli/test/repository-layout.test.js', import.meta.url);

test('repository policy rejects added evidence and blocker reports without banning product fixtures', () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'jsn-layout-policy-'));
  const write = (file, text = '{}\n') => {
    fs.mkdirSync(path.dirname(path.join(cwd, file)), { recursive: true });
    fs.writeFileSync(path.join(cwd, file), text);
  };
  const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const run = () => spawnSync(process.execPath, ['--test', 'cli/test/repository-layout.test.js'], { cwd, env, encoding: 'utf8' });
  try {
    git('init');
    write('cli/test/repository-layout.test.js', fs.readFileSync(policy, 'utf8'));
    write('cli/src/subscription-evidence.js', 'export {};\n');
    write('site/test/fixtures/results.json');
    write('site/docs/maintainers/testing.md', '# Testing\n');
    git('add', '.');
    let result = run();
    assert.equal(result.status, 0, result.stdout + result.stderr);

    for (const [file, staged] of [
      ['site/docs/evidence/run.json', true],
      ['site/test/Evidence/screenshot.png', false],
      ['site/docs/blockers/release.md', true],
      ['site/BLOCKERS.md', false],
      ['cli/.blockers/run.txt', true],
      ['.github/evidence.json', false],
      ['site/docs/evidence-report.md', true],
      ['site/docs/evidence-archive/run.json', false],
      ['site/.task-evidence/run.json', true],
      ['site/docs/blockers-release.md', false],
    ]) {
      write(file);
      if (staged) git('add', file);
      result = run();
      assert.notEqual(result.status, 0, `${file} must fail the repository policy`);
      assert.match(result.stdout + result.stderr, /Do not commit evidence or blockers folders\/reports/);
      assert.ok((result.stdout + result.stderr).includes(file), `failure must identify ${file}`);
      if (staged) git('rm', '--cached', file);
      fs.rmSync(path.join(cwd, file));
    }
    result = run();
    assert.equal(result.status, 0, result.stdout + result.stderr);
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('nested trusted-policy checkouts pass the layout boundary under .github and fail at the repository root', () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'jsn-layout-nested-'));
  const write = (file, text = 'export {};\n') => {
    fs.mkdirSync(path.dirname(path.join(cwd, file)), { recursive: true });
    fs.writeFileSync(path.join(cwd, file), text);
  };
  const git = (dir, ...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const run = () => spawnSync(process.execPath, ['--test', 'cli/test/repository-layout.test.js'], { cwd, env, encoding: 'utf8' });
  const nestedCheckout = (relativePath) => {
    const target = path.join(cwd, relativePath);
    fs.mkdirSync(target, { recursive: true });
    git(target, 'init');
    write(`${relativePath}/.github/scripts/npm-release-state.mjs`);
  };
  try {
    git(cwd, 'init');
    write('cli/test/repository-layout.test.js', fs.readFileSync(policy, 'utf8'));
    write('cli/src/index.js');
    git(cwd, 'add', '.');
    let result = run();
    assert.equal(result.status, 0, result.stdout + result.stderr);

    nestedCheckout('.github/trusted-release-policy');
    result = run();
    assert.equal(result.status, 0, `nested checkout under .github must pass:\n${result.stdout}${result.stderr}`);

    fs.rmSync(path.join(cwd, '.github/trusted-release-policy'), { recursive: true, force: true });
    nestedCheckout('.trusted-release-policy');
    result = run();
    assert.notEqual(result.status, 0, 'a trusted-policy checkout at the repository root must fail the layout policy');
    assert.match(result.stdout + result.stderr, /Only \.github\/, cli\/, and site\/ are allowed/);
    assert.ok((result.stdout + result.stderr).includes('.trusted-release-policy'));
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('repository policy rejects bloated or feature-catalog SKILL.md', () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'jsn-layout-skill-'));
  const write = (file, text) => {
    fs.mkdirSync(path.dirname(path.join(cwd, file)), { recursive: true });
    fs.writeFileSync(path.join(cwd, file), text);
  };
  const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const run = () => spawnSync(process.execPath, ['--test', 'cli/test/repository-layout.test.js'], { cwd, env, encoding: 'utf8' });
  try {
    git('init');
    write('cli/test/repository-layout.test.js', fs.readFileSync(policy, 'utf8'));
    write('cli/skills/servicenow/SKILL.md', '# Skill\nUse `jsn find` and `jsn --help`.\n');
    git('add', '.');
    let result = run();
    assert.equal(result.status, 0, result.stdout + result.stderr);

    write('cli/skills/servicenow/SKILL.md', '# Skill\nUse `jsn pa scores <id>`.\n');
    result = run();
    assert.notEqual(result.status, 0, 'feature-specific jsn command in SKILL.md must fail');
    assert.match(result.stdout + result.stderr, /feature-specific jsn command\(s\): pa/);

    write('cli/skills/servicenow/SKILL.md', 'line\n'.repeat(60));
    result = run();
    assert.notEqual(result.status, 0, 'oversized SKILL.md must fail');
    assert.match(result.stdout + result.stderr, /lines \(max 50\)/);
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});
