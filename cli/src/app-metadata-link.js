// Decide how one record travels in an app package — as an app-metadata record,
// or wrapped in a Metadata Snapshot (`sys_metadata_link`) — and emit the wrapper.
//
// WHY. A package install is INSERT_OR_UPDATE, so the first install writes every
// row. An *upgrade* is not the same operation: the installer reapplies only the
// rows the platform knows belong to this application. A row on a table that
// extends `sys_metadata` is known automatically. A row on any other table is
// not: shipped as a bare update document it installs once and is skipped on
// every later upgrade, so "bump the version and upgrade" silently keeps the old
// row. The platform's own mechanism for such a row is a Metadata Snapshot: a
// `sys_metadata_link` record whose `payload` holds the row and whose `directory`
// decides when the payload is applied. `directory` is `update` for "New Install
// and Upgrades", `unload` for "New Install" and `unload.demo` for "New Install
// with Demo Data" (KB0689588, "Including Demo Data in a Scoped Application").
//   https://support.servicenow.com/kb?id=kb_article_view&sysparm_article=KB0689588
//   https://docs.servicenow.com/r/application-development/t_IncludeApplicationData.html
//
// The row shape is evidenced, not inferred:
//   * An exported `sys_metadata_link` document from a real app package carries
//     directory, documentkey, payload, sys_id, sys_name, sys_scope,
//     sys_update_name and tablename. Its payload is the target record's own
//     `record_update` document, CDATA-wrapped.
//     https://github.com/JonCraneNOW/SN_Echo_Integration/blob/master/update/sys_metadata_link_14b7e040db72f60015f2de01ce96191e.xml
//   * The platform's "Create Application File" UI action builds the row with
//     payload = gs.unloadRecordToXML(record), documentkey = record.sys_id,
//     tablename = the record's table, sys_name = the record's display value and
//     directory = the folder the user chose.
//     https://www.servicenow.com/community/developer-forum/api-for-create-application-file-from-record/m-p/1906371
//   * A snapshot's payload is a point-in-time serialization of the source row:
//     editing the source does not update the snapshot, so a rebuild has to
//     re-serialize the row instead of reusing the previous payload.
//     https://www.servicenow.com/community/developer-articles/implementation-and-use-case-for-a-singleton-pattern-in/ta-p/2927425
//
// A build never contacts an instance, so it cannot read `sys_db_object` to ask
// whether a table extends `sys_metadata`. The ancestry below is taken per table
// from the official SDK's generated platform table definitions for the release
// the package format is pinned to (`extends:` is the platform's own answer, not
// a guess from a table-name convention):
//   npm @servicenow/sdk-core@4.14.3, dist/fluent/tables/<table>.now.js
//
// A table with no entry defaults to `wrapped`, because an unwrapped row never
// upgrades. That default is visible, never silent: the build adds a warning for
// every table that used it, so a maintainer can add the real, evidenced decision
// instead of shipping on a guess.

import { escapeXmlText, escapeXmlAttribute, derivedSysId } from './app-build-update-set.js';
import { installDirectory } from './app-project.js';

export const METADATA = 'metadata';
export const WRAPPED = 'wrapped';
export const METADATA_LINK_TABLE = 'sys_metadata_link';
/** "New Install and Upgrades" — the folder that makes an upgrade reapply the row. */
export const METADATA_LINK_DIRECTORY = 'update';

const SDK_TABLES = 'npm @servicenow/sdk-core@4.14.3, dist/fluent/tables';
const SHAPE_EVIDENCE = 'sys_metadata_link document shape: '
  + 'https://github.com/JonCraneNOW/SN_Echo_Integration/blob/master/update/sys_metadata_link_14b7e040db72f60015f2de01ce96191e.xml';

/** One explicit decision, frozen so a caller cannot rewrite the contract. */
function entry(decision, reason, evidence) {
  return Object.freeze({ decision, reason, evidence, explicit: true });
}

