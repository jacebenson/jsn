// Intent comes from the task, never from the current provider preferences.
import { assertSafeExactMatch, getStringField } from './helpers.js';
import { errUsageHint } from './errors.js';
import { levenshtein } from './query-parse.js';
import { readEffectiveApplication, readEffectiveUpdateSet, refreshSharedSession } from './context.js';

export const CONTEXT_HINT = 'Supply --expect-scope and --expect-update-set from the task; when another scope or update set is selected, the write selects the named pair first and leaves it selected. --force never overrides missing or mismatched intent.';
const GLOBAL_APPLICATION = 'global';
const CONTEXT_READ_ATTEMPTS = 3;
const CONTEXT_READ_DELAY_MS = 100;
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

export function contextFailure(message, hint = CONTEXT_HINT) {
  return errUsageHint(message, hint);
}

/**
 * Prove Global from the live session when `apps.current_app` is absent.
 *
 * ServiceNow represents the Global application selection as the absence of the
 * preference row, so a missing row is only *evidence* of Global when a fresh
 * read of the session application picker says so. Anything else — a picker
 * reporting another application, or a picker that cannot be read — is reported
 * back as a `note` so the caller refuses instead of silently assuming Global
 * and capturing the write into the wrong application.
 */
async function globalFromSession(sdk) {
  try {
    const effective = await readEffectiveApplication(sdk);
    if (effective.sys_id === GLOBAL_APPLICATION) return { value: GLOBAL_APPLICATION };
    return { note: `\nThe session application picker reports ${effective.sys_id}, not Global, and no apps.current_app preference is persisted for this user — the selection cannot be treated as Global.` };
  } catch (error) {
    return { note: `\nThe session application picker could not be read (${error.message}), so Global cannot be confirmed.` };
  }
}

// Checks stay in order: a read sent early rejects when its own check awaits it, never before.
export function sendRead(read) {
  const sent = (async () => read())();
  sent.catch(() => {});
  return sent;
}

const raw = (record, key) => record?.[key]?.value ?? record?.[key];
// Failure path only: one bounded read of scope values, nearest by edit distance to the value or the name.
// An instance can hold more scopes than the page, so Global, which always exists, is always ranked.
async function nearestScope(sdk, identifier) {
  try {
    const wanted = identifier.toLowerCase();
    const rows = [{ scope: 'global', name: 'Global' }, ...await sdk.list('sys_scope', new URLSearchParams({
      sysparm_query: 'ORDERBYscope', sysparm_fields: 'scope,name', sysparm_limit: '1000', sysparm_display_value: 'false' }))];
    const [best] = rows.map(row => [raw(row, 'scope'), Math.min(...['scope', 'name'].map(key => levenshtein(wanted, String(raw(row, key) || '').toLowerCase())))])
      .filter(([scope]) => scope).sort((a, b) => a[1] - b[1]);
    return best && best[1] <= Math.max(2, Math.floor(wanted.length / 3)) ? best[0] : '';
  } catch { return ''; }
}

/** `scope` is the intended scope's record, sent or read: a set name several applications use, as every one has a Default, means the one in that scope. */
export async function exactContextRecord(sdk, table, field, identifier, { onMissing, scope } = {}) {
  if (typeof identifier !== 'string' || !identifier.trim()) throw contextFailure(`Missing intended ${table} identifier.`);
  assertSafeExactMatch(identifier);
  // The canonical Global record's sys_id is the literal 'global'. Matched by value it can tie with
  // a custom application that also reports scope=global, so any casing of Global is read by sys_id.
  const isGlobal = table === 'sys_scope' ? identifier.toLowerCase() === 'global' : identifier === 'global';
  const byId = /^[a-f0-9]{32}$/i.test(identifier) || isGlobal;
  const params = new URLSearchParams({
    sysparm_query: `${byId ? 'sys_id' : field}=${isGlobal ? 'global' : identifier}${!byId && table === 'sys_scope' ? `^ORname=${identifier}` : ''}`,
    sysparm_limit: '2', sysparm_display_value: 'all',
  });
  let records, refreshed = false;
  for (let attempt = 1; attempt <= CONTEXT_READ_ATTEMPTS; attempt++) {
    records = await sdk.list(table, params);
    const unreadable = !records.length || (records.length === 1 && !raw(records[0], 'sys_id'));
    if (!unreadable || attempt === CONTEXT_READ_ATTEMPTS) break;
    if (!refreshed) {
      refreshed = await refreshSharedSession(sdk);
      // Without a cache-restored session to abandon, an empty exact read is
      // settled and must stay a single read (unknown-table errors).
      if (!refreshed) break;
    } else break;
    await wait(CONTEXT_READ_DELAY_MS);
  }
  if (!records.length && onMissing) throw onMissing();
  if (!records.length && table === 'sys_scope') {
    const near = await nearestScope(sdk, identifier);
    throw contextFailure(`"${identifier}" matches no readable scope on this instance${near ? `; did you mean "${near}"?` : '.'}`, `Pass the scope value or name from jsn scopes list. ${CONTEXT_HINT}`);
  }
  if (!records.length) throw contextFailure(`No readable ${table} matches "${identifier}" on this instance.`);
  const owner = records.length > 1 && await scope;
  if (owner) {
    params.set('sysparm_query', `${field}=${identifier}^application=${raw(owner, 'sys_id')}`);
    records = await sdk.list(table, params);
    if (!records.length) throw contextFailure(`"${identifier}" names update sets of other applications, and none of ${raw(owner, 'scope')}.`);
  }
  if (records.length > 1) throw contextFailure(`"${identifier}" matches more than one ${table}${owner ? ` in ${raw(owner, 'scope')}` : ''}: ${records.map(row => `${raw(row, 'sys_id')} (${getStringField(row, 'name') || 'unnamed'})`).join(', ')}. Pass the sys_id instead.`);
  if (!raw(records[0], 'sys_id')) throw contextFailure(`Intended ${table} "${identifier}" came back without a sys_id, so it is unreadable.`);
  return records[0];
}

