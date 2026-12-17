import { deferredFamilyDefinition } from '../command-families.js';
import { errUsage } from '../errors.js';
import { buildRerunCommand, quoteShellArg } from '../helpers.js';
import { listReports, showReport, formatReports } from '../reports.js';
import { AGGREGATES, TYPES, planReport, planUpdate, writeReport } from '../reports-write.js';

const VISIBLE = { me: 'you only', everyone: 'everyone', groups_and_users: 'the groups and users given' };
const FLAGS = [['title', 'title'], ['table', 'table'], ['type', 'type'], ['filter', 'filter'], ['group-by', 'groupBy'], ['aggregate', 'aggregate'], ['field', 'field'], ['visible-to', 'visibleTo'], ['roles', 'roles'], ['groups', 'groups'], ['users', 'users']];
const UPDATE_FLAGS = FLAGS.filter(([flag]) => flag !== 'table');
const describeChanges = plan => [...Object.entries(plan.changes).map(([name, c]) => `${name} ${c.from === '' ? '(empty)' : c.from} -> ${c.to === '' ? '(empty)' : c.to}`),
  ...plan.share_changes.add.map(([, who]) => `share with ${who.name}`), ...(plan.share_changes.remove.length ? [`remove ${plan.share_changes.remove.length} other share row(s)`] : [])].join('; ');
const describeWrite = (plan) => {
  const w = plan.write, shared = [...plan.shares.groups, ...plan.shares.users].map(who => who.name);
  return `${w.type} report "${w.title}" on ${w.table}, ${w.aggregate === 'COUNT' ? 'count' : `${w.aggregate.toLowerCase()} of ${w.sumfield}`}${w.field ? ` by ${w.field}` : ''}; visible to ${VISIBLE[plan.visible_to]}${w.roles ? ` with a role in ${w.roles}` : ''}${shared.length ? ` (${shared.join(', ')})` : ''}`;
};
// --visible-to beside --groups or --users is refused; the hint is the caller's own command without --visible-to.
const shareHint = argv => error => {
  if (error?.drop === 'visible-to' && argv._rawArgs) {
    const tokens = [], raw = argv._rawArgs.map(String);
    for (let i = 0; i < raw.length; i++) {
      if (!/^-+visible-to(=|$)/.test(raw[i])) tokens.push(raw[i]);
      else if (!raw[i].includes('=')) i++;
    }
    error.hint = `To share it with only them, run: ${buildRerunCommand(argv, { rerun: tokens })}`;
  }
  throw error;
};

