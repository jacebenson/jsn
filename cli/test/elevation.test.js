import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import http from 'node:http';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import '../src/cli.js';
import { elevationRefusal, listElevation, runElevated, setElevation } from '../src/elevation.js';
import { impersonationRefusal } from '../src/impersonation.js';
import { isMutationCommand } from '../src/mutations.js';
import { needsMutationContext } from '../src/mutation-context.js';
import { SDKClient } from '../src/sdk.js';
import { createSessionCache } from '../src/auth/session-cache.js';
import { fakeKeyringEnv } from './helpers/fake-keyring.js';

const BASE = 'https://fixture.invalid';
const FORM_ID = 'b'.repeat(32);
const CREDS = { auth_method: 'basic', username: 'admin', password: 'fixture-password' };

const dialog = (roles, ck = 'ck-1') => `<html><form action="ui_page.do"><input name="sysparm_ck" value="other"></input></form>
<form action="ui_page_process.do?sys_id=${FORM_ID}" name="form.x" method="POST"><input name="sysparm_ck" id="sysparm_ck" type="hidden" value="${ck}"></input><input type="hidden" name="elevated_roles" value=""></input>
${Object.entries(roles).map(([name, on]) => `<input class="role_input checkbox" type="checkbox" name="elevated_role" id="${name}" ${on ? 'checked="checked" ' : ''}value="${name}"></input>`).join('\n')}
<input type="HIDDEN" name="sys_action" value="none"></form></html>`;

// A fixture instance behind the real SDK: every request is recorded, and the
// POST applies the submitted set the way the platform's processor does.
function fixture(t, { roles = { security_admin: false, workspace_list_admin: false }, page, post, keep = true, creds = CREDS } = {}) {
  const state = { ...roles };
  const requests = [];
  let record = keep ? undefined : null;
  let saves = 0;
  const store = {
    loadSession: () => record || null,
    saveSession: (_i, _u, _p, _m, value) => { if (!keep) return null; saves++; record = value; return 'secure'; },
    deleteSession: () => { record = null; },
  };
  const sdk = new SDKClient(BASE, { getCredentials: async () => creds }, {
    timeout: 500, sessionCache: createSessionCache({ store, instance: BASE, username: 'admin', profileName: 'p', authMethod: creds.auth_method }),
  });
  t.mock.method(globalThis, 'fetch', async input => {
    const req = input instanceof Request ? input : new Request(input);
    const url = new URL(req.url);
    const body = req.method === 'POST' ? await req.text() : '';
    const entry = { method: req.method, path: url.pathname, form: url.searchParams.get('sys_id'), body: new URLSearchParams(body),
      cookie: req.headers.get('cookie'), token: req.headers.get('x-usertoken'), authorization: req.headers.get('authorization') };
    requests.push(entry);
    if (url.pathname === '/angular.do') {
      return new Response(JSON.stringify({ status: 'success', session_token: 'user-token' }), { headers: { 'content-type': 'application/json', 'set-cookie': 'JSESSIONID=s1; Path=/' } });
    }
    if (url.pathname === '/elevated_role_dialog.do') {
      const custom = page?.(requests.filter(r => r.path === '/elevated_role_dialog.do').length, state);
      return custom || new Response(dialog(state), { headers: { 'content-type': 'text/html' } });
    }
    if (url.pathname === '/ui_page_process.do') {
      const custom = await post?.(entry, state);
      if (custom) return custom;
      const wanted = new Set((entry.body.get('elevated_roles') || '').split(','));
      for (const name of Object.keys(state)) state[name] = wanted.has(name);
      return new Response(null, { status: 302, headers: { location: `${BASE}/nav_to.do?uri=` } });
    }
    throw new Error(`Unexpected request ${req.url}`);
  });
  const posts = () => requests.filter(r => r.path === '/ui_page_process.do');
  // Another command on the same profile: it starts from the session the first one kept.
  const next = () => new SDKClient(BASE, { getCredentials: async () => creds }, {
    timeout: 500, sessionCache: createSessionCache({ store, instance: BASE, username: 'admin', profileName: 'p', authMethod: creds.auth_method }),
  });
  return { sdk, next, state, requests, posts, saves: () => saves, record: () => record };
}
const yes = async () => true;
// What the platform renders for a user with no role to elevate to: one checkbox with no name.
const noRoles = () => new Response(dialog({}).replace('<input type="HIDDEN"', '<input class="role_input checkbox" type="checkbox" name="elevated_role" id="" checked="checked" value=""><input type="HIDDEN"'));
const signIns = f => f.requests.filter(r => r.path === '/angular.do').length;

