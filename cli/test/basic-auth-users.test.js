import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { usersCmd } from '../src/commands/users.js';
import { basicauthCmd } from '../src/commands/basicauth.js';
import { basicAuthPolicy, evaluateBasicAuthAccount, resolveDecision } from '../src/basic-auth.js';
import { basicAuthReport, formatBasicAuthReport } from '../src/basic-auth-report.js';
import { basicAuthStatus, formatBasicAuthStatus } from '../src/basic-auth-status.js';
import { basicAuthAudit, formatBasicAuthAudit } from '../src/basic-auth-audit.js';
import { decideBasicAuth, formatDecide, setBasicAuth } from '../src/basic-auth-decide.js';
import { isMutationCommand } from '../src/mutations.js';
import { makeApp } from './support/app-test-helpers.js';
import { captureCommands, findHandler, wrapHandler } from './support/command-test-helpers.js';

const commands = captureCommands(usersCmd(wrapHandler));
const handler = name => findHandler(commands, name);
const USER_A = '46d44a23a9fe19810012d100cca80666';
const USER_B = '46e1c2f0a9fe1981005c9d1f2a2b3c4d';
const NOW = Date.parse('2026-12-01T00:00:00Z');

const properties = [
  { name: 'glide.authenticate.basic_auth.restriction.active', value: 'true' },
  { name: 'glide.authenticate.basic_auth.restriction.enforce', value: 'true' },
  { name: 'glide.authenticate.basic_auth.restriction.enforcement_date', value: '2026-10-15 14:38:12' },
  { name: 'glide.authenticate.basic_auth.restriction.default_decision', value: 'Maintain current login - Basic Auth API and UI login allowed' },
  { name: 'glide.authenticate.basic_auth.allowed_roles', value: 'snc_basic_auth_api_access' },
  { name: 'glide.authenticate.basic_auth.allowed_users', value: '' },
  { name: 'glide.authenticate.basic_auth.allow_wsao', value: 'true' },
  { name: 'glide.authenticate.basic_auth.allow_snc_external', value: 'true' },
  { name: 'glide.authenticate.multifactor.for_integrations', value: 'true' },
];
const withProperty = (name, value, base = properties) => base.map(property => property.name.endsWith(name) ? { ...property, value } : property);
const choices = [
  { value: 'grant', label: 'Maintain current login - Basic Auth API and UI login allowed' },
  { value: 'no_grant', label: 'Revoke Basic Auth API login - Basic Auth API login blocked; UI login allowed' },
  { value: 'converted', label: 'Convert to web service access only account - Basic Auth API login allowed; UI login blocked' },
  { value: 'global', label: 'Apply default from system property' },
];
const userA = { sys_id: USER_A, user_name: 'service.api', name: 'Service API', active: 'true', web_service_access_only: 'false' };
const userB = { sys_id: USER_B, user_name: 'wsao.account', name: 'WSAO Account', active: 'true', web_service_access_only: 'true' };
const rowA = { sys_id: 'exc-a', user: USER_A, decision: 'no_grant', source: 'tracking', action_taken: 'false', usage_count: '4', last_seen: '2026-11-01 10:00:00' };
const rowB = { sys_id: 'exc-b', user: USER_B, decision: 'global', source: 'tracking', action_taken: 'true', usage_count: '1', last_seen: '2026-11-02 10:00:00' };

// Synthetic Table API: each table answers with its rows, or throws the Error given for it.
function sdk(overrides = {}) {
  const calls = [];
  const tables = {
    sys_properties: properties, sys_choice: choices, sys_user_basic_auth_exception: [rowA, rowB], sys_user: [userA, userB],
    sys_user_has_role: [], sys_user_multi_factor_setup: [], sys_trigger: [], ...overrides,
  };
  return {
    calls,
    aggregateCount: async table => { calls.push({ table, count: true }); if (tables.count instanceof Error) throw tables.count; return tables.count ?? 2; },
    listStrict: async (table, params) => {
      const query = Object.fromEntries(params);
      calls.push({ table, query });
      const rows = typeof tables[table] === 'function' ? tables[table](query) : tables[table];
      if (rows instanceof Error) throw rows;
      if (!rows) throw new Error(`unexpected table ${table}`);
      if (table === 'sys_user') return rows.filter(user => query.sysparm_query.slice('sys_idIN'.length).split(',').includes(user.sys_id));
      const offset = Number(query.sysparm_offset || 0);
      return rows.slice(offset, offset + Number(query.sysparm_limit || rows.length));
    },
  };
}
const forbidden = () => Object.assign(new Error('Access forbidden (HTTP 403).'), { status: 403 });

