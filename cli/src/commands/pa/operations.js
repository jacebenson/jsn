import { buildRerunCommand } from '../../helpers.js';
import { errUsage } from '../../errors.js';
import { listDiagnostics, showDiagnostic, listFindings, listExecutions, showExecution, planRun, runDiagnostics, planMark, applyMark, MESSAGE_STATES,
  formatDiagnostics, formatDiagnostic, formatFindings, formatExecutions, formatExecution, formatRun as formatDiagnosticsRun, formatMark } from '../../pa-diagnostics.js';
import { readUsage, readCache, formatUsage, formatCache } from '../../pa-usage.js';
import { readHealth, listRuns, showRun, rankSourceRuns, formatHealth, formatRuns, formatRun, formatSourceRuns } from '../../pa-health.js';

// Performance Analytics operations: collection health, job runs, diagnostics, indicator usage and the score cache.

// Sends data with its human text on a non-enumerable _formatted, as every read family does.
export const paRespond = (app, data, format, summary, breadcrumbs) => {
  Object.defineProperty(data, '_formatted', { value: format(data), enumerable: false });
  app.ok(data, { summary, ...(breadcrumbs ? { breadcrumbs } : {}) });
};
const since = { type: 'number', default: 7, describe: 'Days back to look, 1 to 90' };

function runsCommand(wrap) {
  return { command: 'runs <verb>', describe: 'Collection job runs: their error and warning codes, and each indicator source\'s time, records and scores',
    builder: y => y.strict()
      .command({ command: 'list', describe: 'List job runs, newest first, with their state, error and warning codes and node',
        builder: sub => sub.option('job', { type: 'string', describe: 'Only this job (sysauto_pa), by name or sys_id' })
          .option('state', { type: 'string', describe: 'Only runs that ended this way: ok, warning or error' })
          .option('since', since).option('limit', { type: 'number', default: 20, describe: 'Page size, 1 to 200' })
          .option('offset', { type: 'number', default: 0, describe: 'Nonnegative page offset' }),
        handler: wrap(async (argv, app) => {
          app.requireInstance();
          const data = await listRuns(app.sdk, { job: argv.job, state: argv.state, since: argv.since, limit: argv.limit, offset: argv.offset });
          paRespond(app, data, formatRuns, `${data.count} run(s) in the last ${data.since_days} day(s)${data.pagination.has_more ? ', more available' : ''}`,
            data.runs.slice(0, 3).map(r => ({ action: 'show', cmd: `jsn pa runs show ${r.sys_id}`, description: `Source runs of ${r.job?.name || 'this run'}` })));
        }) })
      .command({ command: 'show <run>', describe: 'Show one run with each indicator source it collected: time, records, scores and heap',
        builder: sub => sub.positional('run', { type: 'string', describe: 'pa_job_run_stats sys_id, from jsn pa runs list' }),
        handler: wrap(async (argv, app) => {
          app.requireInstance();
          const data = await showRun(app.sdk, argv.run);
          paRespond(app, data, formatRun, `${data.job?.name || 'Run'}: ${data.state || 'unknown'}, ${data.source_runs.length} source run(s)`);
        }) })
      .command({ command: 'sources', describe: 'Rank indicator source runs by how long they took',
        builder: sub => sub.option('source', { type: 'string', describe: 'Only this indicator source (pa_cubes), by name or sys_id' })
          .option('since', since).option('limit', { type: 'number', default: 20, describe: 'How many to show, 1 to 200' })
          .epilogue('The table has no duration column, so jsn ranks the latest 1,000 source runs in the window by end minus start.'),
        handler: wrap(async (argv, app) => {
          app.requireInstance();
          const data = await rankSourceRuns(app.sdk, { source: argv.source, since: argv.since, limit: argv.limit });
          paRespond(app, data, formatSourceRuns, `${data.count} slowest of ${data.considered} source run(s)`);
        }) })
      .demandCommand(1, 'Name a runs verb: list, show or sources.'),
  };
}

