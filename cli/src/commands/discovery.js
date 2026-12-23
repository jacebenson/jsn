import { deferredFamilyDefinition } from '../command-families.js';
import * as modules from './discovery/nouns.js';

// jsn discovery <noun> <verb>: ITOM Discovery. commands/discovery/nouns.js names the modules; write verbs and each noun's
// table go in the "discovery" entry of command-families.js.
export function discoveryCmd(wrap) {
  const nouns = new Map();
  for (const entry of Object.values(modules).flatMap(module => module(wrap))) {
    const noun = nouns.get(entry.noun) || nouns.set(entry.noun, { subcommands: [] }).get(entry.noun);
    noun.aliases ||= entry.aliases;
    noun.describe ||= entry.describe;
    noun.subcommands.push(...entry.subcommands);
  }
  return {
    ...deferredFamilyDefinition('discovery'),
    discoveryTasks: [{ phrases: ['discovery'], description: 'ITOM Discovery: patterns, classifiers, port probes, functions and behaviors' }],
    builder: yargs => {
      yargs.strict();
      for (const [name, { aliases, describe, subcommands }] of nouns) {
        yargs.command({ command: `${name} <subcommand>`, aliases, describe,
          builder: y => {
            y.strict();
            for (const sub of subcommands) y.command({ ...sub, handler: wrap(async (argv, app) => { app.requireInstance(); await sub.handler(argv, app); }) });
            return y.demandCommand(1, `Specify a discovery ${name} subcommand.`);
          } });
      }
      return yargs.demandCommand(1, `Specify a discovery noun: ${[...nouns.keys()].join(', ')}.`);
    },
  };
}
