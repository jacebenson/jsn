import { quoteShellArg } from '../helpers.js';
import { formatIdentifiers, showIdentifiers } from '../cmdb-identifiers.js';

export function cmdbIdentifiersCmd(wrap) {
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
          const connection = argv.profile ? ` --profile ${quoteShellArg(argv.profile)}` : argv.instance ? ` --instance ${quoteShellArg(argv.instance)}` : '';
          const { rule } = data;
          const summary = !rule ? `No identification rule that you can read covers ${data.class}`
            : `${data.class}: ${rule.independent ? 'independent' : 'dependent'}, ${rule.inherited ? `rule inherited from ${rule.class}` : 'own rule'}, ${rule.entries.filter(entry => entry.active).length} active entry(ies)${data.reaches_independent !== false ? '' : ', no parent chain to an independent class'}${data.dynamic_ire ? ', not used while Dynamic IRE is on' : ''}`;
          app.ok(data, { summary, breadcrumbs: [...new Set(data.parents.filter(step => step.level === 1).map(step => step.parent))].slice(0, 3)
            .map(parent => ({ action: 'show', cmd: `jsn cmdb identifiers show ${parent}${connection}`, description: `Rule for the parent class ${parent}` })) });
        }) })
      .demandCommand(1, 'Name an identifiers verb: show') };
}
