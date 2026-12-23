// Custom grouped help renderer
// Organized by ServiceNow domain model with subgroup dividers
//
// The command rows are generated from the LIVE command registry
// (`cli.commandRegistry()`): every registered root command appears, with the
// description its own registration declares. The tables below are placement
// hints only — group order, dividers, and a fallback description for a command
// that declares none. A command that is registered but not hinted lands in the
// trailing "MORE" group, so help can never silently drop a command again
// (`approvals`, `cmdb`, `docs`, `perf`, `platform`, … were missing from the
// hand-written list while being fully registered).

import { SITE_ORIGIN, ROOT_DOC_LINK } from './docs-links.js';

const COMMON_COMMANDS = [
  'incidents', 'requests', 'tasks', 'changes', 'approvals', 'knowledge', 'records', 'codesearch', 'setup', 'find',
];

const CONCISE_FLAGS = ['instance', 'profile', 'impersonate', 'json', 'csv', 'tsv'];

const CONCISE_EXAMPLES = [
  'jsn incidents list --query "active=true" --limit 5',
  'jsn records list --table incident --columns sys_id,number,state --limit 5 --csv',
  'jsn find catalog',
];

const CONCISE_MORE = [
  { label: `${SITE_ORIGIN}${ROOT_DOC_LINK}`, description: 'Guides: setup, safety, output, agents, features' },
  { label: 'jsn <command> <action> --help', description: 'Options for one command or action' },
  { label: 'jsn find <word>', description: 'Find commands by task words' },
  { label: 'jsn find --table <table>', description: 'Find commands configured for a table' },
  { label: 'jsn --all-commands --help', description: 'Every command and global flag' },
  { label: 'jsn --json', description: 'Registered command surface as JSON' },
];

function renderGroup(name, commands, width = helpWidth()) {
  const lines = [`\n${name}`];
  lines.push('─'.repeat(50));
  let rows = [];
  const flush = () => {
    if (!rows.length) return;
    lines.push(renderRows(rows, { width, indent: 2 }));
    rows = [];
  };
  for (const cmd of commands) {
    if (cmd.divider) {
      flush();
      lines.push('');
      lines.push(`  ${cmd.divider}`);
      continue;
    }
    rows.push({
      label: cmd.name,
      description: cmd.desc,
      note: cmd.alias ? `(${cmd.alias})` : '',
    });
  }
  flush();
  return lines.join('\n');
}

const CORE_COMMANDS = [
  { name: 'knowledge', alias: 'kb', desc: 'Knowledge articles, bases, blocks and stale articles' },
  { name: 'incidents', alias: 'inc', desc: 'Manage incidents' },
  { name: 'changes', alias: 'chg', desc: 'Manage change requests' },
  { name: 'requests', alias: 'req', desc: 'Manage service catalog requests' },
  { name: 'tasks', alias: 'task', desc: 'Manage catalog tasks' },
  { name: 'tickets', desc: 'Query generic tickets' },
  { name: 'slas', desc: 'SLA definitions and task SLAs; repair task SLAs' },
  { name: 'approvals', desc: 'Approval requests (list, approve, reject, submit, history)' },
];

const AUTOMATION_COMMANDS = [
  { divider: '── Async ──' },
  { name: 'flows', alias: 'flow', desc: 'Flow Designer flows' },
  { name: 'actions', alias: 'action', desc: 'Flow action definitions' },
  { name: 'scriptactions', desc: 'Script actions' },
  { name: 'scheduledjobs', desc: 'Scheduled jobs' },
  { name: 'schedules', alias: 'schedule', desc: 'Schedules and their entries, in the schedule\'s time zone' },
  { name: 'triggers', desc: 'Event triggers' },
  { name: 'events', desc: 'Event log, backlog, reprocess, register and fire' },
  { name: 'asyncrules', desc: 'Asynchronous business rules' },

  { divider: '── In Memory ──' },
  { name: 'rules', alias: 'br', desc: 'Business rules (create, update, delete)' },
  { name: 'decisiontables', desc: 'Decision tables' },
  { name: 'assignments', desc: 'Assignment rules' },

  { divider: '── Inbound ──' },
  { name: 'scrapi', desc: 'Scripted REST APIs' },
  { name: 'email', desc: 'Inbound email actions' },

  { divider: '── Outbound ──' },
  { name: 'notifications', alias: 'notification', desc: 'Outbound email notifications: list, show, why, preview and create' },
  { name: 'restmessage', alias: 'rm', desc: 'REST Messages (sys_rest_message)' },
  { name: 'soapmessages', desc: 'SOAP Messages' },
];

