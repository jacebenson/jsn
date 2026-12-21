import process from 'node:process';
import { deferredFamilyDefinition } from '../command-families.js';
import { decodeToken, formatDecoded, readTokenInput, verifyToken } from '../jwt-token.js';
import { formatJwtKeys, formatJwtProvider, formatJwtProviders, listJwtKeys, listJwtProviders, showJwtProvider } from '../jwt.js';

const paging = (sub, limit) => sub.option('limit', { type: 'number', default: limit, describe: 'Page size (1-200)' })
  .option('offset', { type: 'number', default: 0, describe: 'Nonnegative page offset' });

export function jwtCmd(wrap) {
  const respond = (app, data, format, summary) => {
    Object.defineProperty(data, '_formatted', { value: format(data), enumerable: false });
    app.ok(data, { summary });
  };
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
    }),
  };
}
