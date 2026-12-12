import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { credKey } from '../src/auth/credential-store.js';
import { recordsCmd } from '../src/commands/records.js';
import { findHandler } from './support/command-test-helpers.js';
import { makeApp } from './support/app-test-helpers.js';
import { SDKClient } from '../src/sdk.js';

const execute = promisify(execFile);
const CLI = fileURLToPath(new URL('../bin/jsn.js', import.meta.url));
const INC = '1'.repeat(32);
const TABLE_ID = 'd'.repeat(32);
const DICTIONARY_ID = 'e'.repeat(32);
const GCK = { auth_method: 'gck', username: 'fixture-user', access_token: 'fixture-gck-token', cookies: 'JSESSIONID=fixture' };
const TOKEN = { auth_method: 'token', username: 'fixture-user', access_token: 'fixture-access-token' };

// A loopback instance that records every request. The UI-session endpoints are
// present so a regression would reach them: the login POST answers like a
// failed UI login, and the upload form is available. The Table API answers the
// dictionary and incident reads the command makes before it needs a UI session.
async function fixture() {
  const requests = [];
  const server = createServer((request, response) => {
    const chunks = [];
    request.on('data', chunk => chunks.push(chunk));
    request.on('end', () => {
      const url = new URL(request.url, 'http://fixture.invalid');
      const body = Buffer.concat(chunks).toString('utf8');
      requests.push({ method: request.method, path: url.pathname, search: url.search, headers: request.headers, body });
      const send = (result, status = 200) => {
        response.writeHead(status, { 'Content-Type': 'application/json' });
        response.end(JSON.stringify({ result }));
      };
      if (url.pathname === '/angular.do') return send({ status: 'failed_login' });
      if (url.pathname === '/upload.do') { response.writeHead(403); return response.end('forbidden'); }
      if (url.pathname === '/sys_upload.do') { response.writeHead(200); return response.end('uploaded'); }
      if (url.pathname === '/api/now/table/sys_db_object') {
        const query = url.searchParams.get('sysparm_query') || '';
        return send(query === 'name=incident' ? [{ sys_id: TABLE_ID, name: 'incident', super_class: '' }] : []);
      }
      if (url.pathname === '/api/now/table/sys_dictionary') {
        return send([{ sys_id: DICTIONARY_ID, name: 'incident', element: 'short_description', internal_type: 'string', reference: '' }]);
      }
      if (url.pathname === `/api/now/table/incident/${INC}` && request.method !== 'GET') {
        return send({ sys_id: INC, number: 'INC0010001', short_description: 'fixture-updated' });
      }
      if (url.pathname === '/api/now/table/incident') {
        return send([{ sys_id: INC, number: 'INC0010001', short_description: 'fixture' }]);
      }
      return send([]);
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return { server, requests, instance: `http://127.0.0.1:${server.address().port}` };
}

const loginRequests = requests => requests.filter(request => request.path === '/angular.do');
const uploadRequests = requests => requests.filter(request => ['/upload.do', '/sys_upload.do'].includes(request.path));
const mutations = requests => requests.filter(request => ['POST', 'PUT', 'PATCH', 'DELETE'].includes(request.method));

function assertRefusalWasQuiet(requests) {
  assert.equal(loginRequests(requests).length, 0, 'no password login may be sent');
  assert.equal(uploadRequests(requests).length, 0, 'no XML upload may be sent');
  assert.equal(mutations(requests).length, 0, 'no record mutation may be sent');
}

function isolatedEnv(dir, instance) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(SN_|SERVICENOW_)/i.test(key)));
  return {
    ...env,
    HOME: dir,
    XDG_CONFIG_HOME: dir,
    XDG_CACHE_HOME: dir,
    JSN_DATA_HOME: path.join(dir, 'data'),
    JSN_NO_VERSION_CHECK: '1',
    JSN_NO_SKILL_CHECK: '1',
    JSN_NO_HEADER: '1',
    JSN_NO_PROMPTS: '1',
    JSN_NO_SESSION_CACHE: '1',
    SERVICENOW_INSTANCE_URL: instance,
  };
}

function seedGckProfile(dir, instance) {
  const configDir = path.join(dir, 'servicenow');
  fs.mkdirSync(path.join(configDir, 'credentials'), { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(configDir, 'config.json'), JSON.stringify({
    default_profile: 'gck', profiles: { gck: { instance_url: instance, username: 'fixture-user', auth_method: 'gck' } },
  }));
  fs.writeFileSync(path.join(configDir, 'credentials', `${credKey(instance, 'fixture-user')}.json`), JSON.stringify(GCK), { mode: 0o600 });
}

async function runCli(dir, args) {
  try {
    const result = await execute(process.execPath, [CLI, ...args], { cwd: dir, env: isolatedEnv(dir, ''), timeout: 15000 });
    return { code: 0, ...result };
  } catch (error) {
    return { code: error.code, stdout: error.stdout || '', stderr: error.stderr || '' };
  }
}

test('a gck profile refuses a metadata write before any password login, upload, or mutation', async t => {
  const fake = await fixture();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsn-metadata-session-'));
  t.after(async () => {
    fake.server.closeAllConnections();
    await new Promise(resolve => fake.server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  });
  seedGckProfile(dir, fake.instance);

  const result = await runCli(dir, [
    'records', 'update', '--profile', 'gck', '--table', 'incident', '--sys-id', INC,
    '--write-mode', 'metadata', '--yes', '-f', 'short_description=fixture-updated', '--json',
  ]);

  assert.equal(result.code, 1, result.stderr);
  const error = JSON.parse(result.stdout);
  assert.equal(error.ok, false);
  assert.equal(error.code, 'auth_error');
  assert.match(error.error, /no password/i);
  assert.match(error.hint, /glide\.user\.max_unlock_attempts/);
  assert.match(error.hint, /spends no login attempt/i);
  assert.match(error.hint, /jsn auth login|Import XML|import the XML manually/i);
  assert.match(error.hint, /--yes does not bypass/i);
  assertRefusalWasQuiet(fake.requests);
});

test('a gck profile keeps an ordinary Table API write on its cookie and user token', async t => {
  const fake = await fixture();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsn-metadata-session-'));
  t.after(async () => {
    fake.server.closeAllConnections();
    await new Promise(resolve => fake.server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  });
  seedGckProfile(dir, fake.instance);

  const result = await runCli(dir, [
    'records', 'update', '--profile', 'gck', '--table', 'incident', '--sys-id', INC,
    '-f', 'short_description=fixture-updated', '--json',
  ]);

  assert.equal(result.code, 0, result.stderr);
  const written = fake.requests.find(request => request.method === 'PUT' && request.path === `/api/now/table/incident/${INC}`);
  assert.ok(written, 'the Table API write must be sent');
  assert.equal(written.headers['x-usertoken'], GCK.access_token);
  assert.match(written.headers.cookie, /JSESSIONID=fixture/);
  assert.equal(written.headers.authorization, undefined, 'a gck write uses the browser session, not Basic');
  assert.equal(loginRequests(fake.requests).length, 0);
  assert.equal(uploadRequests(fake.requests).length, 0);
});

test('repeated passwordless metadata attempts never reach the login or upload endpoints', async t => {
  const fake = await fixture();
  t.after(async () => {
    fake.server.closeAllConnections();
    await new Promise(resolve => fake.server.close(resolve));
  });
  const handler = findHandler(recordsCmd(wrap => wrap), 'update');
  const argv = {
    table: 'incident', 'sys-id': INC, 'write-mode': 'metadata', yes: true,
    field: ['short_description=fixture-updated'], displayValues: undefined,
  };
  for (const credentials of [GCK, TOKEN]) {
    const sdk = new SDKClient(fake.instance, { getCredentials: async () => credentials });
    const app = makeApp({ instance: fake.instance, getEffectiveInstance: () => fake.instance });
    app.sdk = sdk;
    for (let attempt = 0; attempt < 2; attempt++) {
      await assert.rejects(handler({ ...argv }, app), error => {
        assert.equal(error.code, 'auth_error');
        assert.match(error.message, /no password/i);
        assert.match(error.hint, /glide\.user\.max_unlock_attempts/);
        return true;
      });
    }
  }
  assertRefusalWasQuiet(fake.requests);
});