const METADATA_LINK_TABLES = Object.freeze({
  sys_script: entry(METADATA,
    'Business rules are application metadata; the platform tracks the row in sys_metadata and an upgrade reapplies it.',
    `${SDK_TABLES}/sys_script.now.js: extends 'sys_metadata'`),
  sys_script_include: entry(METADATA,
    'Script includes are application metadata; the platform tracks the row in sys_metadata and an upgrade reapplies it.',
    `${SDK_TABLES}/sys_script_include.now.js: extends 'sys_metadata'`),
  sys_script_client: entry(METADATA,
    'Client scripts are application metadata; the platform tracks the row in sys_metadata and an upgrade reapplies it.',
    `${SDK_TABLES}/sys_script_client.now.js: extends 'sys_metadata'`),
  sys_ui_action: entry(METADATA,
    'UI actions are application metadata; the platform tracks the row in sys_metadata and an upgrade reapplies it.',
    `${SDK_TABLES}/sys_ui_action.now.js: extends 'sys_metadata'`),
  sys_ui_page: entry(METADATA,
    'UI pages are application metadata; the platform tracks the row in sys_metadata and an upgrade reapplies it.',
    `${SDK_TABLES}/sys_ui_page.now.js: extends 'sys_metadata'`),
  sys_security_acl: entry(METADATA,
    'ACLs are application metadata; the platform tracks the row in sys_metadata and an upgrade reapplies it.',
    `${SDK_TABLES}/sys_security_acl.now.js: extends 'sys_metadata'`),
  sys_db_object: entry(METADATA,
    'Tables are application metadata; a table wrapped in sys_metadata_link is made by its dictionary rows first, loses a parent given by name and takes a platform sys_id.',
    `${SDK_TABLES}/sys_db_object.now.js: extends 'sys_metadata'`),
  sys_dictionary: entry(METADATA,
    'Dictionary entries are application metadata; the platform tracks the row in sys_metadata and an upgrade reapplies it.',
    `${SDK_TABLES}/sys_dictionary.now.js: extends 'sys_metadata'`),
  sys_index: entry(METADATA,
    'Table indexes are application metadata; the platform makes the database index when the row lands.',
    `${SDK_TABLES}/ has no sys_index.now.js in 4.14.3; sys_index extends Application File, and a live install and `
      + 'upgrade made each index (ships as plain /update/sys_index_<sys_id>.xml metadata).'),
  sys_properties: entry(METADATA,
    'System properties are application metadata; the platform tracks the row in sys_metadata and an upgrade reapplies it.',
    `${SDK_TABLES}/sys_properties.now.js: extends 'sys_metadata'`),
  sys_rest_message: entry(METADATA,
    'REST messages are application metadata; the platform tracks the row in sys_metadata and an upgrade reapplies it.',
    `${SDK_TABLES}/sys_rest_message.now.js: extends 'sys_metadata'`),
  sys_ws_definition: entry(METADATA,
    'Scripted REST APIs are application metadata; the platform tracks the row in sys_metadata and an upgrade reapplies it.',
    `${SDK_TABLES}/sys_ws_definition.now.js: extends 'sys_metadata'`),
  sys_scope_privilege: entry(METADATA,
    'Cross-scope privileges are application metadata; the platform tracks the row in sys_metadata and an upgrade reapplies it.',
    `${SDK_TABLES}/sys_scope_privilege.now.js: extends 'sys_metadata'`),
  sys_hub_flow: entry(METADATA,
    'Flows are application metadata through the sys_hub_flow_base chain, so an upgrade reapplies them without a snapshot.',
    `${SDK_TABLES}/sys_hub_flow.now.js: extends 'sys_hub_flow_base', whose definition extends 'sys_hub_flow_block' -> 'sys_metadata'`),
  sp_widget: entry(METADATA,
    'Service Portal widgets are application metadata; the platform tracks the row in sys_metadata and an upgrade reapplies it.',
    `${SDK_TABLES}/sp_widget.now.js: extends 'sys_metadata'`),
  sys_report: entry(METADATA,
    'Reports are application metadata through the analytics_visualization chain, so an upgrade reapplies them without a snapshot.',
    `${SDK_TABLES}/sys_report.now.js: extends 'analytics_visualization' -> 'par_component' -> 'sys_metadata'`),
  sys_user_role: entry(METADATA,
    'Roles are application metadata (unlike the assignment tables under them); an upgrade reapplies the role row itself.',
    `${SDK_TABLES}/sys_user_role.now.js: extends 'sys_metadata'`),

  // The tables issue #764 groups into an install unit are metadata in the
  // platform's own terms: they are customization records that appear in an
  // update set under their own update name, which is what `sys_metadata`
  // membership means. Two of them are confirmed in the SDK's generated table
  // definitions; the two UI Policy tables are absent from SDK 4.14.3, so their
  // entry says so rather than pretending to a source it does not have.
  sys_security_acl_role: entry(METADATA,
    'ACL required-role rows are customization records with their own update name, so an upgrade reapplies them without a snapshot.',
    `${SDK_TABLES}/sys_security_acl_role.now.js: extends 'sys_metadata'`),
  sys_dictionary_override: entry(METADATA,
    'Dictionary overrides are customization records with their own update name, so an upgrade reapplies them without a snapshot.',
    `${SDK_TABLES}/sys_dictionary_override.now.js: extends 'sys_metadata'`),
  sys_ui_policy: entry(METADATA,
    'UI policies are customization records tracked by the platform as application metadata.',
    `${SDK_TABLES}/ has no sys_ui_policy.now.js in 4.14.3; classified from the platform record `
      + '(a UI policy carries sys_update_name and ships in update sets as customization). '
      + 'Pending a live confirmation.'),
  sys_ui_policy_action: entry(METADATA,
    'UI policy actions are customization records tracked with their policy as application metadata.',
    `${SDK_TABLES}/ has no sys_ui_policy_action.now.js in 4.14.3; classified from the platform record `
      + '(the action carries its own sys_update_name and ships as customization). Pending a live confirmation.'),

  // Issue #1085: six tables that extend sys_metadata (or ship as customization
  // metadata) where wrapping in sys_metadata_link silently drops the target row
  // on install while keeping only the link record.
  sys_choice_set: entry(METADATA,
    'Choice sets are application metadata; wrapping in sys_metadata_link silently drops the choice set row on install.',
    `${SDK_TABLES}/ has no sys_choice_set.now.js in 4.14.3; classified from issue #1085 live install verification `
      + '(ships as plain /update/sys_choice_set_<sys_id>.xml metadata).'),
  sys_ui_list: entry(METADATA,
    'UI lists are application metadata; wrapping in sys_metadata_link silently drops the list row on install.',
    `${SDK_TABLES}/ has no sys_ui_list.now.js in 4.14.3; classified from issue #1085 live install verification `
      + '(ships as plain /update/sys_ui_list_<sys_id>.xml metadata).'),
  sys_script_email: entry(METADATA,
    'Notification email scripts are application metadata; wrapping in sys_metadata_link silently drops the script row on install.',
    `${SDK_TABLES}/ has no sys_script_email.now.js in 4.14.3; classified from issue #1085 live install verification `
      + '(ships as plain /update/sys_script_email_<sys_id>.xml metadata).'),
  http_connection: entry(METADATA,
    'HTTP connection records are application metadata; wrapping in sys_metadata_link silently drops the connection row on install.',
    `${SDK_TABLES}/ has no http_connection.now.js in 4.14.3; classified from issue #1085 live install verification `
      + '(ships as plain /update/http_connection_<sys_id>.xml metadata).'),
  sys_ui_message: entry(METADATA,
    'UI messages are application metadata; wrapping in sys_metadata_link silently drops the message row on install.',
    `${SDK_TABLES}/ has no sys_ui_message.now.js in 4.14.3; classified from issue #1085 live install verification `
      + '(ships as plain /update/sys_ui_message_<sys_id>.xml metadata).'),
  ts_group: entry(METADATA,
    'Text search groups are application metadata; wrapping in sys_metadata_link silently drops the group row on install.',
    `${SDK_TABLES}/ has no ts_group.now.js in 4.14.3; classified from issue #1085 live install verification `
      + '(ships as plain /update/ts_group_<sys_id>.xml metadata).'),

  sys_choice: entry(WRAPPED,
    'sys_choice is not a sys_metadata descendant, so a bare choice row is skipped by an upgrade; its snapshot is what the app carries.',
    'cli/src/command-families.js (choices capability): "sys_choice is not a sys_metadata descendant"; '
      + `${SDK_TABLES}/ has no sys_choice.now.js to claim otherwise`),
  sys_user: entry(WRAPPED,
    'Sys_user is a base data table, not metadata; a bare row would install once and never upgrade.',
    `${SDK_TABLES}/sys_user.now.js declares no extends (a root table)`),
  sys_user_group: entry(WRAPPED,
    'Sys_user_group is a base data table, not metadata; a bare row would install once and never upgrade.',
    `${SDK_TABLES}/sys_user_group.now.js declares no extends (a root table)`),
  sys_attachment: entry(WRAPPED,
    'Attachments are data rows, not metadata; a bare row would install once and never upgrade.',
    `${SDK_TABLES}/sys_attachment.now.js declares no extends (a root table)`),
});

