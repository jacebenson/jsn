import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createYamlWorkflowMock, failure, json, IDS } from './helpers/yaml-workflow-mock.js';
import { rankedDiscoveries } from '../src/commands/find.js';
import { buildCLI } from '../src/cli.js';
import { isMutationCommand } from '../src/mutations.js';

const id = n => n.toString(16).padStart(32, '0');
const RULE = id(1), POLICY = id(2), DAY = 86400;
const CONTEXT = ['--expect-scope', 'global', '--expect-update-set', 'Fixture Set'];
// The instance runs weeks away from this machine's clock, so a cutoff taken locally cannot pass.
const NOW = '2026-11-29T03:00:00Z';
const ago = days => new Date(Date.parse(NOW) - days * DAY * 1000).toISOString().slice(0, 19).replace('T', ' ');
const LOANS = [
  { sys_id: id(10), number: 'LN1', u_returned: ago(120), u_hold: 'false', sys_class_name: 'u_loan' },
  { sys_id: id(11), number: 'LN2', u_returned: ago(100), u_hold: 'true', sys_class_name: 'u_loan' },
  { sys_id: id(12), number: 'LN3', u_returned: ago(95), u_hold: 'false', sys_class_name: 'u_long_loan' },
  { sys_id: id(13), number: 'LN4', u_returned: ago(5), u_hold: 'false', sys_class_name: 'u_loan' },
  { sys_id: id(14), number: 'LN5', u_returned: '', u_hold: 'false', sys_class_name: 'u_loan' },
];

// u_loan, which u_long_loan extends, with line items that cascade and reports that do not. Rows are matched as the
// platform matches these conditions: each ^NQ branch on its own, and an empty date never older than a cutoff.
async function instance(t, { rule = {}, rules, policy = {}, keepWrites = true, counts = true, policyStatus, runStatus, lastRun = { start: '2026-11-29 02:28:00', end: '2026-11-29 02:28:01', state: 'complete', record_count: '4', rule_id: RULE }, ...options } = {}) {
  const matches = (row, query) => query.split('^NQ').some(branch => branch.split('^').every(term => {
    if (!term || term === 'EQ' || term.startsWith('ORDERBY')) return true;
    const [, field, operator, value] = /^([a-z_]+)(ISNOTEMPTY|[<=])(.*)$/.exec(term) || assert.fail(`unexpected term ${term}`);
    return operator === '=' ? row[field] === value : row[field] !== '' && (operator === 'ISNOTEMPTY' || row[field] < value);
  }));
  const field = (name, element, internal_type, reference = '', reference_cascade_rule = '') => ({ name, element, internal_type, reference, reference_cascade_rule });
  const dictionary = [field('u_loan', 'number', 'string'), field('u_loan', 'u_returned', 'glide_date_time'), field('u_loan', 'u_due', 'glide_date'), field('u_loan', 'u_hold', 'boolean'),
    field('u_loan', 'sys_created_on', 'glide_date_time'), field('u_loan', 'sys_class_name', 'sys_class_name')];
  const references = [field('u_item', 'u_loan', 'reference', 'u_loan', 'cascade'), field('u_report', 'u_loan', 'reference', 'u_loan')];
  const mock = await createYamlWorkflowMock(t, { ...options,
    tables: {
      sys_auto_flush: rules || [{ sys_id: RULE, name: 'Returned loans', description: 'Deletes loans 90 days after return', tablename: 'u_loan', matchfield: 'u_returned', age: '90',
        conditions: 'u_returnedISNOTEMPTY^EQ', active: 'true', cascade_delete: 'true', clean_audit: 'false', clean_peripheral: 'true', sys_scope: 'global', ...rule }],
      sys_dm_policy: policy ? [{ sys_id: POLICY, name: 'Loans', tablename: 'u_loan', active: 'true', ...policy }] : [],
    },
    route(req) {
      const list = (rows, headers = {}) => json({ result: rows }, { headers: { Date: new Date(NOW).toUTCString(), 'X-Total-Count': String(rows.length), ...headers } });
      const { pathname: path, query, method } = req;
      if (path === '/api/now/table/sys_db_object' && query.startsWith('super_class.nameIN')) return list(/INu_loan$/.test(query.split('^')[0]) ? [{ name: 'u_long_loan' }] : []);
      if (path === '/api/now/table/sys_dm_policy' && policyStatus) return failure(policyStatus);
      if (path === '/api/now/table/sys_auto_flush' && method === 'GET' && query === `sys_id=${RULE}`) return list(mock.table('sys_auto_flush').filter(row => row.sys_id === RULE));
      if (path.startsWith('/api/now/table/sys_auto_flush/') && method !== 'GET' && !keepWrites) return json({ result: { sys_id: RULE } });
      if (path === '/api/now/table/sys_dm_run') return runStatus ? failure(runStatus) : list(lastRun && query.startsWith(`rule_id=${RULE}^`) ? [lastRun] : []);
      if (path === '/api/now/table/sys_dictionary') return list(query.includes('internal_type=reference') ? references : query.includes('u_loan') ? dictionary : []);
      if (path === '/api/now/table/u_loan') return list(LOANS.filter(row => matches(row, query)).slice(0, Number(req.searchParams.get('sysparm_limit'))));
      if (path === '/api/now/stats/u_loan') {
        if (!counts) return json({ result: {} });
        const rows = LOANS.filter(row => matches(row, query));
        if (!req.searchParams.get('sysparm_group_by')) return json({ result: { stats: { count: String(rows.length) } } });
        if (counts === 'total only') return json({ result: [] });
        return json({ result: [...new Set(rows.map(row => row.sys_class_name))].map(value => ({ stats: { count: String(rows.filter(row => row.sys_class_name === value).length) }, groupby_fields: [{ field: 'sys_class_name', value }] })) });
      }
      return undefined;
    } });
  return mock;
}
const ruleWrites = mock => mock.writes().filter(req => req.pathname.includes('sys_auto_flush')).map(req => [req.method, req.pathname.split('/').at(-1), req.json()]);

