// `jsn app init` — a local app project, and nothing else (#761).
//
// The command creates app.yaml, records/ and code/, and never contacts an
// instance: every case here runs with no profile and no instance URL.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { readAppProject, validateAppProject } from '../src/app-project.js';
import { initAppProject, appYamlText, DEFAULT_APP_VERSION } from '../src/app-init.js';
import { cliEnv, APP_SYS_ID } from './support/app-project-fixtures.js';

const CLI = path.resolve('bin/jsn.js');

function tempDir(t, label) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `jsn-app-init-${label}-`));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const SCOPED = {
  name: 'Demo App',
  scope: 'x_1_demo',
  sysId: APP_SYS_ID,
};

test('creates app.yaml, records/ and code/ for a scoped application', (t) => {
  const dir = tempDir(t, 'scoped');
  const result = initAppProject(dir, SCOPED);

  assert.equal(result.root, path.resolve(dir));
  assert.deepEqual([...result.created].sort(), ['app.yaml', 'code', 'records']);
  assert.ok(fs.statSync(path.join(dir, 'records')).isDirectory());
  assert.ok(fs.statSync(path.join(dir, 'code')).isDirectory());

  // The project validates through the same reader the build uses.
  const project = readAppProject(dir);
  assert.deepEqual(project.app, {
    name: 'Demo App', scope: 'x_1_demo', sys_id: APP_SYS_ID, version: DEFAULT_APP_VERSION,
  });
  assert.equal(project.backend, 'update-set');
  assert.deepEqual(project.records, []);
});

test('app.yaml carries exactly the declared identity and backend', (t) => {
  const dir = tempDir(t, 'yaml');
  initAppProject(dir, { ...SCOPED, backend: 'package', version: '2.0.1', description: 'Demo app for tests' });

  const text = fs.readFileSync(path.join(dir, 'app.yaml'), 'utf8');
  assert.equal(text, appYamlText({
    name: 'Demo App',
    scope: 'x_1_demo',
    sysId: APP_SYS_ID,
    version: '2.0.1',
    backend: 'package',
    description: 'Demo app for tests',
  }));
  const project = readAppProject(dir);
  assert.equal(project.backend, 'package');
  assert.equal(project.app.version, '2.0.1');
  assert.equal(project.description, 'Demo app for tests');
});

test('Global is explicit and carries no application sys_id', (t) => {
  const dir = tempDir(t, 'global');
  const result = initAppProject(dir, { name: 'Global Work', scope: 'global' });

  assert.equal(result.app.sys_id, undefined);
  const project = readAppProject(dir);
  assert.equal(project.app.scope, 'global');
  assert.equal(project.app.sys_id, undefined);
  assert.equal(project.app.version, DEFAULT_APP_VERSION);
});

test('a scoped application without its sys_id is refused, and nothing is written', (t) => {
  const dir = tempDir(t, 'no-sysid');
  assert.throws(() => initAppProject(dir, { name: 'Demo App', scope: 'x_1_demo' }), (error) => {
    assert.equal(error.code, 'usage_error');
    assert.match(error.message, /application sys_id/);
    assert.match(error.message, /jsn app pull/);
    return true;
  });
  assert.deepEqual(fs.readdirSync(dir), [], 'the refusal creates nothing');
});

test('a sys_id on Global is refused: Global has no application identity', (t) => {
  const dir = tempDir(t, 'global-sysid');
  assert.throws(() => initAppProject(dir, { name: 'Global Work', scope: 'global', sysId: APP_SYS_ID }), (error) => {
    assert.equal(error.code, 'usage_error');
    assert.match(error.message, /Global has no application sys_id/);
    return true;
  });
  assert.deepEqual(fs.readdirSync(dir), []);
});

test('an existing app.yaml is never replaced', (t) => {
  const dir = tempDir(t, 'exists');
  fs.writeFileSync(path.join(dir, 'app.yaml'), 'version: 1\n', 'utf8');

  assert.throws(() => initAppProject(dir, SCOPED), (error) => {
    assert.equal(error.code, 'project_exists');
    assert.match(error.message, /already exists/);
    return true;
  });
  assert.equal(fs.readFileSync(path.join(dir, 'app.yaml'), 'utf8'), 'version: 1\n');
});

