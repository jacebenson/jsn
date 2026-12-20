import { fieldOption, fieldToShow, showField } from '../show-field.js';
import { enrichRelatedLists, relatedListOptions } from '../related-lists.js';
// Generic command builder for CRUD operations on a ServiceNow table
// Used by incidents, changes, requests, tasks, and most dev subcommands

import { getStringField, formatRecordForDisplay, findOmittedColumns, buildQuerySuffix, resolveFieldsParam, confirmDelete, CONFIRM_FLAG, interactiveList, canPrompt, buildRecordPayload, FIELD_PAIR_HELP, DATE_TIME_WRITE_HELP, verifyWriteBack, reportNotPersisted } from '../helpers.js';
import { getRecord, listRecords, recordListParams, sysIdTieBreak, createRecord, updateRecord, deleteRecord, recordOptions, zoneWarnings, writeZoneMeta } from '../records-engine.js';
import { validateReadQuery, queryDiagnostics, invalidateAfterMutation } from '../query-validate.js';
import { resolveRecord, resolveSysId, unwrapSysId } from '../resolve-record.js';
import { noteWrite } from '../write-output.js';
import { FormatAuto } from '../output.js';
import { declareCapabilities } from '../capabilities.js';
import { checkPriorityInput, applyPriority, checkStoredPriority } from '../priority-lookup.js';
import { checkWriteFields, hideWrittenPasswords } from '../field-check.js';
import { article, plural, listExample } from '../profile-command-definitions.js';

const priorityHelp = 'Priority such as 1, from the instance\'s priority lookup; writes impact and urgency';

