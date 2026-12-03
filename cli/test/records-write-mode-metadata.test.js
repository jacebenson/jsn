// --write-mode metadata: write a record through the instance's XML import.
//
// The Table API answers 200 and drops a field it will not write (deny write
// ACL, a value the field's choice list rejects), which leaves a half-built
// record. These tests pin the escape hatch: the same unload XML that
// `records import` loads, built from the create/update payload.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { recordsCmd } from '../src/commands/records.js';
import { buildRecordXML, newRecordSysId, verifyRecordXML, writeRecordViaImport } from '../src/record-xml-write.js';

const FORM = '<form action="/sys_upload.do" method="post"><input name="sysparm_ck" value="tok123"><input type="file" name="attachFile"></form>';
const SYS_ID = 'a'.repeat(32);

const dirs = [];
after(() => { for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true }); });

// ─── document builder ───

test('buildRecordXML writes one INSERT_OR_UPDATE record and escapes text', () => {
  const xml = buildRecordXML({ table: 'catalog_ui_policy_action', sysId: SYS_ID,
    data: { ui_policy: 'b'.repeat(32), catalog_variable: 'IO:abc', visible: false, short_description: 'a & b <c> "d"' } });
  assert.match(xml, /^<\?xml version="1.0" encoding="UTF-8"\?>\n<unload>\n<catalog_ui_policy_action action="INSERT_OR_UPDATE">\n<sys_id>a{32}<\/sys_id>/);
  assert.match(xml, /<ui_policy>b{32}<\/ui_policy>/);
  assert.match(xml, /<visible>false<\/visible>/);
  assert.match(xml, /<short_description>a &amp; b &lt;c&gt; &quot;d&quot;<\/short_description>/);
  assert.match(xml, /<\/catalog_ui_policy_action>\n<\/unload>\n$/);
});

test('a generated document proves itself: every value reads back exactly as sent', () => {
  const data = { short_description: 'a & b <c> "d" \'e\'', catalog_variable: 'IO:4b6a8fa597837110eca34ae8f6890dfc', visible: 'false' };
  const xml = buildRecordXML({ table: 'catalog_ui_policy_action', sysId: SYS_ID, data });
  const landed = verifyRecordXML(xml, { table: 'catalog_ui_policy_action', sysId: SYS_ID, data });
  assert.equal(landed.fields.short_description, data.short_description);
  assert.equal(landed.fields.catalog_variable, data.catalog_variable);
  assert.equal(landed.fields.visible, 'false');
  assert.equal(landed.fields.sys_id, SYS_ID);
});

test('the generated document is refused when it would not say what was sent', () => {
  const data = { short_description: 'value' };
  const xml = buildRecordXML({ table: 'incident', sysId: SYS_ID, data });
  const cases = [
    [xml.replace('>value<', '><'), { table: 'incident' },
      // an emptied element now parses as an empty value, so it is a mismatch, not a parse error
      /does not carry field "short_description" faithfully|dropped field/],
    [xml.replace('>value<', '>other<'), { table: 'incident' }, /does not carry field "short_description" faithfully/],
    [xml.replace(/<incident /, '<problem ').replace(/<\/incident>/, '</problem>'), { table: 'incident' }, /names problem/],
    [xml.replace(SYS_ID, 'f'.repeat(32)), { table: 'incident' }, /carries sys_id/],
    [xml.replace('>value<', '>value<extra>1</extra>').replace('</incident>', 'extra>'), { table: 'incident' }, /does not parse|added field/],
    ['<!DOCTYPE unload><unload/>', { table: 'incident' }, /DOCTYPE/],
  ];
  for (const [doc, extra, message] of cases) {
    assert.throws(() => verifyRecordXML(doc, { table: extra.table, sysId: SYS_ID, data }), message);
  }
});

