// Shared helper utilities

import fs from 'node:fs';
import readline from 'node:readline';
import { paginatedSearch } from './paginated-search.js';
import { isTTY, FormatAuto } from './output.js';
import { getActiveProfile } from './config.js';
import { AppError, CodeConfirmationRequired, approvable, errConfirmationRequired, isTerminalAuthError } from './errors.js';
import { readTableMetadata, resolveField } from './query-metadata.js';
import { isMaskedCell, isPasswordField, maskPasswords, passwordStored } from './password-mask.js';
import { HTML_PERSISTED_TYPES, normalizePersistedHtml } from './html-persisted.js';

// Journal fields the platform writes that are useful to read back by name.
export const JOURNAL_ELEMENTS = ['comments', 'work_notes'];

/**
 * Detect whether a human is actually available to answer interactive
 * prompts. Agent tooling (VSCode Copilot, Claude Code, Cursor, etc.)
 * allocates a PTY for subprocesses, so isTTY() returns true even though
 * no one will ever type a response. Those environments set signals that
 * let us fall back to non-interactive behavior instead of hanging:
 *
 *   - JSN_NO_PROMPTS=1        (explicit opt-out, documented for agents)
 *   - CI / NONINTERACTIVE / GITHUB_ACTIONS
 *   - CLAUDE_CODE / COPILOT_* / CURSOR_* agent markers
 *   - TERM=dumb
 *
 * @returns {boolean} true when a human can answer a prompt
 */
export function canPrompt() {
  if (process.env.JSN_NO_PROMPTS === '1') return false;
  if (process.env.CI === 'true' || process.env.CI === '1') return false;
  if (process.env.NONINTERACTIVE === 'true' || process.env.NONINTERACTIVE === '1') return false;
  if (process.env.GITHUB_ACTIONS === 'true') return false;
  if (process.env.TERM === 'dumb') return false;
  const agentMarkers = ['CLAUDE_CODE', 'COPILOT_AGENT', 'VSCODE_AGENT', 'CURSOR_AGENT', 'CODEX_AGENT', 'GITHUB_COPILOT_AGENT'];
  if (agentMarkers.some((m) => process.env[m] === 'true' || process.env[m] === '1')) return false;
  return isTTY(process.stdout) && isTTY(process.stdin);
}

/**
 * True when an interactive picker may be opened for THIS invocation.
 *
 * canPrompt() alone answers "is a human reachable" — it does not know that
 * the caller asked for machine output (`--json`, `--quiet`, `--csv`, …) or
 * a one-shot extraction (`--get`). Opening a picker in either case blocks a
 * script and corrupts the requested output shape, so every picker gate
 * routes through here.
 *
 * @param {object} app — app instance (uses app.output when present)
 * @param {object} [argv] — parsed args (checks argv.get)
 * @returns {boolean} true when a picker may be shown
 */
export function canUsePicker(app, argv = {}) {
  if (argv && argv.get) return false;
  if (!canPrompt()) return false;
  const writer = app?.output;
  if (!writer) return true; // no output controller (unit-test app) — canPrompt decided
  const format = typeof writer.getFormat === 'function' ? writer.getFormat() : undefined;
  if (!format) return true;
  return format === FormatAuto;
}

/**
 * Render a parent command's subcommand list for its default handler.
 *
 * Returned through the `_formatted` side channel so a terminal prints the list
 * while `--json`/`--quiet` keep the structured envelope. A parent command that
 * only sets a summary leaves terminal users with no way to discover children.
 */
export function formatCommandList({ title, commands, footer }) {
  const width = Math.max(...commands.map(command => command.name.length));
  const lines = [title, '', 'Available subcommands:'];
  for (const command of commands) lines.push(`  ${command.name.padEnd(width)}  ${command.description}`);
  if (footer) lines.push('', footer);
  return `${lines.join('\n')}\n`;
}

/**
 * Quote one argv token so the emitted confirmation hint is copy-pasteable
 * in a POSIX shell. Boring tokens stay bare; anything containing spaces,
 * quotes, `$`, `;`, `&`, `*` … gets single-quoted with embedded quotes
 * escaped. `^ = < > ~ ! ,` are ServiceNow query characters — common in
 * encoded queries — and are shell-safe bare, so they stay bare.
 *
 * @param {*} value — token
 * @returns {string} shell-safe token
 */
export function quoteShellArg(value) {
  const s = value == null ? '' : String(value);
  if (s === '') return "''";
  if (/^[A-Za-z0-9_@%+=:,./^-]+$/.test(s)) return s;
  return `'${s.split("'").join("'\\''")}'`;
}

function stripForceFlags(rawArgs) {
  const result = [];
  let afterSeparator = false;
  for (const token of rawArgs) {
    const str = String(token);
    if (afterSeparator) {
      result.push(str);
      continue;
    }
    if (str === '--') {
      afterSeparator = true;
      result.push(str);
      continue;
    }
    if (str === '--force' || str === '--no-force' || str.startsWith('--force=')) continue;
    result.push(str);
  }
  return result;
}

/**
 * Build the exact, safely-quoted rerun command for a confirmation hint.
 *
 * `argv._` holds command PATH NAMES only — the local adapter stores
 * positionals and flags in named fields — so when a caller does not pass an
 * explicit `{ rerun }` token list, we fall back to the original CLI tokens
 * attached as `argv._rawArgs` (stripping any `--force` flags) before falling
 * back to `argv._`.
 *
 * @param {object} argv — parsed args (reads `_rawArgs`, `_`, `profile`, `instance`)
 * @param {object} [opts]
 * @param {string|string[]} [opts.rerun] — complete rerun command: a token
 *   array (quoted here) or a full command string (used verbatim)
 * @returns {string} command without `--force`, or '' when unknowable
 */
