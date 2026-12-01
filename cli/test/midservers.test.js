import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { buildCommandPayload, midserversCmd, parseCommandResult, assertMidServerUp, assertMidServerReady, waitForMidServerUp } from '../src/commands/midservers.js';
import { mutationPaths } from '../src/capabilities.js';
import { OutputWriter } from '../src/output.js';

function collectCommands(command) {
  const commands = [];
  const yargs = {
    command(child) {
      commands.push(child);
      return yargs;
    },
  };
  command.builder(yargs);
  return commands;
}

describe('midservers command', () => {
  it('builds the documented ECC Queue command payload safely', () => {
    assert.equal(
      buildCommandPayload('echo "hello" & goodbye'),
      '<parameters><parameter name="name" value="echo &quot;hello&quot; &amp; goodbye"/></parameters>',
    );
  });

  it('extracts stdout and stderr from a MID Server result payload', () => {
    assert.deepEqual(parseCommandResult('<results><result><stdout>ok &amp; done</stdout><stderr>nope</stderr></result></results>'), {
      stdout: 'ok & done',
      stderr: 'nope',
    });
  });

  it('rejects command execution unless the MID Server is Up', () => {
    assert.doesNotThrow(() => assertMidServerUp({ name: 'mid.server.oct12-mid', status: 'Up' }));
    assert.throws(
      () => assertMidServerUp({ name: 'mid.server.oct12-mid', status: 'Down' }),
      /is not Up \(status: Down\).*Start or install it/,
    );
  });

  it('rejects execution until the MID Server is validated', () => {
    assert.doesNotThrow(() => assertMidServerReady({ name: 'mid.server.oct12-mid', status: 'Up', validated: 'true' }));
    assert.throws(
      () => assertMidServerReady({ name: 'mid.server.oct12-mid', status: 'Up', validated: 'validating' }),
      /is not validated yet.*validation: validating/,
    );
  });

  it('accepts the raw true value from display-value envelopes', () => {
    assert.doesNotThrow(() => assertMidServerReady({ status: 'Up', validated: { value: 'true', display_value: 'Yes' } }));
  });

  it('checks readiness before creating ECC work', async () => {
    const execute = collectCommands(midserversCmd(handler => handler)).find(c => c.command === 'execute [identifier]');
    for (const validated of ['false', 'validating', 'validation_failed', 'rekey', 'validated', '']) {
      let writes = 0;
      const app = { sdk: {
        list: async () => [{ name: 'oct12', status: 'Up', validated }],
        create: async () => { writes++; },
      } };
      await assert.rejects(execute.handler({ identifier: 'oct12', command: 'pwd' }, app), { code: 'midserver_not_validated' });
      assert.equal(writes, 0);
    }
    await assert.rejects(execute.handler({ identifier: 'oct12', command: 'pwd' }, {
      sdk: { list: async () => [{ name: 'oct12', status: 'Down', validated: 'true' }], create: async () => assert.fail('must not queue') },
    }), { code: 'midserver_not_up' });
  });

  it('dispatches to the ECC address derived from the actual record name', async () => {
    const execute = collectCommands(midserversCmd(handler => handler)).find(c => c.command === 'execute [identifier]');
    for (const name of ['oct12', 'mid.server.oct12']) {
      let queued;
      const app = { sdk: {
        list: async table => table === 'ecc_agent'
          ? [{ sys_id: 'agent-id', name, status: 'Up', validated: 'true' }]
          : [{ sys_id: 'response-id', payload: '<results><result><stdout>/tmp</stdout></result></results>' }],
        create: async (table, data) => { assert.equal(table, 'ecc_queue'); queued = data; return { sys_id: 'output-id' }; },
      }, getEffectiveInstance: () => 'https://example.service-now.com', ok: () => {} };
      await execute.handler({ identifier: name, command: 'pwd', timeout: 100, interval: 250 }, app);
      assert.equal(queued.agent, `mid.server.${name}`);
    }
  });

  it('polls the configured MID name without an ECC prefix', async () => {
    const record = { name: 'oct12', status: 'Up' };
    const result = await waitForMidServerUp({ sdk: { list: async (table, params) => {
      assert.equal(table, 'ecc_agent');
      assert.equal(params.get('sysparm_query'), 'name=oct12');
      return [record];
    } } }, 'oct12', 100, 1);
    assert.equal(result, record);
  });

  it('prints stdout, stderr and an input-record link while preserving JSON', async () => {
    const execute = collectCommands(midserversCmd(handler => handler)).find(c => c.command === 'execute [identifier]');
    for (const format of ['auto', 'json']) {
      let text = '';
      const output = new OutputWriter({ format, writer: { isTTY: true, write: chunk => { text += chunk; } } });
      const app = {
        getEffectiveInstance: () => 'https://example.service-now.com',
        ok: (data, options) => output.ok(data, options),
        sdk: {
          list: async table => table === 'ecc_agent'
            ? [{ name: 'oct12', status: 'Up', validated: 'true' }]
            : [{ sys_id: { value: 'input-id', display_value: 'Command' }, payload: '<results><result><stdout>/opt/snc_mid_server/agent</stdout><stderr>warning</stderr></result></results>' }],
          create: async () => ({ sys_id: 'output-id' }),
        },
      };
      await execute.handler({ identifier: 'oct12', command: 'pwd', timeout: 100, interval: 250 }, app);
      const url = 'https://example.service-now.com/ecc_queue.do?sys_id=input-id';
      if (format === 'auto') {
        assert.match(text, /\/opt\/snc_mid_server\/agent/);
        assert.match(text, /stderr:\nwarning/);
        assert.ok(text.includes(url));
      } else {
        const data = JSON.parse(text).data;
        assert.equal(data.response.stdout, '/opt/snc_mid_server/agent');
        assert.equal(data.response.stderr, 'warning');
        assert.equal(data.response.url, url);
      }
    }
  });

  const executeProbe = async (argv, input = {}, { format } = {}) => {
    const calls = { created: [], reads: [] };
    let text = '', data;
    const output = format && new OutputWriter({ format, writer: { isTTY: true, write: chunk => { text += chunk; } } });
    const app = {
      getEffectiveInstance: () => 'https://example.service-now.com',
      ok: (value, options) => { data = value; output?.ok(value, options); },
      sdk: {
        list: async (table, params) => {
          calls.reads.push({ table, params });
          return table === 'ecc_agent'
            ? [{ sys_id: 'agent-id', name: 'oct12', status: 'Up', validated: 'true' }]
            : [{ sys_id: { value: 'input-id', display_value: 'x' }, state: { value: 'ready', display_value: 'ready' }, payload: '<results><result><stdout>ok</stdout></result></results>', ...input }];
        },
        create: async (table, row) => { assert.equal(table, 'ecc_queue'); calls.created.push(row); return { sys_id: 'output-id' }; },
      },
    };
    const execute = collectCommands(midserversCmd(handler => handler)).find(c => c.command === 'execute [identifier]');
    const error = await execute.handler({ identifier: 'oct12', timeout: 100, interval: 250, ...argv }, app).then(() => null, thrown => thrown);
    return { calls, error, data, text };
  };

  it('queues any probe topic with its source and parameters', async () => {
    const { calls, error, data } = await executeProbe({ topic: 'Powershell', command: 'Windows - Powershell', source: '10.0.0.5', param: ['script.ps1=if ($a -lt "1") {\n  exit\n}', 'used_by_discovery=false'] });
    assert.equal(error, null);
    assert.deepEqual(calls.created, [{
      agent: 'mid.server.oct12', topic: 'Powershell', queue: 'output', name: 'Windows - Powershell', source: '10.0.0.5',
      payload: '<parameters><parameter name="name" value="Windows - Powershell"/><parameter name="script.ps1" value="if ($a -lt &quot;1&quot;) {&#10;  exit&#10;}"/><parameter name="used_by_discovery" value="false"/></parameters>',
    }]);
    assert.equal(data.topic, 'Powershell');
    assert.equal(data.source, '10.0.0.5');
    assert.equal(data.skip_sensor, false);
  });

  it('runs a named topic without --command', async () => {
    const { calls, error } = await executeProbe({ topic: 'JavascriptProbe', param: ['script=1+1'] });
    assert.equal(error, null);
    assert.deepEqual(calls.created, [{ agent: 'mid.server.oct12', topic: 'JavascriptProbe', queue: 'output', name: '', payload: '<parameters><parameter name="script" value="1+1"/></parameters>' }]);
  });

  it('sends skip_sensor only when asked, and the flag wins over a parameter', async () => {
    const skipped = await executeProbe({ command: 'pwd', skipSensor: true, param: ['skip_sensor=false'] }, {}, { format: 'auto' });
    assert.equal(skipped.calls.created[0].payload, '<parameters><parameter name="name" value="pwd"/><parameter name="skip_sensor" value="true"/></parameters>');
    assert.equal(skipped.data.skip_sensor, true);
    assert.match(skipped.text, /Sensors: asked to skip this result \(skip_sensor=true\)/);
    const plain = await executeProbe({ command: 'pwd' }, {}, { format: 'auto' });
    assert.deepEqual(plain.calls.created, [{ agent: 'mid.server.oct12', topic: 'Command', queue: 'output', name: 'pwd', payload: '<parameters><parameter name="name" value="pwd"/></parameters>' }]);
    assert.equal(plain.data.skip_sensor, false);
    assert.doesNotMatch(plain.text, /Sensors:/);
  });

  it('rejects a bad parameter before any read or write', async () => {
    for (const param of [['novalue'], ['=x'], ['bad name=x'], ['script=@/no/such/jsn-file']]) {
      const { calls, error } = await executeProbe({ topic: 'SSHCommand', command: 'uname', param });
      assert.ok(error, param[0]);
      assert.deepEqual(calls, { created: [], reads: [] }, param[0]);
    }
    assert.match((await executeProbe({ topic: 'SSHCommand', command: 'uname', param: ['novalue'] })).error.message, /^--param expects name=value/);
  });

  it('rejects a blank topic or source, and two values for the name parameter, before any read or write', async () => {
    for (const argv of [{ topic: '', command: 'id' }, { topic: ' ', command: 'id' }, { topic: 'SSHCommand', source: '', command: 'id' }, { command: 'id', param: ['name=whoami'] }, { param: ['name=whoami'] }, { topic: 'SSHCommand', command: 'id', param: ['name=whoami'] }]) {
      const { calls, error } = await executeProbe(argv);
      assert.equal(error?.code, 'usage_error', JSON.stringify(argv));
      assert.deepEqual(calls, { created: [], reads: [] });
    }
  });

  it('keeps a good answer the instance could not process, and says so', async () => {
    const { error, data, text } = await executeProbe({ command: 'pwd' }, { state: { value: 'error', display_value: 'Error' }, error_string: 'No sensors defined' }, { format: 'auto' });
    assert.equal(error, null);
    assert.equal(data.response.stdout, 'ok');
    assert.equal(data.processing_error, 'No sensors defined');
    assert.match(text, /ok\n\nInstance could not process the result: No sensors defined \(--skip-sensor keeps sensors off it\)/);
    assert.match((await executeProbe({ command: 'pwd' }, { state: 'error' }, { format: 'auto' })).text, /process the result: ECC Queue state is error/);
    assert.doesNotMatch((await executeProbe({ command: 'pwd', skipSensor: true }, { state: 'error' }, { format: 'auto' })).text, /--skip-sensor/);
    const clean = await executeProbe({ command: 'pwd' }, {}, { format: 'auto' });
    assert.equal(clean.data.processing_error, '');
    assert.doesNotMatch(clean.text, /could not process/);
  });

  it('never reports a result it did not read as success', async () => {
    for (const [payload, message] of [['', /no payload/], [' ', /no payload/], ['<see_attachment/>', /in an attachment/], ['<results><see_attachment /></results>', /in an attachment/]]) {
      const { error, data } = await executeProbe({ command: 'pwd' }, { payload });
      assert.equal(error?.code, 'midserver_result_unread', payload);
      assert.match(error.message, message);
      assert.match(error.hint, /ecc_queue\.do\?sys_id=input-id/);
      assert.equal(data, undefined);
    }
    const { error } = await executeProbe({ command: 'pwd' }, { payload: '<see_attachment/>', error_string: 'No sensors defined' });
    assert.equal(error.code, 'midserver_result_unread');
    assert.match(error.message, /in an attachment.*instance error: No sensors defined/);
  });

  it('reports a failed probe from the payload, or from the row when there is no answer, never as success', async () => {
    for (const [input, message] of [
      [{ error_string: { value: 'Probe timed out', display_value: 'x' }, payload: '' }, /Probe timed out/],
      [{ state: { value: 'error', display_value: 'Fehler' }, payload: '<results><result></result></results>' }, /state is error/],
      [{ payload: '<results error="Authentication &amp; login&#10;fail&#x65;d" probe_time="3"><result/></results>' }, /Authentication & login\nfailed/],
      [{ payload: '<results error=""><result error="exit 3"><stdout>partial</stdout><stderr>boom</stderr></result></results>' }, /exit 3[\s\S]*partial[\s\S]*boom/],
    ]) {
      const { error, data, calls } = await executeProbe({ topic: 'SSHCommand', command: 'uname' }, input);
      assert.match(error?.message ?? '', message);
      assert.equal(error.code, 'midserver_probe_failed');
      assert.match(error.hint, /^ECC input: .*ecc_queue\.do\?sys_id=input-id/);
      assert.equal(data, undefined);
      assert.ok(calls.reads.at(-1).params.get('sysparm_fields').split(',').includes('error_string'));
    }
    assert.equal((await executeProbe({ command: 'pwd' }, { payload: '<results error=""><result error=""><stdout>ok</stdout></result></results>' })).error, null);
  });

  it('reports an output row the MID could not run, without waiting for an answer', async () => {
    const refused = { sys_id: { value: 'output-id', display_value: 'x' }, state: { value: 'error', display_value: 'Error' }, error_string: 'The MID Server code is unable to run this ECC Queue output topic.', payload: '<parameters><parameter name="sys_id" value="1"/></parameters>' };
    const { calls, error, data } = await executeProbe({ topic: 'NoSuchProbe', timeout: 5000 }, refused);
    assert.equal(error?.code, 'midserver_probe_failed');
    assert.match(error.message, /NoSuchProbe probe failed: The MID Server code is unable to run this ECC Queue output topic\.$/);
    assert.equal(error.hint, 'ECC output: https://example.service-now.com/ecc_queue.do?sys_id=output-id');
    assert.equal(data, undefined);
    const polls = calls.reads.filter(read => read.table === 'ecc_queue');
    assert.equal(polls.length, 1);
    assert.equal(polls[0].params.get('sysparm_query'), 'sys_id=output-id^NQresponse_to=output-id^queue=input');
    assert.equal(polls[0].params.get('sysparm_limit'), '2');

    const waiting = await executeProbe({ command: 'pwd' }, { ...refused, state: 'processed', error_string: '' });
    assert.equal(waiting.error.code, 'midserver_timeout', 'the output row itself is never the answer');
  });

  it('shows the raw payload when a probe returns no stdout', async () => {
    const payload = '<results><result><port>22</port></result></results>';
    const { text } = await executeProbe({ topic: 'Shazzam' }, { payload }, { format: 'auto' });
    assert.ok(text.includes("Ran Shazzam probe on MID Server 'oct12'"));
    assert.ok(text.includes(payload));
  });

  it('exposes list, show, add, remove, and execute', () => {
    const command = midserversCmd((handler) => handler);
    assert.deepEqual(collectCommands(command).map(child => child.command), [
      'issues [identifier]', 'events [identifier]', 'queue [identifier]', 'list', 'show <identifier>', 'logs <identifier>', '<identifier> logs', 'start <identifier>', 'stop <identifier>', 'add', 'remove [identifier]', 'validate <identifier>', 'execute [identifier]',
    ]);
    assert.ok(mutationPaths().some(path => path.join(' ') === 'midservers add'));
    assert.ok(mutationPaths().some(path => path.join(' ') === 'midservers remove'));
    assert.ok(mutationPaths().some(path => path.join(' ') === 'midservers execute'));
  });
});
