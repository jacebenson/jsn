// Which records install together, per parent-table/child-table pair (issue #764).
//
// Grouping children in a record file is a source-layout choice. It says nothing
// about the envelope the platform installs: a child may travel inside its
// parent's update document or as an update document of its own. That choice is
// per table, so it is written down here instead of being inferred from naming,
// table hierarchy or the presence of a sys_id. An unknown pair is refused at
// build: adding support for another table means adding a decision, not relying
// on a fallback.
//
// Evidence per pair (no instance was contacted; nothing here is live proof):
//
//  * sys_ui_policy / sys_ui_policy_action — standalone. The action is its own
//    update member: the SDK's build writes each action to
//    `update/sys_ui_policy_action_<id>.xml`, and an exported update set keeps
//    the action as its own `sys_update_xml` entry, so the policy payload
//    carries only the policy. The Fluent SDK models the actions inside the
//    UiPolicy object (UiPolicyPlugin declares sys_ui_policy_action a
//    `descendant: true` relationship via `ui_policy`), but that is authoring,
//    not the installed envelope — and #764's rule is to follow what the
//    package actually contains, not the table hierarchy.
//    https://servicenow.github.io/sdk/category/api-reference
//    Live install is still the confirmation; nothing here was observed on an
//    instance.
//
//  * sys_security_acl / sys_security_acl_role — standalone. A required-role
//    m2m row has its own sys_update_name and is its own sys_update_xml member;
//    the ACL payload carries only the ACL. The Fluent ACL plugin creates the
//    m2m row as a separate record and SDK 4.14.3 writes it to its own update
//    document. Public export example:
//    https://github.com/chucktomasi/sn-community-live-stream/blob/master/2020-05-07/UpdateSet-RESTLogger-O100.xml
//
//  * sys_dictionary / sys_dictionary_override — standalone. An override row
//    is exported as `sys_dictionary_override_<id>` with its own payload; the
//    dictionary member is the column row itself. Public export example:
//    https://github.com/anilvaranasi/varanrealtor/blob/master/RandomParent.xml
//
// A child is still a record: it has its own sys_id, is counted in the build
// summary, is planned and read back by `jsn app deploy`, and its table is a
// managed table for the unmanaged scan. Only the package/update-set envelope
// differs.

/** @typedef {'nested' | 'standalone'} Placement */

/**
 * One entry per supported child table, keyed by parent table.
 *
 * `placement` decides the envelope; `reason` is the one-line justification a
 * future contributor reads before changing it. Object.freeze keeps a caller
 * from growing the table at runtime; extending it is a source change.
 */
