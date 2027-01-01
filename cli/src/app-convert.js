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
//   * an element is lifted into a file of its own only when its table and name
//     are ones the pull lifts (`script`, `sys_module.content`, …). No dictionary
//     is read here, so an unknown column stays a field rather than being
//     mis-lifted.
//   * `sys_update_name` and `sys_scope` are dropped: both are rebuilt from the
//     record identity and the application, so carrying the SDK's copy would
//     give a deploy two sources for one value.
//
// One value is filled in: a column the build leaves without a max_length gets
// the SDK's length for its type (see SDK_DEFAULT_MAX_LENGTH).
//
// One kind of record is written that the build has no row for: a database index.
// The SDK declares it only in dist/app/dictionary, whose files no update set or
// jsn package carries, so each becomes the sys_index record that makes it.
//
// The build's sys_app row is kept as a record, exactly as built (its own
// sys_scope and sys_update_name included). It is how the app's version reaches
// the target, and a committed sys_app update replaces the whole row, so a row
// rebuilt from app.js alone would blank the rest of it. A row with no version
// is left out: it would blank the installed app's version.

import fs from 'node:fs';
import path from 'node:path';
import { SaxesParser } from 'saxes';
import { AppError, errUsage } from './errors.js';
import { isScriptColumn } from './app-pull.js';
import { cleanupKey, cleanupScopeProblem, parseCleanupQuery } from './app-cleanup.js';
import { carriedReferenceName } from './app-named-reference.js';
import { derivedSysId } from './app-build-update-set.js';

export const CONFIG_FILE = 'now.config.json';
export const BUILD_DIR = path.join('dist', 'app');
export const SYS_APP = 'sys_app';

/** Fields the writers rebuild from identity and application, never from a file. */
export const REBUILT_FIELDS = Object.freeze(['sys_update_name', 'sys_scope']);

/** Tables a build emits that are never application records. */
export const NON_RECORD_TABLES = Object.freeze(['sys_update_xml', 'sys_remote_update_set']);

const SYS_ID = /^[a-f0-9]{32}$/;

/**
 * The length the SDK gives a column whose source names no maxLength, by type.
 *
 * `now-sdk build` writes such a column with an empty `<max_length/>`, and its
 * install lets the instance fill in the length. A retrieved update set has no
 * such step: preview reads the missing length as -1 and stops on every column
 * the instance already holds ("Length change not allowed. Invalid new length
 * (-1)"). This is the SDK's own table (`getDefaultMaxLength` in
 * @servicenow/sdk-build-plugins, which its flow plugin uses for the same gap);
 * any other type gets 40.
 */
export const SDK_DEFAULT_MAX_LENGTH = Object.freeze({
  conditions: 4000, glide_list: 4000, json: 4000, name_values: 4000, multi_two_lines: 4000, slushbucket: 4000,
  template_value: 65000, script: 8000, html: 65536, decimal: 20, float: 15, glide_duration: 20, glide_time: 8,
  domain_id: 32, document_id: 32, reference: 32, GUID: 32, table_name: 80, field_name: 80,
  string_full_utf8: 255, domain_path: 255, user_roles: 255, password2: 255, email: 255,
  url: 1024, records: 1024, field_list: 1024, approval_rules: 1024,
});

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
 * A record is any element that carries an `action` attribute (`INSERT_OR_UPDATE`,
 * `DELETE`, …). They appear in three shapes, and all three convert:
 *
 * - one record per file, the shape the SDK writes for a plain record;
 * - several records side by side under one `<record_update>` (an ATF test's
 *   variable values all live in one file);
 * - a record nested inside another, which is how the SDK writes a form section
 *   with its elements, or a Flow action with its steps.
 *
 * An element that holds nested records and no column of its own is a wrapper,
 * not a record, whether or not it carries an `action`: a form section's carries
 * none, and a choice list's (`<sys_choice_set action=… field=… table=…>`) does.
 * Its identity is only attributes, and nothing in it is a column. It is
 * structure, and structure does not convert.
 *
 * Each record keeps its `action`: `DELETE` is a row the source no longer has,
 * and `delete_multiple` is an instruction (clear the rows its `query` matches),
 * not a record. The instruction becomes a scoped cleanup (app-cleanup.js), not
 * a skipped line: a removal the source asked for cannot be dropped silently.
 *
 * A reference arrives as `<sys_scope display_value="x_1234_app">a1b2…</sys_scope>`:
 * the text is the value and `display_value` is only a label, so it is not read.
 * A `name` attribute is kept beside the value: it is what the platform resolves
 * when the id is not a row this build ships (app-named-reference.js).
 *
 * A field that itself contains elements — and no `action` anywhere inside — is
 * not a value this format carries. It is reported by name instead of being
 * flattened to empty text, because empty text would ship as "this column is
 * blank" rather than "convert did not understand this column".
 */
