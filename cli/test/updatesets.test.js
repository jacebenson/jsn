// Tests for updatesets commands — structure + rich detail formatter

import { describe, it } from 'node:test';
import assert from 'node:assert';

// ─── Command Structure ───

describe('UpdateSets Command Structure', () => {
  it('should define all subcommands', async () => {
    const { updateSetsCmd } = await import('../src/commands/updatesets.js');
    const wrap = (fn) => fn;
    const cmd = updateSetsCmd(wrap);
    const subcommands = [];
    const mockYargs = { epilogue: () => mockYargs, command: (c) => { subcommands.push(typeof c === 'string' ? c : c.command); return mockYargs; } };
    cmd.builder(mockYargs);
    const names = subcommands.map(s => s.split(' ')[0]);
    for (const n of ['list', 'show', 'export', 'set', 'create', 'complete', 'ignore', 'parent']) {
      assert.ok(names.includes(n), `missing subcommand: ${n}`);
    }
  });
});

// ─── Rich detail formatter ───

describe('formatUpdateSetDetail', () => {
  it('renders header fields plus children filenames newest-first', async () => {
    const { formatUpdateSetDetail } = await import('../src/commands/updatesets.js');

    const calls = [];
    const app = {
      getEffectiveInstance: () => 'https://dev.service-now.com',
      sdk: {
        list: async (table, params) => {
          calls.push({ table, query: params.get('sysparm_query') });
          if (table === 'sys_update_set') {
            return [{
              sys_id: 'abc123',
              name: 'My Feature',
              state: { display_value: 'In progress', value: 'in progress' },
              application: { display_value: 'My App', value: 'x_my_app' },
              'application.scope': { display_value: 'x_my_app', value: 'x_my_app' },
              parent: { display_value: 'Parent Set', value: 'par001' },
              sys_created_on: { display_value: '2026-08-01 10:00:00', value: '2026-08-01' },
              sys_updated_on: { display_value: '2026-08-11 09:00:00', value: '2026-08-11' },
            }];
          }
          // sys_update_xml children — newest first per the ORDERBY
          return [
            { name: 'b.xml', sys_updated_on: '2026-08-11 09:00:00' },
            { name: 'a.xml', sys_updated_on: '2026-08-10 09:00:00' },
          ];
        },
      },
    };

    const detail = await formatUpdateSetDetail(app, { sys_id: 'abc123', name: 'My Feature' });

    assert.strictEqual(detail.name, 'My Feature');
    assert.strictEqual(detail.state, 'In progress');
    assert.strictEqual(detail.application, 'My App/x_my_app');
    assert.strictEqual(detail.parent, 'Parent Set');
    assert.deepStrictEqual(detail.children, [{ name: 'b.xml', type: '?' }, { name: 'a.xml', type: '?' }]);
    assert.strictEqual(detail.link, 'https://dev.service-now.com/sys_update_set.do?sys_id=abc123');
    assert.ok(detail._formatted.includes('Update set: My Feature'));
    assert.ok(detail._formatted.includes('Parent:    Parent Set'));
    assert.ok(detail._formatted.includes('Updates:   2'));
    assert.ok(detail._formatted.includes('    b.xml'));
    // open set → set/parent/export/complete/ignore hints
    assert.deepStrictEqual(detail.hints.map(h => h.action), ['scan', 'set', 'parent', 'export', 'complete', 'ignore']);
  });

  it('closed sets get a cannot-set hint and no complete hint', async () => {
    const { formatUpdateSetDetail } = await import('../src/commands/updatesets.js');
    const app = {
      getEffectiveInstance: () => 'https://dev.service-now.com',
      sdk: {
        list: async (table) => table === 'sys_update_set'
          ? [{ sys_id: 'x1', name: 'Shipped', state: { display_value: 'Complete', value: 'complete' }, application: 'Global' }]
          : [],
      },
    };
    const detail = await formatUpdateSetDetail(app, { sys_id: 'x1', name: 'Shipped' });
    assert.deepStrictEqual(detail.hints.map(h => h.action), ['scan', 'set', 'parent', 'export']);
    assert.ok(detail.hints.find(h => h.action === 'set').description.includes('Cannot set as current'));
  });

  it('classes children by type (name fallback) and flags risky items', async () => {
    const { formatUpdateSetDetail } = await import('../src/commands/updatesets.js');
    const H = (x) => x.repeat(32);
    const app = {
      getEffectiveInstance: () => 'https://dev.service-now.com',
      sdk: {
        list: async (table) => table === 'sys_update_set'
          ? [{ sys_id: 's1', name: 'Review Me', state: { display_value: 'In progress', value: 'in progress' }, application: 'Global' }]
          : [
              { name: `sys_security_acl_${H('a')}` },            // risky via name prefix
              { name: `sys_script_${H('b')}` },                  // risky via name prefix
              { name: 'x_my_app.MyRule', sys_class_name: 'sys_script_include' }, // risky via class
              { name: `sys_properties_${H('c')}` },              // not risky
            ],
      },
    };
    const detail = await formatUpdateSetDetail(app, { sys_id: 's1', name: 'Review Me' });
    assert.deepStrictEqual(detail.by_type, {
      sys_security_acl: 1,
      sys_script: 1,
      sys_script_include: 1,
      sys_properties: 1,
    });
    assert.strictEqual(detail.risky_count, 3);
    assert.deepStrictEqual(detail.children.map((c) => c.type),
      ['sys_security_acl', 'sys_script', 'sys_script_include', 'sys_properties']);
    assert.ok(detail._formatted.includes('By type:'));
    assert.ok(detail._formatted.includes('Risky:  3'));
  });

  it('shows Updates: 0 when a set has no children', async () => {
    const { formatUpdateSetDetail } = await import('../src/commands/updatesets.js');
    const app = {
      getEffectiveInstance: () => 'https://dev.service-now.com',
      sdk: {
        list: async (table) => table === 'sys_update_set'
          ? [{ sys_id: 'x1', name: 'Empty', state: 'Complete', application: 'Global' }]
          : [],
      },
    };
    const detail = await formatUpdateSetDetail(app, { sys_id: 'x1', name: 'Empty' });
    assert.deepStrictEqual(detail.children, []);
    assert.ok(detail._formatted.includes('Updates:   0'));
  });

  it('says data records are not captured, in the data and the terminal view, whether or not the set is empty', async () => {
    const { formatUpdateSetDetail, DATA_RECORDS_NOTE } = await import('../src/commands/updatesets.js');
    assert.equal(DATA_RECORDS_NOTE, 'An update set captures configuration, not data records: changes to incidents, users and other data are not captured as you make them and do not move with it. To repeat a data change on another instance, capture a fix script in an update set (jsn fixscripts create) and run it there once the set is committed (jsn fixscripts run).');
    for (const updates of [[], [{ name: 'a.xml' }]]) {
      const app = {
        getEffectiveInstance: () => 'https://dev.service-now.com',
        sdk: { list: async (table) => table === 'sys_update_set' ? [{ sys_id: 'x1', name: 'Set', state: 'in progress', application: 'Global' }] : updates },
      };
      const detail = await formatUpdateSetDetail(app, { sys_id: 'x1', name: 'Set' });
      assert.equal(detail.note, DATA_RECORDS_NOTE);
      assert.ok(detail._formatted.includes(`  Updates:   ${updates.length}\n  Note:      ${DATA_RECORDS_NOTE}\n`));
    }
  });
});

