import process from 'node:process';
import { deferredFamilyDefinition } from '../command-families.js';
import { buildRerunCommand } from '../helpers.js';
import { formatInProduct, formatSet, formatToggle, setInProduct, setVariables, toggleSkill } from '../nowassist-write.js';
import { formatAudit, formatList, formatShow, nowAssistAudit, nowAssistList, nowAssistShow, onText, SKILL_STATES } from '../nowassist.js';

export function nowassistCmd(wrap) {
  const respond = (app, data, format, summary) => {
    Object.defineProperty(data, '_formatted', { value: format(data), enumerable: false });
    app.ok(data, { summary });
  };
  // The status row and var sets are application files, so a rerun names the verified scope and update set.
  const expect = app => app.mutationContext?.scope ? ['--expect-scope', app.mutationContext.scope, ...(app.mutationContext.update_set?.name ? ['--expect-update-set', app.mutationContext.update_set.name] : [])] : [];
  const toggleBuilder = (sub, verb) => sub.positional('skill', { type: 'string', describe: 'Skill sys_id, name or internal name' })
    .option('yes', { type: 'boolean', default: false, describe: `${verb === 'activate' ? 'Activate' : 'Deactivate'} it; without --yes, preview only` })
    .epilogue([`With --yes, one POST to AI Admin Hub's own REST API (${verb === 'activate' ? 'ACTIVATE_SKILL_CONFIG' : 'DEACTIVATE_SKILL_CONFIG'}), the call its ${verb === 'activate' ? 'Activate' : 'Deactivate'} makes, then the skill is read back. Exits 1 when the skill did not turn ${verb === 'activate' ? 'on' : 'off'}.`,
      verb === 'activate' ? 'A skill with no var sets also gets In Product Active, as AI Admin Hub gives it; a skill with var sets is set up in AI Admin Hub\'s guided setup first. Only published skills are activated.' : 'Deactivating also clears In Product Active and In Mobile Active, and turns off its Now Assist panel applicability.',
      'The skill\'s status row is an application file in global, so the platform captures the change in the selected update set: pass --expect-scope global and --expect-update-set. Needs a write profile with AI Admin Hub\'s admin rights. It never runs the skill.',
      `Example: jsn nowassist ${verb} "Resolution notes" --expect-scope global --expect-update-set "Now Assist setup" --yes`].join('\n'));
  const toggleHandler = verb => wrap(async (argv, app) => {
    app.requireInstance();
    const data = await toggleSkill(app.sdk, app.mutationContext, verb, { skill: argv.skill, yes: argv.yes === true });
    if (data.dry_run && !data.unchanged) data.rerun = buildRerunCommand(argv, { rerun: ['nowassist', verb, data.skill.sys_id, ...expect(app), '--yes'] });
    respond(app, data, formatToggle, data.unchanged ? `${data.skill.name} is already ${verb === 'activate' ? 'on' : 'off'}; nothing written` : data.dry_run ? `Preview: would ${verb} ${data.skill.name}; nothing written` : data.ok ? `${verb === 'activate' ? 'Activated' : 'Deactivated'} ${data.skill.name}` : `${verb} did not take on ${data.skill.name}`);
    if (data.writes_performed && !data.ok) process.exitCode = 1;
  });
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
    }).command({ command: 'activate <skill>', describe: 'Turn a published skill on with AI Admin Hub\'s own method (preview unless --yes)',
      discoveryTasks: [{ phrases: ['activate now assist skill', 'turn on now assist skill', 'enable skill'], args: ['<skill>'], description: 'Turn a Now Assist skill on' }],
      builder: sub => toggleBuilder(sub, 'activate'),
      handler: toggleHandler('activate'),
    }).command({ command: 'deactivate <skill>', describe: 'Turn a skill off with AI Admin Hub\'s own method (preview unless --yes)',
      discoveryTasks: [{ phrases: ['deactivate now assist skill', 'turn off now assist skill', 'disable skill'], args: ['<skill>'], description: 'Turn a Now Assist skill off' }],
      builder: sub => toggleBuilder(sub, 'deactivate'),
      handler: toggleHandler('deactivate'),
    }).command({ command: 'in-product <skill> <value>', describe: 'Set a skill\'s In Product Active (or, with --mobile, In Mobile Active) on or off (preview unless --yes)',
      discoveryTasks: [{ phrases: ['in product active', 'show skill in product', 'skill not showing in product', 'in mobile active'], args: ['<skill>', 'on'], description: 'Make a Now Assist skill appear in the product' }],
      builder: sub => sub.positional('skill', { type: 'string', describe: 'Skill sys_id, name or internal name' })
        .positional('value', { type: 'string', choices: ['on', 'off'], describe: 'on or off' })
        .option('mobile', { type: 'boolean', default: false, describe: 'Set In Mobile Active instead' })
        .option('yes', { type: 'boolean', default: false, describe: 'Write it; without --yes, preview only' })
        .epilogue(['One Table API update of the skill\'s sn_nowassist_skill_config_status row, the field ServiceNow\'s docs tell an admin to tick to make a skill appear; read back after. The row is an application file in global, so the change is captured in the selected update set: pass --expect-scope global and --expect-update-set. Refuses, writing nothing, when the skill has no status row (activating it makes one).',
          'Example: jsn nowassist in-product "Resolution notes" on --expect-scope global --expect-update-set "Now Assist setup" --yes'].join('\n')),
      handler: wrap(async (argv, app) => {
        app.requireInstance();
        const data = await setInProduct(app.sdk, app.mutationContext, { skill: argv.skill, value: argv.value, mobile: argv.mobile, yes: argv.yes === true });
        if (data.dry_run && !data.unchanged) data.rerun = buildRerunCommand(argv, { rerun: ['nowassist', 'in-product', data.skill.sys_id, argv.value, ...(argv.mobile ? ['--mobile'] : []), ...expect(app), '--yes'] });
        respond(app, data, formatInProduct, data.unchanged ? `${data.skill.name}: already ${argv.value}; nothing written` : data.dry_run ? `Preview: would set ${data.field} ${argv.value} for ${data.skill.name}; nothing written` : data.ok ? `Set ${data.field} ${argv.value} for ${data.skill.name}` : `${data.field} did not read back as ${argv.value}`);
        if (data.writes_performed && !data.ok) process.exitCode = 1;
      }),
    }).command({ command: 'set <skill> <assignments..>', describe: 'Set variables in one of a skill\'s var sets, as AI Admin Hub saves them (preview unless --yes)',
      discoveryTasks: [{ phrases: ['set now assist skill variable', 'skill var set', 'change skill settings', 'skill configuration variable'], args: ['<skill>', 'name=value'], description: 'Change a Now Assist skill\'s settings' }],
      builder: sub => sub.positional('skill', { type: 'string', describe: 'Skill sys_id, name or internal name' })
        .positional('assignments', { type: 'string', array: true, describe: 'name=value pairs; names are the variables jsn nowassist show lists' })
        .option('var-set', { type: 'string', describe: 'Var set name, title or sys_id; needed when the skill has more than one' })
        .option('yes', { type: 'boolean', default: false, describe: 'Write them; without --yes, preview only' })
        .epilogue(['A var set is an application file, so the selected scope must be the var set\'s own and the write is captured in the selected update set: pass --expect-scope and --expect-update-set. With --yes, one POST to AI Admin Hub\'s own REST API (UPDATE_SKILL_CONFIG_VAR_SET), the call its guided setup makes, then every value is read back. Refuses, writing nothing, on an unknown variable or var set, or a selection in another scope.',
          'Example: jsn nowassist set "ServiceNow Otto Context Menu" enable_granular_feedback=false --var-set "Configure experience" --expect-scope sn_wwna --expect-update-set "Otto tuning" --yes'].join('\n')),
      handler: wrap(async (argv, app) => {
        app.requireInstance();
        const data = await setVariables(app.sdk, app.mutationContext, { skill: argv.skill, varSet: argv.varSet, assignments: argv.assignments, yes: argv.yes === true });
        if (data.dry_run && !data.unchanged) data.rerun = buildRerunCommand(argv, { rerun: ['nowassist', 'set', data.skill.sys_id, ...data.changes.map(c => `${c.name}=${c.value}`), '--var-set', data.var_set.sys_id, ...expect(app), '--yes'] });
        respond(app, data, formatSet, data.unchanged ? 'Every value is already set; nothing written' : data.dry_run ? `Preview: would set ${data.changes.length} variable(s) in ${data.var_set.name}; nothing written` : data.ok ? `Set ${data.changes.length} variable(s) in ${data.var_set.name}` : `A variable in ${data.var_set.name} did not read back as sent`);
        if (data.writes_performed && !data.ok) process.exitCode = 1;
      }),
    }),
  };
}
