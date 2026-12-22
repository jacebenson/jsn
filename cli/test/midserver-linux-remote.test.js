import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createYamlWorkflowMock, failure } from './helpers/yaml-workflow-mock.js';
import { midInstallDirectory } from '../src/midserver-install.js';
import { prepareLinuxRemoteMidServer, installLinuxRemoteMidServer, inspectLinuxRemoteMidServer,
  startLinuxRemoteMidServer, stopLinuxRemoteMidServer, logsLinuxRemoteMidServer, removeLinuxRemoteMidServer } from '../src/midserver-linux-remote.js';
import { buildMidZipUrl } from '../src/midserver-direct.js';
import { buildMidRecipeUrl } from '../src/midserver-install.js';

function fixture(t) {
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'jsn-linux-remote-'));
  fs.chmodSync(root, 0o700); t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const directory = path.join(root, 'local');
  return { root, directory };
}
function fake(t) {
  const f = fixture(t); const calls = [];
  const run = (command, args, options) => {
    const p = JSON.parse(options.input); calls.push({ command, args, options, p });
    let response = { status: 'stopped', pids: [] };
    if (p.action === 'prepare') response = { remoteDirectory: `/home/test/.jsn-mid/${p.owner}`, platform: 'linux-x64', requiresElevation: false, elevated: false, freeBytes: 4 * 1024 ** 3 };
    if (p.action === 'install') response = { installed: true, archiveSha256: 'a'.repeat(64) };
    if (p.action === 'start') response = { status: 'running', pids: [42] };
    if (p.action === 'remove') response = { removed: true };
    if (p.action === 'logs') response = { logs: 'bounded log' };
    return `SSH banner\nJSN_RESULT:${JSON.stringify(response)}\n`;
  };
  prepareLinuxRemoteMidServer({ target: 'fixture-host', instanceURL: 'https://fixture.service-now.com', name: 'native1', directory: f.directory, run });
  return { ...f, run, calls };
}

test('native Linux API reports privileges, asks for the published archive name and sends credentials only through SSH stdin', { skip: process.platform === 'win32' }, t => {
  const f = fake(t);
  const m = installLinuxRemoteMidServer({ directory: f.directory, releaseName: 'glide-australia-01-01-2026', username: 'private-user', password: 'secret-value', run: f.run });
  assert.equal(m.state, 'installed');
  assert.equal(m.requiresElevation, false);
  assert.equal(m.archiveSha256, 'a'.repeat(64));
  const call = f.calls.at(-1);
  assert.equal(call.command, 'ssh');
  assert.ok(call.p.archiveURL.endsWith('.linux.x86-64.zip'));
  // mid.version starts with glide-, the published file names do not.
  const base = 'https://install.service-now.com/glide/distribution/builds/package/app-signed', build = 'brazil-08-25-2026__patch2-10-22-2026_11-03-2026_2245';
  for (const version of [`glide-${build}`, build]) {
    assert.equal(buildMidZipUrl(version, 'linux'), `${base}/mid/2026/11/03/mid.${build}.linux.x86-64.zip`);
    assert.equal(buildMidZipUrl(version, 'win32'), `${base}/mid/2026/11/03/mid.${build}.windows.x86-64.zip`);
    assert.equal(buildMidRecipeUrl(version), `${base}/mid-linux-container-recipe/2026/11/03/mid-linux-container-recipe.${build}.linux.x86-64.zip`);
  }
  assert.ok(call.options.input.includes('secret-value'));
  assert.ok(!call.args.join(' ').includes('secret-value'));
  assert.ok(!fs.readFileSync(path.join(f.directory, '.jsn-mid-linux-remote.json'), 'utf8').includes('secret-value'));
  assert.equal(fs.statSync(f.directory).mode & 0o777, 0o700);
  assert.equal(startLinuxRemoteMidServer({ directory: f.directory, run: f.run }).status, 'running');
  assert.equal(stopLinuxRemoteMidServer({ directory: f.directory, run: f.run }).status, 'stopped');
  assert.equal(inspectLinuxRemoteMidServer({ directory: f.directory, run: f.run }).status, 'stopped');
  assert.equal(logsLinuxRemoteMidServer({ directory: f.directory, run: f.run }), 'bounded log');
  assert.equal(removeLinuxRemoteMidServer({ directory: f.directory, run: f.run }).state, 'removed');
});

