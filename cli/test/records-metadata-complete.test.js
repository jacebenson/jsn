// Issue #1118: a metadata write must send the complete record, not just the
// supplied fields, or the update-set capture it replaces is partial.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { recordsCmd } from '../src/commands/records.js';
import { findHandler } from './support/command-test-helpers.js';
import { makeApp } from './support/app-test-helpers.js';

const TABLE = 'item_option_new';
const ITEM = 'a'.repeat(32);
const CAT_ITEM = 'b'.repeat(32);
const FORM = '<form action="/sys_upload.do" method="post"><input name="sysparm_ck" value="tok123"><input type="file" name="attachFile"></form>';

const COLUMNS = ['name', 'cat_item', 'type', 'active', 'help_text', 'question_text', 'reference_qual', 'comments', 'sys_created_on', 'sys_updated_on', 'sys_mod_count'];

const snap = (overrides = {}) => ({
  sys_id: ITEM,
  name: 'my_variable',
  cat_item: CAT_ITEM,
  type: '8',
  active: 'true',
  help_text: 'Old help',
  question_text: '',
  reference_qual: 'old_qual',
  comments: '2026-01-02 00:00:00 fixture: old note',
  sys_created_on: '2026-01-01 00:00:00',
  sys_updated_on: '2026-01-02 00:00:00',
  sys_mod_count: '4',
  ...overrides,
});

const decode = text => text
  .replaceAll('&lt;', '<').replaceAll('&gt;', '>')
  .replaceAll('&quot;', '"').replaceAll('&apos;', "'").replaceAll('&amp;', '&');

function fixture({ record = snap(), columns = COLUMNS, metadataDenied = false, metadataIncomplete = false, omitFields = [], defaults = {} } = {}) {
  const state = { record: record ? { ...record } : null };
  const uploads = [];
  const tableWrites = [];
  const snapshotReads = [];
  const applyUpload = xml => {
    const open = /<(\w+) action="INSERT_OR_UPDATE">/.exec(xml);
    const body = open ? xml.slice(open.index + open[0].length, xml.lastIndexOf(`</${open[1]}>`)) : '';
    const fields = {};
    for (const match of body.matchAll(/<([a-z][a-z0-9_]*)>([\s\S]*?)<\/\1>/g)) fields[match[1]] = decode(match[2]);
    state.record = state.record ? { ...state.record, ...fields } : { ...defaults, ...fields };
  };
  const listImpl = async (table, params, options = {}) => {
    const query = String(params.get('sysparm_query') ?? '');
    let result;
    if (table === 'sys_db_object') {
      if (metadataDenied) throw Object.assign(new Error('403 Forbidden'), { status: 403 });
      const named = /^name=(\w+)$/.exec(query)?.[1];
      result = named ? [{ sys_id: 'd'.repeat(32), name: named, super_class: '' }] : [];
    } else if (table === 'sys_dictionary') {
      if (metadataDenied) throw Object.assign(new Error('403 Forbidden'), { status: 403 });
      const names = /^nameIN([^^]+)/.exec(query)?.[1]?.split(',') ?? [];
      result = names.flatMap(name => (name === TABLE ? columns : []).map((element, index) => ({
        sys_id: `${index + 1}`.padStart(32, '0'), name, element, internal_type: 'string', reference: '',
      })));
    } else if (table === TABLE) {
      const ids = /^sys_idIN(.+)$/.exec(query)?.[1]?.split(',');
      if (ids) result = state.record && ids.includes(state.record.sys_id) ? [{ ...state.record }] : [];
      else if (query === `sys_id=${state.record?.sys_id}` && state.record) {
        const display = params.get('sysparm_display_value');
        if (!params.get('sysparm_fields')) snapshotReads.push({ query, display });
        const row = { ...state.record };
        for (const field of omitFields) delete row[field];
        if (display !== 'false' && row.cat_item === CAT_ITEM) row.cat_item = { value: CAT_ITEM, display_value: 'Fixture Item' };
        result = [row];
      } else result = [];
    } else result = [];
    if (options.responseMetadata) options.responseMetadata.total = metadataIncomplete ? result.length + 1 : result.length;
    return result;
  };
  const sdk = {
    baseURL: 'https://example.service-now.com',
    _warmSession: async () => 'JSESSIONID=1',
    rawRequest: async (url, opts = {}) => {
      if (url.includes('/upload.do')) return FORM;
      if (url.includes('/sys_upload.do')) {
        uploads.push(await opts.body.get('attachFile').text());
        applyUpload(uploads.at(-1));
        return '';
      }
      throw new Error(`unexpected raw request: ${url}`);
    },
    list: listImpl,
    listStrict: listImpl,
    create: async (...args) => { tableWrites.push(['create', ...args]); return {}; },
    update: async (...args) => { tableWrites.push(['update', ...args]); return {}; },
    delete: async (...args) => { tableWrites.push(['delete', ...args]); },
  };
  return {
    sdk, uploads, tableWrites, snapshotReads,
    get record() { return state.record; },
    handler(command) { return findHandler(recordsCmd(fn => fn), command); },
    app() { return makeApp({ sdk }); },
  };
}

