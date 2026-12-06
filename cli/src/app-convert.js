// `jsn app convert` — turn a Now SDK (Fluent) project into a jsn app project
// (issue #922).
//
// A Fluent project is TypeScript; its deployable form is the XML that
// `now-sdk build` writes under `dist/app/`. This command reads that build
// output and the project's `now.config.json`, and writes the same project
// layout `jsn app pull` writes, so `jsn app build` can take it from there and
// produce an update-set XML for `jsn updatesets import`.
//
// Nothing here talks to an instance and nothing executes the SDK: the build is
// the input, not a step this command runs. A project that has never been built
// gets a refusal naming the command that produces the XML, because guessing at
// Fluent source without a build is the fidelity problem the issue is about.
//
// Two things are deliberately not guessed:
//
//   * an element is lifted into `code/` only when its name is one the pull
//     lifts (`script`, `client_script`, …). No dictionary is read here, so an
//     unknown column stays a field rather than being mis-lifted.
//   * `sys_update_name` and `sys_scope` are dropped: both are rebuilt from the
//     record identity and the application, so carrying the SDK's copy would
//     give a deploy two sources for one value.

import fs from 'node:fs';
import path from 'node:path';
import { SaxesParser } from 'saxes';
import { AppError, errUsage } from './errors.js';
import { SCRIPT_ELEMENTS } from './app-pull.js';

export const CONFIG_FILE = 'now.config.json';
export const BUILD_DIR = path.join('dist', 'app');
export const SYS_APP = 'sys_app';

/** Fields the writers rebuild from identity and application, never from a file. */
export const REBUILT_FIELDS = Object.freeze(['sys_update_name', 'sys_scope']);

/** Tables a build emits that are never application records. */
export const NON_RECORD_TABLES = Object.freeze(['sys_update_xml', 'sys_remote_update_set']);

const SYS_ID = /^[a-f0-9]{32}$/;

/** The project's `now.config.json`: scope, scope sys_id and display name. */
export function readFluentConfig(dir) {
  const file = path.join(dir, CONFIG_FILE);
  if (!fs.existsSync(file)) {
    throw errUsage(`No ${CONFIG_FILE} in ${dir}: that file is what makes a directory a Now SDK project.`,
      'Point convert at the project root, or scaffold one with "now-sdk init".');
  }
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    throw new AppError('invalid_fluent_config',
      `${file} is not valid JSON: ${error.message}. Nothing was written.`,
      'Fix the file, then re-run convert.');
  }
  const scope = typeof parsed.scope === 'string' ? parsed.scope.trim() : '';
  if (!scope) {
    throw new AppError('invalid_fluent_config',
      `${file} names no scope, so a converted project would have no application to belong to. Nothing was written.`,
      'Add "scope" (the application scope, for example x_1234_my_app) to now.config.json.');
  }
  const scopeId = typeof parsed.scopeId === 'string' ? parsed.scopeId.trim().toLowerCase() : '';
  if (scopeId && !SYS_ID.test(scopeId)) {
    throw new AppError('invalid_fluent_config',
      `${file} has a scopeId that is not a 32-character sys_id: "${parsed.scopeId}". Nothing was written.`,
      'Use the application sys_id the instance holds, or omit scopeId.');
  }
  return {
    scope,
    scopeId,
    name: typeof parsed.name === 'string' ? parsed.name.trim() : '',
  };
}

/** Every XML file under the build output, in a stable order. */
export function listBuildXML(xmlDir) {
  const found = [];
  const walk = (dir) => {
    const entries = fs.readdirSync(dir, { withFileTypes: true })
      .sort((left, right) => left.name.localeCompare(right.name));
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile() && entry.name.toLowerCase().endsWith('.xml')) found.push(full);
    }
  };
  walk(xmlDir);
  return found;
}

/**
 * Rewrite the attributes of one start tag, leaving quoted values alone.
 *
 * `tag` includes its angle brackets. A name followed by `=` keeps its value
 * verbatim (quoted or unquoted); a name with no `=` is a bare attribute and
 * becomes `="true"`.
 */
