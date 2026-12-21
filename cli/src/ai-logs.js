// AI logs, read-only: Virtual Agent conversations and the generative AI log, usage log and assist counts.
//
// A conversation (sys_cs_conversation) holds its messages (sys_cs_message.conversation) and the topics it ran
// (sys_cs_conversation_task.conversation, topic_type -> sys_cs_topic); a message's task says which topic it belongs to.
// NLU predictions are open_nlu_predict_intent_feedback rows whose app_document is the conversation's sys_id; their
// audit_log points at open_nlu_predict_log, which extends syslog and rotates, so it is never read here. A generative AI
// call (sys_generative_ai_log) points at its usage row (gen_ai_usage_log -> sys_gen_ai_usage_log, which carries assists),
// its skill (skill_config_id -> sn_nowassist_skill_config) and any conversation; sys_gen_ai_log_detail.gen_ai_log and
// sys_gen_ai_log_metadata.gen_ai_log_id point back at the call. Model configs (sys_generative_ai_model_config) can turn
// logging off or sample it, which is reported, never changed. Assist counts come from the entitlement tables.
//
// Message text, utterances, prompts and responses are personal data: lists and summaries never read them, and one
// call's prompt and response are read only with --content. Read ACLs on these tables override admin in places: the
// role each table needs is named when a read is refused.
import { AppError, CodeAPI, CodeAmbiguous, errNotFoundHint, errUsage, errUsageHint } from './errors.js';
import { assertSafeExactMatch } from './helpers.js';
import { isSysId } from './resolve-record.js';
import { timeClause } from './time-window.js';

const CHILDREN = 500;
const WINDOW = 5000;
const raw = value => String(value && typeof value === 'object' ? value.value ?? '' : value ?? '');
const shown = value => String(value && typeof value === 'object' ? value.display_value ?? value.value ?? '' : value ?? '');
const ref = value => raw(value) ? { sys_id: raw(value), name: shown(value) } : null;
const int = value => /^-?\d+(\.0+)?$/.test(raw(value)) ? Math.trunc(Number(raw(value))) : null;
const num = value => raw(value) !== '' && Number.isFinite(Number(raw(value))) ? Number(raw(value)) : null;
const isOn = value => ['true', '1'].includes(raw(value));

// Who can read each table, from its read ACLs; admin_overrides is off on several, so admin is not always enough.
const ROLES = {
  sys_cs_conversation: 'admin or interaction_admin', sys_cs_message: 'admin or virtual_agent_admin', sys_cs_conversation_task: 'admin, chat_admin or interaction_admin',
  open_nlu_predict_intent_feedback: 'admin, nlu_admin or virtual_agent_admin',
  sys_generative_ai_log: 'admin (a deny-unless ACL admits only admin and maint, so global_genai_admin alone is refused)',
  sys_gen_ai_log_detail: 'admin or global_genai_admin', sys_gen_ai_log_metadata: 'admin or sn_nowassist_admin.nsa_admin', sys_gen_ai_usage_log: 'admin or global_genai_admin',
  sn_entitlement_genai_assist_analytics: 'sn_sub_man.admin (its ACL does not let admin override)', sn_entitlement_genai_assist_counts: 'sn_sub_man.admin (its ACL does not let admin override)',
  license_genai_metadata: 'admin or usage_admin', sys_generative_ai_model_config: 'admin',
};
const PLUGIN = { sys_cs: 'Virtual Agent (Glide Conversation Server) may not be active', open_nlu: 'NLU may not be active', sn_entitlement: 'The Licensing Engine plugin may not be active', license_genai: 'Subscription Management may not be active' };
const denied = (table, status) => {
  const plugin = Object.entries(PLUGIN).find(([prefix]) => table.startsWith(prefix))?.[1] ?? 'Generative AI (Glide OneExtend) may not be active';
  return `${status === 403 ? 'This account cannot read it' : plugin}. Reading ${table} needs ${ROLES[table] ?? 'admin'}.`;
};

function bounds(limit, offset, max = 200) {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > max) throw errUsage(`--limit must be an integer from 1 to ${max}.`);
  if (!Number.isSafeInteger(offset) || offset < 0) throw errUsage('--offset must be a nonnegative integer.');
}
const timeWindow = (since, until) => [timeClause(since), timeClause(until, 'until')].filter(Boolean);
const safe = (value, option) => {
  const text = String(value ?? '').trim();
  if (!text) throw errUsage(`${option} needs a value.`);
  try { assertSafeExactMatch(text); } catch (error) { throw errUsageHint(error.message, `Name it exactly, or by sys_id, in ${option}.`); }
  return text;
};

