import { describe, it } from 'node:test';
import assert from 'node:assert';

describe('API error rendering', () => {
  it('uses the existing envelope path for JSON, quiet, and argv JSON with an app', async () => {
    const { AppError, CodeAPI, renderAppError } = await import('../src/errors.js');
    const error = new AppError(CodeAPI, 'provider refused', 'inspect before retrying');
    for (const options of [
      { app: { output: { effectiveFormat: () => 'json' } } },
      { app: { output: { effectiveFormat: () => 'quiet' } } },
      { app: {}, argv: { format: 'json' } },
    ]) {
      assert.deepStrictEqual(renderAppError(error, options), {
        stream: 'stdout', text: null, exitCode: 1, appErr: true,
      });
    }
  });

  it('preserves exact human text, exit code, and fallback behavior', async () => {
    const { AppError, CodeAPI, renderAppError } = await import('../src/errors.js');
    const error = new AppError(CodeAPI, 'provider refused', 'inspect before retrying');
    const expected = { stream: 'stderr', text: 'Error: provider refused\n\nHint: inspect before retrying\n', exitCode: 1 };
    assert.deepStrictEqual(renderAppError(error, { app: { output: { effectiveFormat: () => 'styled' } }, argv: { format: 'json' } }), expected);
    assert.deepStrictEqual(renderAppError(error, { argv: { format: 'json' } }), expected);
    assert.deepStrictEqual(renderAppError(error), expected);
    assert.deepStrictEqual(renderAppError(new Error('provider refused'), { app: { output: { effectiveFormat: () => 'json' } } }),
      { stream: 'stderr', text: 'Error: provider refused\n', exitCode: 1 });
  });
});

describe('codes with no branch of their own', () => {
  const cases = async () => {
    const { AppError, errAmbiguous, errNetwork, errRateLimit, errTimeout } = await import('../src/errors.js');
    return [
      new AppError('store_not_installed', 'That app is not installed.', 'Install it first.'),
      errAmbiguous('views', ['a', 'b']), errNetwork(new Error('reset')), errRateLimit(30), errTimeout(30000),
      Object.assign(new Error('Malformed table response for incident'), { code: 'malformed_response' }),
    ];
  };

  it('render through the JSON envelope in JSON and quiet mode, exit 1', async () => {
    const { renderAppError } = await import('../src/errors.js');
    for (const error of await cases()) {
      for (const format of ['json', 'quiet']) {
        assert.deepStrictEqual(renderAppError(error, { app: { output: { effectiveFormat: () => format } } }),
          { stream: 'stdout', text: null, exitCode: 1, appErr: true }, `${error.code} ${format}`);
      }
    }
  });

  it('print their hint on stderr in human formats, and no hint line without one', async () => {
    const { renderAppError } = await import('../src/errors.js');
    for (const error of await cases()) {
      for (const format of ['styled', 'markdown', 'csv', 'tsv']) {
        assert.deepStrictEqual(renderAppError(error, { app: { output: { effectiveFormat: () => format } } }),
          { stream: 'stderr', text: `Error: ${error.message}\n${error.hint ? `\nHint: ${error.hint}\n` : ''}`, exitCode: 1 }, `${error.code} ${format}`);
      }
    }
  });

  it('leave a numeric code, which is no jsn code, on stderr', async () => {
    const { renderAppError } = await import('../src/errors.js');
    const error = new DOMException('timed out', 'TimeoutError');
    assert.strictEqual(error.code, 23);
    assert.deepStrictEqual(renderAppError(error, { app: { output: { effectiveFormat: () => 'json' } } }),
      { stream: 'stderr', text: 'Error: timed out\n', exitCode: 1 });
  });

  it('leave system_error on stderr at exit 3 in JSON mode', async () => {
    const { renderAppError } = await import('../src/errors.js');
    assert.deepStrictEqual(renderAppError({ code: 'system_error', message: 'boom', hint: 'h' }, { app: { output: { effectiveFormat: () => 'json' } } }),
      { stream: 'stderr', text: 'Error (system): boom\n', exitCode: 3 });
  });
});

describe('AppError', () => {
  it('creates structured errors with all properties', async () => {
    const { AppError, CodeUsage } = await import('../src/errors.js');
    const e = new AppError(CodeUsage, 'test message', 'test hint', 400);
    assert.strictEqual(e.name, 'AppError');
    assert.strictEqual(e.code, 'usage_error');
    assert.strictEqual(e.message, 'test message');
    assert.strictEqual(e.hint, 'test hint');
    assert.strictEqual(e.status, 400);
    assert.strictEqual(e.cause, null);
  });

  it('formats toString with and without a hint', async () => {
    const { AppError, CodeUsage } = await import('../src/errors.js');
    assert.ok(new AppError(CodeUsage, 'test', 'hint').toString().includes('hint'));
    assert.strictEqual(new AppError(CodeUsage, 'test').toString(), 'usage_error: test');
  });
});

