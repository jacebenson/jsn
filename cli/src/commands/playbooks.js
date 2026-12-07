import fs from 'node:fs';
import {
  listPlaybooks,
  showPlaybook,
  createPlaybook,
  updatePlaybook,
  listPlaybookExecutions,
  showPlaybookExecution,
  searchPlaybookActivities,
} from '../playbooks.js';
import { declareCapabilities } from '../capabilities.js';
import { assertMutationScope } from '../intended-context.js';

declareCapabilities('playbooks', {
  queryTable: argv => argv._?.[1] === 'executions' ? 'sys_pd_context' : 'sys_pd_process_definition',
  transactionScopeOption: 'scope',
  mutationSubcommands: ['create', 'update'],
  mutationReadOnlyFlags: { update: ['dry-run'] },
});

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
        command: 'update <identifier>',
        describe: 'Update a playbook, its stages (lanes), and activities via updateProcessData GraphQL',
        builder: y => y
          .positional('identifier', { type: 'string', describe: 'Playbook label, name, or sys_id' })
          .option('data', { type: 'string', describe: 'Update payload as inline JSON (lanes/stages, activities, process)' })
          .option('data-file', { type: 'string', describe: 'Read update payload from a JSON file' })
          .option('label', { type: 'string', describe: 'Updated playbook label' })
          .option('description', { type: 'string', describe: 'Updated playbook description' })
          .option('dry-run', { type: 'boolean', default: false, describe: 'Preview updateProcessData payload without writing' }),
        handler: wrap(async (argv, app) => {
          app.requireInstance();
          const dataFile = argv.dataFile ?? argv['data-file'];
          const base = (argv.data || dataFile)
            ? JSON.parse(dataFile ? fs.readFileSync(dataFile, 'utf8') : argv.data)
            : {};
          const patch = {
            ...base,
            ...(argv.label !== undefined ? { label: argv.label } : {}),
            ...(argv.description !== undefined ? { description: argv.description } : {}),
          };
          const dryRun = argv['dry-run'] === true || argv.dryRun === true;
          const result = await updatePlaybook(app.sdk, app.getEffectiveInstance(), argv.identifier, patch, { dryRun });
          if (dryRun) {
            app.ok(result, {
              summary: `Dry-run update for playbook "${argv.identifier}" (${result.variables.lanes.length} stage(s), ${result.variables.activities.length} activity(ies))`,
            });
            return;
          }
          const p = result.process;
          app.ok(result, {
            summary: `Updated playbook "${p.label.value}" (${p.sysId.value}) — ${(result.lanes || []).length} stage(s), ${(result.activities || []).length} activity(ies)`,
          });
        }),
      })
      .command({
        command: 'executions',
        aliases: ['runs', 'contexts'],
        describe: 'List or inspect playbook executions from sys_pd_context',
        builder: y => y
          .usage('Usage: jsn playbooks executions [show <context>] [options]')
          .command({
            command: 'show <context>',
            describe: 'Show one playbook execution from sys_pd_context',
            builder: sub => sub.positional('context', { type: 'string', describe: 'Execution sys_id (sys_pd_context)' }),
            handler: wrap(async (argv, app) => {
              app.requireInstance();
              const data = await showPlaybookExecution(app.sdk, argv.context);
              const name = data.execution.name?.display_value || data.execution.name?.value || data.execution.name || argv.context;
              const state = data.execution.state?.display_value || data.execution.state?.value || data.execution.state || 'unknown';
              app.ok(data, {
                summary: `Playbook execution "${name}" (${argv.context}): ${state}`,
              });
            }),
          })
          .option('playbook', { type: 'string', describe: 'Filter executions by playbook label, name, or sys_id' })
          .option('state', { type: 'string', describe: 'Filter by execution state (e.g. IN_PROGRESS, COMPLETE, ERROR)' })
          .option('query', { alias: 'q', type: 'string', default: '', describe: 'Encoded query' })
          .option('since', { type: 'string', describe: 'Only executions created on or after this timestamp' })
          .option('until', { type: 'string', describe: 'Only executions created on or before this timestamp' })
          .option('active', { type: 'boolean', default: false, describe: 'Only unfinished executions (NEW, IN_PROGRESS, WAITING, PAUSED)' })
          .option('limit', { alias: 'l', type: 'number', default: 50, describe: 'Max executions' }),
        handler: wrap(async (argv, app) => {
          app.requireInstance();
          const data = await listPlaybookExecutions(app.sdk, {
            playbook: argv.playbook,
            state: argv.state,
            query: argv.query,
            since: argv.since,
            until: argv.until,
            active: argv.active,
            limit: argv.limit,
          });
          app.ok(data, {
            summary: `${data.count} playbook execution(s)`,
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
      .demandCommand(1, 'Specify a playbooks action: list, show, create, update, executions, or activities'),
  };
}
