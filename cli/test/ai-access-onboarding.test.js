import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

const BIN = fileURLToPath(new URL('../bin/jsn.js', import.meta.url));

function makeEnv(profiles, defaultProfile = 'demo') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsn-ai-access-'));
  const configDir = path.join(dir, 'servicenow');
  fs.mkdirSync(configDir, { recursive: true });
  fs.writeFileSync(path.join(configDir, 'config.json'), JSON.stringify({
    defaultProfile,
    activeProfile: defaultProfile,
    profiles,
  }, null, 2));
  return {
    dir,
    env: {
      ...process.env,
      XDG_CONFIG_HOME: dir,
      HOME: dir,
      JSN_NO_VERSION_CHECK: '1',
      JSN_NO_SKILL_CHECK: '1',
    },
  };
}

function runJsn(args, env) {
  try {
    const stdout = execFileSync(process.execPath, [BIN, ...args], { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    return { status: 0, stdout, stderr: '' };
  } catch (err) {
    return { status: err.status ?? 1, stdout: err.stdout || '', stderr: err.stderr || '' };
  }
}

test('AI:R profile reports AI:R in auth status and blocks mutations', () => {
  const { env } = makeEnv({
    demo: { instance_url: 'https://demo.service-now.com', auth_method: 'basic', read_only: true, ai_access: 'AI:R' },
  });
  const status = runJsn(['auth', 'status', '--local', '--json'], env);
  assert.equal(status.status, 0);
  const parsed = JSON.parse(status.stdout);
  assert.equal(parsed.data.profiles[0].ai_access, 'AI:R');

  const blocked = runJsn(['--profile', 'demo', 'records', 'create', '--table', 'incident', '-f', 'short_description=test', '--json'], env);
  assert.notEqual(blocked.status, 0);
  assert.match(blocked.stdout + blocked.stderr, /read_only/i);
});

test('AI:W profile blocks execution commands (eval) with ai_access_denied', () => {
  const { env } = makeEnv({
    demo: { instance_url: 'https://demo.service-now.com', auth_method: 'basic', read_only: false, ai_access: 'AI:W' },
  });
  const blocked = runJsn(['--profile', 'demo', 'eval', '--script', 'gs.info("hi")', '--json'], env);
  assert.notEqual(blocked.status, 0);
  assert.match(blocked.stdout + blocked.stderr, /ai_access_denied|AI:W/i);
});

test('AI:X profile does not block execution commands on ai_access_denied', () => {
  const { env } = makeEnv({
    demo: { instance_url: 'https://demo.service-now.com', auth_method: 'basic', read_only: false, ai_access: 'AI:X' },
  });
  const res = runJsn(['--profile', 'demo', 'eval', '--script', 'gs.info("hi")', '--json'], env);
  assert.doesNotMatch(res.stdout + res.stderr, /ai_access_denied/i);
});

test('jsn auth modify --ai-access switches between AI:R, AI:W, AI:X, and AI:0', () => {
  const { env } = makeEnv({
    demo: { instance_url: 'https://demo.service-now.com', auth_method: 'basic', read_only: false, ai_access: 'AI:0' },
  });

  const toRead = runJsn(['auth', 'modify', '--profile', 'demo', '--ai-access', 'AI:R', '--json'], env);
  assert.equal(toRead.status, 0, toRead.stderr || toRead.stdout);
  const readData = JSON.parse(toRead.stdout).data;
  assert.equal(readData.ai_access, 'AI:R');
  assert.equal(readData.read_only, true);

  const toExec = runJsn(['auth', 'modify', '--profile', 'demo', '--ai-access', 'AI:X', '--json'], env);
  assert.equal(toExec.status, 0, toExec.stderr || toExec.stdout);
  const execData = JSON.parse(toExec.stdout).data;
  assert.equal(execData.ai_access, 'AI:X');
  assert.equal(execData.read_only, false);
});
