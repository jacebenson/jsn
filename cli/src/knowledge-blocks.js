// jsn knowledge blocks, block-create, block-update, block-add, block-remove, block-enable and block-audit. A knowledge
// block (Knowledge Blocks plugin, com.snc.knowledge_blocks) is a kb_knowledge_block row, a class of kb_knowledge, so
// publish, checkout and retire are the article verbs. An article embeds a block as a snippet in its Text whose div id is
// kbblock_<number>_<time>_kbblock; the platform's business rules validate it on save and keep m2m_kb_to_block_history,
// the record of which article versions hold which blocks. block-add and block-remove run one fixed background script that
// asks the checks the Add Blocks button asks and saves the article as the form does; only validated ids reach the script.
import fs from 'node:fs';
import { AppError, CodeAPI, CodeAmbiguous, errNotFound, errUsage, errUsageHint } from './errors.js';
import { articleId, findArticle, findBase, findCategory } from './knowledge-lifecycle.js';

const SYS_ID = /^[0-9a-f]{32}$/;
const NUMBER = /^[A-Z]+\d+$/i;
const NOTHING = 'Nothing was changed.';
const PLUGIN = 'Knowledge Blocks (com.snc.knowledge_blocks)';
const MARK = 'JSN_KB_BLOCK:';
export const BLOCK_LIMIT = 1000;
const LINK_LIMIT = 1000;
const LIVE = ['draft', 'review', 'published'];
const raw = value => String((value && typeof value === 'object' ? value.value : value) ?? '');
const shown = value => String((value && typeof value === 'object' ? value.display_value ?? value.value : value) ?? '');
const malformed = detail => new AppError(CodeAPI, `Malformed knowledge block response: ${detail}. ${NOTHING}`);
const params = (query, fields, limit) => new URLSearchParams({ sysparm_query: query, sysparm_fields: fields.join(','), sysparm_limit: String(limit), sysparm_display_value: 'all' });
const plain = (value, what) => {
  const text = typeof value === 'string' ? value.trim() : '';
  if (!text || /[\^,\p{Cc}]/u.test(text)) throw errUsage(`${what} must be a title, number or sys_id without ^, commas or line breaks. ${NOTHING}`);
  return text;
};

// The table exists only while the plugin is active, so the Table API's "Invalid table" is the plugin's absence.
async function read(sdk, table, query, fields, limit) {
  try { return await sdk.listStrict(table, params(query, fields, limit)); } catch (error) {
    if (error?.status === 400 && /Invalid table (kb_knowledge_block|m2m_kb_to_block_history)\b/.test(error.message || '')) {
      throw errUsageHint(`Knowledge blocks are not active on this instance: ${table} does not exist. ${NOTHING}`, `An admin activates the ${PLUGIN} plugin; it also brings in Knowledge Management Advanced. jsn knowledge bases still reads the bases.`);
    }
    throw error;
  }
}

export function blockId(value, flag = '<block>') {
  const text = typeof value === 'string' ? value.trim() : '';
  if (SYS_ID.test(text)) return text;
  if (NUMBER.test(text)) return text.toUpperCase();
  throw errUsage(`${flag} must be a knowledge block number, such as KBB0010001, or its sys_id. ${NOTHING}`);
}

const BLOCK_FIELDS = ['sys_id', 'number', 'short_description', 'workflow_state', 'version', 'latest', 'active', 'kb_knowledge_base', 'kb_category', 'language', 'valid_to',
  'can_read_user_criteria', 'cannot_read_user_criteria', 'sys_updated_on'];
const list = value => raw(value) ? raw(value).split(',') : [];
function blockOf(row) {
  const names = value => shown(value) ? shown(value).split(/,\s*/) : [];
  return { sys_id: raw(row.sys_id), number: raw(row.number), title: shown(row.short_description), state: raw(row.workflow_state), version: shown(row.version) || null,
    latest: raw(row.latest) === '' ? null : raw(row.latest) === 'true', active: raw(row.active) !== 'false', kb: { sys_id: raw(row.kb_knowledge_base), title: shown(row.kb_knowledge_base) },
    category: raw(row.kb_category) ? shown(row.kb_category) : null, language: raw(row.language) || null, valid_to: raw(row.valid_to) || null,
    can_read: list(row.can_read_user_criteria).map((sys_id, i) => ({ sys_id, name: names(row.can_read_user_criteria)[i] ?? sys_id })),
    cannot_read: list(row.cannot_read_user_criteria).map((sys_id, i) => ({ sys_id, name: names(row.cannot_read_user_criteria)[i] ?? sys_id })), updated: raw(row.sys_updated_on) };
}

