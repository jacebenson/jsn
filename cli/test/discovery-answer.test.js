import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import { formatRun } from '../src/commands/discovery/patterns-results.js';
import { binary, createYamlWorkflowMock, json } from './helpers/yaml-workflow-mock.js';
import { ANSWER, FILE, PATTERN, PATTERN_NAME, REQUEST, answer, answerRow, id, log, requestRow, result, step } from './helpers/discovery-fixtures.js';

const ok = log(Array.from({ length: 10 }, (_, index) => step(`Step ${index + 1}`)));
const failed = log([step('Read hostname'), step('Call API', 'FAILURE', [['Trying the API', 'INFO'], ['Pattern exit because the API returned 401', 'ERROR'], ['Closing session', 'INFO']]),
  step('Clean up', 'FAILURE', [['No session to close', 'WARN'], ['cleanup trace', 'DEBUG']])], 'FAILURE');

/** The queue holding one request and one answer; an attached answer is served from its ecc_queue.xml file. */
async function queue(t, payload, { request = requestRow(), row = {}, attached, stray, gone, others = [] } = {}) {
  return createYamlWorkflowMock(t, {
    profiles: { fixture: { instance_url: 'https://fixture.invalid', auth_method: 'basic', username: 'fixture', read_only: true } },
    tables: { ecc_queue: [...(request ? [request] : []), ...(payload === null ? [] : [answerRow(attached ? '<see_attachment/>' : payload, row)]), ...others] },
    route: req => {
      if (req.pathname === '/api/now/attachment') return json({ result: gone ? [] : [{ sys_id: FILE, file_name: 'ecc_queue.xml', table_sys_id: ANSWER, size_bytes: String(payload.length) }] });
      if (stray) return json({ result: [requestRow({ sys_id: id('8') })] });
      return req.pathname === `/api/now/attachment/${FILE}/file` ? binary(payload) : undefined;
    },
  });
}
const results = ['discovery', 'patterns', 'results'];

