// Password fields in what jsn prints. ServiceNow masks one only in its display value (asterisks);
// the raw value beside it is the password or its hash, so jsn prints the field's type instead.
import { readTableMetadata, resolveField } from './query-metadata.js';

const TYPES = new Set(['password', 'password2']); // one-way and two-way encrypted
const MASKED = /^\*{3,}$/;
const NAME = /(^|_)(password|passwd|passphrase)\d*$/i;

// Short enough for a table column.
const label = type => `[hidden: ${TYPES.has(type) ? type : 'password field'}]`;

/** Text jsn printed in place of a password, which must never be written back as one. */
export const isPasswordMask = value => typeof value === 'string' && /^\[hidden: password[^\]]*\]$/.test(value.trim());

/** The platform hides this cell's value: what it shows is asterisks and what it holds is not. */
export const isMaskedCell = cell => MASKED.test(cell?.display_value) && Boolean(cell.value) && cell.value !== cell.display_value;

/** By dictionary type; by name only when the type is not known. */
export const isPasswordField = (type, field) => (type ? TYPES.has(type) : NAME.test(field));

/** A flat copy of field values with each nonempty password hidden; typeOf(field) is '' when not known. */
export const hidePasswords = (values, typeOf) => Object.fromEntries(Object.entries(values).map(([field, value]) => {
  const type = typeOf(field);
  return [field, value && isPasswordField(type, field) ? label(type) : value];
}));

/**
 * Hide the passwords in rows read with display values true or all, in place. The asterisks find the
 * field without a request; the dictionary is read only then, to name its type. A value that differs
 * from its asterisks is hidden even when the type cannot be read.
 */
export async function maskPasswords(sdk, table, rows) {
  const cells = rows.flatMap(row => Object.entries(row && typeof row === 'object' ? row : {})
    .filter(([, cell]) => MASKED.test(typeof cell === 'string' ? cell : cell?.display_value)).map(([field, cell]) => ({ row, field, cell })));
  if (!cells.length) return rows;
  const metadata = await readTableMetadata(sdk, table);
  for (const { row, field, cell } of cells) {
    const type = resolveField(metadata, table, field)?.type;
    // An unset password displays as asterisks too; a read that has the value shows it is empty.
    if ((!isPasswordField(type, field) && !isMaskedCell(cell)) || (typeof cell === 'object' && Object.hasOwn(cell, 'value') && !cell.value)) continue;
    row[field] = typeof cell === 'string' ? label(type) : { ...cell, ...(Object.hasOwn(cell, 'value') ? { value: label(type) } : {}), display_value: label(type) };
  }
  return rows;
}

// A row read with display values all, in the shape a raw read returns.
export const rawRow = row => Object.fromEntries(Object.entries(row).map(([field, cell]) => {
  if (!cell || typeof cell !== 'object' || !Object.hasOwn(cell, 'display_value') || !Object.hasOwn(cell, 'value')) return [field, cell];
  return [field, cell.link ? { link: cell.link, value: cell.value } : cell.value ?? ''];
}));