test('buildRecordXML refuses input the import could not load or verify', () => {
  assert.throws(() => buildRecordXML({ table: 'x.y', sysId: SYS_ID, data: { a: '1' } }), /Invalid table name/);
  assert.throws(() => buildRecordXML({ table: 'incident', sysId: 'abc', data: { a: '1' } }), /32-character sys_id/);
  assert.throws(() => buildRecordXML({ table: 'incident', sysId: SYS_ID, data: { 'bad-name': '1' } }), /Invalid field name/);
  assert.throws(() => buildRecordXML({ table: 'incident', sysId: SYS_ID, data: { caller: { nested: '1' } } }), /must be a scalar/);
  assert.throws(() => buildRecordXML({ table: 'incident', sysId: SYS_ID, data: { sys_id: SYS_ID } }), /No fields to write/);
});

test('a reference given as its sys_id survives and a wrapped value is unwrapped', () => {
  const xml = buildRecordXML({ table: 'incident', sysId: SYS_ID, data: { caller_id: { value: 'c'.repeat(32) }, state: '2' } });
  assert.match(xml, /<caller_id>c{32}<\/caller_id>/);
});

test('a generated sys_id is 32 lowercase hex characters', () => {
  assert.match(newRecordSysId(), /^[a-f0-9]{32}$/);
});

// ─── command handlers ───

// db: table -> [row]. upload: what the instance does with the file.
function fixture({ db = {}, upload = 'apply', createResult = {}, listRows, dropFields = false } = {}) {
  const commands = [];
  const builder = { command(c) { commands.push(c); return this; } };
  recordsCmd(fn => fn).builder(builder);
  const tables = new Map(Object.entries(db).map(([t, rows]) => [t, new Map(rows.map(r => [r.sys_id, { ...r }]))]));
  const calls = { posts: [], creates: 0, updates: 0, gets: 0 };
  let data;
  const rowFor = (table, id) => tables.get(table)?.get(id);
  const sdk = {
    baseURL: 'https://example.service-now.com',
    _warmSession: async () => 'JSESSIONID=1',
    create: async () => { calls.creates++; return createResult; },
    update: async () => { calls.updates++; return createResult; },
    rawRequest: async (url, opts = {}) => {
      if (opts.method === 'GET') return FORM;
      calls.posts.push({ url, opts });
      if (upload === 'apply' || upload === 'apply-then-throw') {
        const xml = await opts.body.get('attachFile').text();
        for (const [, table, action, body] of xml.matchAll(/<(\w+) action="(\w+)">([\s\S]*?)<\/\1>/g)) {
          const field = name => body.match(new RegExp(`<${name}>([\\s\\S]*?)</${name}>`))?.[1];
          if (!tables.has(table)) tables.set(table, new Map());
          const id = field('sys_id');
          if (action === 'DELETE') tables.get(table).delete(id);
          // dropFields models a load that created the row but lost the values.
          else tables.get(table).set(id, dropFields ? { sys_id: id } : { ...(tables.get(table)?.get(id) || {}), ...Object.fromEntries(
            [...body.matchAll(/<(\w+)>([\s\S]*?)<\/\1>/g)].map(([, n, v]) => [n, v])) });
        }
        if (upload === 'apply-then-throw') throw new Error('socket hang up');
      }
      return '';
    },
    // verifyUnloadImport: sys_idINa,b
    listStrict: async (table, params) => params.get('sysparm_query').replace(/^sys_idIN/, '').split(',')
      .map(id => rowFor(table, id)).filter(Boolean),
    // verifyWriteBack (sys_id=<id>) and resolveRecord (sys_id<id>)
    list: async (table, params) => {
      calls.gets++;
      const query = params.get('sysparm_query') || '';
      const single = query.match(/^sys_id=([a-f0-9]{32})$/i);
      if (single) return [rowFor(table, single[1]) || { sys_id: single[1] }];
      if (listRows) return listRows(table, params);
      const partial = query.match(/^sys_id(STARTSWITH|<)([a-f0-9]+)$/i);
      if (partial) return [...(tables.get(table)?.values() || [])].filter(r => r.sys_id.startsWith(partial[2]));
      return [];
    },
  };
  const app = {
    requireInstance() {},
    sdk,
    getEffectiveInstance: () => 'https://example.service-now.com',
    config: { activeProfile: 'test' },
    ok(value, meta) { data = { value, meta }; },
  };
  return { calls, tables, get data() { return data; },
    run: async (command, args) => {
      const handler = commands.find(c => c.command === command).handler;
      const previous = process.exitCode;
      try { await handler(args, app); } finally { process.exitCode = previous; }
    } };
}

