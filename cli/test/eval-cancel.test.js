// jsn eval cancels its background script on the instance when it stops
// waiting (client timeout or Ctrl-C), through cancel_my_transaction.do in the
// same session. No instance: the SDK's session, CSRF and transport are stubbed.

import { describe, it } from 'node:test';
import assert from 'node:assert';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { SDKClient } from '../src/sdk.js';
import { evalCmd } from '../src/commands/eval.js';
import { makeApp } from './support/app-test-helpers.js';
import { wrapHandler } from './support/command-test-helpers.js';

const BASE = 'https://test.service-now.com';
const COOKIES = 'JSESSIONID=s1; glide_user_route=n1';
const CANCELING = `<?xml version="1.0" encoding="UTF-8"?><xml><message text="  Canceling: ${BASE}/sys.scripts.do">  Canceling: ${BASE}/sys.scripts.do</message></xml>`;
const NOTHING = '<?xml version="1.0" encoding="UTF-8"?><xml><message text="All transactions have completed, nothing to cancel">All transactions have completed, nothing to cancel</message></xml>';
const CANCELLED = 'Transaction cancelled - cancelled by user request';

// A script that runs until the cancel reaches it, then its own request ends
// with the platform's cancellation line, as dev485581 did on 25 Nov 2026.
function runningScript() {
  let end;
  const done = new Promise(resolve => { end = resolve; });
  return { run: () => done, cancel: () => { setImmediate(() => end(CANCELLED)); return CANCELING; } };
}

function scriptClient({ run, cancel, timeout = 20 }) {
  const client = new SDKClient(BASE, { getCredentials: async () => ({ auth_method: 'basic', username: 'u', password: 'p' }) }, { timeout });
  const calls = { posts: [], cancels: [] };
  client._warmSession = async () => COOKIES;
  client._getScriptsPageCSRF = async () => 'ck';
  client.rawRequest = async (endpoint, opts) => {
    if (endpoint === `${BASE}/sys.scripts.do`) { calls.posts.push({ opts }); return run(calls); }
    if (endpoint.includes('/cancel_my_transaction.do')) { calls.cancels.push({ endpoint, opts }); return cancel(calls); }
    throw new Error(`unexpected request ${endpoint}`);
  };
  return { client, calls };
}

function assertOneCancelInSession(calls) {
  assert.strictEqual(calls.cancels.length, 1);
  assert.strictEqual(calls.cancels[0].endpoint, `${BASE}/cancel_my_transaction.do?sysparm_output=xml`);
  assert.strictEqual(calls.cancels[0].opts.headers.Cookie, COOKIES);
}

