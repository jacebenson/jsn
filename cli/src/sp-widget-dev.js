// Widget development: pull a widget to files, edit its option schema, check every instance's options against its
// widget's schema, run a widget's server script, and clone a widget as the platform's Clone Widget action does.
import fs from 'node:fs';
import path from 'node:path';
import { errAPI, errUsage, errUsageHint } from './errors.js';
import { NOTHING, WIDGET_FILES, checkSchema, inScope, patchVerified, refuseBase } from './sp-portal-write.js';
import { CAP, SYS_ID, byId, findWidget, pagesOfColumns, raw, read, readAll, readChildren, readIn } from './sp-portal.js';

export async function pullWidget(sdk, argv) {
  const widget = await findWidget(sdk, argv.widget, ['id', 'name', 'servicenow', ...WIDGET_FILES.map(([field]) => field)]);
  const dir = path.resolve(String(argv.dir ?? (raw(widget.id) || raw(widget.sys_id))));
  if (fs.existsSync(dir) && !fs.statSync(dir).isDirectory()) throw errUsage(`${dir} is a file, not a folder. Nothing was written.`);
  const files = WIDGET_FILES.map(([field, name]) => ({ field, file: path.join(dir, name), text: raw(widget[field]) }));
  const there = files.filter(f => fs.existsSync(f.file));
  if (there.length && !argv.force) throw errUsageHint(`${there.length} of the files are already in ${dir}: ${there.map(f => path.basename(f.file)).join(', ')}. Nothing was written.`, 'Add --force to overwrite them, or pull into another --dir.');
  fs.mkdirSync(dir, { recursive: true });
  for (const f of files) fs.writeFileSync(f.file, f.text);
  return { widget: { sys_id: raw(widget.sys_id), id: raw(widget.id), name: raw(widget.name), base: raw(widget.servicenow) === 'true' }, dir,
    files: files.map(f => ({ part: f.field, file: f.file, characters: f.text.length })), overwritten: there.map(f => f.file) };
}

// ── Option schema ───────────────────────────────────────────────────────────

export const OPTION_TYPES = ['string', 'integer', 'boolean', 'choice', 'reference', 'field_list', 'field_name', 'glide_list', 'glyphicon', 'json', 'translated_html'];

function parseOptionFlag(text) {
  let option;
  try { option = JSON.parse(String(text)); } catch (error) { throw errUsage(`--option is not valid JSON: ${error.message}. ${NOTHING}`); }
  if (!option || typeof option !== 'object' || Array.isArray(option)) throw errUsage(`--option must be one JSON object, such as '{"name":"max","type":"integer","label":"Maximum"}'. ${NOTHING}`);
  if (typeof option.name !== 'string' || !/^[A-Za-z_]\w*$/.test(option.name)) throw errUsage(`Each --option needs a name of letters, digits and underscores. ${NOTHING}`);
  if (!OPTION_TYPES.includes(option.type)) throw errUsage(`Option ${option.name} needs a type, one of ${OPTION_TYPES.join(', ')}. ${NOTHING}`);
  if (option.label !== undefined && typeof option.label !== 'string') throw errUsage(`Option ${option.name}'s label must be text. ${NOTHING}`);
  if (option.type === 'choice' && !(Array.isArray(option.choices) && option.choices.length && option.choices.every(c => c && typeof c === 'object' && 'value' in c)))
    throw errUsage(`Choice option ${option.name} needs choices, a list of { "label": ..., "value": ... }. ${NOTHING}`);
  if (option.type === 'reference' && typeof option.value_table !== 'string' && typeof option.reference_table !== 'string' && typeof option.ed?.reference !== 'string')
    throw errUsage(`Reference option ${option.name} needs the table it points at, as the platform's editor writes it: "ed": { "reference": "<table>" }. ${NOTHING}`);
  return option;
}

