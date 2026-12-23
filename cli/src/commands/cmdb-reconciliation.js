import { formatReconciliation, showReconciliation } from '../cmdb-reconciliation.js';
import { formatReconciliationData, showReconciliationData } from '../cmdb-reconciliation-data.js';
import { DEFAULT_LIMIT, MAX_SAMPLE, describe, formatRecompute, itemsText, knownOnly, planRecompute, previewRecompute, recomputeRequest, refusal, sampleText, startRecompute } from '../cmdb-reconciliation-recompute.js';
import { errUsage } from '../errors.js';
import { checkWriteFields } from '../field-check.js';
import { confirmAction, confirmDelete, confirmFlag, parseFieldPairs, quoteShellArg } from '../helpers.js';

const connectionFlag = argv => (argv.profile ? ` --profile ${quoteShellArg(argv.profile)}` : argv.instance ? ` --instance ${quoteShellArg(argv.instance)}` : '');

export function cmdbReconciliationCmd(wrap, resolveCI) {
  return { command: 'reconciliation <verb>', describe: 'Reconciliation rules: which discovery source may update each attribute of a class, and a recompute that applies them to existing CIs',
    builder: y => y.strict()
      .command({ command: 'show <class>', describe: 'Show the source order for each attribute of a class, with data refresh and dynamic rules, own and inherited',
        builder: sub => sub.positional('class', { type: 'string', describe: 'CI class table name, for example cmdb_ci_linux_server' })
          .option('source', { type: 'string', describe: 'Only what this discovery source may update, with its rank' })
          .option('by-attribute', { type: 'boolean', default: false, describe: 'One row per attribute, instead of one per shared order' })
          .epilogue('Attributes with the same source order and refresh rules share a row. Active rules only. A rule filter is shown, not evaluated.'),
        handler: wrap(async (argv, app) => {
          app.requireInstance();
          const data = await showReconciliation(app.sdk, argv.class, { source: argv.source, byAttribute: argv['by-attribute'] === true });
          Object.defineProperty(data, '_formatted', { value: formatReconciliation(data), enumerable: false });
          const summary = data.filter ? `${data.filter.source} on ${data.class}: ${data.filter.has_rule ? `${data.rows.filter(row => row.rank).length} source order(s)` : 'no rule'}`
            : `${data.class}: ${data.rows.length ? `${data.rows.length} ${argv['by-attribute'] ? 'attribute(s)' : 'source order(s)'}` : 'no reconciliation rule that you can read'}, ${data.refresh_rules.length} data refresh rule(s)`;
          app.ok(data, { summary, breadcrumbs: data.rows.length && !data.filter ? [{ action: 'filter', cmd: `jsn cmdb reconciliation show ${data.class} --source <name>${connectionFlag(argv)}`, description: 'What one source may update' }] : [] });
        }) })
      .command({ command: 'data <ci>', describe: "Show who set each governed attribute of one CI, what each source reported, and values that did not come from the top source",
        builder: sub => sub.positional('ci', { type: 'string', describe: 'CI name or sys_id' })
          .option('all', { type: 'boolean', default: false, describe: 'Every attribute with a value, not only the governed ones' })
          .epilogue('Governed: a rule names the attribute, a rule for the whole class covers it and a source has updated or reported it, or more than one source reports it. Each source\'s value needs CMDB 360 (Multisource CMDB). Times are UTC.'),
        handler: wrap(async (argv, app) => {
          app.requireInstance();
          const data = await showReconciliationData(app.sdk, await resolveCI(app, argv.ci), { all: argv.all === true });
          Object.defineProperty(data, '_formatted', { value: formatReconciliationData(data), enumerable: false });
          app.ok(data, { summary: `${data.ci.name || data.ci.sys_id}: ${data.attributes.length} attribute(s), ${data.flagged} not from the top source`,
            breadcrumbs: [{ action: 'rules', cmd: `jsn cmdb reconciliation show ${data.ci.class}${connectionFlag(argv)}`, description: 'The source order behind this' }, ...(data.omitted ? [{ action: 'all', cmd: `jsn cmdb reconciliation data ${data.ci.sys_id} --all${connectionFlag(argv)}`, description: 'Every attribute with a value' }] : [])] });
        }) })
      .command({ command: 'recompute <class>', describe: "Rebuild the values on a class's CIs from what each source last reported, by the rules as they are now. Dry run unless you add --execute",
        builder: sub => sub.positional('class', { type: 'string', describe: 'CI class table name, for example cmdb_ci_linux_server' })
          .option('child-classes', { type: 'boolean', default: false, describe: 'Take in the CIs of its child classes too' })
          .option('related', { type: 'string', array: true, describe: 'Also recompute this related item table, with --child-classes. Repeatable' })
          .option('exclude-source', { type: 'string', describe: 'Drop what this source reported and use the other sources. Needs --delete-cis or --set' })
          .option('delete-cis', { type: 'boolean', default: false, describe: 'Delete the CIs known only from the excluded source' })
          .option('set', { type: 'string', array: true, describe: 'name=value to set on the CIs known only from the excluded source. Repeatable' })
          .option('query', { type: 'string', describe: 'Encoded query for the CIs the dry run samples. It cannot narrow a real run' })
          .option('refresh-metadata', { type: 'boolean', default: false, describe: 'Refresh table metadata before validating the filter (five-minute cache)' })
          .option('sample', { type: 'number', default: 20, describe: `How many CIs the dry run compares, up to ${MAX_SAMPLE}` })
          .option('dry-run', { type: 'boolean', describe: 'Show the count and a sample without changing anything (default), even with --execute' })
          .option('execute', { type: 'boolean', default: false, describe: 'Start the recompute after confirmation' })
          .option('limit', { type: 'number', default: DEFAULT_LIMIT, describe: 'Safety cap: --execute refuses if more items than this would be recomputed' })
          .option('yes', confirmFlag(argv => argv.execute === true && argv['dry-run'] !== true))
          .epilogue('Use it after a rule change, to apply the rules without waiting for every source to report again. It overwrites CMDB values, those typed by hand included, and there is no undo: only CI history and audit hold the old values, and a deleted CI may be in neither. ServiceNow recomputes every CI of the class that has a stored report; no filter narrows that. For each attribute the top-ranked source that has reported it wins, even when it is stale; with no rule the last report wins; what no source reported stays. Needs CMDB 360 (Multisource CMDB) and the sn_cmdb_admin or itil_admin role.'),
        handler: wrap(async (argv, app) => {
          app.requireInstance();
          const { sample: size, limit, query } = argv, dryRun = argv['dry-run'] === true || argv.execute !== true;
          if (!Number.isSafeInteger(limit) || limit < 1) throw errUsage('--limit must be a positive whole number. Nothing was started.');
          if (!Number.isSafeInteger(size) || size < 1 || size > MAX_SAMPLE) throw errUsage(`--sample must be a whole number from 1 to ${MAX_SAMPLE}.`);
          for (const flag of ['query', 'exclude-source']) if (argv[flag] !== undefined && !String(argv[flag]).trim()) throw errUsage(`--${flag} is empty. Nothing was started.`);
          if (query !== undefined && !dryRun) throw errUsage('--query only picks the CIs a dry run samples. ServiceNow recomputes every CI of the class, so leave it out with --execute. Nothing was started.');
          let values;
          try { values = parseFieldPairs({ field: argv.set }, '--set', 'name'); } catch (error) { throw errUsage(error.message); }
          const info = recomputeRequest(argv.class, { childClasses: argv['child-classes'] === true, related: argv.related || [], excluded: argv['exclude-source']?.trim(), deleteCis: argv['delete-cis'] === true, values });
          if (Object.keys(values).length) await checkWriteFields(app, argv.class, values, { action: 'update' });
          if (dryRun) {
            const data = await previewRecompute(app.sdk, info, { limit, query, size });
            Object.defineProperty(data, '_formatted', { value: formatRecompute(data), enumerable: false });
            app.ok(data, { summary: `Dry run: ${data.cis} CI(s) of ${data.class} would be recomputed; sample: ${sampleText(data.sample)}` });
            return;
          }
          const plan = await planRecompute(app.sdk, info), blocked = refusal(info, plan, limit);
          if (blocked) throw errUsage(`${blocked} Nothing was started.`);
          await (info.hard_delete ? confirmDelete : confirmAction)(app, argv, `Overwrite the CMDB values of ${itemsText(info, plan)} with what their sources last reported, values typed by hand included${info.source_to_ignore ? `, and ${knownOnly(info, plan)}` : ''}? There is no undo.`);
          const task = await startRecompute(app.sdk, info);
          app.ok({ ...describe(info, plan), dry_run: false, task }, { summary: `Started ${task.number || task.sys_id}: ${itemsText(info, plan)}`,
            breadcrumbs: [{ action: 'progress', cmd: `jsn records get --table cmdb_multisource_recomp_task --sys-id ${task.sys_id} -c number,state,complete_percentage,work_notes${connectionFlag(argv)}`, description: 'How far it has got. Setting state to Closed Incomplete stops it' }] });
        }) })
      .demandCommand(1, 'Name a reconciliation verb: show, data or recompute') };
}
