import fs from 'node:fs';
import { CodeNotFound, errUsage } from '../errors.js';
import { constrainQuery, constrainedQueryHelp } from '../constrained-query.js';
import { enrichRelatedLists, relatedListOptions } from '../related-lists.js';
// Generic table-based CRUD command builder

import { formatRecordForDisplay, findOmittedColumns, getStringField, buildRecordPayload, confirmDelete, CONFIRM_FLAG, interactiveList, canPrompt, cutList, FIELD_PAIR_HELP, quoteShellArg, verifyWriteBack, reportNotPersisted, withDateTimeWriteHelp } from '../helpers.js';
import { checkWriteFields, hideWrittenPasswords } from '../field-check.js';
import { noteWrite } from '../write-output.js';
import { getRecord, listRecords, recordListParams, sysIdTieBreak, createRecord, updateRecord, deleteRecord, recordOptions, zoneWarnings, writeZoneWarnings } from '../records-engine.js';
import { validateReadQuery, queryDiagnostics, invalidateAfterMutation } from '../query-validate.js';
import { unwrapSysId, resolveSysId } from '../resolve-record.js';
import { getCurrentUser, getCurrentApplication } from '../context.js';
import { FormatAuto } from '../output.js';
import { fieldOption, fieldToShow, showField } from '../show-field.js';
import { declareCapabilities } from '../capabilities.js';
import { article, plural, listExample } from '../profile-command-definitions.js';

function buildHints(name, singular, readOnly) {
  const crumbs = [];
  if (!readOnly) {
    crumbs.push({
      action: 'create',
      cmd: `jsn ${name} create -f name=value`,
      description: `Create ${article(singular)} ${singular}`,
    });
  }
  crumbs.push({
    action: 'show',
    cmd: `jsn ${name} show <name_or_sys_id>`,
    description: `Show ${singular} details`,
  });
  return crumbs;
}

function toSingular(name, explicitSingular) {
  if (explicitSingular) return explicitSingular;
  if (name.endsWith('ies')) return name.slice(0, -3) + 'y';
  if (name.endsWith('es') && !name.endsWith('ses')) return name.slice(0, -2);
  if (name.endsWith('s') && !name.endsWith('ss')) return name.slice(0, -1);
  return name;
}

async function getCurrentScope(sdk) {
  try {
    const user = await getCurrentUser(sdk);
    if (!user) return 'global';
    const app = await getCurrentApplication(sdk, user.sys_id);
    return app?.scope || 'global';
  } catch {
    return 'global';
  }
}

async function checkScope(sdk, recordScope) {
  const currentScope = await getCurrentScope(sdk);
  if (currentScope === 'global') return null;
  if (currentScope === recordScope) return null;
  return { currentScope, recordScope };
}

/**
 * Resolve the API scope name from a record's sys_scope reference field.
 * With sysparm_display_value=all, sys_scope is { display_value: "Name", value: "<sys_id>" }.
 * getStringField returns the display_value (human-readable), but we need the API name
 * (e.g. "x_example_app") to compare against getCurrentScope().
 */
async function resolveRecordScope(sdk, record) {
  const sysScope = record['sys_scope'];
  let scopeId;
  if (sysScope && typeof sysScope === 'object' && sysScope.value) {
    scopeId = sysScope.value;
  } else {
    return getStringField(record, 'sys_scope');
  }
  try {
    const scopeRecord = await sdk.get('sys_scope', scopeId);
    return scopeRecord?.scope || 'global';
  } catch {
    return getStringField(record, 'sys_scope');
  }
}

/**
 * Scope guard for update/delete on scoped tables: when scopeValidation is
 * enabled and the record lives outside the current scope, refuse with a
 * "switch scope first" error. Pass the resolved record straight through.
 */
export async function guardScope(sdk, record) {
  const recordScope = await resolveRecordScope(sdk, record);
  const scopeErr = await checkScope(sdk, recordScope);
  if (scopeErr) {
    throw new Error(`record is in scope '${scopeErr.recordScope}', but your current scope is '${scopeErr.currentScope}'. Switch scope first: jsn scopes set ${scopeErr.recordScope}`);
  }
  return record;
}

