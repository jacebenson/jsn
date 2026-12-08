import { it } from 'node:test';
import assert from 'node:assert/strict';
import { authCmd, renderAuthStatus } from '../src/commands/auth.js';
import { AuthManager } from '../src/auth.js';

function fixture() {
  const instance = 'https://fixture.service-now.com';
  const auth = new AuthManager({ getUsername: () => 'limited', getEffectiveInstance: () => instance, getAuthMethod: () => 'gck' }, {
    credentialStore: {
      load: () => ({ auth_method: 'gck', access_token: 'fixture-token', cookies: 'sid=fixture-cookie', auth_source: 'gck' }),
      save: () => assert.fail('status must not save'), delete: () => assert.fail('status must not delete'),
    },
  });
  const output = [];
  const options = [];
  let requests = 0;
  let constructions = 0;
  let verifiedUser = 'limited';
  const app = {
    auth, session: { profileName: 'sandbox' },
    config: { defaultProfile: 'sandbox', profiles: { sandbox: { instance_url: instance, username: 'limited', auth_method: 'gck', read_only: true, include_counts: false } } },
    getSDKForProfile: (_instance, options) => {
      constructions++;
      assert.equal(options.username, 'limited');
      return { getCurrentUser: async options => { requests++; assert.equal(options.touchLastSeen, false); return { user_name: verifiedUser }; } };
    },
    ok: (data, opts) => { output.push(data); options.push(opts); },
  };
  const commands = [];
  const builder = { command: command => { commands.push(command); return builder; } };
  authCmd(fn => argv => fn(argv, app)).builder(builder);
  return { status: commands.find(command => command.command === 'status').handler, output, options, counts: () => ({ requests, constructions }), setUser: user => { verifiedUser = user; } };
}

it('local status hides identity and shows saved state without constructing an SDK or probing', async () => {
  const { status, output, counts } = fixture();
  await status({ local: true });
  assert.deepEqual(counts(), { requests: 0, constructions: 0 });
  assert.equal(output[0].profiles[0].username, undefined);
  assert.equal(output[0].profiles[0].active, true);
  assert.equal(output[0].profiles[0].verified, null);
  assert.match(output[0]._formatted, /PROFILE\s+AUTH\s+STATUS\s+ACCESS/);
  assert.doesNotMatch(JSON.stringify(output), /fixture\.service-now\.com|limited/);
  assert.match(output[0]._formatted, /Connection not checked \(--local\)/);
  assert.match(output[0]._formatted, /Browser\s+Saved\s+AI:Read/);
  assert.doesNotMatch(JSON.stringify(output), /fixture-token|fixture-cookie/);
});

it('status distinguishes a verified session from merely available credentials', async () => {
  const { status, output, counts } = fixture();
  await status({});
  assert.deepEqual(counts(), { requests: 1, constructions: 1 });
  assert.match(output[0]._formatted, /Browser\s+Verified\s+AI:Read/);
  assert.doesNotMatch(JSON.stringify(output), /fixture\.service-now\.com|limited/);
});

it('status identifies a different account in the session instead of marking the profile verified', async () => {
  const { status, output, setUser } = fixture();
  setUser('different-account');
  await status({});
  assert.equal(output[0].profiles[0].verified, false);
  assert.equal(output[0].profiles[0].diagnostics.probe.code, 'account_mismatch');
  assert.match(output[0]._formatted, /User mismatch/);
  assert.doesNotMatch(JSON.stringify(output), /limited|different-account|fixture\.service-now\.com/);
  assert.match(output[0]._formatted, /jsn auth login --profile sandbox/);
});

it('protection explanations use guard boolean semantics and stay bounded across many profiles in details', () => {
  const profiles = Array.from({ length: 40 }, (_, index) => ({
    name: `fixture-${index}`, read_only: index % 2 === 0, skip_confirmations: index % 2 === 1,
  }));
  const text = renderAuthStatus({ profiles }, undefined, { details: true });
  for (const label of ['AI:R / Read-only:', 'AI:W / AI:X:', 'Confirm:', 'No prompt:']) {
    assert.equal(text.split(label).length, 2, label);
  }
  const nonBoolean = renderAuthStatus({ profiles: [{ name: 'fixture', read_only: 'true', skip_confirmations: 'true' }] }, undefined, { details: true });
  assert.match(nonBoolean, /AI:eXecute\s+Confirm/);
  assert.doesNotMatch(nonBoolean, / {2}AI:R \/ Read-only:| {2}No prompt:/);
});

it('empty status gives a concrete login entry point', () => {
  assert.equal(renderAuthStatus({ profiles: [] }), 'No profiles configured.\nRun: jsn auth login <instance> --browser\n');
});

it('details explicitly reveals users and URLs in both the table and JSON fields', async () => {
  const { status, output } = fixture();
  await status({ details: true });
  assert.equal(output[0].profiles[0].username, 'limited');
  assert.equal(output[0].profiles[0].verified_as, 'limited');
  assert.equal(output[0].profiles[0].instance, 'https://fixture.service-now.com');
  assert.equal(output[0].default_instance, 'https://fixture.service-now.com');
  assert.match(output[0]._formatted, /USER\s+INSTANCE/);
  assert.match(output[0]._formatted, /limited\s+https:\/\/fixture\.service-now\.com/);
  assert.doesNotMatch(output[0]._formatted, /ACCOUNT/);
});

it('status suggests switching, renewing, and editing a profile without identity details', async () => {
  const { status, options } = fixture();
  await status({ local: true });
  assert.deepEqual(options[0].breadcrumbs.map(hint => hint.cmd), [
    'jsn auth switch <name>',
    'jsn auth refresh --profile <name>',
    'jsn auth modify --profile <name>',
  ]);
  assert.doesNotMatch(JSON.stringify(options), /fixture.service-now.com|limited/);
});
