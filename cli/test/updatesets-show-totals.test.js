// updatesets show counts the whole set with one grouped Stats request and
// lists a capped page of members with a notice. Real CLI over a loopback
// fixture; no instance is contacted.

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
const id = x => x.repeat(32);
const BIG = id('a'), SMALL = id('b'), EMPTY = id('c');

// Member rows by set; `type` is the label sys_update_xml stores (dev485581, 6 Dec 2026).
const members = (count, type, table, offset = 0) => Array.from({ length: count }, (_, i) => ({ name: `${table}_${String(i + offset).padStart(32, '0')}`, type }));
const sets = {
  [BIG]: { name: 'Big', rows: [...members(900, 'Business Rule', 'sys_script'), ...members(400, 'System Property', 'sys_properties'), ...members(115, 'Catalog Item', 'sc_cat_item')] },
  [SMALL]: { name: 'Small', rows: [...members(2, 'Business Rule', 'sys_script'), ...members(1, 'Catalog Item', 'sc_cat_item')] },
  [EMPTY]: { name: 'Empty', rows: [] },
};

async function withFixture(fn, { stats, members: memberReply } = {}) {
  const requests = [];
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://fixture.invalid');
    const query = url.searchParams.get('sysparm_query') || '';
    requests.push({ method: req.method, path: url.pathname, query, limit: url.searchParams.get('sysparm_limit'), groupBy: url.searchParams.get('sysparm_group_by') });
    res.setHeader('Content-Type', 'application/json');
    const setID = (query.match(/update_set=([0-9a-f]{32})/) || [])[1];
    let result = [];
    if (url.pathname === '/api/now/stats/sys_update_xml') {
      if (stats) { res.statusCode = stats.status || 200; return res.end(JSON.stringify(stats.body)); }
      const counts = new Map();
      for (const row of sets[setID]?.rows || []) counts.set(row.type, (counts.get(row.type) || 0) + 1);
      result = [...counts].map(([value, count]) => ({ stats: { count: String(count) }, groupby_fields: [{ field: 'type', value }] }));
    } else if (url.pathname === '/api/now/table/sys_update_xml') {
      if (memberReply) return res.end(JSON.stringify(memberReply));
      result = (sets[setID]?.rows || []).slice(0, Number(url.searchParams.get('sysparm_limit') || 10000));
    } else if (url.pathname === '/api/now/table/sys_update_set') {
      const byName = query.match(/^name=(.*)$/);
      const byID = query.match(/^sys_id=([0-9a-f]{32})$/);
      const found = Object.entries(sets).filter(([sysID, set]) => (byName && set.name === byName[1]) || (byID && sysID === byID[1]));
      result = found.map(([sysID, set]) => ({ sys_id: sysID, name: set.name, state: 'in progress', application: 'Global', parent: '' }));
    }
    res.end(JSON.stringify({ result }));
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'jsn-us-totals-'));
  try {
    await fs.mkdir(path.join(directory, 'servicenow'), { recursive: true });
    await fs.writeFile(path.join(directory, 'servicenow/config.json'), JSON.stringify({ default_profile: 'fixture', profiles: {
      fixture: { instance_url: `http://127.0.0.1:${server.address().port}`, auth_method: 'basic', username: 'fixture' },
    } }));
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(SN_|SERVICENOW_|JSN_)/i.test(name)));
    Object.assign(env, { HOME: directory, XDG_CONFIG_HOME: directory, XDG_CACHE_HOME: directory, JSN_DATA_HOME: path.join(directory, 'data'), PATH: '',
      SN_USERNAME: 'fixture', SN_PASSWORD: 'synthetic-probe-password', JSN_NO_VERSION_CHECK: '1', JSN_NO_SKILL_CHECK: '1', JSN_NO_PROMPTS: '1', JSN_NO_HEADER: '1' });
    const run = async (...args) => {
      const { stdout, stderr } = await execute(process.execPath, [cli, ...args], { cwd: directory, env, timeout: 20000 });
      return { stdout, stderr };
    };
    await fn({ run, requests });
  } finally {
    server.close();
    await fs.rm(directory, { recursive: true, force: true });
  }
}

const memberReads = requests => requests.filter(r => r.path.endsWith('/sys_update_xml'));

