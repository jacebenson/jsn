// ServiceNow runtime context: current user, scope, update set

import { getStringField } from './helpers.js';

export async function getCurrentUser(sdk) {
  const params = new URLSearchParams();
  params.set('sysparm_query', 'user_name=javascript:gs.getUserName()');
  params.set('sysparm_limit', '1');
  params.set('sysparm_display_value', 'all');
  params.set('sysparm_fields', 'sys_id,user_name,name');
  const records = await sdk.list('sys_user', params);
  if (records.length === 0) return null;
  const r = records[0];
  return {
    sys_id: r.sys_id?.value || r.sys_id,
    user_name: r.user_name?.display_value || r.user_name,
    name: r.name?.display_value || r.name,
  };
}

export async function getCurrentApplication(sdk, userSysID, { unknownWhenMissing = false } = {}) {
  const params = new URLSearchParams();
  params.set('sysparm_query', `user=${userSysID}^name=apps.current_app`);
  params.set('sysparm_limit', '1');
  params.set('sysparm_fields', 'value');
  const records = await sdk.list('sys_user_preference', params);
  if (records.length === 0) return { scope: unknownWhenMissing ? '' : 'global', appSysId: '' };
  const val = records[0].value?.value || records[0].value;
  if (!val) return { scope: unknownWhenMissing ? '' : 'global', appSysId: '' };

  // Try to resolve sys_id to scope name
  try {
    const app = await sdk.get('sys_scope', val);
    if (app) return { scope: getStringField(app, 'scope') || (unknownWhenMissing ? '' : 'global'), appSysId: val };
  } catch {
    // fallback
  }
  try {
    const app2 = await sdk.get('sys_app', val);
    if (app2) return { scope: getStringField(app2, 'scope') || (unknownWhenMissing ? '' : 'global'), appSysId: val };
  } catch {
    // fallback
  }
  return { scope: val, appSysId: val };
}

export async function getCurrentUpdateSet(sdk, userSysID) {
  const params = new URLSearchParams();
  params.set('sysparm_query', `user=${userSysID}^name=sys_update_set`);
  params.set('sysparm_limit', '1');
  params.set('sysparm_fields', 'value');
  const records = await sdk.list('sys_user_preference', params);
  if (records.length === 0) return null;
  const val = records[0].value?.value || records[0].value;
  if (!val || val === '-') return { name: 'Default', sys_id: '' };

  try {
    const us = await sdk.get('sys_update_set', val);
    if (us) return { name: getStringField(us, 'name') || val, sys_id: val, application: us.application, state: getStringField(us, 'state') };
  } catch {
    // fallback
  }
  return { name: val, sys_id: val };
}

export const PICKER_READ_ATTEMPTS = 3;
export const PICKER_READ_DELAY_MS = 100;
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

const readablePickerCurrent = picker => response => (picker === 'application'
  ? typeof response?.result?.current === 'string' && response.result.current
  : Boolean(response?.result?.current) && typeof response.result.current === 'object');

/**
 * Abandon a cache-restored UI session before re-reading context evidence.
 * Optional on fixtures and providers that do not have a cross-process session.
 */
export async function refreshSharedSession(sdk) {
  if (typeof sdk?.dropCachedSession !== 'function') return false;
  return sdk.dropCachedSession();
}

/**
 * Read a session picker response, re-reading a bounded number of times when the
 * envelope has no readable `result.current`.
 *
 * The picker reports state held by the shared UI session, so concurrent
 * commands on the same profile can briefly read it while another request is
 * initializing or rotating that session. An unreadable envelope proves no
 * selection at all; it is not a settled answer until the bound is exhausted.
 * The last response is returned unchanged, so callers still enforce their
 * exact match/refusal checks and never accept a weaker proof.
 */
export async function requestSessionPicker(sdk, picker, {
  attempts = PICKER_READ_ATTEMPTS, delayMs = PICKER_READ_DELAY_MS, sleep = wait,
} = {}) {
  const endpoint = `${sdk.baseURL}/api/now/ui/concoursepicker/${picker}`;
  const readable = readablePickerCurrent(picker);
  let response, refreshed = false;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    response = await sdk.request(endpoint, { method: 'GET', readOnly: true });
    if (readable(response)) return response;
    if (attempt < attempts) {
      // Re-reading the same shared session can race again; open this process's
      // own session once before the bounded re-read.
      if (!refreshed) refreshed = await refreshSharedSession(sdk);
      await sleep(delayMs);
    }
  }
  return response;
}

// Use the same selection contract as the platform picker. Table API writes to
// sys_user_preference do not update an already-warmed session's capture context.
async function selectContext(sdk, picker, data, expected) {
  const endpoint = `${sdk.baseURL}/api/now/ui/concoursepicker/${picker}`;
  await sdk.request(endpoint, { method: 'PUT', body: JSON.stringify(data) });
  const response = await requestSessionPicker(sdk, picker);
  const current = response?.result?.current;
  const actual = picker === 'application' ? current : current?.sysId;
  if (actual !== expected) {
    throw new Error(`${picker === 'application' ? 'Application' : 'Update set'} selection was not applied. Expected ${expected}, received ${typeof actual === 'string' ? actual : 'an unreadable selection'}.`);
  }
}

/** Resolve the current user's sys_id (throws if it can't be determined). */
export async function requireCurrentUserSysId(sdk) {
  const user = await sdk.list('sys_user', new URLSearchParams({
    sysparm_query: 'user_name=javascript:gs.getUserName()',
    sysparm_limit: '1',
    sysparm_fields: 'sys_id',
  }));
  if (user.length === 0) {
    throw new Error('Could not determine current user');
  }
  return getStringField(user[0], 'sys_id');
}

