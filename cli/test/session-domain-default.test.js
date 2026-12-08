// Default session domain: saved per profile, applied after browser-session
// authentication, verified by readback, and reported for methods that cannot
// switch the server-side session.

import { describe, it, before, after, beforeEach } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { captureSubcommands, findHandler, wrapHandler } from './support/command-test-helpers.js';

const SYS_ID = '0123456789abcdef0123456789abcdef';
const DOMAIN = { sys_id: SYS_ID, name: 'ACME' };

function sessionSdk({ authMethod = 'gck', readback, domains = [DOMAIN] } = {}) {
  const calls = [];
  let state = 'global-id';
  return {
    calls,
    state: () => state,
    sdk: {
      baseURL: 'https://example.service-now.com',
      authProvider: { getCredentials: async () => ({ auth_method: authMethod }) },
      async list(table, params) {
        calls.push(['list', table, params.get('sysparm_query')]);
        return domains;
      },
      async request(url, options = {}) {
        calls.push([options.method || 'GET', url.replace('https://example.service-now.com', '')]);
        if (url.endsWith('/concoursepicker/current')) {
          const value = readback ? readback(state) : state;
          return { result: { currentDomain: { value, displayValue: value } } };
        }
        if (url.endsWith('/concoursepicker/domain')) {
          state = JSON.parse(options.body).value;
          return { ok: true };
        }
        throw new Error(`unexpected request ${url}`);
      },
    },
  };
}

describe('applyDefaultSessionDomain', () => {
  it('applies the saved default and returns the verified session domain', async () => {
    const { applyDefaultSessionDomain } = await import('../src/commands/domains.js');
    const fake = sessionSdk();
    const result = await applyDefaultSessionDomain({ sdk: fake.sdk }, {
      profile: { auth_method: 'gck', session_domain: 'ACME' },
    });
    assert.strictEqual(result.status, 'applied');
    assert.strictEqual(result.domain, DOMAIN.sys_id);
    assert.strictEqual(result.session_domain.value, DOMAIN.sys_id);
    assert.deepEqual(fake.calls.filter(call => call[0] === 'PUT'), [['PUT', '/api/now/ui/concoursepicker/domain']]);
    assert.strictEqual(fake.state(), DOMAIN.sys_id);
  });

  it('does nothing for a profile without a default', async () => {
    const { applyDefaultSessionDomain } = await import('../src/commands/domains.js');
    const fake = sessionSdk();
    const result = await applyDefaultSessionDomain({ sdk: fake.sdk }, { profile: { auth_method: 'gck' } });
    assert.deepEqual(result, { status: 'none' });
    assert.strictEqual(fake.calls.length, 0);
  });

  it('reports an unsupported auth method instead of touching the session', async () => {
    const { applyDefaultSessionDomain } = await import('../src/commands/domains.js');
    const fake = sessionSdk({ authMethod: 'oauth' });
    const result = await applyDefaultSessionDomain({ sdk: fake.sdk }, {
      profile: { auth_method: 'oauth', session_domain: DOMAIN.sys_id },
    });
    assert.strictEqual(result.status, 'unsupported');
    assert.match(result.message, /only browser-session \(gck\) authentication/i);
    assert.strictEqual(fake.calls.length, 0);
  });

  it('reapplies on reauthentication and stays verifiable', async () => {
    const { applyDefaultSessionDomain } = await import('../src/commands/domains.js');
    const fake = sessionSdk();
    const profile = { auth_method: 'gck', session_domain: DOMAIN.sys_id };
    assert.strictEqual((await applyDefaultSessionDomain({ sdk: fake.sdk }, { profile })).status, 'applied');
    fake.state();
    const second = await applyDefaultSessionDomain({ sdk: fake.sdk }, { profile });
    assert.strictEqual(second.status, 'applied');
    assert.strictEqual(second.session_domain.value, DOMAIN.sys_id);
  });

  it('keeps defaults isolated between profiles', async () => {
    const { applyDefaultSessionDomain } = await import('../src/commands/domains.js');
    const other = sessionSdk({ domains: [{ sys_id: 'fedcba9876543210fedcba9876543210', name: 'TOP' }] });
    const noDefault = await applyDefaultSessionDomain({ sdk: other.sdk }, {
      profile: { auth_method: 'gck', session_domain: '' },
    });
    assert.strictEqual(noDefault.status, 'none');
    assert.strictEqual(other.calls.length, 0);

    const first = await applyDefaultSessionDomain({ sdk: other.sdk }, {
      profile: { auth_method: 'gck', session_domain: 'TOP' },
    });
    assert.strictEqual(first.domain, 'fedcba9876543210fedcba9876543210');
    assert.strictEqual(other.state(), 'fedcba9876543210fedcba9876543210');
  });

  it('fails with a clear error when the saved domain is no longer available', async () => {
    const { applyDefaultSessionDomain } = await import('../src/commands/domains.js');
    const fake = sessionSdk({ domains: [] });
    await assert.rejects(
      applyDefaultSessionDomain({ sdk: fake.sdk }, { profile: { auth_method: 'gck', session_domain: DOMAIN.sys_id } }),
      /Default session domain .* not available to this account.*domains default-clear/s
    );
    assert.strictEqual(fake.calls.filter(call => call[0] === 'PUT').length, 0);
  });

  it('fails when the switch does not read back as requested', async () => {
    const { applyDefaultSessionDomain } = await import('../src/commands/domains.js');
    const fake = sessionSdk({ readback: () => 'global-id' });
    await assert.rejects(
      applyDefaultSessionDomain({ sdk: fake.sdk }, { profile: { auth_method: 'gck', session_domain: DOMAIN.sys_id } }),
      /Default session domain .* could not be applied: .*verification failed/s
    );
  });
});

