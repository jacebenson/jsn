import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { readBrowserSession, closeLoginBrowser } from './browser-auth.js';
import { globalConfigDir, normalizeInstanceURL } from './config.js';
import { errAuth, errUsage } from './errors.js';

const BROWSER_PROFILE_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;

const BROWSERS = [
  { name: 'Chromium', value: 'chromium', binaries: ['chromium', 'chromium-browser'] },
  { name: 'Google Chrome', value: 'chrome', binaries: ['google-chrome', 'google-chrome-stable', 'chrome'] },
  { name: 'Microsoft Edge', value: 'edge', binaries: ['microsoft-edge', 'microsoft-edge-stable', 'msedge'] },
];

export function browserCandidates({ platform = process.platform, env = process.env, home = os.homedir() } = {}) {
  const paths = platform === 'win32' ? path.win32 : path.posix;
  const environment = name => platform === 'win32'
    ? Object.entries(env).find(([key]) => key.toLowerCase() === name.toLowerCase())?.[1]
    : env[name];
  return BROWSERS.map(browser => {
    const candidates = [];
    for (const entry of (environment('PATH') || '').split(platform === 'win32' ? ';' : ':').filter(Boolean)) {
      const dir = platform === 'win32' ? entry.replace(/^"(.*)"$/, '$1') : entry;
      for (const binary of browser.binaries) candidates.push(paths.join(dir, binary + (platform === 'win32' ? '.exe' : '')));
    }
    if (platform === 'darwin') {
      const app = { chromium: 'Chromium.app/Contents/MacOS/Chromium', chrome: 'Google Chrome.app/Contents/MacOS/Google Chrome', edge: 'Microsoft Edge.app/Contents/MacOS/Microsoft Edge' }[browser.value];
      candidates.push(paths.join('/Applications', app), paths.join(home, 'Applications', app));
    }
    if (platform === 'win32') {
      const app = { chromium: 'Chromium/Application/chrome.exe', chrome: 'Google/Chrome/Application/chrome.exe', edge: 'Microsoft/Edge/Application/msedge.exe' }[browser.value];
      for (const dir of ['ProgramW6432', 'ProgramFiles', 'ProgramFiles(x86)', 'LocalAppData'].map(environment).filter(Boolean)) candidates.push(paths.join(dir, app));
    }
    return { ...browser, candidates: [...new Set(candidates)] };
  });
}

export async function findBrowsers(options = {}) {
  const found = [];
  for (const browser of browserCandidates(options)) {
    for (const executable of browser.candidates) {
      try {
        await fs.access(executable, fs.constants.X_OK);
        if (!(await fs.stat(executable)).isFile()) continue;
        found.push({ name: browser.name, value: browser.value, executable });
        break;
      } catch { /* Try another installation location. */ }
    }
  }
  return found;
}

export async function chooseBrowser({ browserName, interactive = false } = {}) {
  if (browserName && !BROWSERS.some(browser => browser.value === browserName)) {
    throw errUsage('Choose chromium, chrome, or edge with --browser-name. Firefox login is not supported yet.');
  }
  const browsers = await findBrowsers();
  if (browserName) {
    const browser = browsers.find(browser => browser.value === browserName);
    if (!browser) throw errUsage(`The selected browser (${browserName}) was not found. Install it or choose another browser.`);
    return browser;
  }
  if (!browsers.length) throw errUsage('No supported browser found. Install Chrome/Chromium or Edge, or use --gck to paste a browser request. Firefox login is not supported yet.');
  if (!interactive || browsers.length === 1) return browsers[0];
  const { select } = await import('./prompts.js');
  const selected = await select({ message: 'Log in using which browser?', choices: browsers });
  return browsers.find(browser => browser.value === selected);
}

export function browserProfilesDir({ configDir = globalConfigDir() } = {}) {
  return path.join(configDir, 'browser-profiles');
}

export function isValidBrowserProfileName(name) {
  return typeof name === 'string' && BROWSER_PROFILE_NAME_RE.test(name);
}

export async function listBrowserProfiles({ profilesDir = browserProfilesDir() } = {}) {
  let entries;
  try {
    entries = await fs.readdir(profilesDir, { withFileTypes: true });
  } catch (error) {
    if (error?.code === 'ENOENT') return [];
    throw error;
  }
  return entries
    .filter(entry => entry.isDirectory() && isValidBrowserProfileName(entry.name))
    .map(entry => entry.name)
    .sort((a, b) => a.localeCompare(b));
}

export async function chooseBrowserProfile({
  interactive = false,
  defaultName = 'default',
  profilesDir = browserProfilesDir(),
  selectPrompt,
  inputPrompt,
} = {}) {
  if (!interactive) return null;
  const existing = await listBrowserProfiles({ profilesDir });
  if (!existing.length) {
    const name = isValidBrowserProfileName(defaultName) ? defaultName : 'default';
    return { name, directory: path.join(profilesDir, name), persistent: true };
  }
  const prompts = (!selectPrompt || !inputPrompt) ? await import('./prompts.js') : null;
  const pick = selectPrompt || prompts.select;
  const ask = inputPrompt || prompts.input;
  const choices = [
    ...existing.map(name => ({ name, value: { kind: 'existing', name } })),
    { name: 'Create a new persistent profile', value: { kind: 'create' } },
    { name: 'Fresh (temporary) — do not save browser session', value: { kind: 'temporary' } },
  ];
  const selected = await pick({ message: 'Which browser profile?', choices });
  if (!selected || selected.kind === 'temporary') return null;
  let name = selected.name;
  if (selected.kind === 'create') {
    const raw = await ask({
      message: 'Browser profile name:',
      validate: value => {
        const trimmed = (value || '').trim();
        if (!trimmed) return 'Enter a profile name.';
        if (!isValidBrowserProfileName(trimmed)) return 'Use letters, numbers, dots, hyphens, or underscores (max 64 characters).';
        return true;
      },
    });
    name = (raw || '').trim();
    if (!isValidBrowserProfileName(name)) {
      throw errUsage('Invalid browser profile name. Use letters, numbers, dots, hyphens, or underscores.');
    }
  }
  const directory = path.join(profilesDir, name);
  return { name, directory, persistent: true };
}

