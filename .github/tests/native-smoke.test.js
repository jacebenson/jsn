// Workflow-only helper tests for the #1126 native packed-artifact smoke pilot.
// These run in the existing `.github/tests` lane and never contact a live
// ServiceNow instance. Every HTTP interaction is a loopback fixture created by
// the smoke helper itself.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
const { load } = createRequire(new URL('../../cli/package.json', import.meta.url))('js-yaml');
import {
  FIXTURE,
  SMOKE_SCHEMA_VERSION,
  installEnvironment,
  installedShimPath,
  isolatedEnvironment,
  parseSmokeArgs,
  resolveNpm,
  shimInvocation,
  validateTarballEntries,
  verifyDownloadedTree,
  verifyXmlOutput,
} from '../scripts/native-smoke.mjs';

const ROOT = new URL('../../', import.meta.url);
const SCRIPT = fileURLToPath(new URL('../scripts/native-smoke.mjs', import.meta.url));
const E2E = process.env.JSN_NATIVE_SMOKE_E2E === '1';
const E2E_SKIP = E2E ? false : 'set JSN_NATIVE_SMOKE_E2E=1 to run real npm pack/install smoke';

function tempDir(t, label) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `jsn-native-smoke-${label}-`));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function workflow(name) {
  return load(fs.readFileSync(new URL(`../workflows/${name}`, import.meta.url), 'utf8'));
}

function runSmoke(args, options = {}) {
  return spawnSync(process.execPath, [SCRIPT, ...args], {
    cwd: options.cwd || ROOT,
    env: options.env || process.env,
    encoding: 'utf8',
    timeout: options.timeout || 180000,
  });
}

function escapedXml(value) {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('\r', '&#13;');
}

function escapedAttr(value) {
  return escapedXml(value).replaceAll('"', '&quot;');
}

function validPayloadXml({ script = FIXTURE.script, includeScript = true, extraRecord = '', duplicateScript = false } = {}) {
  return `<record_update table="sys_script_include">`
    + `<sys_script_include action="INSERT_OR_UPDATE">`
    + `<sys_id>${FIXTURE.includeId}</sys_id>`
    + `<name>SmokeHelper</name>`
    + `<description>${escapedXml(FIXTURE.description)}</description>`
    + (includeScript ? `<script>${escapedXml(script)}</script>` : '')
    + (duplicateScript ? `<script>${escapedXml(script)}</script>` : '')
    + `</sys_script_include>`
    + extraRecord
    + `</record_update>`;
}

function validUpdateSetXml({ script = FIXTURE.script, includeScript = true, extraRecord = '', duplicateScript = false, extraUpdate = false, duplicateEnvelopeField = false } = {}) {
  const setSysId = 'e'.repeat(32);
  const memberSysId = 'd'.repeat(32);
  const payload = validPayloadXml({ script, includeScript, extraRecord, duplicateScript });
  const updateMember = `  <sys_update_xml action="INSERT_OR_UPDATE">\n`
    + `    <sys_id>${memberSysId}</sys_id>\n`
    + `    <name>sys_script_include_${FIXTURE.includeId}</name>\n`
    + `    <category>customer</category>\n`
    + `    <action>INSERT_OR_UPDATE</action>\n`
    + `    <application>${FIXTURE.appId}</application>\n`
    + `    <remote_update_set>${setSysId}</remote_update_set>\n`
    + `    <target_name>sys_script_include_${FIXTURE.includeId}</target_name>\n`
    + `    <payload>${escapedXml(payload)}</payload>\n`
    + `  </sys_update_xml>\n`;
  return `<?xml version="1.0" encoding="UTF-8"?>\n`
    + `<unload unload_date="2026-01-01 00:00:00">\n`
    + `  <sys_remote_update_set action="INSERT_OR_UPDATE">\n`
    + `    <name>${escapedXml(FIXTURE.appName)}</name>\n`
    + `    <application>${FIXTURE.appId}</application>\n`
    + `    <application_name>${escapedXml(FIXTURE.appName)}</application_name>\n`
    + `    <application_scope>${FIXTURE.scope}</application_scope>\n`
    + `    <state>loaded</state>\n`
    + (duplicateEnvelopeField ? `    <state>loaded</state>\n` : '')
    + `    <remote_sys_id>${'f'.repeat(32)}</remote_sys_id>\n`
    + `    <release_date>2026-01-01 00:00:00</release_date>\n`
    + `    <sys_id>${setSysId}</sys_id>\n`
    + `  </sys_remote_update_set>\n`
    + updateMember
    + (extraUpdate ? updateMember.replace(memberSysId, '9'.repeat(32)) : '')
    + `</unload>\n`;
}

