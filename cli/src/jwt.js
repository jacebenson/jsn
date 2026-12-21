// JWT providers (jwt_provider) and JWT keys (jwt_keystore_aliases), read-only: each provider's signing key, algorithm,
// token lifespan and claims, the certificate or crypto module behind each key with its expiry, and the OAuth registries
// and profiles that name a provider. Signing key passwords and key store passwords are never read.
import { AppError, CodeAmbiguous, CodeAPI, errNotFoundHint, errUsage, errUsageHint } from './errors.js';
import { assertSafeExactMatch } from './helpers.js';
import { isSysId } from './resolve-record.js';
import { bounds, CERT_TABLE, certView, children, left, page, readMain } from './certificates.js';
import { CLAIM_FIELDS, claimView } from './oidc.js';

export const PROVIDER_TABLE = 'jwt_provider';
export const KEY_TABLE = 'jwt_keystore_aliases';
const raw = value => String(value && typeof value === 'object' ? value.value ?? '' : value ?? '');
const isOn = value => ['true', '1'].includes(raw(value));
const int = value => /^-?\d+$/.test(raw(value)) ? Number(raw(value)) : null;
export const PROVIDER_FIELDS = 'sys_id,name,expiry_interval,jwt_keystore_alias,jwt_api_script,sys_scope';
export const KEY_FIELDS = 'sys_id,name,active,key_source,signing_algorithm,signing_keystore,kid,x5t_header,expiry,sys_scope';
export const ALGORITHMS = { rsa_256: 'RS256', rsa_384: 'RS384', rsa_512: 'RS512', es_256: 'ES256', es_384: 'ES384', es_512: 'ES512', hmac_256: 'HS256', hmac_384: 'HS384', hmac_512: 'HS512' };
const SOURCES = { sys_certificate: 'Signing Keystore', kmf: 'KMF Crypto Module' };
const CERT_FIELDS = 'sys_id,name,type,format,active,subject,issuer,valid_from,expires,sys_class_name,sys_scope';

export const keyView = row => ({ sys_id: raw(row.sys_id), name: raw(row.name), active: isOn(row.active), key_source: raw(row.key_source), signing_algorithm: raw(row.signing_algorithm),
  jws_algorithm: ALGORITHMS[raw(row.signing_algorithm)] ?? null, kid: raw(row.kid), x5t_header: isOn(row.x5t_header), expiry: raw(row.expiry), keystore_id: raw(row.signing_keystore), scope: raw(row.sys_scope) });

// An HMAC key signs with the shared secret in its Signing Key field, so it needs no keystore.
export const needsKeystore = key => key.key_source === 'sys_certificate' && !/^hmac_/.test(key.signing_algorithm);
// Attach each key's keystore certificate and say what is wrong with the pair.
async function withKeystores(sdk, keys, warnings, now) {
  const ids = [...new Set(keys.map(key => key.keystore_id).filter(isSysId))];
  const rows = await children(sdk, CERT_TABLE, 'sys_id', ids, CERT_FIELDS, warnings, { optional: true });
  // An unreadable certificate table leaves each keystore unknown, never missing.
  if (rows === null) warnings.push(`${CERT_TABLE} could not be read, so the keystore behind each key is unknown.`);
  const certs = new Map((rows ?? []).map(row => [raw(row.sys_id), certView(row, now)]));
  for (const key of keys) {
    key.keystore = key.keystore_id ? certs.get(key.keystore_id) ?? null : null;
    key.keystore_unknown = Boolean(key.keystore_id) && rows === null;
    key.notes = [];
    if (needsKeystore(key) && !key.keystore_id) key.notes.push('Its key source is a signing keystore, and none is set.');
    if (key.keystore_id && !key.keystore && rows !== null) key.notes.push(`Its signing keystore ${key.keystore_id} does not exist.`);
    if (key.keystore?.expired) key.notes.push(`Its keystore certificate ${left(key.keystore)}.`);
    if (key.keystore && !key.keystore.active) key.notes.push('Its keystore certificate is inactive.');
    // The platform's own rules on jwt_keystore_aliases: RSA signs only from a JKS or BC FIPS keystore, EC only from KMF.
    if (key.keystore && !/^(key_store|bcfks_key_store)$/.test(key.keystore.type)) key.notes.push(`Its keystore is a ${key.keystore.type} certificate; the instance signs only from a Java or BC FIPS keystore.`);
    if (key.key_source === 'sys_certificate' && /^es_/.test(key.signing_algorithm)) key.notes.push('The instance signs Elliptic Curve keys only from a KMF crypto module.');
    if (/^hmac_/.test(key.signing_algorithm)) key.notes.push('It signs with a shared secret (HMAC), not a key pair.');
  }
  return keys;
}

