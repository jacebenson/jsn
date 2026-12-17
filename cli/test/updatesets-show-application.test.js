// updatesets show flags captured updates whose raw application ID differs from
// the set's own application. Real CLI against a loopback fixture; no instance.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import os from 'node:os';
import http from 'node:http';
import { once } from 'node:events';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const execute = promisify(execFile);
const cli = fileURLToPath(new URL('../bin/jsn.js', import.meta.url));
const hex = char => char.repeat(32);
const SET = hex('a'), OWN_APP = hex('1'), OTHER_APP = hex('2'), SHARED_NAME = 'Shared App';
const member = (index, application) => ({ sys_id: hex(String(index)), name: `sys_script_${hex(String(index))}`, type: 'Business Rule', application });
const setRecord = application => ({ sys_id: SET, name: 'Lane set', state: 'in progress', application, parent: '' });

async function withFixture(fn, { set = setRecord(OWN_APP), members = [], total = members.length, memberError = false } = {}) {
  const requests = [];
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://fixture.invalid');
    const query = url.searchParams.get('sysparm_query') || '';
    requests.push({ method: req.method, path: url.pathname, query, fields: url.searchParams.get('sysparm_fields'), display: url.searchParams.get('sysparm_display_value') });
    res.setHeader('Content-Type', 'application/json');
    let result = [];
    if (url.pathname === '/api/now/stats/sys_update_xml') {
      result = total ? [{ stats: { count: String(total) }, groupby_fields: [{ field: 'type', value: 'Business Rule' }] }] : [];
    } else if (url.pathname === '/api/now/table/sys_update_xml') {
      if (memberError) { res.statusCode = 500; return res.end(JSON.stringify({ error: { message: 'fixture member failure' } })); }
      result = query.includes(`update_set=${SET}`) ? members : [];
    } else if (url.pathname === '/api/now/table/sys_update_set') {
      if (query === `name=${set.name}` || query === `sys_id=${set.sys_id}`) result = [set];
    }
    res.end(JSON.stringify({ result }));
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'jsn-us-app-'));
  try {
    await fs.mkdir(path.join(directory, 'servicenow'), { recursive: true });
    const origin = `http://127.0.0.1:${server.address().port}`;
    await fs.writeFile(path.join(directory, 'servicenow/config.json'), JSON.stringify({
      default_profile: 'fixture',
      profiles: {
        fixture: { instance_url: origin, auth_method: 'basic', username: 'fixture' },
        readonly: { instance_url: origin, auth_method: 'basic', username: 'fixture', read_only: true },
      },
    }));
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(SN_|SERVICENOW_|JSN_)/i.test(name)));
    Object.assign(env, { HOME: directory, XDG_CONFIG_HOME: directory, XDG_CACHE_HOME: directory, JSN_DATA_HOME: path.join(directory, 'data'), PATH: '',
      SN_USERNAME: 'fixture', SN_PASSWORD: 'synthetic-probe-password', JSN_NO_VERSION_CHECK: '1', JSN_NO_SKILL_CHECK: '1', JSN_NO_PROMPTS: '1', JSN_NO_HEADER: '1' });
    const run = async (...args) => {
      const { stdout, stderr } = await execute(process.execPath, [cli, ...args], { cwd: directory, env, timeout: 20000 });
      return { stdout, stderr };
    };
    await fn({ run, requests });
    const writes = requests.filter(request => request.method !== 'GET' && request.path !== '/angular.do');
    assert.deepEqual(writes.map(request => `${request.method} ${request.path}`), [], 'show must not write');
    assert.ok(requests.some(request => request.method === 'GET' && request.path.startsWith('/api/now/table/')), 'fixture received table reads');
  } finally {
    server.close();
    await fs.rm(directory, { recursive: true, force: true });
  }
}

const show = async (run, ...extra) => JSON.parse((await run('updatesets', 'show', 'Lane set', '--json', ...extra)).stdout).data;

test('matching members report a clean application check', async () => {
  await withFixture(async ({ run }) => {
    const data = await show(run);
    assert.deepEqual(data.application_check, {
      status: 'clean', expected_application_id: OWN_APP, complete: true, checked_members: 2, unknown_members: 0, mismatched: [],
    });
  }, { members: [member(1, OWN_APP), member(2, OWN_APP)] });
});

