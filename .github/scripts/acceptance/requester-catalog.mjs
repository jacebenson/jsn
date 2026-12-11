// Explicitly opt-in live end-to-end check for issue #1044.
//
// This is deliberately separate from the pinned acceptance producer: the pinned
// files are historical bytes and must not be rewritten. The harness drives the
// candidate CLI as the requester profile, inspects a requestable item, previews
// an order, submits exactly once, then reads back the request, requested item,
// requested-for identity and persisted answers.
//
// No target, host, credential or fixture is hardcoded. Missing inputs or an
// unverifiable identity stop as `blocked`; a non-passing result never claims
// coverage. The journal is written before the POST so an interrupted run is not
// blindly replayed. Deletion is opt-in and limited to the IDs this run created.
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ID = /^[a-f0-9]{32}$/i;
const OBJECT = value => value && typeof value === 'object' && !Array.isArray(value);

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
    const timer = setTimeout(() => {
      if (settled) return;
      child.kill('SIGKILL');
      resolve({ status: null, signal: 'timeout', stdout, stderr, timedOut: true });
    }, timeoutMs);
    child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
    child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
    child.on('error', error => {
      if (settled) return;
      settled = true; clearTimeout(timer);
      resolve({ status: null, signal: 'error', stdout, stderr: `${stderr}${error.message}`, error });
    });
    child.on('close', status => {
      if (settled) return;
      settled = true; clearTimeout(timer);
      resolve({ status, signal: null, stdout, stderr });
    });
  });
}

export function readEnvironment(env = process.env, { cwd = process.cwd() } = {}) {
  const profile = envString(env, 'JSN_ACCEPTANCE_REQUESTER_PROFILE');
  const item = envString(env, 'JSN_ACCEPTANCE_REQUESTER_ITEM');
  const variablesFile = envString(env, 'JSN_ACCEPTANCE_REQUESTER_VARIABLES_FILE');
  const cliPath = envString(env, 'JSN_ACCEPTANCE_CLI') || cliDefault();
  const instance = envString(env, 'JSN_ACCEPTANCE_INSTANCE');
  const requestedFor = envString(env, 'JSN_ACCEPTANCE_REQUESTER_FOR');
  const quantity = envString(env, 'JSN_ACCEPTANCE_REQUESTER_QUANTITY') || '1';
  const journal = envString(env, 'JSN_ACCEPTANCE_REQUESTER_JOURNAL') || path.join(cwd, 'requester-catalog-journal.jsonl');
  const missing = [];

  if (!profile) missing.push('JSN_ACCEPTANCE_REQUESTER_PROFILE (requester profile name)');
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
    profile, item, variablesFile, variables, cliPath, instance, requestedFor,
    quantity: Number(quantity), journal,
    allowWrites: env.JSN_ACCEPTANCE_REQUESTER_ALLOW_WRITES === '1',
    cleanup: env.JSN_ACCEPTANCE_REQUESTER_CLEANUP === '1',
    timeoutMs: Number(env.JSN_ACCEPTANCE_REQUESTER_TIMEOUT_MS) || 120000,
    missing,
  };
}

function appendJournal(journal, event) {
  fs.mkdirSync(path.dirname(journal), { recursive: true });
  fs.appendFileSync(journal, JSON.stringify(event) + '\n', { mode: 0o600 });
}

