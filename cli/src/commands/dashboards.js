import { deferredFamilyDefinition } from '../command-families.js';
import { listDashboards, showDashboard, formatDashboardList, formatDashboard } from '../dashboards.js';
import { planDashboard, createDashboard } from '../dashboards-write.js';
import { quoteShellArg } from '../helpers.js';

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
      .command({
        command: 'create <name>',
        describe: 'Create a dashboard with one tab; previews unless --yes, then reads it back',
        builder: y => y
          .positional('name', { type: 'string', describe: 'Dashboard name, unused on the instance' })
          .option('tab', { type: 'string', default: 'Overview', describe: 'Name of its one tab' })
          .option('description', { type: 'string', describe: 'Dashboard description' })
          .option('yes', { type: 'boolean', default: false, describe: 'Write the dashboard; without it, only the preview' })
          .epilogue([
            'Writes par_dashboard, the canvas above its tabs, one par_dashboard_tab and that tab\'s canvas, captured in the update set like any customization.',
            'The name is checked unused before anything is written. Without --yes nothing is written.',
            'Example: jsn dashboards create "Service desk" --tab "Open work" --expect-scope global --expect-update-set "Dashboards" --yes',
          ].join('\n')),
        handler: wrap(async (argv, app) => {
          app.requireInstance();
          const plan = await planDashboard(app.sdk, argv);
          const records = ['par_dashboard', 'par_dashboard_canvas (above the tabs)', `par_dashboard_tab "${plan.tab}"`, 'par_dashboard_canvas (the tab\'s)'];
          if (!argv.yes) {
            const rerun = ['jsn', 'dashboards', 'create', plan.name, '--tab', plan.tab, ...(plan.description !== undefined ? ['--description', plan.description] : []), '--yes'].map(quoteShellArg).join(' ');
            const data = { preview: true, dashboard: plan, records, rerun };
            formatted(data, [`Would create dashboard "${plan.name}" with tab "${plan.tab}":`, ...records.map(item => `  ${item}`), 'Nothing written. Add --yes to write.'].join('\n'));
            return app.ok(data, { summary: `Preview: would create dashboard "${plan.name}"; nothing written`, breadcrumbs: [{ action: 'create', cmd: rerun, description: 'Create it' }] });
          }
          const back = await createDashboard(app.sdk, plan);
          const id = back.dashboard.sys_id;
          const data = { created: true, ...back, link: `${app.getEffectiveInstance()}/now/platform-analytics-workspace/dashboards/params/edit/false/sys-id/${id}` };
          formatted(data, `Created dashboard "${plan.name}" [${id}] with tab "${plan.tab}"; read back.\n${data.link}`);
          app.ok(data, { summary: `Created dashboard "${plan.name}"; read back`, breadcrumbs: [{ action: 'show', cmd: `jsn dashboards show ${id}`, description: 'View the new dashboard' }] });
        }),
      })
      .demandCommand(1, 'Specify a dashboards subcommand: list, show or create.'),
  };
}
