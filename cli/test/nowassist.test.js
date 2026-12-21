import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createYamlWorkflowMock, failure, json } from './helpers/yaml-workflow-mock.js';
import { rankedDiscoveries } from '../src/commands/find.js';
import { buildCLI } from '../src/cli.js';
import { formatInProduct, formatSet, formatToggle } from '../src/nowassist-write.js';

const id = n => n.toString(16).padStart(32, '0');
const [S1, S2, S3, S4, S5] = [1, 2, 3, 4, 5].map(id);
const [F1, F2, F3, F4] = [11, 12, 13, 14].map(id);
const [C1, C2, C3] = [21, 22, 23].map(id);
const [D1, D2, D3] = [31, 32, 33].map(id);
const [P0, P1, P3] = [40, 41, 43].map(id);
const CAP = 'sys_one_extend_capability';
const skill = (sys_id, name, extra) => ({ sys_id, name, internal_name: `${name.toLowerCase().replaceAll(' ', '_')}.${sys_id}`, description: '', state: '1', active: 'false', skill_table: CAP,
  parent: '', is_template: 'false', edited_in_nask: 'false', nap_skill_applicability: '', sys_scope: 'global', sys_updated_on: '2026-12-01 00:00:00', ...extra });
const status = (n, skill_config, active, in_product_active, in_product_roles = '') => ({ sys_id: id(60 + n), skill_config, active, in_product_active, in_mobile_active: 'false', in_product_roles, in_mobile_roles: '', sys_scope: 'global' });

