import { listBehaviors, listFunctions, showBehavior, showFunction } from '../../discovery-functions.js';
import { listCommand, named, off, section, showCommand } from './shared.js';

const functionLine = r => `${r.name} [${r.sys_id}] ${r.port_probe_count ?? 'unknown'} port probe(s)`;
const behaviorLine = r => `${r.name} [${r.sys_id}]`;

export const functionsNouns = () => [
  { noun: 'functions', aliases: ['function'], describe: 'Functionality definitions (discovery_function_def): named lists of port probes a behavior can run', subcommands: [
    listCommand('functions', 'function', 'List functionality definitions with how many port probes each runs', listFunctions, functionLine),
    showCommand('functions', 'function', 'Show a functionality definition: the port probes it runs and the Discovery behaviors that include it', showFunction, d => [
      behaviorLine(d),
      section('Port probes', d.port_probes, r => `${r.name}, scanner ${r.scanner ?? '-'}${r.classifier_table ? ` -> ${r.classifier_table}` : ''}${off(r)}`),
      section('Behaviors that include it', d.behaviors, r => `${r.name ?? r.sys_id ?? '-'}, phase ${r.phase ?? '-'}${off(r)}`),
    ]),
  ] },
  { noun: 'behaviors', aliases: ['behavior'], describe: 'Discovery behaviors (discovery_behavior): which functions run in which phase, on which MID Servers', subcommands: [
    listCommand('behaviors', 'behavior', 'List Discovery behaviors', listBehaviors, behaviorLine),
    showCommand('behaviors', 'behavior', 'Show a Discovery behavior: its functions phase by phase with their MID Servers and criteria, and the schedules that use it', showBehavior, d => [
      behaviorLine(d),
      section('Functions by phase', d.functionalities, r => `${r.phase ?? '-'}: ${named(r.function)}${r.mid_servers.length ? ` on ${r.mid_servers.join(', ')}` : ''}${off(r)}${
        r.criteria?.length && r.match_criteria ? ` (match ${r.match_criteria})` : ''}${(r.criteria ?? []).map(c => `\n     when ${c.name} ${c.operator} ${c.value}${off(c)}`).join('')}`),
      section('Used by', d.used_by, r => `${r.name ?? r.sys_id} (${r.table})${off(r)}`),
    ]),
  ] },
];
