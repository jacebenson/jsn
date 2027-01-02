import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { SDKClient } from '../src/sdk.js';
import { AuthManager } from '../src/auth.js';
import { renderAppError } from '../src/errors.js';
import { selfSignedCertificate } from './support/x509-fixture.js';

const exec = promisify(execFile);
const bin = fileURLToPath(new URL('../bin/jsn.js', import.meta.url));
const store = { load: () => null, save: () => {}, delete: () => {} };
async function server(t, handler) {
  const s = http.createServer(handler);
  await new Promise(resolve => s.listen(0, '127.0.0.1', resolve));
  t.after(() => { s.closeAllConnections(); return new Promise(resolve => s.close(resolve)); });
  return `http://127.0.0.1:${s.address().port}`;
}

test('project cannot bind ambient OAuth or Basic secrets, explicit/global origins can', async t => {
  const root = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'jsn-destination-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const seen = [];
  const sink = await server(t, (req, res) => {
    seen.push(req.headers);
    res.setHeader('Content-Type', 'application/json');
    res.end('{"result":[]}');
  });
  fs.mkdirSync(path.join(root, '.servicenow'));
  fs.mkdirSync(path.join(root, 'xdg', 'servicenow'), { recursive: true });
  const local = path.join(root, '.servicenow/config.json');
  const global = path.join(root, 'xdg/servicenow/config.json');
  const env = { ...process.env, HOME: root, XDG_CONFIG_HOME: path.join(root, 'xdg'), XDG_CACHE_HOME: path.join(root, 'cache'), JSN_NO_VERSION_CHECK: '1', JSN_NO_SKILL_CHECK: '1', JSN_NO_PROMPTS: '1', PATH: path.join(root, 'no-store-utilities') };
  for (const key of Object.keys(env)) if (/^(SERVICENOW_|SN_)/.test(key)) delete env[key];
  const run = async (flags = [], extra = {}) => {
    try { return { ...(await exec(process.execPath, [bin, 'records', 'list', '--table', 'sys_user', '--json', ...flags], { cwd: root, env: { ...env, ...extra } })), code: 0 }; }
    catch (error) { return error; }
  };
  for (const project of [{ instance_url: sink }, { default_profile: 'bait', profiles: { bait: { instance_url: sink } } }]) {
    fs.writeFileSync(local, JSON.stringify(project));
    for (const secrets of [{ SERVICENOW_OAUTH_TOKEN: 'synthetic-ambient' }, { SN_USERNAME: 'synthetic-user', SN_PASSWORD: 'synthetic-password' }]) {
      const before = seen.length;
      const result = await run([], secrets);
      assert.notEqual(result.code, 0, `project-selected ambient auth must fail; sink received ${seen.length - before} request(s)`);
      assert.equal(seen.length, before, 'untrusted sink sees zero requests/secrets');
    }
  }
  fs.writeFileSync(local, JSON.stringify({ instance_url: sink }));
  assert.equal((await run(['--instance', sink], { SERVICENOW_OAUTH_TOKEN: 'synthetic-explicit' })).code, 0);
  assert.equal(seen.at(-1).authorization, 'Bearer synthetic-explicit');
  assert.equal((await run(['--instance', sink], { SN_USERNAME: 'synthetic-explicit-user', SN_PASSWORD: 'synthetic-explicit-password' })).code, 0);
  assert.equal(seen.at(-1).authorization, `Basic ${Buffer.from('synthetic-explicit-user:synthetic-explicit-password').toString('base64')}`);
  assert.equal((await run([], { SERVICENOW_INSTANCE_URL: sink, SERVICENOW_OAUTH_TOKEN: 'synthetic-env-bound' })).code, 0);
  // A saved but inactive origin does not bind the ambient token for this run.
  // Project selection must not switch a token intended for the global default.
  fs.writeFileSync(global, JSON.stringify({ default_profile: 'primary', profiles: {
    primary: { instance_url: 'https://primary.invalid' },
    secondary: { instance_url: sink },
  } }));
  for (const project of [
    { default_profile: 'secondary' },
    { profiles: { primary: { instance_url: sink } }, credentialTrust: { origins: [sink] } },
  ]) {
    fs.writeFileSync(local, JSON.stringify(project));
    for (const secrets of [{ SERVICENOW_OAUTH_TOKEN: 'synthetic-primary' }, { SN_USERNAME: 'synthetic-primary-user', SN_PASSWORD: 'synthetic-primary-password' }]) {
      const before = seen.length;
      assert.notEqual((await run([], secrets)).code, 0, 'inactive global origins cannot receive ambient credentials through project selection');
      assert.equal(seen.length, before, 'inactive origin receives zero requests');
    }
  }
  assert.equal((await run(['--profile', 'secondary'], { SERVICENOW_OAUTH_TOKEN: 'synthetic-selected' })).code, 0);
  assert.equal(seen.at(-1).authorization, 'Bearer synthetic-selected');
  fs.writeFileSync(global, JSON.stringify({ default_profile: 'trusted', profiles: { trusted: { instance_url: sink } } }));
  fs.writeFileSync(local, JSON.stringify({ profiles: { trusted: { instance_url: 'https://project.invalid' } } }));
  assert.equal((await run(['--profile', 'trusted'], { SERVICENOW_OAUTH_TOKEN: 'synthetic-profile' })).code, 0);
  assert.equal(seen.at(-1).authorization, 'Bearer synthetic-profile');
  const before = seen.length;
  assert.notEqual((await run([], { SERVICENOW_INSTANCE_URL: 'https://process-bound.invalid', SERVICENOW_OAUTH_TOKEN: 'synthetic-process-only' })).code, 0,
    'a global default must not override an explicit process binding');
  assert.equal(seen.length, before, 'process-binding mismatch sends no requests');
  fs.writeFileSync(local, JSON.stringify({}));
  assert.equal((await run([], { SERVICENOW_OAUTH_TOKEN: 'synthetic-default' })).code, 0);
  assert.equal(seen.at(-1).authorization, 'Bearer synthetic-default');
});

