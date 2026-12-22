import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createYamlWorkflowMock, json } from './helpers/yaml-workflow-mock.js';

const id = c => c.repeat(32);
const BOARD = id('1'), CANVAS = id('2'), USER = id('3'), GROUP = id('4');

// The Scripted REST API the Schedule export screen uses, played against the mock's tables.
// odd: how the instance misbehaves, so each check that catches it can be shown to.
async function world(t, odd = {}) {
  let mock, next = 0;
  const fresh = () => (++next).toString(16).padStart(32, 'c');
  const api = '/api/now/par_scheduled_export';
  mock = await createYamlWorkflowMock(t, {
    route: req => {
      if (req.pathname === '/api/now/table/par_export_job') {
        const params = new URL(req.url, 'http://x').searchParams, want = params.get('sysparm_query').match(/export_paramsLIKE(\w+)/)[1];
        const rows = mock.table('par_export_job').filter(row => row.export_params.includes(want)).slice(0, Number(params.get('sysparm_limit')));
        return json({ result: rows }, { headers: { 'X-Total-Count': String(rows.length) } });
      }
      if (odd.hideItems && req.pathname === '/api/now/table/par_export_dashboard') return json({ result: [] }, { headers: { 'X-Total-Count': '1' } });
      if (!req.pathname.startsWith(api)) return undefined;
      const [, op, sysId] = req.pathname.slice(api.length).split('/');
      const schedules = mock.table('sysauto_par');
      if (op === 'save') {
        const body = req.json(), items = [];
        for (const board of body.dashboards) { const row = { sys_id: fresh(), dashboard: board.dashboard, file_type: board.fileType, page_size: board.size, dashboard_canvas: board.canvasList.join(',') }; mock.add('par_export_dashboard', row); mock.add('par_export', { sys_id: row.sys_id }); items.push(row.sys_id); }
        const note = { sys_id: fresh(), subject: body.notification.subject, recipients: body.notification.recipients };
        mock.add('par_notification_email', note);
        mock.add('par_notification_email_recipients', { sys_id: fresh(), par_notification_email: note.sys_id, users: body.notification.users.map(u => u.id).join(','), groups: odd.dropGroups ? '' : body.notification.groups.map(g => g.id).join(',') });
        const job = { sys_id: fresh(), name: body.scheduling.name, active: String(body.scheduling.active), run_type: body.scheduling.run, to_export: items.join(','), notification: note.sys_id };
        mock.add('sysauto_par', job);
        return json({ result: { status: 'Successfully created the scheduled job', jobId: job.sys_id } });
      }
      const row = schedules.find(item => item.sys_id === sysId);
      if (!row) return json({}, { status: 404 });
      if (op === 'fetch') return json({ result: { name: row.name, scheduling: { name: row.name, active: row.active === 'true', run: row.run_type }, dashboards: row.to_export.split(',').map(sysId2 => ({ sysId: sysId2 })), visualizations: [], notification: { sysId: row.notification } } });
      if (op === 'update') { const body = req.json(); assert.equal(body.dashboards.length, 1, 'PATCH carries the current items'); assert.equal(body.scheduling.run, row.run_type, 'and the current schedule'); Object.assign(row, { name: body.scheduling.name, active: String(body.scheduling.active) }); if (odd.loseRecipients) mock.table('par_notification_email_recipients').length = 0; if (odd.loseItems) row.to_export = ''; return json({ result: {} }); }
      if (op === 'execute' && odd.gateway) return json({}, { status: 502 });
      if (op === 'execute' && odd.mailOnly) { mock.add('sys_email', { sys_id: fresh(), target_table: 'par_notification_email_recipients', instance: mock.table('par_notification_email_recipients')[0].sys_id, type: 'send-ready', state: 'ready' }); return json({ result: {} }); }
      if (op === 'execute') { mock.add('par_export_job', { sys_id: fresh(), number: 'PAREJ0001', status: odd.jobStatus ?? 'completed', export_params: JSON.stringify({ job: row.sys_id }), attachment: id('9') }); return json({ result: {} }); }
      if (op === 'delete') { schedules.splice(schedules.indexOf(row), 1); for (const table of ['par_export', 'par_export_dashboard', ...(odd.keepNote ? [] : ['par_notification_email'])]) mock.table(table).length = 0; return json({ result: {} }); }
      return undefined;
    },
  });
  for (const [table, rows] of Object.entries({
    par_dashboard: [{ sys_id: BOARD, name: 'Desk', active: 'true' }], par_dashboard_canvas: [{ sys_id: CANVAS, dashboard: BOARD }],
    sys_user: [{ sys_id: USER, user_name: 'admin' }], sys_user_group: [{ sys_id: GROUP, name: 'Desk team' }],
    // Outbound mail, and a group whose members include a user named directly: two people in all.
    sys_properties: [{ sys_id: id('e'), name: 'glide.email.smtp.active', value: odd.mailOff ? 'false' : 'true' }],
    sys_user_grmember: [{ sys_id: id('c'), group: GROUP, user: USER }, { sys_id: id('d'), group: GROUP, user: id('f') }],
  })) for (const row of rows) mock.add(table, row);
  return { mock, run: (...args) => mock.run(['analytics-exports', ...args, '--expect-scope', 'global', '--expect-update-set', 'Fixture Set']) };
}

