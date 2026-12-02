import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { spawnSync } from 'node:child_process';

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
