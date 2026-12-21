// X.509 certificates and keystores (sys_certificate), read-only: subject, issuer, expiry and days left, and where each is
// used. Uses are the reference fields that point at a certificate: JWT signing keys, JWT verifier maps, SAML assertion
// keystores, protocol profiles (mutual TLS, and the HTTP connections, REST messages and methods, SOAP messages and
// functions, and OAuth registries that use one), email accounts, SOAP functions, WS-Security profiles, Azure service
// principals and push applications. A use table that cannot be read
// is unknown, never unused. Days left are counted from this machine's clock against the raw UTC expiry; the stored
// expires_in_days is set by a scheduled job and goes stale, so it is not used. Key store passwords are never read.
import { X509Certificate } from 'node:crypto';
import { AppError, CodeAmbiguous, CodeAPI, errNotFoundHint, errUsage, errUsageHint } from './errors.js';
import { assertSafeExactMatch } from './helpers.js';
import { isSysId } from './resolve-record.js';

export const CERT_TABLE = 'sys_certificate';
const CHILDREN = 200;
const DAY = 86400000;
const raw = value => String(value && typeof value === 'object' ? value.value ?? '' : value ?? '');
const isOn = value => ['true', '1'].includes(raw(value));
const CERT_FIELDS = 'sys_id,name,type,format,active,subject,issuer,valid_from,expires,serial_number,short_description,sys_class_name,sys_scope,expiration_notification,warn_in_days_to_expire';
// Each reference field that holds a certificate, with the field that names the referring row.
export const CERT_USES = [
  { kind: 'jwt_key', label: 'JWT signing key', table: 'jwt_keystore_aliases', fields: ['signing_keystore'], name: 'name', active: 'active' },
  { kind: 'jwt_verifier', label: 'JWT verifier map', table: 'jwt_verifier_map', fields: ['sys_certificate'], name: 'name' },
  { kind: 'saml_keystore', label: 'SAML assertion keystore', table: 'saml2_assertion_keystore', fields: ['signing_keystore'], name: 'name' },
  { kind: 'protocol_profile', label: 'Protocol profile (mutual TLS)', table: 'sys_protocol_profile', fields: ['keystore'], name: 'protocol' },
  { kind: 'email_account', label: 'Email account', table: 'sys_email_account', fields: ['keystore'], name: 'name', active: 'active' },
  { kind: 'soap_function', label: 'SOAP message function', table: 'sys_soap_message_function', fields: ['key_store', 'certificate'], name: 'function_name' },
  { kind: 'ws_security', label: 'WS-Security X.509 profile', table: 'ws_security_x509_profile_outbound', fields: ['key_store', 'certificate'], name: 'name' },
  { kind: 'ws_security', label: 'WS-Security profile', table: 'sys_wss_profile', fields: ['x509_certificate'], name: 'name' },
  { kind: 'azure_principal', label: 'Azure service principal', table: 'azure_service_principal', fields: ['certificate'], name: 'name' },
  { kind: 'push_application', label: 'Push application', table: 'sys_push_application', fields: ['certificate_id', 'sandbox_certificate_id'], name: 'name', active: 'active' },
];
// What uses a protocol profile, so a mutual TLS certificate names the connections behind it.
const PROFILE_USES = [
  { kind: 'connection', label: 'HTTP connection', table: 'http_connection', field: 'protocol_profile', name: 'name', active: 'active' },
  { kind: 'rest_message', label: 'REST message', table: 'sys_rest_message', field: 'protocol_name', name: 'name' },
  { kind: 'rest_method', label: 'REST method', table: 'sys_rest_message_fn', field: 'protocol_name', name: 'name' },
  { kind: 'soap_message', label: 'SOAP message', table: 'sys_soap_message', field: 'protocol_profile', name: 'name' },
  { kind: 'soap_function', label: 'SOAP message function', table: 'sys_soap_message_function', field: 'protocol_profile', name: 'function_name' },
  { kind: 'oauth_registry', label: 'OAuth application registry', table: 'oauth_entity', field: 'protocol_name', name: 'name', active: 'active' },
];

export function bounds(limit, offset) {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200) throw errUsage('--limit must be an integer from 1 to 200.');
  if (!Number.isSafeInteger(offset) || offset < 0) throw errUsage('--offset must be a nonnegative integer.');
}

