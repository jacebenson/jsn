import process from 'node:process';
import { deferredFamilyDefinition } from '../command-families.js';
import { errUsage } from '../errors.js';
import { listSlas, showSla, taskSlas, formatSlas } from '../slas.js';
import { whySlas, formatSlaWhy } from '../slas-why.js';
import { repairSlas, formatSlaRepair, REPAIR_LIMIT } from '../slas-repair.js';
import { buildRerunCommand } from '../helpers.js';

export function slasCmd(wrap) {
  const respond = (app, data, mode, summary, breadcrumbs) => {
    Object.defineProperty(data, '_formatted', { value: formatSlas(data, mode), enumerable: false });
    app.ok(data, { summary, ...(breadcrumbs ? { breadcrumbs } : {}) });
  };
  return {
    ...deferredFamilyDefinition('slas'),
    builder: y => y.strict().middleware(argv => {
      if (argv.subcommand) throw errUsage(`Unknown slas subcommand: ${argv.subcommand}`);
    }).command({ command: 'list', describe: 'List SLA definitions with their table, type, duration, schedule, active flag and scope',
      builder: sub => sub.option('table', { type: 'string', describe: 'Only definitions for this table (collection), e.g. incident' })
        .option('active', { type: 'boolean', describe: 'Only active definitions (--no-active: only inactive)' })
        .option('limit', { type: 'number', default: 50, describe: 'Page size (1–200)' })
        .option('offset', { type: 'number', default: 0, describe: 'Nonnegative page offset' }),
      handler: wrap(async (argv, app) => {
        app.requireInstance();
        const data = await listSlas(app.sdk, { table: argv.table, active: argv.active, limit: argv.limit, offset: argv.offset });
        respond(app, data, 'list', `${data.count} SLA definition(s)${data.pagination.has_more ? ', more available' : ''}`);
      }),
    }).command({ command: 'show <definition>', describe: 'Show one SLA definition: start, pause, stop, reset and cancel conditions, schedule, time zone source, retroactive start and flow',
      builder: sub => sub.positional('definition', { type: 'string', describe: 'SLA definition name or 32-character sys_id' }),
      handler: wrap(async (argv, app) => {
        app.requireInstance();
        const data = await showSla(app.sdk, argv.definition);
        // Machine JSON drops breadcrumbs, so the pointer to the definition's versions is in the data too.
        data.note = `To put back an earlier version of this definition, list its versions with jsn records versions contract_sla ${data.sys_id}, then revert to one with jsn records revert contract_sla ${data.sys_id} --version <version>.`;
        respond(app, data, 'show', `${data.name} on ${data.table}${data.active ? '' : ' (inactive)'}`, [{ action: 'versions', cmd: `jsn records versions contract_sla ${data.sys_id}`, description: 'List the definition\'s versions; jsn records revert --version puts one back' }]);
      }),
    }).command({ command: 'task <task>', describe: 'List the task SLAs on one record: stage, breach, start and breach times, business elapsed and time left',
      builder: sub => sub.positional('task', { type: 'string', describe: 'Task number (INC0010001) or 32-character task sys_id' }),
      handler: wrap(async (argv, app) => {
        app.requireInstance();
        const data = await taskSlas(app.sdk, argv.task);
        respond(app, data, 'task', `${data.task.number || data.task.sys_id}: ${data.count} task SLA(s)${data.count ? `, ${data.breached} breached` : ''}${data.breach_unknown ? `, ${data.breach_unknown} breach unknown` : ''}${data.more ? ', more not shown' : ''}`);
      }),
    }).command({ command: 'why <task> [definition]', describe: 'Test whether each active SLA definition on a record\'s table would attach to it now, and whether its start, pause and stop conditions match',
      builder: sub => sub.positional('task', { type: 'string', describe: 'Task number (INC0010001) or 32-character task sys_id' })
        .positional('definition', { type: 'string', describe: 'Only this SLA definition, by name or sys_id, active or not' })
        .epilogue([
          'Read-only: one background script loads the record and each definition and tests its condition strings with the call the SLA engine\'s SLAConditionBase makes, honouring com.snc.sla.condition.case_sensitive. The script writes nothing and records no rollback context; the instance logs the run in its script execution history, as it does every background script. Needs a profile that can run background scripts.',
          'Conditions are tested against the record as saved. The engine tests them while a record is being saved, so a changes operator (VALCHANGES, CHANGESFROM, CHANGESTO) reads as no match here.',
          'A definition with its own condition class is decided by that class, so only its condition strings are tested. Contract and service offering rules are not tested.',
        ].join('\n')),
      handler: wrap(async (argv, app) => {
        app.requireInstance();
        const data = await whySlas(app.sdk, { task: argv.task, definition: argv.definition });
        Object.defineProperty(data, '_formatted', { value: formatSlaWhy(data), enumerable: false });
        app.ok(data, { summary: `${data.task.number || data.task.sys_id}: ${data.count} SLA definition(s) tested, ${data.attached} attached${data.more ? ', more not tested' : ''}` });
      }),
    }).command({ command: 'repair <tasks..>', describe: 'Rebuild the task SLAs on records from their history with the platform\'s SLARepair, as the Repair SLAs link does; preview by default',
      discoveryTasks: [{ phrases: ['repair sla', 'reattach sla', 'missing sla', 'sla did not attach'], args: ['INC0010001'], description: 'Preview rebuilding a record\'s task SLAs; --yes repairs' }],
      builder: sub => sub.positional('tasks', { type: 'string', array: true, describe: `Task numbers (INC0010001) or 32-character task sys_ids, up to ${REPAIR_LIMIT}` })
        .option('yes', { type: 'boolean', default: false, describe: 'Repair them; without --yes, preview only' })
        .epilogue([
          'Without --yes: finds each record, then runs jsn slas why on it (a read-only background script) and lists its task SLAs and the definitions a repair would attach. Nothing is written.',
          'With --yes: one background script calls the platform\'s SLARepair.repairBySysId for each record, as the task form\'s Repair SLAs link does. That deletes every task SLA on the record and rebuilds them from its history, so start and breach times come from when each condition matched; SLA flows run again and can send notifications, and the platform writes an SLA repair log. The script is fixed inside jsn and runs with a rollback context; jsn reads the task SLAs back and reports per record what was added and removed.',
          'Refuses, writing nothing, when a record is missing or its number is shared by two tables, when com.snc.sla.repair.enabled is not true, or when a record has more than 100 definitions or task SLAs. A record named twice is repaired once. Exits 1 when a record was not repaired, its task SLAs were not rebuilt, or a definition the preview expected is still missing.',
          'A repair replays history with the definitions as they are now, so fix a definition first and repair after. Needs a write profile that can run background scripts (admin).',
        ].join('\n')),
      handler: wrap(async (argv, app) => {
        app.requireInstance();
        const data = await repairSlas(app.sdk, { tasks: argv.tasks, yes: argv.yes === true });
        // Machine JSON drops breadcrumbs, so the exact rerun, by sys_id, is in the data too.
        if (data.dry_run) data.rerun = buildRerunCommand(argv, { rerun: ['slas', 'repair', ...data.records.map(r => r.task.sys_id), '--yes'] });
        Object.defineProperty(data, '_formatted', { value: formatSlaRepair(data), enumerable: false });
        if (data.dry_run) {
          const summary = `Dry run: would repair the task SLAs on ${data.count} record(s), attaching ${data.missing} missing SLA(s); nothing written`;
          return app.ok(data, { summary, breadcrumbs: [{ action: 'repair', cmd: data.rerun, description: 'Repair these records\' task SLAs' }] });
        }
        app.ok(data, { summary: `Repaired the task SLAs on ${data.repaired} of ${data.count} record(s)` });
        if (!data.ok) process.exitCode = 1;
      }),
    }),
  };
}
