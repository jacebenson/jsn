import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createYamlWorkflowMock, failure, json } from './helpers/yaml-workflow-mock.js';
import { isMutationCommand } from '../src/mutations.js';
import { formatAudit, formatShow } from '../src/oauth-clients.js';
import { formatWrite } from '../src/oauth-clients-write.js';

const id = c => c.repeat(32);
const CC = id('a'), AUTHZ = id('b'), OLD = id('c'), OIDC = id('d'), OWN = id('e'), USER = id('1'), SCOPE = id('2'), PROFILE = id('3'), CRED = id('4'), AUTH = id('5'), OTHER_SCOPE = id('6');
const SECRET = 'FIXTURE-CLIENT-SECRET-NEVER-SHOWN';
const entity = (sys_id, name, more = {}) => ({ sys_id, name, type: 'client', sys_class_name: 'oauth_entity', active: 'true', client_id: `9${sys_id.slice(1)}`, client_secret: SECRET,
  inbound_grant_type: 'client_credential', default_grant_type: 'password', access_token_lifespan: '1800', refresh_token_lifespan: '8640000', extend_refresh_token_expiry: 'false',
  scope_restriction_status: 'restricted', user: '', redirect_url: '', public_client: 'false', token_format: 'opaque', restricted_binding: 'false', token_url: '', sys_scope: 'global', ...more });
const GUARD = ['--expect-scope', 'global', '--expect-update-set', 'Fixture Set'];

async function world(t, { property = 'true' } = {}) {
  const s = { stray: false, failInsert: false };
  const mock = await createYamlWorkflowMock(t, {
    tables: {
      sys_db_object: [{ sys_id: 'ae'.repeat(16), name: 'oauth_entity', super_class: 'af'.repeat(16) }, { sys_id: 'af'.repeat(16), name: 'sys_metadata', super_class: '' }],
      oauth_entity: [entity(CC, 'Acme sync', { user: { value: USER, display_value: 'Acme Integration' }, scope_restriction_status: 'unrestricted' }),
        entity(AUTHZ, 'Portal app', { inbound_grant_type: 'authz_code', redirect_url: 'https://a.example/cb,https://b.example/cb', refresh_token_lifespan: '31536000' }),
        entity(OLD, 'Old provider', { type: 'oauth_provider', active: 'false', inbound_grant_type: 'not_applicable', default_grant_type: 'client_credentials' }),
        entity(OIDC, 'Okta', { type: 'oidc_provider', sys_class_name: 'oauth_oidc_entity', extend_refresh_token_expiry: 'true' }),
        entity(OWN, 'ServiceNow SDK', { client_id: '543e5655f77746a28228c6009a599dfb', inbound_grant_type: 'authz_code', extend_refresh_token_expiry: 'true' })],
      oauth_entity_auth_scope_mapping: [{ sys_id: 'ab'.repeat(16), oauth_entity: AUTHZ, auth_scope: { value: SCOPE, display_value: 'useraccount' } }],
      oauth_entity_profile: [{ sys_id: PROFILE, name: 'Old provider default_profile', grant_type: 'client_credentials', default: 'true', oauth_entity: OLD }],
      oauth_2_0_credentials: [{ sys_id: CRED, name: 'Old outbound', oauth_entity_profile: PROFILE }],
      std_http_auth: [{ sys_id: AUTH, name: 'Acme OAuth profile', oauth_entity: CC }],
      sys_auth_scope: [{ sys_id: SCOPE, name: 'useraccount' }, { sys_id: OTHER_SCOPE, name: 'acme_api' }],
      sys_user: [{ sys_id: USER, user_name: 'acme.integration', active: 'true', web_service_access_only: 'false' }],
      sys_properties: property === null ? [] : [{ sys_id: id('7'), name: 'glide.oauth.inbound.client.credential.grant_type.enabled', value: property }],
    },
    route: req => req.pathname === '/api/now/stats/oauth_credential' ? json({ result: { stats: { count: req.urlObject.searchParams.get('sysparm_query').startsWith(`peer=${CC}`) ? '2' : '0' } } })
      : s.stray && req.pathname.endsWith('/oauth_entity_auth_scope_mapping') && req.method === 'GET' ? json({ result: [{ sys_id: 'ad'.repeat(16), oauth_entity: 'ba'.repeat(16), auth_scope: SCOPE }] })
        // The platform puts a new registry in the selected scope and gives it a client ID; the reply carries only the fields asked for.
        : req.method === 'POST' && req.pathname.endsWith('/oauth_entity') ? (s.failInsert ? failure(s.failInsert === 'timeout' ? 504 : 403, 'ACL denied') : (() => {
          const row = mock.add('oauth_entity', { ...req.json(), sys_id: id('9'), client_id: id('8'), sys_scope: 'global' });
          return json({ result: Object.fromEntries(req.urlObject.searchParams.get('sysparm_fields').split(',').map(f => [f, row[f]])) }, { status: 201 });
        })()) : undefined,
  });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsn-oauthclients-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return { s, mock, dir, run: (...args) => mock.run(['oauthclients', ...args]), writes: () => mock.writes().filter(req => req.pathname.startsWith('/api/now/table/')) };
}

