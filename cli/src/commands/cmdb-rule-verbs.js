// The export, plan, apply and remove verbs of a CMDB rule family. A family gives its nouns, how it reads, checks and shows its
// rules, and the wording of a removal; what a write needs and how its answer reads is the same for all of them.
import { formatPlan, loadRuleFile, readTarget } from '../cmdb-rule-plan.js';
import { AppError } from '../errors.js';
import { CONFIRM_FLAG, confirmWrite, quoteShellArg } from '../helpers.js';
import { assertMutationScope } from '../intended-context.js';
import { deniedOperation } from '../preferences.js';

export const connectionOf = argv => (argv.profile ? ` --profile ${quoteShellArg(argv.profile)}` : argv.instance ? ` --instance ${quoteShellArg(argv.instance)}` : '');
export const plural = (count, one, many = `${one}s`) => `${count} ${count === 1 ? one : many}`;
const targetFlags = target => (target ? ` --expect-scope ${quoteShellArg(target.scope)} --expect-update-set ${quoteShellArg(target.update_set)}` : '');
const targetOf = ({ mutationContext: context }) => (context?.update_set ? { scope: context.scope, update_set: context.update_set.name } : null);
const countsOf = ({ action, counts, changes }) => `${plural(counts.added, 'row')} added, ${counts.changed} changed, ${counts.deleted} deleted${action === 'update' && changes.some(change => change.kind === 'rule') ? ', and the rule itself changed' : ''}`;
const unchanged = ({ class: name, kept }, noun) => `Nothing to change: ${kept.length ? `every row in the file already matches the ${name} ${noun}, and ${plural(kept.length, 'stored row')} missing from it ${kept.length === 1 ? 'is' : 'are'} kept` : `the file already matches the ${name} ${noun}`}`;
const classArg = y => y.positional('class', { type: 'string', describe: 'CI class table name' });

