import { deferredFamilyDefinition } from '../command-families.js';
import { formatCommandList } from '../helpers.js';
import { portalWriteCommands } from './sp-write.js';
import { auditPortals, auditSummary, formatAudit, formatMenu, formatMenus, formatPortal, formatPortals, formatTheme, formatThemes, listMenus, listPortals, listThemes, showMenu, showPortal, showTheme } from '../sp-portal.js';

const out = (app, data, text, summary, breadcrumbs = []) => {
  Object.defineProperty(data, '_formatted', { value: text, enumerable: false });
  app.ok(data, { summary, breadcrumbs });
};

export const portalReadCommands = wrap => [
  { command: 'list', aliases: ['ls'], describe: 'List portals: URL suffix, title, home page and theme',
    builder: y => y.strict().epilogue('Example: jsn portals list'),
    handler: wrap(async (argv, app) => {
      app.requireInstance();
      const data = await listPortals(app.sdk);
      out(app, data, formatPortals(data), `${data.portals.length}${data.has_more ? '+' : ''} portals`, [{ action: 'show', cmd: 'jsn portals show <url_suffix>', description: 'Show one portal with its pages, theme and menu' }]);
    }) },
  { command: 'show <portal>', describe: 'Show a portal with every page, theme, menu, catalog and knowledge base it links to',
    builder: y => y.strict().positional('portal', { type: 'string', describe: 'URL suffix (sp), title or sys_id' })
      .epilogue('Names the home, login, 404, knowledge, catalog and category pages, the theme and dark theme with their header and footer, the main menu, the catalogs and knowledge bases, settings and CSS variable overrides. A linked record that does not read back is listed as missing.\nExample: jsn portals show sp'),
    handler: wrap(async (argv, app) => {
      app.requireInstance();
      const data = await showPortal(app.sdk, argv.portal);
      out(app, data, formatPortal(data), `Portal ${data.portal.title} (/${data.portal.url_suffix})${data.missing.length ? `: ${data.missing.length} missing links` : ''}`, [
        ...(data.pages.home?.id ? [{ action: 'tree', cmd: `jsn sppages tree ${data.pages.home.id}`, description: 'Lay out the home page' }] : []),
        ...(data.menu?.title ? [{ action: 'menu', cmd: `jsn portals menu ${data.menu.sys_id}`, description: 'Show the main menu' }] : []),
        ...(data.theme?.name ? [{ action: 'theme', cmd: `jsn portals theme ${data.theme.sys_id}`, description: 'Show the theme' }] : [])]);
    }) },
  { command: 'menu [menu]', describe: 'List menus (sp_instance_menu), or show one with its items as a tree',
    builder: y => y.strict().positional('menu', { type: 'string', describe: 'Menu title or sys_id; all menus when left out' })
      .epilogue('Each item shows its order, label, type and target. An item whose page is missing, a page item with no page, or a URL whose ?id= names no page is flagged.\nExample: jsn portals menu "SP Header Menu"'),
    handler: wrap(async (argv, app) => {
      app.requireInstance();
      if (argv.menu === undefined) { const data = await listMenus(app.sdk); return out(app, data, formatMenus(data), `${data.menus.length}${data.has_more ? '+' : ''} menus`); }
      const data = await showMenu(app.sdk, argv.menu);
      out(app, data, formatMenu(data), `Menu ${data.menu.title}: ${data.count} items${data.problems.length ? `, ${data.problems.length} linking to no page` : ''}`);
    }) },
  { command: 'theme [theme]', describe: 'List themes, or show one with its header, footer, CSS variables and CSS and JS includes in load order',
    builder: y => y.strict().positional('theme', { type: 'string', describe: 'Theme name or sys_id; all themes when left out' })
      .epilogue('Example: jsn portals theme Coral'),
    handler: wrap(async (argv, app) => {
      app.requireInstance();
      if (argv.theme === undefined) { const data = await listThemes(app.sdk); return out(app, data, formatThemes(data), `${data.themes.length}${data.has_more ? '+' : ''} themes`); }
      const data = await showTheme(app.sdk, argv.theme);
      out(app, data, formatTheme(data), `Theme ${data.theme.name}: ${data.css_variables.length} variables, ${data.css_includes.length} CSS and ${data.js_includes.length} JS includes`);
    }) },
  { command: 'audit', describe: 'Find widget instances with a missing widget, pages nothing links to, broken menu items, portals with missing links and clones never changed',
    builder: y => y.strict().option('limit', { type: 'number', default: 10, describe: 'Sample rows per check (1-1000)' })
      .epilogue([
        'Reads up to 2000 rows of each table it checks (instances, pages, menu items, portals, route maps, clone records) and says when it stopped short.',
        'A page counts as linked when a portal, a menu item (its page or a ?id= URL), a link instance, an active route map or an instance option names it. Widget code is not read, so a page only code opens is listed.',
        'A clone counts as untouched when the copy was last updated within a minute of the clone record.',
        'Example: jsn portals audit --limit 50',
      ].join('\n')),
    handler: wrap(async (argv, app) => {
      app.requireInstance();
      const data = await auditPortals(app.sdk, { limit: argv.limit });
      out(app, data, formatAudit(data), auditSummary(data));
    }) },
];

export function portalsCmd(wrap) {
  return {
    ...deferredFamilyDefinition('portals'),
    handler: wrap(async (argv, app) => app.ok({ subcommands: argv.subcommands || [], _formatted: formatCommandList({ title: 'Service Portal portals, menus and themes', commands: argv.subcommands || [] }) },
      { summary: 'Service Portal portals, menus and themes', breadcrumbs: [{ action: 'list', cmd: 'jsn portals list', description: 'List portals' }] })),
    builder: y => [...portalReadCommands(wrap), ...portalWriteCommands(wrap)].reduce((y, command) => y.command(command), y
      .epilogue('Pages and widgets have their own commands: jsn sppages tree <page> lays a page out; jsn spwidgets where <widget> finds every page and portal a widget is on.')),
  };
}
