import { deferredFamilyDefinition } from '../command-families.js';
import { buildRerunCommand } from '../helpers.js';
import { invalidateAfterMutation } from '../query-validate.js';
import { listAssistants, showAssistant, assistantChannels, auditAssistants, formatList, formatShow, formatChannels, formatAudit, formatWrite, applyPlan,
  planCreate, planUpdate, planSetTopic, planUnsetTopic, planPromote, planDemote, planAddSearch, planRemoveSearch, planAddTool, planRemoveTool, planSetMessage, planUnsetMessage, planCommandChannel } from '../va-assistants.js';

const respond = (app, data, format, summary, breadcrumbs) => {
  Object.defineProperty(data, '_formatted', { value: format(data), enumerable: false });
  app.ok(data, { summary, ...(breadcrumbs ? { breadcrumbs } : {}) });
};
const ASSISTANT = ['assistant', { type: 'string', describe: 'The assistant: sys_id or exact name' }];
const yes = y => y.option('yes', { type: 'boolean', default: false, describe: 'Write the change; without it, preview' });
const fieldOptions = (y, create) => y
  .option('name', { type: 'string', ...(create ? { demandOption: true } : {}), describe: 'Name (up to 50 characters)' })
  .option('description', { type: 'string', describe: 'Description' })
  .option('discovery', { type: 'string', choices: ['nlu', 'llm'], describe: 'Topic discovery: nlu (NLU/keyword) or llm' })
  .option('order', { type: 'number', describe: 'Lower order wins when several assistants apply; under 1000' })
  .option('condition', { type: 'string', describe: 'Encoded query on the interaction context, e.g. u_liveagent_portal=esc; empty applies everywhere' })
  .option('active', { type: 'boolean', describe: 'On (--active) or off (--no-active)' });

// One write verb: plan (every refusal happens here, before any write), preview without --yes, else write and read back.
const write = (wrap, command, describe, builder, plan, epilogue) => ({
  command, describe: `${describe}; previews without --yes`,
  builder: y => yes(builder(y.strict())).epilogue([epilogue, 'Each change is read back after it is written, and the command exits nonzero unless every one holds.'].filter(Boolean).join('\n')),
  handler: wrap(async (argv, app) => {
    app.requireInstance();
    const planned = await plan(app.sdk, argv, app.mutationContext);
    // The preview already needed the capture context, so the rerun carries it.
    const context = [['--expect-scope', argv.expectScope], ['--expect-update-set', argv.expectUpdateSet]].filter(([, value]) => value).flat();
    if (argv.yes !== true) {
      const positionals = [...command.matchAll(/<([^>]+)>/g)].map(m => String(argv[m[1]]));
      const data = { ...planned, dry_run: true, writes_performed: false, rerun: buildRerunCommand(argv, { rerun: ['assistants', command.split(' ')[0], ...positionals, ...rerunArgs(argv), '--yes', ...context] }) };
      return respond(app, data, formatWrite, `Dry run: would ${planned.changes.map(c => c.describe).join('; ')}; nothing written`);
    }
    const data = { ...await applyPlan(app.sdk, planned), dry_run: false };
    for (const table of new Set(planned.changes.map(c => c.table))) invalidateAfterMutation(app, table);
    if (!data.verified) process.exitCode = 1;
    const id = data.assistant?.sys_id || data.changes.find(c => c.table === 'sys_cs_context_profile')?.sys_id;
    respond(app, data, formatWrite, data.verified ? `Done: ${planned.changes.map(c => c.describe).join('; ')}` : `Not confirmed on read-back: ${data.changes.find(c => !c.verified)?.describe}`,
      id ? [{ action: 'show', cmd: `jsn assistants show ${id}`, description: 'The assistant and everything attached' }] : undefined);
  }),
});
// The positionals are already in argv._; the flags a verb was given go back on its rerun.
const FLAGS = ['name', 'description', 'discovery', 'order', 'condition', 'active', 'ui', 'text'];
const rerunArgs = argv => FLAGS.filter(flag => argv[flag] !== undefined).flatMap(flag => typeof argv[flag] === 'boolean' ? [`--${argv[flag] ? '' : 'no-'}${flag}`] : [`--${flag}`, String(argv[flag])]);

