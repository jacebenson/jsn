import { deferredFamilyDefinition } from '../command-families.js';
import { errUsage } from '../errors.js';
import { formatStatus, migrationStatus } from '../pa-migration.js';

export function pamigrationCmd(wrap) {
  return {
    ...deferredFamilyDefinition('pamigration'),
    builder: y => y.strict().middleware(argv => {
      if (argv.subcommand) throw errUsage(`Unknown pamigration subcommand: ${argv.subcommand}`);
    }).command({ command: 'status', describe: 'What the Core UI to Platform Analytics migration has done: its properties, the summary the Migration Center shows, bridge rows, ACLs turned off, and what is not migrated yet',
      builder: sub => sub.option('limit', { type: 'number', default: 20, describe: 'Most rows to list from each bridge table, newest first (1-200)' })
        .epilogue([
          'Counts follow global.MigrationStats, the script include behind the Migration Center summary: a dashboard is fully migrated when its latest bridge row has no compatibility mode and names a Platform Analytics dashboard, and partially migrated when that row has a compatibility mode.',
          'Not migrated yet counts the pa_dashboards and pa_widgets rows that no bridge row names. Every count is a Stats API aggregate; an ACL that hides rows lowers it.',
        ].join('\n')),
      handler: wrap(async (argv, app) => {
        app.requireInstance();
        const data = await migrationStatus(app.sdk, { limit: argv.limit });
        Object.defineProperty(data, '_formatted', { value: formatStatus(data), enumerable: false });
        const { dashboards, widgets } = data.not_migrated;
        app.ok(data, { summary: `${data.summary.dashboard_total} dashboard(s) migrated; ${dashboards.without_bridge_row} of ${dashboards.total} Core UI dashboard(s) and ${widgets.without_bridge_row} of ${widgets.total} PA widget(s) not migrated` });
      }),
    }),
  };
}
