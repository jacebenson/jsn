// Schedule entries (cmn_schedule_span) on a schedule (cmn_schedule), and the schedule time zone check.
// Entry times are Schedule Date/Time values: yyyyMMddTHHmmss is wall clock in the schedule's time zone
// (floating when it has none), and a trailing Z is UTC, which the platform's own form writes. The Table
// API's display value converts to the caller's session zone instead, so times here are always raw.
import { errNotFound, errUsage, errUsageHint } from './errors.js';

const SYS_ID = /^[0-9a-f]{32}$/;
const SPAN = 'cmn_schedule_span';
const LIMIT = 200;
export const SPAN_FIELDS = 'sys_id,schedule,name,type,show_as,all_day,start_date_time,end_date_time,repeat_type,repeat_count,days_of_week,repeat_until,monthly_type,yearly_type,float_week,float_day,month,notes';
// days_of_week digits: 1 is Monday, 7 Sunday (base entries starting on a Wednesday store 3, on a Saturday 6).
export const DAYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];
export const REPEATS = ['none', 'daily', 'weekdays', 'weekends', 'weekMWF', 'weekTT', 'weekly', 'monthly', 'yearly'];
export const SHOW_AS = ['busy', 'free', 'tentative'];
// Set by their own options, so --field cannot write a time without the wall-clock check.
const OWN_FIELDS = new Set(['sys_id', 'schedule', 'start_date_time', 'end_date_time', 'all_day', 'repeat_type', 'repeat_count', 'days_of_week', 'repeat_until', 'name', 'type', 'show_as', 'notes']);

const raw = value => value && typeof value === 'object' ? String(value.value ?? '') : String(value ?? '');
const malformed = detail => Object.assign(new Error(`Malformed schedule response: ${detail}`), { code: 'malformed_response' });

async function read(sdk, table, query, fields, limit) {
  const rows = await sdk.listStrict(table, new URLSearchParams({ sysparm_query: query, sysparm_fields: fields, sysparm_display_value: 'false', sysparm_limit: String(limit) }));
  if (rows.some(row => !row || typeof row !== 'object' || Array.isArray(row) || !SYS_ID.test(raw(row.sys_id)))) throw malformed(`expected ${table} rows with sys_ids`);
  return rows;
}

/** An active sys_user.time_zone choice. The platform saves any other value, an inactive choice included, as empty: a floating schedule, with no error. */
export async function checkTimeZone(sdk, zone) {
  if (zone === '') return;
  if (typeof zone !== 'string' || !/^[A-Za-z0-9_+\-/]{1,64}$/.test(zone)) throw errUsage('time_zone must be a zone id such as Europe/London, or empty for a floating schedule. Nothing was written.');
  const rows = await read(sdk, 'sys_choice', `name=sys_user^element=time_zone^value=${zone}`, 'sys_id,value,inactive', 5);
  const exact = rows.find(row => raw(row.value) === zone);
  if (exact && raw(exact.inactive) !== 'true') return;
  const active = 'jsn records list --table sys_choice --query "name=sys_user^element=time_zone^inactive=false" --columns value';
  if (exact) throw errUsageHint(`time_zone ${zone} is an inactive choice on this instance, and the platform would save the schedule as floating. Nothing was written.`, `Activate the ${zone} choice for sys_user time_zone first, or use an active zone: ${active}`);
  const near = rows.map(row => raw(row.value)).filter(Boolean);
  throw errUsageHint(`time_zone ${zone} is not in the instance's time zone list (sys_user time_zone choices)${near.length ? `; did you mean ${near.join(' or ')}? Zone ids are case sensitive` : ''}. Nothing was written.`, `Active zones: ${active}`);
}

