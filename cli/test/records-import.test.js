import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { spawnSync } from 'node:child_process';
import { recordsCmd } from '../src/commands/records.js';
import { isMutationCommand } from '../src/mutations.js';
import { quoteShellArg } from '../src/helpers.js';

const id = n => String(n).padStart(32, '0');
const row = (table, n, { action = 'INSERT_OR_UPDATE', updated = '2026-11-25 06:00:00', mods = '3' } = {}) =>
  `<${table} action="${action}"><sys_id>${id(n)}</sys_id><sys_updated_on>${updated}</sys_updated_on><sys_mod_count>${mods}</sys_mod_count></${table}>`;
const unload = rows => `<?xml version="1.0" encoding="UTF-8"?>\n<unload unload_date="2026-11-25 06:48:57">\n${rows.join('\n')}\n</unload>\n`;
const FORM = '<form action="/sys_upload.do" method="post"><input name="sysparm_ck" value="tok123"><input type="file" name="attachFile"></form>';

const dirs = [];
after(() => { for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true }); });
function write(xml) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsn-import-'));
  dirs.push(dir);
  const file = path.join(dir, 'in.xml');
  fs.writeFileSync(file, xml);
  return file;
}

// db: table -> Map(sys_id -> row). upload: what the instance does with the file.
function fixture({ db = {}, upload = 'apply', form = FORM, unreadable = [] } = {}) {
  const commands = [];
  const builder = { command(c) { commands.push(c); return this; } };
  recordsCmd(fn => fn).builder(builder);
  const handler = commands.find(c => c.command === 'import <file>').handler;
  const calls = { requests: 0, posts: [], reads: [] };
  const tables = new Map(Object.entries(db).map(([t, rows]) => [t, new Map(rows.map(r => [r.sys_id, r]))]));
  let data;
  const app = {
    requireInstance() {},
    sdk: {
      baseURL: 'https://example.service-now.com',
      _warmSession: async () => { calls.requests++; return 'JSESSIONID=1'; },
      rawRequest: async (url, opts) => {
        calls.requests++;
        if (opts.method === 'GET') return form;
        calls.posts.push({ url, opts });
        if (upload === 'throw') throw new Error('fetch failed');
        if (upload === 'apply-then-throw' || upload === 'apply') {
          const xml = await opts.body.get('attachFile').text();
          for (const [, table, action, body] of xml.matchAll(/<(\w+) action="(\w+)">(.*?)<\/\1>/g)) {
            const field = name => body.match(new RegExp(`<${name}>(.*?)</${name}>`))?.[1];
            if (!tables.has(table)) tables.set(table, new Map());
            if (action === 'DELETE') tables.get(table).delete(field('sys_id'));
            else tables.get(table).set(field('sys_id'), { sys_id: field('sys_id'), sys_updated_on: field('sys_updated_on'), sys_mod_count: field('sys_mod_count') });
          }
          if (upload === 'apply-then-throw') throw new Error('socket hang up');
        }
        return '';
      },
      listStrict: async (table, params) => {
        calls.requests++;
        const ids = params.get('sysparm_query').replace(/^sys_idIN/, '').split(',');
        calls.reads.push({ table, ids, limit: params.get('sysparm_limit'), fields: params.get('sysparm_fields') });
        if (unreadable.includes(table)) throw new Error(`Invalid table ${table}`);
        return ids.map(i => tables.get(table)?.get(i)).filter(Boolean);
      },
    },
    ok(value, meta) { data = { value, meta }; },
  };
  return { calls, tables, get data() { return data; },
    run: async (args) => {
      const previous = process.exitCode;
      try { await handler({ yes: true, ...args }, app); return process.exitCode; } finally { process.exitCode = previous; }
    } };
}