export function buildRerunCommand(argv = {}, { rerun = null, keepForce = false } = {}) {
  let parts;
  let tokens = null;   // the argv tokens, when available
  let text = null;     // a complete command string, used verbatim
  if (Array.isArray(rerun) && rerun.length > 0) {
    tokens = [...rerun];
    parts = ['jsn', ...tokens].map(quoteShellArg);
  } else if (typeof rerun === 'string' && rerun.trim()) {
    text = rerun.trim();
    parts = [text];
  } else if (Array.isArray(argv?._rawArgs) && argv._rawArgs.length > 0) {
    tokens = keepForce ? [...argv._rawArgs] : stripForceFlags(argv._rawArgs);
    parts = ['jsn', ...tokens].map(quoteShellArg);
  } else {
    tokens = [...(argv?._ || [])];
    parts = ['jsn', ...tokens].map(quoteShellArg);
  }
  if (parts.length === 1 && text === null) return ''; // no path known — nothing worth repeating
  // A selector is present only as its own token (`--profile x`, `--profile=x`, `-p x`).
  // Matching the joined command would let a directory or query that merely
  // contains "--profile" suppress the pin, and the hint would then retarget
  // the default profile or instance.
  const selects = (long, short) => {
    const names = short ? [long, short] : [long];
    if (text === null) {
      let afterSeparator = false;
      return tokens.some(token => {
        const str = String(token);
        if (afterSeparator) return false;
        if (str === '--') { afterSeparator = true; return false; }
        return names.some(name => str === name || str.startsWith(`${name}=`));
      });
    }
    return names.some(name => new RegExp(`(^|\\s)${name}(=|\\s|$)`).test(text));
  };
  // Re-pin the profile/instance the caller was operating on, so following
  // the hint cannot silently retarget a different instance or profile.
  if (argv?.profile && !selects('--profile', '-p')) parts.push('--profile', quoteShellArg(argv.profile));
  if (argv?.instance && !selects('--instance', '-i')) parts.push('--instance', quoteShellArg(argv.instance));
  return parts.join(' ');
}

/**
 * Whether the caller already confirmed. `--yes` and `--force` say the same
 * thing here. `--force` can also approve a Global + Default write, replace
 * local edits or send Force Kill; those read argv.force alone, never this.
 */
export const isConfirmed = argv => argv.yes === true || argv.force === true;

/**
 * The flag a command that asks first declares. `confirms` says whether this
 * invocation will ask, so a write refused for another reason can say so too:
 * true, a function of argv, or the words of a condition only the record settles.
 */
export const confirmFlag = confirms => ({ type: 'boolean', default: false, confirms, describe: 'Confirm without being asked, once your user approves (--force does the same)' });
export const CONFIRM_FLAG = confirmFlag(true);

/** A Description that is empty, or only the name updatesets create copied into it, holds no words of a person's. */
export const isGeneratedDescription = (name, description) => ['', String(name).trim()].includes(String(description ?? '').trim());

/**
 * Confirm a command that writes instance state and is keyed off `--yes`.
 *
 * This is the `--yes` family used by commands whose write target is only known
 * after local work (`updatesets import`, `app deploy`): the approval is a
 * statement about the target that was displayed, so a prompt only runs when a
 * human is present, a piped/agent invocation is refused with the exact rerun
 * command, and machine output (`--json`, `--get`, an explicit `--format`) never
 * turns into an interactive question.
 *
 * @param {object} argv — parsed args (reads `yes`, `json`, `get`, `format`)
 * @param {object} app — app instance (accepted for symmetry with the other
 *   confirmation helpers; this family does not consult profile preferences)
 * @param {string} question — e.g. `Install app "Demo" 1.0.0 on https://…?`
 * @param {object} [options] — { rerun } complete rerun command or token array
 * @returns {Promise<boolean>} true when the action may proceed
 * @throws AppError(confirmation_required) when refused or unavailable
 */
export async function confirmWrite(argv, app, question, { rerun = null } = {}) {
  if (isConfirmed(argv)) return true;
  if (!canPrompt() || argv.json || argv.get || (argv.format && argv.format !== FormatAuto)) {
    throw approvable(new AppError(CodeConfirmationRequired, `${question} — confirmation required. Pass --yes after approving this target.`,
      `Rerun: ${buildRerunCommand(argv, { rerun })}`), '--yes');
  }
  // Loaded on demand: this helper is reachable from every command module, and
  // only an interactive confirmation needs the prompt engine.
  const { confirm } = await import('./prompts.js');
  return confirm({ message: question, default: false });
}

/**
 * Ask for one explicit confirmation.
 *
 * Default posture is ASK: interactive terminals get a y/N prompt;
 * non-interactive invocation (pipes, scripts, AI agents) is rejected
 * unless --yes or --force is passed. A profile can opt out entirely with the
 * per-instance `skip_confirmations` flag (set via `auth login
 * --skip-confirmations`).
 *
 * `destructive` only changes the wording of the unattended error: a delete
 * removes records, while some mutations (running a scan, publishing a flow)
 * change instance state without removing anything.
 *
 * @param {object} app — app instance (reads active profile from app.config)
 * @param {object} argv — parsed args (checks argv.yes and argv.force)
 * @param {string} question — e.g. `Delete incident INC0010001?`
 * @param {object} [options] — { rerun } complete rerun command or token
 *   array for the hint (see buildRerunCommand); { destructive }, { cancelMessage }
 * @returns {Promise<boolean>} true when the action may proceed
 * @throws when confirmation is required but denied/unavailable
 */
async function requestConfirmation(app, argv, question, { rerun = null, destructive = true, cancelMessage = 'Cancelled' } = {}) {
  const profile = getActiveProfile(app.config);
  if (profile?.skip_confirmations === true) return true;
  if (isConfirmed(argv)) return true;
  if (canPrompt()) {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    const answer = await new Promise((resolve) => {
      rl.question(`${question} (y/N): `, resolve);
    });
    rl.close();
    const response = answer.trim().toLowerCase();
    if (response !== 'y' && response !== 'yes') {
      throw new Error(cancelMessage);
    }
    return true;
  }
  // No human available (pipes, scripts, AI agents). Fail fast with a
  // structured error an agent can act on — never hang waiting for stdin.
  throw errConfirmationRequired(question, buildRerunCommand(argv, { rerun }), { destructive });
}

