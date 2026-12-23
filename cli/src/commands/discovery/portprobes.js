import { listPortProbes, showPortProbe } from '../../discovery-portprobes.js';
import { listCommand, named, off, section, showCommand } from './shared.js';

const line = r => `${r.name} [${r.sys_id}] scanner ${r.scanner ?? '-'}${r.classifier_table ? ` -> ${r.classifier_table}` : ''}${off(r)}`;

export const portprobesNouns = () => [{ noun: 'portprobes', aliases: ['portprobe'], describe: 'Port probes (discovery_port_probe): the port scan that comes first, and the classifiers it leads to', subcommands: [
  { ...listCommand('portprobes', 'port probe', 'List port probes with their scanner, classifier table and state', listPortProbes, line),
    discoveryTasks: [{ phrases: ['port probe', 'port probes'], description: 'List the port probes a Discovery scan starts with' }] },
  showCommand('portprobes', 'port probe', 'Show a port probe: its ports, the classifiers it leads to, and the functions and behaviors that use it', showPortProbe, d => [
    `${line(d)}${d.description ? `\n${d.description}` : ''}`,
    section('Ports', d.services, r => `${r.port ?? '-'}/${r.protocol ?? '-'} ${r.name}`),
    `Triggers probe: ${d.triggers_probe ? named(d.triggers_probe) : 'none'}`,
    ...(d.also_triggers?.length === 0 ? [] : [section('Also triggers', d.also_triggers, r => `${named(r.probe)}${off(r)}`)]),
    section('Classifiers it leads to', d.classifiers, r => `${r.name} -> ${r.table ?? '-'}, order ${r.order ?? '-'}${off(r)}${r.disabled ? ', disabled' : ''}`),
    section('Functions that use it', d.functions, r => r.name),
    section('Behaviors that use it', d.behaviors, r => `${r.name ?? r.sys_id ?? '-'}, phase ${r.phase ?? '-'}, function ${r.function ?? '-'}${off(r)}`),
  ]),
] }];
