import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createYamlWorkflowMock, failure, html } from './helpers/yaml-workflow-mock.js';
import { isMutationCommand } from '../src/mutations.js';
import { formatCreate, formatLifecycle } from '../src/knowledge-lifecycle.js';

const id = c => c.repeat(32);
const KB = id('1'), OTHER_KB = id('2'), ROOT = id('3'), EMAIL = id('4'), STRAY = id('5');
const DRAFT = id('a'), PUBLISHED = id('b'), OLD = id('c'), NEW = id('d'), REPLACEMENT = id('e');
const article = (sys_id, number, workflow_state, version, latest, more = {}) => ({ sys_id, number, short_description: `Article ${number}`, workflow_state, version, latest, kb_knowledge_base: { value: KB, display_value: 'IT' }, sys_class_name: 'kb_knowledge', sys_created_on: '2026-12-01 00:00:00', ...more });
const snap = (row, state = row.workflow_state, more = {}) => ({ sys_id: row.sys_id, number: row.number, version: row.version, state, latest: row.latest === 'true', ...more });

async function world(t) {
  const scripts = [];
  const s = { reply: null, fail: {}, inserts: 0 };
  const mock = await createYamlWorkflowMock(t, {
    tables: {
      kb_knowledge_base: [{ sys_id: KB, title: 'IT', active: 'true', kb_version: '3', article_validity: '' },
        { sys_id: OTHER_KB, title: 'HR', active: 'true', kb_version: '3', article_validity: '365' }, { sys_id: id('6'), title: 'Old', active: 'false', kb_version: '3', article_validity: '' }],
      kb_category: [{ sys_id: ROOT, label: 'IT', full_category: 'IT', parent_table: 'kb_knowledge_base', parent_id: KB, active: 'true' },
        { sys_id: EMAIL, label: 'Email', full_category: 'IT / Email', parent_table: 'kb_category', parent_id: ROOT, active: 'true' },
        { sys_id: id('7'), label: 'Old', full_category: 'Old', parent_table: 'kb_knowledge_base', parent_id: KB, active: 'false' },
        { sys_id: STRAY, label: 'Email', full_category: 'Email', parent_table: 'kb_knowledge_base', parent_id: OTHER_KB, active: 'true' }],
      kb_knowledge: [article(DRAFT, 'KB0010001', 'draft', '0.01', 'true'), article(OLD, 'KB0010002', 'outdated', '1.0', 'false', { sys_created_on: '2026-11-01 00:00:00' }),
        article(PUBLISHED, 'KB0010002', 'published', '2.0', 'true'), article(REPLACEMENT, 'KB0010003', 'published', '1.0', 'true')],
    },
    route: req => {
      const table = req.pathname.split('/').pop();
      if (s.fail[table] && req.method === s.fail[table].method) return s.fail[table].response;
      if (req.method === 'POST' && table === 'kb_knowledge') {
        const row = { ...req.json(), sys_id: s.inserts++ ? id('9') : NEW, number: 'KB0010009', workflow_state: 'draft', version: '0.01', valid_to: '2100-01-01', ...s.insert };
        mock.add('kb_knowledge', row);
        return { status: 201, body: JSON.stringify({ result: { sys_id: row.sys_id, number: row.number } }), headers: { 'content-type': 'application/json' } };
      }
      if (req.pathname !== '/sys.scripts.do') return undefined;
      if (req.method === 'GET') return html('<input name="sysparm_ck" type="hidden" value="t">');
      const form = new URLSearchParams(req.bodyText);
      scripts.push({ script: form.get('script'), rollback: form.get('record_for_rollback') === 'on' });
      const out = typeof s.reply === 'function' ? s.reply(form.get('script')) : s.reply;
      return html(`<PRE>*** Script: ${typeof out === 'string' ? out : `JSN_KB_LIFECYCLE:${JSON.stringify(out)}`}</PRE>`);
    },
  });
  const run = (...args) => mock.run(['knowledge', ...args]);
  return { s, mock, scripts, run, rows: () => mock.requests.filter(req => req.pathname === '/api/now/table/kb_knowledge' && req.method === 'POST') };
}

