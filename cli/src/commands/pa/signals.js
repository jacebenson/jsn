import { buildRerunCommand } from '../../helpers.js';
import { SIGNAL_TYPES, listSignals, showSignal, signalsSummary, showConfig, planEnable, planDisable, applyConfig, planDetect, applyDetect, planAction, applyAction,
  formatSignals, formatSignal, formatSummary, formatConfig, formatConfigWrite, formatDetect, formatAction } from '../../pa-signals.js';
import { paRespond } from './operations.js';

// KPI Signals: signal configurations, the signals they found, and the actions taken on them. Writes preview unless --yes,
// go through the platform's KPI Signals API, and read back; they write run data, not application files.
const kpiArgs = y => y.positional('indicator', { type: 'string', describe: 'Indicator name or sys_id' })
  .option('breakdown', { type: 'string', describe: 'With --element: one element of this breakdown (name or sys_id) instead of the indicator total' })
  .option('element', { type: 'string', describe: 'Breakdown element sys_id; KPI Signals watches one first-level element at a time' });
const kpiOf = argv => ({ indicator: argv.indicator, breakdown: argv.breakdown, element: argv.element });
const kpiTail = d => [d.indicator.sys_id, ...d.breakdown ? ['--breakdown', d.breakdown.sys_id, '--element', d.element] : []];
const yes = y => y.option('yes', { type: 'boolean', default: false, describe: 'Make the change; without --yes, preview only' });
const types = Object.values(SIGNAL_TYPES).map(t => t.replace(' ', '-')).join(', ');