async function read(sdk, table, query, fields, limit, offset = 0) {
  const params = new URLSearchParams({ sysparm_query: query, sysparm_fields: fields, sysparm_limit: String(limit), sysparm_offset: String(offset), sysparm_display_value: 'all', sysparm_exclude_reference_link: 'true' });
  const rows = await sdk.listStrict(table, params);
  if (rows.some(row => !row || typeof row !== 'object' || Array.isArray(row))) throw new AppError(CodeAPI, `${table} returned malformed rows.`);
  return rows;
}
// The table a command is about: missing or refused is an error that names the role, never an empty log.
async function readMain(sdk, table, ...args) {
  try { return await read(sdk, table, ...args); }
  catch (error) {
    if (![400, 403, 404].includes(error?.status)) throw error;
    throw new AppError(CodeAPI, `${table} could not be read (HTTP ${error.status}).`, denied(table, error.status), error.status, error);
  }
}
// A side table that is missing or refused is reported in warnings and left out.
async function readSide(sdk, warnings, table, ...args) {
  try { return await read(sdk, table, ...args); }
  catch (error) {
    if (![400, 403, 404].includes(error?.status)) throw error;
    warnings.push(`${table} could not be read (HTTP ${error.status}), so it is left out. ${denied(table, error.status)}`);
    return null;
  }
}
const childrenOf = (rows, field, id, table) => {
  if (rows?.some(row => raw(row[field]) !== id)) throw new AppError(CodeAPI, `${table} returned a row that does not belong to ${id}.`);
  return rows;
};
const page = (rows, limit, offset) => ({ rows: rows.slice(0, limit), pagination: { limit, offset, has_more: rows.length > limit, next_offset: rows.length > limit ? offset + limit : null } });

// A name or sys_id to one sys_id: --user, --topic, --channel, --skill.
async function resolve(sdk, { table, fields, text, option, what, hint }) {
  if (isSysId(text)) return text;
  for (const field of fields) {
    const rows = await readMain(sdk, table, `${field}=${text}`, `sys_id,${field}`, 21);
    if (rows.length > 1) throw new AppError(CodeAmbiguous, `${rows.length > 20 ? 'More than 20' : rows.length} ${what.toLowerCase()}s are named "${text}". Name one by sys_id in ${option}.`, rows.slice(0, 20).map(row => `${raw(row.sys_id)}  ${raw(row[field])}`).join('\n'));
    if (rows.length) return raw(rows[0].sys_id);
  }
  throw errNotFoundHint(what, text, hint);
}

// ---- conversations

const CONVERSATION_FIELDS = 'sys_id,sys_created_on,state,topic,vendor,device_type,conversation_type,consumer.user_id,live_agent_transfer_time,conversation_completed,model_type';
const conversationView = row => ({ sys_id: raw(row.sys_id), created: raw(row.sys_created_on), state: raw(row.state), topic: shown(row.topic), topic_id: raw(row.topic), channel: shown(row.vendor),
  device_type: raw(row.device_type), user: shown(row['consumer.user_id']), user_id: raw(row['consumer.user_id']), live_agent_transfer: raw(row.live_agent_transfer_time), completed: raw(row.conversation_completed) });

export async function listConversations(sdk, { since, until, user, topic, channel, state, limit = 50, offset = 0 } = {}) {
  bounds(limit, offset);
  const query = timeWindow(since, until);
  // Every option is checked before the first request.
  const [stateText, userText, topicText, channelText] = [[state, '--state'], [user, '--user'], [topic, '--topic'], [channel, '--channel']].map(([value, option]) => value === undefined ? undefined : safe(value, option));
  if (stateText !== undefined) query.push(`state=${stateText}`);
  if (userText !== undefined) query.push(`consumer.user_id=${await resolve(sdk, { table: 'sys_user', fields: ['user_name'], text: userText, option: '--user', what: 'User', hint: 'Name the user by user_name or sys_id.' })}`);
  if (topicText !== undefined) query.push(`topic=${await resolve(sdk, { table: 'sys_cs_topic', fields: ['name', 'title'], text: topicText, option: '--topic', what: 'Topic', hint: 'jsn records list --table sys_cs_topic --fields name,title lists them.' })}`);
  if (channelText !== undefined) query.push(`vendor=${await resolve(sdk, { table: 'sys_cs_vendor', fields: ['name'], text: channelText, option: '--channel', what: 'Channel', hint: 'jsn records list --table sys_cs_vendor --fields name lists them.' })}`);
  const { rows, pagination } = page(await readMain(sdk, 'sys_cs_conversation', [...query, 'ORDERBYDESCsys_created_on'].join('^'), CONVERSATION_FIELDS, limit + 1, offset), limit, offset);
  const records = rows.map(conversationView);
  return { query: query.join('^'), columns: Object.keys(conversationView({})), records, count: records.length, handoffs: records.filter(row => row.live_agent_transfer).length, pagination };
}

// A message payload is JSON from the conversation server; its text is the first string under value, label, text or message.
export function messageText(payload) {
  const text = raw(payload);
  let parsed;
  try { parsed = JSON.parse(text); } catch { return text; }
  if (typeof parsed === 'string') return parsed;
  for (const key of ['value', 'label', 'text', 'message']) if (typeof parsed?.[key] === 'string' && parsed[key]) return parsed[key];
  return text;
}