export function parseRecordXML(xml, file = '') {
  const parser = new SaxesParser();
  const records = [];
  const nested = new Set();
  // Records nest, so the open ones are a stack: the innermost one receives the
  // text, and closing it returns to its parent rather than ending the file.
  const stack = [];
  let inRecordUpdate = false;
  let depth = 0;
  // A dictionary file is no record: <database> holds the table's element, which
  // holds its columns and its indexes.
  const indexes = [];
  let table = '';
  let index = null;
  // The platform indexes a reference column itself, and a unique column uniquely.
  let made = new Set();

  const isRecordElement = tag => Boolean(tag.attributes && Object.hasOwn(tag.attributes, 'action'));

  const openRecord = tag => {
    stack.push({
      table: tag.name, values: new Map(), names: new Map(), depth, field: null, action: tag.attributes?.action,
      query: tag.attributes?.query, children: false,
    });
  };

  const closeField = (frame) => {
    if (frame.field.nested) nested.add(frame.field.name);
    else frame.values.set(frame.field.name, frame.field.text);
    frame.field = null;
  };

  parser.on('opentag', (tag) => {
    depth += 1;
    if (!inRecordUpdate) {
      if (tag.name === 'record_update') inRecordUpdate = true;
      else if (tag.name === 'index') {
        indexes.push(index = {
          table, name: tag.attributes.name ?? '', unique: tag.attributes.unique === 'true',
          uniqueRaw: tag.attributes.unique, columns: [], made,
        });
      } else if (tag.name === 'element' && index) index.columns.push(tag.attributes.name);
      else if (tag.name === 'element' && tag.attributes.type === 'collection') { table = tag.attributes.name; made = new Set(); }
      else if (tag.name === 'element') {
        if (tag.attributes.type === 'reference') made.add(`${tag.attributes.name} false`);
        if (tag.attributes.unique === 'true') made.add(`${tag.attributes.name} true`);
      }
      return;
    }
    if (tag.name === 'record_update') return;
    const frame = stack[stack.length - 1];
    if (!frame) {
      openRecord(tag);
      return;
    }
    if (frame.field === null && depth === frame.depth + 1) {
      if (isRecordElement(tag)) {
        frame.children = true;
        openRecord(tag);
        return;
      }
      frame.field = { name: tag.name, text: '', nested: false, depth };
      if (tag.attributes?.name) frame.names.set(tag.name, tag.attributes.name);
      return;
    }
    if (frame.field) frame.field.nested = true;
  });

  parser.on('text', (text) => {
    const frame = stack[stack.length - 1];
    if (frame?.field) frame.field.text += text;
  });

  parser.on('cdata', (text) => {
    const frame = stack[stack.length - 1];
    if (frame?.field) frame.field.text += text;
  });

  parser.on('closetag', (tag) => {
    const frame = stack[stack.length - 1];
    if (frame && frame.field && depth === frame.field.depth) {
      closeField(frame);
      depth -= 1;
      return;
    }
    if (frame && depth === frame.depth) {
      if (frame.field) closeField(frame);
      stack.pop();
      // A wrapper is not a record: nothing in it is a column, and the records it
      // held have already been pushed.
      if (!(frame.children && frame.values.size === 0)) {
        records.push({
          table: frame.table,
          sys_id: (frame.values.get('sys_id') ?? '').trim(),
          values: frame.values,
          names: frame.names,
          action: frame.action,
          ...(frame.action === 'delete_multiple' ? { query: frame.query ?? '' } : {}),
        });
      }
      depth -= 1;
      return;
    }
    depth -= 1;
    if (!inRecordUpdate && tag.name === 'index') index = null;
    if (!stack.length && tag.name === 'record_update') inRecordUpdate = false;
  });

  parser.on('error', (error) => {
    throw new AppError('invalid_build_xml',
      `${file || 'the build output'} is not readable XML: ${error.message}. Nothing was written.`,
      'Re-run "now-sdk build" so the build output is complete, then convert again.');
  });

  parser.write(normalizeBareAttributes(xml)).close();
  validateIndexes(indexes, file);
  return { records, nested: [...nested].sort(), indexes };
}

