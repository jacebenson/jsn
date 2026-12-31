import { fieldOption, fieldToShow, showField } from '../show-field.js';
import { formatCommandList, formatRecordForDisplay, findOmittedColumns, buildQuerySuffix, buildRecordPayload, parseDataArg, FIELD_PAIR_HELP, getStringField, interactiveList, resolveFieldsParam, checkDerivedFields, confirmAction, confirmDelete, CONFIRM_FLAG, confirmFlag, verifyWriteBack, reportNotPersisted, JOURNAL_ELEMENTS, quoteShellArg, buildRerunCommand, assertSafeExactMatch, withDateTimeWriteHelp } from '../helpers.js';
import { deferredFamilyDefinition } from '../command-families.js';
import { noteWrite } from '../write-output.js';
import { listRecords, recordListParams, sysIdTieBreak, getRecord, createRecord, updateRecord, deleteRecord, zoneWarnings, writeZoneMeta, writeZoneWarnings } from '../records-engine.js';
import { isSysId, resolveRecord, unwrapSysId } from '../resolve-record.js';
import { inferPositionalMatchField } from '../identifier-field.js';
import { findDeletedRecord, restoreDeletedRecord, previewRelatedUndelete, runRelatedUndelete } from '../record-undelete.js';
import { listDeleted, deletedBreadcrumb, formatDeleted } from '../record-deleted.js';
import { errAPI, errUsage, errUsageHint, guardExit, isErrorCode, CodeConfirmationRequired } from '../errors.js';
import { collectCapabilities, queryTable } from '../capabilities.js';
import { LARGE_LIST_HELP } from '../profile-command-definitions.js';
import { IMPERSONATE_HELP } from '../impersonation.js';

function specializedCommandBreadcrumbs(table) {
  const owners = [];
  for (const [name, cap] of collectCapabilities()) {
    if (name === 'records' || name === 'tickets') continue;
    if (queryTable(cap, { _: [name, 'list'] }) === table) owners.push(name);
  }
  if (!owners.length) return [];
  const primary = owners.sort()[0];
  return [{
    action: 'specialized',
    cmd: `jsn ${primary} --help`,
    description: `Specialized command for ${table} (${owners.join(', ')}) — run \`jsn find --table ${table}\` for all options`,
  }];
}
import { exportRecordsXML, xmlExportCap, TABLE_NAME, UPDATE_SET_TABLES, MAX_UNLOAD_BYTES, planUnloadImport, importUnloadXML, countByTable } from '../record-xml.js';
import { newRecordSysId, writeRecordViaImport } from '../record-xml-write.js';
import { checkWriteFields, checkBatchWriteFields, hideWrittenPasswords } from '../field-check.js';
import { splitPasswords } from '../password-mask.js';
import { prepareRecordCapture, captureRecordUpdate } from '../record-capture.js';
import fs from 'node:fs';
import { AmbClient } from '../amb.js';
import { watchRecord } from '../record-watch.js';
import { assertMutationRecordScope, assertMutationScope } from '../intended-context.js';
import { auditHint } from '../table-audit.js';
import { validateReadQuery, assertWriteQuery, queryDiagnostics, invalidateAfterMutation } from '../query-validate.js';
import { previewCascade } from '../delete-cascade.js';
import { recordPipeline, formatRecordPipeline } from '../record-pipeline.js';
import { readEffectiveUpdateSet } from '../context.js';
import { FormatAuto, FormatStyled } from '../output.js';
import { BACKGROUND_SCRIPT_TIMEOUT_SECONDS } from '../sdk.js';

const tableDefaultColumns = {
  incident: ['number', 'short_description', 'priority', 'state', 'assigned_to'],
  change_request: ['number', 'short_description', 'risk', 'state', 'assigned_to'],
  change_task: ['number', 'short_description', 'state', 'assigned_to'],
  problem: ['number', 'short_description', 'priority', 'state', 'assigned_to'],
  sc_request: ['number', 'short_description', 'request_state', 'requested_for'],
  sc_req_item: ['number', 'short_description', 'stage', 'assigned_to'],
  sc_task: ['number', 'short_description', 'state', 'assigned_to'],
  sys_user: ['user_name', 'name', 'email', 'active'],
  sys_user_group: ['name', 'manager', 'email'],
  cmdb_ci: ['name', 'operational_status', 'ip_address'],
  cmdb_ci_server: ['name', 'operational_status', 'ip_address'],
  cmdb_rel_ci: ['parent', 'type', 'child'],
  kb_knowledge: ['number', 'short_description', 'workflow_state', 'author'],
};

// What a table with no preset is asked for: the fields that name a record on most tables, and when it last changed.
// ServiceNow leaves the ones a table lacks out of every row, so the rows say which to show and no metadata is read.
const namingColumns = ['sys_id', 'number', 'name', 'title', 'short_description', 'label', 'sys_updated_on'];

/**
 * Raw sys_id from a reference field (string or {display_value, link, value}).
 */
function refSysId(field) {
  if (!field) return '';
  if (typeof field === 'string') return field;
  if (typeof field === 'object') {
    if (field.value && typeof field.value === 'string') return field.value;
    if (field.link && typeof field.link === 'string') {
      const parts = field.link.split('/');
      return parts[parts.length - 1];
    }
  }
  return '';
}

/**
 * Breadcrumbs from a cmdb_rel_ci record into the cmdb relationships walk.
 */
export function relationshipBreadcrumbs(record) {
  const parentId = refSysId(record.parent);
  const childId = refSysId(record.child);
  const crumbs = [];
  if (childId) {
    crumbs.push({
      action: 'relationships',
      cmd: `jsn cmdb relationships --ci ${childId}`,
      description: "Traverse from this relationship's child CI",
    });
  }
  if (parentId) {
    crumbs.push({
      action: 'impact',
      cmd: `jsn cmdb relationships --ci ${parentId} --impact`,
      description: 'Impact analysis upstream from the parent CI',
    });
  }
  return crumbs;
}

// The XML import writes in system context and skips business rules, so it is
// an opt-in the caller must confirm, the same way `records import` asks for --yes.
function confirmMetadataWrite(argv) {
  if (argv.yes) return;
  throw errUsage('--write-mode metadata writes in system context and skips business rules; pass --yes to confirm the write.');
}

function refusePasswordImport(app, table, data) {
  const { passwords } = splitPasswords(app.sdk, table, data);
  if (passwords) throw errUsageHint(`The XML import stores a password as readable text, so --write-mode metadata cannot set ${Object.keys(passwords).map(field => `"${field}"`).join(', ')}. Nothing was written.`, 'Set the password without --write-mode metadata, and the other fields in a run of their own.');
}

// A tracked table's XML import only captures the supplied fields; after the
// write commits, the platform recaptures the live record into the verified
// update set. Preflight before writing so an unavailable capture path refuses
// with zero writes, and report the record identity if the second stage fails.
async function prepareMetadataCapture(app, table) {
  if (!app.mutationContext?.verified) return null;
  const set = app.mutationContext.update_set;
  try { await prepareRecordCapture(app.sdk, { table, set }); }
  catch (error) { throw errUsage(`Cannot capture the update-set entry for ${table}: ${error.message || error}`); }
  return set;
}

async function finishMetadataCapture(app, { table, sysId, set, action, recordData, mismatches }) {
  if (!set) return;
  try { await captureRecordUpdate(app.sdk, { table, sysId, set, expectedFields: persistedSuppliedFields(recordData, mismatches), supplied: Object.keys(recordData || {}) }); }
  catch (error) { throw errUsage(`Record ${table} ${sysId} was ${action}, but its update-set capture could not be completed and may be partial: ${error.message || error}`); }
}

function persistedSuppliedFields(recordData, mismatches) {
  const failed = new Set(mismatches.map(mismatch => mismatch.field));
  return Object.keys(recordData || {}).filter(field => field !== 'sys_id' && !field.startsWith('sys_')
    && !JOURNAL_ELEMENTS.includes(field) && !failed.has(field));
}

function recordLookup(argv, { allowPositional = false } = {}) {
  const sysId = argv['sys-id'];
  const positional = allowPositional ? argv.record : undefined;
  if (allowPositional) {
    const supplied = [positional !== undefined, sysId !== undefined, argv.identifier !== undefined].filter(Boolean).length;
    if (supplied === 0) {
      throw errUsageHint('Supply a positional record identifier, --sys-id, or --identifier.', `Example: jsn records ${['update', 'delete'].includes(argv._?.[1]) ? argv._[1] : 'show'} INC0010001 --table incident`);
    }
    if (supplied > 1) {
      throw errUsage('Supply only one of a positional record identifier, --sys-id, or --identifier.');
    }
  } else if ((sysId === undefined) === (argv.identifier === undefined)) {
    throw errUsage('Supply exactly one of --sys-id or --identifier.');
  }
  if (sysId !== undefined && argv.identifierField && argv.identifierField !== 'sys_id') throw errUsage('--sys-id cannot be combined with a different --identifier-field.');
  if (positional !== undefined) {
    assertSafeExactMatch(positional);
    const lookup = {
      table: argv.table,
      identifier: positional,
      displayValues: argv.displayValues,
      resource: 'Record',
    };
    if (argv.identifierField) lookup.identifierField = argv.identifierField;
    else if (isSysId(positional)) lookup.identifierField = 'sys_id';
    else lookup.inferMatch = true;
    return lookup;
  }
  return { table: argv.table, identifier: sysId ?? argv.identifier,
    identifierField: sysId !== undefined ? 'sys_id' : (argv.identifierField || 'sys_id'),
    displayValues: argv.displayValues, resource: 'Record' };
}

// A positional record is matched exactly: on --identifier-field when given, else sys_id, number or name as the table has them.
async function inferMatchField(app, argv, lookup) {
  if (lookup.inferMatch) {
    lookup.matchField = await inferPositionalMatchField(app.sdk, argv.table);
    delete lookup.inferMatch;
  }
  return lookup;
}

// `records get|update <table> <record>`, the order records history, versions and revert take. With --table, one positional only.
function tableFromPositionals(argv) {
  let extra = argv._extraPositionals || [];
  if (argv.table === undefined && argv.record !== undefined && (extra.length || argv['sys-id'] !== undefined || argv.identifier !== undefined)) [argv.table, argv.record, extra] = [argv.record, extra[0], extra.slice(1)];
  if (extra.length) throw errUsage(`Unexpected argument${extra.length > 1 ? 's' : ''}: ${extra.join(' ')}. This command takes <table> <record>, or <record> with --table. Quote any value that has spaces.`);
  if (argv.table === undefined) throw errUsageHint('Missing required argument: --table', `Example: jsn records ${argv._?.[1] === 'update' ? 'update incident INC0010001 -f state=2' : 'show incident INC0010001'}`);
}
// A write takes the words before its handler, because the write-context guard reads argv.table first.
function tableBeforeGuard(argv) {
  try { tableFromPositionals(argv); } catch ({ code, message, hint }) { guardExit(argv, { code, message, hint }); }
}

// The command that owns this table's rows (removeRow in command-families.js), built from the
// row's raw values so a refused delete offers a path that previews first. '' when none applies.
async function removeRowHint(app, argv, lookup) {
  const [name, { removeRow } = {}] = [...collectCapabilities()].find(([, caps]) => caps.removeRow && caps.queryTable === argv.table) || [];
  if (!name) return '';
  const only = Object.entries(removeRow.only || {});
  const row = await getRecord(app.sdk, { ...lookup, partial: false, displayValue: 'false', fields: [...removeRow.flags, ...only.map(([field]) => field)] }).catch(() => null);
  const values = removeRow.flags.map(flag => getStringField(row, flag));
  if (!values.every(isSysId) || only.some(([field, value]) => getStringField(row, field) !== value)) return '';
  const cmd = buildRerunCommand(argv, { rerun: [name, removeRow.subcommand, ...removeRow.flags.flatMap((flag, i) => [`--${flag}`, values[i]])] });
  return `${argv.table} rows have their own command, which previews before it writes:\n  ${cmd}\nShow your user its preview, then run the --yes command it prints once they approve.\n`;
}

// A preview's rerun carries the intent flags the preview itself needed.
const intentFlags = argv => [['--expect-scope', argv.expectScope], ['--expect-update-set', argv.expectUpdateSet], ['--expect-domain', argv.expectDomain]].filter(([, value]) => value).flat();

// records delete takes one record. A comma list of sys_ids is refused with the
// delete-many command that previews them, so a caller deleting a set need not loop.
function refuseSeveralDeletes(argv) {
  const ids = [argv.record, argv['sys-id']].filter(value => value !== undefined).flatMap(value => String(value).split(',')).map(value => value.trim());
  if (ids.length < 2 || !ids.every(isSysId)) return;
  const preview = buildRerunCommand(argv, { rerun: ['records', 'delete-many', '--table', argv.table, '--query', `sys_idIN${ids.join(',')}`, ...intentFlags(argv)] });
  throw errUsageHint(`records delete removes one record, and ${ids.length} sys_ids were given. Nothing was deleted.`, `Delete them in one call, which previews them first: ${preview}`);
}

