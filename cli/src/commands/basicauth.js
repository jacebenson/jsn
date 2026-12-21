import { deferredFamilyDefinition } from '../command-families.js';
import { errUsage } from '../errors.js';
import { basicAuthReport, formatBasicAuthReport, basicAuthReportSummary } from '../basic-auth-report.js';
import { basicAuthStatus, formatBasicAuthStatus } from '../basic-auth-status.js';
import { basicAuthAudit, formatBasicAuthAudit } from '../basic-auth-audit.js';
import { decideBasicAuth, formatDecide, setBasicAuth, formatSet, DECISIONS, SETTINGS } from '../basic-auth-decide.js';
import { buildRerunCommand } from '../helpers.js';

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
    }).command({
      command: 'decide <user> <decision>',
      describe: 'Give a recorded account its Basic Auth decision and carry it out, as Execute decision does; previews without --yes',
      builder: sub => sub
        .positional('user', { type: 'string', describe: 'User name or sys_id of an account with a Basic Auth exception row' })
        .positional('decision', { type: 'string', choices: Object.keys(DECISIONS), describe: 'maintain (grant snc_basic_auth_api_access), revoke (no role; blocked once enforced), wsao (web service access only; no UI sign-in), default (the default decision)' })
        .option('yes', { type: 'boolean', default: false, describe: 'Write the change; without it, show what would change' })
        .epilogue('Writes what Execute decision on a Basic Auth User Exceptions row writes: the decision, then the role grant or the web service access only change, then action_taken, and reads all of it back. '
          + 'Revoke removes no role, as on the page; the preview says when the account would still pass. Refuses the account this profile signs in as, an account with no exception row, and a row whose decision was already carried out, which the platform locks. '
          + 'The pages need security_admin: add --elevate security_admin once your user approves it.'),
      handler: wrap(async (argv, app) => {
        app.requireInstance();
        const data = await decideBasicAuth(app.sdk, argv.user, argv.decision, { yes: argv.yes });
        if (data.rerun) data.rerun = buildRerunCommand(argv, { rerun: data.rerun });
        formatted(data, formatDecide(data));
        app.ok(data, { summary: data.dry_run
          ? `Dry run: would decide ${argv.decision} for ${data.user.user_name} in ${data.steps.length} write(s); nothing written`
          : `Decided ${argv.decision} for ${data.user.user_name}; Basic Auth ${data.verdict_after.verdict} once enforced` });
      }),
    }).command({
      command: 'set <setting> <value>',
      describe: 'Change one Basic Auth restriction setting, checked first and read back; previews without --yes',
      builder: sub => sub
        .positional('setting', { type: 'string', choices: Object.keys(SETTINGS), describe: 'The setting to change' })
        .positional('value', { type: 'string', describe: 'true or false; maintain, revoke or wsao for default-decision; role names or users, comma-separated; or a UTC "YYYY-MM-DD HH:mm:ss" for enforcement-date' })
        .option('yes', { type: 'boolean', default: false, describe: 'Write the change; without it, show what would change' })
        .epilogue('allowed-users takes user names or sys_ids and stores sys_ids, which is what the gate compares. A new enforcement-date turns enforcement off until then and reschedules the enforcement job; jsn checks the job afterwards. '
          + 'restriction.enforce itself is read-only on the platform. The properties need security_admin (--elevate security_admin), and a property change is captured in the current update set.'),
      handler: wrap(async (argv, app) => {
        app.requireInstance();
        const data = await setBasicAuth(app.sdk, argv.setting, String(argv.value), { yes: argv.yes });
        const intent = [['--expect-scope', argv.expectScope], ['--expect-update-set', argv.expectUpdateSet]].flatMap(([flag, value]) => !value ? [] : String(value).startsWith('-') ? [`${flag}=${value}`] : [flag, value]);
        if (data.rerun) data.rerun = buildRerunCommand(argv, { rerun: [...data.rerun.slice(0, -1), ...intent, '--yes'] });
        formatted(data, formatSet(data));
        app.ok(data, { summary: !data.changed ? `${data.property} is already ${JSON.stringify(data.to)}; nothing written`
          : data.dry_run ? `Dry run: would set ${data.property} to ${JSON.stringify(data.to)}; nothing written` : `Set ${data.property} to ${JSON.stringify(data.to)}` });
      }),
    }),
  };
}
