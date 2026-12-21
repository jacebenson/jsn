// Application registries (oauth_entity): inbound OAuth clients, outbound OAuth providers and OIDC providers, read-only.
// client_secret, salt and every token are never requested: each read names its fields, and tokens are only counted.
import { errNotFound, errUsage } from './errors.js';

export const SYS_ID = /^[0-9a-f]{32}$/;
export const raw = value => value && typeof value === 'object' ? String(value.value ?? '') : String(value ?? '');
export const shown = value => value && typeof value === 'object' ? String(value.display_value ?? value.value ?? '') : String(value ?? '');
// The platform refuses a client credentials token request unless this property is true, and an instance does not ship it.
export const CC_PROPERTY = 'glide.oauth.inbound.client.credential.grant_type.enabled';
const FIELDS = 'sys_id,name,type,sys_class_name,active,client_id,inbound_grant_type,default_grant_type,access_token_lifespan,refresh_token_lifespan,'
  + 'extend_refresh_token_expiry,scope_restriction_status,user,redirect_url,public_client,token_format,restricted_binding,token_url,sys_scope';
const TYPES = { client: 'type=client^sys_class_name=oauth_entity', provider: 'type=oauth_provider', oidc: 'sys_class_name=oauth_oidc_entity', all: '' };
export const LIST_LIMIT = 200, AUDIT_LIMIT = 500, INACTIVE_LIMIT = 50, DEFAULT_MAX_REFRESH_DAYS = 100;
const malformed = message => Object.assign(new Error(message), { code: 'malformed_response' });
const int = value => /^-?\d+$/.test(raw(value).replace(/,/g, '')) ? Number(raw(value).replace(/,/g, '')) : null;
const days = seconds => seconds === null ? 'unset' : seconds % 86400 === 0 ? `${seconds / 86400} day(s)` : `${seconds} s`;

export async function read(sdk, table, query, fields, limit, offset = 0) {
  const rows = await sdk.listStrict(table, new URLSearchParams({ sysparm_query: query, sysparm_fields: fields, sysparm_display_value: 'all', sysparm_exclude_reference_link: 'true', sysparm_limit: String(limit), sysparm_offset: String(offset) }));
  if (rows.some(row => !row || typeof row !== 'object' || Array.isArray(row) || !SYS_ID.test(raw(row.sys_id)))) throw malformed(`Malformed ${table} response: expected rows with sys_ids`);
  return rows;
}

const kindOf = row => raw(row.sys_class_name) === 'oauth_oidc_entity' ? 'oidc' : raw(row.type) === 'client' ? 'client' : raw(row.type) === 'oauth_provider' ? 'provider' : raw(row.type) || 'unknown';
function registry(row) {
  return { sys_id: raw(row.sys_id), name: raw(row.name), kind: kindOf(row), type: shown(row.type), active: raw(row.active) === 'true', client_id: raw(row.client_id) || null,
    inbound_grant_type: raw(row.inbound_grant_type) || null, default_grant_type: raw(row.default_grant_type) || null,
    access_token_lifespan: int(row.access_token_lifespan), refresh_token_lifespan: int(row.refresh_token_lifespan), refresh_extends_on_use: raw(row.extend_refresh_token_expiry) === 'true',
    scope_restriction: raw(row.scope_restriction_status) || null, user: raw(row.user) ? { sys_id: raw(row.user), name: shown(row.user) } : null,
    redirect_urls: raw(row.redirect_url).split(',').map(url => url.trim()).filter(Boolean), public_client: raw(row.public_client) === 'true',
    token_format: raw(row.token_format) || null, enforce_token_restrictions: raw(row.restricted_binding) === 'true', token_url: raw(row.token_url) || null, scope: shown(row.sys_scope) || null };
}

