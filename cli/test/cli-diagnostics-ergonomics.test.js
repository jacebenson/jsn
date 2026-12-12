import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import yargs from '../src/cli-adapter.js';
import { buildRerunCommand, confirmAction } from '../src/helpers.js';
import { AppError, CodeAPI, CodeNetwork, errAPI } from '../src/errors.js';
import { SDKClient } from '../src/sdk.js';
import { atfCmd } from '../src/commands/atf.js';
import { attachmentsCmd } from '../src/commands/attachments.js';
import { flowsCmd } from '../src/commands/flows.js';
import { logsCmd, buildLogsQuery } from '../src/commands/logs.js';
import { timeClause } from '../src/time-window.js';
import { recordsCmd } from '../src/commands/records.js';
import { knowledgeCmd } from '../src/commands/knowledge.js';
import { parseRecordArgument } from '../src/why-checks.js';
import { searchGraphQL } from '../src/codesearch-graphql.js';
import { captureCommands } from './support/command-test-helpers.js';

const SYS_ID = 'a'.repeat(32);

function makeConfirmApp(profileName = 'dev') {
  return {
    config: { activeProfile: profileName, profiles: { [profileName]: {} } },
    requireInstance() {},
    getEffectiveInstance: () => 'https://example.invalid',
    ok() {},
  };
}

// ─── #792: confirmation hints preserve command arguments + non-destructive wording ───

describe('#792 confirmation hints and wording', () => {
  it('buildRerunCommand uses _rawArgs when rerun is omitted, strips --force, and avoids duplicating -p/-i', () => {
    const argv = { _: ['records', 'delete'], profile: 'pdi', instance: 'https://pdi.example' };
    Object.defineProperty(argv, '_rawArgs', {
      value: ['records', 'delete', '--table', 'incident', '--sys-id', SYS_ID, '-p', 'pdi', '--no-force'],
      enumerable: false,
    });
    assert.equal(
      buildRerunCommand(argv),
      `jsn records delete --table incident --sys-id ${SYS_ID} -p pdi --instance https://pdi.example`
    );

    const withSpaces = { _: ['atf', 'run'] };
    Object.defineProperty(withSpaces, '_rawArgs', {
      value: ['atf', 'run', 'My ATF Test', '--force=false', '--', '--force'],
      enumerable: false,
    });
    assert.equal(
      buildRerunCommand(withSpaces),
      "jsn atf run 'My ATF Test' -- --force"
    );
  });

  it('LocalCLI preserves _rawArgs so confirming commands never drop target arguments', async () => {
    const app = makeConfirmApp('dev');
    let caught;
    const cli = yargs(['atf', 'run', SYS_ID, '--profile', 'dev']);
    cli.option('profile', { alias: 'p', type: 'string' });
    cli.command(atfCmd(fn => async (argv) => fn(argv, app)));
    try {
      await cli.parse();
    } catch (error) {
      caught = error;
    }
    assert.ok(caught, 'expected confirmation_required error');
    assert.equal(caught.code, 'confirmation_required');
    assert.match(caught.hint, new RegExp(`jsn atf run ${SYS_ID} --profile dev --force`));
    assert.match(caught.hint, /This changes instance state\./);
    assert.doesNotMatch(caught.hint, /destructive action/i);
  });

  it('atf run-suite, attachments upload, and confirmAction use non-destructive wording and keep args', async () => {
    const app = makeConfirmApp('dev');

    // atf run-suite
    let suiteErr;
    const suiteCli = yargs(['atf', 'run-suite', 'Smoke Suite']);
    suiteCli.command(atfCmd(fn => async (argv) => fn(argv, app)));
    try { await suiteCli.parse(); } catch (err) { suiteErr = err; }
    assert.equal(suiteErr.code, 'confirmation_required');
    assert.match(suiteErr.hint, /jsn atf run-suite 'Smoke Suite' --force/);
    assert.match(suiteErr.hint, /This changes instance state\./);
    assert.doesNotMatch(suiteErr.hint, /destructive action/i);

    // attachments upload
    let uploadErr;
    const uploadCli = yargs(['attachments', 'upload', './note.txt', '--table', 'incident', '--sys-id', SYS_ID]);
    uploadCli.command(attachmentsCmd(fn => async (argv) => fn(argv, app)));
    try { await uploadCli.parse(); } catch (err) { uploadErr = err; }
    assert.equal(uploadErr.code, 'confirmation_required');
    assert.match(uploadErr.hint, new RegExp(`jsn attachments upload ./note.txt --table incident --sys-id ${SYS_ID} --force`));
    assert.match(uploadErr.hint, /This changes instance state\./);
    assert.doesNotMatch(uploadErr.hint, /destructive action/i);

    // records delete keeps destructive wording AND retains target arguments
    let deleteErr;
    const deleteCli = yargs(['records', 'delete', '--table', 'incident', '--sys-id', SYS_ID]);
    deleteCli.command(recordsCmd(fn => async (argv) => fn(argv, app)));
    try { await deleteCli.parse(); } catch (err) { deleteErr = err; }
    assert.equal(deleteErr.code, 'confirmation_required');
    assert.match(deleteErr.hint, new RegExp(`jsn records delete --table incident --sys-id ${SYS_ID} --force`));
    assert.match(deleteErr.hint, /This is a destructive action\./);

    // confirmAction defaults destructive=false even when caller omits options
    await assert.rejects(
      () => confirmAction(app, { _: ['perf', 'explain'] }, 'Run explain?'),
      (err) => err.code === 'confirmation_required' && /This changes instance state\./.test(err.hint)
    );
  });
});

