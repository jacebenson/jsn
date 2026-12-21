import { deferredFamilyDefinition } from '../command-families.js';
import { errUsage } from '../errors.js';
import { auditDashboards, formatDashboards, listDashboards, listTabs, showDashboard } from '../coreui-dashboards.js';

export function coreuidashboardsCmd(wrap) {
  const respond = (app, data, mode, summary, breadcrumbs = []) => {
    Object.defineProperty(data, '_formatted', { value: formatDashboards(data, mode), enumerable: false });
    app.ok(data, { summary, breadcrumbs });
  };
  const page = sub => sub.option('limit', { type: 'number', default: 50, describe: 'Page size (1-200)' }).option('offset', { type: 'number', default: 0, describe: 'Nonnegative page offset' });
  return {
    ...deferredFamilyDefinition('coreuidashboards'),
    builder: y => y.strict().middleware(argv => {
      if (argv.subcommand) throw errUsage(`Unknown coreuidashboards subcommand: ${argv.subcommand}`);
    }).command({ command: 'list', aliases: ['ls'], describe: 'List legacy Core UI dashboards: active, group, and the Platform Analytics dashboard each was migrated to',
      builder: sub => page(sub.option('name', { type: 'string', describe: 'Only dashboards whose name contains this text' })
        .option('group', { type: 'string', describe: 'Only dashboards in this dashboard group (name or sys_id)' })),
      handler: wrap(async (argv, app) => {
        app.requireInstance();
        const data = await listDashboards(app.sdk, { name: argv.name, group: argv.group, limit: argv.limit, offset: argv.offset });
        respond(app, data, 'list', `${data.count} Core UI dashboard(s)${data.pagination.has_more ? ', more available' : ''}`,
          data.records.slice(0, 3).map(d => ({ action: 'show', cmd: `jsn coreuidashboards show ${d.sys_id}`, description: `Tabs, permissions and migration of ${d.name}` })));
      }),
    }).command({ command: 'show <dashboard>', aliases: ['get'], describe: 'Show a dashboard: its tabs and their pages, permissions, breakdown sources, group, and what the migration made of it',
      builder: sub => sub.positional('dashboard', { type: 'string', describe: 'Dashboard name (exact) or sys_id' }),
      handler: wrap(async (argv, app) => {
        app.requireInstance();
        const data = await showDashboard(app.sdk, argv.dashboard);
        respond(app, data, 'show', `${data.name}: ${data.tabs.length} tab(s), ${data.migrations.length ? 'migrated' : 'no migration bridge row'}`);
      }),
    }).command({ command: 'tabs', describe: 'List dashboard tabs (pa_tabs): each one\'s page and canvas, and the dashboards that hold it',
      builder: sub => page(sub.option('name', { type: 'string', describe: 'Only tabs whose name contains this text' })),
      handler: wrap(async (argv, app) => {
        app.requireInstance();
        const data = await listTabs(app.sdk, { name: argv.name, limit: argv.limit, offset: argv.offset });
        respond(app, data, 'tabs', `${data.held} of ${data.count} tab(s) held by a dashboard${data.pagination.has_more ? ', more available' : ''}`);
      }),
    }).command({ command: 'audit', describe: 'Find tab, permission and breakdown source rows naming dashboards, tabs or pages not on the instance, and tabs no dashboard holds',
      builder: sub => sub.option('limit', { type: 'number', default: 2000, describe: 'Most rows to read from each table (1-10000)' })
        .epilogue([
          'Reads pa_dashboards, pa_tabs, pa_m2m_dashboard_tabs, pa_m2m_dashboard_sources and pa_dashboards_permissions up to --limit each, then looks up every dashboard, tab, page, canvas and Platform Analytics dashboard they name by sys_id.',
          'A tab counts as held only when a link row names a dashboard that is on the instance. When the tab link read is cut, tabs are not checked.',
          'An ACL that hides a row makes it look missing; the finding names the sys_id to check.',
        ].join('\n')),
      handler: wrap(async (argv, app) => {
        app.requireInstance();
        const data = await auditDashboards(app.sdk, { limit: argv.limit });
        respond(app, data, 'audit', `${data.findings.length} finding(s) in ${data.checked.dashboards} dashboard(s) and ${data.checked.tabs} tab(s)`);
      }),
    }),
  };
}
