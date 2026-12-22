// Generated secrets are written only to a new file that must not already exist.
// On POSIX the file is created 0600. Windows ignores POSIX mode bits (chmod only
// toggles the read-only attribute), so the file inherits its directory's ACLs
// and Node reports mode 0666; callers must put it in a private directory.
import fs from 'node:fs';

export const secretFileProtection = () =>
  process.platform === 'win32' ? 'Windows inherits directory ACLs; use a private directory' : 'POSIX mode 0600';

export function writeNewSecretFile(file, secret) {
  fs.writeFileSync(file, secret, { flag: 'wx', mode: 0o600 });
}