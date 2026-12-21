import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createYamlWorkflowMock, failure, json } from './helpers/yaml-workflow-mock.js';
import { rankedDiscoveries } from '../src/commands/find.js';
import { buildCLI } from '../src/cli.js';

const id = n => n.toString(16).padStart(32, '0');
const ref = (value, display) => ({ value, display_value: display });
const [CONV, OTHER, TOPIC, FALLBACK, TASK1, TASK2, USER, VENDOR, SKILL, CALL, CALL2, USAGE, USAGE2] = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13].map(id);
const conversation = (sys_id, extra) => ({ sys_id, sys_created_on: '2026-12-20 01:00:00', state: 'completed', topic: ref(TOPIC, 'Reset password'), vendor: ref(VENDOR, 'Slack'), device_type: 'web',
  conversation_type: 'interactive', 'consumer.user_id': ref(USER, 'Abel Tuter'), live_agent_transfer_time: '', conversation_completed: '2026-12-20 01:05:00', model_type: 'nlu_keyword', context_profile: '', ...extra });
const call = (sys_id, extra) => ({ sys_id, sys_created_on: '2026-12-20 02:00:00', status: 'success', skill_config_id: ref(SKILL, 'Incident summarisation'), definition: ref(id(90), 'Summarise'), model_name: 'gpt-4o',
  model_version: '2024-08', prompt_token_count: '900', response_token_count: '120', reasoning_token_count: '', time_taken: '1500', error_code: '', source: 'now_assist_panel', external: 'true', gen_ai_usage_log: USAGE, conversation: '',
  prompt: 'Summarise INC0010001 for Abel', response: 'The VPN fails', edited_response: '', untranslated_prompt: '', additional_data: '', output_metadata: '', error: '', started_at: '2026-12-20 02:00:00', completed_at: '2026-12-20 02:00:02',
  caller: 'sn_incident', target_language: 'en', feedback: '', feedback_timestamp: '', prompt_config_id: '', derived_scope: ref('global', 'Global'), metadata_table: 'incident', metadata_document: id(91), ...extra });

