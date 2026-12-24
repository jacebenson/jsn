// ServiceNow REST API client

import { batchRead } from './sdk-batch.js';
import { tableReadParams } from './table-read-params.js';
import { noteWrite } from './write-output.js';
import { gunzipSync } from 'node:zlib';
import { AppError, CodeAPI, CodeAuth, CodeNetwork, CodeRateLimit, errAuth, errAuthHint, errAPI, errNetwork, errNotJSON, errTimeout, errUsage } from './errors.js';
import { assertCredentialTransport, assertCredentialDestination } from './auth/transport.js';
import { fetchWaitOptions } from './http-timeout.js';
import { canPrompt, getStringField } from './helpers.js';
import { errMfaRequired, errMfaRejected, isTerminalAuthError } from './errors.js';
import { buildMfaVerificationBody, extractMfaFormTokens, loginSessionToken, normalizeTotpCode, parseLoginStatus } from './auth/mfa.js';
import { getAction, getStepTypes, createAction, updateAction, testAction } from './processflow-actions.js';
import { readSkippedBaseline, revertSkippedUpdate } from './skipped-update-provider.js';
import {
  MAX_SESSION_REPLAYS, canReplayAfterRecovery, classifyAuthRejection, safeRequestLabel, sniffLoginBody,
} from './session-recovery.js';
import {
  previewUpdateSet as previewRetrievedUpdateSet,
  commitUpdateSet as commitRetrievedUpdateSet,
  retrieveUpdateSet as retrieveRemoteUpdateSet,
  commitUpdateSets as commitRetrievedUpdateSets,
  listPreviewProblems,
} from './update-set-apply.js';

// The platform's default quota rule lets Table, Aggregate, Import Set and
// Attachment API transactions run for 60s. Stopping earlier aborts a read that
// would have answered, while the instance keeps working.
const DEFAULT_TIMEOUT = 60000;
// A background script is not a REST transaction: it runs through /sys.scripts.do
// and the platform ends a runaway one only at its four-hour cancellation. The
// 60s quota rule above does not apply to it, so using the REST default here
// would cancel legitimate loads (an import transform, a flow publish) that the
// instance would have finished. Callers that know better pass --timeout.
const BACKGROUND_SCRIPT_TIMEOUT = 300000;
/** The same limit in whole seconds, for commands that offer --timeout. */
export const BACKGROUND_SCRIPT_TIMEOUT_SECONDS = BACKGROUND_SCRIPT_TIMEOUT / 1000;
// A 429 is retried once for a GET, but never for a write and never after a
// delay longer than this: waiting minutes inside a CLI invocation is worse than
// telling the caller when to retry.
const MAX_RATE_LIMIT_WAIT = 60;
// A transient 5xx from the instance or its gateway is also retried once for a
// read-only GET after a brief pause; writes and stateful GETs are never retried.
const DEFAULT_TRANSIENT_RETRY_DELAY_MS = 1000;
const SERVER_ERROR_RETRY_DELAY_MS = 200;
const RETRYABLE_GATEWAY_STATUSES = new Set([500, 502, 503, 504]);

/**
 * Node reports every network-layer problem as "fetch failed" and hides the
 * reason in `cause`. That message cannot tell a reset from a proxy rejection or
 * a timeout, so the code is appended when one is available.
 */
function describeTransportError(error) {
  const base = error?.message || String(error);
  const code = error?.cause?.code || error?.code;
  return code && !base.includes(code) ? `${base} (${code})` : base;
}

function collectSetCookies(cookieJar, response) {
  const values = response.headers.getSetCookie?.() || [];
  const raw = Array.isArray(values) && values.length
    ? values
    : [response.headers.get('set-cookie')].filter(Boolean);
  for (const value of raw) {
    const pair = value.split(';', 1)[0].trim();
    const separator = pair.indexOf('=');
    if (separator > 0) {
      cookieJar.set(pair.slice(0, separator), pair.slice(separator + 1));
    }
  }
}

function serializeCookies(cookieJar) {
  return [...cookieJar].map(([name, value]) => `${name}=${value}`).join('; ');
}

// The API-level gate on a ws_access=false table answers 403 with a detail
// string of its own. A record or field ACL denial does not carry it, so the
// gate can be told apart from an ordinary permission failure without guessing.
const API_LEVEL_GATE = /Failed API level ACL Validation/i;

async function isApiLevelGate(response) {
  try {
    return API_LEVEL_GATE.test(await response.clone().text());
  } catch {
    return false;
  }
}

// Seconds from a Retry-After header, which is either delta-seconds or an
// HTTP-date. Anything unreadable is left undefined: never invent a wait.
function parseRetryAfter(value) {
  if (value === null || value === undefined || String(value).trim() === '') return undefined;
  const text = String(value).trim();
  if (/^\d+$/.test(text)) return Number(text);
  const at = Date.parse(text);
  return Number.isFinite(at) ? Math.max(0, Math.ceil((at - Date.now()) / 1000)) : undefined;
}

// Endpoint capability, not authentication policy: these REST surfaces can use
// header-only auth. OAuth now prefers the existing UI session even here because
// tables with ws_access=false reject Bearer while allowing the same user's UI
// session. JSN_ALWAYS_WARM_SESSION=0 opts OAuth out only on these paths;
// stateful:true, required UI endpoints and value 1 retain session precedence.
// Basic/TOTP, supplied token and GCK policies remain unchanged. Internal OAuth
// bootstrap must bypass warming to avoid recursion. See site/docs/guides/setup.md.
const STATELESS_REST_PREFIXES = ['/api/now/table/', '/api/now/stats/', '/api/now/v1/batch', '/api/now/import/'];

export function needsUiSession(url, { stateful = false, forceSession = false } = {}) {
  if (stateful || forceSession) return true;
  let pathname;
  try {
    pathname = new URL(url).pathname;
  } catch {
    return true;
  }
  return !STATELESS_REST_PREFIXES.some(prefix => pathname.startsWith(prefix));
}

// Build the sys.scripts.do POST body for background script execution.
// Extracted for testability (issue #177): maps script-mode options to the
// form fields on ServiceNow's Script Background form. Defaults preserve the
// historical behavior (rollback recording on, quota-managed transaction on).
export function buildScriptFormBody({ script, csrf, scope, rollback = true, quotaManagedTransaction = true, sandbox = false, scriptlet = false }) {
  const formBody = new URLSearchParams();
  formBody.set('script', script);
  formBody.set('sysparm_ck', csrf);
  formBody.set('runscript', 'Run script');
  formBody.set('sys_scope', scope || 'global');
  if (rollback) formBody.set('record_for_rollback', 'on');
  if (quotaManagedTransaction) formBody.set('quota_managed_transaction', 'on');
  if (sandbox) formBody.set('sandbox', 'on');
  if (scriptlet) formBody.set('scriptlet', 'on');
  return formBody;
}

/**
 * Read the CSRF token out of a platform upload form page.
 *
 * `upload.do?sysparm_target=<table>` renders a form whose hidden `sysparm_ck`
 * input is the token the multipart POST must carry; the page must also be a
 * real upload form (it posts to `/sys_upload.do` and has an `attachFile`
 * input), otherwise the caller is looking at a login page or an error page and
 * has no CSRF token at all.
 *
 * One scrape for every upload path (record XML, update-set XML, app package):
 * the token name and the form shape are the platform's, not each caller's.
 *
 * @param {string} html
 * @returns {string} the token, or '' when this is not an upload form
 */
