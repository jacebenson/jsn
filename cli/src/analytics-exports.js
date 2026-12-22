import { errAPI, errUsage, errNotFound, errAmbiguous } from './errors.js';
import { read, raw, text, ref, isSysId, mismatch } from './dashboards.js';
import { bounded } from './dashboards-access.js';

// `jsn analytics-exports`: scheduled exports of Platform Analytics dashboards and visualisations.
// A schedule is a sysauto_par row: to_export lists par_export rows (par_export_dashboard or
// par_export_visualization), notification names a par_notification_email whose
// par_notification_email_recipients row lists users and groups. Writes go through the Scripted
// REST API the platform's own Schedule export screen uses, so its access checks and side rows
// are the platform's.
const API = '/api/now/par_scheduled_export';
const SCHEDULE_FIELDS = 'sys_id,name,active,run_type,run_time,run_dayofweek,run_dayofmonth,time_zone,to_export,notification,zip_output,sys_scope,sys_created_by';
const NOTHING = 'Nothing was written.';
// 'once' needs a start date this command does not take yet, so it is left out.
const RUNS = ['daily', 'weekly', 'monthly', 'on_demand'];
const DASHBOARD_TYPES = ['pdf', 'ppt'];
const VIZ_TYPES = ['pdf', 'png', 'jpeg', 'csv', 'xls', 'xlsx'];
const yes = value => raw(value) === 'true' || raw(value) === '1';
const list = value => raw(value).split(',').map(item => item.trim()).filter(Boolean);

async function resolveSchedule(sdk, identifier) {
  const value = String(identifier ?? '').trim();
  if (!value || /[\^\r\n]/.test(value)) throw errUsage('Name the scheduled export by sys_id or exact name, without ^ or a line break.');
  const rows = await read(sdk, 'sysauto_par', isSysId(value) ? `sys_id=${value}` : `name=${value}`, 2, 0, SCHEDULE_FIELDS);
  if (!rows.length) throw errNotFound('scheduled export', value);
  if (rows.length > 1) throw errAmbiguous(`scheduled exports named "${value}"`, rows.map(row => raw(row.sys_id)));
  if (isSysId(value) && raw(rows[0].sys_id) !== value.toLowerCase()) throw mismatch('sysauto_par', 'sys_id', value);
  return rows[0];
}

// One schedule with its items, recipients, export jobs and next run.
async function describe(sdk, row, { jobs = 5 } = {}) {
  const id = raw(row.sys_id), exportIds = list(row.to_export);
  const dashboards = exportIds.length ? await bounded(sdk, 'par_export_dashboard', `sys_idIN${exportIds.join(',')}`, exportIds.length, 'sys_id,dashboard,file_type,page_size,orientation,dashboard_canvas') : [];
  const visualizations = exportIds.length ? await bounded(sdk, 'par_export_visualization', `sys_idIN${exportIds.join(',')}`, exportIds.length, 'sys_id,visualizations,file_type,page_size,orientation') : [];
  const notification = raw(row.notification);
  const email = notification ? (await read(sdk, 'par_notification_email', `sys_id=${notification}`, 1, 0, 'sys_id,subject,recipients'))[0] : null;
  const recipients = notification ? await bounded(sdk, 'par_notification_email_recipients', `par_notification_email=${notification}`, 10, 'sys_id,users,groups') : [];
  const trigger = await read(sdk, 'sys_trigger', `document_key=${id}`, 1, 0, 'sys_id,next_action,state');
  const jobRows = await read(sdk, 'par_export_job', `export_paramsLIKE${id}^ORDERBYDESCsys_created_on`, jobs, 0, 'sys_id,number,status,sys_created_on,attachment');
  const items = [
    ...dashboards.map(item => ({ sys_id: raw(item.sys_id), kind: 'dashboard', target: ref(item.dashboard), file_type: raw(item.file_type) || null, page_size: raw(item.page_size) || null })),
    ...visualizations.map(item => ({ sys_id: raw(item.sys_id), kind: 'visualization', targets: list(item.visualizations), file_type: raw(item.file_type) || null, page_size: raw(item.page_size) || null })),
  ];
  return {
    sys_id: id, name: text(row.name), active: yes(row.active), run: raw(row.run_type) || null, time: text(row.run_time) || null, time_zone: raw(row.time_zone) || null, zip: yes(row.zip_output),
    // Ids not returned are missing only when the count says no rows were kept back by ACLs.
    ...(dashboards.hidden || visualizations.hidden
      ? { unreadable_items: dashboards.hidden + visualizations.hidden, missing_items: [] }
      : { missing_items: exportIds.filter(item => !items.some(found => found.sys_id === item)) }),
    items,
    notification: email ? { sys_id: raw(email.sys_id), subject: text(email.subject), addresses: raw(email.recipients) || null } : null,
    recipients: { users: recipients.flatMap(item => list(item.users)), groups: recipients.flatMap(item => list(item.groups)) },
    recipient_rows: recipients.map(item => raw(item.sys_id)),
    next_run: trigger[0] ? text(trigger[0].next_action) || null : null,
    jobs: jobRows.map(job => ({ sys_id: raw(job.sys_id), number: text(job.number), status: raw(job.status) || null, created: text(job.sys_created_on), attachment: raw(job.attachment) || null })),
  };
}