describe('eval cancels its background script when it stops waiting', () => {
  it('a timeout sends exactly one cancel in the same session and reports the confirmed cancel', async () => {
    const { client, calls } = scriptClient(runningScript());
    await assert.rejects(client.executeScript('while (true) {}', '', { timeout: 20 }), (error) => {
      assert.strictEqual(error.code, 'network_error');
      assert.match(error.message, /still running after \d+s; it was cancelled on the instance \(Transaction cancelled - cancelled by user request\)/);
      assert.strictEqual(error.cancel.status, 'cancelled');
      return true;
    });
    assertOneCancelInSession(calls);
    // The script's own request stays open past the deadline to carry the platform's answer.
    assert.ok(calls.posts[0].opts.timeout > 20);
  });

  it('Ctrl-C sends exactly one cancel in the same session and reports the confirmed cancel', async () => {
    const controller = new AbortController();
    const script = runningScript();
    const { client, calls } = scriptClient({ ...script, timeout: 60000, run: () => { setImmediate(() => controller.abort()); return script.run(); } });
    await assert.rejects(client.executeScript('while (true) {}', '', { signal: controller.signal }), (error) => {
      assert.strictEqual(error.code, 'interrupted');
      assert.match(error.message, /^Interrupted while the background script was running; it was cancelled on the instance/);
      assert.strictEqual(error.cancel.status, 'cancelled');
      return true;
    });
    assertOneCancelInSession(calls);
  });

  it('a normal finish sends no cancel, even when Ctrl-C comes after it', async () => {
    const controller = new AbortController();
    const { client, calls } = scriptClient({ run: async () => '<PRE>*** Script: done</PRE>', cancel: () => assert.fail('no cancel') });
    assert.strictEqual(await client.executeScript('gs.print("done")', '', { signal: controller.signal }), '*** Script: done');
    controller.abort();
    await new Promise(resolve => setTimeout(resolve, 40));
    assert.strictEqual(calls.cancels.length, 0);
  });

  it('a failed cancel is reported as failed, never as cancelled', async () => {
    const { client, calls } = scriptClient({ run: () => new Promise(() => {}), cancel: async () => { throw new Error('Network error: fetch failed'); } });
    await assert.rejects(client.executeScript('while (true) {}', '', { timeout: 20 }), (error) => {
      assert.match(error.message, /the cancel request failed \(Network error: fetch failed\), so it may still be running/);
      assert.doesNotMatch(error.message, /was cancelled/);
      assert.strictEqual(error.cancel.status, 'failed');
      return true;
    });
    assertOneCancelInSession(calls);
  });

  it('an unreadable cancel answer is reported as failed', async () => {
    const { client, calls } = scriptClient({ run: () => new Promise(() => {}), cancel: async () => '<html>login.do</html>' });
    await assert.rejects(client.executeScript('while (true) {}', '', { timeout: 20 }), (error) => error.cancel.status === 'failed');
    assertOneCancelInSession(calls);
  });

  it('a cancel the platform does not confirm is reported as not confirmed', async () => {
    // The script finished on its own between the deadline and the cancel.
    let finished;
    const { client, calls } = scriptClient({ run: () => new Promise(resolve => { finished = resolve; }), cancel: () => { finished('<PRE>*** Script: done</PRE>'); return NOTHING; } });
    await assert.rejects(client.executeScript('gs.print("done")', '', { timeout: 20 }), (error) => {
      assert.match(error.message, /the cancel was not confirmed \(instance answered: All transactions have completed, nothing to cancel\)/);
      assert.doesNotMatch(error.message, /was cancelled/);
      assert.strictEqual(error.cancel.status, 'not_confirmed');
      return true;
    });
    assertOneCancelInSession(calls);
  });

  it('an acknowledged cancel whose script request never ends is not confirmed', async () => {
    let fail;
    const { client, calls } = scriptClient({ run: () => new Promise((_resolve, reject) => { fail = reject; }), cancel: async () => { setImmediate(() => fail(new Error('Network error: Request timed out'))); return CANCELING; } });
    await assert.rejects(client.executeScript('while (true) {}', '', { timeout: 20 }), (error) => error.cancel.status === 'not_confirmed');
    assertOneCancelInSession(calls);
  });

  it('keeps the process alive while it waits for the platform\'s answer, and lets go once it has it', async () => {
    // A script request left pending after its own abort holds nothing open (a 50s-timeout background script on a PDI
    // exited 0 after 68s with no output, 26 Nov 2026), so a wait Node does not count lets the stop go unreported.
    const timers = () => process.getActiveResourcesInfo().filter(resource => resource === 'Timeout').length;
    let end;
    const { client, calls } = scriptClient({ run: () => new Promise(resolve => { end = resolve; }), cancel: async () => CANCELING });
    const before = timers();
    const stopped = client.executeScript('while (true) {}', '', { timeout: 20 }).catch(error => error);
    while (!calls.cancels.length) await new Promise(resolve => setImmediate(resolve));
    await new Promise(resolve => setImmediate(resolve));
    assert.strictEqual(timers(), before + 1);
    end(CANCELLED);
    assert.strictEqual((await stopped).cancel.status, 'cancelled');
    assert.strictEqual(timers(), before);
  });

  it('closes the script\'s own request once the stop is reported, so a failed command can end', async (t) => {
    // A failed command ends when the event loop drains; the open request would hold it for the rest of its timeout.
    const seen = [];
    let scriptClosed;
    const closed = new Promise(resolve => { scriptClosed = resolve; });
    const server = http.createServer((req, res) => {
      seen.push(`${req.method} ${req.url.split('?')[0]}`);
      if (req.url.startsWith('/sys.scripts.do')) { req.socket.once('close', scriptClosed); return; }
      res.writeHead(200, { 'Content-Type': req.url.startsWith('/cancel_my_transaction.do') ? 'text/html' : 'application/json' });
      res.end(req.url.startsWith('/cancel_my_transaction.do') ? '<html>login.do</html>' : '{"result":[]}');
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => { server.closeAllConnections(); server.close(); });
    const client = new SDKClient(`http://127.0.0.1:${server.address().port}`, { getCredentials: async () => ({ auth_method: 'basic', username: 'u', password: 'p' }) }, { timeout: 5000 });
    client._warmSession = async () => COOKIES;
    client._getScriptsPageCSRF = async () => 'ck';
    const error = await client.executeScript('while (true) {}', '', { timeout: 20 }).catch(e => e);
    assert.strictEqual(error.cancel.status, 'failed');
    assert.strictEqual(await Promise.race([closed.then(() => 'closed'), new Promise(resolve => setTimeout(resolve, 2000, 'open'))]), 'closed');
    assert.deepStrictEqual(seen.filter(line => !line.includes('angular.do')), ['POST /sys.scripts.do', 'GET /cancel_my_transaction.do']);
  });

  it('Ctrl-C before the script is sent posts nothing and cancels nothing', async () => {
    const controller = new AbortController();
    controller.abort();
    const { client, calls } = scriptClient({ run: () => assert.fail('no post'), cancel: () => assert.fail('no cancel') });
    await assert.rejects(client.executeScript('gs.print(1)', '', { signal: controller.signal }), /Interrupted before the background script was sent; nothing ran/);
    assert.strictEqual(calls.posts.length + calls.cancels.length, 0);
  });

  it('waits a bounded time for the platform\'s answer after the cancel, whatever the timeout is', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const controller = new AbortController();
    const { client, calls } = scriptClient({ run: () => { setImmediate(() => controller.abort()); return new Promise(() => {}); }, cancel: async () => CANCELING });
    let result;
    client.executeScript('while (true) {}', '', { timeout: 600000, signal: controller.signal }).catch(error => { result = error; });
    let seconds = 0;
    while (!result && seconds < 600) { await new Promise(resolve => setImmediate(resolve)); t.mock.timers.tick(1000); seconds++; }
    assert.strictEqual(result.cancel.status, 'not_confirmed');
    assert.ok(seconds <= 20, `waited ${seconds}s`);
    assertOneCancelInSession(calls);
  });

  it('a caller that passes no signal still cancels at its own timeout', async () => {
    // The transport fails on its own if no cancel arrives, as it did before the fix.
    let end;
    const { client, calls } = scriptClient({
      run: () => new Promise((resolve, reject) => {
        end = resolve;
        setTimeout(reject, 100, new Error('Network error: Request timed out'));
      }),
      cancel: () => { setImmediate(() => end(CANCELLED)); return CANCELING; },
    });
    await assert.rejects(client.executeScript('FlowDesignerUtils.publishAll()', '', { timeout: 20 }), (error) => {
      assert.match(error.message, /still running after \d+s; it was cancelled on the instance/);
      assert.strictEqual(error.cancel.status, 'cancelled');
      return true;
    });
    assertOneCancelInSession(calls);
    // The request outlives the deadline so it can carry the cancel's answer.
    assert.ok(calls.posts[0].opts.timeout > 20);
  });

  it('a script the platform cancels on its own is never reported as success', async () => {
    const { client, calls } = scriptClient({ run: async () => 'Transaction cancelled - maximum execution time exceeded', cancel: () => assert.fail('no cancel') });
    await assert.rejects(client.executeScript('gs.sleep(1)', ''), /^Error: Background script was cancelled on the instance before it finished: Transaction cancelled - maximum execution time exceeded$/);
    assert.strictEqual(calls.cancels.length, 0);
  });

  it('a script that prints the platform\'s words among its own output still succeeds', async () => {
    const { client } = scriptClient({ run: async () => '<PRE>*** Script: 2 rows\nTransaction cancelled - cancelled by user request\nstep 3</PRE>', cancel: () => assert.fail('no cancel') });
    assert.strictEqual(await client.executeScript('gs.print(rows)', '', { timeout: 1000 }), '*** Script: 2 rows\nTransaction cancelled - cancelled by user request\nstep 3');
  });

  it('honours a longer per-call timeout', async () => {
    const { client, calls } = scriptClient({ run: () => new Promise(resolve => setTimeout(resolve, 60, '<PRE>*** Script: slow</PRE>')), cancel: () => assert.fail('no cancel') });
    assert.strictEqual(await client.executeScript('gs.sleep(60)', '', { timeout: 1000 }), '*** Script: slow');
    assert.strictEqual(calls.cancels.length, 0);
  });
});

