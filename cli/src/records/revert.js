import { errUsage } from '../errors.js';
import { resolveRecord, unwrapSysId } from '../resolve-record.js';
import { positionalMatch } from '../identifier-field.js';
import { diffPayloads, formatChanges, malformed, parsePayload, raw, read } from './versions.js';

const VERSION = 'sys_update_version';
const FIELDS = 'sys_id,name,state,source_table,source,reverted_from,sys_created_on,payload';
const BASE_TABLES = ['sys_upgrade_history', 'sys_store_app'];
const ID = /^[0-9a-f]{32}$/;
// A version's number as jsn records versions lists it: 1 is the newest, up to its 200-row cap.
const NUMBER = /^(?:[1-9]\d?|1\d\d|200)$/;
// Update names and table names go into a background script; nothing outside this set does.
const NAME = /^[A-Za-z0-9_.$-]+$/;

async function currentVersion(sdk, name) {
  const rows = await read(sdk, VERSION, `name=${name}^state=current`, FIELDS, 2, 'false');
  if (rows.some(row => raw(row.name) !== name)) throw malformed(`${VERSION} returned a row for another record than ${name}.`);
  if (rows.length > 1) throw malformed(`More than one current version exists for ${name}; inspect it with jsn records versions before reverting.`);
  if (!rows.length) throw errUsage(`No current version exists for ${name}, so there is nothing to revert from.`);
  return rows[0];
}

const mainRecord = (records, sysId) => records.find(record => raw(record.fields.sys_id) === sysId);

async function readRows(sdk, table, ids, fields) {
  const byId = new Map();
  for (let i = 0; i < ids.length; i += 100) {
    const chunk = ids.slice(i, i + 100);
    for (const row of await read(sdk, table, `sys_idIN${chunk.join(',')}`, ['sys_id', ...fields].join(','), chunk.length, 'false')) byId.set(raw(row.sys_id), row);
  }
  return byId;
}

