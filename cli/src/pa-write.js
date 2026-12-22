// Writes for jsn pa: create and update indicators, indicator sources, breakdown sources, breakdowns and their mappings,
// targets, thresholds and data collection jobs; assign breakdowns to indicators and indicators to jobs; run a job.
// Each is one Table API write per record, as the PA forms submit them, so the platform's own business rules still run
// (formula and frequency checks, mapping and uniqueness checks). jsn checks the same things first, so a plan the
// platform would refuse is refused before anything is written, and every write is read back field by field.
// Running a job calls SncTriggerSynchronizer.executeNow, as the job form's Execute Now button does.
import { AppError, CodeAPI, CodeForbidden, errUsage, errUsageHint } from './errors.js';
import { readTableMetadata, resolveField } from './query-metadata.js';
import { assertWriteQuery } from './query-validate.js';
import { CHOICES, SYS_ID, ancestry, choice, choiceValue, dateArg, jobLog, malformed, raw, read, resolve, shown } from './pa-core.js';

const NOTHING = 'Nothing was written.';
const refuse = (message, hint) => hint ? errUsageHint(`${message} ${NOTHING}`, hint) : errUsage(`${message} ${NOTHING}`);
const NUMERIC = new Set(['integer', 'longint', 'decimal', 'float', 'currency', 'price']);
const RUN_TYPES = ['daily', 'weekly', 'monthly', 'periodically', 'once', 'on_demand'];
const UNITS = ['days', 'weeks', 'months', 'periods'];

function text(value, flag, max = 100) {
  const v = typeof value === 'string' ? value.trim() : '';
  if (!v || v.length > max || /[\^\p{Cc}]/u.test(v)) throw refuse(`${flag} must be 1 to ${max} characters, without ^ or a line break.`);
  return v;
}

async function unique(sdk, kind, name) {
  const spec = { indicators: ['pa_indicators', 'indicator'], sources: ['pa_cubes', 'indicator source'], breakdowns: ['pa_breakdowns', 'breakdown'], 'breakdown-sources': ['pa_dimensions', 'breakdown source'], jobs: ['sysauto_pa', 'job'] }[kind];
  const [taken] = await read(sdk, spec[0], `name=${name}`, 'sys_id,name', 1);
  if (taken) throw refuse(`${/^[aeiou]/.test(spec[1]) ? 'An' : 'A'} ${spec[1]} is already named "${name}" [${raw(taken.sys_id)}].`, `Change it instead: jsn pa ${kind} update ${raw(taken.sys_id)} ...`);
}

async function table(sdk, value, flag = '--table') {
  const name = typeof value === 'string' ? value.trim() : '';
  if (!/^[a-z0-9_]{1,80}$/.test(name)) throw refuse(`${flag} must be a table name such as incident.`);
  const metadata = await readTableMetadata(sdk, name);
  // Dictionary rows ACLs hide leave every visible field known; a field the indicator needs that is hidden is named below.
  if (metadata.state !== 'observed' && !metadata.hidden) throw refuse(`Table ${name} could not be read: ${metadata.reason || metadata.state}.`);
  return { name, metadata };
}

function field(t, value, flag) {
  const element = typeof value === 'string' ? value.trim() : '';
  const found = /^[a-z0-9_]+$/.test(element) ? resolveField(t.metadata, t.name, element) : null;
  if (!found && t.metadata.hidden) throw refuse(`${flag} ${element || '(empty)'} is not among the ${t.name} fields this profile can read: ${t.metadata.hidden} of its dictionary rows are hidden by ACLs, so it may exist but cannot be checked.`, `jsn columns list --table ${t.name} shows the fields this profile can read.`);
  if (!found) throw refuse(`${flag} ${element || '(empty)'} is not a field of ${t.name}.`);
  return { name: element, type: found.type };
}

async function conditions(app, tableName, value, flag = '--conditions') {
  if (value === undefined) return undefined;
  const query = String(value).trim();
  if (/[\r\n]/.test(query)) throw refuse(`${flag} must be an encoded query on one line.`);
  // Conditions are kept and run at every collection, so they must verify fully, as a write's query would.
  if (query) await assertWriteQuery(app, { table: tableName, query, action: `PA ${flag}` });
  return query;
}

const int = (value, flag, min, max) => {
  if (value === undefined) return undefined;
  if (!Number.isSafeInteger(value) || value < min || value > max) throw refuse(`${flag} must be an integer from ${min} to ${max}.`);
  return value;
};
const number = (value, flag) => {
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isFinite(value)) throw refuse(`${flag} must be a number.`);
  return value;
};

// Formulas are stored with [[sys_id]] for each indicator, as the form saves them; a name is looked up exactly.
function formulaParts(value) {
  const source = typeof value === 'string' ? value.trim() : '';
  if (!source || source.length > 4000 || /[\r\n]/.test(source)) throw refuse('--formula must be one line of at most 4000 characters, such as "[[Number of resolved incidents]] / [[Number of new incidents]] * 100".');
  const parts = [...source.matchAll(/(\[\[|\{\{)([^\]}]*)(\]\]|\}\})/g)];
  if (!parts.length) throw refuse('--formula names no indicator; write each as [[name]] or [[sys_id]].');
  for (const [whole, , inner] of parts) {
    const rest = inner.split('/').slice(1).map(part => part.trim());
    // Only the indicator is looked up by name; a breakdown and element are stored as the form stores them, by sys_id.
    if (inner.includes('>') || rest.some(part => !SYS_ID.test(part) && !/^[a-z_]+$/.test(part))) throw refuse(`--formula ${whole}: give a breakdown and element by sys_id, [[indicator / breakdown sys_id / element sys_id]].`);
  }
  return { source, parts };
}

