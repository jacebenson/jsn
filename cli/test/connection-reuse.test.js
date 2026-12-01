import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { SDKClient } from '../src/sdk.js';

// Real sockets: what is under test is whether fetch opens another one.
async function instance(t, handler) {
  let connections = 0;
  const paths = [];
  const server = http.createServer((req, res) => {
    paths.push(new URL(req.url, 'http://127.0.0.1').pathname);
    req.resume().on('end', () => setTimeout(() => handler(req, res), 5));
  });
  server.keepAliveTimeout = 60_000;
  server.on('connection', () => { connections += 1; });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  return { base: `http://127.0.0.1:${server.address().port}`, paths, connections: () => connections };
}

const rows = res => res.end('{"result":[{"sys_id":"fixture-record"}]}');

test('a Basic sign-in and the reads after it share one connection', async t => {
  const host = await instance(t, (req, res) => {
    if (!req.url.startsWith('/angular.do')) return rows(res);
    res.setHeader('Set-Cookie', 'JSESSIONID=fixture-session; Path=/');
    res.setHeader('x-usertoken-response', 'fixture-user-token');
    res.setHeader('Content-Type', 'application/json');
    res.end('{"status":"success"}');
  });
  const client = new SDKClient(host.base, {
    getCredentials: async () => ({ auth_method: 'basic', username: 'fixture-user', password: 'fixture-password' }),
  });
  for (let i = 0; i < 4; i += 1) await client.list('incident');
  assert.equal(host.paths.filter(p => p === '/angular.do').length, 1, 'one sign-in');
  assert.equal(host.paths.filter(p => p.startsWith('/api/now/table/')).length, 4);
  assert.equal(host.connections(), 1);
});

test('requests started together still run in parallel', async t => {
  // Nothing is answered until the third request arrives, so a serialised client times out.
  const held = [];
  const host = await instance(t, (req, res) => {
    if (held.push(res) === 3) held.forEach(rows);
  });
  const client = new SDKClient(host.base, { getCredentials: async () => ({ auth_method: 'gck', access_token: 'fixture', cookies: 'JSESSIONID=fixture' }) }, { timeout: 5000 });
  await Promise.all([1, 2, 3].map(() => client.list('incident')));
  assert.equal(held.length, 3);
});

test('a 500 error page is retried after 200 ms; a gateway status keeps the 1 second wait', async t => {
  const wait = globalThis.setTimeout;
  const html = '<!doctype html><html><body>error</body></html>';
  for (const [status, expected] of [[500, 200], [502, 1000], [503, 1000], [504, 1000]]) {
    let calls = 0;
    const host = await instance(t, (req, res) => {
      calls += 1;
      if (calls > 1) return rows(res);
      res.writeHead(status, { 'Content-Type': 'text/html' });
      res.end(html);
    });
    const client = new SDKClient(host.base, { getCredentials: async () => ({ auth_method: 'gck', access_token: 'fixture', cookies: 'JSESSIONID=fixture' }) }, { timeout: 5000 });
    const waits = [];
    const timers = t.mock.method(globalThis, 'setTimeout', (fn, ms, ...args) => {
      if (ms === 200 || ms === 1000) waits.push(ms);
      return wait(fn, ms === 200 || ms === 1000 ? 0 : ms, ...args);
    });
    await client.list('incident');
    timers.mock.restore();
    assert.deepEqual(waits, [expected], `HTTP ${status}`);
    assert.equal(calls, 2);
  }
});