const page = (sub, limit) => sub.option('limit', { type: 'number', default: limit, describe: 'Page size, 1 to 200' }).option('offset', { type: 'number', default: 0, describe: 'Nonnegative page offset' });

function diagnosticsCommand(wrap) {
  return { command: 'diagnostics <verb>', describe: 'PA Diagnostics: the checks, what they found, their runs, running them and marking messages',
    builder: y => y.strict()
      .command({ command: 'list', describe: 'List diagnostics with their severity, table and open findings',
        builder: sub => sub.option('table', { type: 'string', describe: 'Only diagnostics that check this table, such as pa_indicators' })
          .option('severity', { type: 'string', describe: 'Only error, warning or info' })
          .option('inactive', { type: 'boolean', default: false, describe: 'Include inactive diagnostics' }),
        handler: wrap(async (argv, app) => {
          app.requireInstance();
          const data = await listDiagnostics(app.sdk, { table: argv.table, severity: argv.severity, inactive: argv.inactive === true });
          paRespond(app, data, formatDiagnostics, `${data.count} diagnostic(s), ${data.findings} open finding(s)`);
        }) })
      .command({ command: 'show <diagnostic>', describe: 'Show a diagnostic: what it checks, how to fix what it finds, and its open findings',
        builder: sub => sub.positional('diagnostic', { type: 'string', describe: 'Diagnostic name or sys_id' }),
        handler: wrap(async (argv, app) => {
          app.requireInstance();
          const data = await showDiagnostic(app.sdk, argv.diagnostic);
          paRespond(app, data, formatDiagnostic, `${data.name}: ${data.findings} open finding(s)`, data.findings ? [{ action: 'findings', cmd: `jsn pa diagnostics findings --diagnostic ${data.sys_id}`, description: 'Every open finding' }] : undefined);
        }) })
      .command({ command: 'findings', describe: 'List open findings: the records a diagnostic flagged in its latest run',
        builder: sub => page(sub.option('diagnostic', { type: 'string', describe: 'Only this diagnostic, by name or sys_id' })
          .option('severity', { type: 'string', describe: 'Only error, warning or info' })
          .option('table', { type: 'string', describe: 'Only records on this table, such as pa_indicators' })
          .option('record', { type: 'string', describe: 'Only this record, by sys_id: why is this indicator, job or widget flagged?' }), 50),
        handler: wrap(async (argv, app) => {
          app.requireInstance();
          const data = await listFindings(app.sdk, { diagnostic: argv.diagnostic, severity: argv.severity, table: argv.table, record: argv.record, limit: argv.limit, offset: argv.offset });
          paRespond(app, data, formatFindings, `${data.count} open finding(s)${data.pagination.has_more ? ', more available' : ''}`);
        }) })
      .command({ command: 'history [execution]', describe: 'List diagnostics runs, or show one run and the messages it wrote',
        builder: sub => page(sub.positional('execution', { type: 'string', describe: 'pa_diagnostic_execution sys_id' }), 20),
        handler: wrap(async (argv, app) => {
          app.requireInstance();
          if (argv.execution === undefined) {
            const data = await listExecutions(app.sdk, { limit: argv.limit, offset: argv.offset });
            return paRespond(app, data, formatExecutions, `${data.count} diagnostics run(s)`, data.executions.slice(0, 1).map(e => ({ action: 'show', cmd: `jsn pa diagnostics history ${e.sys_id}`, description: 'Messages of the latest run' })));
          }
          const data = await showExecution(app.sdk, argv.execution, { limit: argv.limit, offset: argv.offset });
          paRespond(app, data, formatExecution, `Run ${data.sys_id}: ${data.state}, ${data.total ?? '?'} message(s)`);
        }) })
      .command({ command: 'run', describe: 'Run diagnostics as the Execute Diagnostics actions do; preview by default',
        builder: sub => sub.option('diagnostic', { type: 'string', array: true, describe: 'Run only these diagnostics, by name or sys_id (repeatable); default every active one' })
          .option('table', { type: 'string', describe: 'Run only the diagnostics that check this table' })
          .option('record', { type: 'string', describe: 'Check only this record on --table, by sys_id, as Execute Diagnostic on its form does' })
          .option('timeout', { type: 'number', default: 180, describe: 'Seconds to wait for the run, 10 to 600' })
          .option('yes', { type: 'boolean', default: false, describe: 'Run them; without --yes, preview only' })
          .epilogue([
            'Without --yes: lists the active diagnostics the run would evaluate. Nothing is written.',
            'With --yes: starts the PA Diagnostics plugin\'s own processor (PADiagnosticsAjax), the one the Execute Diagnostics list and form actions call, waits for its progress worker, then reads the run and its messages.',
            'The run writes a pa_diagnostic_execution row and one message per problem record, adds new findings and deletes findings no longer found, for the diagnostics and the record it checks. With --record, only that record\'s findings change.',
            'Needs the sn_pa_diagnostics.pa_diagnostic role (admin has it). Refuses, writing nothing, an inactive diagnostic, one that checks another table than --table, and a record that cannot be read.',
          ].join('\n')),
        handler: wrap(async (argv, app) => {
          app.requireInstance();
          if (!Number.isSafeInteger(argv.timeout) || argv.timeout < 10 || argv.timeout > 600) throw errUsage('--timeout must be a whole number of seconds from 10 to 600. Nothing was changed.');
          const plan = await planRun(app.sdk, { diagnostics: argv.diagnostic || [], table: argv.table, record: argv.record });
          if (argv.yes !== true) {
            const data = { ...plan, dry_run: true, ran: false, rerun: buildRerunCommand(argv, { rerun: ['pa', 'diagnostics', 'run', ...plan.all ? [] : plan.diagnostics.flatMap(d => ['--diagnostic', d.sys_id]), ...plan.table ? ['--table', plan.table] : [], ...plan.record ? ['--record', plan.record.sys_id] : [], '--yes'] }) };
            return paRespond(app, data, formatDiagnosticsRun, `Dry run: would run ${plan.diagnostics.length} diagnostic(s) on ${plan.scope}; nothing written`, [{ action: 'run', cmd: data.rerun, description: 'Run them' }]);
          }
          const data = await runDiagnostics(app.sdk, plan, { timeoutMs: argv.timeout * 1000 });
          paRespond(app, data, formatDiagnosticsRun, `Ran ${data.execution.diagnostics ?? '?'} diagnostic(s): ${data.execution.total ?? '?'} message(s)`, [{ action: 'history', cmd: `jsn pa diagnostics history ${data.execution.sys_id}`, description: 'This run\'s messages' }]);
          if (data.cancelled || data.execution.state !== 'completed') process.exitCode = 1;
        }) })
      .command({ command: 'mark <messages..>', describe: 'Mark diagnostic messages new, work in progress or fixed, as their form does; preview by default',
        builder: sub => sub.positional('messages', { type: 'string', array: true, describe: 'pa_diagnostic_log sys_ids, from jsn pa diagnostics history <run>, up to 100' })
          .option('state', { type: 'string', demandOption: true, describe: `New state: ${MESSAGE_STATES.join(', ')}` })
          .option('yes', { type: 'boolean', default: false, describe: 'Mark them; without --yes, preview only' })
          .epilogue('Changes only the message\'s state, the one field its form lets an admin write. A finding stays open until a run no longer finds the problem. Exits 1 when a message does not read back in the new state.'),
        handler: wrap(async (argv, app) => {
          app.requireInstance();
          const plan = await planMark(app.sdk, argv.messages, argv.state);
          if (argv.yes !== true) {
            const data = { ...plan, dry_run: true, rerun: buildRerunCommand(argv, { rerun: ['pa', 'diagnostics', 'mark', ...plan.messages.map(m => m.sys_id), '--state', plan.state, '--yes'] }) };
            return paRespond(app, data, formatMark, `Dry run: would mark ${plan.changes.length} message(s) ${plan.state}; nothing written`, [{ action: 'mark', cmd: data.rerun, description: 'Mark them' }]);
          }
          const data = await applyMark(app.sdk, plan);
          paRespond(app, data, formatMark, `Marked ${data.updated.length} of ${plan.changes.length} message(s) ${plan.state}`);
          if (!data.ok) process.exitCode = 1;
        }) })
      .demandCommand(1, 'Name a diagnostics verb: list, show, findings, history, run or mark.'),
  };
}

