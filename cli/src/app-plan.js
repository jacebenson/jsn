// Read-only deploy preview (#762): what `jsn app deploy` would add, change and
// delete, plus the records that already live in the application's scope and
// that this package does not carry.
//
// Three rules are contracts, not conveniences:
//
//  * The preview reads only. Every request is a Table API GET: it never builds
//    an upload, never asks for an install tracker, never confirms anything and
//    never writes. A read-only profile can therefore run it, and a transport
//    fixture can assert that no mutating request was issued.
//  * "Change" is the package's own values compared with the instance's, field
//    by field — the same comparison `verifyInstall` performs after an install
//    (app-deploy.js `fieldDifference`). A timestamp is not evidence.
//  * Records in the app's scope that the package does not carry are reported
//    as `unmanaged` and are never a delete. A package install is
//    INSERT_OR_UPDATE and jsn never removes a record it did not author, so a
//    delete appears only for a tombstone the project commits
//    (`records/<table>/<slug>.deleted.json`, issue #763). Each one is reported
//    with whether the row is still there: present means the deploy will delete
//    it, absent means it is already gone and the delete is a no-op.
//
// The app row itself is part of the plan: `sys_app` is written by the install
// like any packaged record, so an absent row is an add and a differing field is
// a change. A scope already owned by a different application sys_id is a
// problem, because the installer refuses to register a pre-created scope.

import { appRowOf, validatePackageTarget, packageAppSysId, packagedDeletes, packagedRecords, recordVerificationFields, scopeVerificationFields } from './app-build-package.js';
import { errInvalidProject } from './app-project.js';
import { checkRecordsAgainstSchema, readInstanceSchema, newTableErrors } from './app-schema.js';
import {
  descriptorTargetProblems, fieldDifference, rawText, readbackColumn, readInstalledRowStrict,
  skippedDemoRecord, unreadReason, verifyDescriptorChoiceCarrier,
} from './app-deploy.js';
import { projectRecords } from './app-install-unit.js';
import { planTableDescriptors } from './app-table-descriptor.js';

// One page of Table API rows. The unmanaged scan asks only for sys_id, so this
// bound is about request size, not payload; a table that fills it is reported
// as truncated instead of being silently treated as complete.
export const SCAN_LIMIT = 10000;

/**
 * The tables this package writes, sorted: the only ones whose scope rows can be
 * attributed to it.
 *
 * A tombstone writes to its table too, so a table that holds only a tombstone
 * still needs its scope scan — otherwise its rows would be invisible to the
 * unmanaged report, which is the one place a delete must never come from.
 */
export function managedTables(project) {
  // A child is a record too: its table is written by the install (inside the
  // parent's payload or as its own member), so its scope rows must be scanned.
  // A table that holds only a tombstone needs the same scan, or its rows would
  // be invisible to the unmanaged report — the one place a delete must never
  // come from.
  return [...new Set([
    ...packagedRecords(project).map(record => record.table),
    ...packagedDeletes(project).map(tombstone => tombstone.table),
  ])].sort();
}

/** Strip values the install writes but the instance never stores (write instructions). */
function comparedFields(fields) {
  return fields.filter(field => field.verify !== false);
}

/**
 * Every field of `row` that differs from the package, in document order.
 *
 * @param {Array<object>} fields — recordVerificationFields/scopeVerificationFields
 * @param {object} row — raw instance row
 * @param {Set<string>|null} present — columns the table returned, or null to
 *   compare every field (the sys_app read mirrors the deploy's readback)
 */
function rowDifferences(fields, row, present, table = '', schema = null, record = null) {
  const differences = [];
  const columns = schema?.tables?.[table];
  for (const field of comparedFields(fields)) {
    if (present && !present.has(readbackColumn(field))) continue;
    const type = columns && Object.hasOwn(columns, field.name) ? columns[field.name]?.type : '';
    const difference = fieldDifference(type ? { ...field, type } : field, row[readbackColumn(field)], {
      table, record, actualRow: row,
    });
    if (difference) differences.push({ field: field.name, ...difference });
  }
  return differences;
}

/**
 * Read the application row exactly as the deploy's readback does: by scope, at
 * most two rows, raw values.
 *
 * The strict seam is what tells "the scope has no app row" apart from "the
 * response could not be read": a 2xx body without a result array throws here
 * instead of arriving as an empty list, so the plan can never call a malformed
 * answer a new application.
 */