export async function resolveSchedule(sdk, identifier) {
  if (typeof identifier !== 'string' || !identifier.trim() || /[\^\r\n]/.test(identifier)) throw errUsage('Provide a schedule name or 32-character sys_id, with no ^ or line breaks.');
  const bySysId = SYS_ID.test(identifier);
  const rows = await read(sdk, 'cmn_schedule', bySysId ? `sys_id=${identifier}` : `name=${identifier}^ORDERBYsys_id`, 'sys_id,name,time_zone', 2);
  if (!rows.length) throw errNotFound('schedule', identifier);
  if (rows.length > 1) throw errUsage(`More than one schedule is named ${identifier} (${rows.map(row => raw(row.sys_id)).join(', ')}). Pass a sys_id.`);
  if (bySysId && raw(rows[0].sys_id) !== identifier) throw malformed(`cmn_schedule returned a different record than ${identifier}`);
  return { sys_id: raw(rows[0].sys_id), name: raw(rows[0].name), time_zone: raw(rows[0].time_zone) || null };
}

/** A stored entry time as wall clock in the schedule's zone; UTC only when a floating schedule holds a Z value. */
export function entryTime(stored, zone) {
  const m = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(Z?)$/.exec(stored);
  if (!m) return { time: null, zone: null, stored };
  const text = `${m[1]}-${m[2]}-${m[3]} ${m[4]}:${m[5]}:${m[6]}`;
  if (!m[7]) return { time: text, zone: zone || 'floating', stored };
  if (!zone) return { time: text, zone: 'UTC', stored };
  try {
    const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: zone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' })
      .formatToParts(Date.UTC(m[1], m[2] - 1, m[3], m[4], m[5], m[6])).map(part => [part.type, part.value]));
    return { time: `${parts.year}-${parts.month}-${parts.day} ${parts.hour}:${parts.minute}:${parts.second}`, zone, stored };
  } catch { return { time: text, zone: 'UTC', stored }; }
}

function entry(row, zone) {
  const repeat = raw(row.repeat_type) || 'none';
  const until = /^(\d{4})(\d{2})(\d{2})$/.exec(raw(row.repeat_until));
  return { sys_id: raw(row.sys_id), name: raw(row.name), type: raw(row.type) || null, show_as: raw(row.show_as) || null, all_day: raw(row.all_day) === 'true',
    start: entryTime(raw(row.start_date_time), zone), end: entryTime(raw(row.end_date_time), zone),
    repeat, every: repeat === 'none' ? null : Number(raw(row.repeat_count)) || 1,
    days: repeat === 'weekly' ? [...raw(row.days_of_week)].map(d => DAYS[d - 1]).filter(Boolean) : null,
    until: until && until[1] !== '0000' ? `${until[1]}-${until[2]}-${until[3]}` : null,
    ...Object.fromEntries(['monthly_type', 'yearly_type', 'float_week', 'float_day', 'month'].filter(() => ['monthly', 'yearly'].includes(repeat)).map(f => [f, raw(row[f]) || null])),
    notes: raw(row.notes) || null };
}

export async function listEntries(sdk, identifier) {
  const schedule = await resolveSchedule(sdk, identifier);
  const rows = await read(sdk, SPAN, `schedule=${schedule.sys_id}^ORDERBYstart_date_time^ORDERBYsys_id`, SPAN_FIELDS, LIMIT + 1);
  if (rows.some(row => raw(row.schedule) !== schedule.sys_id)) throw malformed('an entry belongs to another schedule');
  const records = rows.slice(0, LIMIT).map(row => entry(row, schedule.time_zone));
  return { schedule, records, count: records.length, more: rows.length > LIMIT, ...(records.length ? {} : { visibility: 'No readable entries. ACLs can hide rows, so an empty list does not prove there are none.' }) };
}

