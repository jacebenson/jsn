// Command capability registry — the single source of truth for command
// metadata that middleware cares about.
//
// Each command module declares its capabilities ONCE at the definition site
// via declareCapabilities(name, caps):
//
//   {
//     // Subcommand verbs that mutate instance state. The mutation guard
//     // (src/mutations.js) derives its command-path list from these.
//     mutationSubcommands: ['create', 'update', 'delete'],
//     // Omitted means conservative customization; operational skips capture
//     // requirements, table follows sys_db_object ancestry to sys_metadata.
//     mutationContext: 'table', table: 'sys_script',
//     // Only declared flags are transaction overrides, not creation fields.
//     transactionScopeOption: 'scope',
//     // Command runs without a configured instance (joins the middleware
//     // skip-list for the instance guard).
//     noInstance: true,
//     // Skip the once-per-day npm-version / skill freshness checks and the
//     // interactive context header.
//     skipDailyChecks: true,
//     // Suppress the current instance header for profile management commands.
//     skipContextHeader: true,
//     // Remediation commands bypass mutation capture-context approval only.
//     mutationContextExemptSubcommands: ['create', 'set'],
//     // Flags that bring an exempt subcommand back under that approval,
//     // because with them it writes customization (flows settings --run-as).
//     mutationContextFlags: { settings: ['run-as'] },
//     // Subcommands whose `name` argument is the update set they write, a
//     // write that captures nothing: intended scope and update set are judged
//     // against that set instead of the current selection.
//     mutationContextNamedSetSubcommands: ['complete'],
//     // REST methods that are reads (read-only profile policy is separate).
//     mutationContextReadMethods: ['GET', 'HEAD', 'OPTIONS'],
//     // Flags that make an otherwise-mutating invocation write nothing on the
//     // instance (e.g. `eval --sandbox` evaluates one expression). When one is
//     // true the capture-context guard does not apply.
//     mutationContextReadOnlyFlags: ['sandbox'],
//     // A command often run only to read: a missing-intent refusal names
//     // these read commands before saying how to go ahead as a write.
//     mutationContextReadsHint: 'Only reading? jsn records list ...',
//     // Subcommand → flags that make that declared mutation read-only, so the
//     // read-only-profile guard, the preference guard and the mutation guard
//     // treat the invocation as a read (e.g. `app deploy --plan`).
//     mutationReadOnlyFlags: { deploy: ['plan'] },
//     // Subcommand → the only flags that make that declared mutation write;
//     // with none of them it is a read to the same guards. List every one: a
//     // writing flag left out passes the read-only guard. --force always
//     // counts, because the guards run before it becomes --yes.
//     mutationWriteFlags: { reconcile: ['yes'] },
//     // Subcommands --impersonate refuses because they would not run as the
//     // target user: they read through another profile, keep running after the
//     // command returns, or change a session that command discards. '' refuses
//     // the whole command. --elevate refuses them for the same reasons.
//     noImpersonateSubcommands: ['watch'],
//     // A refused `records delete` on queryTable names this subcommand: each
//     // flag takes the row's raw field of the same name, and `only` lists raw
//     // values the row must hold for the subcommand to delete it.
//     removeRow: { subcommand: 'remove', flags: ['role', 'user'], only: { inherited: 'false' } },
//   }
//
// cli.js derives every skip-list and the mutation guard's path list from
// this registry. Hand-maintained string lists of command names are a bug
// farm — see the catalogitems create read-only bypass that shipped because
// mutations.js listed `catalog create-item` while the real command is
// `catalogitems create`.
//
// Note: yargs strips custom properties off command modules when it
// registers them (only original/description/handler/builder survive in
// getCommandHandlers()), so declarations live in this module-level map,
// keyed by root command name. Eager factories declare during registration;
// lazy families declare in command-families.js, never in a deferred factory.
// The registry is complete once buildCLI() returns, before path resolution.

const REGISTRY = new Map();

/**
 * Declare a command's capabilities. Called by command factories and
 * hand-written command modules at definition time.
 *
 * @param {string} name — root command name (as typed: `jsn <name>`)
 * @param {object} caps — capability declaration (see module header)
 * @returns {object} the caps object (for convenient inline use)
 */
export function declareCapabilities(name, caps) {
  const operations = Object.fromEntries((caps.mutationSubcommands || []).map(sub =>
    [sub, sub === '' ? 'update' : OPERATION_VERBS.get(sub.split(' ').at(-1)) || null]));
  REGISTRY.set(name, { ...caps, ...(caps.mutationSubcommands?.length ? { operations: { ...operations, ...caps.operations } } : {}) });
  return caps;
}

/**
 * The collected capability registry: root command name → capabilities.
 * Includes the implicit declarations for yargs built-ins ('help') and the
 * local commands which have no factory to declare from.
 *
 * @returns {Map<string, object>}
 */
