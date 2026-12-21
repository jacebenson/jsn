// Decode a JWT on this machine, and optionally check its signature against a JWKS, an OIDC provider's keys, a
// certificate on the instance or a local PEM. The token never leaves this machine and is never echoed: output holds
// the header, the claims and the times, never the token or its signature, and parse errors do not quote it.
import { constants, createPublicKey, verify, X509Certificate } from 'node:crypto';
import fs from 'node:fs';
import { AppError, CodeAPI, errUsage } from './errors.js';

const DIGEST = { 256: 'sha256', 384: 'sha384', 512: 'sha512' };
const CURVES = { 256: 'prime256v1', 384: 'secp384r1', 512: 'secp521r1' };
const TIMES = ['iat', 'nbf', 'exp', 'auth_time'];

const part = (text, name) => {
  let value;
  try { value = JSON.parse(Buffer.from(text, 'base64url').toString('utf8')); } catch { throw errUsage(`The token's ${name} is not base64url JSON.`); }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw errUsage(`The token's ${name} is not a JSON object.`);
  return value;
};

// Split and parse; the result keeps the signing input and signature for verify, which callers must not output.
export function parseToken(text) {
  const token = String(text ?? '').trim().replace(/^Bearer\s+/i, '');
  if (!token) throw errUsage('No token was given. Pipe it in, or name a file with --file.');
  const parts = token.split('.');
  if (parts.length === 5) throw errUsage('This is an encrypted JWT (JWE); it cannot be read without the decryption key.');
  if (parts.length !== 3 || parts.some(piece => !/^[A-Za-z0-9_-]*$/.test(piece)) || !parts[0] || !parts[1]) throw errUsage('This is not a JWT: it needs three base64url parts separated by dots.');
  return { header: part(parts[0], 'header'), claims: part(parts[1], 'payload'), signingInput: `${parts[0]}.${parts[1]}`, signature: Buffer.from(parts[2], 'base64url') };
}

// Times as UTC, and whether the token is in its validity window now.
export function tokenTimes(claims, now = Date.now()) {
  const times = {};
  for (const name of TIMES) if (Number.isFinite(claims[name])) times[name] = { epoch: claims[name], utc: new Date(claims[name] * 1000).toISOString() };
  const seconds = Math.floor(now / 1000);
  const status = times.exp && claims.exp <= seconds ? 'expired' : times.nbf && claims.nbf > seconds ? 'not_yet_valid' : times.exp ? 'valid' : 'no_expiry';
  return { times, status, ...(times.exp ? { expires_in_seconds: claims.exp - seconds } : {}) };
}

export function decodeToken(text, { now = Date.now() } = {}) {
  const parsed = parseToken(text);
  return { parsed, token: { header: parsed.header, claims: parsed.claims, ...tokenTimes(parsed.claims, now), signature_bytes: parsed.signature.length } };
}

// What an alg needs from a key, or why it cannot be checked here.
function algorithm(alg) {
  const match = /^(RS|PS|ES|HS)(256|384|512)$/.exec(String(alg ?? ''));
  if (alg === 'EdDSA') return { family: 'okp' };
  if (!match) return { error: alg === 'none' ? 'The token is unsigned (alg none), so it is never accepted.' : `The algorithm ${alg ?? '(none)'} is not supported.` };
  if (match[1] === 'HS') return { error: `${alg} is signed with a shared secret, which jsn does not take, so it cannot be checked here.` };
  return { family: match[1] === 'ES' ? 'ec' : 'rsa', pss: match[1] === 'PS', digest: DIGEST[match[2]], curve: match[1] === 'ES' ? CURVES[match[2]] : undefined };
}

