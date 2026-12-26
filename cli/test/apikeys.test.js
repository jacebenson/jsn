import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createYamlWorkflowMock, failure, json } from './helpers/yaml-workflow-mock.js';
import { isMutationCommand } from '../src/mutations.js';
import '../src/command-families.js';
import { formatWrite } from '../src/api-keys.js';

const id = c => c.repeat(32);
const USER = id('1'), OTHER = id('2'), KEY = id('a'), OLD = id('b'), SCOPE = id('3'), CONFIG = id('c'), HSECRET = id('d');
const TOKEN = 'FIXTURE-TOKEN-NEVER-SHOWN', HASH = 'FIXTURE-HASH-NEVER-SHOWN', SHARED = 'FIXTURE-SHARED-SECRET-NEVER-SHOWN';
const key = (sys_id, name, more = {}) => ({ sys_id, name, active: 'true', user: { value: USER, display_value: 'Acme Integration' }, expires: '', auth_scope: '', source: '', description: '', sys_created_on: '2026-12-01 00:00:00', token: TOKEN, token_hash: HASH, ...more });
const said = out => out.stdout + out.stderr;
const GUARD = ['--expect-scope', 'global', '--expect-update-set', 'Fixture Set'];

async function world(t) {
  const s = { failInsert: null, failPatch: null, made: 0 };
  const quiet = (table, extra) => req => {
    if (s.failInsert) return failure(s.failInsert, 'refused');
    const row = mock.add(table, { ...req.json(), sys_id: table === 'hmac_secret' ? `${'8'.repeat(31)}${s.made++}` : id(table === 'api_key' ? '9' : '7'), ...extra(req.json()) });
    return json({ result: Object.fromEntries((req.urlObject.searchParams.get('sysparm_fields') || Object.keys(row).join(',')).split(',').map(f => [f, row[f]])) }, { status: 201 });
  };
  const mock = await createYamlWorkflowMock(t, {
    tables: {
      sys_db_object: [{ sys_id: 'ae'.repeat(16), name: 'hmac_config', super_class: 'af'.repeat(16) }, { sys_id: 'af'.repeat(16), name: 'sys_metadata', super_class: '' }],
      sys_user: [{ sys_id: USER, user_name: 'acme.integration', active: 'true' }, { sys_id: OTHER, user_name: 'gone.user', active: 'false' }],
      sys_auth_scope: [{ sys_id: SCOPE, name: 'acme_api' }],
      api_key: [key(KEY, 'Acme sync'), key(OLD, 'Old key', { active: 'false', expires: '2020-01-01 00:00:00' })],
      hmac_config: [{ sys_id: CONFIG, name: 'Default HMAC', hash_algorithm: 'hmac_256', script_util: '', description: '' }],
      hmac_secret: [{ sys_id: HSECRET, name: 'acme', key_id: 'acme', active: 'true', user: USER, expires: '', secret: SHARED, sys_created_on: '2026-12-01 00:00:00' }],
    },
    route: req => req.method === 'PATCH' && s.failPatch ? (s.failPatch === 'ignored' ? json({ result: {} }) : failure(s.failPatch, 'refused')) : req.method !== 'POST' ? undefined
      // The platform makes an API key's token itself and ignores one sent; an HMAC key ID comes from the name.
      : req.pathname.endsWith('/api_key') ? quiet('api_key', () => ({ token: TOKEN, token_hash: HASH, sys_created_on: '2026-12-21 00:00:00' }))(req)
        : req.pathname.endsWith('/hmac_secret') ? quiet('hmac_secret', body => ({ key_id: body.name.replace(/\W/g, '_'), sys_created_on: '2026-12-21 00:00:00' }))(req)
          : req.pathname.endsWith('/hmac_config') ? quiet('hmac_config', () => ({ sys_scope: 'global' }))(req) : undefined,
  });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsn-apikeys-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const domain = () => mock.requests.filter(r => /api_key|hmac|sys_user|sys_auth_scope/.test(r.pathname)).length;
  return { s, mock, dir, domain, run: (...args) => mock.run(['apikeys', ...args]), writes: () => mock.writes().filter(req => req.pathname.startsWith('/api/now/table/')) };
}

