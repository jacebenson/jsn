import { deferredFamilyDefinition } from '../command-families.js';
import { assistCounts, conversationStats, formatAssists, formatCall, formatCalls, formatConversation, formatConversations, formatStats, formatUsage, listCalls, listConversations, showCall, showConversation, usageSummary } from '../ai-logs.js';

const paging = sub => sub.option('limit', { type: 'number', default: 50, describe: 'Page size (1-200)' }).option('offset', { type: 'number', default: 0, describe: 'Nonnegative page offset' });
const span = (sub, since) => sub.option('since', { type: 'string', ...(since ? { default: since } : {}), describe: 'From a relative window (30m, 2h, 7d) or a UTC date/time' })
  .option('until', { type: 'string', describe: 'Up to a relative window or a UTC date/time' });
const PRIVATE = 'Message text, utterances, prompts and responses are personal data: lists and summaries never read them.';

export function ailogsCmd(wrap) {
  const respond = (app, data, format, summary) => {
    Object.defineProperty(data, '_formatted', { value: format(data), enumerable: false });
    app.ok(data, { summary });
  };
  return {
    ...deferredFamilyDefinition('ailogs'),
    builder: y => y.strict().command({ command: 'conversations', describe: 'List Virtual Agent conversations, newest first, by user, topic, channel, state and time; no message text (read-only)',
      discoveryTasks: [{ phrases: ['virtual agent conversations', 'va conversations', 'chat logs', 'conversation log', 'sys_cs_conversation', 'live agent handoff'], args: [], description: 'List Virtual Agent conversations' }],
      builder: sub => paging(span(sub)).option('user', { type: 'string', describe: 'The user, by user_name or sys_id' })
        .option('topic', { type: 'string', describe: 'The conversation\'s topic, by name, title or sys_id' })
        .option('channel', { type: 'string', describe: 'The channel (conversation vendor), by name or sys_id' })
        .option('state', { type: 'string', describe: 'State value: open, chatInProgress, completed, faulted, canceled and others' })
        .epilogue(`Times are UTC. ${PRIVATE} Reading conversations needs admin or interaction_admin.`),
      handler: wrap(async (argv, app) => {
        app.requireInstance();
        const data = await listConversations(app.sdk, { since: argv.since, until: argv.until, user: argv.user, topic: argv.topic, channel: argv.channel, state: argv.state, limit: argv.limit, offset: argv.offset });
        respond(app, data, formatConversations, `${data.count} conversation(s), ${data.handoffs} handed to a live agent${data.pagination.has_more ? ', more available' : ''}`);
      }),
    }).command({ command: 'conversation <sys_id>', describe: 'One conversation as a transcript: its messages, the topic each turn ran, NLU predictions and confidence, live agent handoff and generative AI calls (read-only)',
      discoveryTasks: [{ phrases: ['conversation transcript', 'virtual agent transcript', 'why did the bot', 'nlu prediction', 'intent confidence', 'which topic did the conversation run'], args: ['<sys_id>'], description: 'Show one conversation as a transcript' }],
      builder: sub => sub.positional('sys_id', { type: 'string', describe: 'Conversation sys_id' })
        .epilogue('Shows message text because one conversation was asked for; a message the conversation server marked sensitive is not shown. NLU predictions are the open_nlu_predict_intent_feedback rows for the conversation. Reading messages needs admin or virtual_agent_admin.'),
      handler: wrap(async (argv, app) => {
        app.requireInstance();
        const data = await showConversation(app.sdk, argv.sys_id);
        respond(app, data, formatConversation, `${data.conversation.state || 'Conversation'}: ${data.messages.length} message(s), ${data.topics.length} topic run(s), ${data.predictions.length} NLU prediction(s)${data.handoff ? ', handed to a live agent' : ''}`);
      }),
    }).command({ command: 'conversation-stats', describe: 'Conversations by state, live agent handoffs, and the topics run with their outcomes, including fallback topics (read-only)',
      discoveryTasks: [{ phrases: ['virtual agent usage', 'topics hit', 'which topics run', 'failed conversations', 'fallback topic', 'conversation statistics'], args: [], description: 'Summarise conversations and the topics they ran' }],
      builder: sub => span(sub, '7d').epilogue('Counts come from the aggregate API: conversations by state, those with a live agent transfer time, and topic runs (sys_cs_conversation_task) by topic and state. A fallback run is one whose topic name contains "fallback". Failed means faulted or canceled.'),
      handler: wrap(async (argv, app) => {
        app.requireInstance();
        const data = await conversationStats(app.sdk, { since: argv.since, until: argv.until });
        respond(app, data, formatStats, `${data.conversations} conversation(s): ${data.failed} failed, ${data.handoffs} handed to a live agent, ${data.fallback_runs} fallback topic run(s)`);
      }),
    }).command({ command: 'calls', describe: 'List generative AI calls (sys_generative_ai_log), newest first, by skill, model, status, source and time, with tokens and errors; no prompts (read-only)',
      discoveryTasks: [{ phrases: ['generative ai log', 'genai log', 'now assist log', 'llm calls', 'sys_generative_ai_log', 'genai errors', 'ai agent failures', 'token usage per call'], args: [], description: 'List generative AI calls' }],
      builder: sub => paging(span(sub)).option('skill', { type: 'string', describe: 'Now Assist skill, by name or sys_id' })
        .option('model', { type: 'string', describe: 'Model name, as the log stores it' })
        .option('status', { type: 'string', describe: 'Status, as the log stores it' })
        .option('source', { type: 'string', describe: 'Source, as the log stores it' })
        .option('conversation', { type: 'string', describe: 'Only calls made in this conversation (sys_id)' })
        .option('errors', { type: 'boolean', default: false, describe: 'Only calls with an error or error code' })
        .epilogue(`Times are UTC; time taken is as the log stores it. ${PRIVATE} Warns when a model's logging is off or sampled. Reading the log needs admin: global_genai_admin alone is refused.`),
      handler: wrap(async (argv, app) => {
        app.requireInstance();
        const data = await listCalls(app.sdk, { since: argv.since, until: argv.until, skill: argv.skill, model: argv.model, status: argv.status, source: argv.source, conversation: argv.conversation, errors: argv.errors, limit: argv.limit, offset: argv.offset });
        respond(app, data, formatCalls, `${data.count} generative AI call(s), ${data.errors} with an error${data.pagination.has_more ? ', more available' : ''}`);
      }),
    }).command({ command: 'call <sys_id>', describe: 'One generative AI call: skill, capability, model, tokens, timing, error, detail and metadata rows and its usage row with assists; the prompt and response only with --content (read-only)',
      discoveryTasks: [{ phrases: ['genai call detail', 'why did the llm call fail', 'show prompt and response', 'generative ai log detail'], args: ['<sys_id>'], description: 'Show one generative AI call' }],
      builder: sub => sub.positional('sys_id', { type: 'string', describe: 'sys_generative_ai_log sys_id' })
        .option('content', { type: 'boolean', default: false, describe: 'Also show the prompt, response and detail context' })
        .epilogue('Without --content, the prompt, response and detail context are not read.'),
      handler: wrap(async (argv, app) => {
        app.requireInstance();
        const data = await showCall(app.sdk, argv.sys_id, { content: argv.content });
        const c = data.call;
        respond(app, data, formatCall, `${c.skill || 'Call'} on ${c.model || 'an unnamed model'}: ${c.status || 'no status'}${c.error_code ? `, error ${c.error_code}` : ''}${data.usage ? `, ${data.usage.assists ?? '?'} assist(s)` : ''}`);
      }),
    }).command({ command: 'usage', describe: 'Generative AI usage grouped by skill, model or day: calls, errors, tokens, average time and assists (read-only)',
      discoveryTasks: [{ phrases: ['genai usage', 'now assist usage', 'token usage', 'assists by skill', 'llm usage by model', 'ai usage report'], args: [], description: 'Summarise generative AI usage' }],
      builder: sub => span(sub, '7d').option('by', { type: 'string', default: 'skill', describe: 'Group by skill, model or day (UTC)' })
        .epilogue('Calls and tokens come from sys_generative_ai_log, assists from sys_gen_ai_usage_log; a usage row takes the model of the call that points at it. Reads at most 5000 rows of each table in the window and warns when that cuts the totals.'),
      handler: wrap(async (argv, app) => {
        app.requireInstance();
        const data = await usageSummary(app.sdk, { since: argv.since, until: argv.until, by: argv.by });
        const t = data.totals;
        respond(app, data, formatUsage, `${t.calls} call(s), ${t.errors} error(s), ${t.prompt_tokens + t.response_tokens} tokens, ${t.assists} assist(s) across ${data.records.length} ${data.by === 'day' ? 'day' : data.by}(s)`);
      }),
    }).command({ command: 'assists', describe: 'Now Assist consumption from the entitlement tables: assists counted and purchased at each sync, accruals, and assists per use by feature (read-only)',
      discoveryTasks: [{ phrases: ['assist consumption', 'how many assists', 'now assist entitlement', 'assists purchased', 'genai assist count'], args: [], description: 'Show Now Assist assist consumption' }],
      builder: sub => sub.option('limit', { type: 'number', default: 10, describe: 'Syncs and accruals to show (1-100)' })
        .epilogue('Reads sn_entitlement_genai_assist_analytics, sn_entitlement_genai_assist_counts and license_genai_metadata. Their ACLs ask for sn_sub_man.admin and do not let admin override.'),
      handler: wrap(async (argv, app) => {
        app.requireInstance();
        const data = await assistCounts(app.sdk, { limit: argv.limit });
        respond(app, data, formatAssists, data.latest ? `${data.latest.total_assists ?? '?'} assist(s) counted, ${data.latest.total_purchase_count ?? '?'} purchased, at ${data.latest.last_sync} UTC` : 'No assist sync is readable by this account');
      }),
    }),
  };
}
