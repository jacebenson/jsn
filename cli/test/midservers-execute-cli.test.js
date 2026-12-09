import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { loopbackCredentialArgs, loopbackFixtureEnv } from './support/loopback-credential-fixture.mjs';

test('execute sends a probe, a script parameter from a file and skip_sensor through the real CLI', async () => {
  const requests = [], created = [];
  let response = { sys_id: 'input-id', state: 'ready', error_string: '', payload: '<results><result><stdout>Linux</stdout></result></results>' };
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      requests.push(`${req.method} ${url.pathname}`);
      let result = [];
      if (url.pathname === '/api/now/table/ecc_agent') result = [{ sys_id: 'a'.repeat(32), name: 'worker1', status: 'Up', validated: 'true' }];
      if (url.pathname === '/api/now/table/ecc_queue') {
        if (req.method === 'POST') { created.push(JSON.parse(body)); result = { sys_id: 'b'.repeat(32) }; }
        else result = url.searchParams.get('sysparm_query') === `sys_id=${'b'.repeat(32)}^NQresponse_to=${'b'.repeat(32)}^queue=input` ? [{ sys_id: 'b'.repeat(32), state: 'error', error_string: 'output row' }, response] : [];
      }
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ result }));
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'jsn-mid-execute-')));
  fs.mkdirSync(path.join(dir, 'servicenow'));
  const profile = { instance_url: `http://127.0.0.1:${server.address().port}`, auth_method: 'basic' };
  fs.writeFileSync(path.join(dir, 'servicenow/config.json'), JSON.stringify({ default_profile: 'fixture', profiles: { fixture: profile, locked: { ...profile, read_only: true } } }));
  fs.writeFileSync(path.join(dir, 'probe.ps1'), 'hostname\nexit 0\n');
  const env = loopbackFixtureEnv({ HOME: dir, XDG_CONFIG_HOME: dir, XDG_CACHE_HOME: dir, JSN_DATA_HOME: path.join(dir, 'data'), SN_USERNAME: 'fixture', SN_PASSWORD: 'fixture-secret', JSN_NO_VERSION_CHECK: '1', JSN_NO_SKILL_CHECK: '1', JSN_NO_HEADER: '1', JSN_NO_PROMPTS: '1' });
  const cli = fileURLToPath(new URL('../bin/jsn.js', import.meta.url));
  const run = args => promisify(execFile)(process.execPath, [...loopbackCredentialArgs, cli, ...args], { env, cwd: dir, timeout: 20000 });
  const probe = ['midservers', 'execute', '--param', 'debug=true', 'worker1', '--topic', 'Powershell', '--source', '10.0.0.5', '--param', 'script.ps1=@probe.ps1', '--skip-sensor', '--interval', '250'];
  try {
    const envelope = JSON.parse((await run([...probe, '--json'])).stdout);
    assert.deepEqual(created, [{ agent: 'mid.server.worker1', topic: 'Powershell', queue: 'output', name: '', source: '10.0.0.5', payload: '<parameters><parameter name="debug" value="true"/><parameter name="script.ps1" value="hostname&#10;exit 0&#10;"/><parameter name="skip_sensor" value="true"/></parameters>' }]);
    assert.equal(envelope.data.stdout, 'Linux');

    response = { ...response, payload: '<results error="Access denied"><result><stdout>Linux</stdout></result></results>' };
    const failed = await run([...probe, '--json']).catch(error => error);
    assert.equal(failed.code, 1);
    const failedEnvelope = JSON.parse(failed.stdout);
    assert.equal(failedEnvelope.ok, false);
    assert.equal(failedEnvelope.code, 'midserver_probe_failed');
    assert.match(failedEnvelope.error, /MID Server Powershell probe failed: Access denied/);
    assert.match(failedEnvelope.error, /Linux/);
    assert.match(failedEnvelope.hint, /ecc_queue\.do\?sys_id=input-id/);
    assert.equal(failed.stderr, '');

    const writes = created.length, before = requests.length;
    for (const args of [['--param', 'novalue'], ['--param', 'x=@missing.ps1'], ['--skip-sensors']]) {
      await assert.rejects(run([...probe, ...args, '--json']), undefined, args.join(' '));
    }
    assert.deepEqual(requests.slice(before).filter(line => /ecc_/.test(line)), [], 'refused input reads and queues nothing');
    const locked = await run([...probe, '--profile', 'locked', '--json']).catch(error => error);
    assert.equal(JSON.parse(locked.stdout).code, 'read_only');
    assert.equal(created.length, writes);
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

const OUTPUT_ID = 'b'.repeat(32), INPUT_ID = 'c'.repeat(32), ATTACHMENT_ID = 'd'.repeat(32), EARLIER_ID = 'f'.repeat(32);

// A synthetic HorizontalDiscoveryProbe answer, padded to the 9,891 characters the request measured.
function probeAnswer(length = 9891) {
  const log = Buffer.from(zlib.gzipSync(JSON.stringify({ name: 'Synthetic pattern', status: 'SUCCESS', steps: [{ name: 'step 1', status: 'SUCCESS' }] }))).toString('base64');
  const body = message => `<results probe_time="19203" result_code="0"><result><output>${JSON.stringify({ status: 'SUCCESS', message, results: { items: [{ className: 'cmdb_ci_linux_server', values: { name: 'host-a' } }], relations: [] }, log })}</output></result></results>`;
  return body('x'.repeat(length - body('').length));
}

function hasValuePair(value) {
  if (!value || typeof value !== 'object') return false;
  if (Object.hasOwn(value, 'value') && Object.hasOwn(value, 'display_value')) return true;
  return Object.values(value).some(hasValuePair);
}

// A Table API stand-in that honours sysparm_fields and sysparm_display_value, as the instance does.
async function eccFixture(t, { input, attachment, earlier }) {
  const requests = [];
  const shape = (row, params) => {
    const fields = params.get('sysparm_fields')?.split(','), all = params.get('sysparm_display_value') === 'all';
    return Object.fromEntries(Object.entries(row).filter(([name]) => !fields || fields.includes(name)).map(([name, value]) => [name, all ? { value, display_value: value } : value]));
  };
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      requests.push({ method: req.method, path: url.pathname, params: Object.fromEntries(url.searchParams), body: url.pathname.startsWith('/api/now/table/') && body ? JSON.parse(body) : body });
      let result = [];
      if (url.pathname === `/api/now/attachment/${ATTACHMENT_ID}/file`) return res.end(attachment);
      if (url.pathname === '/api/now/attachment' && url.searchParams.get('sysparm_query') === `table_name=ecc_queue^table_sys_id=${INPUT_ID}^file_nameINecc_queue.xml,payload`) {
        result = [{ sys_id: ATTACHMENT_ID, file_name: 'ecc_queue.xml', size_bytes: String(Buffer.byteLength(attachment)), table_name: 'ecc_queue', table_sys_id: INPUT_ID }];
      }
      if (url.pathname === '/api/now/table/ecc_agent') result = [shape({ sys_id: 'a'.repeat(32), name: 'worker1', status: 'Up', validated: 'true' }, url.searchParams)];
      if (url.pathname === '/api/now/table/ecc_queue') {
        if (req.method === 'POST') result = { ...JSON.parse(body), sys_id: OUTPUT_ID, state: 'ready', error_string: '', processed: '' };
        else if (earlier && url.searchParams.get('sysparm_query') === `sys_id=${earlier.sys_id}^queue=output`) result = [shape(earlier, url.searchParams)];
        else if (url.searchParams.get('sysparm_query') === `sys_id=${OUTPUT_ID}^NQresponse_to=${OUTPUT_ID}^queue=input`) {
          result = [{ sys_id: OUTPUT_ID, state: 'processed', error_string: '', payload: '<parameters/>', queue: 'output' }, { sys_id: INPUT_ID, state: 'ready', error_string: '', name: 'HorizontalDiscoveryProbe', topic: 'HorizontalDiscoveryProbe', queue: 'input', agent: 'mid.server.worker1', created_on: '2026-12-07 01:00:00', processed: '', ...input }].map(row => shape(row, url.searchParams));
        }
      }
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ result }));
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'jsn-mid-execute-')));
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); fs.rmSync(dir, { recursive: true, force: true }); });
  fs.mkdirSync(path.join(dir, 'servicenow'));
  const profile = { instance_url: `http://127.0.0.1:${server.address().port}`, auth_method: 'basic' };
  fs.writeFileSync(path.join(dir, 'servicenow/config.json'), JSON.stringify({ default_profile: 'fixture', profiles: { fixture: profile, locked: { ...profile, read_only: true } } }));
  const env = loopbackFixtureEnv({ HOME: dir, XDG_CONFIG_HOME: dir, XDG_CACHE_HOME: dir, JSN_DATA_HOME: path.join(dir, 'data'), SN_USERNAME: 'fixture', SN_PASSWORD: 'fixture-secret', JSN_NO_VERSION_CHECK: '1', JSN_NO_SKILL_CHECK: '1', JSN_NO_HEADER: '1', JSN_NO_PROMPTS: '1' });
  const cli = fileURLToPath(new URL('../bin/jsn.js', import.meta.url));
  const run = args => promisify(execFile)(process.execPath, [...loopbackCredentialArgs, cli, ...args], { env, cwd: dir, timeout: 20000 });
  return { dir, requests, run, eccReads: () => requests.filter(r => r.method === 'GET' && r.path === '/api/now/table/ecc_queue') };
}

