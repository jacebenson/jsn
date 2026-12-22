// jsn discovery portprobes: discovery_port_probe.
import { bool, int, listed, raw, shown } from './discovery-core.js';

const FIELDS = 'scanner,active,classy,classification_priority,conditional,supplementary,services,triggers_probe';
const portProbe = row => ({ sys_id: raw(row.sys_id), name: shown(row.name), scanner: raw(row.scanner) || null, active: bool(row.active), classifier_table: raw(row.classy) || null,
  priority: int(row.classification_priority), conditional: bool(row.conditional), supplementary: bool(row.supplementary) });

export async function listPortProbes(sdk, options) {
  const { rows, pagination } = await listed(sdk, 'portprobes', FIELDS, options);
  return { records: rows.map(portProbe), pagination };
}
