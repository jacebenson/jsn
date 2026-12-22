import fs from 'node:fs';
import { deferredFamilyDefinition } from '../command-families.js';
import { diffUpdateSets } from '../update-set-diff.js';
import path from 'node:path';
import { inspectUpdateSetXML, updateSetFilename, MAX_UPDATE_SET_BYTES } from '../update-set-xml.js';
import { editor, confirm } from '../prompts.js';
import { confirmFlag, isConfirmed, isGeneratedDescription, formatRecordForDisplay, getStringField, interactiveList, assertSafeExactMatch, canPrompt, buildRerunCommand, confirmWrite, verifyWriteBack, quoteShellArg, lookaheadLimit, cutList } from '../helpers.js';
import { getActiveProfile } from '../config.js';
import { resolveRuntimePreferences, renderUpdateSetName, currentTestingGuidance } from '../preferences.js';
import { FormatAuto } from '../output.js';
import { ensureCurrentUpdateSet, getCurrentApplication, getCurrentUpdateSet, readEffectiveUpdateSet, requireCurrentUserSysId, setCurrentApplication, setCurrentUpdateSet } from '../context.js';
import { CodeUsage, errAPI, errUsage, errUsageHint, errConfirmationRequired } from '../errors.js';
import { resolveScope } from './scopes.js';
import { unwrapSysId } from '../resolve-record.js';
import { assertNoUnresolvedProblems, DEFAULT_OPERATION_TIMEOUT_MS, problemLines } from '../update-set-apply.js';
import { assertSkipsHold, planProblemDecision, readDecision, recordProblemDecision } from '../update-set-resolve.js';
import { currentSelectionCommand } from '../current-selection.js';
import { commandWith } from '../mutation-context.js';
import { recallPreviousSet, rememberPreviousSet } from '../previous-update-set.js';
import { boundedReads, createReadDeduper } from '../bounded-reads.js';

/**
 * Scope-mismatch check for an update set vs the current app.
 * The update set's `application` is a sys_app reference — its display is the
 * app NAME ("test"), while the current app resolves to the scope VALUE
 * ("x_8821_test"). Compare by app sys_id: same sys_id = same scope.
 * @param {object} updateSetApp raw application field ({display_value, value} or string)
 * @param {object} currentApp { scope, appSysId } from getCurrentApplication
 * @returns {string} warning text, or '' when scopes match / can't determine
 */
export function scopeMismatchWarning(updateSetApp, currentApp) {
  if (!updateSetApp || !currentApp) return '';
  const updateSetAppId = updateSetApp?.value || (typeof updateSetApp === 'string' ? updateSetApp : '');
  if (!updateSetAppId || !currentApp.appSysId || updateSetAppId === currentApp.appSysId) return '';
  const name = updateSetApp?.display_value || updateSetApp;
  return ` ⚠️ update set is in app "${name}", but current app is "${currentApp.scope}" — changes may not be captured in this set. Run: jsn scopes set ${quoteShellArg(updateSetAppId)}`;
}

export const DATA_RECORDS_NOTE = 'An update set captures configuration, not data records: changes to incidents, users and other data are not captured as you make them and do not move with it. To repeat a data change on another instance, capture a fix script in an update set (jsn fixscripts create) and run it there once the set is committed (jsn fixscripts run).';
export const UPDATE_SET_SESSION_NOTE = "Current only in jsn's session and saved as your preference; other open signed-in sessions for the same user (such as a separate browser) keep their own selection until they reselect it or sign in again.";

/** Format a picker label for an update set: "Name [State] (app/scope)". */
export function formatUpdateSetLabel(r) {
  const appName = getStringField(r, 'application');
  const scopeName = getStringField(r, 'application.scope');
  const scope = appName && scopeName ? `${appName}/${scopeName}` : (appName || scopeName);
  return `${getStringField(r, 'name')} [${getStringField(r, 'state') || '?'}] (${scope || '?'})`;
}

/**
 * Resolve an update set by name, disambiguating duplicate names via the
 * current application scope. Every scope has its own "Default" update set,
 * so a bare name lookup must prefer the set in the current scope and only
 * error when it's still ambiguous.
 * @returns {object} resolved record ({sys_id,name,application,state,...})
 */
export async function resolveUpdateSetByName(app, name, fields = 'sys_id,name,application,state') {
  assertSafeExactMatch(name);
  const params = new URLSearchParams();
  params.set('sysparm_query', /^[0-9a-f]{32}$/i.test(name) ? `sys_id=${name}` : `name=${name}`);
  params.set('sysparm_limit', '50');
  params.set('sysparm_display_value', 'all');
  params.set('sysparm_fields', fields);
  const records = await app.sdk.list('sys_update_set', params);
  if (records.length === 0) {
    throw new Error(`Update set not found: ${name}`);
  }
  if (records.length === 1) return records[0];

  // Multiple sets share the name — prefer the one in the current scope.
  let scopeNote = '';
  try {
    const userSysID = await requireCurrentUserSysId(app.sdk);
    const currentApp = await getCurrentApplication(app.sdk, userSysID);
    const appIdOf = (r) => r.application?.value || (typeof r.application === 'string' ? r.application : '');
    const inScope = currentApp.appSysId ? records.find((r) => {
      const appId = appIdOf(r);
      return appId && appId === currentApp.appSysId;
    }) : undefined;
    if (inScope) return inScope;

    // OAuth/service accounts often lack the apps.current_app user preference,
    // so getCurrentApplication yields an empty appSysId and nothing matches.
    // Fall back to the user's CURRENT update set sys_id, then a unique
    // Global-scope match.
    let current;
    try { current = await getCurrentUpdateSet(app.sdk, userSysID); } catch { current = null; }
    if (current?.sys_id) {
      const byId = records.find((r) => getStringField(r, 'sys_id') === current.sys_id);
      if (byId) return byId;
    }
    const globalOnes = records.filter((r) => appIdOf(r) === 'global');
    if (globalOnes.length === 1) return globalOnes[0];
    if (!currentApp.appSysId) {
      scopeNote = ' (no apps.current_app preference — resolved nothing by scope)';
    }
  } catch (err) {
    scopeNote = ` (couldn't resolve scope: ${err.message})`;
  }

  const scopes = records.map((r) => r.application?.display_value || r.application || '?').join(', ');
  throw errUsage(`Multiple update sets named "${name}" (${records.length}): ${scopes}.${scopeNote}\nRun bare "jsn updatesets set" and pick by scope.`);
}

const RETRIEVED_FIELDS = 'sys_id,name,state,remote_sys_id,update_set,sys_created_on,sys_updated_on';

function remoteState(record) {
  const raw = record?.state;
  return String(raw?.value ?? raw ?? '').toLowerCase();
}

/**
 * Resolve a *retrieved* update set (sys_remote_update_set) by exact name or
 * sys_id. Imported XML lives here; local capture sets live in sys_update_set.
 * @returns {Promise<object>} raw record
 */
export async function resolveRetrievedUpdateSet(app, identifier) {
  assertSafeExactMatch(identifier);
  const isSysID = /^[0-9a-f]{32}$/i.test(identifier);
  const params = new URLSearchParams();
  params.set('sysparm_query', isSysID ? `sys_id=${identifier}` : `name=${identifier}`);
  params.set('sysparm_limit', isSysID ? '1' : '20');
  params.set('sysparm_display_value', 'all');
  params.set('sysparm_fields', RETRIEVED_FIELDS);
  const records = await app.sdk.list('sys_remote_update_set', params);
  if (!records.length) {
    throw errUsage(
      `Retrieved update set not found: ${identifier}`,
      `Load the XML first (jsn updatesets import <file>), or pass the sys_id of the retrieved set.`,
    );
  }
  if (records.length > 1) {
    throw errUsage(`Multiple retrieved update sets named "${identifier}". Pass the sys_id instead:\n${records.map((r) => `  ${getStringField(r, 'sys_id')}  ${remoteState(r)}`).join('\n')}`);
  }
  return records[0];
}

async function fetchRetrievedUpdateSet(app, sysID) {
  const params = new URLSearchParams();
  params.set('sysparm_query', `sys_id=${sysID}`);
  params.set('sysparm_limit', '1');
  params.set('sysparm_display_value', 'all');
  params.set('sysparm_fields', RETRIEVED_FIELDS);
  const [record] = await app.sdk.list('sys_remote_update_set', params);
  return record || null;
}

// sys_update_set_source carries `username` and a two-way-encrypted `password`.
// Neither is ever requested: the source listing needs identity and reachability,
// not credentials, and the CLI must never print a stored password.
// Only columns sys_update_set_source actually carries: an unknown field name makes
// the whole Table read a 400, so nothing here is guessed from another table.
const UPDATE_SET_SOURCE_FIELDS = 'sys_id,name,url,type,active,short_description';

/**
 * Strip embedded userinfo from a stored URL before it reaches output. The match
 * runs to the last '@' in the authority: a password that itself contains an
 * unencoded '@' otherwise leaves its tail behind in the printed URL.
 */