export async function planSchemaSet(sdk, argv, context) {
  const adds = [].concat(argv.option ?? []).map(parseOptionFlag), removes = [].concat(argv.remove ?? []).map(String);
  if (!adds.length && !removes.length) throw errUsage(`Give --option '<json>' to add or replace an option, or --remove <name>. ${NOTHING}`);
  const twice = [...adds.map(o => o.name), ...removes].find((name, i, all) => all.indexOf(name) !== i);
  if (twice) throw errUsage(`Option ${twice} is named twice. ${NOTHING}`);
  const widget = await findWidget(sdk, argv.widget, ['id', 'name', 'servicenow']);
  refuseBase(widget);
  inScope(context, widget, `Widget ${raw(widget.id) || raw(widget.name)}`);
  const text = raw(widget.option_schema);
  let schema;
  try { schema = text.trim() ? checkSchema(text, 'The widget\'s option schema') : []; }
  catch { throw errUsage(`Widget ${raw(widget.id) || raw(widget.name)} has an option schema that is not a JSON array of named options; fix it with spwidgets update --option-schema. ${NOTHING}`); }
  const missing = removes.filter(name => !schema.some(o => o.name === name));
  if (missing.length) throw errUsage(`The widget has no option ${missing.join(', ')} to remove. ${NOTHING}`);
  const next = schema.filter(o => !removes.includes(o.name)).map(o => adds.find(a => a.name === o.name) ?? o);
  next.push(...adds.filter(a => !schema.some(o => o.name === a.name)));
  const shown = o => o ? JSON.stringify(o) : '';
  const changes = [...new Set([...schema, ...next].map(o => o.name))].flatMap(name => {
    const from = shown(schema.find(o => o.name === name)), to = shown(next.find(o => o.name === name));
    return from === to ? [] : [{ field: `option ${name}`, from, to }];
  });
  const body = { option_schema: text.includes('\n') ? JSON.stringify(next, null, 2) : JSON.stringify(next) };
  const label = raw(widget.id) || raw(widget.name), id = raw(widget.sys_id);
  return { target: `widget ${label}`, data: { widget: { sys_id: id, id: raw(widget.id), name: raw(widget.name) }, options: next.map(o => o.name) }, changes,
    write: async () => { await patchVerified(sdk, 'sp_widget', id, body, `Widget ${label}`); return {}; } };
}

// ── Options audit ───────────────────────────────────────────────────────────

export const OPTION_CHECKS = {
  unknown_option: 'Options the widget\'s schema and field list do not declare',
  wrong_type: 'Option values that do not fit the option\'s type (integer, boolean, choice, reference)',
  missing_required: 'Options the schema marks required that are not set',
  unreadable: 'Instances whose options, or whose widget\'s schema, are not valid JSON, or whose widget is missing',
};

export function typeProblem(option, value) {
  const text = String(value);
  if (text === '') return null;
  if (option.type === 'integer' && !/^-?\d+$/.test(text.trim())) return 'a whole number';
  if (option.type === 'boolean' && !['true', 'false'].includes(text)) return 'true or false';
  if (option.type === 'choice' && Array.isArray(option.choices) && !option.choices.some(c => String(c?.value) === text)) return `one of ${option.choices.map(c => c?.value).join(', ')}`;
  if (option.type === 'reference' && !SYS_ID.test(text)) return 'a sys_id';
  return null;
}

