import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SDKClient } from '../src/sdk.js';
import { createSessionCache } from '../src/auth/session-cache.js';

const base = 'https://session-reuse.invalid';
const loginPage = '<html><body><form action="/login.do"><input name="user_name"><input name="user_password"></form></body></html>';

const sessionRecordKey = (instance, username, profileName, authMethod) =>
  `${instance}|${username ?? ''}|${profileName ?? ''}|${authMethod ?? ''}`;

function memoryStore() {
  const records = new Map();
  return {
    records,
    loadSession(instance, username, profileName, authMethod) {
      return records.get(sessionRecordKey(instance, username, profileName, authMethod)) || null;
    },
    saveSession(instance, username, profileName, authMethod, value) {
      records.set(sessionRecordKey(instance, username, profileName, authMethod), value);
      return 'secure';
    },
    deleteSession(instance, username, profileName, authMethod) {
      const methods = authMethod === undefined ? ['basic', 'oauth', ''] : [authMethod ?? ''];
      for (const method of methods) records.delete(sessionRecordKey(instance, username, profileName, method));
    },
  };
}

function basicProvider(overrides = {}) {
  return {
    current: { auth_method: 'basic', username: 'alice', password: 'password', ...overrides },
    async getCredentials() { return { ...this.current }; },
  };
}

function oauthProvider(overrides = {}) {
  return {
    current: { auth_method: 'oauth', access_token: 'fixture-oauth-token', ...overrides },
    async getCredentials() { return { ...this.current }; },
  };
}

function cacheFor(store, provider, overrides = {}) {
  return createSessionCache({
    store,
    instance: base,
    username: provider.current.username,
    profileName: 'work',
    authMethod: 'basic',
    ...overrides,
  });
}

function loginResponse(cookie, token) {
  return new Response(JSON.stringify({ status: 'success', session_token: token }), {
    status: 200,
    headers: { 'Set-Cookie': `${cookie}; Path=/`, 'x-usertoken-response': token, 'content-type': 'application/json' },
  });
}

test('a second client reuses the saved session with no second sign-in', async t => {
  const store = memoryStore();
  const requests = [];
  let signIns = 0;
  t.mock.method(globalThis, 'fetch', async request => {
    const url = new URL(request.url);
    requests.push({ path: url.pathname, cookie: request.headers.get('Cookie'), token: request.headers.get('X-UserToken'), auth: request.headers.get('Authorization') });
    if (url.pathname === '/angular.do') {
      signIns += 1;
      return loginResponse('JSESSIONID=one', 'token-one');
    }
    return new Response('{"data":{"ok":true}}', { status: 200, headers: { 'content-type': 'application/json' } });
  });

  const firstProvider = basicProvider();
  const first = new SDKClient(base, firstProvider, { sessionCache: cacheFor(store, firstProvider) });
  assert.deepEqual(await first.request(`${base}/api/now/graphql`, { method: 'POST', body: '{}' }), { data: { ok: true } });
  assert.equal(signIns, 1, 'the first command signs in once');
  assert.equal(store.records.size, 1, 'the proven session is saved');

  const secondProvider = basicProvider();
  const second = new SDKClient(base, secondProvider, { sessionCache: cacheFor(store, secondProvider) });
  assert.deepEqual(await second.request(`${base}/api/now/graphql`, { method: 'POST', body: '{}' }), { data: { ok: true } });
  assert.equal(signIns, 1, 'the second command sends no sign-in');
  const graphql = requests.filter(request => request.path === '/api/now/graphql').at(-1);
  assert.equal(graphql.cookie, 'JSESSIONID=one');
  assert.equal(graphql.token, 'token-one');
  assert.equal(graphql.auth, null, 'a proven Basic session replaces the Basic header');
});

test('a different profile identity does not reuse the saved session', async t => {
  const store = memoryStore();
  let signIns = 0;
  t.mock.method(globalThis, 'fetch', async request => {
    const url = new URL(request.url);
    if (url.pathname === '/angular.do') {
      signIns += 1;
      return loginResponse('JSESSIONID=one', 'token-one');
    }
    return new Response('{}', { status: 200 });
  });
  const alice = basicProvider();
  await new SDKClient(base, alice, { sessionCache: cacheFor(store, alice) }).request(`${base}/api/now/graphql`, { method: 'POST', body: '{}' });

  const bob = basicProvider({ username: 'bob' });
  await new SDKClient(base, bob, { sessionCache: cacheFor(store, bob) }).request(`${base}/api/now/graphql`, { method: 'POST', body: '{}' });
  assert.equal(signIns, 2, 'bob signs in for his own session');
});

