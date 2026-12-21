// jsn knowledge template-create, template-update and template-field. Each is one Table API write of the row the Article
// Template form saves, so the platform's own business rules do the schema work: "Create Knowledge Child Table" makes the
// template's table (a child of kb_knowledge) on insert, and "Create Knowledge Child Table Column" adds or changes its
// column. Both are application files, captured in the intended update set. Templates and their fields cannot be
// deleted (their delete ACLs need the nobody role, as the table and column would stay behind), so there is no delete:
// a template is retired by making it inactive.
import { AppError, CodeAPI, errUsage, errUsageHint } from './errors.js';
import { NO_PLUGIN, findTemplate } from './knowledge-templates.js';

const NOTHING = 'Nothing was changed.';
const raw = value => String((value && typeof value === 'object' ? value.value : value) ?? '');
const shown = value => String((value && typeof value === 'object' ? value.display_value ?? value.value : value) ?? '');
const params = (query, fields, limit) => new URLSearchParams({ sysparm_query: query, sysparm_fields: fields.join(','), sysparm_limit: String(limit), sysparm_display_value: 'all' });
export const FIELD_TYPES = ['html', 'string', 'integer', 'glide_date', 'glide_date_time'];
const COLLAPSE = { expanded: 'expanded', collapsed: 'collapsed', none: '' };

// ArticleTemplateUtilSNC.getNameFromLabel, as it runs for a user without the maint role: u_ + prefix + the label in
// lower case, each run of other characters one underscore, no trailing underscore.
export function nameFromLabel(label, prefix) {
  const name = `u_${prefix}${label.trim().toLowerCase().replace(/[^a-z0-9_]/g, '_')}`.replace(/_{2,}/g, '_').replace(/_+$/, '');
  return `${name}_` === `u_${prefix}` ? '' : name;
}

const refused = (what, error) => {
  if (error?.status !== 400 && error?.status !== 403) throw error;
  return new AppError(error.code || CodeAPI, `The instance refused the ${what}: ${error.message}`, 'Template writes need the knowledge_admin or admin role.', error.status, error);
};
const text = (value, flag) => {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || /\p{Cc}/u.test(value.replace(/[\n\t]/g, ''))) throw errUsage(`${flag} must be text. ${NOTHING}`);
  return value.trim();
};
async function rows(sdk, table, query, fields, limit) {
  try { return await sdk.listStrict(table, params(query, fields, limit)); } catch (error) {
    if (table === 'kb_article_template' && error?.status === 400 && /invalid table/i.test(error.message || '')) throw NO_PLUGIN();
    throw error;
  }
}

export async function createTemplate(sdk, { name, description, inactive = false, yes = false } = {}) {
  const value = typeof name === 'string' ? name.trim() : '';
  if (!/^[a-z0-9_]+$/.test(value) || !nameFromLabel(value, 'kb_template_')) throw errUsageHint(`A template name takes only lowercase letters, digits and underscores, as the Article Template form requires. ${NOTHING}`, 'Example: jsn knowledge template-create troubleshooting');
  const desc = text(description, '--description');
  const table = nameFromLabel(value, 'kb_template_');
  // The insert rule refuses a name in use or a table that exists (validateATNameWithParams); so does jsn, before it.
  if ((await rows(sdk, 'kb_article_template', `article_template=${value}`, ['sys_id'], 1)).length) throw errUsage(`An article template named ${value} exists. ${NOTHING}`);
  if ((await rows(sdk, 'sys_db_object', `name=${table}`, ['sys_id'], 1)).length) throw errUsage(`A table named ${table} exists, so the platform would refuse ${value}. ${NOTHING}`);
  const write = { article_template: value, ...(desc ? { description: desc } : {}), active: String(!inactive) };
  const plan = { name: value, table, description: desc ?? null, active: !inactive };
  if (!yes) return { dry_run: true, writes_performed: false, ...plan, write };
  let created;
  try { created = await sdk.create('kb_article_template', write); } catch (error) { throw refused('template', error); }
  const sysId = raw(created?.sys_id);
  if (!/^[0-9a-f]{32}$/.test(sysId)) throw new AppError(CodeAPI, 'The insert returned no sys_id, so whether the template and its table were created is unknown.', `Look for it: jsn knowledge templates ${value}`);
  const [row] = await rows(sdk, 'kb_article_template', `sys_id=${sysId}`, ['sys_id', 'article_template', 'child_table', 'active'], 1);
  const child = raw(row?.child_table);
  const [made] = child ? await rows(sdk, 'sys_db_object', `name=${child}`, ['name', 'super_class.name'], 1) : [];
  const mismatches = !row || raw(row.sys_id) !== sysId ? ['the template could not be read back'] : [
    shown(row.article_template) !== value && 'name', !child && 'table (none was made)', child && raw(made?.name) !== child && `table (${child} is not readable)`,
    made && raw(made['super_class.name']) !== 'kb_knowledge' && `table (${child} does not extend kb_knowledge)`, raw(row.active) !== String(!inactive) && 'active'].filter(Boolean);
  return { dry_run: false, writes_performed: true, ...plan, sys_id: sysId, table: child || null, verified: !mismatches.length, ...(mismatches.length ? { mismatches } : {}) };
}