const TABLES = {
  sys_cs_conversation: [conversation(CONV, { state: 'faulted', live_agent_transfer_time: '2026-12-20 01:03:00' }), conversation(OTHER)],
  sys_cs_message: [
    { sys_id: id(20), conversation: CONV, sequence: '1', sys_created_on: '2026-12-20 01:00:01', direction: 'inbound', sender: 'abel', is_agent: 'false', is_bot_message: 'false', message_type: 'text', status: 'received', task: TASK1, is_sensitive: 'false', payload: '{"value":"I forgot my password"}' },
    { sys_id: id(21), conversation: CONV, sequence: '2', sys_created_on: '2026-12-20 01:00:02', direction: 'outbound', sender: 'bot', is_agent: 'false', is_bot_message: 'true', message_type: 'text', status: 'delivered', task: TASK1, is_sensitive: 'false', payload: '{"uiType":"OutputText","label":"What is your employee number?"}' },
    { sys_id: id(22), conversation: CONV, sequence: '3', sys_created_on: '2026-12-20 01:00:03', direction: 'inbound', sender: 'abel', is_agent: 'false', is_bot_message: 'false', message_type: 'text', status: 'received', task: TASK2, is_sensitive: 'true', payload: '{"value":"E12345"}' },
    { sys_id: id(23), conversation: CONV, sequence: '4', sys_created_on: '2026-12-20 01:03:30', direction: 'outbound', sender: 'beth', is_agent: 'true', is_bot_message: 'false', message_type: 'text', status: 'delivered', task: '', is_sensitive: 'false', payload: 'plain words' },
  ],
  sys_cs_conversation_task: [{ sys_id: TASK1, conversation: CONV, sys_created_on: '2026-12-20 01:00:01', topic_type: ref(TOPIC, 'Reset password'), state: 'completed', calling_task: '' },
    { sys_id: TASK2, conversation: CONV, sys_created_on: '2026-12-20 01:00:03', topic_type: ref(FALLBACK, 'Fallback Topic.'), state: 'faulted', calling_task: TASK1 }],
  open_nlu_predict_intent_feedback: [{ sys_id: id(30), app_document: CONV, sys_created_on: '2026-12-20 01:00:01', utterance: 'I forgot my password', prediction: 'Reset password', confidence: '0.91', selected: 'true', auto_selected: 'true', model_name: 'ITSM model', topic_switched: '', error: '' }],
  sys_generative_ai_log: [call(CALL, { conversation: CONV }), call(CALL2, { sys_created_on: '2026-12-19 03:00:00', status: 'error', error_code: '429', error: 'Rate limited', model_name: 'claude', skill_config_id: '', gen_ai_usage_log: USAGE2, prompt_token_count: '50', response_token_count: '0', time_taken: '' })],
  sys_gen_ai_log_detail: [{ sys_id: id(40), gen_ai_log: CALL, sys_created_on: '2026-12-20 02:00:01', context: '{"step":"retrieve INC0010001"}' }],
  sys_gen_ai_log_metadata: [{ sys_id: id(41), gen_ai_log_id: CALL, status: 'success', model_name: 'gpt-4o', model_version: '2024-08', prompt_token_count: '900', response_token_count: '120', reasoning_token_count: '', time_taken: '1500', error_code: '', source: 'now_assist_panel' }],
  sys_gen_ai_usage_log: [{ sys_id: USAGE, sys_created_on: '2026-12-20 02:00:02', skill_config_id: ref(SKILL, 'Incident summarisation'), feature: ref(id(92), 'Incident'), assists: '1', trial_assists: '0', status: 'completed', strategy: 'CAPABILITY_EXECUTION', execution_type: '', license_name: 'ITSM Pro Plus', plugin_name: 'sn_itsm_gen_ai', user: ref(USER, 'Abel Tuter'), started_at: '', completed_at: '' },
    { sys_id: USAGE2, sys_created_on: '2026-12-19 03:00:01', skill_config_id: '', feature: '', assists: '2', trial_assists: '1', status: 'completed' }],
  sys_generative_ai_model_config: [{ sys_id: id(50), active: 'true', model: 'claude', logging_enabled: 'true', log_sampling_percentage: '25' }],
  sn_entitlement_genai_assist_analytics: [{ sys_id: id(60), last_sync: '2026-12-21 01:19:33', total_assists: '1200', total_purchase_count: '5000' }, { sys_id: id(61), last_sync: '2026-12-20 01:19:33', total_assists: '1100', total_purchase_count: '5000' }],
  sn_entitlement_genai_assist_counts: [{ sys_id: id(62), accrual_time: '', total_assists: '', aggregation_type: '', sys_created_on: '2026-12-12 06:44:44' }],
  license_genai_metadata: [{ sys_id: id(63), feature: 'Incident summarisation', feature_id: 'f1', assist: '1', tier: 'pro_plus' }],
  sys_user: [{ sys_id: USER, user_name: 'abel.tuter' }],
  sys_cs_topic: [{ sys_id: TOPIC, name: 'reset_password', title: 'Reset password' }, { sys_id: FALLBACK, name: 'fallback', title: 'Fallback Topic.' }],
  sys_cs_vendor: [{ sys_id: VENDOR, name: 'Slack' }],
  sn_nowassist_skill_config: [{ sys_id: SKILL, name: 'Incident summarisation' }, { sys_id: id(93), name: 'Twin' }, { sys_id: id(94), name: 'Twin' }],
};
// The generic mock refuses time and ORDERBY-DESC predicates, so these tables are served here: time and order tokens are
// recorded and skipped, the rest are matched (=, IN, ISNOTEMPTY and an OR of them). Rows are seeded in the order asked for.
const field = (row, name) => String(row[name]?.value ?? row[name] ?? '');
const holds = (row, part) => {
  if (part.endsWith('ISNOTEMPTY')) return field(row, part.slice(0, -10)) !== '';
  const inList = /^([a-z_.]+)IN(.*)$/.exec(part);
  if (inList) return inList[2].split(',').includes(field(row, inList[1]));
  const below = /^([a-z_]+)<(\d+)$/.exec(part);
  if (below) return Number(field(row, below[1])) < Number(below[2]);
  const [name, ...value] = part.split('=');
  return field(row, name) === value.join('=');
};
const matches = (row, query) => query.split('^').filter(token => token && !/^(ORDERBY|sys_created_onRELATIVE|sys_created_on[<>])/.test(token))
  .reduce((legs, token) => token.startsWith('OR') ? (legs.at(-1).push(token.slice(2)), legs) : [...legs, [token]], [])
  .every(leg => leg.some(part => holds(row, part)));
