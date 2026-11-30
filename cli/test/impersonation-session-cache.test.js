import { test } from 'node:test';
import assert from 'node:assert/strict';
import { impersonationInterrupt, runImpersonated } from '../src/impersonation.js';

test('impersonation retires the real session cache even when cleanup fails', async t => {
  let invalidated = 0;
  const cleared = [];
  const real = {
    baseURL: 'https://impersonation.invalid',
    timeout: 100,
    domain: '',
    includeReferenceLinks: false,
    sessionUserToken: 'real-token',
    authProvider: {
      getCredentials: async () => ({ auth_method: 'basic', username: 'alice', password: 'password' }),
    },
    async _warmSession() { return 'JSESSIONID=real'; },
    sessionCache: { clear() { cleared.push('real'); } },
    _invalidateSession() { invalidated += 1; this.sessionCache.clear(); },
  };
  const app = { sdk: real };
  t.mock.method(globalThis, 'fetch', async () => new Response('{}', { status: 500 }));
  const warning = t.mock.method(process.stderr, 'write', () => true);
  try {
    await assert.rejects(runImpersonated(app, 'bob', async () => {
      assert.fail('the command must not run when the impersonation session cannot be read');
    }));
  } finally {
    warning.mock.restore();
  }
  assert.equal(invalidated, 1, 'the real SDK session is invalidated on the failure path');
  assert.deepEqual(cleared, ['real'], 'the persistent cache clear is reached through invalidation');
  assert.equal(app.sdk, real, 'the real SDK is restored');
});

test('SIGINT retires the real session cache before process.exit, even when end fails', async t => {
  const order = [];
  const warning = t.mock.method(process.stderr, 'write', () => true);
  t.after(() => warning.mock.restore());
  const handler = impersonationInterrupt({
    end: async () => { order.push('end'); throw new Error('logout failed'); },
    retire: () => order.push('retire'),
    exit: code => order.push(`exit:${code}`),
  });
  await handler();
  assert.deepEqual(order, ['end', 'retire', 'exit:130'],
    'cleanup must run before exit, and an end() rejection must not skip it');
});
