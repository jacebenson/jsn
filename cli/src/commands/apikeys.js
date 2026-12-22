import process from 'node:process';
import { deferredFamilyDefinition } from '../command-families.js';
import { buildRerunCommand, formatCommandList } from '../helpers.js';
import { secretFileProtection } from '../secret-file.js';
import { LIST_LIMIT, createHmacConfig, createHmacSecret, createKey, formatHmac, formatKeys, formatWrite, listHmac, listKeys, revokeKey } from '../api-keys.js';

const view = (data, text) => Object.defineProperty(data, '_formatted', { value: text, enumerable: false });
const WHAT = { api_key: 'API key', hmac_config: 'HMAC configuration', hmac_secret: 'HMAC shared secret' };

function finish(app, argv, data) {
  const what = WHAT[data.kind];
  if (data.dry_run) {
    data.rerun = buildRerunCommand(argv, { rerun: [...(argv._rawArgs || argv._).filter(token => token !== '--yes'), '--yes'] });
    return app.ok(view(data, formatWrite(data)), { summary: `Preview: would ${data.action} an ${what}; nothing written`, breadcrumbs: [{ action: data.action, cmd: data.rerun, description: 'Write it' }] });
  }
  app.ok(view(data, formatWrite(data)), { summary: data.verified ? `${data.action === 'revoke' ? 'Revoked' : 'Created'} ${what} ${data.sys_id}` : `Wrote ${what} ${data.sys_id}, but it did not read back as sent`,
    breadcrumbs: [{ action: 'list', cmd: data.kind === 'api_key' ? 'jsn apikeys list' : 'jsn apikeys hmac list', description: 'List them' }] });
  if (!data.verified) process.exitCode = 1;
}

const limit = p => p.option('limit', { type: 'number', default: 50, describe: `Rows to read (1-${LIST_LIMIT})` }).option('user', { type: 'string', describe: 'Only this user (user name or sys_id)' });
const expires = p => p.option('expires', { type: 'string', describe: 'When it stops working: +<days>d, or a UTC date "YYYY-MM-DD" or "YYYY-MM-DD HH:MM:SS"' });

