import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

// A default format from SERVICENOW_FORMAT or a config file prints what the same flag prints.
function cli(t) {
  const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'jsn-default-format-')));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const preload = path.join(directory, 'fixture.mjs'), log = path.join(directory, 'calls.log');
  const user = path.join(directory, 'servicenow', 'config.json'), project = path.join(directory, 'project', '.servicenow', 'config.json');
  fs.mkdirSync(path.dirname(user), { recursive: true });
  fs.mkdirSync(path.dirname(project), { recursive: true });
  fs.writeFileSync(preload, `
    import fs from 'node:fs';
    import { AuthManager } from ${JSON.stringify(new URL('../src/auth.js', import.meta.url).href)};
    AuthManager.prototype.createProfileProvider = () => ({ getCredentials: async () => ({ auth_method: 'gck', access_token: 'fixture' }) });
    const rows = [{ sys_id: 'a1', name: 'One', script: 'gs.info(1);' }, { sys_id: 'a2', name: 'Two', script: '' }];
    globalThis.fetch = async req => {
      const url = new URL(req.url);
      fs.appendFileSync(${JSON.stringify(log)}, req.method + ' ' + url.pathname + url.search + '\\n');
      if (req.method !== 'GET' || url.origin !== 'https://fixture.example.test') throw new Error('Unexpected request');
      if (url.pathname === '/api/now/table/sys_db_object') return Response.json({ result: [{ sys_id: 't1', name: 'x', super_class: '' }] });
      if (url.pathname === '/api/now/table/sys_dictionary') return Response.json({ result: [] });
      if (url.pathname.startsWith('/api/now/stats/')) return Response.json({ result: { stats: { count: '2' } } });
      if (url.pathname !== '/api/now/table/x') throw new Error('Unexpected path ' + url.pathname);
      const one = (url.searchParams.get('sysparm_query') || '').includes('sys_id=a1');
      return Response.json({ result: one ? [rows[0]] : rows.slice(0, Number(url.searchParams.get('sysparm_limit')) || 2).map(({ sys_id, name }) => ({ sys_id, name })) });
    };
  `);
  const base = { ...process.env, HOME: directory, XDG_CONFIG_HOME: directory, XDG_CACHE_HOME: directory,
    SERVICENOW_INSTANCE_URL: '', SERVICENOW_FORMAT: '', JSN_NO_HEADER: '1', JSN_NO_PROMPTS: '1',
    JSN_NO_VERSION_CHECK: '1', JSN_NO_SKILL_CHECK: '1' };
  const run = (args, { env = {}, userFormat, projectFormat } = {}) => {
    for (const [file, format] of [[user, userFormat], [project, projectFormat]]) {
      if (format === undefined) fs.rmSync(file, { force: true });
      else fs.writeFileSync(file, JSON.stringify({ format }));
    }
    fs.rmSync(log, { force: true });
    const result = spawnSync(process.execPath, ['--import', pathToFileURL(preload).href,
      fileURLToPath(new URL('../bin/jsn.js', import.meta.url)), ...args, '--instance', 'https://fixture.example.test'],
    { env: { ...base, ...env }, cwd: path.dirname(path.dirname(project)), encoding: 'utf8', timeout: 15000 });
    const calls = fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n') : [];
    return { status: result.status, stdout: result.stdout, stderr: result.stderr, calls };
  };
  return { run, user, project };
}

const LIST = ['records', 'list', '--table', 'x', '--fields', 'name', '--limit', '2'];
const SHOW = ['records', 'show', '--table', 'x', 'a1'];

test('a default of csv or tsv prints what --csv or --tsv prints, from the environment or either config file, in any case', t => {
  const { run } = cli(t);
  const csv = run([...LIST, '--csv']), tsv = run([...LIST, '--tsv']);
  assert.equal(csv.stdout, 'sys_id,name\na1,One\na2,Two\n');
  assert.equal(tsv.stdout, 'sys_id\tname\na1\tOne\na2\tTwo\n');
  assert.equal(csv.calls.filter(call => call.startsWith('GET /api/now/table/x?')).length, 1);
  for (const [label, setting, flag] of [
    ['env csv', { env: { SERVICENOW_FORMAT: 'csv' } }, csv],
    ['env TSV', { env: { SERVICENOW_FORMAT: 'TSV' } }, tsv],
    ['env CSV', { env: { SERVICENOW_FORMAT: 'CSV' } }, csv],
    ['user config csv', { userFormat: 'csv' }, csv],
    ['user config tsv', { userFormat: 'tsv' }, tsv],
    ['project config csv', { projectFormat: 'csv' }, csv],
    ['project config tsv', { projectFormat: 'tsv' }, tsv],
  ]) assert.deepEqual(run(LIST, setting), flag, label);
});