/** Confirm a destructive action before executing (records are removed). */
export async function confirmDelete(app, argv, question, options = {}) {
  return requestConfirmation(app, argv, question, { ...options, cancelMessage: 'Deletion cancelled' });
}

/**
 * Confirm a mutation that is not a delete — it writes instance state (a scan,
 * a publish) but removes nothing, so its refusal says so.
 */
export async function confirmAction(app, argv, question, options = {}) {
  return requestConfirmation(app, argv, question, { destructive: false, ...options });
}


export function getStringField(record, field) {
  if (!record || typeof record !== 'object') return '';
  const val = record[field];
  if (val == null) return '';
  if (typeof val === 'string') return val;
  if (typeof val === 'object') {
    if (val.display_value != null) return String(val.display_value);
    if (val.value != null) return String(val.value);
  }
  return String(val);
}

/**
 * Extract the raw value from a field that may be a string or a
 * {display_value, value} object returned by the Table API.
 * Prefers .value (the raw stored value) over .display_value.
 */
function getRawValue(val) {
  if (val == null) return '';
  if (typeof val === 'object') {
    if (val.value != null) return String(val.value);
    if (val.display_value != null) return String(val.display_value);
    return '';
  }
  return String(val);
}

/**
 * Does the value supplied in --data match what the API stored for a field?
 *
 * The Table API accepts both choice values and their display labels
 * ("true" and "True", "ignore" and "Leave alone"), so a successful write
 * must not be reported as dropped just because the caller supplied the
 * label. Matches the raw value exactly, or the display label
 * case-insensitively when the label differs from the raw value.
 */
function matchesPersisted(sent, val) {
  if (val == null) return sent === '';
  if (typeof val !== 'object') return String(val) === sent;

  const raw = val.value == null ? null : String(val.value);
  const display = val.display_value == null ? null : String(val.display_value);

  if (raw != null && raw === sent) return true;
  if (display && display !== raw) {
    return display.toLowerCase() === sent.toLowerCase();
  }
  return false;
}

/**
 * Normalize a value the user supplied in --data for comparison against
 * what the API persisted. Objects like {"value": "<sys_id>"} are unwrapped.
 */
function normalizeSupplied(val) {
  if (val == null) return '';
  if (typeof val === 'object') {
    if (val.value != null) return String(val.value);
    return '';
  }
  return String(val);
}

const SYS_ID = /^[0-9a-f]{32}$/i;

// The platform resolves a reference sent as one of the target's own values (a user name, an email, a number) to
// that record's sys_id, which matches neither the value sent nor the display value. One read of the referenced
// record by the stored sys_id says whether the value sent names it. System columns are left out, since
// sys_created_by holds a user name on any record; a failed read or another record leaves the field reported.
async function namesReferenced(app, val, sent) {
  const id = val?.value == null ? '' : String(val.value);
  const table = typeof val?.link === 'string' ? /\/api\/now\/table\/(\w+)\/\w+$/.exec(val.link)?.[1] : null;
  if (!table || !SYS_ID.test(id) || !sent || SYS_ID.test(sent)) return false;
  try {
    const [record] = await app.sdk.list(table, { sysparm_query: `sys_id=${id}`, sysparm_limit: '1', sysparm_display_value: 'false' });
    if (record?.sys_id !== id) return false;
    return Object.entries(record).some(([field, value]) => !field.startsWith('sys_') && typeof value === 'string' && value !== '' && value.toLowerCase() === sent.toLowerCase());
  } catch {
    return false;
  }
}

const ENCRYPTED_TYPES = new Set(['password', 'password2', 'glide_encrypted']);

// Each field's length and default from the nearest dictionary row, read only for fields that hold another value than the one sent.
// After a create on an extended table, a dictionary override can set the default: `overridden` says one does, or might.
async function columnLimits(app, metadata, fields, created) {
  const owners = metadata?.hierarchy || [];
  if (!owners.length || !fields.length) return new Map();
  const read = (table, columns, filter = '') => app.sdk.list(table, new URLSearchParams({ sysparm_query: `nameIN${owners.join(',')}^elementIN${fields.join(',')}${filter}`,
    sysparm_fields: columns, sysparm_limit: String(owners.length * fields.length), sysparm_display_value: 'false' }));
  try {
    const rows = await read('sys_dictionary', 'name,element,max_length,default_value,use_dynamic_default');
    const overrides = created && owners.length > 1 ? await read('sys_dictionary_override', 'element', '^default_value_override=true').catch(() => null) : [];
    const overridden = field => !overrides || overrides.some(row => row?.element === field);
    const nearest = field => owners.map(owner => rows.find(row => row?.name === owner && row.element === field)).find(Boolean);
    return new Map(fields.map(field => [field, nearest(field)]).filter(([, row]) => row).map(([field, row]) => [field, { ...row, overridden: overridden(field) }]));
  } catch {
    return new Map();
  }
}

// Why a field holds a value other than the one sent, where that is certain. The column's default after a create, or the old
// value after an update, means the write was dropped, and a scripted, dynamic or overridden default cannot be told from one: those get no reason.
// Nor does an encrypted value, which is not stored as sent. The HTML sanitizer's changes keep their own report.
function changeReason({ sent, got, type, column, created, before }) {
  // A column can hold more than its dictionary length, as a string under 40 characters does.
  const length = Number(column?.max_length), limit = Math.max(length, got.length);
  if (length && sent.length > limit && sent.slice(0, limit).trimEnd() === got.trimEnd()) return { reason: 'too_long', limit };
  if (HTML_PERSISTED_TYPES.has(type) || ENCRYPTED_TYPES.has(type)) return {};
  const standing = created ? column && !column.overridden && column.use_dynamic_default !== 'true' && (column.default_value || (type === 'boolean' ? 'false' : '')) : before?.value;
  if (standing == null || standing === false || /^\s*javascript:/.test(standing) || String(standing) === got) return {};
  return { reason: 'replaced' };
}