export function reportsCmd(wrap) {
  const respond = (app, data, mode, summary) => {
    Object.defineProperty(data, '_formatted', { value: formatReports(data, mode), enumerable: false });
    app.ok(data, { summary });
  };
  return {
    ...deferredFamilyDefinition('reports'),
    builder: y => y.strict().middleware(argv => {
      if (argv.subcommand) throw errUsage(`Unknown reports subcommand: ${argv.subcommand}`);
    }).command({ command: 'list', describe: 'List reports with their table, type, group-by, aggregate, who can see them and scope',
      builder: sub => sub.option('table', { type: 'string', describe: 'Only reports on this table, e.g. incident' })
        .option('type', { type: 'string', describe: 'Only this report type value, e.g. bar, pie, list, single_score' })
        .option('owner', { type: 'string', describe: 'Only reports created by this user name (sys_created_by)' })
        .option('scope', { type: 'string', describe: 'Only reports in this application scope, e.g. global' })
        .option('limit', { type: 'number', default: 50, describe: 'Page size (1–200)' })
        .option('offset', { type: 'number', default: 0, describe: 'Nonnegative page offset' }),
      handler: wrap(async (argv, app) => {
        app.requireInstance();
        const data = await listReports(app.sdk, { table: argv.table, type: argv.type, owner: argv.owner, scope: argv.scope, limit: argv.limit, offset: argv.offset });
        respond(app, data, 'list', `${data.count} report(s)${data.pagination.has_more ? ', more available' : ''}`);
      }),
    }).command({ command: 'create', describe: 'Create a bar, pie, donut, list or single score report (preview unless --yes)',
      builder: sub => sub.option('title', { type: 'string', demandOption: true, describe: 'Report title; must not be in use' })
        .option('table', { type: 'string', demandOption: true, describe: 'Table the report reads, e.g. incident' })
        .option('type', { type: 'string', demandOption: true, describe: `Report type: ${TYPES.join(', ')}` })
        .option('filter', { type: 'string', describe: 'Encoded query the rows must match, e.g. active=true^priority=1' })
        .option('group-by', { type: 'string', describe: 'Field whose values become the bars or slices; required for charts' })
        .option('aggregate', { type: 'string', choices: Object.keys(AGGREGATES), describe: 'What each group shows (default count)' })
        .option('field', { type: 'string', describe: 'Field to aggregate, with --aggregate other than count' })
        .option('visible-to', { type: 'string', choices: ['me', 'everyone'], describe: 'Who can see it (default me); leave it out with --groups or --users' })
        .option('roles', { type: 'string', describe: 'With --visible-to everyone: comma-separated roles, one of which a user needs' })
        .option('groups', { type: 'string', describe: 'Share with these comma-separated group names or sys_ids' })
        .option('users', { type: 'string', describe: 'Share with these comma-separated user names or sys_ids' })
        .option('yes', { type: 'boolean', default: false, describe: 'Write the report; without it, preview only' })
        .epilogue([
          'Writes sys_report, and one sys_report_users_groups row per group or user. Needs a write-enabled profile and a capture context (scope and update set); a read-only profile refuses it, preview included.',
          'The title, table, fields, filter, roles, groups and users are all checked before the first write; any failure writes nothing. The preview and the result say how many rows the filter matches now.',
          'Every row is read back; an unverified write exits 1.',
          'Examples, a report only you can see, then one only the Service Desk group can see (--groups and --users take no --visible-to):',
          '  jsn reports create --title "Open P1 by group" --table incident --type bar --filter "active=true^priority=1" --group-by assignment_group --yes',
          '  jsn reports create --title "Open P1 for the desk" --table incident --type list --filter "active=true^priority=1" --groups "Service Desk" --yes',
        ].join('\n')),
      handler: wrap(async (argv, app) => {
        app.requireInstance();
        const plan = await planReport(app, Object.fromEntries(FLAGS.map(([flag, key]) => [key, argv[flag]]))).catch(shareHint(argv));
        const update_set = app.mutationContext?.update_set ? { name: app.mutationContext.update_set.name, sys_id: app.mutationContext.update_set.sys_id } : null;
        const rows = `its filter matches ${plan.matches} ${plan.write.table} row(s) now`;
        if (!argv.yes) {
          const ctxFlags = ['profile', 'instance', 'expect-scope', 'expect-update-set'].filter(flag => argv[flag] !== undefined).flatMap(flag => [`--${flag}`, quoteShellArg(String(argv[flag]))]);
          const rerun = ['jsn', ...ctxFlags, 'reports', 'create', ...FLAGS.filter(([flag]) => argv[flag] !== undefined).flatMap(([flag]) => [`--${flag}`, quoteShellArg(String(argv[flag]))]), '--yes'].join(' ');
          const data = { dry_run: true, ...plan, update_set, rerun };
          Object.defineProperty(data, '_formatted', { value: `Preview: would create ${describeWrite(plan)}; ${rows}.\nRerun with --yes to write: ${rerun}`, enumerable: false });
          return app.ok(data, { summary: `Preview: would create ${plan.write.type} report "${plan.write.title}"`, breadcrumbs: [{ action: 'create', cmd: rerun, description: 'Write this report' }] });
        }
        const result = await writeReport(app, plan);
        const data = { ...result, ...plan, update_set };
        Object.defineProperty(data, '_formatted', { value: `Created ${describeWrite(plan)} [${result.sys_id}]; ${rows}${update_set ? `; update set ${update_set.name}` : ''}.`, enumerable: false });
        app.ok(data, { summary: `Created ${plan.write.type} report "${plan.write.title}" (${plan.matches} matching row(s))`,
          breadcrumbs: [{ action: 'show', cmd: `jsn reports show ${result.sys_id}`, description: 'Read the new report back' }] });
      }),
    }).command({ command: 'update <report>', describe: 'Change a report\'s title, type, filter, group-by, aggregate or who can see it (preview unless --yes)',
      builder: sub => sub.positional('report', { type: 'string', describe: 'Report title or 32-character sys_id' })
        .option('title', { type: 'string', describe: 'New title; must not be in use' })
        .option('type', { type: 'string', describe: `New report type: ${TYPES.join(', ')}` })
        .option('filter', { type: 'string', describe: 'New encoded query; "" removes the filter' })
        .option('group-by', { type: 'string', describe: 'New group-by field' })
        .option('aggregate', { type: 'string', choices: Object.keys(AGGREGATES), describe: 'New aggregate' })
        .option('field', { type: 'string', describe: 'New field to aggregate' })
        .option('visible-to', { type: 'string', choices: ['me', 'everyone'], describe: 'Make it visible to you only, or to everyone; leave it out with --groups or --users' })
        .option('roles', { type: 'string', describe: 'With --visible-to everyone: comma-separated roles, one of which a user needs' })
        .option('groups', { type: 'string', describe: 'Share with exactly these comma-separated groups (replaces its share rows)' })
        .option('users', { type: 'string', describe: 'Share with exactly these comma-separated users (replaces its share rows)' })
        .option('yes', { type: 'boolean', default: false, describe: 'Write the change; without it, preview only' })
        .epilogue([
          'The stored report with these options laid over it is checked as a whole, as create checks a new one, before the first write; any failure writes nothing. Only the fields that change are written, and the table never changes.',
          'Without --visible-to, --roles, --groups or --users, who can see the report stays as it is. --groups and --users replace its sys_report_users_groups rows: rows for anyone not named are deleted.',
          'Only bar, horizontal_bar, pie, donut, semi_donut, list and single_score reports can be updated. Every changed row is read back; an unverified write exits 1.',
          'Example: jsn reports update "Open P1 by group" --filter "active=true^priority<=2" --yes',
        ].join('\n')),
      handler: wrap(async (argv, app) => {
        app.requireInstance();
        const plan = await planUpdate(app, argv.report, Object.fromEntries(UPDATE_FLAGS.map(([flag, key]) => [key, argv[flag]]))).catch(shareHint(argv));
        const update_set = app.mutationContext?.update_set ? { name: app.mutationContext.update_set.name, sys_id: app.mutationContext.update_set.sys_id } : null;
        const what = `"${plan.title}" [${plan.sys_id}]: ${describeChanges(plan)}; its filter matches ${plan.matches} row(s) now`;
        if (!argv.yes) {
          const rerun = ['jsn', 'reports', 'update', quoteShellArg(argv.report), ...UPDATE_FLAGS.filter(([flag]) => argv[flag] !== undefined).flatMap(([flag]) => [`--${flag}`, quoteShellArg(String(argv[flag]))]), '--yes'].join(' ');
          const data = { dry_run: true, ...plan, update_set, rerun };
          Object.defineProperty(data, '_formatted', { value: `Preview: would change ${what}.\nRerun with --yes to write: ${rerun}`, enumerable: false });
          return app.ok(data, { summary: `Preview: would change report ${plan.sys_id}`, breadcrumbs: [{ action: 'update', cmd: rerun, description: 'Write this change' }] });
        }
        const result = await writeReport(app, plan);
        const data = { ...result, ...plan, update_set };
        Object.defineProperty(data, '_formatted', { value: `Changed ${what}${update_set ? `; update set ${update_set.name}` : ''}.`, enumerable: false });
        app.ok(data, { summary: `Changed report ${plan.sys_id}: ${Object.keys(plan.changes).join(', ') || 'sharing'}`,
          breadcrumbs: [{ action: 'show', cmd: `jsn reports show ${plan.sys_id}`, description: 'Read the report back' }] });
      }),
    }).command({ command: 'show <report>', describe: 'Show one report: filter, group-by, aggregate and field, who it is shared with, and the Core UI pages and dashboards it sits on',
      builder: sub => sub.positional('report', { type: 'string', describe: 'Report title or 32-character sys_id' })
        .epilogue('Platform Analytics dashboards copy a report\'s settings into their own widgets and keep no link to the report, so only Core UI homepages and dashboard tabs are listed.'),
      handler: wrap(async (argv, app) => {
        app.requireInstance();
        const data = await showReport(app.sdk, argv.report);
        respond(app, data, 'show', `${data.title}: ${data.type || 'no type'} on ${data.table || '(no table)'}, visible to ${data.sharing.visible_to || 'unknown'}, on ${data.placements.pages.length} readable Core UI page(s)`);
      }),
    }),
  };
}