test('oauthclients list, show and audit give grants, lifespans, scopes and users, find what uses a registry, never read a secret, and refuse bad input first', async t => {
  const { s, mock, run } = await world(t);
  const list = await run('list');
  assert.equal(list.exit, 0, list.stdout + list.stderr);
  assert.doesNotMatch(list.stdout, new RegExp(SECRET));
  const by = Object.fromEntries(list.data.registries.map(r => [r.sys_id, r]));
  assert.deepEqual([CC, AUTHZ, OLD, OIDC].map(k => by[k].kind), ['client', 'client', 'provider', 'oidc']);
  assert.deepEqual([by[CC].user, by[AUTHZ].redirect_urls, by[AUTHZ].auth_scopes.map(a => a.name)], [{ sys_id: USER, name: 'Acme Integration' }, ['https://a.example/cb', 'https://b.example/cb'], ['useraccount']]);
  assert.ok(mock.requests.filter(r => r.pathname.endsWith('/oauth_entity')).every(r => !r.urlObject.searchParams.get('sysparm_fields').includes('secret')));
  assert.deepEqual((await run('list', '--type', 'client')).data.registries.map(r => r.name), ['Acme sync', 'Portal app', 'ServiceNow SDK']);

  const old = await run('show', 'Old provider');
  assert.deepEqual([old.data.profiles.map(p => p.name), old.data.used_by.map(u => `${u.table} ${u.name}`), old.data.live_tokens], [['Old provider default_profile'], ['oauth_2_0_credentials Old outbound'], 0]);
  const cc = await run('show', `9${CC.slice(1)}`);
  assert.deepEqual([cc.data.sys_id, cc.data.used_by.map(u => u.table), cc.data.live_tokens, cc.data.client_credentials_enabled], [CC, ['std_http_auth'], 2, true]);
  assert.match(formatShow(cc.data), /Used by: std_http_auth Acme OAuth profile \[5{32}\]\n {2}Unexpired tokens: 2/);

  const audit = await run('audit', '--max-refresh-days', '200');
  assert.deepEqual(audit.data.findings.map(f => `${f.check} ${f.name}`), ['no_scope_restriction Acme sync', 'long_refresh Portal app', 'no_scope_restriction Portal app', 'never_expiring_refresh ServiceNow SDK', 'inactive_referenced Old provider']);
  assert.match(formatAudit(audit.data), /^Checked 5 registries: 3 active OAuth client\(s\)[\s\S]*inactive_referenced {5}provider Old provider \[c{32}\]: used by oauth_2_0_credentials Old outbound/);

  const before = mock.requests.length;
  for (const [args, why] of [[['show', 'a^b'], /no \^ or line breaks/], [['list', '--limit', '0'], /--limit must be an integer from 1 to 200/], [['audit', '--max-refresh-days', '0'], /from 1 to 3650/]]) {
    const out = await run(...args);
    assert.notEqual(out.exit, 0, args.join(' '));
    assert.match(out.stdout + out.stderr, why);
  }
  assert.equal(mock.requests.length, before);
  // A mapping row for a registry that was not asked for is a malformed reply, never a scope.
  s.stray = true;
  const stray = await run('list');
  assert.notEqual(stray.exit, 0);
  assert.match(stray.stdout + stray.stderr, /names a registry that was not asked for/);
});

