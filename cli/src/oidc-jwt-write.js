// Create and update OIDC provider configurations, JWT providers and JWT claims, and update JWT keys, with the Table
// API on the same fields their forms set. Every input is checked before the first request; a write previews until --yes, sends
// only the fields that differ, reads the record back and reports any field that did not hold. Passwords (a key's
// Signing Key Password, a keystore's password) and client secrets are never written or requested: set those on the
// form. That is why a JWT key is never created here: the platform opens its keystore with that password on insert. OAuth
// registries (oauth_entity and oauth_oidc_entity) are not written here. Each record is an application file, so the
// platform captures it in the selected update set.
import { AppError, CodeAPI, errUsage } from './errors.js';
import { assertMutationScope } from './intended-context.js';
import { findCertificate, readMain } from './certificates.js';
import { assertSafeExactMatch } from './helpers.js';
import { findByName, KEY_FIELDS, KEY_TABLE, PROVIDER_FIELDS, PROVIDER_TABLE, ALGORITHMS } from './jwt.js';
import { CLAIM_FIELDS, findOidcProvider, OIDC_TABLE } from './oidc.js';
import { fetchableUrl } from './oidc-discovery.js';
import { isSysId } from './resolve-record.js';

const raw = value => String(value && typeof value === 'object' ? value.value ?? '' : value ?? '');
const CLAIM_TABLE = 'jwt_claim_validation';
const FIELD = /^[a-z][a-z0-9_]*$/;
const CLAIM_TYPES = ['string', 'boolean', 'integer', 'long', 'double', 'date', 'jsonarray_string'];
const BY_JWS = Object.fromEntries(Object.entries(ALGORITHMS).map(([value, jws]) => [jws, value]));

function text(value, flag, max) {
  const out = String(value ?? '').trim();
  if (!out) throw errUsage(`${flag} cannot be empty.`);
  if (out.length > max) throw errUsage(`${flag} is longer than ${max} characters.`);
  return out;
}
function integer(value, flag, min, max) {
  if (!Number.isSafeInteger(value) || value < min || value > max) throw errUsage(`${flag} must be an integer from ${min} to ${max}.`);
  return String(value);
}
const bool = value => value ? 'true' : 'false';
const given = value => value !== undefined;
// A name is looked up by exact match, so it cannot hold query characters.
function name(value, flag, max) {
  const out = text(value, flag, max);
  try { assertSafeExactMatch(out); } catch { throw errUsage(`${flag} cannot hold * ^ = < > ~ ! or a comma.`); }
  return out;
}

// ---- inputs, checked before any request

function oidcPayload(opts, creating) {
  const payload = {};
  if (given(opts.name)) payload.name = name(opts.name, '--name', 255);
  if (given(opts.metadataUrl)) {
    const url = text(opts.metadataUrl, '--metadata-url', 255);
    const { error } = fetchableUrl(url);
    if (error) throw errUsage(`--metadata-url: ${error}`);
    payload.oidc_url = url;
  }
  if (given(opts.issuer)) {
    const issuer = String(opts.issuer).trim();
    if (issuer && !/^https:\/\/\S+$/.test(issuer)) throw errUsage('--issuer must be an https URL, or \'\' to clear it.');
    payload.issuer_uri = issuer;
  }
  if (given(opts.userClaim)) payload.user_claim = text(opts.userClaim, '--user-claim', 255);
  if (given(opts.userField)) {
    const field = text(opts.userField, '--user-field', 80);
    if (!FIELD.test(field)) throw errUsage('--user-field must be a sys_user field name, such as email or user_name.');
    payload.user_field = field;
  }
  if (given(opts.cacheHours)) payload.oidc_config_cache_life_span = integer(opts.cacheHours, '--cache-hours', 1, 8760);
  if (given(opts.jtiClaim)) payload.jti_claim = text(opts.jtiClaim, '--jti-claim', 255);
  if (given(opts.jti)) payload.enable_jti_verification = bool(opts.jti);
  if (given(opts.ssoOnly)) payload.restrict_to_sso = bool(opts.ssoOnly);
  if (given(opts.active)) payload.active = bool(opts.active);
  if (creating) for (const [field, flag] of [['name', '--name'], ['oidc_url', '--metadata-url'], ['user_claim', '--user-claim'], ['user_field', '--user-field']]) if (!payload[field]) throw errUsage(`${flag} is required to create an OIDC provider.`);
  if (!creating && !Object.keys(payload).length) throw errUsage('Name at least one field to change.');
  return payload;
}

