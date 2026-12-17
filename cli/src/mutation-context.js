// Capture-context approval is independent of delete confirmation preferences.
import process from 'node:process';
import { collectCapabilities } from './capabilities.js';
import { isMutationCommand } from './mutations.js';
import { assertSafeExactMatch, canUsePicker, getStringField, quoteShellArg } from './helpers.js';
import { confirm } from './prompts.js';
import { AppError, CodeConfirmationRequired, errUsage, errUsageHint, unknownTableHint } from './errors.js';
import { CONTEXT_HINT, contextFailure, exactContextRecord, intendedContext, readWriteContext, sendRead } from './intended-context.js';
import { requestSessionPicker, refreshSharedSession } from './context.js';

export function needsMutationContext(argv) {
  if (!isMutationCommand(argv)) return false;
  const caps = collectCapabilities().get(argv._?.[0]) || {};
  if (caps.mutationContext === 'operational') return false;
  if (caps.mutationContextReadMethods?.includes(String(argv.method || 'GET').toUpperCase())) return false;
  // A declared read-only flag turns the invocation into a non-writing one
  // (e.g. `eval --sandbox` evaluates a single expression and writes nothing),
  // so there is no customization to capture and no context to verify.
  if (caps.mutationContextReadOnlyFlags?.some(flag => argv[flag] === true)) return false;
  return !caps.mutationContextExemptSubcommands?.some(sub =>
    sub.split(' ').every((part, index) => argv._?.[index + 1] === part));
}

// Table ancestry, not a command-name heuristic, decides generic record writes.
const TABLE_CLASSIFY_ATTEMPTS = 3;
const TABLE_CLASSIFY_DELAY_MS = 100;
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

async function classifyTable(sdk, table) {
  const seen = new Set();
  let row = await exactContextRecord(sdk, 'sys_db_object', 'name', table, () => errUsageHint(`No table named ${table} is readable on this instance.`, unknownTableHint(table)));
  for (let depth = 0; depth < 32; depth++) {
    const name = row.name?.value ?? row.name;
    if (!name || seen.has(name)) throw contextFailure('Table ancestry is incomplete or cyclic.');
    if (name === 'sys_metadata') return true;
    seen.add(name);
    if (!Object.hasOwn(row, 'super_class')) throw contextFailure('Table ancestry is unreadable.');
    const parent = row.super_class?.value ?? row.super_class;
    if (!parent) return false;
    row = await sdk.get('sys_db_object', parent);
    if (!row) throw contextFailure('Table ancestry is unreadable.');
  }
  throw contextFailure('Table ancestry exceeds the verification bound.');
}

async function isCustomizationTable(sdk, table) {
  if (!table) throw contextFailure('Cannot classify a write without its table.');
  let refreshed = false;
  for (let attempt = 1; attempt <= TABLE_CLASSIFY_ATTEMPTS; attempt++) {
    try {
      return await classifyTable(sdk, table);
    } catch (error) {
      if (attempt === TABLE_CLASSIFY_ATTEMPTS || refreshed) throw error;
      // An unreadable ancestry on a shared cached session can be a transient
      // race; without a cached session to abandon the classification is final.
      refreshed = await refreshSharedSession(sdk);
      if (!refreshed) throw error;
      await wait(TABLE_CLASSIFY_DELAY_MS);
    }
  }
}

export async function writesCustomization(sdk, argv) {
  if (!needsMutationContext(argv)) return false;
  const caps = collectCapabilities().get(argv._?.[0]) || {};
  return caps.mutationContext !== 'table' || isCustomizationTable(sdk, caps.table || argv.table);
}

// Refusal aid only: names the selection a retry would have to match, never adopts it.
// One bounded read; anything but one complete row keeps the generic hint. Flags are
// offered only when no intent was given and the set could take the write unapproved.
async function missingIntentHint(sdk, expected) {
  try {
    const rows = await sdk.listStrict('sys_update_set', new URLSearchParams({
      sysparm_query: "sys_id=javascript:gs.getPreference('sys_update_set')", sysparm_limit: '2',
      sysparm_fields: 'name,state,application.scope', sysparm_display_value: 'false',
    }), { readOnly: true, timeout: 10000 });
    const [name, state, scope] = rows.length === 1 ? ['name', 'state', 'application.scope'].map(field => getStringField(rows[0], field)) : [];
    if (!name || !scope) return CONTEXT_HINT;
    const selection = `Current selection: scope ${scope}, update set "${name}"`;
    if (!['in progress', 'in_progress'].includes(state?.toLowerCase())) return `${selection} (${state || 'unknown state'}), which cannot capture a write. ${CONTEXT_HINT}`;
    if (scope.toLowerCase() === 'global' && name.toLowerCase() === 'default') return `${selection}, which needs approval for each write. ${CONTEXT_HINT}`;
    if (expected.scope || expected.update_set) return `${selection}. ${CONTEXT_HINT}`;
    return `${selection}. If the task intends that selection, rerun with --expect-scope ${quoteShellArg(scope)} --expect-update-set ${quoteShellArg(name)}. ${CONTEXT_HINT}`;
  } catch { return CONTEXT_HINT; }
}

