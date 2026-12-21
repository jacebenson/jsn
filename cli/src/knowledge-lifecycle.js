// jsn knowledge create, checkout, publish, retire, republish and recall. create is one Table API insert of a draft
// article. The rest have no REST API (sn_km_api only reads), and setting workflow_state through the Table API would skip
// the knowledge base's publish and retire flows, approvals and versioning. So each runs one fixed background script that
// asks the platform's own check, the one the article form's button runs (KBKnowledge.canPublish, KBVersioning.canCheckout
// and the rest), and with --yes calls the Knowledge method that button calls. Only validated sys_ids reach the script.
import fs from 'node:fs';
import { AppError, CodeAPI, CodeAmbiguous, errNotFound, errUsage, errUsageHint } from './errors.js';
import { parseTemplateFields, plain, resolveTemplate, templateForTable, templateMismatches, templateValues } from './knowledge-templates.js';

const SYS_ID = /^[0-9a-f]{32}$/;
const MARK = 'JSN_KB_LIFECYCLE:';
const NOTHING = 'Nothing was changed.';
const raw = value => String((value && typeof value === 'object' ? value.value : value) ?? '');
const shown = value => String((value && typeof value === 'object' ? value.display_value ?? value.value : value) ?? '');
const malformed = detail => new AppError(CodeAPI, `Malformed knowledge response: ${detail}. ${NOTHING}`);
const read = (sdk, table, query, fields, limit) => sdk.listStrict(table, new URLSearchParams({ sysparm_query: query, sysparm_fields: fields, sysparm_limit: String(limit), sysparm_display_value: 'all' }));
const named = (value, what) => {
  const text = typeof value === 'string' ? value.trim() : '';
  if (!text || /[\^\p{Cc}]/u.test(text)) throw errUsage(`${what} must be a title or sys_id without ^ or line breaks. ${NOTHING}`);
  return text;
};

// What each form button checks and calls, from the kb_knowledge UI actions. `from` holds the only states the check can
// pass in, so any other state is refused from the Table API read, before a script runs.
export const LIFECYCLE = {
  checkout: { from: ['published'], versioning: true, method: 'KBVersioning.canCheckout', check: 'new KBVersioning().canCheckout(gr)',
    act: 'var made = new KBVersioning().checkout(gr); out.returned = !!made; if (made) out.made = snap(made);',
    describe: 'Check out a published article into a new draft version',
    detail: 'Check out copies a published article into a new draft version to edit; the published version stays live until that draft is published' },
  publish: { from: ['draft'], process: ['workflow', 'kb_publish_flow'], method: 'KBKnowledge.canPublish',
    check: '!new global.KnowledgeUIAction().checkDuplicateExists(gr.getUniqueValue()) && new global.KBKnowledge().canPublish(gr)',
    act: 'out.returned = new global.KnowledgeUIAction().publish(gr) === true;', done: { published: 'published', review: 'in_review', scheduled_publish: 'scheduled' },
    describe: 'Publish a draft article through its knowledge base\'s publish flow',
    detail: 'Publish runs the knowledge base\'s publish flow or workflow, as the Publish button does; an approval flow leaves the article in review' },
  retire: { from: ['published', 'draft'], process: ['retire_workflow', 'kb_retire_flow'], method: 'KBKnowledge.canRetire',
    check: 'new KBKnowledge().canRetire(gr) && (!out.block || out.allow_retire_block || !out.embedded)',
    act: 'new global.KnowledgeUIAction().retireKnowledgeRecord(gr); out.returned = true;', done: { retired: 'retired', pending_retirement: 'pending_retirement' },
    describe: 'Retire an article through its knowledge base\'s retire flow',
    detail: 'Retire runs the knowledge base\'s retire flow or workflow, as the Retire button does; an approval flow leaves the article pending retirement. A knowledge block retires as its own form\'s Retire does: while an article holds it, only when glide.knowman.allow_retire_block is true, and with no replacement' },
  republish: { from: ['retired'], method: 'KBKnowledge.canRepublish', check: 'new KBKnowledge().canRepublish(gr)',
    act: 'out.returned = !!new KBKnowledge().republish(gr);', done: { published: 'published' },
    describe: 'Republish a retired article',
    detail: 'Republish sets a retired article published again directly, as the Republish button does, with no flow or approval' },
  recall: { from: ['review', 'scheduled_publish'], versioning: true, method: 'KBVersioning.canRecall', check: 'new KBVersioning().canRecall(gr)',
    act: 'new KBVersioning().recall(gr); out.returned = true;', done: { draft: 'draft' },
    describe: 'Recall an article in review or scheduled to publish back to draft',
    detail: 'Recall puts the article back in draft, as the Recall button does, and cancels its publish flow or workflow and its requested approvals' },
};

