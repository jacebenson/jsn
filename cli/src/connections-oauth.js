// Moving outbound calls off Basic Auth: what still sends it, an OAuth 2.0 credential for the remote system, and a
// previewed repoint of an HTTP connection or REST message that keeps the old credential so it can be rolled back.
// No read asks for a secret: discovery_credentials, oauth_entity and sys_rest_message_fn hold passwords and client
// secrets, so every read names its fields. The client secret jsn sends comes from a file the user saved, and the
// insert names sysparm_fields so the reply does not carry it back.
import fs from 'node:fs';
import path from 'node:path';
import { AppError, CodeAPI, errNotFound, errUsage } from './errors.js';
import { assertMutationScope } from './intended-context.js';

const SYS_ID = /^[0-9a-f]{32}$/;
const raw = value => value && typeof value === 'object' ? String(value.value ?? '') : String(value ?? '');
const shown = value => value && typeof value === 'object' ? String(value.display_value ?? value.value ?? '') : String(value ?? '');
const same = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();
const NOTHING = 'Nothing was changed.';
const refuse = message => errUsage(`${message} ${NOTHING}`);
const malformed = message => Object.assign(new Error(message), { code: 'malformed_response' });
export const PLAN_LIMIT = 200;
const MESSAGE_FIELDS = 'sys_id,name,rest_endpoint,authentication_type,basic_auth_profile,oauth2_profile,sys_scope';
const FUNCTION_FIELDS = 'sys_id,function_name,rest_message,rest_endpoint,authentication_type,basic_auth_profile,oauth2_profile,sys_scope';
const CONNECTION_FIELDS = 'sys_id,name,connection_url,host,credential';

async function read(sdk, table, query, fields, limit) {
  const rows = await sdk.listStrict(table, new URLSearchParams({ sysparm_query: query, sysparm_fields: fields, sysparm_display_value: 'all', sysparm_exclude_reference_link: 'true', sysparm_limit: String(limit) }));
  if (rows.some(row => !row || typeof row !== 'object' || Array.isArray(row) || !SYS_ID.test(raw(row.sys_id)))) throw malformed(`Malformed ${table} response: expected rows with sys_ids`);
  return rows;
}
function text(value, flag, max = 100) {
  const out = typeof value === 'string' ? value.trim() : '';
  if (!out || /[\^\p{Cc}]/u.test(out) || out.length > max) throw refuse(`${flag} must be 1 to ${max} characters with no ^ or control characters.`);
  return out;
}
// One record by sys_id or by a name field; more than one match is a usage error, and the row must be the one asked for.
async function findOne(sdk, table, nameField, value, fields, what, extra = '') {
  const id = text(value, what, 200);
  const rows = await read(sdk, table, `${SYS_ID.test(id) ? `sys_id=${id}` : `${nameField}=${id}`}${extra}`, fields, 2);
  if (!rows.length) throw errNotFound(what, id);
  if (rows.length > 1) throw refuse(`More than one ${what} is named ${id} (${rows.map(r => raw(r.sys_id)).join(', ')}); pass a sys_id.`);
  if (raw(rows[0].sys_id) !== id && !same(raw(rows[0][nameField]), id)) throw malformed(`${table} returned ${raw(rows[0].sys_id)}, which is not ${id}`);
  return rows[0];
}

// ── plan ──

