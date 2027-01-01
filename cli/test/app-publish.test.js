// `jsn app publish`: one scoped application to the company Application Repository through
// POST /api/sn_cicd/app_repo/publish and its progress tracker. The real parser, guards and
// handler run in-process; only HTTP is replaced.

import test from 'node:test';
import assert from 'node:assert/strict';
import { isMutationCommand } from '../src/mutations.js';
import { createYamlWorkflowMock, failure, json } from './helpers/yaml-workflow-mock.js';

const APP = 'b'.repeat(32), TRACKER = 'c'.repeat(32), SCOPE = 'x_8821_probe';
const PUBLISH = '/api/sn_cicd/app_repo/publish', PROGRESS = `/api/sn_cicd/progress/${TRACKER}`;
const app = { sys_id: APP, name: 'Probe App', scope: SCOPE, version: '1.0.0' };
const profiles = read_only => ({ fixture: { instance_url: 'https://fixture.invalid', auth_method: 'basic', username: 'fixture', read_only } });
const tracker = (status, status_label, status_message = '', extra = {}) => json({ result: {
  status, status_label, status_message, status_detail: '', error: '', percent_complete: 0,
  links: { progress: { id: TRACKER, url: `https://fixture.invalid${PROGRESS}` } }, ...extra } });

async function fixture(t, { accept = tracker('0', 'Pending'), progress = tracker('2', 'Successful'), rows = [app], installed = '1.1.0', readOnly = false } = {}) {
  let sent = false;
  const state = { accept, progress, installed };
  const mock = await createYamlWorkflowMock(t, { profiles: profiles(readOnly), tables: { sys_app: rows }, route(req) {
    if (req.pathname === PUBLISH) { sent = true; return state.accept; }
    if (req.pathname === PROGRESS) return state.progress;
    // An instance that drops the filter answers with another application.
    if (req.query === 'scope=x_8821_dropped') return json({ result: [app] });
    if (sent && req.pathname === '/api/now/table/sys_app') return typeof state.installed === 'string' ? json({ result: [{ ...app, version: state.installed }] }) : state.installed;
    return undefined;
  } });
  const posts = () => mock.requests.filter(req => req.pathname === PUBLISH);
  return { ...mock, state, posts, async attempt(change, ...args) {
    Object.assign(state, { accept, progress, installed }, change);
    sent = false;
    const before = posts().length;
    const result = await mock.run(['app', 'publish', SCOPE, '--version', '1.1.0', '--yes', ...args]);
    return { ...result, sent: posts().length - before };
  } };
}

test('app publish previews, and refuses a bad target, bad input or no approval, with nothing sent', async t => {
  const duplicate = 'x_8821_twice';
  const mock = await fixture(t, { rows: [app, { ...app, sys_id: 'd'.repeat(32), scope: duplicate }, { ...app, sys_id: 'e'.repeat(32), scope: duplicate },
    { ...app, sys_id: 'f'.repeat(32), scope: 'x_8821_blank', version: '' }] });
  const plan = await mock.run(['app', 'publish', SCOPE, '--version', '1.1.0', '--dev-notes', 'First release', '--plan']);
  assert.equal(plan.exit, 0, plan.stdout + plan.stderr);
  assert.deepEqual(plan.envelope.data, { app: 'Probe App', scope: SCOPE, sys_id: APP, version: '1.1.0', instance_version: '1.0.0', dev_notes: 'First release', plan: true, written_to_instance: false });
  for (const [args, message] of [
    [['Probe App', '--yes'], /exact application sys_id or exact scope/],
    [['global', '--yes'], /exact application sys_id or exact scope/],
    [['x_8821_absent', '--yes'], /No custom application .* x_8821_absent.*Nothing was published/],
    [[duplicate, '--yes'], /More than one .* x_8821_twice.*Nothing was published/],
    [['x_8821_dropped', '--yes'], /does not match scope x_8821_dropped.*Nothing was published/],
    [['x_8821_blank', '--yes'], /has no version.*--version/],
    [[SCOPE, '--version', 'latest', '--yes'], /--version must be .*"latest"/],
    [[SCOPE, '--version', '0.9', '--plan'], /0\.9 is lower than 1\.0\.0.*refuses a downgrade.*Nothing was published/],
    [[SCOPE, '--wait', '0', '--yes'], /--wait must be a positive number/],
    [[SCOPE], /Publish "Probe App" \(x_8821_probe\) version 1\.0\.0 .*Pass --yes/],
  ]) {
    const refused = await mock.run(['app', 'publish', ...args]);
    assert.notEqual(refused.exit, 0, args.join(' '));
    assert.match(`${refused.envelope.error} ${refused.envelope.hint}`, message);
  }
  assert.deepEqual(mock.writes(), []);

  const readOnly = await fixture(t, { readOnly: true });
  assert.equal((await readOnly.run(['app', 'publish', SCOPE, '--plan'])).exit, 0);
  assert.deepEqual(readOnly.writes(), []);
  // The shared guard blocks a declared mutation on a read-only profile.
  assert.deepEqual([{}, { plan: true }].map(flags => isMutationCommand({ _: ['app', 'publish'], application: SCOPE, ...flags })), [true, false]);
});

