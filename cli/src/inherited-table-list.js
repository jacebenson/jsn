import { constrainQuery } from './constrained-query.js';
import { errUsage } from './errors.js';
import { inheritedTableQuery, loadHierarchy, tableName } from './table-behavior.js';

// `list --table <table>` for the families whose records a table inherits from the tables it extends.
export function inheritedTableList(family, table, target) {
  return {
    listHelp: [
      `Records on one table, with those it inherits from the tables it extends: jsn ${family} list --table incident --query active=true --json`,
      `--query "${target}=incident" matches that exact table and leaves the inherited records out.`,
      'Records on the global table are in neither: jsn tables behavior incident --json inventories them where they apply.',
    ].join('\n'),
    listOptions: (y) => y
      .option('table', { type: 'string', describe: 'Records on this table and the tables it extends, leaving out records whose inherit flag is off' })
      .option('direct-only', { type: 'boolean', default: false, describe: 'With --table: records on this exact table, none inherited' }),
    listFilter: async (argv, app) => {
      const query = String(argv.query || '');
      const pinned = new RegExp(`(?:^|\\^)${target}=([A-Za-z][A-Za-z0-9_]*)(?=\\^|$)`).exec(query)?.[1];
      if (argv.table === undefined) {
        if (argv.directOnly) throw errUsage('--direct-only needs --table.');
        if (!pinned || pinned === 'global' || /\^(?:OR(?!DERBY)|NQ)/.test(query)) return '';
        return { warnings: [`Only records on ${pinned} itself are listed. If it extends another table, include the records it inherits with jsn ${family} list --table ${pinned}, leaving ${target}=${pinned} out of --query.`] };
      }
      const requested = tableName(argv.table);
      if (!requested) throw errUsage('--table takes a table name, for example incident.');
      if (pinned === requested && !argv.directOnly) throw errUsage(`${target}=${pinned} in --query would drop the records ${pinned} inherits. Leave it out, or pass --direct-only.`);
      constrainQuery(argv.query, `${target}=${requested}`);
      // Neither global nor a variable model has a sys_db_object row, so neither extends anything.
      const hierarchy = /^(?:global$|var__m_)/.test(requested) ? [requested] : (await loadHierarchy(app.sdk, requested)).map(node => node.name);
      const tables = argv.directOnly ? hierarchy.slice(0, 1) : hierarchy;
      return { query: inheritedTableQuery(table, tables), data: { tables } };
    },
  };
}