test('cleanup list, show and preview give the age in plain units, say when a rule will not run, and count what it would delete now', async t => {
  const mock = await instance(t, { policy: { active: 'false' } });
  const shown = await mock.run(['cleanup', 'show', 'Returned loans']);
  assert.equal(shown.exit, 0, shown.stdout + shown.stderr);
  const { data } = shown;
  assert.deepEqual([data.sys_id, data.table, data.match_field, data.age, data.conditions], [RULE, 'u_loan', 'u_returned', { seconds: 90, text: '90 seconds' }, 'u_returnedISNOTEMPTY^EQ']);
  assert.deepEqual([data.will_run, data.policy], [false, { state: 'off', sys_id: POLICY, name: 'Loans' }]);
  assert.match(data.warnings[0], /^This rule will not run: the data management policy for u_loan is off\. .*jsn records update --table sys_dm_policy/);
  assert.ok(data.warnings.some(text => /^The age is 90 seconds after u_returned\. .*--age 90d/.test(text)), data.warnings.join('\n'));
  // What goes with each record: child tables and the reference fields set to delete. Referring records of the rest stay.
  assert.deepEqual(data.also_deletes, { child_tables: ['u_long_loan'], child_tables_truncated: false, journals: true, audit: false, referring_records: ['u_item.u_loan'] });
  assert.deepEqual([data.references.kept, data.references.set_to_restrict], [['u_report.u_loan'], []]);

  const listed = await mock.run(['cleanup', 'list', '--table', 'u_loan']);
  assert.deepEqual(listed.data.rules.map(rule => [rule.sys_id, rule.age.text, rule.will_run]), [[RULE, '90 seconds', false]]);
  // A rule name can be blank or shared, so a table name finds its rule.
  assert.equal((await mock.run(['cleanup', 'show', 'u_loan'])).data.sys_id, RULE);

  const preview = await mock.run(['cleanup', 'preview', RULE, '--limit', '2']);
  assert.equal(preview.data.as_of, '2026-11-29 03:00:00');
  assert.equal(preview.data.query, 'u_returnedISNOTEMPTY^u_returned<2026-11-29 02:58:30');
  assert.deepEqual([preview.data.count, preview.data.by_class], [4, [{ class: 'u_loan', count: 3 }, { class: 'u_long_loan', count: 1 }]]);
  assert.deepEqual(preview.data.examples.map(row => [row.sys_id, row.number, row.u_returned]), [[id(10), 'LN1', ago(120)], [id(11), 'LN2', ago(100)]]);
  assert.ok(preview.data.warnings.some(text => /1 of the 4 records is in a child table \(u_long_loan\)/.test(text)), preview.data.warnings.join('\n'));
  assert.deepEqual(mock.writes(), []);

  // The cutoff goes into every ^NQ branch: added once at the end, the first branch would match at any age.
  const branches = await instance(t, { rule: { age: String(90 * DAY), conditions: 'u_hold=true^NQu_hold=false^EQ' } });
  const counted = (await branches.run(['cleanup', 'preview', RULE])).data;
  assert.equal(counted.query, `u_hold=true^u_returned<${ago(90)}^NQu_hold=false^u_returned<${ago(90)}`);
  assert.deepEqual([counted.count, counted.rule.age.text, counted.will_run], [3, '90 days', true]);
  assert.ok(counted.warnings.some(text => /to every \^NQ branch/.test(text)), counted.warnings.join('\n'));
  // A rule with no table does not hide the others.
  const partial = await instance(t, { rules: [{ sys_id: id(3), name: 'Blank', tablename: '', age: '60', active: 'true' }, { sys_id: RULE, name: 'Good', tablename: 'u_loan', matchfield: 'u_returned', age: '3600', conditions: '', active: 'true', cascade_delete: 'false' }] });
  assert.deepEqual((await partial.run(['cleanup', 'list'])).data.rules.map(rule => [rule.sys_id, rule.table, rule.will_run]), [[id(3), '', null], [RULE, 'u_loan', true]]);
  // A policy that cannot be read is unknown, never on; a table with none still has its rules run.
  for (const [options, will_run, state] of [[{ policyStatus: 403 }, null, 'unreadable'], [{ policy: null }, true, 'none'], [{ rule: { active: 'false' } }, false, 'on'], [{ rule: { age: '' } }, false, 'on']]) {
    const other = (await (await instance(t, options)).run(['cleanup', 'show', RULE])).data;
    assert.deepEqual([other.will_run, other.policy.state], [will_run, state]);
  }
  // The cleaner's log says what a rule last did; no run and no readable log are told apart.
  assert.deepEqual(data.last_run, { state: 'complete', start: '2026-11-29 02:28:00', end: '2026-11-29 02:28:01', records_deleted: 4 });
  for (const [options, last_run, warned] of [[{ lastRun: null }, null, true], [{ runStatus: 404 }, { state: 'unreadable' }, false], [{ lastRun: { rule_id: POLICY, state: 'complete', record_count: '9' } }, { state: 'unreadable' }, false]]) {
    const other = (await (await instance(t, options)).run(['cleanup', 'show', RULE])).data;
    assert.deepEqual([other.last_run, other.warnings.some(text => /holds no run of this rule/.test(text))], [last_run, warned]);
  }
  // A rule with no age and no match field runs on its conditions alone.
  const ageless = await instance(t, { rule: { age: '', matchfield: '', conditions: 'u_hold=true^EQ' } });
  const alone = (await ageless.run(['cleanup', 'preview', RULE])).data;
  assert.deepEqual([alone.query, alone.cutoff, alone.count, alone.examples[0].number], ['u_hold=true', null, 1, 'LN2']);
  assert.match(alone.warnings[0], /no age and no match field.*however new/);
  const unanchored = await ageless.run(['cleanup', 'update', RULE, '--age', '90d', '--dry-run']);
  assert.deepEqual([unanchored.ok, /Pass --age and --match-field together/.test(unanchored.stdout + unanchored.stderr)], [false, true]);
  // A rule with a match field and no age is dormant, so giving it one starts it deleting: that comes first.
  const dormant = (await (await instance(t, { rule: { age: '' } })).run(['cleanup', 'update', RULE, '--age', '90d', '--dry-run'])).data;
  assert.deepEqual([dormant.will_run, dormant.effect.now.count, /^This change starts the rule/.test(dormant.warnings[0])], [true, null, true]);
  // A field missing from the row was not read: the list says unknown, and the rest refuse.
  const hidden = await instance(t, { rule: { active: undefined, conditions: undefined } });
  assert.deepEqual((await hidden.run(['cleanup', 'list'])).data.rules.map(rule => [rule.will_run, rule.unreadable_fields]), [[null, ['conditions', 'active']]]);
  for (const verb of ['show', 'preview']) assert.equal((await hidden.run(['cleanup', verb, RULE])).ok, false, verb);
  // An unreadable count is an error, never zero.
  for (const counts of [false, 'total only']) {
    const broken = await (await instance(t, { counts })).run(['cleanup', 'preview', RULE]);
    assert.deepEqual([broken.exit === 0, broken.ok], [false, false], String(counts));
  }

  const every = buildCLI().commandRegistry({ details: true });
  for (const query of ['cleanup', 'cleaner', 'table cleaner', 'retention', 'auto flush', 'sys_auto_flush']) {
    assert.ok(rankedDiscoveries(every, { query }).slice(0, 2).some(row => row.args[0] === 'cleanup'), query);
  }
});

