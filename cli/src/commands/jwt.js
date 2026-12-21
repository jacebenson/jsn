import { deferredFamilyDefinition } from '../command-families.js';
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
    }),
  };
}