test('list reads the dialog and changes nothing', async t => {
  const f = fixture(t, { roles: { security_admin: true, workspace_list_admin: false } });
  assert.deepEqual(await listElevation(f.sdk), {
    session: 'kept',
    roles: [{ name: 'security_admin', elevated: true }, { name: 'workspace_list_admin', elevated: false }],
  });
  assert.equal(f.posts().length, 0);
});

test('list says so when no role is available, and when the session is not kept', async t => {
  assert.deepEqual(await listElevation(fixture(t, { roles: {}, keep: false }).sdk), { session: 'per_command', roles: [] });
});

test('enable sends the whole wanted set on the kept session, reads it back and renews the record', async t => {
  const f = fixture(t, { roles: { security_admin: false, workspace_list_admin: true } });
  const asked = [];
  const before = Date.now();
  const result = await setElevation(f.sdk, { enable: ['security_admin'], confirm: async names => { asked.push(names); return true; } });
  assert.deepEqual(asked, [['security_admin']], 'the prompt names only what would be turned on');
  const [post] = f.posts();
  assert.equal(f.posts().length, 1);
  assert.equal(post.form, FORM_ID);
  assert.deepEqual([...post.body], [['sysparm_ck', 'ck-1'], ['elevated_roles', 'security_admin,workspace_list_admin'], ['gsft_main_url', ''], ['sys_action', 'none']]);
  assert.equal(post.cookie, 'JSESSIONID=s1');
  assert.equal(post.token, 'user-token');
  assert.equal(post.authorization, null, 'a per-request credential would open another session');
  assert.deepEqual(result.changed, ['security_admin']);
  assert.deepEqual(result.roles, [{ name: 'security_admin', elevated: true }, { name: 'workspace_list_admin', elevated: true }]);
  assert.equal(f.saves(), 2, 'the sign-in saved once and elevation renewed it');
  assert.ok(Date.parse(result.kept_until) >= before + 600_000);
  assert.equal(f.requests.at(-1).path, '/elevated_role_dialog.do', 'the state is read back after the write');
});

test('a role changed while the prompt waits is not put back: nothing is sent', async t => {
  const f = fixture(t, { roles: { security_admin: false, workspace_list_admin: true } });
  await assert.rejects(setElevation(f.sdk, { enable: ['security_admin'], confirm: async () => { f.state.workspace_list_admin = false; return true; } }),
    error => error.code === 'usage_error' && /changed while waiting.*Nothing was sent/s.test(error.message));
  assert.equal(f.posts().length, 0);
});

test('enable a role that is already on sends nothing and asks nothing', async t => {
  const f = fixture(t, { roles: { security_admin: true } });
  const result = await setElevation(f.sdk, { enable: ['security_admin'], confirm: async () => assert.fail('asked') });
  assert.deepEqual(result.changed, []);
  assert.equal(f.posts().length, 0);
  assert.equal(f.saves(), 1, 'a run that asked nothing does not extend the elevated session');
  assert.equal(result.kept_until, undefined);
});

test('kept_until stops at the OAuth refresh that drops the session', async t => {
  const expires_at = Math.floor(Date.now() / 1000) + 400;
  const creds = { auth_method: 'oauth', access_token: 'a', refresh_token: 'r', expires_at };
  const f = fixture(t, { creds });
  f.sdk._restoreOrInitializeSession = async () => {
    f.sdk.oauthCookies = 'JSESSIONID=s1'; f.sdk.sessionUserToken = 'user-token';
    f.sdk._persistSession(creds, 'JSESSIONID=s1');
    return 'JSESSIONID=s1';
  };
  const result = await setElevation(f.sdk, { enable: ['security_admin'], confirm: yes });
  assert.equal(result.kept_until, new Date((expires_at - 300) * 1000).toISOString());
});

test('disable in a newly signed-in session says an earlier one is untouched', async t => {
  const f = fixture(t);
  assert.equal((await setElevation(f.sdk, { disable: [] })).new_session, true);
  const next = new SDKClient(BASE, f.sdk.authProvider, { timeout: 500, sessionCache: f.sdk.sessionCache });
  assert.equal((await setElevation(next, { disable: [] })).new_session, undefined);
});

