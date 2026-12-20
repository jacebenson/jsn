// `jsn events fire`: queue one registered event against one record, or with none, as a
// script's gs.eventQueue call does, so the event's script actions and notifications run.
//
// Only names in the event registry are fired, and the record must exist before
// anything is sent. The call runs through the background-script path because
// the platform has no REST API that queues an event; the new sysevent row is
// then found by diffing the record's events before and after.

import { errUsage } from './errors.js';
import { EVENT_FIELDS, EVENT_REGISTRY_TABLE, EVENT_TABLE, getEvent, isQueryableEventName, isSysId, projectEvent, raw } from './events.js';
import { loadConsumers } from './events-reprocess.js';

export const FIRE_RESULT_MARKER = 'JSN_EVENTS_FIRE_RESULT:';
const TABLE_NAME = /^[a-z0-9_]+$/;
const WAIT_POLL_MS = 2000;

const rowsOf = value => (Array.isArray(value) ? value : []);
const optionalString = value => (value == null ? null : String(value));

/** Read-only: the registry entry, the record and the consumers that will run. */
export async function planFire(sdk, argv = {}) {
  const name = String(argv.name ?? '');
  const noRecord = argv.noRecord === true || argv['no-record'] === true;
  const table = String(argv.table ?? '');
  const record = String(argv.record ?? '').toLowerCase();
  if (!isQueryableEventName(name)) throw errUsage('Give the event name as registered, using letters, digits, dots, dashes and underscores. Nothing was queued.');
  if (noRecord && (argv.table !== undefined || argv.record !== undefined)) throw errUsage('--no-record fires the event without a record, so leave out --table and --record. Nothing was queued.');
  if (!noRecord && argv.table === undefined && argv.record === undefined) throw errUsage('Give --table and --record for the record the event is about, or --no-record for an event that has none. Nothing was queued.');
  if (!noRecord && !TABLE_NAME.test(table)) throw errUsage('--table needs a table name, for example incident. Nothing was queued.');
  if (!noRecord && !isSysId(record)) throw errUsage('--record needs the 32-hex sys_id of a record on --table. Nothing was queued.');

  const [registrations, records] = await Promise.all([
    sdk.list(EVENT_REGISTRY_TABLE, {
      sysparm_query: `event_name=${name}`,
      sysparm_fields: 'sys_id,event_name,table,queue',
      sysparm_limit: '5',
      sysparm_display_value: 'false',
    }),
    noRecord ? [] : sdk.list(table, { sysparm_query: `sys_id=${record}`, sysparm_fields: 'sys_id', sysparm_limit: '1', sysparm_display_value: 'false' }),
  ]);
  const registration = rowsOf(registrations).find(row => raw(row.event_name) === name);
  if (!registration) throw errUsage(`No event named ${name} is registered in ${EVENT_REGISTRY_TABLE}; jsn fires registered events only. Nothing was queued.`);
  if (!noRecord && raw(rowsOf(records)[0]?.sys_id).toLowerCase() !== record) throw errUsage(`No ${table} record has sys_id ${record}, or you cannot read it. Nothing was queued.`);

  const consumers = await loadConsumers(sdk, [{ name }]);
  return {
    event: { name, table: noRecord ? null : table, record: noRecord ? null : record, parm1: optionalString(argv.parm1), parm2: optionalString(argv.parm2), queue: optionalString(argv.queue) },
    registration: { sys_id: raw(registration.sys_id), table: raw(registration.table), queue: raw(registration.queue) },
    consumers,
  };
}

/** Every value reaches the script as a JSON string literal, never as code. */
export function buildFireScript({ name, table, record, parm1, parm2, queue }) {
  const args = [JSON.stringify(name), record ? 'jsnRecord' : 'null', JSON.stringify(parm1 ?? ''), JSON.stringify(parm2 ?? '')];
  if (queue != null) args.push(JSON.stringify(queue));
  if (!record) return `gs.eventQueue(${args.join(', ')});\ngs.print("${FIRE_RESULT_MARKER}" + JSON.stringify({ status: "queued" }));`;
  return [
    `var jsnRecord = new GlideRecord(${JSON.stringify(table)});`,
    'var jsnResult = { status: "not_found" };',
    `if (jsnRecord.get(${JSON.stringify(record)})) { gs.eventQueue(${args.join(', ')}); jsnResult = { status: "queued" }; }`,
    `gs.print("${FIRE_RESULT_MARKER}" + JSON.stringify(jsnResult));`,
  ].join('\n');
}

