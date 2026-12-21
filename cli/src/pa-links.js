// jsn pa link nouns: which breakdowns an indicator has, the breakdown pairs, time series and job breakdowns it leaves
// out, the elements of a manual breakdown, and the element filters on a breakdown source. Each is described for
// pa-records; the checks are the ones the forms' business rules make, asked before the first write.
import { AppError, CodeAPI, errUsage, errUsageHint } from './errors.js';
import { NOTHING, conditionOn, raw, read, shown } from './pa-records.js';

const conflict = (message, hint) => errUsageHint(`${message} ${NOTHING}`, hint);
const refName = value => shown(value) || raw(value);
const AUTOMATED = '1', MANUAL_BREAKDOWN = '2', EXCLUDE_THESE = '2';
async function every(sdk, table, query, fields, cap) {
  const rows = await read(sdk, table, query, fields, cap + 1);
  if (rows.length > cap) throw new AppError(CodeAPI, `${table} has more than ${cap} matching rows; the audit reads at most ${cap}, so it cannot judge them.`);
  return rows;
}
// A table and the tables it extends, read from sys_db_object; complete is false when a hop cannot be read.
async function ancestry(sdk, table) {
  const tables = [];
  let query = `name=${table}`;
  for (let hop = 0; hop < 10; hop++) {
    const rows = await read(sdk, 'sys_db_object', query, 'name,super_class', 2);
    if (rows.length !== 1) return { tables: tables.length ? tables : [table], complete: false };
    tables.push(raw(rows[0].name));
    const parent = raw(rows[0].super_class);
    if (!parent) return { tables, complete: true };
    query = `sys_id=${parent}`;
  }
  return { tables, complete: false };
}
const linked = (sdk, indicator) => read(sdk, 'pa_indicator_breakdowns', `indicator=${indicator}`, 'breakdown', 501);

const indicatorBreakdowns = {
  noun: 'indicatorbreakdowns', table: 'pa_indicator_breakdowns', what: 'indicator breakdown', name: 'sys_id', order: 'indicator^ORDERBYorder', createVerb: 'add', verbs: ['list', 'show', 'add', 'update'],
  describe: 'Breakdowns on indicators: list, show, add one, change its order or whether it shows',
  columns: { indicator: 'ref', breakdown: 'ref', order: 'num', display: 'bool' },
  filters: { indicator: { field: 'indicator', kind: 'indicator', describe: 'Only this indicator (name or sys_id)' }, breakdown: { field: 'breakdown', kind: 'breakdown', describe: 'Only this breakdown (name or sys_id)' } },
  line: r => `${r.indicator?.name ?? '-'}: ${r.order ?? '-'}  ${r.breakdown?.name ?? '-'}${r.display === false ? ' (hidden)' : ''} [${r.sys_id}]`,
  createDescribe: 'Add a breakdown to an indicator',
  write: { indicator: { field: 'indicator', type: 'ref', kind: 'indicator', required: true, fixed: true, describe: 'Indicator name or sys_id' },
    breakdown: { field: 'breakdown', type: 'ref', kind: 'breakdown', required: true, fixed: true, describe: 'Breakdown name or sys_id' },
    order: { field: 'order', type: 'int', min: 0, describe: 'Position among the indicator\'s breakdowns' },
    display: { field: 'display', type: 'bool', describe: 'Show the breakdown on the indicator (--no-display hides it)' } },
  writeNote: 'The breakdown cannot change on an existing link: the platform deletes the breakdown exclusions that name the old one. Add a link instead. jsn refuses a second link to the same breakdown, and an automated breakdown with no mapping on the indicator source\'s facts table.',
  check: async (sdk, plan) => {
    if (plan.action !== 'create') return;
    const { indicator, breakdown } = plan.refs;
    if ((await linked(sdk, plan.body.indicator)).some(row => raw(row.breakdown) === plan.body.breakdown)) throw conflict(`${refName(breakdown.name)} is already a breakdown of ${refName(indicator.name)}.`, `See them: jsn pa indicatorbreakdowns list --indicator ${plan.body.indicator}`);
    if (raw(indicator.type) !== AUTOMATED || raw(breakdown.type) !== AUTOMATED) return;
    const [cube] = await read(sdk, 'pa_cubes', `sys_id=${raw(indicator.cube)}`, 'facts_table', 1);
    const facts = raw(cube?.facts_table);
    if (!facts) throw errUsage(`${refName(indicator.name)} has no indicator source facts table to match a breakdown mapping against. ${NOTHING}`);
    const { tables, complete } = await ancestry(sdk, facts);
    const mappings = await read(sdk, 'pa_breakdown_mappings', `breakdown=${plan.body.breakdown}`, 'facts_table', 201);
    if (!mappings.some(row => tables.includes(raw(row.facts_table)))) {
      if (!complete) throw errUsageHint(`Cannot confirm that ${refName(breakdown.name)} maps on ${facts} or a table it extends: the table's ancestry is not readable past ${tables.at(-1)}. ${NOTHING}`, 'A profile that can read sys_db_object can check it.');
      throw conflict(`${refName(breakdown.name)} has no mapping on ${tables.join(' or ')}, the facts table of ${refName(indicator.name)}'s source${mappings.length ? `; it maps ${[...new Set(mappings.map(row => raw(row.facts_table)))].join(', ')}` : ''}.`, `See its mappings: jsn pa breakdowns show ${plan.body.breakdown}`);
    }
  },
  example: { add: 'Example: jsn pa indicatorbreakdowns add --indicator "Number of open incidents" --breakdown Priority --order 100 --yes' },
};

