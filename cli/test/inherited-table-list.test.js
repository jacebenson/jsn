// `<family> list --table incident` has to include what incident inherits from
// task, the records a `--query "collection=incident"` filter leaves out (#806).

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { rulesCmd, clientScriptsCmd, uiActionsCmd } from '../src/commands/_simple.js';
import { App } from '../src/app.js';
import { OutputWriter } from '../src/output.js';
import { uipoliciesCmd } from '../src/commands/uipolicies.js';
import { datapoliciesCmd } from '../src/commands/datapolicies.js';

const FAMILIES = [
  { name: 'rules', build: rulesCmd, table: 'sys_script', target: 'collection', inherited: 'collectionINincident,task' },
  { name: 'uiactions', build: uiActionsCmd, table: 'sys_ui_action', target: 'table', inherited: 'tableINincident,task' },
  { name: 'clientscripts', build: clientScriptsCmd, table: 'sys_script_client', target: 'table', inherited: 'tableINincident,task^table=incident^ORapplies_extended=true' },
  { name: 'uipolicies', build: uipoliciesCmd, table: 'sys_ui_policy', target: 'table', inherited: 'tableINincident,task^table=incident^ORinherit=true' },
  { name: 'datapolicies', build: datapoliciesCmd, table: 'sys_data_policy2', target: 'model_table', inherited: 'model_tableINincident,task^model_table=incident^ORinherit=true' },
];

const CHILD = 'a'.repeat(32);
const PARENT = 'b'.repeat(32);
const HIERARCHY = {
  'name=incident': [{ sys_id: CHILD, name: 'incident', super_class: { value: PARENT } }],
  [`sys_id=${PARENT}`]: [{ sys_id: PARENT, name: 'task', super_class: '' }],
  'name=task': [{ sys_id: PARENT, name: 'task', super_class: '' }],
};

function listCommand(build) {
  const commands = [];
  const y = { options: [], option(name) { y.options.push(name); return y; }, positional: () => y, epilogue: () => y,
    command(definition) { commands.push(definition); return y; } };
  build(handler => handler).builder(y);
  const list = commands.find(command => command.command === 'list');
  list.builder(y);
  return { handler: list.handler, options: y.options };
}

function appWith({ rows = [], hierarchy = HIERARCHY, inherited = [] } = {}) {
  const calls = [];
  const out = {};
  return { calls, out,
    sdk: {
      list: async (table, params) => {
        calls.push({ table, query: params.get('sysparm_query'), limit: params.get('sysparm_limit') });
        return rows.slice(0, Number(params.get('sysparm_limit')));
      },
      listStrict: async (table, params) => {
        calls.push({ table, query: params.get('sysparm_query'), ...(params.get('sysparm_query').includes('!=') ? { limit: params.get('sysparm_limit') } : {}) });
        if (inherited && params.get('sysparm_query').includes('!=')) {
          if (inherited instanceof Error) throw inherited;
          return inherited.map(name => ({ sys_id: CHILD, collection: name, table: name, model_table: name }));
        }
        if (table !== 'sys_db_object') throw new Error('fixture: no metadata');
        if (hierarchy instanceof Error) throw hierarchy;
        return hierarchy[params.get('sysparm_query')] || [];
      },
      get: async () => null,
    },
    output: { getFormat: () => 'json' },
    getEffectiveInstance: () => 'https://fixture.invalid',
    ok: (data, meta) => Object.assign(out, { data, meta }),
  };
}

const run = async (family, argv, options) => {
  const app = appWith(options);
  await listCommand(family.build).handler({ limit: 50, _: [family.name, 'list'], ...argv }, app);
  return { ...app, listed: app.calls.find(call => call.table === family.table && !call.query.includes('!=')) };
};
const rejects = async (family, argv, expected, options) => {
  const app = appWith(options);
  await assert.rejects(listCommand(family.build).handler({ limit: 50, _: [family.name, 'list'], ...argv }, app), expected);
  return app.calls;
};

