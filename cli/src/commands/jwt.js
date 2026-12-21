import process from 'node:process';
import { deferredFamilyDefinition } from '../command-families.js';
import { decodeToken, formatDecoded, readTokenInput, verifyToken } from '../jwt-token.js';
import { formatWrite, runWrite } from '../oidc-jwt-write.js';
import { formatJwtKeys, formatJwtProvider, formatJwtProviders, listJwtKeys, listJwtProviders, showJwtProvider } from '../jwt.js';

const paging = (sub, limit) => sub.option('limit', { type: 'number', default: limit, describe: 'Page size (1-200)' })
  .option('offset', { type: 'number', default: 0, describe: 'Nonnegative page offset' });

export function jwtCmd(wrap) {
  const respond = (app, data, format, summary) => {
    Object.defineProperty(data, '_formatted', { value: format(data), enumerable: false });
    app.ok(data, { summary });
  };
  const yes = sub => sub.option('yes', { type: 'boolean', default: false, describe: 'Write it; without it, preview only' })
    .option('dry-run', { type: 'boolean', default: false, describe: 'Preview only, even with --yes; works on a read-only profile with no --expect flags' });
  const done = async (argv, app, kind, opts) => {
    app.requireInstance();
    const { data, summary, breadcrumbs, failed } = await runWrite(app, argv, kind, opts);
    Object.defineProperty(data, '_formatted', { value: formatWrite(data), enumerable: false });
    app.ok(data, { summary, ...(breadcrumbs ? { breadcrumbs } : {}) });
    if (failed) process.exitCode = 1;
  };
  const NOTE = 'Writes with the Table API the fields the form sets; previews until --yes, sends only what differs and reads the record back, exiting 1 when a field did not hold. These are application files, captured in the selected update set, so run with --expect-scope and --expect-update-set. Passwords (a key\'s Signing Key Password, a keystore\'s password) are never written or requested; set them on the form.';
  const providerFields = (sub, creating) => yes(sub.option('name', { type: 'string', describe: creating ? 'Name, up to 40 characters (required)' : 'New name' })
    .option('key', { type: 'string', describe: 'JWT key (sys_id or name) that signs its tokens' + (creating ? ' (required)' : '') })
    .option('expiry', { type: 'number', describe: 'Token lifespan in seconds (default 3600 on create)' }));
  const keyFields = sub => yes(sub.option('name', { type: 'string', describe: 'New name' })
    .option('keystore', { type: 'string', describe: 'Java or BC FIPS keystore (sys_id or name) holding the signing key pair' })
    .option('algorithm', { type: 'string', describe: 'RS256, RS384 or RS512' })
    .option('kid', { type: 'string', describe: 'Key id sent in the token header; \'\' leaves it out' })
    .option('x5t', { type: 'boolean', describe: 'Send the certificate\'s SHA-1 thumbprint (x5t) in the header' })
    .option('active', { type: 'boolean', describe: 'Active (--no-active: inactive)' }));
  const claimFields = sub => yes(sub.option('value', { type: 'string', describe: 'Claim value' })
    .option('type', { type: 'string', describe: 'Value type: string (default), boolean, integer, long, double, date or jsonarray_string' })
    .option('lookup-path', { type: 'string', describe: 'Field path the claim is matched against, such as user.email; \'\' clears it' })
    .option('standard', { type: 'boolean', describe: 'A standard (registered) claim' }));
  return {
    ...deferredFamilyDefinition('jwt'),
    builder: y => y.strict().command({ command: 'list', describe: 'JWT providers with their signing key, algorithm, keystore certificate, token lifespan, claims and the OAuth registries using each (read-only)',
      discoveryTasks: [{ phrases: ['jwt', 'jwt provider', 'jwt providers', 'jwt bearer', 'json web token', 'jwt claims'], args: [], description: 'List JWT providers with their keys and claims' }],
      builder: sub => paging(sub, 50).epilogue('Uses are OAuth registries (oauth_entity) and OAuth profiles (oauth_entity_profile) that name a provider. Signing key and key store passwords are never read.'),
      handler: wrap(async (argv, app) => {
        app.requireInstance();
        const data = await listJwtProviders(app.sdk, { limit: argv.limit, offset: argv.offset });
        respond(app, data, formatJwtProviders, `${data.counts.providers} JWT provider(s), ${data.counts.with_notes} with notes${data.pagination.has_more ? ', more available' : ''}`);
      }),
    }).command({ command: 'show <provider>', describe: 'One JWT provider: its signing key and keystore certificate, algorithm, token lifespan, API script, claims, and the registries and profiles using it (read-only)',
      builder: sub => sub.positional('provider', { type: 'string', describe: 'JWT provider sys_id or name' }),
      handler: wrap(async (argv, app) => {
        app.requireInstance();
        const data = await showJwtProvider(app.sdk, argv.provider);
        const p = data.provider;
        respond(app, data, formatJwtProvider, `${p.name}: key ${p.key?.name ?? 'none'}${p.key?.jws_algorithm ? ` (${p.key.jws_algorithm})` : ''}, ${p.claims?.length ?? 'unknown'} claim(s)`);
      }),
    }).command({ command: 'keys', describe: 'JWT keys with their algorithm, key source, kid, the keystore certificate behind each and its expiry, and the providers using each (read-only)',
      discoveryTasks: [{ phrases: ['jwt keys', 'jwt signing key', 'jwt keystore', 'signing keystore', 'jwt key expiry'], args: [], description: 'List JWT signing keys and the certificates behind them' }],
      builder: sub => paging(sub, 50).epilogue('A key whose source is a signing keystore needs a keystore certificate holding a private key; one on a trust store certificate cannot sign. HMAC keys sign with a shared secret and need none. Passwords are never read.'),
      handler: wrap(async (argv, app) => {
        app.requireInstance();
        const data = await listJwtKeys(app.sdk, { limit: argv.limit, offset: argv.offset });
        const c = data.counts;
        respond(app, data, formatJwtKeys, `${c.keys} JWT key(s): ${c.missing_keystore} with a missing keystore, ${c.expired_keystore} on an expired certificate${data.pagination.has_more ? ', more available' : ''}`);
      }),
    }).command({ command: 'decode', describe: 'Decode a JWT here: header, claims, iat, nbf and exp as UTC times and whether it has expired; optionally check its signature. The token never leaves this machine',
      discoveryTasks: [{ phrases: ['decode jwt', 'decode token', 'jwt decoder', 'inspect id token', 'is my token expired', 'verify jwt signature', 'check token signature'], args: ['--file', '<token-file>'], description: 'Decode a JWT locally and check its signature' }],
      builder: sub => sub.option('file', { type: 'string', describe: 'File holding the token; without it the token is read from standard input' })
        .option('jwks', { type: 'string', describe: 'Check the signature with the keys at this public JWKS URL' })
        .option('oidc', { type: 'string', describe: 'Check the signature with this OIDC provider\'s keys, and its issuer' })
        .option('cert', { type: 'string', describe: 'Check the signature with this certificate on the instance (sys_id or name)' })
        .option('pem-file', { type: 'string', describe: 'Check the signature with a local PEM certificate or public key' })
        .epilogue([
          'The token is read from --file or standard input, never from an argument, so it stays out of shell history. It is decoded here and never sent anywhere; output holds the header and claims, never the token or its signature.',
          'Checking a signature fetches only public keys: a JWKS URL, the provider\'s discovery document and JWKS, or a certificate\'s PEM from the instance. RS, PS, ES and EdDSA are checked; HS tokens need a shared secret, which jsn does not take. Exits 1 when a signature check fails, or --oidc finds another issuer.',
        ].join('\n')),
      handler: wrap(async (argv, app) => {
        const { parsed, token } = decodeToken(await readTokenInput({ file: argv.file }));
        const verification = await verifyToken(app, parsed, { jwks: argv.jwks, oidc: argv.oidc, cert: argv.cert, pemFile: argv.pemFile });
        const data = { token, verification };
        const wrongIssuer = verification?.issuer?.matches === false;
        respond(app, data, formatDecoded, `${token.header.alg ?? 'no alg'} token, ${token.status.replaceAll('_', ' ')}${verification ? `; signature ${verification.verified ? 'verified' : 'not verified'}${wrongIssuer ? ', issuer does not match the provider' : ''}` : ''}`);
        if (verification && (!verification.verified || wrongIssuer)) process.exitCode = 1;
      }),
    }).command({ command: 'create', describe: 'Create a JWT provider on a JWT key; preview by default',
      discoveryTasks: [{ phrases: ['create jwt provider', 'add jwt provider', 'new jwt provider'], args: ['--name', '<name>', '--key', '<jwt key>', '--dry-run'], description: 'Preview a new JWT provider; --yes writes it' }],
      builder: sub => providerFields(sub, true).epilogue(`${NOTE} Name it on an OAuth profile or registry afterwards; that is not written here.`),
      handler: wrap(async (argv, app) => done(argv, app, 'provider', { name: argv.name, key: argv.key, expiry: argv.expiry })),
    }).command({ command: 'update <provider>', describe: 'Change a JWT provider\'s name, key or token lifespan; preview by default',
      builder: sub => providerFields(sub.positional('provider', { type: 'string', describe: 'JWT provider sys_id or name' }), false).epilogue(NOTE),
      handler: wrap(async (argv, app) => done(argv, app, 'provider', { target: argv.provider, name: argv.name, key: argv.key, expiry: argv.expiry })),
    }).command({ command: 'key-update <key>', describe: 'Change a JWT key\'s keystore, algorithm, kid, x5t or active flag; preview by default',
      builder: sub => keyFields(sub.positional('key', { type: 'string', describe: 'JWT key sys_id or name' })).epilogue(`${NOTE} HMAC and KMF keys are not changed here, and a key is created on the JWT Keys form, because the instance opens its keystore with the Signing Key Password when it is inserted.`),
      handler: wrap(async (argv, app) => done(argv, app, 'key', { target: argv.key, name: argv.name, keystore: argv.keystore, algorithm: argv.algorithm, kid: argv.kid, x5t: argv.x5t, active: argv.active })),
    }).command({ command: 'claim-add', describe: 'Add a claim to a JWT provider, or a claim validation to an OIDC provider; preview by default',
      discoveryTasks: [{ phrases: ['add jwt claim', 'add claim validation', 'oidc claim validation', 'jwt provider claim'], args: ['--provider', '<jwt provider>', '--name', 'aud', '--value', '<value>', '--dry-run'], description: 'Preview a new JWT claim or OIDC claim validation; --yes writes it' }],
      builder: sub => claimFields(sub.option('provider', { type: 'string', describe: 'JWT provider (sys_id or name) the claim goes in' })
        .option('oidc', { type: 'string', describe: 'OIDC provider (sys_id or name) whose tokens it validates' })
        .option('name', { type: 'string', describe: 'Claim name, such as aud (required)' })).epilogue(`${NOTE} An OIDC claim validation needs a value or a lookup path, or it checks nothing.`),
      handler: wrap(async (argv, app) => done(argv, app, 'claim', { provider: argv.provider, oidc: argv.oidc, name: argv.name, value: argv.value, type: argv.type, lookupPath: argv.lookupPath, standard: argv.standard })),
    }).command({ command: 'claim-update <claim>', describe: 'Change a JWT claim or OIDC claim validation\'s value, type, lookup path or standard flag; preview by default',
      builder: sub => claimFields(sub.positional('claim', { type: 'string', describe: 'Claim sys_id, as jsn jwt show or jsn oidc show lists it' })).epilogue(NOTE),
      handler: wrap(async (argv, app) => done(argv, app, 'claim', { target: argv.claim, value: argv.value, type: argv.type, lookupPath: argv.lookupPath, standard: argv.standard })),
    }),
  };
}