test('app publish sends one request, follows its tracker, and reports anything short of a verified success as a failure', async t => {
  const mock = await fixture(t);
  const published = await mock.attempt({}, '--dev-notes', 'First & second');
  assert.equal(published.exit, 0, published.stdout + published.stderr);
  assert.deepEqual(Object.fromEntries(mock.posts()[0].searchParams), { sys_id: APP, version: '1.1.0', dev_notes: 'First & second' });
  const { data } = published.envelope;
  assert.deepEqual([data.published, data.version, data.previous_version, data.progress_id, data.tracker.status_label], [true, '1.1.0', '1.0.0', TRACKER, 'Successful']);
  assert.equal(data.version_changed, true);
  // The version it already has: the readback cannot tell, and the result says so.
  Object.assign(mock.state, { installed: '1.0.0' });
  const same = await mock.run(['app', 'publish', SCOPE, '--yes']);
  assert.deepEqual([same.exit, same.envelope.data.version, same.envelope.data.version_changed], [0, '1.0.0', false], same.stdout);

  // The live answer from a personal developer instance, 19 Dec 2026.
  const pdi = 'SNC apps must be registered before upload to AppRepo';
  for (const [change, code, message, args = []] of [
    [{ progress: tracker('3', 'Failed', pdi) }, 'app_publish_failed', /Failed\): SNC apps must be registered.*personal developer instance/s],
    [{ progress: tracker('4', 'Canceled') }, 'app_publish_failed', /Canceled/],
    [{ progress: tracker('1', 'Running') }, 'app_publish_unfinished', /still Running after 0\.02s.*may still.*store status c{32}/s, ['--wait', '0.02']],
    [{ progress: failure(500, 'boom') }, 'app_publish_unknown', /was started \(tracker c{32}\).*store status c{32}/s],
    [{ accept: failure(403) }, 'forbidden', /HTTP 403.*Nothing was published.*admin role or sn_cicd\.sys_ci_automation/s],
    [{ accept: json({ result: { status: '3', status_label: 'Failed', error: 'Version 1.1.0 already exists' } }, { status: 400 }) }, 'app_publish_rejected', /rejected.*Version 1\.1\.0 already exists.*Nothing was published/s],
    [{ accept: failure(403, 'Not owned by this company') }, 'forbidden', /HTTP 403.*Not owned by this company/],
    [{ accept: json({ result: { status: '3', status_label: 'Failed', status_message: pdi, error: '', links: {} } }) }, 'app_publish_rejected', /must be registered.*Nothing was published/],
    [{ accept: json({ result: { status: '3', status_label: 'Failed', error: 'Uncommitted changes' } }) }, 'app_publish_rejected', /Uncommitted changes/],
    [{ accept: failure(400, 'Requested URI does not represent any resource') }, 'app_publish_rejected', /CICD API is not available.*com\.glide\.continuousdelivery/s],
    [{ accept: failure(500, 'boom') }, 'app_publish_unknown', /may have started/],
    [{ accept: json({ result: { status: '0' } }) }, 'app_publish_unknown', /no progress tracker/],
    [{ installed: '1.0.0' }, 'app_publish_unverified', /reported success.*version 1\.0\.0, not 1\.1\.0/s],
    [{ installed: failure(403) }, 'app_publish_unverified', /reported success.*could not be read back/s],
  ]) {
    const failed = await mock.attempt(change, ...args);
    assert.equal(failed.sent, 1, `${code}: never resent`);
    assert.notEqual(failed.exit, 0, `${code}: ${failed.stdout}`);
    assert.equal(failed.envelope.ok, false);
    assert.equal(failed.envelope.code, code, failed.stdout);
    assert.match(`${failed.envelope.error} ${failed.envelope.hint}`, message);
  }
});
