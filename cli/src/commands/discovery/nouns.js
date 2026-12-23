// One line per module in this folder. Each exports a function that returns { noun, aliases, describe, subcommands }
// entries; commands/discovery.js joins the entries that name the same noun, so a module can add one verb to a noun
// another module defines (it then gives only noun and subcommands).
export { patternsNouns } from './patterns.js';
export { operationsNouns } from './operations.js';
export { classifiersNouns } from './classifiers.js';
export { patternsPullNouns } from './patterns-pull.js';
export { patternsResultsNouns } from './patterns-results.js';
export { patternsTestNouns } from './patterns-test.js';
export { portprobesNouns } from './portprobes.js';
export { functionsNouns } from './functions.js';
export { runsNouns } from './runs.js';
