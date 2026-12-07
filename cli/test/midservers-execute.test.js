// `jsn midservers execute` handler cases run in-process against a recording sdk; the real CLI is in midservers-execute-cli.test.js.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { midserversCmd } from '../src/commands/midservers.js';
import { errAPI } from '../src/errors.js';

const OUTPUT_ID = 'b'.repeat(32), INPUT_ID = 'c'.repeat(32), ATTACHMENT_ID = 'd'.repeat(32);
const ANSWER = '<results><result><output>synthetic</output></result></results>';
const execute = (() => {
  const commands = [], yargs = { command(child) { commands.push(child); return yargs; } };
  midserversCmd(handler => handler).builder(yargs);
  return commands.find(child => child.command === 'execute [identifier]').handler;
})();
const argv = { identifier: 'worker1', topic: 'HorizontalDiscoveryProbe', source: '192.0.2.10', param: ['patternId=pattern-placeholder'], skipSensor: true, timeout: 1000, interval: 250 };
const attachmentRow = (fields = {}) => ({ sys_id: ATTACHMENT_ID, file_name: 'ecc_queue.xml', size_bytes: String(ANSWER.length), table_name: 'ecc_queue', table_sys_id: INPUT_ID, ...fields });

function fakeApp({ payload = '<see_attachment/>', attachments = () => ({ result: [attachmentRow()] }), file = () => Buffer.from(ANSWER) } = {}) {
  const calls = [];
  const sdk = {
    baseURL: 'http://127.0.0.1:9',
    async list(table) {
      calls.push(`GET ${table}`);
      return table === 'ecc_agent' ? [{ sys_id: 'a'.repeat(32), name: 'worker1', status: 'Up', validated: 'true' }] : [{ sys_id: OUTPUT_ID, state: 'processed', queue: 'output' }, { sys_id: INPUT_ID, state: 'ready', queue: 'input', payload }];
    },
    async create(table, data) { calls.push(`POST ${table}`); return { sys_id: OUTPUT_ID, ...data }; },
    async request(url) { calls.push(`GET ${new URL(url).pathname}`); return attachments(); },
    async getAttachment(id) { calls.push(`GET /api/now/attachment/${id}/file`); return file(); },
  };
  return { calls, sdk, output: { getFormat: () => 'json' }, getEffectiveInstance: () => 'http://127.0.0.1:9', ok(data) { this.data = data; } };
}

describe('midservers execute: an answer stored as an attachment', () => {
  it('uses the attachment text as the payload, under either name', async () => {
    const named = fakeApp({ attachments: () => ({ result: [attachmentRow({ file_name: 'payload' })] }) });
    await execute(argv, named);
    assert.equal(named.data.response.payload, ANSWER);
    const app = fakeApp();
    await execute(argv, app);
    assert.equal(app.data.response.payload, ANSWER);
    assert.deepEqual(app.calls, ['GET ecc_agent', 'POST ecc_queue', 'GET ecc_queue', 'GET /api/now/attachment', `GET /api/now/attachment/${ATTACHMENT_ID}/file`]);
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
      ['another row\'s attachment', { attachments: () => ({ result: [attachmentRow({ table_sys_id: 'e'.repeat(32) })] }) }, /malformed_response/, /another record/],
    ];
    for (const [name, options, code, text] of cases) {
      const app = fakeApp(options);
      await assert.rejects(execute(argv, app), error => code.test(error.code) && text.test(`${error.message} ${error.hint || ''}`), name);
      assert.equal(app.data, undefined, name);
    }
    await assert.rejects(execute({ ...argv, skipSensor: false }, fakeApp({ attachments: () => ({ result: [] }) })), error => /Sensors may have processed the answer and deleted it; rerun with --skip-sensor$/.test(error.hint));
    const app = fakeApp({ attachments: () => ({ result: [attachmentRow({ size_bytes: String(10 * 1024 * 1024 + 1) })] }) });
    await assert.rejects(execute(argv, app));
    assert.equal(app.calls.some(call => call.endsWith('/file')), false, 'an oversized attachment is never downloaded');
  });
});
