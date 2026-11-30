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

const execute = promisify(execFile);
const cli = fileURLToPath(new URL('../bin/jsn.js', import.meta.url));
const credentialStore = new URL('../src/auth/credential-store.js', import.meta.url).href;
const portableKeyring = Object.freeze(['--import', new URL('./helpers/portable-keyring.js', import.meta.url).href]);

function rootDir() {
  return fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'jsn-session-e2e-'));
}

function baseEnv() {
  return Object.fromEntries(Object.entries(process.env)
    .filter(([key]) => !key.startsWith('SN_') && !key.startsWith('SERVICENOW_')));
}

function writeConfig(root, instance, { name = 'fixture', username = 'admin', authMethod = 'basic' } = {}) {
  fs.mkdirSync(path.join(root, 'servicenow'), { recursive: true });
  fs.writeFileSync(path.join(root, 'servicenow/config.json'), JSON.stringify({
    instance_url: instance,
    default_profile: name,
    profiles: { [name]: { instance_url: instance, username, auth_method: authMethod } },
  }));
}

function saveCredential(root, instance, credential, env) {
  const script = `
    import { saveCredentials } from ${JSON.stringify(credentialStore)};
    saveCredentials(${JSON.stringify(instance)}, ${JSON.stringify(credential)}, ${JSON.stringify(credential.username)});
  `;
  execFileSync(process.execPath, [...portableKeyring, '--input-type=module', '-e', script], {
    cwd: root, env: { ...baseEnv(), HOME: root, XDG_CONFIG_HOME: root, ...env }, stdio: ['ignore', 'pipe', 'pipe'], timeout: 20000,
  });
}

async function runCLI(root, args, env) {
  const { stdout } = await execute(process.execPath, [...portableKeyring, cli, ...args], {
    cwd: root,
    env: {
      ...baseEnv(), HOME: root, XDG_CONFIG_HOME: root, XDG_CACHE_HOME: path.join(root, 'cache'),
      JSN_NO_VERSION_CHECK: '1', JSN_NO_SKILL_CHECK: '1', JSN_NO_PROMPTS: '1',
      JSN_NO_SESSION_CACHE: '0', JSN_ALWAYS_WARM_SESSION: '1', ...env,
    },
    encoding: 'utf8', timeout: 30000,
  });
  return stdout;
}

async function server(handler) {
  const requests = [];
  const instance = http.createServer(async (request, response) => {
    const url = new URL(request.url, 'http://fixture.invalid');
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const entry = { method: request.method, path: url.pathname, type: url.searchParams.get('sysparm_type'),
      cookie: request.headers.cookie, token: request.headers['x-usertoken'], body: Buffer.concat(chunks).toString() };
    requests.push(entry);
    await handler(entry, response, requests);
  });
  instance.listen(0, '127.0.0.1');
  await once(instance, 'listening');
  return { server: instance, requests, url: `http://127.0.0.1:${instance.address().port}` };
}

function login(response, cookie, token) {
  response.writeHead(200, {
    'content-type': 'application/json',
    'Set-Cookie': `${cookie}; Path=/`,
    'x-usertoken-response': token,
  });
  response.end(JSON.stringify({ status: 'success', session_token: token }));
}

