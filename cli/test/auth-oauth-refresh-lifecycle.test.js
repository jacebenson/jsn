import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { AuthManager } from '../src/auth.js';

async function tokenServer(handler) {
  const calls = [];
  const server = http.createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const form = new URLSearchParams(Buffer.concat(chunks).toString());
    calls.push(form);
    const result = handler(form, calls.length);
    response.writeHead(result.status || 200, { 'content-type': result.html ? 'text/html' : 'application/json' });
    response.end(result.html ?? JSON.stringify(result.body));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return { server, calls, instance: `http://127.0.0.1:${server.address().port}` };
}

function manager(instance, stored) {
  const saves = [];
  const auth = new AuthManager({
    getUsername: () => 'alice',
    getEffectiveInstance: () => instance,
    getAuthMethod: () => 'oauth',
  }, {
    credentialStore: {
      load: () => (stored ? { ...stored } : null),
      save: (target, creds, username) => { stored = { ...creds }; saves.push({ target, creds: { ...creds }, username }); },
      delete: () => {},
    },
  });
  return { auth, saves };
}

test('an expired access token refreshes automatically and persists a rotated refresh token', async () => {
  const { server, calls, instance } = await tokenServer(() => ({
    body: { access_token: 'new-access', refresh_token: 'rotated-refresh', expires_in: 3600 },
  }));
  try {
    const now = Math.floor(Date.now() / 1000);
    const { auth, saves } = manager(instance, {
      auth_method: 'oauth', access_token: 'old-access', refresh_token: 'old-refresh', expires_at: now - 10,
    });
    const resolved = await auth.getCredentialsFor(instance, 'alice', { authMethod: 'oauth' });
    assert.equal(resolved.access_token, 'new-access');
    assert.equal(resolved.refresh_token, 'rotated-refresh');
    assert.ok(resolved.expires_at > now + 3000);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].get('grant_type'), 'refresh_token');
    assert.equal(calls[0].get('refresh_token'), 'old-refresh');
    assert.equal(saves.length, 1);
    assert.deepEqual(saves[0].username, 'alice');
    assert.deepEqual(saves[0].creds.refresh_token, 'rotated-refresh');

    // The refreshed token is fresh; a second command must not refresh again.
    const again = await auth.getCredentialsFor(instance, 'alice', { authMethod: 'oauth' });
    assert.equal(again.access_token, 'new-access');
    assert.equal(calls.length, 1);
  } finally { server.close(); }
});

test('a refresh response that omits refresh_token keeps the existing token usable', async () => {
  const { server, calls, instance } = await tokenServer(() => ({
    body: { access_token: 'new-access', expires_in: 3600 },
  }));
  try {
    const { auth, saves } = manager(instance, {
      auth_method: 'oauth', access_token: 'old-access', refresh_token: 'still-good', expires_at: Math.floor(Date.now() / 1000) - 1,
    });
    await auth.getCredentialsFor(instance, 'alice', { authMethod: 'oauth' });
    assert.equal(calls.length, 1);
    assert.equal(saves[0].creds.refresh_token, 'still-good', 'the profile is not stranded without a refresh token');
  } finally { server.close(); }
});

test('refresh within the five-minute window is automatic; a later expiry is not', async () => {
  const { server, calls, instance } = await tokenServer(() => ({
    body: { access_token: 'new-access', refresh_token: 'new-refresh', expires_in: 3600 },
  }));
  try {
    const now = Math.floor(Date.now() / 1000);
    const { auth } = manager(instance, {
      auth_method: 'oauth', access_token: 'old-access', refresh_token: 'old-refresh', expires_at: now + 200,
    });
    await auth.getCredentialsFor(instance, 'alice', { authMethod: 'oauth' });
    assert.equal(calls.length, 1, 'less than five minutes remaining refreshes');
  } finally { server.close(); }

  const second = await tokenServer(() => ({ body: { access_token: 'new-access', expires_in: 3600 } }));
  try {
    const now = Math.floor(Date.now() / 1000);
    const { auth } = manager(second.instance, {
      auth_method: 'oauth', access_token: 'old-access', refresh_token: 'old-refresh', expires_at: now + 400,
    });
    const resolved = await auth.getCredentialsFor(second.instance, 'alice', { authMethod: 'oauth' });
    assert.equal(resolved.access_token, 'old-access');
    assert.equal(second.calls.length, 0, 'a token outside the refresh window is used as-is');
  } finally { second.server.close(); }
});

test('a rejected refresh is clear, secret-free, and persists nothing', async () => {
  const { server, calls, instance } = await tokenServer(() => ({
    status: 400,
    body: { error: 'invalid_grant', error_description: 'provider detail that must not be echoed' },
  }));
  try {
    const { auth, saves } = manager(instance, {
      auth_method: 'oauth', access_token: 'old-access', refresh_token: 'expired-refresh', expires_at: Math.floor(Date.now() / 1000) - 1,
    });
    await assert.rejects(
      auth.getCredentialsFor(instance, 'alice', { authMethod: 'oauth' }),
      error => {
        assert.equal(error.code, 'auth_error');
        assert.match(error.message, /Token refresh failed \(status 400 \(invalid_grant\)\)/);
        assert.match(error.message, /jsn auth login/);
        assert.doesNotMatch(error.message, /provider detail/);
        assert.doesNotMatch(error.message, /expired-refresh/);
        return true;
      },
    );
    assert.equal(calls.length, 1);
    assert.equal(saves.length, 0, 'a failed refresh does not overwrite usable credentials');
  } finally { server.close(); }
});

test('a refresh response with no access token is rejected instead of saved', async () => {
  const { server, instance } = await tokenServer(() => ({ body: { refresh_token: 'rotated', expires_in: 3600 } }));
  try {
    const { auth, saves } = manager(instance, {
      auth_method: 'oauth', access_token: 'old-access', refresh_token: 'old-refresh', expires_at: Math.floor(Date.now() / 1000) - 1,
    });
    await assert.rejects(auth.getCredentialsFor(instance, 'alice', { authMethod: 'oauth' }), /returned no access token/);
    assert.equal(saves.length, 0);
  } finally { server.close(); }
});

test('a web page in place of the token reply says the instance is asleep, not to sign in again', async () => {
  const { server, calls, instance } = await tokenServer(() => ({
    html: '<!DOCTYPE html><html><head><title>Instance Hibernating page</title></head><body>Your instance is hibernating</body></html>',
  }));
  try {
    const { auth, saves } = manager(instance, {
      auth_method: 'oauth', access_token: 'old-access', refresh_token: 'old-refresh', expires_at: Math.floor(Date.now() / 1000) - 1,
    });
    await assert.rejects(
      auth.getCredentialsFor(instance, 'alice', { authMethod: 'oauth' }),
      error => {
        assert.equal(error.code, 'api_error');
        assert.equal(error.message, 'The instance answered with a web page, not JSON (HTTP 200): it is hibernating.');
        assert.match(error.hint, /developer\.servicenow\.com/);
        assert.doesNotMatch(`${error.message} ${error.hint}`, /jsn auth login/);
        return true;
      },
    );
    assert.equal(calls.length, 1);
    assert.equal(saves.length, 0, 'the stored refresh token is kept for when the instance wakes');
  } finally { server.close(); }
});