async function instance(t, { deny = {}, route, tables = {}, context } = {}) {
  return createYamlWorkflowMock(t, {
    ...(context ? { context } : {}),
    tables: {
      sn_nowassist_skill_family: [{ sys_id: F1, name: 'Technology', type: 'workflow', category: '', parent: '' }, { sys_id: F2, name: 'ITSM', type: 'product', category: '', parent: F1 },
        { sys_id: F3, name: 'Resolution', type: 'feature', category: 'oob', parent: F2 }, { sys_id: F4, name: 'Mine', type: 'product', category: 'custom', parent: '' }],
      sn_nowassist_skill_config: [
        // On is the status row's active, which wins over the skill's own; with no status row the skill's own counts.
        skill(S1, 'Resolution notes', { skill_family: F3, skill_id: C1 }),
        skill(S2, 'Incident summary', { skill_family: F2, skill_id: C2 }),
        skill(S3, 'My custom', { state: '0', active: 'true', skill_family: F4, skill_id: C3, edited_in_nask: 'true', parent: S1 }),
        skill(S4, 'Dangling', { active: 'true', skill_family: id(99), skill_id: id(98) }),
        skill(S5, 'Hidden tool', { skill_family: id(97), skill_id: C3 }),
      ],
      sn_nowassist_skill_config_status: [status(1, S1, 'true', 'true', 'itil'), status(2, S2, 'true', 'false'), status(3, S3, 'false', 'false'), status(5, S5, 'true', 'false')],
      sn_ns_skill_config_ui: [{ sys_id: id(120), skill_config: S5, name: 'Hide Hidden tool' }],
      [CAP]: [{ sys_id: C1, name: 'Resolution notes', type: 'skill', active: 'true' }, { sys_id: C2, name: 'Incident summary', type: 'skill', active: 'false' }, { sys_id: C3, name: 'My custom', type: 'skill', active: 'true' }],
      sys_one_extend_capability_definition: [{ sys_id: D1, capability: C1, name: 'Notes (Azure OpenAI)', api_type: 'subflow', api: id(70), connection: id(80) },
        { sys_id: D2, capability: C1, name: 'Notes (Now LLM)', api_type: 'subflow', api: id(71), connection: '' }, { sys_id: D3, capability: C2, name: 'Summary', api_type: 'subflow', api: id(72), connection: '' }],
      sys_one_extend_definition_config: [{ sys_id: id(51), capability: C1, definition: D1, default: 'true', active: 'true' }, { sys_id: id(52), capability: C1, definition: D2, default: 'false', active: 'false' },
        { sys_id: id(53), capability: C2, definition: D3, default: 'false', active: 'true' }],
      sys_generative_ai_config: [
        { sys_id: P1, definition: D1, definition_table: 'sys_one_extend_capability_definition', name: 'Notes', state: 'draft', version: '2', active: 'true', parent: P0, model: 'gpt-5.4', prompt: 'Write notes for {{record}}', max_tokens: '500' },
        { sys_id: P0, definition: D1, definition_table: 'sys_one_extend_capability_definition', name: 'Notes', state: 'finalized', version: '1', active: 'true', parent: '', model: 'gpt-5.4', prompt: 'Notes for {{record}}', max_tokens: '500' },
        { sys_id: P3, definition: D3, definition_table: 'sys_one_extend_capability_definition', name: 'Summary', state: 'draft', version: '1', active: 'true', parent: '', model: 'llm_generic', prompt: 'Summarise', max_tokens: '' },
      ],
      sys_generative_ai_prompt_config: [{ sys_id: id(45), definition: D1, ai_config: P0, is_default: 'true', filter_type: 'default', order: '0' }],
      sys_alias: [{ sys_id: id(80), name: 'Azure OpenAI' }],
      sys_one_extend_definition_attribute: [{ sys_id: id(90), capability: C1, name: 'record', label: 'Record', type: 'input', data_type: 'glide_record', mandatory: 'true', active: 'true', definition: '', default_value: '' },
        { sys_id: id(91), capability: C1, name: 'notes', label: 'Notes', type: 'output', data_type: 'string', mandatory: 'false', active: 'true', definition: D1, default_value: '' }],
      sn_nowassist_skill_config_var_set: [{ sys_id: id(100), skill_config: S1, name: 'params', title: 'Prompt parameters', config_type: id(101), parent: '', order: '0', hide_step: 'false', sys_scope: 'global', step_completed: 'false' }],
      sn_nowassist_skill_config_type: [{ sys_id: id(101), name: 'Prompt Parameter Configuration' }],
      sn_nowassist_skill_config_var: [{ sys_id: id(102), model: id(101), element: 'tone', label: 'Tone', internal_type: 'string', default_value: 'formal', mandatory: 'false', active: 'true', order: '1' },
        { sys_id: id(103), model: id(101), element: 'length', label: 'Length', internal_type: 'integer', default_value: '200', mandatory: 'false', active: 'true', order: '2' },
        { sys_id: id(105), model: id(101), element: 'brief', label: 'Brief', internal_type: 'boolean', default_value: 'false', mandatory: 'false', active: 'true', order: '3' }],
      sys_variable_value: [{ sys_id: id(104), document: 'sn_nowassist_skill_config_var_set', document_key: id(100), variable: id(102), value: 'friendly' },
        { sys_id: id(106), document: 'sn_nowassist_skill_config_var_set', document_key: id(100), variable: id(105), value: '1' }],
      sn_nowassist_skill_config_applicability: [{ sys_id: id(110), skill_config: S1, order: '100', filter_parameters: '{"table":"incident"}' }],
      ...tables,
    },
    route(req) {
      if (route) { const spec = route(req); if (spec) return spec; }
      const table = /^\/api\/now\/table\/([a-z_0-9]+)$/.exec(req.pathname)?.[1];
      return deny[table] ? failure(deny[table]) : undefined;
    },
  });
}
const skillReads = mock => mock.requests.filter(req => req.pathname === '/api/now/table/sn_nowassist_skill_config');
const naReads = mock => mock.requests.filter(req => /\/api\/now\/table\/(sn_nowassist|sys_one_extend|sys_generative_ai|sys_variable_value|sys_alias|sys_gen_ai)/.test(req.pathname));