const stats = (rows, groupBy) => {
  const groups = new Map();
  for (const row of rows) { const key = groupBy.map(field => String(row[field]?.value ?? row[field] ?? '')).join('|'); groups.set(key, [...(groups.get(key) ?? []), row]); }
  return [...groups].map(([key, members]) => ({ stats: { count: String(members.length) }, groupby_fields: groupBy.map((field, n) => ({ field, value: key.split('|')[n] })) }));
};
async function instance(t, { tables = {}, deny = {}, route } = {}) {
  const data = { ...TABLES, ...tables };
  return createYamlWorkflowMock(t, {
    route(req) {
      if (route) { const spec = route(req); if (spec) return spec; }
      const [, kind, table] = /^\/api\/now\/(table|stats)\/([a-z_0-9]+)$/.exec(req.pathname) ?? [];
      if (!data[table]) return undefined;
      if (deny[table]) return failure(deny[table]);
      const rows = data[table].filter(row => matches(row, req.query));
      if (kind === 'stats') return json({ result: stats(rows, (req.searchParams.get('sysparm_group_by') || '').split(',').filter(Boolean)) });
      const limit = Number(req.searchParams.get('sysparm_limit')), offset = Number(req.searchParams.get('sysparm_offset') || 0);
      return json({ result: rows.slice(offset, offset + limit) });
    },
  });
}
const reads = mock => mock.requests.filter(req => /\/api\/now\/(table|stats)\/(sys_cs_|sys_gen|sys_generative|open_nlu|sn_entitlement|license_genai|sys_user|sn_nowassist)/.test(req.pathname));
const fields = (mock, table) => mock.requestsTo('GET', `/table/${table}`).map(req => req.searchParams.get('sysparm_fields'));