test('cleanup update previews the effect and writes nothing until --yes, and refuses input it cannot check', async t => {
  const mock = await instance(t);
  const change = ['cleanup', 'update', RULE, '--age', '90d', '--conditions', 'u_returnedISNOTEMPTY^u_hold=false^sys_class_name=u_loan'];
  for (const extra of [[], ['--yes', '--dry-run']]) {
    const { data, exit, stdout } = await mock.run([...change, ...CONTEXT, ...extra]);
    assert.equal(exit, 0, stdout);
    assert.deepEqual([data.dry_run, data.writes_performed], [true, false]);
    assert.deepEqual(data.changes, [{ field: 'age', from: '90', to: String(90 * DAY), from_text: '90 seconds', to_text: '90 days' },
      { field: 'conditions', from: 'u_returnedISNOTEMPTY^EQ', to: change.at(-1) }]);
    assert.deepEqual([data.effect.now.count, data.effect.after.count, data.effect.after.examples.map(row => row.number)], [4, 1, ['LN1']]);
    assert.equal(data.rerun, `jsn cleanup update ${RULE} --age 90d --conditions ${change.at(-1)} --expect-scope global --expect-update-set 'Fixture Set' --yes --profile fixture`);
  }
  // A read-only profile may preview a change with --dry-run, and nothing else.
  const locked = await instance(t, { profiles: { locked: { instance_url: 'https://fixture.invalid', auth_method: 'basic', username: 'fixture', read_only: true } } });
  const { data: bare } = await locked.run([...change, '--dry-run']);
  assert.equal(bare.dry_run, true);
  assert.match(bare.rerun_note, /--expect-scope and --expect-update-set/);
  assert.deepEqual([{ yes: true }, { yes: true, 'dry-run': true }, {}].map(flags => isMutationCommand({ _: ['cleanup', 'update'], ...flags })), [true, false, true]);
  for (const [args, message] of [
    [['--age', '90'], /--age needs a unit.*90d/],
    [['--age', '0d'], /--age/],
    [['--age', '99999d'], /--age/],
    [['--match-field', 'u_nope'], /u_nope.*not.*u_loan/],
    [['--match-field', 'u_due'], /u_due.*glide_date.*Date\/Time/],
    [['--conditions', 'u_nope=1'], /u_nope/],
    [['--conditions', 'u_hold=true&u_returnedISNOTEMPTY'], /u_hold|joins/],
    [[], /--age, --match-field or --conditions/],
  ]) {
    const refused = await mock.run(['cleanup', 'update', RULE, ...args, ...CONTEXT, '--yes']);
    assert.equal(refused.ok, false, args.join(' '));
    assert.notEqual(refused.exit, 0, args.join(' '));
    assert.match(refused.stdout + refused.stderr, message);
  }
  const twice = await instance(t, { rules: [1, 3].map(n => ({ sys_id: id(n), name: '', tablename: 'u_loan', matchfield: 'u_returned', age: '3600', conditions: '', active: 'true', cascade_delete: 'false' })) });
  for (const [mocked, name, message] of [[twice, 'u_loan', /2 cleanup rules.*0{31}1.*0{31}3/s], [mock, 'No such rule', /not found/], [mock, 'Loans, returned', /by its sys_id/]]) {
    const refused = await mocked.run(['cleanup', 'update', name, '--age', '90d', ...CONTEXT, '--yes']);
    assert.equal(refused.ok, false, name);
    assert.match(refused.stdout + refused.stderr, message);
  }
  for (const f of [mock, locked, twice]) assert.deepEqual(ruleWrites(f), []);
});