for (const family of FAMILIES) {
  describe(`jsn ${family.name} list --table`, () => {
    it('includes the tables it extends and honours the inherit flag', async () => {
      const { options } = listCommand(family.build);
      assert.ok(options.includes('table') && options.includes('direct-only'));
      const { listed, out } = await run(family, { table: 'incident' });
      assert.equal(listed.query, `${family.inherited}^ORDERBYDESCsys_updated_on`);
      assert.deepEqual(out.data.tables, ['incident', 'task']);
      assert.equal(out.data.warnings, undefined);
      assert.ok(out.data.columns.includes(family.target), 'each row names the table it is on');
    });

    it('keeps literal user filters after the fixed constraint', async () => {
      const { listed } = await run(family, { table: 'incident', query: 'active=true' });
      assert.equal(listed.query, `${family.inherited}^active=true^ORDERBYDESCsys_updated_on`);
    });

    it('takes --direct-only and a table with no parent as one exact table', async () => {
      const direct = await run(family, { table: 'incident', directOnly: true });
      assert.equal(direct.listed.query, `${family.target}=incident^ORDERBYDESCsys_updated_on`);
      assert.deepEqual(direct.out.data.tables, ['incident']);
      const pinned = await run(family, { table: 'incident', directOnly: true, query: `${family.target}=incident` });
      assert.equal(pinned.listed.query, `${family.target}=incident^${family.target}=incident^ORDERBYDESCsys_updated_on`);
      const base = await run(family, { table: 'task' });
      assert.equal(base.listed.query, `${family.target}=task^ORDERBYDESCsys_updated_on`);
    });

    it('refuses bad input before any request', async () => {
      for (const argv of [{ table: 'incident^ORname=x' }, { table: '' }, { table: ['incident', 'task'] }, { directOnly: true },
        { table: 'incident', query: `active=true^NQ${family.target}=problem` }, { table: 'incident', query: 'active=true^ORactive=false' },
        { table: 'incident', query: `active=true^${family.target}=incident` }]) {
        assert.deepEqual(await rejects(family, argv, { code: 'usage_error' }), [], JSON.stringify(argv));
      }
    });

    it('never lists when the hierarchy cannot be read', async () => {
      for (const options of [{ hierarchy: {} }, { hierarchy: new Error('denied') }, { hierarchy: { 'name=incident': HIERARCHY['name=incident'] } }]) {
        const calls = await rejects(family, { table: 'incident' }, /not found or not accessible|denied/, options);
        assert.equal(calls.some(call => call.table === family.table), false);
      }
    });

    it('says when the limit cut the list short', async () => {
      const rows = Array.from({ length: 3 }, (_, index) => ({ sys_id: String(index).repeat(32), name: `r${index}`, short_description: `r${index}` }));
      const cut = await run(family, { table: 'incident', limit: 2 }, { rows });
      assert.equal(cut.out.data.count, 2);
      assert.equal(cut.out.data.records.length, 2);
      assert.match(cut.out.data.warnings.join(' '), /first 2.*--limit/);
      assert.deepEqual(cut.out.data.pagination, { limit: 2, hasMore: true });
      let stderr = '';
      new OutputWriter({ format: 'csv', writer: { write: () => {} }, errorWriter: { write: text => { stderr += text; } } }).ok(cut.out.data, cut.out.meta);
      assert.match(stderr, /more available/);
      const whole = await run(family, { table: 'incident', limit: 3 }, { rows });
      assert.equal(whole.out.data.count, 3);
      assert.equal((whole.out.data.warnings || []).some(warning => /--limit/.test(warning)), false);
    });

    it('says how many records an exact-table list leaves out, and nothing when there are none', async () => {
      const left = async (argv, options) => {
        const ran = await run(family, argv, options);
        return { ...ran, said: (ran.out.data.warnings || []).filter(warning => !/^Query validation/.test(warning)), counted: ran.calls.find(call => /!=/.test(call.query)) };
      };
      const pinned = { query: `active=true^${family.target}=incident` };
      const two = await left(pinned, { inherited: ['task', 'task'] });
      assert.deepEqual(two.said, [`Left out: 2 on task. incident inherits them because it extends task: an active one applies to incident records too, unless incident overrides it. List both with jsn ${family.name} list --table incident, leaving ${family.target}=incident out of --query.`]);
      assert.equal(two.counted.query, `${family.target}!=incident^${family.inherited}^active=true`, 'counted under the same filter');
      const direct = await left({ table: 'incident', directOnly: true }, { inherited: ['task'] });
      assert.match(direct.said.join(), /^Left out: 1 on task\..*without --direct-only\.$/);
      assert.match((await left({ table: 'incident', directOnly: true, query: `${family.target}=incident` }, { inherited: ['task'] })).said.join(), new RegExp(`without --direct-only and ${family.target}=incident in --query\\.$`));
      assert.match((await left({ query: `${family.target}=incident^sys_updated_on>=javascript:gs.daysAgoStart(7)` }, { inherited: ['task'] })).said.join(), /leaving \w+=incident and clauses that are not field, operator and literal value out of --query\.$/);
      assert.equal(two.counted.limit, '100');
      assert.equal(direct.calls.filter(call => call.query === 'name=incident').length, 1, 'the hierarchy is read once');
      assert.match((await left(pinned, { inherited: Array(100).fill('task'), hierarchy: { ...HIERARCHY, [`sys_id=${PARENT}`]: [{ sys_id: PARENT, name: 'task', super_class: 'c'.repeat(32) }], [`sys_id=${'c'.repeat(32)}`]: [{ sys_id: 'c'.repeat(32), name: 'base', super_class: '' }] } })).said.join(), /^Left out: 100 or more on task, base\./, 'a full page need not reach every table');
      assert.deepEqual((await left(pinned)).said, []);
      const base = await left({ query: `${family.target}=task` }, { inherited: ['task'] });
      assert.deepEqual([base.said, base.counted], [[], undefined]);
      for (const options of [{ inherited: new Error('denied') }, { inherited: [''] }, { hierarchy: new Error('denied') }, { hierarchy: {} }]) {
        assert.match((await left(pinned, options)).said.join(), /^Only records on incident itself.*If it extends/, 'an unreadable count is never reported as none');
      }
      assert.ok((await run(family, pinned)).out.data.warnings.some(warning => warning.startsWith('Query validation')), 'the unverified-query warning stays');
      for (const query of ['active=true', `${family.target}INincident,task`, `${family.target}=global`, `${family.target}=incident^NQ${family.target}=task`]) {
        const other = await left({ query }, { inherited: ['task'] });
        assert.deepEqual([other.said, other.counted], [[], undefined], query);
      }
    });

    it('says that the inherited records it lists apply to the table', async () => {
      assert.equal((await run(family, { table: 'incident' })).out.data.note, 'Records on task are listed too. incident inherits them because it extends task: an active one applies to incident records too, unless incident overrides it.');
      assert.equal('note' in (await run(family, { table: 'task' })).out.data, false);
      assert.equal('note' in (await run(family, { table: 'incident', directOnly: true })).out.data, false);
    });

    it('adds no table filter without --table', async () => {
      const { calls, out } = await run(family, {});
      assert.deepEqual(calls, [{ table: family.table, query: 'ORDERBYDESCsys_updated_on', limit: '51' }]);
      assert.equal('tables' in out.data, false);
      assert.equal('warnings' in out.data, false);
    });
  });
}

describe('jsn rules list --table global', () => {
  it('lists the global records, which have no sys_db_object row', async () => {
    const { listed } = await run(FAMILIES[0], { table: 'global' });
    assert.equal(listed.query, 'collection=global^ORDERBYDESCsys_updated_on');
  });
});

describe('list warnings with an unverified query', () => {
  it('keeps the list\'s own warnings when the app adds query validation to them', async () => {
    const { out } = await run(FAMILIES[0], { table: 'incident', query: 'active=true', limit: 1 }, { rows: [{ sys_id: CHILD, name: 'a' }, { sys_id: PARENT, name: 'b' }] });
    const verdict = { state: 'incomplete', diagnostics: [{ code: 'x', severity: 'warning', term: 'active', message: 'metadata unavailable' }] };
    App.prototype.ok.call({ queryValidation: verdict, output: { ok() {} } }, out.data);
    assert.ok(out.data.warnings.some(warning => /first 1 .*--limit/.test(warning)));
    assert.equal(out.data.warnings.filter(warning => /metadata unavailable/.test(warning)).length, 1);
  });
});
