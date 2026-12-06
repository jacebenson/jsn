// Incident priority is derived: the "Priority Lookup" data lookup sets it from impact and urgency
// (dl_u_priority) on every insert and update, so a priority written directly is overwritten.
import { AppError, errUsage, errUsageHint } from './errors.js';

const LOOKUP = 'dl_u_priority';
const raw = value => String(value?.value ?? value ?? '');
const pair = rule => `impact ${rule.impact}, urgency ${rule.urgency}`;

export function checkPriorityInput(data, table, priority) {
  if (Object.hasOwn(data, 'priority')) throw errUsageHint(`priority on ${table} is set from impact and urgency by the priority lookup (${LOOKUP}); a value written directly is overwritten.`,
    'Use --priority N, which writes the impact and urgency that give N, or set -f impact=N -f urgency=N.');
  if (priority !== undefined && !/^\d+$/.test(String(priority))) throw errUsage(`--priority must be a number such as 1, got "${priority}".`);
}

// Puts the impact and urgency that give `priority` into data. An impact or urgency already in data
// narrows the choice; then a rule keeping the record's current impact, then urgency; then rule order.
export async function applyPriority(sdk, priority, data, current = {}) {
  priority = String(priority);
  const rows = await sdk.listStrict(LOOKUP, new URLSearchParams({ sysparm_query: `active=true^priority=${priority}^ORDERBYorder`, sysparm_fields: 'impact,urgency,priority,order', sysparm_display_value: 'false', sysparm_limit: '100' }));
  const rules = rows.filter(row => row && raw(row.priority) === priority && raw(row.impact) && raw(row.urgency))
    .map(row => ({ impact: raw(row.impact), urgency: raw(row.urgency), order: Number(raw(row.order)) }))
    .sort((a, b) => a.order - b.order || a.impact - b.impact || a.urgency - b.urgency);
  const pins = ['impact', 'urgency'].filter(field => data[field] !== undefined);
  const keeps = rule => (rule.impact === raw(current.impact) ? 2 : 0) + (rule.urgency === raw(current.urgency) ? 1 : 0);
  const [rule] = rules.filter(candidate => pins.every(field => String(data[field]) === candidate[field])).sort((a, b) => keeps(b) - keeps(a));
  if (!rule) throw errUsageHint(`No active rule in ${LOOKUP} gives priority ${priority}${pins.length ? ` with ${pins.map(field => `${field} ${data[field]}`).join(' and ')}` : ''}.`,
    `See the rules: jsn records list --table ${LOOKUP} --query active=true --columns impact,urgency,priority,order`);
  Object.assign(data, { impact: rule.impact, urgency: rule.urgency });
  const others = rules.filter(candidate => candidate !== rule);
  return { priority, ...rule, notice: `Priority ${priority} comes from ${pair(rule)} in ${LOOKUP}; jsn wrote impact and urgency, not priority.`
    + (others.length && !pins.length ? ` Also priority ${priority}: ${others.map(pair).join('; ')}; choose one with --priority ${priority} -f impact=N.` : '') };
}

export function checkStoredPriority(record, asked, done) {
  const stored = raw(record?.priority);
  if (stored === asked.priority) return;
  throw new AppError('priority_mismatch', `${done}, but ${stored ? `the instance stored priority ${stored}, not ${asked.priority}` : 'its priority could not be read back'}, after jsn wrote ${pair(asked)}.`,
    'A business rule or another data lookup may also set priority on this table; read the record before relying on its priority. Where priority is not set by the lookup, jsn records update --table incident -f priority=N writes it directly.');
}
