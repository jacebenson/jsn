// Install a native app package on an instance through the platform's own
// upload processor — then prove the result by reading it back.
//
// The contract is the one the official SDK's app-client connector uses, not a
// guess:
//
//   GET  {instance}/upload.do?sysparm_target=sys_app
//        The upload form page. Its hidden sysparm_ck input is the CSRF token,
//        scraped exactly as the update-set XML upload scrapes its own page.
//
//   POST {instance}/sn_appclient_upload_processor.do?<params>
//        multipart: upload_type=file, load_demo=<true|false>,
//        sysparm_ck=<token>, attachFile=<zip> as <scope>_<version>.zip
//        headers: Cookie + X-UserToken: <token>
//
//   GET  {instance}/api/sn_cicd/progress/<executionTracker>
//        The same tracker endpoint preview/commit use; polled to a terminal
//        state by waitForCicdProgress().
//
// Three rules are contracts, not conveniences:
//
//  * A redirect is never followed and never means success. The processor
//    answers 3xx only when the session/auth disagrees with the request. The SDK
//    transport already refuses redirects (`fetch(..., { redirect: 'error' })`),
//    so a 3xx surfaces as a fetch failure whose cause says "unexpected
//    redirect"; both that shape and a status-carrying error are classified as
//    a hard failure that says the app was not installed.
//  * The only success signal is a JSON body carrying `executionTracker`. A 200
//    with HTML (a login page is the classic case), an empty body, or JSON with
//    no tracker is a failure — never "install started".
//  * The tracker's own verdict decides. A tracker that reports unsuccessful is
//    a failed install even though the upload answered 200.
//
// "Uploaded" is not "installed", and "installed" is not "installed correctly":
// after the tracker goes terminal the caller re-reads the sys_app row and every
// packaged record and compares them with what the package carried. A
// disagreement is a failed deploy, listed field by field, never a warning.

import { AppError, CodeAPI, CodeUsage, errNotJSON } from './errors.js';
import {
  buildAppPackage, buildPackageZip, packageAppSysId, packagedDeletes, packagedRecords, recordVerificationFields,
  scopeVerificationFields,
} from './app-build-package.js';
import { errInvalidProject, TABLE_NAME } from './app-project.js';
import { projectRecords } from './app-install-unit.js';
import { planTableDescriptors } from './app-table-descriptor.js';
import { absent } from './discovery-core.js';
import {
  checkRecordsAgainstSchema, mergePackageSchema, newTableErrors, readInstanceSchema, tableProbeFailure, uncheckedRecordsError,
} from './app-schema.js';
import { isSuccessfulProgress, waitForCicdProgress } from './update-set-apply.js';
import { publishFlows } from './flow-publish.js';
import { parseUploadFormCSRF } from './sdk.js';
import { tableReadParams } from './table-read-params.js';

export const UPLOAD_PROCESSOR = '/sn_appclient_upload_processor.do';
export const UPLOAD_FORM_PATH = '/upload.do?sysparm_target=sys_app';

/**
 * The processor's query string, in the order the connector sends it.
 *
 * `sysparm_register_scope=true` is only sent when the scope does not exist on
 * the instance yet: it tells the platform to create the scope record alongside
 * the app. Sending it for a scope that already exists asks the platform to
 * register a second one.
 *
 * @param {{app: object, registerScope: boolean}} input
 * @returns {URLSearchParams}
 */
export function uploadQueryParams({ app, registerScope }) {
  const params = new URLSearchParams();
  params.set('sysparm_track_fluent_install', 'true');
  params.set('sysparm_async_fluent_install', 'true');
  params.set('sysparm_request_type', 'custom_app');
  params.set('sysparm_fluent_scope_id', packageAppSysId(app));
  params.set('sysparm_fluent_scope_name', String(app.scope));
  params.set('sysparm_fluent_app_version', String(app.version));
  if (registerScope === true) params.set('sysparm_register_scope', 'true');
  return params;
}

/**
 * The multipart body. Field names and the attachment filename are the
 * connector's contract (`<scope>_<version>.zip`).
 *
 * @param {{app: object, zip: Buffer|Uint8Array, csrf: string, demoData?: boolean}} input
 * @returns {FormData}
 */
export function uploadForm({ app, zip, csrf, demoData = false }) {
  const form = new FormData();
  form.set('upload_type', 'file');
  form.set('load_demo', demoData === true ? 'true' : 'false');
  form.set('sysparm_ck', csrf);
  form.set('attachFile', new Blob([zip], { type: 'application/zip' }), `${app.scope}_${app.version}.zip`);
  return form;
}

/**
 * The tracker id from an upload response body, or '' when the body is not a
 * JSON install response.
 *
 * Only `executionTracker` counts. A body that parses as JSON but carries
 * something else (a redirect notice, an error envelope) is not an install.
 *
 * @param {string} body
 * @returns {string}
 */
export function executionTrackerFrom(body) {
  let payload;
  try {
    payload = JSON.parse(String(body ?? ''));
  } catch {
    return '';
  }
  if (!payload || typeof payload !== 'object') return '';
  // The connector reads it at the top level; accept the `result` envelope the
  // table/CICD APIs use without accepting any other key.
  for (const candidate of [payload, payload.result, payload.result?.result]) {
    if (!candidate || typeof candidate !== 'object') continue;
    const value = candidate.executionTracker;
    if (typeof value === 'string' && value.trim()) return value.trim();
    if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  }
  return '';
}

/** A short, non-echoing description of a body that carried no tracker. */
function describeBody(body) {
  const text = String(body ?? '');
  if (!text.trim()) return 'an empty body';
  const size = `${Buffer.byteLength(text, 'utf8')} bytes`;
  return /^\s*</.test(text)
    ? `an HTML document (${size}: a login or error page, not an install response)`
    : `a body without an executionTracker (${size})`;
}

/**
 * Whether a transport error is the refusal-to-follow-a-redirect failure.
 *
 * The SDK forces `redirect: 'error'`, so undici rejects with a TypeError whose
 * cause is "unexpected redirect" and there is no status to read. An error that
 * does carry a 3xx status is the same condition.
 *
 * @param {unknown} error
 * @returns {boolean}
 */
export function isRedirectFailure(error) {
  const status = Number(error?.status);
  if (status >= 300 && status < 400) return true;
  const cause = error?.cause?.message || error?.cause || '';
  return /unexpected redirect|redirect(?:ed)? mode/i.test(String(cause));
}

function notInstalled(message, hint, cause = null) {
  return new AppError(CodeAPI, message, hint, 0, cause);
}

/**
 * Start the install and return its tracker id.
 *
 * Every rejection here happens before the platform has been asked to install
 * anything, so the message can say so plainly.
 *
 * @param {{sdk: object, project: object, zip: Buffer, demoData?: boolean, foreign?: boolean}} input `foreign`: the scope is under another vendor's code
 * @returns {Promise<{tracker: string}>}
 */
async function startInstall({ sdk, project, zip, demoData = false, foreign = false }) {
  const app = project.app;
  const cookies = await sdk._warmSession();

  const formURL = `${sdk.baseURL}${UPLOAD_FORM_PATH}`;
  const html = await sdk.rawRequest(formURL, { method: 'GET', headers: cookies ? { Cookie: cookies } : {} });
  const csrf = parseUploadFormCSRF(html);
  if (!csrf) {
    throw new AppError(
      CodeUsage,
      'The app upload form is unavailable; nothing was uploaded. Check admin access and session authentication.',
      'Installing a custom app needs an authenticated UI session and the admin role. Re-authenticate (jsn auth login) and re-run.',
      0,
    );
  }

  const scopeRows = await sdk.list('sys_scope', new URLSearchParams({
    sysparm_query: `scope=${app.scope}`,
    sysparm_fields: 'sys_id',
    sysparm_limit: '1',
    sysparm_display_value: 'false',
  }));
  // `global` always exists and is never registered by an install. The platform registers scopes under its own vendor code
  // only; asked for another it fails the install with "Unable to register scope", and unasked it installs the app.
  const registerScope = !foreign && app.scope !== 'global' && !(Array.isArray(scopeRows) && scopeRows.length > 0);

  const params = uploadQueryParams({ app, registerScope });
  const endpoint = `${sdk.baseURL}${UPLOAD_PROCESSOR}?${params.toString()}`;
  let body;
  try {
    body = await sdk.rawRequest(endpoint, {
      method: 'POST',
      body: uploadForm({ app, zip, csrf, demoData }),
      headers: {
        ...(cookies ? { Cookie: cookies } : {}),
        'X-UserToken': csrf,
        Referer: formURL,
      },
    });
  } catch (error) {
    if (isRedirectFailure(error)) {
      throw notInstalled(
        `The app install endpoint answered with a redirect instead of an install tracker: the app was not installed.\n`
        + 'This processor never redirects on success — a redirect means the request was not accepted as an authenticated install (session or CSRF conflict).',
        'Re-authenticate this profile (jsn auth login), confirm the account still has the admin role, then re-run: jsn app deploy --dir <project> --yes',
        error,
      );
    }
    throw error;
  }

  const tracker = executionTrackerFrom(body);
  if (!tracker) {
    throw notInstalled(
      `The app install was not started: the upload processor answered with ${describeBody(body)}.\n`
      + 'Nothing is treated as installed without an executionTracker.',
      'Check that the account can install custom apps (admin role) and that the instance is not serving a login page. Re-authenticate with jsn auth login and re-run.',
    );
  }
  return { tracker };
}

