import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { once } from 'node:events';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { yargs } from '../src/cli-adapter.js';
import { credKey } from '../src/auth/credential-store.js';
import { includesCmd, rulesCmd, clientScriptsCmd, uiActionsCmd, uxscriptsCmd, scriptactionsCmd, scheduledjobsCmd, fixscriptsCmd, asyncrulesCmd, emailCmd } from '../src/commands/_simple.js';
import { b4rulesCmd } from '../src/commands/b4rules.js';
import { catalogscriptsCmd } from '../src/commands/catalogscripts.js';
import { makeApp } from './support/app-test-helpers.js';
import { captureCommands, findHandler, wrapHandler } from './support/command-test-helpers.js';

const execute = promisify(execFile);
const cli = fileURLToPath(new URL('../bin/jsn.js', import.meta.url));
// Tabs, trailing spaces, accents and the final newline: the bytes a hand-built JSON payload loses.
const SCRIPT = "var Fix = Class.create();\nFix.prototype = {\n\t// déjà vu  \n\ttype: 'Fix'\n};\n";
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsn-script-file-'));
const file = path.join(dir, 'Fix.js');
fs.writeFileSync(file, SCRIPT);
const ID = 'e'.repeat(32);

const families = [
  ['includes', includesCmd, 'sys_script_include'], ['rules', rulesCmd, 'sys_script'], ['asyncrules', asyncrulesCmd, 'sys_script'],
  ['b4rules', b4rulesCmd, 'sys_script'], ['clientscripts', clientScriptsCmd, 'sys_script_client'], ['uiactions', uiActionsCmd, 'sys_ui_action'],
  ['uxscripts', uxscriptsCmd, 'sys_ux_lib_source_script'], ['scriptactions', scriptactionsCmd, 'sysevent_script_action'],
  ['scheduledjobs', scheduledjobsCmd, 'sysauto_script'], ['fixscripts', fixscriptsCmd, 'sys_script_fix'],
  ['email', emailCmd, 'sysevent_in_email_action'], ['catalogscripts', catalogscriptsCmd, 'catalog_script_client'],
];

function fakeApp(table) {
  const writes = [];
  const app = makeApp({ sdk: {
    list: async name => name === table ? [{ sys_id: ID, name: 'Fix', sys_scope: 'global' }] : [],
    listStrict: async () => [],
    create: async (name, data) => { writes.push(['create', name, data]); return { sys_id: ID, ...data }; },
    update: async (name, id, data) => { writes.push(['update', name, id, data]); return { sys_id: id, ...data }; },
  } });
  return { app, writes };
}

describe('--script-file on the script families', () => {
  it('every script family declares --script-file on create and update in the real parser', async () => {
    for (const [name, command] of families) {
      for (const args of [['create', '--script-file', file], ['update', 'Fix', '--script-file', file]]) {
        const seen = [];
        await yargs([name, ...args]).command(command(_fn => argv => { seen.push(argv); })).parse();
        assert.equal(seen[0]?.['script-file'], file, `${name} ${args[0]}`);
      }
    }
  });

  it('update and create send the file byte for byte as the script', async () => {
    for (const [name, command, table] of families) {
      const { app, writes } = fakeApp(table);
      await findHandler(captureCommands(command(wrapHandler)), 'update')({ app, identifier: 'Fix', 'script-file': file });
      assert.deepEqual(writes, [['update', table, ID, { script: SCRIPT }]], name);
    }
    const { app, writes } = fakeApp('sys_script_fix');
    await findHandler(captureCommands(fixscriptsCmd(wrapHandler)), 'create')({ app, field: ['name=Fix'], 'script-file': file });
    assert.deepEqual(writes, [['create', 'sys_script_fix', { name: 'Fix', script: SCRIPT }]]);
  });

  it('refuses a missing file, a script also given in -f or --data, or an empty payload, and writes nothing', async () => {
    for (const [name, command, table] of families) {
      const { app, writes } = fakeApp(table);
      const update = findHandler(captureCommands(command(wrapHandler)), 'update');
      const create = findHandler(captureCommands(command(wrapHandler)), 'create');
      await assert.rejects(update({ app, identifier: 'Fix', 'script-file': path.join(dir, 'missing.js') }), /--script-file: cannot read .*missing\.js \(ENOENT\)\. Nothing was written\./, name);
      await assert.rejects(update({ app, identifier: 'Fix', 'script-file': file, field: ['script=other'] }), /Give --script-file or script in -f\/--data, not both\. Nothing was written\./, name);
      await assert.rejects(create({ app, data: '{"name":"Fix","script":"other"}', 'script-file': file }), /not both/, name);
      // A family with named flags refuses an empty payload, as roles and catalogscripts already did.
      await assert.rejects(create({ app, data: '{}' }), /Provide fields with --script-file,/, name);
      assert.deepEqual(writes, [], name);
    }
  });

  it('includes update help names --script-file, documents @file and @@ for -f, and shows an example', async () => {
    const env = { ...process.env, JSN_NO_VERSION_CHECK: '1', JSN_NO_SKILL_CHECK: '1' };
    const { stdout } = await execute(process.execPath, [cli, 'includes', 'update', '--help'], { env, timeout: 15000 });
    assert.match(stdout, /--script-file\s+Read the script from a file, byte for byte/);
    assert.match(stdout, /--field, -f\s+Set a field as name=value; repeatable\. name=@file reads the value from a file;\s+name=@@text sends @text/);
    assert.match(stdout, /jsn includes update MyUtil --script-file MyUtil\.js --expect-scope global/);
  });
});

