import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { yargs } from '../src/cli-adapter.js';
import { recordsCmd } from '../src/commands/records.js';
import { isMutationCommand } from '../src/mutations.js';
import { operationOf } from '../src/capabilities.js';
import { queryMetadataFixture } from './support/query-metadata-fixture.js';
import { makeApp } from './support/app-test-helpers.js';

const id = i => i.toString(16).padStart(32, '0');

// sys_user rows whose department each batch entry repoints; the instance applies a sys_idIN filter.
function fixture(size = 2) {
  const rows = Array.from({ length: size }, (_, i) => ({ sys_id: id(i), department: 'old', title: 'Clerk' }));
  const writes = [];
  const reads = [];
  const app = makeApp({
    sdk: {
      list: async (table, params, opts) => {
        const metadata = queryMetadataFixture(table, params, opts, 'sys_user', ['department', 'title', 'work_notes']);
        if (metadata) return metadata;
        const query = params.get('sysparm_query');
        reads.push(query);
        const wanted = query.startsWith('sys_idIN') ? query.slice(8).split(',') : [query.slice(7)];
        return rows.filter(row => wanted.includes(row.sys_id)).slice(0, Number(params.get('sysparm_limit')))
          .map(row => params.get('sysparm_display_value') === 'all' ? Object.fromEntries(Object.entries(row).map(([k, v]) => [k, { value: v, display_value: v }])) : row);
      },
      update: async (table, sysId, body) => { writes.push([sysId, body]); Object.assign(rows.find(row => row.sys_id === sysId), body); return { sys_id: sysId }; },
    },
  });
  const batch = (n = size) => Array.from({ length: n }, (_, i) => ({ sys_id: id(i), department: `dept${i}` }));
  return { app, rows, writes, reads, batch, get ok() { return app.lastOk; },
    run: async (...args) => {
      const failures = [];
      const previous = process.exitCode;
      let exitCode;
      try {
        await yargs(['records', 'update-many', '--table', 'sys_user', ...args]).strictOptions()
          .command(recordsCmd(handler => argv => handler(argv, app))).fail(message => failures.push(message)).parse().catch(error => failures.push(error.message));
        exitCode = process.exitCode;
      } finally { process.exitCode = previous; }
      return { failures, exitCode };
    } };
}

test('update-many previews each record\'s current and new values from one file and writes nothing', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsn-update-many-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'batch.json');
  for (const args of [[], ['--yes', '--dry-run']]) {
    const f = fixture(3);
    fs.writeFileSync(file, JSON.stringify(f.batch()));
    const { failures } = await f.run('--data-file', file, ...args);
    assert.deepEqual(failures, []);
    assert.deepEqual(f.writes, []);
    assert.equal(f.ok.data.dry_run, true);
    assert.deepEqual(f.ok.data.records[1], { sys_id: id(1), current: { department: 'old' }, set: { department: 'dept1' } });
    assert.equal(f.ok.data.rerun, `jsn records update-many --table sys_user --data-file ${file} --yes`);
    assert.match(f.ok.opts.summary, /^Dry run: 3 record\(s\) in sys_user would be updated; nothing was written/);
  }
  assert.equal(isMutationCommand({ _: ['records', 'update-many'] }), true);
  assert.equal(operationOf({ _: ['records', 'update-many'] }), 'update');
});

