import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { binary, createYamlWorkflowMock, failure, json } from './helpers/yaml-workflow-mock.js';
import { FILE, PATTERN, PATTERN_NAME, REQUEST, answer, answerRow, id, log, parameters, requestRow, result, step } from './helpers/discovery-fixtures.js';
import { formatTest } from '../src/commands/discovery/patterns-test.js';
import { requestParameters } from '../src/discovery-answer.js';
import { errTimeout } from '../src/errors.js';

const JSN = fileURLToPath(new URL('../bin/jsn.js', import.meta.url));
const [LIBRARY, UNRUN, MID, OTHER] = ['5', '6', '7', '8'].map(id);
const template = parameters({ pattern: PATTERN_NAME, patternId: PATTERN, source_probe: id('9'), credential_id: 'a'.repeat(32), port: '22', note: 'a &lt; b' });
const sent = (character, ip, day, row = {}) => requestRow({ sys_id: id(character), source: ip, sys_created_on: { value: `2026-01-0${day} 00:00:00`, display_value: 'the user\'s own zone' }, payload: parameters({ pattern: PATTERN_NAME, patternId: PATTERN, port: '22' }), ...row });
// The request that was copied matches the same query, so the hint leaves it out.
const LOOK = new RegExp(`Look before running it again.*\\^source=192\\.0\\.2\\.10\\^sys_id!=${id('e')}\\^.*--fields sys_created_on`);
// A later run of the host's application pattern, and a test somebody queued: neither is the request to copy.
const NEWER = [sent('3', '192.0.2.10', 9, { payload: parameters({ pattern: PATTERN_NAME, patternId: PATTERN, pid: '7', skip_sensor: 'true' }) }), sent('4', '192.0.2.10', 8, { payload: parameters({ pattern: 'Another pattern', patternId: OTHER, pid: '3991' }) })];
const ci = (character, name, ip, row) => ({ sys_id: id(character), name, ip_address: ip, environment: '', ...row });

/** Four hosts the pattern ran on, newest request first, and one MID Server that answers whatever is queued. */
async function discovery(t, { queue = [], agent = {}, history = [], file, stray, lost, stored = {}, unread, status = 'FAILURE' } = {}) {
  const mock = await createYamlWorkflowMock(t, {
    profiles: { fixture: { instance_url: 'https://fixture.invalid', auth_method: 'basic', username: 'fixture', skip_confirmations: true, read_only: false }, reader: { instance_url: 'https://fixture.invalid', auth_method: 'basic', username: 'fixture', read_only: true } },
    tables: {
      sa_pattern: [{ sys_id: PATTERN, name: PATTERN_NAME, active: 'true', cpattern_type: 'Infrastructure', ci_type: 'cmdb_ci_linux_server' }, { sys_id: LIBRARY, name: 'Library steps', active: 'true', cpattern_type: 'Shared Library', ci_type: '' },
        { sys_id: UNRUN, name: 'Never run', active: 'false', cpattern_type: 'Infrastructure', ci_type: 'cmdb_ci_win_server' }],
      ecc_queue: [...queue, sent('b', '192.0.2.20', 9, { agent: 'mid.server.mid2' }), sent('c', '192.0.2.12', 8), sent('d', '192.0.2.11', 7), sent('e', '192.0.2.10', 6, { payload: file ? '<see_attachment/>' : template }), ...(file ? [] : [sent('f', '192.0.2.10', 1)])],
      ecc_agent: [{ sys_id: MID, name: 'mid1', status: 'Up', validated: 'true', ...agent }, { sys_id: OTHER, name: 'mid2', status: 'Up', validated: 'true' }],
      discovery_device_history: [...history, { sys_id: id('1'), source: '192.0.2.20', cmdb_ci: { value: id('a'), display_value: 'prd-lnx01' }, 'cmdb_ci.environment': 'Production', 'cmdb_ci.ref_cmdb_ci_server.used_for': 'Test' }],
      cmdb_ci: [ci('b', 'test-lnx01', '192.0.2.10', { environment: 'Test', 'ref_cmdb_ci_server.used_for': 'Production' }), ci('c', 'dev-lnx02', '192.0.2.11', { 'ref_cmdb_ci_server.used_for': 'Development' }), ci('d', 'any-lnx03', '192.0.2.12', {}), ci('e', 'dev-copy', '192.0.2.20', { environment: 'Development' })],
    },
    route: req => {
      if (req.pathname === '/api/now/attachment') return json({ result: [{ sys_id: FILE, file_name: 'ecc_queue.xml', table_sys_id: id('e'), size_bytes: String(file.length) }] });
      if (req.pathname === `/api/now/attachment/${FILE}/file`) return binary(file);
      if (unread && req.method === 'GET' && mock.writes().length) return failure(403);
      const wanted = req.pathname.endsWith('/ecc_queue') && req.query?.match(/payloadLIKE([0-9a-f]{32})/)?.[1], from = req.query?.match(/\^source=([\d.]+)/)?.[1];
      if (wanted && !stray) return json({ result: mock.table('ecc_queue').filter(row => row.payload.includes(wanted) && !/skip_sensor/.test(row.payload) && (!from || row.source === from)) });
      if (stray && req.pathname.endsWith('/ecc_queue') && /\^source=/.test(req.query)) return json({ result: [sent('c', '192.0.2.12', 8)] });
      if (req.method !== 'POST' || !req.pathname.endsWith('/ecc_queue')) return undefined;
      if (lost) return lost();
      const row = { ...req.json(), ...stored, sys_id: REQUEST };
      mock.table('ecc_queue').push(row, answerRow(answer(result(log([step('Read hostname'), step('Call API', status, [['The API returned 401', 'ERROR']])], status)))));
      return json({ result: row }, { status: 201 });
    },
  });
  return mock;
}
const command = ['discovery', 'patterns', 'test'];