export function parseUploadFormCSRF(html) {
  if (typeof html !== 'string') return '';
  const csrf = html.match(/name=["']sysparm_ck["'][^>]*value=["']([^"']+)["']/i)?.[1];
  if (!csrf || !/action=["']\/sys_upload\.do["']/i.test(html) || !/name=["']attachFile["']/i.test(html)) return '';
  return csrf;
}

// How long the script's request stays open after jsn stops waiting, for the platform's answer to the cancel.
const SCRIPT_CANCEL_WAIT = 15000;
// A cancelled script's whole response is the platform's one line, even when it printed before (dev485581).
const cancelledByPlatform = (output) => /^Transaction cancelled\b[^\n]*$/.test(output);

// Resolves '' once the script's request settles, or why jsn stopped waiting first.
function stopReason(run, ms, signal) {
  let timer;
  let onAbort;
  return Promise.race([
    run.then(() => '', () => ''),
    new Promise(resolve => {
      timer = setTimeout(resolve, ms, 'timeout');
      onAbort = () => resolve('interrupt');
      signal?.addEventListener('abort', onAbort, { once: true });
    }),
  ]).finally(() => { clearTimeout(timer); signal?.removeEventListener('abort', onAbort); });
}

function scriptStoppedError(stop, timeout, cancel, timeoutFlag) {
  const what = stop === 'timeout' ? `The background script was still running after ${Math.round(timeout / 1000)}s` : 'Interrupted while the background script was running';
  // The advice names a flag only when the caller's command accepts one: telling
  // a caller to pass --timeout on a command that has no such option is a dead end.
  const longer = timeoutFlag ? ` Re-run with ${timeoutFlag} if it needs longer.` : ' Re-run with a longer wait if it needs longer.';
  const outcome = {
    cancelled: `; it was cancelled on the instance (${cancel.output}).${stop === 'timeout' ? longer : ''}`,
    not_confirmed: `; jsn asked the instance to cancel it, but the cancel was not confirmed (instance answered: ${cancel.message}). It may still be running until its transaction quota ends it.`,
    failed: `; the cancel request failed (${cancel.message}), so it may still be running until its transaction quota ends it.`,
  }[cancel.status];
  const error = new AppError(stop === 'timeout' ? CodeNetwork : 'interrupted', what + outcome);
  error.cancel = cancel;
  return error;
}

// ServiceNow's load balancer drops a request it has waited five minutes for, while the script runs on. jsn leaves it running and says so.
function scriptDroppedError(ms) {
  return new AppError(
    CodeNetwork,
    `The request was dropped after ${Math.round(ms / 1000)}s (HTTP 504) before the background script finished; jsn did not cancel it, so it may still be running on the instance.`,
    'On a hosted instance ServiceNow\'s load balancer does this at 300 seconds, whatever --timeout says. Before re-running it, look for the script in sys_script_execution_history, which has its output once it finishes.',
  );
}

// A background script is not one transaction: what it wrote before the error stays, so the failure keeps the
// output and the execution id, and names the rollback when the script ran with a rollback context recorded.
function scriptFailedError(message, output, execution_id, recorded) {
  const undo = execution_id && recorded ? `\nAnything it wrote is kept; preview undoing it with jsn eval rollback ${execution_id}` : '';
  return Object.assign(new Error(message + undo), { output, execution_id });
}

// sys_user.user_password (inherited by customer_contact and other child tables) holds the stored hash, and the platform
// masks only its display value. Only a caller that names the field gets it.
function withoutPasswordHash(result, query) {
  if (/\buser_password\b/.test(query?.get('sysparm_fields') || '')) return result;
  for (const row of [result].flat()) if (row && typeof row === 'object') delete row.user_password;
  return result;
}

export class SDKClient {
  constructor(baseURL, authProvider, opts = {}) {
    this.baseURL = baseURL.replace(/\/$/, '');
    this.authProvider = authProvider;
    this.recovery = opts.recovery;
    this.timeout = opts.timeout || DEFAULT_TIMEOUT;
    this.transientRetryDelayMs = opts.transientRetryDelayMs ?? DEFAULT_TRANSIENT_RETRY_DELAY_MS;
    this.domain = opts.domain || '';
    this.includeReferenceLinks = opts.includeReferenceLinks === true;
    // Expected identity, used only to reject a recovery that lands on a
    // different account. Never serialized.
    this.username = opts.username || '';
    this.oauthCookies = null;
    this._sessionPromise = null;
    this.sessionUserToken = '';
    this._sessionFailure = null;
    this._mfaRecognized = false;
    // True only when the login response itself proved an authenticated
    // non-challenged session (status "success" plus a user token). Anonymous
    // bootstrap cookies never set it.
    this._sessionAuthenticated = false;
    // A supplied token can mint the same UI session on demand. It is opened
    // only when an instance refuses a read with the API-level gate, so tables
    // that accept Bearer keep their single-request path.
    this._tokenSession = false;
    this._tokenSessionPromise = null;
    this._tokenSessionTried = false;
    // Optional cross-process short-lived UI session store. Production wires the
    // selected credential backend; tests and internal clients omit it.
    this.sessionCache = opts.sessionCache || null;
    this.canInteract = opts.canInteract || canPrompt;
    this.promptMfaCode = opts.promptMfaCode || (async config => {
      const { mfaCode } = await import('./prompts.js');
      return mfaCode(config);
    });
    // Session state is versioned so concurrent requests can tell "my headers
    // are from the session that was just replaced" apart from "this rejection
    // is new". One recovery is in flight per client at a time.
    // True only when the current cookies/token came from the cross-process
    // cache. Such a session is recoverable by a fresh sign-in with the same
    // stored credentials when the server has since ended it.
    this._sessionFromCache = false;
    // True once this process abandoned its cache-restored session. Later
    // context reads treat the session as process-owned and may re-read once,
    // even though `_sessionFromCache` is already false.
    this._cachedSessionAbandoned = false;
    this._sessionGeneration = 0;
    this._recoveryPromise = null;
  }

  /** Resolved credential method used by the latest request, or ''. */
  resolvedAuthMethod() {
    return this._authMethod || '';
  }

  async _setAuth(req, { skipOAuthSession = false, basicSession = false, preferOAuthSession = false, oauthHeaderOnly = false } = {}) {
    if (!this.authProvider) {
      throw errAuth('No authentication configured');
    }
    let creds;
    try {
      creds = await this.authProvider.getCredentials();
    } catch (error) {
      if (error.code === CodeAuth && this.recovery?.credentialError) throw this.recovery.credentialError(error);
      throw error;
    }
    if (!creds) {
      throw errAuth('No valid credentials');
    }
    // Remember the credential family so a later 403 can explain whether this
    // session could carry a role elevation at all.
    this._authMethod = creds.auth_method;
    switch (creds.auth_method) {
      case 'basic':
        // Basic credentials may demand a login challenge even on stateless
        // REST. Only explicit internal bootstrap requests bypass this gate.
        if (this._sessionFailure) throw this._sessionFailure;
        if (!skipOAuthSession || basicSession || this._mfaRecognized) {
          const cookies = await this._warmSession();
          // The sign-in POST's own token plus its cookies are the same
          // authenticated UI session OAuth uses; such a session is preferred
          // on every route, including ws_access=false tables that reject Basic.
          // An unproven bootstrap (guest cookies, or get_user without a login
          // success) keeps the historical policy: session on required UI
          // endpoints, Basic header on stateless REST.
          const proven = this._mfaRecognized || this._sessionAuthenticated;
          if (cookies && this.sessionUserToken && (proven || !skipOAuthSession)) {
            if (proven) req.headers.delete('Authorization');
            req.headers.set('Cookie', cookies);
            req.headers.set('X-UserToken', this.sessionUserToken);
            break;
          }
        }
        if (this._mfaRecognized) throw errMfaRejected();
        req.headers.set('Authorization', 'Basic ' + Buffer.from(`${creds.username}:${creds.password}`).toString('base64'));
        break;
      case 'token':
        // A supplied token cannot open a session eagerly (there is no password
        // to sign in with), so it is opened lazily after the instance refuses
        // a read with the API-level gate. Until then the Bearer header is used.
        if (this._tokenSession && this.oauthCookies && this.sessionUserToken) {
          req.headers.delete('Authorization');
          req.headers.set('Cookie', this.oauthCookies);
          req.headers.set('X-UserToken', this.sessionUserToken);
          break;
        }
        req.headers.set('Authorization', `Bearer ${creds.access_token}`);
        break;
      case 'oauth':
        if (!skipOAuthSession || creds.auth_method === 'oauth' && preferOAuthSession) {
          const cookies = await this._warmSession();
          if (cookies && this.sessionUserToken) {
            if (creds.auth_method === 'oauth') req.headers.delete('Authorization');
            req.headers.set('Cookie', cookies);
            req.headers.set('X-UserToken', this.sessionUserToken);
            break;
          }
        }
        if (creds.auth_method === 'oauth' && oauthHeaderOnly) {
          req.headers.delete('Cookie');
          req.headers.delete('X-UserToken');
        }
        req.headers.set('Authorization', `Bearer ${creds.access_token}`);
        break;
      case 'gck':
        req.headers.set('X-UserToken', creds.access_token);
        if (creds.cookies) req.headers.set('Cookie', creds.cookies);
        break;
      default:
        throw errAuth('Unsupported authentication method');
    }
  }

  // Keep the timeout alive through body consumption for text/JSON requests.
  // Raw-response callers retain their existing timeout boundary at headers.
  async _withAuthenticatedRequest(endpoint, opts, settings, consume = (response) => response) {
    return this._performAuthenticatedRequest(endpoint, opts, settings, consume);
  }

  async _performAuthenticatedRequest(endpoint, opts, {
    timeout = this.timeout, prepare, skipOAuthSession = false, normalizeErrors = false,
    allowMutationReplay = false, stateful = false,
  }, consume = (response) => response) {
    assertCredentialDestination(endpoint, this.baseURL);
    const method = String(opts.method || 'GET').toUpperCase();
    for (let attempt = 0; attempt <= MAX_SESSION_REPLAYS; attempt++) {
      // Headers for this attempt belong to the session as it is right now.
      const generation = this._sessionGeneration;
      const controller = new AbortController();
      let timer;
      let rejection;
      try {
        const req = new Request(endpoint, { ...opts, ...fetchWaitOptions(timeout), redirect: 'error', signal: opts.signal ? AbortSignal.any([controller.signal, opts.signal]) : controller.signal });
        if (prepare) prepare(req);
        // Endpoint requirements and Basic challenge gates are unchanged. OAuth
        // additionally prefers the UI session on otherwise stateless REST unless
        // explicitly opted out. Internal bootstrap bypasses both to avoid recursion.
        const skipSession = skipOAuthSession || !needsUiSession(endpoint, {
          stateful,
          forceSession: process.env.JSN_ALWAYS_WARM_SESSION === '1',
        });
        await this._setAuth(req, {
          skipOAuthSession: skipSession,
          basicSession: !skipOAuthSession,
          preferOAuthSession: !skipOAuthSession && process.env.JSN_ALWAYS_WARM_SESSION !== '0',
          oauthHeaderOnly: !skipOAuthSession && skipSession && process.env.JSN_ALWAYS_WARM_SESSION === '0',
        });
        // Node frees a finished socket in a setImmediate; without this turn the request opens a second connection.
        await new Promise(setImmediate);
        timer = setTimeout(() => controller.abort(), timeout);
        const response = await fetch(req);
        // A supplied token reaches a ws_access=false table only through the UI
        // session it can mint. Recognise that specific gate before anything
        // else touches the body; any other 403 is returned to the caller
        // untouched. Reads only, one attempt: a mutation is never replayed and
        // never triggers a sign-in.
        if (!rejection && method === 'GET' && response.status === 403
            && this._authMethod === 'token' && !this._tokenSessionTried
            && attempt < MAX_SESSION_REPLAYS && process.env.JSN_ALWAYS_WARM_SESSION !== '0'
            && await isApiLevelGate(response)) {
          this._tokenSessionTried = true;
          if (await this._bootstrapTokenSession()) continue;
        }

        if (!skipOAuthSession && this.recovery) {
          // A 401 is definitive; only then is the body sniffed for a login
          // page. Provider bodies are cancelled, never echoed.
          rejection = classifyAuthRejection(response, {
            bodyText: response.status === 401 ? '' : await sniffLoginBody(response),
          });
        }
        if (!rejection) return await consume(response);
        // A rejected session must not be offered to a later command, whether or
        // not this request is safe to replay.
        try { this.sessionCache?.clear(); } catch { /* cache cleanup is best effort */ }
        await response.body?.cancel?.();
      } catch (err) {
        if (normalizeErrors) {
          if (err.name === 'AbortError') throw errTimeout(timeout);
          // `fetch` reports the transport failure as "fetch failed" and puts the
          // real code on `cause`, so both levels are checked before blaming the
          // connection or the proxy.
          const transportCode = err?.cause?.code || err?.code;
          if (transportCode === 'ECONNREFUSED' || transportCode === 'ENOTFOUND' || transportCode === 'ETIMEDOUT') {
            throw errNetwork(err);
          }
        }
        throw err;
      } finally {
        clearTimeout(timer);
      }
      if (attempt >= MAX_SESSION_REPLAYS) throw this._authFailure(rejection);
      // A write or stateful processor is only replayed when the rejection
      // provably happened before execution.
      if (!canReplayAfterRecovery(rejection, { method, stateful, allowMutationReplay })) {
        throw this._unsafeReplayError(rejection, endpoint, method);
      }
      // Browser renewal has its own existing hard timeout. Never leave a
      // request timeout running while waiting for the human to authenticate.
      await this._recoverSession(rejection, generation);
    }
  }

  _authFailure(rejection) {
    // The provider's error carries the actionable profile-specific guidance.
    return this.recovery?.error || errAuth(`Authentication rejected${rejection?.status ? ` (HTTP ${rejection.status})` : ''}.`);
  }

  // Replace the cached session as one unit: cookies, user token and the
  // in-flight warm-up promise cannot be mixed with a newly established one.
  _invalidateSession() {
    this.oauthCookies = null;
    this.sessionUserToken = '';
    this._sessionAuthenticated = false;
    this._sessionFromCache = false;
    this._tokenSession = false;
    this._tokenSessionTried = false;
    this._sessionPromise = null;
    this._sessionGeneration += 1;
    try { this.sessionCache?.clear(); } catch { /* cache cleanup is best effort */ }
  }

  /**
   * Open the UI session a supplied access token can mint, for tables that
   * refuse Bearer. One request: get_user carrying the token answers with the
   * session cookies and the user token together. Never persisted, and never
   * called for a mutation.
   */
  async _bootstrapTokenSession() {
    if (!this._tokenSessionPromise) {
      this._tokenSessionPromise = (async () => {
        const cookieJar = new Map();
        const login = `${this.baseURL}/angular.do?sysparm_type=get_user`;
        const response = await this._fetchWithAuth(login, { method: 'POST' });
        collectSetCookies(cookieJar, response);
        const token = response.headers.get('x-usertoken-response') || '';
        await response.body?.cancel?.();
        const cookies = serializeCookies(cookieJar);
        if (!token || !cookies) return false;
        this.sessionUserToken = token;
        this.oauthCookies = cookies;
        this._tokenSession = true;
        return true;
      })().catch(() => false).finally(() => {
        this._tokenSessionPromise = null;
      });
    }
    return this._tokenSessionPromise;
  }

  /**
   * Recover at most once for a rejection observed at `generation`.
   * Concurrent callers share the same attempt; a caller whose session was
   * already rotated by another request just replays with the new headers.
   */
  async _recoverSession(rejection, generation) {
    if (generation !== this._sessionGeneration) return true;
    const fromCache = this._sessionFromCache;
    if (!this._recoveryPromise) {
      this._recoveryPromise = (async () => {
        if (fromCache) {
          // A cached session can be dead because the server ended it. A safe
          // operation may sign in again with the same stored credentials once.
          // Removing the dead record is best effort, so do not load it back.
          this._invalidateSession();
          const cookies = await this._warmSession({ fresh: true });
          if (!cookies || !this.sessionUserToken) {
            throw this._recoveryFailure('the cached session could not be replaced');
          }
          await this._verifyRecoveredSession();
          return;
        }
        const recovered = await this.recovery.recover(rejection);
        if (!recovered) throw this._authFailure(rejection);
        this._invalidateSession();
        await this._verifyRecoveredSession();
      })().finally(() => { this._recoveryPromise = null; });
    }
    await this._recoveryPromise;
    return true;
  }

  /**
   * Prove the fresh credentials actually work over the session path the failed
   * operation needs — a cookie/CSRF session, not just a bearer probe — and
   * that they still belong to the selected identity.
   */
  async _verifyRecoveredSession() {
    assertCredentialTransport(this.baseURL);
    const params = new URLSearchParams({
      sysparm_query: 'user_name=javascript:gs.getUserName()',
      sysparm_fields: 'user_name', sysparm_limit: '1', sysparm_display_value: 'false',
    });
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeout);
    try {
      const req = new Request(`${this.baseURL}/api/now/table/sys_user?${params}`, {
        method: 'GET', headers: { Accept: 'application/json' }, redirect: 'manual', signal: controller.signal,
      });
      await this._setAuth(req);
      const response = await fetch(req);
      if (!response.ok) throw this._recoveryFailure('the re-established session was rejected');
      const payload = await response.json().catch(() => null);
      const record = Array.isArray(payload?.result) ? payload.result[0] : null;
      const field = record?.user_name;
      const verified = field && typeof field === 'object' ? (field.value ?? field.display_value) : field;
      if (!verified) throw this._recoveryFailure('the re-established session did not identify a user');
      if (this.username && String(verified) !== String(this.username)) {
        // Identity is not leaked; the selected profile is the only useful fact.
        throw this._recoveryFailure('the re-established session belongs to a different account');
      }
      return verified;
    } catch (error) {
      if (error?.code) throw error;
      if (error?.name === 'AbortError') throw this._recoveryFailure('the session verification timed out');
      throw this._recoveryFailure('the re-established session could not be verified');
    } finally {
      clearTimeout(timer);
    }
  }

  _recoveryFailure(reason) {
    const error = errAuth(`Session recovery failed: ${reason}.`);
    const base = this.recovery?.error;
    if (base) {
      error.profile = base.profile ?? null;
      if (base.recovery) error.recovery = base.recovery;
      if (base.hint) error.hint = base.hint;
    }
    return error;
  }

  _unsafeReplayError(rejection, endpoint, method) {
    const where = `${method} ${safeRequestLabel(endpoint)}`;
    const error = errAuth(
      `The session for this request expired (${rejection.kind === 'http_401' ? 'HTTP 401' : 'login page returned'}), `
      + `but JSN cannot prove the ${where} request never executed, so it was not replayed.`,
    );
    const base = this.recovery?.error;
    if (base) {
      error.profile = base.profile ?? null;
      if (base.recovery) error.recovery = base.recovery;
      error.hint = `Confirm the operation did not run, then sign in and re-run it${base.recovery ? `: ${base.recovery}` : '.'}`;
    } else {
      error.hint = 'Confirm the operation did not run, then sign in and re-run it.';
    }
    return error;
  }

  // A 403 on a mutation is the only case where elevation guidance helps:
  // reads rarely need it, and a read error should stay terse.
  _forbiddenContext(opts = {}) {
    return {
      authMethod: this._authMethod || '',
      mutation: String(opts.method || 'GET').toUpperCase() !== 'GET',
    };
  }

  // Error context taken from the response itself: a 429 carries its wait there.
  _responseContext(resp, opts = {}) {
    const context = this._forbiddenContext(opts);
    if (resp.status === 429) context.retryAfter = parseRetryAfter(resp.headers?.get?.('Retry-After'));
    return context;
  }

  // One retry for a rate-limited or transient gateway 5xx read-only GET
  // (HTML 500/502/503/504 error pages, plus 502/504 gateway statuses).
  // A 500 is retried sooner than a gateway status, which may be a restart.
  // Application-level JSON 500/503 errors, writes, and stateful GETs are
  // never replayed. A 429 wait longer than MAX_RATE_LIMIT_WAIT is reported.
  async _retryRateLimited(method, run, { stateful = false } = {}) {
    try {
      return await run();
    } catch (error) {
      const isRead = String(method || 'GET').toUpperCase() === 'GET' && !stateful;
      if (!isRead) throw error;
      let delayMs = null;
      if (error.code === CodeRateLimit && error.retryAfter <= MAX_RATE_LIMIT_WAIT) {
        delayMs = error.retryAfter * 1000;
      } else if (
        error.code === CodeAPI
        && RETRYABLE_GATEWAY_STATUSES.has(error.status)
        && (error.gatewayHtml === true || error.status === 502 || error.status === 504)
      ) {
        delayMs = error.status === 500 ? Math.min(SERVER_ERROR_RETRY_DELAY_MS, this.transientRetryDelayMs) : this.transientRetryDelayMs;
      }
      if (delayMs === null) throw error;
      if (delayMs > 0) await new Promise(resolve => setTimeout(resolve, delayMs));
      return run();
    }
  }

  async request(endpoint, opts = {}) {
    // Some provider mutations are GET-shaped. Keep this local replay policy
    // out of fetch options rather than treating their HTTP method as read-only.
    const { timeout = this.timeout, readOnly = false, stateful = false, touchLastSeen, domain = this.domain, responseMetadata, responseClock, ...requestOptions } = opts;
    if (readOnly && (requestOptions.method || 'GET').toUpperCase() !== 'GET') throw new Error('Read-only SDK requests require GET');
    return this._retryRateLimited(requestOptions.method, () => this._withAuthenticatedRequest(endpoint, requestOptions, {
      timeout,
      stateful,
      normalizeErrors: true,
      prepare: (req) => {
        req.headers.set('Accept', 'application/json');
        if (requestOptions.body && typeof requestOptions.body === 'string') {
          req.headers.set('Content-Type', 'application/json');
        }
        if (domain) req.headers.set('X-Now-Domain', domain);
      },
    }, async (resp) => {
      const body = await resp.text();
      if (!resp.ok) throw errAPI(resp.status, body || resp.statusText, this._responseContext(resp, requestOptions));
      if (responseMetadata) {
        // Invocation-local receipt, never a cache: only accept a complete safe
        // integer from this exact successful response (not an empty header).
        const count = resp.headers.get('X-Total-Count');
        responseMetadata.total = count !== null && /^\d+$/.test(count) && Number.isSafeInteger(Number(count))
          ? Number(count) : undefined;
      }
      // The instance's own time, for callers that measure ages; no count(*), unlike responseMetadata.
      if (responseClock) responseClock.date = resp.headers.get('Date') || undefined;
      if (resp.status === 204 || body === '') return null;
      let parsed;
      try { parsed = JSON.parse(body); } catch { throw errNotJSON(resp.status, body, this._forbiddenContext(requestOptions)); }

      // Preserve read-only credential-write suppression and the existing empty-body behavior.
      try {
        const shouldTouch = readOnly ? false : (touchLastSeen ?? true);
        if (shouldTouch && this.authProvider && typeof this.authProvider.touchLastSeen === 'function') {
          this.authProvider.touchLastSeen(this.baseURL);
        }
      } catch { /* non-fatal */ }
      return parsed;
    }), { stateful });
  }

  // Authentication bootstrap bypasses session warming to avoid recursion.
  async _fetchWithAuth(endpoint, opts = {}) {
    return this._withAuthenticatedRequest(endpoint, opts, { skipOAuthSession: true });
  }

  // Public raw-response seam for callers that must inspect non-2xx bodies.
  async fetchResponse(endpoint, opts = {}) {
    const { timeout = this.timeout, stateful = false, ...requestOptions } = opts;
    return this._withAuthenticatedRequest(endpoint, requestOptions, { timeout, stateful });
  }

  async rawRequest(endpoint, opts = {}) {
    const { timeout = this.timeout, stateful = false, ...requestOptions } = opts;
    return this._retryRateLimited(requestOptions.method, () => this._withAuthenticatedRequest(endpoint, requestOptions, {
      timeout, stateful, normalizeErrors: true,
      prepare: (req) => {
        if (opts.body && typeof opts.body === 'string') {
          req.headers.set('Content-Type', opts.headers?.['Content-Type'] || 'application/x-www-form-urlencoded');
        }
      },
    }, async (resp) => {
      const body = await resp.text();
      if (!resp.ok) throw errAPI(resp.status, body || resp.statusText, this._responseContext(resp, opts));
      return body;
    }), { stateful });
  }

  // Explicit opt-in; ordinary SDK methods remain unbatched.
  async batch(requests, options = {}) {
    return batchRead(this, requests, options);
  }

  async getSkippedUpdateBaseline(sysID) {
    return readSkippedBaseline(this, sysID);
  }

  async revertSkippedUpdate(sysID, modCount) {
    return revertSkippedUpdate(this, sysID, modCount);
  }

  async list(table, params = {}, opts = {}) {
    const query = tableReadParams(params, this);
    // X-Total-Count is read only when the caller asks for responseMetadata;
    // otherwise skip the platform's select count(*).
    if (opts.responseMetadata) query.delete('sysparm_no_count');
    const queryString = query.toString();
    const endpoint = `${this.baseURL}/api/now/table/${table}${queryString ? '?' + queryString : ''}`;
    const result = await this.request(endpoint, { method: 'GET', ...opts });
    return withoutPasswordHash(result?.result || [], query);
  }

  // Strict Table API seam. `list` stays best-effort for legacy callers, but a
  // 2xx response without a result array is a malformed envelope, not an empty
  // table. Capture paths use this so an unexpected body becomes an unavailable
  // source instead of a complete-looking empty inventory.
  async listStrict(table, params = {}, opts = {}) {
    const query = tableReadParams(params, this);
    if (opts.responseMetadata) query.delete('sysparm_no_count');
    const queryString = query.toString();
    const endpoint = `${this.baseURL}/api/now/table/${table}${queryString ? '?' + queryString : ''}`;
    const response = await this.request(endpoint, { method: 'GET', ...opts });
    if (!response || typeof response !== 'object' || !Array.isArray(response.result)) {
      const error = new Error(`Malformed table response for ${table}: expected a JSON envelope with a result array`);
      error.code = 'malformed_response';
      throw error;
    }
    return withoutPasswordHash(response.result, query);
  }

  async get(table, sysID) {
    const endpoint = `${this.baseURL}/api/now/table/${table}/${sysID}`;
    const result = await this.request(endpoint, { method: 'GET' });
    return withoutPasswordHash(result?.result || null);
  }

  async _guardTableMutation(table, id, data) {
    const context = this.mutationContext;
    if (!context?.verified || context.table !== table) return;
    const { assertMutationScope } = await import('./intended-context.js');
    if (id) assertMutationScope(context, (await this.get(table, id))?.sys_scope, 'Record target');
    if (data && Object.hasOwn(data, 'sys_scope')) assertMutationScope(context, data.sys_scope, 'Record payload');
  }

  async create(table, data) {
    await this._guardTableMutation(table, null, data);
    const endpoint = `${this.baseURL}/api/now/table/${table}`;
    const result = await this.request(endpoint, {
      method: 'POST',
      body: JSON.stringify(data),
    });
    if (['sys_db_object', 'sys_dictionary', 'sys_dictionary_override'].includes(table)) this.afterMetadataMutation?.(table);
    return noteWrite(withoutPasswordHash(result?.result || null), data);
  }

  async update(table, sysID, data, { method = 'PUT', inputDisplayValue = false } = {}) {
    await this._guardTableMutation(table, sysID, data);
    const endpoint = `${this.baseURL}/api/now/table/${table}/${sysID}${inputDisplayValue ? '?sysparm_input_display_value=true' : ''}`;
    const result = await this.request(endpoint, {
      method,
      body: JSON.stringify(data),
    });
    if (['sys_db_object', 'sys_dictionary', 'sys_dictionary_override'].includes(table)) this.afterMetadataMutation?.(table);
    return noteWrite(withoutPasswordHash(result?.result || null), data);
  }

  // One Basic Auth GET as the supplied account, used to prove a newly written
  // credential authenticates. A 403 still proves authentication; only a 401
  // rejects the credentials. The password is never put in an error message.
  async verifyBasicAuth({ username, password, sysID }) {
    const endpoint = `${this.baseURL}/api/now/table/sys_user/${encodeURIComponent(sysID)}?sysparm_fields=sys_id&sysparm_limit=1`;
    assertCredentialDestination(endpoint, this.baseURL);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeout);
    const scrub = text => String(text || '').split(String(password)).join('[redacted]');
    let response;
    try {
      response = await fetch(endpoint, {
        method: 'GET',
        redirect: 'error',
        headers: {
          Accept: 'application/json',
          Authorization: `Basic ${Buffer.from(`${username}:${password}`).toString('base64')}`,
        },
        signal: controller.signal,
      });
    } catch (error) {
      if (controller.signal.aborted) throw errTimeout(this.timeout);
      throw errNetwork(error);
    } finally {
      clearTimeout(timer);
    }
    if (response.status === 401) {
      let reason = 'the instance rejected the credentials';
      try {
        const text = await response.text();
        if (text.startsWith('{')) {
          const parsed = JSON.parse(text);
          const err = parsed?.error || parsed;
          const detail = [err?.message, err?.detail].filter(Boolean).join(': ').trim();
          if (detail) reason = scrub(detail).slice(0, 300);
        }
      } catch { /* a body that is not a JSON error leaves the generic reason */ }
      return { verified: false, status: 401, reason };
    }
    if (response.ok || response.status === 403) {
      await response.body?.cancel?.().catch(() => {});
      return { verified: true, status: response.status };
    }
    let body = '';
    try { body = await response.text(); } catch { /* status is still the error */ }
    throw errAPI(response.status, scrub(body));
  }

  async delete(table, sysID) {
    await this._guardTableMutation(table, sysID);
    const endpoint = `${this.baseURL}/api/now/table/${table}/${sysID}`;
    await this.request(endpoint, { method: 'DELETE' });
    if (['sys_db_object', 'sys_dictionary', 'sys_dictionary_override'].includes(table)) this.afterMetadataMutation?.(table);
  }

  // Flow Designer actions use full Process Flow documents, not table CRUD.
  getProcessFlowAction(id, scope, opts) { return getAction(this, id, scope, opts); }
  getProcessFlowStepTypes(scope) { return getStepTypes(this, scope); }
  createProcessFlowAction(scope, definition) { return createAction(this, scope, definition); }
  updateProcessFlowAction(id, scope, definition) { return updateAction(this, id, scope, definition); }
  testProcessFlowAction(id, scope, definition, outputMap, opts) { return testAction(this, id, scope, definition, outputMap, opts); }

  // ─── Attachments ───

  /**
   * List every attachment on a record, oldest first. The endpoint returns at most 1,000 rows a request.
   * @param {string} sysID - record sys_id
   * @returns {Promise<Array>} attachment metadata rows
   */
  async listAttachments(sysID) {
    const rows = [];
    for (let offset = 0; offset < 10000; offset += 1000) {
      const params = new URLSearchParams({
        sysparm_query: `table_sys_id=${sysID}^ORDERBYsys_created_on^ORDERBYsys_id`,
        sysparm_display_value: 'all',
        sysparm_fields: 'sys_id,file_name,size_bytes,content_type,hash,table_name,table_sys_id,sys_created_by,sys_created_on',
        sysparm_limit: '1000', sysparm_offset: String(offset),
      });
      const page = (await this.request(`${this.baseURL}/api/now/attachment?${params}`, { method: 'GET' }))?.result;
      if (!Array.isArray(page)) throw new AppError('malformed_response', `ServiceNow returned no attachment list for record ${sysID}.`);
      rows.push(...page);
      if (page.length < 1000) return rows;
    }
    throw new AppError('too_many_attachments', `Record ${sysID} has more than 10,000 attachments.`, 'Query them in parts: jsn records list --table sys_attachment --query table_sys_id=<record-id>');
  }

  /**
   * Read one attachment's metadata. A missing or unreadable attachment is a 404.
   * @param {string} sysID - attachment sys_id
   * @returns {Promise<object>} attachment metadata row
   */
  async getAttachmentInfo(sysID) {
    const row = (await this.request(`${this.baseURL}/api/now/attachment/${encodeURIComponent(sysID)}`, { method: 'GET' }))?.result;
    const id = row?.sys_id?.value ?? row?.sys_id;
    if (id !== sysID) throw new AppError('malformed_response', `ServiceNow did not return attachment ${sysID}.`);
    return row;
  }

  /** Delete one attachment. @param {string} sysID - attachment sys_id */
  async deleteAttachment(sysID) {
    await this.request(`${this.baseURL}/api/now/attachment/${encodeURIComponent(sysID)}`, { method: 'DELETE' });
  }

  /**
   * Download an attachment's file contents as a Buffer.
   * With maxBytes the request timeout also covers the body, and reading stops once it passes maxBytes,
   * so a result longer than maxBytes means the file is over the cap.
   * @param {string} sysID - attachment sys_id
   * @param {{maxBytes?: number}} [opts]
   * @returns {Promise<Buffer>}
   */
  async getAttachment(sysID, { maxBytes } = {}) {
    const endpoint = `${this.baseURL}/api/now/attachment/${sysID}/file`;
    const read = async (resp) => {
      if (!resp.ok) {
        throw errAPI(resp.status, String(resp.statusText), this._responseContext(resp));
      }
      if (!maxBytes) return Buffer.from(await resp.arrayBuffer());
      const chunks = [];
      let size = 0;
      for await (const chunk of resp.body ?? []) { chunks.push(chunk); if ((size += chunk.length) > maxBytes) break; }
      return Buffer.concat(chunks);
    };
    const opts = { method: 'GET', headers: { Accept: 'application/octet-stream' } };
    if (!maxBytes) return read(await this._fetchWithAuth(endpoint, opts));
    return this._withAuthenticatedRequest(endpoint, opts, { skipOAuthSession: true, normalizeErrors: true }, read);
  }

  /**
   * Upload a file as a new attachment on a record.
   * Uses ServiceNow's binary attachment endpoint so file bytes are not expanded
   * into base64 or embedded in a sys.scripts.do form body.
   * @param {string} table - parent table name (e.g. 'incident')
   * @param {string} sysID - parent record sys_id
   * @param {Buffer|string} content - file bytes or path
   * @param {string} fileName - display file name
   * @param {string} [contentType] - the type stored with the file
   * @returns {Promise<object>} created attachment row
   */
  async addAttachment(table, sysID, content, fileName, contentType = 'application/octet-stream') {
    const contentBuffer = Buffer.isBuffer(content) ? content : Buffer.from(String(content));
    const params = new URLSearchParams({
      table_name: String(table),
      table_sys_id: String(sysID),
      file_name: String(fileName),
    });
    const endpoint = `${this.baseURL}/api/now/attachment/file?${params.toString()}`;

    try {
      const response = await this.request(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': contentType },
        body: contentBuffer,
      });
      const result = response?.result;
      if (!result?.sys_id) {
        throw new Error('Attachment upload returned no attachment sys_id');
      }
      return result;
    } catch (err) {
      if (err?.status === 413) {
        throw errAPI(413, 'Attachment is too large for the ServiceNow attachment endpoint. Reduce the file size or increase the instance attachment limit.');
      }
      throw err;
    }
  }

  async getCurrentUser({ touchLastSeen = true } = {}) {
    const params = new URLSearchParams();
    params.set('sysparm_query', 'user_name=javascript:gs.getUserName()');
    params.set('sysparm_limit', '1');
    params.set('sysparm_display_value', 'all');
    params.set('sysparm_fields', 'sys_id,user_name,name');
    const records = await this.list('sys_user', params, { touchLastSeen });
    if (records.length === 0) return null;
    const r = records[0];
    return {
      sys_id: r.sys_id?.value || r.sys_id,
      user_name: r.user_name?.display_value || r.user_name,
      name: r.name?.display_value || r.name,
    };
  }

  /**
   * Resolve a scope name or sys_id to a sys_id.
   * @param {string} scope - Scope name (e.g. "sn_notif_dashboard") or sys_id
   * @returns {Promise<string|null>} The scope sys_id, or null if not found
   */
  async resolveScope(scope) {
    if (!scope) return null;
    // If it looks like a sys_id (32 hex chars), try it directly
    if (/^[0-9a-fA-F]{32}$/.test(scope)) return scope;

    const params = new URLSearchParams();
    params.set('sysparm_query', `scope=${scope}`);
    params.set('sysparm_limit', '1');
    params.set('sysparm_fields', 'sys_id,name');
    const records = await this.list('sys_scope', params);
    if (records.length === 0) return null;
    return records[0].sys_id?.value || records[0].sys_id;
  }

  // stepsOnly: a called subflow is shown by its steps alone, so its trigger, inputs, outputs and variables are not read.
  async inspectFlow(identifier, { stepsOnly = false } = {}) {
    const isSysID = identifier.length === 32 && /^[0-9a-fA-F]+$/.test(identifier);

    // 1) Resolve flow
    const flowQuery = new URLSearchParams();
    flowQuery.set('sysparm_display_value', 'all');
    flowQuery.set('sysparm_limit', '1');
    flowQuery.set('sysparm_query', isSysID ? `sys_id=${identifier}` : `name=${identifier}`);
    flowQuery.set('sysparm_fields', 'sys_id,name,active,version,type');

    const flowRecords = await this.list('sys_hub_flow', flowQuery);
    if (!flowRecords || flowRecords.length === 0) {
      const err = new Error(`flow not found: ${identifier}`);
      err.code = 'not_found';
      throw err;
    }

    const flow = flowRecords[0];
    const flowSysID = getStringField(flow, 'sys_id');
    let flowVersion = getStringField(flow, 'version');

    const inspection = {
      flow: {
        name: getStringField(flow, 'name'),
        active: getBoolField(flow, 'active'),
        version: flowVersion,
        type: getStringField(flow, 'type'),
        sysID: flowSysID,
      },
      version: {},
      payload: {},
      triggerInstances: [],
      actionInstances: [],
      flowLogicInstances: [],
      subFlowInstances: [],
      flowInputs: [],
      flowOutputs: [],
      flowVariables: [],
    };

    // 2) Prefer the ProcessFlow API — the Flow Designer UI's own source.
    //    Returns complete structure for both V2 and legacy V1 flows (the
    //    version payload field is empty for V1 flows).
    let payloadLoaded = false;
    try {
      const pfResponse = await this.request(`${this.baseURL}/api/now/processflow/flow/${flowSysID}`, { method: 'GET' });
      const pfData = pfResponse?.result?.data;
      if (isUsableFlowPayload(pfData) && !pfResponse?.result?.errorMessage) {
        inspection.payload = pfData;
        if (!inspection.flow.version) {
          const pfVersion = getStringField(pfData, 'version');
          if (pfVersion) inspection.flow.version = pfVersion;
        }
        hydrateFlowBlocks(inspection.payload);
        extractPayloadData(inspection, inspection.payload);
        payloadLoaded = true;
      }
    } catch {
      // ProcessFlow API may not exist on older instances — fall through
    }

    // 2b) Fallback: latest flow version payload
    if (!payloadLoaded) {
      const versionQuery = new URLSearchParams();
      versionQuery.set('sysparm_display_value', 'all');
      versionQuery.set('sysparm_limit', '1');
      versionQuery.set('sysparm_query', `flow=${flowSysID}^ORDERBYDESCsys_updated_on`);
      versionQuery.set('sysparm_fields', 'sys_id,flow,version,payload,sys_updated_on');

      const versionRecords = await this.list('sys_hub_flow_version', versionQuery);
      if (versionRecords && versionRecords.length > 0) {
        inspection.version = versionRecords[0];
        if (!inspection.flow.version) {
          inspection.flow.version = getStringField(versionRecords[0], 'version');
        }

        const payload = getStringField(versionRecords[0], 'payload');
        if (payload) {
          try {
            const payloadData = JSON.parse(payload);
            if (isUsableFlowPayload(payloadData)) {
              inspection.payload = payloadData;
              extractPayloadData(inspection, payloadData);
            }
          } catch {
            // ignore parse error
          }
        }
      }
    }

    // 3) Fetch trigger instances
    if (!stepsOnly) {
      const triggerQuery = new URLSearchParams();
      triggerQuery.set('sysparm_display_value', 'all');
      triggerQuery.set('sysparm_query', `flow=${flowSysID}`);
      triggerQuery.set('sysparm_fields', 'sys_id,name,trigger_type,display_text,active,trigger_definition');
      triggerQuery.set('sysparm_limit', '20');
      const triggerRecords = await this.list('sys_hub_trigger_instance', triggerQuery);
      if (triggerRecords) {
        inspection.triggerInstances = triggerRecords;
      }
    }

    // 4) Fallbacks when payload did not provide structure arrays
    if (!inspection.actionInstances || inspection.actionInstances.length === 0) {
      const actionQuery = new URLSearchParams();
      actionQuery.set('sysparm_display_value', 'all');
      actionQuery.set('sysparm_query', `flow=${flowSysID}^ORDERBYorder`);
      actionQuery.set('sysparm_fields', 'sys_id,order,name,display_text,comment,action_type');
      actionQuery.set('sysparm_limit', '200');
      const records = await this.list('sys_hub_action_instance', actionQuery);
      if (records) inspection.actionInstances = records;
    }

    if (!inspection.flowLogicInstances || inspection.flowLogicInstances.length === 0) {
      const logicTables = [
        { table: 'sys_hub_flow_logic', payloadField: 'inputs' },
        { table: 'sys_hub_flow_logic_instance_v2', payloadField: 'values' },
      ];
      for (const { table, payloadField } of logicTables) {
        const logicQuery = new URLSearchParams();
        logicQuery.set('sysparm_display_value', 'all');
        logicQuery.set('sysparm_query', `flow=${flowSysID}^ORDERBYorder`);
        logicQuery.set('sysparm_fields', `sys_id,order,name,display_text,comment,parent_ui_id,logic_definition,${payloadField}`);
        logicQuery.set('sysparm_limit', '200');
        const records = await this.list(table, logicQuery);
        if (records) {
          for (const rec of records) {
            const decoded = decodeGzipJson(rec[payloadField]);
            if (decoded) rec._decodedValues = decoded;
          }
          inspection.flowLogicInstances.push(...records);
        }
      }
      inspection.flowLogicInstances.sort((a, b) => parseOrderField(a) - parseOrderField(b));
    }

    if (!inspection.subFlowInstances || inspection.subFlowInstances.length === 0) {
      const subflowQuery = new URLSearchParams();
      subflowQuery.set('sysparm_display_value', 'all');
      subflowQuery.set('sysparm_query', `flow=${flowSysID}^ORDERBYorder`);
      subflowQuery.set('sysparm_fields', 'sys_id,order,subflow,name,display_text,comment,parent_ui_id');
      subflowQuery.set('sysparm_limit', '200');
      const records = await this.list('sys_hub_sub_flow_instance', subflowQuery);
      if (records) inspection.subFlowInstances = records;
    }

    // Inputs/Outputs fallback
    if (!stepsOnly && (!inspection.flowInputs || inspection.flowInputs.length === 0)) {
      const inputsQuery = new URLSearchParams();
      inputsQuery.set('sysparm_display_value', 'all');
      inputsQuery.set('sysparm_query', `model=${flowSysID}^ORDERBYorder`);
      inputsQuery.set('sysparm_fields', 'sys_id,name,label,type,mandatory,order');
      inputsQuery.set('sysparm_limit', '200');
      const records = await this.list('sys_hub_flow_input', inputsQuery);
      if (records) inspection.flowInputs = records;
    }

    if (!stepsOnly && (!inspection.flowOutputs || inspection.flowOutputs.length === 0)) {
      const outputsQuery = new URLSearchParams();
      outputsQuery.set('sysparm_display_value', 'all');
      outputsQuery.set('sysparm_query', `model=${flowSysID}^ORDERBYorder`);
      outputsQuery.set('sysparm_fields', 'sys_id,name,label,type,order');
      outputsQuery.set('sysparm_limit', '200');
      const records = await this.list('sys_hub_flow_output', outputsQuery);
      if (records) inspection.flowOutputs = records;
    }

    // Flow variables fallback (payload.flowVariables may be empty on legacy
    // payload shapes, but sys_hub_flow_variable rows exist for every flow).
    // Note: the table only carries name/label/order — type is empty there, so
    // prefer payload.flowVariables when available.
    if (!stepsOnly && (!inspection.flowVariables || inspection.flowVariables.length === 0)) {
      const varsQuery = new URLSearchParams();
      varsQuery.set('sysparm_display_value', 'all');
      varsQuery.set('sysparm_query', `model=${flowSysID}^ORDERBYorder`);
      // var_dictionary rows carry the replayable type, display label and
      // identity in `attributes`; `mandatory`/`read_only` are real columns.
      varsQuery.set('sysparm_fields', 'sys_id,name,element,label,internal_type,order,mandatory,read_only,attributes');
      varsQuery.set('sysparm_limit', '200');
      const records = await this.list('sys_hub_flow_variable', varsQuery);
      if (records) inspection.flowVariables = records;
    }

    await this._loadFlowCatalogRecords(inspection);
    return inspection;
  }

  async _loadFlowCatalogRecords(inspection) {
    const refs = new Map();
    const tokenRe = /([0-9a-f]{32}):([a-z_]+)/g;
    const addInputs = inputs => {
      if (!Array.isArray(inputs)) return;
      for (const input of inputs) {
        const value = getStringField(input, 'displayValue') || getStringField(input, 'value');
        for (const [, id, table] of String(value).matchAll(tokenRe)) {
          if (!refs.has(`${table}:${id}`)) refs.set(`${table}:${id}`, { id, table });
        }
      }
    };
    const walk = items => {
      if (!Array.isArray(items)) return;
      for (const item of items) {
        addInputs(item?.inputs);
        walk(item?.flowBlock);
      }
    };
    walk(inspection.actionInstances);
    walk(inspection.flowLogicInstances);
    for (const logic of inspection.flowLogicInstances) addInputs(logic?._decodedValues?.inputs);
    Object.defineProperty(inspection, 'catalogRecords', {
      value: [],
      enumerable: false,
      configurable: true,
      writable: true,
    });
    for (const { id, table } of refs.values()) {
      try {
        const params = new URLSearchParams({ sysparm_query: `sys_id=${id}`, sysparm_fields: 'sys_id,name,question_text', sysparm_display_value: 'all', sysparm_limit: '1' });
        const record = (await this.list(table, params))[0];
        if (record) inspection.catalogRecords.push({ ...record, table });
      } catch {
        // Catalog labels are optional enrichment.
      }
    }
  }

  /**
   * Resolve a custom action and return its internal step instances.
   * The action reference on sys_hub_step_instance points at the shared
   * Action Type Base, so the action definition sys_id is the query value.
   *
   * @param {string} identifier - action name or sys_id
   * @returns {Promise<{action: object, steps: object[]}|null>}
   */
  async inspectCustomAction(identifier) {
    if (!identifier) return null;
    const isSysID = /^[0-9a-fA-F]{32}$/.test(String(identifier));
    const actionQuery = new URLSearchParams();
    actionQuery.set('sysparm_display_value', 'all');
    actionQuery.set('sysparm_limit', '1');
    actionQuery.set('sysparm_query', isSysID ? `sys_id=${identifier}` : `name=${identifier}`);
    actionQuery.set('sysparm_fields', 'sys_id,name,master_snapshot,latest_snapshot,state,active');

    const actions = await this.list('sys_hub_action_type_definition', actionQuery);
    if (!actions || actions.length === 0) return null;

    const action = actions[0];
    const actionSysID = getStringField(action, 'sys_id');
    if (!actionSysID) return null;

    const stepQuery = new URLSearchParams();
    stepQuery.set('sysparm_display_value', 'all');
    stepQuery.set('sysparm_query', `action=${actionSysID}^ORDERBYorder`);
    stepQuery.set('sysparm_fields', 'sys_id,label,action,step_type,order,section,inputs,outputs,extended_inputs,extended_outputs,error_handling_type');
    stepQuery.set('sysparm_limit', '200');
    const steps = await this.list('sys_hub_step_instance', stepQuery);

    return { action, steps: steps || [] };
  }

  async aggregateCount(table, queryStr, options = {}) {
    const params = new URLSearchParams();
    params.set('sysparm_count', 'true');
    if (queryStr) params.set('sysparm_query', queryStr);
    const endpoint = `${this.baseURL}/api/now/stats/${table}?${params.toString()}`;
    const result = await this.request(endpoint, {
      method: 'GET',
      ...(options.timeout ? { timeout: options.timeout } : {}),
    });
    const stats = result?.result?.stats;
    if (options.strict === true) {
      const invalid = () => Object.assign(new Error(`Invalid aggregate count response for ${table}`), {
        code: 'invalid_aggregate_count',
      });
      let map = stats;
      if (typeof map === 'string') {
        try { map = JSON.parse(map); } catch { throw invalid(); }
      }
      if (!map || typeof map !== 'object' || Array.isArray(map)) throw invalid();
      // Preserve the direct and nested Stats shapes the forgiving path accepts.
      const candidates = Object.hasOwn(map, 'count')
        ? [map.count]
        : Object.values(map).filter(value => value && typeof value === 'object' && Object.hasOwn(value, 'count')).map(value => value.count);
      if (candidates.length !== 1) throw invalid();
      const value = candidates[0];
      if (typeof value !== 'number' && (typeof value !== 'string' || !/^\d+$/.test(value))) throw invalid();
      const count = Number(value);
      if (!Number.isSafeInteger(count) || count < 0) throw invalid();
      return count;
    }
    if (!stats) return 0;

    let statsMap = stats;
    if (typeof stats === 'string') {
      try { statsMap = JSON.parse(stats); } catch { return 0; }
    }

    if (statsMap.count != null) {
      const v = statsMap.count;
      if (typeof v === 'number') return v;
      if (typeof v === 'string') {
        const n = parseInt(v, 10);
        return isNaN(n) ? 0 : n;
      }
    }

    for (const value of Object.values(statsMap)) {
      if (value && typeof value === 'object' && value.count != null) {
        const v = value.count;
        if (typeof v === 'number') return v;
        if (typeof v === 'string') {
          const n = parseInt(v, 10);
          return isNaN(n) ? 0 : n;
        }
      }
    }

    return 0;
  }

  async aggregate(table, options = {}) {
    const params = new URLSearchParams();
    const fields = (value) => Array.isArray(value) ? value.filter(Boolean).join(',') : String(value || '');
    const groupBy = fields(options.groupBy);
    const orderBy = fields(options.orderBy);

    if (options.query) params.set('sysparm_query', options.query);
    if (options.count !== false) params.set('sysparm_count', 'true');
    if (groupBy) params.set('sysparm_group_by', groupBy);
    if (fields(options.averageFields)) params.set('sysparm_avg_fields', fields(options.averageFields));
    if (fields(options.sumFields)) params.set('sysparm_sum_fields', fields(options.sumFields));
    if (fields(options.minimumFields)) params.set('sysparm_min_fields', fields(options.minimumFields));
    if (fields(options.maximumFields)) params.set('sysparm_max_fields', fields(options.maximumFields));
    if (orderBy) params.set('sysparm_order_by', orderBy);
    if (options.having) params.set('sysparm_having', options.having);

    const endpoint = `${this.baseURL}/api/now/stats/${table}?${params.toString()}`;
    const result = await this.request(endpoint, { method: 'GET' });
    const payload = result?.result || {};
    const numericKeys = Object.keys(payload).filter(key => /^\d+$/.test(key));
    if (numericKeys.length > 0 && numericKeys.length === Object.keys(payload).length) {
      return { groups: numericKeys.sort((a, b) => Number(a) - Number(b)).map(key => payload[key]) };
    }
    return payload;
  }


  /**
   * Export an update set to XML via the fluent export endpoint.
   * Same session dance as executeScript: warm the session for cookies,
   * grab the CSRF token from sys.scripts.do, then GET the export endpoint.
   *
   * @param {string} updateSetSysId - sys_id of the sys_update_set record
   * @param {string} appSysId - sys_scope sys_id (scope of the update set)
   * @returns {Promise<string>} The update set XML document
   */
  async exportUpdateSet(updateSetSysId, appSysId = '') {
    const cookies = await this._warmSession();
    const csrfToken = await this._getScriptsPageCSRF(cookies);

    const params = new URLSearchParams();
    params.set('sysparm_ck', csrfToken);
    params.set('sysparm_sys_id', updateSetSysId);
    params.set('sysparm_app_sys_id', appSysId);

    const endpoint = `${this.baseURL}/fluent_update_set_export.do?${params.toString()}`;
    return this.rawRequest(endpoint, {
      method: 'GET',
      headers: cookies ? { Cookie: cookies } : {},
    });
  }

  /**
   * Load through the native XML upload processor, then verify the exact envelope.
   *
   * Loading is the step that changes the instance, and it is not transactional
   * with the HTTP response that reports it: `sys_upload.do` can commit the
   * retrieved update set and still fail in transport. Treating any later error
   * as "the import failed" made agents retry a load that had already happened,
   * so every failure path now re-reads for the set before deciding, and a
   * second attempt at the same XML reports what is already there instead of
   * dead-ending.
   */
  async importUpdateSet(xml, inspection, filename = 'update-set.xml') {
    const { sys_id: id, remote_sys_id: sourceID } = inspection;
    const params = new URLSearchParams({
      sysparm_query: `sys_id=${id}^ORremote_sys_id=${sourceID}`,
      sysparm_fields: 'sys_id,name,state', sysparm_limit: '2', sysparm_display_value: 'false',
    });
    const existing = await this.list('sys_remote_update_set', params);
    if (existing.length > 1) {
      throw errUsage('More than one retrieved update set matches this XML identity; refusing to guess. Inspect Retrieved Update Sets before retrying.');
    }
    if (existing.length === 1) {
      const name = getStringField(existing[0], 'name');
      // Same XML, already loaded: an interrupted or retried attempt lands here.
      // Reporting the existing set is the useful answer; refusing to overwrite
      // it is only right when the identity collides with different content.
      if (name === inspection.name) {
        const sysID = getStringField(existing[0], 'sys_id');
        const state = getStringField(existing[0], 'state');
        return {
          sys_id: sysID, state, count: inspection.count, already_loaded: true, members_verified: false,
          link: `${this.baseURL}/sys_remote_update_set.do?sys_id=${sysID}`,
        };
      }
      throw errUsage(`A retrieved update set for this XML identity already exists on the target as "${name}"; refusing to overwrite it. Inspect it before retrying.`);
    }
    // Native INSERT_OR_UPDATE must not move/overwrite a member belonging to another set.
    for (let offset = 0; offset < inspection.members.length; offset += 50) {
      const ids = inspection.members.slice(offset, offset + 50).map(member => member.sys_id).join(',');
      const existing = await this.list('sys_update_xml', new URLSearchParams({
        sysparm_query: `sys_idIN${ids}`, sysparm_fields: 'sys_id', sysparm_limit: '1',
      }));
      if (existing.length) throw errUsage('An XML member already exists on the target; refusing to overwrite or move existing updates.');
    }
    const cookies = await this._warmSession();
    const formURL = `${this.baseURL}/upload.do?sysparm_target=sys_remote_update_set`;
    const html = await this.rawRequest(formURL, { method: 'GET', headers: cookies ? { Cookie: cookies } : {} });
    const csrf = parseUploadFormCSRF(html);
    if (!csrf) {
      throw errUsage('The native XML upload form is unavailable; no XML was uploaded. Check admin access and session authentication.');
    }
    const form = new FormData();
    form.set('sysparm_ck', csrf);
    form.set('sysparm_target', 'sys_remote_update_set');
    form.set('sysparm_upload_prefix', '');
    form.set('sysparm_referring_url', 'sys_remote_update_set_list.do');
    form.set('attachFile', new Blob([xml], { type: 'application/xml' }), filename);
    // A verification disagreement is knowledge about the instance, not a lost
    // response: the upload landed and its contents are wrong. Those must stay
    // failures, so they are tagged and exempted from post-error reconciliation.
    const mismatch = (message) => {
      const error = new Error(message);
      error.verificationMismatch = true;
      return error;
    };
    try {
      await this.rawRequest(`${this.baseURL}/sys_upload.do`, { method: 'POST', body: form,
        headers: { ...(cookies ? { Cookie: cookies } : {}), 'X-UserToken': csrf, Referer: formURL },
      });
      const records = await this.list('sys_remote_update_set', params);
      if (records.length !== 1) throw mismatch('Could not identify exactly one uploaded retrieved update set');
      const record = records[0];
      const importedID = getStringField(record, 'sys_id');
      const state = getStringField(record, 'state');
      if (state !== 'loaded' || getStringField(record, 'name') !== inspection.name) throw mismatch('Uploaded update set name/state did not match the loaded export');
      const members = [];
      for (let offset = 0; ; offset += 500) {
        const page = await this.list('sys_update_xml', new URLSearchParams({
          sysparm_query: `remote_update_set=${importedID}^ORDERBYsys_id`, sysparm_limit: '500',
          sysparm_offset: String(offset), sysparm_display_value: 'false', sysparm_fields: 'sys_id,name,action',
        }));
        members.push(...page);
        if (members.length > inspection.count) throw mismatch('Uploaded update set contains unexpected extra members');
        if (page.length < 500) break;
      }
      const actual = new Map(members.map(member => [getStringField(member, 'sys_id'), member]));
      if (actual.size !== inspection.count || inspection.members.some(expected => {
        const member = actual.get(expected.sys_id);
        return !member || getStringField(member, 'name') !== expected.name || getStringField(member, 'action') !== expected.action;
      })) throw mismatch('Uploaded update set members did not match the XML export');
      return { sys_id: importedID, state, count: members.length, link: `${this.baseURL}/sys_remote_update_set.do?sys_id=${importedID}` };
    } catch (error) {
      if (error.verificationMismatch) {
        throw new AppError(CodeAPI, `XML import could not be verified: ${error.message}. It may have partially loaded; inspect Retrieved Update Sets before retrying.`, 'Inspect Retrieved Update Sets before retrying.', 0, error);
      }
      // The upload may have landed even though a request threw. Re-read for the
      // exact identity before declaring failure; an agent told "failed" retries
      // a load that already happened.
      const landed = await this.#findImportedSet(params, inspection).catch(() => null);
      if (landed) return landed;
      throw new AppError(CodeAPI, `XML import could not be verified: ${describeTransportError(error)}. It may have partially loaded, and no matching retrieved update set is visible yet.`, 'Inspect Retrieved Update Sets before retrying.', 0, error);
    }
  }

  /**
   * Find the retrieved update set this XML would have created, and report it as
   * a successful load. Returns null when nothing matching is readable, so the
   * caller can report the original failure.
   */
  async #findImportedSet(params, inspection) {
    const records = await this.list('sys_remote_update_set', params);
    if (records.length !== 1) return null;
    const record = records[0];
    if (getStringField(record, 'name') !== inspection.name) return null;
    const sysID = getStringField(record, 'sys_id');
    const members = await this.list('sys_update_xml', new URLSearchParams({
      sysparm_query: `remote_update_set=${sysID}`, sysparm_fields: 'sys_id', sysparm_limit: String(inspection.count + 1),
    }));
    return {
      sys_id: sysID,
      state: getStringField(record, 'state'),
      count: members.length,
      link: `${this.baseURL}/sys_remote_update_set.do?sys_id=${sysID}`,
      recovered_after_error: true,
      members_match_inspection: members.length === inspection.count,
    };
  }

  /**
   * Preview a loaded retrieved update set through the CICD Update Set API and
   * wait for its progress tracker. Does not commit and does not resolve
   * preview problems.
   * @param {string} sysID - sys_remote_update_set sys_id
   * @param {{timeoutMs?: number, pollMs?: number}} [opts]
   */
  async previewUpdateSet(sysID, opts = {}) {
    return previewRetrievedUpdateSet(this, sysID, opts);
  }

  /**
   * Commit a previewed retrieved update set through the CICD Update Set API and
   * wait for its progress tracker.
   * @param {string} sysID - sys_remote_update_set sys_id
   * @param {{timeoutMs?: number, pollMs?: number}} [opts]
   */
  async commitUpdateSet(sysID, opts = {}) {
    return commitRetrievedUpdateSet(this, sysID, opts);
  }

  /**
   * Retrieve a completed update set from a configured remote instance through
   * the CICD Update Set API and wait for its progress tracker. The retrieved
   * copy is left in place (`cleanup_retrieved` false) and is not previewed.
   * @param {{updateSetId: string, updateSourceId: string}} ids
   * @param {{timeoutMs?: number, pollMs?: number}} [opts]
   */
  async retrieveUpdateSet({ updateSetId, updateSourceId }, opts = {}) {
    return retrieveRemoteUpdateSet(this, { updateSetId, updateSourceId, ...opts });
  }

  /**
   * Commit several retrieved update sets in one ordered CICD request and wait
   * for its progress tracker. `force_commit` stays false.
   * @param {string[]} sysIDs - sys_remote_update_set sys_ids in commit order
   * @param {{timeoutMs?: number, pollMs?: number}} [opts]
   */
  async commitUpdateSets(sysIDs, opts = {}) {
    return commitRetrievedUpdateSets(this, sysIDs, opts);
  }

  /** Read sys_update_preview_problem rows for a retrieved update set. */
  async listUpdateSetPreviewProblems(sysID, opts = {}) {
    return listPreviewProblems(this, sysID, opts);
  }

  /**
   * Execute a background script on the ServiceNow instance via sys.scripts.do.
   * Uses a 3-step session-establishment flow compatible with OAuth tokens:
   *  1. Make a REST API call to get session cookies
   *  2. GET /sys.scripts.do with cookies to extract the CSRF token (sysparm_ck)
   *  3. POST /sys.scripts.do with the script, CSRF token, and cookies
   *
   * @param {string} script - JavaScript code to execute
   * @param {string} scope - Scope sys_id to run under ('' = global)
   * @param {object} [opts] - Script-mode flags (issue #177), mapping to the
   *   Script Background form checkboxes:
   *   - rollback (default true) → record_for_rollback
   *   - quotaManagedTransaction (default true) → quota_managed_transaction
   *   - sandbox (default false) → sandbox (KittyScript, single expression)
   *   - scriptlet (default false) → scriptlet
   *   - timeout (ms), timeoutFlag (the caller's flag, for the error's advice)
   *     and signal (AbortSignal): when either stops the wait, the script is
   *     cancelled on the instance through cancel_my_transaction.do in the same
   *     session, and the error says whether the platform confirmed it
   *     (error.cancel.status). A caller that passes no timeout waits
   *     BACKGROUND_SCRIPT_TIMEOUT (300s), not the REST client timeout: the 60s
   *     quota rule governs REST transactions, while the platform only ends a
   *     runaway /sys.scripts.do script after four hours, so the REST default
   *     would cancel legitimate loads. Every caller gets the cancel.
   *   - finished (RegExp): what the script prints when it completes. When the
   *     output matches, errors the platform logged on the way do not throw;
   *     the caller reports them.
   * @returns {Promise<string>} The script's output text
   */
  async executeScript(script, scope, opts = {}) {
    return (await this.runBackgroundScript(script, scope, opts)).output;
  }

  /** executeScript, also returning the sys_script_execution_history id the page links to (null when absent). */
  async runBackgroundScript(script, scope, opts = {}) {
    // Step 1: Warm up the session by hitting any REST API — this makes
    // ServiceNow issue session cookies for subsequent UI page requests.
    // We capture cookies to forward them (Node.js fetch() has no built-in cookie jar).
    // A captured browser session (gck) already owns these cookies and token, so
    // let the session warm-up reuse it instead of asking for a password.
    const cookies = await this._warmSession({ allowBrowserSession: true });

    // Step 2: GET /sys.scripts.do to extract the CSRF token from the HTML form.
    let csrfToken;
    try {
      csrfToken = await this._getScriptsPageCSRF(cookies);
    } catch (error) {
      if (this._authMethod === 'gck' && (error?.status === 401 || error?.status === 403)) {
        throw this._gckExpiredSessionError();
      }
      throw error;
    }

    // Step 3: POST the script with form data including the CSRF token.
    const endpoint = `${this.baseURL}/sys.scripts.do`;
    const formBody = buildScriptFormBody({
      script,
      csrf: csrfToken,
      scope,
      rollback: opts.rollback,
      quotaManagedTransaction: opts.quotaManagedTransaction,
      sandbox: opts.sandbox,
      scriptlet: opts.scriptlet,
    });

    // Every background script goes through the cancellable path. The platform
    // only cancels a runaway script after four hours, so leaving one running
    // while jsn reports a timeout lets a rerun apply the same work twice.
    // Background scripts get their own default: the 60s REST quota does not
    // bound /sys.scripts.do, so using it here would cancel work that would finish.
    const timeout = opts.timeout || BACKGROUND_SCRIPT_TIMEOUT;
    if (opts.signal?.aborted) throw new AppError('interrupted', 'Interrupted before the background script was sent; nothing ran on the instance.');
    // A cancellable request outlives the deadline so it can carry the platform's answer to a cancel.
    const drop = new AbortController();
    const sent = Date.now();
    const run = this.rawRequest(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        ...(cookies ? { Cookie: cookies } : {}),
      },
      body: formBody.toString(),
      timeout: timeout + SCRIPT_CANCEL_WAIT,
      signal: drop.signal,
    });
    const stop = await stopReason(run, timeout, opts.signal);
    if (stop) {
      const cancel = await this._cancelScript(cookies, run);
      // Once the stop is reported the request only holds the process open; the instance runs on either way.
      drop.abort();
      throw scriptStoppedError(stop, timeout, cancel, opts.timeoutFlag);
    }

    // The response body is needed twice: for the output and for the execution id.
    let html;
    try {
      html = await run;
    } catch (error) {
      if (this._authMethod === 'gck' && (error?.status === 401 || error?.status === 403)) {
        throw this._gckExpiredSessionError();
      }
      if (error?.status === 504) throw scriptDroppedError(Date.now() - sent);
      throw error;
    }
    if (this._authMethod === 'gck' && !html.includes('sysparm_ck') && /\blogin\.do\b|session_expired/i.test(html)) {
      throw this._gckExpiredSessionError();
    }
    const output = this._extractScriptOutput(html);
    const execution_id = html.match(/sys_script_execution_history\.do\?sys_id=([0-9a-f]{32})/)?.[1] || null;
    // The platform ended it (transaction quota, or an admin's kill) before it finished.
    // A rollback context is recorded unless turned off (the form's default); a sandbox run writes nothing.
    const recorded = opts.rollback !== false && !opts.sandbox;
    if (cancelledByPlatform(output)) throw scriptFailedError(`Background script was cancelled on the instance before it finished: ${output}`, output, execution_id, recorded);
    const scriptError = detectScriptError(output);
    // opts.finished: the script printed this when it completed, so a logged error it ran past (a user criteria script that threw) is the caller's to report.
    // A script that did not compile never ran, so it has nothing to roll back.
    if (scriptError && !opts.finished?.test(output)) throw scriptFailedError(`Background script failed: ${scriptError}\nScript output:\n${output}`, output, execution_id, recorded && !/^(?:Script compilation error|Javascript compiler exception):/.test(scriptError));
    return { output, execution_id };
  }

  /**
   * Fetch a record and related data from multiple tables.
   * @param {string} table - Table to query
   * @param {URLSearchParams} params - Query params for the main record
   * @param {Array<{table: string, queryField: string, queryValue: string, fields: string[], displayAs: string}>} related - Related tables to fetch
   * @returns {Promise<{_record: object, [key: string]: any}>}
   */
  async recordWithRelated(table, params, related) {
    const records = await this.list(table, params);
    if (records.length === 0) throw new Error('Record not found');

    const result = { _record: records[0] };

    // Four workers bound instance load while overlapping independent reads.
    let next = 0;
    const values = new Array(related.length);
    await Promise.all(Array.from({ length: Math.min(4, related.length) }, async () => {
      while (next < related.length) {
        const index = next++;
        const rel = related[index];
        try {
          const relParams = new URLSearchParams();
          relParams.set('sysparm_display_value', 'all');
          relParams.set('sysparm_fields', (rel.fields || []).join(','));
          relParams.set('sysparm_query', `${rel.queryField}=${rel.queryValue}`);
          relParams.set('sysparm_limit', '100');
          values[index] = await this.list(rel.table, relParams);
        } catch {
          values[index] = [];
        }
      }
    }));
    related.forEach((rel, index) => { result[rel.displayAs] = values[index]; });

    return result;
  }

  /**
   * Fetch attachments for a record.
   * @param {string} tableName - Table name (e.g. sc_req_item)
   * @param {string} tableSysID - Sys ID of the record
   * @returns {Promise<Array>}
   */
  async fetchAttachments(tableName, tableSysID) {
    const params = new URLSearchParams();
    params.set('sysparm_display_value', 'all');
    params.set('sysparm_fields', 'sys_id,file_name,sys_created_on,sys_created_by');
    params.set('sysparm_query', `table_name=${tableName}^table_sys_id=${tableSysID}`);
    return this.list('sys_attachment', params);
  }

  /**
   * Fetch catalog variables for a request item (RITM).
   * sc_item_option has no request_item column; answers link to the RITM through sc_item_option_mtom.
   * @param {string} ritmSysID - Sys ID of the request item
   * @param {number} [limit=100] - Most answers to return; one more is read to detect truncation
   * @returns {Promise<{variables: Array<{question: string, value: string}>, truncated: boolean}>}
   */
  async fetchCatalogVariables(ritmSysID, limit = 100) {
    const params = new URLSearchParams();
    params.set('sysparm_display_value', 'all');
    params.set('sysparm_fields', 'request_item,sc_item_option.item_option_new,sc_item_option.value,sc_item_option.item_option_new.variable_set.type');
    params.set('sysparm_query', `request_item=${ritmSysID}^ORDERBYsc_item_option.order`);
    params.set('sysparm_limit', String(limit + 1));

    const links = await this.listStrict('sc_item_option_mtom', params);
    const variables = [];

    for (const link of links.slice(0, limit)) {
      if (link?.request_item?.value !== ritmSysID) throw new Error(`sc_item_option_mtom returned an answer for another requested item (${link?.request_item?.value || 'none'}), so the RITM filter was not applied`);
      // Multi-row set columns also get an empty answer here; fetchMultiRowVariables reads their rows.
      if (link['sc_item_option.item_option_new.variable_set.type']?.value === 'one_to_many') continue;
      const questionField = link['sc_item_option.item_option_new'];
      const valueField = link['sc_item_option.value'];
      let question = '';
      if (questionField && typeof questionField === 'object') {
        question = questionField.display_value || '';
      }

      let value = '';
      if (valueField && typeof valueField === 'object') {
        value = valueField.display_value || valueField.value || '';
      } else if (typeof valueField === 'string') {
        value = valueField;
      }

      if (question) {
        variables.push({ question, value });
      }
    }

    return { variables, truncated: links.length > limit };
  }

  /**
   * Fetch multi-row variable set answers for a request item, grouped by set, then row.
   * @param {string} ritmSysID - Sys ID of the request item
   * @param {number} [limit=500] - Most answers (cells) to return; one more is read to detect truncation
   * @returns {Promise<{sets: Array<{set: string, rows: Array<Array<{question: string, value: string}>>}>, truncated: boolean}>}
   */
  async fetchMultiRowVariables(ritmSysID, limit = 500) {
    const params = new URLSearchParams();
    params.set('sysparm_display_value', 'all');
    params.set('sysparm_fields', 'parent_id,variable_set,row_index,item_option_new,value');
    params.set('sysparm_query', `parent_id=${ritmSysID}^parent_table_name=sc_req_item^ORDERBYvariable_set^ORDERBYrow_index^ORDERBYitem_option_new.order`);
    params.set('sysparm_limit', String(limit + 1));

    const answers = await this.listStrict('sc_multi_row_question_answer', params);
    const sets = new Map();
    for (const answer of answers.slice(0, limit)) {
      if (answer?.parent_id?.value !== ritmSysID) throw new Error(`sc_multi_row_question_answer returned an answer for another record (${answer?.parent_id?.value || 'none'}), so the RITM filter was not applied`);
      const setID = answer.variable_set?.value || '';
      if (!sets.has(setID)) sets.set(setID, { set: answer.variable_set?.display_value || setID, rows: new Map() });
      const rows = sets.get(setID).rows, rowID = answer.row_index?.value ?? '';
      if (!rows.has(rowID)) rows.set(rowID, []);
      rows.get(rowID).push({ question: answer.item_option_new?.display_value || '', value: answer.value?.display_value || answer.value?.value || '' });
    }
    return { sets: [...sets.values()].map(({ set, rows }) => ({ set, rows: [...rows.values()] })), truncated: answers.length > limit };
  }

  /**
   * Session material for channels that authorize like a browser (AMB).
   *
   * AMB does not accept bearer/basic headers on subscribe; it needs the
   * cookies and X-UserToken of a UI session. gck credentials already carry
   * them; basic/oauth profiles obtain them by warming the same session the
   * SDK uses for UI calls. A bearer-token profile that cannot warm a session
   * is an actionable error, never a silent fallback.
   */
  async ambSession() {
    assertCredentialTransport(this.baseURL);
    if (!this.authProvider) throw errAuth('No authentication configured');
    const creds = await this.authProvider.getCredentials();
    if (!creds) throw errAuth('No valid credentials');
    if (creds.auth_method === 'gck') {
      if (!creds.cookies) {
        throw errAuthHint('This gck credential has no session cookies, so AMB cannot open a channel.',
          'Re-import the browser session: jsn auth login --browser');
      }
      return { cookies: creds.cookies, userToken: creds.access_token || '', authMethod: 'gck' };
    }
    if (creds.auth_method === 'basic' || creds.auth_method === 'token' || creds.auth_method === 'oauth') {
      const cookies = await this._warmSession();
      if (!cookies) {
        throw errAuthHint(
          `${creds.auth_method} credentials could not open a UI session, which AMB requires.`,
          'Record watching needs a browser session. Run "jsn auth login --browser" and use that profile, or ask an administrator whether AMB is enabled for this account.',
        );
      }
      return { cookies, userToken: this.sessionUserToken || '', authMethod: creds.auth_method };
    }
    throw errAuthHint(`Authentication method "${creds.auth_method}" cannot open an AMB session.`,
      'Use a browser-session (gck) profile: jsn auth login --browser');
  }

  /**
   * Abandon a UI session restored from the cross-process cache and open this
   * process's own session instead.
   *
   * Every concurrent command for the same profile restores the same cached
   * session, and parallel requests on one ServiceNow UI session can temporarily
   * lose session-held state (the current user, preferences, capture picker).
   * Read-only context readers call this only after an unreadable or empty
   * answer, then re-read and keep every exact verification check. Never called
   * for a write. Returns false when the current session was not cache-restored.
   */
  async dropCachedSession() {
    if (!this._sessionFromCache) return this._cachedSessionAbandoned;
    this._cachedSessionAbandoned = true;
    this.oauthCookies = null;
    this.sessionUserToken = '';
    this._sessionAuthenticated = false;
    this._sessionFromCache = false;
    await this._warmSession({ fresh: true });
    return true;
  }

  async _warmSession({ fresh = false, allowBrowserSession = false } = {}) {
    if (this._sessionFailure) throw this._sessionFailure;
    if (this.oauthCookies) return this.oauthCookies;
    if (!this._sessionPromise) {
      this._sessionPromise = (fresh ? this._initializeSession({ allowBrowserSession }) : this._restoreOrInitializeSession({ allowBrowserSession })).catch(error => {
        if (isTerminalAuthError(error)) this._sessionFailure = error;
        throw error;
      }).finally(() => {
        this._sessionPromise = null;
      });
    }
    return this._sessionPromise;
  }

  /**
   * Reuse a short-lived session from a previous command when the selected
   * credential backend has one for this exact identity and credential material.
   * A miss or an unreadable cache falls through to a normal sign-in.
   */
  async _restoreOrInitializeSession({ allowBrowserSession = false } = {}) {
    if (!this.sessionCache) return this._initializeSession({ allowBrowserSession });
    let creds;
    try { creds = await this.authProvider.getCredentials(); } catch { return this._initializeSession({ allowBrowserSession }); }
    if (creds) {
      let cached = null;
      try { cached = this.sessionCache.load(creds) || null; } catch { /* miss */ }
      if (cached) {
        this.oauthCookies = cached.cookies;
        this.sessionUserToken = cached.userToken;
        this._sessionAuthenticated = true;
        this._sessionFromCache = true;
        return cached.cookies;
      }
    }
    return this._initializeSession({ allowBrowserSession });
  }

  /** Persist a proven session through the selected credential backend. */
  _persistSession(creds, cookies) {
    // A session opened by answering an MFA challenge is deliberately not kept
    // across processes: the next command must not silently inherit it.
    if (!this.sessionCache || !creds || this._mfaRecognized) return null;
    try {
      return this.sessionCache.save(creds, { cookies, userToken: this.sessionUserToken });
    } catch { return null; }
  }

  /**
   * Prove the OAuth-bootstrapped cookies and user token belong to an
   * authenticated user before writing them to a cross-process cache. A token
   * the instance does not accept can still mint guest cookies and a token
   * header; saving those would make a later command anonymously reuse them.
   * This probe only gates persistence; it does not change the in-process
   * session policy.
   */
  async _oauthSessionIsAuthenticated() {
    if (!this.sessionCache || !this.oauthCookies || !this.sessionUserToken) return false;
    const params = new URLSearchParams({
      sysparm_query: 'user_name=javascript:gs.getUserName()',
      sysparm_fields: 'user_name', sysparm_limit: '1', sysparm_display_value: 'false',
    });
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeout);
    try {
      const response = await fetch(new Request(`${this.baseURL}/api/now/table/sys_user?${params}`, {
        method: 'GET',
        redirect: 'manual',
        signal: controller.signal,
        headers: {
          Accept: 'application/json',
          Cookie: this.oauthCookies,
          'X-UserToken': this.sessionUserToken,
        },
      }));
      if (!response.ok) return false;
      const payload = await response.json().catch(() => null);
      const record = Array.isArray(payload?.result) ? payload.result[0] : null;
      const field = record?.user_name;
      const verified = field && typeof field === 'object' ? (field.value ?? field.display_value) : field;
      if (!verified || String(verified).toLowerCase() === 'guest') return false;
      if (this.username && String(verified) !== String(this.username)) return false;
      return true;
    } catch {
      return false;
    } finally {
      clearTimeout(timer);
    }
  }

  async _initializeSession({ allowBrowserSession = false } = {}) {
    assertCredentialTransport(this.baseURL);
    this._sessionFromCache = false;
    let challenged = false;
    let browserSession = false;
    try {
      const creds = await this.authProvider.getCredentials();
      if (!creds || typeof creds !== 'object') {
        const error = errAuth('No valid credentials were available to open a UI session.');
        error.uiSessionRefusal = true;
        throw error;
      }
      if (allowBrowserSession && creds.auth_method === 'gck') {
        // A captured browser session already *is* the UI session: the login
        // flow stored the exact cookies and X-UserToken the browser sent.
        // Warming it must reuse them as-is; signing in again would need a
        // password this profile does not have and would discard the capture.
        // A capture missing either half is unusable (expired or incomplete),
        // so refuse before any request instead of retrying as another method.
        browserSession = true;
        if (!creds.cookies || !creds.access_token) {
          const error = errAuthHint(
            'This browser-session credential has no usable cookies or user token, so the captured session has expired or was never captured.',
            'Re-capture the signed-in browser session with: jsn auth login --browser (or jsn auth refresh --browser). JSN does not sign in with a password for a browser-session profile.',
          );
          error.uiSessionRefusal = true;
          throw error;
        }
        this.sessionUserToken = creds.access_token;
        this.oauthCookies = creds.cookies;
        this._sessionAuthenticated = true;
        return this.oauthCookies;
      }
      // A token profile (or any non-OAuth profile without a working password)
      // carries no password. Before this guard, the non-OAuth path posted an
      // empty user_password to the UI login endpoint, spending real
      // failed-login attempts and risking a lockout. Refuse before any request;
      // OAuth and Basic-with-password keep their existing session bootstrap.
      if (creds.auth_method !== 'oauth' && !creds.password) {
        const method = creds.auth_method === 'token' ? 'token' : (creds.auth_method || 'selected');
        const error = errAuthHint(
          `The ${method} credential has no password, so jsn cannot open the UI session this operation requires.`,
          'No sign-in was sent, and --yes does not bypass this. Use an OAuth profile (jsn auth login) or a Basic profile with a password, or run the instance\'s Import XML manually. This refusal spends no login attempt, so retrying is safe but will not succeed. Older jsn versions could attempt an empty-password login, which counts toward glide.user.max_unlock_attempts and can lock the account; upgrade before retrying with an old binary.',
        );
        error.uiSessionRefusal = true;
        throw error;
      }
      if (creds.auth_method === 'oauth') {
        const cookieJar = new Map();
        const login = `${this.baseURL}/angular.do?sysparm_type=get_user`;
        // One request opens the session: get_user carrying the access token
        // answers with the session cookies and the user token together. The
        // 401 status is expected on a healthy instance and the token arrives in
        // the header regardless, so only a missing token counts as failure.
        // The unauthenticated seed post and the sys_scope read are gone.
        const single = await this._fetchWithAuth(login, { method: 'POST' });
        collectSetCookies(cookieJar, single);
        this.sessionUserToken = single.headers.get('x-usertoken-response') || '';
        await single.body?.cancel?.();
        if (!this.sessionUserToken) {
          // Fallback for an instance that answers the single call without a
          // token: sign the session in with an authenticated read, then ask
          // for the token again. Same sequence as before, minus the seed.
          const scopeEndpoint = `${this.baseURL}/api/now/table/sys_scope?sysparm_fields=sys_id%2Csys_class_name&sysparm_limit=1`;
          collectSetCookies(cookieJar, await this._fetchWithAuth(scopeEndpoint, {
            method: 'GET',
            headers: serializeCookies(cookieJar) ? { Cookie: serializeCookies(cookieJar) } : {},
          }));
          const finalLogin = await fetch(new Request(login, {
            redirect: 'error',
            method: 'POST',
            headers: serializeCookies(cookieJar) ? { Cookie: serializeCookies(cookieJar) } : {},
          }));
          collectSetCookies(cookieJar, finalLogin);
          this.sessionUserToken = finalLogin.headers.get('x-usertoken-response') || '';
        }
        const cookies = serializeCookies(cookieJar);
        this.oauthCookies = cookies;
        if (cookies && this.sessionUserToken && await this._oauthSessionIsAuthenticated()) {
          this._persistSession(creds, cookies);
        }
        return cookies;
      }
      const endpoint = `${this.baseURL}/angular.do`;
      const cookieJar = new Map();
      const signIn = () => this._mfaExchange('/angular.do?sysparm_type=view_form.login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          sysparm_type: 'login',
          'ni.nolog.user_password': 'true',
          user_name: creds.username,
          user_password: creds.password,
        }).toString(),
      }, cookieJar, async response => {
        const text = await response.text();
        let json = true;
        try { JSON.parse(text); } catch { json = false; }
        return { ...parseLoginStatus(text), json, headerToken: response.headers.get('x-usertoken-response') || '', httpStatus: response.status };
      });
      let loginResult = await signIn();
      // A 5xx page that is not JSON has not judged the password: sign in once more, with a fresh jar so a cookie
      // pinning the failing node is not sent back. A 401 or any JSON reply is never resent. The wait stays 200 ms
      // for every 5xx because a second failure falls back as before; a longer wait only slows the retry that works.
      if (RETRYABLE_GATEWAY_STATUSES.has(loginResult?.httpStatus) && !loginResult.json) {
        cookieJar.clear();
        await new Promise(resolve => setTimeout(resolve, Math.min(SERVER_ERROR_RETRY_DELAY_MS, this.transientRetryDelayMs)));
        // A retry that throws (reset, timeout) keeps the first reply, so the get_user fallback below still runs.
        loginResult = await signIn().catch(() => loginResult);
      }
      challenged = loginResult?.status === 'mfa_code_required';
      if (challenged) {
        this._mfaRecognized = true;
        const token = await this._completeMfaChallenge(cookieJar, creds.username);
        if (!serializeCookies(cookieJar)) throw errMfaRejected();
        this.sessionUserToken = token;
        this.oauthCookies = serializeCookies(cookieJar);
        return this.oauthCookies;
      }
      if (this._mfaRecognized) throw errMfaRejected();
      // The sign-in POST already returns the authenticated session token, so
      // no get_user round trip is needed to reach a real session. Only a
      // response that proves nothing falls back to the historical get_user
      // probe (and then, if that yields no token, to Basic headers).
      const sessionToken = loginSessionToken(loginResult, loginResult?.headerToken);
      const loginCookies = serializeCookies(cookieJar);
      if (sessionToken && loginCookies) {
        this.sessionUserToken = sessionToken;
        this._sessionAuthenticated = true;
        this.oauthCookies = loginCookies;
        this._persistSession(creds, loginCookies);
        return this.oauthCookies;
      }
      const refreshResp = await this._fetchWithAuth(`${endpoint}?sysparm_type=get_user`, {
        method: 'POST',
        headers: serializeCookies(cookieJar) ? { Cookie: serializeCookies(cookieJar) } : {},
      });
      collectSetCookies(cookieJar, refreshResp);
      this.sessionUserToken = refreshResp.headers.get('x-usertoken-response') || '';
      const cookies = serializeCookies(cookieJar);
      this.oauthCookies = cookies;
      // Only a login response that proved success is safe to reuse; a guest
      // bootstrap is not a session for this identity.
      if (this._sessionAuthenticated && cookies && this.sessionUserToken) this._persistSession(creds, cookies);
      return cookies;
    } catch (error) {
      // A refusal made before any request is the answer; do not turn it into an
      // empty cookie string that lets a caller fall through to a guest upload.
      if (error?.uiSessionRefusal) throw error;
      // A browser-session refusal is terminal for the invocation: the capture
      // cannot be repaired by trying another sign-in, so surface it unchanged.
      if (browserSession) {
        if (error?.code === CodeAuth) this._sessionFailure = error;
        throw error;
      }
      if (challenged || this._mfaRecognized) throw isTerminalAuthError(error) ? error : errMfaRejected();
      return '';
    }
  }

  // Each network exchange, including its body, has a deadline independent of
  // human code entry. The race also bounds streams that do not honor abort.
  async _mfaExchange(path, options, cookieJar, consume = response => response) {
    assertCredentialTransport(this.baseURL);
    const controller = new AbortController();
    let timer;
    const deadline = new Promise((resolve, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(errMfaRejected());
      }, this.timeout);
    });
    try {
      return await Promise.race([deadline, (async () => {
        const response = await fetch(new Request(`${this.baseURL}${path}`, {
          ...options, redirect: 'manual', signal: controller.signal,
          headers: { ...options.headers, Cookie: serializeCookies(cookieJar) },
        }));
        collectSetCookies(cookieJar, response);
        try {
          return await consume(response);
        } finally {
          if (!response.bodyUsed) await response.body?.cancel?.();
        }
      })()]);
    } finally {
      clearTimeout(timer);
    }
  }

  async _completeMfaChallenge(cookieJar, username) {
    if (!this.canInteract()) throw errMfaRequired();
    for (let attempt = 1; attempt <= 3; attempt++) {
      const code = normalizeTotpCode(await this.promptMfaCode({
        message: attempt === 1 ? 'Enter the 6-digit authenticator code:' : `Code rejected. Enter a new code (${attempt}/3):`,
      }));
      if (!code) continue;
      const tokens = await this._mfaExchange('/validate_multifactor_auth_code.do', { method: 'GET' }, cookieJar, async response => {
        if (!response.ok) throw errMfaRejected();
        return extractMfaFormTokens(await response.text());
      });
      if (!tokens.csrf || !tokens.processNonce) throw errMfaRejected();
      const accepted = await this._mfaExchange('/validate_mfa_code.do', {
        method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: buildMfaVerificationBody({ ...tokens, code }).toString(),
      }, cookieJar, response => {
        if (response.headers.get('x-mfa_token') === 'invalid') return false;
        const location = response.headers.get('location') || '';
        const destination = new URL(location, this.baseURL);
        if (response.status !== 302 || !location || destination.origin !== new URL(this.baseURL).origin
          || /login|logout|expired|multifactor|validate_mfa/i.test(destination.pathname)) throw errMfaRejected();
        return true;
      });
      if (!accepted) continue;
      const token = await this._mfaExchange('/angular.do?sysparm_type=get_user', { method: 'POST' }, cookieJar, async response => {
        const body = await response.text();
        const token = response.headers.get('x-usertoken-response');
        if (!response.ok || !token || /\bguest\b|login\.do|session_expired/i.test(body)) throw errMfaRejected();
        return token;
      });
      // A token is not identity proof. Use the same cookie/CSRF session and
      // compare the authenticated current user with the selected Basic user.
      const params = new URLSearchParams({ sysparm_query: 'user_name=javascript:gs.getUserName()',
        sysparm_fields: 'user_name', sysparm_limit: '1', sysparm_display_value: 'false' });
      await this._mfaExchange(`/api/now/table/sys_user?${params}`, {
        method: 'GET', headers: { Accept: 'application/json', 'X-UserToken': token },
      }, cookieJar, async response => {
        if (!response.ok) throw errMfaRejected();
        const payload = await response.json();
        const field = Array.isArray(payload?.result) && payload.result.length === 1 ? payload.result[0]?.user_name : null;
        const identity = typeof field === 'object' && field ? field.value : field;
        if (!username || identity !== username || identity === 'guest'
          || (this.username && identity !== this.username)) throw errMfaRejected();
      });
      return token;
    }
    throw errMfaRejected();
  }

  // One cancel_my_transaction.do in the script's session, as the UI's cancel does.
  // Only the script's own request ending with the platform's cancellation line
  // confirms it; an acknowledgement alone is not confirmation.
  async _cancelScript(cookies, run) {
    let message;
    try {
      const xml = await this.rawRequest(`${this.baseURL}/cancel_my_transaction.do?sysparm_output=xml`, {
        method: 'GET', headers: cookies ? { Cookie: cookies } : {},
      });
      message = /<message text="([^"]*)"/.exec(xml)?.[1]?.trim();
      if (!message) throw new Error('the instance gave no cancel message');
    } catch (error) {
      return { status: 'failed', message: error.message };
    }
    // The wait for the platform's answer is bounded on its own, whatever --timeout is. It holds the process open
    // itself: if the script's request is left pending with nothing open, Node would exit 0 with no output.
    let timer;
    const answer = new Promise(resolve => { timer = setTimeout(resolve, SCRIPT_CANCEL_WAIT, ''); });
    const output = this._extractScriptOutput(await Promise.race([run.catch(() => ''), answer]).finally(() => clearTimeout(timer)));
    return { status: cancelledByPlatform(output) ? 'cancelled' : 'not_confirmed', message, output };
  }

  /** A captured browser session the server no longer honors: recapture, never re-sign-in. */
  _gckExpiredSessionError() {
    return errAuthHint(
      'The captured browser session is no longer accepted by this instance; the UI page returned the login page instead.',
      'Re-capture the signed-in browser session with: jsn auth login --browser (or jsn auth refresh --browser). JSN does not sign in with a password for a browser-session profile.',
    );
  }

  async _getScriptsPageCSRF(cookies) {
    const endpoint = `${this.baseURL}/sys.scripts.do`;
    const html = await this.rawRequest(endpoint, {
      method: 'GET',
      headers: cookies ? { Cookie: cookies } : {},
    });

    // Extract <input name="sysparm_ck" type="hidden" value="TOKEN"> from HTML
    const marker = '<input name="sysparm_ck" type="hidden" value="';
    const idx = html.indexOf(marker);
    if (idx !== -1) {
      const start = idx + marker.length;
      const end = html.indexOf('"', start);
      if (end !== -1) return html.substring(start, end);
      const altEnd = html.indexOf('">', start);
      if (altEnd !== -1) return html.substring(start, altEnd);
    }

    // Fallback: try without type attribute
    const altMarker = 'name="sysparm_ck" value="';
    const altIdx = html.indexOf(altMarker);
    if (altIdx !== -1) {
      const start = altIdx + altMarker.length;
      const end = html.indexOf('"', start);
      if (end !== -1) return html.substring(start, end);
    }

    // Not authorized or couldn't extract token
    if (html.includes('not authorized') || html.includes('login.do')) {
      if (this._authMethod === 'gck') throw this._gckExpiredSessionError();
      throw new Error('Not authorized to access scripts page. Your OAuth token may not support UI sessions. Try the browser: ' + this.baseURL + '/sys.scripts.do');
    }
    throw new Error('Could not find CSRF token on scripts page (response: ' + html.substring(0, 200) + ')');
  }

  _extractScriptOutput(html) {
    // Convert <BR> and <BR/> to newlines first
    let out = html.replace(/<BR\s*\/?>/gi, '\n').replace(/<br\s*\/?>/gi, '\n');

    // Find <PRE>...</PRE> content
    const preMatch = out.match(/<PRE[^>]*>([\s\S]*?)<\/PRE>/i);
    if (preMatch) {
      out = preMatch[1];
    }

    // Strip remaining HTML tags
    out = out.replace(/<[^>]+>/g, '');

    // Clean up: decode HTML entities, trim lines
    // &amp; last, so a printed "&lt;" (sent as "&amp;lt;") stays "&lt;".
    out = out.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&amp;/g, '&');

    // Trim each line and remove empty lines
    const lines = out.split('\n').map(l => l.trim()).filter(l => l.length > 0);
    return lines.join('\n');
  }
}

