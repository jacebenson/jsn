import { deferredFamilyDefinition } from '../command-families.js';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { confirmAction, confirmDelete, getStringField, quoteShellArg } from '../helpers.js';
import { AppError, CodeAmbiguous, errNotFoundHint, errUsage } from '../errors.js';
import { contentTypeOf } from '../content-types.js';
import { positionalMatch } from '../identifier-field.js';
import { isSysId, resolveRecord, unwrapSysId } from '../resolve-record.js';

const identifier = value => {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]+$/.test(value)) throw errUsage('Supply a safe record or attachment sys_id.');
  return value;
};

// A server-provided filename may never choose directories or platform devices.
export function attachmentFilename(value, id) {
  const name = path.posix.basename(String(value || '').replaceAll('\\', '/'))
    .replace(/[<>:"|?*\p{Cc}]/gu, '_').replace(/[. ]+$/g, '');
  return !name || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name) ? `${id}.bin` : name;
}

const raw = value => String((value && typeof value === 'object' ? value.value : value) ?? '');
// macOS may give an accented name decomposed, so the same name is compared in one form. It is sent as it was given.
const sameName = (a, b) => a.normalize('NFC') === b.normalize('NFC');
const PARENT = { alias: ['s', 'record'], type: 'string', demandOption: true, describe: 'Parent record sys_id, or with --table its number or name' };

const ownTable = (record, table) => /^[a-z_][a-z0-9_]*$/.test(raw(record?.sys_class_name)) ? raw(record.sys_class_name) : table;

/**
 * The record files are on. Its own class is the table they are stored under, so an incident named through task is
 * on incident. A number or name must be found in --table. A sys_id need not be: a deleted record, or one this user
 * cannot read, keeps the table given.
 */
async function parentRecord(app, argv) {
  const given = argv['sys-id'], table = argv.table;
  if (table !== undefined && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(table)) throw errUsage('Supply a valid parent table name.');
  if (isSysId(given)) {
    const id = given.toLowerCase();
    if (!table) return { id, table, label: given };
    app.requireInstance();
    const params = new URLSearchParams({ sysparm_query: `sys_id=${id}`, sysparm_fields: 'sys_id,sys_class_name', sysparm_display_value: 'all', sysparm_limit: '1' });
    const [record] = await app.sdk.list(table, params).catch(() => []);
    return { id, table: ownTable(record, table), label: given };
  }
  if (!given?.trim()) throw errUsage('Supply a parent record sys_id, number or name.');
  if (!table) throw errUsage(`"${given}" is not a sys_id. Add --table to find the record by its number or name.`);
  app.requireInstance();
  const match = await positionalMatch(app.sdk, { table, identifier: given });
  const record = await resolveRecord(app.sdk, { table, identifier: given, ...match, fields: ['sys_class_name'], resource: 'Record', partial: false, fieldOption: null });
  const id = unwrapSysId(record);
  if (!id) throw errUsage('The matched record has no readable sys_id; check field ACLs before retrying.');
  return { id, table: ownTable(record, table), label: given };
}

// The file behind an image field is stored under ZZ_YY<table>, and belongs to the record all the same.
async function filesOn(app, { id, table }) {
  const rows = await app.sdk.listAttachments(id);
  if (!table) return { files: rows, others: [] };
  const files = rows.filter(row => raw(row.table_name).replace(/^ZZ_YY/, '') === table);
  return { files, others: [...new Set(rows.filter(row => !files.includes(row)).map(row => raw(row.table_name)))] };
}
const elsewhere = others => others.length ? `; this sys_id also has files under ${others.join(', ')}` : '';

// Checked and read before any request, so a bad type or a missing file sends nothing.
async function localFile(argv) {
  const name = argv.name || path.basename(argv.file), type = argv['content-type'] ?? contentTypeOf(name);
  if (!/^[\w.+-]+\/[\w.+-]+(;[ -~]*)?$/.test(type)) throw errUsage('--content-type must look like text/csv.');
  return { name, type, asked: argv['content-type'] !== undefined, content: await fs.readFile(argv.file) };
}

// An image field's file is left out: replacing it would leave the field empty.
const namesakes = (files, parent, name) => files.filter(row => raw(row.table_name) === parent.table && sameName(raw(row.file_name), name));

/**
 * Upload, then prove the instance holds the same bytes. The instance reports a SHA-256 of the stored file; when
 * it reports none, or another, the file is downloaded and compared, because the bytes decide.
 */
async function storeFile(app, parent, file) {
  const id = raw((await app.sdk.addAttachment(parent.table, parent.id, file.content, file.name, file.type)).sys_id);
  let problem, cause, stored, verified = 'sha256';
  try {
    stored = await app.sdk.getAttachmentInfo(id);
    if (raw(stored.table_sys_id) !== parent.id || raw(stored.table_name) !== parent.table) problem = `it is on ${raw(stored.table_name)} ${raw(stored.table_sys_id)}, not ${parent.table} ${parent.id}`;
    else if (raw(stored.hash).toLowerCase() !== createHash('sha256').update(file.content).digest('hex')) {
      verified = 'bytes';
      const bytes = await app.sdk.getAttachment(id);
      if (!bytes.equals(file.content)) problem = `the stored file differs (${bytes.length} bytes stored, ${file.content.length} sent)`;
    }
  } catch (error) { cause = error; problem = `it could not be checked: ${error.message}`; }
  if (problem) throw new AppError('attachment_unverified', `"${file.name}" was uploaded as attachment ${id}, but ${problem}.`, `Remove the upload before trying again: jsn attachments delete ${id}`, 0, cause);
  const content_type = raw(stored.content_type) || file.type;
  return { sys_id: id, file_name: raw(stored.file_name) || file.name, table: parent.table, recordsys_id: parent.id,
    content_type, ...(file.asked && bareType(content_type) !== bareType(file.type) ? { content_type_sent: file.type } : {}), size_bytes: file.content.length, verified };
}

// Some instances store the type they work out from the file and ignore the one sent.
const bareType = type => type.split(';')[0].trim().toLowerCase();
const typeNote = stored => stored.content_type_sent ? `. The instance stored it as ${stored.content_type}, not ${bareType(stored.content_type_sent)}` : '';

// Deleted means the instance no longer returns it, not that the request was accepted.
async function removeFile(app, id) {
  await app.sdk.deleteAttachment(id);
  try { await app.sdk.getAttachmentInfo(id); } catch (error) { if (error.status === 404) return; throw error; }
  throw new AppError('write_error', `Attachment ${id} is still on the instance after the delete.`);
}

// Two files with one name are both kept: the second becomes "name (2).ext". Case and accent form are ignored, as macOS and Windows do.
function uniqueName(name, used) {
  const { name: stem, ext } = path.posix.parse(name);
  const key = value => value.normalize('NFC').toLowerCase();
  let unique = name;
  for (let copy = 2; used.has(key(unique)); copy++) unique = `${stem} (${copy})${ext}`;
  used.add(key(unique));
  return unique;
}

const uploadOptions = y => y
  .option('name', { type: 'string', describe: 'Attachment filename (default: local basename)' })
  .option('content-type', { type: 'string', describe: 'Type to send, for example text/csv (default: from the filename); the instance may store its own' });

export const attachmentsCmd = wrap => ({
  ...deferredFamilyDefinition('attachments'),
  builder: y => y
    .epilogue([
      'List files: jsn attachments list --sys-id <record-id>',
      'By number: jsn attachments list --table incident --record INC0010001 (every command below that takes --sys-id takes this too)',
      'Download by attachment ID: jsn attachments download <attachment-id> --out ./file.bin',
      'Download every file: jsn attachments download-all --table incident --record INC0010001 --out ./files',
      'Upload: jsn attachments upload ./file.txt --table incident --sys-id <record-id>',
      'Replace the file of the same name: jsn attachments replace ./file.txt --table incident --record INC0010001',
      'upload and replace read the stored file back and fail if it differs from the local one.',
      'download/get and upload/add are aliases. The former records attachments subtree has moved here.',
      'Downloads use a safe basename and refuse to overwrite existing local files unless --overwrite is supplied.',
    ].join('\n'))
    .command({
      command: 'list',
      describe: 'List attachment metadata for a parent record',
      builder: y => y
        .option('sys-id', PARENT)
        .option('table', { type: 'string', describe: 'Parent table; lists only files stored under it' }),
      handler: wrap(async (argv, app) => {
        const parent = await parentRecord(app, argv);
        app.requireInstance();
        const { files: attachments, others } = await filesOn(app, parent);
        app.ok({ sys_id: parent.id, table: parent.table || '', count: attachments.length, attachments, ...(others.length ? { other_tables: others } : {}),
          context: { instance_url: app.getEffectiveInstance() } }, { summary: `${attachments.length} attachment(s) on record ${parent.label}${elsewhere(others)}` });
      }),
    })
    .command({
      command: 'download <attachment-id>',
      aliases: ['get'],
      describe: 'Download file bytes by attachment ID; no parent record ID needed',
      builder: y => y
        .positional('attachment-id', { type: 'string', describe: 'Attachment sys_id' })
        .option('out', { alias: 'o', type: 'string', describe: 'Local output path (default: safe attachment filename in cwd)' })
        .option('overwrite', { type: 'boolean', default: false, describe: 'Replace an existing local file' }),
      handler: wrap(async (argv, app) => {
        const id = identifier(argv.attachmentId ?? argv['attachment-id']);
        app.requireInstance();
        let out = argv.out;
        if (!out) {
          const metadata = await app.sdk.request(`${app.sdk.baseURL}/api/now/attachment/${id}`, { method: 'GET' });
          out = attachmentFilename(getStringField(metadata?.result, 'file_name'), id);
        }
        const bytes = await app.sdk.getAttachment(id);
        await fs.writeFile(out, bytes, { flag: argv.overwrite ? 'w' : 'wx' });
        app.ok({ sys_id: id, out, bytes: bytes.length }, { summary: `Wrote ${bytes.length} bytes to ${out}` });
      }),
    })
    .command({
      command: 'download-all',
      describe: 'Download every file on a record into a folder',
      builder: y => y
        .option('sys-id', PARENT)
        .option('table', { type: 'string', describe: 'Parent table; downloads only files stored under it' })
        .option('out', { alias: 'o', type: 'string', demandOption: true, describe: 'Local folder, created when missing' })
        .option('overwrite', { type: 'boolean', default: false, describe: 'Replace existing local files' }),
      handler: wrap(async (argv, app) => {
        const parent = await parentRecord(app, argv);
        app.requireInstance();
        const { files: rows, others } = await filesOn(app, parent), used = new Set();
        const planned = rows.map(row => {
          const sys_id = identifier(raw(row.sys_id)), file_name = raw(row.file_name);
          return { sys_id, file_name, out: path.join(argv.out, uniqueName(attachmentFilename(file_name, sys_id), used)) };
        });
        if (!argv.overwrite) {
          const present = (await Promise.all(planned.map(({ out }) => fs.lstat(out).then(() => out, () => null)))).filter(Boolean);
          if (present.length) throw errUsage(`${present.length} file(s) already there: ${present.slice(0, 5).join(', ')}${present.length > 5 ? ', ...' : ''}. Nothing was downloaded. Use another --out folder, or --overwrite to replace them.`);
        }
        if (planned.length) await fs.mkdir(argv.out, { recursive: true });
        const files = [], failed = [], sizes = new Map(rows.map(row => [raw(row.sys_id), raw(row.size_bytes)]));
        for (const file of planned) {
          try {
            const bytes = await app.sdk.getAttachment(file.sys_id), listed = sizes.get(file.sys_id);
            if (listed && Number(listed) !== bytes.length) throw new Error(`The instance sent ${bytes.length} bytes of a ${listed}-byte file; nothing was saved.`);
            await fs.writeFile(file.out, bytes, { flag: argv.overwrite ? 'w' : 'wx' });
            files.push({ ...file, bytes: bytes.length });
          } catch (error) { failed.push({ sys_id: file.sys_id, file_name: file.file_name, error: error.message }); }
        }
        if (failed.length) process.exitCode = 1;
        app.ok({ sys_id: parent.id, table: parent.table || '', out: argv.out, count: planned.length, downloaded: files.length, files, failed, ...(others.length ? { other_tables: others } : {}) },
          { summary: `Downloaded ${files.length} of ${planned.length} attachment(s) on record ${parent.label} to ${argv.out}${elsewhere(others)}` });
      }),
    })
    .command({
      command: 'upload <file>',
      aliases: ['add'],
      describe: 'Upload a local file to a record (requires confirmation)',
      builder: y => uploadOptions(y
        .positional('file', { type: 'string', describe: 'Local file to upload' })
        .option('sys-id', PARENT)
        .option('table', { type: 'string', demandOption: true, describe: 'Parent table, for example incident' }))
        .option('force', { type: 'boolean', default: false, describe: 'Skip upload confirmation after approval' }),
      handler: wrap(async (argv, app) => {
        const file = await localFile(argv), parent = await parentRecord(app, argv);
        app.requireInstance();
        const same = namesakes((await filesOn(app, parent)).files, parent, file.name).map(row => raw(row.sys_id));
        const already = same.length ? `The record already has ${same.length} file${same.length > 1 ? 's' : ''} named "${file.name}"` : '';
        await confirmAction(app, argv, `${already ? `${already}; "attachments replace" swaps one instead of adding another. ` : ''}Upload "${argv.file}" as an attachment on ${parent.table} ${parent.label}?`, { destructive: false });
        const stored = await storeFile(app, parent, file);
        app.ok({ ...stored, ...(same.length ? { same_name: same } : {}) }, { summary: `Attached ${stored.file_name}${already ? `. ${already} before this upload` : ''}${typeNote(stored)}` });
      }),
    })
    .command({
      command: 'replace <file>',
      describe: 'Replace the file of the same name on a record (requires confirmation)',
      builder: y => uploadOptions(y
        .positional('file', { type: 'string', describe: 'Local file to upload' })
        .option('sys-id', PARENT)
        .option('table', { type: 'string', demandOption: true, describe: 'Parent table, for example incident' }))
        .option('force', { type: 'boolean', default: false, describe: 'Skip replace confirmation after approval' })
        .epilogue('The new file is uploaded and checked before the old one is deleted, so a failure keeps the original. The attachment sys_id changes.'),
      handler: wrap(async (argv, app) => {
        const file = await localFile(argv), parent = await parentRecord(app, argv);
        app.requireInstance();
        const same = namesakes((await filesOn(app, parent)).files, parent, file.name), where = `${parent.table} ${parent.label}`;
        const details = row => `${raw(row.sys_id)}, ${raw(row.size_bytes)} bytes, added by ${raw(row.sys_created_by)} on ${raw(row.sys_created_on)}`;
        if (!same.length) throw errNotFoundHint('Attachment', `"${file.name}" on ${where}`, `Nothing was uploaded. See the names with: jsn attachments list --table ${parent.table} --sys-id ${parent.id}. To add a new file, use jsn attachments upload.`);
        if (same.length > 1) throw new AppError(CodeAmbiguous, `${same.length} files on ${where} are named "${file.name}". Nothing was changed.\n${same.map(row => `- ${details(row)}`).join('\n')}`, 'Delete the copies you do not want, then replace the one left: jsn attachments delete <attachment-id>');
        const original = raw(same[0].sys_id);
        await confirmDelete(app, argv, `Replace "${file.name}" on ${where} with ${quoteShellArg(argv.file)}? This deletes attachment ${details(same[0])}. Links to it stop working`);
        let stored;
        try { stored = await storeFile(app, parent, file); } catch (error) { error.message = `${error.message.replace(/\.$/, '')}. The original ${original} was not removed.`; throw error; }
        // Were the upload ever to reuse the original's id, deleting it would lose the only copy.
        try { if (stored.sys_id !== original) await removeFile(app, original); } catch (error) {
          throw new AppError('attachment_not_removed', `"${file.name}" was uploaded and checked as attachment ${stored.sys_id}, but the original ${original} could not be confirmed deleted: ${error.message}`, `Both may be on the record. Check with: jsn attachments list --table ${parent.table} --sys-id ${parent.id}. Remove the original with: jsn attachments delete ${original}`, 0, error);
        }
        app.ok({ ...stored, replaced: original }, { summary: `Replaced ${stored.file_name}${typeNote(stored)}` });
      }),
    })
    .command({
      command: 'delete <attachment-id>',
      describe: 'Delete one attachment by its ID (requires confirmation)',
      builder: y => y
        .positional('attachment-id', { type: 'string', describe: 'Attachment sys_id' })
        .option('force', { type: 'boolean', default: false, describe: 'Skip delete confirmation after approval' }),
      handler: wrap(async (argv, app) => {
        const given = argv.attachmentId ?? argv['attachment-id'];
        if (!isSysId(given)) throw errUsage('Supply the 32-character attachment sys_id; list them with jsn attachments list.');
        const id = given.toLowerCase();
        app.requireInstance();
        let row;
        try { row = await app.sdk.getAttachmentInfo(id); } catch (error) {
          throw error.status === 404 ? errNotFoundHint('Attachment', id, 'Nothing was deleted. It does not exist, or this user cannot read it.') : error;
        }
        const name = raw(row.file_name), table = raw(row.table_name), parent = raw(row.table_sys_id);
        await confirmDelete(app, argv, `Delete attachment "${name}" (${raw(row.size_bytes)} bytes) from ${table} ${parent}?`);
        await removeFile(app, id);
        app.ok({ sys_id: id, file_name: name, table, recordsys_id: parent }, { summary: `Deleted ${name}` });
      }),
    }),
});
