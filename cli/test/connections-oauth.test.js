import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createYamlWorkflowMock, json } from './helpers/yaml-workflow-mock.js';
import { isMutationCommand } from '../src/mutations.js';
import '../src/command-families.js';
import { formatPlan, formatWrite } from '../src/connections-oauth.js';

const id = c => c.repeat(32);
const CONN = id('a'), BASIC = id('b'), OAUTHCRED = id('c'), MSG = id('d'), FN = id('e'), BPROF = id('1'), OPROF = id('2'), REG = id('3');
const SECRET = 'FIXTURE-CLIENT-SECRET-NEVER-SHOWN';
const said = out => out.stdout + out.stderr;
const GUARD = ['--expect-scope', 'global', '--expect-update-set', 'Fixture Set'];

async function world(t) {
  const mock = await createYamlWorkflowMock(t, {
    tables: {
      sys_db_object: [{ sys_id: 'ae'.repeat(16), name: 'oauth_entity', super_class: 'af'.repeat(16) }, { sys_id: 'af'.repeat(16), name: 'sys_metadata', super_class: '' }],
      discovery_credentials: [{ sys_id: BASIC, name: 'Acme basic', sys_class_name: 'basic_auth_credentials', active: 'true', password: SECRET }, { sys_id: OAUTHCRED, name: 'Acme OAuth', sys_class_name: 'oauth_2_0_credentials', active: 'true' }],
      http_connection: [{ sys_id: CONN, name: 'Acme connection', connection_url: 'https://api.acme.example/v1', host: '', credential: { value: BASIC, display_value: 'Acme basic' } }],
      sys_rest_message: [{ sys_id: MSG, name: 'Acme orders', rest_endpoint: 'https://orders.acme.example', authentication_type: 'basic', basic_auth_profile: { value: BPROF, display_value: 'Acme profile' }, oauth2_profile: '', sys_scope: 'global' },
        { sys_id: id('f'), name: 'Scoped orders', rest_endpoint: 'https://s.acme.example', authentication_type: 'basic_simple', basic_auth_profile: { value: BPROF, display_value: 'Acme profile' }, oauth2_profile: '', sys_scope: id('6'), basic_auth_password: SECRET }],
      sys_rest_message_fn: [{ sys_id: FN, function_name: 'Default GET', rest_message: { value: MSG, display_value: 'Acme orders' }, rest_endpoint: '', authentication_type: 'inherit_from_parent', basic_auth_profile: '', oauth2_profile: '', basic_auth_password: SECRET, sys_scope: 'global' }],
      sys_auth_profile_basic: [{ sys_id: BPROF, name: 'Acme profile', password: SECRET }],
      oauth_entity_profile: [{ sys_id: OPROF, name: 'Acme API default_profile', oauth_entity: REG, grant_type: 'client_credentials' }],
      oauth_entity: [{ sys_id: REG, name: 'Acme API', type: 'oauth_provider', client_secret: SECRET }],
    },
    route: req => {
      if (req.method !== 'POST') return undefined;
      const table = req.pathname.split('/').at(-1);
      const sysId = { oauth_entity: id('9'), oauth_2_0_credentials: id('8') }[table];
      if (!sysId) return undefined;
      mock.add(table, { ...req.json(), sys_id: sysId, sys_scope: 'global' });
      // The platform's rule makes a provider's default profile on insert.
      if (table === 'oauth_entity') mock.add('oauth_entity_profile', { sys_id: id('7'), name: `${req.json().name} default_profile`, oauth_entity: sysId, grant_type: 'client_credentials' });
      if (table === 'oauth_2_0_credentials') mock.add('discovery_credentials', { sys_id: sysId, name: req.json().name, sys_class_name: 'oauth_2_0_credentials', active: 'true' });
      return json({ result: { sys_id: sysId } }, { status: 201 });
    },
  });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsn-connections-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const domain = () => mock.requests.filter(r => /oauth|credentials|http_connection|rest_message|auth_profile/.test(r.pathname)).length;
  return { mock, dir, domain, run: (...args) => mock.run(['connections', ...args]), writes: () => mock.writes().filter(req => req.pathname.startsWith('/api/now/table/')) };
}

