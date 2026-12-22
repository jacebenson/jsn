import { buildRerunCommand } from '../../helpers.js';
import { MAX_CLEAN_RUN, listSnapshots, showSnapshot, snapshotRecords, compareSnapshots, planClean, applyClean, formatSnapshots, formatSnapshot, formatRecords, formatCompare, formatClean } from '../../pa-snapshots.js';
import { paRespond } from './operations.js';

// Snapshots: the records collected with each score of an indicator that collects records. Reads, and a guarded clean.
const kpi = y => y.option('breakdown', { type: 'string', describe: 'With --element: one element of this breakdown (name or sys_id) instead of the indicator total' })
  .option('element', { type: 'string', describe: 'Breakdown element sys_id' });
const columns = y => y.option('fields', { type: 'string', describe: 'Fields of each record to show, comma-separated (default number,name,short_description)' });

function snapshotsCommand(wrap) {
  return { command: 'snapshots <verb>', describe: 'Score snapshots: the records behind each score, what changed between two dates, and cleaning old ones',
    builder: y => y.strict()
      .command({ command: 'list', describe: 'List snapshots, newest first, by indicator, breakdown element and date',
        builder: sub => kpi(sub.option('indicator', { type: 'string', describe: 'Only this indicator (name or sys_id)' }))
          .option('from', { type: 'string', describe: 'Only snapshots on or after this date (YYYY-MM-DD)' }).option('to', { type: 'string', describe: 'Only snapshots on or before this date (YYYY-MM-DD)' })
          .option('limit', { type: 'number', default: 20, describe: 'Page size, 1 to 200' }).option('offset', { type: 'number', default: 0, describe: 'Nonnegative page offset' }),
        handler: wrap(async (argv, app) => {
          app.requireInstance();
          const data = await listSnapshots(app.sdk, { indicator: argv.indicator, breakdown: argv.breakdown, element: argv.element, from: argv.from, to: argv.to, limit: argv.limit, offset: argv.offset });
          paRespond(app, data, formatSnapshots, `${data.count} snapshot(s)${data.pagination.has_more ? ', more available' : ''}`, data.snapshots.slice(0, 2).map(s => ({ action: 'show', cmd: `jsn pa snapshots show ${s.sys_id}`, description: `${s.indicator?.name} on ${s.date}` })));
        }) })
      .command({ command: 'show <snapshot>', describe: 'Show a snapshot: its KPI, date, record count, facts table and how long the platform keeps it',
        builder: sub => sub.positional('snapshot', { type: 'string', describe: 'pa_snapshots sys_id, from jsn pa snapshots list' }),
        handler: wrap(async (argv, app) => {
          app.requireInstance();
          const data = await showSnapshot(app.sdk, argv.snapshot);
          paRespond(app, data, formatSnapshot, `${data.indicator?.name} on ${data.date}: ${data.records} record(s)`, data.indicator ? [{ action: 'records', cmd: `jsn pa snapshots records ${data.indicator.sys_id} --date ${data.date}${data.breakdown ? ` --breakdown ${data.breakdown.sys_id} --element ${data.element.sys_id}` : ''}`, description: 'The records' }] : undefined);
        }) })
      .command({ command: 'records <indicator>', describe: 'List the records behind a score: the snapshot of one date, read from the indicator source\'s table',
        builder: sub => columns(kpi(sub.positional('indicator', { type: 'string', describe: 'Indicator name or sys_id' }).option('date', { type: 'string', describe: 'Date of the score (YYYY-MM-DD)' })))
          .option('limit', { type: 'number', default: 20, describe: 'Records per page, 1 to 200' }).option('offset', { type: 'number', default: 0, describe: 'Nonnegative offset into the snapshot' })
          .epilogue('Records deleted since the score, or hidden from this user, are listed as not readable.'),
        handler: wrap(async (argv, app) => {
          app.requireInstance();
          const data = await snapshotRecords(app.sdk, { indicator: argv.indicator, date: argv.date, breakdown: argv.breakdown, element: argv.element, fields: argv.fields, limit: argv.limit, offset: argv.offset });
          paRespond(app, data, formatRecords, `${data.total} record(s) behind ${data.snapshot.indicator.name} on ${data.snapshot.date}${data.pagination.has_more ? `, showing ${data.count}` : ''}`);
        }) })
      .command({ command: 'compare <indicator>', describe: 'Compare the records behind two scores: moved out, shared and moved in, as KPI Details compares them',
        builder: sub => columns(kpi(sub.positional('indicator', { type: 'string', describe: 'Indicator name or sys_id' })
          .option('from', { type: 'string', describe: 'The earlier score date (YYYY-MM-DD)' }).option('to', { type: 'string', describe: 'The later score date (YYYY-MM-DD)' })))
          .option('limit', { type: 'number', default: 20, describe: 'Records listed for moved out and for moved in, 1 to 200' })
          .epilogue('Moved out: in the first snapshot, not the second. Moved in: in the second, not the first. Shared: in both. The sets PASnapshot.getCompareIDs names.'),
        handler: wrap(async (argv, app) => {
          app.requireInstance();
          const data = await compareSnapshots(app.sdk, { indicator: argv.indicator, from: argv.from, to: argv.to, breakdown: argv.breakdown, element: argv.element, fields: argv.fields, limit: argv.limit });
          paRespond(app, data, formatCompare, `${data.indicator.name}: ${data.moved_out.count} moved out, ${data.shared} shared, ${data.moved_in.count} moved in`);
        }) })
      .command({ command: 'clean', describe: 'Delete snapshots dated before a day, for every indicator or one; preview by default',
        builder: sub => sub.option('before', { type: 'string', describe: 'Delete snapshots dated before this day (YYYY-MM-DD)' })
          .option('indicator', { type: 'string', describe: 'Only this indicator\'s snapshots (name or sys_id)' })
          .option('limit', { type: 'number', default: 100, describe: 'Refuse when more than this many match, 1 to 1000' })
          .option('yes', { type: 'boolean', default: false, describe: 'Delete them; without --yes, preview only' })
          .epilogue([
            'Without --yes: counts the snapshots per indicator, with how many periods the platform keeps for each (the indicator\'s override, else com.snc.pa.dc.keep_snapshots_for.frequency). Nothing is written.',
            'With --yes: refuses, deleting nothing, when more than --limit match; else deletes each pa_snapshots row, then counts again and exits 1 unless none is left.',
            'Only snapshot rows go: scores stay, and the records themselves are not touched. Drill-down and record comparison for those dates stop working.',
          ].join('\n')),
        handler: wrap(async (argv, app) => {
          app.requireInstance();
          const plan = await planClean(app.sdk, { before: argv.before, indicator: argv.indicator, limit: argv.limit });
          if (argv.yes !== true || !plan.total) {
            const data = { ...plan, dry_run: true, ...(plan.total && plan.total <= MAX_CLEAN_RUN ? { rerun: buildRerunCommand(argv, { rerun: ['pa', 'snapshots', 'clean', '--before', plan.before, ...plan.indicator ? ['--indicator', plan.indicator.sys_id] : [], '--limit', String(Math.max(plan.limit, plan.total)), '--yes'] }) } : {}) };
            return paRespond(app, data, formatClean, `Dry run: ${plan.total} snapshot(s) before ${plan.before}; nothing written`, data.rerun ? [{ action: 'clean', cmd: data.rerun, description: 'Delete them' }] : undefined);
          }
          const data = await applyClean(app.sdk, plan);
          paRespond(app, data, formatClean, `Deleted ${data.deleted} of ${data.total} snapshot(s)${data.ok ? '' : `; ${data.failed.length} failed, ${data.remaining} left`}`);
          if (!data.ok) process.exitCode = 1;
        }) })
      .demandCommand(1, 'Name a snapshots verb: list, show, records, compare or clean.'),
  };
}

export function paSnapshotsNouns(wrap) {
  return [snapshotsCommand(wrap)];
}
