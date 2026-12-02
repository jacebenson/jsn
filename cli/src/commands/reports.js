import { deferredFamilyDefinition } from '../command-families.js';
import { errUsage } from '../errors.js';
import { listReports, showReport, formatReports } from '../reports.js';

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
