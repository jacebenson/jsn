import { CHECKS, auditPa } from '../../pa-audit.js';
import { CHOICES, jobLog, listBreakdownSources, listBreakdowns, listIndicators, listJobs, listSources, listTargets, listThresholds, rangeText, readScores,
  showBreakdown, showBreakdownSource, showIndicator, showJob, showSource } from '../../pa-core.js';

// The Performance Analytics core: indicators, indicator sources, breakdowns and their sources, data collection jobs,
// scores, targets and thresholds, and the audit. Read-only.
const formatted = (data, text) => Object.defineProperty(data, '_formatted', { value: text, enumerable: false, configurable: true });
const page = y => y.option('limit', { alias: 'l', type: 'number', default: 20, describe: 'Page size (1-100; 1-50 for jobs list and indicators list --scores)' }).option('offset', { type: 'number', default: 0, describe: 'Starting result offset' });
const named = y => y.option('name', { type: 'string', describe: 'Only names containing this text' }).option('query', { type: 'string', describe: 'Extra encoded query on the table' });
const more = data => data.pagination?.has_more ? `\n(more: --offset ${data.pagination.next_offset})` : '';
const warn = data => data.warnings?.length ? `\n${data.warnings.map(w => `Warning: ${w}`).join('\n')}` : '';
const num = value => value === null || value === undefined ? '-' : String(value);
const trend = latest => latest ? `${num(latest.value)} (${latest.period ?? 'no period'}${latest.change === null ? '' : `, change ${latest.change >= 0 ? '+' : ''}${latest.change}`})` : 'no score';
const logLine = log => log ? `${log.state} ${log.started ?? ''}, ${num(log.inserts)} inserted, ${num(log.errors)} errors, ${num(log.warnings)} warnings` : 'never run';

function listCommand(noun, describe, read, format, extra = y => y, show = true) {
  // Targets and thresholds have no name field, so they take --query alone.
  return { command: 'list', aliases: ['ls'], describe, builder: y => extra(show ? named(page(y)) : page(y).option('query', { type: 'string', describe: 'Extra encoded query on the table' })),
    handler: async (argv, app) => {
      const data = await read(app.sdk, argv);
      formatted(data, `${data.records.length ? data.records.map(format).join('\n') : `No ${noun}.`}${more(data)}${warn(data)}`);
      app.ok(data, { summary: `${data.count} ${noun}${data.pagination?.has_more ? ', more available' : ''}`,
        breadcrumbs: !show ? [] : data.records.slice(0, 3).map(record => ({ action: 'show', cmd: `jsn pa ${noun} show ${record.sys_id}`, description: `Show ${record.name}` })) });
    } };
}

function noun(name, describe, subcommands, wrap) {
  return { command: `${name} <subcommand>`, describe,
    builder: y => { y.strict(); for (const sub of subcommands) y.command({ ...sub, handler: wrap(async (argv, app) => { app.requireInstance(); await sub.handler(argv, app); }) }); return y.demandCommand(1, `Specify a pa ${name} subcommand.`); } };
}

const formatIndicator = data => {
  const i = data.indicator;
  const lines = [`${i.name} [${i.sys_id}]`, `  ${i.type}, ${i.frequency ?? 'no frequency'}${i.aggregate && i.type === 'automated' ? `, ${i.aggregate}${i.field ? ` of ${i.field}` : ''}` : ''}${i.unit ? `, unit ${i.unit}` : ''}, direction ${i.direction ?? '-'}`];
  if (data.source) lines.push(`  Source: ${data.source.name} [${data.source.sys_id}] on ${data.source.facts_table}${data.source.conditions ? ` where ${data.source.conditions}` : ''}`);
  if (i.conditions) lines.push(`  Additional conditions: ${i.conditions}`);
  if (i.formula) lines.push(`  Formula: ${i.formula}`, ...data.formula_indicators.map(f => `    ${f.ref}: ${f.missing ? 'MISSING' : f.name}`));
  lines.push(`  Breakdowns: ${data.breakdowns.length ? '' : 'none'}`, ...data.breakdowns.map(b => `    ${b.name} (${b.type ?? '?'})${b.mapped === false ? ` NOT MAPPED for ${data.source.facts_table}` : ''}${b.display ? '' : ', hidden'}`));
  lines.push(`  Jobs: ${data.jobs.length ? '' : 'none collects it'}`, ...data.jobs.map(j => `    ${j.name} [${j.sys_id}] ${j.job_active ? 'active' : 'inactive'}, ${j.run_type ?? '?'}${j.active ? '' : ', link inactive'}${j.collect_indicator ? '' : ', breakdowns only'}; last run: ${logLine(j.last_log)}`));
  if (data.targets.length) lines.push(`  Targets: ${data.targets.map(t => t.name || t.sys_id).join(', ')}`);
  if (data.thresholds.length) lines.push(`  Thresholds: ${data.thresholds.map(t => `${t.condition} ${num(t.value)}`).join(', ')}`);
  lines.push(`  Latest: ${trend(data.latest)}${data.latest?.recent?.length ? `; recent ${data.latest.recent.map(s => `${s.date} ${s.value}`).join(', ')}` : ''}`);
  return lines.join('\n') + warn(data);
};

