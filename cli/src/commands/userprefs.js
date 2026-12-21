import process from 'node:process';
import { buildRerunCommand } from '../helpers.js';
import { deferredFamilyDefinition } from '../command-families.js';
import { SESSION, TYPES, copyPrefs, formatCopy, formatGet, formatList, formatReset, formatSet, formatShow, formatUnset, getPref, listPrefs, resetPrefs, setPref, showPref, unsetPref } from '../user-preferences.js';

// ServiceNow's sys_user_preference rows. jsn's own workflow settings are `jsn preferences`, stored locally.
const formatted = (data, format) => Object.defineProperty(data, '_formatted', { value: format(data), enumerable: false });
const yes = y => y.option('yes', { type: 'boolean', default: false, describe: 'Write it; without --yes, preview only' });
const user = (y, describe = 'User name or sys_id') => y.option('user', { alias: 'u', type: 'string', demandOption: true, describe });
const prefix = y => y.option('name', { type: 'string', describe: 'Only preferences whose name starts with this' });
const limit = (y, value) => y.option('limit', { alias: 'l', type: 'number', default: value, describe: 'Max rows (1-1000)' });
// The type goes in the rerun whenever the write sets it, so the confirmed run writes what the preview showed.
const typed = d => d.action === 'create' || d.after.type !== d.before?.type ? ['--type', d.after.type] : [];
const done = (data, app, summary) => { app.ok(data, { summary }); if (data.verified === false) process.exitCode = 1; };

