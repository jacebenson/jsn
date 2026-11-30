import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import http from 'node:http';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { fakeKeyringEnv } from './helpers/fake-keyring.js';

const cli = fileURLToPath(new URL('../bin/jsn.js', import.meta.url));
const storeURL = new URL('../src/auth/credential-store.js', import.meta.url).href;
const execute = promisify(execFile);

async function fixtureServer() {
  const requests = [];
  const server = http.createServer(async (request, response) => {
    const url = new URL(request.url, 'http://fixture.invalid');
    requests.push({ method: request.method, path: url.pathname, type: url.searchParams.get('sysparm_type'), cookie: request.headers.cookie, token: request.headers['x-usertoken'] });
    if (url.pathname === '/angular.do' && url.searchParams.get('sysparm_type') === 'view_form.login') {
      response.writeHead(200, { 'content-type': 'application/json', 'Set-Cookie': 'JSESSIONID=fixture; Path=/', 'x-usertoken-response': 'fixture-token' });
      response.end(JSON.stringify({ status: 'success', session_token: 'fixture-token' }));
      return;
    }
    if (url.pathname.startsWith('/api/now/table/')) {
      if (request.headers.cookie !== 'JSESSIONID=fixture' || request.headers['x-usertoken'] !== 'fixture-token') {
        response.writeHead(401); response.end('{}'); return;
      }
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ result: [{ sys_id: 'fixture-record' }] }));
      return;
    }
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end('{}');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return { server, requests, instance: `http://127.0.0.1:${server.address().port}` };
}

function rootDir() {
  return fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'jsn-session-cli-'));
}

function baseEnv() {
  return Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('SN_') && !key.startsWith('SERVICENOW_')));
}

function writeConfig(root, instance) {
  fs.mkdirSync(path.join(root, 'servicenow'), { recursive: true });
  fs.writeFileSync(path.join(root, 'servicenow/config.json'), JSON.stringify({
    instance_url: instance,
    default_profile: 'fixture',
    profiles: { fixture: { instance_url: instance, username: 'admin', auth_method: 'basic' } },
  }));
}

function saveCredential(root, instance, env) {
  const script = `
    import { saveCredentials } from ${JSON.stringify(storeURL)};
    saveCredentials(${JSON.stringify(instance)}, { auth_method: 'basic', username: 'admin', password: 'fixture-password' }, 'admin');
  `;
  execFileSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd: root, env: { ...baseEnv(root), HOME: root, XDG_CONFIG_HOME: root, ...env }, stdio: ['ignore', 'pipe', 'pipe'], timeout: 20000,
  });
}

async function runCLI(root, args, env) {
  const result = await execute(process.execPath, [cli, ...args], {
    cwd: root,
    env: {
      ...baseEnv(root), HOME: root, XDG_CONFIG_HOME: root, XDG_CACHE_HOME: path.join(root, 'cache'),
      JSN_NO_VERSION_CHECK: '1', JSN_NO_SKILL_CHECK: '1', JSN_NO_PROMPTS: '1',
      JSN_NO_SESSION_CACHE: '0', JSN_ALWAYS_WARM_SESSION: '1', ...env,
    },
    encoding: 'utf8', timeout: 30000,
  });
  return result.stdout;
}

for (const mode of ['keyring', 'plaintext']) {
  test(`two CLI commands reuse one session in ${mode} mode`, { skip: mode === 'keyring' && process.platform !== 'linux' }, async () => {
    const { server, requests, instance } = await fixtureServer();
    const root = rootDir();
    try {
      writeConfig(root, instance);
      const env = mode === 'keyring'
        ? { ...fakeKeyringEnv(root), JSN_ALLOW_PLAINTEXT_CREDENTIAL_STORAGE: '0' }
        : { PATH: '', JSN_ALLOW_PLAINTEXT_CREDENTIAL_STORAGE: '1' };
      saveCredential(root, instance, env);

      const first = await runCLI(root, ['records', 'list', '--table', 'incident', '--limit', '1', '--json'], env);
      const second = await runCLI(root, ['records', 'list', '--table', 'incident', '--limit', '1', '--json'], env);
      assert.match(first, /fixture-record/);
      assert.match(second, /fixture-record/);

      const signIns = requests.filter(request => request.path === '/angular.do' && request.type === 'view_form.login');
      assert.equal(signIns.length, 1, 'only the first command signs in');
      const reads = requests.filter(request => request.path === '/api/now/table/incident');
      assert.ok(reads.length >= 2, 'both commands read the table');
      for (const read of reads) {
        assert.equal(read.cookie, 'JSESSIONID=fixture');
        assert.equal(read.token, 'fixture-token');
      }

      if (mode === 'keyring') {
        const file = path.join(root, 'fake-keyring.json');
        const entries = JSON.parse(fs.readFileSync(file, 'utf8'));
        assert.ok(Object.keys(entries).some(key => key.startsWith('jsn-session:v2:')), 'the session is in the disjoint keyring namespace');
        assert.equal(fs.existsSync(path.join(root, 'servicenow/sessions')), false, 'no plaintext session file');
      } else {
        const dir = path.join(root, 'servicenow/sessions');
        assert.equal(fs.existsSync(dir), true);
        const files = fs.readdirSync(dir);
        assert.equal(files.length, 1);
        if (process.platform !== 'win32') {
          assert.equal(fs.statSync(path.join(dir, files[0])).mode & 0o777, 0o600);
        }
      }

      await runCLI(root, ['auth', 'logout', '--profile', 'fixture', '--force', '--json'], env);
      if (mode === 'keyring') {
        const entries = JSON.parse(fs.readFileSync(path.join(root, 'fake-keyring.json'), 'utf8'));
        assert.equal(Object.keys(entries).some(key => key.startsWith('jsn-session:v2:')), false, 'logout removes the keyring session');
      } else {
        assert.equal(fs.readdirSync(path.join(root, 'servicenow/sessions')).length, 0, 'logout removes the plaintext session');
      }
    } finally {
      server.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
}