export async function updateTemplate(sdk, { template, description, active, yes = false } = {}) {
  const desc = text(description, '--description');
  if (desc === undefined && active === undefined) throw errUsageHint(`Name something to change. ${NOTHING}`, 'Use --description, or --active / --no-active.');
  const tpl = await findTemplate(sdk, template);
  const write = { ...(desc !== undefined && desc !== (tpl.description ?? '') ? { description: desc } : {}), ...(active !== undefined && active !== tpl.active ? { active: String(active) } : {}) };
  if (!Object.keys(write).length) throw errUsage(`The ${tpl.name} template already has those values. ${NOTHING}`);
  const plan = { template: { sys_id: tpl.sys_id, name: tpl.name, table: tpl.table }, before: { description: tpl.description, active: tpl.active }, write };
  if (!yes) return { dry_run: true, writes_performed: false, ...plan };
  try { await sdk.update('kb_article_template', tpl.sys_id, write, { method: 'PATCH' }); } catch (error) { throw refused('change', error); }
  const [row] = await rows(sdk, 'kb_article_template', `sys_id=${tpl.sys_id}`, ['sys_id', 'description', 'active'], 1);
  const mismatches = !row || raw(row.sys_id) !== tpl.sys_id ? ['the template could not be read back'] : Object.entries(write).filter(([key, value]) => raw(row[key]) !== value).map(([key]) => key);
  return { dry_run: false, writes_performed: true, ...plan, verified: !mismatches.length, ...(mismatches.length ? { mismatches } : {}) };
}