function algorithmValue(value) {
  const key = String(value ?? '').trim();
  const out = ALGORITHMS[key] ? key : BY_JWS[key.toUpperCase()];
  if (!out) throw errUsage(`--algorithm must be one of ${Object.values(ALGORITHMS).join(', ')}.`);
  // The platform's own rules: HMAC needs a shared secret jsn does not set, and EC signs only from a KMF crypto module.
  if (/^hmac_/.test(out)) throw errUsage('An HMAC key signs with a shared secret in its Signing Key field, which jsn does not set. Change it on the JWT Keys form.');
  if (/^es_/.test(out)) throw errUsage('The instance signs Elliptic Curve keys only from a KMF crypto module, which jsn does not set. Change it on the JWT Keys form.');
  return out;
}

function keyPayload(opts) {
  const payload = {};
  if (given(opts.name)) payload.name = name(opts.name, '--name', 40);
  if (given(opts.algorithm)) payload.signing_algorithm = algorithmValue(opts.algorithm);
  if (given(opts.kid)) {
    payload.kid = String(opts.kid).trim();
    if (payload.kid.length > 40) throw errUsage('--kid is longer than 40 characters.');
  }
  if (given(opts.x5t)) payload.x5t_header = bool(opts.x5t);
  if (given(opts.active)) payload.active = bool(opts.active);
  if (given(opts.keystore)) text(opts.keystore, '--keystore', 128);
  if (!Object.keys(payload).length && !given(opts.keystore)) throw errUsage('Name at least one field to change.');
  return payload;
}

function providerPayload(opts, creating) {
  const payload = {};
  if (given(opts.name)) payload.name = name(opts.name, '--name', 40);
  if (given(opts.expiry)) payload.expiry_interval = integer(opts.expiry, '--expiry', 1, 31536000);
  if (given(opts.key)) text(opts.key, '--key', 40);
  if (creating) {
    if (!payload.name) throw errUsage('--name is required to create a JWT provider.');
    if (!given(opts.key)) throw errUsage('--key is required: the JWT key that signs its tokens.');
    payload.expiry_interval ??= '3600';
  }
  if (!creating && !Object.keys(payload).length && !given(opts.key)) throw errUsage('Name at least one field to change.');
  return payload;
}

function claimPayload(opts, creating) {
  const payload = {};
  if (creating) {
    if (given(opts.provider) === given(opts.oidc)) throw errUsage('Name the claim\'s owner with one of --provider (a JWT provider) or --oidc (an OIDC provider).');
    payload.name = name(opts.name, '--name', 255);
  }
  if (given(opts.value)) payload.claim_value = String(opts.value);
  if (given(opts.type)) {
    if (!CLAIM_TYPES.includes(String(opts.type))) throw errUsage(`--type must be one of ${CLAIM_TYPES.join(', ')}.`);
    payload.claim_value_type = String(opts.type);
  }
  if (given(opts.lookupPath)) {
    const path = String(opts.lookupPath).trim();
    if (path && !/^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)*$/.test(path)) throw errUsage('--lookup-path must be a dotted field path, such as user.email, or \'\' to clear it.');
    payload.lookup_field_path = path;
  }
  if (given(opts.standard)) payload.is_standard_claim = bool(opts.standard);
  if (creating) {
    payload.claim_value_type ??= 'string';
    if (given(opts.oidc) && !payload.claim_value && !payload.lookup_field_path) throw errUsage('An OIDC claim validation needs --value or --lookup-path; one with neither checks nothing.');
  }
  if (!creating && !Object.keys(payload).length) throw errUsage('Name at least one field to change.');
  return payload;
}

// ---- plans: resolve what the inputs name, and work out what would change

function changes(current, payload) {
  return Object.entries(payload).filter(([field, value]) => !current || raw(current[field]) !== value).map(([field, value]) => ({ field, from: current ? raw(current[field]) : null, to: value }));
}

// The instance matches name= without regard to case, so a rename that only changes case must not find itself.
async function refuseDuplicate(sdk, table, label, value, self) {
  const rows = await readMain(sdk, table, `name=${value}${self ? `^sys_id!=${self}` : ''}`, 'sys_id,name', 1);
  if (rows.length) throw errUsage(`${/^[aeiou]/i.test(label) ? 'An' : 'A'} ${label} named "${value}" already exists (${raw(rows[0].sys_id)}). Change it with update, or choose another name.`);
}

// The platform refuses a JWT key whose keystore is not an active Java or BC FIPS keystore, so jsn refuses it first.
async function keystore(sdk, identifier, warnings) {
  const cert = await findCertificate(sdk, identifier, 'sys_id,name,type,active,expires');
  if (!/^(key_store|bcfks_key_store)$/.test(raw(cert.type))) throw errUsage(`${raw(cert.name)} is a ${raw(cert.type)} certificate; the instance signs only from a Java or BC FIPS keystore.`);
  if (raw(cert.active) !== 'true') throw errUsage(`${raw(cert.name)} is inactive; the instance signs only from an active keystore.`);
  warnings.push('The instance opens the new keystore with this key\'s Signing Key Password. If that password differs, the update is refused; set both on the JWT Keys form.');
  return raw(cert.sys_id);
}