export async function listExports(sdk, { limit = 20, offset = 0, query = '' } = {}) {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 50) throw errUsage('--limit must be an integer from 1 to 50.');
  if (!Number.isSafeInteger(offset) || offset < 0) throw errUsage('--offset must be a nonnegative integer.');
  const rows = await read(sdk, 'sysauto_par', [query, 'ORDERBYname', 'ORDERBYsys_id'].filter(Boolean).join('^'), limit + 1, offset, SCHEDULE_FIELDS);
  const records = [];
  for (const row of rows.slice(0, limit)) records.push(await describe(sdk, row, { jobs: 1 }));
  const hasMore = rows.length > limit;
  return { count: records.length, records, pagination: { limit, offset, has_more: hasMore, next_offset: hasMore ? offset + limit : null } };
}

export async function showExport(sdk, identifier) {
  return describe(sdk, await resolveSchedule(sdk, identifier), { jobs: 10 });
}

export function formatExport(item) {
  const lines = [`${item.name} [${item.sys_id}]${item.active ? '' : ' (inactive)'}: ${item.run || 'no run type'}${item.time ? ` at ${item.time}` : ''}${item.time_zone ? ` ${item.time_zone}` : ''}${item.next_run ? `; next ${item.next_run}` : ''}`];
  for (const part of item.items) lines.push(`  ${part.kind} ${part.kind === 'dashboard' ? `${part.target?.name || part.target?.sys_id || 'none'}` : part.targets.join(', ')} as ${part.file_type || '?'}${part.page_size ? ` ${part.page_size}` : ''}`);
  if (item.unreadable_items) lines.push(`  ${item.unreadable_items} export item(s) are hidden from this profile by ACLs.`);
  if (item.missing_items.length) lines.push(`  ${item.missing_items.length} export item(s) no longer exist: ${item.missing_items.join(', ')}`);
  lines.push(`  to ${item.recipients.users.length} user(s), ${item.recipients.groups.length} group(s)${item.notification?.addresses ? `, and ${item.notification.addresses}` : ''}${item.notification?.subject ? `; subject "${item.notification.subject}"` : ''}`);
  for (const job of item.jobs) lines.push(`  run ${job.number}: ${job.status || 'no status'} at ${job.created}${job.attachment ? '' : ', no file'}`);
  return lines.join('\n');
}

// ---- writes ----

async function resolveAll(sdk, table, values, label) {
  const out = [];
  for (const value of values) {
    const v = String(value).trim();
    if (!v || /[\^\r\n,]/.test(v)) throw errUsage(`--${label} must be a sys_id or exact name, without ^, a comma or a line break. ${NOTHING}`);
    const field = table === 'sys_user' ? 'user_name' : 'name';
    const rows = await read(sdk, table, isSysId(v) ? `sys_id=${v}` : `${field}=${v}`, 2, 0, `sys_id,${field}`);
    if (rows.length !== 1) throw errUsage(`${rows.length ? `${rows.length} rows of ${table} are named "${v}"` : `No ${label} "${v}"`}. ${NOTHING}`);
    out.push({ sys_id: raw(rows[0].sys_id), name: text(rows[0][field]) });
  }
  return out;
}

