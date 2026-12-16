// #1126 native packed-artifact smoke pilot.
//
// This is workflow-only tooling (not part of the distributed npm package). It
// exercises the packed @jacebenson/jsn artifact on the current native OS
// matrix without touching a live ServiceNow instance, personal profiles,
// host keyrings or the repository's existing required checks.
//
// The loopback fixture is synthetic and read-only. Every credential, config,
// cache and data path lives inside a task-owned temporary directory whose name
// also contains spaces and Unicode to exercise real filesystem paths.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawn, spawnSync } from 'node:child_process';
import { gunzipSync } from 'node:zlib';

const { SaxesParser } = createRequire(new URL('../../cli/package.json', import.meta.url))('saxes');

export const SMOKE_SCHEMA_VERSION = 1;
export const EXPERIMENT = '1126-native-packed-smoke';

const APP_ID = 'a'.repeat(32);
const INCLUDE_ID = 'b'.repeat(32);
const INCIDENT_ID = 'c'.repeat(32);
const USER_ONE_ID = '1'.repeat(32);
const USER_TWO_ID = '2'.repeat(32);
const ROLE_ID = '4'.repeat(32);

export const FIXTURE = Object.freeze({
  appId: APP_ID,
  includeId: INCLUDE_ID,
  incidentId: INCIDENT_ID,
  scope: 'x_1_smoke',
  appName: 'Smoke App 测试',
  appVersion: '1.0.0',
  description: 'Smoke 测试 | description',
  script: '// Smoke 测试 | pipe\r\nvar SmokeHelper = Class.create();\r\nSmokeHelper.prototype.run = function () {\r\n  return "a | b"; // 中文 é\r\n};\r\n',
  restValue: 'Smoke | 测试\r\nline two',
  usernameOne: 'smoke-one',
  passwordOne: 'smoke-one-secret',
  usernameTwo: 'smoke-two',
  passwordTwo: 'smoke-two-secret',
});

const REQUIRED_ENTRIES = Object.freeze([
  'package/package.json',
  'package/bin/jsn.js',
  'package/src/cli.js',
  'package/README.md',
  'package/LICENSE',
]);

const EXPECTED_TREE_FILES = Object.freeze([
  'app.js',
  'records/sys_script_include/SmokeHelper.js',
]);

class SmokeFailure extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'SmokeFailure';
    this.code = code;
  }
}

export function parseSmokeArgs(argv = []) {
  const options = {};
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    if (flag !== '--report-dir' && flag !== '--cli-dir') {
      throw new Error(`Unknown argument: ${flag}`);
    }
    const value = argv[index + 1];
    if (!value || value.startsWith('--')) throw new Error(`${flag} requires a path`);
    const key = flag === '--report-dir' ? 'reportDir' : 'cliDir';
    if (options[key] !== undefined) throw new Error(`${flag} was given twice`);
    options[key] = path.resolve(value);
    index += 1;
  }
  if (options.reportDir === undefined) {
    options.reportDir = path.resolve(process.env.JSN_NATIVE_SMOKE_REPORT_DIR
      || path.join(os.tmpdir(), 'jsn-native-smoke-report'));
  }
  if (options.cliDir === undefined) {
    options.cliDir = path.resolve(fileURLToPath(new URL('../../cli/', import.meta.url)));
  }
  return options;
}

// Read the actual tar headers so a path regression in `npm pack` is caught even
// when npm's own manifest metadata looks right.
export function readTarballEntries(bytes) {
  const tar = gunzipSync(bytes);
  const entries = [];
  let offset = 0;
  while (offset + 512 <= tar.length) {
    const header = tar.subarray(offset, offset + 512);
    if (header.every(byte => byte === 0)) break;
    const rawName = header.toString('utf8', 0, 100).replace(/\0.*$/s, '');
    const rawPrefix = header.toString('utf8', 345, 500).replace(/\0.*$/s, '');
    const name = rawPrefix ? `${rawPrefix}/${rawName}` : rawName;
    const sizeText = header.toString('ascii', 124, 136).replace(/\0.*$/s, '').trim();
    const size = sizeText ? Number.parseInt(sizeText, 8) : 0;
    if (!name || !Number.isSafeInteger(size) || size < 0) {
      throw new SmokeFailure('tarball_parse', 'Packed archive contained an unreadable tar header.');
    }
    entries.push(name);
    offset += 512 + Math.ceil(size / 512) * 512;
  }
  if (!entries.length) throw new SmokeFailure('tarball_empty', 'Packed archive contained no entries.');
  return entries;
}

export function validateTarballEntries(entries) {
  const errors = [];
  if (!Array.isArray(entries) || entries.length === 0) {
    return ['packed archive has no entries'];
  }
  const present = new Set(entries);
  for (const entry of entries) {
    const value = String(entry);
    const normalized = value.replaceAll('\\', '/');
    if (!normalized.startsWith('package/') || normalized.startsWith('/') || /^[A-Za-z]:/.test(normalized)) {
      errors.push(`unsafe path entry outside package/: ${value}`);
      continue;
    }
    const inner = normalized.slice('package/'.length);
    const parts = inner.split('/');
    if (parts.some(part => part === '..' || part === '.' || part === '')) {
      errors.push(`unsafe path traversal entry: ${value}`);
      continue;
    }
    if (/^(\.github|scripts|test)(\/|$)/.test(inner)) {
      errors.push(`forbidden tooling/test entry in package: ${value}`);
    }
  }
  for (const required of REQUIRED_ENTRIES) {
    if (!present.has(required)) errors.push(`missing required package entry: ${required}`);
  }
  return [...new Set(errors)];
}

function listFiles(root) {
  const files = [];
  const visit = directory => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const full = path.join(directory, entry.name);
      const relative = path.relative(root, full).split(path.sep).join('/');
      if (entry.isSymbolicLink()) {
        files.push({ relative, symlink: true });
      } else if (entry.isDirectory()) {
        visit(full);
      } else if (entry.isFile()) {
        files.push({ relative, symlink: false });
      } else {
        files.push({ relative, symlink: false, unusual: true });
      }
    }
  };
  if (!fs.existsSync(root)) return files;
  visit(root);
  return files;
}

export function verifyDownloadedTree(root, expected = {}) {
  const errors = [];
  const script = expected.script ?? FIXTURE.script;
  const description = expected.description ?? FIXTURE.description;
  if (!fs.existsSync(root)) return [`app project directory is missing`];
  const actual = listFiles(root);
  const names = new Set(actual.map(item => item.relative));
  for (const item of actual) {
    if (item.symlink) errors.push(`unexpected symlink in downloaded tree: ${item.relative}`);
  }
  for (const wanted of EXPECTED_TREE_FILES) {
    if (!names.has(wanted)) errors.push(`missing downloaded tree file: ${wanted}`);
  }
  for (const name of names) {
    if (!EXPECTED_TREE_FILES.includes(name)) errors.push(`unexpected file in downloaded tree: ${name}`);
  }

  const recordPath = path.join(root, 'records', 'sys_script_include', 'SmokeHelper.js');
  if (fs.existsSync(recordPath)) {
    const recordText = fs.readFileSync(recordPath, 'utf8');
    const separator = script.endsWith('\r\n') ? '\r\n' : '\n';
    const expectedRecordText = `${script ? `${script}${separator}` : ''}export default {\n`
      + `  "sys_id": ${JSON.stringify(FIXTURE.includeId)},\n`
      + `  "table": "sys_script_include",\n`
      + `  "fields": {\n`
      + `    access: "package_private",\n`
      + `    active: "true",\n`
      + `    description: ${JSON.stringify(description)},\n`
      + `    name: "SmokeHelper",\n`
      + `  },\n`
      + `  "script": SmokeHelper,\n`
      + `};\n`;
    if (recordText !== expectedRecordText) {
      errors.push('downloaded record content mismatch in records/sys_script_include/SmokeHelper.js');
    }
  }

  const appJsPath = path.join(root, 'app.js');
  if (fs.existsSync(appJsPath)) {
    const appJs = fs.readFileSync(appJsPath, 'utf8');
    if (!appJs.includes(FIXTURE.scope)) errors.push('app.js does not declare the fixture scope');
    if (!appJs.includes(FIXTURE.appId)) errors.push('app.js does not declare the fixture app sys_id');
    if (!appJs.includes(FIXTURE.appVersion)) errors.push('app.js does not declare the fixture version');
  }
  return errors;
}