test('nowassist list and audit say where each skill is on and in product, under which workflow family, and what is set up wrong', async t => {
  const mock = await instance(t);
  const run = await mock.run(['nowassist', 'list']);
  assert.equal(run.exit, 0, run.stdout + run.stderr);
  const by = Object.fromEntries(run.data.skills.map(s => [s.name, s]));
  assert.deepEqual(by['Resolution notes'], { sys_id: S1, name: 'Resolution notes', internal_name: `resolution_notes.${S1}`, state: 'published', on: true, in_product: true, in_mobile: false,
    roles: { in_product: 'itil', in_mobile: '' }, family: { sys_id: F3, name: 'Resolution', path: ['Technology', 'ITSM', 'Resolution'], category: 'oob' },
    edited_in_skill_kit: false, cloned_from: null, template: false, admin_hub_override: false, runs: { table: CAP, sys_id: C1 }, scope: 'global' });
  assert.deepEqual([by['My custom'].on, by['My custom'].state, by['My custom'].edited_in_skill_kit, by['My custom'].cloned_from], [false, 'draft', true, S1]);
  assert.deepEqual([by.Dangling.on, by.Dangling.in_product, by.Dangling.family, by['Hidden tool'].admin_hub_override], [true, null, { sys_id: id(99), missing: true }, { sys_id: id(120), name: 'Hide Hidden tool' }]);
  assert.deepEqual(run.data.counts, { skills: 5, on: 4, in_product: 1, published: 4, edited_in_skill_kit: 1 });
  // Status rows are joined on the skill's raw sys_id.
  assert.equal(mock.requestsTo('GET', 'sn_nowassist_skill_config_status')[0].query, `skill_configIN${[S1, S2, S3, S4, S5].join(',')}`);
  // A family takes in the families below it; --state filters on the instance.
  const family = await mock.run(['nowassist', 'list', '--family', 'itsm', '--state', 'published']);
  assert.deepEqual(family.data.skills.map(s => s.name), ['Resolution notes', 'Incident summary']);
  assert.equal(skillReads(mock).at(-1).query, `skill_familyIN${F2},${F3}^state=1^ORDERBYname^ORDERBYsys_id`);
  assert.deepEqual(mock.writes(), []);

  // The audit checks skills that are on with no AI Admin Hub override, and dangling references on every skill.
  const audit = await mock.run(['nowassist', 'audit']);
  assert.equal(audit.exit, 0, audit.stdout + audit.stderr);
  assert.deepEqual(audit.data.findings.map(f => [f.skill, f.code]), [['Incident summary', 'on_not_in_product'], ['Incident summary', 'on_no_applicability'], ['Incident summary', 'on_capability_inactive'],
    ['Incident summary', 'on_no_default_provider'], ['Incident summary', 'on_no_final_prompt'], ['Dangling', 'no_status'], ['Dangling', 'missing_family'], ['Dangling', 'missing_capability'], ['Hidden tool', 'missing_family']]);
  assert.deepEqual(audit.data.counts, { skills: 5, on: 4, checked: 3, overridden: 1 });
  assert.match(audit.data.warnings[0], /^1 skill\(s\) that are on have an AI Admin Hub override/);
  const all = (await mock.run(['nowassist', 'audit', '--all'])).data;
  assert.deepEqual(all.findings.filter(f => f.skill === 'Hidden tool').map(f => f.code), ['missing_family', 'on_not_in_product', 'on_no_applicability', 'on_no_provider']);
  assert.deepEqual([all.counts.checked, all.by_code.missing_capability], [5, 1]);
  // An unreadable status table leaves in product unknown, never "no".
  const hidden = (await (await instance(t, { deny: { sn_nowassist_skill_config_status: 403 } })).run(['nowassist', 'list'])).data;
  assert.deepEqual([hidden.skills[0].on, hidden.skills[0].in_product, hidden.counts.in_product], [null, null, 0]);
  assert.match(hidden.warnings[0], /^sn_nowassist_skill_config_status could not be read \(HTTP 403\)/);
  // A missing, denied or malformed skill table is an error, never an empty list.
  for (const broken of [() => failure(400, 'Invalid table'), () => failure(403), () => json({ result: { nope: true } })]) {
    const out = await (await instance(t, { route: req => req.pathname === '/api/now/table/sn_nowassist_skill_config' ? broken() : undefined })).run(['nowassist', 'list']);
    assert.deepEqual([out.ok, out.exit === 0], [false, false], out.stdout);
  }
  const bad = await instance(t);
  for (const args of [['list', '--limit', '0'], ['list', '--offset', '-1'], ['list', '--family', 'a^b'], ['list', '--family', 'a,b']]) {
    const refused = await bad.run(['nowassist', ...args]);
    assert.deepEqual([refused.ok, refused.exit === 0], [false, false], args.join(' '));
  }
  assert.deepEqual(naReads(bad), []);
  assert.equal((await bad.run(['nowassist', 'list', '--family', 'Nowhere'])).ok, false);

  // A provider or capability table that cannot be read is no finding about providers, and shows as unknown.
  for (const [deny, unknown] of [[{ sys_one_extend_definition_config: 403 }, /provider|prompt/], [{ sys_one_extend_capability_definition: 403 }, /provider|prompt/], [{ sys_one_extend_capability: 403 }, /provider|prompt|capability/]]) {
    const blind = (await (await instance(t, { deny })).run(['nowassist', 'audit'])).data;
    assert.ok(!blind.findings.some(f => unknown.test(f.code)), JSON.stringify(blind.findings));
    assert.ok(blind.warnings.some(text => text.startsWith(`${Object.keys(deny)[0]} could not be read`)), Object.keys(deny)[0]);
  }
  const unread = (await (await instance(t, { deny: { sys_one_extend_definition_config: 403, sys_generative_ai_prompt_config: 403 } })).run(['nowassist', 'show', 'Resolution notes'])).data;
  assert.deepEqual([unread.providers[0].active, unread.providers[0].default, unread.providers[0].configured, unread.providers[0].prompts[1].default], [null, null, null, null]);
  assert.deepEqual(mock.writes(), []);

  const every = buildCLI().commandRegistry({ details: true });
  for (const query of ['now assist skills', 'nowassist', 'skill prompt', 'audit now assist']) {
    assert.ok(rankedDiscoveries(every, { query }).slice(0, 2).some(row => row.args[0] === 'nowassist'), query);
  }
});

