import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

function runReadOnly(args) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsn-rest-ro-'));
  try {
    fs.mkdirSync(path.join(dir, 'servicenow'));
    fs.writeFileSync(path.join(dir, 'servicenow', 'config.json'), JSON.stringify({
      default_profile: 'ro',
      active_profile: 'ro',
      profiles: { ro: { instance_url: 'https://example.invalid', auth_method: 'gck', read_only: true } },
    }));
    return spawnSync(process.execPath, ['bin/jsn.js', ...args, '--json', '--profile', 'ro'], {
      encoding: 'utf8',
      timeout: 10000,
      env: {
        ...process.env,
        HOME: dir,
        XDG_CONFIG_HOME: dir,
        XDG_CACHE_HOME: dir,
        JSN_NO_VERSION_CHECK: '1',
        JSN_NO_SKILL_CHECK: '1',
        JSN_NO_PROMPTS: '1',
        JSN_NO_HEADER: '1',
      },
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('real CLI: raw REST GET on a read-only profile explains the raw-REST policy, not a mutation', () => {
  const result = runReadOnly(['rest', '/api/now/table/incident?sysparm_limit=1']);
  assert.equal(result.status, 1, result.stdout + result.stderr);
  const envelope = JSON.parse(result.stdout);
  assert.equal(envelope.ok, false);
  assert.equal(envelope.code, 'read_only');
  assert.equal(envelope.error, 'Profile "ro" is read-only. Raw REST is blocked on read-only profiles for every method, including GET; use `jsn records list` / `get` instead.');
  assert.doesNotMatch(envelope.error, /Mutations are blocked/);
});

test('real CLI: raw REST POST on a read-only profile still reports the mutation refusal', () => {
  const result = runReadOnly(['rest', '/api/now/table/incident', '--method', 'POST', '--data', '{}']);
  assert.equal(result.status, 1, result.stdout + result.stderr);
  const envelope = JSON.parse(result.stdout);
  assert.equal(envelope.ok, false);
  assert.equal(envelope.code, 'read_only');
  assert.equal(envelope.error, 'Profile "ro" is read-only. Mutations are blocked.');
});
