// `jsn midservers execute` handler cases run in-process against a recording sdk; the real CLI is in midservers-execute-cli.test.js.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { midserversCmd } from '../src/commands/midservers.js';
import { errAPI } from '../src/errors.js';
import { SDKClient } from '../src/sdk.js';
import { createServer } from 'node:http';
import { once } from 'node:events';

const OUTPUT_ID = 'b'.repeat(32), INPUT_ID = 'c'.repeat(32), ATTACHMENT_ID = 'd'.repeat(32), EARLIER_ID = 'f'.repeat(32);
const ANSWER = '<results><result><output>synthetic</output></result></results>';
const commands = [], yargs = { command(child) { commands.push(child); return yargs; } };
midserversCmd(handler => handler).builder(yargs);
const execute = commands.find(child => child.command === 'execute [identifier]').handler;
const result = commands.find(child => child.command === 'result <output_sys_id>').handler;
const argv = { identifier: 'worker1', topic: 'HorizontalDiscoveryProbe', source: '192.0.2.10', param: ['patternId=pattern-placeholder'], skipSensor: true, timeout: 1000, interval: 250 };
const attachmentRow = (fields = {}) => ({ sys_id: ATTACHMENT_ID, file_name: 'ecc_queue.xml', size_bytes: String(ANSWER.length), table_name: 'ecc_queue', table_sys_id: INPUT_ID, ...fields });

function fakeApp({ earlier = [], answered = true, payload = '<see_attachment/>', state = 'ready', attachments = () => ({ result: [attachmentRow()] }), file = () => Buffer.from(ANSWER) } = {}) {
  const calls = [];
  const sdk = {
    baseURL: 'http://127.0.0.1:9',
    async list(table, params) {
      calls.push(`GET ${table}`);
      if (/^sys_id=\w+\^queue=output$/.test(params.get('sysparm_query'))) return earlier;
      if (!answered && table === 'ecc_queue') return [{ sys_id: OUTPUT_ID, state: 'ready', queue: 'output' }];
      return table === 'ecc_agent' ? [{ sys_id: 'a'.repeat(32), name: 'worker1', status: 'Up', validated: 'true' }] : [{ sys_id: OUTPUT_ID, state: 'processed', queue: 'output' }, { sys_id: INPUT_ID, state, queue: 'input', payload }];
    },
    async create(table, data) { calls.push(`POST ${table}`); this.created = data; return { sys_id: OUTPUT_ID, ...data }; },
    async request(url) { calls.push(`GET ${new URL(url).pathname}`); return attachments(); },
    async getAttachment(id, options) { calls.push(`GET /api/now/attachment/${id}/file`); this.options = options; return file(); },
  };
  return { calls, sdk, output: { getFormat: () => 'json' }, getEffectiveInstance: () => 'http://127.0.0.1:9', ok(data, opts) { this.data = data; this.opts = opts; } };
}

