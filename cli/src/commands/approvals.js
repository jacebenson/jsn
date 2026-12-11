// Approvals commands — top-level `jsn approvals`
//
// Surface (mirrors the atf command set):
//   list                    List approval requests (default: pending, state=requested)
//   show <sys_id>           Read one approval with its target and next commands
//   approve <sys_id>        Approve a pending request (mutation, confirm required)
//   reject <sys_id>         Reject a pending request (mutation, confirm required)
//   submit <table> <sys-id> Request approval on a record (sets approval=requested)
//   history <record>        Show approval progression for a record (number or sys_id)
//
// Data model: sysapproval_approver rows. Each row is one approver's decision on
// one record. Task-backed approvals normally point at the task through
// sysapproval and declare its table in source_table; document_id is populated
// for other document types. Both links are read, never assumed to be the same.
//
// state raw values (sys_choice, verified live on dev227772):
//   not requested / requested / approved / rejected / cancelled / not_required / not_entitled
// Encoded queries must use the RAW value (display shows "Requested").
//
// approve/reject are mutations → confirmDelete + registered in MUTATION_COMMANDS.

import { deferredFamilyDefinition } from '../command-families.js';
import {
  getStringField, interactiveList,
  resolveFieldsParam, assertSafeExactMatch, confirmDelete, lookaheadLimit, cutList,
  buildRerunCommand,
} from '../helpers.js';
import { errUsage, errUsageHint, errNotFound } from '../errors.js';
import { parseEncodedQuery } from '../query-parse.js';

// Raw sysapproval_approver.state values (verified live).
const APPROVAL_STATES = [
  'not requested', 'requested', 'approved', 'rejected',
  'cancelled', 'not_required', 'not_entitled',
];

// Fields every list/show read needs: the decision state plus both target links
// and the source table that says which table the link belongs to.
const APPROVAL_ROW_FIELDS = [
  'sys_id', 'state', 'approver', 'document_id', 'sysapproval', 'source_table',
  'comments', 'sys_created_on', 'sys_updated_on', 'sys_updated_by', 'order', 'due_date',
];

// Default human columns. Derived fields are added by decorateApproval(), not
// requested from sysapproval_approver.
const DEFAULT_COLUMNS = ['state', 'approval_id', 'target_label', 'requested_for', 'approver', 'sys_updated_on'];

const DERIVED_FIELDS = new Set([
  'approval_id', 'approver_sys_id', 'pending', 'decision', 'target', 'target_label', 'target_table',
  'target_number', 'target_description', 'requested_for', 'requester', 'commands', 'warnings',
]);

const SYS_ID = /^[0-9a-f]{32}$/i;
const TABLE_NAME = /^[a-z][a-z0-9_]{0,79}$/i;
const TARGET_BATCH = 5;

/**
 * Map a user-supplied state label to the raw stored value. Accepts display
 * labels ("Requested"), raw values ("requested"), or abbreviated forms
 * ("approved", "rej"). Returns '' for "any", throws for unknown.
 */
export function normalizeApprovalState(input) {
  if (!input) return '';
  const s = String(input).trim().toLowerCase();
  if (!s || s === 'any' || s === 'all') return '';
  if (s === 'pending') return 'requested';
  if (s === 'no longer required') return 'not_required';
  if (s === 'not requested' || s === 'not-entitled' || s === 'not_entitled') {
    return s.replace(/-/g, '_');
  }
  const exact = APPROVAL_STATES.find((v) => v === s);
  if (exact) return exact;
  // prefix match (e.g. "rej" → rejected, "not req" → not requested)
  const match = APPROVAL_STATES.find((v) => v.startsWith(s));
  if (match) return match;
  throw errUsage(`Unknown approval state "${input}". Valid: ${APPROVAL_STATES.join(', ')}, pending, any`);
}

/**
 * Build the encoded query for the approvals list.
 *
 * A record can be linked through document_id (document approvals) or
 * sysapproval (task approvals). Filtering on one loses the other. The two
 * complete legs are joined with ^NQ, so the state/approver filters apply to
 * each leg and an OR never widens past them.
 * @param {object} opts
 * @param {string} opts.state — raw state value ('' = any)
 * @param {string} opts.mineSysID — current user's sys_id for approver filter ('' = skip)
 * @param {string} opts.recordSysID — sys_id of the record being approved ('' = skip)
 * @param {string} opts.userQuery — additional encoded query ANDed on top
 */