test('import without --yes, or with --dry-run, previews the file and sends nothing', async () => {
  const file = write(unload([row('incident', 1), row('sys_journal_field', 2), row('incident', 3, { action: 'DELETE' })]));
  for (const args of [{ file, yes: false }, { file, yes: true, 'dry-run': true }]) {
    const f = fixture();
    await f.run(args);
    assert.equal(f.calls.requests, 0);
    assert.equal(f.data.value.dry_run, true);
    assert.deepEqual(f.data.value.tables, { incident: 2, sys_journal_field: 1 });
    assert.equal(f.data.value.deletes, 1);
    assert.equal(f.data.value.rerun, `jsn records import ${quoteShellArg(file)} --yes`);
    // The hint keeps the profile, so following it cannot import into another instance.
    const pinned = fixture();
    await pinned.run({ ...args, profile: 'target' });
    assert.equal(pinned.data.value.rerun, `jsn records import ${quoteShellArg(file)} --yes --profile ${quoteShellArg('target')}`);
    assert.match(f.data.meta.summary, /Dry run: would import 3 record\(s\) across 2 table\(s\), 1 marked DELETE; nothing was sent/);
  }
});

test('import refuses a file it could not verify, before any request', async () => {
  const cases = [
    ['<unload><incident action="INSERT_OR_UPDATE"><sys_id>', /Invalid unload XML/],
    ['<!DOCTYPE unload [<!ENTITY x SYSTEM "file:///etc/passwd">]><unload>&x;</unload>', /DOCTYPE/],
    ['<xml><incident/></xml>', /<unload> root/],
    [unload([]), /holds no records/],
    [unload(['<incident action="INSERT_OR_UPDATE"><active>true</active></incident>']), /needs a 32-character sys_id/],
    [unload([row('incident', 1, { action: 'INSERT' })]), /action "INSERT" is not INSERT_OR_UPDATE or DELETE/],
    [unload([row('incident', 1).replace(' action="INSERT_OR_UPDATE"', '')]), /action "" is not/],
    [unload([row('incident', 1), row('incident', 1, { action: 'DELETE' })]), /appears twice/],
    [unload([row('sys_remote_update_set', 1), row('sys_update_xml', 2)]), /jsn updatesets import/],
    [unload([row('x.y', 1)]), /Invalid table name in the file: x.y/],
  ];
  for (const [xml, message] of cases) {
    const f = fixture();
    await assert.rejects(f.run({ file: write(xml) }), message);
    assert.equal(f.calls.requests, 0);
    assert.equal(f.data, undefined);
  }
  const big = write(Buffer.alloc(50 * 1024 * 1024 + 1, 0x20));
  const f = fixture();
  await assert.rejects(f.run({ file: big }), /no larger than 50 MiB/);
  assert.equal(f.calls.requests, 0);
});

test('import uploads nothing when the upload form is unavailable', async () => {
  for (const form of ['<html>Log in</html>', FORM.replace('/sys_upload.do', '/login.do'), FORM.replace('attachFile', 'other'), FORM.replace(' value="tok123"', '')]) {
    const f = fixture({ form });
    await assert.rejects(f.run({ file: write(unload([row('incident', 1)])) }), /upload form is unavailable; nothing was uploaded/);
    assert.equal(f.calls.posts.length, 0);
    assert.equal(f.calls.reads.length, 0);
  }
});

