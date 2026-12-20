import { errAPI, errUsage, errUsageHint } from '../errors.js';
import { EVENT_REGISTRY_TABLE, isQueryableEventName, raw } from '../events.js';
import { buildRerunCommand } from '../helpers.js';
import { isSysId, unwrapSysId } from '../resolve-record.js';

// `events register`: one sysevent_register row, which is what lets notifications and script actions pick the event.
// Registering raises nothing: a business rule or script does that, with gs.eventQueue.
const NOTHING = 'Nothing was written.';
// The platform cuts a longer event name short without an error.
const NAME_MAX = 40;
const FIELDS = ['event_name', 'suffix', 'table', 'queue', 'description', 'fired_by'];
const read = (sdk, table, query, fields, limit) => sdk.listStrict(table, new URLSearchParams({
  sysparm_query: query, sysparm_fields: ['sys_id', ...fields].join(','), sysparm_limit: String(limit), sysparm_display_value: 'false' }));

function text(flag, value) {
  const v = String(value).trim();
  if (!v || v.length > 100) throw errUsage(`--${flag} must be 1 to 100 characters. ${NOTHING}`);
  return v;
}

async function planRegistration(sdk, argv, context) {
  const name = String(argv.name ?? '').trim();
  if (!isQueryableEventName(name)) throw errUsage(`An event name holds letters, digits, _ . and - only, for example x_acme.order.sent. ${NOTHING}`);
  if (name.length > NAME_MAX) throw errUsage(`${name} is ${name.length} characters; an event name holds ${NAME_MAX}. ${NOTHING}`);
  // A scoped app's event is <scope>.<suffix>, and the platform keeps the suffix in a field of its own.
  const prefix = context?.scope && context.scope !== 'global' ? `${context.scope}.` : '';
  if (prefix && !(name.startsWith(prefix) && name.length > prefix.length)) throw errUsageHint(`An event in ${context.scope} is named ${prefix}<name>, not ${name}. ${NOTHING}`, `Use ${prefix}${name}, or name the scope the event belongs in with --expect-scope.`);
  const table = String(argv.table ?? '').trim();
  if (!/^[a-z0-9_]+$/.test(table)) throw errUsage(`--table must be one table name, such as incident. ${NOTHING}`);
  const payload = { event_name: name, ...(prefix ? { suffix: name.slice(prefix.length) } : {}), table };
  if (argv.queue !== undefined) {
    if (!/^[a-z0-9_.]{1,40}$/.test(argv.queue)) throw errUsage(`--queue holds up to 40 lowercase letters, digits, _ and . only. ${NOTHING}`);
    payload.queue = argv.queue;
  }
  if (argv.description !== undefined) payload.description = text('description', argv.description);
  if (argv.firedBy !== undefined) payload.fired_by = text('fired-by', argv.firedBy);

  const [taken] = await read(sdk, EVENT_REGISTRY_TABLE, `event_name=${name}`, FIELDS, 1);
  if (taken) throw errUsageHint(`${raw(taken.event_name)} is already registered, for ${raw(taken.table) || 'no table'} (${EVENT_REGISTRY_TABLE} ${unwrapSysId(taken)}). ${NOTHING}`, `See it: jsn triggers show ${unwrapSysId(taken)}`);
  const [found] = await read(sdk, 'sys_db_object', `name=${table}`, ['name'], 1);
  if (!found) throw errUsageHint(`No table named ${table} is readable on this instance. ${NOTHING}`, 'Find it: jsn tables list --query "nameLIKE<text>"');
  if (raw(found.name) !== table) throw errAPI(200, `Malformed sys_db_object response for ${table}. ${NOTHING}`);

  const notes = [];
  // Some stock queues run from a job with no sysevent_queue record, so a missing one is pointed out, not refused.
  if (payload.queue && !(await read(sdk, 'sysevent_queue', `queue=${payload.queue}`, ['queue'], 1)).length) {
    notes.push(`No sysevent_queue record names the queue ${payload.queue}. Unless a job processes it, this event will wait there; see jsn events backlog --queue ${payload.queue}.`);
  }
  return { payload, notes };
}