test('update-many refuses a bad batch, a missing record or a batch over --limit before any write', async () => {
  const f = fixture(3);
  const [a, b] = f.batch();
  for (const [args, failure] of [
    [[], /Supply exactly one of --data-file, --data or --data-stdin/],
    [['--data', '{"sys_id":"x"}'], /nonempty JSON array/],
    [['--data', '[]'], /nonempty JSON array/],
    [['--data', '[1]'], /Entry 1 is not a JSON object/],
    [['--data', JSON.stringify([a, { sysId: id(1), data: { department: 'x' } }])], /Entry 2 has no "sys_id" of 32 hex characters \(its keys: sysId, data\)/],
    [['--data', JSON.stringify([a, a])], /Entry 2 repeats sys_id/],
    [['--data', JSON.stringify([{ sys_id: id(0) }])], /Entry 1 \(0+\) has no fields to set/],
    [['--data', JSON.stringify([a, b]), '--limit', '1'], /holds 2 records, more than --limit 1/],
    [['--data', JSON.stringify([{ sys_id: id(0), departmnt: 'x' }])], /None of the supplied fields \("departmnt"\) is a column on sys_user/],
  ]) {
    const { failures } = await f.run(...args, '--yes');
    assert.equal(failures.length, 1, args.join(' '));
    assert.match(failures[0], failure);
    assert.match(failures[0], /Nothing was (updated|written)/);
  }
  assert.deepEqual(f.reads, []);
  const { failures } = await f.run('--data', JSON.stringify([a, { sys_id: id(9), department: 'x' }]), '--yes');
  assert.match(failures[0], /1 of the 2 records are not in sys_user, or cannot be read: 0+9\. Nothing was updated/);
  // An instance that drops the sys_idIN filter returns other records: refused, never matched up.
  const list = f.app.sdk.list;
  f.app.sdk.list = async (table, params, opts) => table === 'sys_user' ? f.rows : list(table, params, opts);
  assert.match((await f.run('--data', JSON.stringify([b]), '--yes')).failures[0], /returned a record that was not asked for \(0{32}\)/);
  assert.deepEqual(f.writes, []);
});

test('update-many --yes writes each record its own fields and reads every one back', async () => {
  const f = fixture(150);
  const { failures, exitCode } = await f.run('--data', JSON.stringify(f.batch()), '--yes');
  assert.deepEqual([failures, exitCode], [[], undefined]);
  assert.deepEqual(f.writes.slice(0, 2), [[id(0), { department: 'dept0' }], [id(1), { department: 'dept1' }]]);
  assert.equal(f.writes.length, 150);
  // Two 100-record reads before the writes, two after: no per-record GET when every field persisted.
  assert.deepEqual(f.reads.map(query => query.split(',').length), [100, 50, 100, 50]);
  assert.deepEqual([f.ok.data.updated, f.ok.data.failed, f.ok.data.read_back.sys_ids.length, f.ok.data.read_back.mismatches, f.ok.data.verified], [150, [], 150, [], true]);
  assert.match(f.ok.opts.summary, /^Updated 150 record\(s\) in sys_user; read every one back/);
});

test('update-many reports a failed write or a field that did not persist, and exits nonzero', async () => {
  const failing = fixture(3);
  const update = failing.app.sdk.update;
  failing.app.sdk.update = async (table, sysId, body) => { if (sysId === id(1)) throw new Error('ACL denied'); return update(table, sysId, body); };
  assert.deepEqual(await failing.run('--data', JSON.stringify(failing.batch()), '--yes'), { failures: [], exitCode: 1 });
  assert.deepEqual([failing.ok.data.failed, failing.ok.data.read_back.mismatches, failing.ok.data.verified], [[{ sys_id: id(1), error: 'ACL denied' }], [], false]);
  assert.match(failing.ok.opts.summary, /incomplete or unverified: 2 updated, 1 failed of 3 in sys_user; read-back found 0 field/);

  const dropped = fixture(3);
  dropped.app.sdk.update = async (table, sysId) => { dropped.writes.push(sysId); return { sys_id: sysId }; };
  assert.deepEqual(await dropped.run('--data', JSON.stringify(dropped.batch()), '--yes'), { failures: [], exitCode: 1 });
  assert.deepEqual(dropped.ok.data.read_back.mismatches.map(m => [m.sys_id, m.field, m.sent, m.got]), [0, 1, 2].map(i => [id(i), 'department', `dept${i}`, 'old']));
  assert.deepEqual([dropped.ok.data.failed, dropped.ok.data.verified], [[], false]);
});