const NEXT = 'jsn connections oauth-credential --name <name> --client-id <id> --client-secret-file <file> --token-url <url>';
export async function planBasic(sdk) {
  const basicCreds = await read(sdk, 'discovery_credentials', 'sys_class_name=basic_auth_credentials^ORDERBYname', 'sys_id,name', PLAN_LIMIT + 1);
  const credIds = basicCreds.slice(0, PLAN_LIMIT).map(r => raw(r.sys_id));
  const connections = credIds.length ? await read(sdk, 'http_connection', `credentialIN${credIds.join(',')}^ORDERBYname`, CONNECTION_FIELDS, PLAN_LIMIT + 1) : [];
  const messages = await read(sdk, 'sys_rest_message', 'authentication_typeINbasic,basic_simple^ORDERBYname', MESSAGE_FIELDS, PLAN_LIMIT + 1);
  const functions = await read(sdk, 'sys_rest_message_fn', 'authentication_typeINbasic,basic_simple^ORDERBYfunction_name', FUNCTION_FIELDS, PLAN_LIMIT + 1);
  const host = url => { try { return new URL(url).host; } catch { return null; } };
  // basic_simple sends the user and password stored on the record itself, not a profile.
  const basicOf = r => raw(r.authentication_type) === 'basic_simple' ? { simple: true, name: 'user and password on the record (Basic simple)' } : raw(r.basic_auth_profile) ? { sys_id: raw(r.basic_auth_profile), name: shown(r.basic_auth_profile) } : null;
  const items = [
    ...connections.slice(0, PLAN_LIMIT).map(r => ({ kind: 'connection', sys_id: raw(r.sys_id), name: raw(r.name), host: host(raw(r.connection_url)) || raw(r.host) || null, basic: { sys_id: raw(r.credential), name: shown(r.credential) },
      repoint: `jsn connections repoint --connection "${raw(r.name)}" --oauth <OAuth 2.0 credential>` })),
    ...messages.slice(0, PLAN_LIMIT).map(r => ({ kind: 'rest_message', sys_id: raw(r.sys_id), name: raw(r.name), host: host(raw(r.rest_endpoint)), basic: basicOf(r),
      repoint: `jsn connections repoint --rest-message "${raw(r.name)}" --oauth <OAuth profile>` })),
    ...functions.slice(0, PLAN_LIMIT).map(r => ({ kind: 'rest_function', sys_id: raw(r.sys_id), name: `${shown(r.rest_message)} / ${raw(r.function_name)}`, host: host(raw(r.rest_endpoint)), basic: basicOf(r),
      repoint: `jsn connections repoint --rest-message "${shown(r.rest_message)}" --function "${raw(r.function_name)}" --oauth <OAuth profile>` })),
  ];
  const complete = [basicCreds, connections, messages, functions].every(rows => rows.length <= PLAN_LIMIT);
  return { items, count: items.length, complete,
    needs: ['From the remote system: an OAuth 2.0 client ID and secret for this instance, its token URL, and any scope it requires.',
      `Then: ${NEXT} makes the OAuth provider registry, its profile and an OAuth 2.0 credential.`,
      'Then: the repoint command on each item, previewed first; the old Basic credential stays so the repoint can be rolled back.'],
    notes: [...(complete ? [] : [`Only the first ${PLAN_LIMIT} rows of a list were read.`]), 'SOAP messages, and scripts, flows and spokes that build their own Authorization header, are not checked here.'] };
}

// ── OAuth 2.0 credential ──

function readSecretFile(value) {
  if (typeof value !== 'string' || !value.trim()) throw refuse('--client-secret-file is required: a file holding the client secret the remote system issued. jsn reads it and never prints it.');
  const file = path.resolve(value);
  const stat = fs.statSync(file, { throwIfNoEntry: false });
  if (!stat?.isFile()) throw refuse('--client-secret-file does not name a readable file.');
  if (stat.size > 4096) throw refuse(`${file} is larger than a client secret should be.`);
  const secret = fs.readFileSync(file, 'utf8').trim();
  if (!secret || /[\r\n]/.test(secret)) throw refuse(`${file} must hold the client secret alone on one line.`);
  return { file, secret, loose: (stat.mode & 0o077) !== 0 };
}

// An insert with a client_secret is read as display values, so the instance encrypts it; otherwise it stores readable text. An insert without one
// carries a reference, which that setting reads differently.
async function insertQuiet(sdk, table, body) {
  await sdk._guardTableMutation(table, null, Object.fromEntries(Object.entries(body).filter(([k]) => k !== 'client_secret')));
  const reply = await sdk.request(`${sdk.baseURL}/api/now/table/${table}?sysparm_fields=sys_id${body.client_secret ? '&sysparm_input_display_value=true' : ''}`, { method: 'POST', body: JSON.stringify(body) });
  if (!reply?.result || !SYS_ID.test(raw(reply.result.sys_id))) throw new AppError(CodeAPI, `The ${table} insert returned no sys_id, so whether it was created is unknown.`, `Look for it: jsn records list --table ${table} --query "name=${body.name}"`);
  return raw(reply.result.sys_id);
}

