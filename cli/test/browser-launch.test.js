import { it, mock, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

let readSession;
let ownedChild;
let closedGracefully;
let closeFails = false;
mock.module('../src/browser-auth.js', {
  namedExports: {
    readBrowserSession: (...args) => readSession(...args),
    closeLoginBrowser: async () => {
      if (closeFails) throw new Error('Close unavailable');
      closedGracefully = true; ownedChild.emit('close', 0);
    },
  },
});
const {
  launchBrowserSession, findBrowsers, chooseBrowser, browserCandidates,
  listBrowserProfiles, chooseBrowserProfile, isValidBrowserProfileName,
} = await import('../src/browser-launch.js');
const browser = { name: 'Chromium', executable: '/fixture/chromium' };
const instance = 'https://fixture.service-now.com';
const credentials = { auth_method: 'gck', access_token: 'fixture', cookies: 'sid=fixture', auth_source: 'gck' };
let directory;
let killed;
const roots = [];

function spawnFixture(_executable, args, options) {
  assert.equal(options.stdio, 'ignore');
  assert.equal(options.shell, false);
  assert.equal(options.windowsHide, true);
  assert.equal(_executable, browser.executable);
  assert.ok(args.includes('--remote-debugging-port=0'));
  assert.ok(args.includes('--remote-debugging-address=127.0.0.1'));
  assert.equal(args.at(-1), instance);
  directory = args.find(arg => arg.startsWith('--user-data-dir=')).split('=')[1];
  fs.writeFileSync(path.join(directory, 'DevToolsActivePort'), '12345\r\n/devtools/browser/fixture');
  killed = false;
  closedGracefully = false;
  const child = new EventEmitter();
  ownedChild = child;
  child.kill = () => { killed = true; queueMicrotask(() => child.emit('close', 0)); };
  return child;
}

afterEach(() => {
  closeFails = false;
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

it('finds installed browsers from executables without launching or reading profiles', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'jsn-browser-discovery-'));
  roots.push(root);
  const platform = process.platform === 'win32' ? 'win32' : 'linux';
  const suffix = platform === 'win32' ? '.exe' : '';
  for (const executable of ['chromium', 'google-chrome']) fs.writeFileSync(path.join(root, executable + suffix), '#!/bin/sh\nexit 0\n', { mode: 0o700 });
  const browsers = await findBrowsers({ platform, env: { PATH: root } });
  assert.deepEqual(browsers.map(browser => browser.value), ['chromium', 'chrome']);
  await assert.rejects(chooseBrowser({ browserName: 'firefox' }), /Firefox login is not supported/);
});

it('launches a fresh browser, waits for login, verifies, and cleans up only its own browser', async () => {
  let reads = 0;
  readSession = async (origin, { browserUrl }) => {
    assert.equal(origin, instance);
    assert.equal(browserUrl, 'http://127.0.0.1:12345');
    if (++reads === 1) throw Object.assign(new Error('Waiting for login'), { browserLoginPending: true });
    return credentials;
  };
  let verified = false;
  const result = await launchBrowserSession(instance, {
    browser, spawnBrowser: spawnFixture,
    verify: async creds => { verified = true; return { ...creds, username: 'limited' }; },
  });
  assert.equal(result.username, 'limited');
  assert.equal(verified, true);
  assert.equal(reads, 2);
  assert.equal(killed || closedGracefully, true);
  assert.equal(fs.existsSync(directory), false);
});

it('does not treat a guest session as completed login', async () => {
  let verifications = 0;
  readSession = async () => credentials;
  await launchBrowserSession(instance, {
    browser, spawnBrowser: spawnFixture,
    verify: async creds => {
      if (++verifications === 1) throw Object.assign(new Error('Guest session'), { browserLoginPending: true });
      return creds;
    },
  });
  assert.equal(verifications, 2);
  assert.equal(killed || closedGracefully, true);
});

it('reports a browser that cannot start, and fails account mismatches immediately and removes the temporary profile', async () => {
  await assert.rejects(launchBrowserSession(instance, {
    browser,
    spawnBrowser: () => { throw new Error('Executable could not start'); },
  }), /Executable could not start/);

  readSession = async () => credentials;
  await assert.rejects(launchBrowserSession(instance, {
    browser, spawnBrowser: spawnFixture,
    verify: async () => { throw new Error('Account mismatch'); },
  }), /Account mismatch/);
  assert.equal(killed || closedGracefully, true);
  assert.equal(fs.existsSync(directory), false);
});