export async function showConversation(sdk, id) {
  const text = safe(id, 'the conversation');
  if (!isSysId(text)) throw errUsage('Name the conversation by sys_id. jsn ailogs conversations lists them.');
  const [row] = await readMain(sdk, 'sys_cs_conversation', `sys_id=${text}`, `${CONVERSATION_FIELDS},context_profile`, 1);
  if (!row) throw errNotFoundHint('Conversation', text, 'jsn ailogs conversations lists them.');
  if (raw(row.sys_id) !== text) throw new AppError(CodeAPI, `sys_cs_conversation returned ${raw(row.sys_id)} for ${text}.`);
  const warnings = [], conversation = { ...conversationView(row), setup: shown(row.context_profile) };
  const cut = (rows, table) => { if (rows?.length > CHILDREN) warnings.push(`Only the first ${CHILDREN} ${table} rows are shown.`); return rows?.slice(0, CHILDREN) ?? null; };

  const tasks = cut(childrenOf(await readSide(sdk, warnings, 'sys_cs_conversation_task', `conversation=${text}^ORDERBYsys_created_on`, 'sys_id,conversation,sys_created_on,topic_type,state,calling_task', CHILDREN + 1), 'conversation', text, 'sys_cs_conversation_task'), 'sys_cs_conversation_task');
  const topics = (tasks ?? []).map(task => ({ sys_id: raw(task.sys_id), started: raw(task.sys_created_on), topic: shown(task.topic_type), topic_id: raw(task.topic_type), state: raw(task.state), called_by: raw(task.calling_task) || null }));
  const topicOf = new Map(topics.map(task => [task.sys_id, task.topic]));
  const messageRows = cut(childrenOf(await readMain(sdk, 'sys_cs_message', `conversation=${text}^ORDERBYsequence^ORDERBYsys_created_on`, 'sys_id,conversation,sequence,sys_created_on,direction,sender,is_agent,is_bot_message,message_type,status,task,is_sensitive,payload', CHILDREN + 1), 'conversation', text, 'sys_cs_message'), 'sys_cs_message');
  const messages = messageRows.map(message => ({ sys_id: raw(message.sys_id), sequence: int(message.sequence), time: raw(message.sys_created_on), direction: raw(message.direction),
    from: isOn(message.is_agent) ? 'live agent' : isOn(message.is_bot_message) ? 'bot' : raw(message.direction) === 'inbound' ? 'user' : raw(message.sender) || 'system',
    type: raw(message.message_type), status: raw(message.status), topic: topicOf.get(raw(message.task)) ?? (shown(message.task) || null),
    // A message the conversation server marked sensitive keeps its text on the instance.
    ...(isOn(message.is_sensitive) ? { sensitive: true, text: null } : { text: messageText(message.payload) }) }));
  const predictionRows = cut(childrenOf(await readSide(sdk, warnings, 'open_nlu_predict_intent_feedback', `app_document=${text}^ORDERBYsys_created_on`, 'sys_id,app_document,sys_created_on,utterance,prediction,confidence,selected,auto_selected,model_name,topic_switched,error', CHILDREN + 1), 'app_document', text, 'open_nlu_predict_intent_feedback'), 'open_nlu_predict_intent_feedback');
  const predictions = (predictionRows ?? []).map(p => ({ sys_id: raw(p.sys_id), time: raw(p.sys_created_on), utterance: raw(p.utterance), intent: raw(p.prediction), confidence: num(p.confidence), selected: isOn(p.selected), auto_selected: isOn(p.auto_selected),
    model: raw(p.model_name), switched_to: shown(p.topic_switched) || null, error: raw(p.error) || null }));
  const callRows = childrenOf(await readSide(sdk, warnings, 'sys_generative_ai_log', `conversation=${text}^ORDERBYsys_created_on`, 'sys_id,conversation,sys_created_on,status,skill_config_id,model_name,prompt_token_count,response_token_count,error_code', CHILDREN + 1), 'conversation', text, 'sys_generative_ai_log');
  const genai_calls = (cut(callRows, 'sys_generative_ai_log') ?? []).map(call => ({ sys_id: raw(call.sys_id), time: raw(call.sys_created_on), status: raw(call.status), skill: shown(call.skill_config_id) || null, model: raw(call.model_name),
    prompt_tokens: int(call.prompt_token_count), response_tokens: int(call.response_token_count), error_code: raw(call.error_code) || null }));
  const handoff = conversation.live_agent_transfer ? { requested: conversation.live_agent_transfer, agent_messages: messages.filter(message => message.from === 'live agent').length } : null;
  return { conversation, handoff, topics, messages, predictions, genai_calls, warnings };
}

// ---- conversation stats

