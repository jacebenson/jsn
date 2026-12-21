import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createYamlWorkflowMock, failure, json } from './helpers/yaml-workflow-mock.js';
import { isMutationCommand } from '../src/mutations.js';
import { needsMutationContext } from '../src/mutation-context.js';
import { formatCopy, formatGet, formatList, formatReset, formatSet, formatShow, formatUnset } from '../src/user-preferences.js';

const id = c => c.repeat(32);
const ABEL = id('1'), BETH = id('2');
const row = (sys_id, name, value, user = '', more = {}) => ({ sys_id, name, value, type: 'string', system: user ? 'false' : 'true', user, ...more });

// The fixture user (aaaa...) already has the mock's apps.current_app and sys_update_set rows, which jsn never writes.
async function world(t) {
  const s = { fail: null, stats: 0 };
  const mock = await createYamlWorkflowMock(t, {
    tables: {
      sys_user: [{ sys_id: ABEL, user_name: 'abel.tuter' }, { sys_id: BETH, user_name: 'beth.anglin' }],
      sys_user_preference: [row(id('a'), 'rowcount', '20', '', { type: 'integer' }), row(id('b'), 'rowcount', '50', ABEL, { type: 'integer' }),
        row(id('e'), 'tabbed.forms', 'true', ABEL), row(id('c'), 'table.wrap', 'false', '', { type: 'boolean' }), row(id('d'), 'table.wrap', 'true', ABEL, { type: 'boolean' }),
        row(id('f'), 'updateSetForScopeglobal', id('9'), ABEL), row(id('7'), 'tabbed.forms', 'true', BETH),
        row(id('6'), 'dup.default', 'x'), row(id('8'), 'dup.default', 'y', '', { system: 'false' })],
    },
    route: req => {
      if (req.pathname === '/api/now/stats/sys_user_preference') { s.stats++; return json({ result: { stats: { count: '1' } } }); }
      if (s.fail && req.method === s.fail.method && req.pathname.startsWith('/api/now/table/sys_user_preference') && (!s.fail.id || req.pathname.endsWith(s.fail.id)) && (!s.fail.query || s.fail.query.test(req.query))) return s.fail.response;
      return undefined;
    },
  });
  const run = (...args) => mock.run(['userprefs', ...args]);
  const prefs = () => mock.table('sys_user_preference');
  const writes = () => mock.writes().filter(req => req.pathname.startsWith('/api/now/table/sys_user_preference'));
  return { s, mock, run, prefs, writes };
}

test('userprefs list, show and get read a user\'s rows and the default, and refuse bad input before any request', async t => {
  const { s, mock, run } = await world(t);
  const list = await run('list', 'abel.tuter');
  assert.equal(list.exit, 0, list.stdout + list.stderr);
  assert.deepEqual(list.data.preferences.map(p => [p.name, p.value, p.default]), [['rowcount', '50', '20'], ['tabbed.forms', 'true', null], ['table.wrap', 'true', 'false'], ['updateSetForScopeglobal', id('9'), null]]);
  assert.match(formatList(list.data), /^rowcount\s+50 {2}\(default 20\)\ntabbed\.forms\s+true\ntable\.wrap\s+true {2}\(default false\)/);

  const show = await run('show', 'dup.default');
  assert.deepEqual([show.data.defaults.map(d => [d.value, d.system]), show.data.users, show.data.warning], [[['x', true], ['y', false]], [], '2 defaults; the platform reads only one and the docs say to keep one']);
  assert.match(formatShow(show.data), /^Default: x \(string\) \[6{32}\]; y \(string, System=false\) \[8{32}\]\nWarning: 2 defaults/);
  assert.deepEqual((await run('show', 'tabbed.forms')).data.users.map(p => [p.user, p.value]), [[ABEL, 'true'], [BETH, 'true']]);

  const own = await run('get', 'rowcount', '--user', 'abel.tuter'), fallback = await run('get', 'rowcount', '--user', BETH), none = await run('get', 'no.such', '--user', 'beth.anglin');
  assert.deepEqual([own.data.source, own.data.value, fallback.data.source, fallback.data.value, none.data.source, none.data.value], ['user', '50', 'default', '20', 'none', null]);
  assert.equal(formatGet(fallback.data), 'rowcount = 20 for beth.anglin, from the default; beth.anglin has no row of their own.');
  const twice = await run('get', 'dup.default', '--user', 'beth.anglin');
  assert.deepEqual([twice.exit !== 0, twice.envelope.code], [true, 'ambiguous']);

  // Bad names and limits send nothing; an unknown user is refused on its lookup alone.
  const before = mock.requests.length;
  for (const args of [['show', 'rowcount^ORname=x'], ['show', ' '], ['get', 'rowcount', '--user', 'abel^active=true'], ['list', 'abel.tuter', '--limit', '0'], ['list', 'abel.tuter', '--name', 'a,b']]) {
    const out = await run(...args);
    assert.equal(out.envelope?.code, 'usage_error', args.join(' ') + out.stdout + out.stderr);
  }
  assert.equal(mock.requests.length, before);
  const unknown = await run('list', 'nobody');
  assert.equal(unknown.envelope.code, 'not_found');
  assert.ok(mock.requests.slice(before).filter(req => req.pathname.startsWith('/api/')).every(req => req.pathname === '/api/now/table/sys_user'));

  // Another user's row, or a row with no sys_id, is a malformed reply, never an empty or partial success.
  s.fail = { method: 'GET', query: new RegExp(`^user=${BETH}`), response: json({ result: [row(id('b'), 'rowcount', '50', ABEL)] }) };
  const stray = await run('list', 'beth.anglin');
  s.fail = null;
  mock.add('sys_user_preference', { name: 'broken', value: '1', user: BETH });
  const broken = await run('list', 'beth.anglin');
  for (const out of [stray, broken]) assert.deepEqual([out.exit !== 0, /Malformed sys_user_preference response/.test(out.envelope.error)], [true, true]);
  assert.equal(s.stats, 0);
});

