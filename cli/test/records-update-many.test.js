import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { yargs } from '../src/cli-adapter.js';
import { recordsCmd } from '../src/commands/records.js';
import { quoteShellArg } from '../src/helpers.js';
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
        const metadata = queryMetadataFixture(table, params, opts, 'sys_user', ['department', 'title', 'work_notes', 'condition']);
        if (metadata) return metadata.map(row => row.element === 'condition' ? { ...row, internal_type: 'conditions' } : row);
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
  const file = path.join(dir, 'batch file.json');
  for (const args of [[], ['--yes', '--dry-run']]) {
    const f = fixture(3);
    fs.writeFileSync(file, JSON.stringify(f.batch()));
    const { failures } = await f.run('--data-file', file, ...args);
    assert.deepEqual(failures, []);
    assert.deepEqual(f.writes, []);
    assert.equal(f.ok.data.dry_run, true);
    assert.deepEqual(f.ok.data.records[1], { sys_id: id(1), current: { department: 'old' }, set: { department: 'dept1' } });
    assert.equal(f.ok.data.rerun, `jsn records update-many --table sys_user --data-file ${quoteShellArg(file)} --yes`);
    assert.match(f.ok.opts.summary, /^Dry run: 3 record\(s\) in sys_user would be updated; nothing was written/);
  }
  // The preview needed the intent flags on a customization table, so its rerun carries them.
  const f = fixture(2);
  const commands = [];
  recordsCmd(fn => fn).builder({ command(c) { commands.push(c); return this; } });
  const data = JSON.stringify([{ sys_id: id(0), title: 'Clerk' }, { sys_id: id(1), title: '2026-12-17 10:00:00' }]);
  await commands.find(c => c.command === 'update-many').handler({ table: 'sys_user', data, limit: 200, expectScope: 'global', expectUpdateSet: 'Lane 5' }, f.app);
  assert.match(f.ok.data.rerun, / --expect-scope global --expect-update-set 'Lane 5' --yes$/);
  // A date-time in any entry, not only the first value of its field, gets the zone warning.
  assert.match(f.ok.opts.meta.warnings[0], /^Date-times \(title\) are written exactly as given/);
  // A dictionary the caller cannot read is asked for once for the whole batch, not once per entry.
  const denied = fixture(150);
  const list = denied.app.sdk.list;
  let dictionary = 0;
  denied.app.sdk.list = async (table, ...rest) => table === 'sys_dictionary' ? Promise.reject(Object.assign(new Error('denied'), { status: 403, dictionary: ++dictionary })) : list(table, ...rest);
  assert.deepEqual((await denied.run('--data', JSON.stringify(denied.batch()))).failures, []);
  assert.deepEqual([dictionary, denied.ok.data.count], [1, 150]);
  assert.equal(isMutationCommand({ _: ['records', 'update-many'] }), true);
  assert.equal(operationOf({ _: ['records', 'update-many'] }), 'update');
});

test('update-many refuses a bad batch, a bad entry, a missing record or a batch over --limit before any write', async () => {
  const f = fixture(3);
  const [a, b] = f.batch();
  for (const [args, failure] of [
    [[], /Supply exactly one of --data, --data-file or --data-stdin/],
    [['--data', '{"sys_id":"x"}'], /nonempty JSON array/],
    [['--data', '[]'], /nonempty JSON array/],
    [['--data', '[1]'], /Entry 1 is not a JSON object/],
    [['--data', JSON.stringify([a, { sysId: id(1), data: { department: 'x' } }])], /Entry 2 has no "sys_id" of 32 hex characters \(its keys: sysId, data\)/],
    [['--data', JSON.stringify([a, a])], /Entry 2 repeats sys_id/],
    [['--data', JSON.stringify([{ sys_id: id(0) }])], /Entry 1 \(0+\) has no fields to set/],
    [['--data', JSON.stringify([a, b]), '--limit', '1'], /holds 2 records, more than --limit 1/],
    // Each entry is checked as its own update would be, not only the first value of each field.
    [['--data', JSON.stringify([a, { sys_id: id(1), departmnt: 'x' }])], /^Entry 2: None of the supplied fields \("departmnt"\) is a column on sys_user/],
    [['--data', JSON.stringify([{ ...a, condition: 'active=true' }, { ...b, condition: 'Active is true' }])], /^Entry 2: sys_user "condition" is a conditions field and the value is its display text/],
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

test('update-many --yes writes each record its own fields, reads every one back, and exits nonzero on a failed or dropped write', async () => {
  const f = fixture(150);
  assert.deepEqual(await f.run('--data', JSON.stringify(f.batch()), '--yes'), { failures: [], exitCode: undefined });
  assert.deepEqual(f.writes.slice(0, 2), [[id(0), { department: 'dept0' }], [id(1), { department: 'dept1' }]]);
  assert.equal(f.writes.length, 150);
  // Two 100-record reads before the writes, two after: no per-record GET when every field persisted.
  assert.deepEqual(f.reads.map(query => query.split(',').length), [100, 50, 100, 50]);
  assert.deepEqual([f.ok.data.updated, f.ok.data.failed, f.ok.data.read_back.sys_ids.length, f.ok.data.read_back.mismatches, f.ok.data.verified], [150, [], 150, [], true]);
  assert.match(f.ok.opts.summary, /^Updated 150 record\(s\) in sys_user; read every one back/);

  // A refused write and an empty reply each count as failed, even for a journal field the read-back cannot compare.
  const failing = fixture(3);
  const update = failing.app.sdk.update;
  failing.app.sdk.update = async (table, sysId, body) => sysId === id(1) ? Promise.reject(new Error('ACL denied')) : sysId === id(2) ? null : update(table, sysId, body);
  const notes = failing.batch().map(({ sys_id }) => ({ sys_id, work_notes: 'merged' }));
  assert.deepEqual(await failing.run('--data', JSON.stringify(notes), '--yes'), { failures: [], exitCode: 1 });
  assert.deepEqual(failing.ok.data.failed.map(f => [f.sys_id, f.error]), [[id(1), 'ACL denied'], [id(2), failing.ok.data.failed[1].error]]);
  assert.match(failing.ok.data.failed[1].error, /update of sys_user/);
  assert.deepEqual([failing.ok.data.updated, failing.ok.data.verified], [1, false]);
  assert.match(failing.ok.opts.summary, /incomplete or unverified: 1 updated, 2 failed of 3 in sys_user/);

  const dropped = fixture(3);
  dropped.app.sdk.update = async (table, sysId) => { dropped.writes.push(sysId); return { sys_id: sysId }; };
  assert.deepEqual(await dropped.run('--data', JSON.stringify(dropped.batch()), '--yes'), { failures: [], exitCode: 1 });
  assert.deepEqual(dropped.ok.data.read_back.mismatches.map(m => [m.sys_id, m.field, m.sent, m.got]), [0, 1, 2].map(i => [id(i), 'department', `dept${i}`, 'old']));
  assert.deepEqual([dropped.ok.data.failed, dropped.ok.data.verified], [[], false]);
});
