// `taxonomy`: the content taxonomy Employee Center and Service Portal browse by (taxonomy > topic tree > connected content).
//
// A taxonomy is shown on a portal through m2m_sp_portal_taxonomy (one taxonomy per portal). Topics (topic) hang off
// parent_topic within one taxonomy. Content is linked to a topic by m2m_connected_content, one row per topic and record;
// which column holds the record (knowledge, catalog_item, quick_link) is named by the row's content type, a
// taxonomy_content_configuration record, through its content_reference_field. That record also holds the display filter
// (content_filter, when the portal shows the content) and the outdated condition (conditions, e.g. a retired article).
// Who may manage a taxonomy: its managers (one user criteria) and contributors (m2m_taxonomy_contributor). These are
// Table API reads; the browse widgets also apply user criteria, which these commands do not evaluate.
import { AppError, CodeAmbiguous, CodeAPI, errNotFoundHint, errUsage, errUsageHint } from './errors.js';

export const TABLES = { taxonomy: 'taxonomy', topic: 'topic', content: 'm2m_connected_content', category: 'm2m_connected_category', config: 'taxonomy_content_configuration', portal: 'm2m_sp_portal_taxonomy', contributor: 'm2m_taxonomy_contributor' };
export const TOPIC_LIMIT = 2000;
const TAXONOMY_LIMIT = 200, CHILD_LIMIT = 500, CONTENT_LIMIT = 500, FINDING_LIMIT = 200;
const SYS_ID = /^[0-9a-f]{32}$/;
const FIELD = /^[a-z][a-z0-9_]*$/;
export const raw = value => String((value && typeof value === 'object' ? value.value : value) ?? '');
export const shown = value => String((value && typeof value === 'object' ? value.display_value || value.value : value) ?? '');
export const ref = value => raw(value) ? { sys_id: raw(value), name: shown(value) } : null;
const flag = value => ({ true: true, 1: true, false: false, 0: false })[raw(value).toLowerCase()] ?? null;
const int = value => /^-?\d+$/.test(raw(value)) ? Number(raw(value)) : null;
export const malformed = detail => new AppError(CodeAPI, `Malformed taxonomy response: ${detail}.`);

export async function read(sdk, table, query, fields, limit, offset = 0) {
  const rows = await sdk.listStrict(table, new URLSearchParams({ sysparm_query: query, sysparm_fields: [...new Set(['sys_id', ...fields])].join(','),
    sysparm_limit: String(limit), sysparm_offset: String(offset), sysparm_display_value: 'all', sysparm_exclude_reference_link: 'true' }));
  if (rows.some(row => !row || typeof row !== 'object' || !SYS_ID.test(raw(row.sys_id)))) throw malformed(`a ${table} row has no sys_id`);
  return rows;
}

// Stats API counts, one entry per group. sysparm_having keeps only the groups a finding needs.
async function countBy(sdk, table, query, groupBy, having) {
  const result = await sdk.aggregate(table, { query, groupBy, having });
  const groups = Array.isArray(result) ? result : result?.groups;
  if (!Array.isArray(groups)) throw malformed(`${table} counts came back without groups`);
  return groups.map(group => {
    const count = Number(group?.stats?.count);
    if (!Number.isSafeInteger(count) || count < 0 || !Array.isArray(group?.groupby_fields)) throw malformed(`${table} counts are not numbers`);
    return { ...Object.fromEntries(group.groupby_fields.map(entry => [entry.field, raw(entry.value)])), count };
  });
}

function exactName(value, what, flag) {
  const text = typeof value === 'string' ? value.trim() : '';
  if (!text) throw errUsage(`${flag} needs a ${what} sys_id or exact name.`);
  if (/[\^\n]/.test(text)) throw errUsageHint(`A ${what} name cannot contain ^ or a line break here.`, `Use its sys_id instead.`);
  return text;
}

const TAXONOMY_FIELDS = ['name', 'active', 'description', 'managers', 'sys_scope'];
const taxonomyOf = row => ({ sys_id: raw(row.sys_id), name: shown(row.name), active: flag(row.active), description: shown(row.description), managers: ref(row.managers), scope: ref(row.sys_scope) });

