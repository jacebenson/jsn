// The suite runner owns its environment (#1070).
//
// A test result must not depend on the machine it ran on: the developer's profiles,
// cache, data and credentials are all outside the run. These tests pin the runner's
// contract, not one fixture's convention, so a future test that forgets to override
// HOME/XDG still cannot read a personal config.

import { test } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { suiteEnv } from '../scripts/test.mjs';

const cliRoot = fileURLToPath(new URL('../', import.meta.url));
const binary = path.join(cliRoot, 'bin', 'jsn.js');

function taskDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsn-isolation-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// A personal setup a developer could plausibly have: a config that cannot be parsed
// and a shell that exported a token and an instance.
function personalSetup(t) {
  const personal = taskDir(t);
  const configDir = path.join(personal, '.config', 'servicenow');
  fs.mkdirSync(configDir, { recursive: true });
  fs.writeFileSync(path.join(configDir, 'config.json'), '{"profiles": [ this is not json');
  return {
    home: personal,
    base: {
      PATH: process.env.PATH,
      HOME: personal,
      USERPROFILE: personal,
      XDG_CONFIG_HOME: path.join(personal, '.config'),
      XDG_CACHE_HOME: path.join(personal, '.cache'),
      SERVICENOW_OAUTH_TOKEN: 'personal-token',
      SERVICENOW_INSTANCE_URL: 'https://personal.example.com',
      SN_USERNAME: 'personal-user',
      SN_PASSWORD: 'personal-password',
      JSN_PROFILE: 'personal-profile',
    },
  };
}

test('the suite environment points every personal location at a task-owned home', t => {
  const personal = personalSetup(t);
  const home = taskDir(t);
  const env = suiteEnv({ base: personal.base, home });

  assert.equal(env.HOME, home);
  assert.equal(env.USERPROFILE, home, 'Windows resolves os.homedir() from USERPROFILE');
  assert.equal(env.XDG_CONFIG_HOME, path.join(home, '.config'));
  assert.equal(env.XDG_CACHE_HOME, path.join(home, '.cache'));
  assert.equal(env.JSN_DATA_HOME, path.join(home, '.jsn'));
  for (const value of [env.HOME, env.XDG_CONFIG_HOME, env.XDG_CACHE_HOME, env.JSN_DATA_HOME]) {
    assert.equal(value.startsWith(personal.home), false, `the personal home is not inherited (${value})`);
  }
});

test('credentials, session and instance in the shell are not inherited', t => {
  const personal = personalSetup(t);
  const env = suiteEnv({ base: personal.base, home: taskDir(t) });
  for (const name of ['SERVICENOW_OAUTH_TOKEN', 'SERVICENOW_INSTANCE_URL', 'SN_USERNAME', 'SN_PASSWORD', 'JSN_PROFILE']) {
    assert.equal(name in env, false, `${name} must not reach a test child`);
  }
  assert.equal(env.PATH, process.env.PATH, 'the ordinary environment is preserved');
});

test('a canary malformed personal config does not affect an unrelated help run', t => {
  const personal = personalSetup(t);
  const env = suiteEnv({ base: personal.base, home: taskDir(t) });
  const run = spawnSync(process.execPath, [binary, '--help'], { encoding: 'utf8', env, timeout: 60_000 });

  assert.equal(run.status, 0, `${run.stderr}${run.stdout}`);
  // The broken file still exists where the developer left it, untouched.
  assert.match(fs.readFileSync(path.join(personal.home, '.config', 'servicenow', 'config.json'), 'utf8'), /not json/);
});

test('a command that reads configuration does not read the malformed personal one', t => {
  const personal = personalSetup(t);
  const home = taskDir(t);
  fs.mkdirSync(path.join(home, '.config'), { recursive: true });
  const env = suiteEnv({ base: personal.base, home });
  const run = spawnSync(process.execPath, [binary, 'auth', 'status', '--json'], { encoding: 'utf8', env, timeout: 60_000 });

  assert.equal(/Cannot use config file/.test(`${run.stdout}${run.stderr}`), false,
    `the personal config was never opened: ${run.stdout}${run.stderr}`);
  assert.equal(run.status, 0, `${run.stderr}${run.stdout}`);
});

test('a test that exercises an injected home or config still overrides the default', t => {
  const injected = taskDir(t);
  const env = suiteEnv({ overrides: { HOME: injected, XDG_CONFIG_HOME: injected, JSN_DATA_HOME: injected } });

  assert.equal(env.HOME, injected);
  assert.equal(env.XDG_CONFIG_HOME, injected);
  assert.equal(env.JSN_DATA_HOME, injected);
});

test('an injected credential survives, so authentication tests keep their seam', () => {
  const env = suiteEnv({ overrides: { SERVICENOW_OAUTH_TOKEN: 'injected' } });
  assert.equal(env.SERVICENOW_OAUTH_TOKEN, 'injected');
});