function signalsCommand(wrap) {
  return { command: 'signals <verb>', describe: 'KPI Signals: which KPIs are watched, the signals found, enable or disable watching, detect, dismiss and reset baselines',
    builder: y => y.strict()
      .command({ command: 'list', describe: 'List KPI signals, newest first, with their type, KPI, length and state',
        builder: sub => sub.option('indicator', { type: 'string', describe: 'Only signals on this indicator (name or sys_id)' })
          .option('state', { type: 'string', default: 'open', describe: 'open (not dismissed or reset yet), closed or all' })
          .option('type', { type: 'string', describe: `Only this signal type: ${types}` })
          .option('from', { type: 'string', describe: 'Only signals starting on or after this date (YYYY-MM-DD)' }).option('to', { type: 'string', describe: 'Only signals starting on or before this date (YYYY-MM-DD)' })
          .option('limit', { type: 'number', default: 20, describe: 'Page size, 1 to 200' }).option('offset', { type: 'number', default: 0, describe: 'Nonnegative page offset' }),
        handler: wrap(async (argv, app) => {
          app.requireInstance();
          const data = await listSignals(app.sdk, { indicator: argv.indicator, state: argv.state, type: argv.type, from: argv.from, to: argv.to, limit: argv.limit, offset: argv.offset });
          paRespond(app, data, formatSignals, `${data.count} ${data.state === 'all' ? '' : `${data.state} `}signal(s)${data.pagination.has_more ? ', more available' : ''}`,
            data.signals.slice(0, 3).map(s => ({ action: 'show', cmd: `jsn pa signals show ${s.sys_id}`, description: `${s.type} on ${s.indicator.name}` })));
        }) })
      .command({ command: 'show <signal>', describe: 'Show a signal with its baseline, its configuration and the dismissals and baseline resets on it',
        builder: sub => sub.positional('signal', { type: 'string', describe: 'pa_xmr_signals sys_id, from jsn pa signals list' }),
        handler: wrap(async (argv, app) => {
          app.requireInstance();
          const data = await showSignal(app.sdk, argv.signal);
          paRespond(app, data, formatSignal, `${data.type} on ${data.indicator.name}: ${data.open ? 'open' : 'closed'}`, data.open ? [
            { action: 'dismiss', cmd: `jsn pa signals dismiss ${data.sys_id} --note "<what changed>"`, description: 'A temporary change: dismiss it' },
            { action: 'reset-baseline', cmd: `jsn pa signals reset-baseline ${data.sys_id} --note "<what changed>"`, description: 'A lasting change: reset the baseline' }] : undefined);
        }) })
      .command({ command: 'summary', describe: 'Which indicators have KPI Signals switched on, with their active configurations and open signals',
        builder: sub => sub.epilogue('Reads every signal configuration (up to 1,000, the default pa.xmr.processes.limit), open signal counts, and whether com.snc.pa.activate_kpi_signals switches the feature off.'),
        handler: wrap(async (argv, app) => {
          app.requireInstance();
          const data = await signalsSummary(app.sdk);
          paRespond(app, data, formatSummary, `${data.indicators.length} indicator(s) watched, ${data.active} active configuration(s), ${data.open_signals} open signal(s)`);
        }) })
      .command({ command: 'config <indicator>', describe: 'Show how KPI Signals watches an indicator or one element: active, baseline, trend, responsible users and open signals',
        builder: sub => kpiArgs(sub).epilogue('Reads the process KPI Details shows (GET /api/now/pa/predictive/<kpi>/process); for a KPI never configured, those are the defaults it would start from. Read-only.'),
        handler: wrap(async (argv, app) => {
          app.requireInstance();
          const data = await showConfig(app.sdk, kpiOf(argv));
          paRespond(app, data, formatConfig, `${data.indicator.name}: ${data.configured ? (data.configuration.active ? 'active' : 'inactive') : 'not configured'}, ${data.open_signals.length} open signal(s)`);
        }) })
      .command({ command: 'enable <indicator>', describe: 'Switch KPI Signals on for an indicator or one element, or change its baseline, trend and responsible users; preview by default',
        builder: sub => yes(kpiArgs(sub)
          .option('baseline-start', { type: 'string', describe: 'First date of the scores the baseline uses (YYYY-MM-DD); KPI Details defaults to three months back' })
          .option('points', { type: 'number', describe: 'Number of scores in the baseline, at least 5; the default depends on the indicator\'s frequency' })
          .option('trend', { type: 'string', describe: 'Baseline trend: linear (linear regression) or none (the average)' })
          .option('add-responsible', { type: 'string', array: true, describe: 'Make this user responsible (user name or sys_id; repeatable)' })
          .option('remove-responsible', { type: 'string', array: true, describe: 'Stop this user being responsible (repeatable)' }))
          .epilogue([
            'Saves the process through the KPI Signals API (PATCH /api/now/pa/predictive/<kpi>/process), as the KPI Signals panel does, then reads it back; exits 1 when a setting does not read back.',
            'KPI Signals will not watch a KPI with nobody responsible, so when none would be left the signed-in user is added, as the panel\'s Make me responsible does.',
            'Writes pa_xmr_processes, a data table; nothing is captured in an update set. Disable it again with jsn pa signals disable.',
          ].join('\n')),
        handler: wrap(async (argv, app) => {
          app.requireInstance();
          const plan = await planEnable(app.sdk, { ...kpiOf(argv), baselineStart: argv.baselineStart, points: argv.points, trend: argv.trend, addResponsible: argv.addResponsible, removeResponsible: argv.removeResponsible });
          await configWrite(argv, app, plan);
        }) })
      .command({ command: 'disable <indicator>', describe: 'Switch KPI Signals off for an indicator or one element; its configuration and past signals stay; preview by default',
        builder: sub => yes(kpiArgs(sub)).epilogue('KPI Details keeps a deactivated KPI in its list; enabling it again resumes detection from the date it was switched off.'),
        handler: wrap(async (argv, app) => { app.requireInstance(); await configWrite(argv, app, await planDisable(app.sdk, kpiOf(argv))); }) })
      .command({ command: 'detect <indicator>', describe: 'Check an active KPI for new signals now, as opening it in KPI Details does; preview by default',
        builder: sub => yes(kpiArgs(sub)).epilogue('Collection jobs check active KPIs after each run (formula indicators on the "PA - KPI Signals - Formula Indicator Signals Calculation Job" schedule). This asks the KPI Signals API (GET /api/now/pa/predictive/<kpi>/signals), which saves what it finds.'),
        handler: wrap(async (argv, app) => {
          app.requireInstance();
          const plan = await planDetect(app.sdk, kpiOf(argv));
          if (argv.yes !== true) {
            const data = { ...plan, dry_run: true, rerun: buildRerunCommand(argv, { rerun: ['pa', 'signals', 'detect', ...kpiTail(plan), '--yes'] }) };
            return paRespond(app, data, formatDetect, `Dry run: would check ${plan.indicator.name} for signals; ${plan.open_signals.length} open now; nothing written`, [{ action: 'detect', cmd: data.rerun, description: 'Check now' }]);
          }
          const data = await applyDetect(app.sdk, plan);
          paRespond(app, data, formatDetect, `${data.indicator.name}: ${data.open_signals.length} open signal(s), ${data.new_signals.length} new`);
          if (!data.ok) process.exitCode = 1;
        }) })
      .command(actionCommand(wrap, 'dismiss', 'Dismiss an open signal as a temporary change, with the reason; preview by default', sub => sub))
      .command(actionCommand(wrap, 'reset-baseline', 'Accept an open signal as a lasting change and recalculate the baseline from it; preview by default',
        sub => sub.option('from', { type: 'string', describe: 'Date the new baseline starts (YYYY-MM-DD); default the signal\'s first date' })
          .option('points', { type: 'number', describe: 'Scores in the new baseline, at least 5; default the configuration\'s' })))
      .demandCommand(1, 'Name a signals verb: list, show, summary, config, enable, disable, detect, dismiss or reset-baseline.'),
  };
}

