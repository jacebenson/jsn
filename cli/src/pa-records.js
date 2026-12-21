// jsn pa: the Performance Analytics records behind the forms (groups, units, scripts, buckets, elements, exclusions and
// the rest). Each noun is one table described once: its columns, its list filters, and the fields a write may set with
// the reference each one names. A write resolves every reference and checks what the form's business rules check before
// the first request, previews unless --yes, goes through the Table API so the platform's own rules still run, and reads
// the record back. Nouns live in pa-config.js and its siblings; this module only reads, plans and writes.
import fs from 'node:fs';
import { AppError, CodeAPI, CodeAmbiguous, errNotFound, errUsage, errUsageHint } from './errors.js';
import { readTableMetadata } from './query-metadata.js';
import { validateEncodedQuery } from './query-validate.js';

export const SYS_ID = /^[0-9a-f]{32}$/;
export const NOTHING = 'Nothing was written.';
export const raw = value => String((value && typeof value === 'object' ? value.value : value) ?? '');
export const shown = value => String((value && typeof value === 'object' ? value.display_value ?? value.value : value) ?? '');
export const malformed = detail => new AppError(CodeAPI, `Malformed Performance Analytics response: ${detail}. ${NOTHING}`);
export const dateOf = value => /^\d{8}$/.test(raw(value)) && raw(value) !== '00000000' ? `${raw(value).slice(0, 4)}-${raw(value).slice(4, 6)}-${raw(value).slice(6)}` : null;
const bad = text => /[\p{Cc}]/u.test(text);

export async function read(sdk, table, query, fields, limit, offset = 0) {
  const rows = await sdk.listStrict(table, new URLSearchParams({ sysparm_query: query, sysparm_fields: `sys_id,${fields}`, sysparm_limit: String(limit),
    ...(offset ? { sysparm_offset: String(offset) } : {}), sysparm_display_value: 'all' }));
  if (rows.some(row => !row || typeof row !== 'object' || !SYS_ID.test(raw(row.sys_id)))) throw malformed(`a ${table} row has no sys_id`);
  return rows;
}

// Rows whose `field` is one of `ids`, read in pages of 100 ids and capped, so a cross-cut stays bounded.
export async function readIn(sdk, table, field, ids, fields, { extra = '', cap = 1000 } = {}) {
  const out = [], unique = [...new Set(ids.filter(id => SYS_ID.test(id)))];
  for (let at = 0; at < unique.length; at += 100) out.push(...await read(sdk, table, `${field}IN${unique.slice(at, at + 100).join(',')}${extra}`, fields, cap + 1));
  if (out.length > cap) throw malformed(`more than ${cap} ${table} rows; narrow the request`);
  return out;
}

