// `jsn columns list --table <table>` is the remediation command the CLI prints
// when ServiceNow omits a requested column, and the one query-validate names on
// a metadata miss. It has to actually filter: the previous post-build monkey
// patch never registered the option, so `--table` was accepted, ignored, and
// returned every table's dictionary rows.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { columnsCmd } from '../src/commands/columns.js';

function chain() {
  const y = {
    commands: [],
    options: [],
    specs: {},
    option(name, spec) { y.options.push(name); y.specs[name] = spec; return y; },
    positional() { return y; },
    epilogue() { return y; },
    command(definition) { y.commands.push(definition); return y; },
  };
  return y;
}

function listCommand() {
  const y = chain();
  columnsCmd(handler => handler).builder(y);
  const list = y.commands.find(command => command.command === 'list');
  assert.ok(list, 'columns exposes a list subcommand');
  return list;
}

const CHILD = 'a'.repeat(32);
const PARENT = 'b'.repeat(32);
const HIERARCHY = {
  'name=incident': [{ sys_id: CHILD, name: 'incident', super_class: { value: PARENT } }],
  [`sys_id=${PARENT}`]: [{ sys_id: PARENT, name: 'task', super_class: '' }],
};
let next = 0;
const column = (name, element, reference = '') => ({ sys_id: (++next).toString(16).padStart(32, '0'), name: { value: name, display_value: name }, element: { value: element, display_value: element },
  reference: { value: reference, display_value: reference && `${reference} label` }, column_label: 'L', internal_type: 't', mandatory: 'false', max_length: '40', active: 'true' });