describe('errUsage', () => {
  it('creates usage error, with or without a hint', async () => {
    const { errUsage, errUsageHint } = await import('../src/errors.js');
    const e = errUsage('invalid option');
    assert.strictEqual(e.code, 'usage_error');
    assert.strictEqual(e.message, 'invalid option');
    const hinted = errUsageHint('invalid', 'try this instead');
    assert.strictEqual(hinted.code, 'usage_error');
    assert.strictEqual(hinted.hint, 'try this instead');
  });
});

describe('errNotFound and errAuth', () => {
  it('create a not found error with a hint and an auth error with the login hint', async () => {
    const { errNotFound, errAuth } = await import('../src/errors.js');
    const e = errNotFound('incident', 'INC001');
    assert.strictEqual(e.code, 'not_found');
    assert.ok(e.message.includes('INC001'));
    assert.ok(e.hint);
    const auth = errAuth('no token');
    assert.strictEqual(auth.code, 'auth_error');
    assert.strictEqual(auth.hint, 'Run: jsn auth login');
  });
});

describe('errAPI', () => {
  it('creates API errors with a 5xx and a 4xx hint', async () => {
    const { errAPI } = await import('../src/errors.js');
    const e = errAPI(503, 'Service Unavailable');
    assert.strictEqual(e.code, 'api_error');
    assert.strictEqual(e.status, 503);
    assert.ok(e.hint.includes('issues'));
    assert.strictEqual(errAPI(400, 'Bad Request').hint.includes('API documentation'), true);
  });
});

describe('errNetwork and errForbidden', () => {
  it('create a network error keeping its cause, class a failed probe by that cause, and create a forbidden error with status 403', async () => {
    const { errNetwork, errForbidden, proxyHint } = await import('../src/errors.js');
    const cause = new Error('ECONNREFUSED');
    const e = errNetwork(cause);
    assert.strictEqual(e.code, 'network_error');
    assert.strictEqual(e.cause, cause);
    assert.strictEqual(errForbidden('access denied').status, 403);

    // A failed sign-in probe is classed by its cause, and the no-proxy advice stays with callers that ask for it.
    const { classifyProbeError } = await import('../src/auth/credential-state.js');
    const failed = cause => new TypeError('fetch failed', { cause });
    const coded = code => Object.assign(new Error('synthetic'), { code });
    for (const code of ['ENOTFOUND', 'DEPTH_ZERO_SELF_SIGNED_CERT', 'UND_ERR_SOCKET']) assert.strictEqual(classifyProbeError(failed(coded(code)), 'gck'), 'network', code);
    assert.strictEqual(classifyProbeError(new DOMException('synthetic', 'TimeoutError'), 'gck'), 'network');
    assert.strictEqual(classifyProbeError(failed(new Error('unexpected redirect')), 'gck'), 'unknown');
    assert.strictEqual(proxyHint({}), '');
    assert.match(proxyHint({}, { advise: true }), /set HTTPS_PROXY .* NODE_USE_ENV_PROXY=1/);
    assert.strictEqual(proxyHint({ HTTPS_PROXY: 'http://proxy.invalid', NODE_USE_ENV_PROXY: '1' }, { advise: true }), '');
  });
});

