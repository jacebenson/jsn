// Virtual Agent assistants: the Conversational Interfaces "Custom Greetings and Setup" records (sys_cs_context_profile,
// "chat experiences" in the legacy docs) and what hangs off each one, read and changed as the platform's own form does.
//
// An assistant applies to a conversation when it is active and its condition, on the interaction context (portal, page,
// URL, language), matches; the lowest order wins and the Default chat experience (order 1000, no condition) takes the
// rest. A custom assistant uses the default's setup topic for any type it does not set. Setup and promoted topics must
// pass the pickers' reference qualifiers (CsContextProfile): active, published, not a library topic, and a model type the
// assistant's discovery accepts. The business rules on these tables are checked before writing: order under 1000 except on
// the default and the Now Assist panel assistants, one setup topic per type, the default's Greeting, Explore help, Error
// and Fallback never empty, at most six promoted topics and none twice, one search mapping, one message per type, and an
// AI Search fallback topic only while AI Search is on. Which channels an assistant is shown on, its branding and its
// persona live in the Now Assist in Virtual Agent plugin's tables, which these commands do not read or write.
import { AppError, CodeAmbiguous, CodeAPI, errNotFoundHint, errUsage, errUsageHint } from './errors.js';
import { assertMutationScope } from './intended-context.js';
import { quoteShellArg as quote } from './helpers.js';
import { isSysId } from './resolve-record.js';
import { aiSearchProfile } from './aisearch.js';

const P = 'sys_cs_context_profile';
const T = { setup: 'sys_cs_context_profile_topic', promoted: 'sys_cs_context_profile_promotion', search: 'sys_cs_context_profile_search', tools: 'sys_cs_context_profile_tool',
  skills: 'sys_cs_context_profile_preferred_skill', messages: 'sys_cs_context_profile_message' };
const GROUP = 'sys_cs_context_profile_group', DOCS = 'sys_cs_document_context_profile', EXCLUDED = 'sys_cs_contextual_action_excluded_channel';
const DEFAULT_ID = '3a33973653211010a813ddeeff7b125a';
// The "Max order value" business rule lets these three keep an order of 1000 or more: the default and the two Now Assist panel assistants.
const ORDER_EXEMPT = new Set([DEFAULT_ID, '40fabe09c7e03110b65579a988c26073', 'e93cab98c7c03110b65579a988c260c4']);
const MANDATORY = ['greeting', 'explore_help', 'error', 'fallback'];
const SETUP_CATEGORY = '5628e7f27373230025d032e954f6a7de';
const TOOL_TABLE = 'sn_aia_agent_tool_m2m';
const PROMOTED_MAX = 6, ALL = 1000, NAME_MAX = 50, DESCRIPTION_MAX = 1000, MESSAGE_MAX = 8000;
const DISCOVERY = { nlu: 'nlu_keyword', llm: 'llm' };
const DISCOVERY_LABEL = { '': 'NLU/keyword', nlu_keyword: 'NLU/keyword', llm: 'LLM', nowassistpanel: 'Now Assist panel' };
const NOTHING = 'Nothing was written.';
const FIELDS = 'sys_id,name,description,active,order,model_type,assistant_applicability_type,condition_mode,condition,sys_scope,sys_updated_on';
const TOPIC_FIELDS = 'sys_id,name,title,active,published,library,model_type,type,design_category,is_system_topic,visible,cb_topic_id';
const TOPIC_TYPES = new Set(['TOPIC_BLOCK', 'SETUP_TOPIC']);

const raw = value => String(value && typeof value === 'object' ? value.value ?? '' : value ?? '');
const isOn = value => ['true', '1'].includes(raw(value));
const int = value => /^-?\d+$/.test(raw(value).replace(/,/g, '')) ? Number(raw(value).replace(/,/g, '')) : null;
const plainCondition = value => raw(value).replace(/\^EQ$/, '').trim();
// The pickers' model match (CsContextProfile): a panel assistant takes LLM topics, and NLU takes topics with no model type.
export const accepts = (profileModel, topicModel) => {
  const model = profileModel === 'nowassistpanel' ? 'llm' : profileModel;
  return topicModel === model || (['', 'nlu_keyword'].includes(model) && ['', 'nlu_keyword'].includes(topicModel));
};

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
// The assistant table is where every command starts: a 400, 403 or 404 there means Virtual Agent is absent or hidden, never "no assistants".
async function readMain(sdk, ...args) {
  try { return await read(sdk, P, ...args); }
  catch (error) {
    if (![400, 403, 404].includes(error?.status)) throw error;
    throw new AppError(CodeAPI, `${P} could not be read (HTTP ${error.status}).`, 'Virtual Agent may not be installed, or this account lacks virtual_agent_admin or admin.', error.status, error);
  }
}
async function readOptional(sdk, ...args) {
  try { return await read(sdk, ...args); }
  catch (error) { if ([400, 403, 404].includes(error?.status)) return null; throw error; }
}
// A table this account may not read, or this family may not have: say so rather than show nothing.
async function optionalRows(sdk, table, query, fields, warnings) {
  const rows = await readOptional(sdk, table, query, fields, ALL + 1);
  if (rows === null) { warnings.push(`${table} could not be read, so what it holds is not shown.`); return []; }
  if (rows.length > ALL) warnings.push(`Only the first ${ALL} ${table} rows were read.`);
  return rows.slice(0, ALL);
}
// Rows that point at one of the parents asked for; a row naming another parent is an error, not data.
async function children(sdk, table, field, ids, fields, warnings) {
  if (!ids.length) return [];
  const rows = await read(sdk, table, `${field}IN${ids.join(',')}`, [...new Set(['sys_id', field, ...fields.split(',')])].join(','), ALL + 1);
  if (rows.some(row => !ids.includes(raw(row[field])))) throw new AppError(CodeAPI, `${table} returned a row outside the ${field} values asked for.`);
  if (rows.length > ALL) warnings.push(`Only the first ${ALL} ${table} rows were read.`);
  return rows.slice(0, ALL);
}
const byId = rows => new Map(rows.map(row => [raw(row.sys_id), row]));
// Records by sys_id; an optional table that is missing or denied gives none, and the caller reports each as not found.
async function lookup(sdk, table, ids, fields, { optional = false } = {}) {
  const wanted = [...new Set(ids.filter(isSysId))];
  if (!wanted.length) return new Map();
  return byId((await (optional ? readOptional : read)(sdk, table, `sys_idIN${wanted.join(',')}`, fields, wanted.length)) || []);
}

const view = row => ({ sys_id: raw(row.sys_id), name: raw(row.name), description: raw(row.description), active: isOn(row.active), order: int(row.order),
  model_type: raw(row.model_type), discovery: DISCOVERY_LABEL[raw(row.model_type)] ?? raw(row.model_type), applicability: raw(row.assistant_applicability_type),
  condition_mode: raw(row.condition_mode) || 'simple', condition: plainCondition(row.condition), scope: raw(row.sys_scope), updated: raw(row.sys_updated_on), default: raw(row.sys_id) === DEFAULT_ID });
const unconditional = a => a.condition_mode !== 'advanced' && !a.condition;
// Now Assist panel assistants serve the panel, not Virtual Agent conversations, and take nothing from the default.
const panel = a => a.model_type === 'nowassistpanel';
const topicView = row => row ? ({ sys_id: raw(row.sys_id), name: raw(row.name), title: raw(row.title), active: isOn(row.active), published: isOn(row.published), library: isOn(row.library),
  model_type: raw(row.model_type), type: raw(row.type), setup: raw(row.type) === 'SETUP_TOPIC' || raw(row.design_category).split(',').includes(SETUP_CATEGORY),
  system: isOn(row.is_system_topic), visible: row.visible === undefined ? true : isOn(row.visible), cb_topic_id: raw(row.cb_topic_id) }) : null;