function wallClock(value, flag, allDay, end) {
  const m = typeof value === 'string' && /^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2})(?::(\d{2}))?)?$/.exec(value.trim());
  const date = m && new Date(Date.UTC(m[1], m[2] - 1, m[3]));
  if (!m || date.getUTCMonth() !== m[2] - 1 || date.getUTCDate() !== Number(m[3]) || m[4] > 23 || m[5] > 59 || m[6] > 59) {
    throw errUsage(`${flag} must be wall-clock time in the schedule's time zone, as YYYY-MM-DD HH:MM[:SS] with no Z or offset${allDay ? ', or a date YYYY-MM-DD with --all-day' : ''}. Nothing was written.`);
  }
  if (allDay) {
    if (m[4]) throw errUsage(`With --all-day, ${flag} is a date (YYYY-MM-DD). Nothing was written.`);
    return `${m[1]}${m[2]}${m[3]}T${end ? '235959' : '000000'}`;
  }
  if (!m[4]) throw errUsage(`${flag} needs a time (YYYY-MM-DD HH:MM), or pass --all-day. Nothing was written.`);
  return `${m[1]}${m[2]}${m[3]}T${m[4]}${m[5]}${m[6] || '00'}`;
}

/** Validate every option and build the entry fields, before any request. */
export function entryPayload(options, { create }) {
  const { name, start, end, allDay, type, showAs, repeat, days, every, until, notes, field = [] } = options;
  const data = {};
  if (create && (typeof name !== 'string' || !name.trim())) throw errUsage('--name is required. Nothing was written.');
  if (name !== undefined) data.name = String(name);
  if (create && start === undefined) throw errUsage('--start is required. Nothing was written.');
  if (allDay !== undefined && start === undefined) throw errUsage('--all-day needs --start, since it rewrites the entry\'s times. Nothing was written.');
  if (!create && (start === undefined) !== (end === undefined) && !(allDay && start !== undefined)) throw errUsage('Give --start and --end together, so both are written in the same wall-clock form. Nothing was written.');
  if (start !== undefined) {
    if (end === undefined && !allDay) throw errUsage('--end is required unless --all-day. Nothing was written.');
    data.all_day = String(allDay === true);
    data.start_date_time = wallClock(start, '--start', allDay === true, false);
    data.end_date_time = wallClock(end ?? start, '--end', allDay === true, true);
    if (data.end_date_time <= data.start_date_time) throw errUsage('--end must be after --start. Nothing was written.');
  }
  if (type !== undefined) data.type = String(type);
  if (showAs !== undefined) {
    if (!SHOW_AS.includes(showAs)) throw errUsage(`--show-as must be one of ${SHOW_AS.join(', ')}. Nothing was written.`);
    data.show_as = showAs;
  }
  if (repeat !== undefined) {
    if (!REPEATS.includes(repeat)) throw errUsage(`--repeat must be one of ${REPEATS.join(', ')}. Nothing was written.`);
    data.repeat_type = repeat === 'none' ? '' : repeat;
  }
  if (days !== undefined) {
    if (repeat !== 'weekly') throw errUsage('--days goes with --repeat weekly. Nothing was written.');
    const list = String(days).toLowerCase().split(',').map(d => d.trim());
    if (!list.length || list.some(d => !DAYS.includes(d))) throw errUsage(`--days is a comma-separated list of ${DAYS.join(', ')}. Nothing was written.`);
    data.days_of_week = [...new Set(list.map(d => DAYS.indexOf(d) + 1))].sort().join('');
  } else if (repeat === 'weekly' && data.start_date_time) {
    const s = data.start_date_time;
    data.days_of_week = String((new Date(Date.UTC(s.slice(0, 4), s.slice(4, 6) - 1, s.slice(6, 8))).getUTCDay() + 6) % 7 + 1);
  }
  if (every !== undefined) {
    if (!Number.isSafeInteger(every) || every < 1 || every > 999) throw errUsage('--every must be a whole number from 1 to 999. Nothing was written.');
    if (repeat === undefined && create) throw errUsage('--every goes with --repeat. Nothing was written.');
    data.repeat_count = String(every);
  }
  if (until !== undefined) {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(until));
    if (!m) throw errUsage('--until is a date, YYYY-MM-DD, in the schedule\'s time zone. Nothing was written.');
    data.repeat_until = `${m[1]}${m[2]}${m[3]}`;
  }
  if (notes !== undefined) data.notes = String(notes);
  for (const pair of [].concat(field)) {
    const at = String(pair).indexOf('=');
    const key = at > 0 ? String(pair).slice(0, at) : '';
    if (!/^[a-z_][a-z0-9_]*$/.test(key)) throw errUsage(`--field must be name=value, not ${pair}. Nothing was written.`);
    if (OWN_FIELDS.has(key)) throw errUsage(`Set ${key} with its own option, not --field. Nothing was written.`);
    data[key] = String(pair).slice(at + 1);
  }
  if (!Object.keys(data).length) throw errUsage('Nothing to change: pass at least one option. Nothing was written.');
  return data;
}

