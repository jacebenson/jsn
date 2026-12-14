// The installed app version, compared with the version a project ships.
//
// An install or commit at the version the instance already has is not an
// upgrade, and nothing else in the app family says so. The commands that
// already read the instance (`app deploy`, `app deploy --plan` and
// `app build --check-schema`) call this to warn; a plain build stays local.
//
// The read is one GET on sys_app by scope, then one on sys_store_app when the
// scope has no sys_app row. A failed read never fails the command: the result
// says the versions were not compared, and why.

/** A dotted number ("1", "1.2", "1.10.0") as its numeric parts, else null. */
function versionParts(version) {
  const text = String(version ?? '').trim();
  return /^\d+(\.\d+)*$/.test(text) ? text.split('.').map(Number) : null;
}

/**
 * Compare two dotted-number versions. Missing parts count as 0, so 1.0 and
 * 1.0.0 are equal. Null when either is not a dotted number.
 *
 * @returns {-1|0|1|null}
 */
export function compareAppVersions(left, right) {
  const a = versionParts(left);
  const b = versionParts(right);
  if (!a || !b) return null;
  for (let i = 0; i < Math.max(a.length, b.length); i += 1) {
    const diff = (a[i] ?? 0) - (b[i] ?? 0);
    if (diff) return diff > 0 ? 1 : -1;
  }
  return 0;
}

async function readScopeRows(sdk, table, scope) {
  return sdk.listStrict(table, new URLSearchParams({
    sysparm_query: `scope=${scope}`,
    sysparm_fields: 'sys_id,scope,version',
    sysparm_limit: '2',
    sysparm_display_value: 'false',
  }));
}

/**
 * Where a project sets the version it ships: app.js always, and the app's own
 * records/sys_app record when the project carries one (the update-set backend).
 */
export function versionSources(project) {
  const row = (project.records ?? []).find(record => record.table === 'sys_app' && record.sys_id === project.app.sys_id);
  return row ? ['app.js', row.file] : ['app.js'];
}

/**
 * Read the installed version for the project's scope and compare.
 *
 * @param {object} sdk — listStrict seam
 * @param {object} project — from readAppProject()
 * @param {string} version — the version this install ships
 * @returns {Promise<null|{status: 'upgrade'|'not_higher'|'not_installed'|'unknown', project: string,
 *   installed: string|null, installed_table: string|null, set_in: string[], reason?: string}>}
 */
export async function checkInstalledAppVersion(sdk, project, version) {
  // A global project has no application row of its own to compare with.
  if (!version || project.app.scope === 'global') return null;
  const result = {
    status: 'unknown',
    project: String(version),
    installed: null,
    installed_table: null,
    set_in: versionSources(project),
  };
  let rows = [];
  try {
    for (const table of ['sys_app', 'sys_store_app']) {
      rows = await readScopeRows(sdk, table, project.app.scope);
      if (Array.isArray(rows) && rows.length) {
        result.installed_table = table;
        break;
      }
    }
  } catch (error) {
    const reason = String(error?.message ?? error).split('\n')[0].trim();
    return { ...result, reason: reason || 'the application row could not be read' };
  }
  if (!Array.isArray(rows) || rows.length === 0) return { ...result, status: 'not_installed' };
  if (rows.length > 1) {
    return { ...result, reason: `the instance returned ${rows.length} application rows for scope ${project.app.scope}` };
  }
  result.installed = String(rows[0].version ?? '').trim();
  const order = compareAppVersions(result.project, result.installed);
  if (order === null) {
    return {
      ...result,
      reason: `"${result.project}" and "${result.installed || '(blank)'}" are not both dotted numbers`,
    };
  }
  return { ...result, status: order > 0 ? 'upgrade' : 'not_higher' };
}

/** The warning for an install that is not an upgrade, or null. */
export function appVersionWarning(check) {
  if (check?.status !== 'not_higher') return null;
  const where = check.set_in.length > 1
    ? `app.version in app.js and fields.version in ${check.set_in[1]} (a project from jsn app convert takes it `
      + 'from "version" in the Now SDK project\'s package.json: raise it there, run now-sdk build and convert again)'
    : 'app.version in app.js';
  return `the project's app version ${check.project} is not higher than the installed ${check.installed} `
    + `(${check.installed_table}), so this install will not be an upgrade. Raise ${where}`;
}

/** One summary line for every outcome except the warning, which callers list with their own warnings. */
export function appVersionLine(check) {
  if (!check || check.status === 'not_higher') return '';
  if (check.status === 'upgrade') {
    return `  app version ${check.project} is higher than the installed ${check.installed} (${check.installed_table}); `
      + 'the install is an upgrade\n';
  }
  if (check.status === 'not_installed') {
    return `  app version ${check.project}: no sys_app or sys_store_app row holds this scope, so this is a first install\n`;
  }
  return `  app version: not compared with the instance (${check.reason})\n`;
}
