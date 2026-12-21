import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createYamlWorkflowMock, failure, json } from './helpers/yaml-workflow-mock.js';
import { rankedDiscoveries } from '../src/commands/find.js';
import { buildCLI } from '../src/cli.js';

const id = n => n.toString(16).padStart(32, '0');
const [TRIAGE, IDLE, OFF, CREATE_INC, KB_SEARCH, GONE_TOOL, FLOW, WF, WF_EMPTY, ACTION, MCP_TOOL] = [1, 2, 3, 10, 11, 12, 13, 20, 21, 30, 40].map(id);
const col = (name, element, label, type = 'string', reference = '') => ({ sys_id: id(5000 + Math.floor(Math.random() * 1e6)), name, element, column_label: label, internal_type: type, reference });
// Column names the docs do not give: the code must find these by reference and label, not by guessing.
const RUN_DICTIONARY = [
  col('sn_aia_execution_plan', 'exec_state', 'Execution state', 'choice'), col('sn_aia_execution_plan', 'why', 'State reason'), col('sn_aia_execution_plan', 'goal', 'Objective'),
  col('sn_aia_execution_plan', 'flow', 'Agentic workflow', 'reference', 'sn_aia_usecase'),
  col('sn_aia_execution_task', 'plan_ref', 'Execution plan', 'reference', 'sn_aia_execution_plan'), col('sn_aia_execution_task', 'ai_agent', 'Agent', 'reference', 'sn_aia_agent'),
  col('sn_aia_execution_task', 'state', 'State', 'choice'), col('sn_aia_execution_task', 'state_reason', 'State reason'),
  col('sn_aia_tools_execution', 'plan_ref', 'Execution plan', 'reference', 'sn_aia_execution_plan'), col('sn_aia_tools_execution', 'task_ref', 'Execution task', 'reference', 'sn_aia_execution_task'),
  col('sn_aia_tools_execution', 'tool_ref', 'Tool', 'reference', 'sn_aia_tool'), col('sn_aia_tools_execution', 'status', 'Status', 'choice'), col('sn_aia_tools_execution', 'error', 'Error message'),
];
const TABLES = {
  sn_aia_agent: [
    { sys_id: TRIAGE, name: 'Triage agent', description: 'Sorts incidents', role: 'Triage', instructions: 'Read the incident', active: 'true', agent_type: 'internal', channel: 'nap_and_va', external: 'false', internal_name: 'triage' },
    { sys_id: IDLE, name: 'Idle agent', active: 'true', agent_type: 'internal' },
    { sys_id: OFF, name: 'Retired agent', active: 'false', agent_type: 'internal' },
  ],
  sn_aia_agent_config: [{ sys_id: id(50), agent: TRIAGE, active: 'true', public: 'false', run_as_user: '' }, { sys_id: id(51), agent: IDLE, active: 'false', public: 'false' }],
  sn_aia_agent_tool_m2m: [
    { sys_id: id(60), agent: TRIAGE, tool: CREATE_INC, name: 'Create incident', active: 'true', execution_mode: 'supervised', max_auto_executions: '10', display_output: 'false' },
    { sys_id: id(61), agent: TRIAGE, tool: GONE_TOOL, name: 'Old lookup', active: 'true' },
    { sys_id: id(62), agent: IDLE, tool: KB_SEARCH, name: 'KB search', active: 'true' },
    { sys_id: id(63), agent: TRIAGE, tool: MCP_TOOL, name: 'Linear issues', active: 'true' },
  ],
  sn_aia_tool: [
    { sys_id: CREATE_INC, name: 'Create incident', type: 'action', active: 'true', target_document_table: 'sys_hub_action_type_definition', target_document: ACTION },
    { sys_id: KB_SEARCH, name: 'KB search', type: 'rag', active: 'false', target_document_table: 'sn_aia_tool', target_document: '' },
    { sys_id: FLOW, name: 'Run subflow', type: 'subflow', active: 'true', target_document_table: 'sys_hub_flow', target_document: id(31) },
    { sys_id: MCP_TOOL, name: 'Linear issues', type: 'mcp', active: 'true', target_document_table: 'sn_aia_tool', target_document: '' },
  ],
  sys_hub_action_type_definition: [{ sys_id: ACTION, name: 'Create incident' }],
  sn_aia_usecase: [{ sys_id: WF, name: 'Incident triage', active: 'true', execution_mode: 'copilot', internal_name: 'incident_triage' }, { sys_id: WF_EMPTY, name: 'Empty flow', active: 'true' }],
  sn_aia_team_member: [{ sys_id: id(70), agent: TRIAGE, usecase: WF, team: id(71) }],
  sn_aia_trigger_configuration: [{ sys_id: id(80), name: 'New P1', active: 'true', target_table: 'incident', condition: 'priority=1', usecase: WF }, { sys_id: id(81), name: 'On retired', active: 'true', usecase: id(99) }],
  sn_aia_trigger_agent_usecase_m2m: [{ sys_id: id(90), active: 'true', related_resource_table: 'sn_aia_agent', related_resource_record: OFF, trigger_configuration: id(82) }],
  sys_dictionary: RUN_DICTIONARY,
  sn_aia_execution_plan: [
    { sys_id: id(100), sys_created_on: '2026-12-20 10:00:00', exec_state: 'failed', why: 'Tool failed', goal: 'Triage INC0010001', flow: WF },
    { sys_id: id(101), sys_created_on: '2026-12-20 09:00:00', exec_state: 'complete', why: '', goal: 'Triage INC0010002', flow: WF },
  ],
  sn_aia_execution_task: [{ sys_id: id(110), plan_ref: id(100), ai_agent: TRIAGE, state: 'failed', state_reason: 'Tool error' }, { sys_id: id(111), plan_ref: id(101), ai_agent: TRIAGE, state: 'complete', state_reason: '' }],
  sn_aia_tools_execution: [{ sys_id: id(120), plan_ref: id(100), task_ref: id(110), tool_ref: CREATE_INC, status: 'error', error: 'Mandatory field missing' }],
  sys_properties: [],
};
const instance = (t, { tables = {}, route } = {}) => createYamlWorkflowMock(t, { tables: { ...TABLES, ...tables }, route });
const aiaReads = mock => mock.requests.filter(req => /\/api\/now\/table\/(sn_aia_|sn_mcp|mcp_|sys_dictionary|auth_server)/.test(req.pathname));

