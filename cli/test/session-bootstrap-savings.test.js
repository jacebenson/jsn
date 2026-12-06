import test from 'node:test';
import assert from 'node:assert/strict';
import { SDKClient } from '../src/sdk.js';

// Measured on four instances (pdi, vendor, cf3, spro2): one get_user carrying
// the access token answers 401 yet sets the session cookies and returns the
// user token, and the reads that follow work with Cookie + X-UserToken.
const base = 'https://session-savings-fixture.invalid';
const userToken = 'fixture-user-token';
const gateBody = '{"error":{"message":"User Not Authorized","detail":"Failed API level ACL Validation"},"status":"failure"}';
const aclBody = '{"error":{"message":"User Not Authorized","detail":"ACL Restricted"},"status":"failure"}';

const reply = (body, status = 200, headers = {}) => new Response(body, { status, headers });
const oauthCreds = () => ({ getCredentials: async () => ({ auth_method: 'oauth', access_token: 'fixture-access-token' }) });
const tokenCreds = () => ({ getCredentials: async () => ({ auth_method: 'token', access_token: 'fixture-supplied-token' }) });

function fixture(t, handler) {
  const requests = [];
  t.mock.method(globalThis, 'fetch', async request => {
    requests.push(request);
    return handler(request, requests);
  });
  const type = t => new URL(t.url).searchParams.get('sysparm_type');
  return {
    requests,
    signIns: () => requests.filter(r => new URL(r.url).pathname === '/angular.do' && type(r) === 'get_user'),
    tableReads: () => requests.filter(r => new URL(r.url).pathname.startsWith('/api/now/table/')),
  };
}

test('an OAuth read opens the session in one request: no seed POST and no sys_scope read', async t => {
  const f = fixture(t, request => {
    const url = new URL(request.url);
    if (url.pathname === '/angular.do') {
      return reply('', 401, {
        'Set-Cookie': 'JSESSIONID=fixture-session; Path=/',
        'x-usertoken-response': userToken,
      });
    }
    return reply('{"result":[{"sys_id":"fixture-record"}]}');
  });
  const client = new SDKClient(base, oauthCreds());
  assert.deepEqual(await client.list('sys_user'), [{ sys_id: 'fixture-record' }]);

  assert.equal(f.requests.length, 2, 'one sign-in and one table read');
  assert.equal(f.signIns().length, 1, 'exactly one get_user');
  assert.ok(f.signIns()[0].headers.get('Authorization') === 'Bearer fixture-access-token',
    'the single sign-in carries the access token');
  assert.equal(f.requests.some(r => new URL(r.url).pathname === '/api/now/table/sys_scope'), false,
    'the sys_scope bootstrap read is gone');

  const read = f.tableReads().at(-1);
  assert.equal(read.headers.get('Cookie'), 'JSESSIONID=fixture-session');
  assert.equal(read.headers.get('X-UserToken'), userToken);
  assert.equal(read.headers.get('Authorization'), null, 'the read carries no Bearer header');
});

test('an OAuth instance that answers without a token still falls back to the sys_scope sequence', async t => {
  let signInCount = 0;
  const f = fixture(t, request => {
    const url = new URL(request.url);
    if (url.pathname === '/angular.do') {
      signInCount += 1;
      return reply('', 401, {
        'Set-Cookie': 'JSESSIONID=fixture-session; Path=/',
        ...(signInCount > 1 ? { 'x-usertoken-response': userToken } : {}),
      });
    }
    if (url.pathname === '/api/now/table/sys_scope') {
      return reply('{"result":[{"sys_id":"scope"}]}', 200, { 'Set-Cookie': 'glide_user=fixture; Path=/' });
    }
    return reply('{"result":[{"sys_id":"fixture-record"}]}');
  });
  const client = new SDKClient(base, oauthCreds());
  assert.deepEqual(await client.list('sys_user'), [{ sys_id: 'fixture-record' }]);
  assert.equal(signInCount, 2, 'fallback asks for the token a second time');
  assert.ok(f.requests.some(r => new URL(r.url).pathname === '/api/now/table/sys_scope'),
    'fallback signs the session in with the authenticated read');
  const read = f.tableReads().at(-1);
  assert.equal(read.headers.get('X-UserToken'), userToken);
});

test('a supplied token keep its single-request path on a table that accepts Bearer', async t => {
  const f = fixture(t, () => reply('{"result":[{"sys_id":"fixture-record"}]}'));
  const client = new SDKClient(base, tokenCreds());
  assert.deepEqual(await client.list('sys_user'), [{ sys_id: 'fixture-record' }]);
  assert.equal(f.requests.length, 1, 'exactly one request');
  assert.equal(f.requests[0].headers.get('Authorization'), 'Bearer fixture-supplied-token');
});

test('a supplied token opens a session after the API-level gate, then stops paying for it', async t => {
  const f = fixture(t, request => {
    const url = new URL(request.url);
    if (url.pathname === '/angular.do') {
      return reply('', 401, {
        'Set-Cookie': 'JSESSIONID=token-session; Path=/',
        'x-usertoken-response': userToken,
      });
    }
    if (request.headers.get('Authorization')) return reply(gateBody, 403);
    if (request.headers.get('Cookie') === 'JSESSIONID=token-session'
      && request.headers.get('X-UserToken') === userToken) {
      return reply('{"result":[{"sys_id":"store-app"}]}');
    }
    return reply('unauthorized', 401);
  });
  const client = new SDKClient(base, tokenCreds());
  assert.deepEqual(await client.list('sys_store_app'), [{ sys_id: 'store-app' }]);
  assert.equal(f.tableReads().length, 2, 'one gated attempt and one replay');
  assert.equal(f.signIns().length, 1, 'one session bootstrap');
  assert.equal(f.signIns()[0].headers.get('Authorization'), 'Bearer fixture-supplied-token');

  // same client, same table: the session is already open
  assert.deepEqual(await client.list('sys_store_app'), [{ sys_id: 'store-app' }]);
  assert.equal(f.tableReads().length, 3, 'the later read is a single request');
  assert.equal(f.signIns().length, 1, 'no second bootstrap');
});

test('an ordinary ACL 403 is not treated as the gate and gets no session bootstrap', async t => {
  const f = fixture(t, () => reply(aclBody, 403));
  const client = new SDKClient(base, tokenCreds());
  await assert.rejects(client.list('sys_user'));
  assert.equal(f.requests.length, 1, 'no bootstrap, no replay');
  assert.equal(f.signIns().length, 0);
});

test('a mutation rejected with the gate body is never replayed and never signs in', async t => {
  const f = fixture(t, () => reply(gateBody, 403));
  const client = new SDKClient(base, tokenCreds());
  await assert.rejects(client.update('sys_store_app', 'abc', { short_description: 'x' }));
  assert.equal(f.tableReads().length, 1, 'exactly one write attempt');
  assert.equal(f.signIns().length, 0, 'a write never triggers a sign-in');
});