describe('errAPI 403', () => {
  it('surfaces the platform reason instead of asserting one cause', async () => {
    const { errAPI } = await import('../src/errors.js');
    const e = errAPI(403, JSON.stringify({ error: { message: 'Access denied', detail: 'ACL Restricted' } }));
    assert.strictEqual(e.status, 403);
    assert.match(e.message, /Access forbidden \(HTTP 403\): Access denied: ACL Restricted/);
    assert.match(e.hint, /cross-scope/);
  });

  it('does not repeat an identical message and detail', async () => {
    const { errAPI } = await import('../src/errors.js');
    const e = errAPI(403, JSON.stringify({ error: { message: 'ACL Restricted', detail: 'ACL Restricted' } }));
    assert.match(e.message, /^Access forbidden \(HTTP 403\): ACL Restricted$/);
  });

  it('keeps the generic wording and never echoes a non-JSON body', async () => {
    const { errAPI } = await import('../src/errors.js');
    const e = errAPI(403, '<html><body>Login required: user=jdoe password=hunter2</body></html>');
    assert.strictEqual(e.message, 'Access forbidden (HTTP 403).');
    assert.strictEqual(e.hint, 'This is an authorization/ACL/role problem, not a login problem. Check access to this endpoint.');
    assert.doesNotMatch(`${e.message} ${e.hint}`, /hunter2|<html>/);
  });

  it('bounds a pathological detail', async () => {
    const { errAPI } = await import('../src/errors.js');
    const e = errAPI(403, JSON.stringify({ error: { message: 'Access denied', detail: 'x'.repeat(5000) } }));
    assert.ok(e.message.length < 400, `message was ${e.message.length} chars`);
  });

  it('redacts credentials a structured 403 body echoes back', async () => {
    const { errAPI, renderAppError } = await import('../src/errors.js');
    const secrets = ['fixture-access-secret', 'fixture-cookie-secret', 'fixture-gck-secret'];
    const e = errAPI(403, JSON.stringify({ error: {
      message: 'Access denied',
      detail: `authorization: Bearer ${secrets[0]}; cookie: JSESSIONID=${secrets[1]}; access_token=${secrets[2]}`,
    } }));
    const text = renderAppError(e).text;
    const json = JSON.stringify({ ok: false, error: e.message, code: e.code, hint: e.hint });
    for (const secret of secrets) {
      assert.ok(!e.message.includes(secret), `message leaked ${secret}`);
      assert.ok(!text.includes(secret), `rendered text leaked ${secret}`);
      assert.ok(!json.includes(secret), `JSON envelope leaked ${secret}`);
    }
    // The diagnostic value survives: the reason and the credential keys remain.
    assert.match(e.message, /Access denied/);
    assert.match(e.message, /authorization: \[redacted\]/);
  });

  it('redacts quoted credential keys and their whole quoted value', async () => {
    const { errAPI } = await import('../src/errors.js');
    const secrets = ['fixture-oauth-secret', 'fixture-token-secret'];
    const e = errAPI(403, JSON.stringify({ error: {
      message: 'Access denied',
      detail: `"password": "${secrets[0]}", 'token'='${secrets[1]}'`,
    } }));
    for (const secret of secrets) assert.ok(!e.message.includes(secret), `message leaked ${secret}`);
    // The key keeps its quotes and the value is replaced whole.
    assert.match(e.message, /"password": \[redacted\]/);
    assert.match(e.message, /'token'=\[redacted\]/);
    assert.match(e.message, /Access denied/);
  });

  it('redacts every cookie in a header and keeps the following reason', async () => {
    const { errAPI, renderAppError } = await import('../src/errors.js');
    const secrets = ['fixture-cookie-secret', 'fixture-other-secret'];
    const e = errAPI(403, JSON.stringify({ error: {
      message: 'Access denied',
      detail: `cookie: JSESSIONID=${secrets[0]} other=${secrets[1]}; third=x ACL Restricted`,
    } }));
    const text = renderAppError(e).text;
    for (const secret of secrets) {
      assert.ok(!e.message.includes(secret), `message leaked ${secret}`);
      assert.ok(!text.includes(secret), `rendered text leaked ${secret}`);
    }
    assert.match(e.message, /cookie: \[redacted\]/);
    assert.match(e.message, /ACL Restricted/, 'the platform reason must survive cookie redaction');
  });

  it('still adds the elevation boundary for a refused authoring write', async () => {
    const { errAPI } = await import('../src/errors.js');
    const e = errAPI(403, JSON.stringify({ error: { message: 'Access denied', detail: 'ACL Restricted' } }),
      { mutation: true, authMethod: 'basic' });
    assert.match(e.hint, /Role elevation/);
  });
});

describe('errRateLimit', () => {
  it('creates rate limit error', async () => {
    const { errRateLimit } = await import('../src/errors.js');
    const e = errRateLimit(30);
    assert.strictEqual(e.code, 'rate_limited');
    assert.ok(e.message.includes('30'));
  });
});

describe('errAmbiguous', () => {
  it('creates ambiguous error', async () => {
    const { errAmbiguous } = await import('../src/errors.js');
    const e = errAmbiguous('flow', ['flow1', 'flow2']);
    assert.strictEqual(e.code, 'ambiguous');
    assert.ok(e.hint.includes('flow1'));
  });
});

describe('asError', () => {
  it('wraps a plain Error, passes an AppError through and returns null for null', async () => {
    const { asError, AppError, CodeUsage } = await import('../src/errors.js');
    const result = asError(new Error('something broke'));
    assert.ok(result instanceof AppError);
    assert.strictEqual(result.code, 'unknown');
    const original = new AppError(CodeUsage, 'test');
    assert.strictEqual(asError(original), original);
    assert.strictEqual(asError(null), null);
  });
});

describe('isErrorCode', () => {
  it('checks error code', async () => {
    const { isErrorCode, AppError, CodeAuth } = await import('../src/errors.js');
    const e = new AppError(CodeAuth, 'test');
    assert.strictEqual(isErrorCode(e, 'auth_error'), true);
    assert.strictEqual(isErrorCode(e, 'usage_error'), false);
  });
});
