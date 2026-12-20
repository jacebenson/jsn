import { errAPI, errUsage, errUsageHint } from '../errors.js';
import { isSysId, unwrapSysId } from '../resolve-record.js';

// `sppages create`: a page needs four more records before it shows a widget: sp_container > sp_row > sp_column > sp_instance.
// Everything is read and checked before the first write. Deleting the page deletes the other four with it.
const PAGE = 'sp_page', WIDGET = 'sp_widget', ROLE = 'sys_user_role';
const NOTHING = 'Nothing was written.';
const raw = value => String((value && typeof value === 'object' ? value.value : value) ?? '');
const read = (sdk, table, query, fields, limit) => sdk.listStrict(table, new URLSearchParams({
  sysparm_query: query, sysparm_fields: ['sys_id', ...fields].join(','), sysparm_limit: String(limit), sysparm_display_value: 'false' }));

async function findWidget(sdk, value) {
  const v = typeof value === 'string' ? value.trim() : '';
  if (!/^[\w.-]+$/.test(v)) throw errUsage(`--widget needs one widget id or sys_id. ${NOTHING}`);
  const field = isSysId(v) ? 'sys_id' : 'id';
  const rows = await read(sdk, WIDGET, `${field}=${v}`, ['id', 'name', 'data_table'], 2);
  if (!rows.length) throw errUsageHint(`No Service Portal widget has the ${field} "${v}". ${NOTHING}`, 'Find it: jsn spwidgets list --columns id,name,sys_id');
  if (rows.length > 1) throw errUsageHint(`More than one widget has the id "${v}". ${NOTHING}`, 'Pass the sys_id of the one you mean.');
  const [row] = rows;
  if (!isSysId(unwrapSysId(row)) || raw(row[field]).toLowerCase() !== v.toLowerCase()) throw errAPI(200, `Malformed ${WIDGET} response for "${v}". ${NOTHING}`);
  // A widget names the table its instances live in: a link, menu or carousel has its own, extending sp_instance.
  const instanceTable = raw(row.data_table) || 'sp_instance';
  if (!/^[a-z0-9_]+$/.test(instanceTable)) throw errAPI(200, `Malformed ${WIDGET} response for "${v}": data_table "${instanceTable}". ${NOTHING}`);
  return { sys_id: unwrapSysId(row), id: raw(row.id), name: raw(row.name), instance_table: instanceTable };
}

// sp_page.roles holds role names, and the platform does not refuse one that does not exist.
async function checkRoles(sdk, value) {
  const names = [...new Set(String(value).split(',').map(name => name.trim()).filter(Boolean))];
  if (!names.length || names.some(name => !/^[\w.: -]+$/.test(name))) throw errUsage(`--roles needs role names separated by commas. ${NOTHING}`);
  if (names.join(',').length > 100) throw errUsage(`--roles is ${names.join(',').length} characters; a page holds 100. ${NOTHING}`);
  const rows = await read(sdk, ROLE, `nameIN${names.join(',')}`, ['name'], names.length + 1);
  const missing = names.filter(name => !rows.some(row => raw(row.name) === name));
  if (missing.length) throw errUsageHint(`No role named ${missing.join(', ')}. ${NOTHING}`, 'List roles: jsn roles list --query "nameLIKE<text>" --columns name');
  return names;
}

export async function planPage(sdk, argv) {
  const id = typeof argv.id === 'string' ? argv.id.trim() : '';
  if (!/^[\w.-]{1,40}$/.test(id)) throw errUsage(`--id must be 1 to 40 characters of letters, digits, _ . or -. ${NOTHING}`);
  const title = argv.title === undefined ? id : String(argv.title).trim();
  if (!title || title.length > 100) throw errUsage(`--title must be 1 to 100 characters. ${NOTHING}`);
  const [taken] = await read(sdk, PAGE, `id=${id}`, ['id'], 1);
  if (taken) throw errUsageHint(`Page ${unwrapSysId(taken)} already uses --id ${id}. ${NOTHING}`, `See it: jsn sppages show ${id}`);
  const widget = await findWidget(sdk, argv.widget);
  const roles = argv.roles === undefined ? [] : await checkRoles(sdk, argv.roles);
  return { page: { id, title, ...(roles.length ? { roles: roles.join(',') } : {}) }, widget, roles };
}