// Versions of a block share its number; the latest is the one its buttons act on, as for articles.
export async function findBlock(sdk, id) {
  const bySysId = SYS_ID.test(id);
  const rows = await read(sdk, 'kb_knowledge_block', bySysId ? `sys_id=${id}` : `number=${id}^ORDERBYDESCsys_created_on`, BLOCK_FIELDS, 21);
  if (rows.some(row => !row || typeof row !== 'object' || !SYS_ID.test(raw(row.sys_id)))) throw malformed('a block row has no sys_id');
  if (!rows.length) throw errNotFound('Knowledge block', id);
  const latest = rows.filter(row => raw(row.latest) === 'true');
  const row = rows.length === 1 ? rows[0] : latest.length === 1 ? latest[0] : null;
  if (!row) throw new AppError(CodeAmbiguous, `${id} has ${rows.length > 20 ? 'more than 20' : rows.length} versions and none is marked latest. ${NOTHING}`, `Give the version's sys_id: jsn records list --table kb_knowledge_block --query "number=${id}" --fields sys_id,version,workflow_state,latest`);
  if (bySysId ? raw(row.sys_id) !== id : raw(row.number).toUpperCase() !== id) throw malformed(`asked for ${id}, got ${raw(row.number) || raw(row.sys_id)}`);
  if (!SYS_ID.test(raw(row.kb_knowledge_base))) throw malformed(`${id} names no knowledge base`);
  return blockOf(row);
}

// Embeddings by block number, so every version of a block counts. Article states other than draft, review and published
// are old versions (outdated) or retired articles, which no reader sees.
const LINK_FIELDS = ['sys_id', 'knowledge', 'knowledge.number', 'knowledge.short_description', 'knowledge.kb_knowledge_base', 'knowledge_block', 'knowledge_block.number', 'article_state', 'block_state', 'block_count'];
async function readLinks(sdk, numbers, { current = false } = {}) {
  if (!numbers.length) return [];
  const rows = await read(sdk, 'm2m_kb_to_block_history', `knowledge_block.numberIN${numbers.join(',')}${current ? `^article_stateIN${LIVE.join(',')}` : ''}^ORDERBYknowledge.number`, LINK_FIELDS, LINK_LIMIT + 1);
  if (rows.length > LINK_LIMIT) throw errUsageHint(`These blocks are in more than ${LINK_LIMIT} article versions, so their embeddings cannot all be read.`, 'Name one block: jsn knowledge blocks <number>');
  if (rows.some(row => !row || !SYS_ID.test(raw(row.knowledge)) || !numbers.includes(raw(row['knowledge_block.number'])))) throw malformed('m2m_kb_to_block_history returned a row for another block');
  return rows.map(row => ({ block: raw(row['knowledge_block.number']), block_version: raw(row.knowledge_block), article: { sys_id: raw(row.knowledge), number: raw(row['knowledge.number']), title: shown(row['knowledge.short_description']) },
    article_state: raw(row.article_state), block_state: raw(row.block_state), count: Number(raw(row.block_count)) || 0 }));
}

export async function readBlocks(sdk, { block, kb, state, limit = 50 } = {}) {
  if (block !== undefined) {
    const found = await findBlock(sdk, blockId(block));
    const links = await readLinks(sdk, [found.number]);
    return { block: { ...found, embedded_in: links.filter(l => LIVE.includes(l.article_state)).length }, embeddings: links };
  }
  if (!Number.isInteger(limit) || limit < 1 || limit > BLOCK_LIMIT) throw errUsage(`--limit must be from 1 to ${BLOCK_LIMIT}.`);
  if (state !== undefined && !/^[a-z_]+$/.test(state)) throw errUsage('--state must be a workflow state, such as draft, published or retired.');
  const base = kb === undefined ? null : await findBase(sdk, plain(kb, '--kb'), { any: true });
  const rows = await read(sdk, 'kb_knowledge_block', `latest!=false${base ? `^kb_knowledge_base=${base.sys_id}` : ''}${state ? `^workflow_state=${state}` : ''}^ORDERBYnumber`, BLOCK_FIELDS, limit + 1);
  if (rows.some(row => !row || !SYS_ID.test(raw(row.sys_id)) || (base && raw(row.kb_knowledge_base) !== base.sys_id) || (state && raw(row.workflow_state) !== state))) throw malformed('kb_knowledge_block returned a row outside the filter');
  const blocks = rows.slice(0, limit).map(blockOf);
  const links = await readLinks(sdk, [...new Set(blocks.map(b => b.number))], { current: true });
  return { knowledge_base: base && { sys_id: base.sys_id, title: base.title }, state: state ?? null,
    blocks: blocks.map(b => ({ ...b, embedded_in: new Set(links.filter(l => l.block === b.number && LIVE.includes(l.article_state)).map(l => l.article.number)).size })), has_more: rows.length > limit };
}