const discoveryProbe = ['midservers', 'execute', 'worker1', '--topic', 'HorizontalDiscoveryProbe', '--source', '192.0.2.10', '--param', 'patternId=pattern-placeholder', '--skip-sensor', '--interval', '250'];

test('execute returns a compact result with the probe answer once, and keeps it out of the text view', async t => {
  const payload = probeAnswer();
  const fixture = await eccFixture(t, { input: { payload } });
  const { stdout } = await fixture.run([...discoveryProbe, '--json']);
  const { data } = JSON.parse(stdout);
  assert.ok(Buffer.byteLength(stdout) < 12000, `stdout is ${Buffer.byteLength(stdout)} B for a ${payload.length}-character payload`);
  assert.deepEqual(Object.keys(data), ['mid_server', 'topic', 'source', 'output_sys_id', 'input_sys_id', 'state', 'error', 'stdout', 'stderr', 'payload', 'url']);
  assert.equal(hasValuePair(data), false);
  assert.deepEqual({ ...data, payload: undefined, url: undefined }, { mid_server: 'worker1', topic: 'HorizontalDiscoveryProbe', source: '192.0.2.10', output_sys_id: OUTPUT_ID, input_sys_id: INPUT_ID, state: 'ready', error: '', stdout: '', stderr: '', payload: undefined, url: undefined });
  assert.equal(data.payload, payload);
  assert.match(data.url, new RegExp(`/ecc_queue\\.do\\?sys_id=${INPUT_ID}$`));
  assert.deepEqual(fixture.eccReads().map(r => r.params.sysparm_display_value), ['false']);

  const text = (await fixture.run([...discoveryProbe, '--styled'])).stdout;
  assert.ok(Buffer.byteLength(text) < 1024, `the text view is ${Buffer.byteLength(text)} B`);
  assert.match(text, /^Ran HorizontalDiscoveryProbe probe on MID Server 'worker1'\n\nPayload: 9891 bytes, not shown; --full prints it, --json --out <file> saves it\n/);
});

