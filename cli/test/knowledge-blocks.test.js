import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createYamlWorkflowMock, failure, html, json } from './helpers/yaml-workflow-mock.js';
import { isMutationCommand } from '../src/mutations.js';
import { formatBlockAudit, formatBlocks, formatBlockWrite, formatEmbed } from '../src/knowledge-blocks.js';

const id = c => c.repeat(32);
const IT = id('1'), HR = id('2'), LIVE = id('a'), DRAFT = id('b'), ARTICLE = id('c'), OLD = id('d'), SYDNEY = id('7'), RETIRED_UC = id('8');
const ref = (value, display_value) => ({ value, display_value });
const block = (sys_id, number, workflow_state, more = {}) => ({ sys_id, number, short_description: `Block ${number}`, workflow_state, version: '1.0', latest: 'true', active: 'true',
  kb_knowledge_base: ref(IT, 'IT'), valid_to: '2100-01-01', can_read_user_criteria: '', cannot_read_user_criteria: '', sys_class_name: 'kb_knowledge_block', article_type: 'text', ...more });
const link = (knowledge, number, article_state) => ({ sys_id: `${knowledge.slice(0, 30)}${article_state.slice(0, 2)}`, knowledge, 'knowledge.number': number, 'knowledge.short_description': 'Hours',
  knowledge_block: LIVE, 'knowledge_block.number': 'KBB0010001', article_state, block_state: 'published', block_count: '1' });

async function world(t) {
  const scripts = [];
  const s = { reply: null, fail: {}, counts: {}, samples: {}, inserted: 0 };
  const mock = await createYamlWorkflowMock(t, {
    tables: {
      kb_knowledge_base: [{ sys_id: IT, title: 'IT', active: 'true', kb_version: '3', article_validity: '', enable_blocks: 'true' }, { sys_id: HR, title: 'HR', active: 'true', kb_version: '3', article_validity: '', enable_blocks: 'false' }],
      kb_knowledge_block: [block(LIVE, 'KBB0010001', 'published'), block(DRAFT, 'KBB0010002', 'draft', { version: '0.01' })],
      kb_knowledge: [{ sys_id: ARTICLE, number: 'KB0010001', short_description: 'Hours', workflow_state: 'draft', version: '0.01', latest: 'true', kb_knowledge_base: ref(IT, 'IT'), sys_class_name: 'kb_knowledge' },
        block(LIVE, 'KBB0010001', 'published')],
      m2m_kb_to_block_history: [link(ARTICLE, 'KB0010001', 'published'), link(OLD, 'KB0010000', 'retired')],
      user_criteria: [{ sys_id: SYDNEY, name: 'Sydney staff', active: 'true' }, { sys_id: RETIRED_UC, name: 'Old staff', active: 'false' }],
      sys_properties: [{ sys_id: id('5'), name: 'glide.knowman.versioning.enabled', value: 'true' }, { sys_id: id('6'), name: 'glide.knowman.blocks.enable', value: 'true' }],
    },
    route: req => {
      const table = req.pathname.split('/').pop(), query = req.urlObject.searchParams.get('sysparm_query') || '';
      if (s.fail[table] && req.method === s.fail[table].method) return s.fail[table].response;
      // The Table API matches name= without regard to case.
      if (req.method === 'GET' && table === 'user_criteria' && query.startsWith('name=')) return json({ result: mock.table('user_criteria').filter(r => r.name.toLowerCase() === query.slice(5).toLowerCase()) });
      if (req.pathname.startsWith('/api/now/stats/')) return json({ result: { stats: { count: String(s.counts[table] ?? 0) } } });
      if (req.method === 'GET' && /RLQUERY|<|block_state=/.test(query)) return json({ result: s.samples[table] || [] });
      if (req.method === 'POST' && table === 'kb_knowledge_block') {
        const row = { ...req.json(), sys_id: s.inserted++ ? id('8') : id('9'), number: 'KBB0010009', workflow_state: 'draft', version: '0.01', valid_to: '2100-01-01', sys_class_name: 'kb_knowledge_block', ...s.insert };
        mock.add('kb_knowledge_block', row);
        return json({ result: { sys_id: row.sys_id, number: row.number } }, { status: 201 });
      }
      if (req.pathname !== '/sys.scripts.do') return undefined;
      if (req.method === 'GET') return html('<input name="sysparm_ck" type="hidden" value="t">');
      const form = new URLSearchParams(req.bodyText);
      scripts.push({ script: form.get('script'), rollback: form.get('record_for_rollback') === 'on' });
      const mark = /JSN_KB_LIFECYCLE/.test(form.get('script')) ? 'JSN_KB_LIFECYCLE:' : 'JSN_KB_BLOCK:';
      return html(`<PRE>*** Script: ${typeof s.reply === 'string' ? s.reply : `${mark}${JSON.stringify(s.reply)}`}</PRE>`);
    },
  });
  return { s, mock, scripts, run: (...args) => mock.run(['knowledge', ...args]), queries: table => mock.requestsTo('GET', `/table/${table}`).map(req => req.urlObject.searchParams.get('sysparm_query')) };
}

