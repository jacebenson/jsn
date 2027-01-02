// Structured error types with code, message, and optional hint.

import { elevationHint } from './security-authoring.js';
import { quoteShellArg } from './helpers.js';

export const CodeUsage = 'usage_error';
export const CodeNotFound = 'not_found';
export const CodeAuth = 'auth_error';
export const CodeMfaRequired = 'mfa_required';
export const CodeMfaRejected = 'mfa_code_rejected';

// These errors are terminal for the invocation and precede operation dispatch.
export function errMfaRequired() {
  const error = new AppError(CodeMfaRequired,
    'Multi-factor authentication requires a six-digit authenticator code.',
    'Re-run in an interactive terminal without --json/--get, or explicitly configure OAuth or a browser session with jsn auth login. JSN never stores TOTP seeds or generates codes.');
  error.notSent = true;
  return error;
}

export function errMfaRejected() {
  const error = new AppError(CodeMfaRejected, 'MFA verification could not establish the selected authenticated session.',
    'The challenge failed, expired, or could not be verified. Re-run the command to start a new challenge.');
  error.notSent = true;
  return error;
}

export function isTerminalAuthError(error) {
  return error?.name === 'PromptCancelled' || error?.code === CodeMfaRequired || error?.code === CodeMfaRejected;
}
export const CodeForbidden = 'forbidden';
export const CodeRateLimit = 'rate_limited';
export const CodeNetwork = 'network_error';
export const CodeAPI = 'api_error';
export const CodeAmbiguous = 'ambiguous';
export const CodeEmptyResult = 'empty_result';
export const CodeConfirmationRequired = 'confirmation_required';
export const CodeExtractionNotFound = 'extraction_not_found';

export class AppError extends Error {
  constructor(code, message, hint = '', status = 0, cause = null) {
    super(message);
    this.name = 'AppError';
    this.code = code;
    this.hint = hint;
    this.status = status;
    this.cause = cause;
  }

  toString() {
    if (this.hint) {
      return `${this.code}: ${this.message}\nHint: ${this.hint}`;
    }
    return `${this.code}: ${this.message}`;
  }
}

export function errUsage(msg) {
  return new AppError(CodeUsage, msg);
}

export function errUsageHint(msg, hint) {
  return new AppError(CodeUsage, msg, hint);
}

export function errNotFound(resource, identifier) {
  return new AppError(
    CodeNotFound,
    `${resource} not found: ${identifier}`,
    `Check the ${resource} exists and you have access to it.`
  );
}

export function errNotFoundHint(resource, identifier, hint) {
  return new AppError(CodeNotFound, `${resource} not found: ${identifier}`, hint);
}

// A guessed table name is the usual cause; the longest word of the guess is the best search term.
// Only letters and digits reach the command, so it stays safe to run whatever the name held.
export function unknownTableHint(table) {
  const word = String(table).split(/[^a-z0-9]+/i).reduce((a, b) => (b.length > a.length ? b : a), '');
  return `Find the table by name or label: jsn tables list --query "nameLIKE${word}^ORlabelLIKE${word}" --columns name,label`;
}

export function errAuth(msg) {
  return new AppError(CodeAuth, msg, 'Run: jsn auth login');
}

/** Authentication failure with domain-specific recovery guidance. */
export function errAuthHint(msg, hint) {
  return new AppError(CodeAuth, msg, hint);
}

export function errForbidden(msg) {
  return new AppError(CodeForbidden, msg, '', 403);
}

export function errRateLimit(retryAfter) {
  const seconds = retryAfter === null || retryAfter === undefined || retryAfter === '' ? NaN : Number(retryAfter);
  const known = Number.isFinite(seconds) && seconds >= 0;
  const error = new AppError(
    CodeRateLimit,
    known ? `Rate limited. Retry after ${seconds} seconds.` : 'Rate limited by the instance (HTTP 429).',
    known
      ? 'Wait before retrying, or use pagination for large queries.'
      : 'The instance did not send Retry-After. Wait before retrying, or use pagination for large queries.',
    429
  );
  if (known) error.retryAfter = seconds;
  return error;
}

