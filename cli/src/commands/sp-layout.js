import { formatTree, formatWhere, pageTree, widgetWhere } from '../sp-portal.js';

const out = (app, data, text, summary, breadcrumbs = []) => {
  Object.defineProperty(data, '_formatted', { value: text, enumerable: false });
  app.ok(data, { summary, breadcrumbs });
};

// `sppages tree`: the page's containers, rows, columns and widget instances with their options.
export function withPageTree(command, wrap) {
  const originalBuilder = command.builder;
  command.builder = yargs => originalBuilder(yargs).command({
    command: 'tree <page>',
    describe: 'Show a page\'s layout as a tree: containers, rows, columns and each widget instance with its options',
    discoveryTasks: [{ phrases: ['service portal page layout', 'which widgets are on a portal page', 'widget instance options'], args: ['<page>'], description: 'Lay out a Service Portal page' }],
    builder: y => y.strict().positional('page', { type: 'string', describe: 'Page id (as in ?id=) or sys_id' })
      .epilogue([
        'Options are the instance\'s widget_parameters values, then any of the widget\'s field_list columns that are set. Rows placed inside a column are shown under it.',
        'An instance whose widget is missing or blank, or whose options are not a JSON object, is flagged at the end.',
        'Example: jsn sppages tree index',
      ].join('\n')),
    handler: wrap(async (argv, app) => {
      app.requireInstance();
      const data = await pageTree(app.sdk, argv.page);
      out(app, data, formatTree(data), `Page ${data.page.id}: ${data.counts.containers} containers, ${data.counts.columns} columns, ${data.counts.instances} widget instances${data.problems.length ? `, ${data.problems.length} problems` : ''}`);
    }),
  });
  return command;
}

// `spwidgets where`: every page (and the portals and menus that reach it), theme and widget that uses a widget.
export function withWidgetWhere(command, wrap) {
  const originalBuilder = command.builder;
  command.builder = yargs => originalBuilder(yargs).command({
    command: 'where <widget>',
    describe: 'Find every page a widget is on, the portals and menus that reach those pages, and the themes and widgets that embed it',
    discoveryTasks: [{ phrases: ['where is this widget used', 'which pages use widget', 'widget usage service portal'], args: ['<widget>'], description: 'Find where a Service Portal widget is used' }],
    builder: y => y.strict().positional('widget', { type: 'string', describe: 'Widget id, name or sys_id' })
      .epilogue([
        'Reads up to 1000 instances of the widget. A page is reached from a portal when it is that portal\'s home, login, 404, knowledge, catalog or category page, or a menu item in its main menu links to it; any portal can still open it with ?id=.',
        'Embedding is found by the widget id in quotes in another widget\'s template, server or client script.',
        'Example: jsn spwidgets where widget-icon-link',
      ].join('\n')),
    handler: wrap(async (argv, app) => {
      app.requireInstance();
      const data = await widgetWhere(app.sdk, argv.widget);
      out(app, data, formatWhere(data), `Widget ${data.widget.id || data.widget.name}: ${data.instances}${data.truncated ? '+' : ''} instances on ${data.pages.length} pages, ${data.themes.length} themes, embedded by ${data.embedded.length} widgets`);
    }),
  });
  return command;
}

// Add ready-made subcommands to a profile command.
export function withSubcommands(command, subcommands) {
  const originalBuilder = command.builder;
  command.builder = yargs => subcommands.reduce((y, sub) => y.command(sub), originalBuilder(yargs));
  return command;
}
