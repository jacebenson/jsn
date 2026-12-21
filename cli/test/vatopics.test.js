import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createYamlWorkflowMock, failure, json } from './helpers/yaml-workflow-mock.js';
import { isMutationCommand } from '../src/mutations.js';
import { rankedDiscoveries } from '../src/commands/find.js';
import { buildCLI } from '../src/cli.js';
import { formatShow } from '../src/va-topics.js';

const id = n => n.toString(16).padStart(32, '0');
const [ORDER, ORDER_CB, BLOCK, BLOCK_CB, HIDDEN, DRAFT_CB, FAQ, FAQ_CB, SUBFLOW, ACTION_SNAPSHOT, GONE] = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11].map(id);
const topic = (sys_id, name, extra) => ({ sys_id, name, title: name, type: 'STANDARD', model_type: 'llm', active: 'true', published: 'true', last_published_on: '2026-12-01 00:00:00', discoverable: 'true', visible: 'true',
  library: 'false', cb_topic_id: '', nlu_intent: '', nlu_model: '', key_phrases: '', description: '', sys_updated_on: '2026-12-01 00:00:00', sys_scope: 'global', ...extra });
const node = (nid, stepType, name, extra) => ({ id: nid, stepType, name, ...extra });
// The design graph Assistant Designer writes: goals of nodes and edges, and variables.
const ORDER_GRAPH = JSON.stringify({ graph_api_version: '1.0.82', variables: { v1: { id: 'v1', name: 'laptop', label: 'Laptop', category: 'vaInputs', varType: 'reference', table: 'alm_hardware' } },
  goals: { primary: { id: 'primary', name: 'primary', nodes: {
    n1: node('n1', 'Start', 'Start'),
    n2: node('n2', 'ScriptAction', 'Prepare', { script: '// new CommentedOut()\nvar helper = new global.OrderUtil();\nvar local = new LocalThing(); function LocalThing() {}\nMissingUtil.check(helper);\nvar now = new GlideDateTime();' }),
    n3: node('n3', 'ReusableTopic', 'Ask', { reusableTopicId: BLOCK, reusableTopicChoice: 'Ask for details', description: 'Uses Helper.run() to pick', inputs: { q: { mode: 'script', value: 'return vaInputs.laptop;' } }, cardMetadata: { script: 'ignored' } }),
    n4: node('n4', 'FlowAction', 'Order', { invocationType: 'subflow', subflowDefinition: { id: SUBFLOW, label: 'Order laptop' } }),
    n5: node('n5', 'DynamicFlowAction', 'Notify', { actionOrSubFlowId: { mode: 'simple', value: [{ type: 'paragraph', children: [{ text: ACTION_SNAPSHOT }] }] }, actionOrSubFlowType: { value: 'action' }, inputs: '(function execute() { return { to: new Map() }; })()' }),
    n6: node('n6', 'ReusableTopic', 'Gone', { reusableTopicId: GONE, reusableTopicChoice: 'Removed block' }),
    n7: node('n7', 'TerminateGoal', 'End'),
    n8: node('n8', 'TextOutput', 'Orphan', { value: 'never reached' }),
  }, edges: [{ source: 'n1', target: 'n2' }, { source: 'n2', target: 'n3' }, { source: 'n3', target: 'n4' }, { source: 'n4', target: 'n5' },
    { source: 'n5', target: 'n6', label: 'Retry', expression: { mode: 'script', value: 'return new global.RetryUtil().should();' } }, { source: 'n5', target: 'n7', label: 'Done', expression: { mode: 'query', value: 'vaInputs.laptopISNOTEMPTY' } }, { source: 'n6', target: 'n7' }] } } });
const BLOCK_GRAPH = JSON.stringify({ variables: {}, goals: { primary: { name: 'primary', nodes: { s: node('s', 'Start', 'Start'), e: node('e', 'TerminateGoal', 'End') }, edges: [{ source: 's', target: 'e' }] } } });

