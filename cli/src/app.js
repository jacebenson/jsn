// App context: bundles config, auth, SDK, output, and runtime context
//
// Identity ("which instance, as whom, with what profile flags") is owned by
// the SESSION (src/session.js): the constructor resolves one from the
// config, the cli.js middleware re-applies it once --instance/--profile are
// known (applySession), and getEffectiveInstance()/requireInstance()/
// setEffectiveInstance() are thin session-backed shims kept for the many
// command handlers that already call them.

import { AuthManager, credentialStoreFor } from './auth.js';
import { createAuthRecovery } from './auth-recovery.js';
import { createSessionCache } from './auth/session-cache.js';
import { SDKClient } from './sdk.js';
import { OutputWriter, FormatAuto, FormatJSON, FormatMarkdown, FORMATS } from './output.js';
import { saveConfig, isTrustedCredentialDestination } from './config.js';
import { resolveSession, applySession, contextFromSession, requireSessionInstance } from './session.js';
import { errUsage, errAuth } from './errors.js';
import { canPrompt, canUsePicker } from './helpers.js';
import { queryDiagnostics, invalidateAfterMutation } from './query-validate.js';
import { guardMutationContext } from './mutation-context.js';
import { shortMutationContext, shortWrite, writeBackWarnings } from './write-output.js';


export class App {
  constructor(cfg) {
    this.config = cfg;
    this.output = new OutputWriter({ format: resolveFormat(cfg.format) || FormatAuto });
    this.sdk = null;
    // Resolved HTTP request budget in milliseconds. undefined keeps the
    // SDK/auth defaults, so an unconfigured run behaves exactly as before.
    this.httpTimeoutMs = undefined;
    // Back-compat field: flag-provided instance override (--instance /
    // --profile). Written by applySession only; mirrored on argv no longer.
    this._overrideInstance = null;
    // Pinned argv flags for session re-resolution after config edits
    // (auth switch / login / remove change the config under a pinned
    // --profile). Set by applySession; {} means "no flags seen".
    this._sessionArgv = {};

    // Resolve the initial session from config alone (no argv yet — the
    // middleware re-applies with argv). AuthManager is TOLD the identity:
    // it reads username/instance through this provider over the session
    // instead of reaching into config.profiles itself.
    this.session = resolveSession({}, cfg);
    this.auth = new AuthManager({
      getUsername: () => this.session?.username || null,
      getEffectiveInstance: () => this.session?.instance || '',
      getAuthMethod: () => this.session?.profile?.auth_method || null,
      getProfileName: () => this.session?.profileName || null,
      isTrustedCredentialDestination: instance => isTrustedCredentialDestination(this.config, instance,
        this._authArgv?.instance || this._sessionArgv?.instance || (this.session?.profileExplicit ? '' : this.session?.override),
        this.session?.profileExplicit ? this.session.profileName : ''),
    }, { credentialStore: credentialStoreFor(this.session?.profile) });

    if (this.session.instance) {
      this._buildSdk(this.session.instance, this.session);
    }

    this.context = { profileName: '', username: '', scope: '', updateSet: '' };
    this.loadContext();
  }

  /**
   * Apply the resolved HTTP request budget (--timeout / JSN_HTTP_TIMEOUT).
   * One policy, two clients: REST and auth/session checks must not drift.
   * undefined leaves both at their built-in defaults.
   */
  setHttpTimeout(ms) {
    this.httpTimeoutMs = ms;
    this.auth?.setHttpTimeout?.(ms);
    if (this.sdk) this.sdk.timeout = ms ?? this.sdk.timeout;
  }

  /** Build (or rebuild) the SDK client for an instance + session. */
  _buildSdk(instance, session = this.session) {
    this.sdk = new SDKClient(instance, this.auth.createProfileProvider(instance, {
      username: session?.username, authMethod: session?.profile?.auth_method,
      profileName: session?.profileName || null,
    }), {
      domain: session?.domain || '',
      includeReferenceLinks: this._authArgv?.includeReferenceLinks === true,
      username: session?.username || '',
      timeout: this.httpTimeoutMs,
      recovery: createAuthRecovery({ app: this, session }),
      sessionCache: process.env.JSN_NO_SESSION_CACHE === '1' ? null : createSessionCache({
        store: this.auth.credentialStore,
        instance,
        username: session?.username,
        profileName: session?.profileName,
        authMethod: session?.profile?.auth_method,
      }),
      canInteract: () => canUsePicker(this, this._authArgv || {}),
    });
    this.sdk.afterMetadataMutation = table => invalidateAfterMutation(this, table);
  }

