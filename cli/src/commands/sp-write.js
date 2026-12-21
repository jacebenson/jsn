import process from 'node:process';
import { buildRerunCommand } from '../helpers.js';
import { PORTAL_PAGE_FLAGS, WIDGET_PARTS, planAddWidget, planItemAdd, planItemUpdate, planMenuCreate, planMenuUpdate, planMoveWidget, planPageUpdate, planPortalUpdate, planRemoveWidget, planSetOptions, planThemeVariables, planWidgetUpdate } from '../sp-portal-write.js';

const CONTEXT = 'These are application files: the write needs a writable profile and a capture context (--expect-scope and --expect-update-set), the preview included, and the record changed must be in that scope.';

function format(data, verb) {
  const lines = data.changes.map(c => `  ${c.field}: ${c.from === '' ? '(none)' : c.from} -> ${c.to === '' ? '(none)' : c.to}`);
  if (data.unchanged) return `${data.target}: already as asked; nothing to write.`;
  return [`${data.dry_run ? `Would ${verb}` : `${verb[0].toUpperCase()}${verb.slice(1)}d`} ${data.target}:`, ...lines,
    ...(data.dry_run ? ['Nothing was written. Add --yes to write it.'] : [data.deleted ? 'Read back: it is gone.' : 'Read back as written.'])].join('\n');
}

// Preview by default; --yes writes and reads back. A plan with no changes writes nothing and says so.
export function writeCommand(wrap, { command, describe, verb, options, epilogue, plan, discoveryTasks }) {
  return { command, describe: `${describe} (preview unless --yes)`, ...(discoveryTasks ? { discoveryTasks } : {}),
    builder: y => options(y.strict()).option('yes', { type: 'boolean', default: false, describe: 'Write it; without --yes, preview only' })
      .epilogue([...epilogue, CONTEXT].join('\n')),
    handler: wrap(async (argv, app) => {
      app.requireInstance();
      const p = await plan(app.sdk, argv, app.mutationContext);
      const data = { dry_run: argv.yes !== true, target: p.target, ...p.data, changes: p.changes };
      if (!p.changes.length) Object.assign(data, { dry_run: false, unchanged: true });
      else if (data.dry_run) data.rerun = buildRerunCommand(argv, { rerun: [...(argv._rawArgs || argv._).filter(t => t !== '--json'), '--yes'] });
      else Object.assign(data, await p.write(), { verified: true });
      Object.defineProperty(data, '_formatted', { value: format(data, verb), enumerable: false });
      app.ok(data, { summary: data.unchanged ? `${p.target}: nothing to change` : data.dry_run ? `Preview: would ${verb} ${p.target} (${p.changes.length} changes); nothing written` : `${verb[0].toUpperCase()}${verb.slice(1)}d ${p.target}; read back`,
        ...(data.dry_run && data.rerun ? { breadcrumbs: [{ action: 'apply', cmd: data.rerun, description: 'Write it' }] } : {}) });
      if (data.dry_run === false && !data.unchanged && !data.verified) process.exitCode = 1;
    }) };
}

const option = y => y.option('option', { type: 'string', array: true, describe: 'Widget option as name=value; repeatable. Names must be in the widget\'s option schema or field list' });

export const widgetUpdateCommand = wrap => writeCommand(wrap, { command: 'update <widget>', verb: 'update', describe: 'Update a widget from files: template, CSS, scripts, link function, option schema, name and Angular providers',
  discoveryTasks: [{ phrases: ['update service portal widget from files', 'push widget changes'], args: ['<widget>', '--template', '<file>'], description: 'Update a Service Portal widget from files' }],
  options: y => WIDGET_PARTS.reduce((y, [flag, , , label]) => y.option(flag, { type: 'string', describe: `File holding the ${label}` }),
    y.positional('widget', { type: 'string', describe: 'Widget id, name or sys_id' }).option('name', { type: 'string', describe: 'Widget name' })
      .option('dir', { type: 'string', describe: 'Folder of part files as spwidgets pull writes them; each file there is a part' }))
    .option('provider', { type: 'string', array: true, describe: 'Angular provider (name or sys_id) to link; repeatable. Links already there stay' }),
  epilogue: ['Each part is read from its file byte for byte; parts left out are not touched. --dir reads template.html, css.scss, client_script.js, server_script.js, link.js and option_schema.json, whichever are there. Only fields that differ are written, then read back.',
    'A base system widget is refused: change a clone instead.', 'Example: jsn spwidgets update acme-hello --template hello.html --server-script server.js --expect-scope x_acme --expect-update-set "Widgets" --yes'],
  plan: planWidgetUpdate });