// ─── #793: flows why --record accepts both colon and space-separated forms ───

describe('#793 flows why --record', () => {
  it('parseRecordArgument accepts table:id and recommends working syntax on errors', () => {
    assert.deepEqual(parseRecordArgument('incident:INC0000060'), { table: 'incident', identifier: 'INC0000060' });
    assert.deepEqual(parseRecordArgument(['incident', 'INC0000060']), { table: 'incident', identifier: 'INC0000060' });
    assert.deepEqual(parseRecordArgument('incident INC0000060'), { table: 'incident', identifier: 'INC0000060' });
    assert.throws(() => parseRecordArgument([]), /--record <table>:<number\|sys_id>/);
    assert.throws(() => parseRecordArgument(['incident']), /--record incident:INC0010001/);
  });

  it('flows why CLI parses unquoted --record <table> <id> and reports working syntax when incomplete', async () => {
    const flowId = 'f'.repeat(32);
    const seen = [];
    const sdk = {
      list: async (table, params) => {
        seen.push([table, params?.get?.('sysparm_query') || '']);
        if (table === 'sys_hub_flow') return [{ sys_id: flowId, name: 'Test Flow' }];
        if (table === 'incident') return [{ sys_id: SYS_ID, number: 'INC0000060' }];
        return [];
      },
      listStrict: async (table) => {
        if (table === 'sys_db_object') return [{ sys_id: 't1', name: 'incident', super_class: '' }];
        if (table === 'sys_dictionary') return [{ sys_id: 'd1', name: 'incident', element: 'number', internal_type: 'string' }];
        return [];
      },
      get: async () => ({ sys_id: flowId, name: 'Test Flow', type: 'Flow', active: 'true', status: 'Published', master_snapshot: 'snap', version: '1' }),
      getFlow: async () => ({ sys_id: flowId, name: 'Test Flow', type: 'Flow', active: 'true', status: 'Published', master_snapshot: 'snap', version: '1' }),
    };
    const emitted = [];
    const app = {
      requireInstance() {},
      sdk,
      output: { getFormat: () => 'json' },
      ok: (data) => emitted.push(data),
    };

    const cli = yargs(['flows', 'why', flowId, '--record', 'incident', 'INC0000060']);
    cli.command(flowsCmd(fn => async (argv) => fn(argv, app)));
    await cli.parse();
    assert.equal(emitted.length, 1);
    assert.equal(emitted[0].record.sys_id, SYS_ID);
    assert.ok(seen.some(([table, q]) => table === 'incident' && q === 'number=INC0000060'));

    // Incomplete --record incident without identifier recommends incident:INC0010001
    const badCli = yargs(['flows', 'why', flowId, '--record', 'incident']);
    badCli.command(flowsCmd(fn => async (argv) => fn(argv, app)));
    await assert.rejects(() => badCli.parse(), /--record incident:INC0010001/);
  });
});

// ─── #794: logs list --since and timeout hint ───

