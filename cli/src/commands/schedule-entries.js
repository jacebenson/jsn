// `schedules entries list|add|update`: schedule entries (cmn_schedule_span) with their times in the
// schedule's own time zone. The profile's other verbs stay CRUD on cmn_schedule.
import { listEntries, addEntry, updateEntry, formatEntries, checkTimeZone, REPEATS, SHOW_AS } from '../schedules.js';
import { FormatAuto, FormatStyled } from '../output.js';

const TIMES = [
  'Times are wall clock in the schedule\'s time zone, YYYY-MM-DD HH:MM[:SS], with no Z or offset: 09:00 on a Australia/Melbourne schedule is 09:00 in Melbourne, whatever zone you or the instance are in. A floating schedule (no time zone) is read in each user\'s own zone.',
  'They are written as the platform stores them (20261207T090000) and read back. Entries the platform\'s form saved in UTC (ending in Z) are shown converted to the schedule\'s zone.',
].join('\n');
const view = (app, data) => {
  if ([FormatAuto, FormatStyled].includes(app.output.getFormat())) Object.defineProperty(data, '_formatted', { value: formatEntries(data), enumerable: false, configurable: true });
  return data;
};
const entryOptions = y => y
  .option('name', { type: 'string', describe: 'Entry name' })
  .option('start', { type: 'string', describe: 'Start, wall clock in the schedule\'s zone: "2026-12-07 09:00" (a date with --all-day)' })
  .option('end', { type: 'string', describe: 'End, same form; with --all-day defaults to the start date' })
  .option('all-day', { type: 'boolean', describe: 'Whole days: --start and --end are dates' })
  .option('type', { type: 'string', describe: 'Entry type, e.g. exclude (left out of the schedule), time_off, meeting' })
  .option('show-as', { type: 'string', choices: SHOW_AS, describe: 'How calendars show it' })
  .option('repeat', { type: 'string', choices: REPEATS, describe: 'How it repeats' })
  .option('days', { type: 'string', describe: 'With --repeat weekly: days, e.g. mon,wed,fri (defaults to the start date\'s day)' })
  .option('every', { type: 'number', describe: 'Repeat every N days, weeks, months or years' })
  .option('until', { type: 'string', describe: 'Last date it repeats, YYYY-MM-DD' })
  .option('notes', { type: 'string', describe: 'Notes' })
  .option('field', { alias: 'f', type: 'string', array: true, describe: 'Another entry field as name=value, e.g. monthly_type=nth; repeatable' });
const options = argv => ({ name: argv.name, start: argv.start, end: argv.end, allDay: argv.allDay ?? argv['all-day'], type: argv.type, showAs: argv.showAs ?? argv['show-as'],
  repeat: argv.repeat, days: argv.days, every: argv.every, until: argv.until, notes: argv.notes, field: argv.field });

export function withScheduleEntries(command, wrap) {
  const originalBuilder = command.builder;
  command.builder = (yargs) => originalBuilder(yargs).command({
    command: 'entries',
    describe: 'Schedule entries (cmn_schedule_span) with times in the schedule\'s time zone: list, add, update',
    builder: y => y.strict()
      .command({
        command: 'list <schedule>',
        describe: 'List a schedule\'s entries with start and end in the schedule\'s time zone, repeats and type',
        discoveryTasks: [{ phrases: ['schedule entries', 'cmn_schedule_span', 'business hours schedule', 'holiday schedule', 'what hours does a schedule cover'], args: ['<schedule>', '--json'], description: 'List a schedule\'s entries and their times' }],
        builder: sub => sub.strict().positional('schedule', { type: 'string', describe: 'Schedule name or sys_id' }).epilogue(TIMES),
        handler: wrap(async (argv, app) => {
          app.requireInstance();
          const data = await listEntries(app.sdk, argv.schedule);
          app.ok(view(app, data), { summary: `${data.schedule.name}: ${data.count} entr${data.count === 1 ? 'y' : 'ies'}${data.more ? ', more not shown' : ''}, times in ${data.schedule.time_zone || 'floating time'}` });
        }),
      })
      .command({
        command: 'add <schedule>',
        describe: 'Add an entry to a schedule, in the schedule\'s time zone',
        discoveryTasks: [{ phrases: ['add schedule entry', 'add a holiday to a schedule', 'create cmn_schedule_span', 'business hours 9 to 5'], args: ['<schedule>', '--name', '<name>', '--start', '<time>', '--end', '<time>'], description: 'Add an entry to a schedule' }],
        builder: sub => entryOptions(sub.strict().positional('schedule', { type: 'string', describe: 'Schedule name or sys_id' })).epilogue([TIMES,
          'Every option is checked before anything is sent; a refused entry writes nothing.',
          'Examples:',
          '  jsn schedules entries add "Melbourne support" --name "Weekdays 9-5" --start "2026-12-07 09:00" --end "2026-12-07 17:00" --repeat weekdays',
          '  jsn schedules entries add "AU holidays" --name "Christmas Day" --start 2026-12-25 --all-day --type exclude --repeat yearly',
        ].join('\n')),
        handler: wrap(async (argv, app) => {
          app.requireInstance();
          const data = await addEntry(app.sdk, argv.schedule, options(argv));
          app.ok(view(app, data), { summary: `Added and read back ${data.entry.name} (${data.entry.sys_id}) on ${data.schedule.name}: ${data.entry.start.time} to ${data.entry.end.time} ${data.entry.start.zone}`,
            breadcrumbs: [{ action: 'list', cmd: `jsn schedules entries list ${data.schedule.sys_id}`, description: 'List the schedule\'s entries' }] });
        }),
      })
      .command({
        command: 'update <entry>',
        describe: 'Change an entry by sys_id; --start and --end are rewritten together in the schedule\'s time zone',
        builder: sub => entryOptions(sub.strict().positional('entry', { type: 'string', describe: 'Entry sys_id' })).epilogue([TIMES,
          'Only the options given change. Give --start and --end together (or --start with --all-day), so an entry the form saved in UTC is not left half in each form.',
          'Example: jsn schedules entries update 0a1b... --start "2026-12-07 08:30" --end "2026-12-07 17:30"',
        ].join('\n')),
        handler: wrap(async (argv, app) => {
          app.requireInstance();
          const data = await updateEntry(app.sdk, argv.entry, options(argv));
          app.ok(view(app, data), { summary: `Updated and read back ${data.entry.name} (${data.entry.sys_id}) on ${data.schedule.name}: ${data.entry.start.time} to ${data.entry.end.time} ${data.entry.start.zone}` });
        }),
      })
      .demandCommand(1, 'Specify an entries action: list, add or update'),
  });
  if (Array.isArray(command.discovery?.benefits)) command.discovery.benefits.push('Schedule entries in the schedule\'s own time zone: jsn schedules entries list|add|update');
  return command;
}

export const validateScheduleFields = async (data, app) => {
  if (Object.hasOwn(data, 'time_zone')) await checkTimeZone(app.sdk, data.time_zone);
};
