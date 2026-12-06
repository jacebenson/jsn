import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { SDKClient } from '../src/sdk.js';

// A non-MFA Basic sign-in on a real instance answers this JSON body
// (measured against a PDI): the cookies plus `session_token` are an
// authenticated UI session, and `session_token` is the X-UserToken value.
const base = 'https://basic-session-fixture.invalid';
const sessionToken = 'fixture-session-token';
const loginBody = JSON.stringify({
  session_token: sessionToken,
  setup_multifactor_authn: false,
  message: 'Login successful',
  status: 'success',
});
const credentials = () => ({
  getCredentials: async () => ({ auth_method: 'basic', username: 'fixture-user', password: 'fixture-password' }),
});
const reply = (body, status = 200, headers = {}) => new Response(body, { status, headers });

/**
 * Request-recording fixture transport. `data` decides how instance endpoints
 * answer; the sign-in endpoints behave like the platform unless `login` is set.
 */
function fixture(t, { login = {}, data } = {}) {
  const requests = [];
  t.mock.method(globalThis, 'fetch', async request => {
    const url = new URL(request.url);
    requests.push(request);
    if (url.searchParams.get('sysparm_type') === 'view_form.login') {
      return reply(login.body ?? loginBody, login.status ?? 200, {
        'Set-Cookie': 'JSESSIONID=fixture-session; Path=/',
        ...(login.headers || {}),
      });
    }
    if (url.searchParams.get('sysparm_type') === 'get_user') {
      return reply(login.getUserBody ?? '{}', login.getUserStatus ?? 200,
        login.getUserToken ? { 'x-usertoken-response': login.getUserToken } : {});
    }
    return data(request);
  });
  const at = pathname => requests.filter(request => new URL(request.url).pathname === pathname);
  return { requests, at, dataRequests: () => requests.filter(request => new URL(request.url).pathname.startsWith('/api/now/table/')
    || ['/xmlhttp.do', '/sys.scripts.do', '/sys_upload.do', '/api/now/graphql'].includes(new URL(request.url).pathname)) };
}

test('a Basic table read signs in once: login POST plus table read, no get_user POST', async t => {
  const f = fixture(t, { data: () => reply('{"result":[{"sys_id":"fixture-record"}]}') });
  const client = new SDKClient(base, credentials());
  assert.deepEqual(await client.list('sys_store_app'), [{ sys_id: 'fixture-record' }]);
  assert.equal(f.at('/angular.do').filter(r => new URL(r.url).searchParams.get('sysparm_type') === 'view_form.login').length, 1,
    'exactly one sign-in POST');
  assert.equal(f.at('/angular.do').filter(r => new URL(r.url).searchParams.get('sysparm_type') === 'get_user').length, 0,
    'the redundant second sign-in must not run');
  assert.equal(f.requests.length, 2, 'one sign-in and one table read');
});

test('the table read uses the login session: Cookie + matching X-UserToken, no Basic header', async t => {
  const f = fixture(t, { data: () => reply('{"result":[{"sys_id":"fixture-record"}]}') });
  const client = new SDKClient(base, credentials());
  await client.list('sys_store_app');
  const read = f.dataRequests().at(-1);
  assert.equal(read.headers.get('Cookie'), 'JSESSIONID=fixture-session');
  assert.equal(read.headers.get('X-UserToken'), sessionToken);
  assert.equal(read.headers.get('Authorization'), null);
});

test('Basic reads a ws_access=false table: fixture rejects Basic with 403 and accepts the session', async t => {
  const f = fixture(t, {
    data: request => {
      if (request.headers.get('Authorization')) return reply('{"error":"ws_access"}', 403);
      if (request.headers.get('Cookie') === 'JSESSIONID=fixture-session'
        && request.headers.get('X-UserToken') === sessionToken) {
        return reply('{"result":[{"sys_id":"store-app"}]}');
      }
      return reply('unauthorized', 401);
    },
  });
  const client = new SDKClient(base, credentials(), { recovery: { recover: () => assert.fail('must not recover a working session') } });
  assert.deepEqual(await client.list('sys_store_app'), [{ sys_id: 'store-app' }]);
  assert.equal(f.dataRequests().length, 1, 'no retry was needed');
});

