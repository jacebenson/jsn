// Publish one scoped application to the company's ServiceNow Application Repository.
//
//   POST /api/sn_cicd/app_repo/publish?sys_id=…&version=…&dev_notes=…
//   GET  /api/sn_cicd/progress/{tracker}
//
// The POST only queues the work: the instance answers 200 with a pending tracker and the
// repository's own refusal arrives later, on the tracker. So the tracker's verdict decides,
// then sys_app is read back, because publishing sets the application to a new version sent.
// Publishing the version it already has changes nothing there, so version_changed says so.
// The request is sent once. A version can be published only once, so a resend after an
// unknown outcome could report a failure for a publish that worked.

import { AppError, CodeForbidden, CodeNetwork, errUsage, errUsageHint } from './errors.js';
import { compareAppVersions } from './app-version.js';
import { waitForOperation } from './store.js';
import { cicdOperationError } from './update-set-apply.js';

export const PUBLISH_PATH = '/api/sn_cicd/app_repo/publish';
export const DEFAULT_PUBLISH_WAIT_SECONDS = 900;

const SYS_ID = /^[0-9a-f]{32}$/;
const SCOPE = /^x_[A-Za-z0-9_.-]+$/;
const PDI_REFUSAL = /must be registered before upload to AppRepo/i;
const raw = value => String((value && typeof value === 'object' ? value.value : value) ?? '').trim();

/** One sys_app by exact sys_id or exact scope. Display names and partial matches never reach a query. */
export async function readPublishTarget(sdk, identifier) {
  const id = String(identifier ?? '');
  if (!SYS_ID.test(id) && !SCOPE.test(id)) {
    throw errUsageHint(`jsn app publish needs one exact application sys_id or exact scope value (x_...), got "${id}".`, 'Find it with jsn scopes list. Names and partial identifiers are refused.');
  }
  const column = SYS_ID.test(id) ? 'sys_id' : 'scope';
  const rows = await sdk.listStrict('sys_app', new URLSearchParams({
    sysparm_query: `${column}=${id}`, sysparm_fields: 'sys_id,name,scope,version', sysparm_limit: '2', sysparm_display_value: 'false',
  }));
  if (!rows.length) throw errUsageHint(`No custom application (sys_app) with ${column} ${id} is readable. Nothing was published.`, 'Only an application developed on this instance can be published; one installed from a store or repository is a sys_store_app record.');
  if (rows.length > 1) throw errUsage(`More than one sys_app row has ${column} ${id}. Nothing was published; name the application by sys_id.`);
  const app = { app: raw(rows[0].name), scope: raw(rows[0].scope), sys_id: raw(rows[0].sys_id), version: raw(rows[0].version) };
  if (!SYS_ID.test(app.sys_id) || app[column] !== id) throw new AppError('malformed_response', `The sys_app row returned does not match ${column} ${id}. Nothing was published.`);
  return app;
}

/** What a publish would send: the version asked for, or the one the application already has. */
export async function planPublish(sdk, identifier, { version, devNotes } = {}) {
  if (version !== undefined && compareAppVersions(version, version) === null) throw errUsage(`--version must be dotted numbers such as 1.2.0, got "${version}".`);
  const target = await readPublishTarget(sdk, identifier);
  if (version !== undefined && compareAppVersions(version, target.version) < 0) throw errUsage(`--version ${version} is lower than ${target.version}, the version "${target.app}" has now; ServiceNow refuses a downgrade. Nothing was published.`);
  if (version === undefined && !target.version) throw errUsage(`"${target.app}" (${target.scope}) has no version. Nothing was published; pass --version.`);
  return { app: target.app, scope: target.scope, sys_id: target.sys_id, version: version ?? target.version, instance_version: target.version || null, dev_notes: devNotes || null };
}