// Check the signature with one public KeyObject; the reason says why it did not verify.
export function verifyWith(parsed, key) {
  const spec = algorithm(parsed.header.alg);
  if (spec.error) return { verified: false, reason: spec.error };
  const type = key.asymmetricKeyType;
  if (spec.family === 'rsa' && !['rsa', 'rsa-pss'].includes(type)) return { verified: false, reason: `${parsed.header.alg} needs an RSA key; this one is ${type}.` };
  if (spec.family === 'ec' && (type !== 'ec' || key.asymmetricKeyDetails?.namedCurve !== spec.curve)) return { verified: false, reason: `${parsed.header.alg} needs an EC ${spec.curve} key; this one is ${type}${key.asymmetricKeyDetails?.namedCurve ? ` ${key.asymmetricKeyDetails.namedCurve}` : ''}.` };
  if (spec.family === 'okp' && !['ed25519', 'ed448'].includes(type)) return { verified: false, reason: `EdDSA needs an Ed25519 or Ed448 key; this one is ${type}.` };
  const options = { key, ...(spec.pss ? { padding: constants.RSA_PKCS1_PSS_PADDING, saltLength: constants.RSA_PSS_SALTLEN_DIGEST } : {}), ...(spec.family === 'ec' ? { dsaEncoding: 'ieee-p1363' } : {}) };
  let verified;
  try { verified = verify(spec.digest ?? null, Buffer.from(parsed.signingInput), options, parsed.signature); } catch { verified = false; }
  return verified ? { verified: true } : { verified: false, reason: 'The signature does not match this key.' };
}

const jwkKey = jwk => {
  if (Array.isArray(jwk.x5c) && typeof jwk.x5c[0] === 'string' && !(jwk.n || jwk.x)) return new X509Certificate(Buffer.from(jwk.x5c[0], 'base64')).publicKey;
  const { kty, n, e, crv, x, y } = jwk;
  return createPublicKey({ key: { kty, n, e, crv, x, y }, format: 'jwk' });
};

// Pick the key the token names (by kid), or try each signing key when it names none.
export function verifyWithJwks(parsed, keys) {
  const kid = parsed.header.kid;
  const signing = keys.filter(key => key.use !== 'enc');
  const candidates = kid === undefined ? signing : signing.filter(key => key.kid === kid);
  if (!candidates.length) return { verified: false, reason: kid === undefined ? 'The key set has no signing keys.' : `The key set has no key with kid ${kid}.` };
  let last = null;
  for (const jwk of candidates) {
    if (jwk.alg && parsed.header.alg && jwk.alg !== parsed.header.alg) { last = { verified: false, reason: `Key ${jwk.kid ?? '(no kid)'} is for ${jwk.alg}, and the token says ${parsed.header.alg}.` }; continue; }
    let key;
    try { key = jwkKey(jwk); } catch { last = { verified: false, reason: `Key ${jwk.kid ?? '(no kid)'} could not be read.` }; continue; }
    const result = verifyWith(parsed, key);
    if (result.verified) return { verified: true, key: { kid: jwk.kid ?? null, kty: jwk.kty ?? null } };
    last = result;
  }
  return last;
}

// A public key from a PEM certificate or public key.
export function pemKey(pem, label) {
  const text = String(pem ?? '');
  if (/PRIVATE KEY-----/.test(text)) throw errUsage(`${label} holds a private key. Give the certificate or public key; jsn does not use a private key.`);
  try { return /BEGIN CERTIFICATE/.test(text) ? new X509Certificate(text).publicKey : createPublicKey(text); }
  catch { throw errUsage(`${label} is not a PEM certificate or public key.`); }
}

// The token text from --file or standard input; the token is never taken as an argument, so it stays out of shell history.
export async function readTokenInput({ file, stdin = process.stdin }) {
  if (file !== undefined) {
    try { return fs.readFileSync(String(file), 'utf8'); } catch (error) { throw errUsage(`--file could not be read: ${error.code || error.message}.`); }
  }
  if (stdin.isTTY) throw errUsage('Pipe the token in (for example pbpaste | jsn jwt decode), or name a file with --file. jsn does not take a token as an argument, so it stays out of shell history.');
  const chunks = [];
  for await (const chunk of stdin) chunks.push(chunk);
  return Buffer.concat(chunks.map(chunk => Buffer.from(chunk))).toString('utf8');
}