const groups = result => {
  const list = Array.isArray(result?.groups) ? result.groups : Array.isArray(result) ? result : null;
  if (!list) throw new AppError(CodeAPI, 'The aggregate API returned a malformed response.');
  return list;
};
const groupRows = result => groups(result).map(group => {
  if (!group || typeof group !== 'object' || !Array.isArray(group.groupby_fields)) throw new AppError(CodeAPI, 'The aggregate API returned a malformed group.');
  return { ...Object.fromEntries(group.groupby_fields.map(field => [field.field, raw(field.value)])), count: int(group.stats?.count) ?? 0 };
});
async function aggregate(sdk, table, options) {
  try { return groupRows(await sdk.aggregate(table, options)); }
  catch (error) {
    if (![400, 403, 404].includes(error?.status)) throw error;
    throw new AppError(CodeAPI, `${table} could not be counted (HTTP ${error.status}).`, denied(table, error.status), error.status, error);
  }
}
const FAILED = ['faulted', 'canceled'];

export async function conversationStats(sdk, { since = '7d', until } = {}) {
  const query = timeWindow(since, until).join('^'), warnings = [];
  const states = await aggregate(sdk, 'sys_cs_conversation', { query, groupBy: ['state'] });
  const handoffs = await aggregate(sdk, 'sys_cs_conversation', { query: [query, 'live_agent_transfer_timeISNOTEMPTY'].filter(Boolean).join('^'), groupBy: ['state'] });
  const runs = await aggregate(sdk, 'sys_cs_conversation_task', { query, groupBy: ['topic_type', 'state'] });
  const ids = [...new Set(runs.map(run => run.topic_type).filter(isSysId))];
  const names = new Map(((ids.length ? await readSide(sdk, warnings, 'sys_cs_topic', `sys_idIN${ids.join(',')}`, 'sys_id,name,title', ids.length) : []) ?? []).map(row => [raw(row.sys_id), raw(row.title) || raw(row.name)]));
  const topics = new Map();
  for (const run of runs) {
    const topic = topics.get(run.topic_type) ?? { topic_id: run.topic_type, name: names.get(run.topic_type) ?? (run.topic_type ? null : '(none)'), runs: 0, states: {} };
    topic.runs += run.count;
    topic.states[run.state || '(empty)'] = (topic.states[run.state || '(empty)'] ?? 0) + run.count;
    topics.set(run.topic_type, topic);
  }
  const list = [...topics.values()].map(topic => ({ ...topic, fallback: /fallback/i.test(topic.name ?? '') })).sort((a, b) => b.runs - a.runs || String(a.name).localeCompare(String(b.name)));
  const by_state = Object.fromEntries(states.map(row => [row.state || '(empty)', row.count]));
  const total = states.reduce((sum, row) => sum + row.count, 0);
  return { query, conversations: total, by_state, failed: FAILED.reduce((sum, state) => sum + (by_state[state] ?? 0), 0), handoffs: handoffs.reduce((sum, row) => sum + row.count, 0),
    fallback_runs: list.filter(topic => topic.fallback).reduce((sum, topic) => sum + topic.runs, 0), topics: list, warnings };
}

// ---- generative AI calls

const CALL_FIELDS = 'sys_id,sys_created_on,status,skill_config_id,definition,model_name,model_version,prompt_token_count,response_token_count,reasoning_token_count,time_taken,error_code,source,external,gen_ai_usage_log,conversation';
const callView = row => ({ sys_id: raw(row.sys_id), created: raw(row.sys_created_on), status: raw(row.status), skill: shown(row.skill_config_id), skill_id: raw(row.skill_config_id), capability: shown(row.definition),
  model: raw(row.model_name), model_version: raw(row.model_version), prompt_tokens: int(row.prompt_token_count), response_tokens: int(row.response_token_count), reasoning_tokens: int(row.reasoning_token_count),
  time_taken: int(row.time_taken), error_code: raw(row.error_code), source: raw(row.source), external: isOn(row.external), usage_log: raw(row.gen_ai_usage_log), conversation: raw(row.conversation) });
const failed = call => Boolean(call.error_code) || /error|fail/i.test(call.status);

// Model configs whose logging is off or sampled: the log under-counts their calls.
async function loggingGaps(sdk, warnings) {
  const rows = await readSide(sdk, warnings, 'sys_generative_ai_model_config', 'active=true^logging_enabled=false^ORlog_sampling_percentage<100', 'sys_id,model,logging_enabled,log_sampling_percentage', 51);
  const gaps = (rows ?? []).slice(0, 50).map(row => ({ model: raw(row.model), logging_enabled: isOn(row.logging_enabled), sampling: int(row.log_sampling_percentage) }));
  if (gaps.length) warnings.push(`Logging is off or sampled for ${gaps.map(gap => gap.logging_enabled ? `${gap.model} (${gap.sampling}% sampled)` : `${gap.model} (off)`).join(', ')}, so calls through ${gaps.length === 1 ? 'it' : 'them'} are missing from the log.`);
  return gaps;
}