// Node's `fetch` only honours HTTP_PROXY/HTTPS_PROXY/NO_PROXY when the process
// starts with NODE_USE_ENV_PROXY=1 (Node >= 24). Turning the variable on later
// does nothing, so a proxy the user exported is silently ignored and the only
// symptom is an opaque "fetch failed". The network error path is the one place
// that can name the missing opt-in.
const PROXY_ENV_KEYS = ['HTTP_PROXY', 'HTTPS_PROXY', 'http_proxy', 'https_proxy'];

export function proxyEnvState(env = process.env) {
  const configured = PROXY_ENV_KEYS.some((key) => String(env[key] ?? '').trim() !== '');
  const optIn = /^(1|true|yes)$/i.test(String(env.NODE_USE_ENV_PROXY ?? '').trim());
  return { configured, optIn };
}

// `advise` also covers no proxy variable at all: a browser finds a proxy by itself (system settings, a PAC file), so
// the page can load while Node cannot reach the same instance.
export function proxyHint(env = process.env, { advise = false } = {}) {
  const { configured, optIn } = proxyEnvState(env);
  if (!configured && advise) return ' If the browser reaches the instance through a proxy, jsn needs it too: set HTTPS_PROXY (and NO_PROXY for hosts to reach directly) and start jsn with NODE_USE_ENV_PROXY=1.';
  if (!configured || optIn) return '';
  return ' HTTP_PROXY/HTTPS_PROXY is set but Node is not reading it: start jsn with NODE_USE_ENV_PROXY=1 to route requests through the proxy.';
}

export function errNetwork(cause) {
  return new AppError(
    CodeNetwork,
    `Network error: ${cause.message || cause}`,
    `Check your internet connection and instance URL.${proxyHint()}`,
    0,
    cause
  );
}

/**
 * The client stopped waiting. A timed-out request is not automatically a
 * network problem: the instance may still be working, so say that instead of
 * blaming the caller's connection.
 */
export function errTimeout(ms) {
  const error = new AppError(
    CodeNetwork,
    `The instance did not answer within ${formatTimeout(ms)}.`,
    'It may still be working on the instance. Check the result before re-running a write. '
      + 'Raise the request budget with --timeout <seconds> or JSN_HTTP_TIMEOUT; the budget covers the whole request, including the body read.'
  );
  // Callers that cancel, stop or reconcile after a timeout test this, not the wording.
  error.timedOut = true;
  return error;
}

export function formatTimeout(ms) {
  return ms >= 1000 ? `${Math.round(ms / 1000)}s` : `${ms}ms`;
}

// Credential-bearing bursts a 403 body can carry: an Authorization/Cookie
// header echoed back, a token pair from a proxy, an OAuth field. The value is
// what must never reach a log, so the key (and any scheme) is kept and the
// value replaced; redaction runs before the text is bounded or flattened.
const CREDENTIAL_KEY = 'authorization|proxy-authorization|cookie|set-cookie|x-usertoken|x-user-token|g_ck|jsessionid|access_token|refresh_token|id_token|token|password|passwd|pwd|secret|client_secret|api[_-]?key|apikey';

// A key can be bare or quoted (`password=…`, `"password": "…"`, `'token'='…'`),
// and a quoted value redacts whole, spaces included. The negative lookarounds
// keep `token` from matching inside `access_token`.
const credentialPattern = (keys, value) => new RegExp(
  `(["']?)(?<![\\w-])(${keys})(?![\\w-])\\1(\\s*[:=]\\s*)(?:(?:Bearer|Basic)\\s+)?${value}`, 'gi');
const CREDENTIAL_PAIR = credentialPattern(CREDENTIAL_KEY,
  `("(?:[^"\\\\]|\\\\.)*"|'(?:[^'\\\\]|\\\\.)*'|[^\\s,;&]+)`);
// A Cookie header carries one or more `name=value` cookies separated by `;`,
// `,` or whitespace; one `\S+` left every cookie after the first in the log.
// Pairs are consumed up to the first token that is not `name=value`, so a
// following diagnostic reason ("ACL Restricted") survives untouched.
const CREDENTIAL_COOKIE = credentialPattern('cookie|set-cookie',
  '(?!["\'])(?:[^\\s=;,]+=[^\\s;,]*)(?:[;,]?\\s+[^\\s=;,]+=[^\\s;,]*)*');

const AUTH_SCHEME = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi;

function redactCredentials(text) {
  return text
    .replace(CREDENTIAL_COOKIE, '$1$2$1$3[redacted]')
    .replace(CREDENTIAL_PAIR, '$1$2$1$3[redacted]')
    .replace(AUTH_SCHEME, '$1 [redacted]');
}

