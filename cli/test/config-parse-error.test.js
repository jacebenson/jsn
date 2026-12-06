import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { loadConfig, saveConfig } from '../src/config.js';
import { credentialFixtureArgs } from './helpers/fake-keyring.js';

const exec = promisify(execFile);
const entry = fileURLToPath(new URL('../bin/jsn.js', import.meta.url));
const temporaryBase = process.env.TMPDIR || os.tmpdir();
// One trailing comma: the hand-edit typo that used to read as "no profiles".
const broken = '{ "default_profile": "prod", "profiles": { "prod": { "instance_url": "https://prod.invalid", "auth_method": "oauth", "read_only": true }, "test": { "instance_url": "https://test.invalid", "auth_method": "oauth" }, } }';

function fixture() {
  const root = fs.mkdtempSync(path.join(temporaryBase, 'jsn-config-parse-'));
  const globalPath = path.join(root, 'xdg/servicenow/config.json');
  const localPath = path.join(root, '.servicenow/config.json');
  const env = { HOME: root, XDG_CONFIG_HOME: path.join(root, 'xdg'), XDG_CACHE_HOME: path.join(root, 'cache'), TMPDIR: root, PATH: path.join(root, 'no-utilities'), JSN_ALLOW_PLAINTEXT_CREDENTIAL_STORAGE: '1', JSN_NO_VERSION_CHECK: '1', JSN_NO_SKILL_CHECK: '1', JSN_NO_PROMPTS: '1', SN_USERNAME: 'synthetic-user', SN_PASSWORD: 'synthetic-password' };
  const write = (file, text) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); };
  return { root, globalPath, localPath, env, write, cleanup: () => fs.rmSync(root, { recursive: true, force: true }) };
}
async function run(f, args, env = {}) {
  try { return { ...await exec(process.execPath, [...credentialFixtureArgs, entry, ...args], { cwd: f.root, env: { ...f.env, ...env }, timeout: 15000 }), code: 0 }; }
  catch (error) { return { stdout: error.stdout, stderr: error.stderr, code: error.code }; }
}
async function instance(fn) {
  const requests = [];
  const server = http.createServer((req, res) => {
    requests.push(`${req.method} ${req.url}`);
    res.setHeader('Content-Type', 'application/json');
    res.end(req.url.startsWith('/api/now/table/sys_user') ? JSON.stringify({ result: [{ sys_id: 'synthetic-id', user_name: 'synthetic-user', name: 'Synthetic User' }] }) : '{"result":[]}');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try { return await fn(`http://127.0.0.1:${server.address().port}`, requests); }
  finally { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
}
const parseFault = /in JSON at position \d+/;

test('a global config.json that will not parse stops operational commands, names the file and is never written over', async () => {
  const f = fixture();
  f.write(f.globalPath, broken);
  const before = fs.readFileSync(f.globalPath);
  try {
    await instance(async (url, requests) => {
      for (const [args, env] of [
        [['auth', 'login', url, '--basic', '--name', 'dev', '--make-default', '--no-read-only', '--json'], {}],
        [['auth', 'status', '--json'], {}],
        [['records', 'list', '--table', 'incident', '--json'], {}],
        // Leading global flags must not smuggle an operation past the refusal.
        [['--json', 'auth', 'status'], {}],
        [['--format=json', 'records', 'list', '--table', 'incident'], {}],
        [['--json', 'auth', 'login', url, '--basic', '--name', 'dev', '--make-default', '--no-read-only'], {}],
        // The broken file marks prod read-only; an instance from the environment must not slip past that.
        [['records', 'create', '--table', 'incident', '-f', 'short_description=x', '--json'], { SERVICENOW_INSTANCE_URL: url }],
        // A bare discovery request still stops: only help, version and docs bypass.
        [['--json'], {}],
      ]) {
        const result = await run(f, args, env);
        assert.equal(result.code, 2, `${args.join(' ')}: ${result.stdout}${result.stderr}`);
        const envelope = JSON.parse(result.stdout);
        assert.equal(envelope.ok, false);
        assert.equal(envelope.code, 'usage_error');
        assert.ok(envelope.error.includes(f.globalPath), envelope.error);
        assert.match(envelope.error, parseFault);
      }
      const human = await run(f, ['auth', 'status', '--styled']);
      assert.equal(human.code, 2);
      assert.ok(human.stderr.includes(`Error (usage): Cannot use config file ${f.globalPath}: `), human.stderr);
      assert.match(human.stderr, /jsn has not changed it/);
      assert.deepEqual(requests, []);
    });
    assert.ok(fs.readFileSync(f.globalPath).equals(before), 'config.json bytes changed');
    assert.deepEqual(fs.readdirSync(path.dirname(f.globalPath)), ['config.json']);
  } finally { f.cleanup(); }
});

test('help, version and docs still work against a global config that will not parse, without changing it', async () => {
  const f = fixture();
  f.write(f.globalPath, broken);
  const before = fs.readFileSync(f.globalPath);
  try {
    await instance(async (_url, requests) => {
      for (const args of [['--help'], ['--help', '--json'], ['help', 'docs'], ['--version'], ['--version', '--json'], ['docs', '--help'],
        ['--json', 'docs'], ['--format=json', 'docs'], ['--json', '--format=json', 'docs'],
        ['version'], ['--json', 'version'], ['--format=json', 'version']]) {
        const result = await run(f, args);
        assert.equal(result.code, 0, `${args.join(' ')}: ${result.stdout}${result.stderr}`);
        assert.ok(result.stdout.trim().length, `${args.join(' ')} printed nothing`);
      }
      const version = await run(f, ['--version', '--json']);
      assert.match(version.stdout, /^\d+\.\d+\.\d+/);
      for (const args of [['version', '--json'], ['--json', 'version'], ['--format=json', 'version']]) {
        assert.match(JSON.parse((await run(f, args)).stdout).data.version, /^\d+\.\d+\.\d+/);
      }
      for (const args of [['docs', 'releases', '--json'], ['docs', '--json'], ['docs', '--format=json']]) {
        const result = await run(f, args);
        assert.equal(result.code, 0, `${args.join(' ')}: ${result.stdout}${result.stderr}`);
        const envelope = JSON.parse(result.stdout);
        assert.equal(envelope.ok, true);
      }
      assert.deepEqual(requests, []);
    });
    assert.ok(fs.readFileSync(f.globalPath).equals(before), 'config.json bytes changed');
    assert.deepEqual(fs.readdirSync(path.dirname(f.globalPath)), ['config.json']);
  } finally { f.cleanup(); }
});

test('a project .servicenow/config.json that will not parse stops jsn and names that file', async () => {
  const f = fixture();
  const global = JSON.stringify({ default_profile: 'prod', profiles: { prod: { instance_url: 'https://prod.invalid', auth_method: 'oauth' } } });
  f.write(f.globalPath, global);
  f.write(f.localPath, broken);
  try {
    const result = await run(f, ['auth', 'status', '--json']);
    assert.equal(result.code, 2, result.stdout + result.stderr);
    const envelope = JSON.parse(result.stdout);
    assert.ok(envelope.error.includes(f.localPath));
    assert.match(envelope.error, parseFault);
    // Help, version and docs never read either file, so they stay usable.
    for (const args of [['--help', '--json'], ['--version'], ['docs', 'releases', '--json'], ['docs', '--json']]) {
      const safe = await run(f, args);
      assert.equal(safe.code, 0, `${args.join(' ')}: ${safe.stdout}${safe.stderr}`);
    }
    assert.equal(JSON.parse((await run(f, ['docs', '--json'])).stdout).ok, true);
    assert.equal(fs.readFileSync(f.globalPath, 'utf8'), global);
    assert.equal(fs.readFileSync(f.localPath, 'utf8'), broken);
    assert.deepEqual(fs.readdirSync(path.dirname(f.localPath)), ['config.json']);
  } finally { f.cleanup(); }
});

test('a missing config.json is still a fresh start', async () => {
  const f = fixture();
  try {
    await instance(async (url) => {
      const result = await run(f, ['auth', 'login', url, '--basic', '--name', 'dev', '--json']);
      assert.equal(result.code, 0, result.stdout + result.stderr);
      assert.equal(JSON.parse(fs.readFileSync(f.globalPath, 'utf8')).profiles.dev.instance_url, url);
    });
  } finally { f.cleanup(); }
});

test('a config.json that breaks after loading is not written over by the next save', () => {
  const f = fixture();
  const saved = process.env.XDG_CONFIG_HOME;
  const cwd = process.cwd();
  process.env.XDG_CONFIG_HOME = f.env.XDG_CONFIG_HOME;
  // loadConfig also reads .servicenow/config.json from the working directory.
  process.chdir(f.root);
  try {
    f.write(f.globalPath, JSON.stringify({ default_profile: 'prod', profiles: { prod: { instance_url: 'https://prod.invalid' } } }));
    const cfg = loadConfig();
    // A hand edit while a browser login waits.
    f.write(f.globalPath, broken);
    cfg.profiles.prod.read_only = true;
    assert.throws(() => saveConfig(cfg), error => error.code === 'usage_error' && error.message.includes(f.globalPath) && parseFault.test(error.message));
    assert.equal(fs.readFileSync(f.globalPath, 'utf8'), broken);
  } finally {
    process.chdir(cwd);
    if (saved === undefined) delete process.env.XDG_CONFIG_HOME; else process.env.XDG_CONFIG_HOME = saved;
    f.cleanup();
  }
});