test('apikeys lists keys without their tokens, creates one the platform tokenises and points at its form, and revokes one, refusing bad input first', async t => {
  const { mock, run, writes, domain } = await world(t);
  assert.deepEqual(['create', 'revoke', 'list', 'hmac'].map(verb => isMutationCommand({ _: ['apikeys', verb, ...(verb === 'hmac' ? ['list'] : [])] })), [true, true, false, false]);
  const list = await run('list');
  assert.equal(list.exit, 0, list.stdout + list.stderr);
  assert.deepEqual(list.data.keys.map(k => [k.name, k.active, k.expired, k.user.name]), [['Acme sync', true, false, 'Acme Integration'], ['Old key', false, true, 'Acme Integration']]);
  assert.doesNotMatch(list.stdout + JSON.stringify(list.data), /FIXTURE/);
  assert.ok(mock.requests.filter(r => r.pathname.endsWith('/api_key')).every(r => !/token/.test(r.urlObject.searchParams.get('sysparm_fields'))));

  const before = domain();
  for (const [args, message] of [[['--name', 'K', '--user', 'x^NQuser_name=admin'], /no \^/], [['--name', 'K', '--user', 'acme.integration', '--expires', '2020-01-01'], /in the future/],
    [['--name', 'K', '--user', 'acme.integration', '--expires', '2026-02-30'], /--expires must be/], [['--name', 'A^B', '--user', 'acme.integration'], /no \^/]]) {
    const out = await run('create', ...args, '--yes');
    assert.match(out.stdout + out.stderr, message);
  }
  assert.equal(domain(), before, 'rejected flags made no request');
  assert.match(said(await run('create', '--name', 'K', '--user', 'gone.user', '--yes')), /inactive/);
  assert.match(said(await run('create', '--name', 'Acme sync', '--user', 'acme.integration', '--yes')), /already has an API key named Acme sync/);
  assert.equal(writes().length, 0);

  const args = ['create', '--name', 'Acme two', '--user', 'acme.integration', '--expires', '2099-01-01', '--auth-scopes', 'acme_api'];
  const preview = await run(...args);
  assert.deepEqual([preview.data.dry_run, preview.data.expires, preview.data.auth_scopes.map(a => a.name), writes().length], [true, '2099-01-01 00:00:00', ['acme_api'], 0]);
  const done = await run(...args, '--yes');
  assert.equal(done.exit, 0, done.stdout + done.stderr);
  const [post] = writes();
  assert.equal(post.urlObject.searchParams.get('sysparm_fields'), 'sys_id');
  assert.deepEqual(post.json(), { name: 'Acme two', user: USER, active: 'true', expires: '2099-01-01 00:00:00', auth_scope: SCOPE });
  assert.equal(done.data.verified, true);
  assert.match(done.data.token, /api_key\.do\?sys_id=9{32}/);
  assert.doesNotMatch(done.stdout + done.stderr + JSON.stringify(done.data), /FIXTURE/);

  assert.match(said(await run('revoke', 'Old key', '--yes')), /already inactive/);
  const revokePreview = await run('revoke', 'Acme sync');
  assert.deepEqual([revokePreview.data.dry_run, writes().length], [true, 1]);
  const revoked = await run('revoke', 'Acme sync', '--yes');
  assert.equal(revoked.exit, 0, revoked.stdout + revoked.stderr);
  const patch = writes().at(-1);
  assert.deepEqual([patch.method, patch.pathname.endsWith(`/api_key/${KEY}`), patch.json(), patch.urlObject.searchParams.get('sysparm_fields')], ['PATCH', true, { active: 'false' }, 'sys_id']);
  assert.deepEqual([revoked.data.verified, revoked.data.after.active], [true, false]);
});

