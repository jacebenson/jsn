import { constrainQuery } from './constrained-query.js';
import { errUsage } from './errors.js';
import { rawFieldValue } from './query-parse.js';
import { inheritedTableQuery, loadHierarchy, tableName } from './table-behavior.js';

const LIMIT = 100;
// Neither global nor a variable model has a sys_db_object row, so neither extends anything.
const tableChain = async (app, requested) => /^(?:global$|var__m_)/.test(requested) ? [requested] : (await loadHierarchy(app.sdk, requested)).map(node => node.name);

const inheritance = (requested, tables) => `${requested} inherits them because it extends ${tables.slice(1).join(', ')}: an active one applies to ${requested} records too, unless ${requested} overrides it.`;

export const exactOnly = (app, { requested, remedy }) => [`Only records on ${requested} itself are listed. If it extends another table, the records it inherits are left out. ${remedy}`];

// What an exact-table list leaves out, counted under the same filter. Unreadable means unknown, so the fallback claims nothing.
async function countLeftOut(app, { table, target, requested, query, remedy, hierarchy }) {
  try {
    const tables = hierarchy || await tableChain(app, requested);
    if (tables.length < 2) return [];
    const rest = query.split('^').filter(clause => clause && clause !== `${target}=${requested}`);
    const rows = await app.sdk.listStrict(table, new URLSearchParams({
      sysparm_query: [`${target}!=${requested}`, inheritedTableQuery(table, tables), ...rest].join('^'),
      sysparm_fields: `sys_id,${target}`, sysparm_limit: String(LIMIT), sysparm_display_value: 'false',
    }));
    if (!rows.length) return [];
    // A full page need not reach every table, so it names them all.
    const on = (rows.length === LIMIT ? tables.slice(1) : tables.filter(name => rows.some(row => rawFieldValue(row[target]) === name))).join(', ');
    if (!on) throw new Error('rows without a table');
    return [`Left out: ${rows.length === LIMIT ? `${LIMIT} or more` : rows.length} on ${on}. ${inheritance(requested, tables)} ${remedy}`];
  } catch {
    return exactOnly(app, { requested, remedy });
  }
}

const listable = (query, target) => { try { constrainQuery(query, `${target}=x`); return true; } catch { return false; } };

// `list --table <table>` for the families whose records a table inherits from the tables it extends.
export function inheritedTableList(family, table, target, { leftOut = countLeftOut } = {}) {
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
        return { warnings: leftOut(app, { table, target, requested: pinned, query,
          remedy: `List both with jsn ${family} list --table ${pinned}, leaving ${target}=${pinned}${listable(query, target) ? '' : ' and clauses that are not field, operator and literal value'} out of --query.` }) };
      }
      const requested = tableName(argv.table);
      if (!requested) throw errUsage('--table takes a table name, for example incident.');
      if (pinned === requested && !argv.directOnly) throw errUsage(`${target}=${pinned} in --query would drop the records ${pinned} inherits. Leave it out, or pass --direct-only.`);
      constrainQuery(argv.query, `${target}=${requested}`);
      const tables = await tableChain(app, requested);
      if (!argv.directOnly) return { query: inheritedTableQuery(table, tables), data: { tables,
        ...(tables.length > 1 ? { note: `Records on ${tables.slice(1).join(', ')} are listed too. ${inheritance(requested, tables)}` } : {}) } };
      return { query: `${target}=${requested}`, data: { tables: [requested] },
        warnings: leftOut(app, { table, target, requested, query, remedy: `List both without --direct-only${pinned ? ` and ${target}=${pinned} in --query` : ''}.`, hierarchy: tables }) };
    },
  };
}