export async function listCalls(sdk, { since, until, skill, model, status, source, conversation, errors = false, limit = 50, offset = 0 } = {}) {
  bounds(limit, offset);
  const query = timeWindow(since, until);
  // Every option is checked before the first request.
  const skillText = skill === undefined ? undefined : safe(skill, '--skill');
  const exact = [['model_name', model, '--model'], ['status', status, '--status'], ['source', source, '--source']].filter(([, value]) => value !== undefined).map(([field, value, option]) => `${field}=${safe(value, option)}`);
  if (conversation !== undefined && !isSysId(String(conversation))) throw errUsage('--conversation takes a conversation sys_id.');
  if (skillText !== undefined) query.push(`skill_config_id=${await resolve(sdk, { table: 'sn_nowassist_skill_config', fields: ['name'], text: skillText, option: '--skill', what: 'Skill', hint: 'jsn records list --table sn_nowassist_skill_config --fields name lists them.' })}`);
  query.push(...exact);
  if (conversation !== undefined) query.push(`conversation=${conversation}`);
  if (errors) query.push('error_codeISNOTEMPTY^ORerrorISNOTEMPTY');
  const { rows, pagination } = page(await readMain(sdk, 'sys_generative_ai_log', [...query, 'ORDERBYDESCsys_created_on'].join('^'), CALL_FIELDS, limit + 1, offset), limit, offset);
  const warnings = [];
  const records = rows.map(callView);
  const logging = await loggingGaps(sdk, warnings);
  return { query: query.join('^'), columns: Object.keys(callView({})), records, count: records.length, errors: records.filter(failed).length, logging, warnings, pagination };
}

const CONTENT = ['prompt', 'response', 'edited_response', 'untranslated_prompt', 'additional_data', 'output_metadata'];
export async function showCall(sdk, id, { content = false } = {}) {
  const text = safe(id, 'the call');
  if (!isSysId(text)) throw errUsage('Name the call by its sys_generative_ai_log sys_id. jsn ailogs calls lists them.');
  // Without --content the prompt, response and detail context are never requested.
  const [row] = await readMain(sdk, 'sys_generative_ai_log', `sys_id=${text}`, `${CALL_FIELDS},error,started_at,completed_at,caller,target_language,feedback,feedback_timestamp,prompt_config_id,derived_scope,metadata_table,metadata_document${content ? `,${CONTENT.join(',')}` : ''}`, 1);
  if (!row) throw errNotFoundHint('Generative AI call', text, 'jsn ailogs calls lists them.');
  if (raw(row.sys_id) !== text) throw new AppError(CodeAPI, `sys_generative_ai_log returned ${raw(row.sys_id)} for ${text}.`);
  const warnings = [];
  const call = { ...callView(row), error: raw(row.error) || null, started: raw(row.started_at), completed: raw(row.completed_at), caller: raw(row.caller), target_language: raw(row.target_language),
    feedback: raw(row.feedback) || null, feedback_time: raw(row.feedback_timestamp) || null, prompt_config: ref(row.prompt_config_id), scope: shown(row.derived_scope),
    record: raw(row.metadata_document) ? { table: raw(row.metadata_table), sys_id: raw(row.metadata_document) } : null };
  const body = content ? Object.fromEntries(CONTENT.map(field => [field, raw(row[field])])) : null;
  const detailRows = childrenOf(await readSide(sdk, warnings, 'sys_gen_ai_log_detail', `gen_ai_log=${text}^ORDERBYsys_created_on`, `sys_id,gen_ai_log,sys_created_on${content ? ',context' : ''}`, CHILDREN + 1), 'gen_ai_log', text, 'sys_gen_ai_log_detail');
  if (detailRows?.length > CHILDREN) warnings.push(`Only the first ${CHILDREN} sys_gen_ai_log_detail rows are shown.`);
  const details = detailRows?.slice(0, CHILDREN).map(detail => ({ sys_id: raw(detail.sys_id), time: raw(detail.sys_created_on), ...(content ? { context: raw(detail.context) } : {}) })) ?? null;
  const metadataRows = childrenOf(await readSide(sdk, warnings, 'sys_gen_ai_log_metadata', `gen_ai_log_id=${text}`, 'sys_id,gen_ai_log_id,status,model_name,model_version,prompt_token_count,response_token_count,reasoning_token_count,time_taken,error_code,source', 11), 'gen_ai_log_id', text, 'sys_gen_ai_log_metadata');
  const metadata = metadataRows?.slice(0, 10).map(m => ({ sys_id: raw(m.sys_id), status: raw(m.status), model: raw(m.model_name), model_version: raw(m.model_version), prompt_tokens: int(m.prompt_token_count), response_tokens: int(m.response_token_count),
    reasoning_tokens: int(m.reasoning_token_count), time_taken: int(m.time_taken), error_code: raw(m.error_code) || null, source: raw(m.source) })) ?? null;
  let usage = null;
  if (isSysId(call.usage_log)) {
    const [u] = await readSide(sdk, warnings, 'sys_gen_ai_usage_log', `sys_id=${call.usage_log}`, 'sys_id,assists,trial_assists,status,strategy,execution_type,feature,skill_config_id,license_name,plugin_name,user,started_at,completed_at', 1) ?? [];
    if (u && raw(u.sys_id) !== call.usage_log) throw new AppError(CodeAPI, `sys_gen_ai_usage_log returned ${raw(u.sys_id)} for ${call.usage_log}.`);
    if (u) usage = { sys_id: raw(u.sys_id), assists: int(u.assists), trial_assists: int(u.trial_assists), status: raw(u.status), strategy: raw(u.strategy), execution_type: raw(u.execution_type), feature: shown(u.feature), skill: shown(u.skill_config_id),
      license: raw(u.license_name), plugin: raw(u.plugin_name), user: shown(u.user), started: raw(u.started_at), completed: raw(u.completed_at) };
    else if (!warnings.some(text => text.startsWith('sys_gen_ai_usage_log'))) warnings.push(`Its usage log ${call.usage_log} was not found.`);
  }
  return { call, content: body, details, metadata, usage, warnings };
}

