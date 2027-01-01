// Lightweight family identity and safety declarations. Implementations reuse these
// objects: aliases, root help and mutation policy never depend on loading a handler.
import { createRequire } from 'node:module';
import { declareCapabilities } from './capabilities.js';
import { AUDIT_MUTATION_PATHS } from './audit-verbs.js';
import { profileCommandCapabilities, profileCommandDefinition } from './profile-command-definitions.js';
import profiles from './record-command-profiles.js';

// Node >=24 supports synchronous require(ESM). These implementation graphs must
// remain synchronous (no top-level await); this preserves the synchronous adapter
// and complete-discovery API without pre-parsing argv or a generated catalog.
const require = createRequire(import.meta.url);

// One rule file can change, add and, only with --delete-missing, delete rows.
const applyOperation = argv => (argv.deleteMissing === true ? 'delete' : 'update');

export const accessAnalyzerCmdDefinition = {
  command: 'access-analyzer [subcommand]',
  describe: 'Inspect saved Access Analyzer requests, outcomes and checks, check a user\'s access live, or run a live evaluation (--save keeps it)',
};
declareCapabilities('access-analyzer', {
  queryTable: 'sn_access_analyzer_request',
  // `run` is the write class because it can persist with --save; the CLI's
  // read/write class follows the path, never an option (command-verbs.test.js).
  mutationSubcommands: ['run'],
  // A saved analysis is operational data, not a customization/update-set write.
  mutationContext: 'operational',
  noImpersonateSubcommands: ['check', 'run'],
});
export const accessAnalyzerCmd = wrap => ({ ...accessAnalyzerCmdDefinition, load: () => require('./commands/access-analyzer.js').accessAnalyzerCmd(wrap) });

export const flowsCmdDefinition = {
  command: 'flows [subcommand]',
  aliases: ['flow'],
  describe: 'Manage Flow Designer flows',
};
declareCapabilities('flows', { queryTable: argv => argv._?.[1] === 'executions' ? 'sys_flow_context' : 'sys_hub_flow', transactionScopeOption: 'scope', mutationContextExemptSubcommands: ['test', 'unlock', 'settings'], mutationContextFlags: { settings: ['run-as'] }, mutationSubcommands: ['clone', 'copy', 'create', 'update', 'edit', 'delete', 'publish', 'test', 'unlock', 'settings', 'triggers create', 'triggers publish', 'subflows create'], executionSubcommands: ['test'], mcpUnavailableSubcommands: ['export'] });
export const flowsCmd = wrap => ({ ...flowsCmdDefinition, load: () => require('./commands/flows.js').flowsCmd(wrap) });

export const workflowsCmdDefinition = {
  command: 'workflows [subcommand]',
  aliases: ['workflow'],
  describe: 'Inspect legacy Workflow Editor workflows (read-only)',
};
declareCapabilities('workflows', { queryTable: 'wf_workflow', mutationSubcommands: [] });
export const workflowsCmd = wrap => ({ ...workflowsCmdDefinition, load: () => require('./commands/workflows.js').workflowsCmd(wrap) });

export const midserversCmdDefinition = {
  command: 'midservers [subcommand]',
  aliases: ['midserver', 'mid'],
  describe: 'Manage ServiceNow MID Servers and run commands through them',
};
declareCapabilities('midservers', { queryTable: 'ecc_agent', mutationContext: 'operational', mutationSubcommands: ['add', 'remove', 'execute', 'start', 'stop', 'validate'], executionSubcommands: ['execute'], mcpUnavailable: true });
export const midserversCmd = wrap => ({ ...midserversCmdDefinition, load: () => require('./commands/midservers.js').midserversCmd(wrap) });

export const subscriptionsCmdDefinition = {
  command: 'subscriptions [subcommand]', describe: 'Inspect subscription evidence, local schedules and illustrative ITOM populations',
};
declareCapabilities('subscriptions', { noInstance: true, skipDailyChecks: true, mutationSubcommands: [] });
export const subscriptionsCmd = wrap => ({ ...subscriptionsCmdDefinition, load: () => require('./commands/subscriptions.js').subscriptionsCmd(wrap) });

export const customizationsCmdDefinition = {
  command: 'customizations [subcommand]',
  describe: 'Capture and compare customization evidence locally, or revert an application\'s customised files',
};
declareCapabilities('customizations', { noInstance: true, skipDailyChecks: true, mutationSubcommands: ['revert'], executionSubcommands: ['revert'] });
export const customizationsCmd = wrap => ({ ...customizationsCmdDefinition, load: () => require('./commands/customizations.js').customizationsCmd(wrap) });

export const skippedUpdatesCmdDefinition = {
  command: 'skipped-updates', describe: 'Review and process existing unresolved skipped updates across all upgrade history',
};
declareCapabilities('skipped-updates', { mutationSubcommands: ['process'] });
export const skippedUpdatesCmd = wrap => ({ ...skippedUpdatesCmdDefinition, load: () => require('./commands/skipped-updates.js').skippedUpdatesCmd(wrap) });

export const docsCmdDefinition = {
  command: 'docs [query..]',
  defaultPositionals: true,
  describe: 'Search ServiceNow documentation (hosted by default; configure your service in setup)',
};
declareCapabilities('docs', { noInstance: true, skipDailyChecks: true });
export const docsCmd = wrap => ({ ...docsCmdDefinition, load: () => require('./commands/docs/docs.js').docsCmd(wrap) });

export const perfCmdDefinition = {
  command: 'perf [subcommand]',
  aliases: ['performance'],
  describe: 'Capture and compare performance summaries, rank slow pattern logs, and explain a slow query',
};
// Capture, list, show, transactions and slow only read. explain and suggest-index
// run the platform's own UI-action APIs, which write plan rows and a suggestion
// record: operational data, not customization, so no update-set selection applies.
declareCapabilities('perf', { queryTable: argv => argv._?.[1] === 'transactions' ? 'syslog_transaction' : undefined, mutationContext: 'operational', mutationSubcommands: ['explain', 'suggest-index'] });

export const perfCmd = wrap => ({ ...perfCmdDefinition, load: () => require('./commands/perf.js').perfCmd(wrap) });

/**
 * A family whose identity and capabilities derive from its record profile.
 * `module`/`exportName` locate the implementation factory that loads on use.
 */
function profileFamily(name, module, exportName, extra = {}) {
  const capabilities = profileCommandCapabilities(profiles[name]);
  return {
    definition: profileCommandDefinition(name),
    capabilities: { ...capabilities, ...extra, mutationSubcommands: [...new Set([...(capabilities.mutationSubcommands || []), ...(extra.mutationSubcommands || [])])] },
    module, exportName,
  };
}


// One declaration per family. Identity and capability policy are authoritative
// here: help, aliases, discovery and the mutation guard read them before any
// handler loads, and the implementation module spreads the same object instead
// of publishing a second signature/alias/description of its own.
// jsn pa nouns and the table each reads and writes.
const PA_TABLES = { indicators: "pa_indicators", sources: "pa_cubes", breakdowns: "pa_breakdowns", "breakdown-sources": "pa_dimensions", jobs: "sysauto_pa", targets: "pa_targets", thresholds: "pa_thresholds",
  groups: "pa_tags", groupmembers: "pa_m2m_indicator_tags", units: "pa_units", scripts: "pa_scripts", bucketgroups: "pa_bucket_groups", buckets: "pa_buckets",
  timeseries: "pa_aggregates", chartschemes: "pa_chart_color_schemes", targetschemes: "pa_target_color_schemes", retention: "pa_calendars_retention",
  indicatorbreakdowns: "pa_indicator_breakdowns", matrixexclusions: "pa_indicator_breakdown_excl", timeseriesexclusions: "pa_indicator_aggregate_excl", jobexclusions: "pa_job_indicator_breakdown_ex",
  manualelements: "pa_manual_breakdowns", elementfilters: "pa_filters" };