// Each login gets either a fresh temporary browser profile or a JSN-managed
// persistent browser profile, with an OS-assigned debugging port.
// The user's regular browser profile is never touched.
export async function launchBrowserSession(instance, {
  browser, verify = async credentials => credentials, timeout = 300000,
  onProgress = () => {}, spawnBrowser = spawn, signal,
  profileDir, profileName,
} = {}) {
  if (!browser?.executable) throw errUsage('Select an installed browser before login.');
  const origin = normalizeInstanceURL(instance);
  const persistent = Boolean(profileDir);
  const directory = persistent
    ? profileDir
    : await fs.mkdtemp(path.join(os.tmpdir(), 'jsn-browser-login-'));
  if (persistent) {
    await fs.mkdir(directory, { recursive: true, mode: 0o700 });
    await fs.chmod(directory, 0o700);
    await fs.rm(path.join(directory, 'DevToolsActivePort'), { force: true });
  } else {
    await fs.chmod(directory, 0o700);
  }
  const controller = new AbortController();
  const cancel = () => controller.abort();
  process.once('SIGINT', cancel);
  signal?.addEventListener('abort', cancel, { once: true });
  if (signal?.aborted) cancel();
  let child;
  let exited = false;
  let launchFailed = false;
  let closed = Promise.resolve();
  let lastCheck = '';
  let browserUrl;
  const deadline = Date.now() + timeout;
  try {
    if (controller.signal.aborted) throw errAuth('Browser login cancelled.');
    child = spawnBrowser(browser.executable, [
      '--remote-debugging-address=127.0.0.1', '--remote-debugging-port=0',
      `--user-data-dir=${directory}`, '--no-first-run', '--no-default-browser-check',
      '--new-window', origin,
    ], { stdio: 'ignore', shell: false, windowsHide: true });
    closed = new Promise(resolve => {
      child.once('error', () => { launchFailed = true; exited = true; resolve(); });
      child.once('close', () => { exited = true; resolve(); });
    });
    const browserLabel = profileName ? `${browser.name} (${profileName})` : browser.name;
    onProgress(`Opening ${browserLabel}. Log in to ServiceNow in the new window; JSN will continue automatically.`);
    while (Date.now() < deadline) {
      if (controller.signal.aborted) throw errAuth('Browser login cancelled.');
      if (exited) throw errAuth(launchFailed ? 'Could not launch the selected browser.' : 'The login window was closed before authentication completed.');
      if (!browserUrl) {
        try {
          const port = (await fs.readFile(path.join(directory, 'DevToolsActivePort'), 'utf8')).split('\n')[0].trim();
          if (/^\d+$/.test(port) && Number(port) > 0 && Number(port) < 65536) browserUrl = `http://127.0.0.1:${port}`;
        } catch { /* Browser is still starting. */ }
      }
      if (browserUrl) {
        try {
          const credentials = await readBrowserSession(origin, { browserUrl, timeout: Math.min(2000, Math.max(1, deadline - Date.now())) });
          if (controller.signal.aborted) throw errAuth('Browser login cancelled.');
          const verified = await verify(credentials, {
            signal: controller.signal, timeout: Math.min(5000, Math.max(1, deadline - Date.now())),
          });
          if (controller.signal.aborted) throw errAuth('Browser login cancelled.');
          return verified;
        } catch (error) {
          if (controller.signal.aborted) throw errAuth('Browser login cancelled.');
          if (!error.browserLoginPending) throw error;
          lastCheck = error.message;
        }
      }
      try { await delay(Math.min(500, Math.max(1, deadline - Date.now())), undefined, { signal: controller.signal }); } catch { throw errAuth('Browser login cancelled.'); }
    }
    throw errAuth(`Timed out waiting for browser login. ${lastCheck || 'Run browser login again when ready.'}`);
  } finally {
    process.removeListener('SIGINT', cancel);
    signal?.removeEventListener('abort', cancel);
    if (child && !exited) {
      // Ask Chromium to exit normally so renderer processes release profile
      // files. Windows child.kill() is forceful, not POSIX graceful SIGTERM.
      if (browserUrl) {
        try { await closeLoginBrowser(browserUrl); } catch { /* Fall back to the owned process handle. */ }
        await Promise.race([closed, delay(2000, undefined, { ref: false })]);
      }
      if (!exited) child.kill();
      await Promise.race([closed, delay(2000, undefined, { ref: false })]);
      if (!exited) { child.kill('SIGKILL'); await Promise.race([closed, delay(1000, undefined, { ref: false })]); }
    }
    if (persistent) {
      await fs.rm(path.join(directory, 'DevToolsActivePort'), { force: true });
    } else {
      await fs.rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    }
  }
}
