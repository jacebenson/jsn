import { test } from 'node:test';
import assert from 'node:assert/strict';
import { formatAudit, formatShow, formatTopic, formatWhere } from '../src/taxonomy.js';
import { formatWrite } from '../src/taxonomy-write.js';
import { isMutationCommand } from '../src/mutations.js';
import { needsMutationContext } from '../src/mutation-context.js';
import { createYamlWorkflowMock, json } from './helpers/yaml-workflow-mock.js';

const id = label => label.padStart(32, '0');
const [T, T2, UC1, UC2, UC3, PG, CK, CC] = ['a1', 'a2', 'c1', 'c2', 'c3', 'd1', 'e1', 'e2'].map(id);
const [IT, HW, NET, VPN, OLD, EMPTY, LOST, SCOPED, HW2] = ['b1', 'b2', 'b3', 'b4', 'b5', 'b6', 'b7', 'b8', 'b9'].map(id);
const [K1a, K1b, K2, CI1, CI2] = ['f1', 'f2', 'f3', 'f4', 'f5'].map(id);
const INTENT = ['--expect-scope', 'global', '--expect-update-set', 'Fixture Set'];
const show = (value, display_value) => ({ value, display_value });
const NAMES = { [T]: 'Employee', [T2]: 'Other' };
const topic = (sys_id, name, path, parent = '', extra = {}) => ({ sys_id, name, topic_path: path, parent_topic: parent && show(parent, path.split(' / ').at(-2) || ''), taxonomy: show(T, NAMES[T]), order: '100', active: 'true', template: show(PG, 'emp_taxonomy_topic'), sys_scope: 'global', ...extra });
const link = (sys_id, on, type, field, record, extra = {}) => ({ sys_id: id(sys_id), topic: on, content_type: type, [field]: record, 'topic.taxonomy': T, order: '100', content_display_value: `${field}: ${record}`, ...extra });