// ---- usage summary

const BY = ['skill', 'model', 'day'];
const USAGE_COLUMNS = ['key', 'name', 'calls', 'errors', 'prompt_tokens', 'response_tokens', 'reasoning_tokens', 'assists', 'trial_assists', 'usage_rows', 'average_time_taken'];
export async function usageSummary(sdk, { since = '7d', until, by = 'skill' } = {}) {
  if (!BY.includes(by)) throw errUsage('--by must be skill, model or day.');
  const query = timeWindow(since, until), warnings = [];
  const logs = await readMain(sdk, 'sys_generative_ai_log', [...query, 'ORDERBYDESCsys_created_on'].join('^'), 'sys_id,sys_created_on,status,skill_config_id,model_name,prompt_token_count,response_token_count,reasoning_token_count,time_taken,error_code,gen_ai_usage_log', WINDOW + 1);
  const usage = await readSide(sdk, warnings, 'sys_gen_ai_usage_log', [...query, 'ORDERBYDESCsys_created_on'].join('^'), 'sys_id,sys_created_on,skill_config_id,feature,assists,trial_assists,status', WINDOW + 1);
  for (const [rows, table] of [[logs, 'sys_generative_ai_log'], [usage, 'sys_gen_ai_usage_log']]) if (rows?.length > WINDOW) warnings.push(`Only the newest ${WINDOW} ${table} rows in the window were read, so the totals are low. Narrow --since or --until.`);
  const calls = logs.slice(0, WINDOW).map(callView), uses = usage?.slice(0, WINDOW) ?? [];
  // A usage row has no model: it takes the model of the logged call that points at it.
  const modelOf = new Map(calls.filter(call => call.usage_log).map(call => [call.usage_log, call.model]));
  const day = value => [raw(value).slice(0, 10), raw(value).slice(0, 10)];
  const callKey = call => by === 'model' ? [call.model, call.model] : by === 'skill' ? [call.skill_id, call.skill] : day(call.created);
  const useKey = row => by === 'model' ? (model => [model ?? '', model ?? '(no logged call)'])(modelOf.get(raw(row.sys_id))) : by === 'skill' ? [raw(row.skill_config_id), shown(row.skill_config_id)] : day(row.sys_created_on);
  const table = new Map();
  const entry = ([id, name]) => {
    if (!table.has(id)) table.set(id, { key: id, name: name || '(none)', calls: 0, errors: 0, prompt_tokens: 0, response_tokens: 0, reasoning_tokens: 0, assists: 0, trial_assists: 0, usage_rows: 0, time: 0, timed: 0 });
    return table.get(id);
  };
  for (const call of calls) {
    const e = entry(callKey(call));
    e.calls++; if (failed(call)) e.errors++;
    e.prompt_tokens += call.prompt_tokens ?? 0; e.response_tokens += call.response_tokens ?? 0; e.reasoning_tokens += call.reasoning_tokens ?? 0;
    if (call.time_taken !== null) { e.time += call.time_taken; e.timed++; }
  }
  for (const row of uses) { const e = entry(useKey(row)); e.usage_rows++; e.assists += int(row.assists) ?? 0; e.trial_assists += int(row.trial_assists) ?? 0; }
  const records = [...table.values()].map(({ time, timed, ...e }) => ({ ...e, average_time_taken: timed ? Math.round(time / timed) : null }))
    .sort((a, b) => by === 'day' ? b.key.localeCompare(a.key) : b.calls - a.calls || b.assists - a.assists || a.name.localeCompare(b.name));
  const sum = field => records.reduce((total, e) => total + e[field], 0);
  const logging = await loggingGaps(sdk, warnings);
  return { query: query.join('^'), by, columns: USAGE_COLUMNS, records, totals: { calls: sum('calls'), errors: sum('errors'), prompt_tokens: sum('prompt_tokens'), response_tokens: sum('response_tokens'), reasoning_tokens: sum('reasoning_tokens'), assists: sum('assists'), trial_assists: sum('trial_assists') }, logging, warnings };
}

// ---- assist counts

