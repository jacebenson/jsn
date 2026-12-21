import process from 'node:process';
import { deferredFamilyDefinition } from '../command-families.js';
import { buildRerunCommand } from '../helpers.js';
import { assertMutationRecordScope } from '../intended-context.js';
import { auditTopics, formatAudit, formatList, formatShow, formatUpdate, listTopics, planUpdate, showTopic, writeUpdate } from '../va-topics.js';

const minWords = sub => sub.option('min-words', { type: 'number', default: 20, describe: 'An active, discoverable LLM topic whose description has fewer words is flagged (1-200)' });

export function vatopicsCmd(wrap) {
  const respond = (app, data, format, summary, extra = {}) => {
    Object.defineProperty(data, '_formatted', { value: format(data), enumerable: false });
    app.ok(data, { summary, ...extra });
  };
  return {
    ...deferredFamilyDefinition('vatopics'),
    builder: y => y.strict().command({ command: 'list', describe: 'Virtual Agent topics with how each is discovered (LLM, NLU, keyword), active, Draft, Modified or Published, and when it was last published (read-only)',
      discoveryTasks: [{ phrases: ['virtual agent topics', 'va topics', 'list topics', 'llm topics', 'nlu topics', 'unpublished topics', 'topic blocks', 'assistant designer topics'], args: [], description: 'List Virtual Agent topics with discovery type and publish state' }],
      builder: sub => sub.option('model', { type: 'string', choices: ['llm', 'nlu_keyword'], describe: 'Only topics of this Model Type' })
        .option('type', { type: 'string', describe: 'Only this topic type: STANDARD, TOPIC_BLOCK, SETUP_TOPIC, CUSTOM_INPUT' })
        .option('limit', { type: 'number', default: 50, describe: 'Page size (1-200)' }).option('offset', { type: 'number', default: 0, describe: 'Nonnegative page offset' })
        .epilogue([
          'Topics come from sys_cs_topic, the compiled topics conversations run. A topic whose design (sys_cb_topic) was saved after its last publish has unpublished changes.',
          'Discovery: LLM topics are matched on their description, NLU topics on their intent and model, keyword topics on their key phrases. Times are UTC.',
          'A read ACL hides system topics\' designs, so whether those have unpublished changes is not known. A design never published has no compiled topic: jsn vatopics audit names those.',
        ].join('\n')),
      handler: wrap(async (argv, app) => {
        app.requireInstance();
        const data = await listTopics(app.sdk, { limit: argv.limit, offset: argv.offset, model: argv.model, type: argv.type });
        const c = data.counts;
        respond(app, data, formatList, `${c.topics} topic(s): ${c.llm} LLM, ${c.nlu} NLU, ${c.keyword} keyword; ${c.modified} with unpublished changes, ${c.draft} draft${data.pagination.has_more ? ', more available' : ''}`);
      }),
    }).command({ command: 'show <topic>', describe: 'One topic: its discovery settings and description, its flow node by node, the topic blocks, subflows, actions and script includes it calls, its scripts, variables and callers (read-only)',
      discoveryTasks: [{ phrases: ['show topic', 'topic flow', 'virtual agent topic', 'topic nodes', 'topic scripts', 'what does this topic call', 'topic block callers'], args: ['<topic>'], description: 'Show a Virtual Agent topic\'s flow and what it calls' }],
      builder: sub => minWords(sub.positional('topic', { type: 'string', describe: 'Topic name or sys_id (the compiled topic\'s or its design\'s)' })
        .option('scripts', { type: 'boolean', default: false, describe: 'Print each script\'s text in the human output (JSON always has it)' }))
        .epilogue('The flow is the design\'s graph, which the next publish compiles; where an ACL hides the design it is the published design. Script includes are found by the class names a script calls, so a name built at run time is not seen. This command does not edit, publish or test a topic.'),
      handler: wrap(async (argv, app) => {
        app.requireInstance();
        const data = await showTopic(app.sdk, argv.topic, { minWords: argv.minWords });
        const t = data.topic, c = data.counts;
        Object.defineProperty(data, '_formatted', { value: formatShow(data, { scripts: argv.scripts }), enumerable: false });
        app.ok(data, { summary: `${t.name}: ${t.discovery} discovery, ${t.status}; ${c.nodes} node(s), ${c.calls} call(s), ${c.scripts} script(s)${data.warnings.length ? `, ${data.warnings.length} warning(s)` : ''}` });
      }),
    }).command({ command: 'audit', describe: 'Find what breaks topic discovery or a flow: LLM topics with a missing or short description, unpublished changes, designs never published, calls to missing or inactive topic blocks, subflows, actions and script includes (read-only)',
      discoveryTasks: [{ phrases: ['audit topics', 'topic audit', 'llm topic description', 'weak topic description', 'missing topic block', 'topics not published', 'broken virtual agent topic'], args: [], description: 'Audit Virtual Agent topics for discovery and flow problems' }],
      builder: sub => minWords(sub).epilogue([
        'Checks: missing_llm_description and weak_llm_description (active, discoverable LLM topics that are not blocks), unpublished_changes, not_published, never_published,',
        'no_discovery_trigger (a discoverable topic with no LLM model, intent or key phrases), missing_ or inactive_ topic_block, subflow and action, unknown_script_class and inactive_script_include.',
        'Up to 1000 topics are read. The word count is a floor, not a quality score: ServiceNow\'s guidelines ask for the topic\'s purpose and the requests it covers.',
      ].join('\n')),
      handler: wrap(async (argv, app) => {
        app.requireInstance();
        const data = await auditTopics(app.sdk, { minWords: argv.minWords });
        respond(app, data, formatAudit, `${data.counts.findings} finding(s) across ${data.counts.topics} topic(s)`);
      }),
    }).command({ command: 'update <topic>', describe: 'Turn a topic on or off, or change whether it is discoverable or visible; preview by default',
      discoveryTasks: [{ phrases: ['make topic discoverable', 'deactivate topic', 'turn off topic', 'hide topic', 'topic visible'], args: ['<topic>', '--discoverable', 'false', '--dry-run'], description: 'Preview a change to a Virtual Agent topic; --yes in place of --dry-run writes it' }],
      builder: sub => sub.positional('topic', { type: 'string', describe: 'Topic name or sys_id (the compiled topic\'s or its design\'s)' })
        .option('active', { type: 'string', describe: 'Turn the topic on or off: true or false' })
        .option('discoverable', { type: 'string', describe: 'Whether discovery can match the topic: true or false' })
        .option('visible', { type: 'string', describe: 'Whether the topic is listed under Show me everything: true or false' })
        .option('yes', { type: 'boolean', default: false, describe: 'Write the change; without it, preview only' })
        .option('dry-run', { type: 'boolean', default: false, describe: 'Preview only, even with --yes; works on a read-only profile' })
        .epilogue([
          'Without --yes, shows each old and new value and writes nothing. With --yes, writes only the flags that differ, reads the topic back, and exits 1 when a value did not hold or the write failed.',
          'The flags are the compiled topic\'s (sys_cs_topic), as the Asset library\'s toggles set them, and take effect at once.',
          'Topics are captured in update sets, so run it with --expect-scope and --expect-update-set; only --dry-run needs neither. The description, name and LLM settings are the design\'s, which only the maint role may write, so change them in Assistant Designer. It does not create, copy, publish or edit a topic\'s flow: the platform documents no API for those.',
        ].join('\n')),
      handler: wrap(async (argv, app) => {
        app.requireInstance();
        // planUpdate refuses anything but true or false, before any read.
        const flag = name => ({ true: true, false: false })[argv[name]] ?? argv[name];
        const plan = await planUpdate(app.sdk, argv.topic, { active: flag('active'), discoverable: flag('discoverable'), visible: flag('visible') });
        const data = { ...plan, dry_run: !argv.yes || argv.dryRun === true, writes_performed: false };
        const name = data.topic.name;
        if (!data.changes.length) return respond(app, data, formatUpdate, `${name} already has these values; nothing was written`);
        if (data.dry_run) {
          const flags = [['--active', argv.active], ['--discoverable', argv.discoverable], ['--visible', argv.visible], ['--expect-scope', argv.expectScope], ['--expect-update-set', argv.expectUpdateSet], ['--expect-domain', argv.expectDomain]];
          data.rerun = buildRerunCommand(argv, { rerun: ['vatopics', 'update', data.topic.sys_id, ...flags.filter(([, value]) => value !== undefined).flat(), '--yes'] });
          if (argv.expectScope === undefined || argv.expectUpdateSet === undefined) data.rerun_note = 'Add --expect-scope and --expect-update-set to the write, unless your project config names them.';
          return respond(app, data, formatUpdate, `Dry run: ${data.changes.length} change(s) to ${name}; nothing was written`,
            { breadcrumbs: [{ action: 'update', cmd: data.rerun, description: `Write this change after your user approves it${data.rerun_note ? `. ${data.rerun_note}` : ''}` }] });
        }
        await assertMutationRecordScope(app, 'sys_cs_topic', data.topic.sys_id);
        Object.assign(data, await writeUpdate(app.sdk, data), { writes_performed: true });
        respond(app, data, formatUpdate, data.verified ? `Updated ${name} and read it back` : `${name} was sent the update, but it did not all hold`);
        if (!data.verified) process.exitCode = 1;
      }),
    }),
  };
}