test('native Linux fails closed on public metadata, ambiguous responses and credential-bearing SSH errors, and names the failed phase', { skip: process.platform === 'win32' }, t => {
  const f = fake(t);
  fs.chmodSync(path.join(f.directory, '.jsn-mid-linux-remote.json'), 0o644);
  assert.throws(() => inspectLinuxRemoteMidServer({ directory: f.directory, run: f.run }), /private/);
  fs.chmodSync(path.join(f.directory, '.jsn-mid-linux-remote.json'), 0o600);
  assert.throws(() => inspectLinuxRemoteMidServer({ directory: f.directory, run: () => 'invalid' }), /verified result/);
  assert.throws(() => installLinuxRemoteMidServer({ directory: f.directory, releaseName: 'glide-australia-01-01-2026', username: 'user', password: 'private-secret', run: () => { throw new Error('private-secret'); } }), error => !error.message.includes('private-secret'));
  assert.equal(JSON.parse(fs.readFileSync(path.join(f.directory, '.jsn-mid-linux-remote.json'))).state, 'uncertain');
  assert.throws(() => logsLinuxRemoteMidServer({ directory: f.directory, tail: 10001 }), /1–10000/);

  // A failed step names its phase and HTTP status, and never repeats what the host printed.
  const install = stderr => {
    const f = fake(t);
    let failure;
    try { installLinuxRemoteMidServer({ directory: f.directory, releaseName: 'glide-australia-01-01-2026', username: 'user', password: 'private-secret', run: () => { throw Object.assign(new Error('private-secret'), { stderr }); } }); }
    catch (error) { failure = error; }
    return [failure.message, failure.phase, JSON.parse(fs.readFileSync(path.join(f.directory, '.jsn-mid-linux-remote.json'))).failedPhase];
  };
  const required = '; Python 3 and a non-root Linux x64 account are required', inspect = '. Inspect owned installation before retrying.';
  assert.deepEqual(install('banner private-secret\nJSN_PHASE_FAILED:download:404\n'), [`Remote Linux MID operation failed during download (HTTP 404)${inspect}`, 'download', 'download']);
  assert.deepEqual(install('JSN_PHASE_FAILED:extract\r\n'), [`Remote Linux MID operation failed during extract${inspect}`, 'extract', 'extract']);
  assert.deepEqual(install('JSN_PHASE_FAILED:account\n'), [`Remote Linux MID operation failed during account${required}${inspect}`, 'account', 'account']);
  for (const stderr of ['', 'JSN_PHASE_FAILED:private-secret\n', 'x JSN_PHASE_FAILED:download\n']) assert.deepEqual(install(stderr), [`Remote Linux MID operation failed${required}${inspect}`, undefined, undefined]);
  // A later success, or a failure with no phase, does not keep the old one.
  const again = fake(t), start = stderr => startLinuxRemoteMidServer({ directory: again.directory, run: () => { throw Object.assign(new Error(), { stderr }); } });
  assert.throws(() => start('JSN_PHASE_FAILED:start-process\n'), { phase: 'start-process' });
  assert.throws(() => start(''), /operation failed;/);
  assert.equal('failedPhase' in JSON.parse(fs.readFileSync(path.join(again.directory, '.jsn-mid-linux-remote.json'))), false);
  assert.throws(() => start('JSN_PHASE_FAILED:start-process\n'), { phase: 'start-process' });
  assert.equal('failedPhase' in stopLinuxRemoteMidServer({ directory: again.directory, run: again.run }), false);

  if (process.getuid?.() === 0) return; // the program refuses root
  const real = fixture(t), home = path.join(real.root, 'home'); fs.mkdirSync(home, { mode: 0o700 });
  // Runs the real program here; only the platform names and the network are replaced.
  const run = (_command, args, options) => {
    const source = Buffer.from(args.at(-1).match(/b64decode\("([A-Za-z0-9+/=]+)"\)/)[1], 'base64').toString();
    const prelude = `import platform,types,urllib.request,urllib.error
platform.system=lambda:'Linux'
platform.machine=lambda:'x86_64'
def refuse(*a,**k): raise urllib.error.HTTPError(a[0],404,'secret-value',{},None)
urllib.request.build_opener=lambda *a:types.SimpleNamespace(open=refuse)
`;
    return execFileSync('python3', ['-c', prelude + source], { input: options.input, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, HOME: home } });
  };
  prepareLinuxRemoteMidServer({ target: 'fixture-host', instanceURL: 'https://fixture.service-now.com', name: 'native1', directory: real.directory, run });
  const download = () => installLinuxRemoteMidServer({ directory: real.directory, releaseName: 'glide-australia-01-01-2026', username: 'u', password: 'secret-value', run });
  assert.throws(download, { message: 'Remote Linux MID operation failed during download (HTTP 404). Inspect owned installation before retrying.', phase: 'download' });
  assert.ok(!fs.readFileSync(path.join(real.directory, '.jsn-mid-linux-remote.json'), 'utf8').includes('secret-value'));
});

