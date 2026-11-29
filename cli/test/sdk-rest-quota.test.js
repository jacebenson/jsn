// The shared REST client matches the platform's default 60s quota, skips the
// Table API count(*) unless a caller reads X-Total-Count, and maps HTTP 429 to
// a rate-limit error that carries Retry-After.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SDKClient } from '../src/sdk.js';
import { errAPI } from '../src/errors.js';

const BASE = 'https://example.invalid';
const rows = (total) => new Response('{"result":[]}', { status: 200, headers: total ? { 'X-Total-Count': String(total) } : {} });

function client() {
  const sdk = new SDKClient(BASE, {}, { timeout: 20 });
  sdk._setAuth = async () => {};
  return sdk;
}

test('the default client timeout matches the platform 60s quota', () => {
  // Table, Aggregate, Import Set and Attachment API transactions default to 60s.
  assert.equal(new SDKClient(BASE, {}).timeout, 60000);
});

test('ordinary list reads send sysparm_no_count; responseMetadata asks for the count', async (t) => {
  const sdk = client();
  const urls = [];
  t.mock.method(globalThis, 'fetch', async (request) => {
    urls.push(new URL(request.url));
    return rows(9);
  });

  assert.deepEqual(await sdk.list('incident', { sysparm_limit: '1' }), []);
  assert.equal(urls[0].searchParams.get('sysparm_no_count'), 'true');
  assert.equal(urls[0].searchParams.get('sysparm_exclude_reference_link'), 'true');

  const metadata = {};
  assert.deepEqual(await sdk.list('incident', { sysparm_limit: '1' }, { responseMetadata: metadata }), []);
  assert.equal(urls[1].searchParams.has('sysparm_no_count'), false);
  assert.equal(metadata.total, 9);

  // An explicit provider parameter still wins when no count is requested.
  await sdk.list('incident', { sysparm_no_count: 'false' });
  assert.equal(urls[2].searchParams.get('sysparm_no_count'), 'false');
});

test('listStrict follows the same no_count rule', async (t) => {
  const sdk = client();
  const urls = [];
  t.mock.method(globalThis, 'fetch', async (request) => {
    urls.push(new URL(request.url));
    return rows();
  });
  await sdk.listStrict('incident');
  assert.equal(urls[0].searchParams.get('sysparm_no_count'), 'true');
  await sdk.listStrict('incident', {}, { responseMetadata: {} });
  assert.equal(urls[1].searchParams.has('sysparm_no_count'), false);
});

test('429 with Retry-After is reported and a GET retries once after the wait', async (t) => {
  const sdk = client();
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (request) => {
    requests.push(request);
    return requests.length === 1
      ? new Response('slow down', { status: 429, headers: { 'Retry-After': '0' } })
      : rows(3);
  });

  const metadata = {};
  assert.deepEqual(await sdk.list('incident', {}, { responseMetadata: metadata }), []);
  assert.equal(requests.length, 2);
  assert.equal(metadata.total, 3);

  // The error itself, not just the retry, reports the instance's delay.
  const error = errAPI(429, 'slow down', { retryAfter: 12 });
  assert.equal(error.code, 'rate_limited');
  assert.equal(error.status, 429);
  assert.equal(error.retryAfter, 12);
  assert.match(error.message, /Retry after 12 seconds/);
});

test('429 without Retry-After is a rate-limit error and is not retried', async (t) => {
  const sdk = client();
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    calls += 1;
    return new Response('slow down', { status: 429 });
  });

  await assert.rejects(sdk.list('incident'), (error) => {
    assert.equal(error.code, 'rate_limited');
    assert.equal(error.status, 429);
    assert.equal(error.retryAfter, undefined);
    assert.match(error.message, /HTTP 429/);
    assert.match(error.hint, /did not send Retry-After/);
    return true;
  });
  assert.equal(calls, 1);
});

test('a rate-limited write is never replayed, even with Retry-After', async (t) => {
  const sdk = client();
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    calls += 1;
    return new Response('slow down', { status: 429, headers: { 'Retry-After': '0' } });
  });

  await assert.rejects(sdk.request(`${BASE}/api/now/table/incident`, { method: 'POST', body: '{}' }),
    (error) => error.code === 'rate_limited' && error.retryAfter === 0);
  assert.equal(calls, 1);
});

test('a Retry-After longer than the client will wait is reported instead of slept through', async (t) => {
  const sdk = client();
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    calls += 1;
    return new Response('slow down', { status: 429, headers: { 'Retry-After': '120' } });
  });

  await assert.rejects(sdk.list('incident'), (error) => error.code === 'rate_limited' && error.retryAfter === 120);
  assert.equal(calls, 1);
});