const criteriaText = list => list.length ? list.map(c => c.name).join(', ') : 'none';
const blockLine = b => `${b.number}${b.version ? ` v${b.version}` : ''}  ${b.state}  ${b.kb.title}  ${b.title}`;
export function formatBlocks(data) {
  if (data.block) {
    const b = data.block, live = data.embeddings.filter(l => LIVE.includes(l.article_state)), old = data.embeddings.length - live.length;
    return [`${blockLine(b)} [${b.sys_id}]`, `  Category: ${b.category || 'none'}; language: ${b.language || 'none'}; valid to: ${b.valid_to || 'blank'}${b.active ? '' : '; inactive'}`,
      `  Can read: ${criteriaText(b.can_read)}; cannot read: ${criteriaText(b.cannot_read)}`,
      live.length ? `  In ${live.length} current article version(s):` : '  In no current article.',
      ...live.map(l => `    ${l.article.number}  ${l.article_state}  ${l.article.title}${l.count > 1 ? ` (${l.count} times)` : ''}${l.block_state === 'retired' ? ', block retired there' : ''}`),
      ...(old ? [`  And ${old} outdated or retired article version(s), which keep it for history.`] : []),
      '  A reader sees the block only when they meet its criteria and the base\'s; Can contribute on the base overrides both.'].join('\n');
  }
  if (!data.blocks.length) return `No knowledge blocks${data.knowledge_base ? ` in ${data.knowledge_base.title}` : ''}${data.state ? ` in state ${data.state}` : ''}.`;
  return [...data.blocks.map(b => `${blockLine(b)}  in ${b.embedded_in} article(s)`), ...(data.has_more ? ['More blocks exist; raise --limit or narrow with --kb or --state.'] : [])].join('\n');
}

// --can-read and --cannot-read name user criteria by exact name or sys_id, comma-separated; '' clears the field.
async function readCriteria(sdk, value, flag) {
  if (value === undefined) return undefined;
  if (typeof value !== 'string') throw errUsage(`${flag} takes user criteria names or sys_ids, comma-separated. ${NOTHING}`);
  const wanted = value.split(',').map(v => v.trim()).filter(Boolean);
  if (wanted.some(v => /[\^\p{Cc}]/u.test(v))) throw errUsage(`${flag} cannot contain ^ or line breaks. ${NOTHING}`);
  if (wanted.length > 20) throw errUsage(`${flag} takes at most 20 user criteria. ${NOTHING}`);
  const found = [];
  for (const name of wanted) {
    const rows = await sdk.listStrict('user_criteria', params(`${SYS_ID.test(name) ? 'sys_id' : 'name'}=${name}`, ['sys_id', 'name', 'active'], 2));
    if (!rows.length) throw errUsageHint(`No user criteria ${name} was found. ${NOTHING}`, 'jsn usercriteria list shows them.');
    if (rows.length > 1) throw new AppError(CodeAmbiguous, `More than one user criteria is named ${name}. ${NOTHING}`, 'Use its sys_id.');
    if (!SYS_ID.test(raw(rows[0].sys_id)) || (SYS_ID.test(name) ? raw(rows[0].sys_id) !== name : shown(rows[0].name).toLowerCase() !== name.toLowerCase())) throw malformed(`asked for user criteria ${name}, got ${shown(rows[0].name)}`);
    if (raw(rows[0].active) === 'false') throw errUsage(`User criteria ${name} is inactive. ${NOTHING}`);
    found.push({ sys_id: raw(rows[0].sys_id), name: shown(rows[0].name) });
  }
  return found;
}

function readBody(textFile, readFile) {
  if (textFile === undefined) return null;
  if (typeof textFile !== 'string' || !textFile.trim()) throw errUsage(`--text-file needs a path. ${NOTHING}`);
  let text;
  try { text = String(readFile(textFile, 'utf8')); } catch (error) { throw errUsage(`Cannot read --text-file ${textFile}: ${error.code || error.message}. ${NOTHING}`); }
  if (!text.trim()) throw errUsage(`--text-file ${textFile} is empty. ${NOTHING}`);
  return text;
}

function validTo(value) {
  if (value === undefined) return undefined;
  const ok = typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(Date.parse(`${value}T00:00:00Z`)) && new Date(`${value}T00:00:00Z`).toISOString().startsWith(value);
  if (!ok) throw errUsage(`--valid-to must be a date as YYYY-MM-DD. ${NOTHING}`);
  return value;
}

const ids = list => list.map(c => c.sys_id).join(',');
const sameIds = (row, field, list) => list === undefined || [...new Set(raw(row[field]).split(',').filter(Boolean))].sort().join(',') === list.map(c => c.sys_id).sort().join(',');
function refused(error, what, hint) {
  if (error?.status !== 400 && error?.status !== 403) throw error;
  throw new AppError(error.code || CodeAPI, `The instance refused the ${what}: ${error.message}`, hint, error.status, error);
}

// The fields block-create and block-update both write, checked before any request.
async function fieldsFor(sdk, { title, textFile, canRead, cannotRead, validTo: until, readFile }) {
  if (title !== undefined && (typeof title !== 'string' || !title.trim())) throw errUsage(`--title cannot be empty. ${NOTHING}`);
  const text = readBody(textFile, readFile);
  const date = validTo(until);
  const can = await readCriteria(sdk, canRead, '--can-read'), cannot = await readCriteria(sdk, cannotRead, '--cannot-read');
  const write = { ...(title !== undefined ? { short_description: title.trim() } : {}), ...(text !== null ? { text } : {}), ...(date ? { valid_to: date } : {}),
    ...(can ? { can_read_user_criteria: ids(can) } : {}), ...(cannot ? { cannot_read_user_criteria: ids(cannot) } : {}) };
  return { write, text, date, can, cannot };
}