export function userPrefsCmd(wrap) {
  const readCommand = ({ run, format, summary, ...spec }) => ({ ...spec, handler: wrap(async (argv, app) => {
    app.requireInstance();
    const data = formatted(await run(app.sdk, argv), format);
    app.ok(data, { summary: summary(data) });
  }) });
  const writeCommand = ({ run, format, summary, rerun, ...spec }) => ({ ...spec, handler: wrap(async (argv, app) => {
    app.requireInstance();
    const data = await run(app.sdk, argv);
    const tokens = data.dry_run && rerun(data, argv);
    if (tokens) data.rerun = buildRerunCommand(argv, { rerun: tokens });
    if (data.target === 'default' && app.sdk.mutationContext?.update_set) data.update_set = { sys_id: app.sdk.mutationContext.update_set.sys_id, name: app.sdk.mutationContext.update_set.name };
    formatted(data, format);
    done(data, app, summary(data));
  }) });
  return {
    ...deferredFamilyDefinition('userprefs'),
    builder: yargs => yargs
      .command(readCommand({ command: 'list <user>', aliases: ['ls'], describe: 'List a user\'s own preferences, each with its default',
        builder: y => limit(prefix(y.strict().positional('user', { type: 'string', describe: 'User name or sys_id' })), 100)
          .epilogue('Reads the user\'s sys_user_preference rows (ordered by name) and the default for each name: the row with an empty user. Keys the user never changed use the default and have no row, so they are not listed.\nExample: jsn userprefs list abel.tuter --name rowcount'),
        run: (sdk, argv) => listPrefs(sdk, { user: argv.user, name: argv.name, limit: argv.limit }), format: formatList,
        summary: d => `${d.count} preference(s) for ${d.user.user_name}` }))
      .command(readCommand({ command: 'show <name>', describe: 'Show one preference: its default and the users who have their own value',
        builder: y => limit(y.strict().positional('name', { type: 'string', describe: 'Preference name, such as rowcount' }), 20)
          .epilogue('The default is the row with an empty user; the platform gives it to every user without a row of their own. More than one default is a fault the docs warn against, and show names it.\nExample: jsn userprefs show rowcount'),
        run: (sdk, argv) => showPref(sdk, { name: argv.name, limit: argv.limit }), format: formatShow,
        summary: d => `${d.name}: ${d.defaults.length ? 'a default' : 'no default'}, ${d.users.length}${d.pagination.has_more ? '+' : ''} user value(s)` }))
      .command(readCommand({ command: 'get <name>', describe: 'The value a user gets for a preference: their own row, else the default',
        builder: y => user(y.strict().positional('name', { type: 'string', describe: 'Preference name' })).epilogue(`Reads the user's row and the default and says which one applies, as gs.getUser().getPreference() resolves it. ${SESSION}\nExample: jsn userprefs get rowcount --user abel.tuter`),
        run: (sdk, argv) => getPref(sdk, { name: argv.name, user: argv.user }), format: formatGet,
        summary: d => `${d.name} = ${d.value ?? '(none)'} for ${d.user.user_name} (${d.source})` }))
      .command(writeCommand({ command: 'set <name> <value>', describe: 'Set a user\'s own value for a preference (preview unless --yes)',
        builder: y => yes(user(y.strict().positional('name', { type: 'string', describe: 'Preference name' }).positional('value', { type: 'string', describe: 'The value; "" for empty' }))
          .option('type', { type: 'string', choices: TYPES, describe: 'Value type for a new row (default: the default row\'s type, else string)' }))
          .epilogue(`Creates the user's row (System=false) or changes its value, then reads it back and exits 1 when it does not match. A user's row is not captured in update sets. Refuses, writing nothing, an unknown user, a value that does not fit the type, and the update set and scope selections (use jsn updatesets set and jsn scopes set). ${SESSION}\nExample: jsn userprefs set rowcount 50 --user abel.tuter --yes`),
        run: (sdk, argv) => setPref(sdk, { name: argv.name, value: argv.value, user: argv.user, type: argv.type, yes: argv.yes === true }), format: formatSet,
        rerun: d => d.action === 'none' ? null : ['userprefs', 'set', d.name, d.after.value, '--user', d.user.user_name, ...typed(d), '--yes'],
        summary: d => d.action === 'none' ? `${d.name} is already that value for ${d.user.user_name}` : d.dry_run ? `Preview: would ${d.action} ${d.name} for ${d.user.user_name}; nothing written` : d.verified ? `${d.name} set for ${d.user.user_name}` : `${d.name} did not read back as sent` }))
      .command(writeCommand({ command: 'set-default <name> <value>', describe: 'Set the default every user without their own value gets (preview unless --yes)',
        builder: y => yes(y.strict().positional('name', { type: 'string', describe: 'Preference name' }).positional('value', { type: 'string', describe: 'The value; "" for empty' })
          .option('type', { type: 'string', choices: TYPES, describe: 'Value type for a new default (default: string)' }))
          .epilogue(`Changes the row with an empty user, or creates one with System=true. That changes the value for every user without a row of their own, and the preview counts those who have one. A default is captured in the current update set, so it needs an intended scope and update set like any customization. ${SESSION}\nExample: jsn userprefs set-default rowcount 50 --expect-scope global --expect-update-set "My set" --yes`),
        run: (sdk, argv) => setPref(sdk, { name: argv.name, value: argv.value, type: argv.type, yes: argv.yes === true }), format: formatSet,
        rerun: (d, argv) => d.action === 'none' ? null : ['userprefs', 'set-default', d.name, d.after.value, ...typed(d),
          ...[['--expect-scope', argv.expectScope], ['--expect-update-set', argv.expectUpdateSet]].filter(([, v]) => v).flat(), '--yes'],
        summary: d => d.action === 'none' ? `${d.name}'s default is already that value` : d.dry_run ? `Preview: would ${d.action} the default for ${d.name}, which ${d.users_with_own_row} user(s) override; nothing written` : d.verified ? `${d.name}'s default set` : `${d.name}'s default did not read back as sent` }))
      .command(writeCommand({ command: 'unset <name>', describe: 'Delete a user\'s own value so the default applies (preview unless --yes)',
        builder: y => yes(user(y.strict().positional('name', { type: 'string', describe: 'Preference name' })))
          .epilogue(`Deletes the user's row, then reads it back and exits 1 if it is still there. The default is never touched. ${SESSION}\nExample: jsn userprefs unset rowcount --user abel.tuter --yes`),
        run: (sdk, argv) => unsetPref(sdk, { name: argv.name, user: argv.user, yes: argv.yes === true }), format: formatUnset,
        rerun: d => d.before ? ['userprefs', 'unset', d.name, '--user', d.user.user_name, '--yes'] : null,
        summary: d => !d.before ? `${d.user.user_name} has no own ${d.name}` : d.dry_run ? `Preview: would delete ${d.user.user_name}'s ${d.name}; nothing written` : d.verified ? `Deleted ${d.user.user_name}'s ${d.name}` : `${d.user.user_name}'s ${d.name} is still there` }))
      .command(writeCommand({ command: 'copy', describe: 'Copy one user\'s own preferences to another user (preview unless --yes)',
        builder: y => yes(prefix(y.strict().option('from', { type: 'string', demandOption: true, describe: 'User to copy from (name or sys_id)' })
          .option('to', { type: 'string', demandOption: true, describe: 'User to copy to (name or sys_id)' })))
          .epilogue(`Creates or changes the --to user's rows to match each of the --from user's rows (up to 1000), skipping rows already the same and the update set and scope selections. Rows the --to user has that --from lacks stay. Reads the rows back and exits 1 unless every one matches. ${SESSION}\nExample: jsn userprefs copy --from abel.tuter --to beth.anglin --name rowcount --yes`),
        run: (sdk, argv) => copyPrefs(sdk, { from: argv.from, to: argv.to, name: argv.name, yes: argv.yes === true }), format: formatCopy,
        rerun: d => d.copy.length ? ['userprefs', 'copy', '--from', d.from.user_name, '--to', d.to.user_name, ...(d.name_prefix ? ['--name', d.name_prefix] : []), '--yes'] : null,
        summary: d => d.dry_run ? `Preview: would copy ${d.copy.length} preference(s) to ${d.to.user_name}; nothing written` : d.verified ? `Copied ${d.copy.length} preference(s) to ${d.to.user_name}` : `Copy to ${d.to.user_name} is incomplete` }))
      .command(writeCommand({ command: 'reset <user>', describe: 'Delete a user\'s own preferences so every one falls back to its default (preview unless --yes)',
        builder: y => yes(prefix(y.strict().positional('user', { type: 'string', describe: 'User name or sys_id' }))
          .option('expect-count', { type: 'number', describe: 'Required with --yes: the number of rows the preview listed' }))
          .epilogue(`Deletes the user's rows (up to 1000) except the update set and scope selections, only when their count equals --expect-count; then reads them back and exits 1 if any is still there. ${SESSION}\nExample: jsn userprefs reset abel.tuter --name list_ --expect-count 3 --yes`),
        run: (sdk, argv) => resetPrefs(sdk, { user: argv.user, name: argv.name, yes: argv.yes === true, expectCount: argv.expectCount }), format: formatReset,
        rerun: d => d.remove.length ? ['userprefs', 'reset', d.user.user_name, ...(d.name_prefix ? ['--name', d.name_prefix] : []), '--expect-count', String(d.remove.length), '--yes'] : null,
        summary: d => d.dry_run ? `Preview: would delete ${d.remove.length} of ${d.user.user_name}'s preferences; nothing written` : d.verified ? `Reset ${d.remove.length} of ${d.user.user_name}'s preferences` : `Reset of ${d.user.user_name} is incomplete` })),
  };
}
