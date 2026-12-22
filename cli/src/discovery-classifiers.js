// jsn discovery classifiers: discovery_classy and the tables that extend it.
import { bool, int, listed, raw, shown } from './discovery-core.js';

const FIELDS = 'sys_class_name,table,order,active,disabled,match_criteria';
const classifier = row => ({ sys_id: raw(row.sys_id), name: shown(row.name), kind: raw(row.sys_class_name) || null, table: raw(row.table) || null, order: int(row.order),
  active: bool(row.active) && !bool(row.disabled), match_criteria: raw(row.match_criteria) || null });

export async function listClassifiers(sdk, options) {
  const { rows, pagination } = await listed(sdk, 'classifiers', FIELDS, options);
  return { records: rows.map(classifier), pagination };
}
