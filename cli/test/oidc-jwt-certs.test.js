import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createYamlWorkflowMock, failure, json } from './helpers/yaml-workflow-mock.js';
import { selfSignedCertificate } from './support/x509-fixture.js';
import { rankedDiscoveries } from '../src/commands/find.js';
import { buildCLI } from '../src/cli.js';

const id = n => n.toString(16).padStart(32, '0');
const DAY = 86400000;
// A raw UTC date-time n days from now, whole seconds, as the Table API returns it.
const at = days => new Date(Math.floor((Date.now() + days * DAY) / 1000) * 1000);
const stamp = date => date.toISOString().replace('T', ' ').slice(0, 19);
const [SOON, OLD, SPARE] = [1, 2, 3].map(n => id(100 + n));
// One instant for both, so the stored expiry and the PEM's agree to the second.
const SOON_AT = at(10);
const soon = selfSignedCertificate({ cn: 'idp signing', to: SOON_AT });
const cert = (sys_id, name, days, extra) => ({ sys_id, name, type: 'trust_store', format: 'pem', active: 'true', subject: `CN=${name}`, issuer: `CN=${name}`, valid_from: stamp(at(-30)), expires: stamp(days instanceof Date ? days : at(days)), sys_class_name: 'sys_certificate', sys_scope: 'global', ...extra });
const CERTS = [cert(SOON, 'idp signing', SOON_AT, { pem_certificate: soon.pem, expiration_notification: 'true', warn_in_days_to_expire: '20', notify_on_expiration: id(7) }),
  cert(OLD, 'old mtls', -5, { type: 'key_store', format: '' }), cert(SPARE, 'spare', 400)];
const [OKTA, TEMPLATE, ENTITY, BOX, ORPHAN] = [10, 11, 12, 20, 21].map(id);
const [BOXKEY, TRUSTKEY, BAREKEY, HMACKEY] = [30, 31, 32, 33].map(id);