export async function planRevert(sdk, { table, identifier, identifierField, version: asked } = {}) {
  if (asked !== undefined && !ID.test(String(asked)) && !NUMBER.test(String(asked))) throw errUsage('--version must be a version number as jsn records versions lists it (1 is the newest, up to 200) or the 32-character sys_id of a sys_update_version row.');
  if (table === 'sys_choice') throw errUsage('A choice is saved as part of its field\'s choice list, so revert the list instead: jsn records revert sys_choice_set <sys_id>, where the list\'s name and element match the choice\'s.');
  const record = await resolveRecord(sdk, { table, identifier, ...await positionalMatch(sdk, { table, identifier, identifierField }), fields: ['sys_update_name', 'sys_class_name'], resource: 'Record', partial: false });
  const sysId = unwrapSysId(record);
  if (!ID.test(sysId)) throw malformed('The matched record has no readable sys_id; check field ACLs before retrying.');
  // Read back from the record's own class: a parent table does not return a child class's columns.
  const recordTable = raw(record.sys_class_name) || table;
  const name = raw(record.sys_update_name) || `${recordTable}_${sysId}`;
  if (!NAME.test(name)) throw errUsage(`The update name ${name} holds characters jsn will not put into a script.`);

  const current = await currentVersion(sdk, name);
  let version = asked;
  const number = asked !== undefined && NUMBER.test(String(asked)) ? Number(asked) : undefined;
  if (number) {
    // The same order jsn records versions numbers them in.
    const rows = await read(sdk, VERSION, `name=${name}^ORDERBYDESCsys_recorded_at^ORDERBYDESCsys_id`, 'sys_id,name', number, 'false');
    if (rows.some(row => raw(row.name) !== name)) throw malformed(`${VERSION} returned a row for another record than ${name}.`);
    if (rows.length < number) throw errUsage(`Version ${number} does not exist; ${name} has ${rows.length} version(s). List them with jsn records versions ${table} ${sysId}.`);
    version = raw(rows[number - 1].sys_id);
    if (!ID.test(version)) throw malformed(`Version ${number} of ${name} has no readable sys_id.`);
  }
  const query = version ? `sys_id=${version}` : `name=${name}^source_tableIN${BASE_TABLES.join(',')}^ORDERBYDESCsys_recorded_at^ORDERBYDESCsys_id`;
  const [target] = await read(sdk, VERSION, query, FIELDS, 1, 'false');
  if (version && (raw(target?.sys_id) !== version || raw(target.name) !== name)) throw errUsage(`${version} is not a version of ${name}; list them with jsn records versions ${table} ${sysId}.`);
  if (target && (raw(target.name) !== name || (!version && !BASE_TABLES.includes(raw(target.source_table))))) throw malformed(`${VERSION} returned a row that is not a base system version of ${name}.`);
  if (!target) throw Object.assign(errUsage(`${name} has no base system version: it was created on this instance, or its base version is not readable. Pass --version to revert to one of its own versions.`), { reason: 'no_base' });
  const base = BASE_TABLES.includes(raw(target.source_table));
  if (raw(target.sys_id) === raw(current.sys_id)) throw Object.assign(errUsage(version ? `${version} is the current version of ${name}; there is nothing to revert.` : `${name} is already at its base system version.`), { reason: 'at_target' });

  const targetRecords = parsePayload(raw(target.payload));
  const main = mainRecord(targetRecords, sysId);
  if (!main) throw errUsage(`Version ${raw(target.sys_id)} holds no row for ${table} ${sysId}; it cannot be checked after a revert.`);
  if (main.action === 'DELETE') throw errUsage(`Version ${raw(target.sys_id)} deletes ${name}; jsn records revert does not delete records.`);
  const changes = diffPayloads(parsePayload(raw(current.payload)), targetRecords);
  if (!changes.length) throw Object.assign(errUsage(`The current version of ${name} already matches version ${raw(target.sys_id)}; there is nothing to revert.`), { reason: 'at_target' });
  // A payload leaves fields it does not hold unchanged, so only fields both versions hold are changes.
  const fieldsOf = change => change.fields?.filter(field => field.status === 'changed' && !field.field.startsWith('(')).map(field => field.field) || [];
  const changed = fieldsOf(changes.find(change => change.sys_id === sysId) || {});
  // Composite files (choice lists, form sections) hold several rows; the readback checks each one the revert touches.
  const checks = changes.filter(change => change.sys_id && change.sys_id !== sysId).map(change => {
    const row = targetRecords.find(record => record.table === change.table && raw(record.fields.sys_id) === change.sys_id);
    if (!ID.test(change.sys_id) || !NAME.test(change.table)) throw errUsage(`Version ${raw(target.sys_id)} holds a ${change.table} row jsn cannot read back after a revert.`);
    if (!row) return { table: change.table, sys_id: change.sys_id, gone: true };
    return { table: change.table, sys_id: change.sys_id, fields: Object.fromEntries(fieldsOf(change).filter(field => !field.startsWith('sys_')).map(field => [field, raw(row.fields[field])])) };
  });
  checks.unshift({ table: recordTable, sys_id: sysId, fields: Object.fromEntries(changed.filter(field => !field.startsWith('sys_')).map(field => [field, raw(main.fields[field])])) });
  // A row hidden from the caller would read back as removed, so each row the revert removes must be readable now.
  for (const [rowTable, group] of Map.groupBy(checks.filter(check => check.gone), check => check.table)) {
    const live = await readRows(sdk, rowTable, group.map(check => check.sys_id), []);
    const hidden = group.filter(check => !live.has(check.sys_id)).map(check => check.sys_id);
    if (hidden.length) throw errUsage(`jsn cannot read ${rowTable} ${hidden.slice(0, 10).join(', ')}${hidden.length > 10 ? ` and ${hidden.length - 10} more` : ''}, which the revert would remove, so it could not check the removal; nothing was reverted.`);
  }
  return {
    table: recordTable, sys_id: sysId, update_name: name, base, from_version: raw(current.sys_id), to_version: raw(target.sys_id),
    to_source: { source_table: raw(target.source_table), source: raw(target.source), created_on: raw(target.sys_created_on) },
    changes, changed_fields: changed, checks, ...(number ? { to_number: number } : {}),
  };
}

export function revertQuestion(plan) {
  const version = plan.to_number ? `${plan.to_number} [${plan.to_version}]` : plan.to_version;
  const to = plan.base ? `its base system version ${version} (${plan.to_source.source_table})` : `version ${version} (${plan.to_source.source_table}, recorded ${plan.to_source.created_on})`;
  const others = plan.changes.filter(change => change.sys_id !== plan.sys_id).length;
  return `Revert ${plan.table} ${plan.update_name} to ${to}; changes ${plan.changed_fields.join(', ') || 'no fields of the record itself'}${others ? ` and ${others} other record(s) in the update` : ''}`;
}

