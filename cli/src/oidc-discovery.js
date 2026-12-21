// Fetch an OIDC provider's public discovery document and JWKS, as the instance would, and say whether they answer,
// whether the issuer matches, and which signing algorithms and keys are offered. Only the public URLs a provider
// configuration names are fetched, with no credentials, cookies or instance headers; a URL still holding a template
// placeholder is not fetched. HTTPS only, except a loopback host.
import { X509Certificate } from 'node:crypto';
import { errUsage } from './errors.js';
import { isTemplateUrl } from './oidc.js';

const TIMEOUT = 10000;
const MAX_BYTES = 1024 * 1024;
const MAX_REDIRECTS = 3;
const WELL_KNOWN = '/.well-known/openid-configuration';
const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]']);

// A URL that may be fetched, or the reason it may not. A loopback host is allowed only for a URL the user typed
// (--url, --jwks), never one read from an instance record.
export function fetchableUrl(text, { loopback = false } = {}) {
  const value = String(text ?? '').trim();
  if (!value) return { error: 'No URL is set.' };
  if (isTemplateUrl(value)) return { error: 'The URL still holds a template placeholder such as {tenant}.' };
  let url;
  try { url = new URL(value); } catch { return { error: 'The URL is not valid.' }; }
  if (url.username || url.password) return { error: 'The URL carries credentials, so it is not fetched.' };
  const local = LOOPBACK.has(url.hostname);
  if (local && !loopback) return { error: 'The URL points at this machine, which is fetched only for a URL given on the command line.' };
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && local)) return { error: 'Only https URLs are fetched.' };
  return { url: url.href };
}

// GET a public JSON document: no credentials, bounded in time and size, and each redirect checked as the first URL
// was, so a redirect cannot leave https. Never throws for a network or HTTP failure.
export async function fetchPublicJson(text, { loopback = false } = {}) {
  let { url, error } = fetchableUrl(text, { loopback });
  if (error) return { url: String(text ?? ''), fetched: false, ok: false, status: null, error };
  try {
    let response;
    for (let hops = 0; ; hops++) {
      response = await fetch(url, { method: 'GET', headers: { accept: 'application/json' }, credentials: 'omit', redirect: 'manual', signal: AbortSignal.timeout(TIMEOUT) });
      if (response.status < 300 || response.status > 399 || !response.headers.get('location')) break;
      if (hops === MAX_REDIRECTS) return { url, fetched: true, ok: false, status: response.status, error: `More than ${MAX_REDIRECTS} redirects.` };
      const next = fetchableUrl(new URL(response.headers.get('location'), url).href, { loopback });
      if (next.error) return { url, fetched: true, ok: false, status: response.status, error: `It redirects to a URL that is not fetched: ${next.error}` };
      url = next.url;
    }
    const body = await response.text();
    if (!response.ok) return { url, fetched: true, ok: false, status: response.status, error: `HTTP ${response.status}` };
    if (body.length > MAX_BYTES) return { url, fetched: true, ok: false, status: response.status, error: 'The response is larger than 1 MB.' };
    let json;
    try { json = JSON.parse(body); } catch { return { url, fetched: true, ok: false, status: response.status, error: 'The response is not JSON.' }; }
    if (!json || typeof json !== 'object' || Array.isArray(json)) return { url, fetched: true, ok: false, status: response.status, error: 'The response is not a JSON object.' };
    return { url, fetched: true, ok: true, status: response.status, json };
  } catch (cause) {
    return { url, fetched: true, ok: false, status: null, error: cause?.name === 'TimeoutError' ? `No answer within ${TIMEOUT / 1000} seconds.` : `The request failed: ${cause?.cause?.code || cause?.message || 'network error'}.` };
  }
}

// The issuer a discovery URL promises: OIDC Discovery puts the metadata at the issuer plus /.well-known/openid-configuration.
export const issuerOf = url => String(url ?? '').endsWith(WELL_KNOWN) ? String(url).slice(0, -WELL_KNOWN.length) : null;

export function keyView(key) {
  const view = { kid: key.kid ?? null, kty: key.kty ?? null, alg: key.alg ?? null, use: key.use ?? null, ...(key.crv ? { crv: key.crv } : {}) };
  if (Array.isArray(key.x5c) && typeof key.x5c[0] === 'string') {
    try {
      const cert = new X509Certificate(Buffer.from(key.x5c[0], 'base64'));
      Object.assign(view, { certificate_subject: cert.subject.replaceAll('\n', ', '), certificate_expires: new Date(cert.validTo).toISOString() });
    } catch { view.certificate_error = 'Its x5c certificate could not be parsed.'; }
  }
  return view;
}

// Fetch a JWKS and keep the keys that are objects.
export async function fetchJwks(url, options) {
  const result = await fetchPublicJson(url, options);
  if (!result.ok) return { ...result, keys: [] };
  if (!Array.isArray(result.json.keys)) return { url: result.url, fetched: true, ok: false, status: result.status, error: 'The JWKS has no keys array.', keys: [] };
  return { url: result.url, fetched: true, ok: true, status: result.status, jwks: result.json, keys: result.json.keys.filter(key => key && typeof key === 'object' && !Array.isArray(key)) };
}