async function formula(sdk, value, self) {
  const { source, parts } = formulaParts(value);
  let out = source;
  const used = [];
  for (const [whole, open, inner, close] of parts) {
    const [head, ...rest] = inner.split('/');
    const name = head.trim();
    const row = await resolve(sdk, 'indicators', name, 'type');
    if (self && raw(row.sys_id) === self) throw refuse('--formula cannot name the indicator itself.');
    used.push({ sys_id: raw(row.sys_id), name: shown(row.name) });
    out = out.replace(whole, `${open}${raw(row.sys_id)}${rest.length ? ` /${rest.join('/')}` : ''}${close}`);
  }
  return { formula: out, used };
}

const comparable = (fieldName, value) => {
  const v = String(value ?? '').trim();
  if (fieldName === 'conditions') return v.replace(/\^EQ$/, '');
  if (fieldName === 'formula') return v.replace(/\s+/g, '');
  return /^-?\d+(\.\d+)?$/.test(v) ? String(Number(v)) : v;
};

/** Write one planned record and read it back; every field sent must read back as sent. */
export async function applyRecord(sdk, plan) {
  let row;
  try {
    row = plan.sys_id ? await sdk.update(plan.table, plan.sys_id, plan.body, { method: 'PATCH' }) : await sdk.create(plan.table, plan.body);
  } catch (error) {
    // The create (and delete) ACLs of indicators and breakdowns call SNC.PAUtils.isPremium(), and admin does not override them.
    if (error?.code === CodeForbidden && !plan.sys_id && ['pa_indicators', 'pa_breakdowns'].includes(plan.table)) {
      throw new AppError(CodeForbidden, `${error.message}. Nothing was written.`, `Creating ${plan.table === 'pa_indicators' ? 'an indicator' : 'a breakdown'} needs Performance Analytics premium on the instance: the platform's create ACL checks SNC.PAUtils.isPremium(), and admin does not override it. Updating an existing one does not.`, 403, error);
    }
    throw error;
  }
  const id = plan.sys_id || raw(row?.sys_id);
  if (!SYS_ID.test(id)) throw new AppError(CodeAPI, `Creating the ${plan.label} returned no sys_id; check before trying again.`);
  const fields = Object.keys(plan.body);
  const [back] = await read(sdk, plan.table, `sys_id=${id}`, `sys_id,${fields.join(',')}`, 1);
  if (raw(back?.sys_id) !== id) throw new AppError(CodeAPI, `The ${plan.label} [${id}] was ${plan.sys_id ? 'updated' : 'created'} but did not read back.`);
  const differs = fields.filter(name => comparable(name, raw(back[name])) !== comparable(name, plan.body[name])).map(name => ({ field: name, sent: plan.body[name], stored: raw(back[name]) }));
  return { sys_id: id, verified: !differs.length, ...(differs.length ? { differs } : {}), stored: Object.fromEntries(fields.map(name => [name, raw(back[name])])) };
}

/** The fields of body that differ from the record as read. */
const unchanged = (row, body) => Object.fromEntries(Object.entries(body).filter(([name, value]) => comparable(name, raw(row[name])) !== comparable(name, value)));

/** Changes an update would make, from the record as read; an update that changes nothing is refused. */
function changes(kind, row, body) {
  const diff = unchanged(row, body);
  if (!Object.keys(diff).length) throw refuse(`Nothing to change: the ${kind} already has those values.`);
  return diff;
}

// ---- Indicators ----

async function unitId(sdk, value) {
  if (value === undefined) return undefined;
  const name = text(value, '--unit');
  const rows = await read(sdk, 'pa_units', SYS_ID.test(name) ? `sys_id=${name}` : `name=${name}`, 'sys_id,name', 2);
  if (rows.length !== 1) throw refuse(`--unit ${name} ${rows.length ? 'names more than one unit; give its sys_id' : 'is not a unit (pa_units), such as # or %'}.`);
  return raw(rows[0].sys_id);
}

async function automatedFields(app, source, argv, current = {}) {
  const facts = await table(app.sdk, raw(source.facts_table), 'The source\'s facts table');
  const body = {};
  const aggregate = argv.aggregate === undefined ? current.aggregate ?? '1' : choiceValue(CHOICES.aggregate, argv.aggregate, '--aggregate');
  if (argv.aggregate !== undefined) body.aggregate = aggregate;
  const fieldName = argv.field ?? (argv.aggregate !== undefined ? undefined : current.field);
  if (aggregate === '1') {
    if (argv.field !== undefined) throw refuse('--field is for sum, average, minimum, maximum and count distinct; count takes none.');
  } else {
    if (!fieldName) throw refuse(`--aggregate ${CHOICES.aggregate[aggregate]} needs --field, the ${aggregate === '6' ? 'field to count distinct values of' : 'number field'} on ${facts.name}.`);
    const f = field(facts, fieldName, '--field');
    if (aggregate !== '6' && !NUMERIC.has(f.type)) throw refuse(`--field ${f.name} is a ${f.type} field, so it cannot be ${CHOICES.aggregate[aggregate]}.`);
    if (argv.field !== undefined || argv.aggregate !== undefined) body.field = f.name;
  }
  if (argv.conditions !== undefined) body.conditions = await conditions(app, facts.name, argv.conditions);
  return body;
}