// Auth scopes (oauth_entity_auth_scope_mapping) for a page of registries, joined on the raw registry sys_id.
export async function authScopes(sdk, ids) {
  if (!ids.length) return new Map();
  const rows = await read(sdk, 'oauth_entity_auth_scope_mapping', `oauth_entityIN${ids.join(',')}^ORDERBYsys_id`, 'sys_id,oauth_entity,auth_scope', 1001);
  if (rows.length > 1000) throw malformed('More than 1000 auth scope mappings on one page of registries; narrow the page with --limit.');
  const byId = new Map(ids.map(id => [id, []]));
  for (const row of rows) {
    if (!byId.has(raw(row.oauth_entity))) throw malformed(`oauth_entity_auth_scope_mapping ${raw(row.sys_id)} names a registry that was not asked for`);
    byId.get(raw(row.oauth_entity)).push({ mapping: raw(row.sys_id), sys_id: raw(row.auth_scope), name: shown(row.auth_scope) });
  }
  return byId;
}

export async function listRegistries(sdk, { type = 'all', active = false, limit = 50, offset = 0 } = {}) {
  if (!Object.hasOwn(TYPES, type)) throw errUsage(`--type must be ${Object.keys(TYPES).join(', ')}.`);
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > LIST_LIMIT) throw errUsage(`--limit must be an integer from 1 to ${LIST_LIMIT}.`);
  if (!Number.isSafeInteger(offset) || offset < 0) throw errUsage('--offset must be a nonnegative integer.');
  const query = [TYPES[type], active ? 'active=true' : '', 'ORDERBYname^ORDERBYsys_id'].filter(Boolean).join('^');
  const rows = await read(sdk, 'oauth_entity', query, FIELDS, limit + 1, offset);
  const page = rows.slice(0, limit).map(registry);
  const scopes = await authScopes(sdk, page.map(r => r.sys_id));
  for (const r of page) r.auth_scopes = scopes.get(r.sys_id).map(({ sys_id, name }) => ({ sys_id, name }));
  const more = rows.length > limit;
  return { registries: page, count: page.length, pagination: { limit, offset, has_more: more, next_offset: more ? offset + limit : null } };
}

// One registry by sys_id, client_id or exact name; a name or id that matches two is refused.
export async function findRegistry(sdk, identifier) {
  if (typeof identifier !== 'string' || !identifier.trim() || /[\^\r\n]/.test(identifier)) throw errUsage('Name a registry by its name, sys_id or client ID, with no ^ or line breaks.');
  const id = identifier.trim();
  // A 32-character id is a sys_id or a client ID; the client ID is looked up only when no sys_id matches.
  let rows = await read(sdk, 'oauth_entity', SYS_ID.test(id) ? `sys_id=${id}` : `name=${id}^ORDERBYsys_id`, FIELDS, 3);
  if (!rows.length && SYS_ID.test(id)) rows = await read(sdk, 'oauth_entity', `client_id=${id}^ORDERBYsys_id`, FIELDS, 3);
  if (!rows.length) throw errNotFound('Application registry', id);
  if (rows.length > 1) throw errUsage(`${rows.length} registries match ${id} (${rows.map(row => `${raw(row.name)} [${raw(row.sys_id)}]`).join(', ')}). Pass a sys_id.`);
  const found = registry(rows[0]);
  if (!(found.sys_id === id || found.client_id === id || found.name === id)) throw malformed(`oauth_entity returned ${found.sys_id}, which is not ${id}`);
  return found;
}

export async function propertyValue(sdk, name) {
  const rows = await sdk.listStrict('sys_properties', new URLSearchParams({ sysparm_query: `name=${name}`, sysparm_fields: 'name,value', sysparm_limit: '2' }));
  if (rows.length > 1 || rows.some(row => raw(row.name) !== name)) throw malformed(`sys_properties returned rows other than ${name}`);
  return rows.length ? raw(rows[0].value) : null;
}

