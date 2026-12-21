import { deferredFamilyDefinition } from '../command-families.js';
import { formatAudit, formatList, formatShow, nowAssistAudit, nowAssistList, nowAssistShow, onText, SKILL_STATES } from '../nowassist.js';

export function nowassistCmd(wrap) {
  const respond = (app, data, format, summary) => {
    Object.defineProperty(data, '_formatted', { value: format(data), enumerable: false });
    app.ok(data, { summary });
  };
  return {
    ...deferredFamilyDefinition('nowassist'),
    builder: y => y.strict().command({ command: 'list', aliases: ['ls'], describe: 'Now Assist skills with their state, whether each is on, in product and in mobile, and the workflow family it sits under (read-only)',
      discoveryTasks: [{ phrases: ['now assist skills', 'now assist', 'which skills are active', 'active now assist skills', 'genai skills', 'skill kit skills', 'ai admin hub skills'], args: [], description: 'List Now Assist skills and where each is on' }],
      builder: sub => sub.option('family', { type: 'string', describe: 'Only skills in this family (workflow, product or feature) or below it, by name or sys_id' })
        .option('state', { type: 'string', choices: Object.values(SKILL_STATES), describe: 'Only skills in this state' })
        .option('limit', { type: 'number', default: 100, describe: 'Page size (1-200)' })
        .option('offset', { type: 'number', default: 0, describe: 'Nonnegative page offset' })
        .epilogue('On is the skill\'s status row\'s Active flag (or its own, with no status row), which AI Admin Hub sets when an admin activates it. In product and in mobile come from sn_nowassist_skill_config_status: a skill that is on but not in product does not appear.'),
      handler: wrap(async (argv, app) => {
        app.requireInstance();
        const data = await nowAssistList(app.sdk, { family: argv.family, state: argv.state, limit: argv.limit, offset: argv.offset });
        const c = data.counts;
        respond(app, data, formatList, `${c.skills} skill(s): ${c.on} on, ${c.in_product} in product, ${c.published} published${data.pagination.has_more ? ', more available' : ''}`);
      }),
    }).command({ command: 'show <skill>', aliases: ['get'], describe: 'One Now Assist skill: state, where it is on, what it runs, providers and their prompts, inputs, outputs, settings and applicability (read-only)',
      discoveryTasks: [{ phrases: ['now assist skill', 'skill prompt', 'skill provider', 'which llm does this skill use', 'skill inputs', 'skill applicability', 'skill settings'], args: ['<skill>'], description: 'Show what a Now Assist skill runs and who can use it' }],
      builder: sub => sub.positional('skill', { type: 'string', describe: 'Skill sys_id, name or internal name' })
        .epilogue('Prompts are listed per provider with their version and state; AI Skill Kit needs one finalized before a skill publishes. --json carries each prompt\'s text. This command never runs a skill.'),
      handler: wrap(async (argv, app) => {
        app.requireInstance();
        const data = await nowAssistShow(app.sdk, argv.skill);
        const s = data.skill;
        respond(app, data, formatShow, `${s.name}: ${s.state}, ${onText(s.on)}; ${data.providers ? `${data.providers.length} provider(s)` : 'providers unknown'}, ${data.warnings.length} warning(s)`);
      }),
    }).command({ command: 'audit', describe: 'Find Now Assist skills set up wrong: on but not in product, no active or default provider, no finalized prompt, no applicability, dangling references (read-only)',
      discoveryTasks: [{ phrases: ['audit now assist', 'now assist skill problems', 'skill not showing', 'skill with no provider', 'unpublished prompt'], args: [], description: 'Audit Now Assist skills for setup problems' }],
      builder: sub => sub.option('all', { type: 'boolean', default: false, describe: 'Check every skill, not only those that are on with no AI Admin Hub override' })
        .epilogue('Reads at most 1,000 skills. Each finding names the skill, a code and what is wrong. Nothing is changed.'),
      handler: wrap(async (argv, app) => {
        app.requireInstance();
        const data = await nowAssistAudit(app.sdk, { all: argv.all });
        respond(app, data, formatAudit, `${data.counts.checked} of ${data.counts.skills} skill(s) checked, ${data.findings.length} finding(s)`);
      }),
    }),
  };
}