test('a recognized MFA challenge still gates the operation before any instance request', async t => {
  const f = fixture(t, { login: { body: '{"status":"mfa_code_required"}' }, data: () => assert.fail('no instance request before verification') });
  const client = new SDKClient(base, credentials(), { canInteract: () => false });
  await assert.rejects(client.list('sys_store_app'), { code: 'mfa_required' });
  assert.equal(f.requests.length, 1);
  assert.equal(new URL(f.requests[0].url).searchParams.get('sysparm_type'), 'view_form.login');
});

for (const [label, token] of [['with a get_user token', 'fixture-user-token'], ['without any token', '']]) {
  test(`a login response that proves nothing falls back to get_user and a Basic-header read (${label})`, async t => {
    const f = fixture(t, {
      login: { body: '{"status":"success"}', getUserToken: token },
      data: request => request.headers.get('Authorization')?.startsWith('Basic ')
        ? reply('{"result":[{"sys_id":"rest-success"}]}') : reply('unauthorized', 401),
    });
    const client = new SDKClient(base, credentials());
    assert.deepEqual(await client.list('sys_store_app'), [{ sys_id: 'rest-success' }]);
    assert.equal(f.at('/angular.do').filter(r => new URL(r.url).searchParams.get('sysparm_type') === 'get_user').length, 1,
      'the retained get_user fallback runs when the login body proved nothing');
    const read = f.dataRequests().at(-1);
    assert.equal(read.headers.get('Authorization'), 'Basic Zml4dHVyZS11c2VyOmZpeHR1cmUtcGFzc3dvcmQ=');
    assert.equal(read.headers.get('Cookie'), null);
  });
}

for (const [label, invoke] of [
  ['GraphQL', client => client.request(`${base}/api/now/graphql`, { method: 'POST', body: '{"query":"{ __typename }"}' })],
  ['xmlhttp.do processor', client => client.rawRequest(`${base}/xmlhttp.do?sysparm_processor=Fixture`, { method: 'POST' })],
  ['background script page', client => client.rawRequest(`${base}/sys.scripts.do`, { method: 'GET' })],
  ['XML upload', client => client.rawRequest(`${base}/sys_upload.do`, { method: 'POST', body: 'fixture' })],
]) {
  test(`session-needing path (${label}) carries Cookie + X-UserToken`, async t => {
    const f = fixture(t, { data: () => reply('{"result":[]}') });
    const client = new SDKClient(base, credentials());
    await invoke(client);
    const request = f.dataRequests().at(-1);
    assert.equal(request.headers.get('Cookie'), 'JSESSIONID=fixture-session');
    assert.equal(request.headers.get('X-UserToken'), sessionToken);
    assert.equal(request.headers.get('Authorization'), null);
  });
}

test('no session material is persisted: a new client signs in again and the config dir stays empty', async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'jsn-basic-session-'));
  const before = { HOME: process.env.HOME, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME };
  process.env.HOME = home;
  process.env.XDG_CONFIG_HOME = home;
  t.after(async () => {
    if (before.HOME === undefined) delete process.env.HOME; else process.env.HOME = before.HOME;
    if (before.XDG_CONFIG_HOME === undefined) delete process.env.XDG_CONFIG_HOME; else process.env.XDG_CONFIG_HOME = before.XDG_CONFIG_HOME;
    await rm(home, { recursive: true, force: true });
  });
  const f = fixture(t, { data: () => reply('{"result":[]}') });
  const first = new SDKClient(base, credentials());
  await first.list('sys_store_app');
  const second = new SDKClient(base, credentials());
  await second.list('sys_store_app');
  assert.equal(f.at('/angular.do').filter(r => new URL(r.url).searchParams.get('sysparm_type') === 'view_form.login').length, 2,
    'each client logs in for itself; nothing is cached across clients or processes');
  assert.deepEqual(await readdir(home), [], 'no password, cookie or token was written to disk');
});