async function commonFields(sdk, argv) {
  const body = {};
  if (argv.name !== undefined) body.name = text(argv.name, '--name');
  if (argv.direction !== undefined) body.direction = choiceValue(CHOICES.direction, argv.direction, '--direction');
  if (argv.precision !== undefined) body.precision = String(int(argv.precision, '--precision', 0, 10));
  if (argv.unit !== undefined) body.unit = await unitId(sdk, argv.unit);
  if (argv.description !== undefined) body.description = String(argv.description).slice(0, 4000);
  return body;
}

export async function planIndicator(app, argv) {
  const sdk = app.sdk;
  const name = text(argv.name, '--name');
  const type = argv.type !== undefined ? choiceValue(CHOICES.type, argv.type, '--type') : argv.formula !== undefined ? '2' : argv.source !== undefined ? '1' : null;
  if (!type || type === '4') throw refuse('Say what the indicator is: --source <indicator source> (automated), --formula "..." (formula), or --type manual.');
  if (type !== '1' && (argv.source !== undefined || argv.aggregate !== undefined || argv.field !== undefined || argv.conditions !== undefined)) throw refuse('--source, --aggregate, --field and --conditions are for automated indicators.');
  if (type !== '2' && argv.formula !== undefined) throw refuse('--formula is for formula indicators.');
  if (type === '1' && argv.source === undefined) throw refuse('An automated indicator needs --source, its indicator source.');
  if (type === '2' && argv.formula === undefined) throw refuse('A formula indicator needs --formula.');
  const frequency = argv.frequency === undefined ? undefined : choiceValue(CHOICES.frequency, argv.frequency, '--frequency');
  if (argv.precision !== undefined) int(argv.precision, '--precision', 0, 10);
  if (type === '2') formulaParts(argv.formula);
  const body = { name, type, ...await commonFields(sdk, argv) };
  let source = null, used = [];
  if (type === '1') {
    source = await resolve(sdk, 'sources', argv.source, 'facts_table,frequency,conditions');
    // The platform keeps an automated indicator's frequency equal to its source's (PA Validate Frequency).
    if (frequency && frequency !== raw(source.frequency)) throw refuse(`--frequency ${CHOICES.frequency[frequency]} differs from the source's, ${choice(CHOICES.frequency, source.frequency)}; an automated indicator takes its source's frequency.`);
    Object.assign(body, { cube: raw(source.sys_id), frequency: raw(source.frequency), aggregate: '1' }, await automatedFields(app, source, argv));
  } else {
    body.frequency = frequency ?? '10';
    if (type === '2') ({ formula: body.formula, used } = await formula(sdk, argv.formula));
  }
  await unique(sdk, 'indicators', name);
  return { table: 'pa_indicators', label: `indicator "${name}"`, body, source: source && { sys_id: raw(source.sys_id), name: shown(source.name), facts_table: raw(source.facts_table) }, formula_indicators: used };
}

export async function planIndicatorUpdate(app, argv) {
  const sdk = app.sdk;
  if (argv.name !== undefined) text(argv.name, '--name');
  if (argv.precision !== undefined) int(argv.precision, '--precision', 0, 10);
  if (argv.formula !== undefined) formulaParts(argv.formula);
  if (argv.conditions !== undefined && /[\r\n]/.test(String(argv.conditions))) throw refuse('--conditions must be an encoded query on one line.');
  const row = await resolve(sdk, 'indicators', argv.indicator, 'type,cube,aggregate,field,conditions,frequency,formula,unit,direction,precision,description,sys_scope');
  const type = raw(row.type);
  if (type !== '1' && (argv.aggregate !== undefined || argv.field !== undefined || argv.conditions !== undefined)) throw refuse('--aggregate, --field and --conditions are for automated indicators.');
  if (type !== '2' && argv.formula !== undefined) throw refuse('--formula is for formula indicators.');
  if (type === '1' && argv.frequency !== undefined) throw refuse('An automated indicator takes its source\'s frequency; change the source\'s with jsn pa sources update.');
  const body = await commonFields(sdk, argv);
  if (argv.name !== undefined && body.name.toLowerCase() !== shown(row.name).toLowerCase()) await unique(sdk, 'indicators', body.name);
  if (argv.frequency !== undefined) body.frequency = choiceValue(CHOICES.frequency, argv.frequency, '--frequency');
  if (type === '1' && (argv.aggregate !== undefined || argv.field !== undefined || argv.conditions !== undefined)) {
    const [source] = await read(sdk, 'pa_cubes', `sys_id=${raw(row.cube)}`, 'sys_id,name,facts_table,frequency', 1);
    if (raw(source?.sys_id) !== raw(row.cube)) throw malformed(`the indicator's source ${raw(row.cube)} did not read back`);
    Object.assign(body, await automatedFields(app, source, argv, { aggregate: raw(row.aggregate), field: raw(row.field) }));
  }
  if (argv.formula !== undefined) body.formula = (await formula(sdk, argv.formula, raw(row.sys_id))).formula;
  return { table: 'pa_indicators', sys_id: raw(row.sys_id), label: `indicator "${shown(row.name)}"`, scope: raw(row.sys_scope), body: changes('indicator', row, body), before: row };
}