test('ailogs conversations lists without message text, shows one as a transcript with topics, NLU and handoff, and counts topic runs and fallbacks', async t => {
  const mock = await instance(t);
  const list = await mock.run(['ailogs', 'conversations', '--user', 'abel.tuter', '--topic', 'Reset password', '--channel', 'Slack', '--state', 'faulted', '--since', '7d', '--limit', '1']);
  assert.equal(list.exit, 0, list.stdout + list.stderr);
  // Filters resolve to raw sys_ids before the one conversation read; the list never asks for message text.
  assert.equal(list.data.query, `sys_created_onRELATIVEGE@dayofweek@ago@7^state=faulted^consumer.user_id=${USER}^topic=${TOPIC}^vendor=${VENDOR}`);
  assert.deepEqual(list.data.records, [{ sys_id: CONV, created: '2026-12-20 01:00:00', state: 'faulted', topic: 'Reset password', topic_id: TOPIC, channel: 'Slack', device_type: 'web', user: 'Abel Tuter', user_id: USER, live_agent_transfer: '2026-12-20 01:03:00', completed: '2026-12-20 01:05:00' }]);
  assert.deepEqual([list.data.handoffs, list.data.pagination.has_more], [1, false]);
  assert.deepEqual(mock.requestsTo('GET', '/table/sys_cs_message'), []);
  assert.doesNotMatch(fields(mock, 'sys_cs_conversation').join(), /title|payload/);
  const paged = await mock.run(['ailogs', 'conversations', '--limit', '1']);
  assert.deepEqual([paged.data.count, paged.data.pagination.next_offset], [1, 1]);

  const { data, exit } = await mock.run(['ailogs', 'conversation', CONV]);
  assert.equal(exit, 0);
  assert.deepEqual(data.messages.map(m => [m.sequence, m.from, m.topic, m.text, m.sensitive]), [[1, 'user', 'Reset password', 'I forgot my password', undefined], [2, 'bot', 'Reset password', 'What is your employee number?', undefined],
    [3, 'user', 'Fallback Topic.', null, true], [4, 'live agent', null, 'plain words', undefined]]);
  assert.deepEqual(data.topics.map(topic => [topic.topic, topic.state, topic.called_by]), [['Reset password', 'completed', null], ['Fallback Topic.', 'faulted', TASK1]]);
  assert.deepEqual(data.predictions, [{ sys_id: id(30), time: '2026-12-20 01:00:01', utterance: 'I forgot my password', intent: 'Reset password', confidence: 0.91, selected: true, auto_selected: true, model: 'ITSM model', switched_to: null, error: null }]);
  assert.deepEqual(data.handoff, { requested: '2026-12-20 01:03:00', agent_messages: 1 });
  assert.deepEqual(data.genai_calls.map(g => [g.sys_id, g.skill, g.model]), [[CALL, 'Incident summarisation', 'gpt-4o']]);
  assert.equal(mock.requestsTo('GET', '/table/open_nlu_predict_intent_feedback').at(-1).query, `app_document=${CONV}^ORDERBYsys_created_on`);

  const stats = await mock.run(['ailogs', 'conversation-stats', '--since', '30d']);
  assert.equal(stats.exit, 0, stats.stdout);
  assert.deepEqual([stats.data.conversations, stats.data.by_state, stats.data.failed, stats.data.handoffs, stats.data.fallback_runs], [2, { faulted: 1, completed: 1 }, 1, 1, 1]);
  assert.deepEqual(stats.data.topics.map(topic => [topic.name, topic.runs, topic.states, topic.fallback]), [['Fallback Topic.', 1, { faulted: 1 }, true], ['Reset password', 1, { completed: 1 }, false]]);
  assert.equal(mock.requestsTo('GET', '/stats/sys_cs_conversation_task').at(-1).searchParams.get('sysparm_group_by'), 'topic_type,state');

  // An unreadable side table is a warning naming its role; a refused or missing conversation table is an error naming its role.
  const partial = (await (await instance(t, { deny: { open_nlu_predict_intent_feedback: 403 } })).run(['ailogs', 'conversation', CONV])).data;
  assert.deepEqual([partial.predictions, partial.messages.length], [[], 4]);
  assert.match(partial.warnings[0], /open_nlu_predict_intent_feedback could not be read \(HTTP 403\).*nlu_admin/);
  for (const [status, words] of [[403, /cannot read it\. Reading sys_cs_conversation needs admin or interaction_admin/], [400, /Virtual Agent .* may not be active/]]) {
    const refused = await (await instance(t, { deny: { sys_cs_conversation: status } })).run(['ailogs', 'conversations']);
    assert.deepEqual([refused.ok, refused.exit === 0], [false, false]);
    assert.match(refused.stdout, words);
  }
  // A child row of another conversation, or a malformed body, is never shown as this one's transcript.
  for (const route of [req => req.pathname.endsWith('sys_cs_message') ? json({ result: [{ sys_id: id(24), conversation: OTHER }] }) : undefined, req => req.pathname.endsWith('sys_cs_message') ? json({ nope: 1 }) : undefined]) {
    assert.equal((await (await instance(t, { route })).run(['ailogs', 'conversation', CONV])).ok, false);
  }
  assert.equal((await (await instance(t, { route: req => req.pathname.endsWith('/stats/sys_cs_conversation') ? json({ nope: 1 }) : undefined })).run(['ailogs', 'conversation-stats'])).ok, false);
  const unnamed = (await (await instance(t, { deny: { sys_cs_topic: 403 } })).run(['ailogs', 'conversation-stats'])).data;
  assert.deepEqual([unnamed.topics.map(topic => topic.name), /sys_cs_topic could not be read/.test(unnamed.warnings[0])], [[null, null], true]);
  const strict = await instance(t);
  for (const args of [['conversation', 'not-an-id'], ['conversations', '--limit', '0'], ['conversations', '--state', 'a^b'], ['conversations', '--since', 'yesterday'], ['conversation-stats', '--until', '2026-13-01'], ['conversations', '--user', 'abel.tuter', '--topic', 'a^b']]) {
    const refused = await strict.run(['ailogs', ...args]);
    assert.deepEqual([refused.ok, refused.exit === 0], [false, false], args.join(' '));
  }
  assert.deepEqual(reads(strict), []);
  const unknown = await strict.run(['ailogs', 'conversations', '--topic', 'No such topic']);
  assert.match(unknown.stdout, /Topic not found: No such topic/);

  assert.deepEqual(mock.writes(), []);

  const every = buildCLI().commandRegistry({ details: true });
  for (const query of ['virtual agent conversations', 'conversation transcript', 'generative ai log', 'genai usage', 'assist consumption']) {
    assert.ok(rankedDiscoveries(every, { query }).slice(0, 2).some(row => row.args[0] === 'ailogs'), query);
  }
});