const usageCommand = wrap => ({ command: 'usage', describe: 'Indicator usage from Usage Insights: views, users, load time, and indicators collected that nobody views',
  builder: sub => sub.option('unused', { type: 'boolean', default: false, describe: 'Only indicators whose collection is on and that have no views' })
    .option('sort', { type: 'string', default: 'views', describe: 'Rank by views, users or load (average load time)' })
    .option('limit', { type: 'number', default: 20, describe: 'Page size, 1 to 200' }).option('offset', { type: 'number', default: 0, describe: 'Nonnegative page offset' })
    .epilogue('Reads pa_indicator_aggregated_metrics, which the daily PA Indicator Aggregated Metrics Table Refresh job writes. An indicator collected every day that nobody views is a candidate to stop collecting. Read-only.'),
  handler: wrap(async (argv, app) => {
    app.requireInstance();
    const data = await readUsage(app.sdk, { unused: argv.unused === true, sort: argv.sort, limit: argv.limit, offset: argv.offset });
    paRespond(app, data, formatUsage, data.visibility || `${data.indicators} indicator(s), ${data.collected_unviewed ?? 'unknown'} collecting but never viewed`);
  }),
});

const cacheCommand = wrap => ({ command: 'cache', describe: 'The score cache: cached score sets per indicator, breakdown and date range, and which are older than the indicator\'s scores',
  builder: sub => sub.option('indicator', { type: 'string', describe: 'Only this indicator, by name or sys_id' })
    .epilogue('Reads pa_cached_scores and counts pa_dm_single_score_cache. The platform has no action to clear the cache, so jsn only reads it. Read-only.'),
  handler: wrap(async (argv, app) => {
    app.requireInstance();
    const data = await readCache(app.sdk, { indicator: argv.indicator });
    paRespond(app, data, formatCache, `${data.count} cached score set(s), ${data.older_than_scores} older than their indicator's scores${data.age_unknown ? `, ${data.age_unknown} of unknown age` : ''}${data.more ? ', more not read' : ''}`);
  }),
});