export async function findTaxonomy(sdk, value, flag = '<taxonomy>') {
  const text = exactName(value, 'taxonomy', flag);
  const rows = await read(sdk, TABLES.taxonomy, SYS_ID.test(text) ? `sys_id=${text}` : `name=${text}`, TAXONOMY_FIELDS, 2);
  if (!rows.length) throw errNotFoundHint('Taxonomy', text, 'List them: jsn taxonomy list');
  if (rows.length > 1) throw new AppError(CodeAmbiguous, `More than one taxonomy is named ${text}.`, 'Use its sys_id: jsn taxonomy list');
  const taxonomy = taxonomyOf(rows[0]);
  if (SYS_ID.test(text) ? taxonomy.sys_id !== text : taxonomy.name.toLowerCase() !== text.toLowerCase()) throw malformed(`asked for taxonomy ${text}, got ${taxonomy.name}`);
  return taxonomy;
}

export const TOPIC_FIELDS = ['name', 'taxonomy', 'parent_topic', 'order', 'active', 'template', 'icon_url', 'description', 'topic_path', 'sys_scope'];
export const topicOf = row => ({ sys_id: raw(row.sys_id), name: shown(row.name), taxonomy: ref(row.taxonomy), parent: ref(row.parent_topic), order: int(row.order), active: flag(row.active),
  template: ref(row.template), icon_url: raw(row.icon_url), description: shown(row.description), path: shown(row.topic_path), scope: ref(row.sys_scope) });

// A topic by sys_id, by path ("IT / Hardware") or by name; a name used in two taxonomies needs --taxonomy.
export async function findTopic(sdk, value, { taxonomy, flag = '<topic>', fields = [] } = {}) {
  const text = exactName(value, 'topic', flag);
  const field = SYS_ID.test(text) ? 'sys_id' : text.includes(' / ') ? 'topic_path' : 'name';
  const rows = await read(sdk, TABLES.topic, `${field}=${text}${taxonomy && field !== 'sys_id' ? `^taxonomy=${taxonomy.sys_id}` : ''}`, [...TOPIC_FIELDS, ...fields], 11);
  if (!rows.length) throw errNotFoundHint('Topic', text, taxonomy ? `See its topics: jsn taxonomy show ${taxonomy.sys_id}` : 'Name it by sys_id or path, or add --taxonomy: jsn taxonomy show <taxonomy>');
  if (rows.length > 1) throw new AppError(CodeAmbiguous, `${rows.length > 10 ? 'More than 10' : rows.length} topics match ${text}: ${rows.slice(0, 10).map(row => `${shown(row.topic_path) || shown(row.name)} [${raw(row.sys_id)}]`).join('; ')}.`, 'Use its sys_id, its full path, or --taxonomy.');
  const topic = { ...topicOf(rows[0]), row: rows[0] };
  if (field === 'sys_id' ? topic.sys_id !== text : shown(rows[0][field]).toLowerCase() !== text.toLowerCase()) throw malformed(`asked for topic ${text}, got ${topic.name}`);
  if (taxonomy && topic.taxonomy?.sys_id !== taxonomy.sys_id) throw errUsageHint(`Topic ${topic.name} [${topic.sys_id}] is in taxonomy ${topic.taxonomy?.name || 'none'}, not ${taxonomy.name}.`, `See its topics: jsn taxonomy show ${taxonomy.sys_id}`);
  return topic;
}

// Content types that link through m2m_connected_content; any other connected content table is someone else's.
const CONFIG_FIELDS = ['name', 'active', 'content_table', 'content_reference_field', 'connected_content_table', 'sort_field', 'content_filter', 'conditions', 'category_reference_field', 'connected_category_table', 'order'];
export async function readConfigs(sdk) {
  const rows = await read(sdk, TABLES.config, 'ORDERBYorder', CONFIG_FIELDS, 51);
  const configs = rows.map(row => ({ sys_id: raw(row.sys_id), name: shown(row.name), active: flag(row.active), table: raw(row.content_table), field: raw(row.content_reference_field),
    connected_table: raw(row.connected_content_table), sort_field: raw(row.sort_field), filter: raw(row.content_filter), outdated: raw(row.conditions),
    category_field: raw(row.category_reference_field), category_table: raw(row.connected_category_table) }));
  if (configs.some(config => config.connected_table === TABLES.content && (!FIELD.test(config.table) || !FIELD.test(config.field)))) throw malformed('a content type names no content table or reference field');
  return configs.filter(config => config.connected_table === TABLES.content);
}

