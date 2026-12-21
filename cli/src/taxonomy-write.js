// `taxonomy` writes: taxonomies, topics, their connected content and the taxonomy's contributors, through the Table API.
//
// Every check runs before the first write and a refusal writes nothing. Without --yes each command stops after the
// checks and says what it would write. Afterwards the record is read back, and a difference exits nonzero.
//
// The checks are the ones the instance's own business rules make, run first so the refusal can say why: a topic name
// with a slash or edge spaces, a second active topic of that name in the taxonomy, two siblings of one name, a topic
// under itself or under its own subtree, the same record twice on a topic. ("Abort Activation/Deactivation of topics" lets a
// Table API session change active: a live update of a topic's active field was accepted and read back.)
import { errAPI, errUsage, errUsageHint } from './errors.js';
import { assertMutationScope } from './intended-context.js';
import { isSysId, resolveRecord, unwrapSysId } from './resolve-record.js';
import { TABLES, TOPIC_LIMIT, findContent, findTaxonomy, findTopic, malformed, raw, read, readConfigs, ref, shown } from './taxonomy.js';

const NOTHING = 'Nothing was written.';
const flag = value => ({ true: true, false: false })[raw(value)] ?? null;

function text(value, option, max, { required = false } = {}) {
  if (value === undefined) { if (required) throw errUsage(`${option} is required. ${NOTHING}`); return undefined; }
  const out = String(value).trim();
  if (required && !out) throw errUsage(`${option} cannot be empty. ${NOTHING}`);
  if (out.length > max) throw errUsage(`${option} is ${out.length} characters; the field holds ${max}. ${NOTHING}`);
  return out;
}

function topicName(value, option = '--name') {
  const name = text(value, option, 60, { required: true });
  // "Prevent invalid topic name" refuses these; the path is built by joining names with " / ".
  if (name.includes('/')) throw errUsage(`A topic name cannot contain a slash (/). ${NOTHING}`);
  if (/[\^\n]/.test(name)) throw errUsage(`A topic name cannot contain ^ or a line break. ${NOTHING}`);
  return name;
}

function order(value) {
  if (value === undefined) return undefined;
  if (!Number.isSafeInteger(value) || value < 0) throw errUsage(`--order must be a whole number, 0 or more. ${NOTHING}`);
  return value;
}

async function criteria(sdk, value, option) {
  if (typeof value !== 'string' || !value.trim()) throw errUsage(`${option} needs a user criteria sys_id or exact name. ${NOTHING}`);
  const row = await resolveRecord(sdk, { table: 'user_criteria', identifier: value.trim(), matchField: 'name', resource: 'User criteria', fields: ['name', 'active'], partial: false, fieldOption: null });
  const sysId = unwrapSysId(row);
  if (!isSysId(sysId)) throw malformed('the user criteria has no sys_id');
  return { sys_id: sysId, name: raw(row.name), active: flag(row.active) };
}

async function template(sdk, value) {
  const id = text(value, '--template', 100, { required: true });
  if (!/^[\w.-]+$/.test(id)) throw errUsage(`--template needs a portal page id or sys_id. ${NOTHING}`);
  const rows = await read(sdk, 'sp_page', isSysId(id) ? `sys_id=${id}` : `id=${id}`, ['id', 'title'], 2);
  if (rows.length !== 1) throw errUsageHint(`${rows.length ? 'More than one' : 'No'} portal page has the id ${id}. ${NOTHING}`, 'Topic pages in Employee Center use emp_taxonomy_topic: jsn sppages list --query "idLIKEtaxonomy"');
  return { sys_id: raw(rows[0].sys_id), name: raw(rows[0].id) };
}

