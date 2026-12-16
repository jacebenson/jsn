// Named flags for `jsn catalogscripts create` and `update`, and the write behind them.
//
// The Table API drops cat_variable on a catalog_script_client insert or update
// (it comes back empty), while a server-side GlideRecord write keeps it. So a
// write that sets cat_variable goes through one background script, and the row
// is read back; any field that did not land exits 1. Every other write stays on
// the Table API, as the generic create and update do.

import { errUsage } from './errors.js';
import { quoteShellArg } from './helpers.js';
import { createRecord, updateRecord } from './records-engine.js';
import { invalidateAfterMutation } from './query-validate.js';

const TABLE = 'catalog_script_client';
export const RESULT_MARKER = 'JSN_CATALOG_SCRIPT_RESULT:';
const NOTHING = 'Nothing was written.';
const UI_TYPES = { all: '10', desktop: '0', mobile: '1' };
const VARIABLE_NAME = /^[A-Za-z0-9_]+$/;
const SYS_ID = /^[0-9a-f]{32}$/i;
const raw = value => value && typeof value === 'object' ? String(value.value ?? '') : String(value ?? '');
const lines = value => value.replace(/\r\n/g, '\n');

export const catalogScriptFlags = {
  name: { field: 'name', type: 'string', describe: 'Script name' },
  item: { field: 'cat_item', reference: 'sc_cat_item', type: 'string', describe: 'Catalog item (name or sys_id); sets Applies to: A Catalog Item' },
  'variable-set': { field: 'variable_set', reference: 'item_option_new_set', matchField: 'internal_name', type: 'string', describe: 'Variable set (internal name or sys_id); sets Applies to: A Variable Set' },
  type: { field: 'type', type: 'string', choices: ['onLoad', 'onChange', 'onSubmit'], describe: 'When the script runs' },
  variable: { field: 'cat_variable', type: 'string', describe: 'onChange only: a variable name or 32-character sys_id on the item (or its attached variable sets) or on the set; stored as IO:<sys_id>. On create it implies --type onChange when --type is omitted; an incompatible type needs --type onChange. Written through a background script and read back' },
  'ui-type': { field: 'ui_type', type: 'string', choices: Object.keys(UI_TYPES), describe: 'UI type: all, desktop or mobile (stored 10, 0, 1)' },
};

export const catalogScriptHelp = '--variable takes a variable name or a literal 32-character sys_id and checks that it belongs to the script\'s item (or its attached variable sets) or variable set; ambiguity is refused. On create, --variable implies --type onChange when --type is omitted; an explicit incompatible type is refused. On update, the current type is preserved unless --type is supplied, so an incompatible script needs --type onChange. --variable writes through a background script, since the Table API drops cat_variable, then reads the row back and exits 1 if any field did not land.';

async function resolveVariable(sdk, reference, { item, set }, label) {
  const bySysId = SYS_ID.test(reference);
  if (!bySysId && !VARIABLE_NAME.test(reference)) throw errUsage(`--variable takes a variable name (letters, digits, _) or a 32-character sys_id. ${NOTHING}`);
  let sets = [];
  if (item) {
    const links = await sdk.listStrict('io_set_item', new URLSearchParams({ sysparm_query: `sc_cat_item=${item}`, sysparm_fields: 'variable_set', sysparm_limit: '100', sysparm_display_value: 'false' }));
    sets = links.map(link => raw(link.variable_set)).filter(Boolean);
  }
  const selector = bySysId ? `sys_id=${reference}` : `name=${reference}`;
  const read = async query => sdk.listStrict('item_option_new', new URLSearchParams({ sysparm_query: query, sysparm_fields: 'sys_id,name,cat_item,variable_set', sysparm_limit: '3', sysparm_display_value: 'false' }));
  const found = [];
  if (item) {
    found.push(...await read(`${selector}^cat_item=${item}`));
    if (sets.length) found.push(...await read(`${selector}^variable_setIN${sets.join(',')}`));
  } else {
    found.push(...await read(`${selector}^variable_set=${set}`));
  }
  const rows = [...new Map(found
    .filter(row => (bySysId ? raw(row.sys_id).toLowerCase() === reference.toLowerCase() : raw(row.name) === reference)
      && (item ? raw(row.cat_item) === item || sets.includes(raw(row.variable_set)) : raw(row.variable_set) === set))
    .map(row => [raw(row.sys_id), row])).values()];
  const describes = bySysId ? `with sys_id ${reference}` : `named ${reference}`;
  if (!rows.length) throw errUsage(`No variable ${describes} on ${label}${item ? ' or its variable sets' : ''}. ${NOTHING}`);
  if (rows.length > 1) throw errUsage(`${rows.length} variables ${describes} on ${label}: ${rows.map(row => raw(row.sys_id)).join(', ')}. ${NOTHING}`);
  return `IO:${raw(rows[0].sys_id)}`;
}