// jsn discovery nouns and the table each reads.
const DISCOVERY_TABLES = { classifiers: "discovery_classy", portprobes: "discovery_port_probe", patterns: "sa_pattern", prepost: "sa_pattern_prepost_script",
  customops: "sa_custom_operation", customparsers: "sa_custom_parsing_strategy", functions: "discovery_function_def", behaviors: "discovery_behavior", runs: "discovery_status" };

const deferredFamilies = {
// Profile-backed families: identity and capability policy derive from
// record-command-profiles.js; nothing restates their signature or aliases.

  incidents: profileFamily("incidents", "./commands/incidents.js", "incidentsCmd"),
  changes: profileFamily("changes", "./commands/changes.js", "changesCmd"),
  requests: profileFamily("requests", "./commands/requests.js", "requestsCmd"),
  tasks: profileFamily("tasks", "./commands/tasks.js", "tasksCmd"),
  includes: profileFamily("includes", "./commands/_simple.js", "includesCmd"),
  rules: profileFamily("rules", "./commands/_simple.js", "rulesCmd"),
  clientscripts: profileFamily("clientscripts", "./commands/_simple.js", "clientScriptsCmd"),
  uiactions: profileFamily("uiactions", "./commands/_simple.js", "uiActionsCmd"),
  tables: profileFamily("tables", "./commands/_simple.js", "tablesCmd", {
    mutationSubcommands: AUDIT_MUTATION_PATHS,
    mutationReadOnlyFlags: { create: ["dry-run"] },
  }),
  sppages: profileFamily("sppages", "./commands/_simple.js", "spPagesCmd", { mutationSubcommands: ["create", "update", "add-widget", "move-widget", "remove-widget", "set-options"],
    mutationReadOnlyFlags: { create: ["dry-run"] }, operations: { "add-widget": "create", "move-widget": "update", "remove-widget": "delete", "set-options": "update" } }),
  spwidgets: profileFamily("spwidgets", "./commands/_simple.js", "spWidgetsCmd", { mutationSubcommands: ["create", "update", "schema-set", "run", "clone"],
    executionSubcommands: ["run", "clone"], operations: { "schema-set": "update", clone: "create" }, mcpUnavailableSubcommands: ["create", "update", "pull", "run", "clone"] }),
  uipages: profileFamily("uipages", "./commands/_simple.js", "uiPagesCmd"),
  appmenu: profileFamily("appmenu", "./commands/_simple.js", "appMenuCmd"),
  acls: profileFamily("acls", "./commands/acls.js", "aclsCmd", { mutationSubcommands: ["add-role", "remove-role"], operations: { "add-role": "create", "remove-role": "delete" } }),
  roles: profileFamily("roles", "./commands/roles.js", "rolesCmd", { mutationSubcommands: ["add-contained", "remove-contained"], operations: { "add-contained": "create", "remove-contained": "delete" } }),
  usercriteria: profileFamily("usercriteria", "./commands/_simple.js", "usercriteriaCmd", { noImpersonateSubcommands: ["check"] }),
  properties: profileFamily("properties", "./commands/_simple.js", "propertiesCmd"),
  relationships: profileFamily("relationships", "./commands/_simple.js", "relationshipsCmd"),
  appmodules: profileFamily("appmodules", "./commands/_simple.js", "appmodulesCmd"),
  listcontrols: profileFamily("listcontrols", "./commands/_simple.js", "listcontrolsCmd"),
  views: profileFamily("views", "./commands/_simple.js", "viewsCmd"),
  privileges: profileFamily("privileges", "./commands/_simple.js", "privilegesCmd", { mutationSubcommands: ["allow"] }),
  uxscripts: profileFamily("uxscripts", "./commands/_simple.js", "uxscriptsCmd"),
  catalogscripts: profileFamily("catalogscripts", "./commands/catalogscripts.js", "catalogscriptsCmd"),
  cataloguipolicies: profileFamily("cataloguipolicies", "./commands/_simple.js", "cataloguipoliciesCmd", { mutationSubcommands: ["add-action", "remove-action"], operations: { "add-action": "create", "remove-action": "delete" } }),
  uipolicies: profileFamily("uipolicies", "./commands/_simple.js", "uipoliciesCmd"),
  datapolicies: profileFamily("datapolicies", "./commands/datapolicies.js", "datapoliciesCmd"),
  scriptactions: profileFamily("scriptactions", "./commands/_simple.js", "scriptactionsCmd"),
  scheduledjobs: profileFamily("scheduledjobs", "./commands/_simple.js", "scheduledjobsCmd"),
  schedules: profileFamily("schedules", "./commands/_simple.js", "schedulesCmd", {
    // cmn_schedule extends business_calendar, an Application File; its entries (cmn_schedule_span) are data.
    mutationSubcommands: ["entries add", "entries update"], mutationContextExemptSubcommands: ["entries add", "entries update"] }),
  fixscripts: profileFamily("fixscripts", "./commands/_simple.js", "fixscriptsCmd", { mutationSubcommands: ["run"], executionSubcommands: ["run"] }),
  asyncrules: profileFamily("asyncrules", "./commands/_simple.js", "asyncrulesCmd"),
  triggers: profileFamily("triggers", "./commands/_simple.js", "triggersCmd"),
  assignments: profileFamily("assignments", "./commands/_simple.js", "assignmentsCmd"),
  email: profileFamily("email", "./commands/_simple.js", "emailCmd", { mutationSubcommands: ["reprocess"], operations: { reprocess: "update" }, mutationContextExemptSubcommands: ["reprocess"], localPreviewSubcommands: ["reprocess"] }),
  notifications: {
    definition: {
      command: "notifications [subcommand]",
      aliases: ["notification"],
      describe: "Inspect outbound email notifications: when they send, to whom, and why a user did or did not receive one",
      summary: "Explain outbound notification delivery",
    },
    capabilities: {
      table: "sysevent_email_action",
      // create is a customization and needs a capture context; preview only runs the simulator.
      mutationContextExemptSubcommands: ["preview"],
      mutationSubcommands: ["preview", "create"],
      mutationReadOnlyFlags: { create: ["dry-run"] },
    },
    module: "./commands/notifications.js", exportName: "notificationsCmd",
  },
  uimacros: profileFamily("uimacros", "./commands/_simple.js", "uimacrosCmd"),
  uxlists: profileFamily("uxlists", "./commands/_simple.js", "uxlistsCmd"),
  uxapplicability: profileFamily("uxapplicability", "./commands/_simple.js", "uxapplicabilityCmd"),

// Hand-written families declare their root identity here, once. The command
// module spreads this same object instead of publishing a second copy.

  "events": {
    definition: {
      command: "events [subcommand]",
      describe: "Inspect the event log, its backlog, reprocess a recorded event, register an event and fire a registered one",
    },
    capabilities: {
      queryTable: "sysevent",
      // Raising an event is operational; registering one writes metadata the update set captures.
      mutationContextExemptSubcommands: ["reprocess", "fire"],
      mutationSubcommands: ["reprocess", "fire", "register"],
      operations: { register: "create" },
      localPreviewSubcommands: ["reprocess", "fire"],
    },
    module: "./commands/events.js", exportName: "eventsCmd",
  },
  "tower": {
    definition: {
      command: "tower",
      describe: "Sweep the instance from the AI control tower",
      hidden: true,
    },
    capabilities: {
      mutationSubcommands: [],
    },
    module: "./commands/tower.js", exportName: "towerCmd",
  },
  "setup": {
    definition: {
      command: "setup",
      describe: "Set up JSN defaults and manage ServiceNow connections (interactive)",
      summary: "Connect to ServiceNow and manage profiles",
    },
    capabilities: {
      noInstance: true,
      skipContextHeader: true,
    },
    module: "./commands/setup.js", exportName: "setupCmd",
  },
  "preferences": {
    definition: {
      command: "preferences",
      describe: "Show or change JSN workflow preferences (operations, testing, update-set naming)",
      summary: "Configure JSN workflow opinions installation-wide or per profile",
    },
    capabilities: {
      noInstance: true,
      skipContextHeader: true,
      skipDailyChecks: true,
    },
    module: "./commands/preferences.js", exportName: "preferencesCmd",
  },
  "auth": {
    definition: {
      command: "auth [subcommand]",
      describe: "Manage authentication (OAuth, Basic, or browser session)",
    },
    capabilities: {
      noInstance: true,
      skipContextHeader: true,
    },
    module: "./commands/auth.js", exportName: "authCmd",
  },
  "records": {
    definition: {
      command: "records [subcommand]",
      aliases: ["record"],
      describe: "Query and manage records in any table (e.g. \"records list --table incident --query priority=1\")",
      summary: "Query any table when no specialized command fits",
    },
    capabilities: {
      queryTable: argv => argv._?.[1] === "deleted" ? "sys_audit_delete" : argv.table,
      mutationContext: "table",
      filteredMutationSubcommands: ["delete-many", "bulk"],
      mutationSubcommands: ["create", "update", "update-many", "delete", "delete-many", "bulk", "undelete", "revert", "import", "find"],
      executionSubcommands: ["find"],
      mutationContextExemptSubcommands: ["import", "find"],
      localPreviewSubcommands: ["import"],
      noImpersonateSubcommands: ["watch"],
      mcpUnavailableSubcommands: ["watch", "export", "import"],
    },
    module: "./commands/records.js", exportName: "recordsCmd",
  },
  "attachments": {
    definition: {
      command: "attachments [subcommand]",
      aliases: ["attachment"],
      describe: "List, download, upload, replace and delete files attached to any record",
    },
    capabilities: {
      mutationContext: "operational",
      mutationSubcommands: ["upload", "add", "replace", "delete"],
      operations: { replace: "delete" },
      mcpUnavailableSubcommands: ["download", "download-all", "upload", "replace"],
    },
    module: "./commands/attachments.js", exportName: "attachmentsCmd",
  },
  "cmdb": {
    definition: {
      command: "cmdb [subcommand]",
      describe: "Query and reconcile the Configuration Management Database (CMDB) — CIs, relationships, IRE rules, and IRE",
    },
    capabilities: {
      queryTable: argv => argv._?.[2] === "recompute" ? argv.class : "cmdb_ci",
      mutationSubcommands: ["reconcile", "identifiers apply", "identifiers remove", "reconciliation apply", "reconciliation remove", "reconciliation recompute"],
      mutationContextExemptSubcommands: ["reconcile", "reconciliation recompute"],
      mutationWriteFlags: { reconcile: ["yes"], "reconciliation recompute": ["execute"] },
      mutationReadOnlyFlags: { "identifiers remove": ["dry-run"], "reconciliation remove": ["dry-run"] },
      operations: { "identifiers apply": applyOperation, "identifiers remove": "delete", "reconciliation apply": applyOperation, "reconciliation remove": "delete", "reconciliation recompute": argv => argv["delete-cis"] ? "delete" : "update" },
      mcpUnavailableSubcommands: ["identify", "reconcile", "identifiers plan", "identifiers apply", "reconciliation plan", "reconciliation apply"],
    },
    module: "./commands/cmdb.js", exportName: "cmdbCmd",
  },
  "knowledge": {
    definition: {
      command: "knowledge [subcommand]",
      aliases: ["kb"],
      describe: "Search and read knowledge articles through the Knowledge API; review knowledge bases, article templates and stale articles; create and change templates; create, update, check out, publish, retire, republish and recall articles; list, create, change, embed and audit knowledge blocks",
      summary: "Knowledge articles, bases, blocks and stale articles",
    },
    // Articles and blocks are operational data, so their writes need no update set. Templates and their fields are application
    // files, so the template writes do.
    capabilities: { mutationContextExemptSubcommands: ["create", "update", "checkout", "publish", "retire", "republish", "recall", "block-create", "block-update", "block-add", "block-remove", "block-enable"], mutationSubcommands: ["create", "update", "checkout", "publish", "retire", "republish", "recall", "template-create", "template-update", "template-field", "block-create", "block-update", "block-add", "block-remove", "block-enable"], operations: { "template-create": "create", "template-update": "update", "template-field": argv => argv.type !== undefined ? "create" : "update", update: "update", checkout: "create", publish: "update", retire: "update", republish: "update", recall: "update", "block-create": "create", "block-update": "update", "block-add": "update", "block-remove": "update", "block-enable": "update" } },
    module: "./commands/knowledge.js", exportName: "knowledgeCmd",
  },
  "announcements": {
    definition: {
      command: "announcements [subcommand]",
      aliases: ["announcement"],
      describe: "Service Portal and Next Experience banner announcements: what is live, where and to whom; audit; create, update and expire",
      summary: "Portal and banner announcements",
    },
    // A portal announcement is an Application File, so its writes go through the capture guard by table ancestry.
    // A banner announcement and its mappings are data that no update set captures.
    capabilities: {
      queryTable: "announcement", mutationContext: "table", table: "announcement",
      mutationSubcommands: ["portal create", "portal update", "portal expire", "banner create", "banner update", "banner expire"],
      mutationContextExemptSubcommands: ["banner create", "banner update", "banner expire"],
      operations: { "portal expire": "update", "banner expire": "update" },
    },
    module: "./commands/announcements.js", exportName: "announcementsCmd",
  },
  "snippets": {
    definition: {
      command: "snippets [subcommand]",
      describe: "Save and re-run named query snippets (stored locally, no instance contact except run)",
    },
    capabilities: { mutationSubcommands: [], mcpUnavailable: true },
    module: "./commands/snippets.js", exportName: "snippetsCmd",
  },
  "users": {
    definition: {
      command: "users [subcommand]",
      aliases: ["user"],
      describe: "Manage ServiceNow users",
    },
    capabilities: {
      queryTable: "sys_user",
      mutationContext: "operational",
      mutationSubcommands: ["create", "update", "delete", "unlock", "password"],
    },
    module: "./commands/users.js", exportName: "usersCmd",
  },
  "groups": {
    definition: {
      command: "groups [subcommand]",
      aliases: ["group"],
      describe: "Manage ServiceNow groups",
    },
    capabilities: {
      queryTable: "sys_user_group",
      mutationContext: "operational",
      mutationSubcommands: ["create", "update", "delete"],
    },
    module: "./commands/groups.js", exportName: "groupsCmd",
  },
  "groupmembers": {
    definition: {
      command: "groupmembers [subcommand]",
      aliases: ["groupmember", "gmember", "gm"],
      describe: "Manage group memberships",
    },
    capabilities: {
      queryTable: "sys_user_grmember",
      mutationContext: "operational",
      mutationSubcommands: ["add", "remove"],
      removeRow: { subcommand: "remove", flags: ["group", "user"] },
    },
    module: "./commands/groupmembers.js", exportName: "groupMembersCmd",
  },
  "grouproles": {
    definition: {
      command: "grouproles [subcommand]",
      aliases: ["grouprole", "grole", "gr"],
      describe: "Manage group roles",
    },
    capabilities: {
      queryTable: "sys_group_has_role",
      mutationContext: "operational",
      mutationSubcommands: ["add", "remove"],
    },
    module: "./commands/grouproles.js", exportName: "groupRolesCmd",
  },
  "userroles": {
    definition: {
      command: "userroles [subcommand]",
      aliases: ["userrole", "urole", "ur"],
      describe: "List, grant or remove direct user roles",
    },
    capabilities: {
      queryTable: "sys_user_has_role",
      mutationContext: "operational",
      mutationSubcommands: ["add", "remove"],
      removeRow: { subcommand: "remove", flags: ["role", "user"], only: { inherited: "false" } },
    },
    module: "./commands/userroles.js", exportName: "userRolesCmd",
  },
  "userprefs": {
    definition: {
      command: "userprefs [subcommand]",
      aliases: ["userpref"],
      describe: "Read and change ServiceNow user preferences (sys_user_preference) for a user or as the default; jsn's own settings are jsn preferences",
    },
    // A user's row is operational data; a default (empty user) is captured in update sets, so only set-default needs capture context.
    capabilities: {
      queryTable: "sys_user_preference",
      mutationSubcommands: ["set", "set-default", "unset", "copy", "reset"],
      mutationContextExemptSubcommands: ["set", "unset", "copy", "reset"],
      operations: { "set-default": "update", copy: "update", unset: "delete", reset: "delete" },
    },
    module: "./commands/userprefs.js", exportName: "userPrefsCmd",
  },
  "tickets": {
    definition: {
      command: "tickets [subcommand]",
      aliases: ["ticket"],
      describe: "Query generic tickets (e.g. \"tickets list --query active=true\")",
    },
    capabilities: {
      queryTable: "task",
      mutationContext: "operational",
      mutationSubcommands: ["create", "update", "delete"],
    },
    module: "./commands/tickets.js", exportName: "ticketsCmd",
  },
  "cases": {
    definition: {
      command: "cases [subcommand]",
      aliases: ["case"],
      describe: "List, show or search service and HR cases visible to the connected account",
    },
    capabilities: {
    },
    module: "./commands/cases.js", exportName: "casesCmd",
  },
  "transactions": {
    definition: {
      command: "transactions",
      describe: "Summarize syslog_transaction response times by transaction type",
    },
    capabilities: {
      queryTable: "syslog_transaction",
      mutationContext: "operational",
      mutationSubcommands: ["kill"],
      // --force picks Force Kill there, so it never stands in for --yes.
      forceIsNotYesSubcommands: ["kill"],
    },
    module: "./commands/transactions.js", exportName: "transactionsCmd",
  },
  "platform": {
    definition: {
      command: "platform",
      describe: "Inspect read-only platform health, node statistics, the instance's current time and how it reads dates",
    },
    capabilities: {
      mutationSubcommands: [],
    },
    module: "./commands/platform.js", exportName: "platformCmd",
  },
  "codesearch": {
    definition: {
      command: "codesearch [subcommand]",
      describe: "Search code across ServiceNow artifacts with read-only GraphQL queries",
      summary: "Find text in scripts and other code across the instance",
    },
    capabilities: { mutationSubcommands: [] },
    module: "./commands/codesearch.js", exportName: "codesearchCmd",
  },
  "upgrade": {
    definition: {
      command: "upgrade",
      aliases: ["update"],
      describe: "Upgrade jsn through npm (preserves the installed release channel)",
    },
    capabilities: {
      noInstance: true,
      skipDailyChecks: true,
    },
    module: "./commands/upgrade.js", exportName: "upgradeCmd",
  },
  "document": {
    definition: {
      command: "document",
      describe: "Create bounded read-only instance configuration documentation",
    },
    capabilities: {
      mutationSubcommands: [],
      skipDailyChecks: true,
      mcpUnavailable: true,
    },
    module: "./commands/document.js", exportName: "documentCmd",
  },
  "certs": {
    definition: {
      command: "certs [subcommand]",
      aliases: ["certificates"],
      describe: "X.509 certificates and keystores: expiry, days left and where each is used (read-only)",
    },
    capabilities: { queryTable: "sys_certificate", mutationSubcommands: [] },
    module: "./commands/certs.js", exportName: "certsCmd",
  },
  "oidc": {
    definition: {
      command: "oidc [subcommand]",
      describe: "OIDC provider configurations: metadata, issuer, user claim, caching and the registries using each; check, create and update",
    },
    capabilities: { queryTable: "oidc_provider_configuration", mutationSubcommands: ["create", "update"], mutationReadOnlyFlags: { create: ["dry-run"], update: ["dry-run"] } },
    module: "./commands/oidc.js", exportName: "oidcCmd",
  },
  "jwt": {
    definition: {
      command: "jwt [subcommand]",
      describe: "JWT providers, signing keys and claims: read them, create and update providers and claims, update keys, and decode a token locally",
    },
    capabilities: { queryTable: "jwt_provider", mutationSubcommands: ["create", "update", "key-update", "claim-add", "claim-update"], mutationReadOnlyFlags: { create: ["dry-run"], update: ["dry-run"], "key-update": ["dry-run"], "claim-add": ["dry-run"], "claim-update": ["dry-run"] } },
    module: "./commands/jwt.js", exportName: "jwtCmd",
  },
  "actions": {
    definition: {
      command: "actions [subcommand]",
      aliases: ["action"],
      describe: "Flow Designer actions: create, edit full definitions, and test with outputs",
    },
    capabilities: {
      queryTable: argv => argv._?.[1] === "list" ? "sys_hub_action_type_definition" : undefined,
      transactionScopeOption: "scope",
      mutationContextExemptSubcommands: ["test"],
      mutationSubcommands: ["create", "update", "edit", "delete", "test"],
      executionSubcommands: ["test"],
    },
    module: "./commands/_simple.js", exportName: "actionsCmd",
  },
  "columns": {
    definition: {
      command: "columns [subcommand]",
      aliases: ["column", "col"],
      describe: "Manage columns",
    },
    capabilities: {
      mutationContext: "table",
      table: "sys_dictionary",
      mutationSubcommands: ["create", "update", "delete", "override"],
      operations: { override: "update" },
    },
    module: "./commands/_simple.js", exportName: "columnsCmd",
  },
  "choices": {
    definition: {
      command: "choices [subcommand]",
      describe: "List a field's choice values and create, update or delete one on sys_choice",
      summary: "Read and edit a field's choices",
      discovery: {
        table: "sys_choice",
        defaultColumns: ["name", "element", "value", "label", "sequence", "inactive"],
        benefits: ["Resolves inherited choices through the table hierarchy, as columns show does",
          "Reports the choice set and its sys_choice_<table>_<element> update name for every write"],
      },
    },
    capabilities: {
      // sys_choice is not a sys_metadata descendant, so table ancestry cannot
      // classify the write. The platform does capture a choice change through
      // the set's sys_choice_<table>_<element> update name, so the conservative
      // default (customization) is the correct one: capture context is verified.
      mutationSubcommands: ["create", "update", "delete"],
    },
    module: "./commands/choices.js", exportName: "choicesCmd",
  },
  "import": {
    definition: {
      command: "import [subcommand]",
      aliases: ["imports", "imp"],
      describe: "Manage import sets",
    },
    capabilities: {
      mutationContext: "operational",
      queryTable: "sys_import_set",
      mutationSubcommands: ["load", "transform"],
      mcpUnavailableSubcommands: ["load"],
    },
    module: "./commands/_simple.js", exportName: "importCmd",
  },
  "oauthclients": {
    definition: {
      command: "oauthclients [subcommand]",
      describe: "Application registries: list, show and audit inbound OAuth clients and providers; create and update inbound clients without printing their secrets",
      summary: "OAuth clients and application registries",
    },
    // A registry is an Application File, so its writes go through the capture guard by table ancestry.
    capabilities: { queryTable: "oauth_entity", mutationContext: "table", table: "oauth_entity", mutationSubcommands: ["create", "update"] },
    module: "./commands/oauthclients.js", exportName: "oauthclientsCmd",
  },
  "aliases": {
    definition: {
      command: "aliases [subcommand]",
      aliases: ["alias", "als"],
      describe: "Manage aliases",
    },
    capabilities: {
      mutationContext: "table",
      table: "sys_alias",
      mutationSubcommands: ["create", "update", "delete"],
    },
    module: "./commands/_simple.js", exportName: "aliasesCmd",
  },
  "apikeys": {
    definition: {
      command: "apikeys [subcommand]",
      describe: "Inbound REST API keys and HMAC credentials: list, create and revoke keys, and create HMAC configurations and shared secrets; tokens and secrets are never read",
      summary: "REST API keys and HMAC",
    },
    // Keys and shared secrets are data; an HMAC configuration is an application file, so only it needs the capture guard.
    capabilities: { queryTable: "api_key", mutationContext: "table", table: "hmac_config", mutationSubcommands: ["create", "revoke", "hmac config", "hmac secret"], mutationContextExemptSubcommands: ["create", "revoke", "hmac secret"] },
    module: "./commands/apikeys.js", exportName: "apikeysCmd",
  },
  "apipolicies": {
    definition: {
      command: "apipolicies [subcommand]",
      describe: "REST API access policies: which inbound auth profiles each REST API accepts; audit the APIs that still accept Basic Auth, and create and update policies",
      summary: "REST API access policies",
    },
    capabilities: { queryTable: "sys_api_access_policy", mutationContext: "table", table: "sys_api_access_policy", mutationSubcommands: ["create", "update"] },
    module: "./commands/apipolicies.js", exportName: "apipoliciesCmd",
  },
  "connections": {
    definition: {
      command: "connections [subcommand]",
      describe: "HTTP connections and the credentials they use; find outbound calls on Basic Auth, make an OAuth 2.0 credential and repoint them; secrets are never read",
    },
    // A registry and a REST message are application files, so these writes go through the capture guard.
    capabilities: { queryTable: "http_connection", mutationContext: "table", table: "oauth_entity", mutationSubcommands: ["oauth-credential", "repoint"] },
    module: "./commands/connections.js", exportName: "connectionsCmd",
  },
  "basicauth": {
    definition: {
      command: "basicauth [subcommand]",
      describe: "Move off Basic Auth: the restriction's status, recorded accounts, what still uses it, per-account decisions and settings",
    },
    // decide writes data rows; set writes sys_properties, which the current update set captures.
    capabilities: { queryTable: "sys_user_basic_auth_exception", mutationSubcommands: ["decide", "set"], mutationContextExemptSubcommands: ["decide"] },
    module: "./commands/basicauth.js", exportName: "basicauthCmd",
  },
  "nowassist": {
    definition: {
      command: "nowassist [subcommand]",
      aliases: ["na"],
      describe: "Now Assist skills: where each is on, what it runs, its prompts and providers, an audit, and turning them on, off, in product and their settings",
    },
    capabilities: { queryTable: "sn_nowassist_skill_config", mutationSubcommands: ["activate", "deactivate", "in-product", "set"], operations: { activate: "update", deactivate: "update", "in-product": "update", set: "update" } },
    module: "./commands/nowassist.js", exportName: "nowassistCmd",
  },
  "aisearch": {
    definition: {
      command: "aisearch [subcommand]",
      aliases: ["ais"],
      describe: "AI Search configuration: whether it is on, indexed sources, search applications and profiles (read-only)",
    },
    capabilities: { queryTable: "ais_search_profile", mutationSubcommands: [] },
    module: "./commands/aisearch.js", exportName: "aisearchCmd",
  },
  "ailogs": {
    definition: {
      command: "ailogs [subcommand]",
      describe: "AI logs: Virtual Agent conversations, generative AI calls, usage and assist consumption (read-only)",
    },
    capabilities: { queryTable: "sys_generative_ai_log", mutationSubcommands: [] },
    module: "./commands/ailogs.js", exportName: "ailogsCmd",
  },
  "assistants": {
    definition: {
      command: "assistants [subcommand]",
      aliases: ["assistant", "vaassistants"],
      describe: "Virtual Agent assistants (Custom Greetings and Setup): list, show, channels and audit; create and update them, set setup topics, promoted topics, search, tools and messages, and turn commands off per channel",
    },
    capabilities: {
      queryTable: "sys_cs_context_profile",
      mutationSubcommands: ["create", "update", "set-topic", "unset-topic", "promote", "demote", "add-search", "remove-search", "add-tool", "remove-tool", "set-message", "unset-message", "command-off", "command-on"],
      operations: { "set-topic": "update", "unset-topic": "update", promote: "create", demote: "delete", "add-search": "create", "remove-search": "delete", "add-tool": "create", "remove-tool": "delete", "set-message": "update", "unset-message": "delete", "command-off": "create", "command-on": "delete" },
    },
    module: "./commands/assistants.js", exportName: "assistantsCmd",
  },
  "vatopics": {
    definition: {
      command: "vatopics [subcommand]",
      aliases: ["vat"],
      describe: "Virtual Agent topics: LLM, NLU or keyword discovery, publish state, a topic's flow, an audit, and Active, Discoverable and Visible updates",
    },
    capabilities: { queryTable: "sys_cs_topic", mutationSubcommands: ["update"], mutationReadOnlyFlags: { update: ["dry-run"] } },
    module: "./commands/vatopics.js", exportName: "vatopicsCmd",
  },
  "taxonomy": {
    definition: {
      command: "taxonomy [subcommand]",
      describe: "Employee Center and Service Portal taxonomies: topic trees, connected content, contributors and an audit; create and change taxonomies and topics, connect content",
      summary: "Portal taxonomies, topics and connected content",
    },
    // Taxonomies, topics and contributor rows are application files; connections are data, so connect and disconnect need no update set.
    capabilities: { queryTable: "topic", mutationSubcommands: ["create", "update", "add-topic", "update-topic", "connect", "disconnect", "add-contributor", "remove-contributor"],
      mutationContextExemptSubcommands: ["connect", "disconnect"],
      operations: { "add-topic": "create", "update-topic": "update", connect: "create", disconnect: "delete", "add-contributor": "create", "remove-contributor": "delete" } },
    module: "./commands/taxonomy.js", exportName: "taxonomyCmd",
  },
  "aiagents": {
    definition: {
      command: "aiagents [subcommand]",
      aliases: ["aia"],
      describe: "AI Agent Studio: agents, their tools, workflows and triggers, recent runs and where they failed, and an audit; create and update agents, tools, tool links, workflows and triggers",
    },
    // AI Agent Studio records are application files, so writes take the scope and update set guard.
    capabilities: { queryTable: "sn_aia_agent", mutationSubcommands: ["create", "update", "create-tool", "update-tool", "add-tool", "update-tool-link", "create-workflow", "update-workflow", "create-trigger", "update-trigger"],
      operations: { "create-tool": "create", "update-tool": "update", "add-tool": "create", "update-tool-link": "update", "create-workflow": "create", "update-workflow": "update", "create-trigger": "create", "update-trigger": "update" } },
    module: "./commands/aiagents.js", exportName: "aiagentsCmd",
  },
  "mcpservers": {
    definition: {
      command: "mcpservers [subcommand]",
      aliases: ["mcps"],
      describe: "MCP servers the instance serves and calls, their tools, connections, auth scopes and known clients; create and update auth scopes and known clients",
    },
    // Auth scopes are application files and take the scope and update set guard; known-client patterns are not.
    capabilities: { queryTable: "sn_mcp_server_registry", mutationContext: "table", table: "mcp_auth_scopes", mutationContextExemptSubcommands: ["add-client", "update-client"],
      mutationSubcommands: ["add-scope", "update-scope", "add-client", "update-client"], operations: { "add-scope": "create", "update-scope": "update", "add-client": "create", "update-client": "update" } },
    module: "./commands/mcpservers.js", exportName: "mcpserversCmd",
  },
  "cleanup": {
    definition: {
      command: "cleanup [subcommand]",
      describe: "Table cleaner rules (sys_auto_flush, data retention): what each deletes and when, preview and update",
    },
    capabilities: { queryTable: "sys_auto_flush", mutationSubcommands: ["update"], mutationReadOnlyFlags: { update: ["dry-run"] } },
    module: "./commands/cleanup.js", exportName: "cleanupCmd",
  },
  "slas": {
    definition: {
      command: "slas [subcommand]",
      describe: "Inspect SLA definitions and the task SLAs on a record, and repair the task SLAs on records",
    },
    capabilities: { queryTable: "contract_sla", mutationContext: "operational", mutationSubcommands: ["repair"], operations: { repair: "update" } },
    module: "./commands/slas.js", exportName: "slasCmd",
  },
  "reports": {
    definition: {
      command: "reports [subcommand]",
      describe: "Inspect, create and update reports (sys_report): what each counts, who can see it and where it is shown",
    },
    capabilities: { queryTable: "sys_report", mutationSubcommands: ["create", "update"] },
    module: "./commands/reports.js", exportName: "reportsCmd",
  },
  "restmessage": {
    definition: {
      command: "restmessage [subcommand]",
      aliases: ["rm", "restmsg"],
      describe: "Manage REST messages",
    },
    capabilities: {
      mutationContext: "table",
      table: "sys_rest_message",
      mutationSubcommands: ["create", "update", "delete"],
    },
    module: "./commands/_simple.js", exportName: "restmessageCmd",
  },
  "soapmessages": {
    definition: {
      command: "soapmessages [subcommand]",
      aliases: ["soapmsg"],
      describe: "Manage SOAP messages",
    },
    capabilities: {
      mutationContext: "table",
      table: "sys_soap_message",
      mutationSubcommands: ["create", "update", "delete"],
    },
    module: "./commands/_simple.js", exportName: "soapmessagesCmd",
  },
  "decisiontables": {
    definition: {
      command: "decisiontables [subcommand]",
      aliases: ["decisiontable"],
      describe: "Manage decision tables",
    },
    capabilities: {
      queryTable: "sys_decision",
      mutationSubcommands: ["create", "update", "delete"],
    },
    module: "./commands/decisiontables.js", exportName: "decisiontablesCmd",
  },
  "forms": {
    definition: {
      command: "forms [subcommand]",
      aliases: ["form", "f"],
      describe: "Manage UI Forms",
    },
    capabilities: {
      // Layout rows are sys_metadata, so the customization default applies; set checks the layout reached the update set.
      mutationSubcommands: ["set"],
    },
    module: "./commands/forms.js", exportName: "formsCmd",
  },
  "lists": {
    definition: {
      command: "lists [subcommand]",
      aliases: ["list-layout", "l"],
      describe: "List views for a table",
    },
    capabilities: {
      // Layout rows are sys_metadata, so the customization default applies; set checks the layout reached the update set.
      mutationSubcommands: ["set"],
    },
    module: "./commands/lists.js", exportName: "listsCmd",
  },
  "updatesets": {
    definition: {
      command: "updatesets [subcommand]",
      aliases: ["updateset", "us"],
      describe: "Manage update sets. Global + Default mutations require approval (--force only after user approval); create/set remain available to select a dedicated capture set. Scope mismatches warn; completed capture sets block writes.",
    },
    capabilities: {
      queryTable: argv => argv._?.[1] === "move" ? "sys_update_xml" : argv._?.[1] === "sources" ? "sys_update_set_source"
        : argv._?.[1] === "retrieve" ? "sys_remote_update_set" : "sys_update_set",
      mutationSubcommands: ["create", "set", "complete", "ignore", "parent", "import", "reopen", "preview", "resolve", "commit", "move", "retrieve"],
      mutationContextExemptSubcommands: ["create", "set", "import", "reopen", "preview", "resolve", "commit", "move", "retrieve"],
      // Completing a named set captures nothing, so intent names that set, not the current selection.
      mutationContextNamedSetSubcommands: ["complete"],
      skipContextHeaderSubcommands: ["diff"],
      noImpersonateSubcommands: ["diff"],
      localPreviewSubcommands: ["import"],
      mcpUnavailableSubcommands: ["import", "export"],
    },
    module: "./commands/updatesets.js", exportName: "updateSetsCmd",
  },
  "app": {
    definition: {
      command: "app [subcommand]",
      describe: "Start a local app project, pull an existing application into it, build a deployable artifact, deploy/uninstall a package-backed app on an instance, or publish one to the Application Repository",
    },
    capabilities: {
      noInstance: true,
      skipDailyChecks: true,
      // `app` reads and builds locally, and `pull` reads an instance. `deploy`
      // installs a package, `uninstall` deletes one and `publish` sends one to
      // the Application Repository, so all three are mutations: declared here so the instance requirement, read-only refusal and help
      // all derive from this one declaration.
      mutationSubcommands: ["deploy", "uninstall", "publish"],
      executionSubcommands: ["deploy", "uninstall", "publish"],
      // An install, uninstall or publish writes application records, not a record in a
      // chosen table: there is no capture context (scope + update set) to verify.
      mutationContextExemptSubcommands: ["deploy", "uninstall", "publish"],
      // `--plan` is the read-only preview for all three: it resolves the target and
      // writes nothing, so a read-only profile may run it. Declared here so the
      // read-only guard, the preference guard and the mutation guard agree.
      mutationReadOnlyFlags: { deploy: ["plan"], uninstall: ["plan"], publish: ["plan"] },
    },
    module: "./commands/app.js", exportName: "appCmd",
  },
  "scopes": {
    definition: {
      command: "scopes [subcommand]",
      aliases: ["scope", "sc"],
      describe: "Manage application scopes",
    },
    capabilities: {
      queryTable: "sys_scope",
      mutationSubcommands: ["create", "set"],
      mutationContextExemptSubcommands: ["set"],
    },
    module: "./commands/scopes.js", exportName: "scopesCmd",
  },
  "domains": {
    definition: {
      command: "domains [subcommand]",
      aliases: ["domain", "dom"],
      describe: "Manage domains (domain separation)",
    },
    capabilities: {
      queryTable: "domain",
      mutationContext: "operational",
      mutationSubcommands: ["set", "session-set", "session-reset"],
      readOnlyAllowedSubcommands: ["set", "session-set", "session-reset"],
    },
    module: "./commands/domains.js", exportName: "domainsCmd",
  },
  "elevate": {
    definition: {
      command: "elevate [subcommand]",
      describe: "Elevated roles such as security_admin, in this profile's session",
    },
    capabilities: {
      mutationContext: "operational",
      mutationSubcommands: ["enable", "disable"],
      operations: { enable: "update", disable: "update" },
      // --impersonate runs on a private session that is discarded afterwards.
      noImpersonateSubcommands: [""],
      mcpUnavailableSubcommands: ["enable", "disable"],
    },
    module: "./commands/elevate.js", exportName: "elevateCmd",
  },
  "eval": {
    definition: {
      command: "eval",
      describe: "Execute background scripts on the instance (--repl for interactive mode)",
    },
    capabilities: {
      transactionScopeOption: "scope",
      mutationSubcommands: [""],
      executionSubcommands: [""],
      mutationWriteFlags: { rollback: ["yes"] },
      mutationContextReadOnlyFlags: ["sandbox"],
      mutationContextReadsHint: "Only reading? jsn records list and jsn records references read records, jsn flows executions gives each run's age on the instance's clock, and jsn platform time prints that clock; none runs a script.",
    },
    module: "./commands/eval.js", exportName: "evalCmd",
  },
  "rest": {
    definition: {
      command: "rest [endpoint]",
      describe: "Make raw REST API calls",
    },
    capabilities: {
      encodedQuery: false,
      operations: { '': argv => ({ POST: 'create', PUT: 'update', PATCH: 'update', DELETE: 'delete' })[String(argv.method || 'GET').toUpperCase()] || null },
      mutationSubcommands: [""],
      executionSubcommands: [""],
      mutationContextReadMethods: ["GET", "HEAD", "OPTIONS"],
    },
    module: "./commands/rest.js", exportName: "restCmd",
  },
  "logs": {
    definition: {
      command: "logs [subcommand]",
      aliases: ["log"],
      describe: "Query system logs",
    },
    capabilities: {
      queryTable: "syslog",
      noImpersonateSubcommands: ["follow"],
      mcpUnavailableSubcommands: ["follow"],
    },
    module: "./commands/logs.js", exportName: "logsCmd",
  },
  "scrapi": {
    definition: {
      command: "scrapi [subcommand]",
      aliases: ["scripted-rest", "rest-api"],
      describe: "Manage Scripted REST APIs (list, show, create) and search every REST API and its OpenAPI spec",
    },
    capabilities: {
      queryTable: "sys_ws_operation",
      transactionScopeOption: "scope",
      mutationSubcommands: ["create"],
      mcpUnavailableSubcommands: ["create"],
    },
    module: "./commands/scrapi.js", exportName: "scrapiCmd",
  },
  "b4rules": {
    definition: {
      command: "b4rules [subcommand]",
      aliases: ["b4rule"],
      describe: "Inspect before-query business rules that can filter record reads",
    },
    capabilities: {
      mutationContext: "table",
      table: "sys_script",
      mutationSubcommands: ["create", "update", "delete"],
    },
    module: "./commands/b4rules.js", exportName: "b4rulesCmd",
  },
  "scan": {
    definition: {
      command: "scan [subcommand]",
      describe: "Instance Scan checks, suites, explicit targets, progress and findings",
    },
    capabilities: {
      queryTable: argv => argv._?.[2] !== "list" ? undefined : argv._?.[1] === "suites" ? "scan_check_suite"
        : argv._?.[1] === "checks" ? require("./scan.js").CHECK_TABLES[argv.type] || "scan_check" : undefined,
      mutationSubcommands: ["checks create", "checks update", "checks delete", "checks activate", "checks deactivate", "suites create", "suites update", "suites delete", "suites activate", "suites deactivate", "suites add-check", "suites remove-check", "run", "cancel"],
      executionSubcommands: ["run"],
    },
    module: "./commands/scan.js", exportName: "scanCmd",
  },
  "store": {
    definition: {
      command: "store [subcommand]",
      describe: "Discover ServiceNow Store applications, inspect versions and entitlement, and request explicit installs/updates",
    },
    capabilities: {
      skipContextHeaderSubcommands: ["compare"],
      noImpersonateSubcommands: ["compare"],
      mutationSubcommands: ["install", "update"],
      mutationContextExemptSubcommands: ["install", "update"],
    },
    module: "./commands/store.js", exportName: "storeCmd",
  },
  "plugins": {
    definition: {
      command: "plugins",
      describe: "Show a plugin with its nested dependencies, compare plugins across instances, activate one or roll it back, and read batch install plans",
    },
    capabilities: {
      skipContextHeader: true,
      noImpersonateSubcommands: ["compare"],
      // Activation and rollback write plugin state, not metadata an update set captures, as store install does.
      mutationSubcommands: ["install", "rollback"],
      mutationContextExemptSubcommands: ["install", "rollback"],
      // A rollback deletes what the activation created.
      operations: { rollback: "delete" },
    },
    module: "./commands/plugins.js", exportName: "pluginsCmd",
  },
  "compare": {
    definition: {
      command: "compare",
      describe: "Compare plugins AND Store apps; report how to align --target to desired --source (read-only)",
    },
    capabilities: {
      skipContextHeader: true,
      noImpersonateSubcommands: [""],
    },
    module: "./commands/compare.js", exportName: "compareCmd",
  },
  "approvals": {
    definition: {
      command: "approvals [subcommand]",
      describe: "Manage approval requests (list, show, approve, reject, submit, history)",
      summary: "List, approve, or reject approval requests",
    },
    capabilities: {
      queryTable: "sysapproval_approver",
      mutationContext: "operational",
      mutationSubcommands: ["approve", "reject", "submit"],
    },
    module: "./commands/approvals.js", exportName: "approvalsCmd",
  },
  "diff": {
    definition: {
      command: "diff [subcommand]",
      describe: "Compare records across configured profiles (read-only)",
    },
    capabilities: {
      noImpersonateSubcommands: ["record"],
    },
    module: "./commands/diff.js", exportName: "diffCmd",
  },
  "graphql": {
    definition: {
      command: "graphql [document]",
      describe: "Execute a GraphQL document against ServiceNow Now GraphQL",
    },
    capabilities: {
      encodedQuery: false,
      mutationSubcommands: [""],
      executionSubcommands: [""],
    },
    module: "./commands/graphql.js", exportName: "graphqlCmd",
  },
  "catalogitems": {
    definition: {
      command: "catalogitems [subcommand]",
      aliases: ["ci"],
      describe: "Manage Service Catalog items",
    },
    capabilities: {
      queryTable: "sc_cat_item",
      mutationSubcommands: ["create", "order", "variables add", "access add", "access remove"],
      mutationContextExemptSubcommands: ["order"],
      localPreviewSubcommands: ["order"],
    },
    module: "./commands/catalog.js", exportName: "catalogCmd",
  },
  "pamigration": {
    definition: {
      command: "pamigration [subcommand]",
      describe: "The Core UI to Platform Analytics migration: its properties, what it has migrated as the Migration Center counts it, bridge rows, Core UI ACLs it turned off, and what is not migrated yet (read-only)",
    },
    capabilities: { queryTable: "par_coreui_migration_bridge_dashboard", mutationSubcommands: [] },
    module: "./commands/pamigration.js", exportName: "pamigrationCmd",
  },
  "atf": {
    definition: {
      command: "atf [subcommand]",
      describe: "Automated Test Framework (list, suites, run, results, steps, create)",
    },
    capabilities: {
      queryTable: argv => argv._?.[1] === 'suites' ? 'sys_atf_test_suite' : 'sys_atf_test',
      // Runs act on records; create writes test metadata, captured in the update set.
      mutationContextExemptSubcommands: ["run", "run-suite"],
      mutationSubcommands: ["run", "run-suite", "create", "suites create"],
      executionSubcommands: ["run", "run-suite"],
      localPreviewSubcommands: ["create", "suites create"],
    },
    module: "./commands/atf.js", exportName: "atfCmd",
  },
  "coreuidashboards": {
    definition: {
      command: "coreuidashboards [subcommand]",
      describe: "Legacy Core UI dashboards (pa_dashboards): tabs and their pages, permissions, breakdown sources, what the Platform Analytics migration made of each, and an audit of the rows that link them",
    },
    capabilities: { queryTable: "pa_dashboards", mutationSubcommands: [] },
    module: "./commands/coreuidashboards.js", exportName: "coreuidashboardsCmd",
  },
  "dashboards": {
    definition: {
      command: "dashboards [subcommand]",
      aliases: ["dashboard"],
      describe: "Platform Analytics dashboards: tabs, widgets and what each reads, who can open them, their filters, an audit; create, update, clone, delete, share, add widgets",
    },
    capabilities: {
      queryTable: "par_dashboard",
      mutationSubcommands: ["create", "add-widget", "add-filter", "update", "clone", "duplicate", "delete", "share", "unshare", "tabs add", "tabs update", "tabs rename", "tabs remove", "widgets move", "widgets update", "widgets resize", "widgets remove"],
      operations: { "add-widget": "create", "add-filter": "create", duplicate: "create", share: "update", unshare: "delete", "tabs rename": "update", "widgets move": "update", "widgets resize": "update" },
    },
    module: "./commands/dashboards.js", exportName: "dashboardsCmd",
  },
  "visualizations": {
    definition: {
      command: "visualizations [subcommand]",
      aliases: ["visualization", "viz"],
      describe: "Platform Analytics library visualisations: what each reads, who has it, where it is used; create, update, share, delete",
    },
    capabilities: {
      queryTable: "par_visualization",
      mutationSubcommands: ["create", "update", "share", "unshare", "delete"],
      operations: { share: "update", unshare: "delete" },
    },
    module: "./commands/visualizations.js", exportName: "visualizationsCmd",
  },
  "analytics-exports": {
    definition: {
      command: "analytics-exports [subcommand]",
      aliases: ["pa-exports"],
      describe: "Scheduled exports of Platform Analytics dashboards and visualisations: what, to whom, when, last run; create, update, run, delete",
    },
    capabilities: {
      queryTable: "sysauto_par",
      mutationSubcommands: ["create", "update", "run", "delete"],
      executionSubcommands: ["run"],
      // Running an export writes job data, not a customisation, so it needs no capture context.
      mutationContextExemptSubcommands: ["run"],
    },
    module: "./commands/analytics-exports.js", exportName: "analyticsExportsCmd",
  },
  "pa": {
    definition: {
      command: "pa [subcommand]",
      aliases: ["performance-analytics"],
      describe: "Performance Analytics: indicators, sources, breakdowns, collection jobs and their logs, scores, targets, thresholds, configuration (groups, units, scripts, buckets, colour schemes, retention), audit, collection health, job runs, diagnostics, indicator usage, the score cache, score snapshots and KPI Signals",
      summary: "Performance Analytics indicators, jobs, scores, configuration, health, diagnostics, usage, cache, snapshots and KPI Signals",
    },
    // A configuration noun is one table; a write on an application-file table (extends sys_metadata) needs the scope and update set guard.
    capabilities: {
      queryTable: argv => PA_TABLES[argv._?.[1]] || ({ health: "sysauto_pa", runs: "pa_job_run_stats", diagnostics: "pa_diagnostic", usage: "pa_indicator_aggregated_metrics", cache: "pa_cached_scores", snapshots: "pa_snapshots", signals: "pa_xmr_signals" })[argv._?.[1]] || "pa_indicators",
      table: argv => PA_TABLES[argv._?.[1]],
      mutationContext: "table",
      mutationSubcommands: ["indicators create", "indicators update", "indicators add-breakdown", "sources create", "sources update", "breakdown-sources create", "breakdown-sources update",
        "breakdowns create", "breakdowns update", "breakdowns map", "targets create", "targets update", "thresholds create", "thresholds update", "jobs create", "jobs update", "jobs add-indicator", "jobs run",
        "groups create", "groups update", "groupmembers add", "groupmembers update", "units create", "units update", "scripts create", "scripts update",
        "bucketgroups create", "bucketgroups update", "buckets create", "buckets update", "chartschemes create", "chartschemes update", "targetschemes create", "targetschemes update",
        "retention create", "retention update", "diagnostics run", "diagnostics mark",
        "indicatorbreakdowns add", "indicatorbreakdowns update", "matrixexclusions add", "timeseriesexclusions add", "jobexclusions add",
        "manualelements create", "manualelements update", "elementfilters create", "elementfilters update",
        "signals enable", "signals disable", "signals detect", "signals dismiss", "signals reset-baseline", "snapshots clean"],
      operations: { "indicators add-breakdown": "create", "breakdowns map": "create", "jobs add-indicator": "create",
        "signals enable": "update", "signals disable": "update", "signals detect": "create", "signals dismiss": "update", "signals reset-baseline": "update", "snapshots clean": "delete" },
      // KPI Signals and snapshot writes are run data (pa_xmr_*, pa_snapshots), not application files, so they skip the capture context.
      mutationContextExemptSubcommands: ["jobs run", "diagnostics run", "diagnostics mark", "signals enable", "signals disable", "signals detect", "signals dismiss", "signals reset-baseline", "snapshots clean"],
      executionSubcommands: ["jobs run", "diagnostics run"],
    },
    module: "./commands/pa.js", exportName: "paCmd",
  },
  "discovery": {
    definition: {
      command: "discovery [subcommand]",
      describe: "ITOM Discovery: runs and the devices each scanned, and the patterns, classifiers, port probes, functions and behaviors behind them; run a pattern",
    },
    capabilities: { queryTable: argv => DISCOVERY_TABLES[argv._?.[1]] || "discovery_classy", mutationSubcommands: ["patterns test"], operations: { "patterns test": "create" },
      executionSubcommands: ["patterns test"], mutationContextExemptSubcommands: ["patterns test"], mcpUnavailableSubcommands: ["patterns pull"] },
    module: "./commands/discovery.js", exportName: "discoveryCmd",
  },
  "pawidgets": {
    definition: {
      command: "pawidgets [subcommand]",
      describe: "Legacy Performance Analytics widgets (pa_widgets): what each shows, the pages and dashboards it sits on, and what the Platform Analytics migration made of it; create and update score, time series and breakdown widgets, and migrate one to Platform Analytics",
    },
    capabilities: { queryTable: "pa_widgets", mutationSubcommands: ["create", "update", "migrate"], operations: { migrate: "create" } },
    module: "./commands/pawidgets.js", exportName: "pawidgetsCmd",
  },
  "aiux": {
    definition: {
      command: "aiux [subcommand]",
      describe: "Deploy built AIUX frontend artifacts (Vite output) to UI Pages or Service Portal widgets",
    },
    capabilities: {
      mutationSubcommands: ["deploy"],
      mutationReadOnlyFlags: { deploy: ["dry-run"] },
    },
    module: "./commands/aiux.js", exportName: "aiuxCmd",
  },
  "portals": {
    definition: {
      command: "portals [subcommand]",
      aliases: ["portal", "spportals"],
      describe: "Service Portal portals with their pages, theme and menu; menus, themes and an audit of broken links; change portals, theme variables, menus and menu items",
      summary: "Service Portal portals, menus and themes",
    },
    capabilities: { queryTable: "sp_portal", mutationContext: "table", table: "sp_portal",
      mutationSubcommands: ["update", "theme-set", "menu-create", "menu-update", "item-add", "item-update"],
      operations: { "theme-set": "update", "menu-create": "create", "menu-update": "update", "item-add": "create", "item-update": "update" } },
    module: "./commands/portals.js", exportName: "portalsCmd",
  },
  "workspaces": {
    definition: {
      command: "workspaces [subcommand]",
      aliases: ["workspace"],
      describe: "Inspect Next Experience workspaces: routes, screens and page properties (read-only)",
    },
    capabilities: {
      // Read-only by construction: every request is a Table API GET, so the
      // family declares no mutation subcommand and a read-only profile may use it.
      queryTable: "sys_ux_page_registry",
      mutationSubcommands: [],
    },
    module: "./commands/workspaces.js", exportName: "workspacesCmd",
  },
};

/**
 * Identity for a deferred family. Command modules spread this object so their
 * builders and handlers never restate a signature, alias or description.
 */
export function deferredFamilyDefinition(name) {
  const family = deferredFamilies[name];
  if (!family) throw new Error(`Unknown deferred command family: ${name}`);
  return family.definition;
}

for (const [name, family] of Object.entries(deferredFamilies)) {
  // A family with no declaration keeps no entry, exactly as before: the
  // capability registry only carries policy a module actually states.
  if (family.capabilities) declareCapabilities(name, { ...family.capabilities });
}

// `upgrade` also declares the legacy `update` alias policy. No command is
// registered under that name, but the registry carried the entry before the
// implementation became deferred, so it stays declared here.
declareCapabilities('update', { noInstance: true, skipDailyChecks: true });

/**
 * Register a deferred family by name. Identity comes from the table above; the
 * factory supplies only builders and handlers.
 */
export function deferredFamily(name, wrap) {
  const family = deferredFamilies[name];
  if (!family) throw new Error(`Unknown deferred command family: ${name}`);
  return { ...family.definition, load: () => require(family.module)[family.exportName](wrap) };
}