test('knowledge blocks lists blocks with the current articles that hold them, shows one, audits them, and names a missing plugin', async t => {
  const { s, mock, run, queries } = await world(t);
  const list = await run('blocks');
  assert.equal(list.exit, 0, list.stdout + list.stderr);
  assert.deepEqual(list.data.blocks.map(b => [b.number, b.state, b.embedded_in]), [['KBB0010001', 'published', 1], ['KBB0010002', 'draft', 0]]);
  assert.deepEqual([queries('kb_knowledge_block').at(-1), queries('m2m_kb_to_block_history').at(-1)], ['latest!=false^ORDERBYnumber', 'knowledge_block.numberINKBB0010001,KBB0010002^article_stateINdraft,review,published^ORDERBYknowledge.number']);
  const narrowed = await run('blocks', '--kb', 'IT', '--state', 'published');
  assert.deepEqual([narrowed.data.blocks.length, queries('kb_knowledge_block').at(-1)], [1, `latest!=false^kb_knowledge_base=${IT}^workflow_state=published^ORDERBYnumber`]);

  // One block: every article version that holds it, an outdated one counted apart.
  const shown = await run('blocks', 'kbb0010001');
  assert.equal(shown.exit, 0, shown.stdout + shown.stderr);
  assert.deepEqual([shown.data.block.sys_id, shown.data.block.embedded_in, shown.data.embeddings.length], [LIVE, 1, 2]);
  assert.match(formatBlocks(shown.data), /In 1 current article version\(s\):\n {4}KB0010001 {2}published {2}Hours\n {2}And 1 outdated or retired article version\(s\)/);

  // Bad input sends nothing; a missing block, a malformed row and a missing plugin are never an empty success.
  const before = mock.requests.length;
  for (const [args, why] of [[['blocks', 'not a block'], /must be a knowledge block number/], [['blocks', '--limit', '0'], /--limit must be from 1/], [['blocks', '--state', 'x^y'], /--state must be/], [['block-add', 'KBB0010001', '--article', 'x y'], /--article must be a knowledge article number/]]) {
    const out = await run(...args);
    assert.notEqual(out.exit, 0, args.join(' '));
    assert.match(out.stdout + out.stderr, why);
  }
  assert.equal(mock.requests.length, before);
  assert.match((await run('blocks', 'KBB0099999')).stdout, /not found/);
  s.fail.kb_knowledge_block = { method: 'GET', response: failure(400, 'Invalid table kb_knowledge_block') };
  const missing = await run('blocks');
  assert.notEqual(missing.exit, 0);
  assert.match(missing.stdout, /Knowledge blocks are not active on this instance[\s\S]*Knowledge Blocks \(com\.snc\.knowledge_blocks\)/);
  delete s.fail.kb_knowledge_block;
  mock.add('kb_knowledge_block', { number: 'KBB0010003', latest: 'true' });
  assert.match((await run('blocks')).stdout, /outside the filter/);

  // The audit counts each check through the Stats API, scoped to --kb, and samples only what it counted.
  s.counts = { kb_knowledge_block: 1, m2m_kb_to_block_history: 2 };
  s.samples = { kb_knowledge_block: [{ sys_id: DRAFT, number: 'KBB0010002', short_description: 'Old hours', kb_knowledge_base: ref(IT, 'IT') }],
    m2m_kb_to_block_history: [{ sys_id: id('e'), 'knowledge.number': 'KB0010001', 'knowledge_block.number': 'KBB0010001', 'knowledge_block.valid_to': '2026-01-01', article_state: 'published' }] };
  const audit = await run('block-audit', '--kb', 'IT', '--limit', '5');
  assert.equal(audit.exit, 0, audit.stdout + audit.stderr);
  assert.deepEqual(mock.requestsTo('GET', '/api/now/stats/').map(req => `${req.pathname.split('/').pop()}?${req.urlObject.searchParams.get('sysparm_query')}`), [
    `kb_knowledge_block?kb_knowledge_base=${IT}^workflow_state=published^RLQUERYm2m_kb_to_block_history.knowledge_block,=0^article_stateINdraft,review,published^ENDRLQUERY`,
    `m2m_kb_to_block_history?knowledge_block.kb_knowledge_base=${IT}^block_state=retired^article_stateINdraft,review,published`,
    `m2m_kb_to_block_history?knowledge_block.kb_knowledge_base=${IT}^block_state=published^knowledge_block.valid_to<javascript:gs.beginningOfToday()^article_stateINdraft,review,published`,
    `kb_knowledge_base?sys_id=${IT}^active=true^enable_blocks=true^RLQUERYkb_knowledge_block.kb_knowledge_base,=0^ENDRLQUERY`]);
  assert.deepEqual(audit.data.checks.map(c => [c.check, c.count, c.rows.length]), [['unused', 1, 1], ['retired_embedded', 2, 1], ['expired_embedded', 2, 1], ['empty_bases', 0, 0]]);
  assert.match(formatBlockAudit(audit.data), /Published blocks in no article \(showing 1 of 1\):\n {2}KBB0010002 {2}IT {2}Old hours[\s\S]*KBB0010001 {2}valid to 2026-01-01 {2}in KB0010001 \(published\)/);
  assert.equal(mock.writes().length, 0);
});

