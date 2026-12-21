// jsn knowledge templates, and the template half of knowledge create. Article templates come with Knowledge Management
// Advanced (com.snc.knowledge_advanced). Each kb_article_template row names a child table of kb_knowledge; its fields are
// kb_article_template_definition rows, each a column of that table. A base that lists templates in
// kb_template_m2m_knowledge_base offers only those; a base that lists none offers every active template. That is the rule
// the form's template picker follows (ArticleTemplateUtilSNC.getArticleTemplatesForKnowledgeBase). An article made from a
// template is a row of the template's table, so create inserts there and kb_knowledge's business rules still run.
import { parseFieldPairs } from './helpers.js';
import { AppError, CodeAmbiguous, errNotFound, errUsage, errUsageHint } from './errors.js';

const SYS_ID = /^[0-9a-f]{32}$/, TABLE = /^[a-z][a-z0-9_]*$/;
const TEMPLATE_LIMIT = 100, FIELD_LIMIT = 1000, BASE_LIMIT = 100, LINK_LIMIT = 1000;
const NOTHING = 'Nothing was changed.';
const raw = value => String((value && typeof value === 'object' ? value.value : value) ?? '');
const shown = value => String((value && typeof value === 'object' ? value.display_value ?? value.value : value) ?? '');
const malformed = detail => new AppError('malformed_response', `Malformed knowledge template response: ${detail}.`);
const params = (query, fields, limit) => new URLSearchParams({ sysparm_query: query, sysparm_fields: fields.join(','), sysparm_limit: String(limit), sysparm_display_value: 'all' });
export const NO_PLUGIN = () => errUsageHint('This instance has no article templates: kb_article_template is not a table here.', 'Templates come with the Knowledge Management Advanced plugin (com.snc.knowledge_advanced).');
// What the form accepts for each field type; HTML and string take any text.
const TYPES = { integer: [/^-?\d+$/, 'a whole number'], glide_date: [/^\d{4}-\d{2}-\d{2}$/, 'a date as YYYY-MM-DD'],
  glide_date_time: [/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/, 'a date and time as YYYY-MM-DD HH:MM:SS, stored as UTC'] };

export const plain = (value, what) => {
  const text = typeof value === 'string' ? value.trim() : '';
  if (!text || /[\^\p{Cc}]/u.test(text)) throw errUsage(`${what} must be a name or sys_id without ^ or line breaks. ${NOTHING}`);
  return text;
};

async function readTemplates(sdk, template, { byTable = false } = {}) {
  const query = template === undefined ? 'ORDERBYarticle_template' : byTable ? `child_table=${template}` : SYS_ID.test(template) ? `sys_id=${template}` : `article_template=${template}^ORchild_table=${template}`;
  let rows;
  try { rows = await sdk.listStrict('kb_article_template', params(query, ['sys_id', 'article_template', 'child_table', 'active', 'description', 'meta_description_field'], TEMPLATE_LIMIT + 1)); } catch (error) {
    if (error?.status === 400 && /invalid table/i.test(error.message || '')) throw NO_PLUGIN();
    throw error;
  }
  if (rows.some(row => !row || typeof row !== 'object' || !SYS_ID.test(raw(row.sys_id)) || !TABLE.test(raw(row.child_table)))) throw malformed('a template row has no sys_id or table');
  if (template !== undefined) {
    if (!rows.length) throw errNotFound('Article template', template);
    if (rows.length > 1) throw new AppError(CodeAmbiguous, `More than one article template matches ${template}. ${NOTHING}`, 'Use its table or sys_id: jsn knowledge templates');
    const [row] = rows, low = template.toLowerCase();
    if (![raw(row.sys_id), raw(row.child_table), shown(row.article_template).toLowerCase()].includes(low)) throw malformed(`asked for ${template}, got ${shown(row.article_template)}`);
  }
  const templates = rows.slice(0, TEMPLATE_LIMIT).map(row => ({ sys_id: raw(row.sys_id), name: shown(row.article_template), table: raw(row.child_table), active: raw(row.active) === 'true',
    description: shown(row.description) || null, seo_field: shown(row.meta_description_field) || null, fields: [] }));
  const byId = new Map(templates.map(t => [t.sys_id, t]));
  const defs = templates.length ? await sdk.listStrict('kb_article_template_definition', params(`article_templateIN${[...byId.keys()].join(',')}^ORDERBYorder`,
    ['sys_id', 'article_template', 'column_label', 'table_column', 'column_type', 'mandatory', 'active', 'order', 'collapsible'], FIELD_LIMIT + 1)) : [];
  if (defs.length > FIELD_LIMIT) throw errUsageHint(`These templates have more than ${FIELD_LIMIT} fields, so they cannot all be read.`, 'Name one template: jsn knowledge templates <name>');
  for (const def of defs) {
    const owner = byId.get(raw(def?.article_template));
    if (!owner || !TABLE.test(raw(def.table_column))) throw malformed('a template field does not belong to these templates or names no column');
    owner.fields.push({ sys_id: raw(def.sys_id), column: raw(def.table_column), label: shown(def.column_label), type: raw(def.column_type), mandatory: raw(def.mandatory) === 'true', active: raw(def.active) === 'true', order: Number(raw(def.order)) || 0, collapsible: raw(def.collapsible) || null });
  }
  return { templates, has_more: rows.length > TEMPLATE_LIMIT };
}