const ACCESS_COMMANDS = [
  { name: 'access-analyzer', desc: 'Saved access analysis evidence, or a live access check (read-only)' },
  { name: 'acls', alias: 'acl', desc: 'Access controls' },
  { name: 'b4rules', alias: 'b4r', desc: 'Before-query business rules (see also Automation)' },
  { name: 'roles', alias: 'role', desc: 'Roles' },
  { name: 'oauthclients', desc: 'Inbound OAuth clients and registries: audit, create, update' },
  { name: 'privileges', alias: 'priv', desc: 'Scope privileges' },
  { name: 'certs', desc: 'X.509 certificates: expiry and where each is used (read-only)' },
  { name: 'oidc', desc: 'OIDC provider configurations and the registries using them' },
  { name: 'jwt', desc: 'JWT providers and signing keys' },
  { name: 'usercriteria', alias: 'uc', desc: 'User criteria (who can see catalog items and knowledge)' },
  { name: 'apikeys', desc: 'Inbound REST API keys and HMAC: list, create, revoke' },
  { name: 'apipolicies', desc: 'REST API access policies and inbound auth profiles: audit, create, update' },
  { name: 'aliases', alias: 'als', desc: 'Connection & credential aliases' },
  { name: 'connections', desc: 'HTTP connections and their credentials; move outbound calls from Basic Auth to OAuth' },
  { name: 'basicauth', desc: 'Basic Auth restriction: status, recorded accounts, audit, decisions and settings' },
  { name: 'groups', alias: 'group', desc: 'Manage groups' },
  { name: 'groupmembers', alias: 'gm', desc: 'Group memberships' },
  { name: 'grouproles', alias: 'gr', desc: 'Group roles' },
  { name: 'userroles', alias: 'ur', desc: 'Direct user roles' },
  { name: 'users', alias: 'user', desc: 'Manage users' },
  { name: 'userprefs', desc: 'User preferences on the instance (sys_user_preference): list, get, set, copy, reset' },
];

const UX_COMMANDS = [
  { divider: '── Shared (across all experiences) ──' },
  { name: 'forms', desc: 'Form layouts' },
  { name: 'lists', desc: 'List layouts' },
  { name: 'clientscripts', alias: 'cs', desc: 'Client scripts' },
  { name: 'uipolicies', alias: 'up', desc: 'UI policies' },
  { name: 'datapolicies', alias: 'dp', desc: 'Data policies (server-side)' },
  { name: 'uiactions', alias: 'ua', desc: 'UI actions (buttons, links, context menus)' },
  { name: 'views', alias: 'vw', desc: 'Views' },
  { name: 'catalogitems', alias: 'ci', desc: 'Service Catalog items + variables' },
  { name: 'catalogscripts', desc: 'Catalog client scripts' },
  { name: 'cataloguipolicies', alias: 'cup', desc: 'Catalog UI policies' },

  { divider: '── Core UI ──' },
  { name: 'uipages', desc: 'UI pages' },
  { name: 'uimacros', desc: 'UI macros' },
  { name: 'pamigration', desc: 'Core UI to Platform Analytics migration status (read-only)' },
  { name: 'listcontrols', alias: 'lc', desc: 'List controls' },
  { name: 'coreuidashboards', desc: 'Legacy Core UI dashboards: tabs, permissions, migration, audit (read-only)' },

  { divider: '── Service Portal ──' },
  { name: 'sppages', desc: 'Service Portal pages' },
  { name: 'spwidgets', desc: 'Service Portal widgets' },
  { name: 'taxonomy', desc: 'Portal taxonomies: topic trees, connected content, contributors, audit' },
  { name: 'portals', alias: 'portal', desc: 'Service Portal portals, menus, themes and audit' },
  { name: 'aiux', desc: 'Deploy built AIUX frontend artifacts to UI Pages or Service Portal widgets' },
  { name: 'announcements', desc: 'Portal and banner announcements: live, audit, create, update' },

  { divider: '── Next Experience (Workspaces) ──' },
  { name: 'uxscripts', alias: 'ux', desc: 'UX source scripts' },
  { name: 'uxlists', desc: 'Workspace lists (sys_ux_list)' },
  { name: 'uxapplicability', desc: 'Workspace applicability (m2m)' },
  { name: 'workspaces', alias: 'workspace', desc: 'Workspaces: routes, screens and page properties (read-only)' },
  { name: 'dashboards', alias: 'dashboard', desc: 'Platform Analytics dashboards: widgets, access, filters, audit; create, clone, share, edit' },
  { name: 'visualizations', alias: 'viz', desc: 'Platform Analytics library visualisations: reads, sharing, usage; create, update, share, delete' },
  { name: 'analytics-exports', alias: 'pa-exports', desc: 'Scheduled exports of dashboards and visualisations: list, show; create, update, run, delete' },
  { name: 'pawidgets', desc: 'Legacy PA widgets: pages they sit on, audit; create, update, migrate' },

  { divider: '── Virtual Agent ──' },
  { name: 'vatopics', alias: 'vat', desc: 'Virtual Agent topics: discovery, publish state, flow, audit, update' },

  { divider: '── Navigation ──' },
  { name: 'appmenu', desc: 'Application menus' },
  { name: 'appmodules', alias: 'am', desc: 'Application modules' },
];