function parseRecordUpdatePayload(payload) {
  const parser = new SaxesParser({ xmlns: false });
  const stack = [];
  const records = [];
  let currentRecord = null;
  let fieldName = null;
  let table = '';
  parser.on('doctype', () => { throw new Error('DOCTYPE is not allowed'); });
  parser.on('opentag', tag => {
    stack.push(tag.name);
    if (stack.length === 1) {
      if (tag.name !== 'record_update') throw new Error('expected record_update payload');
      table = tag.attributes.table || '';
    } else if (stack.length === 2) {
      if (records.length > 0) throw new Error('unexpected extra record in update payload');
      currentRecord = { name: tag.name, action: tag.attributes.action || 'platform_default', fields: {} };
      records.push(currentRecord);
    } else if (stack.length === 3) {
      fieldName = tag.name;
      if (currentRecord) {
        if (Object.hasOwn(currentRecord.fields, fieldName)) {
          throw new Error(`duplicate XML field ${fieldName}`);
        }
        currentRecord.fields[fieldName] = '';
      }
    } else {
      throw new Error('nested payload elements are not expected in the smoke fixture');
    }
  });
  parser.on('text', value => {
    if (stack.length === 3 && currentRecord && fieldName) currentRecord.fields[fieldName] += value;
  });
  parser.on('cdata', value => {
    if (stack.length === 3 && currentRecord && fieldName) currentRecord.fields[fieldName] += value;
  });
  parser.on('closetag', () => {
    if (stack.length === 3) fieldName = null;
    if (stack.length === 2) currentRecord = null;
    stack.pop();
  });
  parser.write(payload).close();
  return { table, records };
}

export function parseUpdateSetXml(xml) {
  const parser = new SaxesParser({ xmlns: false });
  const stack = [];
  const sets = [];
  const updates = [];
  let current = null;
  parser.on('doctype', () => { throw new Error('DOCTYPE is not allowed'); });
  parser.on('opentag', tag => {
    stack.push(tag.name);
    if (stack.length === 1) {
      if (tag.name !== 'unload') throw new Error('expected unload root');
    } else if (stack.length === 2) {
      if (!['sys_remote_update_set', 'sys_update_xml'].includes(tag.name)) {
        throw new Error(`unexpected envelope record ${tag.name}`);
      }
      current = { kind: tag.name, fields: {} };
    } else if (stack.length === 3) {
      if (!current) throw new Error('unexpected envelope field');
      if (Object.hasOwn(current.fields, tag.name)) throw new Error(`duplicate envelope field ${tag.name}`);
      current.fields[tag.name] = '';
    } else {
      throw new Error('unexpected nested envelope element');
    }
  });
  parser.on('text', value => {
    if (stack.length === 3 && current) current.fields[stack[2]] += value;
  });
  parser.on('cdata', value => {
    if (stack.length === 3 && current) current.fields[stack[2]] += value;
  });
  parser.on('closetag', () => {
    if (stack.length === 2 && current) {
      (current.kind === 'sys_remote_update_set' ? sets : updates).push(current.fields);
      current = null;
    }
    stack.pop();
  });
  parser.write(xml).close();
  return { sets, updates };
}

export function verifyXmlOutput(xml, expected = {}) {
  const errors = [];
  const expectedAppId = expected.appId ?? FIXTURE.appId;
  const expectedScope = expected.scope ?? FIXTURE.scope;
  const expectedSetName = expected.updateSetName ?? FIXTURE.appName;
  const expectedTable = expected.table ?? 'sys_script_include';
  const expectedSysId = expected.sysId ?? FIXTURE.includeId;
  const expectedScript = expected.script ?? FIXTURE.script;
  const expectedDescription = expected.description ?? FIXTURE.description;
  let parsed;
  try {
    parsed = parseUpdateSetXml(xml);
  } catch (error) {
    return [`invalid XML: ${error.message}`];
  }
  if (parsed.sets.length !== 1) {
    errors.push(`expected one sys_remote_update_set, found ${parsed.sets.length}`);
  }
  const set = parsed.sets[0];
  if (set) {
    if (set.name !== expectedSetName) errors.push(`update set name mismatch: ${JSON.stringify(set.name)}`);
    if (set.state !== 'loaded') errors.push(`update set state mismatch: ${JSON.stringify(set.state)}`);
    if (set.application !== expectedAppId) errors.push(`update set application mismatch: ${JSON.stringify(set.application)}`);
    if (set.application_scope !== expectedScope) errors.push(`update set scope mismatch: ${JSON.stringify(set.application_scope)}`);
  }
  if (!parsed.updates.length) {
    errors.push('missing sys_update_xml update member');
  } else if (parsed.updates.length !== 1) {
    errors.push(`expected one sys_update_xml update member, found ${parsed.updates.length}`);
  }
  let matched = false;
  for (const update of parsed.updates) {
    if (!update.payload) {
      errors.push('update member has no payload');
      continue;
    }
    let payload;
    try {
      payload = parseRecordUpdatePayload(update.payload);
    } catch (error) {
      errors.push(`invalid update payload XML: ${error.message}`);
      continue;
    }
    if (payload.table !== expectedTable) continue;
    if (payload.records.length !== 1) {
      errors.push(`expected one payload record, found ${payload.records.length}`);
      continue;
    }
    const record = payload.records.find(entry => entry.name === expectedTable && entry.fields.sys_id === expectedSysId);
    if (!record) continue;
    matched = true;
    if (record.fields.name !== 'SmokeHelper') errors.push('XML record name mismatch');
    if (record.fields.description !== expectedDescription) errors.push('XML record description mismatch');
    if (!Object.hasOwn(record.fields, 'script')) errors.push('XML record missing script field');
    else if (record.fields.script !== expectedScript) errors.push('XML record script content mismatch');
  }
  if (!matched) {
    errors.push(`missing XML update payload for ${expectedTable} ${expectedSysId}`);
  }
  return errors;
}

