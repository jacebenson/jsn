// jsn pa configuration nouns: indicator groups and their members, units, scripts, bucket groups and buckets, time series,
// chart and target colour schemes, and business calendar retention. Each is described for pa-records, which reads,
// plans and writes them; the checks here are the ones the forms' business rules make, asked before the first write.
import { AppError, CodeAPI, errUsage, errUsageHint } from './errors.js';
import { NOTHING, fieldsOn, raw, read, readIn, shown } from './pa-records.js';

const conflict = (message, hint) => errUsageHint(`${message} ${NOTHING}`, hint);
// A whole-table read for the audit, refused rather than judged on a partial page.
async function every(sdk, table, query, fields, cap) {
  const rows = await read(sdk, table, query, fields, cap + 1);
  if (rows.length > cap) throw new AppError(CodeAPI, `${table} has more than ${cap} matching rows; the audit reads at most ${cap}, so it cannot judge them.`);
  return rows;
}
const refName = value => shown(value) || raw(value);
const n = value => raw(value) === '' ? null : Number(raw(value).replace(/,/g, ''));

async function unique(sdk, plan, spec, field, flag) {
  if (!Object.hasOwn(plan.body, field) || (plan.action === 'update' && plan.body[field].toLowerCase() === raw(plan.before[field]).toLowerCase())) return;
  const [taken] = await read(sdk, spec.table, `${field}=${plan.body[field]}`, field, 1);
  if (taken && raw(taken.sys_id) !== plan.sys_id) throw conflict(`A ${spec.what} named "${plan.body[field]}" already exists [${raw(taken.sys_id)}].`, `Change it: jsn pa ${spec.noun} update ${raw(taken.sys_id)} --${flag} ...`);
}

// Buckets cover [start, end): a value equal to End falls in the next bucket; a blank start or end is open.
export function bucketProblems(buckets) {
  const sorted = [...buckets].sort((a, b) => (a.start ?? -Infinity) - (b.start ?? -Infinity));
  const gaps = [], overlaps = [];
  for (let i = 0; i < sorted.length; i++) {
    for (let j = i + 1; j < sorted.length; j++) {
      const [a, b] = [sorted[i], sorted[j]];
      if ((a.start ?? -Infinity) < (b.end ?? Infinity) && (b.start ?? -Infinity) < (a.end ?? Infinity)) overlaps.push({ a: a.name, b: b.name, a_id: a.sys_id, b_id: b.sys_id });
    }
    const next = sorted[i + 1];
    if (next && sorted[i].end !== null && next.start !== null && sorted[i].end < next.start) gaps.push({ from: sorted[i].end, to: next.start, after: sorted[i].name, before: next.name });
  }
  return { gaps, overlaps };
}
const bucket = row => ({ sys_id: raw(row.sys_id), name: shown(row.name), start: n(row.start), end: n(row.end) });
const range = b => `${b.start ?? '(open)'} to ${b.end ?? '(open)'}`;
const problemText = ({ gaps, overlaps }) => [...gaps.map(g => `gap: ${g.from} to ${g.to} falls in no bucket (between ${g.after} and ${g.before})`), ...overlaps.map(o => `overlap: ${o.a} and ${o.b}`)];

