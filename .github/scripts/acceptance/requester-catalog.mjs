// Explicitly opt-in live end-to-end check for issue #1044.
//
// This is deliberately separate from the pinned acceptance producer: the pinned
// files are historical bytes and must not be rewritten. The harness drives the
// candidate CLI as the requester (a separately authenticated profile, or an
// actor through a coordinator profile's isolated --impersonate session),
// inspects a requestable item, previews an order, submits exactly once, then
// uses a privileged read-only verifier profile for role evidence and persisted
// answer reads.
//
// No target, host, credential or fixture is hardcoded. Missing inputs or an
// unverifiable identity/role source stop as `blocked`; a non-passing result
// never claims coverage. The journal is written before the POST so an
// interrupted or unverified run is never blindly replayed. This harness does
// not delete records: the exact retained request/RITM IDs are always reported.
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ID = /^[a-f0-9]{32}$/i;
const OBJECT = value => value && typeof value === 'object' && !Array.isArray(value);
const CURRENT_USER_ENDPOINT = '/api/now/table/sys_user?sysparm_query=user_name%3Djavascript%3Ags.getUserName()&sysparm_fields=sys_id,user_name&sysparm_limit=1';

function cliDefault() {
  return fileURLToPath(new URL('../../../cli/bin/jsn.js', import.meta.url));
}

function envString(env, name) {
  const value = env[name];
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : '';
}

function sanitize(message, limit = 500) {
  return String(message || '').replace(/\s+/g, ' ').trim().slice(0, limit);
}

export function executeCli(cliPath, args, { env = process.env, cwd, timeoutMs = 120000 } = {}) {
  return new Promise(resolve => {
    const child = spawn(process.execPath, [cliPath, ...args], { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = '', settled = false;
    const finish = value => { if (settled) return; settled = true; clearTimeout(timer); resolve(value); };
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      finish({ status: null, signal: 'timeout', stdout, stderr, timedOut: true });
    }, timeoutMs);
    child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
    child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
    child.on('error', error => finish({ status: null, signal: 'error', stdout, stderr: `${stderr}${error.message}`, error }));
    child.on('close', status => finish({ status, signal: null, stdout, stderr }));
  });
}

export function readEnvironment(env = process.env, { cwd = process.cwd() } = {}) {
  const profile = envString(env, 'JSN_ACCEPTANCE_REQUESTER_PROFILE');
  const actor = envString(env, 'JSN_ACCEPTANCE_REQUESTER_ACTOR');
  const verifierProfile = envString(env, 'JSN_ACCEPTANCE_VERIFIER_PROFILE');
  const item = envString(env, 'JSN_ACCEPTANCE_REQUESTER_ITEM');
  const variablesFile = envString(env, 'JSN_ACCEPTANCE_REQUESTER_VARIABLES_FILE');
  const cliPath = envString(env, 'JSN_ACCEPTANCE_CLI') || cliDefault();
  const instance = envString(env, 'JSN_ACCEPTANCE_INSTANCE');
  const requestedFor = envString(env, 'JSN_ACCEPTANCE_REQUESTER_FOR');
  const quantity = envString(env, 'JSN_ACCEPTANCE_REQUESTER_QUANTITY') || '1';
  const journal = envString(env, 'JSN_ACCEPTANCE_REQUESTER_JOURNAL') || path.join(cwd, 'requester-catalog-journal.jsonl');
  const missing = [];

  if (!profile) missing.push('JSN_ACCEPTANCE_REQUESTER_PROFILE (requester or coordinator profile name)');
  if (!item) missing.push('JSN_ACCEPTANCE_REQUESTER_ITEM (catalog item name or sys_id)');
  if (!variablesFile) missing.push('JSN_ACCEPTANCE_REQUESTER_VARIABLES_FILE (JSON object of answers)');
  if (!fs.existsSync(cliPath)) missing.push(`candidate CLI not found at ${cliPath}`);
  if (!Number.isInteger(Number(quantity)) || Number(quantity) < 1 || Number(quantity) > 1000) missing.push('JSN_ACCEPTANCE_REQUESTER_QUANTITY must be an integer from 1 to 1000');

  let variables = null;
  if (variablesFile) {
    if (!fs.existsSync(variablesFile)) missing.push(`variables file not found: ${variablesFile}`);
    else {
      try {
        variables = JSON.parse(fs.readFileSync(variablesFile, 'utf8'));
        if (!OBJECT(variables)) missing.push('variables file must contain a JSON object');
      } catch (error) {
        missing.push(`variables file is not JSON: ${sanitize(error.message, 120)}`);
      }
    }
  }

  return {
    profile, actor, verifierProfile, item, variablesFile, variables, cliPath, instance, requestedFor,
    quantity: Number(quantity), journal,
    allowWrites: env.JSN_ACCEPTANCE_REQUESTER_ALLOW_WRITES === '1',
    timeoutMs: Number(env.JSN_ACCEPTANCE_REQUESTER_TIMEOUT_MS) || 120000,
    missing,
  };
}

