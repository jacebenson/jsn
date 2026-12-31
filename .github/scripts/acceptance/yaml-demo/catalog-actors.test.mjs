import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { withCatalogActors } from './catalog-actors.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const catalogActors = join(here, 'catalog-actors.mjs');
const fakeCli = join(here, 'test-fixtures', 'catalog-jsn.mjs');
const expectedRoles = {
  requester: ['snc_basic_auth_api_access'],
  approver: ['snc_basic_auth_api_access'],
  fulfiller: ['snc_basic_auth_api_access', 'sn_request_write'],
};

function setup(t, extraEnv = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'jsn-catalog-actors-test-'));
  const env = {
    JSN_CATALOG_STATE: join(dir, 'state.json'),
    JSN_CATALOG_LOG: join(dir, 'calls.jsonl'),
    JSN_CATALOG_SECRET_FILE: join(dir, 'secrets.txt'),
    ...extraEnv,
  };
  const previous = {};
  for (const [key, value] of Object.entries(env)) {
    previous[key] = process.env[key];
    process.env[key] = value;
  }
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(dir, { recursive: true, force: true });
  });
  const calls = () => existsSync(env.JSN_CATALOG_LOG)
    ? readFileSync(env.JSN_CATALOG_LOG, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line).args)
    : [];
  const secrets = () => existsSync(env.JSN_CATALOG_SECRET_FILE)
    ? readFileSync(env.JSN_CATALOG_SECRET_FILE, 'utf8').trim().split('\n').filter(Boolean)
    : [];
  return { dir, env, calls, secrets };
}