describe('#794 logs list --since and timeout hint', () => {
  it('translates relative and absolute --since values and rejects invalid input', () => {
    assert.equal(timeClause(undefined), '');
    assert.equal(timeClause('30m'), 'sys_created_onRELATIVEGE@minute@ago@30');
    assert.equal(timeClause('2h'), 'sys_created_onRELATIVEGE@hour@ago@2');
    assert.equal(timeClause('7d'), 'sys_created_onRELATIVEGE@dayofweek@ago@7');
    assert.equal(timeClause('2026-11-29'), 'sys_created_on>=2026-11-29');
    assert.equal(timeClause('2026-11-29T10:30:00'), 'sys_created_on>=2026-11-29 10:30:00');
    for (const bad of ['', '0m', '-5m', '30s', 'yesterday', '2026-11-29^OR1=1']) {
      assert.throws(() => timeClause(bad), err => err.code === 'usage_error');
    }
  });

  it('prepends --since before --query (and across ^NQ branches)', () => {
    assert.equal(
      buildLogsQuery({ since: '30m', query: 'source=jsn-script' }),
      'sys_created_onRELATIVEGE@minute@ago@30^source=jsn-script'
    );
    assert.equal(
      buildLogsQuery({ since: '1h', query: 'source=a^NQsource=b' }),
      'sys_created_onRELATIVEGE@hour@ago@1^source=a^NQsys_created_onRELATIVEGE@hour@ago@1^source=b'
    );
    assert.equal(buildLogsQuery({ query: 'level=2' }), 'level=2');
  });

  it('logs list sends --since before --query and suggests --since on timeout when omitted', async () => {
    const queries = [];
    const listCmd = captureCommands(logsCmd(fn => fn)).find(c => c.command === 'list');
    const makeApp = (listImpl) => ({
      requireInstance() {},
      getEffectiveInstance: () => 'https://example.invalid',
      output: { getFormat: () => 'json', isInteractive: () => false },
      sdk: { list: listImpl },
      ok() {},
    });

    await listCmd.handler(
      { since: '30m', query: 'source=jsn-script', limit: 10 },
      makeApp(async (table, params) => { queries.push([table, params.get('sysparm_query')]); return []; })
    );
    assert.deepEqual(queries, [['syslog', 'sys_created_onRELATIVEGE@minute@ago@30^source=jsn-script^ORDERBYDESCsys_created_on']]);

    // Timeout without --since adds an actionable --since hint
    await assert.rejects(
      () => listCmd.handler(
        { query: 'source=jsn-script', limit: 10 },
        makeApp(async () => { throw new AppError(CodeNetwork, 'The instance did not answer within 60s'); })
      ),
      (err) => err.code === CodeNetwork && /--since 30m --query source=jsn-script/.test(err.hint)
    );

    // Timeout when --since was already provided leaves original hint alone
    await assert.rejects(
      () => listCmd.handler(
        { since: '30m', query: 'source=jsn-script', limit: 10 },
        makeApp(async () => { throw new AppError(CodeNetwork, 'The instance did not answer within 60s', 'original hint'); })
      ),
      (err) => err.hint === 'original hint'
    );
  });
});

// ─── #795: records get positional identifier and show alias ───

