import { test } from 'node:test';
import assert from 'node:assert/strict';
import { formatCatalogAccess } from '../src/catalog-access.js';
import { formatKnowledgeCriteriaCheck } from '../src/usercriteria-knowledge.js';
import { createYamlWorkflowMock, IDS, json } from './helpers/yaml-workflow-mock.js';

const id = c => c.repeat(32);
const INTENT = ['--expect-scope', 'global', '--expect-update-set', 'Fixture Set'];
const FOR = 'sc_cat_item_user_criteria_mtom', NOT = 'sc_cat_item_user_criteria_no_mtom';
const link = (c, item, criteria, scope = 'global') => ({ sys_id: id(c), sc_cat_item: id(item), user_criteria: id(criteria), sys_scope: scope });
// What the usercriteria check's background script prints; each test sets the payload it needs.
const script = { reply: '' };
const knowledge = (over = {}) => `JSN_UC_KB:${JSON.stringify({ scoped: false, owner: false, manager: false, admin: false, knowledge_admin: false, ownership_group: false, roles: [], has_role: false, state: 'published',
  lists: { can_read: [{ sys_id: id('a'), name: 'Staff' }], cannot_read: [{ sys_id: id('b'), name: 'Contractors' }], can_contribute: [{ sys_id: id('c'), name: 'Writers' }], cannot_contribute: [], article_can_read: [], article_cannot_read: [] },
  matched: [id('a')], properties: { 'glide.knowman.block_access_with_no_user_criteria': 'true', 'glide.knowman.apply_article_read_criteria': 'false', 'glide.knowman.search.apply_role_based_security': null }, summary: 1, ...over })}`;

// keep(table, body) stands in for what the instance stores; null stores nothing and still answers 201.
async function fixture(t, keep = (_table, body) => body) {
  const mock = await createYamlWorkflowMock(t, {
    tables: {
      sc_cat_item: [{ sys_id: id('1'), name: 'Laptop', active: 'true', sys_scope: 'global' }, { sys_id: id('2'), name: 'Phone', active: 'true', sys_scope: 'global' }, { sys_id: id('3'), name: 'Badge', active: 'true', sys_scope: id('9') }],
      user_criteria: [{ sys_id: id('a'), name: 'Staff', active: 'true' }, { sys_id: id('b'), name: 'Contractors', active: 'true' }, { sys_id: id('c'), name: 'Old team', active: 'false' }],
      [FOR]: [link('4', '1', 'a'), link('5', '1', 'c')], [NOT]: [link('6', '1', 'b')],
      kb_knowledge_base: [{ sys_id: id('d'), title: 'IT', active: 'true' }],
      kb_knowledge: [{ sys_id: id('e'), number: 'KB0010001', short_description: 'VPN', workflow_state: 'outdated', kb_knowledge_base: id('d'), latest: 'false' },
        { sys_id: id('f'), number: 'KB0010001', short_description: 'VPN', workflow_state: 'published', kb_knowledge_base: id('d'), latest: 'false' },
        { sys_id: id('0'), number: 'KB0010001', short_description: 'VPN', workflow_state: 'draft', kb_knowledge_base: id('d'), latest: 'true' }],
    },
    route: req => {
      if (req.pathname === '/sys.scripts.do') return { status: 200, headers: { 'content-type': 'text/html' },
        body: req.method === 'GET' ? '<html><input name="sysparm_ck" type="hidden" value="csrf-token"></html>' : `<html><PRE>${script.reply}</PRE></html>` };
      const table = req.pathname.split('/').pop();
      if (req.method === 'POST' && [FOR, NOT].includes(table)) {
        const row = keep(table, { ...req.json(), sys_id: id('7'), sys_scope: 'global' });
        if (row) mock.add(table, row);
        return json({ result: row || { sys_id: id('7') } }, { status: 201 });
      }
      if (req.method !== 'GET' || ![FOR, NOT].includes(table)) return undefined;
      // The generic table fixture does not dot-walk user_criteria.active or answer display values.
      const item = /sc_cat_item=(\w{32})/.exec(req.query)[1];
      return json({ result: mock.table(table).filter(row => row.sc_cat_item === item).map(row => {
        const criteria = mock.table('user_criteria').find(c => c.sys_id === row.user_criteria);
        return { ...row, sc_cat_item: row.reply || row.sc_cat_item, user_criteria: { value: row.user_criteria, display_value: criteria.name }, 'user_criteria.active': criteria.active };
      }) });
    },
  });
  return { mock, run: (...args) => mock.run(['catalogitems', 'access', ...args]), rows: (table, item) => mock.table(table).filter(row => row.sc_cat_item === id(item)).map(row => row.user_criteria) };
}

