// What the Core UI to Platform Analytics migration has done on an instance, read-only. Counts follow
// global.MigrationStats.getSummary, the script include behind the Migration Center's summary: a dashboard is fully
// migrated when its latest bridge row (is_last) has no compatibility mode and names a par_dashboard, partially migrated
// when that row has a compatibility mode; a component counts when its latest bridge row names one that is not "unknown".
// Every count is a Stats API aggregate; only the listed bridge rows are read, and those are bounded by --limit.
import { AppError, CodeAPI, errUsage } from './errors.js';

const SYS_ID = /^[0-9a-f]{32}$/;
const raw = value => value && typeof value === 'object' ? String(value.value ?? '') : String(value ?? '');
const shown = value => value && typeof value === 'object' ? String(value.display_value ?? value.value ?? '') : String(value ?? '');
const ref = value => raw(value) ? { sys_id: raw(value), name: shown(value) || null } : null;
const malformed = detail => new AppError(CodeAPI, `Malformed migration response: ${detail}.`);

// The platform's own switches for the migration. A property that is not on the instance reads as false.
export const PROPERTIES = [
  'com.glide.par.unified_analytics.enabled',
  'com.glide.par.coreui_single_migration.enabled',
  'com.glide.par.coreui.migration_banner.enabled',
  'com.glide.par.bulk_migration.invoked',
  'glide.par.coreui.migration.unmigratable_components',
  'com.snc.par.coreui.dashboard_create.enabled',
  'com.snc.par.coreui.report_create.enabled',
];

const SENTINEL = 'glide.war';

const LATEST_DASHBOARD = 'is_last=true^par_dashboardISNOTEMPTY';
export const SUMMARY_QUERIES = {
  fully_migrated_dashboards: `${LATEST_DASHBOARD}^compatibility_modeISEMPTY`,
  partially_migrated_dashboards: `${LATEST_DASHBOARD}^compatibility_modeISNOTEMPTY`,
  migrated_components: 'is_last=true^componentISNOTEMPTY^component!=unknown',
};
// MigrationStats counts the dashboards whose latest compatibility mode mentions each of these.
const INCOMPATIBLE = ['widget', 'report', 'content_block', 'other'];

const ROW = 'sys_id,migration_type,active,is_last,sys_created_on';
export const BRIDGES = {
  dashboards: { table: 'par_coreui_migration_bridge_dashboard', fields: `${ROW},pa_dashboard,par_dashboard,compatibility_mode`,
    row: r => ({ pa_dashboard: ref(r.pa_dashboard), par_dashboard: ref(r.par_dashboard), compatibility_mode: shown(r.compatibility_mode) || null }) },
  components: { table: 'par_coreui_migration_bridge_component', fields: `${ROW},type,widget,report,filter,component`,
    row: r => ({ type: shown(r.type) || null, widget: ref(r.widget), report: ref(r.report), filter: ref(r.filter), component: ref(r.component) }) },
  dashboard_elements: { table: 'par_coreui_migration_bridge_widget', fields: `${ROW},type,dashboard,dashboard_widget,original_sys_id`,
    row: r => ({ type: shown(r.type) || null, dashboard: ref(r.dashboard), dashboard_widget: ref(r.dashboard_widget), original_sys_id: raw(r.original_sys_id) || null }) },
  scheduled_jobs: { table: 'par_coreui_migration_bridge_sysauto', fields: `${ROW},report,sysauto_report,sysauto_par`,
    row: r => ({ report: ref(r.report), sysauto_report: ref(r.sysauto_report), sysauto_par: ref(r.sysauto_par) }) },
};

export const NOT_MIGRATED = {
  dashboards: { table: 'pa_dashboards', bridge: 'par_coreui_migration_bridge_dashboard.pa_dashboard' },
  widgets: { table: 'pa_widgets', bridge: 'par_coreui_migration_bridge_component.widget' },
};