describe('#795 records get positional and show alias', () => {
  function runRecordsCli(args, sdk) {
    const output = [];
    const app = {
      requireInstance() {},
      getEffectiveInstance: () => 'https://example.invalid',
      sdk,
      ok: (data, opts) => output.push({ data, opts }),
    };
    const cli = yargs(args);
    cli.command(recordsCmd(fn => async (argv) => fn(argv, app)));
    return cli.parse().then(() => output);
  }

  it('records show <number> --table incident resolves by number', async () => {
    const queries = [];
    const sdk = {
      list: async (table, params) => {
        queries.push([table, params.get('sysparm_query')]);
        return [{ sys_id: SYS_ID, number: 'INC0000060', short_description: 'Test' }];
      },
    };
    const out = await runRecordsCli(['records', 'show', 'INC0000060', '--table', 'incident'], sdk);
    assert.equal(out[0].data.number, 'INC0000060');
    assert.deepEqual(queries, [['incident', 'number=INC0000060']]);
  });

  it('records get <32-hex> --table incident queries sys_id directly', async () => {
    const queries = [];
    const sdk = {
      list: async (table, params) => {
        queries.push([table, params.get('sysparm_query')]);
        return [{ sys_id: SYS_ID, number: 'INC0000060' }];
      },
    };
    const out = await runRecordsCli(['records', 'get', SYS_ID, '--table', 'incident'], sdk);
    assert.equal(out[0].data.sys_id, SYS_ID);
    assert.deepEqual(queries, [['incident', `sys_id=${SYS_ID}`]]);
  });

  it('records show infers name on sys_script_include and respects explicit --identifier-field', async () => {
    const queries = [];
    const sdk = {
      list: async (table, params) => {
        queries.push([table, params.get('sysparm_query')]);
        return [{ sys_id: SYS_ID, name: 'MyUtil' }];
      },
    };
    await runRecordsCli(['records', 'show', 'MyUtil', '--table', 'sys_script_include'], sdk);
    assert.deepEqual(queries, [['sys_script_include', 'name=MyUtil']]);

    queries.length = 0;
    await runRecordsCli(['records', 'get', 'custom_val', '--table', 'x_custom', '--identifier-field', 'u_code'], sdk);
    assert.deepEqual(queries, [['x_custom', 'u_code=custom_val']]);
  });

  it('rejects conflicting positional + flag, unsafe positional, or missing target before SDK calls', async () => {
    let called = false;
    const sdk = { list: async () => { called = true; return []; }, listStrict: async () => { called = true; return []; } };
    await assert.rejects(
      () => runRecordsCli(['records', 'show', 'INC0000060', '--table', 'incident', '--sys-id', SYS_ID], sdk),
      err => err.code === 'usage_error'
    );
    await assert.rejects(
      () => runRecordsCli(['records', 'get', 'INC0000060', '--table', 'incident', '--identifier', 'INC0000060'], sdk),
      err => err.code === 'usage_error'
    );
    await assert.rejects(
      () => runRecordsCli(['records', 'show', 'bad^OR1=1', '--table', 'x_custom'], sdk),
      /Unsafe identifier/
    );
    await assert.rejects(
      () => runRecordsCli(['records', 'get', '--table', 'incident'], sdk),
      err => err.code === 'usage_error' && /records show/.test(err.hint)
    );
    assert.equal(called, false);
  });
});

describe('records update/delete take the record as a positional; records get takes <table> <record>', () => {
  function fixture() {
    const calls = { list: [], update: [], delete: [] };
    const sdk = {
      list: async (table, params) => {
        calls.list.push([table, params.get('sysparm_query')]);
        return [{ sys_id: SYS_ID, number: 'INC0019591', state: '6' }];
      },
      update: async (table, id, body) => { calls.update.push([table, id, body]); return { sys_id: SYS_ID, ...body }; },
      delete: async (table, id) => { calls.delete.push([table, id]); },
    };
    const app = { requireInstance() {}, getEffectiveInstance: () => 'https://example.invalid', sdk, ok() {}, output: { getFormat: () => 'json' }, config: { profiles: {}, activeProfile: null } };
    const run = (args) => { const cli = yargs(args).strictCommands().strictOptions(); cli.command(recordsCmd(fn => async (argv) => fn(argv, app))); return cli.parse(); };
    return { calls, run };
  }

  it('records update <number> --table matches the number exactly, with or without --identifier-field', async () => {
    for (const extra of [['--identifier-field', 'number'], []]) {
      const { calls, run } = fixture();
      await run(['records', 'update', '--table', 'incident', 'INC0019591', '-f', 'state=6', ...extra]);
      assert.deepEqual(calls.list.find(([table]) => table === 'incident'), ['incident', 'number=INC0019591']);
      assert.deepEqual(calls.update, [['incident', SYS_ID, { state: '6' }]]);
    }
  });

  it('records delete <sys_id> --table deletes that record', async () => {
    const { calls, run } = fixture();
    await run(['records', 'delete', SYS_ID, '--table', 'incident', '--force']);
    assert.deepEqual(calls.list, [['incident', `sys_id=${SYS_ID}`]]);
    assert.deepEqual(calls.delete, [['incident', SYS_ID]]);
  });

  it('records get <table> <sys_id> reads that record; --table with one positional still works', async () => {
    const { calls, run } = fixture();
    await run(['records', 'show', 'sys_ui_list', SYS_ID]);
    await run(['records', 'get', 'INC0019591', '--table', 'incident']);
    await run(['records', 'get', 'sys_ui_list', '--sys-id', SYS_ID]);
    assert.deepEqual(calls.list, [['sys_ui_list', `sys_id=${SYS_ID}`], ['incident', 'number=INC0019591'], ['sys_ui_list', `sys_id=${SYS_ID}`]]);
  });

  it('refuses a stray word, a second identifier, an unsafe value or a missing table, and writes nothing', async () => {
    const { calls, run } = fixture();
    const refused = [
      [['records', 'update', 'INC0019591', 'extra', '--table', 'incident', '-f', 'state=6'], /^Unexpected argument: extra\./],
      [['records', 'update', 'INC0019591', '--table', 'incident', '--sys-id', SYS_ID, '-f', 'state=6'], /^Supply only one of/],
      [['records', 'delete', 'bad^OR1=1', '--table', 'incident', '--force'], /Unsafe identifier/],
      [['records', 'delete', '--table', 'incident', '--force'], /^Supply a positional record identifier/],
      [['records', 'show', 'incident', 'INC0019591', 'extra'], /^Unexpected argument: extra\./],
      [['records', 'get', 'incident', 'INC0019591', '--table', 'incident'], /^Unexpected argument: INC0019591\./],
      [['records', 'show', 'INC0019591'], /^Missing required argument: --table/],
    ];
    for (const [args, message] of refused) await assert.rejects(() => run(args), err => message.test(err.message), args.join(' '));
    assert.deepEqual(calls, { list: [], update: [], delete: [] });
  });
});

