import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createYamlWorkflowMock, failure, json } from './helpers/yaml-workflow-mock.js';
import { formatCreate, formatUpdate } from '../src/knowledge-lifecycle.js';
import { formatKnowledgeTemplates } from '../src/knowledge-templates.js';
import { formatTemplateWrite } from '../src/knowledge-template-definitions.js';
import { isMutationCommand } from '../src/mutations.js';
import { operationOf } from '../src/capabilities.js';

const id = c => c.repeat(32);
const IT = id('1'), HR = id('2'), HOWTO = id('a'), KE = id('b'), FAQ = id('c'), NEW = id('d'), DRAFT = id('e'), LIVE = id('f'), PLAIN = id('9');
const ref = (value, display_value) => ({ value, display_value });
const template = (sys_id, article_template, child_table, active) => ({ sys_id, article_template, child_table, active, description: `${article_template} template`, meta_description_field: '' });
const field = (template, table_column, column_label, column_type, order, more = {}) => ({ sys_id: `${table_column}${order}`, article_template: ref(template, 'x'), table_column, column_label, column_type, mandatory: 'false', active: 'true', order: String(order), ...more });
const article = (sys_id, number, workflow_state, sys_class_name) => ({ sys_id, number, short_description: `Article ${number}`, workflow_state, version: '0.01', latest: 'true', kb_knowledge_base: ref(IT, 'IT'), sys_class_name, sys_created_on: '2026-12-01 00:00:00' });

async function world(t) {
  const s = { noPlugin: false, refuse: null };
  const templates = [template(HOWTO, 'How To', 'kb_template_how_to', 'true'), template(KE, 'Known Error', 'kb_template_known_error', 'true'), template(FAQ, 'FAQ', 'kb_template_faq', 'false')];
  const mock = await createYamlWorkflowMock(t, {
    tables: {
      kb_knowledge_base: [{ sys_id: HR, title: 'HR', active: 'true', kb_version: '3', article_validity: '', disable_standard_template: 'true' }, { sys_id: IT, title: 'IT', active: 'true', kb_version: '3', article_validity: '' }],
      kb_article_template_definition: [field(HOWTO, 'kb_introduction', 'Introduction', 'html', 100, { mandatory: 'true' }), field(HOWTO, 'kb_steps', 'Steps', 'integer', 200),
        field(HOWTO, 'kb_review_on', 'Review on', 'glide_date', 300), field(HOWTO, 'kb_legacy', 'Legacy', 'string', 400, { active: 'false' }),
        field(KE, 'kb_description', 'Description', 'string', 100), field(FAQ, 'kb_question', 'Question', 'html', 100)],
      // HR lists Known Error only; IT lists none, so it offers every active template.
      kb_template_m2m_knowledge_base: [{ sys_id: id('7'), kb_knowledge_base: HR, kb_article_template: KE }],
      kb_knowledge: [article(DRAFT, 'KB0010001', 'draft', 'kb_template_how_to'), article(LIVE, 'KB0010002', 'published', 'kb_template_how_to'), article(PLAIN, 'KB0010003', 'draft', 'kb_knowledge')],
      sys_dictionary: [{ sys_id: id('3'), name: 'kb_knowledge', element: 'u_kb_owner', internal_type: 'string' }],
      kb_template_how_to: [{ ...article(DRAFT, 'KB0010001', 'draft', 'kb_template_how_to'), kb_introduction: '<p>Old</p>', kb_steps: '2' }],
    },
    route: req => {
      const table = req.pathname.split('/').pop();
      const [, tableName, rowId] = req.pathname.match(/^\/api\/now\/table\/([^/]+)(?:\/([^/]+))?$/) || [];
      // The platform's insert rules make a template's table and a field's column; the mock does the same.
      if (req.method === 'GET' && tableName === 'sys_db_object' && /^name=u_kb_template_/.test(req.urlObject.searchParams.get('sysparm_query'))) {
        const name = req.urlObject.searchParams.get('sysparm_query').slice(5);
        return json({ result: s.made?.includes(name) ? [{ name, 'super_class.name': 'kb_knowledge' }] : [] });
      }
      if (req.method === 'POST' && tableName === 'kb_article_template') {
        const row = { ...template(templates.some(row => row.sys_id === id('6')) ? id('8') : id('6'), req.json().article_template, s.noTable ? '' : `u_kb_template_${req.json().article_template}`, req.json().active), description: req.json().description ?? '' };
        templates.push(row);
        if (!s.noTable) (s.made ??= []).push(row.child_table);
        return json({ result: { sys_id: row.sys_id } }, { status: 201 });
      }
      if (req.method === 'PATCH' && tableName === 'kb_article_template') {
        Object.assign(templates.find(row => row.sys_id === rowId), req.json());
        return json({ result: {} });
      }
      if (req.method === 'POST' && tableName === 'kb_article_template_definition') {
        const body = req.json(), owner = templates.find(row => row.sys_id === body.article_template);
        const row = mock.add(tableName, { ...body, ...(s.dropMandatory ? { mandatory: 'false' } : {}), sys_id: s.dropMandatory ? id('2') : id('5'), article_template: ref(owner.sys_id, owner.article_template), table_column: `u_kb_${body.column_label.toLowerCase()}` });
        mock.add('sys_dictionary', { sys_id: id('4'), name: owner.child_table, element: row.table_column, internal_type: body.column_type, mandatory: body.mandatory });
        return json({ result: { sys_id: row.sys_id } }, { status: 201 });
      }
      // The mock knows no ^OR, so the template lookup by name or table is answered here.
      if (req.method === 'GET' && table === 'kb_article_template') {
        if (s.noPlugin) return failure(400, 'Invalid table kb_article_template');
        const q = req.urlObject.searchParams.get('sysparm_query');
        const [, key, value] = q.match(/^(sys_id|child_table|article_template)=([^^]*)/) || [];
        return json({ result: templates.filter(row => !key || row[key].toLowerCase() === value.toLowerCase() || (key === 'article_template' && row.child_table === value)) });
      }
      if (s.dropText && req.method === 'PATCH' && req.pathname.includes('/kb_knowledge/')) return json({ result: {} });
      if (s.refuse && req.method !== 'GET' && req.pathname.includes('/kb_template_')) return failure(403, s.refuse);
      if (req.method === 'POST' && table === 'kb_template_how_to') {
        const row = { ...req.json(), sys_id: [NEW, id('3'), id('4')][s.inserts = (s.inserts ?? -1) + 1], number: 'KB0010009', workflow_state: 'draft', version: '0.01', valid_to: '2100-01-01', sys_class_name: table, ...s.insert };
        mock.add(table, row);
        return json({ result: { sys_id: row.sys_id } }, { status: 201 });
      }
      return undefined;
    },
  });
  const posts = () => mock.writes().filter(req => req.pathname.startsWith('/api/now/table/'));
  return { s, mock, posts, run: (...args) => mock.run(['knowledge', ...args]) };
}

