import process from 'node:process';
import { deferredFamilyDefinition } from '../command-families.js';
import { buildRerunCommand, formatCommandList } from '../helpers.js';
import { AUDIT_LIMIT, LIST_LIMIT, auditAnnouncements, formatAudit, formatList, formatShow, listAnnouncements, showAnnouncement } from '../announcements.js';
import { expireAnnouncement, formatWrite, writeAnnouncement } from '../announcements-write.js';

const view = (data, text) => Object.defineProperty(data, '_formatted', { value: text, enumerable: false });
const TIMES = 'Times: now, +30m, +2h, +7d, "2026-12-24 09:00" (UTC, as the instance stores it) or ISO 8601 with Z or an offset (2026-12-24T09:00+11:00). Output is UTC.';
const KINDS = {
  portal: { what: 'Service Portal announcement (announcement)', guard: 'Portal announcements are application files: a write is captured in the selected update set, so it needs --expect-scope and --expect-update-set like any customization.' },
  banner: { what: 'Next Experience banner announcement (sys_ux_banner_announcement)', guard: 'Banner announcements are data, captured in no update set, so no scope or update set is asked for.' },
};

const common = (y, kind, verb) => y
  .option('title', { type: 'string', describe: kind === 'portal' ? 'Title shown in the announcement' : 'Heading (100 characters at most)', ...(verb === 'create' ? { demandOption: true } : {}) })
  .option('summary', { type: 'string', describe: kind === 'portal' ? 'Summary text' : 'Text below the heading (200 characters at most)' })
  .option('start', { type: 'string', describe: `When it starts showing${verb === 'create' ? '; default now' : ''}` })
  .option('end', { type: 'string', describe: `When it stops showing${verb === 'update' ? '; none clears it' : '; default none'}` })
  .option('audience', { type: 'string', choices: kind === 'portal' ? ['everyone', 'signed-in', 'signed-out'] : ['everyone', 'signed-in'], describe: 'Who sees it; --roles shows it to those roles only' })
  .option('roles', { type: 'string', describe: 'Comma-separated role names; shows it only to them' })
  .option('dismiss', { type: 'string', choices: kind === 'portal' ? ['permanent', 'session', 'never'] : ['session', 'never'], describe: kind === 'portal' ? 'Whether a user can dismiss it for good, for the session, or not at all' : 'Whether a user can dismiss it for the session or not at all' })
  .option('link-url', { type: 'string', describe: `Link URL or /path${verb === 'update' ? '; none removes the link' : ''}` })
  .option('link-text', { type: 'string', describe: kind === 'portal' ? 'Link text (Learn More when blank)' : 'Link label (50 characters at most; needed with --link-url)' })
  .option('link-target', { type: 'string', choices: ['same', 'new'], describe: 'Open the link in the same tab or a new one' });

const portalOptions = (y, verb) => common(y, 'portal', verb)
  .option('name', { type: 'string', describe: `Internal name${verb === 'create' ? '; default the title' : ''}` })
  .option('details', { type: 'string', describe: 'Details HTML' })
  .option('style', { type: 'string', describe: 'Display style name or sys_id (Normal, Urgent ...)' })
  .option('show-in', { type: 'string', describe: 'Announcement types it shows in, comma-separated: Banner, Widget or a custom type' })
  .option('portals', { type: 'string', describe: `Portals by URL suffix (sp, esc) or sys_id, comma-separated; ${verb === 'update' ? 'replaces the list; all clears it' : 'none means every portal'}` })
  .option('link-page', { type: 'string', describe: 'Portal page id or sys_id the link opens' })
  .option('first', { type: 'boolean', describe: 'Display it before other announcements' })
  .option('active', { type: 'boolean', describe: verb === 'update' ? 'Turn it on (--active) or off (--no-active)' : 'Create it inactive with --no-active' });

const bannerOptions = (y, verb) => common(y, 'banner', verb)
  .option('color', { type: 'string', choices: ['info', 'critical', 'high', 'warning', 'moderate', 'positive', 'low'], describe: 'Banner color' })
  .option('groups', { type: 'string', describe: 'Comma-separated group names or sys_ids; shows it only to them (and to --roles)' })
  .option('apps', { type: 'string', describe: `Banner configs it shows in, by name or sys_id (Unified Navigation ...)${verb === 'update' ? '; replaces the list' : '; required'}` });