const COLOURS = Array.from({ length: 32 }, (_, i) => `color_${i + 1}`);
// current.<column> (or the first column of a dot-walk); a method call such as current.getValue( is not a column.
const CURRENT = /\bcurrent\.([A-Za-z_]\w*)\b(?!\s*\()/g;

export const groups = {
  noun: 'groups', table: 'pa_tags', what: 'indicator group', name: 'label', byName: true,
  describe: 'Indicator groups: list, show with their indicators, create and update',
  columns: { label: 'text', description: 'text' },
  write: { label: { field: 'label', type: 'text', required: true, max: 40, describe: 'Group label' }, description: { field: 'description', type: 'text', multiline: true, max: 4000, describe: 'Description' } },
  check: (sdk, plan) => unique(sdk, plan, groups, 'label', 'label'),
  show: async (sdk, record) => {
    const rows = await read(sdk, 'pa_m2m_indicator_tags', `tag=${record.sys_id}^ORDERBYorder`, 'indicator,order', 501);
    return { indicators: rows.slice(0, 500).map(row => ({ link: raw(row.sys_id), sys_id: raw(row.indicator), name: refName(row.indicator), order: n(row.order) })), ...(rows.length > 500 ? { warnings: ['More than 500 indicators; the first 500 are shown.'] } : {}) };
  },
  format: data => [`${data.record.label} [${data.record.sys_id}]${data.record.description ? `\n  ${data.record.description}` : ''}`, `  Indicators (${data.indicators.length}):`, ...data.indicators.map(i => `    ${i.order ?? '-'}  ${i.name} [${i.sys_id}]`)].join('\n'),
  summary: data => `${data.record.label}: ${data.indicators.length} indicator(s)`,
  example: { create: 'Example: jsn pa groups create --label "Service desk" --yes' },
};

export const groupMembers = {
  noun: 'groupmembers', table: 'pa_m2m_indicator_tags', what: 'group member', name: 'sys_id', order: 'tag^ORDERBYorder', createVerb: 'add', verbs: ['list', 'add', 'update'],
  describe: 'Indicators in indicator groups: list, add one, change its order',
  columns: { tag: 'ref', indicator: 'ref', order: 'num' },
  filters: { group: { field: 'tag', kind: 'group', describe: 'Only this group (label or sys_id)' }, indicator: { field: 'indicator', kind: 'indicator', describe: 'Only this indicator (name or sys_id)' } },
  line: r => `${r.tag?.name ?? '-'}: ${r.order ?? '-'}  ${r.indicator?.name ?? '-'} [${r.sys_id}]`,
  createDescribe: 'Add an indicator to an indicator group',
  write: { group: { field: 'tag', type: 'ref', kind: 'group', required: true, fixed: true, describe: 'Group label or sys_id' },
    indicator: { field: 'indicator', type: 'ref', kind: 'indicator', required: true, fixed: true, describe: 'Indicator name or sys_id' },
    order: { field: 'order', type: 'int', min: 0, describe: 'Position in the group' } },
  writeNote: 'All indicators in a group must use the same calendar (the group\'s business rule); jsn refuses one that does not, and a second link to the same indicator.',
  check: async (sdk, plan) => {
    if (plan.action !== 'create') return;
    const members = await read(sdk, 'pa_m2m_indicator_tags', `tag=${plan.body.tag}`, 'indicator', 1001);
    if (members.some(row => raw(row.indicator) === plan.body.indicator)) throw conflict(`${refName(plan.refs.indicator.name)} is already in ${refName(plan.refs.group.label)}.`, `See it: jsn pa groups show ${plan.body.tag}`);
    const calendar = row => raw(row.calendar) && raw(row.calendar) !== 'standard' ? `${raw(row.calendar)}/${raw(row.calendar_freq)}` : 'standard';
    const others = await readIn(sdk, 'pa_indicators', 'sys_id', members.map(row => raw(row.indicator)), 'name,calendar,calendar_freq');
    const differ = others.find(row => calendar(row) !== calendar(plan.refs.indicator));
    if (differ) throw errUsage(`${refName(plan.refs.indicator.name)} uses calendar ${calendar(plan.refs.indicator)}, but ${refName(differ.name)} in the group uses ${calendar(differ)}; all indicators in a group must use the same calendar. ${NOTHING}`);
  },
  example: { add: 'Example: jsn pa groupmembers add --group "Service desk" --indicator "Number of open incidents" --order 10 --yes' },
};

export const units = {
  noun: 'units', table: 'pa_units', what: 'unit', name: 'name', byName: true,
  describe: 'Units for indicator scores: list, show with the indicators that use one, create and update',
  columns: { name: 'text', format: 'text' },
  line: r => `${r.name}  ${r.format ?? '-'} [${r.sys_id}]`,
  write: { name: { field: 'name', type: 'text', required: true, max: 40, describe: 'Unit name, such as Gallons' },
    template: { field: 'format', type: 'text', max: 40, pattern: /\{0\}/, patternText: 'must hold {0} where the number goes, such as {0}% or ${0}', describe: 'Format of a score: {0} is the number, such as "{0} Gal" or "${0}"' } },
  check: (sdk, plan) => unique(sdk, plan, units, 'name', 'name'),
  show: async (sdk, record) => {
    const rows = await read(sdk, 'pa_indicators', `unit=${record.sys_id}^ORDERBYname`, 'name', 51);
    return { indicators: rows.slice(0, 50).map(row => ({ sys_id: raw(row.sys_id), name: refName(row.name) })), more_indicators: rows.length > 50 };
  },
  format: data => [`${data.record.name} [${data.record.sys_id}]: ${data.record.format ?? 'no format'}`, `  Used by ${data.indicators.length}${data.more_indicators ? '+' : ''} indicator(s)${data.indicators.length ? `: ${data.indicators.map(i => i.name).join(', ')}` : ''}`].join('\n'),
  example: { create: 'Example: jsn pa units create --name Gallons --template "{0} Gal" --yes' },
};

export const scripts = {
  noun: 'scripts', table: 'pa_scripts', what: 'PA script', name: 'name', byName: true,
  describe: 'PA scripts for indicators and breakdown mappings: list, show with what uses them, create and update',
  columns: { name: 'text', table: 'raw', arguments: 'raw', description: 'text' },
  line: r => `${r.name} on ${r.table ?? '-'} (${r.arguments ?? 'no fields'}) [${r.sys_id}]`,
  write: { name: { field: 'name', type: 'text', required: true, max: 80, describe: 'Script name' },
    table: { field: 'table', type: 'table', required: true, describe: 'Facts table: only indicators and mappings on this table can use the script' },
    fields: { field: 'arguments', type: 'text', required: true, pattern: /^[a-z0-9_]+(\.[a-z0-9_]+)*(,[a-z0-9_]+(\.[a-z0-9_]+)*)*$/, patternText: 'must be column names separated by commas, such as opened_at,assigned_to.department', describe: 'Columns the script reads as current.<column>, comma-separated' },
    'script-file': { field: 'script', type: 'file', required: true, describe: 'File holding the script' },
    description: { field: 'description', type: 'text', multiline: true, max: 4000, describe: 'Description' } },
  writeNote: 'The script may read only current.<column> for the columns in --fields, plus score_start and score_end; jsn refuses any other current.<column>, a column the table does not have, and a facts table change while an indicator or mapping uses the script (the form\'s business rule).',
  check: async (sdk, plan) => {
    await unique(sdk, plan, scripts, 'name', 'name');
    if (plan.action === 'update' && Object.hasOwn(plan.body, 'table') && plan.body.table !== raw(plan.before.table)) {
      const users = await usersOf(sdk, plan.sys_id);
      if (users.indicators.length || users.mappings.length) throw conflict(`The facts table cannot change: ${users.indicators.length} indicator(s) and ${users.mappings.length} breakdown mapping(s) use this script.`, `See them: jsn pa scripts show ${plan.sys_id}`);
    }
    const table = plan.value('table'), fields = [...new Set(plan.value('arguments').split(',').filter(Boolean).map(field => field.split('.')[0]))];
    if (Object.hasOwn(plan.body, 'table') || Object.hasOwn(plan.body, 'arguments')) await fieldsOn(sdk, table, fields, '--fields');
    if (!['table', 'arguments', 'script'].some(field => Object.hasOwn(plan.body, field))) return;
    const used = [...plan.value('script').matchAll(CURRENT)].map(m => m[1]).filter(field => !fields.includes(field));
    if (used.length) throw errUsageHint(`The script reads ${[...new Set(used)].map(f => `current.${f}`).join(', ')}, which ${used.length > 1 ? 'are' : 'is'} not in --fields (${plan.value('arguments')}). ${NOTHING}`, 'Add the column to --fields, or read it another way.');
  },
  show: async (sdk, record) => {
    const [row] = await read(sdk, 'pa_scripts', `sys_id=${record.sys_id}`, 'script', 1);
    return { script: raw(row?.script), ...await usersOf(sdk, record.sys_id) };
  },
  format: data => [`${data.record.name} [${data.record.sys_id}] on ${data.record.table}, fields ${data.record.arguments ?? '-'}`, ...(data.record.description ? [`  ${data.record.description}`] : []),
    `  Indicators (${data.indicators.length}): ${data.indicators.map(i => i.name).join(', ') || 'none'}`, `  Breakdown mappings (${data.mappings.length}): ${data.mappings.map(m => `${m.breakdown} on ${m.facts_table}`).join(', ') || 'none'}`,
    '  Script:', ...data.script.split('\n').map(line => `    ${line}`)].join('\n'),
  example: { create: 'Example: jsn pa scripts create --name "Incident age (days)" --table incident --fields opened_at --script-file age.js --yes' },
};

async function usersOf(sdk, id) {
  const [indicators, mappings] = await Promise.all([read(sdk, 'pa_indicators', `script=${id}^ORDERBYname`, 'name', 101), read(sdk, 'pa_breakdown_mappings', `script=${id}`, 'breakdown,facts_table', 101)]);
  return { indicators: indicators.map(row => ({ sys_id: raw(row.sys_id), name: refName(row.name) })), mappings: mappings.map(row => ({ sys_id: raw(row.sys_id), breakdown: refName(row.breakdown), facts_table: raw(row.facts_table) })) };
}

export const bucketGroups = {
  noun: 'bucketgroups', table: 'pa_bucket_groups', what: 'bucket group', name: 'name', byName: true,
  describe: 'Bucket groups: list, show with their buckets and any gap or overlap, create and update',
  columns: { name: 'text', description: 'text' },
  write: { name: { field: 'name', type: 'text', required: true, max: 80, describe: 'Bucket group name' }, description: { field: 'description', type: 'text', multiline: true, max: 4000, describe: 'Description' } },
  check: (sdk, plan) => unique(sdk, plan, bucketGroups, 'name', 'name'),
  show: async (sdk, record) => {
    const buckets = (await read(sdk, 'pa_buckets', `bucket_group=${record.sys_id}^ORDERBYstart`, 'name,start,end', 201)).map(bucket);
    return { buckets, ...bucketProblems(buckets) };
  },
  format: data => [`${data.record.name} [${data.record.sys_id}]`, ...data.buckets.map(b => `  ${b.name}: ${range(b)} [${b.sys_id}]`), ...problemText(data).map(p => `  ${p}`)].join('\n'),
  summary: data => `${data.record.name}: ${data.buckets.length} bucket(s), ${data.gaps.length} gap(s), ${data.overlaps.length} overlap(s)`,
  example: { create: 'Example: jsn pa bucketgroups create --name "Age (days)" --yes' },
};

export const buckets = {
  noun: 'buckets', table: 'pa_buckets', what: 'bucket', name: 'name', order: 'bucket_group^ORDERBYstart', verbs: ['list', 'show', 'create', 'update'],
  describe: 'Buckets in bucket groups: list, show, create and update, refusing overlaps',
  columns: { name: 'text', bucket_group: 'ref', start: 'num', end: 'num' },
  filters: { group: { field: 'bucket_group', kind: 'bucketgroup', describe: 'Only this bucket group (name or sys_id)' } },
  line: r => `${r.bucket_group?.name ?? '-'}: ${r.name}  ${range(r)} [${r.sys_id}]`,
  write: { group: { field: 'bucket_group', type: 'ref', kind: 'bucketgroup', required: true, fixed: true, describe: 'Bucket group name or sys_id' },
    name: { field: 'name', type: 'text', required: true, max: 40, describe: 'Bucket name, the element people see' },
    start: { field: 'start', type: 'decimal', describe: 'Lowest value in the bucket (inclusive); leave out for no lower bound' },
    end: { field: 'end', type: 'decimal', describe: 'First value past the bucket (exclusive); leave out for no upper bound' } },
  writeNote: 'A bucket holds values from Start up to but not including End. jsn refuses a bucket that overlaps another in its group, and warns when it leaves a gap.',
  check: async (sdk, plan) => {
    const group = plan.value('bucket_group');
    const me = { sys_id: plan.sys_id || 'new', name: plan.value('name'), start: plan.value('start') === '' ? null : Number(plan.value('start')), end: plan.value('end') === '' ? null : Number(plan.value('end')) };
    if (me.start !== null && me.end !== null && me.start >= me.end) throw errUsage(`--start ${me.start} must be below --end ${me.end}. ${NOTHING}`);
    const others = (await read(sdk, 'pa_buckets', `bucket_group=${group}`, 'name,start,end', 501)).map(bucket).filter(b => b.sys_id !== plan.sys_id);
    const { gaps, overlaps } = bucketProblems([...others, me]);
    const mine = overlaps.filter(o => o.a_id === me.sys_id || o.b_id === me.sys_id);
    if (mine.length) throw conflict(`${me.name} (${range(me)}) overlaps ${mine.map(o => o.a_id === me.sys_id ? o.b : o.a).join(', ')} in the group.`, `See the group: jsn pa bucketgroups show ${group}`);
    plan.warnings.push(...gaps.filter(g => g.after === me.name || g.before === me.name).map(g => `values from ${g.from} up to ${g.to} fall in no bucket (between ${g.after} and ${g.before})`));
  },
  example: { create: 'Example: jsn pa buckets create --group "Age (days)" --name "0-7 days" --start 0 --end 7 --yes' },
};

export const timeseries = {
  noun: 'timeseries', table: 'pa_aggregates', what: 'time series', name: 'name', byName: true, order: 'order', verbs: ['list', 'show'],
  describe: 'Time series (read only: the platform says never alter or add one): list, show with the indicators that use or exclude it',
  columns: { name: 'text', func: 'text', range: 'num', interval: 'text', order: 'num' },
  line: r => `${r.name}  ${r.func}, ${r.range} x ${r.interval} [${r.sys_id}]`,
  show: async (sdk, record) => {
    const [defaults, excluded] = await Promise.all([read(sdk, 'pa_indicators', `default_aggregate=${record.sys_id}^ORDERBYname`, 'name', 51), read(sdk, 'pa_indicator_aggregate_excl', `aggregate=${record.sys_id}`, 'indicator', 51)]);
    return { default_for: defaults.map(row => ({ sys_id: raw(row.sys_id), name: refName(row.name) })), excluded_by: excluded.map(row => ({ sys_id: raw(row.indicator), name: refName(row.indicator) })) };
  },
  format: data => [`${data.record.name} [${data.record.sys_id}]: ${data.record.func}, ${data.record.range} x ${data.record.interval}`, `  Default for: ${data.default_for.map(i => i.name).join(', ') || 'none'}`, `  Excluded by: ${data.excluded_by.map(i => i.name).join(', ') || 'none'}`].join('\n'),
};

export const chartSchemes = {
  noun: 'chartschemes', table: 'pa_chart_color_schemes', what: 'chart colour scheme', name: 'name', byName: true,
  describe: 'Chart colour schemes: list, show with their colours, create and update',
  columns: { name: 'text', description: 'text', color_1: 'ref', color_2: 'ref' },
  line: r => `${r.name} [${r.sys_id}]`,
  write: { name: { field: 'name', type: 'text', required: true, max: 80, describe: 'Scheme name' }, description: { field: 'description', type: 'text', multiline: true, max: 4000, describe: 'Description' },
    colors: { type: 'refs', kind: 'colour', fields: COLOURS, required: true, minItems: 2, maxItems: 32, describe: '2 to 32 colour definitions (sys_report_color names or sys_ids), comma-separated, in order' } },
  writeNote: 'A scheme needs at least two colours and holds up to 32; --colors replaces them all, in the order given.',
  check: async (sdk, plan) => {
    await unique(sdk, plan, chartSchemes, 'name', 'name');
  },
  show: async (sdk, record) => {
    const [row] = await read(sdk, 'pa_chart_color_schemes', `sys_id=${record.sys_id}`, COLOURS.join(','), 1);
    return { colors: COLOURS.filter(field => raw(row?.[field])).map(field => ({ sys_id: raw(row[field]), name: refName(row[field]) })) };
  },
  format: data => [`${data.record.name} [${data.record.sys_id}]${data.record.description ? `: ${data.record.description}` : ''}`, ...data.colors.map((c, i) => `  ${i + 1}. ${c.name} [${c.sys_id}]`)].join('\n'),
  example: { create: 'Example: jsn pa chartschemes create --name "Brand" --colors "Brand blue,Brand grey" --yes' },
};

const RANGES = ['range_from_1', 'range_from_2', 'range_from_3', 'range_from_4'];
const RANGE_COLOURS = ['range_color_1', 'range_color_2', 'range_color_3', 'range_color_4', 'range_end_color'];
export const targetSchemes = {
  noun: 'targetschemes', table: 'pa_target_color_schemes', what: 'target colour scheme', name: 'name', byName: true,
  describe: 'Target colour schemes: list, show their ranges, create and update',
  columns: { name: 'text', description: 'text', ...Object.fromEntries(RANGES.map(f => [f, 'num'])), ...Object.fromEntries(RANGE_COLOURS.map(f => [f, 'ref'])) },
  line: r => `${r.name} [${r.sys_id}]`,
  write: { name: { field: 'name', type: 'text', required: true, max: 80, describe: 'Scheme name' }, description: { field: 'description', type: 'text', multiline: true, max: 4000, describe: 'Description' },
    from: { type: 'numbers', fields: RANGES, required: true, describe: 'The four range limits (gap to target, %), lowest first, comma-separated' },
    colors: { type: 'refs', kind: 'colour', fields: RANGE_COLOURS, required: true, minItems: 5, maxItems: 5, describe: 'Five colour definitions, comma-separated: below limit 1, from limit 1, 2, 3, and from limit 4' } },
  writeNote: 'Each range limit must be higher than the one before it (the form\'s business rule).',
  check: async (sdk, plan) => {
    await unique(sdk, plan, targetSchemes, 'name', 'name');
    const limits = RANGES.map(field => Number(plan.value(field)));
    const at = limits.findIndex((limit, i) => i && limit <= limits[i - 1]);
    if (at > 0) throw errUsage(`Range limit ${at + 1} (${limits[at]}) must be higher than range limit ${at} (${limits[at - 1]}). ${NOTHING}`);
  },
  format: data => { const r = data.record; return [`${r.name} [${r.sys_id}]${r.description ? `: ${r.description}` : ''}`, `  below ${r.range_from_1}: ${r.range_color_1?.name ?? '-'}`, ...[1, 2, 3].map(i => `  ${r[`range_from_${i}`]} to ${r[`range_from_${i + 1}`]}: ${r[`range_color_${i + 1}`]?.name ?? '-'}`), `  ${r.range_from_4} and above: ${r.range_end_color?.name ?? '-'}`].join('\n'); },
  example: { create: 'Example: jsn pa targetschemes create --name "Strict" --from "-10,-5,0,5" --colors "Red,Orange,Yellow,Green,Blue" --yes' },
};

export const retention = {
  noun: 'retention', table: 'pa_calendars_retention', what: 'business calendar retention', name: 'business_calendar', order: 'business_calendar',
  describe: 'Score and snapshot retention for business calendar indicators: list, show, create and update',
  columns: { business_calendar: 'ref', score_periods: 'num', snapshot_periods: 'num', forecast_periodicity: 'num' },
  line: r => `${r.business_calendar?.name ?? '-'}: keep ${r.score_periods ?? '-'} score and ${r.snapshot_periods ?? '-'} snapshot periods, seasonality ${r.forecast_periodicity ?? '-'} [${r.sys_id}]`,
  write: { calendar: { field: 'business_calendar', type: 'ref', kind: 'calendar', required: true, fixed: true, describe: 'Business calendar name or sys_id' },
    'score-periods': { field: 'score_periods', type: 'int', min: 1, describe: 'Periods of scores to keep' },
    'snapshot-periods': { field: 'snapshot_periods', type: 'int', min: 1, describe: 'Periods of snapshots to keep' },
    seasonality: { field: 'forecast_periodicity', type: 'int', min: 1, describe: 'Number of entries that make a season, for forecasts' } },
  writeNote: 'Indicators on a business calendar keep scores and snapshots for these periods instead of the com.snc.pa.dc.keep_* properties; there is one record per calendar.',
  check: async (sdk, plan) => {
    if (plan.action !== 'create') return;
    const [taken] = await read(sdk, 'pa_calendars_retention', `business_calendar=${plan.body.business_calendar}`, 'business_calendar', 1);
    if (taken) throw conflict(`${refName(plan.refs.calendar.calendar_name)} already has a retention record [${raw(taken.sys_id)}].`, `Change it: jsn pa retention update ${raw(taken.sys_id)} --score-periods <n>`);
  },
  example: { create: 'Example: jsn pa retention create --calendar "Fiscal 4-4-5" --score-periods 24 --snapshot-periods 6 --yes' },
};

export const CONFIG_NOUNS = [groups, groupMembers, units, scripts, bucketGroups, buckets, timeseries, chartSchemes, targetSchemes, retention];

// The configuration audit: what a PA admin would want to find before users do. Each check reads at most a bounded page.
export const CONFIG_CHECKS = {
  buckets: { describe: 'Bucket groups with a gap (values that land in no bucket) or overlapping buckets', run: async sdk => {
    const rows = await every(sdk, 'pa_buckets', 'ORDERBYbucket_group', 'name,start,end,bucket_group', 2000);
    const byGroup = new Map();
    for (const row of rows) { const key = raw(row.bucket_group); if (!byGroup.has(key)) byGroup.set(key, { name: refName(row.bucket_group), buckets: [] }); byGroup.get(key).buckets.push(bucket(row)); }
    return [...byGroup].flatMap(([id, g]) => problemText(bucketProblems(g.buckets)).map(text => ({ sys_id: id, name: g.name, finding: text })));
  } },
  groups: { describe: 'Indicator groups with no indicators', run: async sdk => {
    const [tags, links] = await Promise.all([every(sdk, 'pa_tags', 'ORDERBYlabel', 'label', 1000), every(sdk, 'pa_m2m_indicator_tags', '', 'tag', 5000)]);
    const used = new Set(links.map(row => raw(row.tag)));
    return tags.filter(row => !used.has(raw(row.sys_id))).map(row => ({ sys_id: raw(row.sys_id), name: refName(row.label), finding: 'no indicators' }));
  } },
  scripts: { describe: 'PA scripts no indicator or breakdown mapping uses', run: async sdk => {
    const [all, ind, maps] = await Promise.all([every(sdk, 'pa_scripts', 'ORDERBYname', 'name', 1000), every(sdk, 'pa_indicators', 'scriptISNOTEMPTY', 'script', 5000), every(sdk, 'pa_breakdown_mappings', 'scriptISNOTEMPTY', 'script', 5000)]);
    const used = new Set([...ind, ...maps].map(row => raw(row.script)));
    return all.filter(row => !used.has(raw(row.sys_id))).map(row => ({ sys_id: raw(row.sys_id), name: refName(row.name), finding: 'not used' }));
  } },
};