export function resolveNpm({ execPath = process.execPath, env = process.env, platform = process.platform } = {}) {
  const candidates = [];
  const add = candidate => {
    if (candidate && !candidates.includes(candidate)) candidates.push(candidate);
  };
  if (env.npm_execpath) add(env.npm_execpath);
  const execDir = path.dirname(execPath);
  add(path.join(execDir, 'node_modules', 'npm', 'bin', 'npm-cli.js'));
  add(path.join(execDir, '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'));
  add(path.join(execDir, '..', 'libexec', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'));
  const pathValue = env.PATH || env.Path || env.path || '';
  for (const dir of pathValue.split(path.delimiter).filter(Boolean)) {
    add(path.join(dir, 'node_modules', 'npm', 'bin', 'npm-cli.js'));
    add(path.join(dir, '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'));
    add(path.join(dir, '..', 'libexec', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'));
    try {
      const npmExecutable = path.join(dir, platform === 'win32' ? 'npm.cmd' : 'npm');
      if (fs.existsSync(npmExecutable)) {
        const real = fs.realpathSync(npmExecutable);
        if (/npm-cli\.js$/i.test(real)) add(real);
      }
    } catch { /* directory or symlink unreadable; keep probing */ }
  }
  for (const candidate of candidates) {
    if (!/npm-cli\.js$/i.test(candidate)) continue;
    try {
      if (fs.statSync(candidate).isFile()) {
        return { command: execPath, prefixArgs: [candidate] };
      }
    } catch { /* not this candidate */ }
  }
  throw new SmokeFailure('npm_cli_unavailable',
    `Could not locate npm-cli.js near ${execPath} or on PATH; install npm or run the smoke from an environment exposing npm's npm-cli.js. No shell fallback is used.`);
}

export function installedShimPath(installDir, platform = process.platform) {
  return path.join(installDir, 'node_modules', '.bin', platform === 'win32' ? 'jsn.cmd' : 'jsn');
}

export function shimInvocation(shimPath, args = [], options = {}) {
  const platform = options.platform ?? process.platform;
  if (platform !== 'win32') {
    return { command: shimPath, args: [...args], windowsVerbatimArguments: false };
  }
  const comSpec = options.comSpec || process.env.ComSpec || 'cmd.exe';
  const quote = token => {
    const text = String(token);
    return /[\s"&|<>^()%!]/.test(text) ? `"${text.replaceAll('"', '\\"')}"` : text;
  };
  const commandLine = [shimPath, ...args].map(quote).join(' ');
  return {
    command: comSpec,
    args: ['/d', '/s', '/c', `"${commandLine}"`],
    windowsVerbatimArguments: true,
  };
}

const HOST_NETWORK_KEY = /^(?:HTTP_PROXY|HTTPS_PROXY|ALL_PROXY|NO_PROXY|NODE_EXTRA_CA_CERTS|NODE_TLS_REJECT_UNAUTHORIZED|SSL_CERT_FILE|SSL_CERT_DIR|REQUESTS_CA_BUNDLE|CURL_CA_BUNDLE|NODE_USE_ENV_PROXY)$/i;
const NPM_NETWORK_KEY = /^npm_config_(?:registry|proxy|https_proxy|http_proxy|noproxy|no_proxy|cafile|strict_ssl|offline|prefer_offline|fetch_retries|fetch_timeout|maxsockets)$/i;

export function isolatedEnvironment(taskRoot, baseEnv = process.env) {
  const home = path.join(taskRoot, 'home');
  const temp = path.join(taskRoot, 'tmp');
  const env = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (/^(SN_|SERVICENOW_|JSN_|npm_)/i.test(key)) continue;
    if (['NODE_OPTIONS', 'BW_SESSION', 'INIT_CWD'].includes(key)) continue;
    if (HOST_NETWORK_KEY.test(key)) continue;
    env[key] = value;
  }
  const pathKey = Object.keys(env).find(key => key.toLowerCase() === 'path') || 'PATH';
  const currentPath = env[pathKey] || '';
  env[pathKey] = currentPath
    ? `${path.dirname(process.execPath)}${path.delimiter}${currentPath}`
    : path.dirname(process.execPath);
  return {
    ...env,
    HOME: home,
    USERPROFILE: home,
    XDG_CONFIG_HOME: path.join(home, '.config'),
    XDG_CACHE_HOME: path.join(home, '.cache'),
    JSN_DATA_HOME: path.join(home, '.jsn'),
    JSN_HERMES_BASE_DIR: path.join(taskRoot, 'hermes-base'),
    APPDATA: path.join(home, 'AppData', 'Roaming'),
    LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
    TMP: temp,
    TEMP: temp,
    TMPDIR: temp,
    DBUS_SESSION_BUS_ADDRESS: 'unix:path=/nonexistent-jsn-smoke-bus',
    JSN_NO_VERSION_CHECK: '1',
    JSN_NO_SKILL_CHECK: '1',
    JSN_NO_DOCS_CHECK: '1',
    JSN_NO_PROMPTS: '1',
    JSN_NO_SESSION_CACHE: '1',
    JSN_ALWAYS_WARM_SESSION: '0',
    NO_COLOR: '1',
    NO_PROXY: '127.0.0.1,localhost',
    no_proxy: '127.0.0.1,localhost',
    npm_config_cache: path.join(home, '.npm'),
    npm_config_update_notifier: 'false',
    npm_config_fund: 'false',
    npm_config_audit: 'false',
  };
}

export function installEnvironment(cliEnv, baseEnv = process.env) {
  const env = { ...cliEnv };
  for (const [key, value] of Object.entries(baseEnv)) {
    if (HOST_NETWORK_KEY.test(key) || NPM_NETWORK_KEY.test(key)) env[key] = value;
  }
  return env;
}

function redactText(value, secrets) {
  let text = String(value ?? '');
  for (const [needle, replacement] of secrets) {
    if (!needle) continue;
    text = text.split(needle).join(replacement);
  }
  return text;
}

function runProcess(command, args, options = {}) {
  const started = Date.now();
  const result = spawnSync(command, args, {
    cwd: options.cwd,
    env: options.env,
    encoding: 'utf8',
    timeout: options.timeoutMs ?? 30000,
    maxBuffer: 16 * 1024 * 1024,
    windowsHide: true,
    windowsVerbatimArguments: options.windowsVerbatimArguments === true,
  });
  const durationMs = Date.now() - started;
  if (result.error) {
    throw new SmokeFailure('process_error', `process failed to start or timed out: ${result.error.message}`);
  }
  return {
    status: result.status,
    stdout: result.stdout || '',
    stderr: result.stderr || '',
    durationMs,
  };
}

function runProcessAsync(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: options.env,
      windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    const limit = 16 * 1024 * 1024;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, options.timeoutMs ?? 30000);
    const fail = error => {
      clearTimeout(timer);
      reject(new SmokeFailure('process_error', `process failed to start: ${error.message}`));
    };
    child.on('error', fail);
    child.stdout.on('data', chunk => {
      stdout += chunk;
      if (stdout.length > limit) child.kill('SIGKILL');
    });
    child.stderr.on('data', chunk => {
      stderr += chunk;
      if (stderr.length > limit) child.kill('SIGKILL');
    });
    child.on('close', status => {
      clearTimeout(timer);
      if (timedOut) {
        reject(new SmokeFailure('process_timeout', 'CLI process timed out.'));
        return;
      }
      if (stdout.length > limit || stderr.length > limit) {
        reject(new SmokeFailure('process_output', 'CLI output exceeded the bounded limit.'));
        return;
      }
      resolve({ status, stdout, stderr, durationMs: Date.now() - started });
    });
  });
}

function parseJsonOutput(result, label) {
  try {
    return JSON.parse(result.stdout);
  } catch {
    throw new SmokeFailure('json_output', `${label} did not return parseable JSON.`);
  }
}

function unwrapCell(value) {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return value.value ?? value.display_value ?? '';
  }
  return value ?? '';
}