// Why a topic cannot be offered, in the picker's own terms; null when it can.
function topicProblem(topic, assistant, kind) {
  if (!topic.active) return 'is inactive';
  if (!topic.published) return 'is not published';
  if (topic.library) return 'is a library topic';
  if (!accepts(assistant.model_type, topic.model_type)) return `is ${DISCOVERY_LABEL[topic.model_type] ?? topic.model_type} and ${assistant.name} discovers ${assistant.discovery} topics`;
  if (kind === 'setup' && !topic.setup) return 'is not a setup topic';
  if (kind === 'promoted' && topic.system) return 'is a system topic';
  if (kind === 'promoted' && !topic.visible) return 'is not visible';
  return null;
}

async function findOne(sdk, table, identifier, { fields, nameField = 'name', resource, hint, sysIdOnly = false }) {
  const value = String(identifier ?? '').trim();
  if (!value) throw errUsage(`Name the ${resource.toLowerCase()} by ${sysIdOnly ? 'sys_id' : 'sys_id or name'}. ${hint}`);
  if (sysIdOnly && !isSysId(value)) throw errUsage(`"${value}" is not a sys_id. ${hint}`);
  if (/[\^\r\n*]/.test(value)) throw errUsage(`"${value}" cannot be matched exactly. Name the ${resource.toLowerCase()} by sys_id.`);
  const field = isSysId(value) ? 'sys_id' : nameField;
  const rows = table === P ? await readMain(sdk, `${field}=${value}`, fields, 21) : await read(sdk, table, `${field}=${value}`, fields, 21);
  if (rows.length > 1) throw new AppError(CodeAmbiguous, `${rows.length > 20 ? 'More than 20' : rows.length} ${resource.toLowerCase()} records are named "${value}". Name one by sys_id.`, rows.slice(0, 20).map(row => `${raw(row.sys_id)}  ${raw(row[nameField])}`).join('\n'));
  if (!rows.length || raw(rows[0][field]) !== value) throw errNotFoundHint(resource, value, hint);
  return rows[0];
}
export const findAssistant = async (sdk, identifier) => view(await findOne(sdk, P, identifier, { fields: FIELDS, resource: 'Assistant', hint: 'jsn assistants list shows them.' }));
const findTopic = (sdk, identifier) => findOne(sdk, 'sys_cs_topic', identifier, { fields: TOPIC_FIELDS, resource: 'Topic', hint: 'jsn records list --table sys_cs_topic --fields name,active,published,model_type lists them.' }).then(topicView);

async function allAssistants(sdk, warnings) {
  const rows = await readMain(sdk, 'ORDERBYorder^ORDERBYname', FIELDS, ALL + 1);
  if (rows.length > ALL) warnings.push(`Only the first ${ALL} assistants were read.`);
  return rows.slice(0, ALL).map(view);
}
// The assistant a conversation gets when no other active assistant's condition matches it.
const fallbackOf = assistants => assistants.filter(a => a.active && !panel(a) && unconditional(a)).sort((a, b) => (a.order ?? 0) - (b.order ?? 0))[0] ?? null;

// ---- list

export async function listAssistants(sdk, { limit = 100, offset = 0 } = {}) {
  bounds(limit, offset);
  const warnings = [];
  const rows = await readMain(sdk, 'ORDERBYorder^ORDERBYname', FIELDS, limit + 1, offset);
  const assistants = rows.slice(0, limit).map(view), ids = assistants.map(a => a.sys_id);
  const counts = {};
  for (const [kind, table] of Object.entries(T)) counts[kind] = await children(sdk, table, 'context_profile', ids, 'context_profile', warnings);
  const primaries = await children(sdk, GROUP, 'primary_profile_id', ids, 'secondary_profile_id', warnings);
  const secondaries = await children(sdk, GROUP, 'secondary_profile_id', ids, 'primary_profile_id', warnings);
  for (const a of assistants) {
    a.counts = Object.fromEntries(Object.entries(counts).map(([kind, list]) => [kind, list.filter(row => raw(row.context_profile) === a.sys_id).length]));
    a.secondary_assistants = primaries.filter(row => raw(row.primary_profile_id) === a.sys_id).map(row => raw(row.secondary_profile_id));
    a.primary_assistants = secondaries.filter(row => raw(row.secondary_profile_id) === a.sys_id).map(row => raw(row.primary_profile_id));
  }
  return { assistants, warnings, pagination: { limit, offset, has_more: rows.length > limit, next_offset: rows.length > limit ? offset + limit : null } };
}

export function formatList(data) {
  const lines = data.assistants.map(a => `${a.name} [${a.sys_id}]: ${a.active ? 'active' : 'inactive'}, order ${a.order ?? '-'}, ${a.discovery} discovery, ${a.default ? 'the default' : unconditional(a) ? 'no condition' : `when ${a.condition_mode === 'advanced' ? 'its script says so' : a.condition}`}\n`
    + `  ${a.counts.setup} setup topic(s), ${a.counts.promoted} promoted, ${a.counts.search} search mapping(s), ${a.counts.tools} tool(s), ${a.counts.skills} preferred skill(s), ${a.counts.messages} message(s)`
    + `${a.secondary_assistants.length ? `; primary over ${a.secondary_assistants.length}` : ''}${a.primary_assistants.length ? `; secondary to ${a.primary_assistants.length}` : ''}`);
  return [...data.warnings.map(text => `! ${text}`), ...lines, data.pagination.has_more ? `More from --offset ${data.pagination.next_offset}.` : ''].filter(Boolean).join('\n');
}

// ---- show