function detectScriptError(output) {
  const text = String(output || '');
  // The KittyScript evaluator (`eval --sandbox`) reports a rejected expression
  // in the output stream, never as an HTTP error: "KittyScript validation
  // failed for null.null.script with error: Access to GlideRecord.insert is not
  // allowed", followed by a Java stack trace. Returning that as success made a
  // sandbox run that evaluated nothing look like a pass.
  const kitty = text.match(/KittyScript validation failed[^\n]*?with error:\s*([^\n]+)/i)
    || text.match(/Evaluator\.evaluateString\(\) problem:\s*([^\n]+)/i);
  if (kitty) return `KittyScript: ${kitty[1].replace(/:\s*com\.[\s\S]*$/, '').trim()}`;
  // Only the platform's own error lines start a line; everything a script prints carries its source ("*** Script: "),
  // so a finished script that prints a syslog message mentioning TypeError is not a failure.
  const lines = text.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  const errorLine = lines.find(line => /^(?:Script (?:execution|compilation) error:|Javascript compiler exception:|Evaluator: (?:com|org)\.[\w.$]+(?:Error|Exception)\b)/.test(line));
  return errorLine || '';
}

function getBoolField(record, field) {
  const val = record?.[field];
  if (val == null) return false;
  if (typeof val === 'boolean') return val;
  if (typeof val === 'string') return val === 'true' || val === '1';
  if (typeof val === 'object') {
    const dv = val.display_value;
    if (dv != null) return String(dv) === 'true' || String(dv) === '1';
    const v = val.value;
    if (v != null) return String(v) === 'true' || String(v) === '1';
  }
  return false;
}