const inserts = mock => mock.writes().map(entry => [entry.method, entry.pathname.split('/').pop(), entry.json()]);

test('discovery patterns test ranks hosts, previews one request, and queues exactly that with --yes', async t => {
  const mock = await discovery(t);
  const listed = await mock.run([...command, PATTERN_NAME]);
  assert.equal(listed.exit, 0, listed.stdout + listed.stderr);
  // Non-production first, an unknown environment after it, production last; environment is believed over used_for, and one production CI marks the address.
  assert.deepEqual(listed.data.candidates.map(host => [host.ip, host.ci.name, host.tier, host.environment ?? host.used_for ?? null, host.mid_server]), [
    ['192.0.2.11', 'dev-lnx02', 'non-production', 'Development', 'mid1'], ['192.0.2.10', 'test-lnx01', 'non-production', 'Test', 'mid1'],
    ['192.0.2.12', 'any-lnx03', 'unknown', null, 'mid1'], ['192.0.2.20', 'prd-lnx01', 'production', 'Production', 'mid2']]);
  assert.deepEqual([listed.data.preview, listed.data.plan.target.ip], [true, '192.0.2.11']);
  assert.match(listed.data.rerun, /^jsn discovery patterns test "?'?Fixture Web\/App: v2'?"? --target 192\.0\.2\.11 --yes/);

  const target = [...command, PATTERN, '--target', '192.0.2.10'];
  const { data: preview } = await mock.run(target);
  const changed = { kept: ['port', 'note'], replaced: ['pattern', 'patternId'], removed: ['source_probe', 'credential_id'], added: ['skip_sensor'] };
  assert.deepEqual([preview.plan.parameters, preview.plan.mid_server, preview.plan.copied_from.sys_id], [changed, 'mid1', id('e')]);
  assert.doesNotMatch(JSON.stringify(preview), /a{32}|9{32}/);
  assert.match((await mock.run([...command, PATTERN, '--target', '192.0.2.20'])).data.warnings.join(' '), /192\.0\.2\.20 is a production CI: prd-lnx01 environment=Production/);
  assert.equal(formatTest(listed.data).split('\n')[1], '192.0.2.11 dev-lnx02 used_for=Development last run 2026-01-07 00:00:00 UTC mid1');
  assert.equal(listed.data.plan.copied_from.sent, '2026-01-07 00:00:00');
  assert.match(formatTest(listed.data), /add --target 192\.0\.2\.11 --yes to queue one request\.$/);
  assert.equal(formatTest(preview), 'plan for 192.0.2.10 (test-lnx01 environment=Test) via mid1: keep port, note; replace pattern, patternId; remove source_probe, credential_id; add skip_sensor=true. Nothing queued; add --yes to queue one request.');
  assert.deepEqual(mock.writes(), []);

  const queued = await mock.run([...target, '--yes']);
  assert.equal(queued.exit, 0, queued.stdout + queued.stderr);
  const [[method, table, row], ...more] = inserts(mock);
  assert.deepEqual([method, table, more], ['POST', 'ecc_queue', []]);
  const { payload, ...fields } = row;
  assert.deepEqual(fields, { agent: 'mid.server.mid1', topic: 'HorizontalDiscoveryProbe', queue: 'output', name: 'probe', source: '192.0.2.10' });
  assert.deepEqual(requestParameters(payload), { pattern: PATTERN_NAME, patternId: PATTERN, port: '22', note: 'a < b', skip_sensor: 'true' });
  assert.deepEqual([queued.data.request, queued.data.collect], [REQUEST, `jsn discovery patterns results ${REQUEST} --wait 120`]);

  // The request is copied from the same pattern's newest run, not from a later one of another pattern or from a test.
  const busy = await discovery(t, { queue: NEWER });
  assert.deepEqual((await busy.run(target)).data.plan, preview.plan);
  // With none for the pattern, the newest of any is copied, and the plan says so.
  const borrowed = await busy.run([...command, UNRUN, '--target', '192.0.2.10', '--yes']);
  assert.deepEqual([borrowed.data.plan.copied_from.sys_id, borrowed.data.plan.copied_from.pattern], [id('4'), 'Another pattern']);
  assert.match(borrowed.data.warnings.join(' '), /No earlier request to 192\.0\.2\.10 for this pattern was found, so this copies one for "Another pattern"/);
  assert.deepEqual(requestParameters(inserts(busy)[0][2].payload), { pattern: 'Never run', patternId: UNRUN, pid: '3991', skip_sensor: 'true' });

  // ServiceNow's own business rule adds an affinity to the row it stores; that is still the test that was asked for.
  const affinity = await (await discovery(t, { stored: { payload: payload.replace('</parameters>', '<parameter name="privileged_command_affinity" value="1"/></parameters>') } })).run([...target, '--yes']);
  assert.deepEqual([affinity.exit, affinity.data.added_by_instance, /ServiceNow added: privileged_command_affinity\n/.test(formatTest(affinity.data))], [0, ['privileged_command_affinity'], true], affinity.stdout);

  // A request stored as an attachment is copied the same way, and --wait reads the answer.
  const attached = await discovery(t, { file: template });
  const ran = await attached.run([...target, '--yes', '--wait', '5']);
  assert.equal(ran.exit, 1, ran.stdout + ran.stderr);
  assert.deepEqual(inserts(attached), inserts(mock));
  assert.deepEqual([ran.data.run.status, ran.data.run.failed_steps], ['FAILURE', [{ name: 'Call API', status: 'FAILURE', reason: 'The API returned 401' }]]);
  assert.equal((await (await discovery(t, { status: 'SUCCEED' })).run([...target, '--yes', '--wait', '5'])).exit, 0);

  // Every refusal queues nothing.
  const down = { agent: { status: 'Down' } }, odd = { queue: [sent('9', '192.0.2.10', 9, { payload: `<parameters><parameter name="patternId">${PATTERN}</parameter></parameters>` })] }, all = { queue: [sent('9', '192.0.2.10', 9, { agent: 'mid.server.*' })] };
  for (const [options, args, exit, message] of [
    [{}, [PATTERN, '--target', 'web01', '--yes'], 2, /one IP address/], [{}, [PATTERN, '--target', '192.0.2.300', '--yes'], 2, /one IP address/],
    [{}, [PATTERN, '--yes'], 2, /--target/], [{}, [PATTERN, '--target', '192.0.2.10', '--wait', '5'], 2, /--wait needs --yes/],
    [{}, [PATTERN, '--limit', '0'], 2, /--limit/], [{}, [LIBRARY, '--target', '192.0.2.10', '--yes'], 2, /shared library/],
    [{}, ['No such pattern', '--target', '192.0.2.10', '--yes'], 1, /not found/i], [{}, [PATTERN, '--target', '192.0.2.99', '--yes'], 1, /not found[\s\S]*Run Discovery/i],
    [{}, [UNRUN], 1, /not found[\s\S]*Run Discovery/i], [down, [PATTERN, '--target', '192.0.2.10', '--yes'], 1, /Down/i],
    [odd, [PATTERN, '--target', '192.0.2.10', '--yes'], 1, /cannot be copied/], [all, [PATTERN, '--target', '192.0.2.10', '--yes'], 1, /not to one MID Server/],
    [{ stray: true }, [PATTERN, '--target', '192.0.2.10', '--yes'], 1, /not a pattern request to 192\.0\.2\.10/],
  ]) {
    const other = await discovery(t, options), refused = await other.run([...command, ...args]);
    assert.equal(refused.exit, exit, `${args}: ${refused.stdout}${refused.stderr}`);
    assert.match(`${refused.envelope.error}\n${refused.envelope.hint}`, message);
    assert.deepEqual(other.writes(), [], args.join(' '));
  }
  // Once the insert is sent, an error says what became of the request, and never sends a second one.
  const drop = error => () => { throw error; }, altered = { payload: parameters({ pattern: PATTERN_NAME, patternId: PATTERN }), agent: 'mid.server.mid2' };
  for (const [options, extra, error, hint] of [
    [{ lost: () => json({ result: {} }, { status: 201 }) }, [], /may or may not be queued/, LOOK],
    [{ lost: () => failure(500) }, [], /may or may not be queued/, LOOK], ...[new TypeError('fetch failed'), errTimeout(1000)].map(error => [{ lost: drop(error) }, [], /may or may not be queued/, LOOK]),
    [{ lost: () => failure(403) }, [], /^(?!.*may or may not)/, /./],
    [{ stored: altered }, [], /1{32} was queued, but .*agent, parameter port, parameter note, parameter skip_sensor/, /1{32}/],
    [{ unread: true }, ['--wait', '5'], /./, /^Queued request 1{32}\. Read its answer: jsn discovery patterns results 1{32} --wait 120/],
  ]) {
    const other = await discovery(t, options), { exit, envelope, stdout } = await other.run([...target, '--yes', ...extra]);
    assert.deepEqual([exit, error.test(envelope.error), hint.test(envelope.hint), other.writes().length], [1, true, true, 1], stdout);
  }
  // A read-only profile is refused before any request, for a preview and under the noun's short name too. The refusal ends the process, so it runs as one.
  const child = spawnSync(process.execPath, [JSN, '--profile', 'reader', 'discovery', 'pattern', 'test', PATTERN, '--target', '192.0.2.10', '--json'], { encoding: 'utf8' });
  assert.deepEqual([child.status, JSON.parse(child.stdout).code], [1, 'read_only'], child.stdout + child.stderr);
  assert.match((await (await discovery(t, down)).run(target)).data.warnings.join(' '), /cannot run yet/);

  // A host scanned more often than the history read still has its newest row, so nothing is said to be missing.
  const often = { history: Array.from({ length: 201 }, (_, index) => ({ sys_id: String(index).padStart(32, '0'), source: '192.0.2.10', cmdb_ci: { value: id('b'), display_value: 'test-lnx01' }, 'cmdb_ci.environment': 'Test' })) };
  assert.equal((await (await discovery(t, often)).run(target)).data.warnings, undefined);
  assert.match((await (await discovery(t, often)).run([...command, PATTERN])).data.warnings.join(), /may not be marked/);

  // A first host whose MID Server is gone does not hide the others.
  const gone = (await (await discovery(t, { agent: { name: 'mid9' } })).run([...command, PATTERN])).data;
  assert.deepEqual([gone.candidates.length, gone.plan, /No plan for 192\.0\.2\.11: .*mid1/.test(gone.warnings.join())], [4, null, true]);

  // A pattern that never ran is offered the hosts of its CI type.
  const byType = await discovery(t, { history: [{ sys_id: id('2'), source: '192.0.2.11', cmdb_ci: { value: id('c'), display_value: 'dev-lnx02' }, 'cmdb_ci.sys_class_name': 'cmdb_ci_win_server' }] });
  const { data } = await byType.run([...command, 'Never run']);
  assert.deepEqual([data.basis, data.candidates.map(host => host.ip), data.warnings[0], /copies one for/.test(data.warnings[1])], ['ci_type', ['192.0.2.11'], 'The pattern is inactive.', true]);
  assert.deepEqual(byType.writes(), []);
  // Only a host known not to be production is planned without being named.
  const production = await discovery(t, { history: [{ sys_id: id('2'), source: '192.0.2.20', cmdb_ci: { value: id('a'), display_value: 'prd-lnx01' }, 'cmdb_ci.sys_class_name': 'cmdb_ci_win_server', 'cmdb_ci.environment': 'Production' }] });
  const only = (await production.run([...command, 'Never run'])).data;
  assert.deepEqual([only.candidates.map(host => host.tier), only.plan ?? null], [['production'], null]);
});