test('knowledge templates lists each template\'s table and fields and the bases that offer it, as the form\'s picker does', async t => {
  const { s, mock, run } = await world(t);
  const all = await run('templates');
  assert.equal(all.exit, 0, all.stdout + all.stderr);
  const byName = Object.fromEntries(all.data.templates.map(tpl => [tpl.name, tpl]));
  // IT lists no templates, so it offers every active one; HR lists Known Error only; an inactive template is offered nowhere.
  assert.deepEqual(Object.fromEntries(Object.entries(byName).map(([name, tpl]) => [name, tpl.offered_in.map(b => `${b.title}${b.listed ? '*' : ''}`)])), { 'How To': ['IT'], 'Known Error': ['HR*', 'IT'], FAQ: [] });
  assert.deepEqual(byName['How To'].fields.map(f => [f.column, f.type, f.mandatory, f.active]), [['kb_introduction', 'html', true, true], ['kb_steps', 'integer', false, true], ['kb_review_on', 'glide_date', false, true], ['kb_legacy', 'string', false, false]]);
  assert.match(formatKnowledgeTemplates(all.data), /How To \[a{32}\] table kb_template_how_to\n {2}Introduction \(kb_introduction, html\) mandatory[\s\S]*Legacy \(kb_legacy, string\) inactive\n {2}Offered in: IT\n[\s\S]*FAQ \[c{32}\] table kb_template_faq \(inactive: the form does not offer it\)/);

  const hr = await run('templates', '--kb', 'HR');
  assert.deepEqual([hr.data.knowledge_base.lists_templates, hr.data.knowledge_base.standard, hr.data.templates.map(tpl => tpl.name)], [true, false, ['Known Error']]);
  assert.match(formatKnowledgeTemplates(hr.data), /^Templates the form offers in HR \[2{32}\], which lists its templates:\nStandard \(kb_knowledge, the Text field\): disabled for this base/);
  const one = await run('templates', 'kb_template_how_to');
  assert.deepEqual([one.exit, one.data.templates.map(tpl => tpl.sys_id)], [0, [HOWTO]]);

  for (const [args, why] of [[['templates', 'Nope'], /Article template not found: Nope/], [['templates', '--kb', 'Nope'], /Knowledge base not found/], [['templates', 'How^To'], /without \^/]]) {
    const out = await run(...args);
    assert.notEqual(out.exit, 0, args.join(' '));
    assert.match(out.stdout + out.stderr, why);
  }
  // A field row that belongs to no template read is a malformed reply, never a quiet gap.
  mock.add('kb_article_template_definition', field(id('8'), 'kb_stray', 'Stray', 'html', 1));
  const stray = await run('templates', 'How To');
  assert.equal(stray.exit, 0);
  mock.table('kb_article_template_definition').at(-1).article_template = ref(HOWTO, 'How To');
  mock.table('kb_article_template_definition').at(-1).table_column = 'Bad Column';
  assert.match((await run('templates', 'How To')).stdout, /Malformed knowledge template response/);
  s.noPlugin = true;
  assert.match((await run('templates')).stdout, /no article templates[\s\S]*com\.snc\.knowledge_advanced/);
  assert.equal(mock.writes().length, 0);
});

