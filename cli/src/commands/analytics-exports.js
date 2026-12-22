import { deferredFamilyDefinition } from '../command-families.js';
import { listExports, showExport, formatExport, planCreate, applyCreate, planTarget, applyTarget, mailNote } from '../analytics-exports.js';

const formatted = (data, text) => Object.defineProperty(data, '_formatted', { value: text, enumerable: false, configurable: true });
const yesOption = y => y.option('yes', { type: 'boolean', default: false, describe: 'Do it; without it, only the preview' });
const schedule = y => y.positional('schedule', { type: 'string', describe: 'Scheduled export sys_id or exact name' });

async function act(argv, app, verb) {
  app.requireInstance();
  const plan = await planTarget(app, argv, verb);
  const what = verb === 'run' ? `run "${plan.item.name}" now` : verb === 'delete' ? `delete "${plan.item.name}" with its ${plan.item.items.length} export item(s) and its notification` : `change ${Object.entries(plan.changes).map(([key, value]) => `${key} to ${JSON.stringify(value)}`).join(' and ')} on "${plan.item.name}"`;
  if (!argv.yes) {
    const data = { preview: true, action: verb, schedule: plan.item, ...(plan.changes ? { changes: plan.changes } : {}), ...(plan.mail ? { mail: { ...plan.mail, note: mailNote(plan.mail, false) } } : {}) };
    formatted(data, `Would ${what}.${plan.mail ? `\n${data.mail.note}` : ''}\nNothing done. Add --yes to do it.`);
    return app.ok(data, { summary: `Preview: would ${verb} "${plan.item.name}"` });
  }
  const result = await applyTarget(app.sdk, plan);
  // Mail is said to have gone out only for a run that showed a job or an email.
  const data = { done: true, action: verb, schedule: plan.item, result, ...(plan.mail ? { mail: { ...plan.mail, note: mailNote(plan.mail, Boolean(result?.job || result?.email)) } } : {}) };
  const said = verb === 'run' ? `${result.job ? `Ran "${plan.item.name}": job ${result.job.number} ${result.finished ? result.job.status : `still ${result.job.status || 'starting'} after 20 seconds`}`
      : result.email ? `Ran "${plan.item.name}": its email is queued (sys_email ${result.email.sys_id}, ${result.email.state || result.email.type})`
        : `Started "${plan.item.name}"; no export job or email appeared within 20 seconds, so the run is not confirmed`}. ${data.mail.note}` : verb === 'delete' ? `Deleted "${plan.item.name}"; checked gone` : `Updated "${plan.item.name}"; read back`;
  formatted(data, said);
  app.ok(data, { summary: said });
}

