// Elevated roles (security_admin and the like) are state on a UI session, never
// part of a credential. The platform offers them in one place, the dialog behind
// the user menu's "Elevate role" (elevated_role_dialog.do); its form is read for
// what this user may elevate to and submitted with the whole set to hold.
// sys_user_role cannot answer that: the security_admin row is hidden until elevated.
import { AppError, CodeAPI, CodeUsage, errAPI, errTimeout, errUsage, errUsageHint } from './errors.js';
import { assertCredentialDestination } from './auth/transport.js';
import { SESSION_CACHE_TTL_SECONDS } from './auth/session-cache.js';

const attribute = (tag, name) => new RegExp(`\\s${name}="([^"]*)"`, 'i').exec(tag)?.[1];

export function parseElevationDialog(html) {
  const form = /<form\b[^>]*\baction="[^"]*ui_page_process\.do\?sys_id=([0-9a-f]{32})[^>]*>([\s\S]*?)<\/form>/i.exec(html);
  const inputs = form?.[2].match(/<input\b[^>]*>/gi) || [];
  const csrf = attribute(inputs.find(tag => attribute(tag, 'name') === 'sysparm_ck') || '', 'value');
  // A user with no role to elevate to is sent one checkbox whose value is empty.
  const roles = inputs.filter(tag => attribute(tag, 'name') === 'elevated_role')
    .map(tag => ({ name: attribute(tag, 'value'), elevated: /\schecked(?=[\s=/>])/i.test(tag) })).filter(role => role.name !== '');
  // A form without its own elevated_roles field is some other page, not a user with no roles.
  if (!csrf || !inputs.some(tag => attribute(tag, 'name') === 'elevated_roles') || roles.some(role => !/^[\w.-]+$/.test(role.name || ''))) {
    throw new AppError(CodeAPI, 'The instance did not return its role elevation dialog, so what this session may elevate to is unknown.', 'Check that the profile\'s user can open Elevate role in the ServiceNow user menu.');
  }
  return { formId: form[1], csrf, roles };
}

const readDialog = async sdk => parseElevationDialog(await sdk.rawRequest(`${sdk.baseURL}/elevated_role_dialog.do`, { method: 'GET' }));

// A session learns its roles at sign-in, so a kept one from before a role was granted does not offer it. Such a
// session is replaced once, unless it holds an elevated role, which a new session would drop.
async function readCurrentDialog(sdk, wanted) {
  const dialog = await readDialog(sdk);
  const names = dialog.roles.map(role => role.name);
  const missing = wanted ? wanted.some(name => !names.includes(name)) : !names.length;
  if (!missing || !sdk._sessionFromCache || dialog.roles.some(role => role.elevated)) return dialog;
  sdk._invalidateSession();
  return readDialog(sdk);
}

// kept: later commands reuse this session. browser: a captured session, which is the browser's own.
async function sessionKind(sdk) {
  const creds = await sdk.authProvider.getCredentials();
  if (creds?.auth_method === 'gck') return 'browser';
  // Header-only OAuth sends later Table calls without the session.
  if (creds?.auth_method === 'oauth' && process.env.JSN_ALWAYS_WARM_SESSION === '0') return 'per_command';
  return sdk.sessionCache?.load(creds)?.cookies === sdk.oauthCookies ? 'kept' : 'per_command';
}

export async function listElevation(sdk) {
  const { roles } = await readCurrentDialog(sdk);
  return { session: await sessionKind(sdk), roles };
}

