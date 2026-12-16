import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Readable } from 'node:stream';
import { loopbackCredentialArgs, loopbackFixtureEnv } from './support/loopback-credential-fixture.mjs';
import { usersCmd } from '../src/commands/users.js';
import { isMutationCommand } from '../src/mutations.js';
import { makeApp } from './support/app-test-helpers.js';
import { captureCommands, findCommand, findHandler, wrapHandler } from './support/command-test-helpers.js';

const commands = captureCommands(usersCmd(wrapHandler));
const handler = findHandler(commands, 'password');
const userId = 'a'.repeat(32);
const secret = 'S3cret!Passw0rd#2026';
const field = (value, display = value) => ({ value, display_value: display });
const user = (extra = {}) => ({
  sys_id: field(userId), user_name: field('temp.user'), name: field('Temp User'), active: field('true'), locked_out: field('false'),
  password_needs_reset: field('true'), failed_attempts: field('0'), last_login_time: field(''), web_service_access_only: field('false'),
  internal_integration_user: field('false'), ...extra,
});
const changed = (extra = {}) => user({ password_needs_reset: field('false'), ...extra });

function fixture({ reads = [[user()], [changed()]], updateError, verify = { verified: true, status: 200 }, verifyError } = {}) {
  const calls = [];
  let n = 0;
  const sdk = {
    list: async (table, params) => {
      const query = Object.fromEntries(params);
      calls.push(['list', table, query]);
      return reads[Math.min(n++, reads.length - 1)];
    },
    update: async (table, id, data, opts) => {
      calls.push(['update', table, id, data, opts]);
      if (updateError) throw updateError;
      return {};
    },
    verifyBasicAuth: async (args) => {
      calls.push(['verifyBasicAuth', args]);
      if (verifyError) throw verifyError;
      return verify;
    },
  };
  return { calls, app: makeApp({ sdk }) };
}

async function withStdin(text, run) {
  const original = Object.getOwnPropertyDescriptor(process, 'stdin');
  Object.defineProperty(process, 'stdin', { value: Readable.from([Buffer.from(text)]), configurable: true });
  try {
    return await run();
  } finally {
    Object.defineProperty(process, 'stdin', original);
  }
}

const writes = calls => calls.filter(call => call[0] === 'update');
const verifies = calls => calls.filter(call => call[0] === 'verifyBasicAuth');