export async function showAssistant(sdk, identifier) {
  const assistant = await findAssistant(sdk, identifier), id = assistant.sys_id, warnings = [];
  const rows = {};
  for (const [kind, table] of Object.entries(T)) rows[kind] = await children(sdk, table, 'context_profile', [id], { setup: 'topic,topic_type', promoted: 'topic,order', search: 'search_context_config,search_result_config,active',
    tools: 'setup_type,tool_table,tool_id', skills: 'skill_provider,skill_document,order,active', messages: 'type,message' }[kind], warnings);
  // A custom assistant uses the default's setup topic for each type it leaves unset.
  const inheritedRows = assistant.default || panel(assistant) ? [] : (await children(sdk, T.setup, 'context_profile', [DEFAULT_ID], 'topic,topic_type', warnings)).filter(row => !rows.setup.some(own => raw(own.topic_type) === raw(row.topic_type)));
  const topics = await lookup(sdk, 'sys_cs_topic', [...rows.setup, ...rows.promoted, ...inheritedRows].map(row => raw(row.topic)), TOPIC_FIELDS);
  const topic = (row, kind) => {
    const ref = raw(row.topic);
    if (!ref) return { topic: null };
    const found = topicView(topics.get(ref));
    if (!found) { warnings.push(`${kind === 'setup' ? `The ${raw(row.topic_type)} setup topic` : 'A promoted topic'} ${ref} was not found or cannot be read.`); return { topic: { sys_id: ref, missing: true } }; }
    const problem = topicProblem(found, assistant, kind === 'inherited' ? 'setup' : kind);
    if (problem && kind !== 'inherited') warnings.push(`${kind === 'setup' ? `The ${raw(row.topic_type)} setup topic` : 'Promoted topic'} ${found.name} ${problem}.`);
    return { topic: found, ...(problem ? { problem } : {}) };
  };
  const setup_topics = [...rows.setup.map(row => ({ sys_id: raw(row.sys_id), type: raw(row.topic_type), ...topic(row, 'setup') })),
    ...inheritedRows.map(row => ({ sys_id: raw(row.sys_id), type: raw(row.topic_type), inherited: true, ...topic(row, 'inherited') }))].sort((a, b) => a.type.localeCompare(b.type));
  const promoted_topics = rows.promoted.map(row => ({ sys_id: raw(row.sys_id), order: int(row.order), ...topic(row, 'promoted') })).sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
  if (promoted_topics.length > PROMOTED_MAX) warnings.push(`${promoted_topics.length} topics are promoted; the chat window shows ${PROMOTED_MAX}.`);
  if (assistant.default) for (const type of MANDATORY.filter(type => !setup_topics.some(row => row.type === type && row.topic))) warnings.push(`The default has no ${type} setup topic, which it requires.`);

  const apps = await lookup(sdk, 'sys_search_context_config', rows.search.map(row => raw(row.search_context_config)), 'sys_id,name,search_engine,search_profile');
  const profiles = await lookup(sdk, 'ais_search_profile', [...apps.values()].map(app => raw(app.search_profile)), 'sys_id,name,label,state,active', { optional: true });
  const evams = await lookup(sdk, 'sys_ux_composite_data', rows.search.map(row => raw(row.search_result_config)), 'sys_id,name', { optional: true });
  const search = rows.search.map(row => {
    const app = apps.get(raw(row.search_context_config)), profile = app ? profiles.get(raw(app.search_profile)) : null;
    if (!app) warnings.push(`The search mapping names search application ${raw(row.search_context_config)}, which was not found or cannot be read.`);
    else if (raw(app.search_engine) === 'ai_search' && profile && raw(profile.state) !== 'PUBLISHED') warnings.push(`Search profile ${raw(profile.label) || raw(profile.name)} is ${raw(profile.state)}; searches use only what was last published.`);
    if (!isOn(row.active)) warnings.push('The search mapping is inactive.');
    return { sys_id: raw(row.sys_id), active: isOn(row.active), application: app ? { sys_id: raw(app.sys_id), name: raw(app.name), engine: raw(app.search_engine) } : { sys_id: raw(row.search_context_config), missing: true },
      profile: profile ? { sys_id: raw(profile.sys_id), name: raw(profile.name), label: raw(profile.label), state: raw(profile.state) } : null,
      search_ui: evams.has(raw(row.search_result_config)) ? { sys_id: raw(row.search_result_config), name: raw(evams.get(raw(row.search_result_config)).name) } : { sys_id: raw(row.search_result_config), missing: true } };
  });
  const tools = rows.tools.map(row => ({ sys_id: raw(row.sys_id), type: raw(row.setup_type), table: raw(row.tool_table), tool: raw(row.tool_id) }));
  const preferred_skills = rows.skills.map(row => ({ sys_id: raw(row.sys_id), provider: raw(row.skill_provider), skill: raw(row.skill_document), order: int(row.order), active: isOn(row.active) }));
  const messages = rows.messages.map(row => ({ sys_id: raw(row.sys_id), type: raw(row.type), message: raw(row.message) })).sort((a, b) => a.type.localeCompare(b.type));
  const groupRows = [...await children(sdk, GROUP, 'primary_profile_id', [id], 'secondary_profile_id', warnings), ...await children(sdk, GROUP, 'secondary_profile_id', [id], 'primary_profile_id', warnings)];
  const linked = await lookup(sdk, P, groupRows.flatMap(row => [raw(row.primary_profile_id), raw(row.secondary_profile_id)]), 'sys_id,name,active');
  const named = ref => ({ sys_id: ref, name: linked.has(ref) ? raw(linked.get(ref).name) : null, active: linked.has(ref) ? isOn(linked.get(ref).active) : null });
  const hierarchy = { secondary: groupRows.filter(row => raw(row.primary_profile_id) === id).map(row => named(raw(row.secondary_profile_id))),
    primary: groupRows.filter(row => raw(row.secondary_profile_id) === id).map(row => named(raw(row.primary_profile_id))) };
  for (const other of [...hierarchy.secondary, ...hierarchy.primary].filter(other => other.active === false)) warnings.push(`Linked assistant ${other.name} is inactive.`);
  const assets = (await children(sdk, DOCS, 'context_profile', [id], 'document_table,document', warnings)).map(row => ({ sys_id: raw(row.sys_id), table: raw(row.document_table), document: raw(row.document) }));
  // A design topic whose Chat experiences list names assistants runs only in those.
  const limited = (await optionalRows(sdk, 'sys_cb_topic', 'context_profilesISNOTEMPTY', 'sys_id,name,context_profiles', warnings)).filter(row => raw(row.context_profiles).split(',').includes(id))
    .map(row => ({ sys_id: raw(row.sys_id), name: raw(row.name) }));
  if (!unconditional(assistant) && assistant.condition_mode === 'advanced') warnings.push('Its condition is a script, which jsn does not run.');
  return { assistant, setup_topics, promoted_topics, search, tools, preferred_skills, messages, hierarchy, assets, limited_topics: limited, warnings };
}

export function formatShow(data) {
  const a = data.assistant, t = row => row.topic ? (row.topic.missing ? `${row.topic.sys_id} (not found)` : `${row.topic.name}${row.problem ? `: ${row.problem}` : ''}`) : '(none)';
  const lines = [`${a.name} [${a.sys_id}]${a.default ? ', the default' : ''}`, `  ${a.active ? 'Active' : 'Inactive'}, order ${a.order ?? '-'}, ${a.discovery} discovery${a.applicability && a.applicability !== 'none' ? `, applicability ${a.applicability}` : ''}`,
    `  Applies ${unconditional(a) ? (a.default ? 'when no other assistant does' : 'everywhere, unless an assistant with a lower order applies first') : a.condition_mode === 'advanced' ? 'when its script returns true' : `when ${a.condition}`}`];
  if (a.description) lines.push(`  ${a.description}`);
  lines.push(...data.warnings.map(text => `! ${text}`), '', `Setup topics (${data.setup_topics.length})`, ...data.setup_topics.map(row => `  ${row.type}: ${t(row)}${row.inherited ? ' (from the default)' : ''}`));
  lines.push(`Promoted topics (${data.promoted_topics.length})`, ...data.promoted_topics.map(row => `  ${row.order ?? '-'} ${t(row)}`));
  lines.push(`Search (${data.search.length})`, ...data.search.map(s => `  ${s.application.missing ? `${s.application.sys_id} (not found)` : s.application.name}${s.profile ? `, profile ${s.profile.label || s.profile.name} (${s.profile.state})` : ''}, UI ${s.search_ui.missing ? `${s.search_ui.sys_id} (not found)` : s.search_ui.name}${s.active ? '' : ', inactive'}`));
  if (data.search.some(s => s.profile)) lines.push(`  jsn aisearch profile ${data.search.find(s => s.profile).profile.sys_id} shows the profile's sources.`);
  lines.push(`Messages (${data.messages.length})`, ...data.messages.map(m => `  ${m.type}: ${m.message}`));
  if (data.tools.length) lines.push(`Tools (${data.tools.length})`, ...data.tools.map(row => `  ${row.type}: ${row.table} ${row.tool}`));
  if (data.preferred_skills.length) lines.push(`Preferred skills (${data.preferred_skills.length})`, ...data.preferred_skills.map(row => `  ${row.order ?? '-'} ${row.provider} ${row.skill}${row.active ? '' : ', inactive'}`));
  if (data.hierarchy.secondary.length) lines.push(`Secondary assistants (${data.hierarchy.secondary.length})`, ...data.hierarchy.secondary.map(o => `  ${o.name ?? `${o.sys_id} (not found)`}`));
  if (data.hierarchy.primary.length) lines.push(`Primary assistants (${data.hierarchy.primary.length})`, ...data.hierarchy.primary.map(o => `  ${o.name ?? `${o.sys_id} (not found)`}`));
  if (data.assets.length) lines.push(`Assets (${data.assets.length})`, ...data.assets.map(row => `  ${row.table} ${row.document}`));
  if (data.limited_topics.length) lines.push(`Topics limited to this assistant and others named on them (${data.limited_topics.length})`, ...data.limited_topics.map(row => `  ${row.name}`));
  return lines.join('\n');
}