test('native smoke workflow is additive, label opt-in, same-repo-head only, and reuses the existing OS matrix/runners', () => {
  const smoke = workflow('native-smoke-experiment.yml');
  const cli = workflow('cli.yml');
  const ci = workflow('ci.yml');
  const triggers = document => document.on ?? document[true] ?? {};

  assert.equal(smoke.permissions.contents, 'read');
  assert.equal(Object.hasOwn(triggers(smoke), 'pull_request'), true, 'PR label opt-in is the trigger');
  assert.equal(Object.hasOwn(triggers(smoke), 'workflow_dispatch'), false,
    'workflow_dispatch cannot run this experiment before the definition is merged to main');
  assert.equal(Object.hasOwn(triggers(smoke), 'pull_request_target'), false,
    'pull_request_target must not expose repository secrets/refs to fork heads');
  assert.ok(triggers(smoke).pull_request.types.includes('labeled'), 'adding the label starts the opt-in run');
  const job = smoke.jobs['native-smoke'];
  assert.ok(job, 'the experiment has its own job');
  const condition = String(job.if);
  assert.match(condition, /github\.repository == 'jacebenson\/jsn'/);
  assert.match(condition, /github\.event_name == 'pull_request'/);
  assert.match(condition, /github\.event\.pull_request\.head\.repo\.full_name == github\.repository/,
    'self-hosted execution only permits PR heads from the same repository');
  assert.match(condition, /github\.event\.pull_request\.head\.repo\.fork == false/,
    'fork PR heads must never run even when labeled');
  assert.match(condition, /contains\(github\.event\.pull_request\.labels\.\*\.name, 'native-smoke-experiment'\)/);
  assert.equal(smoke.jobs.required, undefined);
  assert.equal(job['timeout-minutes'] <= 30, true, 'the pilot is bounded');

  const current = cli.jobs.cli.strategy.matrix.include.map(({ os: runnerOs, label }) => ({ os: runnerOs, label }));
  const pilot = job.strategy.matrix.include.map(({ os: runnerOs, label }) => ({ os: runnerOs, label }));
  assert.deepEqual(pilot, current, 'the pilot matrix uses the current OS labels');
  assert.equal(job['runs-on'], cli.jobs.cli['runs-on'], 'the pilot reuses the current runner selection');
  assert.equal(job.strategy['fail-fast'], false);

  const raw = fs.readFileSync(new URL('../workflows/native-smoke-experiment.yml', import.meta.url), 'utf8');
  assert.doesNotMatch(raw, /secrets:\s*(inherit|\$)/, 'the experiment uses no secrets');
  assert.doesNotMatch(raw, /permissions:\s*write|contents:\s*write/, 'the experiment is read-only');
  assert.doesNotMatch(raw, /Add-MpPreference|MpPreference|Defender exclusion/i,
    'the pilot must not modify shared persistent Windows Defender runner settings');
  const runs = job.steps.map(step => step.run || '').join('\n');
  assert.match(runs, /native-smoke\.mjs/);
  assert.match(runs, /npm --prefix cli ci --ignore-scripts/);
  const upload = job.steps.find(step => String(step.uses || '').startsWith('actions/upload-artifact@'));
  assert.ok(upload, 'the timing report is uploaded as an artifact');
  assert.equal(upload.if, 'always()');
  assert.match(String(upload.with.path), /report\.json/);
  const checkout = job.steps.find(step => String(step.uses || '').startsWith('actions/checkout@'));
  assert.equal(checkout.with['persist-credentials'], false);

  // Existing full OS required gates stay in place and are not replaced by the pilot.
  assert.deepEqual(cli.jobs.cli.strategy.matrix.include.map(({ label }) => label), ['ubuntu', 'macos', 'windows']);
  assert.match(fs.readFileSync(new URL('../workflows/cli.yml', import.meta.url), 'utf8'), /Add-MpPreference/,
    'the existing full CLI workflow is unchanged by this experiment');
  assert.ok(ci.jobs.workflows.steps.some(step => step.run === 'npm run test:workflows'));
  assert.ok(ci.jobs.test.needs.includes('cli'));
  assert.ok(ci.jobs.test.needs.includes('workflows'));
  assert.equal(Object.hasOwn(ci.jobs, 'native-smoke'), false, 'the pilot is not wired into required CI gates');
  assert.equal(String(fs.readFileSync(new URL('../workflows/ci.yml', import.meta.url), 'utf8')).includes('native-smoke'), false);
});