/** True when a prior POST started but no outcome was journalled for that key. */
export function findUncertainSubmission(journal, key) {
  if (!fs.existsSync(journal)) return null;
  const completed = new Set();
  const started = [];
  for (const line of fs.readFileSync(journal, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    let event;
    try { event = JSON.parse(line); } catch { return { key, reason: 'journal is malformed' }; }
    if (event.key !== key) continue;
    if (event.event === 'submission_started') started.push(event.attempt);
    if (event.event === 'submitted' || event.event === 'submission_failed') completed.add(event.attempt);
  }
  const pending = started.filter(attempt => !completed.has(attempt));
  return pending.length ? { key, attempt: pending.at(-1), reason: 'a prior submission did not record an outcome' } : null;
}

function parseEnvelope(result, label) {
  if (result?.timedOut) return { error: `${label} timed out`, timedOut: true };
  if (result?.status !== 0) {
    return { error: `${label} exited ${result?.status ?? result?.signal}: ${sanitize(result?.stderr || result?.stdout)}` };
  }
  let envelope;
  try { envelope = JSON.parse(result.stdout); } catch { return { error: `${label} did not print a JSON envelope` }; }
  if (envelope?.ok !== true) return { error: `${label} failed: ${sanitize(envelope?.error || envelope?.code || 'not ok')}` };
  return { data: envelope.data };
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
    if (!answered(value)) continue;
    const def = definition.get(name);
    const values = new Set([String(value)]);
    if (def && Array.isArray(def.choices)) {
      for (const choice of def.choices) if (String(choice.value) === String(value) && choice.label) values.add(String(choice.label));
    }
    if (def?.display_value) values.add(String(def.display_value));
    if (typeof value === 'boolean') values.add(value ? 'true' : 'false');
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

async function verifyOrder({ call, input, order, inspection }) {
  const requestId = order.request_id;
  const requestNumber = order.request_number;
  const requested = Array.isArray(order.requested_items) ? order.requested_items.filter(item => OBJECT(item) && ID.test(item.sys_id || '')) : [];
  if (!ID.test(requestId || '') || typeof requestNumber !== 'string' || !requestNumber.trim()) {
    return { error: 'order did not confirm a request identity; inspect for a placed request before retrying' };
  }
  if (!requested.length) return { error: 'order did not return a requested item (RITM) to verify' };

  const requestRead = parseEnvelope(await call(['records', 'get', '--table', 'sc_request', '--sys-id', requestId, '--json']), 'request readback');
  if (requestRead.error) return { error: requestRead.error, request_id: requestId, requested_items: requested };
  if (valueOf(requestRead.data?.sys_id) !== requestId) return { error: 'request readback returned another record', request_id: requestId };
  if (String(requestRead.data?.number ?? '') !== requestNumber) return { error: 'request readback number does not match the submitted order', request_id: requestId, request_number: requestNumber };

  const definitions = new Map((inspection.variables || []).map(variable => [variable.name, variable]));
  const expected = expectedAnswers(definitions, input.variables);
  const verified = [];
  const notAsserted = [];
  const observed = [];

  for (const ritm of requested) {
    if (typeof ritm.number !== 'string' || !ritm.number.trim()) return { error: 'requested item readback has no number', request_id: requestId, requested_items: requested };
    const read = parseEnvelope(await call(['requests', 'show', ritm.number, '--json']), `requested item ${ritm.number} readback`);
    if (read.error) return { error: read.error, request_id: requestId, requested_items: requested };
    if (valueOf(read.data?.sys_id) !== ritm.sys_id) return { error: `requested item ${ritm.number} readback returned another record`, request_id: requestId, requested_items: requested };
    const rows = persistedAnswers(read.data);
    if (!rows.length) return { error: `requested item ${ritm.number} readback exposed no persisted answers`, request_id: requestId, requested_items: requested };
    observed.push({ sys_id: ritm.sys_id, number: ritm.number, requested_for: valueOf(read.data?.requested_for) || null, answer_count: rows.length });

    for (const [name, values] of expected) {
      const def = definitions.get(name);
      const label = def?.label || name;
      const match = rows.find(row => row.question === label && values.has(row.value));
      if (match) verified.push(name);
      else if (typeof input.variables[name] === 'boolean' && input.variables[name] === false) notAsserted.push(name);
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
    answers_verified: [...new Set(verified)], answers_not_asserted: [...new Set(notAsserted)] };
}

async function cleanupCreated({ call, requestId, requested }) {
  const deleted = [];
  const failed = [];
  for (const ritm of requested) {
    const result = parseEnvelope(await call(['records', 'delete', '--table', 'sc_req_item', '--sys-id', ritm.sys_id, '--yes', '--json']), `cleanup ${ritm.number}`);
    if (result.error) failed.push({ table: 'sc_req_item', sys_id: ritm.sys_id, number: ritm.number, error: result.error });
    else deleted.push({ table: 'sc_req_item', sys_id: ritm.sys_id, number: ritm.number });
  }
  const requestDelete = parseEnvelope(await call(['records', 'delete', '--table', 'sc_request', '--sys-id', requestId, '--yes', '--json']), 'cleanup request');
  if (requestDelete.error) failed.push({ table: 'sc_request', sys_id: requestId, error: requestDelete.error });
  else deleted.push({ table: 'sc_request', sys_id: requestId });
  return { attempted: true, deleted, failed, retained: failed.map(f => ({ table: f.table, sys_id: f.sys_id, number: f.number })) };
}

/**
 * Run the opt-in requester scenario. `run` is injectable so the offline contract
 * tests never contact an instance.
 */
export async function runRequesterCatalog({ env = process.env, cwd = process.cwd(), run = executeCli, now = () => new Date().toISOString() } = {}) {
  const input = readEnvironment(env, { cwd });
  if (input.missing.length) return { status: 'blocked', stage: 'prerequisites', missing: input.missing };

  const base = ['--profile', input.profile, ...(input.instance ? ['--instance', input.instance] : [])];
  const call = args => run(input.cliPath, [...args, ...base, '--json'], { env, cwd, timeoutMs: input.timeoutMs });

  // 1. Inspect through the requester API. No instance write happens here.
  const inspection = parseEnvelope(await call(['catalogitems', 'show', input.item]), 'catalog item inspection');
  if (inspection.error) return { status: 'failed', stage: 'inspect', error: inspection.error };
  const data = inspection.data;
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

  // 3. Establish the expected requested-for identity. An explicit input wins;
  // otherwise the live session user is the authority.
  let expectedUser = input.requestedFor || '';
  if (!expectedUser) {
    const auth = parseEnvelope(await call(['auth', 'status', '--context']), 'requester identity read');
    if (auth.error) return { status: 'blocked', stage: 'identity', reason: 'requester identity could not be read; set JSN_ACCEPTANCE_REQUESTER_FOR', error: auth.error };
    expectedUser = valueOf(auth.data?.context?.user?.sys_id) || valueOf(auth.data?.user?.sys_id) || '';
    if (!expectedUser) return { status: 'blocked', stage: 'identity', reason: 'requester identity has no sys_id; set JSN_ACCEPTANCE_REQUESTER_FOR' };
  }

  // 4. Journal before the only write, and refuse to replay an uncertain one.
  const key = `${input.profile}|${input.instance}|${data.sys_id}`;
  const uncertain = findUncertainSubmission(input.journal, key);
  if (uncertain) return { status: 'blocked', stage: 'journal', reason: uncertain.reason, uncertain, item: { sys_id: data.sys_id, name: data.name } };
  const attempt = `${Date.now()}-${process.pid}`;
  appendJournal(input.journal, {
    event: 'submission_started', attempt, key, at: now(), profile: input.profile,
    item: { sys_id: data.sys_id, name: data.name }, quantity: input.quantity,
    requested_for: expectedUser, variable_names: Object.keys(input.variables || {}),
  });

  const order = parseEnvelope(await call(['catalogitems', 'order', data.sys_id, '--variables-file', input.variablesFile,
    '--quantity', String(input.quantity), ...(input.requestedFor ? ['--requested-for', input.requestedFor] : []), '--yes']), 'catalog order submission');
  if (order.error || order.data?.submitted !== true) {
    appendJournal(input.journal, { event: 'submission_failed', attempt, key, at: now(), error: sanitize(order.error || 'submitted was not true') });
    return { status: 'failed', stage: 'submit', item: { sys_id: data.sys_id, name: data.name }, error: order.error || 'catalog order did not report submitted=true',
      submission_uncertain: true, do_not_retry: true };
  }

  const verification = await verifyOrder({ call, input: { ...input, requestedFor: expectedUser }, order: order.data, inspection: data });
  if (verification.error) {
    appendJournal(input.journal, { event: 'submission_failed', attempt, key, at: now(), error: sanitize(verification.error),
      request_id: order.data.request_id || null, requested_items: order.data.requested_items || [] });
    return { status: 'failed', stage: 'verify', item: { sys_id: data.sys_id, name: data.name }, ...verification, do_not_retry: true };
  }

  appendJournal(input.journal, { event: 'submitted', attempt, key, at: now(), request_id: verification.request_id,
    request_number: verification.request_number, requested_items: verification.requested_items, requested_for: expectedUser });

  let cleanup;
  if (input.cleanup) {
    cleanup = await cleanupCreated({ call, requestId: verification.request_id, requested: verification.requested_items });
  } else {
    cleanup = { attempted: false, retained: [
      { table: 'sc_request', sys_id: verification.request_id, number: verification.request_number },
      ...verification.requested_items.map(item => ({ table: 'sc_req_item', sys_id: item.sys_id, number: item.number })),
    ] };
  }

  return {
    status: 'passed', stage: 'verified',
    item: { sys_id: data.sys_id, name: data.name },
    variables_reported: data.variables.length,
    request: { sys_id: verification.request_id, number: verification.request_number },
    requested_items: verification.requested_items,
    requested_for: expectedUser,
    answers_verified: verification.answers_verified,
    answers_not_asserted: verification.answers_not_asserted,
    cleanup,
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
