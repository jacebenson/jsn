import { deferredFamilyDefinition } from '../command-families.js';
import { fieldBehaviorHelp } from '../field-behavior.js';
import { errUsage } from '../errors.js';
import { exactOnly, inheritedTableList } from '../inherited-table-list.js';
import { loadHierarchy } from '../table-behavior.js';
import { readTableAudit } from '../table-audit.js';
import { buildDevCmd } from './_generic.js';
import { columnWhy, formatColumnWhy } from '../column-why.js';
import { overrideCommand } from './columns-override.js';
import { FormatAuto, FormatStyled } from '../output.js';
import { CHOICE_LIMIT, rawChoiceValue as raw, readChoiceSets, resolveChoiceColumn } from '../choices.js';
import { displayValue } from '../records-engine.js';

export { CHOICE_LIMIT };

const COLUMN = /^([a-zA-Z0-9_]+)\.([a-zA-Z0-9_]+)$/;

// incident.priority names the column incident inherits from task's dictionary row.
async function resolveColumn(argv, app) {
  const match = COLUMN.exec(argv.identifier);
  if (!match) return argv.identifier;
  const [, table, element] = match;
  // --field prints one stored value, so it keeps the narrow read.
  const column = await resolveChoiceColumn(app.sdk, { table, element, identifier: argv.identifier, collections: argv.field === undefined });
  argv.columnHierarchy = column.hierarchy;
  argv.columnRows = column.rows;
  // The resolving read holds the whole row in display values 'all'; another mode or an explicit non-sys_id selector does its own lookup.
  if (displayValue(argv.displayValues) === 'all' && [undefined, 'sys_id'].includes(argv.identifierField)) argv.resolvedRecord = column.dictionary;
  return raw(column.dictionary.sys_id);
}

// The most specific table with an active choice supplies the whole list; parents are not merged (proved on a PDI).
async function addChoices(record, app, argv) {
  const choice = raw(record.choice);
  if (!choice || choice === '0') return;
  const element = raw(record.element);
  const table = argv.columnHierarchy?.[0] || raw(record.name);
  if (raw(record.choice_table)) {
    record._choices = { table, element, choice_table: raw(record.choice_table), choice_field: raw(record.choice_field) };
    return;
  }
  const block = { table, element, source: null, searched: [], limit: CHOICE_LIMIT, truncated: false, choices: [] };
  record._choices = block;
  try {
    const hierarchy = argv.columnHierarchy ||= (await loadHierarchy(app.sdk, table)).map((node) => node.name);
    const read = await readChoiceSets(app.sdk, { table, element, hierarchy });
    Object.assign(block, { source: read.source, searched: read.searched, truncated: read.truncated, choices: read.choices,
      ...(read.error ? { error: read.error } : {}) });
  } catch (err) {
    block.error = err.message;
  }
}

// The row's own audit flag does not decide whether changes reach sys_audit, so the verdict sits beside it.
async function addAudit(record, app, argv) {
  const field = raw(record.element);
  if (!field) return;
  const hierarchy = argv.columnHierarchy;
  const table = hierarchy?.[0] || raw(record.name);
  try {
    const { audited, reason, override, attribute_disagreements } = (await readTableAudit(app.sdk, table, { field, hierarchy, dictionary: argv.columnRows })).field;
    record._audit = { table, field, audited, reason, ...(override ? { override } : {}), ...(attribute_disagreements ? { attribute_disagreements } : {}) };
  } catch (err) {
    record._audit = { table, field, error: err.message };
  }
}

