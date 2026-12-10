// `jsn app init` — create a local app project (record format v1). Local only.
//
// A project is `app.yaml` + `records/` + `code/` (issue #399). Creating the
// configuration is not creating an application: nothing here opens a
// connection, and `jsn app deploy` remains the only command in this family
// that writes to an instance.
//
// Global is an explicit target. `--scope global` is the only way to name it;
// no directory name, current directory or default decides it for the caller.
// A scoped project must name the application sys_id that the instance holds,
// and this command has no instance to read one from, so it refuses to invent
// one: pull an existing application, or pass the id from the instance.

import fs from 'node:fs';
import path from 'node:path';
import { dump as dumpYaml } from 'js-yaml';
import { AppError, errUsage } from './errors.js';
import {
  APP_PROJECT_VERSION, PROJECT_BACKENDS, errInvalidProject, validateAppProject,
} from './app-project.js';

export const DEFAULT_APP_VERSION = '1.0.0';
// The application id both writers mint records under. A value that is not one
// cannot be read back from the instance either, so it is refused here.
const SYS_ID = /^[a-f0-9]{32}$/;
// Scope values are `global`, `x_<company code>_<name>` or a vendor scope such as
// `sn_vendor_app`. The value lands in app.yaml and in the scope document the
// package writer builds, so only that shape is accepted.
const SCOPE_VALUE = /^[A-Za-z][A-Za-z0-9_.-]*$/;
// A version lands in app.yaml, in a filename and in the package manifest.
const VERSION_VALUE = /^[A-Za-z0-9][A-Za-z0-9._+-]*$/;

/**
 * The `app.yaml` document, as YAML text.
 *
 * Key order is fixed so a project created twice with the same arguments is
 * byte-identical, and an empty value is omitted rather than written as `null`:
 * the reader treats every unknown key and every wrong type as an error.
 */
export function appYamlText({ name, scope, sysId, version, backend, description, grouping }) {
  const app = { name, scope, ...(sysId ? { sys_id: sysId } : {}), ...(version ? { version } : {}) };
  const doc = {
    version: APP_PROJECT_VERSION,
    app,
    backend,
    ...(description ? { description } : {}),
    // Project-local grouping rules are authored config, not instance data: the
    // pull reproduces them so a re-pull of a project that declares them is
    // byte-identical instead of "an app.yaml that differs".
    ...(grouping && Object.keys(grouping).length ? { grouping } : {}),
  };
  return dumpYaml(doc, { lineWidth: -1, noRefs: true });
}

/** One user-facing refusal for a missing or unusable `init` argument. */
function requireArgument(value, message) {
  const text = typeof value === 'string' ? value.trim() : '';
  if (!text) throw errUsage(message);
  return text;
}

/**
 * Create the project directory layout and `app.yaml`.
 *
 * @param {string} [dir] — project directory (default '.')
 * @param {{name: string, scope: string, sysId?: string, version?: string,
 *   backend?: string, description?: string}} options
 * @returns {{root: string, appYaml: string, text: string, created: string[], app: object}}
 */
export function initAppProject(dir = '.', options = {}) {
  const root = path.resolve(dir);
  const name = requireArgument(options.name,
    'app init needs --name: the application\'s name as the instance shows it.');
  if (/[\r\n]/.test(name)) throw errUsage('--name must be a single line.');

  const scope = requireArgument(options.scope,
    'app init needs --scope: name the target application scope explicitly ("global" for Global).');
  if (!SCOPE_VALUE.test(scope)) {
    throw errUsage(`--scope "${scope}" is not a scope value. Use "global" or a scope such as x_1234_my_app.`);
  }

  const backend = options.backend === undefined ? 'update-set' : String(options.backend).trim();
  if (!PROJECT_BACKENDS.includes(backend)) {
    throw errUsage(`Unknown backend "${backend}". Supported: ${PROJECT_BACKENDS.join(', ')}.`);
  }

  let sysId = typeof options.sysId === 'string' ? options.sysId.trim() : '';
  if (scope === 'global') {
    // The Global record's own id is the literal string 'global'; there is no
    // application sys_id to carry, and writing one would claim another app.
    if (sysId) throw errUsage('Global has no application sys_id: omit --sys-id when --scope is global.');
  } else {
    if (!sysId) {
      throw errUsage(`--scope ${scope} needs the application sys_id: pass --sys-id, `
        + 'or read an application you already have with jsn app pull.');
    }
    if (!SYS_ID.test(sysId)) throw errUsage('--sys-id must be 32 lowercase hexadecimal characters.');
  }

  const version = options.version === undefined ? DEFAULT_APP_VERSION : String(options.version).trim();
  if (!VERSION_VALUE.test(version)) {
    throw errUsage(`--version "${version}" is not a version: letters, digits, dots, underscores, plus and hyphen only.`);
  }

  const description = typeof options.description === 'string' ? options.description.trim() : '';
  if (/[\r\n]/.test(description)) throw errUsage('--description must be a single line.');

  const appYaml = path.join(root, 'app.yaml');
  if (fs.existsSync(appYaml)) {
    throw new AppError('project_exists',
      `${appYaml} already exists, so this is already an app project.`,
      'Edit it, or choose another --dir. Nothing was written.');
  }

  const text = appYamlText({ name, scope, sysId, version, backend, description });
  const created = [];
  try {
    for (const directory of ['records', 'code']) {
      const target = path.join(root, directory);
      if (!fs.existsSync(target)) {
        fs.mkdirSync(target, { recursive: true });
        created.push(directory);
      }
    }
    // `wx` keeps the existence check above honest: a project that appeared
    // between the check and the open is refused instead of replaced. The file
    // joins `created` the moment the descriptor exists, so a failed write is
    // cleaned up instead of being left as a half-written manifest.
    const descriptor = fs.openSync(appYaml, 'wx');
    created.push('app.yaml');
    try {
      fs.writeFileSync(descriptor, text);
    } finally {
      fs.closeSync(descriptor);
    }
  } catch (error) {
    removeCreated(root, created, true);
    throw new AppError('write_error', `Cannot create the project in ${root}: ${error.message}`,
      'Nothing was left behind.');
  }

  // Validate what was just written with the same reader the build uses. A name
  // or scope XML cannot carry is reported here, with the directory cleaned up,
  // rather than at the first build.
  const { errors } = validateAppProject(root);
  if (errors.length) {
    removeCreated(root, created, true);
    throw errInvalidProject(errors);
  }

  return {
    root,
    appYaml,
    text,
    created,
    app: { name, scope, ...(sysId ? { sys_id: sysId } : {}), version, backend, description },
  };
}

/** Undo what this command created, and only that. */
function removeCreated(root, created, withYaml) {
  for (const entry of [...created].reverse()) {
    if (!withYaml && entry === 'app.yaml') continue;
    const target = path.join(root, entry);
    try {
      if (entry === 'app.yaml') fs.rmSync(target, { force: true });
      else fs.rmdirSync(target);
    } catch {
      // A directory that gained content is not this command's to remove.
    }
  }
}
