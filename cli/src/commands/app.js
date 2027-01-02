// `jsn app ...` — local app-project tooling, plus installing a package.
//
// `init` creates a project (app.js + records/ + code/) locally, and never
// contacts an instance: creating the configuration is not creating an
// application. `pull` is the other direction: it downloads an existing
// application's metadata and code into the same format, read-only on the
// instance. Apart from `deploy`, which only writes locally, nothing in this
// family writes to an instance.
//
// `build` turns a validated project directory (app.js + records/ + code/)
// into a deployable artifact. Two backends exist, and the choice is the
// project's (`app.js` `backend:`) unless `--backend` overrides it:
//
//   update-set  one XML export the existing importer accepts
//   package     one native app-package zip (inventory + scope + update records)
//
// `build` is local-only: no instance, no upload, no state change. Promotion for
// an update set stays a manual, deliberate step on the target instance
// (import → preview → commit).
//
// `add` writes one record file with a generated sys_id into that project, and
// keeps it only when the project still reads: also local-only.
//
// `remove` is the local half of shipping a deletion (issue #763): it writes a
// committed tombstone (`records/<table>/<slug>.deleted.json`) and removes the
// record file it replaces. It contacts no instance and deletes no row — the
// tombstone is what makes the next build carry `action="DELETE"`, and the
// deploy that applies it is a separate, confirmed step.
//
// `deploy` is the package backend's install path: it builds the same zip in
// memory, uploads it through the platform's app upload processor, waits for the
// install tracker, and then reads the application row and every packaged record
// back to prove the instance holds what was uploaded. It is the only command in
// this family that writes to an instance, and it is declared as such. A package
// with tombstones also deletes rows, so an unattended run must pass
// `--allow-deletes` and an interactive one is asked about each row.

import fs from 'node:fs';
import path from 'node:path';
import { deferredFamilyDefinition } from '../command-families.js';
import {
  errInvalidProject, readAppProject, readProjectCleanups, readProjectTombstones, tombstoneKey, validateAppProject,
  TABLE_NAME, TOMBSTONE_EXTENSION, formatRecordExamples, recordExamples,
} from '../app-project.js';
import { cleanupFile, cleanupKey } from '../app-cleanup.js';
import {
  checkRecordsAgainstSchema, formatSchemaCheck, loadSchemaFile, newTableErrors, ownRowWarnings, readInstanceSchema, uncheckedRecordsError,
} from '../app-schema.js';
import { buildAppUpdateSet, shippedAppVersion } from '../app-build-update-set.js';
import { buildPackageZip, packagedDeletes, packagedRecords, packageFileName } from '../app-build-package.js';
import { deployAppPackage } from '../app-deploy.js';
import {
  parseUninstallTarget, resolveAppTarget, assertUninstallScope, uninstallApplication,
} from '../app-uninstall.js';
import { appVersionLine, appVersionWarning, checkInstalledAppVersion } from '../app-version.js';
import { planAppPackage, planSummary } from '../app-plan.js';
import { initAppProject, DEFAULT_APP_VERSION } from '../app-init.js';
import { addProjectRecord } from '../app-add.js';
import { planFluentConversion } from '../app-convert.js';
import {
  applyProjectPlan, planProjectFiles, pullApplication, readProjectGrouping,
} from '../app-pull.js';
import { readAppYamlGrouping } from '../app-project.js';
import { updateSetFilename } from '../update-set-xml.js';
import { errUsage, errUsageHint, AppError, CodeAPI } from '../errors.js';
import { FIELD_PAIR_HELP, buildRerunCommand, canPrompt, confirmWrite, parseFieldPairs, quoteShellArg } from '../helpers.js';
import { FormatAuto } from '../output.js';

const SUPPORTED_BACKENDS = ['update-set', 'package'];

function oneLine(message) {
  return String(message || '').split('\n')[0].trim();
}

/**
 * The `checks` object and the human line that says what a build validated.
 *
 * `jsn app build` is local-only by default, so "nothing was checked" is a fact
 * to state, not something to leave a reader to infer.
 */
function schemaChecks(outcome, { source, file } = {}) {
  if (!outcome) {
    return {
      schema: { checked: false, reason: 'fully offline build: record fields were not validated' },
    };
  }
  return {
    schema: {
      checked: true,
      source,
      ...(file ? { file } : {}),
      tables: outcome.tables,
      ...(outcome.package_tables ? { package_tables: outcome.package_tables } : {}),
      records_checked: outcome.checked,
      unverified_references: outcome.unverified,
    },
  };
}

/**
 * Read the dictionary for the build's tables, read-only.
 *
 * A failed read is a hard failure: a build that cannot check a field must not
 * look like one that did.
 *
 * @param {object} app
 * @param {Array<object>} records
 * @param {string} [onFailure] — the sentence that says what did not happen
 * @returns {Promise<object>} a versioned schema document
 */
async function readBuildSchema(app, records, onFailure = 'Record fields were not validated, so nothing was built.') {
  // A grouped child installs too: its table is part of the dictionary read, or
  // the field check would refuse the child as a table the schema never loaded.
  const tables = [...new Set(records.flatMap(record => [
    record.table,
    ...(record.children ?? []).map(child => child.table),
  ]))].sort();
  try {
    return await readInstanceSchema(app.sdk, tables);
  } catch (error) {
    throw new AppError(
      CodeAPI,
      `The table dictionary could not be read from ${app.getEffectiveInstance()}: ${oneLine(error.message)}\n`
      + onFailure,
      'jsn app build --check-schema needs read access to sys_dictionary (and sys_db_object for table '
      + 'inheritance). Grant that read, or pass --schema <file> with an offline dictionary cache.',
      0,
      error,
    );
  }
}

/**
 * The confirmation gate for `app deploy`.
 *
 * `confirmWrite()` returns the answer — false when the person declined — and only
 * throws in non-interactive mode. The deploy must stop on a decline, so the answer
 * is returned to the caller instead of being awaited for its side effect.
 *
 * A package that carries a tombstone deletes rows, so the question names the
 * count and every row. Someone approving "install" has not thereby approved
 * "delete"; the confirmation has to say what is about to go.
 *
 * @param {object} argv
 * @param {object} app
 * @param {object} project
 * @param {{confirm?: Function}} [deps] — seam for tests
 * @returns {Promise<boolean>} true when the install may proceed
 */
export async function confirmDeployInstall(argv, app, project, deps = {}) {
  const confirm = deps.confirm || confirmWrite;
  const deletes = packagedDeletes(project);
  const deleteText = deletes.length
    ? `\nIt also DELETES ${deletes.length} record${deletes.length === 1 ? '' : 's'}:\n  - `
      + deleteLines(project).join('\n  - ')
      + '\nA delete removes the row on the instance and cannot be undone by this deploy.'
    : '';
  const question = `Install app "${project.app.name}" ${project.app.version} `
    + `(scope ${project.app.scope}, ${packagedRecords(project).length} records) on ${app.getEffectiveInstance()}?${deleteText} `
    + 'This writes to the instance.';
  return (await confirm(argv, app, question, { rerun: deployRerun(argv) })) === true;
}

/**
 * True when this invocation cannot ask a human anything.
 *
 * `--json`, `--get` and an explicit `--format` make the output machine-shaped,
 * so a question would corrupt the answer even on a terminal; `canPrompt()`
 * covers the pipes, agents and CI markers. The deploy's delete gate uses this
 * to decide whether a confirmation is possible at all — a run that cannot
 * confirm must present `--allow-deletes` instead.
 */
function unattendedRun(argv) {
  if (!canPrompt()) return true;
  if (argv.json === true || argv.get) return true;
  return Boolean(argv.format && argv.format !== FormatAuto);
}

/**
 * Whether an invocation still has to pass `--allow-deletes`.
 *
 * The flag is the authorization, not the tombstone file: a tombstone is an
 * intent committed to the project, and anybody who can land a commit could add
 * one. `--yes` is not authorization either — it answers "on this target?" and
 * never shows the question, so a person who typed it has not seen which rows
 * would go. An unattended run (an agent, a script, a CI job) and a `--yes` run
 * therefore both have to say `--allow-deletes` in the invocation that removes
 * the rows. Only an interactive confirmation, which names every row, approves a
 * delete on its own.
 *
 * Split out from the command so the decision is testable without a terminal.
 */
export function deleteApprovalRequired({ hasDeletes, unattended, yes, allowDeletes }) {
  if (!hasDeletes || allowDeletes === true) return false;
  return unattended === true || yes === true;
}

/** Refuse a delete-carrying deploy that has not been authorized for deletes. */
function assertDeletesAllowed(argv, project) {
  const deletes = packagedDeletes(project);
  const unattended = unattendedRun(argv);
  if (!deleteApprovalRequired({
    hasDeletes: deletes.length > 0,
    unattended,
    yes: argv.yes === true,
    allowDeletes: argv['allow-deletes'] === true,
  })) return;
  const why = argv.yes === true && !unattended
    ? '--yes confirms the target and never shows which rows would be removed.'
    : 'This run cannot ask for confirmation.';
  throw errUsageHint(
    `This package deletes ${deletes.length} record${deletes.length === 1 ? '' : 's'} `
    + `(${deletes.map(tombstone => `${tombstone.table}/${tombstone.sys_id}`).join(', ')}), `
    + `and ${why[0].toLowerCase()}${why.slice(1)}\n`
    + 'A tombstone in the project is not authorization on its own: a delete needs --allow-deletes.',
    `Rerun with: ${buildRerunCommand(argv, { rerun: [...deployRerun(argv), '--allow-deletes'] })}`,
  );
}

/**
 * The delete lines of a deploy summary.
 *
 * A green deploy may have proved nothing about a delete: the row can have been
 * already gone before the install, or unreadable at that point. Both are said
 * out loud here, under the count, so "deployed" never quietly means "we assume
 * the row went".
 */
