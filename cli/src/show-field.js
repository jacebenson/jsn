// show --field: one field of one record, exactly as stored.

import { getRecord } from './records-engine.js';
import { isSysId, unwrapSysId } from './resolve-record.js';
import { AppError, CodeNotFound, errUsage, errUsageHint } from './errors.js';
import { isPasswordMask } from './password-mask.js';

export const fieldOption = y => y.option('field', { type: 'string', describe: 'Print one field exactly as stored, such as script, and nothing else; add --out <file> to save it' });

/** The field --field names, checked before any request; undefined without --field. */
export function fieldToShow(argv) {
  if (argv.field === undefined) return undefined;
  if (typeof argv.field !== 'string' || !/^[a-z_][a-z0-9_]{0,79}$/i.test(argv.field)) throw errUsage('--field needs one field name, such as --field script.');
  const other = argv.format && argv.format !== 'auto' ? 'an output format such as --json, or --get' : argv.displayValues ? '--display-values'
    : argv.related ? '--related' : argv.columns ? '--columns' : argv.attachments ? '--attachments' : '';
  if (other) throw errUsage(`--field prints one stored value and nothing else, so it cannot be combined with ${other}.`);
  return argv.field;
}

export async function showField(app, field, lookup) {
  const record = await getRecord(app.sdk, { ...lookup, fields: [field], displayValues: 'raw' });
  const { table, identifier, identifierField = 'sys_id' } = lookup;
  if (isSysId(identifier) && identifierField === 'sys_id' && unwrapSysId(record).toLowerCase() !== identifier.toLowerCase()) throw new AppError(CodeNotFound, `The instance returned a different ${table} record from the sys_id asked for.`, '');
  const stored = record[field], value = stored && typeof stored === 'object' ? stored.value : stored;
  if (typeof value !== 'string') {
    throw new AppError(CodeNotFound, `${field} was not returned for this ${table} record: the field does not exist there, or this user cannot read it.`, `Run jsn columns list --table ${table} for its fields.`);
  }
  if (isPasswordMask(value)) throw errUsageHint(`${field} on this ${table} record is a password field, so jsn does not print it: ${value}.`, `To check only that one is set, run: jsn records show --table ${table} ${unwrapSysId(record)} --columns ${field}`);
  const warnings = value ? [] : [`${field} is empty: it has no stored value, this user cannot read it, or it is a journal field, whose entries are stored elsewhere.`];
  if (!app.output.outFile) for (const warning of warnings) app.output.errorWriter.write(`Warning: ${warning}\n`);
  app.output.writeDocument(value, { sys_id: unwrapSysId(record), table, field, ...(warnings.length ? { warnings } : {}) });
}