async function count(sdk, table, query) {
  try {
    return await sdk.aggregateCount(table, query, { strict: true });
  } catch (error) {
    if (error?.code === 'invalid_aggregate_count') throw malformed(`the ${table} count was not a number`);
    throw error;
  }
}

// Counts grouped by one field. The Stats API answers an array of { stats: { count }, groupby_fields: [{ field, value }] }.
async function countBy(sdk, table, query, field) {
  const params = new URLSearchParams({ sysparm_count: 'true', sysparm_group_by: field, sysparm_query: query });
  const response = await sdk.request(`${sdk.baseURL}/api/now/stats/${table}?${params}`, { method: 'GET' });
  const groups = response?.result;
  if (!Array.isArray(groups)) throw malformed(`expected ${table} counts grouped by ${field}`);
  const out = {};
  for (const group of groups) {
    const value = group?.stats?.count, by = Array.isArray(group?.groupby_fields) ? group.groupby_fields.find(g => g?.field === field) : null;
    if (!by || typeof by.value !== 'string' || !/^\d+$/.test(String(value))) throw malformed(`a ${table} group has no ${field} or count`);
    out[by.value || '(empty)'] = Number(value);
  }
  return out;
}

async function rows(sdk, table, fields, limit) {
  const got = await sdk.listStrict(table, new URLSearchParams({ sysparm_query: 'ORDERBYDESCsys_created_on^ORDERBYsys_id', sysparm_fields: fields, sysparm_display_value: 'all', sysparm_limit: String(limit) }));
  if (!Array.isArray(got) || got.some(row => !row || typeof row !== 'object' || !SYS_ID.test(raw(row.sys_id)))) throw malformed(`expected ${table} rows with sys_ids`);
  return got;
}

export async function migrationStatus(sdk, { limit = 20 } = {}) {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200) throw errUsage('--limit must be an integer from 1 to 200.');
  // glide.war is on every instance: when it does not come back, the profile cannot read properties, and absent means nothing.
  const props = await sdk.listStrict('sys_properties', new URLSearchParams({ sysparm_query: `nameIN${[...PROPERTIES, SENTINEL].join(',')}^ORDERBYname`, sysparm_fields: 'sys_id,name,value,type', sysparm_limit: String(PROPERTIES.length + 2) }));
  if (!Array.isArray(props) || props.some(p => !p || ![...PROPERTIES, SENTINEL].includes(raw(p.name)))) throw malformed('a sys_properties row that was not asked for');
  if (!props.some(p => raw(p.name) === SENTINEL)) throw new AppError(CodeAPI, `sys_properties did not return ${SENTINEL}, which every instance has, so this profile cannot read the migration properties.`);
  const properties = PROPERTIES.map(name => {
    const found = props.filter(p => raw(p.name) === name);
    if (found.length > 1) throw malformed(`two sys_properties rows named ${name}`);
    return found.length ? { name, present: true, value: raw(found[0].value), type: raw(found[0].type) || null } : { name, present: false, value: null, type: null };
  });

  const dashboards = BRIDGES.dashboards.table;
  const fully = await count(sdk, dashboards, SUMMARY_QUERIES.fully_migrated_dashboards);
  const partially = await count(sdk, dashboards, SUMMARY_QUERIES.partially_migrated_dashboards);
  const components = await countBy(sdk, BRIDGES.components.table, SUMMARY_QUERIES.migrated_components, 'type');
  const incompatible = {};
  for (const kind of INCOMPATIBLE) incompatible[kind] = await count(sdk, dashboards, `compatibility_modeLIKE${kind}^is_last=true`);

  const bridges = {};
  for (const [key, bridge] of Object.entries(BRIDGES)) {
    const total = await count(sdk, bridge.table, '');
    const listed = total ? await rows(sdk, bridge.table, bridge.fields, limit) : [];
    bridges[key] = { table: bridge.table, total, rows: listed.map(r => ({ sys_id: raw(r.sys_id), ...bridge.row(r), migration_type: shown(r.migration_type) || null,
      active: shown(r.active) || null, is_last: raw(r.is_last) === 'true', created_on: raw(r.sys_created_on) || null })), more: total > listed.length };
  }
  const aclTotal = await count(sdk, 'par_coreui_migration_deactivated_acl', '');
  const acls = aclTotal ? await rows(sdk, 'par_coreui_migration_deactivated_acl', 'sys_id,acl,sys_created_on', limit) : [];

  const notMigrated = {};
  for (const [key, { table, bridge }] of Object.entries(NOT_MIGRATED)) {
    const total = await count(sdk, table, '');
    const without = await count(sdk, table, `RLQUERY${bridge},=0^ENDRLQUERY`);
    const withRow = await count(sdk, table, `RLQUERY${bridge},>=1^ENDRLQUERY`);
    // An RLQUERY the instance cannot apply is dropped and both counts are the total, so they must add up to it.
    if (without + withRow !== total) throw malformed(`${table} rows with (${withRow}) and without (${without}) a bridge row do not add up to its ${total} rows`);
    notMigrated[key] = { table, total, without_bridge_row: without };
  }

  return { properties,
    summary: { fully_migrated: { ...components, dashboard: fully }, partially_migrated: { dashboard: partially, ...incompatible }, dashboard_total: fully + partially },
    bridges, deactivated_acls: { table: 'par_coreui_migration_deactivated_acl', total: aclTotal, rows: acls.map(r => ({ sys_id: raw(r.sys_id), acl: ref(r.acl), created_on: raw(r.sys_created_on) || null })), more: aclTotal > acls.length },
    not_migrated: notMigrated };
}

