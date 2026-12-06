// A background script is not a REST transaction. The 60s default quota rule
// governs Table, Aggregate, Import Set and Attachment API transactions; a
// /sys.scripts.do script is bounded only by the platform's four-hour
// cancellation, so the REST default would cancel legitimate loads. Background
// scripts therefore get their own 300s default, and every command that runs one
// and tells the user to re-run with --timeout must actually accept that flag.

import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { SDKClient, BACKGROUND_SCRIPT_TIMEOUT_SECONDS } from '../src/sdk.js';
import { transformImportSet } from '../src/import-sets.js';
import { restoreDeletedRecord } from '../src/record-undelete.js';
import { applyRevert } from '../src/records/revert.js';
import { publishViaScript } from '../src/flow-publish.js';
import { executeReprocess } from '../src/events-reprocess.js';
import { importCmd } from '../src/commands/import.js';
import { recordsCmd } from '../src/commands/records.js';
import { flowsCmd } from '../src/commands/flows.js';
import { eventsCmd } from '../src/commands/events.js';

const BASE = 'https://test.service-now.com';
const COOKIES = 'JSESSIONID=s1';
const CANCELLED = 'Transaction cancelled - cancelled by user request';

function scriptClient() {
  const client = new SDKClient(BASE, { getCredentials: async () => ({ auth_method: 'basic', username: 'u', password: 'p' }) });
  const posts = [];
  client._warmSession = async () => COOKIES;
  client._getScriptsPageCSRF = async () => 'ck';
  client._cancelScript = async () => ({ status: 'cancelled', message: 'Canceling', output: CANCELLED });
  client.rawRequest = async (endpoint, opts) => {
    posts.push({ endpoint, opts });
    return '<PRE>*** Script: done</PRE>';
  };
  return { client, posts };
}

// Capture the options a command module registers, with their configuration.
function captureOptions(register, wanted) {
  const options = [];
  const commands = [];
  const y = {
    option(name, config) { options.push({ name, config }); return y; },
    options() { return y; },
    positional() { return y; },
    epilogue() { return y; },
    strict() { return y; },
    middleware() { return y; },
    check() { return y; },
    demandCommand() { return y; },
    where() { return y; },
    command(definition) {
      if (typeof definition === 'object') commands.push(definition);
      return y;
    },
  };
  register(y);
  const command = commands.find(entry => (typeof entry.command === 'string' ? entry.command.split(' ')[0] : '') === wanted);
  assert.ok(command, `${wanted} subcommand is registered`);
  options.length = 0; // Only the subcommand's own options matter.
  command.builder(y);
  return options;
}

const BACKGROUND_COMMANDS = [
  { name: 'import transform', register: y => importCmd(fn => fn).builder(y), command: 'transform' },
  { name: 'records undelete', register: y => recordsCmd(fn => fn).builder(y), command: 'undelete' },
  { name: 'records revert', register: y => recordsCmd(fn => fn).builder(y), command: 'revert' },
  { name: 'flows publish', register: y => flowsCmd(fn => fn).builder(y), command: 'publish' },
  { name: 'events reprocess', register: y => eventsCmd(fn => fn).builder(y), command: 'reprocess' },
];

describe('background-script deadline', () => {
  test('the REST client keeps the platform 60s quota', () => {
    assert.equal(new SDKClient(BASE, {}).timeout, 60000);
  });

  test('a background script without a caller timeout waits the longer script default, not the REST default', async () => {
    const { client, posts } = scriptClient();
    assert.equal(await client.executeScript('gs.print(1)', ''), '*** Script: done');
    // The request outlives the deadline by the cancel wait, so the deadline is 300s + 15s.
    assert.equal(posts[0].opts.timeout, 300000 + 15000);
    assert.notEqual(posts[0].opts.timeout, client.timeout + 15000);
  });

  test('a caller timeout still wins, in milliseconds', async () => {
    const { client, posts } = scriptClient();
    await client.executeScript('gs.print(1)', '', { timeout: 30000 });
    assert.equal(posts[0].opts.timeout, 30000 + 15000);
  });

  test('the stopped-script error names --timeout only when the caller passed the flag', async () => {
    const stoppedMessage = async (opts) => {
      const { client } = scriptClient();
      client.rawRequest = () => new Promise(() => {});
      const error = await client.executeScript('while (true) {}', '', { timeout: 20, ...opts }).catch(caught => caught);
      return error.message;
    };
    assert.match(await stoppedMessage({}), /Re-run with a longer wait if it needs longer\.$/);
    assert.doesNotMatch(await stoppedMessage({}), /--timeout/);
    assert.match(await stoppedMessage({ timeoutFlag: '--timeout <seconds>' }), /Re-run with --timeout <seconds> if it needs longer\.$/);
  });
});