test('spawned CLI: cached session expiry re-signs in for one read and never replays a login-page write', async () => {
  let current = 's1';
  let signIns = 0;
  const { server: httpServer, requests, url } = await server((request, response) => {
    if (request.path === '/angular.do' && request.type === 'view_form.login') {
      current = `s${++signIns}`;
      login(response, `JSESSIONID=${current}`, `token-${current}`);
      return;
    }
    if (request.path === '/api/now/table/sys_user') {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ result: [{ user_name: 'admin' }] }));
      return;
    }
    if (request.path === '/api/now/table/sys_db_object') {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ result: [{ sys_id: 'a'.repeat(32), name: 'incident', super_class: { value: '', display_value: '' } }] }));
      return;
    }
    if (request.path === '/api/now/table/incident' && request.method === 'POST') {
      response.writeHead(200, { 'content-type': 'text/html' });
      response.end('<html><body><form action="/login.do"><input name="user_name"><input name="user_password"></form></body></html>');
      return;
    }
    if (request.path === '/api/now/table/incident') {
      if (request.cookie !== `JSESSIONID=${current}` || request.token !== `token-${current}`) {
        response.writeHead(401); response.end('{}'); return;
      }
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ result: [{ sys_id: 'record-1' }] }));
      return;
    }
    response.writeHead(200, { 'content-type': 'application/json' }); response.end('{}');
  });
  const root = rootDir();
  try {
    writeConfig(root, url);
    const env = { PATH: '', JSN_ALLOW_PLAINTEXT_CREDENTIAL_STORAGE: '1' };
    saveCredential(root, url, { auth_method: 'basic', username: 'admin', password: 'fixture-password' }, env);

    await runCLI(root, ['records', 'list', '--table', 'incident', '--limit', '1', '--json'], env);
    const readsAfterFirst = requests.filter(r => r.path === '/api/now/table/incident' && r.method === 'GET').length;
    assert.equal(signIns, 1);
    assert.equal(readsAfterFirst, 1);

    // A second process reuses the cache: no sign-in, one read.
    await runCLI(root, ['records', 'list', '--table', 'incident', '--limit', '1', '--json'], env);
    assert.equal(signIns, 1, 'second command signs in only once overall');
    assert.equal(requests.filter(r => r.path === '/api/now/table/incident' && r.method === 'GET').length, 2);

    // The server ends the cached session. One safe read signs in again and retries once.
    current = 'server-ended';
    await runCLI(root, ['records', 'list', '--table', 'incident', '--limit', '1', '--json'], env);
    assert.equal(signIns, 2, 'the dead cached session causes exactly one fresh sign-in');
    assert.equal(requests.filter(r => r.path === '/api/now/table/incident' && r.method === 'GET').length, 4,
      'the stale read is attempted once and retried once; the earlier two reads are unchanged');

    // A write answered with a login page is unsafe and must not be replayed.
    const beforeWrite = requests.length;
    await assert.rejects(runCLI(root, ['records', 'create', '--table', 'incident', '--data', '{"short_description":"x"}', '--json'], env),
      error => error && error.code !== 0);
    const writes = requests.slice(beforeWrite).filter(r => r.path === '/api/now/table/incident' && r.method === 'POST');
    assert.equal(writes.length, 1, 'the uncertain write is never resubmitted');
    assert.equal(signIns, 2, 'an unsafe write does not trigger a sign-in recovery');
  } finally {
    httpServer.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('spawned CLI: OAuth refresh rotates once across processes and the second process reuses the session', async () => {
  let signIns = 0;
  let tokenCalls = 0;
  const { server: httpServer, requests, url } = await server((request, response) => {
    if (request.path === '/oauth_token.do') {
      tokenCalls += 1;
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ access_token: `access-${tokenCalls + 1}`, refresh_token: `refresh-${tokenCalls + 1}`, expires_in: 3600 }));
      return;
    }
    if (request.path === '/angular.do' && request.type === 'get_user') {
      signIns += 1;
      response.writeHead(401, {
        'Set-Cookie': `JSESSIONID=oauth-${signIns}; Path=/`,
        'x-usertoken-response': `oauth-token-${signIns}`,
      });
      response.end('');
      return;
    }
    if (request.path === '/api/now/table/sys_user') {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ result: [{ user_name: 'alice' }] }));
      return;
    }
    if (request.path === '/api/now/table/incident') {
      if (!request.cookie || !request.token) { response.writeHead(401); response.end('{}'); return; }
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ result: [{ sys_id: 'record-1' }] }));
      return;
    }
    response.writeHead(200, { 'content-type': 'application/json' }); response.end('{}');
  });
  const root = rootDir();
  try {
    writeConfig(root, url, { username: 'alice', authMethod: 'oauth' });
    const keyring = fakeKeyringEnv(root);
    saveCredential(root, url, {
      auth_method: 'oauth', username: 'alice', access_token: 'access-1', refresh_token: 'refresh-1',
      expires_at: Math.floor(Date.now() / 1000) - 1,
    }, keyring);

    await runCLI(root, ['records', 'list', '--table', 'incident', '--limit', '1', '--json'], keyring);
    assert.equal(tokenCalls, 1, 'the expired access token refreshes once');
    assert.equal(signIns, 1, 'the refreshed credential opens one session');
    const stored = JSON.parse(execFileSync(process.execPath,
      [...portableKeyring, '--input-type=module', '-e',
        `import { loadCredentials } from ${JSON.stringify(credentialStore)}; process.stdout.write(JSON.stringify(loadCredentials(${JSON.stringify(url)}, 'alice')));`],
      { cwd: root, env: { ...baseEnv(), HOME: root, XDG_CONFIG_HOME: root, ...keyring }, encoding: 'utf8' }));
    assert.equal(stored.refresh_token, 'refresh-2', 'the rotated refresh token is persisted for later processes');
    assert.equal(stored.access_token, 'access-2');

    await runCLI(root, ['records', 'list', '--table', 'incident', '--limit', '1', '--json'], keyring);
    assert.equal(tokenCalls, 1, 'the second process reuses the session and refreshes nothing');
    assert.equal(signIns, 1, 'the second process sends no sign-in');
    assert.equal(requests.filter(r => r.path === '/api/now/table/incident').length, 2);
  } finally {
    httpServer.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
