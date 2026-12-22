import process from 'node:process';
import { deferredFamilyDefinition } from '../command-families.js';
import { buildRerunCommand, formatCommandList } from '../helpers.js';
import { CC_PROPERTY, DEFAULT_MAX_REFRESH_DAYS, LIST_LIMIT, auditRegistries, formatAudit, formatList, formatShow, listRegistries, showRegistry } from '../oauth-clients.js';
import { createClient, formatWrite, updateClient } from '../oauth-clients-write.js';
import { secretFileProtection } from '../secret-file.js';

const view = (data, text) => Object.defineProperty(data, '_formatted', { value: text, enumerable: false });
const GUARD = 'A registry is an application file: a write is captured in the selected update set, so it needs --expect-scope and --expect-update-set like any customization.';

function finish(app, argv, data) {
  if (data.dry_run) {
    data.rerun = buildRerunCommand(argv, { rerun: [...(argv._rawArgs || argv._).filter(token => token !== '--yes'), '--yes'] });
    return app.ok(view(data, formatWrite(data)), { summary: `Preview: would ${data.action} an OAuth client; nothing written`, breadcrumbs: [{ action: data.action, cmd: data.rerun, description: 'Write it' }] });
  }
  app.ok(view(data, formatWrite(data)), { summary: data.verified ? `${data.action === 'create' ? 'Created' : 'Updated'} OAuth client ${data.sys_id}` : `Wrote OAuth client ${data.sys_id}, but it did not read back as sent`,
    breadcrumbs: [{ action: 'show', cmd: `jsn oauthclients show ${data.sys_id}`, description: 'Show it' }] });
  if (!data.verified) process.exitCode = 1;
}

const lifespans = y => y
  .option('access-lifespan', { type: 'number', describe: 'Access token lifespan in seconds (the platform default is 1800)' })
  .option('refresh-lifespan', { type: 'number', describe: 'Refresh token lifespan in seconds (the platform default is 8640000, 100 days)' })
  .option('scope-restriction', { type: 'string', choices: ['restricted', 'unrestricted', 'useraccount'], describe: 'restricted: only APIs in its auth scopes; unrestricted: any API its user can reach; useraccount: every REST API' });