test('nowassist show gives a skill\'s providers with their prompt versions, inputs, outputs, settings and applicability', async t => {
  const mock = await instance(t);
  for (const name of ['Resolution notes', `resolution_notes.${S1}`, S1]) {
    const shown = await mock.run(['nowassist', 'show', name]);
    assert.equal(shown.exit, 0, shown.stdout + shown.stderr);
    assert.equal(shown.data.skill.sys_id, S1, name);
  }
  const { data } = await mock.run(['nowassist', 'show', 'Resolution notes']);
  assert.deepEqual(data.capability, { sys_id: C1, name: 'Resolution notes', type: 'skill', active: true });
  assert.deepEqual(data.providers.map(p => [p.name, p.connection, p.active, p.default, p.prompts.map(q => [q.version, q.state, q.default, q.previous_version])]),
    [['Notes (Azure OpenAI)', { sys_id: id(80), name: 'Azure OpenAI' }, true, true, [[2, 'draft', false, P0], [1, 'finalized', true, null]]], ['Notes (Now LLM)', null, false, false, []]]);
  assert.equal(data.providers[0].prompts[0].prompt, 'Write notes for {{record}}');
  assert.deepEqual([data.inputs.map(a => [a.name, a.data_type, a.mandatory]), data.outputs.map(a => [a.name, a.provider])], [[['record', 'glide_record', true]], [['notes', D1]]]);
  // A stored value wins over the variable's default, and says which it is.
  assert.deepEqual(data.settings[0].variables.map(v => [v.name, v.value, v.set]), [['tone', 'friendly', true], ['length', '200', false], ['brief', '1', true]]);
  assert.deepEqual([data.settings[0].config_type.name, data.applicability.rules.map(r => r.filter_parameters), data.applicability.roles.in_product], ['Prompt Parameter Configuration', ['{"table":"incident"}'], 'itil']);
  assert.deepEqual(data.warnings, []);
  assert.equal(mock.requestsTo('GET', 'sys_generative_ai_config')[0].query, `definitionIN${D1},${D2}^ORDERBYname^ORDERBYDESCversion`);

  const dangling = (await mock.run(['nowassist', 'show', 'Dangling'])).data;
  assert.deepEqual(dangling.capability, { sys_id: id(98), missing: true });
  assert.deepEqual(dangling.warnings, ['This skill has no sn_nowassist_skill_config_status row, so its own Active flag says whether it is on and whether it shows in the product is unknown.',
    `Its family ${id(99)} was not found.`, `It runs the capability ${id(98)}, which was not found.`]);
  assert.deepEqual(mock.writes(), []);

  const reads = naReads(mock).length;
  for (const [name, message] of [['No such skill', /not found/], ['Name, with comma', /sys_id/]]) {
    const refused = await mock.run(['nowassist', 'show', name]);
    assert.equal(refused.ok, false, name);
    assert.match(refused.stdout + refused.stderr, message);
  }
  // The unsafe name is refused before any read; the unknown one reads only the skill table, by name then internal name.
  assert.deepEqual(naReads(mock).slice(reads).map(req => req.query), ['name=No such skill', 'internal_name=No such skill']);
  const twice = await instance(t, { tables: { sn_nowassist_skill_config: [skill(S1, 'Same'), skill(S2, 'Same')] } });
  const ambiguous = await twice.run(['nowassist', 'show', 'Same']);
  assert.equal(ambiguous.ok, false);
  assert.match(ambiguous.stdout + ambiguous.stderr, new RegExp(`${S1}.*${S2}`, 's'));
  // A child row that names another parent is the instance misreporting, not data to show.
  const crossed = await instance(t, { route: req => req.pathname.endsWith('sys_one_extend_definition_attribute') ? json({ result: [{ sys_id: id(90), capability: C2, name: 'x', type: 'input' }] }) : undefined });
  assert.equal((await crossed.run(['nowassist', 'show', 'Resolution notes'])).ok, false);
});