it('times out with a useful verification reason and cleans up', async () => {
  readSession = async () => { throw Object.assign(new Error('Current-user API access unavailable'), { browserLoginPending: true }); };
  // The deadline is set before the temporary profile is created and the browser
  // is spawned, so it must leave room for that setup work. A 30ms budget was
  // consumed by setup on windows-2022 and the loop never ran, dropping the
  // verification reason from the error. See #443.
  await assert.rejects(launchBrowserSession(instance, { browser, spawnBrowser: spawnFixture, timeout: 500 }), /Timed out.*Current-user API access/);
  assert.equal(killed || closedGracefully, true);
  assert.equal(fs.existsSync(directory), false);
});

it('cancels login or account verification without returning credentials or retaining the temporary browser profile', async () => {
  const controller = new AbortController();
  readSession = async () => {
    controller.abort();
    throw Object.assign(new Error('Waiting'), { browserLoginPending: true });
  };
  await assert.rejects(launchBrowserSession(instance, { browser, spawnBrowser: spawnFixture, signal: controller.signal }), /cancelled/);
  assert.equal(killed || closedGracefully, true);
  assert.equal(fs.existsSync(directory), false);

  // Cancelled while the account is being verified.
  const verifying = new AbortController();
  readSession = async () => credentials;
  await assert.rejects(launchBrowserSession(instance, {
    browser, spawnBrowser: spawnFixture, signal: verifying.signal,
    verify: async creds => { verifying.abort(); return creds; },
  }), /cancelled/);
  // The same when the cancel also breaks the check's request.
  const interrupted = new AbortController();
  await assert.rejects(launchBrowserSession(instance, {
    browser, spawnBrowser: spawnFixture, signal: interrupted.signal,
    verify: async () => { interrupted.abort(); throw Object.assign(new Error('Network error'), { code: 'network_error' }); },
  }), /cancelled/);
  assert.equal(killed || closedGracefully, true);
  assert.equal(fs.existsSync(directory), false);
});

it('generates Windows paths with semicolon PATH, mixed-case env, and spaces', () => {
  const env = {
    Path: 'C:\\Tools;"D:\\Browser Tools"',
    ProgramW6432: 'C:\\Program Files',
    ProgramFiles: 'C:\\Program Files (x86)',
    'ProgramFiles(x86)': 'C:\\Program Files (x86)',
    LOCALAPPDATA: 'C:\\Users\\Test User\\AppData\\Local',
  };
  const candidates = browserCandidates({ platform: 'win32', env });
  const chrome = candidates.find(browser => browser.value === 'chrome').candidates;
  assert.ok(chrome.includes('C:\\Tools\\chrome.exe'));
  assert.ok(chrome.includes('D:\\Browser Tools\\chrome.exe'));
  assert.ok(chrome.includes('C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'));
  assert.ok(chrome.includes('C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe'));
  assert.ok(chrome.includes('C:\\Users\\Test User\\AppData\\Local\\Google\\Chrome\\Application\\chrome.exe'));
  assert.equal(chrome.filter(p => p.includes('Program Files (x86)')).length, 1);
  const edge = candidates.find(browser => browser.value === 'edge').candidates;
  assert.ok(edge.includes('C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe'));
});

it('requests graceful browser shutdown before forcing process termination', async () => {
  readSession = async () => credentials;
  await launchBrowserSession(instance, { browser, spawnBrowser: spawnFixture });
  assert.equal(closedGracefully, true);
  assert.equal(killed, false);
  assert.equal(fs.existsSync(directory), false);
});

it('passes an executable path with spaces directly, without shell quotes', async () => {
  readSession = async () => credentials;
  const executable = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
  await launchBrowserSession(instance, {
    browser: { ...browser, executable },
    spawnBrowser: (command, args, options) => {
      assert.equal(command, executable);
      assert.equal(options.shell, false);
      assert.equal(options.windowsVerbatimArguments, undefined);
      assert.ok(args.some(arg => arg.startsWith('--user-data-dir=') && !arg.includes('"')));
      return spawnFixture(browser.executable, args, options);
    },
  });
});