const matrixExclusions = {
  noun: 'matrixexclusions', table: 'pa_indicator_breakdown_excl', what: 'breakdown matrix exclusion', name: 'sys_id', order: 'indicator', createVerb: 'add', verbs: ['list', 'show', 'add'],
  describe: 'Breakdown pairs an indicator leaves out of its breakdown matrix: list, show, add one',
  columns: { indicator: 'ref', breakdown: 'ref', breakdown_level2: 'ref' },
  filters: { indicator: { field: 'indicator', kind: 'indicator', describe: 'Only this indicator (name or sys_id)' } },
  line: r => `${r.indicator?.name ?? '-'}: ${r.breakdown?.name ?? '-'} x ${r.breakdown_level2?.name ?? '-'} [${r.sys_id}]`,
  createDescribe: 'Leave a pair of breakdowns out of an indicator\'s breakdown matrix',
  write: { indicator: { field: 'indicator', type: 'ref', kind: 'indicator', required: true, fixed: true, describe: 'Indicator name or sys_id' },
    breakdown: { field: 'breakdown', type: 'ref', kind: 'breakdown', required: true, fixed: true, describe: 'First breakdown name or sys_id' },
    with: { field: 'breakdown_level2', type: 'ref', kind: 'breakdown', required: true, fixed: true, describe: 'Second breakdown name or sys_id' } },
  writeNote: 'Both breakdowns must be on the indicator, must differ, and the pair (either way round) must not be excluded already, as the form\'s business rules require. Collection only builds the matrix when the indicator collects it.',
  check: async (sdk, plan) => {
    const { indicator, breakdown, with: second } = plan.refs;
    if (plan.body.breakdown === plan.body.breakdown_level2) throw errUsage(`--breakdown and --with are both ${refName(breakdown.name)}; a matrix pair needs two breakdowns. ${NOTHING}`);
    const on = new Set((await linked(sdk, plan.body.indicator)).map(row => raw(row.breakdown)));
    const missing = [breakdown, second].filter(row => !on.has(raw(row.sys_id)));
    if (missing.length) throw conflict(`${missing.map(row => refName(row.name)).join(' and ')} ${missing.length > 1 ? 'are' : 'is'} not a breakdown of ${refName(indicator.name)}.`, `Add it first: jsn pa indicatorbreakdowns add --indicator ${plan.body.indicator} --breakdown ${raw(missing[0].sys_id)}`);
    const pairs = await read(sdk, 'pa_indicator_breakdown_excl', `indicator=${plan.body.indicator}`, 'breakdown,breakdown_level2', 501);
    const pair = [plan.body.breakdown, plan.body.breakdown_level2].sort().join();
    const taken = pairs.find(row => [raw(row.breakdown), raw(row.breakdown_level2)].sort().join() === pair);
    if (taken) throw conflict(`${refName(indicator.name)} already leaves out ${refName(breakdown.name)} with ${refName(second.name)} [${raw(taken.sys_id)}].`, `See them: jsn pa matrixexclusions list --indicator ${plan.body.indicator}`);
    if (raw(indicator.collect_breakdown_matrix) === 'false') plan.warnings.push(`${refName(indicator.name)} does not collect a breakdown matrix, so this pair has no effect until it does`);
  },
  example: { add: 'Example: jsn pa matrixexclusions add --indicator "Number of open incidents" --breakdown Priority --with Category --yes' },
};

