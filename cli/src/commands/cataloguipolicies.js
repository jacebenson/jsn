import { buildProfileCommand } from '../record-profiles.js';
import { buildRerunCommand } from '../helpers.js';
import { errUsage } from '../errors.js';
import { invalidateAfterMutation } from '../query-validate.js';
import { parseWhen, parseActions, checkPolicyPayload, planPolicyCreate, executePolicyCreate, formatPolicyPlan, policyCreateSummary, showCommand,
  addPolicyAction, removePolicyAction, formatActionChange, actionChangeSummary, itemPolicyList } from '../catalog-ui-policy.js';

// --item or --variable-set turns create into the guided path; without them -f/--data insert as before.
const guided = argv => ['item', 'variable-set', 'when', 'action'].some(flag => argv[flag] !== undefined);

const createHooks = {
  fieldFlags: { name: { field: 'short_description', type: 'string', describe: 'The policy\'s short description' } },
  createOptions: y => y
    .option('item', { type: 'string', describe: 'Catalog item (exact name or sys_id) the policy applies to' })
    .option('variable-set', { type: 'string', describe: 'Variable set (exact title or sys_id) the policy applies to, in place of --item' })
    .option('when', { type: 'string', describe: 'Condition: variable=value or variable!=value, several joined by ^ (all must hold); none means always' })
    .option('action', { type: 'string', array: true, describe: 'variable:settings, such as asset_tag:visible,mandatory; repeatable, one per variable' })
    .option('on-load', { type: 'boolean', default: true, describe: 'Also apply when the form loads; --no-on-load turns it off' })
    .option('reverse', { type: 'boolean', default: true, describe: 'Undo the actions when the condition stops holding; --no-reverse turns it off' })
    .option('yes', { type: 'boolean', default: false, describe: 'With --item or --variable-set: write the policy; without it, preview' }),
  createHelp: [
    'With --item or --variable-set, create writes a policy, its condition and its actions, naming variables by name:',
    '  jsn cataloguipolicies create --item "Standard Laptop" --name "Asset tag for hardware" --when request_type=hardware --action asset_tag:visible,mandatory --yes',
    'Action settings: visible or hidden, mandatory or optional, readonly or editable, and clear; a setting not named is left alone.',
    'Variables are the item\'s own and those of its variable sets, stored as IO:<sys_id>. An unknown or repeated variable, a name already used on the item, or anything outside the --when and --action forms is refused, and nothing is written.',
    'Without --yes it previews. The policy and its actions go in through one background script, since the Table API cannot set an action\'s policy or variable, in your selected scope and update set, then are read back; a failure or a difference exits 1.',
    'Without --item or --variable-set, create inserts -f and --data fields over the Table API as other record commands do.',
  ].join('\n'),
  // Every form is checked here, before the first request.
  validatePayload(payload, app, argv) {
    if (!guided(argv)) {
      if (argv['on-load'] === false || argv.reverse === false) throw errUsage('--no-on-load and --no-reverse need --item or --variable-set. Nothing was written.');
      return;
    }
    if ((argv.item === undefined) === (argv['variable-set'] === undefined)) throw errUsage('Give exactly one of --item or --variable-set. Nothing was written.');
    parseWhen(argv.when);
    parseActions(argv.action);
    checkPolicyPayload(payload);
  },
  async create(argv, app, payload, insert) {
    if (!guided(argv)) return insert(argv, app, payload);
    const plan = await planPolicyCreate(app.sdk, { payload, item: argv.item, variableSet: argv['variable-set'], when: argv.when, actions: argv.action, onLoad: argv['on-load'], reverse: argv.reverse });
    const base = { target: plan.target, policy: plan.policy, actions: plan.actions.map((action, index) => ({ ...action, ...plan.rows[index] })) };
    if (argv.yes !== true) {
      const rerun = buildRerunCommand(argv);
      const data = { dry_run: true, writes_performed: false, ...base, ...(rerun ? { rerun: `${rerun} --yes` } : {}) };
      Object.defineProperty(data, '_formatted', { value: formatPolicyPlan(plan, data.rerun), enumerable: false });
      return app.ok(data, { summary: `Dry run: would create catalog UI policy ${plan.policy.short_description} on ${plan.target.name} with ${plan.rows.length} action(s); nothing written` });
    }
    const result = await executePolicyCreate(app.sdk, plan, { scope: app.mutationContext?.application_id });
    invalidateAfterMutation(app, 'catalog_ui_policy');
    const data = { dry_run: false, ...base, ...result };
    const summary = policyCreateSummary(plan, result);
    Object.defineProperty(data, '_formatted', { value: [summary, ...result.mismatches.map(line => `  ${line}`)].join('\n'), enumerable: false });
    app.ok(data, { summary, ...(result.policy.sys_id ? { breadcrumbs: [{ action: 'show', cmd: showCommand(result.policy.sys_id), description: 'Read the policy and its actions back' }] } : {}) });
    if (!result.verified) process.exitCode = 1;
  },
};

