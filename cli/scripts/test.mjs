import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const root = fileURLToPath(new URL('../', import.meta.url));
function collect(directory) {
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const filename = path.join(directory, entry.name);
    if (entry.isDirectory()) return collect(filename);
    return entry.isFile() && entry.name.endsWith('.test.js') ? [filename] : [];
  });
}
// macOS puts os.tmpdir() under the /var symlink, which the path guards refuse, so tests get its
// real path. Node ignores TMPDIR on Windows.
const realTmp = process.platform === 'win32' ? {} : { TMPDIR: fs.realpathSync(os.tmpdir()) };
// Keep fixture local data separate from the developer's personal data.
const dataHome = fs.mkdtempSync(path.join(realTmp.TMPDIR ?? os.tmpdir(), 'jsn-suite-data-'));
try {
  const result = spawnSync(process.execPath, [
    '--experimental-test-module-mocks', '--test', `--test-concurrency=${Math.max(4, os.availableParallelism())}`,
    ...process.argv.slice(2), ...collect(path.join(root, 'test')).sort(),
    // Login now preflights credential storage. The suite runs on machines with
    // no unlocked keyring and in CI with none at all, so it declares the
    // documented plaintext opt-in once here; storage-specific suites override
    // this with their own injected stores and isolated environments.
  ], { cwd: root, stdio: 'inherit', env: { ...process.env, ...realTmp, JSN_DATA_HOME: path.join(dataHome, '.jsn'), JSN_NO_SESSION_CACHE: '1', JSN_ALLOW_PLAINTEXT_CREDENTIAL_STORAGE: '1' } });
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
} finally {
  fs.rmSync(dataHome, { recursive: true, force: true });
}