// Check a discovery URL against the issuer expected for it (the provider's Issuer URI, or else the URL's own issuer).
export async function checkDiscovery(metadataUrl, { issuer, loopback = false } = {}) {
  const findings = [];
  const fetched = await fetchPublicJson(metadataUrl, { loopback });
  const expected = issuer || issuerOf(fetched.url || metadataUrl);
  const metadata = { url: fetched.url, fetched: fetched.fetched, ok: fetched.ok, status: fetched.status, ...(fetched.error ? { error: fetched.error } : {}), expected_issuer: expected || null };
  let jwks = null;
  if (!fetched.ok) findings.push(`The metadata URL did not answer with a discovery document: ${fetched.error}`);
  else {
    const doc = fetched.json, text = value => typeof value === 'string' ? value : null;
    Object.assign(metadata, { issuer: text(doc.issuer), jwks_uri: text(doc.jwks_uri), signing_algorithms: Array.isArray(doc.id_token_signing_alg_values_supported) ? doc.id_token_signing_alg_values_supported.filter(alg => typeof alg === 'string') : null,
      issuer_matches: expected && text(doc.issuer) ? text(doc.issuer) === expected : null });
    if (!metadata.issuer) findings.push('The discovery document has no issuer.');
    else if (metadata.issuer_matches === false) findings.push(`The discovery document's issuer ${metadata.issuer} is not the expected ${expected}${issuer ? ' (the provider\'s Issuer URI)' : ''}.`);
    if (!metadata.signing_algorithms) findings.push('The discovery document lists no ID token signing algorithms.');
    else if (metadata.signing_algorithms.includes('none')) findings.push('The provider offers unsigned ID tokens (alg none).');
    if (!metadata.jwks_uri) findings.push('The discovery document has no jwks_uri.');
    else {
      const keys = await fetchJwks(metadata.jwks_uri, { loopback });
      jwks = { url: keys.url, ok: keys.ok, status: keys.status, ...(keys.error ? { error: keys.error } : {}), keys: keys.keys.map(keyView) };
      // The raw keys, for a signature check; not output.
      Object.defineProperty(jwks, 'raw', { value: keys.keys, enumerable: false });
      if (!keys.ok) findings.push(`The JWKS URL did not answer with a key set: ${keys.error}`);
      else {
        const signing = jwks.keys.filter(key => key.use !== 'enc');
        if (!signing.length) findings.push('The JWKS offers no signing keys.');
        if (signing.length > 1 && signing.some(key => !key.kid)) findings.push('The JWKS offers more than one signing key and some have no kid, so a token cannot name its key.');
        for (const key of jwks.keys) if (key.certificate_expires && Date.parse(key.certificate_expires) < Date.now()) findings.push(`Key ${key.kid ?? '(no kid)'} carries a certificate that expired ${key.certificate_expires}.`);
      }
    }
  }
  return { ok: !findings.length, metadata, jwks, findings };
}

export async function checkOidc(sdk, { provider, url }) {
  if ((provider === undefined) === (url === undefined)) throw errUsage('Name an OIDC provider, or give --url, not both.');
  if (url !== undefined) {
    const { error } = fetchableUrl(url, { loopback: true });
    if (error) throw errUsage(`--url: ${error}`);
    return { provider: null, ...(await checkDiscovery(url, { loopback: true })) };
  }
  const { findOidcProvider, providerView } = await import('./oidc.js');
  const view = providerView(await findOidcProvider(sdk, provider));
  return { provider: { sys_id: view.sys_id, name: view.name, active: view.active, metadata_url: view.metadata_url, issuer: view.issuer }, ...(await checkDiscovery(view.metadata_url, { issuer: view.issuer })) };
}

export function formatCheck(data) {
  const m = data.metadata, lines = [];
  if (data.provider) lines.push(`${data.provider.name} [${data.provider.sys_id}]${data.provider.active ? '' : ' (inactive)'}`);
  lines.push(`Metadata ${m.url}: ${m.ok ? `answered (HTTP ${m.status})` : m.error}`);
  if (m.ok) {
    lines.push(`  Issuer ${m.issuer ?? '(none)'}${m.issuer_matches === true ? ', as expected' : m.issuer_matches === false ? `, expected ${m.expected_issuer}` : ''}`);
    lines.push(`  ID token signing algorithms: ${m.signing_algorithms?.join(', ') || 'none listed'}`);
  }
  if (data.jwks) {
    lines.push(`JWKS ${data.jwks.url}: ${data.jwks.ok ? `answered (HTTP ${data.jwks.status}), ${data.jwks.keys.length} key(s)` : data.jwks.error}`);
    for (const k of data.jwks.keys) lines.push(`  kid ${k.kid ?? '(none)'}: ${k.kty ?? '?'}${k.crv ? ` ${k.crv}` : ''}${k.alg ? `, ${k.alg}` : ''}${k.use ? `, use ${k.use}` : ''}${k.certificate_expires ? `, certificate expires ${k.certificate_expires}` : ''}`);
  }
  lines.push('', data.ok ? 'The provider answered and its issuer matches.' : 'Findings:', ...data.findings.map(text => `  ${text}`));
  return lines.join('\n');
}