export function buildApproverQuery({ state = '', mineSysID = '', recordSysID = '', userQuery = '' }) {
  const base = [state && `state=${state}`, mineSysID && `approver=${mineSysID}`].filter(Boolean);
  if (!recordSysID) return [...base, userQuery].filter(Boolean).join('^');
  return [`document_id=${recordSysID}`, `sysapproval=${recordSysID}`]
    .map(link => [...base, userQuery, link].filter(Boolean).join('^'))
    .join('^NQ');
}

/**
 * Resolve a record (number like CHG0000082, or 32-hex sys_id) via the task
 * superclass. Works for any task-derived table (change, incident, sc_req_item…).
 * @returns {Promise<object>} raw task record
 */
export async function resolveTaskRecord(app, identifier, label = 'record') {
  assertSafeExactMatch(identifier);
  const isSysID = SYS_ID.test(identifier);
  const params = new URLSearchParams();
  params.set('sysparm_query', isSysID ? `sys_id=${identifier}` : `number=${identifier}`);
  params.set('sysparm_limit', '1');
  params.set('sysparm_display_value', 'all');
  const records = await app.sdk.list('task', params);
  if (!records || records.length === 0) throw errNotFound(label, identifier);
  return records[0];
}

/**
 * Fetch the approval rows for a record (the "approval progression"). Both the
 * task link and document link are queried; they are not alternatives to guess
 * between.
 */
export async function approvalRowsForRecord(app, recordSysID) {
  assertSafeExactMatch(recordSysID);
  const params = new URLSearchParams();
  params.set('sysparm_query', `document_id=${recordSysID}^NQsysapproval=${recordSysID}`);
  params.set('sysparm_limit', '100');
  params.set('sysparm_display_value', 'all');
  params.set('sysparm_fields', 'sys_id,state,approver,comments,order,sys_updated_on,reassignment_count,sysapproval,document_id,source_table');
  return app.sdk.list('sysapproval_approver', params);
}

const raw = (value) => (value && typeof value === 'object' ? String(value.value ?? '') : String(value ?? ''));

/** Read exactly one approval row by its raw sys_id and prove the ID matched. */
export async function readApprovalRow(app, approverSysID) {
  const params = new URLSearchParams();
  params.set('sysparm_query', `sys_id=${approverSysID}`);
  params.set('sysparm_limit', '1');
  params.set('sysparm_display_value', 'all');
  params.set('sysparm_fields', APPROVAL_ROW_FIELDS.join(','));
  const [row] = await app.sdk.listStrict('sysapproval_approver', params);
  if (!row || raw(row.sys_id).toLowerCase() !== approverSysID.toLowerCase()) {
    throw errNotFound('approval request', approverSysID);
  }
  return row;
}

function labelOrRaw(rec, field) {
  return getStringField(rec, field) || raw(rec?.[field]);
}

function targetBase(targetId, { table = '', sourceTable = '', error = '', inaccessible = false, rec = null } = {}) {
  const className = rec ? (raw(rec.sys_class_name) || table) : (table || '');
  return {
    sys_id: targetId,
    table: className,
    type: className,
    sys_class_name: className,
    type_label: rec ? getStringField(rec, 'sys_class_name') : '',
    source_table: sourceTable,
    number: rec ? getStringField(rec, 'number') : '',
    description: rec
      ? (getStringField(rec, 'short_description') || getStringField(rec, 'description') || getStringField(rec, 'name') || '')
      : '',
    state: rec ? raw(rec.state) : '',
    state_label: rec ? getStringField(rec, 'state') : '',
    approval: rec ? raw(rec.approval) : '',
    approval_label: rec ? getStringField(rec, 'approval') : '',
    requester: rec ? (labelOrRaw(rec, 'opened_by') || labelOrRaw(rec, 'sys_created_by')) : '',
    requester_sys_id: rec ? (raw(rec.opened_by) || raw(rec.sys_created_by)) : '',
    requested_for: rec ? labelOrRaw(rec, 'requested_for') : '',
    requested_for_sys_id: rec ? raw(rec.requested_for) : '',
    item: rec ? (labelOrRaw(rec, 'cat_item') || labelOrRaw(rec, 'item')) : '',
    item_sys_id: rec ? (raw(rec.cat_item) || raw(rec.item)) : '',
    request: rec ? labelOrRaw(rec, 'request') : '',
    request_sys_id: rec ? raw(rec.request) : '',
    accessible: !inaccessible,
    inaccessible,
    ...(error ? { error } : {}),
  };
}

function targetLabel(target) {
  if (!target) return '';
  const head = [target.type_label || target.type, target.number].filter(Boolean).join(' ');
  if (head && target.description) return `${head} — ${target.description}`;
  if (head) return head;
  return target.description || target.sys_id;
}