// ─── #796: knowledge 400 when sn_km_api is unavailable ───

describe('#796 knowledge missing sn_km_api error', () => {
  it('explains that sn_km_api is unavailable and points to kb_knowledge without fallback requests', async () => {
    const commands = captureCommands(knowledgeCmd(fn => fn));
    for (const [name, args] of [['search', { text: 'vpn', limit: 20, offset: 0 }], ['show', { id: 'KB0010001' }]]) {
      const calls = [];
      const app = {
        sdk: {
          baseURL: 'https://example.invalid',
          request: async (...reqArgs) => {
            calls.push(reqArgs);
            throw errAPI(400, JSON.stringify({
              error: { message: 'Requested URI does not represent any resource', detail: '' },
              status: 'failure',
            }));
          },
        },
        ok() {},
      };
      const cmd = commands.find(c => c.command.startsWith(`${name} `));
      await assert.rejects(
        () => cmd.handler(args, app),
        (err) => err.code === CodeAPI
          && err.status === 400
          && /Knowledge API \(sn_km_api\)/i.test(err.message)
          && /jsn records list --table kb_knowledge; .*jsn docs "<search terms>"$/.test(err.hint)
      );
      assert.equal(calls.length, 1, 'must not make a fallback table request');
    }
  });

  it('leaves unrelated HTTP 400 errors untouched', async () => {
    const commands = captureCommands(knowledgeCmd(fn => fn));
    const search = commands.find(c => c.command.startsWith('search '));
    const app = {
      sdk: {
        baseURL: 'https://example.invalid',
        request: async () => { throw errAPI(400, 'Invalid filter parameter'); },
      },
      ok() {},
    };
    await assert.rejects(
      () => search.handler({ text: 'vpn', limit: 20, offset: 0 }, app),
      (err) => err.status === 400 && /Invalid filter parameter/.test(err.message)
    );
  });
});

// ─── #797: gateway 5xx HTML sanitization and single GET retry ───