// The selection checks every customization write runs; updatesets current reports them without writing.
export function selectionProblems(context) {
  return [
    context.application_id !== context.update_set.application_id && 'Selected scope and update set belong to different applications.',
    !['in progress', 'in_progress'].includes(context.update_set.state.toLowerCase()) && 'Selected capture update set is not in progress.',
  ].filter(Boolean);
}
export const needsApproval = context => context.scope.toLowerCase() === 'global' && context.update_set.name.toLowerCase() === 'default';

// Header application is not an established effective-domain provider contract.
function refuseDomain(app, expected) {
  if (expected.domain !== undefined || app.session?.domain || app.session?.profile?.domain_separation || app.sdk.domain) {
    throw contextFailure('Effective domain cannot be proven for customization writes. X-Now-Domain propagation does not verify domain selection; domain-scoped writes are not supported by this guard.');
  }
}

const NAMED_SET_HINT = 'For this command --expect-scope and --expect-update-set name the update set it acts on and that set\'s application, from the task; the current selection does not need to match. --force never overrides missing or mismatched intent.';

/**
 * A write to the update set record a command names (completing it) is not
 * captured in any set, so the current selection is not where it lands. The
 * task's intent is checked against the named set instead: same intent rule,
 * same domain refusal, other target. A Default set is refused by the command.
 */
async function guardNamedUpdateSet(app, argv, expected, interactive, ask) {
  const name = String(argv.name);
  if (!interactive && (!expected.scope || !expected.update_set)) throw contextFailure('Noninteractive customization writes require intended scope and update set.', NAMED_SET_HINT);
  refuseDomain(app, expected);
  if (!name.trim()) throw errUsage('Update set name must not be empty');
  assertSafeExactMatch(name);
  const fail = message => contextFailure(message, NAMED_SET_HINT);
  const sentScope = expected.scope !== undefined && sendRead(() => exactContextRecord(app.sdk, 'sys_scope', 'scope', expected.scope));
  const sentSet = expected.update_set !== undefined && sendRead(() => exactContextRecord(app.sdk, 'sys_update_set', 'name', expected.update_set));
  const rows = await app.sdk.list('sys_update_set', new URLSearchParams({
    sysparm_query: `name=${name}`, sysparm_limit: '2', sysparm_display_value: 'all', sysparm_fields: 'sys_id,name,state,application',
  }));
  if (!rows.length) throw errUsage(`Update set not found: ${name}`);
  if (rows.length > 1) throw errUsage(`Multiple update sets named "${name}". Select the intended set with "jsn updatesets set", then run "jsn ${argv._.join(' ')}" without a name.`);
  const raw = (row, key) => row?.[key]?.value ?? row?.[key];
  const target = { sys_id: raw(rows[0], 'sys_id'), name: getStringField(rows[0], 'name'), state: getStringField(rows[0], 'state'), application_id: raw(rows[0], 'application') };
  if (!target.sys_id || !target.application_id) throw fail(`Update set "${name}" came back without its sys_id or application, so it is unreadable.`);
  const scope = sentScope && await sentScope;
  if (scope && raw(scope, 'sys_id') !== target.application_id) throw fail(`Intended scope does not match the application of "${name}", the update set being completed.`);
  if (sentSet && raw(await sentSet, 'sys_id') !== target.sys_id) throw fail(`Intended update set does not match "${name}", the update set being completed.`);
  const context = { scope: scope ? getStringField(scope, 'scope') : undefined, application_id: target.application_id, update_set: target, source: 'named_update_set', verified: true, expected, diagnostics: [], approval_required: false, approved: false };
  if (interactive && (!expected.scope || !expected.update_set)) {
    if (!await ask({ message: `Confirm the update set this command acts on: ${target.name} (${target.sys_id})?`, default: false })) throw fail('Update set was not confirmed.');
    context.approved = true;
  }
  return context;
}