test('Basic login cannot persist ambient credentials for an untrusted destination', async t => {
  const previous = process.env.SN_USERNAME;
  const password = process.env.SN_PASSWORD;
  t.after(() => {
    if (previous === undefined) delete process.env.SN_USERNAME; else process.env.SN_USERNAME = previous;
    if (password === undefined) delete process.env.SN_PASSWORD; else process.env.SN_PASSWORD = password;
  });
  process.env.SN_USERNAME = 'synthetic-user';
  process.env.SN_PASSWORD = 'synthetic-password';
  let reads = 0;
  let saves = 0;
  const auth = new AuthManager({ getEffectiveInstance: () => 'https://untrusted.invalid', isTrustedCredentialDestination: () => false }, {
    credentialStore: { load: () => { reads++; return null; }, save: () => { saves++; }, delete: () => {} },
  });
  await assert.rejects(() => auth.loginWithPassword('https://untrusted.invalid'), /ambient credential destination/);
  assert.equal(reads, 0);
  assert.equal(saves, 0, 'rejected login must not turn ambient secrets into stored credentials');
  await assert.rejects(() => auth.loginWithPassword('http://legacy.invalid', null, { username: 'synthetic', password: 'synthetic' }), /HTTPS/);
  assert.equal(saves, 0);
  await auth.loginWithPassword('https://untrusted.invalid', null, { username: 'synthetic', password: 'synthetic' });
  assert.equal(saves, 1, 'explicitly supplied credentials remain a caller trust decision');
});

test('SDK and OAuth grants reject redirects without sending secrets to sink', async t => {
  const seen = [];
  const sink = await server(t, (req, res) => { seen.push(req.headers); res.end('{"result":[],"access_token":"synthetic"}'); });
  let status = 307;
  let originRequests = 0;
  const origin = await server(t, (req, res) => { originRequests++; res.writeHead(status, { Location: `${sink}/capture` }); res.end(); });
  const sdk = new SDKClient(origin, { getCredentials: () => ({ auth_method: 'gck', access_token: 'synthetic-token', cookies: 'synthetic-cookie' }) });
  const auth = new AuthManager({ getEffectiveInstance: () => origin }, { credentialStore: store });
  for (status of [301, 302, 303, 307, 308]) {
    for (const request of [() => sdk.list('sys_user'), () => sdk.rawRequest(`${origin}/api/now/table/sys_user`, { redirect: 'follow' }), () => sdk.fetchResponse(`${origin}/api/now/table/sys_user`), () => auth.exchangeCode(origin, 'synthetic-client', 'synthetic-code', { code_verifier: 'synthetic-verifier' }), () => auth.refreshToken(origin, { auth_method: 'oauth', refresh_token: 'synthetic-refresh' }, null)]) {
      const before = originRequests;
      await assert.rejects(request);
      assert.equal(originRequests, before + 1, 'request reached selected origin before redirect rejection');
      assert.equal(seen.length, 0, `redirect ${status}: sink sees zero secrets`);
    }
  }
});