const timeseriesExclusions = {
  noun: 'timeseriesexclusions', table: 'pa_indicator_aggregate_excl', what: 'time series exclusion', name: 'sys_id', order: 'indicator', createVerb: 'add', verbs: ['list', 'show', 'add'],
  describe: 'Time series an indicator does not offer: list, show, add one',
  columns: { indicator: 'ref', aggregate: 'ref' },
  filters: { indicator: { field: 'indicator', kind: 'indicator', describe: 'Only this indicator (name or sys_id)' }, timeseries: { field: 'aggregate', kind: 'timeseries', describe: 'Only this time series (name or sys_id)' } },
  line: r => `${r.indicator?.name ?? '-'}: ${r.aggregate?.name ?? '-'} [${r.sys_id}]`,
  createDescribe: 'Stop an indicator offering a time series',
  write: { indicator: { field: 'indicator', type: 'ref', kind: 'indicator', required: true, fixed: true, describe: 'Indicator name or sys_id' },
    timeseries: { field: 'aggregate', type: 'ref', kind: 'timeseries', required: true, fixed: true, describe: 'Time series name or sys_id' } },
  writeNote: 'jsn refuses a time series the indicator already leaves out, and the indicator\'s own default time series.',
  check: async (sdk, plan) => {
    const { indicator, timeseries } = plan.refs;
    if (raw(indicator.default_aggregate) === plan.body.aggregate) throw conflict(`${refName(timeseries.name)} is the default time series of ${refName(indicator.name)}.`, `See it: jsn pa indicators show ${plan.body.indicator}`);
    const [taken] = await read(sdk, 'pa_indicator_aggregate_excl', `indicator=${plan.body.indicator}^aggregate=${plan.body.aggregate}`, 'indicator', 1);
    if (taken) throw conflict(`${refName(indicator.name)} already leaves out ${refName(timeseries.name)} [${raw(taken.sys_id)}].`, `See them: jsn pa timeseriesexclusions list --indicator ${plan.body.indicator}`);
  },
  example: { add: 'Example: jsn pa timeseriesexclusions add --indicator "Number of open incidents" --timeseries "7d running SUM" --yes' },
};