test('a default of csv on records show prints what --csv prints, and --field still prints the bare value', t => {
  const { run } = cli(t);
  const flag = run([...SHOW, '--csv']);
  assert.match(flag.stdout, /^sys_id,name,script,_context\na1,One,gs\.info\(1\);,/);
  assert.deepEqual(run(SHOW, { env: { SERVICENOW_FORMAT: 'csv' } }), flag);
  // --field with --csv is refused as two outputs; a default is not a flag, so it does not turn --field into a refusal.
  assert.equal(run([...SHOW, '--field', 'script', '--csv']).status, 2);
  assert.deepEqual(run([...SHOW, '--field', 'script'], { env: { SERVICENOW_FORMAT: 'csv' } }), run([...SHOW, '--field', 'script']));
});

test('a flag beats SERVICENOW_FORMAT, which beats the project config, which beats the user config', t => {
  const { run } = cli(t);
  const json = run([...LIST, '--json']), markdown = run([...LIST, '--markdown']), csv = run([...LIST, '--csv']), tsv = run([...LIST, '--tsv']);
  assert.match(json.stdout, /^\{"ok":true,/);
  assert.deepEqual(run([...LIST, '--json'], { env: { SERVICENOW_FORMAT: 'csv' } }), json);
  assert.deepEqual(run([...LIST, '--format', 'json'], { env: { SERVICENOW_FORMAT: 'csv' } }), json);
  assert.deepEqual(run([...LIST, '--markdown'], { env: { SERVICENOW_FORMAT: 'csv' } }), markdown);
  assert.deepEqual(run(LIST, { env: { SERVICENOW_FORMAT: 'md' } }), markdown);
  assert.deepEqual(run(LIST, { env: { SERVICENOW_FORMAT: 'tsv' }, projectFormat: 'csv', userFormat: 'markdown' }), tsv);
  assert.deepEqual(run(LIST, { projectFormat: 'csv', userFormat: 'tsv' }), csv);
  // A usage error with --get answers in JSON under any default, as the same command does when it parses, and sends nothing.
  const refused = run(['records', 'list', '--get', 'data.records']);
  assert.match(refused.stdout, /^\{"ok":false,.*"code":"usage_error"/);
  assert.deepEqual(run(['records', 'list', '--get', 'data.records'], { env: { SERVICENOW_FORMAT: 'csv' } }), { ...refused, calls: [] });
  // --get extracts from the JSON envelope under any default, as it does with no default.
  assert.deepEqual(run([...LIST, '--get', 'data.records.0.name'], { env: { SERVICENOW_FORMAT: 'csv' } }), { status: 0, stdout: '"One"\n', stderr: '', calls: csv.calls });
});

test('a value that is not a format warns once, names where it came from, and changes nothing else', t => {
  const { run, user, project } = cli(t);
  const plain = run(LIST);
  assert.match(plain.stdout, /^\{"ok":true,/);
  const warning = where => `Warning: ${where} is "bogus", which is not an output format; using auto. Use one of auto, json, markdown, styled, quiet, csv, tsv.\n`;
  for (const [setting, where] of [
    [{ env: { SERVICENOW_FORMAT: 'bogus' } }, 'SERVICENOW_FORMAT'],
    [{ userFormat: 'bogus' }, `"format" in ${user}`],
    [{ projectFormat: 'bogus' }, `"format" in ${project}`],
  ]) assert.deepEqual(run(LIST, setting), { ...plain, stderr: warning(where) }, where);
  // A value that is not a string, even one String() cannot convert, is the same mistake.
  assert.deepEqual(run(LIST, { projectFormat: { toString: 1 } }), { ...plain, stderr: warning(`"format" in ${project}`).replace('"bogus"', '{"toString":1}') });
  // A --json consumer still reads one envelope from stdout.
  assert.deepEqual(run([...LIST, '--json'], { env: { SERVICENOW_FORMAT: 'bogus' } }), { ...run([...LIST, '--json']), stderr: warning('SERVICENOW_FORMAT') });
  // auto and an empty value are not mistakes.
  for (const setting of [{ env: { SERVICENOW_FORMAT: 'auto' } }, { env: { SERVICENOW_FORMAT: 'AUTO' } }, { env: { SERVICENOW_FORMAT: '' } }, { userFormat: 'auto' }, { projectFormat: '' }]) {
    assert.deepEqual(run(LIST, setting), plain, JSON.stringify(setting));
  }
});
