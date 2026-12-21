// Virtual Agent topics, read-only: how each topic is discovered (LLM, NLU or keyword), whether it is published or has
// unpublished changes, what one topic's flow does, and an audit for what breaks discovery or a flow.
//
// A topic has two records. sys_cb_topic is the design Assistant Designer edits: its `graph` JSON holds goals, nodes, edges
// and variables. Publishing compiles it into sys_cs_topic (cb_topic_id holds the design's sys_id), which the runtime reads,
// and keeps the published design in sys_cb_design_topic (compiled_topic). Assistant Designer's Status is Draft, Modified or
// Published: a compiled topic that is not published is a draft, and a design saved after the compiled topic's
// last_published_on has unpublished changes. A read ACL hides system-category designs from admin, so their flow is read
// from the published design. LLM discovery matches a topic on its description alone (ServiceNow's docs); NLU discovery
// uses the topic's intent and model, keyword discovery its key phrases; topic blocks are never discovered. A node calls a
// topic block by its compiled topic's sys_id, a subflow by sys_hub_flow_base and an action by sys_hub_action_type_base.
// `update` changes only Active, Discoverable and Visible on the compiled topic, which the Asset library's toggles write (per
// ServiceNow's docs). Creating, copying, publishing and editing a flow have no documented API, and the design takes writes
// only from the maint role, so nothing here does them.
import { AppError, CodeAmbiguous, CodeAPI, errNotFoundHint, errUsage, errUsageHint } from './errors.js';
import { assertSafeExactMatch } from './helpers.js';
import { isSysId } from './resolve-record.js';

const MAX = 1000;
const CHUNK = 50;
const raw = value => String(value && typeof value === 'object' ? value.value ?? '' : value ?? '');
const isOn = value => ['true', '1'].includes(raw(value));
const words = text => text.trim().split(/\s+/).filter(Boolean).length;
const TOPIC_FIELDS = 'sys_id,name,title,type,model_type,active,published,last_published_on,discoverable,visible,library,cb_topic_id,nlu_intent,nlu_model,key_phrases,description,sys_updated_on';
const MODELS = ['llm', 'nlu_keyword'];
const UNKNOWN = ': a platform API jsn does not know, or a plugin that is not installed';
// Classes a topic script may name that are platform APIs, not script includes.
const PLATFORM = /^(Glide\w*|JSON|Math|Date|Object|Array|String|Number|Boolean|RegExp|\w*Error|Map|Set|WeakMap|WeakSet|Promise|Symbol|Reflect|Proxy|Intl|Packages|Class|XMLDocument2?|SNC|SNC\.\w+|sn_(cs|sc|ws|fd|dt|impex|auth|uc|notification)\.\w+)$/;

function checkMinWords(minWords) {
  if (!Number.isSafeInteger(minWords) || minWords < 1 || minWords > 200) throw errUsage('--min-words must be an integer from 1 to 200.');
}
function bounds(limit, offset) {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200) throw errUsage('--limit must be an integer from 1 to 200.');
  if (!Number.isSafeInteger(offset) || offset < 0) throw errUsage('--offset must be a nonnegative integer.');
}

async function read(sdk, table, query, fields, limit, offset = 0) {
  const params = new URLSearchParams({ sysparm_query: query, sysparm_fields: fields, sysparm_limit: String(limit), sysparm_offset: String(offset), sysparm_display_value: 'false', sysparm_exclude_reference_link: 'true' });
  const rows = await sdk.listStrict(table, params);
  if (rows.some(row => !row || typeof row !== 'object' || Array.isArray(row))) throw new AppError(CodeAPI, `${table} returned malformed rows.`);
  return rows;
}
// sys_cs_topic is where every command starts: a 400, 403 or 404 there means Virtual Agent is absent or hidden, never no topics.
async function readTopics(sdk, ...args) {
  try { return await read(sdk, 'sys_cs_topic', ...args); }
  catch (error) {
    if (![400, 403, 404].includes(error?.status)) throw error;
    throw new AppError(CodeAPI, `sys_cs_topic could not be read (HTTP ${error.status}).`, 'Virtual Agent may not be installed, or this account lacks virtual_agent_admin or admin.', error.status, error);
  }
}
// Rows whose `field` is one of `ids`, read in chunks; a row outside them is the instance misreporting.
async function byIds(sdk, table, field, ids, fields) {
  const out = [];
  for (let n = 0; n < ids.length; n += CHUNK) {
    const part = ids.slice(n, n + CHUNK);
    const rows = await read(sdk, table, `${field}IN${part.join(',')}`, [...new Set([field, ...fields.split(',')])].join(','), MAX + 1);
    if (rows.some(row => !part.includes(raw(row[field])))) throw new AppError(CodeAPI, `${table} returned a row outside the ${field} values asked for.`);
    if (rows.length > MAX) throw new AppError(CodeAPI, `${table} returned more than ${MAX} rows for ${part.length} ${field} values, so the result would be incomplete.`);
    out.push(...rows);
  }
  return out;
}

