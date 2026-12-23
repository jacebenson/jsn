import assert from 'node:assert/strict';
import { operationOf } from '../../src/capabilities.js';
import { cmdbReconciliationCmd } from '../../src/commands/cmdb-reconciliation.js';
import { isMutationCommand } from '../../src/mutations.js';
import { MULTISOURCE, hex, reconciliationTables } from './cmdb-reconciliation-scenario.js';
import { createYamlWorkflowMock, failure, json } from './yaml-workflow-mock.js';

const LIN = 'cmdb_ci_linux_server', API = '/api/now/multisource_recompute', ago = days => new Date(Date.now() - days * 86400000).toISOString().slice(0, 19).replace('T', ' ');

/** `cmdb reconciliation recompute`: the dry run writes nothing, and a real run sends one request once every guard has passed. */
export async function recomputeScenario(t) {
  const ci = (n, name, values) => ({ sys_id: hex(n), name, sys_class_name: LIN, os: '', ram: '', cost: '', comments: '', ...values });
  const report = (n, source, days, values, extra) => ({ sys_id: hex(8000 + n * 10 + source.charCodeAt(5)), ci: hex(n), class: LIN, discovery_source: source, sys_updated_on: ago(days), json: typeof values === 'string' ? values : JSON.stringify(values), ...Object.fromEntries(Array.from({ length: 55 }, (_, i) => [`col${i}`, ''])), ...extra });
  const start = { enabled: true, active: '', counts: {}, refuse: null, started: { task_id: hex(77) }, groups: null };
  let platform = { ...start };
  const asked = [];
  const mock = await createYamlWorkflowMock(t, {
    profiles: { fixture: { instance_url: 'https://fixture.invalid', auth_method: 'basic', username: 'fixture', skip_confirmations: true, read_only: false }, careful: { instance_url: 'https://fixture.invalid', auth_method: 'basic', username: 'fixture', skip_confirmations: false, read_only: false } },
    route: req => {
      if (req.pathname === '/api/now/stats/cmdb_multisource_data') {
        asked.push(['stats', req.query]);
        const only = req.query.match(/discovery_source=([^^]+)/)?.[1], rows = mock.table('cmdb_multisource_data').filter(row => !only || row.discovery_source === only);
        return json({ result: platform.groups ?? [...new Set(rows.map(row => row.discovery_source))].map(value => ({ stats: { count: String(rows.filter(row => row.discovery_source === value).length) }, groupby_fields: [{ field: 'discovery_source', value }] })) });
      }
      // The mock has no INSTANCEOF; every report here is on the class or below it.
      if (req.pathname === '/api/now/table/cmdb_multisource_data' && /^classINSTANCEOF/.test(req.query)) return json({ result: mock.table('cmdb_multisource_data') });
      if (!req.pathname.startsWith(API)) return undefined;
      const path = req.pathname.slice(API.length);
      if (path === '/multisource_enabled') return json({ result: platform.enabled });
      if (path === `/${LIN}/task`) return json({ result: { task_id: platform.active } });
      if (path === `/${LIN}/related-classes`) return json({ result: { related_items: [{ name: 'Serial Number', value: 'cmdb_serial_number' }, { name: 'IP Address', value: 'cmdb_ci_ip_address' }] } });
      if (path === '/preview') {
        asked.push(['preview', JSON.parse(req.searchParams.get('recompute_task_info'))]);
        return platform.refuse ?? json({ result: { preview_id: 'p1', total_items: 4, cmdb_items: 4, related_items: 0, cmdb_items_to_delete: 0, related_items_to_delete: 0, hard_delete: false, max_limit_reached: false, max_limit: 100000, error: '', ...platform.counts } });
      }
      if (path === '/task' && req.method === 'POST') { asked.push(['start', req.json()]); return platform.startReply ?? json({ result: platform.started }); }
      return failure(404, 'no such path');
    },
    tables: {
      ...reconciliationTables({ rules: [[LIN, 'Feed A', 100, 'os,ram'], [LIN, 'Feed B', 200, 'os,ram']], dynamic: [[LIN, 'largest_value', 'comments']], properties: { [MULTISOURCE]: 'true' } }),
      [LIN]: [
        // os: the higher-ranked Feed A wins although Feed B reported later. cost: no rule, so the last report. short_description: typed by hand, and no feed reports what it says.
        ci(1, 'host-01', { last_discovered: '2026-12-01 00:00:00', os: 'Linux 8', ram: '4096', cost: '10', short_description: 'typed by hand', comments: 'same' }),
        ci(2, 'host-02', { os: 'Linux 9', ram: '2048', cost: '5', comments: 'x' }), ci(3, 'host-03', { os: 'Linux 7' }), ci(4, 'host-04', { os: 'Linux 6', cost: '1' }),
      ],
      cmdb_multisource_data: [
        report(1, 'Feed A', 30, { os: 'Linux 9', ram: '4096.0', cost: '11', short_description: 'from feed', comments: 'same', last_discovered: '2026-12-02 00:00:00', sys_class_name: LIN }), report(1, 'Feed B', 1, { os: 'Linux 8', cost: '12', comments: 'same' }),
        report(2, 'Feed A', 3, { os: 'Linux 9', comments: 'x' }), report(2, 'Feed B', 2, { ram: '2048', comments: 'y' }),
        report(3, 'Feed A', 3, { os: 'Linux 9' }), report(3, 'Feed B', 2, { os: 'Linux 8' }, { class: 'cmdb_ci_server' }),
        report(4, 'Feed B', 2, { os: 'Linux 6', cost: '1' }),
      ],
      cmdb_multisource_column_metadata: [], cmdb_multisource_recomp_task: [{ sys_id: hex(77), number: 'RECOMP0001001', state: '1' }],
    },
  });
  const recompute = (args, options) => { asked.length = 0; return mock.run(['cmdb', 'reconciliation', 'recompute', LIN, ...args], options); };
  const sent = kind => asked.filter(([name]) => name === kind).map(([, body]) => body), plain = { class_to_recompute: LIN, include_derived_classes: false, hard_delete: false, soft_delete_custom_value: [] };

  // The dry run needs no flag and is a read to every guard, so a read-only profile runs it. Only --execute makes it a write.
  for (const [flags, write] of [[{}, false], [{ yes: true }, false], [{ dryRun: true, 'dry-run': true }, false], [{ 'dry-run': false }, false], [{ execute: true }, true]]) assert.equal(isMutationCommand({ _: ['cmdb', 'reconciliation', 'recompute'], ...flags }), write, JSON.stringify(flags));
  // Deleting CIs falls under the profile's delete permission, anything else under update.
  assert.deepEqual([{}, { 'delete-cis': true }].map(flags => operationOf({ _: ['cmdb', 'reconciliation', 'recompute'], execute: true, ...flags })), ['update', 'delete']);
  const dry = await recompute([]);
  assert.equal(dry.exit, 0, dry.stdout + dry.stderr);
  assert.deepEqual([mock.writes().length, sent('preview'), sent('stats')], [0, [plain], [`class=${LIN}`]]);
  assert.deepEqual([dry.data.dry_run, dry.data.cis, dry.data.sources, dry.data.limit, dry.data.over_limit, dry.data.active_task], [true, 4, [{ source: 'Feed A', reports: 3 }, { source: 'Feed B', reports: 4 }], 1000, false, null]);
  const { sample } = dry.data;
  assert.deepEqual([sample.compared, sample.would_change, sample.not_settled, sample.attributes, sample.cis.map(entry => entry.name)], [3, 1, 1, [{ attribute: 'cost', cis: 1 }, { attribute: 'os', cis: 1 }, { attribute: 'short_description', cis: 1 }], ['host-01', 'host-02']]);
  assert.deepEqual(sample.cis[0].changes, [
    { attribute: 'os', from: 'Linux 8', to: 'Linux 9', source: 'Feed A' }, { attribute: 'cost', from: '10', to: '12', source: 'Feed B', reported_by_none: true }, { attribute: 'short_description', from: 'typed by hand', to: 'from feed', source: 'Feed A', reported_by_none: true },
  ].sort((x, y) => x.attribute.localeCompare(y.attribute)));
  // A dynamic rule whose sources agree is settled. Where they differ the candidates are listed, not guessed at.
  assert.deepEqual([sample.cis[0].undecided, sample.cis[1].changes, sample.cis[1].undecided], [undefined, [], [{ attribute: 'comments', reason: 'A dynamic rule picks the largest value.', reported: [{ source: 'Feed B', value: 'y' }, { source: 'Feed A', value: 'x' }] }]]);
  assert.deepEqual(sample.not_compared, [{ sys_id: hex(3), name: 'host-03', reason: `Its sources reported it under more than one class (${LIN}, cmdb_ci_server), and ServiceNow skips such a CI.` }]);
  assert.match(dry.data.warnings.join('\n'), /2 of the values to be replaced match no source's report[^\n]*typed by hand/);
  assert.match((await mock.run(['cmdb', 'reconciliation', 'recompute', LIN, '--styled'])).stdout, /Dry run[^\n]*nothing was changed[\s\S]*4 CI\(s\) would be recomputed\. Reports stored for the class: Feed A 3, Feed B 4\n[\s\S]*1 of 3 CI\(s\) would change; 1 more not settled by the rules\n[\s\S]*host-01[\s\S]*os: Linux 8 → Linux 9 {2}\(Feed A\)[\s\S]*Warning: /);

  // Where the rules or a report do not settle a value, the sample says why and gives none.
  const given = mock.table('cmdb_multisource_data'), os = async (order, change = {}) => {
    mock.tables.set('cmdb_reconciliation_definition', reconciliationTables({ rules: order }).cmdb_reconciliation_definition);
    mock.tables.set('cmdb_multisource_data', given.map(row => (row.ci === hex(1) && row.discovery_source === 'Feed A' ? { ...row, ...change } : row)));
    const { cis, not_compared } = (await recompute([])).data.sample, host = cis.find(entry => entry.name === 'host-01');
    return host ? [host.changes.find(entry => entry.attribute === 'os')?.to, host.undecided?.find(entry => entry.attribute === 'os')?.reason] : not_compared.find(entry => entry.name === 'host-01').reason;
  };
  assert.deepEqual(await os([[LIN, 'Feed A', 100, 'os', { condition: 'department=1^EQ' }], [LIN, 'Feed B', 200, 'os']]), [undefined, 'The rule for Feed A has a filter, which is not evaluated.']);
  assert.deepEqual(await os([[LIN, 'Feed C', 100, 'os', { condition: 'department=1^EQ' }], [LIN, 'Feed A', 100, '']]), [undefined, 'The rule for Feed C has a filter, which is not evaluated.']);
  assert.deepEqual(await os([[LIN, 'Feed C', 100, 'os', { condition: 'department=1^EQ' }]]), [undefined, 'The rule for Feed C has a filter, which is not evaluated.']);
  assert.deepEqual(await os([[LIN, 'Feed A', 100, 'os'], [LIN, 'Feed B', 100, 'os']]), [undefined, 'Feed A and Feed B share a priority.']);
  assert.deepEqual(await os([[LIN, 'Feed C', 100, 'os']]), [undefined, 'No source that the rules allow has reported it.']);
  assert.deepEqual(await os([[LIN, 'Feed A', 100, 'os']], { json: JSON.stringify({ os: '' }) }), [undefined, 'Feed A reported it empty, which a recompute may pass over.']);
  assert.equal(await os([[LIN, 'Feed A', 100, 'os']], { json: '{"os":"Lin' }), 'What Feed A reported could not be read in full.');
  await os([[LIN, 'Feed A', 100, 'os,ram'], [LIN, 'Feed B', 200, 'os,ram']]);

  // --query picks the CIs to sample, on every ^NQ branch, and never narrows a real run.
  const picked = await recompute(['--query', 'nameSTARTSWITHhost-01^NQname=host-04', '--sample', '2']);
  assert.deepEqual([picked.data.sample.query, picked.data.sample.picked, picked.data.sample.compared, picked.data.cis, picked.data.sample.cis.map(entry => entry.name)], ['nameSTARTSWITHhost-01^NQname=host-04', 2, 2, 4, ['host-01']], picked.stdout);
  assert.equal(mock.requestsTo('GET', `/api/now/table/${LIN}`).some(req => req.query.startsWith(`sys_class_name=${LIN}^nameSTARTSWITHhost-01^NQsys_class_name=${LIN}^name=host-04`)), true);

  // Leaving a source out: CIs known only from it are deleted or given values, and the caller says which.
  const without = ['--exclude-source', 'Feed B'];
  platform.counts = { cmdb_items_to_delete: 1 };
  const drop = await recompute([...without, '--delete-cis']);
  assert.deepEqual([sent('preview'), drop.data.excluded_source, drop.data.known_only_from_excluded_source], [[{ ...plain, source_to_ignore: 'Feed B', hard_delete: true }], 'Feed B', { cis: 1, action: 'delete' }], drop.stdout);
  assert.deepEqual(drop.data.sample.cis.map(({ name, deleted, changes }) => [name, deleted ?? false, changes.map(change => [change.attribute, change.to])]), [['host-01', false, [['cost', '11'], ['os', 'Linux 9'], ['short_description', 'from feed']]], ['host-04', true, []]]);
  const left = await mock.run(['cmdb', 'reconciliation', 'recompute', LIN, ...without, '--delete-cis', '--query', 'nameSTARTSWITHhost', '--styled']);
  assert.match(left.stdout, /Reports stored for the class: Feed A 3, Feed B 4 \(left out\)\n/);
  const kept = await recompute([...without, '--set', 'operational_status=6', '--set', 'comments=left=alone', '--set', 'name=typed over']);
  assert.deepEqual([sent('preview')[0].soft_delete_custom_value, kept.data.known_only_from_excluded_source.action], [[{ attribute: 'operational_status', value: '6' }, { attribute: 'comments', value: 'left=alone' }, { attribute: 'name', value: 'typed over' }], { set: { operational_status: '6', comments: 'left=alone', name: 'typed over' } }]);
  assert.deepEqual(kept.data.sample.cis.at(-1).changes.map(change => [change.attribute, change.to, change.source, change.reported_by_none]), [['comments', 'left=alone', null, undefined], ['name', 'typed over', null, undefined]]);
  platform.counts = {};
  await recompute(['--child-classes', '--related', 'cmdb_serial_number']);
  assert.deepEqual([sent('preview'), sent('stats')], [[{ ...plain, include_derived_classes: true, related_items: ['cmdb_serial_number'] }], [`classINSTANCEOF${LIN}`]]);

  // --dry-run wins over --execute, whichever other flags are there.
  assert.deepEqual([(await recompute(['--execute', '--dry-run', '--yes'])).data.dry_run, sent('start').length], [true, 0]);
  // A real run sends one request and returns the task to follow.
  const real = await recompute(['--execute']);
  assert.deepEqual([real.exit, sent('start'), real.data.task, real.data.cis, real.data.dry_run], [0, [plain], { table: 'cmdb_multisource_recomp_task', sys_id: hex(77), number: 'RECOMP0001001' }, 4, false], real.stdout + real.stderr);
  assert.equal(mock.writes().length, 1);

  // Every refusal comes before that request.
  const over = [['--limit', '3'], {}, /4 item\(s\)[^"]*above --limit 3[^"]*Nothing was started/], refused = [
    over, [[], { counts: { total_items: 5000, cmdb_items: 5000 } }, /5000 item\(s\)[^"]*above --limit 1000/],
    [[], { counts: { max_limit_reached: true, max_limit: 4 } }, /ServiceNow's own limit of 4/], [[], { counts: { total_items: 0, cmdb_items: 0 } }, /No CI of cmdb_ci_linux_server has a stored report/],
    [[], { active: hex(5) }, new RegExp(`already running for ${LIN}[^"]*${hex(5)}`)],
    [['--limit', '0'], {}, /--limit must be a positive/], [['--exclude-source', 'Feed Z', '--delete-cis'], {}, /No CI of cmdb_ci_linux_server has a stored report from \\"Feed Z\\"[^"]*Feed A, Feed B/],
    [[], { enabled: false }, /CMDB 360[^"]*is off/], [[], { enabled: 'yes' }, /did not say whether CMDB 360 is on/],
    [[], { refuse: failure(403, 'Insufficient rights') }, /Insufficient rights/], [[], { refuse: { status: 400, body: JSON.stringify({ result: { total_items: 0, error: 'Invalid input for className. It should be valid CMDB table.' } }), headers: { 'content-type': 'application/json' } } }, /ServiceNow refused the recompute: Invalid input for className/],
    [[], { counts: { error: 'Something else' } }, /ServiceNow refused the recompute: Something else/], [[], { counts: { total_items: 'many' } }, /count[^"]*could not be read/],
  ];
  for (const [args, state, message] of refused) {
    platform = { ...start, ...state };
    const run = await recompute(['--execute', ...args]);
    assert.deepEqual([run.exit > 0, message.test(run.stdout), mock.writes().length], [true, true, 1], `${args} ${JSON.stringify(state)}\n${run.stdout}`);
  }
  platform = { ...start };
  // Wrong option pairs are refused before anything is read.
  for (const [args, message] of [[without, /--delete-cis or --set/], [[...without, '--delete-cis', '--set', 'os=x'], /not both/], [['--delete-cis'], /--exclude-source/], [['--set', 'os=x'], /--exclude-source/], [['--related', 'cmdb_serial_number'], /--child-classes/], [[...without, '--set', 'os'], /name=value/], [['--sample', '51'], /--sample/], [['--query', ''], /--query is empty/], [['--execute', '--query', ''], /--query is empty/], [['--execute', '--exclude-source', ' '], /--exclude-source is empty/]]) {
    const run = await recompute(args);
    assert.deepEqual([run.exit, message.test(run.stdout), asked.length], [2, true, 0], `${args}\n${run.stdout}`);
  }
  // A query with --execute is refused by the handler itself, before the first request.
  const verbs = {}, chain = { strict: () => chain, demandCommand: () => chain, command: verb => { verbs[verb.command.split(' ')[0]] = verb; return chain; } };
  cmdbReconciliationCmd(handler => handler).builder(chain);
  await assert.rejects(verbs.recompute.handler({ class: LIN, execute: true, yes: true, query: 'name=host-01', sample: 20, limit: 1000 }, { requireInstance() {}, sdk: null }), /--query only picks the CIs a dry run samples[^]*Nothing was started/);
  const unrelated = await recompute(['--child-classes', '--related', 'cmdb_tcp']);
  assert.deepEqual([unrelated.exit, /cmdb_tcp[^"]*cmdb_serial_number, cmdb_ci_ip_address/.test(unrelated.stdout), sent('preview').length], [2, true, 0], unrelated.stdout);
  // With nobody to ask, the refusal says what would be lost. CIs to be deleted make it a delete.
  platform.counts = { cmdb_items_to_delete: 1 };
  const unasked = await recompute(['--execute', ...without, '--delete-cis'], { profile: 'careful' });
  assert.match(unasked.envelope.hint, /^This is a destructive action/);
  assert.deepEqual([unasked.envelope.code, /overwrit[^"]*4 CI\(s\)[^"]*delete 1 CI\(s\) known only from Feed B/i.test(unasked.envelope.error), mock.writes().length], ['confirmation_required', true, 1], unasked.stdout);
  platform.counts = { related_items: 500, total_items: 504 };
  const items = ['--execute', '--child-classes', '--related', 'cmdb_serial_number'];
  assert.match((await recompute(items, { profile: 'careful' })).envelope.error, /4 CI\(s\) of cmdb_ci_linux_server and its child classes and 500 related item\(s\) in cmdb_serial_number/);
  platform.counts = {};
  // Another task got in first, and a reply that names no task: neither is a started recompute.
  platform.startReply = { status: 400, body: JSON.stringify({ result: { error: `Active Recompute task(${hex(6)}) already exists for class:${LIN}.` } }), headers: { 'content-type': 'application/json' } };
  const raced = await recompute(['--execute']);
  assert.deepEqual([raced.exit > 0, /ServiceNow refused the recompute: Active Recompute task/.test(raced.stdout)], [true, true], raced.stdout);
  platform.startReply = null;
  for (const started of [{}, { task_id: 'queued' }]) {
    platform.started = started;
    const nameless = await recompute(['--execute']);
    assert.deepEqual([nameless.exit > 0, /named no task[^"]*may have started/.test(nameless.stdout)], [true, true], nameless.stdout);
  }
  platform = { ...start };
  // The dry run says what a real run would refuse, and reads that fail are not shown as nothing to do.
  platform.counts = { total_items: 5000, cmdb_items: 5000 }; platform.active = hex(5); platform.groups = [];
  const blocked = await recompute([]);
  assert.deepEqual([blocked.exit, blocked.data.over_limit, blocked.data.active_task, /could not be read, so the sample is empty/.test(blocked.data.warnings.join())], [0, true, hex(5), true], blocked.stdout);
  // Counted, but with no row to be read: nothing compared is not the same as nothing to change.
  platform = { ...start, groups: [{ stats: { count: '4' }, groupby_fields: [{ field: 'discovery_source', value: 'Feed A' }] }] };
  mock.tables.set('cmdb_multisource_data', []);
  assert.match((await recompute([])).data.warnings.join(), /could not be read, so the sample is empty/);
}
