// Inbound REST API keys (api_key) and HMAC (hmac_config, hmac_secret): the shared-secret replacements for Basic Auth.
// A key's token, its hash and an HMAC shared secret are never requested: every read names its fields. The platform
// makes an API key's token on insert and shows it only on the key's form, so jsn never reads it. jsn makes an HMAC
// shared secret itself and writes it only to a new file, as jsn oauthclients create does for a client secret.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { AppError, CodeAPI, errNotFound, errUsage } from './errors.js';
import { secretFileProtection, writeNewSecretFile } from './secret-file.js';

export const SYS_ID = /^[0-9a-f]{32}$/;
const same = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();
const raw = value => value && typeof value === 'object' ? String(value.value ?? '') : String(value ?? '');
const shown = value => value && typeof value === 'object' ? String(value.display_value ?? value.value ?? '') : String(value ?? '');
const NOTHING = 'Nothing was changed.';
const refuse = message => errUsage(`${message} ${NOTHING}`);
const malformed = message => Object.assign(new Error(message), { code: 'malformed_response' });
export const LIST_LIMIT = 200;
const KEY_FIELDS = 'sys_id,name,description,active,user,expires,auth_scope,source,sys_created_on';
const SECRET_FIELDS = 'sys_id,name,description,active,user,expires,key_id,sys_created_on';
const CONFIG_FIELDS = 'sys_id,name,description,hash_algorithm,script_util';
const ALGORITHMS = { sha256: 'hmac_256', sha384: 'hmac_384', sha512: 'hmac_512' };

async function read(sdk, table, query, fields, limit) {
  const rows = await sdk.listStrict(table, new URLSearchParams({ sysparm_query: query, sysparm_fields: fields, sysparm_display_value: 'all', sysparm_exclude_reference_link: 'true', sysparm_limit: String(limit) }));
  if (rows.some(row => !row || typeof row !== 'object' || Array.isArray(row) || !SYS_ID.test(raw(row.sys_id)))) throw malformed(`Malformed ${table} response: expected rows with sys_ids`);
  return rows;
}

// Stored date-times are UTC "YYYY-MM-DD HH:MM:SS".
const stamp = ms => new Date(ms).toISOString().slice(0, 19).replace('T', ' ');
const utcMs = text => /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(text) ? Date.parse(`${text.replace(' ', 'T')}Z`) : null;
export function parseExpiry(value, now) {
  if (value === undefined) return undefined;
  const text = String(value).trim();
  const rel = /^\+(\d{1,4})d$/.exec(text);
  if (rel && Number(rel[1]) > 0) return stamp(now + Number(rel[1]) * 864e5);
  const ms = utcMs(/^\d{4}-\d{2}-\d{2}$/.test(text) ? `${text} 00:00:00` : text);
  if (ms === null || Number.isNaN(ms) || stamp(ms) !== (text.length === 10 ? `${text} 00:00:00` : text)) throw refuse(`--expires must be +<n>d or a UTC date "YYYY-MM-DD" or "YYYY-MM-DD HH:MM:SS"; got ${JSON.stringify(value)}.`);
  if (ms <= now) throw refuse('--expires must be in the future.');
  return stamp(ms);
}

function credential(row, now) {
  const expires = raw(row.expires) || null;
  return { sys_id: raw(row.sys_id), name: raw(row.name), description: raw(row.description) || null, active: raw(row.active) === 'true',
    user: raw(row.user) ? { sys_id: raw(row.user), name: shown(row.user) } : null, expires, expired: expires !== null && utcMs(expires) !== null && utcMs(expires) <= now,
    ...(row.auth_scope !== undefined ? { auth_scopes: shown(row.auth_scope).split(',').map(s => s.trim()).filter(Boolean) } : {}),
    ...(row.key_id !== undefined ? { key_id: raw(row.key_id) || null } : {}), created: raw(row.sys_created_on) || null };
}

const checkLimit = limit => { if (!Number.isSafeInteger(limit) || limit < 1 || limit > LIST_LIMIT) throw errUsage(`--limit must be an integer from 1 to ${LIST_LIMIT}.`); };
async function userQuery(sdk, user) {
  if (user === undefined) return '';
  if (typeof user !== 'string' || !user.trim() || /[\^\p{Cc}]/u.test(user)) throw errUsage('--user must be a user name or sys_id with no ^ or control characters.');
  return SYS_ID.test(user.trim()) ? `user=${user.trim()}` : `user.user_name=${user.trim()}`;
}

