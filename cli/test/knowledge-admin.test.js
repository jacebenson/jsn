import { test } from 'node:test';
import assert from 'node:assert/strict';
import { formatKnowledgeAudit, formatKnowledgeBases } from '../src/knowledge-admin.js';
import { createYamlWorkflowMock, failure, json } from './helpers/yaml-workflow-mock.js';

const id = c => c.repeat(32);
const both = (value, display = value) => ({ value, display_value: display });
const PROPERTY = 'glide.knowman.block_access_with_no_user_criteria';
const LINKS = ['kb_uc_can_read_mtom', 'kb_uc_cannot_read_mtom', 'kb_uc_can_contribute_mtom', 'kb_uc_cannot_contribute_mtom'];
const BASES = [
  { sys_id: both(id('1')), title: both('IT'), owner: both(id('a'), 'Bernard Laboy'), kb_managers: both(`${id('b')},${id('c')}`, 'Ann Lee, Bo Diaz'), active: both('true'), kb_version: both('3'),
    workflow: both(id('d'), 'Knowledge - Approval Publish'), retire_workflow: both(id('e'), 'Knowledge - Approval Retire'), kb_publish_flow: both(id('f'), 'Knowledge - Approval Publish'), kb_retire_flow: both(id('9'), 'Knowledge - Instant Retire'), article_validity: both('365') },
  { sys_id: both(id('2')), title: both('Open'), owner: both(''), kb_managers: both(''), active: both('true'), kb_version: both('3'),
    workflow: both(''), retire_workflow: both(''), kb_publish_flow: both(id('f'), 'Knowledge - Instant Publish'), kb_retire_flow: both(''), article_validity: both('') },
  { sys_id: both(id('3')), title: both('Legacy'), owner: both(id('a'), 'Bernard Laboy'), kb_managers: both(''), active: both('false'), kb_version: both('2'),
    workflow: both(''), retire_workflow: both(''), kb_publish_flow: both(id('f'), 'Knowledge - Instant Publish'), kb_retire_flow: both(''), article_validity: both('') },
];
const link = (table, kb, criteria, name, active = 'true') => ({ table, sys_id: both(id('7')), kb_knowledge_base: both(id(kb)), user_criteria: both(id(criteria), name), 'user_criteria.active': both(active) });

async function fixture(t, state = {}) {
  const s = {
    property: 'true', dictionary: { workflow: 'false', retire_workflow: 'false', kb_publish_flow: 'true', kb_retire_flow: 'true' }, parent: false,
    links: [link('kb_uc_can_read_mtom', '1', '4', 'Staff'), link('kb_uc_can_read_mtom', '1', '5', 'Old team', 'false'), link('kb_uc_can_contribute_mtom', '1', '6', 'Knowledge writers'), link('kb_uc_cannot_read_mtom', '3', '8', 'Contractors')],
    counts: {}, articles: {}, fail: {}, ...state,
  };
  const mock = await createYamlWorkflowMock(t, {
    profiles: { fixture: { instance_url: 'https://fixture.invalid', auth_method: 'basic', username: 'fixture', read_only: true } },
    route: req => {
      const table = req.pathname.split('/').pop();
      if (s.fail[table]) return s.fail[table];
      if (req.pathname.startsWith('/api/now/stats/')) return json({ result: { stats: { count: String(s.counts[req.query] ?? 0) } } });
      // A row ACL that denies a read answers with no rows, which 'unreadable' and a null dictionary stand for.
      if (table === 'sys_properties') return json({ result: s.property === 'unreadable' ? [] : [...(s.property === null ? [] : [{ name: PROPERTY, value: s.property }]), { name: 'glide.servlet.uri', value: 'https://fixture.invalid/' }] });
      if (table === 'sys_dictionary' && req.query.startsWith('name=kb_knowledge_base^')) return json({ result: Object.entries(s.dictionary || {}).map(([element, active]) => ({ element, active })) });
      if (table === 'sys_dictionary') return json({ result: s.dictionary === null ? [] : [{ element: 'number', reference: '' }, ...(s.parent ? [{ element: 'parent', reference: 'kb_knowledge' }] : [])] });
      if (table === 'kb_knowledge_base' && s.wrongBase) return json({ result: [BASES[2]] });
      if (table === 'kb_knowledge_base') {
        const exact = /^(sys_id|title)=([^^]*)/.exec(req.query);
        return json({ result: BASES.filter(row => !exact || row[exact[1]].value === exact[2]) });
      }
      if (LINKS.includes(table)) {
        const ids = /kb_knowledge_baseIN([^^]*)/.exec(req.query)[1].split(',');
        // `for` files a row under one base while it answers with another, as a broken reply would.
        return json({ result: s.links.filter(row => row.table === table && ids.includes(row.for ?? row.kb_knowledge_base.value)).map(({ table: _t, for: _f, ...row }) => row) });
      }
      if (table === 'kb_knowledge') return json({ result: s.articles[req.query] || [] });
      return undefined;
    },
  });
  const api = () => mock.requests.filter(req => req.pathname.startsWith('/api/'));
  return { s, mock, api, run: (...args) => mock.run(['knowledge', ...args]) };
}