// ---- channels

export async function assistantChannels(sdk) {
  const warnings = [], assistants = await allAssistants(sdk, warnings), fallback = fallbackOf(assistants);
  const channels = await read(sdk, 'sys_cs_channel', 'ORDERBYname', 'sys_id,name,type,whitelisted,live_agent_only,secure,synchronous', ALL + 1);
  if (channels.length > ALL) warnings.push(`Only the first ${ALL} channels were read.`);
  const ids = channels.slice(0, ALL).map(row => raw(row.sys_id));
  const providers = await children(sdk, 'sys_cs_provider', 'channel', ids, 'name,version', warnings);
  // An identity's message auth is named, never read: it holds the channel's credentials.
  const identities = await children(sdk, 'sys_cs_provider_application', 'provider', providers.map(row => raw(row.sys_id)), 'name,inbound_id,default_portal,message_auth', warnings);
  const excluded = await optionalRows(sdk, EXCLUDED, `channelIN${ids.join(',') || 'none'}`, 'sys_id,channel,contextual_action', warnings);
  const commands = await lookup(sdk, 'sys_cs_contextual_action', excluded.map(row => raw(row.contextual_action)), 'sys_id,name');
  if (!fallback) warnings.push('No active assistant applies unconditionally, so a conversation whose context matches no condition gets no assistant.');
  const conditional = assistants.filter(a => a.active && !panel(a) && !unconditional(a)).map(a => ({ sys_id: a.sys_id, name: a.name, order: a.order, condition: a.condition_mode === 'advanced' ? '(script)' : a.condition }));
  return {
    assistants: { fallback: fallback ? { sys_id: fallback.sys_id, name: fallback.name } : null, conditional, panel: assistants.filter(a => a.active && panel(a)).map(a => ({ sys_id: a.sys_id, name: a.name })) },
    channels: channels.slice(0, ALL).map(row => {
      const own = providers.filter(p => raw(p.channel) === raw(row.sys_id));
      return { sys_id: raw(row.sys_id), name: raw(row.name), type: raw(row.type), topics_on_by_default: isOn(row.whitelisted), live_agent_only: isOn(row.live_agent_only), secure: isOn(row.secure),
        assistant: fallback?.name ?? null,
        providers: own.map(p => ({ sys_id: raw(p.sys_id), name: raw(p.name), version: raw(p.version),
          identities: identities.filter(i => raw(i.provider) === raw(p.sys_id)).map(i => ({ sys_id: raw(i.sys_id), name: raw(i.name), inbound_id: raw(i.inbound_id), default_portal: raw(i.default_portal) || null, message_auth: Boolean(raw(i.message_auth)) })) })),
        excluded_commands: excluded.filter(e => raw(e.channel) === raw(row.sys_id)).map(e => ({ sys_id: raw(e.contextual_action), name: commands.has(raw(e.contextual_action)) ? raw(commands.get(raw(e.contextual_action)).name) : null })) };
    }),
    warnings,
  };
}

export function formatChannels(data) {
  const f = data.assistants.fallback;
  const lines = [...data.warnings.map(text => `! ${text}`), `Every channel gets ${f ? f.name : 'no assistant'} unless an active assistant's condition matches first:`,
    ...(data.assistants.conditional.length ? data.assistants.conditional.map(a => `  ${a.order ?? '-'} ${a.name}: ${a.condition}`) : ['  (none has a condition)']),
    ...(data.assistants.panel.length ? [`Now Assist panel assistants, which serve the panel: ${data.assistants.panel.map(a => a.name).join(', ')}`] : []), ''];
  for (const c of data.channels) {
    lines.push(`${c.name} [${c.sys_id}]: ${c.type || 'no type'}, topics ${c.topics_on_by_default ? 'on' : 'off'} by default${c.live_agent_only ? ', live agent only' : ''}`);
    for (const p of c.providers) lines.push(`  Provider ${p.name} ${p.version}: ${p.identities.length ? p.identities.map(i => `${i.name} (inbound ${i.inbound_id}${i.message_auth ? ', message auth set' : ''})`).join(', ') : 'no identity'}`);
    if (c.excluded_commands.length) lines.push(`  Commands off here: ${c.excluded_commands.map(e => e.name ?? e.sys_id).join(', ')}`);
  }
  return lines.join('\n');
}

// ---- audit