export function articleId(value, flag = '<article>') {
  const text = typeof value === 'string' ? value.trim() : '';
  if (SYS_ID.test(text)) return text;
  if (/^[A-Z]+\d+$/i.test(text)) return text.toUpperCase();
  throw errUsage(`${flag} must be a knowledge article number, such as KB0010001, or its sys_id. ${NOTHING}`);
}

// Versions of an article share its number; the latest is the one its buttons act on.
export async function findArticle(sdk, id) {
  const bySysId = SYS_ID.test(id);
  const rows = await read(sdk, 'kb_knowledge', bySysId ? `sys_id=${id}` : `number=${id}^ORDERBYDESCsys_created_on`,
    'sys_id,number,short_description,workflow_state,version,latest,kb_knowledge_base,sys_class_name', 21);
  if (rows.some(row => !row || typeof row !== 'object' || !SYS_ID.test(raw(row.sys_id)))) throw malformed('an article row has no sys_id');
  if (!rows.length) throw errNotFound('Knowledge article', id);
  const latest = rows.filter(row => raw(row.latest) === 'true');
  const row = rows.length === 1 ? rows[0] : latest.length === 1 ? latest[0] : null;
  if (!row) throw new AppError(CodeAmbiguous, `${id} has ${rows.length > 20 ? 'more than 20' : rows.length} versions and none is marked latest. ${NOTHING}`, `Give the version's sys_id: jsn records list --table kb_knowledge --query "number=${id}" --fields sys_id,version,workflow_state,latest`);
  if (bySysId ? raw(row.sys_id) !== id : raw(row.number).toUpperCase() !== id) throw malformed(`asked for ${id}, got ${raw(row.number) || raw(row.sys_id)}`);
  if (!SYS_ID.test(raw(row.kb_knowledge_base))) throw malformed(`${id} names no knowledge base`);
  return { sys_id: raw(row.sys_id), number: raw(row.number), title: shown(row.short_description), state: raw(row.workflow_state), version: shown(row.version) || null,
    kb: { sys_id: raw(row.kb_knowledge_base), title: shown(row.kb_knowledge_base) }, table: raw(row.sys_class_name) || 'kb_knowledge' };
}

