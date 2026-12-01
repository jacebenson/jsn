import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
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
    assert.equal(envelope.data.skip_sensor, true);
    assert.equal(envelope.data.response.stdout, 'Linux');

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