export const INSTALL_UNIT_DECISIONS = Object.freeze({
  sys_ui_policy: Object.freeze({
    sys_ui_policy_action: Object.freeze({
      placement: 'standalone',
      inherit: Object.freeze({ ui_policy: 'sys_id' }),
      reason: 'The action is its own update member with its own sys_update_name; the policy payload carries only the policy. The Fluent model nests actions in the authored object, not in the installed envelope.',
    }),
  }),
  sys_security_acl: Object.freeze({
    sys_security_acl_role: Object.freeze({
      placement: 'standalone',
      inherit: Object.freeze({ sys_security_acl: 'sys_id' }),
      reason: 'A required-role m2m row has its own sys_update_name and its own update member; the ACL payload carries only the ACL.',
    }),
  }),
  sys_db_object: Object.freeze({
    sys_dictionary: Object.freeze({
      placement: 'standalone',
      inherit: Object.freeze({ name: 'fields.name' }),
      reason: 'Each dictionary column is its own update member with its own sys_update_name; grouping under the table is source layout only.',
    }),
    sys_documentation: Object.freeze({
      placement: 'standalone',
      inherit: Object.freeze({ name: 'fields.name' }),
      reason: 'Table-level documentation is its own update member with its own sys_update_name.',
    }),
    ua_table_licensing_config: Object.freeze({
      placement: 'standalone',
      inherit: Object.freeze({ name: 'fields.name' }),
      reason: 'Table licensing config is its own update member with its own sys_update_name.',
    }),
    sys_choice_set: Object.freeze({
      placement: 'standalone',
      inherit: Object.freeze({ name: 'fields.name' }),
      reason: 'A choice set is its own update member with its own sys_update_name.',
    }),
    sys_number: Object.freeze({
      placement: 'standalone',
      inherit: Object.freeze({ category: 'fields.name' }),
      reason: 'A table numbering rule is its own update member with its own sys_update_name.',
    }),
  }),
  sys_dictionary: Object.freeze({
    sys_dictionary_override: Object.freeze({
      placement: 'standalone',
      inherit: Object.freeze({ name: 'fields.name', element: 'fields.element' }),
      reason: 'An override row has its own sys_update_name and its own update member; the dictionary payload is the column row.',
    }),
    sys_documentation: Object.freeze({
      placement: 'standalone',
      inherit: Object.freeze({ name: 'fields.name', element: 'fields.element' }),
      reason: 'Column-level documentation is its own update member with its own sys_update_name.',
    }),
    sys_choice_set: Object.freeze({
      placement: 'standalone',
      inherit: Object.freeze({ name: 'fields.name', element: 'fields.element' }),
      reason: 'A column choice set is its own update member with its own sys_update_name.',
    }),
    sys_choice: Object.freeze({
      placement: 'nested',
      inherit: Object.freeze({ name: 'fields.name', element: 'fields.element' }),
      reason: 'Choice rows do not extend sys_metadata and travel nested inside their sys_choice_set update document.',
    }),
  }),
  sys_hub_action_type_definition: Object.freeze({
    sys_hub_action_input: Object.freeze({
      placement: 'nested',
      inherit: Object.freeze({ model: 'sys_id' }),
      reason: 'Flow Designer action inputs travel nested inside their sys_hub_action_type_definition update document.',
    }),
    sys_hub_action_output: Object.freeze({
      placement: 'nested',
      inherit: Object.freeze({ model: 'sys_id' }),
      reason: 'Flow Designer action outputs travel nested inside their sys_hub_action_type_definition update document.',
    }),
    sys_hub_step_instance: Object.freeze({
      placement: 'nested',
      inherit: Object.freeze({ action: 'sys_id' }),
      reason: 'Flow Designer action steps travel nested inside their sys_hub_action_type_definition update document.',
    }),
    sys_hub_action_type_snapshot: Object.freeze({
      placement: 'standalone',
      inherit: Object.freeze({ parent_action: 'sys_id' }),
      reason: 'Each Flow Designer action snapshot is its own update member with its own sys_update_name.',
    }),
    sys_documentation: Object.freeze({
      placement: 'nested',
      reason: 'Flow Designer input and output documentation (var__m_sys_hub_action_*) travels nested inside its sys_hub_action_type_definition update document.',
    }),
    sys_choice: Object.freeze({
      placement: 'nested',
      reason: 'Flow Designer input and output choices (var__m_sys_hub_action_*) travel nested inside their sys_hub_action_type_definition update document.',
    }),
  }),
  sys_hub_action_type_snapshot: Object.freeze({
    sys_hub_action_input: Object.freeze({
      placement: 'nested',
      inherit: Object.freeze({ model: 'sys_id' }),
      reason: 'Flow Designer snapshot inputs travel nested inside their sys_hub_action_type_snapshot update document.',
    }),
    sys_hub_action_output: Object.freeze({
      placement: 'nested',
      inherit: Object.freeze({ model: 'sys_id' }),
      reason: 'Flow Designer snapshot outputs travel nested inside their sys_hub_action_type_snapshot update document.',
    }),
    sys_hub_step_instance: Object.freeze({
      placement: 'nested',
      inherit: Object.freeze({ action: 'sys_id' }),
      reason: 'Flow Designer snapshot steps travel nested inside their sys_hub_action_type_snapshot update document.',
    }),
    sys_documentation: Object.freeze({
      placement: 'nested',
      reason: 'Flow Designer snapshot input and output documentation travels nested inside its sys_hub_action_type_snapshot update document.',
    }),
    sys_choice: Object.freeze({
      placement: 'nested',
      reason: 'Flow Designer snapshot input and output choices (var__m_sys_hub_action_*) travel nested inside their sys_hub_action_type_snapshot update document.',
    }),
  }),
  sys_hub_step_instance: Object.freeze({
    sys_hub_step_ext_input: Object.freeze({
      placement: 'nested',
      inherit: Object.freeze({ model: 'sys_id' }),
      reason: 'Flow Designer step inputs travel nested inside their parent step/action update document.',
    }),
    sys_hub_step_ext_output: Object.freeze({
      placement: 'nested',
      inherit: Object.freeze({ model: 'sys_id' }),
      reason: 'Flow Designer step outputs travel nested inside their parent step/action update document.',
    }),
    sys_variable_value: Object.freeze({
      placement: 'nested',
      inherit: Object.freeze({ document_key: 'sys_id' }),
      reason: 'Flow Designer step variable values (including scripts) do not extend sys_metadata and travel nested inside their parent update document.',
    }),
    sys_element_mapping: Object.freeze({
      placement: 'nested',
      inherit: Object.freeze({ id: 'sys_id' }),
      reason: 'Flow Designer step data-pill mappings do not extend sys_metadata and travel nested inside their parent update document.',
    }),
  }),
  sys_hub_flow: Object.freeze({
    sys_hub_flow_snapshot: Object.freeze({
      placement: 'nested',
      inherit: Object.freeze({ parent_flow: 'sys_id' }),
      reason: 'Published Flow Designer flow snapshots travel nested inside their sys_hub_flow update document.',
    }),
    sys_hub_trigger_instance: Object.freeze({
      placement: 'nested',
      inherit: Object.freeze({ flow: 'sys_id' }),
      reason: 'Flow Designer trigger instances do not extend sys_metadata and travel nested inside their sys_hub_flow update document.',
    }),
    sys_hub_trigger_instance_v2: Object.freeze({
      placement: 'nested',
      inherit: Object.freeze({ flow: 'sys_id' }),
      reason: 'Flow Designer v2 trigger instances do not extend sys_metadata and travel nested inside their sys_hub_flow update document.',
    }),
    sys_hub_action_instance: Object.freeze({
      placement: 'nested',
      inherit: Object.freeze({ flow: 'sys_id' }),
      reason: 'Flow Designer action instances do not extend sys_metadata and travel nested inside their sys_hub_flow update document.',
    }),
    sys_hub_action_instance_v2: Object.freeze({
      placement: 'nested',
      inherit: Object.freeze({ flow: 'sys_id' }),
      reason: 'Flow Designer v2 action instances do not extend sys_metadata and travel nested inside their sys_hub_flow update document.',
    }),
    sys_hub_sub_flow_instance: Object.freeze({
      placement: 'nested',
      inherit: Object.freeze({ flow: 'sys_id' }),
      reason: 'Flow Designer subflow instances do not extend sys_metadata and travel nested inside their sys_hub_flow update document.',
    }),
    sys_hub_sub_flow_instance_v2: Object.freeze({
      placement: 'nested',
      inherit: Object.freeze({ flow: 'sys_id' }),
      reason: 'Flow Designer v2 subflow instances do not extend sys_metadata and travel nested inside their sys_hub_flow update document.',
    }),
    sys_hub_flow_logic: Object.freeze({
      placement: 'nested',
      inherit: Object.freeze({ flow: 'sys_id' }),
      reason: 'Flow Designer logic blocks do not extend sys_metadata and travel nested inside their sys_hub_flow update document.',
    }),
    sys_hub_flow_logic_instance_v2: Object.freeze({
      placement: 'nested',
      inherit: Object.freeze({ flow: 'sys_id' }),
      reason: 'Flow Designer v2 logic blocks do not extend sys_metadata and travel nested inside their sys_hub_flow update document.',
    }),
    sys_hub_flow_stage: Object.freeze({
      placement: 'nested',
      inherit: Object.freeze({ flow: 'sys_id' }),
      reason: 'Flow Designer stages do not extend sys_metadata and travel nested inside their sys_hub_flow update document.',
    }),
    sys_hub_flow_input: Object.freeze({
      placement: 'nested',
      inherit: Object.freeze({ model: 'sys_id' }),
      reason: 'Flow Designer flow inputs travel nested inside their sys_hub_flow update document.',
    }),
    sys_hub_flow_output: Object.freeze({
      placement: 'nested',
      inherit: Object.freeze({ model: 'sys_id' }),
      reason: 'Flow Designer flow outputs travel nested inside their sys_hub_flow update document.',
    }),
    sys_hub_flow_variable: Object.freeze({
      placement: 'nested',
      inherit: Object.freeze({ model: 'sys_id' }),
      reason: 'Flow Designer flow variables travel nested inside their sys_hub_flow update document.',
    }),
    sys_hub_pill_compound: Object.freeze({
      placement: 'nested',
      inherit: Object.freeze({ attached_to: 'sys_id' }),
      reason: 'Flow Designer pill transformations travel nested inside their sys_hub_flow update document.',
    }),
    sys_flow_cat_variable_model: Object.freeze({
      placement: 'nested',
      inherit: Object.freeze({ id: 'sys_id' }),
      reason: 'Flow Designer catalog variable models travel nested inside their sys_hub_flow update document.',
    }),
    sys_flow_trigger_plan: Object.freeze({
      placement: 'nested',
      inherit: Object.freeze({ plan_id: 'sys_id' }),
      reason: 'Flow Designer trigger plans travel nested inside their sys_hub_flow update document.',
    }),
    sys_documentation: Object.freeze({
      placement: 'nested',
      reason: 'Flow Designer variable documentation (var__m_sys_hub_flow_*) travels nested inside its sys_hub_flow update document.',
    }),
    sys_choice: Object.freeze({
      placement: 'nested',
      reason: 'Flow Designer input and output choices (var__m_sys_hub_flow_*) travel nested inside their sys_hub_flow update document.',
    }),
  }),
  sys_hub_flow_snapshot: Object.freeze({
    sys_hub_trigger_instance: Object.freeze({
      placement: 'nested',
      inherit: Object.freeze({ flow: 'sys_id' }),
      reason: 'Flow Designer snapshot trigger instances travel nested inside their sys_hub_flow_snapshot update document.',
    }),
    sys_hub_trigger_instance_v2: Object.freeze({
      placement: 'nested',
      inherit: Object.freeze({ flow: 'sys_id' }),
      reason: 'Flow Designer v2 snapshot trigger instances travel nested inside their sys_hub_flow_snapshot update document.',
    }),
    sys_hub_action_instance: Object.freeze({
      placement: 'nested',
      inherit: Object.freeze({ flow: 'sys_id' }),
      reason: 'Flow Designer snapshot action instances travel nested inside their sys_hub_flow_snapshot update document.',
    }),
    sys_hub_action_instance_v2: Object.freeze({
      placement: 'nested',
      inherit: Object.freeze({ flow: 'sys_id' }),
      reason: 'Flow Designer v2 snapshot action instances travel nested inside their sys_hub_flow_snapshot update document.',
    }),
    sys_hub_sub_flow_instance: Object.freeze({
      placement: 'nested',
      inherit: Object.freeze({ flow: 'sys_id' }),
      reason: 'Flow Designer snapshot subflow instances travel nested inside their sys_hub_flow_snapshot update document.',
    }),
    sys_hub_sub_flow_instance_v2: Object.freeze({
      placement: 'nested',
      inherit: Object.freeze({ flow: 'sys_id' }),
      reason: 'Flow Designer v2 snapshot subflow instances travel nested inside their sys_hub_flow_snapshot update document.',
    }),
    sys_hub_flow_logic: Object.freeze({
      placement: 'nested',
      inherit: Object.freeze({ flow: 'sys_id' }),
      reason: 'Flow Designer snapshot logic blocks travel nested inside their sys_hub_flow_snapshot update document.',
    }),
    sys_hub_flow_logic_instance_v2: Object.freeze({
      placement: 'nested',
      inherit: Object.freeze({ flow: 'sys_id' }),
      reason: 'Flow Designer v2 snapshot logic blocks travel nested inside their sys_hub_flow_snapshot update document.',
    }),
    sys_hub_flow_stage: Object.freeze({
      placement: 'nested',
      inherit: Object.freeze({ flow: 'sys_id' }),
      reason: 'Flow Designer snapshot stages travel nested inside their sys_hub_flow_snapshot update document.',
    }),
    sys_hub_flow_input: Object.freeze({
      placement: 'nested',
      inherit: Object.freeze({ model: 'sys_id' }),
      reason: 'Flow Designer snapshot inputs travel nested inside their sys_hub_flow_snapshot update document.',
    }),
    sys_hub_flow_output: Object.freeze({
      placement: 'nested',
      inherit: Object.freeze({ model: 'sys_id' }),
      reason: 'Flow Designer snapshot outputs travel nested inside their sys_hub_flow_snapshot update document.',
    }),
    sys_hub_flow_variable: Object.freeze({
      placement: 'nested',
      inherit: Object.freeze({ model: 'sys_id' }),
      reason: 'Flow Designer snapshot variables travel nested inside their sys_hub_flow_snapshot update document.',
    }),
    sys_hub_pill_compound: Object.freeze({
      placement: 'nested',
      inherit: Object.freeze({ attached_to: 'sys_id' }),
      reason: 'Flow Designer snapshot pill transformations travel nested inside their sys_hub_flow_snapshot update document.',
    }),
    sys_flow_cat_variable_model: Object.freeze({
      placement: 'nested',
      inherit: Object.freeze({ id: 'sys_id' }),
      reason: 'Flow Designer snapshot catalog variable models travel nested inside their sys_hub_flow_snapshot update document.',
    }),
    sys_documentation: Object.freeze({
      placement: 'nested',
      reason: 'Flow Designer snapshot variable documentation travels nested inside its sys_hub_flow_snapshot update document.',
    }),
    sys_choice: Object.freeze({
      placement: 'nested',
      reason: 'Flow Designer snapshot input and output choices (var__m_sys_hub_flow_*) travel nested inside their sys_hub_flow_snapshot update document.',
    }),
  }),
  sys_hub_action_instance: Object.freeze({
    sys_variable_value: Object.freeze({
      placement: 'nested',
      inherit: Object.freeze({ document_key: 'sys_id' }),
      reason: 'Flow Designer action instance input values travel nested inside their parent flow update document.',
    }),
    sys_element_mapping: Object.freeze({
      placement: 'nested',
      inherit: Object.freeze({ id: 'sys_id' }),
      reason: 'Flow Designer action instance data-pill mappings travel nested inside their parent flow update document.',
    }),
  }),
  sys_hub_trigger_instance: Object.freeze({
    sys_variable_value: Object.freeze({
      placement: 'nested',
      inherit: Object.freeze({ document_key: 'sys_id' }),
      reason: 'Flow Designer trigger instance input values travel nested inside their parent flow update document.',
    }),
    sys_element_mapping: Object.freeze({
      placement: 'nested',
      inherit: Object.freeze({ id: 'sys_id' }),
      reason: 'Flow Designer trigger instance data-pill mappings travel nested inside their parent flow update document.',
    }),
  }),
  sys_hub_sub_flow_instance: Object.freeze({
    sys_variable_value: Object.freeze({
      placement: 'nested',
      inherit: Object.freeze({ document_key: 'sys_id' }),
      reason: 'Flow Designer subflow instance input values travel nested inside their parent flow update document.',
    }),
    sys_element_mapping: Object.freeze({
      placement: 'nested',
      inherit: Object.freeze({ id: 'sys_id' }),
      reason: 'Flow Designer subflow instance data-pill mappings travel nested inside their parent flow update document.',
    }),
  }),
  sys_hub_flow_logic: Object.freeze({
    sys_variable_value: Object.freeze({
      placement: 'nested',
      inherit: Object.freeze({ document_key: 'sys_id' }),
      reason: 'Flow Designer logic block input values travel nested inside their parent flow update document.',
    }),
    sys_element_mapping: Object.freeze({
      placement: 'nested',
      inherit: Object.freeze({ id: 'sys_id' }),
      reason: 'Flow Designer logic block data-pill mappings travel nested inside their parent flow update document.',
    }),
  }),
  sys_atf_step: Object.freeze({
    sys_variable_value: Object.freeze({
      placement: 'nested',
      inherit: Object.freeze({ document_key: 'sys_id' }),
      reason: 'ATF step input values (including scripts) do not extend sys_metadata and travel nested inside their step update document.',
    }),
    sys_element_mapping: Object.freeze({
      placement: 'nested',
      inherit: Object.freeze({ id: 'sys_id' }),
      reason: 'ATF step input mappings do not extend sys_metadata and travel nested inside their step update document.',
    }),
  }),
  sys_properties_category: Object.freeze({
    sys_properties_category_m2m: Object.freeze({
      placement: 'standalone',
      inherit: Object.freeze({ category: 'sys_id' }),
      reason: 'Each property category m2m row is its own update member with its own sys_update_name.',
    }),
  }),
  sys_embedded_tour_guide: Object.freeze({
    sys_embedded_tour_step: Object.freeze({
      placement: 'standalone',
      inherit: Object.freeze({ guide: 'sys_id' }),
      reason: 'Each guided tour step is its own update member with its own sys_update_name.',
    }),
  }),
  sys_app_application: Object.freeze({
    sys_app_module: Object.freeze({
      placement: 'standalone',
      inherit: Object.freeze({ application: 'sys_id' }),
      reason: 'Each application module is its own update member with its own sys_update_name.',
    }),
  }),
  sp_page: Object.freeze({
    sp_container: Object.freeze({
      placement: 'standalone',
      inherit: Object.freeze({ sp_page: 'sys_id' }),
      reason: 'Each Service Portal container is its own update member with its own sys_update_name.',
    }),
    sp_instance: Object.freeze({
      placement: 'standalone',
      reason: 'Each Service Portal widget instance is its own update member with its own sys_update_name.',
    }),
  }),
  sp_container: Object.freeze({
    sp_row: Object.freeze({
      placement: 'standalone',
      inherit: Object.freeze({ sp_container: 'sys_id' }),
      reason: 'Each Service Portal row is its own update member with its own sys_update_name.',
    }),
  }),
  sp_row: Object.freeze({
    sp_column: Object.freeze({
      placement: 'standalone',
      inherit: Object.freeze({ sp_row: 'sys_id' }),
      reason: 'Each Service Portal column is its own update member with its own sys_update_name.',
    }),
  }),
  sp_column: Object.freeze({
    sp_instance: Object.freeze({
      placement: 'standalone',
      inherit: Object.freeze({ sp_column: 'sys_id' }),
      reason: 'Each Service Portal widget instance is its own update member with its own sys_update_name.',
    }),
  }),
  sys_ui_section: Object.freeze({
    sys_ui_element: Object.freeze({
      placement: 'nested',
      inherit: Object.freeze({ sys_ui_section: 'sys_id' }),
      reason: 'Form section elements do not extend sys_metadata and travel nested inside their sys_ui_section update document.',
    }),
  }),
  sys_ui_list: Object.freeze({
    sys_ui_list_element: Object.freeze({
      placement: 'nested',
      inherit: Object.freeze({ list_id: 'sys_id' }),
      reason: 'List columns do not extend sys_metadata and travel nested inside their sys_ui_list update document.',
    }),
  }),
  sys_ui_form: Object.freeze({
    sys_ui_form_section: Object.freeze({
      placement: 'nested',
      inherit: Object.freeze({ sys_ui_form: 'sys_id' }),
      reason: 'Form section links do not extend sys_metadata and travel nested inside their sys_ui_form update document.',
    }),
  }),
  sys_ui_related_list: Object.freeze({
    sys_ui_related_list_entry: Object.freeze({
      placement: 'nested',
      inherit: Object.freeze({ list_id: 'sys_id' }),
      reason: 'Related list entries do not extend sys_metadata and travel nested inside their sys_ui_related_list update document.',
    }),
  }),
});

