import process from 'node:process';
import { describeAnswer, readRun, succeeded } from '../../discovery-answer.js';
import { planTest, queueTest } from '../../discovery-test.js';
import { errUsage } from '../../errors.js';
import { buildRerunCommand } from '../../helpers.js';
import { formatRun } from './patterns-results.js';
import { respond } from './shared.js';

const labelled = host => [host.ci?.name || 'no CI', host.environment ? `environment=${host.environment}` : host.used_for ? `used_for=${host.used_for}` : 'environment unknown'].join(' ');
const changes = ({ kept, replaced, removed, added }) => [['keep', kept], ['replace', replaced], ['remove', removed], ['add', added.map(name => name === 'skip_sensor' ? 'skip_sensor=true' : name)]]
  .filter(([, names]) => names.length).map(([verb, names]) => `${verb} ${names.join(', ')}`).join('; ');

export function formatTest(d) {
  const lines = [];
  if (d.candidates) lines.push(`candidates for ${d.pattern.name}${d.basis === 'ci_type' ? ' (it has no run of its own; these are hosts of its CI type)' : ''}, non-production first:`,
    ...d.candidates.map(host => `${host.ip} ${labelled(host)} last run ${host.last_run} UTC ${host.mid_server ?? '-'}`), '');
  if (d.plan) lines.push(`plan for ${d.plan.target.ip} (${labelled(d.plan.target)}) via ${d.plan.mid_server}: ${changes(d.plan.parameters)}. ${d.request ? `Queued one request: ${d.request}` : `Nothing queued; add ${d.candidates ? `--target ${d.plan.target.ip} ` : ''}--yes to queue one request.`}`);
  else lines.push(`${d.candidates[0].tier === 'non-production' ? '' : 'No candidate is known to be non-production. '}Choose one with --target <ip>. Nothing queued.`);
  if (d.added_by_instance) lines.push(`ServiceNow added: ${d.added_by_instance.join(', ')}`);
  if (d.collect) lines.push(`Read the answer: ${d.collect}`);
  if (d.run) lines.push('', formatRun(d.run));
  return [...lines, ...(d.warnings || []).map(warning => `! ${warning}`)].join('\n');
}

export const patternsTestNouns = () => [{ noun: 'patterns', subcommands: [
  { command: 'test <pattern>', describe: 'Run one pattern against one host without writing CIs, by copying an earlier Discovery request to it (preview unless --yes)',
    builder: y => y.positional('pattern', { type: 'string', describe: 'Pattern name or sys_id' })
      .option('target', { type: 'string', describe: 'IP address to run against; without it, list hosts the pattern ran on before, non-production first' })
      .option('wait', { type: 'number', default: 0, describe: 'With --yes: seconds to wait for the answer, up to 3600; 0 returns the request id at once' })
      .option('limit', { alias: 'l', type: 'number', default: 10, describe: 'Most hosts to list, 1 to 50' })
      .option('yes', { type: 'boolean', default: false, describe: 'Queue it; without --yes, preview only' })
      .epilogue([
        'The preview names the request it would copy (the newest HorizontalDiscoveryProbe row Discovery sent to the host for that pattern, or for any pattern if there is none), its MID Server, and the parameters kept, replaced and removed.',
        'With --yes one ECC Queue row is inserted: the chosen pattern, skip_sensor=true so the answer is not processed into CIs, and no source probe or credential, so the MID Server picks a credential itself.',
        'The pattern\'s own steps do run on the host. A production CI is named in the preview, by its environment, or by used_for when environment is empty.',
        'With --wait, exit 0 means the pattern succeeded; a pattern that failed, or whose answer could not be read in full, exits 1. Times are UTC.',
        'Example: jsn discovery patterns test "Linux Server" --target 192.0.2.10 --yes --wait 120',
      ].join('\n')),
    handler: async (argv, app) => {
      if (argv.yes && argv.target === undefined) throw errUsage('--yes runs the pattern on a real host, so name it with --target <ip>.');
      if (!(argv.wait >= 0 && argv.wait <= 3600)) throw errUsage('--wait takes seconds, 0 to 3600.');
      if (argv.wait && !argv.yes) throw errUsage('--wait needs --yes: a preview queues nothing to wait for.');
      const { pattern, list, plan, unplanned } = await planTest(app.sdk, argv.pattern, argv);
      const warnings = [
        ...(pattern.active ? [] : ['The pattern is inactive.']),
        ...(unplanned ? [`No plan for ${list.rows[0].ip}: ${unplanned}`] : []),
        ...(plan?.blocked ? [`It cannot run yet: ${plan.blocked.message}`] : []),
        ...(plan?.borrowed ? [`No earlier request to ${plan.shown.target.ip} for this pattern was found, so this copies one for "${plan.shown.copied_from.pattern ?? 'an unnamed pattern'}". Its parameters may not suit ${pattern.name}, which can make the run fail.`] : []),
        ...(plan?.shown.target.tier === 'production' ? [`${plan.shown.target.ip} is a production CI: ${labelled(plan.shown.target)}.`] : []),
        ...(list?.cut ? [`Only the newest requests were read and ${list.rows.length} of ${list.total} hosts are shown; name any other with --target.`] : []),
        ...(list?.unread || plan?.unread ? ['Too many CIs hold these addresses to read them all, so a production CI may not be marked.'] : []),
      ];
      const data = { pattern: { sys_id: pattern.sys_id, name: pattern.name }, ...(list ? { basis: list.basis, candidates: list.rows } : {}), plan: plan && plan.shown, ...(warnings.length ? { warnings } : {}) };
      if (!argv.yes) {
        const rerun = plan && buildRerunCommand(argv, { rerun: ['discovery', 'patterns', 'test', argv.pattern, '--target', plan.shown.target.ip, '--yes', '--wait', '120'] });
        return respond(app, { preview: true, ...data, ...(rerun ? { rerun } : {}) }, formatTest, `Preview: ${plan ? `would run ${pattern.name} on ${plan.shown.target.ip}` : `${list.rows.length} host(s) to choose from`}; nothing queued`,
          rerun ? [{ action: 'run', cmd: rerun, description: 'Queue the one request and wait' }] : []);
      }
      const { request, added } = await queueTest(app.sdk, plan);
      const collect = `jsn discovery patterns results ${request} --wait 120`;
      // Whatever stops the read, the request is queued: say so, or it looks as if nothing ran.
      const answered = argv.wait ? await readRun(app.sdk, request, argv.wait).catch(error => {
        throw Object.assign(error, { hint: [`Queued request ${request}. Read its answer: ${collect}`, error.code !== 'midserver_timeout' && error.hint].filter(Boolean).join('\n') });
      }) : null;
      const run = answered && describeAnswer(answered);
      if (run && (!succeeded(run.status) || answered.decoded.unread || answered.parts.length)) process.exitCode = 1;
      respond(app, { queued: true, request, ...(added.length ? { added_by_instance: added } : {}), ...data, ...(run ? { run } : { collect }) }, formatTest, run ? `Ran ${pattern.name} on ${plan.shown.target.ip}: ${run.status}` : `Queued ${pattern.name} on ${plan.shown.target.ip}; not waited for`,
        run ? [] : [{ action: 'results', cmd: collect, description: 'Read what it did' }]);
    } },
] }];
