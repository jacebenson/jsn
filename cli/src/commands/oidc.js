import process from 'node:process';
import { deferredFamilyDefinition } from '../command-families.js';
import { checkOidc, formatCheck } from '../oidc-discovery.js';
import { formatWrite, runWrite } from '../oidc-jwt-write.js';
import { formatOidcProvider, formatOidcProviders, listOidcProviders, showOidcProvider } from '../oidc.js';

const paging = (sub, limit) => sub.option('limit', { type: 'number', default: limit, describe: 'Page size (1-200)' })
  .option('offset', { type: 'number', default: 0, describe: 'Nonnegative page offset' });

export function oidcCmd(wrap) {
  const respond = (app, data, format, summary, breadcrumbs) => {
    Object.defineProperty(data, '_formatted', { value: format(data), enumerable: false });
    app.ok(data, { summary, ...(breadcrumbs ? { breadcrumbs } : {}) });
  };
  const fields = (sub, creating) => sub.option('name', { type: 'string', describe: creating ? 'Name (required)' : 'New name' })
    .option('metadata-url', { type: 'string', describe: 'OIDC Metadata URL: the provider\'s https .well-known/openid-configuration URL' + (creating ? ' (required)' : '') })
    .option('issuer', { type: 'string', describe: 'Issuer URI the token\'s iss must match; \'\' clears it' })
    .option('user-claim', { type: 'string', describe: 'Token claim that identifies the user' + (creating ? ' (required)' : '') })
    .option('user-field', { type: 'string', describe: 'sys_user field the claim matches, such as email' + (creating ? ' (required)' : '') })
    .option('cache-hours', { type: 'number', describe: 'How long the metadata and JWKS are cached, in hours (1-8760)' })
    .option('jti', { type: 'boolean', describe: 'Verify the JTI claim (--no-jti: do not)' })
    .option('jti-claim', { type: 'string', describe: 'Claim that carries the JTI' })
    .option('sso-only', { type: 'boolean', describe: 'SSO Only' })
    .option('active', { type: 'boolean', describe: 'Active (--no-active: inactive)' })
    .option('yes', { type: 'boolean', default: false, describe: 'Write it; without it, preview only' })
    .option('dry-run', { type: 'boolean', default: false, describe: 'Preview only, even with --yes; works on a read-only profile with no --expect flags' });
  const write = (argv, app, opts) => runWrite(app, argv, 'oidc', { ...opts, name: argv.name, metadataUrl: argv.metadataUrl, issuer: argv.issuer, userClaim: argv.userClaim, userField: argv.userField,
    cacheHours: argv.cacheHours, jti: argv.jti, jtiClaim: argv.jtiClaim, ssoOnly: argv.ssoOnly, active: argv.active });
  const done = (app, { data, summary, breadcrumbs, failed }) => {
    Object.defineProperty(data, '_formatted', { value: formatWrite(data), enumerable: false });
    app.ok(data, { summary, ...(breadcrumbs ? { breadcrumbs } : {}) });
    if (failed) process.exitCode = 1;
  };
  const WRITE_NOTE = 'Writes the OIDC Provider Configuration record with the Table API, the fields its form sets; it previews until --yes, sends only what differs and reads the record back, exiting 1 when a field did not hold. It is an application file, captured in the selected update set, so run it with --expect-scope and --expect-update-set. The OAuth OIDC registry that uses a provider (its client id and secret) is not written here.';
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
        respond(app, data, formatOidcProvider, `${p.name}${p.active ? '' : ' (inactive)'}: used by ${data.registries?.length ?? 'unknown'} registr${data.registries?.length === 1 ? 'y' : 'ies'}, ${data.claim_validations?.length ?? 'unknown'} claim validation(s)`,
          [{ action: 'check', cmd: `jsn oidc check ${p.sys_id}`, description: 'Fetch its discovery document and keys' }]);
      }),
    }).command({ command: 'check [provider]', describe: 'Fetch a provider\'s public discovery document and JWKS from here: whether they answer, whether the issuer matches, and the signing algorithms and keys offered',
      discoveryTasks: [{ phrases: ['check oidc provider', 'oidc discovery', 'jwks', 'is the oidc metadata url reachable', 'oidc issuer mismatch', 'well-known openid-configuration'], args: ['<provider>'], description: 'Check an OIDC provider\'s metadata URL and keys answer' }],
      builder: sub => sub.positional('provider', { type: 'string', describe: 'Provider configuration sys_id or name' })
        .option('url', { type: 'string', describe: 'Check this discovery URL instead of a provider\'s' })
        .epilogue('Only the metadata URL the provider names, and the jwks_uri its document gives, are fetched, from this machine, with no credentials or cookies. HTTPS only. The expected issuer is the provider\'s Issuer URI, or else the metadata URL without /.well-known/openid-configuration, as OIDC Discovery defines it. Exits 1 when a finding is reported.'),
      handler: wrap(async (argv, app) => {
        if (argv.provider !== undefined) app.requireInstance();
        const data = await checkOidc(app.sdk, { provider: argv.provider, url: argv.url });
        respond(app, data, formatCheck, data.ok ? `${data.provider?.name ?? data.metadata.url}: answered, issuer matches, ${data.jwks?.keys.length ?? 0} key(s)` : `${data.provider?.name ?? data.metadata.url}: ${data.findings.length} finding(s)`);
        if (!data.ok) process.exitCode = 1;
      }),
    }).command({ command: 'create', describe: 'Create an OIDC provider configuration: metadata URL, issuer, user claim and field, caching and JTI checks; preview by default',
      discoveryTasks: [{ phrases: ['create oidc provider', 'add oidc provider', 'new oidc provider configuration'], args: ['--name', '<name>', '--metadata-url', '<url>', '--user-claim', 'email', '--user-field', 'email', '--dry-run'], description: 'Preview a new OIDC provider configuration; --yes writes it' }],
      builder: sub => fields(sub, true).epilogue(`${WRITE_NOTE} Check the URL first with jsn oidc check --url.`),
      handler: wrap(async (argv, app) => { app.requireInstance(); done(app, await write(argv, app, {})); }),
    }).command({ command: 'update <provider>', describe: 'Change an OIDC provider configuration\'s fields; preview by default',
      builder: sub => fields(sub.positional('provider', { type: 'string', describe: 'Provider configuration sys_id or name' }), false).epilogue(WRITE_NOTE),
      handler: wrap(async (argv, app) => { app.requireInstance(); done(app, await write(argv, app, { target: argv.provider })); }),
    }),
  };
}
