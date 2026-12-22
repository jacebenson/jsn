import { exportReconciliation, planReconciliation, planReconciliationRemoval, writeReconciliation } from '../cmdb-reconciliation-apply.js';
import { formatReconciliation, showReconciliation } from '../cmdb-reconciliation.js';
import { connectionOf, plural, ruleVerbs } from './cmdb-rule-verbs.js';

const FAMILY = {
  name: 'reconciliation', noun: 'reconciliation rules', rows: 'rules', keys: '"class", "rules" (static), "dynamic_rules" and "refresh_rules"',
  show: showReconciliation, format: formatReconciliation, plan: planReconciliation, write: writeReconciliation, planRemoval: planReconciliationRemoval, remove: writeReconciliation,
  exportNote: 'Only rules on the class itself are written. Rules it inherits stay with the class that owns them.',
  planNote: `A refresh period is written as 7d, 12h, 1d 12h or 0. A row of each list, with every column it takes:
  rules: {"discovery_source":"ServiceNow","priority":100,"attributes":"os,ram","null_update":"","condition":"","active":true}
  dynamic_rules: {"rule_type":"most_reported","attributes":"cpu_name","condition":"","active":true}
  refresh_rules: {"discovery_source":"ServiceNow","duration":"7d","active":true}`,
  applyNote: ' plan --help shows a row of each list.',
  removeNote: 'Static, dynamic and data refresh rules are deleted one at a time.',
  async export(sdk, name) {
    const { file, inherited_from: from } = await exportReconciliation(sdk, name);
    return { file, summary: `${file.class}: ${plural(file.rules.length, 'static rule')}, ${plural(file.dynamic_rules.length, 'dynamic rule')}, ${plural(file.refresh_rules.length, 'data refresh rule')} of its own`,
      warning: from.length && `${file.class} also inherits rules from ${from.join(', ')}. They are not in this file.` };
  },
  removal({ class: name, counts, falls_back_to: from }) {
    return { what: `${plural(counts.deleted, 'reconciliation rule')} on ${name}`, would: from.length ? `it would use only what it inherits from ${from.join(', ')}` : 'it would have no reconciliation rule, and any source could update any attribute',
      now: from.length ? `it now uses only what it inherits from ${from.join(', ')}` : 'it now has no reconciliation rule' };
  },
};

export function cmdbReconciliationCmd(wrap) {
  const verbs = ruleVerbs(wrap, FAMILY);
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
          app.ok(data, { summary, breadcrumbs: data.rows.length && !data.filter ? [{ action: 'filter', cmd: `jsn cmdb reconciliation show ${data.class} --source <name>${connectionOf(argv)}`, description: 'What one source may update' }] : [] });
        }) })
      .command(verbs.export).command(verbs.plan).command(verbs.apply).command(verbs.remove)
      .demandCommand(1, 'Name a reconciliation verb: show, export, plan, apply or remove') };
}
