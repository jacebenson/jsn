import { STATES, listRuns, showRun } from '../../discovery-runs.js';
import { more, named, notes, respond, section } from './shared.js';

const line = r => `${r.number} [${r.sys_id}] ${r.state || '-'}, ${r.source || '-'}, ${r.created} UTC, ${r.probes_completed ?? '-'} of ${r.probes_started ?? '-'} probes done${r.schedule ? `, schedule ${named(r.schedule)}` : ''}`;
const device = r => `${r.ip || '-'} ${r.classified_as ?? 'not classified'}, ${r.ci ? `CI ${named(r.ci)}` : 'no CI'}${r.last_state ? ` (${r.last_state})` : ''}${r.issues ? `, ${r.issues} issue(s)` : ''}`;
export const formatRuns = d => `${d.records.length ? d.records.map(line).join('\n') : 'No Discovery runs.'}${more(d)}`;
export const formatRun = d => [line(d), ...(d.description ? [d.description] : []), section('Devices', d.devices, device), ...notes(d)].join('\n');

export const runsNouns = () => [{ noun: 'runs', aliases: ['run'], describe: 'Discovery runs (discovery_status) and the devices each scanned', subcommands: [
  { command: 'list', aliases: ['ls'], describe: 'List Discovery runs, newest first, with their state and probe counts',
    builder: y => y.option('state', { type: 'string', choices: STATES, describe: 'Only runs in this state' })
      .option('query', { type: 'string', describe: 'Extra encoded query on the table' })
      .option('limit', { alias: 'l', type: 'number', default: 20, describe: 'Page size, 1 to 100' })
      .option('offset', { type: 'number', default: 0, describe: 'Rows to skip' })
      .epilogue('Times are UTC.'),
    handler: async (argv, app) => {
      const data = await listRuns(app.sdk, argv);
      respond(app, data, formatRuns, `${data.records.length} Discovery run(s)${data.pagination.has_more ? ', more available' : ''}`,
        data.records.slice(0, 3).map(r => ({ action: 'show', cmd: `jsn discovery runs show ${r.number}`, description: `Devices ${r.number} scanned` })));
    } },
  { command: 'show <run>', aliases: ['get'], describe: 'Show a run and the devices it scanned: the class and CI each got, and its last activity',
    builder: y => y.positional('run', { type: 'string', describe: 'Run number, such as DIS0010001, or sys_id' })
      .option('limit', { alias: 'l', type: 'number', default: 50, describe: 'Most devices to read, 1 to 100' })
      .epilogue('Times are UTC.'),
    handler: async (argv, app) => {
      const data = await showRun(app.sdk, argv.run, argv);
      respond(app, data, formatRun, `Discovery run ${data.number}: ${data.devices?.length ?? 'no'} device(s) read${data.truncated ? ', more available' : ''}`,
        data.truncated ? [{ action: 'all', cmd: `jsn records list --table discovery_device_history --query "status=${data.sys_id}" --limit 1000`, description: 'Every device row of the run' }] : []);
    } },
] }];