describe('jsn eval --timeout and Ctrl-C', () => {
  const app = (executeScript) => makeApp({
    sdk: {
      executeScript,
      // jsn eval calls runBackgroundScript for the execution id; the real SDK's
      // executeScript delegates to it, so the double mirrors that shape.
      runBackgroundScript: async (...args) => ({ output: await executeScript(...args), execution_id: null }),
    },
    mutationContext: { scope: 'x_app', application_id: 'app1' },
  });

  it('passes --timeout to executeScript in milliseconds', async () => {
    const seen = [];
    const cmd = evalCmd(wrapHandler);
    await cmd.handler({ app: app(async (_s, _scope, opts) => { seen.push(opts.timeout); return 'ok'; }), script: 'gs.print(1)', timeout: 120 });
    assert.deepStrictEqual(seen, [120000]);
  });

  // The CLI checks --timeout before the write-context guard, so a bad value never reaches
  // auth or a prompt. The instance does not exist; reaching it would be an auth or network error.
  const cli = (args) => spawnSync('node', [path.resolve('bin/jsn.js'), ...args], {
    encoding: 'utf-8',
    env: { ...process.env, JSN_NO_VERSION_CHECK: '1', JSN_NO_SKILL_CHECK: '1', XDG_CONFIG_HOME: fs.mkdtempSync(path.join(os.tmpdir(), 'jsn-eval-cancel-')), SERVICENOW_INSTANCE_URL: 'https://nonexistent.invalid', SERVICENOW_USERNAME: 'fake', SERVICENOW_PASSWORD: 'fake' },
  });

  for (const timeout of ['0', '-5', '1.5', '86401']) {
    it(`rejects --timeout ${timeout} as a usage error before the write-context guard`, () => {
      const r = cli(['eval', `--timeout=${timeout}`, '--script', 'gs.print(1)', '--expect-scope', 'x_app', '--expect-update-set', 'abc']);
      assert.strictEqual(r.status, 2, r.stdout + r.stderr);
      assert.match(r.stdout + r.stderr, /usage_error/);
      assert.match(r.stdout + r.stderr, /--timeout must be a whole number of seconds from 1 to 86400/);
    });
  }

  it('waits 30 seconds by default', () => {
    assert.match(cli(['eval', '--help']).stdout, /--timeout +Seconds to wait for the script before jsn cancels it on the instance\s+\(outside --repl, Ctrl-C cancels it too\) \[number\] \[default: 30\]/);
  });

  it('Ctrl-C while the script runs aborts the signal given to executeScript, and the handler is removed after', async () => {
    const before = process.listenerCount('SIGINT');
    const writes = [];
    const write = process.stderr.write;
    process.stderr.write = (chunk) => { writes.push(String(chunk)); return true; };
    try {
      const cmd = evalCmd(wrapHandler);
      await assert.rejects(cmd.handler({
        app: app(async (_s, _scope, opts) => {
          process.emit('SIGINT');
          assert.strictEqual(opts.signal.aborted, true);
          throw new Error('stopped');
        }),
        script: 'while (true) {}',
      }), /stopped/);
    } finally {
      process.stderr.write = write;
    }
    assert.match(writes.join(''), /Cancelling the background script on the instance/);
    assert.strictEqual(process.listenerCount('SIGINT'), before);
  });
});