test('aiagents list, show and workflows report each agent\'s tools, workflows and triggers, name broken links, and say plainly when AI Agent Studio is absent', async t => {
  const mock = await instance(t);
  const list = await mock.run(['aiagents', 'list']);
  assert.equal(list.exit, 0, list.stdout + list.stderr);
  assert.deepEqual(list.data.agents.map(a => [a.name, a.tools, a.workflows, a.config?.active]), [['Triage agent', 2, 1, true], ['Idle agent', 0, 0, false]]);
  // A link to an inactive or missing tool is no tool: list agrees with show and audit.
  assert.equal(list.data.counts.without_tools, 1);
  assert.equal(mock.requestsTo('GET', 'sn_aia_agent_tool_m2m')[0].query, `agentIN${TRIAGE},${IDLE}`);
  assert.equal((await mock.run(['aiagents', 'list', '--all'])).data.agents.length, 3);

  for (const name of ['Triage agent', 'triage', TRIAGE]) assert.equal((await mock.run(['aiagents', 'show', name])).data.agent.sys_id, TRIAGE, name);
  const { data } = await mock.run(['aiagents', 'show', 'Triage agent']);
  assert.deepEqual(data.tools.map(tool => [tool.name, tool.tool.type ?? null, tool.tool.missing ?? false]), [['Create incident', 'action', false], ['Old lookup', null, true], ['Linear issues', 'mcp', false]]);
  assert.deepEqual(data.tools[0].tool, { sys_id: CREATE_INC, name: 'Create incident', type: 'action', active: true, target_table: 'sys_hub_action_type_definition', target: ACTION });
  assert.ok(data.warnings.some(text => text.includes(`points at ${GONE_TOOL}, which was not found`)), data.warnings.join('\n'));
  assert.deepEqual(data.workflows, [{ sys_id: WF, name: 'Incident triage', active: true, execution_mode: 'copilot', triggers: [{ sys_id: id(80), name: 'New P1', active: true, table: 'incident', channel: '', condition: 'priority=1', run_as: '', schedule: null }] }]);
  assert.equal(data.runs, `jsn aiagents runs --agent ${TRIAGE}`);
  const idle = (await mock.run(['aiagents', 'show', IDLE])).data;
  assert.match(idle.warnings[0], /active but its AI Agent config .* is inactive/);
  assert.ok(idle.warnings.includes('This agent has no active tool.'));
  // The agent's own trigger links are read by its raw sys_id and table.
  assert.equal(mock.requestsTo('GET', 'sn_aia_trigger_agent_usecase_m2m').at(-1).query, `related_resource_table=sn_aia_agent^related_resource_recordIN${IDLE}`);

  const flows = (await mock.run(['aiagents', 'workflows'])).data;
  assert.deepEqual(flows.workflows.map(w => [w.name, w.agents.map(a => a.name), w.triggers.map(tr => tr.name), w.notes]), [['Incident triage', ['Triage agent'], ['New P1'], []], ['Empty flow', [], [], ['It is active and has no active agent.']]]);
  assert.deepEqual(mock.writes(), []);

  // Refused before any read: bad bounds, and a name that cannot be matched exactly.
  const reads = aiaReads(mock).length;
  for (const args of [['list', '--limit', '0'], ['workflows', '--offset', '-1'], ['show', 'a,b'], ['runs', '--limit', '101'], ['runs', '--agent', 'x', '--workflow', 'y']]) {
    const refused = await mock.run(['aiagents', ...args]);
    assert.deepEqual([refused.ok, refused.exit === 0], [false, false], args.join(' '));
  }
  assert.equal(aiaReads(mock).length, reads);
  const ambiguous = await (await instance(t, { tables: { sn_aia_agent: [{ sys_id: id(4), name: 'Twin', active: 'true' }, { sys_id: id(5), name: 'Twin', active: 'true' }] } })).run(['aiagents', 'show', 'Twin']);
  assert.equal(ambiguous.ok, false);
  assert.match(ambiguous.stdout + ambiguous.stderr, new RegExp(`${id(4)}.*${id(5)}`, 's'));

  // No AI Agent Studio: every command names the plugin, never a bare HTTP 400 or an empty list.
  const absent = await instance(t, { tables: { sys_dictionary: [] }, route: req => /\/table\/sn_aia_/.test(req.pathname) ? failure(400, `Invalid table ${req.pathname.split('/').at(-1)}`) : undefined });
  for (const args of [['list'], ['show', 'Triage agent'], ['workflows'], ['runs'], ['audit']]) {
    const run = await absent.run(['aiagents', ...args]);
    assert.deepEqual([run.ok, run.exit === 0], [false, false], args.join(' '));
    assert.match(run.stdout + run.stderr, /AI Agent Studio \(plugin com\.snc\.sn_aia\) is not installed on this instance: the table sn_aia_(agent|usecase|execution_plan) does not exist/, args.join(' '));
  }
  // A linked row for another agent is the instance misreporting, not a tool to show.
  const crossed = await instance(t, { route: req => req.pathname.endsWith('/sn_aia_agent_tool_m2m') ? json({ result: [{ sys_id: id(60), agent: IDLE, tool: CREATE_INC, active: 'true' }] }) : undefined });
  assert.equal((await crossed.run(['aiagents', 'show', TRIAGE])).ok, false);
  // A dictionary that shows no columns is not proof of absence: the table is asked.
  const blind = await (await instance(t, { tables: { sys_dictionary: [] } })).run(['aiagents', 'runs']);
  assert.equal(blind.ok, false);
  assert.match(blind.stdout + blind.stderr, /sys_dictionary returned no columns for sn_aia_execution_plan, which exists/);
  // A denied or malformed agent table is an error too.
  for (const route of [() => failure(403), () => json({ result: { nope: true } })]) {
    const broken = await (await instance(t, { route: req => req.pathname.endsWith('/sn_aia_agent') ? route() : undefined })).run(['aiagents', 'list']);
    assert.deepEqual([broken.ok, broken.exit === 0], [false, false]);
  }
  const every = buildCLI().commandRegistry({ details: true });
  for (const query of ['ai agents', 'agentic workflow', 'ai agent runs', 'mcp server']) {
    assert.ok(rankedDiscoveries(every, { query }).slice(0, 3).some(row => ['aiagents', 'mcpservers'].includes(row.args[0])), query);
  }
});