describe('midservers execute: an answer stored as an attachment', () => {
  it('uses the attachment text as the payload, under either name', async () => {
    const named = fakeApp({ attachments: () => ({ result: [attachmentRow({ file_name: 'payload' })] }) });
    await execute(argv, named);
    assert.equal(named.data.payload, ANSWER);
    const app = fakeApp();
    await execute(argv, app);
    assert.equal(app.data.payload, ANSWER);
    assert.deepEqual(app.calls, ['GET ecc_agent', 'POST ecc_queue', 'GET ecc_queue', 'GET /api/now/attachment', `GET /api/now/attachment/${ATTACHMENT_ID}/file`]);
    assert.deepEqual(app.sdk.options, { maxBytes: 10 * 1024 * 1024 });
  });

  it('reads the attachment only when the marker is the whole payload', async () => {
    for (const payload of ['<?xml version="1.0" encoding="UTF-8"?><see_attachment/>', ' <SEE_ATTACHMENT /> ']) {
      const app = fakeApp({ payload });
      await execute(argv, app);
      assert.equal(app.data.payload, ANSWER, payload);
    }
    const inline = '<results><result><output><![CDATA[<see_attachment/>]]></output></result></results>';
    const app = fakeApp({ payload: inline });
    await execute(argv, app);
    assert.equal(app.data.payload, inline);
    assert.equal(app.calls.some(call => call.startsWith('GET /api/now/attachment')), false);
  });

  it('refuses a missing, oversized, denied or malformed attachment and never reports success', async () => {
    const denied = () => { throw errAPI(403, 'Forbidden'); };
    const cases = [
      ['no attachment', { attachments: () => ({ result: [] }) }, /midserver_result_unread/, /has no ecc_queue\.xml or payload attachment this user can read ECC input: http\S+$/],
      ['over the size limit', { attachments: () => ({ result: [attachmentRow({ size_bytes: String(10 * 1024 * 1024 + 1) })] }) }, /midserver_result_too_large/, /jsn attachments download d{32} --out ecc_queue\.xml/],
      ['larger than it said', { file: () => Buffer.alloc(10 * 1024 * 1024 + 1) }, /midserver_result_too_large/, /jsn attachments download/],
      ['list denied', { attachments: denied }, /forbidden/, /Access forbidden \(HTTP 403\)/],
      ['file denied', { file: denied }, /forbidden/, /Access forbidden \(HTTP 403\)/],
      ['no result array', { attachments: () => ({}) }, /malformed_response/, /no attachment list/],
      ['another file name', { attachments: () => ({ result: [attachmentRow({ file_name: 'other.xml' })] }) }, /malformed_response/, /another record/],
      ['an incomplete answer', { file: () => Buffer.from('<results><result><stdout>hello') }, /malformed_response/, /holds no complete <result> element/],
      ['a failed probe', { file: () => Buffer.from('<results error="Probe failed"/>') }, /./, /Probe failed/],
      ['another row\'s attachment', { attachments: () => ({ result: [attachmentRow({ table_sys_id: 'e'.repeat(32) })] }) }, /malformed_response/, /another record/],
    ];
    for (const [name, options, code, text] of cases) {
      const app = fakeApp(options);
      await assert.rejects(execute(argv, app), error => code.test(error.code) && text.test(`${error.message} ${error.hint || ''}`), name);
      assert.equal(app.data, undefined, name);
    }
    await assert.rejects(execute({ ...argv, skipSensor: false }, fakeApp({ attachments: () => ({ result: [] }) })), error => /Sensors may have processed the answer and deleted its attachment\. A run with --skip-sensor keeps the next answer, and queues the probe again\.$/.test(error.hint));
    const app = fakeApp({ attachments: () => ({ result: [attachmentRow({ size_bytes: String(10 * 1024 * 1024 + 1) })] }) });
    await assert.rejects(execute(argv, app));
    assert.equal(app.calls.some(call => call.endsWith('/file')), false, 'an oversized attachment is never downloaded');
  });
});

describe('sdk.getAttachment with a byte cap', () => {
  async function serve(t, chunk) {
    const server = createServer((req, res) => { res.writeHead(200, { 'Content-Type': 'application/octet-stream' }); res.write(chunk); });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => { server.closeAllConnections(); server.close(); });
    return new SDKClient(`http://127.0.0.1:${server.address().port}`, { getCredentials: async () => ({ auth_method: 'oauth', access_token: 'fixture-only' }) }, { timeout: 150 });
  }

  it('stops reading once the file passes the cap', { timeout: 2000 }, async t => {
    const sdk = await serve(t, Buffer.alloc(2000));
    assert.ok((await sdk.getAttachment(ATTACHMENT_ID, { maxBytes: 1000 })).length > 1000);
  });

  it('times out a body that stalls after its headers', { timeout: 2000 }, async t => {
    const sdk = await serve(t, Buffer.alloc(10));
    await assert.rejects(sdk.getAttachment(ATTACHMENT_ID, { maxBytes: 1000 }), /did not answer within/);
  });
});

