// The export and plan verbs of a CMDB rule family. A family gives its nouns and how it reads, checks and shows its rules.
import { formatPlan, loadRuleFile, readTarget } from '../cmdb-rule-plan.js';
import { quoteShellArg } from '../helpers.js';

export const connectionOf = argv => (argv.profile ? ` --profile ${quoteShellArg(argv.profile)}` : argv.instance ? ` --instance ${quoteShellArg(argv.instance)}` : '');
export const plural = (count, one, many = `${one}s`) => `${count} ${count === 1 ? one : many}`;
const countsOf = ({ action, counts, changes }) => `${plural(counts.added, 'row')} added, ${counts.changed} changed, ${counts.deleted} deleted${action === 'update' && changes.some(change => change.kind === 'rule') ? ', and the rule itself changed' : ''}`;
const classArg = y => y.positional('class', { type: 'string', describe: 'CI class table name' });

export function ruleVerbs(wrap, family) {
  const { noun } = family;
  const send = (app, data, summary) => {
    Object.defineProperty(data, '_formatted', { value: `${summary}\n\n${formatPlan(data, family.format)}`, enumerable: false });
    app.ok(data, { summary });
  };
  const fileOptions = y => y.positional('file', { type: 'string', describe: 'JSON file in the form the export writes' })
    .option('delete-missing', { type: 'boolean', default: false, describe: `Treat stored ${family.rows} missing from a list that the file holds as deleted; without it they are kept and listed` });
  const planFile = (argv, app) => family.plan(app.sdk, loadRuleFile(argv.file), { deleteMissing: argv.deleteMissing === true });

  return {
    export: { command: 'export <class>', describe: `Print a class's ${noun} as the JSON file that plan takes`,
      builder: y => classArg(y).epilogue(`Save it with --out rules.json. ${family.exportNote}`),
      handler: wrap(async (argv, app) => {
        app.requireInstance();
        const { file, summary, warning } = await family.export(app.sdk, argv.class);
        Object.defineProperty(file, '_formatted', { value: JSON.stringify(file, null, 2), enumerable: false });
        app.ok(file, { summary, ...(warning ? { meta: { warnings: [warning] } } : {}) });
      }) },
    plan: { command: 'plan <file>', describe: 'Check an edited rule file and show what it would change and what the class would then use; writes nothing',
      builder: y => fileOptions(y).epilogue([`The file is what export writes: ${family.keys}, with the platform's column names.`,
        'A row with a sys_id changes that row, and a row without one is added. A column the file leaves out keeps its stored value. All problems are listed in one answer.', family.planNote].join('\n')),
      handler: wrap(async (argv, app) => {
        app.requireInstance();
        const { scopes, ...plan } = await planFile(argv, app), none = plan.action === 'none';
        const target = await readTarget(app.sdk, scopes, plan.warnings);
        send(app, { ...plan, target }, none ? `Nothing to change: ${plan.kept.length ? `every row in the file already matches the ${plan.class} ${noun}, and ${plural(plan.kept.length, 'stored row')} missing from it ${plan.kept.length === 1 ? 'is' : 'are'} kept` : `the file already matches the ${plan.class} ${noun}`}` : `Would ${plan.action === 'create' ? 'create' : 'change'} the ${plan.class} ${noun}: ${countsOf(plan)}; nothing written`);
      }) },
  };
}
