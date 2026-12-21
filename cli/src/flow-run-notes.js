// Two flow properties that decide how a flow behaves and are easy to miss: who it runs as, and whether its
// record trigger also fires for tables that extend its own. flows show, export, settings, create and update say them.
const plain = value => (value && typeof value === 'object' ? String(value.value ?? '') : String(value ?? ''));
const RECORD_TRIGGERS = new Set(['record_create', 'record_update', 'record_create_or_update']);
// Levels of super_class to follow; deeper than any table hierarchy the platform ships.
const DEPTH = 10;

export const RUN_AS = { user: 'the user who started it', system: 'the system user' };
// sys_hub_flow_base.run_as is a choice of user or system; an empty value takes the field's default, user.
export const runAsOf = value => (plain(value) === 'system' ? 'system' : 'user');

/**
 * The tables a flow's record trigger leaves out: its table's descendants, when run_on_extended is off.
 * `definition` is a ProcessFlow read. Returns null when there is no record trigger, it includes them, or none exist.
 */
export async function childTables(sdk, definition, flowId) {
  const [trigger] = Array.isArray(definition?.triggerInstances) ? definition.triggerInstances : [];
  const type = plain(trigger?.triggerDefinition?.type || trigger?.type || trigger?.trigger_type).toLowerCase();
  if (!RECORD_TRIGGERS.has(type)) return null;
  const input = name => plain((Array.isArray(trigger.inputs) ? trigger.inputs : []).find(entry => entry?.name === name)?.value);
  const table = input('table');
  if (!/^\w+$/.test(table) || ['true', '1'].includes(input('run_on_extended'))) return null;
  const query = Array.from({ length: DEPTH }, (_, level) => `${'super_class.'.repeat(level + 1)}name=${table}`).join('^OR');
  let count = null, error = '';
  try { count = await sdk.aggregateCount('sys_db_object', query, { strict: true }); } catch (failure) { error = failure.message; }
  if (count === 0) return null;
  const fix = `To include them: jsn flows update ${flowId} --data '{"trigger":{"inputs":{"run_on_extended":"true"}}}'`;
  const message = count === null
    ? `The tables that extend ${table} could not be counted (${error}). Records in any of them will not start this flow, because its trigger has run_on_extended off. ${fix}`
    : `Records in the ${count === 1 ? 'table that extends' : `${count} tables that extend`} ${table} will not start this flow, because its trigger has run_on_extended off. ${fix}`;
  return { table, count, message };
}