async function instance(t, { route } = {}) {
  return createYamlWorkflowMock(t, {
    tables: {
      sys_cs_topic: [
        // An LLM topic with a short description whose design was saved after its last publish.
        topic(ORDER, 'Order a laptop', { cb_topic_id: ORDER_CB, description: 'Orders a laptop.' }),
        topic(BLOCK, 'Ask for details', { type: 'TOPIC_BLOCK', library: 'true', discoverable: 'false', cb_topic_id: BLOCK_CB }),
        // A system topic: its design is hidden, so its flow is the published design's.
        topic(HIDDEN, '_system_topic_', { model_type: '', key_phrases: '_system_topic_', discoverable: 'false', cb_topic_id: id(50) }),
        topic(FAQ, 'FAQ', { model_type: 'nlu_keyword', nlu_intent: 'faq_intent', nlu_model: 'it_model', cb_topic_id: FAQ_CB, published: 'false', last_published_on: '' }),
      ],
      sys_cb_topic: [
        { sys_id: ORDER_CB, name: 'Order a laptop', type: 'STANDARD', model_type: 'llm', description: 'Orders a laptop.', graph: ORDER_GRAPH, sys_updated_on: '2026-12-05 00:00:00', sys_scope: 'global' },
        { sys_id: BLOCK_CB, name: 'Ask for details', type: 'TOPIC_BLOCK', model_type: 'llm', description: '', graph: BLOCK_GRAPH, sys_updated_on: '2026-11-30 00:00:00' },
        { sys_id: FAQ_CB, name: 'FAQ', type: 'STANDARD', model_type: 'nlu_keyword', description: '', graph: BLOCK_GRAPH, sys_updated_on: '2026-12-01 00:00:00' },
        { sys_id: DRAFT_CB, name: 'New topic', type: 'STANDARD', model_type: 'llm', description: 'Draft', graph: BLOCK_GRAPH, sys_updated_on: '2026-12-10 00:00:00' },
      ],
      sys_cb_design_topic: [{ sys_id: id(60), compiled_topic: HIDDEN, graph: BLOCK_GRAPH, sys_updated_on: '2026-12-01 00:00:00' }],
      sys_hub_flow_base: [{ sys_id: SUBFLOW, name: 'Order laptop', active: 'false' }],
      sys_hub_action_type_base: [{ sys_id: ACTION_SNAPSHOT, name: 'Send notification' }],
      sys_script_include: [{ sys_id: id(70), name: 'OrderUtil', api_name: 'global.OrderUtil', active: 'true' }, { sys_id: id(71), name: 'RetryUtil', api_name: 'global.RetryUtil', active: 'false' }],
      sys_cs_topic_library_usage: [{ sys_id: id(80), library_cs_topic_id: BLOCK, calling_cs_topic_id: ORDER }],
    },
    route,
  });
}
const vaReads = mock => mock.requests.filter(req => /\/api\/now\/table\/(sys_cs_|sys_cb_|sys_hub_|sys_script_include)/.test(req.pathname));

