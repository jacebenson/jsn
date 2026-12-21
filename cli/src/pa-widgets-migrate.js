// Migrates one legacy PA widget to a Platform Analytics visualization the way the platform's Migrate PA Widget list
// action does: MigrateDashboardAjax's condition, then SNC.MigrationServiceScriptable.migratePAWidget, then the same
// re-save of the new par_visualization and par_component that puts them in the update set. The preview only reads.
import { AppError, CodeAPI, errUsage } from './errors.js';
import { WIDGET_FIELDS, bridge, findWidget, read, summary } from './pa-widgets.js';

const MARK = 'JSN_PAW_MIGRATE:';
const NOTHING = 'Nothing was migrated.';
const raw = value => value && typeof value === 'object' ? String(value.value ?? '') : String(value ?? '');
const BRIDGE_FIELDS = 'sys_id,widget,component,type,active,is_last,migration_type,sys_created_on';

const bridges = async (sdk, id) => {
  const rows = await read(sdk, 'par_coreui_migration_bridge_component', `widget=${id}^ORDERBYDESCsys_created_on^ORDERBYsys_id`, BRIDGE_FIELDS, 20);
  if (rows.some(row => raw(row.widget) !== id)) throw new AppError(CodeAPI, `par_coreui_migration_bridge_component returned a row for another widget than ${id}.`);
  return rows.map(bridge);
};

export const migrateScript = id => `(function () {
  var id = '${id}', out = { found: false };
  try {
    var widget = new GlideRecord('pa_widgets');
    if (widget.get(id)) {
      out.found = true;
      var ajax = new global.MigrateDashboardAjax();
      out.allowed = !!ajax.paWidgetMigrationCondition(widget);
      if (out.allowed) {
        var reply = new SNC.MigrationServiceScriptable().migratePAWidget(id);
        var res = reply ? JSON.parse(String(reply)) : null;
        if (!res) out.error = 'The platform returned no response.';
        else if (res.status == 'Fail') { out.failed = true; out.error = String(res.message || 'The platform reported a failure with no message.'); }
        else {
          out.id = String(res.id || '');
          if (out.id) {
            try { ajax._fixMigratedReportContentRecords([{ newId: out.id, legacyId: id }]); } catch (e) { out.resave_error = String(e); }
          }
        }
      }
    }
  } catch (e) { out.error = 'it threw ' + e; }
  gs.print('${MARK}' + JSON.stringify(out));
})();`;

const unknown = (id, detail) => new AppError(CodeAPI, `The migration script ${detail}, so its outcome is unknown: it may have made a Platform Analytics visualization. Read it with jsn pawidgets show ${id} before running it again.`);

function parse(output, id) {
  const line = String(output ?? '').match(new RegExp(`${MARK}(\\{[^\\r\\n]*\\})`));
  if (!line) throw unknown(id, 'printed no result');
  let out;
  try { out = JSON.parse(line[1]); } catch { throw unknown(id, 'printed a malformed result'); }
  if (!out || typeof out.found !== 'boolean' || (out.found && typeof out.allowed !== 'boolean') || (out.id !== undefined && !/^[0-9a-f]{32}$/.test(out.id) && out.id !== '')) throw unknown(id, 'printed a result that does not match the widget sent');
  return out;
}

// Reads the widget and what the platform made of it before; refuses what the platform's action refuses, and a widget
// already migrated (a second run makes a second visualization).
export async function planMigrate(sdk, identifier) {
  const widget = summary(await findWidget(sdk, identifier, WIDGET_FIELDS.list));
  if (!widget.migratable) throw errUsage(`${widget.name} cannot be migrated: ${widget.not_migrated_because}. ${NOTHING}`);
  const before = await bridges(sdk, widget.sys_id);
  const last = before.find(row => row.is_last && row.component);
  if (last) throw errUsage(`${widget.name} is already migrated to ${last.component.name || last.component.sys_id} (${last.component.sys_id}); migrating it again makes a second visualization. ${NOTHING}`);
  return { widget, bridges: before };
}

// Runs the migration, then reads back the visualization and the bridge row the platform records.
export async function migrateWidget(sdk, plan) {
  const id = plan.widget.sys_id;
  const run = await sdk.runBackgroundScript(migrateScript(id), 'global', { rollback: true, finished: new RegExp(`${MARK}\\{`) });
  const out = parse(run?.output, id);
  if (!out.found) throw unknown(id, 'did not find the widget');
  if (!out.allowed) throw errUsage(`The platform's condition refuses to migrate ${plan.widget.name}. ${NOTHING}`);
  if (out.failed) throw new AppError(CodeAPI, `The platform did not migrate ${plan.widget.name}: ${out.error}`);
  if (!out.id) throw unknown(id, out.error ? `reported no visualization (${out.error})` : 'reported success with no visualization');
  const made = await read(sdk, 'par_visualization', `sys_id=${out.id}`, 'sys_id,name,sys_class_name', 1);
  const after = await bridges(sdk, id);
  const recorded = after.find(row => row.component?.sys_id === out.id);
  if (!made.length || !recorded) throw new AppError(CodeAPI, `The platform reported visualization ${out.id} for ${plan.widget.name}, but ${!made.length ? 'par_visualization has no such row' : 'no migration bridge row names it'}. Inspect it with jsn pawidgets show ${id}.`);
  if (out.resave_error) throw new AppError(CodeAPI, `The platform migrated ${plan.widget.name} to visualization ${out.id}, but re-saving it for the update set failed (${out.resave_error}); it may be missing from the update set. Inspect it with jsn pawidgets show ${id}.`);
  return { visualization: { sys_id: out.id, name: raw(made[0].name) || null }, bridge: recorded, execution: run?.execution_id ?? null };
}