/**
 * Default foreign-key fields a child inherits from its parent when omitted.
 *
 * @param {string} parentTable
 * @param {string} childTable
 * @param {{sys_id?: string, fields?: Record<string, string>}} parentRecord
 * @returns {Record<string, string>}
 */
export function childInheritedFields(parentTable, childTable, parentRecord) {
  const map = INSTALL_UNIT_DECISIONS[parentTable]?.[childTable]?.inherit;
  if (!map || !parentRecord) return {};
  const inherited = {};
  for (const [childField, source] of Object.entries(map)) {
    const value = source === 'sys_id'
      ? parentRecord.sys_id
      : (source.startsWith('fields.') ? parentRecord.fields?.[source.slice('fields.'.length)] : undefined);
    if (typeof value === 'string' && value !== '') inherited[childField] = value;
  }
  return inherited;
}

/**
 * The placement for a pair, or null when no explicit decision exists.
 *
 * Null is not "standalone by default": callers refuse it. A new child table
 * must be added to INSTALL_UNIT_DECISIONS before a project can group it.
 *
 * @param {string} parentTable
 * @param {string} childTable
 * @returns {Placement | null}
 */
export function childPlacement(parentTable, childTable) {
  return INSTALL_UNIT_DECISIONS[parentTable]?.[childTable]?.placement ?? null;
}

