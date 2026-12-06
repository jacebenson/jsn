import fs from 'node:fs';
import { listPlaybooks, showPlaybook, createPlaybook, searchPlaybookActivities } from '../playbooks.js';
import { declareCapabilities } from '../capabilities.js';
import { assertMutationScope } from '../intended-context.js';

declareCapabilities('playbooks', { queryTable: 'sys_pd_process_definition', transactionScopeOption: 'scope', mutationSubcommands: ['create'] });

export function playbooksCmd(wrap) {
  return {
    command: 'playbooks <action>',
    describe: 'Manage Process Automation Designer playbooks (sys_pd_process_definition)',
    builder: yargs => yargs
      .command({
        command: 'list',
        aliases: ['ls'],
        describe: 'List playbooks',
        builder: y => y
          .option('query', { alias: 'q', type: 'string', default: '', describe: 'Encoded query' })
          .option('limit', { alias: 'l', type: 'number', default: 50, describe: 'Max records' }),
        handler: wrap(async (argv, app) => {
          app.requireInstance();
          const playbooks = await listPlaybooks(app.sdk, { query: argv.query, limit: argv.limit });
          app.ok({ count: playbooks.length, playbooks }, {
            summary: `${playbooks.length} playbook(s)`,
          });
        }),
      })
      .command({
        command: 'show <identifier>',
        aliases: ['get'],
        describe: 'Show a playbook, its stages (lanes), and activities',
        builder: y => y.positional('identifier', { type: 'string', describe: 'Playbook label, name, or sys_id' }),
        handler: wrap(async (argv, app) => {
          app.requireInstance();
          const result = await showPlaybook(app.sdk, argv.identifier);
          const label = result.playbook.label?.display_value || result.playbook.label?.value || result.playbook.label || argv.identifier;
          const sysId = result.playbook.sys_id?.value || result.playbook.sys_id;
          app.ok(result, {
            summary: `Playbook "${label}" (${sysId}) — ${result.lanes.length} stage(s), ${result.activities.length} activity(ies)`,
          });
        }),
      })
      .command({
        command: 'create',
        describe: 'Create a draft Standard Playbook via snPdDataManager GraphQL',
        builder: y => y
          .option('data', { type: 'string', describe: 'Playbook manifest as inline JSON' })
          .option('data-file', { type: 'string', describe: 'Read playbook manifest from a JSON file' })
          .option('label', { type: 'string', describe: 'Playbook label' })
          .option('description', { type: 'string', default: '', describe: 'Playbook description' })
          .option('table', { type: 'string', describe: 'Parent table for record_driven execution' })
          .option('execution-type', { type: 'string', describe: 'Execution type (record_driven or standalone)' })
          .option('scope', { type: 'string', describe: 'Application scope (default: global)' }),
        handler: wrap(async (argv, app) => {
          app.requireInstance();
          const dataFile = argv.dataFile ?? argv['data-file'];
          const manifest = (argv.data || dataFile)
            ? JSON.parse(dataFile ? fs.readFileSync(dataFile, 'utf8') : argv.data)
            : {
                label: argv.label,
                description: argv.description,
                table: argv.table,
                executionType: argv.executionType ?? argv['execution-type'],
                scope: argv.scope,
              };
          // An explicit --scope is the transaction scope the guard proved; a manifest or the Global default is checked here.
          if (argv.data || dataFile || argv.scope === undefined) assertMutationScope(app.mutationContext, manifest.scope || 'global', 'Playbook manifest');
          const created = await createPlaybook(app.sdk, app.getEffectiveInstance(), manifest);
          const p = created.process;
          app.ok(created, {
            summary: `Created draft playbook "${p.label.value}" (${p.sysId.value})`,
          });
        }),
      })
      .command({
        command: 'activities <term>',
        describe: 'Search Playbook activity definitions via the activity picker',
        builder: y => y.positional('term', { type: 'string', describe: 'Search term' }),
        handler: wrap(async (argv, app) => {
          app.requireInstance();
          const result = await searchPlaybookActivities(app.sdk, app.getEffectiveInstance(), argv.term);
          app.ok({ term: argv.term, result }, {
            summary: `Playbook activity search for "${argv.term}"`,
          });
        }),
      })
      .demandCommand(1, 'Specify a playbooks action: list, show, create, or activities'),
  };
}