describe('commands that run a background script accept --timeout', () => {
  for (const { name, register, command } of BACKGROUND_COMMANDS) {
    test(`${name} registers --timeout with the ${BACKGROUND_SCRIPT_TIMEOUT_SECONDS}s background default`, () => {
      const options = captureOptions(register, command);
      const timeout = options.find(option => option.name === 'timeout');
      assert.ok(timeout, `${name} must accept --timeout because its error advises it; registered: ${options.map(o => o.name).join(', ')}`);
      assert.equal(timeout.config?.type, 'number');
      assert.equal(timeout.config?.default, BACKGROUND_SCRIPT_TIMEOUT_SECONDS);
      assert.match(String(timeout.config?.describe), /cancels? the script on the instance/);
    });
  }

  test('the money-path entry points pass a caller timeout to the SDK in milliseconds', async () => {
    const calls = [];
    const sdk = { executeScript: async (_script, _scope, opts) => { calls.push(opts); return 'JSN_IMPORT_TRANSFORM:{"error":false}'; } };
    await transformImportSet(sdk, { sys_id: 'e'.repeat(32), state: 'loaded', table_name: 'u_stage' }, { timeout: 42000, timeoutFlag: '--timeout <seconds>' });
    assert.equal(calls[0].timeout, 42000);
    assert.equal(calls[0].timeoutFlag, '--timeout <seconds>');

    const undeleteCalls = [];
    const undeleteSdk = {
      executeScript: async (_script, _scope, opts) => { undeleteCalls.push(opts); return 'JSN_UNDELETE:dispatched'; },
      listStrict: async () => [{ sys_id: 'e59ae049c33c571068353eec0501318b' }],
    };
    await restoreDeletedRecord(undeleteSdk, { sys_id: 'c'.repeat(32), tablename: 'incident', documentkey: 'e59ae049c33c571068353eec0501318b' },
      { timeout: 90000, timeoutFlag: '--timeout <seconds>' });
    assert.equal(undeleteCalls[0].timeout, 90000);

    const revertCalls = [];
    const revertSdk = { executeScript: async (_script, _scope, opts) => { revertCalls.push(opts); return 'JSN_REVERT:true'; }, listStrict: async () => [] };
    await applyRevert(revertSdk, {
      table: 'sys_script_include', sys_id: 'a'.repeat(32), update_name: 'x', from_version: 'b'.repeat(32), to_version: 'c'.repeat(32),
      base: null, changes: [], changed_fields: [], checks: [],
    }, { timeout: 61000, timeoutFlag: '--timeout <seconds>' }).catch(() => {});
    assert.equal(revertCalls[0].timeout, 61000);
  });

  test('flows publish and events reprocess thread the timeout through their script path', async () => {
    const publishCalls = [];
    const publishSdk = {
      executeScript: async (_script, _scope, opts) => { publishCalls.push(opts); return 'JSN_PUBLISH_RESULT:{"items":[],"successCount":0,"totalCount":0,"failureCount":0}'; },
    };
    await publishViaScript(publishSdk, ['a'.repeat(32)], [], { timeout: 75000, timeoutFlag: '--timeout <seconds>' });
    assert.equal(publishCalls[0].timeout, 75000);

    const reprocessCalls = [];
    const reprocessSdk = {
      executeScript: async (_script, _scope, opts) => { reprocessCalls.push(opts); return 'JSN_EVENTS_REPROCESS_RESULT:[]'; },
      listStrict: async () => [],
    };
    await executeReprocess(reprocessSdk, { action: { script: "current.state='ready';" }, queueable: [] }, { timeout: 33000, timeoutFlag: '--timeout <seconds>' });
    assert.equal(reprocessCalls[0].timeout, 33000);
  });
});