/**
 * Write-back verification for records create/update.
 *
 * After a mutation, re-GET the record and compare each field supplied in
 * --data against what actually persisted. Surfaces silent server-side
 * drops (inherited references, ACL-restricted fields, IO: prefixed strings,
 * platform quirks) that ServiceNow ignores without erroring.
 *
 * Skips sys_* fields (system-managed, already warned by checkDerivedFields)
 * and journal fields, which read back as the rendered journal, never the note sent.
 * Given the write's own reply, re-reads only the fields the reply's raw values
 * do not confirm (a choice label or reference name is confirmed by display value, and a reference resolved
 * from another of the target's values by one read of the record it stored).
 * A mismatch whose cause is known carries it: reason 'too_long' with the column's limit, or 'replaced' when the instance
 * stored a value of its own. The second needs created: true, or before: the record as it was read ahead of an update.
 * A password that was not stored has reason 'password', and one stored without encryption 'readable'.
 * Fields whose dictionary type is HTML are compared after the sanitizer's
 * representation changes are normalized; that result is reported separately
 * as a non-mismatch notice on the returned array's non-enumerable `sanitized`
 * property.
 *
 * @returns {Promise<Array<{field: string, sent: string, got: string, reason?: string, limit?: number}>>}
 */
export async function verifyWriteBack(app, table, sysID, sentData, reply, { created = false, before } = {}) {
  const mismatches = [];
  if (!sysID || !sentData || typeof sentData !== 'object') return mismatches;

  let fields = Object.keys(sentData).filter(f => f !== 'sys_id' && !f.startsWith('sys_') && !JOURNAL_ELEMENTS.includes(f));
  // An encrypted password never reads back as sent: it is stored once its field holds something new. One that does, in a field the platform masks, was not encrypted.
  const readable = (sent, cell) => isMaskedCell(cell) && getRawValue(cell) === sent;
  const kept = (field, cell) => {
    const sent = normalizeSupplied(sentData[field]);
    return matchesPersisted(sent, cell) ? !readable(sent, cell) : passwordStored(app.sdk, sysID, field, getRawValue(cell));
  };
  if (reply && typeof reply === 'object') fields = fields.filter(f => !(Object.hasOwn(reply, f) && kept(f, reply[f])));
  if (fields.length === 0) return mismatches;

  let persisted;
  try {
    const params = new URLSearchParams();
    params.set('sysparm_query', `sys_id=${sysID}`);
    params.set('sysparm_limit', '1');
    params.set('sysparm_display_value', 'all');
    params.set('sysparm_exclude_reference_link', 'false');
    params.set('sysparm_fields', ['sys_id', ...fields].join(','));
    const records = await app.sdk.list(table, params);
    persisted = records[0] || null;
  } catch {
    // Verification GET failed — don't fail the mutation, just report it.
    mismatches.push({ field: '(verify)', sent: '', got: 'write-back check failed (GET error)' });
    return mismatches;
  }

  if (!persisted) {
    mismatches.push({ field: '(verify)', sent: '', got: 'record not found after write' });
    return mismatches;
  }

  const candidates = [];
  for (const field of fields) {
    const sent = normalizeSupplied(sentData[field]);
    const got = getRawValue(persisted[field]);
    if (!kept(field, persisted[field]) && !(await namesReferenced(app, persisted[field], sent))) {
      candidates.push({ field, sent, got });
    }
  }
  if (!candidates.length) return mismatches;

  // Field types are read only after a raw difference: a clean write-back does
  // no extra metadata traffic, and an unreadable dictionary falls back to the
  // exact comparison instead of assuming a field is HTML.
  let metadata = null;
  try {
    metadata = await readTableMetadata(app.sdk, table);
  } catch {
    // An unreadable dictionary leaves the exact comparison in place.
  }

  const limits = await columnLimits(app, metadata, candidates.filter(({ field, got }) => got && field !== 'user_password').map(({ field }) => field), created);
  const sanitized = [];
  for (const { field, sent, got } of candidates) {
    const type = metadata ? resolveField(metadata, table, field)?.type : '';
    if (HTML_PERSISTED_TYPES.has(type) && normalizePersistedHtml(sent) === normalizePersistedHtml(got)) {
      sanitized.push({ field, sent, got });
      continue;
    }
    // A password mismatch is reported without the value sent or the stored value.
    const password = field === 'user_password' || isPasswordField(type, field) || isMaskedCell(persisted[field]);
    const shown = value => password && value ? '********' : value;
    mismatches.push({ field, sent: shown(sent), got: shown(got), ...(password ? { reason: readable(sent, persisted[field]) ? 'readable' : 'password' } : got ? changeReason({ sent, got, type, column: limits.get(field), created, before: before?.[field] }) : {}) });
  }
  if (sanitized.length) Object.defineProperty(mismatches, 'sanitized', { value: sanitized, enumerable: false });

  return mismatches;
}

const READ_ONLY_TABLE = 'sys_remote_update_set';
const READ_ONLY_FIELDS = new Set(['sys_id']);

function isKnownReadOnlyField(table, field) {
  return table === READ_ONLY_TABLE || field.startsWith('sys_') || READ_ONLY_FIELDS.has(field);
}

// The XML import cannot open a UI session without a password on gck/token
// profiles, so the refusal message is not a command the caller can run. Check
// both the saved profile and the credential method the request actually used,
// since an old profile may omit auth_method.
function metadataModeRefused(app) {
  const saved = app?.config ? getActiveProfile(app.config)?.auth_method : '';
  const resolved = typeof app?.sdk?.resolvedAuthMethod === 'function' ? app.sdk.resolvedAuthMethod() : '';
  return [saved, resolved].some(method => ['gck', 'token'].includes(String(method || '').toLowerCase()));
}