test('knowledge bases shows each base\'s owner, managers, process, validity and criteria, and says what a base with no criteria means', async t => {
  const { s, api, run } = await fixture(t);
  const shown = await run('bases');
  assert.equal(shown.exit, 0, shown.stdout + shown.stderr);
  const [it, open, legacy] = shown.data.knowledge_bases;
  assert.deepEqual([shown.data.block_access_with_no_user_criteria, shown.data.block_access_source], [true, 'set']);
  assert.deepEqual([it.title, it.owner, it.managers, it.article_validity_days], ['IT', { sys_id: id('a'), name: 'Bernard Laboy' }, [id('b'), id('c')], 365]);
  // The workflow fields' dictionary entries are inactive, so the flows run, as KnowledgeUIActionSNC decides.
  assert.deepEqual([it.publish, it.retire], [{ type: 'flow', sys_id: id('f'), name: 'Knowledge - Approval Publish' }, { type: 'flow', sys_id: id('9'), name: 'Knowledge - Instant Retire' }]);
  assert.deepEqual(it.can_read.map(c => [c.name, c.active]), [['Staff', true], ['Old team', false]]);
  assert.deepEqual([it.cannot_read, it.can_contribute.map(c => c.sys_id), it.cannot_contribute, it.warnings], [[], [id('6')], [], []]);
  assert.deepEqual([open.retire, open.owner], [null, null]);
  assert.match(open.warnings.join('\n'), /No Can Read criteria: .*block_access_with_no_user_criteria is true.*only knowledge admins, its owner and managers, and users who can contribute can read it/);
  assert.match(open.warnings.join('\n'), /No Can Contribute criteria: .*only knowledge admins, its owner and managers can contribute/);
  assert.deepEqual([legacy.publish, legacy.retire, legacy.kb_version], [null, null, '2']);
  assert.match(legacy.warnings.join('\n'), /version 2/);
  const text = formatKnowledgeBases(shown.data);
  assert.match(text, /IT \[1{32}\]\n {2}Owner: Bernard Laboy; managers: Ann Lee, Bo Diaz\n {2}Publish: flow Knowledge - Approval Publish; retire: flow Knowledge - Instant Retire\n {2}Article validity: 365 days\n {2}Can read: Staff, Old team \(inactive\)\n {2}Cannot read: none\n {2}Can contribute: Knowledge writers\n {2}Cannot contribute: none/);
  assert.match(text, /Open \[2{32}\]\n {2}Owner: none; managers: none\n {2}Publish: flow Knowledge - Instant Publish; retire: none\n {2}Article validity: blank \(new articles are valid to 2100-01-01\)/);
  const base = api().find(req => req.pathname.endsWith('/kb_knowledge_base'));
  assert.deepEqual([base.query, base.searchParams.get('sysparm_limit'), base.searchParams.get('sysparm_display_value')], ['ORDERBYtitle', '101', 'all']);
  const links = api().filter(req => LINKS.some(table => req.pathname.endsWith(table)));
  assert.deepEqual(links.map(req => req.query), LINKS.map(() => `kb_knowledge_baseIN${id('1')},${id('2')},${id('3')}^user_criteriaISNOTEMPTY^ORDERBYuser_criteria`));

  // With the workflow fields active and filled, the workflow runs instead; with the property false, everyone reads.
  Object.assign(s, { property: 'false', dictionary: { workflow: 'true', retire_workflow: 'true', kb_publish_flow: 'true', kb_retire_flow: 'true' } });
  const named = await run('bases', 'IT');
  assert.equal(named.exit, 0, named.stdout + named.stderr);
  assert.deepEqual(named.data.knowledge_bases.map(kb => [kb.title, kb.publish.type, kb.retire.name]), [['IT', 'workflow', 'Knowledge - Approval Retire']]);
  assert.equal(api().at(-4).query, `kb_knowledge_baseIN${id('1')}^user_criteriaISNOTEMPTY^ORDERBYuser_criteria`);
  const opened = await run('bases', id('2'));
  assert.match(opened.data.knowledge_bases[0].warnings.join('\n'), /No Can Read criteria: glide\.knowman\.block_access_with_no_user_criteria is false, so everyone, including users who are not logged in, can read it\.\nNo Can Contribute criteria: .* is false, so every user with at least one role can contribute/);
  // Not set, the documented fallback (false) applies; unreadable, nothing is claimed either way.
  s.property = null;
  const fallback = await run('bases', 'Open');
  assert.deepEqual([fallback.data.block_access_with_no_user_criteria, fallback.data.block_access_source], [false, 'fallback']);
  assert.match(fallback.data.knowledge_bases[0].warnings[0], /is not set, so its fallback, false, applies: everyone/);
  Object.assign(s, { property: 'unreadable', dictionary: null });
  const blind = await run('bases', 'Open');
  assert.deepEqual([blind.data.block_access_with_no_user_criteria, blind.data.knowledge_bases[0].publish], [null, null]);
  assert.match(blind.data.knowledge_bases[0].warnings[0], /depends on .*, which this profile cannot read/);
  assert.match(formatKnowledgeBases(blind.data), /: unknown \(this profile cannot read sys_properties\)[\s\S]*Publish and retire: unknown \(this profile cannot read sys_dictionary\)/);

  // Refusals send nothing; a missing base, a denied or malformed read, or a link to another base is never shown as a result.
  const before = api().length;
  const usage = await run('bases', 'IT^active=false');
  assert.equal(usage.envelope.code, 'usage_error');
  assert.equal(api().length, before);
  const failed = async (reason, setup) => {
    setup?.();
    const out = await run('bases');
    assert.notEqual(out.exit, 0, String(reason));
    assert.equal(out.ok, false);
    assert.match(out.stdout, reason);
  };
  assert.equal((await run('bases', 'Nothing')).envelope.code, 'not_found');
  await failed(/403|denied/i, () => { s.fail.kb_uc_cannot_read_mtom = failure(403, 'denied'); });
  await failed(/Malformed/, () => { s.fail.kb_uc_cannot_read_mtom = json({ result: { rows: [] } }); });
  s.wrongBase = true;
  assert.match((await run('bases', 'IT')).stdout, /asked for knowledge base IT, got Legacy/);
  s.wrongBase = false;
  await failed(/does not belong/, () => { delete s.fail.kb_uc_cannot_read_mtom; s.links.push({ ...link('kb_uc_can_read_mtom', '9', '4', 'Staff'), for: id('1') }); });
});