const KB_IDS = /kb_knowledge_base(?:\.sys_id)?(?:=|!=|IN|NOT IN)([0-9a-f,]+)/g;
export async function auditAssistants(sdk) {
  const warnings = [], findings = [], assistants = await allAssistants(sdk, warnings), byAssistant = new Map(assistants.map(a => [a.sys_id, a]));
  const add = (kind, message, extra = {}) => findings.push({ kind, message, ...extra });
  const of = row => byAssistant.get(raw(row.context_profile));
  const fallback = fallbackOf(assistants);
  if (!fallback) {
    const channels = await read(sdk, 'sys_cs_channel', 'ORDERBYname', 'sys_id,name', ALL);
    add('no_fallback_assistant', `No active assistant applies without a condition, so ${channels.length ? `conversations on ${channels.map(row => raw(row.name)).join(', ')}` : 'conversations'} whose context matches no assistant's condition get none.`);
  }
  // Rows of every child table at once: the whole table, bounded, so a row for a deleted assistant is seen too.
  const rows = {};
  for (const [kind, table] of Object.entries({ ...T, assets: DOCS })) {
    const list = await read(sdk, table, '', { setup: 'sys_id,context_profile,topic,topic_type', promoted: 'sys_id,context_profile,topic', search: 'sys_id,context_profile,search_context_config,active', tools: 'sys_id,context_profile',
      skills: 'sys_id,context_profile', messages: 'sys_id,context_profile', assets: 'sys_id,context_profile' }[kind], ALL + 1);
    if (list.length > ALL) warnings.push(`Only the first ${ALL} ${table} rows were read.`);
    rows[kind] = list.slice(0, ALL);
    for (const row of rows[kind].filter(row => !of(row))) add('orphaned_row', `${table} ${raw(row.sys_id)} belongs to assistant ${raw(row.context_profile) || '(empty)'}, which does not exist.`, { table, sys_id: raw(row.sys_id) });
  }
  const topics = await lookup(sdk, 'sys_cs_topic', [...rows.setup, ...rows.promoted].map(row => raw(row.topic)), TOPIC_FIELDS);
  for (const row of rows.setup.filter(row => of(row) && raw(row.topic))) {
    const a = of(row), topic = topicView(topics.get(raw(row.topic))), problem = topic ? topicProblem(topic, a, 'setup') : 'was not found';
    if (problem) add('setup_topic_unusable', `${a.name}'s ${raw(row.topic_type)} setup topic ${topic?.name ?? raw(row.topic)} ${problem}.`, { assistant: a.sys_id, sys_id: raw(row.sys_id) });
  }
  const own = byAssistant.get(DEFAULT_ID);
  if (own) for (const type of MANDATORY.filter(type => !rows.setup.some(row => raw(row.context_profile) === DEFAULT_ID && raw(row.topic_type) === type && raw(row.topic))))
    add('default_setup_missing', `The default has no ${type} setup topic, which it requires.`, { assistant: DEFAULT_ID, fix: `jsn assistants set-topic ${quote(DEFAULT_ID)} ${type} <topic>` });
  for (const row of rows.promoted.filter(of)) {
    const a = of(row), topic = topicView(topics.get(raw(row.topic))), problem = topic ? topicProblem(topic, a, 'promoted') : 'was not found';
    if (problem) add('promoted_topic_inactive', `${a.name} promotes ${topic?.name ?? raw(row.topic)}, which ${problem}.`, { assistant: a.sys_id, sys_id: raw(row.sys_id), fix: `jsn assistants demote ${quote(a.sys_id)} ${quote(topic?.sys_id ?? raw(row.topic))}` });
  }

  // Search: each mapping's application, its profile's sources, their tables and the knowledge bases their conditions name.
  const apps = await lookup(sdk, 'sys_search_context_config', rows.search.map(row => raw(row.search_context_config)), 'sys_id,name,search_engine,search_profile');
  const profiles = new Map();
  for (const row of rows.search.filter(of)) {
    const a = of(row), app = apps.get(raw(row.search_context_config));
    if (!app) { add('search_app_missing', `${a.name}'s search mapping names search application ${raw(row.search_context_config)}, which was not found.`, { assistant: a.sys_id, sys_id: raw(row.sys_id) }); continue; }
    const profileId = raw(app.search_profile);
    if (!isSysId(profileId)) continue;
    if (!profiles.has(profileId)) {
      try { profiles.set(profileId, await aiSearchProfile(sdk, profileId)); }
      catch (error) {
        if (error?.code === 'not_found') profiles.set(profileId, null);
        else if (error?.code === 'api_error' && /could not be read/.test(error.message)) { warnings.push(`Search profiles could not be read (${error.message}), so search sources were not checked.`); profiles.set(profileId, undefined); }
        else throw error;
      }
    }
    const profile = profiles.get(profileId);
    if (profile === null) add('search_profile_missing', `${a.name} searches with ${raw(app.name)}, whose search profile ${profileId} was not found.`, { assistant: a.sys_id });
  }
  const sources = [...profiles.values()].filter(Boolean).flatMap(p => p.sources.filter(s => !s.missing).map(s => ({ ...s, profile: p.profile })));
  const tables = new Set((await lookupNames(sdk, 'sys_db_object', sources.map(s => s.table))));
  const kbIds = [...new Set(sources.flatMap(s => [...s.condition.matchAll(KB_IDS)].flatMap(m => m[1].split(',')).filter(isSysId)))];
  const kbs = await lookup(sdk, 'kb_knowledge_base', kbIds, 'sys_id');
  const users = profileUsers(rows.search, apps, byAssistant);
  for (const s of sources) {
    const who = users(s.profile.sys_id);
    if (s.table && !tables.has(s.table)) add('search_source_missing_table', `Search source ${s.name} in profile ${s.profile.label || s.profile.name} (used by ${who}) reads table ${s.table}, which does not exist.`, { sys_id: s.sys_id });
    const gone = [...s.condition.matchAll(KB_IDS)].flatMap(m => m[1].split(',')).filter(ref => isSysId(ref) && !kbs.has(ref));
    if (gone.length) add('search_source_missing_kb', `Search source ${s.name} in profile ${s.profile.label || s.profile.name} (used by ${who}) names knowledge base(s) ${[...new Set(gone)].join(', ')}, which do not exist.`, { sys_id: s.sys_id });
  }

  // Topics no active assistant offers: its model type matches none, or its Chat experiences list names only inactive or missing ones.
  const live = assistants.filter(a => a.active);
  const candidates = await read(sdk, 'sys_cs_topic', 'active=true^published=true', TOPIC_FIELDS, ALL + 1);
  if (candidates.length > ALL) warnings.push(`Only the first ${ALL} active published topics were checked for an assistant that offers them.`);
  const limits = new Map((await optionalRows(sdk, 'sys_cb_topic', 'context_profilesISNOTEMPTY', 'sys_id,context_profiles', warnings)).map(row => [raw(row.sys_id), raw(row.context_profiles).split(',').filter(Boolean)]));
  for (const topic of candidates.slice(0, ALL).map(topicView).filter(t => !t.library && !t.system && !TOPIC_TYPES.has(t.type))) {
    const named = limits.get(topic.cb_topic_id);
    if (live.some(a => accepts(a.model_type, topic.model_type) && (!named || named.includes(a.sys_id)))) continue;
    add('topic_not_offered', named ? `${topic.name} is limited to ${named.map(ref => byAssistant.get(ref)?.name ?? ref).join(', ')}, and none of them is an active assistant${live.some(a => accepts(a.model_type, topic.model_type)) ? '' : ' with its discovery'}.`
      : `${topic.name} is ${DISCOVERY_LABEL[topic.model_type] ?? topic.model_type}, and no active assistant uses ${DISCOVERY_LABEL[topic.model_type] ?? topic.model_type} discovery.`, { topic: topic.sys_id });
  }
  const counts = { assistants: assistants.length, active: live.length, findings: findings.length };
  return { counts, findings, warnings };
}
async function lookupNames(sdk, table, names) {
  const wanted = [...new Set(names.filter(name => /^[a-zA-Z][a-zA-Z0-9_]*$/.test(name)))];
  return wanted.length ? (await read(sdk, table, `nameIN${wanted.join(',')}`, 'name', wanted.length)).map(row => raw(row.name)) : [];
}
const profileUsers = (mappings, apps, byAssistant) => profileId => [...new Set(mappings.filter(row => raw(apps.get(raw(row.search_context_config))?.search_profile) === profileId)
  .map(row => byAssistant.get(raw(row.context_profile))?.name).filter(Boolean))].join(', ') || 'no assistant';

export function formatAudit(data) {
  const c = data.counts;
  return [...data.warnings.map(text => `! ${text}`), ...data.findings.map(f => `${f.kind}: ${f.message}${f.fix ? `\n  ${f.fix}` : ''}`),
    `${c.findings} finding(s) across ${c.assistants} assistant(s), ${c.active} active.`].join('\n');
}

// ---- writes: each verb plans its changes from reads, refuses before any write, then writes and reads every change back.