function mismatchesOf(row, sysId, { write, can, cannot, base, cat, state = 'draft' }) {
  if (!row || raw(row.sys_id) !== sysId) return ['the block could not be read back'];
  return [raw(row.sys_class_name) && raw(row.sys_class_name) !== 'kb_knowledge_block' && `class (${raw(row.sys_class_name)})`, base && raw(row.kb_knowledge_base) !== base.sys_id && 'knowledge base',
    cat && raw(row.kb_category) !== cat.sys_id && 'category', write.short_description !== undefined && shown(row.short_description) !== write.short_description && 'title',
    write.text !== undefined && !raw(row.text).trim() && 'text', write.valid_to !== undefined && raw(row.valid_to) !== write.valid_to && 'valid to',
    !sameIds(row, 'can_read_user_criteria', can) && 'Can read', !sameIds(row, 'cannot_read_user_criteria', cannot) && 'Cannot read',
    raw(row.workflow_state) !== state && `state (${raw(row.workflow_state)})`].filter(Boolean);
}
const READ_BACK = ['sys_id', 'number', 'short_description', 'workflow_state', 'version', 'kb_knowledge_base', 'kb_category', 'valid_to', 'text', 'sys_class_name', 'can_read_user_criteria', 'cannot_read_user_criteria'];

// create: one Table API insert into kb_knowledge_block. The platform's before rule aborts a block in a base whose Enable
// blocks is off; jsn refuses that first, from the base it reads.
export async function createBlock(sdk, { kb, title, category, textFile, canRead, cannotRead, validTo: until, yes = false, readFile = fs.readFileSync } = {}) {
  if (typeof title !== 'string' || !title.trim()) throw errUsage(`--title is required. ${NOTHING}`);
  const kbName = plain(kb, '--kb');
  const categoryName = category === undefined ? null : plain(category, '--category');
  const fields = await fieldsFor(sdk, { title, textFile, canRead, cannotRead, validTo: until, readFile });
  await read(sdk, 'kb_knowledge_block', 'ORDERBYsys_id', ['sys_id'], 1);
  const base = await findBase(sdk, kbName);
  if (!base.blocks) throw errUsageHint(`Blocks are off in ${base.title}, so the platform refuses a block there. ${NOTHING}`, `Turn them on: jsn knowledge block-enable ${base.sys_id} --yes`);
  const cat = categoryName ? await findCategory(sdk, categoryName, base) : null;
  const write = { kb_knowledge_base: base.sys_id, ...(cat ? { kb_category: cat.sys_id } : {}), ...fields.write };
  const plan = { knowledge_base: { sys_id: base.sys_id, title: base.title }, category: cat, title: title.trim(), text_length: fields.text?.length ?? 0, valid_to: fields.date ?? null, can_read: fields.can ?? [], cannot_read: fields.cannot ?? [] };
  if (!yes) return { dry_run: true, writes_performed: false, ...plan, write };
  let created;
  try { created = await sdk.create('kb_knowledge_block', write); } catch (error) { refused(error, 'block', `A user who cannot contribute to ${base.title} is refused on insert; jsn usercriteria check <user> --kb ${base.sys_id} says whether one can.`); }
  const sysId = raw(created?.sys_id);
  if (!SYS_ID.test(sysId)) throw new AppError(CodeAPI, 'The insert returned no sys_id, so whether the block was created is unknown.', `Look for it: jsn knowledge blocks --kb ${base.sys_id} --state draft`);
  const row = await sdk.listStrict('kb_knowledge_block', params(`sys_id=${sysId}`, READ_BACK, 1)).then(rows => rows[0], () => null);
  const mismatches = mismatchesOf(row, sysId, { ...fields, base, cat });
  const back = row && raw(row.sys_id) === sysId;
  return { dry_run: false, writes_performed: true, ...plan, block: { sys_id: sysId, number: back ? raw(row.number) : raw(created.number) || null, state: back ? raw(row.workflow_state) : null, version: back ? shown(row.version) || null : null, valid_to: back ? raw(row.valid_to) || null : null },
    verified: !mismatches.length, ...(mismatches.length ? { mismatches } : {}) };
}