export function checkInstance(instance, widget) {
  const found = [];
  let schema;
  try { schema = raw(widget.option_schema).trim() ? JSON.parse(raw(widget.option_schema)) : []; if (!Array.isArray(schema)) throw new Error(); }
  catch { return [{ check: 'unreadable', detail: 'the widget\'s option schema is not a JSON array' }]; }
  let params = {};
  const text = raw(instance.widget_parameters).trim();
  try { params = text ? JSON.parse(text) : {}; if (!params || typeof params !== 'object' || Array.isArray(params)) throw new Error(); }
  catch { return [{ check: 'unreadable', detail: 'widget_parameters is not a JSON object' }]; }
  const fields = new Set(raw(widget.field_list).split(',').map(f => f.trim()).filter(Boolean));
  const named = new Map(schema.filter(o => o && typeof o.name === 'string').map(o => [o.name, o]));
  const value = key => { const v = params[key]; return v && typeof v === 'object' && 'value' in v ? v.value : v; };
  for (const key of Object.keys(params)) {
    if (!named.has(key) && !fields.has(key)) found.push({ check: 'unknown_option', option: key, value: value(key) });
    else if (named.has(key) && value(key) !== undefined && value(key) !== null) {
      const expected = typeProblem(named.get(key), value(key));
      if (expected) found.push({ check: 'wrong_type', option: key, value: value(key), expected });
    }
  }
  for (const [name, option] of named) {
    if (option.required === true && [undefined, null, ''].includes(value(name)) && [undefined, null, ''].includes(option.default_value)) found.push({ check: 'missing_required', option: name });
  }
  return found;
}

export async function auditOptions(sdk, { widget, limit = 10, cap = CAP } = {}) {
  const only = widget ? await findWidget(sdk, widget, ['id', 'name']) : null;
  const { rows: instances, truncated } = await readAll(sdk, 'sp_instance', only ? `sp_widget=${raw(only.sys_id)}` : 'sp_widgetISNOTEMPTY', ['sp_widget', 'widget_parameters', 'sp_column', 'title'], cap);
  if (only && instances.some(i => raw(i.sp_widget) !== raw(only.sys_id))) throw errAPI(200, `Malformed sp_instance response: an instance of another widget came back for ${raw(only.id) || raw(only.name)}.`);
  const widgets = only ? new Map([[raw(only.sys_id), only]]) : byId(await readIn(sdk, 'sp_widget', 'sys_id', instances.map(i => raw(i.sp_widget)), ['id', 'name', 'option_schema', 'field_list']));
  const problems = instances.flatMap(instance => {
    const w = widgets.get(raw(instance.sp_widget));
    const found = w ? checkInstance(instance, w) : [{ check: 'unreadable', detail: 'its widget is missing or unreadable' }];
    return found.map(p => ({ ...p, instance: raw(instance.sys_id), title: raw(instance.title) || null, widget: w ? raw(w.id) || raw(w.name) : raw(instance.sp_widget), column: raw(instance.sp_column) }));
  });
  const checks = Object.fromEntries(Object.keys(OPTION_CHECKS).map(check => [check, problems.filter(p => p.check === check)]));
  const sampled = Object.values(checks).flatMap(list => list.slice(0, limit));
  const pageOf = await pagesOfColumns(sdk, [...new Set(sampled.map(p => p.column).filter(Boolean))]);
  const pages = byId(await readIn(sdk, 'sp_page', 'sys_id', [...pageOf.values()], ['id']));
  const where = p => raw(pages.get(pageOf.get(p.column))?.id) || null;
  return { instances_checked: instances.length, truncated, ...(only ? { widget: { sys_id: raw(only.sys_id), id: raw(only.id), name: raw(only.name) } } : {}),
    checks: Object.fromEntries(Object.entries(checks).map(([check, list]) => [check, { description: OPTION_CHECKS[check], count: list.length,
      sample: list.slice(0, limit).map(({ column, check: _, ...p }) => ({ ...p, page: where({ column }) })), has_more: list.length > limit }])) };
}

export function formatOptionsAudit(data) {
  const lines = [`Checked ${data.instances_checked} widget instances${data.widget ? ` of ${data.widget.id || data.widget.name}` : ''}${data.truncated ? `; stopped at ${data.instances_checked}, so later instances were not checked` : ''}.`];
  for (const [check, { description, count, sample, has_more }] of Object.entries(data.checks)) {
    lines.push('', `${check}: ${count}  (${description})`);
    for (const p of sample) lines.push(`  ${p.instance}  ${p.widget}${p.page ? ` on ${p.page}` : ''}${p.option ? `  ${p.option}` : ''}${p.value !== undefined ? `=${JSON.stringify(p.value)}` : ''}${p.expected ? ` (expected ${p.expected})` : ''}${p.detail ? `  ${p.detail}` : ''}`);
    if (has_more) lines.push(`  ... ${count - sample.length} more; raise --limit`);
  }
  return lines.join('\n');
}

