// `jsn basicauth audit`: what still uses Basic Auth, inbound and outbound, each
// with what to replace it with. Every read names its fields, so no password,
// basic_auth_password, username or other secret column is ever requested.

import { errUsage } from './errors.js';
import { timeClause } from './time-window.js';
import { basicAuthReport, raw, text, errorText } from './basic-auth-report.js';

const LIMIT = 200;
const DENIED = 'SNCRestrictBasicAuthUserAuthenticationGate: denied basic-auth API call for interactive-login user [';
const BASIC = 'authentication_typeINbasic,basic_simple^ORuse_basic_auth=true';
const REPLACE = {
  ui_account: 'an OAuth client (client credentials) for this integration, or convert the account to web service access only on its exception row',
  admin_account: 'a dedicated integration account that holds only the roles the integration needs',
  mid_user: 'set web_service_access_only on the MID Server user; mid_server contains snc_basic_auth_api_access, so the MID Server keeps working',
  denied_calls: 'find the client that sends Basic Auth as this account and move it to OAuth or an API key',
  access_policy: 'map the policy to an OAuth or API key inbound authentication profile and remove the Basic Auth one',
  rest: 'an OAuth 2.0 profile (authentication type OAuth 2.0)',
  soap: 'mutual TLS (a protocol profile with mutual authentication) or WS-Security X.509 signing',
  connection: 'an OAuth 2.0 or API key credential on this connection; flows and spokes that use its connection alias move with it',
  credential: 'an OAuth 2.0 or API key credential where the target accepts one; retire it if nothing uses it',
  auth_profile: 'an OAuth 2.0 profile on each REST message that uses it',
};

const LABEL = {
  ui_account: 'Accounts that use Basic Auth and can sign in to the UI',
  admin_account: 'Integration accounts that hold admin',
  mid_user: 'MID Server users that can sign in to the UI',
  denied_calls: 'Accounts whose Basic Auth calls were refused',
  access_policy: 'API access policies that accept Basic Auth',
  rest: 'REST messages and methods that send Basic Auth',
  soap: 'SOAP messages and functions that send Basic Auth',
  connection: 'HTTP connections with a Basic Auth credential',
  credential: 'Basic Auth credentials no HTTP connection uses',
  auth_profile: 'Basic Auth profiles for REST and SOAP messages',
};

function rows(table, query, fields, limit = LIMIT) {
  return sdk => sdk.listStrict(table, new URLSearchParams({ sysparm_query: query, sysparm_fields: fields, sysparm_display_value: 'all', sysparm_limit: String(limit + 1) }));
}

async function source(sdk, sources, name, table, read, limit = LIMIT) {
  try {
    const found = await read(sdk);
    if (!Array.isArray(found) || found.some(row => !row || typeof row !== 'object')) throw new Error(`Malformed ${table} response`);
    sources.push({ source: name, table, readable: true, rows: Math.min(found.length, limit), truncated: found.length > limit });
    return found.slice(0, limit);
  } catch (error) {
    sources.push({ source: name, table, readable: false, error: errorText(error) });
    return [];
  }
}

/**
 * @param {object} sdk
 * @param {{days?: number, now?: number}} options
 */