async function captureStderr(fn) {
  const written = [];
  const original = process.stderr.write;
  process.stderr.write = chunk => { written.push(String(chunk)); return true; };
  try { await fn(); } finally { process.stderr.write = original; }
  return written.join('');
}

const PAYLOAD = {
  ui_policy: 'b'.repeat(32), catalog_item: 'c'.repeat(32),
  catalog_variable: 'IO:4b6a8fa597837110eca34ae8f6890dfc',
  variable: 'section_text', visible: 'false', disabled: 'ignore',
};

test('create --write-mode metadata loads the record through sys_upload.do, not the Table API', async () => {
  const f = fixture();
  await f.run('create', { table: 'catalog_ui_policy_action', data: JSON.stringify(PAYLOAD), 'write-mode': 'metadata', yes: true });
  assert.equal(f.calls.creates, 0, 'the Table API must not be used');
  assert.equal(f.calls.posts.length, 1);
  assert.equal(f.calls.posts[0].url, 'https://example.service-now.com/sys_upload.do');
  const xml = await f.calls.posts[0].opts.body.get('attachFile').text();
  assert.match(xml, new RegExp(`<ui_policy>${PAYLOAD.ui_policy}</ui_policy>`));
  assert.match(xml, /<catalog_variable>IO:4b6a8fa597837110eca34ae8f6890dfc<\/catalog_variable>/);
  // The record is reported from a read of what actually landed.
  assert.equal(f.data.value.ui_policy, PAYLOAD.ui_policy);
  assert.equal(f.data.value.catalog_variable, PAYLOAD.catalog_variable);
  assert.match(f.data.meta.summary, /Created record in catalog_ui_policy_action through the XML import/);
});

test('create --write-mode metadata fails when the import does not land the record', async () => {
  const f = fixture({ upload: 'noop' });
  await assert.rejects(
    f.run('create', { table: 'catalog_ui_policy_action', data: JSON.stringify(PAYLOAD), 'write-mode': 'metadata', yes: true }),
    /did not confirm the write/);
  assert.equal(f.data, undefined, 'a load the instance answered but did not apply is never reported as success');
});

test('update --write-mode metadata sends only the supplied fields and keeps the rest', async () => {
  const f = fixture({ db: { catalog_ui_policy_action: [{ sys_id: SYS_ID, ...PAYLOAD, disabled: 'ignore', mandatory: 'true', order: '100' }] } });
  await f.run('update', { table: 'catalog_ui_policy_action', 'sys-id': SYS_ID,
    data: JSON.stringify({ ui_policy: 'd'.repeat(32), visible: 'true' }), 'write-mode': 'metadata', yes: true });
  assert.equal(f.calls.updates, 0, 'the Table API must not be used');
  assert.equal(f.calls.posts.length, 1);
  const xml = await f.calls.posts[0].opts.body.get('attachFile').text();
  assert.match(xml, /<ui_policy>d{32}<\/ui_policy>/);
  assert.match(xml, /<visible>true<\/visible>/);
  assert.doesNotMatch(xml, /<catalog_item>/, 'unsupplied fields are not rewritten');
  assert.equal(f.data.value.ui_policy, 'd'.repeat(32));
  assert.equal(f.data.value.mandatory, 'true', 'a partial import merges; it does not clear the other fields');
});

test('the Table API path names the escape hatch when it drops a field', async () => {
  const f = fixture({ createResult: { sys_id: SYS_ID, ui_policy: '', catalog_item: 'c'.repeat(32), catalog_variable: '' } });
  const stderr = await captureStderr(() => f.run('create', { table: 'catalog_ui_policy_action', data: JSON.stringify(PAYLOAD) }));
  assert.match(stderr, /field "ui_policy" was not persisted/);
  assert.match(stderr, /Repair this record with: jsn records update/);
});