/** Read a target with display values, while every machine identity comes from .value. */
async function readTargetRecord(app, table, targetId) {
  const params = new URLSearchParams();
  params.set('sysparm_query', `sys_id=${targetId}`);
  params.set('sysparm_limit', '1');
  params.set('sysparm_display_value', 'all');
  const [row] = await app.sdk.listStrict(table, params);
  return row || null;
}

/**
 * Read the record an approval points at. A task-backed row uses sysapproval
 * plus source_table; a document row uses document_id plus source_table. An
 * undeclared document table is disclosed, never guessed. Reads are ordinary
 * Table API reads with display values, so ACLs remain the provider's decision
 * and human reference labels do not lose their raw IDs.
 */
async function readApprovalTarget(app, row) {
  const sysapproval = raw(row.sysapproval);
  const documentID = raw(row.document_id);
  const targetId = sysapproval || documentID;
  const declared = raw(row.source_table);
  if (!targetId) {
    return { target: null, warnings: [{ code: 'target_missing', message: `Approval ${raw(row.sys_id)} has no document_id or sysapproval link; its record is not readable from this row.` }] };
  }
  if (!SYS_ID.test(targetId)) {
    return {
      target: targetBase(targetId, { sourceTable: declared, inaccessible: true, error: 'invalid_target_id' }),
      warnings: [{ code: 'target_id_invalid', message: `Approval ${raw(row.sys_id)} has an unusable target sys_id "${targetId}"; no record was read.` }],
    };
  }
  const linkWarnings = sysapproval && documentID && sysapproval !== documentID
    ? [{ code: 'target_links_differ', message: `Approval ${raw(row.sys_id)} has different sysapproval (${sysapproval}) and document_id (${documentID}) links; the task link was read and both IDs are retained.` }]
    : [];
  if (declared && !TABLE_NAME.test(declared)) {
    return {
      target: targetBase(targetId, { sourceTable: declared, inaccessible: true }),
      warnings: [...linkWarnings, { code: 'target_table_invalid', message: `Approval ${raw(row.sys_id)} declares an unusable source_table "${declared}"; no table was queried.` }],
    };
  }
  // sysapproval is a task reference; only fall back to the task superclass for
  // that link. A document_id without source_table is not guessed.
  const table = declared || (sysapproval ? 'task' : '');
  if (!table) {
    return {
      target: targetBase(targetId, { sourceTable: declared, inaccessible: true }),
      warnings: [...linkWarnings, { code: 'target_table_unknown', message: `Approval ${raw(row.sys_id)} has document_id ${targetId} but no source_table; the table was not guessed.` }],
    };
  }
  try {
    const rec = await readTargetRecord(app, table, targetId);
    if (!rec || raw(rec.sys_id).toLowerCase() !== targetId.toLowerCase()) {
      return {
        target: targetBase(targetId, { table, sourceTable: declared, inaccessible: true }),
        warnings: [...linkWarnings, { code: 'target_not_verified', message: `Approval ${raw(row.sys_id)} points at ${table} ${targetId}, but the read did not return that exact sys_id.` }],
      };
    }
    const actual = raw(rec.sys_class_name) || table;
    const target = targetBase(targetId, { table: actual, sourceTable: declared, rec });
    const warnings = [...linkWarnings];
    if (declared && declared !== 'task' && actual && actual !== declared) {
      warnings.push({ code: 'source_table_mismatch', message: `Approval ${raw(row.sys_id)} declares source_table ${declared}, but the record reports ${actual}. The record was read from ${table}.` });
    }
    return { target, warnings };
  } catch (error) {
    const denied = error?.status === 403;
    return {
      target: targetBase(targetId, { table, sourceTable: declared, inaccessible: true, error: denied ? 'access_denied' : 'read_failed' }),
      warnings: [{
        code: denied ? 'target_access_denied' : 'target_read_failed',
        message: denied
          ? `Approval ${raw(row.sys_id)} points at ${table} ${targetId}, but this user cannot read it. The approval itself is still listed.`
          : `Approval ${raw(row.sys_id)} points at ${table} ${targetId}, but the record could not be read (${error?.message || 'unknown error'}).`,
      }],
    };
  }
}

/** Build one next command with the effective profile/instance and actor pinned. */
function approvalCommand(app, argv, tokens) {
  const profile = argv?.profile || app?.session?.profileName || '';
  const pinned = [...tokens, ...(argv?.impersonate ? ['--impersonate', argv.impersonate] : [])];
  return buildRerunCommand({ ...argv, profile }, { rerun: pinned });
}