// ES5, as background scripts run. The record is loaded from its own class, as the form buttons do.
function lifecycleScript(verb, sysId, { act, replacement }) {
  const spec = LIFECYCLE[verb];
  const [workflow, flow] = spec.process || [];
  return `(function () {
  var out = { found: false, user: gs.getUserName() };
  var snap = function (r) { return { sys_id: r.getUniqueValue(), number: r.getValue('number'), version: r.isValidField('version') ? r.getDisplayValue('version') : null, state: r.getValue('workflow_state'), latest: r.isValidField('latest') ? String(r.latest) == 'true' : null }; };
  var load = function (id) { var r = new GlideRecord('kb_knowledge'); if (!r.get(id)) return null; var c = r.getValue('sys_class_name'); if (c && c != 'kb_knowledge') { var x = new GlideRecord(c); if (x.get(id)) return x; } return r; };
  var gr = load('${sysId}');
  if (gr) {
    out.found = true;
    out.before = snap(gr);
    out.versioning = !!new KBCommon().isVersioningEnabled();
    out.block = gr.getValue('sys_class_name') == 'kb_knowledge_block';${verb === 'retire' ? `
    if (out.block) { out.allow_retire_block = gs.getProperty('glide.knowman.allow_retire_block', 'false') == 'true'; out.embedded = !!new KBBlock().hasArticlesById(gr.getUniqueValue()); }` : ''}${verb === 'checkout' ? `
    var co = new GlideRecord('kb_knowledge');
    if (gr.isValidField('article_id')) { co.addQuery('article_id', gr.getValue('article_id')); co.addQuery('sys_id', '!=', gr.getUniqueValue()); co.addQuery('workflow_state', 'NOT IN', 'published,outdated'); co.setLimit(1); co.query(); }
    out.checked_out = gr.isValidField('article_id') && co.next() ? snap(co) : null;` : ''}${verb === 'publish' ? `
    out.duplicates = !!new global.KnowledgeUIAction().checkDuplicateExists(gr.getUniqueValue());` : ''}${spec.process ? `
    var ui = new global.KnowledgeUIAction(), kb = gr.kb_knowledge_base.getRefRecord();
    out.process = String(kb.kb_version) == '2' ? { type: 'direct' } : ui.checkIfWorkflowFieldExists(gr, '${workflow}') ? { type: 'workflow', name: kb.getDisplayValue('${workflow}') }
      : ui.checkIfFlowFieldExists(gr, '${flow}') ? { type: 'flow', name: kb.getDisplayValue('${flow}') } : { type: 'none' };` : ''}${verb === 'recall' ? `
    var wf = new GlideRecord('wf_context'); wf.addActiveQuery(); wf.addQuery('id', gr.getUniqueValue()); wf.setLimit(1); wf.query();
    var fc = new GlideRecord('sys_flow_context'); fc.addQuery('state', 'WAITING'); fc.addQuery('source_record', gr.getUniqueValue()); fc.setLimit(1); fc.query();
    out.waiting = wf.next() ? { type: 'workflow', name: wf.getDisplayValue('workflow') } : fc.next() ? { type: 'flow', name: fc.getValue('name') } : null;
    var ap = new GlideAggregate('sysapproval_approver'); ap.addQuery('document_id', gr.getUniqueValue()); ap.addQuery('state', 'requested'); ap.addAggregate('COUNT'); ap.query();
    out.approvals = ap.next() ? parseInt(ap.getAggregate('COUNT'), 10) : 0;` : ''}${replacement ? `
    out.replacement_enabled = !!new KBCommon().canProvideReplacementArticle();
    var rep = load('${replacement}');
    out.replacement = rep ? snap(rep) : null;
    if (rep) out.replacement.readable = !!new KBKnowledge().canRead(rep);` : ''}
    out.allowed = !!(${spec.check}${replacement ? ' && !out.block && out.replacement_enabled && out.replacement && out.replacement.state == \'published\' && out.replacement.readable' : ''});
    // A version 3 base with no flow or workflow: the platform's method would change nothing, so it is not called.
    if (out.allowed && ${act ? 'true' : 'false'} && !(out.process && out.process.type == 'none')) {
      try { ${replacement ? `out.returned = new KBKnowledge().retireKnowledgeWithReplacementByIds(gr.getUniqueValue(), '${replacement}') === true;` : spec.act} }
      catch (e) { out.error = String(e && e.message ? e.message : e); }
      var after = load('${sysId}');
      out.after = after ? snap(after) : null;
    }
  }
  gs.print('${MARK}' + JSON.stringify(out));
})();`;
}

const snapOk = s => s && SYS_ID.test(s.sys_id) && typeof s.number === 'string' && typeof s.state === 'string' && (s.version === null || typeof s.version === 'string');
const unknown = (verb, detail) => new AppError(CodeAPI, `The knowledge ${verb} script ${detail}, so its outcome is unknown: it may have changed the article. Read it with jsn records list --table kb_knowledge before running it again.`);

function parse(output, verb, article, { act, replacement }) {
  const line = String(output ?? '').match(/JSN_KB_LIFECYCLE:(\{[^\r\n]*\})/);
  if (!line) throw unknown(verb, 'printed no result');
  let out;
  try { out = JSON.parse(line[1]); } catch { throw unknown(verb, 'printed a malformed result'); }
  if (out?.found === false) throw errNotFound('Knowledge article', article.number || article.sys_id);
  const spec = LIFECYCLE[verb];
  const ok = out?.found === true && typeof out.user === 'string' && snapOk(out.before) && out.before.sys_id === article.sys_id && typeof out.allowed === 'boolean' && typeof out.versioning === 'boolean'
    && (!spec.process || ['direct', 'none', 'workflow', 'flow'].includes(out.process?.type))
    && (!replacement || (typeof out.replacement_enabled === 'boolean' && (out.replacement === null || snapOk(out.replacement))))
    && (verb !== 'retire' || !out.block || (typeof out.embedded === 'boolean' && typeof out.allow_retire_block === 'boolean'))
    && (!act || !out.allowed || ((out.after === null || snapOk(out.after)) && (verb !== 'checkout' || out.made === undefined || snapOk(out.made))));
  if (!ok) throw unknown(verb, 'printed a result that does not match the article sent');
  return out;
}

