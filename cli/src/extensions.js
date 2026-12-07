import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { spawn, spawnSync } from 'node:child_process';
import { cacheDir } from './config.js';

const EXTENSION_NAME_RE = /^[a-z0-9][a-z0-9_-]*$/i;
const DEFAULT_WIN32_PATHEXT = '.EXE;.CMD;.BAT;.COM';

/**
 * Strictly validate an extension command token so path separators, `..`,
 * or shell metacharacters can never traverse directories or escape `PATH`.
 */
export function isValidExtensionName(name) {
  return typeof name === 'string' && EXTENSION_NAME_RE.test(name);
}

function isExecutableFile(filePath, platform) {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) return false;
    if (platform !== 'win32') {
      fs.accessSync(filePath, fs.constants.X_OK);
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * Search `PATH` directories for an executable `jsn-<name>`.
 *
 * Never searches the current working directory or `.servicenow/` unless
 * explicitly present as a non-empty entry in `PATH`. Empty `PATH` segments
 * (which POSIX shells interpret as `.`) are skipped.
 */
export function findExtensionOnPath(name, { env = process.env, platform = process.platform } = {}) {
  if (!isValidExtensionName(name)) return null;

  const rawPath = env.PATH || (platform === 'win32' ? env.Path : '') || '';
  if (!rawPath) return null;

  const delimiter = platform === 'win32' ? ';' : ':';
  const dirs = rawPath.split(delimiter);
  const binaryBase = `jsn-${name}`;

  if (platform === 'win32') {
    const rawExt = env.PATHEXT || DEFAULT_WIN32_PATHEXT;
    const exts = rawExt
      .split(';')
      .map((ext) => ext.trim().toLowerCase())
      .filter(Boolean);

    for (const dir of dirs) {
      if (!dir || !dir.trim()) continue;
      for (const ext of exts) {
        const candidate = path.join(dir, `${binaryBase}${ext}`);
        if (isExecutableFile(candidate, platform)) {
          return { executable: candidate, shell: ext === '.cmd' || ext === '.bat' };
        }
      }
    }
    return null;
  }

  for (const dir of dirs) {
    if (!dir || !dir.trim()) continue;
    const candidate = path.join(dir, binaryBase);
    if (isExecutableFile(candidate, platform)) {
      return { executable: candidate, shell: false };
    }
  }

  return null;
}

/**
 * Resolve and run a `jsn-<name>` extension from `PATH`.
 *
 * Returns `false` when no matching executable exists on `PATH` so the caller
 * can fall through to the normal unknown-command error. When an executable is
 * found, runs it with `stdio: 'inherit'` and exits with its exact status or
 * signal.
 */
export function dispatchExtension({ command, args = [], profile, env = process.env, platform = process.platform }) {
  const found = findExtensionOnPath(command, { env, platform });
  if (!found) return false;

  const childEnv = {
    ...env,
    JSN_EXTENSION: command,
  };
  if (typeof profile === 'string' && profile.trim()) {
    childEnv.JSN_PROFILE = profile.trim();
  }

  const result = spawnSync(found.executable, args, {
    stdio: 'inherit',
    env: childEnv,
    shell: found.shell,
  });

  if (result.error) {
    throw result.error;
  }
  if (result.signal) {
    process.kill(process.pid, result.signal);
    return true;
  }
  process.exit(result.status ?? 0);
}

const DESCRIBE_TIMEOUT_MS = 2000;
const DESCRIBE_MAX_BYTES = 64 * 1024;
// A describe call needs no session, so it gets only what starting a program needs: never credentials.
const DESCRIBE_ENV = new Set(['PATH', 'PATHEXT', 'HOME', 'USERPROFILE', 'SYSTEMROOT', 'WINDIR', 'COMSPEC', 'TEMP', 'TMP', 'TMPDIR', 'LANG', 'LC_ALL']);
const clean = (value, max = 200) => typeof value === 'string' ? value.replace(/[\s\p{Cc}]+/gu, ' ').trim().slice(0, max) : '';

/** Every `jsn-<name>` on `PATH` that `jsn <name>` would dispatch to, resolved exactly as dispatch resolves it. */
export function listExtensionsOnPath({ env = process.env, platform = process.platform } = {}) {
  const rawPath = env.PATH || (platform === 'win32' ? env.Path : '') || '';
  const exts = platform === 'win32'
    ? (env.PATHEXT || DEFAULT_WIN32_PATHEXT).split(';').map((ext) => ext.trim().toLowerCase()).filter(Boolean)
    : [''];
  const names = new Set();
  for (const dir of rawPath.split(platform === 'win32' ? ';' : ':')) {
    if (!dir.trim()) continue;
    let files;
    try { files = fs.readdirSync(dir); } catch { continue; }
    for (const file of files) {
      const ext = file.startsWith('jsn-') && exts.find((candidate) => file.toLowerCase().endsWith(candidate));
      if (typeof ext !== 'string') continue;
      const name = file.slice(4, file.length - ext.length);
      if (isValidExtensionName(name)) names.add(name);
    }
  }
  return [...names].map((name) => ({ name, ...findExtensionOnPath(name, { env, platform }) })).filter((ext) => ext.executable);
}

/** The first line of a `--jsn-describe` answer, checked; null when it is not the protocol's JSON object. */
function parseDescribe(name, line) {
  let answer;
  try { answer = JSON.parse(line); } catch { return null; }
  if (!answer || typeof answer !== 'object' || Array.isArray(answer)) return null;
  // An extension describes only its own commands, never a built-in one.
  const own = new RegExp(`^jsn ${name}(?: |$)`);
  return {
    describe: clean(answer.describe),
    keywords: (Array.isArray(answer.keywords) ? answer.keywords : []).slice(0, 20).map((keyword) => clean(keyword, 80)).filter(Boolean),
    commands: (Array.isArray(answer.commands) ? answer.commands : []).slice(0, 20)
      .map((command) => ({ invocation: clean(command?.invocation), description: clean(command?.description) }))
      .filter((command) => own.test(command.invocation)),
  };
}

/**
 * Run `jsn-<name> --jsn-describe` with stdin closed, no shell but cmd.exe for a .cmd/.bat, a timeout and an output cap.
 * Resolves the first line of stdout, '' for an oversized answer, or null when the program timed out or would not start.
 */
function askDescribe({ name, executable, shell }, env) {
  return new Promise((resolve) => {
    const childEnv = Object.fromEntries(Object.entries(env).filter(([key]) => DESCRIBE_ENV.has(key.toUpperCase())));
    childEnv.JSN_EXTENSION = name;
    const options = { env: childEnv, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true };
    let child, out = '', done = false;
    const finish = (line) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      child?.stdout?.destroy();
      child?.kill();
      child?.unref();
      resolve(line);
    };
    const timer = setTimeout(() => finish(null), DESCRIBE_TIMEOUT_MS);
    try {
      // The only argument is this fixed flag; the path is quoted for cmd.exe.
      child = shell ? spawn(`"${executable}" --jsn-describe`, { ...options, shell: true }) : spawn(executable, ['--jsn-describe'], options);
    } catch { finish(null); return; }
    child.on('error', () => finish(null));
    child.on('close', () => finish(out));
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      out += chunk;
      if (out.length > DESCRIBE_MAX_BYTES) finish('');
      else if (out.includes('\n')) finish(out.slice(0, out.indexOf('\n')));
    });
  });
}

