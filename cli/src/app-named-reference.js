// References the platform's installer resolves by the target's name.
//
// The sys_id of a table, role or view that ships with the platform is not the
// same on every instance, and a Now SDK build carries a made-up one. The install
// matches the element's `name` attribute instead, so a project holds the name
// (`"super_class": "task"`) and both backends write that attribute.

const SYS_ID = /^[a-f0-9]{32}$/i;
const NAMED_REFERENCES = Object.freeze({
  sys_db_object: ['super_class', 'user_role'],
  sys_index: ['table'],
  sys_security_acl_role: ['sys_user_role'],
  sys_ui_action_role: ['sys_user_role'],
  sys_ui_action_view: ['sys_ui_view'],
  sys_user_role_contains: ['role', 'contains'],
  sys_ui_form: ['view'],
  sys_ui_list: ['view'],
  sys_ui_related_list: ['view'],
  sys_ui_section: ['view'],
});
// The Default view is a row whose sys_id is this text, on every instance.
// listWrapper also treats these spellings of the default/NULL view as blank.
const DEFAULT_VIEWS = new Set(['Default view', 'default_view', 'NULL']);
const VIEW_FIELDS = new Set(['view', 'sys_ui_view']);

/** Whether this field is a reference the platform resolves by name. */
export function isNamedReference(table, field) {
  return Object.hasOwn(NAMED_REFERENCES, table) && NAMED_REFERENCES[table].includes(field);
}

/** The name an SDK build carries beside a reference id, or '' for blank/sys_id/other fields. */
export function carriedReferenceName(table, field, value) {
  if (!isNamedReference(table, field)) return '';
  const raw = String(value ?? '');
  const name = raw.trim();
  return name && !SYS_ID.test(name) ? raw : '';
}

/** The name this value refers to, or '' when it is a sys_id, blank or not such a reference. */
export function referencedName(table, field, value) {
  const name = carriedReferenceName(table, field, value);
  if (!name) return '';
  return VIEW_FIELDS.has(field) && DEFAULT_VIEWS.has(name.trim()) ? '' : name;
}