test('a set of 1,415 reports the true total and per-type counts and says the list is cut', async () => {
  await withFixture(async ({ run, requests }) => {
    const { data } = JSON.parse((await run('updatesets', 'show', 'Big', '--json')).stdout);
    assert.equal(data.total, 1415);
    assert.deepEqual(data.by_type, { 'Business Rule': 900, 'System Property': 400, 'Catalog Item': 115 });
    assert.equal(data.risky_count, 900);
    assert.equal(data.children.length, 500);
    assert.equal(data.truncated, true);
    assert.match(data.warnings.join('\n'), /newest 500 of 1415 updates/);
    assert.match(data.warnings.join('\n'), /ORDERBYDESCsys_updated_on\^ORDERBYsys_id" --fields name,type --offset 500 --limit 500/);
    assert.ok(memberReads(requests).some(r => r.query.endsWith('^ORDERBYDESCsys_updated_on^ORDERBYsys_id')), 'the listed page breaks ties by sys_id');
    // One bounded list and one grouped count; nothing pages through the set.
    assert.deepEqual(memberReads(requests).map(r => [r.path, r.limit, r.groupBy]).sort(), [
      ['/api/now/stats/sys_update_xml', null, 'type'],
      ['/api/now/table/sys_update_xml', '500', null],
    ]);

    const human = await run('updatesets', 'show', 'Big', '--format', 'styled');
    assert.match(human.stdout, /Updates: {3}1415\n/);
    assert.match(human.stdout, /newest 500 of 1415 updates/);
    assert.match(human.stdout, /Business Rule×900, System Property×400, Catalog Item×115/);
    assert.match(human.stdout, /Risky: {2}900 .*\n(?: {4}⚠️ sys_script_\d{32}\n){10} {4}… and 890 more\n/);
  });
});

test('a small set lists every member with matching counts and no notice', async () => {
  await withFixture(async ({ run }) => {
    const { data } = JSON.parse((await run('updatesets', 'show', 'Small', '--json')).stdout);
    assert.equal(data.total, 3);
    assert.equal(data.truncated, false);
    assert.equal(data.warnings, undefined);
    assert.deepEqual(data.children.map(c => c.type), ['Business Rule', 'Business Rule', 'Catalog Item']);
    assert.deepEqual(data.by_type, { 'Business Rule': 2, 'Catalog Item': 1 });
    assert.equal(data.risky_count, 2);
    assert.deepEqual(data.risky, data.children.slice(0, 2).map(c => c.name));
  });
});

test('an empty set counts zero', async () => {
  await withFixture(async ({ run }) => {
    const { data } = JSON.parse((await run('updatesets', 'show', 'Empty', '--json')).stdout);
    assert.equal(data.total, 0);
    assert.equal(data.truncated, false);
    assert.equal(data.warnings, undefined);
  });
});

for (const [label, stats] of [
  ['a failed count', { status: 500, body: { error: { message: 'fixture stats failure' } } }],
  ['a count reply with no groups', { body: { result: {} } }],
  ['an ungrouped count reply', { body: { result: { stats: { count: '7' } } } }],
  ['a count reply whose groups is not a list', { body: { result: { groups: {} } } }],
]) {
  for (const set of ['Small', 'Empty']) {
    test(`${label} on the ${set.toLowerCase()} set is reported as not read, never as a total`, async () => {
      await withFixture(async ({ run }) => {
        const { data } = JSON.parse((await run('updatesets', 'show', set, '--json')).stdout);
        assert.equal(data.total, null);
        assert.equal(data.risky_count, null);
        assert.deepEqual(data.by_type, {});
        assert.match(data.warnings.join('\n'), /members were not read/);
        const human = await run('updatesets', 'show', set, '--format', 'styled');
        assert.doesNotMatch(human.stdout, /Updates: +\d/);
        assert.match(human.stdout, /Updates: +not read/);
      }, { stats });
    });
  }
}

test('a member list reply with no result array is reported as not read', async () => {
  await withFixture(async ({ run }) => {
    const { data } = JSON.parse((await run('updatesets', 'show', 'Small', '--json')).stdout);
    assert.equal(data.total, null);
    assert.deepEqual(data.children, []);
    assert.match(data.warnings.join('\n'), /members were not read/);
  }, { members: { result: {} } });
});
