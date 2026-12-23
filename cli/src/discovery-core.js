// jsn discovery: what the ITOM Discovery readers share. Reads go through the Table API with an explicit field list and
// a bound, joins use raw sys_ids, and a table the instance does not have is named, never reported as an empty list.
import { AppError, CodeAPI, CodeAmbiguous, CodeNotFound, errNotFoundHint, errUsage } from './errors.js';
import { SYS_ID, nameArg, pageArgs, params, raw, shown } from './pa-core.js';

export { SYS_ID, nameArg, pageArgs, raw, shown };
export const malformed = detail => new AppError(CodeAPI, `Malformed Discovery response: ${detail}.`);
/** A reference; the name is null when the instance gives no display value, as it does for a record that is gone. */
export const ref = value => raw(value) ? { sys_id: raw(value), name: shown(value) === raw(value) ? null : shown(value) || null } : null;
/** true or false, or null when the instance sent no value, as for a column it does not have. */
export const bool = value => raw(value) === '' ? null : ['true', '1'].includes(raw(value));
export const int = value => /^-?\d+$/.test(raw(value)) ? Number(raw(value)) : null;
/** A glide_list value: comma-separated sys_ids, duplicates dropped. */
export const listIds = value => [...new Set(raw(value).split(',').map(id => id.trim()).filter(id => SYS_ID.test(id)))];
/** The same, or null when the reply has no such field: the Table API leaves out one that is hidden or not on the table. */
export const sentIds = value => value === undefined ? null : listIds(value);
export const sentText = value => value === undefined ? null : raw(value);
export const absent = error => error?.status === 400 && /Invalid table/i.test(error?.message || '');

/** What each noun reads: its table, what one record is called and the words a person uses for it. */
export const KINDS = {
  classifiers: { table: 'discovery_classy', what: 'Discovery classifier' },
  portprobes: { table: 'discovery_port_probe', what: 'Discovery port probe' },
  patterns: { table: 'sa_pattern', what: 'Discovery pattern' },
  prepost: { table: 'sa_pattern_prepost_script', what: 'pattern pre or post script' },
  customops: { table: 'sa_custom_operation', what: 'custom pattern operation' },
  customparsers: { table: 'sa_custom_parsing_strategy', what: 'custom parsing strategy' },
  functions: { table: 'discovery_function_def', what: 'Discovery function' },
  behaviors: { table: 'discovery_behavior', what: 'Discovery behavior' },
  runs: { table: 'discovery_status', what: 'Discovery run' },
};

const notInstalled = (table, cause) => new AppError(CodeNotFound, `This instance has no ${table} table, so there is nothing to read.`,
  'It comes with Discovery (com.snc.discovery) or Service Mapping (com.snc.service-mapping). jsn plugins show <id> says whether one is active.', 400, cause);

const checked = (table, rows) => {
  if (rows.some(row => !row || typeof row !== 'object' || Array.isArray(row) || !SYS_ID.test(raw(row.sys_id)))) throw malformed(`a ${table} row has no sys_id`);
  return rows;
};

export async function read(sdk, table, query, fields, limit, offset = 0, display = 'all') {
  const search = params(query, fields, limit, offset);
  search.set('sysparm_display_value', display);
  try { return checked(table, await sdk.listStrict(table, search)); } catch (error) { throw absent(error) ? notInstalled(table, error) : error; }
}

/** One record by sys_id or exact name; several with the name is ambiguous, never a guess. */
export async function resolve(sdk, noun, input, fields) {
  const { table, what } = KINDS[noun];
  const text = nameArg(input, `The ${what}`);
  const bySysId = SYS_ID.test(text);
  const rows = await read(sdk, table, bySysId ? `sys_id=${text}` : `name=${text}`, `sys_id,name,${fields}`, 6);
  if (!rows.length) throw errNotFoundHint(what, text, `Find it: jsn discovery ${noun} list --name "<part of the name>"`);
  if (rows.length > 1) throw new AppError(CodeAmbiguous, `${rows.length > 5 ? 'More than 5' : rows.length} ${what} records are named "${text}": ${rows.slice(0, 5).map(row => raw(row.sys_id)).join(', ')}.`, 'Give the sys_id.');
  if (bySysId ? raw(rows[0].sys_id) !== text : shown(rows[0].name).trim().toLowerCase() !== text.toLowerCase()) throw malformed(`asked for ${what} ${text}, got ${shown(rows[0].name) || raw(rows[0].sys_id)}`);
  return rows[0];
}