export async function listKeys(sdk, { user, active = false, limit = 50, now = Date.now() } = {}) {
  checkLimit(limit);
  const query = [await userQuery(sdk, user), active ? 'active=true' : '', 'ORDERBYDESCsys_created_on'].filter(Boolean).join('^');
  const rows = await read(sdk, 'api_key', query, KEY_FIELDS, limit + 1);
  const keys = rows.slice(0, limit).map(row => credential(row, now));
  return { keys, count: keys.length, has_more: rows.length > limit };
}

export async function listHmac(sdk, { user, limit = 50, now = Date.now() } = {}) {
  checkLimit(limit);
  const byUser = await userQuery(sdk, user);
  const configs = (await read(sdk, 'hmac_config', 'ORDERBYname', CONFIG_FIELDS, LIST_LIMIT + 1)).map(row => ({ sys_id: raw(row.sys_id), name: raw(row.name), algorithm: raw(row.hash_algorithm) || null,
    description: raw(row.description) || null, script: raw(row.script_util) ? shown(row.script_util) : null }));
  const rows = await read(sdk, 'hmac_secret', [byUser, 'ORDERBYDESCsys_created_on'].filter(Boolean).join('^'), SECRET_FIELDS, limit + 1);
  const secrets = rows.slice(0, limit).map(row => credential(row, now));
  return { configs: configs.slice(0, LIST_LIMIT), secrets, count: secrets.length, has_more: rows.length > limit || configs.length > LIST_LIMIT };
}

async function resolveUser(sdk, value) {
  if (typeof value !== 'string' || !value.trim() || /[\^\p{Cc}]/u.test(value)) throw refuse('--user is required: a user name or sys_id with no ^ or control characters.');
  const id = value.trim();
  const rows = await read(sdk, 'sys_user', SYS_ID.test(id) ? `sys_id=${id}` : `user_name=${id}`, 'sys_id,user_name,active', 2);
  if (rows.length !== 1) throw refuse(rows.length ? `More than one user is named ${id}; pass a sys_id.` : `No user ${id}.`);
  if (raw(rows[0].sys_id) !== id && !same(raw(rows[0].user_name), id)) throw malformed(`sys_user returned ${raw(rows[0].sys_id)}, which is not ${id}`);
  if (raw(rows[0].active) !== 'true') throw refuse(`User ${raw(rows[0].user_name)} is inactive.`);
  return { sys_id: raw(rows[0].sys_id), user_name: raw(rows[0].user_name) };
}

function name(value, flag = '--name') {
  const out = typeof value === 'string' ? value.trim() : '';
  if (!out || /[\^\p{Cc}]/u.test(out) || out.length > 100) throw refuse(`${flag} must be 1 to 100 characters with no ^ or control characters.`);
  return out;
}
const description = value => value === undefined ? undefined : (() => { const out = String(value).trim(); if (/\p{Cc}/u.test(out) || out.length > 1000) throw refuse('--description must be at most 1000 characters with no control characters.'); return out; })();

function scopeNames(value) {
  if (value === undefined) return undefined;
  const list = [...new Set(String(value).split(',').map(s => s.trim()))];
  if (list.some(s => !s || /[\^\p{Cc}]/u.test(s))) throw refuse('--auth-scopes must be a comma-separated list of names without ^ or empty items.');
  return list;
}
async function resolveScopes(sdk, list) {
  if (list === undefined) return undefined;
  const rows = await read(sdk, 'sys_auth_scope', `nameIN${list.join(',')}`, 'sys_id,name', list.length * 2 + 1);
  const missing = list.filter(n => rows.filter(row => same(raw(row.name), n)).length !== 1);
  if (missing.length) throw refuse(`Auth scope(s) not found once each: ${missing.join(', ')}.`);
  return list.map(n => ({ sys_id: raw(rows.find(row => same(raw(row.name), n)).sys_id), name: n }));
}

