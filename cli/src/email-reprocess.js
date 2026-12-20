// `jsn email reprocess`: put one received email through inbound processing again.
//
// ServiceNow's own way is the "Reprocess Email" action on the email form: it queues email.read for the
// stored message, and an ignored message becomes received. jsn reads that action's script from the
// instance and runs it as it is, as `jsn events reprocess` does with the action on sysevent, so a site
// that changed the action gets its own version. The queue then works on its own time: what jsn can
// confirm is the new event, never what inbound processing went on to do.

import { attempt, displayValue, findEmail, rawValue, readSourceRecord, tableParams } from './email-analysis.js';
import { buildEmailTest } from './email-match.js';
import { AppError, CodeAPI, errUsage } from './errors.js';
import { loadReprocessAction } from './events-reprocess.js';

const ACTION = 'Reprocess Email', MARKER = 'JSN_EMAIL_REPROCESS_RESULT:', FINISHED = /JSN_EMAIL_REPROCESS_RESULT:\{/, LIMIT = 20;
const FIELDS = ['sys_id', 'type', 'state', 'error_string', 'user', 'recipients', 'direct', 'copied', 'blind_copied', 'reply_to', 'importance', 'subject', 'body_text', 'headers', 'message_id', 'receive_type', 'target_table', 'instance', 'sys_created_on'];
const REFUSED = { not_found: 'the email is gone', not_received: 'it is no longer received mail', not_admin: 'jsn runs this action only for a session with the admin role' };

const text = value => String(rawValue(value) ?? '');

async function readRuns(sdk, sysId) {
  const read = await attempt('event log', 'sysevent', () => sdk.listStrict('sysevent', tableParams(['sys_id', 'state', 'sys_created_on', 'processed'], { query: `name=email.read^parm1=${sysId}^ORDERBYDESCsys_created_on`, limit: LIMIT })));
  return read.ok ? { ...read, value: read.value.map(row => ({ sys_id: text(row.sys_id), state: text(row.state), created: displayValue(row.sys_created_on), processed: displayValue(row.processed) || null })) } : read;
}

/** Everything a person needs before they say yes. Reads only. */
export async function planEmailReprocess(sdk, identifier) {
  const { record } = await findEmail(sdk, identifier, FIELDS), sysId = text(record.sys_id), type = text(record.type);
  if (!['received', 'received-ignored'].includes(type)) throw errUsage(`Only received mail can be reprocessed, and email ${sysId} has type "${type || '(empty)'}". Nothing was queued.`);
  const action = await loadReprocessAction(sdk, ACTION, 'sys_email');

  const unavailable = [], warnings = [], notes = [], body = text(record.body_text);
  const keep = read => { if (!read.ok) unavailable.push(read.unavailable); return read.ok ? read.value : null; };
  const stored = Object.fromEntries(['recipients', 'direct', 'copied', 'blind_copied', 'reply_to', 'importance', 'headers'].map(field => [field, text(record[field])]));
  const inReplyTo = /^In-Reply-To:\s*(<[^\s<>^,:()]+@[^\s<>^,:()]+>)/im.exec(stored.headers)?.[1];
  const [runs, log, produced, expected] = await Promise.all([
    readRuns(sdk, sysId),
    // A flow run names its trigger and not the email, so the email's own log is what says which flow or action handled it.
    attempt('email log', 'syslog_email', () => sdk.listStrict('syslog_email', tableParams(['sys_id', 'message', 'sys_created_on'], { query: `email=${sysId}^messageNOT LIKESkipping script^messageNOT LIKEnot satisfied^ORDERBYDESCsys_created_on`, limit: LIMIT }))),
    readSourceRecord(sdk, { source_table: text(record.target_table), source_id: text(record.instance) }),
    attempt('what would take it', 'sys_email', () => buildEmailTest(sdk, { from: text(record.user), subject: text(record.subject), body: body || undefined, inReplyTo, stored })),
  ]);
  if (!expected.ok) expected.unavailable.error = expected.unavailable.error.replace('--from', 'The stored sender');
  const past = keep(runs), test = keep(expected), waiting = past?.find(run => /^(ready|queued)/.test(run.state)) ?? null;
  // One reason for both the preview and --yes, so a preview never offers a run that would be refused.
  const refusal = waiting ? `This email is already waiting in the event queue since ${waiting.created} (event ${waiting.sys_id}), and queueing it again would handle it twice.`
    : !past ? 'The event log could not be read, so jsn could not tell whether the email was queued.' : null;
  if (refusal) warnings.push(refusal);
  warnings.push('Reprocessing runs the inbound flows and actions again. It can create a second record, add the same reply again and send mail.');
  if (test) { unavailable.push(...test.unavailable); warnings.push(...test.warnings); notes.push(...test.notes.filter(note => !note.startsWith('No --'))); }
  if (!body) notes.push('The stored email has no plain text body, so conditions on the body could not be tested and it was searched for no watermark.');
  notes.push('The email log here leaves out the flows and actions ServiceNow says it skipped.');
  notes.push('ServiceNow keeps one record for each email. Anything else a flow or a script made from it is not listed.');
  return {
    email: { sys_id: sysId, type, state: text(record.state), from: text(record.user), to: text(record.recipients), subject: text(record.subject), error: displayValue(record.error_string) || null, created: displayValue(record.sys_created_on) },
    queued: false,
    already_produced: {
      classed_as: text(record.receive_type) || null, record: produced, runs: past,
      log: keep(log)?.map(row => ({ message: text(row.message), created: displayValue(row.sys_created_on) })) ?? null,
    },
    classification: test?.classification ?? null, would_be_taken_by: test?.taken_by ?? null, may_be_taken_by: test?.may_be_taken_by ?? null, handlers: test?.handlers ?? null, complete: test?.complete ?? false,
    refusal, action, unavailable, warnings, notes,
  };
}

/** The action's own script, unchanged, given the email as `current`, with ServiceNow's documented conditions checked first. */
function wrapAction(script, sysId) {
  return [
    'var jsnResult = { status: "not_found" };',
    'function jsnReprocess(current) {', script.replace(/\r\n/g, '\n'), '}',
    '(function () {',
    '  var email = new GlideRecord("sys_email");',
    `  if (!email.get("${sysId}")) return;`,
    '  if (!gs.hasRole("admin")) { jsnResult.status = "not_admin"; return; }',
    '  if (!/^received(-ignored)?$/.test(String(email.getValue("type")))) { jsnResult.status = "not_received"; return; }',
    '  try { jsnReprocess(email); jsnResult.status = "ran"; } catch (e) { jsnResult = { status: "script_error", error: String(e && e.message ? e.message : e) }; }',
    '})();',
    `gs.print("${MARKER}" + JSON.stringify(jsnResult));`,
  ].join('\n');
}

function readResult(output) {
  const line = String(output ?? '').split(/\r?\n/).find(item => item.includes(MARKER));
  try { return JSON.parse(line.slice(line.indexOf(MARKER) + MARKER.length)); } catch { return { error: 'the script printed no result' }; }
}

/** Run the action once, then look for the event it queues. */
export async function runEmailReprocess(sdk, plan) {
  const { email, refusal } = plan, before = plan.already_produced.runs;
  if (refusal) throw new AppError(CodeAPI, `${refusal} Nothing was queued.`);
  // A dropped response, or an error line from something the script ran past, can follow a write that worked. Only the event log settles it.
  let result;
  try { result = readResult(await sdk.executeScript(wrapAction(plan.action.script, email.sys_id), 'global', { finished: FINISHED })); } catch (error) { result = { error: error.message }; }
  if (REFUSED[result?.status]) throw errUsage(`Email ${email.sys_id} was not reprocessed: ${REFUSED[result.status]}. Nothing was queued.`);
  const after = await readRuns(sdk, email.sys_id), known = new Set(before.map(run => run.sys_id));
  const event = after.ok ? after.value.find(run => !known.has(run.sys_id)) : null;
  if (!event) throw new AppError(CodeAPI, `jsn sent the "${ACTION}" action, but ${after.ok ? 'found no new email.read event for this email' : `could not read the event log afterwards (${after.unavailable.error})`}${result?.error ? ` (${result.error})` : ''}, so the outcome is unknown.`, `Look for a new event before trying again: jsn email reprocess ${email.sys_id} --dry-run`);
  return { ...plan, queued: true, event, script_error: result?.error ?? null };
}
