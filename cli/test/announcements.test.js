import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createYamlWorkflowMock, failure, json } from './helpers/yaml-workflow-mock.js';
import { isMutationCommand } from '../src/mutations.js';
import { needsMutationContext } from '../src/mutation-context.js';
import { formatAudit, formatList, formatShow } from '../src/announcements.js';
import { formatWrite } from '../src/announcements-write.js';

const id = c => c.repeat(32);
const LIVE = id('a'), OLD = id('b'), NOWHERE = id('c'), OFF = id('d'), BANNER = id('e'), UNMAPPED = id('f');
const WIDGET = id('1'), BANNER_TYPE = id('2'), SP = id('3'), ESC = id('4'), UNIFIED = id('5'), SOW = id('6'), NORMAL = id('7'), URGENT = id('8'), ADMIN = id('9'), DESK = '0'.repeat(31) + '1';
const PAST = '2020-01-01 00:00:00', FUTURE = '2099-01-01 00:00:00';
const portal = (sys_id, title, more = {}) => ({ sys_id, name: title, title, summary: '', details: '', active: 'true', from: PAST, to: '', type: `${WIDGET},${BANNER_TYPE}`, display_style: NORMAL,
  public: 'true', show_for_unauthenticated_users_only: 'false', roles: '', dismiss_options: 'dismissible', click_target: '', details_url: '', details_page: '', details_link_text: '', display_first: 'false', sys_scope: 'global', ...more });
const banner = (sys_id, heading, more = {}) => ({ sys_id, heading, summary: '', start: PAST, end: '', color: 'info', show_for: 'logged_in_users', roles: '', group: '', non_dismissible: 'false',
  add_link: 'false', link_url: '', link_label: '', link_click_behavior: 'same', ...more });
const GUARD = ['--expect-scope', 'global', '--expect-update-set', 'Fixture Set'];

async function world(t) {
  const s = { stray: false, refuseMapping: false, dropPatch: false };
  const mock = await createYamlWorkflowMock(t, {
    tables: {
      // announcement is an Application File, so portal writes go through the capture guard; the banner tables are data.
      sys_db_object: [{ sys_id: 'ae'.repeat(16), name: 'announcement', super_class: 'af'.repeat(16) }, { sys_id: 'af'.repeat(16), name: 'sys_metadata', super_class: '' }],
      announcement: [portal(LIVE, 'Live'), portal(OLD, 'Old', { to: '2021-01-01 00:00:00', roles: 'admin', public: 'false' }), portal(NOWHERE, 'Nowhere', { type: '', to: FUTURE }),
        portal(OFF, 'Off', { active: 'false', public: 'true', show_for_unauthenticated_users_only: 'true' })],
      m2m_announcement_portal: [{ sys_id: 'ab'.repeat(16), announcement: LIVE, sp_portal: { value: SP, display_value: 'Service Portal ' }, order: '100' }],
      announcement_consumer_type: [{ sys_id: WIDGET, name: 'Widget' }, { sys_id: BANNER_TYPE, name: 'Banner' }],
      announcement_style: [{ sys_id: NORMAL, name: 'Normal' }, { sys_id: URGENT, name: 'Urgent' }],
      sp_portal: [{ sys_id: SP, url_suffix: 'sp' }, { sys_id: ESC, url_suffix: 'esc' }],
      sys_user_role: [{ sys_id: ADMIN, name: 'admin' }],
      sys_user_group: [{ sys_id: DESK, name: 'Service Desk' }],
      sys_ux_banner_announcement: [banner(BANNER, 'Banner', { end: FUTURE, show_for: 'specified_users', roles: { value: ADMIN, display_value: 'admin' } }), banner(UNMAPPED, 'Unmapped')],
      sys_ux_m2m_banner_announcement: [{ sys_id: 'ac'.repeat(16), announcement: BANNER, announcement_config: { value: UNIFIED, display_value: 'Unified Navigation' }, order: '' }],
      sys_ux_banner_announcement_config: [{ sys_id: UNIFIED, name: 'Unified Navigation', active: 'true' }, { sys_id: SOW, name: 'SOW', active: 'false' }],
    },
    route: req => req.pathname === '/api/now/stats/m2m_dismissed_announcement' ? json({ result: { stats: { count: '3' } } })
      : s.stray && req.pathname.endsWith('/m2m_announcement_portal') ? json({ result: [{ sys_id: 'ad'.repeat(16), announcement: 'ba'.repeat(16), sp_portal: ESC }] })
        : s.refuseMapping && req.method === 'POST' && req.pathname.endsWith('/sys_ux_m2m_banner_announcement') ? failure(403, 'ACL denied')
          : s.dropPatch && req.method === 'PATCH' ? json({ result: {} }) : undefined,
  });
  const run = (...args) => mock.run(['announcements', ...args]);
  const writes = () => mock.writes().filter(req => req.pathname.startsWith('/api/now/table/'));
  return { s, mock, run, writes };
}