const INDEX_TABLE = /^[a-z][a-z0-9_]*$/;
const INDEX_COLUMN = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * Refuse an index declaration that cannot become a usable sys_index record.
 *
 * An empty column list would ship an empty index_col_name, which the platform
 * fails the whole install on; an unknown unique value would silently turn a
 * unique key into a plain one; commas and duplicate columns cannot name one
 * ordered column list.
 */
function validateIndexes(indexes, file) {
  const where = file || 'the build output';
  for (const { table, name, uniqueRaw, columns } of indexes) {
    const label = `index "${name || '(unnamed)'}"${table ? ` on ${table}` : ''}`;
    if (!table || !INDEX_TABLE.test(table)) {
      throw new AppError('invalid_build_xml',
        `${where}: ${label} has no valid table name ("${table}"). Nothing was written.`,
        'Re-run "now-sdk build" so the dictionary declares the table before its indexes.');
    }
    if (uniqueRaw !== undefined && uniqueRaw !== 'true' && uniqueRaw !== 'false') {
      throw new AppError('invalid_build_xml',
        `${where}: ${label} has an unsupported unique value "${uniqueRaw}" (expected "true" or "false"). Nothing was written.`,
        'Re-run "now-sdk build" so the index declaration carries a boolean unique flag.');
    }
    if (!columns.length) {
      throw new AppError('invalid_build_xml',
        `${where}: ${label} declares no columns, so the platform would fail the whole install. Nothing was written.`,
        'Give the index at least one column in the SDK table definition, then rebuild.');
    }
    const seen = new Set();
    for (const column of columns) {
      if (typeof column !== 'string' || !INDEX_COLUMN.test(column)) {
        throw new AppError('invalid_build_xml',
          `${where}: ${label} has an invalid column name "${column ?? ''}". Nothing was written.`,
          'Use a single ServiceNow column name (letters, digits and "_") for each index element, then rebuild.');
      }
      if (seen.has(column)) {
        throw new AppError('invalid_build_xml',
          `${where}: ${label} lists column "${column}" twice. Nothing was written.`,
          'List each index column once, in the order the index should use, then rebuild.');
      }
      seen.add(column);
    }
  }
}

/**
 * The sys_index records that make the indexes the build's dictionary files declare.
 *
 * `index_col_name` holds sys_dictionary ids on an instance. The build has none
 * for a column a parent table owns, and the platform fills the field in from
 * `col_name_string` whatever it holds, but fails the whole install when it is
 * empty; so it carries the column names. `table` is a name too: a table the
 * target already has keeps the sys_id it has there.
 *
 * `made` marks an index the platform makes with the column. It never writes a
 * record sent for one, so a deploy would report the record missing.
 */