const contentFields = configs => [...new Set(configs.map(config => config.field))];
function contentOf(row, configs) {
  const config = configs.find(item => item.sys_id === raw(row.content_type));
  const target = config ? row[config.field] : undefined;
  return { sys_id: raw(row.sys_id), topic: ref(row.topic), type: config ? config.name : shown(row.content_type) || null, table: config?.table || null,
    record: raw(target) ? { sys_id: raw(target), name: shown(target) } : null, label: shown(row.content_display_value), order: int(row.order) };
}

// ---- content records

const KB_NUMBER = /^KB\d+$/i;
function configFor(configs, type) {
  if (type === undefined) return null;
  const text = String(type).trim().toLowerCase();
  const config = configs.find(item => item.name.toLowerCase() === text || item.table === text);
  if (!config) throw errUsageHint(`No content type is named ${type}. Nothing was read.`, `Content types: ${configs.map(item => `${item.name} (${item.table})`).join(', ') || 'none'}`);
  return config;
}

/**
 * The record a connection points at: a KB number (every version of it), a sys_id (found in each content table, or the
 * one --type names), or with --type an exact name in that table's sort field. Returns the record, its content type and
 * every sys_id a connection to it could hold.
 */
export async function findContent(sdk, configs, value, type) {
  const text = typeof value === 'string' ? value.trim() : '';
  if (!text) throw errUsage('<record> needs a KB number, a sys_id, or with --type an exact name.');
  if (/[\^\n]/.test(text)) throw errUsageHint('A record name cannot contain ^ or a line break here.', 'Use its sys_id instead.');
  let config = configFor(configs, type);
  if (KB_NUMBER.test(text)) {
    config ||= configs.find(item => item.table === 'kb_knowledge');
    if (config?.table !== 'kb_knowledge') throw errUsage(`${text} is a knowledge number, and no knowledge content type links through ${TABLES.content}.`);
    const rows = await read(sdk, 'kb_knowledge', `number=${text.toUpperCase()}`, ['number', 'short_description', 'version', 'latest', 'workflow_state'], 51);
    if (!rows.length) throw errNotFoundHint('Knowledge article', text, 'Check the number: jsn knowledge search <words>');
    if (rows.some(row => raw(row.number).toUpperCase() !== text.toUpperCase())) throw malformed(`asked for ${text}, got another article`);
    const latest = rows.filter(row => flag(row.latest) === true);
    const main = latest.length === 1 ? latest[0] : rows.length === 1 ? rows[0] : null;
    return { config, table: 'kb_knowledge', sys_id: main ? raw(main.sys_id) : null, name: `${raw(rows[0].number)} ${shown((main || rows[0]).short_description)}`.trim(),
      state: main ? raw(main.workflow_state) : null, ids: rows.map(row => raw(row.sys_id)) };
  }
  if (!SYS_ID.test(text) && !config) throw errUsageHint(`${text} is not a KB number or sys_id, so it needs --type to say where to look. Nothing was read.`, `Content types: ${configs.map(item => item.name).join(', ')}`);
  const candidates = config ? [config] : configs.filter((item, index) => configs.findIndex(other => other.table === item.table) === index);
  const found = [];
  for (const candidate of candidates) {
    const field = SYS_ID.test(text) ? 'sys_id' : candidate.sort_field;
    if (!FIELD.test(field)) throw malformed(`content type ${candidate.name} has no sort field to match a name on`);
    const fields = [...new Set([field, candidate.sort_field, ...(candidate.table === 'kb_knowledge' ? ['number', 'latest', 'workflow_state'] : ['active'])].filter(Boolean))];
    const rows = await read(sdk, candidate.table, `${field}=${text}`, fields, 2);
    if (rows.length > 1) throw new AppError(CodeAmbiguous, `More than one ${candidate.name} record has ${field} ${text}.`, 'Use its sys_id.');
    if (rows.length && (field === 'sys_id' ? raw(rows[0].sys_id) !== text : shown(rows[0][field]).toLowerCase() !== text.toLowerCase())) throw malformed(`asked ${candidate.table} for ${text}, got another record`);
    if (rows.length) found.push({ config: candidate, row: rows[0] });
  }
  if (!found.length) throw errNotFoundHint(config ? `${config.name} record` : 'Content record', text, config ? `Check the ${config.sort_field} or use the sys_id.` : `No content table (${candidates.map(item => item.table).join(', ')}) holds it.`);
  if (found.length > 1) throw new AppError(CodeAmbiguous, `${text} is in ${found.map(item => item.config.table).join(' and ')}.`, 'Add --type to pick one.');
  const [{ config: match, row }] = found;
  const record = { config: match, table: match.table, sys_id: raw(row.sys_id), name: shown(row[match.sort_field]), state: match.table === 'kb_knowledge' ? raw(row.workflow_state) : null, active: flag(row.active), ids: [raw(row.sys_id)] };
  // An article is connected by one version's sys_id; any version counts as the article.
  if (match.table === 'kb_knowledge' && raw(row.number)) {
    const versions = await read(sdk, 'kb_knowledge', `number=${raw(row.number)}`, ['number'], 51);
    record.ids = [...new Set([record.sys_id, ...versions.filter(version => raw(version.number) === raw(row.number)).map(version => raw(version.sys_id))])];
    record.name = `${raw(row.number)} ${record.name}`;
  }
  return record;
}