export function buildTicketCommands(table, displayName, alias, defaultColumns, stateMap, iconFn, wrap, opts = {}) {
  // Ticket-style CRUD: list/show are reads; create/update/delete mutate.
  // Root-level command only. Registered ticket families carry their identity
  // and capability policy from command-families.js; ad-hoc builds declare here.
  if (!opts.definition) {
    declareCapabilities(displayName, { queryTable: table, mutationContext: 'operational', mutationSubcommands: ['create', 'update', 'delete'] });
  }
  const singular = opts.singular || displayName;
  return {
    ...(opts.definition || {
      command: `${displayName} [subcommand]`,
      aliases: [table, alias],
      describe: `Manage ${displayName} (e.g. "${displayName} list --query priority=1")`,
    }),
    discovery: { table, defaultColumns, benefits: ['Configured list columns', 'Ticket-specific create/update flags'] },
    builder: (yargs) => {
      return yargs
        .command({
          command: 'list',
          aliases: ['ls'],
          describe: `List ${plural(singular)}`,
          builder: (y) => recordOptions(y)
            .option('query', { type: 'string', describe: 'Encoded query' })
            .option('columns', { alias: ['c', 'fields'], type: 'string', describe: 'Comma-separated columns' })
            .option('limit', { alias: 'l', type: 'number', default: 20, describe: 'Max records' })
            .option('offset', { alias: 'o', type: 'number', default: 0, describe: 'Offset for pagination' })
            // Every ticket table extends task, so active=true filters each of them.
            .epilogue(listExample(displayName, defaultColumns, true)),
          handler: wrap(async (argv, app) => {
            const query = argv.query || '';
            const verdict = await validateReadQuery(app, { table, query, refresh: argv['refresh-metadata'] });
            const columns = argv.columns ? argv.columns.split(',') : defaultColumns;
            const limit = argv.limit;
            const offset = argv.offset;

            // Interactive picker in TTY with auto format and no explicit query/offset
            if (canPrompt() && app.output.getFormat() === FormatAuto && !query && offset === 0) {
              const pickerColumns = ['sys_id', 'number', 'short_description', 'state', 'assigned_to'];
              const picked = await interactiveList({
                app, table, singular: displayName.slice(0, -1), columns: pickerColumns, limit,
                labelField: 'number',
                formatLabel: (r) => {
                  let label = `${getStringField(r, 'number')} ${getStringField(r, 'short_description')} | ${getStringField(r, 'state')}`;
                  const assigned = getStringField(r, 'assigned_to');
                  if (assigned) label += ` → ${assigned}`;
                  return label;
                },
                formatValue: (r) => r,
              });
              if (picked === undefined) return; // user cancelled
              if (picked === null) {
                // canPrompt() passed, so null means the table is empty.
                app.ok({
                  table,
                  count: 0,
                  columns: pickerColumns,
                  records: [],
                  pagination: { limit, offset: 0, hasMore: false },
                  context: { instance_url: app.getEffectiveInstance() },
                }, {
                  summary: `0 ${table}(s)`,
                  breadcrumbs: [
                    { action: 'create', cmd: `jsn ${alias} create --description "..."`, description: `Create a new ${displayName}` },
                  ],
                });
                return;
              }

              const record = picked;
              const number = getStringField(record, 'number');
              record._context = {
                instance_url: app.getEffectiveInstance(),
                table,
              };
              app.ok(record, {
                summary: `${displayName.charAt(0).toUpperCase() + displayName.slice(1)} ${number}`,
                breadcrumbs: [
                  { action: 'update', cmd: `jsn ${alias} update ${number} -f state=${opts.stateHint ?? 2}`, description: `Update this ${displayName}` },
                  { action: 'list', cmd: `jsn ${alias} list`, description: `Back to all ${table}` },
                ],
              });
              return;
            }

            const fields = resolveFieldsParam(columns);
            const q = query ? query + '^ORDERBYDESCsys_updated_on' : 'ORDERBYDESCsys_updated_on';
            const params = recordListParams({ limit, offset, fields, query: sysIdTieBreak(q) });

            const records = await listRecords(app.sdk, { table, params, displayValues: argv.displayValues ?? opts.referenceMode });
            const missingColumns = fields ? findOmittedColumns(records, columns) : [];
            const presentColumns = missingColumns.length ? columns.filter(c => !missingColumns.includes(c)) : columns;
            const displayRecords = fields && !argv.displayValues && opts.listProjection !== 'full' ? records.map(r => formatRecordForDisplay(r, presentColumns)) : records;
            const diagnostics = queryDiagnostics(verdict);
            const warnings = [
              ...(missingColumns.length ? [`Column(s) not returned by ServiceNow (non-existent or restricted on ${table}): ${missingColumns.join(', ')}. Run \`jsn columns list --table ${table}\` to inspect valid fields.`] : []),
              ...zoneWarnings(records),
              ...(diagnostics.warnings || []),
            ];

            const breadcrumbs = [
              { action: 'create', cmd: `jsn ${alias} create --description "..."`, description: `Create a new ${displayName}` },
              { action: 'filter', cmd: `jsn ${alias} list --query "priority=1"`, description: 'Filter: critical only' },
            ];

            if (records.length === limit) {
              breadcrumbs.push({
                action: 'next',
                cmd: `jsn ${alias} list --limit ${limit} --offset ${offset + limit}${buildQuerySuffix(query)}`,
                description: `Next page (offset ${offset + limit})`,
              });
            }
            if (offset > 0) {
              breadcrumbs.push({
                action: 'prev',
                cmd: `jsn ${alias} list --limit ${limit} --offset ${Math.max(0, offset - limit)}${buildQuerySuffix(query)}`,
                description: 'Previous page',
              });
            }

            app.ok({
              table,
              count: records.length,
              columns,
              ...(missingColumns.length ? { missing_columns: missingColumns } : {}),
              records: displayRecords,
              pagination: { limit, offset, hasMore: records.length === limit },
              context: { instance_url: app.getEffectiveInstance() },
              ...diagnostics,
              ...(warnings.length ? { warnings } : {}),
            }, {
              summary: `${records.length} ${table}(s)`,
              breadcrumbs,
            });
          }),
        })
        .command({
          command: 'show <number>',
          aliases: ['get'],
          describe: `Show a specific ${singular}`,
          builder: y => {
            const command = relatedListOptions(fieldOption(recordOptions(y)));
            return opts.relationships?.essential?.length ? command.option('essential', { type: 'boolean', default: true, describe: 'Fetch declared essential children; use --no-essential to skip' }) : command;
          },
          handler: wrap(async (argv, app) => {
            const number = argv.number, field = fieldToShow(argv);
            if (field) return showField(app, field, { table, identifier: number, identifierField: argv.identifierField, matchField: opts.identifierField || 'number', resource: displayName });
            const record = await getRecord(app.sdk, { table, identifier: number, identifierField: argv.identifierField, displayValues: argv.displayValues ?? opts.referenceMode, matchField: opts.identifierField || 'number', resource: displayName });
            if (opts.onShow) await opts.onShow(record, app, argv);
            await enrichRelatedLists(record, { table, argv, app });
            record._context = {
              instance_url: app.getEffectiveInstance(),
              table,
            };
            app.ok(record, {
              summary: `${displayName.charAt(0).toUpperCase() + displayName.slice(1)} ${number}`,
              breadcrumbs: [
                { action: 'update', cmd: `jsn ${alias} update ${number} -f state=${opts.stateHint ?? 2}`, description: `Update this ${displayName}` },
                { action: 'list', cmd: `jsn ${alias} list`, description: `Back to all ${table}` },
              ],
            });
          }),
        })
        .command({
          command: 'create',
          describe: `Create a new ${singular}`,
          builder: (y) => recordOptions(y, false)
            .option('description', { alias: 'd', type: 'string', describe: 'Short description' })
            .option('priority', { type: 'string', describe: opts.priorityLookup ? priorityHelp : 'Priority (1-5)' })
            .option('data', { type: 'string', describe: 'JSON data for additional fields' })
            .option('data-file', { type: 'string', describe: 'Read JSON payload from file' })
            .option('data-stdin', { type: 'boolean', describe: 'Read JSON payload from stdin' })
            .option('field', { alias: 'f', type: 'string', array: true, describe: FIELD_PAIR_HELP })
            .epilogue(DATE_TIME_WRITE_HELP),
          handler: wrap(async (argv, app) => {
            const recordData = buildRecordPayload(argv, { required: false });
            if (argv.description) recordData.short_description = argv.description;
            if (opts.priorityLookup) checkPriorityInput(recordData, table, argv.priority);
            else if (argv.priority) recordData.priority = argv.priority;
            if (!recordData.short_description) {
              throw new Error('short_description is required (use --description, -f short_description=..., or --data)');
            }
            const lookup = opts.priorityLookup && argv.priority !== undefined ? await applyPriority(app.sdk, argv.priority, recordData) : null;
            await checkWriteFields(app, table, recordData, { action: 'create' });
            const record = await createRecord(app.sdk, { table, data: recordData });
            invalidateAfterMutation(app, table);
            const sysId = getStringField(record, 'sys_id');
            reportNotPersisted(await verifyWriteBack(app, table, sysId, recordData, record), { action: 'create', table, sysId, app });
            const summary = `Created ${displayName} ${getStringField(record, 'number')}`;
            if (lookup) checkStoredPriority(record, lookup, summary);
            app.ok(await hideWrittenPasswords(app, table, noteWrite(record, { ...recordData, ...(lookup ? { priority: lookup.priority } : {}) })), {
              summary: lookup ? `${summary}. ${lookup.notice}` : summary,
              ...(lookup ? { notice: lookup.notice } : {}),
              breadcrumbs: [
                { action: 'view', cmd: `jsn ${alias} show ${getStringField(record, 'number')}`, description: `View the new ${displayName}` },
              ],
              ...writeZoneMeta(recordData),
            });
          }),
        })
        .command({
          command: 'update <number>',
          describe: `Update ${article(singular)} ${singular}`,
          builder: (y) => (opts.priorityLookup ? recordOptions(y, false).option('priority', { type: 'string', describe: priorityHelp }) : recordOptions(y, false))
            .option('data', { type: 'string', describe: 'JSON data to update' })
            .option('data-file', { type: 'string', describe: 'Read JSON payload from file' })
            .option('data-stdin', { type: 'boolean', describe: 'Read JSON payload from stdin' })
            .option('field', { alias: 'f', type: 'string', array: true, describe: FIELD_PAIR_HELP })
            .epilogue(DATE_TIME_WRITE_HELP),
          handler: wrap(async (argv, app) => {
            const number = argv.number;
            const priority = opts.priorityLookup ? argv.priority : undefined;
            const recordData = buildRecordPayload(argv, { required: priority === undefined });
            if (opts.priorityLookup) checkPriorityInput(recordData, table, priority);
            const current = await resolveRecord(app.sdk, { table, identifier: number, identifierField: argv.identifierField, matchField: opts.identifierField || 'number', resource: displayName, fields: priority === undefined ? ['sys_id'] : ['sys_id', 'impact', 'urgency'], partial: false });
            const lookup = priority !== undefined ? await applyPriority(app.sdk, priority, recordData, current) : null;
            await checkWriteFields(app, table, recordData, { action: 'update' });
            const updated = await updateRecord(app.sdk, { table, record: current, data: recordData });
            invalidateAfterMutation(app, table);
            const sysId = unwrapSysId(current);
            reportNotPersisted(await verifyWriteBack(app, table, sysId, recordData, updated), { action: 'update', table, sysId, app });
            const summary = `Updated ${displayName} ${number}`;
            if (lookup) checkStoredPriority(updated, lookup, summary);
            app.ok(await hideWrittenPasswords(app, table, noteWrite(updated, { ...recordData, ...(lookup ? { priority: lookup.priority } : {}) })), {
              summary: lookup ? `${summary}. ${lookup.notice}` : summary,
              ...(lookup ? { notice: lookup.notice } : {}),
              breadcrumbs: [
                { action: 'view', cmd: `jsn ${alias} show ${number}`, description: `View the updated ${displayName}` },
              ],
              ...writeZoneMeta(recordData),
            });
          }),
        })
        .command({
          command: 'delete <number>',
          describe: `Delete ${article(singular)} ${singular}`,
          builder: (y) => recordOptions(y, false).option('yes', CONFIRM_FLAG),
          handler: wrap(async (argv, app) => {
            const number = argv.number;
            await confirmDelete(app, argv, `Delete ${displayName} ${number}`);
            const sysID = await resolveSysId(app.sdk, { table, identifier: number, identifierField: argv.identifierField, displayValues: argv.displayValues ?? opts.referenceMode, matchField: opts.identifierField || 'number', resource: displayName, partial: false });
            await deleteRecord(app.sdk, { table, record: { sys_id: sysID } });
            invalidateAfterMutation(app, table);
            app.ok({ number, message: `${displayName.charAt(0).toUpperCase() + displayName.slice(1)} deleted` }, {
              summary: `Deleted ${displayName} ${number}`,
            });
          }),
        })

    },
    handler: () => {
      const singular = displayName.endsWith('s') ? displayName.slice(0, -1) : displayName;
      const article = singular.startsWith('a') || singular.startsWith('e') || singular.startsWith('i') || singular.startsWith('o') || singular.startsWith('u') ? 'an' : 'a';
      console.log(`Manage ${displayName} from the ${table} table.`);
      console.log('');
      console.log('Available subcommands:');
      console.log(`  list                  List ${displayName}`);
      console.log(`  show <number or sys_id>  Show ${article} ${singular} by number or sys_id`);
      console.log(`  create                Create ${article} ${singular}`);
      console.log(`  update <identifier>   Update ${article} ${singular}`);
      console.log(`  delete <identifier>   Delete ${article} ${singular}`);
      console.log('');
      console.log(`Run "jsn ${displayName} <command> --help" for details.`);
    }, // Default handler
  };
}
