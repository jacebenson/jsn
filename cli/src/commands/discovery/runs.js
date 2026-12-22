import { STATES, listRuns, showRun } from '../../discovery-runs.js';
import { whyRun } from '../../discovery-why.js';
import { more, named, notes, respond, section } from './shared.js';

const line = r => `${r.number} [${r.sys_id}] ${r.state || '-'}, ${r.source || '-'}, ${r.created} UTC, ${r.probes_completed ?? '-'} of ${r.probes_started ?? '-'} probes done${r.schedule ? `, schedule ${named(r.schedule)}` : ''}`;
const device = r => `${r.ip || '-'} ${r.classified_as ?? 'not classified'}, ${r.ci ? `CI ${named(r.ci)}` : 'no CI'}${r.last_state ? ` (${r.last_state})` : ''}${r.issues ? `, ${r.issues} issue(s)` : ''}`;
export const formatRuns = d => `${d.records.length ? d.records.map(line).join('\n') : 'No Discovery runs.'}${more(d)}`;
export const formatRun = d => [line(d), ...(d.description ? [d.description] : []), section('Devices', d.devices, device), ...notes(d)].join('\n');

const outcome = d => `row ${d.row}: ${d.classified_as ? `classified ${d.classified_as}` : 'not classified'}; ${d.ci ? `CI ${named(d.ci)}` : 'no CI'}${d.cause ? ` (${d.cause.code}: ${d.cause.text})` : d.last_state ? ` (${d.last_state})` : ''}`;
const queued = e => `${e.created} UTC ${e.queue} ${e.topic}${e.name ? ` ${e.name}` : ''}, ${e.state || '-'}${e.error ? `: ${e.error}` : ''} [${e.sys_id}]`;
const whole = d => !(d.warnings || d.missing_tables || d.truncated || d.not_read);
const ports = p => p === false ? ['Port scan: no ECC Queue row left names this address.'] : p ? [`Port scan: open ${p.open.join(', ') || 'none'}; no answer from ${p.no_answer?.join(', ') || (p.no_answer ? 'none' : 'unknown, the request was not read')}; refused ${p.refused.join(', ') || 'none'}`] : [];
const NO_ROWS = ['still_running', 'canceled', 'no_devices', 'ip_scan_only', 'no_ecc_rows', 'address_not_in_ecc'];
const evidence = e => [e.row && `row ${e.row}`, e.ip, e.created && `${e.created} UTC`, e.level, e.topic, e.topic && e.state, e.pattern, e.classified_as, e.last_state, e.issues && `${e.issues} issue(s)`, e.message ?? e.reason ?? e.error, e.answer ?? (e.topic && e.sys_id)].filter(Boolean).join(', ');
export const formatWhy = d => [`run ${d.run.number} (${d.run.state})${d.ip ? `: ${d.devices.length} history row${d.devices.length === 1 ? '' : 's'} for ${d.ip}` : `, ${d.run.created} UTC, ${d.run.probes_completed ?? '-'} of ${d.run.probes_started ?? '-'} probes done`}`,
  ...(d.ip ? d.devices.map(outcome) : []), `summary: ${d.summary}`, ...ports(d.ports), ...(d.findings.length ? [] : [whole(d) ? 'Nothing recorded went wrong.' : 'Nothing went wrong in the records that were read.']),
  ...d.findings.flatMap(f => [f.explanation, ...(NO_ROWS.includes(f.code) ? [] : f.evidence.map(e => `  ${evidence(e)}`))]), ...(d.ip ? [section('ECC Queue', d.ecc, queued)] : []), ...notes(d), ...(d.not_read ?? [])].join('\n');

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
  { command: 'why <target>', describe: 'Why a run missed a device: what its history, log, ECC Queue and pattern runs say, by run or by IP address',
    builder: y => y.positional('target', { type: 'string', describe: 'Run number or sys_id, or an IP address for the newest run that scanned it' })
      .option('limit', { alias: 'l', type: 'number', default: 20, describe: 'Most rows to read from the devices, the log and the ECC Queue each, 1 to 100' })
      .epilogue('Times are UTC.'),
    handler: async (argv, app) => {
      const data = await whyRun(app.sdk, argv.target, argv), unread = data.warnings || data.missing_tables, failed = data.findings.find(f => f.code === 'pattern_not_success');
      if (unread) process.exitCode = 1;
      respond(app, data, formatWhy, `${data.run.number}${data.ip ? ` on ${data.ip}` : ''}: ${data.summary}${unread ? '; some records were not read' : ''}`,
        failed ? [{ action: 'steps', cmd: `jsn discovery patterns results ${failed.evidence[0].answer} --steps`, description: 'Every step of the pattern run that did not succeed' }]
          : [{ action: 'devices', cmd: `jsn discovery runs show ${data.run.number}`, description: 'Every device the run scanned' }]);
    } },
] }];