// ─── Update-set hierarchy ───

describe('update-set hierarchy detail', () => {
  const records = {
    root: { sys_id: 'root', name: 'Root', state: 'complete', application: { display_value: 'Global', value: 'global' }, description: 'Root description' },
    parent: { sys_id: 'parent', name: 'Parent', state: 'in progress', application: { display_value: 'App', value: 'scope-app' }, parent: { display_value: 'Root', value: 'root' } },
    selected: { sys_id: 'selected', name: 'Selected', state: 'in progress', application: { display_value: 'App', value: 'scope-app' }, parent: { display_value: 'Parent', value: 'parent' }, description: 'Selected description' },
    child: { sys_id: 'child', name: 'Child', state: 'in progress', application: { display_value: 'App', value: 'scope-app' }, parent: { display_value: 'Selected', value: 'selected' } },
    grandchild: { sys_id: 'grandchild', name: 'Grandchild', state: 'complete', application: { display_value: 'App', value: 'scope-app' }, parent: { display_value: 'Child', value: 'child' } },
    sibling: { sys_id: 'sibling', name: 'Sibling', state: 'ignored', application: { display_value: 'Other', value: 'scope-other' }, parent: { display_value: 'Selected', value: 'selected' } },
  };

  function buildApp() {
    return {
      getEffectiveInstance: () => 'https://dev.service-now.com',
      sdk: {
        list: async (table, params) => {
          if (table === 'sys_update_xml') return [];
          const query = params.get('sysparm_query') || '';
          if (query.startsWith('sys_id=')) {
            const record = records[query.slice('sys_id='.length)];
            if (!record) return [];
            const copy = { ...record };
            if (copy.application?.value && !copy['application.scope']) {
              copy['application.scope'] = { display_value: copy.application.value, value: copy.application.value };
            }
            return [copy];
          }
          if (query.startsWith('parent=')) {
            const parentId = query.slice('parent='.length).split('^')[0];
            return Object.values(records).filter((record) => record.parent?.value === parentId).map((record) => ({ ...record }));
          }
          return [];
        },
      },
    };
  }

  it('renders description, selected marker, ancestor-first ordering, and recursive descendants', async () => {
    const { formatUpdateSetDetail } = await import('../src/commands/updatesets.js');
    const detail = await formatUpdateSetDetail(buildApp(), { sys_id: 'selected', name: 'Selected' });
    assert.strictEqual(detail.description, 'Selected description');
    assert.deepStrictEqual(detail.hierarchy.map((row) => row.sys_id), ['root', 'parent', 'selected', 'child', 'grandchild', 'sibling']);
    assert.strictEqual(detail.hierarchy.find((row) => row.selected).sys_id, 'selected');
    assert.match(detail._formatted, /Description: Selected description/);
    assert.match(detail._formatted, /Update set hierarchy:/);
    assert.match(detail._formatted, /◉ Selected \[in progress\] \(App\/scope-app\)/);
    const tree = detail._formatted.split('Update set hierarchy:\n')[1];
    assert.ok(tree.indexOf('Root') < tree.indexOf('Parent'));
    assert.ok(tree.indexOf('Parent') < tree.indexOf('Selected'));
    assert.ok(tree.indexOf('Selected') < tree.indexOf('Child'));
    assert.ok(tree.indexOf('Child') < tree.indexOf('Grandchild'));
    assert.match(detail._formatted, /├──|└──/);
    assert.match(detail._formatted, /State:.*Scope:/s);
  });

  it('keeps payload details separate from the update-set hierarchy', async () => {
    const { formatUpdateSetDetail } = await import('../src/commands/updatesets.js');
    const app = buildApp();
    app.sdk.list = async (table, params) => {
      if (table === 'sys_update_xml') return [{ name: 'sys_script_abc', sys_updated_on: '2026-01-01', sys_class_name: 'sys_script' }];
      return buildApp().sdk.list(table, params);
    };
    const detail = await formatUpdateSetDetail(app, { sys_id: 'selected', name: 'Selected' });
    assert.deepStrictEqual(detail.children.map((child) => child.name), ['sys_script_abc']);
    assert.deepStrictEqual(detail.hierarchy.map((row) => row.name), ['Root', 'Parent', 'Selected', 'Child', 'Grandchild', 'Sibling']);
  });

  it('reports missing parents without failing the detail view', async () => {
    const { formatUpdateSetDetail } = await import('../src/commands/updatesets.js');
    const app = buildApp();
    app.sdk.list = async (table, params) => {
      if (table === 'sys_update_xml') return [];
      const query = params.get('sysparm_query') || '';
      if (query === 'sys_id=selected') return [{ ...records.selected, parent: { display_value: 'Gone', value: 'missing' } }];
      return [];
    };
    const detail = await formatUpdateSetDetail(app, { sys_id: 'selected', name: 'Selected' });
    assert.ok(detail.hierarchy.some((row) => row.missing && row.sys_id === 'missing'));
    assert.match(detail._formatted, /missing parent.*Gone|Gone.*missing parent/i);
  });

  it('stops safely on ancestor and descendant cycles', async () => {
    const { formatUpdateSetDetail } = await import('../src/commands/updatesets.js');
    const cycle = {
      a: { sys_id: 'a', name: 'Cycle A', state: 'in progress', application: 'Global', parent: { display_value: 'Cycle B', value: 'b' } },
      b: { sys_id: 'b', name: 'Cycle B', state: 'in progress', application: 'Global', parent: { display_value: 'Cycle A', value: 'a' } },
    };
    const app = {
      getEffectiveInstance: () => 'https://dev.service-now.com',
      sdk: { list: async (table, params) => {
        if (table === 'sys_update_xml') return [];
        const query = params.get('sysparm_query') || '';
        if (query.startsWith('sys_id=')) return cycle[query.slice(7)] ? [{ ...cycle[query.slice(7)] }] : [];
        if (query.startsWith('parent=')) return Object.values(cycle).filter((record) => record.parent.value === query.slice(7)).map((record) => ({ ...record }));
        return [];
      } },
    };
    const detail = await formatUpdateSetDetail(app, { sys_id: 'a', name: 'Cycle A' });
    assert.ok(detail.hierarchy.length <= 3);
    assert.ok(detail.hierarchy.every((row, index, rows) => rows.findIndex((candidate) => candidate.sys_id === row.sys_id) === index));
    assert.match(detail._formatted, /cycle/i);
  });
});