test('execute reads an answer the MID stored as an ecc_queue.xml attachment on the input row', async t => {
  const payload = probeAnswer();
  const fixture = await eccFixture(t, { input: { payload: '<see_attachment/>' }, attachment: payload });
  const { stdout } = await fixture.run([...discoveryProbe, '--json']);
  assert.equal(JSON.parse(stdout).data.payload, payload);
  assert.deepEqual(fixture.requests.filter(r => r.path.startsWith('/api/now/attachment')).map(r => `${r.method} ${r.path} ${new URLSearchParams(r.params)}`.trim()), [
    `GET /api/now/attachment sysparm_query=table_name%3Decc_queue%5Etable_sys_id%3D${INPUT_ID}%5Efile_nameIN${encodeURIComponent('ecc_queue.xml,payload')}&sysparm_limit=1`,
    `GET /api/now/attachment/${ATTACHMENT_ID}/file`,
  ]);
});

test('execute --from queues the same probe as an earlier output row, with --param overriding one parameter', async t => {
  const earlier = { sys_id: EARLIER_ID, agent: 'mid.server.worker1', topic: 'HorizontalDiscoveryProbe', name: 'Synthetic pattern run', source: '192.0.2.20', queue: 'output', state: 'processed', payload: '<parameters><parameter name="a" value="1"/><parameter name="patternId" value="pattern-placeholder"/><parameter name="note" value="x &amp; y"/></parameters>' };
  const fixture = await eccFixture(t, { input: { payload: '<results><result><output>ok</output></result></results>' }, earlier });
  const { stdout } = await fixture.run(['midservers', 'execute', 'worker1', '--from', EARLIER_ID, '--param', 'a=2', '--interval', '250', '--json']);
  assert.equal(JSON.parse(stdout).data.topic, 'HorizontalDiscoveryProbe');
  assert.deepEqual(fixture.requests.filter(r => r.method === 'POST' && r.path === '/api/now/table/ecc_queue').map(r => r.body), [{ agent: 'mid.server.worker1', topic: 'HorizontalDiscoveryProbe', queue: 'output', name: 'Synthetic pattern run', source: '192.0.2.20', payload: '<parameters><parameter name="a" value="2"/><parameter name="patternId" value="pattern-placeholder"/><parameter name="note" value="x &amp; y"/></parameters>' }]);
  assert.deepEqual(fixture.eccReads().slice(0, 1).map(r => [r.params.sysparm_query, r.params.sysparm_limit]), [[`sys_id=${EARLIER_ID}^queue=output`, '1']]);
});

test('midservers result collects the answer in the shape execute returns, on a read-only profile', async t => {
  const payload = probeAnswer();
  const sent = { sys_id: OUTPUT_ID, agent: 'mid.server.worker1', topic: 'HorizontalDiscoveryProbe', name: '', source: '192.0.2.10', queue: 'output', payload: '<parameters><parameter name="skip_sensor" value="true"/></parameters>' };
  const fixture = await eccFixture(t, { input: { payload }, earlier: sent });
  const { data } = JSON.parse((await fixture.run(['midservers', 'result', OUTPUT_ID, '--profile', 'locked', '--json'])).stdout);
  assert.deepEqual(Object.keys(data), ['mid_server', 'topic', 'source', 'output_sys_id', 'input_sys_id', 'state', 'error', 'stdout', 'stderr', 'payload', 'url']);
  assert.deepEqual([data.mid_server, data.topic, data.source, data.input_sys_id, data.payload], ['worker1', 'HorizontalDiscoveryProbe', '192.0.2.10', INPUT_ID, payload]);
  assert.deepEqual(fixture.requests.filter(r => r.path.startsWith('/api/now/table/')).map(r => r.method), ['GET', 'GET']);
});