test('ailogs calls lists without prompts, shows one call with content only on request, sums usage by skill, model and day, and reads assists', async t => {
  const mock = await instance(t);
  const list = await mock.run(['ailogs', 'calls', '--skill', 'Incident summarisation', '--model', 'gpt-4o', '--errors']);
  assert.equal(list.exit, 0, list.stdout);
  assert.equal(list.data.query, `skill_config_id=${SKILL}^model_name=gpt-4o^error_codeISNOTEMPTY^ORerrorISNOTEMPTY`);
  const all = (await mock.run(['ailogs', 'calls'])).data;
  assert.deepEqual([all.count, all.errors], [2, 1]);
  assert.deepEqual(all.records[1], { sys_id: CALL2, created: '2026-12-19 03:00:00', status: 'error', skill: '', skill_id: '', capability: 'Summarise', model: 'claude', model_version: '2024-08', prompt_tokens: 50, response_tokens: 0, reasoning_tokens: null,
    time_taken: null, error_code: '429', source: 'now_assist_panel', external: true, usage_log: USAGE2, conversation: '' });
  // A sampled model is named, because the log is missing some of its calls.
  assert.deepEqual(all.logging, [{ model: 'claude', logging_enabled: true, sampling: 25 }]);
  assert.match(all.warnings[0], /claude \(25% sampled\).*missing from the log/);
  assert.deepEqual(fields(mock, 'sys_generative_ai_log').join().split(',').filter(field => ['prompt', 'response', 'error', 'additional_data'].includes(field)), []);
  assert.equal((await mock.run(['ailogs', 'calls', '--skill', 'Twin'])).envelope.code, 'ambiguous');

  const quiet = (await mock.run(['ailogs', 'call', CALL])).data;
  assert.deepEqual([quiet.content, quiet.details, quiet.usage.assists, quiet.usage.feature, quiet.metadata[0].model], [null, [{ sys_id: id(40), time: '2026-12-20 02:00:01' }], 1, 'Incident', 'gpt-4o']);
  // Without --content the prompt, response and detail context are never asked for.
  const asked = `${fields(mock, 'sys_generative_ai_log').at(-1)},${fields(mock, 'sys_gen_ai_log_detail').at(-1)}`.split(',');
  assert.deepEqual(asked.filter(field => ['prompt', 'response', 'edited_response', 'untranslated_prompt', 'additional_data', 'output_metadata', 'context'].includes(field)), []);
  const loud = (await mock.run(['ailogs', 'call', CALL, '--content'])).data;
  assert.deepEqual([loud.content.prompt, loud.content.response, loud.details[0].context], ['Summarise INC0010001 for Abel', 'The VPN fails', '{"step":"retrieve INC0010001"}']);
  assert.deepEqual([loud.call.record, loud.call.scope], [{ table: 'incident', sys_id: id(91) }, 'Global']);
  assert.equal((await mock.run(['ailogs', 'call', id(99)])).envelope.code, 'not_found');
  const bySkill = (await mock.run(['ailogs', 'usage'])).data;
  assert.deepEqual(bySkill.records.map(e => [e.name, e.calls, e.errors, e.prompt_tokens, e.assists, e.trial_assists, e.average_time_taken]), [['(none)', 1, 1, 50, 2, 1, null], ['Incident summarisation', 1, 0, 900, 1, 0, 1500]]);
  assert.deepEqual(bySkill.totals, { calls: 2, errors: 1, prompt_tokens: 950, response_tokens: 120, reasoning_tokens: 0, assists: 3, trial_assists: 1 });
  // A usage row takes its model from the call that points at it.
  assert.deepEqual((await mock.run(['ailogs', 'usage', '--by', 'model'])).data.records.map(e => [e.name, e.calls, e.assists]), [['claude', 1, 2], ['gpt-4o', 1, 1]]);
  assert.deepEqual((await mock.run(['ailogs', 'usage', '--by', 'day'])).data.records.map(e => [e.key, e.calls, e.assists]), [['2026-12-20', 1, 1], ['2026-12-19', 1, 2]]);
  assert.equal(mock.requestsTo('GET', '/table/sys_gen_ai_usage_log').at(-1).searchParams.get('sysparm_limit'), '5001');

  const assists = (await mock.run(['ailogs', 'assists'])).data;
  assert.deepEqual(assists.latest, { sys_id: id(60), last_sync: '2026-12-21 01:19:33', total_assists: 1200, total_purchase_count: 5000 });
  assert.deepEqual([assists.accruals[0].total_assists, assists.rates], [null, [{ feature: 'Incident summarisation', feature_id: 'f1', assists_per_use: 1, tier: 'pro_plus' }]]);
  assert.deepEqual(mock.writes(), []);
  // A refused usage log leaves the call shown with a warning; a refused log is an error naming admin.
  const partial = (await (await instance(t, { deny: { sys_gen_ai_usage_log: 403 } })).run(['ailogs', 'call', CALL])).data;
  assert.deepEqual([partial.usage, /global_genai_admin/.test(partial.warnings[0])], [null, true]);
  const refused = await (await instance(t, { deny: { sys_generative_ai_log: 403 } })).run(['ailogs', 'calls']);
  assert.match(refused.stdout, /sys_generative_ai_log needs admin \(a deny-unless ACL/);

  const crowded = await instance(t, { tables: { sys_gen_ai_usage_log: Array.from({ length: 5001 }, (_, n) => ({ sys_id: id(1000 + n), sys_created_on: '2026-12-20 00:00:00', assists: '1' })) } });
  const cut = (await crowded.run(['ailogs', 'usage'])).data;
  assert.deepEqual([cut.totals.assists, cut.warnings.some(text => /newest 5000 sys_gen_ai_usage_log rows/.test(text))], [5000, true]);
  const noRole = await (await instance(t, { deny: { sn_entitlement_genai_assist_analytics: 403 } })).run(['ailogs', 'assists']);
  assert.match(noRole.stdout, /sn_sub_man\.admin \(its ACL does not let admin override\)/);

  const strict = await instance(t);
  for (const args of [['calls', '--conversation', 'abc'], ['calls', '--offset', '-1'], ['call', 'x'], ['usage', '--by', 'week'], ['assists', '--limit', '101'], ['calls', '--model', 'a,b'], ['calls', '--skill', 'Twin', '--conversation', 'abc'], ['calls', '--skill', 'Twin', '--status', 'a^b']]) {
    const bad = await strict.run(['ailogs', ...args]);
    assert.deepEqual([bad.ok, bad.exit === 0], [false, false], args.join(' '));
  }
  assert.deepEqual(reads(strict), []);
});