// ---- list

async function readPeople(sdk, ids) {
  if (!ids.length) return { portals: [], contributors: [] };
  const portals = await read(sdk, TABLES.portal, `taxonomyIN${ids.join(',')}^ORDERBYorder`, ['taxonomy', 'sp_portal', 'active', 'order'], 501);
  const contributors = await read(sdk, TABLES.contributor, `taxonomyIN${ids.join(',')}`, ['taxonomy', 'contributors', 'sys_scope'], 501);
  if ([...portals, ...contributors].some(row => !ids.includes(raw(row.taxonomy)))) throw malformed('a portal or contributor row belongs to another taxonomy');
  return { portals, contributors, partial: portals.length > 500 || contributors.length > 500 };
}

export async function listTaxonomies(sdk) {
  const rows = await read(sdk, TABLES.taxonomy, 'ORDERBYname', TAXONOMY_FIELDS, TAXONOMY_LIMIT + 1);
  const taxonomies = rows.slice(0, TAXONOMY_LIMIT).map(taxonomyOf);
  const ids = taxonomies.map(taxonomy => taxonomy.sys_id);
  const people = await readPeople(sdk, ids);
  const counts = ids.length ? await countBy(sdk, TABLES.topic, `taxonomyIN${ids.join(',')}`, ['taxonomy', 'active']) : [];
  return {
    taxonomies: taxonomies.map(taxonomy => ({ ...taxonomy,
      portals: people.portals.filter(row => raw(row.taxonomy) === taxonomy.sys_id).map(row => ({ ...ref(row.sp_portal), active: flag(row.active) })),
      contributors: people.contributors.filter(row => raw(row.taxonomy) === taxonomy.sys_id).map(row => ref(row.contributors)),
      topics: { active: counts.filter(c => c.taxonomy === taxonomy.sys_id && c.active === 'true').reduce((sum, c) => sum + c.count, 0),
        inactive: counts.filter(c => c.taxonomy === taxonomy.sys_id && c.active !== 'true').reduce((sum, c) => sum + c.count, 0) } })),
    has_more: rows.length > TAXONOMY_LIMIT || Boolean(people.partial),
  };
}

const portalsLine = item => item.portals.length ? item.portals.map(portal => `${portal.name}${portal.active === false ? ' (link inactive)' : ''}`).join(', ') : 'none';
const peopleLine = item => `managers ${item.managers?.name || 'none'}; contributors ${item.contributors.map(c => c.name).join(', ') || 'none'}`;

export function formatList(data) {
  if (!data.taxonomies.length) return 'No taxonomy is readable on this instance.';
  return [...data.taxonomies.map(t => `${t.name} [${t.sys_id}]${t.active === false ? ' (inactive)' : ''}: ${t.topics.active} active topic(s)${t.topics.inactive ? `, ${t.topics.inactive} inactive` : ''}
  Portals: ${portalsLine(t)}
  Who manages it: ${peopleLine(t)}`), ...(data.has_more ? ['More exist than are shown.'] : [])].join('\n');
}

// ---- show (tree)