const DATA_COMMANDS = [
  { divider: '── DB Schema ──' },
  { name: 'tables', alias: 't', desc: 'Table definitions' },
  { name: 'columns', alias: 'col', desc: 'Column definitions' },
  { name: 'choices', desc: "A field's choices (sys_choice) and their update names" },
  { name: 'relationships', alias: 'rel', desc: 'Table relationships' },
  { name: 'cmdb', desc: 'CMDB: CI lookup, relationships, IRE rules and reconcile' },
  { name: 'discovery', desc: 'ITOM Discovery: runs, patterns, classifiers, port probes, behaviors, and what each connects to; run a pattern' },
  { name: 'cleanup', desc: 'Table cleaner rules: what each deletes, preview, update' },

  { divider: '── Shared Code, Transforms, Logs ──' },
  { name: 'includes', alias: 'si', desc: 'Script includes' },
  { name: 'import', desc: 'Import sets' },
  { name: 'logs', desc: 'System logs' },
  { name: 'properties', alias: 'prop', desc: 'System properties' },

  { name: 'records', desc: 'Generic Table API (any table)' },
  { name: 'reports', desc: 'Reports: list, show, create and update' },
  { name: 'pa', desc: 'Performance Analytics: indicators, jobs, scores, configuration, audit, health, job runs, diagnostics, usage, the score cache, snapshots and KPI Signals' },
  { name: 'transactions', desc: 'Transaction timings; list and kill running transactions' },
  { name: 'snippets', desc: 'Saved query snippets' },
];

const CONFIG_COMMANDS = [
  { name: 'setup', desc: 'Set up and manage instances (interactive: add, switch, remove, modify)' },
  { name: 'preferences', desc: 'Workflow preferences (operations, testing guidance, update-set naming)' },
  { name: 'auth', desc: 'Authentication (login, refresh, status)' },
  { name: 'elevate', desc: 'Elevated roles such as security_admin (list, enable, disable)' },
  { name: 'updatesets', desc: 'Update sets (set, create, export)' },
  { name: 'scopes', desc: 'Application scopes' },
  { name: 'domains', desc: 'Domains (domain separation)' },
  { name: 'midservers', desc: 'MID Servers and MID-run commands' },
  { name: 'platform', desc: "Platform health, node statistics, the instance's current time and how it reads dates (read-only)" },
  { name: 'aiagents', alias: 'aia', desc: 'AI agents, tools, workflows, triggers: read, audit, create, update' },
  { name: 'mcpservers', alias: 'mcps', desc: 'MCP servers and tools; create, update auth scopes, known clients' },
  { name: 'aisearch', alias: 'ais', desc: 'AI Search: status, indexed sources, search applications, profiles (read-only)' },
  { name: 'nowassist', alias: 'na', desc: 'Now Assist skills: on, prompts, providers, audit, activate, settings' },
  { name: 'assistants', desc: 'Virtual Agent assistants: setup and promoted topics, search, messages, channels, audit' },
  { name: 'ailogs', desc: 'AI logs: Virtual Agent conversations, generative AI calls, usage, assists (read-only)' },
];