// What still points at a registry: inbound auth profiles, and through its OAuth profiles the credentials and REST
// messages that use it. Tokens are counted, never read.
export async function references(sdk, sysId) {
  const profiles = (await read(sdk, 'oauth_entity_profile', `oauth_entity=${sysId}^ORDERBYname`, 'sys_id,name,grant_type,default,oauth_entity', 101)).map(row => {
    if (raw(row.oauth_entity) !== sysId) throw malformed(`oauth_entity_profile ${raw(row.sys_id)} belongs to another registry`);
    return { sys_id: raw(row.sys_id), name: raw(row.name), grant_type: raw(row.grant_type) || null, default: raw(row.default) === 'true' };
  });
  if (profiles.length > 100) throw malformed(`More than 100 OAuth profiles on registry ${sysId}`);
  const ids = profiles.map(p => p.sys_id).join(',');
  const used = [];
  const add = (table, rows, name) => used.push(...rows.map(row => ({ table, sys_id: raw(row.sys_id), name: name(row) })));
  add('std_http_auth', await read(sdk, 'std_http_auth', `oauth_entity=${sysId}`, 'sys_id,name', 50), row => raw(row.name));
  if (ids) {
    add('oauth_2_0_credentials', await read(sdk, 'oauth_2_0_credentials', `oauth_entity_profileIN${ids}`, 'sys_id,name', 50), row => raw(row.name));
    add('sys_rest_message', await read(sdk, 'sys_rest_message', `oauth2_profileIN${ids}`, 'sys_id,name', 50), row => raw(row.name));
    add('sys_rest_message_fn', await read(sdk, 'sys_rest_message_fn', `oauth2_profileIN${ids}`, 'sys_id,function_name,rest_message', 50), row => `${shown(row.rest_message)} / ${raw(row.function_name)}`);
  }
  const liveTokens = await sdk.aggregateCount('oauth_credential', `peer=${sysId}^expires>javascript:gs.nowNoTZ()`, { strict: true });
  return { profiles, used_by: used, live_tokens: liveTokens };
}

export async function showRegistry(sdk, identifier) {
  const r = await findRegistry(sdk, identifier);
  r.auth_scopes = (await authScopes(sdk, [r.sys_id])).get(r.sys_id).map(({ sys_id, name }) => ({ sys_id, name }));
  r.oauth_scopes = (await read(sdk, 'oauth_entity_scope', `oauth_entity=${r.sys_id}^ORDERBYname`, 'sys_id,name,oauth_entity_scope', 100)).map(row => ({ sys_id: raw(row.sys_id), name: raw(row.name), scope: raw(row.oauth_entity_scope) }));
  Object.assign(r, await references(sdk, r.sys_id));
  if (r.kind === 'client' && r.inbound_grant_type === 'client_credential') r.client_credentials_enabled = await propertyValue(sdk, CC_PROPERTY) === 'true';
  return r;
}

const WIDE = new Set(['unrestricted', 'useraccount']);
export async function auditRegistries(sdk, { maxRefreshDays = DEFAULT_MAX_REFRESH_DAYS } = {}) {
  if (!Number.isSafeInteger(maxRefreshDays) || maxRefreshDays < 1 || maxRefreshDays > 3650) throw errUsage('--max-refresh-days must be an integer from 1 to 3650.');
  const rows = await read(sdk, 'oauth_entity', 'ORDERBYname^ORDERBYsys_id', FIELDS, AUDIT_LIMIT + 1);
  const all = rows.slice(0, AUDIT_LIMIT).map(registry);
  const clients = all.filter(r => r.kind === 'client' && r.active);
  const scopes = await authScopes(sdk, clients.map(r => r.sys_id));
  const findings = [];
  const add = (r, check, detail) => findings.push({ check, sys_id: r.sys_id, name: r.name, kind: r.kind, detail });
  for (const r of clients) {
    if (r.refresh_extends_on_use) add(r, 'never_expiring_refresh', 'Extend Refresh Token Expiry is on, so a refresh token in use never expires');
    else if (r.refresh_token_lifespan > maxRefreshDays * 86400) add(r, 'long_refresh', `refresh tokens last ${days(r.refresh_token_lifespan)}, over ${maxRefreshDays} day(s)`);
    const userAccount = scopes.get(r.sys_id).some(s => s.name === 'useraccount');
    if (WIDE.has(r.scope_restriction) || userAccount) add(r, 'no_scope_restriction', r.scope_restriction === 'unrestricted' ? 'broadly scoped: any REST API its user can reach' : 'the useraccount auth scope gives every REST API');
  }
  const inactive = all.filter(r => !r.active);
  for (const r of inactive.slice(0, INACTIVE_LIMIT)) {
    const refs = await references(sdk, r.sys_id);
    if (refs.used_by.length || refs.live_tokens) add(r, 'inactive_referenced', [refs.used_by.length ? `used by ${refs.used_by.map(u => `${u.table} ${u.name}`).join(', ')}` : '', refs.live_tokens ? `${refs.live_tokens} unexpired token(s)` : ''].filter(Boolean).join('; '));
  }
  return { checked: { registries: all.length, active_clients: clients.length, inactive: Math.min(inactive.length, INACTIVE_LIMIT) }, max_refresh_days: maxRefreshDays,
    complete: rows.length <= AUDIT_LIMIT && inactive.length <= INACTIVE_LIMIT, findings, count: findings.length };
}