// Registries and OAuth profiles that name each provider.
async function providerUses(sdk, ids, warnings) {
  const registries = await children(sdk, 'oauth_entity', 'jwt_provider', ids, 'name,type,active', warnings, { optional: true });
  const profiles = await children(sdk, 'oauth_entity_profile', 'jwt_provider', ids, 'name,oauth_entity,grant_type', warnings, { optional: true });
  if (registries === null) warnings.push('oauth_entity could not be read, so the registries using each provider are unknown.');
  if (profiles === null) warnings.push('oauth_entity_profile could not be read, so the OAuth profiles using each provider are unknown.');
  return id => ({
    registries: registries === null ? null : registries.filter(row => raw(row.jwt_provider) === id).map(row => ({ sys_id: raw(row.sys_id), name: raw(row.name), type: raw(row.type), active: isOn(row.active) })),
    profiles: profiles === null ? null : profiles.filter(row => raw(row.jwt_provider) === id).map(row => ({ sys_id: raw(row.sys_id), name: raw(row.name), oauth_entity: raw(row.oauth_entity), grant_type: raw(row.grant_type) })),
  });
}

async function providerDetails(sdk, rows, warnings, now) {
  const keyIds = [...new Set(rows.map(row => raw(row.jwt_keystore_alias)).filter(isSysId))];
  const keyRows = await children(sdk, KEY_TABLE, 'sys_id', keyIds, KEY_FIELDS, warnings, { optional: true });
  if (keyRows === null) warnings.push(`${KEY_TABLE} could not be read, so each provider's signing key is unknown.`);
  const keys = new Map((await withKeystores(sdk, (keyRows ?? []).map(keyView), warnings, now)).map(key => [key.sys_id, key]));
  const ids = rows.map(row => raw(row.sys_id));
  const claims = await children(sdk, 'jwt_claim_validation', 'jwt_provider', ids, CLAIM_FIELDS, warnings, { optional: true });
  if (claims === null) warnings.push('jwt_claim_validation could not be read, so claims are unknown.');
  const usesOf = await providerUses(sdk, ids, warnings);
  return rows.map(row => {
    const id = raw(row.sys_id), keyId = raw(row.jwt_keystore_alias), key = keyId ? keys.get(keyId) ?? null : null, notes = [];
    if (!keyId) notes.push('It has no signing key.');
    else if (!key) notes.push(`Its signing key ${keyId} was not found or cannot be read.`);
    else {
      if (!key.active) notes.push(`Its signing key ${key.name} is inactive.`);
      notes.push(...key.notes.map(note => `Key ${key.name}: ${note}`));
    }
    const uses = usesOf(id);
    if (uses.registries?.length === 0 && uses.profiles?.length === 0) notes.push('No OAuth registry or profile names it; a script can still use it by sys_id.');
    return { sys_id: id, name: raw(row.name), expiry_seconds: int(row.expiry_interval), api_script: raw(row.jwt_api_script), scope: raw(row.sys_scope), key,
      claims: claims === null ? null : claims.filter(claim => raw(claim.jwt_provider) === id).map(claimView), ...uses, notes };
  });
}

