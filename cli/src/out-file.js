// --out: save a result to a new file and print a short summary of it.

import fs from 'node:fs';
import path from 'node:path';

const SAMPLE_ROWS = 3, CELLS = 12, FIELDS = 20, COLUMNS = 100, WARNINGS = 10, CELL = 100;

export function outFileRefusal(argv) {
  const out = argv.out;
  if (typeof out !== 'string' || !out.trim()) return '--out needs a file path, or "-" for stdout.';
  if (out.endsWith('/') || out.endsWith(path.sep)) return `--out ${out} names a directory, not a file.`;
  if (argv.follow || argv.watch || argv.repl || argv._?.some(name => name === 'watch' || name === 'follow')) return `"jsn ${argv._.join(' ')}" streams its output, so --out cannot save it.`;
  // Windows answers a stat of a name this long with "no such file", and only refuses to create it.
  if (path.basename(out).length > 255) return `--out ${clip(out)} cannot be created (its file name is over 255 characters).`;
  const directory = path.dirname(path.resolve(out));
  try {
    if (fs.lstatSync(out, { throwIfNoEntry: false })) return `--out ${out} already exists; --out never overwrites a file.`;
    if (!fs.statSync(directory).isDirectory()) return `--out ${out}: its directory is not a directory.`;
    fs.accessSync(directory, fs.constants.W_OK);
  } catch (error) {
    return `--out ${out} cannot be created (${error.message}).`;
  }
  return null;
}

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
export const clip = (text, cap = CELL) => text.length > cap ? `${text.slice(0, cap)}…` : text;
// Identity, then counts and completeness flags, then nested values, so a cap drops nested values first.
const rank = ([key, value]) => key === 'sys_id' || key === 'number' ? 0 : value !== null && typeof value === 'object' ? 2 : 1;
const first = (value, cap) => Object.entries(value).sort((a, b) => rank(a) - rank(b)).slice(0, cap);
function short(value, nested = false) {
  if (typeof value === 'string') return clip(value);
  if (value === null || typeof value !== 'object') return value;
  const json = JSON.stringify(value);
  if (json.length <= 2 * CELL) return value;
  if (Array.isArray(value)) return nested ? { count: value.length } : { count: value.length, sample: value.slice(0, 1).map(entry => short(entry, true)) };
  return nested ? clip(json) : Object.fromEntries(first(value, CELLS).map(([key, entry]) => [key, short(entry, true)]));
}

export function summarizeResult(data) {
  if (!Array.isArray(data) && !isObject(data)) return data === undefined ? {} : { value: short(data) };
  const rows = Array.isArray(data) ? data : Array.isArray(data.records) ? data.records : null;
  const summary = {};
  if (rows) {
    const sample = rows.slice(0, SAMPLE_ROWS);
    const columns = [...new Set(sample.filter(isObject).flatMap(Object.keys))];
    Object.assign(summary, { rows: rows.length, columns: columns.slice(0, COLUMNS), sample: sample.map(row => isObject(row) ? Object.fromEntries(first(row, CELLS).map(([name, value]) => [name, short(value)])) : short(row)) });
  }
  if (Array.isArray(data)) return summary;
  const rest = { ...data }, warnings = Array.isArray(data.warnings) ? data.warnings : [];
  delete rest._formatted;
  if (rows) delete rest.records;
  if (Array.isArray(data.warnings)) delete rest.warnings;
  const count = Object.keys(rest).length;
  if (count) summary.fields = Object.fromEntries(first(rest, FIELDS).map(([key, value]) => [key, short(value)]));
  if (count > FIELDS) summary.fields_omitted = count - FIELDS;
  if (warnings.length) summary.warnings = warnings.slice(0, WARNINGS).map(warning => typeof warning === 'string' ? clip(warning, 500) : warning);
  if (warnings.length > WARNINGS) summary.warnings_omitted = warnings.length - WARNINGS;
  return summary;
}