export async function createOAuthCredential(sdk, input = {}, { yes = false } = {}) {
  const name = text(input.name, '--name');
  const clientId = text(input.clientId, '--client-id', 255);
  let tokenUrl;
  try { tokenUrl = new URL(String(input.tokenUrl ?? '')); } catch { throw refuse('--token-url must be the remote system\'s https token endpoint.'); }
  if (tokenUrl.protocol !== 'https:') throw refuse('--token-url must use https.');
  const { file, secret, loose } = readSecretFile(input.clientSecretFile);
  if ((await read(sdk, 'oauth_entity', `name=${name}`, 'sys_id', 1)).length) throw refuse(`An application registry named ${name} already exists.`);
  if ((await read(sdk, 'discovery_credentials', `name=${name}`, 'sys_id', 1)).length) throw refuse(`A credential named ${name} already exists.`);
  const plan = { action: 'create', name, registry: { name, type: 'oauth_provider', client_id: clientId, token_url: tokenUrl.href, grant: 'client_credentials' },
    profile: `${name} default_profile`, credential: { name, type: 'oauth_2_0_credentials' }, client_secret_file: file,
    notes: loose ? [`${file} can be read by other users; restrict it (chmod 600) or delete it once this is done.`] : [] };
  if (!yes) return { ...plan, dry_run: true, writes_performed: false };
  const registryId = await insertQuiet(sdk, 'oauth_entity', { name, type: 'oauth_provider', client_id: clientId, client_secret: secret, token_url: tokenUrl.href, default_grant_type: 'client_credentials', active: 'true' });
  // The platform's "Auto generate oauth provider profile" rule makes the profile on insert.
  const profiles = await read(sdk, 'oauth_entity_profile', `oauth_entity=${registryId}`, 'sys_id,name,oauth_entity,grant_type', 3);
  if (profiles.length !== 1 || raw(profiles[0].oauth_entity) !== registryId) {
    throw new AppError(CodeAPI, `Created registry ${name} [${registryId}], but found ${profiles.length} OAuth profiles for it, so no credential was made.`, `Check it: jsn oauthclients show ${registryId}`);
  }
  const profileId = raw(profiles[0].sys_id);
  let credentialId = null; const failed = [];
  try { credentialId = await insertQuiet(sdk, 'oauth_2_0_credentials', { name, oauth_entity_profile: profileId, active: 'true' }); }
  catch (error) { failed.push(`credential: ${error.message}`); }
  const [registry] = await read(sdk, 'oauth_entity', `sys_id=${registryId}`, 'sys_id,name,type,client_id,token_url,default_grant_type,active', 1);
  const [cred] = credentialId ? await read(sdk, 'oauth_2_0_credentials', `sys_id=${credentialId}`, 'sys_id,name,oauth_entity_profile', 1) : [];
  const mismatches = [raw(registry?.client_id) !== clientId && 'client_id', raw(registry?.token_url) !== tokenUrl.href && 'token_url', raw(registry?.type) !== 'oauth_provider' && 'type',
    credentialId && raw(cred?.oauth_entity_profile) !== profileId && 'credential profile'].filter(Boolean);
  return { ...plan, dry_run: false, writes_performed: true, registry_sys_id: registryId, profile: { sys_id: profileId, name: raw(profiles[0].name) }, credential_sys_id: credentialId,
    verified: !failed.length && !mismatches.length, ...(failed.length ? { failed } : {}), ...(mismatches.length ? { mismatches } : {}) };
}

// ── repoint ──

