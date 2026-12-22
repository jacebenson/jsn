import { formatIdentifiers, showIdentifiers } from '../cmdb-identifiers.js';
import { planRemoval, removeIdentifiers, writeIdentifiers } from '../cmdb-identifiers-apply.js';
import { exportIdentifiers, planIdentifiers } from '../cmdb-identifiers-plan.js';
import { connectionOf, plural, ruleVerbs } from './cmdb-rule-verbs.js';

const FAMILY = {
  name: 'identifiers', noun: 'identification rule', rows: 'entries', keys: '"class", "rule", "entries" and "related_entries"',
  show: showIdentifiers, format: view => formatIdentifiers(view, { planned: true }), plan: planIdentifiers, write: writeIdentifiers, planRemoval, remove: removeIdentifiers,
  exportNote: 'A class that inherits its rule gets the inherited rule written as a new one of its own, with no sys_ids.',
  planNote: 'Containment and hosting rules are not in the file. Change those in CI Class Manager.',
  applyNote: ' A new rule is switched on last.', removeNote: 'The platform deletes the entries with the rule.',
  async export(sdk, name) {
    const { file, inherited_from: from, unused } = await exportIdentifiers(sdk, name);
    return { file, summary: `${file.class}: ${from ? `inherits the ${from} rule, written here as a new rule of its own` : 'own rule'}, ${plural(file.entries.length, 'entry', 'entries')}, ${plural(file.related_entries.length, 'related entry', 'related entries')}`,
      warning: from ? `${file.class} inherits its rule from ${from}. Applying this file gives it a rule of its own.`
        : unused && `This is the rule ${file.class} owns, but it ${unused}. jsn cmdb identifiers show ${file.class} shows the rule in force.` };
  },
  removal({ class: name, counts, falls_back_to: next, in_force: inForce, used_by: { inherited_by: users, fallback_from: fallers } }) {
    const what = `the ${name} identification rule with ${plural(counts.deleted, 'entry', 'entries')}`;
    // The nearest rule is in force already, so a rule that IRE passes over goes without a change.
    if (!inForce) return { what, would: `it is not in force, so ${next ? `${name} would go on using the ${next} rule` : `${name} would still have no rule`}`, now: `it was not in force, and ${next ? `${name} still uses the ${next} rule` : `${name} still has no rule`}` };
    return { what, would: next ? `it would use the ${next} rule instead` : 'it would have no rule at all', now: next ? `it now uses the ${next} rule instead` : 'it now has no rule at all',
      others: `${users.length ? `, and so would ${plural(users.length, 'class', 'classes')} that inherit it` : ''}${fallers.length ? `, and ${plural(fallers.length, 'class', 'classes')} could no longer fall back to it` : ''}` };
  },
};

export function cmdbIdentifiersCmd(wrap) {
  const verbs = ruleVerbs(wrap, FAMILY);
  return { command: 'identifiers <verb>', describe: 'Identification rules: how IRE matches a class, and which parents a dependent class needs',
    builder: y => y.strict()
      .command({ command: 'show <class>', describe: 'Show the identification rule in force for a class, own or inherited, with its parents up to an independent class',
        builder: sub => sub.positional('class', { type: 'string', describe: 'CI class table name, for example cmdb_ci_linux_server' })
          .option('all', { type: 'boolean', default: false, describe: 'Also show inactive rules and entries' })
          .epilogue('Entries are listed in the order IRE tries them. For a dependent class, "parents" lists each containment or hosting rule and the relationship a payload must carry. While Dynamic IRE is on, IRE identifies hardware classes without these rules, and "dynamic_ire" says so.'),
        handler: wrap(async (argv, app) => {
          app.requireInstance();
          const data = await showIdentifiers(app.sdk, argv.class, { all: argv.all === true });
          Object.defineProperty(data, '_formatted', { value: formatIdentifiers(data), enumerable: false });
          const connection = connectionOf(argv);
          const { rule } = data;
          const summary = !rule ? `No identification rule that you can read covers ${data.class}`
            : `${data.class}: ${rule.independent ? 'independent' : 'dependent'}, ${rule.inherited ? `rule inherited from ${rule.class}` : 'own rule'}, ${rule.entries.filter(entry => entry.active).length} active entry(ies)${data.reaches_independent !== false ? '' : ', no parent chain to an independent class'}${data.dynamic_ire ? ', not used while Dynamic IRE is on' : ''}`;
          app.ok(data, { summary, breadcrumbs: [...new Set(data.parents.filter(step => step.level === 1).map(step => step.parent))].slice(0, 3)
            .map(parent => ({ action: 'show', cmd: `jsn cmdb identifiers show ${parent}${connection}`, description: `Rule for the parent class ${parent}` })) });
        }) })
      .command(verbs.export).command(verbs.plan).command(verbs.apply).command(verbs.remove)
      .demandCommand(1, 'Name an identifiers verb: show, export, plan, apply or remove') };
}
