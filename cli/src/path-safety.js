import fs from 'node:fs';

// Apple-owned top-level system symlinks on macOS (e.g. os.tmpdir() is under /var/folders).
// Only permitted as non-leaf ancestors when root-owned and resolving to their canonical /private target.
export const DARWIN_SYSTEM_SYMLINKS = Object.freeze({
  '/var': '/private/var',
  '/tmp': '/private/tmp',
  '/etc': '/private/etc',
});

export function resolveDarwinSystemSymlink(
  target,
  stat,
  { platform = process.platform, realpathSync = fs.realpathSync } = {},
) {
  if (platform !== 'darwin' || !stat?.isSymbolicLink() || stat.uid !== 0) return null;
  if (!Object.hasOwn(DARWIN_SYSTEM_SYMLINKS, target)) return null;
  const expected = DARWIN_SYSTEM_SYMLINKS[target];
  try {
    return realpathSync(target) === expected ? expected : null;
  } catch {
    return null;
  }
}