// What a flag can name: the table, the field matched on by name, and where to find one.
export const KINDS = {
  indicator: { table: 'pa_indicators', name: 'name', what: 'indicator', fields: 'name,type,unit,cube,frequency,calendar,calendar_freq,collect_breakdown_matrix,active,aggregate,default_aggregate', hint: 'jsn records list --table pa_indicators --query "nameSTARTSWITH<text>" --columns name,sys_id' },
  breakdown: { table: 'pa_breakdowns', name: 'name', what: 'breakdown', fields: 'name,type,dimension,facts_table,active', hint: 'jsn records list --table pa_breakdowns --query "nameSTARTSWITH<text>" --columns name,type,sys_id' },
  source: { table: 'pa_dimensions', name: 'name', what: 'breakdown source', fields: 'name,facts_table,field,conditions,security_type', hint: 'jsn records list --table pa_dimensions --query "nameSTARTSWITH<text>" --columns name,facts_table,sys_id' },
  cube: { table: 'pa_cubes', name: 'name', what: 'indicator source', fields: 'name,facts_table,conditions', hint: 'jsn records list --table pa_cubes --query "nameSTARTSWITH<text>" --columns name,facts_table,sys_id' },
  group: { table: 'pa_tags', name: 'label', what: 'indicator group', fields: 'label', hint: 'jsn pa groups list' },
  unit: { table: 'pa_units', name: 'name', what: 'unit', fields: 'name,format', hint: 'jsn pa units list' },
  script: { table: 'pa_scripts', name: 'name', what: 'PA script', fields: 'name,table', hint: 'jsn pa scripts list' },
  bucketgroup: { table: 'pa_bucket_groups', name: 'name', what: 'bucket group', fields: 'name', hint: 'jsn pa bucketgroups list' },
  timeseries: { table: 'pa_aggregates', name: 'name', what: 'time series', fields: 'name,func,interval', hint: 'jsn pa timeseries list' },
  colour: { table: 'sys_report_color', name: 'name', what: 'colour definition', fields: 'name,color', hint: 'jsn records list --table sys_report_color --query "nameSTARTSWITH<text>" --columns name,color,sys_id' },
  calendar: { table: 'business_calendar', name: 'calendar_name', what: 'business calendar', fields: 'calendar_name,sys_class_name', extra: '^sys_class_name=business_calendar', hint: 'jsn records list --table business_calendar --query "sys_class_name=business_calendar" --columns calendar_name,sys_id' },
  job: { table: 'sysauto_pa', name: 'name', what: 'data collection job', fields: 'name,active', hint: 'jsn pa jobs list' },
  user: { table: 'sys_user', name: 'user_name', what: 'user', fields: 'user_name,name,active', hint: 'jsn users list --query "user_nameSTARTSWITH<text>"' },
  role: { table: 'sys_user_role', name: 'name', what: 'role', fields: 'name', hint: 'jsn roles list --query "nameSTARTSWITH<text>"' },
};

export async function resolve(sdk, kind, input, flag) {
  const k = KINDS[kind];
  const text = typeof input === 'string' ? input.trim() : '';
  if (!text || bad(text) || text.length > 200) throw errUsage(`${flag} must be a ${k.what} ${k.sysIdOnly ? 'sys_id' : 'name or sys_id'} without ^ or line breaks. ${NOTHING}`);
  const bySysId = SYS_ID.test(text);
  if (k.sysIdOnly && !bySysId) throw errUsageHint(`${flag} must be a ${k.what} sys_id. ${NOTHING}`, `Find it: ${k.hint}`);
  const rows = await read(sdk, k.table, `${bySysId ? `sys_id=${text}` : `${k.name}=${text}`}${k.extra || ''}`, k.fields, 2);
  if (!rows.length) throw errUsageHint(`No ${k.what} ${bySysId ? 'has the sys_id' : 'is named'} "${text}". ${NOTHING}`, `Find it: ${k.hint}`);
  if (rows.length > 1) throw new AppError(CodeAmbiguous, `More than one ${k.what} is named "${text}". ${NOTHING}`, `Give its sys_id: ${k.hint}`);
  const [row] = rows;
  if (bySysId ? raw(row.sys_id) !== text : raw(row[k.name]).toLowerCase() !== text.toLowerCase() && shown(row[k.name]).toLowerCase() !== text.toLowerCase()) throw malformed(`asked for ${k.what} ${text}, got ${raw(row[k.name]) || raw(row.sys_id)}`);
  return row;
}

// Column shapes for output: text, ref ({sys_id, name}), bool, num, date (an Integer Date as YYYY-MM-DD) and list.
const SHAPE = {
  text: value => shown(value) || null,
  ref: value => raw(value) ? { sys_id: raw(value), name: shown(value) } : null,
  bool: value => raw(value) === 'true',
  num: value => raw(value) === '' ? null : Number(raw(value)),
  date: value => dateOf(value),
  raw: value => raw(value) || null,
};
export const shape = (spec, row) => ({ sys_id: raw(row.sys_id), ...Object.fromEntries(Object.entries(spec.columns).map(([field, type]) => [field, SHAPE[type](row[field])])) });
export const nameOf = (spec, record) => {
  const value = record[spec.name];
  return (value && typeof value === 'object' ? value.name : value) || record.sys_id;
};
const fieldsOf = spec => Object.keys(spec.columns).join(',');

