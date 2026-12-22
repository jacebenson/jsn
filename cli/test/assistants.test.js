import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createYamlWorkflowMock, failure, json } from './helpers/yaml-workflow-mock.js';
import { isMutationCommand } from '../src/mutations.js';
import '../src/command-families.js';

const id = n => n.toString(16).padStart(32, '0');
const DEFAULT = '3a33973653211010a813ddeeff7b125a';
const [HR, APP, GONE] = [1, 2, 9].map(id);
const [GREET, FALL, ERR, HELP, LLM_GREET, ORDER, OLD, ASK, PAYROLL] = [10, 11, 12, 13, 14, 20, 21, 22, 23].map(id);
const INTENT = ['--expect-scope', 'global', '--expect-update-set', 'Fixture Set'];
const topic = (sys_id, name, extra = {}) => ({ sys_id, name, title: name, active: 'true', published: 'true', library: 'false', model_type: '', type: 'STANDARD', design_category: '', is_system_topic: 'false', visible: 'true', cb_topic_id: '', ...extra });
const choices = (name, element, values) => values.map((value, n) => ({ sys_id: id(900 + n) + name.length + element, name, element, value, inactive: 'false' }));
const profile = (sys_id, name, extra = {}) => ({ sys_id, name, description: '', active: 'true', order: '100', model_type: 'nlu_keyword', assistant_applicability_type: 'none', condition_mode: 'simple', condition: '', sys_scope: 'global', sys_updated_on: '2026-12-01 00:00:00', ...extra });

const tables = () => ({
  sys_cs_context_profile: [profile(HR, 'HR assistant', { condition: 'u_liveagent_portal=hr^EQ' }), profile(APP, 'App assistant', { sys_scope: id(99), condition: 'u_liveagent_portal=app' }), profile(DEFAULT, 'Default chat experience', { order: '1000', model_type: '', assistant_applicability_type: '' })],
  sys_cs_topic: [topic(GREET, 'Greetings.', { type: 'SETUP_TOPIC' }), topic(FALL, 'Fallback Topic.', { type: 'SETUP_TOPIC' }), topic(ERR, 'Error Handling Topic.', { type: 'SETUP_TOPIC' }), topic(HELP, 'Capabilities.', { type: 'SETUP_TOPIC' }),
    topic(LLM_GREET, 'LLM greeting', { type: 'SETUP_TOPIC', model_type: 'llm' }), topic(ORDER, 'Order laptop', { model_type: 'nlu_keyword', cb_topic_id: id(30) }), topic(OLD, 'Old topic', { active: 'false' }),
    topic(ASK, 'Ask HR', { model_type: 'llm' }), topic(PAYROLL, 'Payroll', { cb_topic_id: id(31) })],
  sys_cb_topic: [{ sys_id: id(31), name: 'Payroll', context_profiles: GONE }],
  sys_cs_context_profile_topic: [['greeting', GREET], ['fallback', FALL], ['error', ERR], ['explore_help', HELP], ['survey', '']].map(([topic_type, t], n) => ({ sys_id: id(100 + n), context_profile: DEFAULT, topic_type, topic: t }))
    .concat([{ sys_id: id(110), context_profile: HR, topic_type: 'fallback', topic: FALL }]),
  sys_cs_context_profile_promotion: [{ sys_id: id(120), context_profile: HR, topic: OLD, order: '10' }, { sys_id: id(121), context_profile: HR, topic: ORDER, order: '20' }],
  sys_cs_context_profile_search: [{ sys_id: id(130), context_profile: DEFAULT, search_context_config: id(40), search_result_config: id(41), active: 'true' }, { sys_id: id(131), context_profile: HR, search_context_config: id(42), search_result_config: id(41), active: 'true' }],
  sys_cs_context_profile_message: [{ sys_id: id(140), context_profile: HR, type: 'greeting', message: 'Hi from HR' }],
  sys_cs_context_profile_tool: [], sys_cs_context_profile_preferred_skill: [], sys_cs_context_profile_group: [],
  sys_cs_document_context_profile: [{ sys_id: id(150), context_profile: GONE, document_table: 'sys_cs_topic', document: ORDER }],
  sys_search_context_config: [{ sys_id: id(40), name: 'VA Search', search_engine: 'ai_search', search_profile: id(43) }],
  sys_ux_composite_data: [{ sys_id: id(41), name: '[NAVA] Virtual Agent Search' }],
  ais_search_profile: [{ sys_id: id(43), name: 'va_profile', label: 'VA Profile', state: 'PUBLISHED', active: 'true', sys_scope: 'global' }],
  ais_search_profile_ais_search_source_m2m: [{ sys_id: id(70), profile: id(43), search_source: id(44) }, { sys_id: id(71), profile: id(43), search_source: id(45) }],
  ais_search_source: [{ sys_id: id(44), name: 'Articles', active: 'true', datasource: 'kb_knowledge', condition: `kb_knowledge_baseIN${id(46)},${id(47)}^workflow_state=published` }, { sys_id: id(45), name: 'Old app', active: 'true', datasource: 'u_gone', condition: '' }],
  ais_datasource: [{ sys_id: id(48), name: 'Knowledge', source: 'kb_knowledge', active: 'true' }],
  kb_knowledge_base: [{ sys_id: id(46), title: 'IT' }],
  sys_db_object: [{ sys_id: id(49), name: 'kb_knowledge', super_class: '' }],
  sys_cs_channel: [{ sys_id: id(50), name: 'Teams', type: 'chat', whitelisted: 'true' }, { sys_id: id(51), name: 'Slack', type: 'chat', whitelisted: 'false' }],
  sys_cs_provider: [{ sys_id: id(52), name: 'Teams provider', channel: id(50), version: '2' }],
  sys_cs_provider_application: [{ sys_id: id(53), name: 'Teams bot', provider: id(52), inbound_id: 'teams-inbound', default_portal: '', message_auth: id(54) }],
  sys_cs_contextual_action: [{ sys_id: id(60), name: 'Bye', sys_scope: 'global' }],
  sys_cs_contextual_action_excluded_channel: [],
  sys_choice: [...choices('sys_cs_context_profile_topic', 'topic_type', ['greeting', 'fallback', 'error', 'explore_help', 'survey', 'ai_search_fallback']),
    ...choices('sys_cs_context_profile_message', 'type', ['greeting', 'fallback']), ...choices('sys_cs_context_profile_tool', 'setup_type', ['greeting'])],
  sys_dictionary: [{ sys_id: id(80), name: 'v_interaction_context', element: 'u_liveagent_portal' }, { sys_id: id(81), name: 'v_interaction_context', element: 'u_liveagent_url' }],
  sys_properties: [{ sys_id: id(82), name: 'glide.ais.enabled', value: 'false' }],
});
const instance = (t, options = {}) => createYamlWorkflowMock(t, { tables: tables(), ...options });

