import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { detectCommandAudience, visibleCommandRegistry } from '../src/command-audience.js';

const execFileAsync = promisify(execFile);

const cli = path.resolve('bin/jsn.js');
const registry = { commands: [{ name: 'incidents' }, { name: 'eval' }] };
const profile = mode => ({ username: 'limited', instance_url: 'https://example.invalid', command_audience: { username: 'limited', instance_url: 'https://example.invalid', mode } });

test('detects inherited admin role, non-admin, malformed/unavailable and missing identity', async () => {
  let params;
  const sdk = { listStrict: async (table, query, options) => {
    assert.equal(table, 'sys_user_has_role'); params = query;
    assert.equal(options.touchLastSeen, false); return [{ sys_id: 'role' }];
  } };
  assert.equal((await detectCommandAudience(sdk, 'limited')).mode, 'admin');
  assert.equal(params.sysparm_query, 'user=javascript:gs.getUserID()^role.name=admin');
  assert.equal((await detectCommandAudience({ listStrict: async () => [] }, 'limited')).mode, 'basic');
  assert.equal((await detectCommandAudience({ listStrict: async () => { throw new Error('403'); } }, 'limited')).role_check, 'unavailable');
  assert.equal(await detectCommandAudience(sdk, ''), undefined);
});

test('audience is account scoped; legacy, admin, explicit instance and override keep full surface', () => {
  const config = { activeProfile: 'limited', profiles: { limited: profile('basic') } };
  assert.deepEqual(visibleCommandRegistry(registry, config).commands.map(c => c.name), ['incidents']);
  for (const options of [{ allCommands: true }, { instance: 'other' }]) assert.equal(visibleCommandRegistry(registry, config, options), registry);
  config.profiles.limited.username = 'other';
  assert.equal(visibleCommandRegistry(registry, config), registry);
  config.profiles.limited = profile('admin');
  assert.equal(visibleCommandRegistry(registry, config), registry);
  assert.equal(visibleCommandRegistry(registry, {}), registry);
});

test('selected profiles filter help, JSON and discover without removing explicit commands', async () => {
  const home = mkdtempSync(path.join(tmpdir(), 'jsn-audience-'));
  mkdirSync(path.join(home, 'servicenow'));
  writeFileSync(path.join(home, 'servicenow/config.json'), JSON.stringify({ default_profile: 'limited', profiles: {
    admin: { ...profile('admin'), instance_url: 'https://example.invalid' },
    limited: { ...profile('basic'), instance_url: 'https://example.invalid' },
    readonly: { ...profile('basic'), read_only: true },
  } }));
  const env = { ...process.env, XDG_CONFIG_HOME: home, JSN_NO_VERSION_CHECK: '1', JSN_NO_SKILL_CHECK: '1' };
  const run = async args => {
    const { stdout } = await execFileAsync(process.execPath, [cli, ...args], { cwd: home, encoding: 'utf8', env });
    return stdout;
  };
  const names = async args => JSON.parse(await run(args)).data.commands.map(command => command.name);
  try {
    await Promise.all([
      ...[[], ['--help']].map(async args => {
        const text = await run(['--profile', 'limited', ...args]);
        assert.match(text, /jsn incidents/); assert.doesNotMatch(text, /jsn eval\s/);
      }),
      run(['--profile', 'limited', '--all-commands', '--help']).then(text => assert.match(text, /^ {2}eval\s{2,}/m)),
      run(['help']).then(text => assert.doesNotMatch(text, /jsn eval\s/)),
      names(['--profile', 'limited', '--json']).then(list => assert(!list.includes('eval'))),
      names(['--profile', 'admin', '--json']).then(list => assert(list.includes('eval'))),
      names(['--profile', 'limited', '--all-commands', '--json']).then(list => assert(list.includes('eval'))),
      names(['--profile', 'limited', 'find', '--json']).then(list => assert(!list.includes('eval'))),
      names(['--profile', 'limited', 'find', '--all-commands', '--json']).then(list => assert(list.includes('eval'))),
      run(['--profile', 'limited', 'eval', '--help']).then(text => assert.match(text, /Execute background/)),
      // Self-update changes the local installation, not ServiceNow records. Its
      // canonical registration and update alias must be reachable for everyone.
      ...['limited', 'admin', 'readonly'].flatMap(name => [
        run(['--profile', name, 'upgrade', '--help']).then(text => assert.match(text, /Usage: jsn upgrade/)),
        run(['--profile', name, '--json']).then(out => {
          const entry = JSON.parse(out).data.commands.find(c => c.name === 'upgrade');
          assert.ok(entry.aliases.includes('update'));
        }),
        names(['--profile', name, 'find', 'update', '--json']).then(list => assert.ok(list.includes('upgrade'))),
        ...['upgrade', 'update'].map(command => run(['--profile', name, command, '--dry-run', '--json']).then(out => {
          const result = JSON.parse(out);
          assert.equal(result.data.dryRun, true);
          assert.match(result.data.installCmd, /^npm install -g @jacebenson\/jsn@/);
        })),
      ]),
    ]);
  } finally { rmSync(home, { recursive: true, force: true }); }
});
