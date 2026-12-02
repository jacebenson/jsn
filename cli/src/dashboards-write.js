import { errAPI, errUsage, errUsageHint } from './errors.js';
import { showDashboard } from './dashboards.js';

// Writes for `jsn dashboards`. Everything is read and checked before the first write; a write
// that cannot be confirmed afterwards exits nonzero and names what was written.
const NOTHING = 'Nothing was written.';
const isSysId = value => typeof value === 'string' && /^[0-9a-f]{32}$/.test(value);

// Names go into later encoded queries (show, add-widget), so ^ and line breaks are refused.
function name(flag, value, max = 100) {
  const v = typeof value === 'string' ? value.trim() : '';
  if (!v || v.length > max || /[\^\r\n]/.test(v)) throw errUsage(`${flag} must be 1 to ${max} characters, without ^ or a line break. ${NOTHING}`);
  return v;
}

export async function planDashboard(sdk, argv) {
  const plan = { name: name('The dashboard name', argv.name), tab: name('--tab', argv.tab ?? 'Overview') };
  if (argv.description !== undefined) {
    if (typeof argv.description !== 'string' || argv.description.length > 4000) throw errUsage(`--description must be at most 4000 characters. ${NOTHING}`);
    plan.description = argv.description;
  }
  const taken = await sdk.listStrict('par_dashboard', new URLSearchParams({ sysparm_query: `name=${plan.name}`, sysparm_fields: 'sys_id,name', sysparm_limit: '1' }));
  if (!Array.isArray(taken)) throw errAPI(200, `Malformed par_dashboard response. ${NOTHING}`);
  if (taken.length) throw errUsageHint(`Dashboard ${taken[0]?.sys_id} is already named "${plan.name}". ${NOTHING}`, `See it: jsn dashboards show ${taken[0]?.sys_id}`);
  return plan;
}

// The dashboard, the canvas above its tabs, one tab and that tab's canvas, as the
// Platform Analytics editor and the Fluent Dashboard API lay them out.
export async function createDashboard(sdk, plan) {
  const written = [];
  const step = async (table, body) => {
    const row = await sdk.create(table, body);
    if (!isSysId(row?.sys_id)) throw new Error(`creating ${table} returned no sys_id`);
    written.push(`${table} ${row.sys_id}`);
    return row.sys_id;
  };
  let id;
  try {
    id = await step('par_dashboard', { name: plan.name, active: 'true', grid: '48', ...(plan.description !== undefined ? { description: plan.description } : {}) });
    await step('par_dashboard_canvas', { dashboard: id, layout: '[]' });
    const tab = await step('par_dashboard_tab', { dashboard: id, name: plan.tab, order: '0', active: 'true' });
    await step('par_dashboard_canvas', { dashboard: id, dashboard_tab: tab, layout: '[]' });
  } catch (error) {
    if (!written.length) throw error;
    throw errAPI(200, `Dashboard "${plan.name}" is only partly created (${error.message}). Written: ${written.join(', ')}. Delete them with jsn records delete before trying again.`);
  }
  const where = `Dashboard "${plan.name}" (${id}) was created`;
  const back = await showDashboard(sdk, id).catch(error => { throw errAPI(200, `${where} but did not read back: ${error.message}`); });
  const d = back.dashboard;
  const tabCanvas = back.canvases.find(canvas => canvas.tab);
  const ok = d.name === plan.name && d.active && (plan.description === undefined || d.description === plan.description)
    && back.tabs.length === 1 && back.tabs[0].name === plan.tab && back.canvases.length === 2
    && back.canvases.some(canvas => !canvas.tab && !canvas.tab_missing) && tabCanvas?.tab.sys_id === back.tabs[0].sys_id && back.widget_count === 0;
  if (!ok) throw errAPI(200, `${where} but reads back differently: ${back.tabs.length} tab(s), ${back.canvases.length} canvas(es), name "${d.name}".`);
  return back;
}