// ── Run a server script ─────────────────────────────────────────────────────

const literal = value => JSON.stringify(value).replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
const MARK = 'JSN_SPW_RUN:';

export function runScript(spec) {
  return `(function () {
  var spec = ${literal(spec)};
  var w = new GlideRecord('sp_widget');
  if (!w.get(spec.widget)) { gs.print('${MARK}' + JSON.stringify({ missing: true })); return; }
  var data = {};
  var ev = new GlideScopedEvaluator();
  ev.putVariable('data', data);
  ev.putVariable('options', spec.options);
  ev.putVariable('input', spec.input);
  ev.putVariable('$sp', new GlideSPScriptable());
  var error = null;
  try { ev.evaluateScript(w, 'script', null); } catch (e) { error = String(e); }
  var out;
  try { out = JSON.stringify({ widget: w.getUniqueValue(), data: data, error: error }); }
  catch (e) { out = JSON.stringify({ widget: w.getUniqueValue(), data: null, error: error || ('data is not JSON: ' + e) }); }
  gs.print('${MARK}' + out);
})();`;
}

export async function runWidget(sdk, argv, context) {
  if (argv.input !== undefined && argv.inputFile !== undefined) throw errUsage('Give --input or --input-file, not both. Nothing was run.');
  let input = null;
  let inputText = argv.input;
  if (argv.inputFile !== undefined) {
    try { inputText = fs.readFileSync(path.resolve(String(argv.inputFile)), 'utf-8'); } catch (error) { throw errUsage(`--input-file could not be read: ${argv.inputFile} (${error.code || error.message}). Nothing was run.`); }
  }
  if (inputText !== undefined) {
    try { input = JSON.parse(String(inputText)); } catch (error) { throw errUsage(`--input is not valid JSON: ${error.message}. Nothing was run.`); }
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw errUsage('--input must be a JSON object, as a client\'s server.get() sends. Nothing was run.');
  }
  const widget = await findWidget(sdk, argv.widget, ['id', 'name']);
  let schema;
  try { schema = raw(widget.option_schema).trim() ? JSON.parse(raw(widget.option_schema)) : []; if (!Array.isArray(schema)) schema = []; } catch { schema = []; }
  const names = new Set([...schema.map(o => o?.name), ...raw(widget.field_list).split(',').map(f => f.trim())].filter(Boolean));
  const options = Object.fromEntries(schema.filter(o => o && o.name && o.default_value !== undefined && o.default_value !== '').map(o => [o.name, String(o.default_value)]));
  for (const pair of [].concat(argv.option ?? [])) {
    const at = String(pair).indexOf('=');
    if (at < 1) throw errUsage('--option takes name=value. Nothing was run.');
    const name = String(pair).slice(0, at).trim();
    if (!names.has(name)) throw errUsageHint(`Widget ${raw(widget.id) || raw(widget.name)} has no option ${name}. Nothing was run.`, names.size ? `Its options: ${[...names].join(', ')}` : 'It declares no options.');
    options[name] = String(pair).slice(at + 1);
  }
  const id = raw(widget.sys_id);
  const output = String(await sdk.executeScript(runScript({ widget: id, options, input }), context?.application_id || 'global', { finished: new RegExp(`${MARK}\\{`) }));
  const line = output.match(new RegExp(`${MARK}(\\{[^\\r\\n]*\\})`));
  let out;
  try { out = JSON.parse(line?.[1]); } catch { out = null; }
  if (!out || out.missing || out.widget !== id) throw errAPI(200, `Running widget ${raw(widget.id) || raw(widget.name)} returned no result${out?.missing ? ': the widget was not found' : ''}.`);
  const log = output.split(/\r?\n/).filter(l => l.trim() && !l.includes(MARK)).map(l => l.replace(/^\*\*\* Script: /, ''));
  const errors = [out.error, ...log.filter(l => /^(Script execution error|Evaluator: |\w*Error\b:)/.test(l))].filter(Boolean);
  return { widget: { sys_id: id, id: raw(widget.id), name: raw(widget.name) }, options, input, data: out.data, log, errors };
}

