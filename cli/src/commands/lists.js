import { getStringField, interactiveList, lookaheadLimit, cutList } from '../helpers.js';
import { deferredFamilyDefinition } from '../command-families.js';
import { checkNames, layoutTable, parseFields, previewOrWrite, readElements, readOwn, replaceElements, resolveView, single } from '../layouts.js';
import { rawFieldValue as raw } from '../query-parse.js';
import { guardScope } from './_generic.js';

export function listsCmd(wrap) {
  return {
    ...deferredFamilyDefinition('lists'),
    builder: (yargs) => {
      return yargs
        .command({
          command: 'list [table]',
          aliases: ['ls'],
          describe: 'List views for a table (or pick from all tables)',
          builder: (y) => y
            .positional('table', { type: 'string', describe: 'Table name (e.g. incident)' })
            .option('limit', { alias: 'l', type: 'number', default: 50 }),
          handler: wrap(async (argv, app) => {
            app.requireInstance();
            let table = argv.table;
            let viewSysID;

            // If no table, pick one interactively
            if (!table) {
              const tpicked = await interactiveList({
                app, table: 'sys_ui_list', singular: 'table',
                columns: ['name'],
                limit: argv.limit,
                labelField: 'name',
                groupBy: 'name',
              });
              if (!tpicked) return;
              table = getStringField(tpicked, 'name');
            }

            // Show list views for table
            const picked = await interactiveList({
              app, table: 'sys_ui_list', singular: 'list',
              columns: ['name', 'view'],
              limit: argv.limit,
              query: table ? `name=${table}` : '',
              labelField: 'view',
              formatLabel: (r) => `${getStringField(r, 'view')}`,
            });

            if (picked) {
              const sysID = getStringField(picked, 'sys_id') || '';
              viewSysID = getStringField(picked, 'view') || '';
              await showList(app, table, viewSysID, sysID);
              return;
            }

            // Fallback non-TTY
            const p = new URLSearchParams();
            p.set('sysparm_limit', String(lookaheadLimit(argv.limit)));
            p.set('sysparm_display_value', 'all');
            p.set('sysparm_fields', 'name,view');
            p.set('sysparm_query', table ? `name=${table}^ORDERBYview` : 'ORDERBYview');
            const { records, cut, more } = cutList(await app.sdk.list('sys_ui_list', p), argv.limit);
            app.ok({
              table: 'sys_ui_list',
              count: records.length,
              columns: ['name', 'view'],
              ...cut,
              records: records.map(r => ({ name: getStringField(r, 'name'), view: getStringField(r, 'view') })),
              context: { instance_url: app.getEffectiveInstance() },
            }, { summary: `${records.length} list view(s)${table ? ` for ${table}` : ''}${more}` });
          }),
        })
        .command({
          command: 'show <table>',
          aliases: ['get'],
          describe: 'Show list layout',
          builder: (y) => y
            .option('view', { type: 'string', default: 'Default view', describe: 'View name, title or sys_id' }),
          handler: wrap(async (argv, app) => {
            app.requireInstance();
            const table = argv.table;
            const view = argv.view;

            const viewSysID = (await resolveView(app.sdk, view)).sys_id;

            // Find the shared list layout: no personal layout, no related list
            const lp = new URLSearchParams();
            lp.set('sysparm_limit', '1'); lp.set('sysparm_display_value', 'all');
            lp.set('sysparm_fields', 'sys_id,name,view');
            lp.set('sysparm_query', `name=${table}^view=${viewSysID}^sys_userISEMPTY^parentISEMPTY`);
            const layouts = await app.sdk.list('sys_ui_list', lp);
            if (layouts.length === 0) throw new Error(`No list layout for ${table} view "${argv.view}"`);
            await showList(app, table, getStringField(layouts[0], 'view') || argv.view, getStringField(layouts[0], 'sys_id'));
          }),
        })
        .command({
          command: 'set <table>',
          describe: "Replace a list's columns for a view (preview unless --yes)",
          builder: (y) => y
            .positional('table', { type: 'string', describe: 'Table name (e.g. incident)' })
            .option('fields', { type: 'string', demandOption: true, describe: 'Comma-separated columns, in order (dot-walks allowed)' })
            .option('view', { type: 'string', default: 'Default view', describe: 'View name, title or sys_id' })
            .option('yes', { type: 'boolean', default: false, describe: 'Write the columns; without it, preview only' })
            .epilogue([
              'Writes the shared list layout for the table and view: sys_ui_list_element rows, and the sys_ui_list itself when the view has none. Personal lists and related-list layouts are left alone. Needs a write-enabled profile and the capture context any customization write needs.',
              'Every column is checked against the dictionary of the table and the tables it extends, and each dot-walk hop must be a reference, before anything is written.',
              'The new rows go in first and the old ones are deleted only when every insert landed; the list is read back, and anything short of the order asked for exits 1.',
              'Then a GlideUpdateManager2 background script captures the list and its elements into the selected update set (ServiceNow\'s list designer is not the only writer that can); it refuses unless the session set is the selected one and never moves a row from another set. jsn parses the update XML and requires the exact list and ordered elements and positions; a capture that cannot run, lands elsewhere or differs exits 1. Re-running the same layout still passes.',
              'Example: jsn lists set incident --fields "number,short_description,caller_id.email,state" --yes',
            ].join('\n')),
          handler: wrap(async (argv, app) => {
            app.requireInstance();
            const table = layoutTable(argv.table);
            const names = parseFields(argv.fields);
            const view = await resolveView(app.sdk, argv.view);
            const rows = await checkNames(app.sdk, table, names);
            const list = single(await readOwn(app.sdk, 'sys_ui_list', `name=${table}^view=${view.sys_id}^sys_userISEMPTY^parentISEMPTY`, 'sys_ui_list'), `${table} list layouts for this view`);
            if (list) await guardScope(app.sdk, list);
            const listId = list ? raw(list.sys_id) : '';
            const old = list ? await readElements(app.sdk, 'sys_ui_list_element', 'list_id', listId) : [];
            const plan = {
              table, view: view.title || view.name || view.sys_id, view_sys_id: view.sys_id, list_sys_id: listId || null,
              before: list ? old.map(row => row.element) : null, after: names, creates: list ? [] : ['sys_ui_list'],
              ...(list ? {} : { note: `${table} has no list layout of its own in this view, so it now shows an inherited or default-view list. Writing creates one.` }),
            };
            await previewOrWrite(app, argv, {
              plan, what: `${table}'s list`,
              rerun: ['jsn', 'lists', 'set', table, '--view', argv.view, '--fields', names.join(','), '--yes'],
              show: `jsn lists show ${table} --view "${argv.view}"`,
              layout: { table: 'sys_ui_list', sys_id: listId, elements: rows },
              write: async (created) => {
                let parent = listId;
                if (!list) {
                  parent = raw((await app.sdk.create('sys_ui_list', { name: table, view: view.sys_id }))?.sys_id);
                  if (!parent) throw new Error('The new sys_ui_list came back without a sys_id; no columns were written.');
                  created.push({ table: 'sys_ui_list', sys_id: parent });
                }
                const result = await replaceElements(app.sdk, { table: 'sys_ui_list_element', parentField: 'list_id', parentId: parent, old, rows });
                return { ...result, parent: { sys_id: parent } };
              },
            });
          }),
        });
    },
    handler: () => {
      console.log('Manage list layouts.');
      console.log('');
      console.log('Commands:');
      console.log('  list [table]      List views (pick table if omitted)');
      console.log('  show <table>      Show list layout columns');
      console.log('  set <table>       Replace a list layout\'s columns for a view');
    },
  };
}

async function showList(app, table, viewName, layoutSysID) {
  const ep = new URLSearchParams();
  ep.set('sysparm_limit', '100'); ep.set('sysparm_display_value', 'all');
  ep.set('sysparm_fields', 'element,position,type');
  ep.set('sysparm_query', `list_id=${layoutSysID}^ORDERBYposition`);
  const elements = await app.sdk.list('sys_ui_list_element', ep);

  elements.sort((a, b) => {
    const pa = parseInt(getStringField(a, 'position') || '0', 10) || 0;
    const pb = parseInt(getStringField(b, 'position') || '0', 10) || 0;
    return pa - pb;
  });

  app.ok({
    table,
    view: viewName,
    columns: elements.map(e => ({
      element: getStringField(e, 'element'),
      position: parseInt(getStringField(e, 'position') || '0', 10) || 0,
      type: getStringField(e, 'type') || undefined,
    })),
    _context: { instance_url: app.getEffectiveInstance(), table: 'sys_ui_list' },
  }, { summary: `${table} (${viewName}) — ${elements.length} columns` });
}
