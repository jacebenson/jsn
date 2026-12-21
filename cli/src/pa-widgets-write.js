// Creates and changes legacy PA widgets (pa_widgets) that show one indicator: score, time series and breakdown widgets.
// Every check reads; nothing is written until all of them pass. The instance fills the rest from the dictionary
// defaults, as the widget form does, and its business rules run on the insert.
import { errAPI, errUsage } from './errors.js';
import { verifyWriteBack } from './helpers.js';
import { unwrapSysId } from './resolve-record.js';
import { SYS_ID, findWidget, read } from './pa-widgets.js';

export const WRITE_TYPES = ['score', 'time', 'breakdown'];
const NOTHING = 'Nothing was written.';
const raw = value => value && typeof value === 'object' ? String(value.value ?? '') : String(value ?? '');
const shown = value => value && typeof value === 'object' ? String(value.display_value ?? value.value ?? '') : String(value ?? '');
const text = (value, flag, { empty = false } = {}) => {
  if (value === undefined) return undefined;
  if (flag === '--name' && typeof value === 'string' && value.includes('^')) throw errUsage(`--name cannot contain ^. ${NOTHING}`);
  if (typeof value !== 'string' || /\p{Cc}/u.test(flag === '--description' ? value.replace(/[\r\n\t]/g, '') : value)) throw errUsage(`${flag} must be text with no control characters${flag === '--description' ? '' : ' or line breaks'}. ${NOTHING}`);
  if (!empty && !value.trim()) throw errUsage(`${flag} cannot be empty. ${NOTHING}`);
  return value.trim();
};
const named = (value, flag) => {
  if (value === undefined || value === '') return value;
  if (typeof value !== 'string' || !value.trim() || /[\^\p{Cc}]/u.test(value)) throw errUsage(`${flag} must be a name or sys_id, with no ^ or line breaks. ${NOTHING}`);
  return value.trim();
};
const checkVisualization = value => {
  if (value !== undefined && (typeof value !== 'string' || !/^[a-z][a-z_]{0,39}$/.test(value))) throw errUsage(`--visualization must be a visualization value such as latest, line or column. ${NOTHING}`);
};

// One record by exact name (any case) or sys_id.
async function exact(sdk, table, value, what) {
  const bySysId = SYS_ID.test(value.toLowerCase());
  const rows = await read(sdk, table, bySysId ? `sys_id=${value.toLowerCase()}` : `name=${value}^ORDERBYsys_id`, 'sys_id,name', 3);
  if (!rows.length) throw errUsage(`No ${what} ${value} is on the instance. ${NOTHING}`);
  if (rows.length > 1) throw errUsage(`More than one ${what} is named ${value} (${rows.map(row => raw(row.sys_id)).join(', ')}). Give its sys_id. ${NOTHING}`);
  const [row] = rows;
  if (bySysId ? raw(row.sys_id) !== value.toLowerCase() : raw(row.name).toLowerCase() !== value.toLowerCase()) throw errAPI(200, `${table} returned ${raw(row.name) || raw(row.sys_id)} when asked for ${value}. ${NOTHING}`);
  return { sys_id: raw(row.sys_id), name: raw(row.name) };
}

// The visualizations the widget form offers for a type: its sys_choice rows, lowest sequence first.
async function visualizations(sdk, type) {
  const rows = await sdk.listStrict('sys_choice', new URLSearchParams({ sysparm_query: `name=pa_widgets^element=visualization^dependent_value=${type}^inactive=false^language=en^ORDERBYsequence`, sysparm_fields: 'value,label,dependent_value', sysparm_limit: '51' }));
  if (!Array.isArray(rows) || rows.some(row => !row || raw(row.dependent_value) !== type)) throw errAPI(200, `sys_choice did not return the visualizations of ${type} widgets. ${NOTHING}`);
  if (rows.length > 50) throw errAPI(200, `sys_choice returned more than 50 visualizations for ${type} widgets; jsn reads 50. ${NOTHING}`);
  if (!rows.length) throw errUsage(`The instance offers no visualization for ${type} widgets. ${NOTHING}`);
  return rows.map(row => ({ value: raw(row.value), label: raw(row.label) }));
}