/**
 * The platform's own reason, read from its JSON error envelope.
 *
 * ServiceNow puts the distinguishing fact in `error.detail`/`error.message` —
 * "ACL Restricted", a cross-scope refusal, a field-level denial — and a bare
 * status code throws exactly that away. Only those two fields are read, each
 * credential-redacted, bounded and flattened: a 403 body can also be an HTML
 * login or proxy page, and echoing that would bury the one line that matters.
 */
function platformReason(msg, limit = 300) {
  if (typeof msg !== 'string' || !msg.startsWith('{')) return '';
  try {
    const parsed = JSON.parse(msg);
    const errObj = parsed?.error || parsed;
    const message = typeof errObj?.message === 'string' ? errObj.message.trim() : '';
    const detail = typeof errObj?.detail === 'string' ? errObj.detail.trim() : '';
    const parts = [message, detail].filter((part, index, all) => part && part !== all[index - 1]);
    return redactCredentials(parts.join(': ')).replace(/\s+/g, ' ').slice(0, limit);
  } catch {
    return '';
  }
}

const HTML_ERROR_PAGE_RE = /^\s*(?:<!--[\s\S]*?-->\s*)*(?:<!doctype\s+html\b|<html\b|<head\b|<body\b|<title\b)/i;

export function errAPI(status, msg, context = {}) {
  // A rate limit is a wait, not an API fault: keep the delay the instance sent.
  if (status === 429) return errRateLimit(context.retryAfter);
  // Authentication/authorization bodies can echo credentials. Never render them.
  if (status === 401) {
    const error = new AppError(CodeAuth, 'Authentication rejected for the active profile (HTTP 401).', 'Run: jsn auth login', 401);
    error.recovery = 'jsn auth login';
    return error;
  }
  if (status === 403) {
    // A 403 is not one thing: an ACL/role denial, a cross-scope access policy
    // refusal and a field-level deny all look alike by status and differ only
    // in the reason the instance sends with them. Surface it instead of
    // asserting the first explanation.
    const reason = platformReason(msg);
    // A business rule abort and a data policy are the table's own logic, not an ACL, and no role elevation lifts them.
    const rule = /aborted by Business Rule '(.+?)\^[0-9a-f]{32}'/.exec(reason)?.[1];
    if (rule) {
      const table = /against file '(\w+)'/.exec(reason)?.[1];
      return new AppError(CodeForbidden, `Refused by business rule "${rule}" (HTTP 403): ${reason}`,
        `The rule aborted the write; this is not an ACL or a login problem. Read it: jsn rules list${table ? ` --table ${table}` : ''} --query ${quoteShellArg(`name=${rule}`)}. The id after ^ in the reply is not the rule's sys_id.`, 403);
    }
    if (reason.includes('Data Policy Exception')) {
      return new AppError(CodeForbidden, `Refused by a data policy (HTTP 403): ${reason}`,
        'A data policy refused the write; this is not an ACL or a login problem. Supply the mandatory fields it names, or leave out the read-only ones, then retry. The policies: jsn datapolicies list --table <table> --query active=true', 403);
    }
    const base = reason
      ? 'An ACL/role, a cross-scope access policy and a field-level restriction can all refuse this way; the platform reason above says which one did. Nothing here says the login is wrong.'
      : 'This is an authorization/ACL/role problem, not a login problem. Check access to this endpoint.';
    const elevation = context.mutation ? elevationHint(context.authMethod) : '';
    return new AppError(CodeForbidden,
      reason ? `Access forbidden (HTTP 403): ${reason}` : 'Access forbidden (HTTP 403).',
      elevation ? `${base} ${elevation}` : base, 403);
  }
  if (status >= 500 && typeof msg === 'string' && HTML_ERROR_PAGE_RE.test(msg)) {
    const hint5xx = context.mutation
      ? 'The ServiceNow instance or its gateway returned an HTML error page instead of JSON (may be experiencing issues). Confirm whether the write applied before retrying.'
      : 'The ServiceNow instance or its gateway returned an HTML error page instead of JSON (may be experiencing issues). The request can be retried.';
    const error = new AppError(
      CodeAPI,
      `Instance or gateway returned HTTP ${status} (HTML error page instead of JSON).`,
      hint5xx,
      status
    );
    error.gatewayHtml = true;
    return error;
  }
  let hint = 'Check the API documentation for this endpoint.';
  if (status >= 500) {
    hint = 'The ServiceNow instance may be experiencing issues. Try again later.';
  }

  // Try to extract structured error detail from JSON API error bodies
  let displayMsg = msg;
  if (typeof msg === 'string' && (msg.startsWith('{') || msg.startsWith('['))) {
    try {
      const parsed = JSON.parse(msg);
      const errObj = parsed.error || parsed;
      const detail = errObj.detail || errObj.message || '';
      const message = errObj.message || '';

      if (detail && message) {
        displayMsg = `${message}: ${detail}`;
      } else if (detail) {
        displayMsg = detail;
      } else if (message) {
        displayMsg = message;
      }

      // Detect business rule abortion and add a hint
      if (detail && detail.includes('Business Rule')) {
        hint = 'A Business Rule rejected this operation. Check for overlapping routes, validation rules, or ACLs on this table.';
      }
    } catch {
      // Not valid JSON, use original message
    }
  }
  // "Invalid table <name>" stays first in the message: domains.js and perf-capture.js match on it.
  const table = status === 400 && /^Invalid table ([\w-]+)/.exec(displayMsg)?.[1];
  if (table) return new AppError(CodeAPI, `API error (status 400): Invalid table ${table}: no table has that name on this instance.`, unknownTableHint(table), 400);

  return new AppError(CodeAPI, `API error (status ${status}): ${displayMsg}`, hint, status);
}

