import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loopbackCredentialArgs, loopbackFixtureEnv } from './support/loopback-credential-fixture.mjs';

const EXEC = 'e'.repeat(32);
const pair = (value, display = value) => ({ value, display_value: display });
const SIGNED_IN = [200, '{"status":"success","session_token":"fixture-user-token"}', { 'Content-Type': 'application/json', 'Set-Cookie': 'JSESSIONID=fixture-session; Path=/' }];
// What dev485581 sends from a node that is failing: an HTML error page, here with a cookie pinning that node.
const NODE_500 = [500, '<html><body>HTTP Status 500</body></html>', { 'Content-Type': 'text/html', 'Set-Cookie': 'BIGipServerpool=failing-node; Path=/' }];
const REFUSED = [401, '{"status":"failure"}', { 'Content-Type': 'application/json' }];
const RESET = 'reset';

// Sign-in POSTs are answered from `signIns` in turn (the last repeats). Only a
// signed-in UI session reaches the Active Transactions page; Basic reaches tables
// only when `passwordOK`, as on an instance.
async function withInstance(signIns, passwordOK, body) {
  const calls = [];
  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://fixture.invalid');
    const type = url.searchParams.get('sysparm_type');
    calls.push({ method: req.method, pathname: url.pathname, type, cookie: req.headers.cookie || '' });
    const send = ([status, text, headers = {}]) => { res.writeHead(status, headers); res.end(text); };
    const session = /JSESSIONID=fixture-session/.test(req.headers.cookie || '');
    const basic = req.headers.authorization === `Basic ${Buffer.from('fixture:fixture-secret').toString('base64')}`;
    if (url.pathname === '/angular.do' && type === 'view_form.login') {
      const answer = signIns[Math.min(calls.filter(call => call.type === 'view_form.login').length - 1, signIns.length - 1)];
      return answer === RESET ? req.socket.destroy() : send(answer);
    }
    if (url.pathname === '/angular.do') return send([200, '{}', { 'Content-Type': 'application/json' }]);
    if (url.pathname === '/loading_transactions.do') return send(session ? [200, `<script>var executionID = '${EXEC}';</script>`, { 'Content-Type': 'text/html' }] : [302, '', { Location: '/login.do' }]);
    if (!session && !(passwordOK && basic)) return send([401, '{"error":{"message":"User Not Authenticated"}}', { 'Content-Type': 'application/json' }]);
    const table = url.pathname.split('/').pop();
    const result = table === 'sys_execution_tracker' ? [{ parent: pair(EXEC), name: pair('Node A'), state: pair('2') }]
      : table === 'v_cluster_transaction' ? [{ session_id: pair('S1'), user: pair('admin') }] : [{ sys_id: 'f'.repeat(32), number: pair('INC0000001') }];
    send([200, JSON.stringify({ result }), { 'Content-Type': 'application/json' }]);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'jsn-signin-retry-')));
  fs.mkdirSync(path.join(dir, 'servicenow'));
  fs.writeFileSync(path.join(dir, 'servicenow/config.json'), JSON.stringify({ default_profile: 'fixture', profiles: { fixture: { instance_url: `http://127.0.0.1:${server.address().port}`, auth_method: 'basic', read_only: true } } }));
  const env = loopbackFixtureEnv({ HOME: dir, XDG_CONFIG_HOME: dir, XDG_CACHE_HOME: dir, JSN_DATA_HOME: path.join(dir, 'data'), SN_USERNAME: 'fixture', SN_PASSWORD: 'fixture-secret', JSN_NO_VERSION_CHECK: '1', JSN_NO_SKILL_CHECK: '1', JSN_NO_HEADER: '1', JSN_NO_PROMPTS: '1' });
  const cli = fileURLToPath(new URL('../bin/jsn.js', import.meta.url));
  const run = args => promisify(execFile)(process.execPath, [...loopbackCredentialArgs, cli, ...args], { env, cwd: dir, timeout: 20000 });
  const signInCalls = () => calls.filter(call => call.type === 'view_form.login');
  try {
    await body({ run, calls, signInCalls });
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('a sign-in answered 500 once is sent again, so a command that needs the UI session succeeds, and twice is not sent a third time', async () => {
  await withInstance([NODE_500, SIGNED_IN], true, async ({ run, calls, signInCalls }) => {
    const envelope = JSON.parse((await run(['transactions', 'active', '--json'])).stdout);
    assert.equal(envelope.ok, true);
    assert.equal(envelope.data.records[0].session_id.value, 'S1');
    assert.equal(signInCalls().length, 2, 'the sign-in is sent twice');
    assert.equal(signInCalls()[1].cookie, '', 'the retry does not carry the failing node\'s cookie');
    assert.equal(calls.filter(call => call.type === 'get_user').length, 0, 'the retried sign-in proved the session');
  });

  // Answered 500 twice, it is not sent a third time; table reads still fall back to Basic.
  await withInstance([NODE_500], true, async ({ run, signInCalls }) => {
    const envelope = JSON.parse((await run(['records', 'list', '--table', 'incident', '--limit', '1', '--json'])).stdout);
    assert.equal(envelope.ok, true);
    assert.equal(signInCalls().length, 2, 'one retry, no more');
  });
});

test('a retried sign-in that loses its connection still falls back to get_user, as one 500 did on main', async () => {
  await withInstance([NODE_500, RESET], true, async ({ run, calls }) => {
    const envelope = JSON.parse((await run(['records', 'list', '--table', 'incident', '--limit', '1', '--json'])).stdout);
    assert.equal(envelope.ok, true);
    assert.deepEqual(calls.slice(0, 3).map(call => call.type), ['view_form.login', 'view_form.login', 'get_user'], 'one retry, then the get_user fallback');
  });
});

for (const [label, answer] of [
  ['a 401', REFUSED],
  ['a refused password with a 5xx status', [503, '{"status":"failure"}', { 'Content-Type': 'application/json' }]],
  ['a JSON error with a 5xx status', [500, '{}', { 'Content-Type': 'application/json' }]],
  ['a JSON reply that is not a login object with a 5xx status', [503, '[]', { 'Content-Type': 'application/json' }]],
]) {
  test(`${label} on the sign-in is sent once, and the command fails`, async () => {
    await withInstance([answer, SIGNED_IN], false, async ({ run, signInCalls }) => {
      await assert.rejects(run(['records', 'list', '--table', 'incident', '--limit', '1', '--json']));
      assert.equal(signInCalls().length, 1, 'the password is not sent to the sign-in again');
    });
  });
}
