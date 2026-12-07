import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { globalConfigDir } from '../config.js';
import { resolveDarwinSystemSymlink } from '../path-safety.js';

// ─── Credential key helpers ───

/**
 * Sanitize an instance URL into a filesystem-safe key part.
 * Maps `://` to `_`, then replaces everything outside [a-zA-Z0-9._-] with `_`.
 */
export function sanitizeKeyPart(instance) {
  return instance.replace(/:\/\//g, '_').replace(/[^a-zA-Z0-9._-]/g, '_');
}

/**
 * Build a compound key for credential storage: <username>@<instance>
 * When username is omitted (legacy), just the normalized instance URL is used.
 */
export function credKey(instance, username) {
  const normalized = sanitizeKeyPart(instance);
  if (!username) return normalized;
  return `${username.replace(/[^a-zA-Z0-9._@-]/g, '_')}@${normalized}`;
}

export const STORAGE_CLASSIFICATIONS = Object.freeze([
  'storage_path_unsafe',
  'invalid_storage_key',
]);

export const STORAGE_RECOVERY = Object.freeze({
  storage_path_unsafe: 'Repair or move the credential path manually, then run `jsn auth login --profile <name>` to sign in again.',
  invalid_storage_key: 'Select a profile whose username and instance produce a valid credential key, then run `jsn auth login --profile <name>`.',
});

// Retained for backwards compatibility with callers referencing the constant.
export const PLAINTEXT_ENV = 'JSN_ALLOW_PLAINTEXT_CREDENTIAL_STORAGE';

function storageError(message, classification = 'storage_path_unsafe') {
  const safe = STORAGE_CLASSIFICATIONS.includes(classification) ? classification : 'storage_path_unsafe';
  const error = new Error(message);
  error.code = 'credential_storage_error';
  error.classification = safe;
  error.recovery = STORAGE_RECOVERY[safe];
  return error;
}

// Validate broad ancestors without chmod: only the leaf secret directory must
// be private. Root-owned sticky temporary ancestors are permitted, not leaves.
function checkPath(target, directory, privateMode = false) {
  let stat = fs.lstatSync(target);
  if (directory && !privateMode) {
    const resolved = resolveDarwinSystemSymlink(target, stat);
    if (resolved) stat = fs.lstatSync(resolved);
  }
  const posix = process.platform !== 'win32';
  const uid = posix ? process.getuid?.() : undefined;
  if (stat.isSymbolicLink() || (directory ? !stat.isDirectory() : !stat.isFile()) ||
      (uid !== undefined && stat.uid !== uid && !(directory && !privateMode && stat.uid === 0)) ||
      (!directory && stat.nlink !== 1) ||
      (posix && (privateMode ? (stat.mode & 0o7777) !== (directory ? 0o700 : 0o600) :
        ((stat.mode & 0o022) !== 0 && !(directory && stat.uid === 0 && (stat.mode & 0o1000)))))) {
    throw storageError(posix
      ? 'Unsafe credential/PKCE path: require owned regular 0600 files and private 0700 secret directories; reject symlinks, links and writable ancestors. Repair or move the path manually, then retry.'
      : 'Unsafe credential/PKCE path: require regular files/directories without symlinks, junctions or hard links. Windows ACL privacy must be managed separately.', 'storage_path_unsafe');
  }
  return stat;
}

// Enumerate below the parsed root: a drive/UNC prefix is not a component.
export function privateStateDirectories(dir, pathAPI = path) {
  const root = pathAPI.parse(dir).root;
  let current = root;
  return dir.slice(root.length).split(pathAPI.sep).filter(Boolean).map(part => {
    current = pathAPI.join(current, part);
    return current;
  });
}

function privateStatePath(kind, key, create = false) {
  if (!['credentials', 'pkce', 'sessions'].includes(kind) || !/^[a-zA-Z0-9._@-]+$/.test(key) || key === '.' || key === '..') {
    throw storageError('Invalid credential/PKCE storage key.', 'invalid_storage_key');
  }
  const dir = path.resolve(globalConfigDir(), kind);
  for (const current of privateStateDirectories(dir)) {
    try { checkPath(current, true, current === dir); }
    catch (error) {
      if (error.code !== 'ENOENT') throw error;
      if (!create) return path.join(dir, key + '.json');
      fs.mkdirSync(current, { mode: 0o700 });
      checkPath(current, true, current === dir);
    }
  }
  const file = path.join(dir, key + '.json');
  try { checkPath(file, false, true); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  return file;
}

export function readPrivateState(kind, key) {
  const file = privateStatePath(kind, key);
  let fd;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    const before = checkPath(file, false, true);
    const opened = fs.fstatSync(fd);
    if (before.ino !== opened.ino || before.dev !== opened.dev) throw storageError('Credential/PKCE path changed while opening.', 'storage_path_unsafe');
    return JSON.parse(fs.readFileSync(fd, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    if (error.code === 'credential_storage_error') throw error;
    throw storageError('Unable to read credential/PKCE state safely; original file preserved.', 'storage_path_unsafe');
  } finally { if (fd !== undefined) fs.closeSync(fd); }
}

export function writePrivateState(kind, key, value) {
  const file = privateStatePath(kind, key, true);
  const temp = path.join(path.dirname(file), `.pending-${crypto.randomUUID()}`);
  let fd;
  try {
    fd = fs.openSync(temp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o600);
    if (process.platform !== 'win32') fs.fchmodSync(fd, 0o600);
    fs.writeFileSync(fd, JSON.stringify(value, null, 2));
    fs.fsyncSync(fd);
    fs.closeSync(fd); fd = undefined;
    privateStatePath(kind, key);
    fs.renameSync(temp, file);
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
    if (fs.existsSync(temp)) fs.unlinkSync(temp);
  }
}

export function removePrivateState(kind, key) {
  const file = privateStatePath(kind, key);
  try { fs.unlinkSync(file); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
}

// ─── Storage status & priming (file-based, no OS keyring) ───

export function credentialStorageStatus({ platform = process.platform } = {}) {
  return {
    available: true,
    platform,
    reason: 'file_storage',
    plaintext_allowed: true,
    mode: 'file',
    repair: null,
  };
}

export function storageRepair() {
  return { install: null, notes: [] };
}

export function primeCredentialReads() {
  // No-op: local private file reads require no process warmup or batching.
}

// ─── Credential CRUD ───

/**
 * Load credentials for an instance keyed by <username>@<instance>.
 * When username is omitted (legacy configs without profile user), uses
 * bare instance key for lookup.
 */
export function loadCredentials(instance, username, injectedStore) {
  if (injectedStore) return injectedStore.load(instance, username);
  const key = username ? credKey(instance, username) : credKey(instance);
  const creds = readPrivateState('credentials', key);
  if (!creds || typeof creds !== 'object' || Array.isArray(creds)) return null;
  return {
    ...creds,
    auth_method: creds.auth_method || 'oauth',
    access_token: creds.access_token || creds.AccessToken || '',
    refresh_token: creds.refresh_token || creds.RefreshToken || '',
    expires_at: creds.expires_at || creds.ExpiresAt || 0,
    created_at: creds.created_at || creds.CreatedAt || 0,
    auth_source: creds.auth_method === 'gck' ? 'gck' : 'file',
  };
}

/**
 * Save credentials for an instance in the user-private credentials directory.
 */
export function saveCredentials(instance, creds, username, injectedStore) {
  if (injectedStore) {
    creds.last_seen = creds.last_seen || Math.floor(Date.now() / 1000);
    return injectedStore.save(instance, creds, username);
  }
  const key = username ? credKey(instance, username) : credKey(instance);
  creds.last_seen = creds.last_seen || Math.floor(Date.now() / 1000);
  writePrivateState('credentials', key, creds);
}

/**
 * Delete credentials for an instance keyed by <username>@<instance>.
 */
export function deleteCredentials(instance, username, injectedStore) {
  if (injectedStore) return injectedStore.delete(instance, username);
  const key = username ? credKey(instance, username) : credKey(instance);
  removePrivateState('credentials', key);
}

// ─── Short-lived UI session records ───

const SESSION_KEY_PREFIX = 'jsn-session:v2:';

function sessionScope(instance, username, profileName, authMethod) {
  return JSON.stringify([instance || '', username || '', profileName || '', authMethod || '']);
}

export function sessionKey(instance, username, profileName = null, authMethod = null) {
  const digest = crypto.createHash('sha256').update(sessionScope(instance, username, profileName, authMethod)).digest('hex');
  return `${SESSION_KEY_PREFIX}${digest}`;
}

function sessionFileKey(instance, username, profileName = null, authMethod = null) {
  const digest = crypto.createHash('sha256').update(sessionScope(instance, username, profileName, authMethod)).digest('hex');
  return `jsn-session-v2-${digest}`;
}

export function loadSessionRecord(instance, username, profileName = null, authMethod = null) {
  const fileKey = sessionFileKey(instance, username, profileName, authMethod);
  try { return readPrivateState('sessions', fileKey); } catch { return null; }
}

export function saveSessionRecord(instance, username, profileName, authMethod, value) {
  const fileKey = sessionFileKey(instance, username, profileName, authMethod);
  writePrivateState('sessions', fileKey, value);
  return 'file';
}

export function deleteSessionRecord(instance, username, profileName = null, authMethod = undefined) {
  const methods = authMethod === undefined ? ['basic', 'oauth', ''] : [authMethod ?? ''];
  for (const method of methods) {
    try { removePrivateState('sessions', sessionFileKey(instance, username, profileName, method)); } catch { /* absent or already unsafe */ }
  }
}

export const defaultCredentialStore = {
  load: loadCredentials,
  save: saveCredentials,
  delete: deleteCredentials,
  prime: primeCredentialReads,
  loadSession: loadSessionRecord,
  saveSession: saveSessionRecord,
  deleteSession: deleteSessionRecord,
};