const DEVELOPER_COMMANDS = [
  { name: 'scan', desc: 'Instance Scan checks, suites, explicit targets, progress and findings' },
  { name: 'atf', desc: 'Automated Test Framework (list, suites, run, results, steps, create)' },
  { name: 'eval', desc: 'Run server-side JavaScript' },
  { name: 'fixscripts', alias: 'fixscript', desc: 'Fix scripts (sys_script_fix)' },
  { name: 'rest', desc: 'Raw REST API calls' },
  { name: 'graphql', desc: 'GraphQL queries' },
  { name: 'codesearch', desc: 'Search code across ServiceNow artifacts' },
  { name: 'docs', desc: 'Local ServiceNow documentation search' },
  { name: 'document', desc: 'Read-only instance configuration documentation' },
  { name: 'diff', desc: 'Compare records across configured profiles' },
  { name: 'perf', desc: 'Read-only performance capture, comparison and slow patterns' },
  { name: 'skill', desc: 'AI agent skill file (show, fetch, install)' },
  { name: 'version', desc: 'Version info (--check for npm updates)' },
];

const COMMAND_GROUPS = {
  'CORE': CORE_COMMANDS,
  'AUTOMATION': AUTOMATION_COMMANDS,
  'ACCESS': ACCESS_COMMANDS,
  'USER EXPERIENCE': UX_COMMANDS,
  'DATA': DATA_COMMANDS,
  'CONFIGURATION': CONFIG_COMMANDS,
  'DEVELOPER': DEVELOPER_COMMANDS,
};

/**
 * Domain separation is an optional plugin — only advertise `domains` when the
 * active profile's capability probe found it installed.
 */
function isCapabilityHidden(name, config) {
  if (name !== 'domains') return false;
  const activeName = config?.activeProfile || config?.defaultProfile;
  return !(activeName && config?.profiles?.[activeName]?.domain_separation);
}

/**
 * Group rows for one domain: registry first (alias/description from the
 * command's own registration), hint text only as a fallback description.
 */
function rowsFor(hint, byName, used, config) {
  const rows = [];
  for (const entry of hint) {
    if (entry.divider) { rows.push(entry); continue; }
    const node = byName.get(entry.name);
    if (!node || isCapabilityHidden(node.name, config)) continue;
    used.add(node.name);
    rows.push({
      name: node.name,
      alias: node.aliases[0] || entry.alias || '',
      desc: node.description || entry.desc || '',
    });
  }
  return rows;
}

function renderFlags(options, { full = false, width = helpWidth() } = {}) {
  // Derived from the registered global options, so a new global flag cannot be
  // missing from the full reference (--get and --csv were, along with the csv
  // format choice). The concise page shows only the flags needed to point a
  // command at an instance, run it as another user and choose machine output.
  const rows = [];
  const specs = full
    ? options
    : CONCISE_FLAGS.map((name) => options.find((spec) => spec.name === name)).filter(Boolean);
  for (const spec of specs) {
    if (spec.name === 'help') continue;
    const alias = spec.alias.map(name => `${name.length === 1 ? '-' : '--'}${name}`).join(', ');
    const label = `${alias ? `${alias}, ` : ''}--${spec.name}`;
    const suffix = spec.name === 'format' && spec.choices.length
      ? `[string: ${spec.choices.join(', ')}]`
      : `[${spec.type}]`;
    rows.push({ label, description: spec.description, note: suffix });
  }
  rows.push({ label: '--help', description: 'Show help', note: '[boolean]' });
  return `\nFLAGS\n${renderRows(rows, { width, indent: 2 })}`;
}

/**
 * The ordinary root page: common task commands, a few flags, runnable
 * examples, and pointers to the exhaustive reference and local discovery.
 */
