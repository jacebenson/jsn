import process from 'node:process';
import { AppError, CodeAPI } from '../../errors.js';
import { buildRerunCommand } from '../../helpers.js';
import { assertMutationScope } from '../../intended-context.js';
import { CHOICES, rangeOf, rangeText, raw, shown } from '../../pa-core.js';
import { applyRecord, planBreakdown, planBreakdownSource, planBreakdownSourceUpdate, planBreakdownUpdate, planIndicator, planIndicatorBreakdown, planIndicatorUpdate,
  planJob, planJobIndicator, planJobUpdate, planMapping, planRun, planSource, planSourceUpdate, planTarget, planTargetUpdate, planThreshold, planThresholdUpdate, runJob } from '../../pa-write.js';

// Performance Analytics writes. Each previews until --yes, writes one record per Table API call (a target also writes
// its first value), and reads every field back; a field that reads back differently exits 1 and names it.
const formatted = (data, text) => Object.defineProperty(data, '_formatted', { value: text, enumerable: false, configurable: true });
const CUSTOMIZATION = 'PA configuration is application files, captured in the update set: name the scope and set with --expect-scope and --expect-update-set.';
const yes = y => y.option('yes', { type: 'boolean', default: false, describe: 'Write it; without --yes, preview only' });
const fields = body => Object.entries(body).map(([name, value]) => `  ${name} = ${value}`).join('\n');

function write(command, describe, options, plan, example, extra = '') {
  return { command, describe: `${describe} (preview unless --yes)`,
    builder: y => yes(options(y)).epilogue([extra, 'Everything is checked before anything is written; without --yes nothing is.', CUSTOMIZATION, `Example: ${example}`].filter(Boolean).join('\n')),
    handler: async (argv, app) => {
      const p = await plan(app, argv);
      // An update lands in the record's own scope, so it must be the verified one.
      if (p.sys_id) assertMutationScope(app.mutationContext, p.scope, 'PA record');
      const verb = p.sys_id ? 'update' : 'create';
      const records = [{ table: p.table, ...(p.sys_id ? { sys_id: p.sys_id } : {}), fields: p.body }, ...(p.value ? [{ table: p.value.table, ...(p.value.sys_id ? { sys_id: p.value.sys_id } : {}), fields: p.value.body }] : [])].filter(r => Object.keys(r.fields).length);
      if (!argv.yes) {
        const rerun = `${buildRerunCommand(argv)} --yes`;
        const data = { preview: true, action: verb, label: p.label, records, ...(p.formula_indicators?.length ? { formula_indicators: p.formula_indicators } : {}), rerun };
        formatted(data, `Would ${verb} the ${p.label}:\n${records.map(r => `${r.table}${r.sys_id ? ` [${r.sys_id}]` : ''}\n${fields(r.fields)}`).join('\n')}\nNothing written. Add --yes to write.`);
        return app.ok(data, { summary: `Preview: would ${verb} the ${p.label}; nothing written`, breadcrumbs: [{ action: verb, cmd: rerun, description: `${verb} it` }] });
      }
      const done = [];
      if (Object.keys(p.body).length) done.push({ table: p.table, ...await applyRecord(app.sdk, p) });
      if (p.value) {
        const target = p.sys_id || done[0]?.sys_id;
        try { done.push({ table: p.value.table, ...await applyRecord(app.sdk, { ...p.value, body: p.value.sys_id ? p.value.body : { target, ...p.value.body } }) }); }
        catch (error) {
          if (!done.length) throw error;
          throw new AppError(CodeAPI, `The ${p.label} [${target}] was written, but its value was not: ${error.message}. Add it with jsn pa targets update ${target} --value <value> --from <date>.`);
        }
      }
      const verified = done.every(r => r.verified);
      const id = p.sys_id || done[0].sys_id;
      const data = { [verb === 'create' ? 'created' : 'updated']: true, label: p.label, sys_id: id, verified, records: done };
      const bad = done.flatMap(r => (r.differs || []).map(d => `${r.table}.${d.field}: sent ${d.sent}, stored ${d.stored}`));
      formatted(data, `${verb === 'create' ? 'Created' : 'Updated'} the ${p.label} [${id}]${verified ? '; read back.' : `, but it reads back differently:\n  ${bad.join('\n  ')}`}`);
      app.ok(data, { summary: `${verb === 'create' ? 'Created' : 'Updated'} the ${p.label}${verified ? '; read back' : ', reads back differently'}` });
      if (!verified) process.exitCode = 1;
    } };
}

