import { deferredFamilyDefinition } from '../command-families.js';
import { WIDGET_KINDS } from '../dashboards-write.js';
import {
  listVisualizations, formatVisualizationList, showVisualization, formatVisualization,
  planCreate, applyCreate, planUpdate, applyUpdate, planShare, applyShare, planDelete, applyDelete,
} from '../visualizations.js';

const formatted = (data, text) => Object.defineProperty(data, '_formatted', { value: text, enumerable: false, configurable: true });
const yesOption = y => y.option('yes', { type: 'boolean', default: false, describe: 'Write the change; without it, only the preview' });
const positional = y => y.positional('visualization', { type: 'string', describe: 'Visualisation sys_id or exact name' });
const subjects = y => y
  .option('user', { type: 'string', describe: 'User name or sys_id' })
  .option('group', { type: 'string', describe: 'Group name or sys_id' })
  .option('role', { type: 'string', describe: 'Role name or sys_id' });

// Preview unless --yes; then write, read back and report.
async function run(argv, app, plan, { label, would, done, apply, show }) {
  if (!argv.yes) {
    const data = { preview: true, ...show(plan) };
    formatted(data, `Would ${would(plan)}.\nNothing written. Add --yes to write.`);
    return app.ok(data, { summary: `Preview: would ${label}; nothing written` });
  }
  const result = await apply(app.sdk, plan);
  const data = { done: true, ...show(plan), result };
  formatted(data, `${done(plan, result)}; read back.`);
  app.ok(data, { summary: `${done(plan, result)}; read back` });
}

async function share(argv, app, verb) {
  app.requireInstance();
  const plan = await planShare(app, argv, verb);
  const who = `${plan.subject.type} ${plan.subject.name}`;
  const rights = ['read', ...(plan.wanted.write === 'true' ? ['write'] : []), ...(plan.wanted.can_share === 'true' ? ['share'] : [])].join(', ');
  await run(argv, app, plan, {
    label: `${verb} "${plan.visualization.name}"`,
    would: p => p.action === 'delete' ? `remove permission ${p.row.sys_id} for ${who} on "${p.visualization.name}"` : `${p.action === 'update' ? 'change' : 'give'} ${who} ${rights} on "${p.visualization.name}"`,
    done: p => p.action === 'delete' ? `Removed ${who}'s permission on "${p.visualization.name}"` : `${who} can ${rights} "${p.visualization.name}"`,
    apply: applyShare,
    show: p => ({ action: p.action, visualization: p.visualization, subject: p.subject, current: p.row, ...(p.action === 'delete' ? {} : { rights: p.wanted }) }),
  });
}