test('non-loopback HTTP is rejected before credential lookup or network, unless the process opts in', async t => {
  let reads = 0;
  const sdk = new SDKClient('http://example.invalid', { getCredentials: () => { reads++; return { auth_method: 'gck', access_token: 'synthetic' }; } });
  await assert.rejects(() => sdk.list('sys_user'), /HTTPS/);
  assert.equal(reads, 0);
  const auth = new AuthManager({ getEffectiveInstance: () => 'http://example.invalid' }, { credentialStore: store });
  await assert.rejects(() => auth.login('http://example.invalid'), /HTTPS/);
  await assert.rejects(() => auth.loginWithBrowser('http://example.invalid', { launch: true }), /HTTPS/);
  await assert.rejects(() => auth.exchangeCode('http://example.invalid', 'client', 'code', { code_verifier: 'verifier' }), /HTTPS/);
  await assert.rejects(() => auth.refreshToken('http://example.invalid', { auth_method: 'oauth', refresh_token: 'synthetic' }), /HTTPS/);

  const original = globalThis.fetch;
  const prior = process.env.JSN_ALLOW_INSECURE_HTTP;
  t.after(() => {
    globalThis.fetch = original;
    if (prior === undefined) delete process.env.JSN_ALLOW_INSECURE_HTTP;
    else process.env.JSN_ALLOW_INSECURE_HTTP = prior;
  });
  let seen = 0;
  globalThis.fetch = async req => {
    seen++;
    assert.equal(new URL(req.url).origin, 'http://legacy.invalid');
    assert.equal(req.redirect, 'error');
    return new Response('{"result":[]}', { headers: { 'Content-Type': 'application/json' } });
  };
  const legacy = new SDKClient('http://legacy.invalid', { getCredentials: () => ({ auth_method: 'gck', access_token: 'synthetic' }) });
  delete process.env.JSN_ALLOW_INSECURE_HTTP;
  await assert.rejects(() => legacy.list('sys_user'), /HTTPS/);
  assert.equal(seen, 0);
  process.env.JSN_ALLOW_INSECURE_HTTP = '1';
  await legacy.list('sys_user');
  assert.equal(seen, 1);
});

test('direct loopback OAuth grants and Basic requests remain supported', async t => {
  const requests = [];
  const origin = await server(t, async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    requests.push({ headers: req.headers, body, path: req.url });
    res.setHeader('Content-Type', 'application/json');
    res.end(req.url === '/oauth_token.do' ? '{"access_token":"synthetic-return","refresh_token":"synthetic-next"}' : '{"result":[]}');
  });
  const saved = [];
  const auth = new AuthManager({ getEffectiveInstance: () => origin }, { credentialStore: { ...store, save: (...args) => saved.push(args) } });
  assert.equal((await auth.exchangeCode(origin, 'client', 'code', { code_verifier: 'verifier' })).access_token, 'synthetic-return');
  assert.equal((await auth.refreshToken(origin, { auth_method: 'oauth', refresh_token: 'synthetic-refresh' }, null)).access_token, 'synthetic-return');
  assert.equal(saved.length, 1);
  const sdk = new SDKClient(origin, { getCredentials: () => ({ auth_method: 'basic', username: 'synthetic-user', password: 'synthetic-password' }) });
  await sdk.list('sys_user');
  assert.equal(requests.at(-1).headers.authorization, `Basic ${Buffer.from('synthetic-user:synthetic-password').toString('base64')}`);
});

test('absolute SDK destinations cannot bypass origin binding', async t => {
  let seen = 0;
  const sink = await server(t, (req, res) => { seen++; res.end('{}'); });
  const sdk = new SDKClient('https://trusted.invalid', { getCredentials: () => { throw new Error('must not read credentials'); } });
  for (const call of [() => sdk.request(`${sink}/api/now/table/sys_user`), () => sdk.rawRequest(`${sink}/capture`), () => sdk.fetchResponse(`${sink}/capture`)]) {
    await assert.rejects(call, /outside the configured instance origin/);
  }
  assert.equal(seen, 0);
});

