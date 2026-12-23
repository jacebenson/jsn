import { buildProfileCommand } from '../record-profiles.js';
import { inheritedTableList } from '../inherited-table-list.js';
import { assertSafeExactMatch, getStringField, quoteShellArg } from '../helpers.js';
import { businessRuleWarnings } from '../business-rule-warnings.js';
import { currentTestingGuidance } from '../preferences.js';
import { withTableBehavior } from './table-behavior.js';
import { withTableAudit } from './table-audit.js';
import { tableCreateHooks } from '../table-create.js';
import { withPrivilegeRequests } from './privilege-requests.js';
import { withFixScriptRun } from './fixscript-run.js';
import { withScheduledJobHealth } from './scheduled-job-health.js';
import { withScheduleEntries, validateScheduleFields } from './schedule-entries.js';
import { withEmailExtras } from './email-extra.js';
import { withUserCriteriaCheck } from './usercriteria-check.js';
import { withPageCreate } from './sppages-create.js';
import { withWidgetCreate } from './spwidgets-create.js';
import { withPageTree, withSubcommands, withWidgetWhere } from './sp-layout.js';
import { pageWriteCommands, widgetUpdateCommand } from './sp-write.js';
import { widgetDevCommands } from './sp-widget-dev.js';
import { findOne } from '../sp-portal.js';
import { isSysId, unwrapSysId } from '../resolve-record.js';
import { CodeNotFound } from '../errors.js';
// Simple table-based commands — singular names passed for grammar
// Default columns and aliases match the Go version exactly

async function fetchExtensionChain(sdk, record) {
  const chain = [];
  let current = record;
  let depth = 0;
  const maxDepth = 10;

  while (current && depth < maxDepth) {
    const name = getStringField(current, 'name');
    if (name) {
      chain.push(name);
    }

    const superClass = current.super_class;
    if (!superClass) break;

    let superClassSysId;
    if (typeof superClass === 'object' && superClass != null) {
      superClassSysId = superClass.value;
    } else if (typeof superClass === 'string') {
      superClassSysId = superClass;
    } else {
      break;
    }

    if (!superClassSysId) break;

    const params = new URLSearchParams();
    params.set('sysparm_query', `sys_id=${superClassSysId}`);
    params.set('sysparm_limit', '1');
    params.set('sysparm_fields', 'name,super_class');
    params.set('sysparm_display_value', 'all');

    const records = await sdk.list('sys_db_object', params);
    if (records.length === 0) break;

    current = records[0];
    depth++;
  }

  return chain;
}

export { actionsCmd } from './actions.js';

function includeGuidance(argv, app) {
  return currentTestingGuidance({ argv, config: app?.config, context: 'includes' });
}

export const includesCmd = (wrap) => buildProfileCommand('includes', wrap, {
  updateHelp: 'Example, the script from MyUtil.js byte for byte:\n  jsn includes update MyUtil --script-file MyUtil.js --expect-scope global --expect-update-set "My fix"',
  createBreadcrumbs: (argv, app) => includeGuidance(argv, app)?.hints || [],
  createHelp: argv => {
    const guidance = includeGuidance(argv);
    return [
      'Behavior is untested until the intended check runs. Behavior verification is a separate, explicitly approved operation, not performed by includes create.',
      ...(guidance ? [`Testing guidance from jsn preferences: ${guidance.text}`] : ['Testing recommendations are disabled by jsn preferences.']),
      ...(guidance?.methods.includes('scan') ? [
        `${guidance.suggestMissing ? 'Review jsn scan checks create --help and jsn scan run --help.' : 'Review jsn scan run --help.'} A suitable scripted Instance Scan check can execute intended behavior server-side without jsn eval, but still executes code; it is not a safety bypass.`,
        'Supply the intended target and check identity. Method, inputs and expected value must come from the task, never inferred from submitted source.',
        'Confirm positive evidence that the intended check executed and its assertion passed. A completed scan or zero findings alone is not behavioral correctness. Skipped or unreadable execution remains unverified.',
        'Live end-to-end validation is unverified and blocked by #551. Do not assume script-only checks participate in record or update-set point scans. On an approved disposable target, a future verified example must demonstrate a deliberate assertion failure producing a finding, then a restored pass.',
      ] : []),
      'Creation adds no check or scan and does not verify capture; it only warns when a field sent was not stored.',
    ].join('\n\n');
  },
});