const STATE = { review: 'in review', scheduled_publish: 'scheduled to publish', pending_retirement: 'pending retirement' };
const stateOf = state => STATE[state] || state;
const list = states => states.map(s => s.replace('_', ' ')).join(' or ');
// The platform's checks return only true or false, so the reason is the first precondition the facts show failing.
function refusal(verb, article, out, replacement) {
  const spec = LIFECYCLE[verb], name = `${article.number}${out?.before?.version ? ` version ${out.before.version}` : ''}`;
  const state = out?.before?.state ?? article.state;
  if (!spec.from.includes(state)) return `${name} is ${state.replace('_', ' ')}; ${verb} needs it ${list(spec.from)}.`;
  if (!out) return null;
  if (spec.versioning && !out.versioning) return `${verb} needs article versioning, which is off on this instance (glide.knowman.versioning.enabled).`;
  if (verb === 'retire' && out.block && replacement) return `${name} is a knowledge block; the block form's Retire takes no replacement article.`;
  if (verb === 'retire' && out.block && out.embedded && !out.allow_retire_block) return `${name} is a knowledge block that articles hold, and glide.knowman.allow_retire_block is not true, so its form refuses to retire it. jsn knowledge blocks ${article.number} lists the articles.`;
  if (out.checked_out) return `${name} is already checked out: version ${out.checked_out.version || '?'} [${out.checked_out.sys_id}] is ${out.checked_out.state.replace('_', ' ')}.`;
  if (out.duplicates) return `${name} has duplicate articles waiting to be merged (kb_merge_article_source), so the form offers Manage duplicates instead of Publish.`;
  if (out.before.latest === false) return `${name} is not the latest version of the article.`;
  if (replacement) {
    if (!out.replacement_enabled) return 'glide.knowman.enable_article_replacement_on_retire is not true, so the platform takes no replacement article.';
    if (!out.replacement) return `The replacement article ${replacement} was not found.`;
    if (out.replacement.sys_id === out.before.sys_id) return 'An article cannot replace itself.';
    if (out.replacement.state !== 'published') return `The replacement ${out.replacement.number} is ${out.replacement.state.replace('_', ' ')}; it must be published.`;
    if (!out.replacement.readable) return `${out.user} cannot read the replacement ${out.replacement.number}.`;
  }
  return `${spec.method} returned false for ${out.user}. It lets the knowledge base's owner and knowledge admins through, and, depending on the action, its managers, the article's ownership group, and its author or reviser if they can contribute; jsn usercriteria check ${out.user} --article ${article.number} shows whether ${out.user} can contribute.`;
}

const STATUS_OK = new Set(['published', 'in_review', 'scheduled', 'retired', 'pending_retirement', 'draft', 'checked_out']);
function outcome(verb, out) {
  if (verb === 'checkout') return out.made && out.made.sys_id !== out.before.sys_id && out.made.state === 'draft' ? 'checked_out' : 'unchanged';
  const status = out.after && out.after.state !== out.before.state ? LIFECYCLE[verb].done[out.after.state] : undefined;
  return status || 'unchanged';
}