const jobExclusions = {
  noun: 'jobexclusions', table: 'pa_job_indicator_breakdown_ex', what: 'job breakdown exclusion', name: 'sys_id', order: 'job_indicator', createVerb: 'add', verbs: ['list', 'show', 'add'],
  describe: 'Breakdowns a data collection job leaves out for one of its indicators: list, show, add one',
  columns: { 'job_indicator.job': 'ref', 'job_indicator.indicator': 'ref', breakdown: 'ref', job_indicator: 'raw', 'job_indicator.collect': 'text' },
  filters: { breakdown: { field: 'breakdown', kind: 'breakdown', describe: 'Only this breakdown (name or sys_id)' }, job: { field: 'job_indicator.job', kind: 'job', describe: 'Only this job (name or sys_id)' }, indicator: { field: 'job_indicator.indicator', kind: 'indicator', describe: 'Only this indicator (name or sys_id)' } },
  line: r => `${r['job_indicator.job']?.name ?? '-'}: ${r['job_indicator.indicator']?.name ?? '-'} leaves out ${r.breakdown?.name ?? '-'} [${r.sys_id}]`,
  createDescribe: 'Leave a breakdown out when a job collects one of its indicators',
  write: { job: { type: 'ref', kind: 'job', required: true, fixed: true, virtual: true, describe: 'Data collection job name or sys_id' },
    indicator: { type: 'ref', kind: 'indicator', required: true, fixed: true, virtual: true, describe: 'Indicator name or sys_id, one the job collects' },
    breakdown: { field: 'breakdown', type: 'ref', kind: 'breakdown', required: true, fixed: true, describe: 'Breakdown name or sys_id, one on the indicator' } },
  writeNote: 'The job must collect the indicator and the breakdown must be on the indicator. The exclusion only counts while the job collects the indicator with "Exclude these breakdowns"; jsn warns when it does not.',
  check: async (sdk, plan) => {
    const { job, indicator, breakdown } = plan.refs;
    const jobId = raw(job.sys_id), indicatorId = raw(indicator.sys_id);
    const links = await read(sdk, 'pa_job_indicators', `job=${jobId}^indicator=${indicatorId}`, 'collect', 2);
    if (links.length !== 1) throw conflict(`${refName(job.name)} ${links.length ? 'collects' : 'does not collect'} ${refName(indicator.name)}${links.length ? ' more than once' : ''}.`, `See what it collects: jsn pa jobs show ${jobId}`);
    plan.body = { job_indicator: raw(links[0].sys_id), ...plan.body };
    if (!(await linked(sdk, indicatorId)).some(row => raw(row.breakdown) === plan.body.breakdown)) throw conflict(`${refName(breakdown.name)} is not a breakdown of ${refName(indicator.name)}.`, `See them: jsn pa indicatorbreakdowns list --indicator ${indicatorId}`);
    const [taken] = await read(sdk, 'pa_job_indicator_breakdown_ex', `job_indicator=${plan.body.job_indicator}^breakdown=${plan.body.breakdown}`, 'breakdown', 1);
    if (taken) throw conflict(`${refName(job.name)} already leaves out ${refName(breakdown.name)} for ${refName(indicator.name)} [${raw(taken.sys_id)}].`, `See them: jsn pa jobexclusions list --job ${jobId}`);
    if (raw(links[0].collect) !== EXCLUDE_THESE) plan.warnings.push(`${refName(job.name)} collects ${refName(indicator.name)} with "${refName(links[0].collect)}", so this exclusion has no effect until it is set to "Exclude these breakdowns"`);
  },
  example: { add: 'Example: jsn pa jobexclusions add --job "[PA Incident] Daily Data Collection" --indicator "Number of open incidents" --breakdown "Assignment Group" --yes' },
};

