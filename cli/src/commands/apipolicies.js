import process from 'node:process';
import { deferredFamilyDefinition } from '../command-families.js';
import { errUsage } from '../errors.js';
import { buildRerunCommand, formatCommandList } from '../helpers.js';
import { auditPolicies, createPolicy, findPolicy, formatAudit, formatPolicies, formatPolicy, formatProfiles, formatWrite, listPolicies, listProfiles, updatePolicy } from '../api-policies.js';

const view = (data, text) => Object.defineProperty(data, '_formatted', { value: text, enumerable: false });

function finish(app, argv, data) {
  if (data.dry_run) {
    data.rerun = buildRerunCommand(argv, { rerun: [...(argv._rawArgs || argv._).filter(token => token !== '--yes'), '--yes'] });
    return app.ok(view(data, formatWrite(data)), { summary: `Preview: would ${data.action} an API access policy; nothing written`, breadcrumbs: [{ action: data.action, cmd: data.rerun, description: 'Write it' }] });
  }
  app.ok(view(data, formatWrite(data)), { summary: data.verified ? `${data.action === 'create' ? 'Created' : 'Updated'} API access policy ${data.sys_id}` : `Wrote API access policy ${data.sys_id}, but it did not read back as sent`,
    breadcrumbs: [{ action: 'show', cmd: `jsn apipolicies show ${data.sys_id}`, description: 'Show it' }] });
  if (!data.verified) process.exitCode = 1;
}

export function apipoliciesCmd(wrap) {
  return {
    ...deferredFamilyDefinition('apipolicies'),
    handler: wrap(async (argv, app) => app.ok({ subcommands: argv.subcommands || [], _formatted: formatCommandList({ title: 'REST API access policies', commands: argv.subcommands || [] }) },
      { summary: 'REST API access policies and inbound auth profiles', breadcrumbs: [{ action: 'audit', cmd: 'jsn apipolicies audit', description: 'Find REST APIs that still accept Basic Auth' }] })),
    builder: y => y
      .epilogue('A REST API access policy (sys_api_access_policy) names the inbound auth profiles a REST API accepts: OAuth access token, ID token, mTLS, API key, HMAC or Basic Auth. An API no active policy covers accepts any authentication the instance allows.')
      .command({ command: 'list', describe: 'List access policies: the API, version, method, resource and tables each covers, and what it accepts',
        builder: p => p.strict().option('active', { type: 'boolean', default: false, describe: 'Only active policies' }),
        handler: wrap(async (argv, app) => {
          app.requireInstance();
          const data = await listPolicies(app.sdk, { active: argv.active === true });
          app.ok(view(data, formatPolicies(data)), { summary: `${data.count} access polic${data.count === 1 ? 'y' : 'ies'}` });
        }) })
      .command({ command: 'show <policy>', describe: 'Show one policy and its auth profiles',
        builder: p => p.strict().positional('policy', { type: 'string', describe: 'Name or sys_id' }),
        handler: wrap(async (argv, app) => {
          app.requireInstance();
          const data = await findPolicy(app.sdk, argv.policy);
          app.ok(view(data, formatPolicy(data)), { summary: `${data.name}: ${data.active ? 'active' : 'inactive'}, accepts ${data.accepts.join(', ') || 'nothing'}` });
        }) })
      .command({ command: 'profiles', describe: 'List inbound auth profiles and what each accepts (basic_auth, access_token, oidc_token, mTLS, api_key, hmac)',
        builder: p => p.strict(),
        handler: wrap(async (argv, app) => {
          app.requireInstance();
          const data = await listProfiles(app.sdk);
          app.ok(view(data, formatProfiles(data)), { summary: `${data.count} inbound auth profile(s)` });
        }) })
      .command({ command: 'audit', describe: 'Find REST APIs that still accept Basic Auth: no active policy covers them, or a policy maps a Basic Auth profile',
        builder: p => p.strict()
          .option('namespace', { type: 'string', describe: 'Only APIs in this namespace (for example now)' })
          .option('limit', { type: 'number', default: 100, describe: 'APIs to list' }),
        handler: wrap(async (argv, app) => {
          app.requireInstance();
          if (!Number.isSafeInteger(argv.limit) || argv.limit < 1 || argv.limit > 1000) throw errUsage('--limit must be an integer from 1 to 1000.');
          const data = await auditPolicies(app.sdk, { namespace: argv.namespace, limit: argv.limit });
          app.ok(view(data, formatAudit(data)), { summary: `${data.count} policy finding(s); ${data.open_count} of ${data.apis_read} APIs not covered by an active policy` });
        }) })
      .command({ command: 'create', describe: 'Create an access policy for one REST API, or a Global one, and map its auth profiles (preview unless --yes)',
        builder: p => p.strict()
          .option('name', { type: 'string', demandOption: true, describe: 'Policy name' })
          .option('api', { type: 'string', describe: 'REST API name or path, as jsn scrapi search shows it (for example "Table API" or now/table)' })
          .option('version', { type: 'string', describe: 'One version (for example v1 or latest); all versions when left out' })
          .option('method', { type: 'string', describe: 'One HTTP method; all methods when left out' })
          .option('resource', { type: 'string', describe: 'One resource route (for example /now/table/{tableName}); all resources when left out' })
          .option('tables', { type: 'string', describe: 'Table API only: comma-separated tables; all tables when left out' })
          .option('global', { type: 'boolean', default: false, describe: 'Apply to every REST API; API key and HMAC profiles are refused here' })
          .option('profiles', { type: 'string', demandOption: true, describe: 'Comma-separated inbound auth profile names or sys_ids (jsn apipolicies profiles)' })
          .option('yes', { type: 'boolean', default: false, describe: 'Write it; without --yes jsn previews' })
          .epilogue('Example: jsn apipolicies create --name "Locations by OAuth or key" --api "Table API" --method GET --resource "/now/table/{tableName}" --tables cmn_location --profiles "OAuth token,Acme API key" --expect-scope global --expect-update-set "Auth hardening" --yes'),
        handler: wrap(async (argv, app) => {
          app.requireInstance();
          finish(app, argv, await createPolicy(app.sdk, { name: argv.name, api: argv.api, version: argv.version, method: argv.method, resource: argv.resource, tables: argv.tables, global: argv.global === true, profiles: argv.profiles }, { yes: argv.yes === true }));
        }) })
      .command({ command: 'update <policy>', describe: 'Turn a policy on or off, or set its auth profiles (preview unless --yes)',
        builder: p => p.strict().positional('policy', { type: 'string', describe: 'Name or sys_id' })
          .option('active', { type: 'boolean', describe: 'Turn it on (--active) or off (--no-active)' })
          .option('profiles', { type: 'string', describe: 'The full comma-separated list of profiles it should accept; others are unmapped' })
          .option('yes', { type: 'boolean', default: false, describe: 'Write it; without --yes jsn previews' }),
        handler: wrap(async (argv, app) => {
          app.requireInstance();
          finish(app, argv, await updatePolicy(app.sdk, argv.policy, { active: argv.active, profiles: argv.profiles }, { yes: argv.yes === true }));
        }) }),
  };
}