async function register(sdk, payload, context) {
  const sysId = unwrapSysId(await sdk.create(EVENT_REGISTRY_TABLE, payload));
  if (!isSysId(sysId)) throw errAPI(200, `Registering ${payload.event_name} returned no sys_id; check jsn triggers show ${payload.event_name} before trying again.`);
  const where = `${payload.event_name} was registered (${EVENT_REGISTRY_TABLE} ${sysId})`;
  const [row] = await read(sdk, EVENT_REGISTRY_TABLE, `sys_id=${sysId}`, [...FIELDS, 'sys_scope'], 1).catch(error => { throw errAPI(200, `${where} but could not be read back: ${error.message}`); });
  if (!row || unwrapSysId(row) !== sysId) throw errAPI(200, `${where} but did not read back.`);
  const differ = Object.keys(payload).filter(field => raw(row[field]) !== payload[field]);
  if (differ.length) throw errAPI(200, `${where} but reads back different ${differ.map(field => `${field} "${raw(row[field])}"`).join(', ')}.`);
  if (context?.verified && raw(row.sys_scope) !== context.application_id) throw errAPI(200, `${where} but not in ${context.scope}: its scope reads back ${raw(row.sys_scope) || 'empty'}.`);
  return sysId;
}

const LABELS = { table: 'table', queue: 'queue', description: 'description', fired_by: 'fired by' };
function format({ event, notes, dry_run, rerun }) {
  return [`${dry_run ? 'Would register' : 'Registered'} ${event.event_name}${event.sys_id ? ` (${EVENT_REGISTRY_TABLE} ${event.sys_id})` : ''}`,
    ...Object.entries(LABELS).filter(([field]) => event[field]).map(([field, label]) => `  ${label}: ${event[field]}`), ...notes,
    'Registering raises nothing. Raise it from a server script with gs.eventQueue, or once with jsn events fire.',
    ...(rerun ? ['', `Run: ${rerun}`] : [])].join('\n');
}

export const registerCommand = wrap => ({
  command: 'register <name>',
  describe: 'Register an event for a table (sysevent_register), so notifications and script actions can use it; previews without --yes',
  discoveryTasks: [{ phrases: ['register event', 'create event registration', 'event registry', 'new custom event'], args: ['<name>', '--table', '<table>'], description: 'Register an event so notifications and script actions can use it' }],
  builder: y => y.strict()
    .positional('name', { type: 'string', describe: 'Event name; in a scoped app it starts with the scope, as in x_acme.order.sent' })
    .option('table', { type: 'string', demandOption: true, describe: 'Table of the record the event is about' })
    .option('description', { type: 'string', describe: 'What the event is for, up to 100 characters' })
    .option('fired-by', { type: 'string', describe: 'What raises it, such as the business rule name; for reference only' })
    .option('queue', { type: 'string', describe: 'Event queue; leave out for the default queue' })
    .option('yes', { type: 'boolean', default: false, describe: 'Write the registration; without it, show what would be written' })
    .epilogue([
      'Refuses a name that is already registered or longer than 40 characters, a table that does not exist, and in a scoped app a name that does not start with the scope. The table can be in any scope. The registration is read back; a difference exits nonzero.',
      'An event about no table, and changes to a registration: jsn triggers create, update and delete.',
      'Example: jsn events register x_acme.order.sent --table x_acme_order --fired-by "Order sent" --expect-scope x_acme --expect-update-set "Order events"',
    ].join('\n')),
  handler: wrap(async (argv, app) => {
    app.requireInstance();
    const { payload, notes } = await planRegistration(app.sdk, argv, app.mutationContext);
    const data = { dry_run: !argv.yes, event: { ...payload }, notes };
    if (data.dry_run) {
      data.rerun = buildRerunCommand(argv, { rerun: ['events', 'register', payload.event_name, '--table', payload.table,
        ...[['--description', payload.description], ['--fired-by', payload.fired_by], ['--queue', payload.queue], ['--expect-scope', argv.expectScope], ['--expect-update-set', argv.expectUpdateSet]]
          .flatMap(([flag, value]) => !value ? [] : value.startsWith('-') ? [`${flag}=${value}`] : [flag, value]), '--yes'] });
    } else Object.assign(data, { event: { sys_id: await register(app.sdk, payload, app.mutationContext), ...payload }, verified: true });
    Object.defineProperty(data, '_formatted', { value: format(data), enumerable: false });
    app.ok(data, { summary: data.dry_run ? `Dry run: would register ${payload.event_name} for ${payload.table}; nothing written` : `Registered ${payload.event_name} for ${payload.table}; read back` });
  }),
});