test('a readback from a replaced session is not evidence', async t => {
  const f = fixture(t, { roles: { security_admin: true }, post: () => { f.sdk._sessionGeneration += 1; } });
  await assert.rejects(setElevation(f.sdk, { disable: [] }), /replaced before.*may have changed/s);
});

test('disable turns off one role or all of them, without asking', async t => {
  const one = fixture(t, { roles: { security_admin: true, workspace_list_admin: true } });
  const result = await setElevation(one.sdk, { disable: ['security_admin'] });
  assert.equal(one.posts()[0].body.get('elevated_roles'), 'workspace_list_admin');
  assert.deepEqual(result.changed, ['security_admin']);
  assert.equal(one.saves(), 1, 'turning roles off does not extend the kept session');
  assert.equal(result.kept_until, undefined);
  t.mock.restoreAll();
  const all = fixture(t, { roles: { security_admin: true, workspace_list_admin: true } });
  await setElevation(all.sdk, { disable: [] });
  assert.equal(all.posts()[0].body.get('elevated_roles'), '');
  t.mock.restoreAll();
  const none = fixture(t);
  assert.deepEqual((await setElevation(none.sdk, { disable: [] })).changed, []);
  assert.equal(none.posts().length, 0);
});

test('an unavailable role, no available role and a declined prompt send nothing', async t => {
  for (const [options, roles, expected] of [
    [{ enable: ['security_admin', 'nope'] }, undefined, /"nope".*security_admin, workspace_list_admin/],
    [{ disable: ['nope'] }, undefined, /"nope"/],
    [{ enable: ['security_admin'] }, {}, /no role this user can elevate to/i],
    [{ enable: ['security_admin'], confirm: async () => false }, undefined, /cancelled/],
  ]) {
    const f = fixture(t, { roles });
    await assert.rejects(setElevation(f.sdk, { confirm: yes, ...options }), error => error.code === 'usage_error' && expected.test(error.message));
    assert.equal(f.posts().length, 0);
    t.mock.restoreAll();
  }
});

test('a session that ends with the command is refused before anything is sent', async t => {
  for (const [name, options] of [
    ['a store that cannot save', { keep: false }],
    ['environment credentials', { creds: { ...CREDS, auth_source: 'env_basic' } }],
  ]) {
    const f = fixture(t, options);
    await assert.rejects(setElevation(f.sdk, { enable: ['security_admin'], confirm: async () => assert.fail('asked') }),
      error => error.code === 'usage_error' && /ends with the command/.test(error.message), name);
    assert.equal(f.posts().length, 0, name);
    t.mock.restoreAll();
  }
});

test('an MFA session and header-only OAuth are not kept', async t => {
  const f = fixture(t);
  await f.sdk._warmSession();
  f.sdk.sessionCache.clear(); // what an MFA sign-in leaves: cookies in this process, no record
  await assert.rejects(setElevation(f.sdk, { enable: ['security_admin'], confirm: yes }), /ends with the command/);
  assert.equal(f.posts().length, 0);
  t.mock.restoreAll();

  const previous = process.env.JSN_ALWAYS_WARM_SESSION;
  t.after(() => { if (previous === undefined) delete process.env.JSN_ALWAYS_WARM_SESSION; else process.env.JSN_ALWAYS_WARM_SESSION = previous; });
  process.env.JSN_ALWAYS_WARM_SESSION = '0';
  const oauth = fixture(t, { creds: { auth_method: 'oauth', access_token: 'a', refresh_token: 'r' } });
  oauth.sdk._restoreOrInitializeSession = async () => {
    oauth.sdk.oauthCookies = 'JSESSIONID=s1'; oauth.sdk.sessionUserToken = 'user-token';
    oauth.sdk._persistSession({ auth_method: 'oauth', access_token: 'a', refresh_token: 'r' }, 'JSESSIONID=s1');
    return 'JSESSIONID=s1';
  };
  await assert.rejects(setElevation(oauth.sdk, { enable: ['security_admin'], confirm: yes }), /ends with the command/);
  assert.equal(oauth.posts().length, 0);
});

