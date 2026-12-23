// Capture-context approval is independent of delete confirmation preferences.
import process from 'node:process';
import { collectCapabilities } from './capabilities.js';
import { isMutationCommand } from './mutations.js';
import { getActiveProfile } from './config.js';
import { assertSafeExactMatch, buildRerunCommand, canUsePicker, getStringField, isConfirmed, isGeneratedDescription, quoteShellArg } from './helpers.js';
import { confirm } from './prompts.js';
import { AppError, CodeConfirmationRequired, approvable, errUsage, errUsageHint, unknownTableHint } from './errors.js';
import { CONTEXT_HINT, contextFailure, exactContextRecord, intendedContext, readWriteContext, sendRead } from './intended-context.js';
import { mcpContextApproved } from './mcp/pin.js';
import { ensureCurrentUpdateSet, requestSessionPicker, refreshSharedSession, setCurrentApplication } from './context.js';

const raw = (row, key) => row?.[key]?.value ?? row?.[key];

export function needsMutationContext(argv) {
  if (!isMutationCommand(argv)) return false;
  const caps = collectCapabilities().get(argv._?.[0]) || {};
  if (caps.mutationContext === 'operational') return false;
  if (caps.mutationContextReadMethods?.includes(String(argv.method || 'GET').toUpperCase())) return false;
  // A declared read-only flag turns the invocation into a non-writing one
  // (e.g. `eval --sandbox` evaluates a single expression and writes nothing),
  // so there is no customization to capture and no context to verify.
  if (caps.mutationContextReadOnlyFlags?.some(flag => argv[flag] === true)) return false;
  const named = sub => sub.split(' ').every((part, index) => argv._?.[index + 1] === part);
  if (!caps.mutationContextExemptSubcommands?.some(named)) return true;
  return Object.entries(caps.mutationContextFlags || {}).some(([sub, flags]) => named(sub) && flags.some(flag => argv[flag] !== undefined));
}

// Table ancestry, not a command-name heuristic, decides generic record writes.
const TABLE_CLASSIFY_ATTEMPTS = 3;
const TABLE_CLASSIFY_DELAY_MS = 100;
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

