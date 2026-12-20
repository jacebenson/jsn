import { enrichRelatedLists, relatedListOptions } from '../related-lists.js';
import { deferredFamilyDefinition } from '../command-families.js';
import { formatRecordForDisplay, findOmittedColumns, getStringField, buildQuerySuffix, resolveFieldsParam, buildRecordPayload, FIELD_PAIR_HELP, DATE_TIME_WRITE_HELP, confirmDelete } from '../helpers.js';
import { getRecord, listRecords, recordListParams, sysIdTieBreak, createRecord, updateRecord, deleteRecord, recordOptions, zoneWarnings, writeZoneMeta } from '../records-engine.js';
import { validateReadQuery, queryDiagnostics } from '../query-validate.js';
import { resolveSysId } from '../resolve-record.js';
import { checkWriteFields, hideWrittenPasswords } from '../field-check.js';

export function ticketsCmd(wrap) {
  return {
    ...deferredFamilyDefinition('tickets'),
    builder: (yargs) => {
      return yargs
        .command({
          command: 'list',
          aliases: ['ls'],
          describe: 'List tickets',
          builder: (y) => recordOptions(y)
            .option('query', { type: 'string', describe: 'Encoded query (e.g. "active=true^priority=1")' })
            .option('columns', { alias: ['c', 'fields'], type: 'string', describe: 'Comma-separated columns (e.g. "number,short_description,priority")' })
            .option('limit', { alias: 'l', type: 'number', default: 20, describe: 'Max records' })
            .option('offset', { alias: 'o', type: 'number', default: 0, describe: 'Offset' }),
          handler: wrap(async (argv, app) => {
            const columns = argv.columns ? argv.columns.split(',') : ['number', 'short_description', 'state', 'assigned_to'];
            const fields = resolveFieldsParam(columns);
            const verdict = await validateReadQuery(app, { table: 'task', query: argv.query || '' });
            const q = argv.query ? argv.query + '^ORDERBYDESCsys_updated_on' : 'ORDERBYDESCsys_updated_on';
            const params = recordListParams({ limit: argv.limit, offset: argv.offset, fields, query: sysIdTieBreak(q) });
            const records = await listRecords(app.sdk, { table: 'task', params, displayValues: argv.displayValues });
            const missingColumns = fields ? findOmittedColumns(records, columns) : [];
            const presentColumns = missingColumns.length ? columns.filter(c => !missingColumns.includes(c)) : columns;
            const displayRecords = fields && !argv.displayValues ? records.map(r => formatRecordForDisplay(r, presentColumns)) : records;
            const diagnostics = queryDiagnostics(verdict);
            const warnings = [
              ...(missingColumns.length ? [`Column(s) not returned by ServiceNow (non-existent or restricted on task): ${missingColumns.join(', ')}. Run \`jsn columns list --table task\` to inspect valid fields.`] : []),
              ...zoneWarnings(records),
              ...(diagnostics.warnings || []),
            ];
            const breadcrumbs = [
              { action: 'create', cmd: 'jsn tickets create -f "short_description=New ticket"', description: 'Create a new ticket' },
            ];
            if (records.length === argv.limit) {
              breadcrumbs.push({
                action: 'next',
                cmd: `jsn tickets list --limit ${argv.limit} --offset ${argv.offset + argv.limit}${buildQuerySuffix(argv.query)}`,
                description: `Next page`,
              });
            }
            if (argv.offset > 0) {
              breadcrumbs.push({
                action: 'prev',
                cmd: `jsn tickets list --limit ${argv.limit} --offset ${Math.max(0, argv.offset - argv.limit)}${buildQuerySuffix(argv.query)}`,
                description: 'Previous page',
              });
            }
            app.ok({
              table: 'task',
              count: records.length,
              columns,
              ...diagnostics,
              ...(missingColumns.length ? { missing_columns: missingColumns } : {}),
              ...(warnings.length ? { warnings } : {}),
              records: displayRecords,
              pagination: { limit: argv.limit, offset: argv.offset, hasMore: records.length === argv.limit },
              context: { instance_url: app.getEffectiveInstance() },
            }, { summary: `${records.length} ticket(s)`, breadcrumbs });
          }),
        })
        .command({
          command: 'show <number>',
          aliases: ['get'],
          describe: 'Show a ticket',
          builder: y => relatedListOptions(recordOptions(y)),
          handler: wrap(async (argv, app) => {
            const record = await getRecord(app.sdk, { table: 'task', identifier: argv.number, identifierField: argv.identifierField, displayValues: argv.displayValues, matchField: 'number', resource: 'Ticket' });
            await enrichRelatedLists(record, { table: 'task', argv, app });
            app.ok(record, { summary: `Ticket ${argv.number}` });
          }),
        })
        .command({
          command: 'create',
          describe: 'Create a new ticket',
          builder: (y) => recordOptions(y, false)
            .option('data', { type: 'string', describe: 'JSON fields' })
            .option('data-file', { type: 'string', describe: 'Read JSON payload from file' })
            .option('data-stdin', { type: 'boolean', describe: 'Read JSON payload from stdin' })
            .option('field', { alias: 'f', type: 'string', array: true, describe: FIELD_PAIR_HELP })
            .epilogue(DATE_TIME_WRITE_HELP),
          handler: wrap(async (argv, app) => {
            const recordData = buildRecordPayload(argv);
            await checkWriteFields(app, 'task', recordData, { action: 'create' });
            const record = await createRecord(app.sdk, { table: 'task', data: recordData });
            app.ok(await hideWrittenPasswords(app, 'task', record), { summary: `Created ticket ${getStringField(record, 'number')}`, ...writeZoneMeta(recordData) });
          }),
        })
        .command({
          command: 'update <number>',
          describe: 'Update a ticket',
          discoveryTasks: [{
            phrases: ['write work note', 'write work notes', 'add work note', 'add work notes', 'append work notes', 'write a work note', 'add internal note'],
            args: ['--field', 'work_notes=<text>', '--json'],
            description: 'Write a work note to the specified ticket; replace the required number and text placeholders',
          }],
          builder: (y) => recordOptions(y, false)
            .option('data', { type: 'string', describe: 'JSON fields' })
            .option('data-file', { type: 'string', describe: 'Read JSON payload from file' })
            .option('data-stdin', { type: 'boolean', describe: 'Read JSON payload from stdin' })
            .option('field', { alias: 'f', type: 'string', array: true, describe: FIELD_PAIR_HELP })
            .epilogue(DATE_TIME_WRITE_HELP),
          handler: wrap(async (argv, app) => {
            const recordData = buildRecordPayload(argv);
            await checkWriteFields(app, 'task', recordData, { action: 'update' });
            const sysID = await resolveSysId(app.sdk, { table: 'task', identifier: argv.number, identifierField: argv.identifierField, displayValues: argv.displayValues, matchField: 'number', resource: 'Ticket', partial: false });
            const updated = await updateRecord(app.sdk, { table: 'task', record: { sys_id: sysID }, data: recordData });
            app.ok(await hideWrittenPasswords(app, 'task', updated), { summary: `Updated ticket ${argv.number}`, ...writeZoneMeta(recordData) });
          }),
        })
        .command({
          command: 'delete <number>',
          describe: 'Delete a ticket',
          builder: y => recordOptions(y, false).option('force', { type: 'boolean', default: false, describe: 'Skip confirmation after approval' }),
          handler: wrap(async (argv, app) => {
            await confirmDelete(app, argv, `Delete ticket ${argv.number}`);
            const sysID = await resolveSysId(app.sdk, { table: 'task', identifier: argv.number, identifierField: argv.identifierField, displayValues: argv.displayValues, matchField: 'number', resource: 'Ticket', partial: false });
            await deleteRecord(app.sdk, { table: 'task', record: { sys_id: sysID } });
            app.ok({ number: argv.number, message: 'Ticket deleted' }, { summary: `Deleted ticket ${argv.number}` });
          }),
        })

    },
    handler: () => {
      console.log('Query generic tickets from the ticket table.');
      console.log('');
      console.log('Available subcommands:');
      console.log('  list                  List tickets');
      console.log('  show <number or sys_id>  Show a ticket');
      console.log('  create                Create a new ticket');
      console.log('  update <identifier>   Update a ticket');
      console.log('  delete <identifier>   Delete a ticket');
      console.log('');
      console.log('Run "jsn tickets <command> --help" for details.');
    },
  };
}