const healthCommand = wrap => ({ command: 'health', describe: 'One read of Performance Analytics health: failing, warning and long-running jobs, slow sources, stale or missing scores, the last diagnostics run and the score cache',
  builder: sub => sub.option('since', since).option('limit', { type: 'number', default: 10, describe: 'Items shown per finding, 1 to 100' })
    .epilogue([
      'Jobs: each active job\'s latest log in the window. Error, warning, and still collecting after an hour are the states Analytics Center\'s overview flags.',
      'Scores: an indicator collected by an active job is stale when its latest score is more than two collection periods old, and listed when it has none.',
      'Slow sources: the latest 1,000 source runs in the window, ranked by end minus start. Read-only.',
    ].join('\n')),
  handler: wrap(async (argv, app) => {
    app.requireInstance();
    const data = await readHealth(app.sdk, { since: argv.since, limit: argv.limit });
    paRespond(app, data, formatHealth, data.visibility || `${data.active_jobs} active job(s), ${data.flagged} finding(s)${data.partial ? ', partial' : ''}`, [
      { action: 'runs', cmd: 'jsn pa runs list --state error', description: 'Failed runs with their error codes' },
      { action: 'sources', cmd: 'jsn pa runs sources', description: 'Slowest indicator source runs' },
    ]);
  }),
});

export function paOperationsNouns(wrap) {
  return [healthCommand(wrap), runsCommand(wrap), diagnosticsCommand(wrap), usageCommand(wrap), cacheCommand(wrap)];
}
