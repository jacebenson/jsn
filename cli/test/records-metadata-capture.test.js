// Issue #1118: metadata mode writes through the XML import. A tracked record's
// update-set entry must hold the whole record, including untouched fields and
// create defaults. jsn writes the supplied fields once through the import and
// then asks the platform to recapture the live record (the same
// GlideUpdateManager2 background-script contract forms/lists set use); jsn
// never reads a client snapshot to import back, so it cannot overwrite a
// concurrent edit, replay journal text, or depend on dictionary completeness.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { recordsCmd } from '../src/commands/records.js';
import { SDKClient } from '../src/sdk.js';
import { findHandler } from './support/command-test-helpers.js';
import { makeApp } from './support/app-test-helpers.js';

const TABLE = 'item_option_new';
const ITEM = 'a'.repeat(32);
const SET = '9'.repeat(32);
const OTHER = '8'.repeat(32);
const FORM = '<form action="/sys_upload.do" method="post"><input name="sysparm_ck" value="tok123"><input type="file" name="attachFile"></form>';

const record = (overrides = {}) => ({
  sys_id: ITEM,
  name: 'my_variable',
  cat_item: 'b'.repeat(32),
  type: '8',
  active: 'true',
  help_text: 'Old help',
  question_text: '',
  reference_qual: 'old_qual',
  custom_journal_note: 'old journal text',
  sys_update_name: `${TABLE}_${ITEM}`,
  ...overrides,
});

const decode = text => text
  .replaceAll('&lt;', '<').replaceAll('&gt;', '>')
  .replaceAll('&quot;', '"').replaceAll('&apos;', "'").replaceAll('&amp;', '&');

const esc = text => String(text).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
const recordXml = (row, table) => `<record_update><${table} action="INSERT_OR_UPDATE">${Object.entries(row).map(([field, v]) => `<${field}>${esc(v ?? '')}</${field}>`).join('')}</${table}></record_update>`;
// Live probe on dev506821: GlideRecord.getXML is undefined; the supported
// global GlideRecordXMLSerializer.serialize(gr) returns the table element XML
// without a record_update wrapper or action attribute.
const serializerXml = (row, table, extras = '') => `<?xml version="1.0" encoding="UTF-8"?><${table}>${Object.entries(row).map(([field, v]) => `<${field}>${esc(v ?? '')}</${field}>`).join('')}${extras}</${table}>`;

