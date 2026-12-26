// jsn oauthclients create and update: an inbound OAuth client (oauth_entity type client) the way the Application
// Registry's "Create an OAuth API endpoint for external clients" form makes one, previewed unless --yes.
// jsn makes the client secret itself and writes it only to a new file; it is never printed, logged or put on a
// command line, and the insert asks for sys_id and client_id back so the secret does not come back over the wire.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { AppError, CodeAPI, errUsage } from './errors.js';
import { assertMutationScope } from './intended-context.js';
import { getOAuthClientID } from './auth/oauth.js';
import { CC_PROPERTY, SYS_ID, authScopes, findRegistry, propertyValue, raw, read } from './oauth-clients.js';
import { secretFileProtection, writeNewSecretFile } from './secret-file.js';

const NOTHING = 'Nothing was changed.';
const refuse = message => errUsage(`${message} ${NOTHING}`);
const GRANTS = ['client_credentials', 'authorization_code'];
const RESTRICTIONS = ['restricted', 'unrestricted', 'useraccount'];
const MAX_SECONDS = 2147483647;

function seconds(value, flag, min) {
  if (value === undefined) return undefined;
  if (!Number.isSafeInteger(value) || value < min || value > MAX_SECONDS) throw refuse(`${flag} must be a whole number of seconds from ${min} to ${MAX_SECONDS}.`);
  return value;
}
function names(value, flag) {
  if (value === undefined) return undefined;
  const items = String(value).split(',').map(item => item.trim());
  if (items.some(item => !item || /[\^\p{Cc}]/u.test(item))) throw refuse(`${flag} must be a comma-separated list of names without ^ or empty items.`);
  return [...new Set(items)];
}
function text(value, flag, max) {
  if (value === undefined) return undefined;
  const out = typeof value === 'string' ? value.trim() : '';
  if (!out || /[\^\p{Cc}]/u.test(out) || out.length > max) throw refuse(`${flag} must be 1 to ${max} characters with no ^ or control characters.`);
  return out;
}

// The file must be new, in a directory that exists; it is created only on --yes, just before the insert.
function secretPath(value) {
  if (typeof value !== 'string' || !value.trim()) throw refuse(`--secret-file is required: jsn writes the new client secret to that file (${secretFileProtection()}) and nowhere else.`);
  const file = path.resolve(value);
  if (fs.existsSync(file)) throw refuse(`${file} already exists; jsn writes a secret only to a new file.`);
  if (!fs.statSync(path.dirname(file), { throwIfNoEntry: false })?.isDirectory()) throw refuse(`${path.dirname(file)} is not a directory.`);
  return file;
}

async function resolveUser(sdk, value) {
  const rows = await read(sdk, 'sys_user', SYS_ID.test(value) ? `sys_id=${value}` : `user_name=${value}`, 'sys_id,user_name,active,web_service_access_only', 2);
  if (rows.length !== 1) throw refuse(rows.length ? `More than one user is named ${value}; pass a sys_id.` : `No user ${value}.`);
  if (raw(rows[0].sys_id) !== value && raw(rows[0].user_name) !== value) throw Object.assign(new Error(`sys_user returned ${raw(rows[0].sys_id)}, which is not ${value}`), { code: 'malformed_response' });
  if (raw(rows[0].active) !== 'true') throw refuse(`User ${raw(rows[0].user_name)} is inactive, so tokens issued for it would not work.`);
  return { sys_id: raw(rows[0].sys_id), user_name: raw(rows[0].user_name), web_service_access_only: raw(rows[0].web_service_access_only) === 'true' };
}

async function resolveScopes(sdk, list) {
  if (!list) return undefined;
  const rows = await read(sdk, 'sys_auth_scope', `nameIN${list.join(',')}`, 'sys_id,name', list.length * 2 + 1);
  const missing = list.filter(name => rows.filter(row => raw(row.name) === name).length !== 1);
  if (missing.length) throw refuse(`Auth scope(s) not found once each: ${missing.join(', ')}. List them with: jsn records list --table sys_auth_scope --columns name,description`);
  return list.map(name => ({ sys_id: raw(rows.find(row => raw(row.name) === name).sys_id), name }));
}