// Verify against the one source named: --jwks, --oidc, --cert or --pem-file.
export async function verifyToken(app, parsed, { jwks, oidc, cert, pemFile: pem }) {
  const named = [jwks, oidc, cert, pem].filter(value => value !== undefined);
  if (named.length > 1) throw errUsage('Name one of --jwks, --oidc, --cert or --pem-file.');
  if (!named.length) return null;
  const { fetchJwks, fetchableUrl, checkDiscovery } = await import('./oidc-discovery.js');
  if (jwks !== undefined) {
    const { error } = fetchableUrl(jwks, { loopback: true });
    if (error) throw errUsage(`--jwks: ${error}`);
    const keys = await fetchJwks(jwks, { loopback: true });
    if (!keys.ok) return { source: { kind: 'jwks', url: keys.url }, verified: false, reason: `The JWKS did not answer: ${keys.error}` };
    return { source: { kind: 'jwks', url: keys.url }, ...verifyWithJwks(parsed, keys.keys) };
  }
  if (pem !== undefined) {
    let text;
    try { text = fs.readFileSync(String(pem), 'utf8'); } catch (error) { throw errUsage(`--pem-file could not be read: ${error.code || error.message}.`); }
    return { source: { kind: 'pem', file: String(pem) }, ...verifyWith(parsed, pemKey(text, '--pem-file')) };
  }
  app.requireInstance();
  if (cert !== undefined) {
    const { findCertificate } = await import('./certificates.js');
    const row = await findCertificate(app.sdk, cert, 'sys_id,name,type,pem_certificate');
    const source = { kind: 'certificate', sys_id: String(row.sys_id), name: String(row.name ?? '') };
    if (!String(row.pem_certificate ?? '').trim()) throw new AppError(CodeAPI, `The certificate ${source.name} has no PEM to check against.`, 'A keystore keeps its certificates in an attachment; name a PEM certificate instead.');
    return { source, ...verifyWith(parsed, pemKey(row.pem_certificate, `The certificate ${source.name}`)) };
  }
  const { findOidcProvider, providerView } = await import('./oidc.js');
  const provider = providerView(await findOidcProvider(app.sdk, oidc));
  const check = await checkDiscovery(provider.metadata_url, { issuer: provider.issuer });
  const source = { kind: 'oidc', sys_id: provider.sys_id, name: provider.name, metadata_url: provider.metadata_url, jwks_url: check.jwks?.url ?? null };
  if (!check.jwks?.ok) return { source, verified: false, reason: `The provider's keys could not be fetched: ${check.metadata.ok ? check.jwks?.error ?? 'no jwks_uri' : check.metadata.error}` };
  // The instance checks the token against the provider's Issuer URI when it is set, else the discovery issuer.
  const issuer = provider.issuer || check.metadata.issuer;
  return { source, ...verifyWithJwks(parsed, check.jwks.raw), issuer: { expected: issuer, token: parsed.claims.iss ?? null, matches: Boolean(issuer) && parsed.claims.iss === issuer } };
}

export function formatDecoded(data) {
  const t = data.token, lines = ['Header', ...Object.entries(t.header).map(([k, v]) => `  ${k}: ${JSON.stringify(v)}`), 'Claims'];
  for (const [k, v] of Object.entries(t.claims)) lines.push(`  ${k}: ${JSON.stringify(v)}${t.times[k] ? ` (${t.times[k].utc})` : ''}`);
  const status = { expired: 'expired', not_yet_valid: 'not valid yet', valid: `valid, expires in ${t.expires_in_seconds}s`, no_expiry: 'no expiry (exp) claim' }[t.status];
  lines.push('', `Status: ${status}${t.status === 'expired' ? ` ${-t.expires_in_seconds}s ago` : ''}`);
  const v = data.verification;
  if (v) {
    const from = v.source.kind === 'jwks' ? `the JWKS at ${v.source.url}` : v.source.kind === 'pem' ? v.source.file : `${v.source.kind === 'oidc' ? 'OIDC provider' : 'certificate'} ${v.source.name}`;
    lines.push(`Signature: ${v.verified ? `verified with ${from}${v.key?.kid ? ` (kid ${v.key.kid})` : ''}` : `not verified with ${from}. ${v.reason}`}`);
    if (v.issuer) lines.push(`Issuer: ${v.issuer.matches ? 'matches the provider' : `the token says ${v.issuer.token ?? '(none)'}, the provider ${v.issuer.expected ?? '(none)'}`}`);
  } else lines.push('Signature: not checked (name --jwks, --oidc, --cert or --pem-file to check it)');
  return lines.join('\n');
}