// A successful status whose body is not JSON: a sleeping PDI, a proxy or
// sign-in page, or a reply cut short. Never echo the page itself.
export function errNotJSON(status, body, context = {}) {
  const next = context.mutation ? ' Confirm whether the write applied before re-running it.' : ' Then re-run the command.';
  if (!HTML_ERROR_PAGE_RE.test(body)) {
    return new AppError(CodeAPI, `The instance reply is not valid JSON (HTTP ${status}, ${Buffer.byteLength(body)} bytes).`, `The reply was cut short or is not JSON.${context.mutation ? next : ' Re-run the command.'}`, status);
  }
  const page = `The instance answered with a web page, not JSON (HTTP ${status})`;
  if (/hibernat/i.test(body)) {
    return new AppError(CodeAPI, `${page}: it is hibernating.`, `Wake it at https://developer.servicenow.com; it takes a few minutes.${next}`, status);
  }
  const title = /<title[^>]*>([^<]*)</i.exec(body)?.[1].replace(/[\s\p{Cc}]+/gu, ' ').trim().slice(0, 80);
  return new AppError(CodeAPI, `${page}${title ? `: "${title}"` : ''}.`,
    `The instance is asleep, signed out, or behind a proxy or sign-in page. Open it in a browser to see which; if it asks you to sign in, run jsn auth login.${next}`, status);
}

// The Table API answers a create or update with the record. None back (an
// empty 2xx, or a 202 from a busy session) means the write is unconfirmed.
export function errNoRecord(what) {
  return new AppError(CodeEmptyResult, `The instance sent back no record for ${what}.`,
    'It may not have run: a busy session can answer HTTP 202 with no body and skip the request. Check the record before re-running.');
}

export function errAmbiguous(resource, matches) {
  return new AppError(
    CodeAmbiguous,
    `Multiple ${resource} found matching your query`,
    `Did you mean one of: ${matches.join(', ')}?`
  );
}

/**
 * Structured error for `--get <path>` resolving to nothing.
 *
 * An unresolvable path (typo, wrong envelope shape, out-of-range index) is a
 * failure, not a value: printing `undefined` and exiting 0 made a misspelled
 * extract look like a successful empty result until the next tool in the pipe
 * tried to parse it. A path that resolves to a present null, false, 0, or ""
 * is a real value and is returned unchanged — only an unresolved path errors.
 */
export function errExtractionNotFound(path) {
  return new AppError(
    CodeExtractionNotFound,
    `No value at --get path "${path}".`,
    'Check the path against the envelope (run the same command without --get, or with --json, to see its shape). '
    + 'Present null, false, 0, and "" values are returned as-is; only an unresolvable path fails.'
  );
}