export function collectCapabilities() {
  const caps = new Map(REGISTRY);
  if (!caps.has('help')) caps.set('help', { noInstance: true, skipDailyChecks: true });
  if (!caps.has('version')) caps.set('version', { noInstance: true, skipDailyChecks: true });
  return caps;
}

/**
 * The table a command declares that it queries: its queryTable, which may
 * depend on the subcommand, else its table, else any --table.
 *
 * @param {object} caps - one command's declaration
 * @param {object} argv - its command path (`_`) and any --table
 * @returns {string|undefined}
 */
export function queryTable(caps, argv) {
  return typeof caps.queryTable === 'function' ? caps.queryTable(argv) : caps.queryTable || caps.table || argv.table;
}

/**
 * Derive the set of root command names that run without an instance.
 * Preserves the legacy skip-list semantics exactly: help, version,
 * setup, auth, skill, docs.
 *
 * @param {Map<string, object>} [caps] — from collectCapabilities()
 * @returns {Set<string>}
 */
export function noInstanceCommands(caps = collectCapabilities()) {
  const out = new Set();
  for (const [name, c] of caps) {
    if (c.noInstance) out.add(name);
  }
  return out;
}

/**
 * Derive the set of root command names that skip the daily npm-version /
 * skill checks and the interactive context header. Legacy semantics:
 * help, version, skill, docs (a subset of noInstanceCommands).
 *
 * @param {Map<string, object>} [caps] — from collectCapabilities()
 * @returns {Set<string>}
 */
export function dailyCheckSkipCommands(caps = collectCapabilities()) {
  const out = new Set();
  for (const [name, c] of caps) {
    if (c.skipDailyChecks) out.add(name);
  }
  return out;
}

export function skipsContextHeader(argv, caps = collectCapabilities()) {
  return contextHeaderSkipCommands(caps).has(argv._?.[0])
    || caps.get(argv._?.[0])?.skipContextHeaderSubcommands?.includes(argv._?.[1]) === true;
}

export function contextHeaderSkipCommands(caps = collectCapabilities()) {
  const out = dailyCheckSkipCommands(caps);
  for (const [name, capability] of caps) {
    if (capability.skipContextHeader) out.add(name);
  }
  return out;
}

/**
 * Derive the mutation command-path list (argv._ token arrays) from the
 * capability registry. Each entry is a prefix pattern: an argv._ path that
 * begins with the pattern IS that mutation (trailing positionals like a
 * sys_id don't change intent).
 *
 * A whole-command mutation surface (e.g. `jsn eval`, `jsn rest` — the
 * command itself is the mutation, there is no mutating sub-verb) declares
 * `mutationSubcommands: ['']`.
 *
 * @param {Map<string, object>} [caps] — from collectCapabilities()
 * @returns {Array<string[]>}
 */
export function mutationPaths(caps = collectCapabilities()) {
  const paths = [];
  for (const [name, c] of caps) {
    if (!c.mutationSubcommands) continue;
    for (const sub of c.mutationSubcommands) {
      const parts = sub === '' ? [] : sub.split(' ');
      paths.push([name, ...parts]);
    }
  }
  return paths;
}

/** Test hook: clear the registry between isolated buildCLI() runs. */
export function _resetCapabilities() {
  REGISTRY.clear();
}

// Verb -> operation class. Only verbs that the capability registry already
// declares as mutations can be classified; reads stay null. This is derived
// from the registry, not a second command-name allowlist.
const OPERATION_VERBS = new Map([
  ['create', 'create'], ['add', 'create'], ['upload', 'create'], ['clone', 'create'],
  ['copy', 'create'], ['install', 'create'], ['import', 'create'], ['order', 'create'],
  ['update', 'update'], ['update-many', 'update'], ['edit', 'update'], ['set', 'update'], ['publish', 'update'],
  ['complete', 'update'], ['commit', 'update'], ['preview', 'update'],
  ['parent', 'update'], ['ignore', 'update'], ['reopen', 'update'], ['process', 'update'],
  ['approve', 'update'], ['reject', 'update'], ['submit', 'update'], ['start', 'update'],
  ['stop', 'update'], ['validate', 'update'], ['execute', 'update'], ['activate', 'update'],
  ['deactivate', 'update'], ['add-check', 'update'], ['remove-check', 'update'],
  ['run', 'update'], ['run-suite', 'update'], ['test', 'update'], ['unlock', 'update'],
  ['session-set', 'update'], ['session-reset', 'update'], ['cancel', 'update'],
  ['delete', 'delete'], ['remove', 'delete'], ['delete-many', 'delete'],
]);