// Writes, then reads the record back; a field that does not read back as sent exits nonzero.
async function write(sdk, table, sysId, body, what) {
  const result = sysId ? await sdk.update(table, sysId, body, { method: 'PATCH' }) : await sdk.create(table, body);
  const id = sysId || unwrapSysId(result);
  if (!isSysId(id)) throw errAPI(200, `Creating the ${what} returned no sys_id; check before trying again.`);
  const [row] = await read(sdk, table, `sys_id=${id}`, [...Object.keys(body), 'sys_scope'], 1)
    .catch(error => { throw errAPI(200, `The ${what} ${id} was written but could not be read back: ${error.message}`); });
  if (!row || raw(row.sys_id) !== id) throw errAPI(200, `The ${what} ${id} was written but did not read back.`);
  const differ = Object.keys(body).filter(field => raw(row[field]) !== String(body[field]));
  if (differ.length) throw errAPI(200, `The ${what} ${id} was written but reads back different ${differ.map(field => `${field} (${raw(row[field]) || 'empty'})`).join(', ')}.`);
  return { sys_id: id, row };
}

const changed = (current, next) => Object.fromEntries(Object.entries(next).filter(([field, value]) => value !== undefined && raw(current[field]) !== String(value)));

// ---- taxonomies

async function nameFree(sdk, name, except) {
  const rows = await read(sdk, TABLES.taxonomy, `name=${name}`, ['name'], 2);
  const taken = rows.find(row => raw(row.sys_id) !== except && shown(row.name).toLowerCase() === name.toLowerCase());
  if (taken) throw errUsageHint(`Taxonomy ${raw(taken.sys_id)} is already named ${name}. ${NOTHING}`, 'See them: jsn taxonomy list');
}

export async function createTaxonomy(sdk, { name: input, description, managers, yes = false }) {
  const name = text(input, '--name', 60, { required: true });
  if (/[\^\n]/.test(name)) throw errUsage(`A taxonomy name cannot contain ^ or a line break. ${NOTHING}`);
  const body = { name, ...(description !== undefined ? { description: text(description, '--description', 120) } : {}) };
  await nameFree(sdk, name);
  const manager = managers === undefined ? null : await criteria(sdk, managers, '--managers');
  if (manager) body.managers = manager.sys_id;
  const notes = [...(manager?.active === false ? [`${manager.name} is inactive, so it lets nobody manage the taxonomy.`] : []),
    'It shows on no portal until a portal is linked to it (Service Portal > Portals > Taxonomy).'];
  const base = { action: 'create', taxonomy: { name, description: body.description ?? '', managers: manager }, notes };
  if (!yes) return { ...base, dry_run: true };
  const { sys_id: sysId, row } = await write(sdk, TABLES.taxonomy, null, body, 'taxonomy');
  return { ...base, dry_run: false, taxonomy: { ...base.taxonomy, sys_id: sysId, scope: ref(row.sys_scope) }, verified: true };
}

export async function updateTaxonomy(sdk, value, { name, description, managers, active, context, yes = false }) {
  const next = { name: name === undefined ? undefined : text(name, '--name', 60, { required: true }), description: text(description, '--description', 120), active: active === undefined ? undefined : String(active === true) };
  if (next.name && /[\^\n]/.test(next.name)) throw errUsage(`A taxonomy name cannot contain ^ or a line break. ${NOTHING}`);
  const taxonomy = await findTaxonomy(sdk, value);
  const [row] = await read(sdk, TABLES.taxonomy, `sys_id=${taxonomy.sys_id}`, ['name', 'description', 'managers', 'active'], 1);
  const manager = managers === undefined || managers === '' ? null : await criteria(sdk, managers, '--managers');
  next.managers = managers === undefined ? undefined : manager?.sys_id ?? '';
  const body = changed(row, next);
  if (!Object.keys(body).length) throw errUsageHint(`Nothing to change on ${taxonomy.name}: ${Object.values(next).some(v => v !== undefined) ? 'it already has those values' : 'give --name, --description, --managers or --active'}. ${NOTHING}`, `See it: jsn taxonomy show ${taxonomy.sys_id}`);
  if (body.name) await nameFree(sdk, body.name, taxonomy.sys_id);
  assertMutationScope(context, taxonomy.scope?.sys_id, 'Taxonomy');
  const notes = [...(body.active === 'false' ? ['Portals linked to it stop showing its topics.'] : []), ...(manager?.active === false ? [`${manager.name} is inactive, so it lets nobody manage the taxonomy.`] : []),
    ...(body.managers === '' ? ['With no managers, only taxonomy_admin can create top-level topics.'] : [])];
  const base = { action: 'update', taxonomy: { sys_id: taxonomy.sys_id, name: taxonomy.name }, changes: Object.fromEntries(Object.entries(body).map(([field, to]) => [field, { from: field === 'managers' ? shown(row.managers) : raw(row[field]), to: field === 'managers' ? manager?.name ?? '' : to }])), notes };
  if (!yes) return { ...base, dry_run: true };
  await write(sdk, TABLES.taxonomy, taxonomy.sys_id, body, 'taxonomy');
  return { ...base, dry_run: false, verified: true };
}