async function readAppRows(sdk, project, fields) {
  try {
    const rows = await sdk.listStrict('sys_app', new URLSearchParams({
      sysparm_query: `scope=${project.app.scope}`,
      sysparm_fields: fields.map(field => field.name).join(','),
      sysparm_limit: '2',
      sysparm_display_value: 'false',
    }));
    return { rows: Array.isArray(rows) ? rows : [] };
  } catch (error) {
    return { error };
  }
}

/** One first line of an instance's complaint, bounded so a report stays readable. */
function oneLine(message) {
  const line = String(message ?? '').split('\n')[0].trim();
  return line.length > 300 ? `${line.slice(0, 297)}...` : line;
}

/**
 * Rows the instance holds on `table` inside the application's scope.
 *
 * A table without a sys_scope column cannot answer this question (the platform
 * rejects the encoded query), so the failure is reported as a table the scan
 * could not cover — not as a plan problem, and never as an empty result that
 * claims there is nothing there.
 */
async function scanScopeTable(sdk, table, appSysId) {
  try {
    // Strict: a malformed body must become an unscanned table, not an empty
    // scope that reports the package as leaving everything alone.
    const rows = await sdk.listStrict(table, new URLSearchParams({
      sysparm_query: `sys_scope=${appSysId}`,
      sysparm_fields: 'sys_id',
      sysparm_limit: String(SCAN_LIMIT),
      sysparm_display_value: 'false',
    }));
    return { rows: Array.isArray(rows) ? rows : [] };
  } catch (error) {
    return { error };
  }
}

/**
 * The same field check the deploy performs, run for the preview.
 *
 * A `--schema` cache is used as given; otherwise the dictionary is read from
 * the instance. A failed read is a plan problem rather than a crash: the rest of
 * the plan is still worth printing, and a problem already makes the exit
 * non-zero.
 *
 * @param {{sdk: object, project: object, schema: object|null}} input
 * @returns {Promise<{problems: string[], report: object}>}
 */
async function checkPlanFields({ sdk, project, schema }) {
  try {
    const dictionary = schema ?? await readInstanceSchema(sdk, [...new Set(projectRecords(project).map(record => record.table))].sort());
    const outcome = checkRecordsAgainstSchema(project, dictionary);
    const problems = [...outcome.errors];
    // A failed table read is a problem of its own: it says nothing about the fields just checked.
    try { problems.push(...await newTableErrors(sdk, project)); } catch (error) { problems.push(oneLine(error?.message) || String(error)); }
    for (const entry of outcome.unchecked) {
      problems.push(`${entry.file}: no columns were read for table "${entry.table}", so this record was not checked`);
    }
    const newTables = new Set();
    for (const record of projectRecords(project)) {
      if (record.table !== 'sys_db_object') continue;
      const name = rawText(record.fields?.name).trim();
      const cols = name ? dictionary?.tables?.[name] : null;
      if (name && (!cols || (Array.isArray(cols) ? cols.length === 0 : Object.keys(cols).length === 0))) {
        newTables.add(name);
      }
    }
    return {
      problems,
      newTables,
      dictionary: outcome.schema ?? dictionary,
      report: {
        checked: true,
        source: schema ? 'file' : 'instance',
        tables: outcome.tables,
        ...(outcome.package_tables ? { package_tables: outcome.package_tables } : {}),
        records_checked: outcome.checked,
        unverified_references: outcome.unverified,
      },
    };
  } catch (error) {
    const reason = oneLine(error?.message) || String(error);
    return { problems: [`record fields could not be checked: ${reason}`], newTables: new Set(), dictionary: null, report: { checked: false, error: reason } };
  }
}

/**
 * Preview an install without performing one.
 *
 * A `demo` record is not compared unless `demoData` is true, because the
 * install does not apply that folder without `--demo-data`; it is named under
 * `skipped_records` so the preview stays honest about what it left out.
 *
 * @param {{sdk: object, project: object, schema?: object|null, demoData?: boolean}} input — project from readAppProject()
 * @returns {Promise<object>} the plan report (no timestamps, stable ordering)
 */