/**
 * Poll the install tracker to a terminal state and judge its verdict.
 *
 * @param {object} sdk
 * @param {string} tracker
 * @param {object} [options] — waitForCicdProgress seams (timeoutMs, pollMs, wait, now)
 * @returns {Promise<object>} the terminal normalized progress
 */
function resumeCommandFor(rerun, tracker) {
  const base = String(rerun || 'jsn app deploy --dir <project> --yes').trim();
  if (base.includes('--resume')) return base.replace(/--resume\s+\S+/, `--resume ${tracker}`);
  return `${base} --resume ${tracker}`;
}

export async function awaitInstall(sdk, tracker, options = {}) {
  // The tracker is the same sn_cicd progress endpoint preview/commit poll, so
  // the waiting is the same code. Only the label a human reads differs.
  let progress;
  try {
    progress = await waitForCicdProgress(sdk, {
      result: { links: { progress: { id: tracker } } },
    }, { ...options, operation: 'app install', inspectHint: 'Application Manager → Installed apps' });
  } catch (error) {
    if (error instanceof AppError && /Timed out after/i.test(error.message)) {
      const resumeCmd = resumeCommandFor(options.rerun, tracker);
      throw new AppError(
        error.code,
        `${error.message}\nInstall tracker sys_id: ${tracker}`,
        `To keep waiting on this install, verify every record, and publish flows without re-uploading:\n  ${resumeCmd}`,
        error.status,
      );
    }
    throw error;
  }

  if (!isSuccessfulProgress(progress)) {
    const detail = progress.message ? `: ${progress.message}` : '';
    throw notInstalled(
      `The app install did not succeed (${progress.label}${progress.percent_complete ? `, ${progress.percent_complete}%` : ''})${detail}.\n`
      + 'The upload was accepted, but the install tracker reports a failure, so the app is not deployed.',
      'Inspect Application Manager → Installed apps for this install, then read the install log. '
      + 'The failure detail lives in sys_upgrade_history and its sys_upgrade_history_log rows. '
      + 'The installing user needs read access to both tables: a 403 there means the account cannot see why the install failed. '
      + 'jsn does not repeat the install.',
    );
  }
  return progress;
}

/** Raw text of a field that may be a string or a {value, display_value} object. */
export function rawText(value) {
  if (value === null || value === undefined) return '';
  if (typeof value === 'object') {
    if (value.value !== null && value.value !== undefined) return String(value.value);
    if (value.display_value !== null && value.display_value !== undefined) return String(value.display_value);
    return '';
  }
  return String(value);
}

/** The column that answers this field: a reference held by name is read as its target's name. */
export const readbackColumn = field => field.readAs ?? field.name;

/** Why the instance's row did not answer for this field. */
export const unreadReason = field => (field.readAs ? `the instance did not show ${field.readAs}` : 'not a column on this table');

/**
 * The one platform-normalized field value captured in live readback: a
 * table's own (collection, empty element) sys_dictionary row uploaded with a
 * blank attributes string came back with the platform default
 * `enforce_dot_walk_cross_scope_access=true`. The match is exact: any authored
 * value (including `false`), any other instance value, or any other row shape
 * remains a disagreement.
 */
function platformNormalizedField(field, actual, context) {
  if (context?.table !== 'sys_dictionary'
    || field.name !== 'attributes'
    || field.value !== ''
    || actual !== 'enforce_dot_walk_cross_scope_access=true') return false;
  const expected = context.record?.fields;
  const row = context.actualRow;
  if (!expected || !row) return false;
  if (rawText(expected.element) !== '' || rawText(expected.internal_type) !== 'collection') return false;
  const returned = name => Object.hasOwn(row, name) && row[name] !== undefined && row[name] !== null;
  if (!returned('name') || !returned('element') || !returned('internal_type')) return false;
  const expectedName = rawText(expected.name);
  return expectedName !== ''
    && rawText(row.name) === expectedName
    && rawText(row.element) === ''
    && rawText(row.internal_type) === 'collection';
}

/**
 * How one field the package carries differs from what the instance stored.
 *
 * The single comparison both the post-install readback (`verifyInstall`) and
 * the pre-install plan (`app-plan.js`) use, so a plan can never disagree with
 * the verdict a deploy would reach. Code fields are compared as bytes: the
 * package writes a script verbatim (CRLF and BOM included), so anything the
 * instance changed is a real difference, not a formatting nicety.
 *
 * @param {{name: string, value: string, code?: boolean}} field
 * @param {unknown} actual — the instance's raw value
 * @param {{table?: string, record?: object, actualRow?: object}|null} [context] — expected record and
 *   actual returned row for exact platform normalizations
 * @returns {null|{code: boolean, package_value?: string, instance_value?: string,
 *   package_bytes?: number, instance_bytes?: number, first_difference_byte?: number}}
 */
export function fieldDifference(field, actualRaw, context = null) {
  const actual = rawText(actualRaw);
  if (field.code) {
    const uploaded = Buffer.from(field.value, 'utf8');
    const stored = Buffer.from(actual, 'utf8');
    if (uploaded.equals(stored)) return null;
    const limit = Math.min(uploaded.length, stored.length);
    let offset = 0;
    while (offset < limit && uploaded[offset] === stored[offset]) offset += 1;
    return {
      code: true,
      package_bytes: uploaded.length,
      instance_bytes: stored.length,
      first_difference_byte: offset,
    };
  }
  // The platform reads a true/false column left blank as false. Only a column
  // whose schema establishes that type gets this reading; an unknown or string
  // column holding the literal "false" is a real disagreement.
  if (field.value !== actual
    && !platformNormalizedField(field, actual, context)
    && !(field.type === 'boolean' && field.value === '' && actual === 'false')) {
    return { code: false, package_value: field.value, instance_value: actual };
  }
  return null;
}

/** Copy a field with its dictionary type when the schema establishes one. */
function typedField(field, columns) {
  const type = columns && Object.hasOwn(columns, field.name) ? columns[field.name]?.type : '';
  return type ? { ...field, type } : field;
}

/**
 * Compare one field the package carried with what the instance stored, as the
 * one line a failed deploy reports. Null when they agree.
 */
function compareField({ table, sysId, field, actual, record = null, actualRow = null }) {
  const difference = fieldDifference(field, actual, { table, record, actualRow });
  if (!difference) return null;
  if (difference.code) {
    return `${table}/${sysId} ${field.name}: stored script is not the uploaded script `
      + `(uploaded ${difference.package_bytes} bytes, stored ${difference.instance_bytes} bytes, `
      + `first difference at byte ${difference.first_difference_byte})`;
  }
  return `${table}/${sysId} ${field.name}: uploaded ${JSON.stringify(difference.package_value)}, `
    + `instance has ${JSON.stringify(difference.instance_value)}`;
}

/** The query one identity read sends, shared by the lenient and strict reads. */
function rowQuery(sysId, fieldNames) {
  return new URLSearchParams({
    sysparm_query: `sys_id=${sysId}`,
    sysparm_fields: fieldNames.join(','),
    sysparm_limit: '1',
    sysparm_display_value: 'false',
  });
}

/**
 * Fetch one row by sys_id with raw (not display) values, and the set of columns
 * the table actually returned (a column that does not exist is absent, not empty).
 *
 * The lenient seam is deliberate for the record readback: there a short answer
 * is compared against the record count and reported as a disagreement. A
 * tombstone is different — "no rows" *is* the evidence — so it reads through
 * readRowStrict instead.
 */
export async function readRow(sdk, table, sysId, fieldNames) {
  const found = await sdk.list(table, rowQuery(sysId, fieldNames));
  const rows = Array.isArray(found) ? found : [];
  // A table that does not carry a column omits it from the row, so the payload's
  // value was never stored anywhere to read back. Report what came back and let
  // the comparison skip the rest instead of demanding an impossible match.
  const present = new Set(rows.length ? Object.keys(rows[0]) : []);
  return { rows, present };
}

// Rows of a table can hold a sys_id the package did not carry: the platform
// writes each column's label row (sys_documentation) itself when the dictionary
// rows are inserted, assigns sys_dictionary rows its own ids (matched by
// (name, element), element empty for the collection row), and a table's own row
// (sys_db_object) keeps the sys_id it already has. Each is still the one row for
// its natural key: read by that key, it must be exactly one row, and every field
// is compared as usual.
const KEY_VALUE = /^[A-Za-z0-9_$.-]*$/;
function naturalKeyPart(value) {
  return typeof value === 'string' && KEY_VALUE.test(value);
}
export function naturalKeyQuery(record) {
  const fields = record.fields ?? {};
  const name = fields.name;
  const element = fields.element === undefined ? '' : fields.element;
  const language = fields.language === undefined ? 'en' : fields.language;
  if (!naturalKeyPart(name) || !name || !naturalKeyPart(element) || !naturalKeyPart(language)) return null;
  if (record.table === 'sys_db_object') return `name=${name}`;
  if (record.table === 'sys_dictionary') {
    return `name=${name}^${element ? `element=${element}` : 'elementISEMPTY'}`;
  }
  if (record.table !== 'sys_documentation') return null;
  return `name=${name}^${element ? `element=${element}` : 'elementISEMPTY'}^language=${language}`;
}

/**
 * Read the installed row a packaged record became: by sys_id, and for a table or
 * label row the package's sys_id does not name, by its natural key.
 * `sysId` is the instance's id for the row; `key` is set when the key found it.
 */