const label = r => r ? `${r.name || '(no name)'} [${r.sys_id}]` : '(none)';
const counts = obj => Object.entries(obj).map(([k, v]) => `${k.replaceAll('_', ' ')} ${v}`).join(', ');
const LINES = {
  dashboards: r => `${label(r.pa_dashboard)} to ${label(r.par_dashboard)}${r.compatibility_mode ? `; compatibility mode ${r.compatibility_mode}` : ''}`,
  components: r => `${r.type || '?'} ${label(r.widget || r.report || r.filter)} to ${label(r.component)}`,
  dashboard_elements: r => `${r.type || '?'} ${r.original_sys_id || '?'} to ${label(r.dashboard_widget)} on ${label(r.dashboard)}`,
  scheduled_jobs: r => `${label(r.sysauto_report || r.report)} to ${label(r.sysauto_par)}`,
};

export function formatStatus(data) {
  const lines = ['Platform Analytics migration (read-only)', 'Properties:',
    ...data.properties.map(p => `  ${p.name}: ${p.present ? p.value || '(empty)' : 'absent (reads as false)'}`),
    'Summary, as the Migration Center counts it:',
    `  Fully migrated: ${counts(data.summary.fully_migrated)}`,
    `  Partially migrated: ${counts(data.summary.partially_migrated)}`,
    `  Dashboards migrated in all: ${data.summary.dashboard_total}`,
    'Bridge rows:'];
  for (const [key, b] of Object.entries(data.bridges)) {
    lines.push(`  ${key.replaceAll('_', ' ')} (${b.table}): ${b.total}`, ...b.rows.map(r => `    ${r.created_on || '?'} ${LINES[key](r)}${r.is_last ? ', latest' : ''}; active experience ${r.active || 'not activated'}`));
    if (b.more) lines.push(`    ${b.total - b.rows.length} more; raise --limit to list them.`);
  }
  const acl = data.deactivated_acls;
  lines.push(`Core UI ACLs the migration turned off (${acl.table}): ${acl.total}`, ...acl.rows.map(r => `  ${label(r.acl)}`), ...(acl.more ? [`  ${acl.total - acl.rows.length} more; raise --limit to list them.`] : []));
  lines.push('Not migrated yet:', ...Object.entries(data.not_migrated).map(([key, n]) => `  ${key}: ${n.without_bridge_row} of ${n.total} ${n.table} row(s) have no bridge row`));
  return lines.join('\n');
}
