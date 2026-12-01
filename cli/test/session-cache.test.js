import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  SESSION_CACHE_VERSION, SESSION_CACHE_TTL_SECONDS, createSessionCache, sessionCacheable, sessionFingerprint,
} from '../src/auth/session-cache.js';
import { credKey, sessionKey } from '../src/auth/credential-store.js';
import { App } from '../src/app.js';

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

const instance = 'https://session-cache.invalid';
const basic = { auth_method: 'basic', username: 'alice', password: 'correct-horse' };
const scope = { instance, username: 'alice', profileName: 'work', authMethod: 'basic' };

test('a matching identity and credential reuse cookies and user token', () => {
  const store = memoryStore();
  const cache = createSessionCache({ store, ...scope });
  assert.equal(cache.save(basic, { cookies: 'JSESSIONID=one', userToken: 'token-one' }), 'secure');
  assert.deepEqual(cache.load(basic), { cookies: 'JSESSIONID=one', userToken: 'token-one' });
  assert.equal(store.records.size, 1);
  const record = [...store.records.values()][0];
  assert.equal(record.version, SESSION_CACHE_VERSION);
  assert.ok(record.expires_at > record.created_at * 1000);
  assert.ok(record.expires_at <= record.created_at * 1000 + SESSION_CACHE_TTL_SECONDS * 1000 + 1000);
  assert.ok(!JSON.stringify(record).includes('correct-horse'), 'the credential itself is not stored');
});

for (const [label, _change, nextScope] of [
  ['profile', {}, { ...scope, profileName: 'personal' }],
  ['username', {}, { ...scope, username: 'bob' }],
  ['instance', {}, { ...scope, instance: 'https://other.invalid' }],
  ['auth method', {}, { ...scope, authMethod: 'oauth' }],
]) {
  test(`a different ${label} never reuses another identity's session`, () => {
    const store = memoryStore();
    createSessionCache({ store, ...scope }).save(basic, { cookies: 'JSESSIONID=one', userToken: 'token-one' });
    const other = createSessionCache({ store, ...nextScope });
    assert.equal(other.load(nextScope.authMethod === 'oauth'
      ? { auth_method: 'oauth', access_token: 'other' } : basic), null);
  });
}

test('changed credential material invalidates and removes the record', () => {
  const store = memoryStore();
  const cache = createSessionCache({ store, ...scope });
  cache.save(basic, { cookies: 'JSESSIONID=one', userToken: 'token-one' });
  assert.equal(cache.load({ ...basic, password: 'new-password' }), null);
  assert.equal(store.records.size, 0, 'a stale secret must not be left behind');
});

test('an expired record is not reused', () => {
  const store = memoryStore();
  let now = 1_000_000;
  const cache = createSessionCache({ store, ...scope, now: () => now });
  cache.save(basic, { cookies: 'JSESSIONID=one', userToken: 'token-one' });
  now += SESSION_CACHE_TTL_SECONDS * 1000 - 1;
  assert.ok(cache.load(basic));
  now += 1;
  assert.equal(cache.load(basic), null);
  assert.equal(store.records.size, 0);
});

test('environment-supplied and browser-session credentials are never cached', () => {
  const store = memoryStore();
  const cache = createSessionCache({ store, ...scope });
  assert.equal(sessionCacheable({ auth_method: 'basic', auth_source: 'env_basic', username: 'a', password: 'b' }), false);
  assert.equal(sessionCacheable({ auth_method: 'oauth', auth_source: 'env_token', access_token: 't' }), false);
  assert.equal(sessionCacheable({ auth_method: 'gck', access_token: 't', cookies: 'c' }), false);
  assert.equal(sessionCacheable({ auth_method: 'token', access_token: 't' }), false);
  for (const creds of [
    { auth_method: 'basic', auth_source: 'env_basic', username: 'a', password: 'b' },
    { auth_method: 'oauth', auth_source: 'env_token', access_token: 't' },
    { auth_method: 'gck', access_token: 't', cookies: 'c' },
  ]) {
    assert.equal(cache.save(creds, { cookies: 'c', userToken: 't' }), null);
  }
  assert.equal(store.records.size, 0);
});

test('OAuth and Basic fingerprints cover the reusable credential material', () => {
  assert.notEqual(sessionFingerprint({ ...basic, password: 'one' }), sessionFingerprint({ ...basic, password: 'two' }));
  const oauth = { auth_method: 'oauth', access_token: 'access', refresh_token: 'refresh' };
  assert.notEqual(sessionFingerprint(oauth), sessionFingerprint({ ...oauth, refresh_token: 'rotated' }));
  assert.notEqual(sessionFingerprint(oauth), sessionFingerprint({ ...oauth, access_token: 'new-access' }));
});