test('nowassist activate, deactivate, in-product and set preview, then write through AI Admin Hub and read back, inside the verified scope', async t => {
  const INTENT = ['--expect-scope', 'global', '--expect-update-set', 'Fixture Set'];
  const API = '/api/sn_nowassist_admin/now_assist_admin_console_api/util';
  const hub = { refuse: false, keep: true, noop: false, clobber: false };
  const mock = await instance(t, { route(req) {
    if (hub.noop && req.method === 'PATCH') return json({ result: {} });
    if (req.pathname !== API) return undefined;
    if (hub.noop) return json({});
    if (hub.refuse) return failure(hub.refuse, 'Skill is locked');
    const body = req.json(), rows = mock.table('sn_nowassist_skill_config_status');
    const row = rows.find(r => r.skill_config === body.skillConfigId);
    // What NAASkilConfigActivateToggler does to the status row.
    if (body.operation === 'DEACTIVATE_SKILL_CONFIG') Object.assign(row, { active: 'false', in_product_active: 'false', in_mobile_active: 'false' });
    if (body.operation === 'ACTIVATE_SKILL_CONFIG') Object.assign(row, { active: 'true' }, body.hasVarSet ? {} : { in_product_active: 'true' });
    if (hub.clobber) mock.table('sys_variable_value').find(v => v.variable === id(102)).value = '';
    if (body.operation === 'UPDATE_SKILL_CONFIG_VAR_SET' && hub.keep) {
      for (const [name, value] of Object.entries(body.skillConfigVarSetData.props)) {
        const variable = mock.table('sn_nowassist_skill_config_var').find(v => v.element === name).sys_id;
        const stored = mock.table('sys_variable_value').find(v => v.document_key === body.skillConfigVarSetId && v.variable === variable);
        const kept = value === 'true' ? '1' : value === 'false' ? '0' : value;
        if (stored) stored.value = kept; else mock.add('sys_variable_value', { sys_id: id(107), document: 'sn_nowassist_skill_config_var_set', document_key: body.skillConfigVarSetId, variable, value: kept });
      }
    }
    return json({});
  } });
  const said = run => `${run.envelope?.error}\n${run.envelope?.hint ?? ''}`;
  const calls = () => mock.requestsTo('POST', API).map(req => req.json());
  const statusWrites = () => mock.requests.filter(req => req.method === 'PATCH');

  // A preview reads only and names the verified scope and update set in its rerun.
  const preview = await mock.run(['nowassist', 'deactivate', 'Resolution notes', ...INTENT]);
  assert.equal(preview.exit, 0, preview.stdout + preview.stderr);
  assert.deepEqual([preview.data.dry_run, preview.data.writes_performed, preview.data.before], [true, false, { status: true, on: true, in_product: true, in_mobile: false }]);
  assert.equal(preview.data.rerun, `jsn nowassist deactivate ${S1} --expect-scope global --expect-update-set 'Fixture Set' --yes --profile fixture`);
  assert.match(formatToggle(preview.data), /^Preview: would deactivate Resolution notes .*Nothing was changed\.\nDeactivating also clears In Product Active and In Mobile Active\./);
  assert.deepEqual(calls(), []);

  const off = await mock.run(['nowassist', 'deactivate', 'Resolution notes', '--yes', ...INTENT]);
  assert.equal(off.exit, 0, off.stdout + off.stderr);
  assert.deepEqual([off.data.ok, off.data.after], [true, { status: true, on: false, in_product: false, in_mobile: false }]);
  // A skill with var sets is activated as AI Admin Hub does it, so In Product stays off until its guided setup.
  const on = await mock.run(['nowassist', 'activate', S1, '--yes', ...INTENT]);
  assert.deepEqual([on.exit, on.data.ok, on.data.after.on, on.data.after.in_product], [0, true, true, false]);
  assert.deepEqual(calls(), [{ operation: 'DEACTIVATE_SKILL_CONFIG', skillConfigId: S1 }, { operation: 'ACTIVATE_SKILL_CONFIG', skillConfigId: S1, hasVarSet: true }]);
  const plain = await mock.run(['nowassist', 'deactivate', 'Incident summary', '--yes', ...INTENT]);
  const again = await mock.run(['nowassist', 'activate', 'Incident summary', '--yes', ...INTENT]);
  assert.deepEqual([plain.data.ok, again.data.ok, again.data.after.in_product, calls().at(-1).hasVarSet], [true, true, true, false]);

  // Already so, not published, refused by AI Admin Hub, no intent, or a status row in another scope: nothing is sent, or the failure says so.
  const same = await mock.run(['nowassist', 'activate', 'Incident summary', '--yes', ...INTENT]);
  assert.deepEqual([same.exit, same.data.unchanged, same.data.writes_performed], [0, true, false]);
  const draft = await mock.run(['nowassist', 'activate', 'My custom', '--yes', ...INTENT]);
  assert.equal(draft.exit, 2, draft.stdout);
  assert.match(said(draft), /is draft; AI Admin Hub activates only published skills\. Nothing was changed\./);
  const bare = await mock.run(['nowassist', 'deactivate', 'Resolution notes', '--yes']);
  assert.equal(bare.exit, 2);
  assert.match(said(bare), /Noninteractive customization writes require intended scope and update set/);
  mock.table('sn_nowassist_skill_config_status').find(r => r.skill_config === S5).sys_scope = id(9);
  mock.add('sys_scope', { sys_id: id(9), scope: 'x_other', name: 'Other' });
  const crossed = await mock.run(['nowassist', 'deactivate', 'Hidden tool', ...INTENT]);
  assert.deepEqual([crossed.exit, /The status row of Hidden tool .* belongs to scope x_other, not the selected global\. Nothing was changed\./.test(said(crossed))], [2, true]);
  const crossedRow = await mock.run(['nowassist', 'in-product', 'Hidden tool', 'on', '--yes', ...INTENT]);
  assert.equal(crossedRow.exit, 2);
  assert.equal(calls().length, 4);
  hub.refuse = 422;
  const refused = await mock.run(['nowassist', 'deactivate', 'Resolution notes', '--yes', ...INTENT]);
  assert.deepEqual([refused.exit, refused.data.ok, refused.data.after.on], [1, false, true]);
  assert.match(formatToggle(refused.data), /^deactivate did not take on Resolution notes .*\nAI Admin Hub refused: .*Skill is locked/);
  hub.refuse = 401;
  assert.match((await mock.run(['nowassist', 'deactivate', 'Resolution notes', '--yes', ...INTENT])).data.error, /^HTTP 401\. AI Admin Hub answers 401 when the profile's user may not edit this skill/);
  hub.refuse = false;

  // in-product is one Table API update of the status row, read back.
  const product = await mock.run(['nowassist', 'in-product', 'Resolution notes', 'on', ...INTENT]);
  assert.match(formatInProduct(product.data), /^Preview: would set In Product Active on for Resolution notes .* on its status row \[0{30}3d\]\. Nothing was changed\.\nRerun with --yes/);
  const shown = await mock.run(['nowassist', 'in-product', 'Resolution notes', 'on', '--yes', ...INTENT]);
  assert.deepEqual([shown.exit, shown.data.ok, statusWrites().map(req => [req.pathname.split('/').pop(), req.json()])], [0, true, [[id(61), { in_product_active: 'true' }]]]);
  const mobile = await mock.run(['nowassist', 'in-product', S1, 'on', '--mobile', '--yes', ...INTENT]);
  const already = await mock.run(['nowassist', 'in-product', S1, 'on', '--mobile', '--yes', ...INTENT]);
  assert.deepEqual([mobile.data.ok, already.data.unchanged, statusWrites().map(req => req.json())], [true, true, [{ in_product_active: 'true' }, { in_mobile_active: 'true' }]]);
  // An answer of success that changed nothing is still a failure.
  hub.noop = true;
  const idle = await mock.run(['nowassist', 'deactivate', 'Resolution notes', '--yes', ...INTENT]);
  const unstored = await mock.run(['nowassist', 'in-product', 'Incident summary', 'off', '--yes', ...INTENT]);
  assert.deepEqual([idle.exit, idle.data.ok, unstored.exit, unstored.data.ok], [1, false, 1, false]);
  assert.match(formatInProduct(unstored.data), /In Product Active for Incident summary .* read back as on, not off\./);
  hub.noop = false;
  const none = await mock.run(['nowassist', 'in-product', 'Dangling', 'on', ...INTENT]);
  assert.deepEqual([none.exit, /Dangling .* has no sn_nowassist_skill_config_status row/.test(said(none))], [2, true]);

  // set names the variables AI Admin Hub saves, compares a boolean as one, and reads every value back.
  const plan = await mock.run(['nowassist', 'set', 'Resolution notes', 'tone=calm', 'length=300', 'brief=true', ...INTENT]);
  assert.equal(plan.exit, 0, plan.stdout + plan.stderr);
  assert.deepEqual(plan.data.changes.map(c => [c.name, c.before, c.value]), [['tone', 'friendly', 'calm'], ['length', null, '300'], ['brief', '1', 'true']]);
  assert.equal(plan.data.rerun, `jsn nowassist set ${S1} tone=calm length=300 brief=true --var-set ${id(100)} --expect-scope global --expect-update-set 'Fixture Set' --yes --profile fixture`);
  const set = await mock.run(['nowassist', 'set', 'Resolution notes', 'tone=calm', 'length=300', 'brief=TRUE', '--yes', ...INTENT]);
  assert.deepEqual([set.exit, set.data.ok], [0, true]);
  assert.deepEqual(calls().at(-1), { operation: 'UPDATE_SKILL_CONFIG_VAR_SET', skillConfigId: S1, skillConfigVarSetId: id(100), skillConfigVarSetData: { props: { tone: 'calm', length: '300', brief: 'true' }, step_completed: false } });
  assert.match(formatSet(set.data), /tone: "friendly" -> "calm" \(read back\)\n {2}length: null -> "300" \(read back\)\n {2}brief: "1" -> "true" \(read back\)$/);
  const kept = await mock.run(['nowassist', 'set', 'Resolution notes', 'brief=1', '--yes', ...INTENT]);
  assert.deepEqual([kept.data.unchanged, calls().length], [true, 8]);
  hub.clobber = true;
  const clobbered = await mock.run(['nowassist', 'set', 'Resolution notes', 'length=400', '--yes', ...INTENT]);
  assert.deepEqual([clobbered.exit, clobbered.data.others_changed], [1, [{ name: 'tone', before: 'calm', after: '' }]]);
  assert.match(formatSet(clobbered.data), /tone, not named, changed: "calm" -> ""\nA variable that was not named changed\.$/);
  hub.clobber = false;
  hub.keep = false;
  const lost = await mock.run(['nowassist', 'set', 'Resolution notes', 'tone=warm', '--yes', ...INTENT]);
  assert.deepEqual([lost.exit, lost.data.ok, lost.data.changes[0].after], [1, false, '']);
  for (const [args, message] of [[['brief=maybe'], /brief is a boolean: give true or false/], [['mood=happy'], /has no variable mood\.[^]*Its variables: tone, length, brief/],
    [['tone=calm', '--var-set', 'nope'], /No var set of Resolution notes .* matches "nope"/], [['tone'], /"tone" is not name=value/]]) {
    const out = await mock.run(['nowassist', 'set', 'Resolution notes', ...args, '--yes', ...INTENT]);
    assert.equal(out.exit, 2, args.join(' '));
    assert.match(said(out), message);
  }
  const noSets = await mock.run(['nowassist', 'set', 'Incident summary', 'tone=calm', ...INTENT]);
  assert.match(said(noSets), /Incident summary .* has no var sets/);
  mock.table('sn_nowassist_skill_config_var_set')[0].sys_scope = id(9);
  const foreign = await mock.run(['nowassist', 'set', 'Resolution notes', 'tone=calm', '--yes', ...INTENT]);
  assert.match(said(foreign), /Prompt parameters .* belongs to scope x_other, not the selected global/);
  assert.equal(calls().length, 10);
  // A skill with no status row gets one in global, so a selection in another scope is refused before anything is sent.
  const other = await instance(t, { context: { scope: id(9), scopeName: 'x_other', updateSetName: 'Other Set' } });
  const first = await other.run(['nowassist', 'deactivate', 'Dangling', '--yes', '--expect-scope', id(9), '--expect-update-set', 'Other Set']);
  assert.equal(first.exit, 2, first.stdout);
  assert.match(said(first), /The status row of Dangling .* belongs to scope global, not the selected x_other/);
  assert.equal(other.requestsTo('POST', API).length, 0);
});