test('block-create, block-update and block-enable preview, write only with --yes, read back, and refuse what the platform would', async t => {
  const { s, mock, run } = await world(t);
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'jsn-kb-block-'));
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
  const body = path.join(scratch, 'hours.html');
  fs.writeFileSync(body, '<p>9 to 5</p>');
  const writes = () => mock.writes();

  const preview = await run('block-create', '--kb', 'IT', '--title', 'Hours', '--text-file', body, '--can-read', 'Sydney staff', '--valid-to', '2027-06-30');
  assert.equal(preview.exit, 0, preview.stdout + preview.stderr);
  assert.deepEqual(preview.data.write, { kb_knowledge_base: IT, short_description: 'Hours', text: '<p>9 to 5</p>', valid_to: '2027-06-30', can_read_user_criteria: SYDNEY });
  assert.ok(preview.data.rerun.includes(`block-create --kb ${IT} --title Hours --text-file `) && preview.data.rerun.includes(`--valid-to 2027-06-30 --can-read ${SYDNEY} --yes`), preview.data.rerun);
  assert.equal(writes().length, 0);
  const made = await run('block-create', '--kb', IT, '--title', 'Hours', '--text-file', body, '--can-read', SYDNEY, '--yes');
  assert.equal(made.exit, 0, made.stdout + made.stderr);
  assert.deepEqual([writes().map(req => `${req.method} ${req.pathname}`), made.data.verified, made.data.block.number], [['POST /api/now/table/kb_knowledge_block'], true, 'KBB0010009']);
  assert.match(formatBlockWrite(made.data), /^Created KBB0010009 "Hours" \[9{32}\] in IT: draft, version 0\.01, valid to 2100-01-01\. Publish it/);

  // Refusals write nothing: bad input sends no request at all, and a base with blocks off is refused from its read.
  const sent = mock.requests.length;
  for (const [args, why] of [[['--kb', 'IT'], /--title is required/], [['--kb', 'IT^x', '--title', 'x'], /--kb must be/], [['--kb', 'IT', '--title', 'x', '--valid-to', '2026-02-30'], /YYYY-MM-DD/],
    [['--kb', 'IT', '--title', 'x', '--can-read', 'a^b'], /--can-read cannot contain \^/]]) {
    const out = await run('block-create', ...args, '--yes');
    assert.notEqual(out.exit, 0, args.join(' '));
    assert.match(out.stdout + out.stderr, why);
  }
  assert.equal(mock.requests.length, sent);
  for (const [args, why] of [[['--kb', 'HR'], /Blocks are off in HR[\s\S]*block-enable 2{32} --yes/], [['--kb', 'IT', '--can-read', 'old STAFF'], /old STAFF is inactive/], [['--kb', 'IT', '--cannot-read', 'Nobody'], /No user criteria Nobody/]]) {
    const out = await run('block-create', ...args, '--title', 'x', '--yes');
    assert.notEqual(out.exit, 0, args.join(' '));
    assert.match(out.stdout + out.stderr, why);
  }
  assert.equal(writes().length, 1);
  s.insert = { workflow_state: 'published' };
  const odd = await run('block-create', '--kb', 'IT', '--title', 'x', '--yes');
  assert.deepEqual([odd.exit, odd.data.mismatches], [1, ['state (published)']]);
  s.fail.kb_knowledge_block = { method: 'POST', response: failure(403, 'Operation against file kb_knowledge_block was aborted by Business Rule') };
  assert.match((await run('block-create', '--kb', 'IT', '--title', 'x', '--yes')).stdout, /The instance refused the block: .*aborted by Business Rule/);

  // Update: a draft is patched and read back; a published block is refused while versioning is on, and edited in place when it is off.
  const changed = await run('block-update', 'KBB0010002', '--title', 'Hours (Sydney)', '--cannot-read', '', '--yes');
  assert.equal(changed.exit, 0, changed.stdout + changed.stderr);
  assert.deepEqual([`${writes().at(-1).method} ${writes().at(-1).pathname}`, writes().at(-1).json(), changed.data.verified], [`PATCH /api/now/table/kb_knowledge_block/${DRAFT}`, { short_description: 'Hours (Sydney)', cannot_read_user_criteria: '' }, true]);
  const count = writes().length;
  assert.match((await run('block-update', 'KBB0010001', '--title', 'x', '--yes')).stdout, /KBB0010001 version 1\.0 is published; block-update edits drafts, and published blocks only when versioning is off[\s\S]*jsn knowledge checkout KBB0010001 --yes/);
  assert.match((await run('block-update', 'KBB0010002', '--yes')).stdout, /Name something to change/);
  assert.equal(writes().length, count);
  mock.table('sys_properties')[0].value = 'false';
  assert.equal((await run('block-update', 'KBB0010001', '--valid-to', '2027-01-01', '--yes')).exit, 0);
  assert.equal(writes().at(-1).pathname, `/api/now/table/kb_knowledge_block/${LIVE}`);

  // Enable blocks: a preview, then one PATCH; off is refused while the base has a block, and nothing is sent twice.
  const on = await run('block-enable', 'HR');
  assert.deepEqual([on.exit, on.data.dry_run, writes().length], [0, true, count + 1]);
  const done = await run('block-enable', 'HR', '--yes');
  assert.deepEqual([done.data.verified, writes().at(-1).json()], [true, { enable_blocks: 'true' }]);
  for (const [args, why] of [[['IT', '--off'], /IT has 4 block\(s\), including KBB0010001; the platform turns blocks off only in a base with none/], [['IT'], /already on in IT/]]) {
    const out = await run('block-enable', ...args, '--yes');
    assert.notEqual(out.exit, 0, args.join(' '));
    assert.match(out.stdout, why);
  }
  mock.table('kb_knowledge_base')[1].enable_blocks = 'false';
  mock.table('sys_properties')[1].value = 'false';
  assert.match((await run('block-enable', 'HR', '--yes')).stdout, /glide\.knowman\.blocks\.enable is false/);
  assert.equal(writes().length, count + 2);
  assert.deepEqual(['block-create', 'block-update', 'block-add', 'block-remove', 'block-enable', 'blocks', 'block-audit'].map(verb => isMutationCommand({ _: ['knowledge', verb] })), [true, true, true, true, true, false, false]);
});

