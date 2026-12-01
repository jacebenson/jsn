import { describe, it } from 'node:test';
import assert from 'node:assert';
import { SDKClient } from '../src/sdk.js';
import { restCmd } from '../src/commands/rest.js';

function appFor(sdk) {
  const app = {
    sdk,
    getEffectiveInstance: () => 'https://dev.example.service-now.com',
    ok: (data, opts) => { app.result = { data, opts }; },
  };
  return app;
}

function makeClient() {
  const authProvider = {
    async getCredentials() {
      return { auth_method: 'token', access_token: 'test-token' };
    },
  };
  return new SDKClient('https://dev.example.service-now.com', authProvider);
}

async function withMockFetch(handler, fn) {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = handler;
  try {
    return await fn();
  } finally {
    globalThis.fetch = originalFetch;
  }
}

describe('raw REST command', () => {
  it('uses rawRequest and preserves XML text when --raw is set', async () => {
    let called;
    const app = appFor({
      rawRequest: async (url, options) => {
        called = { url, options };
        return '<?xml version="1.0"?><stats><value>1</value></stats>';
      },
      request: async () => { throw new Error('JSON request should not run'); },
    });
    const command = restCmd((fn) => fn);
    await command.handler({ app, endpoint: 'xmlstats.do', raw: true, method: 'GET' }, app);

    assert.strictEqual(called.url, 'https://dev.example.service-now.com/xmlstats.do');
    assert.strictEqual(called.options.method, 'GET');
    assert.strictEqual(app.result.data, '<?xml version="1.0"?><stats><value>1</value></stats>');
  });

  for (const method of ['POST', 'PUT', 'PATCH']) {
    for (const raw of [false, true]) {
      it(`sends Content-Type: application/json for ${method} with --data (raw=${raw})`, async () => {
        const seen = [];
        await withMockFetch(async (req) => {
          seen.push({
            method: req.method,
            contentType: req.headers.get('content-type'),
            body: await req.text(),
          });
          return new Response(raw ? 'ok-text' : '{"result":{"ok":true}}', {
            status: 200,
            headers: { 'Content-Type': raw ? 'text/plain' : 'application/json' },
          });
        }, async () => {
          const app = appFor(makeClient());
          const command = restCmd((fn) => fn);
          await command.handler(
            { endpoint: 'api/now/table/incident', method, data: '{"short_description":"test"}', raw },
            app,
          );
          assert.strictEqual(seen.length, 1);
          assert.strictEqual(seen[0].method, method);
          assert.strictEqual(seen[0].contentType, 'application/json');
          assert.strictEqual(seen[0].body, '{"short_description":"test"}');
          assert.deepStrictEqual(app.result.data, raw ? 'ok-text' : { result: { ok: true } });
        });
      });
    }
  }

  it('sends no Content-Type for GET and returns body as text with --raw', async () => {
    const seen = [];
    await withMockFetch(async (req) => {
      seen.push({
        method: req.method,
        contentType: req.headers.get('content-type'),
      });
      return new Response('<xml>hello</xml>', { status: 200, headers: { 'Content-Type': 'text/xml' } });
    }, async () => {
      const app = appFor(makeClient());
      const command = restCmd((fn) => fn);
      await command.handler({ endpoint: 'api/now/table/incident', method: 'GET', raw: true }, app);
      assert.strictEqual(seen.length, 1);
      assert.strictEqual(seen[0].method, 'GET');
      assert.strictEqual(seen[0].contentType, null);
      assert.strictEqual(app.result.data, '<xml>hello</xml>');
    });
  });

  it('preserves application/x-www-form-urlencoded fallback for direct rawRequest callers', async () => {
    const seen = [];
    await withMockFetch(async (req) => {
      seen.push({
        method: req.method,
        contentType: req.headers.get('content-type'),
        body: await req.text(),
      });
      return new Response('submitted', { status: 200 });
    }, async () => {
      const client = makeClient();
      const body = await client.rawRequest('https://dev.example.service-now.com/api/now/table/incident', {
        method: 'POST',
        body: 'a=1&b=2',
      });
      assert.strictEqual(seen.length, 1);
      assert.strictEqual(seen[0].contentType, 'application/x-www-form-urlencoded');
      assert.strictEqual(seen[0].body, 'a=1&b=2');
      assert.strictEqual(body, 'submitted');
    });
  });
});