test('static native runner executes read-only Linux preflight without creating remote paths', { skip: process.platform !== 'linux' || process.getuid?.() === 0 }, t => {
  const f = fixture(t); const home = path.join(f.root, 'home'); fs.mkdirSync(home, { mode: 0o700 });
  const run = (_command, args, options) => {
    const encoded = args.at(-1).match(/b64decode\("([A-Za-z0-9+/=]+)"\)/)[1];
    return execFileSync('python3', ['-c', Buffer.from(encoded, 'base64').toString()], { input: options.input, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, HOME: home } });
  };
  const m = prepareLinuxRemoteMidServer({ target: 'fixture-host', instanceURL: 'https://fixture.service-now.com', name: 'native1', directory: f.directory, run });
  assert.equal(m.elevated, false); assert.equal(m.platform, 'linux-x64');
  assert.ok(!fs.existsSync(path.join(home, '.jsn-mid')));
  const remoteDir = m.remoteDirectory; fs.mkdirSync(remoteDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(remoteDir, '.jsn-owner.json'), JSON.stringify({ owner: 'someone-else' }), { mode: 0o600 });
  assert.throws(() => inspectLinuxRemoteMidServer({ directory: f.directory, run }), /operation failed/);
  assert.ok(fs.existsSync(remoteDir));
});