describe('Basic Auth policy rules', () => {
  it('reads switches, places the enforcement date and resolves decisions without turning missing values into false', () => {
    const policy = basicAuthPolicy(properties, NOW);
    assert.equal(policy.active, true);
    assert.equal(policy.enforcement_date, '2026-10-15 14:38:12');
    assert.deepEqual(policy.allowed_roles, ['snc_basic_auth_api_access']);
    assert.deepEqual(policy.allowed_users, []);
    assert.equal(policy.allow_wsao, true);
    assert.equal(policy.mfa_for_integrations, true);
    assert.equal(policy.mode, 'enforcing');
    assert.equal(policy.properties.some(property => property.name.includes('multifactor')), false, 'only basic_auth properties are listed');
    const unenforced = withProperty('restriction.enforce', 'false');
    assert.equal(basicAuthPolicy(unenforced, NOW).mode, 'enforcing', 'a passed enforcement date enforces even with enforce=false');
    assert.equal(basicAuthPolicy(unenforced, Date.parse('2026-10-01T00:00:00Z')).mode, 'tracking');
    assert.equal(basicAuthPolicy(withProperty('restriction.active', 'false'), NOW).mode, 'off');
    const missing = basicAuthPolicy([], NOW);
    assert.equal(missing.active, null);
    assert.equal(missing.allowed_roles, null);
    assert.equal(missing.mode, 'unknown');
    assert.equal(resolveDecision('no_grant', choices).value, 'no_grant');
    assert.equal(resolveDecision('Maintain current login - Basic Auth API and UI login allowed', choices).value, 'grant');
    assert.deepEqual(resolveDecision('something else', choices), { value: null, label: null, raw: 'something else' });
  });

  it('gives each account the gate\'s verdict, in the gate\'s order', () => {
    const base = { sys_id: USER_A, user_name: 'service.api', active: true, web_service_access_only: false };
    const policy = basicAuthPolicy(properties, NOW);
    const tracking = basicAuthPolicy(withProperty('restriction.enforce', 'false'), Date.parse('2026-10-01T00:00:00Z'));
    const pending = decision => ({ decision, action_taken: 'false' });
    for (const [label, args, verdict, reason] of [
      ['WSAO exemption', { user: { ...base, web_service_access_only: true } }, 'allowed', /web service access only/],
      ['WSAO with allow_wsao false', { user: { ...base, web_service_access_only: true }, policy: { ...policy, allow_wsao: false } }, 'blocked', /allow_wsao is false/],
      ['MFA set up', { user: base, mfaEnrolled: true }, 'allowed', /one-time password/],
      ['MFA set up while MFA for integrations is off', { user: base, mfaEnrolled: true, policy: { ...policy, mfa_for_integrations: false } }, 'blocked', /no exemption/],
      ['allowed user sys_id', { user: base, policy: { ...policy, allowed_users: [USER_A] } }, 'allowed', /allowed_users/],
      ['allowed user name, which the gate does not match', { user: base, policy: { ...policy, allowed_users: ['service.api'] } }, 'blocked', /no exemption/],
      ['snc_external allowed', { user: base, roleNames: ['snc_external'] }, 'allowed', /allow_snc_external lets/],
      ['snc_external refused despite an allowed role', { user: base, roleNames: ['snc_external', 'snc_basic_auth_api_access'], policy: { ...policy, allow_snc_external: false } }, 'blocked', /allowed roles do not apply/],
      ['allowed role', { user: base, roleNames: ['snc_basic_auth_api_access'] }, 'allowed', /allowed role snc_basic_auth_api_access/],
      ['no exception row', { user: base }, 'blocked', /no exemption/],
      ['grant still to be carried out', { user: base, exception: pending('grant'), policy: tracking }, 'allowed', /enforcement job grants/],
      ['converted still to be carried out', { user: base, exception: pending('converted'), policy: tracking }, 'allowed', /web service access only/],
      ['apply default resolved from its label', { user: base, exception: pending('global'), policy: tracking }, 'allowed', /enforcement job grants/],
      ['grant left undone after the job ran', { user: base, exception: pending('grant') }, 'blocked', /not carried out/],
      ['grant carried out but the role was removed', { user: base, exception: { decision: 'grant', action_taken: 'true' } }, 'blocked', /no longer holds/],
      ['grant carried out during tracking, role since removed', { user: base, exception: { decision: 'grant', action_taken: 'true' }, policy: tracking }, 'blocked', /no longer holds/],
      ['no_grant decision', { user: base, exception: pending('no_grant'), policy: tracking }, 'blocked', /no_grant/],
      ['unknown decision', { user: base, exception: pending('mystery') }, 'unknown', /not a known choice/],
      ['unknown default', { user: base, exception: pending('global'), policy: { ...policy, default_decision_raw: 'mystery' } }, 'unknown', /default decision is not a known choice/],
      ['unreadable switches', { user: base, policy: basicAuthPolicy([], NOW) }, 'unknown', /switches are not readable/],
      ['missing allowed roles', { user: base, policy: { ...policy, allowed_roles: null } }, 'unknown', /allowed_roles is not configured/],
      ['unreadable user', { user: null }, 'unknown', /not readable/],
    ]) {
      const result = evaluateBasicAuthAccount({ policy, choices, ...args });
      assert.equal(result.verdict, verdict, label);
      assert.match(result.reason, reason, label);
    }
  });
});