// The templates a base lists. None listed means every active template is offered.
async function readLinks(sdk, baseIds) {
  if (!baseIds.length) return [];
  const links = await sdk.listStrict('kb_template_m2m_knowledge_base', params(`kb_knowledge_baseIN${baseIds.join(',')}`, ['sys_id', 'kb_knowledge_base', 'kb_article_template'], LINK_LIMIT + 1));
  if (links.length > LINK_LIMIT) throw errUsageHint(`kb_template_m2m_knowledge_base has more than ${LINK_LIMIT} rows for these bases, so which templates each offers cannot be read.`, 'Name one base: --kb <sys_id or title>');
  if (links.some(row => !baseIds.includes(raw(row?.kb_knowledge_base)) || !SYS_ID.test(raw(row.kb_article_template)))) throw malformed('kb_template_m2m_knowledge_base returned a row that does not belong to these bases');
  return links.map(row => ({ kb: raw(row.kb_knowledge_base), template: raw(row.kb_article_template) }));
}

const offered = (template, kb, links) => template.active && (!links.some(l => l.kb === kb) || links.some(l => l.kb === kb && l.template === template.sys_id));

export async function readKnowledgeTemplates(sdk, { template, kb } = {}) {
  const name = template === undefined ? undefined : plain(template, '<template>');
  const kbName = kb === undefined ? undefined : plain(kb, '--kb');
  const { templates, has_more } = await readTemplates(sdk, name);
  const baseQuery = kbName === undefined ? 'active=true^ORDERBYtitle' : SYS_ID.test(kbName) ? `sys_id=${kbName}` : `title=${kbName}`;
  // disable_standard_template is missing on some releases; a reply without it means Standard is offered.
  const rows = await sdk.listStrict('kb_knowledge_base', params(baseQuery, ['sys_id', 'title', 'active', 'disable_standard_template'], BASE_LIMIT + 1));
  if (rows.some(row => !row || !SYS_ID.test(raw(row.sys_id)))) throw malformed('a knowledge base row has no sys_id');
  if (kbName !== undefined && !rows.length) throw errNotFound('Knowledge base', kbName);
  if (kbName !== undefined && rows.length > 1) throw new AppError(CodeAmbiguous, `More than one knowledge base is titled ${kbName}`, 'Use its sys_id: jsn knowledge bases');
  const bases = rows.slice(0, BASE_LIMIT).map(row => ({ sys_id: raw(row.sys_id), title: shown(row.title), active: raw(row.active) === 'true', standard: raw(row.disable_standard_template) !== 'true' }));
  const links = await readLinks(sdk, bases.map(b => b.sys_id));
  const withBases = templates.map(t => ({ ...t, offered_in: bases.filter(b => offered(t, b.sys_id, links)).map(b => ({ sys_id: b.sys_id, title: b.title, listed: links.some(l => l.kb === b.sys_id && l.template === t.sys_id) })) }));
  if (kbName === undefined) return { knowledge_base: null, templates: withBases, has_more, bases_has_more: rows.length > BASE_LIMIT };
  const [base] = bases;
  if (SYS_ID.test(kbName) ? base.sys_id !== kbName : base.title.toLowerCase() !== kbName.toLowerCase()) throw malformed(`asked for knowledge base ${kbName}, got ${base.title}`);
  return { knowledge_base: { ...base, lists_templates: links.length > 0 }, templates: withBases.filter(t => t.offered_in.length), has_more, bases_has_more: false };
}