// The Table API answers 200 and drops a field it will not write; say so, and
// name the path that does write it, instead of leaving a half-built record.
// A create has already allocated an identity, so the repair is an update of
// that record — repeating the create would leave two. Only a Table API caller
// that passes writeMode 'table' offers the XML import, which skips business
// rules: ticket, user and group writes are operational data. Fields that are
// read-only by design, and profiles that refuse a UI session, get no repair
// advice because the import cannot land them, and neither does a value that was
// too long or that the instance replaced: the Table API wrote those fields. Nor
// does a password, which the import would store as readable text.
export function reportNotPersisted(mismatches, { action, strict, writeMode, table, sysId, app }) {
  for (const entry of mismatches?.sanitized || []) {
    process.stderr.write(`ℹ field "${entry.field}" was stored with sanitizer changes\n`);
  }
  for (const mismatch of mismatches) {
    if (mismatch.reason === 'readable') {
      process.stderr.write(`⚠ field "${mismatch.field}" is a password field and was stored as readable text, not encrypted. Set it again with a profile that can read sys_dictionary, which is how jsn tells a password field\n`);
      continue;
    }
    if (mismatch.reason === 'password' && !mismatch.got) {
      process.stderr.write(`⚠ field "${mismatch.field}" is a password field and reads back empty: it was not saved, or your account may not read it\n`);
      continue;
    }
    process.stderr.write(`⚠ field "${mismatch.field}" was not persisted (sent: "${mismatch.sent}", got: "${mismatch.got}")${mismatch.reason === 'too_long' ? `: it is too long, the column holds ${mismatch.limit} characters and ${String(mismatch.sent).length} were sent`
      : mismatch.reason === 'replaced' ? ': the instance stored another value in its place'
        : mismatch.reason === 'password' ? ': the instance left the password as it was, which it does without an error when your account may not write the field' : ''}\n`);
  }
  const catalogScriptVariable = table === 'catalog_script_client' && mismatches.some(mismatch => mismatch.field === 'cat_variable');
  const problemStatus = table === 'sys_update_preview_problem' && mismatches.some(mismatch => mismatch.field === 'status');
  const repairable = mismatches.filter(mismatch => !mismatch.reason && !isKnownReadOnlyField(table, mismatch.field)
    && !(catalogScriptVariable && mismatch.field === 'cat_variable') && !(problemStatus && mismatch.field === 'status'));
  if (catalogScriptVariable) {
    const repair = `jsn catalogscripts update ${quoteShellArg(sysId)} --variable <name|sys_id>`;
    process.stderr.write(`⚠ ${table}: the Table API does not write cat_variable. ${action === 'create' ? `Repair this record with: ${repair}` : `Retry with: ${repair}`}. `
      + 'That dedicated command checks the variable belongs to the script\'s item or variable set, writes it through a background script, and exits 1 if the read-back differs.\n');
  }
  if (problemStatus) {
    process.stderr.write(`⚠ ${table}: the Table API does not write status, and a status alone does not change what commit does. Record your user's decision with: jsn updatesets resolve <set> ${sysId} --skip (or --accept). `
      + 'That dedicated command runs ServiceNow\'s own action and exits 1 if the read-back differs.\n');
  }
  if (repairable.length && writeMode === 'table' && !metadataModeRefused(app)) {
    const repair = `jsn records update --table ${table} --sys-id ${sysId} --write-mode metadata`;
    const readOnlyNote = mismatches.some(mismatch => isKnownReadOnlyField(table, mismatch.field))
      ? ' The XML import does not change fields that are read-only by design.' : '';
    process.stderr.write(`⚠ ${table}: the Table API does not write ${repairable.length} of these field(s). `
      + `${action === 'create' ? `Repair this record with: ${repair}` : `Retry with: ${repair}`} `
      + `(the write goes through the instance's XML import; a tracked record is recaptured with a background script). That import needs a UI session from a Basic profile with a password or an OAuth profile; a browser-session (gck) or token profile is refused before any sign-in, and --yes does not bypass it.${readOnlyNote}\n`);
  }
  // App.ok repeats these in a JSON result's warnings.
  if (mismatches.length && app) app.unconfirmed = [...(app.unconfirmed || []), ...mismatches];
  if (mismatches.length && strict) {
    throw new Error(`Strict mode: ${mismatches.length} field(s) not persisted after ${action}`);
  }
}

export function formatRecordForDisplay(record, columns) {
  const result = {};

  function extractValue(val) {
    if (val == null) return '';
    if (typeof val === 'string') return val;
    if (typeof val === 'object') {
      if (val.display_value != null && val.display_value !== '') return String(val.display_value);
      if (val.value != null) return String(val.value);
    }
    return String(val);
  }

  if (record.sys_id != null) {
    result.sys_id = extractValue(record.sys_id);
  }

  for (const col of columns) {
    if (record[col] != null) {
      result[col] = extractValue(record[col]);
    } else {
      result[col] = '';
    }
  }
  return result;
}

/**
 * Identify requested columns that ServiceNow omitted from every returned row
 * (because the field does not exist on the table or is blocked by ACLs).
 * An existing empty column is still present as a key (`col in row === true`).
 *
 * @param {Array<object>} records — raw records from ServiceNow Table API
 * @param {string[]} columns — requested column names
 * @returns {string[]} columns absent from all returned records
 */
export function findOmittedColumns(records, columns) {
  if (!Array.isArray(records) || records.length === 0 || !Array.isArray(columns) || columns.includes('*')) {
    return [];
  }
  return columns.filter(col => col && col !== '*' && !records.some(r => r && typeof r === 'object' && col in r));
}

export function truncateString(str, maxLen) {
  if (!str || str.length <= maxLen) return str;
  return str.slice(0, maxLen - 3) + '...';
}