const arr = value => value === undefined ? [] : Array.isArray(value) ? value : [value];

export async function planCreate(app, argv) {
  const name = String(argv.name ?? '').trim();
  if (!name || name.length > 100 || /[\^\r\n]/.test(name)) throw errUsage(`--name must be 1 to 100 characters, without ^ or a line break. ${NOTHING}`);
  if (!RUNS.includes(argv.run)) throw errUsage(`--run must be one of ${RUNS.join(', ')}. ${NOTHING}`);
  const time = String(argv.time ?? '08:00:00');
  if (!/^([01]\d|2[0-3]):[0-5]\d:[0-5]\d$/.test(time)) throw errUsage(`--time must be HH:MM:SS. ${NOTHING}`);
  const dashType = argv.dashboardType ?? 'pdf', vizType = argv.visualizationType ?? 'pdf';
  if (!DASHBOARD_TYPES.includes(dashType)) throw errUsage(`--dashboard-type must be one of ${DASHBOARD_TYPES.join(', ')}. ${NOTHING}`);
  if (!VIZ_TYPES.includes(vizType)) throw errUsage(`--visualization-type must be one of ${VIZ_TYPES.join(', ')}. ${NOTHING}`);
  if (!arr(argv.dashboard).length && !arr(argv.visualization).length) throw errUsage(`Give at least one --dashboard or --visualization. ${NOTHING}`);
  if (!arr(argv.user).length && !arr(argv.group).length) throw errUsage(`Give at least one --user or --group to send it to. ${NOTHING}`);
  const sdk = app.sdk;
  const taken = await read(sdk, 'sysauto_par', `name=${name}`, 1, 0, 'sys_id');
  if (taken.length) throw errUsage(`Scheduled export ${raw(taken[0].sys_id)} is already named "${name}". ${NOTHING}`);
  const dashboards = await resolveAll(sdk, 'par_dashboard', arr(argv.dashboard), 'dashboard');
  for (const board of dashboards) {
    const canvases = await read(sdk, 'par_dashboard_canvas', `dashboard=${board.sys_id}`, 52, 0, 'sys_id,dashboard');
    board.canvases = canvases.map(row => raw(row.sys_id));
  }
  const visualizations = await resolveAll(sdk, 'par_visualization', arr(argv.visualization), 'visualization');
  const users = await resolveAll(sdk, 'sys_user', arr(argv.user), 'user');
  const groups = await resolveAll(sdk, 'sys_user_group', arr(argv.group), 'group');
  const subject = String(argv.subject ?? name);
  const body = {
    dashboards: dashboards.map(board => ({ dashboard: board.sys_id, fileType: dashType, size: 'a4', orientation: 'landscape', canvasList: board.canvases, omitIfEmpty: false })),
    visualizations: visualizations.map(viz => ({ visualization: viz.sys_id, fileType: vizType, size: 'a4', orientation: 'landscape', smartSize: true, omitIfEmpty: false })),
    // No free-text addresses: recipients are instance users and groups only.
    notification: { recipients: '', subject, message: String(argv.message ?? ''), users: users.map(user => ({ id: user.sys_id })), groups: groups.map(group => ({ id: group.sys_id })) },
    scheduling: { name, active: argv.active !== 'false', zip: false, run: argv.run, condition: false, conditionCode: '', schedule: { time, dayOfTheMonth: '1', daysOfTheWeek: [], dayOfTheWeek: '1', periodDuration: '1970-01-01 00:00:00', month: '1', weekInMonth: '1', startOn: '', endOn: '', repeatEvery: '1', offsetType: '', offset: '1970-01-01 00:00:00', advanced: false, timezone: '', businessCalendar: '' } },
  };
  return { name, body, dashboards, visualizations, users, groups };
}

// stateful: a GET that starts something (execute) is never resent after a gateway error.
async function call(sdk, method, path, body, { stateful = false } = {}) {
  try {
    return await sdk.request(`${sdk.baseURL}${API}${path}`, { method, stateful, ...(body ? { body: JSON.stringify(body) } : {}) });
  } catch (error) {
    throw errAPI(error.status ?? 200, `${method} ${API}${path} failed: ${error.message}`);
  }
}

