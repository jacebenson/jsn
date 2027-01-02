import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, chmodSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const runner = join(here, 'run.mjs');
const pollCli = join(here, 'test-fixtures', 'poll-jsn.mjs');
const fakeCli = join(here, 'test-fixtures', 'fake-jsn.mjs');

function fixture(t, scenarioText, assets = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'jsn-yaml-demo-runner-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const scenario = join(dir, 'scenario.yaml');
  writeFileSync(scenario, scenarioText);
  for (const [name, body] of Object.entries(assets)) { mkdirSync(join(dir, name, '..'), { recursive: true }); writeFileSync(join(dir, name), body); }
  return { dir, scenario, log: join(dir, 'calls.jsonl'), count: join(dir, 'count') };
}
const live = (scenario, cli, extra = []) => [scenario, '--profile', 'selected', '--expect-instance', 'https://dev.example.com', '--expect-user', 'admin', ...extra];
function run(args, env) {
  return spawnSync(process.execPath, [runner, ...args], { encoding: 'utf8', timeout: 20000, env: { ...process.env, ...env } });
}
const calls = log => readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line).args);

test('run.slug is the run name with underscores for identifiers', t => {
  const fakeCli = join(here, 'test-fixtures', 'fake-jsn.mjs');
  const { scenario, log } = fixture(t, [
    'run: { prefix: runner-slug }',
    'steps:',
    '  - name: use identifier-safe run slug',
    '    argv: [records, list, --table, "u_${run.slug}"]',
    '    expect: { exit: 0, json: { data.count: 1 } }',
    'cleanup: []',
  ].join('\n'));
  const result = run(live(scenario, fakeCli), { JSN_YAML_DEMO_CLI: fakeCli, JSN_YAML_DEMO_TEST_LOG: log });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const report = JSON.parse(result.stdout);
  assert.equal(report.variables['run.slug'], report.run_name.replaceAll('-', '_'));
  assert.match(report.variables['run.slug'], /^[a-z0-9_]+$/);
  assert.ok(calls(log).some(args => args.includes(`u_${report.variables['run.slug']}`)));
});

test('file asset is interpolated and passed as a task-local file', t => {
  const { scenario, log } = fixture(t, [
    'run: { prefix: runner-test }',
    'steps:',
    '  - name: use script asset',
    '    file: assets/script.js',
    '    argv: [rest, script, --file, "${file}"]',
    '    expect: { exit: 0, json: { data.copied: "${file}", data.content: "hello ${run.name}" } }',
    'cleanup: []',
  ].join('\n'), { 'assets/script.js': 'hello ${run.name}' });
  const result = run(live(scenario, pollCli), { JSN_YAML_DEMO_CLI: pollCli, JSN_YAML_DEMO_TEST_LOG: log });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const report = JSON.parse(result.stdout);
  const step = report.outcomes.find(o => o.name === 'use script asset');
  assert.equal(step.status, 'passed');
  assert.equal(step.file.mode, '0600');

});

test('poll retries a bounded read until the expectation passes', t => {
  const { scenario, log, count } = fixture(t, [
    'run: { prefix: runner-poll }',
    'steps:',
    '  - name: wait for probe',
    '    poll: { attempts: 4, delay_ms: 0 }',
    '    argv: [probe]',
    '    expect: { exit: 0, json: { data.attempts: 3 } }',
    'cleanup: []',
  ].join('\n'));
  const result = run(live(scenario, pollCli), { JSN_YAML_DEMO_CLI: pollCli, JSN_YAML_DEMO_TEST_LOG: log, JSN_YAML_DEMO_POLL_FILE: count });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const report = JSON.parse(result.stdout);
  const step = report.outcomes.find(o => o.name === 'wait for probe');
  assert.equal(step.attempts, 3);
  assert.equal(readFileSync(count, 'utf8'), '3');
});

test('poll stops at its attempt bound without claiming success', t => {
  const { scenario, log, count } = fixture(t, [
    'run: { prefix: runner-poll-fail }',
    'steps:',
    '  - name: bounded failure',
    '    poll: { attempts: 2, delay_ms: 0 }',
    '    argv: [probe]',
    '    expect: { exit: 0, json: { data.attempts: 5 } }',
    'cleanup: []',
  ].join('\n'));
  const result = run(live(scenario, pollCli), { JSN_YAML_DEMO_CLI: pollCli, JSN_YAML_DEMO_TEST_LOG: log, JSN_YAML_DEMO_POLL_FILE: count });
  assert.equal(result.status, 1);
  const report = JSON.parse(result.stdout);
  assert.equal(report.ok, false);
  assert.equal(report.outcomes.find(o => o.name === 'bounded failure').status, 'failed');
  assert.equal(readFileSync(count, 'utf8'), '2');
});