export function redactSourceUrl(value) {
  return String(value || '').replace(/\/\/[^/?#\s]*@/, '//');
}

function normalizeUpdateSetSource(record) {
  const active = getStringField(record, 'active');
  return {
    sys_id: getStringField(record, 'sys_id'),
    name: getStringField(record, 'name'),
    url: redactSourceUrl(getStringField(record, 'url')),
    type: getStringField(record, 'type'),
    active: active === '' ? null : active.toLowerCase() === 'true',
    host: (() => { try { return new URL(getStringField(record, 'url')).host || null; } catch { return null; } })(),
    short_description: getStringField(record, 'short_description'),
  };
}

/**
 * Resolve a configured remote instance (sys_update_set_source) by exact name or
 * sys_id. Credentials are never selected.
 * @returns {Promise<object>} normalized source ({sys_id,name,url,type,active,...})
 */
export async function resolveUpdateSetSource(app, identifier) {
  assertSafeExactMatch(identifier);
  const isSysID = /^[0-9a-f]{32}$/i.test(identifier);
  const params = new URLSearchParams();
  params.set('sysparm_query', isSysID ? `sys_id=${identifier}` : `name=${identifier}`);
  params.set('sysparm_limit', isSysID ? '1' : '2');
  params.set('sysparm_display_value', 'false');
  params.set('sysparm_fields', UPDATE_SET_SOURCE_FIELDS);
  const records = await app.sdk.list('sys_update_set_source', params);
  if (!records.length) {
    throw errUsage(`Update set source not found: ${identifier}\nList configured sources with: jsn updatesets sources`);
  }
  if (records.length > 1) {
    throw errUsage(`Multiple update set sources named "${identifier}". Pass the sys_id instead:\n${records.map((r) => `  ${getStringField(r, 'sys_id')}  ${redactSourceUrl(getStringField(r, 'url'))}`).join('\n')}`);
  }
  return normalizeUpdateSetSource(records[0]);
}

/**
 * A retrieve creates the target's copy of the source set with
 * sys_remote_update_set.remote_sys_id equal to the source sys_update_set sys_id.
 * That is the only safe way to identify what landed; a name match could pick an
 * unrelated copy.
 */
async function findRetrievedByRemoteSysId(app, remoteSysId) {
  const params = new URLSearchParams();
  params.set('sysparm_query', `remote_sys_id=${remoteSysId}`);
  params.set('sysparm_limit', '2');
  params.set('sysparm_display_value', 'all');
  params.set('sysparm_fields', RETRIEVED_FIELDS);
  const records = await app.sdk.list('sys_remote_update_set', params);
  if (records.length > 1) {
    throw errUsage(`Retrieve accepted, but ${records.length} retrieved update sets share remote_sys_id ${remoteSysId}; the outcome is ambiguous.\nInspect Retrieved Update Sets before retrying. jsn does not repeat the retrieve.`);
  }
  return records[0] || null;
}

/**
 * Confirmation gate shared by updatesets mutations. Automation gets a
 * confirmation-required error with a rerun command instead of a prompt.
 * @returns {Promise<boolean>} false when the human declined
 */
async function confirmUpdateSetMutation(argv, app, question, rerun) {
  return confirmWrite(argv, app, question, { rerun });
}

function timeoutFrom(argv) {
  const seconds = Number(argv.timeout ?? DEFAULT_OPERATION_TIMEOUT_MS / 1000);
  if (!Number.isFinite(seconds) || seconds <= 0) throw errUsage('--timeout must be a positive number of seconds');
  return Math.round(seconds * 1000);
}

/**
 * The platform records the local update set a commit produced on the retrieved
 * record itself (`sys_remote_update_set.update_set`). Prefer that exact
 * reference; only fall back to a name lookup when it is absent.
 */
function localReferenceID(reference) {
  if (!reference) return '';
  if (typeof reference === 'object') {
    const value = String(reference.value ?? '').trim();
    if (/^[0-9a-f]{32}$/i.test(value)) return value;
    const link = String(reference.link ?? '');
    const match = link.match(/\/([0-9a-f]{32})(?:\/)?$/i);
    return match ? match[1] : '';
  }
  return /^[0-9a-f]{32}$/i.test(String(reference).trim()) ? String(reference).trim() : '';
}

/**
 * Find the local update set a commit created. Ambiguity is reported, not
 * guessed: duplicate names are legitimate on ServiceNow.
 */
async function findLocalUpdateSet(app, name, reference) {
  const referenceID = localReferenceID(reference);
  if (referenceID) {
    try {
      const record = await app.sdk.get('sys_update_set', referenceID);
      if (record) {
        return {
          sys_id: getStringField(record, 'sys_id') || referenceID,
          name: getStringField(record, 'name') || name,
          state: String(record.state?.value ?? record.state ?? ''),
          ambiguous: false,
        };
      }
    } catch { /* fall back to the name lookup */ }
  }
  const params = new URLSearchParams();
  params.set('sysparm_query', `name=${name}^ORDERBYDESCsys_created_on`);
  params.set('sysparm_display_value', 'all');
  params.set('sysparm_limit', '2');
  params.set('sysparm_fields', 'sys_id,name,state,sys_created_on');
  try {
    const records = await app.sdk.list('sys_update_set', params);
    if (records.length === 1) {
      return { sys_id: getStringField(records[0], 'sys_id'), name: getStringField(records[0], 'name'), state: String(records[0].state?.value ?? records[0].state ?? ''), ambiguous: false };
    }
    return { ambiguous: true, count: records.length, note: records.length ? 'Multiple local update sets share this name' : 'No local update set with this name was found' };
  } catch (error) {
    return { ambiguous: false, unverified: true, note: `Could not read local update sets: ${error.message}` };
  }
}

/**
 * Resolve every set in an ordered commit, refuse before any request when one is
 * not previewed or not clean, then commit them in one provider request and
 * verify each transition in the same order.
 */
async function commitOrderedUpdateSets(argv, app, identifiers) {
  const seen = new Set();
  for (const identifier of identifiers) {
    if (seen.has(identifier)) {
      throw errUsage(`Update set "${identifier}" appears more than once in --ordered; a set cannot be committed twice in one request.`);
    }
    seen.add(identifier);
  }

  const targets = [];
  for (const identifier of identifiers) {
    const target = await resolveRetrievedUpdateSet(app, identifier);
    const sysID = getStringField(target, 'sys_id');
    const name = getStringField(target, 'name');
    const state = remoteState(target);
    if (state === 'loaded') {
      throw errUsage(`Retrieved update set "${name}" has not been previewed yet; refusing the ordered commit before any request.\nRun: jsn updatesets preview ${quoteShellArg(sysID)} --yes`);
    }
    if (state !== 'previewed') {
      throw errUsage(`Cannot commit a retrieved update set in state "${state}"; expected previewed. Refusing the ordered commit before any request.`);
    }
    const previewProblems = await app.sdk.listUpdateSetPreviewProblems(sysID);
    try {
      assertNoUnresolvedProblems(previewProblems);
      await assertSkipsHold(app.sdk, previewProblems);
    } catch (error) {
      if (error.code !== CodeUsage) throw error;
      throw errUsage(`Refusing the ordered commit: "${name}" has not previewed clean.\n${error.message}`);
    }
    targets.push({ sys_id: sysID, name, preview_problems: previewProblems.count });
  }

  const question = `Commit ${targets.length} retrieved update set(s) in this order on ${app.getEffectiveInstance()}?\n`
    + `${targets.map((target, index) => `  ${index + 1}. ${target.name} (${target.sys_id})`).join('\n')}\n`
    + 'This applies their changes to the instance.';
  const rerun = ['updatesets', 'commit', '--ordered', ...targets.map((target) => target.sys_id), '--yes'];
  if (!await confirmUpdateSetMutation(argv, app, question, rerun)) return;

  const progress = await app.sdk.commitUpdateSets(targets.map((target) => target.sys_id), { timeoutMs: timeoutFrom(argv) });

  const committed = [];
  for (const target of targets) {
    let verified;
    try {
      verified = await fetchRetrievedUpdateSet(app, target.sys_id);
    } catch (error) {
      throw errAPI(error.status || 0, `Ordered commit reported "${progress.label}" but "${target.name}" could not be read back: ${error.message}\nInspect the sets in the given order before retrying; the outcome is unknown.`);
    }
    const state = verified ? remoteState(verified) || 'unknown' : 'unreadable';
    if (state !== 'committed') {
      throw errAPI(200, `Ordered commit reported "${progress.label}" but "${target.name}" is in state "${state}".\nThe commit may still be running or stopped before this set. Inspect Retrieved Update Sets in the given order before retrying; jsn does not retry it.`);
    }
    committed.push({
      sys_id: target.sys_id,
      name: target.name,
      state,
      preview_problems: target.preview_problems,
      local_update_set: await findLocalUpdateSet(app, target.name, verified.update_set),
    });
  }

  app.ok({
    ordered: true,
    count: committed.length,
    commit: { status: progress.label, percent_complete: progress.percent_complete, message: progress.message, tracked: progress.tracked !== false },
    sets: committed,
  }, {
    summary: `Committed ${committed.length} retrieved update set(s) in order: ${committed.map((target) => target.name).join(' → ')}`,
  });
}

function rawReferenceId(value) {
  if (!value) return '';
  if (typeof value === 'object') return String(value.value || value.sys_id || '');
  return String(value);
}

/**
 * Raw application identity for comparing membership, never the display name.
 * Global's id is the literal string `global`; every other scope is a sys_id.
 * A display-only object has no readable identity and returns ''.
 */
function rawApplicationId(value) {
  if (value == null) return '';
  if (typeof value === 'string') return value.trim();
  if (typeof value === 'object') return String(value.value ?? value.sys_id ?? '').trim();
  return '';
}

function referenceName(value) {
  if (!value) return '';
  if (typeof value === 'object') return String(value.display_value || value.name || value.value || value.sys_id || '');
  return String(value);
}

function updateSetApplication(record) {
  const appName = getStringField(record, 'application') || '';
  const scopeName = getStringField(record, 'application.scope') || '';
  return appName && scopeName ? `${appName}/${scopeName}` : (appName || scopeName || '?');
}

function updateSetHierarchyRow(record, { depth, kind, selected = false, missing = false } = {}) {
  return {
    sys_id: getStringField(record, 'sys_id'),
    name: getStringField(record, 'name') || referenceName(record),
    state: getStringField(record, 'state') || '?',
    application: updateSetApplication(record),
    scope: updateSetApplication(record),
    parent: referenceName(record.parent),
    depth,
    kind,
    selected,
    missing,
  };
}

async function fetchUpdateSetById(app, sysID) {
  if (!sysID) return null;
  const params = new URLSearchParams();
  params.set('sysparm_query', `sys_id=${sysID}`);
  params.set('sysparm_limit', '1');
  params.set('sysparm_display_value', 'all');
  params.set('sysparm_fields', 'sys_id,name,state,application,application.scope,parent,description,is_default,sys_created_on,sys_updated_on');
  const records = await app.sdk.list('sys_update_set', params);
  return Array.isArray(records) && records.length > 0 ? records[0] : null;
}

/**
 * The set selected before a switch, by its record name, and whether there is a reason to go back to it: not to a Default
 * set, where completing a set leaves the session, and not to a closed one, which cannot be selected.
 */
async function previousUpdateSet(app, effective) {
  const record = await fetchUpdateSetById(app, effective.sys_id);
  const previous = { name: record ? getStringField(record, 'name') : effective.name, sys_id: effective.sys_id };
  const goBack = Boolean(record) && !['complete', 'ignore'].includes(rawState(record)) && String(record?.is_default?.value ?? record?.is_default) !== 'true';
  return { previous, goBack };
}
/** Whether the session still has this set selected; a selection that cannot be read only leaves the note out. */
const stillCurrent = (app, sysID) => readEffectiveUpdateSet(app.sdk).then(effective => effective.sys_id === sysID, () => false);
const NEXT_SET = 'Select the set to work in next: jsn updatesets set <set>. create and set report the one that was current before as previous_update_set.';
/** Select a set and, first, its application: selecting a scope can reset the capture set, and can also bring this set back. */
async function selectUpdateSet(app, scopeSysId, sysID) {
  const userSysID = await requireCurrentUserSysId(app.sdk);
  if (scopeSysId) await setCurrentApplication(app.sdk, userSysID, scopeSysId);
  await ensureCurrentUpdateSet(app.sdk, userSysID, sysID);
}
/**
 * After completing the selected set, go back to the one that was current before `create`, when jsn created this set
 * on this machine and that one is still open. The set is already complete, so a failure here only changes the note.
 */
async function leaveCompletedSet(app, set) {
  const previousID = recallPreviousSet(app, set.sys_id);
  const back = previousID ? await goBackTo(app, previousID) : {};
  if (back.current) {
    const { current, scope, isDefault } = back;
    return { current_update_set: current, scope, note: `"${current.name}" in ${scope.name} is current again, as it was before "${set.name}" was created.${isDefault ? ' It is a Default set, and changes made now are captured there.' : ''}` };
  }
  const notes = [await completionNote(app, set), back.kept].filter(Boolean);
  return notes.length ? { note: [...notes, NEXT_SET].join(' ') } : {};
}
async function goBackTo(app, sysID) {
  let name = sysID;
  try {
    const record = await fetchUpdateSetById(app, sysID);
    if (!record) return { kept: `The set that was current before it was created (${sysID}) is gone or unreadable, so it was not put back.` };
    name = getStringField(record, 'name');
    const state = rawState(record);
    if (state !== 'in progress') return { kept: `"${name}", current before it was created, is ${state === 'ignore' ? 'ignored' : state || 'in an unknown state'}, so it was not put back.` };
    // Even when completing moved the session to this set: the application selected may still be the completed set's.
    const scope = { name: getStringField(record, 'application'), sys_id: rawReferenceId(record.application) };
    await selectUpdateSet(app, scope.sys_id, sysID);
    return { current: { name, sys_id: sysID }, scope, isDefault: String(record.is_default?.value ?? record.is_default) === 'true' };
  } catch (error) {
    return { kept: `"${name}" was current before it was created but could not be selected again (${error.message}): jsn updatesets set ${sysID}. The selected scope may have changed: check it with jsn updatesets current.` };
  }
}
/** Where the selection is after completing the selected set: the picker may keep it, or move to a Default set. */
async function completionNote(app, set) {
  const after = await readEffectiveUpdateSet(app.sdk).catch(() => null);
  if (!after?.sys_id) return '';
  if (after.sys_id === set.sys_id) return closedButCurrent(set.name);
  const now = await previousUpdateSet(app, after).then(({ previous }) => previous, () => after);
  return `Completing "${set.name}" moved your current update set to "${now.name}", so changes made now are captured there.`;
}
/** A closed set stops tracking changes but can stay selected. */
const closedButCurrent = (name, state = 'complete') => `"${name}" is ${state === 'ignore' ? 'ignored' : 'complete'} but still your current update set, and changes made now are not tracked in it.`;
/** Notes for an export that is not final: the set is still In progress, still selected, or both. */
const completeCommand = name => `jsn updatesets complete "${name}" --notes "<what it delivers>"`;
// ServiceNow's export procedure starts from a Complete set; Complete is the state that means ready to transfer.
async function exportNotes(app, record, name) {
  const open = rawState(record) === 'in progress';
  const notes = open ? [`"${name}" is still In progress, so it is not ready to transfer: ServiceNow marks a set Complete before it goes to another instance, and changes captured after this export are not in this file. If this file is going to another instance, complete the set now: ${completeCommand(name)}.`] : [];
  if (await stillCurrent(app, getStringField(record, 'sys_id'))) notes.push(open ? `"${name}" is also still your current update set, so what you change next is captured in it. ${NEXT_SET}` : `${closedButCurrent(name, rawState(record))} ${NEXT_SET}`);
  return notes.join(' ');
}
const switchBack = previous => ({ action: 'set', cmd: `jsn updatesets set ${previous.sys_id}`, description: `Switch back to "${previous.name}", the update set that was current before, when done` });
/** Agents read the note rather than a bare switch_back key, so the step back is a sentence there. */
const switchBackNote = previous => `When this work is done, put "${previous.name}" back as current: ${switchBack(previous).cmd}.`;
/** The same for a set jsn will go back to by itself. */
const completeReturnsNote = previous => `Completing this set puts "${previous.name}" back as current; to go back sooner: ${switchBack(previous).cmd}.`;

/** Completion refuses duplicate names rather than guessing a mutation target. */
async function resolveCompletionTarget(app, name) {
  if (name !== undefined) {
    if (!String(name).trim()) throw errUsage('Update set name must not be empty');
    assertSafeExactMatch(name);
    const params = new URLSearchParams({
      sysparm_query: `name=${name}`, sysparm_limit: '2',
      sysparm_display_value: 'all', sysparm_fields: 'sys_id,name',
    });
    const records = await app.sdk.list('sys_update_set', params);
    if (!records.length) throw errUsage(`Update set not found: ${name}`);
    if (records.length !== 1) {
      throw errUsage(`Multiple update sets named "${name}". Select the intended set with "jsn updatesets set", then run "jsn updatesets complete" without a name.`);
    }
    return { sys_id: rawReferenceId(records[0].sys_id), name: getStringField(records[0], 'name') };
  }
  const userSysID = await requireCurrentUserSysId(app.sdk);
  const current = await getCurrentUpdateSet(app.sdk, userSysID);
  if (!current?.sys_id) throw errUsage('No current update set. Set one first:\n  jsn updatesets set');
  return current;
}

const rawState = record => String(record?.state?.value ?? record?.state ?? '').toLowerCase();

/** ServiceNow replaces a Default set that is completed or ignored, leaving its captured changes in a closed set; an unknown flag refuses too. */
function assertNotDefaultSet(record, name, action) {
  const flag = record?.is_default?.value ?? record?.is_default;
  if (flag === undefined) throw errUsage(`is_default is unreadable for update set "${name}"; refusing to ${action} a set that may be a Default update set.`);
  if (String(flag) === 'true') throw errUsage(`Refusing to ${action} "${name}": it is a Default update set, and ServiceNow creates a new Default set when one is completed or ignored. Capture the work in a named set instead:\n  jsn updatesets create --name "<name>"`);
}

async function moveCandidates(app, identifier) {
  const field = /^[0-9a-f]{32}$/i.test(identifier) ? 'sys_id' : 'name';
  const wanted = identifier.toLowerCase();
  const records = (await app.sdk.listStrict('sys_update_set', new URLSearchParams({
    sysparm_query: `${field}=${identifier}`, sysparm_limit: '20',
    sysparm_display_value: 'all', sysparm_fields: 'sys_id,name,state,application,is_default',
  }))).filter(record => (field === 'sys_id' ? rawReferenceId(record.sys_id) : getStringField(record, 'name')).toLowerCase() === wanted);
  if (!records.length) throw errUsage(`Update set not found: ${identifier}`);
  return records;
}

const ambiguousSets = (flag, name, records) => errUsage(`Multiple update sets named "${name}" (${records.length}); pass --${flag} as a sys_id:\n${records.map(r => `  ${rawReferenceId(r.sys_id)}  ${getStringField(r, 'application') || '?'}  [${rawState(r)}]`).join('\n')}`);

/** Each scope has its own "Default", so a duplicate name is narrowed to the other set's application; still ambiguous refuses. */
async function resolveMoveSets(app, from, to, toDefault) {
  if ((to !== undefined) === Boolean(toDefault)) throw errUsage('Pass exactly one of --to or --to-default.');
  for (const [flag, identifier] of [['from', from], ...(toDefault ? [] : [['to', to]])]) {
    if (!String(identifier ?? '').trim()) throw errUsage(`--${flag} must name an update set`);
    assertSafeExactMatch(identifier);
  }
  const appOf = record => rawReferenceId(record.application);
  const found = { from: await moveCandidates(app, from) };
  if (toDefault) {
    if (found.from.length !== 1) throw ambiguousSets('from', from, found.from);
    const appID = appOf(found.from[0]), appName = getStringField(found.from[0], 'application') || appID;
    const defaults = (await app.sdk.listStrict('sys_update_set', new URLSearchParams({
      sysparm_query: `application=${appID}^is_default=true`, sysparm_limit: '5',
      sysparm_display_value: 'all', sysparm_fields: 'sys_id,name,state,application,is_default',
    }))).filter(record => appOf(record) === appID && String(record.is_default?.value ?? record.is_default) === 'true');
    if (defaults.length !== 1) throw errUsage(defaults.length ? `${defaults.length} Default update sets for ${appName}; pass --to as a sys_id.` : `No Default update set for ${appName}.`);
    return { source: found.from[0], target: defaults[0] };
  }
  found.to = await moveCandidates(app, to);
  for (const [flag, other] of [['from', 'to'], ['to', 'from']]) {
    if (found[flag].length > 1 && found[other].length === 1) {
      const narrowed = found[flag].filter(record => appOf(record) === appOf(found[other][0]));
      if (narrowed.length === 1) found[flag] = narrowed;
    }
  }
  for (const [flag, name] of [['from', from], ['to', to]]) if (found[flag].length !== 1) throw ambiguousSets(flag, name, found[flag]);
  return { source: found.from[0], target: found.to[0] };
}

const UPDATE_SET_CHILD_FIELDS = 'sys_id,name,state,application,application.scope,parent,description,sys_created_on,sys_updated_on';

function childQueryParams(parentID) {
  const params = new URLSearchParams();
  params.set('sysparm_query', `parent=${parentID}^ORDERBYname`);
  params.set('sysparm_limit', '500');
  params.set('sysparm_display_value', 'all');
  params.set('sysparm_fields', UPDATE_SET_CHILD_FIELDS);
  return params;
}

/** Build a safe, flat preorder hierarchy with ancestors before the selected set. */
export async function buildUpdateSetHierarchy(app, selectedRecord) {
  const selectedID = getStringField(selectedRecord, 'sys_id');
  const visited = new Set(selectedID ? [selectedID] : []);
  const cycleIds = new Set();
  const missingParents = [];
  const ancestors = [];
  let parentRef = selectedRecord?.parent;

  // Ancestor reads are a dependency chain: a parent's own parent is only known
  // after that parent is read, so this walk stays serial by construction.
  while (rawReferenceId(parentRef)) {
    const parentID = rawReferenceId(parentRef);
    const parentDisplay = referenceName(parentRef);
    if (visited.has(parentID)) {
      cycleIds.add(parentID);
      break;
    }
    visited.add(parentID);
    let parent;
    try { parent = await fetchUpdateSetById(app, parentID); } catch { parent = null; }
    if (!parent) {
      missingParents.push(parentID);
      ancestors.push({ sys_id: parentID, name: parentDisplay || `[missing parent ${parentID}]`, parent: null, missing: true });
      break;
    }
    ancestors.push(parent);
    parentRef = parent.parent;
  }

  // Sibling children lists are independent reads, so each tree level is read
  // through the shared bounded pool instead of one node at a time. Every parent
  // is read at most once per invocation, and a failed children read stays a
  // local, empty list for that parent only — it does not blank or reorder its
  // siblings. Assembly below is still depth-first preorder, so rows keep the
  // exact order and depth they had when this walk was serial.
  const childrenOf = new Map();
  const readOnce = createReadDeduper();
  const fetchChildren = (parentID) => readOnce(parentID, async () => {
    try {
      return await app.sdk.list('sys_update_set', childQueryParams(parentID));
    } catch {
      return [];
    }
  });

  let frontier = selectedID ? [selectedID] : [];
  while (frontier.length > 0) {
    const level = frontier.filter(parentID => !childrenOf.has(parentID));
    if (level.length === 0) break;
    const lists = await boundedReads(level, (parentID) => fetchChildren(parentID));
    level.forEach((parentID, index) => {
      childrenOf.set(parentID, Array.isArray(lists[index]) ? lists[index] : []);
    });
    const next = [];
    for (const parentID of level) {
      for (const child of childrenOf.get(parentID)) {
        const childID = getStringField(child, 'sys_id');
        if (childID) next.push(childID);
      }
    }
    frontier = next;
  }

  const descendants = [];
  function walkChildren(parentID, depth) {
    if (!parentID) return;
    for (const child of childrenOf.get(parentID) || []) {
      const childID = getStringField(child, 'sys_id');
      if (!childID) continue;
      if (visited.has(childID)) {
        cycleIds.add(childID);
        continue;
      }
      visited.add(childID);
      descendants.push({ record: child, depth });
      walkChildren(childID, depth + 1);
    }
  }

  const hierarchy = [
    ...ancestors.reverse().map((record, index) => updateSetHierarchyRow(record, { depth: index, kind: 'ancestor', missing: record.missing })),
    updateSetHierarchyRow(selectedRecord, { depth: ancestors.length, kind: 'selected', selected: true }),
  ];
  walkChildren(selectedID, ancestors.length + 1);
  hierarchy.push(...descendants.map(({ record, depth }) => updateSetHierarchyRow(record, { depth, kind: 'descendant' })));

  return { hierarchy, cycleIds: [...cycleIds], missingParents };
}

function renderUpdateSetHierarchy(rows, cycleIds = [], missingParents = []) {
  const lines = ['Update set hierarchy:'];
  const hasLaterSibling = (index, depth) => {
    for (let i = index + 1; i < rows.length; i += 1) {
      if (rows[i].depth < depth) return false;
      if (rows[i].depth === depth) return true;
    }
    return false;
  };
  rows.forEach((row, index) => {
    const continuation = [];
    for (let level = 0; level < row.depth - 1; level += 1) {
      continuation.push(hasLaterSibling(index, level) ? '│   ' : '    ');
    }
    const connector = row.depth > 0 ? (hasLaterSibling(index, row.depth) ? '├── ' : '└── ') : '';
    const marker = row.selected ? '◉' : '○';
    const missing = row.missing ? ' [missing parent]' : '';
    lines.push(`${continuation.join('')}${connector}${marker} ${row.name}${missing} [${row.state}] (${row.scope})`);
  });
  if (missingParents.length > 0) lines.push(`  ⚠️ Missing parent records: ${missingParents.join(', ')}`);
  if (cycleIds.length > 0) lines.push(`  ⚠️ Hierarchy cycle detected; repeated branch omitted (${cycleIds.join(', ')})`);
  return lines;
}

const DETAIL_FIELDS = 'sys_id,name,state,application,application.scope,parent,description,sys_created_on,sys_updated_on';

/**
 * Rich display for an update set: header fields, update-set hierarchy, and
 * separate child update payload details.
 */
export async function formatUpdateSetDetail(app, record) {
  const sysID = getStringField(record, 'sys_id');
  const name = getStringField(record, 'name');
  const instance = app.getEffectiveInstance();
  const link = `${instance}/sys_update_set.do?sys_id=${sysID}`;

  let full = record;
  // show resolves the set with these fields already; a picked list row is read again for them.
  if (!DETAIL_FIELDS.split(',').every((field) => Object.hasOwn(record, field))) {
    try {
      const params = new URLSearchParams();
      params.set('sysparm_query', `sys_id=${sysID}`);
      params.set('sysparm_limit', '1');
      params.set('sysparm_display_value', 'all');
      params.set('sysparm_fields', DETAIL_FIELDS);
      const recs = await app.sdk.list('sys_update_set', params);
      if (Array.isArray(recs) && recs.length > 0) full = recs[0];
    } catch {
      // fall back to the passed record
    }
  }

  const state = getStringField(full, 'state') || '?';
  const appName = getStringField(full, 'application') || '';
  const scopeName = getStringField(full, 'application.scope') || '';
  const application = appName && scopeName ? `${appName}/${scopeName}` : (appName || scopeName);
  const parent = getStringField(full, 'parent') || '';
  const created = getStringField(full, 'sys_created_on') || '';
  const updated = getStringField(full, 'sys_updated_on') || '';
  const description = getStringField(full, 'description');

  // Child updates: filename only, newest first by sys_updated_on, at most
  // MEMBER_LIMIT of them. The total and the per-type counts come from one
  // grouped Stats request over the whole set. `type` is the class label
  // sys_update_xml stores; risky labels flag members that can clobber prod.
  const MEMBER_LIMIT = 500;
  const RISKY_TYPES = new Set([
    'Business Rule',   // sys_script
    'Script Include',  // sys_script_include
    'Client Script',   // sys_script_client
    'Access Control',  // sys_security_acl
    'UI Action',       // sys_ui_action
    'Flow Formatter',  // sys_process_flow
    'Flow',            // sys_hub_flow
  ]);
  let children = [];
  let byType = {};
  let risky = [];
  let total = null;
  let riskyCount = null;
  let memberError = null;
  const warnings = [];

  const params = new URLSearchParams();
  // sys_id breaks sys_updated_on ties, so the hint's next page starts where this one stops.
  const memberQuery = `update_set=${sysID}^ORDERBYDESCsys_updated_on^ORDERBYsys_id`;
  params.set('sysparm_query', memberQuery);
  params.set('sysparm_limit', String(MEMBER_LIMIT));
  params.set('sysparm_fields', 'sys_id,name,type,application');
  params.set('sysparm_display_value', 'false');
  // Either member read failing leaves the counts unknown, never zero.
  const memberRead = async read => { try { return await read(); } catch (error) { memberError ??= error; return null; } };

  // The member reads and the set hierarchy are independent read-only reads of
  // an already-resolved record; neither decides a write, so they share the
  // bounded pool and each keeps its own failure behavior.
  const [updates, counted, hierarchyData] = await boundedReads([
    () => memberRead(() => app.sdk.listStrict('sys_update_xml', params)),
    () => memberRead(() => app.sdk.aggregate('sys_update_xml', { query: `update_set=${sysID}`, groupBy: 'type' })),
    () => buildUpdateSetHierarchy(app, full),
  ], (task) => task());

  if (!memberError) {
    for (const u of updates) {
      const name = getStringField(u, 'name');
      if (!name) continue;
      const type = getStringField(u, 'type') || '?';
      children.push({ name, type });
      if (RISKY_TYPES.has(type)) risky.push(name);
    }
    // An empty set answers `{ result: [] }`, which the SDK returns as the bare array.
    const groups = Array.isArray(counted) ? counted : counted?.groups;
    const counts = (Array.isArray(groups) ? groups : []).map(group => [group?.groupby_fields?.[0]?.value || '?', String(group?.stats?.count ?? '')]);
    total = counts.reduce((sum, [, count]) => sum + Number(count), 0);
    if (!Array.isArray(groups) || counts.some(([, count]) => !/^\d+$/.test(count)) || total < children.length) memberError = new Error('the Stats API gave no usable count');
    else {
      byType = Object.fromEntries(counts.map(([type, count]) => [type, Number(count)]));
      riskyCount = counts.reduce((sum, [type, count]) => sum + (RISKY_TYPES.has(type) ? Number(count) : 0), 0);
      if (total > children.length) warnings.push(`Listed the newest ${children.length} of ${total} updates; the counts cover all ${total}. List the next ${MEMBER_LIMIT}: jsn records list --table sys_update_xml --query "${memberQuery}" --fields sys_id,name,type,application --offset ${children.length} --limit ${MEMBER_LIMIT}`);
    }
  }
  if (memberError) {
    children = []; byType = {}; risky = []; total = null; riskyCount = null;
    warnings.push(`Update set members were not read: ${memberError.message}`);
  }

  // Compare raw application identities: the set's own application vs every
  // member we could read. Display names are never used, so same-named scopes
  // with different sys_ids stay distinct and Global stays the literal `global`.
  const expectedApplicationId = rawApplicationId(full.application);
  const mismatchedMembers = [];
  let checkedMembers = 0;
  let unknownMembers = 0;
  let applicationStatus;
  let applicationComplete = false;
  let applicationReason = '';
  const pageIncomplete = total !== null && total > updates.length;
  if (memberError) {
    applicationStatus = 'unknown';
    applicationReason = 'update set members were not read';
  } else if (!expectedApplicationId) {
    applicationStatus = 'unknown';
    applicationReason = "the update set's application ID was not readable";
  } else {
    for (const u of updates) {
      const applicationId = rawApplicationId(u.application);
      if (!applicationId) { unknownMembers += 1; continue; }
      checkedMembers += 1;
      if (applicationId !== expectedApplicationId) {
        mismatchedMembers.push({ sys_id: rawReferenceId(u.sys_id), name: getStringField(u, 'name'), application_id: applicationId });
      }
    }
    applicationComplete = !pageIncomplete && unknownMembers === 0;
    applicationStatus = mismatchedMembers.length > 0 ? 'mismatch' : (applicationComplete ? 'clean' : 'partial');
    if (pageIncomplete) warnings.push(`Application check was partial: ${total} members exist but only the newest ${updates.length} were checked; members beyond the listed page were not checked.`);
    if (unknownMembers > 0) warnings.push(`Application check was partial: ${unknownMembers} member(s) have an unknown application (the application field was not readable).`);
  }
  const applicationCheck = {
    status: applicationStatus,
    expected_application_id: expectedApplicationId || null,
    complete: applicationComplete,
    checked_members: checkedMembers,
    unknown_members: unknownMembers,
    mismatched: mismatchedMembers,
    ...(applicationReason ? { reason: applicationReason } : {}),
  };

  const lines = [];
  lines.push(`Update set: ${name}`);
  lines.push(`  State:     ${state}`);
  if (application) lines.push(`  Scope:     ${application}`);
  if (parent) lines.push(`  Parent:    ${parent}`);
  if (created) lines.push(`  Created:   ${created}`);
  if (updated) lines.push(`  Updated:   ${updated}`);
  if (description) lines.push(`  Description: ${description}`);
  lines.push(...renderUpdateSetHierarchy(hierarchyData.hierarchy, hierarchyData.cycleIds, hierarchyData.missingParents));
  lines.push('Payload / update XML:');
  lines.push(`  Updates:   ${total ?? 'not read'}`);
  for (const warning of warnings) lines.push(`  Warning:   ${warning}`);
  const typeEntries = Object.entries(byType).sort((a, b) => b[1] - a[1]);
  if (typeEntries.length > 0) {
    lines.push(`  By type:  ${typeEntries.map(([t, n]) => `${t}×${n}`).join(', ')}`);
  }
  if (riskyCount > 0) {
    lines.push(`  ⚠️ Risky:  ${riskyCount} (business rules, ACLs, client scripts, flows, ...)`);
    for (const r of risky.slice(0, 10)) {
      lines.push(`    ⚠️ ${r}`);
    }
    const shown = Math.min(risky.length, 10);
    if (riskyCount > shown) lines.push(`    … and ${riskyCount - shown} more`);
  }
  for (const c of children) {
    lines.push(`    ${c.name}`);
  }
  const applicationIdLabel = value => (value === 'global' ? 'global (Global)' : value);
  if (applicationCheck.status === 'clean') {
    lines.push(`  Application check: ${checkedMembers === 0 ? 'no members to check' : `all ${checkedMembers} members in application ${applicationIdLabel(expectedApplicationId)}`}`);
  } else if (applicationCheck.status === 'mismatch') {
    lines.push(`  ⚠️ Application check: ${mismatchedMembers.length} of ${updates.length} members are in another application (set is ${applicationIdLabel(expectedApplicationId)})`);
    for (const m of mismatchedMembers.slice(0, 10)) {
      lines.push(`    ⚠️ ${m.sys_id || '?'} ${m.name || '(name not read)'} application ${applicationIdLabel(m.application_id)}`);
    }
    if (mismatchedMembers.length > 10) lines.push(`    … and ${mismatchedMembers.length - 10} more`);
    if (!applicationCheck.complete) lines.push('    Incomplete: not every member had a readable application or was checked.');
  } else if (applicationCheck.status === 'partial') {
    const parts = [];
    if (unknownMembers > 0) parts.push(`${unknownMembers} member(s) have an unknown application (application field was not readable)`);
    if (total !== null && total > updates.length) parts.push(`checked ${updates.length} of ${total} members; members beyond the listed page were not checked`);
    lines.push(`  ⚠️ Application check: incomplete — ${parts.join('; ')}`);
  } else {
    lines.push(`  Application check: unknown — ${applicationReason}`);
  }
  lines.push(`  Link:      ${link}`);

  // State-aware action hints (rendered as breadcrumbs under the detail).
  // Closed sets (complete/committed) cannot be set as current.
  const stateRaw = String(full.state?.value ?? full.state ?? '').toLowerCase();
  const isClosed = ['complete', 'committed'].includes(stateRaw);
  const hints = [];
  const guidance = currentTestingGuidance({ argv: app._authArgv || {}, config: app.config, context: 'updatesets' });
  if (guidance) {
    hints.push(...guidance.hints.map(hint => ({ ...hint, cmd: hint.action === 'scan' ? `jsn scan run --update-set ${sysID}${app.session?.profileName ? ` --profile ${quoteShellArg(app.session.profileName)}` : ''}` : hint.cmd })));
  }
  if (isClosed) {
    hints.push({
      action: 'set',
      cmd: '',
      description: 'Cannot set as current — update set is closed (complete/committed)',
    });
  } else {
    hints.push({
      action: 'set',
      cmd: `jsn updatesets set "${name}"`,
      description: 'Set as current update set',
    });
  }
  hints.push({
    action: 'parent',
    cmd: `jsn updatesets parent "${name}" --parent "<parent set name>"`,
    description: 'Set the parent of this update set',
  });
  hints.push({
    action: 'export',
    cmd: `jsn updatesets export "${name}" --out ${quoteShellArg(updateSetFilename(name))}`,
    description: 'Export this update set to XML',
  });
  if (!isClosed) {
    hints.push({
      action: 'complete',
      cmd: 'jsn updatesets complete --notes "<what changed>"',
      description: 'Mark the current update set as complete (set it first with jsn updatesets set)',
    });
    hints.push({
      action: 'ignore',
      cmd: 'jsn updatesets ignore',
      description: 'Ignore the current update set (won\'t be installed)',
    });
  }

  return {
    sys_id: sysID,
    name,
    state,
    application,
    parent,
    sys_created_on: created,
    sys_updated_on: updated,
    description,
    scope: application,
    hierarchy: hierarchyData.hierarchy,
    hierarchy_cycles: hierarchyData.cycleIds,
    hierarchy_missing_parents: hierarchyData.missingParents,
    total,
    truncated: total !== null && total > children.length,
    children,
    by_type: byType,
    risky_count: riskyCount,
    risky,
    application_check: applicationCheck,
    ...(warnings.length ? { warnings } : {}),
    link,
    _formatted: lines.join('\n'),
    hints,
  };
}

export function updateSetsCmd(wrap) {
  return {
    ...deferredFamilyDefinition('updatesets'),
    builder: (yargs) => {
      return yargs
        .epilogue(`${DATA_RECORDS_NOTE}\n\nA noninteractive import, retrieve, preview or commit needs --yes once your user approves the target; a terminal asks instead. Without --expect-count and --yes, move only previews; resolve previews until --yes or --force.`)
        .command({
          command: 'diff',
          describe: 'Read-only captured-set comparison: jsn updatesets diff --source dev --target test [--from 2w|2026-10-01]. Not deployment readiness; bounded count-verified reads (20 x 200 rows/query).',
          builder: y => y
            .option('source', { type: 'string', demandOption: true, describe: 'Source profile' })
            .option('target', { type: 'string', demandOption: true, describe: 'Target profile (all dates)' })
            .option('from', { type: 'string', default: '2w', describe: 'Source sys_updated_on UTC window: 2w, 14d or YYYY-MM-DD; not completion history' }),
          handler: wrap(diffUpdateSets),
        })
        .command({
          command: 'list',
          aliases: ['ls'],
          describe: 'List update sets (shows the application scope each belongs to)',
          builder: (y) => y
            .option('query', { type: 'string', describe: 'Encoded query (e.g. "nameLIKEincident" or "active=true")' })
            .option('columns', { alias: ['c', 'fields'], type: 'string', describe: 'Comma-separated columns (e.g. "number,short_description")' })
            .option('limit', { alias: 'l', type: 'number', default: 50, describe: 'Max records' }),
          handler: wrap(async (argv, app) => {
            const columns = argv.columns ? argv.columns.split(',') : ['name', 'state', 'application', 'application.scope'];
            const query = argv.query || '';

            const picked = await interactiveList({
              app, table: 'sys_update_set', singular: 'update set', columns, limit: argv.limit, query, labelField: 'name',
              formatLabel: formatUpdateSetLabel,
            });
            if (picked === undefined) return; // user cancelled
            if (picked) {
              const detail = await formatUpdateSetDetail(app, picked);
              return app.ok(detail, { summary: `Update set: ${getStringField(picked, 'name')}`, breadcrumbs: detail.hints });
            }

            const params = new URLSearchParams();
            params.set('sysparm_limit', String(lookaheadLimit(argv.limit)));
            params.set('sysparm_display_value', 'all');
            params.set('sysparm_fields', ['sys_id', ...columns].join(','));
            const q = argv.query ? argv.query + '^ORDERBYDESCsys_updated_on' : 'ORDERBYDESCsys_updated_on';
            params.set('sysparm_query', q);
            const { records, cut, more } = cutList(await app.sdk.list('sys_update_set', params), argv.limit);
            app.ok({
              table: 'sys_update_set',
              count: records.length,
              columns,
              ...cut,
              records: records.map(r => formatRecordForDisplay(r, columns)),
              context: { instance_url: app.getEffectiveInstance() },
            }, { summary: `${records.length} update set(s)${more}` });
          }),
        })
        .command({
          command: 'show <name>',
          aliases: ['get', 'review'],
          describe: 'Show an update set (members, type counts, risky items, application mismatch check)',
          handler: wrap(async (argv, app) => {
            const record = await resolveUpdateSetByName(app, argv.name, DETAIL_FIELDS);
            const detail = await formatUpdateSetDetail(app, record);
            app.ok(detail, { summary: `Update set ${argv.name}`, breadcrumbs: detail.hints });
          }),
        })
        .command({
          command: 'export <name>',
          describe: 'Export XML without changing state (complete the set first when it goes to another instance); auto-name a file in a terminal, preserve piped stdout',
          builder: (y) => y
            .positional('name', { describe: 'Update set name', type: 'string' })
            .option('out', { alias: 'o', type: 'string', describe: 'Write XML to this file instead of stdout' })
            .option('out-dir', { type: 'string', describe: 'Write an automatically named XML file in this directory' })
            .option('stdout', { type: 'boolean', describe: 'Write raw XML to stdout, including in a terminal' }),
          handler: wrap(async (argv, app) => {
            if ([Boolean(argv.out), Boolean(argv.outDir), Boolean(argv.stdout)].filter(Boolean).length > 1) throw errUsage('Choose one of --out, --out-dir, or --stdout');
            app.requireInstance();
            const record = await resolveUpdateSetByName(app, argv.name);
            const sysID = getStringField(record, 'sys_id');
            // The fluent export endpoint wants the update set's SCOPE sys_id
            // (application is a sys_scope reference) so it can resolve the
            // app's update set members.
            const appSysId = record.application?.value
              || (typeof record.application === 'string' ? record.application : '');

            // Fluent export endpoint: warm session → CSRF → GET. Returns the
            // full update set XML (header + all sys_update_xml payloads).
            const xml = await app.sdk.exportUpdateSet(sysID, appSysId);

            // Guard: the endpoint returns the XML document itself. If we got
            // anything that doesn't start like XML it's an error/login page.
            const trimmed = xml.trimStart();
            if (!/^(<\?xml|<unload)/i.test(trimmed)) {
              throw errAPI(200, `Export returned a non-XML response (${trimmed.slice(0, 60)}…) — the instance may need an authenticated session.`);
            }

            const note = await exportNotes(app, record, getStringField(record, 'name'));
            // Not complete: the data says so and names the command, beside the note.
            const shipping = rawState(record) === 'in progress'
              ? { complete_command: completeCommand(getStringField(record, 'name')) } : {};
            const breadcrumbs = shipping.complete_command
              ? [{ action: 'complete', cmd: shipping.complete_command, description: 'Mark the set Complete before it goes to another instance' }] : [];
            const bytes = Buffer.byteLength(xml, 'utf-8');
            const out = argv.out || (argv.outDir || (process.stdout.isTTY && !argv.stdout && !argv.json && argv.format !== 'json')
              ? path.join(argv.outDir || '.', updateSetFilename(getStringField(record, 'name'))) : null);
            if (out) {
              await fs.promises.writeFile(out, xml, { flag: 'wx' });
              app.ok({
                update_set: getStringField(record, 'name'),
                sys_id: sysID,
                out,
                bytes,
                state: rawState(record),
                ...shipping,
                ...(note ? { note } : {}),
              }, { summary: `Exported update set "${getStringField(record, 'name')}" (${bytes} bytes) to ${out}${note ? `\n${note}` : ''}`, breadcrumbs });
              return;
            }

            // No --out: raw XML to stdout so it pipes cleanly
            // (`jsn updatesets export "X" > set.xml`). Only wrap in the JSON
            // envelope when the user explicitly asks for it — auto format
            // detection must NOT hijack the payload for piped consumers.
            if (!argv.stdout && (argv.json || argv.format === 'json')) {
              app.ok({
                update_set: getStringField(record, 'name'),
                sys_id: sysID,
                xml,
                bytes,
                state: rawState(record),
                ...shipping,
                ...(note ? { note } : {}),
              }, { summary: `Exported update set "${getStringField(record, 'name')}" (${bytes} bytes)${note ? `\n${note}` : ''}`, breadcrumbs });
              return;
            }
            process.stdout.write(xml + (xml.endsWith('\n') ? '' : '\n'));
            if (note) process.stderr.write(`${note}\n`);
          }),
        })
        .command({
          command: 'import <file>',
          describe: 'Load XML as a retrieved update set; never preview, commit, or select it automatically',
          builder: y => y
            .usage('Usage: jsn updatesets import <file> --yes [options]')
            .positional('file', { type: 'string', describe: 'Update set XML export' })
            .option('dry-run', { type: 'boolean', describe: 'Inspect locally without any instance requests' })
            .option('yes', { type: 'boolean', describe: 'Confirm loading the displayed XML into the selected target' })
            .option('name', { type: 'string', describe: 'Unsupported: the set keeps the name in its XML envelope' })
            .option('local', { type: 'boolean', describe: 'Unsupported: import always loads a retrieved update set' })
            .option('state', { type: 'string', describe: 'Unsupported: import never changes state' }),
          handler: wrap(async (argv, app) => {
            // The proposed import modifiers are refused explicitly so none of
            // them can silently rewrite identity, convert the target table, or
            // flip state. Preview/commit/reopen are the supported transitions.
            if (argv.name !== undefined) {
              throw errUsage('Import cannot rename a retrieved update set: its name, sys_id, and remote_sys_id come from the exported envelope, so rewriting them would change the set\'s identity.\nLoad it unchanged, then rename the retrieved set in ServiceNow if you need a different name.');
            }
            if (argv.local) {
              throw errUsage('Import always creates a retrieved update set (sys_remote_update_set); it does not convert XML into a local capture set.\nPreview and commit it to apply the changes (jsn updatesets preview / commit).');
            }
            if (argv.state !== undefined) {
              throw errUsage('Import never sets state. A loaded retrieved set is previewed and committed explicitly; a local set is reopened with "jsn updatesets reopen".');
            }
            const stat = await fs.promises.stat(argv.file);
            if (!stat.isFile() || stat.size > MAX_UPDATE_SET_BYTES) throw errUsage('Expected an XML file no larger than 50 MiB');
            const xml = await fs.promises.readFile(argv.file, 'utf8');
            const inspection = inspectUpdateSetXML(xml);
            const { members, ...summary } = inspection;
            if (argv.dryRun) return app.ok({ ...summary, members, dry_run: true }, { summary: `XML: ${inspection.name}; ${inspection.count} updates (local inspection only)` });
            app.requireInstance();
            const question = `Load "${inspection.name}" (${inspection.count} updates) into ${app.getEffectiveInstance()} as a retrieved update set? This does not commit its changes.`;
            if (!await confirmUpdateSetMutation(argv, app, question, ['updatesets', 'import', argv.file, '--yes'])) return;
            const result = await app.sdk.importUpdateSet(xml, inspection, path.basename(argv.file));
            const summaryText = result.already_loaded
              ? `Retrieved update set "${inspection.name}" was already loaded on this target (${result.state}); nothing was uploaded again`
              : result.recovered_after_error
                ? `Retrieved update set "${inspection.name}" is loaded (${result.count} updates); confirmed after a transport error, not committed`
                : `Loaded retrieved update set "${inspection.name}" (${result.count} updates); not committed`;
            app.ok({ ...summary, ...result, committed: false }, {
              summary: summaryText,
              breadcrumbs: [
                { action: 'preview', cmd: `jsn updatesets preview ${quoteShellArg(result.sys_id)} --yes`, description: 'Preview against this instance before committing' },
                { action: 'problems', cmd: `jsn updatesets problems ${quoteShellArg(result.sys_id)}`, description: 'Review preview problems' },
              ],
            });
          }),
        })
        .command({
          command: 'preview <name>',
          describe: 'Run the platform preview for a loaded retrieved update set and report its problems',
          builder: y => y
            .usage('Usage: jsn updatesets preview <name> --yes [options]')
            .positional('name', { type: 'string', describe: 'Retrieved update set name or sys_id' })
            .option('yes', { type: 'boolean', describe: 'Confirm starting the preview on the selected target' })
            .option('timeout', { type: 'number', describe: 'Seconds to wait for the preview tracker (default 600)' }),
          handler: wrap(async (argv, app) => {
            app.requireInstance();
            const target = await resolveRetrievedUpdateSet(app, argv.name);
            const sysID = getStringField(target, 'sys_id');
            const state = remoteState(target);
            if (!['loaded', 'previewed'].includes(state)) {
              throw errUsage(`Cannot preview a retrieved update set in state "${state}"; expected loaded or previewed.\nInspect it first: jsn records get sys_remote_update_set ${sysID}`);
            }
            const question = `Preview retrieved update set "${getStringField(target, 'name')}" (state: ${state}) on ${app.getEffectiveInstance()}? Preview does not commit changes.`;
            if (!await confirmUpdateSetMutation(argv, app, question, ['updatesets', 'preview', sysID, '--yes'])) return;
            // The tracker ends Failed when the preview finds problems, as when it does not run. Each preview makes its problem rows anew,
            // so a row that was not there before, on a set now previewed, is what says it ran.
            const earlier = new Set(state === 'previewed' ? (await app.sdk.listUpdateSetPreviewProblems(sysID)).problems.map(problem => problem.sys_id) : []);
            let failure;
            const progress = await app.sdk.previewUpdateSet(sysID, { timeoutMs: timeoutFrom(argv) }).catch(error => {
              if (!error.progress) throw error;
              failure = error;
              return error.progress;
            });
            const verified = await fetchRetrievedUpdateSet(app, sysID);
            if (!verified || remoteState(verified) !== 'previewed') {
              if (failure) throw failure;
              throw errAPI(200, `Preview reported "${progress.label}" but the retrieved update set is in state "${verified ? remoteState(verified) || 'unknown' : 'unreadable'}".\nInspect it in ServiceNow before committing; jsn will not commit a set the platform has not previewed.`);
            }
            const { problems, count, unresolved, truncated } = await app.sdk.listUpdateSetPreviewProblems(sysID);
            if (failure && !problems.some(problem => !earlier.has(problem.sys_id))) throw failure;
            app.ok({
              update_set: getStringField(target, 'name'),
              sys_id: sysID,
              state: 'previewed',
              preview: { status: progress.label, percent_complete: progress.percent_complete, message: progress.message, tracked: progress.tracked !== false },
              problems: count,
              unresolved: unresolved.length,
              truncated,
              problems_detail: problems,
            }, {
              summary: `Previewed retrieved update set "${getStringField(target, 'name')}": ${unresolved.length} unresolved problem(s) of ${count}${unresolved.length ? `\n${problemLines(unresolved)}` : ''}`,
              breadcrumbs: unresolved.length
                ? [{ action: 'problems', cmd: `jsn updatesets problems ${quoteShellArg(sysID)}`, description: 'Review the problems a human must resolve' },
                  { action: 'resolve', cmd: `jsn updatesets resolve ${quoteShellArg(sysID)} <problem> --skip`, description: 'Show what skipping one would do (--accept takes the update); writes only with --yes' }]
                : [{ action: 'commit', cmd: `jsn updatesets commit ${quoteShellArg(sysID)} --yes`, description: 'Commit after reviewing the preview' }],
            });
          }),
        })
        .command({
          command: 'problems <name>',
          aliases: ['preview-problems'],
          describe: 'List preview problems for a retrieved update set (read-only; never resolves them)',
          builder: y => y
            .positional('name', { type: 'string', describe: 'Retrieved update set name or sys_id' })
            .option('include-resolved', { type: 'boolean', describe: 'Include problems a human already accepted or skipped' }),
          handler: wrap(async (argv, app) => {
            app.requireInstance();
            const target = await resolveRetrievedUpdateSet(app, argv.name);
            const sysID = getStringField(target, 'sys_id');
            const { problems, count, unresolved, truncated } = await app.sdk.listUpdateSetPreviewProblems(sysID);
            const shown = argv.includeResolved ? problems : unresolved;
            app.ok({
              update_set: getStringField(target, 'name'),
              sys_id: sysID,
              state: remoteState(target),
              count,
              unresolved: unresolved.length,
              truncated,
              problems: shown,
            }, {
              summary: `${unresolved.length} unresolved preview problem(s) for "${getStringField(target, 'name')}" (${count} total)${shown.length ? `\n${problemLines(shown)}` : ''}`,
              breadcrumbs: [{ action: 'show', cmd: `jsn records get sys_remote_update_set ${quoteShellArg(sysID)}`, description: 'Open the retrieved update set record' }],
            });
          }),
        })
        .command({
          command: 'resolve <name> [problem]',
          describe: 'Record your user\'s decision on one preview problem (previews until --yes); without a problem, list them',
          builder: y => y
            .usage('Usage: jsn updatesets resolve <name> [<problem> (--skip | --accept) [--yes]] [options]')
            .positional('name', { type: 'string', describe: 'Retrieved update set name or sys_id' })
            .positional('problem', { type: 'string', describe: 'Preview problem sys_id; omit to list the unresolved ones' })
            .option('skip', { type: 'boolean', describe: 'Leave the update out of the commit, keeping what this instance has' })
            .option('accept', { type: 'boolean', describe: 'Commit the update set\'s version despite the problem' })
            .option('yes', { type: 'boolean', describe: 'Record the decision your user made; without it nothing changes' })
            .option('force', { type: 'boolean', describe: 'Same as --yes' }),
          handler: wrap(async (argv, app) => {
            const decision = readDecision(argv);
            app.requireInstance();
            const target = await resolveRetrievedUpdateSet(app, argv.name);
            const sysID = getStringField(target, 'sys_id'), setName = getStringField(target, 'name'), state = remoteState(target);
            const cmd = (problem, choice) => `jsn updatesets resolve ${quoteShellArg(sysID)} ${problem} --${choice}`;
            if (!decision) {
              const { problems, count, unresolved, truncated } = await app.sdk.listUpdateSetPreviewProblems(sysID);
              app.ok({ update_set: setName, sys_id: sysID, state, count, unresolved: unresolved.length, truncated, problems: unresolved }, {
                summary: `${unresolved.length} unresolved preview problem(s) for "${setName}" (${truncated ? 'only the first ' : ''}${problems.length}${truncated ? ' were read' : ' total'})${unresolved.length ? `\n${problemLines(unresolved)}` : ''}`,
                breadcrumbs: unresolved.length ? ['skip', 'accept'].map(choice => ({ action: choice, cmd: cmd(unresolved[0].sys_id, choice), description: 'Show what it would do; add --yes once your user decides' })) : [],
              });
              return;
            }
            if (state !== 'previewed') throw errUsage(`Cannot resolve a problem of a retrieved update set in state "${state}"; expected previewed. Nothing was changed.`);
            const problemID = argv.problem.toLowerCase(), { action, decided, ...plan } = await planProblemDecision(app.sdk, sysID, problemID, decision);
            const data = { update_set: setName, sys_id: sysID, ...plan };
            if (decided) {
              app.ok({ ...data, changed: false }, { summary: `Problem ${problemID} already reads "${plan.problem.status}". Nothing was changed.` });
              return;
            }
            const same = plan.same_update.length ? `\nOther problems on the same update, which this decision also affects:\n${problemLines(plan.same_update)}` : '';
            if (!argv.yes && !argv.force) {
              const rerun = `${cmd(problemID, decision)} --yes`;
              app.ok({ ...data, dry_run: true, changed: false, ui_action: action.name, rerun }, {
                summary: `${problemLines([plan.problem])}\n${action.name}: ${plan.effect}${same}\nNothing was changed. This is your user's decision; once they make it: ${rerun}`,
                breadcrumbs: [{ action: 'confirm', cmd: rerun, description: 'Record the decision after your user makes it' }],
              });
              return;
            }
            const { remaining, ...recorded } = await recordProblemDecision(app.sdk, sysID, { ...plan, action });
            app.ok({ ...data, same_update: undefined, changed: true, ui_action: action.name, ...recorded, unresolved: remaining.length }, {
              summary: `Recorded ${decision} for problem ${problemID} of "${setName}" (status: ${recorded.status}). ${plan.effect} ${remaining.length} unresolved problem(s) left${recorded.truncated ? ', of those jsn could read' : ''}.`,
              breadcrumbs: [remaining.length || recorded.truncated ? { action: 'next', cmd: `jsn updatesets resolve ${quoteShellArg(sysID)}`, description: 'List the problems still to decide' }
                : { action: 'commit', cmd: `jsn updatesets commit ${quoteShellArg(sysID)} --yes`, description: 'Commit once your user approves' }],
            });
          }),
        })
        .command({
          command: 'sources',
          aliases: ['source-list'],
          describe: 'List configured remote instances (sys_update_set_source) by name, URL, type and active state; never reads or prints credentials',
          builder: y => y
            .option('query', { type: 'string', describe: 'Encoded query applied before the name order (e.g. "active=true")' })
            .option('limit', { alias: 'l', type: 'number', default: 50, describe: 'Max sources' }),
          handler: wrap(async (argv, app) => {
            const params = new URLSearchParams();
            params.set('sysparm_limit', String(lookaheadLimit(argv.limit)));
            params.set('sysparm_display_value', 'false');
            params.set('sysparm_fields', UPDATE_SET_SOURCE_FIELDS);
            params.set('sysparm_query', argv.query ? `${argv.query}^ORDERBYname` : 'ORDERBYname');
            const { records, cut, more } = cutList(await app.sdk.list('sys_update_set_source', params), argv.limit);
            const sources = records.map(normalizeUpdateSetSource);
            app.ok({
              table: 'sys_update_set_source',
              count: sources.length,
              ...cut,
              records: sources,
              context: { instance_url: app.getEffectiveInstance() },
            }, { summary: `${sources.length} update set source(s)${more}` });
          }),
        })
        .command({
          command: 'retrieve <set>',
          describe: 'Retrieve a completed update set from a configured remote instance (loads it; does not preview or commit)',
          builder: y => y
            .usage('Usage: jsn updatesets retrieve <set> --source <source> --yes [options]')
            .positional('set', { type: 'string', describe: 'Source instance sys_update_set sys_id (32 hex characters)' })
            .option('source', { type: 'string', demandOption: true, describe: 'Configured source name or sys_update_set_source sys_id (see: jsn updatesets sources)' })
            .option('yes', { type: 'boolean', describe: 'Confirm loading the retrieved set onto the selected target' })
            .option('timeout', { type: 'number', describe: 'Seconds to wait for the retrieve tracker (default 600)' }),
          handler: wrap(async (argv, app) => {
            const updateSetId = String(argv.set || '').trim();
            if (!/^[0-9a-f]{32}$/i.test(updateSetId)) {
              throw errUsage(
                `retrieve takes the source instance's update set sys_id (32 hex characters), not a name: "${argv.set}".\n`
                + 'The CICD retrieve endpoint resolves the set on the remote instance, so jsn cannot look a name up from here. '
                + 'Read it from the source profile first: jsn --profile <source> updatesets list --json',
              );
            }
            app.requireInstance();
            const source = await resolveUpdateSetSource(app, argv.source);
            if (source.active === false) {
              throw errUsage(`Update set source "${source.name}" is inactive; no retrieve was started.\nActivate it in ServiceNow (System Update Sets > Remote Instances) or choose another source: jsn updatesets sources`);
            }
            const question = `Retrieve update set ${updateSetId} from source "${source.name}" (${source.url || 'no URL'}) onto ${app.getEffectiveInstance()}?\n`
              + 'This loads a retrieved update set. It does not preview or commit it, and it does not delete an existing retrieved copy.';
            const rerun = ['updatesets', 'retrieve', updateSetId, '--source', argv.source, '--yes'];
            if (!await confirmUpdateSetMutation(argv, app, question, rerun)) return;

            const progress = await app.sdk.retrieveUpdateSet(
              { updateSetId, updateSourceId: source.sys_id },
              { timeoutMs: timeoutFrom(argv) },
            );

            let verified;
            try {
              verified = await findRetrievedByRemoteSysId(app, updateSetId);
            } catch (error) {
              throw errAPI(error.status || 0, `Retrieve reported "${progress.label}" but the retrieved update set could not be read back: ${error.message}\nThe outcome is unknown; inspect Retrieved Update Sets before retrying. jsn does not repeat the retrieve.`);
            }
            if (!verified) {
              throw errAPI(200, `Retrieve reported "${progress.label}" but no retrieved update set with remote_sys_id ${updateSetId} is visible.\nThe outcome is unknown; inspect Retrieved Update Sets before retrying. jsn does not repeat the retrieve.`);
            }
            const state = remoteState(verified);
            if (!['loaded', 'previewed'].includes(state)) {
              throw errAPI(200, `Retrieve reported "${progress.label}" but the retrieved update set is in state "${state || 'unknown'}"; expected loaded or previewed.\nThe outcome is unknown; inspect Retrieved Update Sets before retrying.`);
            }
            const name = getStringField(verified, 'name');
            const sysID = getStringField(verified, 'sys_id');
            app.ok({
              update_set: name,
              sys_id: sysID,
              remote_sys_id: updateSetId,
              state,
              source: { sys_id: source.sys_id, name: source.name, url: source.url, type: source.type },
              retrieve: { status: progress.label, percent_complete: progress.percent_complete, message: progress.message, tracked: progress.tracked !== false },
              cleanup_retrieved: false,
            }, {
              summary: `Retrieved "${name}" from source "${source.name}" (state: ${state}); ${state === 'previewed' ? 'already previewed, not committed' : 'not previewed or committed'}`,
              breadcrumbs: [{ action: 'preview', cmd: `jsn updatesets preview ${quoteShellArg(sysID)} --yes`, description: 'Preview against this instance before committing' }],
            });
          }),
        })
        .command({
          command: 'commit <name..>',
          describe: 'Commit a previewed retrieved update set once its preview problems are resolved; --ordered commits several in the given order through commitMultiple',
          builder: y => y
            .usage('Usage: jsn updatesets commit <name..> --yes [options]')
            .positional('name', { type: 'string', array: true, describe: 'Retrieved update set name or sys_id; several with --ordered' })
            .option('ordered', { type: 'boolean', describe: 'Commit every set in the given order with one CICD commitMultiple request' })
            .option('yes', { type: 'boolean', describe: 'Confirm applying the update set(s) to the selected target' })
            .option('timeout', { type: 'number', describe: 'Seconds to wait for the commit tracker (default 600)' })
            .epilogue('ServiceNow commits by the proposed action on each previewed update, not by the status of its problem. A problem marked skipped whose update would still be committed stops the commit before anything is sent.'),
          handler: wrap(async (argv, app) => {
            const identifiers = (Array.isArray(argv.name) ? argv.name : [argv.name])
              .map((value) => String(value ?? '').trim())
              .filter(Boolean);
            if (!identifiers.length) {
              throw errUsage('Provide at least one retrieved update set: jsn updatesets commit <set> [<set>...] --ordered');
            }
            if (!argv.ordered && identifiers.length !== 1) {
              throw errUsage('commit takes one retrieved update set. Pass --ordered to commit several in a fixed order.');
            }
            // The instance guard comes before either branch: the ordered path writes too.
            app.requireInstance();
            if (argv.ordered) return commitOrderedUpdateSets(argv, app, identifiers);

            const target = await resolveRetrievedUpdateSet(app, identifiers[0]);
            const sysID = getStringField(target, 'sys_id');
            const name = getStringField(target, 'name');
            const state = remoteState(target);
            if (state === 'loaded') {
              throw errUsage(`Retrieved update set "${name}" has not been previewed yet.\nRun: jsn updatesets preview ${quoteShellArg(sysID)} --yes`);
            }
            if (state !== 'previewed') {
              throw errUsage(`Cannot commit a retrieved update set in state "${state}"; expected previewed.`);
            }
            const previewProblems = await app.sdk.listUpdateSetPreviewProblems(sysID);
            assertNoUnresolvedProblems(previewProblems);
            await assertSkipsHold(app.sdk, previewProblems);
            const question = `Commit retrieved update set "${name}" (${previewProblems.count} preview problem(s), none unresolved) to ${app.getEffectiveInstance()}? This applies its changes to the instance.`;
            if (!await confirmUpdateSetMutation(argv, app, question, ['updatesets', 'commit', sysID, '--yes'])) return;
            const progress = await app.sdk.commitUpdateSet(sysID, { timeoutMs: timeoutFrom(argv) });
            const verified = await fetchRetrievedUpdateSet(app, sysID);
            if (!verified || remoteState(verified) !== 'committed') {
              throw errAPI(200, `Commit reported "${progress.label}" but the retrieved update set is in state "${verified ? remoteState(verified) || 'unknown' : 'unreadable'}".\nThe commit may still be running; inspect Retrieved Update Sets on the target before retrying. jsn does not retry it.`);
            }
            const local = await findLocalUpdateSet(app, name, verified.update_set);
            app.ok({
              update_set: name,
              sys_id: sysID,
              state: 'committed',
              commit: { status: progress.label, percent_complete: progress.percent_complete, message: progress.message, tracked: progress.tracked !== false },
              preview_problems: previewProblems.count,
              local_update_set: local,
            }, {
              summary: `Committed retrieved update set "${name}"${local.sys_id ? ` as local update set ${local.sys_id}` : ` (${local.note || 'local update set not confirmed'})`}`,
            });
          }),
        })
        .command({
          command: 'reopen <name>',
          describe: 'Explicitly return a complete or ignored local update set to in progress; does not select it',
          handler: wrap(async (argv, app) => {
            const target = await resolveCompletionTarget(app, argv.name);
            const record = await fetchUpdateSetById(app, target.sys_id);
            const state = String(record?.state?.value ?? record?.state ?? '').toLowerCase();
            if (!['complete', 'ignore'].includes(state)) throw errUsage(`Cannot reopen an update set in state "${state}"; expected complete or ignore`);
            await app.sdk.update('sys_update_set', target.sys_id, { state: 'in progress' });
            const mismatches = await verifyWriteBack(app, 'sys_update_set', target.sys_id, { state: 'in progress' });
            if (mismatches.length) throw errAPI(200, 'Reopen could not be verified; inspect the update set before retrying');
            app.ok({ update_set: target.name, sys_id: target.sys_id, state: 'in progress' }, { summary: `Reopened update set: ${target.name}` });
          }),
        })
        .command({
          command: 'move',
          describe: 'Move customer updates to another in-progress update set in the same application; preview by default',
          builder: y => y
            .usage('Usage: jsn updatesets move --from <set> (--to <set> | --to-default) [--expect-count <n> --yes] [options]')
            .option('from', { type: 'string', demandOption: true, describe: 'Source update set name or sys_id' })
            .option('to', { type: 'string', describe: 'Target update set name or sys_id (in progress, same application)' })
            .option('to-default', { type: 'boolean', default: false, describe: "Target the Default update set of the source set's application (instead of --to)" })
            .option('query', { type: 'string', describe: 'Encoded sys_update_xml query to move only some updates (e.g. "target_nameINFooUtils,FooCheck"); default all' })
            .option('expect-count', { type: 'number', describe: 'Required with --yes: exact number of updates to move' })
            .option('yes', { type: 'boolean', default: false, describe: 'Move the updates (requires --expect-count)' })
            .option('limit', { type: 'number', default: 200, describe: 'Safety cap: refuse if more updates match' })
            .epilogue('Without --yes, reports the count and up to 10 matching updates without writes.\nRefuses when the source is not in progress or an object already has an update in the target.\nEach update moves with one Table API write; every moved row is then read back.'),
          handler: wrap(async (argv, app) => {
            if (!Number.isSafeInteger(argv.limit) || argv.limit < 1) throw errUsage('--limit must be a positive safe integer.');
            if (argv.query !== undefined && !String(argv.query).trim()) throw errUsage('--query is empty; omit it to move every update in the source set.');
            const filter = argv.query?.trim() || '';
            if (/\^NQ/.test(filter)) throw errUsage('--query must not contain ^NQ: a new query would match updates outside the source set.');
            const expected = argv.expectCount;
            if (argv.yes && (!Number.isSafeInteger(expected) || expected < 0)) throw errUsage('Moving requires --expect-count as a nonnegative safe integer.');
            const { source, target } = await resolveMoveSets(app, argv.from, argv.to, argv.toDefault);
            const [sourceID, targetID, appID] = [rawReferenceId(source.sys_id), rawReferenceId(target.sys_id), rawReferenceId(target.application)];
            const [sourceName, targetName] = [getStringField(source, 'name'), getStringField(target, 'name')];
            if (sourceID === targetID) throw errUsage(argv.toDefault ? `"${sourceName}" is already its application's Default update set; nothing to move.` : '--from and --to are the same update set; nothing to move.');
            if (rawState(source) !== 'in progress') throw errUsage(`Source update set "${sourceName}" is ${rawState(source) || 'in an unknown state'}; another instance may already have retrieved it. Reopen it first with jsn updatesets reopen.`);
            if (rawState(target) !== 'in progress') throw errUsage(`Target update set "${targetName}" is ${rawState(target) || 'in an unknown state'}; updates can only move into an in-progress set.`);
            if (!appID || rawReferenceId(source.application) !== appID) {
              throw errUsage(`"${sourceName}" is in application ${getStringField(source, 'application') || '?'} and "${targetName}" is in ${getStringField(target, 'application') || '?'}; updates move only within one application.`);
            }
            const query = `update_set=${sourceID}${filter ? `^${filter}` : ''}`;
            const count = await app.sdk.aggregateCount('sys_update_xml', query, { strict: true });
            if (count > argv.limit) throw errUsage(`Matched ${count} updates, exceeding --limit ${argv.limit}. Raise --limit explicitly to proceed.`);
            if (argv.yes && count !== expected) throw errUsage(`Count mismatch: --expect-count ${expected}, live count ${count}. Nothing was moved.`);
            const rows = [];
            while (rows.length < count) {
              const page = await app.sdk.listStrict('sys_update_xml', new URLSearchParams({
                sysparm_query: `${query}^ORDERBYsys_id`, sysparm_limit: String(Math.min(1000, count - rows.length)), sysparm_offset: String(rows.length),
                sysparm_display_value: 'false', sysparm_fields: 'sys_id,name,target_name,type,update_set,application',
              }));
              if (!page.length) break;
              rows.push(...page);
            }
            const ids = rows.map(row => rawReferenceId(row.sys_id));
            if (rows.length !== count || ids.some(sysID => !/^[0-9a-f]{32}$/i.test(sysID)) || new Set(ids).size !== count
              || rows.some(row => rawReferenceId(row.update_set) !== sourceID)) {
              throw errUsage(`The updates read back differ from the ${count} counted in "${sourceName}" or are unreadable. Nothing was moved.`);
            }
            const foreign = rows.filter(row => rawReferenceId(row.application) !== appID);
            if (foreign.length) {
              throw errUsage(`${foreign.length} update(s) belong to another application than "${targetName}": ${foreign.slice(0, 5).map(row => row.name).join(', ')}. Nothing was moved.`);
            }
            // ServiceNow's docs warn against two updates for one object in a set; the fix they give is re-saving the record with the target set current.
            const names = [...new Set(rows.map(row => String(row.name)))];
            const clashes = new Set();
            for (let i = 0; i < names.length; i += 50) {
              const chunk = names.slice(i, i + 50);
              const found = await app.sdk.listStrict('sys_update_xml', new URLSearchParams({
                sysparm_query: `update_set=${targetID}^nameIN${chunk.join(',')}`, sysparm_limit: String(chunk.length + 1),
                sysparm_display_value: 'false', sysparm_fields: 'name,update_set',
              }));
              for (const row of found) if (rawReferenceId(row.update_set) === targetID && chunk.includes(row.name)) clashes.add(row.name);
            }
            if (clashes.size) {
              throw errUsage(`${clashes.size} object(s) already have an update in "${targetName}": ${[...clashes].slice(0, 5).join(', ')}. Moving would leave two updates for one object in that set; re-save the record with "${targetName}" current instead. Nothing was moved.`);
            }
            const ends = { from: { sys_id: sourceID, name: sourceName }, to: { sys_id: targetID, name: targetName } };
            if (!argv.yes) {
              const rerun = buildRerunCommand(argv, { rerun: ['updatesets', 'move', '--from', sourceID, '--to', targetID, ...(filter ? ['--query', filter] : []),
                '--expect-count', String(count), '--limit', String(argv.limit), '--yes'] });
              const sample = rows.slice(0, 10).map(({ sys_id, name, target_name, type }) => ({ sys_id, name, target_name, type }));
              return app.ok({ ...ends, query, count, dry_run: true, sample, rerun }, {
                summary: `Dry run: ${count} update(s) would move from "${sourceName}" to "${targetName}"`,
                breadcrumbs: [{ action: 'move', cmd: rerun, description: 'Move with this exact expected count' }],
              });
            }
            if (await app.sdk.aggregateCount('sys_update_xml', query, { strict: true }) !== count) throw errUsage('Matching count changed while reading the updates. Nothing was moved.');
            const failed = [];
            for (const sysID of ids) {
              try { await app.sdk.update('sys_update_xml', sysID, { update_set: targetID }); }
              catch (error) { failed.push({ sys_id: sysID, error: error.message || String(error) }); }
            }
            const landed = new Set();
            let verificationError;
            try {
              for (let i = 0; i < ids.length; i += 100) {
                const chunk = ids.slice(i, i + 100);
                const readBack = await app.sdk.listStrict('sys_update_xml', new URLSearchParams({
                  sysparm_query: `sys_idIN${chunk.join(',')}`, sysparm_limit: String(chunk.length + 1),
                  sysparm_display_value: 'false', sysparm_fields: 'sys_id,update_set',
                }));
                for (const row of readBack) if (rawReferenceId(row.update_set) === targetID) landed.add(rawReferenceId(row.sys_id));
              }
            } catch (error) { verificationError = error.message || String(error); }
            const failedIDs = new Set(failed.map(row => row.sys_id));
            const notMoved = verificationError ? [] : ids.filter(sysID => !landed.has(sysID) && !failedIDs.has(sysID));
            const verified = !verificationError && failed.length === 0 && landed.size === count;
            app.ok({ ...ends, query, matched: count, moved: landed.size, failed, not_moved: notMoved, verified,
              updates: rows.filter(row => landed.has(rawReferenceId(row.sys_id))).map(({ sys_id, name, target_name, type }) => ({ sys_id, name, target_name, type })),
              ...(verificationError ? { verification_error: verificationError } : {}) }, {
              summary: verified ? `Moved ${count} update(s) from "${sourceName}" to "${targetName}"; all ${count} read back in the target`
                : `Move incomplete or unverified: ${landed.size} of ${count} read back in "${targetName}", ${failed.length} failed${verificationError ? `, read-back failed: ${verificationError}` : ''}`,
              breadcrumbs: [{ action: 'list', cmd: `jsn records list --table sys_update_xml --query ${quoteShellArg(`update_set=${targetID}`)} --columns name,target_name,type`, description: 'Review the updates in the target set' }],
            });
            if (!verified) process.exitCode = 1;
          }),
        })
        .command(currentSelectionCommand(wrap, 'updatesets'))
        .command({
          command: 'set [name]',
          describe: 'Set the current update set by name or sys_id (interactive picker with scope when run bare)',
          builder: (y) => y.positional('name', { type: 'string', describe: 'Update set name or sys_id' }).epilogue(UPDATE_SET_SESSION_NOTE),
          handler: wrap(async (argv, app) => {
            let name = argv.name;
            let sysID = null;
            let updateSetApp = null; // raw application field ({display_value, value} or string)
            let stateRaw = '';
            if (!name) {
              const picked = await interactiveList({
                app, table: 'sys_update_set', singular: 'update set', columns: ['name', 'state', 'application', 'application.scope'], labelField: 'name',
                formatLabel: formatUpdateSetLabel,
              });
              if (!picked) return; // cancelled or non-interactive
              // Picker returns the full record — use its sys_id directly.
              // Do NOT re-query by name: duplicate names (e.g. "Default")
              // would resolve to the wrong record.
              name = getStringField(picked, 'name');
              sysID = getStringField(picked, 'sys_id');
              updateSetApp = picked.application;
              stateRaw = String(picked.state?.value ?? picked.state ?? '').toLowerCase();
            }
            if (!sysID) {
              const resolved = await resolveUpdateSetByName(app, name);
              name = getStringField(resolved, 'name') || name; // a sys_id argument reports the set's name
              sysID = getStringField(resolved, 'sys_id');
              updateSetApp = resolved.application;
              stateRaw = String(resolved.state?.value ?? resolved.state ?? '').toLowerCase();
            }
            if (['complete', 'ignore'].includes(stateRaw)) {
              throw errUsage(`Cannot set "${name}" as current — update set is ${stateRaw === 'ignore' ? 'ignored' : 'complete'}.\nView it instead: jsn updatesets show "${name}"`);
            }
            // The picker refuses a PUT naming the set it already has selected
            // (400 "Cannot set update set as current"), so that case is a no-op when the saved
            // preference, where the next session starts, names it too. It names no
            // previous set: that one is unknown here, and this set would hide the one create named.
            let before = await readEffectiveUpdateSet(app.sdk);
            if (before.sys_id === sysID) before = await getCurrentUpdateSet(app.sdk, await requireCurrentUserSysId(app.sdk));
            if (before?.sys_id === sysID) {
              app.ok({ update_set: name, sys_id: sysID, already_current: true, note: UPDATE_SET_SESSION_NOTE }, { summary: `Update set "${name}" is already current; nothing changed.\n${UPDATE_SET_SESSION_NOTE}` });
              return;
            }
            const { previous, goBack } = before?.sys_id ? await previousUpdateSet(app, before) : {};
            const scopeSysId = updateSetApp?.value || (typeof updateSetApp === 'string' ? updateSetApp : '');
            let scopeNote = '', scope;
            if (scopeSysId) {
              const scopeName = updateSetApp?.display_value || updateSetApp;
              scopeNote = ` — scope switched to ${scopeName}`;
              scope = { name: scopeName, sys_id: scopeSysId };
            }
            await selectUpdateSet(app, scopeSysId, sysID);

            app.ok({ update_set: name, sys_id: sysID, already_current: false, ...(scope ? { scope } : {}), ...(previous ? { previous_update_set: previous } : {}), ...(goBack ? { switch_back: switchBack(previous).cmd } : {}), note: `${goBack ? `${switchBackNote(previous)} ` : ''}${UPDATE_SET_SESSION_NOTE}` }, {
              summary: `Current update set: ${name}${scopeNote}${previous ? ` (was "${previous.name}")` : ''}\n${UPDATE_SET_SESSION_NOTE}`,
              breadcrumbs: goBack ? [switchBack(previous)] : [],
            });
          }),
        })
        .command({
          command: 'parent <name>',
          describe: 'Set the parent of an update set',
          builder: (y) => y
            .positional('name', { describe: 'Update set name', type: 'string' })
            .option('parent', { type: 'string', describe: 'Parent update set name' }),
          handler: wrap(async (argv, app) => {
            const child = await resolveUpdateSetByName(app, argv.name);
            const sysID = getStringField(child, 'sys_id');
            const childScope = getStringField(child, 'application');

            let parentName = argv.parent;
            if (!parentName) {
              const picked = await interactiveList({
                app, table: 'sys_update_set', singular: 'parent update set', columns: ['name', 'state', 'application', 'application.scope'], labelField: 'name',
                formatLabel: formatUpdateSetLabel,
              });
              if (!picked) return; // cancelled or non-interactive
              parentName = getStringField(picked, 'name');
            }
            const parentRecord = await resolveUpdateSetByName(app, parentName);
            const parentSysID = getStringField(parentRecord, 'sys_id');
            const parentScope = getStringField(parentRecord, 'application');

            let warn = '';
            if (childScope && parentScope && childScope !== parentScope) {
              warn = ` ⚠️ child is in scope "${childScope}", parent is in scope "${parentScope}" — allowed, but they won't commit as one unit`;
            }

            await app.sdk.update('sys_update_set', sysID, { parent: parentSysID });
            app.ok({ update_set: argv.name, parent: parentName }, { summary: `Parent of "${argv.name}" is now "${parentName}"${warn}` });
          }),
        })
        .command({
          command: 'create',
          describe: 'Create a new update set (auto-sets as current)',
          builder: (y) => y
            .option('name', { alias: 'n', type: 'string', describe: 'Update set name (verbatim; by default rendered from preferences.updatesets.nameTemplate)' })
            .option('tracker', { type: 'string', describe: 'Tracker id for the {{tracker}} template token' })
            .option('description', { type: 'string', describe: 'Description' })
            .option('scope', { type: 'string', describe: 'Switch to this application before creating (scope value, sys_id, or name)' })
            .epilogue(UPDATE_SET_SESSION_NOTE),
          handler: wrap(async (argv, app) => {
            // Render the configured name locally, before any SDK call. An
            // explicit --name is always used verbatim and never templated.
            let name = argv.name;
            if (name === undefined || name === '') {
              const { preferences } = resolveRuntimePreferences(argv, app.config);
              name = renderUpdateSetName({
                preferences,
                tracker: argv.tracker,
                // The current scope is only known locally when the caller
                // supplied it or a profile records it; never fetched here.
                scope: argv.scope || app.context?.scope || getActiveProfile(app.config)?.scope || '',
              });
            }
            let scopeSysID;
            if (argv.scope !== undefined) {
              if (!String(argv.scope).trim()) throw errUsage('Scope must not be empty');
              scopeSysID = unwrapSysId(await resolveScope(app.sdk, argv.scope));
            }
            // Read before the scope switch, which can change the capture set. It
            // only informs the result, so an unreadable picker does not block creation.
            const before = await readEffectiveUpdateSet(app.sdk).then(effective => previousUpdateSet(app, effective)).catch(() => null);
            if (scopeSysID) await setCurrentApplication(app.sdk, await requireCurrentUserSysId(app.sdk), scopeSysID);
            const record = await app.sdk.create('sys_update_set', {
              name,
              description: argv.description || name,
              state: 'in progress',
              ...(scopeSysID ? { application: scopeSysID } : {}),
            });

            // Auto-set as current update set
            const sysID = record?.sys_id?.value || record?.sys_id;
            let selectionNote = '';
            try {
              const userSysID = await requireCurrentUserSysId(app.sdk);
              await setCurrentUpdateSet(app.sdk, userSysID, sysID);
            } catch (error) {
              // Creation succeeded. Report partial success without hiding a
              // failed selection or inviting a duplicate create on retry.
              selectionNote = `; not selected as current: ${error.message}. Run jsn updatesets set "${name}"`;
            }

            const selected = !selectionNote;
            const previous = selected && before?.previous;
            // complete goes back to it, a Default set included; only another set is worth saying so for.
            const returns = previous && rememberPreviousSet(app, sysID, previous.sys_id);
            const back = previous && before.goBack;
            const previousNote = selected && back ? `${(returns ? completeReturnsNote : switchBackNote)(previous)} ` : '';
            const note = `${previousNote}${selected ? `${UPDATE_SET_SESSION_NOTE} ` : ''}${DATA_RECORDS_NOTE}`;
            app.ok(selected ? {
              ...record, ...(previous ? { previous_update_set: previous } : {}), ...(back ? { switch_back: switchBack(previous).cmd } : {}),
              note,
            } : { ...record, note }, {
              summary: `Created update set: ${name}${selectionNote}${previous ? ` (was "${previous.name}")` : ''}${selected ? `\n${UPDATE_SET_SESSION_NOTE}` : ''}\n${DATA_RECORDS_NOTE}`,
              breadcrumbs: [
                {
                  action: 'set',
                  cmd: `jsn updatesets set "${name}"`,
                  description: 'Switch to this update set',
                },
                {
                  action: 'complete',
                  cmd: `jsn updatesets complete "${name}" --notes "<what changed>"`,
                  description: 'Mark as complete when done',
                },
                ...(back ? [switchBack(previous)] : []),
              ],
            });
          }),
        })
        .command({
          command: 'complete [name]',
          describe: 'Complete a named or current update set with completion notes',
          unattendedFlags: argv => argv.notes === undefined && argv.notesFile === undefined ? [['--notes', '<what changed>']] : [],
          builder: (y) => y
            .usage('Usage: jsn updatesets complete [name] (--notes <text> | --notes-file <path>) [--yes] [options]')
            .positional('name', { type: 'string', describe: 'Unique update set name, defaults to the current set' })
            .option('notes', { type: 'string', describe: 'Completion notes, one bullet per line; a noninteractive run needs this or --notes-file (a terminal opens an editor without either)' })
            .option('notes-file', { type: 'string', describe: 'Read the notes from a file, or - for stdin; for several lines, write them there instead of quoting newlines' })
            .option('yes', confirmFlag('when someone wrote the set\'s Description'))
            .epilogue('The notes go below the set\'s Description. When someone wrote that Description, a noninteractive run confirms adding to it with --yes once your user approves; the one updatesets create copies from the name asks for nothing. For a named set, --expect-scope and --expect-update-set name that set and its application; it need not be current.\nExample: jsn updatesets complete "My set" --notes "Added the rate check" --expect-scope global --expect-update-set "My set"'),
          handler: wrap(async (argv, app) => {
            if (argv.notes !== undefined && argv.notesFile !== undefined) throw errUsage('Give --notes or --notes-file, not both. Nothing was completed.');
            let notes = argv.notes;
            if (argv.notesFile !== undefined) {
              if (argv.notesFile === '-' && process.stdin.isTTY) throw errUsage('--notes-file - reads piped or redirected input; pass a file path instead. Nothing was completed.');
              try { notes = fs.readFileSync(argv.notesFile === '-' ? 0 : argv.notesFile, 'utf8'); }
              catch (error) { throw errUsage(`--notes-file: cannot read ${argv.notesFile} (${error.code || error.message}). Nothing was completed.`); }
            }
            const current = await resolveCompletionTarget(app, argv.name);
            // The capture-context guard verified a named set by sys_id; complete only that set.
            const verified = app.mutationContext?.source === 'named_update_set' && app.mutationContext.update_set.sys_id;
            if (verified && verified !== current.sys_id) throw errUsage(`Update set "${current.name}" is now ${current.sys_id}, not ${verified}, the set the context check verified. Nothing was completed; check the set's name and rerun.`);
            const record = await fetchUpdateSetById(app, current.sys_id);
            if (!record) throw errUsage(`Update set not found or unreadable: ${current.sys_id}`);
            assertNotDefaultSet(record, current.name, 'complete');
            if (!Object.hasOwn(record, 'description')
              || (record.description && typeof record.description === 'object' && !Object.hasOwn(record.description, 'value'))) {
              throw errUsage(`Description is unreadable for update set "${current.name}" (${current.sys_id}); refusing to replace unknown text.`);
            }
            const existing = String(record.description && typeof record.description === 'object'
              ? record.description.value ?? '' : record.description ?? '');
            const interactive = !argv.json && !argv.get && (!argv.format || argv.format === FormatAuto)
              && app.output?.getFormat() === FormatAuto && canPrompt();
            // Only words a person wrote are worth asking about; the name jsn copied in is not.
            const asks = !isGeneratedDescription(getStringField(record, 'name'), existing) && !isConfirmed(argv) && getActiveProfile(app.config)?.skip_confirmations !== true;
            let description;
            try {
              if (notes === undefined) {
                const rerun = commandWith(argv, ['--notes', '<what changed>', ...(asks ? ['--yes'] : [])], { keepForce: true });
                if (!interactive) throw errUsageHint('Provide nonempty completion notes with --notes or --notes-file in noninteractive mode', `Rerun with the notes${asks && !process.env.JSN_MCP_PIN ? ', and --yes once your user approves adding them to this Description' : ''}${rerun && `:\n  ${rerun}`}${asks ? `\nExisting Description:\n${existing}` : ''}`);
                notes = await editor({ message: `Completion notes for "${current.name}". Write concise bullets, one per line` });
              }
              const bullets = String(notes).split(/\r?\n/)
                .map(line => line.trim().replace(/^[-*•]\s*/, '').trim()).filter(Boolean)
                .map(line => `- ${line}`).join('\n');
              if (!bullets) throw errUsage('Provide nonempty completion notes with --notes or --notes-file');
              description = existing ? `${existing}\n\n${bullets}` : bullets;
              if (asks) {
                // Appending keeps the existing text, so the approval is for a state change, not a destructive one.
                const question = `Append notes and complete "${current.name}"? The existing Description is kept and the notes are added below it.\nExisting Description:\n${existing}\n\nNew notes:\n${bullets}`;
                // The rerun repeats the invocation as given: the notes source and the --expect-* flags the context check needs.
                if (!interactive) throw errConfirmationRequired(question, buildRerunCommand(argv), { destructive: false });
                if (!await confirm({ message: question, default: false })) return;
              }
            } catch (error) {
              if (['ExitPromptError', 'AbortPromptError'].includes(error.name)) return;
              throw error;
            }
            const data = { state: 'complete', description };
            const selected = await stillCurrent(app, current.sys_id);
            try {
              await app.sdk.update('sys_update_set', current.sys_id, data);
            } catch (error) {
              throw errAPI(error.status || 0, `Could not complete update set "${current.name}" (${current.sys_id}): ${error.message}. Check the record before retrying.`);
            }
            const mismatches = await verifyWriteBack(app, 'sys_update_set', current.sys_id, data);
            if (mismatches.length) {
              throw errAPI(200, `Could not verify completion of update set "${current.name}" (${current.sys_id}): ${mismatches.map(item => item.field).join(', ')} did not persist or could not be read. The write may have partially succeeded; inspect the set before retrying.`);
            }
            const left = selected ? await leaveCompletedSet(app, current) : {};
            app.ok({ update_set: current.name, sys_id: current.sys_id, state: 'complete', description, ...left }, { summary: `Update set marked complete: ${current.name}${left.note ? `\n${left.note}` : ''}` });
          }),
        })
        .command({
          command: 'ignore',
          describe: 'Ignore the current update set (won\'t be installed)',
          handler: wrap(async (argv, app) => {
            const userSysID = await requireCurrentUserSysId(app.sdk);
            const current = await getCurrentUpdateSet(app.sdk, userSysID);
            if (!current?.sys_id) {
              throw errUsage('No current update set. Set one first:\n  jsn updatesets set');
            }
            const record = await fetchUpdateSetById(app, current.sys_id);
            if (!record) throw errUsage(`Update set not found or unreadable: ${current.sys_id}`);
            assertNotDefaultSet(record, current.name, 'ignore');
            const data = { state: 'ignore' };
            try {
              await app.sdk.update('sys_update_set', current.sys_id, data);
            } catch (error) {
              throw errAPI(error.status || 0, `Could not ignore update set "${current.name}" (${current.sys_id}): ${error.message}. Check the record before retrying.`);
            }
            const mismatches = await verifyWriteBack(app, 'sys_update_set', current.sys_id, data);
            if (mismatches.length) {
              throw errAPI(200, `Could not verify that update set "${current.name}" (${current.sys_id}) is ignored: ${mismatches.map(item => item.field).join(', ')} did not persist or could not be read. Inspect the set before retrying.`);
            }
            app.ok({ update_set: current.name, sys_id: current.sys_id, state: 'ignore' }, { summary: `Update set ignored: ${current.name}` });
          }),
        })

    },
    handler: (argv) => {
      if (!argv._[1]) {
        console.log('Manage ServiceNow update sets.\n');
        console.log('Commands:');
        console.log('  list           List update sets (shows scope)');
        console.log('  show <name>    Show an update set (type counts + risky items)');
        console.log('  export <name>  Export an update set to XML (stdout or --out)');
        console.log('  import <file>  Load retrieved XML (--dry-run inspects locally; --yes confirms)');
        console.log('  sources        List configured remote instances (no credentials shown)');
        console.log('  retrieve <set> Load a completed set from a configured remote instance (--source; --yes confirms)');
        console.log('  preview <set>  Platform preview of a loaded retrieved set; reports problems (--yes confirms)');
        console.log('  problems <set> List preview problems (read-only; never resolves them)');
        console.log('  resolve <set> [problem] Skip or accept one preview problem (--skip or --accept; previews until --yes)');
        console.log('  commit <set>   Commit a previewed retrieved set after problems are resolved (--yes confirms)');
        console.log('  commit --ordered <set> <set>...  Commit several sets in the given order');
        console.log('  reopen <name>  Explicitly return a closed set to in progress');
        console.log('  move           Move customer updates to another set (--from, --to or --to-default)');
        console.log('  current        Show the current scope and update set (read-only)');
        console.log('  set  [name]    Set the current update set (picker when run bare)');
        console.log('  create         Create a new update set (auto-sets as current)');
        console.log('  complete [name] Complete a named or current set (--notes or --notes-file; --yes when someone wrote its Description)');
        console.log('  ignore         Ignore the current update set');
        console.log('  parent <name>  Set the parent of an update set');
        console.log('\nRun "jsn updatesets <command> --help" for details.');
        console.log('\nTip: Create an update set first:');
        console.log('  jsn updatesets create --name "My Feature"');
        console.log('  # → Auto-set as current, then configuration changes are captured (data records are not).');
      }
    },
  };
}