async function instance(t, { deny = {}, route } = {}) {
  return createYamlWorkflowMock(t, {
    tables: {
      sys_certificate: CERTS,
      jwt_keystore_aliases: [
        { sys_id: BOXKEY, name: 'Box key', active: 'true', key_source: 'sys_certificate', signing_algorithm: 'rsa_256', signing_keystore: SOON, kid: 'k1', x5t_header: 'true', expiry: '', sys_scope: 'global', signing_key_password: 'KEY-SECRET' },
        { sys_id: TRUSTKEY, name: 'Trust key', active: 'true', key_source: 'sys_certificate', signing_algorithm: 'es_256', signing_keystore: SPARE, kid: '', x5t_header: 'false', sys_scope: 'global' },
        { sys_id: BAREKEY, name: 'Bare key', active: 'false', key_source: 'sys_certificate', signing_algorithm: 'rsa_256', signing_keystore: '', sys_scope: 'global' },
        { sys_id: HMACKEY, name: 'Shared key', active: 'true', key_source: 'sys_certificate', signing_algorithm: 'hmac_256', signing_keystore: '', sys_scope: 'global' },
      ],
      sys_protocol_profile: [{ sys_id: id(40), protocol: 'https-mtls', keystore: OLD }],
      http_connection: [{ sys_id: id(41), name: 'Bank API', protocol_profile: id(40), active: 'true' }, { sys_id: id(42), name: 'Plain', protocol_profile: '', active: 'true' }],
      sys_rest_message_fn: [{ sys_id: id(43), name: 'post payment', protocol_name: id(40) }],
      sys_push_application: [{ sys_id: id(44), name: 'Mobile push', sandbox_certificate_id: SPARE, certificate_id: '', active: 'true' }],
      oidc_provider_configuration: [
        { sys_id: OKTA, name: 'Okta', active: 'true', oidc_url: 'https://idp.example/.well-known/openid-configuration', issuer_uri: 'https://idp.example', user_claim: 'email', user_field: 'email', oidc_config_cache_life_span: '24', enable_jti_verification: 'true', jti_claim: '', restrict_to_sso: 'false', sys_scope: 'global' },
        { sys_id: TEMPLATE, name: 'Template', active: 'false', oidc_url: 'https://login.example/{tenant}/.well-known/openid-configuration', issuer_uri: '', user_claim: '', user_field: 'email', oidc_config_cache_life_span: '120', enable_jti_verification: 'false', jti_claim: '', restrict_to_sso: 'false', sys_scope: 'global' },
      ],
      oauth_oidc_entity: [{ sys_id: ENTITY, name: 'Okta registry', client_id: 'client-1', client_secret: 'CLIENT-SECRET', active: 'true', type: 'External OIDC Provider', clock_skew: '300', oidc_provider_configuration: OKTA, automatically_import_users: 'true', provision_source: 'id_token' }],
      oidc_token_verification: [{ sys_id: id(13), name: 'Okta tokens', oauth_oidc_entity: ENTITY }],
      oauth_protected_resource_idp_mapping: [{ sys_id: id(14), oidc_provider: OKTA, protected_resource: id(15), active: 'true', accepted_audiences: 'api://mcp' }],
      jwt_claim_validation: [
        { sys_id: id(50), name: 'aud', claim_value: 'client-1', claim_value_type: 'string', is_standard_claim: 'true', oidc_provider: OKTA, jwt_provider: '' },
        { sys_id: id(51), name: 'tid', claim_value: '', claim_value_type: 'string', is_standard_claim: 'false', oidc_provider: OKTA, jwt_provider: '' },
        { sys_id: id(52), name: 'iss', claim_value: 'svc', claim_value_type: 'string', is_standard_claim: 'true', oidc_provider: '', jwt_provider: BOX },
        { sys_id: id(53), name: 'sub', claim_value: '', claim_value_type: 'string', is_standard_claim: 'true', oidc_provider: '', jwt_provider: BOX },
      ],
      jwt_provider: [{ sys_id: BOX, name: 'Box', expiry_interval: '300', jwt_keystore_alias: BOXKEY, jwt_api_script: '', sys_scope: 'global' },
        { sys_id: ORPHAN, name: 'Orphan', expiry_interval: '60', jwt_keystore_alias: id(39), jwt_api_script: '', sys_scope: 'global' }],
      oauth_entity: [{ sys_id: id(60), name: 'Box registry', type: 'oauth_provider', active: 'true', jwt_provider: BOX }],
      oauth_entity_profile: [{ sys_id: id(61), name: 'Box profile', oauth_entity: id(60), grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', jwt_provider: BOX }],
    },
    route(req) {
      if (route) { const spec = route(req); if (spec) return spec; }
      const table = /^\/api\/now\/table\/([a-z_0-9]+)$/.exec(req.pathname)?.[1];
      if (deny[table]) return failure(deny[table]);
      return undefined;
    },
  });
}
const reads = mock => mock.requests.filter(req => /\/api\/now\/table\/(sys_certificate|jwt_|oidc_|oauth_)/.test(req.pathname));

test('certs list and show give expiry, days left and every use, through protocol profiles to connections, and never call an unreadable use table unused', async t => {
  const mock = await instance(t, { deny: { saml2_assertion_keystore: 403 } });
  const run = await mock.run(['certs', 'list']);
  assert.equal(run.exit, 0, run.stdout + run.stderr);
  const by = Object.fromEntries(run.data.certificates.map(c => [c.name, c]));
  assert.deepEqual([by['idp signing'].days_left, by['idp signing'].expired, by['old mtls'].days_left, by['old mtls'].expired], [9, false, -5, true]);
  assert.deepEqual(by['idp signing'].uses.map(use => [use.kind, use.name]), [['jwt_key', 'Box key']]);
  // A mutual TLS certificate names the protocol profile and the connection on it; joins are on raw sys_ids.
  assert.deepEqual(by['old mtls'].uses.map(use => [use.kind, use.name, use.via_protocol_profile]), [['protocol_profile', 'https-mtls', undefined], ['connection', 'Bank API', id(40)], ['rest_method', 'post payment', id(40)]]);
  assert.deepEqual(by.spare.uses.map(use => [use.kind, use.field, use.name]), [['jwt_key', 'signing_keystore', 'Trust key'], ['push_application', 'sandbox_certificate_id', 'Mobile push']]);
  assert.equal(mock.requestsTo('GET', 'http_connection')[0].query, `protocol_profileIN${id(40)}`);
  assert.deepEqual(run.data.counts, { certificates: 3, expired: 1, expiring_30_days: 1, used: 3, expired_in_use: 1 });
  // A denied use table is unknown, never "unused".
  assert.deepEqual(run.data.uses_unknown, ['saml2_assertion_keystore.signing_keystore']);
  assert.match(run.data.warnings.join('\n'), /could not be read from saml2_assertion_keystore\.signing_keystore/);
  assert.equal(mock.requestsTo('GET', 'jwt_keystore_aliases')[0].query, `signing_keystoreIN${SOON},${OLD},${SPARE}`);

  const shown = await mock.run(['certs', 'show', 'idp signing']);
  assert.equal(shown.exit, 0, shown.stdout + shown.stderr);
  const { certificate, pem, warnings } = shown.data;
  assert.deepEqual([certificate.expiration_notification, certificate.warn_in_days_to_expire, certificate.notify_users], [true, 20, 1]);
  assert.deepEqual([pem.key_type, pem.key_bits, pem.self_signed, pem.sha1_thumbprint.length, Buffer.from(pem.x5t, 'base64url').toString('hex').toUpperCase()], ['rsa', 2048, true, 40, pem.sha1_thumbprint]);
  assert.match(warnings[0], /^This certificate expires in 9 day\(s\)\.$/);
  assert.ok(!warnings.some(text => /differs from the PEM/.test(text)), warnings.join('\n'));
  const old = (await mock.run(['certs', 'show', OLD])).data;
  assert.match(old.warnings[0], /expired 5 day\(s\) ago and is still used by 3 record\(s\)/);
  assert.ok(old.warnings.some(text => /keeps its certificates in an attachment/.test(text)));

  // Invalid input reads nothing; a missing or denied certificate table is an error, never an empty list.
  const before = reads(mock).length;
  for (const args of [['list', '--limit', '0'], ['list', '--type', 'trust store'], ['show', 'a^b'], ['show', '']]) {
    const refused = await mock.run(['certs', ...args]);
    assert.deepEqual([refused.ok, refused.exit === 0], [false, false], args.join(' '));
  }
  assert.equal(reads(mock).length, before);
  for (const route of [() => failure(403), () => json({ result: { nope: true } })]) {
    const broken = await (await instance(t, { route: req => req.pathname === '/api/now/table/sys_certificate' ? route() : undefined })).run(['certs', 'list']);
    assert.deepEqual([broken.ok, broken.exit === 0], [false, false], broken.stdout);
  }
  // A use row that names a certificate not asked for is an error, not data.
  const stray = await instance(t, { route: req => req.pathname === '/api/now/table/jwt_verifier_map' ? json({ result: [{ sys_id: id(70), name: 'stray', sys_certificate: id(71) }] }) : undefined });
  assert.equal((await stray.run(['certs', 'list'])).ok, false);

  const every = buildCLI().commandRegistry({ details: true });
  for (const [query, family] of [['certificate expiry', 'certs'], ['oidc provider', 'oidc'], ['jwt provider', 'jwt'], ['jwt signing key', 'jwt']]) {
    assert.ok(rankedDiscoveries(every, { query }).slice(0, 2).some(row => row.args[0] === family), query);
  }
});

test('oidc and jwt list and show name each provider\'s claims, keys, keystore and the registries using it, and never print a secret', async t => {
  const mock = await instance(t);
  const list = await mock.run(['oidc', 'list']);
  assert.equal(list.exit, 0, list.stdout + list.stderr);
  const okta = list.data.providers.find(p => p.name === 'Okta'), template = list.data.providers.find(p => p.name === 'Template');
  assert.deepEqual([okta.metadata_url, okta.user_claim, okta.user_field, okta.cache_hours, okta.claim_validations], ['https://idp.example/.well-known/openid-configuration', 'email', 'email', 24, 2]);
  assert.deepEqual(okta.registries, [{ sys_id: ENTITY, name: 'Okta registry', client_id: 'client-1', active: true, clock_skew: 300 }]);
  assert.deepEqual(okta.notes, ['JTI verification is on with no JTI claim named.']);
  assert.deepEqual(template.notes, ['Its metadata URL still holds a template placeholder, so it cannot be fetched.', 'It does not say which claim identifies the user, or which user field that claim matches.', 'No OAuth OIDC registry uses it.']);
  assert.deepEqual(list.data.counts, { providers: 2, active: 1, template_urls: 1, unused: 1 });
  // The registry read names its fields, so no secret is asked for.
  assert.doesNotMatch(mock.requestsTo('GET', 'oauth_oidc_entity')[0].searchParams.get('sysparm_fields'), /secret|password/);

  const shown = (await mock.run(['oidc', 'show', 'Okta'])).data;
  assert.deepEqual(shown.registries[0].token_verifications, [{ sys_id: id(13), name: 'Okta tokens' }]);
  assert.deepEqual([shown.registries[0].provision_users, shown.registries[0].provision_source], [true, 'id_token']);
  assert.deepEqual(shown.claim_validations.map(c => [c.name, c.value]), [['aud', 'client-1'], ['tid', '']]);
  assert.ok(shown.warnings.includes('The claim validation tid has no value and no lookup field path, so it checks nothing.'), shown.warnings.join('\n'));
  assert.deepEqual(shown.protected_resources.map(m => [m.protected_resource, m.accepted_audiences]), [[id(15), 'api://mcp']]);

  const jwt = await mock.run(['jwt', 'list']);
  assert.equal(jwt.exit, 0, jwt.stdout + jwt.stderr);
  const box = jwt.data.providers.find(p => p.name === 'Box'), orphan = jwt.data.providers.find(p => p.name === 'Orphan');
  assert.deepEqual([box.key.name, box.key.jws_algorithm, box.key.kid, box.key.keystore.name, box.key.keystore.days_left], ['Box key', 'RS256', 'k1', 'idp signing', 9]);
  assert.deepEqual([box.claims.map(c => c.name), box.registries.map(r => r.name), box.profiles.map(p => p.name)], [['iss', 'sub'], ['Box registry'], ['Box profile']]);
  assert.deepEqual(orphan.notes, [`Its signing key ${id(39)} was not found or cannot be read.`, 'No OAuth registry or profile names it; a script can still use it by sys_id.']);
  const box1 = (await mock.run(['jwt', 'show', BOX])).data;
  assert.ok(box1.warnings.includes('The claim sub has no value, so the token carries it only if the code that asks for the token sets it.'), box1.warnings.join('\n'));

  const keys = (await mock.run(['jwt', 'keys'])).data;
  const note = name => keys.keys.find(k => k.name === name).notes;
  assert.deepEqual(note('Trust key'), ['Its keystore is a trust_store certificate; the instance signs only from a Java or BC FIPS keystore.', 'The instance signs Elliptic Curve keys only from a KMF crypto module.']);
  assert.deepEqual(note('Bare key'), ['Its key source is a signing keystore, and none is set.']);
  assert.deepEqual(note('Shared key'), ['It signs with a shared secret (HMAC), not a key pair.']);
  assert.deepEqual(keys.counts, { keys: 4, active: 3, missing_keystore: 1, expired_keystore: 0, unused: 3 });
  for (const run of [list, jwt]) assert.doesNotMatch(run.stdout, /CLIENT-SECRET|KEY-SECRET/);
  // An unreadable certificate table leaves keystores unknown, never missing.
  const blind = await instance(t, { deny: { sys_certificate: 403 } });
  const unknown = (await blind.run(['jwt', 'keys'])).data;
  assert.deepEqual([unknown.counts.missing_keystore, unknown.keys.find(k => k.name === 'Box key').notes], [1, []]);
  assert.ok(unknown.warnings.includes('sys_certificate could not be read, so the keystore behind each key is unknown.'), unknown.warnings.join('\n'));
  assert.deepEqual(mock.writes(), []);

  // Unknown, ambiguous and unsafe names; a denied provider table is an error.
  for (const [args, message] of [[['oidc', 'show', 'Nope'], /not found/], [['jwt', 'show', 'a,b'], /sys_id/], [['oidc', 'list', '--offset', '-1'], /offset/]]) {
    const refused = await mock.run(args);
    assert.equal(refused.ok, false, args.join(' '));
    assert.match(refused.stdout + refused.stderr, message);
  }
  const denied = await instance(t, { deny: { oidc_provider_configuration: 403, jwt_provider: 404 } });
  for (const args of [['oidc', 'list'], ['jwt', 'list']]) assert.equal((await denied.run(args)).ok, false, args.join(' '));
  // A claim row that names another provider is an error, not data.
  const stray = await instance(t, { route: req => req.pathname === '/api/now/table/jwt_claim_validation' ? json({ result: [{ sys_id: id(80), name: 'x', oidc_provider: TEMPLATE }] }) : undefined });
  assert.equal((await stray.run(['oidc', 'show', 'Okta'])).ok, false);
});

const keys = selfSignedCertificate({ cn: 'idp keys' });
const JWK = { ...keys.publicKey.export({ format: 'jwk' }), kid: 'k1', alg: 'RS256', use: 'sig' };
const DISCOVERY = { issuer: 'https://idp.example', jwks_uri: 'https://idp.example/keys', id_token_signing_alg_values_supported: ['RS256'] };
// The provider's public endpoints, served by the same fixture transport; anything else on another host is a 404.
const idp = (overrides = {}) => req => {
  if (req.url === 'https://idp.example/.well-known/openid-configuration') return json(overrides.discovery ?? DISCOVERY);
  if (req.url === 'https://idp.example/keys') return overrides.keys ?? json({ keys: [JWK] });
  if (req.url === 'https://hop.example/.well-known/openid-configuration') return { status: 302, body: '', headers: { location: 'http://hop.example/plain' } };
  if (req.urlObject.host !== 'fixture.invalid') return failure(404, 'not here');
  return undefined;
};
const outside = mock => mock.requests.filter(req => req.urlObject.host !== 'fixture.invalid');

test('oidc check fetches only the provider\'s public discovery document and JWKS, with no credentials, and certs audit names what is expiring, expired in use, keyless, unreachable or checks nothing', async t => {
  const mock = await instance(t, { route: idp() });
  const ok = await mock.run(['oidc', 'check', 'Okta']);
  assert.equal(ok.exit, 0, ok.stdout + ok.stderr);
  assert.deepEqual([ok.data.ok, ok.data.metadata.issuer, ok.data.metadata.expected_issuer, ok.data.metadata.issuer_matches, ok.data.metadata.signing_algorithms], [true, 'https://idp.example', 'https://idp.example', true, ['RS256']]);
  assert.deepEqual(ok.data.jwks.keys, [{ kid: 'k1', kty: 'RSA', alg: 'RS256', use: 'sig' }]);
  assert.deepEqual(outside(mock).map(req => [req.method, req.url]), [['GET', 'https://idp.example/.well-known/openid-configuration'], ['GET', 'https://idp.example/keys']]);
  for (const req of outside(mock)) assert.deepEqual([req.headers.authorization, req.headers.cookie, req.headers['x-usertoken']], [undefined, undefined, undefined]);

  // A template URL is a finding with exit 1 and is never fetched.
  const template = await mock.run(['oidc', 'check', 'Template']);
  assert.deepEqual([template.exit, template.data.metadata.fetched], [1, false]);
  assert.equal(outside(mock).length, 2);
  // --url needs no provider; a non-https URL, credentials in a URL, or a provider and --url together are refused before any fetch.
  const url = await mock.run(['oidc', 'check', '--url', 'https://idp.example/.well-known/openid-configuration']);
  assert.deepEqual([url.exit, url.data.provider, url.data.metadata.expected_issuer], [0, null, 'https://idp.example'], JSON.stringify(url.data.findings));
  const fetched = outside(mock).length;
  for (const args of [['--url', 'http://idp.example/.well-known/openid-configuration'], ['--url', 'https://user:pw@idp.example/x'], ['Okta', '--url', 'https://idp.example/x'], []]) {
    const refused = await mock.run(['oidc', 'check', ...args]);
    assert.deepEqual([refused.ok, refused.exit === 0], [false, false], args.join(' '));
  }
  assert.equal(outside(mock).length, fetched);
  // A URL read from the instance may not point at this machine, and a redirect off https is not followed.
  mock.table('oidc_provider_configuration').push({ sys_id: id(17), name: 'Local', active: 'true', oidc_url: 'http://127.0.0.1:9/.well-known/openid-configuration', issuer_uri: '' },
    { sys_id: id(18), name: 'Hop', active: 'true', oidc_url: 'https://hop.example/.well-known/openid-configuration', issuer_uri: '' });
  const local = await mock.run(['oidc', 'check', 'Local']);
  assert.deepEqual([local.exit, local.data.metadata.fetched], [1, false]);
  assert.match(local.data.metadata.error, /points at this machine/);
  const hop = await mock.run(['oidc', 'check', 'Hop']);
  assert.match(hop.data.metadata.error, /redirects to a URL that is not fetched: Only https URLs are fetched/);
  assert.deepEqual(outside(mock).slice(fetched).map(req => req.url), ['https://hop.example/.well-known/openid-configuration']);

  // A wrong issuer and a missing key set are findings with exit 1. (Each fixture instance takes over fetch, so it comes after the first one's checks.)
  const wrong = await instance(t, { route: idp({ discovery: { ...DISCOVERY, issuer: 'https://other.example' }, keys: failure(500) }) });
  const bad = await wrong.run(['oidc', 'check', 'Okta']);
  assert.deepEqual([bad.exit, bad.data.metadata.issuer_matches], [1, false]);
  assert.deepEqual(bad.data.findings, ['The discovery document\'s issuer https://other.example is not the expected https://idp.example (the provider\'s Issuer URI).', 'The JWKS URL did not answer with a key set: HTTP 500']);
  // The provider's Issuer URI, when set, is what the issuer must be, over the one the URL implies.
  wrong.table('oidc_provider_configuration').find(row => row.sys_id === OKTA).issuer_uri = 'https://other.example';
  assert.equal((await wrong.run(['oidc', 'check', 'Okta'])).data.metadata.issuer_matches, true);

  // The audit: a missing keystore, a keystore of a type the instance cannot sign from, an expiring and an expired-in-use certificate,
  // an OIDC provider that does not answer, and a claim validation that checks nothing; a denied table is named.
  const audit = await instance(t, { deny: { saml2_assertion_keystore: 403 }, route: req => {
    if (req.pathname === '/api/now/table/jwt_keystore_aliases' && !req.query.includes('signing_keystoreIN')) return json({ result: [
      { sys_id: BOXKEY, name: 'Box key', active: 'true', key_source: 'sys_certificate', signing_algorithm: 'rsa_256', signing_keystore: SOON },
      { sys_id: TRUSTKEY, name: 'Trust key', active: 'true', key_source: 'sys_certificate', signing_algorithm: 'es_256', signing_keystore: SPARE },
      { sys_id: BAREKEY, name: 'Gone key', active: 'true', key_source: 'sys_certificate', signing_algorithm: 'rsa_256', signing_keystore: id(99) },
      { sys_id: HMACKEY, name: 'Shared key', active: 'true', key_source: 'sys_certificate', signing_algorithm: 'hmac_256', signing_keystore: '' },
      { sys_id: id(61), name: 'P12 key', active: 'true', key_source: 'sys_certificate', signing_algorithm: 'rsa_256', signing_keystore: id(60) },
    ] });
    if (req.url.startsWith('https://down.example/')) return failure(503);
    return idp()(req);
  } });
  audit.table('sys_certificate').find(row => row.sys_id === SOON).type = 'key_store';
  // A PKCS12 keystore holds a private key, but the instance signs only from a Java or BC FIPS keystore.
  audit.table('sys_certificate').push(cert(id(60), 'p12 store', 300, { type: 'pkcs12_key_store' }));
  audit.table('oidc_provider_configuration').push({ sys_id: id(16), name: 'Down', active: 'true', oidc_url: 'https://down.example/.well-known/openid-configuration', issuer_uri: '', user_claim: 'sub', user_field: 'user_name' });
  const run = await audit.run(['certs', 'audit', '--days', '30']);
  assert.equal(run.exit, 0, run.stdout + run.stderr);
  assert.deepEqual(run.data.findings.map(f => [f.kind, f.name]), [['certificate_expiring', 'idp signing'], ['expired_certificate_in_use', 'old mtls'], ['jwt_key_wrong_keystore', 'Trust key'],
    ['jwt_key_missing_keystore', 'Gone key'], ['jwt_key_wrong_keystore', 'P12 key'], ['oidc_metadata_unreachable', 'Down'], ['claim_checks_nothing', 'tid']]);
  assert.match(run.data.findings[1].text, /^old mtls expired 5 day\(s\) ago and is still used by Protocol profile \(mutual TLS\) https-mtls, HTTP connection Bank API, REST method post payment\.$/);
  // The keystore beyond the certificates read is looked up by sys_id before it is called missing; inactive providers are not fetched.
  assert.ok(audit.requestsTo('GET', 'sys_certificate').some(req => req.query === `sys_idIN${id(99)}`));
  assert.deepEqual(run.data.unread, ['saml2_assertion_keystore.signing_keystore']);
  assert.equal(outside(audit).filter(req => /\{|login\.example/.test(decodeURIComponent(req.url))).length, 0);
  assert.equal(run.data.counts.oidc_fetched, 2);
  const quiet = await audit.run(['certs', 'audit', '--no-fetch', '--days', '5']);
  assert.deepEqual(quiet.data.findings.map(f => f.kind).filter(kind => /certificate_expiring|oidc/.test(kind)), []);
  const reads = audit.requests.length;
  for (const days of ['0', '3651', '1.5']) assert.equal((await audit.run(['certs', 'audit', '--days', days])).ok, false, days);
  assert.equal(audit.requests.length, reads);
  assert.deepEqual([...audit.writes(), ...mock.writes()], []);
});

test('jwt decode reads the token from a file, shows claims and times without echoing it, and checks its signature against a JWKS, a provider, a certificate on the instance or a local PEM', async t => {
  const { sign } = await import('node:crypto');
  const fs = await import('node:fs');
  const path = await import('node:path');
  const ec = selfSignedCertificate({ cn: 'ec signer', kind: 'ec' });
  const b64 = value => Buffer.from(JSON.stringify(value)).toString('base64url');
  const now = Math.floor(Date.now() / 1000);
  const jwt = (header, claims, key = keys.privateKey, options = {}) => {
    const input = `${b64(header)}.${b64(claims)}`;
    return `${input}.${sign('sha256', Buffer.from(input), { key, ...options }).toString('base64url')}`;
  };
  const mock = await instance(t, { route: idp() });
  mock.table('sys_certificate').push(cert(id(104), 'idp public', 300, { pem_certificate: keys.pem }), cert(id(105), 'keystore', 300, { type: 'pkcs12_key_store', pem_certificate: '' }));
  const file = (name, text) => { const where = path.join(mock.directory, name); fs.writeFileSync(where, text); return where; };
  const good = jwt({ alg: 'RS256', typ: 'JWT', kid: 'k1' }, { iss: 'https://idp.example', sub: 'abel', aud: 'client-1', iat: now - 60, nbf: now - 60, exp: now + 3600 });
  const tokenFile = file('token.txt', `Bearer ${good}\n`);

  const decoded = await mock.run(['jwt', 'decode', '--file', tokenFile]);
  assert.equal(decoded.exit, 0, decoded.stdout + decoded.stderr);
  assert.deepEqual([decoded.data.token.header, decoded.data.token.claims.sub, decoded.data.token.status, decoded.data.verification], [{ alg: 'RS256', typ: 'JWT', kid: 'k1' }, 'abel', 'valid', null]);
  assert.equal(decoded.data.token.times.exp.utc, new Date((now + 3600) * 1000).toISOString());
  assert.ok(decoded.data.token.expires_in_seconds > 3500);
  // The token and its signature are never in the output, and decoding alone sends nothing anywhere.
  assert.ok(!decoded.stdout.includes(good.split('.')[2]) && !decoded.stdout.includes(good.split('.')[1]), 'the token was echoed');
  assert.deepEqual(mock.requests.length, 0);

  for (const [args, kind] of [[['--jwks', 'https://idp.example/keys'], 'jwks'], [['--oidc', 'Okta'], 'oidc'], [['--cert', 'idp public'], 'certificate'], [['--pem-file', file('pub.pem', keys.pem)], 'pem']]) {
    const run = await mock.run(['jwt', 'decode', '--file', tokenFile, ...args]);
    assert.deepEqual([run.exit, run.data.verification.source.kind, run.data.verification.verified], [0, kind, true], `${args.join(' ')}: ${run.stdout}`);
    if (kind === 'oidc') assert.deepEqual(run.data.verification.issuer, { expected: 'https://idp.example', token: 'https://idp.example', matches: true });
  }
  // A token from another issuer, signed with the provider's keys (one key set shared by many tenants), still fails --oidc.
  const tenant = await mock.run(['jwt', 'decode', '--file', file('tenant.txt', jwt({ alg: 'RS256', kid: 'k1' }, { iss: 'https://idp.example/other-tenant', exp: now + 60 })), '--oidc', 'Okta']);
  assert.deepEqual([tenant.exit, tenant.data.verification.verified, tenant.data.verification.issuer.matches], [1, true, false]);
  // The provider's Issuer URI is what the token's iss must be, as the instance checks it.
  mock.table('oidc_provider_configuration').find(row => row.sys_id === OKTA).issuer_uri = 'https://idp.example/other-tenant';
  assert.equal((await mock.run(['jwt', 'decode', '--file', file('tenant2.txt', jwt({ alg: 'RS256', kid: 'k1' }, { iss: 'https://idp.example/other-tenant', exp: now + 60 })), '--oidc', 'Okta'])).exit, 0);
  mock.table('oidc_provider_configuration').find(row => row.sys_id === OKTA).issuer_uri = 'https://idp.example';
  // The token itself is never sent: no request carries it.
  assert.ok(mock.requests.every(req => !req.url.includes(good.split('.')[1]) && !String(req.bodyText).includes(good.split('.')[1]) && !JSON.stringify(req.headers).includes(good.split('.')[2])));

  // A tampered token, the wrong key, an unknown kid, an expired token, ES256 and an unsigned token.
  const [h, , sig] = good.split('.');
  const tampered = file('tampered.txt', `${h}.${b64({ sub: 'root', exp: now + 60 })}.${sig}`);
  const failed = await mock.run(['jwt', 'decode', '--file', tampered, '--jwks', 'https://idp.example/keys']);
  assert.deepEqual([failed.exit, failed.data.verification.verified, failed.data.verification.reason], [1, false, 'The signature does not match this key.']);
  const wrongKey = await mock.run(['jwt', 'decode', '--file', tokenFile, '--pem-file', file('ec.pem', ec.pem)]);
  assert.deepEqual([wrongKey.exit, wrongKey.data.verification.reason], [1, 'RS256 needs an RSA key; this one is ec.']);
  const otherKid = await mock.run(['jwt', 'decode', '--file', file('kid.txt', jwt({ alg: 'RS256', kid: 'k2' }, { exp: now + 60 })), '--jwks', 'https://idp.example/keys']);
  assert.equal(otherKid.data.verification.reason, 'The key set has no key with kid k2.');
  const expired = await mock.run(['jwt', 'decode', '--file', file('old.txt', jwt({ alg: 'ES256' }, { exp: now - 120 }, ec.privateKey, { dsaEncoding: 'ieee-p1363' })), '--pem-file', file('ec2.pem', ec.pem)]);
  assert.deepEqual([expired.exit, expired.data.token.status, expired.data.verification.verified], [0, 'expired', true]);
  const unsigned = await mock.run(['jwt', 'decode', '--file', file('none.txt', `${b64({ alg: 'none' })}.${b64({ sub: 'x' })}.`), '--pem-file', file('pub2.pem', keys.pem)]);
  assert.deepEqual([unsigned.exit, unsigned.data.token.status, unsigned.data.verification.reason], [1, 'no_expiry', 'The token is unsigned (alg none), so it is never accepted.']);

  // Refused before any request: two key sources, a private key as --pem-file, a keystore with no PEM, malformed tokens; errors never quote the token.
  const before = mock.requests.length;
  for (const [args, message] of [[['--jwks', 'https://idp.example/keys', '--pem-file', 'x'], /one of --jwks/], [['--pem-file', file('key.pem', keys.privateKey.export({ type: 'pkcs8', format: 'pem' }))], /private key/],
    [['--jwks', 'http://idp.example/keys'], /https/]]) {
    const refused = await mock.run(['jwt', 'decode', '--file', tokenFile, ...args]);
    assert.equal(refused.ok, false, args.join(' '));
    assert.match(refused.stdout + refused.stderr, message);
  }
  assert.equal(mock.requests.length, before);
  for (const [text, message] of [['a.b', /three base64url parts/], ['a.b.c.d.e', /encrypted JWT/], [`${b64({ alg: 'RS256' })}.bm90IGpzb24.x`, /payload is not base64url JSON/]]) {
    const refused = await mock.run(['jwt', 'decode', '--file', file('bad.txt', text)]);
    assert.match(refused.stdout + refused.stderr, message);
    assert.ok(!(refused.stdout + refused.stderr).includes('not json'), 'the payload was quoted');
  }
  const keystore = await mock.run(['jwt', 'decode', '--file', tokenFile, '--cert', 'keystore']);
  assert.match(keystore.stdout + keystore.stderr, /has no PEM to check against/);
  assert.deepEqual(mock.writes(), []);
});

test('oidc and jwt writes preview until --yes, check every input before a request, send only what differs, read the record back and exit 1 when a field did not hold', async t => {
  const { isMutationCommand } = await import('../src/mutations.js');
  const CONTEXT = ['--expect-scope', 'global', '--expect-update-set', 'Fixture Set'];
  let ignorePatch = false;
  const mock = await instance(t, { route: req => ignorePatch && req.method === 'PATCH' ? json({ result: { sys_id: req.pathname.split('/').at(-1) } }) : undefined });
  for (const row of mock.table('jwt_claim_validation')) row.sys_scope = 'global';
  mock.table('oidc_provider_configuration').push({ sys_id: id(19), name: 'Elsewhere', active: 'false', oidc_url: 'https://idp.example/x', oidc_config_cache_life_span: '24', sys_scope: id(90) });
  const NEW = ['oidc', 'create', '--name', 'Entra', '--metadata-url', 'https://login.example/tenant-1/v2.0/.well-known/openid-configuration', '--issuer', 'https://login.example/tenant-1/v2.0',
    '--user-claim', 'preferred_username', '--user-field', 'user_name', '--cache-hours', '12', ...CONTEXT];
  const preview = await mock.run(NEW);
  assert.equal(preview.exit, 0, preview.stdout + preview.stderr);
  assert.deepEqual([preview.data.dry_run, preview.data.writes_performed, preview.data.changes.length], [true, false, 6]);
  assert.match(preview.data.rerun, /oidc create .*--expect-update-set 'Fixture Set'.* --yes$/);
  assert.deepEqual(mock.writes(), []);
  const created = await mock.run([...NEW, '--yes']);
  assert.equal(created.exit, 0, created.stdout + created.stderr);
  assert.deepEqual(mock.writes().map(req => [req.method, req.pathname, req.json()]), [['POST', '/api/now/table/oidc_provider_configuration',
    { name: 'Entra', oidc_url: 'https://login.example/tenant-1/v2.0/.well-known/openid-configuration', issuer_uri: 'https://login.example/tenant-1/v2.0', user_claim: 'preferred_username', user_field: 'user_name', oidc_config_cache_life_span: '12' }]]);
  assert.deepEqual([created.data.result.verified, created.data.result.mismatches], [true, []]);

  // Only the fields that differ are sent; nothing differing writes nothing; a write that does not hold exits 1.
  const updated = await mock.run(['oidc', 'update', 'Okta', '--cache-hours', '48', '--user-claim', 'email', '--jti-claim', 'jti', ...CONTEXT, '--yes']);
  assert.deepEqual([updated.exit, mock.writes().at(-1).method, mock.writes().at(-1).json()], [0, 'PATCH', { oidc_config_cache_life_span: '48', jti_claim: 'jti' }]);
  const writes = mock.writes().length;
  assert.equal((await mock.run(['oidc', 'update', 'Okta', '--cache-hours', '48', ...CONTEXT, '--yes'])).data.changes.length, 0);
  assert.equal(mock.writes().length, writes);
  ignorePatch = true;
  const lost = await mock.run(['oidc', 'update', 'Okta', '--cache-hours', '6', ...CONTEXT, '--yes']);
  assert.deepEqual([lost.exit, lost.data.result.verified, lost.data.result.mismatches], [1, false, [{ field: 'oidc_config_cache_life_span', sent: '6', stored: '48' }]]);
  ignorePatch = false;

  // Keys, providers and claims, with the platform's own rules: HMAC, KMF and EC keys and keystores the instance
  // cannot sign from are left to the form, and an OIDC claim validation must check something. No read asks for a password.
  const key = await mock.run(['jwt', 'key-update', 'Box key', '--keystore', 'old mtls', '--kid', 'k9', '--no-x5t', ...CONTEXT, '--yes']);
  assert.equal(key.exit, 0, key.stdout + key.stderr);
  assert.deepEqual(mock.writes().at(-1).json(), { kid: 'k9', x5t_header: 'false', signing_keystore: OLD });
  assert.match(key.data.warnings[0], /opens the new keystore with this key's Signing Key Password/);
  assert.deepEqual(mock.requests.filter(req => req.pathname.startsWith('/api/now/table/jwt_keystore_aliases') && !/sysparm_fields=/.test(req.url)).map(req => req.method), ['PATCH']);
  const provider = await mock.run(['jwt', 'create', '--name', 'Svc', '--key', 'Box key', '--expiry', '600', ...CONTEXT, '--yes']);
  assert.deepEqual([provider.exit, mock.writes().at(-1).json()], [0, { name: 'Svc', expiry_interval: '600', jwt_keystore_alias: BOXKEY }]);
  const claim = await mock.run(['jwt', 'claim-add', '--provider', 'Box', '--name', 'aud', '--value', 'https://api.box.example', ...CONTEXT, '--yes']);
  assert.deepEqual([claim.exit, mock.writes().at(-1).json()], [0, { name: 'aud', claim_value: 'https://api.box.example', claim_value_type: 'string', jwt_provider: BOX }]);
  const fixed = await mock.run(['jwt', 'claim-update', id(51), '--value', 'tenant-1', ...CONTEXT, '--yes']);
  assert.equal(fixed.exit, 0, fixed.stdout + fixed.stderr);
  assert.deepEqual([fixed.exit, mock.writes().at(-1).pathname, mock.writes().at(-1).json()], [0, `/api/now/table/jwt_claim_validation/${id(51)}`, { claim_value: 'tenant-1' }]);
  assert.equal((await mock.run(['jwt', 'key-update', 'Box key', '--kid', 'k2', '--dry-run'])).data.dry_run, true);

  // Refused with nothing written: bad input before any request, then refusals that need one read.
  const before = mock.requests.length, sent = mock.writes().length;
  for (const args of [['oidc', 'create', '--name', 'X', '--metadata-url', 'http://idp.example/x', '--user-claim', 'a', '--user-field', 'email'], ['oidc', 'create', '--name', 'X', '--metadata-url', 'https://{tenant}.example/x', '--user-claim', 'a', '--user-field', 'email'],
    ['oidc', 'create', '--name', 'X', '--metadata-url', 'https://idp.example/x', '--user-claim', 'a'], ['oidc', 'update', 'Okta', '--user-field', 'e mail'], ['oidc', 'update', 'Okta', '--cache-hours', '0'], ['oidc', 'update', 'Okta'],
    ['jwt', 'key-update', 'Box key', '--algorithm', 'HS256'], ['jwt', 'key-update', 'Box key', '--algorithm', 'ES256'], ['jwt', 'key-update', 'Box key'], ['jwt', 'create', '--name', 'a'.repeat(41), '--key', 'Box key'], ['jwt', 'create', '--name', 'A,B', '--key', 'Box key'],
    ['jwt', 'claim-add', '--name', 'aud'], ['jwt', 'claim-add', '--oidc', 'Okta', '--name', 'nonce'], ['jwt', 'claim-add', '--provider', 'Box', '--name', 'x', '--type', 'text'], ['jwt', 'claim-update', 'aud', '--value', 'x']]) {
    const refused = await mock.run([...args, ...CONTEXT, '--yes']);
    assert.deepEqual([refused.ok, refused.exit === 0], [false, false], args.join(' '));
  }
  assert.deepEqual(mock.requests.slice(before).filter(req => /oidc_|jwt_|sys_certificate/.test(req.pathname)), []);
  for (const [args, message] of [[['oidc', 'create', '--name', 'Okta', '--metadata-url', 'https://idp.example/x', '--user-claim', 'a', '--user-field', 'email'], /already exists/],
    [['jwt', 'key-update', 'Shared key', '--kid', 'x'], /HMAC key, which jsn does not change/], [['jwt', 'key-update', 'Box key', '--keystore', 'spare'], /trust_store certificate; the instance signs only from a Java or BC FIPS keystore/],
    [['jwt', 'claim-add', '--oidc', 'Okta', '--name', 'tid', '--value', 'x'], /already has a claim named tid/],
    [['jwt', 'update', 'Box', '--key', 'No such key'], /not found/], [['oidc', 'update', 'Elsewhere', '--cache-hours', '2'], /scope/]]) {
    const refused = await mock.run([...args, ...CONTEXT, '--yes']);
    assert.equal(refused.ok, false, args.join(' '));
    assert.match(refused.stdout + refused.stderr, message);
  }
  // The instance matches names without regard to case, so a rename's duplicate check leaves the record itself out.
  await mock.run(['oidc', 'update', 'Okta', '--name', 'OKTA', '--dry-run']);
  assert.ok(mock.requests.some(req => req.pathname === '/api/now/table/oidc_provider_configuration' && req.query.includes(`name=OKTA^sys_id!=${OKTA}`)));
  // Without the intended scope and update set a write is refused; every write verb is a mutation.
  assert.equal((await mock.run(['jwt', 'update', 'Box', '--expiry', '30', '--yes'])).ok, false);
  assert.equal(mock.writes().length, sent);
  assert.deepEqual([['oidc', 'create'], ['oidc', 'update'], ['oidc', 'check'], ...['create', 'update', 'key-create', 'key-update', 'claim-add', 'claim-update', 'decode', 'keys'].map(verb => ['jwt', verb])].map(_ => isMutationCommand({ _ })),
    [true, true, false, true, true, false, true, true, true, false, false]);
});