test('import posts the file to sys_upload.do and reports success only when every record reads back as the file has it', async () => {
  const xml = unload([row('incident', 1), row('sys_journal_field', 2), row('incident', 3, { action: 'DELETE' })]);
  const f = fixture({ db: { incident: [{ sys_id: id(3), sys_updated_on: 'x', sys_mod_count: '0' }] } });
  assert.equal(await f.run({ file: write(xml) }), undefined);
  assert.equal(f.calls.posts.length, 1);
  const { url, opts } = f.calls.posts[0];
  assert.equal(url, 'https://example.service-now.com/sys_upload.do');
  assert.equal(opts.headers['X-UserToken'], 'tok123');
  assert.equal(opts.body.get('sysparm_ck'), 'tok123');
  assert.equal(opts.body.get('sysparm_target'), 'incident');
  // A referring URL or a Referer header turns success into a redirect (a 302 back to upload.do on a PDI).
  assert.equal(opts.body.has('sysparm_referring_url'), false);
  assert.equal(opts.headers.Referer, undefined);
  // The instance answers only once the load finishes.
  assert.equal(opts.timeout, 10 * 60 * 1000);
  assert.equal(await opts.body.get('attachFile').text(), xml);
  assert.equal(f.data.value.verified, true);
  assert.equal(f.data.value.landed, 3);
  assert.deepEqual(f.data.value.problems, []);
  assert.match(f.data.meta.summary, /^Imported 3 record\(s\) across 2 table\(s\), 1 marked DELETE; a re-read finds each record present \(gone, for DELETE\) with the file's sys_updated_on and sys_mod_count where it has them/);
  assert.deepEqual(f.calls.reads.map(r => [r.table, r.fields]), [['incident', 'sys_id,sys_updated_on,sys_mod_count'], ['sys_journal_field', 'sys_id,sys_updated_on,sys_mod_count']]);
});

test('an upload is judged by the re-read: answered but not loaded is never success, and a lost reply reports what landed', async () => {
  const xml = unload([row('incident', 1), row('incident', 2), row('incident', 3, { action: 'DELETE' })]);
  // Record 2 exists but differs from the file; record 3 should have been deleted.
  const f = fixture({ upload: 'noop', db: { incident: [{ sys_id: id(2), sys_updated_on: '2025-01-01 00:00:00', sys_mod_count: '3' }, { sys_id: id(3) }] } });
  assert.equal(await f.run({ file: write(xml) }), 1);
  assert.equal(f.data.value.verified, false);
  assert.equal(f.data.value.landed, 0);
  assert.deepEqual(f.data.value.problems.map(p => [p.sys_id, p.status]), [[id(1), 'missing'], [id(2), 'differs'], [id(3), 'still_present']]);
  assert.match(f.data.meta.summary, /^Import incomplete or unverified: 0 of 3 record\(s\) landed; 1 missing, 1 differs, 1 still present/);

  const one = unload([row('incident', 1)]);
  const landed = fixture({ upload: 'apply-then-throw' });
  assert.equal(await landed.run({ file: write(one) }), undefined);
  assert.equal(landed.data.value.verified, true);
  assert.equal(landed.data.value.upload_error, 'socket hang up');
  const lost = fixture({ upload: 'throw' });
  assert.equal(await lost.run({ file: write(one) }), 1);
  assert.equal(lost.data.value.verified, false);
  assert.equal(lost.data.value.upload_error, 'fetch failed');
  assert.deepEqual(lost.data.value.problems.map(p => p.status), ['missing']);
});

test('a table the instance cannot read is reported unverified, and reads stay in chunks of 100', async () => {
  const xml = unload([...Array.from({ length: 250 }, (_, i) => row('incident', i + 1)), row('u_gone', 999)]);
  const f = fixture({ unreadable: ['u_gone'] });
  assert.equal(await f.run({ file: write(xml) }), 1);
  assert.deepEqual(f.calls.reads.map(r => [r.table, r.ids.length, r.limit]), [['incident', 100, '100'], ['incident', 100, '100'], ['incident', 50, '50'], ['u_gone', 1, '1']]);
  assert.equal(f.data.value.landed, 250);
  assert.deepEqual(f.data.value.problems, [{ table: 'u_gone', sys_id: id(999), action: 'INSERT_OR_UPDATE', status: 'unreadable', error: 'Invalid table u_gone' }]);
});

test('import is a mutation that read-only profiles refuse, its dry run is local, and its help names its guards', () => {
  assert.equal(isMutationCommand({ _: ['records', 'import'] }), true);
  assert.equal(isMutationCommand({ _: ['records', 'import'], dryRun: true }), false);
  const result = spawnSync(process.execPath, ['cli/bin/jsn.js', 'records', 'import', '--help'], {
    cwd: new URL('../../', import.meta.url), encoding: 'utf8',
    env: { ...process.env, JSN_NO_VERSION_CHECK: '1', JSN_NO_SKILL_CHECK: '1' },
  });
  assert.equal(result.status, 0, result.stderr);
  for (const text of ['--yes', '--dry-run', 'action="DELETE"', 'business rules', 'exits nonzero']) assert.ok(result.stdout.includes(text), text);
});

// The XML import and the update manager as dev516729 has them. The import names a column's or label's update row from
// attributes on the row element, and a column row with neither those nor a name leaves a table with no name. The manager
// files a column under its table and name whatever its sys_update_name says, wraps a label's record in a second element,
// and leaves out the columns whose dictionary attribute is saver_exempt=exempt_always.
const SET = id(900), LOAN = 'x_1_demo_loan';
const EXEMPT = { sys_dictionary: ['sizeclass', 'sys_mod_count'], sys_db_object: ['sys_class_path'], sys_documentation: [] };
function platform({ drop = '' } = {}) {
  const db = {
    sys_dictionary: [{ sys_id: id(1), name: LOAN, element: 'borrower', comments: '', sizeclass: '10', sys_mod_count: '0', sys_update_name: `NULL_${id(1)}` }],
    sys_documentation: [{ sys_id: id(2), name: LOAN, element: 'borrower', language: 'en', label: 'Borrower', hint: '', sys_update_name: `sys_documentation_${LOAN}_borrower_en` }],
    sys_db_object: [{ sys_id: id(3), name: LOAN, label: 'Loan', access: 'public', sys_class_path: '/!!', sys_update_name: `sys_db_object_${id(3)}` }],
    sys_update_xml: [], sys_update_set: [{ sys_id: SET, name: 'work', state: 'in progress' }],
  };
  const uploads = [];
  const updateName = (table, r) => table === 'sys_db_object' ? `${table}_${r.sys_id}` : [table, r.name, r.element, r.language].filter(Boolean).join('_');
  const fields = (r, skip = []) => Object.entries(r).filter(([k]) => !skip.includes(k)).map(([k, v]) => `<${k}>${v}</${k}>`).join('');
  const file = (name, payload) => { db.sys_update_xml = [...db.sys_update_xml.filter(r => r.name !== name), { sys_id: id(800 + db.sys_update_xml.length), name, update_set: SET, payload }]; };
  const upload = xml => {
    uploads.push(xml);
    const [, table, attributes, body] = /<(\w+) action="INSERT_OR_UPDATE"([^>]*)>(.*)<\/\1>/s.exec(xml);
    const sent = Object.fromEntries([...body.matchAll(/<(\w+)>(.*?)<\/\1>/gs)].map(m => [m[1], m[2]]));
    Object.assign(db[table].find(r => r.sys_id === sent.sys_id), sent);
    if (table === 'sys_db_object') return;
    const named = name => new RegExp(` ${name}="([^"]*)"`).exec(attributes)?.[1] ?? null;
    if (table === 'sys_dictionary' && !named('table') && !sent.name) db.sys_db_object.push({ sys_id: id(700), name: '' });
    file([table, named('table'), named('element'), ...(table === 'sys_documentation' ? [named('language')] : [])].join('_'), `<record_update>${xml}</record_update>`);
  };
  class GlideRecord {
    constructor(table) { this.table = table; this.query_ = []; }
    get(sysId) { this.row = db[this.table].find(r => r.sys_id === sysId); return Boolean(this.row); }
    getValue(field) { return this.row[field] ?? null; }
    getFields() {
      const list = Object.keys(this.row).map(name => ({ getName: () => name, getED: () => ({ getAttribute: () => EXEMPT[this.table].includes(name) ? 'exempt_always' : null }) }));
      return { size: () => list.length, get: i => list[i] };
    }
    addQuery(field, value) { this.query_.push([field, value]); }
    query() { this.rows = db[this.table].filter(r => this.query_.every(([f, v]) => r[f] === v)); }
    next() { this.row = this.rows.shift(); return Boolean(this.row); }
  }
  class GlideUpdateManager2 {
    getUpdateName(gr) { return updateName(gr.table, gr.row); }
    saveRecord({ table, row: r }) {
      const inner = `<${table} action="INSERT_OR_UPDATE">${fields(r, [...EXEMPT[table], drop])}</${table}>`;
      file(updateName(table, r), `<record_update>${table === 'sys_documentation' ? `<${table} element="${r.element}" label="${r.label}" language="${r.language}" table="${r.name}">${inner}</${table}>` : inner}</record_update>`);
    }
  }
  const runBackgroundScript = async script => {
    const out = [];
    vm.runInNewContext(script, { GlideRecord, GlideUpdateManager2,
      GlideRecordXMLSerializer: class { serialize(gr) { return `<${gr.table}>${fields(gr.row)}</${gr.table}>`; } },
      GlideStringUtil: { base64Encode: text => Buffer.from(text).toString('base64') },
      gs: { info: line => out.push(line), getPreference: () => SET } });
    return { output: out.join('\n') };
  };
  const list = async (table, params) => (db[table] || []).filter(r => (params.get('sysparm_query') || '').split('^').every(term => {
    const [, field, value] = /^(\w+?)(?:=|IN)(.*)$/.exec(term) || [];
    return !field || String(r[field] ?? '') === value;
  }));
  const commands = [];
  recordsCmd(fn => fn).builder({ command(c) { commands.push(c); return this; } });
  const app = {
    requireInstance() {}, ok(value, meta) { app.done = meta.summary; }, mutationContext: { verified: true, update_set: { sys_id: SET, name: 'work' } },
    sdk: { list, listStrict: list, get: async (table, sysId) => db[table].find(r => r.sys_id === sysId), runBackgroundScript, _warmSession: async () => '',
      rawRequest: async (url, opts) => { if (opts.method === 'GET') return FORM; upload(await opts.body.get('attachFile').text()); return ''; } },
  };
  return { app, db, uploads, run: (command, args) => commands.find(c => c.command.startsWith(command)).handler({ yes: true, 'write-mode': 'metadata', ...args }, app) };
}

test('a metadata write to a column, a label or a table is filed under its own name, leaves nothing stray and proves its capture', async () => {
  for (const [table, n, field, name] of [
    ['sys_dictionary', 1, 'comments', `sys_dictionary_${LOAN}_borrower`],
    ['sys_documentation', 2, 'hint', `sys_documentation_${LOAN}_borrower_en`],
    ['sys_db_object', 3, 'access', `sys_db_object_${id(3)}`],
  ]) {
    const p = platform();
    await p.run('update', { table, 'sys-id': id(n), field: [`${field}=changed`] });
    assert.equal(p.app.done, `Updated record in ${table} through the XML import`);
    assert.deepEqual(p.db.sys_update_xml.map(r => r.name), [name], 'one update row, under the record\'s own name');
    assert.match(p.db.sys_update_xml[0].payload, new RegExp(`<${field}>changed</${field}>`));
    assert.deepEqual(p.db.sys_db_object.map(r => r.name), [LOAN], 'no table without a name');
    // A column the manager does save, missing from what it saved, still fails.
    const partial = platform({ drop: table === 'sys_db_object' ? 'label' : 'name' });
    await assert.rejects(partial.run('update', { table, 'sys-id': id(n), field: [`${field}=changed`] }), /capture does not match the live record snapshot .*\(field\(s\): (label|name)\)/);
  }
  // A supplied column the manager never saves is not in the update set, whatever its name starts with.
  for (const field of ['sizeclass', 'sys_mod_count']) {
    await assert.rejects(platform().run('update', { table: 'sys_dictionary', 'sys-id': id(1), field: [`${field}=20`] }), new RegExp(`capture could not be completed .*${field}`));
  }
  // Without its names a create would be filed under no table, or as the table's own row.
  const p = platform();
  for (const [table, field, needs] of [
    ['sys_dictionary', ['element=lost', 'comments=x'], 'name'],
    ['sys_dictionary', [`name=${LOAN}`, 'internal_type=string'], 'element'],
    ['sys_documentation', [`name=${LOAN}`, 'label=x'], 'language'],
  ]) await assert.rejects(p.run('create', { table, field }), new RegExp(`A ${table} record needs ${needs}: .*Nothing was written`));
  assert.deepEqual(p.uploads, []);
});