export async function readInstalledRow(sdk, record, fieldNames) {
  const read = await readRow(sdk, record.table, record.sys_id, fieldNames);
  const key = read.rows.length ? null : naturalKeyQuery(record);
  if (!key) return { ...read, sysId: record.sys_id, key: null };
  const found = await sdk.list(record.table, new URLSearchParams({
    sysparm_query: key,
    sysparm_fields: fieldNames.join(','),
    sysparm_limit: '2',
    sysparm_display_value: 'false',
  }));
  const rows = Array.isArray(found) ? found : [];
  const present = new Set(rows.length ? Object.keys(rows[0]) : []);
  return { rows, present, sysId: rows.length === 1 ? rawText(rows[0].sys_id) : record.sys_id, key };
}

// Read-only verification batches at most fifty exact GETs per Batch API call.
// Each item is the same table query readInstalledRow would send; nothing is
// cached across invocations and an item that is missing, unserviced or errored
// fails the readback rather than looking like an absent row. Endpoint absence
// (404/405/501) returns null so the caller keeps the ordinary individual path.
const READBACK_BATCH_SIZE = 50;
const BATCH_UNSUPPORTED = new Set([404, 405, 501]);

function readbackBatchError(item) {
  const detail = item?.error || {};
  const detailStatus = detail.status == null ? null : Number(detail.status);
  const itemStatus = item?.status == null ? null : Number(item.status);
  const status = Number.isFinite(detailStatus) ? detailStatus : Number.isFinite(itemStatus) ? itemStatus : 0;
  const code = detail.code || (status === 401 ? 'auth_error' : status === 403 ? 'forbidden' : status ? CodeAPI : 'network_error');
  return new AppError(code, detail.message || `Readback batch request failed${status ? ` (HTTP ${status})` : ''}`, '', status);
}

function readbackMalformed(item, detail) {
  const id = item && typeof item === 'object' && typeof item.id === 'string' ? ` ${item.id}` : '';
  return new AppError('malformed_response', `Invalid readback batch response${id}: ${detail}`, '', 0);
}

function readbackRowsFromBatch(item, fieldsParam) {
  if (!item || typeof item !== 'object') throw readbackMalformed(item, 'missing item result');
  if (item.serviced === false || item.serviced === null) throw readbackBatchError(item);
  if (item.serviced !== true) throw readbackMalformed(item, 'expected serviced true');
  if (item.ok === false) throw readbackBatchError(item);
  if (item.ok !== true) throw readbackMalformed(item, 'expected ok true');
  if (!Number.isInteger(item.status) || item.status < 200 || item.status >= 300) {
    throw readbackMalformed(item, 'expected an explicit 2xx status');
  }
  const data = item.data;
  if (typeof data === 'string') throw errNotJSON(item.status, data);
  if (!data || typeof data !== 'object' || Array.isArray(data) || !Array.isArray(data.result)) {
    throw readbackMalformed(item, 'expected a JSON envelope with a result array');
  }
  const rows = data.result;
  if (rows.length && !/\buser_password\b/.test(fieldsParam)) {
    for (const row of rows) if (row && typeof row === 'object') delete row.user_password;
  }
  return rows;
}

function readbackBatchRequest(sdk, id, table, params) {
  return {
    id,
    method: 'GET',
    url: `/api/now/table/${table}?${tableReadParams(params, sdk).toString()}`,
  };
}

async function fetchReadbackBatch(sdk, requests, fieldsParams) {
  let batch;
  try {
    batch = await sdk.batch(requests, { fallback: false, chunkSize: requests.length });
  } catch (error) {
    if (BATCH_UNSUPPORTED.has(Number(error?.status))) return null;
    throw error;
  }
  if (!batch || !Array.isArray(batch.results) || batch.results.length !== requests.length) {
    throw new AppError(CodeAPI, 'Invalid Batch API response: expected one result per readback request', '', 0);
  }
  const byId = new Map();
  for (const item of batch.results) {
    if (!item || typeof item.id !== 'string' || byId.has(item.id)) {
      throw new AppError(CodeAPI, 'Invalid Batch API response: duplicate or missing readback result ID', '', 0);
    }
    byId.set(item.id, item);
  }
  return requests.map((request, index) => {
    const item = byId.get(request.id);
    if (!item) throw new AppError(CodeAPI, 'Invalid Batch API response: missing correlated readback result', '', 0);
    return readbackRowsFromBatch(item, fieldsParams[index]);
  });
}

/**
 * The batched form of readInstalledRow for a successful verification pass.
 * Returns one read result per check in order, preserving each sys_id read and
 * its natural-key fallback as separate exact subrequests. Returns null when the
 * Batch endpoint is unavailable so the caller uses readInstalledRow unchanged.
 */
async function readInstalledRowsBatched(sdk, checks) {
  const reads = checks.map(check => ({
    rows: [], present: new Set(), sysId: check.record.sys_id, key: null,
  }));
  for (let offset = 0; offset < checks.length; offset += READBACK_BATCH_SIZE) {
    const chunk = checks.slice(offset, offset + READBACK_BATCH_SIZE);
    const requests = chunk.map((check, index) => readbackBatchRequest(
      sdk, `readback-id-${offset + index}`, check.record.table, rowQuery(check.record.sys_id, check.fieldNames),
    ));
    const rowsByRequest = await fetchReadbackBatch(sdk, requests, chunk.map(check => check.fieldNames.join(',')));
    if (!rowsByRequest) return null;
    for (let index = 0; index < chunk.length; index += 1) {
      const rows = rowsByRequest[index];
      reads[offset + index] = {
        rows,
        present: new Set(rows.length ? Object.keys(rows[0]) : []),
        sysId: chunk[index].record.sys_id,
        key: null,
      };
    }
  }
  const fallbacks = [];
  for (let index = 0; index < checks.length; index += 1) {
    if (reads[index].rows.length) continue;
    const key = naturalKeyQuery(checks[index].record);
    if (key) fallbacks.push({ index, key });
  }
  for (let offset = 0; offset < fallbacks.length; offset += READBACK_BATCH_SIZE) {
    const chunk = fallbacks.slice(offset, offset + READBACK_BATCH_SIZE);
    const requests = chunk.map(({ index, key }, position) => readbackBatchRequest(
      sdk, `readback-key-${offset + position}`, checks[index].record.table, new URLSearchParams({
        sysparm_query: key,
        sysparm_fields: checks[index].fieldNames.join(','),
        sysparm_limit: '2',
        sysparm_display_value: 'false',
      }),
    ));
    const rowsByRequest = await fetchReadbackBatch(
      sdk, requests, chunk.map(({ index }) => checks[index].fieldNames.join(',')),
    );
    if (!rowsByRequest) return null;
    for (let index = 0; index < chunk.length; index += 1) {
      const { index: checkIndex, key } = chunk[index];
      const rows = rowsByRequest[index];
      reads[checkIndex] = {
        rows,
        present: new Set(rows.length ? Object.keys(rows[0]) : []),
        sysId: rows.length === 1 ? rawText(rows[0].sys_id) : checks[checkIndex].record.sys_id,
        key,
      };
    }
  }
  return reads;
}

/**
 * The strict twin of readInstalledRow, for a preview.
 *
 * A preview decides what will be added, so "the row is not there" and "the
 * response could not be read" must never look alike: the lenient seam answers
 * [] for a 2xx body without a result array, and the plan would print that as an
 * add. Both reads go through the strict seam, and a malformed answer throws.
 */
export async function readInstalledRowStrict(sdk, record, fieldNames) {
  const read = await readRowStrict(sdk, record.table, record.sys_id, fieldNames);
  const key = read.rows.length ? null : naturalKeyQuery(record);
  if (!key) return { ...read, sysId: record.sys_id, key: null };
  const found = await sdk.listStrict(record.table, new URLSearchParams({
    sysparm_query: key,
    sysparm_fields: fieldNames.join(','),
    sysparm_limit: '2',
    sysparm_display_value: 'false',
  }));
  if (!Array.isArray(found)) {
    const error = new Error(`Malformed table response for ${record.table}: expected a result array`);
    error.code = 'malformed_response';
    throw error;
  }
  const present = new Set(found.length ? Object.keys(found[0]) : []);
  return { rows: found, present, sysId: found.length === 1 ? rawText(found[0].sys_id) : record.sys_id, key };
}

/**
 * The child choices that can stand in for a descriptor table's
 * sys_choice_set carrier row, or null when the record keeps normal
 * verification.
 *
 * Fallback is offered only for the exact logical carrier shape the package
 * emits for a descriptor table: name, element, sys_class_name=sys_choice_set,
 * sys_name=element and sys_package=<app sys_id>, with no other authored field.
 * Any unknown or carrier-owned field declines fallback and keeps the existing
 * exact carrier check. The table and element must also appear as a column with
 * authored choices in the structured choice coverage rendered alongside the
 * table's bootstrap descriptor XML. Non-descriptor (update-document) carriers
 * never get this check.
 */
