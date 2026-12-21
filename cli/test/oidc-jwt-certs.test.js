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
