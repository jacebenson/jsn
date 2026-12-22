import process from 'node:process';
import { deferredFamilyDefinition } from '../command-families.js';
import { MODES, TOOL_TARGETS, TRIGGER_WHEN, addTool, rerunWithYes, createAgent, createTool, createTrigger, createWorkflow, formatWrite, updateAgent, updateTool, updateToolLink, updateTrigger, updateWorkflow } from '../aiagents-write.js';
import { auditAgents, formatAudit, formatList, formatRuns, formatShow, formatWorkflows, listAgents, listRuns, listWorkflows, showAgent } from '../aiagents.js';

const paging = (sub, limit) => sub.option('all', { type: 'boolean', default: false, describe: 'Include inactive ones' })
  .option('limit', { type: 'number', default: limit, describe: 'Page size (1-200)' })
  .option('offset', { type: 'number', default: 0, describe: 'Nonnegative page offset' });
const ABSENT = 'When AI Agent Studio (com.snc.sn_aia) is not installed, it says so and exits nonzero.';

const yes = sub => sub.option('yes', { type: 'boolean', default: false, describe: 'Write it; without --yes, preview only' });
const active = (sub, create) => sub.option('active', { type: 'boolean', describe: create === 'off' ? 'Active (default false, as AI Agent Studio leaves a new trigger)' : create ? 'Active (default true; --no-active creates it inactive)' : 'Switch it on (--active) or off (--no-active)' });
const GUARD = 'AI Agent Studio records are application files, so the scope and update set guard applies (--expect-scope, --expect-update-set). Every input is checked before the first write; each record is read back, and a write that fails or does not read back stops the rest and exits 1 naming what was written. Nothing runs an agent.';
// Each write flag and the argv key it reads, for the rerun line.
const FLAGS = { name: 'name', description: 'description', role: 'role', 'instructions-file': 'instructionsFile', type: 'type', target: 'target', tool: 'tool', 'execution-mode': 'executionMode',
  'max-auto-executions': 'maxAutoExecutions', 'display-output': 'displayOutput', agents: 'agents', 'add-agents': 'addAgents', workflow: 'workflow', table: 'table', condition: 'condition', when: 'when', channel: 'channel', active: 'active' };
const flags = argv => Object.entries(FLAGS).flatMap(([flag, key]) => argv[key] === undefined ? [] : typeof argv[key] === 'boolean' ? [argv[key] ? `--${flag}` : `--no-${flag}`] : [`--${flag}`, String(argv[key])]);