export function descriptorCarrierChoices(project, record, descriptors = null) {
  if (record?.table !== 'sys_choice_set') return null;
  const fields = record.fields ?? {};
  const supported = ['name', 'element', 'sys_class_name', 'sys_name', 'sys_package'];
  const keys = Object.keys(fields);
  if (keys.length !== supported.length || !supported.every(key => Object.hasOwn(fields, key))) return null;
  const table = rawText(fields.name);
  const element = rawText(fields.element);
  if (!table || !element || !naturalKeyPart(table) || !naturalKeyPart(element)) return null;
  if (rawText(fields.sys_class_name) !== 'sys_choice_set'
    || rawText(fields.sys_name) !== element
    || rawText(fields.sys_package) !== packageAppSysId(project.app)) return null;
  const planned = descriptors ?? planTableDescriptors(project).descriptors;
  if (!Array.isArray(planned)) return null;
  const descriptor = planned.find(item => item.table === table);
  if (!descriptor || !Array.isArray(descriptor.choiceCoverage)) return null;
  const coverage = descriptor.choiceCoverage.find(item => item.element === element);
  if (!coverage || !Array.isArray(coverage.choices) || !coverage.choices.length) return null;
  const choices = packagedRecords(project).filter(choice => (
    choice.table === 'sys_choice'
    && rawText(choice.fields?.name) === table
    && rawText(choice.fields?.element) === element
  ));
  if (!choices.length || coverage.choices.length !== choices.length) return null;
  const coveredIds = new Set(coverage.choices.map(choice => rawText(choice.sys_id)));
  if (choices.some(choice => !coveredIds.has(String(choice.sys_id)))) return null;
  return { table, element, choices };
}

/**
 * Verify an absent descriptor carrier through its installed child choices.
 *
 * Both reads use the strict Table API seam: a malformed envelope must never
 * look like an absent carrier or an empty child choice list. Satisfied only
 * when the instance holds exactly one actual sys_choice row for every authored
 * child, with unique sys_ids, every required scope-less child field present and
 * equal, and actual name/element bound to this carrier's table and element.
 * The scope-less child excludes the synthetic sys_scope and sys_package
 * columns the package does not upload. Any unread required child field makes
 * the carrier unsatisfied and is reported; missing, duplicate, extra or
 * different children also leave it unsatisfied.
 *
 * @returns {Promise<null|{satisfied: boolean, count?: number, reason?: string,
 *   unverified_fields?: string[]}>}
 */
export async function verifyDescriptorChoiceCarrier({
  sdk, project, record, app, schema = null, descriptors = null,
}) {
  const carrier = descriptorCarrierChoices(project, record, descriptors);
  if (!carrier) return null;
  const { table, element, choices } = carrier;
  const fieldsByChoice = choices.map(choice => recordVerificationFields(choice, app)
    .filter(field => field.verify !== false
      && field.name !== 'sys_scope'
      && field.name !== 'sys_package'
      && field.name !== 'sys_update_name'));
  const requested = new Set(['sys_id', 'name', 'element']);
  for (const fields of fieldsByChoice) {
    for (const field of fields) requested.add(readbackColumn(field));
  }
  const params = new URLSearchParams({
    sysparm_query: `name=${table}^element=${element}`,
    sysparm_fields: [...requested].join(','),
    sysparm_limit: String(choices.length + 1),
    sysparm_display_value: 'false',
  });
  const rows = await sdk.listStrict('sys_choice', params);
  if (!Array.isArray(rows)) {
    const error = new Error('Malformed table response for sys_choice: expected a result array');
    error.code = 'malformed_response';
    throw error;
  }
  if (rows.length !== choices.length) {
    return {
      satisfied: false,
      reason: `expected ${choices.length} child choice row(s) for ${table}.${element}, the instance returned ${rows.length}`,
    };
  }
  const byId = new Map();
  for (const row of rows) {
    const id = rawText(row.sys_id).trim();
    if (!id || byId.has(id)) {
      return { satisfied: false, reason: `child choices for ${table}.${element} do not have unique sys_ids` };
    }
    byId.set(id, row);
  }
  const columns = schema?.tables?.sys_choice;
  const failures = [];
  const unverified = [];
  for (let index = 0; index < choices.length; index += 1) {
    const choice = choices[index];
    const expectedId = String(choice.sys_id);
    const actual = byId.get(expectedId);
    if (!actual) {
      failures.push(`child choice sys_choice/${expectedId} (${rawText(choice.fields?.value)}) is absent`);
      continue;
    }
    const present = new Set(Object.keys(actual));
    if (!present.has('name') || rawText(actual.name) !== table
      || !present.has('element') || rawText(actual.element) !== element) {
      failures.push(`child choice sys_choice/${expectedId} is not bound to ${table}.${element}`);
    }
    for (const field of fieldsByChoice[index]) {
      const column = readbackColumn(field);
      if (!present.has(column)) {
        unverified.push(`sys_choice/${expectedId} ${field.name}: the instance did not return ${column}`);
        continue;
      }
      const difference = compareField({
        table: 'sys_choice',
        sysId: expectedId,
        field: typedField(field, columns),
        actual: rawText(actual[column]),
        record: choice,
        actualRow: actual,
      });
      if (difference) failures.push(difference);
    }
  }
  if (unverified.length) {
    failures.push(`required child choice field(s) were not returned: ${unverified.join('; ')}`);
  }
  if (failures.length) {
    return {
      satisfied: false,
      reason: failures.join('; '),
      ...(unverified.length ? { unverified_fields: unverified } : {}),
    };
  }
  return { satisfied: true, count: choices.length };
}

/**
 * Read-only target identity guard for descriptor-bearing tables.
 *
 * The package bootstrap descriptor is only safe when the target has no
 * `sys_db_object` row for the table (a new table) or exactly one row whose
 * sys_id and app scope match the authored values. A different sys_id (including
 * one merged #1393's natural-key readback would accept), a foreign or unreadable
 * scope, duplicate rows and an unreadable lookup are all refused before upload:
 * the descriptor must never repin or bootstrap an existing table through the
 * key fallback.
 *
 * @param {{sdk: object, project: object}} input
 * @returns {Promise<string[]>} one problem line per unsafe descriptor table
 */
export async function descriptorTargetProblems({ sdk, project }) {
  const app = project.app;
  const appSysId = packageAppSysId(app);
  const expectedScopes = new Set(app.scope === 'global' ? ['global', appSysId] : [appSysId]);
  const { descriptors } = planTableDescriptors(project);
  const problems = [];
  for (const { table, sys_id: authoredId } of descriptors) {
    let rows;
    try {
      const found = await sdk.listStrict('sys_db_object', new URLSearchParams({
        sysparm_query: `name=${table}`,
        sysparm_fields: 'sys_id,name,sys_scope',
        sysparm_limit: '2',
        sysparm_display_value: 'false',
      }));
      if (!Array.isArray(found)) {
        throw new Error(`Malformed table response for sys_db_object: expected a result array`);
      }
      rows = found;
    } catch (error) {
      const detail = String(error?.message || error).split('\n')[0].trim();
      problems.push(`descriptor table ${table}: the target sys_db_object lookup by name=${table} could not be read `
        + `(${detail}); refusing to upload without proving table identity`);
      continue;
    }
    if (rows.length === 0) continue;
    if (rows.length > 1) {
      problems.push(`descriptor table ${table}: the target holds ${rows.length} rows for name=${table}; `
        + 'expected exactly 0 (new table) or exactly one matching the authored sys_id and app scope');
      continue;
    }
    const row = rows[0];
    const actualId = rawText(row.sys_id).trim();
    if (actualId !== authoredId) {
      problems.push(`descriptor table ${table}: target sys_db_object has different sys_id ${actualId || '(unread)'} `
        + `than authored ${authoredId}; refusing to repin an existing table`);
      continue;
    }
    const actualScope = rawText(row.sys_scope).trim();
    if (!actualScope) {
      problems.push(`descriptor table ${table}: target sys_db_object ${actualId} scope could not be read; `
        + `refusing to bootstrap a table without matching app scope ${app.scope}`);
      continue;
    }
    if (!expectedScopes.has(actualScope)) {
      problems.push(`descriptor table ${table}: target sys_db_object ${actualId} belongs to scope ${actualScope}, `
        + `not app scope ${app.scope} (${appSysId}); refusing to bootstrap a foreign-scoped table`);
    }
  }
  return problems;
}

/** Refuse an install with descriptor-bearing tables before the upload request. */
export async function assertDescriptorTargetsSafe({ sdk, project }) {
  const problems = await descriptorTargetProblems({ sdk, project });
  if (!problems.length) return;
  throw new AppError(
    CodeAPI,
    `Refusing to upload descriptor-bearing table(s):\n${problems.map(line => `  - ${line}`).join('\n')}\n`
      + 'Nothing was uploaded.',
    'A bootstrap descriptor is only uploaded for a new table, or for an existing table whose sys_db_object '
      + 'sys_id and app scope match the package. Resolve the target conflict or remove the table descriptor path.',
    0,
  );
}

/**
 * Fetch one row by sys_id and fail closed on a malformed answer.
 *
 * The lenient `list` seam turns any body without a `result` array into `[]`,
 * which is indistinguishable from "the row is gone". For a tombstone that
 * leniency would let a 200-with-HTML page or an error envelope prove a delete
 * that never happened: only a well-formed empty result may prove absence. The
 * strict seam throws on a malformed envelope, and the Array check covers a
 * seam (a fake, an older client) that hands back the wrong shape instead.
 */
export async function readRowStrict(sdk, table, sysId, fieldNames) {
  const found = await sdk.listStrict(table, rowQuery(sysId, fieldNames));
  if (!Array.isArray(found)) {
    const error = new Error(`Malformed table response for ${table}: expected a result array`);
    error.code = 'malformed_response';
    throw error;
  }
  const present = new Set(found.length ? Object.keys(found[0]) : []);
  return { rows: found, present };
}