async function readTopics(sdk, taxonomy) {
  const rows = await read(sdk, TABLES.topic, `taxonomy=${taxonomy.sys_id}^ORDERBYorder^ORDERBYname`, TOPIC_FIELDS, TOPIC_LIMIT + 1);
  if (rows.some(row => raw(row.taxonomy) !== taxonomy.sys_id)) throw malformed(`a topic row is not in taxonomy ${taxonomy.name}`);
  return { topics: rows.slice(0, TOPIC_LIMIT).map(topicOf), has_more: rows.length > TOPIC_LIMIT };
}

/** Nests topics by raw parent sys_id. A topic whose parent is missing or in a parent loop is kept aside, not dropped. */
export function buildTree(topics, counts) {
  const byId = new Map(topics.map(topic => [topic.sys_id, { sys_id: topic.sys_id, name: topic.name, path: topic.path, parent: topic.parent, order: topic.order, active: topic.active, content: counts.get(topic.sys_id) || { total: 0, by_type: {} }, children: [] }]));
  const roots = [], orphans = [];
  for (const node of byId.values()) {
    const parent = node.parent?.sys_id;
    if (!parent) roots.push(node);
    else if (byId.has(parent)) byId.get(parent).children.push(node);
    else orphans.push({ ...node, problem: 'its parent topic is missing or in another taxonomy' });
  }
  const sort = nodes => nodes.sort((a, b) => (a.order ?? 0) - (b.order ?? 0) || a.name.localeCompare(b.name));
  const seen = new Set();
  const walk = node => { seen.add(node.sys_id); sort(node.children); node.subtree = node.content.total + node.children.reduce((sum, child) => sum + walk(child), 0); return node.subtree; };
  for (const node of [...sort(roots), ...sort(orphans)]) walk(node);
  const loops = [...byId.values()].filter(node => !seen.has(node.sys_id)).map(node => ({ ...node, children: [], subtree: node.content.total, problem: 'it is in a parent loop' }));
  return { roots, misplaced: [...orphans, ...loops] };
}

async function contentCounts(sdk, taxonomy, configs) {
  const groups = await countBy(sdk, TABLES.content, `topic.taxonomy=${taxonomy.sys_id}`, ['topic', 'content_type']);
  const counts = new Map();
  for (const group of groups) {
    const entry = counts.get(group.topic) || { total: 0, by_type: {} };
    const name = configs.find(config => config.sys_id === group.content_type)?.name || group.content_type || 'none';
    entry.total += group.count; entry.by_type[name] = (entry.by_type[name] || 0) + group.count;
    counts.set(group.topic, entry);
  }
  return counts;
}

export async function showTaxonomy(sdk, value) {
  const taxonomy = await findTaxonomy(sdk, value);
  const people = await readPeople(sdk, [taxonomy.sys_id]);
  const { topics, has_more } = await readTopics(sdk, taxonomy);
  const configs = await readConfigs(sdk);
  const tree = buildTree(topics, await contentCounts(sdk, taxonomy, configs));
  const all = [...tree.roots, ...tree.misplaced];
  return { taxonomy: { ...taxonomy, portals: people.portals.map(row => ({ ...ref(row.sp_portal), active: flag(row.active) })), contributors: people.contributors.map(row => ref(row.contributors)) },
    counts: { topics: topics.length, inactive: topics.filter(topic => topic.active === false).length, connections: all.reduce((sum, node) => sum + node.subtree, 0) },
    topics: tree.roots, misplaced: tree.misplaced, has_more };
}

const nodeLine = (node, depth) => `${'  '.repeat(depth)}${node.name}${node.active === false ? ' (inactive)' : ''}: ${node.content.total}${node.subtree > node.content.total ? ` (${node.subtree} with subtopics)` : ''} [${node.sys_id}]`;
const treeLines = (nodes, depth = 0) => nodes.flatMap(node => [nodeLine(node, depth), ...treeLines(node.children, depth + 1)]);

export function formatShow(data) {
  const t = data.taxonomy;
  return [`${t.name} [${t.sys_id}]${t.active === false ? ' (inactive)' : ''}`, `Portals: ${portalsLine(t)}`, `Who manages it: ${peopleLine(t)}`,
    `${data.counts.topics} topic(s), ${data.counts.inactive} inactive; ${data.counts.connections} connection(s). Each line: topic: connected records (with subtopics) [sys_id]`, '',
    ...treeLines(data.topics),
    ...(data.misplaced.length ? ['', 'Not in the tree:', ...data.misplaced.map(node => `  ${node.name} [${node.sys_id}]: ${node.problem}`)] : []),
    ...(data.has_more ? ['', `Only the first ${TOPIC_LIMIT} topics are shown.`] : [])].join('\n');
}