export function aiagentsCmd(wrap) {
  const write = (verb, positional, run) => wrap(async (argv, app) => {
    app.requireInstance();
    const data = await run(app.sdk, { ...argv, writeScope: app.mutationContext?.scope });
    if (data.dry_run) data.rerun = rerunWithYes(argv, ['aiagents', verb, ...(positional ? [argv[positional]] : []), ...flags(argv)]);
    Object.defineProperty(data, '_formatted', { value: formatWrite(data), enumerable: false });
    if (data.dry_run) return app.ok(data, { summary: `Preview: ${verb} would write ${data.steps.length} record(s); nothing written`, breadcrumbs: [{ action: verb, cmd: data.rerun, description: `Run ${verb}` }] });
    app.ok(data, { summary: data.verified ? `${verb}: wrote ${data.steps.length} record(s)` : `${verb}: ${data.failed ? 'stopped after a failed write' : 'a record did not read back as sent'}` });
    if (!data.verified) process.exitCode = 1;
  });
  const respond = (app, data, format, summary) => {
    Object.defineProperty(data, '_formatted', { value: format(data), enumerable: false });
    app.ok(data, { summary });
  };
  return {
    ...deferredFamilyDefinition('aiagents'),
    builder: y => y.strict().command({ command: 'list', describe: 'AI agents with their type, config, tool and workflow counts (read-only)',
      discoveryTasks: [{ phrases: ['ai agents', 'ai agent studio', 'list ai agents', 'agentic ai', 'now assist agents'], args: [], description: 'List AI agents with their tools and workflows' }],
      builder: sub => paging(sub, 50).epilogue(`Active agents by default. ${ABSENT}`),
      handler: wrap(async (argv, app) => {
        app.requireInstance();
        const data = await listAgents(app.sdk, { all: argv.all, limit: argv.limit, offset: argv.offset });
        respond(app, data, formatList, `${data.counts.agents} AI agent(s), ${data.counts.without_tools} active with no tools${data.pagination.has_more ? ', more available' : ''}`);
      }),
    }).command({ command: 'show <agent>', describe: 'One AI agent: its config, tools and what each is built on, workflows, and triggers (read-only)',
      discoveryTasks: [{ phrases: ['ai agent tools', 'what tools does the agent have', 'ai agent triggers', 'show ai agent'], args: ['<agent>'], description: 'Show an AI agent with its tools, workflows and triggers' }],
      builder: sub => sub.positional('agent', { type: 'string', describe: 'Agent sys_id, name or internal name' })
        .epilogue(`Reads sn_aia_agent and its links: sn_aia_agent_config, sn_aia_agent_tool_m2m and sn_aia_tool, sn_aia_team_member and the sn_aia_usecase on the same team, sn_aia_trigger_configuration. Whether an agent or workflow is active comes from its config (and its own active column, on releases that have one). A link to a missing record is reported, never dropped. ${ABSENT}`),
      handler: wrap(async (argv, app) => {
        app.requireInstance();
        const data = await showAgent(app.sdk, argv.agent);
        respond(app, data, formatShow, `${data.agent.name}: ${data.agent.active ? 'active' : 'inactive'}, ${data.tools.length} tool(s), ${data.workflows.length} workflow(s), ${data.triggers.length} trigger(s)${data.warnings.length ? `, ${data.warnings.length} warning(s)` : ''}`);
      }),
    }).command({ command: 'workflows', describe: 'Agentic workflows (use cases) with their agents and triggers (read-only)',
      discoveryTasks: [{ phrases: ['agentic workflow', 'agentic workflows', 'ai agent use case', 'ai agent triggers'], args: [], description: 'List agentic workflows with their agents and triggers' }],
      builder: sub => paging(sub, 50).epilogue(`Active workflows by default; an active one with no active agent is flagged. ${ABSENT}`),
      handler: wrap(async (argv, app) => {
        app.requireInstance();
        const data = await listWorkflows(app.sdk, { all: argv.all, limit: argv.limit, offset: argv.offset });
        respond(app, data, formatWorkflows, `${data.counts.workflows} agentic workflow(s), ${data.counts.with_notes} flagged${data.pagination.has_more ? ', more available' : ''}`);
      }),
    }).command({ command: 'runs', describe: 'Recent AI agent executions and where each failed: the agent, tool and state reason (read-only)',
      discoveryTasks: [{ phrases: ['ai agent executions', 'ai agent runs', 'execution plan', 'why did the ai agent fail', 'agent failed'], args: [], description: 'List recent AI agent executions and where they failed' }],
      builder: sub => sub.option('agent', { type: 'string', describe: 'Only runs this agent took part in (sys_id, name or internal name)' })
        .option('workflow', { type: 'string', describe: 'Only runs of this agentic workflow' })
        .option('failed', { type: 'boolean', default: false, describe: 'Only runs whose state is a failure or error (looks at the newest 500)' })
        .option('limit', { type: 'number', default: 20, describe: 'Runs to show (1-100)' })
        .epilogue([
          'Reads sn_aia_execution_plan, then its sn_aia_execution_task and sn_aia_tools_execution rows. The docs name these tables but not their columns, so the columns are found in the dictionary: by reference and by the labels Objective, Execution state and State reason.',
          'Failed at names the first tool execution, else the first agent task, whose state reads as a failure or error. Times are UTC.',
          ABSENT,
        ].join('\n')),
      handler: wrap(async (argv, app) => {
        app.requireInstance();
        const data = await listRuns(app.sdk, { agent: argv.agent, workflow: argv.workflow, failed: argv.failed, limit: argv.limit });
        respond(app, data, formatRuns, `${data.counts.runs} run(s), ${data.counts.failed} with a failure`);
      }),
    }).command({ command: 'audit', describe: 'Find broken AI agent setup: agents with no tools, links to missing tools or agents, tools on missing records, triggers on inactive workflows (read-only)',
      discoveryTasks: [{ phrases: ['audit ai agents', 'ai agent problems', 'broken ai agent', 'agent with no tools'], args: [], description: 'Audit AI agents, tools, workflows and triggers for broken links' }],
      builder: sub => sub.epilogue([
        'Checks: agent_without_tools, inactive_tool, missing_tool, config_inactive, missing_agent, missing_workflow, workflow_without_agents, trigger_on_inactive, trigger_on_missing, missing_target (an action, subflow, skill, catalog item or topic a tool is built on), mcp_tools_disabled.',
        'Each table is read up to 2,000 rows; a check that needs a cut table is skipped and named. A referenced record is looked up by sys_id before it is called missing.',
        ABSENT,
      ].join('\n')),
      handler: wrap(async (argv, app) => {
        app.requireInstance();
        const data = await auditAgents(app.sdk);
        respond(app, data, formatAudit, `${data.counts.findings} finding(s) across ${data.counts.agents} agent(s)`);
      }),
    }).command({ command: 'create', describe: 'Create an AI agent with its config and a first version (preview unless --yes)',
      builder: sub => active(yes(sub.option('name', { type: 'string', demandOption: true, describe: 'Agent name' }).option('description', { type: 'string', describe: 'What the agent does' })
        .option('role', { type: 'string', describe: 'The agent\'s role' }).option('instructions-file', { type: 'string', describe: 'File holding the agent\'s instructions' })), true)
        .epilogue(`Writes sn_aia_agent, sn_aia_agent_config and sn_aia_version V1 (published when instructions are given, else draft), as the SDK's AiAgent does. Refuses a name already in use. It does not create the agent's access ACL: set who may use it in AI Agent Studio. ${GUARD}\nExample: jsn aiagents create --name "Triage agent" --role "Sorts incidents" --instructions-file triage.md --yes`),
      handler: write('create', null, (sdk, argv) => createAgent(sdk, { name: argv.name, description: argv.description, role: argv.role, instructionsFile: argv.instructionsFile, active: argv.active !== false, scope: argv.writeScope, yes: argv.yes === true })),
    }).command({ command: 'update <agent>', describe: 'Change an AI agent\'s name, description, role or instructions, or switch it on or off (preview unless --yes)',
      builder: sub => active(yes(sub.positional('agent', { type: 'string', describe: 'Agent sys_id, name or internal name' }).option('name', { type: 'string', describe: 'New name' })
        .option('description', { type: 'string', describe: 'Description' }).option('role', { type: 'string', describe: 'Role' }).option('instructions-file', { type: 'string', describe: 'File holding new instructions' })), false)
        .epilogue(`Sends only what changes. --active also sets the agent's config. New instructions also go to its published version; with none published, the newest version is published with them. ${GUARD}`),
      handler: write('update', 'agent', (sdk, argv) => updateAgent(sdk, argv.agent, { name: argv.name, description: argv.description, role: argv.role, instructionsFile: argv.instructionsFile, active: argv.active, yes: argv.yes === true })),
    }).command({ command: 'create-tool', describe: 'Create an AI agent tool built on an action, subflow, Now Assist skill, catalog item or topic (preview unless --yes)',
      builder: sub => active(yes(sub.option('name', { type: 'string', demandOption: true, describe: 'Tool name' }).option('type', { type: 'string', demandOption: true, choices: Object.keys(TOOL_TARGETS), describe: 'What the tool runs' })
        .option('target', { type: 'string', demandOption: true, describe: 'sys_id of the action, subflow, skill config, catalog item or topic' }).option('description', { type: 'string', describe: 'Description the model reads' })), true)
        .epilogue(`Writes one sn_aia_tool row with the target table the SDK maps each type to, after checking the target exists. ${GUARD}`),
      handler: write('create-tool', null, (sdk, argv) => createTool(sdk, { name: argv.name, type: argv.type, target: argv.target, description: argv.description, active: argv.active !== false, yes: argv.yes === true })),
    }).command({ command: 'update-tool <tool>', describe: 'Change an AI agent tool\'s name or description, or switch it on or off (preview unless --yes)',
      builder: sub => active(yes(sub.positional('tool', { type: 'string', describe: 'Tool sys_id or name' }).option('name', { type: 'string', describe: 'New name' }).option('description', { type: 'string', describe: 'Description' })), false).epilogue(GUARD),
      handler: write('update-tool', 'tool', (sdk, argv) => updateTool(sdk, argv.tool, { name: argv.name, description: argv.description, active: argv.active, yes: argv.yes === true })),
    }).command({ command: 'add-tool <agent>', describe: 'Give an AI agent a tool (preview unless --yes)',
      builder: sub => yes(sub.positional('agent', { type: 'string', describe: 'Agent sys_id, name or internal name' }).option('tool', { type: 'string', demandOption: true, describe: 'Tool sys_id or name' })
        .option('name', { type: 'string', describe: 'Name on the link (default: the tool\'s)' }).option('execution-mode', { type: 'string', describe: `${MODES.join(' or ')} (default autopilot); the instance's choice list decides` })
        .option('max-auto-executions', { type: 'number', describe: 'Most runs without a person (default 10)' }).option('display-output', { type: 'boolean', describe: 'Show the tool output to the user' }))
        .epilogue(`Writes one sn_aia_agent_tool_m2m row. Refuses when the agent already links the tool. ${GUARD}`),
      handler: write('add-tool', 'agent', (sdk, argv) => addTool(sdk, argv.agent, { tool: argv.tool, name: argv.name, executionMode: argv.executionMode, maxAutoExecutions: argv.maxAutoExecutions, displayOutput: argv.displayOutput, yes: argv.yes === true })),
    }).command({ command: 'update-tool-link <agent>', describe: 'Change how an AI agent uses one tool, or switch the link on or off (preview unless --yes)',
      builder: sub => active(yes(sub.positional('agent', { type: 'string', describe: 'Agent sys_id, name or internal name' }).option('tool', { type: 'string', demandOption: true, describe: 'Tool sys_id or name' })
        .option('execution-mode', { type: 'string', describe: `${MODES.join(' or ')}; the instance's choice list decides` }).option('max-auto-executions', { type: 'number', describe: 'Most runs without a person' }).option('display-output', { type: 'boolean', describe: 'Show the tool output to the user' })), false).epilogue(GUARD),
      handler: write('update-tool-link', 'agent', (sdk, argv) => updateToolLink(sdk, argv.agent, { tool: argv.tool, active: argv.active, executionMode: argv.executionMode, maxAutoExecutions: argv.maxAutoExecutions, displayOutput: argv.displayOutput, yes: argv.yes === true })),
    }).command({ command: 'create-workflow', describe: 'Create an agentic workflow with its team of agents and a first version (preview unless --yes)',
      builder: sub => active(yes(sub.option('name', { type: 'string', demandOption: true, describe: 'Workflow name' }).option('agents', { type: 'string', demandOption: true, describe: 'Comma-separated agent sys_ids or names' })
        .option('description', { type: 'string', describe: 'Description' }).option('instructions-file', { type: 'string', describe: 'File holding the workflow\'s instructions (its plan)' }).option('execution-mode', { type: 'string', describe: 'copilot (default) or autopilot' })), true)
        .epilogue(`Writes sn_aia_team, sn_aia_usecase, its sn_aia_usecase_config_override, one sn_aia_team_member per agent and sn_aia_version V1, as the SDK's AiAgenticWorkflow does. Refuses a name in use, an unknown or repeated agent. It does not create the workflow's access ACL. ${GUARD}`),
      handler: write('create-workflow', null, (sdk, argv) => createWorkflow(sdk, { name: argv.name, description: argv.description, instructionsFile: argv.instructionsFile, agents: argv.agents, executionMode: argv.executionMode, active: argv.active !== false, scope: argv.writeScope, yes: argv.yes === true })),
    }).command({ command: 'update-workflow <workflow>', describe: 'Change an agentic workflow, add agents to it, or switch it on or off (preview unless --yes)',
      builder: sub => active(yes(sub.positional('workflow', { type: 'string', describe: 'Workflow sys_id, name or internal name' }).option('name', { type: 'string', describe: 'New name' }).option('description', { type: 'string', describe: 'Description' })
        .option('instructions-file', { type: 'string', describe: 'File holding new instructions' }).option('execution-mode', { type: 'string', describe: 'copilot or autopilot' }).option('add-agents', { type: 'string', describe: 'Comma-separated agents to add' })), false)
        .epilogue(`Sends only what changes. New instructions also go to its published version, or publish the newest one when none is. ${GUARD}`),
      handler: write('update-workflow', 'workflow', (sdk, argv) => updateWorkflow(sdk, argv.workflow, { name: argv.name, description: argv.description, instructionsFile: argv.instructionsFile, addAgents: argv.addAgents, executionMode: argv.executionMode, active: argv.active, yes: argv.yes === true })),
    }).command({ command: 'create-trigger', describe: 'Start an agentic workflow when a record matches a condition (preview unless --yes)',
      builder: sub => active(yes(sub.option('workflow', { type: 'string', demandOption: true, describe: 'Workflow sys_id, name or internal name' }).option('name', { type: 'string', demandOption: true, describe: 'Trigger name' })
        .option('table', { type: 'string', demandOption: true, describe: 'Table whose records start it' }).option('condition', { type: 'string', demandOption: true, describe: 'Encoded query a record must match' })
        .option('when', { type: 'string', demandOption: true, choices: TRIGGER_WHEN, describe: 'Whether a record being created, updated, or either starts it' }).option('channel', { type: 'string', describe: 'Channel sys_id (default: the Now Assist Panel)' })), 'off')
        .epilogue(`Writes a sn_aia_trigger_configuration row and its sn_aia_trigger_agent_usecase_m2m mapping, as the SDK's AiAgenticWorkflow does, inactive unless --active. Refuses an unknown table or a trigger name the workflow already has. Scheduled triggers are set up in AI Agent Studio. ${GUARD}`),
      handler: write('create-trigger', null, (sdk, argv) => createTrigger(sdk, { workflow: argv.workflow, name: argv.name, table: argv.table, condition: argv.condition, when: argv.when, channel: argv.channel, active: argv.active === true, scope: argv.writeScope, yes: argv.yes === true })),
    }).command({ command: 'update-trigger <trigger>', describe: 'Change an agentic workflow trigger, or switch it on or off (preview unless --yes)',
      builder: sub => active(yes(sub.positional('trigger', { type: 'string', describe: 'Trigger sys_id' }).option('name', { type: 'string', describe: 'New name' }).option('table', { type: 'string', describe: 'Table' }).option('condition', { type: 'string', describe: 'Encoded query' }).option('when', { type: 'string', choices: TRIGGER_WHEN, describe: 'Record created, updated, or either' })), false).epilogue(GUARD),
      handler: write('update-trigger', 'trigger', (sdk, argv) => updateTrigger(sdk, argv.trigger, { name: argv.name, table: argv.table, condition: argv.condition, when: argv.when, active: argv.active, yes: argv.yes === true })),
    }),
  };
}
