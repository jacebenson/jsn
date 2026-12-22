import { pullPattern } from '../../discovery-pull.js';
import { buildRerunCommand } from '../../helpers.js';
import { notes, respond } from './shared.js';

const formatPull = d => [`Pattern ${d.pattern.name} [${d.pattern.sys_id}]`, ...d.files.map(f => `${f.path}  ${f.bytes} bytes  ${f.table}.${f.field}${f.pattern_count > 1 ? `, shared by ${f.pattern_count} patterns` : ''}`), 'Write back:', ...d.files.map(f => f.write_back), d.write_back_note, ...notes(d)].join('\n');

export const patternsPullNouns = () => [{ noun: 'patterns', subcommands: [
  { command: 'pull <pattern>', describe: 'Write a pattern\'s NDL and each linked pre/post script to files, with the command that writes each file back',
    builder: y => y.positional('pattern', { type: 'string', describe: 'Pattern name or sys_id' })
      .option('dir', { type: 'string', default: '.', describe: 'Folder to write to, created when missing' })
      .option('overwrite', { type: 'boolean', default: false, describe: 'Replace files already there' })
      .epilogue('Reads the instance only, so it works on a read-only profile; the write-back commands need one that can write. The text is not printed: only each file\'s path, size, table and field.\nExample: jsn discovery patterns pull "Linux Server" --dir ./patterns'),
    handler: async (argv, app) => {
      const data = await pullPattern(app.sdk, argv);
      for (const file of data.files) {
        file.write_back = buildRerunCommand(argv, { rerun: ['records', 'update', '--table', file.table, '--sys-id', file.sys_id, '-f', `${file.field}=@${file.path}`, '--strict'] });
        delete file.sys_id;
      }
      data.write_back_note = 'Add --expect-scope and --expect-update-set to each write-back command, unless your project config names them.';
      if (app.session?.readOnly) data.warnings = [`Profile "${app.session.profileName}" is read-only and refuses the write-back commands. Run them with a --profile that can write to the same instance.`];
      respond(app, data, formatPull, `Wrote ${data.files.length} file(s) of pattern ${data.pattern.name}`);
    } },
] }];