/**
 * Whether each tombstoned row exists right now: `present`, `absent`, or
 * `unknown` when the read itself failed.
 *
 * This is read *before* the upload, and it is what makes a delete provable. An
 * empty result afterwards is ambiguous on its own: a row the account cannot see
 * (an ACL that hides it, a table that refuses the read) returns no rows exactly
 * like a deleted row does, so "nothing came back" is not evidence that this
 * deploy removed anything. Comparing the two reads is:
 *
 *   present before, absent after  -> this install deleted it
 *   absent before, absent after   -> nothing to prove; the delete was a no-op
 *   unreadable before             -> unverified, never counted as a delete
 *
 * @param {object} sdk
 * @param {object} project
 * @returns {Promise<Map<string, 'present'|'absent'|'unknown'>>} keyed by table/sys_id
 */
export async function readDeletePresence(sdk, project) {
  const presence = new Map();
  for (const tombstone of packagedDeletes(project)) {
    const key = `${tombstone.table}/${tombstone.sys_id}`;
    try {
      const read = await readRowStrict(sdk, tombstone.table, tombstone.sys_id, ['sys_id']);
      presence.set(key, read.rows.length === 0 ? 'absent' : 'present');
    } catch {
      // A failed or malformed read is not an absence: the row may be there and
      // invisible. `checkDeletes` refuses to count those as a delete.
      presence.set(key, 'unknown');
    }
  }
  return presence;
}

/**
 * Judge every tombstone against the instance, using the pre-install presence.
 *
 * @param {{sdk: object, project: object, before: Map<string,string>|null}} input
 * @returns {Promise<{verified: number, total: number, already_absent: string[],
 *   unverified: string[], mismatches: string[]}>}
 */
async function checkDeletes({ sdk, project, before }) {
  const tombstones = packagedDeletes(project);
  const mismatches = [];
  const alreadyAbsent = [];
  const unverified = [];
  let verified = 0;

  for (const tombstone of tombstones) {
    const label = `${tombstone.table}/${tombstone.sys_id}`;
    // `readRowStrict` asks for sys_id only (the row's fields are irrelevant
    // once it must not exist), and fails closed on a malformed answer. One
    // tombstone the account cannot read is that tombstone's problem: the loop
    // records it as unverified and keeps judging the rest, so a single 403
    // cannot discard the other results or the install report around them.
    let read;
    try {
      read = await readRowStrict(sdk, tombstone.table, tombstone.sys_id, ['sys_id']);
    } catch (error) {
      const detail = String(error?.message || error).split('\n')[0].trim();
      unverified.push(`${label}: the row could not be read back after the install (${detail}), `
        + 'so this deploy cannot claim the deletion');
      continue;
    }
    if (read.rows.length > 0) {
      mismatches.push(`${label}: the package deletes this row `
        + `(records/${tombstone.table}/${tombstone.slug}.deleted.json), but the instance still holds `
        + `${read.rows.length === 1 ? 'it' : `${read.rows.length} rows for it`}`);
      continue;
    }

    const wasThere = before instanceof Map ? before.get(label) : undefined;
    if (wasThere === 'present') {
      verified += 1;
      continue;
    }
    if (wasThere === 'absent') {
      alreadyAbsent.push(`${label}: already absent before this deploy; the DELETE member was a no-op`);
      continue;
    }
    // Either the pre-install read failed, or no pre-read was taken (a caller
    // verifying an install it did not start). An absent row is consistent with
    // a successful delete and with a row this account cannot see, so it is
    // reported as unverified rather than counted as a delete.
    unverified.push(`${label}: the row is absent, but its presence before the install was not `
      + 'observable, so this deploy cannot claim the deletion');
  }

  return { verified, total: tombstones.length, already_absent: alreadyAbsent, unverified, mismatches };
}

export function skippedDemoRecord(record) {
  return `${record.table}/${record.sys_id} (install: demo; --demo-data not requested)`;
}

/**
 * Read back everything the package installed and compare it field by field.
 *
 * Returns every disagreement rather than stopping at the first: an operator
 * fixing a project needs the whole list, and a deploy that reports "1 of 7
 * verified" without saying which six failed is not actionable.
 *
 * Tombstones (#763) are proved the way a delete can be: the row was there
 * before the install and is gone after it. A DELETE member the instance accepted
 * but did not apply — a scope or ACL refusal, a row another update set recreated
 * — leaves the record exactly where it was, so a readback that skipped it would
 * report a successful delete that never happened.
 *
 * A `demo` record is installed only when the caller requested demo data. When
 * it did not, that record is named under `skipped_records` instead of being
 * read back as a missing row; `total` counts only the records the install was
 * asked to apply, so a skipped demo row is never reported as verified.
 *
 * @param {{sdk: object, project: object, before?: Map<string,string>|null, schema?: object|null,
 *   demoData?: boolean, allowDescriptorCarrierFallback?: boolean}} input
 *   `before` is readDeletePresence() from immediately before the upload;
 *   `demoData` is the install's `load_demo` choice (default false)
 * @returns {Promise<{app_verified: boolean, verified: number, total: number,
 *   deletes_verified: number, deletes_total: number, deletes_already_absent: string[],
 *   deletes_unverified: string[], skipped_records: string[], mismatches: string[]}>}
 */
export async function verifyInstall({
  sdk, project, before = null, schema = null, demoData = false, allowDescriptorCarrierFallback = true,
}) {
  const app = project.app;
  const appSysId = packageAppSysId(app);
  const mismatches = [];

  const scopeFields = scopeVerificationFields(project);
  const appColumns = schema?.tables?.sys_app;
  const rows = await sdk.list('sys_app', new URLSearchParams({
    sysparm_query: `scope=${app.scope}`,
    sysparm_fields: scopeFields.map(field => field.name).join(','),
    sysparm_limit: '2',
    sysparm_display_value: 'false',
  }));
  const appRows = Array.isArray(rows) ? rows : [];
  let appVerified = false;
  if (appRows.length !== 1) {
    mismatches.push(`sys_app: expected exactly one row for scope ${app.scope}, the instance returned ${appRows.length}`);
  } else if (rawText(appRows[0].sys_id) !== appSysId) {
    mismatches.push(`sys_app: uploaded sys_id ${appSysId}, the scope ${app.scope} belongs to ${rawText(appRows[0].sys_id) || '(no sys_id)'}`);
  } else {
    appVerified = true;
    for (const field of scopeFields.filter(entry => entry.verify !== false)) {
      const difference = compareField({
        table: 'sys_app', sysId: appSysId, field: typedField(field, appColumns),
        actual: rawText(appRows[0][field.name]), actualRow: appRows[0],
      });
      if (difference) mismatches.push(difference);
    }
  }

  let verified = 0;
  const skipped = [];
  const skippedRecords = [];
  const matchedByKey = [];
  const checkedTables = new Map();
  const records = packagedRecords(project);
  const descriptors = planTableDescriptors(project).descriptors;
  const checks = [];
  for (const record of records) {
    if (record.install === 'demo' && demoData !== true) {
      skippedRecords.push(skippedDemoRecord(record));
      continue;
    }
    const fields = recordVerificationFields(record, app);
    const columns = schema?.tables?.[record.table];
    const fieldNames = fields.map(readbackColumn);
    // A partial sys_db_object update can omit name from the package record;
    // ask for it so the probe uses the installed row's name, not the declaration.
    if (record.table === 'sys_db_object' && !fieldNames.includes('name')) fieldNames.push('name');
    checks.push({ record, fields, columns, fieldNames });
  }
  // Batch the read-only identity/fallback gets when the SDK offers Batch REST;
  // older instances and test fakes keep the ordinary individual read path.
  const batchedReads = typeof sdk.batch === 'function' && checks.length > 1
    ? await readInstalledRowsBatched(sdk, checks) : null;
  for (let checkIndex = 0; checkIndex < checks.length; checkIndex += 1) {
    const { record, fields, columns, fieldNames } = checks[checkIndex];
    const read = batchedReads ? batchedReads[checkIndex] : await readInstalledRow(sdk, record, fieldNames);
    const found = read.rows;
    if (found.length !== 1) {
      if (found.length === 0 && record.table === 'sys_choice_set'
        && allowDescriptorCarrierFallback
        && descriptorCarrierChoices(project, record, descriptors)) {
        let strictRead;
        try {
          strictRead = await readInstalledRowStrict(sdk, record, fieldNames);
        } catch (error) {
          const detail = String(error?.message || error).split('\n')[0].trim();
          mismatches.push(`${record.table}/${record.sys_id}: expected exactly one record, the instance returned 0 `
            + `(the absent carrier could not be proved with a strict read: ${detail})`);
          continue;
        }
        if (strictRead.rows.length !== 0) {
          mismatches.push(`${record.table}/${record.sys_id}: expected exactly one record, the instance returned 0 `
            + `on the initial read but ${strictRead.rows.length} on the strict absence read`);
          continue;
        }
        const carrier = await verifyDescriptorChoiceCarrier({
          sdk, project, record, app, schema, descriptors,
        });
        if (carrier?.satisfied) {
          verified += 1;
          continue;
        }
        if (carrier && !carrier.satisfied) {
          mismatches.push(`${record.table}/${record.sys_id}: expected exactly one record, the instance returned 0 `
            + `(descriptor carrier not satisfied: ${carrier.reason})`);
          continue;
        }
      }
      mismatches.push(`${record.table}/${record.sys_id}: expected exactly one record, the instance returned ${found.length}`
        + (read.key ? ` (none by sys_id, ${found.length} for ${read.key})` : '')
        + (record.table === 'sys_index' && !found.length ? `. The platform writes no record for an index ${record.fields?.logical_table_name} already has on ${record.fields?.col_name_string}; if it has one, only the record is missing` : ''));
      continue;
    }
    const differences = [];
    let unread = false;
    // A matching sys_db_object row does not prove that the installer made
    // the table. Probe the actual Table API, including empty existing tables,
    // before either install success or Flow Designer publication is allowed.
    if (record.table === 'sys_db_object') {
      const name = rawText(found[0].name).trim();
      const scopeReadable = read.present.has('sys_scope');
      const storedScope = scopeReadable ? rawText(found[0].sys_scope) : '';
      const owned = scopeReadable && storedScope === String(appSysId);
      if (!TABLE_NAME.test(name)) {
        differences.push(`sys_db_object/${record.sys_id}: cannot verify actual table: `
          + (name ? `installed name ${JSON.stringify(name)} is not a valid table name` : 'the installed row has no name'));
      } else if (!scopeReadable) {
        differences.push(`sys_db_object/${record.sys_id}: cannot verify table ownership: the instance did not return sys_scope`);
      } else if (owned) {
        if (!checkedTables.has(name)) {
          let missing = '';
          try {
            const result = await sdk.listStrict(name, new URLSearchParams({
              sysparm_fields: 'sys_id',
              sysparm_limit: '1',
              sysparm_display_value: 'false',
            }));
            if (!Array.isArray(result)) {
              const malformed = new Error(`Malformed table response for ${name}: expected a result array`);
              malformed.code = 'malformed_response';
              throw malformed;
            }
          } catch (error) {
            if (absent(error)) missing = error.message;
            else throw tableProbeFailure(error, `sys_db_object/${record.sys_id}: the actual table ${name} could not be verified`);
          }
          checkedTables.set(name, missing);
        }
        const missing = checkedTables.get(name);
        if (missing) differences.push(`sys_db_object/${record.sys_id}: the installed table ${name} does not exist: ${missing}`);
      }
    }
    for (const field of fields) {
      // A field the payload never expected to read back, or one this table does
      // not expose at all, is not a disagreement - it is unverifiable and is
      // reported separately.
      if (field.verify === false) continue;
      // Found by its key, the row carries the platform's sys_id, not the package's.
      if (read.key && field.name === 'sys_id') continue;
      if (!read.present.has(readbackColumn(field))) {
        skipped.push(`${record.table}/${record.sys_id} ${field.name}: ${unreadReason(field)}`);
        // The column is there and what it refers to was not shown, so this record is not verified.
        if (field.readAs) unread = true;
        continue;
      }
      const difference = compareField({
        table: record.table, sysId: record.sys_id, field: typedField(field, columns),
        actual: rawText(found[0][readbackColumn(field)]), record, actualRow: found[0],
      });
      if (difference) differences.push(difference);
    }
    if (differences.length) mismatches.push(...differences);
    else if (!unread) {
      verified += 1;
      if (read.key) matchedByKey.push(`${record.table}/${record.sys_id} is ${record.table}/${read.sysId} (${read.key})`);
    }
  }

  // A delete is proved by the row being gone after the install *and* having
  // been there before it; checkDeletes owns that judgement.
  const deleteChecks = await checkDeletes({ sdk, project, before });
  mismatches.push(...deleteChecks.mismatches);

  return {
    app_verified: appVerified,
    verified,
    total: records.length - skippedRecords.length,
    deletes_verified: deleteChecks.verified,
    deletes_total: deleteChecks.total,
    deletes_already_absent: deleteChecks.already_absent,
    deletes_unverified: deleteChecks.unverified,
    skipped_records: skippedRecords,
    mismatches,
    skipped,
    matched_by_key: matchedByKey,
  };
}

