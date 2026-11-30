// --out: save a result to a new file and print a short summary of it.

import fs from 'node:fs';
import path from 'node:path';

const SAMPLE_ROWS = 3, SAMPLE_CELLS = 12, FIELDS = 20, COLUMNS = 100, CELL = 100;

export function outFileRefusal(argv) {
  const out = argv.out;
  if (typeof out !== 'string' || !out.trim()) return '--out needs a file path, or "-" for stdout.';
  if (argv.follow || argv.watch || argv.repl || argv._?.some(name => name === 'watch' || name === 'follow')) return `"jsn ${argv._.join(' ')}" streams its output, so --out cannot save it.`;
  if (fs.lstatSync(out, { throwIfNoEntry: false })) return `--out ${out} already exists; --out never overwrites a file.`;
  if (!fs.statSync(path.dirname(path.resolve(out)), { throwIfNoEntry: false })?.isDirectory()) return `--out ${out}: its directory does not exist.`;
  return null;
}

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const clip = text => text.length > CELL ? `${text.slice(0, CELL)}…` : text;
function short(value) {
  if (typeof value === 'string') return clip(value);
  const json = value !== null && typeof value === 'object' ? JSON.stringify(value) : '';
  return json.length > 2 * CELL ? clip(json) : value;
}
// Counts, totals and completeness flags come before nested values, so the cap drops nested values first.
const fieldsOf = entries => Object.fromEntries(entries.sort(([, a], [, b]) => (a !== null && typeof a === 'object') - (b !== null && typeof b === 'object')).slice(0, FIELDS).map(([key, value]) => [key, short(value)]));
const rowsKey = data => Array.isArray(data.records) ? 'records' : (keys => keys.length === 1 ? keys[0] : undefined)(Object.keys(data).filter(key => Array.isArray(data[key]) && data[key].some(isObject)));

export function summarizeResult(data) {
  if (!Array.isArray(data) && !isObject(data)) return data === undefined ? {} : { value: short(data) };
  const key = isObject(data) ? rowsKey(data) : undefined;
  const rows = Array.isArray(data) ? data : key && data[key];
  const summary = {};
  if (rows) {
    const columns = [...new Set(rows.slice(0, SAMPLE_ROWS).filter(isObject).flatMap(Object.keys))];
    Object.assign(summary, { rows: rows.length, columns: columns.slice(0, COLUMNS), sample: rows.slice(0, SAMPLE_ROWS).map(row => isObject(row) ? Object.fromEntries(Object.entries(row).slice(0, SAMPLE_CELLS).map(([name, value]) => [name, short(value)])) : short(row)) });
  }
  if (Array.isArray(data)) return summary;
  const entries = Object.entries(data).filter(([name]) => name !== key && name !== 'warnings');
  if (entries.length) summary.fields = fieldsOf(entries);
  if (entries.length > FIELDS) summary.fields_omitted = entries.length - FIELDS;
  if (data.warnings?.length) summary.warnings = data.warnings;
  return summary;
}