export async function read(sdk, table, query, fields, limit, offset = 0) {
  const params = new URLSearchParams({ sysparm_query: query, sysparm_fields: fields, sysparm_limit: String(limit), sysparm_offset: String(offset), sysparm_display_value: 'false', sysparm_exclude_reference_link: 'true' });
  const rows = await sdk.listStrict(table, params);
  if (rows.some(row => !row || typeof row !== 'object' || Array.isArray(row))) throw new AppError(CodeAPI, `${table} returned malformed rows.`);
  return rows;
}
// A side table that is denied or missing is unreadable (null), which callers report as unknown.
export async function readOptional(sdk, ...args) {
  try { return await read(sdk, ...args); }
  catch (error) { if ([400, 403, 404].includes(error?.status)) return null; throw error; }
}
export async function readMain(sdk, table, ...args) {
  try { return await read(sdk, table, ...args); }
  catch (error) {
    if (![400, 403, 404].includes(error?.status)) throw error;
    throw new AppError(CodeAPI, `${table} could not be read (HTTP ${error.status}).`, 'Reading it takes admin, or a role such as oauth_admin or security_admin for the OAuth tables.', error.status, error);
  }
}
// Rows whose `field` is one of `ids`; a row naming another value is an error, and a cut read says so.
export async function children(sdk, table, field, ids, fields, warnings, { optional = false } = {}) {
  if (!ids.length) return [];
  const rows = await (optional ? readOptional : read)(sdk, table, `${field}IN${ids.join(',')}`, [...new Set(['sys_id', field, ...fields.split(',')])].join(','), CHILDREN + 1);
  if (rows === null) return null;
  if (rows.some(row => !ids.includes(raw(row[field])))) throw new AppError(CodeAPI, `${table} returned a row outside the ${field} values asked for.`);
  if (rows.length > CHILDREN) warnings.push(`Only the first ${CHILDREN} ${table} rows were read.`);
  return rows.slice(0, CHILDREN);
}
export const page = (rows, limit, offset) => ({ rows: rows.slice(0, limit), pagination: { limit, offset, has_more: rows.length > limit, next_offset: rows.length > limit ? offset + limit : null } });

// Whole days from now to a raw UTC date-time (toward zero), and whether it has passed; nulls when there is none.
export function expiry(expires, now = Date.now()) {
  const text = raw(expires);
  if (!/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(text)) return { days_left: null, expired: null };
  const ms = Date.parse(`${text.replace(' ', 'T')}Z`) - now;
  return { days_left: Math.trunc(ms / DAY) || 0, expired: ms < 0 };
}

export const certView = (row, now) => {
  const { days_left, expired } = expiry(row.expires, now);
  return { sys_id: raw(row.sys_id), name: raw(row.name), type: raw(row.type), format: raw(row.format), active: isOn(row.active), subject: raw(row.subject), issuer: raw(row.issuer),
    valid_from: raw(row.valid_from), expires: raw(row.expires), days_left, expired, class: raw(row.sys_class_name), scope: raw(row.sys_scope) };
};

// Every use of the certificates named, keyed by certificate sys_id. A use table that cannot be read is listed in unknown.
export async function certificateUses(sdk, ids, warnings) {
  const uses = new Map(ids.map(id => [id, []])), unknown = [];
  if (!ids.length) return { uses, unknown };
  const profiles = new Map();
  for (const source of CERT_USES) {
    for (const field of source.fields) {
      const rows = await children(sdk, source.table, field, ids, [source.name, source.active].filter(Boolean).join(','), warnings, { optional: true });
      if (rows === null) { unknown.push(`${source.table}.${field}`); continue; }
      for (const row of rows) {
        const use = { kind: source.kind, label: source.label, table: source.table, field, sys_id: raw(row.sys_id), name: raw(row[source.name]) || raw(row.sys_id), ...(source.active ? { active: isOn(row[source.active]) } : {}) };
        uses.get(raw(row[field])).push(use);
        if (source.kind === 'protocol_profile') profiles.set(use.sys_id, raw(row[field]));
      }
    }
  }
  const profileIds = [...profiles.keys()];
  for (const source of PROFILE_USES) {
    const rows = await children(sdk, source.table, source.field, profileIds, [source.name, source.active].filter(Boolean).join(','), warnings, { optional: true });
    if (rows === null) { unknown.push(`${source.table}.${source.field}`); continue; }
    for (const row of rows) uses.get(profiles.get(raw(row[source.field]))).push({ kind: source.kind, label: source.label, table: source.table, field: source.field, sys_id: raw(row.sys_id),
      name: raw(row[source.name]) || raw(row.sys_id), via_protocol_profile: raw(row[source.field]), ...(source.active ? { active: isOn(row[source.active]) } : {}) });
  }
  if (unknown.length) warnings.push(`Uses could not be read from ${unknown.join(', ')}, so a certificate with no uses listed may still be used there.`);
  return { uses, unknown };
}