it('lists only valid JSN-managed browser profile directories', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'jsn-browser-profiles-'));
  roots.push(root);
  assert.deepEqual(await listBrowserProfiles({ profilesDir: path.join(root, 'missing') }), []);
  fs.mkdirSync(path.join(root, 'work'));
  fs.mkdirSync(path.join(root, 'client-a'));
  fs.mkdirSync(path.join(root, '.hidden'));
  fs.writeFileSync(path.join(root, 'not-a-dir'), 'x');
  assert.deepEqual(await listBrowserProfiles({ profilesDir: root }), ['client-a', 'work']);
  assert.equal(isValidBrowserProfileName('work_1.dev-ok'), true);
  assert.equal(isValidBrowserProfileName('../escape'), false);
  assert.equal(isValidBrowserProfileName('.hidden'), false);
});

it('chooses an existing, new, or temporary JSN browser profile', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'jsn-browser-profile-pick-'));
  roots.push(root);

  // Non-interactive always uses a temporary profile.
  assert.equal(await chooseBrowserProfile({ interactive: false, profilesDir: root }), null);

  // First interactive login with no saved profiles auto-selects a persistent profile without prompting.
  const first = await chooseBrowserProfile({
    interactive: true,
    defaultName: 'dev12345',
    profilesDir: root,
    selectPrompt: async () => { throw new Error('should not prompt when no profiles exist'); },
    inputPrompt: async () => { throw new Error('should not prompt for name'); },
  });
  assert.deepEqual(first, { name: 'dev12345', directory: path.join(root, 'dev12345'), persistent: true });

  fs.mkdirSync(path.join(root, 'work'));

  // Picking an existing profile returns its directory.
  const existing = await chooseBrowserProfile({
    interactive: true,
    profilesDir: root,
    selectPrompt: async ({ choices }) => {
      assert.deepEqual(choices.map(c => c.value.kind), ['existing', 'create', 'temporary']);
      return choices[0].value;
    },
    inputPrompt: async () => { throw new Error('should not prompt for name'); },
  });
  assert.deepEqual(existing, { name: 'work', directory: path.join(root, 'work'), persistent: true });

  // Creating a new profile prompts for a name.
  const created = await chooseBrowserProfile({
    interactive: true,
    profilesDir: root,
    selectPrompt: async () => ({ kind: 'create' }),
    inputPrompt: async () => 'client-b',
  });
  assert.deepEqual(created, { name: 'client-b', directory: path.join(root, 'client-b'), persistent: true });

  // Picking temporary returns null.
  const temp = await chooseBrowserProfile({
    interactive: true,
    profilesDir: root,
    selectPrompt: async () => ({ kind: 'temporary' }),
    inputPrompt: async () => { throw new Error('should not prompt for name'); },
  });
  assert.equal(temp, null);

  // Invalid created name is rejected.
  await assert.rejects(chooseBrowserProfile({
    interactive: true,
    profilesDir: root,
    selectPrompt: async () => ({ kind: 'create' }),
    inputPrompt: async () => '../bad',
  }), /Invalid browser profile name/);
});

it('reuses and preserves a persistent browser profile directory across logins', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'jsn-persistent-profile-'));
  roots.push(root);
  const profileDir = path.join(root, 'work');
  fs.mkdirSync(profileDir, { mode: 0o700 });
  fs.writeFileSync(path.join(profileDir, 'Cookies'), 'saved-idp-session');
  fs.writeFileSync(path.join(profileDir, 'DevToolsActivePort'), '99999\n/stale');

  let progressMessage = '';
  readSession = async (_origin, { browserUrl }) => {
    assert.equal(browserUrl, 'http://127.0.0.1:12345');
    return credentials;
  };
  await launchBrowserSession(instance, {
    browser,
    profileDir,
    profileName: 'work',
    onProgress: message => { progressMessage = message; },
    spawnBrowser: (executable, args, options) => {
      // Stale DevToolsActivePort must be cleared before launching the browser.
      assert.equal(fs.existsSync(path.join(profileDir, 'DevToolsActivePort')), false);
      assert.ok(args.includes(`--user-data-dir=${profileDir}`));
      return spawnFixture(executable, args, options);
    },
  });

  assert.match(progressMessage, /Chromium \(work\)/);
  assert.equal(fs.existsSync(profileDir), true);
  assert.equal(fs.readFileSync(path.join(profileDir, 'Cookies'), 'utf8'), 'saved-idp-session');
  assert.equal(fs.existsSync(path.join(profileDir, 'DevToolsActivePort')), false);
});