// ---- topics

// The "Prevent duplicate topic name" rule: one active topic per name in a taxonomy. "Abort duplicate child topics": one per name under a parent.
async function topicNameFree(sdk, taxonomy, parentId, name, except) {
  const rows = await read(sdk, TABLES.topic, `taxonomy=${taxonomy.sys_id}^name=${name}`, ['name', 'parent_topic', 'active', 'topic_path'], 51);
  const same = rows.filter(row => raw(row.sys_id) !== except && shown(row.name).toLowerCase() === name.toLowerCase());
  const clash = same.find(row => flag(row.active) !== false) || same.find(row => raw(row.parent_topic) === (parentId || ''));
  if (clash) throw errUsageHint(`${taxonomy.name} already has ${flag(clash.active) === false ? 'an inactive topic' : 'a topic'} named ${name} (${shown(clash.topic_path) || name} [${raw(clash.sys_id)}])${flag(clash.active) === false ? ' under the same parent' : ''}; the instance refuses a second. ${NOTHING}`, `See the tree: jsn taxonomy show ${taxonomy.sys_id}`);
}

async function siblings(sdk, taxonomy, parentId) {
  const rows = await read(sdk, TABLES.topic, `taxonomy=${taxonomy.sys_id}^${parentId ? `parent_topic=${parentId}` : 'parent_topicISEMPTY'}`, ['order', 'parent_topic'], 501);
  if (rows.some(row => raw(row.parent_topic) !== (parentId || ''))) throw malformed('a sibling topic has another parent');
  return rows;
}

export async function addTopic(sdk, value, { name: input, parent, order: wanted, description, iconUrl, template: page, yes = false }) {
  const name = topicName(input);
  const fields = { description: text(description, '--description', 120), icon_url: text(iconUrl, '--icon-url', 1024) };
  let position = order(wanted);
  const taxonomy = await findTaxonomy(sdk, value);
  const parentTopic = parent === undefined ? null : await findTopic(sdk, parent, { taxonomy, flag: '--parent' });
  const body = { taxonomy: taxonomy.sys_id, name, ...(parentTopic ? { parent_topic: parentTopic.sys_id } : {}), ...Object.fromEntries(Object.entries(fields).filter(([, v]) => v !== undefined)) };
  await topicNameFree(sdk, taxonomy, parentTopic?.sys_id, name);
  const pageRef = page !== undefined ? await template(sdk, page) : parentTopic?.template;
  if (pageRef) body.template = pageRef.sys_id;
  if (position === undefined) {
    const rows = await siblings(sdk, taxonomy, parentTopic?.sys_id);
    if (rows.length > 500) throw errUsage(`${parentTopic ? parentTopic.name : 'The top level'} has more than 500 topics, so the last place cannot be worked out; give --order. ${NOTHING}`);
    position = Math.max(0, ...rows.map(row => Number(raw(row.order)) || 0)) + 100;
  }
  body.order = position;
  const notes = [...(taxonomy.active === false ? [`${taxonomy.name} is inactive, so no portal shows the topic.`] : []), ...(parentTopic?.active === false ? [`${parentTopic.name} is inactive, so the portal does not show the topic.`] : []),
    ...(page === undefined && pageRef ? [`Template ${pageRef.name}, the parent's.`] : []), ...(!pageRef ? ['No template: an Employee Center topic page needs one (--template emp_taxonomy_topic).'] : []),
    ...(parentTopic ? ['The instance copies the parent\'s managers, contributors and user criteria onto it.'] : ['A top-level topic needs taxonomy_admin or a taxonomy manager.']),
    'A topic shows on the portal only once content is connected to it or below it.'];
  const base = { action: 'add-topic', taxonomy: { sys_id: taxonomy.sys_id, name: taxonomy.name }, topic: { name, parent: parentTopic && { sys_id: parentTopic.sys_id, name: parentTopic.name }, order: position, template: pageRef || null, description: body.description ?? '', icon_url: body.icon_url ?? '' }, notes };
  if (!yes) return { ...base, dry_run: true };
  const { sys_id: sysId, row } = await write(sdk, TABLES.topic, null, body, 'topic');
  return { ...base, dry_run: false, topic: { ...base.topic, sys_id: sysId, scope: ref(row.sys_scope) }, verified: true };
}

