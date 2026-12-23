// A Discovery pattern as files to edit: its NDL and the pre/post scripts linked to it.
import fs from 'node:fs';
import path from 'node:path';
import { uniqueName } from './commands/attachments.js';
import { listIds, malformed, raw, read, resolve, shown } from './discovery-core.js';
import { AppError, errUsage, errUsageHint } from './errors.js';

const SCRIPTS = 'sa_pattern_prepost_script', MAX_SCRIPTS = 50;

/** A record name as part of a filename: pattern names hold / and :, and Windows refuses some names and endings. */
function safe(name, sysId) {
  const text = name.replace(/[<>:"/\\|?*\p{Cc}]/gu, '_').slice(0, 80).replace(/^\.+/, '_').replace(/[. ]+$/, '');
  return !text ? sysId : /^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i.test(text) ? `_${text}` : text;
}

function body(row, table, field) {
  if (row[field] === undefined) throw new AppError('field_not_returned', `The instance did not return ${table}.${field} for ${shown(row.name) || raw(row.sys_id)}, so your user may not read it. No file was written.`);
  return raw(row[field]);
}

export async function pullPattern(sdk, { pattern: input, dir: folder, overwrite }) {
  if (!String(folder ?? '').trim()) throw errUsage('--dir needs a folder. Nothing was read or written.');
  const dir = path.resolve(String(folder));
  if (fs.existsSync(dir) && !fs.statSync(dir).isDirectory()) throw errUsage(`${dir} is a file, not a folder. Nothing was read or written.`);
  const pattern = await resolve(sdk, 'patterns', input, 'ndl'), id = raw(pattern.sys_id), name = raw(pattern.name), stem = safe(name, id);
  // The link is a glide_list, so a script shared by several patterns is found by its list holding this sys_id.
  const linked = await read(sdk, SCRIPTS, `patternLIKE${id}^ORDERBYname^ORDERBYsys_id`, 'sys_id,name,pattern,script', MAX_SCRIPTS + 1);
  if (linked.some(row => !listIds(row.pattern).includes(id))) throw malformed(`a ${SCRIPTS} row is not linked to pattern ${name}`);
  if (linked.length > MAX_SCRIPTS) throw new AppError('too_many_scripts', `More than ${MAX_SCRIPTS} pre/post scripts are linked to ${name}. No file was written.`, `List them: jsn records list --table ${SCRIPTS} --query patternLIKE${id}`);
  const used = new Set(), file = (row, table, field, filename) => ({ path: path.join(dir, uniqueName(filename, used)), text: body(row, table, field), table, field, sys_id: raw(row.sys_id) });
  const files = [file(pattern, 'sa_pattern', 'ndl', `${stem}.ndl`), ...linked.map(row => ({ ...file(row, SCRIPTS, 'script', `${stem}.${safe(raw(row.name), raw(row.sys_id))}.prepost.js`), pattern_count: listIds(row.pattern).length }))];
  const present = files.filter(entry => fs.existsSync(entry.path)).map(entry => entry.path);
  if (present.length && !overwrite) throw errUsageHint(`${present.length} file(s) already there: ${present.slice(0, 5).join(', ')}${present.length > 5 ? ', ...' : ''}. Nothing was written.`, 'Use another --dir, or --overwrite to replace them.');
  fs.mkdirSync(dir, { recursive: true });
  for (const entry of files) fs.writeFileSync(entry.path, entry.text, { flag: overwrite ? 'w' : 'wx' });
  return { pattern: { sys_id: id, name }, files: files.map(({ text, path: at, ...rest }) => ({ path: at, bytes: Buffer.byteLength(text), ...rest })) };
}