const actionCommand = (wrap, action) => ({
  command: `${action} <policy> <variable>`,
  describe: action === 'add-action' ? 'Add an action on one variable to a catalog UI policy; previews without --yes' : 'Remove a catalog UI policy\'s action on one variable; previews without --yes',
  builder: y => {
    y = y.strict()
      .positional('policy', { type: 'string', describe: 'The policy: short description or sys_id' })
      .positional('variable', { type: 'string', describe: 'The variable\'s name, on the policy\'s item or its variable sets' });
    if (action === 'add-action') y = y.option('set', { type: 'string', demandOption: true, describe: 'Settings: visible or hidden, mandatory or optional, readonly or editable, clear; comma-separated' });
    return y.option('yes', { type: 'boolean', default: false, describe: 'Write the change; without it, preview' })
      .epilogue(action === 'add-action'
        ? 'Writes one catalog_ui_policy_action through a background script, since the Table API cannot set its policy or variable, then reads it back and exits nonzero unless it matches.\nA variable that already has an action on the policy is refused; remove-action it first.'
        : 'Deletes the action over the Table API, or through a background script when that leaves it, then reads back and exits nonzero unless it is gone.');
  },
  handler: wrap(async (argv, app) => {
    app.requireInstance();
    const options = { policy: argv.policy, variable: argv.variable, yes: argv.yes === true, scope: app.mutationContext?.application_id, context: app.mutationContext };
    const data = action === 'add-action' ? await addPolicyAction(app.sdk, { ...options, settings: argv.set }) : await removePolicyAction(app.sdk, options);
    if (!data.dry_run) invalidateAfterMutation(app, 'catalog_ui_policy_action');
    // The preview already needed the capture context, so the rerun carries it.
    const context = [['--expect-scope', argv.expectScope], ['--expect-update-set', argv.expectUpdateSet]].filter(([, value]) => value).flat();
    if (data.rerun) data.rerun = buildRerunCommand(argv, { rerun: [...data.rerun, ...context] });
    if (data.verified === false) process.exitCode = 1;
    Object.defineProperty(data, '_formatted', { value: formatActionChange(data), enumerable: false });
    app.ok(data, { summary: actionChangeSummary(data), breadcrumbs: [{ action: 'show', cmd: showCommand(data.policy.sys_id), description: 'The policy and its actions' }] });
  }),
});

export const cataloguipoliciesCmd = wrap => {
  const command = buildProfileCommand('cataloguipolicies', wrap, {
    ...createHooks,
    ...itemPolicyList,
    extraSubcommands: [
      { name: 'add-action', description: 'Add an action on one variable, previewed first' },
      { name: 'remove-action', description: 'Remove the action on one variable, previewed first' },
    ],
  });
  const baseBuilder = command.builder;
  command.builder = yargs => baseBuilder(yargs).command(actionCommand(wrap, 'add-action')).command(actionCommand(wrap, 'remove-action'));
  return command;
};