test('exact saved placeholders keep numeric and boolean types while literal strings stay strict', t => {
  const { scenario, log } = fixture(t, [
    'run: { prefix: runner-types }',
    'steps:',
    '  - name: save numeric count',
    '    argv: [groups, list]',
    '    save: { saved_count: data.count }',
    '    expect: { exit: 0, json: { data.count: 1 } }',
    '  - name: compare saved numeric count',
    '    argv: [groups, list, --limit, "${saved_count}"]',
    '    expect: { exit: 0, json: { data.count: "${saved_count}" } }',
    '  - name: save boolean flag',
    '    argv: [auth, status, --local, --details]',
    '    save: { active_flag: data.profiles.1.active }',
    '    expect: { exit: 0, json: { data.profiles.1.active: true } }',
    '  - name: compare saved boolean flag',
    '    argv: [auth, status, --local, --details]',
    '    expect: { exit: 0, json: { data.profiles.1.active: "${active_flag}" } }',
    'cleanup: []',
  ].join('\n'));
  const result = run(live(scenario, fakeCli), { JSN_YAML_DEMO_CLI: fakeCli, JSN_YAML_DEMO_TEST_LOG: log });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const report = JSON.parse(result.stdout);
  assert.equal(report.ok, true);
  const invoked = readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line).args);
  assert.ok(invoked.some(args => args.includes('--limit') && args[args.indexOf('--limit') + 1] === '1'));
});

test('literal string 2 still does not equal numeric 2', t => {
  const { scenario, log, count } = fixture(t, [
    'run: { prefix: runner-literal-strict }',
    'steps:',
    '  - name: literal string rejects number',
    '    argv: [probe]',
    '    expect: { exit: 0, json: { data.attempts: "2" } }',
    'cleanup: []',
  ].join('\n'));
  writeFileSync(count, '1');
  const result = run(live(scenario, pollCli), { JSN_YAML_DEMO_CLI: pollCli, JSN_YAML_DEMO_TEST_LOG: log, JSN_YAML_DEMO_POLL_FILE: count });
  assert.equal(result.status, 1);
  const report = JSON.parse(result.stdout);
  assert.equal(report.ok, false);
  const step = report.outcomes.find(o => o.name === 'literal string rejects number');
  assert.equal(step.status, 'failed');
  assert.deepEqual(step.mismatch, { path: 'data.attempts', expected: '2', actual: 2 });
});