// ── Clone ───────────────────────────────────────────────────────────────────

const CLONE_MARK = 'JSN_SPW_CLONE:';

// The platform's Clone Widget action (sys_ui_action copy_widget on sp_widget), with the new id and name set before the insert.
export function cloneScript(spec) {
  return `(function () {
  var spec = ${literal(spec)};
  var w = new GlideRecord('sp_widget');
  if (!w.get(spec.source)) { gs.print('${CLONE_MARK}' + JSON.stringify({ missing: true })); return; }
  var oldId = w.getUniqueValue();
  w.sys_scope = spec.scope;
  w.sys_policy = '';
  w.name = spec.name;
  w.id = spec.id;
  w.servicenow = false;
  w.internal = false;
  var newId = w.insert();
  if (!newId) { gs.print('${CLONE_MARK}' + JSON.stringify({ failed: true })); return; }
  var deps = 0, pros = 0;
  var dep = new GlideRecord('m2m_sp_widget_dependency');
  dep.query('sp_widget', oldId);
  while (dep.next()) { dep.sp_widget = newId; if (dep.insert()) deps++; }
  var pro = new GlideRecord('m2m_sp_ng_pro_sp_widget');
  pro.query('sp_widget', oldId);
  while (pro.next()) { pro.sp_widget = newId; if (pro.insert()) pros++; }
  new global.SPWidgetCloneUtils().createCloneRelationship(oldId, newId);
  gs.print('${CLONE_MARK}' + JSON.stringify({ widget: newId, dependencies: deps, providers: pros }));
})();`;
}

// As SPWidgetCloneUtils.isServiceNowWidget: base when flagged, or when its package is a ServiceNow plugin or app.
const isBase = widget => raw(widget.servicenow) === 'true' || /^(sn_|com\.)/.test(raw(widget['sys_package.source']));