test('distinct profiles for the same instance and username coexist and clear independently', () => {
  const store = memoryStore();
  const work = createSessionCache({ store, instance, username: 'alice', profileName: 'work', authMethod: 'basic' });
  const personal = createSessionCache({ store, instance, username: 'alice', profileName: 'personal', authMethod: 'basic' });
  work.save(basic, { cookies: 'JSESSIONID=work', userToken: 'token-work' });
  personal.save(basic, { cookies: 'JSESSIONID=personal', userToken: 'token-personal' });
  assert.equal(store.records.size, 2);
  assert.deepEqual(work.load(basic), { cookies: 'JSESSIONID=work', userToken: 'token-work' });
  assert.deepEqual(personal.load(basic), { cookies: 'JSESSIONID=personal', userToken: 'token-personal' });
  work.clear();
  assert.equal(work.load(basic), null);
  assert.deepEqual(personal.load(basic), { cookies: 'JSESSIONID=personal', userToken: 'token-personal' },
    'clearing one profile must not remove another profile session');
});

test('session keys are disjoint from every credential key namespace', () => {
  const collision = credKey(instance, 'session-alice');
  assert.equal(`session-${credKey(instance, 'alice')}`, collision, 'the old scheme collided');
  const key = sessionKey(instance, 'alice', null, null);
  assert.notEqual(key, collision);
  assert.match(key, /^jsn-session:v2:[a-f0-9]{64}$/);
  assert.ok(key.includes(':'), 'a sanitized credential key can never contain a colon');
  assert.doesNotMatch(collision, /:/);
});

test('incomplete session material is not saved', () => {
  const store = memoryStore();
  const cache = createSessionCache({ store, ...scope });
  assert.equal(cache.save(basic, { cookies: 'c' }), null);
  assert.equal(cache.save(basic, { userToken: 't' }), null);
  assert.equal(cache.save(basic, { cookies: '', userToken: 't' }), null);
});

test('credential save, refresh and logout retire the saved session', async () => {
  const { AuthManager } = await import('../src/auth.js');
  const cleared = [];
  let stored = { ...basic };
  const store = {
    load: () => (stored ? { ...stored } : null),
    save: (_instance, creds) => { stored = { ...creds }; },
    delete: () => { stored = null; },
    deleteSession: (target, user, profile, method) => cleared.push({ target, user, profile, method }),
  };
  const auth = new AuthManager({
    getUsername: () => 'alice',
    getEffectiveInstance: () => instance,
    getAuthMethod: () => 'basic',
    getProfileName: () => 'work',
  }, { credentialStore: store });
  auth.saveCredentials(instance, { ...basic, password: 'new' }, 'alice');
  assert.deepEqual(cleared, [{ target: instance, user: 'alice', profile: 'work', method: undefined }],
    'a credential change clears every method for the exact profile');
  auth.logout(instance, 'alice');
  assert.deepEqual(cleared[1], { target: instance, user: 'alice', profile: 'work', method: undefined },
    'logout clears every method for the exact profile');
});

test('non-active OAuth refresh invalidates the target profile, not the active one', async t => {
  const { AuthManager } = await import('../src/auth.js');
  const sessions = memoryStore();
  const credentials = new Map([
    ['alice', { ...basic, auth_method: 'oauth', access_token: 'active-token', refresh_token: 'active-refresh' }],
    ['bob', { auth_method: 'oauth', access_token: 'old', refresh_token: 'old-refresh', expires_at: Math.floor(Date.now() / 1000) - 1 }],
  ]);
  const store = {
    load: (_instance, user) => credentials.get(user) || null,
    save: (_instance, creds, user) => credentials.set(user, { ...creds }),
    delete: (_instance, user) => credentials.delete(user),
    loadSession: sessions.loadSession,
    saveSession: sessions.saveSession,
    deleteSession: sessions.deleteSession,
  };
  const auth = new AuthManager({
    getUsername: () => 'alice',
    getEffectiveInstance: () => instance,
    getAuthMethod: () => 'oauth',
    getProfileName: () => 'active',
  }, { credentialStore: store });
  const active = createSessionCache({ store, instance, username: 'alice', profileName: 'active', authMethod: 'oauth' });
  const target = createSessionCache({ store, instance, username: 'bob', profileName: 'target', authMethod: 'oauth' });
  const targetBasic = createSessionCache({ store, instance, username: 'bob', profileName: 'target', authMethod: 'basic' });
  active.save(credentials.get('alice'), { cookies: 'JSESSIONID=active', userToken: 'active-token' });
  targetBasic.save({ auth_method: 'basic', username: 'bob' }, { cookies: 'JSESSIONID=target-basic', userToken: 'target-basic' });
  target.save(credentials.get('bob'), { cookies: 'JSESSIONID=target', userToken: 'old' });

  t.mock.method(globalThis, 'fetch', async () => new Response(
    JSON.stringify({ access_token: 'new', refresh_token: 'new-refresh', expires_in: 3600 }),
    { status: 200, headers: { 'content-type': 'application/json' } },
  ));
  const refreshed = await auth.getCredentialsFor(instance, 'bob', {
    username: 'bob', authMethod: 'oauth', profileName: 'target',
  });
  assert.equal(refreshed.access_token, 'new');
  assert.equal(credentials.get('bob').refresh_token, 'new-refresh');
  assert.deepEqual(active.load(credentials.get('alice')), { cookies: 'JSESSIONID=active', userToken: 'active-token' },
    'the active profile session must survive a target-profile refresh');
  assert.equal(target.load(credentials.get('bob')), null, 'the refreshed target session record is cleared');
  assert.equal(sessions.records.size, 1, 'only the active profile record remains');
});