/**
 * The tables this release claims a considered decision for.
 *
 * jsn accepts any valid table name in a project, so this is not a whitelist:
 * it is the coverage contract for the decision table. Every entry must have a
 * reason and evidence, and cli/test/app-metadata-link.test.js fails when a table
 * is added here without one. A table outside this list still builds — wrapped by
 * default, with a warning — which is the honest answer when no per-table
 * evidence exists.
 */
export const SUPPORTED_RECORD_TABLES = Object.freeze(Object.keys(METADATA_LINK_TABLES).sort());

/** The decision for one table, with the default made explicit rather than silent. */
export function decisionFor(table) {
  const found = METADATA_LINK_TABLES[table];
  if (found) return { table, ...found };
  return {
    table,
    decision: WRAPPED,
    reason: 'no per-table decision: an unwrapped row is never changed by an upgrade, so the default wraps it',
    evidence: SHAPE_EVIDENCE,
    explicit: false,
  };
}

/** Tables from `tables` that have no explicit decision. Empty means full coverage. */
export function missingDecisions(tables) {
  return tables.filter(table => !METADATA_LINK_TABLES[table]);
}

/** The one-line warning the build shows for a table that used the default. */
export function defaultWrappedWarning(table) {
  return `table "${table}": no per-table wrapping decision; wrapped in a sys_metadata_link by default `
    + 'because an unwrapped row is never changed by an upgrade. '
    + 'Add an evidenced decision in cli/src/app-metadata-link.js if this table is application metadata.';
}