async function classifyTable(sdk, table) {
  const seen = new Set();
  let row = await exactContextRecord(sdk, 'sys_db_object', 'name', table, { onMissing: () => errUsageHint(`No table named ${table} is readable on this instance.`, unknownTableHint(table)) });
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

// The table a write lands in: declared, declared per subcommand, or the --table given.
const contextTable = (caps, argv) => (typeof caps.table === 'function' ? caps.table(argv) : caps.table) || argv.table;

export async function writesCustomization(sdk, argv) {
  if (!needsMutationContext(argv)) return false;
  const caps = collectCapabilities().get(argv._?.[0]) || {};
  return caps.mutationContext !== 'table' || isCustomizationTable(sdk, contextTable(caps, argv));
}

/**
 * --force confirms whatever --yes confirms, so a command that previews until
 * --yes writes with either. Two exceptions keep it apart: in Global + Default
 * it approves the capture, so a command that previews still previews until its
 * own --yes (one that asks first takes it for both, as it always has), and a
 * command that gives --force another job (Force Kill) declares so.
 */
export function forceConfirms(argv, context) {
  if (argv.force !== true || context?.approval_required) return;
  const separate = collectCapabilities().get(argv._?.[0])?.forceIsNotYesSubcommands;
  if (!separate?.includes(argv._?.[1])) argv.yes = true;
}

// The command as given with flags added, or '' when adding them would not give a command to paste: after `--` a flag is
// an argument, a long payload would bury the refusal, and a secret given as a value would reach logs. Through MCP the
// person approves in the client instead.
export function commandWith(argv, tokens, options) {
  if (!argv._rawArgs || argv._rawArgs.includes('--') || process.env.JSN_MCP_PIN) return '';
  if (argv._rawArgs.some(token => /passw|pwd|passphrase|secret|token|credential|private.?key|api.?key/i.test(token))) return '';
  const command = [buildRerunCommand(argv, options), ...tokens.map(quoteShellArg)].join(' ');
  return command.length <= 600 ? command : '';
}

/**
 * What else an unattended run of this command lacks, so one refusal reports it
 * all: flags the command needs when nobody can answer, its own confirmation,
 * and the whole command with the intent it was offered.
 */
function alsoMissing(app, argv, { intent, asks = argv._asks?.confirms } = {}) {
  const flags = argv._asks?.unattendedFlags?.(argv) || [];
  if (typeof asks === 'function') asks = asks(argv);
  if (isConfirmed(argv) || argv.dryRun === true || process.env.JSN_MCP_PIN || getActiveProfile(app.config)?.skip_confirmations === true) asks = false;
  const needs = flags.length ? ` This command also needs ${flags.map(tokens => tokens.join(' ')).join(' and ')}.` : '';
  const confirmation = !asks ? '' : asks === true ? ' It also asks for confirmation: add --yes once your user approves.' : ` It also asks for confirmation ${asks}: add --yes once your user approves.`;
  const command = intent ? commandWith(argv, [...intent, ...flags.flat(), ...(asks === true ? ['--yes'] : [])], { keepForce: true }) : '';
  return `${needs}${confirmation}${command ? `\nThe whole command${asks === true ? ', for your user to approve' : ''}:\n  ${command}` : ''}`;
}

// Refusal aid only: names the selection a retry would have to match, never adopts it.
// One bounded read; anything but one complete row keeps the generic hint. Flags are
// offered only when no intent was given and the set could take the write unapproved.
async function missingIntentHint(app, argv, expected) {
  const { sdk } = app, rest = alsoMissing(app, argv);
  try {
    const rows = await sdk.listStrict('sys_update_set', new URLSearchParams({
      sysparm_query: "sys_id=javascript:gs.getPreference('sys_update_set')", sysparm_limit: '2',
      sysparm_fields: 'name,state,application.scope', sysparm_display_value: 'false',
    }), { readOnly: true, timeout: 10000 });
    const [name, state, scope] = rows.length === 1 ? ['name', 'state', 'application.scope'].map(field => getStringField(rows[0], field)) : [];
    if (!name || !scope) return CONTEXT_HINT + rest;
    const selection = `Current selection: scope ${scope}, update set "${name}"`;
    if (!['in progress', 'in_progress'].includes(state?.toLowerCase())) return `${selection} (${state || 'unknown state'}), which cannot capture a write. ${CONTEXT_HINT}${rest}`;
    if (scope.toLowerCase() === 'global' && name.toLowerCase() === 'default') return `${selection}, which needs approval for each write. ${CONTEXT_HINT}${rest}`;
    if (expected.scope || expected.update_set) return `${selection}. ${CONTEXT_HINT}${rest}`;
    const intent = ['--expect-scope', scope, '--expect-update-set', name];
    return `${selection}. If the task intends that selection, rerun with ${intent.map(quoteShellArg).join(' ')}. ${CONTEXT_HINT}${alsoMissing(app, argv, { intent })}`;
  } catch { return CONTEXT_HINT + rest; }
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

// Refusal aid only, like missingIntentHint: the command already names its set, so one bounded read gives that set's
// scope, and whether adding to its Description will ask. Intent the caller did give is never replaced.
async function missingNamedIntentHint(app, argv, expected) {
  try {
    assertSafeExactMatch(argv.name);
    const rows = await app.sdk.listStrict('sys_update_set', new URLSearchParams({
      sysparm_query: `name=${argv.name}`, sysparm_limit: '2', sysparm_fields: 'name,description,application.scope', sysparm_display_value: 'false',
    }), { readOnly: true, timeout: 10000 });
    const [name, description, scope] = rows.length === 1 ? ['name', 'description', 'application.scope'].map(field => getStringField(rows[0], field)) : [];
    if (!name || !scope || expected.scope || expected.update_set) return NAMED_SET_HINT + alsoMissing(app, argv);
    const intent = ['--expect-scope', scope, '--expect-update-set', name];
    return `"${name}" belongs to scope ${scope}. If that is the set the task means, rerun with ${intent.map(quoteShellArg).join(' ')}. ${NAMED_SET_HINT}${alsoMissing(app, argv, { intent, asks: !isGeneratedDescription(name, description) })}`;
  } catch { return NAMED_SET_HINT + alsoMissing(app, argv); }
}

/**
 * A write to the update set record a command names (completing it) is not
 * captured in any set, so the current selection is not where it lands. The
 * task's intent is checked against the named set instead: same intent rule,
 * same domain refusal, other target. A Default set is refused by the command.
 */
async function guardNamedUpdateSet(app, argv, expected, interactive, ask) {
  const name = String(argv.name);
  if (!interactive && (!expected.scope || !expected.update_set)) throw contextFailure('Noninteractive customization writes require intended scope and update set.', await missingNamedIntentHint(app, argv, expected));
  refuseDomain(app, expected);
  if (!name.trim()) throw errUsage('Update set name must not be empty');
  assertSafeExactMatch(name);
  const fail = message => contextFailure(message, NAMED_SET_HINT);
  const sentScope = expected.scope !== undefined && sendRead(() => exactContextRecord(app.sdk, 'sys_scope', 'scope', expected.scope));
  const sentSet = expected.update_set !== undefined && sendRead(() => exactContextRecord(app.sdk, 'sys_update_set', 'name', expected.update_set, { scope: sentScope }));
  const rows = await app.sdk.list('sys_update_set', new URLSearchParams({
    sysparm_query: `name=${name}`, sysparm_limit: '2', sysparm_display_value: 'all', sysparm_fields: 'sys_id,name,state,application',
  }));
  if (!rows.length) throw errUsage(`Update set not found: ${name}`);
  if (rows.length > 1) throw errUsage(`Multiple update sets named "${name}". Select the intended set with "jsn updatesets set", then run "jsn ${argv._.join(' ')}" without a name.`);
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
  if (!interactive && (!expected.scope || !expected.update_set)) throw contextFailure('Noninteractive customization writes require intended scope and update set.', [caps.mutationContextReadsHint, await missingIntentHint(app, argv, expected)].filter(Boolean).join(' '));
  refuseDomain(app, expected);
  const transactionScope = caps.transactionScopeOption ? argv[caps.transactionScopeOption] : undefined;
  const sentScope = expected.scope !== undefined && sendRead(() => exactContextRecord(app.sdk, 'sys_scope', 'scope', expected.scope));
  const sentTransactionScope = transactionScope !== undefined && sendRead(() => exactContextRecord(app.sdk, 'sys_scope', 'scope', transactionScope));
  const sentSet = expected.update_set !== undefined && sendRead(() => exactContextRecord(app.sdk, 'sys_update_set', 'name', expected.update_set, { scope: sentScope }));
  const sent = { sentScope, sentTransactionScope, sentSet };
  let context, selected;
  try { context = await verifySelection(app, sent); }
  catch (error) {
    // Only a readable selection that is not the named pair is replaced; an unreadable one refuses as before.
    if (!error.selectionDiffers || !expected.scope || !expected.update_set) throw error;
    selected = await selectNamedPair(app, error, sent);
    try { context = await verifySelection(app, sent, true); }
    catch (failure) { failure.message = `${failure.message} Scope ${selected.scope} and update set "${selected.update_set.name}" were selected first and stay selected; nothing was written.`; throw failure; }
    (app.output?.errorWriter ?? process.stderr).write(`${selected.message}\n`);
  }
  const fail = message => { const error = contextFailure(message); error.context = context; throw error; };
  context.verified = true;
  if (caps.mutationContext === 'table') context.table = contextTable(caps, argv);
  context.source = 'fresh_preferences_and_session';
  context.expected = expected;
  context.diagnostics = selected ? [selected] : [];
  context.approval_required = needsApproval(context);
  context.approved = false;
  if (interactive && (!expected.scope || !expected.update_set) && !context.approval_required) {
    if (!await ask({ message: `Confirm customization in scope ${context.scope}; update set ${context.update_set.name} (${context.update_set.sys_id})?`, default: false })) fail('Customization context was not confirmed.');
    context.approved = true;
  }
  if (context.approval_required) {
    context.diagnostics.push({ code: 'global_default_update_set', severity: 'warning', message: 'Global + Default requires approval for this exact operation.' });
    if (argv.force || mcpContextApproved()) context.approved = true;
    else if (interactive) context.approved = await ask({ message: `Scope: Global; update set: Default. Approve this exact mutation: ${['jsn', ...rawArgs].map(quoteShellArg).join(' ')}?`, default: false });
    if (!context.approved) {
      const rerun = commandWith(argv, ['--force']);
      const error = approvable(new AppError(CodeConfirmationRequired, 'Mutation in Global scope + Default update set requires explicit approval.', `Select a dedicated set or obtain user approval for this exact operation, then rerun with --force and explicit expectations (--yes does not approve this).${rerun ? `\n  ${rerun}` : ''}`), 'context');
      error.context = context; throw error;
    }
  }
  if (interactive) process.stderr.write(`Mutation context: scope ${context.scope}; update set ${context.update_set.name} (${context.update_set.sys_id}); user ${context.user.user_name}.\n`);
  return context;
}

/**
 * Fresh preferences and both session pickers must agree with each other and
 * with the intent. A selection that differs while both pickers are readable is
 * marked selectionDiffers, the one failure selecting the named pair can fix,
 * and carries the set the session captures into now.
 */
async function verifySelection(app, { sentScope, sentTransactionScope, sentSet }, switched = false) {
  const sentPickers = ['application', 'updateset'].map(picker => sendRead(() => requestSessionPicker(app.sdk, picker)));
  const effective = Promise.allSettled(sentPickers).then(results => results.map(result => result.value?.result?.current));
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
  const fail = async (message, differs = false) => {
    const error = contextFailure(message); error.context = context;
    const [application, set] = differs ? await effective : [];
    if (application && set?.sysId) Object.assign(error, { selectionDiffers: true, effectiveSet: set });
    throw error;
  };
  const [problem] = selectionProblems(context);
  if (problem) await fail(problem, true);
  if (sentScope && raw(await sentScope, 'sys_id') !== context.application_id) await fail('Intended scope does not match fresh selected scope.', true);
  if (sentTransactionScope && raw(await sentTransactionScope, 'sys_id') !== context.application_id) await fail('Command transaction scope differs from verified intended scope.');
  if (sentSet && raw(await sentSet, 'sys_id') !== context.update_set.sys_id) await fail('Intended update set does not match fresh selected update set.', true);
  // Persisted and effective selections are independent evidence; both must agree before customization can proceed.
  const [application, set] = (await Promise.all(sentPickers)).map(response => response?.result?.current);
  if (application !== context.application_id || set?.sysId !== context.update_set.sys_id) {
    await fail(`Effective session context is unknown or differs from the selected preferences.${switched ? '' : ' No context was switched.'}`, true);
  }
  return context;
}

/**
 * Select the pair --expect-scope and --expect-update-set name, the way
 * updatesets set does: scope first, since selecting it can reset the capture
 * set, then the set unless the scope brought it back. Whatever would refuse
 * the write once the pair is selected refuses it here, before anything is
 * switched. The pair stays selected: the next write naming it needs no switch.
 * The set selected before is the one the session captured into, from its picker.
 */
async function selectNamedPair(app, { context: current, effectiveSet }, { sentScope, sentTransactionScope, sentSet }) {
  const [scope, set] = await Promise.all([sentScope, sentSet]);
  const pair = { scope: raw(scope, 'scope'), scopeId: raw(scope, 'sys_id'), name: raw(set, 'name'), setId: raw(set, 'sys_id'), state: raw(set, 'state') };
  if (raw(set, 'application') !== pair.scopeId) throw await differentApplications(app.sdk, pair, set);
  if (!['in progress', 'in_progress'].includes(String(pair.state).toLowerCase())) throw contextFailure(`Intended update set "${pair.name}" is ${pair.state || 'in an unknown state'}, not in progress, so it cannot capture this write and was not selected.`);
  if (needsApproval({ scope: pair.scope, update_set: { name: pair.name } })) throw contextFailure('Intended Global + Default needs approval for each write, so it is never selected for one. Select it with jsn updatesets set, then rerun with --force once the write is approved.');
  if (sentTransactionScope && raw(await sentTransactionScope, 'sys_id') !== pair.scopeId) throw contextFailure('Command transaction scope differs from verified intended scope.');
  // The session can already capture into this set while the saved preference names another: then no other set was in use before.
  const previous = effectiveSet.sysId !== pair.setId && { name: getStringField(await app.sdk.get('sys_update_set', effectiveSet.sysId).catch(() => null), 'name') || effectiveSet.name || effectiveSet.sysId, sys_id: effectiveSet.sysId };
  try {
    await setCurrentApplication(app.sdk, current.user.sys_id, pair.scopeId);
    await ensureCurrentUpdateSet(app.sdk, current.user.sys_id, pair.setId);
  } catch (error) {
    throw contextFailure(`Could not select scope ${pair.scope} and update set "${pair.name}" for this write: ${error.message}`, 'Nothing was written, but the selection may have changed: check it with jsn updatesets current, then select the pair with jsn updatesets set and retry.');
  }
  const switchBack = previous && `jsn updatesets set ${previous.sys_id}`;
  const message = `Selected scope ${pair.scope} and update set "${pair.name}" for this write, the pair its intent names. They stay selected${previous ? `; "${previous.name}" was selected before (${switchBack} selects it again)` : ''}.`;
  return { code: 'selection_switched', severity: 'info', message, scope: pair.scope, update_set: { name: pair.name, sys_id: pair.setId }, ...(previous ? { previous_update_set: previous, switch_back: switchBack } : {}) };
}

// Failure path only. The hint offers the set's own application first, since the task may have named the set. Bounded reads
// name an application scope's own in-progress sets; Global's are other people's work, so none are offered for it.
async function differentApplications(sdk, pair, set) {
  const ownerId = raw(set, 'application');
  const [owner, rows] = await Promise.all([ownerId ? sdk.get('sys_scope', ownerId).catch(() => null) : null, pair.scopeId === 'global' ? undefined : sdk.list('sys_update_set', new URLSearchParams({
    sysparm_query: `application=${pair.scopeId}^state=in progress^ORDERBYname`, sysparm_limit: '4', sysparm_fields: 'sys_id,name', sysparm_display_value: 'false',
  })).catch(() => null)]);
  const ownerScope = getStringField(owner, 'scope') || ownerId;
  const named = rows?.slice(0, 3).map(row => `"${getStringField(row, 'name')}" (${raw(row, 'sys_id')})`).join(', ');
  const own = named ? `A write in ${pair.scope} is captured in an update set of that application, such as ${named}.`
    : rows ? `${pair.scope} has no in-progress update set; make one with jsn updatesets create --scope ${pair.scope} --name "<name>".` : '';
  return contextFailure(`Intended scope ${pair.scope} and update set "${pair.name}" belong to different applications: "${pair.name}" belongs to ${getStringField(owner, 'name') || getStringField(set, 'application') || 'another application'}. ${own}`.trim(),
    `Rerun with ${ownerScope ? `--expect-scope ${ownerScope} to keep "${pair.name}", or with ` : ''}--expect-update-set naming an in-progress update set of ${pair.scope}, whichever the task names; nothing was selected or written. --force never overrides missing or mismatched intent.`);
}