export const rulesCmd = (wrap) => buildProfileCommand('rules', wrap, {
  ...inheritedTableList('rules', 'sys_script', 'collection'),
  writeWarnings: businessRuleWarnings,
});

export const clientScriptsCmd = (wrap) => buildProfileCommand('clientscripts', wrap, inheritedTableList('clientscripts', 'sys_script_client', 'table'));

export const uiActionsCmd = (wrap) => buildProfileCommand('uiactions', wrap, inheritedTableList('uiactions', 'sys_ui_action', 'table'));

// NOTE: uipolicies has exactly ONE definition — the rich one in
// ./uipolicies.js (re-exported below at the bottom of this file). A plain
// buildDevCmd('uipolicies', ...) factory used to live here, but yargs keeps
// the LAST registration of a duplicate command name, and cli.js registers
// this module's uiPoliciesCmd before uipoliciesCmd — so the factory version
// was dead code shadowing nothing. Deleted; the re-export is the behavior.

export const tablesCmd = (wrap) => withTableAudit(withTableBehavior(buildProfileCommand('tables', wrap, {
  ...tableCreateHooks,
  async onShow(record, app) {
    const tableName = getStringField(record, 'name');
    const [count, extChain] = await Promise.all([
      app.sdk.aggregateCount('sys_dictionary', 'name=' + tableName),
      fetchExtensionChain(app.sdk, record),
    ]);
    record._column_count = count;
    record._extension_info = { chain: extChain };
  },
  extraSubcommands: [
    { name: 'behavior', description: 'Read-only behavior inventory (dictionary, ACLs, rules, scripts, actions, policies, notifications, styles, views, flow triggers)' },
    { name: 'audit', description: 'Audit status (table, fields, inserts, deletes) and switches to change it; reads are never audited' },
  ],
}), wrap), wrap);

export { columnsCmd } from './columns.js';

// Read-only commands (Go only has list/show)
export { importCmd } from './import.js';
export const spPagesCmd = (wrap) => withSubcommands(withPageTree(withPageCreate(buildProfileCommand('sppages', wrap, {
  extraSubcommands: [{ name: 'create', description: 'Create a page that shows one widget, with its container, row and column' },
    { name: 'tree', description: 'Show a page\'s layout as a tree, with each widget instance and its options' },
    { name: 'update', description: 'Change a page\'s title, roles and flags' },
    { name: 'add-widget', description: 'Place a widget on a page with its options' }, { name: 'move-widget', description: 'Move a widget instance' },
    { name: 'remove-widget', description: 'Delete a widget instance' }, { name: 'set-options', description: 'Set a widget instance\'s options' }],
}), wrap), wrap), pageWriteCommands(wrap));
// list and where print a widget's id, and every other widget command takes it; a value that is no widget's id is looked up as a name or sys_id.
async function widgetById(argv, app) {
  const text = String(argv.identifier ?? '').trim();
  if (argv.identifierField !== undefined || isSysId(text) || !text || text.length > 100) return argv.identifier;
  assertSafeExactMatch(text);
  try { return unwrapSysId(await findOne(app.sdk, 'sp_widget', argv.identifier, { by: ['id'], fields: ['name'], what: 'Service Portal widget' })); }
  catch (error) { if (error?.code === CodeNotFound) return argv.identifier; throw error; }
}
export const spWidgetsCmd = (wrap) => withSubcommands(withWidgetWhere(withWidgetCreate(buildProfileCommand('spwidgets', wrap, {
  resolveIdentifier: widgetById, identifierRequired: true, showDescribe: 'Show a Service Portal widget by id, name or sys_id',
  notFoundHint: () => 'Find it: jsn spwidgets list --columns id,name,sys_id',
  extraSubcommands: [{ name: 'create', description: 'Create a widget from files, with its Angular providers' },
    { name: 'where', description: 'Every page, portal, menu, theme and widget that uses a widget' },
    { name: 'update', description: 'Update a widget from files' }, { name: 'pull', description: 'Write a widget\'s parts to files' },
    { name: 'schema-set', description: 'Change a widget\'s option schema' }, { name: 'options-audit', description: 'Check instances\' options against their widget\'s schema' },
    { name: 'run', description: 'Run a widget\'s server script and show its data' }, { name: 'clone', description: 'Clone a widget with its dependencies and providers' }],
}), wrap), wrap), [widgetUpdateCommand(wrap), ...widgetDevCommands(wrap)]);
export const uiPagesCmd = (wrap) => buildProfileCommand('uipages', wrap);
export const appMenuCmd = (wrap) => buildProfileCommand('appmenu', wrap);

