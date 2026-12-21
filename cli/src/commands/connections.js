import { deferredFamilyDefinition } from '../command-families.js';
import { errUsage } from '../errors.js';
import process from 'node:process';
import { buildRerunCommand } from '../helpers.js';
import { listConnections, showConnection, formatConnections } from '../connections.js';
import { createOAuthCredential, formatPlan, formatWrite, planBasic, repoint } from '../connections-oauth.js';

const view = (data, text) => Object.defineProperty(data, '_formatted', { value: text, enumerable: false });
function finish(app, argv, data) {
  if (data.dry_run) {
    data.rerun = buildRerunCommand(argv, { rerun: [...(argv._rawArgs || argv._).filter(token => token !== '--yes'), '--yes'] });
    return app.ok(view(data, formatWrite(data)), { summary: `Preview: would ${data.action === 'create' ? 'create an OAuth 2.0 credential' : `repoint ${data.target.name}`}; nothing written`, breadcrumbs: [{ action: data.action, cmd: data.rerun, description: 'Write it' }] });
  }
  app.ok(view(data, formatWrite(data)), { summary: data.verified ? (data.action === 'create' ? `Created OAuth 2.0 credential ${data.name}` : `Repointed ${data.target.name}`) : 'Wrote, but it did not read back as sent',
    breadcrumbs: data.rollback ? [{ action: 'rollback', cmd: `${data.rollback} --yes`, description: 'Put the old credential back' }] : [] });
  if (!data.verified) process.exitCode = 1;
}

export function connectionsCmd(wrap) {
  const credential = c => c.credential ? `${c.credential.name}${c.credential.type ? ` (${c.credential.type})` : ''}` : 'no credential';
  return {
    ...deferredFamilyDefinition('connections'),
    builder: y => y.strict().middleware(argv => {
      if (argv.subcommand) throw errUsage(`Unknown connections subcommand: ${argv.subcommand}`);
    }).command({ command: 'list', describe: 'List HTTP connections with their alias, URL, and credential name and type',
      builder: sub => sub.option('limit', { type: 'number', default: 50, describe: 'Page size (1–200)' })
        .option('offset', { type: 'number', default: 0, describe: 'Nonnegative page offset' }),
      handler: wrap(async (argv, app) => {
        app.requireInstance();
        const data = await listConnections(app.sdk, { limit: argv.limit, offset: argv.offset });
        Object.defineProperty(data, '_formatted', { value: formatConnections(data, 'list'), enumerable: false });
        app.ok(data, { summary: `${data.count} HTTP connection(s)${data.pagination.has_more ? ', more available' : ''}` });
      }),
    }).command({ command: 'show <connection>', describe: 'Show one HTTP connection\'s alias, credential and, for OAuth, its profile and application registry',
      builder: sub => sub.positional('connection', { type: 'string', describe: 'Connection name or 32-character sys_id' }),
      handler: wrap(async (argv, app) => {
        app.requireInstance();
        const data = await showConnection(app.sdk, argv.connection);
        Object.defineProperty(data, '_formatted', { value: formatConnections(data, 'show'), enumerable: false });
        app.ok(data, { summary: `${data.name} uses ${credential(data)}` });
      }),
    }).command({ command: 'plan', describe: 'List outbound HTTP connections, REST messages and functions still on Basic Auth, and what an OAuth 2.0 credential for each needs',
      builder: sub => sub,
      handler: wrap(async (argv, app) => {
        app.requireInstance();
        const data = await planBasic(app.sdk);
        app.ok(view(data, formatPlan(data)), { summary: `${data.count} outbound item(s) on Basic Auth${data.complete ? '' : ', not every row read'}` });
      }),
    }).command({ command: 'oauth-credential', describe: 'Create an OAuth provider registry, its profile and an OAuth 2.0 credential for a remote system (client credentials; preview unless --yes)',
      builder: sub => sub
        .option('name', { type: 'string', demandOption: true, describe: 'Name for the registry and the credential' })
        .option('client-id', { type: 'string', demandOption: true, describe: 'The client ID the remote system issued' })
        .option('client-secret-file', { type: 'string', demandOption: true, describe: 'A file holding the client secret the remote system issued; jsn reads it and never prints it' })
        .option('token-url', { type: 'string', demandOption: true, describe: "The remote system's https token endpoint" })
        .option('yes', { type: 'boolean', default: false, describe: 'Write it; without --yes jsn previews' })
        .epilogue('A registry is an application file, so the write needs --expect-scope and --expect-update-set.\nExample: jsn connections oauth-credential --name "Acme API" --client-id abc123 --client-secret-file ./acme.secret --token-url https://auth.acme.example/oauth/token --expect-scope global --expect-update-set "Auth hardening" --yes'),
      handler: wrap(async (argv, app) => {
        app.requireInstance();
        finish(app, argv, await createOAuthCredential(app.sdk, { name: argv.name, clientId: argv.clientId, clientSecretFile: argv.clientSecretFile, tokenUrl: argv.tokenUrl }, { yes: argv.yes === true }));
      }),
    }).command({ command: 'repoint', describe: 'Point an HTTP connection, REST message or function at an OAuth credential or profile (or back at Basic); previews unless --yes and prints the rollback',
      builder: sub => sub
        .option('connection', { type: 'string', describe: 'HTTP connection name or sys_id: --oauth names an OAuth 2.0 credential, --basic a Basic Auth credential' })
        .option('rest-message', { type: 'string', describe: 'REST message name or sys_id: --oauth names an OAuth profile, --basic a Basic Auth profile' })
        .option('function', { type: 'string', describe: 'With --rest-message: one of its functions (HTTP methods) instead of the message' })
        .option('oauth', { type: 'string', describe: 'The OAuth 2.0 credential (connection) or OAuth profile (REST message) to use' })
        .option('basic', { type: 'string', describe: 'The Basic Auth credential or profile to use, to roll back' })
        .option('yes', { type: 'boolean', default: false, describe: 'Write it; without --yes jsn previews' })
        .epilogue('The old credential or profile is kept, so the rollback is one command.\nExample: jsn connections repoint --rest-message "Acme orders" --oauth "Acme API default_profile" --expect-scope global --expect-update-set "Auth hardening" --yes'),
      handler: wrap(async (argv, app) => {
        app.requireInstance();
        finish(app, argv, await repoint(app.sdk, { connection: argv.connection, restMessage: argv.restMessage, function: argv.function, oauth: argv.oauth, basic: argv.basic }, { yes: argv.yes === true }));
      }),
    }),
  };
}