describe('users password', () => {
  it('registers a mutating password subcommand', () => {
    assert.ok(findCommand(commands, 'password'));
    assert.equal(isMutationCommand({ _: ['users', 'password'] }), true);
  });

  it('previews without --yes, naming the change and writing nothing', async () => {
    const { calls, app } = fixture();
    await handler({ app, identifier: 'temp.user', passwordStdin: true, yes: false, profile: 'dev', instance: 'https://dev.example.com' });
    assert.equal(calls.length, 1);
    assert.equal(calls[0][0], 'list');
    assert.deepEqual(writes(calls), []);
    assert.deepEqual(verifies(calls), []);
    const { data, opts } = app.lastOk;
    assert.equal(data.dry_run, true);
    assert.deepEqual(data.password_needs_reset, { from: 'true', to: 'false' });
    assert.equal(data.rerun, 'jsn users password temp.user --password-stdin --yes --profile dev --instance https://dev.example.com');
    assert.equal(opts.summary, 'Dry run: would set a password for temp.user; nothing written');
    assert.match(data._formatted, /Would set a password for temp\.user \(Temp User\) and clear password_needs_reset; nothing written/);
  });

  it('refuses a missing --password-stdin or unsafe identifier before any request', async () => {
    for (const args of [
      { identifier: 'temp.user', passwordStdin: false, yes: true },
      { identifier: 'x^ORactive=true', passwordStdin: true, yes: true },
      { identifier: 'temp*', passwordStdin: true, yes: true },
    ]) {
      const { calls, app } = fixture();
      await assert.rejects(handler({ app, ...args }), undefined, JSON.stringify(args));
      assert.deepEqual(calls, []);
      assert.deepEqual(app.outputCalls, []);
    }
  });

  it('--yes writes through input display values, sets password_needs_reset=false, verifies Basic Auth, and never prints the secret', async () => {
    const { calls, app } = fixture();
    await withStdin(`${secret}\n`, () => handler({ app, identifier: 'temp.user', passwordStdin: true, yes: true }));
    assert.deepEqual(writes(calls), [['update', 'sys_user', userId,
      { user_password: secret, password_needs_reset: 'false' }, { method: 'PATCH', inputDisplayValue: true }]]);
    assert.deepEqual(verifies(calls), [['verifyBasicAuth', { username: 'temp.user', password: secret, sysID: userId }]]);
    const { data, opts } = app.lastOk;
    assert.equal(data.dry_run, false);
    assert.equal(data.password_set, true);
    assert.equal(data.password_needs_reset, 'false');
    assert.deepEqual(data.basic_auth, { verified: true, status: 200 });
    assert.equal(opts.summary, 'Set password for temp.user; Basic Auth verified');
    const visible = JSON.stringify(data) + JSON.stringify(opts) + data._formatted;
    assert.doesNotMatch(visible, new RegExp(secret.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    assert.doesNotMatch(visible, /user_password/);
  });

  it('surfaces write failures, unconfirmed flags and failed Basic Auth without reporting success or the secret', async () => {
    const echoed = Object.assign(new Error(`Rejected {"user_password":"${secret}"}`), { status: 400 });
    const denied = fixture({ updateError: echoed });
    await withStdin(secret, () => assert.rejects(
      handler({ app: denied.app, identifier: 'temp.user', passwordStdin: true, yes: true }),
      error => !String(error.message).includes(secret),
    ));
    assert.deepEqual(denied.app.outputCalls, []);

    const resetPending = fixture({ reads: [[user()], [user()]] });
    await withStdin(secret, () => assert.rejects(
      handler({ app: resetPending.app, identifier: 'temp.user', passwordStdin: true, yes: true }),
      /password_needs_reset is true/,
    ));
    assert.deepEqual(resetPending.app.outputCalls, []);
    assert.deepEqual(verifies(resetPending.calls), []);

    const wrong = fixture({ verify: { verified: false, status: 401, reason: 'Basic auth credentials rejected' } });
    await withStdin(secret, () => assert.rejects(
      handler({ app: wrong.app, identifier: 'temp.user', passwordStdin: true, yes: true }),
      /Basic Auth verification failed[\s\S]*snc_basic_auth_api_access/,
    ));
    assert.deepEqual(wrong.app.outputCalls, []);
  });

  it('real CLI blocks a read-only profile with no request and verifies the write path and secret redaction', async () => {
    const calls = [];
    const expectedAuth = `Basic ${Buffer.from(`temp.user:${secret}`).toString('base64')}`;
    let passwordNeedsReset = 'true';
    const server = createServer(async (req, res) => {
      const url = new URL(req.url, 'http://fixture.invalid');
      let body = '';
      for await (const chunk of req) body += chunk;
      const entry = { method: req.method, pathname: url.pathname, query: url.search, body: req.method === 'PATCH' ? JSON.parse(body) : undefined,
        authorization: req.headers.authorization || '' };
      calls.push(entry);
      if (req.method === 'PATCH' && url.pathname === `/api/now/table/sys_user/${userId}`) {
        entry.passwordNeedsReset = passwordNeedsReset;
        passwordNeedsReset = 'false';
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ result: {} }));
        return;
      }
      if (req.method === 'GET' && url.pathname === `/api/now/table/sys_user/${userId}`) {
        const isProbe = url.searchParams.get('sysparm_fields') === 'sys_id' && url.searchParams.get('sysparm_limit') === '1';
        const authorized = !isProbe || req.headers.authorization === expectedAuth;
        res.statusCode = authorized ? 200 : 401;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ result: authorized ? { sys_id: userId } : { error: { message: 'Authentication rejected' } } }));
        return;
      }
      const row = url.pathname === '/api/now/table/sys_user'
        ? [user({ password_needs_reset: field(passwordNeedsReset) })] : [];
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ result: row }));
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'jsn-users-password-')));
    fs.mkdirSync(path.join(dir, 'servicenow'));
    const instance = `http://127.0.0.1:${server.address().port}`;
    fs.writeFileSync(path.join(dir, 'servicenow/config.json'), JSON.stringify({
      default_profile: 'rw', profiles: {
        rw: { instance_url: instance, auth_method: 'basic', read_only: false },
        ro: { instance_url: instance, auth_method: 'basic', read_only: true },
      },
    }));
    const env = loopbackFixtureEnv({ HOME: dir, XDG_CONFIG_HOME: dir, XDG_CACHE_HOME: dir, JSN_DATA_HOME: path.join(dir, 'data'), SN_USERNAME: 'fixture', SN_PASSWORD: 'fixture-secret', JSN_NO_VERSION_CHECK: '1', JSN_NO_SKILL_CHECK: '1', JSN_NO_HEADER: '1', JSN_NO_PROMPTS: '1' });
    const cli = fileURLToPath(new URL('../bin/jsn.js', import.meta.url));
    const run = (args, input) => new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [...loopbackCredentialArgs, cli, 'users', 'password', ...args], { cwd: dir, env });
      let stdout = '', stderr = '';
      child.stdout.setEncoding('utf8');
      child.stderr.setEncoding('utf8');
      child.stdout.on('data', chunk => { stdout += chunk; });
      child.stderr.on('data', chunk => { stderr += chunk; });
      const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error(`timed out: ${args.join(' ')}`)); }, 20000);
      child.on('error', error => { clearTimeout(timer); reject(error); });
      child.on('close', status => { clearTimeout(timer); resolve({ status, stdout, stderr }); });
      child.stdin.end(input ?? '');
    });
    try {
      const refused = await run(['temp.user', '--yes', '--profile', 'ro', '--json'], secret);
      assert.notEqual(refused.status, 0);
      assert.match(`${refused.stdout}${refused.stderr}`, /read-only/i);
      assert.deepEqual(calls, []);

      const preview = await run(['temp.user', '--profile', 'rw'], '');
      assert.equal(preview.status, 0, preview.stderr);
      assert.equal(JSON.parse(preview.stdout).data.dry_run, true);
      assert.equal(calls.filter(call => call.method === 'PATCH').length, 0);

      const result = await run(['temp.user', '--password-stdin', '--yes', '--profile', 'rw', '--json'], `${secret}\n`);
      assert.equal(result.status, 0, result.stderr);
      assert.doesNotMatch(result.stdout + result.stderr, new RegExp(secret.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
      const data = JSON.parse(result.stdout).data;
      assert.equal(data.basic_auth.verified, true);
      const patch = calls.find(call => call.method === 'PATCH');
      assert.equal(patch.pathname, `/api/now/table/sys_user/${userId}`);
      assert.equal(patch.query, '?sysparm_input_display_value=true');
      assert.deepEqual(patch.body, { user_password: secret, password_needs_reset: 'false' });
      const probe = calls.find(call => call.pathname === `/api/now/table/sys_user/${userId}` && call.authorization === expectedAuth);
      assert.ok(probe, JSON.stringify(calls));
      assert.equal(calls.filter(call => call.method === 'PATCH').length, 1);
    } finally {
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
