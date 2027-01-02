// OAuth 2.0 with PKCE authentication
// Credentials are stored in the OS keyring (shared with Go version via libsecret/secret-tool)
// Falls back to file-based storage when keyring is unavailable.
// Credentials are keyed by <username>@<instance> so different users on the
// same instance have separate credential slots.

import fs from 'node:fs';
import crypto from 'node:crypto';
import { password as passwordPrompt } from './prompts.js';
import { normalizeInstanceURL, isTrustedCredentialDestination } from './config.js';
import { assertCredentialTransport } from './auth/transport.js';
import { AppError, CodeNetwork, errAuth, errNotJSON, errUsage, proxyHint, transportReason } from './errors.js';
import { pendingBrowserLogin } from './browser-auth.js';
import { defaultCredentialStore } from './auth/credential-store.js';
import { bitwardenCredentialStore } from './auth/bitwarden-store.js';
import { savePKCEState, loadPKCEState, removePKCEState, getOAuthClientID, generatePKCE, buildAuthURL, REDIRECT_URI } from './auth/oauth.js';
import { parseBrowserSessionInput } from './auth/browser-session.js';
import { normalizeAuthMethod, normalizeAuthSource, sourceMethod, probeFailure, classifyProbeError, classifyCredentialState } from './auth/credential-state.js';

// A profile in one of these credential states can make authenticated calls.
// `refreshable` refreshes at point of use; see isAuthenticated().
const AUTHENTICATED_STATES = new Set(['available', 'refreshable']);

// Storage refusals are a closed vocabulary. They are reported as safe states
// here, but never as authenticated and never with the raw failure text.
function storageFailure(error) {
  const classification = error?.classification || 'secure_storage_unavailable';
  const blocked = classification === 'plaintext_requires_recovery';
  return {
    state: blocked ? 'blocked' : 'unavailable',
    storage: {
      status: blocked ? 'blocked' : 'unavailable',
      classification,
      ...(error?.storageStage ? { stage: error.storageStage } : {}),
      recovery: error?.recovery || 'Run `jsn auth login --profile <name>` to sign in again.',
    },
  };
}

// Preserve the public auth module API while implementation stays separated.
export { sanitizeKeyPart } from './auth/credential-store.js';
export { parseBrowserSessionInput } from './auth/browser-session.js';
export { classifyCredentialState } from './auth/credential-state.js';


// ─── Basic auth from environment variables ───
// SN_USERNAME / SN_PASSWORD — global credentials
// SN_<INSTANCE>_USERNAME / SN_<INSTANCE>_PASSWORD — instance-specific (e.g. SN_EXAMPLE_USERNAME)