test('cleanup update --yes writes only the changed fields, reads the rule back, and exits nonzero when a value did not hold', async t => {
  const mock = await instance(t, { policy: { active: 'false' } });
  const run = ['cleanup', 'update', RULE, '--age', '90d', '--match-field', 'u_returned', ...CONTEXT, '--yes'];
  const done = await mock.run(run);
  assert.equal(done.exit, 0, done.stdout + done.stderr);
  assert.deepEqual(ruleWrites(mock), [['PUT', RULE, { age: String(90 * DAY) }]]);
  assert.deepEqual([done.data.verified, done.data.rule.age, done.data.effect.after.count], [true, { seconds: 90 * DAY, text: '90 days' }, 3]);
  // The rule is right and still never runs, so the result says so.
  assert.equal(done.data.will_run, false);
  assert.match(done.data.warnings[0], /will not run/);
  // Asked for again, there is nothing to change and nothing is sent.
  const again = await mock.run(run);
  assert.deepEqual([again.data.changes, again.data.writes_performed, ruleWrites(mock).length], [[], false, 1]);

  const dropped = await instance(t, { keepWrites: false });
  const lost = await dropped.run(run);
  assert.equal(lost.exit, 1);
  assert.deepEqual([lost.data.verified, lost.data.mismatches], [false, [{ field: 'age', sent: String(90 * DAY), got: '90' }]]);
  assert.equal(dropped.context.updateSet, IDS.updateSet);
});