function startFixtureServer(stepName = () => 'unknown') {
  const accounts = new Map([
    [FIXTURE.usernameOne, FIXTURE.passwordOne],
    [FIXTURE.usernameTwo, FIXTURE.passwordTwo],
  ]);
  const tables = {
    sys_app: [{
      sys_id: APP_ID,
      name: FIXTURE.appName,
      scope: FIXTURE.scope,
      version: FIXTURE.appVersion,
      short_description: 'Synthetic | app',
    }],
    sys_scope: [],
    sys_repo_config: [],
    sys_update_version: [],
    sys_metadata: [{
      sys_id: INCLUDE_ID,
      sys_scope: APP_ID,
      sys_class_name: 'sys_script_include',
      sys_update_name: `sys_script_include_${INCLUDE_ID}`,
      sys_name: 'SmokeHelper',
    }],
    sys_db_object: [],
    sys_dictionary: [
      { sys_id: '5'.repeat(32), name: 'sys_script_include', element: 'name', internal_type: 'string', default_value: '', column_label: 'Name' },
      { sys_id: '6'.repeat(32), name: 'sys_script_include', element: 'description', internal_type: 'string', default_value: '', column_label: 'Description' },
      { sys_id: '7'.repeat(32), name: 'sys_script_include', element: 'script', internal_type: 'script_plain', default_value: '', column_label: 'Script' },
      { sys_id: '8'.repeat(32), name: 'sys_script_include', element: 'active', internal_type: 'boolean', default_value: 'true', column_label: 'Active' },
    ],
    sys_choice: [],
    sys_script_include: [{
      sys_id: INCLUDE_ID,
      name: 'SmokeHelper',
      active: 'true',
      access: 'package_private',
      description: FIXTURE.description,
      script: FIXTURE.script,
      sys_scope: APP_ID,
      sys_package: 'p'.repeat(32),
      sys_update_name: `sys_script_include_${INCLUDE_ID}`,
      sys_created_on: '2026-01-01 00:00:00',
      sys_updated_on: '2026-01-02 00:00:00',
      sys_mod_count: '1',
      api_name: 'x_1_smoke.SmokeHelper',
    }],
    sys_user: [
      { sys_id: USER_ONE_ID, user_name: FIXTURE.usernameOne, name: 'Smoke One 测试' },
      { sys_id: USER_TWO_ID, user_name: FIXTURE.usernameTwo, name: 'Smoke Two 测试' },
    ],
    sys_user_has_role: [{ sys_id: ROLE_ID, user: USER_ONE_ID, role: 'admin' }],
    incident: [{
      sys_id: INCIDENT_ID,
      number: 'INC001126',
      short_description: FIXTURE.restValue,
      description: 'spaces | unicode 测试 | CRLF\r\nsecond',
      state: '1',
    }],
  };
  const requests = [];
  const authRequests = [];
  const violations = [];
  const sessionCookie = user => `JSESSIONID=jsn-smoke-session-${user}`;
  const sessionToken = user => `jsn-smoke-token-${user}`;
  const userFromRequest = request => {
    const authorization = request.headers.authorization || '';
    if (authorization.startsWith('Basic ')) {
      const decoded = Buffer.from(authorization.slice('Basic '.length), 'base64').toString('utf8');
      const separator = decoded.indexOf(':');
      const username = decoded.slice(0, separator);
      const password = decoded.slice(separator + 1);
      if (accounts.get(username) === password) return username;
    }
    const cookie = request.headers.cookie || '';
    const match = cookie.match(/(?:^|;\s*)JSESSIONID=jsn-smoke-session-([^;]+)/);
    if (match && accounts.has(match[1])
      && request.headers['x-usertoken'] === sessionToken(match[1])) return match[1];
    return null;
  };
  const server = http.createServer(async (request, response) => {
    const url = new URL(request.url, 'http://127.0.0.1');
    const sendJson = (status, body, headers = {}) => {
      response.writeHead(status, { 'Content-Type': 'application/json', ...headers });
      response.end(JSON.stringify(body));
    };
    // Basic profiles first open the platform's UI session (POST /angular.do)
    // and then send authenticated read-only REST requests. This fixture accepts
    // only that authentication bootstrap POST and never any data mutation.
    if (request.method === 'POST' && url.pathname === '/angular.do') {
      let body = '';
      for await (const chunk of request) body += chunk;
      const params = new URLSearchParams(body);
      const type = url.searchParams.get('sysparm_type') || '';
      let user = null;
      if (type === 'view_form.login') {
        const username = params.get('user_name') || '';
        const password = params.get('user_password') || '';
        if (accounts.get(username) === password) user = username;
      } else if (type === 'get_user') {
        user = userFromRequest(request);
      }
      authRequests.push({ pathname: url.pathname, type, user });
      if (!user) {
        sendJson(200, { status: 'failure', message: 'fixture session login failed' });
        return;
      }
      sendJson(200, {
        session_token: sessionToken(user),
        status: 'success',
        message: 'Login successful',
      }, { 'Set-Cookie': `${sessionCookie(user)}; Path=/` });
      return;
    }
    const user = userFromRequest(request);
    requests.push({ method: request.method, pathname: url.pathname, user });
    if (request.method !== 'GET') {
      violations.push(`${stepName()}: non-GET ${request.method} ${url.pathname}`);
      sendJson(405, { error: { message: 'fixture data API is read-only' } });
      return;
    }
    if (!user) {
      violations.push(`unauthenticated ${url.pathname}`);
      sendJson(401, { error: { message: 'fixture authentication failed' } });
      return;
    }
    const params = url.searchParams;
    const query = params.get('sysparm_query') || '';
    const matches = row => {
      if (!query) return true;
      return query.split('^').filter(Boolean).every(clause => {
        if (/^ORDERBY/i.test(clause) || /^NQ$/i.test(clause)) return true;
        const match = clause.match(/^([A-Za-z0-9_.]+)(IN|=|LIKE|STARTSWITH)(.*)$/s);
        if (!match) return true;
        const [, field, operator, rawValue] = match;
        if (rawValue.includes('javascript:')) {
          if (field === 'user_name') return String(unwrapCell(row[field])) === user;
          return true;
        }
        if (field === 'role.name') return operator === '=' ? String(row.role ?? '') === rawValue : true;
        const value = String(unwrapCell(row[field]) ?? '');
        if (operator === '=') return value === rawValue;
        if (operator === 'IN') return rawValue.split(',').includes(value);
        if (operator === 'LIKE') return value.includes(rawValue);
        if (operator === 'STARTSWITH') return value.startsWith(rawValue);
        return true;
      });
    };
    const shaped = row => {
      if (params.get('sysparm_display_value') !== 'all') return row;
      const result = {};
      for (const [field, value] of Object.entries(row)) {
        if (field.startsWith('_')) continue;
        const text = String(value ?? '');
        result[field] = { value: text, display_value: text };
      }
      return result;
    };
    const tableMatch = url.pathname.match(/^\/api\/now\/table\/([A-Za-z0-9_]+)(?:\/([^/]+))?$/);
    if (tableMatch) {
      const [, table, sysId] = tableMatch;
      let rows = (tables[table] || []).filter(matches);
      if (sysId) rows = rows.filter(row => String(row.sys_id) === sysId);
      const limit = Number(params.get('sysparm_limit') ?? 0);
      const offset = Number(params.get('sysparm_offset') ?? 0) || 0;
      if (limit > 0) rows = rows.slice(offset, offset + limit);
      else if (offset > 0) rows = rows.slice(offset);
      sendJson(200, { result: rows.map(shaped) });
      return;
    }
    const statsMatch = url.pathname.match(/^\/api\/now\/stats\/([A-Za-z0-9_]+)$/);
    if (statsMatch) {
      const rows = (tables[statsMatch[1]] || []).filter(matches);
      sendJson(200, { result: { stats: { count: String(rows.length) } } });
      return;
    }
    violations.push(`unexpected endpoint ${url.pathname}`);
    sendJson(404, { error: { message: 'fixture has no such endpoint' } });
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      const { port } = server.address();
      resolve({
        origin: `http://127.0.0.1:${port}`,
        requests,
        authRequests,
        violations,
        close: () => new Promise(done => {
          server.closeAllConnections?.();
          server.close(() => done());
        }),
      });
    });
  });
}