export async function basicAuthAudit(sdk, { days = 7, now = Date.now() } = {}) {
  if (!Number.isSafeInteger(days) || days < 1 || days > 30) throw errUsage('--days must be an integer from 1 to 30.');
  const sources = [];
  const findings = [];
  const add = (direction, kind, table, row, name, detail, replace = REPLACE[kind]) => findings.push({ direction, kind, table, sys_id: raw(row.sys_id), name, detail, replace_with: replace });

  // Inbound: accounts the platform recorded using Basic Auth.
  const report = await basicAuthReport(sdk, { limit: 1000, now });
  sources.push({ source: 'recorded accounts', table: 'sys_user_basic_auth_exception', readable: report.exception_table.readable, ...(report.exception_table.error ? { error: report.exception_table.error } : { rows: report.counts.total, truncated: report.exception_table.truncated }) });
  const usage = record => `${record.usage_count ?? '?'} Basic Auth call(s), last ${record.last_seen || 'unknown'} UTC; ${record.verdict}: ${record.reason}`;
  const admins = new Set();
  for (const record of report.records) {
    const row = { sys_id: record.user };
    if (record.ui_login) add('inbound', 'ui_account', 'sys_user', row, record.user_name || record.user, `can sign in to the UI and uses Basic Auth (${usage(record)})`);
    if (record.admin) { admins.add(record.user); add('inbound', 'admin_account', 'sys_user', row, record.user_name || record.user, `holds admin and uses Basic Auth (${usage(record)})`); }
  }
  for (const row of await source(sdk, sources, 'web service accounts with admin', 'sys_user_has_role', rows('sys_user_has_role', 'role.name=admin^user.web_service_access_only=true^user.active=true^ORDERBYuser.user_name', 'user,user.user_name'))) {
    const userId = raw(row.user);
    if (!userId || admins.has(userId)) continue;
    admins.add(userId);
    add('inbound', 'admin_account', 'sys_user', { sys_id: userId }, text(row['user.user_name']) || userId, 'web service access only account that holds admin');
  }
  for (const row of await source(sdk, sources, 'MID Server users', 'sys_user_has_role', rows('sys_user_has_role', 'role.name=mid_server^inherited=false^user.active=true^user.web_service_access_only=false^ORDERBYuser.user_name', 'user,user.user_name'))) {
    add('inbound', 'mid_user', 'sys_user', { sys_id: raw(row.user) }, text(row['user.user_name']) || raw(row.user), 'MID Server user that can also sign in to the UI');
  }
  const denied = await source(sdk, sources, `refused Basic Auth calls (${days}d)`, 'syslog',
    rows('syslog', `${timeClause(`${days}d`)}^messageSTARTSWITH${DENIED}^ORDERBYDESCsys_created_on`, 'sys_created_on,message', 1000), 1000);
  const byUser = new Map();
  for (const row of denied) {
    const login = /\[([^\]]*)\]/.exec(raw(row.message))?.[1];
    if (!login) continue;
    const seen = byUser.get(login) || { count: 0, last: raw(row.sys_created_on) };
    byUser.set(login, { count: seen.count + 1, last: seen.last });
  }
  for (const [login, seen] of byUser) add('inbound', 'denied_calls', 'syslog', { sys_id: '' }, login, `${seen.count} Basic Auth call(s) refused in the last ${days} day(s), last ${seen.last} UTC`);

  const basicProfiles = await source(sdk, sources, 'Basic Auth inbound profiles', 'std_http_auth', rows('std_http_auth', 'type=basic_auth^active=true', 'sys_id,name'));
  const profileIds = basicProfiles.map(row => raw(row.sys_id)).filter(Boolean);
  if (profileIds.length) {
    for (const [table, field] of [['sys_auth_profile_mapping', 'api_access_policy'], ['sys_soap_access_policy_auth_profile_mapping', 'soap_api_access_policy']]) {
      for (const row of await source(sdk, sources, `${field === 'api_access_policy' ? 'REST' : 'SOAP'} access policies`, table, rows(table, `inbound_auth_profileIN${profileIds.join(',')}^${field}.active=true`, `${field},inbound_auth_profile`))) {
        add('inbound', 'access_policy', field === 'api_access_policy' ? 'sys_api_access_policy' : 'sys_soap_api_access_policy', { sys_id: raw(row[field]) }, text(row[field]) || raw(row[field]), `active ${field === 'api_access_policy' ? 'REST' : 'SOAP'} API access policy that accepts the Basic Auth profile ${text(row.inbound_auth_profile)}`);
      }
    }
  }

  // Outbound: what this instance sends with a Basic Auth credential.
  const profileUse = new Map();
  const outbound = [
    ['REST messages', 'sys_rest_message', 'sys_id,name,authentication_type,basic_auth_profile,rest_endpoint', 'rest', row => text(row.name)],
    ['REST methods', 'sys_rest_message_fn', 'sys_id,function_name,rest_message,authentication_type,basic_auth_profile,use_mid_server', 'rest', row => `${text(row.rest_message)} / ${text(row.function_name)}`],
    ['SOAP messages', 'sys_soap_message', 'sys_id,name,authentication_type,basic_auth_profile', 'soap', row => text(row.name)],
    ['SOAP functions', 'sys_soap_message_function', 'sys_id,function_name,soap_message,authentication_type,basic_auth_profile,use_mid_server', 'soap', row => `${text(row.soap_message)} / ${text(row.function_name)}`],
  ];
  for (const [name, table, fields, kind, label] of outbound) {
    for (const row of await source(sdk, sources, name, table, rows(table, `${BASIC}^ORDERBYsys_id`, fields))) {
      const profile = raw(row.basic_auth_profile);
      if (profile) profileUse.set(profile, (profileUse.get(profile) || 0) + 1);
      const how = raw(row.authentication_type) === 'basic' && profile ? `the Basic Auth profile ${text(row.basic_auth_profile)}` : raw(row.authentication_type) === 'basic_simple' ? 'a user name and password on the record' : 'Basic Auth';
      add('outbound', kind, table, row, label(row), `sends ${how}${raw(row.use_mid_server) ? ` through MID Server ${text(row.use_mid_server)}` : ''}`);
    }
  }
  const usedCredentials = new Set();
  for (const row of await source(sdk, sources, 'HTTP connections', 'http_connection', rows('http_connection', 'credential.sys_class_name=basic_auth_credentials^ORDERBYname', 'sys_id,name,active,connection_alias,credential'))) {
    usedCredentials.add(raw(row.credential));
    add('outbound', 'connection', 'http_connection', row, text(row.name), `${raw(row.active) === 'true' ? '' : 'inactive; '}uses the Basic Auth credential ${text(row.credential)}${raw(row.connection_alias) ? ` through connection alias ${text(row.connection_alias)}` : ''}`);
  }
  for (const row of await source(sdk, sources, 'Basic Auth credentials', 'basic_auth_credentials', rows('basic_auth_credentials', 'active=true^ORDERBYname', 'sys_id,name,tag,applies_to'))) {
    if (usedCredentials.has(raw(row.sys_id))) continue;
    const alias = raw(row.tag) ? `; credential alias ${text(row.tag)}` : '';
    add('outbound', 'credential', 'basic_auth_credentials', row, text(row.name), `active and used by no HTTP connection; Discovery, a MID Server or a script may use it (applies to ${text(row.applies_to) || 'all'}${alias})`);
  }
  for (const row of await source(sdk, sources, 'Basic Auth profiles', 'sys_auth_profile_basic', rows('sys_auth_profile_basic', 'ORDERBYname', 'sys_id,name'))) {
    const used = profileUse.get(raw(row.sys_id)) || 0;
    add('outbound', 'auth_profile', 'sys_auth_profile_basic', row, text(row.name), used ? `used by ${used} REST or SOAP record(s) above` : 'used by no REST or SOAP record read here', used ? REPLACE.auth_profile : 'retire it once nothing outside REST and SOAP messages uses it');
  }

  const counts = { inbound: findings.filter(f => f.direction === 'inbound').length, outbound: findings.filter(f => f.direction === 'outbound').length };
  const unreadable = sources.filter(s => !s.readable);
  const notes = [...report.notes.filter(note => !note.includes('not in effect'))];
  if (unreadable.length) notes.push(`${unreadable.length} source(s) could not be read, so this audit is incomplete: ${unreadable.map(s => `${s.source} (${s.error})`).join('; ')}.`);
  if (sources.some(s => s.truncated)) notes.push(`Some sources hold more rows than were read (${sources.filter(s => s.truncated).map(s => s.source).join(', ')}).`);
  notes.push('A REST or SOAP API with no access policy accepts Basic Auth from any account the gate lets through; only accounts and policies are checked here.');
  return { days, counts, findings, sources, notes };
}

export function formatBasicAuthAudit(data) {
  const lines = [`Basic Auth audit: ${data.counts.inbound} inbound and ${data.counts.outbound} outbound finding(s); secrets are never read.`];
  for (const direction of ['inbound', 'outbound']) {
    const group = data.findings.filter(f => f.direction === direction);
    lines.push('', direction === 'inbound' ? 'Inbound (Basic Auth into this instance):' : 'Outbound (Basic Auth this instance sends):');
    if (!group.length) lines.push('  none found');
    for (const kind of [...new Set(group.map(f => f.kind))]) {
      const ofKind = group.filter(f => f.kind === kind);
      lines.push(`  ${LABEL[kind]} (${ofKind.length}). Replace with ${REPLACE[kind]}.`);
      for (const f of ofKind) lines.push(`    ${f.name}${f.sys_id ? ` [${f.table} ${f.sys_id}]` : ''}: ${f.detail}${f.replace_with === REPLACE[kind] ? '' : `; ${f.replace_with}`}`);
    }
  }
  if (data.notes.length) lines.push('', ...data.notes.map(note => `note: ${note}`));
  return lines.join('\n');
}