// Writes without the secret coming back: the Table API answers with the fields named in sysparm_fields only.
// The scope check reads only sys_scope; sdk.update's guard would read the whole row, client_secret included.
async function patchQuiet(sdk, table, sysId, body) {
  const context = sdk.mutationContext;
  if (context?.verified && context.table === table) {
    const [row] = await sdk.listStrict(table, new URLSearchParams({ sysparm_query: `sys_id=${sysId}`, sysparm_fields: 'sys_id,sys_scope', sysparm_limit: '1' }));
    assertMutationScope(context, raw(row?.sys_id) === sysId ? row.sys_scope : null, 'Record target');
  }
  await sdk.request(`${sdk.baseURL}/api/now/table/${table}/${sysId}?sysparm_fields=sys_id`, { method: 'PATCH', body: JSON.stringify(body) });
}
// The instance encrypts a password field only when the write is read as display values; otherwise it keeps readable text.
async function insertQuiet(sdk, table, body, fields) {
  const reply = await sdk.request(`${sdk.baseURL}/api/now/table/${table}?${new URLSearchParams({ sysparm_fields: fields, sysparm_input_display_value: 'true' })}`, { method: 'POST', body: JSON.stringify(body) });
  const result = reply?.result;
  if (!result || !SYS_ID.test(raw(result.sys_id))) throw new AppError(CodeAPI, `The ${table} insert returned no sys_id, so whether it was created is unknown.`, 'Look for it: jsn oauthclients list --type client');
  return { sys_id: raw(result.sys_id), client_id: raw(result.client_id) || null };
}

async function mapScopes(sdk, sysId, current, wanted) {
  const failed = [];
  const keep = new Set(wanted.map(s => s.sys_id));
  for (const s of current.filter(s => !keep.has(s.sys_id))) {
    try { await sdk.delete('oauth_entity_auth_scope_mapping', s.mapping); } catch (error) { failed.push(`remove auth scope ${s.name}: ${error.message}`); }
  }
  const have = new Set(current.map(s => s.sys_id));
  for (const s of wanted.filter(s => !have.has(s.sys_id))) {
    try { await sdk.create('oauth_entity_auth_scope_mapping', { oauth_entity: sysId, auth_scope: s.sys_id }); } catch (error) { failed.push(`add auth scope ${s.name}: ${error.message}`); }
  }
  return failed;
}

async function currentMappings(sdk, sysId) {
  return (await read(sdk, 'oauth_entity_auth_scope_mapping', `oauth_entity=${sysId}`, 'sys_id,oauth_entity,auth_scope', 101)).map(row => {
    if (raw(row.oauth_entity) !== sysId) throw Object.assign(new Error('oauth_entity_auth_scope_mapping returned a row for another registry'), { code: 'malformed_response' });
    return { mapping: raw(row.sys_id), sys_id: raw(row.auth_scope), name: row.auth_scope?.display_value ?? raw(row.auth_scope) };
  });
}

// The registry the CLI's own OAuth sign-in uses is never changed by jsn.
function refuseOwn(registry) {
  if (registry.client_id && registry.client_id === getOAuthClientID()) throw refuse(`${registry.name} is the registry jsn signs in with; change it in the instance, not through jsn.`);
}

// Only what compare() needs, so a user who may write registries but not read every table that uses them is not failed.
async function readBack(sdk, sysId) {
  try {
    const after = await findRegistry(sdk, sysId);
    after.auth_scopes = (await authScopes(sdk, [sysId])).get(sysId).map(({ sys_id, name }) => ({ sys_id, name }));
    return after;
  }
  catch (error) { throw new AppError(error.code || CodeAPI, `Wrote registry ${sysId}, but reading it back failed: ${error.message}`, `Check it: jsn oauthclients show ${sysId}`, error.status, error); }
}

function compare(after, want, scopes) {
  const off = Object.entries(want).filter(([key, value]) => JSON.stringify(after[key]) !== JSON.stringify(value)).map(([key]) => key);
  if (scopes && JSON.stringify(after.auth_scopes.map(s => s.sys_id).sort()) !== JSON.stringify(scopes.map(s => s.sys_id).sort())) off.push('auth_scopes');
  return off;
}