/** One page of a noun's records, by name. */
export async function listed(sdk, noun, fields, { name, query, limit, offset, where = '' } = {}) {
  const page = pageArgs({ limit, offset });
  const parts = [where, name === undefined ? '' : `nameLIKE${nameArg(name, '--name')}`];
  if (query !== undefined) {
    if (typeof query !== 'string' || /[\r\n]/.test(query)) throw errUsage('--query must be an encoded query on one line.');
    parts.push(query.trim());
  }
  const rows = await read(sdk, KINDS[noun].table, [...parts.filter(Boolean), 'ORDERBYname^ORDERBYsys_id'].join('^'), `sys_id,name,${fields}`, page.limit + 1, page.offset);
  const more = rows.length > page.limit;
  return { rows: rows.slice(0, page.limit), pagination: { ...page, has_more: more, ...(more ? { next_offset: page.offset + page.limit } : {}) } };
}

/**
 * The related rows of one record. rows() returns null, never [], for a list it could not read, and notes() says why. It
 * refuses a reply holding a row the query did not ask for: the Table API drops a condition on a column it does not know.
 * slow marks a table that can be too large to sort in time, and denied one the role that reads the record may not see:
 * that one list is then left out, and the rest still answer.
 */
export function relatedRows(sdk, limit) {
  const page = pageArgs({ limit });
  const missing = new Set(), cut = new Set(), unreadable = {}, warnings = [];
  return {
    limit: page.limit,
    async rows(key, table, query, fields, belongs, { slow = false, denied = false, most = page.limit } = {}) {
      let rows;
      try { rows = await sdk.listStrict(table, params(`${query}${/ORDERBY/.test(query) ? '' : '^ORDERBYname'}^ORDERBYsys_id`, `sys_id,${fields}`, most + 1)); } catch (error) {
        if (absent(error)) missing.add(table);
        else if ((slow && (error.timedOut || error.status >= 500)) || (denied && error.status === 403)) warnings.push(`${table} was not read: ${error.message}`);
        else throw error;
        return null;
      }
      checked(table, rows);
      if (!rows.every(belongs)) throw malformed(`a ${table} row is not one that was asked for`);
      if (rows.length > most) cut.add(key);
      return rows.slice(0, most);
    },
    /** Rows by sys_id, such as a list field's (null when it was not sent). Ids past the limit are not read; an id with no row is named in unreadable. */
    async byId(key, table, ids, fields, options) {
      if (!ids) { warnings.push(`${key} was not read: the instance did not send the field that lists them.`); return null; }
      if (ids.length > page.limit) cut.add(key);
      const wanted = ids.slice(0, page.limit);
      if (!wanted.length) return [];
      const rows = await this.rows(key, table, `sys_idIN${wanted.join(',')}`, fields, row => wanted.includes(raw(row.sys_id)), options);
      const lost = rows ? wanted.filter(id => !rows.some(row => raw(row.sys_id) === id)) : [];
      if (lost.length) unreadable[key] = lost;
      return rows;
    },
    cut: key => cut.has(key),
    mark: key => cut.add(key),
    warn: text => warnings.push(text),
    notes: () => ({ ...(cut.size ? { truncated: [...cut] } : {}), ...(missing.size ? { missing_tables: [...missing] } : {}),
      ...(Object.keys(unreadable).length ? { unreadable } : {}), ...(warnings.length ? { warnings } : {}) }),
  };
}
