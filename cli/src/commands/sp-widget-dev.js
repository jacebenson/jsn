import process from 'node:process';
import { errUsage } from '../errors.js';
import { auditOptions, formatOptionsAudit, planClone, planSchemaSet, pullWidget, runWidget } from '../sp-widget-dev.js';
import { writeCommand } from './sp-write.js';

const pullCommand = wrap => ({
  command: 'pull <widget>',
  describe: 'Write a widget\'s template, CSS, scripts, link function and option schema to files, for editing and spwidgets update --dir',
  builder: y => y.strict().positional('widget', { type: 'string', describe: 'Widget id, name or sys_id' })
    .option('dir', { type: 'string', describe: 'Folder to write to; ./<widget id> when left out' })
    .option('force', { type: 'boolean', default: false, describe: 'Overwrite part files already in the folder' })
    .epilogue(['Writes template.html, css.scss, client_script.js, server_script.js, link.js and option_schema.json, one a part, empty parts included. If any is already there, nothing is written unless --force.',
      'Edit them, then push them back: jsn spwidgets update <widget> --dir <dir> (previews unless --yes).',
      'Example: jsn spwidgets pull acme-card --dir widgets/acme-card'].join('\n')),
  handler: wrap(async (argv, app) => {
    app.requireInstance();
    const data = await pullWidget(app.sdk, argv);
    const text = [`Pulled widget ${data.widget.id || data.widget.name} into ${data.dir}:`, ...data.files.map(f => `  ${f.file}  ${f.characters} characters`),
      ...(data.overwritten.length ? [`Overwrote ${data.overwritten.length} files.`] : []),
      data.widget.base ? 'It is a base system widget: clone it before changing it (jsn spwidgets clone).' : `Push changes back: jsn spwidgets update ${data.widget.id || data.widget.sys_id} --dir ${data.dir}`].join('\n');
    Object.defineProperty(data, '_formatted', { value: text, enumerable: false });
    app.ok(data, { summary: `Pulled ${data.files.length} parts of widget ${data.widget.id || data.widget.name}` });
  }),
});

const schemaSetCommand = wrap => writeCommand(wrap, { command: 'schema-set <widget>', verb: 'update', describe: 'Add, replace or remove options in a widget\'s option schema',
  options: y => y.positional('widget', { type: 'string', describe: 'Widget id, name or sys_id' })
    .option('option', { type: 'string', array: true, describe: 'An option as one JSON object with name, type and label; replaces the option of that name or is added at the end. Repeatable' })
    .option('remove', { type: 'string', array: true, describe: 'Option name to remove; repeatable' }),
  epilogue: ['Types: string, integer, boolean, choice (needs choices), reference (needs "ed": { "reference": "<table>" }), field_list, field_name, glide_list, glyphicon, json, translated_html.',
    'Other options keep their order and content. Instances keep their stored values; see what no longer fits with jsn spwidgets options-audit --widget <widget>.',
    'Example: jsn spwidgets schema-set acme-card --option \'{"name":"max","type":"integer","label":"Maximum","default_value":"5"}\' --remove old_flag --expect-scope x_acme --expect-update-set "Widgets" --yes'],
  plan: planSchemaSet });

const optionsAuditCommand = wrap => ({
  command: 'options-audit',
  describe: 'Check every widget instance\'s options against its widget\'s option schema: unknown names, values of the wrong type, required options not set',
  builder: y => y.strict().option('widget', { type: 'string', describe: 'Only instances of this widget (id, name or sys_id)' })
    .option('limit', { type: 'number', default: 10, describe: 'Sample size per check' })
    .epilogue(['Reads up to 2000 instances. Options in the widget\'s field list are columns of the instance and count as declared. Integer, boolean, choice and reference values are checked; other types take any text.',
      'Example: jsn spwidgets options-audit --widget widget-simple-list'].join('\n')),
  handler: wrap(async (argv, app) => {
    app.requireInstance();
    if (!Number.isInteger(argv.limit) || argv.limit < 1 || argv.limit > 200) throw errUsage('--limit must be a whole number from 1 to 200.');
    const data = await auditOptions(app.sdk, { widget: argv.widget, limit: argv.limit });
    Object.defineProperty(data, '_formatted', { value: formatOptionsAudit(data), enumerable: false });
    const total = Object.values(data.checks).reduce((n, c) => n + c.count, 0);
    app.ok(data, { summary: `${total} option problems in ${data.instances_checked} instances${data.truncated ? ' (stopped at the cap)' : ''}` });
  }),
});