test('vatopics list and audit give each topic\'s discovery and publish state, and find short LLM descriptions, unpublished changes and broken calls', async t => {
  const mock = await instance(t);
  const run = await mock.run(['vatopics', 'list']);
  assert.equal(run.exit, 0, run.stdout + run.stderr);
  const by = Object.fromEntries(run.data.topics.map(row => [row.name, row]));
  assert.deepEqual(Object.fromEntries(run.data.topics.map(row => [row.name, [row.discovery, row.status, row.design_readable]])),
    { 'Order a laptop': ['llm', 'modified', true], 'Ask for details': ['none', 'published', true], _system_topic_: ['keyword', 'published', false], FAQ: ['nlu', 'draft', true] });
  assert.equal(by['Order a laptop'].design_updated_on, '2026-12-05 00:00:00');
  assert.deepEqual(run.data.counts, { topics: 4, llm: 1, nlu: 1, keyword: 1, none: 1, active: 4, draft: 1, modified: 1, design_hidden: 1 });
  // Designs are joined on the raw sys_id the compiled topic stores; graphs are not read for a list.
  assert.equal(mock.requestsTo('GET', 'sys_cb_topic')[0].query, `sys_idIN${ORDER_CB},${BLOCK_CB},${id(50)},${FAQ_CB}`);
  assert.equal(mock.requestsTo('GET', 'sys_cb_topic')[0].searchParams.get('sysparm_fields'), 'sys_id,sys_updated_on');
  assert.equal((await mock.run(['vatopics', 'list', '--model', 'llm', '--type', 'topic_block'])).ok, true);
  assert.equal(mock.requestsTo('GET', 'sys_cs_topic').at(-1).query, 'model_type=llm^type=TOPIC_BLOCK^ORDERBYname^ORDERBYsys_id');

  const audit = (await mock.run(['vatopics', 'audit'])).data;
  assert.deepEqual(audit.findings.map(f => [f.check, f.topic.name]), [
    ['weak_llm_description', 'Order a laptop'], ['unpublished_changes', 'Order a laptop'], ['not_published', 'FAQ'], ['never_published', 'New topic'],
    ['unknown_script_class', 'Order a laptop'], ['inactive_subflow', 'Order a laptop'], ['inactive_script_include', 'Order a laptop'], ['missing_topic_block', 'Order a laptop']]);
  assert.match(audit.findings[0].detail, /has 3 words \(fewer than 20\)/);
  assert.match(audit.findings[4].detail, /names MissingUtil, which is not a script include on this instance/);
  assert.deepEqual([audit.counts.flows_checked, audit.counts.findings], [4, 8]);
  // A shorter floor clears the description finding; the hidden design's flow comes from the published design.
  assert.equal((await mock.run(['vatopics', 'audit', '--min-words', '3'])).data.findings.some(f => f.check === 'weak_llm_description'), false);
  assert.equal(mock.requestsTo('GET', 'sys_cb_design_topic')[0].query, `compiled_topicIN${HIDDEN}`);
  assert.deepEqual(mock.writes(), []);

  // A missing, denied or malformed topic table is an error, never an empty list.
  for (const route of [() => failure(400, 'Invalid table sys_cs_topic'), () => failure(403), () => json({ result: { nope: true } })]) {
    const broken = await (await instance(t, { route: req => req.pathname === '/api/now/table/sys_cs_topic' ? route() : undefined })).run(['vatopics', 'list']);
    assert.deepEqual([broken.ok, broken.exit === 0], [false, false], broken.stdout);
  }
  // A design row the instance returns outside the ids asked for is an error, not data.
  const crossed = await instance(t, { route: req => req.pathname.endsWith('/sys_cb_topic') ? json({ result: [{ sys_id: id(99), sys_updated_on: '2026-12-09 00:00:00' }] }) : undefined });
  assert.equal((await crossed.run(['vatopics', 'list'])).ok, false);
  const bad = await instance(t);
  for (const args of [['list', '--limit', '0'], ['list', '--limit', '201'], ['list', '--offset', '-1'], ['list', '--type', 'a^b'], ['audit', '--min-words', '0'], ['show', 'a,b'], ['show', 'name^ORactive=true'], ['show', 'FAQ', '--min-words', '0']]) {
    const refused = await bad.run(['vatopics', ...args]);
    assert.deepEqual([refused.ok, refused.exit === 0], [false, false], args.join(' '));
  }
  assert.deepEqual(vaReads(bad), []);

  const every = buildCLI().commandRegistry({ details: true });
  for (const query of ['virtual agent topics', 'llm topics', 'topic flow', 'audit topics']) {
    assert.ok(rankedDiscoveries(every, { query }).slice(0, 2).some(row => row.args[0] === 'vatopics'), query);
  }
});

