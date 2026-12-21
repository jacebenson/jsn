import { deferredFamilyDefinition } from '../command-families.js';
import { errUsage } from '../errors.js';
import { buildRerunCommand } from '../helpers.js';
import { WRITE_TYPES, planCreate, planUpdate, writeWidget } from '../pa-widgets-write.js';
import { migrateWidget, planMigrate } from '../pa-widgets-migrate.js';
import { TYPES, auditWidgets, formatWidgets, listWidgets, showWidget, widgetUsage } from '../pa-widgets.js';

const updateSet = app => app.mutationContext?.update_set ? { name: app.mutationContext.update_set.name, sys_id: app.mutationContext.update_set.sys_id } : null;
const change = c => `${c.from === '' ? '(empty)' : c.from} -> ${c.to === '' ? '(empty)' : c.to}`;
const WRITES = 'Writes one pa_widgets row through the Table API, captured in the update set like any customization, so it needs a write profile and the scope and update set (--expect-scope, --expect-update-set). A read-only profile refuses it, preview included.';

export function pawidgetsCmd(wrap) {
  const respond = (app, data, mode, summary, breadcrumbs = []) => {
    Object.defineProperty(data, '_formatted', { value: formatWidgets(data, mode), enumerable: false });
    app.ok(data, { summary, breadcrumbs });
  };
  const page = sub => sub.option('limit', { type: 'number', default: 50, describe: 'Page size (1-200)' }).option('offset', { type: 'number', default: 0, describe: 'Nonnegative page offset' });
  return {
    ...deferredFamilyDefinition('pawidgets'),
    builder: y => y.strict().middleware(argv => {
      if (argv.subcommand) throw errUsage(`Unknown pawidgets subcommand: ${argv.subcommand}`);
    }).command({ command: 'list', aliases: ['ls'], describe: 'List legacy PA widgets: type, visualization, indicator, breakdown, and whether the platform would migrate each',
      builder: sub => page(sub.option('type', { type: 'string', describe: `Only this widget type: ${TYPES.join(', ')}` })
        .option('visualization', { type: 'string', describe: 'Only this visualization value, e.g. line, column, latest, scorecard' })
        .option('indicator', { type: 'string', describe: 'Only widgets showing this indicator (name or sys_id)' })
        .option('name', { type: 'string', describe: 'Only widgets whose name contains this text' })),
      handler: wrap(async (argv, app) => {
        app.requireInstance();
        const data = await listWidgets(app.sdk, { type: argv.type, visualization: argv.visualization, indicator: argv.indicator, name: argv.name, limit: argv.limit, offset: argv.offset });
        respond(app, data, 'list', `${data.count} widget(s)${data.pagination.has_more ? ', more available' : ''}`,
          data.records.slice(0, 3).map(w => ({ action: 'show', cmd: `jsn pawidgets show ${w.sys_id}`, description: `Indicators, pages and migration of ${w.name}` })));
      }),
    }).command({ command: 'show <widget>', aliases: ['get'], describe: 'Show a widget: its indicators and breakdowns, the pages and dashboards it sits on, and what the migration made of it',
      builder: sub => sub.positional('widget', { type: 'string', describe: 'Widget name (exact) or sys_id' }),
      handler: wrap(async (argv, app) => {
        app.requireInstance();
        const data = await showWidget(app.sdk, argv.widget);
        respond(app, data, 'show', `${data.name}: ${data.placements.pages.length} page(s), ${data.migrations.length ? 'migrated' : 'not migrated'}`);
      }),
    }).command({ command: 'usage [widget]', describe: 'Where widgets sit: each page, whether it is a dashboard tab or a homepage, and the dashboards that hold the tab',
      builder: sub => page(sub.positional('widget', { type: 'string', describe: 'One widget (name or sys_id); without it, a page of widgets by name' }))
        .epilogue('A widget sits on a Core UI page as a portal section whose sys_id preference is the widget\'s sys_id. The widget\'s own Dashboard count field is shown beside what jsn found, because the two can disagree.'),
      handler: wrap(async (argv, app) => {
        app.requireInstance();
        const data = await widgetUsage(app.sdk, { widget: argv.widget, limit: argv.limit, offset: argv.offset });
        respond(app, data, 'usage', `${data.placed} of ${data.count} widget(s) on a page${data.pagination?.has_more ? ', more available' : ''}`);
      }),
    }).command({ command: 'create', describe: 'Create a score, time series or breakdown widget showing one indicator (preview unless --yes)',
      builder: sub => sub.option('name', { type: 'string', demandOption: true, describe: 'Widget name; must not be in use' })
        .option('type', { type: 'string', demandOption: true, describe: `Widget type: ${WRITE_TYPES.join(', ')}` })
        .option('indicator', { type: 'string', demandOption: true, describe: 'Indicator it shows: exact name or sys_id' })
        .option('breakdown', { type: 'string', describe: 'Breakdown it splits by: exact name or sys_id (required for a breakdown widget)' })
        .option('visualization', { type: 'string', describe: 'One the widget form offers for the type, e.g. latest, line, column (default: the form\'s first)' })
        .option('description', { type: 'string', describe: 'Widget description' })
        .option('yes', { type: 'boolean', default: false, describe: 'Create it; without --yes, preview only' })
        .epilogue([WRITES,
          'The name must be unused; the indicator must be on the instance and the breakdown one it has (pa_indicator_breakdowns), each by exact name or sys_id; the visualization must be one the widget form offers for the type (its sys_choice rows). Any failure writes nothing.',
          'The instance fills the other settings from their defaults, as the widget form does. The row is read back; an unverified write exits 1.',
          'Example: jsn pawidgets create --name "Open incidents by priority" --type breakdown --indicator "Number of open incidents" --breakdown Priority --expect-scope global --expect-update-set "PA widgets" --yes',
        ].join('\n')),
      handler: wrap(async (argv, app) => {
        app.requireInstance();
        const plan = await planCreate(app.sdk, { name: argv.name, type: argv.type, indicator: argv.indicator, breakdown: argv.breakdown, visualization: argv.visualization, description: argv.description });
        const what = `${plan.write.type} widget "${plan.write.name}" (${plan.visualization.label}) showing ${plan.indicator.name}${plan.breakdown ? ` by ${plan.breakdown.name}` : ''}`;
        if (!argv.yes) {
          const rerun = `${buildRerunCommand(argv)} --yes`;
          const data = { dry_run: true, ...plan, update_set: updateSet(app), rerun };
          Object.defineProperty(data, '_formatted', { value: `Preview: would create ${what}. Nothing was written.\nRerun with --yes to create it: ${rerun}`, enumerable: false });
          return app.ok(data, { summary: `Preview: would create widget "${plan.write.name}"; nothing written`, breadcrumbs: [{ action: 'create', cmd: rerun, description: 'Create this widget' }] });
        }
        const result = await writeWidget(app, plan);
        const data = { ...result, ...plan, update_set: updateSet(app) };
        Object.defineProperty(data, '_formatted', { value: `Created ${what} [${result.sys_id}]${data.update_set ? `; update set ${data.update_set.name}` : ''}.`, enumerable: false });
        app.ok(data, { summary: `Created widget "${plan.write.name}"`, breadcrumbs: [{ action: 'show', cmd: `jsn pawidgets show ${result.sys_id}`, description: 'Read the new widget back' }] });
      }),
    }).command({ command: 'update <widget>', describe: 'Change a score, time series or breakdown widget\'s name, description, visualization, indicator or breakdown (preview unless --yes)',
      builder: sub => sub.positional('widget', { type: 'string', describe: 'Widget name (exact) or sys_id' })
        .option('name', { type: 'string', describe: 'New name; must not be in use' })
        .option('description', { type: 'string', describe: 'New description; "" clears it' })
        .option('visualization', { type: 'string', describe: 'New visualization, one the widget form offers for its type' })
        .option('indicator', { type: 'string', describe: 'New indicator: exact name or sys_id' })
        .option('breakdown', { type: 'string', describe: 'New breakdown: exact name or sys_id; "" clears it (not on a breakdown widget)' })
        .option('yes', { type: 'boolean', default: false, describe: 'Write the change; without --yes, preview only' })
        .epilogue([WRITES,
          'Only the fields that change are written; the type never changes, and a widget that already has the settings is left alone. Every value is checked as create checks it before the first write, and the changed fields are read back; an unverified write exits 1.',
          'The breakdown must be one the widget\'s indicator has. A widget with elements, a second breakdown, an elements filter or extra indicators keeps them only for its current indicator and breakdown, so changing either is refused until they are cleared in the widget form.',
          'Example: jsn pawidgets update "Open incidents by priority" --visualization donut --expect-scope global --expect-update-set "PA widgets" --yes',
        ].join('\n')),
      handler: wrap(async (argv, app) => {
        app.requireInstance();
        const plan = await planUpdate(app.sdk, argv.widget, { name: argv.name, description: argv.description, visualization: argv.visualization, indicator: argv.indicator, breakdown: argv.breakdown });
        if (!Object.keys(plan.changes).length) {
          const data = { ...plan, written: false };
          Object.defineProperty(data, '_formatted', { value: `"${plan.name}" [${plan.sys_id}] already has these settings; nothing written.`, enumerable: false });
          return app.ok(data, { summary: `Widget ${plan.sys_id} already has these settings; nothing written` });
        }
        const what = `"${plan.name}" [${plan.sys_id}]: ${Object.entries(plan.changes).map(([field, c]) => `${field} ${change(c)}`).join('; ')}`;
        if (!argv.yes) {
          const rerun = `${buildRerunCommand(argv)} --yes`;
          const data = { dry_run: true, ...plan, update_set: updateSet(app), rerun };
          Object.defineProperty(data, '_formatted', { value: `Preview: would change ${what}. Nothing was written.\nRerun with --yes to write: ${rerun}`, enumerable: false });
          return app.ok(data, { summary: `Preview: would change widget ${plan.sys_id}; nothing written`, breadcrumbs: [{ action: 'update', cmd: rerun, description: 'Write this change' }] });
        }
        const result = await writeWidget(app, plan);
        const data = { ...result, ...plan, update_set: updateSet(app) };
        Object.defineProperty(data, '_formatted', { value: `Changed ${what}${data.update_set ? `; update set ${data.update_set.name}` : ''}.`, enumerable: false });
        app.ok(data, { summary: `Changed widget ${plan.sys_id}` });
      }),
    }).command({ command: 'migrate <widget>', describe: 'Migrate one widget to a Platform Analytics visualization, as the Migrate PA Widget list action does (preview unless --yes)',
      builder: sub => sub.positional('widget', { type: 'string', describe: 'Widget name (exact) or sys_id' })
        .option('yes', { type: 'boolean', default: false, describe: 'Run the migration; without --yes, preview only' })
        .epilogue([
          'Runs, in a background script, what the platform\'s Migrate PA Widget list action runs: MigrateDashboardAjax\'s condition, SNC.MigrationServiceScriptable.migratePAWidget, and the re-save that puts the new par_visualization and par_component in the update set. So it needs a write profile, an admin or pa_admin user, and the scope and update set (--expect-scope, --expect-update-set).',
          'The preview only reads. A widget the platform will not migrate (Workbench, text, treemap, funnel, pyramid, spider, relative compare, previous period charts), or one a migration bridge row already names a visualization for, is refused before the script runs.',
          'The platform has no undo for a widget migration: the legacy widget stays as it is, and the new visualization is deleted like any record. The visualization and its bridge row are read back; a run that does not record both exits 1.',
          'Example: jsn pawidgets migrate "Open incidents by priority" --expect-scope global --expect-update-set "PA migration" --yes',
        ].join('\n')),
      handler: wrap(async (argv, app) => {
        app.requireInstance();
        const plan = await planMigrate(app.sdk, argv.widget);
        const w = plan.widget;
        if (!argv.yes) {
          const rerun = `${buildRerunCommand(argv)} --yes`;
          const data = { dry_run: true, ...plan, update_set: updateSet(app), rerun };
          Object.defineProperty(data, '_formatted', { value: `Preview: would migrate ${w.type_label || w.type} widget "${w.name}" [${w.sys_id}] (${w.visualization_label || w.visualization}) to a Platform Analytics visualization. Nothing was migrated.\nRerun with --yes to migrate it: ${rerun}`, enumerable: false });
          return app.ok(data, { summary: `Preview: would migrate widget "${w.name}"; nothing migrated`, breadcrumbs: [{ action: 'migrate', cmd: rerun, description: 'Migrate this widget' }] });
        }
        const result = await migrateWidget(app.sdk, plan);
        const data = { widget: w, ...result, update_set: updateSet(app) };
        Object.defineProperty(data, '_formatted', { value: `Migrated "${w.name}" [${w.sys_id}] to visualization ${result.visualization.name ? `"${result.visualization.name}" ` : ''}[${result.visualization.sys_id}]; bridge row ${result.bridge.sys_id}${data.update_set ? `; update set ${data.update_set.name}` : ''}.`, enumerable: false });
        app.ok(data, { summary: `Migrated widget "${w.name}" to visualization ${result.visualization.sys_id}`, breadcrumbs: [{ action: 'show', cmd: `jsn pawidgets show ${w.sys_id}`, description: 'Read the widget and its migration back' }] });
      }),
    }).command({ command: 'audit', describe: 'Find widgets whose indicator or breakdown is missing, widgets on no page, and widgets the platform will not migrate',
      builder: sub => sub.option('limit', { type: 'number', default: 2000, describe: 'Most widgets and widget indicator rows to read (1-10000)' })
        .epilogue([
          'Reads every widget and widget indicator row up to --limit, then checks each indicator and breakdown sys_id against pa_indicators and pa_breakdowns, and each widget against the portal sections that hold it.',
          'Not migratable follows the platform\'s own Migrate PA Widget condition: no Workbench or text widgets, no treemap, funnel, pyramid, spider or relative compare, no previous period charts.',
          'An ACL that hides an indicator makes it look missing; the finding names the sys_id to check.',
        ].join('\n')),
      handler: wrap(async (argv, app) => {
        app.requireInstance();
        const data = await auditWidgets(app.sdk, { limit: argv.limit });
        respond(app, data, 'audit', `${data.findings.length} finding(s) in ${data.checked.widgets} widget(s)`);
      }),
    }),
  };
}
