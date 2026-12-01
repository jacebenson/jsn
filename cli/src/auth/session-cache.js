import crypto from 'node:crypto';

/**
 * A conservative lifetime for a reused UI session.
 *
 * The platform ends an idle session at glide.ui.session_timeout, so any cache
 * can outlive its server side. Ten minutes keeps the saving for an agent's
 * burst of commands while limiting how long a revoked or idle session is tried.
 * The server remains authoritative: a rejected cached session is cleared and
 * recovered through the existing bounded recovery path.
 */
export const SESSION_CACHE_TTL_SECONDS = 600;
export const SESSION_CACHE_VERSION = 1;

/** Credential material that must not change under a reused session. */
export function sessionFingerprint(creds) {
  if (!creds || typeof creds !== 'object') return '';
  const method = creds.auth_method || '';
  const material = method === 'basic'
    ? ['basic', creds.username || '', creds.password || '']
    : method === 'oauth'
      ? ['oauth', creds.access_token || '', creds.refresh_token || '']
      : [method, creds.access_token || '', creds.cookies || ''];
  return crypto.createHash('sha256').update(JSON.stringify(material)).digest('hex');
}

/**
 * Environment-supplied credentials and captured browser sessions never get a
 * cache record. The environment can change between commands without any saved
 * credential change, and a GCK credential already *is* the persisted session.
 */
export function sessionCacheable(creds) {
  if (!creds || !['basic', 'oauth'].includes(creds.auth_method)) return false;
  if (creds.auth_source === 'env_token' || creds.auth_source === 'env_basic') return false;
  return true;
}

/**
 * Bind one cache adapter to one resolved identity. Storage is delegated to the
 * selected credential backend, so a keyring profile uses the keyring and an
 * explicitly opted-in plaintext profile uses the private plaintext state.
 *
 * @param {object} options
 * @param {object} options.store — credential store (must expose optional
 *   loadSession/saveSession/deleteSession)
 * @param {string} options.instance
 * @param {string|null} [options.username]
 * @param {string|null} [options.profileName]
 * @param {string|null} [options.authMethod]
 * @param {() => number} [options.now]
 */
export function createSessionCache({
  store, instance, username = null, profileName = null, authMethod = null, now = Date.now,
}) {
  const enabled = Boolean(store?.loadSession && store?.saveSession && store?.deleteSession && instance);
  const scope = {
    instance,
    username: username || null,
    profileName: profileName || null,
    authMethod: authMethod || null,
  };

  function clear() {
    if (!enabled) return;
    try {
      // A known method removes only that record; an unconfigured profile
      // removes both method records for this exact profile. Other profiles for
      // the same instance/username have different keys and are untouched.
      store.deleteSession(instance, scope.username, scope.profileName,
        scope.authMethod === null ? undefined : scope.authMethod);
    } catch { /* cache cleanup is best effort */ }
  }

  return {
    enabled,
    scope,
    load(creds) {
      if (!enabled || !sessionCacheable(creds)) return null;
      const method = scope.authMethod || creds.auth_method;
      if (method && creds.auth_method !== method) return null;
      let record;
      try { record = store.loadSession(instance, scope.username, scope.profileName, method); } catch { return null; }
      if (!record || typeof record !== 'object') return null;
      const valid = record.version === SESSION_CACHE_VERSION
        && record.instance === scope.instance
        && (record.username || null) === scope.username
        && (record.profileName || null) === scope.profileName
        && record.auth_method === (method || creds.auth_method)
        && record.credential_fingerprint === sessionFingerprint(creds)
        && Number.isFinite(record.expires_at)
        && record.expires_at > now()
        && typeof record.cookies === 'string' && record.cookies.length > 0
        && typeof record.user_token === 'string' && record.user_token.length > 0;
      if (!valid) {
        // Expired or from changed credentials: never reuse it, and do not leave
        // a stale secret behind. This is this profile/method's key only.
        clear();
        return null;
      }
      return { cookies: record.cookies, userToken: record.user_token };
    },
    save(creds, { cookies, userToken } = {}) {
      if (!enabled || !sessionCacheable(creds)) return null;
      const method = scope.authMethod || creds.auth_method;
      if (method && creds.auth_method !== method) return null;
      if (typeof cookies !== 'string' || !cookies || typeof userToken !== 'string' || !userToken) return null;
      const stamp = now();
      const record = {
        version: SESSION_CACHE_VERSION,
        instance: scope.instance,
        username: scope.username,
        profileName: scope.profileName,
        auth_method: creds.auth_method,
        credential_fingerprint: sessionFingerprint(creds),
        cookies,
        user_token: userToken,
        created_at: Math.floor(stamp / 1000),
        expires_at: stamp + SESSION_CACHE_TTL_SECONDS * 1000,
      };
      try { return store.saveSession(instance, scope.username, scope.profileName, method, record); } catch { return null; }
    },
    clear,
  };
}
