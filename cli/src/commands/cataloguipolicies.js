import { buildProfileCommand } from '../record-profiles.js';
import { buildRerunCommand } from '../helpers.js';
import { errUsage } from '../errors.js';
import { invalidateAfterMutation } from '../query-validate.js';
import { parseWhen, parseActions, checkPolicyPayload, planPolicyCreate, executePolicyCreate, formatPolicyPlan, policyCreateSummary, showCommand } from '../catalog-ui-policy.js';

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

export const cataloguipoliciesCmd = wrap => buildProfileCommand('cataloguipolicies', wrap, createHooks);