// The Table API answers with the fields named in sysparm_fields only, so a token or secret never comes back.
// The instance encrypts a password field only when the write is read as display values; otherwise it keeps readable text.
async function insertQuiet(sdk, table, body, fields) {
  const reply = await sdk.request(`${sdk.baseURL}/api/now/table/${table}?${new URLSearchParams({ sysparm_fields: fields, ...(body.secret ? { sysparm_input_display_value: 'true' } : {}) })}`, { method: 'POST', body: JSON.stringify(body) });
  if (!reply?.result || !SYS_ID.test(raw(reply.result.sys_id))) throw new AppError(CodeAPI, `The ${table} insert returned no sys_id, so whether it was created is unknown.`, 'Look for it: jsn apikeys list');
  return reply.result;
}

async function readOne(sdk, table, sysId, fields) {
  try {
    const [row] = await read(sdk, table, `sys_id=${sysId}`, fields, 1);
    if (!row || raw(row.sys_id) !== sysId) throw malformed(`${table} ${sysId} could not be read back`);
    return row;
  } catch (error) { throw new AppError(error.code || CodeAPI, `Wrote ${table} ${sysId}, but reading it back failed: ${error.message}`, `Check it: jsn apikeys list`, error.status, error); }
}

export async function createKey(sdk, input = {}, { yes = false, now = Date.now() } = {}) {
  const keyName = name(input.name);
  const expires = parseExpiry(input.expires, now);
  const desc = description(input.description);
  const names = scopeNames(input.authScopes);
  const user = await resolveUser(sdk, input.user);
  const scopes = await resolveScopes(sdk, names);
  // The platform refuses a second key with the same name, source, scopes and user.
  if ((await read(sdk, 'api_key', `name=${keyName}^user=${user.sys_id}`, 'sys_id', 1)).length) throw refuse(`${user.user_name} already has an API key named ${keyName}.`);
  const body = { name: keyName, user: user.sys_id, active: 'true', ...(expires ? { expires } : {}), ...(desc ? { description: desc } : {}), ...(scopes ? { auth_scope: scopes.map(s => s.sys_id).join(',') } : {}) };
  const plan = { action: 'create', kind: 'api_key', name: keyName, user, expires: expires || null, auth_scopes: scopes || [], notes: expires ? [] : ['It never expires; pass --expires +90d to give it an end.'] };
  if (!yes) return { ...plan, dry_run: true, writes_performed: false };
  const made = await insertQuiet(sdk, 'api_key', body, 'sys_id');
  const sysId = raw(made.sys_id);
  // token_hash is a one-way hash; it is read only to prove the platform made a token, and never shown.
  const row = await readOne(sdk, 'api_key', sysId, `${KEY_FIELDS},token_hash`);
  const hasToken = raw(row.token_hash) !== '';
  const after = credential(row, now);
  const mismatches = [after.name !== keyName && 'name', after.user?.sys_id !== user.sys_id && 'user', !after.active && 'active', (expires || null) !== after.expires && 'expires', !hasToken && 'token'].filter(Boolean);
  return { ...plan, dry_run: false, writes_performed: true, sys_id: sysId, verified: !mismatches.length, ...(mismatches.length ? { mismatches } : {}), after,
    token: hasToken ? `made by the platform; jsn never reads it. The platform shows it on the key's form: ${sdk.baseURL}/api_key.do?sys_id=${sysId}` : null };
}

export async function revokeKey(sdk, identifier, { yes = false, now = Date.now() } = {}) {
  if (typeof identifier !== 'string' || !identifier.trim() || /[\^\r\n]/.test(identifier)) throw errUsage('Name the API key by its sys_id, or by its name with no ^ or line breaks.');
  const id = identifier.trim();
  const rows = await read(sdk, 'api_key', SYS_ID.test(id) ? `sys_id=${id}` : `name=${id}`, KEY_FIELDS, 3);
  if (!rows.length) throw errNotFound('API key', id);
  if (rows.length > 1) throw refuse(`${rows.length} API keys are named ${id} (${rows.map(row => raw(row.sys_id)).join(', ')}); pass a sys_id.`);
  const key = credential(rows[0], now);
  if (key.sys_id !== id && !same(key.name, id)) throw malformed(`api_key returned ${key.sys_id}, which is not ${id}`);
  if (!key.active) throw refuse(`API key ${key.name} is already inactive.`);
  const plan = { action: 'revoke', kind: 'api_key', target: { sys_id: key.sys_id, name: key.name, user: key.user } };
  if (!yes) return { ...plan, dry_run: true, writes_performed: false };
  await sdk.request(`${sdk.baseURL}/api/now/table/api_key/${key.sys_id}?sysparm_fields=sys_id`, { method: 'PATCH', body: JSON.stringify({ active: 'false' }) });
  const after = credential(await readOne(sdk, 'api_key', key.sys_id, KEY_FIELDS), now);
  return { ...plan, dry_run: false, writes_performed: true, sys_id: key.sys_id, verified: !after.active, ...(after.active ? { mismatches: ['active'] } : {}), after };
}