export async function applyCreate(sdk, plan) {
  const out = await call(sdk, 'POST', '/save', plan.body);
  const id = out?.result?.jobId;
  if (!isSysId(id)) {
    const left = await read(sdk, 'sysauto_par', `name=${plan.name}`, 1, 0, 'sys_id');
    throw errAPI(200, `Creating scheduled export "${plan.name}" returned no schedule${left.length ? `, but schedule ${raw(left[0].sys_id)} exists; delete it with jsn analytics-exports delete ${raw(left[0].sys_id)} --yes` : ''}.`);
  }
  const back = await showExport(sdk, id).catch(error => { throw errAPI(200, `Scheduled export ${id} was created but did not read back: ${error.message}`); });
  const ids = values => JSON.stringify([...values].sort());
  const ok = back.name === plan.name && back.items.length === plan.dashboards.length + plan.visualizations.length
    && ids(back.items.filter(item => item.kind === 'dashboard').map(item => item.target?.sys_id)) === ids(plan.dashboards.map(item => item.sys_id))
    && ids(back.items.filter(item => item.kind === 'visualization').flatMap(item => item.targets)) === ids(plan.visualizations.map(item => item.sys_id))
    && ids(back.recipients.users) === ids(plan.users.map(user => user.sys_id)) && ids(back.recipients.groups) === ids(plan.groups.map(group => group.sys_id)) && !back.notification?.addresses;
  if (!ok) throw errAPI(200, `Scheduled export ${id} was created but reads back differently. Check: jsn analytics-exports show ${id}`);
  return back;
}

// Whether a run emails people: the outbound mail switch and who the schedule sends to, counted as distinct users with
// each group's members. A switch that cannot be read is said as unknown, never as off.
async function mailCheck(sdk, item) {
  const prop = await read(sdk, 'sys_properties', 'name=glide.email.smtp.active', 1, 0, 'sys_id,name,value').catch(error => { if ([403, 404].includes(error?.status)) return null; throw error; });
  const on = prop?.length ? raw(prop[0].value) === 'true' : null;
  const members = item.recipients.groups.length ? await read(sdk, 'sys_user_grmember', `groupIN${item.recipients.groups.join(',')}`, 1001, 0, 'sys_id,user').catch(error => { if ([403, 404].includes(error?.status)) return null; throw error; }) : [];
  const people = new Set([...item.recipients.users, ...(members ?? []).slice(0, 1000).map(row => raw(row.user)).filter(Boolean)]);
  return { outbound_mail: on, people: people.size, people_exact: members !== null && members.length <= 1000, addresses: item.notification?.addresses || null };
}
const peopleText = mail => `${mail.people_exact ? '' : 'at least '}${mail.people} ${mail.people === 1 ? 'person' : 'people'}${mail.addresses ? ` and ${mail.addresses}` : ''}`;
export function mailNote(mail, done) {
  if (mail.outbound_mail === true) return done ? `Outbound mail is on (glide.email.smtp.active), so the run's email goes out to ${peopleText(mail)}.` : `Outbound mail is on (glide.email.smtp.active), so ${peopleText(mail)} will get a real email.`;
  if (mail.outbound_mail === false) return `Outbound mail is off (glide.email.smtp.active), so the email to ${peopleText(mail)} is queued, not sent.`;
  return `glide.email.smtp.active could not be read or is not set, so ${peopleText(mail)} may get a real email.`;
}

export async function planTarget(app, argv, verb) {
  const row = await resolveSchedule(app.sdk, argv.schedule);
  const item = await describe(app.sdk, row, { jobs: 10 });
  if (verb === 'run') return { verb, item, mail: await mailCheck(app.sdk, item) };
  if (verb === 'update') {
    const changes = {};
    if (argv.name !== undefined) changes.name = String(argv.name).trim();
    if (argv.active !== undefined) changes.active = String(argv.active) === 'true';
    if (!Object.keys(changes).length) throw errUsage(`Give --name or --active. ${NOTHING}`);
    if (changes.name !== undefined && (!changes.name || changes.name.length > 100 || /[\^\r\n]/.test(changes.name))) throw errUsage(`--name must be 1 to 100 characters, without ^ or a line break. ${NOTHING}`);
    if (changes.name !== undefined && (await read(app.sdk, 'sysauto_par', `name=${changes.name}^sys_id!=${item.sys_id}`, 1, 0, 'sys_id')).length) throw errUsage(`Another scheduled export is already named "${changes.name}". ${NOTHING}`);
    return { verb, item, changes };
  }
  return { verb, item };
}

