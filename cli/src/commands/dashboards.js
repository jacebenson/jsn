import { deferredFamilyDefinition } from '../command-families.js';
import { listDashboards, showDashboard, formatDashboardList, formatDashboard } from '../dashboards.js';

const formatted = (data, text) => Object.defineProperty(data, '_formatted', { value: text, enumerable: false, configurable: true });

export function dashboardsCmd(wrap) {
  return {
    ...deferredFamilyDefinition('dashboards'),
    builder: yargs => yargs.strict()
      .command({
        command: 'list',
        aliases: ['ls'],
        describe: 'List Platform Analytics dashboards (par_dashboard): name, active, scope, experience',
        builder: y => y
          .option('limit', { alias: 'l', type: 'number', default: 20, describe: 'Page size (1-100)' })
          .option('offset', { type: 'number', default: 0, describe: 'Starting result offset' })
          .option('query', { type: 'string', describe: 'Encoded query on par_dashboard (e.g. "active=true^nameLIKEincident")' }),
        handler: wrap(async (argv, app) => {
          app.requireInstance();
          const data = await listDashboards(app.sdk, { limit: argv.limit, offset: argv.offset, query: argv.query || '' });
          formatted(data, formatDashboardList(data));
          const breadcrumbs = data.records.slice(0, 5).map(item => ({ action: 'show', cmd: `jsn dashboards show ${item.sys_id}`, description: `Tabs and widgets of ${item.name}` }));
          if (data.pagination.has_more) breadcrumbs.push({ action: 'next', cmd: `jsn dashboards list --limit ${data.pagination.limit} --offset ${data.pagination.next_offset}${argv.query ? ` --query ${JSON.stringify(argv.query)}` : ''}`, description: 'Next page of dashboards' });
          app.ok(data, { summary: `${data.count} dashboard(s)${data.pagination.has_more ? ', more available' : ''}`, breadcrumbs });
        }),
      })
      .command({
        command: 'show <dashboard>',
        aliases: ['get'],
        describe: 'Show a dashboard\'s tabs and widgets: each widget\'s type, and the table and filter or indicator it reads',
        builder: y => y
          .positional('dashboard', { type: 'string', describe: 'Dashboard sys_id or name (exact, else the one name containing it)' })
          .option('widgets', { type: 'number', default: 100, describe: 'Widgets to read (1-500)' }),
        handler: wrap(async (argv, app) => {
          app.requireInstance();
          const data = await showDashboard(app.sdk, argv.dashboard, { widgets: argv.widgets });
          formatted(data, formatDashboard(data));
          app.ok(data, { summary: `${data.dashboard.name}: ${data.tabs.length} tab(s), ${data.widget_count} widget(s)${data.pagination.has_more ? ', more available' : ''}` });
        }),
      })
      .demandCommand(1, 'Specify a dashboards subcommand: list or show.'),
  };
}