export function pageArgs({ limit = 20, offset = 0 } = {}, max = 100) {
  if (!Number.isInteger(limit) || limit < 1 || limit > max) throw errUsage(`--limit must be a whole number from 1 to ${max}.`);
  if (!Number.isInteger(offset) || offset < 0) throw errUsage('--offset must be a whole number, 0 or more.');
  return { limit, offset };
}

export async function listNoun(sdk, spec, argv = {}) {
  const { limit, offset } = pageArgs(argv);
  const parts = [];
  for (const [flag, filter] of Object.entries(spec.filters || {})) {
    const value = argv[camel(flag)];
    if (value === undefined) continue;
    if (filter.type === 'bool') parts.push(`${filter.field}=${value === true}`);
    else parts.push(`${filter.field}=${raw((await resolve(sdk, filter.kind, value, `--${flag}`)).sys_id)}`);
  }
  if (argv.name !== undefined) {
    const text = String(argv.name).trim();
    if (!text || bad(text)) throw errUsage('--name must be text without ^ or line breaks.');
    parts.push(`${spec.name}LIKE${text}`);
  }
  if (argv.query !== undefined) {
    const text = String(argv.query).trim();
    if (!text || /[\p{Cc}]/u.test(text)) throw errUsage('--query must be an encoded query on one line.');
    parts.push(text);
  }
  if (spec.where) parts.push(spec.where);
  parts.push(`ORDERBY${spec.order || spec.name}`);
  const rows = await read(sdk, spec.table, parts.join('^'), fieldsOf(spec), limit + 1, offset);
  const records = rows.slice(0, limit).map(row => shape(spec, row));
  const data = { table: spec.table, count: records.length, records, pagination: { limit, offset, has_more: rows.length > limit, ...(rows.length > limit ? { next_offset: offset + limit } : {}) } };
  if (spec.decorate) await spec.decorate(sdk, data);
  return data;
}

// A record by sys_id, or by name when the noun has one people use.
export async function findRecord(sdk, spec, input, fields = fieldsOf(spec)) {
  const text = typeof input === 'string' ? input.trim() : '';
  if (!text || bad(text) || text.length > 200) throw errUsage(`Give the ${spec.what} by ${spec.byName ? 'name or ' : ''}sys_id, without ^ or line breaks. ${NOTHING}`);
  const bySysId = SYS_ID.test(text);
  if (!bySysId && !spec.byName) throw errUsageHint(`Give the ${spec.what} by sys_id. ${NOTHING}`, `Find it: jsn pa ${spec.noun} list`);
  const rows = await read(sdk, spec.table, bySysId ? `sys_id=${text}` : `${spec.name}=${text}`, fields, 2);
  if (!rows.length) throw errNotFound(spec.what[0].toUpperCase() + spec.what.slice(1), text);
  if (rows.length > 1) throw new AppError(CodeAmbiguous, `More than one ${spec.what} is named "${text}". ${NOTHING}`, `Give its sys_id: jsn pa ${spec.noun} list --name "${text}"`);
  const got = rows[0][spec.name];
  if (bySysId ? raw(rows[0].sys_id) !== text : ![raw(got), shown(got)].some(value => value.toLowerCase() === text.toLowerCase())) throw malformed(`asked for ${text}, got ${bySysId ? raw(rows[0].sys_id) : shown(got)}`);
  return rows[0];
}

export async function showNoun(sdk, spec, input) {
  const row = await findRecord(sdk, spec, input);
  const data = { table: spec.table, record: shape(spec, row) };
  if (spec.show) Object.assign(data, await spec.show(sdk, data.record, row));
  return data;
}

export const camel = flag => flag.replace(/-([a-z])/g, (_, c) => c.toUpperCase());