export function buildDevCmd(name, table, aliases, defaultColumns, wrap, opts = {}) {
  const showFields = opts.showFields !== undefined ? opts.showFields : null;
  const singular = toSingular(name, opts.singular);
  const readOnly = opts.readOnly || false;
  // Registered profile families arrive with their identity and capability
  // policy already declared (command-families.js), so only an ad-hoc build
  // declares its own here.
  if (!opts.definition) {
    declareCapabilities(name, {
      mutationContext: 'table', table,
      mutationSubcommands: readOnly ? [] : ['create', 'update', 'delete'],
    });
  }
  const scopeValidation = opts.scopeValidation || false;
  // A family's own payload keys (tables create's `columns` array) are consumed
  // by its create hook and are not columns, so the field-name check skips them.
  // Only create consumes them: an update sends the same key to the Table API,
  // where it is an unknown column and must be warned about or refused.
  const payloadFields = opts.payloadFields || [];
  const checkPayloadFields = (app, data, action) => checkWriteFields(app, table, data, { action, ownedFields: action === 'create' ? payloadFields : [] });
  const writeWarnings = (record, data) => {
    const warnings = [...(opts.writeWarnings?.(record) || []), ...writeZoneWarnings(data)];
    return warnings.length ? { meta: { warnings } } : {};
  };
  // A named flag sets one field; one with a reference table takes a name or sys_id and writes the raw sys_id,
  // and a file flag reads the field from a file, byte for byte.
  const fieldFlags = Object.entries({ ...(opts.scriptFile ? { 'script-file': { field: 'script', file: true, type: 'string', describe: 'Read the script from a file, byte for byte' } } : {}), ...opts.fieldFlags });
  const withFieldFlags = y => fieldFlags.reduce((y, [flag, { field: _field, reference: _reference, matchField: _matchField, file: _file, ...spec }]) => y.option(flag, spec), y);
  const writePayload = async (argv, app) => {
    const data = buildRecordPayload(argv, { required: !fieldFlags.length });
    for (const [flag, { field, reference, matchField = 'name', file }] of fieldFlags) {
      if (argv[flag] === undefined) continue;
      if (file && field in data) throw errUsage(`Give --${flag} or ${field} in -f/--data, not both. Nothing was written.`);
      if (file) {
        try { data[field] = fs.readFileSync(argv[flag], 'utf8'); }
        catch (error) { throw errUsage(`--${flag}: cannot read ${argv[flag]} (${error.code || error.message}). Nothing was written.`); }
        continue;
      }
      data[field] = reference ? await resolveSysId(app.sdk, { table: reference, identifier: argv[flag], matchField, displayValue: 'false', partial: false, resource: reference }) : argv[flag];
    }
    if (fieldFlags.length && !Object.keys(data).length) throw new Error(`Provide fields with ${fieldFlags.map(([flag]) => `--${flag}`).join(', ')}, -f name=value, or a JSON payload with --data/--data-file/--data-stdin`);
    return data;
  };
  const insertRecord = async (argv, app, recordData) => {
    const record = await createRecord(app.sdk, { table, data: recordData });
    invalidateAfterMutation(app, table);
    const sysId = getStringField(record, 'sys_id');
    reportNotPersisted(await verifyWriteBack(app, table, sysId, recordData, record, { created: true }), { action: 'create', writeMode: 'table', table, sysId, app });
    app.ok(await hideWrittenPasswords(app, table, record), {
      summary: `Created ${singular}`,
      breadcrumbs: [
        { action: 'show', cmd: `jsn ${name} show ${quoteShellArg(getStringField(record, 'name') || getStringField(record, 'sys_id'))}`, description: `View the new ${singular}` },
        ...(typeof opts.createBreadcrumbs === 'function' ? opts.createBreadcrumbs(argv, app) : opts.createBreadcrumbs || []),
      ],
      ...writeWarnings(record, recordData),
    });
  };
  const extraQuery = opts.extraQuery || '';
  const showSummary = opts.showSummary || ((record, id) => `${singular.charAt(0).toUpperCase() + singular.slice(1)}: ${getStringField(record, 'name') || id}`);
  const showBreadcrumbs = opts.showBreadcrumbs || ((record, id) => {
    const crumbs = [
      { action: 'list', cmd: `jsn ${name} list`, description: `Back to all ${name}` },
    ];
    if (!readOnly) {
      crumbs.unshift(
        { action: 'delete', cmd: `jsn ${name} delete ${quoteShellArg(id)}`, description: `Delete this ${singular}` },
        { action: 'update', cmd: `jsn ${name} update ${quoteShellArg(id)} -f name=value`, description: `Update this ${singular}` }
      );
    }
    return crumbs;
  });

  const builder = (yargs) => {
    let y = yargs
      .command({
        command: 'list',
        aliases: ['ls'],
        describe: opts.listDescribe || `List ${plural(singular)}`,
        builder: (y) => {
          const options = opts.listOptions ? opts.listOptions(recordOptions(y)) : recordOptions(y);
          const command = options
            .option('query', { type: 'string', describe: 'Encoded query' })
            .option('columns', { alias: ['c', 'fields'], type: 'string', describe: 'Comma-separated columns' })
            .option('limit', { alias: 'l', type: 'number', ...(opts.listLimit || { default: 50, describe: 'Max records' }) });
          return command.epilogue([listExample(name, defaultColumns), opts.help, opts.listHelp, extraQuery ? constrainedQueryHelp(extraQuery) : ''].filter(Boolean).join('\n'));
        },
        handler: wrap(async (argv, app) => {
          const query = argv.query || '';
          // A command-declared table filter is a fixed literal constraint, like
          // extraQuery: it is applied before user clauses and never bypassed.
          const declared = opts.listFilter ? await opts.listFilter(argv, app) : '';
          const filter = typeof declared === 'string' ? { query: declared } : declared;
          const listFilter = filter.query || '';
          const constrainedQuery = constrainQuery(query, [extraQuery, listFilter].filter(Boolean).join('^'));
          const verdict = await validateReadQuery(app, { table, query, refresh: argv['refresh-metadata'] });
          const columns = argv.columns ? argv.columns.split(',') : defaultColumns;
          const limit = argv.limit ?? filter.limit ?? 50;

          // Interactive picker with pagination
          if (canPrompt() && app.output.getFormat() === FormatAuto && !query && !listFilter) {
            const labelField = opts.labelField || 'name';
            const label = opts.formatLabel || ((r) => {
              const recordName = getStringField(r, labelField) || getStringField(r, 'sys_id');
              const scope = getStringField(r, 'sys_scope') || '';
              return (scope && scope !== 'global') ? `${recordName} [${scope}]` : recordName;
            });
            const picked = await interactiveList({
              app, table, singular, columns: [labelField, 'sys_scope'], limit, query: constrainedQuery,
              labelField,
              message: `Select ${article(singular)} ${singular}`,
              formatLabel: label,
            });
            if (picked === undefined || picked === null) return; // cancelled, or table is empty

            const record = picked;
            const recordName = getStringField(record, labelField) || getStringField(record, 'sys_id');
            record._context = { instance_url: app.getEffectiveInstance(), table };
            const details = await opts.onShow?.(record, app, argv);
            app.ok(record, {
              summary: `${singular.charAt(0).toUpperCase() + singular.slice(1)}: ${recordName}`,
              breadcrumbs: [
                ...(readOnly ? [] : [{ action: 'update', cmd: `jsn ${name} update ${quoteShellArg(recordName)} -f name=value`, description: `Update this ${singular}` }]),
                { action: 'list', cmd: `jsn ${name} list`, description: `Back to all ${name}` },
              ],
              ...(details ? { details } : {}),
            });
            return;
          }

          // Non-interactive: text/table output
          const q = `${constrainedQuery}${constrainedQuery ? '^' : ''}ORDERBYDESCsys_updated_on`;
          const params = recordListParams({ limit: limit > 0 ? (Math.max(limit, filter.limit || 0) + 1) * (filter.copies || 1) : limit, fields: [...new Set(['sys_id', ...columns, ...(filter.fields || [])])], query: sysIdTieBreak(q) });
          const read = await listRecords(app.sdk, { table, params, displayValues: argv.displayValues ?? opts.referenceMode });
          const rows = filter.select ? filter.select(read) : read;
          const { records, cut, more } = cutList(rows, limit);
          const missingColumns = findOmittedColumns(records, columns);
          const presentColumns = missingColumns.length ? columns.filter(c => !missingColumns.includes(c)) : columns;
          const diagnostics = queryDiagnostics(verdict);
          const warnings = [
            ...(missingColumns.length ? [`Column(s) not returned by ServiceNow (non-existent or restricted on ${table}): ${missingColumns.join(', ')}. Run \`jsn columns list --table ${table}\` to inspect valid fields.`] : []),
            ...(await filter.warnings || []),
            ...(records.length ? [] : filter.whenEmpty || []),
            ...(cut.warnings || []),
            ...zoneWarnings(records),
            ...(diagnostics.warnings || []),
          ];
          app.ok({
            table,
            count: records.length,
            columns,
            ...filter.data,
            ...cut,
            ...(missingColumns.length ? { missing_columns: missingColumns } : {}),
            records: argv.displayValues || opts.listProjection === 'full' ? records : records.map(r => formatRecordForDisplay(opts.listRow ? opts.listRow(r) : r, presentColumns)),
            context: { instance_url: app.getEffectiveInstance() },
            ...diagnostics,
            ...(warnings.length ? { warnings } : {}),
          }, {
            summary: `${records.length} ${name}(s)${more}`,
            breadcrumbs: buildHints(name, singular, readOnly),
          });
        }),
      })
      .command({
        command: opts.resolveIdentifier && !opts.identifierRequired ? 'show [identifier]' : 'show <identifier>',
        aliases: ['get'],
        describe: opts.showDescribe || `Show ${article(singular)} ${singular} by name or sys_id`,
        builder: y => {
          const command = relatedListOptions(fieldOption(recordOptions(y)));
          return opts.relationships?.essential?.length ? command.option('essential', { type: 'boolean', default: true,
            describe: 'Fetch profile-declared essential children; --no-essential skips them. Supplementary lists remain lazy.' }) : command;
        },
        handler: wrap(async (argv, app) => {
          const field = fieldToShow(argv);
          const id = opts.resolveIdentifier ? await opts.resolveIdentifier(argv, app) : argv.identifier;
          if (id === undefined) return;
          if (field) return showField(app, field, { table, identifier: id, identifierField: argv.identifierField, matchField: opts.identifierField || 'name', resource: singular });
          // Only restrict sysparm_fields if showFields is explicitly set.
          // Go version fetches all fields for show unless explicitly restricted.
          const fields = (showFields && showFields.length > 0)
            ? [...new Set(['sys_id', ...showFields])]
            : undefined;
          // A resolver that already read the whole row in the show's display values leaves it on argv.resolvedRecord.
          let record = argv.resolvedRecord;
          if (!record) try { record = await getRecord(app.sdk, { table, identifier: id, identifierField: argv.identifierField, displayValues: argv.displayValues ?? opts.referenceMode, matchField: opts.identifierField || 'name', resource: singular, fields }); }
          catch (error) { if (error?.code === CodeNotFound && opts.notFoundHint && !argv.identifierField && !/^[a-f0-9]{32}$/i.test(id)) error.hint = `${error.hint} ${opts.notFoundHint(id)}`.trim(); throw error; }
          record._context = {
            instance_url: app.getEffectiveInstance(),
            table,
          };

          const details = await opts.onShow?.(record, app, argv);
          await enrichRelatedLists(record, { table, argv, app });
          const summary = typeof showSummary === 'function' ? showSummary(record, id) : showSummary;
          const breadcrumbs = typeof showBreadcrumbs === 'function' ? showBreadcrumbs(record, id) : showBreadcrumbs;

          app.ok(record, { summary, breadcrumbs, ...(details ? { details } : {}) });
        }),
      });

    if (!readOnly) {
      y = y
        .command({
          command: 'create',
          describe: `Create a new ${singular}`,
          builder: (y) => {
            const command = withFieldFlags(recordOptions(y, false))
              .option('data', { type: 'string', describe: 'JSON fields' })
              .option('data-file', { type: 'string', describe: 'Read JSON payload from file' })
              .option('data-stdin', { type: 'boolean', describe: 'Read JSON payload from stdin' })
              .option('field', { alias: 'f', type: 'string', array: true, describe: FIELD_PAIR_HELP });
            const extended = opts.createOptions ? opts.createOptions(command) : command;
            return extended.epilogue(withDateTimeWriteHelp(opts.createHelp));
          },
          handler: wrap(async (argv, app) => {
            const recordData = await writePayload(argv, app);
            await opts.validatePayload?.(recordData, app, argv);
            await checkPayloadFields(app, recordData, 'create');
            // A family's create hook gets the plain insert, for the payloads it leaves alone.
            return opts.create ? opts.create(argv, app, recordData, insertRecord) : insertRecord(argv, app, recordData);
          }),
        })
        .command({
          command: 'update <identifier>',
          describe: `Update ${article(singular)} ${singular}`,
          builder: (y) => {
            const command = withFieldFlags(recordOptions(y, false))
              .option('data', { type: 'string', describe: 'JSON fields' })
              .option('data-file', { type: 'string', describe: 'Read JSON payload from file' })
              .option('data-stdin', { type: 'boolean', describe: 'Read JSON payload from stdin' })
              .option('field', { alias: 'f', type: 'string', array: true, describe: FIELD_PAIR_HELP });
            return command.epilogue(withDateTimeWriteHelp(opts.updateHelp));
          },
          handler: wrap(async (argv, app) => {
            const id = argv.identifier;
            const record = await getRecord(app.sdk, { table, identifier: id, identifierField: argv.identifierField, displayValues: argv.displayValues ?? opts.referenceMode, matchField: opts.identifierField || 'name', resource: singular, partial: false });
            if (scopeValidation) {
              await guardScope(app.sdk, record);
            }

            const sysID = unwrapSysId(record);
            const recordData = await writePayload(argv, app);
            await opts.validatePayload?.(recordData, app, argv);
            await checkPayloadFields(app, recordData, 'update');
            if (opts.update) return opts.update(argv, app, recordData, record);
            const updated = await updateRecord(app.sdk, { table, record: { sys_id: sysID }, data: recordData });
            invalidateAfterMutation(app, table);
            reportNotPersisted(await verifyWriteBack(app, table, sysID, recordData, updated, { before: record }), { action: 'update', writeMode: 'table', table, sysId: sysID, app });
            app.ok(await hideWrittenPasswords(app, table, noteWrite(updated, recordData, record)), { summary: `Updated ${singular} ${id}`, ...writeWarnings(updated, recordData) });
          }),
        })
        .command({
          command: 'delete <identifier>',
          describe: `Delete ${article(singular)} ${singular}`,
          builder: (y) => recordOptions(y, false).option('yes', CONFIRM_FLAG),
          handler: wrap(async (argv, app) => {
            const id = argv.identifier;
            const record = await getRecord(app.sdk, { table, identifier: id, identifierField: argv.identifierField, displayValues: argv.displayValues ?? opts.referenceMode, matchField: opts.identifierField || 'name', resource: singular, partial: false });
            if (scopeValidation) {
              await guardScope(app.sdk, record);
            }

            const sysID = unwrapSysId(record);
            const recordName = getStringField(record, 'name') || id;

            await confirmDelete(app, argv, `Delete ${singular} '${recordName}'`);

            await deleteRecord(app.sdk, { table, record: { sys_id: sysID } });
            invalidateAfterMutation(app, table);
            app.ok({ name: recordName, sys_id: sysID, deleted: true }, { summary: `Deleted ${singular} '${recordName}'` });
          }),
        });
    }

    return y.epilogue([listExample(name, defaultColumns), opts.help, extraQuery ? constrainedQueryHelp(extraQuery) : ''].filter(Boolean).join('\n'));
  };

  return {
    ...(opts.definition || {
      command: `${name} [subcommand]`,
      aliases: aliases || [],
      describe: opts.describe || `Manage ${plural(singular)}`,
    }),
    discovery: {
      table,
      defaultColumns,
      benefits: ['Configured list columns', 'Lookup by name or sys_id',
        ...(showFields ? ['Configured show fields'] : []),
        ...(opts.onShow ? ['Additional table-specific show processing'] : [])],
    },
    builder,
    handler: (_argv) => {
      // This handler only runs when no subcommand is matched (the default case).
      // Show help for the subcommands available.
      console.log(`Manage ${name} from the ${table} table.`);
      console.log('');
      console.log('Available subcommands:');
      console.log('  list        List all records');
      console.log('  show        Show record details');
      if (!readOnly) {
        console.log('  create      Create a new record');
        console.log('  update      Update a record');
        console.log('  delete      Delete a record');
      }
      for (const sub of opts.extraSubcommands || []) {
        console.log(`  ${sub.name.padEnd(12)}${sub.description}`);
      }
      console.log(`\nRun "jsn ${name} <command> --help" for details.`);
    },
  };
}