test('knowledge create --template and update write the template\'s fields on its own table, only with --yes, and refuse what the form would', async t => {
  const { s, mock, posts, run } = await world(t);
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'jsn-kb-template-'));
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
  const introDir = path.join(scratch, 'with space');
  fs.mkdirSync(introDir);
  const intro = path.join(introDir, 'intro.html');
  fs.writeFileSync(intro, '<p>When the mail stops.</p>');

  const preview = await run('create', '--kb', 'IT', '--template', 'How To', '--title', 'Mail', '-f', `kb_introduction=@${intro}`, '-f', 'kb_steps=3');
  assert.equal(preview.exit, 0, preview.stdout + preview.stderr);
  assert.deepEqual([preview.data.dry_run, preview.data.template.table, preview.data.write], [true, 'kb_template_how_to', { kb_knowledge_base: IT, short_description: 'Mail', kb_introduction: '<p>When the mail stops.</p>', kb_steps: '3' }]);
  assert.equal(preview.data.rerun, `jsn knowledge create --kb ${IT} --title Mail --template ${HOWTO} --field 'kb_introduction=@${intro}' --field kb_steps=3 --yes --profile fixture`);
  assert.match(formatCreate(preview.data), /^Preview: would create a draft article "Mail" in IT from the How To template \(table kb_template_how_to\); Introduction 27 characters, Steps 1 characters, Review on not set\. Nothing was changed\./);
  assert.equal(posts().length, 0);

  const made = await run('create', '--kb', 'IT', '--template', HOWTO, '--title', 'Mail', '-f', `kb_introduction=@${intro}`, '-f', 'kb_steps=3', '--yes');
  assert.equal(made.exit, 0, made.stdout + made.stderr);
  assert.deepEqual(posts().map(req => [req.pathname, req.json()]), [['/api/now/table/kb_template_how_to', { kb_knowledge_base: IT, short_description: 'Mail', kb_introduction: '<p>When the mail stops.</p>', kb_steps: '3' }]]);
  assert.deepEqual([made.data.verified, made.data.article.number], [true, 'KB0010009']);
  assert.match(formatCreate(made.data), /^Created KB0010009 "Mail" \[d{32}\] in IT from the How To template: draft/);
  // A field the instance dropped, such as one a field ACL denies, does not read back, so the create exits 1.
  s.insert = { kb_steps: '' };
  const dropped = await run('create', '--kb', 'IT', '--template', 'How To', '--title', 'Mail', '-f', 'kb_introduction=x', '-f', 'kb_steps=3', '--yes');
  assert.deepEqual([dropped.exit, dropped.data.mismatches], [1, ['kb_steps']]);
  delete s.insert;

  // Refusals write nothing: input errors send no request at all, the rest only read.
  const sent = mock.requests.length;
  for (const args of [['--kb', 'IT', '--title', 'x', '-f', 'kb_steps=1'], ['--kb', 'IT', '--template', 'How To', '--title', 'x', '--text-file', intro],
    ['--kb', 'IT', '--template', 'How^To', '--title', 'x'], ['--kb', 'IT', '--template', 'How To', '--title', 'x', '-f', 'bad name=1'], ['--kb', 'IT', '--template', 'How To', '--title', 'x', '-f', `kb_steps=@${path.join(scratch, 'missing')}`]]) {
    assert.notEqual((await run('create', ...args, '--yes')).exit, 0, args.join(' '));
  }
  assert.equal(mock.requests.length, sent);
  const writes = posts().length;
  for (const [args, why] of [[['--template', 'FAQ'], /FAQ template is inactive/], [['--kb', 'HR', '--template', 'How To', '-f', 'kb_introduction=x'], /HR lists its templates and How To is not one of them/],
    [['--template', 'How To'], /makes Introduction \(kb_introduction\) mandatory/], [['--template', 'How To', '-f', 'kb_introduction=x', '-f', 'kb_nope=1'], /kb_nope is not a field of the How To template/],
    [['--template', 'How To', '-f', 'kb_introduction=x', '-f', 'kb_legacy=1'], /Legacy \(kb_legacy\) is inactive/], [['--template', 'How To', '-f', 'kb_introduction=x', '-f', 'kb_steps=three'], /Steps \(kb_steps\) takes a whole number/],
    [['--template', 'How To', '-f', 'kb_introduction=x', '-f', 'kb_review_on=21/12/2026'], /takes a date as YYYY-MM-DD/], [['--template', 'Nope'], /Article template not found/]]) {
    const out = await run('create', ...(args[0] === '--kb' ? args : ['--kb', 'IT', ...args]), '--title', 'x', '--yes');
    assert.notEqual(out.exit, 0, args.join(' '));
    assert.match(out.stdout + out.stderr, why, args.join(' '));
  }
  assert.equal(posts().length, writes);

  // update: a PATCH of a draft on its template table, preview first; a published, Standard or emptied-mandatory change is refused.
  const change = await run('update', 'KB0010001', '-f', 'kb_steps=5', '--title', 'Mail v2');
  assert.deepEqual([change.exit, change.data.dry_run, change.data.write], [0, true, { short_description: 'Mail v2', kb_steps: '5' }]);
  assert.match(formatUpdate(change.data), /^Preview: would set title "Mail v2", Steps \(1 characters\) on KB0010001 v0\.01 "Article KB0010001" \[e{32}\], made from the How To template\. Nothing was changed\./);
  assert.equal(posts().length, writes);
  const changed = await run('update', DRAFT, '-f', 'kb_steps=5', '--title', 'Mail v2', '--yes');
  assert.equal(changed.exit, 0, changed.stdout + changed.stderr);
  assert.deepEqual(posts().slice(writes).map(req => [req.method, req.pathname, req.json()]), [['PATCH', `/api/now/table/kb_template_how_to/${DRAFT}`, { short_description: 'Mail v2', kb_steps: '5' }]]);
  assert.deepEqual([changed.data.verified, mock.table('kb_template_how_to').find(r => r.sys_id === DRAFT).kb_introduction], [true, '<p>Old</p>']);
  for (const [args, why] of [[['KB0010002', '-f', 'kb_steps=1'], /KB0010002 version 0\.01 is published; update edits drafts only[\s\S]*jsn knowledge checkout KB0010002/],
    [['KB0010003', '-f', 'kb_steps=1'], /uses the Standard template, which has no template fields/], [['KB0010001', '-f', 'kb_introduction= '], /makes Introduction \(kb_introduction\) mandatory/],
    [['KB0010001', '--text-file', intro], /was made from the How To template, so its body is in the template's fields/], [['KB0010001'], /Name something to change/]]) {
    const out = await run('update', ...args, '--yes');
    assert.notEqual(out.exit, 0, args.join(' '));
    assert.match(out.stdout + out.stderr, why, args.join(' '));
  }
  // A Text the instance did not keep reads back empty, so the update exits 1.
  s.dropText = true;
  const lost = await run('update', 'KB0010003', '--text-file', intro, '--yes');
  assert.deepEqual([lost.exit, lost.data.mismatches], [1, ['Text']]);
  s.refuse = 'You do not have permission to contribute to this knowledge base.';
  assert.match((await run('update', 'KB0010001', '-f', 'kb_steps=1', '--yes')).stdout, /The instance refused the change: .*permission to contribute/);
  assert.equal(posts().length, writes + 3, 'only the two updates that passed checks and the one the instance refused were sent');
});

