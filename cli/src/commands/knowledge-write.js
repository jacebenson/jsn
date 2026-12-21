import process from 'node:process';
import { FIELD_PAIR_HELP, buildRerunCommand } from '../helpers.js';
import { LIFECYCLE, createArticle, formatCreate, formatLifecycle, formatUpdate, runLifecycle, updateArticle } from '../knowledge-lifecycle.js';

const AS_USER = 'The script runs as the profile\'s user, so the platform checks that user\'s rights; it needs a write profile that can run background scripts (admin).';

export const knowledgeCreateCommand = wrap => ({ command: 'create', describe: 'Create a draft knowledge article in a knowledge base (preview unless --yes)',
  builder: p => p.strict()
    .option('kb', { type: 'string', demandOption: true, describe: 'Knowledge base title or sys_id' })
    .option('title', { type: 'string', demandOption: true, describe: 'Article title (short_description)' })
    .option('category', { type: 'string', describe: 'Category in that base: its name, full path (IT / Email) or sys_id' })
    .option('text-file', { type: 'string', describe: 'File holding the article body as HTML (Standard template)' })
    .option('template', { type: 'string', describe: 'Article template name, table or sys_id; the article is created in the template\'s table' })
    .option('field', { alias: 'f', type: 'string', array: true, describe: `Template field as <column>=value; repeatable. ${FIELD_PAIR_HELP.split('; ').slice(1).join('; ')}` })
    .option('yes', { type: 'boolean', default: false, describe: 'Create it; without --yes, preview only' })
    .epilogue([
      'One Table API insert into kb_knowledge. The instance sets the number, the draft state, the first version and Valid to (from the base\'s Article validity, or 2100-01-01 when that is blank); jsn reads the article back and exits 1 when it does not match.',
      'Refuses, writing nothing, when the base or category is missing, inactive or ambiguous, the category is in another base, or the file is missing or empty. The instance refuses a user who cannot contribute to the base.',
      'With --template the insert goes to the template\'s table (How To is kb_template_how_to), and --field sets its fields. Refuses, writing nothing, an inactive template, one the base does not offer, a column the template lacks or has inactive, a value of the wrong type, and a mandatory field left empty; jsn knowledge templates lists them.',
      'Example: jsn knowledge create --kb IT --category "IT / Email" --title "Reset your mail password" --text-file reset.html --yes',
      'Example: jsn knowledge create --kb IT --template "How To" --title "Reset your mail password" -f kb_introduction="<p>When you forget it.</p>" -f kb_instructions=@steps.html --yes',
    ].join('\n')),
  handler: wrap(async (argv, app) => {
    app.requireInstance();
    const data = await createArticle(app.sdk, { kb: argv.kb, category: argv.category, title: argv.title, textFile: argv.textFile, template: argv.template, field: argv.field, yes: argv.yes === true });
    if (data.dry_run) data.rerun = buildRerunCommand(argv, { rerun: ['knowledge', 'create', '--kb', data.knowledge_base.sys_id, '--title', data.title,
      ...(data.category ? ['--category', data.category.sys_id] : []), ...(argv.textFile !== undefined ? ['--text-file', argv.textFile] : []),
      ...(data.template ? ['--template', data.template.sys_id, ...[argv.field ?? []].flat().flatMap(pair => ['--field', pair])] : []), '--yes'] });
    Object.defineProperty(data, '_formatted', { value: formatCreate(data), enumerable: false });
    if (data.dry_run) return app.ok(data, { summary: `Preview: would create a draft ${data.template ? `${data.template.name} ` : ''}article in ${data.knowledge_base.title}; nothing written`, breadcrumbs: [{ action: 'create', cmd: data.rerun, description: 'Create this article' }] });
    app.ok(data, { summary: data.verified ? `Created ${data.article.number}, a draft in ${data.knowledge_base.title}` : 'Created an article that did not read back as sent',
      breadcrumbs: data.article ? [{ action: 'publish', cmd: buildRerunCommand(argv, { rerun: ['knowledge', 'publish', data.article.sys_id] }), description: 'Preview publishing it' }] : [] });
    if (!data.verified) process.exitCode = 1;
  }) });

