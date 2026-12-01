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
      reason: 'The action is its own update member with its own sys_update_name; the policy payload carries only the policy. The Fluent model nests actions in the authored object, not in the installed envelope.',
    }),
  }),
  sys_security_acl: Object.freeze({
    sys_security_acl_role: Object.freeze({
      placement: 'standalone',
      reason: 'A required-role m2m row has its own sys_update_name and its own update member; the ACL payload carries only the ACL.',
    }),
  }),
  sys_dictionary: Object.freeze({
    sys_dictionary_override: Object.freeze({
      placement: 'standalone',
      reason: 'An override row has its own sys_update_name and its own update member; the dictionary payload is the column row.',
    }),
  }),
});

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
 * One line explaining a pair's placement, for diagnostics and review.
 *
 * @param {string} parentTable
 * @param {string} childTable
 * @returns {string | null}
 */
export function childPlacementReason(parentTable, childTable) {
  return INSTALL_UNIT_DECISIONS[parentTable]?.[childTable]?.reason ?? null;
}

/** Every record the project carries: top-level records and their children. */
export function projectRecords(project) {
  const records = [];
  for (const record of project?.records ?? []) {
    records.push(record);
    for (const child of record.children ?? []) records.push(child);
  }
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
export function projectUnits(project) {
  return (project?.records ?? []).map(record => {
    const nested = [];
    const standalone = [];
    for (const child of record.children ?? []) {
      if (childPlacement(record.table, child.table) === 'nested') nested.push(child);
      else standalone.push(child);
    }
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