export const pageWriteCommands = wrap => [
  writeCommand(wrap, { command: 'update <page>', verb: 'update', describe: 'Change a page\'s title, short description, roles, or public, draft and internal flags',
    options: y => y.positional('page', { type: 'string', describe: 'Page id or sys_id' })
      .option('title', { type: 'string' }).option('short-description', { type: 'string' })
      .option('roles', { type: 'string', describe: 'Role names, comma-separated; "" for any signed-in user. Each role must exist' })
      .option('public', { type: 'boolean', describe: 'Open to users who are not signed in; --no-public to turn off' })
      .option('draft', { type: 'boolean' }).option('internal', { type: 'boolean' }),
    epilogue: ['Example: jsn sppages update acme-home --title "Acme home" --roles itil --expect-scope x_acme --expect-update-set "Portal" --yes'], plan: planPageUpdate }),
  writeCommand(wrap, { command: 'add-widget <page>', verb: 'change', describe: 'Place a widget on a page, in a column already there or in a new full-width container at the bottom, with its options',
    discoveryTasks: [{ phrases: ['add widget to portal page', 'place widget on page'], args: ['<page>', '--widget', '<widget>'], description: 'Add a widget instance to a Service Portal page' }],
    options: y => option(y.positional('page', { type: 'string', describe: 'Page id or sys_id' })
      .option('widget', { type: 'string', demandOption: true, describe: 'Widget id, name or sys_id' })
      .option('column', { type: 'string', describe: 'sys_id of a column on this page (see sppages tree); a new container, row and column when left out' })
      .option('order', { type: 'number', describe: 'Order in the column; after the last instance when left out' })
      .option('title', { type: 'string', describe: 'Instance title' })),
    epilogue: ['The instance goes in the table the widget names (its data_table). The column is checked to be on this page before anything is written.',
      'If a step fails, the error names the records already created.', 'Example: jsn sppages add-widget acme-home --widget widget-simple-list --option table=incident --option maximum_entries=5 --expect-scope x_acme --expect-update-set "Portal" --yes'],
    plan: planAddWidget }),
  writeCommand(wrap, { command: 'move-widget <instance-id>', verb: 'move', describe: 'Move a widget instance to another column, or to another place in its column',
    options: y => y.positional('instance-id', { type: 'string', describe: 'Instance sys_id (see sppages tree)' })
      .option('column', { type: 'string', describe: 'sys_id of the column to move it to; its own column when left out' })
      .option('order', { type: 'number', describe: 'Order in the column; after the last instance when it changes column' }),
    epilogue: ['The column may be on another page. Example: jsn sppages move-widget <instance-id> --column <column> --order 2 --expect-scope x_acme --expect-update-set "Portal" --yes'], plan: planMoveWidget }),
  writeCommand(wrap, { command: 'remove-widget <instance-id>', verb: 'remove', describe: 'Delete a widget instance from its page',
    options: y => y.positional('instance-id', { type: 'string', describe: 'Instance sys_id (see sppages tree)' }),
    epilogue: ['Deletes the instance record only; its column stays, and the widget is not touched. jsn records undelete can bring it back from Deleted Records.',
      'Example: jsn sppages remove-widget <instance-id> --expect-scope x_acme --expect-update-set "Portal" --yes'], plan: planRemoveWidget }),
  writeCommand(wrap, { command: 'set-options <instance-id>', verb: 'update', describe: 'Set or clear a widget instance\'s options and title',
    options: y => option(y.positional('instance-id', { type: 'string', describe: 'Instance sys_id (see sppages tree)' }))
      .option('unset', { type: 'string', array: true, describe: 'Option name to clear; repeatable' }).option('title', { type: 'string', describe: 'Instance title' }),
    epilogue: ['An option in the widget\'s option schema is kept in the instance\'s widget_parameters JSON, merged with the options already there; one in the widget\'s field list is a column of the instance\'s table. A name the widget does not declare is refused.',
      'Example: jsn sppages set-options <instance-id> --option maximum_entries=10 --unset filter --expect-scope x_acme --expect-update-set "Portal" --yes'], plan: planSetOptions }),
];

const cssVar = y => y.option('css-var', { type: 'string', array: true, describe: 'SCSS variable as name=value, such as \'$brand-primary=#0b5394\'; repeatable. Replaces its line, or adds one' })
  .option('unset-css-var', { type: 'string', array: true, describe: 'SCSS variable to remove; repeatable' });