// update: one Table API PATCH of a draft block. With versioning on, a published block is edited by checking it out into a
// new draft, as the form requires; with it off, the form edits a published block in place, and so does this.
export async function updateBlock(sdk, { block, title, category, textFile, canRead, cannotRead, validTo: until, yes = false, readFile = fs.readFileSync } = {}) {
  const id = blockId(block);
  const categoryName = category === undefined ? null : plain(category, '--category');
  const fields = await fieldsFor(sdk, { title, textFile, canRead, cannotRead, validTo: until, readFile });
  if (!categoryName && !Object.keys(fields.write).length) throw errUsageHint(`Name something to change. ${NOTHING}`, 'Use --title, --category, --text-file, --valid-to, --can-read or --cannot-read.');
  const found = await findBlock(sdk, id);
  const name = `${found.number}${found.version ? ` version ${found.version}` : ''}`;
  let versioning = null;
  if (found.state === 'published') {
    const [property] = await sdk.listStrict('sys_properties', params('name=glide.knowman.versioning.enabled', ['name', 'value'], 1));
    versioning = raw(property?.value) !== 'false';
  }
  if (found.state !== 'draft' && !(found.state === 'published' && versioning === false)) {
    throw errUsageHint(`${name} is ${found.state.replace('_', ' ')}; block-update edits drafts${versioning === null ? '' : ', and published blocks only when versioning is off'}. ${NOTHING}`,
      found.state === 'published' ? `Check it out into a new draft version first: jsn knowledge checkout ${found.number} --yes` : `jsn knowledge blocks ${found.number} shows it.`);
  }
  const cat = categoryName ? await findCategory(sdk, categoryName, found.kb) : null;
  const write = { ...(cat ? { kb_category: cat.sys_id } : {}), ...fields.write };
  const plan = { block: found, category: cat, title: title?.trim() ?? null, text_length: fields.text?.length ?? null, valid_to: fields.date ?? null, can_read: fields.can ?? null, cannot_read: fields.cannot ?? null };
  if (!yes) return { dry_run: true, writes_performed: false, ...plan, write };
  try { await sdk.update('kb_knowledge_block', found.sys_id, write, { method: 'PATCH' }); } catch (error) { refused(error, 'change', `jsn usercriteria check <user> --kb ${found.kb.sys_id} says whether a user can contribute.`); }
  const [row] = await sdk.listStrict('kb_knowledge_block', params(`sys_id=${found.sys_id}`, READ_BACK, 1));
  const mismatches = mismatchesOf(row, found.sys_id, { ...fields, cat, state: found.state });
  return { dry_run: false, writes_performed: true, ...plan, verified: !mismatches.length, ...(mismatches.length ? { mismatches } : {}) };
}

const changes = d => [d.title !== null && d.title !== undefined && `title "${d.title}"`, d.category && `category ${d.category.full_category}`, d.text_length && `text (${d.text_length} characters)`,
  d.valid_to && `valid to ${d.valid_to}`, d.can_read && `Can read ${criteriaText(d.can_read)}`, d.cannot_read && `Cannot read ${criteriaText(d.cannot_read)}`].filter(Boolean).join(', ');

export function formatBlockWrite(data) {
  if (data.block && data.knowledge_base === undefined) {
    const b = data.block, name = `${b.number}${b.version ? ` v${b.version}` : ''} "${b.title}" [${b.sys_id}]`;
    if (data.dry_run) return [`Preview: would set ${changes(data)} on ${name}. Nothing was changed.`, ...(data.rerun ? [`Rerun with --yes to change it: ${data.rerun}`] : [])].join('\n');
    return data.verified ? `Updated ${name}: ${changes(data)}.` : `Updated ${name}, but ${data.mismatches.join(', ')} did not read back as sent.`;
  }
  const where = `${data.knowledge_base.title}${data.category ? ` / ${data.category.full_category}` : ''}`;
  if (data.dry_run) return [`Preview: would create a draft block "${data.title}" in ${where}${data.text_length ? ` with ${data.text_length} characters of HTML` : ' with no body'}. Nothing was changed.`,
    `Can read: ${criteriaText(data.can_read)}; cannot read: ${criteriaText(data.cannot_read)}${data.valid_to ? `; valid to ${data.valid_to}` : ''}.`, ...(data.rerun ? [`Rerun with --yes to create it: ${data.rerun}`] : [])].join('\n');
  const b = data.block;
  if (!data.verified) return `Created ${b.number || 'a block'} [${b.sys_id}], but ${data.mismatches.join('; ')}${data.mismatches[0] === 'the block could not be read back' ? '' : ' did not read back as sent'}.`;
  return `Created ${b.number} "${data.title}" [${b.sys_id}] in ${where}: ${b.state}, version ${b.version || '?'}, valid to ${b.valid_to || 'blank'}. Publish it before an article can take it: jsn knowledge publish ${b.number}`;
}

// Removing a block takes out its snippet div (nested divs included) and the line break the snippet ends with. ES5: it
// runs in the background script.
const STRIP = `function strip(html, number) {
    var re = new RegExp('<div\\\\b[^>]*\\\\bid\\\\s*=\\\\s*["\\']?kbblock_' + number + '_\\\\d+_kbblock', 'i'), m, n = 0;
    while ((m = re.exec(html)) && n++ < 100) {
      var tag = /<(\\/?)div\\b[^>]*>/gi, t, depth = 0, end = -1;
      tag.lastIndex = m.index;
      while ((t = tag.exec(html))) { depth += t[1] ? -1 : 1; if (depth === 0) { end = tag.lastIndex; break; } }
      if (end < 0) return null;
      html = html.slice(0, m.index) + html.slice(end).replace(/^\\s*<br\\s*\\/?>[ \\t]*/i, '');
    }
    return html;
  }`;