function rewriteStartTag(tag) {
  const name = /^<([A-Za-z_][\w:.-]*)/.exec(tag);
  if (!name) return tag;
  let out = `<${name[1]}`;
  let i = 1 + name[1].length;
  while (i < tag.length) {
    const space = /^\s*/.exec(tag.slice(i))[0];
    out += space;
    i += space.length;
    if (i >= tag.length) break;
    if (tag[i] === '>') {
      out += '>';
      break;
    }
    if (tag[i] === '/' && tag[i + 1] === '>') {
      out += '/>';
      break;
    }
    const attribute = /^[A-Za-z_][\w:.-]*/.exec(tag.slice(i));
    if (!attribute) {
      // Not a shape this normalizer understands; keep the byte and move on.
      out += tag[i];
      i += 1;
      continue;
    }
    out += attribute[0];
    i += attribute[0].length;
    const equals = /^\s*=/.exec(tag.slice(i));
    if (!equals) {
      out += '="true"';
      continue;
    }
    out += equals[0];
    i += equals[0].length;
    // XML allows whitespace after `=` before the value; consume and keep it,
    // or the quoted value would be read as a run of bare attributes.
    const afterEquals = /^\s*/.exec(tag.slice(i))[0];
    out += afterEquals;
    i += afterEquals.length;
    const quote = tag[i];
    if (quote === '"' || quote === "'") {
      let end = i + 1;
      while (end < tag.length && tag[end] !== quote) end += 1;
      if (end >= tag.length) {
        out += tag.slice(i);
        break;
      }
      out += tag.slice(i, end + 1);
      i = end + 1;
      continue;
    }
    const value = /^[^\s>]*/.exec(tag.slice(i))[0];
    out += value;
    i += value.length;
  }
  return out;
}

/**
 * Make an SDK build file well-formed before parsing.
 *
 * `now-sdk build` writes the sys_app row as
 * `<sys_app action="INSERT_OR_UPDATE" apply_defaults>`: a bare attribute with
 * no value, which no XML parser accepts. The flag means "true", so that is what
 * it is given.
 *
 * Only real start tags are touched. CDATA sections, comments, processing
 * instructions and text are copied byte for byte, and inside a start tag only
 * a name with no `=` is rewritten, so a quoted value with spaces
 * (`display_value="My Probe App"`) keeps its label.
 */
export function normalizeBareAttributes(xml) {
  let out = '';
  let i = 0;
  while (i < xml.length) {
    const start = xml.indexOf('<', i);
    if (start === -1) {
      out += xml.slice(i);
      break;
    }
    out += xml.slice(i, start);
    if (xml.startsWith('<![CDATA[', start)) {
      const end = xml.indexOf(']]>', start + 9);
      if (end === -1) {
        out += xml.slice(start);
        break;
      }
      out += xml.slice(start, end + 3);
      i = end + 3;
      continue;
    }
    if (xml.startsWith('<!--', start)) {
      const end = xml.indexOf('-->', start + 4);
      if (end === -1) {
        out += xml.slice(start);
        break;
      }
      out += xml.slice(start, end + 3);
      i = end + 3;
      continue;
    }
    if (xml.startsWith('<?', start)) {
      const end = xml.indexOf('?>', start + 2);
      if (end === -1) {
        out += xml.slice(start);
        break;
      }
      out += xml.slice(start, end + 2);
      i = end + 2;
      continue;
    }
    if (xml.startsWith('<!', start)) {
      // A declaration (DOCTYPE and the like) is not a start tag.
      const end = xml.indexOf('>', start);
      if (end === -1) {
        out += xml.slice(start);
        break;
      }
      out += xml.slice(start, end + 1);
      i = end + 1;
      continue;
    }
    // A tag runs to the first `>` outside a quoted value.
    let end = start + 1;
    let quote = null;
    while (end < xml.length) {
      const char = xml[end];
      if (quote) {
        if (char === quote) quote = null;
      } else if (char === '"' || char === "'") {
        quote = char;
      } else if (char === '>') {
        break;
      }
      end += 1;
    }
    if (end >= xml.length) {
      out += xml.slice(start);
      break;
    }
    const tag = xml.slice(start, end + 1);
    out += tag[1] === '/' ? tag : rewriteStartTag(tag);
    i = end + 1;
  }
  return out;
}