async function fixture(t, { keepTopic = body => body } = {}) {
  const mock = await createYamlWorkflowMock(t, {
    tables: {
      taxonomy: [{ sys_id: T, name: 'Employee', active: 'true', description: 'Staff', managers: show(UC1, 'Managers'), sys_scope: 'global' }, { sys_id: T2, name: 'Other', active: 'false', managers: '', sys_scope: 'global' }],
      m2m_sp_portal_taxonomy: [{ sys_id: id('11'), taxonomy: T, sp_portal: show(id('12'), 'Employee Center'), active: 'true', order: '100' }],
      m2m_taxonomy_contributor: [{ sys_id: id('13'), taxonomy: T, contributors: show(UC2, 'Writers'), sys_scope: 'global' }],
      user_criteria: [{ sys_id: UC1, name: 'Managers', active: 'true' }, { sys_id: UC2, name: 'Writers', active: 'true' }, { sys_id: UC3, name: 'Readers', active: 'false' }],
      sp_page: [{ sys_id: PG, id: 'emp_taxonomy_topic', title: 'Topic' }],
      topic: [topic(IT, 'IT', 'IT'), topic(HW, 'Hardware', 'IT / Hardware', IT), topic(NET, 'Network', 'IT / Network', IT, { order: '200' }), topic(VPN, 'VPN', 'IT / Network / VPN', NET),
        topic(OLD, 'Old', 'IT / Old', IT, { active: 'false', order: '300' }), topic(EMPTY, 'Empty', 'Empty', '', { order: '200' }), topic(LOST, 'Lost', 'Lost', id('dead')),
        topic(SCOPED, 'Scoped', 'Scoped', '', { order: '300', sys_scope: id('99') }), topic(id('ba'), 'Spare', 'IT / Spare', IT, { order: '400' }), topic(id('bb'), 'Spare', 'Empty / Spare', EMPTY, { active: 'false' }), topic(HW2, 'Hardware', 'Hardware', '', { taxonomy: show(T2, NAMES[T2]) })],
      taxonomy_content_configuration: [
        { sys_id: CK, name: 'Knowledge', active: 'true', content_table: 'kb_knowledge', content_reference_field: 'knowledge', connected_content_table: 'm2m_connected_content', sort_field: 'short_description', content_filter: 'knowledge.workflow_state=published^EQ', conditions: 'knowledge.workflow_state=retired^EQ', category_reference_field: 'kb_category', connected_category_table: 'm2m_connected_category' },
        { sys_id: CC, name: 'Catalog Item', active: 'true', content_table: 'sc_cat_item', content_reference_field: 'catalog_item', connected_content_table: 'm2m_connected_content', sort_field: 'name', content_filter: 'catalog_item.active=true^EQ', conditions: 'catalog_item.active=false^EQ', category_reference_field: 'sc_category', connected_category_table: 'm2m_connected_category' }],
      kb_knowledge: [{ sys_id: K1a, number: 'KB0010001', short_description: 'VPN setup', latest: 'false', workflow_state: 'outdated' }, { sys_id: K1b, number: 'KB0010001', short_description: 'VPN setup', latest: 'true', workflow_state: 'published' },
        { sys_id: K2, number: 'KB0010002', short_description: 'Pagers', latest: 'true', workflow_state: 'retired' }],
      sc_cat_item: [{ sys_id: CI1, name: 'Laptop', active: 'true' }, { sys_id: CI2, name: 'Pager', active: 'false' }],
      m2m_connected_content: [link('21', HW, CC, 'catalog_item', CI1, { 'catalog_item.active': 'true' }), link('22', VPN, CK, 'knowledge', K1a, { 'knowledge.workflow_state': 'outdated' }),
        link('23', HW, CC, 'catalog_item', CI2, { 'catalog_item.active': 'false' }), link('24', OLD, CK, 'knowledge', K2, { 'knowledge.workflow_state': 'retired' }),
        link('25', HW, CC, 'catalog_item', ''), link('26', HW, CC, 'catalog_item', CI1, { 'catalog_item.active': 'true' })],
    },
    route: req => {
      if (req.method === 'POST' && req.pathname === '/api/now/table/topic') {
        const row = { ...keepTopic(req.json()), sys_id: id(`7${mock.table('topic').length}`), sys_scope: 'global' };
        mock.add('topic', row);
        return json({ result: row }, { status: 201 });
      }
      if (!req.pathname.startsWith('/api/now/stats/')) return undefined;
      // The Stats API: count rows per group, after the two filters these commands send.
      const by = req.searchParams.get('sysparm_group_by').split(','), query = req.query, value = cell => String(cell?.value ?? cell ?? '');
      const taxonomy = /topic\.taxonomy=(\w+)/.exec(query)?.[1], within = /taxonomyIN([\w,]+)/.exec(query)?.[1]?.split(',');
      const groups = new Map();
      for (const row of mock.table(req.pathname.split('/').pop()).filter(r => (!taxonomy || r['topic.taxonomy'] === taxonomy) && (!within || within.includes(r.taxonomy?.value ?? r.taxonomy)))) {
        const values = by.map(field => value(row[field])), key = values.join('|');
        groups.set(key, { values, count: (groups.get(key)?.count || 0) + 1 });
      }
      const having = req.searchParams.get('sysparm_having');
      if (having !== null) assert.equal(having, 'count^*^>^1');
      const kept = [...groups.values()].filter(group => having === null || group.count > 1);
      return json({ result: kept.map(group => ({ stats: { count: String(group.count) }, groupby_fields: by.map((field, index) => ({ field, value: group.values[index] })) })) });
    },
  });
  return { mock, run: (...args) => mock.run(['taxonomy', ...args]) };
}