async function target(sdk, input) {
  if ((input.connection === undefined) === (input.restMessage === undefined)) throw refuse('Name exactly one of --connection or --rest-message.');
  if (input.function !== undefined && input.restMessage === undefined) throw refuse('--function goes with --rest-message.');
  if ((input.oauth === undefined) === (input.basic === undefined)) throw refuse('Name exactly one of --oauth or --basic.');
  for (const [flag, value] of [['--connection', input.connection], ['--rest-message', input.restMessage], ['--function', input.function], ['--oauth', input.oauth], ['--basic', input.basic]]) if (value !== undefined) text(value, flag, 200);
  if (input.connection !== undefined) {
    const row = await findOne(sdk, 'http_connection', 'name', input.connection, CONNECTION_FIELDS, 'HTTP connection');
    return { kind: 'connection', table: 'http_connection', sys_id: raw(row.sys_id), name: raw(row.name), current: { credential: raw(row.credential) ? { sys_id: raw(row.credential), name: shown(row.credential) } : null } };
  }
  const message = await findOne(sdk, 'sys_rest_message', 'name', input.restMessage, MESSAGE_FIELDS, 'REST message');
  const row = input.function === undefined ? message
    : await findOne(sdk, 'sys_rest_message_fn', 'function_name', input.function, FUNCTION_FIELDS, 'REST message function', `^rest_message=${raw(message.sys_id)}`);
  if (input.function !== undefined && raw(row.rest_message) !== raw(message.sys_id)) throw malformed(`sys_rest_message_fn ${raw(row.sys_id)} belongs to another REST message`);
  const ref = v => raw(v) ? { sys_id: raw(v), name: shown(v) } : null;
  return { kind: input.function === undefined ? 'rest_message' : 'rest_function', table: input.function === undefined ? 'sys_rest_message' : 'sys_rest_message_fn', sys_id: raw(row.sys_id),
    name: input.function === undefined ? raw(message.name) : `${raw(message.name)} / ${raw(row.function_name)}`, message_name: raw(message.name), function_name: input.function === undefined ? null : raw(row.function_name),
    scope: raw(row.sys_scope) || null,
    current: { authentication_type: raw(row.authentication_type) || null, basic_auth_profile: ref(row.basic_auth_profile), oauth2_profile: ref(row.oauth2_profile) } };
}

const flagFor = t => t.kind === 'connection' ? `--connection "${t.name}"` : `--rest-message "${t.message_name}"${t.function_name ? ` --function "${t.function_name}"` : ''}`;

export async function repoint(sdk, input = {}, { yes = false } = {}) {
  const t = await target(sdk, input);
  const to = input.oauth !== undefined ? 'oauth' : 'basic';
  let body, after, rollback;
  if (t.kind === 'connection') {
    const cls = to === 'oauth' ? 'oauth_2_0_credentials' : 'basic_auth_credentials';
    const cred = await findOne(sdk, 'discovery_credentials', 'name', input[to], 'sys_id,name,sys_class_name,active', to === 'oauth' ? 'OAuth 2.0 credential' : 'Basic Auth credential', `^sys_class_name=${cls}`);
    if (raw(cred.sys_class_name) !== cls) throw malformed(`discovery_credentials ${raw(cred.sys_id)} is not a ${cls} record`);
    if (raw(cred.active) === 'false') throw refuse(`Credential ${raw(cred.name)} is inactive.`);
    if (t.current.credential?.sys_id === raw(cred.sys_id)) throw refuse(`${t.name} already uses ${raw(cred.name)}.`);
    body = { credential: raw(cred.sys_id) };
    after = { credential: { sys_id: raw(cred.sys_id), name: raw(cred.name) } };
    const oldClass = t.current.credential ? raw((await read(sdk, 'discovery_credentials', `sys_id=${t.current.credential.sys_id}`, 'sys_id,sys_class_name', 1))[0]?.sys_class_name) : '';
    rollback = { oauth_2_0_credentials: 'oauth', basic_auth_credentials: 'basic' }[oldClass];
    rollback = rollback ? `jsn connections repoint ${flagFor(t)} --${rollback} "${t.current.credential.name}"` : null;
  } else {
    const profile = to === 'oauth'
      ? await findOne(sdk, 'oauth_entity_profile', 'name', input.oauth, 'sys_id,name', 'OAuth profile')
      : await findOne(sdk, 'sys_auth_profile_basic', 'name', input.basic, 'sys_id,name', 'Basic Auth profile');
    const field = to === 'oauth' ? 'oauth2_profile' : 'basic_auth_profile';
    const type = to === 'oauth' ? 'oauth2' : 'basic';
    if (t.current.authentication_type === type && t.current[field]?.sys_id === raw(profile.sys_id)) throw refuse(`${t.name} already uses ${raw(profile.name)}.`);
    // The other profile stays set, so switching back is one field.
    body = { authentication_type: type, [field]: raw(profile.sys_id) };
    after = { authentication_type: type, [field]: { sys_id: raw(profile.sys_id), name: raw(profile.name) } };
    const prev = t.current.authentication_type;
    const back = prev === 'oauth2' ? t.current.oauth2_profile && `--oauth "${t.current.oauth2_profile.name}"` : prev === 'basic' ? t.current.basic_auth_profile && `--basic "${t.current.basic_auth_profile.name}"` : null;
    rollback = back ? `jsn connections repoint ${flagFor(t)} ${back}` : null;
  }
  const plan = { action: 'repoint', target: { kind: t.kind, table: t.table, sys_id: t.sys_id, name: t.name }, before: t.current, after, rollback,
    notes: rollback ? [] : ['jsn cannot name a rollback command for the current setting; note it from the form before writing.'] };
  if (!yes) return { ...plan, dry_run: true, writes_performed: false };
  // A REST message or function is an application file: it must sit in the scope the write's intent names.
  if (t.kind !== 'connection') assertMutationScope(sdk.mutationContext, t.scope, 'Record target');
  await sdk.request(`${sdk.baseURL}/api/now/table/${t.table}/${t.sys_id}?sysparm_fields=sys_id`, { method: 'PATCH', body: JSON.stringify(body) });
  const [row] = await read(sdk, t.table, `sys_id=${t.sys_id}`, `sys_id,${Object.keys(body).join(',')}`, 1);
  const mismatches = Object.keys(body).filter(k => raw(row?.[k]) !== body[k]);
  return { ...plan, dry_run: false, writes_performed: true, verified: !mismatches.length, ...(mismatches.length ? { mismatches } : {}) };
}