test('maintainer testing docs record the measured baseline, live workflow map and explicit gaps', () => {
  const doc = fs.readFileSync(new URL('../../site/docs/maintainers/testing.md', import.meta.url), 'utf8');
  for (const needle of [
    '1e50125f70248e05ef92047247341b651d038aaa',
    '49722009743',
    '49716113205',
    '49493672048',
    '49359575120',
    '49720776394',
    '49720150447',
    '49719369338',
    '65c4f3c8a66ea37b3bd3ecca87957bec30eb3fba',
    '63 jobs',
    '55 success',
    '8 skipped',
    '210s',
    '87s',
    '254s',
    '82.0 min',
    'acceptance.yml',
    'acceptance-target.yml',
    'requester-catalog',
    'requester-approvals',
  ]) {
    assert.ok(doc.includes(needle), `testing docs missing baseline/map evidence: ${needle}`);
  }
  assert.match(doc, /does not complete issue #1126/i);
  assert.match(doc, /does not (establish|approve|claim).*live approval/i);
  assert.match(doc, /same-repository PR head|same-repository PR heads/i);
});

test('npm resolution uses Node with npm-cli.js and never a shell fallback', (t) => {
  const root = tempDir(t, 'npm resolve');
  const nodeDir = path.join(root, 'node dir 测试');
  const npmCli = path.join(nodeDir, 'node_modules', 'npm', 'bin', 'npm-cli.js');
  fs.mkdirSync(path.dirname(npmCli), { recursive: true });
  fs.writeFileSync(npmCli, '');
  const execPath = path.join(nodeDir, 'node.exe');
  const resolved = resolveNpm({ execPath, env: { PATH: '' } });
  assert.deepEqual(resolved, { command: execPath, prefixArgs: [npmCli] });
  assert.equal(Object.hasOwn(resolved, 'shell'), false);

  const emptyNodeDir = path.join(root, 'empty node 测试');
  fs.mkdirSync(emptyNodeDir, { recursive: true });
  assert.throws(() => resolveNpm({ execPath: path.join(emptyNodeDir, 'node.exe'), env: { PATH: '' } }),
    error => error.code === 'npm_cli_unavailable' && /npm-cli\.js/.test(error.message));
});

test('installed shim invocation and loopback environment isolate proxy/TLS and host dirs', (t) => {
  const root = tempDir(t, 'shim env');
  const installDir = path.join(root, 'install dir 测试');
  const posixShim = installedShimPath(installDir, 'linux');
  assert.equal(posixShim, path.join(installDir, 'node_modules', '.bin', 'jsn'));
  assert.deepEqual(shimInvocation(posixShim, ['version', '--json'], { platform: 'linux' }), {
    command: posixShim,
    args: ['version', '--json'],
    windowsVerbatimArguments: false,
  });

  const windowsShim = installedShimPath(installDir, 'win32');
  assert.equal(windowsShim, path.join(installDir, 'node_modules', '.bin', 'jsn.cmd'));
  const comSpec = 'C:\\Windows\\System32\\cmd.exe';
  const win = shimInvocation(windowsShim, ['version', '--json'], { platform: 'win32', comSpec });
  assert.equal(win.command, comSpec);
  assert.deepEqual(win.args.slice(0, 3), ['/d', '/s', '/c']);
  assert.equal(win.windowsVerbatimArguments, true);
  assert.equal(win.args[3], `""${windowsShim}" version --json"`);

  const taskRoot = path.join(root, 'task with spaces 测试');
  const baseEnv = {
    PATH: '/usr/bin',
    HTTP_PROXY: 'http://proxy.invalid',
    HTTPS_PROXY: 'https://proxy.invalid',
    ALL_PROXY: 'socks://proxy.invalid',
    NO_PROXY: 'host.invalid',
    NODE_EXTRA_CA_CERTS: '/host/ca.pem',
    NODE_TLS_REJECT_UNAUTHORIZED: '0',
    SSL_CERT_FILE: '/host/ssl.pem',
    SN_PASSWORD: 'secret',
    JSN_HERMES_BASE_DIR: '/home/other/.hermes',
    npm_config_registry: 'https://registry.invalid',
    npm_config_cache: '/home/other/.npm',
  };
  const cli = isolatedEnvironment(taskRoot, baseEnv);
  for (const key of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NODE_EXTRA_CA_CERTS',
    'NODE_TLS_REJECT_UNAUTHORIZED', 'SSL_CERT_FILE', 'SN_PASSWORD']) {
    assert.equal(cli[key], undefined, `${key} must be cleared for the loopback CLI`);
  }
  assert.equal(cli.NO_PROXY, '127.0.0.1,localhost');
  assert.equal(cli.no_proxy, '127.0.0.1,localhost');
  assert.equal(cli.JSN_HERMES_BASE_DIR, path.join(taskRoot, 'hermes-base'));
  assert.equal(cli.JSN_HERMES_BASE_DIR.startsWith(taskRoot), true);
  assert.equal(cli.npm_config_cache, path.join(taskRoot, 'home', '.npm'));

  const npm = installEnvironment(cli, baseEnv);
  assert.equal(npm.HTTP_PROXY, 'http://proxy.invalid');
  assert.equal(npm.HTTPS_PROXY, 'https://proxy.invalid');
  assert.equal(npm.NODE_EXTRA_CA_CERTS, '/host/ca.pem');
  assert.equal(npm.NO_PROXY, 'host.invalid');
  assert.equal(npm.npm_config_registry, 'https://registry.invalid');
  assert.equal(npm.npm_config_cache, path.join(taskRoot, 'home', '.npm'));
});

