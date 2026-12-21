import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createYamlWorkflowMock, json } from './helpers/yaml-workflow-mock.js';
import { isMutationCommand } from '../src/mutations.js';
import '../src/command-families.js';
import { formatAudit, policyWriter } from '../src/api-policies.js';

const id = c => c.repeat(32);
const POLICY = id('a'), OAUTH = id('1'), BASIC = id('2'), KEYAUTH = id('3'), OFF = id('4');
const said = out => out.stdout + out.stderr;
const GUARD = ['--expect-scope', 'global', '--expect-update-set', 'Fixture Set'];
const routes = (...pairs) => ({ resources: pairs.map(([httpMethod, route]) => ({ httpMethod, route })) });
const CATALOGUE = { now: {
  'Table API': { route: 'now/table', svcName: 'Table API', versions: { latest: routes(['GET', '/now/table/{tableName}'], ['POST', '/now/table/{tableName}']), v1: routes(['GET', '/now/table/{tableName}']) } },
  'Attachment API': { route: 'now/attachment', svcName: 'Attachment API', versions: { latest: routes(['GET', '/now/attachment']) } },
} };
const policy = (sys_id, name, more = {}) => ({ sys_id, name, active: 'true', api: 'Table API', api_path: 'now/table', version: 'latest', http_method: 'GET', api_resource: '/now/table/{tableName}', apply_global: 'false', apply_all: 'false',
  apply_all_methods: 'false', apply_all_resources: 'false', apply_all_versions: 'false', apply_all_tables: 'false', api_tablename: 'incident', enforce_for_interactive_session: 'false', sys_scope: 'global', ...more });

async function world(t) {
  const mock = await createYamlWorkflowMock(t, {
    tables: {
      sys_db_object: [{ sys_id: 'ae'.repeat(16), name: 'sys_api_access_policy', super_class: 'af'.repeat(16) }, { sys_id: 'af'.repeat(16), name: 'sys_metadata', super_class: '' }],
      inbound_auth_profile: [{ sys_id: OAUTH, name: 'OAuth token', active: 'true', sys_class_name: 'std_http_auth' }, { sys_id: BASIC, name: 'Basic', active: 'true', sys_class_name: 'std_http_auth' },
        { sys_id: KEYAUTH, name: 'Acme key', active: 'true', sys_class_name: 'http_key_auth' }, { sys_id: OFF, name: 'Old token', active: 'false', sys_class_name: 'std_http_auth' }],
      std_http_auth: [{ sys_id: OAUTH, type: 'access_token', oauth_entity: '' }, { sys_id: BASIC, type: 'basic_auth', oauth_entity: '' }, { sys_id: OFF, type: 'access_token', oauth_entity: '' }],
      sys_api_access_policy: [policy(POLICY, 'Incidents read')],
      sys_auth_profile_mapping: [{ sys_id: id('b'), api_access_policy: POLICY, inbound_auth_profile: OAUTH }, { sys_id: id('c'), api_access_policy: POLICY, inbound_auth_profile: BASIC }],
    },
    route: req => req.pathname === '/api/now/doc/services' ? json({ result: CATALOGUE })
      : req.method === 'POST' && req.pathname.endsWith('/sys_auth_profile_mapping') ? (() => {
        const row = mock.add('sys_auth_profile_mapping', { ...req.json(), sys_id: `${'8'.repeat(31)}${mock.requests.length % 10}`, sys_scope: 'global' });
        return json({ result: { sys_id: row.sys_id } }, { status: 201 });
      })() : undefined,
  });
  // The XML import writes the whole row, choice fields included; a policy row lands as sent.
  const importWrite = policyWriter.write;
  policyWriter.write = async (sdk, body) => { mock.add('sys_api_access_policy', { ...policy(id('9'), body.name), api: '', version: '', http_method: '', api_resource: '', api_tablename: '', ...body }); return id('9'); };
  t.after(() => { policyWriter.write = importWrite; });
  const domain = () => mock.requests.filter(r => /inbound_auth_profile|std_http_auth|sys_api_access_policy|sys_auth_profile_mapping|doc\/services/.test(r.pathname)).length;
  return { mock, domain, run: (...args) => mock.run(['apipolicies', ...args]), writes: () => mock.writes().filter(req => req.pathname.startsWith('/api/now/table/')) };
}

test('apipolicies lists profiles and policies with what each accepts, and the audit names APIs no active policy covers and policies that still take Basic Auth', async t => {
  const { run } = await world(t);
  assert.deepEqual(['create', 'update', 'list', 'audit', 'profiles'].map(verb => isMutationCommand({ _: ['apipolicies', verb] })), [true, true, false, false, false]);
  const profiles = await run('profiles');
  assert.deepEqual(profiles.data.profiles.map(p => `${p.name}:${p.accepts}`).sort(), ['Acme key:api_key', 'Basic:basic_auth', 'OAuth token:access_token', 'Old token:access_token']);
  const list = await run('list');
  assert.deepEqual(list.data.policies.map(p => [p.name, p.method, p.resource, p.tables, p.accepts]), [['Incidents read', 'GET', '/now/table/{tableName}', ['incident'], ['access_token', 'basic_auth']]]);
  assert.equal((await run('show', 'Incidents read')).data.profiles.length, 2);
  const audit = await run('audit');
  assert.equal(audit.exit, 0, said(audit));
  assert.deepEqual(audit.data.findings.map(f => [f.check, f.policy]), [['policy_accepts_basic', 'Incidents read']]);
  assert.deepEqual(audit.data.open_apis.map(a => [a.path, a.status, a.uncovered]), [['now/table', 'partial', ['latest GET /now/table/{tableName}', 'latest POST /now/table/{tableName}', 'v1 GET /now/table/{tableName}']], ['now/attachment', 'none', undefined]]);
  assert.match(formatAudit(audit.data), /^2 API\(s\) accept Basic Auth on routes no active policy covers:\n {2}partly covered: now\/table \(Table API\): latest GET .*\n {2}no policy: now\/attachment/m);
});

