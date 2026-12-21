import process from 'node:process';
import { buildRerunCommand } from '../helpers.js';
import { FIELD_TYPES, createTemplate, formatTemplateWrite, templateField, updateTemplate } from '../knowledge-template-definitions.js';

const CAPTURE = 'Templates and their fields are application files, so the write needs --expect-scope and --expect-update-set and is captured in that update set. Needs knowledge_admin or admin.';

function finish(app, argv, verb, data, rerun) {
  // The preview already needed the intended context, so its rerun carries it.
  const intent = [['--expect-scope', argv.expectScope], ['--expect-update-set', argv.expectUpdateSet], ['--expect-domain', argv.expectDomain]].filter(([, v]) => v).flat();
  if (data.dry_run) data.rerun = buildRerunCommand(argv, { rerun: [...rerun, ...intent, '--yes'] });
  Object.defineProperty(data, '_formatted', { value: formatTemplateWrite(verb, data), enumerable: false });
  if (data.dry_run) return app.ok(data, { summary: 'Preview: nothing written', breadcrumbs: [{ action: verb, cmd: data.rerun, description: 'Make this change' }] });
  app.ok(data, { summary: data.verified ? 'Done, and it read back as expected' : 'Written, but it did not read back as expected' });
  if (!data.verified) process.exitCode = 1;
}
const yes = p => p.option('yes', { type: 'boolean', default: false, describe: 'Write it; without --yes, preview only' });

export const templateCreateCommand = wrap => ({ command: 'template-create <name>', describe: 'Create an article template; the platform makes its table (preview unless --yes)',
  builder: p => yes(p.strict().positional('name', { type: 'string', describe: 'Template name: lowercase letters, digits and underscores' })
    .option('description', { type: 'string', describe: 'Template description' })
    .option('inactive', { type: 'boolean', default: false, describe: 'Create it inactive, so no picker offers it yet' }))
    .epilogue([
      'One Table API insert into kb_article_template, the row the Article Template form saves. Its "Create Knowledge Child Table" business rule makes the table u_kb_template_<name>, extending kb_knowledge. jsn reads the template and the table back and exits 1 when either is missing.',
      'Refuses, writing nothing, a name with other characters, and a name or table that exists. A template cannot be deleted afterwards; retire it with template-update --no-active. An active template is offered at once in every base that lists no templates.',
      CAPTURE, 'Example: jsn knowledge template-create troubleshooting --description "Symptom, cause, fix" --inactive --expect-scope global --expect-update-set "KB templates" --yes',
    ].join('\n')),
  handler: wrap(async (argv, app) => {
    app.requireInstance();
    const data = await createTemplate(app.sdk, { name: argv.name, description: argv.description, inactive: argv.inactive === true, yes: argv.yes === true });
    finish(app, argv, 'create', data, ['knowledge', 'template-create', data.name, ...(data.description ? ['--description', data.description] : []), ...(data.active ? [] : ['--inactive'])]);
  }) });

export const templateUpdateCommand = wrap => ({ command: 'template-update <template>', describe: 'Change an article template\'s description, or make it active or inactive (preview unless --yes)',
  builder: p => yes(p.strict().positional('template', { type: 'string', describe: 'Template name, table or sys_id' })
    .option('description', { type: 'string', describe: 'New description' })
    .option('active', { type: 'boolean', describe: '--active offers it in pickers; --no-active retires it' }))
    .epilogue(['One Table API PATCH of the kb_article_template row, then a read back. Making a template inactive takes it out of every picker; articles made from it keep their table and fields.', CAPTURE,
      'Example: jsn knowledge template-update troubleshooting --active --expect-scope global --expect-update-set "KB templates" --yes'].join('\n')),
  handler: wrap(async (argv, app) => {
    app.requireInstance();
    const data = await updateTemplate(app.sdk, { template: argv.template, description: argv.description, active: argv.active, yes: argv.yes === true });
    finish(app, argv, 'update', data, ['knowledge', 'template-update', data.template.sys_id, ...('description' in data.write ? ['--description', data.write.description] : []), ...('active' in data.write ? [data.write.active === 'true' ? '--active' : '--no-active'] : [])]);
  }) });

export const templateFieldCommand = wrap => ({ command: 'template-field <template> <label>', describe: 'Add a field to an article template, or change one; the platform makes its column (preview unless --yes)',
  builder: p => yes(p.strict().positional('template', { type: 'string', describe: 'Template name, table or sys_id' })
    .positional('label', { type: 'string', describe: 'Field name as the form shows it; a new one becomes column u_kb_<label>' })
    .option('type', { type: 'string', choices: FIELD_TYPES, describe: 'Field type; needed for a new field, fixed once it exists' })
    .option('mandatory', { type: 'boolean', describe: '--mandatory or --no-mandatory' })
    .option('active', { type: 'boolean', describe: '--active or --no-active (an inactive field is hidden from the form)' })
    .option('order', { type: 'number', describe: 'Position in the article view and edit form' })
    .option('collapsible', { type: 'string', choices: ['expanded', 'collapsed', 'none'], describe: 'Whether the field\'s section can collapse, and how it starts' }))
    .epilogue([
      'With a label the template does not have, one insert into kb_article_template_definition; its "Create Knowledge Child Table Column" business rule adds the column to the template\'s table. With a label it has, one PATCH of that field. Either way jsn reads it back, and for a new field the column too, and exits 1 on a mismatch.',
      'Refuses, writing nothing, a new field with no --type, a column the template\'s table or kb_knowledge already has, a type change, and a change to values the field already has. A field cannot be deleted; hide it with --no-active.',
      CAPTURE, 'Example: jsn knowledge template-field troubleshooting Symptom --type html --mandatory --order 100 --expect-scope global --expect-update-set "KB templates" --yes',
    ].join('\n')),
  handler: wrap(async (argv, app) => {
    app.requireInstance();
    const data = await templateField(app.sdk, { template: argv.template, label: argv.label, type: argv.type, mandatory: argv.mandatory, active: argv.active, order: argv.order, collapsible: argv.collapsible, yes: argv.yes === true });
    const flag = (key, value) => value === undefined ? [] : typeof value === 'boolean' ? [value ? `--${key}` : `--no-${key}`] : [`--${key}`, String(value)];
    finish(app, argv, 'field', data, ['knowledge', 'template-field', data.template.sys_id, data.label, ...flag('type', argv.type), ...flag('mandatory', argv.mandatory), ...flag('active', argv.active), ...flag('order', argv.order), ...flag('collapsible', argv.collapsible)]);
  }) });