export async function applyRevert(sdk, plan, { timeout, timeoutFlag } = {}) {
  const { table, sys_id: sysId, update_name: name, from_version: from, to_version: to } = plan;
  for (const [key, value, pattern] of [['table', table, NAME], ['sys_id', sysId, ID], ['update name', name, NAME], ['current version', from, ID], ['target version', to, ID]]) {
    if (!pattern.test(String(value ?? ''))) throw errUsage(`Invalid ${key} in the revert plan; jsn will not put it into a script.`);
  }
  const output = await sdk.executeScript(`(function() {
  if (!gs.hasRole('admin')) throw new Error('Admin role required');
  var target = new GlideRecord('sys_update_version');
  if (!target.get('${to}') || target.getValue('name') !== '${name}') throw new Error('Version ${to} is not a version of ${name}');
  var current = new GlideRecord('sys_update_version');
  current.addQuery('name', '${name}');
  current.addQuery('state', 'current');
  current.query();
  if (current.getRowCount() !== 1 || !current.next() || current.getUniqueValue() !== '${from}') throw new Error('The current version of ${name} changed since the preview');
  if (!GlideappUpdateVersion.canWriteRecordInVersion('${to}')) throw new Error('Not allowed to write the record in version ${to}');
  gs.print('JSN_REVERT:' + new GlideappUpdateVersion().revert('${to}'));
})();`, 'global', { timeout, timeoutFlag });
  const said = String(output ?? '');
  if (said.includes('JSN_REVERT:false')) throw new Error(`The platform did not revert ${name} to version ${to}. ${plan.base ? 'Of its base system versions only the newest can be reverted to, and the' : 'The'} revert needs the upgrade_admin or delegated_developer role.`);
  if (!said.includes('JSN_REVERT:true')) throw new Error(`Revert outcome is unknown; inspect ${table} ${sysId} with jsn records versions before retrying. Script output: ${said || '(none)'}`);

  const now = await currentVersion(sdk, name);
  if (raw(now.reverted_from) !== to) throw new Error(`The current version of ${name} after the revert is ${raw(now.sys_id)}, not a revert of version ${to}; inspect it with jsn records versions before retrying.`);
  // Rows the target holds exist with its values in the changed fields; rows only the current version held are gone.
  const problems = [];
  for (const [rowTable, group] of Map.groupBy(plan.checks || [], check => check.table)) {
    const byId = await readRows(sdk, rowTable, group.map(check => check.sys_id), [...new Set(group.flatMap(check => Object.keys(check.fields || {})))]);
    for (const check of group) {
      const live = byId.get(check.sys_id);
      if (check.gone) { if (live) problems.push(`${rowTable} ${check.sys_id} is still there`); continue; }
      if (!live) { problems.push(`${rowTable} ${check.sys_id} could not be read`); continue; }
      const unread = Object.keys(check.fields).filter(field => !Object.hasOwn(live, field));
      if (unread.length) problems.push(`jsn could not read ${unread.join(', ')} on ${rowTable} ${check.sys_id}`);
      const differs = Object.keys(check.fields).filter(field => Object.hasOwn(live, field) && raw(live[field]) !== check.fields[field]);
      if (differs.length) problems.push(`${rowTable} ${check.sys_id} still differs in: ${differs.join(', ')}`);
    }
  }
  if (problems.length) throw new Error(`Version ${raw(now.sys_id)} reverts ${name} to ${to}, but the live records do not match version ${to}: ${problems.slice(0, 10).join('; ')}${problems.length > 10 ? `; and ${problems.length - 10} more` : ''}. Inspect them before retrying.`);
  return { reverted: true, table, sys_id: sysId, update_name: name, base: plan.base, from_version: from, to_version: to, to_source: plan.to_source, new_version: raw(now.sys_id), changes: plan.changes };
}

export function formatRevert(data) {
  return [
    `Reverted ${data.table} ${data.sys_id} (${data.update_name}) to ${data.base ? 'its base system version' : 'version'} [${data.to_version}] from ${data.to_source.source_table}`,
    `New current version [${data.new_version}]; the version before the revert was [${data.from_version}]`,
    ...formatChanges(data.changes),
  ].join('\n');
}