export async function readWriteContext(sdk) {
  // Concurrent commands reuse one cached UI session; a transiently unreadable
  // read abandons that session once for this process. Both preference readers
  // share the same refresh so they never open two sessions at once.
  let refreshPromise = null;
  const refreshSession = () => {
    if (!refreshPromise) refreshPromise = refreshSharedSession(sdk);
    return refreshPromise;
  };
  // Sent before the user's sys_id is known, so each row is matched to it below.
  const preferenceRead = key => () => sdk.list('sys_user_preference', new URLSearchParams({
    sysparm_query: `user=javascript:gs.getUserID()^name=${key}`, sysparm_limit: '2', sysparm_fields: 'value,user',
  }));
  let users, sentScope, sentSet;
  for (let attempt = 1; attempt <= CONTEXT_READ_ATTEMPTS; attempt++) {
    const sentUsers = sendRead(() => sdk.list('sys_user', new URLSearchParams({
      sysparm_query: 'user_name=javascript:gs.getUserName()', sysparm_limit: '2',
      sysparm_fields: 'sys_id,user_name,name', sysparm_display_value: 'all',
    })));
    sentScope = sendRead(preferenceRead('apps.current_app'));
    sentSet = sendRead(preferenceRead('sys_update_set'));
    users = await sentUsers;
    if (users.length === 1 && raw(users[0], 'sys_id') && getStringField(users[0], 'user_name')) break;
    if (attempt === CONTEXT_READ_ATTEMPTS) throw contextFailure('Current user is unknown.');
    await refreshSession();
    await wait(CONTEXT_READ_DELAY_MS);
  }
  const user = { sys_id: raw(users[0], 'sys_id'), user_name: getStringField(users[0], 'user_name') };
  /**
   * Read one persisted capture-context preference.
   *
   * A missing row is not the same failure as an unreadable one. On a fresh
   * instance nobody has ever picked an update set, so there is genuinely
   * nothing to verify a customization write against — and the old message
   * ("Current sys_update_set preference is unknown") named an internal
   * preference key and pointed at --expect-* flags that cannot create a
   * selection. An agent following that hint retries the same dead end. Each
   * branch below says what is actually wrong and names the command that fixes
   * it.
   */
  async function preference({ sent, label, remediation, sessionTruth, sessionFallback, rereadEmpty }) {
    let rows;
    try {
      rows = await sent;
    } catch (error) {
      throw contextFailure(
        `Could not read the persisted ${label} for ${user.user_name}: ${error.message}`,
        `Confirm the instance is reachable and retry. Do not retry the write until the selection can be read.`,
      );
    }
    // An empty answer is the normal "no row" state, but concurrent commands on
    // the shared session can momentarily hide an existing row. Only the
    // documented Global fallback is accepted before re-reading; otherwise
    // abandon the shared session and re-read a bounded number of times before
    // treating absence as settled. A genuinely absent row still refuses with
    // the same message.
    if (rows.length === 0) {
      // Only the documented Global representation (absent row + session picker
      // reporting Global) may recover here; an unproven scope still fails.
      const fallback = sessionFallback ? await sessionFallback() : null;
      if (fallback?.value) return fallback.value;
      if (rereadEmpty) {
        for (let attempt = 2; attempt <= CONTEXT_READ_ATTEMPTS; attempt++) {
          await refreshSession();
          await wait(CONTEXT_READ_DELAY_MS);
          try {
            rows = await rereadEmpty();
          } catch (error) {
            throw contextFailure(
              `Could not read the persisted ${label} for ${user.user_name}: ${error.message}`,
              `Confirm the instance is reachable and retry. Do not retry the write until the selection can be read.`,
            );
          }
          if (rows.length) break;
        }
      }
      if (rows.length === 0) {
        throw contextFailure(
          `No ${label} is selected for ${user.user_name}, so there is no capture context to verify this write against.${fallback?.note || ''}${await sessionNote(sessionTruth)}`,
          `Select one first, then rerun the same command: ${remediation}. --expect-scope and --expect-update-set assert an existing selection; they cannot create one.`,
        );
      }
    }
    if (rows.length > 1) {
      throw contextFailure(
        `${rows.length} persisted ${label} preferences exist for ${user.user_name}, so the capture context is ambiguous.`,
        `Resolve the duplicate preferences for this user, then retry: ${remediation}`,
      );
    }
    if (raw(rows[0], 'user') !== user.sys_id) {
      throw contextFailure(
        `The saved ${label} does not belong to ${user.user_name}, or its user cannot be read, so it is not used.`,
        `Select one again, then rerun the same command: ${remediation}`,
      );
    }
    if (!raw(rows[0], 'value') || raw(rows[0], 'value') === '-') {
      throw contextFailure(
        `The ${label} for ${user.user_name} is saved but empty, so the capture context is unreadable.`,
        `Select one again, then rerun the same command: ${remediation}`,
      );
    }
    return raw(rows[0], 'value');
  }
  // Failure-path diagnostic only: the provider's session picker is a different
  // source from the persisted preference, and saying so stops an agent from
  // assuming a fresh session already has a set selected.
  async function sessionNote(readSession) {
    if (!readSession) return '';
    try {
      const effective = await readSession();
      if (!effective?.sys_id) return '';
      return `\nThe session picker reports "${effective.label || effective.name || effective.sys_id}" (${effective.sys_id}); that selection is not persisted for this user and is not used for a customization write.`;
    } catch {
      return '';
    }
  }
  const [scopeId, setId] = await Promise.all([
    preference({
      sent: sentScope, label: 'application scope', rereadEmpty: preferenceRead('apps.current_app'),
      remediation: 'jsn scopes set "<scope value or name>"',
      sessionFallback: () => globalFromSession(sdk),
    }),
    preference({
      sent: sentSet, label: 'update set', rereadEmpty: preferenceRead('sys_update_set'),
      remediation: 'jsn updatesets set "<update set name>"',
      sessionTruth: () => readEffectiveUpdateSet(sdk),
    }),
  ]);
  let scope, set, applicationId;
  for (let attempt = 1; attempt <= CONTEXT_READ_ATTEMPTS; attempt++) {
    [scope, set] = await Promise.all([sdk.get('sys_scope', scopeId), sdk.get('sys_update_set', setId)]);
    applicationId = raw(set, 'application');
    if (getStringField(scope || {}, 'scope') && getStringField(set || {}, 'name') && applicationId && getStringField(set || {}, 'state')) break;
    if (attempt === CONTEXT_READ_ATTEMPTS) throw contextFailure('Capture context is incomplete or unreadable.');
    await refreshSession();
    await wait(CONTEXT_READ_DELAY_MS);
  }
  return {
    user, scope: getStringField(scope, 'scope'), application_id: scopeId,
    update_set: { sys_id: setId, name: getStringField(set, 'name'), state: getStringField(set, 'state'), application_id: applicationId },
    source: 'fresh_preferences', domain: { verified: false, status: 'unverified', reason: 'X-Now-Domain is a request header, not proof of effective domain.' },
  };
}

export function assertMutationScope(context, value, label = 'Mutation target') {
  if (!context?.verified) return;
  const scope = value?.value ?? value;
  if (!scope || scope !== context.application_id) throw contextFailure(`${label} scope is unknown or differs from verified intended scope.`);
}

export async function assertMutationRecordScope(app, table, id) {
  if (!app.mutationContext?.verified) return;
  const record = await app.sdk.get(table, id);
  assertMutationScope(app.mutationContext, record?.sys_scope, 'Resolved target');
}

export function intendedContext(app, argv) {
  const saved = app.config.writeContext;
  if (saved !== undefined) {
    if (!saved || typeof saved !== 'object' || Array.isArray(saved)
      || !saved.profile || saved.profile !== app.session?.profileName
      || !saved.instance_url || saved.instance_url !== app.session?.instance) {
      throw contextFailure('Task-local write_context must bind the selected profile and exact instance_url.');
    }
  }
  return { scope: argv.expectScope ?? saved?.scope, update_set: argv.expectUpdateSet ?? saved?.update_set, domain: argv.expectDomain ?? saved?.domain };
}
