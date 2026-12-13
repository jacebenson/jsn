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

test('AI:W profile blocks all execution commands before any request', () => {
  const { env } = makeEnv({
    demo: { instance_url: 'https://demo.service-now.com', auth_method: 'basic', read_only: false, ai_access: 'AI:W' },
  });
  const blockedCommands = [
    ['eval', '--script', 'gs.info("hi")'],
    ['rest', '/api/now/table/incident'],
    ['graphql', '--query', '{ __typename }'],
    ['app', 'deploy'],
    ['atf', 'run', '0123456789abcdef0123456789abcdef'],
    ['atf', 'run-suite', '0123456789abcdef0123456789abcdef'],
    ['fixscripts', 'run', '0123456789abcdef0123456789abcdef'],
    ['midservers', 'execute', 'mid1', '--command', 'echo hi'],
    ['scan', 'run', '--suite', '0123456789abcdef0123456789abcdef'],
    ['flows', 'test', '0123456789abcdef0123456789abcdef'],
    ['actions', 'test', '0123456789abcdef0123456789abcdef'],
    ['records', 'find', '0123456789abcdef0123456789abcdef'],
    ['customizations', 'revert', '--scope', 'global'],
  ];
  for (const args of blockedCommands) {
    const blocked = runJsn(['--profile', 'demo', ...args, '--json'], env);
    assert.notEqual(blocked.status, 0, `expected ${args.join(' ')} to be blocked on AI:W`);
    assert.match(blocked.stdout + blocked.stderr, /ai_access_denied/i, `expected ai_access_denied for ${args.join(' ')}`);
  }
});

test('AI:0 profile blocks non-interactive instance commands with ai_access_denied', () => {
  const { env } = makeEnv({
    demo: { instance_url: 'https://demo.service-now.com', auth_method: 'basic', read_only: false, ai_access: 'AI:0' },
  });
  const blocked = runJsn(['--profile', 'demo', 'incidents', 'list', '--limit', '1', '--json'], env);
  assert.notEqual(blocked.status, 0);
  assert.match(blocked.stdout + blocked.stderr, /ai_access_denied/i);
});

test('AI:R read-only profile allows domain switching commands past read_only guard', () => {
  const { env } = makeEnv({
    demo: { instance_url: 'https://demo.service-now.com', auth_method: 'basic', read_only: true, ai_access: 'AI:R' },
  });
  for (const args of [
    ['domains', 'set', 'clear'],
    ['domains', 'session-set', '0123456789abcdef0123456789abcdef'],
    ['domains', 'session-reset'],
  ]) {
    const res = runJsn(['--profile', 'demo', ...args, '--json'], env);
    assert.doesNotMatch(res.stdout + res.stderr, /read_only/i, `expected ${args.join(' ')} not to be blocked by read_only`);
  }
});

test('jsn auth modify allows tightening without a TTY and blocks loosening without a TTY', () => {
  const { dir, env } = makeEnv({
    demo: { instance_url: 'https://demo.service-now.com', auth_method: 'basic', read_only: false, ai_access: 'AI:X' },
  });

  // Tightening AI:X -> AI:W -> AI:R -> AI:0 succeeds with no TTY.
  const toWrite = runJsn(['auth', 'modify', '--profile', 'demo', '--ai-access', 'AI:W', '--json'], env);
  assert.equal(toWrite.status, 0, toWrite.stderr || toWrite.stdout);
  assert.equal(JSON.parse(toWrite.stdout).data.ai_access, 'AI:W');

  const toRead = runJsn(['auth', 'modify', '--profile', 'demo', '--ai-access', 'AI:R', '--json'], env);
  assert.equal(toRead.status, 0, toRead.stderr || toRead.stdout);
  const readData = JSON.parse(toRead.stdout).data;
  assert.equal(readData.ai_access, 'AI:R');
  assert.equal(readData.read_only, true);

  // Loosening AI:R -> AI:X or --no-read-only fails with no TTY and leaves profile unchanged.
  const loosenAi = runJsn(['auth', 'modify', '--profile', 'demo', '--ai-access', 'AI:X', '--json'], env);
  assert.notEqual(loosenAi.status, 0);
  assert.match(loosenAi.stdout + loosenAi.stderr, /interactive terminal/i);

  const loosenReadOnly = runJsn(['auth', 'modify', '--profile', 'demo', '--no-read-only', '--json'], env);
  assert.notEqual(loosenReadOnly.status, 0);
  assert.match(loosenReadOnly.stdout + loosenReadOnly.stderr, /interactive terminal/i);

  const saved = JSON.parse(fs.readFileSync(path.join(dir, 'servicenow', 'config.json'), 'utf8'));
  assert.equal(saved.profiles.demo.ai_access, 'AI:R');
  assert.equal(saved.profiles.demo.read_only, true);
});
