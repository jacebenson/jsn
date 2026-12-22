import { deferredFamilyDefinition } from '../command-families.js';
import { paCoreNouns } from './pa/core.js';
import { paConfigNouns, paLinkNouns } from './pa/config.js';
import { paWriteNouns } from './pa/write.js';
import { paOperationsNouns } from './pa/operations.js';
import { paSnapshotsNouns } from './pa/snapshots.js';
import { paSignalsNouns } from './pa/signals.js';

// jsn pa <noun> <verb>: Performance Analytics. Each area is one module under commands/pa/ that returns its nouns as
// yargs commands; add the module here and its write verbs to the "pa" capabilities in command-families.js.
// An area returns yargs commands, or { noun, describe, subcommands } entries; entries for one noun are joined, so an
// area can add verbs to a noun another area defines.
const AREAS = [paCoreNouns, paConfigNouns, paLinkNouns, paWriteNouns, paOperationsNouns, paSnapshotsNouns, paSignalsNouns];

function nounCommand(name, describe, subcommands, wrap) {
  return { command: `${name} <subcommand>`, describe,
    builder: y => {
      y.strict();
      for (const sub of subcommands) y.command({ ...sub, handler: wrap(async (argv, app) => { app.requireInstance(); await sub.handler(argv, app); }) });
      return y.demandCommand(1, `Specify a pa ${name} subcommand.`);
    } };
}

export function paCmd(wrap) {
  return {
    ...deferredFamilyDefinition('pa'),
    builder: yargs => {
      yargs.strict();
      const nouns = new Map();
      for (const area of AREAS) {
        for (const entry of area(wrap)) {
          if (!entry.noun) { yargs.command(entry); continue; }
          const noun = nouns.get(entry.noun) || nouns.set(entry.noun, { describe: entry.describe, subcommands: [] }).get(entry.noun);
          noun.describe ||= entry.describe;
          noun.subcommands.push(...entry.subcommands);
        }
      }
      for (const [name, noun] of nouns) yargs.command(nounCommand(name, noun.describe, noun.subcommands, wrap));
      return yargs.demandCommand(1, 'Specify a pa noun, such as indicators, scores, jobs, groups, buckets or audit.');
    },
  };
}