/**
 * A flow or action record's nested choices, one list per variable. The platform
 * drops a choice row that loads bare beside its input; it keeps the rows inside
 * a `<sys_choice field table>` element, the form the Now SDK writes.
 */
export function nestedChoiceLists(record) {
  const lists = new Map();
  if (record.table === 'sys_dictionary') return [];
  for (const child of record.children ?? []) {
    if (child.table !== 'sys_choice' || childPlacement(record.table, child.table) !== 'nested') continue;
    const { name: table = '', element: field = '' } = child.fields;
    const key = `${table}:${field}`;
    if (!lists.has(key)) lists.set(key, { table, field, rows: [] });
    lists.get(key).rows.push(child);
  }
  return [...lists.values()];
}

/**
 * One line explaining a pair's placement, for diagnostics and review.
 *
 * @param {string} parentTable
 * @param {string} childTable
 * @returns {string | null}
 */
export function childPlacementReason(parentTable, childTable) {
  return INSTALL_UNIT_DECISIONS[parentTable]?.[childTable]?.reason ?? null;
}

function collectRecords(records, out) {
  for (const record of records ?? []) {
    out.push(record);
    if (record.children?.length) collectRecords(record.children, out);
  }
}

/** Every record the project carries: top-level records and their nested descendants. */
export function projectRecords(project) {
  const records = [];
  collectRecords(project?.records, records);
  return records;
}

