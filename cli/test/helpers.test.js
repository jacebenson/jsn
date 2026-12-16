import { before, describe, it } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

describe('getStringField', () => {
  let getStringField;

  it('extracts simple string fields', async () => {
    ({ getStringField } = await import('../src/helpers.js'));
    assert.strictEqual(getStringField({ number: 'INC001' }, 'number'), 'INC001');
  });

  it('extracts display_value from reference fields', async () => {
    ({ getStringField } = await import('../src/helpers.js'));
    assert.strictEqual(getStringField({ assigned_to: { display_value: 'John Smith', value: 'abc123' } }, 'assigned_to'), 'John Smith');
  });

  it('falls back to value when display_value is absent', async () => {
    ({ getStringField } = await import('../src/helpers.js'));
    assert.strictEqual(getStringField({ category: { value: 'network' } }, 'category'), 'network');
  });

  it('returns empty string for null/undefined', async () => {
    ({ getStringField } = await import('../src/helpers.js'));
    assert.strictEqual(getStringField({}, 'missing'), '');
    assert.strictEqual(getStringField(null, 'field'), '');
    assert.strictEqual(getStringField({ x: null }, 'x'), '');
  });
});

describe('formatRecordForDisplay', () => {
  let formatRecordForDisplay;

  it('extracts simple string fields from records', async () => {
    ({ formatRecordForDisplay } = await import('../src/helpers.js'));
    const record = { sys_id: 'abc123', number: 'INC001', short_description: 'Test incident', priority: '1' };
    const result = formatRecordForDisplay(record, ['number', 'short_description', 'priority']);
    assert.strictEqual(result.number, 'INC001');
    assert.strictEqual(result.short_description, 'Test incident');
    assert.strictEqual(result.priority, '1');
    assert.strictEqual(result.sys_id, 'abc123');
  });

  it('extracts display values from reference fields', async () => {
    ({ formatRecordForDisplay } = await import('../src/helpers.js'));
    const record = {
      sys_id: 'abc123',
      number: { display_value: 'INC001', value: 'sysid1' },
      assigned_to: { display_value: 'John Smith', value: 'user123' },
    };
    const result = formatRecordForDisplay(record, ['number', 'assigned_to']);
    assert.strictEqual(result.number, 'INC001');
    assert.strictEqual(result.assigned_to, 'John Smith');
  });

  it('handles empty records', async () => {
    ({ formatRecordForDisplay } = await import('../src/helpers.js'));
    const result = formatRecordForDisplay({}, ['number']);
    assert.strictEqual(result.number, '');
  });
});

describe('findOmittedColumns', () => {
  it('returns requested columns absent from every returned row', async () => {
    const { findOmittedColumns } = await import('../src/helpers.js');
    const rows = [
      {
        sys_id: { display_value: 'id1', value: 'id1' },
        number: { display_value: 'DMND001', value: 'DMND001' },
        description: { display_value: '', value: '' },
      },
    ];
    assert.deepStrictEqual(
      findOmittedColumns(rows, ['number', 'description', 'state_label']),
      ['state_label']
    );
  });

  it('returns empty array when records are empty or wildcard * is requested', async () => {
    const { findOmittedColumns } = await import('../src/helpers.js');
    assert.deepStrictEqual(findOmittedColumns([], ['number', 'state_label']), []);
    assert.deepStrictEqual(findOmittedColumns([{ sys_id: '1' }], ['*']), []);
  });
});

describe('truncateString', () => {
  it('returns short strings unchanged', async () => {
    const { truncateString } = await import('../src/helpers.js');
    assert.strictEqual(truncateString('hello', 10), 'hello');
  });

  it('truncates long strings', async () => {
    const { truncateString } = await import('../src/helpers.js');
    const result = truncateString('This is a very long description', 20);
    assert.strictEqual(result.length, 20);
    assert.ok(result.endsWith('...'));
  });

  it('returns undefined for undefined input', async () => {
    const { truncateString } = await import('../src/helpers.js');
    assert.strictEqual(truncateString(undefined, 10), undefined);
  });
});

describe('isHexString', () => {
  it('detects hex strings', async () => {
    const { isHexString } = await import('../src/helpers.js');
    assert.strictEqual(isHexString('abc123def456'), true);
    assert.strictEqual(isHexString('ABC123'), true);
    assert.strictEqual(isHexString('xyz'), false);
    assert.strictEqual(isHexString(''), false);
  });
});

describe('extractProfileName', () => {
  it('extracts profile name from instance URL', async () => {
    const { extractProfileName } = await import('../src/helpers.js');
    assert.strictEqual(extractProfileName('https://dev12345.service-now.com'), 'dev12345');
    assert.strictEqual(extractProfileName('dev12345.service-now.com'), 'dev12345');
  });
});

describe('buildQuerySuffix', () => {
  it('builds query suffix', async () => {
    const { buildQuerySuffix } = await import('../src/helpers.js');
    assert.strictEqual(buildQuerySuffix('active=true'), ' --query "active=true"');
    assert.strictEqual(buildQuerySuffix(''), '');
  });
});

