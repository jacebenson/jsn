// `jsn app add`: write one record file into a local app project. Local only.
//
// The file format needs a sys_id nobody has used, the right directory and the
// right nesting, which is a lot to get right by hand. This writes it, then reads
// the project back with the reader the build uses: a file the build would
// refuse is taken away again, so what stays always builds.

import fs from 'node:fs';
import path from 'node:path';
import { AppError, errUsage, errUsageHint } from './errors.js';
import { TABLE_NAME, TOMBSTONE_EXTENSION, errInvalidProject, validateAppProject } from './app-project.js';
import { CLEANUP_EXTENSION } from './app-cleanup.js';
import { validatePackageTarget } from './app-build-package.js';
import { recordSlug } from './app-pull.js';
import { newRecordSysId } from './record-xml-write.js';

const SYS_ID = /^[a-f0-9]{32}$/;
// One path-shaped line ending in an extension the reader takes for a code file.
const CODE_FILE = /^[A-Za-z0-9._~@+\\/ :-]{1,200}\.(?:js|html|css|scss|json|xml)$/;

/** The `<slug>` of the new file: `--slug`, or the name `jsn app pull` would give the record. */
function chooseSlug(table, fields, sysId, wanted) {
  const slug = wanted === undefined ? recordSlug({ table, fields, sys_id: sysId }) : String(wanted).trim();
  const reserved = [TOMBSTONE_EXTENSION, CLEANUP_EXTENSION].some(extension => `${slug}.json`.endsWith(extension));
  if (wanted !== undefined && (reserved || !slug || recordSlug({ fields: { name: slug } }) !== slug)) {
    throw errUsage(`--slug "${slug}" cannot be a file name here: use letters, digits, ".", "_" and "-", `
      + 'starting and ending with a letter, digit or "_", at most 120 characters, and not ending in .deleted or .cleanup.');
  }
  if (reserved) throw errUsage(`"${slug}.json" is a name the project gives a deletion or a cleanup. Pass --slug <file name>.`);
  return slug;
}