export async function planAppPackage({ sdk, project, schema = null, demoData = false }) {
  // A project that cannot be packaged must not produce a plan: the preview is
  // of what a deploy would upload, and a deploy would refuse this project. That
  // includes a committed tombstone: the package installer ignores
  // action="DELETE" members, so a delete the preview advertised here could
  // never happen at deploy time.
  const errors = validatePackageTarget(project);
  if (errors.length) throw errInvalidProject(errors);

  const app = project.app;
  const appSysId = packageAppSysId(app);
  const adds = [];
  const changes = [];
  const deletes = [];
  const problems = [];
  const unmanaged = [];
  const unscanned = [];
  const unverified = [];
  const skippedRecords = [];
  let unchanged = 0;

  const scopeFields = scopeVerificationFields(project);
  const appRead = await readAppRows(sdk, project, scopeFields);
  const appRows = appRead.rows ?? [];
  let appRecord = 'unreadable';
  const appFile = appRowOf(project)?.file ?? 'app.js';

  // The deploy refuses a field the target table does not have, so the preview
  // checks it too. A plan that says "ready" followed by a deploy that says
  // "not a column" is a lie about what would happen. Both reads are read-only.
  const fieldCheck = await checkPlanFields({ sdk, project, schema });
  const dictionary = fieldCheck.dictionary ?? null;
  problems.push(...fieldCheck.problems);
  try {
    problems.push(...await descriptorTargetProblems({ sdk, project }));
  } catch (error) {
    problems.push(`descriptor-bearing table target check could not run: ${oneLine(error?.message) || String(error)}`);
  }

  if (appRead.error) {
    const reason = oneLine(appRead.error?.message) || String(appRead.error);
    problems.push(`sys_app: the application row could not be read (${reason}), so this plan cannot say `
      + 'whether the scope already exists or would be added.');
  } else if (appRows.length === 0) {
    appRecord = 'add';
    adds.push({ table: 'sys_app', sys_id: appSysId, file: appFile });
  } else if (appRows.length > 1) {
    appRecord = 'conflict';
    problems.push(`sys_app: the instance returned ${appRows.length} rows for scope ${app.scope}; an install requires exactly one`);
  } else if (rawText(appRows[0].sys_id) !== appSysId) {
    appRecord = 'conflict';
    const owner = rawText(appRows[0].sys_id) || '(no sys_id)';
    problems.push(`sys_app: scope ${app.scope} on the instance belongs to app ${owner}, not the package's ${appSysId}. `
      + 'The installer refuses a scope that already exists, so this deploy would fail.');
  } else {
    const differences = rowDifferences(scopeFields, appRows[0], null, 'sys_app', dictionary);
    if (differences.length) {
      appRecord = 'change';
      changes.push({ table: 'sys_app', sys_id: appSysId, file: appFile, fields: differences });
    } else {
      appRecord = 'unchanged';
      unchanged += 1;
    }
  }

  // Tables created by sys_db_object in this package do not exist on the target
  // instance yet, so rows on them are always adds and must not be queried.
  const packageTables = fieldCheck.newTables ?? new Set();

  // A row the platform made under its own sys_id (a label, collection or table
  // row) is this package's row, matched by its key exactly as the deploy's
  // readback matches it.
  const keyed = [];
  const matchedByKey = [];
  const descriptors = planTableDescriptors(project).descriptors;
  for (const record of packagedRecords(project)) {
    if (record.install === 'demo' && demoData !== true) {
      skippedRecords.push(skippedDemoRecord(record));
      continue;
    }
    if (packageTables.has(record.table)) {
      adds.push({ table: record.table, sys_id: record.sys_id, file: record.file });
      continue;
    }
    const all = recordVerificationFields(record, app);
    let read;
    try {
      // Strict, as the tombstone read is: an unreadable row must not present
      // itself as an absent one, which the plan would report as an add.
      read = await readInstalledRowStrict(sdk, record, all.map(readbackColumn));
    } catch (error) {
      const reason = oneLine(error?.message) || String(error);
      problems.push(`${record.table}/${record.sys_id}: the instance's row could not be read (${reason}), `
        + 'so this plan cannot say whether it exists or would be added.');
      continue;
    }
    const fields = read.key ? all.filter(field => field.name !== 'sys_id') : all;
    if (read.rows.length === 0) {
      if (record.table === 'sys_choice_set') {
        try {
          const carrier = await verifyDescriptorChoiceCarrier({
            sdk, project, record, app, schema: dictionary, descriptors,
          });
          if (carrier?.satisfied) {
            unchanged += 1;
            continue;
          }
        } catch (error) {
          const reason = oneLine(error?.message) || String(error);
          problems.push(`${record.table}/${record.sys_id}: the descriptor carrier's child choices could not be read (${reason}), `
            + 'so this plan cannot say whether it exists or would be added.');
          continue;
        }
      }
      adds.push({ table: record.table, sys_id: record.sys_id, file: record.file });
      continue;
    }
    if (read.rows.length > 1) {
      problems.push(`${record.table}/${record.sys_id}: the instance holds ${read.rows.length} rows for ${read.key}; `
        + 'the deploy\'s readback requires exactly one');
      continue;
    }
    if (read.key) keyed.push(`${record.table}/${read.sysId}`);
    const row = read.rows[0];
    // A field the target table does not expose is carried in the payload but
    // cannot be compared, exactly as the deploy's readback reports it: never
    // silently drop it, and never call it a change. A reference the instance
    // did not show leaves the record unverified, as it does in the deploy.
    let unread = false;
    for (const field of fields) {
      if (field.verify !== false && !read.present.has(readbackColumn(field))) {
        unverified.push(`${record.table}/${record.sys_id} ${field.name}: ${unreadReason(field)}`);
        if (field.readAs) unread = true;
      }
    }
    // A packaged id that already belongs to another application is not a
    // routine update: the install would move that record into this scope.
    const storedScope = read.present.has('sys_scope') ? rawText(row.sys_scope) : '';
    if (storedScope && storedScope !== appSysId) {
      problems.push(read.key
        ? `${record.table}/${record.sys_id}: the row for ${read.key} belongs to scope ${storedScope} on the instance, `
          + `so the deploy's readback would fail on sys_scope.`
        : `${record.table}/${record.sys_id} belongs to scope ${storedScope} on the instance; `
          + `installing this package would move it into ${app.scope}.`);
    }
    const differences = rowDifferences(fields, row, read.present, record.table, dictionary, record);
    if (differences.length) changes.push({ table: record.table, sys_id: record.sys_id, file: record.file, fields: differences });
    else {
      unchanged += 1;
      const unverifiedOwnership = record.table === 'sys_db_object' && !read.present.has('sys_scope');
      if (read.key && !unread && !unverifiedOwnership) {
        matchedByKey.push(`${record.table}/${record.sys_id} is ${record.table}/${read.sysId} (${read.key})`);
      }
    }
  }

  const packaged = new Set([...packagedRecords(project).map(record => `${record.table}/${record.sys_id}`), ...keyed]);

  // No delete ever comes from the preview: the build above already refused a
  // project carrying one, because the package installer ignores action="DELETE"
  // members (#791, #1069). `deletes` stays in the report so a consumer reads one
  // shape, and it is always empty for a plan that exists at all.


  for (const table of managedTables(project)) {
    if (packageTables.has(table)) continue;
    const scanned = await scanScopeTable(sdk, table, appSysId);
    if (scanned.error) {
      unscanned.push({
        table,
        status: typeof scanned.error.status === 'number' ? scanned.error.status : null,
        reason: oneLine(scanned.error.message) || 'the scope query failed',
      });
      continue;
    }
    if (scanned.rows.length >= SCAN_LIMIT) {
      unscanned.push({ table, status: null, reason: `stopped at ${SCAN_LIMIT} rows; the unmanaged list may be incomplete` });
    }
    for (const row of scanned.rows) {
      const sysId = rawText(row.sys_id);
      if (!sysId || packaged.has(`${table}/${sysId}`)) continue;
      unmanaged.push({ table, sys_id: sysId });
    }
  }
  unmanaged.sort((left, right) => left.table.localeCompare(right.table) || left.sys_id.localeCompare(right.sys_id));

  return {
    app: app.name,
    scope: app.scope,
    version: app.version,
    sys_id: appSysId,
    backend: 'package',
    plan: true,
    written_to_instance: false,
    app_record: appRecord,
    adds,
    changes,
    deletes,
    // The deploy gate's input: a package plan never carries a delete, because a
    // tombstoned project is refused before the plan is built.
    requires_allow_deletes: false,
    unmanaged,
    unscanned_tables: unscanned,
    // Fields carried in the payload that the target tables do not expose: the
    // plan cannot compare them and says so, as the deploy's readback does.
    unverified_fields: unverified,
    // Rows the platform made under its own sys_id, found and compared by their
    // natural key exactly as the deploy's readback reports them.
    ...(matchedByKey.length ? { matched_by_key: matchedByKey } : {}),
    // Demo rows the install would skip without --demo-data: named, never counted as compared.
    skipped_records: skippedRecords,
    problems,
    // What the field check covered before an install would be attempted, in the
    // same shape the deploy reports after its own check.
    schema: fieldCheck.report,
    counts: {
      adds: adds.length,
      changes: changes.length,
      deletes: deletes.length,
      unmanaged: unmanaged.length,
      unchanged,
    },
    notes: [
      'A package install inserts or updates the records it carries; a delete happens only for a '
      + 'committed tombstone (records/<table>/<slug>.deleted.json). Records in scope that this package '
      + 'does not carry are listed under unmanaged and are left untouched.',
      `The unmanaged scan reads at most ${SCAN_LIMIT} rows per table the package writes; a table `
      + 'that returns the bound is reported as truncated.',
    ],
  };
}

