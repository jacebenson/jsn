// jsn discovery functions and behaviors. A behavior runs functions phase by phase, each on named MID Servers when its
// criteria match, and a function is a named list of port probes.
import { bool, int, listIds, listed, raw, ref, relatedRows, resolve, sentIds, shown } from './discovery-core.js';

export async function listFunctions(sdk, options) {
  const { rows, pagination } = await listed(sdk, 'functions', 'functionality', options);
  return { records: rows.map(row => ({ sys_id: raw(row.sys_id), name: shown(row.name), port_probe_count: sentIds(row.functionality)?.length ?? null })), pagination };
}

export async function listBehaviors(sdk, options) {
  const { rows, pagination } = await listed(sdk, 'behaviors', 'sys_updated_on', options);
  return { records: rows.map(row => ({ sys_id: raw(row.sys_id), name: shown(row.name), updated: raw(row.sys_updated_on) || null })), pagination };
}

export async function showFunction(sdk, input, { limit }) {
  const related = relatedRows(sdk, limit);
  const row = await resolve(sdk, 'functions', input, 'functionality');
  const id = raw(row.sys_id);
  const [probes, steps] = await Promise.all([
    related.byId('port_probes', 'discovery_port_probe', sentIds(row.functionality), 'name,scanner,classy,active'),
    related.rows('behaviors', 'discovery_functionality', `functionality=${id}^ORDERBYphase`, 'behavior,functionality,phase,active', step => raw(step.functionality) === id),
  ]);
  return { sys_id: id, name: shown(row.name),
    port_probes: probes?.map(p => ({ sys_id: raw(p.sys_id), name: shown(p.name), scanner: raw(p.scanner) || null, classifier_table: raw(p.classy) || null, active: bool(p.active) })) ?? null,
    behaviors: steps?.map(step => ({ sys_id: null, name: null, ...ref(step.behavior), phase: int(step.phase), active: bool(step.active) })) ?? null, ...related.notes() };
}

/** The Discovery records that point at a behavior, through the columns the instance's own dictionary says refer to one. */
async function usedBy(related, id) {
  const columns = await related.rows('used_by', 'sys_dictionary', 'reference=discovery_behavior^ORDERBYname', 'name,element,reference,internal_type', row => raw(row.reference) === 'discovery_behavior', { denied: true, most: 20 });
  if (!columns) return null;
  // discovery_functionality.behavior is always one of them, so without it the dictionary was not readable.
  if (!columns.some(row => raw(row.name) === 'discovery_functionality')) {
    related.warn('What uses this behavior was not read: sys_dictionary does not show which columns refer to discovery_behavior.');
    return null;
  }
  const others = columns.map(row => [raw(row.name), raw(row.element), raw(row.internal_type) === 'glide_list']).filter(([table, column]) => table !== 'discovery_functionality' && /^\w+$/.test(table) && /^\w+$/.test(column));
  const found = await Promise.all(others.map(async ([table, column, many]) => (await related.rows('used_by', table, `${column}${many ? 'LIKE' : '='}${id}`, `name,active,${column}`, row => listIds(row[column]).includes(id), { slow: true, denied: true }))
    ?.map(row => ({ table, sys_id: raw(row.sys_id), name: shown(row.name) || null, active: bool(row.active) }))));
  const rows = found.flatMap(list => list ?? []);
  return rows.length || found.every(Boolean) ? rows : null;
}

export async function showBehavior(sdk, input, { limit }) {
  const related = relatedRows(sdk, limit);
  const row = await resolve(sdk, 'behaviors', input, 'sys_updated_on');
  const id = raw(row.sys_id);
  const [steps, used] = await Promise.all([
    related.rows('functionalities', 'discovery_functionality', `behavior=${id}^ORDERBYphase`, 'behavior,functionality,phase,active,mid_servers,match_criteria', step => raw(step.behavior) === id),
    usedBy(related, id),
  ]);
  steps?.sort((a, b) => (int(a.phase) ?? Infinity) - (int(b.phase) ?? Infinity) || 0);
  const ids = (steps ?? []).map(step => raw(step.sys_id));
  const criteria = ids.length ? await related.rows('criteria', 'discovery_func_criterion', `functionalityIN${ids.join(',')}`, 'functionality,name,operator,value,active', c => ids.includes(raw(c.functionality)), { most: 500 }) : [];
  return { sys_id: id, name: shown(row.name),
    functionalities: steps?.map(step => ({ sys_id: raw(step.sys_id), phase: int(step.phase), function: ref(step.functionality), active: bool(step.active),
      mid_servers: shown(step.mid_servers).split(',').map(name => name.trim()).filter(Boolean), match_criteria: raw(step.match_criteria) || null,
      criteria: criteria?.filter(c => raw(c.functionality) === raw(step.sys_id)).map(c => ({ name: shown(c.name), operator: shown(c.operator), value: shown(c.value), active: bool(c.active) })) ?? null })) ?? null,
    used_by: used, ...related.notes() };
}
