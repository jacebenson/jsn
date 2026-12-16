import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const runner = join(here, 'run.mjs');
const fakeCli = join(here, 'test-fixtures', 'fake-jsn.mjs');
const actualScenario = join(here, 'group-lifecycle', 'scenario.yaml');

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'jsn-yaml-demo-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const scenario = join(dir, 'scenario.yaml');
  writeFileSync(scenario, [
    'run:',
    '  prefix: preflight-test',
    'steps:',
    '  - name: scenario command',
    '    argv: [groups, list, --query, "name=probe"]',
    '    expect:',
    '      exit: 0',
    '      json:',
    '        data.selected_profile: selected',
    '        data.live_user: admin',
    'cleanup: []',
    '',
  ].join('\n'));
  return { scenario, log: join(dir, 'calls.jsonl'), dir };
}
function run(args, env = {}) {
  return spawnSync(process.execPath, [runner, ...args], {
    encoding: 'utf8', timeout: 20000,
    env: { ...process.env, JSN_YAML_DEMO_CLI: fakeCli, ...env },
  });
}
function calls(log) {
  if (!existsSync(log)) return [];
  return readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line).args);
}
const liveArgs = (scenario, log, extra = []) => [scenario, '--profile', 'selected', '--expect-instance', 'https://dev.example.com', '--expect-user', 'admin', ...extra];

test('two profiles: selects runtime profile by name and runs scenario', t => {
  const { scenario, log } = fixture(t);
  const result = run(liveArgs(scenario, log, ['--require-admin']), { JSN_YAML_DEMO_TEST_LOG: log });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const report = JSON.parse(result.stdout);
  assert.equal(report.ok, true);
  const local = report.outcomes.find(outcome => outcome.name.includes('local profile'));
  assert.equal(local.observed['profile.name'], 'selected');
  assert.equal(local.observed.selected_by, '.name');
  assert.equal(report.outcomes.find(outcome => outcome.name.includes('admin role')).status, 'passed');
  const invoked = calls(log);
  assert.equal(invoked.filter(args => args.includes('groups')).length, 1);
  assert.ok(invoked.some(args => args.includes('--local') && args.includes('selected')));
});

test('wrong origin matches the first decoy profile but refuses before any scenario call', t => {
  const { scenario, log } = fixture(t);
  const result = run([
    scenario, '--profile', 'selected', '--expect-instance', 'https://decoy.example.com', '--expect-user', 'admin',
  ], { JSN_YAML_DEMO_TEST_LOG: log });
  assert.equal(result.status, 1);
  const report = JSON.parse(result.stdout);
  assert.equal(report.ok, false);
  assert.match(report.error, /Instance origin mismatch/);
  assert.equal(report.outcomes[0].status, 'failed');
  const invoked = calls(log);
  assert.equal(invoked.filter(args => !args.includes('auth')).length, 0);
  assert.ok(invoked.every(args => args.includes('--local')));
});

test('--validate is offline and needs no profile or credentials', t => {
  const { dir } = fixture(t);
  const log = join(dir, 'validate-calls.jsonl');
  const result = run([actualScenario, '--validate'], {
    HOME: dir, XDG_CONFIG_HOME: dir, XDG_STATE_HOME: dir, JSN_YAML_DEMO_TEST_LOG: log,
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.equal(JSON.parse(result.stdout).valid, true);
  assert.equal(existsSync(log), false);
});

test('live user mismatch refuses before any scenario call', t => {
  const { scenario, log } = fixture(t);
  const result = run(liveArgs(scenario, log), { JSN_YAML_DEMO_TEST_LOG: log, JSN_YAML_DEMO_FAKE_USER: 'not.admin' });
  assert.equal(result.status, 1);
  const report = JSON.parse(result.stdout);
  assert.match(report.error, /Live user mismatch/);
  assert.equal(report.outcomes.at(-1).status, 'failed');
  assert.equal(calls(log).filter(args => args.includes('groups')).length, 0);
});

test('--require-admin refuses when no active admin role row is visible', t => {
  const { scenario, log } = fixture(t);
  const result = run(liveArgs(scenario, log, ['--require-admin']), { JSN_YAML_DEMO_TEST_LOG: log, JSN_YAML_DEMO_FAKE_NO_ADMIN: '1' });
  assert.equal(result.status, 1);
  const report = JSON.parse(result.stdout);
  assert.match(report.error, /no active admin role row proven/);
  assert.equal(report.outcomes.at(-1).status, 'failed');
  const invoked = calls(log);
  assert.ok(invoked.some(args => args.includes('users') && args.includes('roles')));
  assert.equal(invoked.filter(args => args.includes('groups')).length, 0);
});