test('vatopics show walks a topic\'s flow from Start and resolves the blocks, subflows, actions and script includes it calls', async t => {
  const mock = await instance(t);
  // Named by name, by the compiled topic's sys_id or by its design's.
  for (const name of ['Order a laptop', ORDER, ORDER_CB]) {
    const shown = await mock.run(['vatopics', 'show', name]);
    assert.equal(shown.exit, 0, shown.stdout + shown.stderr);
    assert.equal(shown.data.topic.sys_id, ORDER, name);
  }
  const { data } = await mock.run(['vatopics', 'show', 'Order a laptop']);
  assert.equal(data.graph_source, 'design');
  const [goal] = data.goals;
  assert.deepEqual(goal.nodes.map(n => [n.name, n.reachable]), [['Start', true], ['Prepare', true], ['Ask', true], ['Order', true], ['Notify', true], ['Gone', true], ['End', true], ['Orphan', false]]);
  assert.deepEqual(data.calls.map(c => [c.node, c.kind, c.state]), [['Ask', 'topic_block', 'found'], ['Order', 'subflow', 'inactive'], ['Notify', 'action', 'found'], ['Gone', 'topic_block', 'missing']]);
  // Scripts: the node's own, script-mode inputs and script branches; comments, locals and platform classes are not script includes.
  const prepare = goal.nodes.find(n => n.name === 'Prepare').scripts[0];
  assert.deepEqual(prepare.script_includes, [{ name: 'global.OrderUtil', state: 'found' }, { name: 'MissingUtil', state: 'missing' }]);
  assert.deepEqual(goal.nodes.find(n => n.name === 'Ask').scripts.map(s => s.path), ['inputs.q']);
  assert.deepEqual(goal.nodes.find(n => n.name === 'Notify').scripts.map(s => [s.path, s.script_includes]), [['inputs', []], ['branch Retry', [{ name: 'global.RetryUtil', state: 'inactive' }]]]);
  assert.deepEqual(goal.nodes.find(n => n.name === 'Notify').next, [{ to: 'n6', label: 'Retry', condition: { mode: 'script', value: 'return new global.RetryUtil().should();' } }, { to: 'n7', label: 'Done', condition: { mode: 'query', value: 'vaInputs.laptopISNOTEMPTY' } }]);
  assert.deepEqual(data.variables, [{ name: 'laptop', label: 'Laptop', category: 'vaInputs', type: 'reference', table: 'alm_hardware' }]);
  assert.match(data.warnings[0], /^The design was saved at 2026-12-05 00:00:00 UTC, after the last publish/);
  assert.match(data.warnings[1], /^Its description has 3 words/);
  assert.ok(data.warnings.some(text => /calls topic block Removed block, which is not on this instance/.test(text)), data.warnings.join('\n'));
  assert.match(mock.requestsTo('GET', 'sys_script_include').map(req => req.query).join(' '), /api_nameINglobal\.OrderUtil,global\.RetryUtil.*nameINMissingUtil/);
  assert.equal((await mock.run(['vatopics', 'show', 'Ask for details'])).data.used_by[0].name, 'Order a laptop');
  // The human output: each node with what it calls and its scripts, then where it goes.
  const human = formatShow(data, { scripts: true });
  assert.match(human, /Prepare \(ScriptAction\)\n {4}script script \(5 lines\), names global\.OrderUtil, MissingUtil \(missing\)\n {6}\/\/ new CommentedOut\(\)/);
  assert.match(human, /-> Gone "Retry" when a script condition holds/);

  // A hidden design falls back to the published design; a design never published is shown as a draft.
  const hidden = (await mock.run(['vatopics', 'show', '_system_topic_'])).data;
  assert.deepEqual([hidden.graph_source, hidden.topic.design_readable, hidden.goals[0].nodes.length], ['published', false, 2]);
  const draft = (await mock.run(['vatopics', 'show', 'New topic'])).data;
  assert.deepEqual([draft.topic.sys_id, draft.topic.status], [null, 'draft']);
  assert.match(draft.warnings[0], /never published/);
  assert.deepEqual(mock.writes(), []);
  // A design renamed since its last publish is found with its compiled topic, not as a draft.
  mock.table('sys_cb_topic').find(row => row.sys_id === FAQ_CB).name = 'Help articles';
  const renamed = (await mock.run(['vatopics', 'show', 'Help articles'])).data;
  assert.deepEqual([renamed.topic.sys_id, renamed.topic.name, renamed.warnings.some(text => /never published/.test(text))], [FAQ, 'FAQ', false]);
  const missing = await mock.run(['vatopics', 'show', 'No such topic']);
  assert.deepEqual([missing.ok, missing.exit === 0], [false, false]);
  // A topic row that is not the one asked for, or a graph that is not JSON, is an error.
  const wrong = await instance(t, { route: req => req.pathname.endsWith('/sys_cs_topic') && req.query.startsWith('name=') ? json({ result: [topic(BLOCK, 'Ask for details')] }) : undefined });
  assert.equal((await wrong.run(['vatopics', 'show', 'Order a laptop'])).ok, false);
  const garbled = await instance(t, { route: req => req.pathname.endsWith('/sys_cb_topic') ? json({ result: [{ sys_id: ORDER_CB, name: 'Order a laptop', graph: '{not json', sys_updated_on: '2026-12-05 00:00:00' }] }) : undefined });
  assert.equal((await garbled.run(['vatopics', 'show', 'Order a laptop'])).ok, false);
});