/**
 * Parse one ServiceNow export file into flat records.
 *
 * The shape the SDK emits is `<record_update table="T"><T action="…">
 * <field>value</field>…</T></record_update>`, one record per file. A reference
 * arrives as `<sys_scope display_value="x_1234_app">a1b2…</sys_scope>`: the
 * text is the value and the attribute is only a label, so the attribute is not
 * read.
 *
 * A field that itself contains elements is not a value this format carries. It
 * is reported by name instead of being flattened to empty text, because empty
 * text would ship as "this column is blank" rather than "convert did not
 * understand this column".
 */
export function parseRecordXML(xml, file = '') {
  const parser = new SaxesParser();
  const records = [];
  const nested = new Set();
  let inRecordUpdate = false;
  let record = null;
  let depth = 0;
  let field = null;

  parser.on('opentag', (tag) => {
    if (record === null) {
      if (!inRecordUpdate && tag.name === 'record_update') inRecordUpdate = true;
      else if (inRecordUpdate) {
        record = { table: tag.name, values: new Map() };
        depth = 0;
      }
      return;
    }
    if (depth === 0) {
      field = { name: tag.name, text: '', nested: false };
      depth = 1;
      return;
    }
    // A field with elements inside it: remembered, never read as text.
    if (field) field.nested = true;
    depth += 1;
  });

  parser.on('text', (text) => {
    if (field) field.text += text;
  });

  parser.on('cdata', (text) => {
    if (field) field.text += text;
  });

  parser.on('closetag', (tag) => {
    if (record === null) {
      if (tag.name === 'record_update') inRecordUpdate = false;
      return;
    }
    if (depth === 1 && field && tag.name === field.name) {
      if (field.nested) nested.add(field.name);
      else record.values.set(field.name, field.text);
      field = null;
      depth = 0;
      return;
    }
    if (depth > 1) {
      depth -= 1;
      return;
    }
    records.push({
      table: record.table,
      sys_id: (record.values.get('sys_id') ?? '').trim(),
      values: record.values,
    });
    record = null;
    inRecordUpdate = false;
  });

  parser.on('error', (error) => {
    throw new AppError('invalid_build_xml',
      `${file || 'the build output'} is not readable XML: ${error.message}. Nothing was written.`,
      'Re-run "now-sdk build" so the build output is complete, then convert again.');
  });

  parser.write(normalizeBareAttributes(xml)).close();
  return { records, nested: [...nested].sort() };
}