test('mismatched members use raw IDs even when display names match, in JSON and human output', async () => {
  const own = { value: OWN_APP, display_value: SHARED_NAME };
  const other = { value: OTHER_APP, display_value: SHARED_NAME };
  await withFixture(async ({ run, requests }) => {
    const data = await show(run);
    assert.equal(data.application_check.status, 'mismatch');
    assert.equal(data.application_check.expected_application_id, OWN_APP);
    assert.equal(data.application_check.complete, true);
    assert.equal(data.application_check.checked_members, 2);
    assert.deepEqual(data.application_check.mismatched, [{ sys_id: hex('2'), name: `sys_script_${hex('2')}`, application_id: OTHER_APP }]);
    const memberRead = requests.find(request => request.path.endsWith('/table/sys_update_xml'));
    assert.equal(memberRead.display, 'false');
    assert.match(memberRead.fields, /(^|,)application(,|$)/);
    assert.match(memberRead.fields, /(^|,)sys_id(,|$)/);
    const human = await run('updatesets', 'show', 'Lane set', '--format', 'styled');
    assert.match(human.stdout, new RegExp(`Application check: 1 of 2 members are in another application \\(set is ${OWN_APP}\\)`));
    assert.ok(human.stdout.includes(`${hex('2')} sys_script_${hex('2')} application ${OTHER_APP}`), human.stdout);
  }, { set: setRecord(own), members: [member(1, own), member(2, other)] });
});

test('Global is compared as the literal raw id global', async () => {
  await withFixture(async ({ run }) => {
    const data = await show(run);
    assert.equal(data.application_check.status, 'clean');
    assert.equal(data.application_check.expected_application_id, 'global');
  }, { set: setRecord('global'), members: [member(1, 'global')] });
  await withFixture(async ({ run }) => {
    const data = await show(run);
    assert.equal(data.application_check.status, 'mismatch');
    assert.deepEqual(data.application_check.mismatched.map(row => row.application_id), [OTHER_APP]);
  }, { set: setRecord('global'), members: [member(1, OTHER_APP)] });
});

test('missing application fields and an incomplete page are partial, never clean', async () => {
  await withFixture(async ({ run }) => {
    const data = await show(run);
    assert.equal(data.application_check.status, 'partial');
    assert.equal(data.application_check.complete, false);
    assert.equal(data.application_check.checked_members, 1);
    assert.equal(data.application_check.unknown_members, 1);
    assert.match(data.warnings.join('\n'), /Application check was partial/);
    const human = await run('updatesets', 'show', 'Lane set', '--format', 'styled');
    assert.match(human.stdout, /Application check: incomplete/);
    assert.match(human.stdout, /unknown application/);
    assert.match(human.stdout, /beyond the listed page were not checked/);
  }, { members: [member(1, OWN_APP), member(2, undefined)], total: 3 });
});

test('a failed member read or unreadable set application is unknown', async () => {
  await withFixture(async ({ run }) => {
    const data = await show(run);
    assert.equal(data.application_check.status, 'unknown');
    assert.equal(data.application_check.complete, false);
    const human = await run('updatesets', 'show', 'Lane set', '--format', 'styled');
    assert.match(human.stdout, /Application check: unknown/);
  }, { members: [member(1, OWN_APP)], memberError: true });
  await withFixture(async ({ run }) => {
    const data = await show(run);
    assert.equal(data.application_check.status, 'unknown');
    assert.equal(data.application_check.complete, false);
    assert.equal(data.application_check.expected_application_id, null);
  }, { set: setRecord(''), members: [member(1, OWN_APP)] });
});

test('a read-only profile gets the same check with zero instance writes', async () => {
  await withFixture(async ({ run }) => {
    const data = await show(run, '--profile', 'readonly');
    assert.equal(data.application_check.status, 'mismatch');
    assert.deepEqual(data.application_check.mismatched.map(row => row.application_id), ['global']);
  }, { set: setRecord(OWN_APP), members: [member(1, OWN_APP), member(2, 'global')] });
});