export function isHexString(str) {
  return /^[0-9a-fA-F]+$/.test(str);
}

export function extractProfileName(instanceURL) {
  let name = instanceURL.replace(/^https?:\/\//, '');
  name = name.replace(/\.service-now\.com$/, '');
  name = name.replace(/\.servicenowservices\.com$/, '');
  return name;
}

export function buildQuerySuffix(query) {
  return query ? ` --query "${query}"` : '';
}

/**
 * Resolve sysparm_fields value from user-supplied columns.
 * Returns null when columns includes '*' (signals "fetch all fields"),
 * so callers should omit sysparm_fields and skip formatRecordForDisplay.
 * Otherwise returns the fields string with sys_id prepended.
 */
export function resolveFieldsParam(columns) {
  if (columns.includes('*')) return null;
  return ['sys_id', ...columns].join(',');
}

/** The sysparm_limit that shows whether --limit cuts a list: one row past it. */
export function lookaheadLimit(limit) {
  return limit > 0 ? limit + 1 : limit;
}

/** The rows to list from a lookahead read, with the envelope fields and summary suffix that say --limit cut them. */
export function cutList(rows, limit) {
  if (!(limit > 0 && rows.length > limit)) return { records: rows, cut: {}, more: '' };
  return {
    records: rows.slice(0, limit),
    cut: { pagination: { limit, hasMore: true }, warnings: [`Only the first ${limit} records are listed; raise --limit for the rest.`] },
    more: '; more exist',
  };
}

// ServiceNow encoded-query metacharacters. In sysparm_query, `^` is the
// AND-separator (^OR starts an OR clause), `= < > ~ !` are operators,
// and `,` is used by IN lists. An identifier containing any of these
// silently broadens an exact-match lookup — with sysparm_limit=1 the
// wrong record wins (issue #143 finding #5). Exact-match identifiers
// (numbers, sys_ids, names) never legitimately contain them.
const QUERY_METACHARS = /[\\^=<>~!,]/;

/**
 * Validate that an identifier is safe to use in an exact-match encoded
 * query (field=value). Throws when the value contains characters that
 * would change the query semantics.
 * @param {string} value — identifier (number, sys_id, name)
 */
export function assertSafeExactMatch(value) {
  if (typeof value === 'string' && value.includes('*')) {
    throw new Error(
      'Unsafe identifier for exact-match lookup: contains wildcard (*). ' +
      'Refusing to build a query that could match more than the named record.'
    );
  }
  if (value && QUERY_METACHARS.test(value)) {
    throw new Error(
      `Unsafe identifier for exact-match lookup: contains ServiceNow query characters (^ = < > ~ ! ,). ` +
      `Refusing to build a query that could match more than the named record.`
    );
  }
}

/**
 * Shared interactive list helper with search-as-you-type.
 * All list commands that want an interactive TTY picker should use this.
 *
 * @param {object} opts
 * @param {App} opts.app
 * @param {string} opts.table — ServiceNow table name
 * @param {string} opts.singular — e.g. "script include", "log entry"
 * @param {string[]} opts.columns — default display columns
 * @param {number} opts.limit — max records (default 20)
 * @param {string} opts.query — optional encoded query, folded into every
 *   request (browse pages, search-as-you-type, and the aggregate count)
 * @param {Function} opts.formatLabel — (record) => string for the picker display
 * @param {string} opts.labelField — field used to match selection (default: 'name')
 * @param {string} [opts.message] — picker prompt message
 *   (default: "Select a <singular>")
 * @param {Function} [opts.formatValue] — (record) => value for the choice;
 *   defaults to returning the full record on selection
 * @param {Function} [opts.promptFn] — test seam: replaces paginatedSearch;
 *   injecting it also bypasses the TTY/canPrompt gate (the test drives the
 *   interactive path explicitly)
 * @returns {Promise<*|null|undefined>} the selected record (or formatValue
 *   result), undefined when the user cancelled, null when non-interactive
 */
export async function interactiveList({ app, table, singular, columns, limit = 50, query = '', formatLabel, labelField = 'name', message, formatValue, promptFn }) {
  const prompt = promptFn || paginatedSearch;
  app.requireInstance();
  const effectiveFormat = app.output.getFormat();
  if (!promptFn && (effectiveFormat !== FormatAuto || !canPrompt())) {
    return null; // not interactive — caller should fall back to text/table
  }

  const pickerColumns = ['sys_id', labelField, ...columns.filter(c => c !== labelField && c !== 'sys_id' && c !== '*')];
  const pickerFields = pickerColumns.join(',');
  const baseQuery = query ? query + '^' : '';

  // Measure the total count and load the first page concurrently. A delayed
  // count must not hold the picker back: once the first page is ready the
  // picker opens with an unknown total and reads the live total on its next
  // render. A FAILED count is still unknown — never zero. Mapping the
  // failure to 0 used to make callers report an invented "empty table"
  // success (or silently return) when the real cause was a 403/network
  // error. Only a measured 0 means empty; otherwise confirm emptiness with
  // one bounded list request.
  const countState = { total: null };
  const countOutcome = (async () => {
    let measured;
    try {
      measured = await app.sdk.aggregateCount(table, query || '');
    } catch (err) {
      if (isTerminalAuthError(err)) return { error: err };
      const countError = err;
      try {
        const probeParams = new URLSearchParams();
        probeParams.set('sysparm_limit', '1');
        probeParams.set('sysparm_display_value', 'all');
        probeParams.set('sysparm_fields', 'sys_id');
        if (query) probeParams.set('sysparm_query', query);
        const probe = await app.sdk.list(table, probeParams);
        if (!Array.isArray(probe)) throw new Error('list returned a non-array result', { cause: err });
        if (probe.length === 0) return { empty: true }; // the list itself confirms empty
        return { unknown: true };
      } catch (probeError) {
        if (isTerminalAuthError(probeError)) return { error: probeError };
        // Both the count and the list failed — surface the failure instead
        // of reporting an empty result nobody measured.
        return { error: new Error(
          `Could not list ${table}: ${probeError.message || probeError} (aggregate count also failed: ${countError.message || countError})`,
          { cause: probeError }
        ) };
      }
    }
    if (measured === 0) return { empty: true };
    return { total: measured };
  })();

  // Let a count that is already settled (a fixture, or a very fast response)
  // win one macrotask. A real instance count is a network round-trip and
  // misses this window, so its first page starts without waiting for it.
  const COUNT_PENDING = Symbol('count-pending');
  const MEASURED_EMPTY = Symbol('measured-empty');
  const firstOutcome = await Promise.race([
    countOutcome,
    new Promise(resolve => setImmediate(() => resolve(COUNT_PENDING))),
  ]);
  if (firstOutcome !== COUNT_PENDING) {
    if (firstOutcome.empty) return null; // measured empty
    if (firstOutcome.error) throw firstOutcome.error;
    if (firstOutcome.total != null) countState.total = firstOutcome.total;
  }

  // Paginated source adapter: (term, offset, { signal }) => choices[]
  async function serverSource(term, offset, { signal: _signal } = {}) {
    const params = new URLSearchParams();
    params.set('sysparm_limit', String(limit));
    params.set('sysparm_display_value', 'all');
    if (pickerFields) params.set('sysparm_fields', pickerFields);
    if (term) {
      params.set('sysparm_query', `${baseQuery}${labelField}LIKE${term}^ORDERBYDESCsys_updated_on`);
    } else {
      params.set('sysparm_query', baseQuery + 'ORDERBYDESCsys_updated_on');
      params.set('sysparm_offset', String(offset));
    }
    // Only a successful empty page means exhausted. Let the picker render
    // failures and retry this offset; preserve terminal auth errors unchanged.
    const records = await app.sdk.list(table, params);
    if (!Array.isArray(records)) throw new Error(`Could not list ${table}: list returned a non-array result`);
    await maskPasswords(app.sdk, table, records);
    return records.map(r => ({
      name: formatLabel ? formatLabel(r) : (getStringField(r, labelField) || getStringField(r, 'sys_id')),
      value: formatValue ? formatValue(r) : r,
    }));
  }

  // The picker is already open when a delayed count settles. Re-check the
  // outcome then: a late measured 0 (or a probe that confirms emptiness)
  // closes the picker, and a late terminal/dual failure surfaces instead of
  // returning an invented empty result.
  const pickerAbort = new AbortController();
  let empty = false;
  let pickerHandle = null;
  if (firstOutcome === COUNT_PENDING) {
    void countOutcome.then(outcome => {
      if (outcome.empty) {
        empty = true;
        pickerAbort.abort(MEASURED_EMPTY);
        return;
      }
      if (outcome.error) {
        pickerAbort.abort(outcome.error);
        return;
      }
      if (outcome.total != null && outcome.total !== countState.total) {
        countState.total = outcome.total;
        pickerHandle?.redraw();
      }
    });
  }

  const picker = {
    message: message || `Select ${singular === 'flow' ? 'a flow' : `a ${singular}`}`,
    pageSize: 10,
    // Live getter: paginatedSearch re-reads this on every render, so the
    // header gains "(n of N loaded)" the moment the count is measured.
    get totalCount() { return countState.total; },
    source: serverSource,
    onReady(handle) {
      pickerHandle = handle;
    },
  };

  let selected;
  try {
    selected = await prompt(picker, { signal: pickerAbort.signal });
  } catch (error) {
    if (empty) return null;
    throw error;
  }

  return selected?.value; // unwrap {name, value}, undefined on cancel
}

/**
 * Maps table name → array of field names that are computed by the platform.
 * When a create/update payload contains these, a warning is emitted.
 */
export const DERIVED_FIELDS = {
  sys_ws_operation: ['operation_uri'],
  sys_ws_definition: ['base_uri'],
  incident: ['sys_created_on', 'sys_updated_on', 'sys_created_by', 'sys_updated_by', 'sys_mod_count'],
  change_request: ['sys_created_on', 'sys_updated_on', 'sys_created_by', 'sys_updated_by', 'sys_mod_count'],
  // Generic — all sys_ fields are system-managed
};

/**
 * Check a data payload for fields that appear to be derived/read-only.
 * Returns an array of warning objects ({field, hint}) for any matches.
 * @param {string} table - Table name (e.g. 'sys_ws_operation')
 * @param {object} data - The JSON payload being sent
 * @returns {Array<{field: string, hint: string}>}
 */
export function checkDerivedFields(table, data) {
  if (!data || typeof data !== 'object') return [];
  const warnings = [];

  // Check explicitly known derived fields for this table
  const knownFields = DERIVED_FIELDS[table] || [];
  for (const field of knownFields) {
    if (field in data && data[field] != null) {
      warnings.push({
        field,
        hint: `${field} is a derived/read-only field. Setting it directly will be ignored.`,
      });
    }
  }

  // Warn about any sys_* fields that look like system-managed metadata
  // (but be careful — not all sys_ fields are read-only)
  if (data.sys_created_on) {
    warnings.push({
      field: 'sys_created_on',
      hint: 'sys_created_on is a system-managed field. Setting it directly will be ignored.',
    });
  }
  if (data.sys_updated_on) {
    warnings.push({
      field: 'sys_updated_on',
      hint: 'sys_updated_on is a system-managed field. Setting it directly will be ignored.',
    });
  }

  return warnings;
}

/**
 * Parse --data, --data-file, or --data-stdin into a JSON object.
 * Priority: --data-file > --data-stdin > --data
 * Throws if none is provided or JSON is invalid.
 */
export function parseDataArg(argv) {
  let raw;
  if (argv['data-file']) {
    raw = fs.readFileSync(argv['data-file'], 'utf-8');
    // Strip UTF-8 BOM (\\ufeff) which some editors (Windows/PowerShell) add
    if (raw.charCodeAt(0) === 0xFEFF) raw = raw.slice(1);
  } else if (argv['data-stdin']) {
    raw = fs.readFileSync(process.stdin.fd, 'utf-8');
  } else if (argv.data) {
    raw = argv.data;
  } else {
    throw new Error('--data, --data-file, or --data-stdin is required');
  }
  try {
    return JSON.parse(raw);
  } catch (e) {
    // Never echo the raw payload: real --data bodies carry personal data and
    // secrets, and the parse position from e.message is enough to debug.
    throw new Error(`Invalid JSON: ${e.message}\n\nHint: Use --data-file for multiline payloads to avoid shell escaping issues.`, { cause: e });
  }
}

export const FIELD_PAIR_HELP = 'Set a field as name=value; repeatable. name=@file reads the value from a file; name=@@text sends @text';

// A write sends -f/--data values exactly as typed, with sysparm_input_display_value on passwords only, and the
// platform stores a date-time with no zone as UTC. Every read prints the user's time zone, so a
// value copied from jsn's own output moves by the user's offset when written back.
export const DATE_TIME_WRITE_HELP = 'On the Table API (the default write path), date-times in -f/--data are stored exactly as given, as UTC. Reads print the user\'s time zone; pass --display-values raw to a read for the stored UTC value.';

/** Add the date-time write rule to a command's authored epilogue, once. A family may author the epilogue as a function the CLI adapter calls with parsed options, so that shape is preserved. */
export const withDateTimeWriteHelp = text => typeof text === 'function'
  ? function authoredHelp(...args) { return [text.apply(this, args), DATE_TIME_WRITE_HELP].filter(Boolean).join('\n'); }
  : [text, DATE_TIME_WRITE_HELP].filter(Boolean).join('\n');

/**
 * Parse repeatable -f/--field name=value options.
 * Values remain strings, including empty values and values containing '='.
 */
export function parseFieldPairs(argv = {}, flag = '-f', label = 'field') {
  const raw = argv.field == null ? [] : (Array.isArray(argv.field) ? argv.field : [argv.field]);
  const result = {};
  for (const token of raw) {
    const text = String(token);
    const equals = text.indexOf('=');
    if (equals < 0) throw new Error(`${flag} expects ${label}=value, got "${text}"`);
    const name = text.slice(0, equals);
    let value = text.slice(equals + 1);
    if (!name || /\\s/.test(name) || !/^[A-Za-z0-9_.]+$/.test(name)) {
      throw new Error(`${flag} expects a valid ${label === 'field' ? 'field name' : label}, got "${name}"`);
    }
    if (value.startsWith('@@')) {
      value = value.slice(1);
    } else if (value.startsWith('@')) {
      if (process.env.JSN_MCP_PIN) {
        throw new Error(`${flag} ${name}=@file reads a host file, which is outside the MCP surface. Pass the value inline or use ${name}=@@text for a literal leading @.`);
      }
      value = fs.readFileSync(value.slice(1), 'utf-8');
      if (value.charCodeAt(0) === 0xFEFF) value = value.slice(1);
    }
    result[name] = value;
  }
  return result;
}

/**
 * Build a record mutation payload from JSON input and/or field pairs.
 */
export function buildRecordPayload(argv = {}, { required = true, data = '--data' } = {}) {
  const hasData = Boolean(argv.data || argv['data-file'] || argv['data-stdin']);
  const hasFields = argv.field != null && (Array.isArray(argv.field) ? argv.field.length > 0 : true);
  if (!hasData && !hasFields) {
    if (required) throw new Error(`Provide fields with -f name=value, or a JSON payload with ${data}/--data-file/--data-stdin`);
    return {};
  }
  const payload = hasData ? parseDataArg(argv) : {};
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new Error('Record payload must be a JSON object');
  }
  return { ...payload, ...parseFieldPairs(argv) };
}