// One flag's value as the field takes it, checked with no request: text, numbers, dates, choices, files, and the shape of
// a reference list. A reference, role list or table is only shaped here; `remote` finds it on the instance afterwards.
function local(flag, def, value) {
  const name = `--${flag}`;
  const text = typeof value === 'string' ? value.trim() : value;
  switch (def.type) {
    case 'text': {
      if (typeof text !== 'string' || (def.required && !text)) throw errUsage(`${name} must not be empty. ${NOTHING}`);
      if (def.query && /[\p{Cc}]/u.test(text)) throw errUsage(`${name} must be one line. ${NOTHING}`);
      if (!def.multiline && !def.query && /[\^\p{Cc}]/u.test(text)) throw errUsage(`${name} must be one line without ^. ${NOTHING}`);
      if (def.max && text.length > def.max) throw errUsage(`${name} is ${text.length} characters; the field holds ${def.max}. ${NOTHING}`);
      if (def.pattern && !def.pattern.test(text)) throw errUsage(`${name} ${def.patternText}. ${NOTHING}`);
      return { value: text };
    }
    case 'int': case 'decimal': {
      const ok = def.type === 'int' ? /^-?\d+$/.test(String(text)) : /^-?\d+(\.\d+)?$/.test(String(text));
      const number = Number(text);
      if (!ok || !Number.isFinite(number) || (def.min !== undefined && number < def.min) || (def.max !== undefined && number > def.max)) {
        throw errUsage(`${name} must be a ${def.type === 'int' ? 'whole number' : 'number'}${def.min !== undefined ? ` from ${def.min}` : ''}${def.max !== undefined ? ` to ${def.max}` : ''}. ${NOTHING}`);
      }
      return { value: String(text) };
    }
    case 'bool': return { value: String(value === true) };
    case 'date': {
      const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(text));
      const date = match && new Date(Date.UTC(+match[1], +match[2] - 1, +match[3]));
      if (!match || date.getUTCMonth() !== +match[2] - 1 || date.getUTCDate() !== +match[3]) throw errUsage(`${name} must be a date, YYYY-MM-DD. ${NOTHING}`);
      return { value: `${match[1]}${match[2]}${match[3]}`, shown: String(text) };
    }
    case 'choice': {
      const key = String(text).toLowerCase();
      if (!Object.hasOwn(def.choices, key)) throw errUsage(`${name} must be one of ${Object.keys(def.choices).join(', ')}. ${NOTHING}`);
      return { value: def.choices[key], shown: key };
    }
    case 'numbers': {
      const items = String(text).split(',').map(item => item.trim());
      if (items.length !== def.fields.length || items.some(item => !/^-?\d+(\.\d+)?$/.test(item))) throw errUsage(`${name} needs ${def.fields.length} numbers separated by commas. ${NOTHING}`);
      return { value: items, shown: items.join(', ') };
    }
    case 'file': {
      let content;
      try { content = fs.readFileSync(String(text), 'utf8'); } catch (error) { throw errUsage(`Cannot read ${name} ${text}: ${error.code || error.message}. ${NOTHING}`); }
      if (!content.trim()) throw errUsage(`${name} ${text} is empty. ${NOTHING}`);
      return { value: content, shown: `${text} (${content.length} characters)` };
    }
    case 'ref': {
      if (typeof text !== 'string' || !text || bad(text) || text.length > 200) throw errUsage(`${name} must be a ${KINDS[def.kind].what} ${KINDS[def.kind].sysIdOnly ? 'sys_id' : 'name or sys_id'} without ^ or line breaks. ${NOTHING}`);
      if (KINDS[def.kind].sysIdOnly && !SYS_ID.test(text)) throw errUsageHint(`${name} must be a ${KINDS[def.kind].what} sys_id. ${NOTHING}`, `Find it: ${KINDS[def.kind].hint}`);
      return { remote: text };
    }
    case 'refs': {
      const items = String(text).split(',').map(item => item.trim()).filter(Boolean);
      if (!items.length || items.length < (def.minItems || 1) || (def.maxItems && items.length > def.maxItems)) throw errUsage(`${name} needs ${def.minItems || 1}${def.maxItems ? ` to ${def.maxItems}` : ' or more'} ${KINDS[def.kind].what}s separated by commas. ${NOTHING}`);
      if (items.some(item => bad(item) || item.length > 200)) throw errUsage(`${name} must name each ${KINDS[def.kind].what} without ^ or line breaks. ${NOTHING}`);
      return { remote: items };
    }
    case 'roles': {
      const names = [...new Set(String(text).split(',').map(item => item.trim()).filter(Boolean))];
      if (!names.length || names.some(item => !/^[\w.-]+$/.test(item))) throw errUsage(`${name} needs role names separated by commas. ${NOTHING}`);
      return { remote: names };
    }
    case 'table': {
      if (!/^[a-z][a-z0-9_]*$/.test(String(text))) throw errUsage(`${name} must be a table name. ${NOTHING}`);
      return { remote: text };
    }
    default: return { value: text };
  }
}