export async function listJwtProviders(sdk, { limit = 50, offset = 0, now = Date.now() } = {}) {
  bounds(limit, offset);
  const { rows, pagination } = page(await readMain(sdk, PROVIDER_TABLE, 'ORDERBYname^ORDERBYsys_id', PROVIDER_FIELDS, limit + 1, offset), limit, offset);
  const warnings = [];
  const providers = await providerDetails(sdk, rows, warnings, now);
  const counts = { providers: providers.length, without_key: providers.filter(provider => !provider.key).length, with_notes: providers.filter(provider => provider.notes.length).length };
  return { counts, providers, warnings, pagination };
}

export async function findByName(sdk, table, label, identifier, fields, listHint) {
  const value = String(identifier ?? '').trim();
  if (!value) throw errUsage(`Name a ${label} by sys_id or name. ${listHint}`);
  try { assertSafeExactMatch(value); }
  catch (error) { throw errUsageHint(error.message, `Name the ${label} by its sys_id instead.`); }
  const rows = await readMain(sdk, table, `${isSysId(value) ? 'sys_id' : 'name'}=${value}`, fields, 21);
  if (rows.length > 1) throw new AppError(CodeAmbiguous, `${rows.length > 20 ? 'More than 20' : rows.length} ${label}s are named "${value}". Name one by sys_id.`, rows.slice(0, 20).map(row => `${raw(row.sys_id)}  ${raw(row.name)}`).join('\n'));
  if (!rows.length) throw errNotFoundHint(label[0].toUpperCase() + label.slice(1), value, listHint);
  if (isSysId(value) && raw(rows[0].sys_id) !== value) throw new AppError(CodeAPI, `${table} returned ${raw(rows[0].sys_id)} for ${value}.`);
  return rows[0];
}

export async function showJwtProvider(sdk, identifier, { now = Date.now() } = {}) {
  const row = await findByName(sdk, PROVIDER_TABLE, 'JWT provider', identifier, PROVIDER_FIELDS, 'jsn jwt list shows them.');
  const warnings = [];
  const [provider] = await providerDetails(sdk, [row], warnings, now);
  const script = isSysId(provider.api_script) ? (await children(sdk, 'sys_script_include', 'sys_id', [provider.api_script], 'name,api_name,active', warnings, { optional: true }))?.[0] : null;
  if (script) provider.api_script = { sys_id: raw(script.sys_id), name: raw(script.name), api_name: raw(script.api_name), active: isOn(script.active) };
  for (const claim of provider.claims ?? []) if (!claim.value && !claim.lookup_field_path) warnings.push(`The claim ${claim.name} has no value, so the token carries it only if the code that asks for the token sets it.`);
  return { provider, warnings: [...provider.notes, ...warnings] };
}

const keyText = key => `${key.name} (${key.jws_algorithm || key.signing_algorithm || 'no algorithm'}, ${SOURCES[key.key_source] || key.key_source || 'no key source'}${key.kid ? `, kid ${key.kid}` : ''}${key.active ? '' : ', inactive'})`;
const certText = cert => `${cert.name} (${cert.type || 'no type'}, expires ${cert.expires || '-'} UTC, ${left(cert)})`;
const usedText = p => p.registries === null || p.profiles === null ? 'unknown' : [...p.registries.map(r => `${r.name}${r.active ? '' : ' (inactive)'}`), ...p.profiles.map(r => `profile ${r.name}`)].join(', ') || 'nothing';

export function formatJwtProviders(data) {
  const lines = [];
  for (const p of data.providers) {
    lines.push(`${p.name} [${p.sys_id}]: tokens live ${p.expiry_seconds ?? '?'}s; key ${p.key ? keyText(p.key) : 'none'}`);
    if (p.key?.keystore) lines.push(`  Keystore ${certText(p.key.keystore)}`);
    lines.push(`  Claims: ${p.claims === null ? 'unknown' : p.claims.map(c => `${c.name}${c.value ? `=${c.value}` : ''}`).join(', ') || 'none'}; used by ${usedText(p)}`);
    for (const note of p.notes) lines.push(`  ${note}`);
  }
  for (const text of data.warnings) lines.push(`! ${text}`);
  lines.push('', `${data.counts.providers} JWT provider(s): ${data.counts.without_key} without a readable key, ${data.counts.with_notes} with notes${data.pagination.has_more ? `; more from --offset ${data.pagination.next_offset}` : ''}.`);
  return lines.join('\n');
}