function taskBacked(row) {
  return Boolean(raw(row.sysapproval)) || raw(row.source_table) === 'task';
}

/**
 * Reject new query legs and a leading OR that would bind to generated filters.
 * OR inside a caller condition remains scoped; ORDERBY is a sort directive.
 */
export function assertScopedUserQuery(userQuery) {
  if (typeof userQuery !== 'string') return;
  const leadingTerm = userQuery.trimStart().replace(/^\^+/, '');
  const firstCondition = parseEncodedQuery(userQuery.trimStart()).terms.find(term => term.kind !== 'directive');
  if (/\^NQ/i.test(userQuery) || /^NQ/i.test(leadingTerm) || /^OR(?!DERBY)/.test(leadingTerm) || firstCondition?.connector === 'OR') {
    throw errUsageHint(
      '--query cannot contain ^NQ or start with NQ/OR: it would bypass --mine, --for or --state. Nothing was sent.',
      'Use one AND-scoped condition (^OR inside it is allowed), or filter by sys_id/approver explicitly.'
    );
  }
}

/** Decorate an approval row with its target, pending state and safe next commands. */
function decorateApproval(row, resolved, { app = null, argv = null } = {}) {
  const sysID = raw(row.sys_id);
  const state = raw(row.state);
  const pending = state === 'requested';
  const target = resolved?.target || null;
  const commands = {
    inspect: approvalCommand(app, argv, ['approvals', 'show', sysID]),
    ...(pending ? {
      approve: approvalCommand(app, argv, ['approvals', 'approve', sysID]),
      reject: approvalCommand(app, argv, ['approvals', 'reject', sysID]),
    } : {}),
  };
  const historyRef = target
    ? (target.accessible ? (target.number || target.sys_id) : '')
    : (raw(row.sysapproval) || (raw(row.source_table) === 'task' ? raw(row.document_id) : ''));
  if (historyRef && taskBacked(row)) {
    commands.history = approvalCommand(app, argv, ['approvals', 'history', historyRef]);
  } else if (!taskBacked(row) && target?.accessible && target.table && SYS_ID.test(target.sys_id)) {
    commands.target = approvalCommand(app, argv, ['records', 'get', '--table', target.table, '--sys-id', target.sys_id]);
  }
  return {
    ...row,
    approval_id: sysID,
    approver_sys_id: raw(row.approver),
    pending,
    decision: { pending, authority: 'instance' },
    target,
    target_label: targetLabel(target),
    target_table: target?.table || '',
    target_number: target?.number || '',
    target_description: target?.description || '',
    requested_for: target?.requested_for || '',
    requested_for_sys_id: target?.requested_for_sys_id || '',
    requester: target?.requester || '',
    item: target?.item || '',
    commands,
    ...(resolved?.warnings?.length ? { warnings: resolved.warnings } : {}),
  };
}

/** Fetch distinct targets with a small bounded fan-out and one read each. */
async function enrichApprovals(app, rows, argv = null) {
  const wanted = new Map();
  for (const row of rows) {
    const id = raw(row.sysapproval) || raw(row.document_id);
    if (id) wanted.set(`${raw(row.source_table)}\0${id}`, row);
  }
  const resolved = new Map();
  const queue = [...wanted.entries()];
  let next = 0;
  const worker = async () => {
    while (next < queue.length) {
      const [key, row] = queue[next++];
      resolved.set(key, await readApprovalTarget(app, row));
    }
  };
  await Promise.all(Array.from({ length: Math.min(TARGET_BATCH, queue.length) }, worker));
  return rows.map(row => decorateApproval(row, resolved.get(`${raw(row.source_table)}\0${raw(row.sysapproval) || raw(row.document_id)}`), { app, argv }));
}

/** Raw session identity from the provider, not from a stale profile. */
async function resolveSessionUser(app) {
  const sdk = app?.sdk;
  if (!sdk?.request || !sdk.baseURL) return null;
  const endpoints = [
    ['/api/now/ui/user/current_user', result => result?.user_sys_id],
    ['/api/now/ui/me', result => result?.userID || result?.sys_id || result?.value],
  ];
  for (const [path, pick] of endpoints) {
    try {
      const response = await sdk.request(`${sdk.baseURL}${path}`, { method: 'GET', readOnly: true });
      const id = raw(pick(response?.result));
      if (SYS_ID.test(id)) return { sys_id: id, user_name: response?.result?.user_name || '' };
    } catch { /* older instances lack one endpoint */ }
  }
  return null;
}