export async function planIndicatorBreakdown(app, argv) {
  const sdk = app.sdk;
  const ind = await resolve(sdk, 'indicators', argv.indicator, 'type,cube');
  const bd = await resolve(sdk, 'breakdowns', argv.breakdown, 'type');
  const [link] = await read(sdk, 'pa_indicator_breakdowns', `indicator=${raw(ind.sys_id)}^breakdown=${raw(bd.sys_id)}`, 'sys_id', 1);
  if (link) throw refuse(`Breakdown "${shown(bd.name)}" is already assigned to "${shown(ind.name)}" [${raw(link.sys_id)}].`);
  if (raw(ind.type) === '1' && raw(bd.type) === '1') {
    // The platform's rule: an automated breakdown needs a mapping on the indicator's facts table or a table it extends.
    const [cube] = await read(sdk, 'pa_cubes', `sys_id=${raw(ind.cube)}`, 'sys_id,facts_table', 1);
    const chain = (await ancestry(sdk, [raw(cube?.facts_table)])).get(raw(cube?.facts_table)) || [];
    const maps = chain.length ? await read(sdk, 'pa_breakdown_mappings', `breakdown=${raw(bd.sys_id)}^facts_tableIN${chain.join(',')}`, 'sys_id', 1) : [];
    if (!maps.length) throw refuse(`Breakdown "${shown(bd.name)}" has no mapping on ${chain[0] || 'the indicator\'s facts table'}${chain.length > 1 ? ` or a table it extends (${chain.slice(1).join(', ')})` : ''}, so it would collect nothing.`,
      `Map it first: jsn pa breakdowns map ${raw(bd.sys_id)} --table ${chain[0] || '<table>'} --field <field>`);
  }
  return { table: 'pa_indicator_breakdowns', label: `breakdown "${shown(bd.name)}" on indicator "${shown(ind.name)}"`, body: { indicator: raw(ind.sys_id), breakdown: raw(bd.sys_id), display: argv.hidden ? 'false' : 'true' } };
}

// ---- Indicator sources, breakdown sources, breakdowns and mappings ----

export async function planSource(app, argv) {
  const name = text(argv.name, '--name');
  const facts = await table(app.sdk, argv.table);
  const body = { name, facts_table: facts.name, frequency: argv.frequency === undefined ? '10' : choiceValue(CHOICES.frequency, argv.frequency, '--frequency') };
  if (argv.conditions !== undefined) body.conditions = await conditions(app, facts.name, argv.conditions);
  await unique(app.sdk, 'sources', name);
  return { table: 'pa_cubes', label: `indicator source "${name}"`, body };
}

export async function planSourceUpdate(app, argv) {
  if (argv.name !== undefined) text(argv.name, '--name');
  if (argv.conditions !== undefined && /[\r\n]/.test(String(argv.conditions))) throw refuse('--conditions must be an encoded query on one line.');
  const row = await resolve(app.sdk, 'sources', argv.source, 'facts_table,frequency,conditions,sys_scope');
  const body = {};
  if (argv.name !== undefined) { body.name = text(argv.name, '--name'); if (body.name.toLowerCase() !== shown(row.name).toLowerCase()) await unique(app.sdk, 'sources', body.name); }
  if (argv.conditions !== undefined) body.conditions = await conditions(app, raw(row.facts_table), argv.conditions);
  if (argv.frequency !== undefined) {
    body.frequency = choiceValue(CHOICES.frequency, argv.frequency, '--frequency');
    const users = await read(app.sdk, 'pa_indicators', `cube=${raw(row.sys_id)}`, 'sys_id,name', 4);
    if (users.length && body.frequency !== raw(row.frequency)) throw refuse(`${users.length > 3 ? 'More than 3' : users.length} indicator(s) use this source (${users.slice(0, 3).map(u => shown(u.name)).join(', ')}) and keep its frequency, ${choice(CHOICES.frequency, row.frequency)}.`);
  }
  return { table: 'pa_cubes', sys_id: raw(row.sys_id), label: `indicator source "${shown(row.name)}"`, scope: raw(row.sys_scope), body: changes('indicator source', row, body) };
}

export async function planBreakdownSource(app, argv) {
  const name = text(argv.name, '--name');
  const facts = await table(app.sdk, argv.table);
  const body = { name, facts_table: facts.name, field: field(facts, argv.field ?? 'sys_id', '--field').name };
  if (argv.conditions !== undefined) body.conditions = await conditions(app, facts.name, argv.conditions);
  await unique(app.sdk, 'breakdown-sources', name);
  return { table: 'pa_dimensions', label: `breakdown source "${name}"`, body };
}