// ---- topic

const TOPIC_PEOPLE = ['topic_manager', 'topic_contributor', 'available_for', 'not_available_for', 'enable_user_criteria_check'];
const list = value => { const ids = raw(value).split(',').filter(Boolean), names = shown(value).split(',').map(name => name.trim()); return ids.map((id, index) => ({ sys_id: id, name: ids.length === names.length ? names[index] : id })); };

export async function readConnections(sdk, topic, configs) {
  const rows = await read(sdk, TABLES.content, `topic=${topic.sys_id}^ORDERBYorder^ORDERBYcontent_display_value`, ['topic', 'content_type', 'content_display_value', 'order', ...contentFields(configs)], CONTENT_LIMIT + 1);
  if (rows.some(row => raw(row.topic) !== topic.sys_id)) throw malformed(`a connection is not on topic ${topic.name}`);
  return { connections: rows.slice(0, CONTENT_LIMIT).map(row => contentOf(row, configs)), has_more: rows.length > CONTENT_LIMIT };
}

export async function showTopic(sdk, value, { taxonomy } = {}) {
  const scoped = taxonomy === undefined ? undefined : await findTaxonomy(sdk, taxonomy, '--taxonomy');
  const found = await findTopic(sdk, value, { taxonomy: scoped, fields: TOPIC_PEOPLE });
  const { row, ...topic } = found;
  const configs = await readConfigs(sdk);
  const children = await read(sdk, TABLES.topic, `parent_topic=${topic.sys_id}^ORDERBYorder^ORDERBYname`, ['name', 'parent_topic', 'order', 'active'], CHILD_LIMIT + 1);
  if (children.some(child => raw(child.parent_topic) !== topic.sys_id)) throw malformed(`a child row is not under topic ${topic.name}`);
  const { connections, has_more } = await readConnections(sdk, topic, configs);
  const categoryFields = [...new Set(configs.map(config => config.category_field).filter(field => FIELD.test(field)))];
  const categories = categoryFields.length ? await read(sdk, TABLES.category, `topic=${topic.sys_id}`, ['topic', 'content_type', 'category_display_value', ...categoryFields], 201) : [];
  if (categories.some(item => raw(item.topic) !== topic.sys_id)) throw malformed(`a connected category is not on topic ${topic.name}`);
  return { topic: { ...topic, managers: list(row.topic_manager), contributors: list(row.topic_contributor), available_for: list(row.available_for), not_available_for: list(row.not_available_for), user_criteria_check: flag(row.enable_user_criteria_check) },
    children: children.slice(0, CHILD_LIMIT).map(child => ({ sys_id: raw(child.sys_id), name: shown(child.name), order: int(child.order), active: flag(child.active) })),
    connections, categories: categories.slice(0, 200).map(item => ({ sys_id: raw(item.sys_id), name: shown(item.category_display_value) })),
    has_more: has_more || children.length > CHILD_LIMIT || categories.length > 200 };
}

const names = items => items.map(item => item.name).join(', ') || 'none';
export const contentLine = item => `${item.type || 'unknown type'}: ${item.record ? `${item.record.name} [${item.record.sys_id}]` : `missing record (${item.label || 'no label'})`}`;

export function formatTopic(data) {
  const t = data.topic;
  return [`${t.name} [${t.sys_id}] in ${t.taxonomy?.name || 'no taxonomy'}${t.active === false ? ' (inactive)' : ''}`, `Path: ${t.path || t.name}`,
    `Parent: ${t.parent ? `${t.parent.name} [${t.parent.sys_id}]` : 'none (top level)'}; order ${t.order ?? 'none'}; template ${t.template?.name || 'none'}${t.icon_url ? `; icon ${t.icon_url}` : ''}`,
    `Topic managers: ${names(t.managers)}; contributors: ${names(t.contributors)}`, `Available for: ${names(t.available_for)}; not available for: ${names(t.not_available_for)}${t.user_criteria_check ? '' : ' (not checked: user criteria check is off)'}`,
    `Subtopics (${data.children.length}): ${data.children.map(child => `${child.name}${child.active === false ? ' (inactive)' : ''}`).join(', ') || 'none'}`,
    `Connected content (${data.connections.length}):`, ...data.connections.map(item => `  ${contentLine(item)}${item.order !== null ? `, order ${item.order}` : ''}`),
    ...(data.categories.length ? [`Connected categories (${data.categories.length}): ${names(data.categories)}`] : []),
    ...(data.has_more ? ['Some lists were cut short.'] : [])].join('\n');
}