const indicatorOptions = (y, create) => {
  if (create) y.option('name', { type: 'string', demandOption: true, describe: 'Indicator name, unused on the instance' })
    .option('type', { type: 'string', choices: ['automated', 'formula', 'manual'], describe: 'Default: automated with --source, formula with --formula' })
    .option('source', { type: 'string', describe: 'Automated: its indicator source (name or sys_id); the indicator takes its frequency' });
  else y.positional('indicator', { type: 'string', describe: 'Indicator name or sys_id' }).option('name', { type: 'string', describe: 'New name' });
  return y.option('aggregate', { type: 'string', choices: Object.values(CHOICES.aggregate), describe: 'Automated: count (default), sum, average, minimum, maximum or count distinct' })
    .option('field', { type: 'string', describe: 'Automated: field of the facts table to aggregate (not for count)' })
    .option('conditions', { type: 'string', describe: 'Automated: encoded query added to the source\'s conditions' })
    .option('formula', { type: 'string', describe: 'Formula: such as "[[Number of resolved incidents]] / [[Number of new incidents]] * 100"; names become sys_ids as the form stores them' })
    .option('frequency', { type: 'string', choices: Object.values(CHOICES.frequency), describe: 'Formula and manual (default daily); automated takes its source\'s' })
    .option('unit', { type: 'string', describe: 'Unit name or sys_id, such as # or %' })
    .option('direction', { type: 'string', choices: Object.values(CHOICES.direction), describe: 'Which way is better' })
    .option('precision', { type: 'number', describe: 'Decimal places (0-10)' })
    .option('description', { type: 'string', describe: 'Description' });
};
const conditionsOption = y => y.option('conditions', { type: 'string', describe: 'Encoded query on the facts table' });
const jobOptions = y => y.option('run', { type: 'string', choices: ['daily', 'weekly', 'monthly', 'periodically', 'once', 'on_demand'], describe: 'When it runs (default daily)' })
  .option('time', { type: 'string', describe: 'Time of day it runs, HH:MM:SS (default 00:00:00)' })
  .option('start-ago', { type: 'number', describe: 'Collect from this many --unit ago (default 1); 30 with --end-ago 0 collects the last month as history' })
  .option('end-ago', { type: 'number', describe: 'Collect up to this many --unit ago (default 1)' })
  .option('unit', { type: 'string', choices: ['days', 'weeks', 'months', 'periods'], describe: 'Unit of --start-ago and --end-ago (default days)' })
  .option('active', { type: 'boolean', describe: 'Active (default true for create)' });
const scopeOptions = y => y.option('breakdown', { type: 'string', describe: 'For one element of this breakdown (name or sys_id)' }).option('element', { type: 'string', describe: 'The element\'s sys_id (needs --breakdown)' });