/**
 * Persist one capture-context preference for the signed-in user.
 *
 * The picker PUT changes the warmed session's selection; it does not save the
 * preference behind every picker. The application picker is the one that does
 * not: a later invocation opens a new session, reads the saved preference, and
 * comes up in the previous scope — so the write guard then rejects the very
 * command the selection was made for ("Intended scope does not match fresh
 * selected scope"). Saving the same value after a verified picker selection
 * keeps the two sources agreeing, without ever writing a selection the picker
 * refused.
 *
 * `absentMeans` names the value the platform represents by having no row at
 * all (Global). For that value an existing row is kept in sync, but no row is
 * invented: #561 relies on absence staying absent.
 */
async function persistPreference(sdk, userSysID, name, value, { absentMeans } = {}) {
  const params = () => new URLSearchParams({
    sysparm_query: `user=${userSysID}^name=${name}`,
    sysparm_limit: '2',
    sysparm_fields: 'sys_id,value',
  });
  const rows = await sdk.list('sys_user_preference', params());
  if (rows.length > 1) {
    throw new Error(`${rows.length} "${name}" preferences exist for this user, so the saved selection is ambiguous. Resolve the duplicates, then select again.`);
  }
  if (!rows.length && absentMeans !== undefined && value === absentMeans) {
    // Nothing stored is how the platform says "Global". Confirm the absence is
    // still the state rather than claiming a save that never happened.
    if ((await sdk.list('sys_user_preference', params())).length) {
      throw new Error(`The selection could not be saved: a "${name}" row appeared while the session was being switched. Re-run the selection.`);
    }
    return;
  }
  if (rows.length && getStringField(rows[0], 'value') !== value) {
    await sdk.update('sys_user_preference', getStringField(rows[0], 'sys_id'), { value });
  } else if (!rows.length) {
    await sdk.create('sys_user_preference', { user: userSysID, name, value });
  }
  const saved = await sdk.list('sys_user_preference', params());
  if (saved.length !== 1 || getStringField(saved[0], 'value') !== value) {
    throw new Error(`The selection was applied to this session but could not be saved for the user, so the next command would start in the previous selection. Nothing else was changed; retry before authoring.`);
  }
}

/** Select application scope in the authenticated session and verify it. */
export async function setCurrentApplication(sdk, userSysID, scopeSysID) {
  await selectContext(sdk, 'application', { app_id: scopeSysID }, scopeSysID);
  if (userSysID) await persistPreference(sdk, userSysID, 'apps.current_app', scopeSysID, { absentMeans: 'global' });
}

/** Select the capture update set in the authenticated session and verify it. */
export async function setCurrentUpdateSet(sdk, _userSysID, updateSetSysID) {
  await selectContext(sdk, 'updateset', { sysId: updateSetSysID }, updateSetSysID);
}

/**
 * Select the capture update set when the session may already have it, as after a scope switch or an app uninstall.
 * The picker refuses a PUT naming the set it already has, and that PUT is what saves the preference, so the
 * preference, which can still name another set, is saved here instead.
 */
export async function ensureCurrentUpdateSet(sdk, userSysID, updateSetSysID) {
  if ((await readEffectiveUpdateSet(sdk)).sys_id === updateSetSysID) await persistPreference(sdk, userSysID, 'sys_update_set', updateSetSysID);
  else await setCurrentUpdateSet(sdk, userSysID, updateSetSysID);
}

/**
 * Read the update set this authenticated session will actually capture into.
 *
 * `sys_user_preference:user=<user>^name=sys_update_set` is the persisted
 * choice; this endpoint reports the session's effective picker selection. They
 * are different sources and can disagree in a freshly-warmed session, so the
 * preference alone must not be treated as the provider's capture context.
 */
export async function readEffectiveUpdateSet(sdk) {
  const response = await requestSessionPicker(sdk, 'updateset');
  const current = response?.result?.current;
  if (!current || typeof current !== 'object') {
    throw new Error('Invalid update-set picker response: expected result.current.');
  }
  const sysId = typeof current.sysId === 'string' ? current.sysId : '';
  return {
    sys_id: sysId,
    name: typeof current.name === 'string' ? current.name : '',
    label: current.displayValue || current.name || sysId,
  };
}

/**
 * Read the application this authenticated session has selected.
 *
 * The platform stores the Global selection as the *absence* of the
 * `apps.current_app` preference, so that preference alone can never prove
 * Global. This endpoint reports the session's effective picker selection; a
 * response without a readable `result.current` proves nothing and must never
 * be interpreted as Global.
 */
export async function readEffectiveApplication(sdk) {
  const response = await requestSessionPicker(sdk, 'application');
  const current = response?.result?.current;
  if (typeof current !== 'string' || !current) {
    throw new Error('Invalid application picker response: expected result.current.');
  }
  return { sys_id: current };
}

/** Verify capture consistency without ever changing the session. */
export async function alignUpdateSetCapture(sdk, intended) {
  const effective = await readEffectiveUpdateSet(sdk);
  const report = { intended: intended || null, effective, aligned: false, action: 'refused' };
  if (!intended?.sys_id || effective.sys_id !== intended.sys_id) {
    const error = new Error('Effective capture set differs from the persisted selection or is unknown. No context was switched; select it explicitly with jsn updatesets set.');
    error.capture_context = report;
    throw error;
  }
  return { ...report, aligned: true, action: 'none' };
}