export const portalWriteCommands = wrap => [
  writeCommand(wrap, { command: 'update <portal>', verb: 'update', describe: 'Change a portal\'s title, pages, theme, main menu and CSS variable overrides',
    options: y => cssVar(PORTAL_PAGE_FLAGS.reduce((y, [flag]) => y.option(flag, { type: 'string', describe: 'Page id or sys_id, or none' }),
      y.positional('portal', { type: 'string', describe: 'URL suffix, title or sys_id' }).option('title', { type: 'string' }))
      .option('theme', { type: 'string', describe: 'Theme name or sys_id, or none' }).option('dark-theme', { type: 'string', describe: 'Theme name or sys_id, or none' })
      .option('menu', { type: 'string', describe: 'Main menu title or sys_id, or none' })),
    epilogue: ['Every page, theme and menu named is found before anything is written. CSS variables edit the portal\'s own overrides, one `$name: value;` line each; other lines stay.',
      'Example: jsn portals update acme --homepage acme_home --theme "Acme theme" --css-var \'$brand-primary=#0b5394\' --expect-scope x_acme --expect-update-set "Portal" --yes'], plan: planPortalUpdate }),
  writeCommand(wrap, { command: 'theme-set <theme>', verb: 'update', describe: 'Set or remove a theme\'s SCSS variables',
    options: y => cssVar(y.positional('theme', { type: 'string', describe: 'Theme name or sys_id' })),
    epilogue: ['Each variable replaces its own `$name: value;` line, or is added at the end; other lines and comments stay. A base theme is changed in place: copy it first to keep upgrades.',
      'Example: jsn portals theme-set "Acme theme" --css-var \'$navbar-inverse-bg=#111\' --expect-scope x_acme --expect-update-set "Portal" --yes'], plan: planThemeVariables }),
  writeCommand(wrap, { command: 'menu-create', verb: 'create', describe: 'Create a menu (sp_instance_menu) for a portal\'s header',
    options: y => y.option('title', { type: 'string', demandOption: true }).option('widget', { type: 'string', describe: 'Widget that draws it; the base Header Menu when left out' }),
    epilogue: ['Refuses a title another menu has. Make it a portal\'s main menu with portals update <portal> --menu <title>.',
      'Example: jsn portals menu-create --title "Acme menu" --expect-scope x_acme --expect-update-set "Portal" --yes'], plan: planMenuCreate }),
  writeCommand(wrap, { command: 'menu-update <menu>', verb: 'update', describe: 'Rename a menu or change the widget that draws it',
    options: y => y.positional('menu', { type: 'string', describe: 'Menu title or sys_id' }).option('title', { type: 'string' }).option('widget', { type: 'string' }),
    epilogue: ['Example: jsn portals menu-update "Acme menu" --title "Acme header" --expect-scope x_acme --expect-update-set "Portal" --yes'], plan: planMenuUpdate }),
  writeCommand(wrap, { command: 'item-add <menu>', verb: 'create', describe: 'Add a menu item that opens a page or a URL',
    options: y => y.positional('menu', { type: 'string', describe: 'Menu title or sys_id' }).option('label', { type: 'string', demandOption: true })
      .option('page', { type: 'string', describe: 'Page id or sys_id' }).option('url', { type: 'string', describe: 'URL, such as ?id=sc_home or https://...' })
      .option('parent', { type: 'string', describe: 'sys_id of the item to nest it under' }).option('order', { type: 'number', describe: '100 after the last item when left out' })
      .option('condition', { type: 'string', describe: 'Server-side condition script' }).option('url-target', { type: 'string', describe: 'Link target, such as _blank' }),
    epilogue: ['Page and URL items only; other types (catalog, knowledge, scripted lists) are made on the platform\'s form. The item is in the scope the capture context names, whatever the menu\'s scope.',
      'Example: jsn portals item-add "Acme menu" --label Requests --page my_requests --expect-scope x_acme --expect-update-set "Portal" --yes'], plan: planItemAdd }),
  writeCommand(wrap, { command: 'item-update <item>', verb: 'update', describe: 'Change a menu item\'s label, target, order, condition, parent or active flag',
    options: y => y.positional('item', { type: 'string', describe: 'Item sys_id (see portals menu)' }).option('label', { type: 'string' })
      .option('page', { type: 'string', describe: 'Page id or sys_id; makes it a page item' }).option('url', { type: 'string', describe: 'URL; makes it a URL item' })
      .option('parent', { type: 'string', describe: 'sys_id of the item to nest it under, or none' }).option('order', { type: 'number' })
      .option('condition', { type: 'string' }).option('url-target', { type: 'string' }).option('active', { type: 'boolean', describe: '--no-active to hide it' }),
    epilogue: ['Example: jsn portals item-update <item> --order 50 --no-active --expect-scope x_acme --expect-update-set "Portal" --yes'], plan: planItemUpdate }),
];