test('discovery patterns results decodes a pattern run, by request or answer, inline or attached', async t => {
  const mock = await queue(t, answer(result(ok, { items: ['cmdb_ci_linux_server', 'cmdb_ci_app_server', 'cmdb_ci_app_server'], relations: [{}] })));
  const good = await mock.run([...results, REQUEST]);
  assert.equal(good.exit, 0, good.stdout + good.stderr);
  assert.deepEqual({ ...good.data }, {
    request: REQUEST, answer: ANSWER, pattern: { sys_id: PATTERN, name: PATTERN_NAME }, target: '192.0.2.10', mid_server: 'mid1', status: 'SUCCESS', message: '', probe_ms: 19203,
    items: { cmdb_ci_app_server: 2, cmdb_ci_linux_server: 1 }, relations: 1, steps: { total: 10, by_status: { SUCCESS: 10 } }, failed_steps: [], log_warnings: [],
  });
  assert.ok(good.stdout.length < 1000, `${good.stdout.length} bytes`);
  assert.doesNotMatch(good.stdout, /H4sI/);
  assert.deepEqual((await mock.run([...results, ANSWER])).data, good.data);
  assert.deepEqual((await (await queue(t, answer(result(ok, { items: ['cmdb_ci_linux_server', 'cmdb_ci_app_server', 'cmdb_ci_app_server'], relations: [{}] })), { attached: true })).run([...results, REQUEST])).data, good.data);

  const steps = await mock.run([...results, REQUEST, '--steps']);
  assert.equal(steps.data.steps.rows.length, 10);
  assert.deepEqual(steps.data.steps.rows[0], { depth: 1, name: 'Step 1', status: 'SUCCESS', ms: 120 });

  // --full is the whole decoded answer, for --out; the reply names the file and stays short.
  const file = path.join(mock.directory, 'result.json');
  const saved = await mock.run([...results, REQUEST, '--full', '--out', file]);
  assert.equal(saved.exit, 0, saved.stdout + saved.stderr);
  const written = JSON.parse(fs.readFileSync(file, 'utf8')).data;
  assert.deepEqual([written.output.log, written.output.results.items.length, written.output.status], [ok, 3, 'SUCCESS']);
  assert.doesNotMatch(fs.readFileSync(file, 'utf8') + saved.stdout, /H4sI/);
  assert.deepEqual(mock.writes(), []);

  // The probe splits a large answer over several rows: one of them is never shown as the whole run.
  const part = answerRow(answer(result(failed)), { sys_id: id('5') }), split = await queue(t, answer(result(ok)), { others: [part] });
  for (const [asked, extra, exit] of [[REQUEST, [], 1], [REQUEST, ['--full'], 1], [ANSWER, [], 0], [id('5'), [], 0]]) {
    const reply = await split.run([...results, asked, ...extra]);
    assert.deepEqual([reply.exit, reply.data.answers], [exit, [ANSWER, id('5')]], reply.stdout);
    assert.match(reply.data.warnings.join(), /split this run's answer over 2 ECC rows and only one is shown/);
  }

  // The answer is good and the instance could not process it: both are said, also with --full and with no error text.
  for (const [row, text] of [[{ error_string: 'No sensors defined' }, 'No sensors defined'], [{ state: 'error' }, 'ECC Queue state is error']]) {
    const stuck = await queue(t, answer(result(ok)), { row });
    for (const extra of [[], ['--full']]) assert.equal((await stuck.run([...results, REQUEST, ...extra])).data.instance_error, text);
  }
});

test('discovery patterns results names each failed step and its reason, and never passes an unread log off as a clean run', async t => {
  // Entity-encoded output, a plain JSON LOG in capitals, and no request row left to name the pattern.
  const plain = { ...result(failed, { message: 'Pattern failed', items: [] }), log: undefined, LOG: JSON.stringify(failed) };
  const encoded = answer('').replace('<![CDATA[]]>', JSON.stringify(plain).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('"', '&quot;'));
  const mock = await queue(t, encoded, { request: null, row: { agent: 'mid.server.other' } });
  const { data, exit } = await mock.run([...results, ANSWER]);
  assert.equal(exit, 0);
  assert.deepEqual([data.status, data.message, data.mid_server, data.pattern, data.items, data.steps], ['FAILURE', 'Pattern failed', 'mid1', null, {}, { total: 3, by_status: { SUCCESS: 1, FAILURE: 2 } }]);
  assert.deepEqual(data.failed_steps, [{ name: 'Call API', status: 'FAILURE', reason: 'Pattern exit because the API returned 401' }, { name: 'Clean up', status: 'FAILURE', reason: 'No session to close' }]);

  assert.equal(data.pattern_note, 'its request is gone');

  // A real run that worked is SUCCEED while its steps are SUCCESS. A step its condition skipped is NOP and a parent of mixed children is MIXED: neither failed.
  const early = step('Check cluster', 'GRACEFUL_TERMINATION', [['Pattern exit because Graceful Termination, reason: No cluster\n  Failed Condition(s): none', 'DEBUG']]);
  const worked = await (await queue(t, answer(result(log([step('Identity', 'MIXED', [], [step('Read serial'), step('Fall back', 'NOP')]), early]), { status: 'SUCCEED' })))).run([...results, REQUEST]);
  assert.deepEqual([worked.data.status, worked.data.steps.by_status, worked.data.failed_steps], ['SUCCEED', { GRACEFUL_TERMINATION: 1, MIXED: 1, NOP: 1, SUCCESS: 1 },
    [{ name: 'Check cluster', status: 'GRACEFUL_TERMINATION', reason: 'Pattern exit because Graceful Termination, reason: No cluster Failed Condition(s): none' }]]);
  assert.match(formatRun(worked.data), /\nended early: Check cluster: Pattern exit because Graceful Termination, reason: No cluster Failed Condition\(s\): none$/);
  assert.equal((await (await queue(t, answer(result(ok)), { request: requestRow({ payload: '<see_attachment/>' }) })).run([...results, REQUEST])).data.pattern_note, 'its request does not name one');

  // A log that is not gzip, that is no step tree, or that expands past the bound, is reported and exits 1; what was read is still shown.
  const bomb = gzipSync(Buffer.alloc(40 * 1024 * 1024, 32)).toString('base64');
  for (const [text, reason] of [['H4sIbroken', /not base64 gzip JSON/], [bomb, /expands past 32 MB/], [JSON.stringify({ status: 'SUCCESS', steps: [{ status: 'FAILURE' }] }), /not a tree of steps/]]) {
    const unread = await (await queue(t, answer({ ...result(ok), log: text }))).run([...results, REQUEST]);
    assert.deepEqual([unread.exit, unread.data.status, unread.data.steps, unread.data.failed_steps], [1, 'SUCCESS', null, null]);
    assert.match(unread.data.warnings.join(' '), reason);
    assert.doesNotMatch(unread.stdout, /H4sI/);
  }

  for (const [payload, options, args, code, message] of [
    [null, {}, [REQUEST], 'midserver_timeout', /No answer yet/],
    [answer('not json'), {}, [REQUEST], 'api_error', /not a pattern run's answer/],
    [answer({ message: 'no status' }), {}, [REQUEST], 'api_error', /no status/],
    ['<results error="Access denied"><result error="Access denied"/></results>', {}, [REQUEST], 'midserver_probe_failed', /Access denied/],
    [answer(result(ok)), {}, [id('9')], 'not_found', /9999/],
    [answer(result(ok)), { stray: true }, [REQUEST], 'api_error', /asked for ECC row 1+, got 8+/],
    [answer(result(ok)), { others: [answerRow('', { sys_id: id('5'), response_to: '', queue: 'input' })] }, [id('5')], 'midserver_result_unread', /no payload/],
    [answer(result(ok)), { attached: true, gone: true }, [REQUEST], 'midserver_result_unread', /has no .* attachment/],
    [answer(result(ok)), {}, ['nope'], 'usage_error', /sys_id/],
    [answer(result(ok)), {}, [REQUEST, '--wait', '-1'], 'usage_error', /--wait/],
    [answer(result(ok)), {}, [REQUEST, '--full', '--steps'], 'usage_error', /give --full or --steps/],
  ]) {
    const other = await queue(t, payload, options), refused = await other.run([...results, ...args]);
    assert.equal(refused.exit, code === 'usage_error' ? 2 : 1, refused.stdout + refused.stderr);
    assert.deepEqual([refused.envelope.code, message.test(refused.envelope.error)], [code, true], refused.stdout);
    if (code === 'usage_error') assert.deepEqual(other.requests, []);
    if (options.gone) assert.doesNotMatch(refused.envelope.hint, /--skip-sensor/);
  }
});