/**
 * Structured error for an action that requires confirmation
 * but no human is available to answer (non-TTY, pipes, or AI agents).
 *
 * The hint is written to be machine-parseable: an agent can read the
 * exact re-run command — target, table, pinned profile/instance — and
 * present it to its user for approval before executing. It deliberately
 * does NOT recommend permanently disabling confirmations: an approval for
 * one action is not consent to disarm the guard for every future action.
 *
 * @param {string} question — e.g. `Delete incident INC0010001?`
 * @param {string} [rerunCmd] — complete re-run command WITHOUT --yes,
 *   already shell-quoted. Empty when the caller cannot reconstruct it.
 * @param {{destructive?: boolean}} [options] — `destructive: false` for a
 *   mutation that writes instance state without removing records, so the
 *   refusal does not claim a delete.
 */
export function errConfirmationRequired(question, rerunCmd = '', { destructive = true } = {}) {
  const cmd = String(rerunCmd || '').trim();
  const lead = destructive ? 'This is a destructive action.' : 'This changes instance state.';
  const hint = cmd
    ? `${lead} Ask your user to approve this exact command, then re-run:\n  ${cmd} --yes`
    : `${lead} Ask your user to approve it, then re-run the same command with --yes.`;
  return approvable(new AppError(
    CodeConfirmationRequired,
    `${question} — confirmation required. Pass --yes only after your user approves this operation.`,
    hint
  ), '--yes');
}

/**
 * Name the approval a refusal asks for (`--force`, `--yes`, or `context` for a Global + Default capture), so jsn mcp
 * never reads it out of the wording and one accept never answers two questions.
 */
export function approvable(error, approval) {
  error.approval = approval;
  return error;
}

export function asError(err) {
  if (!err) return null;
  if (err instanceof AppError) return err;
  return new AppError('unknown', err.message || String(err));
}

export function isErrorCode(err, code) {
  return err instanceof AppError && err.code === code;
}

/**
 * ── Unified error renderer ─────────────────────────────────────────────
 * ONE place owns AppError → (stream, text, exit code). wrap()'s catch
 * block, the middleware guard (guardError/guardExit), and any future
 * entry point all route through renderAppError so the rendering can't
 * diverge again (it had: wrap checked app.output.effectiveFormat() while
 * guardError checked argv.format; 'usage' vs 'usage_error' disagreed).
 *
 * Exit-code contract (observable behavior, pinned by tests):
 *   not_found              → 1   JSON envelope on stdout in JSON mode, else stderr
 *                                "Error (not_found): …" + identifier hint
 *   extraction_not_found   → 1   JSON envelope on stdout in JSON mode, else stderr
 *   usage / usage_error    → 2   JSON envelope on stdout in JSON mode
 *                                (machine consumers), else stderr "Error (usage): …"
 *   system_error           → 3   stderr, "Error (system): …"
 *   confirmation_required  → 1   JSON envelope on stdout in JSON mode
 *                                (machine consumers), else stderr + hint
 *   any other code         → 1   JSON envelope on stdout in JSON mode, else
 *                                stderr "Error: …" + hint
 *   no string code         → 1   stderr, "Error: …"
 *
 * The JSON envelope is the SAME shape for every failure that a machine
 * consumer can hit — guardError(), the mutation middleware, parse-time
 * failures routed by cli.js, and handler-thrown AppErrors all end up here, so
 * `--json` never yields human prose on stdout and never yields a
 * success-shaped payload for a failed command.
 *
 * jsonMode resolution: prefer app.output.effectiveFormat() (respects
 * --json/--quiet/etc. shortcuts AND piped-stdout auto-detection); fall
 * back to argv.format for callers without an App (unit tests).
 */
function resolveJsonMode(app, argv) {
  if (app?.output) return ['json', 'quiet'].includes(app.output.effectiveFormat());
  return argv?.format === 'json';
}

/**
 * Render an error for the terminal/pipe.
 *
 * @param {object} err — Error with optional .code and .hint
 * @param {object} [opts]
 * @param {object} [opts.app] — App instance (format resolution, JSON envelope)
 * @param {object} [opts.argv] — yargs argv (fallback format resolution)
 * @param {string} [opts.identifier] — for not_found: the id that missed
 * @returns {{ stream: 'stdout'|'stderr', text: string|null, exitCode: number, appErr?: boolean }}
 *   text is null when the error was rendered through app.err (envelope).
 */