test('a captured browser session is elevated as it is, with no kept_until', async t => {
  const f = fixture(t, { creds: { auth_method: 'gck', access_token: 'browser-token', cookies: 'JSESSIONID=browser' }, keep: false });
  const result = await setElevation(f.sdk, { enable: ['security_admin'], confirm: yes });
  assert.equal(result.session, 'browser');
  assert.equal(result.kept_until, undefined);
  assert.equal(f.posts()[0].cookie, 'JSESSIONID=browser');
  assert.equal(f.posts()[0].token, 'browser-token');
});

test('a missing, denied or malformed dialog is an error, never an empty list', async t => {
  for (const [page, expected] of [
    [() => new Response('<html>hello</html>'), /elevation dialog/],
    [() => new Response(`<form action="ui_page_process.do?sys_id=${FORM_ID}"></form>`), /elevation dialog/],
    [() => new Response(dialog({ security_admin: false }).replace('value="security_admin"', '')), /elevation dialog/],
    [() => new Response(dialog({ security_admin: false }).replace('</form></html>', '')), /elevation dialog/],
    [() => new Response(dialog({}).replace('name="elevated_roles"', 'name="other"')), /elevation dialog/],
    [() => new Response('denied', { status: 403 }), /403/],
  ]) {
    const f = fixture(t, { page });
    await assert.rejects(listElevation(f.sdk), expected);
    await assert.rejects(setElevation(f.sdk, { enable: ['security_admin'], confirm: yes }), expected);
    assert.equal(f.posts().length, 0);
    t.mock.restoreAll();
  }
});

test('a write the instance accepted but did not apply is a failure', async t => {
  const f = fixture(t, { post: () => new Response(null, { status: 302, headers: { location: `${BASE}/nav_to.do?uri=` } }) });
  await assert.rejects(setElevation(f.sdk, { enable: ['security_admin'], confirm: yes }),
    error => error.code === 'api_error' && /did not take effect/.test(error.message));
  assert.equal(f.posts().length, 1, 'never resubmitted');
});

test('a refused write is reported by status and never resubmitted', async t => {
  for (const [status, code] of [[401, 'auth_error'], [403, 'forbidden'], [500, 'api_error']]) {
    const f = fixture(t, { post: () => new Response('no', { status }) });
    await assert.rejects(setElevation(f.sdk, { enable: ['security_admin'], confirm: yes }), error => error.code === code && /may have changed/.test(error.message) === (status >= 500));
    assert.equal(f.posts().length, 1);
    t.mock.restoreAll();
  }
});

test('an unread outcome says the session may have changed', async t => {
  const lost = fixture(t, { post: () => { throw new TypeError('fetch failed'); } });
  await assert.rejects(setElevation(lost.sdk, { enable: ['security_admin'], confirm: yes }), /may have changed.*jsn elevate list/s);
  t.mock.restoreAll();
  const unread = fixture(t, { page: call => call > 2 ? new Response('oops', { status: 500 }) : null });
  await assert.rejects(setElevation(unread.sdk, { enable: ['security_admin'], confirm: yes }), /may have changed.*jsn elevate list/s);
  assert.equal(unread.posts().length, 1);
});

test('enable and disable are guarded session changes; list is a read', () => {
  assert.equal(isMutationCommand({ _: ['elevate', 'enable'] }), true);
  assert.equal(isMutationCommand({ _: ['elevate', 'disable'] }), true);
  assert.equal(isMutationCommand({ _: ['elevate', 'list'] }), false);
  assert.equal(needsMutationContext({ _: ['elevate', 'enable'] }), false, 'elevation is not captured in an update set');
  for (const sub of ['list', 'enable', 'disable']) assert.match(impersonationRefusal({ _: ['elevate', sub], impersonate: 'abel.tuter' }) || '', /would not run as that user/);
});

// The whole point is that a later process is elevated, so it is proved across processes.
const execute = promisify(execFile);
const cli = fileURLToPath(new URL('../bin/jsn.js', import.meta.url));
const credentialStore = new URL('../src/auth/credential-store.js', import.meta.url).href;
const portableKeyring = ['--import', new URL('./helpers/portable-keyring.js', import.meta.url).href];
const ipcSignal = ['--import', new URL('./helpers/ipc-signal.js', import.meta.url).href];
const cleanEnv = () => Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(SN_|SERVICENOW_|JSN_)/.test(key)));