test('catalogitems access shows both lists, and add and remove preview, then write one link and read it back; usercriteria check explains a catalog item, an article and a knowledge base', async t => {
  const { mock, run, rows } = await fixture(t);

  const shown = await run('Laptop');
  assert.equal(shown.exit, 0, shown.stdout + shown.stderr);
  assert.deepEqual(shown.data.available_for.map(r => [r.name, r.active]), [['Staff', true], ['Old team', false]]);
  assert.deepEqual(shown.data.not_available_for.map(r => r.sys_id), [id('b')]);
  assert.match(formatCatalogAccess(shown.data), /Available for:\n {2}Staff \[a{32}\]\n {2}Old team \[c{32}\] \(inactive, no effect\)\nNot available for:\n {2}Contractors/);
  assert.match(formatCatalogAccess((await run('Phone')).data), /Available for: none\nNot available for: none\nNo Available for criteria is active, unless ACLs hide some from you, so the item is open to everyone\./);

  const preview = await run('add', 'Phone', 'Staff', ...INTENT);
  assert.equal(preview.exit, 0, preview.stdout + preview.stderr);
  assert.equal(preview.data.dry_run, true);
  assert.match(preview.data.effects.join(), /open to everyone now; after this it needs a match with Staff/);
  assert.equal(preview.data.rerun, `jsn catalogitems access add Phone Staff --expect-scope global --expect-update-set 'Fixture Set' --yes --profile fixture`);
  assert.equal(mock.writes().length, 0);

  const added = await run('add', 'Phone', 'Staff', '--yes', ...INTENT);
  assert.equal(added.exit, 0, added.stdout + added.stderr);
  assert.deepEqual(mock.writes().map(r => [r.method, r.pathname, r.json()]), [['POST', `/api/now/table/${FOR}`, { sc_cat_item: id('2'), user_criteria: id('a') }]]);
  assert.deepEqual(added.data.available_for.map(r => r.name), ['Staff']);

  // Contractors is kept out of Laptop, so adding it to Available for changes nothing for them.
  const beaten = await run('add', 'Laptop', 'Contractors', ...INTENT);
  assert.match(beaten.data.effects.join(), /also in Not available for, which wins/);
  assert.doesNotMatch(beaten.data.effects.join(), /open to/);

  // An entry in Not available for still keeps people out of an item that is otherwise open.
  const partly = await run('remove', 'Laptop', 'Staff', '--allow-everyone', ...INTENT);
  assert.match(partly.data.effects.join(), /open to everyone except people who match Not available for/);

  const removed = await run('remove', 'Laptop', 'Contractors', '--not-available', '--yes', ...INTENT);
  assert.equal(removed.exit, 0, removed.stdout + removed.stderr);
  assert.deepEqual([mock.writes()[1].method, mock.writes()[1].pathname], ['DELETE', `/api/now/table/${NOT}/${id('6')}`]);
  assert.deepEqual([rows(NOT, '1'), rows(FOR, '1')], [[], [id('a'), id('c')]]);

  // Staff is the last active one; the inactive one left behind does not keep anybody out.
  const opened = await run('remove', 'Laptop', 'Staff', '--allow-everyone', '--yes', ...INTENT);
  assert.equal(opened.exit, 0, opened.stdout + opened.stderr);
  assert.match(opened.data.effects.join(), /the item is open to everyone\.$/);
  assert.deepEqual(rows(FOR, '1'), [id('c')]);

  // An active state that does not come back is never taken for inactive.
  delete mock.table('user_criteria')[2].active;
  assert.match(formatCatalogAccess((await run('Laptop')).data), /Whether these Available for criteria are active could not be read/);

  // usercriteria check: a catalog item still asks canViewCheck, and an article asks Knowledge's own diagnostics.
  const check = (...args) => mock.run(['usercriteria', 'check', 'fixture', ...args]);
  script.reply = `JSN_UC_CHECK:${JSON.stringify({ guest: false, can_view: true, lists: { available_for: [{ sys_id: id('a'), name: 'Staff' }], not_available_for: [] }, matched: [id('a')] })}`;
  const item = await check('Laptop');
  assert.equal(item.exit, 0, item.stdout + item.stderr);
  assert.equal(item.data.verdict, 'fixture can see Laptop. fixture matches Available for: Staff.');
  assert.match(mock.requestsTo('POST', '/sys.scripts.do').at(-1).bodyText, /canViewCheck/);

  script.reply = knowledge({ roles: ['itil'] });
  const seen = mock.requests.length;
  const article = await check('--article', 'kb0010001');
  assert.equal(article.exit, 0, article.stdout + article.stderr);
  // The published version is checked, not the checked-out draft that is the latest, and its knowledge base is read by raw sys_id.
  assert.deepEqual(mock.requests.slice(seen).filter(r => r.pathname.startsWith('/api/now/table/')).map(r => [r.pathname, r.query]),
    [['/api/now/table/sys_user', 'user_name=fixture'], ['/api/now/table/kb_knowledge', 'number=KB0010001^workflow_state=published^NQnumber=KB0010001^latest=true'],
      ['/api/now/table/kb_knowledge_base', `sys_id=${id('d')}`]]);
  const posted = decodeURIComponent(mock.requestsTo('POST', '/sys.scripts.do').at(-1).bodyText.replace(/\+/g, ' '));
  assert.match(posted, new RegExp(`new KBDiagnostics\\(true, '${IDS.user}', '${id('f')}'\\)`));
  assert.doesNotMatch(posted, /\.(insert|update|deleteRecord|deleteMultiple|updateMultiple)\(/);
  assert.deepEqual([article.data.access, article.data.article.sys_id, article.data.knowledge_base.title], ['read', id('f'), 'IT']);
  assert.deepEqual(article.data.knowledge_base_criteria.can_read.map(r => [r.name, r.matched]), [['Staff', true]]);
  assert.equal(article.data.verdict, 'Knowledge\'s user criteria diagnostics say fixture can read KB0010001 in IT, but cannot contribute. fixture matches Can Read: Staff. '
    + 'fixture matches none of the Can Contribute criteria. The article also needs the role itil, which fixture does not have; the diagnostics do not check roles, but the read ACL does.');
  assert.match(formatKnowledgeCriteriaCheck(article.data), new RegExp(`Knowledge base Can Read:\n {2}matches: Staff \\[a{32}\\]\nKnowledge base Cannot Read:\n {2}no match: Contractors[^]*`
    + `glide\\.knowman\\.search\\.apply_role_based_security: not set[^]*jsn access-analyzer check --user fixture --table kb_knowledge --record ${id('f')} --operations read$`));

  // Cannot Read wins over Can Read, and an owner keeps contribute access whatever the criteria say.
  script.reply = knowledge({ matched: [id('a'), id('b')], summary: 3 });
  const blocked = await check('--kb', 'IT');
  assert.equal(blocked.exit, 0, blocked.stdout + blocked.stderr);
  assert.equal(blocked.data.article, undefined);
  assert.match(blocked.data.verdict, /^Knowledge's user criteria diagnostics say fixture cannot read the knowledge base IT\. fixture matches Cannot Read: Contractors, which overrides Can Read\./);
  script.reply = knowledge({ owner: true, matched: [], summary: 0 });
  assert.match((await check('--kb', id('d'))).data.verdict, /can read and contribute to the knowledge base IT\. fixture owns the knowledge base, which bypasses its user criteria\./);
  // An admin is named as one, not as a knowledge_admin, though the platform's role check says both.
  script.reply = knowledge({ admin: true, knowledge_admin: true, matched: [], summary: 0 });
  assert.match((await check('--kb', 'IT')).data.verdict, /fixture has the admin role, which bypasses/);
});

test('catalogitems access refuses a change that is wrong or opens the item, and fails when the list reads back different; usercriteria check refuses bad knowledge input', async t => {
  const { mock, run } = await fixture(t, () => null);
  const refused = async (args, reason) => {
    const out = await run(...args, '--yes', ...INTENT);
    assert.notEqual(out.exit, 0, args.join(' '));
    assert.match(out.stdout, reason);
    assert.equal(mock.writes().length, 0, args.join(' '));
  };
  await refused(['add', 'Laptop', 'Staff'], /Staff is already in Available for on Laptop/);
  await refused(['remove', 'Laptop', 'Contractors'], /Contractors is not in Available for on Laptop/);
  await refused(['remove', 'Laptop', 'Staff'], /last active Available for.*open to everyone except.*--allow-everyone/);
  await refused(['add', 'Missing', 'Staff'], /Catalog item/);
  await refused(['add', 'Laptop', 'Nobody'], /User criteria/);
  await refused(['add', 'Badge', 'Staff'], /Catalog item scope/);
  mock.table(NOT)[0].sys_scope = id('9');
  await refused(['remove', 'Laptop', 'Contractors', '--not-available'], /Not available for entry scope/);

  // An inactive criteria keeps nobody out, so taking off the only one needs no flag.
  mock.table(FOR).splice(0, 1);
  const idle = await run('remove', 'Laptop', 'Old team', ...INTENT);
  assert.equal(idle.exit, 0, idle.stdout + idle.stderr);
  mock.table(FOR).push(...Array.from({ length: 101 }, () => link('8', '2', 'b')));
  await refused(['add', 'Phone', 'Staff'], /more than 100 user criteria/);
  mock.table(FOR).length = 0;
  mock.add(FOR, { ...link('8', '2', 'b'), reply: id('1') });
  await refused(['add', 'Phone', 'Staff'], /does not belong to this item/);
  mock.table(FOR).length = 0;

  const lost = await run('add', 'Phone', 'Staff', '--yes', ...INTENT);
  assert.equal(lost.exit, 1);
  assert.match(lost.stdout, /was accepted, but the list reads back without it/);

  // usercriteria check on knowledge: bad input asks nothing of the instance, and an unreadable answer is never a verdict.
  const sent = mock.requests.length;
  for (const [args, reason] of [[['Laptop', '--kb', 'IT'], /one of/], [['--article', 'KB0010001', '--kb', 'IT'], /one of/], [[], /one of/],
    [['--article', 'VPN'], /--article must be/], [['--kb', 'IT^ORtitle=HR'], /--kb must be/]]) {
    const out = await mock.run(['usercriteria', 'check', 'fixture', ...args]);
    assert.equal(out.exit, 2, args.join(' '));
    assert.match(out.stdout, reason);
  }
  assert.equal(mock.requests.length, sent);
  const missing = await mock.run(['usercriteria', 'check', 'fixture', '--article', 'KB0099999']);
  assert.notEqual(missing.exit, 0);
  assert.match(missing.stdout, /KB0099999/);
  assert.equal(mock.requestsTo('POST', '/sys.scripts.do').length, 0);
  for (const reply of ['Script completed', knowledge({ summary: 7 }), knowledge({ lists: { can_read: [{ name: 'Staff' }] } })]) {
    script.reply = reply;
    const broken = await mock.run(['usercriteria', 'check', 'fixture', '--kb', 'IT']);
    assert.notEqual(broken.exit, 0, reply);
    assert.match(broken.stdout, /returned no readable result/);
  }
});