test('aiagents runs finds execution columns in the dictionary and says where each run failed; audit names every broken link', async t => {
  const mock = await instance(t);
  const runs = await mock.run(['aiagents', 'runs']);
  assert.equal(runs.exit, 0, runs.stdout + runs.stderr);
  assert.deepEqual(runs.data.columns.plan, { state: 'exec_state', reason: 'why', objective: 'goal', workflow: 'flow' });
  const [bad, good] = runs.data.runs;
  assert.deepEqual([bad.state, bad.objective, bad.failed, good.failed, good.failed_at], ['failed', 'Triage INC0010001', true, false, null]);
  assert.equal(bad.failed_at, `tool ${CREATE_INC} in agent ${TRIAGE}: error, Mandatory field missing`);
  assert.equal(mock.requestsTo('GET', 'sn_aia_execution_plan')[0].searchParams.get('sysparm_fields'), 'sys_id,sys_created_on,exec_state,why,goal,flow');
  assert.equal((await mock.run(['aiagents', 'runs', '--failed'])).data.runs.length, 1);
  // By agent: the agent's tasks give the plans, joined on the raw sys_id.
  const mine = (await mock.run(['aiagents', 'runs', '--agent', 'Triage agent'])).data;
  assert.deepEqual(mine.runs.map(run => run.sys_id), [id(100), id(101)]);
  assert.equal(mock.requestsTo('GET', 'sn_aia_execution_task').find(req => /ai_agent=/.test(req.query)).query, `ai_agent=${TRIAGE}^ORDERBYDESCsys_created_on`);
  assert.equal((await mock.run(['aiagents', 'runs', '--workflow', 'Incident triage'])).data.runs.length, 2);

  const audit = await mock.run(['aiagents', 'audit']);
  assert.equal(audit.exit, 0, audit.stdout + audit.stderr);
  assert.deepEqual(audit.data.findings.map(f => f.type).sort(), ['agent_without_tools', 'config_inactive', 'inactive_tool', 'mcp_tools_disabled', 'missing_target', 'missing_tool', 'trigger_on_inactive', 'trigger_on_missing', 'workflow_without_agents'].sort());
  assert.ok(audit.data.findings.some(f => f.type === 'missing_target' && f.tool === 'Run subflow'), JSON.stringify(audit.data.findings));
  assert.match(audit.data.findings.find(f => f.type === 'mcp_tools_disabled').message, /sn_aia\.enable_mcp_tool is not set/);
  // The action that exists is checked by sys_id and not reported.
  assert.equal(mock.requestsTo('GET', 'sys_hub_action_type_definition')[0].query, `sys_idIN${ACTION}`);
  assert.ok(!audit.data.findings.some(f => f.tool === 'Create incident' && f.type === 'missing_target'));
  assert.deepEqual(mock.writes(), []);
  // Last, as a new mock takes over the transport: a task row for another agent is the instance misreporting.
  const crossed = await instance(t, { route: req => req.pathname.endsWith('/sn_aia_execution_task') && /ai_agent=/.test(req.query) ? json({ result: [{ sys_id: id(110), plan_ref: id(100), ai_agent: IDLE }] }) : undefined });
  assert.equal((await crossed.run(['aiagents', 'runs', '--agent', TRIAGE])).ok, false);
});