export async function planBreakdownSourceUpdate(app, argv) {
  if (argv.name !== undefined) text(argv.name, '--name');
  if (argv.conditions !== undefined && /[\r\n]/.test(String(argv.conditions))) throw refuse('--conditions must be an encoded query on one line.');
  const row = await resolve(app.sdk, 'breakdown-sources', argv.source, 'facts_table,field,conditions,sys_scope');
  const body = {};
  if (argv.name !== undefined) { body.name = text(argv.name, '--name'); if (body.name.toLowerCase() !== shown(row.name).toLowerCase()) await unique(app.sdk, 'breakdown-sources', body.name); }
  if (argv.field !== undefined || argv.conditions !== undefined) {
    const facts = await table(app.sdk, raw(row.facts_table), 'The source\'s table');
    if (argv.field !== undefined) body.field = field(facts, argv.field, '--field').name;
    if (argv.conditions !== undefined) body.conditions = await conditions(app, facts.name, argv.conditions);
  }
  return { table: 'pa_dimensions', sys_id: raw(row.sys_id), label: `breakdown source "${shown(row.name)}"`, scope: raw(row.sys_scope), body: changes('breakdown source', row, body) };
}

export async function planBreakdown(app, argv) {
  const name = text(argv.name, '--name');
  const source = await resolve(app.sdk, 'breakdown-sources', argv.source, 'facts_table');
  await unique(app.sdk, 'breakdowns', name);
  return { table: 'pa_breakdowns', label: `breakdown "${name}"`, body: { name, type: '1', dimension: raw(source.sys_id) } };
}

export async function planBreakdownUpdate(app, argv) {
  if (argv.name !== undefined) text(argv.name, '--name');
  const row = await resolve(app.sdk, 'breakdowns', argv.breakdown, 'type,dimension,sys_scope');
  const body = {};
  if (argv.name !== undefined) { body.name = text(argv.name, '--name'); if (body.name.toLowerCase() !== shown(row.name).toLowerCase()) await unique(app.sdk, 'breakdowns', body.name); }
  if (argv.source !== undefined) {
    if (raw(row.type) !== '1') throw refuse('Only an automated breakdown has a breakdown source.');
    body.dimension = raw((await resolve(app.sdk, 'breakdown-sources', argv.source, 'facts_table')).sys_id);
  }
  return { table: 'pa_breakdowns', sys_id: raw(row.sys_id), label: `breakdown "${shown(row.name)}"`, scope: raw(row.sys_scope), body: changes('breakdown', row, body) };
}

/** A breakdown's mapping for one facts table: created, or its field changed when the table already has one. */
export async function planMapping(app, argv) {
  if (!/^[a-z0-9_]{1,80}$/.test(String(argv.table ?? '').trim())) throw refuse('--table must be a table name such as incident.');
  if (!/^[a-z0-9_]+$/.test(String(argv.field ?? '').trim())) throw refuse('--field must be a field name such as assignment_group.');
  const bd = await resolve(app.sdk, 'breakdowns', argv.breakdown, 'type');
  if (raw(bd.type) === '3') throw refuse('An external breakdown is fed by API and takes no mapping.');
  const facts = await table(app.sdk, argv.table);
  const f = field(facts, argv.field, '--field');
  const [existing] = await read(app.sdk, 'pa_breakdown_mappings', `breakdown=${raw(bd.sys_id)}^facts_table=${facts.name}`, 'sys_id,breakdown,facts_table,field,scripted,sys_scope', 1);
  if (existing) return { table: 'pa_breakdown_mappings', sys_id: raw(existing.sys_id), label: `mapping of "${shown(bd.name)}" on ${facts.name}`, scope: raw(existing.sys_scope), body: changes('mapping', existing, { field: f.name, scripted: 'false' }) };
  return { table: 'pa_breakdown_mappings', label: `mapping of "${shown(bd.name)}" on ${facts.name}`, body: { breakdown: raw(bd.sys_id), facts_table: facts.name, field: f.name } };
}

// ---- Targets and thresholds ----

async function element(sdk, argv, ind) {
  if (argv.element !== undefined && argv.breakdown === undefined) throw refuse('--element needs --breakdown.');
  if (argv.breakdown === undefined) return {};
  if (argv.element === undefined || !SYS_ID.test(String(argv.element).trim())) throw refuse('--breakdown needs --element, the sys_id of one of its elements.');
  const bd = await resolve(sdk, 'breakdowns', argv.breakdown, 'type');
  const [link] = await read(sdk, 'pa_indicator_breakdowns', `indicator=${raw(ind.sys_id)}^breakdown=${raw(bd.sys_id)}`, 'sys_id', 1);
  if (!link) throw refuse(`Breakdown "${shown(bd.name)}" is not assigned to "${shown(ind.name)}".`, `Assign it: jsn pa indicators add-breakdown ${raw(ind.sys_id)} --breakdown ${raw(bd.sys_id)}`);
  return { breakdown: raw(bd.sys_id), element: String(argv.element).trim() };
}

const yyyymmdd = (value, flag) => dateArg(value, flag)?.replaceAll('-', '');

