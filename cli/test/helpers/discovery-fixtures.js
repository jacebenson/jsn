// Made-up ECC Queue rows for a Discovery pattern run: a request, and the answer a MID Server sends back.
import { gzipSync } from 'node:zlib';

export const id = character => character.repeat(32);
export const [REQUEST, ANSWER, PATTERN, FILE] = ['1', '2', '3', '4'].map(id);
export const PATTERN_NAME = 'Fixture Web/App: v2';

export const step = (name, status = 'SUCCESS', messages = [], children = []) => ({ name, type: 'step', status, children,
  messages: [{ message: '2026-01-01 00:00:00: Execution time: 120 ms', severity: 'DEBUG' }, ...messages.map(([message, severity]) => ({ message: `2026-01-01 00:00:01: ${message}`, severity }))] });
export const log = (children, status = 'SUCCESS') => ({ status, children, messages: [{ message: '2026-01-01 00:00:00: Task is running on MID server mid1', severity: 'INFO' }] });
export const pack = tree => gzipSync(JSON.stringify(tree)).toString('base64');
export const result = (tree, { status = tree.status, message = '', items = ['cmdb_ci_linux_server'], relations = [], ...rest } = {}) => ({ status, message, log: pack(tree),
  results: { items: items.map(className => ({ className, values: { name: 'host1' } })), relations }, ...rest });
export const answer = output => `<results probe_time="19203" result_code="0"><result><output><![CDATA[${typeof output === 'string' ? output : JSON.stringify(output)}]]></output></result></results>`;

export const parameters = entries => `<?xml version="1.0" encoding="UTF-8"?><parameters>${Object.entries(entries).map(([name, value]) => `<parameter name="${name}" value="${value}"/>`).join('')}</parameters>`;
export const requestRow = (row = {}) => ({ sys_id: REQUEST, queue: 'output', topic: 'HorizontalDiscoveryProbe', name: 'probe', source: '192.0.2.10', agent: 'mid.server.mid1', state: 'processed',
  payload: parameters({ pattern: PATTERN_NAME, patternId: PATTERN, port: '22' }), response_to: '', error_string: '', ...row });
export const answerRow = (payload, row = {}) => ({ sys_id: ANSWER, queue: 'input', topic: 'HorizontalDiscoveryProbe', name: 'probe', source: '192.0.2.10', agent: 'mid.server.mid1', state: 'processed',
  payload, response_to: { value: REQUEST, link: 'x' }, error_string: '', ...row });