// Every topic under `topic` in its taxonomy, by raw parent sys_id.
async function descendants(sdk, topic) {
  const rows = await read(sdk, TABLES.topic, `taxonomy=${topic.taxonomy.sys_id}`, ['parent_topic', 'taxonomy'], TOPIC_LIMIT + 1);
  if (rows.length > TOPIC_LIMIT) throw errUsage(`The taxonomy has more than ${TOPIC_LIMIT} topics, so a move cannot be checked for a loop. ${NOTHING}`);
  if (rows.some(row => raw(row.taxonomy) !== topic.taxonomy.sys_id)) throw malformed('a topic row is in another taxonomy');
  const below = new Set(), queue = [topic.sys_id];
  while (queue.length) { const id = queue.shift(); for (const row of rows) if (raw(row.parent_topic) === id && !below.has(raw(row.sys_id))) { below.add(raw(row.sys_id)); queue.push(raw(row.sys_id)); } }
  return below;
}

export async function updateTopic(sdk, value, { taxonomy: scoped, name, parent, root = false, order: wanted, description, iconUrl, template: page, active, context, yes = false }) {
  if (parent !== undefined && root) throw errUsage(`Give --parent or --root, not both. ${NOTHING}`);
  const next = { name: name === undefined ? undefined : topicName(name), order: order(wanted), description: text(description, '--description', 120), icon_url: text(iconUrl, '--icon-url', 1024), active: active === undefined ? undefined : String(active === true) };
  const scopedTaxonomy = scoped === undefined ? undefined : await findTaxonomy(sdk, scoped, '--taxonomy');
  const { row, ...topic } = await findTopic(sdk, value, { taxonomy: scopedTaxonomy });
  if (!topic.taxonomy) throw malformed(`topic ${topic.name} has no taxonomy`);
  const taxonomy = scopedTaxonomy || topic.taxonomy;
  let target;
  if (root) next.parent_topic = '';
  if (parent !== undefined) {
    target = await findTopic(sdk, parent, { taxonomy: topic.taxonomy, flag: '--parent' });
    if (target.sys_id === topic.sys_id) throw errUsage(`A topic cannot be its own parent. ${NOTHING}`);
    if ((await descendants(sdk, topic)).has(target.sys_id)) throw errUsageHint(`${target.name} is below ${topic.name}, so the move would make a loop. ${NOTHING}`, `See the tree: jsn taxonomy show ${topic.taxonomy.sys_id}`);
    next.parent_topic = target.sys_id;
  }
  const pageRef = page === undefined ? undefined : await template(sdk, page);
  if (pageRef) next.template = pageRef.sys_id;
  const body = changed(row, next);
  if (!Object.keys(body).length) throw errUsageHint(`Nothing to change on ${topic.name}: ${Object.values(next).some(v => v !== undefined) ? 'it already has those values' : 'give --name, --parent, --root, --order, --active, --description, --icon-url or --template'}. ${NOTHING}`, `See it: jsn taxonomy topic ${topic.sys_id}`);
  const moving = Object.hasOwn(body, 'parent_topic');
  // Reactivating meets "Prevent duplicate topic name" as a rename does.
  if (body.name || moving || body.active === 'true') await topicNameFree(sdk, taxonomy, moving ? body.parent_topic : topic.parent?.sys_id, body.name || topic.name, topic.sys_id);
  assertMutationScope(context, topic.scope?.sys_id, 'Topic');
  const notes = [...(body.active === 'false' ? ['The portal stops showing it; its subtopics and connections stay.'] : []), ...(moving ? [`The instance rebuilds its path, and its subtopics' paths, shortly after.`, 'Managers and contributors it had from its old parent give way to the new parent\'s; ones set on it stay.'] : []),
    ...(body.parent_topic === '' ? ['A top-level topic needs taxonomy_admin or a taxonomy manager.'] : []), ...(body.name ? ['Reindex search after a rename so results use the new name.'] : []),
    ...(target?.active === false ? [`${target.name} is inactive, so the portal stops showing the topic.`] : [])];
  const describe = (field, from) => field === 'parent_topic' ? (from ? shown(row.parent_topic) : 'top level') : from;
  const base = { action: 'update-topic', topic: { sys_id: topic.sys_id, name: topic.name, path: topic.path }, taxonomy: { sys_id: topic.taxonomy.sys_id, name: topic.taxonomy.name },
    changes: Object.fromEntries(Object.entries(body).map(([field, to]) => [field, { from: describe(field, raw(row[field])), to: field === 'parent_topic' ? (to ? target.name : 'top level') : field === 'template' ? pageRef.name : to }])), notes };
  if (!yes) return { ...base, dry_run: true };
  await write(sdk, TABLES.topic, topic.sys_id, body, 'topic');
  return { ...base, dry_run: false, verified: true };
}