const runCommand = wrap => ({
  command: 'run <widget>',
  describe: 'Run a widget\'s server script on the instance with options and input, and show the data object it returns',
  builder: y => y.strict().positional('widget', { type: 'string', describe: 'Widget id, name or sys_id' })
    .option('option', { type: 'string', array: true, describe: 'Option as name=value; repeatable. Schema defaults fill the rest' })
    .option('input', { type: 'string', describe: 'The input object as JSON, as a client\'s server.get() or server.update() sends' })
    .option('input-file', { type: 'string', describe: 'File holding the input object as JSON' })
    .epilogue(['Runs the server script as a background script, as the signed-in user, in the widget\'s scope, with data, options, input and $sp set as the portal sets them. There is no page or portal, so $sp calls that read the URL or the portal return nothing.',
      'A server script that writes records will write them: this runs the real script, not a preview. It needs a writable profile that may run scripts, and a capture context, as jsn eval does.',
      'Example: jsn spwidgets run acme-card --option max=3 --input \'{"action":"refresh"}\' --expect-scope x_acme --expect-update-set "Widgets"'].join('\n')),
  handler: wrap(async (argv, app) => {
    app.requireInstance();
    const data = await runWidget(app.sdk, argv, app.mutationContext);
    const text = [`Ran widget ${data.widget.id || data.widget.name}'s server script with options ${JSON.stringify(data.options)}${data.input ? ` and input ${JSON.stringify(data.input)}` : ''}.`,
      'data:', JSON.stringify(data.data, null, 2), ...(data.log.length ? ['log:', ...data.log.map(l => `  ${l}`)] : []), ...(data.errors.length ? ['errors:', ...data.errors.map(e => `  ${e}`)] : [])].join('\n');
    Object.defineProperty(data, '_formatted', { value: text, enumerable: false });
    app.ok(data, { summary: data.errors.length ? `Widget script ran with ${data.errors.length} errors` : 'Widget script ran' });
    if (data.errors.length) process.exitCode = 1;
  }),
});

const cloneCommand = wrap => writeCommand(wrap, { command: 'clone <widget>', verb: 'create', describe: 'Clone a widget as the platform\'s Clone Widget action does, with its dependencies and Angular providers',
  options: y => y.positional('widget', { type: 'string', describe: 'Widget id, name or sys_id' })
    .option('id', { type: 'string', describe: 'The clone\'s widget id; the platform leaves it empty when left out' })
    .option('name', { type: 'string', describe: 'The clone\'s name; "Copy of <name>" when left out' }),
  epilogue: ['Runs the steps of the platform\'s Clone Widget action as one background script: copies the widget into the capture scope as not a base widget, links the same dependencies and Angular providers, and records the base widget it came from (sp_rel_widget_clone) so upgrades can be compared. Angular ng-templates are not copied, as the platform does not copy them; the preview names them.',
    'It needs a profile that may run scripts. Afterwards the clone, its links and the clone record are read back.',
    'Example: jsn spwidgets clone widget-simple-list --id acme-simple-list --name "Acme simple list" --expect-scope x_acme --expect-update-set "Widgets" --yes'],
  plan: planClone });

export const widgetDevCommands = wrap => [pullCommand(wrap), schemaSetCommand(wrap), optionsAuditCommand(wrap), runCommand(wrap), cloneCommand(wrap)];