test('block-add, block-remove and retire on a block run the platform\'s checks, act only with --yes, and refuse with the reason', async t => {
  const { s, mock, scripts, run } = await world(t);
  const facts = more => ({ found: true, user: 'admin', article: { sys_id: ARTICLE, number: 'KB0010001', version: '0.01', state: 'draft', table: 'kb_knowledge', type: 'text', kb: IT, language: 'en' },
    block: { sys_id: LIVE, number: 'KBB0010001', state: 'published', active: true, kb: IT, language: 'en', current: true }, blocks_on: true, base_blocks: true, editable: true, can_write: true, before: 0, allowed: true, ...more });

  s.reply = facts();
  const preview = await run('block-add', 'KBB0010001', '--article', 'KB0010001');
  assert.equal(preview.exit, 0, preview.stdout + preview.stderr);
  assert.deepEqual([preview.data.dry_run, scripts.length, scripts[0].rollback], [true, 1, false]);
  assert.match(scripts[0].script, /out\.editable = !!kbb\.showAddBlocksButton\(out\.article\.state\);[\s\S]*if \(out\.allowed && false\) \{[\s\S]*kbb\.insertBlockSnippet\(b\.getUniqueValue\(\)\)/);
  assert.ok(scripts[0].script.includes(`var a = load('${ARTICLE}'), b = new GlideRecord('kb_knowledge_block');`) && scripts[0].script.includes(`b.get('${LIVE}')`));
  assert.match(preview.data.rerun, new RegExp(`block-add ${LIVE} --article ${ARTICLE} --yes`));
  s.reply = facts({ saved: true, after: 1, history: true });
  const added = await run('block-add', LIVE, '--article', ARTICLE, '--yes');
  assert.deepEqual([added.exit, added.data.ok, scripts.at(-1).rollback], [0, true, true]);
  assert.match(formatEmbed(added.data), /^Added KBB0010001 to the end of KB0010001 v0\.01 \[c{32}\]\.\nThe platform recorded it/);
  // A save a business rule aborted is a failure, never success.
  s.reply = facts({ saved: false, after: 0, history: false });
  const aborted = await run('block-add', LIVE, '--article', ARTICLE, '--yes');
  assert.deepEqual([aborted.exit, aborted.data.ok], [1, false]);
  assert.match(formatEmbed(aborted.data), /the save was aborted by a business rule/);
  s.reply = facts({ before: 2, saved: true, after: 0 });
  const removed = await run('block-remove', 'KBB0010001', '--article', 'KB0010001', '--yes');
  assert.deepEqual([removed.exit, removed.data.ok], [0, true]);
  assert.match(scripts.at(-1).script, /var text = strip\(a\.getValue\('text'\) \|\| '', number\);/);

  // The reason comes from the facts the check saw; the hint says nothing was written.
  for (const [more, why, verb = 'block-add'] of [[{ editable: false, article: { ...facts().article, state: 'published' } }, /KB0010001 version 0\.01 is published; with versioning on, blocks go into drafts only/],
    [{ block: { ...facts().block, kb: HR } }, /in another knowledge base/], [{ before: 1 }, /already holds KBB0010001/], [{ base_blocks: false }, /Blocks are off/],
    [{ block: { ...facts().block, state: 'draft' } }, /KBB0010001 is draft; only a published block/], [{}, /does not hold KBB0010001/, 'block-remove']]) {
    s.reply = facts({ ...more, allowed: false });
    const out = await run(verb, 'KBB0010001', '--article', 'KB0010001', '--yes');
    assert.notEqual(out.exit, 0, why.source);
    assert.match(out.stdout, why);
  }
  for (const reply of ['nothing printed', 'JSN_KB_BLOCK:{not json', { found: true, user: 'admin', allowed: true }]) {
    s.reply = reply;
    assert.match((await run('block-add', 'KBB0010001', '--article', 'KB0010001', '--yes')).stdout, /outcome is unknown/);
  }

  // Retire on a block asks the block form's question: held by an article, it retires only under glide.knowman.allow_retire_block.
  const snap = { sys_id: LIVE, number: 'KBB0010001', version: '1.0', state: 'published', latest: true };
  s.reply = { found: true, user: 'admin', before: snap, versioning: true, block: true, embedded: true, allow_retire_block: false, process: { type: 'flow', name: 'Knowledge - Instant Retire' }, allowed: false };
  const held = await run('retire', 'KBB0010001', '--yes');
  assert.notEqual(held.exit, 0);
  assert.match(held.stdout, /KBB0010001 version 1\.0 is a knowledge block that articles hold, and glide\.knowman\.allow_retire_block is not true/);
  assert.match(scripts.at(-1).script, /out\.embedded = !!new KBBlock\(\)\.hasArticlesById\(gr\.getUniqueValue\(\)\);[\s\S]*out\.allowed = !!\(new KBKnowledge\(\)\.canRetire\(gr\) && \(!out\.block \|\| out\.allow_retire_block \|\| !out\.embedded\)\);/);
  s.reply = { ...s.reply, allow_retire_block: true, allowed: true, returned: true, after: { ...snap, state: 'retired' } };
  const retired = await run('retire', 'KBB0010001', '--yes');
  assert.deepEqual([retired.exit, retired.data.status], [0, 'retired']);
  s.reply = { ...s.reply, replacement_enabled: true, replacement: null, allowed: false };
  assert.match((await run('retire', 'KBB0010001', '--replacement', 'KB0010001', '--yes')).stdout, /the block form's Retire takes no replacement article/);
  s.reply = { found: true, user: 'admin', before: snap, versioning: true, block: true, process: { type: 'flow', name: 'x' }, allowed: true };
  assert.match((await run('retire', 'KBB0010001', '--yes')).stdout, /outcome is unknown/);
  assert.equal(mock.writes().filter(req => req.pathname !== '/sys.scripts.do').length, 0, 'no Table API write from a script verb');
});
