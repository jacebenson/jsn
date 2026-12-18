import { deferredFamilyDefinition } from '../command-families.js';
import { confirmWrite } from '../helpers.js';
import { listElevation, setElevation } from '../elevation.js';

const SESSION_NOTES = {
  kept: 'Every jsn command on this profile shares this session, for up to ten minutes after sign-in or the last enable.',
  browser: 'This is the captured browser session, so the browser and every jsn command on this profile share it.',
  per_command: 'This profile\'s session ends with each command, so a role cannot stay elevated.',
};

function report(app, value, summary) {
  const data = { ...value, context: { instance_url: app.getEffectiveInstance() } };
  const width = Math.max(0, ...data.roles.map(role => role.name.length));
  const lines = data.roles.map(role => `${role.name.padEnd(width)}  ${role.elevated ? 'on' : 'off'}`);
  if (!lines.length) lines.push('No role is available to elevate to.');
  lines.push('', data.kept_until ? `Every jsn command on this profile is elevated until ${data.kept_until}, or jsn elevate disable.` : SESSION_NOTES[data.session]);
  if (data.new_session) lines.push('This command signed in a new session; one elevated before it stays elevated on the instance until its idle timeout.');
  Object.defineProperty(data, '_formatted', { value: lines.join('\n'), enumerable: false });
  app.ok(data, { summary });
}

export function elevateCmd(wrap) {
  return {
    ...deferredFamilyDefinition('elevate'),
    builder: yargs => yargs
      .command({
        command: 'list',
        aliases: ['ls'],
        describe: 'List the roles this user can elevate to, and which are on in this profile\'s session',
        builder: y => y.strict(),
        handler: wrap(async (argv, app) => {
          app.requireInstance();
          const data = await listElevation(app.sdk);
          report(app, data, `${data.roles.filter(role => role.elevated).length} of ${data.roles.length} available role(s) elevated`);
        }),
      })
      .command({
        command: 'enable <roles..>',
        describe: 'Elevate this profile\'s session to one or more roles',
        builder: y => y
          .strict()
          .positional('roles', { type: 'string', describe: 'Role names from jsn elevate list, such as security_admin' })
          .option('yes', { type: 'boolean', default: false, describe: 'Elevate without asking, once the person whose session it is has approved' })
          .epilogue([
            'Elevates the UI session jsn keeps for this profile, with the same form as Elevate role in the user menu, then reads the session back.',
            'Every later command on the profile is elevated, in any terminal, until the kept session lapses (ten minutes) or jsn elevate disable.',
            'A new sign-in, a token refresh or an --impersonate run ends it sooner.',
            'A profile whose session ends with each command is refused: environment credentials, supplied tokens, Bitwarden, an MFA sign-in or JSN_NO_SESSION_CACHE=1.',
            'A browser-session (gck) profile elevates the browser\'s own session.',
            'Elevation does not skip any jsn write guard.',
            'To hold a role for one command only, add --elevate <role> to that command instead.',
            'Examples:',
            '  jsn elevate enable security_admin',
            '  jsn elevate enable security_admin --yes --json',
          ].join('\n')),
        handler: wrap(async (argv, app) => {
          app.requireInstance();
          const data = await setElevation(app.sdk, {
            enable: argv.roles,
            confirm: names => confirmWrite(argv, app, `Elevate this profile's session on ${app.getEffectiveInstance()} to ${names.join(', ')}, for every jsn command on it?`),
          });
          report(app, data, data.changed.length ? `Elevated to ${data.changed.join(', ')}` : 'Already elevated; nothing sent');
        }),
      })
      .command({
        command: 'disable [roles..]',
        describe: 'Turn elevated roles off in this profile\'s session; every one when none is named',
        builder: y => y
          .strict()
          .positional('roles', { type: 'string', describe: 'Role names to turn off (default: every elevated role)' })
          .epilogue(['Examples:', '  jsn elevate disable', '  jsn elevate disable security_admin'].join('\n')),
        handler: wrap(async (argv, app) => {
          app.requireInstance();
          const data = await setElevation(app.sdk, { disable: argv.roles || [] });
          report(app, data, data.changed.length ? `Turned off ${data.changed.join(', ')}` : 'Nothing is elevated in this session; nothing sent');
        }),
      })
      .epilogue([
        'For one command only, add --elevate <role> to it. The role is turned off when that command ends, even if it fails; one already on stays on.',
        'It asks first; --elevate-yes skips the prompt once your user has approved.',
        'Example:',
        '  jsn acls create --data <json> --expect-scope global --expect-update-set <set> --elevate security_admin',
      ].join('\n')),
  };
}
