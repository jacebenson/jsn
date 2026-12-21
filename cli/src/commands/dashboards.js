import { deferredFamilyDefinition } from '../command-families.js';
import { listDashboards, showDashboard, formatDashboardList, formatDashboard } from '../dashboards.js';
import { planDashboard, createDashboard, planWidget, addWidget, WIDGET_KINDS } from '../dashboards-write.js';
import { planUpdate, applyUpdate, planClone, applyClone, planDelete, applyDelete, planShare, applyShare } from '../dashboards-manage.js';
import { dashboardAccess, formatAccess, dashboardFilters, formatFilters, auditDashboards, formatAudit } from '../dashboards-access.js';
import { planTab, applyTab, planWidget as planWidgetMove, applyWidget, planFilter, applyFilter } from '../dashboards-layout.js';
import { quoteShellArg } from '../helpers.js';

const formatted = (data, text) => Object.defineProperty(data, '_formatted', { value: text, enumerable: false, configurable: true });

async function shareHandler(argv, app, verb) {
  app.requireInstance();
  const plan = await planShare(app, argv, verb);
  const who = `${plan.subject.type} ${plan.subject.name}`;
  const rights = ['read', ...(plan.wanted.can_write === 'true' ? ['write'] : []), ...(plan.wanted.can_share === 'true' ? ['share'] : [])].join(', ');
  const would = plan.action === 'delete' ? `remove permission ${plan.row.sys_id} for ${who}` : plan.action === 'update' ? `change ${who}'s rights to ${rights}` : `share with ${who} to ${rights}`;
  if (!argv.yes) {
    const data = { preview: true, action: plan.action, dashboard: plan.dashboard, subject: plan.subject, current: plan.row, ...(plan.action === 'delete' ? {} : { rights: plan.wanted }) };
    formatted(data, `Would ${would} on "${plan.dashboard.name}".\nNothing written. Add --yes to write.`);
    return app.ok(data, { summary: `Preview: would ${verb} "${plan.dashboard.name}"; nothing written` });
  }
  const row = await applyShare(app.sdk, plan);
  const data = { [verb === 'share' ? 'shared' : 'unshared']: true, action: plan.action, dashboard: plan.dashboard, subject: plan.subject, permission: row };
  formatted(data, `${verb === 'share' ? 'Shared' : 'Unshared'} "${plan.dashboard.name}": ${plan.action === 'delete' ? `removed permission ${plan.row.sys_id} for ${who}` : `${who} can ${rights}`}; read back.`);
  app.ok(data, { summary: `${verb === 'share' ? 'Shared' : 'Unshared'} "${plan.dashboard.name}" ${verb === 'share' ? 'with' : 'from'} ${who}`, breadcrumbs: [{ action: 'access', cmd: `jsn dashboards access ${plan.dashboard.sys_id}`, description: 'Who can open it now' }] });
}

// Preview unless --yes; then write, read back and report. describe(plan) is the sentence after
// "Would" or the past-tense verb.
async function previewOrApply(argv, app, plan, { label, would, done, apply, show }) {
  if (!argv.yes) {
    const data = { preview: true, ...show(plan) };
    formatted(data, `Would ${would(plan)}.\nNothing written. Add --yes to write.`);
    return app.ok(data, { summary: `Preview: would ${label}; nothing written` });
  }
  const result = await apply(app.sdk, plan);
  const data = { done: true, ...show(plan), result };
  formatted(data, `${done(plan, result)}; read back.`);
  app.ok(data, { summary: `${done(plan, result)}; read back`, breadcrumbs: [{ action: 'show', cmd: `jsn dashboards show ${plan.dashboard.sys_id}`, description: 'View the dashboard' }] });
}