describe('Default session domain commands', () => {
  const wrap = fn => fn;
  const commands = () => {
    // Lazy: importing domains.js pulls in the command family registry.
    return import('../src/commands/domains.js').then(({ domainsCmd }) => domainsCmd(wrap));
  };

  it('declares default-current, default-set, and default-clear', async () => {
    const names = captureSubcommands(await commands()).map(entry => entry.command.split(' ')[0]);
    for (const name of ['default-current', 'default-set', 'default-clear']) assert.ok(names.includes(name), name);
  });

  it('saves the resolved sys_id and reports that gck profiles apply it', async () => {
    const fake = sessionSdk({ domains: [DOMAIN] });
    const saved = [];
    const app = {
      sdk: fake.sdk,
      config: { activeProfile: 'corp', profiles: { corp: { instance_url: 'https://example.service-now.com', auth_method: 'gck' } } },
      setSessionDomain: domain => saved.push(domain),
      ok: () => {},
    };
    await wrapHandler(findHandler(await commands(), 'default-set'))({ domain: 'ACME', app });
    assert.deepEqual(saved, [DOMAIN.sys_id]);
  });

  it('clears the default when asked', async () => {
    const fake = sessionSdk();
    const saved = [];
    const app = {
      sdk: fake.sdk,
      config: { activeProfile: 'corp', profiles: { corp: { auth_method: 'gck', session_domain: DOMAIN.sys_id } } },
      setSessionDomain: domain => saved.push(domain),
      ok: () => {},
    };
    await wrapHandler(findHandler(await commands(), 'default-clear'))({ app });
    assert.deepEqual(saved, ['']);
  });

  it('warns that a non-browser profile cannot switch the session domain', async () => {
    const fake = sessionSdk();
    const summaries = [];
    const app = {
      sdk: fake.sdk,
      config: { activeProfile: 'corp', profiles: { corp: { instance_url: 'https://example.service-now.com', auth_method: 'oauth' } } },
      setSessionDomain: () => {},
      ok: (_data, opts) => summaries.push(opts.summary),
    };
    await wrapHandler(findHandler(await commands(), 'default-set'))({ domain: 'ACME', app });
    assert.match(summaries[0], /cannot switch the server-side session domain/);
  });
});