/**
 * The human summary of a plan. Deterministic: no clock, no counts derived from
 * anything but the plan itself, so two runs with no local change are identical
 * (and an empty plan says so in one sentence).
 */
export function planSummary(plan, instance) {
  const lines = [
    `Plan for app "${plan.app}" ${plan.version} (scope ${plan.scope}) on ${instance}`,
    `  app record sys_app/${plan.sys_id}: ${plan.app_record}`,
    `  adds ${plan.counts.adds}, changes ${plan.counts.changes}, deletes ${plan.counts.deletes}, `
      + `unmanaged ${plan.counts.unmanaged}, unchanged ${plan.counts.unchanged}`,
    `  unmanaged scan: at most ${SCAN_LIMIT} rows per table`,
  ];
  for (const add of plan.adds) lines.push(`    add       ${add.table}/${add.sys_id}  ${add.file}`);
  for (const change of plan.changes) {
    lines.push(`    change    ${change.table}/${change.sys_id}  ${change.file}`);
    for (const field of change.fields) {
      lines.push(`      ${field.field}${fieldLine(field)}`);
    }
  }
  for (const row of plan.deletes) {
    lines.push(`    delete    ${row.table}/${row.sys_id}  ${row.file}  `
      + (row.present ? '(present: the deploy will delete it)' : '(already absent: the delete is a no-op)'));
  }
  for (const record of plan.unmanaged) {
    lines.push(`    unmanaged ${record.table}/${record.sys_id}  (in scope, not in this package; left untouched)`);
  }
  for (const table of plan.unscanned_tables) {
    lines.push(`    unscanned ${table.table}: ${table.reason}`);
  }
  if (plan.unverified_fields.length) {
    lines.push(`  fields the instance does not expose (${plan.unverified_fields.length}):`);
    for (const line of plan.unverified_fields) lines.push(`    ${line}`);
  }
  if (plan.skipped_records?.length) {
    lines.push(`  records skipped for demo data (${plan.skipped_records.length}):`);
    for (const line of plan.skipped_records) lines.push(`    ${line}`);
  }
  if (plan.schema) lines.push(schemaCheckLine(plan.schema));
  for (const problem of plan.problems) lines.push(`  problem: ${problem}`);
  lines.push(plan.adds.length || plan.changes.length || plan.deletes.length || plan.unmanaged.length
    ? 'Nothing was written.'
    : plan.unverified_fields.length
      ? 'No changes in the fields compared; the fields above could not be compared.'
      : plan.skipped_records?.length
        ? 'No changes in the records compared; demo records were skipped because --demo-data was not passed.'
        : 'No changes: the instance holds exactly what this package carries.');
  return lines.join('\n');
}

/**
 * One line describing what the field check covered, in the same words the
 * deploy's summary uses.
 */
function schemaCheckLine(schema) {
  if (!schema.checked) return `  schema: not checked (${schema.error || 'the dictionary could not be read'})`;
  const records = schema.records_checked === 1 ? 'record' : 'records';
  return `  schema: ${schema.tables} table(s) from ${schema.source}, ${schema.records_checked} ${records} checked, `
    + `${schema.unverified_references} unverified reference(s)`;
}

function fieldLine(field) {
  if (field.code) {
    return `: script bytes package ${field.package_bytes}, instance ${field.instance_bytes}, `
      + `first difference at byte ${field.first_difference_byte}`;
  }
  return `: package ${JSON.stringify(field.package_value)}, instance ${JSON.stringify(field.instance_value)}`;
}