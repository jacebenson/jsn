import { errUsage } from './errors.js';

// RELATIVE queries spell days dayofweek; @day@ matches no row.
const UNITS = { m: 'minute', h: 'hour', d: 'dayofweek' };
const ABSOLUTE = /^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2})(?::(\d{2}))?)?$/;

// One reading of --since and --until on sys_created_on: logs list, events list and backlog, email queue, flows executions,
// records deleted and records history.
// --until reads the same values and takes everything on or before the time.
export function timeClause(value, option = 'since') {
  if (value === undefined || value === null) return '';
  const raw = String(value).trim();
  const before = option === 'until';
  const invalid = `--${option} must be a relative window (e.g. 30m, 2h, 7d) or a UTC date/time (YYYY-MM-DD or "YYYY-MM-DD HH:MM:SS").`;
  if (!raw) throw errUsage(invalid);
  const relative = /^(\d+)([mhd])$/i.exec(raw);
  if (relative) {
    const amount = Number(relative[1]);
    if (!Number.isSafeInteger(amount) || amount < 1) {
      throw errUsage(`--${option} relative windows must be a positive integer followed by m, h, or d (e.g. 30m, 2h, 7d).`);
    }
    return `sys_created_onRELATIVE${before ? 'LE' : 'GE'}@${UNITS[relative[2].toLowerCase()]}@ago@${amount}`;
  }
  const absolute = ABSOLUTE.exec(raw);
  if (absolute) {
    const literal = raw.replace('T', ' ');
    const [, year, month, day, hour = '00', minute = '00', second = '00'] = absolute;
    // ServiceNow reads 2026-25-11 or 24:30 as an empty date (every row for >=, none for <=), so a value must read back unchanged.
    if (new Date(Date.UTC(year, month - 1, day, hour, minute, second)).toISOString().slice(0, 19) !== `${year}-${month}-${day}T${hour}:${minute}:${second}`) {
      throw errUsage(`${invalid} ${raw} is not a real date or time.`);
    }
    // A date alone is read as its first second, so --until takes the whole day.
    return `sys_created_on${before ? '<=' : '>='}${before && literal.length === 10 ? `${literal} 23:59:59` : literal}`;
  }
  throw errUsage(invalid);
}
