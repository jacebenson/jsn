import fs from 'node:fs';
import path from 'node:path';
import { errAPI, errUsage, errUsageHint } from '../errors.js';

// `spwidgets create`: one sp_widget from files, plus its Angular provider links
// (m2m_sp_ng_pro_sp_widget). Everything is read and checked before the first write.
const TABLE = 'sp_widget', LINK = 'm2m_sp_ng_pro_sp_widget', PROVIDER = 'sp_angular_provider';
// [flag, argv key, sp_widget field, what the file holds]; the file's text becomes the field.
const PARTS = [['template', 'template', 'template', 'HTML template'], ['css', 'css', 'css', 'CSS or SCSS'],
  ['client-script', 'clientScript', 'client_script', 'client controller'], ['server-script', 'serverScript', 'script', 'server script'],
  ['link', 'link', 'link', 'link function'], ['option-schema', 'optionSchema', 'option_schema', 'option schema, a JSON array']];
const NOTHING = 'Nothing was written.';
const isSysId = v => typeof v === 'string' && /^[0-9a-f]{32}$/.test(v);
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

// sp_widget.id and .name are 40 characters; the id also goes into an encoded query.
function text(flag, value, pattern) {
  const v = typeof value === 'string' ? value.trim() : '';
  if (!v || v.length > 40 || (pattern && !pattern.test(v))) throw errUsage(`--${flag} must be 1 to 40 characters${pattern ? ' of letters, digits, _ . or -' : ''}. ${NOTHING}`);
  return v;
}

function readPart(flag, file) {
  const resolved = path.resolve(String(file));
  try { return fs.readFileSync(resolved, 'utf-8'); }
  catch (error) { throw errUsageHint(`--${flag} file could not be read: ${file} (${error.code || error.message}). ${NOTHING}`, `Checked: ${resolved}`); }
}

function optionSchema(raw) {
  let parsed;
  try { parsed = JSON.parse(raw); }
  catch (error) { throw errUsage(`--option-schema is not valid JSON: ${error.message}. ${NOTHING}`); }
  if (!Array.isArray(parsed) || !parsed.every(o => o && typeof o === 'object' && !Array.isArray(o))) throw errUsage(`--option-schema must be a JSON array of option objects, as the widget's Option schema field holds. ${NOTHING}`);
  return raw;
}

async function findProvider(sdk, value) {
  const v = String(value ?? '').trim();
  if (!v || v.includes('^')) throw errUsage(`--provider needs an Angular provider name or sys_id, without ^. ${NOTHING}`);
  const field = isSysId(v) ? 'sys_id' : 'name';
  const rows = await sdk.listStrict(PROVIDER, new URLSearchParams({ sysparm_query: `${field}=${v}`, sysparm_fields: 'sys_id,name', sysparm_limit: '2' }));
  if (!rows.length) throw errUsageHint(`No Angular provider "${v}" (${PROVIDER}). ${NOTHING}`, 'List them: jsn records list --table sp_angular_provider --columns name,type,sys_scope');
  if (rows.length > 1) throw errUsageHint(`${rows.length} Angular providers are named "${v}". ${NOTHING}`, 'Pass the sys_id of the one you mean.');
  const [row] = rows;
  if (!isSysId(row?.sys_id) || (field === 'sys_id' ? row.sys_id !== v : String(row.name).toLowerCase() !== v.toLowerCase())) throw errAPI(200, `Malformed ${PROVIDER} response for "${v}". ${NOTHING}`);
  return { sys_id: row.sys_id, name: row.name };
}

export async function planWidget(sdk, argv) {
  const widgetId = text('id', argv.id, /^[\w.-]+$/);
  const payload = { id: widgetId, name: text('name', argv.name) };
  for (const [flag, key, field] of PARTS) {
    if (argv[key] === undefined) continue;
    const raw = readPart(flag, argv[key]);
    payload[field] = field === 'option_schema' ? optionSchema(raw) : raw;
  }
  const [taken] = await sdk.listStrict(TABLE, new URLSearchParams({ sysparm_query: `id=${widgetId}`, sysparm_fields: 'sys_id,id,name', sysparm_limit: '1' }));
  if (taken) throw errUsageHint(`Widget ${taken.sys_id} already uses --id ${widgetId}. ${NOTHING}`, `See it: jsn spwidgets show ${widgetId} --identifier-field id`);
  const providers = [];
  for (const value of [].concat(argv.provider ?? [])) {
    const p = await findProvider(sdk, value);
    if (!providers.some(q => q.sys_id === p.sys_id)) providers.push(p);
  }
  return { payload, providers };
}