test('userprefs set, set-default and unset preview, write only with --yes, read back, and refuse before writing', async t => {
  const { s, run, prefs, writes } = await world(t);

  const preview = await run('set', 'rowcount', '30', '--user', 'beth.anglin');
  // The registry is complete once the CLI is built; only set-default needs an intended scope and update set.
  for (const [path, mutates, context] of [[['set'], true, false], [['set-default'], true, true], [['unset'], true, false], [['copy'], true, false], [['reset'], true, false], [['get'], false, false]]) {
    assert.equal(isMutationCommand({ _: ['userprefs', ...path] }), mutates, path[0]);
    assert.equal(needsMutationContext({ _: ['userprefs', ...path] }), context, path[0]);
  }
  assert.deepEqual([preview.exit, preview.data.action, preview.data.after, preview.data.write], [0, 'create', { value: '30', type: 'integer' }, { name: 'rowcount', value: '30', type: 'integer', system: 'false', user: BETH }]);
  assert.equal(preview.data.rerun, 'jsn userprefs set rowcount 30 --user beth.anglin --type integer --yes --profile fixture');
  assert.match(formatSet(preview.data), /^Preview: would create rowcount for beth\.anglin: 30 \(integer\)\. Nothing was changed\.\nThe default stays 20\.\nA user who is signed in keeps/);
  assert.equal(writes().length, 0);

  const made = await run('set', 'rowcount', '30', '--user', 'beth.anglin', '--yes');
  assert.deepEqual([made.exit, made.data.verified, writes().map(req => [req.method, req.json()])], [0, true, [['POST', { name: 'rowcount', value: '30', type: 'integer', system: 'false', user: BETH }]]]);
  const changed = await run('set', 'rowcount', '40', '--user', 'abel.tuter', '--yes');
  assert.deepEqual([changed.data.action, changed.data.before.value, writes().at(-1).method, writes().at(-1).pathname.endsWith(id('b')), writes().at(-1).json()], ['update', '50', 'PATCH', true, { value: '40' }]);
  const same = await run('set', 'rowcount', '40', '--user', 'abel.tuter', '--yes');
  assert.deepEqual([same.exit, same.data.action, same.data.writes_performed, writes().length], [0, 'none', false, 2]);

  // A value that does not fit the type and a managed key write nothing.
  for (const [args, why] of [[['set', 'rowcount', 'lots', '--user', 'abel.tuter', '--yes'], /whole number/], [['set', 'table.wrap', 'yes', '--user', 'beth.anglin', '--yes'], /true or false/],
    [['set', 'updateSetForScopeglobal', id('3'), '--user', 'abel.tuter', '--yes'], /managed by the platform/], [['unset', 'apps.current_app', '--user', 'fixture', '--yes'], /managed by the platform/]]) {
    const out = await run(...args);
    assert.notEqual(out.exit, 0, args.join(' '));
    assert.match(out.stdout + out.stderr, why);
  }
  assert.equal(writes().length, 2);

  // A default is a customization: it needs the capture context, and its preview counts the users it does not reach.
  const bare = await run('set-default', 'rowcount', '25');
  assert.match(bare.envelope.error, /require intended scope and update set/);
  const def = await run('set-default', 'rowcount', '25', '--expect-scope', 'global', '--expect-update-set', 'Fixture Set');
  assert.deepEqual([def.exit, def.data.action, def.data.users_with_own_row, def.data.update_set?.name, s.stats], [0, 'update', 1, 'Fixture Set', 1]);
  assert.equal(def.data.rerun, "jsn userprefs set-default rowcount 25 --expect-scope global --expect-update-set 'Fixture Set' --yes --profile fixture");
  // A preview that changes only the type keeps --type in its rerun, so the confirmed run writes it.
  assert.equal((await run('set', 'table.wrap', 'true', '--user', 'abel.tuter', '--type', 'string')).data.rerun, 'jsn userprefs set table.wrap true --user abel.tuter --type string --yes --profile fixture');
  assert.match(formatSet(def.data), /every user without a row of their own; 1 user\(s\) have one and keep it\. A default is captured in update set Fixture Set\./);
  const fresh = await run('set-default', 'jsn.test', 'on', '--expect-scope', 'global', '--expect-update-set', 'Fixture Set', '--yes');
  assert.deepEqual([fresh.data.verified, writes().at(-1).json()], [true, { name: 'jsn.test', value: 'on', type: 'string', system: 'true' }]);

  // A write the instance changes on the way in is reported, not called success.
  s.fail = { method: 'GET', query: /^sys_id=/, response: json({ result: [row(prefs().at(-1).sys_id, 'jsn.test', 'off')] }) };
  const drift = await run('set-default', 'jsn.test', 'on2', '--expect-scope', 'global', '--expect-update-set', 'Fixture Set', '--yes');
  s.fail = null;
  assert.deepEqual([drift.exit, drift.data.verified, drift.data.row.value], [1, false, 'off']);

  const unset = await run('unset', 'table.wrap', '--user', 'abel.tuter');
  assert.match(formatUnset(unset.data), /^Preview: would delete abel\.tuter's table\.wrap \(true\) \[d{32}\]; they would then get the default, false\./);
  const gone = await run('unset', 'table.wrap', '--user', 'abel.tuter', '--yes');
  assert.deepEqual([gone.data.verified, writes().at(-1).method, prefs().some(p => p.sys_id === id('d'))], [true, 'DELETE', false]);
  const again = await run('unset', 'table.wrap', '--user', 'abel.tuter', '--yes');
  assert.deepEqual([again.exit, again.data.action, writes().at(-1).method], [0, 'none', 'DELETE']);
});

test('userprefs copy and reset skip managed keys, need the preview\'s count to delete, and report partial failures', async t => {
  const { s, run, prefs, writes } = await world(t);
  const preview = await run('copy', '--from', 'abel.tuter', '--to', 'beth.anglin');
  assert.deepEqual(preview.data.copy.map(p => [p.name, p.action]), [['rowcount', 'create'], ['table.wrap', 'create']]);
  assert.deepEqual(preview.data.skipped, [{ name: 'tabbed.forms', reason: 'already the same' }, { name: 'updateSetForScopeglobal', reason: 'managed by the platform' }]);
  assert.match(formatCopy(preview.data), /Skipped:\n {2}already the same: tabbed\.forms\n {2}managed by the platform: updateSetForScopeglobal/);
  assert.equal(writes().length, 0);
  const copied = await run('copy', '--from', 'abel.tuter', '--to', 'beth.anglin', '--name', 'row', '--yes');
  assert.deepEqual([copied.data.verified, writes().map(req => req.json())], [true, [{ name: 'rowcount', value: '50', type: 'integer', system: 'false', user: BETH }]]);
  const self = await run('copy', '--from', 'abel.tuter', '--to', ABEL, '--yes');
  assert.match(self.envelope.error, /same user/);

  const resetPreview = await run('reset', 'abel.tuter');
  assert.deepEqual([resetPreview.data.remove.map(p => p.name), resetPreview.data.kept, resetPreview.data.rerun], [['rowcount', 'tabbed.forms', 'table.wrap'], ['updateSetForScopeglobal'], 'jsn userprefs reset abel.tuter --expect-count 3 --yes --profile fixture']);
  assert.match(formatReset(resetPreview.data), /Kept, managed by the platform: updateSetForScopeglobal/);
  for (const args of [['reset', 'abel.tuter', '--yes'], ['reset', 'abel.tuter', '--expect-count', '2', '--yes']]) {
    const out = await run(...args);
    assert.equal(out.envelope.code, 'usage_error', args.join(' '));
  }
  assert.equal(writes().length, 1);

  // One delete refused: the others go, the refusal is listed, and the run exits nonzero.
  s.fail = { method: 'DELETE', id: id('e'), response: failure(403, 'ACL denied') };
  const partial = await run('reset', 'abel.tuter', '--expect-count', '3', '--yes');
  assert.deepEqual([partial.exit, partial.data.verified, partial.data.failed.map(f => f.name), partial.data.remaining], [1, false, ['tabbed.forms'], [id('e')]]);
  assert.deepEqual(prefs().filter(p => p.user === ABEL).map(p => p.name).sort(), ['tabbed.forms', 'updateSetForScopeglobal']);
});
