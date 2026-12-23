import { formatReconciliation, showReconciliation } from '../cmdb-reconciliation.js';
import { formatReconciliationData, showReconciliationData } from '../cmdb-reconciliation-data.js';
import { quoteShellArg } from '../helpers.js';

const connectionFlag = argv => (argv.profile ? ` --profile ${quoteShellArg(argv.profile)}` : argv.instance ? ` --instance ${quoteShellArg(argv.instance)}` : '');

export function cmdbReconciliationCmd(wrap, resolveCI) {
  return { command: 'reconciliation <verb>', describe: 'Reconciliation rules: which discovery source may update each attribute of a class',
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
      .demandCommand(1, 'Name a reconciliation verb: show or data') };
}