function embedScript(mode, block, article, act) {
  return `(function () {
  var out = { found: false, user: gs.getUserName() };
  ${STRIP}
  var load = function (id) { var r = new GlideRecord('kb_knowledge'); if (!r.get(id)) return null; var c = r.getValue('sys_class_name'); if (c && c != 'kb_knowledge') { var x = new GlideRecord(c); if (x.get(id)) return x; } return r; };
  var a = load('${article}'), b = new GlideRecord('kb_knowledge_block');
  if (a && b.get('${block}')) {
    out.found = true;
    var kbb = new KBBlock(), number = b.getValue('number');
    var count = function (text) { var n = 0, list = text ? JSON.parse(kbb.getKBBlocksFromKBText(text) || '[]') : []; for (var i = 0; i < list.length; i++) if (list[i].number == number) n += list[i].count || 1; return n; };
    var base = a.kb_knowledge_base.getRefRecord();
    out.article = { sys_id: a.getUniqueValue(), number: a.getValue('number'), version: a.isValidField('version') ? a.getDisplayValue('version') : null, state: a.getValue('workflow_state'), table: a.getValue('sys_class_name'), type: a.getValue('article_type'), kb: a.getValue('kb_knowledge_base'), language: a.getValue('language') || '' };
    out.block = { sys_id: b.getUniqueValue(), number: number, state: b.getValue('workflow_state'), active: b.getValue('active') != 'false', kb: b.getValue('kb_knowledge_base'), language: b.getValue('language') || '', current: gs.nil(b.getValue('valid_to')) || new GlideDate().getValue() <= b.getValue('valid_to') };
    out.blocks_on = !!kbb.isKBBlockEnabled();
    out.base_blocks = base.isValidRecord() && String(base.enable_blocks) == 'true';
    out.editable = !!kbb.showAddBlocksButton(out.article.state);
    out.can_write = !!a.canWrite();
    out.before = count(a.getValue('text'));
    out.allowed = out.article.table == 'kb_knowledge' && out.article.type == 'text' && out.blocks_on && out.base_blocks && out.editable && out.can_write
      && ${mode === 'add' ? "out.before == 0 && out.block.state == 'published' && out.block.active && out.block.current && out.block.kb == out.article.kb && out.block.language == out.article.language" : 'out.before > 0'};
    if (out.allowed && ${act ? 'true' : 'false'}) {
      try {
        ${mode === 'add' ? `var snip = JSON.parse(kbb.insertBlockSnippet(b.getUniqueValue()) || '[]');
        if (!snip.length) out.error = 'KBBlock.insertBlockSnippet returned no snippet';
        else { a.setValue('text', (a.getValue('text') || '') + snip[0].blockdetails); out.saved = !!a.update(); }`
    : `var text = strip(a.getValue('text') || '', number);
        if (text === null) out.error = 'the block snippet has no closing div';
        else { a.setValue('text', text); out.saved = !!a.update(); }`}
      } catch (e) { out.error = String(e && e.message ? e.message : e); }
      var after = load('${article}');
      out.after = after ? count(after.getValue('text')) : null;
      var h = new GlideRecord('m2m_kb_to_block_history'); h.addQuery('knowledge', '${article}'); h.addQuery('knowledge_block.number', number); h.setLimit(1); h.query();
      out.history = h.hasNext();
    }
  }
  gs.print('${MARK}' + JSON.stringify(out));
})();`;
}

const unknown = mode => new AppError(CodeAPI, `The knowledge block-${mode} script printed no usable result, so its outcome is unknown: it may have changed the article. Read it with jsn knowledge blocks <block> before running it again.`);

function embedRefusal(mode, out) {
  const a = out.article, b = out.block, name = `${a.number}${a.version ? ` version ${a.version}` : ''}`;
  if (a.table === 'kb_knowledge_block') return `${a.number} is a knowledge block; blocks go into articles, not into other blocks.`;
  if (a.table !== 'kb_knowledge') return `${a.number} was made from an article template (${a.table}); jsn puts blocks only in the Text of Standard articles.`;
  if (a.type !== 'text') return `${a.number} is a ${a.type} article; blocks go only into HTML articles.`;
  if (!out.blocks_on) return 'glide.knowman.blocks.enable is false, so the platform takes no blocks.';
  if (!out.base_blocks) return `Blocks are off in ${name}'s knowledge base. jsn knowledge block-enable ${a.kb} --yes turns them on.`;
  if (!out.editable) return `${name} is ${a.state.replace('_', ' ')}; with versioning on, blocks go into drafts only. jsn knowledge checkout ${a.number} --yes makes one.`;
  if (!out.can_write) return `${out.user} cannot edit ${name}.`;
  if (mode === 'remove') return `${name} does not hold ${b.number}.`;
  if (out.before) return `${name} already holds ${b.number}${out.before > 1 ? ` ${out.before} times` : ''}.`;
  if (b.state !== 'published') return `${b.number} is ${b.state.replace('_', ' ')}; only a published block goes into an article. jsn knowledge publish ${b.number} publishes it.`;
  if (!b.active) return `${b.number} is inactive.`;
  if (!b.current) return `${b.number} is past its Valid to date, so the Add Blocks list leaves it out.`;
  if (b.kb !== a.kb) return `${b.number} is in another knowledge base; an article takes blocks from its own base only.`;
  if (b.language !== a.language) return `${b.number} is in language ${b.language || 'none'} and ${name} in ${a.language || 'none'}; they must match.`;
  return `The platform's checks refused ${b.number} for ${name}.`;
}

