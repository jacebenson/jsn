import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

import '../src/command-families.js';
import {
  loadReconcilePayload,
  reconcileCMDB,
  MAX_RECONCILE_PAYLOAD_BYTES,
  IRE_QUERY_ENDPOINT,
  IRE_WRITE_ENDPOINT,
} from '../src/cmdb-reconcile.js';
import { isMutationCommand } from '../src/mutations.js';
import { needsMutationContext } from '../src/mutation-context.js';
import { SDKClient } from '../src/sdk.js';

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLI_PATH = path.resolve(__dirname, '../bin/jsn.js');

const tempDirs = [];
function makeTempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsn-cmdb-reconcile-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length) {
    fs.rmSync(tempDirs.pop(), { recursive: true, force: true });
  }
});

function writePayload(dir, filename, content) {
  const filePath = path.join(dir, filename);
  fs.writeFileSync(filePath, typeof content === 'string' ? content : JSON.stringify(content, null, 2));
  return filePath;
}

async function startMockServer(handler) {
  const requests = [];
  const requestStarts = [];
  const server = http.createServer((req, res) => {
    // Record the dispatch before the body is read: a client that aborts on its
    // own timeout can still have reached the server, and a write must count.
    requestStarts.push({ method: req.method, url: req.url });
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      requests.push({ method: req.method, url: req.url, body });
      handler(req, res, body);
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    baseURL: `http://127.0.0.1:${port}`,
    requests,
    requestStarts,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

function setupProfileConfig(homeDir, baseURL, { readOnly = false } = {}) {
  const configDir = path.join(homeDir, 'servicenow');
  fs.mkdirSync(configDir, { recursive: true });
  const config = {
    default_profile: 'test',
    profiles: {
      test: {
        instance_url: baseURL,
        auth_method: 'basic',
        username: 'admin',
        read_only: readOnly,
      },
    },
  };
  fs.writeFileSync(path.join(configDir, 'config.json'), JSON.stringify(config, null, 2));
}

async function runCLI(args, { homeDir, baseURL, readOnly = false } = {}) {
  const home = homeDir || makeTempDir();
  if (baseURL) setupProfileConfig(home, baseURL, { readOnly });
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [CLI_PATH, ...args], {
      env: {
        ...process.env,
        HOME: home,
        XDG_CONFIG_HOME: home,
        XDG_CACHE_HOME: home,
        JSN_DATA_HOME: path.join(home, 'data'),
        SN_USERNAME: 'admin',
        SN_PASSWORD: 'secret',
        JSN_NO_VERSION_CHECK: '1',
        JSN_NO_SKILL_CHECK: '1',
        JSN_NO_HEADER: '1',
        JSN_NO_PROMPTS: '1',
        NO_COLOR: '1',
      },
      timeout: 15000,
    });
    return { code: 0, stdout, stderr };
  } catch (err) {
    return { code: err.code ?? 1, stdout: err.stdout || '', stderr: err.stderr || '' };
  }
}

describe('cmdb reconcile — mutation & capability declarations', () => {
  it('declares cmdb reconcile as an operational mutation while keeping read subcommands read-only', () => {
    assert.equal(isMutationCommand({ _: ['cmdb', 'reconcile'] }), true);
    assert.equal(isMutationCommand({ _: ['cmdb', 'list'] }), false);
    assert.equal(isMutationCommand({ _: ['cmdb', 'show'] }), false);
    assert.equal(isMutationCommand({ _: ['cmdb', 'search'] }), false);
    assert.equal(isMutationCommand({ _: ['cmdb', 'relationships'] }), false);
    assert.equal(needsMutationContext({ _: ['cmdb', 'reconcile'] }), false);
  });
});

describe('cmdb reconcile — payload validation (zero HTTP requests)', () => {
  it('rejects missing, directory, oversized, invalid JSON, and structurally invalid payloads', () => {
    const dir = makeTempDir();

    assert.throws(() => loadReconcilePayload(path.join(dir, 'does-not-exist.json')), /not found/i);
    assert.throws(() => loadReconcilePayload(dir), /not a regular file/i);

    const badJson = writePayload(dir, 'bad.json', '{not json');
    assert.throws(() => loadReconcilePayload(badJson), /Invalid JSON/i);

    const emptyItems = writePayload(dir, 'empty.json', { items: [] });
    assert.throws(() => loadReconcilePayload(emptyItems), /non-empty "items"/i);

    const missingClass = writePayload(dir, 'noclass.json', { items: [{ values: { name: 'a' } }] });
    assert.throws(() => loadReconcilePayload(missingClass), /className/i);

    const missingValues = writePayload(dir, 'novalues.json', { items: [{ className: 'cmdb_ci_server' }] });
    assert.throws(() => loadReconcilePayload(missingValues), /values/i);

    const bigFile = writePayload(dir, 'big.json', JSON.stringify({ items: [{ className: 'cmdb_ci_server', values: { name: 'x'.repeat(2048) } }] }));
    assert.throws(() => loadReconcilePayload(bigFile, { maxBytes: 1024 }), /exceeding/i);
    assert.ok(MAX_RECONCILE_PAYLOAD_BYTES >= 1024 * 1024);
  });

  it('sends zero HTTP requests via CLI when payload is missing or invalid', async () => {
    const dir = makeTempDir();
    const server = await startMockServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ result: { items: [] } }));
    });
    try {
      const missingRes = await runCLI(['cmdb', 'reconcile', path.join(dir, 'missing.json'), '--json'], { baseURL: server.baseURL });
      assert.notEqual(missingRes.code, 0);
      assert.equal(server.requests.length, 0);

      const badPayload = writePayload(dir, 'bad.json', { items: [{ className: '' }] });
      const badRes = await runCLI(['cmdb', 'reconcile', badPayload, '--yes', '--json'], { baseURL: server.baseURL });
      assert.notEqual(badRes.code, 0);
      assert.equal(server.requests.length, 0);
    } finally {
      await server.close();
    }
  });
});