describe('midservers execute: the text view', () => {
  it('shows a probe answer\'s size and how to get it, and the whole answer with --full', async () => {
    const app = fakeApp({ payload: ANSWER });
    await execute(argv, app);
    assert.equal(app.data._formatted, `Ran HorizontalDiscoveryProbe probe on MID Server 'worker1'\n\nPayload: ${ANSWER.length} bytes, not shown; --full prints it, --json --out <file> saves it\n\nSensors: asked to skip this result (skip_sensor=true)\n\nECC input: http://127.0.0.1:9/ecc_queue.do?sys_id=${INPUT_ID}\n`);
    await execute({ ...argv, full: true }, app);
    assert.match(app.data._formatted, new RegExp(`\\n\\n${ANSWER}\\n`));
  });

  it('still shows a command\'s stdout, and an instance error on a good answer', async () => {
    const app = fakeApp({ payload: '<results><result><stdout>Linux</stdout></result></results>' });
    await execute({ identifier: 'worker1', command: 'uname', topic: 'Command', param: [], timeout: 1000, interval: 250 }, app);
    assert.match(app.data._formatted, /^Executed command on MID Server 'worker1'\n\nLinux\n/);
    await execute({ identifier: 'worker1', command: 'uname', topic: 'Command', param: [], full: true, timeout: 1000, interval: 250 }, app);
    assert.match(app.data._formatted, /^Executed command on MID Server 'worker1'\n\n<results><result><stdout>Linux<\/stdout><\/result><\/results>\n/);
    const failed = fakeApp({ payload: ANSWER, state: 'error' });
    await execute(argv, failed);
    assert.equal(failed.data.error, 'ECC Queue state is error');
    assert.match(failed.data._formatted, /Instance could not process the result: ECC Queue state is error/);
  });
});

describe('midservers execute --from', () => {
  const earlierRow = (fields = {}) => ({ sys_id: EARLIER_ID, agent: 'mid.server.worker1', topic: 'Powershell', name: '', source: '192.0.2.30', queue: 'output', payload: '<parameters><parameter name="script.ps1" value="hostname"/></parameters>', ...fields });
  const fromArgv = { from: EARLIER_ID, param: [], timeout: 1000, interval: 250 };

  it('takes the MID Server from the earlier row when no identifier is given, and reads a platform-built payload', async () => {
    const app = fakeApp({ earlier: [earlierRow({ payload: '<?xml version="1.0" encoding="UTF-8"?><parameters><parameter name="script.ps1" value="hostname"/></parameters>' })], payload: ANSWER });
    await execute(fromArgv, app);
    assert.deepEqual(app.calls, ['GET ecc_queue', 'GET ecc_agent', 'POST ecc_queue', 'GET ecc_queue']);
    assert.deepEqual(app.sdk.created, { agent: 'mid.server.worker1', topic: 'Powershell', queue: 'output', name: '', source: '192.0.2.30', payload: '<parameters><parameter name="script.ps1" value="hostname"/></parameters>' });
  });

  it('refuses a bad id, a clashing flag, a missing row or a payload it cannot copy, and writes nothing', async () => {
    const cases = [
      ['not a sys_id', { from: 'abc' }, [], /usage_error/, /--from takes the 32-character sys_id/],
      ['with --topic', { topic: 'Command' }, [], /usage_error/, /--from copies the topic/],
      ['with --command', { command: 'uname' }, [], /usage_error/, /--from copies the topic/],
      ['with --source', { source: '192.0.2.99' }, [], /usage_error/, /--from copies the topic/],
      ['no such output row', {}, ['GET ecc_queue'], /not_found/, /No ECC output row f{32}/],
      ['not name and value parameters', { earlier: [earlierRow({ payload: '<parameters><parameter name="work"><query>x</query></parameter></parameters>' })] }, ['GET ecc_queue'], /usage_error/, /holds more than name and value parameters/],
      ['another row in the reply', { earlier: [earlierRow({ sys_id: 'e'.repeat(32) })] }, ['GET ecc_queue'], /not_found/, /No ECC output row f{32}/],
      ['a new command through --param name=', { param: ['name=hostname'], earlier: [earlierRow({ topic: 'Command', name: 'uname', payload: '<parameters><parameter name="name" value="uname"/></parameters>' })] }, ['GET ecc_queue'], /usage_error/, /run the new command with --command/],
      ['a row sent to every MID Server', { earlier: [earlierRow({ agent: 'mid.server.*' })] }, ['GET ecc_queue'], /usage_error/, /not one MID Server/],
      ['an attachment payload', { earlier: [earlierRow({ payload: '<see_attachment/>' })] }, ['GET ecc_queue'], /usage_error/, /holds more than name and value parameters/],
    ];
    for (const [name, { earlier = [], ...flags }, calls, code, text] of cases) {
      const app = fakeApp({ earlier, payload: ANSWER });
      await assert.rejects(execute({ ...fromArgv, ...flags }, app), error => code.test(error.code) && text.test(error.message), name);
      assert.deepEqual(app.calls, calls, name);
    }
  });
});