function discovery(row) {
  if (isOn(row.library)) return 'none';
  if (raw(row.model_type) === 'llm') return 'llm';
  if (raw(row.nlu_intent) || raw(row.nlu_model)) return 'nlu';
  return raw(row.key_phrases).trim() ? 'keyword' : 'none';
}
function status(row, design) {
  if (!isOn(row.published) || !raw(row.last_published_on)) return 'draft';
  return design && raw(design.sys_updated_on) > raw(row.last_published_on) ? 'modified' : 'published';
}
const topicView = (row, design) => ({ sys_id: raw(row.sys_id), name: raw(row.name), title: raw(row.title), type: raw(row.type), model: raw(row.model_type) || null, discovery: discovery(row),
  active: isOn(row.active), discoverable: isOn(row.discoverable), visible: isOn(row.visible), block: isOn(row.library), status: status(row, design), last_published_on: raw(row.last_published_on) || null,
  design_id: raw(row.cb_topic_id) || null, design_updated_on: design ? raw(design.sys_updated_on) : null, design_readable: !!design, description: raw(row.description) });

// What LLM discovery reads: an active, discoverable LLM topic that is not a block needs a description of some length.
function descriptionProblem(topic, minWords) {
  if (topic.discovery !== 'llm' || !topic.active || !topic.discoverable || topic.block) return null;
  if (!topic.description.trim()) return 'It has no description, which is all LLM discovery matches a topic on.';
  const n = words(topic.description);
  return n < minWords ? `Its description has ${n} word${n === 1 ? '' : 's'} (fewer than ${minWords}); LLM discovery matches on the description alone, and ServiceNow's guidelines ask for the topic's purpose and the requests it covers.` : null;
}

// ---- graph