test('connections plan names what still sends Basic Auth, and oauth-credential makes a provider, its profile and a credential from a secret file without printing it', async t => {
  const { mock, dir, run, writes, domain } = await world(t);
  assert.deepEqual(['plan', 'oauth-credential', 'repoint', 'list'].map(verb => isMutationCommand({ _: ['connections', verb] })), [false, true, true, false]);
  const plan = await run('plan');
  assert.equal(plan.exit, 0, said(plan));
  assert.deepEqual(plan.data.items.map(i => [i.kind, i.name, i.host, i.basic?.name]), [['connection', 'Acme connection', 'api.acme.example', 'Acme basic'], ['rest_message', 'Acme orders', 'orders.acme.example', 'Acme profile'], ['rest_message', 'Scoped orders', 's.acme.example', 'user and password on the record (Basic simple)']]);
  assert.match(formatPlan(plan.data), /then: jsn connections repoint --rest-message "Acme orders" --oauth <OAuth profile>/);

  const file = path.join(dir, 'acme.secret');
  fs.writeFileSync(file, `${SECRET}\n`, { mode: 0o600 });
  const before = domain();
  for (const [args, message] of [[['--token-url', 'http://auth.acme.example/token', '--client-secret-file', file], /must use https/], [['--token-url', 'https://auth.acme.example/token', '--client-secret-file', path.join(dir, 'none')], /does not name a readable file/],
    [['--token-url', 'https://auth.acme.example/token', '--client-secret-file', file, '--client-id', 'a^b'], /no \^/]]) {
    assert.match(said(await run('oauth-credential', '--name', 'Acme new', '--client-id', 'abc', ...args, ...GUARD, '--yes')), message);
  }
  assert.equal(domain(), before, 'rejected flags made no request');
  assert.match(said(await run('oauth-credential', '--name', 'Acme API', '--client-id', 'abc', '--token-url', 'https://auth.acme.example/token', '--client-secret-file', file, ...GUARD, '--yes')), /already exists/);

  const args = ['oauth-credential', '--name', 'Acme new', '--client-id', 'abc', '--token-url', 'https://auth.acme.example/token', '--client-secret-file', file, ...GUARD];
  const preview = await run(...args);
  assert.deepEqual([preview.data.dry_run, preview.data.profile, writes().length], [true, 'Acme new default_profile', 0]);
  const done = await run(...args, '--yes');
  assert.equal(done.exit, 0, said(done));
  assert.deepEqual(writes().map(w => `${w.pathname.split('/').at(-1)} ${w.urlObject.searchParams.get('sysparm_fields')} ${w.urlObject.searchParams.get('sysparm_input_display_value')}`), ['oauth_entity sys_id true', 'oauth_2_0_credentials sys_id null'], 'the instance encrypts a secret only when it is sent as a display value, and a reference is sent as it is');
  assert.deepEqual(writes()[0].json(), { name: 'Acme new', type: 'oauth_provider', client_id: 'abc', client_secret: SECRET, token_url: 'https://auth.acme.example/token', default_grant_type: 'client_credentials', active: 'true' });
  assert.deepEqual(writes()[1].json(), { name: 'Acme new', oauth_entity_profile: id('7'), active: 'true' });
  assert.deepEqual([done.data.verified, done.data.profile.name], [true, 'Acme new default_profile']);
  assert.ok(!said(done).includes(SECRET) && !JSON.stringify(done.data).includes(SECRET) && !said(plan).includes(SECRET));
  assert.ok(mock.requests.filter(r => r.method === 'GET' && /oauth_entity$|credentials$|rest_message(_fn)?$|auth_profile_basic$|http_connection$/.test(r.pathname)).every(r => !/secret|password/.test(r.urlObject.searchParams.get('sysparm_fields') || 'missing')));
});

test('connections repoint previews, swaps a connection credential or a REST message profile keeping the old one, prints the rollback, and refuses what it cannot do', async t => {
  const { run, writes } = await world(t);
  for (const [args, message] of [[['--connection', 'Acme connection', '--rest-message', 'Acme orders', '--oauth', 'Acme OAuth'], /exactly one of --connection or --rest-message/],
    [['--connection', 'Acme connection'], /exactly one of --oauth or --basic/], [['--connection', 'Acme connection', '--function', 'Default GET', '--oauth', 'Acme OAuth'], /--function goes with --rest-message/],
    [['--connection', 'Acme connection', '--oauth', 'Acme basic'], /OAuth 2.0 credential/], [['--connection', 'Acme connection', '--basic', 'Acme basic'], /already uses Acme basic/]]) {
    assert.match(said(await run('repoint', ...args, ...GUARD, '--yes')), message);
  }
  // A REST message outside the intended scope is refused; Basic (simple) gets no rollback that would swap in a profile.
  const scoped = await run('repoint', '--rest-message', 'Scoped orders', '--oauth', 'Acme API default_profile', ...GUARD, '--yes');
  assert.match(said(scoped), /Record target scope is unknown or differs/);
  assert.equal((await run('repoint', '--rest-message', 'Scoped orders', '--oauth', 'Acme API default_profile', ...GUARD)).data.rollback, null);
  assert.equal(writes().length, 0);

  const preview = await run('repoint', '--connection', 'Acme connection', '--oauth', 'Acme OAuth', ...GUARD);
  assert.deepEqual([preview.data.dry_run, preview.data.rollback, writes().length], [true, 'jsn connections repoint --connection "Acme connection" --basic "Acme basic"', 0]);
  const conn = await run('repoint', '--connection', 'Acme connection', '--oauth', 'Acme OAuth', ...GUARD, '--yes');
  assert.equal(conn.exit, 0, said(conn));
  assert.deepEqual([writes()[0].method, writes()[0].json(), writes()[0].urlObject.searchParams.get('sysparm_fields'), conn.data.verified], ['PATCH', { credential: OAUTHCRED }, 'sys_id', true]);

  const msg = await run('repoint', '--rest-message', 'Acme orders', '--oauth', 'Acme API default_profile', ...GUARD, '--yes');
  assert.equal(msg.exit, 0, said(msg));
  assert.deepEqual([writes()[1].pathname.endsWith(`/sys_rest_message/${MSG}`), writes()[1].json(), msg.data.verified], [true, { authentication_type: 'oauth2', oauth2_profile: OPROF }, true]);
  assert.match(formatWrite(msg.data), /roll back: jsn connections repoint --rest-message "Acme orders" --basic "Acme profile" --yes/);
  const fn = await run('repoint', '--rest-message', 'Acme orders', '--function', 'Default GET', '--oauth', 'Acme API default_profile', ...GUARD, '--yes');
  assert.deepEqual([writes()[2].pathname.endsWith(`/sys_rest_message_fn/${FN}`), fn.data.rollback, fn.data.notes.length], [true, null, 1]);
});