const CONTEXT = ['--expect-scope', 'global', '--expect-update-set', 'Fixture Set'];
const topicWrites = mock => mock.writes().filter(req => /sys_c[sb]_topic\//.test(req.pathname)).map(req => [req.method, req.pathname.split('/').slice(-2).join('/'), req.json()]);

test('vatopics update previews by default, writes only the flags that differ with --yes, reads them back, and refuses what it cannot change', async t => {
  const mock = await instance(t);
  const change = ['vatopics', 'update', 'Order a laptop', '--active', 'false', '--visible', 'true', '--discoverable', 'false'];
  for (const extra of [[], ['--yes', '--dry-run']]) {
    const { data, exit } = await mock.run([...change, ...CONTEXT, ...extra]);
    assert.equal(exit, 0);
    assert.deepEqual([data.dry_run, data.writes_performed], [true, false]);
    assert.deepEqual(data.changes.map(c => [c.table, c.sys_id, c.field, c.from, c.to]), [['sys_cs_topic', ORDER, 'active', 'true', 'false'], ['sys_cs_topic', ORDER, 'discoverable', 'true', 'false']]);
    assert.equal(data.rerun, `jsn vatopics update ${ORDER} --active false --discoverable false --visible true --expect-scope global --expect-update-set 'Fixture Set' --yes --profile fixture`);
  }
  assert.deepEqual([{ yes: true }, { yes: true, 'dry-run': true }].map(flags => isMutationCommand({ _: ['vatopics', 'update'], ...flags })), [true, false]);
  assert.deepEqual(topicWrites(mock), []);

  const done = await mock.run([...change, ...CONTEXT, '--yes']);
  assert.equal(done.exit, 0, done.stdout + done.stderr);
  assert.deepEqual(topicWrites(mock), [['PUT', `sys_cs_topic/${ORDER}`, { active: 'false', discoverable: 'false' }]]);
  assert.deepEqual([done.data.verified, done.data.results.map(r => r.verified)], [true, [true]]);
  // Asked again, nothing differs and nothing is sent. Making a short-described LLM topic discoverable warns; a block warns it is never discovered.
  const again = await mock.run([...change, ...CONTEXT, '--yes']);
  assert.deepEqual([again.data.changes, again.data.writes_performed, topicWrites(mock).length], [[], false, 1]);
  const back = (await mock.run(['vatopics', 'update', ORDER, '--discoverable', 'true', '--dry-run'])).data;
  assert.match(back.warnings.join(' '), /3 words.*Properties tab/);
  assert.match((await mock.run(['vatopics', 'update', 'Ask for details', '--discoverable', 'true', '--dry-run'])).data.warnings.join(' '), /never discovered/);

  // A value that does not hold, or a refused write, exits 1 and says which; a topic outside the intended scope is refused before any write.
  const dropped = await instance(t, { route: req => req.method === 'PUT' && req.pathname.includes('/sys_cs_topic/') ? json({ result: { sys_id: ORDER } }) : undefined });
  const lost = await dropped.run(['vatopics', 'update', ORDER, '--active', 'false', ...CONTEXT, '--yes']);
  assert.deepEqual([lost.exit, lost.data.verified, lost.data.results[0].mismatches], [1, false, [{ field: 'active', sent: 'false', got: 'true' }]]);
  const denied = await instance(t, { route: req => req.method === 'PUT' && req.pathname.includes('/sys_cs_topic/') ? failure(403) : undefined });
  const refusedWrite = await denied.run(['vatopics', 'update', ORDER, '--active', 'false', ...CONTEXT, '--yes']);
  assert.deepEqual([refusedWrite.exit, refusedWrite.data.results[0].written], [1, false]);
  const foreign = await instance(t, { route: req => req.method === 'GET' && req.pathname === `/api/now/table/sys_cs_topic/${ORDER}` ? json({ result: { sys_id: ORDER, sys_scope: id(99) } }) : undefined });
  assert.equal((await foreign.run(['vatopics', 'update', ORDER, '--active', 'false', ...CONTEXT, '--yes'])).ok, false);
  assert.deepEqual(topicWrites(foreign), []);

  for (const [args, message] of [
    [['Order a laptop'], /--active, --discoverable or --visible/],
    [['Order a laptop', '--active', 'maybe'], /--active takes true or false/],
    [['New topic', '--active', 'false'], /not found|publish it/i],
    [['Order a laptop^ORactive=true', '--active', 'false'], /Name the topic by its sys_id/],
  ]) {
    const refused = await mock.run(['vatopics', 'update', ...args, ...CONTEXT, '--yes']);
    assert.equal(refused.ok, false, args.join(' '));
    assert.match(refused.stdout + refused.stderr, message, args.join(' '));
  }
  assert.equal(topicWrites(mock).length, 1);
});
