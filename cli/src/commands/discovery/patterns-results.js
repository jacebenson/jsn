import { describeAnswer, readRun } from '../../discovery-answer.js';
import { errUsage } from '../../errors.js';
import { respond } from './shared.js';

const seconds = ms => `${(ms / 1000).toFixed(1)} s`;
const counts = map => Object.entries(map).map(([name, total]) => `${name} ${total}`).join(', ');

const tail = d => [...(d.instance_error ? [`the instance could not process the answer: ${d.instance_error}`] : []), ...(d.warnings || []).map(warning => `! ${warning}`)];

export function formatRun(d) {
  const lines = [`${d.pattern?.name || d.pattern?.sys_id || `Pattern not named (${d.pattern_note})`} on ${d.target ?? '-'} via ${d.mid_server ?? '-'}: ${d.status}${d.probe_ms === null ? '' : ` (probe ${seconds(d.probe_ms)})`}`];
  if (d.message) lines.push(d.message);
  lines.push(`items: ${d.items === null ? 'not in the answer' : counts(d.items) || 'none'}; relations ${d.relations ?? 'not in the answer'}`);
  if (d.steps) lines.push(`steps: ${d.steps.total}${d.steps.total ? ` (${counts(d.steps.by_status)})` : ''}`);
  for (const step of d.steps?.rows || []) lines.push(`${'  '.repeat(step.depth)}${step.name}: ${step.status}${step.ms === null ? '' : `, ${step.ms} ms`}${step.note ? `, ${step.note}` : ''}`);
  if (!d.steps?.rows) for (const step of d.failed_steps || []) lines.push(`${/termination/i.test(step.status) ? 'ended early' : 'failed'}: ${step.name}: ${step.reason || `${step.status}, no reason given`}`);
  for (const note of d.log_warnings || []) lines.push(`${note.severity.toLowerCase()}: ${note.step ? `${note.step}: ` : ''}${note.message}`);
  return [...lines, ...tail(d)].join('\n');
}

export const patternsResultsNouns = () => [{ noun: 'patterns', subcommands: [
  { command: 'results <ecc_sys_id>', describe: 'What one pattern run did: status, items found, and the steps that failed or ended early with their reasons',
    builder: y => y.positional('ecc_sys_id', { type: 'string', describe: 'sys_id of the ECC Queue request (output) or of its answer (input)' })
      .option('wait', { type: 'number', default: 0, describe: 'Seconds to wait for the answer, up to 3600; 0 checks once' })
      .option('steps', { type: 'boolean', default: false, describe: 'Every step with its depth, status, time and note, not only the failed ones' })
      .option('full', { type: 'boolean', default: false, describe: 'The whole decoded answer and step log; save it with --out <file>' }),
    handler: async (argv, app) => {
      if (argv.full && argv.steps) throw errUsage('--full already holds every step; give --full or --steps.');
      const run = await readRun(app.sdk, argv.ecc_sys_id, argv.wait);
      const data = describeAnswer(run, argv), id = data.answer;
      // Asked for the run, part of it is not enough; asked for one row of a split answer, that row is.
      if (run.decoded.unread || (run.parts.length && argv.ecc_sys_id === data.request)) process.exitCode = 1;
      const summary = `Pattern run ${data.status}${data.failed_steps?.length ? `, ${data.failed_steps.length} step(s) failed or ended early` : ''}`;
      if (argv.full) {
        const { output, log, probe_ms, result_code } = run.decoded, { request, answer, answers, instance_error, warnings } = data;
        const full = { request, answer, ...(answers ? { answers } : {}), probe_ms, result_code, output: { ...output, log }, ...(instance_error ? { instance_error } : {}), ...(run.decoded.unread || answers ? { warnings } : {}) };
        return respond(app, full, d => [JSON.stringify(d.output, null, 2), ...tail(d)].join('\n'), summary);
      }
      respond(app, data, formatRun, summary, argv.steps ? [] : [{ action: 'steps', cmd: `jsn discovery patterns results ${id} --steps`, description: 'Every step' },
        { action: 'save', cmd: `jsn discovery patterns results ${id} --full --out result.json`, description: 'Save the decoded answer' }]);
    } },
] }];