test('assistants list, show and channels join on raw sys_ids, take unset setup topics from the default, flag what the pickers would refuse, and never read channel credentials', async t => {
  const mock = await instance(t);
  const list = await mock.run(['assistants', 'list']);
  assert.equal(list.exit, 0, list.stdout + list.stderr);
  assert.deepEqual(list.data.assistants.map(a => [a.name, a.counts.setup, a.counts.promoted, a.counts.search, a.counts.messages, a.default]),
    [['HR assistant', 1, 2, 1, 1, false], ['App assistant', 0, 0, 0, 0, false], ['Default chat experience', 5, 0, 1, 0, true]]);
  assert.equal(list.data.assistants[0].condition, 'u_liveagent_portal=hr');

  const show = await mock.run(['assistants', 'show', 'HR assistant']);
  assert.equal(show.exit, 0, show.stdout + show.stderr);
  const d = show.data;
  assert.deepEqual(d.setup_topics.map(s => [s.type, s.topic?.name ?? null, Boolean(s.inherited)]),
    [['error', 'Error Handling Topic.', true], ['explore_help', 'Capabilities.', true], ['fallback', 'Fallback Topic.', false], ['greeting', 'Greetings.', true], ['survey', null, true]]);
  assert.deepEqual(d.promoted_topics.map(p => [p.order, p.topic.name, p.problem ?? null]), [[10, 'Old topic', 'is inactive'], [20, 'Order laptop', null]]);
  assert.deepEqual(d.search[0].application, { sys_id: id(42), missing: true });
  assert.deepEqual(d.messages.map(m => [m.type, m.message]), [['greeting', 'Hi from HR']]);
  assert.deepEqual(d.warnings, ['Promoted topic Old topic is inactive.', `The search mapping names search application ${id(42)}, which was not found or cannot be read.`]);
  // Children are read by the assistant's raw sys_id, never its name.
  assert.equal(mock.requestsTo('GET', 'sys_cs_context_profile_promotion').at(-1).query, `context_profileIN${HR}`);

  const channels = await mock.run(['assistants', 'channels']);
  assert.equal(channels.exit, 0, channels.stdout + channels.stderr);
  assert.deepEqual(channels.data.assistants.fallback, { sys_id: DEFAULT, name: 'Default chat experience' });
  assert.deepEqual(channels.data.assistants.conditional.map(a => [a.name, a.condition]), [['HR assistant', 'u_liveagent_portal=hr'], ['App assistant', 'u_liveagent_portal=app']]);
  const teams = channels.data.channels.find(c => c.name === 'Teams');
  assert.deepEqual(teams.providers[0].identities, [{ sys_id: id(53), name: 'Teams bot', inbound_id: 'teams-inbound', default_portal: null, message_auth: true }]);
  assert.equal(mock.requestsTo('GET', 'sys_cs_provider_application')[0].searchParams.get('sysparm_fields'), 'sys_id,provider,name,inbound_id,default_portal,message_auth');
  assert.equal(mock.requests.filter(r => /provider_auth|sys_auth_profile|oauth/.test(r.pathname)).length, 0);

  // A Now Assist panel assistant serves the panel: never the fallback, even unconditional and ordered first.
  mock.add('sys_cs_context_profile', profile(id(3), 'Panel', { order: '10', model_type: 'nowassistpanel' }));
  const withPanel = await mock.run(['assistants', 'channels']);
  assert.deepEqual([withPanel.data.assistants.fallback.name, withPanel.data.assistants.panel.map(a => a.name)], ['Default chat experience', ['Panel']]);

  // A denied assistant table is an error, never an empty list.
  const denied = await instance(t, { route: req => req.pathname.endsWith('/sys_cs_context_profile') ? failure(403) : undefined });
  const refused = await denied.run(['assistants', 'list']);
  assert.notEqual(refused.exit, 0);
  assert.match(refused.stdout + refused.stderr, /sys_cs_context_profile could not be read \(HTTP 403\)/);

  // An optional table that cannot be read is named, never shown as empty.
  const noExclusions = await instance(t, { route: req => req.pathname.endsWith('/sys_cs_contextual_action_excluded_channel') ? failure(403) : undefined });
  assert.deepEqual((await noExclusions.run(['assistants', 'channels'])).data.warnings, ['sys_cs_contextual_action_excluded_channel could not be read, so what it holds is not shown.']);
});