/**
 * Translate human-readable type names to ServiceNow item_option_new type IDs.
 * Maps common names like "date", "select", "multilinetext" to their integer IDs.
 * Passes through numeric values unchanged.
 */
export const ITEM_OPTION_TYPE_NAMES = {
  '1': 1, 'yesno': 1, 'yes/no': 1,
  '2': 2, 'multilinetext': 2, 'textarea': 2, 'multiline': 2,
  '3': 3, 'multiplechoice': 3,
  '4': 4, 'numericscale': 4, 'rating': 4,
  '5': 5, 'select': 5, 'dropdown': 5, 'choice': 5, 'selectbox': 5,
  '6': 6, 'string': 6, 'text': 6, 'singlelinetext': 6,
  '7': 7, 'checkbox': 7, 'check': 7, 'boolean': 7,
  '8': 8, 'reference': 8, 'lookup': 8,
  '9': 9, 'date': 9,
  '10': 10, 'datetime': 10, 'date/time': 10,
  '11': 11, 'label': 11,
  '14': 14, 'custom': 14,
  '18': 18, 'lookupselect': 18, 'lookupselectbox': 18,
  '20': 20, 'containerstart': 20,
  '21': 21, 'listcollector': 21,
  '23': 23, 'html': 23,
  '26': 26, 'email': 26,
  '29': 29, 'duration': 29,
  '31': 31, 'requestedfor': 31,
  '32': 32, 'richtextlabel': 32, 'richtext': 32,
};

export function resolveItemOptionType(type) {
  if (type == null) return 6; // default: Single Line Text
  if (typeof type === 'number') return type;
  const lower = String(type).toLowerCase().replace(/[\s_-]/g, '');
  if (ITEM_OPTION_TYPE_NAMES[lower] != null) return ITEM_OPTION_TYPE_NAMES[lower];
  const asNum = parseInt(String(type), 10);
  if (!isNaN(asNum) && asNum > 0 && asNum < 100) return asNum;
  return 6; // fallback to Single Line Text
}