export async function planWrite(sdk, kind, opts) {
  const creating = !given(opts.target);
  const warnings = [];
  if (kind === 'oidc') {
    const payload = oidcPayload(opts, creating);
    const current = creating ? null : await findOidcProvider(sdk, opts.target);
    if (creating || (payload.name && payload.name !== raw(current.name))) await refuseDuplicate(sdk, OIDC_TABLE, 'OIDC provider', payload.name, current && raw(current.sys_id));
    if (payload.enable_jti_verification === 'true' && !(payload.jti_claim ?? raw(current?.jti_claim))) warnings.push('JTI verification is on with no JTI claim named.');
    return { kind, table: OIDC_TABLE, label: 'OIDC provider', current, payload, changes: changes(current, payload), warnings };
  }
  if (kind === 'key') {
    const payload = keyPayload(opts);
    const current = await findByName(sdk, KEY_TABLE, 'JWT key', opts.target, KEY_FIELDS, 'jsn jwt keys lists them.');
    if (raw(current.key_source) === 'kmf' || /^hmac_/.test(raw(current.signing_algorithm))) throw errUsage(`${raw(current.name)} is ${raw(current.key_source) === 'kmf' ? 'a KMF crypto module' : 'an HMAC'} key, which jsn does not change. Change it on the JWT Keys form.`);
    if (payload.name && payload.name !== raw(current.name)) await refuseDuplicate(sdk, KEY_TABLE, 'JWT key', payload.name, raw(current.sys_id));
    if (given(opts.keystore)) {
      const id = await keystore(sdk, opts.keystore, warnings);
      if (id !== raw(current.signing_keystore)) payload.signing_keystore = id;
      else warnings.pop();
    }
    return { kind, table: KEY_TABLE, label: 'JWT key', current, payload, changes: changes(current, payload), warnings };
  }
  if (kind === 'provider') {
    const payload = providerPayload(opts, creating);
    const current = creating ? null : await findByName(sdk, PROVIDER_TABLE, 'JWT provider', opts.target, PROVIDER_FIELDS, 'jsn jwt list shows them.');
    if (creating || (payload.name && payload.name !== raw(current.name))) await refuseDuplicate(sdk, PROVIDER_TABLE, 'JWT provider', payload.name, current && raw(current.sys_id));
    if (given(opts.key)) {
      const key = await findByName(sdk, KEY_TABLE, 'JWT key', opts.key, KEY_FIELDS, 'jsn jwt keys lists them.');
      if (raw(key.active) !== 'true') warnings.push(`The key ${raw(key.name)} is inactive.`);
      payload.jwt_keystore_alias = raw(key.sys_id);
    }
    return { kind, table: PROVIDER_TABLE, label: 'JWT provider', current, payload, changes: changes(current, payload), warnings };
  }
  // claim
  const payload = claimPayload(opts, creating);
  let current = null;
  if (creating) {
    const owner = given(opts.oidc) ? await findOidcProvider(sdk, opts.oidc) : await findByName(sdk, PROVIDER_TABLE, 'JWT provider', opts.provider, PROVIDER_FIELDS, 'jsn jwt list shows them.');
    const field = given(opts.oidc) ? 'oidc_provider' : 'jwt_provider';
    payload[field] = raw(owner.sys_id);
    const same = await readMain(sdk, CLAIM_TABLE, `${field}=${raw(owner.sys_id)}^name=${payload.name}`, 'sys_id', 1);
    if (same.length) throw errUsage(`${raw(owner.name)} already has a claim named ${payload.name} (${raw(same[0].sys_id)}). Change it with jsn jwt claim-update.`);
  } else {
    const id = String(opts.target).trim();
    if (!isSysId(id)) throw errUsage('Name the claim by its sys_id. jsn jwt show or jsn oidc show lists them.');
    const rows = await readMain(sdk, CLAIM_TABLE, `sys_id=${id}`, `sys_id,${CLAIM_FIELDS}`, 1);
    if (!rows.length || raw(rows[0].sys_id) !== id) throw errUsage(`No claim ${id} was found.`);
    current = rows[0];
    const lookup = payload.lookup_field_path ?? raw(current.lookup_field_path), value = payload.claim_value ?? raw(current.claim_value);
    if (raw(current.oidc_provider) && !lookup && !value) warnings.push('This OIDC claim validation would have no value and no lookup path, so it would check nothing.');
  }
  return { kind, table: CLAIM_TABLE, label: 'claim', current, payload, changes: changes(current, payload), warnings };
}