describe('Authentication applies the default session domain', () => {
  let directory;
  let previousXdg;
  let previousCwd;

  before(() => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'jsn-session-domain-'));
    previousXdg = process.env.XDG_CONFIG_HOME;
    previousCwd = process.cwd();
    process.env.XDG_CONFIG_HOME = directory;
    process.chdir(directory);
  });
  after(() => {
    process.chdir(previousCwd);
    if (previousXdg === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = previousXdg;
    fs.rmSync(directory, { recursive: true, force: true });
  });
  beforeEach(() => { fs.rmSync(path.join(directory, 'servicenow'), { recursive: true, force: true }); });

  function loginApp({ profile, fake, onOk }) {
    const config = {
      activeProfile: 'corp', defaultProfile: 'corp', instanceURL: 'https://example.service-now.com',
      profiles: { corp: { ...profile } },
    };
    const auth = {
      loginWithGck: async () => ({ username: 'jace' }),
      migrateLegacyCredential: () => {},
    };
    return {
      config,
      auth,
      session: { instance: config.instanceURL },
      configPath: directory,
      getSDKForProfile: () => ({
        getCurrentUser: async () => ({ user_name: 'jace' }),
        listStrict: undefined,
        list: fake.sdk.list,
        request: fake.sdk.request,
        authProvider: fake.sdk.authProvider,
        baseURL: fake.sdk.baseURL,
      }),
      ok: (data, opts) => onOk(data, opts),
    };
  }

  it('applies and verifies the saved domain after a browser-session login', async () => {
    const { loginProfile } = await import('../src/commands/auth.js');
    const fake = sessionSdk();
    let okPayload;
    const app = loginApp({
      profile: { instance_url: 'https://example.service-now.com', auth_method: 'gck', username: 'jace', session_domain: 'ACME' },
      fake,
      onOk: data => { okPayload = data; },
    });
    await loginProfile({ profile: 'corp', headers: 'JSESSIONID=stub' }, app);
    assert.strictEqual(okPayload.session_domain.status, 'applied');
    assert.strictEqual(okPayload.session_domain.session_domain.value, DOMAIN.sys_id);
    assert.strictEqual(app.config.profiles.corp.session_domain, 'ACME');
  });

  it('reports that an OAuth login cannot switch the session domain', async () => {
    const { loginProfile } = await import('../src/commands/auth.js');
    const fake = sessionSdk({ authMethod: 'oauth' });
    let okPayload;
    const app = loginApp({
      profile: { instance_url: 'https://example.service-now.com', auth_method: 'oauth', username: 'jace', session_domain: 'ACME' },
      fake,
      onOk: data => { okPayload = data; },
    });
    app.auth.loginWithCode = async () => ({});
    await loginProfile({ profile: 'corp', code: 'abc' }, app);
    assert.strictEqual(okPayload.session_domain.status, 'unsupported');
    assert.strictEqual(fake.calls.filter(call => call[0] === 'PUT').length, 0);
  });

  it('reports a token refresh cannot switch the session domain', async () => {
    const { refreshProfile } = await import('../src/commands/auth.js');
    const fake = sessionSdk({ authMethod: 'oauth' });
    let okPayload;
    const app = loginApp({
      profile: { instance_url: 'https://example.service-now.com', auth_method: 'oauth', username: 'jace', session_domain: 'ACME' },
      fake,
      onOk: data => { okPayload = data; },
    });
    app.auth.getCredentialsFor = async () => ({ access_token: 'stub' });
    app.auth.refreshToken = async () => ({ expires_at: '2030-01-01T00:00:00Z' });
    await refreshProfile({ profile: 'corp' }, app);
    assert.strictEqual(okPayload.refreshed, true);
    assert.strictEqual(okPayload.session_domain.status, 'unsupported');
    assert.match(okPayload.session_domain.message, /does not switch the server-side session domain/);
  });

  it('fails the login with a clear error when the saved domain cannot be applied', async () => {
    const { loginProfile } = await import('../src/commands/auth.js');
    const fake = sessionSdk({ readback: () => 'global-id' });
    const app = loginApp({
      profile: { instance_url: 'https://example.service-now.com', auth_method: 'gck', username: 'jace', session_domain: 'ACME' },
      fake,
      onOk: () => {},
    });
    await assert.rejects(
      loginProfile({ profile: 'corp', headers: 'JSESSIONID=stub' }, app),
      /could not be applied.*credential was stored/s
    );
  });
});
