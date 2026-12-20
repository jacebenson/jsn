// `jsn app add`: the file it writes must build unchanged, and a refusal must
// leave the project exactly as it was.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { appCmd } from '../src/commands/app.js';
import { inspectUpdateSetXML } from '../src/update-set-xml.js';
import { writeAppProject, cliEnv, DEFAULT_APP_JS, SIMPLE_RULE, SYS_ID_A, tombstoneMetadata } from './support/app-project-fixtures.js';

/** Run one `jsn app` handler in-process, with an app that has no sdk to reach. */
async function run(name, argv) {
  const commands = new Map();
  const y = { command(definition) { commands.set(definition.command.split(' ')[0], definition); return y; } };
  appCmd(fn => fn).builder(y);
  let result;
  await commands.get(name).handler(argv, { ok: (data) => { result = data; } });
  return result;
}

/** Every file and directory under `root` with its text, to prove a refusal wrote nothing. */
function snapshot(root) {
  return Object.fromEntries(fs.readdirSync(root, { recursive: true, withFileTypes: true }).map((entry) => {
    const file = path.join(entry.parentPath, entry.name);
    return [path.relative(root, file), entry.isFile() ? fs.readFileSync(file, 'utf8') : 'directory'];
  }));
}

test('jsn app add writes a record file that builds unchanged, and a refusal writes nothing', async (t) => {
  const root = writeAppProject(t, { code: { 'code/rule.js': SIMPLE_RULE } });
  // One real process for the wiring: yargs, the repeatable -f and the JSON envelope.
  const spawned = spawnSync(process.execPath, [path.resolve('bin/jsn.js'), 'app', 'add', 'sys_script', '--dir', root,
    '-f', 'name=Set priority', '-f', 'collection=incident', '--script-file', path.join(root, 'code', 'rule.js'), '--json'],
  { encoding: 'utf8', timeout: 30000, env: cliEnv(root) });
  assert.equal(spawned.status, 0, spawned.stderr + spawned.stdout);
  for (const entry of ['.home', '.config', '.jsn']) fs.rmSync(path.join(root, entry), { recursive: true, force: true });
  const rule = JSON.parse(spawned.stdout).data;
  assert.equal(rule.file, 'records/sys_script/Set-priority.json');
  assert.match(rule.sys_id, /^[a-f0-9]{32}$/);
  assert.equal(rule.written_to_instance, false);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(root, rule.file), 'utf8')), {
    sys_id: rule.sys_id, table: 'sys_script', fields: { name: 'Set priority', collection: 'incident' }, code: { script: 'code/rule.js' },
  });

  // A path that is not there from the working directory is read from the project.
  const role = await run('add', { table: 'sys_user_role', dir: root, field: ['name=x_1_demo.user'], slug: 'user' });
  const second = await run('add', { table: 'sys_script', dir: root, field: ['name=Second'], 'script-file': 'code/rule.js' });
  assert.equal(role.file, 'records/sys_user_role/user.json');
  assert.equal(second.script_file, 'code/rule.js');
  assert.equal(new Set([rule.sys_id, role.sys_id, second.sys_id]).size, 3);
  const { out } = await run('build', { dir: root, out: path.join(root, 'demo.xml') });
  assert.equal(inspectUpdateSetXML(fs.readFileSync(out, 'utf8')).count, 3);
  fs.rmSync(out);

  // Replacing a file is a decision, and the record keeps the identity an
  // instance may already hold, even when the old file had the wrong shape.
  const replace = { table: 'sys_user_role', dir: root, field: ['name=x_1_demo.user', 'description=Demo'], slug: 'user' };
  await assert.rejects(run('add', replace), /records\/sys_user_role\/user\.json already exists/);
  await assert.rejects(run('add', { ...replace, force: true, field: [...replace.field, `sys_id=${SYS_ID_A}`] }), new RegExp(`holds sys_id ${role.sys_id}`));
  fs.writeFileSync(path.join(root, role.file), `{ "sys_id": "${role.sys_id}", }`);
  await assert.rejects(run('add', { ...replace, force: true }), /not valid JSON, so its sys_id cannot be kept/);
  fs.writeFileSync(path.join(root, role.file), JSON.stringify({ sys_id: 'A'.repeat(32), table: 'sys_user_role', fields: {} }));
  await assert.rejects(run('add', { ...replace, force: true }), /holds the sys_id "A{32}"/);
  fs.writeFileSync(path.join(root, role.file), JSON.stringify({ sys_id: role.sys_id, name: 'flat' }));
  const replaced = await run('add', { ...replace, force: true });
  assert.equal(replaced.sys_id, role.sys_id);
  assert.equal(replaced.replaced, true);
  assert.equal(JSON.parse(fs.readFileSync(path.join(root, role.file), 'utf8')).fields.description, 'Demo');

  fs.writeFileSync(path.join(root, 'records/sys_script/gone.deleted.json'), JSON.stringify(tombstoneMetadata({ table: 'sys_script', sys_id: SYS_ID_A })));
  fs.writeFileSync(path.join(root, 'records/sys_script/inline.js'), `export default { sys_id: '${'e'.repeat(32)}', table: 'sys_script' };\n`);
  const outside = path.join(path.dirname(root), `${path.basename(root)}-outside.js`);
  fs.writeFileSync(outside, SIMPLE_RULE);
  t.after(() => fs.rmSync(outside, { force: true }));
  // The same relative path beside the project and inside it: the project's is meant.
  const sibling = fs.mkdtempSync(path.join(os.tmpdir(), 'jsn-app-add-cwd-'));
  t.after(() => fs.rmSync(sibling, { recursive: true, force: true }));
  fs.mkdirSync(path.join(sibling, 'code'));
  fs.writeFileSync(path.join(sibling, 'code', 'rule.js'), 'other');
  const cwd = t.mock.method(process, 'cwd', () => sibling);
  const third = await run('add', { table: 'sys_script', dir: root, field: ['name=Third'], 'script-file': 'code/rule.js' });
  cwd.mock.restore();
  assert.equal(third.script_file, 'code/rule.js');
  // Text that only looks like a path is text.
  const text = { name: 'app.js', description: `${'long text '.repeat(40)}see app.js` };
  const named = await run('add', { table: 'sys_ui_script', dir: root, field: Object.entries(text).map(pair => pair.join('=')) });
  assert.deepEqual(named.record.fields, text);

  fs.writeFileSync(path.join(root, 'code', 'w.html'), '<div></div>');
  fs.writeFileSync(path.join(root, 'records/sys_script/grouped.json'), JSON.stringify({
    sys_id: 'c'.repeat(32), table: 'sys_script', install: 'demo', fields: { name: 'grouped' }, code: { script: 'code/rule.js' },
  }));
  fs.symlinkSync(sibling, path.join(root, 'records/sys_ui_action'), 'junction');
  const before = snapshot(root);
  for (const [argv, message] of [
    [{ table: 'sys_script' }, /needs at least one -f name=value/],
    [{ table: 'Business Rule', field: ['name=x'] }, /"Business Rule" is not a valid table name/],
    [{ field: ['name=x'], slug: '../x' }, /--slug "\.\.\/x" cannot be a file name/],
    [{ field: ['name=x.deleted'] }, /--slug/],
    [{ field: ['name=gone'], force: true }, /gone\.deleted\.json already exists/],
    [{ field: ['name=inline'], force: true }, /inline\.js already exists/],
    [{ field: ['name=x', 'script=code/rule.js'] }, /would store that path as the script/],
    [{ field: ['name=x', 'script=code/missing.js'] }, /would store that path as the script/],
    [{ table: 'sp_widget', field: ['name=x', 'template=code/w.html'] }, /would store that path as the template/],
    [{ table: 'sys_ui_action', field: ['name=x'] }, /the build does not read this file/],
    [{ table: 'sys_app', field: ['name=Demo App'] }, /does not write the application's own row/],
    [{ field: ['name=grouped'], force: true }, /also holds install, code for script, which --force would drop/],
    [{ dir: sibling, field: ['name=x'] }, /has no app\.js/],
    [{ field: ['name=x', 'script=a'], 'script-file': 'code/rule.js' }, /"script" is defined in both fields and code/],
    [{ field: ['name=x'], 'script-file': 'code/missing.js' }, /code\/missing\.js was not found/],
    [{ field: ['name=x'], 'script-file': outside }, /is outside the project/],
    [{ field: ['order=1', 'sys_id=../../escaped'] }, /sys_id must be 32/],
    [{ field: ['name=x', `sys_id=${rule.sys_id}`] }, new RegExp(`duplicate sys_id ${rule.sys_id}`)],
    [{ table: 'sys_properties', field: ['name=x', 'value=\u0001'] }, /contains U\+0001/],
    [{ table: 'sys_script', field: ['name=Set priority', 'description=\u0001'], 'script-file': 'code/rule.js', force: true }, /contains U\+0001/],
  ]) {
    await assert.rejects(run('add', { table: 'sys_script', dir: root, ...argv }), message, JSON.stringify(argv));
    assert.deepEqual(snapshot(root), before, `nothing was written for ${JSON.stringify(argv)}`);
  }

  assert.deepEqual(fs.readdirSync(sibling), ['code'], 'a linked table directory keeps nothing either');

  // The package backend writes some columns itself, and refuses them in a record.
  // It starts with no records/, as a fresh clone of an empty project does.
  const packaged = writeAppProject(t, { recordsDir: false, appYaml: DEFAULT_APP_JS.replace('update-set', 'package').replace('"scope"', '"version": "1.0.0", "scope"') });
  const untouched = snapshot(packaged);
  await assert.rejects(run('add', { table: 'sys_script', dir: packaged, field: ['name=x', 'sys_scope=global'] }), /fields\.sys_scope is written by the package backend/);
  assert.deepEqual(snapshot(packaged), untouched);
  const only = await run('add', { table: 'sys_script', dir: packaged, field: ['name=x'] });
  assert.equal((await run('build', { dir: packaged, out: path.join(packaged, 'demo.zip') })).records, 1);
  assert.equal(only.file, 'records/sys_script/x.json');

  // A project that is already broken elsewhere is reported, not added to.
  fs.writeFileSync(path.join(root, 'records/sys_script/broken.json'), '{');
  await assert.rejects(run('add', { table: 'sys_script', dir: root, field: ['name=x'], force: true }),
    error => error.code === 'invalid_project' && /broken\.json: invalid JSON/.test(error.message));
  assert.equal(fs.existsSync(path.join(root, 'records/sys_script/x.json')), false);
});