export function apikeysCmd(wrap) {
  return {
    ...deferredFamilyDefinition('apikeys'),
    handler: wrap(async (argv, app) => app.ok({ subcommands: argv.subcommands || [], _formatted: formatCommandList({ title: 'REST API keys and HMAC', commands: argv.subcommands || [] }) },
      { summary: 'Inbound REST API keys and HMAC credentials', breadcrumbs: [{ action: 'list', cmd: 'jsn apikeys list', description: 'List API keys' }] })),
    builder: y => y
      .epilogue('Inbound REST API keys (api_key) and HMAC (hmac_config, hmac_secret), the shared-secret replacements for Basic Auth. Tokens and shared secrets are never read. An API access policy decides which APIs accept them: see jsn apipolicies.')
      .command({ command: 'list', describe: 'List API keys with their user, expiry and auth scopes; tokens are never read',
        builder: p => limit(p.strict()).option('active', { type: 'boolean', default: false, describe: 'Only active keys' }).epilogue('Example: jsn apikeys list --user svc.integration --active'),
        handler: wrap(async (argv, app) => {
          app.requireInstance();
          const data = await listKeys(app.sdk, { user: argv.user, active: argv.active === true, limit: argv.limit });
          app.ok(view(data, formatKeys(data)), { summary: `${data.count} API key(s)${data.has_more ? ', more available' : ''}` });
        }) })
      .command({ command: 'create', describe: 'Create an API key for a user (preview unless --yes); the platform makes the token, and jsn names the form that shows it',
        builder: p => expires(p.strict())
          .option('name', { type: 'string', demandOption: true, describe: 'Key name' })
          .option('user', { type: 'string', demandOption: true, describe: 'The user the key authenticates as (user name or sys_id); an integration user with web service access only is best' })
          .option('auth-scopes', { type: 'string', describe: 'Comma-separated auth scope names that limit what the key can reach' })
          .option('description', { type: 'string', describe: 'Description' })
          .option('yes', { type: 'boolean', default: false, describe: 'Write it; without --yes jsn previews' })
          .epilogue('The platform makes the token on insert. jsn never reads it: open the link jsn prints to copy it from the key\'s form.\nExample: jsn apikeys create --name "Acme sync" --user svc.acme --expires +90d --yes'),
        handler: wrap(async (argv, app) => {
          app.requireInstance();
          finish(app, argv, await createKey(app.sdk, { name: argv.name, user: argv.user, expires: argv.expires, authScopes: argv.authScopes, description: argv.description }, { yes: argv.yes === true }));
        }) })
      .command({ command: 'revoke <key>', describe: 'Make an API key inactive so it stops authenticating (preview unless --yes)',
        builder: p => p.strict().positional('key', { type: 'string', describe: 'Key name or sys_id' }).option('yes', { type: 'boolean', default: false, describe: 'Write it; without --yes jsn previews' }),
        handler: wrap(async (argv, app) => {
          app.requireInstance();
          finish(app, argv, await revokeKey(app.sdk, argv.key, { yes: argv.yes === true }));
        }) })
      .command({ command: 'hmac', describe: `HMAC: list configurations and shared secrets, create a configuration, or create a shared secret written to a new file (${secretFileProtection()})`,
        builder: h => h
          .command({ command: 'list', describe: 'List HMAC configurations and shared secrets; secrets are never read',
            builder: p => limit(p.strict()),
            handler: wrap(async (argv, app) => {
              app.requireInstance();
              const data = await listHmac(app.sdk, { user: argv.user, limit: argv.limit });
              app.ok(view(data, formatHmac(data)), { summary: `${data.configs.length} HMAC configuration(s), ${data.count} shared secret(s)` });
            }) })
          .command({ command: 'config', describe: 'Create an HMAC configuration (preview unless --yes); it is an application file, so it needs --expect-scope and --expect-update-set',
            builder: p => p.strict()
              .option('name', { type: 'string', demandOption: true, describe: 'Configuration name' })
              .option('algorithm', { type: 'string', choices: ['sha256', 'sha384', 'sha512'], default: 'sha256', describe: 'Hash algorithm' })
              .option('description', { type: 'string', describe: 'Description' })
              .option('yes', { type: 'boolean', default: false, describe: 'Write it; without --yes jsn previews' })
              .epilogue('Example: jsn apikeys hmac config --name "Acme HMAC" --algorithm sha256 --expect-scope global --expect-update-set "Auth hardening" --yes'),
            handler: wrap(async (argv, app) => {
              app.requireInstance();
              finish(app, argv, await createHmacConfig(app.sdk, { name: argv.name, algorithm: argv.algorithm, description: argv.description }, { yes: argv.yes === true }));
            }) })
          .command({ command: 'secret', describe: `Create a shared secret for a user (preview unless --yes); jsn makes it and writes it only to a new file (${secretFileProtection()})`,
            builder: p => expires(p.strict())
              .option('name', { type: 'string', demandOption: true, describe: 'Name; the key ID is derived from it' })
              .option('user', { type: 'string', demandOption: true, describe: 'The user it authenticates as (user name or sys_id)' })
              .option('secret-file', { type: 'string', describe: `A new file jsn writes the shared secret to (${secretFileProtection()})` })
              .option('description', { type: 'string', describe: 'Description' })
              .option('yes', { type: 'boolean', default: false, describe: 'Write it; without --yes jsn previews' })
              .epilogue('Example: jsn apikeys hmac secret --name acme --user svc.acme --secret-file ./acme.hmac --expires +90d --yes'),
            handler: wrap(async (argv, app) => {
              app.requireInstance();
              finish(app, argv, await createHmacSecret(app.sdk, { name: argv.name, user: argv.user, expires: argv.expires, description: argv.description, secretFile: argv.secretFile }, { yes: argv.yes === true }));
            }) })
          .demandCommand(1, 'Name an hmac subcommand: list, config or secret.'),
        handler: () => {} }),
  };
}
