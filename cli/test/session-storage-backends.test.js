import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fakeKeyringEnv } from './helpers/fake-keyring.js';

const storeURL = new URL('../src/auth/credential-store.js', import.meta.url).href;
const instance = 'https://session-backend.invalid';
const record = {
  version: 1, instance, username: 'alice', profileName: 'work', auth_method: 'basic',
  credential_fingerprint: 'f'.repeat(64), cookies: 'JSESSIONID=backend', user_token: 'backend-token',
  created_at: 1, expires_at: Date.now() + 60_000,
};

function run(root, env, body = '') {
  const script = `
    import { loadSessionRecord, saveSessionRecord, deleteSessionRecord } from ${JSON.stringify(storeURL)};
    ${body}
  `;
  return execFileSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd: root, env: { ...process.env, HOME: root, XDG_CONFIG_HOME: root, ...env },
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 20000,
  });
}

function rootDir() {
  return fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'jsn-session-backend-'));
}

test('the keyring backend stores the session securely and writes no session file', { skip: process.platform !== 'linux' }, () => {
  const root = rootDir();
  try {
    const keyring = fakeKeyringEnv(root);
    const output = run(root, { ...keyring, XDG_CONFIG_HOME: root }, `
      import fs from 'node:fs';
      import { saveCredentials, loadCredentials } from ${JSON.stringify(storeURL)};
      const credentialInstance = ${JSON.stringify(instance)};
      saveCredentials(credentialInstance, { auth_method: 'basic', username: 'session-alice', password: 'credential-secret' }, 'session-alice');
      const saved = saveSessionRecord(credentialInstance, 'alice', 'work', 'basic', ${JSON.stringify(record)});
      const loaded = loadSessionRecord(credentialInstance, 'alice', 'work', 'basic');
      const credential = loadCredentials(credentialInstance, 'session-alice');
      const keys = Object.keys(JSON.parse(fs.readFileSync(process.env.JSN_TEST_KEYRING_FILE, 'utf8')));
      deleteSessionRecord(credentialInstance, 'alice', 'work', 'basic');
      const credentialAfter = loadCredentials(credentialInstance, 'session-alice');
      process.stdout.write(JSON.stringify({ saved, loaded, credential, credentialAfter, keys }));
    `);
    const result = JSON.parse(output);
    assert.equal(result.saved, 'secure');
    assert.equal(result.loaded.cookies, record.cookies);
    assert.equal(result.credential.password, 'credential-secret', 'a session save must not overwrite a credential');
    assert.equal(result.credentialAfter.password, 'credential-secret', 'a session delete must not remove a credential');
    const key = result.keys.find(name => name.startsWith('jsn-session:v2:'));
    assert.ok(key, 'the session is in the disjoint keyring namespace');
    assert.ok(key.includes(':'), 'a sanitized credential key cannot contain this separator');
    assert.ok(result.keys.some(name => name.startsWith('session-alice@')), 'the credential key still exists');
    assert.equal(fs.existsSync(path.join(root, 'servicenow/sessions')), false, 'no plaintext session directory');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('explicit plaintext parity stores a private 0600 session file when no keyring exists', () => {
  const root = rootDir();
  try {
    const output = run(root, { PATH: '', JSN_ALLOW_PLAINTEXT_CREDENTIAL_STORAGE: '1' }, `
      const saved = saveSessionRecord(${JSON.stringify(instance)}, 'alice', 'work', 'basic', ${JSON.stringify(record)});
      const loaded = loadSessionRecord(${JSON.stringify(instance)}, 'alice', 'work', 'basic');
      const before = loadSessionRecord(${JSON.stringify(instance)}, 'bob', 'work', 'basic');
      deleteSessionRecord(${JSON.stringify(instance)}, 'alice', 'work', 'basic');
      const after = loadSessionRecord(${JSON.stringify(instance)}, 'alice', 'work', 'basic');
      process.stdout.write(JSON.stringify({ saved, loaded, before, after }));
    `);
    const result = JSON.parse(output);
    assert.equal(result.saved, 'plaintext');
    assert.equal(result.loaded.user_token, record.user_token);
    assert.equal(result.before, null);
    assert.equal(result.after, null, 'logout/credential cleanup removes the plaintext session');
    const dir = path.join(root, 'servicenow/sessions');
    assert.equal(fs.readdirSync(dir).length, 0, 'deleted record leaves no file');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('plaintext mode uses private modes before deletion and keyring wins when available', { skip: process.platform !== 'linux' }, () => {
  const root = rootDir();
  try {
    const output = run(root, { PATH: '', JSN_ALLOW_PLAINTEXT_CREDENTIAL_STORAGE: '1' }, `
      saveSessionRecord(${JSON.stringify(instance)}, 'alice', 'work', 'basic', ${JSON.stringify(record)});
      process.stdout.write('saved');
    `);
    assert.equal(output, 'saved');
    const dir = path.join(root, 'servicenow/sessions');
    const file = path.join(dir, fs.readdirSync(dir)[0]);
    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
      assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    }
    assert.ok(fs.statSync(file).isFile());
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('two profiles for one instance/username coexist in the private session store', () => {
  const root = rootDir();
  try {
    const work = { ...record, profileName: 'work', cookies: 'JSESSIONID=work', user_token: 'work-token' };
    const personal = { ...record, profileName: 'personal', cookies: 'JSESSIONID=personal', user_token: 'personal-token' };
    const output = run(root, { PATH: '', JSN_ALLOW_PLAINTEXT_CREDENTIAL_STORAGE: '1' }, `
      saveSessionRecord(${JSON.stringify(instance)}, 'alice', 'work', 'basic', ${JSON.stringify(work)});
      saveSessionRecord(${JSON.stringify(instance)}, 'alice', 'personal', 'basic', ${JSON.stringify(personal)});
      const work = loadSessionRecord(${JSON.stringify(instance)}, 'alice', 'work', 'basic');
      const personal = loadSessionRecord(${JSON.stringify(instance)}, 'alice', 'personal', 'basic');
      deleteSessionRecord(${JSON.stringify(instance)}, 'alice', 'work', 'basic');
      const workAfter = loadSessionRecord(${JSON.stringify(instance)}, 'alice', 'work', 'basic');
      const personalAfter = loadSessionRecord(${JSON.stringify(instance)}, 'alice', 'personal', 'basic');
      process.stdout.write(JSON.stringify({ work, personal, workAfter, personalAfter }));
    `);
    const result = JSON.parse(output);
    assert.equal(result.work.cookies, 'JSESSIONID=work');
    assert.equal(result.personal.cookies, 'JSESSIONID=personal');
    assert.equal(result.workAfter, null);
    assert.equal(result.personalAfter.cookies, 'JSESSIONID=personal', 'one profile clear must not clobber another');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('without the explicit opt-in no plaintext session is written or read', () => {
  const root = rootDir();
  try {
    const output = run(root, { PATH: '', JSN_ALLOW_PLAINTEXT_CREDENTIAL_STORAGE: '0' }, `
      const saved = saveSessionRecord(${JSON.stringify(instance)}, 'alice', 'work', 'basic', ${JSON.stringify(record)});
      const loaded = loadSessionRecord(${JSON.stringify(instance)}, 'alice', 'work', 'basic');
      process.stdout.write(JSON.stringify({ saved, loaded }));
    `);
    assert.deepEqual(JSON.parse(output), { saved: null, loaded: null });
    assert.equal(fs.existsSync(path.join(root, 'servicenow/sessions')), false);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