test('apipolicies create checks the API against the catalogue and refuses before writing, then writes the policy and its profiles; update sets profiles and active', async t => {
  const { mock, run, writes, domain } = await world(t);
  const before = domain();
  assert.match(said(await run('create', '--name', 'X', '--api', 'Table API', '--tables', 'a^b', '--profiles', 'OAuth token', ...GUARD, '--yes')), /no \^/);
  assert.match(said(await run('create', '--name', 'X', '--global', '--api', 'Table API', '--profiles', 'OAuth token', ...GUARD, '--yes')), /drop --api/);
  assert.equal(domain(), before, 'rejected flags made no request');
  for (const [args, message] of [[['--api', 'Nope API'], /No REST API Nope API/], [['--api', 'Table API', '--method', 'DELETE'], /no DELETE resource/], [['--api', 'Table API', '--version', 'v9'], /no version v9/],
    [['--api', 'Attachment API', '--tables', 'incident'], /only to the Table API/], [['--global', '--profiles', 'Acme key'], /refuses API key and HMAC profiles on a Global policy/],
    [['--api', 'Table API', '--profiles', 'Old token'], /inactive/], [['--api', 'Table API', '--version', 'latest', '--method', 'GET', '--resource', '/now/table/{tableName}', '--tables', 'incident,cmn_location'], /Active policy Incidents read .* already covers that/]]) {
    const out = await run('create', '--name', 'Locations read', ...(args.includes('--profiles') ? [] : ['--profiles', 'OAuth token']), ...args, ...GUARD, '--yes');
    assert.notEqual(out.exit, 0);
    assert.match(said(out), message);
  }
  assert.equal(writes().length, 0);

  // A policy on every table is not a duplicate of one on named tables, as the platform's rule has it.
  assert.equal((await run('create', '--name', 'All tables read', '--api', 'Table API', '--version', 'latest', '--method', 'GET', '--resource', '/now/table/{tableName}', '--profiles', 'OAuth token', ...GUARD)).data.dry_run, true);
  const args = ['create', '--name', 'Locations read', '--api', 'now/table', '--version', 'latest', '--method', 'get', '--resource', '/now/table/{tableName}', '--tables', 'cmn_location', '--profiles', 'OAuth token,Acme key', ...GUARD];
  const preview = await run(...args);
  assert.deepEqual([preview.data.dry_run, preview.data.policy, writes().length], [true, { name: 'Locations read', active: 'true', api: 'Table API', api_path: 'now/table', version: 'latest', http_method: 'GET', api_resource: '/now/table/{tableName}', api_tablename: 'cmn_location' }, 0]);
  const done = await run(...args, '--yes');
  assert.equal(done.exit, 0, said(done));
  assert.deepEqual(writes().map(w => `${w.method} ${w.pathname.split('/').at(-1)} ${w.urlObject.searchParams.get('sysparm_fields')}`), ['POST sys_auth_profile_mapping sys_id', 'POST sys_auth_profile_mapping sys_id']);
  assert.deepEqual([done.data.verified, done.data.after.accepts], [true, ['access_token', 'api_key']]);

  assert.match(said(await run('update', 'Locations read', '--profiles', 'Acme key,OAuth token', ...GUARD, '--yes')), /already has those values/);
  const update = await run('update', 'Incidents read', '--profiles', 'OAuth token', '--no-active', ...GUARD, '--yes');
  assert.equal(update.exit, 0, said(update));
  assert.deepEqual(writes().slice(2).map(w => `${w.method} ${w.pathname.split('/').at(-2)}`), ['PATCH sys_api_access_policy', 'DELETE sys_auth_profile_mapping']);
  assert.deepEqual([update.data.verified, update.data.after.active, update.data.after.accepts, update.data.profiles.remove.map(p => p.name)], [true, false, ['access_token'], ['Basic']]);

  // A policy that lands without its API is reported, not trusted.
  policyWriter.write = async (sdk, body) => { mock.add('sys_api_access_policy', { ...policy(id('7'), body.name), ...body, api: '' }); return id('7'); };
  const dropped = await run('create', '--name', 'Attachments', '--api', 'Attachment API', '--profiles', 'OAuth token', ...GUARD, '--yes');
  assert.deepEqual([dropped.exit, dropped.data.verified, dropped.data.mismatches], [1, false, ['api']]);
});