async function readBack(sdk, written, data, scheduleId) {
  if (!written || typeof written !== 'object' || !SYS_ID.test(raw(written.sys_id))) throw malformed('the write returned no entry sys_id, so it may or may not have happened; list the schedule\'s entries before retrying');
  const id = raw(written.sys_id);
  const fields = [...new Set([...SPAN_FIELDS.split(','), ...Object.keys(data)])].join(',');
  const [row] = await read(sdk, SPAN, `sys_id=${id}`, fields, 1);
  if (!row || raw(row.sys_id) !== id) throw malformed(`entry ${id} was written but could not be read back`);
  const differs = Object.keys(data).filter(key => raw(row[key]) !== data[key]);
  if (raw(row.schedule) !== scheduleId) differs.push('schedule');
  if (differs.length) throw malformed(`entry ${id} was written but reads back different ${differs.join(', ')}`);
  return row;
}

export async function addEntry(sdk, identifier, options) {
  const data = entryPayload(options, { create: true });
  const schedule = await resolveSchedule(sdk, identifier);
  const row = await readBack(sdk, await sdk.create(SPAN, { ...data, schedule: schedule.sys_id }), data, schedule.sys_id);
  return { schedule, entry: entry(row, schedule.time_zone) };
}

export async function updateEntry(sdk, id, options) {
  if (typeof id !== 'string' || !SYS_ID.test(id)) throw errUsage('Pass the entry\'s 32-character sys_id (entry names repeat); jsn schedules entries list <schedule> shows them. Nothing was written.');
  const data = entryPayload(options, { create: false });
  const [current] = await read(sdk, SPAN, `sys_id=${id}`, 'sys_id,schedule', 1);
  if (!current) throw errNotFound('schedule entry', id);
  if (raw(current.sys_id) !== id) throw malformed(`${SPAN} returned a different record than ${id}`);
  const schedule = await resolveSchedule(sdk, raw(current.schedule));
  const row = await readBack(sdk, await sdk.update(SPAN, id, data), data, schedule.sys_id);
  return { schedule, entry: entry(row, schedule.time_zone) };
}

const stored = t => t.stored.endsWith('Z') ? ` (stored ${t.stored})` : '';
const when = e => `${e.start.time ?? e.start.stored}${stored(e.start)} to ${e.end.time ?? e.end.stored}${stored(e.end)}${e.all_day ? ' (all day)' : ''}`;
const repeats = e => e.repeat === 'none' ? '' : `, repeats ${e.repeat}${e.every > 1 ? ` every ${e.every}` : ''}${e.days ? ` on ${e.days.join(',')}` : ''}${e.until ? ` until ${e.until}` : ''}`;
export function formatEntries(data) {
  const zone = data.schedule.time_zone || 'floating (each reader\'s own zone)';
  const lines = [`Entries on ${data.schedule.name} (${data.schedule.sys_id}), times in ${zone}`, ''];
  for (const e of data.records ?? [data.entry]) {
    const other = e.start.zone !== (data.schedule.time_zone || 'floating') ? ` [${e.start.zone}]` : '';
    lines.push(`${e.name} [${e.sys_id}]: ${when(e)}${other}${e.type ? `, ${e.type}` : ''}${repeats(e)}`);
  }
  if (data.more) lines.push('', `More than ${LIMIT} entries; only the first ${LIMIT} are shown.`);
  if (data.visibility) lines.push(data.visibility);
  return lines.join('\n');
}