/**
 * Resolve the current session user's sys_id for `--mine` filtering.
 *
 * Ladder: the provider's session endpoints (/api/now/ui/user/current_user,
 * then /api/now/ui/me), then the SDK's current-user helper (which reads
 * gs.getUserName() as the session). It never falls back to the profile
 * username: under --impersonate that is the original admin, and filtering by
 * it would silently list another user's approvals. Unresolved identity fails
 * closed with an explicit single-user query alternative.
 */
export async function resolveCurrentUserSysID(app) {
  const session = await resolveSessionUser(app);
  if (session) return session.sys_id;

  if (typeof app?.sdk?.getCurrentUser === 'function') {
    try {
      const user = await app.sdk.getCurrentUser({ touchLastSeen: false });
      const id = raw(user?.sys_id);
      if (SYS_ID.test(id)) return id;
    } catch { /* fall through to the explicit failure */ }
  }

  throw errUsage(
    'Cannot resolve the current user for --mine. ' +
    'Check the connection or pass --query "approver=<sys_id>" explicitly.'
  );
}

/** Current profile username ('' when no profile configured). */
export function currentUsername(app) {
  return app?.context?.username || '';
}

function assertApprovalID(value) {
  assertSafeExactMatch(value);
  if (!SYS_ID.test(value)) {
    throw errUsage(`Approval request id must be the raw 32-character sys_id from approvals list/show, not "${value}".`);
  }
}

function confirmMessage(action, row, otherApprover) {
  const target = getStringField(row, 'sysapproval') || getStringField(row, 'document_id') || raw(row.sys_id);
  const owner = otherApprover ? ` It is assigned to ${otherApprover}, not the current user; the instance decides whether you may act.` : '';
  return `${action} approval request ${raw(row.sys_id)} for ${target}?${owner}`;
}

/**
 * Read an approver row before a decision and refuse unless it is requested, so
 * an approved, rejected, cancelled or not-yet-requested row is never overwritten.
 * @returns {Promise<{row: object, caller: string, otherApprover: string}>}
 */
export async function readRequestedApproval(app, approverSysID) {
  const row = await readApprovalRow(app, approverSysID);
  if (raw(row.state) !== 'requested') {
    throw errUsageHint(`Approval request ${approverSysID} is ${getStringField(row, 'state') || 'empty'}; only a Requested approval can be approved or rejected.`,
      `See where it stands: jsn approvals history ${raw(row.sysapproval) || raw(row.document_id) || '<record>'}`);
  }
  const caller = await resolveCurrentUserSysID(app);
  const approver = raw(row.approver);
  return {
    row,
    caller,
    otherApprover: approver && caller && approver !== caller ? getStringField(row, 'approver') : '',
  };
}

/**
 * Approve/reject an approver row. Callers read and confirm first; the caller
 * re-reads the row before this runs, then verifies the persisted state.
 * @returns {Promise<object>} updated row
 */
export async function setApprovalState(app, approverSysID, state, comments = '') {
  const data = { state };
  if (comments) data.comments = comments;
  const updated = await app.sdk.update('sysapproval_approver', approverSysID, data);
  if (!updated) throw errUsage('Approval update returned no record');
  return updated;
}

/**
 * Request approval on a record (sets its approval field to "requested").
 * @returns {Promise<object>} updated record
 */
export async function submitForApproval(app, table, sysID) {
  const updated = await app.sdk.update(table, sysID, { approval: 'requested' });
  if (!updated) throw errUsage('Submit-for-approval returned no record');
  return updated;
}

function approvalSummary(row) {
  const target = getStringField(row, 'sysapproval') || getStringField(row, 'document_id') || raw(row.sys_id);
  const state = getStringField(row, 'state') || 'unknown';
  const approver = getStringField(row, 'approver');
  return `${target} — ${state}${approver ? ` (approver: ${approver})` : ''}`;
}

function approvalView(row) {
  return {
    sys_id: raw(row.sys_id),
    approval_id: raw(row.sys_id),
    state: raw(row.state),
    state_label: getStringField(row, 'state'),
    approver: getStringField(row, 'approver'),
    approver_sys_id: raw(row.approver),
    document_id: raw(row.document_id),
    sysapproval: raw(row.sysapproval),
    source_table: raw(row.source_table),
    comments: getStringField(row, 'comments'),
    order: raw(row.order),
    due_date: getStringField(row, 'due_date'),
    created_on: getStringField(row, 'sys_created_on'),
    updated_on: getStringField(row, 'sys_updated_on'),
    updated_by: getStringField(row, 'sys_updated_by'),
    pending: raw(row.state) === 'requested',
  };
}