// ─── Scope mismatch warning ───

describe('formatUpdateSetLabel', () => {
  it('shows app/system scope names together', async () => {
    const { formatUpdateSetLabel } = await import('../src/commands/updatesets.js');
    const label = formatUpdateSetLabel({
      name: 'Default',
      state: 'In progress',
      application: { display_value: 'test', value: '0fbc46c58335c314f7bfc670ceaad3dc' },
      'application.scope': { display_value: 'x_8821_test', value: 'x_8821_test' },
    });
    assert.strictEqual(label, 'Default [In progress] (test/x_8821_test)');
  });

  it('falls back to display name when scope is unavailable', async () => {
    const { formatUpdateSetLabel } = await import('../src/commands/updatesets.js');
    const label = formatUpdateSetLabel({
      name: 'Global Set',
      state: 'Complete',
      application: { display_value: 'Global', value: 'global' },
    });
    assert.strictEqual(label, 'Global Set [Complete] (Global)');
  });
});

// ─── Scope mismatch warning ───

describe('scopeMismatchWarning', () => {
  it('returns empty when the update set is in the current app (same sys_id)', async () => {
    const { scopeMismatchWarning } = await import('../src/commands/updatesets.js');
    const warn = scopeMismatchWarning(
      { display_value: 'test', value: '0fbc46c58335c314f7bfc670ceaad3dc' },
      { scope: 'x_8821_test', appSysId: '0fbc46c58335c314f7bfc670ceaad3dc' },
    );
    assert.strictEqual(warn, '');
  });

  it('warns when the update set is in a different app', async () => {
    const { scopeMismatchWarning } = await import('../src/commands/updatesets.js');
    const warn = scopeMismatchWarning(
      { display_value: 'Global', value: 'abc123' },
      { scope: 'x_8821_test', appSysId: '0fbc46c58335c314f7bfc670ceaad3dc' },
    );
    assert.ok(warn.includes('in app "Global"'));
    assert.ok(warn.includes('jsn scopes set abc123'));
  });

  it('handles a plain-string application field (non-display-value path)', async () => {
    const { scopeMismatchWarning } = await import('../src/commands/updatesets.js');
    const warn = scopeMismatchWarning('global', { scope: 'x_8821_test', appSysId: '0fbc46c58335c314f7bfc670ceaad3dc' });
    assert.ok(warn.includes('in app "global"'));
  });

  it('returns empty when either side is missing', async () => {
    const { scopeMismatchWarning } = await import('../src/commands/updatesets.js');
    assert.strictEqual(scopeMismatchWarning(null, { scope: 'x_8821_test', appSysId: 'x' }), '');
    assert.strictEqual(scopeMismatchWarning({ display_value: 'test', value: 'x' }, null), '');
    assert.strictEqual(scopeMismatchWarning({ display_value: 'test' }, { scope: 'x_8821_test', appSysId: '' }), '');
  });
});