export async function runLifecycle(sdk, verb, { article: input, replacement: replacementInput, yes = false } = {}) {
  const spec = LIFECYCLE[verb];
  if (!spec) throw errUsage(`Unknown knowledge action: ${verb}.`);
  const id = articleId(input);
  const replacementId = replacementInput === undefined ? undefined : articleId(replacementInput, '--replacement');
  const article = await findArticle(sdk, id);
  const early = refusal(verb, article, null);
  if (early) throw errUsageHint(`${early} ${NOTHING}`, `jsn knowledge ${Object.keys(LIFECYCLE).find(v => LIFECYCLE[v].from.includes(article.state)) || 'show'} ${article.number} may apply instead.`);
  const replacement = replacementId === undefined ? null : await findArticle(sdk, replacementId);
  if (replacement?.sys_id === article.sys_id) throw errUsage(`An article cannot replace itself. ${NOTHING}`);
  const options = { act: yes, replacement: replacement?.sys_id };
  // The preview records no rollback context: it only runs the check.
  const run = await sdk.runBackgroundScript(lifecycleScript(verb, article.sys_id, options), 'global', { rollback: yes, finished: /JSN_KB_LIFECYCLE:\{/ });
  const out = parse(run?.output, verb, article, options);
  const base = { action: verb, dry_run: !yes, user: out.user, article: { ...article, version: out.before.version ?? article.version, state: out.before.state },
    ...(spec.process ? { process: out.process } : {}), ...(verb === 'recall' ? { waiting: out.waiting ?? null, approvals: out.approvals ?? 0 } : {}),
    ...(replacement ? { replacement: { sys_id: replacement.sys_id, number: replacement.number, title: replacement.title } } : {}) };
  if (!out.allowed) throw errUsageHint(`${refusal(verb, article, out, replacementId)} ${NOTHING}`, `The script ran as ${out.user}, the profile's user, and only checked.`);
  if (spec.process && out.process.type === 'none') throw errUsageHint(`${article.kb.title} has no ${verb} flow or workflow, so the platform's ${verb} would leave ${article.number} as it is. ${NOTHING}`, `jsn knowledge bases ${article.kb.sys_id} shows its process.`);
  if (!yes) return { ...base, writes_performed: false, allowed: true };
  const status = out.error ? 'failed' : outcome(verb, out);
  // The platform's method ran, so the article may have changed even when its state did not.
  return { ...base, writes_performed: true, allowed: true, status, ok: STATUS_OK.has(status),
    after: out.after, ...(verb === 'checkout' ? { new_version: out.made ?? null } : {}), ...(out.error ? { error: out.error } : {}), execution: run?.execution_id ?? null };
}

const label = a => `${a.number}${a.version ? ` v${a.version}` : ''} "${a.title}" [${a.sys_id}]`;
const proc = p => !p ? '' : p.type === 'direct' ? 'the base is version 2, so the platform sets the state directly' : `${p.type} ${p.name || '(unnamed)'}`;
const RESULT = {
  published: 'is published', in_review: 'is in review: the publish flow is waiting for approval', scheduled: 'is scheduled to publish',
  retired: 'is retired', pending_retirement: 'is pending retirement: the retire flow is waiting for approval', draft: 'is back in draft', checked_out: 'is checked out',
};

export function formatLifecycle(data) {
  const a = data.article, lines = [];
  if (data.dry_run) {
    lines.push(`Preview: ${data.user} may ${data.action === 'checkout' ? 'check out' : data.action} ${label(a)} (${a.state.replace('_', ' ')}) in ${a.kb.title}. Nothing was changed.`);
    if (data.process) lines.push(`It would run ${proc(data.process)}.`);
    if (data.action === 'recall') lines.push(data.waiting ? `It would cancel ${data.waiting.type} ${data.waiting.name} and ${data.approvals} requested approval(s).` : `No running publish flow or workflow was found; ${data.approvals} requested approval(s).`);
    if (data.replacement) lines.push(`${data.replacement.number} would be named as its replacement.`);
    lines.push(LIFECYCLE[data.action].detail + '.');
    if (data.rerun) lines.push(`Rerun with --yes to ${data.action}: ${data.rerun}`);
    return lines.join('\n');
  }
  const now = data.new_version || data.after;
  const head = data.status === 'failed' ? `${data.action} failed on ${label(a)}: ${data.error}`
    : data.status === 'unchanged' ? `${data.action} did not change ${label(a)}: it is still ${stateOf(data.after?.state || a.state)}`
      : `${a.number} ${RESULT[data.status]}`;
  lines.push(head + '.');
  if (now) lines.push(`Now: ${now.number} version ${now.version || '?'} [${now.sys_id}] is ${stateOf(now.state)}${data.new_version ? `; ${a.number} version ${a.version || '?'} stays ${a.state}` : ''}${data.replacement ? `, replaced by ${data.replacement.number}` : ''}.`);
  if (data.process) lines.push(`Ran ${proc(data.process)} as ${data.user}.`);
  if (data.execution) lines.push(`The script ran with a rollback context; jsn eval rollback ${data.execution} previews undoing it.`);
  return lines.join('\n');
}

// create: a draft article through the Table API. The platform sets the rest on insert: workflow_state draft, the first
// version, and valid_to from the base's Article validity (its dictionary default reads the base given in the insert).
export async function findBase(sdk, kb, { any = false } = {}) {
  const rows = await read(sdk, 'kb_knowledge_base', `${SYS_ID.test(kb) ? 'sys_id' : 'title'}=${kb}`, 'sys_id,title,active,kb_version,article_validity,enable_blocks', 2);
  if (!rows.length) throw errNotFound('Knowledge base', kb);
  if (rows.length > 1) throw new AppError(CodeAmbiguous, `More than one knowledge base is titled ${kb}. ${NOTHING}`, 'Use its sys_id: jsn knowledge bases');
  const [row] = rows;
  if (!row || !SYS_ID.test(raw(row.sys_id)) || (SYS_ID.test(kb) ? raw(row.sys_id) !== kb : shown(row.title).toLowerCase() !== kb.toLowerCase())) throw malformed(`asked for knowledge base ${kb}, got ${shown(row?.title)}`);
  const base = { sys_id: raw(row.sys_id), title: shown(row.title), active: raw(row.active) === 'true', kb_version: raw(row.kb_version), article_validity_days: /^\d+$/.test(raw(row.article_validity)) ? Number(raw(row.article_validity)) : null, blocks: raw(row.enable_blocks) === 'true' };
  if (any) return base;
  if (!base.active) throw errUsage(`${base.title} is inactive. ${NOTHING}`);
  if (base.kb_version !== '3') throw errUsage(`${base.title} is a version ${base.kb_version || '?'} knowledge base; create writes to version 3 bases only. ${NOTHING}`);
  return base;
}

const CATEGORY_FIELDS = 'sys_id,label,full_category,parent_table,parent_id,active';
const DEPTH = 10;
// A category hangs under its base through parent_id, so each candidate is walked up to the base it belongs to.
export async function findCategory(sdk, category, base) {
  const rows = await read(sdk, 'kb_category', `${SYS_ID.test(category) ? 'sys_id' : category.includes(' / ') ? 'full_category' : 'label'}=${category}^active=true`, CATEGORY_FIELDS, 21);
  if (rows.some(row => !row || !SYS_ID.test(raw(row.sys_id)))) throw malformed('a category row has no sys_id');
  const under = [];
  for (const row of rows.slice(0, 20)) {
    let node = row;
    for (let depth = 0; depth < DEPTH && raw(node.parent_table) === 'kb_category'; depth++) {
      const [parent] = await read(sdk, 'kb_category', `sys_id=${raw(node.parent_id)}`, CATEGORY_FIELDS, 1);
      if (!parent || raw(parent.sys_id) !== raw(node.parent_id)) throw malformed(`category ${shown(row.full_category)} has a parent that could not be read`);
      node = parent;
    }
    if (raw(node.parent_table) === 'kb_knowledge_base' && raw(node.parent_id) === base.sys_id) under.push(row);
  }
  if (rows.length > 20) throw new AppError(CodeAmbiguous, `More than 20 categories are named ${category}. ${NOTHING}`, 'Give its full path, such as IT / Email, or its sys_id.');
  if (!under.length) throw errUsageHint(`No active category ${category} is in ${base.title}. ${NOTHING}`, `List its categories: jsn records list --table kb_category --query "parent_id=${base.sys_id}" --fields label,full_category`);
  if (under.length > 1) throw new AppError(CodeAmbiguous, `More than one category in ${base.title} is named ${category}. ${NOTHING}`, `Give its full path, such as ${shown(under[0].full_category)}, or its sys_id.`);
  return { sys_id: raw(under[0].sys_id), label: shown(under[0].label), full_category: shown(under[0].full_category) };
}

function readBody(textFile, readFile) {
  if (textFile === undefined) return null;
  if (typeof textFile !== 'string' || !textFile.trim()) throw errUsage(`--text-file needs a path. ${NOTHING}`);
  let text;
  try { text = String(readFile(textFile, 'utf8')); } catch (error) { throw errUsage(`Cannot read --text-file ${textFile}: ${error.code || error.message}. ${NOTHING}`); }
  if (!text.trim()) throw errUsage(`--text-file ${textFile} is empty. ${NOTHING}`);
  return text;
}

export async function createArticle(sdk, { kb, category, title, textFile, template, field, yes = false, readFile = fs.readFileSync } = {}) {
  if (typeof title !== 'string' || !title.trim()) throw errUsage(`--title is required. ${NOTHING}`);
  const kbName = named(kb, '--kb');
  const categoryName = category === undefined ? null : named(category, '--category');
  if (template !== undefined && textFile !== undefined) throw errUsageHint(`--text-file fills the Standard template's Text field; a template's own fields hold the body. ${NOTHING}`, 'Set them with --field <column>=@file; jsn knowledge templates lists each template\'s columns.');
  if (template !== undefined) plain(template, '--template');
  const values = parseTemplateFields(field, template ?? null);
  const text = readBody(textFile, readFile);
  const base = await findBase(sdk, kbName);
  const cat = categoryName ? await findCategory(sdk, categoryName, base) : null;
  const tpl = template === undefined ? null : await resolveTemplate(sdk, template, base);
  const fields = tpl ? templateValues(tpl, values) : null;
  const table = tpl ? tpl.table : 'kb_knowledge';
  const write = { kb_knowledge_base: base.sys_id, short_description: title.trim(), ...(cat ? { kb_category: cat.sys_id } : {}), ...(text !== null ? { text } : {}), ...values };
  const plan = { knowledge_base: { sys_id: base.sys_id, title: base.title, article_validity_days: base.article_validity_days }, category: cat, title: title.trim(), text_length: text?.length ?? 0,
    ...(tpl ? { template: { sys_id: tpl.sys_id, name: tpl.name, table }, template_fields: fields } : {}) };
  if (!yes) return { dry_run: true, writes_performed: false, ...plan, write };
  let created;
  try { created = await sdk.create(table, write); } catch (error) {
    if (error?.status !== 400 && error?.status !== 403) throw error;
    throw new AppError(error.code || CodeAPI, `The instance refused the article: ${error.message}`, `A user who cannot contribute to ${base.title} is refused on insert; jsn usercriteria check <user> --kb ${base.sys_id} says whether one can.`, error.status, error);
  }
  const sysId = raw(created?.sys_id);
  if (!SYS_ID.test(sysId)) throw new AppError(CodeAPI, 'The insert returned no sys_id, so whether the article was created is unknown.', `Look for it: jsn records list --table kb_knowledge --query "short_description=${title.trim()}"`);
  const [row] = await read(sdk, table, `sys_id=${sysId}`, ['sys_id,number,short_description,workflow_state,version,kb_knowledge_base,kb_category,valid_to,sys_class_name', ...Object.keys(values)].join(','), 1);
  const article = row && raw(row.sys_id) === sysId ? { sys_id: sysId, number: raw(row.number), title: shown(row.short_description), state: raw(row.workflow_state), version: shown(row.version) || null, valid_to: raw(row.valid_to) || null } : null;
  const mismatches = !article ? ['the article could not be read back'] : [
    raw(row.kb_knowledge_base) !== base.sys_id && 'knowledge base', raw(row.kb_category) !== (cat?.sys_id ?? '') && 'category',
    article.title !== title.trim() && 'title', article.state !== 'draft' && `state (${article.state})`, tpl && raw(row.sys_class_name) !== table && `table (${raw(row.sys_class_name)})`,
    ...(tpl ? templateMismatches(tpl, values, row) : [])].filter(Boolean);
  return { dry_run: false, writes_performed: true, ...plan, article, verified: !mismatches.length, ...(mismatches.length ? { mismatches } : {}) };
}

export function formatCreate(data) {
  const where = `${data.knowledge_base.title}${data.category ? ` / ${data.category.full_category}` : ''}`;
  const validity = data.knowledge_base.article_validity_days ? `${data.knowledge_base.article_validity_days} days from today, from the base's Article validity` : '2100-01-01, as the base\'s Article validity is blank';
  const body = data.template ? `article "${data.title}" in ${where} from the ${data.template.name} template (table ${data.template.table}); ${data.template_fields.map(f => `${f.label} ${f.length === null ? 'not set' : `${f.length} characters`}`).join(', ') || 'the template has no fields'}`
    : `article "${data.title}" in ${where}${data.text_length ? ` with ${data.text_length} characters of HTML` : ' with no body'}`;
  if (data.dry_run) {
    return [`Preview: would create a draft ${body}. Nothing was changed.`,
      `The instance sets its number, first version and Valid to (${validity}).`, ...(data.rerun ? [`Rerun with --yes to create it: ${data.rerun}`] : [])].join('\n');
  }
  const a = data.article;
  if (!data.verified) return `Created ${a ? `${a.number} [${a.sys_id}]` : 'an article'}, but ${data.mismatches.join(', ')} did not read back as sent.`;
  return `Created ${a.number} "${a.title}" [${a.sys_id}] in ${where}${data.template ? ` from the ${data.template.name} template` : ''}: ${a.state}, version ${a.version || '?'}, valid to ${a.valid_to || 'blank'}.`;
}

// update: one Table API PATCH of a draft, on the article's own table, so a template article's fields are columns of
// the same row. A published article is edited by checking it out into a new draft first, as the form requires with
// versioning on; update refuses every state but draft rather than edit a live version in place.
export async function updateArticle(sdk, { article: input, title, category, textFile, field, yes = false, readFile = fs.readFileSync } = {}) {
  const id = articleId(input);
  if (title !== undefined && (typeof title !== 'string' || !title.trim())) throw errUsage(`--title cannot be empty. ${NOTHING}`);
  const categoryName = category === undefined ? null : named(category, '--category');
  const values = parseTemplateFields(field, undefined);
  const text = readBody(textFile, readFile);
  if (title === undefined && !categoryName && text === null && !Object.keys(values).length) throw errUsageHint(`Name something to change. ${NOTHING}`, 'Use --title, --category, --text-file (Standard articles) or --field <column>=<value> (template articles).');
  const found = await findArticle(sdk, id);
  if (found.state !== 'draft') throw errUsageHint(`${found.number}${found.version ? ` version ${found.version}` : ''} is ${found.state.replace('_', ' ')}; update edits drafts only. ${NOTHING}`, found.state === 'published' ? `Check it out into a new draft first: jsn knowledge checkout ${found.number}` : `jsn knowledge recall ${found.number} puts an article in review back to draft.`);
  const table = found.table;
  if (table === 'kb_knowledge_block') throw errUsage(`${found.number} is a knowledge block, not an article. ${NOTHING}`);
  if (table === 'kb_knowledge' && Object.keys(values).length) throw errUsageHint(`${found.number} uses the Standard template, which has no template fields. ${NOTHING}`, 'Its body is the Text field: use --text-file.');
  const tpl = table === 'kb_knowledge' ? null : await templateForTable(sdk, table);
  if (tpl && text !== null) throw errUsageHint(`${found.number} was made from the ${tpl.name} template, so its body is in the template's fields, not Text. ${NOTHING}`, `Set them with --field: ${tpl.fields.filter(f => f.active).map(f => f.column).join(', ')}`);
  const fields = tpl ? templateValues(tpl, values, { update: true }).filter(f => f.length !== null) : null;
  const cat = categoryName ? await findCategory(sdk, categoryName, found.kb) : null;
  const write = { ...(title !== undefined ? { short_description: title.trim() } : {}), ...(cat ? { kb_category: cat.sys_id } : {}), ...(text !== null ? { text } : {}), ...values };
  const plan = { article: found, table, ...(tpl ? { template: { sys_id: tpl.sys_id, name: tpl.name, table }, template_fields: fields } : {}), category: cat, title: title?.trim() ?? null, text_length: text?.length ?? null };
  if (!yes) return { dry_run: true, writes_performed: false, ...plan, write };
  try { await sdk.update(table, found.sys_id, write, { method: 'PATCH' }); } catch (error) {
    if (error?.status !== 400 && error?.status !== 403) throw error;
    throw new AppError(error.code || CodeAPI, `The instance refused the change: ${error.message}`, `jsn usercriteria check <user> --article ${found.number} says whether a user can contribute.`, error.status, error);
  }
  const [row] = await read(sdk, table, `sys_id=${found.sys_id}`, ['sys_id,number,short_description,workflow_state,version,kb_category,text', ...Object.keys(values)].join(','), 1);
  const mismatches = !row || raw(row.sys_id) !== found.sys_id ? ['the article could not be read back'] : [
    title !== undefined && shown(row.short_description) !== title.trim() && 'title', cat && raw(row.kb_category) !== cat.sys_id && 'category',
    raw(row.workflow_state) !== 'draft' && `state (${raw(row.workflow_state)})`, text !== null && !raw(row.text).trim() && 'Text', ...(tpl ? templateMismatches(tpl, values, row) : [])].filter(Boolean);
  return { dry_run: false, writes_performed: true, ...plan, verified: !mismatches.length, ...(mismatches.length ? { mismatches } : {}) };
}

export function formatUpdate(data) {
  const a = data.article, name = `${a.number}${a.version ? ` v${a.version}` : ''} "${a.title}" [${a.sys_id}]`;
  const changes = [data.title !== null && `title "${data.title}"`, data.category && `category ${data.category.full_category}`, data.text_length !== null && `Text (${data.text_length} characters)`,
    ...(data.template_fields || []).map(f => `${f.label} (${f.length} characters)`)].filter(Boolean).join(', ');
  if (data.dry_run) return [`Preview: would set ${changes} on ${name}${data.template ? `, made from the ${data.template.name} template` : ''}. Nothing was changed.`, ...(data.rerun ? [`Rerun with --yes to change it: ${data.rerun}`] : [])].join('\n');
  return data.verified ? `Updated ${name}: ${changes}.` : `Updated ${name}, but ${data.mismatches.join(', ')} did not read back as sent.`;
}