// ---- connected content

async function connectionsTo(sdk, topic, record) {
  const field = record.config.field;
  const rows = await read(sdk, TABLES.content, `topic=${topic.sys_id}^${field}IN${record.ids.join(',')}`, ['topic', 'content_type', field], 51);
  if (rows.some(row => raw(row.topic) !== topic.sys_id || !record.ids.includes(raw(row[field])))) throw malformed('a connection is on another topic or record');
  return rows;
}

// The display filter is written against m2m_connected_content (knowledge.workflow_state=published); on the content table
// the same condition drops the reference prefix. Any failure leaves the note out rather than guessing.
async function shownOnPortal(sdk, record) {
  const { field, filter, table } = record.config;
  if (!filter) return true;
  const query = filter.replace(/\^EQ$/, '').replace(new RegExp(`(^|\\^(?:OR|NQ)?)${field}\\.`, 'g'), '$1');
  if (query.includes(`${field}.`)) return null;
  try { return (await read(sdk, table, query.split('^NQ').map(leg => `sys_id=${record.sys_id}^${leg}`).join('^NQ'), [], 1)).length === 1; } catch { return null; }
}

async function topicAndRecord(sdk, value, content, { taxonomy, type }) {
  const scoped = taxonomy === undefined ? undefined : await findTaxonomy(sdk, taxonomy, '--taxonomy');
  const { row: _row, ...topic } = await findTopic(sdk, value, { taxonomy: scoped });
  const configs = await readConfigs(sdk);
  const record = await findContent(sdk, configs, content, type);
  return { topic, record };
}

const brief = (topic, record) => ({ topic: { sys_id: topic.sys_id, name: topic.path || topic.name }, record: { table: record.table, type: record.config.name, sys_id: record.sys_id, name: record.name } });

