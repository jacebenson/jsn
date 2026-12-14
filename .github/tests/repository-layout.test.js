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