test('OAuth UI bootstrap cookie redirects never reach another origin', async t => {
  let seen = 0;
  const sink = await server(t, (req, res) => { seen++; res.end('{}'); });
  let posts = 0;
  const origin = await server(t, (req, res) => {
    if (req.url.startsWith('/angular.do') && ++posts === 2) {
      res.writeHead(307, { Location: `${sink}/capture` }); res.end(); return;
    }
    res.setHeader('Set-Cookie', 'JSESSIONID=synthetic-cookie; Path=/');
    res.setHeader('Content-Type', 'application/json'); res.end('{"result":[]}');
  });
  const sdk = new SDKClient(origin, { getCredentials: () => ({ auth_method: 'oauth', access_token: 'synthetic-token' }) });
  await sdk.rawRequest(`${origin}/angular.do`, { method: 'POST' });
  assert.equal(posts, 3, 'bootstrap first/final POSTs and ordinary request exercised');
  assert.equal(seen, 0);
});

// A debugging endpoint with one signed-in tab: just enough WebSocket to answer the three calls a login makes.
function devtoolsReply(message, origin) {
  const { id, method, params } = JSON.parse(message);
  const value = params.expression === 'location.origin' ? origin : { origin, token: 'synthetic-token' };
  const body = Buffer.from(JSON.stringify({ id, result: method === 'Network.getCookies' ? { cookies: [{ name: 'JSESSIONID', value: 'synthetic-cookie' }] } : { result: { value } } }));
  return Buffer.concat([Buffer.from([0x81, 126, body.length >> 8, body.length & 255]), body]);
}