export function visualizationsCmd(wrap) {
  return {
    ...deferredFamilyDefinition('visualizations'),
    builder: yargs => yargs.strict()
      .command({
        command: 'list',
        aliases: ['ls'],
        describe: 'List library visualisations (par_visualization): name, type, scope',
        builder: y => y
          .option('limit', { alias: 'l', type: 'number', default: 20, describe: 'Page size (1-100)' })
          .option('offset', { type: 'number', default: 0, describe: 'Starting result offset' })
          .option('query', { type: 'string', describe: 'Encoded query on par_visualization (e.g. "active=true^nameLIKEincident")' }),
        handler: wrap(async (argv, app) => {
          app.requireInstance();
          const data = await listVisualizations(app.sdk, { limit: argv.limit, offset: argv.offset, query: argv.query || '' });
          formatted(data, formatVisualizationList(data));
          app.ok(data, { summary: `${data.count} visualisation(s)${data.pagination.has_more ? ', more available' : ''}`, breadcrumbs: data.records.slice(0, 3).map(item => ({ action: 'show', cmd: `jsn visualizations show ${item.sys_id}`, description: `What ${item.name} reads, who has it and where it is used` })) });
        }),
      })
      .command({
        command: 'show <visualization>',
        aliases: ['get', 'usage', 'access'],
        describe: 'Show what a visualisation reads, who it is shared with, and the dashboards and scheduled exports that use it; with --user, that user\'s rights and why',
        builder: y => positional(y)
          .option('user', { type: 'string', describe: 'Also say what this user (name or sys_id) can do with it, and which row or role gives it' }),
        handler: wrap(async (argv, app) => {
          app.requireInstance();
          const data = await showVisualization(app.sdk, argv.visualization, { user: argv.user });
          formatted(data, formatVisualization(data));
          app.ok(data, { summary: `${data.visualization.name}: on ${data.usage.dashboards.length} dashboard(s), ${data.permissions.length} permission row(s)` });
        }),
      })
      .command({
        command: 'create',
        describe: 'Create a library visualisation: a score, bar, donut or list over a table, owned by you; previews unless --yes, then reads it back',
        builder: y => yesOption(y
          .option('name', { type: 'string', demandOption: true, describe: 'Name, unused by any other visualisation' })
          .option('type', { type: 'string', choices: WIDGET_KINDS, demandOption: true, describe: 'score (one number), bar or donut (grouped), list (records)' })
          .option('table', { type: 'string', demandOption: true, describe: 'Table it reads, such as incident' })
          .option('filter', { type: 'string', describe: 'Encoded query it applies' })
          .option('metric', { type: 'string', describe: 'score, bar, donut: COUNT (default), SUM, AVG, MIN or MAX' })
          .option('field', { type: 'string', describe: 'Number field for SUM, AVG, MIN or MAX' })
          .option('group-by', { type: 'string', describe: 'bar, donut: field to group by' })
          .option('columns', { type: 'string', describe: 'list: comma-separated fields' })
          .option('description', { type: 'string', describe: 'Description' }))
          .epilogue('Writes par_visualization and an owner par_visualization_permission row for the profile\'s user. Place it on a dashboard with jsn dashboards add-widget <dashboard> --visualization <name>.'),
        handler: wrap(async (argv, app) => {
          app.requireInstance();
          await run(argv, app, await planCreate(app, argv), {
            label: 'create a visualisation',
            would: p => `create ${p.type} visualisation "${p.name}" reading ${p.reads.map(item => item.table).join(', ')}, owned by ${p.owner.user_name}`,
            done: (p, back) => `Created visualisation "${p.name}" [${back.visualization.sys_id}]`,
            apply: applyCreate,
            show: p => ({ action: 'create', name: p.name, type: p.type, component: p.component, owner: p.owner, properties: p.props }),
          });
        }),
      })
      .command({
        command: 'update <visualization>',
        describe: 'Rename a visualisation, change its description, active flag, or the filter of its one table source; previews unless --yes',
        builder: y => yesOption(positional(y)
          .option('name', { type: 'string', describe: 'New name' })
          .option('description', { type: 'string', describe: 'New description' })
          .option('active', { type: 'string', choices: ['true', 'false'], describe: 'Make it active or inactive' })
          .option('filter', { type: 'string', describe: 'New encoded query for its table data source' })),
        handler: wrap(async (argv, app) => {
          app.requireInstance();
          await run(argv, app, await planUpdate(app, argv), {
            label: 'update a visualisation',
            would: p => `change ${Object.keys(p.changes).map(key => key === 'properties' ? `filter "${p.before.filter}" -> "${p.filter}"` : `${key} "${p.before[key]}" -> "${p.changes[key]}"`).join(', ')} on "${p.name}"`,
            done: p => `Updated visualisation "${p.name}" [${p.sys_id}]`,
            apply: applyUpdate,
            show: p => ({ action: 'update', sys_id: p.sys_id, before: p.before, changes: Object.fromEntries(Object.entries(p.changes).map(([key, value]) => key === 'properties' ? ['filter', p.filter] : [key, value])) }),
          });
        }),
      })
      .command({
        command: 'share <visualization>',
        describe: 'Share a visualisation with a user, group or role, to view, or also to edit (--write) and share on (--share); previews unless --yes',
        builder: y => yesOption(subjects(positional(y)).option('write', { type: 'boolean', describe: 'Also let them edit it' }).option('share', { type: 'boolean', describe: 'Also let them share it' })),
        handler: wrap((argv, app) => share(argv, app, 'share')),
      })
      .command({
        command: 'unshare <visualization>',
        describe: 'Remove the row that shares a visualisation with a user, group or role; previews unless --yes',
        builder: y => yesOption(subjects(positional(y))),
        handler: wrap((argv, app) => share(argv, app, 'unshare')),
      })
      .command({
        command: 'delete <visualization>',
        describe: 'Delete a visualisation no dashboard or scheduled export uses, with its permission rows; previews unless --yes',
        builder: y => yesOption(positional(y)),
        handler: wrap(async (argv, app) => {
          app.requireInstance();
          await run(argv, app, await planDelete(app, argv), {
            label: 'delete a visualisation',
            would: p => `delete visualisation "${p.visualization.name}" [${p.visualization.sys_id}] and its ${p.permissions} permission row(s)`,
            done: p => `Deleted visualisation "${p.visualization.name}"`,
            apply: applyDelete,
            show: p => ({ action: 'delete', visualization: p.visualization, permissions: p.permissions }),
          });
        }),
      })
      .demandCommand(1, 'Specify a visualizations subcommand: list, show, create, update, share, unshare or delete.'),
  };
}