// ─── Name resolution (duplicate "Default" sets) ───

describe('resolveUpdateSetByName', () => {
  const CURRENT_APP_ID = '0fbc46c58335c314f7bfc670ceaad3dc'; // test scope

  const buildApp = (updateSets) => ({
    sdk: {
      list: async (table, params) => {
        const q = params.get('sysparm_query') || '';
        if (table === 'sys_user') {
          return [{ sys_id: 'user1' }];
        }
        if (table === 'sys_user_preference') {
          // apps.current_app → current test scope
          return [{ value: { display_value: CURRENT_APP_ID, value: CURRENT_APP_ID } }];
        }
        if (table === 'sys_scope') {
          return [{ scope: 'x_8821_test' }];
        }
        if (table === 'sys_update_set') {
          return updateSets.filter((r) => q.includes(`name=${r.name}`));
        }
        return [];
      },
    },
  });

  it('prefers the set in the current scope when names collide', async () => {
    const { resolveUpdateSetByName } = await import('../src/commands/updatesets.js');
    const app = buildApp([
      { sys_id: 'global-default', name: 'Default', application: { display_value: 'Global', value: 'global' }, state: 'in progress' },
      { sys_id: 'test-default', name: 'Default', application: { display_value: 'test', value: CURRENT_APP_ID }, state: 'in progress' },
      { sys_id: 'cs-default', name: 'Default', application: { display_value: 'Creator Studio', value: 'cs-scope-id' }, state: 'in progress' },
    ]);
    const resolved = await resolveUpdateSetByName(app, 'Default');
    assert.strictEqual(getSysId(resolved), 'test-default');
  });

  it('returns the only match when the name is unique', async () => {
    const { resolveUpdateSetByName } = await import('../src/commands/updatesets.js');
    const app = buildApp([
      { sys_id: 'only-one', name: 'AI in a Box 3.1.6', application: { display_value: 'Global', value: 'global' }, state: 'complete' },
    ]);
    const resolved = await resolveUpdateSetByName(app, 'AI in a Box 3.1.6');
    assert.strictEqual(getSysId(resolved), 'only-one');
  });

  it('throws when the name is not found', async () => {
    const { resolveUpdateSetByName } = await import('../src/commands/updatesets.js');
    const app = buildApp([]);
    await assert.rejects(() => resolveUpdateSetByName(app, 'Nope'), /not found/);
  });
});