function envVarName(instance) {
  // Normalize instance URL to an env-var-safe name
  // e.g. https://example.service-now.com → EXAMPLE
  const host = instance.replace(/https?:\/\//, '').replace(/\/.*$/, '').replace(/\.service-now\.com.*/, '').replace(/[^a-zA-Z0-9]/g, '').toUpperCase();
  return host;
}

function getBasicAuthFromEnv(instance) {
  if (!instance) {
    // Try global env vars
    const username = process.env.SN_USERNAME;
    const password = process.env.SN_PASSWORD;
    if (username && password) return { auth_method: 'basic', username, password, auth_source: 'env_basic' };
    return null;
  }

  // Try instance-specific env vars first (e.g. SN_EXAMPLE_USERNAME)
  const host = envVarName(instance);
  const instanceUser = process.env[`SN_${host}_USERNAME`];
  const instancePass = process.env[`SN_${host}_PASSWORD`];
  if (instanceUser && instancePass) return { auth_method: 'basic', username: instanceUser, password: instancePass, auth_source: 'env_basic' };

  // Fall back to global env vars
  const globalUser = process.env.SN_USERNAME;
  const globalPass = process.env.SN_PASSWORD;
  if (globalUser && globalPass) return { auth_method: 'basic', username: globalUser, password: globalPass, auth_source: 'env_basic' };

  return null;
}

function askHidden(promptText) {
  return passwordPrompt({ message: promptText });
}

/**
 * Which store a profile uses. The OS keyring is the default; `bitwarden` keeps
 * the same secret in the vault the person already unlocks. Anything else is a
 * configuration mistake, not a silent fallback.
 */
export function credentialStoreFor(profile) {
  const choice = profile?.credential_store || 'keyring';
  if (choice === 'keyring') return defaultCredentialStore;
  if (choice === 'bitwarden') return bitwardenCredentialStore;
  throw errUsage(`Unknown credential_store "${choice}". Use keyring or bitwarden.`);
}

export class AuthManager {
  /**
   * @param {object} identity — the resolved-identity provider. Production
   *   wiring (src/app.js) hands an adapter over app.session:
   *   { getUsername(), getEffectiveInstance() }. AuthManager no longer
   *   reaches into config.profiles itself — the session owns "who am I".
   *
   *   Transitional back-compat: a legacy configProvider ({ config, ...
   *   getEffectiveInstance() }) is adapted to the identity surface, so the
   *   existing test fixtures (which predate the session) keep working.
   * @param {object} options
   * @param {object} options.credentialStore — optional load/save/delete adapter;
   *   defaults to the OS keyring with file fallback.
   */
  /**
   * @param {object} options
   * @param {object} options.credentialStore
   * @param {number} [options.touchIntervalSeconds] — how long a persisted
   *   last_seen stays fresh. Bookkeeping is coalesced per identity: one load
   *   and one save per window instead of one per successful request.
   */
  constructor(identity, { credentialStore = defaultCredentialStore, touchIntervalSeconds = 300 } = {}) {
    this.touchIntervalSeconds = touchIntervalSeconds;
    // Per-identity bookkeeping state: what was last persisted, and the single
    // in-flight refresh each identity is allowed.
    this._lastSeenPersisted = new Map();
    this._refreshesInFlight = new Map();
    if (identity && identity.config && typeof identity.getUsername !== 'function') {
      const provider = identity;
      this.identity = {
        getUsername: () => {
          const cfg = provider.config;
          const name = cfg.activeProfile || cfg.defaultProfile;
          return (name && cfg.profiles?.[name]?.username) || null;
        },
        getEffectiveInstance: () => provider.getEffectiveInstance(),
        isTrustedCredentialDestination: instance => isTrustedCredentialDestination(provider.config, instance),
        getAuthMethod: () => {
          const cfg = provider.config;
          const name = cfg.activeProfile || cfg.defaultProfile;
          return cfg.profiles?.[name]?.auth_method || null;
        },
        getProfileName: () => {
          const cfg = provider.config;
          return cfg.activeProfile || cfg.defaultProfile || null;
        },
      };
    } else {
      this.identity = identity;
    }
    this.credentialStore = credentialStore;
    this.httpClient = { timeout: 30000 };
  }

  /**
   * Share the resolved HTTP request budget with session verification.
   * Browser-session checks are real requests to the instance, so they follow
   * the same knob as REST instead of keeping a private 30s constant. undefined
   * restores the built-in default.
   */
  setHttpTimeout(ms) {
    this.httpClient = { ...this.httpClient, timeout: ms ?? 30000 };
  }

  /**
   * The username for credential keying, from the resolved session identity.
   * Returns null when no profile is configured — callers fall back to bare
   * instance key for backward compatibility with legacy / no-profile usage.
   */
  _activeUsername() {
    return typeof this.identity.getUsername === 'function' ? this.identity.getUsername() || null : null;
  }

  /** The active profile name, used to scope a session record exactly. */
  _activeProfileName() {
    return typeof this.identity.getProfileName === 'function' ? this.identity.getProfileName() || null : null;
  }

  // An options object with a username property is an explicit identity,
  // including `username: undefined` which intentionally selects bare creds.
  // Omitted options retain the legacy active-user fallback.
  _usernameForOptions(options = {}) {
    return Object.hasOwn(options, 'username') ? options.username : this._activeUsername();
  }

  loadCredentials(instance, username) {
    return this.credentialStore.load(instance, username);
  }

  /**
   * Warm the secure store for several identities at once. Windows launches a
   * PowerShell process per read, so a command that inspects many profiles must
   * not pay that per profile field. Stores without a prime seam are unaffected.
   */
  primeCredentials(identities) {
    this.credentialStore.prime?.(identities);
  }

  saveCredentials(instance, credentials, username, profileName = this._activeProfileName()) {
    // Any credential material replacement invalidates every session method for
    // this exact profile: a method change (basic/oauth -> gck or back) must not
    // leave an old-method record reusable. Omitting authMethod deletes all
    // methods for this profile only; other profiles keep their own sessions.
    this.credentialStore.deleteSession?.(instance, username, profileName);
    return this.credentialStore.save(instance, credentials, username);
  }

  deleteCredentials(instance, username, profileName = this._activeProfileName(), authMethod = undefined) {
    this.credentialStore.deleteSession?.(instance, username, profileName, authMethod);
    return this.credentialStore.delete(instance, username);
  }

  getLastSeen(instance, options = {}) {
    const creds = this.loadCredentials(instance, this._usernameForOptions(options));
    return creds?.last_seen || null;
  }

  touchLastSeen(instance, options = {}) {
    const username = this._usernameForOptions(options);
    const key = this._identityKey(instance, username);
    const now = Math.floor(Date.now() / 1000);
    const persisted = this._lastSeenPersisted.get(key);
    // A request that succeeded inside the window proves exactly what the write
    // would prove, and a secure-store write is a process launch on Windows and
    // a keyring round trip everywhere else.
    if (persisted !== undefined && now - persisted < this.touchIntervalSeconds) return;
    const creds = this.credentialStore.load(instance, username);
    if (!creds) return;
    if (creds.last_seen && now - creds.last_seen < this.touchIntervalSeconds) {
      this._lastSeenPersisted.set(key, creds.last_seen);
      return;
    }
    creds.last_seen = now;
    this.credentialStore.save(instance, creds, username);
    this._lastSeenPersisted.set(key, now);
  }

  /** Identity key shared by the bookkeeping map and the refresh single-flight. */
  _identityKey(instance, username) {
    return `${instance}|${username ?? ''}`;
  }

  /**
   * Check if legacy bare-instance credentials exist (stored before
   * user@instance keying). Returns true when old-style creds are found
   * but wouldn't be picked up by the current username-scoped lookup.
   */
  hasLegacyCredentials(instance, options = {}) {
    if (!instance) return false;
    // This marker is advisory for status. A storage refusal must not turn it
    // into a hard failure of the command that displays it.
    let bareCreds;
    try { bareCreds = this.credentialStore.load(instance); }
    catch (error) { if (error?.code === 'credential_storage_error') return false; throw error; }
    if (!bareCreds) return false;
    // If active profile has a username, the bare key won't be found
    // by loadCredentials(instance, username). That's the legacy case.
    const username = this._usernameForOptions(options);
    if (!username) return false; // No username set — bare key IS the active path
    let userCreds;
    try { userCreds = this.credentialStore.load(instance, username); }
    catch (error) { if (error?.code === 'credential_storage_error') return false; throw error; }
    return !!bareCreds && !userCreds;
  }

  /**
   * Return the auth source for an instance without throwing.
   * Mirrors the auth resolution order in getCredentials().
   * For older stored credentials without auth_source, falls back
   * to the saved auth_method field.
   */
  getAuthSource(instance, options = {}) {
    const method = this._selectedMethod(options);
    if (method !== 'gck' && method !== 'basic' && process.env.SERVICENOW_OAUTH_TOKEN) return 'env_token';
    if (method !== 'gck' && method !== 'oauth' && getBasicAuthFromEnv(instance)) return 'env_basic';
    const creds = this.credentialStore.load(instance, this._usernameForOptions(options));
    if (!creds) return null;
    // A configured method is authoritative at this public boundary. Stored
    // metadata from another method must not be reported as usable source.
    if (method !== 'unconfigured') {
      const storedMethod = normalizeAuthMethod(creds.auth_method, '');
      if (creds.auth_method != null && (!storedMethod || storedMethod !== method)) return 'unavailable';
      const source = normalizeAuthSource(creds.auth_source, '');
      if (!source) return 'unavailable';
      const sourceMethod = { env_token: 'oauth', env_basic: 'basic', gck: 'gck' }[source];
      if (sourceMethod && sourceMethod !== method) return 'unavailable';
      return source;
    }
    // New creds have auth_source; older ones only have auth_method
    const source = normalizeAuthSource(creds.auth_source, '');
    if (source) return source;
    return normalizeAuthMethod(creds.auth_method, '') || 'unavailable';
  }

  /**
   * The user the selected credentials sign in as, in getCredentialsFor() order,
   * without reading stored credentials. Environment Basic credentials name
   * their own user; a supplied token's user is unknown, so it keeps the profile's.
   */
  signInUsername(instance = this.identity.getEffectiveInstance(), options = {}) {
    const method = this._selectedMethod(options);
    const envToken = (method === 'unconfigured' || method === 'oauth') && process.env.SERVICENOW_OAUTH_TOKEN;
    const envBasic = !envToken && (method === 'unconfigured' || method === 'basic') && getBasicAuthFromEnv(instance);
    return envBasic ? envBasic.username : this._usernameForOptions(options);
  }

  probeUnavailable(code) {
    return probeFailure(code, 'not_attempted');
  }

  _selectedMethod(options = {}) {
    const value = Object.hasOwn(options, 'authMethod') ? options.authMethod
      : typeof this.identity.getAuthMethod === 'function' ? this.identity.getAuthMethod() : null;
    return normalizeAuthMethod(value, 'unconfigured');
  }

  createProfileProvider(instance, options = {}) {
    return {
      getCredentials: () => options.credentials || this.getCredentialsFor(instance, options.username, options),
      touchLastSeen: () => this.touchLastSeen(instance, options),
    };
  }

  /**
   * Return only safe metadata about the selected auth method and credentials.
   * Unlike getCredentialsFor(), this never refreshes or mutates credentials.
   */
  getAuthState(instance = this.identity.getEffectiveInstance(), options = {}) {
    const configuredValue = Object.hasOwn(options, 'authMethod')
      ? options.authMethod
      : typeof this.identity.getAuthMethod === 'function'
      ? this.identity.getAuthMethod() : null;
    const configuredMethod = normalizeAuthMethod(configuredValue);
    const isConfigured = configuredMethod !== 'unconfigured';
    let method = configuredMethod;
    let classificationMethod = isConfigured ? configuredMethod : null;
    let source = 'unavailable';
    let credentials = null;
    let malformedMetadata = configuredValue != null && !isConfigured;

    if (process.env.SERVICENOW_OAUTH_TOKEN && (!isConfigured || configuredMethod === 'oauth')) {
      source = 'env_token';
      classificationMethod = 'oauth';
      credentials = { access_token: process.env.SERVICENOW_OAUTH_TOKEN };
    } else {
      const basicCredentials = getBasicAuthFromEnv(instance);
      if (basicCredentials && (!isConfigured || configuredMethod === 'basic')) {
        source = 'env_basic';
        classificationMethod = 'basic';
        credentials = basicCredentials;
      } else if (instance) {
        try {
          credentials = this.credentialStore.load(instance, this._usernameForOptions(options));
        } catch (error) {
          if (error?.code !== 'credential_storage_error') throw error;
          // Storage errors are reported, not thrown: status and
          // isAuthenticated()/isAuthenticatedFor() must stay callable. Actual
          // authenticated calls still fail loudly through getCredentialsFor().
          return {
            auth_method: method,
            auth_source: 'unavailable',
            ...storageFailure(error),
          };
        }
        if (credentials) {
          if (credentials.auth_method != null) {
            const storedMethod = normalizeAuthMethod(credentials.auth_method, '');
            if (!storedMethod) malformedMetadata = true;
            else if (isConfigured && storedMethod !== configuredMethod) malformedMetadata = true;
            else if (!isConfigured) classificationMethod = storedMethod;
          }
          if (credentials.auth_source != null) {
            const storedSource = normalizeAuthSource(credentials.auth_source, '');
            if (storedSource) source = storedSource;
            else {
              source = 'unavailable';
              malformedMetadata = true;
            }
            if (storedSource && isConfigured && sourceMethod(storedSource)
              && sourceMethod(storedSource) !== configuredMethod) {
              source = 'unavailable';
              malformedMetadata = true;
            }
          }
        }
      }
    }

    const state = malformedMetadata
      ? 'malformed'
      : classificationMethod
        ? classifyCredentialState(credentials, classificationMethod)
        : credentials ? 'malformed' : 'missing';
    return {
      auth_method: method,
      auth_source: normalizeAuthSource(source, 'unavailable'),
      state,
    };
  }

  /**
   * Perform one read-only authenticated current-user request and classify only
   * safe lifecycle outcomes. The SDK is injected to keep this seam independent
   * of command wiring and to make the selected auth path explicit.
   */
  async probeCurrentUser(instance = this.identity.getEffectiveInstance(), sdk, options = {}) {
    const authState = this.getAuthState(instance, options);
    // A storage refusal is not a probe result and must not reach the SDK:
    // no host contact, no token refresh, no credential read.
    if (authState.storage) {
      return {
        ...probeFailure('storage_blocked', 'not_attempted'),
        recovery: authState.storage.recovery,
      };
    }
    const method = authState.auth_method === 'unconfigured' ? null : authState.auth_method;
    const stateFailures = {
      missing: 'missing_credentials',
      expired: 'credentials_expired',
      refreshable: 'refresh_required',
      malformed: method === 'gck' ? 'invalid_browser_session' : 'malformed_credentials',
    };
    if (stateFailures[authState.state]) return probeFailure(stateFailures[authState.state], 'not_attempted');
    if (!sdk || typeof sdk.getCurrentUser !== 'function') return probeFailure('unknown', 'not_attempted');

    try {
      await sdk.getCurrentUser({ touchLastSeen: false });
      return { status: 'succeeded', classification: 'authenticated' };
    } catch (error) {
      return probeFailure(classifyProbeError(error, method));
    }
  }

  /**
   * Credential states that can produce a session count as authenticated.
   *
   * `refreshable` is an expired (or nearly expired) access token WITH a refresh
   * token, which getCredentialsFor() refreshes at point of use — the refresh is
   * already proved by the "expired OAuth refreshes at point of use" contract.
   * Reporting those profiles as unauthenticated made `jsn auth status` disagree
   * with every command that then ran fine, and made requireAuth() refuse a
   * profile the next request would have refreshed.
   */
  isAuthenticated() {
    const instance = this.identity.getEffectiveInstance();
    if (!instance) return false;
    return AUTHENTICATED_STATES.has(this.getAuthState(instance).state);
  }

  isAuthenticatedFor(instance, options = {}) {
    if (!instance) return false;
    return AUTHENTICATED_STATES.has(this.getAuthState(instance, options).state);
  }

  async getCredentials() {
    const instance = this.identity.getEffectiveInstance();
    if (!instance) {
      throw errAuth('No instance configured');
    }
    return this.getCredentialsFor(instance);
  }

  getCredentialsFor(instance, username, options = {}) {
    assertCredentialTransport(instance);
    const method = this._selectedMethod(options);
    const targetProfileName = Object.hasOwn(options, 'profileName') ? options.profileName : this._activeProfileName();
    const assertAmbientTrust = () => {
      if (this.identity.isTrustedCredentialDestination?.(instance) === false) {
        throw errAuth('Project configuration cannot authorize an ambient credential destination. Select --instance explicitly or save the origin in global configuration.');
      }
    };
    // With no configured method, preserve the legacy environment precedence:
    // OAuth token first, then Basic credentials, then stored credentials.
    if ((method === 'unconfigured' || method === 'oauth') && process.env.SERVICENOW_OAUTH_TOKEN) {
      assertAmbientTrust();
      return { auth_method: 'oauth', access_token: process.env.SERVICENOW_OAUTH_TOKEN, auth_source: 'env_token' };
    }
    if (method === 'unconfigured' || method === 'basic') {
      const basicCreds = getBasicAuthFromEnv(instance);
      if (basicCreds) { assertAmbientTrust(); return basicCreds; }
    }
    const credentialUsername = Object.hasOwn(options, 'username') ? options.username : (username ?? this._activeUsername());
    const creds = this.credentialStore.load(instance, credentialUsername);
    if (!creds) {
      throw errAuth(`Not authenticated for ${instance}`);
    }
    if (method !== 'unconfigured' && creds.auth_method != null && creds.auth_method !== method) {
      throw errAuth(`Stored credentials do not match configured ${method} authentication`);
    }
    const resolved = method !== 'unconfigured' && !creds.auth_method ? { ...creds, auth_method: method } : creds;
    if (method === 'gck' && (!resolved.access_token || !resolved.cookies)) throw errAuth('Invalid browser session credentials');
    if (method === 'basic' && (!resolved.username || !resolved.password)) throw errAuth('Invalid basic auth credentials');
    if (method === 'oauth' && !resolved.access_token) throw errAuth('Invalid OAuth credentials');
    // Check expiry — refresh if less than 5 minutes remaining
    if (options.refresh !== false && resolved.expires_at && Date.now() >= (resolved.expires_at - 300) * 1000) {
      if (resolved.refresh_token) return this.refreshToken(instance, resolved, credentialUsername, targetProfileName);
      throw errAuth('Token expired, please login again');
    }
    return resolved;
  }

  async login(instanceURL, username = this._activeUsername()) {
    instanceURL = normalizeInstanceURL(instanceURL);
    assertCredentialTransport(instanceURL);
    const clientID = getOAuthClientID();
    const pkce = generatePKCE();
    const authURL = buildAuthURL(instanceURL, clientID, pkce);

    console.error();
    console.error('Open this URL in your browser to authenticate:');
    console.error(authURL);
    console.error();
    console.error('(The browser is not opened automatically — if a browser tab opens,');
    console.error(' use the URL above if the opened page shows an error.)');
    console.error();

    console.error('After authenticating in the browser, copy the authorization code shown on the page.');
    console.error('(input is hidden for security — just paste and press Enter)');
    console.error();

    const authCode = await askHidden('Authorization code (hidden on paste for security): ');
    const code = authCode.trim();
    if (!code) {
      throw errAuth('Authorization code is required');
    }

    console.error('\nExchanging authorization code for tokens...');
    const newCreds = await this.exchangeCode(instanceURL, clientID, code, pkce);
    // Save with the selected profile username when one is already known.
    this.saveCredentials(instanceURL, newCreds, username || newCreds.username);
    return newCreds;
  }

  /**
   * Build an OAuth authorization URL and persist PKCE state for later use.
   * After calling this, the user can visit the URL in a browser and then
   * call loginWithCode() with the resulting authorization code.
   * If waitFile is provided, the method will read the code from that file
   * (waits for file to appear, polling every 2 seconds, up to 5 minutes).
   */
  buildAuthURL(instanceURL, waitFile, username = this._activeUsername()) {
    instanceURL = normalizeInstanceURL(instanceURL);
    assertCredentialTransport(instanceURL);
    const clientID = getOAuthClientID();
    const pkce = generatePKCE();
    savePKCEState(instanceURL, pkce, username);
    const url = buildAuthURL(instanceURL, clientID, pkce);
    if (waitFile) {
      console.error(url);
      console.error();
      console.error(`Waiting for authorization code in file: ${waitFile}`);
      console.error('(polling every 2 seconds — write the code to the file to complete login)');
      return this._waitForCodeFile(instanceURL, clientID, pkce, waitFile, 300000, username);
    }
    return url;
  }

  async _waitForCodeFile(instanceURL, clientID, pkce, filePath, timeout = 300000, username) {
    const start = Date.now();
    const pollInterval = 2000;
    while (Date.now() - start < timeout) {
      let code = '';
      try { code = fs.readFileSync(filePath, 'utf-8').trim(); } catch { /* File not ready yet. */ }
      if (code) {
        console.error(`\nAuthorization code found in ${filePath}`);
        const newCreds = await this.exchangeCode(instanceURL, clientID, code, pkce);
        removePKCEState(instanceURL, username);
        this.saveCredentials(instanceURL, newCreds, username || newCreds.username);
        console.error('Token exchange successful!\n');
        return newCreds;
      }
      await new Promise(r => setTimeout(r, pollInterval));
    }
    throw errAuth(`Timed out waiting for authorization code in ${filePath} (${timeout / 1000}s)`);
  }

  /**
   * Authenticate with basic auth via environment variables.
   * Reads SN_USERNAME/SN_PASSWORD (or SN_<INSTANCE>_USERNAME/SN_<INSTANCE>_PASSWORD).
   * Stores the basic auth credentials so they persist across sessions; when
   * verify is given it runs first, and a throw stores nothing.
   */
  async loginWithPassword(instanceURL, username = this._activeUsername(), suppliedCredentials, verify) {
    instanceURL = normalizeInstanceURL(instanceURL);
    assertCredentialTransport(instanceURL);
    const envCreds = getBasicAuthFromEnv(instanceURL);
    if (!suppliedCredentials && envCreds && this.identity.isTrustedCredentialDestination?.(instanceURL) === false) {
      throw errAuth('Project configuration cannot authorize an ambient credential destination. Select --instance explicitly or save the origin in global configuration.');
    }
    // Advisory lookup only: a blocked legacy file must not prevent a fresh
    // supplied login, which is the documented recovery route.
    let storedCreds = null;
    try { storedCreds = this.loadCredentials(instanceURL, username); }
    catch (error) { if (error?.code !== 'credential_storage_error') throw error; }
    const creds = suppliedCredentials
      ? { auth_method: 'basic', ...suppliedCredentials }
      : envCreds || storedCreds;
    if (!creds || creds.auth_method !== 'basic' || !creds.username || !creds.password) {
      throw errAuth(
        `No basic auth credentials found in environment or stored profile.\n\n` +
        `Set the following environment variables:\n` +
        `  SN_USERNAME=admin           (or SN_${envVarName(instanceURL)}_USERNAME)\n` +
        `  SN_PASSWORD=<password>      (or SN_${envVarName(instanceURL)}_PASSWORD)\n\n` +
        `Then run:\n` +
        `  jsn auth login --basic ${instanceURL}`
      );
    }
    if (username && creds.username !== username) {
      throw errAuth('The Basic credentials do not match the selected profile user. Use matching credentials or create a new named profile.');
    }
    if (verify) await verify(creds);
    this.saveCredentials(instanceURL, creds, creds.username);
    return creds;
  }

  /**
   * Complete login using an authorization code obtained from a prior buildAuthURL() call.
   * The PKCE state must have been saved by an earlier buildAuthURL() call.
   */
  async loginWithGck(instanceURL, input, username = this._activeUsername()) {
    return this._loginWithBrowserSession(instanceURL, parseBrowserSessionInput(input), username);
  }

  async loginWithBrowser(instanceURL, options = {}, username = this._activeUsername()) {
    assertCredentialTransport(normalizeInstanceURL(instanceURL));
    if (options.launch) {
      const { launchBrowserSession } = await import('./browser-launch.js');
      const credentials = await launchBrowserSession(instanceURL, {
        ...options,
        verify: (creds, verification) => this._verifyBrowserSession(instanceURL, creds, username, { ...verification, requireIdentity: true }),
      });
      this.saveCredentials(normalizeInstanceURL(instanceURL), credentials, credentials.username);
      return credentials;
    }
    const { readBrowserSession } = await import('./browser-auth.js');
    const creds = await readBrowserSession(instanceURL, options);
    return this._loginWithBrowserSession(instanceURL, creds, username, { requireIdentity: true });
  }

  async _loginWithBrowserSession(instanceURL, creds, username, { requireIdentity = false } = {}) {
    const credentials = await this._verifyBrowserSession(instanceURL, creds, username, { requireIdentity });
    this.saveCredentials(normalizeInstanceURL(instanceURL), credentials, credentials.username);
    return credentials;
  }

  async _verifyBrowserSession(instanceURL, creds, username, { requireIdentity = false, signal, timeout = this.httpClient.timeout } = {}) {
    instanceURL = normalizeInstanceURL(instanceURL);
    assertCredentialTransport(instanceURL);
    const query = new URLSearchParams({
      sysparm_limit: '1',
      sysparm_fields: 'user_name',
      sysparm_query: 'user_name=javascript:gs.getUserName()',
    });
    const assertAnswered = error => {
      const reason = transportReason(error, timeout);
      // A login that launched the browser passes its own signal and limit, which --timeout does not change.
      const budget = error.name === 'TimeoutError' && !signal ? ' Raise the request budget with --timeout <seconds> or JSN_HTTP_TIMEOUT.' : '';
      if (reason) throw new AppError(CodeNetwork, `Could not test the browser session against ${instanceURL}: ${reason}. Nothing was saved.`, `Check your internet connection and instance URL.${budget}${proxyHint(process.env, { advise: true })}`, 0, error);
    };
    let response;
    try {
      response = await fetch(`${instanceURL}/api/now/table/sys_user?${query}`, {
        method: 'GET',
        redirect: 'error',
        signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(timeout)]) : AbortSignal.timeout(timeout),
        headers: {
          Accept: 'application/json',
          'X-UserToken': creds.access_token,
          Cookie: creds.cookies,
        },
      });
    } catch (error) {
      assertAnswered(error);
      throw errAuth(`Could not test the browser session against ${instanceURL}. Nothing was saved. Retry browser-session login.`);
    }
    if (!response.ok) {
      if (requireIdentity && [401, 403].includes(response.status)) {
        throw pendingBrowserLogin('The session is not authorized for current-user verification. Finish signing in, or check current-user API access.');
      }
      throw errAuth(`Browser session rejected by ${instanceURL} (HTTP ${response.status}). Nothing was saved. Retry with: jsn auth login ${instanceURL} --gck`);
    }
    let body;
    try { body = await response.json(); } catch (error) {
      assertAnswered(error);
      throw errAuth('Browser session verification did not return JSON. Nothing was saved.');
    }
    const user = body?.result?.[0];
    const verifiedUsername = typeof user?.user_name === 'string' ? user.user_name : username;
    if (requireIdentity && verifiedUsername === 'guest') throw pendingBrowserLogin('Waiting for browser login.');
    if (requireIdentity && (!user?.user_name || typeof user.user_name !== 'string')) {
      throw pendingBrowserLogin('Could not verify the browser account. Nothing was saved. Check current-user API access.');
    }
    if (requireIdentity && username && username !== verifiedUsername) {
      throw errAuth('The browser account does not match the selected profile. Nothing was saved. Use the matching account or create a new profile.');
    }
    return { ...creds, username: verifiedUsername || undefined };
  }

  async loginWithCode(instanceURL, code, username = this._activeUsername()) {
    instanceURL = normalizeInstanceURL(instanceURL);
    const clientID = getOAuthClientID();
    const pkce = loadPKCEState(instanceURL, username);
    if (!pkce) {
      throw errAuth(
        `No pending login session for ${instanceURL}.\n\n` +
        'Run without --code first to generate one:\n' +
        `  jsn auth login ${instanceURL} --print-url\n\n` +
        'This generates the PKCE challenge and saves it. Then call:\n' +
        `  jsn auth login ${instanceURL} --code CODE`
      );
    }
    removePKCEState(instanceURL, username);

    const newCreds = await this.exchangeCode(instanceURL, clientID, code, pkce);
    this.saveCredentials(instanceURL, newCreds, username || newCreds.username);
    return newCreds;
  }

  async exchangeCode(instanceURL, clientID, code, pkce) {
    assertCredentialTransport(instanceURL);
    const tokenURL = `${instanceURL.replace(/\/$/, '')}/oauth_token.do`;
    const body = new URLSearchParams();
    body.set('grant_type', 'authorization_code');
    body.set('client_id', clientID);
    body.set('code', code);
    body.set('redirect_uri', REDIRECT_URI);
    body.set('code_verifier', pkce.code_verifier);

    const timeout = this.httpClient?.timeout;
    const resp = await fetch(tokenURL, {
      redirect: 'error',
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
      signal: timeout ? AbortSignal.timeout(timeout) : undefined,
    });

    const text = await resp.text();
    if (!resp.ok) {
      throw errAuth(`Token exchange failed (status ${resp.status})`);
    }

    const tokenResp = JSON.parse(text);
    const expiresAt = tokenResp.expires_in ? Math.floor(Date.now() / 1000) + tokenResp.expires_in : 0;
    return {
      auth_method: 'oauth',
      access_token: tokenResp.access_token,
      refresh_token: tokenResp.refresh_token,
      expires_at: expiresAt,
      created_at: Math.floor(Date.now() / 1000),
      // The username will be set after post-login verification in the auth command
      auth_source: 'oauth',
    };
  }

  /**
   * Concurrent expired-token requests must not each POST /oauth_token.do. The
   * first caller for an identity starts the refresh; everyone else awaits the
   * same promise. The entry is removed on settle, so a failure is retried by
   * the next caller instead of being cached.
   */
  /** Resolve the credential owner exactly as _refreshToken does. */
  _refreshTargetUsername(creds, targetUsername) {
    return targetUsername !== undefined
      ? (targetUsername || creds.username || null)
      : (creds.username || this._activeUsername());
  }

  /**
   * Two profiles can point at the same stored credential (same instance,
   * username and OAuth material). Concurrent refreshes of that credential must
   * share one token request, while every participating profile's session cache
   * is invalidated once the credential is replaced.
   */
  _refreshFlightKey(instance, username, creds) {
    const material = crypto.createHash('sha256')
      .update(JSON.stringify([creds.auth_method || '', creds.access_token || '', creds.refresh_token || '']))
      .digest('hex');
    return `${instance}|${username ?? ''}|${creds.auth_method || ''}|${material}`;
  }

  refreshToken(instance, creds, targetUsername = undefined, targetProfileName = undefined) {
    const username = this._refreshTargetUsername(creds, targetUsername);
    const key = this._refreshFlightKey(instance, username, creds);
    const profileName = targetProfileName === undefined ? this._activeProfileName() : targetProfileName;
    let flight = this._refreshesInFlight.get(key);
    if (flight) {
      flight.profiles.add(profileName);
      return flight.promise;
    }
    const profiles = new Set([profileName]);
    flight = { profiles, promise: null };
    flight.promise = this._refreshToken(instance, creds, targetUsername, targetProfileName)
      .then(result => {
        // Every profile that joined the shared refresh now points at the
        // replaced credential, so retire each one's session (all methods).
        for (const profile of profiles) {
          try { this.credentialStore.deleteSession?.(instance, username, profile); } catch { /* best effort */ }
        }
        return result;
      })
      .finally(() => { this._refreshesInFlight.delete(key); });
    this._refreshesInFlight.set(key, flight);
    return flight.promise;
  }

  async _refreshToken(instance, creds, targetUsername = undefined, targetProfileName = undefined) {
    assertCredentialTransport(instance);
    if (creds.auth_method !== 'oauth') {
      throw errAuth(`Cannot refresh ${creds.auth_method || 'unconfigured'} credentials; only OAuth credentials support refresh`);
    }
    const tokenURL = `${instance.replace(/\/$/, '')}/oauth_token.do`;
    const clientID = getOAuthClientID();
    if (!creds.refresh_token) {
      throw errAuth('Token refresh failed: no refresh token is stored. Run: jsn auth login');
    }
    const body = new URLSearchParams();
    body.set('grant_type', 'refresh_token');
    body.set('client_id', clientID);
    body.set('refresh_token', creds.refresh_token);

    const timeout = this.httpClient?.timeout;
    const resp = await fetch(tokenURL, {
      redirect: 'error',
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
      signal: timeout ? AbortSignal.timeout(timeout) : undefined,
    });

    const responseText = typeof resp.text === 'function'
      ? await resp.text()
      : JSON.stringify(await resp.json());
    if (!resp.ok) {
      // The OAuth error code is stable and useful (for example invalid_grant);
      // the provider's description is not echoed.
      let providerCode = '';
      try {
        const parsed = JSON.parse(responseText);
        if (typeof parsed?.error === 'string' && /^[a-z_]+$/i.test(parsed.error)) providerCode = ` (${parsed.error})`;
      } catch { /* not a JSON error body */ }
      throw errAuth(`Token refresh failed (status ${resp.status}${providerCode}). Run: jsn auth login`);
    }

    let tokenResp;
    // A sleeping instance or a proxy answers with a web page: not a credential problem.
    try { tokenResp = JSON.parse(responseText); } catch { throw errNotJSON(resp.status, responseText); }
    if (!tokenResp || typeof tokenResp.access_token !== 'string' || !tokenResp.access_token) {
      throw errAuth('Token refresh failed: the instance returned no access token. Run: jsn auth login');
    }
    // An explicitly supplied target (including null for a username-less
    // non-active target) must not fall back to the active identity. Preserve
    // the legacy fallback only for callers that omit the third argument.
    const username = targetUsername !== undefined
      ? (targetUsername || creds.username || null)
      : (creds.username || this._activeUsername());
    const newCreds = {
      auth_method: 'oauth',
      access_token: tokenResp.access_token,
      // A provider may rotate the refresh token or omit it on refresh. Keep the
      // existing one in the latter case rather than stranding the profile.
      refresh_token: typeof tokenResp.refresh_token === 'string' && tokenResp.refresh_token
        ? tokenResp.refresh_token
        : creds.refresh_token,
      created_at: Math.floor(Date.now() / 1000),
      auth_source: 'oauth',
    };
    const expiresIn = Number(tokenResp.expires_in);
    if (Number.isFinite(expiresIn) && expiresIn > 0) {
      newCreds.expires_at = Math.floor(Date.now() / 1000) + expiresIn;
    }
    this.saveCredentials(instance, newCreds, username, targetProfileName);
    return newCreds;
  }

  logout(instance, username = this._activeUsername(), profileName = this._activeProfileName()) {
    if (!instance) {
      throw errAuth('No instance specified');
    }
    const existed = !!this.credentialStore.load(instance, username);
    this.deleteCredentials(instance, username, profileName);
    // Both caches describe an identity that no longer has credentials.
    const key = this._identityKey(instance, username);
    this._lastSeenPersisted.delete(key);
    this._refreshesInFlight.delete(key);
    return existed && !this.credentialStore.load(instance, username);
  }

  /**
   * Migrate legacy bare-instance-keyed credentials to <user>@<instance>
   * keying after an OAuth login verifies the username. Re-saves under the
   * compound key and removes the bare key. Returns true when a migration
   * happened. Credential-store internals (key shapes, legacy bare keys)
   * live behind this seam — command handlers must not import
   * loadCredentials/saveCredentials/deleteCredentials to do this themselves.
   */
  migrateLegacyCredential(instance, username) {
    if (!instance || !username) return false;
    let stored;
    // Migration is opportunistic. A blocked or unavailable storage read must
    // not undo the fresh login that already saved under the compound key.
    try { stored = this.credentialStore.load(instance); }
    catch (error) { if (error?.code === 'credential_storage_error') return false; throw error; }
    if (!stored || !stored.access_token) return false;
    stored.username = username;
    this.credentialStore.save(instance, stored, username);
    this.credentialStore.delete(instance); // remove bare-instance legacy key
    return true;
  }
}

export { saveCredentials, loadCredentials, deleteCredentials } from './auth/credential-store.js';
export { askHidden };