describe('metadata writes preserve the complete record', () => {
  it('update merges the supplied fields into the full raw snapshot before importing', async () => {
    const fake = fixture();
    const app = fake.app();
    const stderr = process.stderr.write;
    let warnings = '';
    process.stderr.write = text => { warnings += String(text); return true; };
    try {
      await fake.handler('update')({
        table: TABLE, 'sys-id': ITEM, 'write-mode': 'metadata', yes: true,
        field: ['help_text=Updated help', 'reference_qual='],
      }, app);
    } finally { process.stderr.write = stderr; }

    assert.equal(warnings, '');
    assert.equal(fake.uploads.length, 1);
    const xml = fake.uploads[0];
    assert.match(xml, /<name>my_variable<\/name>/);
    assert.match(xml, new RegExp(`<cat_item>${CAT_ITEM}</cat_item>`));
    assert.doesNotMatch(xml, /Fixture Item/);
    assert.match(xml, /<type>8<\/type>/);
    assert.match(xml, /<active>true<\/active>/);
    assert.match(xml, /<help_text>Updated help<\/help_text>/);
    assert.match(xml, /<question_text><\/question_text>/);
    assert.match(xml, /<reference_qual><\/reference_qual>/);
    assert.match(xml, /<sys_created_on>2026-01-01 00:00:00<\/sys_created_on>/);
    assert.doesNotMatch(xml, /<sys_updated_on>|<sys_mod_count>|<comments>/);
    assert.ok(fake.snapshotReads.some(read => read.display === 'false'), 'snapshot read must request raw values');
    assert.deepEqual(fake.tableWrites, []);
  });

  it('update refuses an ACL-limited snapshot before any write', async () => {
    const fake = fixture({ omitFields: ['type'] });
    const app = fake.app();
    await assert.rejects(fake.handler('update')({
      table: TABLE, 'sys-id': ITEM, 'write-mode': 'metadata', yes: true,
      field: ['help_text=Updated help'],
    }, app), /complete|omitted|ACL-built|snapshot/i);
    assert.deepEqual(fake.uploads, []);
    assert.deepEqual(fake.tableWrites, []);
    assert.equal(app.outputCalls.length, 0);
  });

  it('update refuses unreadable table metadata before any write', async () => {
    const fake = fixture({ metadataDenied: true });
    const app = fake.app();
    await assert.rejects(fake.handler('update')({
      table: TABLE, 'sys-id': ITEM, 'write-mode': 'metadata', yes: true,
      field: ['help_text=Updated help'],
    }, app), /metadata|complete|nothing was written/i);
    assert.deepEqual(fake.uploads, []);
    assert.deepEqual(fake.tableWrites, []);
  });

  it('create re-imports the full record after reading its instance defaults', async () => {
    const fake = fixture({
      record: null,
      columns: ['name', 'type', 'active', 'question_text'],
      defaults: { name: 'default_var', type: '6', active: 'true', sys_created_on: '2026-12-15 00:00:00', sys_updated_on: '2026-12-15 00:00:00', sys_mod_count: '0' },
    });
    const app = fake.app();
    await fake.handler('create')({
      table: TABLE, 'write-mode': 'metadata', yes: true,
      field: ['question_text=What is your name?'],
    }, app);

    assert.equal(fake.uploads.length, 2);
    const second = fake.uploads[1];
    assert.match(second, /<name>default_var<\/name>/);
    assert.match(second, /<type>6<\/type>/);
    assert.match(second, /<active>true<\/active>/);
    assert.match(second, /<question_text>What is your name\?<\/question_text>/);
    assert.match(second, /<sys_created_on>2026-12-15 00:00:00<\/sys_created_on>/);
    assert.doesNotMatch(second, /<sys_updated_on>|<sys_mod_count>/);
    assert.deepEqual(fake.tableWrites, []);
  });

  it('metadata create refuses --yes missing, unreadable metadata, or an unreadable post-create snapshot', async () => {
    const noYes = fixture({ record: null, columns: ['name', 'question_text'] });
    await assert.rejects(noYes.handler('create')({
      table: TABLE, 'write-mode': 'metadata', field: ['question_text=What?'],
    }, noYes.app()), /--yes/i);
    assert.deepEqual(noYes.uploads, []);
    assert.deepEqual(noYes.tableWrites, []);

    const denied = fixture({ record: null, columns: ['name', 'question_text'], metadataDenied: true });
    await assert.rejects(denied.handler('create')({
      table: TABLE, 'write-mode': 'metadata', yes: true, field: ['question_text=What?'],
    }, denied.app()), /metadata|complete|nothing was written/i);
    assert.deepEqual(denied.uploads, []);
    assert.deepEqual(denied.tableWrites, []);

    const partialReadback = fixture({ record: null, columns: ['name', 'question_text'], omitFields: ['name'] });
    await assert.rejects(partialReadback.handler('create')({
      table: TABLE, 'write-mode': 'metadata', yes: true, field: ['question_text=What?'],
    }, partialReadback.app()), /was created.*update-set capture may be partial/i);
    assert.equal(partialReadback.uploads.length, 1);
    assert.deepEqual(partialReadback.tableWrites, []);
  });
});