function deleteSummaryLines(deletes, project) {
  if (!deletes || !deletes.total) return '';
  const lines = [`  deletes verified ${deletes.verified}/${deletes.total}: ${deleteLines(project).join(', ')}`];
  for (const line of deletes.already_absent ?? []) lines.push(`    ${line}`);
  for (const line of deletes.unverified ?? []) lines.push(`    ${line}`);
  return `${lines.join('\n')}\n`;
}

/**
 * The rows a confirmation or a summary names for a delete-carrying package.
 * One line per tombstone, with the display name the tombstone kept.
 */
export function deleteLines(project) {
  return packagedDeletes(project).map(tombstone => `${tombstone.table}/${tombstone.sys_id}`
    + `${tombstone.name ? ` (${tombstone.name})` : ''}`);
}

/**
 * Parse `TABLE/SLUG` for `app remove`.
 *
 * Exactly two non-empty segments: a slug is a filename stem, so a third segment
 * or a trailing slash cannot name a record file, and `.`/`..`/a backslash would
 * step outside `records/<table>/` if it ever reached a path join. A trailing
 * `.deleted` is refused too — that names the tombstone, not a record, and
 * accepting it would suggest a remove that removes a removal.
 *
 * @param {string} target
 * @returns {{table: string, slug: string}}
 */
export function parseRemoveTarget(target) {
  const text = String(target ?? '').trim();
  const parts = text.split('/');
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    throw errUsageHint(`jsn app remove needs exactly one TABLE/SLUG (got "${text}").`,
      'Example: jsn app remove sys_script_include/laptop-utils --dir .');
  }
  const [table, slug] = parts;
  if (!TABLE_NAME.test(table)) {
    throw errUsage(`"${table}" is not a valid table name `
      + '(a table name starts with a letter and holds only lowercase letters, digits and "_").');
  }
  if (slug === '.' || slug === '..' || slug.includes('\\') || slug.endsWith('.deleted')) {
    throw errUsage(`"${slug}" is not a record slug: a slug is the filename stem of `
      + 'records/<table>/<slug>.json or .js.');
  }
  return { table, slug };
}

/**
 * Write a tombstone, and own the file if the write fails.
 *
 * Node can leave a zero-length or partial file behind when the write itself
 * fails after an exclusive create (ENOSPC, EIO): the create succeeds, the data
 * never lands, and the leftover tombstone makes the next project read fail —
 * which blocks both build and remove until a human deletes it. So the file is
 * opened exclusively, written through that descriptor, and removed again only
 * when *this* call created it. A file that already existed (a tombstone, or
 * anything the user put there) is never touched, because replacing it could
 * lose an older id.
 *
 * @param {string} file — absolute path
 * @param {string} contents
 * @param {{open?: Function, write?: Function, close?: Function, remove?: Function}} [deps] — test seam
 * @returns {string} the path written
 */
export function writeTombstoneFile(file, contents, deps = {}) {
  const open = deps.open || fs.openSync;
  const write = deps.write || fs.writeFileSync;
  const close = deps.close || fs.closeSync;
  const remove = deps.remove || fs.rmSync;

  let fd;
  try {
    fd = open(file, 'wx');
  } catch (error) {
    // Exclusive creation refused: nothing exists with our name, so nothing to
    // clean up. `created` tells the caller which message to give.
    throw Object.assign(new Error(error.message), { code: error.code, created: false });
  }
  try {
    write(fd, contents);
  } catch (error) {
    try { close(fd); } catch { /* the descriptor is irrelevant once the file goes */ }
    remove(file, { force: true });
    throw Object.assign(new Error(error.message), { code: error.code, created: true });
  }
  close(fd);
  return file;
}

function writeArtifact(file, contents) {
  const target = path.resolve(file);
  const temporary = path.join(path.dirname(target), `.${path.basename(target)}.${process.pid}.tmp`);
  try {
    // `contents` is XML text or zip bytes; writing through a same-directory
    // temp file means a failed build never leaves a partial artifact behind.
    fs.writeFileSync(temporary, contents, { flag: 'wx' });
    fs.renameSync(temporary, target);
  } catch (error) {
    try { fs.rmSync(temporary, { force: true }); } catch { /* nothing to clean up */ }
    throw new AppError('write_error', `Cannot write ${target}: ${error.message}`);
  }
  return target;
}

function nextCommands(out, setName) {
  const file = quoteShellArg(out);
  const name = quoteShellArg(setName);
  return [
    `jsn updatesets import ${file}`,
    `jsn updatesets preview ${name}`,
    `jsn updatesets commit ${name}`,
  ];
}

/**
 * The package artifact plus the local, honest description of deploying it.
 *
 * `jsn app deploy` is that command for the package backend, so the hint names it
 * instead of an instance-side action.
 */
function buildPackageArtifact(project, { out, dir = '.' } = {}) {
  const now = new Date();
  const built = buildPackageZip(project, { now });
  const written = writeArtifact(out === undefined ? packageFileName(project.app) : out, built.zip);
  // A delete-carrying package cannot be installed unattended without the
  // explicit flag, so the hint carries it: a hint that is guaranteed to be
  // refused is worse than no hint.
  const deleteFlag = built.deletes.length ? ' --allow-deletes' : '';
  const deployHint = `Install ${path.basename(written)} on the target instance with `
    + `jsn app deploy --dir ${quoteShellArg(dir)}${deleteFlag} --yes `
    + '(or Application Manager → Install from file). '
    + 'Nothing was written to any instance by this build.';
  return { built, zip: built.zip, written, deployHint };
}

/**
 * The `--yes` rerun a deploy hint must offer: the same directory, the same demo
 * choice, the same delete authorization, and the profile the caller selected
 * (buildRerunCommand re-pins it).
 *
 * `deletes` lets a caller whose package carries DELETE members offer the flag
 * the install will require even though this invocation never passed it — a
 * hint that is guaranteed to be refused is worse than no hint.
 */
function deployRerun(argv, { deletes = false } = {}) {
  // The preview's own dictionary source travels with the command it suggests:
  // a cache-backed preview that hands back an instance-backed deploy would
  // succeed and then fail on the read it deliberately avoided.
  const schema = typeof argv.schema === 'string' && argv.schema ? ['--schema', path.resolve(argv.schema)] : [];
  return ['app', 'deploy', '--dir', path.resolve(argv.dir ?? '.'),
    ...(argv['demo-data'] ? ['--demo-data'] : []),
    ...schema,
    ...(argv['allow-deletes'] || deletes ? ['--allow-deletes'] : []),
    '--yes'];
}

/**
 * The target a pull needs, or a refusal that lists the candidates.
 *
 * The target is never inferred from the directory or from a default: pulling
 * the wrong scope writes another application's records over the project. The
 * positional is not called `app` because cli.js attaches the command's App
 * context as argv.app on every command.
 */
async function requireAppIdentifier(argv, app) {
  const wanted = typeof argv.application === 'string' ? argv.application.trim() : '';
  if (wanted) return wanted;
  let hint = 'jsn app pull <scope>';
  try {
    const rows = await app.sdk.listStrict('sys_app', new URLSearchParams({
      sysparm_query: 'ORDERBYname',
      sysparm_fields: 'name,scope',
      sysparm_display_value: 'false',
      sysparm_limit: '40',
    }));
    if (rows.length) {
      // The list is bounded, and the bound is disclosed: a user who does not see
      // their application must know the hint is truncated, not that it is absent.
      const bounded = rows.length >= 40 ? ' (first 40 by name)' : '';
      hint = `Applications this instance exposes${bounded}:\n`
        + rows.map(row => `  ${row.scope || '(no scope)'}  ${row.name || ''}`).join('\n')
        + '\nPass one by scope or sys_id: jsn app pull <scope>';
    }
  } catch {
    // A read failure only costs the candidate list, not the refusal.
  }
  throw errUsageHint('app pull needs an application: its scope or sys_id (jsn app pull x_1234_my_app).', hint);
}

/** The backend an existing project already declares, so a pull never changes it. */
function existingBackend(dir) {
  try {
    return readAppProject(dir).backend;
  } catch {
    return null;
  }
}

const OUTCOME_LABELS = { published: 'published', stayed_draft: 'stayed draft', failed: 'failed' };

/**
 * The human lines for the activation verdict: one line per flow or action,
 * never a single aggregate. The operator needs to know which item stayed a
 * draft and why before re-running anything.
 */
function activationLines(activation) {
  if (activation.status === 'none') {
    return ['  flows and actions: none packaged — no activation call was made'];
  }
  const via = activation.via ? ` (via ${activation.via})` : '';
  const callError = activation.error ? ` — activation call failed: ${activation.error}` : '';
  const lines = [`  flows and actions: ${activation.published}/${activation.total} published${via}${callError}`];
  for (const item of activation.outcomes) {
    const label = OUTCOME_LABELS[item.outcome] ?? item.outcome;
    const reason = item.reason ? ` — ${item.reason}` : '';
    lines.push(`    ${label} ${item.table}/${item.sys_id} ${item.name}${reason}`);
  }
  return lines;
}

/** The activation verdict as one line, separate from the install verdict. */
function activationVerdict(activation) {
  if (activation.status === 'none') return 'activation verdict: none — no packaged flows or actions';
  if (activation.status === 'complete') return `activation verdict: complete — ${activation.total} of ${activation.total} published`;
  const counts = [`${activation.published} published`];
  if (activation.stayed_draft) counts.push(`${activation.stayed_draft} stayed draft`);
  if (activation.failed) counts.push(`${activation.failed} failed`);
  return `activation verdict: ${activation.status} — ${counts.join(', ')} of ${activation.total}`;
}

/** The version warning as a list, so a command can add it to its own warnings. */
function versionWarnings(appVersion) {
  const warning = appVersionWarning(appVersion);
  return warning ? [warning] : [];
}

