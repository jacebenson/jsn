// `jsn cataloguipolicies actions ...` — the children of a catalog UI policy.
//
// The Table API cannot write these: `ui_policy` is behind deny field ACLs with
// admin_overrides off, and `catalog_variable` is a choice field whose list is
// empty, so both are dropped without an error. The XML import writes them, so
// that is the only path offered here — a "table" mode would always lie.
import { errUsage, errUsageHint } from '../errors.js';
import { getStringField, verifyWriteBack } from '../helpers.js';
import { invalidateAfterMutation } from '../query-validate.js';
import { resolveRecord, unwrapSysId } from '../resolve-record.js';
import { newRecordSysId, writeRecordViaImport } from '../record-xml-write.js';
import { actionFlag, policyActions, resolveCatalogVariable } from '../catalog-ui-policy.js';

const TABLE = 'catalog_ui_policy_action';
const POLICIES = 'catalog_ui_policy';
const NOTHING = 'Nothing was written.';

const raw = value => String(value?.value ?? value ?? '').trim();

async function resolvePolicy(sdk, identifier) {
  const id = String(identifier ?? '').trim();
  if (!id) throw errUsage(`A catalog UI policy name or sys_id is required. ${NOTHING}`);
  const record = await resolveRecord(sdk, { table: POLICIES, identifier: id, matchField: 'short_description',
    displayValue: 'false', resource: 'catalog UI policy' });
  return record;
}

function confirmWrite(argv) {
  if (argv.yes) return;
  throw errUsage(`The action is written through the instance's XML import, in system context with business rules skipped. ${NOTHING} Pass --yes to confirm.`);
}

export function attachCatalogUiPolicyActionCommands(y, wrap) {
  return y
    // One nested group: the command tree keys on the first token, so
    // 'actions list' and 'actions create' would otherwise collide.
    .command({
      command: 'actions',
      describe: 'List or add the actions of a catalog UI policy',
      builder: (y) => y
        .command({
          command: 'list <policy>',
          describe: 'List the actions of a catalog UI policy (read-only)',
          builder: (y) => y.positional('policy', { type: 'string', describe: 'Catalog UI policy short description or sys_id' }),
          handler: wrap(async (argv, app) => {
        app.requireInstance();
        const policy = await resolvePolicy(app.sdk, argv.policy);
        const sysID = unwrapSysId(policy);
        const actions = await policyActions(app.sdk, sysID);
        const name = getStringField(policy, 'short_description') || sysID;
        app.ok({ policy: { sys_id: sysID, short_description: name }, actions }, {
          summary: `${actions.length} action(s) on catalog UI policy "${name}"`,
        });
          }),
        })
        .command({
      command: 'create <policy>',
      describe: 'Add an action to a catalog UI policy (XML import, needs --yes)',
      builder: (y) => y
        .positional('policy', { type: 'string', describe: 'Catalog UI policy short description or sys_id' })
        .option('variable', { type: 'string', describe: 'Variable name on the policy\'s item (software_name), IO:<sys_id>, or the sys_id' })
        .option('catalog-item', { type: 'string', describe: 'Catalog item sys_id, when the policy has none or the variable lives elsewhere' })
        .option('visible', { type: 'string', describe: 'true, false, or "leave alone"' })
        .option('mandatory', { type: 'string', describe: 'true, false, or "leave alone"' })
        .option('disabled', { type: 'string', describe: 'true, false, or "leave alone"' })
        .option('yes', { type: 'boolean', default: false, describe: 'Confirm the system-context write' })
        .epilogue('The Table API drops ui_policy and catalog_variable on this table without an error, so the action is written through the instance\'s XML import in system context, with business rules skipped. That needs the admin role, a UI session, and --yes. Nothing is written without it.'),
      handler: wrap(async (argv, app) => {
        app.requireInstance();
        const visible = actionFlag('visible', argv.visible);
        const mandatory = actionFlag('mandatory', argv.mandatory);
        const disabled = actionFlag('disabled', argv.disabled);
        const policy = await resolvePolicy(app.sdk, argv.policy);
        const policyID = unwrapSysId(policy);
        const policyName = getStringField(policy, 'short_description') || policyID;
        const catalogItem = String(argv.catalogItem ?? '').trim() || raw(policy.catalog_item);
        const variable = await resolveCatalogVariable(app.sdk, { catalogItem, variable: argv.variable });
        if (variable.ownerMismatch) {
          throw errUsageHint(`Variable ${variable.catalogVariable} belongs to catalog item ${raw(variable.owner) || '(none)'}, not ${catalogItem}. ${NOTHING}`,
            'Pass the matching --catalog-item, or the sys_id of a variable on this item.');
        }
        if (variable.viaVariableSet) {
          process.stderr.write(`⚠ ${variable.variableName} belongs to a variable set, not the item; the policy may not reach it. Check the policy's item and variable set.\n`);
        }
        confirmWrite(argv);
        const data = { ui_policy: policyID, catalog_item: catalogItem,
          catalog_variable: variable.catalogVariable, variable: variable.variableName };
        if (visible !== undefined) data.visible = visible;
        if (mandatory !== undefined) data.mandatory = mandatory;
        if (disabled !== undefined) data.disabled = disabled;
        const sysID = newRecordSysId();
        const { mismatches } = await writeRecordViaImport(app.sdk, { table: TABLE, sysId: sysID, data,
          verify: () => verifyWriteBack(app, TABLE, sysID, data) });
        invalidateAfterMutation(app, TABLE);
        for (const mismatch of mismatches) {
          process.stderr.write(`⚠ field "${mismatch.field}" was not persisted (sent: "${mismatch.sent}", got: "${mismatch.got}")\n`);
        }
        const record = await resolveRecord(app.sdk, { table: TABLE, identifier: sysID, displayValue: 'all', resource: 'catalog UI policy action' });
        app.ok(record, { summary: `Added ${variable.variableName} to catalog UI policy "${policyName}" through the XML import`,
          breadcrumbs: [{ action: 'actions', cmd: `jsn cataloguipolicies actions list ${JSON.stringify(policyName)}`, description: 'List this policy\'s actions' }] });
      }),
        }),
    });
}