export async function templateField(sdk, { template, label, type, mandatory, active, order, collapsible, yes = false } = {}) {
  const name = typeof label === 'string' ? label.trim() : '';
  if (!name || /\p{Cc}/u.test(name)) throw errUsage(`<label> must be the field's name as the form shows it. ${NOTHING}`);
  if (type !== undefined && !FIELD_TYPES.includes(type)) throw errUsage(`--type must be one of ${FIELD_TYPES.join(', ')}. ${NOTHING}`);
  if (order !== undefined && (!Number.isInteger(order) || order < 0)) throw errUsage(`--order must be a whole number from 0. ${NOTHING}`);
  if (collapsible !== undefined && !(collapsible in COLLAPSE)) throw errUsage(`--collapsible must be expanded, collapsed or none. ${NOTHING}`);
  const tpl = await findTemplate(sdk, template);
  const existing = tpl.fields.find(f => f.label.toLowerCase() === name.toLowerCase());
  const given = { ...(mandatory !== undefined ? { mandatory: String(mandatory) } : {}), ...(active !== undefined ? { active: String(active) } : {}),
    ...(order !== undefined ? { order: String(order) } : {}), ...(collapsible !== undefined ? { collapsible: COLLAPSE[collapsible] } : {}) };
  const base = { template: { sys_id: tpl.sys_id, name: tpl.name, table: tpl.table }, label: name };
  if (existing) {
    // The column_type write ACL passes only for a new record, so a field's type is fixed once it exists.
    if (type !== undefined && type !== existing.type) throw errUsage(`${existing.label} is ${existing.type}; a field's type cannot change once it exists. ${NOTHING}`);
    const now = { mandatory: String(existing.mandatory), active: String(existing.active), order: String(existing.order), collapsible: existing.collapsible ?? '' };
    const write = Object.fromEntries(Object.entries(given).filter(([key, value]) => now[key] !== value));
    if (!Object.keys(write).length) throw errUsageHint(`${existing.label} (${existing.column}) already has those values. ${NOTHING}`, 'Change it with --mandatory, --active, --order or --collapsible.');
    const plan = { ...base, action: 'update', field: existing, write };
    if (!yes) return { dry_run: true, writes_performed: false, ...plan };
    try { await sdk.update('kb_article_template_definition', existing.sys_id, write, { method: 'PATCH' }); } catch (error) { throw refused('change', error); }
    const [row] = await rows(sdk, 'kb_article_template_definition', `sys_id=${existing.sys_id}`, ['sys_id', 'mandatory', 'active', 'order', 'collapsible'], 1);
    const mismatches = !row || raw(row.sys_id) !== existing.sys_id ? ['the field could not be read back'] : Object.entries(write).filter(([key, value]) => raw(row[key]) !== value).map(([key]) => key);
    return { dry_run: false, writes_performed: true, ...plan, verified: !mismatches.length, ...(mismatches.length ? { mismatches } : {}) };
  }
  if (type === undefined) throw errUsageHint(`The ${tpl.name} template has no field ${name}, and a new field needs --type. ${NOTHING}`, `Types: ${FIELD_TYPES.join(', ')}. Its fields: ${tpl.fields.map(f => f.label).join(', ') || 'none'}`);
  const column = nameFromLabel(name, 'kb_');
  if (!column) throw errUsage(`${name} makes no column name; use letters or digits. ${NOTHING}`);
  // The insert rule refuses a column the template's table or kb_knowledge already has (validateColumnNameWithParams).
  const taken = await rows(sdk, 'sys_dictionary', `nameIN${tpl.table},kb_knowledge^element=${column}`, ['name', 'element'], 2);
  if (taken.length) throw errUsage(`${raw(taken[0].name)} already has a column ${column}, so the platform would refuse ${name}. ${NOTHING}`);
  const write = { article_template: tpl.sys_id, column_label: name, column_type: type, mandatory: 'false', active: 'true', ...given };
  const plan = { ...base, action: 'create', column, type, write };
  if (!yes) return { dry_run: true, writes_performed: false, ...plan };
  let created;
  try { created = await sdk.create('kb_article_template_definition', write); } catch (error) { throw refused('field', error); }
  const sysId = raw(created?.sys_id);
  if (!/^[0-9a-f]{32}$/.test(sysId)) throw new AppError(CodeAPI, 'The insert returned no sys_id, so whether the field and its column were created is unknown.', `Look for it: jsn knowledge templates ${tpl.sys_id}`);
  const [row] = await rows(sdk, 'kb_article_template_definition', `sys_id=${sysId}`, ['sys_id', 'article_template', 'table_column', 'column_type', 'column_label', 'mandatory', 'active', 'order', 'collapsible'], 1);
  const made = raw(row?.table_column);
  const [dict] = made ? await rows(sdk, 'sys_dictionary', `name=${tpl.table}^element=${made}`, ['name', 'element', 'internal_type', 'mandatory'], 1) : [];
  const mismatches = !row || raw(row.sys_id) !== sysId ? ['the field could not be read back'] : [
    raw(row.article_template) !== tpl.sys_id && 'template', !made && 'column (none was made)', made && raw(dict?.element) !== made && `column (${tpl.table}.${made} is not readable)`,
    dict && raw(dict.internal_type) !== type && `column type (${raw(dict.internal_type)})`, shown(row.column_label) !== name && 'label',
    ...Object.entries(write).filter(([key, value]) => !['article_template', 'column_label'].includes(key) && raw(row[key]) !== value).map(([key]) => key)].filter(Boolean);
  return { dry_run: false, writes_performed: true, ...plan, sys_id: sysId, column: made || null, verified: !mismatches.length, ...(mismatches.length ? { mismatches } : {}) };
}

export function formatTemplateWrite(verb, data) {
  const what = verb === 'create' ? `template ${data.name}, with table ${data.table} extending kb_knowledge${data.active ? '' : ', inactive'}`
    : verb === 'update' ? `the ${data.template.name} template: ${Object.entries(data.write).map(([k, v]) => `${k} ${JSON.stringify(v)}`).join(', ')}`
      : data.action === 'create' ? `field ${data.label} (${data.column}, ${data.type}) on the ${data.template.name} template's table ${data.template.table}`
        : `field ${data.label} (${data.field.column}) of the ${data.template.name} template: ${Object.entries(data.write).map(([k, v]) => `${k} ${JSON.stringify(v)}`).join(', ')}`;
  const change = verb === 'create' || data.action === 'create' ? 'create' : 'change';
  if (data.dry_run) return [`Preview: would ${change} ${what}. Nothing was changed.`,
    ...(change === 'create' ? ['The platform makes the table or column itself. Neither can be deleted afterwards: a template or field is retired by making it inactive.'] : []),
    ...(data.rerun ? [`Rerun with --yes: ${data.rerun}`] : [])].join('\n');
  const done = change === 'create' ? 'Created' : 'Changed';
  return data.verified ? `${done} ${what}.` : `${done} ${what}, but ${data.mismatches.join(', ')} did not read back as expected.`;
}
