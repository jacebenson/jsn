import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createYamlWorkflowMock, failure, json } from './helpers/yaml-workflow-mock.js';
import { rankedDiscoveries } from '../src/commands/find.js';
import { buildCLI } from '../src/cli.js';
import { formatRuns } from '../src/aiagents.js';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const id = n => n.toString(16).padStart(32, '0');
const [TRIAGE, IDLE, OFF, CREATE_INC, KB_SEARCH, GONE_TOOL, FLOW, WF, WF_EMPTY, ACTION, MCP_TOOL] = [1, 2, 3, 10, 11, 12, 13, 20, 21, 30, 40].map(id);
const col = (name, element, label, type = 'string', reference = '') => ({ sys_id: id(5000 + Math.floor(Math.random() * 1e6)), name, element, column_label: label, internal_type: type, reference });
// Column names the docs do not give: the code must find these by reference and label, not by guessing.
// As AI Agent Studio 9.1 has them: a task has no agent column; the agent is on the plan.
const RUN_DICTIONARY = [
  col('sn_aia_execution_plan', 'exec_state', 'Execution state', 'choice'), col('sn_aia_execution_plan', 'why', 'State reason'), col('sn_aia_execution_plan', 'goal', 'Objective'),
  col('sn_aia_execution_plan', 'flow', 'Agentic workflow', 'reference', 'sn_aia_usecase'), col('sn_aia_execution_plan', 'ai_agent', 'Agent', 'reference', 'sn_aia_agent'),
  col('sn_aia_execution_task', 'plan_ref', 'Execution plan', 'reference', 'sn_aia_execution_plan'),
  col('sn_aia_execution_task', 'state', 'State', 'choice'), col('sn_aia_execution_task', 'state_reason', 'State reason'),
  col('sn_aia_tools_execution', 'plan_ref', 'Execution plan', 'reference', 'sn_aia_execution_plan'), col('sn_aia_tools_execution', 'task_ref', 'Execution task', 'reference', 'sn_aia_execution_task'),
  col('sn_aia_tools_execution', 'tool_ref', 'Tool', 'reference', 'sn_aia_tool'), col('sn_aia_tools_execution', 'status', 'Status', 'choice'), col('sn_aia_tools_execution', 'error', 'Error message'),
];
// The tables as AI Agent Studio 9.1 has them: agents, workflows and teams have no active column, the flag is on
// sn_aia_agent_config and sn_aia_usecase_config_override, and a team member names its team, not its workflow.
const TABLES = {
  sn_aia_agent: [
    { sys_id: TRIAGE, name: 'Triage agent', description: 'Sorts incidents', role: 'Triage', instructions: 'Read the incident', agent_type: 'internal', channel: 'nap_and_va', external: 'false', internal_name: 'triage' },
    { sys_id: IDLE, name: 'Idle agent', agent_type: 'internal' },
    { sys_id: OFF, name: 'Retired agent', agent_type: 'internal' },
  ],
  sn_aia_agent_config: [{ sys_id: id(50), agent: TRIAGE, active: 'true', public: 'false', run_as_user: '' }, { sys_id: id(51), agent: IDLE, active: 'true', public: 'false' }, { sys_id: id(52), agent: OFF, active: 'false', public: 'false' }],
  sn_aia_agent_tool_m2m: [
    { sys_id: id(60), agent: TRIAGE, tool: CREATE_INC, name: 'Create incident', active: 'true', execution_mode: 'copilot', max_auto_executions: '10', display_output: 'false' },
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
  sn_aia_usecase: [{ sys_id: WF, name: 'Incident triage', execution_mode: 'copilot', internal_name: 'incident_triage', team: id(71) }, { sys_id: WF_EMPTY, name: 'Empty flow', team: id(72) }],
  sn_aia_usecase_config_override: [{ sys_id: id(73), usecase_configuration: WF, active: 'true' }, { sys_id: id(74), usecase_configuration: WF_EMPTY, active: 'true' }],
  sn_aia_team_member: [{ sys_id: id(70), agent: TRIAGE, team: id(71) }, { sys_id: id(75), agent: OFF, team: id(71) }],
  sn_aia_trigger_configuration: [{ sys_id: id(80), name: 'New P1', active: 'true', target_table: 'incident', condition: 'priority=1', usecase: WF }, { sys_id: id(81), name: 'On retired', active: 'true', usecase: id(99) }],
  sn_aia_trigger_agent_usecase_m2m: [{ sys_id: id(90), active: 'true', related_resource_table: 'sn_aia_agent', related_resource_record: OFF, trigger_configuration: id(82) }],
  sys_dictionary: RUN_DICTIONARY,
  sn_aia_execution_plan: [
    { sys_id: id(100), sys_created_on: '2026-12-20 10:00:00', exec_state: 'failed', why: 'Tool failed', goal: 'Triage INC0010001', flow: WF, ai_agent: TRIAGE },
    { sys_id: id(101), sys_created_on: '2026-12-20 09:00:00', exec_state: 'complete', why: '', goal: 'Triage INC0010002', flow: WF, ai_agent: TRIAGE },
  ],
  sn_aia_execution_task: [{ sys_id: id(110), plan_ref: id(100), state: 'failed', state_reason: 'Tool error' }, { sys_id: id(111), plan_ref: id(101), state: 'complete', state_reason: '' }],
  sn_aia_tools_execution: [{ sys_id: id(120), plan_ref: id(100), task_ref: id(110), tool_ref: CREATE_INC, status: 'error', error: 'Mandatory field missing' }],
  sys_properties: [],
};
const instance = (t, { tables = {}, route } = {}) => createYamlWorkflowMock(t, { tables: { ...TABLES, ...tables }, route });
const aiaReads = mock => mock.requests.filter(req => /\/api\/now\/table\/(sn_aia_|sn_mcp|mcp_|sys_dictionary|auth_server)/.test(req.pathname));

test('aiagents list, show and workflows report each agent\'s tools, workflows and triggers, name broken links, and say plainly when AI Agent Studio is absent', async t => {
  const mock = await instance(t);
  const list = await mock.run(['aiagents', 'list']);
  assert.equal(list.exit, 0, list.stdout + list.stderr);
  // Active agents are the ones an active config names, by name; workflows are found through the team.
  assert.deepEqual(list.data.agents.map(a => [a.name, a.active, a.tools, a.workflows]), [['Idle agent', true, 0, 0], ['Triage agent', true, 2, 1]]);
  // A link to an inactive or missing tool is no tool: list agrees with show and audit.
  assert.equal(list.data.counts.without_tools, 1);
  assert.equal(mock.requestsTo('GET', 'sn_aia_agent_tool_m2m')[0].query, `agentIN${IDLE},${TRIAGE}`);
  // No query names a column these tables lack.
  assert.ok(!mock.requests.some(req => /\/table\/sn_aia_(agent|usecase|team)$/.test(req.pathname) && /(^|\^)active=/.test(req.query)));
  assert.ok(!mock.requests.some(req => req.pathname.endsWith('/sn_aia_team_member') && /usecase/.test(req.query)));
  assert.deepEqual((await mock.run(['aiagents', 'list', '--all'])).data.agents.map(a => a.active), [true, true, false]);

  for (const name of ['Triage agent', 'triage', TRIAGE]) assert.equal((await mock.run(['aiagents', 'show', name])).data.agent.sys_id, TRIAGE, name);
  const { data } = await mock.run(['aiagents', 'show', 'Triage agent']);
  assert.deepEqual(data.tools.map(tool => [tool.name, tool.tool.type ?? null, tool.tool.missing ?? false]), [['Create incident', 'action', false], ['Old lookup', null, true], ['Linear issues', 'mcp', false]]);
  assert.deepEqual(data.tools[0].tool, { sys_id: CREATE_INC, name: 'Create incident', type: 'action', active: true, target_table: 'sys_hub_action_type_definition', target: ACTION });
  assert.ok(data.warnings.some(text => text.includes(`points at ${GONE_TOOL}, which was not found`)), data.warnings.join('\n'));
  assert.deepEqual(data.workflows, [{ sys_id: WF, name: 'Incident triage', active: true, execution_mode: 'copilot', triggers: [{ sys_id: id(80), name: 'New P1', active: true, table: 'incident', channel: '', condition: 'priority=1', run_as: '', schedule: null }] }]);
  assert.equal(data.runs, `jsn aiagents runs --agent ${TRIAGE}`);
  assert.match((await mock.run(['aiagents', 'show', OFF])).data.warnings[0], /inactive: its AI Agent config .* is inactive/);
  const idle = (await mock.run(['aiagents', 'show', IDLE])).data;
  assert.equal(idle.agent.active, true);
  assert.ok(idle.warnings.includes('This agent has no active tool.'));
  // The agent's own trigger links are read by its raw sys_id and table.
  assert.equal(mock.requestsTo('GET', 'sn_aia_trigger_agent_usecase_m2m').at(-1).query, `related_resource_table=sn_aia_agent^related_resource_recordIN${IDLE}`);

  const flows = (await mock.run(['aiagents', 'workflows'])).data;
  assert.deepEqual(flows.workflows.map(w => [w.name, w.active, w.agents.map(a => `${a.name} ${a.active}`), w.triggers.map(tr => tr.name), w.notes]), [['Empty flow', true, [], [], ['It is active and has no active agent.']], ['Incident triage', true, ['Triage agent true', 'Retired agent false'], ['New P1'], []]]);
  assert.deepEqual(mock.writes(), []);
  // A release with its own active column: that flag filters the list, and an inactive config still makes the agent inactive.
  const older = await instance(t, { tables: { sys_dictionary: [...RUN_DICTIONARY, col('sn_aia_agent', 'active', 'Active', 'boolean')], sn_aia_agent: TABLES.sn_aia_agent.map(row => ({ ...row, active: String(row.sys_id !== OFF) })),
    sn_aia_agent_config: TABLES.sn_aia_agent_config.map(row => row.agent === IDLE ? { ...row, active: 'false' } : row) } });
  assert.deepEqual((await older.run(['aiagents', 'list'])).data.agents.map(a => [a.name, a.active]), [['Triage agent', true], ['Idle agent', false]]);
  assert.equal(older.requestsTo('GET', 'sn_aia_agent')[0].query, 'active=true^ORDERBYname^ORDERBYsys_id');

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
    assert.match(run.stdout + run.stderr, /AI Agent Studio \(plugin com\.snc\.sn_aia\) is not installed on this instance: the table sn_aia_\w+ does not exist/, args.join(' '));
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
  assert.deepEqual(runs.data.columns.plan, { state: 'exec_state', reason: 'why', objective: 'goal', workflow: 'flow', agent: 'ai_agent' });
  const [bad, good] = runs.data.runs;
  assert.deepEqual([bad.state, bad.objective, bad.failed, good.failed, good.failed_at], ['failed', 'Triage INC0010001', true, false, null]);
  assert.equal(bad.failed_at, `tool ${CREATE_INC}: error, Mandatory field missing`);
  // A task with no agent column: the run's agent is its plan's, shown once, and no run says "Agents: ?".
  assert.deepEqual([bad.agent.sys_id, bad.tasks[0].agent, runs.data.warnings], [TRIAGE, null, []]);
  assert.match(formatRuns(runs.data), new RegExp(`Agent: ${TRIAGE}\\n  Tasks: failed`));
  assert.doesNotMatch(formatRuns(runs.data), /Agents: \?/);
  assert.equal(mock.requestsTo('GET', 'sn_aia_execution_plan')[0].searchParams.get('sysparm_fields'), 'sys_id,sys_created_on,exec_state,why,goal,flow,ai_agent');
  assert.equal((await mock.run(['aiagents', 'runs', '--failed'])).data.runs.length, 1);
  // By agent: the plans name it, by raw sys_id.
  const mine = (await mock.run(['aiagents', 'runs', '--agent', 'Triage agent'])).data;
  assert.deepEqual(mine.runs.map(run => run.sys_id), [id(100), id(101)]);
  assert.equal(mock.requestsTo('GET', 'sn_aia_execution_plan').find(req => /ai_agent=/.test(req.query)).query, `ai_agent=${TRIAGE}^ORDERBYDESCsys_created_on`);
  assert.equal((await mock.run(['aiagents', 'runs', '--workflow', 'Incident triage'])).data.runs.length, 2);

  const audit = await mock.run(['aiagents', 'audit']);
  assert.equal(audit.exit, 0, audit.stdout + audit.stderr);
  // Agents and workflows switched on by their configs are audited; an agent an active workflow needs is flagged when its config is off.
  assert.match(audit.data.findings.find(f => f.type === 'config_inactive').message, /Retired agent is in active workflow Incident triage, but its AI Agent config is inactive/);
  assert.deepEqual(audit.data.findings.map(f => f.type).sort(), ['agent_without_tools', 'config_inactive', 'inactive_tool', 'mcp_tools_disabled', 'missing_target', 'missing_tool', 'trigger_on_inactive', 'trigger_on_missing', 'workflow_without_agents'].sort());
  assert.ok(audit.data.findings.some(f => f.type === 'missing_target' && f.tool === 'Run subflow'), JSON.stringify(audit.data.findings));
  assert.match(audit.data.findings.find(f => f.type === 'mcp_tools_disabled').message, /sn_aia\.enable_mcp_tool is not set/);
  // The action that exists is checked by sys_id and not reported.
  assert.equal(mock.requestsTo('GET', 'sys_hub_action_type_definition')[0].query, `sys_idIN${ACTION}`);
  assert.ok(!audit.data.findings.some(f => f.tool === 'Create incident' && f.type === 'missing_target'));
  assert.deepEqual(mock.writes(), []);
  // Last, as each new mock takes over the transport. A release whose tasks name their agent: the agent's tasks give the plans.
  const taskDictionary = [...RUN_DICTIONARY.filter(c => c.element !== 'ai_agent'), col('sn_aia_execution_task', 'ai_agent', 'Agent', 'reference', 'sn_aia_agent')];
  const older = await instance(t, { tables: { sys_dictionary: taskDictionary, sn_aia_execution_task: TABLES.sn_aia_execution_task.map(task => ({ ...task, ai_agent: TRIAGE })) } });
  assert.deepEqual((await older.run(['aiagents', 'runs', '--agent', TRIAGE])).data.runs.map(run => run.sys_id), [id(100), id(101)]);
  assert.equal(older.requestsTo('GET', 'sn_aia_execution_task').find(req => /ai_agent=/.test(req.query)).query, `ai_agent=${TRIAGE}^ORDERBYDESCsys_created_on`);
  // A plan row for another agent is the instance misreporting.
  const crossed = await instance(t, { route: req => req.pathname.endsWith('/sn_aia_execution_plan') && /ai_agent=/.test(req.query) ? json({ result: [{ sys_id: id(100), ai_agent: IDLE }] }) : undefined });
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

const INTENT = ['--expect-scope', 'global', '--expect-update-set', 'Fixture Set'];
const posted = (mock, table) => mock.writes().filter(req => req.method === 'POST' && req.pathname === `/api/now/table/${table}`).map(req => req.json());
const patched = (mock, table) => mock.writes().filter(req => req.method === 'PATCH' && req.pathname.startsWith(`/api/now/table/${table}/`)).map(req => [req.pathname.split('/').at(-1), req.json()]);

test('aiagents writes preview until --yes, write what AI Agent Studio writes, refuse bad input with no write, and stop at a failed step', async t => {
  const fs = await import('node:fs'), os = await import('node:os'), path = await import('node:path');
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'jsn-aia-'));
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
  const planDir = path.join(scratch, 'with space');
  fs.mkdirSync(planDir);
  const plan = path.join(planDir, 'plan.md');
  fs.writeFileSync(plan, 'Read the incident, then sort it.');
  const modes = ['copilot', 'autopilot'].map((value, n) => ({ sys_id: id(410 + n), name: 'sn_aia_agent_tool_m2m', element: 'execution_mode', value, inactive: 'false' }));
  const mock = await instance(t, { tables: { sc_cat_item: [], sys_choice: modes, sn_aia_version: [{ sys_id: id(400), target_table: 'sn_aia_agent', target_id: IDLE, version_number: '1', state: 'draft', instructions: '' }],
    sn_aia_usecase: [...TABLES.sn_aia_usecase.map(row => row.sys_id === WF ? { ...row, base_plan: 'Read the incident, then sort it.' } : row)] } });
  const preview = await mock.run(['aiagents', 'create', '--name', 'Change agent', '--role', 'Reviews changes', '--instructions-file', plan, ...INTENT]);
  assert.equal(preview.exit, 0, preview.stdout + preview.stderr);
  assert.deepEqual([preview.data.dry_run, preview.data.steps.map(step => step.table), mock.writes()], [true, ['sn_aia_agent', 'sn_aia_agent_config', 'sn_aia_version'], []]);
  // The rerun is the command as typed, so it keeps the scope and update set the guard needs.
  assert.ok(preview.data.rerun.endsWith(`aiagents create --name 'Change agent' --role 'Reviews changes' --instructions-file '${plan}' ${INTENT.slice(0, 3).join(' ')} 'Fixture Set' --json --yes`), preview.data.rerun);
  // An application file needs the scope and update set it lands in.
  const unguarded = await mock.run(['aiagents', 'create', '--name', 'Change agent']);
  assert.match(unguarded.stdout + unguarded.stderr, /intended scope and update set/);
  const made = await mock.run(['aiagents', 'create', '--name', 'Change agent', '--role', 'Reviews changes', '--instructions-file', plan, ...INTENT, '--yes']);
  assert.equal(made.exit, 0, made.stdout + made.stderr);
  const [agent] = posted(mock, 'sn_aia_agent');
  const agentId = made.data.steps[0].sys_id;
  // The flag goes on the config only: sn_aia_agent has no active column to take it.
  assert.deepEqual([agent.name, agent.internal_name, agent.instructions, agent.strategy, agent.channel, agent.record_type, 'active' in agent], ['Change agent', 'global.global.Change agent', 'Read the incident, then sort it.', 'f0bff21f9f13c6108f431597d90a1c74', 'nap_and_va', 'template', false]);
  assert.deepEqual(posted(mock, 'sn_aia_agent_config'), [{ agent: agentId, active: 'true', public: 'false' }]);
  assert.deepEqual(posted(mock, 'sn_aia_version')[0], { target_table: 'sn_aia_agent', target_id: agentId, version_name: 'V1', version_number: '1', instructions: 'Read the incident, then sort it.', state: 'published' });
  assert.equal(made.data.verified, true);
  const before = mock.writes().length;
  const refusals = [
    [['aiagents', 'create', '--name', 'Triage agent'], /An AI agent named Triage agent already exists/],
    [['aiagents', 'create', '--name', 'X', '--instructions-file', `${plan}.missing`], /Cannot read --instructions-file/],
    [['aiagents', 'update', 'Triage agent', '--role', 'Triage'], /already has those values/],
    [['aiagents', 'create-tool', '--name', 'Lookup', '--type', 'catalog', '--target', id(999)], /No sc_cat_item record/],
    [['aiagents', 'add-tool', 'Triage agent', '--tool', 'Create incident'], /already links Create incident/],
    [['aiagents', 'update-tool-link', 'Triage agent', '--tool', 'Create incident', '--execution-mode', 'supervised'], /--execution-mode must be one of copilot, autopilot/],
    [['aiagents', 'create-workflow', '--name', 'Twice', '--agents', 'Triage agent,Triage agent'], /names the same agent twice/],
    [['aiagents', 'update-workflow', 'Incident triage', '--add-agents', 'Triage agent'], /Triage agent is already in Incident triage/],
    [['aiagents', 'create-trigger', '--workflow', 'Incident triage', '--name', 'New P1', '--table', 'incident', '--condition', 'priority=1', '--when', 'record_create'], /already has a trigger named New P1/],
    [['aiagents', 'add-tool', 'Triage agent', '--tool', 'Run subflow', '--max-auto-executions', '0'], /--max-auto-executions must be an integer from 1 to 100/],
  ];
  for (const [args, pattern] of refusals) {
    const run = await mock.run([...args, ...INTENT, '--yes']);
    assert.notEqual(run.exit, 0, args.join(' '));
    assert.match(run.stdout + run.stderr, pattern, args.join(' '));
  }
  assert.equal(mock.writes().length, before);
  // A bound or a name jsn will not put into a query is refused before the first request.
  const reads = mock.requests.length;
  for (const args of [['add-tool', 'Triage agent', '--tool', 'Run subflow', '--max-auto-executions', '101'], ['update', 'Triage agent', '--name', 'x^ORname=y']]) assert.notEqual((await mock.run(['aiagents', ...args, ...INTENT, '--yes'])).exit, 0);
  assert.deepEqual(mock.requests.slice(reads).filter(req => /\/table\/sn_aia_/.test(req.pathname)), []);
  // Switching an agent off switches its config off, and reads it back from there.
  const off = await mock.run(['aiagents', 'update', 'Triage agent', '--no-active', ...INTENT, '--yes']);
  assert.deepEqual([off.exit, off.data.verified], [0, true], off.stdout + off.stderr);
  assert.deepEqual(patched(mock, 'sn_aia_agent').concat(patched(mock, 'sn_aia_agent_config')), [[id(50), { active: 'false' }]]);
  // --help names the modes the platform's choice list holds, the same list validation falls back to.
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'jsn-aia-help-'));
  const help = spawnSync(process.execPath, [fileURLToPath(new URL('../bin/jsn.js', import.meta.url)), 'aiagents', 'update-tool-link', '--help'], { encoding: 'utf8',
    env: { ...process.env, JSN_NO_VERSION_CHECK: '1', JSN_NO_SKILL_CHECK: '1', JSN_NO_PROMPTS: '1', HOME: home, XDG_CONFIG_HOME: home, XDG_CACHE_HOME: home, JSN_DATA_HOME: home } });
  assert.match(help.stdout, /--execution-mode +copilot or autopilot/, help.stderr);
  const tool = await mock.run(['aiagents', 'create-tool', '--name', 'Raise incident', '--type', 'action', '--target', ACTION, ...INTENT, '--yes']);
  assert.deepEqual(posted(mock, 'sn_aia_tool'), [{ name: 'Raise incident', type: 'action', target_document_table: 'sys_hub_action_type_definition', target_document: ACTION, record_type: 'template', input_schema: '[]', active: 'true' }], tool.stderr);
  await mock.run(['aiagents', 'add-tool', 'Idle agent', '--tool', 'Run subflow', '--execution-mode', 'copilot', ...INTENT, '--yes']);
  assert.deepEqual(posted(mock, 'sn_aia_agent_tool_m2m'), [{ agent: IDLE, tool: FLOW, name: 'Run subflow', active: 'true', execution_mode: 'copilot', max_auto_executions: '10', display_output: 'false', tool_attributes: '{}' }]);
  await mock.run(['aiagents', 'update-tool-link', 'Triage agent', '--tool', 'Create incident', '--execution-mode', 'autopilot', ...INTENT, '--yes']);
  assert.deepEqual(patched(mock, 'sn_aia_agent_tool_m2m'), [[id(60), { execution_mode: 'autopilot' }]]);
  const flow = await mock.run(['aiagents', 'create-workflow', '--name', 'Change review', '--agents', 'Triage agent,Idle agent', '--instructions-file', plan, ...INTENT, '--yes']);
  assert.equal(flow.exit, 0, flow.stdout + flow.stderr);
  const [team, usecase] = flow.data.steps.map(step => step.sys_id);
  assert.deepEqual(posted(mock, 'sn_aia_usecase').map(row => [row.team, row.internal_name, row.base_plan, row.execution_mode, 'active' in row]), [[team, 'global.global.Change review', 'Read the incident, then sort it.', 'copilot', false]]);
  assert.equal('active' in posted(mock, 'sn_aia_team')[0], false);
  assert.deepEqual(posted(mock, 'sn_aia_usecase_config_override'), [{ usecase_configuration: usecase, active: 'true' }]);
  assert.deepEqual(posted(mock, 'sn_aia_team_member'), [{ agent: TRIAGE, team }, { agent: IDLE, team }]);
  await mock.run(['aiagents', 'update-workflow', 'Empty flow', '--add-agents', 'Idle agent', ...INTENT, '--yes']);
  assert.deepEqual(posted(mock, 'sn_aia_team_member').at(-1), { agent: IDLE, team: id(72) });
  const trigger = await mock.run(['aiagents', 'create-trigger', '--workflow', 'Incident triage', '--name', 'New P2', '--table', 'incident', '--condition', 'priority=2', '--when', 'record_create', ...INTENT, '--yes']);
  assert.deepEqual(posted(mock, 'sn_aia_trigger_configuration'), [{ name: 'New P2', internal_name: 'global.global.New P2', usecase: WF, target_table: 'incident', condition: 'priority=2', trigger_flow_definition_type: 'record_create', channel: 'b023fcb3537321106167ddeeff7b12a8', active: 'false' }]);
  assert.deepEqual(posted(mock, 'sn_aia_trigger_agent_usecase_m2m'), [{ trigger_configuration: trigger.data.steps[0].sys_id, related_resource_table: 'sn_aia_usecase', related_resource_record: WF, active: 'false' }]);
  // New instructions for an agent with no published version publish its newest one.
  const later = await mock.run(['aiagents', 'update', 'Idle agent', '--instructions-file', plan, ...INTENT, '--yes']);
  assert.deepEqual(patched(mock, 'sn_aia_version'), [[id(400), { instructions: 'Read the incident, then sort it.', state: 'published' }]], later.stdout + later.stderr);
  // A plan that has not changed is not sent again.
  assert.match((await mock.run(['aiagents', 'update-workflow', 'Incident triage', '--instructions-file', plan, ...INTENT, '--yes'])).stdout, /already has those values/);
  // The instance sends only the fields asked for, so the plan is asked for by name before it is compared.
  assert.ok(mock.requests.some(req => req.pathname.endsWith('/sn_aia_usecase') && req.searchParams.get('sysparm_fields') === 'sys_id,base_plan'));
  await mock.run(['aiagents', 'update-trigger', id(80), '--no-active', ...INTENT, '--yes']);
  assert.deepEqual(patched(mock, 'sn_aia_trigger_configuration'), [[id(80), { active: 'false' }]]);
  // A refused step stops the rest and names what was written; a value that does not read back exits 1.
  const broken = await instance(t, { route: req => req.method === 'POST' && req.pathname.endsWith('/sn_aia_agent_config') ? failure(403, 'Insert denied')
    : req.method === 'POST' && req.pathname.endsWith('/sn_aia_agent') && /Lost agent/.test(req.bodyText) ? json({ result: { sys_id: id(777) } })
    : req.method === 'PATCH' && req.pathname.includes('/sn_aia_tool/') ? json({ result: {} }) : undefined });
  const half = await broken.run(['aiagents', 'create', '--name', 'Half agent', ...INTENT, '--yes']);
  assert.equal(half.exit, 1);
  assert.deepEqual([half.data.steps.map(step => step.table), half.data.failed.table, posted(broken, 'sn_aia_version')], [['sn_aia_agent'], 'sn_aia_agent_config', []]);
  assert.equal(half.data.failed.note, 'The records in steps were written before it and were not undone.');
  const stale = await broken.run(['aiagents', 'update-tool', 'Create incident', '--description', 'Raises one', ...INTENT, '--yes']);
  assert.deepEqual([stale.exit, stale.data.steps[0].mismatches], [1, ['description']]);
  // A record that does not read back stops the rest: no config or version is built on it.
  const configPosts = broken.requestsTo('POST', 'sn_aia_agent_config').length;
  const lost = await broken.run(['aiagents', 'create', '--name', 'Lost agent', ...INTENT, '--yes']);
  assert.deepEqual([lost.exit, lost.data.not_written, broken.requestsTo('POST', 'sn_aia_agent_config').length, posted(broken, 'sn_aia_version')], [1, 2, configPosts, []]);
  // No AI Agent Studio: a write says so before writing anything.
  const absent = await instance(t, { route: req => /\/table\/sn_aia_/.test(req.pathname) ? failure(400, `Invalid table ${req.pathname.split('/').at(-1)}`) : undefined });
  const none = await absent.run(['aiagents', 'create', '--name', 'Any', ...INTENT, '--yes']);
  assert.match(none.stdout + none.stderr, /AI Agent Studio \(plugin com\.snc\.sn_aia\) is not installed/);
  assert.deepEqual(absent.writes(), []);
});