export async function createClient(sdk, input = {}, { yes = false } = {}) {
  const name = text(input.name, '--name', 100);
  const grant = input.grant ?? 'client_credentials';
  if (!GRANTS.includes(grant)) throw refuse(`--grant must be ${GRANTS.join(' or ')}.`);
  const redirects = names(input.redirectUrl, '--redirect-url');
  if (grant === 'client_credentials' && !input.user) throw refuse('--user is required for client credentials: tokens are issued as that user (the OAuth Application User).');
  if (grant === 'client_credentials' && redirects) throw refuse('--redirect-url applies to authorization code; client credentials has no redirect.');
  if (grant === 'authorization_code' && !redirects) throw refuse('--redirect-url is required for authorization code.');
  if (grant === 'authorization_code' && input.user) throw refuse('--user applies to client credentials; with authorization code each user signs in.');
  if (redirects?.some(url => !/^https:\/\/\S+$/i.test(url))) throw refuse('--redirect-url must be https URLs, comma-separated.');
  const access = seconds(input.accessLifespan, '--access-lifespan', 60), refresh = seconds(input.refreshLifespan, '--refresh-lifespan', 0);
  const scopeNames = names(input.authScopes, '--auth-scopes');
  const restriction = input.restriction ?? (scopeNames ? 'restricted' : undefined);
  if (restriction !== undefined && !RESTRICTIONS.includes(restriction)) throw refuse(`--scope-restriction must be ${RESTRICTIONS.join(', ')}.`);
  const comments = input.comments === undefined ? undefined : text(input.comments, '--comments', 4000);
  const userName = input.user === undefined ? undefined : text(String(input.user), '--user', 100);
  const file = secretPath(input.secretFile);

  if ((await read(sdk, 'oauth_entity', `name=${name}`, 'sys_id', 1)).length) throw refuse(`A registry named ${name} already exists.`);
  const user = userName ? await resolveUser(sdk, userName) : null;
  const scopes = await resolveScopes(sdk, scopeNames);
  const notes = [];
  if (grant === 'client_credentials' && await propertyValue(sdk, CC_PROPERTY) !== 'true') notes.push(`The instance refuses client credentials tokens until ${CC_PROPERTY} is true: jsn properties set ${CC_PROPERTY} true`);
  if (user && !user.web_service_access_only) notes.push(`${user.user_name} can also sign in to the UI; an integration user is usually web service access only.`);
  const body = { name, type: 'client', active: 'true', ...(user ? { user: user.sys_id } : {}), ...(redirects ? { redirect_url: redirects.join(',') } : {}),
    ...(access !== undefined ? { access_token_lifespan: String(access) } : {}), ...(refresh !== undefined ? { refresh_token_lifespan: String(refresh) } : {}), ...(comments ? { comments } : {}) };
  const plan = { action: 'create', name, grant, user, fields: body, auth_scopes: scopes || [], scope_restriction: restriction || null, secret_file: file, notes };
  if (!yes) return { ...plan, dry_run: true, writes_performed: false };

  // 32 random bytes, 43 base64url characters: over the platform's 32-character advice for client secrets.
  await sdk._guardTableMutation('oauth_entity', null, body);
  const secret = crypto.randomBytes(32).toString('base64url');
  writeNewSecretFile(file, secret);
  let made;
  try {
    made = await insertQuiet(sdk, 'oauth_entity', { ...body, client_secret: secret }, 'sys_id,client_id');
  } catch (error) {
    // Only a definite refusal proves no registry holds this secret; after a timeout, a 401 or a reply with no sys_id it may, so the file stays.
    if (!error.status || error.status < 400 || error.status === 401 || error.status >= 500) {
      throw new AppError(error.code || CodeAPI, `${error.message} If the client was created, its secret is in ${file}.`, `Look for it: jsn oauthclients show "${name}"`, error.status, error);
    }
    fs.rmSync(file, { force: true });
    throw error;
  }
  const failed = scopes ? await mapScopes(sdk, made.sys_id, [], scopes) : [];
  if (restriction) {
    try { await patchQuiet(sdk, 'oauth_entity', made.sys_id, { scope_restriction_status: restriction }); } catch (error) { failed.push(`scope restriction: ${error.message}`); }
  }
  const after = await readBack(sdk, made.sys_id);
  const want = { name, kind: 'client', active: true, ...(access !== undefined ? { access_token_lifespan: access } : {}), ...(refresh !== undefined ? { refresh_token_lifespan: refresh } : {}),
    ...(restriction ? { scope_restriction: restriction } : {}), ...(redirects ? { redirect_urls: redirects } : {}) };
  const mismatches = compare(after, want, scopes);
  if (user && after.user?.sys_id !== user.sys_id) mismatches.push('user');
  return { ...plan, dry_run: false, writes_performed: true, sys_id: made.sys_id, client_id: after.client_id, verified: !failed.length && !mismatches.length,
    ...(failed.length ? { failed } : {}), ...(mismatches.length ? { mismatches } : {}), after };
}

