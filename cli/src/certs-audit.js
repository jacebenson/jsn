// One audit across certificates, JWT keys, OIDC providers and claim validations, read-only. Findings: certificates
// expiring within N days, expired certificates still referenced, JWT keys whose keystore is missing or holds no private
// key, OIDC providers whose metadata URL does not answer (fetched from this machine, public URLs only), and OIDC claim
// validations with no value and no lookup path, which check nothing. A table that cannot be read is named, never
// taken as clean.
import { errUsage } from './errors.js';
import { CERT_TABLE, certificateUses, certView, left, readMain, readOptional } from './certificates.js';
import { KEY_FIELDS, KEY_TABLE, keyView, needsKeystore } from './jwt.js';
import { CLAIM_FIELDS, OIDC_FIELDS, OIDC_TABLE, providerView } from './oidc.js';
import { checkDiscovery } from './oidc-discovery.js';

const MAX = 1000;
const raw = value => String(value && typeof value === 'object' ? value.value ?? '' : value ?? '');
const chunks = (list, size) => Array.from({ length: Math.ceil(list.length / size) }, (_, n) => list.slice(n * size, n * size + size));

export async function auditCertificates(sdk, { days = 30, all = false, fetch = true, now = Date.now() } = {}) {
  if (!Number.isSafeInteger(days) || days < 1 || days > 3650) throw errUsage('--days must be an integer from 1 to 3650.');
  const findings = [], warnings = [], unread = [];
  const capped = (rows, table) => { if (rows && rows.length > MAX) warnings.push(`Only the first ${MAX} ${table} rows were checked.`); return rows?.slice(0, MAX) ?? null; };

  const certRows = capped(await readMain(sdk, CERT_TABLE, 'ORDERBYexpires^ORDERBYsys_id', 'sys_id,name,type,active,subject,issuer,valid_from,expires,sys_class_name,sys_scope', MAX + 1), CERT_TABLE);
  const certs = certRows.map(row => certView(row, now));
  const expiring = certs.filter(cert => cert.active && cert.expired === false && cert.days_left <= days);
  const expired = certs.filter(cert => cert.expired);
  const uses = new Map();
  for (const ids of chunks([...expiring, ...expired].map(cert => cert.sys_id), 100)) {
    const found = await certificateUses(sdk, ids, warnings);
    // With a use table unread, an empty list is unknown, not unused.
    for (const [id, list] of found.uses) uses.set(id, list.length || !found.unknown.length ? list : null);
    for (const table of found.unknown) if (!unread.includes(table)) unread.push(table);
  }
  const named = cert => ({ sys_id: cert.sys_id, name: cert.name, type: cert.type, expires: cert.expires, days_left: cert.days_left });
  for (const cert of expiring) findings.push({ kind: 'certificate_expiring', ...named(cert), uses: uses.get(cert.sys_id)?.length ?? null, text: `${cert.name} ${left(cert)} (expires ${cert.expires} UTC)${uses.get(cert.sys_id)?.length ? `, used by ${uses.get(cert.sys_id).length} record(s)` : ''}.` });
  for (const cert of expired.filter(cert => uses.get(cert.sys_id)?.length)) {
    const list = uses.get(cert.sys_id);
    findings.push({ kind: 'expired_certificate_in_use', ...named(cert), uses: list.map(use => ({ kind: use.kind, table: use.table, sys_id: use.sys_id, name: use.name })), text: `${cert.name} ${left(cert)} and is still used by ${list.map(use => `${use.label} ${use.name}`).join(', ')}.` });
  }

  const keyRows = capped(await readOptional(sdk, KEY_TABLE, 'ORDERBYname^ORDERBYsys_id', KEY_FIELDS, MAX + 1), KEY_TABLE);
  if (keyRows === null) unread.push(KEY_TABLE);
  const byId = new Map(certs.map(cert => [cert.sys_id, cert]));
  // A keystore beyond the certificates read is looked up by sys_id, so a long certificate list cannot make it look missing.
  const outside = [...new Set((keyRows ?? []).map(row => raw(row.signing_keystore)).filter(id => id && !byId.has(id)))];
  const extra = outside.length ? await readOptional(sdk, CERT_TABLE, `sys_idIN${outside.join(',')}`, 'sys_id,name,type,active,expires', outside.length) : [];
  if (extra === null) unread.push(`${CERT_TABLE} (keystores)`);
  for (const row of extra ?? []) byId.set(raw(row.sys_id), certView(row, now));
  for (const key of (keyRows ?? []).map(keyView).filter(key => key.active && needsKeystore(key))) {
    const store = key.keystore_id ? byId.get(key.keystore_id) : null;
    if (!key.keystore_id) findings.push({ kind: 'jwt_key_missing_keystore', sys_id: key.sys_id, name: key.name, keystore_id: null, text: `JWT key ${key.name} signs from a keystore and has none set.` });
    else if (!store && extra !== null) findings.push({ kind: 'jwt_key_missing_keystore', sys_id: key.sys_id, name: key.name, keystore_id: key.keystore_id, text: `JWT key ${key.name} names keystore ${key.keystore_id}, which does not exist.` });
    // The platform signs RSA only from a Java or BC FIPS keystore, and EC only from KMF.
    else if (store && !/^(key_store|bcfks_key_store)$/.test(store.type)) findings.push({ kind: 'jwt_key_wrong_keystore', sys_id: key.sys_id, name: key.name, keystore_id: key.keystore_id, text: `JWT key ${key.name} signs from ${store.name}, a ${store.type} certificate; the instance signs only from a Java or BC FIPS keystore.` });
  }

  const providerRows = capped(await readOptional(sdk, OIDC_TABLE, `${all ? '' : 'active=true^'}ORDERBYname^ORDERBYsys_id`, OIDC_FIELDS, MAX + 1), OIDC_TABLE);
  if (providerRows === null) unread.push(OIDC_TABLE);
  const providers = (providerRows ?? []).map(providerView);
  const checked = [];
  if (fetch) {
    for (const provider of providers) {
      const check = await checkDiscovery(provider.metadata_url, { issuer: provider.issuer });
      checked.push(provider.sys_id);
      if (!check.metadata.ok) findings.push({ kind: 'oidc_metadata_unreachable', sys_id: provider.sys_id, name: provider.name, url: provider.metadata_url, error: check.metadata.error, text: `OIDC provider ${provider.name}: its metadata URL did not answer. ${check.metadata.error}` });
      else if (check.jwks && !check.jwks.ok) findings.push({ kind: 'oidc_jwks_unreachable', sys_id: provider.sys_id, name: provider.name, url: check.jwks.url, error: check.jwks.error, text: `OIDC provider ${provider.name}: its JWKS did not answer. ${check.jwks.error}` });
      else if (check.metadata.issuer_matches === false) findings.push({ kind: 'oidc_issuer_mismatch', sys_id: provider.sys_id, name: provider.name, issuer: check.metadata.issuer, expected: check.metadata.expected_issuer, text: `OIDC provider ${provider.name}: the discovery issuer ${check.metadata.issuer} is not ${check.metadata.expected_issuer}.` });
    }
  } else if (providers.length) warnings.push('OIDC metadata URLs were not fetched (--no-fetch).');

  const claimRows = capped(await readOptional(sdk, 'jwt_claim_validation', 'oidc_providerISNOTEMPTY^ORDERBYname', `sys_id,${CLAIM_FIELDS}`, MAX + 1), 'jwt_claim_validation');
  if (claimRows === null) unread.push('jwt_claim_validation');
  for (const row of (claimRows ?? []).filter(row => raw(row.oidc_provider) && !raw(row.claim_value) && !raw(row.lookup_field_path))) {
    findings.push({ kind: 'claim_checks_nothing', sys_id: raw(row.sys_id), name: raw(row.name), oidc_provider: raw(row.oidc_provider), text: `Claim validation ${raw(row.name)} on OIDC provider ${raw(row.oidc_provider)} has no value and no lookup field path, so it checks nothing.` });
  }

  if (unread.length) warnings.push(`Not checked, as they could not be read: ${unread.join(', ')}.`);
  const counts = { certificates: certs.length, jwt_keys: keyRows?.length ?? null, oidc_providers: providerRows === null ? null : providers.length, oidc_fetched: checked.length, claim_validations: claimRows?.length ?? null, findings: findings.length };
  const kinds = {};
  for (const finding of findings) kinds[finding.kind] = (kinds[finding.kind] ?? 0) + 1;
  return { days, counts, by_kind: kinds, findings, unread, warnings };
}

export function formatAudit(data) {
  const lines = data.findings.map(finding => `${finding.kind}: ${finding.text}`);
  for (const text of data.warnings) lines.push(`! ${text}`);
  const c = data.counts;
  lines.push('', `${c.findings} finding(s) across ${c.certificates} certificate(s), ${c.jwt_keys ?? 'unknown'} JWT key(s), ${c.oidc_providers ?? 'unknown'} OIDC provider(s) (${c.oidc_fetched} fetched) and ${c.claim_validations ?? 'unknown'} OIDC claim validation(s); expiring means within ${data.days} day(s).`);
  return lines.join('\n');
}
