import { listPortProbes } from '../../discovery-portprobes.js';
import { listCommand } from './shared.js';

export const portprobesNouns = () => [{ noun: 'portprobes', aliases: ['portprobe'], describe: 'Port probes (discovery_port_probe): the port scan that comes first, and the classifiers it leads to', subcommands: [
  listCommand('portprobes', 'port probe', 'List port probes with their scanner, classifier table and state', listPortProbes,
    r => `${r.name} [${r.sys_id}] scanner ${r.scanner ?? '-'}${r.classifier_table ? ` -> ${r.classifier_table}` : ''}${r.active ? '' : ', inactive'}`),
] }];