function fixture({
  initial = record(),
  defaults = {},
  tracked = true,
  metadataDenied = false,
  metadataIncomplete = false,
  effectiveSet = SET,
  scriptError = null,
  beforeUpload = null,
  initialUpdates = [],
  saveRecordNoop = false,
  capturedPayload = null,
  partialCaptureOnImport = true,
  serializerExtras = '',
} = {}) {
  const store = {
    [TABLE]: initial ? [{ ...initial }] : [],
    sys_update_xml: initialUpdates.map(row => ({ ...row })),
    sys_update_set: [{ sys_id: SET, name: 'keys', state: 'in progress', application: 'global' }],
    sys_db_object: [{ sys_id: 'd'.repeat(32), name: TABLE, super_class: '' }],
    sys_dictionary: ['name', 'cat_item', 'type', 'active', 'help_text', 'question_text', 'reference_qual', 'virtual_only', 'custom_journal_note']
      .map((element, index) => ({ sys_id: `${index + 1}`.padStart(32, '0'), name: TABLE, element, internal_type: 'string', reference: '', virtual: element === 'virtual_only' ? 'true' : 'false' })),
  };
  const uploads = [];
  const scripts = [];
  const tableWrites = [];
  const reads = [];
  const value = v => (v && typeof v === 'object' ? v.value : v) ?? '';
  const matches = (row, query) => query.split('^').filter(c => c && !c.startsWith('ORDERBY')).every(clause => {
    let match;
    if ((match = /^([a-z_]+)ISNOTEMPTY$/.exec(clause))) return Boolean(value(row[match[1]]));
    if ((match = /^([a-z_]+)IN(.*)$/.exec(clause))) return match[2].split(',').includes(value(row[match[1]]));
    if ((match = /^([a-z_]+)=(.*)$/.exec(clause))) return value(row[match[1]]) === match[2];
    throw new Error(`fixture cannot evaluate ${clause}`);
  });
  const listImpl = async (table, params, options = {}) => {
    const query = String(params.get('sysparm_query') ?? '');
    let rows;
    if (table === 'sys_db_object') {
      if (metadataDenied) throw Object.assign(new Error('403 Forbidden'), { status: 403 });
      rows = store.sys_db_object.filter(row => matches(row, query));
    } else if (table === 'sys_dictionary') {
      if (metadataDenied) throw Object.assign(new Error('403 Forbidden'), { status: 403 });
      const names = /^nameIN([^^]+)/.exec(query)?.[1]?.split(',') ?? [];
      rows = store.sys_dictionary.filter(row => names.includes(row.name));
    } else {
      rows = (store[table] || []).filter(row => matches(row, query));
    }
    if (options.responseMetadata) options.responseMetadata.total = metadataIncomplete ? rows.length + 1 : rows.length;
    if (table !== 'sys_db_object' && table !== 'sys_dictionary') reads.push({ table, query });
    return rows.map(row => ({ ...row }));
  };
  const applyUpload = xml => {
    const open = /<(\w+) action="INSERT_OR_UPDATE">/.exec(xml);
    const body = open ? xml.slice(open.index + open[0].length, xml.lastIndexOf(`</${open[1]}>`)) : '';
    const fields = {};
    for (const match of body.matchAll(/<([a-z][a-z0-9_]*)>([\s\S]*?)<\/\1>/g)) fields[match[1]] = decode(match[2]);
    const sysId = fields.sys_id;
    const existing = store[TABLE].find(row => row.sys_id === sysId);
    if (existing) Object.assign(existing, fields);
    else store[TABLE].push({ ...defaults, ...fields, sys_update_name: `${TABLE}_${sysId}` });
    // A real XML import captures only the supplied fields for this tracked row.
    const saved = store[TABLE].find(row => row.sys_id === sysId);
    const name = value(saved?.sys_update_name);
    if (tracked && name && partialCaptureOnImport) {
      const partial = `<record_update><${TABLE} action="INSERT_OR_UPDATE"><sys_id>${sysId}</sys_id>${Object.entries(fields).filter(([f]) => f !== 'sys_id').map(([f, v]) => `<${f}>${v}</${f}>`).join('')}</${TABLE}></record_update>`;
      store.sys_update_xml = store.sys_update_xml.filter(row => !(row.name === name && value(row.update_set) === SET));
      store.sys_update_xml.push({ sys_id: 'e'.repeat(32), name, update_set: SET, sys_mod_count: '0', sys_updated_on: '2026-01-01 00:00:00', payload: partial });
    }
  };
  const runBackgroundScript = async script => {
    scripts.push(script);
    if (scriptError) throw new Error(scriptError);
    const out = [];
    class GlideRecord {
      constructor(table) { this.table = table; this._row = null; this._rows = []; this._i = -1; this._q = []; }
      get(sysID) { this._row = (store[this.table] || []).find(row => value(row.sys_id) === sysID) || null; return Boolean(this._row); }
      getUniqueValue() { return value(this._row?.sys_id); }
      getTableName() { return this.table; }
      getValue(field) { return value(this._row?.[field]); }
      addQuery(field, expected) { this._q.push([field, expected]); }
      query() { this._rows = (store[this.table] || []).filter(row => this._q.every(([f, v]) => value(row[f]) === v)); this._i = -1; }
      next() { this._i += 1; this._row = this._rows[this._i] || null; return Boolean(this._row); }
    }
    class GlideRecordXMLSerializer {
      serialize(gr) {
        return gr._row ? serializerXml(gr._row, gr.table, serializerExtras) : '';
      }
    }
    class GlideUpdateManager2 {
      saveRecord(gr) {
        if (saveRecordNoop) return { ok: true };
        const table = gr.getTableName();
        const row = (store[table] || []).find(item => value(item.sys_id) === gr.getUniqueValue());
        if (!row) return null;
        const name = value(row.sys_update_name);
        const payload = capturedPayload ?? recordXml(row, table);
        const old = store.sys_update_xml.find(item => item.name === name && value(item.update_set) === sessionSet);
        if (old) { old.payload = payload; old.sys_mod_count = String(Number(old.sys_mod_count || 0) + 1); }
        else store.sys_update_xml.push({ sys_id: 'f'.repeat(32), name, update_set: sessionSet, sys_mod_count: '1', sys_updated_on: '2026-01-01 00:00:01', payload });
        return { ok: true };
      }
    }
    const sessionSet = effectiveSet;
    const sandbox = {
      GlideRecord, GlideUpdateManager2, GlideRecordXMLSerializer,
      GlideStringUtil: { base64Encode: text => Buffer.from(String(text ?? ''), 'utf8').toString('base64') },
      gs: { info: line => out.push(String(line)), getPreference: name => (name === 'sys_update_set' ? sessionSet : '') },
      String, Array, Object, Number, JSON,
    };
    vm.runInNewContext(script, sandbox, { timeout: 5000 });
    // Run the real SDK output-extraction boundary: the platform returns the
    // script lines in HTML and the SDK trims each line and drops blank lines.
    const html = `<html><body><pre>${out.join('\n').replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')}</pre></body></html>`;
    return { output: SDKClient.prototype._extractScriptOutput(html), execution_id: null };
  };
  const sdk = {
    baseURL: 'https://dev.example.service-now.com',
    request: async () => ({ result: { current: { sysId: effectiveSet, name: effectiveSet === SET ? 'keys' : 'other', displayValue: effectiveSet === SET ? 'keys' : 'other' } } }),
    _warmSession: async () => 'JSESSIONID=1',
    rawRequest: async (url, opts = {}) => {
      if (url.includes('/upload.do')) return FORM;
      if (url.includes('/sys_upload.do')) {
        const xml = await opts.body.get('attachFile').text();
        uploads.push(xml);
        beforeUpload?.({ store, xml });
        applyUpload(xml);
        return '';
      }
      throw new Error(`unexpected raw request: ${url}`);
    },
    list: listImpl,
    listStrict: listImpl,
    runBackgroundScript,
    create: async (...args) => { tableWrites.push(['create', ...args]); return {}; },
    update: async (...args) => { tableWrites.push(['update', ...args]); return {}; },
    delete: async (...args) => { tableWrites.push(['delete', ...args]); },
  };
  const app = makeApp({
    sdk,
    ...(tracked ? { mutationContext: { verified: true, update_set: { sys_id: SET, name: 'keys', state: 'in progress', application_id: 'global' } } } : {}),
  });
  return { store, uploads, scripts, tableWrites, reads, app, sdk };
}