test('knowledge audit counts published articles past or without Valid to, stale drafts and reviews, and live translations of retired articles, then samples each', async t => {
  const NOT_BLOCK = 'sys_class_name!=kb_knowledge_block';
  const Q = {
    expired: `${NOT_BLOCK}^workflow_state=published^valid_to<javascript:gs.beginningOfToday()^ORDERBYvalid_to`,
    no_valid_to: `${NOT_BLOCK}^workflow_state=published^valid_toISEMPTY^ORDERBYnumber`,
    stale: `${NOT_BLOCK}^workflow_stateINdraft,review^sys_updated_on<javascript:gs.daysAgoStart(90)^ORDERBYsys_updated_on`,
    orphaned_translations: `${NOT_BLOCK}^workflow_state=published^parent.workflow_state=retired^ORDERBYnumber`,
  };
  const article = (n, state, extra = {}) => ({ sys_id: both(id(n)), number: both(`KB000${n}`), short_description: both(`Article ${n}`), kb_knowledge_base: both(id('1'), 'IT'), workflow_state: both(state, state), valid_to: both(''), sys_updated_on: both('2025-01-02 03:04:05'), ...extra });
  const count = q => q.replace(/\^ORDERBY\w+$/, '');
  const { s, api, run } = await fixture(t, {
    counts: { [count(Q.expired)]: 3, [count(Q.no_valid_to)]: 1, [count(Q.stale)]: 2 },
    articles: { [Q.expired]: [article('4', 'published', { valid_to: both('2024-06-30') }), article('5', 'published', { valid_to: both('2025-01-31') })], [Q.no_valid_to]: [article('6', 'published')], [Q.stale]: [article('7', 'draft'), article('8', 'review')] },
  });
  const audit = await run('audit', '--limit', '2');
  assert.equal(audit.exit, 0, audit.stdout + audit.stderr);
  assert.deepEqual(audit.data.checks.map(c => [c.check, c.count, c.rows.map(r => r.number), c.has_more]), [
    ['expired', 3, ['KB0004', 'KB0005'], true], ['no_valid_to', 1, ['KB0006'], false], ['stale', 2, ['KB0007', 'KB0008'], false], ['orphaned_translations', null, [], false]]);
  assert.match(audit.data.checks[3].not_checked, /no parent field/);
  assert.deepEqual(audit.data.checks[0].rows[0], { sys_id: id('4'), number: 'KB0004', short_description: 'Article 4', knowledge_base: 'IT', workflow_state: 'published', valid_to: '2024-06-30', updated: '2025-01-02 03:04:05' });
  assert.deepEqual(api().filter(req => req.pathname.startsWith('/api/now/stats/')).map(req => req.query), [count(Q.expired), count(Q.no_valid_to), count(Q.stale)]);
  // A check with nothing to show reads no sample, and each sample is bounded by --limit.
  assert.deepEqual(api().filter(req => req.pathname === '/api/now/table/kb_knowledge').map(req => [req.query, req.searchParams.get('sysparm_limit')]), [[Q.expired, '2'], [Q.no_valid_to, '2'], [Q.stale, '2']]);
  const text = formatKnowledgeAudit(audit.data);
  assert.match(text, /^Knowledge audit, all knowledge bases\n {2}Published, past Valid to: 3\n {2}Published, Valid to blank: 1\n {2}Draft or review, not updated in 90 days: 2\n {2}Published translations of retired articles: not checked/);
  assert.match(text, /Published, past Valid to \(showing 2 of 3\):\n {2}KB0004 {2}IT {2}valid to 2024-06-30 {2}Article 4/);
  assert.match(text, /do not appear in search/);
  assert.match(text, /--limit 1000 --out/);
  assert.match(formatKnowledgeAudit({ ...audit.data, checks: [{ ...audit.data.checks[0], count: 1001 }] }), /Samples stop at 1000 rows/);

  // With the translation field present and one knowledge base named, every query is scoped to it.
  s.parent = true;
  s.articles = { [`kb_knowledge_base=${id('1')}^${Q.orphaned_translations}`]: [article('9', 'published', { parent: both(id('4'), 'KB0004'), 'parent.workflow_state': both('retired') })] };
  s.counts = { [count(`kb_knowledge_base=${id('1')}^${Q.orphaned_translations}`)]: 1 };
  const scoped = await run('audit', '--kb', 'IT', '--older-than', '30');
  assert.equal(scoped.exit, 0, scoped.stdout + scoped.stderr);
  assert.deepEqual(scoped.data.knowledge_base, { sys_id: id('1'), title: 'IT' });
  assert.deepEqual(scoped.data.checks.map(c => c.count), [0, 0, 0, 1]);
  assert.equal(scoped.data.checks[3].rows[0].parent, 'KB0004');
  assert.deepEqual(api().filter(req => req.pathname === '/api/now/table/kb_knowledge').slice(3).map(req => req.query), [`kb_knowledge_base=${id('1')}^${Q.orphaned_translations}`]);
  assert.ok(api().filter(req => req.pathname.startsWith('/api/now/stats/')).slice(-4).every(req => req.query.startsWith(`kb_knowledge_base=${id('1')}^${NOT_BLOCK}`)));
  assert.match(api().filter(req => req.pathname.startsWith('/api/now/stats/')).at(-2).query, /daysAgoStart\(30\)/);

  // Bad bounds send nothing; a sample from another base or in another state, or a malformed count, fails the run.
  const before = api().length;
  for (const args of [['--limit', '0'], ['--limit', '1001'], ['--older-than', '0'], ['--older-than', '1.5'], ['--kb', '']]) {
    const out = await run('audit', ...args);
    assert.equal(out.envelope?.code, 'usage_error', args.join(' '));
  }
  assert.equal(api().length, before);
  s.articles[`kb_knowledge_base=${id('1')}^${Q.orphaned_translations}`][0].kb_knowledge_base = both(id('2'), 'Open');
  assert.match((await run('audit', '--kb', 'IT')).stdout, /does not match/);
  s.parent = false;
  s.dictionary = null;
  assert.match((await run('audit')).data.checks[3].not_checked, /cannot read sys_dictionary/);
  s.articles = { [Q.expired]: [article('4', 'draft')] };
  s.counts = { [count(Q.expired)]: 1 };
  assert.match((await run('audit')).stdout, /does not match/);
  s.counts = { [count(Q.expired)]: 'many' };
  const bad = await run('audit');
  assert.notEqual(bad.exit, 0);
  assert.equal(bad.ok, false);
});