test('shared setup creates one fixture reused by two cases and cleanup deletes it once with timing and call counts', t => {
  const { dir, scenario, log } = fixture(t, [
    'run: { prefix: shared-case }',
    'setup:',
    '  - name: create one shared group',
    '    data_file: assets/group.yaml',
    '    argv: [groups, create, --data-file, "${data_file}"]',
    '    save: { group_id: data.sys_id }',
    '    expect: { exit: 0, json: { data.sys_id: group-1 } }',
    'cases:',
    '  - name: first case',
    '    steps:',
    '      - name: update to one',
    '        data_file: assets/update-one.yaml',
    '        argv: [groups, update, "${group_id}", --data-file, "${data_file}"]',
    '        expect: { exit: 0, json: { data.sys_id: group-1, data.description: "one ${run.name}" } }',
    '      - name: read one',
    '        argv: [groups, list, --query, "sys_id=${group_id}", --limit, "1"]',
    '        expect: { exit: 0, json: { data.count: 1, data.records.0.description: "one ${run.name}" } }',
    '  - name: second case',
    '    steps:',
    '      - name: update to two',
    '        data_file: assets/update-two.yaml',
    '        argv: [groups, update, "${group_id}", --data-file, "${data_file}"]',
    '        expect: { exit: 0, json: { data.sys_id: group-1, data.description: "two ${run.name}" } }',
    '      - name: read two',
    '        argv: [groups, list, --query, "sys_id=${group_id}", --limit, "1"]',
    '        expect: { exit: 0, json: { data.count: 1, data.records.0.description: "two ${run.name}" } }',
    'cleanup:',
    '  - name: delete shared group',
    '    argv: [groups, delete, "${group_id}", --force]',
    '    expect: { exit: 0, json: { data.identifier: group-1 } }',
    '  - name: verify shared group absent',
    '    argv: [groups, list, --query, "sys_id=${group_id}", --limit, "1"]',
    '    expect: { exit: 0, json: { data.count: 0 } }',
  ].join('\n'), {
    'assets/group.yaml': 'name: "${run.name}"\ndescription: "created ${run.name}"\n',
    'assets/update-one.yaml': 'description: "one ${run.name}"\n',
    'assets/update-two.yaml': 'description: "two ${run.name}"\n',
  });
  const result = run(live(scenario, fakeCli), { JSN_YAML_DEMO_CLI: fakeCli, JSN_YAML_DEMO_TEST_LOG: log, JSN_YAML_DEMO_GROUPS_STATE: join(dir, 'groups.json') });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const report = JSON.parse(result.stdout);
  assert.equal(report.ok, true);
  assert.equal(report.summary.setup.steps, 1);
  assert.deepEqual(report.summary.cases.map(item => [item.name, item.status, item.steps]), [['first case', 'passed', 2], ['second case', 'passed', 2]]);
  assert.equal(report.summary.cleanup.steps, 2);
  assert.equal(report.summary.cli_calls, 9);
  assert.equal(report.summary.cli_calls, report.outcomes.reduce((total, outcome) => total + (outcome.calls || 0), 0));
  for (const outcome of report.outcomes) { assert.equal(typeof outcome.duration_ms, 'number'); assert.ok(outcome.duration_ms >= 0); assert.ok(outcome.calls >= 1); }
  assert.ok(report.summary.cases.every(item => typeof item.duration_ms === 'number' && item.duration_ms >= 0));
  const invoked = calls(log).filter(args => args.includes('groups'));
  assert.equal(invoked.filter(args => args.includes('create')).length, 1);
  assert.equal(invoked.filter(args => args.includes('update')).length, 2);
  assert.equal(invoked.filter(args => args.includes('delete')).length, 1);
  assert.equal(report.outcomes.filter(outcome => outcome.kind === 'setup').length, 1);
  assert.equal(report.outcomes.filter(outcome => outcome.kind === 'step').length, 4);
  assert.equal(report.outcomes.filter(outcome => outcome.kind === 'cleanup').length, 2);
  assert.deepEqual([...new Set(report.outcomes.filter(outcome => outcome.case).map(outcome => outcome.case))], ['first case', 'second case']);
});

test('a failed case stops later cases while cleanup still removes the shared fixture once', t => {
  const { dir, scenario, log } = fixture(t, [
    'run: { prefix: shared-fail }',
    'setup:',
    '  - name: create one shared group',
    '    data_file: assets/group.yaml',
    '    argv: [groups, create, --data-file, "${data_file}"]',
    '    save: { group_id: data.sys_id }',
    '    expect: { exit: 0, json: { data.sys_id: group-1 } }',
    'cases:',
    '  - name: failing case',
    '    steps:',
    '      - name: wrong description expectation',
    '        data_file: assets/update-one.yaml',
    '        argv: [groups, update, "${group_id}", --data-file, "${data_file}"]',
    '        expect: { exit: 0, json: { data.description: "not the value" } }',
    '  - name: later case must not run',
    '    steps:',
    '      - name: would update again',
    '        argv: [groups, list, --query, "sys_id=${group_id}", --limit, "1"]',
    '        expect: { exit: 0, json: { data.count: 1 } }',
    'cleanup:',
    '  - name: delete shared group',
    '    argv: [groups, delete, "${group_id}", --force]',
    '    expect: { exit: 0, json: { data.identifier: group-1 } }',
    '  - name: verify shared group absent',
    '    argv: [groups, list, --query, "sys_id=${group_id}", --limit, "1"]',
    '    expect: { exit: 0, json: { data.count: 0 } }',
  ].join('\n'), {
    'assets/group.yaml': 'name: "${run.name}"\ndescription: "created ${run.name}"\n',
    'assets/update-one.yaml': 'description: "one ${run.name}"\n',
  });
  const result = run(live(scenario, fakeCli), { JSN_YAML_DEMO_CLI: fakeCli, JSN_YAML_DEMO_TEST_LOG: log, JSN_YAML_DEMO_GROUPS_STATE: join(dir, 'groups.json') });
  assert.equal(result.status, 1);
  const report = JSON.parse(result.stdout);
  assert.equal(report.ok, false);
  assert.deepEqual(report.summary.cases.map(item => [item.name, item.status]), [['failing case', 'failed']]);
  assert.equal(report.outcomes.some(outcome => outcome.case === 'later case must not run'), false);
  const invoked = calls(log).filter(args => args.includes('groups'));
  assert.equal(invoked.filter(args => args.includes('create')).length, 1);
  assert.equal(invoked.filter(args => args.includes('delete')).length, 1);
  assert.equal(report.outcomes.filter(outcome => outcome.kind === 'cleanup' && outcome.status === 'passed').length, 2);
});