// Find on the instance what `local` only shaped. Refs resolve to raw sys_ids.
async function remote(sdk, flag, def, given, plan) {
  const name = `--${flag}`;
  switch (def.type) {
    case 'ref': {
      const row = await resolve(sdk, def.kind, given, name);
      plan.refs[flag] = row;
      return { value: raw(row.sys_id), shown: shown(row[KINDS[def.kind].name]) || raw(row.sys_id) };
    }
    case 'refs': {
      const rows = [];
      for (const item of given) rows.push(await resolve(sdk, def.kind, item, name));
      plan.refs[flag] = rows;
      return { value: rows.map(row => raw(row.sys_id)), shown: rows.map(row => shown(row[KINDS[def.kind].name])).join(', ') };
    }
    case 'roles': {
      const rows = await read(sdk, 'sys_user_role', `nameIN${given.join(',')}`, 'name', given.length + 1);
      const missing = given.filter(item => !rows.some(row => raw(row.name) === item));
      if (missing.length) throw errUsageHint(`No role named ${missing.join(', ')}. ${NOTHING}`, KINDS.role.hint);
      return { value: def.sysIds ? rows.map(row => raw(row.sys_id)).join(',') : given.join(','), shown: given.join(', ') };
    }
    case 'table': {
      const meta = await readTableMetadata(sdk, given);
      if (meta.state === 'denied' || !meta.hierarchy.length) throw errUsageHint(`No table named ${given} is readable on this instance. ${NOTHING}`, `Find it: jsn tables list --query "nameSTARTSWITH${given.slice(0, 4)}"`);
      plan.meta[flag] = meta;
      return { value: given };
    }
    default: throw new Error(`No remote check for ${def.type}`);
  }
}

// Later checks that need more than one flag: a field list or a condition on the table another flag names.
export async function fieldsOn(sdk, table, names, flag, { types } = {}) {
  const meta = await readTableMetadata(sdk, table);
  if (!meta.hierarchy.length) throw errUsageHint(`No table named ${table} is readable on this instance. ${NOTHING}`, 'Check the table name.');
  const all = Object.assign({}, ...meta.hierarchy.map(name => meta.fields[name] || {}));
  const missing = names.filter(name => !Object.hasOwn(all, name));
  if (missing.length && meta.state !== 'observed') throw errUsageHint(`${flag}: cannot confirm the fields of ${table}${meta.reason ? `: ${meta.reason}` : ''}. ${NOTHING}`, 'A profile that can read sys_dictionary can check them.');
  if (missing.length) throw errUsageHint(`${flag}: ${table} has no field ${missing.join(', ')}. ${NOTHING}`, `List its fields: jsn columns ${table}`);
  if (types) {
    const wrong = names.filter(name => !types.includes(all[name].type));
    if (wrong.length) throw errUsage(`${flag}: ${wrong.map(name => `${name} is ${all[name].type}`).join(', ')}; it takes ${types.join(' or ')} fields. ${NOTHING}`);
  }
  return all;
}

export async function conditionOn(sdk, table, query, flag) {
  const text = String(query ?? '').trim();
  if (!text || /[\p{Cc}]/u.test(text)) throw errUsage(`${flag} must be an encoded query on one line. ${NOTHING}`);
  const verdict = await validateEncodedQuery({ sdk, table, query: text });
  if (verdict.state !== 'valid') {
    const first = verdict.diagnostics.find(item => item.severity === 'error') || verdict.diagnostics[0];
    throw errUsageHint(`${flag} is not a condition jsn can check on ${table}${first ? `: ${first.message}` : ''}. ${NOTHING}`, `Check the fields: jsn columns ${table}`);
  }
  return text;
}