export function oauthclientsCmd(wrap) {
  return {
    ...deferredFamilyDefinition('oauthclients'),
    handler: wrap(async (argv, app) => app.ok({ subcommands: argv.subcommands || [], _formatted: formatCommandList({ title: 'Application registries', commands: argv.subcommands || [] }) },
      { summary: 'Inbound OAuth clients and other application registries', breadcrumbs: [{ action: 'list', cmd: 'jsn oauthclients list --type client', description: 'List inbound OAuth clients' }] })),
    builder: y => y
      .epilogue('Application registries (oauth_entity): inbound OAuth clients, outbound OAuth providers and OIDC providers. Client secrets and tokens are never read; tokens are only counted.')
      .command({ command: 'list', describe: 'List registries with their type, client ID, grant, token lifespans, scope restriction, auth scopes and user',
        builder: p => p.strict()
          .option('type', { type: 'string', choices: ['client', 'provider', 'oidc', 'all'], default: 'all', describe: 'client: inbound OAuth clients; provider: outbound OAuth providers; oidc: OIDC providers' })
          .option('active', { type: 'boolean', default: false, describe: 'Only active registries' })
          .option('limit', { type: 'number', default: 50, describe: `Page size (1-${LIST_LIMIT})` })
          .option('offset', { type: 'number', default: 0, describe: 'Nonnegative page offset' })
          .epilogue('Example: jsn oauthclients list --type client --active'),
        handler: wrap(async (argv, app) => {
          app.requireInstance();
          const data = await listRegistries(app.sdk, { type: argv.type, active: argv.active === true, limit: argv.limit, offset: argv.offset });
          app.ok(view(data, formatList(data)), { summary: `${data.count} registr${data.count === 1 ? 'y' : 'ies'}${data.pagination.has_more ? ', more available' : ''}` });
        }) })
      .command({ command: 'show <registry>', describe: 'Show one registry: redirect URLs, lifespans, scopes, profiles, what uses it and how many unexpired tokens it has',
        builder: p => p.strict().positional('registry', { type: 'string', describe: 'Name, sys_id or client ID' }),
        handler: wrap(async (argv, app) => {
          app.requireInstance();
          const data = await showRegistry(app.sdk, argv.registry);
          app.ok(view(data, formatShow(data)), { summary: `${data.kind} ${data.name}: ${data.active ? 'active' : 'inactive'}, ${data.used_by.length} user(s), ${data.live_tokens} unexpired token(s)` });
        }) })
      .command({ command: 'audit', describe: 'Find clients whose refresh tokens last too long or never expire, clients with no scope restriction, and inactive registries still in use',
        builder: p => p.strict().option('max-refresh-days', { type: 'number', default: DEFAULT_MAX_REFRESH_DAYS, describe: 'Flag active clients whose refresh tokens last longer than this' })
          .epilogue('Checks: never_expiring_refresh (Extend Refresh Token Expiry on), long_refresh, no_scope_restriction (broadly scoped, or the useraccount auth scope), inactive_referenced (an inactive registry still named by an auth profile, OAuth credential or REST message, or holding unexpired tokens).\nExample: jsn oauthclients audit --max-refresh-days 30'),
        handler: wrap(async (argv, app) => {
          app.requireInstance();
          const data = await auditRegistries(app.sdk, { maxRefreshDays: argv.maxRefreshDays });
          app.ok(view(data, formatAudit(data)), { summary: `${data.count} finding(s)${data.complete ? '' : ', not every registry read'}` });
        }) })
      .command({ command: 'create', describe: `Create an inbound OAuth client for an integration (preview unless --yes); jsn writes its secret to a new file (${secretFileProtection()})`,
        builder: p => lifespans(p.strict())
          .option('name', { type: 'string', demandOption: true, describe: 'Registry name' })
          .option('grant', { type: 'string', choices: ['client_credentials', 'authorization_code'], default: 'client_credentials', describe: 'How the integration gets tokens' })
          .option('user', { type: 'string', describe: 'Integration user name or sys_id the tokens act as (client credentials)' })
          .option('redirect-url', { type: 'string', describe: 'https redirect URLs, comma-separated (authorization code)' })
          .option('auth-scopes', { type: 'string', describe: 'Auth scope names, comma-separated; sets the scope restriction to restricted unless --scope-restriction says otherwise' })
          .option('comments', { type: 'string', describe: 'Comments on the registry' })
          .option('secret-file', { type: 'string', describe: `New file jsn writes the client secret to (${secretFileProtection()}); required` })
          .option('yes', { type: 'boolean', default: false, describe: 'Create it; without --yes, preview only' })
          .epilogue([GUARD, `jsn makes a 43-character secret, writes it only to --secret-file and sends it in the request body; it is never printed. The insert asks for sys_id and client ID back, and the registry is read back after. Client credentials also needs ${CC_PROPERTY} set to true; the preview says when it is not.`,
            'Example: jsn oauthclients create --name "Acme sync" --user acme.integration --auth-scopes acme_api --access-lifespan 900 --refresh-lifespan 0 --secret-file ./acme.secret --expect-scope global --expect-update-set "My set" --yes'].join('\n')),
        handler: wrap(async (argv, app) => {
          app.requireInstance();
          finish(app, argv, await createClient(app.sdk, { name: argv.name, grant: argv.grant, user: argv.user, redirectUrl: argv.redirectUrl, accessLifespan: argv.accessLifespan, refreshLifespan: argv.refreshLifespan,
            authScopes: argv.authScopes, restriction: argv.scopeRestriction, comments: argv.comments, secretFile: argv.secretFile }, { yes: argv.yes === true }));
        }) })
      .command({ command: 'update <registry>', describe: 'Change a registry\'s token lifespans, auth scopes, scope restriction or active flag (preview unless --yes)',
        builder: p => lifespans(p.strict().positional('registry', { type: 'string', describe: 'Name, sys_id or client ID' }))
          .option('active', { type: 'boolean', describe: 'Turn it on (--active) or off (--no-active)' })
          .option('auth-scopes', { type: 'string', describe: 'Auth scope names, comma-separated; replaces the list; none removes them all' })
          .option('yes', { type: 'boolean', default: false, describe: 'Write it; without --yes, preview only' })
          .epilogue([GUARD, 'Only the flags given change. jsn refuses to change the registry it signs in with.', 'Example: jsn oauthclients update "Acme sync" --refresh-lifespan 2592000 --auth-scopes acme_api --expect-scope global --expect-update-set "My set" --yes'].join('\n')),
        handler: wrap(async (argv, app) => {
          app.requireInstance();
          finish(app, argv, await updateClient(app.sdk, argv.registry, { accessLifespan: argv.accessLifespan, refreshLifespan: argv.refreshLifespan, active: argv.active, authScopes: argv.authScopes, restriction: argv.scopeRestriction }, { yes: argv.yes === true }));
        }) }),
  };
}