test('an expired cache entry is not reused', async t => {
  const store = memoryStore();
  let now = 5_000_000;
  let signIns = 0;
  t.mock.method(globalThis, 'fetch', async request => {
    const url = new URL(request.url);
    if (url.pathname === '/angular.do') {
      signIns += 1;
      return loginResponse('JSESSIONID=one', 'token-one');
    }
    return new Response('{}', { status: 200 });
  });
  const provider = basicProvider();
  const cache = cacheFor(store, provider, { now: () => now });
  await new SDKClient(base, provider, { sessionCache: cache }).request(`${base}/api/now/graphql`, { method: 'POST', body: '{}' });
  now += 601_000;
  await new SDKClient(base, provider, { sessionCache: cache }).request(`${base}/api/now/graphql`, { method: 'POST', body: '{}' });
  assert.equal(signIns, 2, 'an expired session signs in again');
});

test('a stale cached session is cleared, one fresh sign-in is made, and the read is retried once', async t => {
  const store = memoryStore();
  const requests = [];
  let signIns = 0;
  let staleUses = 0;
  t.mock.method(globalThis, 'fetch', async request => {
    const url = new URL(request.url);
    const cookie = request.headers.get('Cookie');
    requests.push({ path: url.pathname, cookie, token: request.headers.get('X-UserToken') });
    if (url.pathname === '/angular.do') {
      signIns += 1;
      return loginResponse('JSESSIONID=fresh', 'token-fresh');
    }
    if (url.pathname === '/api/now/table/sys_user') {
      return new Response(JSON.stringify({ result: [{ user_name: 'alice' }] }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (cookie === 'JSESSIONID=stale') {
      staleUses += 1;
      return new Response('', { status: 401 });
    }
    return new Response('{"result":{"ok":true}}', { status: 200, headers: { 'content-type': 'application/json' } });
  });

  const provider = basicProvider();
  const cache = cacheFor(store, provider);
  cache.save(provider.current, { cookies: 'JSESSIONID=stale', userToken: 'token-stale' });
  const recovery = {
    error: Object.assign(new Error('rejected'), { code: 'auth_error' }),
    calls: 0,
    async recover() { this.calls += 1; return true; },
  };
  const client = new SDKClient(base, provider, { sessionCache: cache, recovery, username: 'alice' });
  assert.deepEqual(await client.request(`${base}/api/now/graphql`, { method: 'POST', body: '{}' }), { result: { ok: true } });
  assert.equal(staleUses, 1);
  assert.equal(signIns, 1, 'exactly one fresh sign-in');
  assert.equal(recovery.calls, 0, 'a dead cached session re-signs in directly, without a credential recovery');
  const replays = requests.filter(request => request.path === '/api/now/graphql');
  assert.equal(replays.length, 2, 'one stale attempt and one retry');
  assert.equal(replays[1].cookie, 'JSESSIONID=fresh');
});

test('reads sent together on a dead cached OAuth session share one fresh sign-in', async t => {
  const store = memoryStore();
  const issued = new Map();
  let signIns = 0;
  let reads = 0;
  t.mock.method(globalThis, 'fetch', async request => {
    const url = new URL(request.url);
    if (url.pathname === '/angular.do') {
      const id = ++signIns;
      // The first sign-in is the slowest, so a second one would overwrite half of it.
      await new Promise(resolve => setTimeout(resolve, id === 1 ? 30 : 5));
      issued.set(`JSESSIONID=fresh${id}`, `token-fresh${id}`);
      return new Response('', { status: 401, headers: { 'Set-Cookie': `JSESSIONID=fresh${id}; Path=/`, 'x-usertoken-response': `token-fresh${id}` } });
    }
    const cookie = request.headers.get('Cookie');
    if (issued.get(cookie) === undefined || issued.get(cookie) !== request.headers.get('X-UserToken')) {
      reads += 1;
      await new Promise(resolve => setTimeout(resolve, reads));
      return new Response('', { status: 401 });
    }
    return new Response(JSON.stringify({ result: [{ user_name: 'alice' }] }), { status: 200, headers: { 'content-type': 'application/json' } });
  });
  const provider = oauthProvider({ username: 'alice' });
  const cache = cacheFor(store, provider, { authMethod: 'oauth' });
  cache.save(provider.current, { cookies: 'JSESSIONID=stale', userToken: 'token-stale' });
  const recovery = { error: Object.assign(new Error('rejected'), { code: 'auth_error' }), async recover() { throw this.error; } };
  const client = new SDKClient(base, provider, { sessionCache: cache, recovery, username: 'alice' });
  const results = await Promise.all(Array.from({ length: 6 }, () => client.request(`${base}/api/now/table/incident?sysparm_limit=1`)));
  assert.equal(results.length, 6);
  assert.equal(reads, 6, 'each read is refused once, by the dead session only');
  assert.equal(signIns, 1, 'exactly one fresh sign-in');
  assert.equal(issued.get(client.oauthCookies), client.sessionUserToken, 'cookies and token belong to one session');
});

test('a dead cached session that cannot be removed is replaced by a fresh sign-in, not loaded again', async t => {
  const store = memoryStore();
  let signIns = 0;
  t.mock.method(globalThis, 'fetch', async request => {
    if (new URL(request.url).pathname === '/angular.do') {
      signIns += 1;
      return new Response('', { status: 401, headers: { 'Set-Cookie': 'JSESSIONID=fresh; Path=/', 'x-usertoken-response': 'token-fresh' } });
    }
    if (request.headers.get('Cookie') !== 'JSESSIONID=fresh') return new Response('', { status: 401 });
    return new Response(JSON.stringify({ result: [{ user_name: 'alice' }] }), { status: 200, headers: { 'content-type': 'application/json' } });
  });
  const provider = oauthProvider({ username: 'alice' });
  const cache = cacheFor(store, provider, { authMethod: 'oauth' });
  cache.save(provider.current, { cookies: 'JSESSIONID=stale', userToken: 'token-stale' });
  store.deleteSession = () => { throw new Error('locked'); };
  const recovery = { error: Object.assign(new Error('rejected'), { code: 'auth_error' }), async recover() { throw this.error; } };
  const client = new SDKClient(base, provider, { sessionCache: cache, recovery, username: 'alice' });
  const { result } = await client.request(`${base}/api/now/table/incident?sysparm_limit=1`);
  assert.equal(result.length, 1);
  assert.equal(signIns, 1);
});

test('a write answered with a login page is never replayed, even with a cached session', async t => {
  const store = memoryStore();
  const requests = [];
  t.mock.method(globalThis, 'fetch', async request => {
    const url = new URL(request.url);
    requests.push(url.pathname);
    if (url.pathname === '/angular.do') return loginResponse('JSESSIONID=fresh', 'token-fresh');
    return new Response(loginPage, { status: 200, headers: { 'content-type': 'text/html' } });
  });
  const provider = basicProvider();
  const cache = cacheFor(store, provider);
  cache.save(provider.current, { cookies: 'JSESSIONID=stale', userToken: 'token-stale' });
  const recovery = { error: Object.assign(new Error('rejected'), { code: 'auth_error' }), calls: 0, async recover() { this.calls += 1; return true; } };
  const client = new SDKClient(base, provider, { sessionCache: cache, recovery });
  await assert.rejects(client.request(`${base}/sys.scripts.do`, { method: 'POST', body: 'script=x' }), /not replayed/);
  assert.equal(requests.filter(path => path === '/sys.scripts.do').length, 1, 'the write is never resubmitted');
  assert.equal(recovery.calls, 0);
  assert.equal(store.records.size, 0, 'the rejected session is cleared');
});

test('environment-supplied credentials never persist a session', async t => {
  const store = memoryStore();
  t.mock.method(globalThis, 'fetch', async request => {
    const url = new URL(request.url);
    if (url.pathname === '/angular.do') return loginResponse('JSESSIONID=one', 'token-one');
    return new Response('{}', { status: 200 });
  });
  const provider = basicProvider({ auth_source: 'env_basic' });
  const client = new SDKClient(base, provider, { sessionCache: cacheFor(store, provider) });
  await client.request(`${base}/api/now/graphql`, { method: 'POST', body: '{}' });
  assert.equal(store.records.size, 0);
});

test('an authenticated OAuth bootstrap is proved, cached, and reused', async t => {
  const store = memoryStore();
  let signIns = 0;
  let probes = 0;
  t.mock.method(globalThis, 'fetch', async request => {
    const url = new URL(request.url);
    if (url.pathname === '/angular.do') {
      signIns += 1;
      return new Response('', {
        status: 401,
        headers: { 'Set-Cookie': 'JSESSIONID=oauth; Path=/', 'x-usertoken-response': 'oauth-token' },
      });
    }
    if (url.pathname === '/api/now/table/sys_user') {
      probes += 1;
      return new Response(JSON.stringify({ result: [{ user_name: 'alice' }] }), {
        status: 200, headers: { 'content-type': 'application/json' },
      });
    }
    return new Response('{"result":[]}', { status: 200, headers: { 'content-type': 'application/json' } });
  });
  const provider = oauthProvider();
  const cache = cacheFor(store, provider, { authMethod: 'oauth' });
  await new SDKClient(base, provider, { sessionCache: cache }).request(`${base}/api/now/table/incident?sysparm_limit=1`);
  assert.equal(signIns, 1);
  assert.equal(probes, 1, 'the authenticated bootstrap is proved before persistence');
  assert.equal(store.records.size, 1);

  await new SDKClient(base, provider, { sessionCache: cache }).request(`${base}/api/now/table/incident?sysparm_limit=1`);
  assert.equal(signIns, 1, 'the second command reuses the proved session');
  assert.equal(probes, 1, 'a cache hit needs no proof probe');
});

test('a guest OAuth bootstrap is never cached or reused anonymously', async t => {
  const store = memoryStore();
  let signIns = 0;
  let probes = 0;
  t.mock.method(globalThis, 'fetch', async request => {
    const url = new URL(request.url);
    if (url.pathname === '/angular.do') {
      signIns += 1;
      return new Response('', {
        status: 401,
        headers: { 'Set-Cookie': 'JSESSIONID=guest; Path=/', 'x-usertoken-response': 'guest-token' },
      });
    }
    if (url.pathname === '/api/now/table/sys_user') {
      probes += 1;
      return new Response(JSON.stringify({ result: [{ user_name: 'guest' }] }), {
        status: 200, headers: { 'content-type': 'application/json' },
      });
    }
    return new Response('{"result":[]}', { status: 200, headers: { 'content-type': 'application/json' } });
  });
  const provider = oauthProvider({ access_token: 'invalid-token' });
  const cache = cacheFor(store, provider, { authMethod: 'oauth' });
  await new SDKClient(base, provider, { sessionCache: cache }).request(`${base}/api/now/table/incident?sysparm_limit=1`);
  assert.equal(signIns, 1);
  assert.equal(probes, 1);
  assert.equal(store.records.size, 0, 'guest cookies/token are never persisted');

  await new SDKClient(base, provider, { sessionCache: cache }).request(`${base}/api/now/table/incident?sysparm_limit=1`);
  assert.equal(signIns, 2, 'the next command signs in instead of reusing anonymous material');
  assert.equal(store.records.size, 0);
});

test('an MFA challenge completes before the operation and is not persisted', async t => {
  const store = memoryStore();
  const requests = [];
  let challenged = false;
  let validated = false;
  t.mock.method(globalThis, 'fetch', async request => {
    const url = new URL(request.url);
    requests.push(url.pathname);
    if (url.pathname === '/angular.do' && url.searchParams.get('sysparm_type') === 'view_form.login') {
      challenged = true;
      return new Response(JSON.stringify({ status: 'mfa_code_required' }), { status: 200, headers: { 'Set-Cookie': 'JSESSIONID=mfa; Path=/' } });
    }
    if (url.pathname === '/validate_multifactor_auth_code.do') {
      return new Response('<input name="sysparm_ck" value="csrf"><input name="sysparm_process_nonce" value="nonce">', { status: 200, headers: { 'Set-Cookie': 'mfa_step=1; Path=/' } });
    }
    if (url.pathname === '/validate_mfa_code.do') {
      validated = true;
      return new Response('', { status: 302, headers: { Location: '/home', 'Set-Cookie': 'JSESSIONID=verified; Path=/' } });
    }
    if (url.pathname === '/angular.do' && url.searchParams.get('sysparm_type') === 'get_user') {
      return new Response('', { status: 200, headers: { 'Set-Cookie': 'JSESSIONID=verified; Path=/', 'x-usertoken-response': 'mfa-token' } });
    }
    if (url.pathname === '/api/now/table/sys_user') {
      return new Response(JSON.stringify({ result: [{ user_name: 'alice' }] }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return new Response('{"ok":true}', { status: 200 });
  });
  const provider = basicProvider();
  const client = new SDKClient(base, provider, {
    sessionCache: cacheFor(store, provider),
    promptMfaCode: async () => '123456',
    canInteract: () => true,
  });
  assert.deepEqual(await client.request(`${base}/api/now/graphql`, { method: 'POST', body: '{}' }), { ok: true });
  const target = requests.indexOf('/api/now/graphql');
  assert.ok(target > requests.indexOf('/validate_mfa_code.do'), 'the operation waits for MFA verification');
  assert.ok(challenged && validated);
  assert.equal(store.records.size, 0, 'an MFA-established session is not reused by another command');
});