test('knowledge create previews a draft, inserts it only with --yes, reads it back, and refuses bad input before any request', async t => {
  const { s, mock, run, rows } = await world(t);
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'jsn-kb-create-'));
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
  const dir = path.join(scratch, 'with spaces');
  fs.mkdirSync(dir);
  const body = path.join(dir, 'body.html'), empty = path.join(dir, 'empty.html');
  fs.writeFileSync(body, '<p>Reset it.</p>');
  fs.writeFileSync(empty, '  \n');

  const preview = await run('create', '--kb', 'IT', '--category', 'IT / Email', '--title', 'Reset mail', '--text-file', body);
  assert.equal(preview.exit, 0, preview.stdout + preview.stderr);
  assert.deepEqual([preview.data.dry_run, preview.data.category.sys_id, preview.data.write], [true, EMAIL, { kb_knowledge_base: KB, short_description: 'Reset mail', kb_category: EMAIL, text: '<p>Reset it.</p>' }]);
  assert.equal(preview.data.rerun, `jsn knowledge create --kb ${KB} --title 'Reset mail' --category ${EMAIL} --text-file '${body}' --yes --profile fixture`);
  assert.match(formatCreate(preview.data), /would create a draft article "Reset mail" in IT \/ IT \/ Email with 16 characters of HTML[\s\S]*Valid to \(2100-01-01, as the base's Article validity is blank\)/);
  assert.equal(rows().length, 0);

  // A category name found in two bases is the one under --kb; the walk follows parent_id by raw sys_id.
  const made = await run('create', '--kb', KB, '--category', 'Email', '--title', 'Reset mail', '--text-file', body, '--yes');
  assert.equal(made.exit, 0, made.stdout + made.stderr);
  assert.deepEqual(rows().map(req => req.json()), [{ kb_knowledge_base: KB, short_description: 'Reset mail', kb_category: EMAIL, text: '<p>Reset it.</p>' }]);
  assert.deepEqual([made.data.verified, made.data.article.number, made.data.article.state, made.data.article.valid_to], [true, 'KB0010009', 'draft', '2100-01-01']);
  assert.match(formatCreate(made.data), /^Created KB0010009 "Reset mail" \[d{32}\] in IT \/ IT \/ Email: draft, version 0\.01, valid to 2100-01-01\.$/);

  // Rejected input sends nothing at all; a category of another base or a missing base sends only reads.
  const before = mock.requests.length;
  for (const [args, why] of [[['--kb', 'IT^active=false', '--title', 'x'], /--kb must be/], [['--kb', 'IT', '--title', ' '], /--title is required/],
    [['--kb', 'IT', '--title', 'x', '--text-file', path.join(dir, 'missing.html')], /Cannot read --text-file/], [['--kb', 'IT', '--title', 'x', '--text-file', empty], /is empty/]]) {
    const out = await run('create', ...args, '--yes');
    assert.notEqual(out.exit, 0, args.join(' '));
    assert.match(out.stdout + out.stderr, why);
  }
  assert.equal(mock.requests.length, before);
  for (const [args, why] of [[['--kb', 'HR', '--category', 'IT / Email'], /No active category IT \/ Email is in HR/], [['--kb', 'IT', '--category', id('7')], /No active category 7{32} is in IT/], [['--kb', 'Nope'], /not found/], [['--kb', 'Old'], /inactive/]]) {
    const out = await run('create', ...args, '--title', 'x', '--yes');
    assert.notEqual(out.exit, 0, args.join(' '));
    assert.match(out.stdout + out.stderr, why);
  }
  assert.equal(rows().length, 1);

  // The instance's refusal, and a row that does not read back as sent, are never reported as success.
  s.fail.kb_knowledge = { method: 'POST', response: failure(403, 'You do not have permission to contribute to this knowledge base.') };
  const refused = await run('create', '--kb', 'IT', '--title', 'x', '--yes');
  assert.notEqual(refused.exit, 0);
  assert.match(refused.stdout, /refused the article: .*permission to contribute[\s\S]*usercriteria check <user> --kb 1{32}/);
  delete s.fail.kb_knowledge;
  s.insert = { workflow_state: 'published' };
  const odd = await run('create', '--kb', 'IT', '--title', 'x', '--yes');
  assert.deepEqual([odd.exit, odd.data.verified, odd.data.mismatches], [1, false, ['state (published)']]);
});