// ---- the write and its read-back

export async function applyWrite(app, plan) {
  const sdk = app.sdk;
  const body = Object.fromEntries(plan.changes.map(change => [change.field, change.to]));
  let id = plan.current ? raw(plan.current.sys_id) : null;
  // Every read names its fields, so a password or secret column is never requested.
  const readBack = async () => (await readMain(sdk, plan.table, `sys_id=${id}`, ['sys_id', 'name', 'sys_scope', ...plan.changes.map(change => change.field)].join(','), 1))[0];
  if (id) {
    if (app.mutationContext?.verified) assertMutationScope(app.mutationContext, raw((await readBack())?.sys_scope), 'Resolved target');
    await sdk.update(plan.table, id, body, { method: 'PATCH' });
  } else {
    const created = await sdk.create(plan.table, body);
    id = raw(created?.sys_id);
    if (!isSysId(id)) throw new AppError(CodeAPI, `The instance did not return a sys_id for the new ${plan.label}.`);
  }
  let back;
  try { back = await readBack(); } catch (error) { return { sys_id: id, verified: false, verification_error: error.message, mismatches: [] }; }
  if (!back || raw(back.sys_id) !== id) return { sys_id: id, verified: false, verification_error: `${plan.table} ${id} could not be read back.`, mismatches: [] };
  const mismatches = plan.changes.filter(change => raw(back[change.field]) !== change.to).map(change => ({ field: change.field, sent: change.to, stored: raw(back[change.field]) }));
  return { sys_id: id, name: raw(back.name), scope: raw(back.sys_scope), verified: !mismatches.length, mismatches };
}

export function formatWrite(data) {
  const lines = [`${data.dry_run ? 'Would' : data.writes_performed ? 'Did' : 'Would'} ${data.action} ${data.label}${data.target ? ` ${data.target.name} [${data.target.sys_id}]` : ''}`];
  for (const change of data.changes) lines.push(`  ${change.field}: ${change.from === null ? '' : `${JSON.stringify(change.from)} -> `}${JSON.stringify(change.to)}`);
  if (!data.changes.length) lines.push('  Nothing to change.');
  for (const text of data.warnings) lines.push(`! ${text}`);
  if (data.result) {
    lines.push(data.result.verified ? `Read back ${data.result.sys_id}: every field holds.` : `Read back ${data.result.sys_id}: ${data.result.verification_error || 'some fields did not hold'}.`);
    for (const m of data.result.mismatches) lines.push(`  ${m.field}: sent ${JSON.stringify(m.sent)}, stored ${JSON.stringify(m.stored)}`);
  }
  if (data.rerun) lines.push('', `To write it: ${data.rerun}`);
  return lines.join('\n');
}


// Plan, then preview or write. Returns the data and whether the write failed to hold.
export async function runWrite(app, argv, kind, opts) {
  const plan = await planWrite(app.sdk, kind, opts);
  const action = plan.current ? 'update' : 'create';
  const data = { action, label: plan.label, table: plan.table, target: plan.current ? { sys_id: raw(plan.current.sys_id), name: raw(plan.current.name) } : null,
    changes: plan.changes, warnings: plan.warnings, dry_run: !argv.yes || argv.dryRun === true, writes_performed: false };
  if (!plan.changes.length) return { data, summary: `${data.target?.name ?? plan.label} already has these values; nothing was written` };
  if (data.dry_run) {
    const { buildRerunCommand } = await import('./helpers.js');
    data.rerun = buildRerunCommand(argv, { rerun: [...(argv._rawArgs ?? argv._).filter(token => !['--no-yes', '--dry-run', '--yes'].includes(token)), '--yes'] });
    return { data, summary: `Dry run: would ${action} the ${plan.label}${data.target ? ` ${data.target.name}` : ''} (${plan.changes.length} field(s)); nothing was written`,
      breadcrumbs: [{ action, cmd: data.rerun, description: 'Write it after your user approves it, with --expect-scope and --expect-update-set unless your project config names them' }] };
  }
  data.result = await applyWrite(app, plan);
  data.writes_performed = true;
  const name = data.target?.name ?? data.result.name ?? plan.label;
  return { data, failed: !data.result.verified, summary: data.result.verified ? `${action === 'create' ? 'Created' : 'Updated'} the ${plan.label} ${name} [${data.result.sys_id}] and read it back` : `The ${plan.label} ${name} was sent the ${action}, but it did not read back as sent` };
}