const inputOf = argv => ({ title: argv.title, summary: argv.summary, start: argv.start, end: argv.end, audience: argv.audience, roles: argv.roles, dismiss: argv.dismiss,
  linkUrl: argv.linkUrl, linkText: argv.linkText, linkTarget: argv.linkTarget, name: argv.name, details: argv.details, style: argv.style, showIn: argv.showIn,
  portals: argv.portals, linkPage: argv.linkPage, first: argv.first, active: argv.active, color: argv.color, groups: argv.groups, apps: argv.apps });

function finish(app, argv, data, kind) {
  if (data.dry_run) {
    data.rerun = buildRerunCommand(argv, { rerun: [...(argv._rawArgs || argv._).filter(token => token !== '--yes'), '--yes'] });
    view(data, formatWrite(data));
    return app.ok(data, { summary: `Preview: would ${data.action === 'off' ? 'turn off' : data.action} a ${kind} announcement; nothing written`, breadcrumbs: [{ action: data.action, cmd: data.rerun, description: 'Write it' }] });
  }
  view(data, formatWrite(data));
  app.ok(data, { summary: data.verified ? `${data.action} ${kind} announcement ${data.sys_id}: ${data.after.status}` : `${data.action} ${kind} announcement ${data.sys_id} did not read back as sent`,
    breadcrumbs: [{ action: 'show', cmd: buildRerunCommand(argv, { rerun: ['announcements', 'show', data.sys_id] }), description: 'Show it' }] });
  if (!data.verified) process.exitCode = 1;
}

const kindCommand = (kind, wrap) => ({ command: kind, describe: `Create, update or expire a ${KINDS[kind].what}`,
  builder: y => y.strict()
    .command({ command: 'create', describe: `Create a ${kind} announcement (preview unless --yes)`,
      builder: p => (kind === 'portal' ? portalOptions : bannerOptions)(p.strict(), 'create').option('yes', { type: 'boolean', default: false, describe: 'Create it; without --yes, preview only' })
        .epilogue([TIMES, KINDS[kind].guard, 'Every flag is checked and every name resolved before anything is written; a refusal writes nothing. The record and its mappings are read back, and the command exits 1 when they differ from what was sent.',
          kind === 'portal' ? 'Example: jsn announcements portal create --title "Outage tonight" --summary "Email is down 22:00-23:00" --end +6h --style Urgent --portals sp,esc --expect-scope global --expect-update-set "My set" --yes'
            : 'Example: jsn announcements banner create --title "Outage tonight" --end +6h --color critical --apps "Unified Navigation" --yes'].join('\n')),
      handler: wrap(async (argv, app) => { app.requireInstance(); finish(app, argv, await writeAnnouncement(app.sdk, kind, 'create', { input: inputOf(argv), yes: argv.yes === true }), kind); }) })
    .command({ command: 'update <announcement>', describe: `Change a ${kind} announcement's text, window, style, audience or ${kind === 'portal' ? 'portals' : 'UX apps'} (preview unless --yes)`,
      builder: p => (kind === 'portal' ? portalOptions : bannerOptions)(p.strict().positional('announcement', { type: 'string', describe: 'Its sys_id' }), 'update')
        .option('yes', { type: 'boolean', default: false, describe: 'Write it; without --yes, preview only' })
        .epilogue([TIMES, KINDS[kind].guard, `Only the flags given change; --${kind === 'portal' ? 'portals' : 'apps'} replaces the whole list. Refuses, writing nothing, when the result would break a platform rule (the start after the end${kind === 'banner' ? ', specified users with no role or group' : ''}) or nothing would change.`,
          `Example: jsn announcements ${kind} update <sys_id> --end +2h --summary "Back by 23:30"${kind === 'portal' ? ' --expect-scope global --expect-update-set "My set"' : ''} --yes`].join('\n')),
      handler: wrap(async (argv, app) => { app.requireInstance(); finish(app, argv, await writeAnnouncement(app.sdk, kind, 'update', { id: argv.announcement, input: inputOf(argv), yes: argv.yes === true }), kind); }) })
    .command({ command: 'expire <announcement>', describe: kind === 'portal' ? 'End a portal announcement now, or turn it off with --off (preview unless --yes)' : 'End a banner announcement now (preview unless --yes)',
      builder: p => {
        const sub = p.strict().positional('announcement', { type: 'string', describe: 'Its sys_id' });
        if (kind === 'portal') sub.option('off', { type: 'boolean', default: false, describe: 'Clear Active instead, keeping the dates' });
        return sub.option('yes', { type: 'boolean', default: false, describe: 'Write it; without --yes, preview only' })
          .epilogue([`Sets the end to now, as the platform's own fixes do; one that has not started yet has its start moved to now as well${kind === 'banner' ? ' (one second earlier, since a banner\'s end must be after its start)' : ''}. Refuses one that has already ended${kind === 'portal' ? ' or is off' : ''}.`, KINDS[kind].guard,
            `Example: jsn announcements ${kind} expire <sys_id>${kind === 'portal' ? ' --expect-scope global --expect-update-set "My set"' : ''} --yes`].join('\n'));
      },
      handler: wrap(async (argv, app) => { app.requireInstance(); finish(app, argv, await expireAnnouncement(app.sdk, kind, argv.announcement, { off: argv.off === true, yes: argv.yes === true }), kind); }) })
    .demandCommand(1, 'Specify an action: create, update or expire') });