test('apikeys hmac lists configurations and secrets without the secret, creates a configuration under the capture guard, and writes a new shared secret only to a new file with the platform permission contract', async t => {
  const { s, mock, dir, run, writes } = await world(t);
  // A configuration is an application file: without the intended scope and update set nothing is written.
  const unguarded = await run('hmac', 'config', '--name', 'No guard', '--yes');
  assert.notEqual(unguarded.exit, 0);
  assert.equal(writes().length, 0);
  const list = await run('hmac', 'list');
  assert.deepEqual([list.data.configs.map(c => c.algorithm), list.data.secrets.map(x => x.key_id)], [['hmac_256'], ['acme']]);
  assert.doesNotMatch(list.stdout + JSON.stringify(list.data), /FIXTURE/);

  const config = await run('hmac', 'config', '--name', 'Acme HMAC', '--algorithm', 'sha512', ...GUARD, '--yes');
  assert.equal(config.exit, 0, config.stdout + config.stderr);
  assert.deepEqual([writes()[0].json(), config.data.verified], [{ name: 'Acme HMAC', hash_algorithm: 'hmac_512' }, true]);

  const file = path.join(dir, 'acme2.hmac');
  fs.writeFileSync(path.join(dir, 'taken'), 'x');
  assert.match(said(await run('hmac', 'secret', '--name', 'acme2', '--user', 'acme.integration', '--secret-file', path.join(dir, 'taken'))), /already exists; jsn writes a secret only to a new file/);
  assert.match(said(await run('hmac', 'secret', '--name', 'acme2', '--user', 'acme.integration', '--yes')), /--secret-file is required/);
  const preview = await run('hmac', 'secret', '--name', 'acme2', '--user', 'acme.integration', '--secret-file', file);
  assert.deepEqual([preview.data.dry_run, fs.existsSync(file), writes().length], [true, false, 1]);

  const done = await run('hmac', 'secret', '--name', 'acme2', '--user', 'acme.integration', '--secret-file', file, '--yes');
  assert.equal(done.exit, 0, done.stdout + done.stderr);
  const secret = fs.readFileSync(file, 'utf8');
  // POSIX creates the new file 0600. Windows ignores POSIX mode bits: Node reports the
  // writable default (0666) and protection comes from the directory ACL.
  assert.equal(fs.statSync(file).mode & 0o777, process.platform === 'win32' ? 0o666 : 0o600);
  const protection = process.platform === 'win32' ? /Windows inherits directory ACLs/ : /POSIX mode 0600/;
  assert.match(formatWrite(preview.data), protection);
  assert.match(formatWrite(done.data), protection);
  if (process.platform === 'win32') assert.doesNotMatch(formatWrite(preview.data) + formatWrite(done.data), /0600/);
  assert.ok(secret.length >= 32);
  const post = writes().at(-1);
  assert.deepEqual([post.urlObject.searchParams.get('sysparm_fields'), post.json().secret === secret, done.data.key_id, done.data.verified], ['sys_id,key_id', true, 'acme2', true]);
  // The instance encrypts a password field only when the write is read as display values; otherwise it keeps readable text.
  assert.deepEqual([post.urlObject.searchParams.get('sysparm_input_display_value'), post.json().active], ['true', 'true']);
  // Nothing else needs that setting, and it would change how a configuration is read.
  assert.equal(writes()[0].urlObject.searchParams.has('sysparm_input_display_value'), false);
  assert.ok(!(done.stdout + done.stderr + JSON.stringify(done.data)).includes(secret), 'the secret is never printed');
  assert.ok(mock.requests.filter(r => r.pathname.endsWith('/hmac_secret') && r.method === 'GET').every(r => !/secret/.test(r.urlObject.searchParams.get('sysparm_fields'))));

  // Read as display values an expiry would be in the user's own time zone, so it goes in a second write, and the secret is inactive until then.
  const dated = await run('hmac', 'secret', '--name', 'acme4', '--user', 'acme.integration', '--expires', '2099-01-02', '--secret-file', path.join(dir, 'dated.hmac'), '--yes');
  assert.equal(dated.exit, 0, said(dated));
  const [first, second] = writes().slice(-2);
  assert.deepEqual([first.method, first.json().active, 'expires' in first.json(), first.urlObject.searchParams.get('sysparm_input_display_value')], ['POST', 'false', false, 'true']);
  assert.deepEqual([second.method, second.pathname.endsWith(`/hmac_secret/${dated.data.sys_id}`), second.json(), Object.fromEntries(second.urlObject.searchParams)], ['PATCH', true, { expires: '2099-01-02 00:00:00', active: 'true' }, { sysparm_fields: 'sys_id' }]);
  assert.deepEqual([dated.data.after.expires, dated.data.after.active, dated.data.verified], ['2099-01-02 00:00:00', true, true]);
  // When that write fails the secret stays inactive, its file stays, and the error says how to finish.
  s.failPatch = 403;
  const undated = path.join(dir, 'undated.hmac');
  const half = await run('hmac', 'secret', '--name', 'acme5', '--user', 'acme.integration', '--expires', '2099-01-02', '--secret-file', undated, '--yes');
  assert.notEqual(half.exit, 0);
  assert.match(said(half), /was created inactive; its secret is in .*undated\.hmac\. The write that sets its expiry and activates it failed[\s\S]*records update --table hmac_secret --sys-id [0-9a-f]{32} -f expires=.*2099-01-02 00:00:00.* -f active=true/);
  assert.deepEqual([fs.existsSync(undated), writes().at(-2).json().active], [true, 'false']);
  assert.ok(!said(half).includes(fs.readFileSync(undated, 'utf8')), 'the secret is never printed');
  // An instance that answers without saving is reported, never as a working secret.
  s.failPatch = 'ignored';
  const kept = await run('hmac', 'secret', '--name', 'acme6', '--user', 'acme.integration', '--expires', '2099-01-02', '--secret-file', path.join(dir, 'kept.hmac'), '--yes');
  assert.deepEqual([kept.exit, kept.data.verified, kept.data.mismatches], [1, false, ['active', 'expires']]);
  s.failPatch = null;

  // A refused insert removes the file; one whose outcome is unknown keeps it and says where it is.
  s.failInsert = 403;
  const other = path.join(dir, 'other.hmac');
  assert.notEqual((await run('hmac', 'secret', '--name', 'acme3', '--user', 'acme.integration', '--secret-file', other, '--yes')).exit, 0);
  assert.equal(fs.existsSync(other), false);
  s.failInsert = 504;
  const unknown = await run('hmac', 'secret', '--name', 'acme3', '--user', 'acme.integration', '--secret-file', other, '--yes');
  assert.match(said(unknown), /If the secret was created, it is in .*other\.hmac/);
  assert.equal(fs.existsSync(other), true);
});