export async function connectContent(sdk, value, content, { taxonomy, type, order: wanted, yes = false }) {
  const position = order(wanted);
  const { topic, record } = await topicAndRecord(sdk, value, content, { taxonomy, type });
  // TaxonomyUtil.associateContentToTopic, the platform's own helper, connects only to an active topic.
  if (topic.active === false) throw errUsageHint(`${topic.name} is inactive; content is connected only to active topics. ${NOTHING}`, `See it: jsn taxonomy topic ${topic.sys_id}`);
  if (record.config.active === false) throw errUsage(`Content type ${record.config.name} is inactive. ${NOTHING}`);
  if (!record.sys_id) throw errUsageHint(`${record.name} has ${record.ids.length} versions and none is marked latest. ${NOTHING}`, 'Give the sys_id of the version to connect.');
  const existing = await connectionsTo(sdk, topic, record);
  if (existing.length) throw errUsageHint(`${record.name} is already connected to ${topic.name} (${raw(existing[0].sys_id)}). ${NOTHING}`, `See it: jsn taxonomy topic ${topic.sys_id}`);
  const visible = await shownOnPortal(sdk, record);
  const notes = [...(visible === false ? [`It does not meet ${record.config.name}'s display filter now (for example, not published or not active), so the topic page will not show it until it does.`] : []),
    ...(visible === null ? [`Whether it meets ${record.config.name}'s display filter could not be checked.`] : [])];
  const body = { topic: topic.sys_id, content_type: record.config.sys_id, [record.config.field]: record.sys_id, ...(position !== undefined ? { order: position } : {}) };
  const base = { action: 'connect', ...brief(topic, record), notes };
  if (!yes) return { ...base, dry_run: true };
  const { sys_id: sysId } = await write(sdk, TABLES.content, null, body, 'connection');
  return { ...base, dry_run: false, connection: sysId, verified: true };
}

export async function disconnectContent(sdk, value, content, { taxonomy, type, yes = false }) {
  const { topic, record } = await topicAndRecord(sdk, value, content, { taxonomy, type });
  const rows = await connectionsTo(sdk, topic, record);
  if (!rows.length) throw errUsageHint(`${record.name} is not connected to ${topic.name}. ${NOTHING}`, `Where it is connected: jsn taxonomy where ${record.sys_id || record.ids[0]}`);
  const base = { action: 'disconnect', ...brief(topic, record), connections: rows.map(row => raw(row.sys_id)), notes: ['The record itself is not changed.'] };
  if (!yes) return { ...base, dry_run: true };
  const removed = [];
  for (const row of rows) {
    try { await sdk.delete(TABLES.content, raw(row.sys_id)); removed.push(raw(row.sys_id)); }
    catch (error) { throw errAPI(200, `Disconnecting stopped: ${removed.length ? `removed ${removed.join(', ')}, then ` : ''}${raw(row.sys_id)} failed (${error.message}).`); }
  }
  const left = await connectionsTo(sdk, topic, record).catch(error => { throw errAPI(200, `Removed ${removed.join(', ')} but could not read back: ${error.message}`); });
  if (left.length) throw errAPI(200, `Removed ${removed.join(', ')} but ${left.map(row => raw(row.sys_id)).join(', ')} still connect ${record.name} to ${topic.name}.`);
  return { ...base, dry_run: false, verified: true };
}

// ---- contributors

async function contributorRows(sdk, taxonomy) {
  const rows = await read(sdk, TABLES.contributor, `taxonomy=${taxonomy.sys_id}`, ['taxonomy', 'contributors', 'sys_scope'], 101);
  if (rows.some(row => raw(row.taxonomy) !== taxonomy.sys_id)) throw malformed('a contributor row belongs to another taxonomy');
  if (rows.length > 100) throw errUsage(`${taxonomy.name} has more than 100 contributor rows, so this change cannot be checked. ${NOTHING}`);
  return rows;
}