function decisionBreadcrumbs(row) {
  const commands = row.commands || decorateApproval(row, { target: null }).commands;
  return [
    ...(commands.inspect ? [{ action: 'show', cmd: commands.inspect, description: 'Inspect this approval and its target' }] : []),
    ...(commands.approve ? [{ action: 'approve', cmd: commands.approve, description: 'Approve this request' }] : []),
    ...(commands.reject ? [{ action: 'reject', cmd: commands.reject, description: 'Reject this request' }] : []),
    ...(commands.history ? [{ action: 'history', cmd: commands.history, description: 'Show approval progression' }] : []),
  ];
}

/** One approval with its target context and exact next commands. */
async function showApproval(app, approverSysID, argv = null) {
  const row = await readApprovalRow(app, approverSysID);
  const [decorated] = await enrichApprovals(app, [row], argv);
  const { target, commands, decision, warnings } = decorated;
  const readable = target ? targetLabel(target) : `approval ${approverSysID}`;
  app.ok({
    approval: { ...approvalView(row), decision },
    target,
    decision,
    commands,
    ...(warnings?.length ? { warnings } : []),
    context: { instance_url: app.getEffectiveInstance() },
  }, {
    summary: `Approval: ${readable}`,
    breadcrumbs: decisionBreadcrumbs(decorated),
  });
}

async function decideApproval(app, argv, state, label, pastTense) {
  app.requireInstance();
  assertApprovalID(argv['sys-id']);
  const { row, otherApprover } = await readRequestedApproval(app, argv['sys-id']);
  await confirmDelete(app, argv, confirmMessage(label, row, otherApprover));

  // Confirmation can take time; prove the row is still the same Requested row
  // before the write. A changed row is not overwritten or retried.
  const fresh = await readApprovalRow(app, argv['sys-id']);
  const unchanged = ['approver', 'sysapproval', 'document_id', 'source_table']
    .every(field => raw(fresh[field]).toLowerCase() === raw(row[field]).toLowerCase());
  if (raw(fresh.state) !== 'requested' || !unchanged) {
    throw errUsageHint(
      `Approval request ${argv['sys-id']} changed since it was read (state, approver or target link); nothing was written.`,
      `Read the current row: ${approvalCommand(app, argv, ['approvals', 'show', argv['sys-id']])}`
    );
  }

  await setApprovalState(app, argv['sys-id'], state, argv.comments || '');

  // Read back the exact persisted state. A mismatch is reported, never replayed.
  const persisted = await readApprovalRow(app, argv['sys-id']);
  const actual = raw(persisted.state);
  if (actual !== state) {
    throw errUsageHint(
      `The instance accepted the ${label.toLowerCase()} for ${argv['sys-id']}, but the update did not persist: it reads ${getStringField(persisted, 'state') || 'empty'} instead of ${state}. It was not replayed.`,
      `Inspect the row before acting again: jsn approvals show ${argv['sys-id']}`
    );
  }
  app.ok(persisted, {
    summary: `${pastTense} ${getStringField(persisted, 'sysapproval') || getStringField(persisted, 'document_id') || argv['sys-id']}${otherApprover ? ` (approver: ${otherApprover})` : ''}`,
    breadcrumbs: [
      { action: 'show', cmd: approvalCommand(app, argv, ['approvals', 'show', argv['sys-id']]), description: 'Read the persisted approval' },
    ],
  });
}