export async function createHmacConfig(sdk, input = {}, { yes = false } = {}) {
  const configName = name(input.name);
  const algorithm = input.algorithm ?? 'sha256';
  if (!Object.hasOwn(ALGORITHMS, algorithm)) throw refuse(`--algorithm must be ${Object.keys(ALGORITHMS).join(', ')}.`);
  const desc = description(input.description);
  if ((await read(sdk, 'hmac_config', `name=${configName}`, 'sys_id', 1)).length) throw refuse(`An HMAC configuration named ${configName} already exists.`);
  const body = { name: configName, hash_algorithm: ALGORITHMS[algorithm], ...(desc ? { description: desc } : {}) };
  const plan = { action: 'create', kind: 'hmac_config', name: configName, algorithm: ALGORITHMS[algorithm] };
  if (!yes) return { ...plan, dry_run: true, writes_performed: false };
  const sysId = raw((await insertQuiet(sdk, 'hmac_config', body, 'sys_id')).sys_id);
  const row = await readOne(sdk, 'hmac_config', sysId, CONFIG_FIELDS);
  const mismatches = [raw(row.name) !== configName && 'name', raw(row.hash_algorithm) !== ALGORITHMS[algorithm] && 'hash_algorithm'].filter(Boolean);
  return { ...plan, dry_run: false, writes_performed: true, sys_id: sysId, verified: !mismatches.length, ...(mismatches.length ? { mismatches } : {}) };
}

// The platform refuses a shared secret under 32 characters; jsn makes 43 (32 random bytes, base64url).
export async function createHmacSecret(sdk, input = {}, { yes = false, now = Date.now() } = {}) {
  const secretName = name(input.name);
  const expires = parseExpiry(input.expires, now);
  const desc = description(input.description);
  if (typeof input.secretFile !== 'string' || !input.secretFile.trim()) throw refuse(`--secret-file is required: jsn writes the new shared secret to that file (${secretFileProtection()}) and nowhere else.`);
  const file = path.resolve(input.secretFile);
  if (fs.existsSync(file)) throw refuse(`${file} already exists; jsn writes a secret only to a new file.`);
  if (!fs.statSync(path.dirname(file), { throwIfNoEntry: false })?.isDirectory()) throw refuse(`${path.dirname(file)} is not a directory.`);
  const user = await resolveUser(sdk, input.user);
  if ((await read(sdk, 'hmac_secret', `name=${secretName}^user=${user.sys_id}`, 'sys_id', 1)).length) throw refuse(`${user.user_name} already has an HMAC secret named ${secretName}.`);
  const body = { name: secretName, user: user.sys_id, active: expires ? 'false' : 'true', ...(desc ? { description: desc } : {}) };
  const plan = { action: 'create', kind: 'hmac_secret', name: secretName, user, expires: expires || null, secret_file: file, notes: expires ? [] : ['It never expires; pass --expires +90d to give it an end.'] };
  if (!yes) return { ...plan, dry_run: true, writes_performed: false };
  const secret = crypto.randomBytes(32).toString('base64url');
  writeNewSecretFile(file, secret);
  let made;
  try { made = await insertQuiet(sdk, 'hmac_secret', { ...body, secret }, 'sys_id,key_id'); }
  catch (error) {
    // Only a definite refusal proves no record holds this secret; otherwise the file stays and the message says where.
    if (!(error.status >= 400 && error.status < 500 && error.status !== 401 && error.status !== 429)) throw new AppError(error.code || CodeAPI, `${error.message} If the secret was created, it is in ${file}.`, 'Look for it: jsn apikeys hmac list', error.status, error);
    fs.rmSync(file, { force: true });
    throw error;
  }
  const sysId = raw(made.sys_id);
  // Read as display values, a UTC expiry would be in the user's own time zone, so it goes in a second write and the secret is inactive until then.
  if (expires) {
    try { await sdk.request(`${sdk.baseURL}/api/now/table/hmac_secret/${sysId}?sysparm_fields=sys_id`, { method: 'PATCH', body: JSON.stringify({ expires, active: 'true' }) }); }
    catch (error) { throw new AppError(error.code || CodeAPI, `HMAC shared secret ${secretName} [${sysId}] was created inactive; its secret is in ${file}. The write that sets its expiry and activates it failed: ${error.message}`, `Finish it: jsn records update --table hmac_secret --sys-id ${sysId} -f expires="${expires}" -f active=true`, error.status, error); }
  }
  const after = credential(await readOne(sdk, 'hmac_secret', sysId, SECRET_FIELDS), now);
  const mismatches = [!after.active && 'active', after.user?.sys_id !== user.sys_id && 'user', !after.key_id && 'key_id', (expires || null) !== after.expires && 'expires'].filter(Boolean);
  return { ...plan, dry_run: false, writes_performed: true, sys_id: sysId, key_id: after.key_id, verified: !mismatches.length, ...(mismatches.length ? { mismatches } : {}), after };
}