test('packed artifact validation rejects missing entries, tooling leaks and unsafe paths', () => {
  const valid = [
    'package/package.json',
    'package/bin/jsn.js',
    'package/src/cli.js',
    'package/README.md',
    'package/LICENSE',
  ];
  assert.deepEqual(validateTarballEntries(valid), []);
  for (const [name, entries, pattern] of [
    ['missing bin', valid.filter(entry => entry !== 'package/bin/jsn.js'), /bin\/jsn\.js/],
    ['tooling leak', [...valid, 'package/.github/scripts/native-smoke.mjs'], /\.github/],
    ['test leak', [...valid, 'package/test/cli-e2e.test.js'], /test\//],
    ['path traversal', [...valid, 'package/src/../../escape.js'], /unsafe path|\.\./],
    ['absolute path', [...valid, '/tmp/escape.js'], /package\/|absolute/],
  ]) {
    const errors = validateTarballEntries(entries);
    assert.ok(errors.length > 0, `${name} must be rejected`);
    assert.ok(errors.some(error => pattern.test(error)), `${name}: ${errors.join('; ')}`);
  }
});

test('downloaded tree and XML verification detect path, payload and CRLF regressions', (t) => {
  const root = tempDir(t, 'tree');
  const project = path.join(root, 'app tree 测试');
  fs.mkdirSync(path.join(project, 'records/sys_script_include'), { recursive: true });
  fs.writeFileSync(path.join(project, 'app.js'), `export default ${JSON.stringify({
    version: 1,
    app: { name: FIXTURE.appName, scope: FIXTURE.scope, sys_id: FIXTURE.appId, version: FIXTURE.appVersion },
    backend: 'update-set',
  }, null, 2)};\n`);
  const recordFile = path.join(project, 'records/sys_script_include/SmokeHelper.js');
  const recordText = `${FIXTURE.script}\r\nexport default {\n  \"sys_id\": ${JSON.stringify(FIXTURE.includeId)},\n  \"table\": \"sys_script_include\",\n  \"fields\": {\n    access: \"package_private\",\n    active: \"true\",\n    description: ${JSON.stringify(FIXTURE.description)},\n    name: \"SmokeHelper\",\n  },\n  \"script\": SmokeHelper,\n};\n`;
  fs.writeFileSync(recordFile, recordText);

  assert.deepEqual(verifyDownloadedTree(project), []);

  const originalRecord = fs.readFileSync(recordFile, 'utf8');
  fs.writeFileSync(recordFile, originalRecord.replaceAll('\r\n', '\n'));
  let errors = verifyDownloadedTree(project);
  assert.ok(errors.some(error => /script|records\/sys_script_include\/SmokeHelper\.js/.test(error) && /content|mismatch/.test(error)), errors.join('; '));
  fs.writeFileSync(recordFile, `${originalRecord}\n// appended corruption\n`);
  errors = verifyDownloadedTree(project);
  assert.ok(errors.some(error => /content|mismatch/.test(error)), errors.join('; '));
  fs.writeFileSync(recordFile, originalRecord);

  fs.rmSync(recordFile);
  errors = verifyDownloadedTree(project);
  assert.ok(errors.some(error => /SmokeHelper\.js/.test(error)), errors.join('; '));
  fs.writeFileSync(recordFile, originalRecord);

  fs.writeFileSync(path.join(project, 'extra.txt'), 'unexpected');
  errors = verifyDownloadedTree(project);
  assert.ok(errors.some(error => /unexpected|extra\.txt/.test(error)), errors.join('; '));
  fs.rmSync(path.join(project, 'extra.txt'));

  const validXml = validUpdateSetXml();
  assert.deepEqual(verifyXmlOutput(validXml), []);
  for (const [name, xml, pattern] of [
    ['missing script', validUpdateSetXml({ includeScript: false }), /script/],
    ['LF-normalized CRLF', validUpdateSetXml({ script: FIXTURE.script.replaceAll('\r\n', '\n') }), /script|content/],
    ['wrong scope', validXml.replace(FIXTURE.scope, 'x_1_other'), /scope/],
    ['wrong app id', validXml.replaceAll(FIXTURE.appId, 'f'.repeat(32)), /application|app/],
    ['missing update', validXml.replace(/  <sys_update_xml[\s\S]*?<\/sys_update_xml>\n/, ''), /update/],
    ['extra update member', validUpdateSetXml({ extraUpdate: true }), /one sys_update_xml|update member/],
    ['extra payload record', validUpdateSetXml({
      extraRecord: `<sys_script_include action="INSERT_OR_UPDATE"><sys_id>${'9'.repeat(32)}</sys_id><name>Extra</name></sys_script_include>`,
    }), /extra record/],
    ['duplicate payload field', validUpdateSetXml({ duplicateScript: true }), /duplicate/],
    ['duplicate envelope field', validUpdateSetXml({ duplicateEnvelopeField: true }), /duplicate/],
    ['malformed xml', validXml.slice(0, validXml.length - 20), /invalid|parse|xml/i],
  ]) {
    const xmlErrors = verifyXmlOutput(xml);
    assert.ok(xmlErrors.length > 0, `${name} must be rejected`);
    assert.ok(xmlErrors.some(error => pattern.test(error)), `${name}: ${xmlErrors.join('; ')}`);
  }
});

test('the smoke executable fails nonzero on a tampered packed artifact path or version', { skip: E2E_SKIP, timeout: 120000 }, (t) => {
  const makePackage = (t, { versionOutput, includeBin = true }) => {
    const root = tempDir(t, 'tampered-cli');
    fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({
      name: '@jacebenson/jsn',
      version: '0.0.0-fixture',
      type: 'module',
      bin: { jsn: 'bin/jsn.js' },
      files: ['bin/jsn.js', 'src/cli.js', 'README.md', 'LICENSE'],
    }, null, 2));
    fs.writeFileSync(path.join(root, 'README.md'), '# fixture\n');
    fs.writeFileSync(path.join(root, 'LICENSE'), 'MIT\n');
    fs.mkdirSync(path.join(root, 'src'), { recursive: true });
    fs.writeFileSync(path.join(root, 'src/cli.js'), 'export {};\n');
    if (includeBin) {
      fs.mkdirSync(path.join(root, 'bin'), { recursive: true });
      fs.writeFileSync(path.join(root, 'bin/jsn.js'), `#!/usr/bin/env node\n`
        + `process.stdout.write(${JSON.stringify(JSON.stringify({ ok: true, data: { version: versionOutput } }))});\n`);
    }
    return root;
  };

  for (const [name, spec, expectedStep] of [
    ['missing bin entry', { versionOutput: '0.0.0-fixture', includeBin: false }, 'pack'],
    ['installed version mismatch', { versionOutput: '9.9.9-tampered' }, 'invoke_installed_cli'],
  ]) {
    const cliDir = makePackage(t, spec);
    const reportDir = path.join(tempDir(t, 'report'), 'report');
    const result = runSmoke(['--cli-dir', cliDir, '--report-dir', reportDir], { timeout: 120000 });
    assert.notEqual(result.status, 0, `${name}: smoke must exit nonzero\n${result.stdout}\n${result.stderr}`);
    const report = JSON.parse(fs.readFileSync(path.join(reportDir, 'report.json'), 'utf8'));
    assert.equal(report.status, 'failed', name);
    assert.equal(report.failure.step, expectedStep, `${name}: ${JSON.stringify(report.failure)}`);
    assert.doesNotMatch(JSON.stringify(report), /smoke-one-secret|smoke-two-secret/);
  }
});