test('assistants audit finds orphaned rows, unusable setup and promoted topics, missing search applications, tables and knowledge bases, topics no assistant offers, and a missing fallback', async t => {
  const mock = await instance(t);
  const run = await mock.run(['assistants', 'audit']);
  assert.equal(run.exit, 0, run.stdout + run.stderr);
  assert.deepEqual(run.data.findings.map(f => [f.kind, f.message]), [
    ['orphaned_row', `sys_cs_document_context_profile ${id(150)} belongs to assistant ${GONE}, which does not exist.`],
    ['promoted_topic_inactive', 'HR assistant promotes Old topic, which is inactive.'],
    ['search_app_missing', `HR assistant's search mapping names search application ${id(42)}, which was not found.`],
    ['search_source_missing_kb', `Search source Articles in profile VA Profile (used by Default chat experience) names knowledge base(s) ${id(47)}, which do not exist.`],
    ['search_source_missing_table', 'Search source Old app in profile VA Profile (used by Default chat experience) reads table u_gone, which does not exist.'],
    ['topic_not_offered', 'Ask HR is LLM, and no active assistant uses LLM discovery.'],
    ['topic_not_offered', `Payroll is limited to ${GONE}, and none of them is an active assistant.`],
  ]);
  assert.equal(run.data.findings[1].fix, `jsn assistants demote ${HR} ${OLD}`);
  assert.equal(mock.writes().length, 0);

  // With the default off and every other assistant conditional, nothing catches the rest.
  mock.table('sys_cs_context_profile').find(row => row.sys_id === DEFAULT).active = 'false';
  mock.table('sys_cs_context_profile_topic').find(row => row.topic_type === 'greeting').topic = GONE;
  const again = await mock.run(['assistants', 'audit']);
  assert.deepEqual(again.data.findings.filter(f => ['no_fallback_assistant', 'setup_topic_unusable'].includes(f.kind)).map(f => f.message), [
    'No active assistant applies without a condition, so conversations on Teams, Slack whose context matches no assistant\'s condition get none.',
    `Default chat experience's greeting setup topic ${GONE} was not found.`,
  ]);
  // The default's Active field is read-only, so no command can fix this one.
  assert.equal(again.data.findings.find(f => f.kind === 'no_fallback_assistant').fix, undefined);
});