/**
 * True when the invocation names a declared mutating subcommand but a flag the
 * registry declares read-only for it, or the absence of every flag it declares
 * as writing, means it performs no writes.
 *
 * This is why the read-only-profile guard, the mutation guard and the
 * preference guard all agree on a preview such as `app deploy --plan`: one
 * declaration, one answer.
 *
 * @param {object} argv — parsed argv with `_`
 * @param {Map<string, object>} [caps]
 * @returns {boolean}
 */
export function writesNothing(argv, caps = collectCapabilities()) {
  const tokens = argv?._ || [];
  const capability = caps.get(tokens[0]);
  const names = sub => (sub === '' ? [] : sub.split(' ')).every((token, index) => tokens[index + 1] === token);
  for (const [sub, flags] of Object.entries(capability?.mutationReadOnlyFlags || {})) {
    if (names(sub) && flags.some(flag => argv[flag] === true)) return true;
  }
  for (const [sub, flags] of Object.entries(capability?.mutationWriteFlags || {})) {
    if (names(sub) && ['force', ...flags].every(flag => argv[flag] === undefined || argv[flag] === false)) return true;
  }
  return false;
}

/**
 * Classify the operation a command performs for the preference guard.
 *
 * Derived from the mutation declarations in this registry:
 *   - a declared mutating subcommand maps its verb to create/update/delete;
 *   - a whole-command mutation (mutationSubcommands: ['']) uses its known
 *     method (`rest --method DELETE`) or is treated as update (`eval`);
 *   - read commands and unclassifiable mixed surfaces (`records bulk`) are null.
 *
 * This is a workflow opinion, not a security boundary: it only knows the
 * operations JSN itself performs.
 *
 * @param {object} argv — parsed argv with `_`
 * @param {Map<string, object>} [caps]
 * @returns {'create'|'update'|'delete'|null}
 */
export function operationOf(argv, caps = collectCapabilities()) {
  const tokens = argv?._ || [];
  if (writesNothing(argv, caps)) return null;
  const capability = caps.get(tokens[0]);
  if (!capability?.mutationSubcommands) return null;
  const sub = capability.mutationSubcommands
    .filter(sub => (sub ? sub.split(' ') : []).every((token, index) => tokens[index + 1] === token))
    .sort((a, b) => b.length - a.length)[0];
  if (sub === undefined) return null;
  const operation = capability.operations?.[sub];
  return typeof operation === 'function' ? operation(argv) : operation ?? null;
}

/** Declared local-only previews bypass instance access, including context headers. */
export function isLocalPreview(argv, caps = collectCapabilities()) {
  return argv.dryRun === true && caps.get(argv._?.[0])?.localPreviewSubcommands?.some(sub => sub.split(' ').every((part, index) => argv._?.[index + 1] === part)) === true;
}

function matchesDeclaredSubcommands(argv, subcommands) {
  if (!Array.isArray(subcommands) || subcommands.length === 0) return false;
  const tokens = argv?._ || [];
  return subcommands.some(sub => {
    const parts = sub === '' ? [] : sub.split(' ');
    return parts.every((part, index) => tokens[index + 1] === part);
  });
}

/**
 * True when the invocation names a declared execution command/subcommand
 * (blocked on AI:W profiles before any transport call).
 */
export function isExecutionCommand(argv, caps = collectCapabilities()) {
  const tokens = argv?._ || [];
  return matchesDeclaredSubcommands(argv, caps.get(tokens[0])?.executionSubcommands);
}

/**
 * True when the invocation names a declared intentional read-only exception
 * (e.g. `domains set` / `session-set` / `session-reset` on read-only profiles).
 */
export function isReadOnlyAllowedCommand(argv, caps = collectCapabilities()) {
  const tokens = argv?._ || [];
  return matchesDeclaredSubcommands(argv, caps.get(tokens[0])?.readOnlyAllowedSubcommands);
}

const isStringArray = v => Array.isArray(v) && v.every(item => typeof item === 'string');
const isStringArrayRecord = v => Boolean(v) && typeof v === 'object' && !Array.isArray(v)
  && Object.values(v).every(isStringArray);