  /** Build a profile-scoped SDK without leaking auth construction to commands. */
  getSDKForProfile(instance, options = {}) {
    const profile = options.profile || {};
    const providerOptions = { ...options, profileName: options.profileName ?? null };
    return new SDKClient(instance, this.auth.createProfileProvider(instance, providerOptions), {
      domain: options.domain ?? profile.domain ?? '',
      username: options.username || '',
      timeout: this.httpTimeoutMs,
      canInteract: () => canUsePicker(this, this._authArgv || {}),
    });
  }

  loadContext() {
    this.context = contextFromSession(this.session, this.config);
  }

  getEffectiveInstance() {
    return this.session?.instance || '';
  }

  // Retained for SDK consumers. Automatic context banners are retired.
  async printContextHeader() {}

  async guardMutationContext(argv) {
    this.mutationContext = await guardMutationContext(this, argv);
    if (this.sdk) this.sdk.mutationContext = this.mutationContext;
  }

  ok(data, opts = {}) {
    const diagnostics = queryDiagnostics(this.queryValidation);
    if (diagnostics.query_validation && data && typeof data === 'object' && !Array.isArray(data)) data = Object.assign(data, diagnostics, { warnings: [...(Array.isArray(data.warnings) ? data.warnings.filter(warning => !diagnostics.warnings.includes(warning)) : []), ...diagnostics.warnings] });
    else if (diagnostics.query_validation) opts = { ...opts, meta: { ...opts.meta, ...diagnostics } };
    const { data: short, omitted, wrote } = shortWrite(data, { omit: opts.omit, unconfirmed: this.unconfirmed });
    const full = this.output.wantsAll();
    // stderr has the write-back failures already; only JSON would miss them.
    const warnings = this.unconfirmed?.length && this.output.effectiveFormat() === FormatJSON ? writeBackWarnings(this.unconfirmed) : [];
    const context = { ...opts.context, ...(wrote || this.mutationContext ? { instance_url: this.getEffectiveInstance() } : {}),
      ...(this.mutationContext ? { mutation: full ? this.mutationContext : shortMutationContext(this.mutationContext) } : {}) };
    const meta = { ...opts.meta, ...(warnings.length ? { warnings: [...(opts.meta?.warnings || []), ...warnings] } : {}), ...(!full && omitted.length ? { omitted } : {}) };
    this.output.ok(full ? data : short, { ...opts, ...(Object.keys(context).length ? { context } : {}), ...(Object.keys(meta).length ? { meta } : {}) });
  }

  err(error) {
    // jsn mcp runs an approved command again, so its first refusal has to say what the guard already selected.
    if (process.env.JSN_MCP_PIN && error?.approval && this.mutationContext?.diagnostics.length) error.context ??= this.mutationContext;
    this.output.err(error);
  }

  /**
   * True only when a human can actually answer a prompt. Delegates to
   * canPrompt() so the check is "both stdio descriptors are TTYs AND no
   * agent/CI/opt-out marker is set" — a PTY allocated for an agent
   * (stdout.isTTY true, JSN_NO_PROMPTS/CI set) is NOT interactive.
   */
  isInteractive() {
    return canPrompt();
  }

  requireInstance() {
    requireSessionInstance(this.session);
  }

  requireAuth() {
    if (!this.auth.isAuthenticated()) {
      throw errAuth('Not authenticated');
    }
  }

  /**
   * Back-compat shim: override the effective instance for this command run.
   * Routes through the session resolver (rebuilds the SDK client).
   */
  setEffectiveInstance(url) {
    applySession(this, { instance: url });
  }

  /** Set (or clear with '') the domain for the active profile. */
  setDomain(domain) {
    const name = this.config.activeProfile || this.config.defaultProfile;
    if (!name) throw errUsage('No active profile to set a domain on');
    if (!this.config.profiles[name]) this.config.profiles[name] = {};
    this.config.profiles[name].domain = domain || '';
    return saveConfig(this.config);
  }

  /** Set (or clear with '') the default session domain for the active profile. */
  setSessionDomain(domain) {
    const name = this.config.activeProfile || this.config.defaultProfile;
    if (!name) throw errUsage('No active profile to set a default session domain on');
    if (!this.config.profiles[name]) this.config.profiles[name] = {};
    this.config.profiles[name].session_domain = domain || '';
    return saveConfig(this.config);
  }
}

/** A default format from config or SERVICENOW_FORMAT: a --format name or md, in any case; null when it is neither. */
export function resolveFormat(fmt) {
  if (typeof fmt !== 'string') return null;
  const name = fmt.toLowerCase();
  return name === 'md' ? FormatMarkdown : FORMATS.includes(name) ? name : null;
}