test('provisioning keeps human actors without direct WSAO override and reads back identity and role evidence before login', async t => {
  const { env, calls, secrets } = setup(t, { JSN_CATALOG_GATE_FAILURES: '1' });
  const waits = [];
  let context = null, callbackRan = false;
  const result = await withCatalogActors({
    cli: fakeCli,
    profile: 'selected',
    expectInstance: 'https://dev.example.com',
    expectUser: 'admin',
    runName: 'catalog-test',
    waitForActorAuth: async ms => { waits.push(ms); },
  }, async ctx => {
    callbackRan = true;
    context = ctx;
    assert.ok(existsSync(ctx.actorsFile));
    return { callback: 'complete' };
  });

  assert.equal(callbackRan, true);
  assert.deepEqual(result, { callback: 'complete' });
  assert.equal(context.evidence.provisioning.callback_started, true);
  assert.equal(context.evidence.cleanup.ok, true);
  assert.deepEqual(context.evidence.cleanup.errors, []);
  assert.equal(context.evidence.cleanup.temp_removed, true);
  assert.equal(existsSync(context.actorsFile), false);

  const logged = calls();
  const creates = logged.filter(args => args.includes('users') && args.includes('create'));
  assert.deepEqual(waits, [2000]);
  assert.equal(logged.filter(args => args.includes('auth') && args.includes('login')
    && String(args[args.indexOf('--name') + 1]).startsWith('actor-fulfiller-')).length, 2);
  assert.equal(creates.length, 3);
  for (const args of creates) {
    assert.ok(args.includes('identity_type=human'), `create missing human identity: ${args.join(' ')}`);
    assert.equal(args.some(arg => String(arg).startsWith('web_service_access_only')), false,
      `create must not directly override WSAO: ${args.join(' ')}`);
  }

  const roleAdds = logged.filter(args => args.includes('userroles') && args.includes('add'));
  const addedByRole = roleAdds.map(args => args[args.indexOf('--role') + 1]);
  assert.deepEqual(addedByRole, [
    'snc_basic_auth_api_access',
    'snc_basic_auth_api_access',
    'snc_basic_auth_api_access',
    'sn_request_write',
  ]);
  assert.equal(new Set(roleAdds.map(args => args[args.indexOf('--user') + 1])).size, 3);

  for (const [actorIndex, symbol] of ['requester', 'approver', 'fulfiller'].entries()) {
    const loginIndex = logged.findIndex(args => args.includes('auth') && args.includes('login')
      && String(args[args.indexOf('--name') + 1]).startsWith(`actor-${symbol}-`));
    assert.ok(loginIndex > 0, `missing login for ${symbol}`);
    const identityIndices = logged.flatMap((args, index) => args.includes('records') && args.includes('list')
      && args.includes('--display-values') && args.includes('user_name,active,identity_type,web_service_access_only') ? [index] : []);
    const identityIndex = identityIndices[actorIndex] ?? -1;
    const directIndex = logged.findIndex(args => args.includes('users') && args.includes('roles')
      && String(args[args.indexOf('roles') + 1]).startsWith(`${symbol}.`) && !args.includes('--why'));
    const effectiveIndex = logged.findIndex(args => args.includes('users') && args.includes('roles')
      && String(args[args.indexOf('roles') + 1]).startsWith(`${symbol}.`) && args.includes('--why'));
    assert.ok(identityIndex >= 0 && identityIndex < loginIndex, `${symbol} identity readback must precede login`);
    assert.ok(directIndex >= 0 && directIndex < loginIndex, `${symbol} direct role readback must precede login`);
    assert.ok(effectiveIndex >= 0 && effectiveIndex < loginIndex, `${symbol} effective role readback must precede login`);
  }

  const actors = context.evidence.provisioning.actors;
  assert.deepEqual(actors.map(actor => actor.symbol), ['requester', 'approver', 'fulfiller']);
  for (const actor of actors) {
    assert.equal(actor.stage, 'profile_verified');
    assert.equal(actor.basic_profile_verified, true);
    assert.deepEqual(actor.roles, expectedRoles[actor.symbol]);
    assert.deepEqual(actor.granted_roles, expectedRoles[actor.symbol]);
    assert.equal(actor.identity_readback.user_name, actor.user_name);
    assert.equal(actor.identity_readback.active, 'true');
    assert.equal(actor.identity_readback.identity_type, 'human');
    assert.equal(actor.identity_readback.web_service_access_only, 'false');
    assert.ok(actor.role_readback.direct.some(row => row.inherited === 'false' && row.state === 'active'));
    assert.deepEqual(actor.role_readback.effective.map(row => row.name).sort(), [...expectedRoles[actor.symbol]].sort());
  }

  const state = JSON.parse(readFileSync(env.JSN_CATALOG_STATE, 'utf8'));
  assert.deepEqual(state.users, {});
  assert.deepEqual(state.roles, []);
  const passwords = secrets();
  assert.equal(passwords.length, 3);
  const output = JSON.stringify({ result, evidence: context.evidence });
  for (const password of passwords) {
    assert.equal(output.includes(password), false, 'structured evidence/result leaked a generated password');
    assert.equal(readFileSync(env.JSN_CATALOG_LOG, 'utf8').includes(password), false, 'call log leaked a generated password');
  }
});

test('persistent API gate denial exhausts bounded readiness waits and cleans up without starting the scenario', async t => {
  const { env, calls } = setup(t, { JSN_CATALOG_GATE_FAILURES: '99' });
  const waits = [];
  let callbackRan = false;
  let thrown;
  try {
    await withCatalogActors({
      cli: fakeCli, profile: 'selected', expectInstance: 'https://dev.example.com',
      waitForActorAuth: async ms => { waits.push(ms); },
    }, async () => { callbackRan = true; });
  } catch (error) { thrown = error; }
  assert.match(thrown?.message || '', /Failed API level ACL Validation/);
  assert.deepEqual(waits, [2000, 4000, 8000, 16000]);
  assert.equal(callbackRan, false);
  assert.equal(thrown.catalogActorEvidence.cleanup.ok, true);
  const logins = calls().filter(args => args.includes('auth') && args.includes('login')
    && String(args[args.indexOf('--name') + 1]).startsWith('actor-fulfiller-'));
  assert.equal(logins.length, 5);
  const state = JSON.parse(readFileSync(env.JSN_CATALOG_STATE, 'utf8'));
  assert.deepEqual(state.users, {});
  assert.deepEqual(state.roles, []);
  assert.equal(Object.keys(state.profiles).some(name => name.startsWith('actor-fulfiller-')), false);
});