/**
 * Describe every extension on `PATH` that no built-in shadows: `{ name, describe }`, where describe is
 * null when the program gave no usable answer. What a program printed, usable or not, is cached by executable
 * path and mtime, so it runs once until it changes; a timeout or failed start is asked again next time, as a
 * slow first start is likeliest right after install. An unreadable cache file is ignored and rewritten.
 */
export async function describeExtensions({ env = process.env, platform = process.platform, isBuiltIn = () => false,
  cacheFile = path.join(cacheDir(), 'extensions-v1.json') } = {}) {
  const found = listExtensionsOnPath({ env, platform }).filter((ext) => !isBuiltIn(ext.name));
  if (!found.length) return [];
  let cache = {};
  try {
    const parsed = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
    if (parsed?.version === 1 && parsed.entries && typeof parsed.entries === 'object') cache = parsed.entries;
  } catch { /* missing or broken: ask every extension again */ }
  let changed = Object.keys(cache).some((key) => !found.some((ext) => ext.executable === key));
  const entries = {};
  const described = await Promise.all(found.map(async (ext) => {
    let mtimeMs;
    try { mtimeMs = fs.statSync(ext.executable).mtimeMs; } catch { return null; }
    const hit = cache[ext.executable];
    let line;
    if (hit?.mtimeMs === mtimeMs && typeof hit.line === 'string') line = hit.line;
    else line = await askDescribe(ext, env);
    if (line !== null) {
      changed ||= hit?.line !== line || hit?.mtimeMs !== mtimeMs;
      entries[ext.executable] = { mtimeMs, line };
    }
    return { name: ext.name, describe: parseDescribe(ext.name, line ?? '') };
  }));
  if (changed) {
    try {
      fs.mkdirSync(path.dirname(cacheFile), { recursive: true });
      const temp = `${cacheFile}.${process.pid}.tmp`;
      fs.writeFileSync(temp, JSON.stringify({ version: 1, entries }));
      fs.renameSync(temp, cacheFile);
    } catch { /* an unwritable cache only costs the next find another describe call */ }
  }
  return described.filter(Boolean);
}
