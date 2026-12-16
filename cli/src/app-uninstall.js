// Native uninstall for a scoped application (issue #1135).
//
// ServiceNow's sys_app Delete UI action opens delete_app_dialog, whose Delete
// button opens the hidden hierarchical_progress_viewer with:
//
//   sysparm_ajax_processor      com.snc.apps.AppsAjaxProcessor
//   sysparm_function            deleteApplication
//   sysparm_sys_id              <sys_app sys_id>
//   sysparm_delete_all          true
//   sysparm_delete_ide_source_files true
//
// The hidden viewer calls that Ajax processor with sysparm_name=start; the
// answer is a sys_progress_worker / sys_execution_tracker sys_id. The worker
// drops the app's tables, deletes its metadata, update-set-safe files and the
// sys_app/sys_scope/sys_package rows. It needs an authenticated UI session
// (Cookie + X-UserToken), which the SDK bootstrap supplies for xmlhttp.do.
//
// This module resolves one exact application (sys_id or exact scope only —
// never a display name), posts that one native request without retry, polls
// the tracker to a terminal state, and reads the identity rows back absent.

import { SaxesParser } from 'saxes';
import { readEffectiveApplication } from './context.js';
import { AppError, CodeAPI, errUsage, errUsageHint } from './errors.js';
import { assertSafeExactMatch } from './helpers.js';

export const APPS_AJAX_PROCESSOR = 'com.snc.apps.AppsAjaxProcessor';
export const DELETE_FUNCTION = 'deleteApplication';

const SYS_ID = /^[0-9a-f]{32}$/;
const SCOPE = /^x_[A-Za-z0-9_.-]+$/;
const PROGRESS_ID = /^[0-9a-f]{32}$/i;
const TRACKER = {
  '0': 'pending', '1': 'running', '2': 'successful', '3': 'failed', '4': 'cancelled',
  pending: 'pending', running: 'running', successful: 'successful', succeeded: 'successful',
  failed: 'failed', cancelled: 'cancelled', canceled: 'cancelled',
};
const TERMINAL = new Set(['successful', 'failed', 'cancelled']);
const DEFAULT_TIMEOUT_MS = 300000;

const rawText = value => value && typeof value === 'object' ? String(value.value ?? '') : String(value ?? '');

/**
 * Validate an uninstall selector. Only an exact sys_id or exact scope value is
 * accepted; a display name or partial identifier can never reach a lookup.
 */
export function parseUninstallTarget(identifier) {
  const text = typeof identifier === 'string' ? identifier : '';
  if (SYS_ID.test(text)) return text;
  if (SCOPE.test(text) && text !== 'global') return text;
  throw errUsageHint(
    `jsn app uninstall needs one exact application sys_id or exact scope value (x_...), got "${text}".`,
    'Use jsn scopes list or jsn apps list, then pass the exact 32-hex sys_id or exact scope. Names and partial identifiers are refused.',
  );
}