test('concurrent refresh of one shared credential across profiles is one request', async t => {
  const { AuthManager } = await import('../src/auth.js');
  const deletes = [];
  let saves = 0;
  const creds = {
    auth_method: 'oauth', username: 'bob', access_token: 'old', refresh_token: 'shared-refresh',
    expires_at: Math.floor(Date.now() / 1000) - 1,
  };
  const auth = new AuthManager({
    getUsername: () => 'alice',
    getEffectiveInstance: () => instance,
    getAuthMethod: () => 'oauth',
    getProfileName: () => 'active',
  }, {
    credentialStore: {
      load: () => ({ ...creds }),
      save: () => { saves += 1; },
      delete: () => {},
      deleteSession: (_instance, _user, profile) => deletes.push(profile),
    },
  });
  let tokenCalls = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    tokenCalls += 1;
    await new Promise(resolve => setTimeout(resolve, 20));
    return new Response(JSON.stringify({ access_token: 'new', refresh_token: 'rotated', expires_in: 3600 }), {
      status: 200, headers: { 'content-type': 'application/json' },
    });
  });
  const [a, b] = await Promise.all([
    auth.refreshToken(instance, creds, 'bob', 'profile-a'),
    auth.refreshToken(instance, creds, 'bob', 'profile-b'),
  ]);
  assert.equal(tokenCalls, 1, 'two profiles sharing one credential share one token request');
  assert.equal(a.access_token, 'new');
  assert.equal(b.access_token, 'new');
  assert.equal(saves, 1, 'the credential is saved once');
  assert.deepEqual(new Set(deletes), new Set(['profile-a', 'profile-b']),
    'every profile that joined the refresh has its session cache retired');
});

test('getSDKForProfile threads the target profile name into the auth provider', () => {
  let captured;
  const app = {
    auth: {
      createProfileProvider(_instance, options) {
        captured = options;
        return { getCredentials: async () => ({ auth_method: 'oauth', access_token: 'token' }) };
      },
    },
    _authArgv: {},
  };
  App.prototype.getSDKForProfile.call(app, instance, {
    profileName: 'target', username: 'bob', authMethod: 'oauth', profile: {},
  });
  assert.equal(captured.profileName, 'target');
  App.prototype.getSDKForProfile.call(app, instance, {
    username: 'bob', authMethod: 'oauth', profile: { name: 'from-profile' },
  });
  assert.equal(captured.profileName, null, 'a profile object has no name field; callers must pass profileName');
});

test('a method-changing credential save clears every session method for that profile', async () => {
  const { AuthManager } = await import('../src/auth.js');
  const sessions = memoryStore();
  const auth = new AuthManager({
    getUsername: () => 'alice',
    getEffectiveInstance: () => instance,
    getAuthMethod: () => 'basic',
    getProfileName: () => 'work',
  }, {
    credentialStore: {
      load: () => ({ ...basic }),
      save: () => {},
      delete: () => {},
      loadSession: sessions.loadSession,
      saveSession: sessions.saveSession,
      deleteSession: sessions.deleteSession,
    },
  });
  const work = createSessionCache({ store: auth.credentialStore, instance, username: 'alice', profileName: 'work', authMethod: 'basic' });
  const workOauth = createSessionCache({ store: auth.credentialStore, instance, username: 'alice', profileName: 'work', authMethod: 'oauth' });
  const other = createSessionCache({ store: auth.credentialStore, instance, username: 'alice', profileName: 'other', authMethod: 'basic' });
  work.save(basic, { cookies: 'JSESSIONID=basic', userToken: 'basic-token' });
  workOauth.save({ auth_method: 'oauth', access_token: 'oauth' }, { cookies: 'JSESSIONID=oauth', userToken: 'oauth-token' });
  other.save(basic, { cookies: 'JSESSIONID=other', userToken: 'other-token' });

  auth.saveCredentials(instance, { auth_method: 'gck', access_token: 'gck-token', cookies: 'JSESSIONID=gck' }, 'alice', 'work');
  assert.equal(sessions.loadSession(instance, 'alice', 'work', 'basic'), null);
  assert.equal(sessions.loadSession(instance, 'alice', 'work', 'oauth'), null);
  assert.deepEqual(other.load(basic), { cookies: 'JSESSIONID=other', userToken: 'other-token' },
    'another profile keeps its session when a method-changing save happens');
});