test('mcpservers list shows served servers with their tools, connections with their auth scopes, hidden known clients and agent MCP tools', async t => {
  const SERVER = id(200), TOOL_A = id(201), TOOL_B = id(202), CLIENT = id(210);
  const mcpDictionary = [
    // A log that references a server and a tool is not the link between them, though the dictionary lists it first.
    col('sn_mcp_call_log', 'server', 'Server', 'reference', 'sn_mcp_server_registry'), col('sn_mcp_call_log', 'tool', 'Tool', 'reference', 'sn_mcp_tool_definition'),
    col('sn_mcp_server_registry', 'name', 'Name'), col('sn_mcp_server_registry', 'label', 'Label'), col('sn_mcp_server_registry', 'state', 'State', 'choice'),
    col('sn_mcp_tool_definition', 'name', 'Name'), col('sn_mcp_tool_definition', 'active', 'Active', 'boolean'),
    col('sn_mcp_server_tool', 'srv', 'Server', 'reference', 'sn_mcp_server_registry'), col('sn_mcp_server_tool', 'tl', 'Tool', 'reference', 'sn_mcp_tool_definition'),
    col('sn_mcp_server', 'name', 'Name'), col('sn_mcp_server', 'endpoint_url', 'MCP Server URL'), col('sn_mcp_server', 'active', 'Active', 'boolean'),
    col('sn_aia_tool', 'mcp_srv', 'MCP server', 'reference', 'sn_mcp_server'),
  ];
  const mock = await createYamlWorkflowMock(t, {
    tables: {
      sys_dictionary: mcpDictionary,
      sn_mcp_server_registry: [{ sys_id: SERVER, name: 'itsm', label: 'ITSM server', state: 'active' }],
      sn_mcp_tool_definition: [{ sys_id: TOOL_A, name: 'get_incident', active: 'true', sys_class_name: 'sn_mcp_ai_skill_tool_definition' }, { sys_id: TOOL_B, name: 'orphan_tool', active: 'false' }],
      sn_mcp_server_tool: [{ sys_id: id(203), srv: SERVER, tl: TOOL_A }, { sys_id: id(204), srv: SERVER, tl: id(299) }, { sys_id: id(205), srv: SERVER, tl: TOOL_A }],
      sn_mcp_call_log: [{ sys_id: id(206), server: SERVER, tool: TOOL_B }],
      auth_server_connection: [{ sys_id: id(220), resource: 'https://mcp.example.com/mcp', authorization_type: 'oauth2', connection_alias: id(221) }],
      mcp_auth_scopes: [{ sys_id: id(230), name: 'example_scope', mcp_server: 'https://mcp.example.com/mcp', tool_group: 'read' }, { sys_id: id(231), name: 'stray_scope', mcp_server: 'https://gone.example.com', tool_group: 'all' }],
      sn_mcp_server: [{ sys_id: CLIENT, name: 'Linear', endpoint_url: 'https://mcp.linear.app/mcp', active: 'true' }],
      sn_aia_tool: [{ sys_id: MCP_TOOL, name: 'Linear issues', type: 'mcp', active: 'true', mcp_srv: CLIENT }, { sys_id: id(41), name: 'Gone server tool', type: 'mcp', active: 'true', mcp_srv: id(299) }],
      sn_aia_agent_tool_m2m: [{ sys_id: id(63), agent: TRIAGE, tool: MCP_TOOL, active: 'true' }],
      sn_aia_agent: [{ sys_id: TRIAGE, name: 'Triage agent', active: 'true' }],
      sys_properties: [{ sys_id: id(240), name: 'sn_aia.enable_mcp_tool', value: 'false' }],
    },
    // Known-client rows exist that the read ACL hides: the count says 11, the rows are none.
    route: req => req.pathname.endsWith('/mcp_known_client_pattern') ? json({ result: [] }, { headers: { 'X-Total-Count': '11' } }) : undefined,
  });
  const run = await mock.run(['mcpservers', 'list']);
  assert.equal(run.exit, 0, run.stdout + run.stderr);
  const { data } = run;
  assert.equal(data.server_console.link, 'sn_mcp_server_tool.srv and sn_mcp_server_tool.tl');
  assert.deepEqual(data.server_console.servers[0].tools, [{ sys_id: TOOL_A, name: 'get_incident', label: '', kind: 'sn_mcp_ai_skill_tool_definition', active: true, description: '' }, { sys_id: id(299), missing: true }]);
  assert.deepEqual(data.server_console.unattached_tools.map(tool => tool.name), ['orphan_tool']);
  assert.deepEqual(data.connections[0].auth_scopes, ['example_scope']);
  assert.ok(data.warnings.some(text => /stray_scope names MCP server https:\/\/gone\.example\.com, which no auth_server_connection/.test(text)), data.warnings.join('\n'));
  assert.deepEqual([data.known_clients.patterns, data.known_clients.hidden], [[], 11]);
  assert.ok(data.warnings.some(text => /11 known-client pattern\(s\) exist that this session cannot read.*--elevate security_admin/.test(text)));
  assert.deepEqual(data.client.servers, [{ sys_id: CLIENT, name: 'Linear', url: 'https://mcp.linear.app/mcp', active: true, authentication: '', tools: ['Linear issues'] }]);
  assert.deepEqual(data.client.agent_tools[0].agents, [{ sys_id: TRIAGE, name: 'Triage agent', active: true }]);
  assert.ok(data.warnings.includes('sn_aia.enable_mcp_tool is not true, so agents cannot use their MCP tools.'));
  assert.ok(data.warnings.includes(`Agent MCP tool Gone server tool points at MCP server ${id(299)}, which was not found or cannot be read.`), data.warnings.join('\n'));
  assert.deepEqual(mock.writes(), []);

  // Neither MCP application installed: said in the data, not as an error.
  const bare = await createYamlWorkflowMock(t, { tables: { sys_dictionary: [] }, route: req => /\/table\/(sn_mcp|sn_aia_)/.test(req.pathname) ? failure(400, 'Invalid table') : undefined });
  const none = await bare.run(['mcpservers', 'list']);
  assert.equal(none.exit, 0, none.stdout + none.stderr);
  assert.deepEqual([none.data.server_console.installed, none.data.client.installed, none.data.client.agent_tools], [false, false, []]);
});