test('mcpservers writes auth scopes only for a server the platform accepts and known clients only when every pattern is visible', async t => {
  const META = id(300), AUTH = id(301), SCOPES = id(302);
  let hidden = 0;
  const mock = await createYamlWorkflowMock(t, {
    tables: {
      sys_db_object: [{ sys_id: META, name: 'sys_metadata', super_class: '' }, { sys_id: AUTH, name: 'sys_auth_scope', super_class: META }, { sys_id: SCOPES, name: 'mcp_auth_scopes', super_class: AUTH }],
      auth_server_connection: [{ sys_id: id(220), resource: 'https://mcp.example.com/mcp' }],
      mcp_auth_scopes: [{ sys_id: id(230), name: 'example_scope', mcp_server: 'https://mcp.example.com/mcp', tool_group: 'read' }],
      mcp_known_client_pattern: [{ sys_id: id(250), client_name: 'Claude', pattern_type: 'redirect_url', pattern_value: 'https://claude.ai/api/mcp/auth_callback', active: 'true' }],
      sys_choice: [{ sys_id: id(260), name: 'mcp_known_client_pattern', element: 'pattern_type', value: 'redirect_url', inactive: 'false' }, { sys_id: id(261), name: 'mcp_known_client_pattern', element: 'pattern_type', value: 'cimd_client_id', inactive: 'false' }],
    },
    route: req => hidden && req.method === 'GET' && req.pathname.endsWith('/mcp_known_client_pattern') ? json({ result: [] }, { headers: { 'X-Total-Count': String(hidden) } }) : undefined,
  });
  const scope = ['mcpservers', 'add-scope', '--name', 'write_scope', '--server', 'https://mcp.example.com/mcp', '--tool-group', 'write'];
  const preview = await mock.run([...scope, ...INTENT]);
  assert.equal(preview.exit, 0, preview.stdout + preview.stderr);
  assert.ok(preview.data.rerun.endsWith(`${scope.join(' ')} ${INTENT.slice(0, 3).join(' ')} 'Fixture Set' --json --yes`), preview.data.rerun);
  // Auth scopes are application files: the guard asks for the scope and update set.
  const unguarded = await mock.run(scope);
  assert.match(unguarded.stdout + unguarded.stderr, /intended scope and update set/);
  const made = await mock.run([...scope, ...INTENT, '--yes']);
  assert.deepEqual([made.exit, made.data.verified, posted(mock, 'mcp_auth_scopes')], [0, true, [{ name: 'write_scope', mcp_server: 'https://mcp.example.com/mcp', tool_group: 'write' }]]);
  const before = mock.writes().length;
  for (const [args, pattern] of [
    [['add-scope', '--name', 'other', '--server', 'https://nowhere.example.com', '--tool-group', 'all'], /No MCP server connection \(auth_server_connection\) has the resource https:\/\/nowhere\.example\.com/],
    [['update-scope', 'example_scope', '--server', 'https://nowhere.example.com'], /No MCP server connection/],
    [['update-scope', 'example_scope', '--name', 'write_scope'], /named write_scope already exists/],
    [['add-scope', '--name', 'example_scope', '--server', 'https://mcp.example.com/mcp', '--tool-group', 'all'], /named example_scope already exists/],
    [['add-client', '--client', 'Other', '--type', 'redirect_url', '--pattern', 'https://claude.ai/api/mcp/auth_callback'], /Claude already has the redirect_url pattern/],
    [['add-client', '--client', 'Other', '--type', 'ftp', '--pattern', 'x'], /--type must be one of redirect_url, cimd_client_id/],
  ]) {
    const run = await mock.run(['mcpservers', ...args, ...INTENT, '--yes']);
    assert.notEqual(run.exit, 0, args.join(' '));
    assert.match(run.stdout + run.stderr, pattern, args.join(' '));
  }
  assert.equal(mock.writes().length, before);
  // Known clients are not application files, so they need no update set.
  const client = await mock.run(['mcpservers', 'add-client', '--client', 'Cursor', '--type', 'redirect_url', '--pattern', 'cursor://auth', '--yes']);
  assert.deepEqual([client.exit, posted(mock, 'mcp_known_client_pattern')], [0, [{ client_name: 'Cursor', pattern_type: 'redirect_url', pattern_value: 'cursor://auth', active: 'true' }]], client.stderr);
  await mock.run(['mcpservers', 'update-client', id(250), '--no-active', '--yes']);
  assert.deepEqual(patched(mock, 'mcp_known_client_pattern'), [[id(250), { active: 'false' }]]);
  // Patterns the session cannot see make a duplicate impossible to rule out: refuse and name the elevation.
  hidden = 3;
  const blind = await mock.run(['mcpservers', 'add-client', '--client', 'Zed', '--type', 'redirect_url', '--pattern', 'zed://auth', '--yes']);
  assert.match(blind.stdout + blind.stderr, /3 known-client pattern\(s\) are hidden[\s\S]*--elevate security_admin/);
  assert.equal(posted(mock, 'mcp_known_client_pattern').length, 1);
});
