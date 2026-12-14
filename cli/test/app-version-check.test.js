// `jsn app build --check-schema` compares the app version the build ships with
// the version the instance has installed for the same scope.
//
// snbench (Dec 2026) found agents committing a converted Now SDK app at the
// version already installed, because the build said which version shipped but
// never what the instance had. --check-schema already reads the instance, so it
// is where a build can say the install will not be an upgrade. A plain build
// stays local and is covered by the offline tests in app-schema.test.js.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  writeAppProject, happyProjectSpec, DEFAULT_APP_JS, APP_SYS_ID,
} from './support/app-project-fixtures.js';

const INSTANCE = 'https://dev00000.service-now.com';

const PACKAGE_APP_JS = `export default ${JSON.stringify({
  version: 1,
  app: { name: 'Demo App', scope: 'x_1_demo', sys_id: APP_SYS_ID, version: '1.2.3' },
  backend: 'package',
}, null, 2)};\n`;

// The SDK build's app row, as jsn app convert keeps it.
const APP_ROW = {
  sys_id: APP_SYS_ID,
  table: 'sys_app',
  fields: { name: 'Demo App', scope: 'x_1_demo', version: '1.0.0', active: 'true', js_level: 'es_latest' },
};

const UPDATE_SET_APP_JS = DEFAULT_APP_JS.replace(`"sys_id": "${APP_SYS_ID}"`,
  `"sys_id": "${APP_SYS_ID}",\n    "version": "1.0.0"`);

const DICTIONARY = {
  sys_script: { name: 'string', active: 'boolean', order: 'integer', condition: 'string', script: 'script' },
  sys_script_include: { name: 'string', api_name: 'string', script: 'script' },
  sys_app: { name: 'string', scope: 'string', version: 'string', active: 'boolean', js_level: 'string' },
};

/**
 * A read-only instance: the dictionary for the schema check, and the installed
 * application rows by table. `installed` maps sys_app / sys_store_app to rows;
 * `appReadError` makes the application read fail.
 */
function instanceSdk({ installed = {}, appReadError = null } = {}) {
  const calls = [];
  const sdk = {
    async listStrict(table, params) {
      const query = String(params.get('sysparm_query') || '');
      calls.push({ table, query });
      if (table === 'sys_db_object') {
        const name = query.replace(/^name=/, '');
        return DICTIONARY[name] ? [{ name }] : [];
      }
      if (table === 'sys_dictionary') {
        const names = (query.match(/^nameIN([^^]+)/)?.[1] || '').split(',');
        return names.flatMap(name => Object.entries(DICTIONARY[name] || {})
          .map(([element, type]) => ({ name, element, internal_type: type, reference: '' })));
      }
      if (table === 'sys_app' || table === 'sys_store_app') {
        if (appReadError) throw appReadError;
        return installed[table] ?? [];
      }
      throw new Error(`unexpected read of ${table}`);
    },
    async rawRequest() {
      calls.push({ table: 'raw' });
      throw new Error('a build must never write');
    },
  };
  return { sdk, calls };
}

async function build(args, sdk) {
  const { yargs } = await import('../src/cli-adapter.js');
  const { appCmd } = await import('../src/commands/app.js');
  const reports = [];
  const app = {
    sdk,
    requireInstance: () => {},
    getEffectiveInstance: () => INSTANCE,
    ok: (data, opts) => { reports.push({ data, opts }); },
    config: { profiles: {}, activeProfile: null },
  };
  await yargs(['app', 'build', ...args]).strictCommands().strictOptions()
    .option('json', { type: 'boolean' }).option('format', { type: 'string' })
    .option('get', { type: 'string' })
    .option('profile', { type: 'string' }).option('instance', { type: 'string' })
    .command(appCmd(handler => argv => handler(argv, app)))
    .fail((message, error) => { throw error || new Error(message); }).parse();
  return reports.at(-1);
}

function outDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsn-app-version-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('a converted update-set build at the installed version warns that the commit is not an upgrade', async t => {
  const root = writeAppProject(t, happyProjectSpec({
    appYaml: UPDATE_SET_APP_JS, records: { 'sys_app/demo-app': APP_ROW },
  }));
  const out = path.join(outDir(t), 'demo.xml');
  const { sdk, calls } = instanceSdk({
    installed: { sys_app: [{ sys_id: APP_SYS_ID, scope: 'x_1_demo', version: '1.0.0' }] },
  });

  const report = await build(['--dir', root, '--out', out, '--check-schema', '--json'], sdk);

  assert.deepEqual(report.data.app_version, {
    status: 'not_higher',
    project: '1.0.0',
    installed: '1.0.0',
    installed_table: 'sys_app',
    set_in: ['app.js', 'records/sys_app/demo-app.json'],
  });
  const warning = report.data.warnings.find(line => /not higher/.test(line));
  assert.ok(warning, JSON.stringify(report.data.warnings));
  assert.match(warning, /1\.0\.0 is not higher than the installed 1\.0\.0/);
  assert.match(warning, /will not be an upgrade/);
  assert.match(warning, /records\/sys_app\/demo-app\.json/);
  assert.match(warning, /package\.json/);
  // The update-set build prints data.warnings after its summary, as it already
  // does for the "no app version ships" warning.
  assert.ok(fs.existsSync(out), 'a warning still builds the artifact');
  assert.ok(calls.some(call => call.table === 'sys_app' && call.query === 'scope=x_1_demo'));
  assert.equal(calls.some(call => call.table === 'raw'), false);
});

test('a package build compares versions as numbers, so 1.2.3 is not higher than 1.10.0', async t => {
  const root = writeAppProject(t, happyProjectSpec({ appYaml: PACKAGE_APP_JS }));
  const out = path.join(outDir(t), 'demo.zip');
  const { sdk } = instanceSdk({
    installed: { sys_app: [{ sys_id: APP_SYS_ID, scope: 'x_1_demo', version: '1.10.0' }] },
  });

  const report = await build(['--dir', root, '--out', out, '--check-schema', '--json'], sdk);

  assert.equal(report.data.app_version.status, 'not_higher');
  assert.equal(report.data.app_version.installed, '1.10.0');
  assert.deepEqual(report.data.app_version.set_in, ['app.js']);
  assert.ok(report.data.warnings.some(line => /1\.2\.3 is not higher than the installed 1\.10\.0.*app\.version in app\.js/.test(line)),
    JSON.stringify(report.data.warnings));
});

test('a higher version is an upgrade, and a store app is read when no sys_app row exists', async t => {
  const root = writeAppProject(t, happyProjectSpec({ appYaml: PACKAGE_APP_JS }));
  const out = path.join(outDir(t), 'demo.zip');
  const { sdk, calls } = instanceSdk({
    installed: { sys_store_app: [{ sys_id: APP_SYS_ID, scope: 'x_1_demo', version: '1.2.2' }] },
  });

  const report = await build(['--dir', root, '--out', out, '--check-schema', '--json'], sdk);

  assert.equal(report.data.app_version.status, 'upgrade');
  assert.equal(report.data.app_version.installed_table, 'sys_store_app');
  assert.equal(report.data.warnings, undefined, 'an upgrade carries no warning');
  assert.match(report.opts.summary, /app version 1\.2\.3 is higher than the installed 1\.2\.2 \(sys_store_app\)/);
  assert.deepEqual(calls.filter(call => /app$/.test(call.table)).map(call => call.table), ['sys_app', 'sys_store_app']);
});

test('an unreadable application row is reported and the build still succeeds', async t => {
  const root = writeAppProject(t, happyProjectSpec({ appYaml: PACKAGE_APP_JS }));
  const out = path.join(outDir(t), 'demo.zip');
  const denied = Object.assign(new Error('Read access denied for sys_app'), { status: 403 });
  const { sdk } = instanceSdk({ appReadError: denied });

  const report = await build(['--dir', root, '--out', out, '--check-schema', '--json'], sdk);

  assert.equal(report.data.app_version.status, 'unknown');
  assert.match(report.data.app_version.reason, /Read access denied for sys_app/);
  assert.match(report.opts.summary, /app version: not compared with the instance \(Read access denied/);
  assert.ok(fs.existsSync(out));
});