test('knowledge template-create, template-update and template-field write the rows the form saves, in a capture update set, and read back what the platform made', async t => {
  const { s, mock, run } = await world(t);
  const writes = () => mock.writes().filter(req => req.pathname.startsWith('/api/now/table/kb_article_template'));
  const capture = ['--expect-scope', 'global', '--expect-update-set', 'Fixture Set'];
  // Template rows are application files, so these need an intended update set; article writes do not.
  assert.notEqual((await run('template-create', 'troubleshooting', '--yes')).exit, 0);
  assert.equal(writes().length, 0);
  const preview = await run('template-create', 'troubleshooting', '--description', 'Symptom, cause, fix', '--inactive', ...capture);
  assert.equal(preview.exit, 0, preview.stdout + preview.stderr);
  assert.deepEqual([preview.data.dry_run, preview.data.table, preview.data.write], [true, 'u_kb_template_troubleshooting', { article_template: 'troubleshooting', description: 'Symptom, cause, fix', active: 'false' }]);
  assert.match(formatTemplateWrite('create', preview.data), /^Preview: would create template troubleshooting, with table u_kb_template_troubleshooting extending kb_knowledge, inactive\. Nothing was changed\.\nThe platform makes the table or column itself\. Neither can be deleted/);
  assert.match(preview.data.rerun, /--inactive --expect-scope global --expect-update-set 'Fixture Set' --yes/);
  assert.equal(writes().length, 0);
  const made = await run('template-create', 'troubleshooting', '--description', 'Symptom, cause, fix', '--inactive', ...capture, '--yes');
  assert.deepEqual([made.exit, made.data.verified, made.data.table, writes().map(req => req.json())], [0, true, 'u_kb_template_troubleshooting', [preview.data.write]]);
  for (const [args, why] of [[['Trouble Shooting'], /only lowercase letters/], [['troubleshooting'], /named troubleshooting exists/]]) {
    const out = await run('template-create', ...args, ...capture, '--yes');
    assert.notEqual(out.exit, 0, args.join(' '));
    assert.match(out.stdout + out.stderr, why);
  }
  // A rule that made no table is never reported as done.
  s.noTable = true;
  const tableless = await run('template-create', 'broken', ...capture, '--yes');
  assert.deepEqual([tableless.exit, tableless.data.mismatches], [1, ['table (none was made)']]);

  const on = await run('template-update', 'troubleshooting', '--active', ...capture, '--yes');
  assert.deepEqual([on.exit, on.data.verified, writes().at(-1).method, writes().at(-1).json()], [0, true, 'PATCH', { active: 'true' }]);
  assert.match((await run('template-update', 'troubleshooting', '--active', ...capture, '--yes')).stdout, /already has those values/);

  const sent = writes().length;
  const field = await run('template-field', 'troubleshooting', 'Symptom', '--type', 'html', '--mandatory', '--order', '100', ...capture, '--yes');
  assert.equal(field.exit, 0, field.stdout + field.stderr);
  assert.deepEqual([field.data.action, field.data.column, field.data.verified, writes().at(-1).json()],
    ['create', 'u_kb_symptom', true, { article_template: id('6'), column_label: 'Symptom', column_type: 'html', mandatory: 'true', active: 'true', order: '100' }]);
  // The column is named as the platform names it: u_kb_, the label in lower case, each run of other characters one underscore.
  assert.equal((await run('template-field', 'troubleshooting', 'Root  cause (why)', '--type', 'html', ...capture)).data.column, 'u_kb_root_cause_why');
  s.dropMandatory = true;
  const kept = await run('template-field', 'troubleshooting', 'Impact', '--type', 'string', '--mandatory', ...capture, '--yes');
  assert.deepEqual([kept.exit, kept.data.mismatches], [1, ['mandatory']]);
  delete s.dropMandatory;
  const change = await run('template-field', 'troubleshooting', 'symptom', '--no-mandatory', '--order', '50', ...capture);
  assert.deepEqual([change.data.action, change.data.write], ['update', { mandatory: 'false', order: '50' }]);
  assert.match(formatTemplateWrite('field', change.data), /^Preview: would change field symptom \(u_kb_symptom\) of the troubleshooting template: mandatory "false", order "50"\. Nothing was changed\./);
  const changed = await run('template-field', 'troubleshooting', 'symptom', '--no-mandatory', '--order', '50', ...capture, '--yes');
  assert.deepEqual([changed.exit, changed.data.verified, writes().at(-1).method], [0, true, 'PATCH']);
  for (const [args, why] of [[['Symptom', '--type', 'string'], /Symptom is html; a field's type cannot change/], [['Cause'], /has no field Cause, and a new field needs --type/],
    [['Owner', '--type', 'string'], /kb_knowledge already has a column u_kb_owner/], [['Symptom', '--order', '50'], /already has those values/]]) {
    const out = await run('template-field', 'troubleshooting', ...args, ...capture, '--yes');
    assert.notEqual(out.exit, 0, args.join(' '));
    assert.match(out.stdout + out.stderr, why, args.join(' '));
  }
  assert.equal(writes().length, sent + 3);
  assert.deepEqual(['template-create', 'template-update', 'template-field'].map(verb => isMutationCommand({ _: ['knowledge', verb] })), [true, true, true]);
  assert.deepEqual([operationOf({ _: ['knowledge', 'template-field'], type: 'html' }), operationOf({ _: ['knowledge', 'template-field'] })], ['create', 'update']);
});