const scopeText = r => `${r.scope_restriction || 'no restriction set'}${r.auth_scopes?.length ? `; auth scopes ${r.auth_scopes.map(s => s.name).join(', ')}` : '; no auth scopes'}`;
function registryLines(r) {
  return [`${r.name} [${r.sys_id}] ${r.kind}${r.active ? '' : ' (inactive)'}`,
    `  Client ID: ${r.client_id || '(none)'}; grant ${r.inbound_grant_type || r.default_grant_type || 'none'}${r.user ? `; user ${r.user.name}` : ''}`,
    `  Tokens: access ${days(r.access_token_lifespan)}, refresh ${days(r.refresh_token_lifespan)}${r.refresh_extends_on_use ? ' (extends on use)' : ''}; ${scopeText(r)}`,
    ...(r.redirect_urls.length ? [`  Redirect: ${r.redirect_urls.join(', ')}`] : [])];
}

export function formatList(data) {
  const lines = ['Application registries (secrets are never read)'];
  for (const r of data.registries) lines.push(...registryLines(r));
  if (!data.count) lines.push('No readable registries on this page. ACLs can hide rows, so an empty page does not prove there are none.');
  lines.push(`Page: ${data.count} registr${data.count === 1 ? 'y' : 'ies'}, offset ${data.pagination.offset}${data.pagination.has_more ? `; more, next offset ${data.pagination.next_offset}` : '; no more'}.`);
  return lines.join('\n');
}

export function formatShow(r) {
  const lines = registryLines(r);
  if (r.token_url) lines.push(`  Token URL: ${r.token_url}`);
  lines.push(`  Token format: ${r.token_format || 'unset'}; enforce token restrictions: ${r.enforce_token_restrictions ? 'yes' : 'no'}; public client: ${r.public_client ? 'yes' : 'no'}`);
  if (r.oauth_scopes.length) lines.push(`  OAuth scopes: ${r.oauth_scopes.map(s => s.scope || s.name).join(', ')}`);
  lines.push(`  OAuth profiles: ${r.profiles.length ? r.profiles.map(p => `${p.name} (${p.grant_type || 'no grant'})`).join(', ') : '(none)'}`);
  lines.push(`  Used by: ${r.used_by.length ? r.used_by.map(u => `${u.table} ${u.name} [${u.sys_id}]`).join(', ') : '(nothing found)'}`);
  lines.push(`  Unexpired tokens: ${r.live_tokens}`);
  if (r.client_credentials_enabled === false) lines.push(`  The instance refuses client credentials tokens until ${CC_PROPERTY} is true.`);
  return lines.join('\n');
}

export function formatAudit(data) {
  const lines = [`Checked ${data.checked.registries} registr${data.checked.registries === 1 ? 'y' : 'ies'}: ${data.checked.active_clients} active OAuth client(s) for token lifetimes and scope, ${data.checked.inactive} inactive one(s) for what still uses them.`];
  for (const f of data.findings) lines.push(`${f.check.padEnd(23)} ${f.kind.padEnd(8)} ${f.name} [${f.sys_id}]: ${f.detail}`);
  if (!data.count) lines.push('No findings.');
  if (!data.complete) lines.push(`Not every registry was checked: at most ${AUDIT_LIMIT} registries and ${INACTIVE_LIMIT} inactive ones are read.`);
  return lines.join('\n');
}