export async function runSmoke(options = {}) {
  const cliDir = path.resolve(options.cliDir ?? fileURLToPath(new URL('../../cli/', import.meta.url)));
  const reportDir = path.resolve(options.reportDir
    ?? process.env.JSN_NATIVE_SMOKE_REPORT_DIR
    ?? path.join(os.tmpdir(), 'jsn-native-smoke-report'));
  const startedAt = new Date().toISOString();
  const started = Date.now();
  const report = {
    schemaVersion: SMOKE_SCHEMA_VERSION,
    experiment: EXPERIMENT,
    status: 'failed',
    startedAt,
    finishedAt: null,
    durationMs: 0,
    runtime: {
      platform: process.platform,
      arch: process.arch,
      node: process.version,
      runner: process.env.RUNNER_OS || process.platform,
    },
    artifact: null,
    steps: [],
    outcomes: {},
    summary: { total: 0, passed: 0, failed: 0, blocked: 0, unverified: 0, complete: false },
    timings: { totalMs: 0, steps: {} },
    cost: { metric: 'runner-wall-clock-proxy', totalMs: 0, runnerMinutes: 0, billingVerified: false },
  };
  let taskRoot;
  let server;
  let secrets = [];
  let credentialBaseline = null;
  let npm = null;
  let cliEnv = null;
  let npmEnv = null;
  let installed = null;
  const record = (outcome, status, details = {}) => {
    report.outcomes[outcome] = { status, ...details };
  };

  let activeStep = 'setup';
  const step = async (name, fn) => {
    activeStep = name;
    const stepStarted = Date.now();
    try {
      const value = await fn();
      const durationMs = Date.now() - stepStarted;
      report.steps.push({ name, status: 'passed', durationMs });
      report.timings.steps[name] = durationMs;
      return value;
    } catch (error) {
      const durationMs = Date.now() - stepStarted;
      report.steps.push({ name, status: 'failed', durationMs });
      report.timings.steps[name] = durationMs;
      if (!error.smokeStep) error.smokeStep = name;
      throw error;
    }
  };

  try {
    const realTmp = fs.realpathSync(os.tmpdir());
    taskRoot = fs.mkdtempSync(path.join(realTmp, 'jsn native smoke 测试 '));
    const home = path.join(taskRoot, 'home');
    const temp = path.join(taskRoot, 'tmp');
    const workCwd = path.join(taskRoot, 'cwd with spaces 测试');
    const shimCwd = path.join(taskRoot, 'unrelated shim cwd 测试');
    for (const directory of [
      home,
      path.join(home, '.config'),
      path.join(home, '.cache'),
      path.join(home, '.jsn'),
      path.join(home, 'AppData', 'Roaming'),
      path.join(home, 'AppData', 'Local'),
      temp,
      workCwd,
      shimCwd,
      path.join(taskRoot, 'hermes-base'),
    ]) fs.mkdirSync(directory, { recursive: true, mode: 0o700 });

    secrets = [
      [FIXTURE.passwordOne, '[redacted]'],
      [FIXTURE.passwordTwo, '[redacted]'],
      [taskRoot, '<run>'],
    ];
    cliEnv = isolatedEnvironment(taskRoot);
    npmEnv = installEnvironment(cliEnv);
    npm = resolveNpm();
    const globalConfigDir = path.join(home, '.config', 'servicenow');
    const configFile = path.join(globalConfigDir, 'config.json');
    const credentialsDir = path.join(globalConfigDir, 'credentials');
    const artifactsDir = path.join(taskRoot, 'pack artifacts');
    const installDir = path.join(taskRoot, 'isolated install');
    const projectDir = path.join(taskRoot, 'app tree 测试 spaces');
    const xmlFile = path.join(taskRoot, 'smoke update set 测试.xml');
    fs.mkdirSync(artifactsDir, { recursive: true });

    const cliPackage = JSON.parse(fs.readFileSync(path.join(cliDir, 'package.json'), 'utf8'));
    let tarballPath = '';

    const packed = await step('pack', async () => {
      const result = runProcess(npm.command, [
        ...npm.prefixArgs,
        'pack',
        '--json',
        '--ignore-scripts',
        '--pack-destination', artifactsDir,
      ], { cwd: cliDir, env: npmEnv, timeoutMs: 60000 });
      if (result.status !== 0) {
        throw new SmokeFailure('pack_failed', `npm pack failed with exit ${result.status}.`);
      }
      let parsed;
      try {
        parsed = JSON.parse(result.stdout);
      } catch {
        throw new SmokeFailure('pack_json', 'npm pack did not emit parseable JSON.');
      }
      const entry = Array.isArray(parsed)
        ? parsed[0]
        : (parsed && typeof parsed === 'object' && !parsed.name ? Object.values(parsed)[0] : parsed);
      if (!entry || entry.name !== cliPackage.name || entry.version !== cliPackage.version) {
        throw new SmokeFailure('pack_identity',
          `npm pack identity ${JSON.stringify(entry?.name)}@${JSON.stringify(entry?.version)} does not match cli/package.json ${cliPackage.name}@${cliPackage.version}.`);
      }
      const filename = path.basename(String(entry.filename || ''));
      if (!filename || filename !== entry.filename) {
        throw new SmokeFailure('pack_filename', 'npm pack returned an unsafe filename.');
      }
      tarballPath = path.join(artifactsDir, filename);
      if (!fs.existsSync(tarballPath)) throw new SmokeFailure('pack_missing', 'npm pack did not create the tarball.');
      const bytes = fs.readFileSync(tarballPath);
      if (bytes.length === 0 || bytes.length > 32 * 1024 * 1024) {
        throw new SmokeFailure('pack_size', 'packed tarball size is outside the bounded limit.');
      }
      const entries = readTarballEntries(bytes);
      const entryErrors = validateTarballEntries(entries);
      if (entryErrors.length) {
        throw new SmokeFailure('pack_entries', entryErrors.join('; '));
      }
      const artifact = {
        name: entry.name,
        version: entry.version,
        filename,
        bytes: bytes.length,
        sha256: createHash('sha256').update(bytes).digest('hex'),
        entries: entries.length,
        required_entries_present: !entryErrors.some(error => /missing required/.test(error)),
        experiment_files_excluded: !entryErrors.some(error => /forbidden tooling/.test(error)),
      };
      report.artifact = artifact;
      return { artifact, tarballPath, bytes };
    });

    installed = await step('install', async () => {
      const result = runProcess(npm.command, [
        ...npm.prefixArgs,
        'install',
        '--prefix', installDir,
        '--ignore-scripts',
        '--no-audit',
        '--no-fund',
        '--package-lock=false',
        tarballPath,
      ], { cwd: workCwd, env: npmEnv, timeoutMs: 180000 });
      if (result.status !== 0) {
        throw new SmokeFailure('install_failed', `isolated npm install failed with exit ${result.status}.`);
      }
      const packageRoot = path.join(installDir, 'node_modules', '@jacebenson', 'jsn');
      const packageFile = path.join(packageRoot, 'package.json');
      if (!fs.existsSync(packageFile)) {
        throw new SmokeFailure('install_missing', 'installed package directory is missing.');
      }
      const installedPackage = JSON.parse(fs.readFileSync(packageFile, 'utf8'));
      if (installedPackage.name !== packed.artifact.name || installedPackage.version !== packed.artifact.version) {
        throw new SmokeFailure('install_identity', 'installed package identity does not match the packed artifact.');
      }
      const relativeBin = typeof installedPackage.bin === 'string'
        ? installedPackage.bin
        : installedPackage.bin?.jsn;
      if (typeof relativeBin !== 'string' || !relativeBin) {
        throw new SmokeFailure('install_bin', 'installed package does not declare the jsn bin entry.');
      }
      const binPath = path.resolve(packageRoot, relativeBin);
      const relative = path.relative(packageRoot, binPath);
      if (relative.startsWith('..') || path.isAbsolute(relative)) {
        throw new SmokeFailure('install_bin_path', 'installed jsn bin resolves outside the package.');
      }
      let stat;
      try {
        stat = fs.lstatSync(binPath);
      } catch {
        throw new SmokeFailure('install_bin_missing', 'installed jsn bin file is missing.');
      }
      if (!stat.isFile()) throw new SmokeFailure('install_bin_type', 'installed jsn bin is not a regular file.');
      const shimPath = installedShimPath(installDir, process.platform);
      let shimStat;
      try {
        shimStat = fs.lstatSync(shimPath);
      } catch {
        throw new SmokeFailure('install_shim_missing', 'installed .bin/jsn shim is missing.');
      }
      if (process.platform === 'win32') {
        if (!shimStat.isFile()) {
          throw new SmokeFailure('install_shim_type', 'installed Windows .bin/jsn.cmd shim is not a regular file.');
        }
        const shimText = fs.readFileSync(shimPath, 'utf8');
        if (!shimText.includes('jsn.js')) {
          throw new SmokeFailure('install_shim_target', 'installed Windows .bin/jsn.cmd shim does not target the package bin.');
        }
      } else {
        if (!shimStat.isSymbolicLink() && !shimStat.isFile()) {
          throw new SmokeFailure('install_shim_type', 'installed .bin/jsn shim is not a symlink or file.');
        }
        let resolvedShim;
        let resolvedBin;
        try {
          resolvedShim = fs.realpathSync(shimPath);
          resolvedBin = fs.realpathSync(binPath);
        } catch {
          throw new SmokeFailure('install_shim_target', 'installed .bin/jsn shim cannot be resolved.');
        }
        if (resolvedShim !== resolvedBin) {
          throw new SmokeFailure('install_shim_target', 'installed .bin/jsn shim does not resolve to the package bin.');
        }
      }
      record('packed_install', 'passed', {
        artifact_entries: packed.artifact.entries,
        isolated: true,
        bin_shim_verified: true,
      });
      return { root: packageRoot, binPath, shimPath, version: installedPackage.version };
    });

    await step('invoke_installed_cli', async () => {
      const invocation = shimInvocation(installed.shimPath, ['version', '--json'], {
        platform: process.platform,
        comSpec: process.platform === 'win32' ? (cliEnv.ComSpec || cliEnv.COMSPEC || 'cmd.exe') : undefined,
      });
      const result = runProcess(invocation.command, invocation.args, {
        cwd: shimCwd,
        env: cliEnv,
        timeoutMs: 30000,
        windowsVerbatimArguments: invocation.windowsVerbatimArguments,
      });
      if (result.status !== 0) {
        throw new SmokeFailure('invoke_failed', `installed .bin/jsn shim exited ${result.status} for version --json.`);
      }
      const payload = parseJsonOutput(result, 'installed CLI version --json');
      if (payload?.ok !== true || payload?.data?.version !== installed.version) {
        throw new SmokeFailure('invoke_version',
          `installed CLI reported version ${JSON.stringify(payload?.data?.version)} instead of ${installed.version}.`);
      }
      record('invoke_installed_cli', 'passed', {
        version: payload.data.version,
        invoked_from: 'installed_bin_shim',
        shim_invoked: true,
        shim: process.platform === 'win32' ? 'node_modules/.bin/jsn.cmd' : 'node_modules/.bin/jsn',
        cwd_with_spaces_and_unicode: true,
      });
    });

    server = await startFixtureServer(() => activeStep);

    const runCliJson = async (args, { timeoutMs = 30000, extraEnv = {} } = {}) => {
      const result = await runProcessAsync(process.execPath, [installed.binPath, ...args], {
        cwd: workCwd,
        env: { ...cliEnv, ...extraEnv },
        timeoutMs,
      });
      if (result.status !== 0) {
        const parsed = (() => { try { return JSON.parse(result.stdout); } catch { return null; } })();
        const code = parsed?.code || `exit_${result.status}`;
        const message = redactText(parsed?.error || '', secrets);
        throw new SmokeFailure('cli_error', `${args[0]} ${args[1]} failed (${code})${message ? `: ${message}` : ''}.`);
      }
      const payload = parseJsonOutput(result, `jsn ${args.slice(0, 2).join(' ')}`);
      if (payload?.ok !== true) throw new SmokeFailure('cli_not_ok', `jsn ${args.slice(0, 2).join(' ')} returned ok:false.`);
      return payload;
    };

    const readConfig = () => JSON.parse(fs.readFileSync(configFile, 'utf8'));
    const credentialFiles = () => {
      if (!fs.existsSync(credentialsDir)) return [];
      return fs.readdirSync(credentialsDir).sort().map(name => {
        const full = path.join(credentialsDir, name);
        const stat = fs.lstatSync(full);
        return {
          name,
          full,
          stat,
          text: stat.isFile() && !stat.isSymbolicLink() ? fs.readFileSync(full, 'utf8') : '',
        };
      });
    };

    await step('fixture_accounts', async () => {
      const loginOne = await runCliJson([
        'auth', 'login', server.origin,
        '--name', 'smoke-one', '--basic', '--read-only',
        '--no-include-counts', '--confirm-deletes', '--make-default', '--json',
      ], {
        extraEnv: { SN_USERNAME: FIXTURE.usernameOne, SN_PASSWORD: FIXTURE.passwordOne },
      });
      if (loginOne.data?.authenticated !== true || loginOne.data?.username !== FIXTURE.usernameOne
        || loginOne.data?.profile !== 'smoke-one' || loginOne.data?.default !== true) {
        throw new SmokeFailure('login_one', 'first fixture account setup returned unexpected data.');
      }
      const loginTwo = await runCliJson([
        'auth', 'login', server.origin,
        '--name', 'smoke-two', '--basic', '--read-only',
        '--no-include-counts', '--confirm-deletes', '--json',
      ], {
        extraEnv: { SN_USERNAME: FIXTURE.usernameTwo, SN_PASSWORD: FIXTURE.passwordTwo },
      });
      if (loginTwo.data?.authenticated !== true || loginTwo.data?.username !== FIXTURE.usernameTwo
        || loginTwo.data?.profile !== 'smoke-two') {
        throw new SmokeFailure('login_two', 'second fixture account setup returned unexpected data.');
      }
      const switched = await runCliJson(['auth', 'switch', 'smoke-two', '--json']);
      if (switched.data?.active_profile !== 'smoke-two') {
        throw new SmokeFailure('switch_profile', 'auth switch did not report the selected profile.');
      }
      const config = readConfig();
      if (config.default_profile !== 'smoke-two' || config.profiles?.['smoke-two']?.username !== FIXTURE.usernameTwo
        || config.profiles?.['smoke-one']?.username !== FIXTURE.usernameOne) {
        throw new SmokeFailure('switch_config', 'profile switch was not persisted.');
      }
      const status = await runCliJson(['auth', 'status', '--local', '--json']);
      const selected = status.data?.profiles?.find(profile => profile.name === 'smoke-two');
      const other = status.data?.profiles?.find(profile => profile.name === 'smoke-one');
      if (!selected?.active || !selected?.default || other?.active || other?.default) {
        throw new SmokeFailure('switch_status', 'auth status --local did not report the switched profile as active.');
      }
      record('fixture_accounts', 'passed', {
        login_profiles: 2,
        switch_verified: true,
        remove_verified: false,
      });
    });

    await step('fixture_secret_ownership', async () => {
      const files = credentialFiles();
      if (files.length !== 2) {
        throw new SmokeFailure('secret_files', `expected two isolated credential files, found ${files.length}.`);
      }
      const configText = fs.readFileSync(configFile, 'utf8');
      for (const secret of [FIXTURE.passwordOne, FIXTURE.passwordTwo]) {
        if (configText.includes(secret)) {
          throw new SmokeFailure('secret_in_config', 'a fixture secret leaked into config.json.');
        }
      }
      let modesPrivate = true;
      let ownedByCurrentUser = true;
      for (const file of files) {
        if (file.stat.isSymbolicLink() || !file.stat.isFile()) {
          throw new SmokeFailure('secret_file_type', 'credential entry is not a regular file.');
        }
        if (process.platform !== 'win32') {
          if ((file.stat.mode & 0o777) !== 0o600) modesPrivate = false;
          const mode = fs.statSync(credentialsDir).mode & 0o777;
          if (mode !== 0o700) modesPrivate = false;
          if (typeof process.getuid === 'function' && file.stat.uid !== process.getuid()) ownedByCurrentUser = false;
        }
      }
      const storedText = files.map(file => file.text).join('\n');
      if (!storedText.includes(FIXTURE.passwordOne) || !storedText.includes(FIXTURE.passwordTwo)) {
        throw new SmokeFailure('secret_not_stored', 'fixture credentials were not stored in the isolated credential directory.');
      }
      if (!modesPrivate) throw new SmokeFailure('secret_mode', 'isolated credential paths are not private 0600/0700.');
      if (!ownedByCurrentUser) throw new SmokeFailure('secret_owner', 'isolated credential files are not owned by the current user.');
      credentialBaseline = { files: files.map(file => file.name), configText };
      record('fixture_secret_ownership', 'passed', {
        isolated: true,
        files: files.length,
        directoryPrivate: true,
        filesPrivate: process.platform === 'win32' ? 'not_applicable_windows_acl' : true,
        ownedByCurrentUser: process.platform === 'win32' ? 'not_applicable_windows_acl' : true,
        secretsAbsentFromConfig: true,
        removed: false,
      });
    });

    await step('loopback_rest_read', async () => {
      const result = await runCliJson([
        'records', 'list', '--table', 'incident', '--sys-id', INCIDENT_ID,
        '--fields', 'sys_id,number,short_description,description', '--no-count', '--json',
      ]);
      const records = result.data?.records;
      if (!Array.isArray(records) || records.length !== 1) {
        throw new SmokeFailure('rest_record_count', 'loopback record read did not return exactly one record.');
      }
      const row = records[0];
      if (row.sys_id !== INCIDENT_ID || row.number !== 'INC001126') {
        throw new SmokeFailure('rest_identity', 'loopback record identity did not match the fixture.');
      }
      if (row.short_description !== FIXTURE.restValue || row.description !== 'spaces | unicode 测试 | CRLF\r\nsecond') {
        throw new SmokeFailure('rest_value', 'loopback record payload was altered (spaces/Unicode/pipe/CRLF).');
      }
      const readUsers = server.requests
        .filter(request => request.pathname === '/api/now/table/incident')
        .map(request => request.user);
      if (!readUsers.includes(FIXTURE.usernameTwo)) {
        throw new SmokeFailure('rest_identity_profile', 'active switched profile credentials were not used for the REST read.');
      }
      record('loopback_rest_read', 'passed', {
        authenticated_as: FIXTURE.usernameTwo,
        method: 'GET',
        endpoint: 'table/incident',
        value_preserved: true,
        contains_spaces: true,
        contains_unicode: true,
        contains_crlf: true,
        contains_pipe: true,
      });
    });

    await step('app_download_tree', async () => {
      const switched = await runCliJson(['auth', 'switch', 'smoke-one', '--json']);
      if (switched.data?.active_profile !== 'smoke-one') {
        throw new SmokeFailure('switch_back', 'switching back to the first fixture profile failed.');
      }
      const pulled = await runCliJson([
        'app', 'pull', FIXTURE.scope, '--dir', projectDir, '--json',
      ], { timeoutMs: 60000 });
      if (pulled.data?.written_to_instance !== false || pulled.data?.scope !== FIXTURE.scope) {
        throw new SmokeFailure('app_pull_result', 'app pull did not report the expected read-only outcome.');
      }
      const errors = verifyDownloadedTree(projectDir);
      if (errors.length) throw new SmokeFailure('app_download_tree', errors.join('; '));
      const pullUsers = server.requests
        .filter(request => request.pathname.startsWith('/api/now/table/sys_app'))
        .map(request => request.user);
      if (!pullUsers.includes(FIXTURE.usernameOne)) {
        throw new SmokeFailure('app_pull_identity', 'app pull did not use the switched-back profile credentials.');
      }
      record('app_download_tree', 'passed', {
        files_verified: EXPECTED_TREE_FILES.length,
        isolated: true,
        root_with_spaces_and_unicode: true,
        read_only_on_instance: true,
      });
    });

    await step('xml_generation', async () => {
      const built = await runCliJson([
        'app', 'build', '--dir', projectDir, '--out', xmlFile, '--json',
      ], { timeoutMs: 60000 });
      if (built.data?.written_to_instance !== false || built.data?.backend !== 'update-set') {
        throw new SmokeFailure('xml_build_result', 'app build did not report the expected local update-set result.');
      }
      if (!fs.existsSync(xmlFile)) throw new SmokeFailure('xml_missing', 'app build did not write the XML artifact.');
      const xml = fs.readFileSync(xmlFile, 'utf8');
      const errors = verifyXmlOutput(xml);
      if (errors.length) throw new SmokeFailure('xml_verification', errors.join('; '));
      record('xml_generation', 'passed', {
        content_verified: true,
        backend: 'update-set',
        bytes: Buffer.byteLength(xml, 'utf8'),
        preserves_crlf: true,
        preserves_unicode_and_pipe: true,
        read_only_on_instance: true,
      });
    });

    await step('loopback_guard', async () => {
      if (server.violations.length) {
        throw new SmokeFailure('loopback_violation',
          `loopback fixture saw ${server.violations.length} violation(s): ${server.violations.slice(0, 5).join('; ')}`);
      }
      const allGet = server.requests.every(request => request.method === 'GET');
      const allAuthenticated = server.requests.every(request => Boolean(request.user));
      const allAuthBootstrapPosts = server.authRequests.every(request => request.pathname === '/angular.do');
      if (!allGet) throw new SmokeFailure('loopback_method', 'loopback fixture observed a non-GET data request.');
      if (!allAuthenticated) throw new SmokeFailure('loopback_auth', 'loopback fixture observed an unauthenticated data request.');
      if (!allAuthBootstrapPosts) throw new SmokeFailure('loopback_auth_path', 'loopback fixture observed an unexpected auth request.');
      const tables = [...new Set(server.requests.map(request => {
        const match = request.pathname.match(/^\/api\/now\/(?:table|stats)\/([A-Za-z0-9_]+)/);
        return match?.[1] || '';
      }).filter(Boolean))].sort();
      for (const table of ['sys_app', 'sys_metadata', 'sys_dictionary', 'sys_script_include', 'sys_user', 'incident']) {
        if (!tables.includes(table)) {
          throw new SmokeFailure('loopback_coverage', `loopback fixture was not exercised for ${table}.`);
        }
      }
      record('loopback_guard', 'passed', {
        all_get: true,
        all_api_requests_get: true,
        all_authenticated: true,
        auth_bootstrap_posts_only: true,
        auth_bootstrap_requests: server.authRequests.length,
        requests: server.requests.length,
        tables,
        violations: 0,
      });
    });

    await step('fixture_account_cleanup', async () => {
      const removedTwo = await runCliJson(['auth', 'remove', 'smoke-two', '--json']);
      if (removedTwo.data?.removed !== 'smoke-two') {
        throw new SmokeFailure('remove_two', 'auth remove did not remove the second fixture profile.');
      }
      let config = readConfig();
      if (config.profiles?.['smoke-two']) throw new SmokeFailure('remove_two_config', 'second fixture profile remains in config.');
      let files = credentialFiles();
      if (files.length !== 1 || files.some(file => file.text.includes(FIXTURE.passwordTwo))) {
        throw new SmokeFailure('remove_two_secret', 'second fixture credential was not deleted.');
      }
      if (!files.some(file => file.text.includes(FIXTURE.passwordOne))) {
        throw new SmokeFailure('remove_two_other', 'removing one profile damaged the other fixture credential.');
      }
      const removedOne = await runCliJson(['auth', 'remove', 'smoke-one', '--json']);
      if (removedOne.data?.removed !== 'smoke-one') {
        throw new SmokeFailure('remove_one', 'auth remove did not remove the first fixture profile.');
      }
      config = readConfig();
      if (config.profiles?.['smoke-one'] || config.profiles?.['smoke-two']) {
        throw new SmokeFailure('remove_one_config', 'fixture profiles remain in config after removal.');
      }
      files = credentialFiles();
      if (files.length !== 0) {
        throw new SmokeFailure('remove_one_secret', 'fixture credentials remain after profile removal.');
      }
      const remainingText = fs.existsSync(credentialsDir)
        ? files.map(file => file.text).join('\n')
        : '';
      for (const secret of [FIXTURE.passwordOne, FIXTURE.passwordTwo]) {
        if (remainingText.includes(secret)) {
          throw new SmokeFailure('remove_secret_scan', 'a fixture secret remains in the isolated credential directory.');
        }
      }
      if (credentialBaseline && credentialBaseline.files.length !== 2) {
        throw new SmokeFailure('remove_baseline', 'fixture credential baseline was incomplete.');
      }
      report.outcomes.fixture_accounts.remove_verified = true;
      report.outcomes.fixture_secret_ownership.removed = true;
      record('fixture_account_cleanup', 'passed', {
        profiles_removed: 2,
        credentials_removed: true,
        other_profile_preserved_until_removed: true,
      });
    });

    // Native provider features are explicitly out of this synthetic lane. The
    // current artifact stores isolated fixture credentials in private config
    // files; the host keyring/browser are never consulted or claimed as tested.
    record('native_keyring', 'blocked', {
      reason: 'The packed artifact uses isolated config-file credential storage on this revision; no native OS keyring backend is exercised, so native keyring secret ownership is unverified and the host keyring is not touched.',
    });
    record('browser_lifecycle', 'unverified', {
      reason: 'Synthetic smoke uses Basic auth against loopback; native browser launch/callback lifecycle requires an interactive desktop browser and was not exercised.',
    });

    report.status = 'passed';
  } catch (error) {
    report.status = 'failed';
    report.failure = {
      step: error.smokeStep || 'setup',
      code: error.code || 'smoke_failed',
      message: redactText(error.message || String(error), secrets),
    };
  } finally {
    if (server) await server.close().catch(() => {});
    if (taskRoot) {
      try { fs.rmSync(taskRoot, { recursive: true, force: true, maxRetries: 3 }); } catch { /* best effort */ }
    }
  }

  report.finishedAt = new Date().toISOString();
  report.durationMs = Date.now() - started;
  report.timings.totalMs = report.durationMs;
  report.cost = {
    metric: 'runner-wall-clock-proxy',
    totalMs: report.durationMs,
    runnerMinutes: Number((report.durationMs / 60000).toFixed(4)),
    billingVerified: false,
  };
  const outcomes = Object.values(report.outcomes);
  const passed = outcomes.filter(outcome => outcome.status === 'passed').length;
  const failedOutcomes = outcomes.filter(outcome => outcome.status === 'failed').length;
  const blocked = outcomes.filter(outcome => outcome.status === 'blocked').length;
  const unverified = outcomes.filter(outcome => outcome.status === 'unverified').length;
  const failedExtra = report.status === 'failed' && failedOutcomes === 0 ? 1 : 0;
  report.summary = {
    total: outcomes.length + failedExtra,
    passed,
    failed: failedOutcomes + failedExtra,
    blocked,
    unverified,
    complete: report.status === 'passed' && failedOutcomes === 0 && blocked === 0 && unverified === 0,
  };

  fs.mkdirSync(reportDir, { recursive: true, mode: 0o700 });
  const reportPath = path.join(reportDir, 'report.json');
  fs.writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`, { mode: 0o600 });
  if (process.env.GITHUB_STEP_SUMMARY) {
    const lines = [
      `### Native packed-artifact smoke (#1126): ${report.status.toUpperCase()}`,
      `- Artifact: ${report.artifact?.name || 'unavailable'} ${report.artifact?.version || ''}`,
      `- Platform: ${report.runtime.platform}/${report.runtime.arch}, Node ${report.runtime.node}`,
      `- Wall clock: ${report.durationMs} ms (runner-time proxy; no verified billing data)`,
      `- Required synthetic outcomes: ${passed} passed, ${failedOutcomes} failed; blocked ${blocked}, unverified ${unverified}`,
      ...report.steps.map(entry => `- ${entry.name}: ${entry.status} (${entry.durationMs} ms)`),
      ...outcomes.filter(outcome => outcome.status === 'blocked' || outcome.status === 'unverified')
        .map(outcome => `- ${outcome.status.toUpperCase()}: ${outcome.reason}`),
    ];
    try {
      fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${lines.join('\n')}\n`);
    } catch { /* summary is best effort */ }
  }
  return report;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const options = parseSmokeArgs(process.argv.slice(2));
    const report = await runSmoke(options);
    process.exitCode = report.status === 'passed' ? 0 : 1;
  } catch (error) {
    process.stderr.write(`native-smoke: ${error.message}\n`);
    process.exitCode = 1;
  }
}