function dispatchError(error, what) {
  if (error?.status === 403) {
    return new AppError(CodeForbidden, `This account cannot publish through the CICD API (HTTP 403): ${cicdOperationError(error) || error.message}. Nothing was published.`, 'Publishing needs the admin role or sn_cicd.sys_ci_automation.', 403, error);
  }
  if (/Requested URI does not represent any resource/i.test(error?.message || '')) {
    return new AppError('app_publish_rejected', 'The CICD API is not available on this instance. Nothing was published.', 'It comes with the com.glide.continuousdelivery plugin.', error.status || 0, error);
  }
  // A 4xx is the instance's answer; a timeout, dropped connection, 5xx or unreadable 2xx may follow a request it accepted.
  if (!(error instanceof AppError) || error.code === CodeNetwork || error.status >= 500 || (error.status >= 200 && error.status < 300)) {
    return new AppError('app_publish_unknown', `Publishing ${what} may have started, but the request failed (${error?.message}), so its outcome is unknown.`, 'Check the application on the instance and in the Application Repository before any retry; jsn never resends a publish.', error?.status || 0, error);
  }
  const reason = cicdOperationError(error);
  return reason ? new AppError('app_publish_rejected', `The instance rejected publishing ${what}: ${reason}. Nothing was published.`, '', error.status || 0, error) : error;
}

/** Send one publish, wait for its tracker, then read the version back. Anything short of that throws. */
export async function publishApp(sdk, plan, { timeoutMs = DEFAULT_PUBLISH_WAIT_SECONDS * 1000, statusCommand = id => `jsn store status ${id}` } = {}) {
  const what = `"${plan.app}" (${plan.scope}) ${plan.version}`;
  const params = new URLSearchParams({ sys_id: plan.sys_id, version: plan.version, ...(plan.dev_notes ? { dev_notes: plan.dev_notes } : {}) });
  let response;
  try { response = await sdk.request(`${sdk.baseURL}${PUBLISH_PATH}?${params}`, { method: 'POST' }); }
  catch (error) { throw dispatchError(error, what); }
  const tracker = raw(response?.result?.links?.progress?.id);
  if (!SYS_ID.test(tracker)) {
    const result = response?.result;
    const reason = raw(result?.error) || (raw(result?.status) === '3' ? raw(result.status_message) || raw(result.status_detail) : '');
    if (reason) throw new AppError('app_publish_rejected', `The instance rejected publishing ${what}: ${reason}. Nothing was published.`);
    throw new AppError('app_publish_unknown', `Publishing ${what} may have started, but no progress tracker came back, so its outcome is unknown.`, 'Check the application on the instance and in the Application Repository before any retry; jsn never resends a publish.');
  }
  const status = statusCommand(tracker);
  let progress;
  try { progress = await waitForOperation(sdk, tracker, { timeoutMs }); }
  catch (error) {
    throw new AppError('app_publish_unknown', `Publishing ${what} was started (tracker ${tracker}), but its progress could not be read: ${error.message}. It may still be running.`, `Read ${status}; do not publish again until it ends.`);
  }
  const label = progress.status_label || progress.status || 'status unknown';
  if (progress.wait_timed_out) {
    throw new AppError('app_publish_unfinished', `Publishing ${what} is still ${label} after ${timeoutMs / 1000}s (tracker ${tracker}). It may still finish.`, `Read ${status}; do not publish again until it ends.`);
  }
  if (!progress.succeeded) {
    const reason = progress.error || progress.status_message || progress.status_detail || 'the tracker gives no reason';
    throw new AppError('app_publish_failed', `Publishing ${what} did not succeed (${label}): ${reason}`,
      `${PDI_REFUSAL.test(reason) ? 'A personal developer instance (PDI) cannot publish to the Application Repository, and this is the answer it gets; publish from a company instance. ' : ''}Tracker: ${status}`);
  }
  const unverified = detail => new AppError('app_publish_unverified', `Tracker ${tracker} reported success for ${what}, but ${detail}`, 'Check the version in the Application Repository before publishing again.');
  let now;
  try { now = await readPublishTarget(sdk, plan.sys_id); }
  catch (error) { throw unverified(`the application could not be read back: ${error.message}`); }
  if (now.version !== plan.version) throw unverified(`the instance has version ${now.version || '(none)'}, not ${plan.version}.`);
  const { instance_version, ...sent } = plan;
  return { ...sent, previous_version: instance_version, version_changed: instance_version !== plan.version, published: true, progress_id: tracker, tracker: { status: progress.status, status_label: progress.status_label, status_message: progress.status_message }, written_to_instance: true };
}
