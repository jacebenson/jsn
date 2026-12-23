import { catalogue, examples } from '../../discovery-operations.js';
import { quoteShellArg } from '../../helpers.js';
import { notes, respond } from './shared.js';

const command = (noun, one, describe, phrases) => ({ command: `${noun} [name]`, describe,
  discoveryTasks: [{ phrases, description: `See which ${noun} Discovery patterns really use, most used first` }],
  builder: y => y.positional('name', { type: 'string', describe: `Show real blocks of this ${one}, one per pattern; a custom one goes by its record name` })
    .option('query', { type: 'string', describe: 'Encoded query; only what it matches is counted' })
    .option('limit', { alias: 'l', type: 'number', describe: 'Rows to list, 1 to 100 (default 25); with a name, blocks to show, 1 to 10 (default 3)' }),
  handler: async (argv, app) => {
    if (argv.name !== undefined) {
      const data = await examples(app.sdk, noun, argv.name, argv);
      return respond(app, data, d => [...d.examples.map(e => `${e.pattern.name} > ${e.step ?? '(unnamed step)'} [${e.pattern.sys_id}]\n${e.block.replace(/^/gm, '  ')}\n`), ...(d.more ? [`More patterns use it: ${d.examples.length < 10 ? 'raise --limit, up to 10' : 'pick others with --query'}.`] : []), ...notes(d)].join('\n'),
        `${data.examples.length} example(s) of ${data.name}${data.more ? ', more available' : ''}`);
    }
    const data = await catalogue(app.sdk, noun, argv);
    const wide = Math.max(4, ...data.records.map(r => r.name.length));
    respond(app, data, d => [d.records.length ? [`${'name'.padEnd(wide)}   uses  patterns  example`, ...d.records.map(r => `${r.name.padEnd(wide)}  ${String(r.uses).padStart(5)}  ${String(r.patterns).padStart(8)}  ${r.example}`)].join('\n') : `No ${noun} in use.`, ...notes(d)].join('\n'),
      `${data.records.length < data.total ? `${data.records.length} of ` : ''}${data.total} ${noun} in ${data.patterns_scanned} pattern(s)`,
      data.records.slice(0, 1).map(r => ({ action: 'examples', cmd: `jsn discovery patterns ${noun} ${quoteShellArg(r.name)}`, description: `Real uses of ${r.name}` })));
  } });

export const operationsNouns = () => [{ noun: 'patterns', subcommands: [
  command('operations', 'operation', 'Count the uses of each operation in Discovery pattern steps, or show real blocks of one', ['pattern operation', 'pattern operations']),
  command('strategies', 'parsing strategy', 'Count the uses of each parsing strategy in Discovery pattern steps, or show real blocks of one', ['parsing strategy', 'parsing strategies']),
] }];