async function configWrite(argv, app, plan) {
  if (argv.yes !== true || !plan.changes.length) {
    const b = plan.body, users = (flag, list) => (list || []).filter(u => !plan.changes.some(c => c.add?.some(a => a.default && a.sys_id === u.sysId))).flatMap(u => [flag, u.sysId]);
    const rerun = ['pa', 'signals', plan.action, ...kpiTail(plan), ...b.baselineStart ? ['--baseline-start', b.baselineStart] : [], ...b.baselinePoints !== undefined ? ['--points', String(b.baselinePoints)] : [],
      ...b.trendMethod ? ['--trend', b.trendMethod === 'NONE' ? 'none' : 'linear'] : [], ...users('--add-responsible', b.responsibleUsers?.add), ...users('--remove-responsible', b.responsibleUsers?.remove), '--yes'];
    const data = { ...plan, dry_run: true, ...(plan.changes.length ? { rerun: buildRerunCommand(argv, { rerun }) } : {}) };
    return paRespond(app, data, formatConfigWrite, plan.changes.length ? `Dry run: would ${plan.action} KPI Signals for ${plan.indicator.name} (${plan.changes.length} change(s)); nothing written` : `${plan.indicator.name}: already as asked; nothing written`,
      data.rerun ? [{ action: plan.action, cmd: data.rerun, description: 'Make the change' }] : undefined);
  }
  const data = await applyConfig(app.sdk, plan);
  paRespond(app, data, formatConfigWrite, `${plan.action === 'enable' ? 'Enabled' : 'Disabled'} KPI Signals for ${plan.indicator.name}${data.ok ? '' : ', with mismatches'}`, [{ action: 'config', cmd: `jsn pa signals config ${kpiTail(plan).join(' ')}`, description: 'Read it back' }]);
  if (!data.ok) process.exitCode = 1;
}

function actionCommand(wrap, verb, describe, extra) {
  return { command: `${verb} <signal>`, describe,
    builder: sub => yes(extra(sub.positional('signal', { type: 'string', describe: 'pa_xmr_signals sys_id, from jsn pa signals list' })
      .option('note', { type: 'string', demandOption: true, describe: 'What has changed, as the panel\'s "What has changed?" asks (up to 255 characters)' })))
      .epilogue('Posts the action to the KPI Signals API (/api/now/pa/predictive/<kpi>/signals/<signal>/actions), as the KPI Signals panel does, then reads the signal back; exits 1 when it is still open or the action was not saved. Needs admin, pa_admin or pa_kpi_signal_admin, or to be a responsible user.'),
    handler: wrap(async (argv, app) => {
      app.requireInstance();
      const plan = await planAction(app.sdk, argv.signal, { action: verb, note: argv.note, from: argv.from, points: argv.points });
      if (argv.yes !== true) {
        const data = { ...plan, dry_run: true, rerun: buildRerunCommand(argv, { rerun: ['pa', 'signals', verb, plan.signal.sys_id, '--note', plan.body.note, ...(verb === 'dismiss' ? [] : ['--from', plan.body.baselineStart, '--points', String(plan.body.baselinePoints)]), '--yes'] }) };
        return paRespond(app, data, formatAction, `Dry run: would ${verb} signal ${plan.signal.sys_id}; nothing written`, [{ action: verb, cmd: data.rerun, description: 'Do it' }]);
      }
      const data = await applyAction(app.sdk, plan);
      paRespond(app, data, formatAction, `${verb === 'dismiss' ? 'Dismissed' : 'Reset the baseline at'} signal ${plan.signal.sys_id}${data.ok ? '' : ', with mismatches'}`);
      if (!data.ok) process.exitCode = 1;
    }) };
}

export function paSignalsNouns(wrap) {
  return [signalsCommand(wrap)];
}