function renderConciseHelp(config, registry, width, extensions) {
  // Keep the short page consistent between ordinary 80-column terminals and pipes.
  width = Math.min(width, 80);
  const commands = Array.isArray(registry?.commands) ? registry.commands : [];
  const byName = new Map(commands.map((command) => [command.name, command]));
  const common = COMMON_COMMANDS
    .map((name) => byName.get(name))
    .filter((command) => command && !isCapabilityHidden(command.name, config))
    .map((command) => ({
      name: command.name,
      desc: command.summary || command.description || '',
    }));

  const used = new Set();
  const groups = Object.entries(COMMAND_GROUPS)
    .map(([label, hint]) => ({
      label,
      description: rowsFor(hint, byName, used, config)
        .filter((row) => !row.divider).map((row) => row.name).join(' '),
    }))
    .filter((row) => row.description);
  const other = commands
    .filter((command) => !used.has(command.name) && !isCapabilityHidden(command.name, config))
    .map((command) => command.name);
  if (other.length) groups.push({ label: 'OTHER', description: other.join(' ') });

  return [
    'Usage: jsn <command> [options]',
    '',
    'ServiceNow CLI — jsn find <task>',
    `\nCOMMON COMMANDS\n${renderRows(common.map((command) => ({ label: command.name, description: command.desc })), { width, indent: 2 })}`,
    '',
    'ALL COMMANDS BY GROUP',
    ...wrapText('jsn --all-commands --help for details', { width }),
    renderRows(groups, { width, indent: 2 }),
    ...renderExtensions(extensions, width),
    '',
    'EXAMPLES',
    ...CONCISE_EXAMPLES.map((example) => wrapText(example, { width: width - 2, firstIndent: 2 }).join(' \\\n')),
    renderFlags(Array.isArray(registry?.options) ? registry.options : [], { width }),
    '',
    'OUTPUT',
    ...[
      'Bound lists with --columns and --limit; save big lists with --out <file>.',
      'CSV/TSV save tokens; JSON preserves metadata and nesting.',
      'Use JSON for pagination or reference IDs with display labels.',
    ].flatMap(text => wrapText(text, { width, firstIndent: 2 })),
    '',
    'NEXT',
    renderRows(CONCISE_MORE, { width, indent: 2 }),
    '',
  ].join('\n');
}

// Extensions on PATH, by name only: help runs none of them.
function renderExtensions(names, width) {
  return names.length ? ['', 'Extensions:', ...wrapText(names.join(' '), { width, firstIndent: 2 }),
    ...wrapText('Run "jsn <name> --help"; "jsn find <words>" searches what they describe.', { width, firstIndent: 2 })] : [];
}

export function renderTips() {
  return `
TIPS
  Show every command, including admin and developer tools: "jsn --all-commands --help"
  Command visibility follows the selected profile at authentication; explicit commands still use ServiceNow ACLs.
  Find commands by task words: "jsn find catalog"; by configured table: "jsn find --table incident"
  Cross-table task searches and custom tables: "jsn records list --help"
  Specialized commands offer configured columns, lookup, and table-specific views; inspect discovery results for details
  Raw endpoints when needed: "jsn rest --help"; examples and intent guidance: "jsn find --help"
  Use "jsn <command> <action> --help" for options on one command or action
  "jsn --json" prints the registered command surface as JSON for scripts and agents

LEARN MORE
  Documentation and feature references: https://jsn.jace.pro/docs/
  Some list commands offer a picker in an interactive terminal with automatic output.
  Arrow keys browse (10 visible items); type to search; scroll to load more; Enter selects; Esc cancels.
  Picker eligibility and search fields vary by command. Explicit output formats (including --json) skip pickers.
  Use "jsn <command> --help" for more information about a command.`;
}

/**
 * Render root help.
 *
 * The ordinary page is a concise task directory. `full: true` (used by
 * `--all-commands --help`) renders the exhaustive grouped reference: every
 * visible registered command and every registered global option, plus the
 * tips and picker details that would crowd the short page.
 *
 * @param {object} config — profile config (capability-conditioned hiding)
 * @param {{commands: Array, options: Array}} [registry] — from
 *   `cli.commandRegistry()`. Without it only the hint tables render, which is
 *   the fallback for callers that have no registry (unit tests).
 * @param {{full?: boolean, width?: number, extensions?: string[]}} [opts] — extensions: names of
 *   `jsn-<name>` programs on PATH that dispatch can reach
 */
export function renderHelp(config, registry = null, { full = false, width = helpWidth(), extensions = [] } = {}) {
  if (!full) return renderConciseHelp(config, registry, width, extensions);

  const commands = Array.isArray(registry?.commands) ? registry.commands : [];
  const byName = new Map(commands.map((command) => [command.name, command]));
  const used = new Set();

  const sections = Object.entries(COMMAND_GROUPS)
    .map(([name, hint]) => [name, rowsFor(hint, byName, used, config)])
    .filter(([, rows]) => rows.some((row) => !row.divider))
    .map(([name, rows]) => renderGroup(name, rows, width));

  // Anything registered that the hint tables don't place. This is the safety
  // net that keeps help complete as commands are added at the root.
  const unplaced = commands
    .filter((command) => !used.has(command.name) && !isCapabilityHidden(command.name, config))
    .map((command) => ({ name: command.name, alias: command.aliases[0] || '', desc: command.description || '' }));
  if (unplaced.length) sections.push(renderGroup('MORE', unplaced, width));

  return [
    'Usage: jsn <command> [options]',
    '',
    'Command-line interface for ServiceNow',
    '',
    ...sections,
    ...renderExtensions(extensions, width),
    '',
    renderFlags(Array.isArray(registry?.options) ? registry.options : [], { full: true, width }),
    renderTips(),
    '',
  ].join('\n');
}