export function appCmd(wrap) {
  return {
    ...deferredFamilyDefinition('app'),
    builder: y => y
      .command({
        command: 'init',
        describe: 'Create a local app project: app.js, records/ and code/ (never contacts an instance)',
        builder: b => b
          .option('dir', { type: 'string', default: '.', describe: 'Directory to create the project in' })
          .option('name', { type: 'string', describe: 'Application name as the instance shows it (required)' })
          .option('scope', { type: 'string', describe: 'Application scope, or "global" for Global (required)' })
          .option('sys-id', { type: 'string', describe: 'Application sys_id (required for a scoped application; omit for global)' })
          .option('version', { type: 'string', describe: `App version (default ${DEFAULT_APP_VERSION})` })
          .option('backend', { type: 'string', describe: 'Deployment backend: update-set or package (default: update-set)' })
          .option('description', { type: 'string', describe: 'One-line description, written to app.js' })
          .epilogue('Local only: writes app.js, records/ and code/, and never contacts an instance.\n'
            + 'Global is an explicit target: pass --scope global. It is never chosen from the directory.\n'
            + 'A scoped project must name the application sys_id the instance holds; jsn app pull reads it\n'
            + 'from an application you already have.\n'
            + formatRecordExamples()
            + 'Example: jsn app init --dir ./my-app --name "My App" --scope x_1234_my_app --sys-id <32 hex>'),
        handler: wrap(async (argv, app) => {
          const result = initAppProject(argv.dir, {
            name: argv.name,
            scope: argv.scope,
            sysId: argv['sys-id'],
            version: argv.version,
            backend: argv.backend,
            description: argv.description,
          });
          const pullCommand = result.app.scope === 'global'
            ? `jsn app pull global --dir ${quoteShellArg(result.root)}`
            : `jsn app pull ${result.app.scope} --dir ${quoteShellArg(result.root)}`;
          const buildCommand = `jsn app build --dir ${quoteShellArg(result.root)}`;
          const addCommand = `jsn app add <table> -f name=<value> --dir ${quoteShellArg(result.root)}`;
          app.ok({
            dir: result.root,
            app: result.app.name,
            scope: result.app.scope,
            sys_id: result.app.sys_id ?? null,
            version: result.app.version,
            backend: result.app.backend,
            record_examples: recordExamples(result.app.scope),
            created: result.created,
            written_to_instance: false,
            app_js: result.text,
            next_commands: [pullCommand, addCommand, buildCommand],
          }, {
            summary: `Created app project for "${result.app.name}" (${result.app.scope}) in ${result.root}\n`
              + `  app.js, records/, code/\n`
              + formatRecordExamples(result.app.scope)
              + 'Nothing was written to any instance. Next:\n'
              + `  ${pullCommand}   # bring an existing application down\n`
              + `  ${addCommand}   # write a new record file\n`
              + `  ${buildCommand}  # build what is here`,
            breadcrumbs: [
              { action: 'pull', cmd: pullCommand, description: 'Download an existing application into this project' },
              { action: 'add', cmd: addCommand, description: 'Write one new record file into this project' },
              { action: 'build', cmd: buildCommand, description: 'Build the local project into a deployable artifact' },
            ],
          });
        }),
      })
      .command({
        command: 'convert <dir>',
        describe: 'Convert a Now SDK (Fluent) project\'s build output into a jsn app project (never contacts an instance)',
        builder: b => b
          .positional('dir', { type: 'string', describe: 'Now SDK project directory (the one holding now.config.json)' })
          .option('out', { type: 'string', describe: 'Directory to write the jsn project to (default: <dir>-jsn)' })
          .option('xml-dir', { type: 'string', describe: 'Directory holding the built XML (default: <dir>/dist/app)' })
          .option('force', { type: 'boolean', describe: 'Write into a directory that already holds a project or other files' })
          .option('dry-run', { type: 'boolean', describe: 'Report what would be written without touching the directory' })
          .epilogue('Reads the XML that "now-sdk build" wrote under dist/app and the project\'s now.config.json.\n'
            + 'No instance is contacted and the SDK is never run: run "now-sdk build" first.\n'
            + 'The result is the same project layout "jsn app pull" writes — app.js, records/ and code/ —\n'
            + 'so "jsn app build" works on it unchanged. The project declares backend: update-set, so the\n'
            + 'built XML is promoted with "jsn updatesets import", "preview" and "commit"; "jsn app deploy"\n'
            + 'installs only the package backend and refuses this project.\n'
            + 'Each script column gets a file of its own, and a script a sys_module also holds is written once,\n'
            + 'in the module\'s folder. sys_update_name and sys_scope are rebuilt by the build, so they are not\n'
            + 'carried over. A platform parent table, role or view the build names (super_class\n'
            + '"task") is kept as that name, which each instance resolves. A column built with no max_length gets the length the SDK\n'
            + 'uses for its type (40 for most, 32 for a reference); left empty, preview refuses every\n'
            + 'column the instance already has ("Invalid new length (-1)").\n'
            + 'The build\'s sys_app row becomes records/sys_app/, so the update set carries the app\'s version\n'
            + '(from package.json) with the rest of its row: a commit writes the whole row. A row with no\n'
            + 'version is left out, because it would blank the installed app\'s version.\n'
            + 'A database index, which the build declares only in dist/app/dictionary, becomes a record in\n'
            + 'records/sys_index/, unique or not as declared; the platform makes the index when it lands.\n'
            + 'A record the build deletes (action="DELETE") becomes a tombstone,\n'
            + 'records/<table>/<sys_id>.deleted.json, which the build ships as a DELETE. A delete_multiple\n'
            + 'instruction (clear a record\'s child rows before writing them again) becomes a scoped cleanup,\n'
            + 'records/<table>/cleanup-<hash>.cleanup.json, which the build ships inside its anchor record\'s\n'
            + 'payload as delete_multiple: the platform clears the query\'s rows, then the build inserts the\n'
            + 'current ones. The query may end in the sys_ids to keep (sys_idNOT IN); one that is otherwise not\n'
            + 'plain field=value equality, or names no single converted parent, is refused rather than dropped.\n'
            + 'Example: jsn app convert ./my-fluent-app --out ./my-jsn-app'),
        handler: wrap(async (argv, app) => {
          const source = path.resolve(argv.dir ?? '.');
          const out = path.resolve(argv.out ?? `${source}-jsn`);
          if (out === source || out.startsWith(`${source}${path.sep}`)) {
            throw errUsage(`--out ${out} is inside the Now SDK project: the converted project would be `
              + 'scanned as build output on the next convert. Choose a directory outside it.',
            'Pass --out with a path outside the SDK project.');
          }
          const dryRun = argv['dry-run'] === true;
          const conversion = planFluentConversion({ dir: source, xmlDir: argv['xml-dir'] });
          // A row the build deletes is a tombstone, named by its sys_id (the build carries
          // no name for it); the planner reserves the name so no live record takes it.
          const tombstones = new Map(conversion.tombstones.map(tombstone => [
            tombstoneKey(tombstone.table, tombstone.sys_id),
            { ...tombstone, file: `records/${tombstone.table}/${tombstone.sys_id}${TOMBSTONE_EXTENSION}` },
          ]));
          // A delete_multiple instruction becomes a scoped cleanup file; the
          // planner reserves its name so no live record takes it.
          const cleanups = new Map(conversion.cleanups.map(cleanup => [
            cleanupKey(cleanup.table, cleanup.query),
            { ...cleanup, file: cleanupFile(cleanup.table, cleanup.query) },
          ]));
          const plan = planProjectFiles(
            { app: conversion.app, records: conversion.records },
            { backend: 'update-set', tombstones, cleanups },
          );
          for (const tombstone of tombstones.values()) {
            plan.files.set(tombstone.file,
              `${JSON.stringify({ sys_id: tombstone.sys_id, table: tombstone.table, deleted: true }, null, 2)}\n`);
          }
          for (const cleanup of cleanups.values()) {
            plan.files.set(cleanup.file, `${JSON.stringify({
              table: cleanup.table,
              cleanup: true,
              query: cleanup.query,
              anchor_table: cleanup.anchor_table,
              anchor_sys_id: cleanup.anchor_sys_id,
            }, null, 2)}\n`);
          }
          // A tombstone or cleanup already in the project that this build no longer
          // emits is a local change like any other file the plan lacks. They are
          // checked here because the planner never lists them as extra files.
          const staleTombstones = [...readProjectTombstones(out).entries()]
            .filter(([key]) => !tombstones.has(key)).map(([, tombstone]) => tombstone.file);
          const staleCleanups = [...readProjectCleanups(out).entries()]
            .filter(([key]) => !cleanups.has(key)).map(([, cleanup]) => cleanup.file);
          const stale = [...staleTombstones, ...staleCleanups];
          if (stale.length && argv.force !== true) {
            throw new AppError('local_edits', `${out} holds ${stale.length} delete/cleanup file(s) this build no longer emits: `
              + `${stale.slice(0, 5).join(', ')}${stale.length > 5 ? ', ...' : ''}. Nothing was written.`,
            'Re-run with --force to remove them with the rest of the conversion.');
          }
          const applied = applyProjectPlan(out, plan, {
            force: argv.force === true, dryRun, removeFiles: stale,
          });
          const codeFiles = [...plan.files.keys()].filter(location => location.startsWith('code/')).length;
          const byTable = {};
          for (const record of conversion.records) byTable[record.table] = (byTable[record.table] ?? 0) + 1;
          const artifact = path.join(out, updateSetFilename(conversion.app.name));
          const buildCommand = `jsn app build --dir ${quoteShellArg(out)} --out ${quoteShellArg(artifact)}`;
          const promotion = nextCommands(artifact, conversion.app.name);
          const commands = [buildCommand, ...promotion];
          app.ok({
            source,
            build_output: conversion.buildRoot,
            dir: out,
            app: conversion.app.name,
            scope: conversion.app.scope,
            sys_id: conversion.app.sys_id,
            records: conversion.records.length,
            tombstones: conversion.tombstones.length,
            cleanups: conversion.cleanups.length,
            by_table: byTable,
            code_files: codeFiles,
            written: applied.written.length,
            removed: applied.removed.length,
            unchanged: applied.unchanged,
            skipped: conversion.skipped,
            dry_run: dryRun,
            written_to_instance: false,
            next_commands: commands,
          }, {
            summary: [
              `Converted app "${conversion.app.name}" (${conversion.app.scope}) into ${out}`
                + `${dryRun ? ' — dry run, nothing was written' : ''}`,
              `  ${conversion.records.length} records, ${codeFiles} code files, from ${conversion.buildRoot}`,
              ...Object.keys(byTable).sort().map(table => `    ${table}: ${byTable[table]}`),
              ...(conversion.tombstones.length
                ? [`  ${conversion.tombstones.length} deleted record(s) written as tombstones; the build ships each as a DELETE`]
                : []),
              ...(conversion.cleanups.length
                ? [`  ${conversion.cleanups.length} query-scoped child cleanup(s) written; the build ships each as delete_multiple`]
                : []),
              ...Object.entries(Object.groupBy(conversion.skipped, entry => entry.reason))
                .map(([reason, entries]) => `  ${entries.length} skipped: ${reason}`),
              'Nothing was written to any instance. The project declares the update-set backend. Next:',
              `  ${buildCommand}   # build the converted project into an update-set XML`,
              `  ${promotion[0]}   # load it on the target instance`,
              `  ${promotion[1]}   # preview the loaded set`,
              `  ${promotion[2]}   # commit it after reviewing the preview`,
            ].join('\n'),
            breadcrumbs: [
              { action: 'build', cmd: buildCommand, description: 'Build the converted project into an update-set XML' },
              { action: 'import', cmd: promotion[0], description: 'Load the XML on the target instance as a retrieved update set' },
              { action: 'preview', cmd: promotion[1], description: 'Preview the loaded set before committing it' },
              { action: 'commit', cmd: promotion[2], description: 'Commit after reviewing the preview' },
            ],
          });
        }),
      })
      .command({
        command: 'pull [application]',
        describe: 'Download an application\'s metadata and code into this project (read-only on the instance)',
        builder: b => b
          .positional('application', { type: 'string', describe: 'Application scope or sys_id to download' })
          .option('dir', { type: 'string', default: '.', describe: 'Project directory to write' })
          .option('backend', { type: 'string', describe: 'Backend for a new app.js (default: the existing app.js backend, else update-set)' })
          .option('force', { type: 'boolean', describe: 'Replace local edits and remove records the application no longer has' })
          .option('partial', { type: 'boolean', describe: 'Write what is readable when some records cannot be read' })
          .option('allow-mixed', { type: 'boolean', describe: 'Allow pulling an application linked to source control that also has captured update versions' })
          .option('dry-run', { type: 'boolean', describe: 'Report what would be written without touching the project' })
          .epilogue('Read-only on the instance: every request is a GET, and only the local project is written.\n'
            + 'The inventory is the application\'s sys_metadata rows; each record is read from its own table, with\n'
            + 'platform columns stripped and each script column in a file of its own; a script a sys_module also\n'
            + 'holds is written once, in the module\'s folder.\n'
            + 'A local edit that was never uploaded blocks the pull; --force replaces the project deliberately.\n'
            + 'A record with a committed tombstone is never written back: pull reports it and exits 1; delete\n'
            + 'the row on the instance, or remove the tombstone deliberately to resurrect the record.\n'
            + 'Example: jsn app pull x_1234_my_app --dir ./my-app'),
        handler: wrap(async (argv, app) => {
          app.requireInstance();
          if (argv.backend !== undefined && argv.backend !== '' && !SUPPORTED_BACKENDS.includes(argv.backend)) {
            throw errUsage(`Unknown backend "${argv.backend}". Supported: ${SUPPORTED_BACKENDS.join(', ')}.`);
          }
          const identifier = await requireAppIdentifier(argv, app);
          const dir = path.resolve(argv.dir ?? '.');
          const dryRun = argv['dry-run'] === true;

          const model = await pullApplication(app.sdk, identifier, {
            allowPartial: argv.partial === true,
            allowMixed: argv['allow-mixed'] === true,
          });
          const backend = argv.backend || existingBackend(dir) || 'update-set';
          // Two things are read before anything is written. A tombstone is this
          // project's committed delete intent for one identity, so the row the
          // instance still holds is never written back as a live record over
          // that commit. The grouping is the layout the project already has, so
          // the plan reproduces it instead of flattening a parent and its
          // children into separate files.
          const tombstones = readProjectTombstones(dir);
          const grouping = readProjectGrouping(dir);
          // `grouping:` in app.js is a rule the reader already validates; the
          // plan has to be told about it or the key is accepted and does nothing.
          const customGrouping = readAppYamlGrouping(dir);
          const plan = planProjectFiles(model, { backend, tombstones, grouping, customGrouping });
          const applied = applyProjectPlan(dir, plan, { force: argv.force === true, dryRun });
          const tombstoned = plan.tombstoned;

          const liveRecords = model.records.filter(record => (
            !tombstones.has(tombstoneKey(record.table, record.sys_id))
          ));
          const byTable = {};
          for (const record of liveRecords) byTable[record.table] = (byTable[record.table] ?? 0) + 1;
          const codeFiles = [...plan.files.keys()].filter(location => location.startsWith('code/')).length;
          const hiddenTables = Object.keys(model.hiddenFields).sort();
          const hiddenCount = hiddenTables.reduce((sum, table) => sum + model.hiddenFields[table].length, 0);

          const buildCommand = `jsn app build --dir ${quoteShellArg(dir)}`;
          const summary = [
            `Pulled app "${model.app.name}" ${model.app.version || '(no version)'} (${model.app.scope}) into ${dir}`,
            `  ${liveRecords.length} records, ${codeFiles} code files`
              + `${dryRun ? ' — dry run, nothing was written' : ''}`,
            ...(applied.migrated ? [
              '  the project was in an older layout: every record reads back the same, so the files were '
                + 'rewritten in the current one and no record changed',
            ] : []),
            ...(tombstoned.length ? [
              `  ${tombstoned.length} record(s) NOT written — a committed tombstone deletes them, `
                + 'but the instance still holds the row:',
              ...tombstoned.map(entry => `    ${entry.table} ${entry.sys_id} -> ${entry.tombstone}`),
              '  Resolve it: delete the row on the instance and re-pull, or remove the tombstone '
                + 'deliberately to resurrect the record.',
            ] : []),
            ...(model.unreadable.length ? [`  unreadable (${model.unreadable.length}) — pulled with --partial: `
              + model.unreadable.slice(0, 3).map(entry => `${entry.table} ${entry.sys_id}`).join(', ')] : []),
            ...(model.layoutSkipped?.length ? [`  layout rows not read (${model.layoutSkipped.length}) — pulled with --partial: `
              + model.layoutSkipped.slice(0, 3).map(entry => `${entry.table} for ${entry.parentTable}`).join(', ')] : []),
            ...model.layoutEmpty.map(entry => `  no ${entry.table} rows came back for ${entry.parents} ${entry.parentTable} record(s): `
              + 'they have none, or this account cannot read them'),
            ...(model.businessTables.length
              ? [`  not part of a project (the application's own data tables): ${model.businessTables.join(', ')}`]
              : []),
            ...(model.metadata.deleted ? [`  ${model.metadata.deleted} deleted record(s) in sys_metadata skipped`] : []),
            ...(hiddenCount ? [`  ${hiddenCount} column(s) are not readable by this account across ${hiddenTables.length} table(s): `
              + hiddenTables.map(table => `${table} (${model.hiddenFields[table].join(', ')})`).slice(0, 5).join('; ')] : []),
            ...(model.notRepresentable.length
              ? [`  app.js cannot carry these application fields, so they were not written: ${model.notRepresentable.join(', ')}`]
              : []),
            ...(plan.grouping.grouped.length
              ? [`  kept ${plan.grouping.grouped.length} grouped record file(s): `
                + plan.grouping.grouped.slice(0, 3).map(entry => `${entry.file} (${entry.children})`).join(', ')]
              : []),
            ...(plan.grouping.dropped.length
              ? [`  dropped ${plan.grouping.dropped.length} grouped child(ren) this pull did not find: `
                + plan.grouping.dropped.slice(0, 3).map(entry => `${entry.table} ${entry.sys_id} from ${entry.file}`).join(', ')]
              : []),
            ...(plan.grouping.ungrouped.length
              ? [`  ${plan.grouping.ungrouped.length} grouped child(ren) stay their own file: `
                + plan.grouping.ungrouped.slice(0, 3).map(entry => `${entry.table} ${entry.sys_id} (${entry.reason})`).join(', ')]
              : []),
            ...(applied.removed.length ? [`  removed ${applied.removed.length} local file(s) the application no longer has`] : []),
            'Nothing was written to the instance.',
            `To build it: ${buildCommand}`,
          ].join('\n');

          app.ok({
            app: model.app.name,
            scope: model.app.scope,
            sys_id: model.app.sys_id,
            version: model.app.version,
            description: model.app.description,
            backend,
            dir,
            dry_run: dryRun,
            records: { total: liveRecords.length, by_table: byTable },
            code_files: codeFiles,
            tombstoned,
            written: applied.written,
            removed: applied.removed,
            unchanged: applied.unchanged,
            replaced: applied.replaced,
            layout_upgraded: applied.migrated,
            app_js: applied.appJs,
            // The layout this pull kept: the record files that stayed grouped,
            // the grouped children it did not find, and any pair it could not
            // write into a file.
            grouping: plan.grouping,
            excluded: {
              business_data_tables: model.businessTables,
              deleted: model.metadata.deleted,
              unreadable: model.unreadable,
              empty_children: model.layoutEmpty,
              not_representable: model.notRepresentable,
            },
            hidden_fields: model.hiddenFields,
            coverage: { metadata: model.metadata, update_versions: model.versions },
            written_to_instance: false,
            next_commands: [buildCommand],
          }, {
            summary,
            breadcrumbs: [
              { action: 'build', cmd: buildCommand, description: 'Build the pulled project into a deployable artifact' },
            ],
          });
          // Committed tombstones are the project's delete intent, so the pull
          // refuses to write those identities back. That leaves the project
          // deliberately behind the instance: a script that treats pull as a
          // full reconciliation (pull && build) must not mistake the skipped
          // rows for a complete download, so the exit status is non-zero. The
          // rest of the project is still written — a tombstone blocks only its
          // own identity — and the summary names both ways to resolve it.
          if (tombstoned.length) process.exitCode = 1;
        }),
      })
      .command({
        command: 'build',
        describe: 'Build a local app project into an update-set XML envelope or an app-package zip (local only unless --check-schema)',
        builder: b => b
          .option('dir', { type: 'string', default: '.', describe: 'Project directory containing app.js' })
          .option('out', { alias: 'o', type: 'string', describe: 'Write the artifact to this file, or "-" for stdout (update-set only). Default: <app name>.xml, or <scope>-<version>.zip for the package backend' })
          .option('backend', { type: 'string', describe: 'Deployment backend: update-set or package (default: app.js backend)' })
          .option('schema', { type: 'string', describe: 'Validate record fields against a versioned offline table-dictionary cache (JSON); no instance is contacted' })
          .option('check-schema', { type: 'boolean', describe: 'Read the table dictionary and the installed app version read-only from the selected instance, validate record fields and say whether the install is an upgrade (requires an instance; no writes)' })
          .epilogue('Local only: reads app.js, records/ and code/, writes one file, and never contacts an instance.\n'
            + 'Without --schema or --check-schema a record\'s fields are not validated against its table.\n'
            + '--schema <file> validates them against an offline cache (write one with jsn app schema) and stays fully offline.\n'
            + '--check-schema performs one read-only sys_dictionary read (via sys_db_object for inheritance);\n'
            + 'it never writes, and it says which fields it could not check. For the package backend it also\n'
            + 'refuses a table the instance does not have when the project has no sys_dictionary record for the\n'
            + 'table itself (internal_type collection, no element), and it reads the installed\n'
            + 'app\'s version (sys_app, else sys_store_app, by scope) and warns when the build\'s is not higher.\n'
            + formatRecordExamples()
            + 'A record can also be one .js file whose script is the code above its default export.\n'
            + 'update-set: promote with jsn updatesets import, then preview and commit. The app\'s version ships\n'
            + 'only in a records/sys_app record (jsn app convert keeps the SDK build\'s); a commit writes that\n'
            + 'whole row. Without one the installed app keeps its version, and the build says so.\n'
            + 'A commit writes a table or label row whole too: a setting its record leaves out goes back to its\n'
            + 'default, which for a table\'s alter_access, actions_access and client_scripts_access is false.\n'
            + 'package: install the zip with jsn app deploy, or Application Manager → Install from file.\n'
            + 'A complete scoped table with all four read/create/update/delete flags explicitly authored as\n'
            + 'true/false ships /dictionary/<table>.xml (pinned db_object_id, explicit schema/flags, no\n'
            + 'synthesized fields). Omitted policy, external parent ids and partial updates keep the update path.\n'
            + 'Example: jsn app build --dir . --out My-App.xml --backend update-set --schema schema.json'),
        handler: wrap(async (argv, app) => {
          // The backend is a decision about how the project ships. A name this
          // build does not implement is refused explicitly rather than being
          // silently downgraded to the one implemented path.
          if (argv.backend !== undefined && argv.backend !== '') {
            if (!SUPPORTED_BACKENDS.includes(argv.backend)) {
              throw errUsage(`Unknown backend "${argv.backend}". Supported: ${SUPPORTED_BACKENDS.join(', ')}.`);
            }
          }

          const schemaFile = typeof argv.schema === 'string' && argv.schema ? argv.schema : '';
          const checkSchema = argv['check-schema'] === true;
          if (schemaFile && checkSchema) {
            throw errUsage('--schema and --check-schema cannot be combined: --schema reads an offline '
              + 'cache, --check-schema reads the dictionary from the selected instance. Choose one.');
          }

          const validation = validateAppProject(argv.dir);
          if (checkSchema) app.requireInstance();

          let schema = null;
          let schemaSource = null;
          if (schemaFile) {
            // A cache jsn cannot trust is a usage error, whatever the project
            // holds: validating against it would prove nothing.
            schema = loadSchemaFile(schemaFile);
            schemaSource = { source: 'file', file: schemaFile };
          } else if (checkSchema && validation.errors.length === 0) {
            // A project that cannot be read is never sent to an instance: the
            // local diagnostics are the actionable ones and the read would only
            // delay them.
            schema = await readBuildSchema(app, validation.records);
            schemaSource = { source: 'instance' };
          }

          let outcome = null;
          const errors = [...validation.errors];
          if (schema) {
            outcome = checkRecordsAgainstSchema(
              // A failed project has no `project`, but its accepted records and
              // the rejected list are enough to check the fields that did parse
              // and to name a reference to a rejected record.
              { app: validation.project?.app ?? {}, records: validation.records },
              schema,
              { rejected: validation.rejected },
            );
            errors.push(...outcome.errors);
          }
          // Only the package installer is known to leave such a table out, so an update set is warned about instead.
          const readsTables = schemaSource?.source === 'instance' && (argv.backend || validation.project?.backend) === 'package';
          if (errors.length) throw errInvalidProject(errors);
          const uncreated = readsTables ? await newTableErrors(app.sdk, validation.project) : [];
          if (uncreated.length) throw errInvalidProject(uncreated);
          // The user asked for validation (--schema or --check-schema), so an
          // unchecked record is a failure, exactly as it is in deploy.
          if (outcome?.unchecked?.length) throw uncheckedRecordsError(outcome.unchecked);

          const project = validation.project;
          const tableWarnings = readsTables ? [] : ownRowWarnings(project);
          const backend = argv.backend || project.backend;
          // The reader already restricted project.backend to a known
          // value, so this only catches a caller that bypassed it.
          if (!SUPPORTED_BACKENDS.includes(backend)) {
            throw errUsage(`Unknown backend "${backend}". Supported: ${SUPPORTED_BACKENDS.join(', ')}.`);
          }
          const jsonMode = argv.json === true || argv.format === 'json';
          const checks = schemaChecks(outcome, schemaSource ?? {});
          const schemaLine = `  ${formatSchemaCheck(checks.schema)}\n`;
          // --check-schema already reads the instance, so it also says whether
          // installing the build would be an upgrade. A build without it stays
          // local, so it never compares.
          const installedVersionCheck = version => (schemaSource?.source === 'instance'
            ? checkInstalledAppVersion(app.sdk, project, version)
            : null);

          if (backend === 'package') {
            // A zip is binary: streaming it to stdout would corrupt a pipe.
            if (argv.out === '-') {
              throw errUsage('The package backend writes a binary zip, so --out - is not supported. '
                + 'Write it to a file with --out <file>.zip (the default is <scope>-<version>.zip).');
            }

            const { built, zip, written, deployHint } = buildPackageArtifact(project,
              { out: argv.out, dir: argv.dir });
            const appVersion = await installedVersionCheck(project.app.version);
            const packageWarnings = [...built.warnings, ...tableWarnings, ...versionWarnings(appVersion)];
            const deployCommand = buildRerunCommand(argv,
              { rerun: deployRerun(argv, { deletes: built.deletes.length > 0 }) });
            app.ok({
              app: project.app.name,
              scope: project.app.scope,
              version: project.app.version,
              backend,
              records: packagedRecords(project).length,
              deletes: built.deletes.length,
              entries: built.entries.length,
              bytes: zip.length,
              // A record cycle cannot be ordered; name it so the build can say
              // what the installer, not the project, has to resolve.
              ...(built.cycles.length ? { cycles: built.cycles } : {}),
              checks,
              // A table with no evidenced wrapping decision was wrapped by
              // default. It must be visible in machine output too, not only in
              // the human summary, or CI would ship the default silently.
              ...(packageWarnings.length ? { warnings: packageWarnings } : {}),
              ...(appVersion ? { app_version: appVersion } : {}),
              written_to_instance: false,
              out: written,
              deploy_hint: deployHint,
            }, {
              summary: `Packaged app "${project.app.name}" ${project.app.version} `
                + `(${packagedRecords(project).length} records, ${built.deletes.length} deletes, `
                + `${built.entries.length} entries, ${zip.length} bytes)\n`
                + schemaLine
                + appVersionLine(appVersion)
                + `  ${written}\n`
                + (built.deletes.length
                  ? '  deletes, applied last: '
                    + built.deletes.map(tombstone => `${tombstone.table}/${tombstone.sys_id}`).join(', ')
                    + '\n'
                  : '')
                + (built.cycles.length
                  ? `  reference cycle(s), kept in source order: ${built.cycles.map(c => c.join(' -> ')).join('; ')}\n`
                  : '')
                + packageWarnings.map(warning => `  warning: ${warning}\n`).join('')
                + 'Nothing was written to any instance. To deploy it:\n'
                + `  ${deployCommand}`
                // deploy installs only the package backend, so a build that
                // overrode the project's backend leaves a command it will refuse.
                + (backend === project.backend ? ''
                  : `\nThe project declares backend "${project.backend}": set "backend: package" `
                    + '(and app.version) in app.js before running that command, because '
                    + 'jsn app deploy installs only the package backend.'),
              breadcrumbs: [
                { action: 'deploy', cmd: deployCommand, description: 'Install the package on the selected instance and verify every record' },
              ],
            });
            return;
          }

          const shipped = shippedAppVersion(project);
          const { xml, inspection } = buildAppUpdateSet(project);
          const bytes = Buffer.byteLength(xml, 'utf8');
          const deletes = project.tombstones.length;
          const cleanups = project.cleanups.length;
          const deleteNote = deletes ? `, ${deletes} deletes` : '';
          const cleanupNote = cleanups ? `, ${cleanups} scoped cleanups` : '';
          const appVersion = await installedVersionCheck(shipped.version);
          const warnings = [
            ...(shipped.reason
              ? [`no app version ships, because ${shipped.reason}: committing the set leaves the installed app at the version it has`]
              : []),
            ...tableWarnings,
            ...versionWarnings(appVersion),
          ];
          const versionLine = (shipped.version
            ? `  app version ${shipped.version} ships in ${shipped.file}; committing the set gives the installed app this version\n`
            : '')
            + appVersionLine(appVersion);
          const data = {
            app: project.app.name,
            scope: project.app.scope,
            version: shipped.version,
            backend,
            updates: inspection.count,
            deletes,
            cleanups,
            bytes,
            checks,
            ...(warnings.length ? { warnings } : {}),
            ...(appVersion ? { app_version: appVersion } : {}),
            update_set: {
              name: inspection.name,
              sys_id: inspection.sys_id,
              remote_sys_id: inspection.remote_sys_id,
              state: inspection.state,
            },
            written_to_instance: false,
          };

          if (argv.out === '-') {
            // An extraction request must still answer: raw XML on stdout would
            // swallow --get.
            if (jsonMode || argv.get) {
              app.ok({ ...data, out: null, xml }, {
                summary: `Built update set "${inspection.name}" (${inspection.count} updates${deleteNote}${cleanupNote}) on stdout; nothing was written to any instance\n`
                  + `${schemaLine}${versionLine}`.replace(/\n$/, ''),
              });
              return;
            }
            // Raw XML so `jsn app build --out - > app.xml` pipes cleanly; a
            // warning goes to stderr, as it does for the other envelope-free formats.
            for (const warning of warnings) process.stderr.write(`Warning: ${warning}\n`);
            process.stdout.write(xml);
            return;
          }

          const out = writeArtifact(argv.out === undefined ? updateSetFilename(project.app.name) : argv.out, xml);
          const commands = nextCommands(out, inspection.name);
          app.ok({ ...data, out, next_commands: commands }, {
            summary: `Built update set "${inspection.name}" (${inspection.count} updates${deleteNote}${cleanupNote}) for app "${project.app.name}"\n`
              + schemaLine
              + versionLine
              + `  ${out}\n`
              + 'Nothing was written to any instance. To promote it:\n'
              + commands.map(command => `  ${command}`).join('\n'),
            breadcrumbs: [
              { action: 'import', cmd: commands[0], description: 'Load the XML on the target instance as a retrieved update set' },
              { action: 'preview', cmd: commands[1], description: 'Preview the loaded set before committing it' },
              { action: 'commit', cmd: commands[2], description: 'Commit after reviewing the preview' },
            ],
          });
        }),
      })
      .command({
        command: 'schema',
        describe: "Write a versioned offline table-dictionary cache from the selected instance (read-only)",
        builder: b => b
          .option('dir', { type: 'string', default: '.', describe: 'Project directory containing app.js' })
          .option('out', { alias: 'o', type: 'string', describe: 'Write the cache to this file, or "-" for stdout. Default: schema.json' })
          .epilogue('Read-only: reads sys_db_object (for table inheritance) and sys_dictionary for every record\n'
            + 'table, writes one local JSON file, and never writes to the instance.\n'
            + 'Feed the file to jsn app build --schema <file> to validate fields with no instance at all.\n'
            + 'Example: jsn app schema --dir . --out schema.json'),
        handler: wrap(async (argv, app) => {
          app.requireInstance();
          const project = readAppProject(argv.dir);
          // The same read `build --check-schema` performs, saved instead of
          // thrown away: that is what makes a later build fully offline.
          const document = await readBuildSchema(app, project.records, 'No schema cache was written.');
          const text = `${JSON.stringify(document, null, 2)}\n`;
          const names = Object.keys(document.tables).sort();
          const data = {
            app: project.app.name,
            scope: project.app.scope,
            tables: { count: names.length, names },
            records: project.records.length,
            written_to_instance: false,
          };
          const out = argv.out === undefined ? 'schema.json' : argv.out;
          const next = `jsn app build --dir ${quoteShellArg(path.resolve(argv.dir))} --schema ${quoteShellArg(out)}`;

          if (out === '-') {
            // Raw JSON on stdout unless an extraction was asked for, exactly as
            // `build --out -` treats its own document.
            if (argv.json === true || argv.format === 'json' || argv.get) {
              app.ok({ ...data, out: null, schema: document }, {
                summary: `Wrote a schema cache for ${names.length} table(s) to stdout`,
              });
              return;
            }
            process.stdout.write(text);
            return;
          }

          const written = writeArtifact(out, text);
          app.ok({ ...data, out: written, next_commands: [next] }, {
            summary: `Wrote a schema cache for ${names.length} table(s) (${names.join(', ')}) `
              + `and ${project.records.length} record(s)\n`
              + `  ${written}\n`
              + 'Nothing was written to any instance. To build offline against it:\n'
              + `  ${next}`,
            breadcrumbs: [
              { action: 'build', cmd: next, description: 'Validate record fields against this cache with no instance' },
            ],
          });
        }),
      })
      .command({
        command: 'add <table>',
        describe: 'Write one record file with a new sys_id into a local app project (never contacts an instance)',
        builder: b => b
          .positional('table', { type: 'string', describe: 'Table of the record, e.g. sys_script_include' })
          .option('field', { alias: 'f', type: 'string', array: true, describe: FIELD_PAIR_HELP })
          .option('script-file', { type: 'string', describe: 'JavaScript file in the project that holds the record\'s script field, e.g. code/x.js' })
          .option('slug', { type: 'string', describe: 'File name without .json (default: from the record\'s name, as app pull names it)' })
          .option('force', { type: 'boolean', describe: 'Replace the fields and script of a file that exists, keeping its sys_id' })
          .option('dir', { type: 'string', default: '.', describe: 'Project directory containing app.js' })
          .epilogue('Local only: writes records/<table>/<slug>.json and never contacts an instance.\n'
            + 'The project is read back as jsn app build reads it; a record that would not build is not kept.\n'
            + 'Field names are not checked against the table: use jsn app build --schema or --check-schema.\n'
            + '-f sys_id=<32 hex> uses that id instead of a new one.\n'
            + 'A new table needs its own sys_dictionary record beside its sys_db_object record and columns:\n'
            + 'Example: jsn app add sys_dictionary -f name=x_1234_my_app_loan -f internal_type=collection\n'
            + 'Example: jsn app add sys_user_role -f name=x_1234_my_app.user\n'
            + 'Example: jsn app add sys_script -f name="Set priority" -f collection=incident -f when=before '
            + '-f action_insert=true -f active=true --script-file code/set-priority.js'),
        handler: wrap(async (argv, app) => {
          const result = addProjectRecord(argv.dir, {
            table: String(argv.table ?? '').trim(),
            fields: parseFieldPairs(argv),
            scriptFile: argv['script-file'],
            slug: argv.slug,
            force: argv.force === true,
          });
          const buildCommand = `jsn app build --dir ${quoteShellArg(result.root)}`;
          const script = result.record.code?.script;
          app.ok({
            dir: result.root,
            file: result.file,
            table: result.record.table,
            slug: result.slug,
            sys_id: result.record.sys_id,
            ...(script ? { script_file: script } : {}),
            replaced: result.replaced,
            record: result.record,
            written_to_instance: false,
          }, {
            summary: `${result.replaced ? 'Replaced' : 'Added'} ${result.file}\n`
              + `  sys_id  ${result.record.sys_id}\n`
              + (script ? `  script  ${script}\n` : '')
              + 'Nothing was sent to any instance.',
            breadcrumbs: [
              { action: 'build', cmd: buildCommand, description: 'Build the local project into a deployable artifact' },
            ],
          });
        }),
      })
      .command({
        command: 'remove <target>',
        describe: 'Tombstone one record (TABLE/SLUG) so the next build ships its deletion — local only, contacts no instance',
        builder: b => b
          .positional('target', { type: 'string', describe: 'Record to remove, as records/<table>/<slug>: e.g. sys_script_include/laptop-utils' })
          .option('dir', { type: 'string', default: '.', describe: 'Project directory containing app.js' })
          .epilogue('Local only: reads the project, writes records/<table>/<slug>.deleted.json, and deletes the record\n'
            + 'file it replaces. Nothing is sent to an instance and no row is removed here; the tombstone makes\n'
            + 'the next build carry action="DELETE" for that sys_id, and deploying it stays a separate,\n'
            + 'confirmed step. The tombstone keeps the sys_id (and the record name, when it had one) so the\n'
            + 'identity stays readable in a diff and a later record with the same name cannot reuse it.\n'
            + 'Example: jsn app remove sys_script_include/laptop-utils --dir .'),
        handler: wrap(async (argv, app) => {
          const { table, slug } = parseRemoveTarget(argv.target);
          let project;
          try {
            project = readAppProject(argv.dir);
          } catch (error) {
            if (error.code !== 'invalid_project') throw error;
            // `remove` is argument-shaped: it names one record. A project that
            // cannot be read has no record to remove, so the refusal is a usage
            // error (exit 2) with the reader's own list, not build's aggregated
            // project failure (exit 1). Either way nothing is written.
            throw errUsageHint(error.message,
              'Fix the project first; nothing was removed and nothing was written.');
          }

          const record = project.records.find(entry => entry.table === table && entry.slug === slug);
          if (!record) {
            const tombstone = project.tombstones.find(entry => entry.table === table && entry.slug === slug);
            if (tombstone) {
              throw errUsageHint(`${tombstone.file}: ${table}/${slug} is already tombstoned.`,
                'Nothing was written. A tombstone already carries this deletion; build it instead of removing it twice.');
            }
            throw errUsageHint(`No record records/${table}/${slug}.json or .js in this project.`,
              'Nothing was written. Check the table and slug against the project\'s records/ directory.');
          }

          const relativeTombstone = `records/${table}/${slug}${TOMBSTONE_EXTENSION}`;
          // A parent record file is the only place its grouped children exist
          // in the project. Unlinking it and writing a tombstone for the parent
          // alone would silently drop those identities: the next build would
          // omit them without deleting their rows, so they would survive as
          // unmanaged records nobody asked for. Refuse instead of inventing a
          // tombstone per child — a delete is a decision, not a side effect.
          const children = Array.isArray(record.children) ? record.children : [];
          if (children.length) {
            const named = children.map(child => {
              const childName = typeof child.fields?.name === 'string' ? child.fields.name.trim() : '';
              return `${child.table}/${child.sys_id}${childName ? ` (${childName})` : ''}`;
            }).join(', ');
            throw errUsageHint(
              `${table}/${slug} groups ${children.length} child record(s): ${named}. `
              + 'Removing the parent would tombstone only the parent and silently drop the children '
              + 'from the next build, leaving their rows on the instance.',
              'Remove or ungroup the children first (edit the record file), then remove the parent. '
              + 'Nothing was written.');
          }

          const tombstonePath = path.join(project.root, relativeTombstone);
          const name = typeof record.fields.name === 'string' && record.fields.name.trim() ? record.fields.name : '';
          const tombstone = {
            sys_id: record.sys_id,
            table,
            deleted: true,
            ...(name ? { name } : {}),
          };
          try {
            writeTombstoneFile(tombstonePath, `${JSON.stringify(tombstone, null, 2)}\n`);
          } catch (error) {
            throw new AppError('write_error',
              `Cannot write ${relativeTombstone}: ${error.message}`,
              error.created
                ? 'Nothing was removed; the half-written tombstone was deleted and the record file is untouched.'
                : 'Nothing was removed; the record file is untouched and the file already at that name was left alone.');
          }
          try {
            fs.rmSync(path.join(project.root, record.file));
          } catch (error) {
            // Identity first, record second. If the unlink fails, put the
            // project back the way it was — the record still carries the
            // sys_id — instead of leaving two files for one slug.
            fs.rmSync(tombstonePath, { force: true });
            throw new AppError('write_error',
              `Cannot remove ${record.file}: ${error.message}`,
              `The tombstone was rolled back; ${record.file} is untouched and nothing was sent to an instance.`);
          }

          const data = {
            app: project.app.name,
            table,
            slug,
            sys_id: record.sys_id,
            ...(name ? { name } : {}),
            file: record.file,
            tombstone: relativeTombstone,
            written_to_instance: false,
          };
          app.ok(data, {
            summary: `Tombstoned ${table}/${slug}\n`
              + `  table      ${table}\n`
              + `  sys_id     ${record.sys_id}\n`
              + (name ? `  name       ${name}\n` : '')
              + `  removed    ${record.file}\n`
              + `  tombstone  ${relativeTombstone}\n`
              + 'Nothing was sent to any instance. The next build carries action="DELETE" for this sys_id.',

          });
        }),
      })
      .command({
        command: 'uninstall <application>',
        describe: 'Uninstall a scoped application through ServiceNow\'s native Delete action (writes to the instance); --plan previews without writing',
        builder: b => b
          .positional('application', { type: 'string', describe: 'Exact application sys_id (32 hex) or exact scope value (x_...); display names and partial identifiers are refused' })
          .option('plan', { type: 'boolean', describe: 'Read-only preview: resolve one exact application and report it. Writes nothing, so a read-only profile can run it' })
          .option('yes', { type: 'boolean', describe: 'Confirm uninstalling this application on the selected target' })
          .option('wait', { type: 'number', describe: 'Seconds to wait for the uninstall tracker before timing out (default 300)' })
          .epilogue('Writes to the instance through the platform\'s native app Delete path: the same AppsAjaxProcessor\n'
            + 'deleteApplication request the sys_app Delete action sends, with delete_all and delete_ide_source_files.\n'
            + 'The application is resolved by exact sys_id or exact scope only — never by display name or a partial match.\n'
            + 'The session\'s current application scope must be the target application: native deleteApplication refuses any other\n'
            + 'selection. Select it first with jsn scopes set <scope>; after deletion select another scope again.\n'
            + 'The worker drops the app\'s tables, removes its metadata and app identity rows, and uses the platform\'s\n'
            + 'Deleted Application File records for removed app files. The request is sent once and its execution tracker\n'
            + 'is polled to a terminal state; the command fails if sys_app, sys_scope or sys_package still reads present.\n'
            + 'Uninstall is captured in the active update set as customer updates (including a sys_app DELETE): use a\n'
            + 'disposable scratch update set rather than someone\'s in-progress work. --yes confirms the target and never\n'
            + 'prompts. --plan resolves the exact target and makes no write or processor call.\n'
            + 'Example: jsn app uninstall x_1234_my_app --plan'),
        handler: wrap(async (argv, app) => {
          // Validate the selector before any instance read: a display name or
          // loose query can never be mistaken for an exact application.
          const identifier = parseUninstallTarget(argv.application);
          app.requireInstance();
          const target = await resolveAppTarget(app.sdk, identifier);
          if (argv.plan === true) {
            app.ok({
              ...target,
              plan: true,
              written_to_instance: false,
              effect: 'Native deleteApplication would remove the application, its files and its tables, and capture the deletion in the active update set.',
            }, {
              summary: `Plan: would uninstall application "${target.name}" (scope ${target.scope}, sys_id ${target.sys_id}) on ${app.getEffectiveInstance()}\n`
                + '  Native deleteApplication would remove the application, its files and its tables.\n'
                + '  Nothing was written to the instance.',
            });
            return;
          }
          let waitMs;
          if (argv.wait !== undefined) {
            if (!Number.isFinite(argv.wait) || argv.wait <= 0) {
              throw errUsageHint(`--wait must be a positive number of seconds, got "${argv.wait}".`, 'Example: --wait 600');
            }
            waitMs = Math.round(argv.wait * 1000);
          }
          const rerun = buildRerunCommand(argv, {
            rerun: ['app', 'uninstall', identifier, '--yes'],
          });
          await assertUninstallScope(app.sdk, target);
          const confirmed = await confirmWrite(argv, app,
            `Uninstall application "${target.name}" (scope ${target.scope}, sys_id ${target.sys_id}) on ${app.getEffectiveInstance()}? `
            + 'This permanently deletes the application, its files and its tables and is captured in the active update set.',
            { rerun });
          if (!confirmed) return;
          const report = await uninstallApplication({
            sdk: app.sdk,
            app: target,
            ...(waitMs !== undefined ? { timeoutMs: waitMs } : {}),
          });
          app.ok(report, {
            summary: `Uninstalled application "${report.app}" (scope ${report.scope}, sys_id ${report.sys_id}) on ${app.getEffectiveInstance()}\n`
              + `  tracker ${report.progress_id}: ${report.tracker.state}${report.tracker.message ? ` — ${report.tracker.message}` : ''}\n`
              + `  readback: sys_app ${report.readback.sys_app}, sys_scope ${report.readback.sys_scope}, sys_package ${report.readback.sys_package}\n`
              + '  The native delete left Deleted Application File records in sys_metadata_delete and captured the deletion in the active update set.',
          });
        }),
      })
      .command({
        command: 'deploy',
        describe: 'Install this package-backend app on the selected instance, verify every record, then publish its flows and actions (writes to the instance); --plan previews without writing',
        builder: b => b
          .option('dir', { type: 'string', default: '.', describe: 'Project directory containing app.js' })
          .option('plan', { type: 'boolean', describe: 'Read-only preview: add, change, delete and unmanaged records. Writes nothing, so a read-only profile can run it' })
          .option('demo-data', { type: 'boolean', describe: 'Install the app with its demo data (load_demo=true)' })
          .option('allow-deletes', { type: 'boolean', describe: 'Authorize the DELETE members a tombstoned project carries; required when this run cannot ask for confirmation' })
          .option('yes', { type: 'boolean', describe: 'Confirm installing this package on the selected target' })
          .option('schema', { type: 'string', describe: 'Validate record fields against a versioned offline table-dictionary cache (JSON) instead of reading sys_dictionary from the instance' })
          .option('wait', { type: 'number', describe: 'Seconds to wait for the install tracker before timing out (default 600)' })
          .option('resume', { type: 'string', describe: 'Resume waiting on an existing install tracker sys_id, then verify and publish without re-uploading' })
          .epilogue('Writes to the instance: builds the package in memory, validates every record field against the\n'
            + 'target table\'s dictionary (a read-only sys_dictionary read, or --schema <file>), then uploads it\n'
            + 'through the platform app upload processor, waits for the install tracker, and reads the application\n'
            + 'row and every packaged record back. A field the table does not have rejects the deploy before the\n'
            + 'upload request, so a typo never looks like a successful install. So does a new table with no\n'
            + 'sys_dictionary record of its own (internal_type collection, no element), which the installer\n'
            + 'would not create. Demo rows (install: demo) are installed only with --demo-data; without it\n'
            + 'the install, resume and --plan name them under skipped_records instead of comparing them.\n'
            + 'Before upload, descriptor-bearing tables get a read-only sys_db_object lookup by name: only\n'
            + 'zero rows (new table) or one row with the authored sys_id and app scope may install; a\n'
            + 'different id, foreign/unreadable scope or ambiguous lookup refuses with zero upload.\n'
            + 'After the install, each sys_db_object row is checked against the table named\n'
            + 'on its installed row, so a partial update that omits name is still checked; a missing or\n'
            + 'unreadable actual table fails the deploy before flows and actions are published, and an\n'
            + 'invalid or foreign-scoped row is reported without probing that table. An absent sys_choice_set\n'
            + 'carrier for a descriptor-bearing table is verified only for the exact supported logical carrier\n'
            + '(name, element, sys_class_name=sys_choice_set, sys_name=element, sys_package=app sys_id; no other\n'
            + 'authored field), only when the table column choices are in the built bootstrap descriptor, and\n'
            + 'only when the built artifact matches the project and a strict read proves the carrier absent.\n'
            + 'Each required scope-less sys_choice field (excluding synthetic sys_scope/sys_package) must be\n'
            + 'returned equal and bound to the carrier name/element; any unread field or missing, duplicate,\n'
            + 'extra or different choice fails. Non-descriptor carriers keep the exact carrier check. A\n'
            + 'sys_dictionary collection row (empty element, internal_type collection) uploaded with blank\n'
            + 'attributes accepts only the exact platform default enforce_dot_walk_cross_scope_access=true\n'
            + 'when the returned row proves the same name, empty element and collection type; any authored\n'
            + 'value, other value or missing/different shape remains a disagreement. A readback disagreement\n'
            + 'is a failed deploy, never a warning.\n'
            + 'A project with a tombstone (records/<table>/<slug>.deleted.json) is refused by the package\n'
            + 'backend because ServiceNow\'s app package installer ignores action="DELETE" members. Use\n'
            + 'jsn app build --backend update-set to ship deletes, or delete the record with\n'
            + 'jsn records delete --table <table> --sys-id <sys_id> and remove the local tombstone file.\n'
            + 'After a verified install, packaged flows (sys_hub_flow) and custom actions\n'
            + '(sys_hub_action_type_definition) are published through the instance activate_flows endpoint,\n'
            + 'and every item is reported as published, stayed draft or failed with its reason. A partial\n'
            + 'activation exits non-zero, but the install verdict stays separate and still reads as\n'
            + 'installed. A project with no flows or actions makes no activation call.\n'
            + '--plan runs none of that: it reads the application row and every packaged record, compares\n'
            + 'them field by field with what the package carries, and lists records in the app scope that\n'
            + 'the package does not carry. It uploads nothing, publishes nothing, needs no tracker and\n'
            + 'writes nothing, so a read-only profile can run it. It runs the same read-only field check as a\n'
            + 'real install, so a typo\'d field is a plan problem rather than a surprise at deploy time.\n'
            + 'Its exit code is non-zero only for a problem that blocks a\n'
            + 'deploy (a scope owned by another app, or a packaged id owned by another scope).\n'
            + 'A real install requires a write-enabled profile; --yes confirms the target, as with jsn updatesets.\n'
            + 'Example: jsn app deploy --dir . --plan'),
        handler: wrap(async (argv, app) => {
          app.requireInstance();
          const project = readAppProject(argv.dir);
          // The package backend is what this command installs. A project that
          // ships an update set has a different promotion path, and silently
          // packaging it would deploy something the project did not declare.
          if (project.backend !== 'package') {
            throw errUsageHint(
              `This project's backend is "${project.backend}"; jsn app deploy only installs the package backend.\n`
              + 'Set "backend: package" (and app.version) in app.js to deploy a package, or promote the update set instead.',
              'jsn updatesets import <file>, then preview and commit',
            );
          }

          const resumeId = typeof argv.resume === 'string' ? argv.resume.trim() : '';
          if (resumeId && !/^[0-9a-f]{32}$/i.test(resumeId)) {
            throw errUsageHint(
              `--resume expects a 32-character execution tracker sys_id, got "${resumeId}".`,
              'Pass the tracker sys_id printed by a timed-out jsn app deploy run.',
            );
          }
          if (resumeId && argv.plan === true) {
            throw errUsageHint('--resume cannot be combined with --plan.', 'Run --resume without --plan to finish an in-progress install.');
          }
          let waitMs;
          if (argv.wait !== undefined) {
            if (!Number.isFinite(argv.wait) || argv.wait <= 0) {
              throw errUsageHint(`--wait must be a positive number of seconds, got "${argv.wait}".`, 'Example: --wait 1200');
            }
            waitMs = Math.round(argv.wait * 1000);
          }

          // An untrusted cache is a usage error before anything else happens.
          const schema = typeof argv.schema === 'string' && argv.schema ? loadSchemaFile(argv.schema) : null;

          // The preview is a different execution path on purpose: it must reach
          // no upload, no tracker, no confirmation and no write, so `--yes` is
          // ignored rather than honoured here.
          if (argv.plan === true) {
            const plan = await planAppPackage({ sdk: app.sdk, project, schema, demoData: argv['demo-data'] === true });
            // A version that is not higher is a warning, never a plan problem:
            // the install still works, it just is not an upgrade.
            const appVersion = await checkInstalledAppVersion(app.sdk, project, project.app.version);
            const planWarnings = versionWarnings(appVersion);
            const planTail = appVersionLine(appVersion)
              + planWarnings.map(warning => `  warning: ${warning}\n`).join('');
            const rerunCommand = buildRerunCommand(argv, { rerun: deployRerun(argv) });
            // A blocked plan offers no deploy command: the problem is the next step.
            const nextCommands = plan.problems.length ? [] : [rerunCommand];
            app.ok({
              ...plan,
              ...(appVersion ? { app_version: appVersion } : {}),
              ...(planWarnings.length ? { warnings: planWarnings } : {}),
              next_commands: nextCommands,
            }, {
              summary: planSummary(plan, app.getEffectiveInstance())
                + (planTail ? `\n${planTail.replace(/\n$/, '')}` : ''),
              breadcrumbs: plan.problems.length ? [] : [
                { action: 'deploy', cmd: rerunCommand, description: 'Install the package and verify every record' },
              ],
            });
            // Non-zero only for a problem that blocks the deploy; an unmanaged
            // record is a report and never changes the exit status.
            if (plan.problems.length) process.exitCode = 1;
            return;
          }

          // Build before asking anything: a project that cannot be packaged
          // must fail with nothing uploaded and nothing to confirm.
          const built = buildPackageZip(project, { now: new Date() });

          // A delete needs an approval that names it. An invocation that cannot
          // ask a human — no terminal, --json, --get — has to present the
          // explicit flag before the first request; the refusal writes nothing,
          // and the local build above has already proved the project packages.
          assertDeletesAllowed(argv, project);

          const rerunCommand = buildRerunCommand(argv, { rerun: deployRerun(argv) });
          // A declined install must upload nothing at all.
          if (!await confirmDeployInstall(argv, app, project)) return;

          // Read before the upload, because afterwards the row holds the
          // version just installed. A resumed install has already happened.
          const appVersion = resumeId ? null : await checkInstalledAppVersion(app.sdk, project, project.app.version);

          const deployOpts = {
            rerun: rerunCommand,
            ...(app._deployOptions || {}),
            ...(waitMs !== undefined ? { tracker: { ...(app._deployOptions?.tracker || {}), timeoutMs: waitMs } } : {}),
          };
          const report = await deployAppPackage({
            sdk: app.sdk,
            project,
            built: resumeId ? null : built,
            demoData: argv['demo-data'] === true,
            schema,
            schemaFile: schema ? argv.schema : '',
            resume: resumeId,
            options: deployOpts,
          });

          const appRecordCommand = `jsn records get sys_app ${quoteShellArg(report.sys_id)}`;
          const unverified = Array.isArray(report.unverified_fields) ? report.unverified_fields : [];
          const skippedRecords = Array.isArray(report.skipped_records) ? report.skipped_records : [];
          const activation = report.activation ?? { status: 'none', attempted: false, total: 0, published: 0, stayed_draft: 0, failed: 0, outcomes: [] };
          // Every record can verify while individual fields could not be read back,
          // so "exactly what was uploaded" is only honest when nothing was skipped.
          // A mismatch never gets this far: it fails the deploy.
          const verdict = report.records.verified !== report.records.total
            ? 'Not every record could be verified; the fields above could not be compared.'
            : unverified.length
              ? 'Readback matched every field the instance exposes; the fields above could not be compared.'
              : skippedRecords.length
                ? 'The instance holds every record installed; demo records were skipped because --demo-data was not passed.'
                : 'The instance holds exactly what was uploaded.';
          const warnings = [...(Array.isArray(report.warnings) ? report.warnings : []), ...versionWarnings(appVersion)];
          app.ok({
            ...report,
            ...(appVersion ? { app_version: appVersion } : {}),
            ...(warnings.length ? { warnings } : {}),
            next_commands: [appRecordCommand],
          }, {
            summary: `Installed app "${report.app}" ${report.version} on ${app.getEffectiveInstance()}\n`
              + `  scope ${report.scope}, app sys_id ${report.sys_id}\n`
              + `  uploaded ${report.bytes} bytes (${report.entries} entries), `
              + `tracker ${report.tracker.label}${report.tracker.percent_complete ? ` (${report.tracker.percent_complete}%)` : ''}\n`
              + `  records verified ${report.records.verified}/${report.records.total}\n`
              + appVersionLine(appVersion)
              + (Array.isArray(report.matched_by_key) && report.matched_by_key.length
                ? `  rows the platform made under its own sys_id (${report.matched_by_key.length}):\n`
                  + report.matched_by_key.map(line => `    ${line}`).join('\n') + '\n'
                : '')
              + `  ${formatSchemaCheck(report.schema)}\n`
              + deleteSummaryLines(report.deletes, project)
              + (unverified.length
                ? `  fields the instance does not expose (${unverified.length}):\n`
                  + unverified.map(line => `    ${line}`).join('\n') + '\n'
                : '')
              + (skippedRecords.length
                ? `  records skipped for demo data (${skippedRecords.length}):\n`
                  + skippedRecords.map(line => `    ${line}`).join('\n') + '\n'
                : '')
              + warnings.map(warning => `  warning: ${warning}\n`).join('')
              + verdict + '\n'
              + activationLines(activation).join('\n') + '\n'
              // Two verdicts, two lines: the install tracker answered the
              // upload, activation answered whether the installed flows can
              // run. A partial activation is non-zero below, but the install
              // line above must still read as installed.
              + `  install verdict: installed (tracker ${report.tracker.label})\n`
              + `  ${activationVerdict(activation)}`,
            breadcrumbs: [
              { action: 'records', cmd: appRecordCommand, description: 'Read the installed application record' },
            ],
          });
          // A partial or failed activation is a non-zero deploy: some installed
          // flows cannot run. The report is already emitted, so this changes
          // only the exit status, never the install verdict. `none` leaves the
          // status alone because a project with no flows has nothing to fail.
          if (activation.status === 'partial' || activation.status === 'failed') process.exitCode = 1;
        }),
      }),
  };
}