test('static runner extracts a bounded vendor fixture, protects config, reads logs and removes only owned files', { skip: process.platform !== 'linux' || process.getuid?.() === 0 }, t => {
  const f = fixture(t), home = path.join(f.root, 'home'), archive = path.join(f.root, 'vendor.zip');
  fs.mkdirSync(home, { mode: 0o755 });
  execFileSync('python3', ['-c', `import shutil,sys,zipfile,os
# A long-lived stand-in for the vendor JVM binary. It must be a real ELF whose
# behavior does not depend on argv[0]: distros that ship uutils/Rust coreutils
# (one multicall binary) reject a renamed copy of /bin/sleep outright.
shell = shutil.which('bash') or shutil.which('sh')
if not shell: raise SystemExit('no POSIX shell available for the vendor fixture')
with zipfile.ZipFile(sys.argv[1],'w') as z:
 z.writestr('agent/config.xml','<parameters/>')
 z.writestr('agent/conf/wrapper.conf','wrapper.java.command=jre/bin/java\\n#include ../conf/wrapper-override.conf')
 z.writestr('agent/conf/wrapper-override.conf','')
 z.writestr('agent/bin/mid.sh', 'SERVICE_MANAGEMENT_TOOL=initd\\n. bin/mid.shconf_override\\nmkdir -p work\\ncase "$1" in\\nstart) nohup bin/wrapper-linux-x86-64 -c "sleep 120; :" >/dev/null 2>&1 </dev/null & echo $! > work/$APP_NAME.pid ;;\\nstop) kill "$(cat work/$APP_NAME.pid)" ;;\\nesac\\n')
 z.write(os.path.realpath(shell),'agent/bin/wrapper-linux-x86-64')
 z.writestr('agent/jre/bin/java','fixture java')
 z.writestr('agent/logs/agent0.log','first\\nlast\\n')
 z.writestr('agent/logs/agent0.log.0.lck','not a log')
`, archive]);
  const run = (_command, args, options) => {
    const source = Buffer.from(args.at(-1).match(/b64decode\("([A-Za-z0-9+/=]+)"\)/)[1], 'base64').toString();
    const prelude = `import urllib.request,types\nurllib.request.build_opener=lambda *a:types.SimpleNamespace(open=lambda *a,**k:open(${JSON.stringify(archive)},'rb'))\n`;
    return execFileSync('python3', ['-c', prelude + source], { input: options.input, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, HOME: home } });
  };
  const m = prepareLinuxRemoteMidServer({ target: 'fixture-host', instanceURL: 'https://fixture.service-now.com', name: 'native1', directory: f.directory, run });
  installLinuxRemoteMidServer({ directory: f.directory, releaseName: 'glide-australia-01-01-2026', username: 'u', password: 'p&<', run });
  const config = path.join(m.remoteDirectory, 'agent/config.xml');
  assert.equal(fs.statSync(config).mode & 0o777, 0o600);
  assert.match(fs.readFileSync(config, 'utf8'), /p&amp;&lt;/);
  assert.equal(inspectLinuxRemoteMidServer({ directory: f.directory, run }).status, 'stopped');
  assert.equal(startLinuxRemoteMidServer({ directory: f.directory, run }).status, 'running');
  assert.equal(stopLinuxRemoteMidServer({ directory: f.directory, run }).status, 'stopped');
  assert.equal(startLinuxRemoteMidServer({ directory: f.directory, run }).status, 'running');
  const pidfile = path.join(m.remoteDirectory, 'agent/work', `jsn_mid_${m.owner.replaceAll('-', '')}.pid`);
  const vendorPid = fs.readFileSync(pidfile, 'utf8');
  fs.writeFileSync(pidfile, String(process.pid));
  assert.throws(() => stopLinuxRemoteMidServer({ directory: f.directory, run }), /operation failed/);
  assert.equal(inspectLinuxRemoteMidServer({ directory: f.directory, run }).status, 'running');
  fs.writeFileSync(pidfile, vendorPid);
  assert.equal(logsLinuxRemoteMidServer({ directory: f.directory, tail: 1, run }), 'last');
  assert.equal(removeLinuxRemoteMidServer({ directory: f.directory, run }).removed, true);
  assert.ok(!fs.existsSync(m.remoteDirectory));
  assert.ok(fs.existsSync(archive));
});

test('native extraction rejects traversal and symlink ZIP entries before writing payload files', { skip: process.platform !== 'linux' || process.getuid?.() === 0 }, t => {
  for (const kind of ['traversal', 'symlink']) {
    const f = fixture(t), home = path.join(f.root, 'home'), archive = path.join(f.root, 'unsafe.zip');
    fs.mkdirSync(home, { mode: 0o700 });
    execFileSync('python3', ['-c', `import zipfile,sys,stat
with zipfile.ZipFile(sys.argv[1],'w') as z:
 e=zipfile.ZipInfo('agent/../../escape' if sys.argv[2]=='traversal' else 'agent/link')
 e.create_system=3
 e.external_attr=(stat.S_IFLNK|0o777)<<16 if sys.argv[2]=='symlink' else (stat.S_IFREG|0o600)<<16
 z.writestr(e,'outside')
`, archive, kind]);
    const run = (_command, args, options) => {
      const source = Buffer.from(args.at(-1).match(/b64decode\("([A-Za-z0-9+/=]+)"\)/)[1], 'base64').toString();
      return execFileSync('python3', ['-c', `import urllib.request,types\nurllib.request.build_opener=lambda *a:types.SimpleNamespace(open=lambda *a,**k:open(${JSON.stringify(archive)},'rb'))\n` + source], { input: options.input, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, HOME: home } });
    };
    const m = prepareLinuxRemoteMidServer({ target: 'fixture-host', instanceURL: 'https://fixture.service-now.com', name: 'native1', directory: f.directory, run });
    assert.throws(() => installLinuxRemoteMidServer({ directory: f.directory, releaseName: 'glide-australia-01-01-2026', username: 'u', password: 'secret', run }), /operation failed/);
    assert.ok(!fs.existsSync(path.join(home, 'escape')));
    assert.ok(!fs.existsSync(path.join(m.remoteDirectory, 'agent')));
    assert.equal(removeLinuxRemoteMidServer({ directory: f.directory, run }).removed, true);
  }
});


