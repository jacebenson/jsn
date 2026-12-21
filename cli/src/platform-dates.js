// Date questions only the platform can answer, asked through read-only paths and never a script:
// - the condition builder's query parser (GET /api/now/ui/query_parse) evaluates a `javascript:` term in the
//   query sandbox and returns its value, which shows what GlideDateTime makes of a string and what a gs.*
//   relative date resolves to now;
// - two client-callable script includes through GlideAjax (xmlhttp.do) that compute and store nothing:
//   TimeSpanScheduler.scheduleDateTime converts a date-time between zones (GlideScheduleDateTime), and
//   SLADefinitionAJAX.validateDurationGetExampleBreach adds a duration on a schedule from now (GlideSchedule.add).
import { SaxesParser } from 'saxes';
import { errAmbiguous, errAPI, errNotFound, errUsage } from './errors.js';

export const PLATFORM_DEFAULT_ZONE = 'America/Los_Angeles';
const PLATFORM_FORMATS = { date: 'yyyy-MM-dd', time: 'HH:mm:ss' };
const STAMP = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/;
const SYS_ID = /^[0-9a-f]{32}$/;
// A literal goes inside a quoted string in a javascript: term, so it may hold no quote, backslash, caret or newline.
const LITERAL = /^[\w :./+,-]{1,40}$/;
// A relative date as list filters write it: gs.<function>(<integers>).
const RELATIVE = /^gs\.(?:(?:minutes|hours|days|weeks|months|quarters|years)Ago(?:Start|End)?|(?:beginning|end)Of[A-Z][A-Za-z0-9]{2,30}|now|nowDateTime|nowNoTZ)\((?:-?\d{1,6}(?:, ?-?\d{1,6}){0,3})?\)$/;
// A user_name or schedule name goes into an encoded query, so it may hold no ^, =, control character or javascript:.
const NAME = /^(?!-)(?!.*javascript:)[^=^\p{Cc}]{1,100}$/iu;
export const MAX_DATE_VALUES = 10;
// SLAProperties' default ceiling for a duration on a schedule.
const MAX_HOURS = 1095 * 24;

// The value GlideAjax returns in the answer attribute; anything else is a denied or broken call, never a result.
export async function glideAjax(sdk, processor, name, params) {
  const xml = await sdk.rawRequest(`${sdk.baseURL}/xmlhttp.do`, { method: 'POST', body: new URLSearchParams({ sysparm_processor: processor, sysparm_name: name, ...params }).toString() });
  let answer;
  const parser = new SaxesParser();
  parser.on('doctype', () => { throw new Error('doctype'); });
  parser.on('opentag', node => { if (node.name === 'xml') answer = node.attributes.answer; });
  try { parser.write(String(xml)).close(); } catch { answer = undefined; }
  if (typeof answer !== 'string') throw errAPI(200, `${processor}.${name} sent no answer, so the instance may deny that GlideAjax call to this user.`);
  return answer;
}

// Each javascript: expression's value as the query parser evaluates it, '' when it gave none.
export async function evaluateTerms(sdk, expressions) {
  const query = expressions.map(expression => `user_name=javascript:${expression}`).join('^OR');
  const body = await sdk.request(`${sdk.baseURL}/api/now/ui/query_parse/sys_user/map?${new URLSearchParams({ sysparm_query: query })}`, { method: 'GET', readOnly: true });
  const found = new Map();
  const walk = node => {
    if (Array.isArray(node)) return node.forEach(walk);
    if (!node || typeof node !== 'object') return;
    if (node.type === 'comparison' && typeof node.term === 'string') found.set(node.term, node.display_value);
    walk(node.predicates); walk(node.subpredicates);
  };
  walk(body?.result?.predicates);
  return expressions.map(expression => {
    const value = found.get(`user_name=javascript:${expression}`);
    if (typeof value !== 'string') throw errAPI(200, 'The query parser did not return every term it was sent, so no value is reported.');
    return value === 'NULL' ? '' : value;
  });
}

export async function convertZone(sdk, stamp, from, to) {
  const answer = await glideAjax(sdk, 'TimeSpanScheduler', 'scheduleDateTime', { sysparm_dt_tm: stamp, sysparm_include_z_format: 'false', sysparm_current_timezone: from, sysparm_new_timezone: to });
  if (!STAMP.test(answer)) throw errAPI(200, `TimeSpanScheduler converted ${stamp} to "${answer}", which is not a date-time.`);
  return answer;
}