const fieldLine = f => `  ${f.label} (${f.column}, ${f.type})${f.mandatory ? ' mandatory' : ''}${f.active ? '' : ' inactive'}`;
export function formatKnowledgeTemplates(data) {
  const kb = data.knowledge_base;
  const head = kb ? [`Templates the form offers in ${kb.title} [${kb.sys_id}]${kb.lists_templates ? ', which lists its templates' : ', which lists none (or this profile cannot read kb_template_m2m_knowledge_base), so every active template'}:`,
    `Standard (kb_knowledge, the Text field)${kb.standard ? '' : ': disabled for this base'}`] : [];
  const body = data.templates.flatMap(t => [
    `${t.name} [${t.sys_id}] table ${t.table}${t.active ? '' : ' (inactive: the form does not offer it)'}`,
    ...(t.fields.length ? t.fields.map(fieldLine) : ['  no fields']),
    ...(kb ? [] : [`  Offered in: ${t.active ? t.offered_in.map(b => `${b.title}${b.listed ? ' (listed)' : ''}`).join(', ') || 'no active base' : 'none'}`]), '']);
  return [...head, ...(head.length ? [''] : []), ...body, ...(data.templates.length || kb ? [] : ['No article templates came back. A profile that cannot read kb_article_template gets an empty reply too.']),
    ...(data.has_more ? [`Only the first ${TEMPLATE_LIMIT} templates are shown; name one to see it.`] : []),
    ...(data.bases_has_more ? [`Only the first ${BASE_LIMIT} active bases were checked; add --kb to check one.`] : []),
    ...(kb ? [] : ['A base that lists templates offers only those; one that lists none offers every active template. Every base also offers Standard unless it disables it.'])].join('\n').trimEnd();
}

export const knowledgeTemplatesSummary = data => `${data.templates.length} article template(s)${data.knowledge_base ? ` offered in ${data.knowledge_base.title}` : ''}${data.has_more ? ' (more exist)' : ''}`;

// create --template: everything the form would refuse is refused here, before the insert. Field values are checked
// against the template's own definitions; the instance's business rules (can contribute, template allowed in the base)
// still run on the insert.
export function parseTemplateFields(field, template) {
  const given = field === undefined ? [] : Array.isArray(field) ? field : [field];
  if (given.length && template === null) throw errUsageHint(`--field sets a template field, so it needs --template. ${NOTHING}`, 'List templates and their fields: jsn knowledge templates');
  try { return parseFieldPairs({ field: given }, '--field'); } catch (error) { throw errUsage(`${error.code ? `Cannot read a --field file: ${error.message}` : error.message}. ${NOTHING}`); }
}

export async function resolveTemplate(sdk, template, base) {
  const name = plain(template, '--template');
  const { templates: [found] } = await readTemplates(sdk, name);
  if (!found.active) throw errUsage(`The ${found.name} template is inactive, so the form does not offer it. ${NOTHING}`);
  const links = await readLinks(sdk, [base.sys_id]);
  if (!offered(found, base.sys_id, links)) throw errUsageHint(`${base.title} lists its templates and ${found.name} is not one of them, so the instance would refuse the article. ${NOTHING}`, `See what it offers: jsn knowledge templates --kb ${base.sys_id}`);
  return found;
}

export async function findTemplate(sdk, template, what = '<template>') {
  return (await readTemplates(sdk, plain(template, what))).templates[0];
}

// The template an article was made from is its class. A template made inactive later still edits its own articles.
export async function templateForTable(sdk, table) {
  return (await readTemplates(sdk, table, { byTable: true })).templates[0];
}

export function templateValues(template, values, { update = false } = {}) {
  const active = template.fields.filter(f => f.active), columns = active.map(f => f.column).join(', ') || 'none';
  for (const [column, value] of Object.entries(values)) {
    const def = template.fields.find(f => f.column === column);
    if (!def) throw errUsageHint(`${column} is not a field of the ${template.name} template. ${NOTHING}`, `Its fields: ${columns}`);
    if (!def.active) throw errUsage(`${def.label} (${column}) is inactive in the ${template.name} template, so the form does not show it. ${NOTHING}`);
    const [pattern, what] = TYPES[def.type] || [];
    if (pattern && !pattern.test(value)) throw errUsage(`${def.label} (${column}) takes ${what}; got ${JSON.stringify(value.slice(0, 40))}. ${NOTHING}`);
  }
  // An update leaves the fields it does not name as they are, so only a mandatory field it empties is refused.
  const missing = active.filter(f => f.mandatory && (update ? f.column in values : true) && !String(values[f.column] ?? '').trim());
  if (missing.length) throw errUsageHint(`The ${template.name} template makes ${missing.map(f => `${f.label} (${f.column})`).join(', ')} mandatory. ${NOTHING}`, `Set each with --field ${missing[0].column}=<value>, or ${missing[0].column}=@file`);
  return active.map(f => ({ column: f.column, label: f.label, type: f.type, mandatory: f.mandatory, length: values[f.column] === undefined ? null : values[f.column].length }));
}

// HTML may come back reformatted by the instance's sanitiser, so it only has to come back non-empty.
export function templateMismatches(template, values, row) {
  return Object.entries(values).filter(([column, value]) => {
    const back = raw(row[column]), def = template.fields.find(f => f.column === column);
    return /html/.test(def.type) ? Boolean(value.trim()) !== Boolean(back.trim()) : back !== value;
  }).map(([column]) => column);
}
