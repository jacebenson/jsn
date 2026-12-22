import { listClassifiers, showClassifier } from '../../discovery-classifiers.js';
import { listCommand, section, showCommand } from './shared.js';

const state = r => `${r.active ? '' : ', inactive'}${r.disabled ? ', disabled' : ''}`;
const line = r => `${r.name} [${r.sys_id}] ${r.kind ?? '-'} -> ${r.table ?? '-'}, order ${r.order ?? '-'}${state(r)}`;
const named = r => r ? r.name ?? r.sys_id : '-';

export const classifiersNouns = () => [{ noun: 'classifiers', aliases: ['classifier'], describe: 'Classifiers (discovery_classy): which class a scanned device gets, and what runs next', subcommands: [
  listCommand('classifiers', 'classifier', 'List classifiers with their kind, target table, order and state', listClassifiers, line),
  showCommand('classifiers', 'classifier', 'Show a classifier: its criteria, the probes and patterns it triggers, the port probes that lead to it, and devices recently given its class', showClassifier, d => [
    line(d),
    section(`Criteria (match ${d.match_criteria ?? '-'})`, d.criteria, r => `${r.name} ${r.operator} ${r.value}`),
    section('Triggers', d.triggers, r => `${r.pattern ? `pattern ${named(r.pattern)} through ` : ''}probe ${named(r.probe)}${r.phase ? `, phase ${r.phase}` : ''}${r.active ? '' : ', inactive'}`),
    section('Port probes that lead here', d.port_probes, r => `${r.name}${r.active ? '' : ', inactive'}`),
    section(`Devices recently classified as ${d.table ?? '-'}`, d.recent_devices, r => `${r.created ?? '-'} ${r.source || '-'} ${named(r.ci)} (${named(r.run)})`),
    ...(d.same_class?.length ? [`Other classifiers that give this class: ${d.same_class.map(r => r.name).join(', ')}`] : []),
  ]),
] }];