test('oauthclients create refuses bad input before any request, previews without a file, then writes the secret only to a new file with the platform permission contract', async t => {
  const { s, mock, dir, run, writes } = await world(t, { property: null });
  const file = path.join(dir, 'acme.secret');
  fs.writeFileSync(path.join(dir, 'taken.secret'), 'x');
  // The capture guard reads first; only reads of the registry and its user, scopes and property count here.
  const touched = () => mock.requests.filter(r => !r.pathname.endsWith('/sys_db_object') && /oauth|sys_auth_scope|acme/.test(r.pathname + r.urlObject.search)).length;
  const before = touched();
  for (const [args, why] of [
    [['--name', 'New', '--user', 'acme.integration'], /--secret-file is required/],
    [['--name', 'New', '--user', 'acme.integration', '--secret-file', path.join(dir, 'taken.secret')], /already exists/],
    [['--name', 'New', '--user', 'acme.integration', '--secret-file', path.join(dir, 'none', 'x.secret')], /is not a directory/],
    [['--name', 'New', '--grant', 'client_credentials', '--secret-file', file], /--user is required/],
    [['--name', 'New', '--grant', 'authorization_code', '--secret-file', file], /--redirect-url is required/],
    [['--name', 'New', '--grant', 'authorization_code', '--redirect-url', 'http://a.example/cb', '--secret-file', file], /must be https/],
    [['--name', 'New', '--user', 'acme.integration', '--access-lifespan', '5', '--secret-file', file], /--access-lifespan must be a whole number of seconds from 60/],
  ]) {
    const out = await run('create', ...args, ...GUARD, '--yes');
    assert.notEqual(out.exit, 0, args.join(' '));
    assert.match(out.stdout + out.stderr, why);
  }
  assert.deepEqual([touched(), writes().length], [before, 0]);
  const taken = await run('create', '--name', 'Acme sync', '--user', 'acme.integration', '--secret-file', file, ...GUARD, '--yes');
  assert.match(taken.stdout + taken.stderr, /A registry named Acme sync already exists/);

  const args = ['create', '--name', 'Beta sync', '--user', 'acme.integration', '--auth-scopes', 'acme_api', '--access-lifespan', '900', '--refresh-lifespan', '0', '--secret-file', file, ...GUARD];
  const preview = await run(...args);
  assert.equal(preview.exit, 0, preview.stdout + preview.stderr);
  assert.deepEqual([preview.data.dry_run, writes().length, fs.existsSync(file), preview.data.scope_restriction], [true, 0, false, 'restricted']);
  assert.match(formatWrite(preview.data), /Note: The instance refuses client credentials tokens until glide\.oauth\.inbound\.client\.credential\.grant_type\.enabled is true[\s\S]*Note: acme\.integration can also sign in to the UI/);

  const done = await run(...args, '--yes');
  assert.equal(done.exit, 0, done.stdout + done.stderr);
  const secret = fs.readFileSync(file, 'utf8');
  // POSIX creates the new file 0600. Windows ignores POSIX mode bits: Node reports the
  // writable default (0666) and protection comes from the directory ACL.
  assert.deepEqual([secret.length, fs.statSync(file).mode & 0o777, done.data.verified], [43, process.platform === 'win32' ? 0o666 : 0o600, true]);
  const protection = process.platform === 'win32' ? /Windows inherits directory ACLs/ : /POSIX mode 0600/;
  assert.match(formatWrite(preview.data), protection);
  assert.match(formatWrite(done.data), protection);
  if (process.platform === 'win32') assert.doesNotMatch(formatWrite(preview.data) + formatWrite(done.data), /0600/);
  assert.ok(!done.stdout.includes(secret) && !done.stderr.includes(secret));
  const insert = writes().find(w => w.method === 'POST' && w.pathname.endsWith('/oauth_entity'));
  assert.deepEqual([insert.urlObject.searchParams.get('sysparm_fields'), insert.json().client_secret, insert.json().user, insert.json().type], ['sys_id,client_id', secret, USER, 'client']);
  // The instance encrypts a password field only when the write is read as display values; otherwise it keeps readable text.
  assert.equal(insert.urlObject.searchParams.get('sysparm_input_display_value'), 'true');
  assert.deepEqual(writes().map(w => `${w.method} ${w.pathname.split('/').pop()}`).slice(1), ['POST oauth_entity_auth_scope_mapping', `PATCH ${done.data.sys_id}`]);
  assert.deepEqual([done.data.after.auth_scopes.map(a => a.sys_id), done.data.after.scope_restriction, done.data.after.access_token_lifespan], [[OTHER_SCOPE], 'restricted', 900]);

  // A refused insert leaves no secret file behind.
  s.failInsert = true;
  const other = path.join(dir, 'other.secret');
  const denied = await run('create', '--name', 'Gamma sync', '--user', 'acme.integration', '--secret-file', other, ...GUARD, '--yes');
  assert.notEqual(denied.exit, 0);
  assert.equal(fs.existsSync(other), false);
  // A reply that does not prove the insert was refused keeps the file and says where it is.
  s.failInsert = 'timeout';
  const unknown = await run('create', '--name', 'Delta sync', '--user', 'acme.integration', '--secret-file', other, ...GUARD, '--yes');
  assert.notEqual(unknown.exit, 0);
  assert.match(unknown.stdout + unknown.stderr, /If the client was created, its secret is in .*other\.secret/);
  assert.equal(fs.existsSync(other), true);
  // A ^ in --user or --name is refused, never sent as a query.
  for (const args of [['--name', 'A^B', '--user', 'acme.integration'], ['--name', 'Epsilon', '--user', 'x^NQuser_name=admin']]) {
    const out = await run('create', ...args, '--secret-file', path.join(dir, 'e.secret'), ...GUARD, '--yes');
    assert.match(out.stdout + out.stderr, /no \^/);
  }
});