test('the scope, name, version and backend are validated before anything is written', (t) => {
  const dir = tempDir(t, 'validate');
  const refusals = [
    [{ ...SCOPED, name: '' }, /--name/],
    [{ ...SCOPED, name: 'Two\nlines' }, /single line/],
    [{ ...SCOPED, scope: '' }, /--scope/],
    [{ ...SCOPED, scope: 'x 1 demo' }, /not a scope value/],
    [{ ...SCOPED, backend: 'ftp' }, /Unknown backend/],
    [{ ...SCOPED, version: '1.0 beta' }, /not a version/],
    [{ ...SCOPED, sysId: 'not-an-id' }, /32 lowercase hexadecimal/],
  ];
  for (const [options, pattern] of refusals) {
    assert.throws(() => initAppProject(dir, options), (error) => {
      assert.equal(error.code, 'usage_error', `expected a usage refusal for ${JSON.stringify(options)}`);
      assert.match(error.message, pattern);
      return true;
    });
  }
  assert.deepEqual(fs.readdirSync(dir), []);
});

test('a name XML cannot carry is refused with the created project removed', (t) => {
  const dir = tempDir(t, 'xml-invalid');
  assert.throws(() => initAppProject(dir, { ...SCOPED, name: 'Bad \u0001 name' }), (error) => {
    assert.equal(error.code, 'invalid_project');
    assert.match(error.message, /which XML cannot represent/);
    return true;
  });
  assert.deepEqual(fs.readdirSync(dir), [], 'the rolled-back project leaves nothing behind');
  assert.equal(validateAppProject(dir).errors.length > 0, true, 'and nothing valid was left on disk');
});

test('jsn app init writes a project with no instance and no profile', (t) => {
  const dir = tempDir(t, 'cli');
  const root = path.join(dir, 'my-app');

  const run = spawnSync(process.execPath, [CLI, 'app', 'init', '--dir', root,
    '--name', 'Demo App', '--scope', 'x_1_demo', '--sys-id', APP_SYS_ID, '--json'], {
    encoding: 'utf8', timeout: 30000, env: cliEnv(dir),
  });
  assert.equal(run.status, 0, run.stderr);

  const envelope = JSON.parse(run.stdout);
  assert.equal(envelope.ok, true);
  assert.deepEqual(Object.keys(envelope.data).sort(), [
    'app', 'app_yaml', 'backend', 'created', 'dir', 'next_commands', 'scope', 'sys_id',
    'version', 'written_to_instance',
  ]);
  assert.equal(envelope.data.app, 'Demo App');
  assert.equal(envelope.data.scope, 'x_1_demo');
  assert.equal(envelope.data.sys_id, APP_SYS_ID);
  assert.equal(envelope.data.backend, 'update-set');
  assert.equal(envelope.data.written_to_instance, false);
  // The hint is a shell command; the path is quoted the way every jsn hint is,
  // which differs per platform, so assert the shape and the target.
  assert.equal(envelope.data.next_commands.length, 2);
  assert.match(envelope.data.next_commands[0], /^jsn app pull x_1_demo --dir /);
  assert.ok(envelope.data.next_commands[0].includes(root), envelope.data.next_commands[0]);
  assert.match(envelope.data.next_commands[1], /^jsn app build --dir /);
  assert.ok(envelope.data.next_commands[1].includes(root), envelope.data.next_commands[1]);
  assert.deepEqual(readAppProject(root).app, {
    name: 'Demo App', scope: 'x_1_demo', sys_id: APP_SYS_ID, version: DEFAULT_APP_VERSION,
  });
});

test('jsn app init reports a refusal as a usage error with nothing created', (t) => {
  const dir = tempDir(t, 'cli-refuse');
  const root = path.join(dir, 'my-app');

  const run = spawnSync(process.execPath, [CLI, 'app', 'init', '--dir', root,
    '--name', 'Demo App', '--scope', 'x_1_demo', '--json'], {
    encoding: 'utf8', timeout: 30000, env: cliEnv(dir),
  });
  assert.equal(run.status, 2, run.stdout || run.stderr);
  const envelope = JSON.parse(run.stdout);
  assert.equal(envelope.ok, false);
  assert.equal(envelope.code, 'usage_error');
  assert.equal(fs.existsSync(root), false);
});