function isUsableFlowPayload(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return false;
  return ['actionInstances', 'flowLogicInstances', 'subFlowInstances']
    .some(key => Array.isArray(payload[key]) && payload[key].some(item => item && typeof item === 'object' && !Array.isArray(item)));
}

function extractPayloadData(inspection, payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return;

  const actions = toMapSlice(payload.actionInstances);
  if (actions) inspection.actionInstances = actions;

  const logic = toMapSlice(payload.flowLogicInstances);
  if (logic) inspection.flowLogicInstances = logic;

  const subflows = toMapSlice(payload.subFlowInstances);
  if (subflows) inspection.subFlowInstances = subflows;

  const inputs = toMapSlice(payload.inputs);
  if (inputs) inspection.flowInputs = inputs;

  const outputs = toMapSlice(payload.outputs);
  if (outputs) inspection.flowOutputs = outputs;

  const flowVariables = toMapSlice(payload.flowVariables);
  if (flowVariables) inspection.flowVariables = flowVariables;

  const triggerInstances = payload.triggerInstances;
  if (!Array.isArray(triggerInstances) || triggerInstances.length === 0) return;

  const first = triggerInstances[0];
  if (!first || typeof first !== 'object') return;

  if (!inspection.version || typeof inspection.version !== 'object') {
    inspection.version = {};
  }

  const triggerName = getStringField(first, 'name');
  if (triggerName) inspection.version.trigger_name = triggerName;

  const triggerType = getStringField(first, 'type');
  if (triggerType) inspection.version.trigger_type = triggerType;

  if (Array.isArray(first.inputs)) {
    for (const input of first.inputs) {
      if (!input || typeof input !== 'object') continue;
      const name = getStringField(input, 'name');
      const value = getStringField(input, 'value');
      if (name === 'table' && value) inspection.version.trigger_table = value;
      if (name === 'time' && value) inspection.version.trigger_time = value;
      // Stored '' and '^EQ' stay as they are; a value that cannot be read leaves no field.
      const condition = input.value?.value ?? input.value;
      if (name === 'condition' && typeof condition === 'string') inspection.version.trigger_condition = condition;
    }
  }
}