export async function guardMutationContext(app, argv, { ask = confirm, rawArgs = process.argv.slice(2) } = {}) {
  if (!app.sdk || !await writesCustomization(app.sdk, argv)) return null;
  const caps = collectCapabilities().get(argv._?.[0]) || {};
  const expected = intendedContext(app, argv);
  const interactive = canUsePicker(app, argv);
  if (argv.name !== undefined && caps.mutationContextNamedSetSubcommands?.includes(argv._?.[1])) return guardNamedUpdateSet(app, argv, expected, interactive, ask);
  // A command often run only to read (a script) says where the reads are before the hint says how to go ahead as a write.
  if (!interactive && (!expected.scope || !expected.update_set)) throw contextFailure('Noninteractive customization writes require intended scope and update set.', [caps.mutationContextReadsHint, await missingIntentHint(app.sdk, expected)].filter(Boolean).join(' '));
  refuseDomain(app, expected);
  const transactionScope = caps.transactionScopeOption ? argv[caps.transactionScopeOption] : undefined;
  const sentScope = expected.scope !== undefined && sendRead(() => exactContextRecord(app.sdk, 'sys_scope', 'scope', expected.scope));
  const sentTransactionScope = transactionScope !== undefined && sendRead(() => exactContextRecord(app.sdk, 'sys_scope', 'scope', transactionScope));
  const sentSet = expected.update_set !== undefined && sendRead(() => exactContextRecord(app.sdk, 'sys_update_set', 'name', expected.update_set));
  const sentPickers = ['application', 'updateset'].map(picker => sendRead(() => requestSessionPicker(app.sdk, picker)));
  let context;
  try { context = await readWriteContext(app.sdk); }
  catch (error) {
    // A structured failure already explains which selection is missing and
    // which command fixes it. Prefixing it with "Cannot verify capture
    // context" buried that remediation and replaced it with the generic
    // --expect-* hint, which cannot create a selection.
    if (error?.hint) throw error;
    throw contextFailure(`Cannot verify capture context: ${error.message}`);
  }
  // SN_USERNAME/SN_PASSWORD sign in as their own user even when the profile names another.
  const signedIn = app.session?.username && app.auth.signInUsername();
  if (signedIn && context.user.user_name !== signedIn) throw contextFailure('Current user differs from the user the selected credentials sign in as.');
  const fail = message => { const error = contextFailure(message); error.context = context; throw error; };
  const [problem] = selectionProblems(context);
  if (problem) fail(problem);
  if (sentScope) {
    const scope = await sentScope;
    if ((scope.sys_id?.value ?? scope.sys_id) !== context.application_id) fail('Intended scope does not match fresh selected scope.');
  }
  if (sentTransactionScope) {
    const scope = await sentTransactionScope;
    if ((scope.sys_id?.value ?? scope.sys_id) !== context.application_id) fail('Command transaction scope differs from verified intended scope.');
  }
  if (sentSet) {
    const set = await sentSet;
    if ((set.sys_id?.value ?? set.sys_id) !== context.update_set.sys_id) fail('Intended update set does not match fresh selected update set.');
  }
  // Never align/switch a session implicitly. Persisted and effective selections
  // are independent evidence; both must agree before customization can proceed.
  const [scopeResponse, setResponse] = await Promise.all(sentPickers);
  if (scopeResponse?.result?.current !== context.application_id || setResponse?.result?.current?.sysId !== context.update_set.sys_id) fail('Effective session context is unknown or differs from the selected preferences. No context was switched.');
  context.verified = true;
  if (caps.mutationContext === 'table') context.table = caps.table || argv.table;
  context.source = 'fresh_preferences_and_session';
  context.expected = expected;
  context.diagnostics = [];
  context.approval_required = needsApproval(context);
  context.approved = false;
  if (interactive && (!expected.scope || !expected.update_set) && !context.approval_required) {
    if (!await ask({ message: `Confirm customization in scope ${context.scope}; update set ${context.update_set.name} (${context.update_set.sys_id})?`, default: false })) fail('Customization context was not confirmed.');
    context.approved = true;
  }
  if (context.approval_required) {
    context.diagnostics.push({ code: 'global_default_update_set', severity: 'warning', message: 'Global + Default requires approval for this exact operation.' });
    if (argv.force) context.approved = true;
    else if (interactive) context.approved = await ask({ message: `Scope: Global; update set: Default. Approve this exact mutation: ${['jsn', ...rawArgs].map(quoteShellArg).join(' ')}?`, default: false });
    if (!context.approved) {
      const error = new AppError(CodeConfirmationRequired, 'Mutation in Global scope + Default update set requires explicit approval.', 'Select a dedicated set or obtain user approval for this exact operation, then rerun with --force and explicit expectations.');
      error.context = context; throw error;
    }
  }
  if (interactive) process.stderr.write(`Mutation context: scope ${context.scope}; update set ${context.update_set.name} (${context.update_set.sys_id}); user ${context.user.user_name}.\n`);
  return context;
}