export async function embedBlock(sdk, mode, { block, article, yes = false } = {}) {
  const blockKey = blockId(block), articleKey = articleId(article, '--article');
  const found = await findBlock(sdk, blockKey);
  const target = await findArticle(sdk, articleKey);
  const articleSysId = target.sys_id;
  const run = await sdk.runBackgroundScript(embedScript(mode, found.sys_id, articleSysId, yes), 'global', { rollback: yes, finished: /JSN_KB_BLOCK:\{/ });
  const line = String(run?.output ?? '').match(/JSN_KB_BLOCK:(\{[^\r\n]*\})/);
  let out;
  try { out = JSON.parse(line?.[1]); } catch { throw unknown(mode); }
  if (out?.found === false) throw errNotFound('Knowledge article or block', `${target.number} / ${found.number}`);
  if (out?.found !== true || typeof out.allowed !== 'boolean' || out.article?.sys_id !== articleSysId || out.block?.sys_id !== found.sys_id || typeof out.before !== 'number') throw unknown(mode);
  const base = { action: `block-${mode}`, dry_run: !yes, user: out.user, block: { sys_id: found.sys_id, number: found.number, title: found.title }, article: out.article };
  if (!out.allowed) throw errUsageHint(`${embedRefusal(mode, out)} ${NOTHING}`, `The script ran as ${out.user}, the profile's user, and only checked.`);
  if (!yes) return { ...base, writes_performed: false, allowed: true };
  const ok = !out.error && (mode === 'add' ? out.after === 1 && out.history === true : out.after === 0);
  return { ...base, writes_performed: true, allowed: true, ok, saved: out.saved === true, now_holds: out.after, history: out.history, ...(out.error ? { error: out.error } : {}), execution: run?.execution_id ?? null };
}

export function formatEmbed(data) {
  const a = data.article, name = `${a.number}${a.version ? ` v${a.version}` : ''} [${a.sys_id}]`, add = data.action === 'block-add';
  if (data.dry_run) return [`Preview: ${data.user} may ${add ? `add ${data.block.number} to the end of` : `remove ${data.block.number} from`} ${name} (${a.state}). Nothing was changed.`,
    ...(data.rerun ? [`Rerun with --yes: ${data.rerun}`] : [])].join('\n');
  const lines = [data.ok ? `${add ? 'Added' : 'Removed'} ${data.block.number} ${add ? 'to the end of' : 'from'} ${name}.`
    : `block-${add ? 'add' : 'remove'} did not ${add ? 'add' : 'remove'} ${data.block.number}${data.error ? `: ${data.error}` : data.saved ? '' : ': the save was aborted by a business rule'}; the article now holds it ${data.now_holds ?? '?'} time(s).`];
  if (add && data.ok) lines.push('The platform recorded it in m2m_kb_to_block_history; readers see it when they meet the block\'s criteria.');
  if (data.execution) lines.push(`The script ran with a rollback context; jsn eval rollback ${data.execution} previews undoing it.`);
  return lines.join('\n');
}

// enable: one Table API PATCH of the base's Enable blocks. The platform asks for every block in a base to be deleted
// before blocks are turned off there, so that is refused while one exists.
export async function enableBlocks(sdk, { kb, off = false, yes = false } = {}) {
  const kbName = plain(kb, '<kb>');
  await read(sdk, 'kb_knowledge_block', 'ORDERBYsys_id', ['sys_id'], 1);
  const base = await findBase(sdk, kbName, { any: true });
  if (base.blocks === !off) throw errUsage(`Blocks are already ${off ? 'off' : 'on'} in ${base.title}. ${NOTHING}`);
  const [property] = await sdk.listStrict('sys_properties', params('name=glide.knowman.blocks.enable', ['name', 'value'], 1));
  if (!off && raw(property?.value) === 'false') throw errUsageHint(`glide.knowman.blocks.enable is false, so the form keeps Enable blocks read-only and the platform takes no blocks. ${NOTHING}`, 'An admin sets the property to true first.');
  const blocks = off ? await read(sdk, 'kb_knowledge_block', `kb_knowledge_base=${base.sys_id}`, ['sys_id', 'number'], 6) : [];
  if (blocks.length) throw errUsageHint(`${base.title} has ${blocks.length > 5 ? 'more than 5' : blocks.length} block(s), including ${raw(blocks[0].number)}; the platform turns blocks off only in a base with none. ${NOTHING}`, `jsn knowledge blocks --kb ${base.sys_id} lists them.`);
  const plan = { knowledge_base: { sys_id: base.sys_id, title: base.title }, enable_blocks: !off };
  if (!yes) return { dry_run: true, writes_performed: false, ...plan };
  try { await sdk.update('kb_knowledge_base', base.sys_id, { enable_blocks: String(!off) }, { method: 'PATCH' }); } catch (error) { refused(error, 'change', 'Enable blocks needs knowledge_admin, or the base\'s owner or a manager.'); }
  const [row] = await sdk.listStrict('kb_knowledge_base', params(`sys_id=${base.sys_id}`, ['sys_id', 'enable_blocks'], 1));
  const verified = !!row && raw(row.sys_id) === base.sys_id && raw(row.enable_blocks) === String(!off);
  return { dry_run: false, writes_performed: true, ...plan, verified };
}

export function formatEnable(data) {
  const what = `blocks ${data.enable_blocks ? 'on' : 'off'} in ${data.knowledge_base.title} [${data.knowledge_base.sys_id}]`;
  if (data.dry_run) return [`Preview: would turn ${what}. Nothing was changed.`, ...(data.rerun ? [`Rerun with --yes: ${data.rerun}`] : [])].join('\n');
  return data.verified ? `Turned ${what}.` : `Sent the change, but Enable blocks did not read back as ${data.enable_blocks}.`;
}

// audit: counted with the Stats API, then up to --limit rows each. RLQUERY finds blocks no current article holds and
// bases with blocks on and none made. A history row's own block_state follows the block across its versions.
const AUDIT = [
  { check: 'unused', label: 'Published blocks in no article', table: 'kb_knowledge_block', scope: 'kb_knowledge_base',
    query: 'workflow_state=published^RLQUERYm2m_kb_to_block_history.knowledge_block,=0^article_stateINdraft,review,published^ENDRLQUERY', order: 'number', fields: ['sys_id', 'number', 'short_description', 'kb_knowledge_base'],
    row: r => `${raw(r.number)}  ${shown(r.kb_knowledge_base)}  ${shown(r.short_description)}` },
  { check: 'retired_embedded', label: 'Retired blocks still in a current article', table: 'm2m_kb_to_block_history', scope: 'knowledge_block.kb_knowledge_base',
    query: 'block_state=retired^article_stateINdraft,review,published', order: 'knowledge.number', fields: ['sys_id', 'knowledge.number', 'knowledge_block.number', 'article_state'],
    row: r => `${raw(r['knowledge_block.number'])}  in ${raw(r['knowledge.number'])} (${raw(r.article_state)})` },
  { check: 'expired_embedded', label: 'Blocks past Valid to still in a current article', table: 'm2m_kb_to_block_history', scope: 'knowledge_block.kb_knowledge_base',
    query: 'block_state=published^knowledge_block.valid_to<javascript:gs.beginningOfToday()^article_stateINdraft,review,published', order: 'knowledge.number',
    fields: ['sys_id', 'knowledge.number', 'knowledge_block.number', 'knowledge_block.valid_to', 'article_state'], row: r => `${raw(r['knowledge_block.number'])}  valid to ${raw(r['knowledge_block.valid_to'])}  in ${raw(r['knowledge.number'])} (${raw(r.article_state)})` },
  { check: 'empty_bases', label: 'Bases with blocks on and none made', table: 'kb_knowledge_base', scope: 'sys_id',
    query: 'active=true^enable_blocks=true^RLQUERYkb_knowledge_block.kb_knowledge_base,=0^ENDRLQUERY', order: 'title', fields: ['sys_id', 'title'], row: r => `${shown(r.title)} [${raw(r.sys_id)}]` },
];

export async function auditBlocks(sdk, { kb, limit = 10 } = {}) {
  if (!Number.isInteger(limit) || limit < 1 || limit > BLOCK_LIMIT) throw errUsage(`--limit must be from 1 to ${BLOCK_LIMIT}.`);
  const kbName = kb === undefined ? null : plain(kb, '--kb');
  await read(sdk, 'kb_knowledge_block', 'ORDERBYsys_id', ['sys_id'], 1);
  const base = kbName ? await findBase(sdk, kbName, { any: true }) : null;
  const checks = [];
  for (const def of AUDIT) {
    const query = `${base ? `${def.scope}=${base.sys_id}^` : ''}${def.query}`;
    const count = await sdk.aggregateCount(def.table, query, { strict: true });
    const rows = count ? await sdk.listStrict(def.table, params(`${query}^ORDERBY${def.order}`, def.fields, limit)) : [];
    if (rows.some(row => !row || !SYS_ID.test(raw(row.sys_id)))) throw malformed(`${def.table} returned a row with no sys_id`);
    checks.push({ check: def.check, label: def.label, count, has_more: count > rows.length, rows: rows.map(row => ({ sys_id: raw(row.sys_id), line: def.row(row) })) });
  }
  return { knowledge_base: base && { sys_id: base.sys_id, title: base.title }, limit, checks };
}

export function formatBlockAudit(data) {
  return [`Knowledge block audit, ${data.knowledge_base ? data.knowledge_base.title : 'all knowledge bases'}`, ...data.checks.map(c => `  ${c.label}: ${c.count}`),
    ...data.checks.filter(c => c.rows.length).flatMap(c => ['', `${c.label} (showing ${c.rows.length} of ${c.count}):`, ...c.rows.map(r => `  ${r.line}`)]),
    '', 'A retired or expired block drops out of the articles that hold it without a word; a reader sees the rest of the article.'].join('\n');
}

export const blockAuditSummary = data => `Knowledge block audit: ${data.checks.map(c => `${c.count} ${c.check.replaceAll('_', ' ')}`).join(', ')}`;