// Flow Designer keeps design-time records in two tables. A packaged flow is a
// sys_hub_flow row; a packaged custom action is a sys_hub_action_type_definition
// row. Both install as drafts: the platform writes the design-time row and
// leaves master_snapshot (the published definition the runtime executes) empty
// until activate_flows compiles one. `status` on a flow and `state` on an
// action are the platform's own lifecycle labels, but flowStatus() judges
// "published" by master_snapshot, so the readback below does the same and
// treats the label as supporting evidence only.
export const FLOW_TABLE = 'sys_hub_flow';
export const ACTION_TABLE = 'sys_hub_action_type_definition';
const DESIGNER_TABLES = new Set([FLOW_TABLE, ACTION_TABLE]);
const DESIGNER_READ_FIELDS = {
  [FLOW_TABLE]: ['sys_id', 'name', 'status', 'master_snapshot'],
  [ACTION_TABLE]: ['sys_id', 'name', 'state', 'master_snapshot'],
};

/**
 * The flow and action records this project packages, in project order.
 *
 * The project directory, not the package zip, is the input: every entry is a
 * record readAppProject() already validated and buildPackageZip() already
 * wrote, so the ids published are exactly the ids installed. Duplicates are
 * collapsed by table/sys_id so one record is never activated twice.
 *
 * @param {object} project — from readAppProject()
 * @param {{demoData?: boolean}} [options] — demo rows are included only when demo data was requested
 * @returns {Array<{sys_id: string, name: string, table: string, kind: string, file: string}>}
 */
