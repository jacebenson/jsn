import { buildProfileCommand } from '../record-profiles.js';
import { buildRerunCommand, reportNotPersisted, verifyWriteBack } from '../helpers.js';
import { createRecord } from '../records-engine.js';
import { invalidateAfterMutation } from '../query-validate.js';
import { unwrapSysId } from '../resolve-record.js';
import { aclsForField, formatAclsForField } from '../acl-field.js';
import { aclCreateSummary, aclRoleSummary, changeAclRole, createActivates, finishAclCreate, formatAclCreate, formatAclRole, planAclRoles } from '../acl-roles.js';

const CAPTURE_HELP = 'The rows are application files: the write needs a capture context like any customization write, and afterwards jsn reads the selected update set for each row\'s capture (INSERT_OR_UPDATE, or DELETE for a removed row) and exits nonzero when one is missing.';

const roleCommand = (wrap, action) => ({
  command: `${action} <acl> <role>`,
  describe: action === 'add-role'
    ? 'Add a role to an ACL\'s Requires role list; previews without --yes'
    : 'Remove a role from an ACL\'s Requires role list; previews without --yes',
  builder: y => {
    y.strict()
      .positional('acl', { type: 'string', describe: 'The ACL: sys_id, or name with --operation when the name repeats' })
      .positional('role', { type: 'string', describe: 'The role: name or sys_id' })
      .option('operation', { type: 'string', describe: 'The ACL operation (read, write, create, delete ...) when its name matches more than one ACL' })
      .option('yes', { type: 'boolean', default: false, describe: 'Write the change; without it, show the ACL\'s roles and what would change' });
    if (action === 'remove-role') y.option('allow-no-roles', { type: 'boolean', default: false, describe: 'Allow removing the last role, leaving the role check open to every user' });
    return y.epilogue(`Writes or deletes the sys_security_acl_role row, reads the ACL's roles back, and exits nonzero unless the read-back agrees.\n${CAPTURE_HELP}`);
  },
  handler: wrap(async (argv, app) => {
    app.requireInstance();
    const data = await changeAclRole(app.sdk, { action, acl: argv.acl, role: argv.role, operation: argv.operation, allowNoRoles: argv['allow-no-roles'], yes: argv.yes, context: app.mutationContext });
    // The preview already needed the capture context, so the rerun carries it.
    const context = [['--expect-scope', argv.expectScope], ['--expect-update-set', argv.expectUpdateSet]].filter(([, value]) => value).flat();
    if (data.rerun) data.rerun = buildRerunCommand(argv, { rerun: [...data.rerun, ...context] });
    if (!data.dry_run) invalidateAfterMutation(app, 'sys_security_acl_role');
    if (data.verified === false || (data.capture && data.capture.status !== 'captured')) process.exitCode = 1;
    Object.defineProperty(data, '_formatted', { value: formatAclRole(data), enumerable: false });
    app.ok(data, { summary: aclRoleSummary(data) });
  }),
});

const forCommand = wrap => ({
  command: 'for <column>',
  describe: 'Show every ACL that applies to a field, for read, write, create and delete, and which ones the platform uses (read-only)',
  builder: y => y.strict()
    .positional('column', { type: 'string', describe: 'The field as <table>.<field>, such as incident.short_description' })
    .epilogue(['Lists the table and field rules on the table, those inherited from parent tables and the * wildcards, with each rule\'s roles, condition, script, decision type and active state.',
      'It marks which rules the platform uses (the nearest name that has rules of that decision type), says when an operation has no rule on the field itself and what is used instead, and counts rules this account cannot read. Other operations, such as report_on and query_range: jsn acls list.',
      'The list is the rules, not a verdict: nothing is evaluated. Whether one user passes them on one record, for the operations access-analyzer takes: jsn access-analyzer check, or, on a profile that is not read-only, jsn access-analyzer run --field for the field.',
      'Example: jsn acls for incident.short_description'].join('\n')),
  handler: wrap(async (argv, app) => {
    app.requireInstance();
    const data = await aclsForField(app.sdk, argv.column);
    Object.defineProperty(data, '_formatted', { value: formatAclsForField(data), enumerable: false });
    const missing = data.operations.filter(op => !op.own_field_rule).map(op => op.operation);
    app.ok(data, { summary: `${data.count} ACL(s) apply to ${data.table}.${data.field}${data.hidden_count ? `, and ${data.hidden_count} more this account cannot read` : ''}${data.hidden_check_error ? ', and hidden rules or roles could not be checked' : ''}${missing.length ? `; no active rule of its own for ${missing.join(', ')}` : ''}` });
  }),
});

const createHooks = {
  createOptions: y => y.option('role', { type: 'string', array: true, describe: 'A role the ACL requires (name or sys_id); repeatable, and a user needs any one' }),
  createHelp: ['--role writes the ACL with its Requires role list in one call: every role is found before the first write, the ACL is inserted inactive, given the roles, cleared of any role the platform adds by itself (snc_internal when Explicit Roles is on), and made active only when its roles read back as exactly the ones given. A failure part way leaves it inactive and exits 1.',
    CAPTURE_HELP,
    'Example: jsn acls create -f name=incident.business_service -f operation=write -f "condition=priority!=1^EQ" --role itil --expect-scope global --expect-update-set "My changes"',
    'Later changes: jsn acls add-role and jsn acls remove-role.'].join('\n'),
  async create(argv, app, payload, insertRecord) {
    const roles = argv.role === undefined ? [] : [argv.role].flat();
    if (!roles.length) return insertRecord(argv, app, payload);
    const wanted = await planAclRoles(app.sdk, roles);
    const sent = { ...payload, active: 'false' };
    const record = await createRecord(app.sdk, { table: 'sys_security_acl', data: sent });
    invalidateAfterMutation(app, 'sys_security_acl');
    const sysId = unwrapSysId(record);
    if (!sysId) throw new Error('The sys_security_acl insert returned no sys_id, so no role was written. Look for the inactive ACL with jsn acls list.');
    reportNotPersisted(await verifyWriteBack(app, 'sys_security_acl', sysId, sent, record, { created: true }), { action: 'create', writeMode: 'table', table: 'sys_security_acl', sysId, app });
    const result = await finishAclCreate(app.sdk, { record, wanted, activate: createActivates(payload), set: app.mutationContext?.update_set });
    const data = Object.assign(record, result, { sys_id: sysId });
    if (!data.verified || data.capture.status !== 'captured') process.exitCode = 1;
    Object.defineProperty(data, '_formatted', { value: formatAclCreate(data), enumerable: false });
    app.ok(data, { summary: aclCreateSummary(data), breadcrumbs: [{ action: 'show', cmd: `jsn acls show ${data.sys_id}`, description: 'View the new ACL and its roles' }] });
  },
};

export const aclsCmd = wrap => {
  const command = buildProfileCommand('acls', wrap, {
    ...createHooks,
    listHelp: 'Every ACL that applies to one field, inherited and wildcard names included: jsn acls for incident.caller_id',
    extraSubcommands: [{ name: 'for', description: 'Every ACL that applies to a field, per operation, and which ones the platform uses' },
      { name: 'add-role', description: 'Add a role to an ACL, previewed first' },
      { name: 'remove-role', description: 'Remove a role from an ACL, previewed first' }],
  });
  const baseBuilder = command.builder;
  command.builder = yargs => baseBuilder(yargs).command(forCommand(wrap)).command(roleCommand(wrap, 'add-role')).command(roleCommand(wrap, 'remove-role'));
  return command;
};