function whyCommand(wrap) {
  return {
    // Optional so the --table/--field form the parser supports is reachable, and so
    // the <table>.<field> form advertised in this family's help really exists.
    command: 'why [column]',
    describe: 'Explain what makes a field read-only, mandatory or hidden on one record (read-only)',
    builder: (y) => y
      .positional('column', { type: 'string', describe: 'Column as <table>.<field> (e.g. incident.caller_id), or pass --table with --field' })
      .option('record', { type: 'string', describe: 'Record number or sys_id to test conditions against' })
      .option('table', { type: 'string', describe: 'Table name when not using table.field' })
      .option('field', { type: 'string', describe: 'Dictionary element when not using table.field' })
      .option('user', { type: 'string', describe: 'User whose live access to check when access-analyzer (#636) is available' })
      .epilogue([
        'Read-only. Reads the dictionary (inherited rows included), dictionary overrides, UI policy and data policy field actions and write ACLs.',
        'Policy and ACL conditions are tested by reading the record back with sys_id=<id>^<condition> through the Table API.',
        'Client scripts are candidates only and are never executed. ACL rows are configuration evidence, not proof of any user\'s effective access.',
        'Example: jsn columns why incident.caller_id --record INC0000060 --json',
      ].join('\n')),
    handler: wrap(async (argv, app) => {
      app.requireInstance();
      if (!argv.record) throw errUsage('--record is required: pass a record number or sys_id to test conditions against.');
      const data = await columnWhy(app.sdk, {
        column: argv.column,
        table: argv.table,
        field: argv.field,
        recordIdentifier: argv.record,
        user: argv.user,
      });
      const human = [FormatAuto, FormatStyled].includes(app.output.getFormat());
      return app.ok(human ? { ...data, _formatted: formatColumnWhy(data) } : data, {
        summary: `${data.table}.${data.field} on ${data.record.label}: ${data.summary.counts.ui_policies} UI policy, ${data.summary.counts.data_policies} data policy, ${data.summary.counts.write_acls} write ACL, ${data.summary.counts.client_script_candidates} client-script candidate(s)`,
        breadcrumbs: [
          { action: 'behavior', cmd: `jsn tables behavior ${data.table}`, description: 'Inventory the full table configuration' },
          { action: 'columns', cmd: `jsn columns list --table ${data.table}`, description: 'List dictionary entries for the table' },
        ],
      });
    }),
  };
}

// A copy on the table replaces its parent's, so a count of parent rows would overstate what is left out.
const inherited = inheritedTableList('columns', 'sys_dictionary', 'name', { leftOut: exactOnly });

// Tables such as the CMDB classes hold their own copy of each inherited column; the most specific copy is the table's.
function ownColumns(rows, tables) {
  const depth = row => tables.indexOf(raw(row.name));
  const own = new Map();
  for (const row of rows) {
    const key = raw(row.element) || row;
    if (!own.has(key) || depth(row) < depth(own.get(key))) own.set(key, row);
  }
  return [...own.values()];
}

export const columnsCmd = (wrap) => {
  const base = buildDevCmd('columns', 'sys_dictionary', [],
    ['element', 'column_label', 'internal_type', 'mandatory', 'max_length', 'active', 'reference', 'name'],
    wrap, { definition: deferredFamilyDefinition('columns'), singular: 'column', scopeValidation: true, help: fieldBehaviorHelp,
      resolveIdentifier: resolveColumn, identifierRequired: true, onShow: async (record, app, argv) => { await addChoices(record, app, argv); await addAudit(record, app, argv); },
      showDescribe: 'Show a column by <table>.<column> or sys_id, with whether it is audited and a choice field\'s choices',
      listDescribe: 'List columns; with --table, every column of that table, inherited ones and what each references included',
      listLimit: { describe: 'Max records (default 50, or 500 with --table)' },
      listHelp: [
        'Every column of a table, with those it inherits and the table each reference points at: jsn columns list --table incident --json',
        'Only the references to one table: jsn columns list --table incident --query reference=sys_user --json',
      ].join('\n'),
      listOptions: (y) => y
        .option('table', { type: 'string', describe: 'Columns of this table, with those it inherits from the tables it extends' })
        .option('direct-only', { type: 'boolean', default: false, describe: 'With --table: columns defined on this exact table, none inherited' }),
      listFilter: async (argv, app) => {
        const filter = await inherited.listFilter(argv, app);
        if (!filter.data) return filter;
        const { tables } = filter.data;
        const whenEmpty = argv.query || argv.directOnly ? [] : [`No column of ${tables[0]} was returned. Every table has columns, so this account may not be able to read sys_dictionary.`];
        return { ...filter, data: { tables }, whenEmpty, query: `${filter.query}^elementISNOTEMPTY`, limit: 500, fields: ['name', 'element'], copies: tables.length, select: rows => ownColumns(rows, tables) };
      },
      // A reference displays as the target's label; a query needs its table name.
      listRow: record => ({ ...record, reference: raw(record.reference) }),
      extraSubcommands: [{ name: 'why <table>.<field>', description: 'Explain what makes a field read-only, mandatory or hidden on one record (read-only)' },
        { name: 'override <table>.<column>', description: 'Change an inherited column on one table only, previewed first' }] });
  const originalBuilder = base.builder;
  base.builder = (yargs) => originalBuilder(yargs).command(whyCommand(wrap)).command(overrideCommand(wrap));
  return base;
};