describe('midservers result', () => {
  const sent = [{ sys_id: OUTPUT_ID, agent: 'mid.server.worker1', topic: 'Powershell', name: '', source: '', queue: 'output', payload: '<parameters/>' }];

  it('reports an answer as execute does, noting that the probe asked sensors to skip it', async () => {
    const app = fakeApp({ earlier: [{ ...sent[0], payload: '<parameters><parameter name="skip_sensor" value="true"/></parameters>' }], payload: ANSWER });
    await result({ output_sys_id: OUTPUT_ID, wait: 0, interval: 250 }, app);
    assert.equal(app.data.payload, ANSWER);
    assert.match(app.data._formatted, /^Ran Powershell probe on MID Server 'worker1'\n[\s\S]*\nSensors: asked to skip this result \(skip_sensor=true\)\n/);
  });

  it('says there is no answer yet, and how to ask again, once --wait runs out', async () => {
    const app = fakeApp({ earlier: sent, answered: false });
    await assert.rejects(result({ output_sys_id: OUTPUT_ID, wait: 200, interval: 250 }, app), error => error.code === 'midserver_timeout' && error.hint === `Check again: jsn midservers result ${OUTPUT_ID} --wait 200`);
    assert.deepEqual(app.calls, ['GET ecc_queue', 'GET ecc_queue', 'GET ecc_queue'], 'the output row, a read at once, and a read at the deadline');
    assert.equal(app.data, undefined);
  });

  it('refuses a bad sys_id or --wait before any request, and an unknown output row', async () => {
    for (const [args, code] of [[{ output_sys_id: 'abc' }, 'usage_error'], [{ output_sys_id: OUTPUT_ID, wait: -1 }, 'usage_error']]) {
      const app = fakeApp({ earlier: sent });
      await assert.rejects(result({ wait: 0, interval: 250, ...args }, app), error => error.code === code);
      assert.deepEqual(app.calls, []);
    }
    const app = fakeApp({ earlier: [] });
    await assert.rejects(result({ output_sys_id: OUTPUT_ID, wait: 0, interval: 250 }, app), error => error.code === 'not_found');
    assert.deepEqual(app.calls, ['GET ecc_queue']);
  });
});

describe('midservers execute --no-wait and its timeout', () => {
  it('returns after the POST with the command that collects the answer, and never polls', async () => {
    const app = fakeApp({ answered: false });
    await execute({ ...argv, wait: false }, app);
    assert.deepEqual(app.calls, ['GET ecc_agent', 'POST ecc_queue']);
    assert.equal(app.data.output_sys_id, OUTPUT_ID);
    assert.equal(app.data.payload, '');
    assert.equal(app.opts.notice, `Collect the answer: jsn midservers result ${OUTPUT_ID} --wait 120000`);
  });

  it('points a waited run that timed out at midservers result', async () => {
    const app = fakeApp({ answered: false });
    await assert.rejects(execute({ ...argv, timeout: 1 }, app), error => error.code === 'midserver_timeout' && error.hint === `Collect it later: jsn midservers result ${OUTPUT_ID} --wait 120000`);
  });
});