async function instance() {
  const sessions = new Map();
  const requests = [];
  const server = http.createServer(async (request, response) => {
    const url = new URL(request.url, 'http://fixture.invalid');
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = new URLSearchParams(Buffer.concat(chunks).toString());
    const id = /JSESSIONID=(s\d+)/.exec(request.headers.cookie || '')?.[1];
    const session = sessions.get(id);
    requests.push({ method: request.method, path: url.pathname, id });
    const json = value => { response.writeHead(200, { 'content-type': 'application/json' }); response.end(JSON.stringify(value)); };
    if (url.pathname === '/angular.do') {
      const next = `s${sessions.size + 1}`;
      sessions.set(next, { security_admin: false });
      response.writeHead(200, { 'content-type': 'application/json', 'set-cookie': `JSESSIONID=${next}; Path=/`, 'x-usertoken-response': `token-${next}` });
      return response.end(JSON.stringify({ status: 'success', session_token: `token-${next}` }));
    }
    if (!session) { response.writeHead(401); return response.end('{}'); }
    if (url.pathname === '/elevated_role_dialog.do') { response.writeHead(200, { 'content-type': 'text/html' }); return response.end(dialog(session)); }
    if (url.pathname === '/ui_page_process.do') {
      session.security_admin = body.get('elevated_roles').split(',').includes('security_admin');
      response.writeHead(302, { location: '/nav_to.do?uri=' }); return response.end();
    }
    if (url.pathname === '/api/now/table/sys_user_role') return json({ result: session.security_admin ? [{ sys_id: 'a'.repeat(32), name: 'security_admin' }] : [] });
    if (url.pathname === '/api/now/table/sys_user') return json({ result: [{ sys_id: 'c'.repeat(32), user_name: 'admin', name: 'Admin' }] });
    if (url.pathname === '/api/now/table/incident') return; // a command still running when it is interrupted
    json({ result: [] });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return { server, requests, sessions, url: `http://127.0.0.1:${server.address().port}`, posts: () => requests.filter(r => r.path === '/ui_page_process.do').length };
}

async function withCLI(run, { profile = {} } = {}) {
  const fake = await instance();
  const root = fs.realpathSync(fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'jsn-elevate-')));
  try {
    const keyring = fakeKeyringEnv(root);
    fs.mkdirSync(path.join(root, 'servicenow'), { recursive: true });
    fs.writeFileSync(path.join(root, 'servicenow/config.json'), JSON.stringify({
      instance_url: fake.url, default_profile: 'fixture',
      profiles: { fixture: { instance_url: fake.url, username: 'admin', auth_method: 'basic', ...profile } },
    }));
    execFileSync(process.execPath, [...portableKeyring, '--input-type=module', '-e',
      `import { saveCredentials } from ${JSON.stringify(credentialStore)}; saveCredentials(${JSON.stringify(fake.url)}, ${JSON.stringify(CREDS)}, 'admin');`],
    { cwd: root, env: { ...cleanEnv(), HOME: root, XDG_CONFIG_HOME: root, ...keyring }, stdio: ['ignore', 'pipe', 'pipe'], timeout: 20000 });
    const env = overrides => ({ ...cleanEnv(), HOME: root, XDG_CONFIG_HOME: root, XDG_CACHE_HOME: path.join(root, 'cache'),
      JSN_NO_VERSION_CHECK: '1', JSN_NO_SKILL_CHECK: '1', JSN_NO_PROMPTS: '1', ...keyring, ...overrides });
    const jsn = async (args, overrides = {}, started = () => {}) => {
      const run = execute(process.execPath, [...portableKeyring, cli, ...args], {
        cwd: root, encoding: 'utf8', timeout: 30000, env: env(overrides),
      });
      started(run.child);
      try {
        const { stdout, stderr } = await run;
        return { code: 0, stdout, stderr };
      } catch (error) { return { code: error.code, stdout: error.stdout, stderr: error.stderr }; }
    };
    // Windows cannot deliver SIGINT to a child with child.kill(); it force-terminates
    // it. This variant carries the signal over IPC into the child's own Node signal event.
    const jsnWithSignal = (args, overrides = {}, started = () => {}) => {
      const child = spawn(process.execPath, [...ipcSignal, ...portableKeyring, cli, ...args], {
        cwd: root, env: env(overrides), stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      });
      let stdout = '', stderr = '';
      child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
      child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
      const timer = setTimeout(() => child.kill('SIGKILL'), 30000);
      const done = new Promise(resolve => {
        child.once('close', code => { clearTimeout(timer); resolve({ code, stdout, stderr }); });
      });
      started(child);
      return done;
    };
    await run({ ...fake, jsn, jsnWithSignal });
  } finally {
    fake.server.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
}
const readArgs = () => ['records', 'list', '--table', 'sys_user_role', '--query', 'name=security_admin', '--json'];
const readRole = jsn => jsn(readArgs()).then(r => JSON.parse(r.stdout).data);
const rows = data => Array.isArray(data) ? data : data.records;

test('spawned CLI: a role enabled by one command is held by the next and gone after disable', async () => {
  await withCLI(async ({ jsn, posts, requests }) => {
    assert.equal(rows(await readRole(jsn)).length, 0);
    const unconfirmed = await jsn(['elevate', 'enable', 'security_admin', '--json']);
    assert.notEqual(unconfirmed.code, 0);
    assert.match(unconfirmed.stdout + unconfirmed.stderr, /confirmation_required/);
    assert.match(unconfirmed.stdout + unconfirmed.stderr, /elevate enable security_admin/);
    assert.equal(posts(), 0, 'nothing is sent without approval');

    const enabled = await jsn(['elevate', 'enable', 'security_admin', '--yes', '--json']);
    assert.equal(enabled.code, 0, enabled.stdout + enabled.stderr);
    const { data } = JSON.parse(enabled.stdout);
    assert.deepEqual(data.changed, ['security_admin']);
    assert.ok(data.kept_until);
    assert.ok(!/ck-1|token-s1|JSESSIONID/.test(enabled.stdout), 'session secrets are never printed');
    assert.equal(rows(await readRole(jsn)).length, 1, 'a second process reads with the elevated session');
    const human = await jsn(['elevate', 'list', '--format', 'styled']);
    assert.match(human.stdout, /security_admin\s+on/);

    assert.equal((await jsn(['elevate', 'disable', '--json'])).code, 0);
    assert.equal(requests.filter(r => r.path === '/nav_to.do').length, 0, 'the redirect is not followed');
    assert.equal(rows(await readRole(jsn)).length, 0);
  });
});

test('spawned CLI: no kept session, a read-only profile, --impersonate and unknown options send nothing', async () => {
  await withCLI(async ({ jsn, posts }) => {
    const uncached = await jsn(['elevate', 'enable', 'security_admin', '--yes', '--json'], { JSN_NO_SESSION_CACHE: '1' });
    assert.notEqual(uncached.code, 0);
    assert.match(uncached.stdout + uncached.stderr, /ends with the command/);
    assert.notEqual((await jsn(['elevate', 'enable', 'security_admin', '--yes', '--impersonate', 'abel.tuter'])).code, 0);
    assert.notEqual((await jsn(['elevate', 'enable', 'security_admin', '--yes', '--bogus'])).code, 0);
    const bare = await jsn(['elevate', 'enable', '--yes', '--json']);
    assert.match(bare.stdout + bare.stderr, /usage_error/);
    const elevated = await jsn(['elevate', 'list', '--json', '--elevate', 'security_admin', '--elevate-yes']);
    assert.match(elevated.stdout, /cannot run with --elevate/);
    assert.equal(posts(), 0);
  });
  await withCLI(async ({ jsn, posts }) => {
    for (const args of [['elevate', 'enable', 'security_admin', '--yes', '--json'], [...readArgs(), '--elevate', 'security_admin', '--elevate-yes']]) {
      const refused = await jsn(args);
      assert.notEqual(refused.code, 0);
      assert.match(refused.stdout + refused.stderr, /read-only/i);
    }
    assert.equal(posts(), 0);
  }, { profile: { read_only: true } });
});

test("the platform's empty role row is a user with no role to elevate to, not some other page", async t => {
  const f = fixture(t, { page: noRoles, keep: false });
  assert.deepEqual(await listElevation(f.sdk), { session: 'per_command', roles: [] });
  await assert.rejects(setElevation(f.sdk, { enable: ['security_admin'], confirm: yes }), /no role this user can elevate to/i);
  assert.equal(f.posts().length, 0);
});

test('a kept session from before a role was granted is replaced once, so the role is offered', async t => {
  const f = fixture(t, { roles: { security_admin: false }, page: n => (n <= 2 ? noRoles() : undefined) });
  assert.deepEqual((await listElevation(f.sdk)).roles, []);
  const sdk = f.next();
  const result = await setElevation(sdk, { enable: ['security_admin'], confirm: yes });
  assert.deepEqual(result.roles, [{ name: 'security_admin', elevated: true }]);
  assert.equal(signIns(f), 2, 'the second command signed in again after its kept session offered nothing');
  assert.equal(f.posts().length, 1);
});

test('list on a kept session that offers no role signs in again once and shows a role granted since', async t => {
  const f = fixture(t, { roles: { security_admin: false }, page: n => (n <= 2 ? noRoles() : undefined) });
  await listElevation(f.sdk);
  assert.deepEqual((await listElevation(f.next())).roles, [{ name: 'security_admin', elevated: false }]);
  assert.equal(signIns(f), 2);
  assert.equal(f.posts().length, 0);
});

test('a role still missing on the new session, or a kept session holding an elevated role, sends nothing more', async t => {
  const f = fixture(t, { page: noRoles });
  await listElevation(f.sdk);
  await assert.rejects(setElevation(f.next(), { enable: ['security_admin'], confirm: yes }), /no role this user can elevate to/i);
  assert.equal(signIns(f), 2, 'one new session, not a loop');
  assert.equal(f.posts().length, 0);
  t.mock.restoreAll();
  const held = fixture(t, { roles: { workspace_list_admin: true } });
  await listElevation(held.sdk);
  await assert.rejects(setElevation(held.next(), { enable: ['security_admin'], confirm: yes }), /cannot elevate to "security_admin"/);
  assert.equal(signIns(held), 1, 'an elevated session is never dropped to look again');
  assert.equal(held.posts().length, 0);
});

// --elevate: one command holds the role, and it is off again however the command ends.
const elevateApp = (sdk, notes = []) => ({ sdk, output: { errorWriter: { write: text => notes.push(text) } }, getEffectiveInstance: () => BASE });
const acl = { _: ['acls', 'create'], elevate: 'security_admin', elevateYes: true };

test('--elevate holds the role for the command and turns it off after success, failure or SIGTERM; a role already on stays on', async t => {
  const f = fixture(t, { roles: { security_admin: false, workspace_list_admin: true } });
  const notes = [];
  const seen = [];
  await runElevated(elevateApp(f.sdk, notes), acl, async () => { seen.push(f.state.security_admin); });
  assert.deepEqual(seen, [true]);
  assert.deepEqual(f.state, { security_admin: false, workspace_list_admin: true }, 'only the role it turned on is turned off');
  assert.deepEqual(f.posts().map(post => post.body.get('elevated_roles')), ['security_admin,workspace_list_admin', 'workspace_list_admin']);
  assert.match(notes.join(''), /security_admin was elevated for this command only and is off again/);

  await assert.rejects(runElevated(elevateApp(f.sdk, notes), acl, async () => { throw new Error('ACL insert refused'); }), /ACL insert refused/);
  assert.equal(f.state.security_admin, false, 'a failed command still turns the role off');
  assert.equal(f.posts().length, 4);

  f.state.security_admin = true;
  const kept = [];
  await runElevated(elevateApp(f.sdk, kept), { ...acl, elevateYes: false }, async () => {});
  assert.equal(f.state.security_admin, true, 'what jsn elevate enable turned on is left on');
  assert.equal(f.posts().length, 4, 'and nothing is sent or asked');
  assert.match(kept.join(''), /already on when this command started/);

  // SIGTERM (a harness timeout) runs the same handler as Ctrl-C, with its own exit code.
  f.state.security_admin = false;
  let stop;
  const stopped = new Promise(resolve => { stop = resolve; });
  await runElevated(elevateApp(f.sdk), acl, () => { process.listeners('SIGTERM').at(-1)('SIGTERM'); return stopped; }, { exit: stop });
  assert.equal(await stopped, 143);
  assert.equal(f.state.security_admin, false);
  assert.equal(f.posts().length, 6, 'turned off once, not again when the command then returned');
});

test('--elevate reports a role it could not turn off, and needs approval before anything is sent', async t => {
  const stuck = fixture(t, { post: entry => entry.body.get('elevated_roles') === '' ? new Response('no', { status: 500 }) : undefined });
  await assert.rejects(runElevated(elevateApp(stuck.sdk), acl, async () => {}),
    error => /"jsn acls create" finished, but security_admin could not be turned off/.test(error.message) && /jsn elevate disable security_admin/.test(error.hint));
  t.mock.restoreAll();

  const unapproved = fixture(t);
  let ran = false;
  await assert.rejects(runElevated(elevateApp(unapproved.sdk), { ...acl, elevateYes: false }, async () => { ran = true; }),
    error => error.code === 'confirmation_required' && /--elevate-yes/.test(error.message + error.hint));
  assert.equal(ran, false);
  assert.equal(unapproved.posts().length, 0);
  t.mock.restoreAll();

  const previous = process.env.JSN_ALWAYS_WARM_SESSION;
  t.after(() => { if (previous === undefined) delete process.env.JSN_ALWAYS_WARM_SESSION; else process.env.JSN_ALWAYS_WARM_SESSION = previous; });
  for (const [creds, headerOnly] of [[{ auth_method: 'token', access_token: 't' }, ''], [{ auth_method: 'oauth', access_token: 'a', refresh_token: 'r' }, '0']]) {
    process.env.JSN_ALWAYS_WARM_SESSION = headerOnly;
    const skipped = fixture(t, { creds });
    await assert.rejects(runElevated(elevateApp(skipped.sdk), acl, async () => { ran = true; }), /do not use the session/, creds.auth_method);
    assert.equal(skipped.requests.length + Number(ran), 0, creds.auth_method);
    t.mock.restoreAll();
  }
  process.env.JSN_ALWAYS_WARM_SESSION = '';

  const perCommand = fixture(t, { keep: false });
  await runElevated(elevateApp(perCommand.sdk), acl, async () => { ran = perCommand.state.security_admin; });
  assert.equal(ran, true, 'a session that ends with the process still holds the role for its one command');
  assert.equal(perCommand.state.security_admin, false);

  for (const [argv, expected] of [
    [{ _: ['acls', 'create'], elevate: '' }, /name a role/],
    [{ _: ['acls', 'create'], elevate: 'a^ORb' }, /not a role name/],
    [{ _: ['acls', 'create'], elevate: 'security_admin', impersonate: 'abel.tuter' }, /--impersonate/],
    [{ _: ['setup'], elevate: 'security_admin' }, /local state/],
    [{ _: ['elevate', 'list'], elevate: 'security_admin' }, /session alone/],
    [{ _: ['records', 'watch'], elevate: 'security_admin' }, /session alone/],
  ]) assert.match(elevationRefusal(argv) || '', expected, argv._.join(' '));
  assert.equal(elevationRefusal({ _: ['acls', 'create'], elevate: 'security_admin,workspace_list_admin' }), null);
});

test('spawned CLI: --elevate holds the role for its command only, and Ctrl-C or a closed pipe still turns it off', async () => {
  await withCLI(async ({ jsn, jsnWithSignal, posts, requests, sessions }) => {
    const elevated = [...readArgs(), '--elevate', 'security_admin', '--elevate-yes'];
    const run = await jsn(elevated);
    assert.equal(run.code, 0, run.stdout + run.stderr);
    assert.equal(rows(JSON.parse(run.stdout).data).length, 1, 'the command read with the role on');
    assert.match(run.stderr, /security_admin was elevated for this command only and is off again/);
    assert.equal(posts(), 2);

    let child;
    const interruptArgs = ['records', 'list', '--table', 'incident', '--json', '--elevate', 'security_admin', '--elevate-yes'];
    // POSIX delivers a real SIGINT; Windows forces termination on child.kill('SIGINT'),
    // so the child receives the signal through its IPC preload instead.
    const interrupted = (process.platform === 'win32' ? jsnWithSignal : jsn)(interruptArgs, {}, started => { child = started; });
    while (!requests.some(r => r.path === '/api/now/table/incident')) await new Promise(resolve => setTimeout(resolve, 20));
    if (process.platform === 'win32') child.send({ signal: 'SIGINT' });
    else child.kill('SIGINT');
    const { code, stderr } = await interrupted;
    assert.equal(code, 130);
    assert.match(stderr, /off again/);
    // A reader that went away (| head) does not end the process before the role is off.
    const piped = await jsn(elevated, {}, started => started.stdout.destroy());
    assert.match(piped.stderr, /off again/);
    assert.ok([...sessions.values()].every(session => !session.security_admin), 'no session is left elevated');
    assert.equal(posts(), 6);
  });
});