export function analyticsExportsCmd(wrap) {
  return {
    ...deferredFamilyDefinition('analytics-exports'),
    builder: yargs => yargs.strict()
      .command({
        command: 'list',
        aliases: ['ls'],
        describe: 'List scheduled exports of dashboards and visualisations: what each sends, to whom, when, and its last run',
        builder: y => y
          .option('limit', { alias: 'l', type: 'number', default: 20, describe: 'Page size (1-50)' })
          .option('offset', { type: 'number', default: 0, describe: 'Starting result offset' })
          .option('query', { type: 'string', describe: 'Encoded query on sysauto_par' }),
        handler: wrap(async (argv, app) => {
          app.requireInstance();
          const data = await listExports(app.sdk, { limit: argv.limit, offset: argv.offset, query: argv.query || '' });
          formatted(data, data.records.length ? data.records.map(formatExport).join('\n\n') : 'No scheduled exports.');
          app.ok(data, { summary: `${data.count} scheduled export(s)` });
        }),
      })
      .command({
        command: 'show <schedule>',
        aliases: ['get'],
        describe: 'Show a scheduled export: its items, recipients, schedule, next run and recent runs',
        builder: schedule,
        handler: wrap(async (argv, app) => {
          app.requireInstance();
          const data = await showExport(app.sdk, argv.schedule);
          formatted(data, formatExport(data));
          app.ok(data, { summary: `${data.name}: ${data.items.length} item(s)` });
        }),
      })
      .command({
        command: 'create',
        describe: 'Schedule an export of dashboards and visualisations to users and groups; previews unless --yes',
        builder: y => yesOption(y
          .option('name', { type: 'string', demandOption: true, describe: 'Schedule name, unused' })
          .option('dashboard', { type: 'string', array: true, describe: 'Dashboard to send (sys_id or exact name; repeatable)' })
          .option('visualization', { type: 'string', array: true, describe: 'Visualisation to send (repeatable)' })
          .option('user', { type: 'string', array: true, describe: 'User to send it to (user name or sys_id; repeatable)' })
          .option('group', { type: 'string', array: true, describe: 'Group to send it to (repeatable)' })
          .option('run', { type: 'string', choices: ['daily', 'weekly', 'monthly', 'on_demand'], demandOption: true, describe: 'When it runs' })
          .option('time', { type: 'string', describe: 'Time of day, HH:MM:SS (default 08:00:00)' })
          .option('dashboard-type', { type: 'string', choices: ['pdf', 'ppt'], describe: 'Dashboard file type (default pdf)' })
          .option('visualization-type', { type: 'string', choices: ['pdf', 'png', 'jpeg', 'csv', 'xls', 'xlsx'], describe: 'Visualisation file type (default pdf)' })
          .option('subject', { type: 'string', describe: 'Email subject (default the name)' })
          .option('message', { type: 'string', describe: 'Email message' })
          .option('active', { type: 'string', choices: ['true', 'false'], describe: 'Active (default true)' }))
          .epilogue('Sends only to instance users and groups, never to typed addresses. Goes through the /api/now/par_scheduled_export API the Schedule export screen uses.'),
        handler: wrap(async (argv, app) => {
          app.requireInstance();
          const plan = await planCreate(app, argv);
          const what = `"${plan.name}": ${[...plan.dashboards.map(item => `dashboard ${item.name}`), ...plan.visualizations.map(item => `visualisation ${item.name}`)].join(', ')} ${argv.run} to ${[...plan.users.map(item => item.name), ...plan.groups.map(item => `group ${item.name}`)].join(', ')}`;
          if (!argv.yes) {
            const data = { preview: true, action: 'create', name: plan.name, request: plan.body };
            formatted(data, `Would schedule ${what}.\nNothing written. Add --yes to write.`);
            return app.ok(data, { summary: `Preview: would schedule "${plan.name}"; nothing written` });
          }
          const back = await applyCreate(app.sdk, plan);
          const data = { done: true, action: 'create', schedule: back };
          formatted(data, `Scheduled ${what} [${back.sys_id}]; read back.`);
          app.ok(data, { summary: `Scheduled "${plan.name}"; read back` });
        }),
      })
      .command({
        command: 'update <schedule>',
        describe: 'Rename a scheduled export or turn it on or off, keeping its items and recipients; previews unless --yes',
        builder: y => yesOption(schedule(y).option('name', { type: 'string', describe: 'New name' }).option('active', { type: 'string', choices: ['true', 'false'], describe: 'Turn it on or off' })),
        handler: wrap((argv, app) => act(argv, app, 'update')),
      })
      .command({
        command: 'run <schedule>',
        describe: 'Run a scheduled export now, as Execute now does, and report the export job it starts; previews unless --yes',
        builder: y => yesOption(schedule(y)).epilogue('The preview and the run read glide.email.smtp.active and count the people the schedule sends to: with outbound mail on, a run emails them.'),
        handler: wrap((argv, app) => act(argv, app, 'run')),
      })
      .command({
        command: 'delete <schedule>',
        describe: 'Delete a scheduled export with its export items and notification; previews unless --yes',
        builder: y => yesOption(schedule(y)),
        handler: wrap((argv, app) => act(argv, app, 'delete')),
      })
      .demandCommand(1, 'Specify an analytics-exports subcommand: list, show, create, update, run or delete.'),
  };
}