export async function listCertificates(sdk, { type, active, limit = 50, offset = 0, now = Date.now() } = {}) {
  bounds(limit, offset);
  const filters = [];
  if (type !== undefined) {
    const value = String(type).trim();
    if (!/^[a-z0-9_]+$/.test(value)) throw errUsage('--type takes a type value such as trust_store, key_store, pkcs12_key_store or private_key.');
    filters.push(`type=${value}`);
  }
  if (active !== undefined) filters.push(`active=${active ? 'true' : 'false'}`);
  const { rows, pagination } = page(await readMain(sdk, CERT_TABLE, [...filters, 'ORDERBYexpires', 'ORDERBYsys_id'].join('^'), CERT_FIELDS, limit + 1, offset), limit, offset);
  const warnings = [];
  const certificates = rows.map(row => certView(row, now));
  const { uses, unknown } = await certificateUses(sdk, certificates.map(cert => cert.sys_id), warnings);
  for (const cert of certificates) cert.uses = uses.get(cert.sys_id);
  const counts = { certificates: certificates.length, expired: certificates.filter(cert => cert.expired).length, expiring_30_days: certificates.filter(cert => cert.expired === false && cert.days_left <= 30).length,
    used: certificates.filter(cert => cert.uses.length).length, expired_in_use: certificates.filter(cert => cert.expired && cert.uses.length).length };
  return { counts, certificates, uses_unknown: unknown, warnings, pagination };
}

export const left = cert => cert.days_left === null ? 'no expiry' : cert.expired ? (cert.days_left ? `expired ${-cert.days_left} day(s) ago` : 'expired today') : `${cert.days_left} day(s) left`;
const useText = use => `${use.label}: ${use.name}${use.via_protocol_profile ? ` (through protocol profile ${use.via_protocol_profile})` : ''}${use.active === false ? ', inactive' : ''}`;

export function formatCertificates(data) {
  const lines = [];
  for (const cert of data.certificates) {
    lines.push(`${cert.name} [${cert.sys_id}]: ${cert.type || 'no type'}${cert.format ? `, ${cert.format}` : ''}${cert.active ? '' : ', inactive'}; expires ${cert.expires || '-'} UTC, ${left(cert)}`);
    if (cert.subject) lines.push(`  Subject ${cert.subject}`);
    if (cert.issuer && cert.issuer !== cert.subject) lines.push(`  Issuer ${cert.issuer}`);
    for (const use of cert.uses) lines.push(`  Used by ${useText(use)}`);
  }
  for (const text of data.warnings) lines.push(`! ${text}`);
  const c = data.counts;
  lines.push('', `${c.certificates} certificate(s): ${c.expired} expired, ${c.expiring_30_days} expiring within 30 days, ${c.used} in use, ${c.expired_in_use} expired and in use${data.pagination.has_more ? `; more from --offset ${data.pagination.next_offset}` : ''}.`);
  return lines.join('\n');
}

export async function findCertificate(sdk, identifier, fields = CERT_FIELDS) {
  const value = String(identifier ?? '').trim();
  if (!value) throw errUsage('Name a certificate by sys_id or name. jsn certs list shows them.');
  try { assertSafeExactMatch(value); }
  catch (error) { throw errUsageHint(error.message, 'Name the certificate by its sys_id instead.'); }
  const rows = await readMain(sdk, CERT_TABLE, `${isSysId(value) ? 'sys_id' : 'name'}=${value}`, fields, 21);
  if (rows.length > 1) throw new AppError(CodeAmbiguous, `${rows.length > 20 ? 'More than 20' : rows.length} certificates are named "${value}". Name one by sys_id.`, rows.slice(0, 20).map(row => `${raw(row.sys_id)}  ${raw(row.name)} (expires ${raw(row.expires)} UTC)`).join('\n'));
  if (!rows.length) throw errNotFoundHint('Certificate', value, 'jsn certs list shows them.');
  if (isSysId(value) && raw(rows[0].sys_id) !== value) throw new AppError(CodeAPI, `${CERT_TABLE} returned ${raw(rows[0].sys_id)} for ${value}.`);
  return rows[0];
}