test('actor steps use the mapped profile and isolated XDG config while default steps stay on the admin profile', t => {
  const { dir, scenario, log } = fixture(t, [
    'run: { prefix: runner-actors }',
    'steps:',
    '  - name: default step',
    '    argv: [actor-probe]',
    '    expect: { exit: 0, json: { data.profile: selected } }',
    '  - name: actor step',
    '    profile: requester',
    '    argv: [actor-probe]',
    '    expect: { exit: 0, json: { data.profile: basic-requester } }',
    'cleanup: []',
  ].join('\n'));
  const configDir = join(dir, 'requester-xdg');
  mkdirSync(configDir, { mode: 0o700 }); chmodSync(configDir, 0o700);
  const actorsFile = join(dir, 'actors.json');
  writeFileSync(actorsFile, JSON.stringify({ requester: { profile: 'basic-requester', config_dir: configDir } }), { mode: 0o600 });
  chmodSync(actorsFile, 0o600);
  const result = run(live(scenario, fakeCli, ['--actors-file', actorsFile]), {
    JSN_YAML_DEMO_CLI: fakeCli, JSN_YAML_DEMO_TEST_LOG: log,
    JSN_YAML_DEMO_FAKE_USER: 'admin', XDG_CONFIG_HOME: '/tmp/default-xdg', XDG_CACHE_HOME: '/tmp/default-cache',
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const report = JSON.parse(result.stdout);
  assert.equal(report.ok, true);
  assert.deepEqual(report.actors, ['requester']);
  const entries = readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  const actorCall = entries.find(entry => entry.args.includes('actor-probe') && entry.args[entry.args.indexOf('--profile') + 1] === 'basic-requester');
  assert.ok(actorCall);
  assert.equal(actorCall.xdg_config_home, configDir);
  assert.equal(actorCall.xdg_cache_home, join(configDir, 'cache'));
  const defaultCall = entries.find(entry => entry.args.includes('actor-probe') && entry.args[entry.args.indexOf('--profile') + 1] === 'selected');
  assert.ok(defaultCall);
  assert.equal(defaultCall.xdg_config_home, '/tmp/default-xdg');
  const step = report.outcomes.find(outcome => outcome.name === 'actor step');
  assert.equal(step.actor, 'requester');
  assert.equal(step.argv[1], 'basic-requester');
});

test('a profile step refuses without an actors file before any CLI call', t => {
  const { scenario, log } = fixture(t, [
    'run: { prefix: runner-actor-missing-file }',
    'steps:',
    '  - name: actor step',
    '    profile: requester',
    '    argv: [actor-probe]',
    '    expect: { exit: 0 }',
    'cleanup: []',
  ].join('\n'));
  const result = run(live(scenario, fakeCli), { JSN_YAML_DEMO_CLI: fakeCli, JSN_YAML_DEMO_TEST_LOG: log });
  assert.equal(result.status, 1);
  const report = JSON.parse(result.stdout);
  assert.equal(report.ok, false);
  assert.match(report.error, /--actors-file is required/);
  assert.equal(existsSync(log), false);
});

test('actors file and config dir must stay private', { skip: process.platform === 'win32' }, t => {
  const { dir, scenario, log } = fixture(t, [
    'run: { prefix: runner-actor-perms }',
    'steps:',
    '  - name: actor step',
    '    profile: requester',
    '    argv: [actor-probe]',
    '    expect: { exit: 0 }',
    'cleanup: []',
  ].join('\n'));
  const configDir = join(dir, 'requester-xdg');
  mkdirSync(configDir, { mode: 0o700 }); chmodSync(configDir, 0o700);
  const actorsFile = join(dir, 'actors.json');
  writeFileSync(actorsFile, JSON.stringify({ requester: { profile: 'basic-requester', config_dir: configDir } }), { mode: 0o644 });
  chmodSync(actorsFile, 0o644);
  const result = run(live(scenario, fakeCli, ['--actors-file', actorsFile]), { JSN_YAML_DEMO_CLI: fakeCli, JSN_YAML_DEMO_TEST_LOG: log });
  assert.equal(result.status, 1);
  const report = JSON.parse(result.stdout);
  assert.match(report.error, /mode 0600/);
  assert.equal(existsSync(log), false);
});

test('expect.ok:false and code accept an expected denial without saving values', t => {
  const { scenario, log } = fixture(t, [
    'run: { prefix: runner-expected-denial }',
    'steps:',
    '  - name: expected denial',
    '    argv: [deny]',
    '    save: { never_saved: data.sys_id }',
    '    expect: { exit: 1, ok: false, code: forbidden }',
    'cleanup: []',
  ].join('\n'));
  const result = run(live(scenario, fakeCli), { JSN_YAML_DEMO_CLI: fakeCli, JSN_YAML_DEMO_TEST_LOG: log });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const report = JSON.parse(result.stdout);
  assert.equal(report.ok, true);
  const step = report.outcomes.find(outcome => outcome.name === 'expected denial');
  assert.equal(step.status, 'passed');
  assert.equal(step.observed.code, 'forbidden');
  assert.equal(Object.hasOwn(report.variables, 'never_saved'), false);
});

test('expect.ok:false still requires a JSON envelope and rejects unexpected success or wrong code', t => {
  const success = fixture(t, [
    'run: { prefix: runner-unexpected-success }',
    'steps:',
    '  - name: unexpected success',
    '    argv: [actor-probe]',
    '    expect: { exit: 0, ok: false }',
    'cleanup: []',
  ].join('\n'));
  const successResult = run(live(success.scenario, fakeCli), { JSN_YAML_DEMO_CLI: fakeCli, JSN_YAML_DEMO_TEST_LOG: success.log });
  assert.equal(successResult.status, 1);
  const successReport = JSON.parse(successResult.stdout);
  const successStep = successReport.outcomes.find(outcome => outcome.name === 'unexpected success');
  assert.equal(successStep.status, 'failed');
  assert.match(successStep.error, /ok true != false/);

  const noJson = fixture(t, [
    'run: { prefix: runner-no-json }',
    'steps:',
    '  - name: missing envelope',
    '    argv: [not-json]',
    '    expect: { exit: 1, ok: false }',
    'cleanup: []',
  ].join('\n'));
  const noJsonResult = run(live(noJson.scenario, fakeCli), { JSN_YAML_DEMO_CLI: fakeCli, JSN_YAML_DEMO_TEST_LOG: noJson.log });
  assert.equal(noJsonResult.status, 1);
  const noJsonReport = JSON.parse(noJsonResult.stdout);
  assert.match(noJsonReport.outcomes.find(outcome => outcome.name === 'missing envelope').error, /JSON envelope/);

  const wrongCode = fixture(t, [
    'run: { prefix: runner-wrong-code }',
    'steps:',
    '  - name: wrong code',
    '    argv: [deny]',
    '    expect: { exit: 1, ok: false, code: not_found }',
    'cleanup: []',
  ].join('\n'));
  const wrongCodeResult = run(live(wrongCode.scenario, fakeCli), { JSN_YAML_DEMO_CLI: fakeCli, JSN_YAML_DEMO_TEST_LOG: wrongCode.log });
  assert.equal(wrongCodeResult.status, 1);
  const wrongCodeReport = JSON.parse(wrongCodeResult.stdout);
  assert.deepEqual(wrongCodeReport.outcomes.find(outcome => outcome.name === 'wrong code').mismatch,
    { path: 'code', expected: 'not_found', actual: 'forbidden' });
});

test('a skipped unresolved cleanup step fails the run instead of counting as passing', t => {
  const { scenario, log } = fixture(t, [
    'run: { prefix: runner-cleanup-unresolved }',
    'steps:',
    '  - name: expected denial never saves cleanup id',
    '    argv: [deny]',
    '    save: { cleanup_id: data.sys_id }',
    '    expect: { exit: 1, ok: false, code: forbidden }',
    'cleanup:',
    '  - name: cleanup unresolved id',
    '    argv: [groups, delete, "${cleanup_id}", --force]',
    '    expect: { exit: 0 }',
  ].join('\n'));
  const result = run(live(scenario, fakeCli), { JSN_YAML_DEMO_CLI: fakeCli, JSN_YAML_DEMO_TEST_LOG: log });
  assert.equal(result.status, 1, result.stderr || result.stdout);
  const report = JSON.parse(result.stdout);
  assert.equal(report.ok, false);
  assert.match(report.error, /cleanup skipped unresolved/);
  const cleanup = report.outcomes.find(outcome => outcome.kind === 'cleanup');
  assert.equal(cleanup.status, 'skipped_unresolved');
  assert.match(cleanup.error, /Unresolved variable \$\{cleanup_id\}/);
  assert.equal(calls(log).some(args => args.includes('groups')), false);
});