export async function planTarget(app, argv) {
  const value = number(argv.value, '--value');
  if (value === undefined) throw refuse('--value is required.');
  const from = yyyymmdd(argv.from, '--from');
  if (!from) throw refuse('--from is required: the date the target applies from, YYYY-MM-DD.');
  const review = yyyymmdd(argv.review, '--review');
  if (review && review <= from) throw refuse('--review must be after --from.');
  const ind = await resolve(app.sdk, 'indicators', argv.indicator, 'type');
  const scope = await element(app.sdk, argv, ind);
  const existing = await read(app.sdk, 'pa_targets', `indicator=${raw(ind.sys_id)}^${scope.breakdown ? `breakdown=${scope.breakdown}^element=${scope.element}` : 'breakdownISEMPTY'}`, 'sys_id', 1);
  if (existing.length) throw refuse(`"${shown(ind.name)}" already has a target ${scope.breakdown ? 'for that element ' : ''}[${raw(existing[0].sys_id)}].`, `Add a value to it: jsn pa targets update ${raw(existing[0].sys_id)} --value ${value} --from ${argv.from}`);
  return { table: 'pa_targets', label: `target on "${shown(ind.name)}"`, body: { indicator: raw(ind.sys_id), active: 'true', ...scope },
    value: { table: 'pa_target_values', label: 'target value', body: { value: String(value), target_at: from, ...(review ? { target_review: review } : {}) } } };
}

export async function planTargetUpdate(app, argv) {
  const id = String(argv.target ?? '').trim();
  if (!SYS_ID.test(id)) throw refuse('<target> must be the target\'s sys_id; jsn pa targets list --indicator <indicator> shows it.');
  const value = number(argv.value, '--value');
  const from = yyyymmdd(argv.from, '--from');
  if ((value === undefined) !== (from === undefined)) throw refuse('--value and --from go together: the value and the date it applies from.');
  const review = yyyymmdd(argv.review, '--review');
  if (review && value === undefined) throw refuse('--review goes with --value and --from.');
  const [row] = await read(app.sdk, 'pa_targets', `sys_id=${id}`, 'sys_id,indicator,active,sys_scope', 1);
  if (!row) throw refuse(`No target ${id}.`);
  const body = { ...(argv.active !== undefined ? { active: argv.active ? 'true' : 'false' } : {}) };
  if (!Object.keys(body).length && value === undefined) throw refuse('Give something to change: --value with --from, or --active.');
  const plan = { table: 'pa_targets', sys_id: id, label: `target on "${shown(row.indicator)}"`, scope: raw(row.sys_scope), body: unchanged(row, body) };
  if (value !== undefined) {
    const values = await read(app.sdk, 'pa_target_values', `target=${id}^ORDERBYtarget_at`, 'sys_id,target,value,target_at,target_review', 200);
    const at = values.find(v => raw(v.target_at) === from);
    // The platform's "Check valid start and review target date" rule refuses a value whose dates overlap another's range,
    // start to review date inclusive (checked live: a value may start the day after another's review date, not on it).
    const clash = values.find(v => v !== at && ((raw(v.target_review) && from >= raw(v.target_at) && from <= raw(v.target_review)) || (review && raw(v.target_at) >= from && raw(v.target_at) <= review)));
    if (clash) throw refuse(`A value from ${raw(clash.target_at)}${raw(clash.target_review) ? ` with review ${raw(clash.target_review)}` : ''} overlaps ${from}${review ? ` to ${review}` : ''}; the platform refuses overlapping target values.`, "Start the new value after the other value's review date.");
    const valueBody = { value: String(value), target_at: from, ...(review ? { target_review: review } : {}) };
    const changed = at ? unchanged(at, valueBody) : valueBody;
    if (Object.keys(changed).length) plan.value = { table: 'pa_target_values', ...(at ? { sys_id: raw(at.sys_id) } : {}), label: 'target value', body: changed };
  }
  if (!Object.keys(plan.body).length && !plan.value) throw refuse('Nothing to change: the target already has those values.');
  return plan;
}

const CONDITIONS = ['more_than', 'less_than', 'all_time_high', 'all_time_low'];
export async function planThreshold(app, argv) {
  const condition = String(argv.condition ?? '').trim();
  if (!CONDITIONS.includes(condition)) throw refuse(`--condition must be one of ${CONDITIONS.join(', ')}.`);
  const value = number(argv.value, '--value');
  if (condition.startsWith('all_time') ? value !== undefined : value === undefined) throw refuse(condition.startsWith('all_time') ? `--condition ${condition} takes no --value.` : `--condition ${condition} needs --value.`);
  const ind = await resolve(app.sdk, 'indicators', argv.indicator, 'type');
  const scope = await element(app.sdk, argv, ind);
  return { table: 'pa_thresholds', label: `threshold on "${shown(ind.name)}"`, body: { indicator: raw(ind.sys_id), condition, ...(value !== undefined ? { value: String(value) } : {}), active: 'true', create_score_notes: argv.comment ? 'true' : 'false', ...scope } };
}

