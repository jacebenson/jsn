// jsn discovery classifiers: discovery_classy and the tables that extend it.
import { bool, int, listed, raw, ref, relatedRows, resolve, shown } from './discovery-core.js';

const FIELDS = 'sys_class_name,table,order,active,disabled,match_criteria';
const classifier = row => ({ sys_id: raw(row.sys_id), name: shown(row.name), kind: raw(row.sys_class_name) || null, table: raw(row.table) || null, order: int(row.order),
  active: bool(row.active), disabled: bool(row.disabled), match_criteria: raw(row.match_criteria) || null });

export async function listClassifiers(sdk, options) {
  const { rows, pagination } = await listed(sdk, 'classifiers', FIELDS, options);
  return { records: rows.map(classifier), pagination };
}

/** Classifiers of one kind, the table a port probe names. */
export const classifiersOfKind = async (related, key, kind) => (await related.rows(key, 'discovery_classy', `sys_class_name=${kind}^ORDERBYorder`, `name,${FIELDS}`, row => raw(row.sys_class_name) === kind))
  ?.map(row => ({ sys_id: raw(row.sys_id), name: shown(row.name), table: raw(row.table) || null, order: int(row.order), active: bool(row.active), disabled: bool(row.disabled) })) ?? null;

export async function showClassifier(sdk, input, { limit }) {
  const related = relatedRows(sdk, limit);
  const record = classifier(await resolve(sdk, 'classifiers', input, FIELDS));
  const mine = row => raw(row.classy) === record.sys_id;
  const [criteria, triggers, probes, sameClass, devices] = await Promise.all([
    related.rows('criteria', 'discovery_class_criteria', `classy=${record.sys_id}`, 'classy,name,operator,value', mine),
    related.rows('triggers', 'discovery_classifier_probe', `classy=${record.sys_id}^ORDERBYphase`, 'classy,child,pattern,phase,active', mine),
    record.kind ? related.rows('port_probes', 'discovery_port_probe', `classy=${record.kind}`, 'name,classy,active', row => raw(row.classy) === record.kind) : [],
    record.table ? related.rows('same_class', 'discovery_classy', `table=${record.table}^sys_id!=${record.sys_id}`, 'name,table', row => raw(row.table) === record.table) : [],
    record.table ? related.rows('recent_devices', 'discovery_device_history', `classified_as=${record.table}^ORDERBYDESCsys_created_on`, 'source,cmdb_ci,classified_as,status,sys_created_on', row => raw(row.classified_as) === record.table, { slow: true }) : [],
  ]);
  return { ...record,
    criteria: criteria?.map(row => ({ sys_id: raw(row.sys_id), name: shown(row.name), operator: shown(row.operator), value: shown(row.value) })) ?? null,
    triggers: triggers?.map(row => ({ sys_id: raw(row.sys_id), probe: ref(row.child), pattern: ref(row.pattern), phase: raw(row.phase) || null, active: bool(row.active) })) ?? null,
    port_probes: probes?.map(row => ({ sys_id: raw(row.sys_id), name: shown(row.name), active: bool(row.active) })) ?? null,
    // Discovery records the class a device got, never the classifier, so another classifier of the same class may have set it.
    same_class: sameClass?.map(row => ({ sys_id: raw(row.sys_id), name: shown(row.name) })) ?? null,
    recent_devices: devices?.map(row => ({ sys_id: raw(row.sys_id), source: shown(row.source), ci: ref(row.cmdb_ci), run: ref(row.status), created: raw(row.sys_created_on) || null })) ?? null,
    ...related.notes() };
}