export function assistantsCmd(wrap) {
  const paging = sub => sub.option('limit', { type: 'number', default: 100, describe: 'Page size (1-200)' }).option('offset', { type: 'number', default: 0, describe: 'Nonnegative page offset' });
  return {
    ...deferredFamilyDefinition('assistants'),
    builder: y => y.strict()
      .command({ command: 'list', describe: 'Each Virtual Agent assistant: active, order, discovery (NLU or LLM), condition, and how many setup topics, promoted topics, search mappings, tools, skills and messages it has (read-only)',
        discoveryTasks: [{ phrases: ['virtual agent assistant', 'list assistants', 'chat experience', 'custom greetings and setup', 'va assistants'], args: [], description: 'List Virtual Agent assistants' }],
        builder: paging,
        handler: wrap(async (argv, app) => {
          app.requireInstance();
          const data = await listAssistants(app.sdk, { limit: argv.limit, offset: argv.offset });
          respond(app, data, formatList, `${data.assistants.length} assistant(s), ${data.assistants.filter(a => a.active).length} active${data.pagination.has_more ? ', more available' : ''}`);
        }) })
      .command({ command: 'show <assistant>', describe: 'One assistant with everything attached: setup topics (its own and those it takes from the default), promoted topics, search mapping and profile, messages, tools, preferred skills, linked assistants and limited topics (read-only)',
        discoveryTasks: [{ phrases: ['assistant setup topics', 'promoted topics', 'assistant greeting', 'assistant fallback topic', 'assistant search profile'], args: ['<assistant>'], description: 'Show what an assistant is set up with' }],
        builder: sub => sub.positional(...ASSISTANT).epilogue('A setup topic or promoted topic the platform\'s picker would not offer (inactive, unpublished, a library topic, or the wrong discovery) is flagged.'),
        handler: wrap(async (argv, app) => {
          app.requireInstance();
          const data = await showAssistant(app.sdk, argv.assistant);
          respond(app, data, formatShow, `${data.assistant.name}: ${data.setup_topics.length} setup topic(s), ${data.promoted_topics.length} promoted, ${data.search.length} search mapping(s), ${data.messages.length} message(s)${data.warnings.length ? `, ${data.warnings.length} warning(s)` : ''}`);
        }) })
      .command({ command: 'channels', describe: 'Messaging channels with their providers, identities and the commands turned off on each, and which assistant serves them (read-only)',
        discoveryTasks: [{ phrases: ['virtual agent channels', 'messaging channel', 'provider channel identity', 'which assistant serves'], args: [], description: 'List channels and the assistant each gets' }],
        builder: sub => sub.epilogue('Every channel gets the lowest-ordered active assistant whose condition matches the conversation, else the one with no condition. Message auth is named as set or not; its credentials are never read.'),
        handler: wrap(async (argv, app) => {
          app.requireInstance();
          const data = await assistantChannels(app.sdk);
          respond(app, data, formatChannels, `${data.channels.length} channel(s); fallback assistant ${data.assistants.fallback?.name ?? 'none'}, ${data.assistants.conditional.length} conditional`);
        }) })
      .command({ command: 'audit', describe: 'Find what breaks assistants: no fallback assistant, setup and promoted topics that are inactive or the wrong discovery, search mappings and sources pointing at missing applications, tables or knowledge bases, topics no active assistant offers, and rows of deleted assistants (read-only)',
        discoveryTasks: [{ phrases: ['audit virtual agent', 'assistant problems', 'topics no assistant offers', 'inactive promoted topics', 'search source missing knowledge base'], args: [], description: 'Audit assistants and their configuration' }],
        builder: sub => sub,
        handler: wrap(async (argv, app) => {
          app.requireInstance();
          const data = await auditAssistants(app.sdk);
          respond(app, data, formatAudit, `${data.counts.findings} finding(s) across ${data.counts.assistants} assistant(s)`);
        }) })
      .command(write(wrap, 'create', 'Create an assistant', y => fieldOptions(y, true),
        (sdk, argv) => planCreate(sdk, { name: argv.name, description: argv.description, discovery: argv.discovery, order: argv.order, condition: argv.condition, active: argv.active }),
        'A new assistant takes the default\'s setup topics until it sets its own. Order must be under 1000.'))
      .command(write(wrap, 'update <assistant>', 'Change an assistant\'s name, description, discovery, order, condition or active state', y => fieldOptions(y.positional(...ASSISTANT), false),
        (sdk, argv, context) => planUpdate(sdk, argv.assistant, { name: argv.name, description: argv.description, discovery: argv.discovery, order: argv.order, condition: argv.condition, active: argv.active, context }),
        'Changing discovery is refused while a setup or promoted topic would not fit it. The default takes no condition.'))
      .command(write(wrap, 'set-topic <assistant> <type> <topic>', 'Set an assistant\'s setup topic for one type (greeting, fallback, error, explore_help, live_agent, closing, survey, anything_else, ai_search_fallback)',
        y => y.positional(...ASSISTANT).positional('type', { type: 'string', describe: 'Setup topic type' }).positional('topic', { type: 'string', describe: 'Topic: sys_id or exact name' }),
        (sdk, argv, context) => planSetTopic(sdk, argv.assistant, argv.type, argv.topic, { context }), 'The topic must be one the Setup topic picker offers: active, published, a setup topic, and the assistant\'s discovery.'))
      .command(write(wrap, 'unset-topic <assistant> <type>', 'Remove an assistant\'s own setup topic for one type, so the default\'s applies',
        y => y.positional(...ASSISTANT).positional('type', { type: 'string', describe: 'Setup topic type' }),
        (sdk, argv, context) => planUnsetTopic(sdk, argv.assistant, argv.type, { context }), 'On the default the topic is cleared instead; its greeting, explore_help, error and fallback cannot be.'))
      .command(write(wrap, 'promote <assistant> <topic>', 'Promote a topic in an assistant\'s chat window, or move it with --order',
        y => y.positional(...ASSISTANT).positional('topic', { type: 'string', describe: 'Topic: sys_id or exact name' }).option('order', { type: 'number', describe: 'Position (default 100)' }),
        (sdk, argv, context) => planPromote(sdk, argv.assistant, argv.topic, { order: argv.order, context }), 'Up to six topics; each must be active, published, visible, not a system topic, and the assistant\'s discovery.'))
      .command(write(wrap, 'demote <assistant> <topic>', 'Stop promoting a topic',
        y => y.positional(...ASSISTANT).positional('topic', { type: 'string', describe: 'Topic: sys_id or exact name' }), (sdk, argv, context) => planDemote(sdk, argv.assistant, argv.topic, { context })))
      .command(write(wrap, 'add-search <assistant> <application>', 'Map a search application configuration to an assistant',
        y => y.positional(...ASSISTANT).positional('application', { type: 'string', describe: 'Search application configuration: sys_id or name' }).option('ui', { type: 'string', describe: 'Search UI (EVAM) definition; default the one the default assistant uses' }),
        (sdk, argv, context) => planAddSearch(sdk, argv.assistant, argv.application, { ui: argv.ui, context }), 'One mapping per assistant. jsn aisearch apps lists the applications and jsn aisearch profile shows their sources.'))
      .command(write(wrap, 'remove-search <assistant>', 'Remove an assistant\'s search mapping', y => y.positional(...ASSISTANT), (sdk, argv, context) => planRemoveSearch(sdk, argv.assistant, { context })))
      .command(write(wrap, 'add-tool <assistant> <type> <tool>', 'Add an AI agent tool (sn_aia_agent_tool_m2m) to an assistant for one setup type',
        y => y.positional(...ASSISTANT).positional('type', { type: 'string', describe: 'Setup type, e.g. greeting or fallback' }).positional('tool', { type: 'string', describe: 'sys_id of the sn_aia_agent_tool_m2m record' }),
        (sdk, argv, context) => planAddTool(sdk, argv.assistant, argv.type, argv.tool, { context }), 'Needs AI Agents installed; the form offers no other tool table.'))
      .command(write(wrap, 'remove-tool <assistant> <tool>', 'Remove a tool from an assistant', y => y.positional(...ASSISTANT).positional('tool', { type: 'string', describe: 'sys_id of the tool or of its setup row' }),
        (sdk, argv, context) => planRemoveTool(sdk, argv.assistant, argv.tool, { context })))
      .command(write(wrap, 'set-message <assistant> <type>', 'Set an assistant\'s message of one type (greeting, fallback, ai_greeting, live_agent and the rest)',
        y => y.positional(...ASSISTANT).positional('type', { type: 'string', describe: 'Message type' }).option('text', { type: 'string', demandOption: true, describe: 'The message' }),
        (sdk, argv, context) => planSetMessage(sdk, argv.assistant, argv.type, argv.text, { context }), 'One message per type; an existing one is changed.'))
      .command(write(wrap, 'unset-message <assistant> <type>', 'Remove an assistant\'s message of one type', y => y.positional(...ASSISTANT).positional('type', { type: 'string', describe: 'Message type' }),
        (sdk, argv, context) => planUnsetMessage(sdk, argv.assistant, argv.type, { context })))
      .command(write(wrap, 'command-off <command> <channel>', 'Turn a conversation command (hi, bye, agent, restart...) off on one channel',
        y => y.positional('command', { type: 'string', describe: 'Command: sys_id or name (case ignored)' }).positional('channel', { type: 'string', describe: 'Channel: sys_id or name' }),
        (sdk, argv, context) => planCommandChannel(sdk, argv.command, argv.channel, { off: true, context }), 'Adds the channel to the command\'s Excluded channel list.'))
      .command(write(wrap, 'command-on <command> <channel>', 'Turn a conversation command back on on one channel',
        y => y.positional('command', { type: 'string', describe: 'Command: sys_id or name (case ignored)' }).positional('channel', { type: 'string', describe: 'Channel: sys_id or name' }),
        (sdk, argv, context) => planCommandChannel(sdk, argv.command, argv.channel, { off: false, context }), 'Removes the channel from the command\'s Excluded channel list.')),
  };
}
