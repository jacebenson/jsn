import { deferredFamilyDefinition } from '../command-families.js';
import { paCoreNouns } from './pa/core.js';

// jsn pa <noun> <verb>: Performance Analytics. Each area is one module under commands/pa/ that returns its nouns as
// yargs commands; add the module here and its write verbs to the "pa" capabilities in command-families.js.
const AREAS = [paCoreNouns];

export function paCmd(wrap) {
  return {
    ...deferredFamilyDefinition('pa'),
    builder: yargs => {
      yargs.strict();
      for (const area of AREAS) for (const command of area(wrap)) yargs.command(command);
      return yargs.demandCommand(1, 'Specify a pa noun, such as indicators, scores, jobs or audit.');
    },
  };
}