// A date-time in a SimpleDateFormat pattern, for the tokens date and time formats use; null for any other letter.
export function formatStamp(stamp, pattern) {
  const [, y, mo, d, h, mi, s] = stamp.match(/^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})$/);
  const parts = { yyyy: y, yy: y.slice(2), MM: mo, dd: d, HH: h, hh: String(Number(h) % 12 || 12).padStart(2, '0'), mm: mi, ss: s, a: Number(h) < 12 ? 'AM' : 'PM' };
  let known = true;
  const out = pattern.replace(/([A-Za-z])\1*/g, token => parts[token] ?? (known = false));
  return known ? out : null;
}

const denied = error => { if (error?.status === 403) return null; throw error; };

// The system zone and formats, each with where it came from; null when sys_properties cannot be read.
export async function readSystemFormats(sdk) {
  const rows = await sdk.listStrict('sys_properties', { sysparm_query: 'nameINglide.sys.default.tz,glide.sys.date_format,glide.sys.time_format', sysparm_fields: 'name,value', sysparm_limit: '3' }).catch(denied);
  // Every base system has glide.sys.date_format, so a page without it is hidden rows, never the defaults.
  const row = name => rows?.find(entry => entry?.name === name);
  if (!row('glide.sys.date_format')) return null;
  const tz = row('glide.sys.default.tz');
  const [time_zone, time_zone_source] = !tz ? [null, null] : tz.value ? [tz.value, 'system'] : [PLATFORM_DEFAULT_ZONE, 'platform_default'];
  return { time_zone, time_zone_source, date_format: row('glide.sys.date_format').value || PLATFORM_FORMATS.date, time_format: row('glide.sys.time_format')?.value || PLATFORM_FORMATS.time };
}

// A named user's zone and formats as the platform picks them: theirs, else the system's, else the platform's.
export function checkUserName(userName) {
  if (!NAME.test(userName)) throw errUsage('--user takes a user_name, with no ^, =, control character or javascript:.');
  return userName;
}

export async function readUserFormats(sdk, userName, system) {
  checkUserName(userName);
  const [user] = await sdk.listStrict('sys_user', { sysparm_query: `user_name=${userName}`, sysparm_fields: 'user_name,time_zone,date_format,time_format', sysparm_limit: '1' });
  if (!user || String(user.user_name).toLowerCase() !== userName.toLowerCase()) throw errNotFound('user', userName);
  const fallback = system || { time_zone: null, time_zone_source: null, date_format: PLATFORM_FORMATS.date, time_format: PLATFORM_FORMATS.time };
  return {
    user: user.user_name,
    time_zone: user.time_zone || fallback.time_zone,
    time_zone_source: user.time_zone ? 'user' : fallback.time_zone_source,
    date_format: user.date_format || fallback.date_format,
    time_format: user.time_format || fallback.time_format,
  };
}

function literalFlags(input, utc) {
  if (!utc) return [{ code: 'not_parsed', message: 'GlideDateTime could not read this, so it holds no date-time.' }];
  const flags = [];
  const time = input.match(/[ T](\d{1,2})[:.](\d{2})(?:[:.](\d{2}))?/);
  if (time && utc.endsWith(' 00:00:00') && Number(time[1]) + Number(time[2]) + Number(time[3] || 0) > 0) flags.push({ code: 'time_dropped', message: `The time ${time[0].slice(1)} was dropped: only the date was read, so the value is midnight UTC.` });
  const order = input.match(/^(\d{1,2})[/.-](\d{1,2})[/.-]\d{2,4}/);
  if (order && Number(order[1]) <= 12 && Number(order[2]) <= 12 && order[1] !== order[2]) {
    flags.push({ code: 'day_month_order', message: `Read as ${Number(utc.slice(5, 7)) === Number(order[1]) ? 'month' : 'day'} first; a source that writes the other way round means a different date.` });
  }
  return flags;
}