test('--strict still exits nonzero when the Table API drops a field', async () => {
  const f = fixture({ createResult: { sys_id: SYS_ID, ui_policy: '', catalog_item: 'c'.repeat(32) } });
  await assert.rejects(
    captureStderr(() => f.run('create', { table: 'catalog_ui_policy_action', data: JSON.stringify(PAYLOAD), strict: true })),
    /Strict mode: .* not persisted after create/);
});

test('writeRecordViaImport refuses a document the import cannot verify', async () => {
  const sdk = { _warmSession: async () => '', rawRequest: async () => FORM,
    listStrict: async () => [] };
  await assert.rejects(writeRecordViaImport(sdk, { table: 'incident', sysId: SYS_ID, data: { short_description: 'x' } }),
    /did not confirm the write/);
});

// ─── review findings ───

test('metadata mode refuses the write without --yes and sends nothing', async () => {
  const f = fixture();
  await assert.rejects(
    f.run('create', { table: 'catalog_ui_policy_action', data: JSON.stringify(PAYLOAD), 'write-mode': 'metadata' }),
    /writes in system context and skips business rules; pass --yes/);
  assert.equal(f.calls.posts.length, 0, 'nothing may be uploaded before the confirmation');
  assert.equal(f.calls.creates, 0);
});

test('a field cleared to an empty string round-trips as empty, not as missing', () => {
  const data = { short_description: '', visible: 'false' };
  const xml = buildRecordXML({ table: 'incident', sysId: SYS_ID, data });
  const landed = verifyRecordXML(xml, { table: 'incident', sysId: SYS_ID, data });
  assert.equal(landed.fields.short_description, '');
});

test('CRLF content survives the round trip that a parser would normalize away', () => {
  const data = { short_description: 'line one\r\nline two' };
  const xml = buildRecordXML({ table: 'incident', sysId: SYS_ID, data });
  assert.match(xml, /line one&#13;\nline two/);
  const landed = verifyRecordXML(xml, { table: 'incident', sysId: SYS_ID, data });
  assert.equal(landed.fields.short_description, data.short_description);
  // LF-only text is untouched.
  const lf = buildRecordXML({ table: 'incident', sysId: SYS_ID, data: { short_description: 'a\nb' } });
  assert.match(lf, /<short_description>a\nb<\/short_description>/);
});

test('an array-valued field is refused instead of being silently dropped', () => {
  assert.throws(() => buildRecordXML({ table: 'incident', sysId: SYS_ID, data: { short_description: ['a', 'b'] } }),
    /an array is not/);
});

test('an upload whose response was lost is reconciled by the value read-back', async () => {
  const f = fixture({ upload: 'apply-then-throw' });
  await f.run('create', { table: 'catalog_ui_policy_action', data: JSON.stringify(PAYLOAD), 'write-mode': 'metadata', yes: true });
  assert.equal(f.data.value.ui_policy, PAYLOAD.ui_policy, 'the re-read proves the load landed');
  assert.match(f.data.meta.summary, /through the XML import/);
});

test('an upload error that the read-back does not confirm is a failure', async () => {
  // The record is present but the supplied fields are not: the command must not
  // call that success just because the importer's own check passed.
  const f = fixture({ upload: 'apply-then-throw', db: {} , dropFields: true });
  await assert.rejects(
    f.run('create', { table: 'catalog_ui_policy_action', data: JSON.stringify(PAYLOAD), 'write-mode': 'metadata', yes: true }),
    /The XML upload failed .*does not confirm the supplied values/);
  assert.equal(f.data, undefined);
});

test('the create repair advice updates the record it just made instead of creating another', async () => {
  const f = fixture({ createResult: { sys_id: SYS_ID, ui_policy: '', catalog_item: 'c'.repeat(32) } });
  const stderr = await captureStderr(() => f.run('create', { table: 'catalog_ui_policy_action', data: JSON.stringify(PAYLOAD) }));
  assert.match(stderr, new RegExp(`Repair this record with: jsn records update --table catalog_ui_policy_action --sys-id ${SYS_ID} --write-mode metadata`));
  assert.doesNotMatch(stderr, /jsn records create .*--write-mode metadata/);
});