export function ruleVerbs(wrap, family) {
  const { name, noun } = family, path = `jsn cmdb ${name}`;
  const send = (app, data, summary, breadcrumbs = []) => {
    Object.defineProperty(data, '_formatted', { value: `${summary}\n\n${formatPlan(data, family.format)}`, enumerable: false });
    app.ok(data, { summary, breadcrumbs });
  };
  const fileOptions = y => y.positional('file', { type: 'string', describe: 'JSON file in the form the export writes' })
    .option('delete-missing', { type: 'boolean', default: false, describe: `Delete stored ${family.rows} missing from a list that the file holds; without it they are kept and listed` });
  const planFile = (argv, app) => family.plan(app.sdk, loadRuleFile(argv.file), { deleteMissing: argv.deleteMissing === true });

  async function write(argv, app, { scopes, ...plan }, { ask, done, work }) {
    // The command counts as one operation before it runs, and only the plan knows which others its rows need.
    const denied = deniedOperation(argv, app.config, plan.changes.map(change => (change.op === 'insert' ? 'create' : change.op)));
    if (denied) throw new AppError(denied.code, denied.message, `${denied.hint}Nothing was written.`);
    const connection = connectionOf(argv), target = targetOf(app);
    for (const scope of scopes) assertMutationScope(app.mutationContext, scope, `The ${noun}`);
    if (!(await confirmWrite(argv, app, `${ask}?`))) return send(app, { ...plan, cancelled: true }, 'Cancelled; nothing was written');
    const data = { ...plan, target, ...await work(`${connection}${targetFlags(target)}`) };
    try { data.after = await family.show(app.sdk, plan.class); } catch (error) { data.after = null; data.warnings = [...plan.warnings, `The class's rules could not be read back afterwards: ${error.message}`]; }
    if (!data.verified) process.exitCode = 1;
    return send(app, data, data.error || done, [{ action: 'show', cmd: `${path} show ${plan.class}${connection}`, description: 'Show the rules in force for the class' }]);
  }

  return {
    export: { command: 'export <class>', describe: `Print a class's ${noun} as the JSON file that plan and apply take`,
      builder: y => classArg(y).epilogue(`Save it with --out rules.json. ${family.exportNote}`),
      handler: wrap(async (argv, app) => {
        app.requireInstance();
        const { file, summary, warning } = await family.export(app.sdk, argv.class);
        Object.defineProperty(file, '_formatted', { value: JSON.stringify(file, null, 2), enumerable: false });
        app.ok(file, { summary, ...(warning ? { meta: { warnings: [warning] } } : {}) });
      }) },
    plan: { command: 'plan <file>', describe: 'Check an edited rule file and show what apply would write and what the class would then use; writes nothing',
      builder: y => fileOptions(y).epilogue([`The file is what export writes: ${family.keys}, with the platform's column names.`,
        'A row with a sys_id changes that row, and a row without one is added. A column the file leaves out keeps its stored value. All problems are listed in one answer.', family.planNote].join('\n')),
      handler: wrap(async (argv, app) => {
        app.requireInstance();
        const { scopes, ...plan } = await planFile(argv, app), none = plan.action === 'none';
        const target = await readTarget(app.sdk, scopes, plan.warnings);
        send(app, { ...plan, target }, none ? unchanged(plan, noun) : `Would ${plan.action === 'create' ? 'create' : 'change'} the ${plan.class} ${noun}: ${countsOf(plan)}; nothing written`,
          none ? [] : [{ action: 'apply', cmd: `${path} apply ${quoteShellArg(argv.file)}${argv.deleteMissing ? ' --delete-missing' : ''} --yes${connectionOf(argv)}${targetFlags(target)}`, description: 'Write these changes' }]);
      }) },
    apply: { command: 'apply <file>', describe: 'Write an edited rule file: plan it again, write each row and read it back',
      builder: y => fileOptions(y).option('yes', CONFIRM_FLAG)
        .epilogue(`Run plan first. The first row that fails, or reads back differently, stops the rest and exits 1; the answer lists the rows written, those not tried, and the commands that put the written rows back.${family.applyNote || ''}`),
      handler: wrap(async (argv, app) => {
        app.requireInstance();
        const plan = await planFile(argv, app), create = plan.action === 'create';
        if (plan.action === 'none') { const { scopes: _scopes, ...same } = plan; return send(app, { ...same, verified: true }, unchanged(plan, noun)); }
        return write(argv, app, plan, { ask: `${create ? 'Create' : 'Change'} the ${plan.class} ${noun} on ${app.getEffectiveInstance()}: ${countsOf(plan)}`,
          done: `${create ? 'Created' : 'Changed'} the ${plan.class} ${noun}: ${countsOf(plan)}; every row read back as written`, work: suffix => family.write(app.sdk, plan, suffix) });
      }) },
    remove: { command: 'remove <class>', describe: `Delete the ${noun} a class owns, so it goes back to what it inherits`,
      builder: y => classArg(y).option('dry-run', { type: 'boolean', default: false, describe: `Show what the class would fall back to and who else uses the ${noun}; writes nothing` }).option('yes', CONFIRM_FLAG)
        .epilogue(`${family.removeNote} The answer keeps what was deleted under "removed", and apply takes that saved answer to make it again with new sys_ids.`),
      handler: wrap(async (argv, app) => {
        app.requireInstance();
        const plan = await family.planRemoval(app.sdk, argv.class), { what, would, now, others = '' } = family.removal(plan);
        if (argv.dryRun === true) {
          const { scopes, ...shown } = plan, target = await readTarget(app.sdk, scopes, plan.warnings);
          return send(app, { dry_run: true, ...shown, target }, `Dry run: would delete ${what}; ${would}; nothing written`,
            [{ action: 'remove', cmd: `${path} remove ${plan.class} --yes${connectionOf(argv)}${targetFlags(target)}`, description: `Delete the ${noun}` }]);
        }
        return write(argv, app, plan, { ask: `Delete ${what} on ${app.getEffectiveInstance()}, so ${would}${others}`, done: `Deleted ${what}; ${now}`, work: suffix => family.remove(app.sdk, plan, suffix) });
      }) },
  };
}