export async function updateClient(sdk, identifier, input = {}, { yes = false } = {}) {
  const access = seconds(input.accessLifespan, '--access-lifespan', 60), refresh = seconds(input.refreshLifespan, '--refresh-lifespan', 0);
  const scopeNames = input.authScopes === 'none' ? [] : names(input.authScopes, '--auth-scopes');
  if (input.restriction !== undefined && !RESTRICTIONS.includes(input.restriction)) throw refuse(`--scope-restriction must be ${RESTRICTIONS.join(', ')}.`);
  if (input.active !== undefined && typeof input.active !== 'boolean') throw refuse('--active must be true or false.');
  if ([access, refresh, scopeNames, input.restriction, input.active].every(v => v === undefined)) throw refuse('Name something to change: --access-lifespan, --refresh-lifespan, --active, --auth-scopes or --scope-restriction.');
  const current = await findRegistry(sdk, identifier);
  refuseOwn(current);
  const scopes = scopeNames ? (scopeNames.length ? await resolveScopes(sdk, scopeNames) : []) : undefined;
  const mapped = scopes ? await currentMappings(sdk, current.sys_id) : null;
  const body = {}, changes = [];
  const set = (field, key, value, label) => { if (value !== undefined && JSON.stringify(current[key]) !== JSON.stringify(value)) { body[field] = typeof value === 'boolean' ? String(value) : String(value); changes.push({ field: label, from: current[key], to: value }); } };
  set('access_token_lifespan', 'access_token_lifespan', access, 'access token lifespan');
  set('refresh_token_lifespan', 'refresh_token_lifespan', refresh, 'refresh token lifespan');
  set('active', 'active', input.active, 'active');
  set('scope_restriction_status', 'scope_restriction', input.restriction, 'scope restriction');
  const add = scopes ? scopes.filter(s => !mapped.some(m => m.sys_id === s.sys_id)) : [];
  const remove = scopes ? mapped.filter(m => !scopes.some(s => s.sys_id === m.sys_id)) : [];
  if (!changes.length && !add.length && !remove.length) throw refuse(`${current.name} already has those values.`);
  const plan = { action: 'update', target: { sys_id: current.sys_id, name: current.name, kind: current.kind }, changes, auth_scopes: scopes ? { add: add.map(({ sys_id, name }) => ({ sys_id, name })), remove: remove.map(({ sys_id, name }) => ({ sys_id, name })) } : null };
  if (!yes) return { ...plan, dry_run: true, writes_performed: false };
  if (Object.keys(body).length) await patchQuiet(sdk, 'oauth_entity', current.sys_id, body);
  const failed = scopes ? await mapScopes(sdk, current.sys_id, mapped, scopes) : [];
  const after = await readBack(sdk, current.sys_id);
  const want = Object.fromEntries(changes.map(c => [{ 'access token lifespan': 'access_token_lifespan', 'refresh token lifespan': 'refresh_token_lifespan', active: 'active', 'scope restriction': 'scope_restriction' }[c.field], c.to]));
  const mismatches = compare(after, want, scopes);
  return { ...plan, dry_run: false, writes_performed: true, sys_id: current.sys_id, verified: !failed.length && !mismatches.length, ...(failed.length ? { failed } : {}), ...(mismatches.length ? { mismatches } : {}), after };
}

export function formatWrite(data) {
  const lines = [];
  if (data.action === 'create') {
    if (data.dry_run) {
      lines.push(`Preview: would create OAuth client ${data.name} (${data.grant}${data.user ? ` as ${data.user.user_name}` : ''}). ${NOTHING}`);
      for (const [field, value] of Object.entries(data.fields)) if (!['name', 'type', 'active', 'user'].includes(field)) lines.push(`  ${field}: ${value}`);
      if (data.auth_scopes.length) lines.push(`  auth scopes: ${data.auth_scopes.map(s => s.name).join(', ')}`);
      if (data.scope_restriction) lines.push(`  scope restriction: ${data.scope_restriction}`);
      lines.push(`  client secret: made by jsn and written only to ${data.secret_file} (${secretFileProtection()})`);
    } else {
      lines.push(data.verified ? `Created OAuth client ${data.name} [${data.sys_id}], client ID ${data.client_id}.` : `Created OAuth client [${data.sys_id}], but ${[...(data.failed || []), ...(data.mismatches || []).map(m => `${m} did not read back as sent`)].join('; ')}.`);
      lines.push(`The client secret is in ${data.secret_file} (${secretFileProtection()}); jsn has not printed it. Give it to the integration, then delete the file.`);
    }
  } else if (data.dry_run) {
    lines.push(`Preview: would update ${data.target.name} [${data.target.sys_id}]. ${NOTHING}`);
    for (const c of data.changes) lines.push(`  ${c.field}: ${c.from} -> ${c.to}`);
    for (const s of data.auth_scopes?.add || []) lines.push(`  add auth scope ${s.name}`);
    for (const s of data.auth_scopes?.remove || []) lines.push(`  remove auth scope ${s.name}`);
  } else {
    lines.push(data.verified ? `Updated ${data.target.name} [${data.sys_id}].` : `Updated ${data.target.name} [${data.sys_id}], but ${[...(data.failed || []), ...(data.mismatches || []).map(m => `${m} did not read back as sent`)].join('; ')}.`);
  }
  for (const note of data.notes || []) lines.push(`Note: ${note}`);
  if (data.dry_run && data.rerun) lines.push(`Rerun with --yes to write it: ${data.rerun}`);
  return lines.join('\n');
}
