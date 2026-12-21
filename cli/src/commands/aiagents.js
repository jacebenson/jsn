import { deferredFamilyDefinition } from '../command-families.js';
import { auditAgents, formatAudit, formatList, formatRuns, formatShow, formatWorkflows, listAgents, listRuns, listWorkflows, showAgent } from '../aiagents.js';

const paging = (sub, limit) => sub.option('all', { type: 'boolean', default: false, describe: 'Include inactive ones' })
  .option('limit', { type: 'number', default: limit, describe: 'Page size (1-200)' })
  .option('offset', { type: 'number', default: 0, describe: 'Nonnegative page offset' });
const ABSENT = 'When AI Agent Studio (com.snc.sn_aia) is not installed, it says so and exits nonzero.';

export function aiagentsCmd(wrap) {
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
        .epilogue(`Reads sn_aia_agent and its links: sn_aia_agent_config, sn_aia_agent_tool_m2m and sn_aia_tool, sn_aia_team_member and sn_aia_usecase, sn_aia_trigger_configuration. A link to a missing record is reported, never dropped. ${ABSENT}`),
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
    }),
  };
}