// A batch file is a JSON array of objects, each one record's sys_id and the fields to set on it.
const BATCH_EXAMPLE = 'Example: [{"sys_id":"0123456789abcdef0123456789abcdef","department":"fedcba9876543210fedcba9876543210"}]';
function batchEntries(argv) {
  if (['data', 'data-file', 'data-stdin'].filter(name => argv[name]).length !== 1) throw errUsageHint('Supply exactly one of --data, --data-file or --data-stdin. Nothing was updated.', BATCH_EXAMPLE);
  const parsed = parseDataArg(argv);
  if (!Array.isArray(parsed) || !parsed.length) throw errUsageHint('The batch must be a nonempty JSON array of objects, each one record\'s sys_id and the fields to set on it. Nothing was updated.', BATCH_EXAMPLE);
  const seen = new Set();
  return parsed.map((entry, index) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw errUsageHint(`Entry ${index + 1} is not a JSON object. Nothing was updated.`, BATCH_EXAMPLE);
    const { sys_id: id, ...fields } = entry;
    if (!isSysId(id)) throw errUsageHint(`Entry ${index + 1} has no "sys_id" of 32 hex characters (its keys: ${Object.keys(entry).join(', ') || 'none'}). Nothing was updated.`, BATCH_EXAMPLE);
    if (seen.has(id)) throw errUsage(`Entry ${index + 1} repeats sys_id ${id}; give each record once. Nothing was updated.`);
    seen.add(id);
    if (!Object.keys(fields).length) throw errUsage(`Entry ${index + 1} (${id}) has no fields to set. Nothing was updated.`);
    return { id, fields };
  });
}

// Reads records by sys_id, 100 to a request so the URL stays short; a row nobody asked for means the filter was not applied.
async function readBySysId(app, table, ids, fields, options) {
  const rows = new Map();
  for (let i = 0; i < ids.length; i += 100) {
    const chunk = ids.slice(i, i + 100);
    const page = await listRecords(app.sdk, { table, ...options, params: recordListParams({ query: `sys_idIN${chunk.join(',')}`, limit: chunk.length + 1, fields: ['sys_id', ...fields] }) });
    for (const row of page) {
      if (!chunk.includes(unwrapSysId(row))) throw errAPI(200, `Reading ${table} by sys_id returned a record that was not asked for (${unwrapSysId(row) || 'no sys_id'}), so the read cannot be trusted.`);
      rows.set(unwrapSysId(row), row);
    }
  }
  return rows;
}

// The platform's delete ACL for sys_update_set runs a script and refuses any set
// that is current, Default, or still holds customer updates. State, role and
// security_admin elevation do not enter into it, so name the actual blocker and
// the only path that removes it instead of sending the operator to elevate.
const UPDATE_SET_DELETE_ACL = 'The platform update set delete ACL allows deleting a set only when it is not the current update set, is not a Default set, and has no customer updates (sys_update_xml rows). This is not a role or security_admin elevation problem, and the state (including Ignore) does not change it.';

async function explainUpdateSetDelete(app, argv, lookup, error) {
  if (argv.table !== 'sys_update_set' || error?.status !== 403
    || !/ACL Exception Delete Failed due to security constraints/.test(String(error.message || ''))) return error;
  let record = null;
  try {
    record = await getRecord(app.sdk, { ...lookup, partial: false, displayValue: 'false', fields: ['sys_id', 'name', 'state', 'is_default'] });
  } catch { /* the delete error still stands */ }
  const id = unwrapSysId(record) || (isSysId(lookup.identifier) ? lookup.identifier : '');
  const isDefault = getStringField(record, 'is_default') === 'true';
  let members = null;
  if (id) {
    try { members = await app.sdk.aggregateCount('sys_update_xml', `update_set=${id}`); } catch { /* leave unknown */ }
  }
  const notes = [];
  if (isDefault) {
    notes.push('This set is a Default update set; the platform never allows deleting one.');
  } else if (members > 0) {
    notes.push(`This set still holds ${members} customer update(s) (sys_update_xml rows), which is what the ACL refuses on. Delete those updates first, then retry this delete:\n  jsn records delete-many --table sys_update_xml --query ${quoteShellArg(`update_set=${id}`)} --expect-count ${members} --yes`);
  } else if (members === 0 && id) {
    let current = '';
    try { current = (await readEffectiveUpdateSet(app.sdk)).sys_id; } catch { /* leave unknown */ }
    notes.push(current === id
      ? 'This set is your current update set; select another with jsn updatesets set, then retry.'
      : `This set has no customer updates and is not Default or the current update set, so the ACL script is not what refused; inspect the ACLs with: jsn access-analyzer check --table sys_update_set --record ${id} --operations delete`);
  }
  error.hint = [notes.join(' '), UPDATE_SET_DELETE_ACL].filter(Boolean).join(' ');
  return error;
}