// Subcommand pages (`jsn flows --help`) used to print one unbroken line per
// entry. A description written for a command's own page — `flows update` is
// ~700 characters — became an 801-column line that the terminal cut off, so the
// list advertised a command nobody could read and options lost their aliases,
// types and defaults. These helpers wrap the text to the terminal instead.

const HELP_WIDTH_FALLBACK = 100;

/**
 * Columns available to help text. A piped run has no `columns`, and a very wide
 * terminal should not stretch prose to 200 columns, so cap it.
 */
export function helpWidth(stream = process.stdout) {
  const columns = Number(stream?.columns);
  if (!Number.isFinite(columns) || columns <= 0) return HELP_WIDTH_FALLBACK;
  return Math.min(columns, HELP_WIDTH_FALLBACK);
}

/**
 * Wrap `text` into lines no wider than `width`, indenting `firstIndent` spaces
 * on the first line and `indent` on the rest. A word longer than the available
 * width stays whole: a split alias or sys_id reads as a different token.
 */
export function wrapText(text, { width, firstIndent = 0, indent = firstIndent } = {}) {
  const words = String(text ?? '').split(/\s+/).filter(Boolean);
  if (!words.length) return [];
  const limit = Number.isFinite(width) && width > 0 ? width : HELP_WIDTH_FALLBACK;
  const lines = [];
  let line = '';
  let prefix = ' '.repeat(firstIndent);
  for (const word of words) {
    const candidate = line ? `${line} ${word}` : word;
    if (line && prefix.length + candidate.length > limit) {
      lines.push(prefix + line);
      line = word;
      prefix = ' '.repeat(indent);
    } else {
      line = candidate;
    }
  }
  lines.push(prefix + line);
  return lines;
}

/**
 * Render help rows as one padded label column plus a wrapped description.
 *
 * @param {Array<{label: string, description?: string, note?: string}>} rows
 *   `note` is appended verbatim (already bracketed) — aliases, option type and
 *   default — so the description itself stays plain prose.
 * @param {{width?: number, indent?: number}} [opts]
 */
export function renderRows(rows, { width = helpWidth(), indent = 2 } = {}) {
  if (!rows.length) return '';
  const labelWidth = Math.max(...rows.map(row => row.label.length));
  const descriptionIndent = indent + labelWidth + 2;
  const available = Math.max(20, width - descriptionIndent);
  const lines = [];
  for (const row of rows) {
    const head = `${' '.repeat(indent)}${row.label.padEnd(labelWidth)}`.padEnd(descriptionIndent);
    const wrapped = wrapText(row.description, { width: available });
    // The note (aliases, type, default) is one token: splitting `[aliases: runs,
    // contexts]` across lines leaves a bracket fragment that reads as prose.
    if (row.note) {
      const last = wrapped.at(-1);
      if (last !== undefined && last.length + 1 + row.note.length <= available) wrapped[wrapped.length - 1] = `${last} ${row.note}`;
      else wrapped.push(row.note);
    }
    if (!wrapped.length) {
      lines.push(head.trimEnd());
      continue;
    }
    lines.push(`${head}${wrapped[0]}`);
    for (const line of wrapped.slice(1)) lines.push(`${' '.repeat(descriptionIndent)}${line}`);
  }
  return lines.join('\n');
}

/**
 * Render one command page: usage, description, subcommands, options, epilogue.
 * Sections are separated by a blank line so the list is skimmable in a
 * terminal; nothing is emitted for an empty section. The epilogue is authored
 * text and prints verbatim: it is where command examples live, and breaking
 * `jsn records watch --table incident` at a flag boundary turns one
 * copy-pasteable command into two wrong ones.
 */
export function renderSubcommandHelp({ usage, description, commands = [], options = [], epilogue, width = helpWidth() }) {
  const blocks = [usage];
  if (description) blocks.push(description);
  if (commands.length) blocks.push(`Commands:\n${renderRows(commands, { width })}`);
  if (options.length) blocks.push(`Options:\n${renderRows(options, { width })}`);
  if (epilogue) blocks.push(epilogue);
  return `${blocks.join('\n\n')}\n`;
}