// The breakdown, by exact name (any case) or sys_id, among those applied to the indicator (pa_indicator_breakdowns):
// names repeat across breakdowns, and a widget whose breakdown the indicator lacks shows nothing.
async function breakdownOf(sdk, indicator, value) {
  const bySysId = SYS_ID.test(value.toLowerCase());
  const rows = await read(sdk, 'pa_indicator_breakdowns', `indicator=${indicator.sys_id}^${bySysId ? `breakdown=${value.toLowerCase()}` : `breakdown.name=${value}`}^ORDERBYsys_id`, 'sys_id,indicator,breakdown,breakdown.name', 20);
  const found = new Map();
  for (const row of rows) {
    const name = raw(row['breakdown.name']);
    if (raw(row.indicator) !== indicator.sys_id || (bySysId ? raw(row.breakdown) !== value.toLowerCase() : name.toLowerCase() !== value.toLowerCase())) throw errAPI(200, `pa_indicator_breakdowns returned a row that is not ${value} on ${indicator.name}. ${NOTHING}`);
    found.set(raw(row.breakdown), name);
  }
  if (!found.size) throw errUsage(`${value} is not a breakdown of ${indicator.name}: no pa_indicator_breakdowns row links them. ${NOTHING}`);
  if (found.size > 1) throw errUsage(`${indicator.name} has more than one breakdown named ${value} (${[...found.keys()].join(', ')}). Give its sys_id. ${NOTHING}`);
  const [[sys_id, name]] = found;
  return { sys_id, name };
}

async function nameFree(sdk, name, own) {
  const twin = (await read(sdk, 'pa_widgets', `name=${name}^ORDERBYsys_id`, 'sys_id,name', 2)).find(row => raw(row.sys_id) !== own);
  if (twin) throw errUsage(`A widget named ${raw(twin.name)} already exists (${raw(twin.sys_id)}). Choose another name, or change that widget with jsn pawidgets update. ${NOTHING}`);
}

export async function planCreate(sdk, spec) {
  const name = text(spec.name, '--name'), description = text(spec.description, '--description', { empty: true });
  if (name === undefined) throw errUsage(`--name is required. ${NOTHING}`);
  if (!WRITE_TYPES.includes(spec.type)) throw errUsage(`--type must be one of ${WRITE_TYPES.join(', ')}; list, pivot, Workbench and text widgets need settings this command does not write. ${NOTHING}`);
  const indicatorName = named(spec.indicator, '--indicator'), breakdownName = named(spec.breakdown, '--breakdown');
  if (!indicatorName) throw errUsage(`--indicator is required: the indicator the widget shows. ${NOTHING}`);
  if (spec.type === 'breakdown' && !breakdownName) throw errUsage(`A breakdown widget needs --breakdown, the breakdown it splits the indicator by. ${NOTHING}`);
  checkVisualization(spec.visualization);
  await nameFree(sdk, name);
  const offered = await visualizations(sdk, spec.type);
  const visualization = spec.visualization ?? offered[0].value;
  if (!offered.some(v => v.value === visualization)) throw errUsage(`A ${spec.type} widget takes --visualization ${offered.map(v => v.value).join(', ')}. ${NOTHING}`);
  const indicator = await exact(sdk, 'pa_indicators', indicatorName, 'indicator');
  const breakdown = breakdownName ? await breakdownOf(sdk, indicator, breakdownName) : null;
  const write = { name, type: spec.type, visualization, indicator: indicator.sys_id, ...(breakdown ? { breakdown: breakdown.sys_id } : {}), ...(description ? { description } : {}) };
  return { write, indicator, breakdown, visualization: offered.find(v => v.value === visualization) };
}

const STORED = 'sys_id,name,type,visualization,indicator,breakdown,description,element,breakdown_level2,elements_filter';
const FLAGS = ['name', 'description', 'visualization', 'indicator', 'breakdown'];