export function renderAppError(err, { app = null, argv = null, identifier = '' } = {}) {
  if (err.name === 'PromptCancelled') return { stream: 'stderr', text: 'Cancelled.\n', exitCode: 0 };
  const code = err.code || 'unknown';

  if (code === CodeAuth || code === CodeMfaRequired || code === CodeMfaRejected) {
    if (resolveJsonMode(app, argv) && app) return { stream: 'stdout', text: null, exitCode: 1, appErr: true };
    let text = `Error (auth): ${err.message}\n`;
    if (err.hint) text += `\nHint: ${err.hint}\n`;
    return { stream: 'stderr', text, exitCode: 1 };
  }

  if (code === CodeForbidden) {
    if (resolveJsonMode(app, argv) && app) return { stream: 'stdout', text: null, exitCode: 1, appErr: true };
    return { stream: 'stderr', text: `Error (forbidden): ${err.message}\n\nHint: ${err.hint}\n`, exitCode: 1 };
  }

  if (code === CodeConfirmationRequired) {
    // Structured error for AI agents / piped consumers: the JSON envelope
    // goes to stdout (where tooling reads) so the agent can surface the
    // decision to its user or re-run with --yes.
    if (resolveJsonMode(app, argv) && app) {
      return { stream: 'stdout', text: null, exitCode: 1, appErr: true };
    }
    let text = `Error: ${err.message}\n`;
    if (err.hint) text += `\n${err.hint}\n`;
    return { stream: 'stderr', text, exitCode: 1 };
  }

  if (err.resolution) {
    if (resolveJsonMode(app, argv) && app) return { stream: 'stdout', text: null, exitCode: 1, appErr: true };
    const lookup = err.resolution;
    const text = `Error (${code}): ${err.message}\nLookup: ${lookup.mode} ${lookup.table}.${lookup.field}; ${lookup.at_least ? 'at least ' : ''}${lookup.matches} matches.\n${err.hint ? `\nHint: ${err.hint}\n` : ''}`;
    return { stream: 'stderr', text, exitCode: 1 };
  }

  if (code === CodeNotFound) {
    // A command that knows why the identifier missed says so; the generic line
    // is only the fallback (it used to replace every command-specific hint).
    const hint = err.hint || (identifier ? `The identifier "${identifier}" was not found. Check the name or sys_id.` : '');
    if (resolveJsonMode(app, argv) && app) {
      err.hint = hint; // app.err() writes the envelope from the error itself
      return { stream: 'stdout', text: null, exitCode: 1, appErr: true };
    }
    let text = `Error (${code}): ${err.message}\n`;
    if (hint) text += `\nHint: ${hint}\n`;
    return { stream: 'stderr', text, exitCode: 1 };
  }

  if (code === CodeExtractionNotFound) {
    // Same contract as every other machine-consumable failure: a parseable
    // envelope on stdout when the caller is in JSON mode, human text on
    // stderr otherwise. Exit 1 — the command ran, the value was absent.
    if (resolveJsonMode(app, argv) && app) {
      return { stream: 'stdout', text: null, exitCode: 1, appErr: true };
    }
    let text = `Error (${code}): ${err.message}\n`;
    if (err.hint) text += `\nHint: ${err.hint}\n`;
    return { stream: 'stderr', text, exitCode: 1 };
  }

  // 'usage' is the legacy literal; CodeUsage ('usage_error') is the
  // exported constant. Both render as the usage class.
  if (code === CodeUsage || code === 'usage') {
    // Usage failures were the last split-brain case: a parse-time failure
    // exited 1 with raw prose, a middleware guard exited 2 with a JSON
    // envelope, and a handler-thrown usage error exited 2 with prose — all
    // for the same class of mistake. One renderer, one exit code (2), and a
    // structured envelope whenever the caller is in JSON mode.
    if (resolveJsonMode(app, argv) && app) {
      return { stream: 'stdout', text: null, exitCode: 2, appErr: true };
    }
    // Keep the actionable hint (the failing command's --help) in the human view
    // too — it used to be dropped on this path while every other error class
    // printed one.
    let text = `Error (usage): ${err.message}\n`;
    if (err.hint) text += `\nHint: ${err.hint}\n`;
    return { stream: 'stderr', text, exitCode: 2 };
  }

  if (code === 'system_error') {
    return { stream: 'stderr', text: `Error (system): ${err.message}\n`, exitCode: 3 };
  }

  // Only string codes are the contract: a plain Error, or a numeric code (DOMException, a child's exit), stays on stderr.
  if (typeof err.code === 'string' && resolveJsonMode(app, argv) && app) {
    return { stream: 'stdout', text: null, exitCode: 1, appErr: true };
  }
  let text = `Error: ${err.message}\n`;
  if (err.hint) text += `\nHint: ${err.hint}\n`;
  return { stream: 'stderr', text, exitCode: 1 };
}