test('readback mismatch fails clearly before login and still cleans up', async t => {
  const { env, calls } = setup(t, { JSN_CATALOG_RETURN_WSAO: 'true' });
  let callbackRan = false;
  let thrown = null;
  try {
    await withCatalogActors({
      cli: fakeCli,
      profile: 'selected',
      expectInstance: 'https://dev.example.com',
      expectUser: 'admin',
    }, async () => { callbackRan = true; });
  } catch (error) { thrown = error; }
  assert.ok(thrown);
  assert.match(thrown.message, /requester provisioning readback mismatch: .*web_service_access_only=true != false/);
  assert.equal(callbackRan, false);
  assert.equal(thrown.catalogActorEvidence.provisioning.callback_started, false);
  assert.equal(thrown.catalogActorEvidence.cleanup.ok, true);
  assert.equal(calls().some(args => args.includes('auth') && args.includes('login')), false, 'login must not start after mismatch');
  const state = JSON.parse(readFileSync(env.JSN_CATALOG_STATE, 'utf8'));
  assert.deepEqual(state.users, {});
  assert.deepEqual(state.roles, []);
});

test('provisioning failure before callback retains allowlisted cleanup evidence and never prints the password', t => {
  const { dir, env, calls, secrets } = setup(t, { JSN_CATALOG_FAIL: 'auth_login:approver' });
  const reportPath = join(dir, 'report.json');
  const result = spawnSync(process.execPath, [
    catalogActors,
    '--profile', 'selected',
    '--expect-instance', 'https://dev.example.com',
    '--expect-user', 'admin',
    '--report', reportPath,
  ], {
    encoding: 'utf8',
    timeout: 20000,
    env: { ...process.env, ...env, JSN_YAML_DEMO_CLI: fakeCli },
  });

  assert.equal(result.status, 1, result.stderr || result.stdout);
  assert.equal(result.stderr, '');
  const summary = JSON.parse(result.stdout);
  assert.equal(summary.ok, false);
  assert.match(summary.error, /fixture login rejected leaked password \[redacted\]/);
  assert.equal(summary.actor_provisioning.preflight_ok, true);
  assert.equal(summary.actor_provisioning.callback_started, false);
  assert.deepEqual(summary.actor_provisioning.actors.map(actor => actor.symbol), ['requester', 'approver']);
  const requester = summary.actor_provisioning.actors[0];
  const approver = summary.actor_provisioning.actors[1];
  assert.equal(requester.stage, 'profile_verified');
  assert.equal(approver.stage, 'password_set');
  assert.equal(approver.identity_readback.identity_type, 'human');
  assert.equal(approver.identity_readback.web_service_access_only, 'false');
  assert.ok(approver.role_readback.direct.length > 0);
  assert.ok(approver.role_readback.effective.length > 0);
  assert.equal(summary.actor_cleanup.ok, true);
  assert.deepEqual(summary.actor_cleanup.errors, []);
  assert.equal(summary.actor_cleanup.temp_removed, true);

  const report = JSON.parse(readFileSync(reportPath, 'utf8'));
  assert.deepEqual(report, summary);
  const state = JSON.parse(readFileSync(env.JSN_CATALOG_STATE, 'utf8'));
  assert.deepEqual(state.users, {});
  assert.deepEqual(state.roles, []);
  const logged = calls();
  assert.equal(logged.filter(args => args.includes('users') && args.includes('delete')).length, 2);
  assert.ok(logged.some(args => args.includes('records') && args.includes('list')
    && args.some(arg => String(arg).startsWith('sys_idIN'))));

  const passwords = secrets();
  assert.equal(passwords.length, 2);
  for (const text of [result.stdout, result.stderr, readFileSync(reportPath, 'utf8')]) {
    for (const password of passwords) {
      assert.equal(text.includes(password), false, 'failure output leaked a generated password');
    }
  }
});