/** How many records (parents and children) the project carries. */
export function projectRecordCount(project) {
  return projectRecords(project).length;
}

/**
 * The project split into install units.
 *
 * A unit is one top-level record plus the children that travel inside its
 * update document; standalone children are returned separately so the caller
 * can emit them as their own entries. The order is the reader's stable order,
 * with a parent's standalone children immediately after it.
 *
 * @param {object} project
 * @returns {{record: object, nested: object[], standalone: object[]}[]}
 */
function partitionChildren(parentTable, children, nested, standalone) {
  for (const child of children ?? []) {
    const childNested = [];
    const childStandalone = [];
    if (child.children?.length) {
      partitionChildren(child.table, child.children, childNested, childStandalone);
    }
    const entry = child.children?.length ? { ...child, children: childNested } : child;
    if (childPlacement(parentTable, child.table) === 'nested') nested.push(entry);
    else standalone.push(entry);
    standalone.push(...childStandalone);
  }
}

export function projectUnits(project) {
  return (project?.records ?? []).map(record => {
    const nested = [];
    const standalone = [];
    partitionChildren(record.table, record.children, nested, standalone);
    return { record, nested, standalone };
  });
}

/**
 * Every record that becomes an update document or a nested element, in the
 * reader's order: the parent (with only its nested children attached) then its
 * standalone children.
 *
 * The copy is deliberate: a parent's `children` must not make a standalone
 * child appear twice, once nested and once as its own entry.
 *
 * @param {object} project
 * @returns {object[]}
 */
export function projectInstallRecords(project) {
  const emitted = [];
  for (const unit of projectUnits(project)) {
    emitted.push({ ...unit.record, children: unit.nested });
    emitted.push(...unit.standalone);
  }
  return emitted;
}