const run = async (fake, command, argv) => {
  const handler = findHandler(recordsCmd(fn => fn), command);
  return handler(argv, fake.app);
};

describe('metadata write recaptures the complete record on the platform', () => {
  it('update imports supplied fields only and recaptures the live complete record without metadata or journal replay', async () => {
    for (const options of [
      { metadataDenied: true, metadataIncomplete: true },
      { metadataDenied: false, metadataIncomplete: false, initial: record({ sys_created_on: undefined }) },
    ]) {
      const fake = fixture({
        ...options,
        beforeUpload: ({ store }) => { store[TABLE][0].name = 'concurrent_name'; },
      });
      await run(fake, 'update', {
        table: TABLE, 'sys-id': ITEM, 'write-mode': 'metadata', yes: true,
        field: ['help_text=Updated help'],
      });

      assert.equal(fake.uploads.length, 1);
      const xml = fake.uploads[0];
      assert.match(xml, /<help_text>Updated help<\/help_text>/);
      assert.doesNotMatch(xml, /<name>|<reference_qual>|<custom_journal_note>|old journal text|<virtual_only>/, 'no client snapshot may be re-imported');
      assert.equal(fake.store[TABLE][0].name, 'concurrent_name', 'an untouched concurrent edit must survive');
      assert.equal(fake.store[TABLE][0].custom_journal_note, 'old journal text', 'journal text must not be replayed');

      assert.equal(fake.scripts.length, 1);
      assert.match(fake.scripts[0], new RegExp(ITEM));
      const updates = fake.store.sys_update_xml.filter(row => row.update_set === SET && row.name === `${TABLE}_${ITEM}`);
      assert.equal(updates.length, 1);
      assert.match(updates[0].payload, /<name>concurrent_name<\/name>/);
      assert.match(updates[0].payload, /<help_text>Updated help<\/help_text>/);
      assert.match(updates[0].payload, /<type>8<\/type>/);
      assert.deepEqual(fake.tableWrites, []);
    }
  });

  it('create imports once and recaptures the whole record with its instance defaults', async () => {
    const fake = fixture({
      initial: null,
      defaults: { name: 'default_var', type: '6', active: 'true', sys_created_on: '2026-12-15 00:00:00' },
    });
    await run(fake, 'create', {
      table: TABLE, 'write-mode': 'metadata', yes: true,
      field: ['question_text=What is your name?'],
    });

    assert.equal(fake.uploads.length, 1, 'create must not upload a second full-record import');
    const sysId = /<sys_id>([a-f0-9]{32})<\/sys_id>/.exec(fake.uploads[0])?.[1];
    assert.ok(sysId);
    assert.equal(fake.scripts.length, 1);
    assert.match(fake.scripts[0], new RegExp(sysId));

    const updates = fake.store.sys_update_xml.filter(row => row.update_set === SET && row.name === `${TABLE}_${sysId}`);
    assert.equal(updates.length, 1);
    assert.match(updates[0].payload, /<name>default_var<\/name>/);
    assert.match(updates[0].payload, /<type>6<\/type>/);
    assert.match(updates[0].payload, /<active>true<\/active>/);
    assert.match(updates[0].payload, /<question_text>What is your name\?<\/question_text>/);
    assert.match(updates[0].payload, new RegExp(`<sys_created_on>2026-12-15 00:00:00</sys_created_on>`));
    assert.deepEqual(fake.tableWrites, []);
  });

  it('a failed recapture after create or update reports the identity and partial-capture warning, never success', async () => {
    const update = fixture({ scriptError: 'background script denied' });
    await assert.rejects(run(update, 'update', {
      table: TABLE, 'sys-id': ITEM, 'write-mode': 'metadata', yes: true,
      field: ['help_text=Updated help'],
    }), error => {
      assert.match(error.message, new RegExp(ITEM));
      assert.match(error.message, /updated/i);
      assert.match(error.message, /capture.*partial|partial.*capture/i);
      return true;
    });
    assert.equal(update.uploads.length, 1);
    assert.equal(update.app.outputCalls.length, 0);
    assert.deepEqual(update.tableWrites, []);

    const create = fixture({ initial: null, scriptError: 'background script denied' });
    let createdId = '';
    await assert.rejects(run(create, 'create', {
      table: TABLE, 'write-mode': 'metadata', yes: true,
      field: ['question_text=What?'],
    }), error => {
      createdId = /([a-f0-9]{32})/.exec(error.message)?.[1] || '';
      assert.match(error.message, /created/i);
      assert.match(error.message, /capture.*partial|partial.*capture/i);
      return error.message.includes(createdId) && createdId.length === 32;
    });
    assert.ok(createdId);
    assert.equal(create.uploads.length, 1);
    assert.equal(create.app.outputCalls.length, 0);
    assert.deepEqual(create.tableWrites, []);
  });

  it('refuses before writing when --yes is missing, capture cannot run, or the session set differs', async () => {
    const noYes = fixture();
    await assert.rejects(run(noYes, 'update', {
      table: TABLE, 'sys-id': ITEM, 'write-mode': 'metadata',
      field: ['help_text=Updated help'],
    }), /--yes/i);
    assert.equal(noYes.uploads.length, 0);
    assert.equal(noYes.scripts.length, 0);

    const unsupported = fixture();
    delete unsupported.app.sdk.runBackgroundScript;
    await assert.rejects(run(unsupported, 'update', {
      table: TABLE, 'sys-id': ITEM, 'write-mode': 'metadata', yes: true,
      field: ['help_text=Updated help'],
    }), /background script/i);
    assert.equal(unsupported.uploads.length, 0);
    assert.deepEqual(unsupported.tableWrites, []);

    const wrongSet = fixture({ effectiveSet: OTHER });
    await assert.rejects(run(wrongSet, 'update', {
      table: TABLE, 'sys-id': ITEM, 'write-mode': 'metadata', yes: true,
      field: ['help_text=Updated help'],
    }), /update set|session/i);
    assert.equal(wrongSet.uploads.length, 0);
    assert.deepEqual(wrongSet.tableWrites, []);
  });

  it('leaves untracked metadata writes on the single XML import with no recapture script', async () => {
    const fake = fixture({ tracked: false });
    await run(fake, 'update', {
      table: TABLE, 'sys-id': ITEM, 'write-mode': 'metadata', yes: true,
      field: ['help_text=Updated help'],
    });
    assert.equal(fake.uploads.length, 1);
    assert.equal(fake.scripts.length, 0);
    assert.equal(fake.store[TABLE][0].help_text, 'Updated help');
  });

  it('rejects a stale existing capture when saveRecord is a no-op and the live record changed', async () => {
    const stale = recordXml(record(), TABLE);
    const fake = fixture({
      partialCaptureOnImport: false,
      saveRecordNoop: true,
      initialUpdates: [{
        sys_id: 'c'.repeat(32), name: `${TABLE}_${ITEM}`, update_set: SET,
        sys_mod_count: '2', sys_updated_on: '2026-01-01 00:00:00', payload: stale,
      }],
    });
    await assert.rejects(run(fake, 'update', {
      table: TABLE, 'sys-id': ITEM, 'write-mode': 'metadata', yes: true,
      field: ['help_text=Updated help'],
    }), /capture.*partial|could not be completed/i);
    assert.equal(fake.uploads.length, 1);
    assert.equal(fake.app.outputCalls.length, 0);
    assert.equal(fake.store.sys_update_xml[0].payload, stale, 'the no-op left the stale row in place');
  });

  it('rejects malformed or incomplete capture payloads without reporting success', async () => {
    const good = recordXml(record({ help_text: 'Updated help' }), TABLE);
    const inner = good.slice(good.indexOf('>') + 1, good.lastIndexOf('</record_update>'));
    const cases = [
      ['wrong root', `<wrong>${inner}</wrong>`],
      ['nested record', `<record_update><wrapper>${inner}</wrapper></record_update>`],
      ['missing action', good.replace(' action="INSERT_OR_UPDATE"', '')],
      ['wrong action', good.replace('action="INSERT_OR_UPDATE"', 'action="UPDATE"')],
      ['doctype', `<!DOCTYPE record_update [<!ENTITY x "y">]>${good}`],
      ['incomplete fields', `<record_update><${TABLE} action="INSERT_OR_UPDATE"><sys_id>${ITEM}</sys_id><help_text>Updated help</help_text></${TABLE}></record_update>`],
    ];
    for (const [label, payload] of cases) {
      const fake = fixture({ capturedPayload: payload });
      await assert.rejects(run(fake, 'update', {
        table: TABLE, 'sys-id': ITEM, 'write-mode': 'metadata', yes: true,
        field: ['help_text=Updated help'],
      }), error => {
        assert.match(error.message, /capture.*partial|could not be completed/i, label);
        return true;
      });
      assert.equal(fake.uploads.length, 1, label);
      assert.equal(fake.app.outputCalls.length, 0, label);
    }
  });

  it('preserves authored whitespace and blank lines through the SDK script-output boundary', async () => {
    const script = 'var x = 1;\n\n    indented();\n';
    const fake = fixture({ initial: record({ script }) });
    await run(fake, 'update', {
      table: TABLE, 'sys-id': ITEM, 'write-mode': 'metadata', yes: true,
      field: ['help_text=Updated help'],
    });
    const update = fake.store.sys_update_xml.find(row => row.update_set === SET && row.name === `${TABLE}_${ITEM}`);
    assert.match(update.payload, /<script>var x = 1;\n\n {4}indented\(\);\n<\/script>/);
  });

  it('rejects a whitespace-only stale capture through the SDK script-output boundary', async () => {
    const stale = recordXml(record({ help_text: 'Updated help', script: 'var x = 1;\nindented();\n' }), TABLE);
    const fake = fixture({
      initial: record({ help_text: 'Updated help', script: 'var x = 1;\n\n    indented();\n' }),
      partialCaptureOnImport: false,
      saveRecordNoop: true,
      initialUpdates: [{
        sys_id: 'c'.repeat(32), name: `${TABLE}_${ITEM}`, update_set: SET,
        sys_mod_count: '2', sys_updated_on: '2026-01-01 00:00:00', payload: stale,
      }],
    });
    await assert.rejects(run(fake, 'update', {
      table: TABLE, 'sys-id': ITEM, 'write-mode': 'metadata', yes: true,
      field: ['help_text=Updated help'],
    }), /capture does not match the live record snapshot/i);
    assert.equal(fake.app.outputCalls.length, 0);
  });

  it('ignores only exact empty serializer delete_multiple directives absent from the stored capture', async () => {
    const directives = `<sys_translated_text action="delete_multiple" query="documentkey=${ITEM}"/><fx_price action="delete_multiple" query="id=${ITEM}"/>`;
    const fake = fixture({
      initial: record({ sys_translated_text: 'real translation text' }),
      serializerExtras: directives,
    });
    await run(fake, 'update', {
      table: TABLE, 'sys-id': ITEM, 'write-mode': 'metadata', yes: true,
      field: ['help_text=Updated help'],
    });
    const updates = fake.store.sys_update_xml.filter(row => row.update_set === SET && row.name === `${TABLE}_${ITEM}`);
    assert.equal(updates.length, 1);
    assert.match(updates[0].payload, /<help_text>Updated help<\/help_text>/);
    assert.match(updates[0].payload, /<sys_translated_text>real translation text<\/sys_translated_text>/);
  });

  it('accepts exact empty synthetic directives as record_update siblings alongside the table record', async () => {
    const siblings = `<sys_translated_text action="delete_multiple" query="documentkey=${ITEM}"/><fx_price action="delete_multiple" query="id=${ITEM}"/>`;
    const base = recordXml(record({ help_text: 'Updated help' }), TABLE);
    const payload = base
      .replace('<record_update>', `<record_update sys_domain="global" table="${TABLE}">`)
      .replace('</record_update>', `${siblings}</record_update>`);
    const fake = fixture({ capturedPayload: payload, serializerExtras: siblings });
    await run(fake, 'update', {
      table: TABLE, 'sys-id': ITEM, 'write-mode': 'metadata', yes: true,
      field: ['help_text=Updated help'],
    });
    const updates = fake.store.sys_update_xml.filter(row => row.update_set === SET && row.name === `${TABLE}_${ITEM}`);
    assert.equal(updates.length, 1);
    assert.equal(updates[0].payload, payload);
    assert.ok(fake.app.outputCalls.length > 0);
  });

  it('rejects extra, malformed, nested, duplicate, or text-bearing record_update siblings', async () => {
    const sibling = `<sys_translated_text action="delete_multiple" query="documentkey=${ITEM}"/>`;
    const cases = [
      ['other record node', `<other action="INSERT_OR_UPDATE"><sys_id>${ITEM}</sys_id></other>`],
      ['second table record', `<${TABLE} action="INSERT_OR_UPDATE"><sys_id>${ITEM}</sys_id></${TABLE}>`],
      ['missing query', '<sys_translated_text action="delete_multiple"/>'],
      ['wrong query record', `<sys_translated_text action="delete_multiple" query="documentkey=${'b'.repeat(32)}"/>`],
      ['nonempty directive', `<sys_translated_text action="delete_multiple" query="documentkey=${ITEM}">text</sys_translated_text>`],
      ['nested directive', `<sys_translated_text action="delete_multiple" query="documentkey=${ITEM}"><x/></sys_translated_text>`],
      ['duplicate directive', `${sibling}${sibling}`],
      ['unexpected text', `unexpected${sibling}`],
    ];
    for (const [label, suffix] of cases) {
      const payload = recordXml(record({ help_text: 'Updated help' }), TABLE)
        .replace('</record_update>', `${suffix}</record_update>`);
      const fake = fixture({ capturedPayload: payload });
      await assert.rejects(run(fake, 'update', {
        table: TABLE, 'sys-id': ITEM, 'write-mode': 'metadata', yes: true,
        field: ['help_text=Updated help'],
      }), error => {
        assert.match(error.message, /capture.*partial|could not be completed/i, label);
        return true;
      });
      assert.equal(fake.app.outputCalls.length, 0, label);
    }
  });

  it('still compares nonempty same-name fields and rejects malformed or nested serializer directives', async () => {
    const stale = recordXml(record({ help_text: 'Updated help', sys_translated_text: 'old translation text' }), TABLE);
    const nonempty = fixture({
      initial: record({ help_text: 'Old help', sys_translated_text: 'live translation text' }),
      serializerExtras: `<sys_translated_text action="delete_multiple" query="documentkey=${ITEM}"/><fx_price action="delete_multiple" query="id=${ITEM}"/>`,
      partialCaptureOnImport: false,
      saveRecordNoop: true,
      initialUpdates: [{
        sys_id: 'c'.repeat(32), name: `${TABLE}_${ITEM}`, update_set: SET,
        sys_mod_count: '2', sys_updated_on: '2026-01-01 00:00:00', payload: stale,
      }],
    });
    await assert.rejects(run(nonempty, 'update', {
      table: TABLE, 'sys-id': ITEM, 'write-mode': 'metadata', yes: true,
      field: ['help_text=Updated help'],
    }), /capture does not match the live record snapshot/i);

    for (const [label, extras] of [
      ['real same-name value absent from capture', '<fx_price>0</fx_price>'],
      ['nonempty delete_multiple directive', `<fx_price action="delete_multiple" query="id=${ITEM}">0</fx_price>`],
      ['missing query', '<fx_price action="delete_multiple"/>'],
      ['wrong record query', `<fx_price action="delete_multiple" query="id=${'b'.repeat(32)}"/>`],
      ['extra attribute', `<fx_price action="delete_multiple" query="id=${ITEM}" extra="x"/>`],
      ['nested directive', `<fx_price action="delete_multiple" query="id=${ITEM}"><amount>0</amount></fx_price>`],
    ]) {
      const fake = fixture({ serializerExtras: extras });
      await assert.rejects(run(fake, 'update', {
        table: TABLE, 'sys-id': ITEM, 'write-mode': 'metadata', yes: true,
        field: ['help_text=Updated help'],
      }), error => {
        assert.match(error.message, /capture.*partial|could not be completed/i, label);
        return true;
      });
      assert.equal(fake.app.outputCalls.length, 0, label);
    }
  });
});
