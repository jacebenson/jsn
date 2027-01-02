import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const cli = fileURLToPath(new URL('../bin/jsn.js', import.meta.url));

function runWithModuleTrace(args) {
  const directory = fs.mkdtempSync(path.join(process.cwd(), '.tmp-command-loading-'));
  const home = path.join(directory, 'home');
  fs.mkdirSync(home, { recursive: true });
  const modulesPath = path.join(directory, 'modules.json');
  const preload = path.join(directory, 'trace.mjs');
  fs.writeFileSync(preload, `import module from 'node:module';
import fs from 'node:fs';
const urls = new Set();
module.registerHooks({
  load(url, context, nextLoad) {
    if (url.startsWith('file:')) urls.add(url);
    return nextLoad(url, context);
  },
});
process.on('exit', () => fs.writeFileSync(${JSON.stringify(modulesPath)}, JSON.stringify([...urls])));
`);
  const env = Object.fromEntries(Object.entries(process.env)
    .filter(([name]) => !/^(SN_|SERVICENOW_|JSN_)/i.test(name)));
  Object.assign(env, {
    PATH: '', HOME: home, USERPROFILE: home,
    XDG_CONFIG_HOME: path.join(home, '.config'), XDG_CACHE_HOME: path.join(home, '.cache'),
    JSN_DATA_HOME: path.join(home, '.jsn'),
    JSN_NO_VERSION_CHECK: '1', JSN_NO_SKILL_CHECK: '1', JSN_NO_PROMPTS: '1',
  });
  try {
    const result = spawnSync(process.execPath, ['--import', pathToFileURL(preload).href, cli, ...args], {
      cwd: directory, env, encoding: 'utf8', timeout: 15000,
    });
    const loaded = fs.existsSync(modulesPath) ? JSON.parse(fs.readFileSync(modulesPath, 'utf8')) : [];
    return { ...result, loaded };
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

test('columns help and list help load the columns module without the unrelated simple-command barrel', () => {
  for (const args of [['columns', '--help'], ['columns', 'list', '--help']]) {
    const result = runWithModuleTrace(args);
    assert.equal(result.status, 0, `${args.join(' ')}: ${result.stderr}`);
    assert.equal(result.stderr, '', args.join(' '));
    assert.match(result.stdout, /^Usage: jsn columns/);
    const loaded = result.loaded.map(url => url.replaceAll('\\', '/'));
    assert.ok(loaded.some(url => url.endsWith('/src/commands/columns.js')), 'the columns module is loaded');
    assert.equal(loaded.some(url => url.endsWith('/src/commands/_simple.js')), false, 'columns does not load the shared _simple barrel');
    assert.equal(loaded.some(url => url.endsWith('/src/commands/actions.js')), false, 'unrelated command modules stay unloaded');
  }
});
