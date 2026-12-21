import { deferredFamilyDefinition } from '../command-families.js';
import { errUsage } from '../errors.js';
import { basicAuthReport, formatBasicAuthReport, basicAuthReportSummary } from '../basic-auth-report.js';
import { basicAuthStatus, formatBasicAuthStatus } from '../basic-auth-status.js';
import { basicAuthAudit, formatBasicAuthAudit } from '../basic-auth-audit.js';

const formatted = (data, text) => Object.defineProperty(data, '_formatted', { value: text, enumerable: false });

export function basicauthCmd(wrap) {
  return {
    ...deferredFamilyDefinition('basicauth'),
    builder: y => y.strict().middleware(argv => {
      if (argv.subcommand) throw errUsage(`Unknown basicauth subcommand: ${argv.subcommand}`);
    }).command({
      command: 'status',
      describe: 'Say what happens to a Basic Auth call now: the restriction switches, enforcement date and job, exemptions, and each setting against ServiceNow\'s recommended value',
      handler: wrap(async (argv, app) => {
        app.requireInstance();
        const data = await basicAuthStatus(app.sdk);
        formatted(data, formatBasicAuthStatus(data));
        const fixes = data.hardening.filter(row => !row.ok).length;
        app.ok(data, {
          summary: `Basic Auth restriction: ${data.mode}${data.policy.enforcement_date ? ` (enforcement date ${data.policy.enforcement_date} UTC)` : ''}; ${fixes} setting(s) differ from the recommended value`,
          breadcrumbs: [
            { action: 'users', cmd: 'jsn basicauth users', description: 'Recorded accounts and whether enforcement blocks them' },
            { action: 'audit', cmd: 'jsn basicauth audit', description: 'What still uses Basic Auth, and what replaces it' },
          ],
        });
      }),
    }).command({
      command: 'users',
      describe: 'List the accounts recorded using Basic Auth: usage, last seen, decision, roles, MFA, UI sign-in and whether enforcement blocks them',
      builder: sub => sub
        .option('blocked', { type: 'boolean', default: false, describe: 'Only accounts enforcement blocks' })
        .option('limit', { alias: 'l', type: 'number', default: 200, describe: 'Max accounts to show (1-1000)' }),
      handler: wrap(async (argv, app) => {
        app.requireInstance();
        const data = await basicAuthReport(app.sdk, { blocked: argv.blocked === true, limit: argv.limit });
        formatted(data, formatBasicAuthReport(data));
        app.ok(data, {
          summary: basicAuthReportSummary(data),
          breadcrumbs: [{ action: 'audit', cmd: 'jsn basicauth audit', description: 'What still uses Basic Auth, and what replaces it' }],
        });
      }),
    }).command({
      command: 'audit',
      describe: 'Name what still uses Basic Auth, inbound (accounts, refused calls, access policies) and outbound (REST, SOAP, connections, credentials), with what replaces each; secrets are never read',
      builder: sub => sub.option('days', { type: 'number', default: 7, describe: 'Days of refused Basic Auth calls to read from the system log (1-30)' }),
      handler: wrap(async (argv, app) => {
        app.requireInstance();
        const data = await basicAuthAudit(app.sdk, { days: argv.days });
        formatted(data, formatBasicAuthAudit(data));
        const unreadable = data.sources.filter(source => !source.readable).length;
        app.ok(data, {
          summary: `${data.counts.inbound} inbound and ${data.counts.outbound} outbound Basic Auth finding(s)${unreadable ? `; ${unreadable} source(s) not readable` : ''}`,
          breadcrumbs: [{ action: 'status', cmd: 'jsn basicauth status', description: 'Whether enforcement is on and what it lets through' }],
        });
      }),
    }),
  };
}