// ---- where

export async function whereConnected(sdk, value, { type } = {}) {
  const configs = await readConfigs(sdk);
  const record = await findContent(sdk, configs, value, type);
  const rows = await read(sdk, TABLES.content, `${record.config.field}IN${record.ids.join(',')}^ORDERBYtopic`, ['topic', 'content_type', 'content_display_value', 'order', record.config.field], CONTENT_LIMIT + 1);
  if (rows.some(row => !record.ids.includes(raw(row[record.config.field])))) throw malformed('a connection points at another record');
  const topicIds = [...new Set(rows.map(row => raw(row.topic)).filter(Boolean))];
  const topics = topicIds.length ? await read(sdk, TABLES.topic, `sys_idIN${topicIds.join(',')}`, ['name', 'topic_path', 'active', 'taxonomy'], topicIds.length + 1) : [];
  const topicById = new Map(topics.map(topic => [raw(topic.sys_id), topic]));
  return { record: { table: record.table, type: record.config.name, sys_id: record.sys_id, name: record.name, versions: record.ids },
    connections: rows.slice(0, CONTENT_LIMIT).map(row => { const topic = topicById.get(raw(row.topic)); return { sys_id: raw(row.sys_id), record: raw(row[record.config.field]), type: shown(row.content_type),
      topic: topic ? { sys_id: raw(topic.sys_id), name: shown(topic.name), path: shown(topic.topic_path), active: flag(topic.active) } : ref(row.topic), taxonomy: topic ? ref(topic.taxonomy) : null }; }),
    has_more: rows.length > CONTENT_LIMIT };
}

export function formatWhere(data) {
  const r = data.record;
  if (!data.connections.length) return `${r.name || r.sys_id} (${r.type}) is not connected to any topic you can read.`;
  return [`${r.name || r.sys_id} (${r.type}) is connected to ${data.connections.length} topic(s):`,
    ...data.connections.map(c => `  ${c.taxonomy?.name || 'unknown taxonomy'}: ${c.topic?.path || c.topic?.name || 'missing topic'}${c.topic?.active === false ? ' (inactive)' : ''} [${c.topic?.sys_id || ''}]${r.versions.length > 1 && c.record !== r.sys_id ? ` (version ${c.record})` : ''}`),
    ...(data.has_more ? [`Only the first ${CONTENT_LIMIT} are shown.`] : [])].join('\n');
}

// ---- audit

// The outdated condition is written against m2m_connected_content; each OR-of-AND leg gets the taxonomy and type.
function legs(query) {
  return String(query || '').replace(/\^EQ$/, '').split('^NQ').map(leg => leg.trim()).filter(Boolean);
}

async function findings(sdk, taxonomy, configs, { ids, complete }) {
  const scope = `topic.taxonomy=${taxonomy.sys_id}`;
  const fields = ['topic', 'content_type', 'content_display_value', ...contentFields(configs)];
  const outdated = [], missing = [];
  let partial = false;
  for (const config of configs) {
    const base = `${scope}^content_type=${config.sys_id}`;
    if (config.outdated) {
      const found = await read(sdk, TABLES.content, legs(config.outdated).map(leg => `${base}^${leg}`).join('^NQ'), fields, FINDING_LIMIT + 1);
      partial ||= found.length > FINDING_LIMIT;
      outdated.push(...found.slice(0, FINDING_LIMIT).map(row => ({ ...contentOf(row, configs), why: `matches ${config.name}'s outdated condition` })));
    }
    const gone = await read(sdk, TABLES.content, `${base}^${config.field}ISEMPTY`, fields, FINDING_LIMIT + 1);
    partial ||= gone.length > FINDING_LIMIT;
    missing.push(...gone.slice(0, FINDING_LIMIT).map(row => contentOf(row, configs)));
  }
  if (complete && [...outdated, ...missing].some(item => !ids.has(item.topic?.sys_id))) throw malformed(`a connection is not on a topic of ${taxonomy.name}`);
  const groups = await countBy(sdk, TABLES.content, scope, ['topic', ...contentFields(configs)], 'count^*^>^1');
  const duplicates = groups.filter(group => group.count > 1 && contentFields(configs).some(field => group[field]))
    .map(group => { const field = contentFields(configs).find(name => group[name]); return { topic: group.topic, field, record: group[field], count: group.count }; });
  return { outdated, missing, duplicates, partial };
}