// Commands with full CRUD
export const rolesCmd = (wrap) => buildProfileCommand('roles', wrap);
export const usercriteriaCmd = (wrap) => withUserCriteriaCheck(buildProfileCommand('usercriteria', wrap, {
  extraSubcommands: [{ name: 'check', description: 'Whether a user can see a catalog item, or read or contribute to knowledge, and which criteria matched' }],
}), wrap);
export const propertiesCmd = (wrap) => buildProfileCommand('properties', wrap, {
  notFoundHint: name => /^[xu]_/i.test(name) ? '' : `A platform property can have a documented default with no sys_properties record; to check: jsn docs ${quoteShellArg(name)}`,
});

// New commands for scoped-app tables
export const relationshipsCmd = (wrap) => buildProfileCommand('relationships', wrap);
export const appmodulesCmd = (wrap) => buildProfileCommand('appmodules', wrap);
export const listcontrolsCmd = (wrap) => buildProfileCommand('listcontrols', wrap);
export const viewsCmd = (wrap) => buildProfileCommand('views', wrap);
export const privilegesCmd = (wrap) => withPrivilegeRequests(buildProfileCommand('privileges', wrap, {
  extraSubcommands: [{ name: 'requests', description: 'Restricted Caller Access requests: requested, denied, invalidated or allowed, and where each came from' }, { name: 'allow', description: 'Allow one Restricted Caller Access request, previewed first' }],
}), wrap);
export const uxscriptsCmd = (wrap) => buildProfileCommand('uxscripts', wrap);
export { aliasesCmd } from './aliases.js';

// ── Automation: Async ──
export const scriptactionsCmd = (wrap) => buildProfileCommand('scriptactions', wrap);
export const scheduledjobsCmd = (wrap) => withScheduledJobHealth(buildProfileCommand('scheduledjobs', wrap, {
  extraSubcommands: [
    { name: 'health', description: 'Scheduler health: overdue, erroring and stuck triggers (read-only)' },
    { name: 'why', description: 'Why one scheduled job did not run (read-only)' },
  ],
}), wrap);
export const schedulesCmd = (wrap) => withScheduleEntries(buildProfileCommand('schedules', wrap, {
  validatePayload: validateScheduleFields,
  extraSubcommands: [{ name: 'entries', description: 'Entries (cmn_schedule_span) in the schedule\'s time zone: list, add, update' }],
}), wrap);
export const fixscriptsCmd = (wrap) => withFixScriptRun(buildProfileCommand('fixscripts', wrap), wrap);
export const asyncrulesCmd = (wrap) => buildProfileCommand('asyncrules', wrap);
export const triggersCmd = (wrap) => buildProfileCommand('triggers', wrap);

// ── Automation: In Memory ──

export const assignmentsCmd = (wrap) => buildProfileCommand('assignments', wrap);

// ── Automation: Inbound ──
export const emailCmd = (wrap) => withEmailExtras(buildProfileCommand('email', wrap, {
  extraSubcommands: [
    { name: 'queue', description: 'Read-only email queue health (sys_email counts, oldest send-ready, switches, accounts)' },
    { name: 'why', description: 'Read-only explanation of one sys_email (watermark, inbound actions, log evidence)' },
    { name: 'test', description: 'Which inbound flow or action would take a message, in order, and why (read-only)' },
    { name: 'reprocess', description: 'Put one received email through inbound processing again; preview by default, --yes queues it' },
  ],
}), wrap);

// ── Automation: Outbound ──
// notifications is a hand-written family (list/show/why/preview) in
// ./notifications.js, registered through command-families.js.
export { restmessageCmd } from './restmessage.js';
export { soapmessagesCmd } from './soapmessages.js';

// ── UX: Core UI ──
export const uimacrosCmd = (wrap) => buildProfileCommand('uimacros', wrap);

// ── UX: Workspaces ──
export const uxlistsCmd = (wrap) => buildProfileCommand('uxlists', wrap);
export const uxapplicabilityCmd = (wrap) => buildProfileCommand('uxapplicability', wrap);
export { uipoliciesCmd } from './uipolicies.js';
export { cataloguipoliciesCmd } from './cataloguipolicies.js';