function toMapSlice(v) {
  if (!Array.isArray(v)) return null;
  return v.filter(item => item && typeof item === 'object');
}

/**
 * The ProcessFlow API returns flow structure as flat arrays where children
 * reference their parent logic step via a `parent` / `parent_ui_id` field
 * (a uiUniqueIdentifier value). The payload-based renderer expects nested
 * `flowBlock` arrays on each logic instance. Rebuild that nesting here so
 * both data sources render identically.
 */
export function hydrateFlowBlocks(payload) {
  const blockKeys = ['actionInstances', 'flowLogicInstances', 'subFlowInstances'];
  const items = [];
  for (const key of blockKeys) {
    if (Array.isArray(payload[key])) {
      for (const item of payload[key]) {
        if (item && typeof item === 'object') items.push(item);
      }
    }
  }
  if (items.length === 0) return;

  // If the payload already has nested flowBlock arrays (version-payload
  // shape), leave it alone.
  const logicItems = Array.isArray(payload.flowLogicInstances) ? payload.flowLogicInstances : [];
  if (logicItems.some(l => l && typeof l === 'object' && Array.isArray(l.flowBlock))) return;

  // Build parent → children map keyed by uiUniqueIdentifier
  const childrenByParent = new Map();
  for (const item of items) {
    const parentId = getStringField(item, 'parent_ui_id') || getStringField(item, 'parent');
    if (!parentId) continue;
    if (!childrenByParent.has(parentId)) childrenByParent.set(parentId, []);
    childrenByParent.get(parentId).push(item);
  }

  // Attach sorted flowBlock to each logic instance
  for (const logic of logicItems) {
    if (!logic || typeof logic !== 'object') continue;
    const uid = getStringField(logic, 'uiUniqueIdentifier');
    const children = uid ? childrenByParent.get(uid) : null;
    if (Array.isArray(children) && children.length > 0) {
      children.sort((a, b) => parseOrderField(a) - parseOrderField(b));
      logic.flowBlock = children;
    }
  }
}

function parseOrderField(record) {
  const order = getStringField(record, 'order');
  const n = parseInt(order, 10);
  return isNaN(n) ? 0 : n;
}

/**
 * Decode a ServiceNow flow-logic "values" field: base64-gzip JSON.
 * Returns the parsed object, or null when the field is empty / not gzip / unparseable.
 */
export function decodeGzipJson(value) {
  if (!value) return null;
  const s = (typeof value === 'object' && value !== null)
    ? (value.value ?? value.display_value ?? '')
    : String(value);
  const trimmed = s.trim();
  if (!trimmed.startsWith('H4sI')) return null; // not gzip base64
  try {
    const decoded = gunzipSync(Buffer.from(trimmed, 'base64')).toString('utf-8');
    return JSON.parse(decoded);
  } catch {
    return null;
  }
}