test('announcements list, show and audit say what is live, where and to whom for both kinds, and refuse bad input before any request', async t => {
  const { s, mock, run } = await world(t);
  const list = await run('list');
  assert.equal(list.exit, 0, list.stdout + list.stderr);
  const by = Object.fromEntries(list.data.announcements.map(a => [a.sys_id, a]));
  assert.deepEqual([LIVE, OLD, NOWHERE, OFF, BANNER, UNMAPPED].map(k => by[k].status), ['live', 'expired', 'live', 'off', 'live', 'live']);
  assert.deepEqual([by[LIVE].portals.map(p => p.name), by[LIVE].show_in.map(s => s.name), by[OLD].all_portals, by[NOWHERE].shows], [['Service Portal'], ['Widget', 'Banner'], true, false]);
  assert.deepEqual([by[LIVE].audience.who, by[OLD].audience, by[OFF].audience.who, by[BANNER].audience.roles, by[UNMAPPED].shows], ['everyone', { who: 'roles', roles: ['admin'], groups: [] }, 'signed-out', ['admin'], false]);
  assert.match(formatList(list.data), /portal live {6}Live \[a{32}\]\n {17}2020-01-01 00:00:00 UTC to no end; Widget and Banner in Service Portal; everyone, signed in or not; dismiss permanent/);
  assert.match(formatList(list.data), /banner live {6}Unmapped \[f{32}\]\n {17}2020-01-01 00:00:00 UTC to no end; shows nowhere: no UX app; all signed-in users; dismiss session/);
  const live = await run('list', '--live', '--type', 'banner');
  assert.deepEqual(live.data.announcements.map(a => a.sys_id), [BANNER, UNMAPPED]);

  const shown = await run('show', LIVE);
  assert.deepEqual([shown.data.kind, shown.data.dismissals, shown.data.portals[0].sys_id], ['portal', 3, SP]);
  assert.match(formatShow(shown.data), /Portals: Service Portal \[3{32}\][\s\S]*Dismissed by 3 user\(s\)/);
  const bannerShown = await run('show', BANNER);
  assert.deepEqual([bannerShown.data.kind, bannerShown.data.apps.map(a => a.name), bannerShown.data.dismissals], ['banner', ['Unified Navigation'], undefined]);
  assert.match(formatShow(bannerShown.data), /UX apps: Unified Navigation \[5{32}\][\s\S]*kept in the user's session, not in a table/);

  const audit = await run('audit');
  assert.deepEqual(audit.data.findings.map(f => `${f.check} ${f.sys_id[0]}`), ['no_end a', 'expired_active b', 'shows_nowhere c', 'shows_nowhere f', 'no_end f']);
  assert.match(formatAudit(audit.data), /^Checked 3 active portal and 2 banner announcement\(s\)[\s\S]*expired_active portal Old/);

  const before = mock.requests.length;
  for (const [args, why] of [[['show', 'LIVE'], /must be a sys_id/], [['list', '--limit', '0'], /--limit must be from 1 to 200/]]) {
    const out = await run(...args);
    assert.notEqual(out.exit, 0, args.join(' '));
    assert.match(out.stdout + out.stderr, why);
  }
  assert.equal(mock.requests.length, before);
  // A mapping row that names another announcement is a malformed reply, never a mapping.
  s.stray = true;
  const stray = await run('show', LIVE);
  assert.notEqual(stray.exit, 0);
  assert.match(stray.stdout + stray.stderr, /returned a row for another announcement/);
});

test('announcements portal create, update and expire preview by default, write under the capture guard with --yes, read back, and refuse bad input with zero writes', async t => {
  const { mock, run, writes } = await world(t);
  assert.deepEqual(['portal create', 'portal update', 'portal expire', 'banner create', 'banner expire'].map(path => isMutationCommand({ _: ['announcements', ...path.split(' ')] })), [true, true, true, true, true]);
  assert.deepEqual([needsMutationContext({ _: ['announcements', 'portal', 'update'] }), needsMutationContext({ _: ['announcements', 'banner', 'update'] })], [true, false]);

  const args = ['create', '--title', 'Outage', '--summary', 'Mail down', '--start', '2099-01-01 09:00', '--end', '2099-01-01T23:00+11:00', '--style', 'Urgent', '--show-in', 'Banner', '--portals', 'sp,esc', '--roles', 'admin', '--dismiss', 'session', '--link-url', 'https://example.com/x', '--link-target', 'new'];
  const unguarded = await run('portal', ...args);
  assert.notEqual(unguarded.exit, 0);
  assert.match(unguarded.stdout + unguarded.stderr, /require intended scope and update set/);
  const preview = await run('portal', ...args, ...GUARD);
  assert.equal(preview.exit, 0, preview.stdout + preview.stderr);
  assert.equal(preview.data.dry_run, true);
  assert.deepEqual(Object.fromEntries(preview.data.changes.map(c => [c.field, c.value])), { title: 'Outage', name: 'Outage', summary: 'Mail down', from: '2099-01-01 09:00:00', to: '2099-01-01 12:00:00', display_style: URGENT,
    type: BANNER_TYPE, public: 'false', show_for_unauthenticated_users_only: 'false', roles: 'admin', dismiss_options: 'session_dismissible', active: 'true', click_target: 'urlNew', details_url: 'https://example.com/x' });
  assert.deepEqual(preview.data.mappings.add.map(m => m.sys_id), [SP, ESC]);
  assert.match(formatWrite(preview.data), /^Preview: would create a Service Portal announcement\. Nothing was changed\.\n {2}title: Outage[\s\S]*add portal esc/);
  assert.equal(writes().length, 0);

  // The end before the start is refused here, as the platform's before rule would abort the insert.
  const refusals = [[['--title', 'x', '--start', '2099-01-02 00:00', '--end', '2099-01-01 00:00'], /must be after --start/], [['--title', 'x', '--end', 'tomorrow'], /--end must be now/],
    [['--title', 'x', '--start', '2026-02-30 00:00'], /--start must be now/], [['--title', 'x', '--audience', 'everyone', '--roles', 'admin'], /cannot be combined/],
    [['--title', 'x', '--style', 'Loud'], /No display style Loud/], [['--title', 'x', '--portals', 'sp,nope'], /No portal \(by URL suffix\) nope/], [['--title', 'x', '--link-text', 'Go'], /needs a link/],
    [['--title', 'x'.repeat(256)], /holds 255/], [['--title', 'x', '--link-url', 'javascript:alert(1)'], /http\(s\) URL/], [['--title', 'x', '--portals', 'sp^ORactive=false'], /without \^/]];
  for (const [extra, why] of refusals) {
    const out = await run('portal', 'create', ...extra, ...GUARD, '--yes');
    assert.notEqual(out.exit, 0, extra.join(' '));
    assert.match(out.stdout + out.stderr, why, extra.join(' '));
  }
  assert.equal(writes().length, 0);

  const made = await run('portal', ...args, ...GUARD, '--yes');
  assert.equal(made.exit, 0, made.stdout + made.stderr);
  assert.deepEqual([made.data.verified, made.data.after.status, made.data.after.portals.map(p => p.sys_id).sort(), made.data.after.audience.roles], [true, 'scheduled', [SP, ESC].sort(), ['admin']]);
  assert.deepEqual(writes().map(req => `${req.method} ${req.pathname.split('/').pop()}`), ['POST announcement', 'POST m2m_announcement_portal', 'POST m2m_announcement_portal']);

  // Update sends only what changed and replaces the portal list; all clears it, which means every portal.
  // The platform stamps the new record with the selected scope; the write guard checks it before each update.
  const madeId = made.data.sys_id, count = writes().length;
  mock.table('announcement').find(row => row.sys_id === madeId).sys_scope = 'global';
  const same = await run('portal', 'update', madeId, '--title', 'Outage', ...GUARD, '--yes');
  assert.match(same.stdout + same.stderr, /already has those values/);
  const updated = await run('portal', 'update', madeId, '--title', 'Outage over', '--portals', 'all', '--audience', 'signed-in', '--end', 'none', ...GUARD, '--yes');
  assert.equal(updated.exit, 0, updated.stdout + updated.stderr);
  const patch = writes()[count];
  assert.deepEqual([patch.method, patch.json()], ['PATCH', { title: 'Outage over', to: '', roles: '' }]);
  assert.deepEqual([updated.data.after.all_portals, updated.data.after.audience.who, updated.data.after.end, writes().slice(count + 1).map(req => req.method)], [true, 'signed-in', null, ['DELETE', 'DELETE']]);
  const backwards = await run('portal', 'update', LIVE, '--end', '2019-01-01 00:00', ...GUARD, '--yes');
  assert.match(backwards.stdout + backwards.stderr, /would be after the end/);
  // Changing only the portals of another scope's announcement is refused by the scope check before any mapping write.
  mock.table('announcement').push(portal('cb'.repeat(16), 'Elsewhere', { sys_scope: 'cc'.repeat(16) }));
  const writesBefore = writes().length;
  const elsewhere = await run('portal', 'update', 'cb'.repeat(16), '--portals', 'esc', ...GUARD, '--yes');
  assert.match(elsewhere.stdout + elsewhere.stderr, /scope is unknown or differs/);
  assert.equal(writes().length, writesBefore);

  // Expire ends the window now; one not started yet has its start moved too. --off clears Active only.
  const before = writes().length;
  const expired = await run('portal', 'expire', madeId, ...GUARD, '--yes');
  assert.equal(expired.exit, 0, expired.stdout + expired.stderr);
  const sent = writes()[before].json();
  assert.deepEqual([Object.keys(sent).sort(), sent.from === sent.to, expired.data.after.status, expired.data.verified], [['from', 'to'], true, 'expired', true]);
  const again = await run('portal', 'expire', madeId, ...GUARD, '--yes');
  assert.match(again.stdout + again.stderr, /already ended/);
  const off = await run('portal', 'expire', OLD, '--off', ...GUARD, '--yes');
  assert.deepEqual([off.exit, writes().at(-1).json(), off.data.after.status], [0, { active: 'false' }, 'off']);
  const offAgain = await run('portal', 'expire', OLD, '--off', ...GUARD, '--yes');
  assert.match(offAgain.stdout + offAgain.stderr, /already off/);
  assert.equal(mock.table('announcement').find(row => row.sys_id === LIVE).to, '');
});

test('announcements banner create, update and expire need no update set, map UX apps, and refuse what the platform would abort with zero writes', async t => {
  const { s, mock, run, writes } = await world(t);
  const args = ['create', '--title', 'Outage', '--start', PAST, '--end', FUTURE, '--color', 'critical', '--apps', 'Unified Navigation', '--groups', 'Service Desk', '--link-url', '/now', '--link-text', 'Status', '--dismiss', 'never'];
  const preview = await run('banner', ...args);
  assert.equal(preview.exit, 0, preview.stdout + preview.stderr);
  assert.deepEqual(Object.fromEntries(preview.data.changes.filter(c => c.field !== 'start').map(c => [c.field, c.value])), { heading: 'Outage', end: FUTURE, color: 'critical', show_for: 'specified_users', group: DESK,
    non_dismissible: 'true', add_link: 'true', link_url: '/now', link_click_behavior: 'same', link_label: 'Status' });
  assert.equal(writes().length, 0);

  for (const [extra, why] of [[['--title', 'x'], /--apps is required/], [['--title', 'x', '--apps', 'SOW'], /No active UX app banner config SOW/], [['--title', 'x'.repeat(101), '--apps', 'Unified Navigation'], /holds 100/],
    [['--title', 'x', '--apps', 'Unified Navigation', '--link-url', '/now'], /needs --link-text/], [['--title', 'x', '--apps', 'Unified Navigation', '--start', '2099-01-01 00:00', '--end', '2099-01-01 00:00'], /must be after --start/]]) {
    const out = await run('banner', 'create', ...extra, '--yes');
    assert.notEqual(out.exit, 0, extra.join(' '));
    assert.match(out.stdout + out.stderr, why, extra.join(' '));
  }
  assert.equal(writes().length, 0);

  const made = await run('banner', ...args, '--yes');
  assert.equal(made.exit, 0, made.stdout + made.stderr);
  assert.deepEqual([made.data.verified, made.data.after.status, made.data.after.apps.map(a => a.sys_id), made.data.after.dismiss], [true, 'live', [UNIFIED], 'never']);
  assert.deepEqual(writes().map(req => `${req.method} ${req.pathname.split('/').pop()}`), ['POST sys_ux_banner_announcement', 'POST sys_ux_m2m_banner_announcement']);
  assert.deepEqual(writes()[1].json(), { announcement: made.data.sys_id, announcement_config: UNIFIED });

  // Clearing the groups of a specified-users banner with no roles would be aborted by its before rule.
  const madeId = made.data.sys_id, count = writes().length;
  const updated = await run('banner', 'update', madeId, '--audience', 'everyone', '--link-url', 'none', '--summary', 'Back soon', '--yes');
  assert.equal(updated.exit, 0, updated.stdout + updated.stderr);
  assert.deepEqual(writes()[count].json(), { summary: 'Back soon', show_for: 'logged_in_users_and_anonymous', group: '', add_link: 'false', link_url: '', link_label: '' });
  assert.equal(updated.data.after.audience.who, 'everyone');
  const early = await run('banner', 'update', BANNER, '--end', '2019-01-01 00:00', '--yes');
  assert.match(early.stdout + early.stderr, /would not be after the start/);
  mock.table('sys_ux_banner_announcement').push(banner('ca'.repeat(16), 'Broken', { show_for: 'specified_users' }));
  const broken = await run('banner', 'update', 'ca'.repeat(16), '--title', 'Fixed', '--yes');
  assert.match(broken.stdout + broken.stderr, /needs at least one role or group/);

  const expired = await run('banner', 'expire', madeId, '--yes');
  assert.deepEqual([expired.exit, Object.keys(writes().at(-1).json()), expired.data.after.status], [0, ['end'], 'expired']);
  assert.equal(writes().length, count + 2);

  // A refused mapping or a change that does not read back is a failure, never a success summary.
  s.refuseMapping = true;
  const partial = await run('banner', 'create', '--title', 'Half', '--apps', 'Unified Navigation', '--yes');
  assert.deepEqual([partial.exit, partial.data.verified, partial.data.failed.length, partial.data.writes_performed], [1, false, 1, true]);
  assert.match(formatWrite(partial.data), /^Wrote Next Experience banner announcement \[[0-9a-f]{32}\], but add Unified Navigation: [^\n]*ACL denied[^\n]*; sys_ux_m2m_banner_announcement did not read back as sent\.$/);
  s.dropPatch = true;
  const dropped = await run('banner', 'update', UNMAPPED, '--title', 'Renamed', '--yes');
  assert.deepEqual([dropped.exit, dropped.data.mismatches], [1, ['heading']]);
});