// What each value becomes as a GlideDateTime (a literal) or resolves to now (a gs.* relative date),
// in UTC and in the session's display, and optionally in a named user's zone and formats.
export async function readDateValues(sdk, values, { user, fromUser = false } = {}) {
  if (!values.length) throw errUsage('Name at least one value, such as "2031-02-03 04:05:06" or gs.daysAgoStart(2).');
  if (values.length > MAX_DATE_VALUES) throw errUsage(`Name at most ${MAX_DATE_VALUES} values at a time.`);
  if (fromUser && !user) throw errUsage('--from-user reads each value as --user\'s wall clock, so it needs --user.');
  if (user) checkUserName(user);
  for (const value of values) {
    if (fromUser ? !STAMP.test(value) : !RELATIVE.test(value) && !LITERAL.test(value)) {
      throw errUsage(fromUser
        ? `With --from-user each value is a wall clock as yyyy-MM-dd HH:mm:ss; "${value}" is not.`
        : `"${value}" is neither a date-time literal (letters, digits, spaces and : . / + , - only, up to 40) nor a relative date such as gs.daysAgoStart(2).`);
    }
  }
  const named = user ? await readUserFormats(sdk, user, await readSystemFormats(sdk)) : null;
  if (named && !named.time_zone) throw errUsage(`${named.user} names no time zone and the system time zone could not be read, so their wall clock is unknown.`);
  const toUser = async utc => {
    if (!named || !utc) return {};
    const local = await convertZone(sdk, utc, 'UTC', named.time_zone);
    return { user_local: local, user_display: formatStamp(local, `${named.date_format} ${named.time_format}`) };
  };
  let results;
  if (fromUser) {
    results = [];
    for (const input of values) {
      const utc = await convertZone(sdk, input, named.time_zone, 'UTC');
      const [display] = await evaluateTerms(sdk, [`new GlideDateTime('${utc}').getDisplayValue()`]);
      results.push({ input, kind: 'user_wall_clock', utc, display, user_local: input, user_display: formatStamp(input, `${named.date_format} ${named.time_format}`), flags: [] });
    }
  } else {
    const glide = value => RELATIVE.test(value) ? `new GlideDateTime(${value})` : `new GlideDateTime('${value}')`;
    const expressions = values.flatMap(value => [
      ...(RELATIVE.test(value) ? [value] : []),
      `${glide(value)}.getValue()`, `${glide(value)}.getDisplayValue()`,
    ]);
    const answers = await evaluateTerms(sdk, expressions);
    results = [];
    for (const input of values) {
      const relative = RELATIVE.test(input);
      const returns = relative ? answers.shift() : undefined;
      const [utc, display] = [answers.shift(), answers.shift()];
      if (utc && !STAMP.test(utc)) throw errAPI(200, `The query parser gave "${utc}" as the UTC value of ${input}, which is not a date-time.`);
      const flags = relative
        ? (returns ? [] : [{ code: 'not_evaluated', message: 'The query sandbox gave no value for this function; it may not exist or may be blocked there.' }])
        : literalFlags(input, utc);
      if (relative && returns && STAMP.test(returns) && returns !== utc) flags.push({ code: 'returns_not_utc', message: 'The function returns something other than the UTC value a query compares with.' });
      results.push({ input, kind: relative ? 'relative' : 'literal', ...(relative && { returns }), utc: utc || null, display: display || null, ...await toUser(utc), flags });
    }
  }
  return { values: results, ...(named && { named_user: named }) };
}

export async function resolveSchedule(sdk, identifier) {
  if (!NAME.test(identifier)) throw errUsage('Name a schedule by sys_id or exact name, with no ^, =, control character or javascript:.');
  const rows = await sdk.listStrict('cmn_schedule', { sysparm_query: SYS_ID.test(identifier) ? `sys_id=${identifier}` : `name=${identifier}`, sysparm_fields: 'sys_id,name,time_zone', sysparm_limit: '2' });
  if (!rows.length) throw errNotFound('schedule', identifier);
  if (rows.length > 1) throw errAmbiguous('schedule', rows.map(row => ({ sys_id: row.sys_id, name: row.name })));
  return { sys_id: rows[0].sys_id, name: rows[0].name, time_zone: rows[0].time_zone || null };
}

// "D HH:MM:SS", the GlideDuration string the SLA definition form sends.
export function durationString(hours) {
  const minutes = Math.round(hours * 60);
  if (!Number.isFinite(hours) || hours <= 0 || hours > MAX_HOURS || Math.abs(minutes - hours * 60) > 1e-9) {
    throw errUsage(`--hours takes a positive number of hours, in whole minutes, up to ${MAX_HOURS} (1095 days).`);
  }
  const pad = n => String(n).padStart(2, '0');
  return `${Math.floor(minutes / 1440)} ${pad(Math.floor(minutes % 1440 / 60))}:${pad(minutes % 60)}:00`;
}

// When a span of schedule time that starts now ends, by GlideSchedule.add as the SLA definition form previews it.
export async function addBusinessHours(sdk, schedule, hours) {
  const duration = durationString(hours);
  const answer = await glideAjax(sdk, 'SLADefinitionAJAX', 'validateDurationGetExampleBreach', { sysparm_schedule: schedule.sys_id, sysparm_duration: duration });
  let parsed;
  try { parsed = JSON.parse(answer); } catch { throw errAPI(200, `SLADefinitionAJAX answered "${answer}", which is not JSON.`); }
  if (parsed?.durationMessage) throw errUsage(`The instance refused the duration: ${parsed.durationMessage}`);
  if (typeof parsed?.breachTime !== 'string') throw errAPI(200, 'SLADefinitionAJAX gave no end time.');
  return { duration, message: parsed.breachTime, ends_display: parsed.breachTime.match(/\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?!\s*[AaPp]\.?[Mm])/)?.[0] ?? null };
}