// Sent once on the session the dialog was read from; a success answers with a redirect to the UI, which is not followed.
async function submit(sdk, dialog, wanted) {
  const endpoint = `${sdk.baseURL}/ui_page_process.do?sys_id=${dialog.formId}`;
  assertCredentialDestination(endpoint, sdk.baseURL);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), sdk.timeout);
  try {
    const req = new Request(endpoint, {
      method: 'POST', redirect: 'manual', signal: controller.signal,
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ sysparm_ck: dialog.csrf, elevated_roles: wanted.join(','), gsft_main_url: '', sys_action: 'none' }).toString(),
    });
    await sdk._setAuth(req);
    const response = await fetch(req);
    await response.body?.cancel();
    return response.status;
  } catch (error) {
    throw error.name === 'AbortError' ? errTimeout(sdk.timeout) : error;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Turn elevated roles on or off in this profile's session and prove the result.
 *
 * @param {object} sdk
 * @param {object} change - { enable: names } or { disable: names }, where an
 *   empty disable list means every role; confirm(names) approves an enable
 */
export async function setElevation(sdk, { enable, disable, confirm }) {
  let dialog = enable ? await readCurrentDialog(sdk, enable) : await readDialog(sdk);
  const available = dialog.roles.map(role => role.name);
  const requested = enable || (disable.length ? disable : available);
  const unknown = requested.filter(name => !available.includes(name));
  if (unknown.length) {
    if (!available.length) throw errUsage('There is no role this user can elevate to on this instance.');
    throw errUsage(`This user cannot elevate to ${unknown.map(name => `"${name}"`).join(', ')}. Available: ${available.join(', ')}.`);
  }
  const changed = dialog.roles.filter(role => requested.includes(role.name) && role.elevated !== Boolean(enable)).map(role => role.name);
  const session = await sessionKind(sdk);
  let { roles } = dialog;
  if (changed.length) {
    if (enable && session === 'per_command') {
      throw errUsageHint('This profile\'s session ends with the command, so an elevated role would be lost before the next one. Nothing was sent.',
        'jsn keeps a session for Basic and OAuth profiles stored in the OS keyring. It does not keep one for environment credentials, supplied tokens, Bitwarden, a sign-in that answered MFA, JSN_NO_SESSION_CACHE=1 or OAuth with JSN_ALWAYS_WARM_SESSION=0. A browser-session profile (jsn auth login --gck) also works.');
    }
    if (enable) {
      if (!await confirm(changed)) throw new AppError(CodeUsage, 'Role elevation cancelled. Nothing was sent.');
      // The form takes the whole set, so a role turned off during the prompt would come back on.
      const before = JSON.stringify(dialog.roles);
      dialog = await readDialog(sdk);
      if (JSON.stringify(dialog.roles) !== before) throw new AppError(CodeUsage, 'This session\'s elevated roles changed while waiting for approval. Nothing was sent.', 'Run the command again to approve the change against the current roles.');
    }
    const wanted = dialog.roles.filter(role => changed.includes(role.name) ? enable : role.elevated).map(role => role.name);
    const generation = sdk._sessionGeneration;
    let status;
    try {
      status = await submit(sdk, dialog, wanted);
      if (status >= 500) throw errAPI(status, '');
      if (status < 400) ({ roles } = await readDialog(sdk));
      if (sdk._sessionGeneration !== generation) throw new AppError(CodeAPI, 'The session ended and was replaced before the change could be read back.');
    } catch (error) {
      error.message += ' The session\'s elevated roles may have changed; run jsn elevate list before retrying.';
      throw error;
    }
    if (status >= 400) throw errAPI(status, '');
    const held = roles.filter(role => role.elevated).map(role => role.name);
    if (held.join() !== wanted.join()) {
      throw new AppError(CodeAPI, `The change did not take effect: this session holds ${held.join(', ') || 'no elevated role'}, not ${wanted.join(', ') || 'none'}.`, 'Run jsn elevate list to see the session\'s current state before retrying.');
    }
  }
  const result = { session, changed, roles };
  if (enable && changed.length && session === 'kept') {
    const creds = await sdk.authProvider.getCredentials();
    // A token refresh, five minutes before expiry, drops the kept session.
    const until = Math.min(Date.now() + SESSION_CACHE_TTL_SECONDS * 1000, creds.auth_method === 'oauth' && creds.expires_at ? (creds.expires_at - 300) * 1000 : Infinity);
    if (sdk._persistSession(creds, sdk.oauthCookies)) result.kept_until = new Date(until).toISOString();
  }
  if (disable && session !== 'browser' && !sdk._sessionFromCache) result.new_session = true;
  return result;
}