describe('users basic-auth', () => {
  it('rejects an invalid limit before reading anything', async () => {
    const s = sdk();
    for (const limit of [0, 1001, 1.5]) {
      await assert.rejects(basicAuthReport(s, { limit }), /--limit must be an integer from 1 to 1000/);
    }
    assert.deepEqual(s.calls, []);
  });

  it('joins every exception row to its user, roles and MFA setup and counts verdicts', async () => {
    const s = sdk({
      sys_user_has_role: [
        { user: USER_A, 'role.name': 'admin', inherited: 'false' },
        { user: USER_A, 'role.name': 'snc_basic_auth_api_access', inherited: 'true' },
        { user: USER_A, 'role.name': 'itil', inherited: 'false' },
      ],
      sys_user_multi_factor_setup: [{ user: USER_B }],
    });
    const data = await basicAuthReport(s, { now: NOW });
    assert.equal(data.policy.in_effect, true);
    assert.equal(data.policy.mode, 'enforcing');
    assert.deepEqual(data.policy.default_decision, { value: 'grant', label: 'Maintain current login - Basic Auth API and UI login allowed', raw: 'Maintain current login - Basic Auth API and UI login allowed' });
    assert.deepEqual(data.counts, { scanned: 2, total: 2, allowed: 2, blocked: 0, unknown: 0, returned: 2 });
    const [a, b] = [USER_A, USER_B].map(id => data.records.find(entry => entry.user === id));
    assert.deepEqual([a.roles, a.admin, a.ui_login, a.mfa_enrolled, a.reason], [['admin', 'itil'], true, true, false, 'holds allowed role snc_basic_auth_api_access']);
    assert.deepEqual([b.roles, b.admin, b.ui_login, b.mfa_enrolled, b.decision.value, b.usage_count], [[], false, false, true, 'global', 1]);
    const query = table => s.calls.find(call => call.table === table).query;
    assert.equal(query('sys_properties').sysparm_query, 'nameSTARTSWITHglide.authenticate.basic_auth.^ORname=glide.authenticate.multifactor.for_integrations');
    assert.equal(query('sys_user_has_role').sysparm_query, `userIN${USER_A},${USER_B}^inherited=false^ORrole.nameINsnc_basic_auth_api_access,snc_external,admin^ORDERBYrole.name`);
    assert.equal(query('sys_user_multi_factor_setup').sysparm_query, `userIN${USER_A},${USER_B}`);
    assert.equal(query('sys_user_multi_factor_setup').sysparm_fields, 'user');
  });

  it('reports a recorded no_grant account as blocked and filters with --blocked', async () => {
    const all = await basicAuthReport(sdk({ sys_user: [userA] }), { now: NOW });
    assert.equal(all.records[0].verdict, 'blocked');
    assert.equal(all.counts.blocked, 1);
    const filtered = await basicAuthReport(sdk({ sys_user: [userA] }), { blocked: true, now: NOW });
    assert.equal(filtered.records.length, 1);
    assert.equal(filtered.filters.blocked, true);
  });

  it('keeps the policy answer when the exception table refuses the read, and counts no MFA it could not read', async () => {
    const refused = await basicAuthReport(sdk({ sys_user_basic_auth_exception: forbidden() }), { now: NOW });
    assert.equal(refused.exception_table.readable, false);
    assert.match(refused.exception_table.error, /HTTP 403/);
    assert.deepEqual(refused.records, []);
    assert.equal(refused.counts.total, 0);
    assert.equal(refused.policy.active, true);
    const noMfa = await basicAuthReport(sdk({ sys_user_multi_factor_setup: forbidden(), sys_user: [userA], sys_user_basic_auth_exception: [{ ...rowA, decision: 'grant', action_taken: 'true' }] }), { now: NOW });
    assert.equal(noMfa.records[0].mfa_enrolled, null);
    assert.equal(noMfa.records[0].verdict, 'blocked');
    assert.ok(noMfa.notes.some(note => note.includes('MFA setup could not be read')));
  });

  it('prints switches, counts, roles and reasons for a human', async () => {
    const data = await basicAuthReport(sdk({ sys_user_has_role: [{ user: USER_A, 'role.name': 'itil', inherited: 'false' }] }), { now: NOW });
    const formatted = formatBasicAuthReport(data);
    assert.match(formatted, /Basic Auth restriction: active=true, enforce=true, in effect; enforcement date 2026-10-15 14:38:12 UTC/);
    assert.match(formatted, /Default decision: grant \(Maintain current login/);
    assert.match(formatted, /1 blocked, 1 allowed, 0 unknown/);
    assert.match(formatted, /service\.api {3}yes {2}no {3}no {5}4 {6}2026-11-01 10:00:00 {2}no_grant {3}blocked/);
    assert.match(formatted, /roles: itil/);
  });

  it('shows what enforcement will do while tracking, counting decisions the job will carry out', async () => {
    const tracking = withProperty('restriction.enforce', 'false');
    const data = await basicAuthReport(sdk({ sys_properties: tracking, sys_user: [userA], sys_user_basic_auth_exception: [{ ...rowA, decision: 'grant' }] }), { now: Date.parse('2026-10-01T00:00:00Z') });
    assert.equal(data.policy.in_effect, false);
    assert.ok(data.notes.some(note => note.includes('not in effect')));
    assert.equal(data.records[0].verdict, 'allowed');
    assert.match(data.records[0].reason, /enforcement job grants/);
  });

  it('is registered on users and returns the report through app.ok', async () => {
    assert.deepEqual(commands.map(c => c.command).sort(), ['access <identifier>', 'basic-auth', 'create', 'delete <identifier>', 'list', 'password <identifier>', 'roles <identifier>', 'show <identifier>', 'unlock <identifier>', 'update <identifier>']);
    const app = makeApp({ sdk: sdk({ sys_user: [userA] }) });
    await handler('basic-auth')({ app, blocked: false, limit: 200 });
    const data = app.lastOk.data;
    assert.equal(data.table, 'sys_user_basic_auth_exception');
    assert.equal(app.lastOk.opts.summary, 'Basic Auth restriction active=true, enforce=true; 2 exception row(s): 1 blocked, 0 allowed, 1 unknown');
    assert.equal(Object.keys(data).includes('_formatted'), false);
  });
});

describe('basicauth', () => {
  const family = captureCommands(basicauthCmd(wrapHandler));

  it('says in plain words what happens to a Basic Auth call, and checks each setting against the recommended value', async () => {
    const enforcing = await basicAuthStatus(sdk(), { now: NOW });
    assert.equal(enforcing.mode, 'enforcing');
    assert.match(enforcing.explanation, /refused unless the account is web service access only, has MFA set up and sends a one-time password, holds snc_basic_auth_api_access, or holds snc_external/);
    assert.deepEqual(enforcing.hardening.map(row => [row.setting, row.ok]), [['active', true], ['default-decision', false], ['allowed-roles', true], ['allowed-users', true], ['allow-snc-external', false]]);
    assert.deepEqual(enforcing.exception_rows, { readable: true, count: 2 });
    assert.match(formatBasicAuthStatus(enforcing), /Enforcement job: not scheduled/);
    assert.match(formatBasicAuthStatus(enforcing), /fix {2}allow-snc-external: true \(recommended false\)/);

    const broad = await basicAuthStatus(sdk({ sys_properties: withProperty('allowed_roles', 'snc_basic_auth_api_access,itil') }), { now: NOW });
    assert.match(broad.hardening.find(row => row.setting === 'allowed-roles').why, /itil is held widely/);

    const job = { sys_id: 'b'.repeat(32), name: 'SNCRestrictBasicAuth scheduled enforcement', next_action: '2027-01-15 00:00:00' };
    const later = withProperty('restriction.enforce', 'false', withProperty('restriction.enforcement_date', '2027-01-15 00:00:00'));
    const tracking = await basicAuthStatus(sdk({ sys_properties: later, sys_trigger: [job] }), { now: NOW });
    assert.equal(tracking.mode, 'tracking');
    assert.match(tracking.explanation, /still work.*until 2027-01-15 00:00:00 UTC/);
    assert.deepEqual(tracking.enforcement_job, { readable: true, scheduled: true, sys_id: job.sys_id, next_action: '2027-01-15 00:00:00' });

    const refused = await basicAuthStatus(sdk({ sys_properties: forbidden(), sys_trigger: forbidden(), count: forbidden() }), { now: NOW });
    assert.equal(refused.mode, 'unknown');
    assert.deepEqual(refused.hardening, [], 'an unreadable policy is not reported as hardened');
    assert.equal(refused.enforcement_job.readable, false);
    assert.equal(refused.exception_rows.readable, false);
    const absent = await basicAuthStatus(sdk({ sys_properties: [] }), { now: NOW });
    assert.deepEqual([absent.mode, absent.hardening], ['unknown', []], 'an instance without the restriction has nothing to fix');
    const noMfa = await basicAuthStatus(sdk({ sys_properties: withProperty('multifactor.for_integrations', 'false') }), { now: NOW });
    assert.doesNotMatch(noMfa.explanation, /one-time password/);
  });

  const auditTables = {
    sys_user_has_role: query => query.sysparm_query.startsWith('role.name=admin') ? [{ user: USER_B, 'user.user_name': 'wsao.account' }]
      : query.sysparm_query.startsWith('role.name=mid_server') ? [{ user: 'c'.repeat(32), 'user.user_name': 'mid.user' }]
        : [{ user: USER_A, 'role.name': 'admin', inherited: 'false' }],
    syslog: [
      { sys_created_on: '2026-11-30 10:00:00', message: 'SNCRestrictBasicAuthUserAuthenticationGate: denied basic-auth API call for interactive-login user [legacy.client] under enforce=true' },
      { sys_created_on: '2026-11-29 10:00:00', message: 'SNCRestrictBasicAuthUserAuthenticationGate: denied basic-auth API call for interactive-login user [legacy.client] under enforce=true' },
    ],
    std_http_auth: [{ sys_id: 'd'.repeat(32), name: 'BasicAuth' }],
    sys_auth_profile_mapping: [{ api_access_policy: { value: 'e'.repeat(32), display_value: 'Table API policy' }, inbound_auth_profile: { value: 'd'.repeat(32), display_value: 'BasicAuth' } }],
    sys_soap_access_policy_auth_profile_mapping: forbidden(),
    sys_rest_message: [{ sys_id: '1'.repeat(32), name: 'Legacy CRM', authentication_type: 'basic', basic_auth_profile: { value: '9'.repeat(32), display_value: 'CRM profile' } }],
    sys_rest_message_fn: [{ sys_id: '2'.repeat(32), rest_message: { value: '1'.repeat(32), display_value: 'Legacy CRM' }, function_name: 'get', authentication_type: 'basic_simple', use_mid_server: { value: 'f'.repeat(32), display_value: 'mid01' } }],
    sys_soap_message: [],
    sys_soap_message_function: [],
    http_connection: [{ sys_id: '3'.repeat(32), name: 'Okta - connection', active: 'true', connection_alias: { value: '4'.repeat(32), display_value: 'x_acme.Okta' }, credential: { value: '5'.repeat(32), display_value: 'Okta credential' } }],
    basic_auth_credentials: [{ sys_id: '5'.repeat(32), name: 'Okta credential' }, { sys_id: '6'.repeat(32), name: 'Old discovery credential', applies_to: 'all' }],
    sys_auth_profile_basic: [{ sys_id: '9'.repeat(32), name: 'CRM profile' }, { sys_id: '8'.repeat(32), name: 'Unused profile' }],
  };

  it('names what still uses Basic Auth, inbound and outbound, with what replaces it, and never asks for a secret', async () => {
    const s = sdk(auditTables);
    const data = await basicAuthAudit(s, { now: NOW });
    assert.deepEqual(data.findings.map(f => `${f.direction} ${f.kind} ${f.name}`), [
      'inbound ui_account service.api', 'inbound admin_account service.api', 'inbound admin_account wsao.account', 'inbound mid_user mid.user',
      'inbound denied_calls legacy.client', 'inbound access_policy Table API policy',
      'outbound rest Legacy CRM', 'outbound rest Legacy CRM / get', 'outbound connection Okta - connection',
      'outbound credential Old discovery credential', 'outbound auth_profile CRM profile', 'outbound auth_profile Unused profile',
    ]);
    const by = name => data.findings.find(f => f.name === name);
    assert.equal(by('legacy.client').detail, '2 Basic Auth call(s) refused in the last 7 day(s), last 2026-11-30 10:00:00 UTC');
    assert.equal(by('Table API policy').sys_id, 'e'.repeat(32));
    assert.match(by('Legacy CRM / get').detail, /a user name and password on the record through MID Server mid01/);
    assert.match(by('Okta - connection').replace_with, /connection alias move with it/);
    assert.match(by('CRM profile').detail, /used by 1 REST or SOAP record/);
    assert.deepEqual(data.counts, { inbound: 6, outbound: 6 });
    assert.ok(data.notes.some(note => note.includes('SOAP access policies (Access forbidden (HTTP 403).)')), 'an unreadable source is named, not reported as clean');
    const noRoles = await basicAuthAudit(sdk({ ...auditTables, sys_user_has_role: forbidden() }), { now: NOW });
    assert.ok(noRoles.notes.some(note => note.includes('Role membership could not be read')), 'unreadable roles are not a clean result');
    for (const call of s.calls.filter(c => c.query?.sysparm_fields)) assert.doesNotMatch(call.query.sysparm_fields, /password|passphrase|key|secret|token|username|basic_auth_user/, call.table);
    assert.match(s.calls.find(c => c.table === 'syslog').query.sysparm_query, /^sys_created_onRELATIVEGE@dayofweek@ago@7\^messageSTARTSWITHSNCRestrictBasicAuthUserAuthenticationGate: denied/);
    const text = formatBasicAuthAudit(data);
    assert.match(text, /Accounts whose Basic Auth calls were refused \(1\)\. Replace with find the client/);
    assert.match(text, /Unused profile \[sys_auth_profile_basic 8{32}\]: used by no REST or SOAP record read here; retire it/);

    const none = sdk();
    for (const days of [0, 31, 1.5]) await assert.rejects(basicAuthAudit(none, { days }), /--days must be an integer from 1 to 30/);
    assert.deepEqual(none.calls, []);
  });

  it('registers the reads as read-only and decide and set as mutations, and answers through app.ok', async () => {
    assert.deepEqual(family.map(c => c.command), ['status', 'users', 'audit', 'decide <user> <decision>', 'set <setting> <value>']);
    for (const sub of ['status', 'users', 'audit', 'decide', 'set']) assert.equal(isMutationCommand({ _: ['basicauth', sub] }), ['decide', 'set'].includes(sub), sub);
    const run = async (name, argv) => { const app = makeApp({ sdk: sdk(auditTables) }); await findHandler(family, name)({ app, ...argv }); return app.lastOk; };
    assert.match((await run('status', {})).opts.summary, /^Basic Auth restriction: enforcing \(enforcement date 2026-10-15 14:38:12 UTC\); 2 setting\(s\) differ from the recommended value$/);
    assert.match((await run('users', { blocked: true, limit: 200 })).opts.summary, /2 exception row\(s\)/);
    assert.equal((await run('audit', { days: 7 })).opts.summary, '6 inbound and 6 outbound Basic Auth finding(s); 1 source(s) not readable');
  });

  // A small stateful Table API for the writes: simple encoded queries, rows merged on update.
  const ADMIN = 'a'.repeat(32);
  const ROLE_ID = 'e88934270a674eaf69ee1cc53ac89f2e';
  function store(seed = {}, { fail = {} } = {}) {
    const db = structuredClone({
      sys_properties: properties.map((property, index) => ({ sys_id: String(index).padStart(32, '0'), ...property })),
      sys_choice: choices.map(choice => ({ ...choice, name: 'sys_user_basic_auth_exception', element: 'decision', language: 'en', inactive: 'false' })), sys_trigger: [], sys_user_multi_factor_setup: [],
      sys_user: [userA, { sys_id: ADMIN, user_name: 'admin', name: 'System Administrator', active: 'true', web_service_access_only: 'false', identity_type: 'human' }],
      sys_user_role: [{ sys_id: ROLE_ID, name: 'snc_basic_auth_api_access' }, { sys_id: 'r'.repeat(32), name: 'itil' }],
      sys_user_has_role: [],
      sys_user_basic_auth_exception: [{ sys_id: 'x'.repeat(32), user: USER_A, decision: 'grant', action_taken: 'false' }, { sys_id: 'y'.repeat(32), user: ADMIN, decision: 'grant', action_taken: 'false' }],
      ...seed,
    });
    const writes = [];
    const match = (row, query) => query.split('^').filter(term => term && !term.startsWith('ORDERBY') && !term.startsWith('OR')).every(term => {
      const [, field, op, value] = /^([\w.]+?)(IN|STARTSWITH|=)(.*)$/.exec(term) || [];
      const have = String(row[field] ?? '');
      return !field || (op === 'IN' ? value.split(',').includes(have) : op === 'STARTSWITH' ? have.startsWith(value) : have === value);
    });
    const guard = (table, verb) => { const error = fail[`${table}:${verb}`]; if (error) throw error; };
    return {
      db, writes,
      getCurrentUser: async () => ({ sys_id: ADMIN, user_name: 'admin' }),
      aggregateCount: async () => 0,
      listStrict: async (table, params) => {
        const query = Object.fromEntries(params);
        return (db[table] || []).filter(row => match(row, query.sysparm_query || '')).slice(0, Number(query.sysparm_limit || 1000));
      },
      create: async (table, data) => {
        guard(table, 'create');
        const row = { sys_id: `new${writes.length}`.padEnd(32, '0'), ...data, ...(table === 'sys_user_has_role' ? { 'role.name': db.sys_user_role.find(r => r.sys_id === data.role)?.name, inherited: 'false' } : {}) };
        writes.push({ verb: 'create', table, data });
        db[table].push(row);
        return row;
      },
      update: async (table, id, data, opts) => {
        guard(table, 'update');
        writes.push({ verb: 'update', table, id, data, method: opts?.method });
        Object.assign(db[table].find(row => row.sys_id === id), data);
      },
    };
  }

  it('decide refuses before writing anything: a bad decision or user, its own account, an account with no row, and a row already carried out', async () => {
    const s = store({ sys_user_basic_auth_exception: [{ sys_id: 'x'.repeat(32), user: USER_A, decision: 'grant', action_taken: 'true' }, { sys_id: 'y'.repeat(32), user: ADMIN, decision: 'grant', action_taken: 'false' }] });
    await assert.rejects(decideBasicAuth(s, 'service.api', 'allow'), /Decision must be one of maintain, revoke, wsao, default/);
    await assert.rejects(decideBasicAuth(s, 'a^b', 'maintain'), /Give a user name or 32-character sys_id/);
    await assert.rejects(decideBasicAuth(s, 'admin', 'revoke'), /admin is the account this profile signs in as/);
    await assert.rejects(decideBasicAuth(s, 'nobody', 'maintain'), /not found/);
    await assert.rejects(decideBasicAuth(s, 'service.api', 'revoke', { yes: true }), error => /was already carried out, and the platform locks the row/.test(error.message) && /jsn userroles remove --role snc_basic_auth_api_access --user service\.api/.test(error.hint));
    s.db.sys_user_basic_auth_exception = [];
    await assert.rejects(decideBasicAuth(s, USER_A, 'maintain', { yes: true }), /has no Basic Auth exception row/);
    assert.deepEqual(s.writes, []);
  });

  it('decide writes what Execute decision writes, in an order a refused row stops first, and reads it all back', async () => {
    const preview = await decideBasicAuth(store(), 'service.api', 'maintain', { now: NOW });
    assert.equal(preview.dry_run, true);
    assert.deepEqual(preview.steps.map(step => step.action), ['record_decision', 'grant_role', 'mark_carried_out']);
    assert.deepEqual(preview.rerun, ['basicauth', 'decide', 'service.api', 'maintain', '--yes']);

    const granted = store();
    const done = await decideBasicAuth(granted, 'service.api', 'maintain', { yes: true, now: NOW });
    assert.deepEqual(granted.writes.map(w => [w.verb, w.table, w.data]), [
      ['update', 'sys_user_basic_auth_exception', { decision: 'grant' }],
      ['create', 'sys_user_has_role', { user: USER_A, role: ROLE_ID, state: 'active' }],
      ['update', 'sys_user_basic_auth_exception', { action_taken: 'true' }],
    ]);
    assert.ok(granted.writes.filter(w => w.verb === 'update').every(w => w.method === 'PATCH'));
    assert.deepEqual([done.verdict_before.verdict, done.verdict_after.verdict], ['blocked', 'allowed']);
    assert.match(formatDecide(done), /^Decided maintain \(grant\) for service\.api; it was grant\.\nBefore: blocked/);

    const twice = store({ sys_user_has_role: [1, 2].map(n => ({ sys_id: String(n).repeat(32), user: USER_A, role: ROLE_ID, 'role.name': 'snc_basic_auth_api_access', inherited: 'false' })) });
    await decideBasicAuth(twice, 'service.api', 'maintain', { yes: true, now: NOW });
    assert.deepEqual(twice.writes.map(w => w.data), [{ decision: 'grant' }, { action_taken: 'true' }], 'a role held twice is held');
    const custom = store({ sys_properties: withProperty('allowed_roles', 'x_acme.integration').map((p, i) => ({ sys_id: String(i).padStart(32, '0'), ...p })) });
    const customDone = await decideBasicAuth(custom, 'service.api', 'maintain', { yes: true, now: NOW });
    assert.equal(custom.writes.length, 3, 'grants and reads back snc_basic_auth_api_access when another role is the allowed one');
    assert.equal(customDone.dry_run, false);

    const converted = store();
    await decideBasicAuth(converted, 'service.api', 'wsao', { yes: true, now: NOW });
    assert.deepEqual(converted.writes[1], { verb: 'update', table: 'sys_user', id: USER_A, data: { web_service_access_only: 'true' }, method: 'PATCH' }, 'identity_type is written only where the user record has it');

    const revoked = store({ sys_user_has_role: [{ sys_id: 'h'.repeat(32), user: USER_A, role: ROLE_ID, 'role.name': 'snc_basic_auth_api_access', inherited: 'false' }] });
    const revoke = await decideBasicAuth(revoked, 'service.api', 'revoke', { yes: true, now: NOW });
    assert.deepEqual(revoked.writes.map(w => w.data), [{ decision: 'no_grant' }, { action_taken: 'true' }], 'revoke changes no role');
    assert.match(revoke.warnings[0], /still passes \(holds allowed role snc_basic_auth_api_access\)/);

    const byDefault = store({ sys_properties: withProperty('default_decision', 'Revoke Basic Auth API login - Basic Auth API login blocked; UI login allowed').map((p, i) => ({ sys_id: String(i).padStart(32, '0'), ...p })) });
    const applied = await decideBasicAuth(byDefault, 'service.api', 'default', { yes: true, now: NOW });
    assert.equal(applied.decision.effective, 'no_grant');
    assert.deepEqual(byDefault.writes.map(w => w.data), [{ decision: 'global' }, { action_taken: 'true' }]);

    const refused = store({}, { fail: { 'sys_user_basic_auth_exception:update': forbidden() } });
    await assert.rejects(decideBasicAuth(refused, 'service.api', 'maintain', { yes: true, now: NOW }), error => /Nothing was written/.test(error.message) && /--elevate security_admin/.test(error.hint));
    assert.deepEqual(refused.writes, []);

    const lost = store();
    lost.create = async () => ({});
    await assert.rejects(decideBasicAuth(lost, 'service.api', 'maintain', { yes: true, now: NOW }), /read-back disagrees: service\.api does not hold snc_basic_auth_api_access/);
  });

  it('set checks the value first, stores what the gate reads, and reads it back', async () => {
    const s = store();
    for (const [setting, value, message] of [
      ['enforce', 'true', /Setting must be one of/], ['allow-wsao', 'yes', /true or false/], ['default-decision', 'grant', /maintain, revoke or wsao/],
      ['allowed-roles', 'snc_basic_auth_api_access,missing', /No role is named missing/], ['allowed-users', 'nobody', /not found/],
      ['enforcement-date', '2026-11-30 00:00:00', /must be in the future/], ['enforcement-date', '2027-02-30 00:00:00', /UTC date and time/],
    ]) await assert.rejects(setBasicAuth(s, setting, value, { yes: true, now: NOW }), message, `${setting} ${value}`);
    assert.deepEqual(s.writes, []);
    const unread = store();
    let reads = 0;
    unread.listStrict = async () => { reads += 1; return []; };
    for (const [setting, value] of [['allow-wsao', 'yes'], ['default-decision', 'grant'], ['enforcement-date', '2026-11-30 00:00:00'], ['allowed-roles', 'a b'], ['allowed-users', 'x=y']]) {
      await assert.rejects(setBasicAuth(unread, setting, value, { yes: true, now: NOW }), /takes|must be/, setting);
    }
    assert.equal(reads, 0, 'a malformed value is refused before the first request');

    s.db.sys_properties.find(p => p.name.endsWith('default_decision')).choices = 'Maintain current login - Basic Auth API and UI login allowed,\nRevoke Basic Auth API login - Basic Auth API login blocked; UI login allowed';
    const preview = await setBasicAuth(s, 'default-decision', 'revoke', { now: NOW });
    assert.deepEqual([preview.dry_run, preview.to], [true, 'Revoke Basic Auth API login - Basic Auth API login blocked; UI login allowed']);
    assert.deepEqual(preview.rerun, ['basicauth', 'set', 'default-decision', 'revoke', '--yes']);
    const users = await setBasicAuth(s, 'allowed-users', 'service.api', { yes: true, now: NOW });
    assert.deepEqual([users.written, users.to, s.writes[0].data, s.writes[0].method], [true, USER_A, { value: USER_A }, 'PATCH']);
    const same = await setBasicAuth(s, 'allowed-users', USER_A, { yes: true, now: NOW });
    assert.deepEqual([same.changed, same.written, s.writes.length], [false, false, 1]);
    assert.match((await setBasicAuth(s, 'allowed-roles', 'snc_basic_auth_api_access,itil', { now: NOW })).warnings[0], /itil is held widely/);

    const date = await setBasicAuth(store(), 'enforcement-date', '2027-01-15 00:00:00', { now: NOW });
    assert.match(date.warnings[0], /turns restriction.enforce off and schedules the enforcement job/);
    await assert.rejects(setBasicAuth(store(), 'enforcement-date', '2027-01-15 00:00:00', { yes: true, now: NOW }), /but the enforcement job is not scheduled/);
    const ignored = store();
    ignored.update = async () => {};
    await assert.rejects(setBasicAuth(ignored, 'allow-wsao', 'false', { yes: true, now: NOW }), /reads back as "true", not "false"/);
  });
});
