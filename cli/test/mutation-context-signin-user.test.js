import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';
import { once } from 'node:events';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { credKey } from '../src/auth/credential-store.js';
const execute = promisify(execFile);
const cli = fileURLToPath(new URL('../bin/jsn.js', import.meta.url));
const scope = 'a'.repeat(32), set = 'b'.repeat(32), other = 'c'.repeat(32);

test('customization writes check the server user against the user the credentials sign in as', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'jsn-signin-user-'));
  const requests = [];
  let serverUser = null; // null: the instance reports whoever the request signed in as.
  const server = http.createServer(async (req, res) => {
    for await (const chunk of req) void chunk;
    const url = new URL(req.url, 'http://fixture.invalid');
    requests.push({ method: req.method, path: url.pathname });
    res.setHeader('Content-Type', 'application/json');
    const send = result => res.end(JSON.stringify({ result }));
    if (url.pathname === '/angular.do') return send({});
    if (url.pathname.endsWith('/concoursepicker/application')) return send({ current: scope });
    if (url.pathname.endsWith('/concoursepicker/updateset')) return send({ current: { sysId: set } });
    const [table, id] = url.pathname.split('/').slice(4);
    const query = url.searchParams.get('sysparm_query') || '';
    const auth = req.headers.authorization || '';
    const signedIn = auth.startsWith('Bearer ') ? 'oauth-user' : Buffer.from(auth.replace(/^Basic /, ''), 'base64').toString().split(':')[0];
    if (table === 'sys_user') return send([{ sys_id: other, user_name: serverUser ?? signedIn, name: 'Fixture' }]);
    if (table === 'sys_user_preference') return send([{ value: query.includes('apps.current_app') ? scope : set, user: other }]);
    if (table === 'sys_scope') {
      const record = { sys_id: scope, scope: 'x_fixture', name: 'Fixture App' };
      return send(id ? record : [record]);
    }
    if (table === 'sys_update_set') {
      const record = { sys_id: set, name: 'Feature', application: scope, state: 'in progress', 'application.scope': 'x_fixture' };
      return send(id ? record : [record]);
    }
    if (table === 'sys_db_object') return send(id ? { sys_id: other, name: 'sys_metadata', super_class: '' } : [{ sys_id: other, name: query.split('=')[1], super_class: other }]);
    if (table === 'sys_script') return send({ sys_id: other, name: 'fixture', sys_scope: scope });
    res.statusCode = 500; res.end('{}');
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(async () => { await new Promise(resolve => server.close(resolve)); await fs.rm(dir, { recursive: true, force: true }); });
  const instance = `http://127.0.0.1:${server.address().port}`;
  await fs.mkdir(path.join(dir, 'servicenow', 'credentials'), { recursive: true, mode: 0o700 });
  await fs.writeFile(path.join(dir, 'servicenow', 'config.json'), JSON.stringify({ default_profile: 'fixture', profiles: {
    fixture: { instance_url: instance, username: 'profile-user', auth_method: 'basic', skip_confirmations: true },
    oauth: { instance_url: instance, username: 'oauth-user', auth_method: 'oauth', skip_confirmations: true },
    token: { instance_url: instance, username: 'oauth-user', skip_confirmations: true },
  } }));
  await fs.writeFile(path.join(dir, 'servicenow', 'credentials', `${credKey(instance, 'profile-user')}.json`), JSON.stringify({ auth_method: 'basic', username: 'profile-user', password: 'fixture-password' }), { mode: 0o600 });
  await fs.writeFile(path.join(dir, 'servicenow', 'credentials', `${credKey(instance, 'oauth-user')}.json`), JSON.stringify({ auth_method: 'oauth', access_token: 'fixture-token' }), { mode: 0o600 });
  const base = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(SN_|SERVICENOW_|JSN_ALWAYS_WARM)/i.test(key)));
  Object.assign(base, { HOME: dir, XDG_CONFIG_HOME: dir, XDG_CACHE_HOME: dir, PATH: '', JSN_ALLOW_PLAINTEXT_CREDENTIAL_STORAGE: '1', JSN_NO_VERSION_CHECK: '1', JSN_NO_SKILL_CHECK: '1', JSN_NO_PROMPTS: '1' });
  const hostVar = `SN_${instance.replace(/^http:\/\//, '').replace(/[^a-zA-Z0-9]/g, '').toUpperCase()}`;
  async function jsn(args, env) {
    requests.length = 0;
    try { return { ...await execute(process.execPath, [cli, ...args], { cwd: dir, env: { ...base, ...env }, timeout: 15000 }), code: 0 }; }
    catch (error) { return error; }
  }
  // A real column keeps the write a mutation the context guard must evaluate;
  // an empty payload is now refused by the shared write-field check first.
  const run = (env, extra = []) => jsn(['records', 'create', '--table', 'sys_script', '--data', '{"name":"fixture"}', '--expect-scope', 'x_fixture', '--expect-update-set', 'Feature', '--json', ...extra], env);
  const posts = () => requests.filter(r => !['GET', 'HEAD'].includes(r.method) && r.path !== '/angular.do');

  // Environment Basic credentials win over the profile's stored ones, so the
  // instance sees the environment user; the instance-specific pair beats SN_USERNAME.
  for (const env of [
    { SN_USERNAME: 'lane-user', SN_PASSWORD: 'lane-password' },
    { SN_USERNAME: 'global-user', SN_PASSWORD: 'global-password', [`${hostVar}_USERNAME`]: 'lane-user', [`${hostVar}_PASSWORD`]: 'lane-password' },
  ]) {
    serverUser = null;
    const result = await run(env);
    assert.equal(result.code, 0, result.stdout + result.stderr);
    assert.equal(JSON.parse(result.stdout).context.mutation.user.user_name, 'lane-user');
    assert.deepEqual(posts().map(r => r.path), ['/api/now/table/sys_script']);
  }

  // A server user that is not the one the credentials name is still refused before any write.
  for (const [env, user] of [
    [{ SN_USERNAME: 'lane-user', SN_PASSWORD: 'lane-password' }, 'profile-user'],
    [{ SN_USERNAME: 'lane-user', SN_PASSWORD: 'lane-password' }, 'someone-else'],
    [{}, 'someone-else'],
  ]) {
    serverUser = user;
    const result = await run(env);
    assert.notEqual(result.code, 0, result.stdout);
    assert.match(JSON.parse(result.stdout).error, /Current user differs/, result.stdout);
    assert.deepEqual(posts(), []);
  }

  // Stored credentials still sign in as the profile's user; an OAuth profile,
  // or a supplied token, comes before environment Basic, as in getCredentialsFor().
  serverUser = null;
  for (const [env, extra, user] of [[{}, [], 'profile-user'], [{ SN_USERNAME: 'lane-user', SN_PASSWORD: 'lane-password' }, ['--profile', 'oauth'], 'oauth-user'],
    [{ SERVICENOW_OAUTH_TOKEN: 'fixture-token', SN_USERNAME: 'lane-user', SN_PASSWORD: 'lane-password' }, ['--profile', 'token'], 'oauth-user'],
  ]) {
    const result = await run(env, extra);
    assert.equal(result.code, 0, result.stdout + result.stderr);
    assert.equal(JSON.parse(result.stdout).context.mutation.user.user_name, user);
  }

  // With no intent, the refusal names the current selection and the flags for it, and writes nothing.
  const missing = await jsn(['records', 'create', '--table', 'sys_script', '--data', '{"name":"fixture"}', '--json'], { SN_USERNAME: 'lane-user', SN_PASSWORD: 'lane-password' });
  assert.equal(missing.code, 2, missing.stdout + missing.stderr);
  assert.match(JSON.parse(missing.stdout).hint, /^Current selection: scope x_fixture, update set "Feature"\. If the task intends that selection, rerun with --expect-scope x_fixture --expect-update-set Feature\. .*--force never overrides/);
  assert.deepEqual(posts(), []);

  // auth status judges the session against the same user as the write guard.
  for (const [user, code] of [[null, undefined], ['profile-user', 'account_mismatch']]) {
    serverUser = user;
    const result = await jsn(['auth', 'status', '--profile', 'fixture', '--json'], { SN_USERNAME: 'lane-user', SN_PASSWORD: 'lane-password' });
    const profile = JSON.parse(result.stdout).data.profiles.find(entry => entry.name === 'fixture');
    assert.equal(profile.diagnostics.probe.code, code, result.stdout);
    assert.equal(profile.verified, !code);
  }
});