test('taxonomy list, show, topic, where and audit read the tree, its content and what is wrong with it', async t => {
  const { mock, run } = await fixture(t);
  const listed = await run('list');
  assert.equal(listed.exit, 0, listed.stdout + listed.stderr);
  const employee = listed.data.taxonomies.find(item => item.sys_id === T);
  assert.deepEqual([employee.portals.map(p => p.name), employee.contributors.map(c => c.name), employee.managers.name, employee.topics], [['Employee Center'], ['Writers'], 'Managers', { active: 8, inactive: 2 }]);

  const shown = await run('show', 'Employee');
  assert.equal(shown.exit, 0, shown.stdout + shown.stderr);
  assert.deepEqual(shown.data.topics.map(node => node.name), ['IT', 'Empty', 'Scoped']);
  assert.deepEqual(shown.data.misplaced.map(node => [node.name, node.problem]), [['Lost', 'its parent topic is missing or in another taxonomy']]);
  assert.match(formatShow(shown.data), /IT: 0 \(6 with subtopics\) \[0+b1\]\n {2}Hardware: 4 \[0+b2\]\n {2}Network: 0 \(1 with subtopics\) \[0+b3\]\n {4}VPN: 1 \[0+b4\]\n {2}Old \(inactive\): 1/);

  const one = await run('topic', 'IT / Hardware');
  assert.equal(one.exit, 0, one.stdout + one.stderr);
  assert.deepEqual(one.data.connections.map(c => [c.type, c.record?.sys_id ?? null]), [['Catalog Item', CI1], ['Catalog Item', CI2], ['Catalog Item', null], ['Catalog Item', CI1]]);
  assert.match(formatTopic(one.data), /Parent: IT \[0+b1\]; order 100; template emp_taxonomy_topic[\s\S]*Catalog Item: missing record/);
  const ambiguous = await run('topic', 'Hardware');
  assert.match(ambiguous.stdout + ambiguous.stderr, /2 topics match Hardware: IT \/ Hardware \[0+b2\]; Hardware \[0+b9\]/);
  assert.equal((await run('topic', 'Hardware', '--taxonomy', 'Other')).data.topic.sys_id, HW2);

  // A KB number covers every version, so the connection made with the outdated version still counts.
  const where = await run('where', 'KB0010001');
  assert.equal(where.exit, 0, where.stdout + where.stderr);
  assert.deepEqual([where.data.record.sys_id, where.data.record.versions, where.data.connections.map(c => [c.topic.path, c.record])], [K1b, [K1a, K1b], [['IT / Network / VPN', K1a]]]);
  assert.match(formatWhere(where.data), /is connected to 1 topic\(s\):\n {2}Employee: IT \/ Network \/ VPN \[0+b4\] \(version 0+f1\)/);
  assert.equal((await run('where', K1b)).data.connections[0]?.record, K1a);
  assert.equal((await run('where', 'Laptop', '--type', 'sc_cat_item')).data.connections.length, 2);
  const untyped = await run('where', 'Laptop');
  assert.match(untyped.stdout + untyped.stderr, /needs --type[\s\S]*Content types: Knowledge, Catalog Item/);

  const audit = await run('audit', 'Employee');
  assert.equal(audit.exit, 0, audit.stdout + audit.stderr);
  const [found] = audit.data.taxonomies;
  assert.deepEqual([found.empty_topics.map(x => x.name), found.inactive_with_content.map(x => x.name), found.outdated.map(x => x.sys_id), found.missing_records.map(x => x.sys_id), found.duplicates.map(x => [x.topic.name, x.record, x.count]), found.misplaced.map(x => x.name)],
    [['IT / Spare', 'Empty', 'Scoped', 'Lost'], ['IT / Old'], [id('24'), id('23')], [id('25')], [['IT / Hardware', CI1, 2]], ['Lost']]);
  assert.match(formatAudit(audit.data), /Connections to outdated records \(2\):\n {2}IT \/ Old: Knowledge: 0+f3 \[0+f3\] \(matches Knowledge's outdated condition\)/);
  assert.equal(mock.writes().length, 0);
});

test('taxonomy writes preview without --yes, then write one record and read it back', async t => {
  let renamed = false;
  const { mock, run } = await fixture(t, { keepTopic: body => renamed ? { ...body, name: `${body.name} (copy)` } : body });
  const writes = () => mock.writes().map(r => [r.method, r.pathname.replace('/api/now/table/', ''), r.json() ?? null]);

  const preview = await run('add-topic', 'Employee', '--parent', 'IT / Network', '--name', 'Wi Fi', ...INTENT);
  assert.equal(preview.exit, 0, preview.stdout + preview.stderr);
  assert.deepEqual([preview.data.dry_run, preview.data.topic.order, preview.data.topic.template.name], [true, 200, 'emp_taxonomy_topic']);
  assert.equal(preview.data.rerun, `jsn taxonomy add-topic Employee --name 'Wi Fi' --parent 'IT / Network' --expect-scope global --expect-update-set 'Fixture Set' --yes --profile fixture`);
  assert.equal(writes().length, 0);
  const added = await run('add-topic', 'Employee', '--parent', 'IT / Network', '--name', 'Wi Fi', '--yes', ...INTENT);
  assert.equal(added.exit, 0, added.stdout + added.stderr);
  assert.deepEqual(writes(), [['POST', 'topic', { taxonomy: T, name: 'Wi Fi', parent_topic: NET, template: PG, order: 200 }]]);
  assert.match(formatWrite(added.data), /^Added topic Wi Fi \[0+711\] to Employee, under Network, order 200\.\nTemplate emp_taxonomy_topic, the parent's\./);

  const moved = await run('update-topic', 'IT / Network / VPN', '--parent', 'IT / Hardware', '--order', '50', '--yes', ...INTENT);
  assert.equal(moved.exit, 0, moved.stdout + moved.stderr);
  assert.deepEqual(writes().at(-1), ['PATCH', `topic/${VPN}`, { order: 50, parent_topic: HW }]);
  assert.deepEqual(moved.data.changes.parent_topic, { from: 'Network', to: 'Hardware' });
  await run('update-topic', VPN, '--root', '--yes', ...INTENT);
  assert.deepEqual(writes().at(-1), ['PATCH', `topic/${VPN}`, { parent_topic: '' }]);
  await run('update-topic', VPN, '--no-active', '--yes', ...INTENT);
  assert.deepEqual(writes().at(-1), ['PATCH', `topic/${VPN}`, { active: 'false' }]);

  const off = await run('update', 'Employee', '--no-active', '--managers', '', '--yes', ...INTENT);
  assert.equal(off.exit, 0, off.stdout + off.stderr);
  assert.deepEqual(writes().at(-1), ['PATCH', `taxonomy/${T}`, { active: 'false', managers: '' }]);
  assert.match(off.data.notes.join(' '), /Portals linked to it stop showing its topics/);
  const made = await run('create', '--name', 'Contractors', '--managers', 'Managers', '--yes', ...INTENT);
  assert.deepEqual([made.exit, writes().at(-1)[2]], [0, { name: 'Contractors', managers: UC1 }]);

  // Connections are data: no update set, and the latest version of an article is the one connected.
  const before = writes().length;
  assert.equal((await run('connect', 'IT / Hardware', 'KB0010002')).data.dry_run, true);
  assert.equal(writes().length, before);
  const connect = await run('connect', 'IT / Hardware', 'KB0010002', '--yes');
  assert.equal(connect.exit, 0, connect.stdout + connect.stderr);
  assert.deepEqual(writes().at(-1), ['POST', 'm2m_connected_content', { topic: HW, content_type: CK, knowledge: K2 }]);
  assert.match(connect.data.notes[0], /does not meet Knowledge's display filter/);
  const off2 = await run('disconnect', 'IT / Hardware', 'Laptop', '--type', 'Catalog Item', '--yes');
  assert.equal(off2.exit, 0, off2.stdout + off2.stderr);
  assert.deepEqual(writes().slice(-2), [['DELETE', `m2m_connected_content/${id('21')}`, null], ['DELETE', `m2m_connected_content/${id('26')}`, null]]);

  const contributor = await run('add-contributor', 'Employee', 'Readers', '--yes', ...INTENT);
  assert.deepEqual([contributor.exit, writes().at(-1), contributor.data.contributors], [0, ['POST', 'm2m_taxonomy_contributor', { taxonomy: T, contributors: UC3 }], ['Writers', UC3]]);
  await run('remove-contributor', 'Employee', 'Writers', '--yes', ...INTENT);
  assert.deepEqual(writes().at(-1), ['DELETE', `m2m_taxonomy_contributor/${id('13')}`, null]);

  // An instance that stores something else is never reported as done.
  renamed = true;
  const differs = await run('add-topic', 'Employee', '--name', 'Travel', '--yes', ...INTENT);
  assert.equal(differs.exit, 1);
  assert.match(differs.stdout + differs.stderr, /reads back different name \(Travel \(copy\)\)/);
  assert.ok(['create', 'update', 'add-topic', 'update-topic', 'connect', 'disconnect', 'add-contributor', 'remove-contributor'].every(verb => isMutationCommand({ _: ['taxonomy', verb] })));
  assert.deepEqual(['connect', 'update-topic'].map(verb => needsMutationContext({ _: ['taxonomy', verb] })), [false, true]);
});

test('taxonomy writes refuse bad input before writing anything', async t => {
  const { mock, run } = await fixture(t);
  const refusals = [
    [['add-topic', 'Employee', '--name', 'Network', ...INTENT], /already has a topic named Network \(IT \/ Network/],
    [['add-topic', 'Employee', '--parent', 'IT', '--name', 'Old', ...INTENT], /already has an inactive topic named Old .* under the same parent/],
    [['add-topic', 'Employee', '--name', 'A/B', ...INTENT], /cannot contain a slash/],
    [['add-topic', 'Employee', '--parent', 'Nowhere', '--name', 'X', ...INTENT], /Topic not found: Nowhere/],
    [['add-topic', 'Employee', '--parent', HW2, '--name', 'X', ...INTENT], /is in taxonomy Other, not Employee/],
    [['add-topic', 'Employee', '--name', 'X', '--template', 'nope', ...INTENT], /No portal page has the id nope/],
    [['update-topic', 'IT', '--parent', 'IT / Network / VPN', ...INTENT], /VPN is below IT, so the move would make a loop/],
    [['update-topic', 'IT', '--parent', 'IT', ...INTENT], /cannot be its own parent/],
    [['update-topic', 'IT / Hardware', '--parent', 'IT', ...INTENT], /Nothing to change on Hardware: it already has those values/],
    [['update-topic', 'IT / Hardware', '--root', '--parent', 'IT', ...INTENT], /--parent or --root, not both/],
    [['update-topic', 'Scoped', '--order', '5', ...INTENT], /Topic scope is unknown or differs/],
    [['update-topic', 'Empty / Spare', '--active', ...INTENT], /already has a topic named Spare \(IT \/ Spare/],
    [['update', 'Employee', '--name', 'Other', ...INTENT], /is already named Other/],
    [['connect', 'IT / Old', 'KB0010002'], /Old is inactive; content is connected only to active topics/],
    [['connect', 'IT / Network / VPN', 'KB0010001'], /already connected to VPN/],
    [['connect', 'IT / Hardware', id('ff')], /Content record not found/],
    [['connect', 'IT / Hardware', 'Laptop', '--type', 'Videos'], /No content type is named Videos/],
    [['disconnect', 'IT / Hardware', 'KB0010001'], /is not connected to Hardware/],
    [['add-contributor', 'Employee', 'Writers', ...INTENT], /Writers is already a contributor/],
    [['remove-contributor', 'Employee', 'Managers', ...INTENT], /Managers is not a contributor/],
  ];
  for (const [args, message] of refusals) {
    const result = await run(...args, '--yes');
    assert.notEqual(result.exit, 0, args.join(' '));
    assert.match(result.stdout + result.stderr, message, args.join(' '));
  }
  assert.equal(mock.writes().length, 0);
  // Bad input is refused before any taxonomy, topic or content read.
  const reads = () => mock.requests.filter(r => /\/api\/now\/table\/(taxonomy|topic|m2m_|kb_|sc_cat|sp_page|user_criteria)/.test(r.pathname)).length;
  for (const args of [['connect', 'IT / Hardware', 'KB0010002', '--order', '-1'], ['update', 'Employee', '--name', 'x'.repeat(61), ...INTENT], ['update-topic', 'IT', '--name', 'A/B', ...INTENT]]) {
    const before = reads(), result = await run(...args, '--yes');
    assert.deepEqual([result.exit !== 0, reads() - before], [true, 0], args.join(' '));
  }
});