const manualElements = {
  noun: 'manualelements', table: 'pa_manual_breakdowns', what: 'manual breakdown element', name: 'value', byName: true, order: 'breakdown^ORDERBYorder', verbs: ['list', 'show', 'create', 'update'],
  describe: 'Elements of manual breakdowns: list, show, create and update',
  columns: { breakdown: 'ref', value: 'text', order: 'num' },
  filters: { breakdown: { field: 'breakdown', kind: 'breakdown', describe: 'Only this breakdown (name or sys_id)' } },
  line: r => `${r.breakdown?.name ?? '-'}: ${r.order ?? '-'}  ${r.value} [${r.sys_id}]`,
  write: { breakdown: { field: 'breakdown', type: 'ref', kind: 'breakdown', required: true, fixed: true, describe: 'Manual breakdown name or sys_id' },
    value: { field: 'value', type: 'text', required: true, max: 100, describe: 'The element, as people see it' },
    order: { field: 'order', type: 'int', min: 0, describe: 'Position among the breakdown\'s elements' } },
  writeNote: 'Only a breakdown of type Manual holds manual elements; jsn refuses another type, and a value the breakdown already has.',
  check: async (sdk, plan) => {
    const breakdown = plan.refs.breakdown || (await read(sdk, 'pa_breakdowns', `sys_id=${plan.value('breakdown')}`, 'name,type', 1))[0];
    if (plan.action === 'create' && raw(breakdown.type) !== MANUAL_BREAKDOWN) throw conflict(`${refName(breakdown.name)} is a ${refName(breakdown.type) || 'non-manual'} breakdown; only a Manual breakdown holds manual elements.`, `See it: jsn pa breakdowns show ${raw(breakdown.sys_id)}`);
    if (!Object.hasOwn(plan.body, 'value')) return;
    const same = (await read(sdk, 'pa_manual_breakdowns', `breakdown=${plan.value('breakdown')}`, 'value', 1001)).find(row => raw(row.sys_id) !== plan.sys_id && raw(row.value).toLowerCase() === plan.body.value.toLowerCase());
    if (same) throw conflict(`${refName(breakdown.name)} already has the element ${raw(same.value)} [${raw(same.sys_id)}].`, `See them: jsn pa manualelements list --breakdown ${raw(breakdown.sys_id)}`);
  },
  example: { create: 'Example: jsn pa manualelements create --breakdown Region --value APAC --order 10 --yes' },
};

// The elements a filter leaves, counted on the breakdown source's facts table; null when the source's own condition
// has a new-query (^NQ) part that cannot be joined.
async function filterMatches(sdk, source, filter) {
  const base = raw(source.conditions);
  if (/\^NQ/.test(base) || /\^NQ/.test(filter)) return null;
  return sdk.aggregateCount(raw(source.facts_table), [base, filter].filter(Boolean).join('^'), { strict: true });
}

const elementFilters = {
  noun: 'elementfilters', table: 'pa_filters', what: 'element filter', name: 'title', byName: true, order: 'dimension^ORDERBYtitle', verbs: ['list', 'show', 'create', 'update'],
  describe: 'Element filters on breakdown sources: list, show with how many elements match, create and update',
  columns: { dimension: 'ref', title: 'text', filter: 'raw', roles: 'raw' },
  filters: { source: { field: 'dimension', kind: 'source', describe: 'Only this breakdown source (name or sys_id)' } },
  line: r => `${r.dimension?.name ?? '-'}: ${r.title}${r.roles ? ` (roles ${r.roles})` : ''} [${r.sys_id}]`,
  write: { source: { field: 'dimension', type: 'ref', kind: 'source', required: true, fixed: true, describe: 'Breakdown source name or sys_id' },
    title: { field: 'title', type: 'text', required: true, max: 100, describe: 'Title people pick on a dashboard' },
    filter: { field: 'filter', type: 'text', query: true, required: true, max: 4000, describe: 'Encoded query on the source\'s facts table' },
    roles: { field: 'roles', type: 'roles', describe: 'Role names that see the filter, comma-separated (empty for everyone)' } },
  writeNote: 'The filter is checked as a condition on the breakdown source\'s facts table, and jsn says how many elements it leaves; a filter that leaves none is a warning. A filter that names the current user is counted as the user jsn signs in as.',
  check: async (sdk, plan) => {
    const source = plan.refs.source || (await read(sdk, 'pa_dimensions', `sys_id=${plan.value('dimension')}`, 'name,facts_table,conditions', 1))[0];
    if (!Object.hasOwn(plan.body, 'filter')) return;
    await conditionOn(sdk, raw(source.facts_table), plan.body.filter, '--filter');
    const count = await filterMatches(sdk, source, plan.body.filter);
    if (count === 0) plan.warnings.push(`the filter leaves no elements of ${refName(source.name)} that this profile can read`);
  },
  show: async (sdk, record) => {
    const [source] = await read(sdk, 'pa_dimensions', `sys_id=${record.dimension.sys_id}`, 'name,facts_table,conditions', 1);
    return { facts_table: raw(source?.facts_table), matches: source ? await filterMatches(sdk, source, record.filter) : null };
  },
  format: data => [`${data.record.title} [${data.record.sys_id}] on ${data.record.dimension?.name ?? '-'}`, `  Filter: ${data.record.filter || '(none)'}`, `  Roles: ${data.record.roles || 'everyone'}`,
    `  Elements it leaves: ${data.matches === null ? 'not counted (the condition has a new-query part)' : `${data.matches} on ${data.facts_table}`}`].join('\n'),
  example: { create: 'Example: jsn pa elementfilters create --source Groups --title "Active groups" --filter "active=true" --yes' },
};

