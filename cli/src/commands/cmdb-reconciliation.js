import { formatReconciliation, showReconciliation } from '../cmdb-reconciliation.js';
import { quoteShellArg } from '../helpers.js';

export function cmdbReconciliationCmd(wrap) {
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
          const connection = argv.profile ? ` --profile ${quoteShellArg(argv.profile)}` : argv.instance ? ` --instance ${quoteShellArg(argv.instance)}` : '';
          const summary = data.filter ? `${data.filter.source} on ${data.class}: ${data.filter.has_rule ? `${data.rows.filter(row => row.rank).length} source order(s)` : 'no rule'}`
            : `${data.class}: ${data.rows.length ? `${data.rows.length} ${argv['by-attribute'] ? 'attribute(s)' : 'source order(s)'}` : 'no reconciliation rule that you can read'}, ${data.refresh_rules.length} data refresh rule(s)`;
          app.ok(data, { summary, breadcrumbs: data.rows.length && !data.filter ? [{ action: 'filter', cmd: `jsn cmdb reconciliation show ${data.class} --source <name>${connection}`, description: 'What one source may update' }] : [] });
        }) })
      .demandCommand(1, 'Name a reconciliation verb: show') };
}