export async function planThresholdUpdate(app, argv) {
  const id = String(argv.threshold ?? '').trim();
  if (!SYS_ID.test(id)) throw refuse('<threshold> must be the threshold\'s sys_id; jsn pa thresholds list --indicator <indicator> shows it.');
  if (argv.condition !== undefined && !CONDITIONS.includes(String(argv.condition))) throw refuse(`--condition must be one of ${CONDITIONS.join(', ')}.`);
  const value = number(argv.value, '--value');
  const [row] = await read(app.sdk, 'pa_thresholds', `sys_id=${id}`, 'sys_id,indicator,condition,value,active,create_score_notes,sys_scope', 1);
  if (!row) throw refuse(`No threshold ${id}.`);
  const condition = argv.condition ?? raw(row.condition);
  if (condition.startsWith('all_time') && value !== undefined) throw refuse(`--condition ${condition} takes no --value.`);
  if (!condition.startsWith('all_time') && value === undefined && raw(row.value) === '') throw refuse(`--condition ${condition} needs --value.`);
  const body = { ...(argv.condition !== undefined ? { condition } : {}), ...(value !== undefined ? { value: String(value) } : {}), ...(argv.active !== undefined ? { active: argv.active ? 'true' : 'false' } : {}), ...(argv.comment !== undefined ? { create_score_notes: argv.comment ? 'true' : 'false' } : {}) };
  return { table: 'pa_thresholds', sys_id: id, label: `threshold on "${shown(row.indicator)}"`, scope: raw(row.sys_scope), body: changes('threshold', row, body) };
}

// ---- Jobs ----

function jobFields(argv, current = {}) {
  const body = {};
  if (argv.run !== undefined) { if (!RUN_TYPES.includes(argv.run)) throw refuse(`--run must be one of ${RUN_TYPES.join(', ')}.`); body.run_type = argv.run; }
  if (argv.time !== undefined) {
    if (!/^([01]\d|2[0-3]):[0-5]\d:[0-5]\d$/.test(String(argv.time))) throw refuse('--time must be HH:MM:SS, in the job\'s Run as time zone.');
    body.run_time = `1970-01-01 ${argv.time}`;
  }
  if (argv.active !== undefined) body.active = argv.active ? 'true' : 'false';
  if (argv.startAgo !== undefined || argv.endAgo !== undefined || argv.unit !== undefined) {
    const start = int(argv.startAgo ?? current.start, '--start-ago', 0, 10000), end = int(argv.endAgo ?? current.end, '--end-ago', 0, 10000);
    const unit = argv.unit ?? current.unit ?? 'days';
    if (start === undefined || end === undefined) throw refuse('--start-ago and --end-ago go together: how many periods back collection starts and ends.');
    if (!UNITS.includes(unit)) throw refuse(`--unit must be one of ${UNITS.join(', ')}.`);
    if (end > start) throw refuse('--end-ago must be at most --start-ago: collection runs from the older date to the newer.');
    Object.assign(body, { score_operator: 'relative', score_relative_start: String(start), score_relative_start_interval: unit, score_relative_end: String(end), score_relative_end_interval: unit });
  }
  return body;
}

export async function planJob(app, argv) {
  const name = text(argv.name, '--name');
  const body = { name, run_type: 'daily', run_time: '1970-01-01 00:00:00', active: 'true', score_operator: 'relative', score_relative_start: '1', score_relative_start_interval: 'days', score_relative_end: '1', score_relative_end_interval: 'days', ...jobFields(argv, { start: 1, end: 1, unit: 'days' }) };
  await unique(app.sdk, 'jobs', name);
  return { table: 'sysauto_pa', label: `job "${name}"`, body };
}

export async function planJobUpdate(app, argv) {
  if (argv.name !== undefined) text(argv.name, '--name');
  jobFields({ ...argv, startAgo: undefined, endAgo: undefined, unit: undefined }); // the input-only checks, before any read
  if (argv.unit !== undefined && !UNITS.includes(argv.unit)) throw refuse(`--unit must be one of ${UNITS.join(', ')}.`);
  int(argv.startAgo, '--start-ago', 0, 10000); int(argv.endAgo, '--end-ago', 0, 10000);
  if (argv.startAgo !== undefined && argv.endAgo !== undefined && argv.endAgo > argv.startAgo) throw refuse('--end-ago must be at most --start-ago: collection runs from the older date to the newer.');
  const row = await resolve(app.sdk, 'jobs', argv.job, 'run_type,run_time,active,score_operator,score_relative_start,score_relative_start_interval,score_relative_end,score_relative_end_interval,sys_scope');
  const body = jobFields(argv, raw(row.score_operator) === 'relative' ? { start: Number(raw(row.score_relative_start)), end: Number(raw(row.score_relative_end)), unit: raw(row.score_relative_start_interval) } : {});
  if (argv.name !== undefined) { body.name = text(argv.name, '--name'); if (body.name.toLowerCase() !== shown(row.name).toLowerCase()) await unique(app.sdk, 'jobs', body.name); }
  return { table: 'sysauto_pa', sys_id: raw(row.sys_id), label: `job "${shown(row.name)}"`, scope: raw(row.sys_scope), body: changes('job', row, body) };
}

export async function planJobIndicator(app, argv) {
  const job = await resolve(app.sdk, 'jobs', argv.job, 'active');
  const ind = await resolve(app.sdk, 'indicators', argv.indicator, 'type');
  if (raw(ind.type) !== '1') throw refuse(`"${shown(ind.name)}" is a ${choice(CHOICES.type, ind.type)} indicator; a job collects only automated indicators.`);
  const [link] = await read(app.sdk, 'pa_job_indicators', `job=${raw(job.sys_id)}^indicator=${raw(ind.sys_id)}`, 'sys_id', 1);
  if (link) throw refuse(`"${shown(job.name)}" already collects "${shown(ind.name)}" [${raw(link.sys_id)}].`);
  const collect = argv.breakdowns === false ? '3' : '1';
  return { table: 'pa_job_indicators', label: `"${shown(ind.name)}" in job "${shown(job.name)}"`, body: { job: raw(job.sys_id), indicator: raw(ind.sys_id), collect, collect_indicator: argv.breakdownsOnly ? 'false' : 'true', active: 'true' } };
}