/** Resolve one sys_app by exact sys_id or exact scope and verify its sys_scope row. */
export async function resolveAppTarget(sdk, identifier) {
  const checked = parseUninstallTarget(identifier);
  assertSafeExactMatch(checked);
  const column = SYS_ID.test(checked) ? 'sys_id' : 'scope';
  const rows = await sdk.listStrict('sys_app', new URLSearchParams({
    sysparm_query: `${column}=${checked}`,
    sysparm_fields: 'sys_id,name,scope,version,uninstall_blocked,sn_managed',
    sysparm_limit: '2',
    sysparm_display_value: 'false',
  }));
  if (!Array.isArray(rows) || rows.length === 0) {
    throw errUsageHint(
      `No application found for exact ${column} "${checked}". Nothing was deleted.`,
      'Pass the application sys_id or exact scope value (x_...). jsn app uninstall never resolves an application by display name.',
    );
  }
  if (rows.length > 1) {
    throw new AppError(CodeAPI, `More than one sys_app row matches ${column} "${checked}". Nothing was deleted.`);
  }
  const row = rows[0];
  if (rawText(row[column]) !== checked) {
    throw new AppError(CodeAPI, `The sys_app row returned does not match exact ${column} "${checked}". Nothing was deleted.`);
  }
  const app = {
    sys_id: rawText(row.sys_id),
    name: rawText(row.name),
    scope: rawText(row.scope),
    version: rawText(row.version),
  };
  if (!SYS_ID.test(app.sys_id) || app.sys_id !== checked && column === 'sys_id') {
    throw new AppError(CodeAPI, `The sys_app row has no usable identity for "${checked}". Nothing was deleted.`);
  }
  if (!SCOPE.test(app.scope) || app.scope === 'global') {
    throw errUsageHint(
      `Refusing to uninstall "${app.name || app.sys_id}": its scope "${app.scope || '(empty)'}" is not a custom x_ scope.`,
      'This command removes a scoped application through the native app Delete path; Global and non-scoped applications are refused.',
    );
  }
  if (rawText(row.uninstall_blocked) === 'true') {
    throw errUsage(`Application "${app.name}" (${app.scope}) is marked uninstall_blocked; nothing was deleted.`);
  }
  if (rawText(row.sn_managed) === 'true') {
    throw errUsageHint(
      `Refusing to uninstall "${app.name}" (${app.scope}): it is a ServiceNow-managed application.`,
      'Use the instance Application Manager uninstall path for managed apps; jsn app uninstall targets custom scoped applications.',
    );
  }
  const scopeRows = await sdk.listStrict('sys_scope', new URLSearchParams({
    sysparm_query: `sys_id=${app.sys_id}`,
    sysparm_fields: 'sys_id,scope,name',
    sysparm_limit: '2',
    sysparm_display_value: 'false',
  }));
  const scopeRow = (scopeRows || []).find(item => rawText(item.sys_id) === app.sys_id && rawText(item.scope) === app.scope);
  if (!scopeRow) {
    throw new AppError(CodeAPI,
      `The sys_app scope "${app.scope}" (${app.sys_id}) does not match one readable sys_scope row. Nothing was deleted.`,
      '',
      0);
  }
  return app;
}

/** The exact query string the hidden hierarchical_progress_viewer sends for the sys_app Delete action. */
export function uninstallQueryParams(app) {
  return new URLSearchParams({
    sysparm_processor: APPS_AJAX_PROCESSOR,
    sysparm_name: 'start',
    sysparm_function: DELETE_FUNCTION,
    sysparm_sys_id: app.sys_id,
    sysparm_delete_all: 'true',
    sysparm_delete_ide_source_files: 'true',
    sysparm_progress_name: 'Deleting application',
    sysparm_show_done_button: 'true',
    sysparm_ajax_processor: APPS_AJAX_PROCESSOR,
  });
}

function decodeProgressId(xml) {
  let answer;
  const parser = new SaxesParser();
  parser.on('doctype', () => { throw new Error('doctype'); });
  parser.on('opentag', node => { if (node.name === 'xml') answer = node.attributes.answer; });
  try { parser.write(String(xml)).close(); } catch { return ''; }
  return typeof answer === 'string' && PROGRESS_ID.test(answer) ? answer.toLowerCase() : '';
}

/** Start the native worker once and return its progress/tracker id. */
export async function startUninstall(sdk, app) {
  const endpoint = `${sdk.baseURL}/xmlhttp.do?${uninstallQueryParams(app).toString()}`;
  const body = await sdk.rawRequest(endpoint, { method: 'POST' });
  const progressId = decodeProgressId(body);
  if (!progressId) {
    throw new AppError(CodeAPI,
      'The native app uninstall processor returned no progress tracker id, so the outcome is unknown.',
      'Do not rerun blindly. Check sys_progress_worker and sys_execution_tracker for this application before retrying.',
      0);
  }
  return progressId;
}

const stateName = value => TRACKER[String(value ?? '').trim().toLowerCase()] ?? '';