export async function assistCounts(sdk, { limit = 10 } = {}) {
  bounds(limit, 0, 100);
  const warnings = [];
  const syncs = (await readMain(sdk, 'sn_entitlement_genai_assist_analytics', 'ORDERBYDESClast_sync^ORDERBYDESCsys_created_on', 'sys_id,last_sync,total_assists,total_purchase_count', limit))
    .map(row => ({ sys_id: raw(row.sys_id), last_sync: raw(row.last_sync), total_assists: num(row.total_assists), total_purchase_count: num(row.total_purchase_count) }));
  const accruals = (await readSide(sdk, warnings, 'sn_entitlement_genai_assist_counts', 'ORDERBYDESCaccrual_time^ORDERBYDESCsys_created_on', 'sys_id,accrual_time,total_assists,aggregation_type,sys_created_on', limit) ?? [])
    .map(row => ({ sys_id: raw(row.sys_id), accrual_time: raw(row.accrual_time) || null, total_assists: num(row.total_assists), aggregation_type: raw(row.aggregation_type) || null, created: raw(row.sys_created_on) }));
  const rateRows = await readSide(sdk, warnings, 'license_genai_metadata', 'ORDERBYfeature', 'sys_id,feature,feature_id,assist,tier', 201);
  if (rateRows?.length > 200) warnings.push('Only the first 200 license_genai_metadata rows are shown.');
  const rates = rateRows?.slice(0, 200).map(row => ({ feature: raw(row.feature), feature_id: raw(row.feature_id), assists_per_use: int(row.assist), tier: raw(row.tier) })) ?? null;
  if (!syncs.length) warnings.push(`No assist sync is readable by this account: there may be none, or row ACLs hide them. Reading them needs ${ROLES.sn_entitlement_genai_assist_analytics}.`);
  return { latest: syncs[0] ?? null, syncs, accruals, rates, warnings };
}

// ---- human output

const fmt = value => value === null || value === undefined || value === '' ? '-' : value;
const more = data => data.pagination?.has_more ? `; more from --offset ${data.pagination.next_offset}` : '';

export function formatConversations(data) {
  const lines = data.records.map(c => `${c.created} UTC  ${c.sys_id}  ${c.state || '-'}  ${c.topic || '(no topic)'}  ${c.channel || '-'}${c.device_type ? `/${c.device_type}` : ''}  ${c.user || '-'}${c.live_agent_transfer ? '  handed to a live agent' : ''}`);
  lines.push(`${lines.length ? '\n' : ''}${data.count} conversation(s), ${data.handoffs} handed to a live agent${more(data)}. Message text is shown only by jsn ailogs conversation <sys_id>.`);
  return lines.join('\n');
}

export function formatConversation(data) {
  const c = data.conversation;
  const lines = [`Conversation ${c.sys_id}: ${c.state || '-'}, started ${c.created} UTC${c.completed ? `, completed ${c.completed} UTC` : ''}`, `  User ${c.user || '-'}; channel ${c.channel || '-'}${c.device_type ? `/${c.device_type}` : ''}; topic ${c.topic || '-'}`];
  if (data.handoff) lines.push(`  Handed to a live agent at ${data.handoff.requested} UTC; ${data.handoff.agent_messages} live agent message(s)`);
  lines.push(...data.warnings.map(text => `! ${text}`), '', `Topics run (${data.topics.length})`);
  for (const t of data.topics) lines.push(`  ${t.started} UTC  ${t.topic || '-'}: ${t.state || '-'}${t.called_by ? ' (called by another topic)' : ''}`);
  lines.push(`Messages (${data.messages.length})`);
  for (const m of data.messages) lines.push(`  ${fmt(m.sequence)} ${m.time} UTC ${m.from}${m.topic ? ` [${m.topic}]` : ''}: ${m.sensitive ? '(marked sensitive, not shown)' : String(m.text).replace(/\s+/g, ' ').slice(0, 300)}`);
  lines.push(`NLU predictions (${data.predictions.length})`);
  for (const p of data.predictions) lines.push(`  ${p.time} UTC "${p.utterance}" -> ${p.intent || '(no intent)'} ${p.confidence ?? '?'}${p.selected ? ', selected' : ''}${p.auto_selected ? ', auto-selected' : ''}${p.switched_to ? `, switched to ${p.switched_to}` : ''}${p.error ? `, error ${p.error}` : ''}`);
  lines.push(`Generative AI calls (${data.genai_calls.length})`);
  for (const g of data.genai_calls) lines.push(`  ${g.time} UTC ${g.sys_id} ${g.skill || '-'} ${g.model || '-'}: ${g.status || '-'}${g.error_code ? `, error ${g.error_code}` : ''}`);
  return lines.join('\n');
}

