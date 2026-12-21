import { deferredFamilyDefinition } from '../command-families.js';
import { formatOidcProvider, formatOidcProviders, listOidcProviders, showOidcProvider } from '../oidc.js';

const paging = (sub, limit) => sub.option('limit', { type: 'number', default: limit, describe: 'Page size (1-200)' })
  .option('offset', { type: 'number', default: 0, describe: 'Nonnegative page offset' });

export function oidcCmd(wrap) {
  const respond = (app, data, format, summary) => {
    Object.defineProperty(data, '_formatted', { value: format(data), enumerable: false });
    app.ok(data, { summary });
  };
  return {
    ...deferredFamilyDefinition('oidc'),
    builder: y => y.strict().command({ command: 'list', describe: 'OIDC provider configurations: metadata URL, issuer, the claim matched to a user field, caching, JTI checks, and the registries using each (read-only)',
      discoveryTasks: [{ phrases: ['oidc', 'oidc provider', 'openid connect', 'oidc metadata url', 'well-known configuration', 'id token verification', 'external oidc provider'], args: [], description: 'List OIDC provider configurations and the registries that use them' }],
      builder: sub => paging(sub.option('active', { type: 'boolean', describe: 'Only active providers (--no-active: only inactive)' }), 50)
        .epilogue('Registries are the OAuth OIDC entities (oauth_oidc_entity) that name a provider configuration. Client secrets are never read.'),
      handler: wrap(async (argv, app) => {
        app.requireInstance();
        const data = await listOidcProviders(app.sdk, { active: argv.active, limit: argv.limit, offset: argv.offset });
        const c = data.counts;
        respond(app, data, formatOidcProviders, `${c.providers} OIDC provider(s): ${c.active} active, ${c.template_urls} with a template URL${data.pagination.has_more ? ', more available' : ''}`);
      }),
    }).command({ command: 'show <provider>', describe: 'One OIDC provider: metadata URL, issuer, user claim and field, metadata and JWKS caching, JTI checks, claim validations, registries with their clock skew, provisioning and token verifications, and protected resources (read-only)',
      builder: sub => sub.positional('provider', { type: 'string', describe: 'Provider configuration sys_id or name' })
        .epilogue('The OIDC Configuration Cache Life Span is in hours and covers both the metadata and the JWKS fetched from it. Client secrets are never read.'),
      handler: wrap(async (argv, app) => {
        app.requireInstance();
        const data = await showOidcProvider(app.sdk, argv.provider);
        const p = data.provider;
        respond(app, data, formatOidcProvider, `${p.name}${p.active ? '' : ' (inactive)'}: used by ${data.registries?.length ?? 'unknown'} registr${data.registries?.length === 1 ? 'y' : 'ies'}, ${data.claim_validations?.length ?? 'unknown'} claim validation(s)`);
      }),
    }),
  };
}