// Plan a create or an update: every flag given becomes a field, references are resolved, then the noun's own checks run.
export async function planWrite(sdk, spec, verb, argv) {
  const plan = { noun: spec.noun, table: spec.table, action: verb === 'update' ? 'update' : 'create', body: {}, shown: {}, refs: {}, meta: {}, warnings: [], before: null };
  // Every check that needs no request runs first, so bad input sends nothing at all.
  const given = [];
  for (const [flag, def] of Object.entries(spec.write)) {
    const value = argv[camel(flag)];
    if (value === undefined) {
      if (verb !== 'update' && def.required) throw errUsage(`--${flag} is required. ${NOTHING}`);
      continue;
    }
    if (verb === 'update' && def.fixed) throw errUsageHint(`--${flag} cannot change once the ${spec.what} exists. ${NOTHING}`, `Create another: jsn pa ${spec.noun} ${spec.createVerb || 'create'}`);
    given.push([flag, def, local(flag, def, value)]);
  }
  if (verb === 'update' && !given.length) throw errUsageHint(`Give at least one field to change. ${NOTHING}`, `jsn pa ${spec.noun} update --help`);
  if (verb === 'update') {
    plan.before = await findRecord(sdk, spec, argv.id, [...new Set([...Object.keys(spec.columns), ...Object.values(spec.write).flatMap(def => def.fields || [def.field])])].join(','));
    plan.sys_id = raw(plan.before.sys_id);
  }
  for (const [flag, def, checked] of given) {
    const { value: out, shown: label } = Object.hasOwn(checked, 'remote') ? await remote(sdk, flag, def, checked.remote, plan) : checked;
    // A virtual flag only finds a record for the noun's check, which sets the field it leads to.
    if (def.virtual) { plan.shown[flag] = label ?? out; continue; }
    if (def.fields) def.fields.forEach((field, index) => { plan.body[field] = out[index] ?? ''; });
    else plan.body[def.field] = out;
    plan.shown[flag] = label ?? out;
  }
  if (verb === 'update' && !Object.keys(plan.body).length) throw errUsageHint(`Give at least one field to change. ${NOTHING}`, `jsn pa ${spec.noun} update --help`);
  plan.value = field => Object.hasOwn(plan.body, field) ? plan.body[field] : raw(plan.before?.[field]);
  if (spec.check) await spec.check(sdk, plan, argv);
  if (verb === 'update') for (const field of Object.keys(plan.body)) if (plan.body[field] === raw(plan.before[field])) delete plan.body[field];
  plan.unchanged = verb === 'update' && !Object.keys(plan.body).length;
  return plan;
}

const same = (sent, got) => sent === got || (sent !== '' && got !== '' && /^-?[\d.]+$/.test(sent) && Number(sent) === Number(got.replace(/,/g, '')));

export async function applyWrite(sdk, plan) {
  const reply = plan.action === 'update' ? await sdk.update(plan.table, plan.sys_id, plan.body, { method: 'PATCH' }) : await sdk.create(plan.table, plan.body);
  const id = plan.action === 'update' ? plan.sys_id : raw(reply?.sys_id);
  if (!SYS_ID.test(id)) throw new AppError(CodeAPI, `The instance gave no sys_id for the new ${plan.table} record; check before trying again.`);
  const fields = Object.keys(plan.body);
  const [row] = await read(sdk, plan.table, `sys_id=${id}`, fields.join(',') || 'sys_id', 1);
  if (!row || raw(row.sys_id) !== id) throw new AppError(CodeAPI, `${plan.table} ${id} was ${plan.action}d but could not be read back.`);
  const differ = fields.filter(field => !same(plan.body[field], raw(row[field])));
  return { sys_id: id, verified: !differ.length, differ: differ.map(field => ({ field, sent: plan.body[field], got: raw(row[field]) })) };
}