describe('parseDataArg', () => {
  it('parses inline JSON', async () => {
    const { parseDataArg } = await import('../src/helpers.js');
    const result = parseDataArg({ data: '{"key": "value", "num": 42}' });
    assert.deepStrictEqual(result, { key: 'value', num: 42 });
  });

  it('reads JSON files without changing scalar types or multiline script contents', async () => {
    const { parseDataArg } = await import('../src/helpers.js');
    const script = 'var Example = Class.create();\nExample.prototype = {\n  type: "Example"\n};\n';
    const cases = [
      ['simple payload', { from: 'file', active: true }],
      ['multiline script', { script, description: 'multiline source' }],
    ];
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsn-test-'));
    try {
      const tmpFile = path.join(tmpDir, 'payload.json');
      for (const [label, payload] of cases) {
        fs.writeFileSync(tmpFile, JSON.stringify(payload), 'utf8');
        const result = parseDataArg({ 'data-file': tmpFile });
        assert.deepStrictEqual(result, payload, label);
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('throws when no data or data-file', async () => {
    const { parseDataArg } = await import('../src/helpers.js');
    assert.throws(() => parseDataArg({}), /--data, --data-file, or --data-stdin is required/);
  });

  it('throws on invalid JSON', async () => {
    const { parseDataArg } = await import('../src/helpers.js');
    assert.throws(() => parseDataArg({ data: '{invalid}' }), /Invalid JSON/);
  });
});

describe('verifyWriteBack', () => {
  it('reports fields that were dropped server-side', async () => {
    const { verifyWriteBack } = await import('../src/helpers.js');
    const app = {
      sdk: {
        list: async () => [{
          sys_id: 'rec123',
          ui_policy: { display_value: '', value: '' },
          mandatory: 'true',
        }],
      },
    };
    const mismatches = await verifyWriteBack(app, 'catalog_ui_policy_action', 'rec123', {
      ui_policy: 'pol456',
      mandatory: 'true',
    });
    assert.strictEqual(mismatches.length, 1);
    assert.strictEqual(mismatches[0].field, 'ui_policy');
    assert.strictEqual(mismatches[0].sent, 'pol456');
    assert.strictEqual(mismatches[0].got, '');
  });

  it('reports a password mismatch without the value sent or the stored hash', async () => {
    const { verifyWriteBack } = await import('../src/helpers.js');
    const stored = { sys_id: 'rec123', user_password: { display_value: '********', value: 'FAKE-HASH' }, title: 'kept' };
    const app = { sdk: { list: async () => [stored] } };
    assert.deepStrictEqual(await verifyWriteBack(app, 'sys_user', 'rec123', { user_password: 'typed', title: 'dropped' }), [
      { field: 'user_password', sent: '********', got: '********' },
      { field: 'title', sent: 'dropped', got: 'kept' },
    ]);
    stored.user_password = { display_value: '', value: '' };
    assert.deepStrictEqual(await verifyWriteBack(app, 'sys_user', 'rec123', { user_password: 'typed' }), [{ field: 'user_password', sent: '********', got: '' }]);
  });

  it('passes when all fields persisted', async () => {
    const { verifyWriteBack } = await import('../src/helpers.js');
    const app = {
      sdk: {
        list: async () => [{
          sys_id: 'rec123',
          catalog_variable: { display_value: 'IO:var789', value: 'IO:var789' },
          mandatory: 'true',
        }],
      },
    };
    const mismatches = await verifyWriteBack(app, 'catalog_ui_policy_action', 'rec123', {
      catalog_variable: 'IO:var789',
      mandatory: 'true',
    });
    assert.strictEqual(mismatches.length, 0);
  });

  it('normalizes {"value": ...} supplied objects', async () => {
    const { verifyWriteBack } = await import('../src/helpers.js');
    const app = {
      sdk: {
        list: async () => [{
          sys_id: 'rec123',
          assigned_to: { display_value: 'John Smith', value: 'user456' },
        }],
      },
    };
    const mismatches = await verifyWriteBack(app, 'incident', 'rec123', {
      assigned_to: { value: 'user456' },
    });
    assert.strictEqual(mismatches.length, 0);
  });

  it('accepts a choice display label when the underlying value persisted', async () => {
    const { verifyWriteBack } = await import('../src/helpers.js');
    const app = {
      sdk: {
        list: async () => [{
          sys_id: 'rec123',
          visible: { display_value: 'Leave alone', value: 'ignore' },
          mandatory: { display_value: 'True', value: 'true' },
        }],
      },
    };
    const mismatches = await verifyWriteBack(app, 'catalog_ui_policy_action', 'rec123', {
      visible: 'Leave alone',
      mandatory: 'True',
    });
    assert.strictEqual(mismatches.length, 0);
  });

  it('accepts a display label regardless of label casing', async () => {
    const { verifyWriteBack } = await import('../src/helpers.js');
    const app = {
      sdk: {
        list: async () => [{
          sys_id: 'rec123',
          mandatory: { display_value: 'True', value: 'true' },
        }],
      },
    };
    const mismatches = await verifyWriteBack(app, 'catalog_ui_policy_action', 'rec123', {
      mandatory: 'TRUE',
    });
    assert.strictEqual(mismatches.length, 0);
  });

  it('still reports a dropped choice write', async () => {
    const { verifyWriteBack } = await import('../src/helpers.js');
    const app = {
      sdk: {
        list: async () => [{
          sys_id: 'rec123',
          mandatory: { display_value: 'False', value: 'false' },
        }],
      },
    };
    const mismatches = await verifyWriteBack(app, 'catalog_ui_policy_action', 'rec123', {
      mandatory: 'True',
    });
    assert.strictEqual(mismatches.length, 1);
    assert.strictEqual(mismatches[0].field, 'mandatory');
    assert.strictEqual(mismatches[0].sent, 'True');
    assert.strictEqual(mismatches[0].got, 'false');
  });

  it('keeps case-sensitive comparison for text fields whose label equals the value', async () => {
    const { verifyWriteBack } = await import('../src/helpers.js');
    const app = {
      sdk: {
        list: async () => [{
          sys_id: 'rec123',
          short_description: { display_value: 'foo', value: 'foo' },
        }],
      },
    };
    const mismatches = await verifyWriteBack(app, 'incident', 'rec123', {
      short_description: 'Foo',
    });
    assert.strictEqual(mismatches.length, 1);
    assert.strictEqual(mismatches[0].got, 'foo');
  });

  it('skips sys_* fields (system-managed)', async () => {
    const { verifyWriteBack } = await import('../src/helpers.js');
    const app = {
      sdk: {
        list: async () => [{ sys_id: 'rec123', sys_updated_on: '2026-01-01' }],
      },
    };
    const mismatches = await verifyWriteBack(app, 'incident', 'rec123', {
      sys_updated_on: '2026-01-01',
    });
    assert.strictEqual(mismatches.length, 0);
  });

  it('returns empty for missing sys_id', async () => {
    const { verifyWriteBack } = await import('../src/helpers.js');
    const app = { sdk: { list: async () => [] } };
    const mismatches = await verifyWriteBack(app, 'incident', '', { short_description: 'x' });
    assert.strictEqual(mismatches.length, 0);
  });

  it('reports GET failure without throwing', async () => {
    const { verifyWriteBack } = await import('../src/helpers.js');
    const app = {
      sdk: {
        list: async () => { throw new Error('network down'); },
      },
    };
    const mismatches = await verifyWriteBack(app, 'incident', 'rec123', { short_description: 'x' });
    assert.strictEqual(mismatches.length, 1);
    assert.ok(mismatches[0].got.includes('write-back check failed'));
  });

  it('reports record not found after write', async () => {
    const { verifyWriteBack } = await import('../src/helpers.js');
    const app = { sdk: { list: async () => [] } };
    const mismatches = await verifyWriteBack(app, 'incident', 'rec123', { short_description: 'x' });
    assert.strictEqual(mismatches.length, 1);
    assert.ok(mismatches[0].got.includes('record not found'));
  });
});

describe('reportNotPersisted', () => {
  it('prints repair advice without crashing when app or config is missing', async () => {
    const { reportNotPersisted } = await import('../src/helpers.js');
    const original = process.stderr.write;
    let output = '';
    process.stderr.write = chunk => { output += String(chunk); return true; };
    try {
      reportNotPersisted([{ field: 'short_description', sent: 'new', got: 'old' }], {
        action: 'update', writeMode: 'table', table: 'incident', sysId: 'abc',
      });
      assert.match(output, /write-mode metadata/);
    } finally {
      process.stderr.write = original;
    }
  });
});

describe('buildRerunCommand', () => {
  let buildRerunCommand;

  // A hook, not a leading test: the helper is loaded for any subset of this
  // suite, including a focused --test-name-pattern run, not only for a full
  // pass where the first test happens to run first.
  before(async () => ({ buildRerunCommand } = await import('../src/helpers.js')));

  it('pins the selector even when a path or query merely contains its name', () => {
    const argv = { _: ['app', 'deploy'], profile: 'dev' };
    const command = buildRerunCommand(argv, { rerun: [...argv._, '--dir', '/tmp/--profile-fixture', '--yes'] });
    assert.match(command, /--profile dev$/);
  });

  it('keeps an explicit selector instead of appending a second one', () => {
    const argv = { _: ['app', 'deploy'], profile: 'dev' };
    assert.equal(buildRerunCommand(argv, { rerun: [...argv._, '--profile', 'prod'] }), 'jsn app deploy --profile prod');
    assert.equal(buildRerunCommand(argv, { rerun: [...argv._, '--profile=prod'] }), 'jsn app deploy --profile=prod');
  });

  it('uses a complete command string as given', () => {
    const argv = { _: ['app', 'deploy'], instance: 'https://x.service-now.com' };
    assert.equal(buildRerunCommand(argv, { rerun: 'jsn app deploy --profile prod --yes' }),
      'jsn app deploy --profile prod --yes --instance https://x.service-now.com');
  });
});