export async function planClone(sdk, argv, context) {
  const name = argv.name === undefined ? undefined : String(argv.name).trim();
  if (name !== undefined && (!name || name.length > 40)) throw errUsage(`--name must be 1 to 40 characters. ${NOTHING}`);
  const newId = argv.id === undefined ? '' : String(argv.id).trim();
  if (argv.id !== undefined && !/^[A-Za-z0-9][\w.-]{0,39}$/.test(newId)) throw errUsage(`--id must be 1 to 40 letters, digits, dots, hyphens or underscores. ${NOTHING}`);
  const scope = raw(context?.application_id);
  if (!SYS_ID.test(scope) && scope !== 'global') throw errUsage(`The capture context names no application to clone into. ${NOTHING}`);
  const source = await findWidget(sdk, argv.widget, ['id', 'name', 'servicenow', 'sys_package.source']);
  if (newId && (await read(sdk, 'sp_widget', `id=${newId}`, ['id'], 1)).length) throw errUsageHint(`A widget already has the id ${newId}. ${NOTHING}`, `See it: jsn spwidgets show ${newId} --identifier-field id`);
  const sourceId = raw(source.sys_id), cloneName = name ?? `Copy of ${raw(source.name)}`.slice(0, 40);
  const deps = await readChildren(sdk, 'm2m_sp_widget_dependency', 'sp_widget', sourceId, ['sp_dependency'], 200);
  const pros = await readChildren(sdk, 'm2m_sp_ng_pro_sp_widget', 'sp_widget', sourceId, ['sp_angular_provider'], 200);
  const depNames = byId(await readIn(sdk, 'sp_dependency', 'sys_id', deps.map(d => raw(d.sp_dependency)), ['name']));
  const proNames = byId(await readIn(sdk, 'sp_angular_provider', 'sys_id', pros.map(p => raw(p.sp_angular_provider)), ['name']));
  const templates = await readChildren(sdk, 'sp_ng_template', 'sp_widget', sourceId, ['id'], 200);
  const base = isBase(source);
  const [parentRel] = base ? [] : await read(sdk, 'sp_rel_widget_clone', `child=${sourceId}`, ['parent', 'child'], 1);
  if (parentRel && raw(parentRel.child) !== sourceId) throw errAPI(200, `Malformed sp_rel_widget_clone response for ${sourceId}. ${NOTHING}`);
  const relation = base ? 'records the source as the base widget it was cloned from' : parentRel ? 'copies the source\'s link to the base widget it was cloned from' : null;
  const label = raw(source.id) || raw(source.name);
  const changes = [{ field: 'widget', from: '', to: `${cloneName}${newId ? ` (${newId})` : ' (no id, as the platform leaves it)'}` },
    ...deps.map(d => ({ field: 'dependency', from: '', to: raw(depNames.get(raw(d.sp_dependency))?.name) || raw(d.sp_dependency) })),
    ...pros.map(p => ({ field: 'angular provider', from: '', to: raw(proNames.get(raw(p.sp_angular_provider))?.name) || raw(p.sp_angular_provider) })),
    ...(relation ? [{ field: 'clone record', from: '', to: relation }] : [])];
  const data = { source: { sys_id: sourceId, id: raw(source.id), name: raw(source.name), base }, clone: { id: newId || null, name: cloneName, scope },
    dependencies: deps.length, providers: pros.length, templates_not_copied: templates.map(t => raw(t.id)) };
  return { target: `a clone of widget ${label}`, data, changes, write: async () => {
    const output = String(await sdk.executeScript(cloneScript({ source: sourceId, scope, name: cloneName, id: newId }), 'global', { finished: new RegExp(`${CLONE_MARK}\\{`) }));
    let out;
    try { out = JSON.parse(output.match(new RegExp(`${CLONE_MARK}(\\{[^\\r\\n]*\\})`))?.[1]); } catch { out = null; }
    if (!out || !SYS_ID.test(String(out.widget))) throw errAPI(200, `Cloning widget ${label} returned no new widget${out?.missing ? ': the source was not found' : ''}. Check before trying again: jsn spwidgets list --query "name=${cloneName}"`);
    const made = out.widget;
    const [row] = await read(sdk, 'sp_widget', `sys_id=${made}`, ['id', 'name', 'sys_scope', 'servicenow'], 1);
    const links = async (table, field) => (await readChildren(sdk, table, 'sp_widget', made, [field], 200)).length;
    const [madeDeps, madePros] = [await links('m2m_sp_widget_dependency', 'sp_dependency'), await links('m2m_sp_ng_pro_sp_widget', 'sp_angular_provider')];
    const rel = relation ? await read(sdk, 'sp_rel_widget_clone', `child=${made}`, ['parent', 'child'], 1) : [];
    const differ = [!row || raw(row.sys_id) !== made ? 'the widget' : null, row && raw(row.id) !== newId ? 'id' : null, row && raw(row.name) !== cloneName ? 'name' : null,
      row && raw(row.sys_scope) !== scope ? 'scope' : null, row && raw(row.servicenow) === 'true' ? 'base flag' : null,
      madeDeps !== deps.length ? 'dependencies' : null, madePros !== pros.length ? 'providers' : null, relation && (rel.length !== 1 || raw(rel[0].child) !== made || raw(rel[0].parent) !== (base ? sourceId : raw(parentRel.parent))) ? 'clone record' : null].filter(Boolean);
    if (differ.length) throw errAPI(200, `Widget ${label} was cloned to ${made}, but it reads back different ${differ.join(', ')}.`);
    return { clone: { ...data.clone, sys_id: made } };
  } };
}