test('knowledge lifecycle verbs check first, act only with --yes, report the state the platform left, and refuse with the reason', async t => {
  const { s, mock, scripts, run } = await world(t);
  const sends = () => mock.writes().filter(req => req.pathname !== '/sys.scripts.do').length;
  const draft = mock.table('kb_knowledge').find(r => r.sys_id === DRAFT), published = mock.table('kb_knowledge').find(r => r.sys_id === PUBLISHED);

  // Preview: only the platform's check runs, with no rollback context, and the base's flow is named.
  s.reply = { found: true, user: 'admin', before: snap(draft), versioning: true, block: false, duplicates: false, process: { type: 'flow', name: 'Knowledge - Approval Publish' }, allowed: true };
  const preview = await run('publish', 'KB0010001');
  assert.equal(preview.exit, 0, preview.stdout + preview.stderr);
  assert.deepEqual([preview.data.dry_run, preview.data.writes_performed, preview.data.process.name, scripts.length, scripts[0].rollback], [true, false, 'Knowledge - Approval Publish', 1, false]);
  assert.match(scripts[0].script, /new global\.KBKnowledge\(\)\.canPublish\(gr\)/);
  assert.match(scripts[0].script, /if \(out\.allowed && false && /);
  assert.match(formatLifecycle(preview.data), /Preview: admin may publish KB0010001 v0\.01 "Article KB0010001" \[a{32}\] \(draft\) in IT\. Nothing was changed\.\nIt would run flow Knowledge - Approval Publish\./);
  assert.match(preview.data.rerun, new RegExp(`jsn knowledge publish ${DRAFT} --yes`));

  // An approval flow leaves the article in review: that is what is reported, with a rollback context.
  s.reply = { ...s.reply, returned: true, after: snap(draft, 'review') };
  const sent = await run('publish', DRAFT, '--yes');
  assert.equal(sent.exit, 0, sent.stdout + sent.stderr);
  assert.deepEqual([sent.data.status, sent.data.ok, sent.data.after.state, scripts.at(-1).rollback], ['in_review', true, 'review', true]);
  assert.match(scripts.at(-1).script, /out\.returned = new global\.KnowledgeUIAction\(\)\.publish\(gr\) === true;/);
  assert.match(formatLifecycle(sent.data), /^KB0010001 is in review: the publish flow is waiting for approval\./);
  // The flow did nothing: exit 1, never a success summary.
  s.reply = { ...s.reply, after: snap(draft) };
  const stuck = await run('publish', DRAFT, '--yes');
  assert.deepEqual([stuck.exit, stuck.data.status, stuck.data.ok], [1, 'unchanged', false]);

  // Checkout acts on the latest version of a number and reports the new draft.
  s.reply = { found: true, user: 'admin', before: snap(published), versioning: true, block: false, checked_out: null, allowed: true, returned: true,
    made: { sys_id: NEW, number: 'KB0010002', version: '2.01', state: 'draft', latest: true }, after: snap(published) };
  const checkout = await run('checkout', 'kb0010002', '--yes');
  assert.equal(checkout.exit, 0, checkout.stdout + checkout.stderr);
  assert.deepEqual([checkout.data.article.sys_id, checkout.data.status, checkout.data.new_version.sys_id], [PUBLISHED, 'checked_out', NEW]);
  assert.match(scripts.at(-1).script, /var made = new KBVersioning\(\)\.checkout\(gr\);/);

  // Retire with a replacement takes the platform's replacement method and its sys_id, resolved by raw number.
  s.reply = { found: true, user: 'admin', before: snap(published), versioning: true, block: false, process: { type: 'flow', name: 'Knowledge - Instant Retire' }, replacement_enabled: true,
    replacement: { ...snap(mock.table('kb_knowledge').find(r => r.sys_id === REPLACEMENT)), readable: true }, allowed: true, returned: true, after: snap(published, 'retired') };
  const retired = await run('retire', 'KB0010002', '--replacement', 'KB0010003', '--yes');
  assert.equal(retired.exit, 0, retired.stdout + retired.stderr);
  assert.match(scripts.at(-1).script, new RegExp(`retireKnowledgeWithReplacementByIds\\(gr\\.getUniqueValue\\(\\), '${REPLACEMENT}'\\)`));
  assert.deepEqual([retired.data.status, retired.data.replacement.number], ['retired', 'KB0010003']);

  // Refusals: an unknown article or the wrong state run no script; a check that says no names why; nothing is sent.
  const ran = scripts.length;
  for (const [args, why] of [[['publish', 'KB0099999'], /not found/], [['recall', 'KB0010001'], /KB0010001 is draft; recall needs it review or scheduled publish/],
    [['republish', DRAFT], /needs it retired/], [['publish', 'not-an-article'], /must be a knowledge article number/]]) {
    const out = await run(...args, '--yes');
    assert.notEqual(out.exit, 0, args.join(' '));
    assert.match(out.stdout + out.stderr, why, args.join(' '));
  }
  assert.equal(scripts.length, ran);
  s.reply = { found: true, user: 'admin', before: snap(published), versioning: true, block: false, checked_out: { sys_id: NEW, number: 'KB0010002', version: '2.01', state: 'draft', latest: true }, allowed: false };
  const taken = await run('checkout', 'KB0010002', '--yes');
  assert.notEqual(taken.exit, 0);
  assert.match(taken.stdout, /KB0010002 version 2\.0 is already checked out: version 2\.01 \[d{32}\] is draft\. Nothing was changed\./);
  assert.match(scripts.at(-1).script, /out\.allowed = !!\(new KBVersioning\(\)\.canCheckout\(gr\)\);\n.*\n\s*if \(out\.allowed && true && [^\n]*\{\n\s*try \{ var made = new KBVersioning\(\)\.checkout\(gr\);/, 'the script checks out only when the check passes');
  s.reply = { ...s.reply, checked_out: null, versioning: false };
  assert.match((await run('checkout', 'KB0010002', '--yes')).stdout, /needs article versioning, which is off/);
  // A base with no publish flow would leave the article as it is, so publish refuses instead of claiming it.
  s.reply = { found: true, user: 'admin', before: snap(draft), versioning: true, block: false, duplicates: false, process: { type: 'none' }, allowed: true };
  assert.match((await run('publish', DRAFT)).stdout, /IT has no publish flow or workflow/);
  const noFlow = await run('publish', DRAFT, '--yes');
  assert.notEqual(noFlow.exit, 0);
  assert.match(scripts.at(-1).script, /if \(out\.allowed && true && !\(out\.process && out\.process\.type == 'none'\)\) \{/, 'the script never calls publish on a base with no flow');
  const self = scripts.length;
  assert.match((await run('retire', 'KB0010002', '--replacement', PUBLISHED, '--yes')).stdout, /cannot replace itself/);
  assert.equal(scripts.length, self);
  // A missing or malformed script result is an unknown outcome, never success.
  for (const reply of ['nothing printed', 'JSN_KB_LIFECYCLE:{not json', { found: true, user: 'admin', before: snap(published), versioning: true, allowed: true }]) {
    s.reply = reply;
    const out = await run('retire', 'KB0010002', '--yes');
    assert.notEqual(out.exit, 0, String(reply));
    assert.match(out.stdout, /outcome is unknown/);
  }
  assert.equal(sends(), 0, 'no Table API write from any lifecycle verb');
  assert.deepEqual(['create', 'update', 'checkout', 'publish', 'retire', 'republish', 'recall', 'search', 'bases', 'templates'].map(verb => isMutationCommand({ _: ['knowledge', verb] })), [true, true, true, true, true, true, true, false, false, false]);
});