export function parseFireOutput(output) {
  const line = String(output ?? '').split(/\r?\n/).find(item => item.includes(FIRE_RESULT_MARKER));
  if (!line) throw new Error(`The background script ran but returned no ${FIRE_RESULT_MARKER} line; the outcome is unknown, so jsn will not claim the event was queued.`);
  let parsed;
  try {
    parsed = JSON.parse(line.slice(line.indexOf(FIRE_RESULT_MARKER) + FIRE_RESULT_MARKER.length));
  } catch {
    throw new Error('The background script returned a malformed fire result; the outcome is unknown.');
  }
  if (!parsed || typeof parsed.status !== 'string') throw new Error('The background script returned a fire result with no status; the outcome is unknown.');
  return parsed;
}

export async function executeFire(sdk, plan, { timeout, timeoutFlag } = {}) {
  const params = {
    sysparm_query: `name=${plan.event.name}^${plan.event.record ? `instance=${plan.event.record}` : 'instanceISEMPTY'}^ORDERBYDESCsys_created_on`,
    sysparm_fields: EVENT_FIELDS,
    sysparm_limit: '20',
    sysparm_display_value: 'all',
  };
  const before = new Set(rowsOf(await sdk.list(EVENT_TABLE, params)).map(row => raw(row.sys_id)));
  const result = parseFireOutput(await sdk.executeScript(buildFireScript(plan.event), 'global', { timeout, timeoutFlag }));
  if (result.status !== 'queued') return { status: result.status, events: [], verified: false, writes_performed: false };
  const events = rowsOf(await sdk.list(EVENT_TABLE, params)).filter(row => !before.has(raw(row.sys_id))).map(projectEvent);
  return { status: 'queued', events, verified: events.length > 0, writes_performed: true };
}

/** Follow one event until it leaves ready or the deadline passes. */
export async function waitForEvent(sdk, sysId, seconds, { sleep = ms => new Promise(resolve => setTimeout(resolve, ms)), now = Date.now } = {}) {
  const deadline = now() + seconds * 1000;
  for (;;) {
    const event = projectEvent(await getEvent(sdk, sysId));
    if (event.state !== 'ready' || now() >= deadline) return event;
    await sleep(WAIT_POLL_MS);
  }
}

function consumerLines(consumers, table) {
  const active = rows => rows.filter(row => row.active === 'true').length;
  const lines = [`SCRIPT ACTIONS LISTENING: ${active(consumers.script_actions)} active of ${consumers.script_actions.length}`];
  if (!consumers.script_actions.length) lines.push('  (none)');
  for (const row of consumers.script_actions) lines.push(`  ${row.sys_id}  active=${row.active}${row.condition_script ? `  condition=${row.condition_script}` : ''}`);
  lines.push('', `NOTIFICATIONS LISTENING (can send email): ${active(consumers.notifications)} active of ${consumers.notifications.length}`);
  if (!consumers.notifications.length) lines.push('  (none)');
  for (const row of consumers.notifications) lines.push(`  ${row.name}  active=${row.active}  collection=${row.collection || '-'}${table && row.collection && row.collection !== table ? ' (another table)' : ''}`);
  return lines;
}

export const eventTarget = event => (event.record ? `on ${event.table} ${event.record}` : 'with no record');

export function formatFirePreview(plan) {
  const { event, registration } = plan;
  return `${[
    `Fire preview: ${event.name} ${eventTarget(event)}`,
    `parm1=${event.parm1 ?? ''}  parm2=${event.parm2 ?? ''}  queue=${event.queue ?? '(platform default)'}`,
    `Registered: ${registration.sys_id}  table=${registration.table || '-'}  queue=${registration.queue || '(default)'}`,
    ...(!event.record && registration.table ? [`This event is registered for ${registration.table}; fired with no record, its script actions get no current record.`] : []),
    '',
    ...consumerLines(plan.consumers, event.table),
    '',
    'Nothing has been written.',
  ].join('\n')}\n`;
}

export function formatFireResult(data) {
  if (!data.events.length) return 'The script reported the event queued, but no new sysevent row for it was found; check jsn events list.\n';
  const lines = data.events.map(event => `${event.sys_id}  ${event.name}  state=${event.state}  queue=${event.queue || '(default)'}  process_on=${event.process_on || '-'}`);
  if (data.events.length > 1) lines.push(`${data.events.length} new rows for this name ${data.event.record ? 'and record' : 'with no record'}: another caller fired it at the same time.`);
  if (data.waited) lines.push(`After waiting: state=${data.waited.state}  processed=${data.waited.processed || '-'}`);
  if (data.wait_error) lines.push(`The event was queued, but following it failed: ${data.wait_error}`);
  return `${lines.join('\n')}\n`;
}
