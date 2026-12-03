// A field name the table does not have is dropped by the instance with no
// error, so a write that names one looks like it worked. These tests pin the
// advisory that says so, and pin its refusal to guess: unreadable metadata
// must never produce a warning about a write it could not evaluate.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { unknownFields, fieldSuggestions, unknownFieldWarning, writeUnknownFieldWarnings } from '../src/field-check.js';

const id = letter => letter.repeat(32);

function metadataSdk({ fields, deny = false } = {}) {
  const calls = [];
  const rows = fields || {
    sys_ui_policy: [
      // internal_type and reference are both required: without them the reader
      // reports the metadata as incomplete and nothing is asserted.
      { sys_id: id('a'), name: 'sys_ui_policy', element: 'short_description', internal_type: 'string', reference: '' },
      { sys_id: id('b'), name: 'sys_ui_policy', element: 'conditions', internal_type: 'string', reference: '' },
      { sys_id: id('c'), name: 'sys_ui_policy', element: 'catalog_item', internal_type: 'reference', reference: 'sc_cat_item' },
    ],
  };
  return {
    calls,
    async list(table, params, opts = {}) {
      calls.push({ table, query: params.get('sysparm_query') });
      if (deny) throw Object.assign(new Error('denied'), { status: 403 });
      if (table === 'sys_db_object') {
        const name = (params.get('sysparm_query') || '').replace(/^name=/, '');
        return rows[name] ? [{ sys_id: id('9'), name, super_class: '' }] : [];
      }
      if (table === 'sys_dictionary') {
        const owners = (params.get('sysparm_query').match(/^nameIN([^^]+)/) || [])[1]?.split(',') || [];
        const result = owners.flatMap(owner => rows[owner] || []);
        // Completeness is proved by the count the instance reports; without it
        // the metadata is 'incomplete' and nothing is asserted either way.
        if (opts.responseMetadata) opts.responseMetadata.total = result.length;
        return result;
      }
      return [];
    },
  };
}

test('a misspelled field is reported with the column it probably meant', async () => {
  const found = await unknownFields(metadataSdk(), 'sys_ui_policy', { short_description: 'x', condition: 'IO:abcLIKEsnagit' });
  assert.deepEqual(found.map(entry => entry.field), ['condition']);
  assert.equal(found[0].suggestions[0], 'conditions');
});

test('known fields and system fields produce no advisory', async () => {
  const found = await unknownFields(metadataSdk(), 'sys_ui_policy', {
    short_description: 'x', conditions: 'IO:abcLIKEsnagit', catalog_item: id('c'), sys_id: id('d'), sys_scope: 'global',
  });
  assert.deepEqual(found, []);
});

test('an unreadable or invisible table produces no advisory, never a refusal', async () => {
  assert.deepEqual(await unknownFields(metadataSdk({ deny: true }), 'sys_ui_policy', { condition: 'x' }), []);
  assert.deepEqual(await unknownFields(metadataSdk(), 'sys_ui_policy', {}), []);
  // A table the instance does not return metadata for is "no opinion", not "no such field".
  assert.deepEqual(await unknownFields(metadataSdk(), 'not_a_table', { condition: 'x' }), []);
  assert.deepEqual(await unknownFields(undefined, 'sys_ui_policy', { condition: 'x' }), []);
});

test('the warning names the field, the table, and that the rest of the write still applies', async () => {
  const found = await unknownFields(metadataSdk(), 'sys_ui_policy', { condition: 'x' });
  const line = unknownFieldWarning('sys_ui_policy', found[0]);
  assert.match(line, /field "condition" is not a column on sys_ui_policy/);
  assert.match(line, /did you mean "conditions"\?/);
  assert.match(line, /drops it without error and the rest of the write still applies/);
});

test('suggestions stay close: an unrelated name gets no guess', () => {
  const metadata = { hierarchy: ['sys_ui_policy'], fields: { sys_ui_policy: { short_description: {}, conditions: {} } } };
  assert.deepEqual(fieldSuggestions('sys_ui_policy', metadata, 'zzz_totally_unrelated'), []);
});

test('the printing helper writes one warning per unknown field to stderr', async () => {
  const written = [];
  const original = process.stderr.write;
  process.stderr.write = chunk => { written.push(String(chunk)); return true; };
  try {
    await writeUnknownFieldWarnings({ sdk: metadataSdk(), getEffectiveInstance: () => '', config: {} }, 'sys_ui_policy',
      { condition: 'x', conditionz: 'y' });
  } finally { process.stderr.write = original; }
  const text = written.join('');
  assert.match(text, /field "condition" is not a column/);
  assert.match(text, /field "conditionz" is not a column/);
  assert.equal(text.split('\n').filter(Boolean).length, 2);
});

test('metadata is read once per table and reused from the cache', async () => {
  const sdk = metadataSdk();
  const cache = new Map();
  const store = {
    get: key => (cache.has(key) ? { payload: cache.get(key) } : null),
    set: (key, payload) => cache.set(key, payload),
    refresh: () => {},
  };
  await unknownFields(sdk, 'sys_ui_policy', { condition: 'x' }, { cache: store });
  const afterFirst = sdk.calls.filter(call => call.table === 'sys_dictionary').length;
  await unknownFields(sdk, 'sys_ui_policy', { condition: 'y' }, { cache: store });
  assert.equal(sdk.calls.filter(call => call.table === 'sys_dictionary').length, afterFirst, 'the second call reads the cache');
});