// update: only the fields that change are written. The type never changes: its settings mean something else per type.
// A change that already holds is no change and writes nothing.
export async function planUpdate(sdk, identifier, spec) {
  if (FLAGS.every(flag => spec[flag] === undefined)) throw errUsage(`Give at least one of ${FLAGS.map(flag => `--${flag}`).join(', ')}. ${NOTHING}`);
  const name = text(spec.name, '--name'), description = text(spec.description, '--description', { empty: true });
  const indicatorName = named(spec.indicator, '--indicator'), breakdownName = named(spec.breakdown, '--breakdown');
  checkVisualization(spec.visualization);
  if (spec.indicator === '') throw errUsage(`--indicator cannot be cleared; a widget shows an indicator. ${NOTHING}`);
  const row = await findWidget(sdk, identifier, STORED);
  const stored = Object.fromEntries(STORED.split(',').map(field => [field, raw(row[field])]));
  if (!WRITE_TYPES.includes(stored.type)) throw errUsage(`${stored.name} is a ${shown(row.type) || 'typeless'} widget; pawidgets update changes score, time series and breakdown widgets only. ${NOTHING}`);
  if (stored.type === 'breakdown' && spec.breakdown === '') throw errUsage(`A breakdown widget needs its breakdown; it cannot be cleared. ${NOTHING}`);
  if (name !== undefined && name !== stored.name) await nameFree(sdk, name, stored.sys_id);
  if (spec.visualization !== undefined) {
    const offered = await visualizations(sdk, stored.type);
    if (!offered.some(v => v.value === spec.visualization)) throw errUsage(`A ${stored.type} widget takes --visualization ${offered.map(v => v.value).join(', ')}. ${NOTHING}`);
  }
  const indicator = indicatorName ? await exact(sdk, 'pa_indicators', indicatorName, 'indicator') : null;
  const newIndicator = indicator && indicator.sys_id !== stored.indicator;
  // The breakdown named, or the one kept when the indicator changes, must be one the widget's indicator has.
  const keptBreakdown = newIndicator && spec.breakdown === undefined && stored.breakdown ? stored.breakdown : null;
  const against = indicator ?? { sys_id: stored.indicator, name: shown(row.indicator) || stored.indicator };
  const breakdown = breakdownName || keptBreakdown ? await breakdownOf(sdk, against, breakdownName || keptBreakdown) : null;
  const wanted = { name, description, visualization: spec.visualization, indicator: indicator?.sys_id, breakdown: spec.breakdown === '' ? '' : breakdownName ? breakdown.sys_id : undefined };
  const changes = Object.fromEntries(Object.entries(wanted).filter(([field, value]) => value !== undefined && value !== stored[field]).map(([field, value]) => [field, { from: stored[field], to: value }]));
  // Elements and extra indicators belong to the indicator and breakdown they were picked under; the Table API would leave them stale.
  if (changes.indicator || changes.breakdown) {
    const settings = ['element', 'breakdown_level2', 'elements_filter'].filter(field => stored[field]);
    for (const table of ['pa_widget_elements', 'pa_widget_indicators']) if ((await read(sdk, table, `widget=${stored.sys_id}`, 'sys_id', 1)).length) settings.push(`${table} rows`);
    if (settings.length) throw errUsage(`${stored.name} has ${settings.join(', ')} chosen for its current indicator and breakdown; clear them in the widget form before changing either. ${NOTHING}`);
  }
  return { sys_id: stored.sys_id, name: stored.name, type: stored.type, changes, write: Object.fromEntries(Object.entries(changes).map(([field, c]) => [field, c.to])), indicator, breakdown };
}

// Writes the plan (a create, or the changed fields of plan.sys_id), then reads it back.
export async function writeWidget(app, plan) {
  let id = plan.sys_id;
  if (!id) id = unwrapSysId(await app.sdk.create('pa_widgets', plan.write));
  else await app.sdk.update('pa_widgets', id, plan.write);
  if (!id) throw errAPI(200, 'The widget insert returned no sys_id, so whether it was created is unknown. Look for it with jsn pawidgets list --name before retrying.');
  const mismatches = await verifyWriteBack(app, 'pa_widgets', id, plan.write);
  if (mismatches.length) throw errAPI(200, `Widget ${id} was written, but ${mismatches.map(m => m.field).join(', ')} did not read back as sent. Inspect it with jsn pawidgets show ${id}.`);
  return { sys_id: id, verified: true };
}