/** True when `file` is inside the project once links are followed. */
function insideProject(root, file) {
  const relative = path.relative(fs.realpathSync(root), fs.realpathSync(file));
  return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

/**
 * The file a path argument names: from the working directory, as for any file
 * argument, or from the project, so `--dir ./my-app --script-file code/x.js`
 * finds the file it plainly means. One inside the project wins, because only
 * that one can be referenced. `undefined` when there is none.
 */
function findFile(root, value) {
  const found = [path.resolve(value), path.resolve(root, value)]
    .filter(file => fs.statSync(file, { throwIfNoEntry: false })?.isFile());
  return found.find(file => insideProject(root, file)) ?? found[0];
}

/** The script as a path from the project root: the file is used where it is, never copied. */
function scriptPath(root, value) {
  const found = findFile(root, value);
  if (!found) throw errUsageHint(`--script-file ${value} was not found, here or in ${root}.`, 'Write the script first. Nothing was written.');
  if (!insideProject(root, found)) {
    throw errUsageHint(`--script-file ${value} is outside the project, and a record can only point at a file inside it.`,
      `Copy it into ${path.join(root, 'code')} and pass that path. Nothing was written.`);
  }
  return path.relative(fs.realpathSync(root), fs.realpathSync(found)).split(path.sep).join('/');
}

/** Refuse a code file's path given as a field value: it would ship as the code itself. */
function refusePathAsValue(root, fields) {
  for (const [name, value] of Object.entries(fields)) {
    // A UI script may well be named app.js: a name is never code.
    if (name === 'name' || !CODE_FILE.test(value)) continue;
    const found = findFile(root, value);
    if (!found && name !== 'script') continue;
    const ways = [
      ...(name === 'script' ? [`--script-file ${value} to keep the script in its own file`] : []),
      ...(found ? [`-f ${name}=@${path.relative('', found)} to store the file's text in the record`] : []),
    ];
    throw errUsageHint(`-f ${name}=${value} would store that path as the ${name}, not the file's text.`, `Use ${ways.join(', or ')}. Nothing was written.`);
  }
}

/** What `--force` has to know about the file it replaces: its sys_id, and anything it would lose. */
function readReplaced(file, text, { fields, scriptFile, sysId }) {
  let old;
  try {
    old = JSON.parse(text);
  } catch {
    if (sysId) return sysId;
    throw errUsageHint(`${file} is not valid JSON, so its sys_id cannot be kept.`,
      'Pass the id it holds with -f sys_id=<32 hex>. Nothing was written.');
  }
  const oldId = typeof old?.sys_id === 'string' && SYS_ID.test(old.sys_id) ? old.sys_id : '';
  if (!oldId && !sysId && old?.sys_id !== undefined) {
    throw errUsageHint(`${file} holds the sys_id ${JSON.stringify(old.sys_id)}, which is not 32 lowercase hexadecimal characters.`,
      'Pass the right one with -f sys_id=<32 hex>. Nothing was written.');
  }
  if (oldId && sysId && oldId !== sysId) {
    throw errUsageHint(`${file} holds sys_id ${oldId}, and --force keeps it.`, 'For a second record pass --slug <file name>. Nothing was written.');
  }
  const code = [...Object.keys(old?.code ?? {}), ...(old?.script === undefined ? [] : ['script'])]
    .filter(name => !Object.hasOwn(fields, name) && !(name === 'script' && scriptFile !== undefined));
  const lost = [...['children', 'install'].filter(key => old?.[key] !== undefined), ...code.map(name => `code for ${name}`)];
  if (lost.length) {
    throw errUsageHint(`${file} also holds ${lost.join(', ')}, which --force would drop.`,
      'Edit the file instead, or pass the script again with --script-file. Nothing was written.');
  }
  return oldId || sysId;
}

/**
 * Write `records/<table>/<slug>.json` with a generated sys_id.
 *
 * @param {string} dir — project directory
 * @param {{table: string, fields: Record<string, string>, scriptFile?: string, slug?: string, force?: boolean}} options
 * @returns {{root: string, file: string, slug: string, record: object, replaced: boolean}}
 */
export function addProjectRecord(dir, { table, fields: given, scriptFile, slug: wantedSlug, force = false }) {
  const root = path.resolve(dir);
  if (!TABLE_NAME.test(table)) {
    throw errUsage(`"${table}" is not a valid table name `
      + '(a table name starts with a letter and holds only lowercase letters, digits and "_").');
  }
  const { sys_id: givenSysId, ...fields } = given;
  if (givenSysId !== undefined && !SYS_ID.test(givenSysId)) throw errUsage('-f sys_id must be 32 lowercase hexadecimal characters.');
  if (!Object.keys(fields).length) throw errUsage('app add needs at least one -f name=value.');
  if (table === 'sys_app') {
    throw errUsageHint('app add does not write the application\'s own row: committing one writes every column, so the ones left out would be blanked.',
      'app.js names the application. jsn app convert keeps the whole row from a Now SDK build. Nothing was written.');
  }
  if (!fs.existsSync(path.join(root, 'app.js'))) {
    throw errUsageHint(`${root} has no app.js, so it is not an app project.`, 'Pass the project with --dir, or create one with jsn app init. Nothing was written.');
  }
  refusePathAsValue(root, fields);

  const newId = givenSysId || newRecordSysId();
  const slug = chooseSlug(table, fields, newId, wantedSlug);
  const file = `records/${table}/${slug}.json`;
  const target = path.join(root, file);

  // Broken files elsewhere would fail the build whatever is added. The file
  // being replaced is the exception: --force is how a wrong one gets fixed.
  // So is a missing records/, which a fresh clone lacks: git keeps no empty directory.
  const others = validateAppProject(root).errors.filter(error => !(force && error.startsWith(`${file}: `))
    && !(error.startsWith('records: ') && !fs.existsSync(path.join(root, 'records'))));
  if (others.length) throw errInvalidProject(others);

  const code = scriptFile === undefined ? {} : { code: { script: scriptPath(root, String(scriptFile)) } };
  const taken = [`${slug}.json`, `${slug}.js`, `${slug}/index.js`, `${slug}${TOMBSTONE_EXTENSION}`]
    .find(name => !(force && name === `${slug}.json`) && fs.existsSync(path.join(root, 'records', table, name)));
  if (taken) {
    throw errUsageHint(`records/${table}/${taken} already exists. Nothing was written.`,
      taken === `${slug}.json`
        ? 'Pass --slug <file name> for a second record, or --force to replace its fields and script and keep its sys_id.'
        : 'Pass --slug <file name>.');
  }

  const previous = fs.existsSync(target) ? fs.readFileSync(target) : null;
  const keptId = previous && readReplaced(file, previous.toString('utf8'), { fields, scriptFile, sysId: givenSysId });
  const record = { sys_id: keptId || newId, table, fields, ...code };
  let createdDirectory;
  const undo = () => {
    if (previous) fs.writeFileSync(target, previous);
    else fs.rmSync(target, { force: true });
    if (createdDirectory) fs.rmSync(createdDirectory, { recursive: true, force: true });
  };
  let problems;
  try {
    createdDirectory = fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, `${JSON.stringify(record, null, 2)}\n`, { flag: previous ? 'w' : 'wx' });
    const { project, errors } = validateAppProject(root);
    problems = project?.backend === 'package'
      ? validatePackageTarget(project).filter(error => error.startsWith(`${file}: `)) : errors;
    // A table directory that is a link is skipped by the reader without an error.
    if (project && !project.records.some(entry => entry.file === file)) problems = [`${file}: the build does not read this file`];
  } catch (error) {
    if (error.code !== 'EEXIST') try { undo(); } catch { /* the write error below is the cause */ }
    throw new AppError('write_error', `Cannot write ${target}: ${error.message}`, 'The project is as it was.');
  }
  if (problems.length) {
    undo();
    throw errUsageHint(`The record would not build:\n${problems.map(problem => `  - ${problem}`).join('\n')}`, 'Nothing was written.');
  }
  return { root, file, slug, record, replaced: previous !== null };
}