const CAPABILITY_SCHEMA = {
  encodedQuery: v => typeof v === 'boolean',
  executionSubcommands: isStringArray,
  filteredMutationSubcommands: isStringArray,
  forceIsNotYesSubcommands: isStringArray,
  localPreviewSubcommands: isStringArray,
  mcpUnavailable: v => typeof v === 'boolean',
  mcpUnavailableSubcommands: isStringArray,
  mutationContext: v => v === 'operational' || v === 'table' || v === 'customization',
  mutationContextExemptSubcommands: isStringArray,
  mutationContextFlags: isStringArrayRecord,
  mutationContextNamedSetSubcommands: isStringArray,
  mutationContextReadMethods: isStringArray,
  mutationContextReadOnlyFlags: isStringArray,
  mutationContextReadsHint: v => typeof v === 'string',
  mutationReadOnlyFlags: isStringArrayRecord,
  mutationSubcommands: isStringArray,
  mutationWriteFlags: isStringArrayRecord,
  noImpersonateSubcommands: isStringArray,
  noInstance: v => typeof v === 'boolean',
  operations: v => Boolean(v) && typeof v === 'object' && !Array.isArray(v),
  queryTable: v => typeof v === 'string' || typeof v === 'function',
  readOnlyAllowedSubcommands: isStringArray,
  removeRow: v => Boolean(v) && typeof v === 'object' && !Array.isArray(v),
  skipContextHeader: v => typeof v === 'boolean',
  skipContextHeaderSubcommands: isStringArray,
  skipDailyChecks: v => typeof v === 'boolean',
  table: v => typeof v === 'string' || typeof v === 'function',
  transactionScopeOption: v => typeof v === 'string',
};

const SCHEMA_DESCRIPTIONS = {
  encodedQuery: 'a boolean',
  executionSubcommands: 'an array of strings',
  filteredMutationSubcommands: 'an array of strings',
  forceIsNotYesSubcommands: 'an array of strings',
  localPreviewSubcommands: 'an array of strings',
  mcpUnavailable: 'a boolean',
  mcpUnavailableSubcommands: 'an array of strings',
  mutationContext: '"operational", "table", or "customization"',
  mutationContextExemptSubcommands: 'an array of strings',
  mutationContextFlags: 'a map of subcommand -> string[]',
  mutationContextNamedSetSubcommands: 'an array of strings',
  mutationContextReadMethods: 'an array of strings',
  mutationContextReadOnlyFlags: 'an array of strings',
  mutationContextReadsHint: 'a string',
  mutationReadOnlyFlags: 'a map of subcommand -> string[]',
  mutationSubcommands: 'an array of strings',
  mutationWriteFlags: 'a map of subcommand -> string[]',
  noImpersonateSubcommands: 'an array of strings',
  noInstance: 'a boolean',
  operations: 'an object',
  queryTable: 'a string or function',
  readOnlyAllowedSubcommands: 'an array of strings',
  removeRow: 'an object',
  skipContextHeader: 'a boolean',
  skipContextHeaderSubcommands: 'an array of strings',
  skipDailyChecks: 'a boolean',
  table: 'a string or function',
  transactionScopeOption: 'a string',
};

function hasCommandPath(rootNode, pathStr) {
  if (pathStr === '') return true;
  const parts = pathStr.split(' ');
  let current = rootNode;
  for (const part of parts) {
    if (typeof current.build === 'function') current.build();
    const next = (current.children || []).find(
      child => child.name === part || (Array.isArray(child.aliases) && child.aliases.includes(part)),
    );
    if (!next) return false;
    current = next;
  }
  return true;
}

/**
 * Validate the capability registry against the built CLI command tree:
 *  - every registered root command has an explicit capability declaration
 *  - every capability key is known and has the expected type
 *  - every declared mutation, execution, or read-only-allowed subcommand path
 *    exists on its root command in the CLI tree
 *
 * @param {object} cli — from buildCLI()
 * @param {Map<string, object>} [caps]
 * @returns {string[]} list of validation errors (empty when valid)
 */
export function validateCapabilities(cli, caps = collectCapabilities()) {
  const errors = [];
  const rootNodes = new Map();
  for (const child of cli?.root?.children || []) {
    rootNodes.set(child.name, child);
    if (!caps.has(child.name)) {
      errors.push(`missing capability declaration for registered root command "${child.name}"`);
    }
  }

  for (const [name, cap] of caps) {
    if (!cap || typeof cap !== 'object' || Array.isArray(cap)) {
      errors.push(`${name}: capability declaration must be an object`);
      continue;
    }
    for (const [key, value] of Object.entries(cap)) {
      const check = CAPABILITY_SCHEMA[key];
      if (!check) {
        errors.push(`${name}: unknown capability key "${key}"`);
        continue;
      }
      if (!check(value)) {
        errors.push(`${name}: capability "${key}" must be ${SCHEMA_DESCRIPTIONS[key]}`);
      }
    }
    const rootNode = rootNodes.get(name);
    if (!rootNode) continue;
    for (const field of ['mutationSubcommands', 'executionSubcommands', 'readOnlyAllowedSubcommands', 'mcpUnavailableSubcommands']) {
      if (!isStringArray(cap[field])) continue;
      for (const sub of cap[field]) {
        if (!hasCommandPath(rootNode, sub)) {
          errors.push(`${name}: ${field} declares unknown subcommand path "${sub}"`);
        }
      }
    }
  }
  return errors;
}