function getSysId(r) {
  return r?.sys_id?.value ?? r?.sys_id;
}

// ─── Export handler ───

describe('updatesets export', () => {
  const XML = '<?xml version="1.0" encoding="utf-8"?>\n<unload>\n  <sys_update_set>\n    <sys_id>abc123</sys_id>\n    <name>My Feature</name>\n  </sys_update_set>\n</unload>';

  // Pull the export subcommand object out of the yargs chain so its handler
  // can be invoked directly with a mocked app.
  async function findExportCmd() {
    const { updateSetsCmd } = await import('../src/commands/updatesets.js');
    const cmd = updateSetsCmd((fn) => fn);
    let found = null;
    const mockYargs = {
      epilogue: () => mockYargs,
      command: (c) => {
        if (typeof c === 'object' && c.command?.startsWith('export ')) found = c;
        return mockYargs;
      },
    };
    cmd.builder(mockYargs);
    assert.ok(found, 'export subcommand not found');
    return found;
  }

  function makeApp(sdkOverrides = {}) {
    const writes = [];
    const sdk = {
      list: async (table) => {
        if (table === 'sys_update_set') {
          return [{ sys_id: 'abc123', name: 'My Feature', application: { display_value: 'Global', value: 'global' }, state: 'in progress' }];
        }
        return [];
      },
      exportUpdateSet: async () => XML,
      ...sdkOverrides,
    };
    const app = {
      requireInstance: () => {},
      getEffectiveInstance: () => 'https://dev.service-now.com',
      sdk,
      ok: (data, opts) => { app._ok = { data, opts }; return app._ok; },
    };
    return { app, writes };
  }

  it('writes raw XML to stdout by default (no --json, no --out)', async () => {
    const exportCmd = await findExportCmd();
    const { app } = makeApp();
    let stdout = '';
    const orig = process.stdout.write;
    process.stdout.write = (chunk) => { stdout += String(chunk); return true; };
    try {
      await exportCmd.handler({ app, name: 'My Feature' }, app);
    } finally {
      process.stdout.write = orig;
    }
    assert.strictEqual(stdout, XML + '\n');
  });

  it('returns the XML in the JSON envelope when --json is passed', async () => {
    const exportCmd = await findExportCmd();
    const { app } = makeApp();
    await exportCmd.handler({ app, name: 'My Feature', json: true }, app);
    assert.strictEqual(app._ok.data.xml, XML);
    assert.strictEqual(app._ok.data.sys_id, 'abc123');
    assert.strictEqual(app._ok.data.bytes, Buffer.byteLength(XML));
  });

  it('writes to --out file and reports the path', async (t) => {
    const exportCmd = await findExportCmd();
    const { app } = makeApp();
    const fs = await import('node:fs');
    const os = await import('node:os');
    const path = await import('node:path');
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'jsn-export-'));
    t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
    const out = path.join(directory, 'export.xml');
    await exportCmd.handler({ app, name: 'My Feature', out }, app);
    assert.strictEqual(fs.readFileSync(out, 'utf-8'), XML);
    assert.strictEqual(app._ok.data.out, out);
    assert.strictEqual(app._ok.data.bytes, Buffer.byteLength(XML));
  });

  it('calls exportUpdateSet with the resolved sys_id and scope', async () => {
    const exportCmd = await findExportCmd();
    let hit = null;
    const { app } = makeApp({
      exportUpdateSet: async (sysID, appSysId) => { hit = { sysID, appSysId }; return XML; },
    });
    await exportCmd.handler({ app, name: 'My Feature' }, app);
    assert.deepStrictEqual(hit, { sysID: 'abc123', appSysId: 'global' });
  });

  it('throws a clear error when the response is not XML', async () => {
    const exportCmd = await findExportCmd();
    const { app } = makeApp({ exportUpdateSet: async () => '<html><body>Login</body></html>' });
    await assert.rejects(
      () => exportCmd.handler({ app, name: 'My Feature' }, app),
      /non-XML response/,
    );
  });

  it('resolves the set by name first (list call before export)', async () => {
    const exportCmd = await findExportCmd();
    const order = [];
    const { app } = makeApp({
      list: async (table) => {
        order.push('list');
        if (table === 'sys_update_set') {
          return [{ sys_id: 'abc123', name: 'My Feature', application: { display_value: 'Global', value: 'global' }, state: 'in progress' }];
        }
        return [];
      },
      exportUpdateSet: async () => { order.push('export'); return XML; },
    });
    await exportCmd.handler({ app, name: 'My Feature' }, app);
    assert.deepStrictEqual(order, ['list', 'export']);
  });
});