test('CLI-facing Linux remove stops before deleting and stop failure blocks removal; a removed name can be added again', { skip: process.platform === 'win32' }, async t => {
  const f = fake(t);
  removeLinuxRemoteMidServer({ directory: f.directory, run: f.run });
  assert.deepEqual(f.calls.slice(-2).map(call => call.p.action), ['stop', 'remove']);
  const actions = [];
  assert.throws(() => removeLinuxRemoteMidServer({ directory: f.directory, run: (_command, _args, options) => {
    actions.push(JSON.parse(options.input).action); throw new Error('stop failed');
  } }), /operation failed/);
  assert.deepEqual(actions, ['stop']);
  assert.ok(fs.existsSync(f.directory));

  // The command keeps the receipt beside the directory, so the same name can be added again.
  let denied = true;
  const mock = await createYamlWorkflowMock(t, { tables: { ecc_agent: [{ sys_id: 'a'.repeat(32), name: 'native1' }] }, route: req => denied && req.method === 'DELETE' ? failure(403) : undefined });
  const instanceURL = 'https://fixture.invalid', directory = midInstallDirectory(instanceURL, 'native1'), file = path.join(directory, '.jsn-mid-linux-remote.json');
  const run = (_command, _args, options) => `JSN_RESULT:${JSON.stringify({ remoteDirectory: `/home/test/${JSON.parse(options.input).owner}`, platform: 'linux-x64', requiresElevation: false, freeBytes: 4 * 1024 ** 3 })}\n`;
  const prepare = () => prepareLinuxRemoteMidServer({ target: 'fixture-host', instanceURL, name: 'native1', directory, run });
  const { owner } = prepare();
  // The host answers through an ssh stand-in; the first answer to a removal fails.
  const bin = path.join(mock.directory, 'bin'), ok = path.join(mock.directory, 'ok'); fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'ssh'), `#!/bin/sh\ncase "$(cat)" in *'"action":"stop"'*) echo 'JSN_RESULT:{"status":"stopped"}' ;; *) [ -e '${ok}' ] && echo 'JSN_RESULT:{"removed":true}' ;; esac\n`, { mode: 0o700 });
  const saved = process.env.PATH; process.env.PATH = `${bin}${path.delimiter}${saved}`; t.after(() => { process.env.PATH = saved; });
  const remove = () => mock.run(['midservers', 'remove', 'native1', '--ssh', 'fixture-host', '--yes']);
  assert.notEqual((await remove()).exit, 0);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).state, 'uncertain');
  assert.equal(mock.table('ecc_agent').length, 1);
  assert.throws(prepare, /already exists/);
  fs.writeFileSync(ok, '');
  assert.notEqual((await remove()).exit, 0);
  assert.deepEqual([JSON.parse(fs.readFileSync(file, 'utf8')).state, mock.table('ecc_agent').length], ['removed', 1]);
  // The teardown is done, so the same command only deletes the record; the host would refuse a second one.
  fs.rmSync(ok); denied = false;
  const { data } = (await remove()).envelope;
  assert.equal(mock.table('ecc_agent').length, 0);
  assert.deepEqual(data, { name: 'native1', target: 'fixture-host', remote_runtime_removed: true, record_deleted: true, metadata_directory: `${directory}.removed-${owner.slice(0, 8)}` });
  const receipt = JSON.parse(fs.readFileSync(path.join(data.metadata_directory, path.basename(file)), 'utf8'));
  assert.deepEqual([receipt.owner, receipt.state], [owner, 'removed']);
  assert.notEqual(prepare().owner, owner);
});

test('native Linux refuses Windows controllers before remote probes or local writes', t => {
  const f = fixture(t);
  assert.throws(() => prepareLinuxRemoteMidServer({ platform: 'win32', target: 'fixture-host',
    instanceURL: 'https://fixture.service-now.com', name: 'native1', directory: f.directory,
    run: () => assert.fail('must not contact a host') }), /POSIX controller/);
  assert.ok(!fs.existsSync(f.directory));
});