describe('#797 gateway 5xx HTML sanitization and read-only GET retry', () => {
  const HTML_500 = '<!DOCTYPE html><html><head><title>500 Internal Server Error</title></head><body><h1>500</h1><p>Gateway oops</p></body></html>';

  it('errAPI strips raw HTML pages on 5xx and tailors retry hint for reads vs mutations', () => {
    for (const status of [500, 502, 503, 504]) {
      const readErr = errAPI(status, HTML_500);
      assert.equal(readErr.code, CodeAPI);
      assert.equal(readErr.status, status);
      assert.match(readErr.message, new RegExp(`HTTP ${status}`));
      assert.doesNotMatch(readErr.message, /<html|<!doctype|<body>/i);
      assert.match(readErr.hint, /retried/i);

      const writeErr = errAPI(status, HTML_500, { mutation: true });
      assert.doesNotMatch(writeErr.message, /<html|<!doctype/i);
      assert.match(writeErr.hint, /Confirm whether the write applied before retrying/i);
    }
  });

  it('SDKClient retries read-only GET once on 500/502/503/504 and succeeds on second attempt', async (t) => {
    for (const status of [500, 502, 503, 504]) {
      const sdk = new SDKClient('https://example.invalid', {}, { timeout: 200, transientRetryDelayMs: 0 });
      sdk._setAuth = async () => {};
      let calls = 0;
      t.mock.method(globalThis, 'fetch', async () => {
        calls++;
        return calls === 1
          ? new Response(HTML_500, { status, headers: { 'Content-Type': 'text/html' } })
          : new Response(JSON.stringify({ result: [{ sys_id: SYS_ID }] }), { status: 200 });
      });
      const rows = await sdk.list('incident', { sysparm_limit: '1' });
      assert.equal(calls, 2, `GET should retry once on HTTP ${status}`);
      assert.equal(rows[0].sys_id, SYS_ID);
    }
  });

  it('SDKClient reports clean non-HTML error when both GET attempts return HTML 500', async (t) => {
    const sdk = new SDKClient('https://example.invalid', {}, { timeout: 200, transientRetryDelayMs: 0 });
    sdk._setAuth = async () => {};
    let calls = 0;
    t.mock.method(globalThis, 'fetch', async () => {
      calls++;
      return new Response(HTML_500, { status: 500, headers: { 'Content-Type': 'text/html' } });
    });
    await assert.rejects(
      () => sdk.list('incident', { sysparm_limit: '1' }),
      (err) => err.code === CodeAPI && err.status === 500 && !/<html|<!doctype/i.test(err.message)
    );
    assert.equal(calls, 2);
  });

  it('SDKClient never retries mutations or stateful GETs on 5xx', async (t) => {
    const sdk = new SDKClient('https://example.invalid', {}, { timeout: 200, transientRetryDelayMs: 0 });
    sdk._setAuth = async () => {};
    let calls = 0;
    t.mock.method(globalThis, 'fetch', async () => {
      calls++;
      return new Response(HTML_500, { status: 500 });
    });

    for (const opts of [
      { method: 'POST', body: '{}' },
      { method: 'PUT', body: '{}' },
      { method: 'PATCH', body: '{}' },
      { method: 'DELETE' },
      { method: 'GET', stateful: true },
    ]) {
      calls = 0;
      await assert.rejects(
        () => sdk.request('https://example.invalid/api/now/table/incident', opts),
        (err) => err.status === 500 && !/<html/i.test(err.message)
      );
      assert.equal(calls, 1, `must never retry ${opts.method}${opts.stateful ? ' (stateful)' : ''}`);
    }
  });

  it('SDKClient does not retry application-level JSON 500/503 responses', async (t) => {
    const sdk = new SDKClient('https://example.invalid', {}, { timeout: 200, transientRetryDelayMs: 0 });
    sdk._setAuth = async () => {};
    for (const status of [500, 503]) {
      let calls = 0;
      t.mock.method(globalThis, 'fetch', async () => {
        calls++;
        return new Response(JSON.stringify({ error: { message: 'server exception' } }), {
          status,
          headers: { 'Content-Type': 'application/json' },
        });
      });
      await assert.rejects(
        () => sdk.list('incident', { sysparm_limit: '1' }),
        (err) => err.status === status && /server exception/.test(err.message)
      );
      assert.equal(calls, 1, `application JSON ${status} should not retry`);
    }
  });

  it('codesearch reports clean non-HTML reason when GraphQL hits an HTML gateway 500', async () => {
    const app = {
      getEffectiveInstance: () => 'https://example.invalid',
      sdk: {
        request: async (url) => {
          if (url.includes('sn_codesearch_table')) return { result: [] };
          throw errAPI(500, HTML_500, { mutation: true });
        },
      },
    };
    const result = await searchGraphQL(app, { term: 'GlideRecord', table: 'sys_script' });
    assert.equal(result.status, 'partial');
    assert.match(result.coverage[0].reason, /HTTP 500/);
    assert.doesNotMatch(result.coverage[0].reason, /<html|<!doctype/i);
  });
});