export function formatStats(data) {
  const lines = [`${data.conversations} conversation(s) in the window: ${Object.entries(data.by_state).map(([state, count]) => `${count} ${state}`).join(', ') || 'none'}`,
    `${data.failed} faulted or canceled, ${data.handoffs} handed to a live agent, ${data.fallback_runs} fallback topic run(s)`];
  if (data.topics.length) lines.push('', 'Topics run');
  for (const t of data.topics) lines.push(`  ${t.runs}  ${t.name ?? t.topic_id}${t.fallback ? ' (fallback)' : ''}: ${Object.entries(t.states).map(([state, count]) => `${count} ${state}`).join(', ')}`);
  lines.push(...data.warnings.map(text => `! ${text}`));
  return lines.join('\n');
}

export function formatCalls(data) {
  const lines = data.records.map(c => `${c.created} UTC  ${c.sys_id}  ${c.skill || '-'}  ${c.model || '-'}  ${c.status || '-'}  tokens ${fmt(c.prompt_tokens)}/${fmt(c.response_tokens)}  time ${fmt(c.time_taken)}${c.error_code ? `  error ${c.error_code}` : ''}`);
  lines.push(...data.warnings.map(text => `! ${text}`));
  lines.push(`${lines.length ? '\n' : ''}${data.count} call(s), ${data.errors} with an error${more(data)}. Prompts and responses are shown only by jsn ailogs call <sys_id> --content.`);
  return lines.join('\n');
}

export function formatCall(data) {
  const c = data.call;
  const lines = [`Call ${c.sys_id}: ${c.status || '-'}, ${c.created} UTC`, `  Skill ${c.skill || '-'}; capability ${c.capability || '-'}; model ${c.model || '-'}${c.model_version ? ` ${c.model_version}` : ''}${c.external ? ' (external)' : ''}`,
    `  Tokens: prompt ${fmt(c.prompt_tokens)}, response ${fmt(c.response_tokens)}, reasoning ${fmt(c.reasoning_tokens)}; time taken ${fmt(c.time_taken)}; started ${fmt(c.started)}, completed ${fmt(c.completed)}`,
    `  Source ${fmt(c.source)}; caller ${fmt(c.caller)}${c.record ? `; record ${c.record.table} ${c.record.sys_id}` : ''}${c.conversation ? `; conversation ${c.conversation}` : ''}${c.feedback ? `; feedback ${c.feedback}` : ''}`];
  if (c.error_code || c.error) lines.push(`  Error ${c.error_code || ''} ${c.error || ''}`.trimEnd());
  if (data.usage) lines.push(`  Usage: ${fmt(data.usage.assists)} assist(s), ${fmt(data.usage.trial_assists)} trial; feature ${fmt(data.usage.feature)}; ${data.usage.status || '-'}; user ${fmt(data.usage.user)}`);
  for (const m of data.metadata ?? []) lines.push(`  Metadata ${m.sys_id}: ${m.status || '-'} ${m.model || '-'}${m.error_code ? `, error ${m.error_code}` : ''}`);
  lines.push(`  Detail rows: ${data.details?.length ?? 'unreadable'}`, ...data.warnings.map(text => `! ${text}`));
  if (data.content) for (const [field, value] of Object.entries(data.content)) if (value) lines.push('', `${field}:`, value);
  if (!data.content) lines.push('', 'The prompt, response and detail context were not read; add --content to show them.');
  return lines.join('\n');
}

export function formatUsage(data) {
  const lines = data.records.map(e => `${e.name}: ${e.calls} call(s), ${e.errors} error(s), tokens ${e.prompt_tokens}/${e.response_tokens}${e.reasoning_tokens ? `/${e.reasoning_tokens}` : ''}, ${e.assists} assist(s)${e.trial_assists ? ` + ${e.trial_assists} trial` : ''}, average time ${fmt(e.average_time_taken)}`);
  const t = data.totals;
  lines.push(...data.warnings.map(text => `! ${text}`));
  lines.push(`${lines.length ? '\n' : ''}By ${data.by}: ${t.calls} call(s), ${t.errors} error(s), ${t.prompt_tokens} prompt and ${t.response_tokens} response tokens, ${t.assists} assist(s).`);
  return lines.join('\n');
}

export function formatAssists(data) {
  const l = data.latest;
  const lines = [l ? `Last sync ${l.last_sync} UTC: ${fmt(l.total_assists)} assist(s) counted, ${fmt(l.total_purchase_count)} purchased` : 'No assist sync is readable.'];
  if (data.syncs.length) lines.push('', 'Syncs', ...data.syncs.map(s => `  ${s.last_sync} UTC  ${fmt(s.total_assists)} assists, ${fmt(s.total_purchase_count)} purchased`));
  if (data.accruals.length) lines.push('Accruals', ...data.accruals.map(a => `  ${a.accrual_time ?? `(no accrual time, created ${a.created})`}  ${fmt(a.total_assists)} assists${a.aggregation_type ? ` (${a.aggregation_type})` : ''}`));
  if (data.rates?.length) lines.push(`Assists per use (${data.rates.length})`, ...data.rates.map(r => `  ${r.feature}: ${fmt(r.assists_per_use)}${r.tier ? ` (${r.tier})` : ''}`));
  lines.push(...data.warnings.map(text => `! ${text}`));
  return lines.join('\n');
}