test('analytics-exports create, update, run and delete a schedule through the platform API, to instance users only, and refuse bad input first', async t => {
  const { mock, run } = await world(t);
  for (const [args, why] of [[['create', '--name', 'Weekly', '--run', 'daily', '--user', 'admin', '--yes'], /at least one --dashboard/], [['create', '--name', 'Weekly', '--run', 'daily', '--dashboard', 'Desk', '--yes'], /at least one --user or --group/],
    [['create', '--name', 'Weekly', '--run', 'daily', '--dashboard', 'Desk', '--user', 'admin', '--time', '8am', '--yes'], /--time must be HH:MM:SS/], [['create', '--name', 'Weekly', '--run', 'daily', '--dashboard', 'Nope', '--user', 'admin', '--yes'], /No dashboard .{0,2}Nope/]]) {
    const out = await run(...args);
    assert.match(out.stdout + out.stderr, why);
  }
  assert.equal(mock.requests.filter(req => req.pathname.startsWith('/api/now/par_scheduled_export')).length, 0);

  const made = await run('create', '--name', 'Weekly', '--run', 'weekly', '--dashboard', 'Desk', '--user', 'admin', '--group', 'Desk team', '--yes');
  assert.equal(made.exit, 0, made.stdout + made.stderr);
  const sent = mock.requests.find(req => req.pathname.endsWith('/save')).json();
  assert.deepEqual([sent.dashboards[0].canvasList, sent.notification.recipients, sent.notification.users, sent.scheduling.run], [[CANVAS], '', [{ id: USER }], 'weekly']);
  const scheduleId = made.data.schedule.sys_id;
  assert.deepEqual([made.data.schedule.items[0].target.sys_id, made.data.schedule.recipients], [BOARD, { users: [USER], groups: [GROUP] }]);

  mock.add('sysauto_par', { sys_id: id('8'), name: 'Other', active: 'true', run_type: 'daily', to_export: '', notification: '' });
  const taken = await run('update', 'Weekly', '--name', 'Other', '--yes');
  assert.match(taken.stdout + taken.stderr, /already named .{0,2}Other/);
  // Two earlier runs, listed oldest first as rows created in the same second can be: the new run's job is told apart from both.
  for (const n of ['A', 'B']) mock.add('par_export_job', { sys_id: id(n.toLowerCase()), number: `PAREJ000${n}`, status: 'completed', export_params: JSON.stringify({ job: scheduleId }) });
  const off = await run('update', 'Weekly', '--active', 'false', '--yes');
  assert.deepEqual([off.exit, mock.table('sysauto_par')[0].active, mock.requests.filter(req => req.pathname.includes('/update/')).length], [0, 'false', 1], off.stdout + off.stderr);
  // With outbound mail on, the preview says how many real people a run emails, and the run says the email went out.
  const before = await run('run', scheduleId);
  assert.deepEqual([before.data.preview, before.data.mail.outbound_mail, before.data.mail.people, mock.requests.filter(req => req.pathname.includes('/execute/')).length], [true, true, 2, 0]);
  assert.match(before.data.mail.note, /Outbound mail is on .*so 2 people will get a real email/);
  const ran = await mock.run(['pa-exports', 'run', scheduleId, '--yes']);
  assert.deepEqual([ran.exit, ran.data.result.job?.number], [0, 'PAREJ0001'], ran.stdout + ran.stderr);
  assert.match(ran.envelope.summary ?? ran.stdout, /email goes out to 2 people/);
  const gone = await run('delete', scheduleId, '--yes');
  assert.deepEqual([gone.exit, mock.table('sysauto_par').filter(row => row.sys_id === scheduleId).length], [0, 0], gone.stdout + gone.stderr);

  // Each way the instance can fall short is reported, never passed as done.
  const args = ['create', '--name', 'Odd', '--run', 'weekly', '--dashboard', 'Desk', '--user', 'admin', '--group', 'Desk team', '--yes'];
  const dropped = await world(t, { dropGroups: true });
  const droppedOut = await dropped.run(...args);
  assert.match(droppedOut.stdout + droppedOut.stderr, /reads back differently|was created but/);
  const lost = await world(t, { loseRecipients: true });
  await lost.run(...args);
  const lostUpdate = await lost.run('update', 'Odd', '--active', 'false', '--yes');
  assert.notEqual(lostUpdate.exit, 0, 'recipients lost by the update are caught');
  const unlisted = await world(t, { loseItems: true });
  await unlisted.run(...args);
  assert.notEqual((await unlisted.run('update', 'Odd', '--active', 'false', '--yes')).exit, 0, 'items lost by the update are caught');
  const failed = await world(t, { jobStatus: 'failed' });
  await failed.run(...args);
  const failedRun = await failed.mock.run(['pa-exports', 'run', 'Odd', '--yes']);
  assert.match(failedRun.stdout + failedRun.stderr, /job PAREJ0001 ended failed/);
  // Execute starts the export, so a gateway error on it is reported, never sent again.
  const gateway = await world(t, { gateway: true });
  await gateway.run(...args);
  const gatewayRun = await gateway.run('run', 'Odd', '--yes');
  assert.deepEqual([gatewayRun.exit === 0, gateway.mock.requests.filter(req => req.pathname.includes('/execute/')).length, /may have started/.test(gatewayRun.stdout + gatewayRun.stderr)], [false, 1, true], gatewayRun.stdout + gatewayRun.stderr);
  const mailed = await world(t, { mailOnly: true, mailOff: true });
  await mailed.run(...args);
  mailed.mock.add('sys_email', { sys_id: id('7'), target_table: 'par_notification_email_recipients', instance: mailed.mock.table('par_notification_email_recipients')[0].sys_id, type: 'sent', state: 'processed' });
  const mailedRun = await mailed.run('run', 'Odd', '--yes');
  const mailReads = mailed.mock.requests.filter(req => req.pathname === '/api/now/table/sys_email').length;
  assert.deepEqual([mailedRun.exit, mailedRun.data.result.job, mailedRun.data.result.email?.state, mailReads], [0, null, 'ready', 2], 'the queued email ends the wait at the first look');
  assert.match(mailedRun.data.mail.note, /Outbound mail is off .*queued, not sent/);
  const kept = await world(t, { keepNote: true });
  await kept.run(...args);
  const keptOut = await kept.run('delete', 'Odd', '--yes');
  assert.match(keptOut.stdout + keptOut.stderr, /was deleted but rows remain/);
  const hidden = await world(t, { hideItems: true });
  await hidden.run(...args);
  const shown = await hidden.run('show', 'Odd');
  assert.deepEqual([shown.data.unreadable_items, shown.data.missing_items], [1, []], shown.stdout + shown.stderr);
});