test('the packed artifact smoke passes end to end with isolated fixture ownership and explicit blocked gaps', { skip: E2E_SKIP, timeout: 240000 }, (t) => {
  const reportDir = path.join(tempDir(t, 'e2e-report'), 'report');
  const result = runSmoke(['--report-dir', reportDir], { timeout: 220000 });
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  const reportPath = path.join(reportDir, 'report.json');
  const reportText = fs.readFileSync(reportPath, 'utf8');
  assert.ok(reportText.length < 64 * 1024, 'the report is bounded');
  const report = JSON.parse(reportText);
  const pkg = JSON.parse(fs.readFileSync(new URL('../../cli/package.json', import.meta.url), 'utf8'));

  assert.equal(report.schemaVersion, SMOKE_SCHEMA_VERSION);
  assert.equal(report.experiment, '1126-native-packed-smoke');
  assert.equal(report.status, 'passed');
  assert.equal(report.artifact.name, '@jacebenson/jsn');
  assert.equal(report.artifact.version, pkg.version);
  assert.match(report.artifact.sha256, /^[a-f0-9]{64}$/);
  assert.ok(report.artifact.bytes > 0);
  assert.equal(report.artifact.experiment_files_excluded, true);
  assert.equal(report.artifact.required_entries_present, true);

  for (const name of ['pack', 'install', 'invoke_installed_cli', 'fixture_accounts', 'fixture_secret_ownership',
    'loopback_rest_read', 'app_download_tree', 'xml_generation', 'loopback_guard']) {
    const step = report.steps.find(entry => entry.name === name);
    assert.ok(step, `missing step ${name}`);
    assert.equal(step.status, 'passed', `${name}: ${JSON.stringify(step)}`);
    assert.equal(typeof step.durationMs, 'number');
    assert.ok(step.durationMs >= 0);
  }
  assert.equal(report.outcomes.fixture_accounts.login_profiles, 2);
  assert.equal(report.outcomes.fixture_accounts.switch_verified, true);
  assert.equal(report.outcomes.fixture_accounts.remove_verified, true);
  assert.equal(report.outcomes.invoke_installed_cli.shim_invoked, true);
  assert.equal(report.outcomes.invoke_installed_cli.cwd_with_spaces_and_unicode, true);
  assert.equal(report.outcomes.fixture_secret_ownership.isolated, true);
  assert.equal(report.outcomes.fixture_secret_ownership.removed, true);
  assert.equal(report.outcomes.loopback_rest_read.authenticated_as, 'smoke-two');
  assert.equal(report.outcomes.loopback_rest_read.value_preserved, true);
  assert.equal(report.outcomes.app_download_tree.files_verified, 2);
  assert.equal(report.outcomes.xml_generation.content_verified, true);
  assert.equal(report.outcomes.loopback_guard.all_get, true);
  assert.equal(report.outcomes.loopback_guard.all_authenticated, true);

  assert.equal(report.outcomes.native_keyring.status, 'blocked');
  assert.match(report.outcomes.native_keyring.reason, /isolated config|keyring|unsupported/i);
  assert.equal(report.outcomes.browser_lifecycle.status, 'unverified');
  assert.match(report.outcomes.browser_lifecycle.reason, /Basic|browser/i);
  assert.equal(report.summary.complete, false, 'blocked/unverified native lanes keep the report incomplete');
  assert.equal(report.summary.failed, 0);
  assert.ok(report.summary.blocked >= 1);
  assert.ok(report.summary.unverified >= 1);
  assert.ok(report.timings.totalMs >= 0);
  for (const value of ['smoke-one-secret', 'smoke-two-secret', 'fixture-password', '127.0.0.1']) {
    assert.equal(reportText.includes(value), false, `report leaked ${value}`);
  }

  const argsRoot = tempDir(t, 'args');
  const reportOut = path.join(argsRoot, 'out');
  const cliOut = path.join(argsRoot, 'cli');
  assert.deepEqual(parseSmokeArgs(['--report-dir', reportOut, '--cli-dir', cliOut]), {
    reportDir: path.resolve(reportOut),
    cliDir: path.resolve(cliOut),
  });
});