export function packagedDesignerRecords(project, { demoData = false } = {}) {
  const items = [];
  const seen = new Set();
  for (const record of project?.records ?? []) {
    if (!DESIGNER_TABLES.has(record.table)) continue;
    if (record.install === 'demo' && demoData !== true) continue;
    const key = `${record.table}/${record.sys_id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    items.push({
      sys_id: String(record.sys_id),
      name: String(record.fields?.name ?? ''),
      table: record.table,
      kind: record.table === FLOW_TABLE ? 'flow' : 'action',
      file: String(record.file ?? ''),
    });
  }
  return items;
}

/** Whether a read-back row carries a published definition or says it is published. */
function rowIsPublished(row) {
  if (rawText(row?.master_snapshot)) return true;
  const lifecycle = rawText(row?.status) || rawText(row?.state);
  return lifecycle.toLowerCase() === 'published';
}

/**
 * Read one designer record back. Never throws: an unreadable row is a reported
 * outcome, not a reason to lose the rest of the report.
 */
async function readDesignerState(sdk, item) {
  try {
    const read = await readRow(sdk, item.table, item.sys_id, DESIGNER_READ_FIELDS[item.table]);
    if (read.rows.length !== 1) {
      return { found: false, name: '', published: false, lifecycle: '', error: '' };
    }
    const row = read.rows[0];
    return {
      found: true,
      name: rawText(row.name),
      published: rowIsPublished(row),
      lifecycle: rawText(row.status) || rawText(row.state),
      error: '',
    };
  } catch (error) {
    return { found: false, name: '', published: false, lifecycle: '', error: String(error?.message || error) };
  }
}

/**
 * Publish the flows and actions this package installed, and report each one.
 *
 * Activation is a separate verdict from the install on purpose. The install
 * tracker says the package was installed; this says whether the installed
 * flows can actually run. A partial activation must not turn a successful
 * install into an unconditional failure (the records are still there and the
 * readback list still belongs to the report), and an install failure must not
 * be hidden behind a cheerful activation. The two verdicts therefore stay in
 * separate fields and separate summary lines.
 *
 * The publisher is flow-publish.js, not a second implementation: it owns the
 * endpoint, the 207/422 body parsing and the FlowDesignerUtils fallback. This
 * function only maps its per-item results onto the packaged records and reads
 * the published column back.
 *
 * There is deliberately no retry. The issue reports an intermittent failure
 * for one flow in four; a retry would hide which flow failed and why, which is
 * the information the operator needs. Every item is named instead.
 *
 * @param {object} sdk
 * @param {object} project
 * @param {object} [options] — publisher seams (background-script timeout)
 * @returns {Promise<object>} the activation verdict
 */
export async function activatePackagedDesignerRecords(sdk, project, options = {}) {
  const items = packagedDesignerRecords(project, { demoData: options.demoData === true });
  if (items.length === 0) {
    // No records means no request: an empty activation call would be a write
    // with nothing to publish, and an empty report section would be ambiguous.
    return {
      status: 'none',
      attempted: false,
      total: 0,
      published: 0,
      stayed_draft: 0,
      failed: 0,
      via: '',
      error: '',
      message: 'No packaged flows or actions; no activation call was made.',
      outcomes: [],
    };
  }

  const flowIDs = items.filter(item => item.table === FLOW_TABLE).map(item => item.sys_id);
  const actionIDs = items.filter(item => item.table === ACTION_TABLE).map(item => item.sys_id);

  let published = null;
  let callError = '';
  try {
    // The rows belong to the app just installed, and the session may have any scope selected. The other options are the
    // background-script fallback's seams; the wfa_fluent path ignores them.
    published = await publishFlows(sdk, flowIDs, actionIDs, { ...options.publish, scope: packageAppSysId(project.app) });
  } catch (error) {
    // The install already succeeded. Losing the install report because
    // activation failed would mask the verdict this command must never hide.
    callError = String(error?.message || error);
  }

  // Results are matched by sys_id, never by position: the endpoint answers
  // flows and actions in one list and the fallback orders items its own way.
  const results = new Map();
  for (const result of published?.results ?? []) {
    const sysId = rawText(result?.sys_id ?? result?.id);
    if (sysId && !results.has(sysId)) results.set(sysId, result);
  }

  const outcomes = [];
  for (const item of items) {
    const result = results.get(item.sys_id);
    const reported = String(result?.status ?? '').toLowerCase();
    const succeeded = reported === 'success' || reported === 'published';
    const reportedReason = rawText(result?.errorMessage) || rawText(result?.message);

    // The readback is the verdict, always. The publisher's answer is a claim:
    // it can throw, omit an item, or say "success" while the row still has no
    // published snapshot. Reading every packaged record gives one rule for every
    // case — published means a published definition exists — and keeps each
    // item's publisher complaint next to that verdict instead of replacing it.
    const state = await readDesignerState(sdk, item);
    const name = item.name || state.name;
    let outcome;
    let reason = '';

    if (state.error) {
      outcome = 'failed';
      reason = `the record could not be read back: ${state.error}`;
    } else if (!state.found) {
      outcome = 'failed';
      reason = 'the record could not be read back';
    } else if (state.published) {
      outcome = 'published';
    } else {
      outcome = 'stayed_draft';
      reason = `${item.table} still has no published snapshot`
        + (state.lifecycle ? ` (${state.lifecycle})` : '');
    }

    if (outcome !== 'published') {
      if (callError) reason = `activation call failed: ${callError}; ${reason}`;
      else if (!result) reason = `the publisher returned no result for this record; ${reason}`;
      else if (!succeeded) {
        reason = `${reportedReason || `the publisher reported "${reported || 'no status'}"`}; ${reason}`;
      }
    } else if (callError) {
      // A row can already carry a snapshot from an earlier deploy (an upgraded
      // action keeps its old master_snapshot). The readback is still the
      // verdict, but it does not acquit this call: the failure that stopped the
      // publisher belongs on the item, or a published-looking row would hide it.
      reason = `activation call failed: ${callError}; the row still carries a published definition`;
    } else if (result && !succeeded) {
      // Same rule for a per-item complaint: the publisher said it did not
      // publish this one, and the readback showing an older snapshot does not
      // make that answer disappear.
      reason = `${reportedReason || `the publisher reported "${reported || 'no status'}"`}; `
        + 'the row still carries a published definition';
    }

    outcomes.push({
      sys_id: item.sys_id,
      name: name || rawText(result?.flow_name),
      table: item.table,
      kind: item.kind,
      outcome,
      reason,
    });
  }

  const publishedCount = outcomes.filter(item => item.outcome === 'published').length;
  const draftCount = outcomes.filter(item => item.outcome === 'stayed_draft').length;
  const failedCount = outcomes.filter(item => item.outcome === 'failed').length;
  // A call that never reached the publisher is a failed activation, even when
  // some rows were already published by an earlier deploy: the per-item
  // readback still reports each row's true state, and the reason says why.
  const status = callError
    ? 'failed'
    : publishedCount === outcomes.length
      ? 'complete'
      : publishedCount === 0 ? 'failed' : 'partial';

  return {
    status,
    attempted: true,
    total: outcomes.length,
    published: publishedCount,
    stayed_draft: draftCount,
    failed: failedCount,
    via: published?.via ?? '',
    error: callError,
    outcomes,
  };
}

/**
 * The dictionary a deploy validates against, read-only.
 *
 * A `--schema` cache is used as given. Otherwise the dictionary is read from
 * the instance itself. A failed read is a hard failure: a deploy that could not
 * check the fields must not upload, and it must never look like it did.
 *
 * @param {{sdk: object, project: object, schema: object|null}} input
 * @returns {Promise<object>} a versioned schema document
 */
async function loadDeploySchema({ sdk, project, schema, resuming = false }) {
  if (schema) return schema;
  // Children install too, so their tables must be in the dictionary read: a
  // child table missing here would fail the check as "not in the schema"
  // rather than validating the columns it actually has.
  const tables = [...new Set(projectRecords(project).map(record => record.table))].sort();
  try {
    return await readInstanceSchema(sdk, tables);
  } catch (error) {
    const detail = String(error?.message || error).split('\n')[0].trim();
    throw new AppError(
      CodeAPI,
      resuming
        ? `The table dictionary could not be read, so the installed package could not be verified: ${detail}`
        : `The table dictionary could not be read, so the package was not uploaded: ${detail}`,
      resuming
        ? 'jsn app deploy --resume verifies every installed record field against sys_dictionary. '
          + 'Grant the account read access to sys_dictionary (and sys_db_object for table inheritance), '
          + 'or pass --schema <file> with an offline dictionary cache, then re-run.'
        : 'jsn app deploy validates every record field against sys_dictionary before it uploads anything. '
          + 'Grant the account read access to sys_dictionary (and sys_db_object for table inheritance), '
          + 'or pass --schema <file> with an offline dictionary cache, then re-run.',
      Number(error?.status) || 0,
      error,
    );
  }
}

/** The path that reports the instance's own vendor prefix (the SDK's connector uses it). */
export const VENDOR_PREFIX_PATH = '/api/now/appcreator/app/vendorprefix';

/**
 * The vendor segment of a scoped project's scope (`x_8821_thing` -> `8821`).
 * Global and unprefixed scopes have none.
 */
export function scopeVendorPrefix(scope) {
  const match = /^x_([a-z0-9]+)_/i.exec(String(scope ?? '').trim());
  return match ? match[1].toLowerCase() : '';
}

/**
 * The instance's vendor prefix, or '' when it cannot be read.
 *
 * A PDI (and many enterprise instances) assign one vendor prefix per instance
 * and only accept scoped applications under it. A package whose scope uses a
 * different prefix is not a custom app to that instance — the installer answers
 * "Unable to install third party application '<scope>'" and nothing explains
 * why, so jsn asks first and refuses with the reason instead.
 *
 * A read failure is not a refusal: an older instance that does not expose the
 * endpoint should still deploy, so this returns '' and the check is skipped.
 *
 * The endpoint answers with the scope form, `x_2317884_` on a PDI; the bare
 * code is accepted too. Either way this returns the code alone (`2317884`),
 * the same shape scopeVendorPrefix takes from a scope.
 *
 * @param {object} sdk
 * @returns {Promise<string>}
 */
export async function readVendorPrefix(sdk) {
  try {
    const body = await sdk.rawRequest(`${sdk.baseURL}${VENDOR_PREFIX_PATH}`, { method: 'GET' });
    const parsed = JSON.parse(String(body ?? ''));
    const prefix = parsed?.result ?? parsed?.vendorPrefix ?? '';
    return typeof prefix === 'string' ? prefix.trim().toLowerCase().replace(/^x_/, '').replace(/_$/, '') : '';
  } catch {
    return '';
  }
}

/** The property that lists every vendor code the instance may author, comma-separated. */
export const COMPANY_KEYS_PROPERTY = 'sn_appauthor.all_company_keys';

/** Parse the property's literal comma-separated list; anything else authorizes no code. */
function parseCompanyKeys(row) {
  if (!row || typeof row !== 'object' || row.name !== COMPANY_KEYS_PROPERTY) return [];
  if (typeof row.value !== 'string' || row.value === '') return [];
  const keys = row.value.split(',');
  return keys.every(key => key && key === key.trim()) ? keys : [];
}

/** The vendor codes the instance may author besides its own, [] when the property is absent, malformed or cannot be read. */
async function readCompanyKeys(sdk) {
  try {
    const rows = await sdk.list('sys_properties', new URLSearchParams({
      sysparm_query: `name=${COMPANY_KEYS_PROPERTY}`,
      sysparm_fields: 'name,value',
      sysparm_limit: '1',
      sysparm_display_value: 'false',
    }));
    return Array.isArray(rows) && rows.length === 1 ? parseCompanyKeys(rows[0]) : [];
  } catch {
    return [];
  }
}

/**
 * Refuse a scoped package whose scope prefix the instance does not accept.
 *
 * @param {{app: object, prefix: string, companyKeys?: string[]}} input
 * @returns {string} the refusal, or '' when the package may install
 */
export function foreignScopeRefusal({ app, prefix, companyKeys = [] }) {
  const scope = String(app?.scope ?? '');
  if (!prefix || scope === 'global') return '';
  const own = scopeVendorPrefix(scope);
  const allowed = Array.isArray(companyKeys) ? companyKeys : [];
  if (!own || own === prefix || allowed.includes(own)) return '';
  return `The application scope "${scope}" uses vendor prefix "${own}", but this instance only accepts `
    + `scoped applications under "x_${prefix}_..." and "${own}" is not among the vendor codes read from ${COMPANY_KEYS_PROPERTY}. A package with a foreign prefix is not a custom `
    + 'application to this instance: the installer answers "Unable to install third party application" '
    + 'and installs nothing. Rename the scope (app.js app.scope, and the app sys_id stays a new '
    + 'application) or deploy to an instance whose vendor prefix is the one the scope claims.';
}

/** Whether a supplied built artifact's entries are exactly the project's current build. */
function builtArtifactMatchesProject(project, built) {
  if (!Array.isArray(built?.entries)) return false;
  let expected;
  try {
    expected = buildAppPackage(project).entries;
  } catch {
    return false;
  }
  if (built.entries.length !== expected.length) return false;
  return expected.every((entry, index) => {
    const supplied = built.entries[index];
    if (!supplied || supplied.name !== entry.name) return false;
    if (!Buffer.isBuffer(supplied.bytes) && !(supplied.bytes instanceof Uint8Array)) return false;
    return Buffer.from(supplied.bytes).equals(entry.bytes);
  });
}

/**
 * Build, upload, wait for the tracker, then verify the instance.
 *
 * @param {object} input
 * @param {object} input.sdk — SDKClient (or a fake with the same transport seam)
 * @param {object} input.project — from readAppProject()
 * @param {{entries: Array, inventory: string, zip: Buffer}} [input.built] — from
 *   buildPackageZip(); built here when omitted
 * @param {boolean} [input.demoData]
 * @param {object|null} [input.schema] — from loadSchemaFile(); read from the
 *   instance when omitted
 * @param {string} [input.schemaFile] — the cache path, for the report
 * @param {object} [input.options] — build clock, tracker seams, rerun hint
 * @returns {Promise<object>} the deploy report
 */
export async function deployAppPackage({
  sdk, project, built = null, demoData = false, schema = null, schemaFile = '', resume = '', options = {},
}) {
  const app = project.app;
  const appSysId = packageAppSysId(app);
  const trackerOpts = { ...(options.tracker || {}), rerun: options.rerun };

  if (resume) {
    const progress = await awaitInstall(sdk, resume, trackerOpts);
    const dictionary = await loadDeploySchema({ sdk, project, schema, resuming: true });
    const verificationSchema = mergePackageSchema(project, dictionary);
    const verification = await verifyInstall({ sdk, project, before: new Map(), schema: verificationSchema, demoData });
    if (verification.mismatches.length) {
      const listed = verification.mismatches.map(line => `  - ${line}`).join('\n');
      const skippedNote = verification.skipped_records.length
        ? `, ${verification.skipped_records.length} demo record(s) skipped because --demo-data was not passed`
        : '';
      const error = new AppError(
        CodeAPI,
        `The app installed, but the instance does not hold what was uploaded: `
        + `${verification.verified} of ${verification.total} records verified${skippedNote}, `
        + `${verification.mismatches.length} disagreement(s).\n${listed}\n`
        + 'This deploy failed: jsn never reports a mismatched install as deployed.',
        `Inspect the installed app (sys_app ${appSysId}, scope ${app.scope}) and re-run: ${options.rerun || 'jsn app deploy --dir <project> --yes'}`,
        0,
      );
      error.report = { ...verification, tracker: resume, app_sys_id: appSysId };
      throw error;
    }
    const activation = await activatePackagedDesignerRecords(sdk, project, { ...options, demoData });
    return {
      app: app.name,
      scope: app.scope,
      version: app.version,
      sys_id: appSysId,
      backend: 'package',
      installed: true,
      resumed: true,
      bytes: 0,
      entries: 0,
      tracker: {
        id: resume,
        status: progress.status,
        label: progress.label,
        percent_complete: progress.percent_complete,
        message: progress.message,
      },
      records: {
        verified: verification.verified,
        total: verification.total,
        app_verified: verification.app_verified,
      },
      matched_by_key: verification.matched_by_key,
      skipped_records: verification.skipped_records,
      unverified_fields: verification.skipped,
      deletes: { verified: 0, total: 0, already_absent: 0, unverified: [] },
      schema: { checked: false, source: 'resumed' },
      warnings: [],
      activation,
    };
  }

  // A build failure throws here, before the first request: nothing is uploaded.
  const artifact = built ?? buildPackageZip(project, { now: options.now });
  // Carrier fallback relies on the project's descriptor choice coverage. Only
  // offer it when the supplied built artifact is exactly the current project
  // build (the CLI path), never for a custom artifact with different entries.
  const allowDescriptorCarrierFallback = !built
    || !planTableDescriptors(project).descriptors.length
    || builtArtifactMatchesProject(project, built);
  // A table classified by the default wrapping decision must stay visible on
  // the write path too: the upload changes rows in that table, and a silent
  // default is exactly what the build summary refuses to be.
  const warnings = Array.isArray(artifact.warnings) ? artifact.warnings : [];

  // Descriptor-bearing tables need a read-only identity check before upload:
  // a descriptor may create a new table or update the same authored table, but
  // never repin a different same-name table or cross into another app scope.
  await assertDescriptorTargetsSafe({ sdk, project });

  // Field validation is the gate before the first request that could install
  // anything. The installer ignores an element that is not a column, so a typo
  // would otherwise ship as a successful install; here it is a rejected deploy
  // with zero requests to the upload processor.
  const dictionary = await loadDeploySchema({ sdk, project, schema });
  const outcome = checkRecordsAgainstSchema(project, dictionary);
  if (outcome.errors.length) throw errInvalidProject(outcome.errors);
  // A record whose table returned no columns was never checked. Uploading it
  // would repeat the original silent-drop bug, so a deploy fails closed.
  if (outcome.unchecked.length) throw uncheckedRecordsError(outcome.unchecked);
  const uncreated = await newTableErrors(sdk, project);
  if (uncreated.length) throw errInvalidProject(uncreated);
  const schemaChecks = {
    checked: true,
    source: schema ? 'file' : 'instance',
    ...(schema && schemaFile ? { file: schemaFile } : {}),
    tables: outcome.tables,
    ...(outcome.package_tables ? { package_tables: outcome.package_tables } : {}),
    records_checked: outcome.checked,
    unverified_references: outcome.unverified,
  };

  // Read what each tombstoned row looks like *before* the upload: a delete is
  // only provable when the row was there to begin with. This read is a GET and
  // happens before anything is uploaded, so a failure here cannot hide a write.
  const beforeDeletes = await readDeletePresence(sdk, project);

  // The instance decides what a custom application is: a foreign vendor prefix
  // is installed as a third-party package and fails with no useful message, so
  // this is checked before the first request.
  const vendorPrefix = await readVendorPrefix(sdk);
  const foreign = foreignScopeRefusal({ app, prefix: vendorPrefix }) !== '';
  const refused = foreign && foreignScopeRefusal({ app, prefix: vendorPrefix, companyKeys: await readCompanyKeys(sdk) });
  if (refused) throw new AppError(CodeUsage, refused, 'Nothing was uploaded and nothing was written.');

  const { tracker } = await startInstall({ sdk, project: { app }, zip: artifact.zip, demoData, foreign });
  const progress = await awaitInstall(sdk, tracker, trackerOpts);

  const verification = await verifyInstall({
    sdk, project, before: beforeDeletes, schema: outcome.schema, demoData, allowDescriptorCarrierFallback,
  });
  if (verification.mismatches.length) {
    const listed = verification.mismatches.map(line => `  - ${line}`).join('\n');
    const deleteCount = verification.deletes_total
      ? `, ${verification.deletes_verified} of ${verification.deletes_total} deletes verified`
      : '';
    const skippedNote = verification.skipped_records.length
      ? `, ${verification.skipped_records.length} demo record(s) skipped because --demo-data was not passed`
      : '';
    const error = new AppError(
      CodeAPI,
      `The app installed, but the instance does not hold what was uploaded: `
      + `${verification.verified} of ${verification.total} records verified${deleteCount}${skippedNote}, `
      + `${verification.mismatches.length} disagreement(s).\n${listed}\n`
      + 'This deploy failed: jsn never reports a mismatched install as deployed.',
      `Inspect the installed app (sys_app ${appSysId}, scope ${app.scope}) and re-run: ${options.rerun || 'jsn app deploy --dir <project> --yes'}`,
      0,
    );
    error.report = { ...verification, tracker, app_sys_id: appSysId };
    throw error;
  }

  // Only a verified install is activated: publishing compiles a runtime
  // snapshot from the design-time rows, so running it against rows that did
  // not match the package would publish the wrong definition. Verification
  // also reads the flow/action rows before activation changes their snapshot
  // pointers, so this order keeps the field-by-field comparison meaningful.
  const activation = await activatePackagedDesignerRecords(sdk, project, { ...options, demoData });

  return {
    app: app.name,
    scope: app.scope,
    version: app.version,
    sys_id: appSysId,
    backend: 'package',
    uploaded: true,
    demo_data: demoData === true,
    bytes: artifact.zip.length,
    entries: artifact.entries.length,
    tracker: {
      id: tracker,
      status: progress.status,
      label: progress.label,
      percent_complete: progress.percent_complete,
      message: progress.message,
    },
    app_verified: verification.app_verified,
    records: { verified: verification.verified, total: verification.total },
    // Label rows the platform made under its own sys_id, found and compared by
    // their table, element and language instead.
    ...(verification.matched_by_key.length ? { matched_by_key: verification.matched_by_key } : {}),
    // Demo rows are installed only with --demo-data; name the ones this deploy
    // skipped instead of counting them as verified or missing.
    skipped_records: verification.skipped_records,
    // What the pre-upload field check covered, and what it could not resolve
    // from the package alone (an external reference is not a failure).
    schema: schemaChecks,
    // A delete the instance did not apply is a failed deploy above; this is the
    // count a successful one reports, so a removal is visible in the result and
    // not only in the absence of a failure. `already_absent` and `unverified`
    // keep a green deploy from claiming a delete it did not prove.
    deletes: {
      verified: verification.deletes_verified,
      total: verification.deletes_total,
      already_absent: verification.deletes_already_absent,
      unverified: verification.deletes_unverified,
    },
    // Fields the target tables do not expose: carried in the payload, not
    // readable back. Reported so a green deploy never hides them.
    unverified_fields: verification.skipped,
    // A separate verdict from the tracker above: the app is installed, but its
    // flows and actions may not all be published. Neither verdict may mask the
    // other, so this is never folded into `tracker` or into an error.
    activation,
    // A table classified by the default wrapping decision: the upload changes
    // rows in that table, so the warning follows the report.
    ...(warnings.length ? { warnings } : {}),
    written_to_instance: true,
  };
}