export async function createPage(sdk, { page, widget }) {
  // [table, what people call it, the record, given the sys_id of the one above it]
  const steps = [
    [PAGE, 'page', () => page],
    ['sp_container', 'container', parent => ({ sp_page: parent, order: '1', width: 'container' })],
    ['sp_row', 'row', parent => ({ sp_container: parent, order: '1' })],
    ['sp_column', 'column', parent => ({ sp_row: parent, order: '1', size: '12' })],
    [widget.instance_table, 'widget instance', parent => ({ sp_column: parent, sp_widget: widget.sys_id, order: '1' })],
  ];
  const created = [];
  const list = () => created.map(record => `${record.table} ${record.sys_id}`).join(', ');
  const undo = () => `Deleting the page deletes the rest: jsn records delete --table ${PAGE} --sys-id ${created[0].sys_id}`;
  for (const [table, name, build] of steps) {
    const body = build(created.at(-1)?.sys_id);
    try {
      const sysId = unwrapSysId(await sdk.create(table, body));
      if (!isSysId(sysId)) throw errAPI(200, `creating ${table} returned no sys_id${created.length ? '' : `; check jsn sppages show ${page.id} before trying again`}`);
      created.push({ table, name, sys_id: sysId, body });
    } catch (error) {
      if (!created.length) throw error;
      throw errAPI(200, `Page ${page.id} is only partly created: the ${name} failed (${error.message}). Created: ${list()}. ${undo()}`);
    }
  }
  const where = `Page ${page.id} was created (${list()})`;
  for (const { table, name, sys_id: sysId, body } of created) {
    const fields = Object.keys(body);
    const [row] = await read(sdk, table, `sys_id=${sysId}`, fields, 1).catch(error => { throw errAPI(200, `${where} but the ${name} could not be read back: ${error.message}. ${undo()}`); });
    if (!row || unwrapSysId(row) !== sysId) throw errAPI(200, `${where} but the ${name} did not read back. ${undo()}`);
    const differ = fields.filter(field => raw(row[field]) !== body[field]);
    if (differ.length) throw errAPI(200, `${where} but the ${name} reads back different ${differ.join(', ')}. ${undo()}`);
  }
  return created;
}

export function withPageCreate(command, wrap) {
  const originalBuilder = command.builder;
  command.builder = yargs => originalBuilder(yargs).command({
    command: 'create',
    describe: 'Create a Service Portal page that shows one widget, with its container, row and column, and read it back',
    discoveryTasks: [{ phrases: ['create service portal page', 'new sp page', 'portal page with a widget'], args: ['--id', '<id>', '--widget', '<widget>'], description: 'Create a Service Portal page that shows one widget' }],
    builder: y => y.strict()
      .option('id', { type: 'string', demandOption: true, describe: 'Page id, unique on the instance, as in ?id=<id>' })
      .option('widget', { type: 'string', demandOption: true, describe: 'Widget to show: its id or sys_id' })
      .option('title', { type: 'string', describe: 'Page title; the id when left out' })
      .option('roles', { type: 'string', describe: 'Role names, comma-separated; a user needs one of them to open the page' })
      .option('dry-run', { type: 'boolean', default: false, describe: 'Read and check everything; write nothing' })
      .epilogue([
        'Creates the page, one container, one row, one full-width column and the widget instance, in the instance table the widget names. The id is checked unused, and the widget and every role are found, before the first write.',
        'If a step fails, the error names every record already created. Afterwards all five are read back; a difference exits nonzero.',
        'Without --roles any signed-in user can open the page. Any portal shows it at /<portal>?id=<id>.',
        'The write needs a writable profile and a capture context; --dry-run needs neither.',
        'Example: jsn sppages create --id acme-home --title "Acme home" --widget acme-hello --roles itil',
      ].join('\n')),
    handler: wrap(async (argv, app) => {
      app.requireInstance();
      const plan = await planPage(app.sdk, argv);
      const { id, title } = plan.page;
      const widget = plan.widget.id || plan.widget.name || plan.widget.sys_id;
      const data = { dry_run: argv.dryRun === true, page: { id, title }, widget: plan.widget, roles: plan.roles };
      const what = `page ${id} showing widget ${widget}, ${plan.roles.length ? `for ${plan.roles.join(', ')}` : 'for any signed-in user'}`;
      if (data.dry_run) return app.ok(data, { summary: `Dry run: would create ${what}; nothing written` });
      const [page, container, row, column, instance] = (await createPage(app.sdk, plan)).map(record => record.sys_id);
      Object.assign(data, { page: { sys_id: page, id, title, link: `${app.getEffectiveInstance()}/sp_page.do?sys_id=${page}` }, container, row, column, instance, verified: true });
      app.ok(data, {
        summary: `Created ${what}; read back`,
        breadcrumbs: [{ action: 'show', cmd: `jsn sppages show ${id}`, description: 'View the new page' }],
      });
    }),
  });
  return command;
}