/** One record's readable name, for the file name the project will use. */
function recordName(table, values, sysId) {
  for (const key of ['name', 'short_description', 'title', 'id', 'label', 'update_name', 'sys_name']) {
    const value = values.get(key);
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return `${table}_${sysId.slice(0, 8)}`;
}

/**
 * The model `planProjectFiles` consumes, built from parsed build records.
 *
 * `app` comes from the built `sys_app` row when the build has one, because that
 * row is what the instance will hold; `now.config.json` supplies the identity
 * when a project builds only metadata.
 */
export function modelFromBuild(records, config, { file = '' } = {}) {
  const sysApp = records.find(record => record.table === SYS_APP);
  const app = sysApp
    ? {
      name: (sysApp.values.get('name') || config.name || '').trim(),
      scope: (sysApp.values.get('scope') || config.scope).trim(),
      sys_id: sysApp.sys_id || config.scopeId || 'global',
      version: (sysApp.values.get('version') || '').trim(),
      description: (sysApp.values.get('short_description') || '').trim(),
    }
    : {
      name: config.name || config.scope,
      scope: config.scope,
      sys_id: config.scopeId || 'global',
      version: '',
      description: '',
    };
  if (!app.name) {
    throw new AppError('unnamed_application',
      `${file || 'the build output'} names no application: the sys_app row has no name and `
      + 'now.config.json has none either. Nothing was written.',
      'Add a "name" to now.config.json, or build the project so it emits its sys_app row.');
  }

  const converted = [];
  const skipped = [];
  const seen = new Map();
  let nestedFields = [];

  for (const record of records) {
    if (record.table === SYS_APP) continue;
    if (NON_RECORD_TABLES.includes(record.table)) {
      skipped.push({ table: record.table, sys_id: record.sys_id, reason: 'not an application record' });
      continue;
    }
    if (!SYS_ID.test(record.sys_id)) {
      throw new AppError('missing_record_identity',
        `A ${record.table} record in the build output has no sys_id ("${record.sys_id}"): `
        + 'without one the converted record could not be linked back to an update. Nothing was written.',
        'Re-run "now-sdk build"; a record without an identity is a broken build, not a project to convert.');
    }
    const identity = `${record.table}/${record.sys_id}`;
    if (seen.has(identity)) {
      throw new AppError('duplicate_record',
        `${identity} appears twice in the build output (${seen.get(identity)} and ${file || 'another file'}), `
        + 'so one copy would silently replace the other. Nothing was written.',
        'Remove the duplicate file from dist/app, or re-run "now-sdk build" from a clean dist.');
    }
    seen.set(identity, file);

    const fields = {};
    const code = {};
    for (const [element, value] of record.values) {
      if (element === 'sys_id') continue;
      if (REBUILT_FIELDS.includes(element)) continue;
      if (typeof value !== 'string' || value === '') continue;
      if (SCRIPT_ELEMENTS.includes(element)) code[element] = value;
      else fields[element] = value;
    }
    converted.push({
      sys_id: record.sys_id,
      table: record.table,
      fields,
      code,
      name: recordName(record.table, record.values, record.sys_id),
    });
  }

  return { app, records: converted, skipped, nestedFields };
}

/**
 * Read a Fluent project's build output and return the plan for a jsn project.
 * Nothing is written: the caller applies the plan.
 */
export function planFluentConversion({ dir, xmlDir, backend = 'update-set' }) {
  const root = path.resolve(dir);
  if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) {
    throw errUsage(`${root} is not a directory: convert reads a Now SDK project, not a file.`);
  }
  const config = readFluentConfig(root);
  const buildRoot = path.resolve(xmlDir ?? path.join(root, BUILD_DIR));
  if (!fs.existsSync(buildRoot) || !fs.statSync(buildRoot).isDirectory()) {
    throw new AppError('no_build_output',
      `No build output at ${buildRoot}, so there is nothing to convert. Nothing was written.`,
      `Run "now-sdk build" in ${root} first (it writes ${BUILD_DIR}), or pass --xml-dir `
      + 'to point at the directory that holds the exported XML.');
  }
  const files = listBuildXML(buildRoot);
  if (!files.length) {
    throw new AppError('no_build_output',
      `${buildRoot} holds no XML, so there is nothing to convert. Nothing was written.`,
      `Run "now-sdk build" in ${root} first, or pass --xml-dir with the exported XML.`);
  }

  const records = [];
  const nested = [];
  for (const file of files) {
    const parsed = parseRecordXML(fs.readFileSync(file, 'utf8'), path.relative(root, file));
    records.push(...parsed.records.map(record => ({ ...record, file })));
    for (const element of parsed.nested) nested.push({ file: path.relative(root, file), element });
  }
  if (nested.length) {
    const listed = nested.slice(0, 5)
      .map(entry => `  - ${entry.file}: <${entry.element}> holds elements, not a value`)
      .join('\n');
    const more = nested.length > 5 ? `\n  ... and ${nested.length - 5} more` : '';
    throw new AppError('unsupported_field_shape',
      `${nested.length} field(s) in the build output nest elements, which this format does not carry:\n`
      + `${listed}${more}\nA field dropped here would deploy as blank. Nothing was written.`,
      'Export the record as a flat XML record, or open an issue with the field name and its table.');
  }

  const model = modelFromBuild(records, config, { file: path.relative(root, files[0]) });
  return { app: model.app, records: model.records, skipped: model.skipped, buildRoot, backend };
}