// ── text ──

export function formatPlan(data) {
  const lines = [`${data.count} outbound item(s) still send Basic Auth${data.count ? ':' : '.'}`];
  for (const i of data.items) lines.push(`  ${i.kind.padEnd(13)} ${i.name} [${i.sys_id}]${i.host ? ` to ${i.host}` : ''}; Basic: ${i.basic?.name || '(none set)'}`, `    then: ${i.repoint}`);
  if (data.count) lines.push('What an OAuth 2.0 credential needs:', ...data.needs.map(n => `  ${n}`));
  for (const n of data.notes) lines.push(`Note: ${n}`);
  return lines.join('\n');
}
const auth = s => s.credential !== undefined ? `credential ${s.credential?.name || '(none)'}` : `${s.authentication_type || '(none)'}${s.oauth2_profile ? `, OAuth profile ${s.oauth2_profile.name}` : ''}${s.basic_auth_profile ? `, Basic profile ${s.basic_auth_profile.name}` : ''}`;
export function formatWrite(data) {
  const lines = [];
  if (data.action === 'create') {
    if (data.dry_run) lines.push(`Preview: would create OAuth provider registry ${data.name} (client ID ${data.registry.client_id}, token URL ${data.registry.token_url}, client credentials), its profile ${data.profile} and OAuth 2.0 credential ${data.name}. ${NOTHING}`,
      `  client secret: read from ${data.client_secret_file}; jsn never prints it`);
    else lines.push(data.verified ? `Created registry ${data.name} [${data.registry_sys_id}], profile ${data.profile.name} [${data.profile.sys_id}] and OAuth 2.0 credential [${data.credential_sys_id}].` : `Created registry ${data.name} [${data.registry_sys_id}], but ${[...(data.failed || []), ...(data.mismatches || [])].join('; ')}.`);
  } else {
    lines.push(`${data.dry_run ? 'Preview: would repoint' : data.verified ? 'Repointed' : 'Wrote, but did not read back as sent:'} ${data.target.kind.replace('_', ' ')} ${data.target.name} [${data.target.sys_id}]${data.dry_run ? `. ${NOTHING}` : '.'}`,
      `  before: ${auth(data.before)}`, `  after:  ${auth({ ...data.before, ...data.after })}`);
    if (data.rollback) lines.push(`  roll back: ${data.rollback} --yes`);
  }
  for (const note of data.notes || []) lines.push(`Note: ${note}`);
  if (data.dry_run && data.rerun) lines.push(`Rerun with --yes to write it: ${data.rerun}`);
  return lines.join('\n');
}