export function approvalsCmd(wrap) {
  return {
    ...deferredFamilyDefinition('approvals'),
    builder: (yargs) => {
      return yargs
        .command({
          command: 'list',
          aliases: ['ls'],
          describe: 'List approval requests (default: pending, state=requested)',
          builder: (y) => y
            .option('state', { type: 'string', describe: `State filter (default pending). One of: ${APPROVAL_STATES.join(', ')}, pending, any` })
            .option('mine', { type: 'boolean', default: false, describe: 'Only approvals assigned to the current session user' })
            .option('for', { type: 'string', describe: 'Only approvals for this record (number or sys_id)' })
            .option('query', { type: 'string', describe: 'Additional encoded query (ANDed)' })
            .option('columns', { alias: ['c', 'fields'], type: 'string', describe: 'Comma-separated display columns' })
            .option('limit', { alias: 'l', type: 'number', default: 50, describe: 'Max records' }),
          handler: wrap(async (argv, app) => {
            app.requireInstance();
            assertScopedUserQuery(argv.query);
            const state = normalizeApprovalState(argv.state);
            let recordSysID = '';
            if (argv.for) {
              const rec = await resolveTaskRecord(app, argv.for, 'record');
              recordSysID = raw(rec.sys_id);
            }
            let mineSysID = '';
            if (argv.mine) mineSysID = await resolveCurrentUserSysID(app);
            const query = buildApproverQuery({
              state: state || (argv.state === undefined ? 'requested' : ''),
              mineSysID,
              recordSysID,
              userQuery: argv.query,
            });
            const columns = argv.columns ? argv.columns.split(',') : DEFAULT_COLUMNS;
            const explicitColumns = Boolean(argv.columns);

            const picked = await interactiveList({
              app, table: 'sysapproval_approver', singular: 'approval',
              columns: ['state', 'approver', 'sysapproval', 'document_id', 'source_table', 'sys_updated_on'],
              limit: argv.limit, query, labelField: 'sys_id',
              formatLabel: (r) => {
                const link = getStringField(r, 'sysapproval') || getStringField(r, 'document_id') || raw(r.sys_id);
                return `${link} — ${getStringField(r, 'state')}${getStringField(r, 'approver') ? ` (${getStringField(r, 'approver')})` : ''}`;
              },
            });
            if (picked === undefined) return; // user cancelled
            if (picked) {
              const pickedID = raw(picked.sys_id);
              if (!SYS_ID.test(pickedID)) throw errUsage(`The selected approval has no usable sys_id (${pickedID || 'empty'}).`);
              return showApproval(app, pickedID, argv);
            }

            const params = new URLSearchParams();
            params.set('sysparm_limit', String(lookaheadLimit(argv.limit)));
            params.set('sysparm_display_value', 'all');
            const requested = columns.filter(column => column === '*' || !DERIVED_FIELDS.has(column));
            const wanted = [...new Set([...APPROVAL_ROW_FIELDS, ...requested])].filter(field => field !== 'sys_id');
            const fields = resolveFieldsParam(wanted);
            if (fields) params.set('sysparm_fields', fields);
            if (query) params.set('sysparm_query', query);
            const { records, cut, more } = cutList(await app.sdk.list('sysapproval_approver', params), argv.limit);
            const enriched = await enrichApprovals(app, records, argv);
            const allColumns = columns.includes('*');
            const shaped = explicitColumns && !allColumns
              ? enriched.map(row => {
                const out = {};
                for (const key of ['sys_id', ...columns, ...DERIVED_FIELDS]) if (Object.hasOwn(row, key)) out[key] = row[key];
                return out;
              })
              : enriched;
            const warnings = [...(cut.warnings || []), ...enriched.flatMap(row => row.warnings || [])];
            const breadcrumbRows = shaped.length === 1 ? enriched.slice(0, 1) : enriched.slice(0, 5);
            const outputColumns = allColumns ? Object.keys(shaped[0] || {}) : columns;
            app.ok({
              table: 'sysapproval_approver',
              count: shaped.length,
              columns: outputColumns,
              columnWidths: { approval_id: 34, target_label: 46, requested_for: 22, approver: 24 },
              ...cut,
              records: shaped,
              ...(warnings.length ? { warnings } : {}),
              context: { instance_url: app.getEffectiveInstance() },
            }, {
              summary: `${shaped.length} approval(s)${more}${shaped.length === 1 ? `: ${approvalSummary(enriched[0])}` : ''}`,
              breadcrumbs: breadcrumbRows.flatMap(decisionBreadcrumbs),
            });
          }),
        })
        .command({
          command: 'show <sys-id>',
          aliases: ['inspect'],
          describe: 'Show one approval with its target record and next commands (read-only)',
          builder: (y) => y
            .positional('sys-id', { describe: 'Approval request sys_id (from approvals list)', type: 'string' }),
          handler: wrap(async (argv, app) => {
            app.requireInstance();
            assertApprovalID(argv['sys-id']);
            await showApproval(app, argv['sys-id'], argv);
          }),
        })
        .command({
          command: 'approve <sys-id>',
          describe: 'Approve a pending approval request. Mutation — requires confirmation',
          builder: (y) => y
            .positional('sys-id', { describe: 'Approval request sys_id (from approvals list)', type: 'string' })
            .option('comments', { type: 'string', describe: 'Approval comments' })
            .option('force', { type: 'boolean', default: false, describe: 'Skip confirmation' }),
          handler: wrap(async (argv, app) => decideApproval(app, argv, 'approved', 'Approve', 'Approved')),
        })
        .command({
          command: 'reject <sys-id>',
          describe: 'Reject a pending approval request. Mutation — requires confirmation',
          builder: (y) => y
            .positional('sys-id', { describe: 'Approval request sys_id (from approvals list)', type: 'string' })
            .option('comments', { type: 'string', describe: 'Rejection comments' })
            .option('force', { type: 'boolean', default: false, describe: 'Skip confirmation' }),
          handler: wrap(async (argv, app) => decideApproval(app, argv, 'rejected', 'Reject', 'Rejected')),
        })
        .command({
          command: 'submit <table> <sys-id>',
          describe: 'Request approval on a record (sets approval=requested). Mutation — requires confirmation',
          builder: (y) => y
            .positional('table', { describe: 'Record table (e.g. change_request, incident)', type: 'string' })
            .positional('sys-id', { describe: 'Record sys_id', type: 'string' })
            .option('force', { type: 'boolean', default: false, describe: 'Skip confirmation' }),
          handler: wrap(async (argv, app) => {
            app.requireInstance();
            if (!TABLE_NAME.test(argv.table)) throw errUsage(`Record table must be a plain table name, not "${argv.table}".`);
            if (!SYS_ID.test(argv['sys-id'])) throw errUsage(`Record id must be the raw 32-character sys_id, not "${argv['sys-id']}".`);
            await confirmDelete(app, argv, `Submit ${argv.table} ${argv['sys-id']} for approval?`);
            const updated = await submitForApproval(app, argv.table, argv['sys-id']);
            app.ok(updated, {
              summary: `Submitted ${argv.table} ${argv['sys-id']} for approval`,
              breadcrumbs: [
                { action: 'list', cmd: approvalCommand(app, argv, ['approvals', 'list']), description: 'See the generated approval requests' },
              ],
            });
          }),
        })
        .command({
          command: 'history <record>',
          describe: 'Show approval progression for a record (number or sys_id)',
          builder: (y) => y
            .positional('record', { describe: 'Record number (CHG0000082) or sys_id', type: 'string' }),
          handler: wrap(async (argv, app) => {
            app.requireInstance();
            const rec = await resolveTaskRecord(app, argv.record, 'record');
            const sysID = raw(rec.sys_id);
            const rows = await approvalRowsForRecord(app, sysID);
            const approvals = rows.map(row => {
              const decorated = decorateApproval(row, { target: null }, { app, argv });
              return {
                ...decorated,
                links: {
                  sysapproval: raw(row.sysapproval),
                  document_id: raw(row.document_id),
                  source_table: raw(row.source_table),
                },
              };
            });
            app.ok({
              record: {
                sys_id: sysID,
                number: getStringField(rec, 'number'),
                table: raw(rec.sys_class_name) || 'task',
                table_label: getStringField(rec, 'sys_class_name'),
                approval: raw(rec.approval),
                approval_label: getStringField(rec, 'approval'),
                state: raw(rec.state),
                state_label: getStringField(rec, 'state'),
                description: getStringField(rec, 'short_description') || getStringField(rec, 'description') || '',
                requested_for: labelOrRaw(rec, 'requested_for'),
                requested_for_sys_id: raw(rec.requested_for),
              },
              approvals,
              count: approvals.length,
              context: { instance_url: app.getEffectiveInstance() },
            }, {
              summary: `${getStringField(rec, 'number')}: approval=${getStringField(rec, 'approval') || '-'}, ${approvals.length} approver row(s)`,
              breadcrumbs: approvals.length ? [
                { action: 'list', cmd: approvalCommand(app, argv, ['approvals', 'list', '--for', getStringField(rec, 'number') || sysID]), description: 'List approval requests for this record' },
              ] : [],
            });
          }),
        });
    },
    handler: (argv) => {
      if (argv._[1]) return; // a subcommand ran — its own handler handled it
      console.log('Manage ServiceNow approval requests.\n');
      console.log('Commands:');
      console.log('  list                 List approval requests (--mine, --for <record>, --state)');
      console.log('  show <sys-id>        Show one approval, its target and next commands');
      console.log('  approve <sys-id>     Approve a request (mutation)');
      console.log('  reject <sys-id>      Reject a request (mutation)');
      console.log('  submit <table> <id>  Request approval on a record (mutation)');
      console.log('  history <record>     Show approval progression (number or sys_id)');
      console.log('\nRun "jsn approvals <command> --help" for details.');
      console.log('\napprove/reject/submit are mutations: confirm when prompted, or pass --force / profile skip_confirmations.');
    },
  };
}