export const LINK_NOUNS = [indicatorBreakdowns, matrixExclusions, timeseriesExclusions, jobExclusions, manualElements, elementFilters];

export const LINK_CHECKS = {
  filters: { describe: 'Element filters that leave no elements of their breakdown source (counted as rows this profile can read)', run: async sdk => {
    const filters = await every(sdk, 'pa_filters', 'ORDERBYtitle', 'title,filter,dimension', 200);
    if (!filters.length) return [];
    const sources = new Map((await every(sdk, 'pa_dimensions', `sys_idIN${[...new Set(filters.map(row => raw(row.dimension)))].join(',')}`, 'name,facts_table,conditions', 200)).map(row => [raw(row.sys_id), row]));
    const findings = [];
    for (const row of filters) {
      const source = sources.get(raw(row.dimension));
      if (!source) { findings.push({ sys_id: raw(row.sys_id), name: refName(row.title), finding: 'its breakdown source is missing' }); continue; }
      if ((await filterMatches(sdk, source, raw(row.filter))) === 0) findings.push({ sys_id: raw(row.sys_id), name: refName(row.title), finding: `leaves no elements of ${refName(source.name)} that this profile can read` });
    }
    return findings;
  } },
  exclusions: { describe: 'Matrix exclusions naming a breakdown no longer on the indicator, and job exclusions that do nothing because the job collects all breakdowns or none', run: async sdk => {
    const [pairs, links, jobs] = await Promise.all([every(sdk, 'pa_indicator_breakdown_excl', '', 'indicator,breakdown,breakdown_level2', 2000), every(sdk, 'pa_indicator_breakdowns', '', 'indicator,breakdown', 10000),
      every(sdk, 'pa_job_indicator_breakdown_ex', '', 'job_indicator,job_indicator.collect,breakdown', 2000)]);
    const on = new Set(links.map(row => `${raw(row.indicator)}:${raw(row.breakdown)}`));
    return [
      ...pairs.filter(row => !on.has(`${raw(row.indicator)}:${raw(row.breakdown)}`) || !on.has(`${raw(row.indicator)}:${raw(row.breakdown_level2)}`))
        .map(row => ({ sys_id: raw(row.sys_id), name: `${refName(row.indicator)}: ${refName(row.breakdown)} x ${refName(row.breakdown_level2)}`, finding: 'names a breakdown no longer on the indicator' })),
      ...jobs.filter(row => raw(row['job_indicator.collect']) !== EXCLUDE_THESE)
        .map(row => ({ sys_id: raw(row.sys_id), name: `${refName(row.job_indicator)}: ${refName(row.breakdown)}`, finding: `does nothing: the job collects "${refName(row['job_indicator.collect'])}"` })),
    ];
  } },
};
