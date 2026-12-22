import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createYamlWorkflowMock, failure, json } from './helpers/yaml-workflow-mock.js';
import { formatCMDBGraph } from '../src/commands/cmdb.js';

const id = character => character.repeat(32);
const ref = (value, display) => ({ value, display_value: display });
const [SERVER, APP, PAYROLL, INTRANET, OLD, GROUP] = ['1', '2', '3', '4', '5', '6'].map(id);
const CIS = {
  [SERVER]: ['web01', 'Server', 'Operational'], [APP]: ['tomcat', 'Application', 'Operational'],
  [PAYROLL]: ['Payroll', 'Application Service', 'Operational'], [INTRANET]: ['Intranet', 'Business Service', 'Operational'],
  [OLD]: ['Old Portal', 'Application Service', 'Retired'], [GROUP]: ['Finance', 'Business Service', 'Operational'],
};
const ci = sysId => ref(sysId, CIS[sysId][0]);

/** A CMDB of links [service or parent, CI, relationship type]; associations may be a response instead. */
async function cmdb(t, { relationships, associations }) {
  return createYamlWorkflowMock(t, { route: req => {
    if (req.method !== 'GET') return undefined;
    const table = req.pathname.split('/').at(-1);
    if (table === 'cmdb_ci') {
      const row = Object.entries(CIS).find(([sysId, [name]]) => [`sys_id=${sysId}`, `name=${name}`].includes(req.query));
      const all = req.searchParams.get('sysparm_display_value') === 'all';
      const [sysId, [name, label, status]] = row;
      return json({ result: [{ sys_id: all ? ref(sysId, sysId) : sysId, name: all ? ref(name, name) : name, sys_class_name: all ? ref('cmdb_ci', label) : label, operational_status: status }] });
    }
    if (table === 'cmdb_rel_ci' && !Array.isArray(relationships)) return relationships;
    if (table === 'cmdb_rel_ci') return json({ result: relationships.filter(link => link.some(end => req.query.includes(end))).map(([parent, child, type = 'Depends on::Used by']) => ({ parent: ci(parent), child: ci(child), type: ref(id('9'), type) })) });
    if (table === 'svc_ci_assoc') {
      if (!Array.isArray(associations)) return associations;
      return json({ result: associations.filter(([, on]) => req.query.startsWith(`ci_id=${on}`)).slice(0, Number(req.searchParams.get('sysparm_limit'))).map(([service, on]) => ({ ci_id: ci(on), service_id: ci(service) })) });
    }
    return undefined;
  } });
}
const links = result => result.data.records.map(row => [row.name, row.operational_status, row.source, row.depth]);