export async function createWidget(sdk, { payload, providers }) {
  const created = await sdk.create(TABLE, payload);
  const sysId = created?.sys_id;
  if (!isSysId(sysId)) throw errAPI(200, `Creating widget ${payload.id} returned no sys_id; check jsn spwidgets show ${payload.id} --identifier-field id before trying again.`);
  const where = `Widget ${payload.id} (${sysId}) was created`;
  const failed = [];
  for (const p of providers) {
    try { await sdk.create(LINK, { sp_widget: sysId, sp_angular_provider: p.sys_id }); }
    catch (error) { failed.push(`${p.name}: ${error.message}`); }
  }
  if (failed.length) throw errAPI(200, `${where}, but linking ${plural(failed.length, 'Angular provider')} failed: ${failed.join('; ')}`);
  const fields = Object.keys(payload);
  const [row, extra] = await sdk.listStrict(TABLE, new URLSearchParams({ sysparm_query: `sys_id=${sysId}`, sysparm_fields: ['sys_id', ...fields].join(','), sysparm_limit: '2' }));
  if (!row || extra || row.sys_id !== sysId) throw errAPI(200, `${where} but did not read back.`);
  const differ = fields.filter(f => row[f] !== payload[f]);
  if (differ.length) throw errAPI(200, `${where} but reads back different ${differ.join(', ')}.`);
  if (providers.length) {
    const links = await sdk.listStrict(LINK, new URLSearchParams({ sysparm_query: `sp_widget=${sysId}`, sysparm_fields: 'sp_angular_provider', sysparm_limit: String(providers.length + 1) }));
    const missing = providers.filter(p => !links.some(l => l?.sp_angular_provider === p.sys_id));
    if (missing.length) throw errAPI(200, `${where} but is not linked to ${missing.map(p => p.name).join(', ')} on read-back.`);
  }
  return sysId;
}

export function withWidgetCreate(command, wrap) {
  const originalBuilder = command.builder;
  command.builder = (yargs) => originalBuilder(yargs).command({
    command: 'create',
    describe: 'Create a Service Portal widget from files, with its Angular providers, and read it back',
    discoveryTasks: [{ phrases: ['create service portal widget', 'new sp widget', 'create widget from files', 'create widget with angular provider'], args: ['--id', '<id>', '--name', '<name>'], description: 'Create a Service Portal widget from template, CSS and script files' }],
    builder: (y) => {
      y = y.strict()
        .option('id', { type: 'string', demandOption: true, describe: 'Widget id, unique on the instance (e.g. acme-hello)' })
        .option('name', { type: 'string', demandOption: true, describe: 'Widget name' });
      for (const [flag, , , label] of PARTS) y = y.option(flag, { type: 'string', describe: `File holding the ${label}` });
      return y
        .option('provider', { type: 'string', array: true, describe: 'Angular provider (sp_angular_provider) name or sys_id to link; repeatable' })
        .option('dry-run', { type: 'boolean', default: false, describe: 'Read and check everything; write nothing' })
        .epilogue([
          'Parts left out keep the platform defaults. Every file is read, the option schema parsed, the id checked unused and each provider found before the first write.',
          'Afterwards the widget and its provider links are read back; a difference exits nonzero and names the widget.',
          'Needs a writable profile and a capture context, --dry-run included.',
          'Example:',
          '  jsn spwidgets create --id acme-hello --name "Acme hello" --template hello.html --css hello.scss \\',
          '    --client-script client.js --server-script server.js --option-schema options.json --provider acmeStore',
        ].join('\n'));
    },
    handler: wrap(async (argv, app) => {
      app.requireInstance();
      const plan = await planWidget(app.sdk, argv);
      const { id, name, ...parts } = plan.payload;
      const counts = `${plural(Object.keys(parts).length, 'part')} and ${plural(plan.providers.length, 'Angular provider')}`;
      const data = { dry_run: argv.dryRun === true, widget: { id, name }, fields: Object.keys(parts), providers: plan.providers };
      if (data.dry_run) return app.ok(data, { summary: `Dry run: would create widget ${id} with ${counts}; nothing written` });
      const sysId = await createWidget(app.sdk, plan);
      data.widget = { sys_id: sysId, id, name, link: `${app.getEffectiveInstance()}/sp_widget.do?sys_id=${sysId}` };
      app.ok(data, {
        summary: `Created widget ${id} with ${counts}; read back`,
        breadcrumbs: [{ action: 'show', cmd: `jsn spwidgets show ${id} --identifier-field id`, description: 'View the new widget' }],
      });
    }),
  });
  if (Array.isArray(command.discovery?.benefits)) command.discovery.benefits.push('Create a widget from files with its Angular providers: jsn spwidgets create --id <id> --name <name> [--template f.html] [--provider name]');
  return command;
}
