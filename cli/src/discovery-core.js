// jsn discovery: what the ITOM Discovery readers share. Reads go through the Table API with an explicit field list and
// a bound, joins use raw sys_ids, and a table the instance does not have is named, never reported as an empty list.
import { AppError, CodeAPI, CodeAmbiguous, CodeNotFound, errNotFoundHint, errUsage } from './errors.js';
import { SYS_ID, nameArg, pageArgs, params, raw, shown } from './pa-core.js';

export { SYS_ID, nameArg, pageArgs, raw, shown };
export const malformed = detail => new AppError(CodeAPI, `Malformed Discovery response: ${detail}.`);
export const ref = value => raw(value) ? { sys_id: raw(value), name: shown(value) } : null;
export const bool = value => ['true', '1'].includes(raw(value));
export const int = value => /^-?\d+$/.test(raw(value)) ? Number(raw(value)) : null;
/** A glide_list value: comma-separated sys_ids, duplicates dropped. */
export const listIds = value => [...new Set(raw(value).split(',').map(id => id.trim()).filter(id => SYS_ID.test(id)))];
export const absent = error => error?.status === 400 && /Invalid table/i.test(error?.message || '');

/** What each noun reads: its table, what one record is called and the words a person uses for it. */
export const KINDS = {
  classifiers: { table: 'discovery_classy', what: 'Discovery classifier' },
  portprobes: { table: 'discovery_port_probe', what: 'Discovery port probe' },
};

const notInstalled = (table, cause) => new AppError(CodeNotFound, `This instance has no ${table} table, so there is nothing to read.`,
  'The Discovery (com.snc.discovery) or Service Mapping (com.snc.service-mapping) plugin creates it. jsn plugins show com.snc.discovery says whether it is active.', 400, cause);

export async function read(sdk, table, query, fields, limit, offset = 0) {
  let rows;
  try { rows = await sdk.listStrict(table, params(query, fields, limit, offset)); } catch (error) { throw absent(error) ? notInstalled(table, error) : error; }
  if (rows.some(row => !row || typeof row !== 'object' || Array.isArray(row) || !SYS_ID.test(raw(row.sys_id)))) throw malformed(`a ${table} row has no sys_id`);
  return rows;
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