async function choiceValues(sdk, table, element) {
  return new Set((await read(sdk, 'sys_choice', `name=${table}^element=${element}^inactive=false`, 'value', 200)).map(row => raw(row.value)));
}
async function choice(sdk, table, element, value, what) {
  const values = await choiceValues(sdk, table, element);
  if (!values.has(String(value ?? ''))) throw errUsage(`"${value ?? ''}" is not a ${what}. One of: ${[...values].sort().join(', ')}. ${NOTHING}`);
  return value;
}
const ownRows = (sdk, table, assistant, fields, extra = '') => read(sdk, table, `context_profile=${assistant.sys_id}${extra}`, `sys_id,context_profile,${fields}`, ALL);
async function guarded(sdk, identifier, context) {
  const assistant = await findAssistant(sdk, identifier);
  // Child rows are written in the selected scope, so the assistant must be in it too.
  assertMutationScope(context, assistant.scope, 'Assistant');
  return assistant;
}
function text(value, flag, max, { required = true } = {}) {
  if (value === undefined && !required) return undefined;
  const s = String(value ?? '').trim();
  if (!s && required) throw errUsage(`${flag} cannot be empty. ${NOTHING}`);
  if (s.length > max) throw errUsage(`${flag} is ${s.length} characters; the field holds ${max}. ${NOTHING}`);
  return s;
}
function order(value, { max = Number.MAX_SAFE_INTEGER } = {}) {
  if (value === undefined) return undefined;
  if (!Number.isSafeInteger(value) || value < 0 || value > max) throw errUsage(`--order must be an integer from 0 to ${max}${max === 999 ? '; only the default and the Now Assist panel assistants go to 1000 or more' : ''}. ${NOTHING}`);
  return value;
}
// A condition is an encoded query on the interaction context (v_interaction_context); every field it names must be one of that table's.
async function condition(sdk, value) {
  if (value === undefined) return undefined;
  const s = String(value).trim();
  if (/[\r\n]/.test(s) || /javascript:/i.test(s)) throw errUsage(`--condition must be one encoded query with no script. ${NOTHING}`);
  if (!s) return '';
  const columns = new Set((await read(sdk, 'sys_dictionary', 'name=v_interaction_context^elementISNOTEMPTY', 'element', 200)).map(row => raw(row.element)));
  const unknown = s.split(/\^NQ|\^OR|\^/).map(term => /^[A-Za-z0-9_]+/.exec(term)?.[0]).filter(field => field && !['EQ', 'ORDERBY', 'ORDERBYDESC'].includes(field) && !columns.has(field));
  if (unknown.length) throw errUsageHint(`--condition names ${[...new Set(unknown)].join(', ')}, which the interaction context does not have. ${NOTHING}`, `Its fields: ${[...columns].sort().join(', ')}.`);
  // The platform ends a stored condition with ^EQ; the read-back compares without it.
  return plainCondition(s);
}
async function uniqueName(sdk, name, except) {
  const taken = (await readMain(sdk, `name=${name}`, 'sys_id,name', 2)).filter(row => raw(row.sys_id) !== except);
  if (taken.length) throw errUsage(`Assistant ${raw(taken[0].sys_id)} is already named "${name}". ${NOTHING}`);
}

export async function planCreate(sdk, { name, description, discovery = 'nlu', order: at = 100, condition: when, active = true }) {
  const fields = { name: text(name, '--name', NAME_MAX), model_type: DISCOVERY[discovery], order: String(order(at, { max: 999 })), active: String(active !== false) };
  if (!fields.model_type) throw errUsage(`--discovery must be nlu or llm. ${NOTHING}`);
  const d = text(description, '--description', DESCRIPTION_MAX, { required: false }), c = await condition(sdk, when);
  if (d !== undefined) fields.description = d;
  if (c) Object.assign(fields, { condition_mode: 'simple', condition: c });
  await uniqueName(sdk, fields.name);
  // The create ACL lets a custom assistant in only while Glide Virtual Agent is active; Virtual Agent Lite has the default alone.
  const plugin = await readOptional(sdk, 'v_plugin', 'id=com.glide.cs.chatbot', 'id,active', 1);
  if (plugin?.length && raw(plugin[0].active) !== 'active') throw errUsage(`Custom assistants need the Glide Virtual Agent plugin (com.glide.cs.chatbot), which is not active here, so the platform refuses them. ${NOTHING}`);
  return { action: 'create', assistant: { sys_id: null, name: fields.name }, changes: [{ op: 'insert', table: P, fields, describe: `create assistant ${fields.name}` }] };
}

export async function planUpdate(sdk, identifier, { name, description, discovery, order: at, condition: when, active, context }) {
  if ([name, description, discovery, at, when, active].every(v => v === undefined)) throw errUsage(`Give at least one of --name, --description, --discovery, --order, --condition or --active. ${NOTHING}`);
  const fields = {};
  if (name !== undefined) fields.name = text(name, '--name', NAME_MAX);
  if (description !== undefined) fields.description = text(description, '--description', DESCRIPTION_MAX, { required: false });
  order(at);
  const a = await guarded(sdk, identifier, context);
  // The data policy "Default Experience - Readonly fields" locks these on the default, for the Table API too.
  const locked = [['--name', name], ['--description', description], ['--order', at], ['--active', active]].filter(([, v]) => v !== undefined).map(([flag]) => flag);
  if (a.default && locked.length) throw errUsage(`The default's ${locked.join(', ')} ${locked.length > 1 ? 'are' : 'is'} read-only; the platform's data policy refuses the change. ${NOTHING}`);
  if (fields.name !== undefined && fields.name !== a.name) await uniqueName(sdk, fields.name, a.sys_id);
  if (at !== undefined) fields.order = String(order(at, { max: ORDER_EXEMPT.has(a.sys_id) ? Number.MAX_SAFE_INTEGER : 999 }));
  if (active !== undefined) fields.active = String(active);
  if (when !== undefined) {
    if (a.default) throw errUsage(`The default applies when no other assistant does, so it takes no condition. ${NOTHING}`);
    const c = await condition(sdk, when);
    Object.assign(fields, { condition_mode: 'simple', condition: c });
  }
  if (discovery !== undefined) {
    if (!DISCOVERY[discovery]) throw errUsage(`--discovery must be nlu or llm. ${NOTHING}`);
    if (a.model_type === 'nowassistpanel') throw errUsage(`${a.name} is a Now Assist panel assistant; its discovery cannot change. ${NOTHING}`);
    fields.model_type = DISCOVERY[discovery];
    // The pickers offer only topics of the assistant's model type, so topics already set up must fit the new one.
    const setup = await ownRows(sdk, T.setup, a, 'topic,topic_type'), promoted = await ownRows(sdk, T.promoted, a, 'topic');
    const topics = await lookup(sdk, 'sys_cs_topic', [...setup, ...promoted].map(row => raw(row.topic)), TOPIC_FIELDS);
    const misfits = [...topics.values()].map(topicView).filter(t => !accepts(fields.model_type, t.model_type));
    if (misfits.length) throw errUsageHint(`${a.name} uses ${misfits.map(t => `${t.name} (${DISCOVERY_LABEL[t.model_type] ?? t.model_type})`).join(', ')}, which ${DISCOVERY_LABEL[fields.model_type]} discovery cannot offer. ${NOTHING}`,
      'Change or remove those setup and promoted topics first (set-topic, unset-topic, demote).');
  }
  const current = { name: a.name, description: a.description, order: String(a.order), active: String(a.active), model_type: a.model_type, condition: a.condition, condition_mode: a.condition_mode };
  for (const key of Object.keys(fields)) if (String(fields[key]) === current[key]) delete fields[key];
  if (!Object.keys(fields).length) throw errUsage(`${a.name} already has those values. ${NOTHING}`);
  return { action: 'update', assistant: a, changes: [{ op: 'update', table: P, sys_id: a.sys_id, fields, describe: `set ${Object.entries(fields).map(([k, v]) => `${k}=${JSON.stringify(v)}`).join(', ')} on ${a.name}` }] };
}

export async function planSetTopic(sdk, identifier, type, topicId, { context }) {
  await choice(sdk, T.setup, 'topic_type', type, 'setup topic type');
  const a = await guarded(sdk, identifier, context), topic = await findTopic(sdk, topicId);
  const problem = topicProblem(topic, a, 'setup');
  if (problem) throw errUsage(`${topic.name} ${problem}, so the Setup topic picker does not offer it. ${NOTHING}`);
  if (type === 'ai_search_fallback') {
    const ais = await readOptional(sdk, 'sys_properties', 'name=glide.ais.enabled', 'value', 1);
    if (!ais?.length || !isOn(ais[0].value)) throw errUsage(`AI Search is not on (glide.ais.enabled), so the platform refuses an AI Search fallback topic. ${NOTHING}`);
  }
  const [row] = await ownRows(sdk, T.setup, a, 'topic,topic_type', `^topic_type=${type}`);
  if (row && raw(row.topic) === topic.sys_id) throw errUsage(`${topic.name} is already ${a.name}'s ${type} setup topic. ${NOTHING}`);
  return { action: 'set-topic', assistant: a, changes: [row ? { op: 'update', table: T.setup, sys_id: raw(row.sys_id), fields: { topic: topic.sys_id }, describe: `make ${topic.name} ${a.name}'s ${type} setup topic` }
    : { op: 'insert', table: T.setup, fields: { context_profile: a.sys_id, topic_type: type, topic: topic.sys_id }, describe: `make ${topic.name} ${a.name}'s ${type} setup topic` }] };
}

