import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { globalConfigDir } from '../src/config.js';
import {
  credKey,
  sanitizeKeyPart,
  loadCredentials,
  saveCredentials,
  deleteCredentials,
  loadSessionRecord,
  saveSessionRecord,
  deleteSessionRecord,
  credentialStorageStatus,
  readPrivateState,
  writePrivateState,
} from '../src/auth/credential-store.js';

function withTempConfig(fn) {
  const tmp = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'jsn-cred-store-'));
  const prevXdg = process.env.XDG_CONFIG_HOME;
  const prevAppData = process.env.APPDATA;
  process.env.XDG_CONFIG_HOME = tmp;
  process.env.APPDATA = tmp;
  try {
    return fn(tmp);
  } finally {
    if (prevXdg === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = prevXdg;
    if (prevAppData === undefined) delete process.env.APPDATA;
    else process.env.APPDATA = prevAppData;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

test('credentialStorageStatus reports file storage available without OS keyring', () => {
  const status = credentialStorageStatus();
  assert.equal(status.available, true);
  assert.equal(status.mode, 'file');
  assert.equal(status.repair, null);
});

test('saveCredentials, loadCredentials, and deleteCredentials roundtrip via private files', () => {
  withTempConfig(() => {
    const instance = 'https://dev12345.service-now.com';
    const user = 'alice';
    assert.equal(loadCredentials(instance, user), null);

    const secret = 'p@ss "quoted" $dollar `tick` ^caret ünïcode 雪 🔐';
    saveCredentials(instance, { auth_method: 'basic', username: user, password: secret }, user);

    const loaded = loadCredentials(instance, user);
    assert.equal(loaded.auth_method, 'basic');
    assert.equal(loaded.username, user);
    assert.equal(loaded.password, secret);
    assert.equal(loaded.auth_source, 'file');
    assert.ok(loaded.last_seen > 0);

    // Other users on the same instance stay isolated
    assert.equal(loadCredentials(instance, 'bob'), null);

    deleteCredentials(instance, user);
    assert.equal(loadCredentials(instance, user), null);
  });
});

test('session records roundtrip and delete cleanly via private files', () => {
  withTempConfig(() => {
    const instance = 'https://dev12345.service-now.com';
    assert.equal(loadSessionRecord(instance, 'alice', 'dev', 'oauth'), null);

    const mode = saveSessionRecord(instance, 'alice', 'dev', 'oauth', { cookie: 'JSESSIONID=abc', userToken: 'tok' });
    assert.equal(mode, 'file');

    const loaded = loadSessionRecord(instance, 'alice', 'dev', 'oauth');
    assert.equal(loaded.cookie, 'JSESSIONID=abc');
    assert.equal(loaded.userToken, 'tok');

    // Different profile is isolated
    assert.equal(loadSessionRecord(instance, 'alice', 'prod', 'oauth'), null);

    deleteSessionRecord(instance, 'alice', 'dev', 'oauth');
    assert.equal(loadSessionRecord(instance, 'alice', 'dev', 'oauth'), null);
  });
});

test('private state rejects invalid keys and unsafe symlinks', () => {
  withTempConfig((tmp) => {
    assert.throws(
      () => writePrivateState('credentials', '../escape', { a: 1 }),
      err => err.code === 'credential_storage_error' && err.classification === 'invalid_storage_key'
    );
    assert.equal(sanitizeKeyPart('https://a.example.com/foo'), 'https_a.example.com_foo');
    assert.equal(credKey('https://a.example.com', 'alice'), 'alice@https_a.example.com');

    if (process.platform !== 'win32') {
      const credDir = path.join(globalConfigDir(), 'credentials');
      fs.mkdirSync(credDir, { recursive: true, mode: 0o700 });
      const target = path.join(tmp, 'outside.json');
      fs.writeFileSync(target, '{"secret":true}', { mode: 0o600 });
      fs.symlinkSync(target, path.join(credDir, 'sym.json'));
      assert.throws(
        () => readPrivateState('credentials', 'sym'),
        err => err.code === 'credential_storage_error' && err.classification === 'storage_path_unsafe'
      );
    }
  });
});