export async function auditTaxonomy(sdk, value) {
  const taxonomies = value === undefined ? (await read(sdk, TABLES.taxonomy, 'active=true^ORDERBYname', TAXONOMY_FIELDS, 21)).map(taxonomyOf) : [await findTaxonomy(sdk, value)];
  if (taxonomies.length > 20) throw errUsageHint('More than 20 active taxonomies; audit one at a time. Nothing was audited.', 'jsn taxonomy audit <taxonomy>');
  const configs = await readConfigs(sdk);
  const results = [];
  for (const taxonomy of taxonomies) {
    const { topics, has_more } = await readTopics(sdk, taxonomy);
    const counts = await contentCounts(sdk, taxonomy, configs);
    const tree = buildTree(topics, counts);
    const nodes = [];
    const flat = items => items.forEach(node => { nodes.push(node); flat(node.children); });
    flat([...tree.roots, ...tree.misplaced]);
    const name = new Map(nodes.map(node => [node.sys_id, node.path || node.name]));
    const brief = node => ({ sys_id: node.sys_id, name: node.path || node.name });
    const found = await findings(sdk, taxonomy, configs, { ids: new Set(topics.map(topic => topic.sys_id)), complete: !has_more });
    const label = item => ({ ...item, topic: item.topic && { ...item.topic, name: name.get(item.topic.sys_id) || item.topic.name } });
    results.push({ taxonomy: { sys_id: taxonomy.sys_id, name: taxonomy.name },
      empty_topics: nodes.filter(node => node.active !== false && node.subtree === 0).map(brief),
      inactive_with_content: nodes.filter(node => node.active === false && node.content.total > 0).map(node => ({ ...brief(node), connections: node.content.total })),
      outdated: found.outdated.map(label), missing_records: found.missing.map(label),
      duplicates: found.duplicates.map(item => ({ ...item, topic: { sys_id: item.topic, name: name.get(item.topic) || item.topic } })),
      misplaced: tree.misplaced.map(node => ({ ...brief(node), problem: node.problem })),
      has_more: has_more || found.partial });
  }
  const total = results.reduce((sum, r) => sum + r.empty_topics.length + r.inactive_with_content.length + r.outdated.length + r.missing_records.length + r.duplicates.length + r.misplaced.length, 0);
  return { taxonomies: results, findings: total };
}

export function formatAudit(data) {
  if (!data.taxonomies.length) return 'No active taxonomy to audit.';
  const section = (title, items, line) => items.length ? [`${title} (${items.length}):`, ...items.map(item => `  ${line(item)}`)] : [];
  return data.taxonomies.flatMap(r => [`${r.taxonomy.name} [${r.taxonomy.sys_id}]`,
    ...section('Active topics with no content in them or below them (hidden on the portal)', r.empty_topics, t => `${t.name} [${t.sys_id}]`),
    ...section('Inactive topics that still have content', r.inactive_with_content, t => `${t.name}: ${t.connections} [${t.sys_id}]`),
    ...section('Connections to outdated records', r.outdated, c => `${c.topic?.name}: ${contentLine(c)} (${c.why}) [${c.sys_id}]`),
    ...section('Connections whose record is gone', r.missing_records, c => `${c.topic?.name}: ${c.label || c.type} [${c.sys_id}]`),
    ...section('The same record connected more than once to a topic', r.duplicates, d => `${d.topic.name}: ${d.field} ${d.record} x${d.count}`),
    ...section('Topics outside the tree', r.misplaced, t => `${t.name} [${t.sys_id}]: ${t.problem}`),
    ...(r.has_more ? ['Some reads were cut short, so this is not every finding.'] : []), '']).concat(`${data.findings} finding(s).`).join('\n');
}