export async function planUnsetTopic(sdk, identifier, type, { context }) {
  await choice(sdk, T.setup, 'topic_type', type, 'setup topic type');
  const a = await guarded(sdk, identifier, context);
  const [row] = await ownRows(sdk, T.setup, a, 'topic,topic_type', `^topic_type=${type}`);
  if (!row || (a.default && !raw(row.topic))) throw errUsage(`${a.name} has no ${type} setup topic of its own. ${NOTHING}`);
  if (a.default && MANDATORY.includes(type)) throw errUsage(`The default requires a ${type} setup topic; set another with set-topic instead. ${NOTHING}`);
  // The platform keeps the default's setup rows and clears the topic; a custom assistant's row goes, and the default's applies again.
  return { action: 'unset-topic', assistant: a, changes: [a.default ? { op: 'update', table: T.setup, sys_id: raw(row.sys_id), fields: { topic: '' }, describe: `clear the default's ${type} setup topic` }
    : { op: 'delete', table: T.setup, sys_id: raw(row.sys_id), describe: `remove ${a.name}'s ${type} setup topic, so the default's applies` }] };
}

export async function planPromote(sdk, identifier, topicId, { order: at, context }) {
  const position = order(at, { max: 99999 }), a = await guarded(sdk, identifier, context), topic = await findTopic(sdk, topicId);
  const problem = topicProblem(topic, a, 'promoted');
  if (problem) throw errUsage(`${topic.name} ${problem}, so the promoted Topic picker does not offer it. ${NOTHING}`);
  const rows = await ownRows(sdk, T.promoted, a, 'topic,order'), same = rows.find(row => raw(row.topic) === topic.sys_id);
  if (same) {
    if (position === undefined || int(same.order) === position) throw errUsage(`${a.name} already promotes ${topic.name}${position === undefined ? '; give --order to move it' : ` at ${position}`}. ${NOTHING}`);
    return { action: 'promote', assistant: a, changes: [{ op: 'update', table: T.promoted, sys_id: raw(same.sys_id), fields: { order: String(position) }, describe: `move ${topic.name} to order ${position}` }] };
  }
  if (rows.length >= PROMOTED_MAX) throw errUsage(`${a.name} already promotes ${rows.length} topics; the platform allows ${PROMOTED_MAX}. Demote one first. ${NOTHING}`);
  return { action: 'promote', assistant: a, changes: [{ op: 'insert', table: T.promoted, fields: { context_profile: a.sys_id, topic: topic.sys_id, order: String(position ?? 100) }, describe: `promote ${topic.name} at order ${position ?? 100}` }] };
}

export async function planDemote(sdk, identifier, topicId, { context }) {
  const a = await guarded(sdk, identifier, context), own = await ownRows(sdk, T.promoted, a, 'topic');
  // A promoted topic that was deleted is named by its sys_id, so its row can still go.
  const topic = isSysId(String(topicId)) && own.some(row => raw(row.topic) === topicId) ? { sys_id: topicId, name: topicId } : await findTopic(sdk, topicId);
  const rows = own.filter(row => raw(row.topic) === topic.sys_id);
  if (!rows.length) throw errUsage(`${a.name} does not promote ${topic.name}. ${NOTHING}`);
  return { action: 'demote', assistant: a, changes: rows.map(row => ({ op: 'delete', table: T.promoted, sys_id: raw(row.sys_id), describe: `stop promoting ${topic.name}` })) };
}

export async function planAddSearch(sdk, identifier, appId, { ui, context }) {
  const a = await guarded(sdk, identifier, context);
  const existing = await ownRows(sdk, T.search, a, 'search_context_config');
  if (existing.length) throw errUsageHint(`${a.name} already has a search mapping; the platform allows one. ${NOTHING}`, `jsn assistants remove-search ${quote(a.sys_id)} removes it first.`);
  const app = await findOne(sdk, 'sys_search_context_config', appId, { fields: 'sys_id,name,search_engine,search_profile', resource: 'Search application', hint: 'jsn aisearch apps lists them.' });
  let evam;
  if (ui !== undefined) evam = await findOne(sdk, 'sys_ux_composite_data', ui, { fields: 'sys_id,name', resource: 'Search UI (EVAM) definition', hint: 'jsn records list --table sys_ux_composite_data --fields name lists them.' });
  else {
    // As the form suggests, the default's Search UI is the Virtual Agent one.
    const [own] = await read(sdk, T.search, `context_profile=${DEFAULT_ID}`, 'search_result_config', 1);
    if (!own || !isSysId(raw(own.search_result_config))) throw errUsage(`The default has no Search UI to reuse; give --ui. ${NOTHING}`);
    evam = { sys_id: raw(own.search_result_config) };
  }
  return { action: 'add-search', assistant: a, changes: [{ op: 'insert', table: T.search, fields: { context_profile: a.sys_id, search_context_config: raw(app.sys_id), search_result_config: raw(evam.sys_id), active: 'true' },
    describe: `search ${raw(app.name)} for ${a.name}` }] };
}

export async function planRemoveSearch(sdk, identifier, { context }) {
  const a = await guarded(sdk, identifier, context), rows = await ownRows(sdk, T.search, a, 'search_context_config');
  // The delete ACL on sys_cs_context_profile_search excludes the default's row.
  if (a.sys_id === DEFAULT_ID) throw errUsage(`The default's search mapping cannot be removed; the platform's delete ACL refuses it. ${NOTHING}`);
  if (!rows.length) throw errUsage(`${a.name} has no search mapping. ${NOTHING}`);
  return { action: 'remove-search', assistant: a, changes: rows.map(row => ({ op: 'delete', table: T.search, sys_id: raw(row.sys_id), describe: `remove ${a.name}'s search mapping` })) };
}

export async function planAddTool(sdk, identifier, type, tool, { context }) {
  if (!isSysId(String(tool ?? ''))) throw errUsage(`"${tool ?? ''}" is not a sys_id. Name the ${TOOL_TABLE} record by sys_id. ${NOTHING}`);
  await choice(sdk, T.tools, 'setup_type', type, 'tool setup type');
  const a = await guarded(sdk, identifier, context);
  // The form's Tool Table choice list (NowAssistToolSetupChoiceList) offers only AI agent tools.
  const found = await readOptional(sdk, TOOL_TABLE, `sys_id=${tool}`, 'sys_id', 1);
  if (found === null) throw errUsage(`${TOOL_TABLE} cannot be read, so AI Agents is not installed or this account lacks access. ${NOTHING}`);
  if (!found.length) throw errNotFoundHint('AI agent tool', tool, `jsn records list --table ${TOOL_TABLE} lists them.`);
  if ((await ownRows(sdk, T.tools, a, 'tool_id,setup_type')).some(row => raw(row.tool_id) === tool && raw(row.setup_type) === type)) throw errUsage(`${a.name} already has that ${type} tool. ${NOTHING}`);
  return { action: 'add-tool', assistant: a, changes: [{ op: 'insert', table: T.tools, fields: { context_profile: a.sys_id, setup_type: type, tool_table: TOOL_TABLE, tool_id: tool }, describe: `add ${type} tool ${tool} to ${a.name}` }] };
}