/** Poll sys_execution_tracker until terminal; never starts another worker. */
export async function waitForUninstall(sdk, progressId, {
  timeoutMs = DEFAULT_TIMEOUT_MS,
  pause = ms => new Promise(resolve => setTimeout(resolve, ms)),
  pollMs = 2000,
  now = () => Date.now(),
} = {}) {
  const deadline = now() + timeoutMs;
  let state = 'pending';
  let message;
  for (;;) {
    let tracker = null;
    try {
      tracker = await sdk.get('sys_execution_tracker', progressId);
    } catch (error) {
      if (error?.code !== 'not_found' && error?.status !== 404) {
        throw new AppError(CodeAPI,
          `The uninstall started (tracker ${progressId}), but reading its tracker failed: ${error.message}. Do not rerun it.`,
          `Inspect sys_execution_tracker ${progressId} and sys_progress_worker ${progressId} before doing anything else.`,
          error?.status || 0,
          error);
      }
    }
    if (tracker) {
      state = stateName(rawText(tracker.state)) || 'unknown';
      message = rawText(tracker.message);
      if (state === 'unknown') {
        throw new AppError(CodeAPI,
          `The uninstall tracker ${progressId} reports an unreadable state "${rawText(tracker.state)}". Do not rerun it.`,
          `Inspect sys_execution_tracker ${progressId}.`,
          0);
      }
      if (TERMINAL.has(state)) return { id: progressId, state, message };
    }
    if (now() >= deadline) {
      throw new AppError(CodeAPI,
        `The uninstall is still ${state} after ${Math.round(timeoutMs / 1000)}s (tracker ${progressId}). It may continue in the background; do not rerun it.`,
        `Check sys_execution_tracker ${progressId} and sys_progress_worker ${progressId} before retrying.`,
        0);
    }
    await pause(pollMs);
  }
}

/** Verify the identity rows the native delete promises to remove are absent. */
export async function verifyUninstallAbsent(sdk, app) {
  const checks = [
    ['sys_app', `sys_id=${app.sys_id}^ORscope=${app.scope}`, 'sys_id'],
    ['sys_scope', `sys_id=${app.sys_id}^ORscope=${app.scope}`, 'sys_id'],
    ['sys_package', `sys_id=${app.sys_id}`, 'sys_id'],
  ];
  const readback = {};
  for (const [table, query, field] of checks) {
    const rows = await sdk.listStrict(table, new URLSearchParams({
      sysparm_query: query,
      sysparm_fields: field,
      sysparm_limit: '2',
      sysparm_display_value: 'false',
    }));
    if (!Array.isArray(rows) || rows.length > 0) {
      throw new AppError(CodeAPI,
        `The uninstall worker reported success, but a ${table} row for "${app.scope}" (${app.sys_id}) is still present.`,
        `Inspect ${table} with sysparm_query "${query}". Do not rerun blindly.`,
        0);
    }
    readback[table] = 'absent';
  }
  return readback;
}

/**
 * Native deleteApplication only deletes the application selected as the
 * session's current application scope; a Global or foreign selection answers
 * "You do not have permission to delete application '<scope>'". Refuse
 * before starting the worker instead of turning a context mistake into a
 * failed progress tracker.
 */
export async function assertUninstallScope(sdk, app) {
  const current = await readEffectiveApplication(sdk);
  if (current.sys_id === app.sys_id) return current;
  const selected = current.sys_id === 'global' ? 'Global' : current.sys_id;
  throw errUsageHint(
    `The native uninstall only deletes the application selected as the current application scope (session has ${selected}, target is ${app.scope} / ${app.sys_id}). No delete request was sent.`,
    `Select the target scope first: jsn scopes set ${app.scope} — then rerun this command.`,
  );
}

/**
 * Run the complete native uninstall lifecycle for one already-resolved app.
 * The processor POST is sent exactly once; no fallback delete or retry exists.
 */
export async function uninstallApplication({ sdk, app, timeoutMs, pause, pollMs, now }) {
  const progressId = await startUninstall(sdk, app);
  const tracker = await waitForUninstall(sdk, progressId, { timeoutMs, pause, pollMs, now });
  if (tracker.state !== 'successful') {
    throw new AppError(CodeAPI,
      `The application uninstall did not succeed (${tracker.state}${tracker.message ? `: ${tracker.message}` : ''}).`,
      `The native worker ran once (tracker ${progressId}); do not rerun it blindly. Inspect sys_execution_tracker ${progressId} and sys_progress_worker ${progressId}.`,
      0);
  }
  const readback = await verifyUninstallAbsent(sdk, app);
  return {
    app: app.name,
    scope: app.scope,
    sys_id: app.sys_id,
    version: app.version,
    uninstalled: true,
    progress_id: progressId,
    tracker,
    readback,
    written_to_instance: true,
  };
}
