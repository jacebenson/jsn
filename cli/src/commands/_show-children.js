import { getStringField } from '../helpers.js';

const LIMIT = 100;
const pick = { raw: 'value', display: 'display_value' };

// onShow hook for a record's child rows: the rows are data in every format, and the lines it returns are
// printed by the styled view only.
export const showChildren = ({ key, title, table, parent, orderBy, fields, line }) => async (record, app, argv = {}) => {
  const sysID = getStringField(record, 'sys_id');
  if (!sysID) return;
  const rows = await app.sdk.listStrict(table, new URLSearchParams({
    sysparm_query: `${parent}=${sysID}^ORDERBY${orderBy}`, sysparm_limit: String(LIMIT + 1),
    sysparm_display_value: 'all', sysparm_fields: `${fields},${parent},sys_id`,
  }));
  if (rows.some(row => row[parent]?.value !== sysID)) throw new Error(`${table} returned a row of a different record.`);
  const records = rows.slice(0, LIMIT), hasMore = rows.length > LIMIT, part = pick[argv.displayValues];
  record[key] = { table, limit: LIMIT, has_more: hasMore, coverage: 'visible_rows_only',
    visibility: 'Subject to field/row ACLs; empty results do not prove no related records.',
    records: part ? records.map(row => Object.fromEntries(Object.entries(row).map(([name, value]) => [name, value[part]]))) : records };
  if (!records.length) return;
  return [`  ${title} (${hasMore ? 'first ' : ''}${records.length}):`, ...records.flatMap(row => [
    `    ${line(row)}`, `      → jsn records get --table ${table} --sys-id ${getStringField(row, 'sys_id')}`])];
};