test('cmdb relationships --impact lists services linked only through svc_ci_assoc, with where each link came from and its operational status', async t => {
  // tomcat runs on web01. Payroll is associated with both and also related to tomcat; Old Portal is only associated; Intranet depends on Old Portal.
  const mock = await cmdb(t, { relationships: [[APP, SERVER], [PAYROLL, APP], [INTRANET, OLD]], associations: [[OLD, SERVER], [OLD, APP], [PAYROLL, APP]] });
  const impact = await mock.run(['cmdb', 'relationships', '--ci', 'web01', '--impact']);
  assert.equal(impact.exit, 0, impact.stdout + impact.stderr);
  assert.deepEqual(links(impact), [
    ['tomcat', 'Operational', 'cmdb_rel_ci', 1], ['Old Portal', 'Retired', 'svc_ci_assoc', 1],
    ['Payroll', 'Operational', 'cmdb_rel_ci, svc_ci_assoc', 2], ['Intranet', 'Operational', 'cmdb_rel_ci', 2],
  ]);
  assert.equal(impact.data.records[1].type, 'Service association');
  assert.deepEqual(impact.data.columns, ['name', 'class', 'operational_status', 'type', 'source', 'direction', 'sys_id', 'depth']);
  assert.deepEqual(impact.data.meta.service_associations, { included: true, count: 1 });
  assert.equal(impact.data.warnings, undefined);
  const tree = formatCMDBGraph(impact.data.root, impact.data.records, [], true);
  assert.match(tree, /↑ Old Portal \(Application Service, Retired\) — Service association \(svc_ci_assoc\)/);
  assert.match(tree, /↑ Payroll \(Application Service, Operational\) — Depends on::Used by \(also svc_ci_assoc\)/);

  // --class still filters what is shown, not what is walked.
  const filtered = await mock.run(['cmdb', 'relationships', '--ci', SERVER, '--impact', '--class', 'business']);
  assert.deepEqual([links(filtered).map(([name]) => name), filtered.data.meta.service_associations], [['Intranet'], { included: true, count: 0 }]);

  // Every other walk is as it was, and never reads the association table.
  mock.requests.length = 0;
  const plain = await mock.run(['cmdb', 'relationships', '--ci', SERVER, '--direction', 'upstream']);
  assert.deepEqual(plain.data.records.map(row => [row.name, Object.keys(row)]), ['tomcat', 'Payroll'].map(name => [name, ['name', 'class', 'type', 'direction', 'sys_id', 'parent', 'depth']]));
  assert.deepEqual([plain.data.columns, plain.data.meta.service_associations], [['name', 'class', 'type', 'direction', 'sys_id', 'depth'], undefined]);
  assert.equal(mock.requestsTo('GET', 'svc_ci_assoc').length, 0);
  assert.deepEqual(mock.writes(), []);

  // Old Portal is also above tomcat. It is walked from where it is nearest, or Finance would fall past --depth.
  const near = await (await cmdb(t, { relationships: [[APP, SERVER], [OLD, APP], [INTRANET, OLD], [GROUP, INTRANET]], associations: [[OLD, SERVER]] }))
    .run(['cmdb', 'relationships', '--ci', SERVER, '--impact']);
  assert.deepEqual(links(near).map(([name, , , depth]) => `${name}@${depth}`), ['tomcat@1', 'Old Portal@1', 'Old Portal@2', 'Intranet@2', 'Finance@3']);

  // Where the parent supplies the child, the child is what the walk goes to: Payroll uses web01, and web01 uses Old Portal. --direction still goes by parent and child.
  for (const type of ['Used by::Uses', 'Consumed by::Consumes', 'Provides::Provided by', 'Provides storage for::Stored on', 'Powers::Powered by', 'Feeds::Fed By', 'Cools::Cooled By', 'Impacts::Impacted By']) {
    const supplied = await cmdb(t, { relationships: [[SERVER, PAYROLL, type], [INTRANET, PAYROLL], [OLD, SERVER, type], [GROUP, OLD], [APP, SERVER, 'Uses::Used by']], associations: [] });
    const walk = async (...flags) => (await supplied.run(['cmdb', 'relationships', '--ci', SERVER, ...flags])).data.records.map(row => `${row.name} ${row.direction} ${row.depth}`);
    assert.deepEqual(await walk('--impact'), ['Payroll downstream 1', 'tomcat upstream 1', 'Intranet upstream 2'], type);
    assert.deepEqual(await walk('--direction', 'upstream'), ['Old Portal upstream 1', 'Finance upstream 2', 'tomcat upstream 1'], type);
  }
  // The tree shows a child that relies on the CI among the rest, and a CI linked both ways round is listed once.
  const both = await (await cmdb(t, { relationships: [[SERVER, PAYROLL, 'Used by::Uses'], [PAYROLL, SERVER], [INTRANET, PAYROLL]], associations: [] })).run(['cmdb', 'relationships', '--ci', SERVER, '--impact']);
  assert.deepEqual([links(both).map(([name]) => name), both.data.meta.direction], [['Payroll', 'Intranet'], 'impact']);
  const drawn = formatCMDBGraph(both.data.root, both.data.records, [], true);
  assert.match(drawn, /▶ RELIES ON THIS CI\n└─ ↓ Payroll .*Used by::Uses\n {3}└─ ↑ Intranet /);
  assert.doesNotMatch(drawn, /PARENTS|CHILDREN/);

  // --via reads one table alone; without it, both. It picks how an impact walk finds services, and nothing else.
  const linked = { relationships: [[APP, SERVER], [PAYROLL, APP]], associations: [[OLD, SERVER], [PAYROLL, APP]] };
  for (const [via, names, unread] of [['relationships', ['tomcat', 'Payroll'], 'svc_ci_assoc'], ['associations', ['Old Portal'], 'cmdb_rel_ci'], ['both', ['tomcat', 'Old Portal', 'Payroll'], null]]) {
    const one = await cmdb(t, linked);
    const picked = await one.run(['cmdb', 'relationships', '--ci', SERVER, '--impact', '--via', via]);
    assert.deepEqual([links(picked).map(([name]) => name), picked.data.warnings, picked.data.meta.via, picked.data.meta.service_associations.included], [names, undefined, via, via !== 'relationships']);
    if (unread) assert.equal(one.requestsTo('GET', unread).length, 0, via);
  }
  for (const [flags, message] of [[['--via', 'both'], /--via needs --impact/], [['--impact', '--via', 'associations', '--type', 'Depends on'], /--type picks cmdb_rel_ci relationship types/]]) {
    const none = await cmdb(t, linked);
    const refused = await none.run(['cmdb', 'relationships', '--ci', SERVER, ...flags]);
    assert.match(refused.stdout + refused.stderr, message);
    assert.notEqual(refused.exit, 0, message);
    assert.deepEqual(none.requests, [], message);
  }
});