const formatJob = data => [
  `${data.job.name} [${data.job.sys_id}] ${data.job.active ? 'active' : 'inactive'}, ${data.job.run_type ?? '?'}${data.job.run_time ? ` at ${data.job.run_time}` : ''}; next run ${data.job.next_run ?? 'none'}`,
  `  Collects: ${data.job.collect ?? '-'}, ${rangeText(data.job.range)}; runs as ${data.job.run_as?.name ?? '-'}`,
  `  Indicators (${data.indicators.length}):`, ...data.indicators.map(i => `    ${i.name}${i.active ? '' : ' (inactive)'}${i.collect_indicator ? '' : ' (breakdowns only)'}, ${i.collect}`),
  '  Recent runs:', ...(data.logs.length ? data.logs.map(l => `    ${logLine(l)} [${l.sys_id}]`) : ['    none']),
].join('\n') + warn(data);

export function paCoreNouns(wrap) {
  return [
    noun('indicators', 'Indicators: type, source, frequency, breakdowns, the jobs that collect them, and latest score', [
      listCommand('indicators', 'List indicators with source, frequency, breakdowns and collecting jobs; --scores adds the latest score',
        (sdk, argv) => listIndicators(sdk, { type: argv.type, source: argv.source, name: argv.name, query: argv.query, scores: argv.scores, limit: argv.limit, offset: argv.offset }),
        r => `${r.name} [${r.sys_id}] ${r.type}, ${r.frequency ?? '-'}${r.source ? `, ${r.source.name}${r.source.facts_table ? ` (${r.source.facts_table})` : ''}` : ''}; breakdowns ${r.breakdowns.length}; jobs ${r.jobs.map(j => j.name).join(', ') || 'none'}${r.latest !== undefined ? `; ${trend(r.latest)}` : ''}`,
        y => y.option('type', { type: 'string', choices: Object.values(CHOICES.type), describe: 'Only this type' }).option('source', { type: 'string', describe: 'Only indicators of this indicator source (name or sys_id)' })
          .option('scores', { type: 'boolean', default: false, describe: 'Add each one\'s latest score and change (one Scorecards API call each; --limit up to 50)' })),
      { command: 'show <indicator>', aliases: ['get'], describe: 'Show an indicator: source and conditions, formula, breakdowns and whether each is mapped, jobs and their last run, targets, thresholds, latest scores',
        builder: y => y.positional('indicator', { type: 'string', describe: 'Indicator name or sys_id' }),
        handler: async (argv, app) => {
          const data = await showIndicator(app.sdk, argv.indicator);
          formatted(data, formatIndicator(data));
          app.ok(data, { summary: `${data.indicator.name}: ${data.indicator.type}, ${data.breakdowns.length} breakdown(s), ${data.jobs.length} job(s), latest ${trend(data.latest)}`,
            breadcrumbs: [{ action: 'scores', cmd: `jsn pa scores ${data.indicator.sys_id}`, description: 'Read its scores' }] });
        } },
    ], wrap),
    { command: 'scores <indicator>', describe: 'Read an indicator\'s scores through the Scorecards API, for a date range, by breakdown or for one element',
      builder: y => y.strict().positional('indicator', { type: 'string', describe: 'Indicator name or sys_id' })
        .option('from', { type: 'string', describe: 'First date, YYYY-MM-DD' }).option('to', { type: 'string', describe: 'Last date, YYYY-MM-DD' })
        .option('breakdown', { type: 'string', describe: 'Breakdown name or sys_id: one scorecard per element, or with --element just that one' })
        .option('element', { type: 'string', describe: 'Breakdown element sys_id (needs --breakdown)' })
        .epilogue('Scores come from GET /api/now/pa/scorecards, as the platform\'s widgets read them: formula indicators are calculated and the indicator\'s frequency applies. Without --from and --to the API chooses the range.\nExample: jsn pa scores "Number of open incidents" --from 2026-12-01 --to 2026-12-21 --breakdown Priority'),
      handler: wrap(async (argv, app) => {
        app.requireInstance();
        const data = await readScores(app.sdk, { indicator: argv.indicator, breakdown: argv.breakdown, element: argv.element, from: argv.from, to: argv.to });
        const head = `${data.indicator.name} [${data.indicator.sys_id}] ${data.indicator.frequency ?? ''}${data.breakdown ? ` by ${data.breakdown.name}` : ''}`;
        formatted(data, [head, ...(data.scorecards.length ? data.scorecards.map(c => `${c.element ? `  ${c.element.name} [${c.element.sys_id}]: ` : '  '}latest ${num(c.value)}${c.period ? ` (${c.period})` : ''}${c.target === null ? '' : `, target ${c.target}`}\n${c.scores.map(s => `    ${s.date}  ${s.value}`).join('\n') || '    no scores in range'}`) : ['  No scores.'])].join('\n'));
        const n = data.scorecards.reduce((sum, c) => sum + c.scores.length, 0);
        app.ok(data, { summary: `${n} score(s) in ${data.scorecards.length} scorecard(s) for ${data.indicator.name}` });
      }) },
    noun('sources', 'Indicator sources (pa_cubes): facts table, conditions, frequency and what uses them', [
      listCommand('sources', 'List indicator sources with facts table, frequency and how many indicators use each',
        (sdk, argv) => listSources(sdk, { table: argv.table, name: argv.name, query: argv.query, limit: argv.limit, offset: argv.offset }),
        r => `${r.name} [${r.sys_id}] ${r.facts_table}, ${r.frequency ?? '-'}; ${r.indicators} indicator(s)${r.conditions ? `; ${r.conditions}` : ''}`,
        y => y.option('table', { type: 'string', describe: 'Only sources on this facts table' })),
      { command: 'show <source>', aliases: ['get'], describe: 'Show an indicator source, its indicators and the breakdowns mapped to its facts table',
        builder: y => y.positional('source', { type: 'string', describe: 'Indicator source name or sys_id' }),
        handler: async (argv, app) => {
          const data = await showSource(app.sdk, argv.source);
          formatted(data, [`${data.source.name} [${data.source.sys_id}] on ${data.source.facts_table}, ${data.source.frequency ?? '-'}`, `  Conditions: ${data.source.conditions ?? 'none'}`,
            `  Indicators (${data.indicators.length}):`, ...data.indicators.map(i => `    ${i.name} [${i.sys_id}] ${i.aggregate ?? ''}${i.field ? ` of ${i.field}` : ''}`),
            `  Breakdowns mapped to ${data.source.facts_table} or a table it extends (${data.mapped_breakdowns.length}):`, ...data.mapped_breakdowns.map(b => `    ${b.name}: ${b.scripted ? 'scripted' : b.field}${b.facts_table !== data.source.facts_table ? ` (mapped on ${b.facts_table})` : ''}`)].join('\n') + warn(data));
          app.ok(data, { summary: `${data.source.name}: ${data.indicators.length} indicator(s), ${data.mapped_breakdowns.length} mapped breakdown(s)` });
        } },
    ], wrap),
    noun('breakdowns', 'Breakdowns: source, mappings per facts table, and the indicators they apply to', [
      listCommand('breakdowns', 'List breakdowns with type, breakdown source and mappings',
        (sdk, argv) => listBreakdowns(sdk, { source: argv.source, name: argv.name, query: argv.query, limit: argv.limit, offset: argv.offset }),
        r => `${r.name} [${r.sys_id}] ${r.type ?? '-'}${r.source ? `, source ${r.source.name}` : ''}; mapped on ${r.mappings.map(m => `${m.facts_table}.${m.scripted ? '(script)' : m.field}`).join(', ') || 'nothing'}`,
        y => y.option('source', { type: 'string', describe: 'Only breakdowns of this breakdown source' })),
      { command: 'show <breakdown>', aliases: ['get'], describe: 'Show a breakdown, its source, its mappings, and each indicator it applies to with whether a mapping covers its facts table',
        builder: y => y.positional('breakdown', { type: 'string', describe: 'Breakdown name or sys_id' }),
        handler: async (argv, app) => {
          const data = await showBreakdown(app.sdk, argv.breakdown);
          const b = data.breakdown;
          formatted(data, [`${b.name} [${b.sys_id}] ${b.type ?? '-'}`, `  Source: ${data.source ? `${data.source.name} [${data.source.sys_id}] ${data.source.facts_table}.${data.source.field}` : 'none'}`,
            `  Mappings (${b.mappings.length}):`, ...b.mappings.map(m => `    ${m.facts_table}: ${m.scripted ? 'scripted' : m.field}`),
            `  Indicators (${data.indicators.length}):`, ...data.indicators.map(i => `    ${i.name} [${i.sys_id}] ${i.facts_table ?? i.type}${i.mapped === false ? ' NOT MAPPED' : ''}`)].join('\n') + warn(data));
          const unmapped = data.indicators.filter(i => i.mapped === false).length;
          app.ok(data, { summary: `${b.name}: ${b.mappings.length} mapping(s), ${data.indicators.length} indicator(s)${unmapped ? `, ${unmapped} with no mapping` : ''}` });
        } },
    ], wrap),
    noun('breakdown-sources', 'Breakdown sources (pa_dimensions): the table and field that list a breakdown\'s elements', [
      listCommand('breakdown-sources', 'List breakdown sources with facts table, field and the breakdowns that use them',
        (sdk, argv) => listBreakdownSources(sdk, { table: argv.table, name: argv.name, query: argv.query, limit: argv.limit, offset: argv.offset }),
        r => `${r.name} [${r.sys_id}] ${r.facts_table}.${r.field}; breakdowns ${r.breakdowns.join(', ') || 'none'}`,
        y => y.option('table', { type: 'string', describe: 'Only sources on this table' })),
      { command: 'show <source>', aliases: ['get'], describe: 'Show a breakdown source and its breakdowns',
        builder: y => y.positional('source', { type: 'string', describe: 'Breakdown source name or sys_id' }),
        handler: async (argv, app) => {
          const data = await showBreakdownSource(app.sdk, argv.source);
          formatted(data, [`${data.source.name} [${data.source.sys_id}] ${data.source.facts_table}.${data.source.field}`, `  Conditions: ${data.source.conditions ?? 'none'}`,
            `  Breakdowns: ${data.breakdowns.map(b => b.name).join(', ') || 'none'}`].join('\n'));
          app.ok(data, { summary: `${data.source.name}: ${data.breakdowns.length} breakdown(s)` });
        } },
    ], wrap),
    noun('jobs', 'Data collection jobs (sysauto_pa): schedule, range, indicators, runs and logs', [
      listCommand('jobs', 'List data collection jobs with schedule, next run, indicator count and last run',
        (sdk, argv) => listJobs(sdk, { active: argv.active, name: argv.name, query: argv.query, limit: argv.limit, offset: argv.offset }),
        r => `${r.name} [${r.sys_id}] ${r.active ? 'active' : 'inactive'}, ${r.run_type ?? '-'}; ${r.indicators} indicator(s); next ${r.next_run ?? '-'}; last ${logLine(r.last_log)}`,
        y => y.option('active', { type: 'boolean', describe: 'Only active (--active) or inactive (--no-active) jobs; --limit up to 50' })),
      { command: 'show <job>', aliases: ['get'], describe: 'Show a job: schedule, collection range, indicators and how each is collected, recent runs',
        builder: y => y.positional('job', { type: 'string', describe: 'Job name or sys_id' }),
        handler: async (argv, app) => {
          const data = await showJob(app.sdk, argv.job);
          formatted(data, formatJob(data));
          app.ok(data, { summary: `${data.job.name}: ${data.indicators.length} indicator(s), last run ${logLine(data.logs[0])}`,
            breadcrumbs: [{ action: 'log', cmd: `jsn pa jobs log ${data.job.sys_id}`, description: 'Warnings and errors of its last run' }] });
        } },
      { command: 'log <job>', describe: 'Show a job\'s last run (or --log one) with its warnings and errors; --all for every row',
        builder: y => y.positional('job', { type: 'string', describe: 'Job name or sys_id' }).option('log', { type: 'string', describe: 'A job log sys_id instead of the latest' })
          .option('all', { type: 'boolean', default: false, describe: 'Every log row, not only warnings and errors' }).option('limit', { type: 'number', default: 200, describe: 'Rows to list (1-2000)' }),
        handler: async (argv, app) => {
          const data = await jobLog(app.sdk, argv.job, { log: argv.log, all: argv.all, limit: argv.limit });
          formatted(data, data.log ? [`${data.job.name}: ${logLine(data.log)}, completed ${data.log.completed ?? '-'} [${data.log.sys_id}]`,
            ...(data.rows.length ? data.rows.map(r => { const [first, ...rest] = r.message.split('\n'); return `  ${r.level.toUpperCase()}: ${first}${rest.length ? ` (${rest.length} more lines in --json)` : ''}`; }) : [`  No ${argv.all ? '' : 'warning or error '}rows.`])].join('\n') + warn(data) : `${data.job.name} has never run.`);
          app.ok(data, { summary: data.log ? `${data.job.name}: last run ${data.log.state}, ${data.log.errors ?? 0} error(s), ${data.log.warnings ?? 0} warning(s)` : `${data.job.name} has no log` });
        } },
    ], wrap),
    noun('targets', 'Indicator targets (pa_targets) and their values over time', [
      listCommand('targets', 'List targets with indicator, breakdown element and values',
        (sdk, argv) => listTargets(sdk, { indicator: argv.indicator, query: argv.query, limit: argv.limit, offset: argv.offset }),
        r => `${r.name ?? r.sys_id} [${r.sys_id}] on ${r.indicator?.name ?? '-'}${r.breakdown ? ` / ${r.breakdown.name} ${r.element ?? ''}` : ''}${r.active ? '' : ' (inactive)'}: ${r.values.map(v => `${v.value} from ${v.from}`).join(', ') || 'no values'}`,
        y => y.option('indicator', { type: 'string', describe: 'Only targets of this indicator' }), false),
    ], wrap),
    noun('thresholds', 'Indicator thresholds (pa_thresholds)', [
      listCommand('thresholds', 'List thresholds with indicator, condition, value and breakdown element',
        (sdk, argv) => listThresholds(sdk, { indicator: argv.indicator, query: argv.query, limit: argv.limit, offset: argv.offset }),
        r => `${r.sys_id} on ${r.indicator?.name ?? '-'}: ${r.condition} ${num(r.value)}${r.breakdown ? ` / ${r.breakdown.name} ${r.element ?? ''}` : ''}${r.active ? '' : ' (inactive)'}; last check ${r.last_check ?? 'never'}`,
        y => y.option('indicator', { type: 'string', describe: 'Only thresholds of this indicator' }), false),
    ], wrap),
    { command: 'audit', describe: 'Find Performance Analytics configuration that will not collect: uncollected indicators, failed jobs, unmapped breakdowns, broken formulas, stale scores',
      builder: y => y.strict().option('days', { type: 'number', default: 7, describe: 'Job logs to read, in days back (1-90)' })
        .option('periods', { type: 'number', default: 3, describe: 'Stale when the last score is older than this many of the indicator\'s periods (1-100)' })
        .option('check', { type: 'string', choices: CHECKS, describe: 'List only this check\'s findings' })
        .epilogue([
          'uncollected: automated indicators no active job collects. failed-jobs: active jobs whose last run in --days collected with errors.',
          'unmapped-breakdowns: an automated indicator\'s breakdown with no mapping for its source\'s facts table, so it collects nothing for it.',
          'broken-formulas: formula indicators that are empty or name indicators that do not exist. stale-scores: collected automated indicators whose last score is older than --periods periods.',
        ].join('\n')),
      handler: wrap(async (argv, app) => {
        app.requireInstance();
        const data = await auditPa(app.sdk, { days: argv.days, periods: argv.periods });
        if (argv.check) for (const check of CHECKS) if (check !== argv.check) delete data.findings[check];
        const line = (check, item) => check === 'unmapped-breakdowns' ? `${item.indicator.name}: ${item.breakdown.exists ? `breakdown ${item.breakdown.name} has no mapping on ${item.facts_table}` : `links breakdown ${item.breakdown.sys_id}, which does not exist`}`
          : check === 'failed-jobs' ? `${item.name} [${item.sys_id}]: ${item.state}, ${item.errors} error(s) at ${item.started}; jsn pa jobs log ${item.sys_id}`
            : check === 'broken-formulas' ? `${item.name} [${item.sys_id}]: ${item.problem}${item.missing.length ? ` ${item.missing.join(', ')}` : ''}`
              : `${item.name} [${item.sys_id}] ${item.frequency ?? ''}${check === 'stale-scores' ? `, last score ${item.last_score ?? 'never'}` : item.inactive_jobs.length ? `, only in inactive ${item.inactive_jobs.join(', ')}` : ', in no job'}`;
        formatted(data, Object.entries(data.findings).map(([check, found]) => `${check}: ${found.items.length}${found.partial ? ' (partial)' : ''}${found.items.slice(0, 50).map(item => `\n  ${line(check, item)}`).join('')}${found.items.length > 50 ? `\n  ... ${found.items.length - 50} more in --json` : ''}`).join('\n') + warn(data));
        app.ok(data, { summary: `Checked ${data.checked.indicators} indicators and ${data.checked.jobs} jobs: ${Object.entries(data.counts).map(([check, n]) => `${n} ${check}`).join(', ')}` });
      }) },
  ];
}