export async function planRemoveTool(sdk, identifier, tool, { context }) {
  if (!isSysId(String(tool ?? ''))) throw errUsage(`"${tool ?? ''}" is not a sys_id. ${NOTHING}`);
  const a = await guarded(sdk, identifier, context), rows = (await ownRows(sdk, T.tools, a, 'tool_id')).filter(row => raw(row.tool_id) === tool || raw(row.sys_id) === tool);
  if (!rows.length) throw errUsage(`${a.name} has no tool ${tool}. ${NOTHING}`);
  return { action: 'remove-tool', assistant: a, changes: rows.map(row => ({ op: 'delete', table: T.tools, sys_id: raw(row.sys_id), describe: `remove tool ${raw(row.tool_id)} from ${a.name}` })) };
}

export async function planSetMessage(sdk, identifier, type, message, { context }) {
  const body = text(message, '--text', MESSAGE_MAX);
  await choice(sdk, T.messages, 'type', type, 'message type');
  const a = await guarded(sdk, identifier, context);
  const [row] = await ownRows(sdk, T.messages, a, 'type,message', `^type=${type}`);
  if (row && raw(row.message) === body) throw errUsage(`${a.name}'s ${type} message already says that. ${NOTHING}`);
  return { action: 'set-message', assistant: a, changes: [row ? { op: 'update', table: T.messages, sys_id: raw(row.sys_id), fields: { message: body }, describe: `change ${a.name}'s ${type} message` }
    : { op: 'insert', table: T.messages, fields: { context_profile: a.sys_id, type, message: body }, describe: `set ${a.name}'s ${type} message` }] };
}

export async function planUnsetMessage(sdk, identifier, type, { context }) {
  await choice(sdk, T.messages, 'type', type, 'message type');
  const a = await guarded(sdk, identifier, context), rows = await ownRows(sdk, T.messages, a, 'type', `^type=${type}`);
  if (!rows.length) throw errUsage(`${a.name} has no ${type} message. ${NOTHING}`);
  return { action: 'unset-message', assistant: a, changes: rows.map(row => ({ op: 'delete', table: T.messages, sys_id: raw(row.sys_id), describe: `remove ${a.name}'s ${type} message` })) };
}

// Commands (hi, bye, agent, restart...) are on in every channel except those their Excluded channel list names.
// A command by sys_id, or by name compared without case or surrounding spaces ("bye" finds "Bye"); more than one is refused.
async function findCommand(sdk, identifier) {
  const hint = 'jsn records list --table sys_cs_contextual_action --fields name,keywords lists them.';
  const value = String(identifier ?? '').trim();
  if (!value || isSysId(value)) return findOne(sdk, 'sys_cs_contextual_action', value, { fields: 'sys_id,name,sys_scope', resource: 'Command', hint });
  const rows = await read(sdk, 'sys_cs_contextual_action', 'ORDERBYname', 'sys_id,name,sys_scope', ALL + 1);
  if (rows.length > ALL) throw errUsage(`More than ${ALL} commands exist, so "${value}" cannot be matched by name. Name it by sys_id. ${NOTHING}`);
  const found = rows.filter(row => raw(row.name).trim().toLowerCase() === value.toLowerCase());
  if (found.length > 1) throw new AppError(CodeAmbiguous, `${found.length} commands are named "${value}" when case and spaces are ignored. Name one by sys_id. ${NOTHING}`, found.map(row => `${raw(row.sys_id)}  ${raw(row.name)}`).join('\n'));
  if (!found.length) throw errNotFoundHint('Command', value, hint);
  return found[0];
}

export async function planCommandChannel(sdk, command, channel, { off, context }) {
  const cmd = await findCommand(sdk, command);
  assertMutationScope(context, cmd.sys_scope, 'Command');
  const chan = await findOne(sdk, 'sys_cs_channel', channel, { fields: 'sys_id,name', resource: 'Channel', hint: 'jsn assistants channels lists them.' });
  const rows = await read(sdk, EXCLUDED, `contextual_action=${raw(cmd.sys_id)}^channel=${raw(chan.sys_id)}`, 'sys_id', 10);
  const what = `${raw(cmd.name)} on ${raw(chan.name)}`;
  if (off && rows.length) throw errUsage(`${what} is already off. ${NOTHING}`);
  if (!off && !rows.length) throw errUsage(`${what} is already on. ${NOTHING}`);
  return { action: off ? 'command-off' : 'command-on', assistant: null, command: { sys_id: raw(cmd.sys_id), name: raw(cmd.name) }, channel: { sys_id: raw(chan.sys_id), name: raw(chan.name) },
    changes: off ? [{ op: 'insert', table: EXCLUDED, fields: { contextual_action: raw(cmd.sys_id), channel: raw(chan.sys_id) }, describe: `turn ${what} off` }]
      : rows.map(row => ({ op: 'delete', table: EXCLUDED, sys_id: raw(row.sys_id), describe: `turn ${what} back on` })) };
}

// Each change is written in order and read back; the first failure stops the rest, and the result says which wrote.
export async function applyPlan(sdk, plan) {
  const results = [];
  for (const change of plan.changes) {
    const done = { ...change };
    results.push(done);
    try {
      if (change.op === 'insert') done.sys_id = raw((await sdk.create(change.table, change.fields))?.sys_id) || null;
      else if (change.op === 'update') await sdk.update(change.table, change.sys_id, change.fields, { method: 'PATCH' });
      else await sdk.delete(change.table, change.sys_id);
    } catch (error) { done.error = `${error.message}${error?.status === 403 && /ACL/.test(error.message) ? ' Most ACLs on the assistant tables need the virtual_agent_admin role, which admin does not override.' : ''}`; }
    if (!isSysId(done.sys_id ?? '')) { done.error ??= 'no sys_id came back'; done.verified = false; break; }
    const [back] = await read(sdk, change.table, `sys_id=${done.sys_id}`, ['sys_id', ...Object.keys(change.fields || {})].join(','), 1);
    if (change.op === 'delete') done.verified = !back;
    else done.mismatches = back ? Object.entries(change.fields).filter(([key, value]) => (key === 'condition' ? plainCondition(back[key]) : raw(back[key])) !== String(value)).map(([key, value]) => `${key} is ${JSON.stringify(raw(back?.[key]))}, not ${JSON.stringify(String(value))}`) : ['the row is not there'];
    if (change.op !== 'delete') done.verified = !done.mismatches.length;
    if (!done.verified) { done.error ??= change.op === 'delete' ? 'the row is still there' : done.mismatches.join('; '); break; }
  }
  const verified = results.length === plan.changes.length && results.every(r => r.verified);
  return { ...plan, planned: plan.changes.length, changes: results, verified };
}

export function formatWrite(data) {
  if (data.dry_run) return [`Would ${data.changes.map(c => c.describe).join('; ')}.`, ...(data.notes || []), '', `Run: ${data.rerun}`].join('\n');
  const lines = data.changes.map(c => `${c.verified ? 'Done' : 'Not confirmed'}: ${c.describe}${c.sys_id ? ` [${c.sys_id}]` : ''}${c.error ? ` (${c.error})` : ''}`);
  const skipped = data.changes.length < (data.planned ?? data.changes.length) ? [`${data.planned - data.changes.length} later change(s) were not tried.`] : [];
  return [...lines, ...skipped].join('\n');
}