export function formatJwtProvider(data) {
  const p = data.provider, script = p.api_script && typeof p.api_script === 'object' ? `${p.api_script.name}${p.api_script.active ? '' : ' (inactive)'}` : p.api_script || 'none';
  const lines = [`${p.name} [${p.sys_id}]`, `  Tokens live ${p.expiry_seconds ?? '?'}s; API script ${script}`, `  Signing key ${p.key ? `${keyText(p.key)} [${p.key.sys_id}]` : 'none'}`];
  if (p.key?.keystore) lines.push(`  Keystore ${certText(p.key.keystore)} [${p.key.keystore.sys_id}]`);
  lines.push(...data.warnings.map(text => `! ${text}`), '', `Claims (${p.claims?.length ?? 'unknown'})`);
  for (const c of p.claims ?? []) lines.push(`  ${c.name} = ${c.value || '(set by the caller)'} (${c.value_type || 'string'}${c.standard ? ', standard' : ''})`);
  lines.push(`Used by: ${usedText(p)}`);
  return lines.join('\n');
}

export async function listJwtKeys(sdk, { limit = 50, offset = 0, now = Date.now() } = {}) {
  bounds(limit, offset);
  const { rows, pagination } = page(await readMain(sdk, KEY_TABLE, 'ORDERBYname^ORDERBYsys_id', KEY_FIELDS, limit + 1, offset), limit, offset);
  const warnings = [];
  const keys = await withKeystores(sdk, rows.map(keyView), warnings, now);
  const providers = await children(sdk, PROVIDER_TABLE, 'jwt_keystore_alias', keys.map(key => key.sys_id), 'name', warnings, { optional: true });
  if (providers === null) warnings.push('jwt_provider could not be read, so the providers using each key are unknown.');
  for (const key of keys) key.providers = providers === null ? null : providers.filter(row => raw(row.jwt_keystore_alias) === key.sys_id).map(row => ({ sys_id: raw(row.sys_id), name: raw(row.name) }));
  const counts = { keys: keys.length, active: keys.filter(key => key.active).length, missing_keystore: keys.filter(key => needsKeystore(key) && !key.keystore && !key.keystore_unknown).length,
    expired_keystore: keys.filter(key => key.keystore?.expired).length, unused: providers === null ? null : keys.filter(key => !key.providers.length).length };
  return { counts, keys, warnings, pagination };
}

export function formatJwtKeys(data) {
  const lines = [];
  for (const key of data.keys) {
    lines.push(`${keyText(key)} [${key.sys_id}]${key.x5t_header ? ', sends x5t' : ''}${key.expiry ? `, key expiry ${key.expiry} UTC` : ''}`);
    lines.push(`  Keystore ${key.keystore ? certText(key.keystore) : key.key_source === 'kmf' ? 'none (KMF crypto module)' : 'none'}; providers ${key.providers === null ? 'unknown' : key.providers.map(p => p.name).join(', ') || 'none'}`);
    for (const note of key.notes) lines.push(`  ${note}`);
  }
  for (const text of data.warnings) lines.push(`! ${text}`);
  const c = data.counts;
  lines.push('', `${c.keys} JWT key(s): ${c.active} active, ${c.missing_keystore} with a missing keystore, ${c.expired_keystore} on an expired certificate, ${c.unused ?? 'unknown'} unused${data.pagination.has_more ? `; more from --offset ${data.pagination.next_offset}` : ''}.`);
  return lines.join('\n');
}