function appendJournal(journal, event) {
  fs.mkdirSync(path.dirname(journal), { recursive: true });
  fs.appendFileSync(journal, JSON.stringify(event) + '\n', { mode: 0o600 });
}

/**
 * True when a prior POST started but no outcome proved it absent. Only a
 * confirmed `submitted` or a definitively rejected request (no order identity)
 * clears an attempt; timeout, malformed/unknown responses and post-submit
 * verification failures stay pending so a second run cannot duplicate an order.
 */
export function findUncertainSubmission(journal, key) {
  if (!fs.existsSync(journal)) return null;
  const completed = new Set();
  const started = [];
  const byAttempt = new Map();
  for (const line of fs.readFileSync(journal, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    let event;
    try { event = JSON.parse(line); } catch { return { key, reason: 'journal is malformed' }; }
    if (event.key !== key) continue;
    if (event.attempt) byAttempt.set(event.attempt, event);
    if (event.event === 'submission_started') started.push(event.attempt);
    if (event.event === 'submitted' || event.event === 'submission_rejected') completed.add(event.attempt);
  }
  const pending = started.filter(attempt => !completed.has(attempt));
  if (!pending.length) return null;
  const attempt = pending.at(-1);
  const latest = byAttempt.get(attempt) || {};
  return { key, attempt, reason: 'a prior submission did not record a verifiable outcome',
    ...(latest.request_id ? { request_id: latest.request_id } : {}),
    ...(Array.isArray(latest.requested_items) ? { requested_items: latest.requested_items } : {}) };
}

function parseEnvelope(result, label) {
  let raw = null;
  try { raw = JSON.parse(result?.stdout || ''); } catch { raw = null; }
  if (result?.timedOut) return { error: `${label} timed out`, timedOut: true, raw };
  if (result?.status !== 0) {
    return { error: `${label} exited ${result?.status ?? result?.signal}: ${sanitize(result?.stderr || result?.stdout)}`, raw };
  }
  if (!raw) return { error: `${label} did not print a JSON envelope`, raw };
  if (raw.ok !== true) return { error: `${label} failed: ${sanitize(raw.error || raw.code || 'not ok')}`, raw };
  return { data: raw.data, raw };
}

/** A 4xx error envelope with no order identity means the POST was not placed. */
function definitelyRejected(parsed) {
  if (!parsed?.raw || parsed.raw.ok === true) return false;
  const status = Number(parsed.raw.status);
  if (!(status >= 400 && status < 500)) return false;
  if ([408, 409, 425, 429].includes(status)) return false;
  return !parsed.raw.data?.request_id && !parsed.data?.request_id;
}

function valueOf(field) {
  if (field === undefined || field === null) return '';
  if (typeof field === 'object' && !Array.isArray(field)) return field.value ?? field.display_value ?? '';
  return field;
}

function displayOf(field) {
  if (field === undefined || field === null) return '';
  if (typeof field === 'object' && !Array.isArray(field)) return field.display_value ?? field.value ?? '';
  return field;
}

function answered(value) {
  if (value === undefined || value === null) return false;
  if (typeof value === 'string') return value.trim() !== '';
  if (Array.isArray(value)) return value.length > 0;
  return true;
}

function choiceValue(def, value) {
  if (!Array.isArray(def?.choices) || typeof value !== 'string' || Array.isArray(value)) return null;
  return def.choices.some(choice => String(choice.value) === value) ? true : false;
}

function expectedAnswers(definition, supplied) {
  const accepted = new Map();
  for (const [name, value] of Object.entries(supplied)) {
    if (!answered(value) && typeof value !== 'boolean') continue;
    const def = definition.get(name);
    const values = new Set([String(value)]);
    // Only the label of the supplied choice is accepted. The item's current
    // display value can be the old default and must never verify a new answer.
    if (def && Array.isArray(def.choices)) {
      for (const choice of def.choices) if (String(choice.value) === String(value) && choice.label) values.add(String(choice.label));
    }
    if (typeof value === 'boolean') {
      for (const alias of value ? ['true', '1', 'yes'] : ['false', '0', 'no']) values.add(alias);
    }
    accepted.set(name, values);
  }
  return accepted;
}

function persistedAnswers(record) {
  const rows = [];
  for (const entry of Array.isArray(record?._variables) ? record._variables : []) {
    if (!OBJECT(entry)) continue;
    rows.push({ question: String(entry.question ?? ''), value: String(entry.value ?? '') });
  }
  return rows;
}

function retainedIds(requestId, requestNumber, requested) {
  if (!ID.test(requestId || '')) return [];
  return [
    ...(typeof requestNumber === 'string' && requestNumber ? [{ table: 'sc_request', sys_id: requestId, number: requestNumber }] : [{ table: 'sc_request', sys_id: requestId }]),
    ...requested.filter(item => OBJECT(item) && ID.test(item.sys_id || ''))
      .map(item => ({ table: 'sc_req_item', sys_id: item.sys_id, ...(item.number ? { number: item.number } : {}) })),
  ];
}

function expectedFor(input, currentUser) {
  return input.requestedFor || currentUser.sys_id;
}

async function verifyOrder({ readCall, input, order, inspection }) {
  const requestId = order.request_id;
  const requestNumber = order.request_number;
  const requested = Array.isArray(order.requested_items) ? order.requested_items.filter(item => OBJECT(item) && ID.test(item.sys_id || '')) : [];
  if (!ID.test(requestId || '') || typeof requestNumber !== 'string' || !requestNumber.trim()) {
    return { error: 'order did not confirm a request identity; inspect for a placed request before retrying' };
  }
  if (!requested.length) return { error: 'order did not return a requested item (RITM) to verify' };

  const requestRead = parseEnvelope(await readCall(['records', 'get', '--table', 'sc_request', '--sys-id', requestId, '--json']), 'request readback');
  if (requestRead.error) return { error: requestRead.error, request_id: requestId, requested_items: requested };
  if (valueOf(requestRead.data?.sys_id) !== requestId) return { error: 'request readback returned another record', request_id: requestId };
  if (String(requestRead.data?.number ?? '') !== requestNumber) return { error: 'request readback number does not match the submitted order', request_id: requestId, request_number: requestNumber };

  const definitions = new Map((inspection.variables || []).map(variable => [variable.name, variable]));
  const expected = expectedAnswers(definitions, input.variables);
  const verified = [];
  const observed = [];

  for (const ritm of requested) {
    if (typeof ritm.number !== 'string' || !ritm.number.trim()) return { error: 'requested item readback has no number', request_id: requestId, requested_items: requested };
    const read = parseEnvelope(await readCall(['requests', 'show', ritm.number, '--json']), `requested item ${ritm.number} readback`);
    if (read.error) return { error: read.error, request_id: requestId, requested_items: requested };
    if (valueOf(read.data?.sys_id) !== ritm.sys_id) return { error: `requested item ${ritm.number} readback returned another record`, request_id: requestId, requested_items: requested };
    const rows = persistedAnswers(read.data);
    if (!rows.length) return { error: `requested item ${ritm.number} readback exposed no persisted answers`, request_id: requestId, requested_items: requested };
    observed.push({ sys_id: ritm.sys_id, number: ritm.number, requested_for: valueOf(read.data?.requested_for) || null, answer_count: rows.length });

    for (const [name, values] of expected) {
      const def = definitions.get(name);
      const label = def?.label || name;
      const normal = typeof input.variables[name] === 'boolean'
        ? new Set([...values].map(value => value.toLowerCase())) : new Set();
      const match = rows.find(row => row.question === label && (values.has(row.value) || normal.has(row.value.toLowerCase())));
      if (match) verified.push(name);
      else return { error: `persisted answer for ${name} did not match ${[...values].join('/')}`, request_id: requestId, requested_items: requested };
    }
  }

  if (input.requestedFor && observed.some(item => item.requested_for !== input.requestedFor)) {
    return { error: 'requested-for identity did not persist as requested', request_id: requestId, requested_items: requested, requested_for: input.requestedFor };
  }
  if (!input.requestedFor && observed.some(item => !item.requested_for)) {
    return { error: 'requested-for identity was not readable for verification', request_id: requestId, requested_items: requested };
  }
  return { request_id: requestId, request_number: requestNumber, requested_items: requested, observed,
    answers_verified: [...new Set(verified)] };
}

function currentUserFrom(data) {
  const rows = Array.isArray(data?.result) ? data.result : Array.isArray(data) ? data : [];
  const user = rows.find(row => OBJECT(row) && (row.user_name || row.sys_id));
  if (!user) return null;
  return { sys_id: valueOf(user.sys_id), user_name: valueOf(user.user_name) };
}

function profilesFromAuthStatus(data) {
  const list = Array.isArray(data?.profiles) ? data.profiles : [];
  const map = new Map();
  for (const profile of list) if (OBJECT(profile) && typeof profile.name === 'string' && typeof profile.instance === 'string') map.set(profile.name, profile.instance);
  return map;
}

function sameOrigin(a, b) {
  try { return new URL(a).origin === new URL(b).origin; } catch { return false; }
}

function roleNames(role) {
  return [valueOf(role), displayOf(role)].map(name => String(name || '').toLowerCase()).filter(Boolean);
}

function roleRows(parsed, label) {
  if (parsed.error) return { error: parsed.error };
  if (!Array.isArray(parsed.data?.records)) return { error: `${label} did not return a record list` };
  const pagination = parsed.data.pagination;
  if (!OBJECT(pagination) || typeof pagination.hasMore !== 'boolean' || !Number.isInteger(Number(pagination.total))) {
    return { error: `${label} did not prove a complete count` };
  }
  if (pagination.hasMore || Number(pagination.total) !== parsed.data.records.length) {
    return { error: `${label} was incomplete` };
  }
  return { rows: parsed.data.records };
}

async function roleEvidence(readCall, target) {
  const verifier = parseEnvelope(await readCall(['rest', CURRENT_USER_ENDPOINT, '--method', 'GET']), 'verifier identity read');
  if (verifier.error) return { error: verifier.error };
  const verifierId = currentUserFrom(verifier.data)?.sys_id;
  if (!ID.test(verifierId || '')) return { error: 'verifier identity has no sys_id' };

  const verifierAdmin = roleRows(parseEnvelope(await readCall(['records', 'list', '--table', 'sys_user_has_role',
    '--query', `user=${verifierId}^role.name=admin`, '--columns', 'sys_id,user,role', '--display-values', 'both', '--limit', '200']), 'verifier admin membership'), 'verifier admin membership');
  if (verifierAdmin.error) return { error: verifierAdmin.error };
  if (!verifierAdmin.rows.some(row => valueOf(row.user) === verifierId && roleNames(row.role).includes('admin'))) {
    return { error: 'verifier profile has no admin membership evidence' };
  }

  const targetRows = roleRows(parseEnvelope(await readCall(['records', 'list', '--table', 'sys_user_has_role',
    '--query', `user=${target.sys_id}`, '--columns', 'sys_id,user,role', '--display-values', 'both', '--limit', '1000']), 'requester role list'), 'requester role list');
  if (targetRows.error) return { error: targetRows.error };
  const roles = [...new Set(targetRows.rows.flatMap(row => roleNames(row.role)).filter(Boolean))];
  return { roles, isAdmin: roles.includes('admin') };
}

/**
 * Run the opt-in requester scenario. `run` is injectable so the offline contract
 * tests never contact an instance.
 */
export async function runRequesterCatalog({ env = process.env, cwd = process.cwd(), run = executeCli, now = () => new Date().toISOString() } = {}) {
  const input = readEnvironment(env, { cwd });
  if (input.missing.length) return { status: 'blocked', stage: 'prerequisites', missing: input.missing };

  const base = ['--profile', input.profile, ...(input.instance ? ['--instance', input.instance] : [])];
  const actorArgs = input.actor ? ['--impersonate', input.actor] : [];
  const call = args => run(input.cliPath, [...args, ...base, ...actorArgs, '--json'], { env, cwd, timeoutMs: input.timeoutMs });
  const verifierCall = args => run(input.cliPath, [...args, '--profile', input.verifierProfile, ...(input.instance ? ['--instance', input.instance] : []), '--json'], { env, cwd, timeoutMs: input.timeoutMs });

  // 1. Inspect through the requester API. Definition fallback is not acceptable
  // here: the run must prove requester-accessible variable information.
  const inspection = parseEnvelope(await call(['catalogitems', 'show', input.item]), 'catalog item inspection');
  if (inspection.error) return { status: 'failed', stage: 'inspect', error: inspection.error };
  const data = inspection.data;
  if (data?.variables_source !== 'catalog_api') {
    return { status: 'failed', stage: 'inspect', error: 'catalog item inspection did not use the requester catalog API' };
  }
  if (data?.variables_reported !== true || !Array.isArray(data?.variables)) {
    return { status: 'failed', stage: 'inspect', error: 'catalog item inspection did not report a readable question list' };
  }
  if (!ID.test(data.sys_id || '')) return { status: 'failed', stage: 'inspect', error: 'catalog item inspection returned no sys_id' };

  const definitions = new Map(data.variables.map(variable => [variable.name, variable]));
  const missingAnswers = (Array.isArray(data.required_variables) ? data.required_variables : [])
    .filter(name => !answered(input.variables?.[name]) && !answered(definitions.get(name)?.default_value));
  if (missingAnswers.length) {
    return { status: 'blocked', stage: 'answers', item: { sys_id: data.sys_id, name: data.name }, missing_answers: missingAnswers,
      required_variables: data.required_variables };
  }
  for (const [name, value] of Object.entries(input.variables || {})) {
    const validity = choiceValue(definitions.get(name), value);
    if (validity === false) {
      return { status: 'blocked', stage: 'answers', item: { sys_id: data.sys_id, name: data.name },
        invalid_choices: [{ name, value: String(value), allowed: definitions.get(name).choices.map(choice => choice.value) }] };
    }
  }

  // 2. Preview is read-only and must never submit.
  const preview = parseEnvelope(await call(['catalogitems', 'order', data.sys_id, '--variables-file', input.variablesFile, '--dry-run']), 'catalog order preview');
  if (preview.error) return { status: 'failed', stage: 'preview', item: { sys_id: data.sys_id, name: data.name }, error: preview.error };
  if (preview.data?.submitted !== false) return { status: 'failed', stage: 'preview', item: { sys_id: data.sys_id, name: data.name }, error: 'order preview did not report submitted=false' };

  if (!input.allowWrites) {
    return { status: 'blocked', stage: 'preview', reason: 'writes are not explicitly enabled; set JSN_ACCEPTANCE_REQUESTER_ALLOW_WRITES=1 to submit', item: { sys_id: data.sys_id, name: data.name } };
  }
  if (!input.verifierProfile) {
    return { status: 'blocked', stage: 'prerequisites', missing: ['JSN_ACCEPTANCE_VERIFIER_PROFILE (read-only role evidence and persisted-answer verifier)'] };
  }

  // 3. Bind the verifier to the same instance. Same profile is trivially bound;
  // different profiles are compared from local profile metadata only.
  if (input.verifierProfile !== input.profile) {
    const local = parseEnvelope(await run(input.cliPath, ['auth', 'status', '--local', '--json'], { env, cwd, timeoutMs: input.timeoutMs }), 'local profile identity read');
    if (local.error) return { status: 'blocked', stage: 'identity', reason: 'verifier instance binding could not be read', error: local.error };
    const instances = profilesFromAuthStatus(local.data);
    const requesterTarget = input.instance || instances.get(input.profile);
    const verifierTarget = input.instance || instances.get(input.verifierProfile);
    if (!requesterTarget || !verifierTarget || !sameOrigin(requesterTarget, verifierTarget)) {
      return { status: 'blocked', stage: 'identity', reason: 'verifier profile is not bound to the requester instance' };
    }
  }

  // 4. Read the effective current user before any write. With --impersonate this
  // is the only read that proves the actor, not the coordinator, is effective.
  const current = parseEnvelope(await call(['rest', CURRENT_USER_ENDPOINT, '--method', 'GET',
    ...(input.actor ? ['--impersonate-writes'] : [])]), 'requester current-user read');
  if (current.error) return { status: 'blocked', stage: 'identity', reason: 'effective requester identity could not be read', error: current.error };
  const currentUser = currentUserFrom(current.data);
  if (!currentUser?.sys_id || !currentUser.user_name) return { status: 'blocked', stage: 'identity', reason: 'effective requester identity was incomplete' };
  if (input.actor && currentUser.user_name.toLowerCase() !== input.actor.toLowerCase()) {
    return { status: 'blocked', stage: 'identity', reason: `effective identity ${currentUser.user_name} does not match actor ${input.actor}` };
  }

  // 5. Prove the ordering identity is not admin from complete role evidence read
  // by a verifier that itself has admin membership. An unreadable or partial
  // source blocks; a username never proves non-admin on its own.
  const role = await roleEvidence(verifierCall, currentUser);
  if (role.error) return { status: 'blocked', stage: 'role', reason: 'requester role evidence is unavailable', error: role.error };
  if (role.isAdmin) return { status: 'blocked', stage: 'role', reason: 'requester identity has the admin role' };

  // 6. Journal before the only write, and refuse to replay an uncertain one.
  const expectedUser = expectedFor(input, currentUser);
  const key = `${input.profile}|${input.actor}|${input.instance}|${data.sys_id}`;
  const uncertain = findUncertainSubmission(input.journal, key);
  if (uncertain) return { status: 'blocked', stage: 'journal', reason: uncertain.reason, uncertain,
    ...(uncertain.request_id ? { retained: retainedIds(uncertain.request_id, uncertain.request_number, uncertain.requested_items || []) } : {}),
    item: { sys_id: data.sys_id, name: data.name } };
  const attempt = `${Date.now()}-${process.pid}`;
  appendJournal(input.journal, {
    event: 'submission_started', attempt, key, at: now(), profile: input.profile, actor: input.actor || null,
    item: { sys_id: data.sys_id, name: data.name }, quantity: input.quantity,
    requested_for: expectedUser, variable_names: Object.keys(input.variables || {}),
  });

  const orderArgs = ['catalogitems', 'order', data.sys_id, '--variables-file', input.variablesFile,
    '--quantity', String(input.quantity), ...(input.requestedFor ? ['--requested-for', input.requestedFor] : []), '--force'];
  if (input.actor) orderArgs.push('--impersonate-writes');
  const order = parseEnvelope(await call(orderArgs), 'catalog order submission');
  if (order.error || order.data?.submitted !== true) {
    const rejected = definitelyRejected(order);
    const requestIds = retainedIds(order.raw?.data?.request_id || order.data?.request_id, order.raw?.data?.request_number, order.raw?.data?.requested_items || order.data?.requested_items || []);
    appendJournal(input.journal, {
      event: rejected ? 'submission_rejected' : 'submission_unverified', attempt, key, at: now(),
      error: sanitize(order.error || 'submitted was not true'),
      request_id: order.raw?.data?.request_id || order.data?.request_id || null,
      requested_items: order.raw?.data?.requested_items || order.data?.requested_items || [],
    });
    return { status: 'failed', stage: 'submit', item: { sys_id: data.sys_id, name: data.name },
      error: order.error || 'catalog order did not report submitted=true',
      ...(!rejected ? { submission_uncertain: true, do_not_retry: true } : {}),
      ...(requestIds.length ? { retained: requestIds } : {}) };
  }

  const verification = await verifyOrder({ readCall: verifierCall, input: { ...input, requestedFor: expectedUser }, order: order.data, inspection: data });
  if (verification.error) {
    appendJournal(input.journal, { event: 'submission_unverified', attempt, key, at: now(), error: sanitize(verification.error),
      request_id: order.data.request_id || null, requested_items: order.data.requested_items || [] });
    return { status: 'failed', stage: 'verify', item: { sys_id: data.sys_id, name: data.name }, ...verification,
      submission_unverified: true, do_not_retry: true,
      retained: retainedIds(order.data.request_id, order.data.request_number, order.data.requested_items) };
  }

  appendJournal(input.journal, { event: 'submitted', attempt, key, at: now(), request_id: verification.request_id,
    request_number: verification.request_number, requested_items: verification.requested_items, requested_for: expectedUser });

  return {
    status: 'passed', stage: 'verified',
    item: { sys_id: data.sys_id, name: data.name },
    variables_reported: data.variables.length,
    request: { sys_id: verification.request_id, number: verification.request_number },
    requested_items: verification.requested_items,
    requested_for: expectedUser,
    answers_verified: verification.answers_verified,
    retained: retainedIds(verification.request_id, verification.request_number, verification.requested_items),
  };
}

export function exitCodeFor(result) {
  if (result.status === 'passed') return 0;
  if (result.status === 'blocked') return 2;
  return 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const cwd = process.cwd();
  const result = await runRequesterCatalog({ env: process.env, cwd });
  const output = envString(process.env, 'JSN_ACCEPTANCE_REQUESTER_RESULT') || path.join(cwd, 'requester-catalog-result.json');
  fs.writeFileSync(output, JSON.stringify(result, null, 2) + '\n', { mode: 0o600 });
  console.log(`${result.status}: ${result.stage}`);
  process.exitCode = exitCodeFor(result);
}