describe('--script-file through the real CLI', () => {
  it('sends the exact bytes in the PUT, and refuses before any write', async t => {
    const home = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'jsn-script-file-cli-'));
    const scope = 'a'.repeat(32), set = 'b'.repeat(32), user = 'c'.repeat(32);
    const requests = [];
    const server = http.createServer(async (req, res) => {
      let body = ''; for await (const chunk of req) body += chunk;
      const url = new URL(req.url, 'http://fixture.invalid');
      requests.push({ method: req.method, path: url.pathname, body });
      res.setHeader('Content-Type', 'application/json');
      const send = result => res.end(JSON.stringify({ result }));
      if (url.pathname === '/angular.do') return send({});
      if (url.pathname.endsWith('/concoursepicker/application')) return send({ current: scope });
      if (url.pathname.endsWith('/concoursepicker/updateset')) return send({ current: { sysId: set } });
      const [table, id] = url.pathname.split('/').slice(4);
      const query = url.searchParams.get('sysparm_query') || '';
      if (table === 'sys_user') return send([{ sys_id: user, user_name: 'fixture-user', name: 'Fixture' }]);
      if (table === 'sys_user_preference') return send([{ value: query.includes('apps.current_app') ? scope : set, user }]);
      if (table === 'sys_scope') { const record = { sys_id: scope, scope: 'x_fixture', name: 'Fixture App' }; return send(id ? record : [record]); }
      if (table === 'sys_update_set') { const record = { sys_id: set, name: 'Feature', application: scope, state: 'in progress' }; return send(id ? record : [record]); }
      if (table === 'sys_dictionary') { res.setHeader('X-Total-Count', '1'); return send([{ name: 'sys_script_include', element: 'script', internal_type: 'script_plain', reference: '' }]); }
      if (table === 'sys_db_object') return send(id ? { sys_id: user, name: 'sys_script_include', super_class: '' } : [{ sys_id: user, name: 'sys_script_include', super_class: '' }]);
      if (table === 'sys_script_include') {
        const record = { sys_id: ID, name: 'Fix', sys_scope: { value: scope, display_value: 'Fixture App' } };
        return send(req.method === 'PUT' || req.method === 'PATCH' ? { ...record, ...JSON.parse(body) } : id ? record : [record]);
      }
      res.statusCode = 500; res.end('{}');
    });
    server.listen(0, '127.0.0.1'); await once(server, 'listening');
    t.after(async () => { await new Promise(resolve => server.close(resolve)); await fs.promises.rm(home, { recursive: true, force: true }); });
    const instance = `http://127.0.0.1:${server.address().port}`;
    await fs.promises.mkdir(path.join(home, 'servicenow', 'credentials'), { recursive: true, mode: 0o700 });
    await fs.promises.writeFile(path.join(home, 'servicenow', 'config.json'), JSON.stringify({ default_profile: 'fixture', profiles: { fixture: { instance_url: instance, username: 'fixture-user', auth_method: 'basic', skip_confirmations: true } } }));
    await fs.promises.writeFile(path.join(home, 'servicenow', 'credentials', `${credKey(instance, 'fixture-user')}.json`), JSON.stringify({ auth_method: 'basic', username: 'fixture-user', password: 'fixture-password' }), { mode: 0o600 });
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(SN_|SERVICENOW_|JSN_ALWAYS_WARM)/i.test(key)));
    Object.assign(env, { HOME: home, XDG_CONFIG_HOME: home, XDG_CACHE_HOME: home, PATH: '', JSN_ALLOW_PLAINTEXT_CREDENTIAL_STORAGE: '1', JSN_NO_VERSION_CHECK: '1', JSN_NO_SKILL_CHECK: '1', JSN_NO_PROMPTS: '1' });
    const intent = ['--expect-scope', 'x_fixture', '--expect-update-set', 'Feature', '--json', '--profile', 'fixture'];
    async function run(args) {
      requests.length = 0;
      try { return { ...await execute(process.execPath, [cli, 'includes', 'update', 'Fix', ...args, ...intent], { cwd: home, env, timeout: 15000 }), code: 0 }; }
      catch (error) { return error; }
    }
    const writes = () => requests.filter(r => !['GET', 'HEAD'].includes(r.method) && r.path !== '/angular.do');

    const sent = await run(['--script-file', file]);
    assert.equal(sent.code, 0, sent.stdout + sent.stderr);
    assert.deepEqual(writes().map(r => [r.method, r.path, JSON.parse(r.body)]), [['PUT', `/api/now/table/sys_script_include/${ID}`, { script: SCRIPT }]]);

    for (const args of [['--script-file', path.join(dir, 'missing.js')], ['--script-file', file, '-f', 'script=other']]) {
      const refused = await run(args);
      assert.notEqual(refused.code, 0, args.join(' '));
      assert.match(JSON.parse(refused.stdout).error, /Nothing was written/, refused.stdout);
      assert.deepEqual(writes(), [], args.join(' '));
    }
  });
});