// ---- Run a job ----

const MARK = 'JSN_PA_RUN:';
// ES5, as background scripts run: the Execute Now button's own condition, then its call.
const runScript = id => `(function () {
  var out = { found: false };
  var gr = new GlideRecord('sysauto_pa');
  if (gr.get('${id}')) {
    out.found = true;
    out.allowed = gr.canRead() && gr.canWrite() && !gr.getED().getBooleanAttribute('disable_execute_now') && new SNC.PADomainUtils().isWriteable('sysauto_pa', gr.getUniqueValue());
    var log = new GlideRecord('pa_job_logs'); log.addQuery('job', gr.getUniqueValue()); log.orderByDesc('sys_created_on'); log.setLimit(1); log.query();
    out.collecting = log.next() && log.getValue('state') == 'collecting' ? log.getUniqueValue() : null;
    if (out.allowed && !out.collecting) {
      try { SncTriggerSynchronizer.executeNow(gr); out.started = true; } catch (e) { out.error = String(e && e.message ? e.message : e); }
    }
  }
  gs.print('${MARK}' + JSON.stringify(out));
})();`;

const LOG_FIELDS = 'sys_id,job,state,sys_created_on,completed,inserts,updates,deletes,errors,warnings';
const latest = async (sdk, id) => (await read(sdk, 'pa_job_logs', `job=${id}^ORDERBYDESCsys_created_on`, LOG_FIELDS, 1))[0] || null;

export async function planRun(app, argv) {
  const timeout = int(argv.timeout ?? 600, '--timeout', 10, 3600);
  const job = await resolve(app.sdk, 'jobs', argv.job, 'active,run_type,score_operator,score_relative_start,score_relative_start_interval,score_relative_end,score_relative_end_interval,score_fixed_start,score_fixed_end');
  const links = await read(app.sdk, 'pa_job_indicators', `job=${raw(job.sys_id)}^active=true`, 'sys_id,job,indicator', 501);
  if (!links.length) throw refuse(`"${shown(job.name)}" collects no indicator.`, `Add one: jsn pa jobs add-indicator ${raw(job.sys_id)} --indicator <indicator>`);
  const last = await latest(app.sdk, raw(job.sys_id));
  if (last && raw(last.state) === 'collecting') throw refuse(`"${shown(job.name)}" is collecting now (log ${raw(last.sys_id)}).`, `Watch it: jsn pa jobs log ${raw(job.sys_id)}`);
  return { job, timeout, indicators: links.slice(0, 500).map(link => ({ sys_id: raw(link.indicator), name: shown(link.indicator) })), last };
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

export async function runJob(app, plan, { wait = true, poll = 5000 } = {}) {
  const sdk = app.sdk, id = raw(plan.job.sys_id);
  const run = await sdk.runBackgroundScript(runScript(id), 'global', { rollback: false, finished: /JSN_PA_RUN:\{/ });
  const line = String(run.output ?? '').match(/JSN_PA_RUN:(\{[^\r\n]*\})/);
  let out;
  try { out = JSON.parse(line?.[1]); } catch { /* reported below */ }
  if (!out || typeof out.found !== 'boolean') throw new AppError(CodeAPI, `The run script printed no result, so whether "${shown(plan.job.name)}" started is unknown. Check with jsn pa jobs show ${id}.`);
  if (!out.found) throw refuse(`Job ${id} was not found by the run script.`);
  if (out.collecting) throw refuse(`"${shown(plan.job.name)}" started collecting (log ${out.collecting}) before this run.`);
  if (!out.allowed) throw refuse(`The platform does not let this user run "${shown(plan.job.name)}": Execute Now needs read and write on the job and its domain.`);
  if (!out.started) throw new AppError(CodeAPI, `Execute Now failed for "${shown(plan.job.name)}": ${out.error || 'no reason given'}. It may not have started; check with jsn pa jobs show ${id}.`);
  const result = { started: true, job: { sys_id: id, name: shown(plan.job.name) }, execution: run.execution_id ?? null };
  if (!wait) return { ...result, waited: false };
  const before = raw(plan.last?.sys_id), deadline = Date.now() + plan.timeout * 1000;
  // Short jobs finish in seconds, so the first polls come sooner.
  for (let attempt = 1; ; attempt++) {
    const log = await latest(sdk, id);
    if (log && raw(log.job) !== id) throw malformed(`a job log is not for job ${id}`);
    if (log && raw(log.sys_id) !== before && raw(log.state) !== 'collecting') {
      const detail = await jobLog(sdk, id, { log: raw(log.sys_id) });
      return { ...result, waited: true, finished: true, log: detail.log, problems: detail.rows };
    }
    if (Date.now() >= deadline) return { ...result, waited: true, finished: false, log: log && raw(log.sys_id) !== before ? { sys_id: raw(log.sys_id), state: choice(CHOICES.log_state, log.state) } : null };
    await sleep(Math.min(poll, 250 * attempt));
  }
}