export async function changeContributor(sdk, action, value, who, { context, yes = false }) {
  const adding = action === 'add-contributor';
  const taxonomy = await findTaxonomy(sdk, value);
  const person = await criteria(sdk, who, '<criteria>');
  const rows = await contributorRows(sdk, taxonomy);
  const matching = rows.filter(row => raw(row.contributors) === person.sys_id);
  if (adding && matching.length) throw errUsageHint(`${person.name} is already a contributor to ${taxonomy.name}. ${NOTHING}`, `See it: jsn taxonomy show ${taxonomy.sys_id}`);
  if (!adding && !matching.length) throw errUsageHint(`${person.name} is not a contributor to ${taxonomy.name}. ${NOTHING}`, `See it: jsn taxonomy show ${taxonomy.sys_id}`);
  if (!adding) for (const row of matching) assertMutationScope(context, raw(row.sys_scope), 'Contributor row');
  const notes = [...(person.active === false ? [`${person.name} is inactive, so it matches nobody.`] : []), 'Contributors connect content to the taxonomy\'s topics; managers also change the topics.'];
  const base = { action, taxonomy: { sys_id: taxonomy.sys_id, name: taxonomy.name }, criteria: person, notes };
  const names = list => list.map(row => shown(row.contributors));
  if (!yes) return { ...base, dry_run: true, contributors: names(rows) };
  if (adding) await sdk.create(TABLES.contributor, { taxonomy: taxonomy.sys_id, contributors: person.sys_id });
  else for (const row of matching) await sdk.delete(TABLES.contributor, raw(row.sys_id));
  const after = await contributorRows(sdk, taxonomy).catch(error => { throw errAPI(200, `The change was sent but the contributors could not be read back: ${error.message}`); });
  if (after.some(row => raw(row.contributors) === person.sys_id) !== adding) throw errAPI(200, `The change was accepted, but ${person.name} reads back ${adding ? 'missing from' : 'still in'} ${taxonomy.name}'s contributors.`);
  return { ...base, dry_run: false, contributors: names(after), verified: true };
}

// ---- output

const changeLines = changes => Object.entries(changes || {}).map(([field, { from, to }]) => `  ${field}: ${from || 'empty'} -> ${to || 'empty'}`);
export function formatWrite(data) {
  const verb = data.dry_run ? 'Would' : 'Did';
  const head = {
    create: () => `${verb} create taxonomy ${data.taxonomy.name}${data.taxonomy.sys_id ? ` [${data.taxonomy.sys_id}]` : ''}${data.taxonomy.managers ? `, managed by ${data.taxonomy.managers.name}` : ''}.`,
    update: () => `${verb} change taxonomy ${data.taxonomy.name} [${data.taxonomy.sys_id}]:`,
    'add-topic': () => `${verb} add topic ${data.topic.name}${data.topic.sys_id ? ` [${data.topic.sys_id}]` : ''} to ${data.taxonomy.name}, under ${data.topic.parent ? data.topic.parent.name : 'the top level'}, order ${data.topic.order}.`,
    'update-topic': () => `${verb} change topic ${data.topic.path || data.topic.name} [${data.topic.sys_id}]:`,
    connect: () => `${verb} connect ${data.record.name || data.record.sys_id} (${data.record.type}) to ${data.topic.name}.`,
    disconnect: () => `${verb} disconnect ${data.record.name || data.record.sys_id} (${data.record.type}) from ${data.topic.name} (${data.connections.join(', ')}).`,
    'add-contributor': () => `${verb} add ${data.criteria.name} to ${data.taxonomy.name}'s contributors.`,
    'remove-contributor': () => `${verb} remove ${data.criteria.name} from ${data.taxonomy.name}'s contributors.`,
  }[data.action]();
  return [data.dry_run ? head : head.replace(/^Did (\w+)/, (_, word) => `${{ create: 'Created', change: 'Changed', add: 'Added', connect: 'Connected', disconnect: 'Disconnected', remove: 'Removed' }[word] || word}`),
    ...changeLines(data.changes), ...(data.contributors ? [`Contributors${data.dry_run ? ' now' : ''}: ${data.contributors.join(', ') || 'none'}`] : []), ...data.notes,
    ...(data.dry_run ? ['Nothing was written.', ...(data.rerun ? [`Run: ${data.rerun}`] : [])] : ['Read back.'])].join('\n');
}
