// The update set that was current before `updatesets create`, so a later `updatesets complete` can go back to it.
// Kept in this machine's cache, sys_ids only: the instance stores the current selection and no earlier one.
// Losing it only brings back the note that says how to select the next set by hand.
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { cacheDir } from './config.js';

const LIMIT = 100;
const SYS_ID = /^[0-9a-f]{32}$/i;
const file = () => path.join(cacheDir(), 'previous-update-sets-v1.json');
const sameOwner = (app, entry) => entry?.instance === app.session?.instance && entry?.profile === (app.session?.profileName || '');

function readEntries() {
  try {
    const entries = JSON.parse(fs.readFileSync(file(), 'utf8'));
    return Array.isArray(entries) ? entries : [];
  } catch { return []; }
}

/** @returns {boolean} whether `complete` will find it again */
export function rememberPreviousSet(app, setId, previousId) {
  if (!app.session?.instance || !SYS_ID.test(setId) || !SYS_ID.test(previousId)) return false;
  const entry = { instance: app.session.instance, profile: app.session.profileName || '', update_set: setId, previous: previousId };
  const temp = `${file()}.${randomUUID()}.tmp`;
  try {
    fs.mkdirSync(cacheDir(), { recursive: true, mode: 0o700 });
    fs.writeFileSync(temp, JSON.stringify([entry, ...readEntries()].slice(0, LIMIT)), { mode: 0o600, flag: 'wx' });
    fs.renameSync(temp, file());
    return true;
  } catch {
    fs.rmSync(temp, { force: true });
    return false;
  }
}

export function recallPreviousSet(app, setId) {
  const found = readEntries().find(entry => sameOwner(app, entry) && entry.update_set === setId)?.previous;
  return SYS_ID.test(found) ? found : '';
}