/**
 * The sys_id of the snapshot row itself.
 *
 * Derived from the record's identity, not random: a rebuild must carry the same
 * link row or a redeploy would add a second snapshot for the same source row.
 * The link row lives in a different table from the record it carries, so this id
 * cannot collide with the record's own sys_id.
 */
export function metadataLinkSysId(record) {
  return derivedSysId('jsn-sys-metadata-link', String(record.table), String(record.sys_id));
}

/** `update/sys_metadata_link_<link sys_id>.xml` — the inventory's path, no leading slash. */
export function metadataLinkXmlPath(record) {
  return `${installDirectory(record.install)}/${METADATA_LINK_TABLE}_${metadataLinkSysId(record)}.xml`;
}

/**
 * The label the platform shows for a snapshot.
 *
 * A real snapshot stores the source row's display value. A build cannot know a
 * table's display field offline, so this prefers the authored `name`, then
 * `title`, then an authored `sys_name`, and falls back to the record id. It is a
 * label only — nothing in the install or the upgrade decision reads it.
 */
function snapshotLabel(record) {
  for (const name of ['name', 'title', 'sys_name']) {
    const value = record.fields?.[name];
    if (value !== undefined && value !== null && String(value) !== '') return String(value);
  }
  return String(record.sys_id);
}

/**
 * The `<sys_metadata_link>` row's fields, in document order.
 *
 * `documentkey` + `tablename` name the row the payload creates, and `directory`
 * decides that the payload is applied on install *and* upgrade. The payload is
 * the record's own, already-escaped `record_update` document, so its sys_id,
 * references and every authored field travel unchanged.
 *
 * @param {{record: object, appSysId: string, innerXml: string}} input
 * @returns {Array<{name: string, value: string}>}
 */
export function metadataLinkFields({ record, appSysId, innerXml }) {
  return [
    { name: 'sys_id', value: metadataLinkSysId(record) },
    { name: 'sys_scope', value: String(appSysId) },
    { name: 'sys_update_name', value: `${METADATA_LINK_TABLE}_${metadataLinkSysId(record)}` },
    { name: 'directory', value: installDirectory(record.install) },
    { name: 'documentkey', value: String(record.sys_id) },
    { name: 'tablename', value: String(record.table) },
    { name: 'sys_name', value: snapshotLabel(record) },
    { name: 'payload', value: innerXml },
  ];
}

/**
 * One `<record_update>` document carrying a Metadata Snapshot for `record`.
 *
 * The reference export wraps `payload` in CDATA; this writer escapes character
 * data instead, as every other document in the package does, because a CDATA
 * section cannot carry a record whose script contains `]]>`. Both forms decode
 * to the same text, and `payload` is parsed as XML text by the installer, so the
 * snapshot the platform loads is identical.
 *
 * @param {{record: object, app: object, appSysId: string, innerXml: string}} input
 * @returns {string}
 */
export function buildMetadataLinkXml({ record, app, appSysId, innerXml }) {
  const lines = [
    '<?xml version="1.0"?>',
    `<record_update table="${METADATA_LINK_TABLE}">`,
    `  <${METADATA_LINK_TABLE} action="INSERT_OR_UPDATE" apply_defaults="true">`,
  ];
  for (const field of metadataLinkFields({ record, appSysId, innerXml })) {
    lines.push(field.name === 'sys_scope'
      ? `    <sys_scope display_value="${escapeXmlAttribute(app.scope)}">${escapeXmlText(field.value)}</sys_scope>`
      : `    <${field.name}>${escapeXmlText(field.value)}</${field.name}>`);
  }
  lines.push(`  </${METADATA_LINK_TABLE}>`, '</record_update>', '');
  return lines.join('\n');
}