test('assistants writes refuse bad input and what the platform would refuse before any write', async t => {
  for (const verb of ['create', 'update', 'set-topic', 'unset-topic', 'promote', 'demote', 'add-search', 'remove-search', 'add-tool', 'remove-tool', 'set-message', 'unset-message', 'command-off', 'command-on']) assert.equal(isMutationCommand({ _: ['assistants', verb] }), true, verb);
  assert.equal(isMutationCommand({ _: ['assistants', 'audit'] }), false);
  // A table that does not exist is a 400 from the Table API: here AI Agents is not installed.
  const mock = await instance(t, { route: req => req.pathname.endsWith('/sn_aia_agent_tool_m2m') ? failure(400, 'Invalid table sn_aia_agent_tool_m2m') : undefined });
  mock.add('sys_cs_contextual_action_excluded_channel', { sys_id: id(160), contextual_action: id(60), channel: id(51) });
  const refuse = async (args, reason) => {
    const out = await mock.run(['assistants', ...args, '--yes', ...INTENT]);
    assert.notEqual(out.exit, 0, args.join(' '));
    assert.match(out.stdout + out.stderr, reason, args.join(' '));
    assert.equal(mock.writes().length, 0, args.join(' '));
  };
  await refuse(['create', '--name', ' '], /--name cannot be empty/);
  await refuse(['create', '--name', 'x'.repeat(51)], /--name is 51 characters; the field holds 50/);
  await refuse(['create', '--name', 'New', '--order', '1000'], /--order must be an integer from 0 to 999/);
  await refuse(['create', '--name', 'HR assistant'], new RegExp(`Assistant ${HR} is already named \\\\?"HR assistant`));
  await refuse(['create', '--name', 'New', '--condition', 'u_portal=hr'], /--condition names u_portal, which the interaction context does not have/);
  await refuse(['create', '--name', 'New', '--condition', 'javascript:gs.getUser()'], /no script/);
  await refuse(['update', 'HR assistant'], /Give at least one of/);
  await refuse(['update', DEFAULT, '--condition', 'u_liveagent_url=x'], /The default applies when no other assistant does/);
  await refuse(['update', DEFAULT, '--description', 'x', '--order', '5'], /The default's --description, --order are read-only; the platform's data policy refuses the change/);
  await refuse(['update', 'HR assistant', '--discovery', 'llm'], /HR assistant uses .*Fallback Topic\. \(NLU\/keyword\).*Order laptop \(NLU\/keyword\).*which LLM discovery cannot offer/);
  await refuse(['update', 'App assistant', '--no-active'], /Assistant scope is unknown or differs/);
  await refuse(['update', 'HR*', '--order', '5'], /cannot be matched exactly/);
  await refuse(['update', 'HR assistant', '--order', '1000'], /--order must be an integer from 0 to 999/);
  // Input that is wrong whatever the instance holds is refused before any assistant read.
  const reads = mock.requests.length;
  await refuse(['promote', 'HR assistant', 'Order laptop', '--order', '-1'], /--order must be an integer from 0/);
  await refuse(['set-message', 'HR assistant', 'greeting', '--text', ' '], /--text cannot be empty/);
  assert.equal(mock.requests.slice(reads).filter(r => r.pathname.includes('/sys_cs_')).length, 0);
  await refuse(['set-topic', 'HR assistant', 'welcome', GREET], /\\?"welcome\\?" is not a setup topic type\. One of: ai_search_fallback, error/);
  await refuse(['set-topic', 'HR assistant', 'greeting', 'LLM greeting'], /LLM greeting is LLM and HR assistant discovers NLU\/keyword topics, so the Setup topic picker does not offer it/);
  await refuse(['set-topic', 'HR assistant', 'greeting', 'Order laptop'], /Order laptop is not a setup topic/);
  await refuse(['set-topic', 'HR assistant', 'ai_search_fallback', 'Fallback Topic.'], /AI Search is not on/);
  await refuse(['set-topic', 'HR assistant', 'fallback', 'Fallback Topic.'], /already HR assistant's fallback setup topic/);
  await refuse(['unset-topic', DEFAULT, 'greeting'], /The default requires a greeting setup topic/);
  await refuse(['unset-topic', DEFAULT, 'survey'], /has no survey setup topic of its own/);
  await refuse(['promote', 'HR assistant', 'Old topic'], /Old topic is inactive, so the promoted Topic picker does not offer it/);
  await refuse(['promote', 'HR assistant', 'Order laptop'], /already promotes Order laptop; give --order to move it/);
  await refuse(['demote', 'HR assistant', 'Payroll'], /does not promote Payroll/);
  await refuse(['add-search', 'HR assistant', 'VA Search'], /already has a search mapping; the platform allows one/);
  await refuse(['remove-search', 'Default chat experience'], /default's search mapping cannot be removed/);
  await refuse(['add-tool', 'HR assistant', 'greeting', id(70)], /sn_aia_agent_tool_m2m cannot be read/);
  await refuse(['add-tool', 'HR assistant', 'greeting', 'not-an-id'], /is not a sys_id/);
  await refuse(['set-message', 'HR assistant', 'greeting', '--text', 'Hi from HR'], /already says that/);
  await refuse(['set-message', 'HR assistant', 'nope', '--text', 'x'], /nope\\?" is not a message type/);
  await refuse(['command-off', 'Bye', 'Slack'], /Bye on Slack is already off/);
  await refuse(['command-on', 'Bye', 'Teams'], /Bye on Teams is already on/);
  mock.add('sys_cs_contextual_action', { sys_id: id(61), name: 'Agent', sys_scope: id(99) });
  await refuse(['command-off', 'Agent', 'Teams'], /Command scope is unknown or differs/);
  // A name matches without case or surrounding spaces, so two commands can match: refused, naming both.
  mock.add('sys_cs_contextual_action', { sys_id: id(62), name: 'bye ', sys_scope: 'global' });
  await refuse(['command-off', 'BYE', 'Teams'], new RegExp(`2 commands are named \\\\?"BYE\\\\?"[\\s\\S]*${id(60)}[\\s\\S]*${id(62)}`));
  for (let n = 0; n < 4; n++) mock.add('sys_cs_context_profile_promotion', { sys_id: id(170 + n), context_profile: HR, topic: id(180 + n), order: '30' });
  mock.add('sys_cs_topic', topic(id(190), 'Seventh'));
  await refuse(['promote', 'HR assistant', 'Seventh'], /already promotes 6 topics; the platform allows 6/);
  mock.add('v_plugin', { sys_id: 'com.glide.cs.chatbot', id: 'com.glide.cs.chatbot', active: 'inactive' });
  await refuse(['create', '--name', 'New'], /need the Glide Virtual Agent plugin \(com\.glide\.cs\.chatbot\), which is not active here/);
  // A write without the intended scope and update set is refused too.
  const bare = await mock.run(['assistants', 'demote', 'HR assistant', 'Old topic', '--yes']);
  assert.notEqual(bare.exit, 0);
  assert.equal(mock.writes().length, 0);
});

test('assistants writes preview first, then write the platform\'s rows and read each back, and a change that does not hold exits nonzero', async t => {
  const mock = await instance(t);
  const run = args => mock.run(['assistants', ...args, ...INTENT]);
  const dry = await run(['promote', 'HR assistant', 'Order laptop', '--order', '5']);
  assert.equal(dry.exit, 0, dry.stdout + dry.stderr);
  assert.equal(dry.data.dry_run, true);
  assert.equal(dry.data.rerun, "jsn assistants promote 'HR assistant' 'Order laptop' --order 5 --yes --expect-scope global --expect-update-set 'Fixture Set' --profile fixture");
  assert.equal(mock.writes().length, 0);
  // The panel's picker offers LLM topics.
  mock.add('sys_cs_context_profile', profile(id(3), 'Panel', { order: '1000', model_type: 'nowassistpanel' }));
  assert.equal((await run(['set-topic', 'Panel', 'greeting', 'LLM greeting'])).data.dry_run, true);
  mock.add('sys_cs_context_profile_promotion', { sys_id: id(122), context_profile: HR, topic: GONE, order: '30' });

  const steps = [
    [['create', '--name', 'IT assistant', '--discovery', 'llm', '--order', '50', '--condition', 'u_liveagent_portal=it^EQ'], 'POST', 'sys_cs_context_profile', { name: 'IT assistant', model_type: 'llm', order: '50', active: 'true', condition_mode: 'simple', condition: 'u_liveagent_portal=it' }],
    [['update', 'HR assistant', '--order', '60', '--no-active'], 'PATCH', `sys_cs_context_profile/${HR}`, { order: '60', active: 'false' }],
    [['set-topic', 'HR assistant', 'greeting', 'Greetings.'], 'POST', 'sys_cs_context_profile_topic', { context_profile: HR, topic_type: 'greeting', topic: GREET }],
    [['set-topic', DEFAULT, 'error', 'Capabilities.'], 'PATCH', `sys_cs_context_profile_topic/${id(102)}`, { topic: HELP }],
    [['unset-topic', 'HR assistant', 'fallback'], 'DELETE', `sys_cs_context_profile_topic/${id(110)}`, undefined],
    [['promote', 'HR assistant', 'Order laptop', '--order', '5'], 'PATCH', `sys_cs_context_profile_promotion/${id(121)}`, { order: '5' }],
    [['demote', 'HR assistant', 'Old topic'], 'DELETE', `sys_cs_context_profile_promotion/${id(120)}`, undefined],
    [['demote', 'HR assistant', GONE], 'DELETE', `sys_cs_context_profile_promotion/${id(122)}`, undefined],
    [['remove-search', 'HR assistant'], 'DELETE', `sys_cs_context_profile_search/${id(131)}`, undefined],
    [['add-search', 'HR assistant', 'VA Search'], 'POST', 'sys_cs_context_profile_search', { context_profile: HR, search_context_config: id(40), search_result_config: id(41), active: 'true' }],
    [['set-message', 'HR assistant', 'fallback', '--text', 'Try rephrasing that.'], 'POST', 'sys_cs_context_profile_message', { context_profile: HR, type: 'fallback', message: 'Try rephrasing that.' }],
    [['unset-message', 'HR assistant', 'greeting'], 'DELETE', `sys_cs_context_profile_message/${id(140)}`, undefined],
    [['command-off', 'bye', 'Teams'], 'POST', 'sys_cs_contextual_action_excluded_channel', { contextual_action: id(60), channel: id(50) }],
  ];
  for (const [args, method, path, body] of steps) {
    const before = mock.writes().length;
    const out = await run([...args, '--yes']);
    assert.equal(out.exit, 0, args.join(' ') + out.stdout + out.stderr);
    assert.equal(out.data.verified, true, args.join(' '));
    const writes = mock.writes().slice(before);
    assert.deepEqual(writes.map(w => [w.method, w.pathname.replace('/api/now/table/', '')]), [[method, path]], args.join(' '));
    if (body) assert.deepEqual(writes[0].json(), body, args.join(' '));
  }
  assert.equal(mock.table('sys_cs_contextual_action_excluded_channel').length, 1);

  // An update the instance accepts but does not keep (a business rule put the old value back) is not success.
  const kept = await instance(t, { route: req => req.method === 'PATCH' && req.pathname.includes('sys_cs_context_profile_message') ? json({ result: {} }) : undefined });
  const out = await kept.run(['assistants', 'set-message', 'HR assistant', 'greeting', '--text', 'Hello', '--yes', ...INTENT]);
  assert.equal(out.exit, 1);
  assert.equal(out.data.verified, false);
  assert.equal(out.data.changes[0].error, 'message is "Hi from HR", not "Hello"');
});
