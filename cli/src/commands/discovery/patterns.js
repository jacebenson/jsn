import { listCustomOps, listCustomParsers, listPatterns, listPrepost, showCustomOp, showCustomParser, showPattern, showPrepost } from '../../discovery-patterns.js';
import { listCommand, named, off, section, showCommand } from './shared.js';

const patternLine = r => `${r.name} [${r.sys_id}] ${r.type ?? '-'}${r.ci_type ? ` -> ${r.ci_type}` : ''}${off(r)}`;
const prepostLine = r => `${r.name} [${r.sys_id}] ${r.when ?? '-'}${r.execution ? `, ${r.execution}` : ''}, order ${r.order ?? '-'}, ${r.pattern_count ?? 'unknown'} pattern(s)${off(r)}`;
const opLine = r => `${r.name} [${r.sys_id}]${r.pagination ? ' can page' : ''}`;
const parserLine = r => `${r.name} [${r.sys_id}]${r.description ? ` ${r.description}` : ''}`;
const script = d => d.script === null ? 'Script: not read' : `Script:\n${d.script.trim() || '(empty)'}`;

export const patternsNouns = () => [
  { noun: 'patterns', aliases: ['pattern'], describe: 'Discovery patterns (sa_pattern): the steps that identify and explore a device or application', subcommands: [
    { ...listCommand('patterns', 'pattern', 'List Discovery patterns with their type, CI type and state, never their body', listPatterns, patternLine),
      discoveryTasks: [{ phrases: ['discovery pattern', 'discovery patterns'], description: 'List Discovery patterns by name, type or CI type' }] },
    showCommand('patterns', 'pattern', 'Show a Discovery pattern: its pre and post scripts, its CI types, and the classifiers that trigger it, without its body', showPattern, d => [
      patternLine(d),
      section('Pre and post scripts', d.prepost, r => `${r.name}, ${r.when ?? '-'}, order ${r.order ?? '-'}${off(r)}`),
      section('CI types', d.ci_types, r => `${r.ci_type ?? '-'}${r.main ? ' (main)' : ''}`),
      section('Triggered by classifiers', d.triggered_by, r => `${named(r.classifier)}${r.phase ? `, phase ${r.phase}` : ''}${r.probe ? `, through probe ${named(r.probe)}` : ''}${off(r)}`),
      'The body (ndl) is not shown; jsn discovery patterns pull saves it.',
    ]),
  ] },
  { noun: 'prepost', describe: 'Pattern pre and post scripts (sa_pattern_prepost_script): what runs before or after a pattern\'s results are saved', subcommands: [
    listCommand('prepost', 'pre or post script', 'List pattern pre and post scripts with when they run and how many patterns each serves', listPrepost, prepostLine),
    showCommand('prepost', 'pre or post script', 'Show a pattern pre or post script: the patterns it serves, and its script', showPrepost, d => [
      prepostLine(d), section('Patterns it serves', d.patterns, r => `${r.name}${off(r)}`), script(d)]),
  ] },
  { noun: 'customops', aliases: ['customop'], describe: 'Custom pattern operations (sa_custom_operation): steps an instance adds to the built-in ones', subcommands: [
    listCommand('customops', 'custom operation', 'List custom pattern operations', listCustomOps, opLine),
    showCommand('customops', 'custom operation', 'Show a custom pattern operation and its parameters in order', showCustomOp, d => [
      opLine(d), section('Parameters', d.parameters, r => `${r.name}${r.mandatory ? ' (mandatory)' : ''}${r.default_value ? `, default ${r.default_value}` : ''}`)]),
  ] },
  { noun: 'customparsers', aliases: ['customparser'], describe: 'Custom parsing strategies (sa_custom_parsing_strategy): scripts that read a pattern step\'s output', subcommands: [
    listCommand('customparsers', 'custom parser', 'List custom parsing strategies', listCustomParsers, parserLine),
    showCommand('customparsers', 'custom parsing strategy', 'Show a custom parsing strategy with its script', showCustomParser, d => [parserLine(d), script(d)], undefined, false),
  ] },
];