export function paWriteNouns() {
  return [
    { noun: 'indicators', subcommands: [
      write('create', 'Create an automated, formula or manual indicator', y => indicatorOptions(y, true), planIndicator,
        'jsn pa indicators create --name "Open P1 incidents" --source "Open incidents" --conditions priority=1 --unit "#" --direction minimize --yes',
        'One insert into pa_indicators. An automated indicator takes its source\'s frequency, as the platform requires; a formula\'s indicators must exist and are stored by sys_id.'),
      write('update <indicator>', 'Change an indicator\'s name, aggregate, field, conditions, formula, frequency, unit, direction, precision or description', y => indicatorOptions(y, false), planIndicatorUpdate,
        'jsn pa indicators update "Open P1 incidents" --conditions "priority=1^active=true" --yes', 'Only the fields that change are written. The source and type stay; make a new indicator to change them.'),
      write('add-breakdown <indicator>', 'Assign a breakdown to an indicator', y => y.positional('indicator', { type: 'string', describe: 'Indicator name or sys_id' })
        .option('breakdown', { type: 'string', demandOption: true, describe: 'Breakdown name or sys_id' }).option('hidden', { type: 'boolean', default: false, describe: 'Collect it but do not show it (Display false)' }), planIndicatorBreakdown,
        'jsn pa indicators add-breakdown "Open P1 incidents" --breakdown "Assignment Group" --yes',
        'One insert into pa_indicator_breakdowns. An automated breakdown needs a mapping on the indicator\'s facts table or a table it extends; the next collection collects it.'),
    ] },
    { noun: 'sources', subcommands: [
      write('create', 'Create an indicator source', y => conditionsOption(y.option('name', { type: 'string', demandOption: true, describe: 'Source name, unused on the instance' })
        .option('table', { type: 'string', demandOption: true, describe: 'Facts table' }).option('frequency', { type: 'string', choices: Object.values(CHOICES.frequency), describe: 'Default daily' })), planSource,
        'jsn pa sources create --name "Open incidents" --table incident --conditions "active=true" --yes', 'One insert into pa_cubes. The conditions are checked against the facts table.'),
      write('update <source>', 'Change an indicator source\'s name, conditions or frequency', y => conditionsOption(y.positional('source', { type: 'string', describe: 'Source name or sys_id' }).option('name', { type: 'string', describe: 'New name' })
        .option('frequency', { type: 'string', choices: Object.values(CHOICES.frequency), describe: 'Only when no indicator uses it' })), planSourceUpdate,
        'jsn pa sources update "Open incidents" --conditions "active=true^priority<=2" --yes', 'The facts table stays: changing it loses every score of its indicators.'),
    ] },
    { noun: 'breakdown-sources', subcommands: [
      write('create', 'Create a breakdown source: the table and field that list a breakdown\'s elements', y => conditionsOption(y.option('name', { type: 'string', demandOption: true, describe: 'Source name, unused on the instance' })
        .option('table', { type: 'string', demandOption: true, describe: 'Table of the elements, such as sys_user_group' }).option('field', { type: 'string', describe: 'Unique field of that table (default sys_id)' })), planBreakdownSource,
        'jsn pa breakdown-sources create --name "Active groups" --table sys_user_group --conditions active=true --yes', 'One insert into pa_dimensions.'),
      write('update <source>', 'Change a breakdown source\'s name, field or conditions', y => conditionsOption(y.positional('source', { type: 'string', describe: 'Breakdown source name or sys_id' })
        .option('name', { type: 'string', describe: 'New name' }).option('field', { type: 'string', describe: 'Unique field of its table' })), planBreakdownSourceUpdate,
        'jsn pa breakdown-sources update "Active groups" --conditions "active=true^type=itil" --yes'),
    ] },
    { noun: 'breakdowns', subcommands: [
      write('create', 'Create an automated breakdown over a breakdown source', y => y.option('name', { type: 'string', demandOption: true, describe: 'Breakdown name, unused on the instance' })
        .option('source', { type: 'string', demandOption: true, describe: 'Breakdown source name or sys_id' }), planBreakdown,
        'jsn pa breakdowns create --name "Group" --source "Active groups" --yes', 'One insert into pa_breakdowns. Map it to each facts table with jsn pa breakdowns map before assigning it.'),
      write('update <breakdown>', 'Change a breakdown\'s name or breakdown source', y => y.positional('breakdown', { type: 'string', describe: 'Breakdown name or sys_id' })
        .option('name', { type: 'string', describe: 'New name' }).option('source', { type: 'string', describe: 'Breakdown source name or sys_id' }), planBreakdownUpdate,
        'jsn pa breakdowns update "Group" --name "Assignment group" --yes'),
      write('map <breakdown>', 'Map a breakdown to a facts table: which field of that table holds the element', y => y.positional('breakdown', { type: 'string', describe: 'Breakdown name or sys_id' })
        .option('table', { type: 'string', demandOption: true, describe: 'Facts table, such as incident or task' }).option('field', { type: 'string', demandOption: true, describe: 'Field of that table holding the element, such as assignment_group' }), planMapping,
        'jsn pa breakdowns map "Group" --table task --field assignment_group --yes', 'Creates the pa_breakdown_mappings row for that table, or changes its field when the table already has one. A mapping on a table covers the tables that extend it.'),
    ] },
    { noun: 'targets', subcommands: [
      write('create', 'Create a target on an indicator, or on one breakdown element, with its first value', y => scopeOptions(y.option('indicator', { type: 'string', demandOption: true, describe: 'Indicator name or sys_id' })
        .option('value', { type: 'number', demandOption: true, describe: 'Target value' }).option('from', { type: 'string', demandOption: true, describe: 'Date it applies from, YYYY-MM-DD' })
        .option('review', { type: 'string', describe: 'Review date, YYYY-MM-DD' })), planTarget,
        'jsn pa targets create --indicator "Open P1 incidents" --value 5 --from 2027-01-01 --yes', 'Writes pa_targets, then its first pa_target_values row. One target per indicator and element, as the platform allows. The platform names a target after its indicator and element.'),
      write('update <target>', 'Add or change a target\'s value from a date, or change whether it is active', y => y.positional('target', { type: 'string', describe: 'Target sys_id' })
        .option('value', { type: 'number', describe: 'Value (with --from)' }).option('from', { type: 'string', describe: 'Date it applies from, YYYY-MM-DD; an existing value for that date is changed' })
        .option('review', { type: 'string', describe: 'Review date, YYYY-MM-DD' }).option('active', { type: 'boolean', describe: 'Active' }), planTargetUpdate,
        'jsn pa targets update <sys_id> --value 4 --from 2027-04-01 --yes'),
    ] },
    { noun: 'thresholds', subcommands: [
      write('create', 'Create a global threshold on an indicator, or on one breakdown element', y => scopeOptions(y.option('indicator', { type: 'string', demandOption: true, describe: 'Indicator name or sys_id' })
        .option('condition', { type: 'string', demandOption: true, choices: ['more_than', 'less_than', 'all_time_high', 'all_time_low'], describe: 'When it is crossed' })
        .option('value', { type: 'number', describe: 'For more_than and less_than' }).option('comment', { type: 'boolean', default: false, describe: 'Add a score comment when crossed' })), planThreshold,
        'jsn pa thresholds create --indicator "Open P1 incidents" --condition more_than --value 10 --yes', 'One insert into pa_thresholds. The Check PA Thresholds job evaluates it.'),
      write('update <threshold>', 'Change a threshold\'s condition, value, active or comment', y => y.positional('threshold', { type: 'string', describe: 'Threshold sys_id' })
        .option('condition', { type: 'string', choices: ['more_than', 'less_than', 'all_time_high', 'all_time_low'], describe: 'When it is crossed' }).option('value', { type: 'number', describe: 'Value' })
        .option('active', { type: 'boolean', describe: 'Active' }).option('comment', { type: 'boolean', describe: 'Add a score comment when crossed' }), planThresholdUpdate,
        'jsn pa thresholds update <sys_id> --value 8 --yes'),
    ] },
    { noun: 'jobs', subcommands: [
      write('create', 'Create a data collection job with its schedule and collection range', y => jobOptions(y.option('name', { type: 'string', demandOption: true, describe: 'Job name, unused on the instance' })), planJob,
        'jsn pa jobs create --name "Open incidents history" --run on_demand --start-ago 30 --end-ago 0 --yes',
        'One insert into sysauto_pa; the platform schedules it. --start-ago and --end-ago set the relative collection range: a historic collection is a job with a wide range, run once. Add indicators with jsn pa jobs add-indicator.'),
      write('update <job>', 'Change a job\'s name, schedule, collection range or active', y => jobOptions(y.positional('job', { type: 'string', describe: 'Job name or sys_id' }).option('name', { type: 'string', describe: 'New name' })), planJobUpdate,
        'jsn pa jobs update "Open incidents history" --start-ago 90 --end-ago 0 --yes'),
      write('add-indicator <job>', 'Add an automated indicator to a job', y => y.positional('job', { type: 'string', describe: 'Job name or sys_id' }).option('indicator', { type: 'string', demandOption: true, describe: 'Indicator name or sys_id' })
        .option('breakdowns', { type: 'boolean', default: true, describe: 'Collect its breakdowns too (--no-breakdowns: the total only)' })
        .option('breakdowns-only', { type: 'boolean', default: false, describe: 'Collect only its breakdowns, not the total (Collect indicator false)' }), planJobIndicator,
        'jsn pa jobs add-indicator "Open incidents history" --indicator "Open P1 incidents" --yes', 'One insert into pa_job_indicators.'),
      { command: 'run <job>', describe: 'Run a data collection job now, as Execute Now does, and wait for its log (preview unless --yes)',
        builder: y => y.positional('job', { type: 'string', describe: 'Job name or sys_id' }).option('wait', { type: 'boolean', default: true, describe: 'Wait for the run\'s log (--no-wait to return once started)' })
          .option('timeout', { type: 'number', default: 600, describe: 'Seconds to wait (10-3600)' }).option('yes', { type: 'boolean', default: false, describe: 'Run it; without --yes, preview only' })
          .epilogue([
            'Preview reads the job, its indicators and its last run; it refuses a job that collects nothing or is collecting now.',
            'With --yes one background script checks what the Execute Now button checks (read and write on the job and its domain) and calls SncTriggerSynchronizer.executeNow, as the button does. Then jsn reads pa_job_logs until the new run finishes and lists its warnings and errors.',
            'The run collects the job\'s own range (jsn pa jobs show gives it) and replaces the scores in that range. It needs a profile that can run background scripts (admin). It writes scores and logs, not configuration, so no update set is needed.',
            'Exits 1 when the run collected with errors or did not finish within --timeout (it keeps running on the instance).',
            'Example: jsn pa jobs run "Open incidents history" --yes',
          ].join('\n')),
        handler: async (argv, app) => {
          const plan = await planRun(app, argv);
          const name = shown(plan.job.name), range = rangeOf(plan.job);
          if (!argv.yes) {
            const rerun = `${buildRerunCommand(argv)} --yes`;
            const data = { preview: true, job: { sys_id: raw(plan.job.sys_id), name }, range, indicators: plan.indicators, last_run: plan.last ? { sys_id: raw(plan.last.sys_id), state: raw(plan.last.state) } : null, rerun };
            formatted(data, `Would run "${name}" now, collecting ${plan.indicators.length} indicator(s) for ${rangeText(range)}.\nNothing run. Add --yes to run it.`);
            return app.ok(data, { summary: `Preview: would run "${name}"; nothing run`, breadcrumbs: [{ action: 'run', cmd: rerun, description: 'Run it' }] });
          }
          const data = await runJob(app, plan, { wait: argv.wait });
          const ok = !data.waited || (data.finished && data.log.state !== 'collected with errors');
          formatted(data, !data.waited ? `Started "${name}". Follow it: jsn pa jobs log ${data.job.sys_id}`
            : !data.finished ? `Started "${name}"; it had not finished after ${plan.timeout}s and keeps running. Follow it: jsn pa jobs log ${data.job.sys_id}`
              : `Ran "${name}": ${data.log.state}, ${data.log.inserts ?? 0} inserted, ${data.log.updates ?? 0} updated, ${data.log.deletes ?? 0} deleted, ${data.log.errors ?? 0} error(s) [${data.log.sys_id}]${data.problems.map(r => `\n  ${r.level.toUpperCase()}: ${r.message.split('\n')[0]}`).join('')}`);
          app.ok(data, { summary: !data.waited ? `Started "${name}"` : data.finished ? `Ran "${name}": ${data.log.state}` : `Started "${name}"; not finished after ${plan.timeout}s`,
            breadcrumbs: [{ action: 'log', cmd: `jsn pa jobs log ${data.job.sys_id} --all`, description: 'Every row of its log' }] });
          if (!ok) process.exitCode = 1;
        } },
    ] },
  ];
}
