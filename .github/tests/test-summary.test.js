import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const checker = fileURLToPath(new URL('../scripts/check-test-budget.mjs', import.meta.url));
const runner = fileURLToPath(new URL('../../cli/scripts/test.mjs', import.meta.url));
const small = { tests: 3, pass: 1, fail: 0, cancelled: 0, skipped: 1, todo: 1, duration_ms: 12345 };
const clean = { tests: 1001, pass: 1001, fail: 0, cancelled: 0, skipped: 0, todo: 0, duration_ms: 12345 };

function run(summary, { status = 0, runnerMode = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsn-summary-'));
  const file = path.join(dir, 'summary.json');
  try {
    if (summary !== undefined) fs.writeFileSync(file, typeof summary === 'string' ? summary : JSON.stringify(summary));
    const code = `import { mock } from 'node:test';
      mock.module('node:child_process', { namedExports: { spawnSync: () => ({ status: ${JSON.stringify(status)} }) } });
      process.argv[1] = ${JSON.stringify(runner)};
      await import(${JSON.stringify(runner)});`;
    const env = { ...process.env, JSN_TEST_COUNT_FILE: file, JSN_SELECTED_TESTS_FILE: '', JSN_FULL_SUITE: '' };
    delete env.NODE_TEST_CONTEXT;
    const result = spawnSync(process.execPath, runnerMode
      ? ['--experimental-test-module-mocks', '--input-type=module', '-e', code]
      : [checker, file], {
      encoding: 'utf8', env,
    });
    assert.ifError(result.error);
    return result;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('checker and runner accept complete successful summaries above 1000 and report measurements', () => {
  for (const runnerMode of [false, true]) {
    const result = run(clean, { runnerMode });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Offline registered tests: 1001/);
    assert.match(result.stdout, /12345/);
  }
});

test('checker and runner reject missing, malformed, incomplete and non-clean summaries', () => {
  for (const summary of [undefined, '{', null, {}, { tests: 3, fail: 0, cancelled: 0 },
    { ...small, tests: 0 }, { ...small, pass: 0 }, { ...small, pass: -1 },
    { ...small, skipped: 0.5 }, { ...small, pass: 0, fail: 1 },
    { ...small, pass: 0, cancelled: 1 }, { ...small, error: 'final test summary missing' }]) {
    for (const runnerMode of [false, true]) {
      const result = run(summary, { runnerMode });
      assert.equal(result.status, 1, JSON.stringify({ summary, runnerMode, ...result }));
    }
  }
});

test('runner preserves nonzero and signal exits even with a clean summary', () => {
  for (const status of [7, null]) {
    const result = run(clean, { status, runnerMode: true });
    assert.equal(result.status, status ?? 1, result.stderr);
  }
});