// What the stored PEM says, parsed here; null when there is none (a keystore keeps its content in an attachment).
export function parsePem(pem) {
  const text = raw(pem).trim();
  if (!text) return null;
  try {
    const cert = new X509Certificate(text);
    const key = cert.publicKey;
    const details = key.asymmetricKeyDetails ?? {};
    return { subject: cert.subject.replaceAll('\n', ', '), issuer: cert.issuer.replaceAll('\n', ', '), serial_number: cert.serialNumber, valid_from: new Date(cert.validFrom).toISOString(), valid_to: new Date(cert.validTo).toISOString(),
      sha1_thumbprint: cert.fingerprint.replaceAll(':', ''), sha256_thumbprint: cert.fingerprint256.replaceAll(':', ''), x5t: Buffer.from(cert.fingerprint.replaceAll(':', ''), 'hex').toString('base64url'),
      key_type: key.asymmetricKeyType, ...(details.modulusLength ? { key_bits: details.modulusLength } : {}), ...(details.namedCurve ? { curve: details.namedCurve } : {}), ca: cert.ca, self_signed: cert.subject === cert.issuer };
  } catch (error) {
    return { error: `The stored PEM could not be parsed: ${error.message}` };
  }
}

export async function showCertificate(sdk, identifier, { now = Date.now() } = {}) {
  const row = await findCertificate(sdk, identifier, `${CERT_FIELDS},pem_certificate,notify_on_expiration,notify_groups`);
  const warnings = [];
  const certificate = { ...certView(row, now), serial_number: raw(row.serial_number), short_description: raw(row.short_description), expiration_notification: isOn(row.expiration_notification),
    warn_in_days_to_expire: /^\d+$/.test(raw(row.warn_in_days_to_expire)) ? Number(raw(row.warn_in_days_to_expire)) : null, notify_users: raw(row.notify_on_expiration).split(',').filter(Boolean).length, notify_groups: raw(row.notify_groups).split(',').filter(Boolean).length };
  const pem = parsePem(row.pem_certificate);
  if (pem?.error) warnings.push(pem.error);
  else if (pem && certificate.expires && Date.parse(`${certificate.expires.replace(' ', 'T')}Z`) !== Date.parse(pem.valid_to)) warnings.push(`The stored expiry (${certificate.expires} UTC) differs from the PEM's (${pem.valid_to}).`);
  if (!pem && /key_store|private_key/.test(certificate.type)) warnings.push('A keystore keeps its certificates in an attachment, so only the stored fields are shown.');
  const { uses, unknown } = await certificateUses(sdk, [certificate.sys_id], warnings);
  certificate.uses = uses.get(certificate.sys_id);
  if (certificate.expired && certificate.uses.length) warnings.unshift(`This certificate ${left(certificate)} and is still used by ${certificate.uses.length} record(s).`);
  if (certificate.expired === false && certificate.days_left <= 30) warnings.unshift(`This certificate expires in ${certificate.days_left} day(s).`);
  if (!certificate.active && certificate.uses.length) warnings.push('This certificate is inactive and still referenced.');
  return { certificate, pem, uses_unknown: unknown, warnings };
}

export function formatCertificate(data) {
  const c = data.certificate, p = data.pem;
  const lines = [`${c.name} [${c.sys_id}]`, `  ${c.type || 'no type'}${c.format ? `, ${c.format}` : ''}${c.active ? '' : ', inactive'}; class ${c.class}`, `  Valid ${c.valid_from || '-'} to ${c.expires || '-'} UTC (${left(c)})`];
  if (c.subject) lines.push(`  Subject ${c.subject}`);
  if (c.issuer) lines.push(`  Issuer ${c.issuer}`);
  if (c.serial_number) lines.push(`  Serial ${c.serial_number}`);
  lines.push(`  Expiry notice ${c.expiration_notification ? `on, ${c.warn_in_days_to_expire ?? '?'} day(s) ahead to ${c.notify_users} user(s) and ${c.notify_groups} group(s)` : 'off'}`);
  if (p && !p.error) lines.push(`  PEM: ${p.key_type}${p.key_bits ? ` ${p.key_bits} bit` : ''}${p.curve ? ` ${p.curve}` : ''}${p.self_signed ? ', self-signed' : ''}${p.ca ? ', CA' : ''}`, `  SHA-1 ${p.sha1_thumbprint} (x5t ${p.x5t})`, `  SHA-256 ${p.sha256_thumbprint}`);
  lines.push(...data.warnings.map(text => `! ${text}`), '', `Used by (${c.uses.length})`);
  for (const use of c.uses) lines.push(`  ${useText(use)} [${use.table} ${use.sys_id}]`);
  return lines.join('\n');
}