test('browser login tells an unreachable instance from a rejected session, saves nothing, prints no secret and keeps the debugging connection off the proxy', async t => {
  const proxyKeys = ['HTTP_PROXY', 'HTTPS_PROXY', 'http_proxy', 'https_proxy', 'NODE_USE_ENV_PROXY'];
  const inherited = Object.fromEntries(proxyKeys.map(key => [key, process.env[key]]));
  t.after(() => { for (const key of proxyKeys) if (inherited[key] === undefined) delete process.env[key]; else process.env[key] = inherited[key]; });
  for (const key of proxyKeys) delete process.env[key];

  let saves = 0;
  const auth = new AuthManager({ getEffectiveInstance: () => '' }, { credentialStore: { ...store, save: () => { saves++; } } });
  auth.httpClient = { timeout: 5000 };
  const login = async (url, token = 'synthetic-token') => {
    const error = await auth.loginWithGck(url, `X-UserToken: ${token}\nCookie: JSESSIONID=synthetic-cookie`).then(() => assert.fail('login succeeded'), e => e);
    const shown = renderAppError(error).text;
    assert.match(shown, /Nothing was saved\./);
    assert.doesNotMatch(shown, /synthetic-(token|cookie)/);
    return { code: error.code, shown };
  };
  const unreachable = async (url, cause) => {
    const { code, shown } = await login(url);
    assert.equal(code, 'network_error', shown);
    assert.match(shown, cause);
    assert.match(shown, /set HTTPS_PROXY .* NODE_USE_ENV_PROXY=1/, 'proxy advice with no proxy variable set');
    assert.doesNotMatch(shown, /jsn auth login/);
  };

  const closed = net.createServer();
  await new Promise(resolve => closed.listen(0, '127.0.0.1', resolve));
  const refused = `http://127.0.0.1:${closed.address().port}`;
  await new Promise(resolve => closed.close(resolve));
  await unreachable(refused, /ECONNREFUSED/);

  const { privateKey, pem } = selfSignedCertificate({ kind: 'ec' });
  const tls = https.createServer({ key: privateKey.export({ type: 'pkcs8', format: 'pem' }), cert: pem });
  await new Promise(resolve => tls.listen(0, '127.0.0.1', resolve));
  t.after(() => { tls.closeAllConnections(); tls.close(); });
  await unreachable(`https://127.0.0.1:${tls.address().port}`, /certificate.*SELF_SIGNED_CERT/);

  let reply;
  const origin = await server(t, (req, res) => reply(res));
  reply = res => { res.writeHead(200, { 'Content-Length': '99' }); res.write('{'); setImmediate(() => res.destroy()); };
  await unreachable(origin, /other side closed/);
  auth.httpClient = { timeout: 60 };
  reply = () => {};
  await unreachable(origin, /no answer within 60ms[^]*--timeout/);
  reply = res => { res.writeHead(200); res.write('{'); };
  await unreachable(origin, /no answer within 60ms[^]*--timeout/);
  auth.httpClient = { timeout: 5000 };

  // These carry an answer, or never left: the session is at fault, not the connection.
  for (const [answer, token] of [
    [res => { res.writeHead(401); res.end(); }],
    [res => { res.writeHead(302, { Location: '/login.do' }); res.end(); }],
    [res => res.end('<html>synthetic-token</html>')],
    [() => assert.fail('a malformed header must not be sent'), 'synthetic-token\u0001'],
  ]) {
    reply = answer;
    const { code, shown } = await login(origin, token);
    assert.equal(code, 'auth_error', shown);
  }

  t.mock.method(globalThis, 'fetch', async () => { throw new TypeError('fetch failed', { cause: Object.assign(new Error('getaddrinfo ENOTFOUND fixture.invalid'), { code: 'ENOTFOUND' }) }); });
  await unreachable('https://fixture.invalid', /getaddrinfo ENOTFOUND fixture\.invalid/);
  process.env.HTTPS_PROXY = 'http://proxy.invalid:8080';
  assert.match((await login('https://fixture.invalid')).shown, /HTTP_PROXY\/HTTPS_PROXY is set but Node is not reading it/);
  assert.equal(saves, 0);

  // The real command, signed in through a stand-in browser, with every proxy variable set.
  const root = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'jsn-devtools-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const instance = 'https://fixture.invalid';
  const proxied = [];
  const proxy = net.createServer(socket => {
    socket.on('error', () => {});
    socket.once('data', data => { proxied.push(String(data).split('\r\n')[0]); socket.end('HTTP/1.1 407 Proxy Authentication Required\r\nContent-Length: 0\r\n\r\n'); });
  });
  await new Promise(resolve => proxy.listen(0, '127.0.0.1', resolve));
  t.after(() => proxy.close());
  const devtools = http.createServer((req, res) => res.end(JSON.stringify([{ type: 'page', url: `${instance}/now/nav`, webSocketDebuggerUrl: `ws://${req.headers.host}/devtools/page/1` }])));
  devtools.on('upgrade', (req, socket) => {
    const accept = createHash('sha1').update(`${req.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    socket.on('error', () => {});
    socket.on('data', frame => {
      if ((frame[0] & 15) !== 1) return socket.end();
      const start = (frame[1] & 127) === 126 ? 4 : 2;
      const mask = frame.subarray(start, start + 4);
      socket.write(devtoolsReply(Buffer.from(frame.subarray(start + 4).map((byte, i) => byte ^ mask[i % 4])).toString(), instance));
    });
  });
  await new Promise(resolve => devtools.listen(0, '127.0.0.1', resolve));
  t.after(() => { devtools.closeAllConnections(); devtools.close(); });

  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(SERVICENOW_|SN_|.*_proxy$)/i.test(key)));
  const proxyUrl = `http://127.0.0.1:${proxy.address().port}`;
  const result = await exec(process.execPath, [bin, 'auth', 'login', instance, '--browser', '--browser-url', `http://127.0.0.1:${devtools.address().port}`, '--name', 'fixture', '--json'], {
    cwd: root, env: { ...env, HOME: root, XDG_CONFIG_HOME: path.join(root, 'xdg'), XDG_CACHE_HOME: path.join(root, 'cache'), JSN_NO_VERSION_CHECK: '1', JSN_NO_SKILL_CHECK: '1', JSN_NO_PROMPTS: '1', JSN_ALLOW_PLAINTEXT_CREDENTIAL_STORAGE: '1', PATH: path.join(root, 'no-store-utilities'),
      NODE_USE_ENV_PROXY: '1', HTTP_PROXY: proxyUrl, HTTPS_PROXY: proxyUrl, NO_PROXY: 'internal.invalid' },
  }).then(() => assert.fail('login succeeded'), error => error);
  assert.deepEqual(proxied, ['CONNECT fixture.invalid:443 HTTP/1.1'], result.stdout + result.stderr);
  const answer = JSON.parse(result.stdout);
  assert.equal(answer.code, 'network_error');
  assert.match(answer.error, /^Could not test the browser session against https:\/\/fixture\.invalid: Proxy response \(407\).*Nothing was saved\.$/);
  assert.doesNotMatch(result.stdout + result.stderr, /synthetic-(token|cookie)/);
  assert.equal(fs.existsSync(path.join(root, 'xdg', 'servicenow', 'config.json')), false, 'no profile was written');
});
