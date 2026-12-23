// jsn discovery portprobes: discovery_port_probe.
import { classifiersOfKind } from './discovery-classifiers.js';
import { bool, int, listIds, listed, raw, ref, relatedRows, resolve, sentIds, shown } from './discovery-core.js';

const FIELDS = 'scanner,active,classy,classification_priority,conditional,supplementary';
const portProbe = row => ({ sys_id: raw(row.sys_id), name: shown(row.name), scanner: raw(row.scanner) || null, active: bool(row.active), classifier_table: raw(row.classy) || null,
  priority: int(row.classification_priority), conditional: bool(row.conditional), supplementary: bool(row.supplementary) });

export async function listPortProbes(sdk, options) {
  const { rows, pagination } = await listed(sdk, 'portprobes', FIELDS, options);
  return { records: rows.map(portProbe), pagination };
}

/** Functions whose list of port probes holds this one, and the behaviors that include those functions. */
async function usedBy(related, id) {
  const functions = await related.rows('functions', 'discovery_function_def', `functionalityLIKE${id}`, 'name,functionality', row => listIds(row.functionality).includes(id));
  if (!functions?.length) return { functions, behaviors: functions };
  if (related.cut('functions')) related.mark('behaviors');
  const ids = functions.map(row => raw(row.sys_id));
  const steps = await related.rows('behaviors', 'discovery_functionality', `functionalityIN${ids.join(',')}^ORDERBYphase`, 'behavior,functionality,phase,active', row => ids.includes(raw(row.functionality)));
  return { functions: functions.map(row => ({ sys_id: raw(row.sys_id), name: shown(row.name) })),
    behaviors: steps?.map(row => ({ sys_id: null, name: null, ...ref(row.behavior), function: ref(row.functionality).name, phase: int(row.phase), active: bool(row.active) })) ?? null };
}

export async function showPortProbe(sdk, input, { limit }) {
  const related = relatedRows(sdk, limit);
  const row = await resolve(sdk, 'portprobes', input, `${FIELDS},description,services,triggers_probe,script`);
  const record = portProbe(row);
  const [services, extra, classifiers, used] = await Promise.all([
    related.byId('services', 'cmdb_ip_service', sentIds(row.services), 'name,port,protocol'),
    related.rows('also_triggers', 'trigger_probe_m2m', `port_probe=${record.sys_id}^ORDERBYsys_created_on`, 'port_probe,classification_probe,active', r => raw(r.port_probe) === record.sys_id),
    record.classifier_table ? classifiersOfKind(related, 'classifiers', record.classifier_table) : [],
    usedBy(related, record.sys_id),
  ]);
  return { ...record, description: shown(row.description) || null, has_script: row.script === undefined ? null : !!raw(row.script).trim(),
    services: services?.map(s => ({ sys_id: raw(s.sys_id), name: shown(s.name), port: int(s.port), protocol: raw(s.protocol) || null })) ?? null,
    triggers_probe: ref(row.triggers_probe),
    also_triggers: extra?.map(r => ({ sys_id: raw(r.sys_id), probe: ref(r.classification_probe), active: bool(r.active) })) ?? null, classifiers, ...used, ...related.notes() };
}