test('cmdb relationships --impact says when service associations are not included, or not all of them', async t => {
  const cases = [
    ['denied', failure(403, 'User Not Authorized'), [], /^Service associations \(svc_ci_assoc\) are not included: .*(403|Not Authorized)/, false],
    ['malformed', json({ result: {} }), [], /^Service associations \(svc_ci_assoc\) are not included: Malformed table response/, false],
    ['another CI', json({ result: [{ ci_id: ci(APP), service_id: ci(OLD) }] }), [], /^Service associations \(svc_ci_assoc\) are not included: .*another CI/, false],
    ['service_id hidden', json({ result: [{ ci_id: ci(SERVER) }] }), [], /^Service associations \(svc_ci_assoc\) are not included: .*without service_id/, false],
    ['--type', [[OLD, SERVER]], ['--type', 'Depends on'], /^Service associations \(svc_ci_assoc\) are not included: --type /, false],
    ['cut', [[OLD, SERVER], [PAYROLL, SERVER]], ['--limit', '1'], /more than 1 service association.*--limit/, true],
  ];
  for (const [label, associations, flags, warning, included] of cases) {
    const mock = await cmdb(t, { relationships: [[APP, SERVER]], associations });
    const impact = await mock.run(['cmdb', 'relationships', '--ci', SERVER, '--impact', ...flags]);
    assert.equal(impact.exit, 0, label + impact.stdout + impact.stderr);
    assert.equal(impact.data.warnings?.length, 1, label);
    assert.match(impact.data.warnings[0], warning, label);
    assert.equal(impact.data.meta.service_associations.included, included, label);
    assert.ok(impact.data.records.some(row => row.name === 'tomcat'), `${label}: the relationships are still listed`);
    assert.ok(formatCMDBGraph(impact.data.root, impact.data.records, impact.data.warnings).includes(impact.data.warnings[0]), label);
    // A table that cannot be read is asked once, not once per CI.
    if (!included) assert.equal(mock.requestsTo('GET', 'svc_ci_assoc').length, label === '--type' ? 0 : 1, label);
  }

  // Relationships that cannot be read are said to be missing, and the associations are still read.
  const mock = await cmdb(t, { relationships: failure(403, 'User Not Authorized'), associations: [[OLD, SERVER]] });
  const impact = await mock.run(['cmdb', 'relationships', '--ci', SERVER, '--impact']);
  assert.deepEqual(links(impact), [['Old Portal', 'Retired', 'svc_ci_assoc', 1]]);
  assert.match(impact.data.warnings[0], /^Relationships \(cmdb_rel_ci\) of 2 CI\(s\) could not be read, so CIs and services above them may be missing: .*403/);

  // With nothing read from any source asked for, the walk fails rather than answering that nothing is affected.
  const denied = failure(403, 'User Not Authorized');
  for (const [flags, data] of [[[], { relationships: denied, associations: denied }], [['--via', 'associations'], { relationships: [[APP, SERVER]], associations: denied }], [['--via', 'relationships'], { relationships: denied, associations: [[OLD, SERVER]] }], [['--via', 'relationships'], { relationships: json({}), associations: [] }]]) {
    const failed = await (await cmdb(t, data)).run(['cmdb', 'relationships', '--ci', SERVER, '--impact', ...flags]);
    assert.equal(failed.envelope.ok, false, flags.join(' '));
    assert.notEqual(failed.exit, 0, flags.join(' '));
  }
});