const tabWhat = plan => plan.verb === 'add' ? `add tab "${plan.name}" to "${plan.dashboard.name}"` : plan.verb === 'update' ? `change ${Object.entries(plan.changes).map(([key, value]) => `${key} to "${value}"`).join(' and ')} on tab "${plan.tab.name}"` : `remove tab "${plan.tab.name}" and its ${plan.widgets.length} widget(s) from "${plan.dashboard.name}"`;
const tabShow = plan => ({ action: plan.verb, dashboard: plan.dashboard, ...(plan.tab ? { tab: plan.tab } : { name: plan.name, order: plan.order }), ...(plan.changes ? { changes: plan.changes } : {}), ...(plan.widgets ? { widgets_removed: plan.widgets } : {}) });
const widgetWhat = plan => plan.verb === 'remove' ? `remove widget ${plan.widget.sys_id}${plan.widget.title ? ` "${plan.widget.title}"` : ''} from "${plan.dashboard.name}"`
  : `move widget ${plan.widget.sys_id} to ${plan.to.tab ? `tab "${plan.to.tab.name}"` : 'the area above the tabs'} at x ${plan.place.x}, y ${plan.place.y}, ${plan.place.w} wide, ${plan.place.h} high`;
const yesOption = y => y.option('yes', { type: 'boolean', default: false, describe: 'Write the change; without it, only the preview' });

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
        describe: 'Add a score, bar, donut or list widget over a table, or a library visualisation, to a dashboard tab; previews unless --yes, then reads it back',
        builder: y => y
          .positional('dashboard', { type: 'string', describe: 'Dashboard sys_id or name' })
          .option('type', { type: 'string', choices: WIDGET_KINDS, describe: 'score (one number), bar or donut (grouped), list (records)' })
          .option('table', { type: 'string', describe: 'Table the widget reads, such as incident' })
          .option('title', { type: 'string', describe: 'Widget title' })
          .option('visualization', { type: 'string', describe: 'Place this library visualisation (sys_id or exact name) instead of --type and --table' })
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
            'Example: jsn dashboards add-widget "Service desk" --visualization "Open incidents" --tab Overview --yes',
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
      .command({
        command: 'update <dashboard>',
        describe: 'Rename a dashboard, or change its description or whether it is active; previews unless --yes, then reads it back',
        builder: y => y
          .positional('dashboard', { type: 'string', describe: 'Dashboard sys_id or exact name' })
          .option('name', { type: 'string', describe: 'New name, unused by any other dashboard' })
          .option('description', { type: 'string', describe: 'New description' })
          .option('active', { type: 'string', choices: ['true', 'false'], describe: 'Make it active or inactive' })
          .option('yes', { type: 'boolean', default: false, describe: 'Write the change; without it, only the preview' })
          .epilogue('Example: jsn dashboards update "Service desk" --name "Service desk (old)" --expect-scope global --expect-update-set "Dashboards" --yes'),
        handler: wrap(async (argv, app) => {
          app.requireInstance();
          const plan = await planUpdate(app, argv);
          const change = Object.keys(plan.changes).map(key => `${key} "${plan.before[key]}" -> "${plan.changes[key]}"`).join(', ');
          if (!argv.yes) {
            const data = { preview: true, dashboard: plan.dashboard, before: plan.before, changes: plan.changes };
            formatted(data, `Would change ${change} on dashboard "${plan.dashboard.name}" [${plan.dashboard.sys_id}].\nNothing written. Add --yes to write.`);
            return app.ok(data, { summary: `Preview: would update dashboard "${plan.dashboard.name}"; nothing written` });
          }
          const dashboard = await applyUpdate(app.sdk, plan);
          const data = { updated: true, dashboard, before: plan.before, changes: plan.changes };
          formatted(data, `Updated dashboard [${dashboard.sys_id}]: ${change}; read back.`);
          app.ok(data, { summary: `Updated dashboard "${dashboard.name}"; read back` });
        }),
      })
      .command({
        command: 'clone <dashboard>',
        aliases: ['duplicate'],
        describe: 'Copy a dashboard with its tabs, widgets, layout and filters under a new name, owned by you; previews unless --yes, then reads it back',
        builder: y => y
          .positional('dashboard', { type: 'string', describe: 'Dashboard sys_id or exact name' })
          .option('name', { type: 'string', demandOption: true, describe: 'Name of the copy, unused on the instance' })
          .option('yes', { type: 'boolean', default: false, describe: 'Write the copy; without it, only the preview' })
          .epilogue([
            'Copies par_dashboard, its tabs, canvases, widgets, widget groups and saved filters with new sys_ids, rewriting the layout copies and filter links to the new widgets, and adds an owner permission row for the profile\'s user, as Duplicate in the dashboard library does. Other permission rows and the experiences that show the source are not copied.',
            'A technical dashboard (one in an experience such as Advanced Dashboards) is refused, as the platform refuses to duplicate one.',
          ].join('\n')),
        handler: wrap(async (argv, app) => {
          app.requireInstance();
          const plan = await planClone(app, argv);
          const c = plan.counts;
          const what = `${c.tabs} tab(s), ${c.canvases} canvas(es), ${c.widgets} widget(s), ${c.groups} group(s), ${c.saved_filters} saved filter(s)`;
          if (!argv.yes) {
            const data = { preview: true, source: plan.source.dashboard, name: plan.name, sys_id: plan.sys_id, owner: plan.owner, counts: c, records: plan.rows.map(row => `${row.table} ${row.body.sys_id}`) };
            formatted(data, `Would copy "${plan.source.dashboard.name}" to "${plan.name}": ${what}, and an owner row for ${plan.owner}.\nNothing written. Add --yes to write.`);
            return app.ok(data, { summary: `Preview: would clone "${plan.source.dashboard.name}" to "${plan.name}"; nothing written` });
          }
          const back = await applyClone(app.sdk, plan);
          const data = { cloned: true, source: plan.source.dashboard, dashboard: back.dashboard, owner: plan.owner, counts: c };
          formatted(data, `Cloned "${plan.source.dashboard.name}" to "${plan.name}" [${plan.sys_id}]: ${what}; read back.`);
          app.ok(data, { summary: `Cloned to "${plan.name}"; read back`, breadcrumbs: [{ action: 'show', cmd: `jsn dashboards show ${plan.sys_id}`, description: 'View the copy' }] });
        }),
      })
      .command({
        command: 'delete <dashboard>',
        describe: 'Delete a dashboard and, by the platform\'s cascade, its tabs, widgets, permissions and settings; previews unless --yes',
        builder: y => y
          .positional('dashboard', { type: 'string', describe: 'Dashboard sys_id or exact name' })
          .option('yes', { type: 'boolean', default: false, describe: 'Delete it; without it, only the preview' })
          .epilogue('Refused while a scheduled export includes the dashboard, and for a technical dashboard, whose UI Builder page the platform would delete with it. The delete is captured in the update set like any customization.'),
        handler: wrap(async (argv, app) => {
          app.requireInstance();
          const plan = await planDelete(app, argv);
          const what = Object.entries(plan.cascade).filter(([, n]) => n).map(([key, n]) => `${n} ${key.replace('_', ' ')}`).join(', ') || 'no child rows';
          if (!argv.yes) {
            const data = { preview: true, dashboard: plan.dashboard, cascade: plan.cascade };
            formatted(data, `Would delete dashboard "${plan.dashboard.name}" [${plan.dashboard.sys_id}] with ${what}.\nNothing deleted. Add --yes to delete.`);
            return app.ok(data, { summary: `Preview: would delete dashboard "${plan.dashboard.name}"; nothing deleted` });
          }
          await applyDelete(app.sdk, plan);
          const data = { deleted: true, dashboard: plan.dashboard, cascade: plan.cascade };
          formatted(data, `Deleted dashboard "${plan.dashboard.name}" [${plan.dashboard.sys_id}] with ${what}; checked gone.`);
          app.ok(data, { summary: `Deleted dashboard "${plan.dashboard.name}"` });
        }),
      })
      .command({
        command: 'share <dashboard>',
        describe: 'Share a dashboard with a user, group or role, to view, or also to edit (--write) and share on (--share); previews unless --yes',
        builder: y => y
          .positional('dashboard', { type: 'string', describe: 'Dashboard sys_id or exact name' })
          .option('user', { type: 'string', describe: 'User name or sys_id' })
          .option('group', { type: 'string', describe: 'Group name or sys_id' })
          .option('role', { type: 'string', describe: 'Role name or sys_id' })
          .option('write', { type: 'boolean', describe: 'Also let them edit it' })
          .option('share', { type: 'boolean', describe: 'Also let them share it' })
          .option('yes', { type: 'boolean', default: false, describe: 'Write the permission; without it, only the preview' })
          .epilogue('Writes one par_dashboard_permission row, or changes the rights on the one that names them, as the Share dialog does. An owner row is never changed.'),
        handler: wrap(async (argv, app) => shareHandler(argv, app, 'share')),
      })
      .command({
        command: 'unshare <dashboard>',
        describe: 'Remove the permission row that shares a dashboard with a user, group or role; previews unless --yes',
        builder: y => y
          .positional('dashboard', { type: 'string', describe: 'Dashboard sys_id or exact name' })
          .option('user', { type: 'string', describe: 'User name or sys_id' })
          .option('group', { type: 'string', describe: 'Group name or sys_id' })
          .option('role', { type: 'string', describe: 'Role name or sys_id' })
          .option('yes', { type: 'boolean', default: false, describe: 'Delete the permission; without it, only the preview' })
          .epilogue('An owner row is never removed. A user can still open the dashboard through another row, a group or a role: check with jsn dashboards access <dashboard> --user <user>.'),
        handler: wrap(async (argv, app) => shareHandler(argv, app, 'unshare')),
      })
      .command({
        command: 'tabs',
        describe: 'Add, rename or remove a dashboard\'s tabs',
        builder: y => y.strict()
          .command({
            command: 'add <dashboard>',
            describe: 'Add an empty tab after the last one; previews unless --yes',
            builder: z => yesOption(z.positional('dashboard', { type: 'string', describe: 'Dashboard sys_id or exact name' }).option('name', { type: 'string', demandOption: true, describe: 'Tab name, unused on the dashboard' })),
            handler: wrap(async (argv, app) => { app.requireInstance(); await previewOrApply(argv, app, await planTab(app, argv, 'add'), { label: 'add a tab', would: tabWhat, done: plan => `Added tab "${plan.name}" to "${plan.dashboard.name}"`, apply: applyTab, show: tabShow }); }),
          })
          .command({
            command: 'update <dashboard> <tab>',
            aliases: ['rename'],
            describe: 'Rename a tab; previews unless --yes',
            builder: z => yesOption(z.positional('dashboard', { type: 'string', describe: 'Dashboard sys_id or exact name' }).positional('tab', { type: 'string', describe: 'Tab name or sys_id' })
              .option('name', { type: 'string', describe: 'New tab name' })),
            handler: wrap(async (argv, app) => { app.requireInstance(); await previewOrApply(argv, app, await planTab(app, argv, 'update'), { label: 'update a tab', would: tabWhat, done: plan => `Updated tab "${plan.tab.name}" on "${plan.dashboard.name}"`, apply: applyTab, show: tabShow }); }),
          })
          .command({
            command: 'remove <dashboard> <tab>',
            describe: 'Remove a tab with its canvas and widgets (the platform cascades the delete); previews unless --yes',
            builder: z => yesOption(z.positional('dashboard', { type: 'string', describe: 'Dashboard sys_id or exact name' }).positional('tab', { type: 'string', describe: 'Tab name or sys_id' })),
            handler: wrap(async (argv, app) => { app.requireInstance(); await previewOrApply(argv, app, await planTab(app, argv, 'remove'), { label: 'remove a tab', would: tabWhat, done: plan => `Removed tab "${plan.tab.name}" and ${plan.widgets.length} widget(s) from "${plan.dashboard.name}"`, apply: applyTab, show: tabShow }); }),
          })
          .demandCommand(1, 'Specify a tabs subcommand: add, update or remove.'),
      })
      .command({
        command: 'widgets',
        describe: 'Move, resize or remove a dashboard\'s widgets, keeping the canvas layout in step (a widget stays on its tab)',
        builder: y => y.strict()
          .command({
            command: 'move <dashboard> <widget>',
            aliases: ['update', 'resize'],
            describe: 'Move a widget within its tab, or resize it; previews unless --yes',
            builder: z => yesOption(z.positional('dashboard', { type: 'string', describe: 'Dashboard sys_id or exact name' }).positional('widget', { type: 'string', describe: 'Widget sys_id, as jsn dashboards show lists it' })
              .option('x', { type: 'number', describe: 'Column, 0 to 47' }).option('y', { type: 'number', describe: 'Row' })
              .option('width', { type: 'number', describe: 'Columns wide, 1 to 48' }).option('height', { type: 'number', describe: 'Rows high, 1 to 100' })),
            handler: wrap(async (argv, app) => { app.requireInstance(); await previewOrApply(argv, app, await planWidgetMove(app, argv, 'move'), { label: 'move a widget', would: widgetWhat, done: plan => `Moved widget ${plan.widget.sys_id}`, apply: applyWidget, show: plan => ({ action: 'move', dashboard: plan.dashboard, widget: plan.widget, to: plan.to.tab, place: plan.place }) }); }),
          })
          .command({
            command: 'remove <dashboard> <widget>',
            describe: 'Remove a widget and its layout entry; previews unless --yes',
            builder: z => yesOption(z.positional('dashboard', { type: 'string', describe: 'Dashboard sys_id or exact name' }).positional('widget', { type: 'string', describe: 'Widget sys_id, as jsn dashboards show lists it' })),
            handler: wrap(async (argv, app) => { app.requireInstance(); await previewOrApply(argv, app, await planWidgetMove(app, argv, 'remove'), { label: 'remove a widget', would: widgetWhat, done: plan => `Removed widget ${plan.widget.sys_id}`, apply: applyWidget, show: plan => ({ action: 'remove', dashboard: plan.dashboard, widget: plan.widget }) }); }),
          })
          .demandCommand(1, 'Specify a widgets subcommand: move or remove.'),
      })
      .command({
        command: 'add-filter <dashboard>',
        describe: 'Add a filter above the tabs that narrows widgets by a choice or reference field; previews unless --yes',
        builder: y => yesOption(y.positional('dashboard', { type: 'string', describe: 'Dashboard sys_id or exact name' })
          .option('name', { type: 'string', demandOption: true, describe: 'Filter label' })
          .option('field', { type: 'string', demandOption: true, describe: 'table.field the filter offers values of, such as incident.priority' })
          .option('target', { type: 'string', array: true, describe: 'table.field each widget source is narrowed on (repeatable; default the --field itself)' })
          .option('single', { type: 'boolean', default: false, describe: 'One value at a time (default: several)' }))
          .epilogue('Example: jsn dashboards add-filter "Service desk" --name Priority --field incident.priority --expect-scope global --expect-update-set "Dashboards" --yes\nCheck what it narrows with jsn dashboards filters <dashboard>.'),
        handler: wrap(async (argv, app) => { app.requireInstance(); await previewOrApply(argv, app, await planFilter(app, argv), { label: 'add a filter', would: plan => `add filter "${plan.title}" on ${plan.field}, narrowing ${plan.targets.join(', ')}, to "${plan.dashboard.name}"`, done: (plan, result) => `Added filter "${plan.title}" [${result.widget.sys_id}] to "${plan.dashboard.name}"`, apply: applyFilter, show: plan => ({ action: 'add-filter', dashboard: plan.dashboard, name: plan.title, field: plan.field, targets: plan.targets, props: plan.props, place: plan.place }) }); }),
      })
      .demandCommand(1, 'Specify a dashboards subcommand: list, show, access, filters, audit, create, add-widget, add-filter, update, clone, delete, share, unshare, tabs or widgets.'),
  };
}