// Turns the flag values into stored values. Reads only; throws before any write.
async function prepare(argv, app, data, existing = {}, { creating = false } = {}) {
  if (argv.item !== undefined && argv['variable-set'] !== undefined) throw errUsage(`Give --item or --variable-set, not both. ${NOTHING}`);
  if (argv.item !== undefined) Object.assign(data, { applies_to: 'item', variable_set: '' });
  if (argv['variable-set'] !== undefined) Object.assign(data, { applies_to: 'set', cat_item: '' });
  // A variable belongs to one item or set, so moving a script that watches one needs a new one.
  if ((argv.item !== undefined || argv['variable-set'] !== undefined) && argv.variable === undefined && raw(existing.cat_variable)) {
    throw errUsage(`This script watches ${raw(existing.cat_variable)}, a variable of its current item or set; give --variable to pick one on the new target. ${NOTHING}`);
  }
  if (argv['ui-type'] !== undefined) data.ui_type = UI_TYPES[argv['ui-type']];
  if (argv.variable !== undefined) {
    let type = data.type ?? raw(existing.type);
    if (creating && data.type === undefined) {
      type = 'onChange';
      data.type = type;
    }
    if (type !== 'onChange') throw errUsage(`--variable is for onChange scripts; this one is ${type || 'without a type'}. Add --type onChange. ${NOTHING}`);
    const field = key => data[key] ?? raw(existing[key]);
    const target = field('applies_to') === 'set' ? { set: field('variable_set') } : { item: field('cat_item') };
    if (!target.item && !target.set) throw errUsage(`--variable needs --item or --variable-set. ${NOTHING}`);
    const label = (target.item ? argv.item : argv['variable-set']) ?? target.item ?? target.set;
    data.cat_variable = await resolveVariable(app.sdk, argv.variable, target, label);
  }
  return data;
}

function parseResult(output) {
  const line = String(output ?? '').split(/\r?\n/).find(item => item.includes(RESULT_MARKER));
  let parsed;
  try { parsed = line && JSON.parse(line.slice(line.indexOf(RESULT_MARKER) + RESULT_MARKER.length)); } catch { parsed = null; }
  if (!parsed || typeof parsed.sys_id !== 'string') throw new Error(`The background script returned no readable ${RESULT_MARKER} line, so the outcome is unknown; check ${TABLE} before running this again.`);
  return parsed;
}

export function buildWriteScript(plan) {
  const data = JSON.stringify(plan).replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
  return `(function() {
var plan = ${data};
var out = { sys_id: '', error: '' };
try {
  var gr = new GlideRecord(plan.table);
  if (plan.sys_id) { if (!gr.get(plan.sys_id)) out.error = 'no ' + plan.table + ' row ' + plan.sys_id; } else gr.initialize();
  if (!out.error) {
    for (var k in plan.fields) gr.setValue(k, plan.fields[k]);
    out.sys_id = String((plan.sys_id ? gr.update() : gr.insert()) || '');
    if (!out.sys_id) out.error = String(gr.getLastErrorMessage() || 'the write returned no sys_id');
  }
} catch (e) { out.error = String(e); }
gs.print('${RESULT_MARKER}' + JSON.stringify(out));
})();`;
}

async function serverWrite(app, sysId, fields) {
  const made = parseResult(await app.sdk.executeScript(buildWriteScript({ table: TABLE, sys_id: sysId, fields }), app.mutationContext?.application_id || 'global'));
  if (made.error) throw new Error(`The instance refused the write: ${made.error}`);
  const [row = {}] = await app.sdk.listStrict(TABLE, new URLSearchParams({ sysparm_query: `sys_id=${made.sys_id}`, sysparm_fields: ['sys_id', ...Object.keys(fields)].join(','), sysparm_limit: '1', sysparm_display_value: 'false' }));
  const mismatches = Object.entries(fields).filter(([key, value]) => lines(raw(row[key])) !== lines(String(value))).map(([field, sent]) => ({ field, sent, stored: row[field] ?? null }));
  if (mismatches.length) process.exitCode = 1;
  return { ...row, sys_id: made.sys_id, verified: !mismatches.length, ...(mismatches.length ? { mismatches } : {}) };
}

function finish(app, record, verb, id, extra = {}) {
  invalidateAfterMutation(app, TABLE);
  const bad = record.mismatches?.map(m => m.field).join(', ');
  app.ok(record, { summary: bad ? `${verb} catalog script ${id}, but the read-back differs on ${bad}` : `${verb} catalog script ${id}`, ...extra });
}

export async function createCatalogScript(argv, app, data) {
  await prepare(argv, app, data, {}, { creating: true });
  const record = 'cat_variable' in data ? await serverWrite(app, '', data) : await createRecord(app.sdk, { table: TABLE, data });
  const id = data.name || raw(record.sys_id);
  finish(app, record, 'Created', id, { breadcrumbs: [{ action: 'show', cmd: `jsn catalogscripts show ${quoteShellArg(id)}`, description: 'View the new catalog script' }] });
}

export async function updateCatalogScript(argv, app, data, existing) {
  await prepare(argv, app, data, existing);
  const sysId = raw(existing.sys_id);
  const record = 'cat_variable' in data ? await serverWrite(app, sysId, data) : await updateRecord(app.sdk, { table: TABLE, record: { sys_id: sysId }, data });
  finish(app, record, 'Updated', argv.identifier);
}
