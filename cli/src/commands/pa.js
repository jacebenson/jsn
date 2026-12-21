import { deferredFamilyDefinition } from '../command-families.js';
import { errUsage } from '../errors.js';
import { readHealth, listRuns, showRun, rankSourceRuns, formatHealth, formatRuns, formatRun, formatSourceRuns } from '../pa-health.js';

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

export function paCmd(wrap) {
  return {
    ...deferredFamilyDefinition('pa'),
    builder: y => y.strict().middleware(argv => {
      if (argv.subcommand) throw errUsage(`Unknown pa subcommand: ${argv.subcommand}`);
    }).command({ command: 'health', describe: 'One read of Performance Analytics health: failing, warning and long-running jobs, slow sources, stale or missing scores, the last diagnostics run and the score cache',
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
    }).command(runsCommand(wrap)),
  };
}