function parseGraph(text, where) {
  try { const graph = JSON.parse(text); if (graph && typeof graph === 'object' && graph.goals && typeof graph.goals === 'object') return graph; }
  catch { /* reported below */ }
  throw new AppError(CodeAPI, `${where} graph is not the topic JSON Assistant Designer writes.`);
}
// Every script in a node: a {mode: 'script', value} input, or a string under a key naming a script or function.
function scriptsOf(node) {
  const found = [];
  const walk = (value, path, key) => {
    if (typeof value === 'string') { if (/script$|Function$/i.test(key) && value.trim()) found.push({ path: path.join('.'), text: value }); return; }
    if (Array.isArray(value)) return value.forEach((item, n) => walk(item, [...path, n], key));
    if (!value || typeof value !== 'object') return;
    if (value.mode === 'script' && typeof value.value === 'string') { if (value.value.trim()) found.push({ path: path.join('.'), text: value.value }); return; }
    for (const [k, item] of Object.entries(value)) if (k !== 'cardMetadata') walk(item, [...path, k], k);
  };
  walk(node, [], '');
  // A dynamic flow action builds its inputs in a script held as a plain string.
  if (node.stepType === 'DynamicFlowAction' && typeof node.inputs === 'string' && node.inputs.trim()) found.push({ path: 'inputs', text: node.inputs });
  return found;
}
const dynamicId = value => JSON.stringify(value ?? '').match(/[0-9a-f]{32}/)?.[0] ?? null;
function callsOf(node) {
  const type = node.stepType;
  if (['ReusableTopic', 'Component', 'CustomControl'].includes(type)) {
    if (node.reusableTopicId) return [{ kind: 'topic_block', id: String(node.reusableTopicId), label: String(node.reusableTopicChoice || '') }];
    return node.useTemplateTopic || node.dynamicTopicBlockName ? [{ kind: 'dynamic_topic_block', id: null, label: '' }] : [];
  }
  if (type === 'FlowAction') {
    const subflow = node.invocationType === 'subflow';
    const id = subflow ? node.subflowDefinition?.id || node.subflowSpokeSubflow : node.actionDefinition?.id || node.actionSpokeAction;
    return id ? [{ kind: subflow ? 'subflow' : 'action', id: String(id), label: String((subflow ? node.subflowDefinition : node.actionDefinition)?.label || '') }] : [];
  }
  if (type === 'DynamicFlowAction') return [{ kind: /subflow/i.test(JSON.stringify(node.actionOrSubFlowType ?? '')) ? 'subflow' : 'action', id: dynamicId(node.actionOrSubFlowId), label: '' }];
  return [];
}
// Script includes a script names: `new X(` and `X.y(`, minus comments, platform APIs and the script's own declarations.
export function classesIn(text) {
  const code = text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
  const names = new Set();
  for (const re of [/\bnew\s+((?:[A-Za-z_$][\w$]*\.)?[A-Z][\w$]*)\s*\(/g, /(?<![.\w$])((?:[a-z_][\w$]*\.)?[A-Z][\w$]*)\.[A-Za-z_$][\w$]*\s*\(/g]) {
    for (const match of code.matchAll(re)) if (!PLATFORM.test(match[1])) names.add(match[1]);
  }
  for (const name of [...names]) if (!name.includes('.') && new RegExp(`\\b(var|let|const|function)\\s+${name.replaceAll('$', '\\$')}\\b`).test(code)) names.delete(name);
  return [...names];
}

function flowOf(graph) {
  const goals = Object.values(graph.goals).filter(goal => goal && typeof goal === 'object').map(goal => {
    const nodes = Object.values(goal.nodes || {}).filter(node => node && typeof node === 'object');
    const edges = (Array.isArray(goal.edges) ? goal.edges : Object.values(goal.edges || {})).filter(edge => edge && typeof edge === 'object');
    const byId = new Map(nodes.map(node => [String(node.id), node]));
    // Nodes in the order a conversation reaches them from Start; ones no edge reaches come last.
    const order = [], seen = new Set(), queue = nodes.filter(node => node.stepType === 'Start').map(node => String(node.id));
    while (queue.length) {
      const id = queue.shift();
      if (seen.has(id) || !byId.has(id)) continue;
      seen.add(id); order.push(id);
      for (const edge of edges) if (String(edge.source) === id) queue.push(String(edge.target));
    }
    for (const node of nodes) if (!seen.has(String(node.id))) order.push(String(node.id));
    return { name: String(goal.name ?? ''), nodes: order.map(id => {
      const node = byId.get(id);
      const next = edges.filter(edge => String(edge.source) === id).map(edge => ({ to: String(edge.target), ...(edge.label ? { label: String(edge.label) } : {}),
        ...(edge.expression?.value ? { condition: { mode: String(edge.expression.mode || ''), value: String(edge.expression.value) } } : {}) }));
      // A branch condition in script mode is a script too, and runs on leaving this node.
      const branches = edges.filter(edge => String(edge.source) === id && edge.expression?.mode === 'script' && String(edge.expression.value ?? '').trim())
        .map(edge => ({ path: `branch ${edge.label || edge.target}`, text: String(edge.expression.value) }));
      return { id, name: String(node.name ?? ''), step_type: String(node.stepType ?? ''), reachable: seen.has(id), calls: callsOf(node), scripts: [...scriptsOf(node), ...branches].map(script => ({ ...script, lines: script.text.split('\n').length })), next };
    }) };
  });
  const variables = Object.values(graph.variables || {}).filter(v => v && typeof v === 'object')
    .map(v => ({ name: String(v.name ?? ''), label: String(v.label ?? ''), category: String(v.category ?? ''), type: String(v.varType ?? ''), ...(v.table ? { table: String(v.table) } : {}) }));
  return { goals, variables };
}

// Each call and script class across `flows`, looked up on the instance: found, inactive or missing.
async function resolveReferences(sdk, flows) {
  const want = { topic_block: new Set(), subflow: new Set(), action: new Set() }, classes = new Set();
  for (const flow of flows) for (const goal of flow.goals) for (const node of goal.nodes) {
    for (const call of node.calls) if (want[call.kind] && isSysId(call.id || '')) want[call.kind].add(call.id);
    for (const script of node.scripts) for (const name of classesIn(script.text)) classes.add(name);
  }
  const found = new Map();
  const load = async (kind, table, fields, active) => {
    for (const row of await byIds(sdk, table, 'sys_id', [...want[kind]], fields)) found.set(`${kind}:${raw(row.sys_id)}`, { name: raw(row.name), active: active(row) });
  };
  await load('topic_block', 'sys_cs_topic', 'sys_id,name,active,published', row => isOn(row.active) && isOn(row.published));
  // A node may name a subflow or action by its definition or by a snapshot of it, so both are read from the base tables.
  await load('subflow', 'sys_hub_flow_base', 'sys_id,name,active', row => isOn(row.active));
  await load('action', 'sys_hub_action_type_base', 'sys_id,name', () => true);
  const scoped = [...classes].filter(name => name.includes('.')), bare = [...classes].filter(name => !name.includes('.'));
  const includes = [...await byIds(sdk, 'sys_script_include', 'api_name', scoped, 'name,api_name,active'), ...await byIds(sdk, 'sys_script_include', 'name', bare, 'name,api_name,active')];
  for (const name of classes) {
    const rows = includes.filter(row => (name.includes('.') ? raw(row.api_name) : raw(row.name)) === name);
    if (rows.length) found.set(`script_include:${name}`, { name, active: rows.some(row => isOn(row.active)) });
  }
  const state = (kind, id) => { const hit = found.get(`${kind}:${id}`); return hit ? { name: hit.name, state: hit.active ? 'found' : 'inactive' } : { name: null, state: 'missing' }; };
  return { state, classes };
}

// ---- list

export async function listTopics(sdk, { limit = 50, offset = 0, model, type } = {}) {
  bounds(limit, offset);
  if (model !== undefined && !MODELS.includes(model)) throw errUsage(`--model must be one of ${MODELS.join(', ')}.`);
  const kind = type === undefined ? undefined : String(type).toUpperCase();
  if (kind !== undefined && !/^[A-Z_]{1,40}$/.test(kind)) throw errUsage('--type must be a topic type such as STANDARD, TOPIC_BLOCK or SETUP_TOPIC.');
  const query = [model ? `model_type=${model}` : '', kind ? `type=${kind}` : '', 'ORDERBYname^ORDERBYsys_id'].filter(Boolean).join('^');
  const rows = await readTopics(sdk, query, TOPIC_FIELDS, limit + 1, offset);
  const page = rows.slice(0, limit);
  const ids = [...new Set(page.map(row => raw(row.cb_topic_id)).filter(isSysId))];
  const designs = new Map((await byIds(sdk, 'sys_cb_topic', 'sys_id', ids, 'sys_id,sys_updated_on')).map(row => [raw(row.sys_id), row]));
  const topics = page.map(row => topicView(row, designs.get(raw(row.cb_topic_id))));
  const count = test => topics.filter(test).length;
  const counts = { topics: topics.length, llm: count(t => t.discovery === 'llm'), nlu: count(t => t.discovery === 'nlu'), keyword: count(t => t.discovery === 'keyword'), none: count(t => t.discovery === 'none'),
    active: count(t => t.active), draft: count(t => t.status === 'draft'), modified: count(t => t.status === 'modified'), design_hidden: count(t => !t.design_readable) };
  return { counts, topics, pagination: { limit, offset, has_more: rows.length > limit, next_offset: rows.length > limit ? offset + limit : null } };
}

const STATUS = { draft: 'draft', modified: 'unpublished changes', published: 'published' };
const how = t => t.discovery === 'none' ? 'no discovery' : `${t.discovery.toUpperCase()} discovery`;
export function formatList(data) {
  const lines = [];
  for (const t of data.topics) {
    lines.push(`${t.name} [${t.sys_id}]: ${t.type || 'no type'}, ${how(t)}, ${t.active ? 'active' : 'inactive'}, ${STATUS[t.status]}${t.design_readable ? '' : ' (design hidden)'}`);
    lines.push(`  Published ${t.last_published_on ? `${t.last_published_on} UTC` : 'never'}${t.status === 'modified' ? `, design saved ${t.design_updated_on} UTC` : ''}${t.discoverable ? ', discoverable' : ''}${t.visible ? ', visible' : ''}`);
  }
  const c = data.counts;
  lines.push('', `${c.topics} topics: ${c.llm} LLM, ${c.nlu} NLU, ${c.keyword} keyword, ${c.none} with no discovery; ${c.active} active, ${c.draft} draft, ${c.modified} with unpublished changes${c.design_hidden ? `, ${c.design_hidden} whose design is hidden` : ''}${data.pagination.has_more ? `; more from --offset ${data.pagination.next_offset}` : ''}.`);
  return lines.join('\n');
}

// ---- show

function safeName(identifier) {
  const value = String(identifier ?? '').trim();
  if (!value) throw errUsage('Name a topic by its name or sys_id (the topic\'s or its design\'s). jsn vatopics list shows them.');
  try { assertSafeExactMatch(value); }
  catch (error) { throw errUsageHint(error.message, 'Name the topic by its sys_id instead.'); }
  return value;
}
async function findTopic(sdk, value) {
  for (const field of isSysId(value) ? ['sys_id', 'cb_topic_id'] : ['name']) {
    const rows = await readTopics(sdk, `${field}=${value}`, TOPIC_FIELDS, 21);
    if (rows.length > 1) throw new AppError(CodeAmbiguous, `${rows.length > 20 ? 'More than 20' : rows.length} topics match "${value}". Name one by sys_id.`, rows.slice(0, 20).map(row => `${raw(row.sys_id)}  ${raw(row.name)} (${raw(row.type)})`).join('\n'));
    if (rows.length) {
      if (raw(rows[0][field]) !== value) throw new AppError(CodeAPI, `sys_cs_topic returned a topic whose ${field} is not "${value}".`);
      return rows[0];
    }
  }
  return null;
}

export async function showTopic(sdk, identifier, { minWords = 20 } = {}) {
  checkMinWords(minWords);
  const value = safeName(identifier);
  let compiled = await findTopic(sdk, value);
  const designQuery = compiled ? (isSysId(raw(compiled.cb_topic_id)) ? `sys_id=${raw(compiled.cb_topic_id)}` : null) : isSysId(value) ? `sys_id=${value}` : `name=${value}`;
  const designs = designQuery ? await read(sdk, 'sys_cb_topic', designQuery, 'sys_id,name,type,model_type,description,graph,sys_updated_on', 2) : [];
  if (designs.length > 1) throw new AppError(CodeAmbiguous, `More than one topic design matches "${value}". Name one by sys_id.`, designs.map(row => `${raw(row.sys_id)}  ${raw(row.name)}`).join('\n'));
  const design = designs[0] ?? null;
  if (design && (compiled ? raw(design.sys_id) !== raw(compiled.cb_topic_id) : raw(design[isSysId(value) ? 'sys_id' : 'name']) !== value)) throw new AppError(CodeAPI, 'sys_cb_topic returned a design other than the one asked for.');
  // A design renamed since its last publish still has the compiled topic under the old name.
  if (design && !compiled) {
    const renamed = await readTopics(sdk, `cb_topic_id=${raw(design.sys_id)}`, TOPIC_FIELDS, 2);
    if (renamed.some(row => raw(row.cb_topic_id) !== raw(design.sys_id))) throw new AppError(CodeAPI, 'sys_cs_topic returned a topic for another design.');
    compiled = renamed[0] ?? null;
  }
  if (!compiled && !design) throw errNotFoundHint('Topic', value, 'jsn vatopics list shows each topic\'s name and sys_id.');
  const warnings = [];
  const topic = compiled ? topicView(compiled, design) : { sys_id: null, name: raw(design.name), title: '', type: raw(design.type), model: raw(design.model_type) || null, discovery: raw(design.model_type) === 'llm' ? 'llm' : 'none',
    active: false, discoverable: false, visible: false, block: false, status: 'draft', last_published_on: null, design_id: raw(design.sys_id), design_updated_on: raw(design.sys_updated_on), design_readable: true, description: raw(design.description) };
  if (!compiled) warnings.push('This design has no compiled topic: it was never published, so conversations cannot reach it.');

  let graph = null, graph_source = null;
  if (design && raw(design.graph).trim()) { graph = parseGraph(raw(design.graph), 'The design'); graph_source = 'design'; }
  else if (compiled) {
    const published = await read(sdk, 'sys_cb_design_topic', `compiled_topic=${raw(compiled.sys_id)}^ORDERBYDESCsys_updated_on`, 'sys_id,compiled_topic,graph,sys_updated_on', 1);
    if (published.length && raw(published[0].compiled_topic) !== raw(compiled.sys_id)) throw new AppError(CodeAPI, 'sys_cb_design_topic returned a published design for another topic.');
    if (published.length && raw(published[0].graph).trim()) { graph = parseGraph(raw(published[0].graph), 'The published design'); graph_source = 'published'; }
  }
  if (graph_source === 'published') warnings.push(`${design ? 'The design holds no flow graph' : isSysId(raw(compiled.cb_topic_id)) ? 'The design record cannot be read (an ACL hides system topics\' designs)' : 'This topic names no design'}, so this is the flow as last published.`);
  if (!graph) warnings.push('No flow graph could be read for this topic.');
  const flow = graph ? flowOf(graph) : { goals: [], variables: [] };
  const { state, classes } = await resolveReferences(sdk, [flow]);
  const calls = [];
  for (const goal of flow.goals) for (const node of goal.nodes) {
    for (const call of node.calls) {
      Object.assign(call, !call.id ? { name: null, state: 'chosen_at_runtime' } : isSysId(call.id) ? state(call.kind, call.id) : { name: null, state: 'missing' });
      calls.push({ node: node.name, ...call });
    }
    for (const script of node.scripts) script.script_includes = classesIn(script.text).map(name => ({ name, state: state('script_include', name).state }));
  }
  for (const call of calls.filter(call => ['missing', 'inactive'].includes(call.state))) warnings.push(`Node "${call.node}" calls ${call.kind.replace('_', ' ')} ${call.label || call.id}, which is ${call.state === 'missing' ? 'not on this instance' : 'inactive or unpublished'}.`);
  for (const name of [...classes].filter(name => state('script_include', name).state !== 'found')) warnings.push(`A script names ${name}, which is ${state('script_include', name).state === 'missing' ? `not a script include on this instance${UNKNOWN}` : 'an inactive script include'}.`);
  const description = descriptionProblem(topic, minWords);
  if (description) warnings.unshift(description);
  if (topic.status === 'modified') warnings.unshift(`The design was saved at ${topic.design_updated_on} UTC, after the last publish at ${topic.last_published_on} UTC: conversations run the published version until someone publishes it in Assistant Designer.`);

  const usage = compiled ? await read(sdk, 'sys_cs_topic_library_usage', `library_cs_topic_id=${raw(compiled.sys_id)}`, 'calling_cs_topic_id,library_cs_topic_id', 201) : [];
  if (usage.some(row => raw(row.library_cs_topic_id) !== raw(compiled.sys_id))) throw new AppError(CodeAPI, 'sys_cs_topic_library_usage returned a row for another topic block.');
  if (usage.length > 200) warnings.push('Only the first 200 calling topics are listed.');
  const callers = [...new Set(usage.slice(0, 200).map(row => raw(row.calling_cs_topic_id)).filter(isSysId))];
  const used_by = (await byIds(sdk, 'sys_cs_topic', 'sys_id', callers, 'sys_id,name,active')).map(row => ({ sys_id: raw(row.sys_id), name: raw(row.name), active: isOn(row.active) })).sort((a, b) => a.name.localeCompare(b.name));
  const nodes = flow.goals.reduce((n, goal) => n + goal.nodes.length, 0), scripts = flow.goals.reduce((n, goal) => n + goal.nodes.reduce((m, node) => m + node.scripts.length, 0), 0);
  return { topic: { ...topic, description_words: words(topic.description), nlu_intent: compiled ? raw(compiled.nlu_intent) : '', nlu_model: compiled ? raw(compiled.nlu_model) : '', key_phrases: compiled ? raw(compiled.key_phrases) : '' },
    graph_source, counts: { goals: flow.goals.length, nodes, scripts, calls: calls.length, variables: flow.variables.length, used_by: used_by.length }, goals: flow.goals, variables: flow.variables, calls, used_by, warnings };
}

export function formatShow(data, { scripts = false } = {}) {
  const t = data.topic;
  const lines = [`${t.name}${t.sys_id ? ` [${t.sys_id}]` : ''}: ${t.type || 'no type'}, ${how(t)}, ${t.active ? 'active' : 'inactive'}, ${STATUS[t.status]}`,
    `  Published ${t.last_published_on ? `${t.last_published_on} UTC` : 'never'}; design ${t.design_id || 'none'}${t.design_readable ? '' : ' (hidden)'}${t.discoverable ? '; discoverable' : ''}${t.visible ? '; visible' : ''}`,
    `  Description (${t.description_words} words): ${t.description || '(none)'}`];
  if (t.nlu_intent || t.nlu_model) lines.push(`  NLU intent ${t.nlu_intent || '-'}, model ${t.nlu_model || '-'}`);
  if (t.key_phrases) lines.push(`  Key phrases: ${t.key_phrases}`);
  lines.push(...data.warnings.map(text => `! ${text}`));
  for (const goal of data.goals) {
    lines.push('', `Flow${data.goals.length > 1 ? ` ${goal.name}` : ''} (${goal.nodes.length} nodes, from the ${data.graph_source} graph)`);
    for (const node of goal.nodes) {
      lines.push(`  ${node.name || node.id} (${node.step_type})${node.reachable ? '' : ', not reached from Start'}`);
      for (const call of node.calls) lines.push(`    calls ${call.kind.replaceAll('_', ' ')} ${call.name || call.label || ''}${call.id ? ` [${call.id}]` : ''}: ${call.state.replaceAll('_', ' ')}`);
      for (const script of node.scripts) {
        lines.push(`    script ${script.path} (${script.lines} line${script.lines === 1 ? '' : 's'})${script.script_includes.length ? `, names ${script.script_includes.map(s => `${s.name}${s.state === 'found' ? '' : ` (${s.state})`}`).join(', ')}` : ''}`);
        if (scripts) lines.push(...script.text.split('\n').map(line => `      ${line}`));
      }
      for (const edge of node.next) lines.push(`    -> ${goal.nodes.find(n => n.id === edge.to)?.name || edge.to}${edge.label ? ` "${edge.label}"` : ''}${edge.condition ? ` when ${edge.condition.mode === 'script' ? 'a script condition holds' : edge.condition.value}` : ''}`);
    }
  }
  if (data.variables.length) lines.push('', `Variables (${data.variables.length})`, ...data.variables.map(v => `  ${v.category ? `${v.category}.` : ''}${v.name}: ${v.type}${v.table ? ` (${v.table})` : ''}`));
  if (data.used_by.length) lines.push('', `Called by (${data.used_by.length})`, ...data.used_by.map(u => `  ${u.name} [${u.sys_id}]${u.active ? '' : ', inactive'}`));
  return lines.join('\n');
}

// ---- audit

export async function auditTopics(sdk, { minWords = 20 } = {}) {
  checkMinWords(minWords);
  const warnings = [];
  const compiledRows = await readTopics(sdk, 'ORDERBYname^ORDERBYsys_id', TOPIC_FIELDS, MAX + 1);
  const designRows = await read(sdk, 'sys_cb_topic', 'ORDERBYname^ORDERBYsys_id', 'sys_id,name,type,sys_updated_on', MAX + 1);
  const cut = compiledRows.length > MAX || designRows.length > MAX;
  if (cut) warnings.push(`Only the first ${MAX} topics and ${MAX} designs were read, so no design is reported as never published.`);
  const designs = new Map(designRows.slice(0, MAX).map(row => [raw(row.sys_id), row]));
  const topics = compiledRows.slice(0, MAX).map(row => topicView(row, designs.get(raw(row.cb_topic_id))));
  const findings = [];
  const add = (check, topic, detail) => findings.push({ check, topic: { sys_id: topic.sys_id, name: topic.name }, detail });

  for (const topic of topics) {
    const problem = descriptionProblem(topic, minWords);
    if (problem) add(topic.description.trim() ? 'weak_llm_description' : 'missing_llm_description', topic, problem);
    if (topic.status === 'modified') add('unpublished_changes', topic, `Design saved ${topic.design_updated_on} UTC, after the last publish at ${topic.last_published_on} UTC.`);
    if (topic.status === 'draft') add('not_published', topic, 'Its compiled topic is not published.');
    if (topic.active && topic.discoverable && !topic.block && topic.type === 'STANDARD' && topic.discovery === 'none') add('no_discovery_trigger', topic, 'It is discoverable but has no LLM model, NLU intent or key phrases, so nothing can match it.');
  }
  if (!cut) {
    const compiledDesigns = new Set(topics.map(topic => topic.design_id));
    for (const row of designs.values()) if (!compiledDesigns.has(raw(row.sys_id))) findings.push({ check: 'never_published', topic: { sys_id: null, design_id: raw(row.sys_id), name: raw(row.name) }, detail: 'This design has no compiled topic, so conversations cannot reach it.' });
  }

  // Flows: the design where it can be read (what the next publish compiles), else the published design.
  const flows = [];
  const readable = topics.filter(topic => topic.design_readable).map(topic => topic.design_id);
  for (const row of await byIds(sdk, 'sys_cb_topic', 'sys_id', readable, 'sys_id,graph')) {
    const topic = topics.find(candidate => candidate.design_id === raw(row.sys_id));
    if (raw(row.graph).trim()) flows.push({ topic, ...flowOf(parseGraph(raw(row.graph), `${topic.name}'s design`)) });
  }
  const hidden = topics.filter(topic => !topic.design_readable).map(topic => topic.sys_id);
  const published = await byIds(sdk, 'sys_cb_design_topic', 'compiled_topic', hidden, 'compiled_topic,graph,sys_updated_on');
  for (const id of hidden) {
    const row = published.filter(candidate => raw(candidate.compiled_topic) === id && raw(candidate.graph).trim()).sort((a, b) => raw(b.sys_updated_on).localeCompare(raw(a.sys_updated_on)))[0];
    const topic = topics.find(candidate => candidate.sys_id === id);
    if (row) flows.push({ topic, ...flowOf(parseGraph(raw(row.graph), `${topic.name}'s published design`)) });
  }
  const { state } = await resolveReferences(sdk, flows);
  for (const flow of flows) {
    const seen = new Set();
    for (const goal of flow.goals) for (const node of goal.nodes) {
      for (const call of node.calls) {
        if (!call.id) continue;
        const found = isSysId(call.id) ? state(call.kind, call.id) : { state: 'missing' };
        if (found.state !== 'found') add(`${found.state}_${call.kind}`, flow.topic, `Node "${node.name}" calls ${call.kind.replace('_', ' ')} ${call.label || call.id}${found.state === 'missing' ? ', which is not on this instance' : `, ${found.name}, which is inactive or unpublished`}.`);
      }
      for (const script of node.scripts) for (const name of classesIn(script.text)) {
        const found = state('script_include', name).state;
        if (found !== 'found' && !seen.has(name)) { seen.add(name); add(found === 'missing' ? 'unknown_script_class' : 'inactive_script_include', flow.topic, `Node "${node.name}" names ${name}, which is ${found === 'missing' ? `not a script include on this instance${UNKNOWN}` : 'an inactive script include'}.`); }
      }
    }
  }
  if (topics.length > flows.length) warnings.push(`${topics.length - flows.length} topic(s) had no readable flow graph, so their calls were not checked.`);
  const counts = { topics: topics.length, designs: designs.size, flows_checked: flows.length, findings: findings.length, by_check: {} };
  for (const finding of findings) counts.by_check[finding.check] = (counts.by_check[finding.check] ?? 0) + 1;
  return { counts, findings, warnings };
}

export function formatAudit(data) {
  const lines = data.warnings.map(text => `! ${text}`);
  for (const check of [...new Set(data.findings.map(finding => finding.check))]) {
    if (lines.length) lines.push('');
    lines.push(`${check.replaceAll('_', ' ')} (${data.counts.by_check[check]})`);
    for (const finding of data.findings.filter(f => f.check === check)) lines.push(`  ${finding.topic.name} [${finding.topic.sys_id || finding.topic.design_id}]: ${finding.detail}`);
  }
  const c = data.counts;
  if (lines.length) lines.push('');
  lines.push(`${c.topics} topics and ${c.designs} readable designs checked, ${c.flows_checked} flows read: ${c.findings} finding${c.findings === 1 ? '' : 's'}.`);
  return lines.join('\n');
}

// ---- update

// Only the compiled topic's Active, Discoverable and Visible flags: the Asset library's toggles write them, and admin may.
// The design (sys_cb_topic) takes writes only from the maint role, so its description, name and settings are left to
// Assistant Designer.
const FLAGS = ['active', 'discoverable', 'visible'];
export async function planUpdate(sdk, identifier, asked = {}) {
  if (FLAGS.every(flag => asked[flag] === undefined)) throw errUsage('Name what to change: --active, --discoverable or --visible. Nothing was written.');
  for (const flag of FLAGS) if (asked[flag] !== undefined && typeof asked[flag] !== 'boolean') throw errUsage(`--${flag} takes true or false. Nothing was written.`);
  const value = safeName(identifier);
  const compiled = await findTopic(sdk, value);
  if (!compiled) throw errNotFoundHint('Topic', value, 'jsn vatopics list shows each topic\'s name and sys_id. A design never published has no compiled topic to change; publish it in Assistant Designer first.');
  const topic = topicView(compiled, null), warnings = [];
  const changes = FLAGS.filter(flag => asked[flag] !== undefined && topic[flag] !== asked[flag]).map(flag => ({ table: 'sys_cs_topic', sys_id: topic.sys_id, field: flag, from: String(topic[flag]), to: String(asked[flag]) }));
  if (asked.discoverable === true && topic.block) warnings.push('Topic blocks are never discovered, whatever Discoverable says.');
  const weak = asked.discoverable === true && descriptionProblem({ ...topic, active: true, discoverable: true }, 20);
  if (weak) warnings.push(`${weak} Change it in Assistant Designer's Properties tab and publish.`);
  const { sys_id, name, type, discovery: how, active: on, discoverable: found, visible: shown } = topic;
  return { topic: { sys_id, name, type, discovery: how, active: on, discoverable: found, visible: shown }, changes, warnings };
}

// One write, read back; a value that did not hold, or a failed write, leaves verified false.
export async function writeUpdate(sdk, { topic, changes }) {
  const payload = Object.fromEntries(changes.map(change => [change.field, change.to]));
  const result = { table: 'sys_cs_topic', sys_id: topic.sys_id, written: false, verified: false };
  try { await sdk.update('sys_cs_topic', topic.sys_id, payload); }
  catch (error) { return { results: [{ ...result, error: error.message }], verified: false }; }
  let row;
  try { [row] = await read(sdk, 'sys_cs_topic', `sys_id=${topic.sys_id}`, ['sys_id', ...Object.keys(payload)].join(','), 1); }
  catch (error) { return { results: [{ ...result, written: true, error: `The write was sent, but the topic could not be read back: ${error.message}` }], verified: false }; }
  const mismatches = Object.entries(payload).filter(([field, sent]) => !row || raw(row.sys_id) !== topic.sys_id || raw(row[field]) !== sent).map(([field, sent]) => ({ field, sent, got: row ? raw(row[field]) : null }));
  return { results: [{ ...result, written: true, verified: !mismatches.length, mismatches }], verified: !mismatches.length };
}

export function formatUpdate(data) {
  const t = data.topic;
  const lines = [`${t.name} [${t.sys_id}]: ${t.type || 'no type'}, ${how(t)}`];
  if (!data.changes.length) lines.push('  Already has these values.');
  for (const c of data.changes) lines.push(`  ${c.field} (${c.table}): ${c.from || '(empty)'} -> ${c.to}`);
  lines.push(...data.warnings.map(text => `! ${text}`));
  for (const r of data.results || []) lines.push(`  ${r.table} ${r.sys_id}: ${!r.written ? `not written: ${r.error}` : r.verified ? 'written and read back' : r.error || `did not hold: ${r.mismatches.map(m => `${m.field} is ${m.got ?? 'missing'}`).join(', ')}`}`);
  if (data.dry_run && data.changes.length) lines.push('', 'Nothing was written.', ...(data.rerun ? [`To write it: ${data.rerun}`] : []), ...(data.rerun_note ? [data.rerun_note] : []));
  return lines.join('\n');
}