describe('cmdb reconcile — read-only profile guard', () => {
  it('refuses cmdb reconcile on a read-only profile with zero requests', async () => {
    const dir = makeTempDir();
    const payloadFile = writePayload(dir, 'ci.json', {
      items: [{ className: 'cmdb_ci_linux_server', values: { name: 'web-01' } }],
    });
    const server = await startMockServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ result: { items: [] } }));
    });
    try {
      const res = await runCLI(['cmdb', 'reconcile', payloadFile, '--yes', '--json'], {
        baseURL: server.baseURL,
        readOnly: true,
      });
      assert.notEqual(res.code, 0);
      assert.match(res.stdout + res.stderr, /read[- ]only/i);
      assert.equal(server.requests.length, 0);
    } finally {
      await server.close();
    }
  });
});

describe('cmdb reconcile — preview vs write and error handling', () => {
  it('preview (default) calls only /api/now/identifyreconcile/query and never /api/now/identifyreconcile', async () => {
    const dir = makeTempDir();
    const payloadFile = writePayload(dir, 'ci.json', {
      items: [{ className: 'cmdb_ci_linux_server', values: { name: 'web-01' } }],
    });
    const server = await startMockServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        result: {
          items: [
            { className: 'cmdb_ci_linux_server', operation: 'INSERT', errorCount: 0, errors: [], inputIndices: [0] },
          ],
          relations: [],
          hasError: false,
        },
      }));
    });
    try {
      const res = await runCLI(['cmdb', 'reconcile', payloadFile, '--source', 'ServiceNow', '--json'], {
        baseURL: server.baseURL,
      });
      assert.equal(res.code, 0, res.stderr || res.stdout);
      const ireRequests = server.requests.filter((r) => r.url.startsWith('/api/now/identifyreconcile'));
      assert.equal(ireRequests.length, 1);
      assert.equal(ireRequests[0].method, 'POST');
      assert.equal(ireRequests[0].url, `${IRE_QUERY_ENDPOINT}?sysparm_data_source=ServiceNow`);
      assert.ok(!server.requests.some((r) => r.url.split('?')[0] === IRE_WRITE_ENDPOINT));

      const parsed = JSON.parse(res.stdout);
      assert.equal(parsed.ok, true);
      assert.equal(parsed.data.dry_run, true);
      assert.equal(parsed.data.written, false);
      assert.equal(parsed.data.items[0].operation, 'INSERT');
      assert.match(parsed.data.rerun, /--yes/);
    } finally {
      await server.close();
    }
  });

  it('with --yes calls /api/now/identifyreconcile, exits non-zero on item error, names the item, and reports written sys_ids', async () => {
    const dir = makeTempDir();
    const payloadFile = writePayload(dir, 'mixed.json', {
      items: [
        { className: 'cmdb_ci_linux_server', values: { name: 'web-01' } },
        { className: 'cmdb_ci_linux_server', values: { name: 'broken-02' } },
      ],
    });
    const server = await startMockServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        result: {
          items: [
            {
              className: 'cmdb_ci_linux_server',
              operation: 'INSERT',
              sysId: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
              errorCount: 0,
              errors: [],
              inputIndices: [0],
            },
            {
              className: 'cmdb_ci_linux_server',
              operation: 'NO_CHANGE',
              errorCount: 1,
              errors: [{ error: 'MISSING_MATCHING_ATTRIBUTES', message: 'No matching attributes' }],
              inputIndices: [1],
            },
          ],
          relations: [],
          hasError: true,
        },
      }));
    });
    try {
      const res = await runCLI(['cmdb', 'reconcile', payloadFile, '--yes', '--json'], {
        baseURL: server.baseURL,
      });
      assert.equal(res.code, 1);
      const ireRequests = server.requests.filter((r) => r.url.startsWith('/api/now/identifyreconcile'));
      assert.equal(ireRequests.length, 1);
      assert.equal(ireRequests[0].url, IRE_WRITE_ENDPOINT);

      const parsed = JSON.parse(res.stdout);
      assert.equal(parsed.data.written, true);
      assert.equal(parsed.data.has_error, true);
      assert.deepEqual(parsed.data.written_sys_ids, ['aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa']);
      assert.match(res.stdout, /broken-02/);
      assert.match(res.stdout, /aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/);
      assert.equal(parsed.data.errored_items.length, 1);
      assert.match(parsed.data.errored_items[0].label, /broken-02/);
    } finally {
      await server.close();
    }
  });

  it('never reports missing, denied, or malformed responses as success', async () => {
    const dir = makeTempDir();
    const payloadFile = writePayload(dir, 'ci.json', {
      items: [{ className: 'cmdb_ci_linux_server', values: { name: 'web-01' } }],
    });

    for (const [label, handler] of [
      ['204 empty', (_req, res) => { res.writeHead(204); res.end(); }],
      ['403 denied', (_req, res) => { res.writeHead(403, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: { message: 'Forbidden' } })); }],
      ['malformed object', (_req, res) => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ result: {} })); }],
      ['invalid json', (_req, res) => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end('not-json'); }],
    ]) {
      const server = await startMockServer(handler);
      try {
        const res = await runCLI(['cmdb', 'reconcile', payloadFile, '--yes', '--json'], {
          baseURL: server.baseURL,
        });
        assert.notEqual(res.code, 0, `${label} must exit non-zero`);
      } finally {
        await server.close();
      }
    }
  });

  it('never retries a timed-out write', async () => {
    const server = await startMockServer((req, res) => {
      if (req.url.startsWith('/api/now/identifyreconcile')) {
        // Hold the connection open far longer than the SDK timeout.
        const hold = setTimeout(() => {
          if (!res.writableEnded) {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ result: { items: [] } }));
          }
        }, 5000);
        // Never keep the test process alive waiting for a client that gave up.
        hold.unref?.();
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ result: [] }));
    });
    const ireStarts = () => server.requestStarts
      .filter((r) => r.url.startsWith('/api/now/identifyreconcile') && !r.url.startsWith('/api/now/identifyreconcile/query'))
      .length;
    try {
      const sdk = new SDKClient(server.baseURL, {
        getCredentials: async () => ({ auth_method: 'oauth', access_token: 'test-token' }),
      }, { timeout: 1000 });
      await assert.rejects(
        () => reconcileCMDB(sdk, { items: [{ className: 'cmdb_ci_linux_server', values: { name: 'web-01' } }] }, { yes: true }),
      );
      // A slow runner can take longer than the timeout to dispatch the request,
      // so wait for the write to arrive before counting it.
      const deadline = Date.now() + 5000;
      while (ireStarts() === 0 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 20));
      }
      assert.equal(ireStarts(), 1, 'the timed-out write must have reached the server exactly once');
      // Wait to confirm no delayed retry occurs
      await new Promise((r) => setTimeout(r, 300));
      assert.equal(ireStarts(), 1, 'timed-out POST write must never be retried');
    } finally {
      await server.close();
    }
  });
});