export function announcementsCmd(wrap) {
  return {
    ...deferredFamilyDefinition('announcements'),
    handler: wrap(async (argv, app) => app.ok({ subcommands: argv.subcommands || [], _formatted: formatCommandList({ title: 'Announcements', commands: argv.subcommands || [] }) },
      { summary: 'Service Portal and Next Experience banner announcements', breadcrumbs: [{ action: 'list', cmd: 'jsn announcements list', description: 'List both kinds' }] })),
    builder: y => y
      .epilogue('Two kinds: portal is a Service Portal announcement (announcement), shown in portals by its type and portal list; banner is a Next Experience banner announcement (sys_ux_banner_announcement), shown in the UX apps its banner config mapping names. Reads cover both; writes name the kind.')
      .command({ command: 'list', describe: 'List announcements of both kinds with whether each is live now, where it shows and to whom',
        builder: p => p.strict()
          .option('type', { type: 'string', choices: ['portal', 'banner', 'all'], default: 'all', describe: 'Which kind' })
          .option('live', { type: 'boolean', default: false, describe: 'Only those showing now' })
          .option('limit', { type: 'number', default: 50, describe: `Most recent rows per kind (1-${LIST_LIMIT})` })
          .epilogue('Status: live, scheduled (not started), expired (ended) or off (portal Active cleared). A live one that maps to nothing that shows it says so.\nExample: jsn announcements list --live'),
        handler: wrap(async (argv, app) => {
          app.requireInstance();
          const data = await listAnnouncements(app.sdk, { type: argv.type, live: argv.live === true, limit: argv.limit });
          app.ok(view(data, formatList(data)), { summary: `${data.count} announcement(s)${argv.live ? ' live now' : ''}` });
        }) })
      .command({ command: 'show <announcement>', describe: 'Show one announcement of either kind with its mappings and dismissal count',
        builder: p => p.strict().positional('announcement', { type: 'string', describe: 'Its sys_id' }),
        handler: wrap(async (argv, app) => {
          app.requireInstance();
          const data = await showAnnouncement(app.sdk, argv.announcement);
          app.ok(view(data, formatShow(data)), { summary: `${data.kind} announcement ${data.title}: ${data.status}`,
            breadcrumbs: [{ action: 'update', cmd: `jsn announcements ${data.kind} update ${data.sys_id}`, description: 'Change it' }] });
        }) })
      .command({ command: 'audit', describe: 'Find announcements active past their end, live or scheduled but shown nowhere, and live with no end',
        builder: p => p.strict().option('type', { type: 'string', choices: ['portal', 'banner', 'all'], default: 'all', describe: 'Which kind' })
          .epilogue(`Reads up to ${AUDIT_LIMIT} active portal announcements and ${AUDIT_LIMIT} banners. A portal announcement with no type, or a banner mapped to no active UX app, shows nowhere. Dismissals are not checked.\nExample: jsn announcements audit --type portal`),
        handler: wrap(async (argv, app) => {
          app.requireInstance();
          const data = await auditAnnouncements(app.sdk, { type: argv.type });
          app.ok(view(data, formatAudit(data)), { summary: `${data.findings.length} finding(s)${data.complete ? '' : ', not every announcement read'}` });
        }) })
      .command(kindCommand('portal', wrap))
      .command(kindCommand('banner', wrap)),
  };
}