export const knowledgeUpdateCommand = wrap => ({ command: 'update <article>', describe: 'Change a draft article\'s title, category, body or template fields (preview unless --yes)',
  builder: p => p.strict().positional('article', { type: 'string', describe: 'Article number (KB0010001; its latest version) or the version\'s sys_id' })
    .option('title', { type: 'string', describe: 'New title (short_description)' })
    .option('category', { type: 'string', describe: 'Category in the article\'s base: its name, full path or sys_id' })
    .option('text-file', { type: 'string', describe: 'File holding the new body as HTML (Standard template articles)' })
    .option('field', { alias: 'f', type: 'string', array: true, describe: `Template field as <column>=value; repeatable. ${FIELD_PAIR_HELP.split('; ').slice(1).join('; ')}` })
    .option('yes', { type: 'boolean', default: false, describe: 'Change it; without --yes, preview only' })
    .epilogue([
      'One Table API PATCH on the article\'s own table (a template article\'s fields are columns of that table), then a read back; exits 1 when a value does not read back as sent.',
      'Edits drafts only: check a published article out first (jsn knowledge checkout), as the form requires with versioning on. Refuses, writing nothing, any other state, a knowledge block, --field on a Standard article, --text-file on a template article, a column the template lacks or has inactive, a value of the wrong type, and emptying a mandatory field.',
      'Example: jsn knowledge update KB0010001 -f kb_workaround=@workaround.html --yes',
    ].join('\n')),
  handler: wrap(async (argv, app) => {
    app.requireInstance();
    const data = await updateArticle(app.sdk, { article: argv.article, title: argv.title, category: argv.category, textFile: argv.textFile, field: argv.field, yes: argv.yes === true });
    if (data.dry_run) data.rerun = buildRerunCommand(argv, { rerun: ['knowledge', 'update', data.article.sys_id, ...(data.title !== null ? ['--title', data.title] : []),
      ...(data.category ? ['--category', data.category.sys_id] : []), ...(argv.textFile !== undefined ? ['--text-file', argv.textFile] : []), ...[argv.field ?? []].flat().flatMap(pair => ['--field', pair]), '--yes'] });
    Object.defineProperty(data, '_formatted', { value: formatUpdate(data), enumerable: false });
    if (data.dry_run) return app.ok(data, { summary: `Preview: would change ${data.article.number}; nothing written`, breadcrumbs: [{ action: 'update', cmd: data.rerun, description: 'Change this article' }] });
    app.ok(data, { summary: data.verified ? `Updated ${data.article.number}` : 'Updated an article that did not read back as sent' });
    if (!data.verified) process.exitCode = 1;
  }) });

export const knowledgeLifecycleCommand = (verb, wrap) => ({ command: `${verb} <article>`, describe: `${LIFECYCLE[verb].describe} (preview unless --yes)`,
  builder: p => {
    const sub = p.strict().positional('article', { type: 'string', describe: 'Article number (KB0010001; its latest version) or the version\'s sys_id' });
    if (verb === 'retire') sub.option('replacement', { type: 'string', describe: 'Published article that replaces it, by number or sys_id (needs glide.knowman.enable_article_replacement_on_retire)' });
    return sub.option('yes', { type: 'boolean', default: false, describe: `${verb[0].toUpperCase()}${verb.slice(1)} it; without --yes, only check` })
      .epilogue([
        `${LIFECYCLE[verb].detail}.`,
        `Without --yes: one background script runs ${LIFECYCLE[verb].method}, the check the article form's button runs, and says what would happen${LIFECYCLE[verb].process ? ', including which flow or workflow the knowledge base runs' : ''}. It writes nothing and records no rollback context.`,
        `With --yes: the same script runs the check, then the Knowledge method the button calls, and reads the article back; it runs with a rollback context. Exits 1 when the article's state did not change as ${verb} should change it.`,
        `Refuses, changing nothing, when the article is missing or in a state ${verb} does not apply to (it needs ${LIFECYCLE[verb].from.join(' or ')}), or when the check says no; the refusal names the reason the facts show.`,
        AS_USER,
        `Example: jsn knowledge ${verb} KB0010001 --yes`,
      ].join('\n'));
  },
  handler: wrap(async (argv, app) => {
    app.requireInstance();
    const data = await runLifecycle(app.sdk, verb, { article: argv.article, replacement: argv.replacement, yes: argv.yes === true });
    const name = `${data.article.number}${data.article.version ? ` v${data.article.version}` : ''}`;
    if (data.dry_run) data.rerun = buildRerunCommand(argv, { rerun: ['knowledge', verb, data.article.sys_id, ...(data.replacement ? ['--replacement', data.replacement.sys_id] : []), '--yes'] });
    Object.defineProperty(data, '_formatted', { value: formatLifecycle(data), enumerable: false });
    if (data.dry_run) return app.ok(data, { summary: `Preview: ${data.user} may ${verb === 'checkout' ? 'check out' : verb} ${name}; nothing written`, breadcrumbs: [{ action: verb, cmd: data.rerun, description: `${verb} this article` }] });
    app.ok(data, { summary: data.ok ? `${verb}: ${name} is now ${(data.new_version || data.after).state}` : `${verb} did not change ${name}` });
    if (!data.ok) process.exitCode = 1;
  }) });