test('oauthclients update previews, changes lifespans, active and auth scopes with --yes, and never touches the registry jsn signs in with', async t => {
  const { mock, run, writes } = await world(t);
  assert.deepEqual(['create', 'update', 'list', 'audit'].map(verb => isMutationCommand({ _: ['oauthclients', verb] })), [true, true, false, false]);
  const before = mock.requests.filter(r => r.pathname.includes('oauth')).length;
  const empty = await run('update', 'Portal app', ...GUARD, '--yes');
  assert.match(empty.stdout + empty.stderr, /Name something to change/);
  assert.equal(mock.requests.filter(r => r.pathname.includes('oauth')).length, before);
  const own = await run('update', 'ServiceNow SDK', '--refresh-lifespan', '3600', ...GUARD, '--yes');
  assert.notEqual(own.exit, 0);
  assert.match(own.stdout + own.stderr, /the registry jsn signs in with/);
  const same = await run('update', 'Portal app', '--access-lifespan', '1800', ...GUARD, '--yes');
  assert.match(same.stdout + same.stderr, /already has those values/);
  assert.equal(writes().length, 0);

  const args = ['update', 'Portal app', '--refresh-lifespan', '2592000', '--no-active', '--auth-scopes', 'acme_api', ...GUARD];
  const preview = await run(...args);
  assert.deepEqual([preview.data.dry_run, preview.data.changes.map(c => `${c.field} ${c.from}->${c.to}`), preview.data.auth_scopes, writes().length],
    [true, ['refresh token lifespan 31536000->2592000', 'active true->false'], { add: [{ sys_id: OTHER_SCOPE, name: 'acme_api' }], remove: [{ sys_id: SCOPE, name: 'useraccount' }] }, 0]);
  const done = await run(...args, '--yes');
  assert.equal(done.exit, 0, done.stdout + done.stderr);
  assert.deepEqual(writes().map(w => `${w.method} ${w.urlObject.searchParams.get('sysparm_fields')}`), ['PATCH sys_id', 'DELETE null', 'POST null']);
  assert.deepEqual([done.data.verified, done.data.after.active, done.data.after.refresh_token_lifespan, done.data.after.auth_scopes.map(a => a.sys_id)], [true, false, 2592000, [OTHER_SCOPE]]);
  assert.match(formatWrite(done.data), /^Updated Portal app \[b{32}\]\.$/);
  // Every request on a registry row, the write's scope check included, names its fields, so no reply carries the client secret.
  assert.deepEqual(mock.requests.filter(r => /\/oauth_entity(\/|$)/.test(r.pathname) && r.method !== 'POST' && !(r.urlObject.searchParams.get('sysparm_fields') || '').split(',').includes('sys_id')).map(r => `${r.method} ${r.pathname}`), []);
});