async function run(argv, { rows = [], hierarchy = HIERARCHY } = {}) {
  const calls = [];
  const out = {};
  const app = {
    sdk: {
      list: async (table, params) => {
        calls.push({ table, query: params.get('sysparm_query'), limit: Number(params.get('sysparm_limit')), fields: params.get('sysparm_fields').split(',') });
        return rows.slice(0, Number(params.get('sysparm_limit')));
      },
      listStrict: async (table, params) => {
        calls.push({ table, query: params.get('sysparm_query') });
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
  const error = await listCommand().handler({ _: ['columns', 'list'], ...argv }, app).then(() => undefined, err => err);
  return { calls, out, error, listed: calls.find(call => call.table === 'sys_dictionary') };
}

describe('jsn columns list --table', () => {
  it('registers --table and --direct-only when the list subcommand builds its options', () => {
    const options = chain();
    listCommand().builder(options);
    assert.ok(options.options.includes('table') && options.options.includes('direct-only'), `options: ${options.options.join(', ')}`);
    assert.equal(options.specs.limit.default, undefined, 'a default of 50 would cut incident');
    assert.equal(options.specs.limit.alias, 'l');
  });

  it('says on the columns help page what list --table gives, where an agent looks first', () => {
    assert.match(listCommand().describe, /--table, every column of that table, inherited ones and what each references/);
  });

  it('lists the columns a table inherits, naming the table each is on', async () => {
    const { listed, out } = await run({ table: 'incident' }, { rows: [column('incident', 'caller_id', 'sys_user'), column('task', 'number')] });
    assert.equal(listed.query, 'nameINincident,task^elementISNOTEMPTY^ORDERBYDESCsys_updated_on');
    assert.deepEqual(out.data.tables, ['incident', 'task']);
    assert.deepEqual(out.data.records.map(r => [r.name, r.element]), [['incident', 'caller_id'], ['task', 'number']]);
    assert.equal('warnings' in out.data, false);
  });

  it('shows the table a column references by name, not by label, with or without --table', async () => {
    const rows = [column('incident', 'caller_id', 'sys_user'), column('task', 'number')];
    for (const argv of [{ table: 'incident' }, {}, { columns: 'element,reference' }]) {
      const { out } = await run(argv, { rows });
      assert.deepEqual(out.data.records.map(r => r.reference), ['sys_user', ''], JSON.stringify(argv));
    }
    const { out } = await run({ columns: 'element' }, { rows });
    assert.deepEqual(Object.keys(out.data.records[0]), ['sys_id', 'element']);
  });

  it('counts a column its tables each hold a copy of once, keeping the most specific', async () => {
    const rows = [column('task', 'number', 'old'), column('incident', 'number', 'new'), column('incident', 'state'), column('task', 'state')];
    for (const argv of [{ table: 'incident' }, { table: 'incident', columns: 'element,reference' }]) {
      const { listed, out } = await run(argv, { rows });
      assert.ok(['name', 'element'].every(field => listed.fields.includes(field)), 'both are read whatever --columns asks for');
      assert.deepEqual(out.data.records.map(r => [r.element, r.reference]), [['number', 'new'], ['state', '']]);
      assert.equal(out.data.count, 2);
    }
  });

  it('keeps every row whose column name the account cannot read', async () => {
    const hidden = () => ({ sys_id: (++next).toString(16).padStart(32, '0'), column_label: 'L' });
    const { out } = await run({ table: 'incident' }, { rows: [hidden(), hidden()] });
    assert.equal(out.data.count, 2);
    assert.ok(out.data.missing_columns.includes('element'));
  });

  it('lists up to 500 columns of one table and says when --limit cuts them', async () => {
    const rows = Array.from({ length: 600 }, (_, i) => [column('incident', `f${i}`), column('task', `f${i}`)]).flat();
    const { listed, out } = await run({ table: 'incident' }, { rows });
    assert.equal(listed.limit, 1002, 'one column past the limit, on each table that may hold a copy');
    assert.equal(out.data.count, 500);
    assert.deepEqual(out.data.pagination, { limit: 500, hasMore: true });
    const few = rows.slice(0, 6);
    const cut = await run({ table: 'incident', limit: 2 }, { rows: few });
    assert.deepEqual([cut.listed.limit, cut.out.data.count, cut.out.data.pagination], [1002, 2, { limit: 2, hasMore: true }]);
    const whole = await run({ table: 'incident', limit: 3 }, { rows: few });
    assert.deepEqual([whole.out.data.count, whole.out.data.pagination, whole.out.data.warnings], [3, undefined, undefined]);
  });

  it('keeps the most specific copy whatever the limit', async () => {
    const rows = ['task', 'incident'].flatMap(name => Array.from({ length: 20 }, (_, i) => column(name, `f${i}`)));
    const { out } = await run({ table: 'incident', limit: 3 }, { rows });
    assert.deepEqual(out.data.records.map(r => [r.element, r.name]), [['f0', 'incident'], ['f1', 'incident'], ['f2', 'incident']]);
  });

  it('reads past a --limit above 500', async () => {
    assert.equal((await run({ table: 'incident', limit: 700 })).listed.limit, 1402);
  });

  it('warns that no columns at all means an unreadable dictionary, unless a filter explains it', async () => {
    const unreadable = async argv => ((await run({ table: 'incident', ...argv })).out.data.warnings || []).some(warning => /may not be able to read sys_dictionary/.test(warning));
    assert.equal(await unreadable({}), true);
    assert.equal(await unreadable({ query: 'mandatory=true' }), false);
    assert.equal(await unreadable({ directOnly: true }), false);
    assert.equal(((await run({})).out.data.warnings || []).length, 0);
  });

  it('keeps a user filter after the fixed table constraint', async () => {
    const { listed } = await run({ table: 'incident', query: 'reference=sys_user' });
    assert.equal(listed.query, 'nameINincident,task^elementISNOTEMPTY^reference=sys_user^ORDERBYDESCsys_updated_on');
  });

  it('takes --direct-only as the exact table', async () => {
    const { listed, out } = await run({ table: 'incident', directOnly: true, limit: 50 });
    assert.equal(listed.query, 'name=incident^elementISNOTEMPTY^ORDERBYDESCsys_updated_on');
    assert.equal(listed.limit, 501);
    assert.deepEqual(out.data.tables, ['incident']);
  });

  it('refuses bad input before any request', async () => {
    for (const argv of [{ table: 'incident^ORname=sys_user' }, { table: '' }, { directOnly: true },
      { table: 'incident', query: 'active=true^ORactive=false' }, { table: 'incident', query: 'active=true^name=incident' }]) {
      const { calls, error } = await run(argv);
      assert.equal(error?.code, 'usage_error', JSON.stringify(argv));
      assert.deepEqual(calls, [], JSON.stringify(argv));
    }
  });

  it('never lists when the tables it extends cannot be read', async () => {
    for (const hierarchy of [{}, new Error('denied'), { 'name=incident': HIERARCHY['name=incident'] }]) {
      const { listed, error } = await run({ table: 'incident' }, { hierarchy });
      assert.match(error.message, /not found or not accessible|denied/);
      assert.equal(listed, undefined);
    }
  });

  it('lists a variable model, which has no sys_db_object row', async () => {
    const { calls, out } = await run({ table: 'var__m_x_1' }, { rows: [column('var__m_x_1', 'amount')] });
    assert.equal(calls.some(call => call.table === 'sys_db_object'), false);
    assert.equal(calls.find(call => call.table === 'sys_dictionary').query, 'name=var__m_x_1^elementISNOTEMPTY^ORDERBYDESCsys_updated_on');
    assert.equal(out.data.count, 1);
    assert.equal((await run({ table: 'global_x' })).error.code, 'usage_error');
  });

  it('points a query pinned to one table at --table', async () => {
    const { out } = await run({ query: 'name=incident' });
    assert.ok(out.data.warnings.some(warning => /incident itself.*jsn columns list --table incident/.test(warning)));
  });

  it('says an exact-table list leaves inherited columns out, without counting rows the table may replace', async () => {
    for (const argv of [{ query: 'name=incident' }, { table: 'incident', directOnly: true }]) {
      const { calls, out } = await run(argv);
      assert.equal(calls.filter(call => call.table === 'sys_dictionary').length, 1, JSON.stringify(argv));
      assert.equal(out.data.warnings.filter(warning => /^Only records on incident itself are listed\. If it extends another table, the records it inherits are left out\./.test(warning)).length, 1);
      assert.equal(out.data.warnings.some(warning => /Left out|an active one applies/.test(warning)), false);
    }
    assert.deepEqual(Object.keys((await run({ table: 'incident' })).out.data).filter(key => key === 'note'), []);
  });

  it('leaves the unfiltered list at its 50 rows', async () => {
    const { listed, out } = await run({}, { rows: [column('task', ''), column('incident', '')] });
    assert.equal(listed.query, 'ORDERBYDESCsys_updated_on');
    assert.equal(listed.limit, 51);
    assert.equal(out.data.count, 2, 'table rows stay in the unfiltered list');
    assert.equal('tables' in out.data, false);
  });
});
