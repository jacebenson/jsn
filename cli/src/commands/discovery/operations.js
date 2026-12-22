import { catalogue, examples } from '../../discovery-operations.js';
import { quoteShellArg } from '../../helpers.js';
import { notes, respond } from './shared.js';

const command = (noun, one, describe) => ({ command: `${noun} [name]`, describe,
  builder: y => y.positional('name', { type: 'string', describe: `Show real examples of this ${one}, one per pattern; a custom one goes by its record name` })
    .option('query', { type: 'string', describe: 'Encoded query on sa_pattern: read only these patterns' })
    .option('limit', { alias: 'l', type: 'number', describe: 'Rows to list, 1 to 100 (default 30); with a name, examples, 1 to 10 (default 3)' }),
  handler: async (argv, app) => {
    if (argv.name !== undefined) {
      const data = await examples(app.sdk, noun, argv.name, argv);
      return respond(app, data, d => [...d.examples.map(e => `${e.pattern.name} > ${e.step ?? '(unnamed step)'} [${e.pattern.sys_id}]\n${e.block.replace(/^/gm, '  ')}\n`), ...(d.more ? ['More patterns use it: raise --limit, up to 10.'] : []), ...notes(d)].join('\n'),
        `${data.examples.length} example(s) of ${data.name}${data.more ? ', more available' : ''}`);
    }
    const data = await catalogue(app.sdk, noun, argv);
    const wide = Math.max(4, ...data.records.map(r => r.name.length));
    respond(app, data, d => [d.records.length ? [`${'name'.padEnd(wide)}   uses  patterns  example`, ...d.records.map(r => `${r.name.padEnd(wide)}  ${String(r.uses).padStart(5)}  ${String(r.patterns).padStart(8)}  ${r.example}`)].join('\n') : `No ${noun} in use.`, ...notes(d)].join('\n'),
      `${data.records.length < data.total ? `${data.records.length} of ` : ''}${data.total} ${noun} in ${data.patterns_scanned} pattern(s)`,
      data.records.slice(0, 1).map(r => ({ action: 'examples', cmd: `jsn discovery patterns ${noun} ${quoteShellArg(r.name)}`, description: `Real uses of ${r.name}` })));
  } });

export const operationsNouns = () => [{ noun: 'patterns', subcommands: [
  command('operations', 'operation', 'Count the operations that Discovery pattern steps run, or show real examples of one'),
  command('strategies', 'parsing strategy', 'Count the parsing strategies that Discovery pattern steps use, or show real examples of one'),
] }];
