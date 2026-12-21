import { deferredFamilyDefinition } from '../command-families.js';
import { listDashboards, showDashboard, formatDashboardList, formatDashboard } from '../dashboards.js';
import { planDashboard, createDashboard, planWidget, addWidget, WIDGET_KINDS } from '../dashboards-write.js';
import { dashboardAccess, formatAccess, dashboardFilters, formatFilters, auditDashboards, formatAudit } from '../dashboards-access.js';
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
        command: 'access <dashboard>',
        describe: 'Who can open, edit and share a dashboard, and why; with --user, that user\'s rights and the row or role that gives each',
        builder: y => y
          .positional('dashboard', { type: 'string', describe: 'Dashboard sys_id or name' })
          .option('user', { type: 'string', describe: 'User name or sys_id to check against the rows, their roles and their groups' })
          .epilogue('Reads par_dashboard_permission and par_dashboard_visibility; with --user, also sys_user_has_role and sys_user_grmember. admin and dashboard_admin have every right on every dashboard.'),
        handler: wrap(async (argv, app) => {
          app.requireInstance();
          const data = await dashboardAccess(app.sdk, argv.dashboard, { user: argv.user });
          formatted(data, formatAccess(data));
          const who = data.user ? `; ${data.user.user_name} can ${['read', 'write', 'share'].filter(key => data.user[key]).join(', ') || 'do nothing'}` : '';
          app.ok(data, { summary: `${data.dashboard.name}: ${data.rows.length} permission row(s)${data.admins_only ? ', admins only' : ''}${who}` });
        }),
      })
      .command({
        command: 'filters <dashboard>',
        describe: 'The filters on a dashboard, what each lists values from, and which widgets each target narrows',
        builder: y => y.positional('dashboard', { type: 'string', describe: 'Dashboard sys_id or name' })
          .epilogue('A target narrows the widgets that read its table, or whose indicator has its breakdown, unless the widget is set to ignore filters.'),
        handler: wrap(async (argv, app) => {
          app.requireInstance();
          const data = await dashboardFilters(app.sdk, argv.dashboard);
          formatted(data, formatFilters(data));
          const idle = data.filters.filter(item => item.applies_to_nothing).length;
          app.ok(data, { summary: `${data.dashboard.name}: ${data.filters.length} filter(s)${idle ? `, ${idle} applying to no widget` : ''}` });
        }),
      })
      .command({
        command: 'audit',
        describe: 'Find broken dashboards: widgets reading a missing table, indicator or library visualisation, layout copies that disagree, filters applying to nothing, dashboards only admins can open, and permission rows naming missing or inactive users',
        builder: y => y
          .option('query', { type: 'string', describe: 'Encoded query on par_dashboard choosing which dashboards to check' })
          .option('limit', { alias: 'l', type: 'number', default: 50, describe: 'Dashboards to check (1-100)' })
          .option('offset', { type: 'number', default: 0, describe: 'Starting dashboard offset' }),
        handler: wrap(async (argv, app) => {
          app.requireInstance();
          const data = await auditDashboards(app.sdk, { query: argv.query || '', limit: argv.limit, offset: argv.offset });
          formatted(data, formatAudit(data));
          const breadcrumbs = data.pagination.has_more ? [{ action: 'next', cmd: `jsn dashboards audit --limit ${data.pagination.limit} --offset ${data.pagination.next_offset}${argv.query ? ` --query ${quoteShellArg(argv.query)}` : ''}`, description: 'Check the next dashboards' }] : [];
          app.ok(data, { summary: `Checked ${data.checked} dashboard(s): ${data.finding_count} finding(s)${data.pagination.has_more ? ', more dashboards available' : ''}`, breadcrumbs });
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
      .command({
        command: 'add-widget <dashboard>',
        describe: 'Add a score, bar, donut or list widget over a table to a dashboard tab; previews unless --yes, then reads it back',
        builder: y => y
          .positional('dashboard', { type: 'string', describe: 'Dashboard sys_id or name' })
          .option('type', { type: 'string', choices: WIDGET_KINDS, demandOption: true, describe: 'score (one number), bar or donut (grouped), list (records)' })
          .option('table', { type: 'string', demandOption: true, describe: 'Table the widget reads, such as incident' })
          .option('title', { type: 'string', demandOption: true, describe: 'Widget title' })
          .option('filter', { type: 'string', describe: 'Encoded query the widget applies, such as active=true^priority=1' })
          .option('tab', { type: 'string', describe: 'Tab name; needed when the dashboard has more than one' })
          .option('metric', { type: 'string', describe: 'score, bar, donut: COUNT (default), SUM, AVG, MIN or MAX' })
          .option('field', { type: 'string', describe: 'Number field for SUM, AVG, MIN or MAX' })
          .option('group-by', { type: 'string', describe: 'bar, donut: field to group by' })
          .option('columns', { type: 'string', describe: 'list: comma-separated fields, such as number,short_description' })
          .option('width', { type: 'number', describe: 'Width on the 48-column grid (default 12 score, 24 bar or donut, 48 list)' })
          .option('height', { type: 'number', describe: 'Height in grid rows (default 14 score, 16 others)' })
          .option('yes', { type: 'boolean', default: false, describe: 'Write the widget; without it, only the preview' })
          .epilogue([
            'The widget goes below the lowest widget on the tab, at the left edge. It writes one par_dashboard_widget and adds it to the tab canvas\'s layout copy.',
            'The tab, table, fields and filter are checked before anything is written. Without --yes nothing is written.',
            'Example: jsn dashboards add-widget "Service desk" --type bar --table incident --filter active=true --group-by priority --title "Open by priority" --yes',
          ].join('\n')),
        handler: wrap(async (argv, app) => {
          app.requireInstance();
          const plan = await planWidget(app, argv);
          const at = `tab "${plan.tab.name}" of "${plan.dashboard.name}" at ${plan.x},${plan.y} ${plan.w}x${plan.h}`;
          if (!argv.yes) {
            const data = { preview: true, dashboard: plan.dashboard, tab: plan.tab, widget: { type: plan.kind, component: plan.component, title: plan.title, x: plan.x, y: plan.y, w: plan.w, h: plan.h, component_props: plan.props } };
            formatted(data, `Would add ${plan.kind} widget "${plan.title}" to ${at}.\nNothing written. Add --yes to write.`);
            return app.ok(data, { summary: `Preview: would add widget "${plan.title}"; nothing written` });
          }
          const back = await addWidget(app.sdk, plan);
          const data = { added: true, dashboard: back.dashboard, tab: plan.tab, widget: back.widget };
          formatted(data, `Added ${plan.kind} widget "${plan.title}" [${back.widget.sys_id}] to ${at}; read back.`);
          app.ok(data, { summary: `Added widget "${plan.title}"; read back`, breadcrumbs: [{ action: 'show', cmd: `jsn dashboards show ${plan.dashboard.sys_id}`, description: 'View the dashboard' }] });
        }),
      })
      .demandCommand(1, 'Specify a dashboards subcommand: list, show, access, filters, audit, create or add-widget.'),
  };
}