function indexRecords(indexes, { scope }) {
  return indexes.map(({ table, unique, columns, made }) => {
    const names = columns.join(',');
    return {
      made: made.has(`${names} ${unique}`),
      table: 'sys_index',
      sys_id: derivedSysId('jsn-app-index', scope, table, names),
      values: new Map([
        ['logical_table_name', table],
        ['table', table],
        ['col_name_string', names],
        ['index_col_name', names],
        ['unique_index', String(unique)],
      ]),
      action: 'INSERT_OR_UPDATE',
    };
  });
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
export function modelFromBuild(records, config, { file = '', schema = null } = {}) {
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
  const namedReferences = [];
  const tombstones = [];
  const cleanupInstructions = [];
  const skipped = [];
  const seen = new Map();
  let nestedFields = [];
  const droppedMap = new Map();
  const recordDropped = (table, field) => {
    const key = `${table}.${field}`;
    const existing = droppedMap.get(key) ?? { table, field, count: 0 };
    existing.count += 1;
    droppedMap.set(key, existing);
  };

  for (const record of records) {
    if (record.table === SYS_APP && !(record.values.get('version') ?? '').trim()) continue;
    if (record.action === 'delete_multiple') {
      cleanupInstructions.push({ table: record.table, query: String(record.query ?? '').trim() });
      continue;
    }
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
    // A row removed from source: the build carries only its identity, so as a live
    // record it would ship an insert of a blank row. It is the project's deletion.
    if (record.action === 'DELETE') {
      tombstones.push({ table: record.table, sys_id: record.sys_id });
      continue;
    }

    const fields = {};
    const code = {};
    const knownNonCols = SDK_NON_COLUMN_FIELDS[record.table];
    for (const [element, value] of record.values) {
      if (element === 'sys_id') continue;
      if (REBUILT_FIELDS.includes(element) && record.table !== SYS_APP) continue;
      if (typeof value !== 'string') continue;
      if (knownNonCols?.has(element) || (schema && !isKnownColumn(schema, record.table, element))) {
        if (value !== '') recordDropped(record.table, element);
        continue;
      }
      // Blank in the build is a value: a column left out takes the platform's default.
      if (value === '') { fields[element] = ''; continue; }
      if (isScriptColumn(record.table, element, record.values.get('variable'))) code[element] = value;
      else fields[element] = value;
    }
    // A column, not the table's own row, that the build left without a length.
    if (record.table === 'sys_dictionary' && fields.element && fields.internal_type !== 'collection' && !fields.max_length) {
      fields.max_length = String(Object.hasOwn(SDK_DEFAULT_MAX_LENGTH, fields.internal_type)
        ? SDK_DEFAULT_MAX_LENGTH[fields.internal_type]
        : 40);
    }
    const fileParts = String(record.file || '').split(/[/\\]+/);
    const install = fileParts.includes('unload.demo')
      ? 'demo'
      : fileParts.includes('unload')
        ? 'new_only'
        : undefined;
    converted.push({
      sys_id: record.sys_id,
      table: record.table,
      ...(install ? { install } : {}),
      fields,
      code,
      name: recordName(record.table, record.values, record.sys_id),
    });
    if (record.names?.size) namedReferences.push({ record: converted.at(-1), names: record.names });
  }

  // A parent table or role the build does not ship: its id is the SDK's own and
  // names no row on any instance, so the project keeps the name instead.
  const shipped = new Set(converted.map(record => record.sys_id));
  for (const { record, names } of namedReferences) {
    for (const [field, name] of names) {
      const id = String(record.fields[field] ?? '').trim();
      const carried = carriedReferenceName(record.table, field, name);
      if (SYS_ID.test(id) && !shipped.has(id) && carried) record.fields[field] = carried;
    }
  }

  const dropped_non_columns = [...droppedMap.values()].sort((a, b) => (
    a.table.localeCompare(b.table) || a.field.localeCompare(b.field)
  ));

  // A cleanup is only safe with an anchor from the converted project, and the
  // instruction itself must be equality-only and name the field by which its
  // rows reference that anchor. The SDK writes these as
  // `document_key=<parent sys_id>`; a query that names no converted parent this
  // way cannot be carried without guessing, so conversion fails instead of
  // shipping a lossy project.
  const cleanups = new Map();
  for (const instruction of cleanupInstructions) {
    const parsed = parseCleanupQuery(instruction.query);
    if (!parsed.ok) {
      throw new AppError('unsupported_cleanup',
        `A ${instruction.table} delete_multiple instruction has an unsafe or malformed query `
        + `"${instruction.query || '(empty)'}": ${parsed.reason}. Nothing was written.`,
        'Re-run "now-sdk build", or fix the instruction so its query is plain field=value equality scoped to its parent record.');
    }
    const candidates = [];
    // A record the build deletes can own a cleanup too: the SDK clears a deleted
    // step's inputs in the same file.
    for (const record of [...converted, ...tombstones]) {
      if (record.table === instruction.table) continue;
      if (cleanupScopeProblem(record, instruction.table, parsed.terms)) continue;
      candidates.push(record);
    }
    if (candidates.length === 0) {
      throw new AppError('unsupported_cleanup',
        `A ${instruction.table} delete_multiple instruction with query "${instruction.query}" `
        + 'names no record this build converts, so there is no safe anchor for its cleanup. Nothing was written.',
        'Rebuild so the instruction is scoped to a parent record the build emits, or open an issue with the table and query.');
    }
    if (candidates.length > 1) {
      throw new AppError('ambiguous_cleanup',
        `A ${instruction.table} delete_multiple instruction with query "${instruction.query}" `
        + `could belong to ${candidates.map(record => `${record.table}/${record.sys_id}`).join(', ')}. Nothing was written.`,
        'Rebuild so each cleanup names exactly one parent record; jsn will not guess which rows to remove.');
    }
    const anchor = candidates[0];
    const cleanup = {
      table: instruction.table,
      query: instruction.query,
      anchor_table: anchor.table,
      anchor_sys_id: anchor.sys_id,
    };
    cleanups.set(cleanupKey(cleanup.table, cleanup.query), cleanup);
  }
  return {
    app, records: converted, tombstones, cleanups: [...cleanups.values()],
    skipped, nestedFields, dropped_non_columns,
  };
}

// Fields that `now-sdk build` writes into its XML that are not real columns on
// the target table (ignored by ServiceNow's installer, but rejected by
// `jsn app deploy`'s strict dictionary check; #1082).
export const SDK_NON_COLUMN_FIELDS = Object.freeze({
  sc_cat_item: Object.freeze(new Set(['view'])),
  sys_choice: Object.freeze(new Set(['inactive_on_update'])),
  sys_hub_action_instance_v2: Object.freeze(new Set(['active'])),
  sys_hub_step_instance: Object.freeze(new Set(['active'])),
  sys_hub_trigger_instance_v2: Object.freeze(new Set(['category'])),
  sys_transform_map: Object.freeze(new Set(['coalesce'])),
});

function isKnownColumn(schema, table, element) {
  const cols = schema?.tables?.[table];
  if (!cols) return true;
  if (Array.isArray(cols)) return cols.length === 0 || cols.includes(element);
  const keys = Object.keys(cols);
  return keys.length === 0 || Object.hasOwn(cols, element);
}

/**
 * Read a Fluent project's build output and return the plan for a jsn project.
 * Nothing is written: the caller applies the plan.
 */
export function planFluentConversion({ dir, xmlDir, backend = 'update-set', schema = null }) {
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
  const indexes = [];
  const declaredIndexes = new Map();
  for (const file of files) {
    const relative = path.relative(root, file);
    const parsed = parseRecordXML(fs.readFileSync(file, 'utf8'), relative);
    records.push(...parsed.records.map(record => ({ ...record, file })));
    for (const element of parsed.nested) nested.push({ file: relative, element });
    for (const index of parsed.indexes) {
      const columns = index.columns.join(',');
      const key = `${index.table}\u0000${columns}`;
      if (declaredIndexes.has(key)) {
        const first = declaredIndexes.get(key);
        throw new AppError('duplicate_record',
          `${relative}: two index declarations for ${index.table} on (${columns}): `
          + `"${first.name || '(unnamed)'}" in ${first.file} and "${index.name || '(unnamed)'}" in ${relative}. `
          + 'sys_index has no name column, so both would be one record. Nothing was written.',
          'Remove the duplicate index declaration from the SDK table definition, then rebuild.');
      }
      declaredIndexes.set(key, { file: relative, name: index.name });
      indexes.push(index);
    }
  }
  const { true: made = [], false: declared = [] } = Object.groupBy(indexRecords(indexes, config), record => record.made);
  records.push(...declared);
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

  const model = modelFromBuild(records, config, { file: path.relative(root, files[0]), schema });
  return {
    app: model.app,
    records: model.records,
    tombstones: model.tombstones,
    cleanups: model.cleanups,
    skipped: [...model.skipped, ...made.map(({ table, sys_id, values }) => ({
      table, sys_id, name: `${values.get('logical_table_name')}.${values.get('col_name_string')}`, reason: 'an index the platform makes itself',
    }))],
    dropped_non_columns: model.dropped_non_columns,
    buildRoot,
    backend,
  };
}