export function recordsCmd(wrap) {
  return {
    ...deferredFamilyDefinition('records'),
    builder: (yargs) => {
      return yargs
        .command({
          command: 'list',
          describe: 'List records from a table',
          builder: (y) => y
            .option('table', { type: 'string', demandOption: true, describe: 'Table name' })
            .option('sys-id', { type: 'string', describe: 'Record sys_id (filters to a single record)' })
            .option('query', { type: 'string', describe: 'Encoded query (e.g. "nameLIKEincident" or "active=true")' })
            .option('refresh-metadata', { type: 'boolean', default: false, describe: 'Refresh table metadata used to validate --query (five-minute cache)' })
            .option('columns', { alias: ['c', 'fields'], type: 'string', describe: 'Comma-separated columns (e.g. "number,short_description")' })
            .option('limit', { type: 'number', default: 20, describe: 'Max records' })
            .option('offset', { type: 'number', default: 0, describe: 'Offset' })
            .option('display-values', { type: 'string', choices: ['raw', 'display', 'both'], describe: 'Reference values: raw, display or both' })
            .option('count', { type: 'boolean', default: true, describe: 'Include the total-matching count (use --no-count to opt out)' })
            .epilogue([
              'In an interactive terminal with automatic output, browse a picker (10 visible items).',
              'Use arrow keys to browse, type to search sys_id on the server, scroll to load more,',
              'and press Enter to select or Esc to cancel. --sys-id skips the picker.',
              'Use --json for noninteractive structured output; pipes and explicit formats also skip the picker.',
              LARGE_LIST_HELP,
              'Example: jsn records list --table incident --query "active=true" --limit 5 --json',
              'JSON shape (abbreviated): {"ok":true,"data":{"records":[{"sys_id":"...","number":"INC0010001"}]},...}',
              'Records are at data.records; fields are directly on each record (e.g. record.number).',
              'Array only: jsn records list --table incident --get data.records',
              'Without --columns, common tables such as incident list their usual columns; any other table lists sys_id and those of',
              'number, name, title, short_description, label and sys_updated_on that it has.',
              'Discover fields with: jsn columns list --table incident',
              'Date-times print in the user\'s time zone (a warning names the offset); --display-values raw prints them in UTC.',
              IMPERSONATE_HELP,
            ].join('\n')),
          handler: wrap(async (argv, app) => {
            const table = argv.table;
            const chosen = argv.columns ? argv.columns.split(',') : tableDefaultColumns[table];
            const requested = chosen || namingColumns;
            let query = argv.query || '';
            const verdict = await validateReadQuery(app, { table, query: argv.query || '', refresh: argv['refresh-metadata'] });

            // If --sys-id is provided, append it to the query
            if (argv['sys-id']) {
              if (query) query += '^';
              query += `sys_id=${argv['sys-id']}`;
            }

            // Interactive picker (only when no --sys-id filter, otherwise go straight to results)
            if (!argv['sys-id']) {
              const picked = await interactiveList({
                app, table, singular: 'record', columns: requested, limit: argv.limit, query, labelField: 'sys_id',
                formatLabel: r => {
                  // Relationship rows read best as "parent <type> child [sys_id]"
                  if (table === 'cmdb_rel_ci') {
                    const parent = getStringField(r, 'parent');
                    const type = getStringField(r, 'type') || 'Related to';
                    const child = getStringField(r, 'child');
                    return `${parent || '?'} ${type} ${child || '?'} [${getStringField(r, 'sys_id')}]`;
                  }
                  const cols = tableDefaultColumns[table] || (chosen ? ['sys_id'] : namingColumns.filter(c => c in r));
                  return cols.map(c => `${c}: ${getStringField(r, c) || '-'}`).join(' | ');
                },
              });
              if (picked) {
                picked._context = { instance_url: app.getEffectiveInstance(), table };
                const crumbs = table === 'cmdb_rel_ci' ? relationshipBreadcrumbs(picked) : [];
                return app.ok(picked, {
                  summary: `Record from ${table}`,
                  ...(crumbs.length ? { breadcrumbs: crumbs } : {}),
                });
              }
            }

            // Text/table fallback (or sys-id direct lookup)
            const fields = chosen ? resolveFieldsParam(chosen) : namingColumns.join(',');
            const params = recordListParams({ limit: argv['sys-id'] ? 1 : argv.limit, offset: argv.offset, fields, query: sysIdTieBreak(query) });
            const responseMetadata = {};
            const records = await listRecords(app.sdk, { table, params, displayValues: argv.displayValues, responseMetadata });
            const columns = chosen || namingColumns.filter(c => c === 'sys_id' || records.some(r => c in r));
            const missingColumns = fields ? findOmittedColumns(records, columns) : [];
            const presentColumns = missingColumns.length ? columns.filter(c => !missingColumns.includes(c)) : columns;
            const displayRecords = fields && !argv.displayValues ? records.map(r => formatRecordForDisplay(r, presentColumns)) : records;

            // include_counts: default opt-in on every list. Opt out per-profile
            // (config include_counts:false) or per-invocation (--no-count).
            const profile = (app.config.profiles || {})[app.config.activeProfile || app.config.defaultProfile] || {};
            const countsOn = argv.count !== false && profile.include_counts !== false;
            let total;
            if (countsOn && !argv['sys-id']) {
              total = responseMetadata.total;
              if (total === undefined) {
                try { total = await app.sdk.aggregateCount(table, query); } catch { total = undefined; }
              }
            }

            const breadcrumbs = [
              ...specializedCommandBreadcrumbs(table),
              { action: 'create', cmd: `jsn records create --table ${table} -f name=value`, description: 'Create a new record' },
              { action: 'filter', cmd: `jsn records list --table ${table} --query "priority=1"`, description: 'Filter: priority 1 only' },
              { action: 'columns', cmd: `jsn columns list --table ${table}`, description: 'View available columns' },
            ];
            if (argv['sys-id']) {
              breadcrumbs.unshift({
                action: 'get',
                cmd: `jsn records get --table ${table} --sys-id ${argv['sys-id']}`,
                description: 'Get full record details',
              });
            }
            if (records.length === argv.limit) {
              breadcrumbs.push({
                action: 'next',
                cmd: `jsn records list --table ${table} --limit ${argv.limit} --offset ${argv.offset + argv.limit}${buildQuerySuffix(argv.query)}`,
                description: `Next page`,
              });
            }
            if (argv.offset > 0) {
              breadcrumbs.push({
                action: 'prev',
                cmd: `jsn records list --table ${table} --limit ${argv.limit} --offset ${Math.max(0, argv.offset - argv.limit)}${buildQuerySuffix(argv.query)}`,
                description: 'Previous page',
              });
            }
            const diagnostics = queryDiagnostics(verdict);
            const warnings = [
              ...(missingColumns.length ? [`Column(s) not returned by ServiceNow (non-existent or restricted on ${table}): ${missingColumns.join(', ')}. Run \`jsn columns list --table ${table}\` to inspect valid fields.`] : []),
              ...auditHint(table, query, columns),
              ...zoneWarnings(records),
              ...(diagnostics.warnings || []),
            ];
            app.ok({
              table,
              count: records.length,
              columns,
              ...(missingColumns.length ? { missing_columns: missingColumns } : {}),
              records: displayRecords,
              pagination: { limit: argv.limit, offset: argv.offset, ...(total != null ? { total, hasMore: argv.offset + argv.limit < total } : {}) },
              context: { instance_url: app.getEffectiveInstance() },
              ...diagnostics,
              ...(warnings.length ? { warnings } : {}),
            }, {
              summary: `${records.length} record(s) from ${table}${total != null ? ` of ${total}` : ''}`,
              breadcrumbs,
            });
          }),
        })
        .command({
          command: 'watch',
          describe: 'Stream change events for one record, or every record matching a query, through ServiceNow AMB record watchers',
          builder: (y) => y
            .option('table', { type: 'string', demandOption: true, describe: 'Table name' })
            .option('sys-id', { type: 'string', describe: 'Record sys_id' })
            .option('query', { type: 'string', describe: 'Encoded query: watch every matching record (e.g. "priority=1^active=true")' })
            .option('operation', { type: 'string', choices: ['insert', 'update', 'delete'], describe: 'Only emit this kind of change' })
            .option('on-change', { type: 'string', describe: 'Only emit changes to one of these comma-separated fields (e.g. "state,assigned_to")' })
            .option('identifier', { type: 'string', describe: 'Identifier value; use --identifier-field number/name/etc for human identifiers' })
            .option('identifier-field', { type: 'string', describe: 'Exact identifier field (default sys_id); disambiguates names and legacy sys_ids' })
            .option('timeout', { type: 'number', default: 0, describe: 'Stop after this many seconds (0 = until interrupted)' })
            .option('max-events', { type: 'number', default: 0, describe: 'Stop after this many change events (0 = unlimited)' })
            .option('state', { type: 'string', choices: ['auto', 'always', 'never'], default: 'auto', describe: 'Fetch current record state after an event: auto (only when the notification lacks detail), always, never' })
            .option('fields', { type: 'string', describe: 'Comma-separated fields for the fetched state (default all readable fields)' })
            .option('reconnect', { type: 'boolean', default: true, describe: 'Reconnect after a dropped connection and report the gap; use --no-reconnect to fail fast' })
            .option('poll-timeout', { type: 'number', default: 60000, describe: 'Long-poll hold timeout in milliseconds (advanced)' })
            .epilogue([
              'Emits newline-delimited JSON events (type record_change, gap, subscribed, reconnected, watch_summary) with --json or when piped; a --query that cannot be fully verified first emits query_validation.',
              'The notification is emitted as the event; a fetched record is attached separately as event.state (source: "fetched").',
              'Record watchers are best effort: after a reconnect the stream reports a gap and does not replay missed events.',
              'Needs a ServiceNow UI session, which jsn opens from basic, OAuth or browser (gck) profiles. Not a durable queue or scheduler.',
              'Example: jsn records watch --table incident --sys-id <sys_id> --timeout 300 --json',
              'Example: jsn records watch --table incident --identifier INC0010001 --identifier-field number --max-events 1 --json',
              'Example: jsn records watch --table incident --query "priority=1^active=true" --operation update --on-change state,assigned_to --timeout 300 --json',
            ].join('\n')),
          handler: wrap(async (argv, app) => {
            const query = argv.query;
            const onChange = argv['on-change'] === undefined ? [] : argv['on-change'].split(',').map(field => field.trim()).filter(Boolean);
            if (argv['on-change'] !== undefined && !onChange.length) throw errUsage('--on-change needs at least one field name.');
            let sysID = null;
            if (query !== undefined) {
              if (argv['sys-id'] !== undefined || argv.identifier !== undefined || argv.identifierField !== undefined) throw errUsage('--query watches every matching record; it cannot be combined with --sys-id, --identifier or --identifier-field.');
              if (!query.trim()) throw errUsage('--query needs an encoded query, for example "priority=1^active=true".');
              // A misspelt field must not silently widen or empty the channel: refuse what is invalid, report what is unverified.
              const { query_validation: validation, warnings = [] } = queryDiagnostics(await validateReadQuery(app, { table: argv.table, query, refresh: argv['refresh-metadata'] }));
              if (validation) app.output.writeEvent({ type: 'query_validation', ...validation, warnings }, { line: (warnings.length ? warnings : validation.diagnostics.map(item => item.message)).map(warning => `⚠ ${warning}`).join('\n') });
            } else {
              if (argv['sys-id'] === undefined && argv.identifier === undefined) throw errUsage('Supply exactly one of --sys-id, --identifier or --query.');
              const record = await resolveRecord(app.sdk, { ...recordLookup(argv), fields: ['sys_id'] });
              sysID = unwrapSysId(record);
              if (!sysID) throw errUsage('The matched record has no readable sys_id; check field ACLs before retrying.');
            }
            const stateFields = argv.fields ? argv.fields.split(',').filter(Boolean) : null;

            const controller = new AbortController();
            const cancel = () => controller.abort();
            process.once('SIGINT', cancel);
            process.once('SIGTERM', cancel);

            const emit = (data, line) => app.output.writeEvent(data, { line });
            // A live record-watcher notification carries `record`: a map of the
            // fields that changed plus sys_* audit fields. It does not carry the
            // `changes` array. Render the changed fields so human output names
            // what moved; the values are current, because the platform does not
            // send the previous value.
            const describeRecord = record => Object.entries(record && typeof record === 'object' ? record : {})
              .filter(([field]) => !field.startsWith('sys_'))
              .slice(0, 5)
              .map(([field, entry]) => {
                const value = entry && typeof entry === 'object' ? (entry.display_value ?? entry.value) : entry;
                return `${field}: ${value === '' || value == null ? '(empty)' : value}`;
              })
              .join(', ');
            const formatEventLine = event => {
              if (event.type === 'record_change') {
                const id = event.display_value || event.sys_id;
                const changes = (event.changes || [])
                  .filter(c => c.value !== undefined || c.previous_value !== undefined || c.display_value !== undefined)
                  .map(c => `${c.field}: ${c.previous_value ?? '?'} → ${c.display_value ?? c.value ?? '?'}`)
                  .join(', ');
                // Field names alone when the platform withheld the values.
                const detail = changes || describeRecord(event.record) || (event.changes || []).map(c => c.field).join(', ');
                const moved = event.operation === 'updated' ? { entry: ' (now matches)', exit: ' (no longer matches)' }[event.match] || '' : '';
                return `${event.received_at} ${event.table} ${id} ${event.operation}${moved}${detail ? ` — ${detail}` : ''}`;
              }
              if (event.type === 'unsubscribed') return `unsubscribed${event.reason ? ` (${event.reason})` : ''}`;
              if (event.type === 'gap') return `⚠ connection gap since ${event.since}: ${event.reason} (events in this window were not observed)`;
              if (event.type === 'reconnected') return `⚠ reconnected after ${event.gaps} gap(s); missed events are not replayed`;
              if (event.type === 'watch_summary') {
                return `watch ended (${event.reason}) — ${event.events} event(s), ${event.gaps} gap(s), ${Math.round(event.duration_ms / 1000)}s`;
              }
              if (event.type === 'subscribed') return `watching ${event.channel}`;
              return `${event.type}: ${event.channel || ''}`;
            };
            const onStatus = status => emit(status, formatEventLine(status));
            const onEvent = async event => emit(event, formatEventLine(event));

            const fetchState = async event => {
              const id = sysID || event.sys_id;
              if (!/^[\w-]+$/.test(id ?? '')) throw errUsage('The notification carried no usable sys_id, so the record was not read.');
              const params = new URLSearchParams({
                sysparm_query: `sys_id=${id}`,
                sysparm_limit: '1',
                sysparm_display_value: 'all',
              });
              if (stateFields) params.set('sysparm_fields', [...new Set(['sys_id', ...stateFields])].join(','));
              const rows = await listRecords(app.sdk, { table: argv.table, params });
              return rows[0] ?? null;
            };

            const client = new AmbClient({
              baseUrl: app.getEffectiveInstance(),
              session: () => app.sdk.ambSession(),
              connectTimeoutMs: argv['poll-timeout'] ?? argv.pollTimeout,
            });

            try {
              const summary = await watchRecord({
                client,
                table: argv.table,
                sysID,
                query,
                operation: { insert: 'created', update: 'updated', delete: 'deleted' }[argv.operation],
                onChange,
                timeoutMs: argv.timeout > 0 ? argv.timeout * 1000 : 0,
                maxEvents: argv['max-events'] ?? argv.maxEvents,
                signal: controller.signal,
                statePolicy: argv.state,
                fetchState,
                reconnect: argv.reconnect !== false,
                onStatus,
                onEvent,
              });
              emit(summary, formatEventLine(summary));
            } finally {
              process.removeListener('SIGINT', cancel);
              process.removeListener('SIGTERM', cancel);
            }
          }),
        })
        .command({
          command: 'get [record]',
          aliases: ['show'],
          extraPositionals: true, // `get <table> <record>`: the record arrives as an extra word
          describe: 'Get one record by positional identifier, sys_id, or an explicit identifier field',
          builder: (y) => fieldOption(y)
            .positional('record', { type: 'string', describe: 'Record sys_id, number, or identifier value' })
            .option('table', { type: 'string', describe: 'Table name (required, or give it before the record)' })
            .option('sys-id', { type: 'string', describe: 'Full or unambiguous partial record sys_id (including legacy IDs)' })
            .option('identifier', { type: 'string', describe: 'Identifier value; use --identifier-field number/name/etc for human identifiers' })
            .option('identifier-field', { type: 'string', describe: 'Exact identifier field (default sys_id for flags); disambiguates names and legacy sys_ids' })
            .option('display-values', { type: 'string', choices: ['raw', 'display', 'both'], describe: 'Reference values: raw, display or both' })
            .option('columns', { alias: ['c', 'fields'], type: 'string', describe: 'Comma-separated columns (e.g. "number,short_description")' })
            .option('attachments', { type: 'boolean', default: false, describe: 'Also list the record\'s attachments' })
            .epilogue('Exact lookup precedes sys_id prefix, then suffix. Ambiguous matches fail.\nExample: jsn records show INC0010001 --table incident --json\nExample: jsn records show sys_ui_list <sys_id>\nExample: jsn records get --table incident --sys-id <sys_id> --json\nExample: jsn records get --table incident --identifier INC0010001 --identifier-field number --json\nExample: jsn records show --table sys_script_include <sys_id> --field script --out script.js'),
          handler: wrap(async (argv, app) => {
            tableFromPositionals(argv);
            const field = fieldToShow(argv);
            const lookup = await inferMatchField(app, argv, recordLookup(argv, { allowPositional: true }));
            if (field) return showField(app, field, lookup);
            const fields = argv.columns && argv.columns !== '*' ? argv.columns.split(',') : undefined;
            const record = await getRecord(app.sdk, { ...lookup, fields, displayValue: 'true' });
            if (argv.attachments) {
              try {
                const atts = await app.sdk.listAttachments(unwrapSysId(record));
                record._attachments = atts;
              } catch {
                record._attachments = [];
              }
            }
            record._context = { instance_url: app.getEffectiveInstance(), table: argv.table };
            const crumbs = argv.table === 'cmdb_rel_ci' ? relationshipBreadcrumbs(record) : [];
            app.ok(record, {
              summary: `Record from ${argv.table}${argv.attachments ? ` (${(record._attachments || []).length} attachment(s))` : ''}`,
              ...(crumbs.length ? { breadcrumbs: crumbs } : {}),
            });
          }),
        })
        .command({
          command: 'create',
          describe: 'Create a new record',
          builder: (y) => y
            .option('table', { type: 'string', demandOption: true, describe: 'Table name' })
            .option('data', { type: 'string', describe: 'JSON fields' })
            .option('data-file', { type: 'string', describe: 'Read JSON payload from file' })
            .option('data-stdin', { type: 'boolean', describe: 'Read JSON payload from stdin (pipe-friendly)' })
            .option('field', { alias: 'f', type: 'string', array: true, describe: FIELD_PAIR_HELP })
            .option('strict', { type: 'boolean', default: false, describe: 'Exit non-zero if any supplied field was not persisted (write-back check)' })
            .option('write-mode', { type: 'string', choices: ['table', 'metadata'], default: 'table', describe: 'table: Table API (default). metadata: unload XML through the instance XML import, which writes fields the Table API silently drops (needs --yes)' })
            .option('yes', { ...confirmFlag(argv => argv['write-mode'] === 'metadata'), describe: 'With --write-mode metadata: confirm the system-context write' })
            .epilogue(withDateTimeWriteHelp('The Table API drops a field whose write ACL denies the caller, and any value a choice field rejects, without erroring. --write-mode metadata sends the record through the same XML import the UI\'s Import XML uses (system context, business rules skipped), so those fields land. For an update-tracked table (sys_metadata), after the write it asks the platform\'s update manager, in a background script, to recapture the live record into the verified selected update set and verifies the stored update XML against the live record XML snapshot, so a stale or incomplete entry cannot pass (columns the platform never saves to an update set are skipped unless you supply them); a capture failure names the created record and warns that the capture may be partial. It refuses before writing when the capture path or session update set cannot be verified. A sys_dictionary create needs name and element, and a sys_documentation create needs name and language. It needs the admin role, a UI session, background script access on tracked tables, and --yes. The session requires a Basic profile with a password or an OAuth profile; a browser-session (gck) or token profile is refused before any sign-in, and --yes does not bypass authentication. Only failed password logins count toward glide.user.max_unlock_attempts and can lock the account; this refusal spends no attempt, so run the instance\'s Import XML manually instead.\n' + IMPERSONATE_HELP)),
          handler: wrap(async (argv, app) => {
            const recordData = buildRecordPayload(argv);
            const warnings = checkDerivedFields(argv.table, recordData);
            for (const w of warnings) {
              process.stderr.write(`⚠ ${w.hint}\n`);
            }
            await checkWriteFields(app, argv.table, recordData, { action: 'create', refresh: argv['refresh-metadata'] });
            if (argv['write-mode'] === 'metadata') {
              refusePasswordImport(app, argv.table, recordData);
              confirmMetadataWrite(argv);
              const captureSet = await prepareMetadataCapture(app, argv.table);
              const sysID = newRecordSysId();
              const verify = () => verifyWriteBack(app, argv.table, sysID, recordData);
              const { mismatches } = await writeRecordViaImport(app.sdk, { table: argv.table, sysId: sysID, data: recordData, verify });
              await finishMetadataCapture(app, { table: argv.table, sysId: sysID, set: captureSet, action: 'created', recordData, mismatches });
              invalidateAfterMutation(app, argv.table);
              reportNotPersisted(mismatches, { action: 'create', strict: argv.strict, writeMode: 'metadata', table: argv.table, sysId: sysID, app });
              const record = await getRecord(app.sdk, { table: argv.table, identifier: sysID });
              return app.ok(noteWrite(record, recordData), { summary: `Created record in ${argv.table} through the XML import` });
            }
            const record = await createRecord(app.sdk, { table: argv.table, data: recordData });
            invalidateAfterMutation(app, argv.table);
            const sysID = getStringField(record, 'sys_id');
            const mismatches = await verifyWriteBack(app, argv.table, sysID, recordData, undefined, { created: true });
            reportNotPersisted(mismatches, { action: 'create', strict: argv.strict, writeMode: 'table', table: argv.table, sysId: sysID, app });
            app.ok(await hideWrittenPasswords(app, argv.table, record), { summary: `Created record in ${argv.table}`, ...writeZoneMeta(recordData) });
          }),
        })
        .command({
          command: 'update [record]',
          extraPositionals: true, // `update <table> <record>`: the record arrives as an extra word
          describe: 'Update an existing record',
          builder: (y) => y
            .middleware(tableBeforeGuard)
            .positional('record', { type: 'string', describe: 'Record sys_id, number, or identifier value' })
            .option('table', { type: 'string', demandOption: true, describe: 'Table name, here or before the record' })
            .option('sys-id', { type: 'string', describe: 'Full record sys_id (including legacy IDs)' })
            .option('identifier', { type: 'string', describe: 'Identifier value; use --identifier-field number/name/etc for human identifiers' })
            .option('identifier-field', { type: 'string', describe: 'Exact identifier field (default sys_id for flags); disambiguates names and legacy sys_ids' })
            .option('data', { type: 'string', describe: 'JSON fields' })
            .option('data-file', { type: 'string', describe: 'Read JSON payload from file' })
            .option('data-stdin', { type: 'boolean', describe: 'Read JSON payload from stdin (pipe-friendly)' })
            .option('field', { alias: 'f', type: 'string', array: true, describe: FIELD_PAIR_HELP })
            .option('strict', { type: 'boolean', default: false, describe: 'Exit non-zero if any supplied field was not persisted (write-back check)' })
            .option('write-mode', { type: 'string', choices: ['table', 'metadata'], default: 'table', describe: 'table: Table API (default). metadata: unload XML through the instance XML import, which writes fields the Table API silently drops (needs --yes)' })
            .option('yes', { ...confirmFlag(argv => argv['write-mode'] === 'metadata'), describe: 'With --write-mode metadata: confirm the system-context write' })
            .epilogue(withDateTimeWriteHelp('Updates one record. To update several, run jsn records update-many --table <table> --data <json> when each record gets its own values, or jsn records bulk --table <table> --query <query> -f <field>=<value> when every match gets the same values. Both preview first; then write with --yes (update-many) or --execute (bulk).\nExample: jsn records update incident INC0010001 -f state=2\nExample: jsn records update --table incident --sys-id <sys_id> -f state=2\nThe Table API drops a field whose write ACL denies the caller, and any value a choice field rejects, without erroring. --write-mode metadata sends the supplied fields through the XML import, which merges them into the existing record, so those fields land. For an update-tracked table (sys_metadata), after the write it asks the platform\'s update manager, in a background script, to recapture the live complete record into the verified selected update set and verifies the stored update XML against the live record XML snapshot, so it includes untouched fields and concurrent changes instead of only the supplied fields and a stale or incomplete entry cannot pass; a capture failure names the record and warns that the capture may be partial. It refuses before writing when the capture path or session update set cannot be verified. It needs the admin role, a UI session, background script access on tracked tables, and --yes. The session requires a Basic profile with a password or an OAuth profile; a browser-session (gck) or token profile is refused before any sign-in, and --yes does not bypass authentication. Only failed password logins count toward glide.user.max_unlock_attempts and can lock the account; this refusal spends no attempt, so run the instance\'s Import XML manually instead.\nTo undo a change to a record update sets track, such as a business rule or an SLA definition, revert it to the version before the change instead of writing the old values back: jsn records versions <table> <sys_id> lists them, and jsn records revert <table> <sys_id> --version <version> reverts to one. Revert restores that whole version, so it also undoes any later change, and it needs admin and background script access.\n' + IMPERSONATE_HELP)),
          handler: wrap(async (argv, app) => {
            const recordData = buildRecordPayload(argv);
            const lookup = recordLookup(argv, { allowPositional: true });
            const warnings = checkDerivedFields(argv.table, recordData);
            for (const w of warnings) {
              process.stderr.write(`⚠ ${w.hint}\n`);
            }
            await checkWriteFields(app, argv.table, recordData, { action: 'update', refresh: argv['refresh-metadata'] });
            await inferMatchField(app, argv, lookup);
            const resolved = await getRecord(app.sdk, { ...lookup, partial: false });
            if (argv['write-mode'] === 'metadata') {
              refusePasswordImport(app, argv.table, recordData);
              confirmMetadataWrite(argv);
              const captureSet = await prepareMetadataCapture(app, argv.table);
              const sysID = unwrapSysId(resolved);
              const verify = () => verifyWriteBack(app, argv.table, sysID, recordData);
              const { mismatches } = await writeRecordViaImport(app.sdk, { table: argv.table, sysId: sysID, data: recordData, record: resolved, verify });
              await finishMetadataCapture(app, { table: argv.table, sysId: sysID, set: captureSet, action: 'updated', recordData, mismatches });
              invalidateAfterMutation(app, argv.table);
              reportNotPersisted(mismatches, { action: 'update', strict: argv.strict, writeMode: 'metadata', table: argv.table, sysId: sysID, app });
              const record = await getRecord(app.sdk, { table: argv.table, identifier: sysID });
              return app.ok(noteWrite(record, recordData, resolved), { summary: `Updated record in ${argv.table} through the XML import` });
            }
            const record = await updateRecord(app.sdk, { table: argv.table, record: resolved, data: recordData });
            invalidateAfterMutation(app, argv.table);
            const mismatches = await verifyWriteBack(app, argv.table, unwrapSysId(resolved), recordData, undefined, { before: resolved });
            reportNotPersisted(mismatches, { action: 'update', strict: argv.strict, writeMode: 'table', table: argv.table, sysId: unwrapSysId(resolved), app });
            app.ok(await hideWrittenPasswords(app, argv.table, noteWrite(record, recordData, resolved)), { summary: `Updated record in ${argv.table}`, ...writeZoneMeta(recordData) });
          }),
        })
        .command({
          command: 'update-many',
          describe: 'Update several records in one table, each with its own fields, from one JSON array given inline or in a file; preview by default, read every record back after',
          builder: (y) => y
            .option('table', { type: 'string', demandOption: true, describe: 'Table name' })
            .option('data', { type: 'string', describe: 'JSON array inline, one object per record: \'[{"sys_id":"...","<field>":"<value>"}]\'' })
            .option('data-file', { type: 'string', describe: 'The same JSON array from a file' })
            .option('data-stdin', { type: 'boolean', describe: 'Read the same JSON array from stdin' })
            .option('refresh-metadata', { type: 'boolean', default: false, describe: 'Refresh table metadata before checking field names (five-minute cache)' })
            .option('yes', { type: 'boolean', default: false, describe: 'Write the updates; without it, preview only' })
            .option('dry-run', { type: 'boolean', default: false, describe: 'Preview only, even with --yes' })
            .option('limit', { type: 'number', default: 200, describe: 'Safety cap: refuse a batch of more records than this' })
            .epilogue(withDateTimeWriteHelp('Each object names one record by sys_id and holds the fields to set on it. records update changes one record; records bulk sets the same fields on every record a query matches.\nWithout --yes, reads each record and shows its current and new values, without writes. Before the first write, every record must exist on --table, and the fields and customization scope of each are checked as records update checks them. With --yes, updates each record through the Table API, then reads every one back; any failed write, or any field that did not persist, exits nonzero. Journal fields such as work_notes are not compared.')),
          handler: wrap(async (argv, app) => {
            app.requireInstance();
            if (!Number.isSafeInteger(argv.limit) || argv.limit < 1) throw errUsage('--limit must be a positive safe integer. Nothing was updated.');
            const entries = batchEntries(argv);
            if (entries.length > argv.limit) throw errUsage(`The batch holds ${entries.length} records, more than --limit ${argv.limit}. Raise --limit explicitly to proceed. Nothing was updated.`);
            const fields = [...new Set(entries.flatMap(entry => Object.keys(entry.fields)))];
            const names = Object.assign({}, ...entries.map(entry => entry.fields).reverse());
            for (const w of checkDerivedFields(argv.table, names)) process.stderr.write(`⚠ ${w.hint}\n`);
            // Each entry is checked as records update checks its payload.
            await checkBatchWriteFields(app, argv.table, entries.map(entry => entry.fields), { action: 'update', refresh: argv['refresh-metadata'] });
            const zone = writeZoneMeta(Object.fromEntries(entries.flatMap(entry => Object.entries(entry.fields)).filter(([, value]) => writeZoneWarnings({ value }).length)));
            const ids = entries.map(entry => entry.id);
            const current = await readBySysId(app, argv.table, ids, fields, { displayValues: 'raw' });
            const missing = ids.filter(id => !current.has(id));
            if (missing.length) throw errUsageHint(`${missing.length} of the ${ids.length} records are not in ${argv.table}, or cannot be read: ${missing.join(', ')}. Nothing was updated.`, `Find a sys_id's table with: jsn records find ${missing[0]}`);
            if (!argv.yes || argv['dry-run']) {
              const source = argv['data-file'] !== undefined ? ['--data-file', argv['data-file']] : argv.data !== undefined ? ['--data', argv.data] : ['--data-stdin'];
              const records = await Promise.all(entries.map(async ({ id, fields: set }) => ({ sys_id: id, current: Object.fromEntries(Object.keys(set).map(field => [field, getStringField(current.get(id), field)])), set: await hideWrittenPasswords(app, argv.table, set) })));
              // An inline batch that sets a password is not repeated back with it.
              const secret = argv.data !== undefined && records.some(({ set }, index) => Object.keys(set).some(field => set[field] !== entries[index].fields[field]));
              const note = secret ? 'This batch sets a password, so the command is not repeated here: run it again with --yes.' : '';
              const rerun = secret ? undefined : buildRerunCommand(argv, { rerun: ['records', 'update-many', '--table', argv.table, ...source, ...(argv.limit !== 200 ? ['--limit', String(argv.limit)] : []), ...intentFlags(argv), '--yes'] });
              return app.ok({ table: argv.table, count: entries.length, dry_run: true, records, ...(rerun ? { rerun } : { note }) }, {
                summary: `Dry run: ${entries.length} record(s) in ${argv.table} would be updated; nothing was written${note && `. ${note}`}`,
                breadcrumbs: rerun ? [{ action: 'update', cmd: rerun, description: 'Write these updates after your user approves them' }] : [], ...zone });
            }
            if (app.mutationContext?.verified) {
              for (const entry of entries) if (Object.hasOwn(entry.fields, 'sys_scope')) assertMutationScope(app.mutationContext, entry.fields.sys_scope, 'Batch payload');
              for (const id of ids) await assertMutationRecordScope(app, argv.table, id);
            }
            const updated = [];
            const failed = [];
            for (const { id, fields: set } of entries) {
              try { await updateRecord(app.sdk, { table: argv.table, record: current.get(id), data: set }); updated.push(id); }
              catch (error) { failed.push({ sys_id: id, error: error.message || String(error) }); }
            }
            if (updated.length) invalidateAfterMutation(app, argv.table);
            // Read every updated record back; a field the batch read shows as different is read again on its own before it counts.
            let readBack = new Map();
            try { readBack = await readBySysId(app, argv.table, updated, fields, { masked: false }); } catch { /* each record is then read on its own */ }
            const mismatches = [];
            const done = new Set(updated);
            for (const { id, fields: set } of entries.filter(entry => done.has(entry.id))) {
              mismatches.push(...(await verifyWriteBack(app, argv.table, id, set, readBack.get(id))).map(mismatch => ({ sys_id: id, ...mismatch })));
            }
            const verified = failed.length === 0 && mismatches.length === 0;
            app.ok({ table: argv.table, matched: entries.length, updated: updated.length, failed, read_back: { sys_ids: updated, mismatches }, verified }, {
              summary: verified ? `Updated ${updated.length} record(s) in ${argv.table}; read every one back with each field persisted`
                : `Batch update incomplete or unverified: ${updated.length} updated, ${failed.length} failed of ${entries.length} in ${argv.table}; read-back found ${mismatches.length} field(s) not persisted or unreadable`,
              ...zone });
            if (!verified) process.exitCode = 1;
          }),
        })
        .command({
          command: 'delete [record]',
          describe: 'Delete a record',
          builder: (y) => y
            .positional('record', { type: 'string', describe: 'Record sys_id, number, or identifier value' })
            .option('table', { type: 'string', demandOption: true, describe: 'Table name' })
            .option('sys-id', { type: 'string', describe: 'Full record sys_id (including legacy IDs)' })
            .option('identifier', { type: 'string', describe: 'Identifier value; use --identifier-field number/name/etc for human identifiers' })
            .option('identifier-field', { type: 'string', describe: 'Exact identifier field (default sys_id for flags); disambiguates names and legacy sys_ids' })
            .option('yes', CONFIRM_FLAG)
            .epilogue('Deletes one record. To delete several, run jsn records delete-many --table <table> --query "sys_idIN<sys_id>,<sys_id>": it previews them, then deletes them in one call with --yes and --expect-count. A comma list of sys_ids here is refused with that preview command.\nTo see what uses the record first, run jsn records references <table> <identifier>: it lists the data records that point at it, or configuration with --mode system, and ends with what was not searched.\n' + IMPERSONATE_HELP),
          handler: wrap(async (argv, app) => {
            refuseSeveralDeletes(argv);
            const lookup = await inferMatchField(app, argv, recordLookup(argv, { allowPositional: true }));
            await confirmDelete(app, argv, `Delete record from ${argv.table} (${lookup.identifier})`).catch(async (error) => {
              if (isErrorCode(error, CodeConfirmationRequired)) error.hint = await removeRowHint(app, argv, lookup) + error.hint;
              throw error;
            });
            let sysID;
            try {
              sysID = await deleteRecord(app.sdk, { ...lookup, partial: false });
            } catch (error) {
              throw await explainUpdateSetDelete(app, argv, lookup, error);
            }
            invalidateAfterMutation(app, argv.table);
            app.ok({ message: 'Record deleted', table: argv.table, sys_id: sysID }, { summary: `Deleted record from ${argv.table}` });
          }),
        })
        .command({
          command: 'delete-many',
          describe: 'Delete records matching a filter; preview by default, verify after deletion',
          builder: (y) => y
            .option('table', { type: 'string', demandOption: true, describe: 'Table name' })
            .option('query', { type: 'string', describe: 'Required nonempty encoded query; use records delete for a single record' })
            .option('refresh-metadata', { type: 'boolean', default: false, describe: 'Refresh table metadata before validating the filter (five-minute cache)' })
            .option('expect-count', { type: 'number', describe: 'Required for deletion: exact expected matching count' })
            .option('yes', { type: 'boolean', default: false, describe: 'Confirm deletion (requires --expect-count)' })
            .option('dry-run', { type: 'boolean', default: false, describe: 'Preview only, even with --yes' })
            .option('limit', { type: 'number', default: 200, describe: 'Safety cap: refuse if matches exceed this count' })
            .option('preview-cascade', { type: 'boolean', default: false, describe: 'Also preview the records the delete would cascade to, through a Data Management delete job that is never executed (admin)' })
            .option('keep-job', { type: 'boolean', default: false, describe: 'With --preview-cascade, keep the delete job for review in the UI' })
            .epilogue('Without --yes, reports count and up to 10 sample records without writes.\nDeletion uses per-record Table API DELETE, then re-counts the query. Concurrent changes cannot be made atomic.\n--preview-cascade inserts one sys_dm_delete job for the filter, previews up to 3 cascade levels (counts past the source table are estimates), then deletes the job unless --keep-job. Its sys_dm_delete_count rows stay behind: their delete ACL refuses even an admin. It never deletes the matching records; the --yes delete that follows records no rollback.'),
          handler: wrap(async (argv, app) => {
            if (!argv.query?.trim()) throw errUsage('--query must be nonempty. Use records delete for a single record.');
            if (argv['preview-cascade'] && argv.yes) throw errUsage('--preview-cascade previews only. Run it without --yes, then delete with the command it prints.');
            if (argv['keep-job'] && !argv['preview-cascade']) throw errUsage('--keep-job needs --preview-cascade.');
            // Complete original filter validated before count/enumeration/scope reads or any write.
            await assertWriteQuery(app, { table: argv.table, query: argv.query, refresh: argv['refresh-metadata'] });
            if (!Number.isSafeInteger(argv.limit) || argv.limit < 1) throw errUsage('--limit must be a positive safe integer.');
            const dryRun = !argv.yes || argv['dry-run'];
            const expected = argv['expect-count'];
            if (!dryRun && (!Number.isSafeInteger(expected) || expected < 0)) throw errUsage('Deletion requires --expect-count as a nonnegative safe integer.');
            const countMatches = async () => {
              const count = await app.sdk.aggregateCount(argv.table, argv.query);
              if (!Number.isSafeInteger(count) || count < 0) throw new Error('Cannot verify matching count; refusing deletion.');
              return count;
            };
            const count = await countMatches();
            if (count > argv.limit) throw errUsage(`Matched ${count} records, exceeding --limit ${argv.limit}. Raise --limit explicitly to proceed.`);
            if (!dryRun && count !== expected) throw errUsage(`Count mismatch: --expect-count ${expected}, live count ${count}. No records deleted.`);
            const readPage = (limit, offset) => listRecords(app.sdk, { table: argv.table,
              params: recordListParams({ query: argv.query, limit, offset, fields: ['sys_id', 'number'], displayValue: 'false' }) });
            const rerun = ['jsn', 'records', 'delete-many', '--table', argv.table, '--query', argv.query,
              '--expect-count', String(count), '--limit', String(argv.limit), '--yes'].map(quoteShellArg).join(' ');
            const breadcrumbs = [{ action: 'verify', cmd: `jsn records aggregate --table ${quoteShellArg(argv.table)} --query ${quoteShellArg(argv.query)}`, description: 'Re-check matching records' }];
            if (dryRun) {
              const sample = count ? await readPage(Math.min(10, count), 0) : [];
              const cascade = argv['preview-cascade'] && count
                ? await previewCascade(app.sdk, { table: argv.table, query: argv.query, count, keepJob: argv['keep-job'] }) : undefined;
              const others = cascade?.tables.filter(t => t.table !== argv.table) || [];
              const left = cascade && cascade.job.status !== 'deleted';
              app.ok({ table: argv.table, query: argv.query, count, dry_run: true, sample, rerun, ...(cascade ? { cascade } : {}) }, {
                summary: `Dry run: ${count} record(s) in ${argv.table} would be deleted` + (cascade
                  ? `; cascade preview: about ${others.reduce((n, t) => n + t.count, 0)} more in ${others.length} other table(s)${cascade.more_levels ? ', and deeper levels were not counted' : ''}` : '')
                  + (left && cascade.job.status !== 'kept' ? `; delete job ${cascade.job.number} (${cascade.job.sys_id}) left in sys_dm_delete: ${cascade.job.status}` : ''),
                breadcrumbs: [{ action: 'delete', cmd: rerun, description: 'Delete with this exact expected count' },
                  ...(left ? [{ action: 'job', cmd: `jsn records get --table sys_dm_delete --sys-id ${cascade.job.sys_id}`, description: `Delete job ${cascade.job.number}, ${cascade.job.status === 'kept' ? 'kept for review' : 'left behind'}` }] : [])],
              });
              if (left && cascade.job.status !== 'kept') process.exitCode = 1;
              return;
            }
            // Snapshot all targets before deleting: offset paging over a shrinking set skips rows.
            const targets = [];
            while (targets.length < count) {
              const rows = await readPage(Math.min(1000, count - targets.length), targets.length);
              if (!rows.length) break;
              targets.push(...rows);
              if (targets.length > count) break;
            }
            const ids = targets.map(unwrapSysId);
            if (targets.length !== count || ids.some(id => !id) || new Set(ids).size !== count) {
              throw errUsage('Enumeration differs from the counted targets or contains unreadable/duplicate sys_ids. No records deleted.');
            }
            if (await countMatches() !== count) throw errUsage('Matching count changed during enumeration. No records deleted.');
            // Preflight all customization scopes before the first write, as bulk does.
            if (app.mutationContext?.verified) {
              for (const id of ids) await assertMutationRecordScope(app, argv.table, id);
            }
            const deleted = [];
            const failed = [];
            for (const record of targets) {
              try { deleted.push(await deleteRecord(app.sdk, { table: argv.table, record })); }
              catch (error) { failed.push({ sys_id: unwrapSysId(record), error: error.message || String(error) }); }
            }
            let remaining = null;
            let verificationError;
            try { remaining = await countMatches(); }
            catch (error) { verificationError = error.message; }
            const verified = failed.length === 0 && remaining === 0;
            app.ok({ table: argv.table, query: argv.query, matched: count, deleted, failed, remaining,
              verified, ...(verificationError ? { verification_error: verificationError } : {}) }, {
              summary: verified ? `Deleted ${deleted.length} record(s) from ${argv.table}; verified zero remaining`
                : `Deletion incomplete or unverified: ${deleted.length} deleted, ${failed.length} failed, ${remaining ?? 'unknown'} remaining`,
              breadcrumbs,
            });
            if (!verified) process.exitCode = 1;
          }),
        })
        .command({
          command: 'undelete',
          describe: 'Restore a deleted record from Deleted Records (sys_audit_delete)',
          builder: (y) => y
            .option('table', { type: 'string', demandOption: true, describe: "The deleted record's own table (incident, not task)" })
            .option('sys-id', { type: 'string', demandOption: true, describe: "The deleted record's sys_id" })
            .option('with-related', { type: 'boolean', default: false, describe: 'Also restore what the delete cascaded to and the references it cleared, from its delete recovery; preview by default' })
            .option('timeout', { type: 'number', default: BACKGROUND_SCRIPT_TIMEOUT_SECONDS, describe: 'Seconds to wait; when the wait ends jsn cancels the script on the instance (Ctrl-C cancels it too)' })
            .option('yes', confirmFlag(argv => !argv['with-related']))
            .epilogue('Restores the newest deleted copy with its sys_id and created date, as the Undelete Record action does. Attachments and records its delete cascaded to stay deleted, and references other records held to it may stay cleared. The restore is an insert, so business rules run. Needs admin and background script access.\nWith --with-related, does what the Undelete With Related action does: without --yes, counts by table what the delete recovery would bring back, without writes; with --yes, starts the platform worker (AJAXRollbackWorker), waits up to two minutes, and succeeds only when the record reads back and no recorded operation is left unrecovered. A delete recovery exists only when server-side script deleted the record, as a background script or business rule does, and the docs give seven days to use it. Needs admin.'),
          handler: wrap(async (argv, app) => {
            const timeout = argv.timeout ?? BACKGROUND_SCRIPT_TIMEOUT_SECONDS;
            if (!Number.isInteger(timeout) || timeout < 1 || timeout > 14400) throw errUsage('--timeout must be a whole number of seconds from 1 to 14400. Nothing was restored.');
            const entry = await findDeletedRecord(app, argv.table, argv['sys-id']);
            const display = entry.display_value || entry.documentkey;
            if (argv['with-related']) {
              const plan = await previewRelatedUndelete(app.sdk, entry);
              const counts = plan.operations.map(op => `${op.table} ${op.operation} ${op.count}`).join(', ');
              if (!argv.yes) {
                return app.ok({ ...plan, restored: false }, {
                  summary: `Preview: undeleting ${argv.table} ${display} with related records reverts ${plan.total} recorded operation(s) from ${plan.rollback_context.number}: ${counts}`,
                  breadcrumbs: [{ action: 'undelete', cmd: `jsn records undelete --table ${quoteShellArg(argv.table)} --sys-id ${entry.documentkey} --with-related --yes`, description: 'Run this undelete' }],
                });
              }
              const done = await runRelatedUndelete(app.sdk, plan);
              for (const table of new Set([argv.table, ...plan.operations.map(op => op.table)])) invalidateAfterMutation(app, table);
              return app.ok(done, { summary: `Restored ${argv.table} ${display} with related records from ${plan.rollback_context.number} (${plan.total} recorded operation(s) reverted: ${counts})`,
                breadcrumbs: [{ action: 'get', cmd: `jsn records get --table ${quoteShellArg(argv.table)} --sys-id ${entry.documentkey}`, description: 'Read the restored record' }] });
            }
            await confirmDelete(app, argv, `Restore ${argv.table} ${display} (${entry.documentkey}), deleted ${entry.sys_created_on} by ${entry.sys_created_by}; its attachments and cascaded records stay deleted`,
              { rerun: ['records', 'undelete', '--table', argv.table, '--sys-id', entry.documentkey] });
            await restoreDeletedRecord(app.sdk, entry, { timeout: timeout * 1000, timeoutFlag: '--timeout <seconds>' });
            invalidateAfterMutation(app, argv.table);
            app.ok({ restored: true, table: argv.table, sys_id: entry.documentkey, display_value: entry.display_value, audit_delete: entry.sys_id,
              deleted_on: entry.sys_created_on, deleted_by: entry.sys_created_by }, {
              summary: `Restored ${argv.table} ${display} from Deleted Records`,
              breadcrumbs: [{ action: 'get', cmd: `jsn records get --table ${quoteShellArg(argv.table)} --sys-id ${entry.documentkey}`, description: 'Read the restored record' }],
            });
          }),
        })
        .command({
          command: 'pipeline <table> <identifier>',
          describe: 'Show what runs when this record saves, in execution order, and which conditions match now (read-only)',
          builder: (y) => y
            .positional('table', { type: 'string', describe: 'Table name (e.g. incident)' })
            .positional('identifier', { type: 'string', describe: 'Record number or sys_id' })
            .option('op', { type: 'string', choices: ['insert', 'update', 'delete'], demandOption: true, describe: 'Record event to explain' })
            .option('all', { type: 'boolean', default: false, describe: 'Also list artifacts that do not run for this operation' })
            .epilogue([
              'Read-only. Reuses the table behavior inventory (inherited and global rules included) and lays artifacts out in documented execution order:',
              'before business rules, platform engines, after business rules, flow record triggers, notifications, then async business rules.',
              'Each encoded-query condition is tested by reading the record back with sys_id=<id>^<condition> through the Table API.',
              'Script conditions, change operators, setWorkflow(false) and mid-save changes are not simulated and are reported as untested.',
              'Example: jsn records pipeline incident INC0000060 --op update --json',
            ].join('\n')),
          handler: wrap(async (argv, app) => {
            app.requireInstance();
            const data = await recordPipeline(app.sdk, {
              table: argv.table,
              identifier: argv.identifier,
              op: argv.op,
            });
            const human = [FormatAuto, FormatStyled].includes(app.output.getFormat());
            return app.ok(human ? { ...data, _formatted: formatRecordPipeline(data, { all: argv.all === true }) } : data, {
              summary: `${data.table} ${data.record.label}: ${data.summary.applicable} applicable artifact(s) for ${data.op}; ${data.summary.matching_now} condition(s) match now, ${data.summary.untested} untested`,
              breadcrumbs: [
                { action: 'behavior', cmd: `jsn tables behavior ${data.table}`, description: 'Inventory the full table configuration' },
                { action: 'why', cmd: `jsn flows why <flow> --record ${data.table} ${data.record.sys_id}`, description: 'Explain one flow for this record' },
              ],
            });
          }),
        })
        .command({
          command: 'deleted',
          describe: 'List records in Deleted Records (sys_audit_delete), whether each is back, and any delete recovery',
          builder: (y) => y
            .option('table', { type: 'string', describe: "Only records deleted from this table (the record's own table: incident, not task)" })
            .option('by', { type: 'string', describe: 'Only records deleted by this user name' })
            .option('since', { type: 'string', describe: 'Only records deleted since a relative window (30m, 2h, 7d) or UTC date/time (YYYY-MM-DD[ HH:MM:SS])' })
            .option('query', { type: 'string', describe: 'Additional encoded query on sys_audit_delete' })
            .option('limit', { type: 'number', default: 20, describe: 'Max records, newest first (1-200)' })
            .epilogue('Read only. Checks each record\'s own table for its sys_id to say whether it is back, and reads any delete recovery (sys_delete_recovery) and its rollback context. A delete recovery is recorded only when a script deletes the record (a business rule or background script), and the docs give seven days to use it; Table API deletes, as records delete makes, record none. Restore one record with records undelete.'),
          handler: wrap(async (argv, app) => {
            const options = { table: argv.table, by: argv.by, since: argv.since, query: argv.query, limit: argv.limit };
            const data = await listDeleted(app.sdk, options);
            Object.defineProperty(data, '_formatted', { value: formatDeleted(data), enumerable: false });
            app.ok(data, { summary: data.count ? `${data.count} deleted record(s)${data.pagination.has_more ? ', more match' : ''}` : data.visibility, breadcrumbs: [deletedBreadcrumb(data.records)] });
          }),
        })
        .command({
          command: 'aggregate',
          describe: 'Run ServiceNow Stats API aggregation with optional grouping',
          discoveryTasks: [{
            phrases: ['count records', 'record count', 'how many records', 'glideaggregate count'],
            args: [], description: 'Count records matching a query, or sum, average, min or max a field, optionally per group; the Stats API does what GlideAggregate does in a script',
          }],
          builder: (y) => y
            .option('table', { type: 'string', demandOption: true, describe: 'Table name' })
            .option('query', { type: 'string', describe: 'Encoded query to constrain the aggregation' })
            .option('refresh-metadata', { type: 'boolean', default: false, describe: 'Refresh table metadata used to validate --query (five-minute cache)' })
            .option('group-by', { type: 'string', describe: 'Comma-separated fields to group by' })
            .option('display-values', { type: 'string', choices: ['raw', 'display', 'both'], describe: 'Reference values: raw, display or both' })
            .option('count', { type: 'boolean', default: true, describe: 'Include record counts' })
            .option('avg-fields', { type: 'string', describe: 'Comma-separated fields to average' })
            .option('sum-fields', { type: 'string', describe: 'Comma-separated fields to sum' })
            .option('min-fields', { type: 'string', describe: 'Comma-separated fields for minimum values' })
            .option('max-fields', { type: 'string', describe: 'Comma-separated fields for maximum values' })
            .option('order-by', { type: 'string', describe: 'Comma-separated fields to order by' }),
          handler: wrap(async (argv, app) => {
            app.requireInstance();
            const verdict = await validateReadQuery(app, { table: argv.table, query: argv.query || '', refresh: argv['refresh-metadata'] });
            const split = (value) => value ? value.split(',').map(v => v.trim()).filter(Boolean) : [];
            const options = {
              query: argv.query || '',
              groupBy: split(argv['group-by']),
              count: argv.count !== false,
              averageFields: split(argv['avg-fields']),
              sumFields: split(argv['sum-fields']),
              minimumFields: split(argv['min-fields']),
              maximumFields: split(argv['max-fields']),
              orderBy: split(argv['order-by']),
            };
            const result = await app.sdk.aggregate(argv.table, options);
            app.ok({
              table: argv.table,
              query: options.query,
              group_by: options.groupBy,
              aggregate: {
                count: options.count,
                average_fields: options.averageFields,
                sum_fields: options.sumFields,
                minimum_fields: options.minimumFields,
                maximum_fields: options.maximumFields,
                order_by: options.orderBy,
              },
              ...result,
              context: { instance_url: app.getEffectiveInstance() },
              ...queryDiagnostics(verdict),
            }, { summary: `Aggregated ${argv.table}${options.groupBy.length ? ` by ${options.groupBy.join(', ')}` : ''}` });
          }),
        })
        .command({
          command: 'bulk',
          describe: 'Bulk-update records matching a query. Dry-run by default — pass --execute to commit',
          builder: (y) => y
            .option('table', { type: 'string', demandOption: true, describe: 'Table name' })
            .option('query', { type: 'string', demandOption: true, describe: 'Encoded query selecting the records to update (e.g. "priority=1^state=1")' })
            .option('refresh-metadata', { type: 'boolean', default: false, describe: 'Refresh table metadata before validating the filter (five-minute cache)' })
            .option('set', { type: 'string', describe: 'JSON object of fields to set' })
            .option('data-file', { type: 'string', describe: 'Read the fields to set from a JSON file' })
            .option('data-stdin', { type: 'boolean', describe: 'Read the fields to set as JSON from stdin' })
            .option('field', { alias: 'f', type: 'string', array: true, describe: FIELD_PAIR_HELP })
            .option('dry-run', { type: 'boolean', describe: 'Preview the count + a sample without mutating (default), even with --execute' })
            .option('execute', { type: 'boolean', default: false, describe: 'Perform the update after confirmation' })
            .option('limit', { type: 'number', default: 200, describe: 'Safety cap: --execute refuses if matches exceed this count' })
            .option('yes', confirmFlag(argv => !(argv['dry-run'] ?? !argv.execute)))
            .epilogue(withDateTimeWriteHelp('--execute lists every match in sys_id order before the first write, updates each one, then reads back up to 5 updated records (journal fields such as work_notes are not compared). Any failed write, or a field the read-back shows was not persisted, exits nonzero.')),
          handler: wrap(async (argv, app) => {
            app.requireInstance();
            if (['set', 'data-file', 'data-stdin'].filter(name => argv[name]).length > 1) throw errUsage('Supply only one of --set, --data-file or --data-stdin. No records updated.');
            // Validate the complete original filter before confirmation, count or any write.
            await assertWriteQuery(app, { table: argv.table, query: argv.query, refresh: argv['refresh-metadata'] });
            const set = buildRecordPayload({ ...argv, data: argv.set }, { data: '--set' });
            // Validate the payload before the count, the preview or any write: an
            // all-unknown set would otherwise report a count and a verified no-op.
            await checkWriteFields(app, argv.table, set, { action: 'update', refresh: argv['refresh-metadata'] });
            // No default, so a typed --dry-run wins over --execute and --no-dry-run implies --execute.
            const dryRun = argv['dry-run'] ?? !argv.execute;
            if (!dryRun && (!Number.isSafeInteger(argv.limit) || argv.limit < 1)) throw errUsage('--limit must be a positive safe integer.');
            const count = await app.sdk.aggregateCount(argv.table, argv.query, { strict: true });

            if (dryRun) {
              const params = new URLSearchParams();
              params.set('sysparm_query', argv.query);
              params.set('sysparm_limit', '5');
              params.set('sysparm_fields', 'sys_id,number,name');
              let sample = [];
              try { sample = await app.sdk.list(argv.table, params); } catch { /* non-fatal */ }
              app.ok({
                table: argv.table,
                query: argv.query,
                set: await hideWrittenPasswords(app, argv.table, set),
                count,
                dry_run: true,
                sample,
                context: { instance_url: app.getEffectiveInstance() },
              }, { summary: `Dry run: ${count} record(s) in ${argv.table} would be updated`, ...writeZoneMeta(set) });
              return;
            }

            if (count > argv.limit) throw errUsage(`Matched ${count} records, exceeding --limit ${argv.limit}. Raise --limit explicitly to proceed. No records updated.`);
            await confirmDelete(app, argv, `Bulk update ${count} record(s) in ${argv.table}?`);
            // Snapshot every target in sys_id order before the first write, so neither the writes nor an unordered read can shift a page.
            // A lone trailing caret would escape the appended one (^^ is a literal caret); the extra row on the last page catches a wider live set.
            const ordered = `${argv.query.replace(/\^+$/, r => r.length % 2 ? r.slice(1) : r)}^ORDERBYsys_id`;
            const targets = [];
            while (targets.length < count) {
              const rows = await listRecords(app.sdk, { table: argv.table,
                params: recordListParams({ query: ordered, limit: Math.min(1000, count - targets.length + 1), offset: targets.length, fields: ['sys_id'], displayValue: 'false' }) });
              if (!rows.length) break;
              targets.push(...rows.map(unwrapSysId));
            }
            if (targets.length !== count || targets.some(id => !id) || new Set(targets).size !== count) {
              throw errUsage(`Enumeration differs from the ${count} counted records or contains unreadable/duplicate sys_ids. No records updated.`);
            }
            if (app.mutationContext?.verified) {
              if (Object.hasOwn(set, 'sys_scope')) assertMutationScope(app.mutationContext, set.sys_scope, 'Bulk payload');
              for (const id of targets) await assertMutationRecordScope(app, argv.table, id);
            }
            const updated = [];
            const failures = [];
            for (const id of targets) {
              try {
                await updateRecord(app.sdk, { table: argv.table, record: { sys_id: id }, data: set });
                updated.push(id);
              } catch (e) {
                failures.push({ sys_id: id, error: e.message || String(e) });
              }
            }
            // Journal fields read back as the whole rendered journal, never the note sent.
            const checked = Object.fromEntries(Object.entries(set).filter(([field]) => !JOURNAL_ELEMENTS.includes(field)));
            const readBack = Object.keys(checked).length ? updated.slice(0, 5) : [];
            const mismatches = [];
            for (const id of readBack) mismatches.push(...(await verifyWriteBack(app, argv.table, id, checked)).map(m => ({ sys_id: id, ...m })));
            const verified = failures.length === 0 && mismatches.length === 0;
            app.ok({
              table: argv.table,
              query: argv.query,
              set: await hideWrittenPasswords(app, argv.table, set),
              matched: count,
              updated: updated.length,
              failed: failures,
              read_back: { sys_ids: readBack, mismatches },
              verified,
              context: { instance_url: app.getEffectiveInstance() },
            }, { summary: verified ? `Updated ${updated.length} of ${count} matching record(s) in ${argv.table}; read back ${readBack.length} with every field persisted`
              : `Bulk update incomplete or unverified: ${updated.length} updated, ${failures.length} failed of ${count} in ${argv.table}; read-back of ${readBack.length} found ${mismatches.length} field(s) not persisted or unreadable`, ...writeZoneMeta(set) });
            if (!verified) process.exitCode = 1;
          }),
        })
        .command({
          command: 'export',
          describe: 'Write records matching a query as unload XML (Export > XML), with their journal entries and attachments',
          builder: (y) => y
            .option('table', { type: 'string', demandOption: true, describe: 'Table name' })
            .option('query', { type: 'string', demandOption: true, describe: 'Required nonempty encoded query; every column must exist on the table, and date-macro and javascript: terms are refused' })
            .option('refresh-metadata', { type: 'boolean', default: false, describe: 'Refresh table metadata before validating the filter (five-minute cache)' })
            .option('limit', { type: 'number', describe: 'Export at most this many records' })
            .option('out', { alias: 'o', type: 'string', describe: 'Write XML to this new file instead of stdout' })
            .epilogue('The XML keeps sys_ids and system fields. The instance drops a term on an unknown column and caps one export at glide.xml.export.limit (10,000 by default) without saying so, so export refuses an unvalidated query and counts matches first. An update set moves whole with jsn updatesets export, not as sys_update_xml rows.'),
          handler: wrap(async (argv, app) => {
            app.requireInstance();
            if (!TABLE_NAME.test(argv.table)) throw errUsage(`Invalid table name: ${argv.table}`);
            if (UPDATE_SET_TABLES.has(argv.table)) throw errUsage(`${argv.table} rows are parts of an update set; export the whole set with jsn updatesets export <name>.`);
            if (!argv.query?.trim()) throw errUsage('--query must be nonempty.');
            if (argv.limit !== undefined && (!Number.isSafeInteger(argv.limit) || argv.limit < 1)) throw errUsage('--limit must be a positive safe integer.');
            if (argv.out && fs.existsSync(argv.out)) throw errUsage(`${argv.out} already exists; export never overwrites a file.`);
            // A term the instance cannot apply is dropped, widening the export, so only a fully validated query runs.
            await assertWriteQuery(app, { table: argv.table, query: argv.query, refresh: argv['refresh-metadata'], action: 'Export' });
            const matched = await app.sdk.aggregateCount(argv.table, argv.query);
            const expected = Math.min(matched, argv.limit ?? matched);
            if (!Number.isSafeInteger(expected) || expected < 1) throw errUsage(`No ${argv.table} records match the query; nothing exported.`);
            const { cap, source } = await xmlExportCap(app.sdk);
            if (expected > cap) {
              throw errUsage(`${expected} ${argv.table} records match, but the instance exports at most ${cap} per file (${source}) and would drop the rest without saying so. Narrow --query, or pass --limit ${cap} or lower to export part of the set.`);
            }
            const { xml, records, tables } = await exportRecordsXML(app.sdk, { table: argv.table, query: argv.query, limit: argv.limit });
            if (records < expected) {
              throw errAPI(200, `The export holds ${records} ${argv.table} record(s) but ${expected} matched; the instance dropped some (an export cap, or rows the user cannot read). Nothing was written.`);
            }
            if (records > expected) {
              throw errAPI(200, `The export holds ${records} ${argv.table} record(s) but only ${expected} were expected; the instance applied a wider query or ignored the limit. Nothing was written.`);
            }
            const bytes = Buffer.byteLength(xml, 'utf-8');
            const data = { table: argv.table, query: argv.query, matched, records, tables, bytes };
            const summary = `Exported ${records}${records < matched ? ` of ${matched}` : ''} ${argv.table} record(s) as unload XML (${bytes} bytes)`;
            if (argv.out) {
              await fs.promises.writeFile(argv.out, xml, { flag: 'wx' });
              return app.ok({ ...data, out: argv.out }, { summary: `${summary} to ${argv.out}` });
            }
            // Raw XML pipes cleanly; only an explicit JSON request wraps it.
            if (argv.json || argv.format === 'json') return app.ok({ ...data, xml }, { summary });
            process.stdout.write(xml + (xml.endsWith('\n') ? '' : '\n'));
          }),
        })
        .command({
          command: 'import <file>',
          describe: 'Load an unload XML file (records export, or the UI\'s Export > XML); preview by default, re-read every record after',
          builder: (y) => y
            .positional('file', { type: 'string', describe: 'Unload XML file, or - for stdin' })
            .option('yes', { type: 'boolean', default: false, describe: 'Confirm the import (needs admin)' })
            .option('dry-run', { type: 'boolean', default: false, describe: 'Inspect the file locally, without instance requests, even with --yes' })
            .epilogue('Without --yes, reports what the file holds and sends nothing.\nImport writes straight to the tables the file names: it keeps sys_ids, overwrites a record with the same sys_id, deletes records marked action="DELETE", and skips business rules. The instance answers success even when it loads nothing, so every record is re-read afterwards and the command exits nonzero unless each one landed.\nIt needs a UI session from a Basic profile with a password or an OAuth profile. A browser-session (gck) or token profile has no password, so it is refused before any sign-in; --yes does not bypass that. Only failed password logins count toward glide.user.max_unlock_attempts and can lock the account, and this refusal spends none. Use the instance\'s Import XML manually instead.'),
          handler: wrap(async (argv, app) => {
            const buffer = fs.readFileSync(argv.file === '-' ? 0 : argv.file);
            if (buffer.length > MAX_UNLOAD_BYTES) throw errUsage('Expected unload XML no larger than 50 MiB.');
            const xml = buffer.toString('utf8');
            const records = planUnloadImport(xml);
            const deletes = records.filter(record => record.action === 'DELETE').length;
            const data = { file: argv.file, bytes: buffer.length, records: records.length, tables: countByTable(records), deletes };
            const what = `${records.length} record(s) across ${Object.keys(data.tables).length} table(s), ${deletes} marked DELETE`;
            const rerun = buildRerunCommand(argv, { rerun: ['records', 'import', argv.file, '--yes'] });
            if (!argv.yes || argv['dry-run']) {
              return app.ok({ ...data, dry_run: true, rerun }, { summary: `Dry run: would import ${what}; nothing was sent`,
                breadcrumbs: [{ action: 'import', cmd: rerun, description: 'Import this file after your user approves it' }] });
            }
            app.requireInstance();
            const result = await importUnloadXML(app.sdk, xml, records);
            const verified = result.problems.length === 0;
            const counts = {};
            for (const { status } of result.problems) counts[status] = (counts[status] || 0) + 1;
            app.ok({ ...data, ...result, verified }, {
              summary: verified ? `Imported ${what}; a re-read finds each record present (gone, for DELETE) with the file's sys_updated_on and sys_mod_count where it has them`
                : `Import incomplete or unverified: ${result.landed} of ${records.length} record(s) landed; ${Object.entries(counts).map(([status, n]) => `${n} ${status.replace('_', ' ')}`).join(', ')}`,
            });
            if (!verified) process.exitCode = 1;
          }),
        })
        .command({
          command: 'inspect <table> <identifier>',
          aliases: ['debug', 'diag'],
          describe: 'Inspect a record: show audit history, business rules, and running flows',
          discoveryTasks: [{
            phrases: ['record history', 'audit history', 'record changes', 'show record history', 'who changed a record'],
            args: ['--json'], description: 'Inspect audit history for the specified table and record',
          }],
          builder: (y) => y
            .positional('table', { describe: 'Table name (e.g. incident)', type: 'string' })
            .positional('identifier', { describe: 'Record sys_id or number', type: 'string' }),
          handler: wrap(async (argv, app) => {
            const { inspectRecord, formatInspectOutput } = await import('../records/inspect.js');
            const result = await inspectRecord(app, argv.table, argv.identifier);
            const breadcrumbs = [
              ...result.flows.map(f => ({
                action: 'show',
                cmd: `jsn flows show "${f.flow}"`,
                description: `View flow details for ${f.flow}`,
              })),
              ...result.businessRules.slice(0, 5).map(br => ({
                action: 'show',
                cmd: `jsn rules show "${br.name}"`,
                description: `View business rule: ${br.name}`,
              })),
            ];
            app.ok({ ...result, _formatted: formatInspectOutput(result) }, {
              summary: `Inspected ${argv.table} ${argv.identifier}`,
              breadcrumbs,
            });
          }),
        })
        .command({
          command: 'versions <table> <identifier>',
          describe: 'List a record\'s update versions and compare one to the current version (read-only)',
          discoveryTasks: [{
            phrases: ['version history', 'record versions', 'compare to current', 'which update set captured a record', 'every update set a record is in', 'show latest update'],
            args: ['--json'], description: 'List sys_update_version history and every update set capture for one record',
          }],
          builder: (y) => y
            .positional('table', { describe: 'Table name (e.g. sys_script_include)', type: 'string' })
            .positional('identifier', { describe: 'Record sys_id, number or name, or the value of --identifier-field', type: 'string' })
            .option('identifier-field', { type: 'string', describe: 'Exact identifier field (default: number or name as the table has them, then sys_id), e.g. name' })
            .option('limit', { type: 'number', default: 20, describe: 'Max versions, and max captured updates, newest first (1-200)' })
            .option('diff', { type: 'number', describe: 'Compare version N (1 = newest) to the current version' })
            .epilogue('Versions come from sys_update_version by the record\'s sys_update_name; current means the version in state current, not the live record.\nExample: jsn records versions sys_script_include MyUtil --identifier-field name --diff 2'),
          handler: wrap(async (argv, app) => {
            app.requireInstance();
            const { recordVersions, formatVersions } = await import('../records/versions.js');
            const data = await recordVersions(app.sdk, { table: argv.table, identifier: argv.identifier, identifierField: argv.identifierField, limit: argv.limit, diff: argv.diff });
            Object.defineProperty(data, '_formatted', { value: formatVersions(data), enumerable: false });
            app.ok(data, { summary: `${data.count} version(s) of ${data.record.update_name}${data.diff ? `; version ${data.diff.version} vs current: ${data.diff.status}` : ''}` });
          }),
        })
        .command({
          command: 'revert <table> <identifier>',
          describe: 'Revert a record to its base system version, or to an earlier version of it',
          discoveryTasks: [{
            phrases: ['undo a change', 'revert a change', 'put back the earlier version', 'revert to an earlier version', 'revert to a previous version', 'go back to a previous version'],
            args: [], description: 'Put a record update sets track back to an earlier version (--version, from jsn records versions) or its base system version',
          }],
          builder: (y) => y
            .positional('table', { describe: 'Table name (e.g. sys_script_include)', type: 'string' })
            .positional('identifier', { describe: 'Record sys_id, number or name, or the value of --identifier-field', type: 'string' })
            .option('identifier-field', { type: 'string', describe: 'Exact identifier field (default: number or name as the table has them, then sys_id), e.g. name' })
            .option('version', { type: 'string', describe: 'Version to revert to: its number as jsn records versions lists it (1 is the newest) or its sys_id (default: the newest base system version)' })
            .option('yes', CONFIRM_FLAG)
            .option('timeout', { type: 'number', default: BACKGROUND_SCRIPT_TIMEOUT_SECONDS, describe: 'Seconds to wait; when the wait ends jsn cancels the script on the instance (Ctrl-C cancels it too)' })
            .epilogue('Runs the platform\'s Revert to this version (GlideappUpdateVersion.revert) in a background script; it adds a new current version and writes the record. Without --version it reverts to the newest base system version, the only base version the platform reverts to. A record created on the instance has no base version, so pass --version with one of its own versions from jsn records versions. Needs admin and background script access.\nExample: jsn records revert sys_script_include MyUtil --identifier-field name\nExample: jsn records revert contract_sla <sys_id> --version 2\nExample: jsn records revert contract_sla <sys_id> --version <sys_update_version sys_id>'),
          handler: wrap(async (argv, app) => {
            app.requireInstance();
            const timeout = argv.timeout ?? BACKGROUND_SCRIPT_TIMEOUT_SECONDS;
            if (!Number.isInteger(timeout) || timeout < 1 || timeout > 14400) throw errUsage('--timeout must be a whole number of seconds from 1 to 14400. Nothing was reverted.');
            const { planRevert, revertQuestion, applyRevert, formatRevert } = await import('../records/revert.js');
            const plan = await planRevert(app.sdk, { table: argv.table, identifier: argv.identifier, identifierField: argv.identifierField, version: argv.version });
            await assertMutationRecordScope(app, plan.table, plan.sys_id);
            await confirmAction(app, argv, revertQuestion(plan), { destructive: false, rerun: ['records', 'revert', plan.table, plan.sys_id, '--version', plan.to_version] });
            let data;
            try { data = await applyRevert(app.sdk, plan, { timeout: timeout * 1000, timeoutFlag: '--timeout <seconds>' }); } finally { invalidateAfterMutation(app, plan.table); }
            Object.defineProperty(data, '_formatted', { value: formatRevert(data), enumerable: false });
            app.ok(data, {
              summary: `Reverted ${data.update_name} to ${data.base ? 'its base system version' : `version ${data.to_version}`}`,
              breadcrumbs: [
                { action: 'versions', cmd: `jsn records versions ${quoteShellArg(plan.table)} ${plan.sys_id}`, description: 'List the record\'s versions' },
                { action: 'undo', cmd: `jsn records revert ${quoteShellArg(plan.table)} ${plan.sys_id} --version ${data.from_version}`, description: 'Revert to the version before this revert' },
              ],
            });
          }),
        })
        .command({
          command: 'journal <table> <identifier>',
          describe: 'Read a record\'s comments and work notes as entries (read-only)',
          discoveryTasks: [{
            phrases: ['work notes', 'record comments', 'what did the last work note say', 'journal entries', 'comment history'],
            args: ['--json'], description: 'List sys_journal_field entries for one record, newest first',
          }],
          builder: (y) => y
            .positional('table', { describe: 'Table name (e.g. incident)', type: 'string' })
            .positional('identifier', { describe: 'Record sys_id or number', type: 'string' })
            .option('identifier-field', { type: 'string', describe: 'Exact identifier field (default: number or name as the table has them, then sys_id), e.g. number' })
            .option('comments', { type: 'boolean', describe: 'Only comments' })
            .option('work-notes', { type: 'boolean', describe: 'Only work notes' })
            .option('element', { type: 'string', describe: 'Only this journal element, e.g. approval_history' })
            .option('limit', { type: 'number', default: 20, describe: 'Max entries, newest first (1-200)' })
            .epilogue('Entries come from sys_journal_field by element_id, so entries the platform stored under another name (incident notes also appear under name=task) are included. Times are UTC as the Table API returns them, not the caller\'s time zone; the record\'s rendered comments/work_notes string cannot be queried.\nExample: jsn records journal incident INC0010001 --work-notes --limit 5'),
          handler: wrap(async (argv, app) => {
            app.requireInstance();
            const selected = [argv.comments, argv.workNotes, argv.element].filter(Boolean).length;
            if (selected > 1) throw errUsage('Choose one of --comments, --work-notes or --element.');
            const element = argv.element || (argv.comments ? 'comments' : argv.workNotes ? 'work_notes' : undefined);
            const { recordJournal, formatJournal } = await import('../records/journal.js');
            const data = await recordJournal(app.sdk, { table: argv.table, identifier: argv.identifier, identifierField: argv.identifierField, element, limit: argv.limit });
            Object.defineProperty(data, '_formatted', { value: formatJournal(data), enumerable: false });
            app.ok(data, { summary: `${data.count} journal entr${data.count === 1 ? 'y' : 'ies'} for ${argv.table} ${argv.identifier}` });
          }),
        })
        .command({
          command: 'history <table> <identifier>',
          describe: 'List a record\'s field changes from sys_audit: when, who, field, old and new value (read-only)',
          discoveryTasks: [{
            phrases: ['who changed this field', 'when did this field change', 'field change history', 'audit trail for a record', 'old and new values'],
            args: ['--json'], description: 'List sys_audit field changes for one record, newest first',
          }],
          builder: (y) => y
            .positional('table', { describe: 'Table name (e.g. incident)', type: 'string' })
            .positional('identifier', { describe: 'Record sys_id, number or name, or the value of --identifier-field', type: 'string' })
            .option('identifier-field', { type: 'string', describe: 'Exact identifier field (default: number or name as the table has them, then sys_id), e.g. number' })
            .option('field', { type: 'string', describe: 'Only changes to this field' })
            .option('since', { type: 'string', describe: 'Only changes since a relative window (30m, 2h, 7d) or UTC date/time (YYYY-MM-DD[ HH:MM:SS])' })
            .option('limit', { type: 'number', default: 20, describe: 'Max changes, newest first (1-200)' })
            .epilogue('Changes come from sys_audit by the record\'s own table and raw sys_id, so a deleted record\'s history still reads by sys_id. Values are stored strings: reference fields hold sys_ids. Times are UTC. Inserts are audited only when glide.sys.audit_inserts is true; import sets, update set applies, Import XML and upgrades are never audited. sys_audit is admin-read by default.\nExample: jsn records history incident INC0010001 --field assigned_to'),
          handler: wrap(async (argv, app) => {
            app.requireInstance();
            const { recordHistory, formatHistory } = await import('../records/history.js');
            const data = await recordHistory(app.sdk, { table: argv.table, identifier: argv.identifier, identifierField: argv.identifierField, field: argv.field, since: argv.since, limit: argv.limit });
            Object.defineProperty(data, '_formatted', { value: formatHistory(data), enumerable: false });
            app.ok(data, { summary: data.count ? `${data.count} change(s) to ${data.record.table} ${data.record.sys_id}${data.pagination.has_more ? '; more exist' : ''}` : data.notes[0] });
          }),
        })
        .command({
          command: 'find <sys_id>',
          describe: 'Say which table holds a bare sys_id',
          discoveryTasks: [{
            phrases: ['which table is this sys_id', 'find a sys_id', 'what record is this sys_id', 'look up a sys_id', 'sys_id lookup'],
            args: ['--json'], description: 'Find the table and record a sys_id belongs to',
          }],
          builder: (y) => y
            .positional('sys_id', { describe: 'The 32-character sys_id', type: 'string' })
            .option('max-tables', { type: 'number', default: 10000, describe: 'Most base tables the background scripts query (1-20000)' })
            .option('time-limit', { type: 'number', default: 120, describe: 'Seconds the background scripts may search, in slices of up to 20 (1-600)' })
            .epilogue('Tries sys_metadata and task through the Table API, then background scripts of up to 20 seconds each query the base tables that have a sys_id field, in name order (children included), skipping remote and virtual tables. It writes no records of its own (the instance logs each script in its execution history), but the scripts run server-side code as jsn eval does, so read-only profiles refuse it as they refuse eval, and it needs a user who may run background scripts. A limit reached is reported as not found within the bound, and a miss exits 1.\nExample: jsn records find 0123456789abcdef0123456789abcdef --get data.table'),
          handler: wrap(async (argv, app) => {
            app.requireInstance();
            const { findRecord, formatFind } = await import('../records/find.js');
            const data = await findRecord(app.sdk, { sysId: argv.sys_id, maxTables: argv.maxTables, timeLimit: argv.timeLimit });
            Object.defineProperty(data, '_formatted', { value: formatFind(data), enumerable: false });
            app.ok(data, {
              summary: data.found ? `${data.sys_id} is a ${data.table} record`
                : data.search.complete ? `Not found in sys_metadata, task or the ${data.search.tables_tried} base tables searched`
                  : data.search.stopped_by ? `Not found within the bound: ${data.search.tables_tried} of ${data.search.base_tables} base tables searched`
                    : `Not found, but ${data.search.failed_tables} table(s) could not be queried`,
              breadcrumbs: data.found ? [{ action: 'show', cmd: `jsn records get --table ${data.table} --sys-id ${data.sys_id}`, description: `Show the ${data.table} record` }] : [],
            });
            if (!data.found) process.exitCode = 1;
          }),
        })
        .command({
          command: 'references <table> <identifier>',
          describe: 'List records that hold a record\'s sys_id: data records by default, configuration with --mode system (read-only)',
          discoveryTasks: [{
            phrases: ['where is this record used', 'what refers to this record', 'where used', 'find references to a record', 'is it safe to delete this group'],
            args: ['--plan'], description: 'Count every field holding one record\'s sys_id, then list the records; --mode system searches configuration',
          }],
          builder: (y) => y
            .positional('table', { describe: 'Table name (e.g. sys_user_group)', type: 'string' })
            .positional('identifier', { describe: 'Record sys_id, number or name, or the value of --identifier-field', type: 'string' })
            .option('identifier-field', { type: 'string', describe: 'Exact identifier field (default: number or name as the table has them, then sys_id), e.g. name' })
            .option('mode', { type: 'string', choices: ['data', 'system'], default: 'data', describe: 'data: records on ordinary tables; system: configuration (sys_metadata tables, conditions, properties, defaults)' })
            .option('plan', { type: 'boolean', describe: 'Read the dictionary and list the count queries without running any' })
            .option('scripts', { type: 'boolean', describe: 'With --mode system, also scan script fields (business rules, script includes, client scripts, UI actions, ...)' })
            .option('include-large', { type: 'boolean', describe: `Scan tables over ${100000} rows too (skipped and listed by default)` })
            .option('limit', { type: 'number', default: 20, describe: 'Max rows listed per source (1-100)' })
            .option('max-requests', { type: 'number', default: 2000, describe: 'Refuse a search that needs more count queries than this (1-20000)' })
            .epilogue([
              '--mode data (the default) reads the dictionary for reference and glide_list fields that can hold the record (its class and every parent class) on tables outside sys_metadata, skipping child tables that only repeat a parent\'s field, then adds catalog variable answers, workflow variable values and preferences. --mode system searches configuration: reference, glide_list and document ID fields on tables that extend sys_metadata, then conditions, encoded queries, properties, templates, dictionary and variable defaults and reference qualifiers; --scripts adds script fields. Neither mode searches the record\'s own child items (journal, attachments, audit, approvals, translations, emails) or log tables.',
              'Counts come before rows, one request at a time. A count or row read with no answer in 20 seconds is cancelled on the instance; three slow or rate-limited counts stop the run. LIKE scans of list fields and data tables follow a row count of their table, and tables over 100000 rows are only scanned with --include-large. Ctrl-C stops the run and cancels the count in flight on the instance.',
              'The output ends with what was not searched. A run with a failed count, a skipped large table, three slow or rate-limited counts, a budget stop or Ctrl-C is marked partial and exits 1. Flows are not searched; use jsn flows search --content.',
              'A run makes up to a few hundred counts and can take minutes on a busy instance (--plan shows the number first). --csv, --tsv and --markdown print only the referring records; --json adds the plan and what was not searched.',
              'Examples:',
              '  jsn records references sys_user_group <sys_id> --plan',
              '  jsn records references sys_user_group "Service Desk" --identifier-field name',
              '  jsn records references sys_user_group "Service Desk" --identifier-field name --mode system --scripts --json',
            ].join('\n')),
          handler: wrap(async (argv, app) => {
            app.requireInstance();
            const { findReferences, formatReferences } = await import('../records/references.js');
            // Ctrl-C stops between requests and cancels the count in flight; a second Ctrl-C exits at once.
            const controller = new AbortController();
            const interrupt = () => { process.stderr.write('\nStopping...\n'); controller.abort(); };
            process.once('SIGINT', interrupt);
            let data;
            try {
              data = await findReferences(app.sdk, { table: argv.table, identifier: argv.identifier, identifierField: argv.identifierField, mode: argv.mode, planOnly: argv.plan, scripts: argv.scripts, includeLarge: argv.includeLarge, limit: argv.limit, maxRequests: argv.maxRequests, signal: controller.signal, profile: argv.profile, instance: argv.instance });
            } finally {
              process.removeListener('SIGINT', interrupt);
            }
            Object.defineProperty(data, '_formatted', { value: formatReferences(data), enumerable: false });
            if (data.partial) process.exitCode = 1;
            // Delimited output carries only the records, so say there is a gap.
            if (data.partial && ['csv', 'tsv', 'markdown'].includes(app.output.getFormat())) process.stderr.write('⚠ Partial: some sources were not searched; rerun with --json, and without --csv, --tsv or --markdown, to see which.\n');
            if (data.mode === 'data' && !data.plan_only && ['csv', 'tsv', 'markdown'].includes(app.output.getFormat())) process.stderr.write('Configuration such as scheduled jobs and assignment rules was not searched; add --mode system to search it.\n');
            app.ok(data, { summary: data.plan_only ? `Plan: ${data.requests.planned} count queries for ${data.record.table} ${data.record.sys_id}` : `${data.records.length} ${data.mode} record(s) refer to ${data.record.table} ${data.record.sys_id}${data.partial ? ' (partial)' : ''}` });
          }),
        })

    },
    // Parent discovery through the output controller: the subcommand list is
    // registry-derived (argv.subcommands), so `jsn records --json` returns a
    // structured envelope instead of prose, and the descriptions can no longer
    // describe a different surface than the registrations (the previous
    // hand-written list advertised `inspect` as table schema/statistics).
    handler: wrap(async (argv, app) => {
      if (argv._[1]) return; // a subcommand ran — its own handler handled it
      const subcommands = argv.subcommands || [];
      const summary = 'Query and manage records in any ServiceNow table.';
      app.ok({
        command: 'records',
        subcommands,
        _formatted: formatCommandList({
          title: summary,
          commands: subcommands,
          footer: 'Run "jsn records <command> --help" for details.',
        }),
      }, { summary });
    }),
  };
}
