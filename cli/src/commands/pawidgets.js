import { deferredFamilyDefinition } from '../command-families.js';
import { errUsage } from '../errors.js';
import { TYPES, auditWidgets, formatWidgets, listWidgets, showWidget, widgetUsage } from '../pa-widgets.js';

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