/**
 * Node's `fetch` fails as a bare `TypeError: fetch failed` and hides the real
 * code on `cause`. Commands that do not opt into SDK normalization would print
 * that opaque line, which cannot tell a refused port from an ignored proxy.
 * Anything carrying a transport code becomes the documented network error, so
 * the connectivity advice — including the missing proxy opt-in — reaches the
 * user. Timed-out requests keep their own error, which names the budget.
 */
const TRANSPORT_CODES = new Set(['ECONNREFUSED', 'ENOTFOUND', 'ETIMEDOUT', 'ECONNRESET', 'EHOSTUNREACH', 'ENETUNREACH', 'EAI_AGAIN']);

function isTransportError(err) {
  return TRANSPORT_CODES.has(err?.cause?.code || err?.code) || /^fetch failed$/i.test(String(err?.message || ''));
}

function asNetworkError(err) {
  if (!err || err instanceof AppError || err.resolution || err.timedOut) return err;
  return isTransportError(err) ? errNetwork(err) : err;
}

/**
 * Why a fetch, or its body read, got no answer: '' when the instance did answer (`redirect: 'error'` rejects with
 * "fetch failed" too), and for a cancel or a bad argument, whose message can quote a header. A proxy's refusal sits
 * under a cause that says only "Request was cancelled.", so every cause with a code is named.
 */
export function transportReason(error, timeout) {
  if (error?.name === 'TimeoutError') return `no answer within ${formatTimeout(timeout)}`;
  if (!isTransportError(error) && error?.message !== 'terminated') return '';
  const causes = [];
  for (let cause = error.cause || error; cause && causes.length < 4; cause = cause.cause) causes.push(cause);
  if (/^(unexpected redirect|invalid \S+ header)$/i.test(causes[0].message)) return '';
  const coded = causes.filter(cause => typeof cause.code === 'string');
  return redactCredentials((coded.length ? coded : causes.slice(-1)).map(({ code, message }) =>
    !message || !code || message.includes(code) ? message || code || 'fetch failed' : `${message} (${code})`).join(': '))
    .replace(/\s+/g, ' ').trim().replace(/\.$/, '').slice(0, 300);
}

/**
 * Write a rendered error and return its exit code. wrap() sets it as
 * process.exitCode and returns; failures before dispatch exit through exitWithError.
 */
export function writeError(rawErr, opts = {}) {
  const err = asNetworkError(rawErr);
  const { app = null } = opts;
  const r = renderAppError(err, opts);
  if (r.appErr && app) {
    app.err(err);
  } else if (r.stream === 'stdout') {
    process.stdout.write(r.text);
  } else {
    process.stderr.write(r.text);
  }
  return r.exitCode;
}

export function exitWithError(rawErr, opts = {}) {
  process.exit(writeError(rawErr, opts));
}

/**
 * Format a safety-guard failure (mutation guard middleware in cli.js).
 * In JSON mode writes the documented error envelope to stdout so piped
 * consumers (`jsn ... --json | jq`) get a structured error instead of a
 * raw stderr message. Otherwise writes human text to stderr.
 * Always exits non-zero via guardExit.
 *
 * Routes through the same JSON-mode resolution as renderAppError
 * (app.output.effectiveFormat() when an App is on argv, else argv.format).
 */
export function guardError(argv, { code, message, hint = '' }) {
  if (resolveJsonMode(argv?.app, argv)) {
    return {
      stream: 'stdout',
      text: JSON.stringify({ ok: false, error: message, code, hint }) + '\n',
    };
  }
  let text = `Error: ${message}\n`;
  if (hint) text += `\n${hint}\n`;
  return { stream: 'stderr', text };
}

export function guardExit(argv, opts) {
  const { stream, text } = guardError(argv, opts);
  if (stream === 'stdout') process.stdout.write(text);
  else process.stderr.write(text);
  process.exit(opts.code === CodeUsage || opts.code === 'usage' ? 2 : 1);
}