const when = c => c.expires ? `${c.expired ? 'expired' : 'expires'} ${c.expires} UTC` : 'never expires';
export function formatKeys(data) {
  const lines = ['REST API keys (tokens are never read)'];
  for (const k of data.keys) lines.push(`${k.active ? 'active  ' : 'inactive'} ${k.name} [${k.sys_id}] for ${k.user?.name || '(no user)'}; ${when(k)}${k.auth_scopes.length ? `; auth scopes ${k.auth_scopes.join(', ')}` : ''}`);
  if (!data.count) lines.push('No readable API keys. ACLs can hide rows, so this does not prove there are none.');
  if (data.has_more) lines.push('More keys exist; raise --limit.');
  return lines.join('\n');
}
export function formatHmac(data) {
  const lines = ['HMAC configurations'];
  for (const c of data.configs) lines.push(`  ${c.name} [${c.sys_id}] ${c.algorithm || 'no algorithm'}${c.script ? `; util ${c.script}` : ''}`);
  if (!data.configs.length) lines.push('  (none readable)');
  lines.push('HMAC shared secrets (secrets are never read)');
  for (const s of data.secrets) lines.push(`  ${s.active ? 'active  ' : 'inactive'} ${s.name} [${s.sys_id}] key ID ${s.key_id || '(none)'} for ${s.user?.name || '(no user)'}; ${when(s)}`);
  if (!data.count) lines.push('  (none readable)');
  if (data.has_more) lines.push('More exist; raise --limit.');
  return lines.join('\n');
}
export function formatWrite(data) {
  const what = { api_key: 'API key', hmac_config: 'HMAC configuration', hmac_secret: 'HMAC shared secret' }[data.kind];
  const lines = [];
  if (data.dry_run) {
    lines.push(`Preview: would ${data.action} ${what} ${data.target ? `${data.target.name} [${data.target.sys_id}]` : data.name}${data.user ? ` for ${data.user.user_name}` : ''}. ${NOTHING}`);
    if (data.expires) lines.push(`  expires: ${data.expires} UTC`);
    if (data.algorithm) lines.push(`  algorithm: ${data.algorithm}`);
    if (data.auth_scopes?.length) lines.push(`  auth scopes: ${data.auth_scopes.map(s => s.name).join(', ')}`);
    if (data.secret_file) lines.push(`  shared secret: made by jsn and written only to ${data.secret_file} (${secretFileProtection()})`);
    if (data.kind === 'api_key' && data.action === 'create') lines.push('  token: made by the platform on insert; jsn never reads it');
  } else {
    const done = data.action === 'revoke' ? 'Revoked' : 'Created';
    lines.push(data.verified ? `${done} ${what} ${data.after?.name || data.name} [${data.sys_id}]${data.key_id ? `, key ID ${data.key_id}` : ''}.` : `Wrote ${what} [${data.sys_id}], but ${data.mismatches.join(', ')} did not read back as expected.`);
    if (data.token) lines.push(`Token: ${data.token}`);
    if (data.secret_file) lines.push(`The shared secret is in ${data.secret_file} (${secretFileProtection()}); jsn has not printed it. Give it to the integration, then delete the file.`);
  }
  for (const note of data.notes || []) lines.push(`Note: ${note}`);
  if (data.dry_run && data.rerun) lines.push(`Rerun with --yes to write it: ${data.rerun}`);
  return lines.join('\n');
}
