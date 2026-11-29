import { deferredFamilyDefinition } from '../command-families.js';
import { errUsage } from '../errors.js';
import { listWorkspaces, inspectWorkspace, formatWorkspaceList, formatWorkspace } from '../workspace-inspection.js';

// Workspace inspection is read-only by construction: every request in
// workspace-inspection.js is a Table API GET. The family declares no mutation
// subcommands, so a read-only profile can use it and no mutation guard applies.

// A curated human view belongs to the command; keeping it non-enumerable keeps
// the JSON envelope free of presentation text.
function defineFormatted(data, formatted) {
  Object.defineProperty(data, '_formatted', { value: formatted, enumerable: false, configurable: true });
}

export function workspacesCmd(wrap) {
  return {
    ...deferredFamilyDefinition('workspaces'),
    builder: (yargs) => yargs
      .command({
        command: 'list',
        aliases: ['ls'],
        describe: 'List workspaces (sys_ux_page_registry): title, path, root app shell, scope',
        builder: (y) => y
          .option('limit', { alias: 'l', type: 'number', default: 20, describe: 'Page size (1–100)' })
          .option('offset', { type: 'number', default: 0, describe: 'Starting result offset' })
          .option('query', { type: 'string', describe: 'Additional encoded query (e.g. "active=true")' }),
        handler: wrap(async (argv, app) => {
          app.requireInstance();
          const data = await listWorkspaces(app.sdk, {
            limit: argv.limit,
            offset: argv.offset,
            query: argv.query || '',
          });
          const next = data.pagination.has_more
            ? `jsn workspaces list --limit ${data.pagination.limit} --offset ${data.pagination.offset + data.pagination.limit}`
            : '';
          const breadcrumbs = data.records.slice(0, 5).map(record => ({
            action: 'show',
            cmd: `jsn workspaces show ${record.path || record.sys_id}`,
            description: `Inspect ${record.title || record.sys_id}`,
          }));
          if (next) breadcrumbs.push({ action: 'next', cmd: next, description: 'Next page of workspaces' });
          defineFormatted(data, formatWorkspaceList(data));
          app.ok(data, {
            summary: `${data.count} workspace(s)${data.pagination.has_more ? ', more available' : ''}`,
            breadcrumbs,
          });
        }),
      })
      .command({
        command: 'show <identifier>',
        aliases: ['get'],
        describe: 'Show a workspace\'s app config, routes, screens, macroponents and page properties',
        builder: (y) => y
          .positional('identifier', { type: 'string', describe: 'Workspace path (e.g. "sow") or sys_id' })
          .option('routes', { type: 'number', default: 25, describe: 'Routes to read and list (1–200)' })
          .option('screens', { type: 'number', default: 5, describe: 'Screens to read per route (1–20)' })
          .option('properties', { type: 'number', default: 100, describe: 'Page properties to list (1–500)' })
          .option('dashboards', { type: 'number', default: 10, describe: 'Dashboards to list (1–50)' })
          .option('widgets', { type: 'number', default: 10, describe: 'Widgets to list per dashboard (1–50)' }),
        handler: wrap(async (argv, app) => {
          app.requireInstance();
          const identifier = argv.identifier;
          if (typeof identifier !== 'string' || !identifier.trim()) {
            throw errUsage('Provide a workspace path or sys_id.');
          }
          const data = await inspectWorkspace(app.sdk, identifier, {
            routes: argv.routes,
            screens: argv.screens,
            properties: argv.properties,
            dashboards: argv.dashboards,
            widgets: argv.widgets,
          });
          const partial = data.coverage.complete ? '' : ', partial';
          defineFormatted(data, formatWorkspace(data));
          app.ok(data, {
            summary: `${data.workspace.title || data.workspace.sys_id}: ${data.routes.length} route(s), `
              + `${data.page_properties.length} page propert${data.page_properties.length === 1 ? 'y' : 'ies'}${partial}`,
          });
        }),
      })
      .demandCommand(1, 'Specify a workspaces subcommand: list or show.'),
  };
}