export async function applyTarget(sdk, plan) {
  const id = plan.item.sys_id;
  if (plan.verb === 'run') {
    // A run shows as a par_export_job row on some releases, and always as the email it queues
    // against the schedule's recipients row; either counts, and both are told apart from earlier runs.
    const mail = () => plan.item.recipient_rows.length ? read(sdk, 'sys_email', `target_table=par_notification_email_recipients^instanceIN${plan.item.recipient_rows.join(',')}^ORDERBYDESCsys_created_on`, 20, 0, 'sys_id,type,state,sys_created_on') : [];
    const before = new Set([...plan.item.jobs.map(job => job.sys_id), ...(await mail()).map(row => raw(row.sys_id))]);
    try { await call(sdk, 'GET', `/execute/${id}`, undefined, { stateful: true }); } catch (error) {
      error.hint = `The export may have started. Check its runs with jsn analytics-exports show ${id} before running it again.`;
      throw error;
    }
    const done = status => Boolean(status) && !/progress|queued|pending|ready|new/i.test(status);
    for (let i = 0; ; i++) {
      const now = await showExport(sdk, id);
      const job = now.jobs.find(item => !before.has(item.sys_id)) ?? null;
      const sent = (await mail()).find(row => !before.has(raw(row.sys_id)));
      const email = sent ? { sys_id: raw(sent.sys_id), type: raw(sent.type) || null, state: raw(sent.state) || null } : null;
      if (job && /fail|error|cancel/i.test(job.status ?? '')) throw errAPI(200, `Scheduled export ${id} ran, but its job ${job.number} ended ${job.status}.`);
      if (done(job?.status) || (email && !job) || i === 10) return { job, email, finished: done(job?.status) || Boolean(email), schedule: now };
      await new Promise(resolve => setTimeout(resolve, 2000));
    }
  }
  if (plan.verb === 'delete') {
    await call(sdk, 'DELETE', `/delete/${id}`);
    const left = await read(sdk, 'sysauto_par', `sys_id=${id}`, 1, 0, 'sys_id');
    const note = plan.item.notification ? await read(sdk, 'par_notification_email', `sys_id=${plan.item.notification.sys_id}`, 1, 0, 'sys_id') : [];
    const items = plan.item.items.length ? await read(sdk, 'par_export', `sys_idIN${plan.item.items.map(item => item.sys_id).join(',')}`, plan.item.items.length, 0, 'sys_id') : [];
    if (left.length || items.length || note.length) throw errAPI(200, `Scheduled export ${id} was deleted but rows remain (${[...left, ...items, ...note].map(row => raw(row.sys_id)).join(', ')}).`);
    return null;
  }
  // PATCH replaces the item lists, so the current ones are sent back unchanged with the new settings.
  const current = await call(sdk, 'GET', `/fetch/${id}`);
  const data = current?.result;
  if (!data?.scheduling) throw errAPI(200, `Scheduled export ${id} could not be fetched for update. ${NOTHING}`);
  const body = { visualizations: data.visualizations, dashboards: data.dashboards, notification: data.notification, scheduling: { ...data.scheduling, ...plan.changes } };
  await call(sdk, 'PATCH', `/update/${id}`, body);
  const back = await showExport(sdk, id);
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  if ((plan.changes.name !== undefined && back.name !== plan.changes.name) || (plan.changes.active !== undefined && back.active !== plan.changes.active)
    || !same(back.items.map(item => item.sys_id).sort(), plan.item.items.map(item => item.sys_id).sort()) || !same(back.recipients, plan.item.recipients)) {
    throw errAPI(200, `Scheduled export ${id} was updated but reads back differently. Check: jsn analytics-exports show ${id}`);
  }
  return back;
}
