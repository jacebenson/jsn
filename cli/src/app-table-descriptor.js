// Table bootstrap descriptors for the package backend (issue #1349).
//
// A complete authored table with an explicit access policy can ship the
// `/dictionary/<table>.xml` bootstrap document the platform reads on install.
// The platform treats `db_object_id` as the sys_id of the `sys_db_object` row it
// creates, so a descriptor we write pins that attribute to the authored record.
//
// The input is a validated jsn project, not Fluent source. Automatic descriptor
// eligibility is deliberately narrow (reviewed policy):
//
//   * exactly one `sys_db_object` record with a valid table name;
//   * its own `sys_dictionary` collection row (element empty, collection);
//   * all four of read_access, create_access, update_access, delete_access
//     explicitly authored as true/false. A table whose access policy is omitted
//     (or not a recognized true/false) keeps the previous update-document path:
//     the live package bootstrap path applies omitted policies more broadly, so
//     no descriptor is guessed for it;
//   * the table name is bound to the app's scope (`<scope>_...`, or `u_...` in
//     Global); offline builds refuse a descriptor for an app-unowned name;
//   * `super_class` names a packaged table, names a table directly, or is an
//     external valid sys_id. A valid external sys_id is not an error: the table
//     keeps the update path and gets no descriptor. A malformed parent value is
//     an error;
//   * columns have valid names and a non-empty internal_type and unique
//     dictionary elements; logical duplicate choices are refused.
//
// Descriptor semantics follow SDK 4.15.0 table-plugin.js for the attributes it
// emits, without fabricating absent fields: omitted roles/attributes/caller
// access are left absent, explicit max_length values are copied exactly (no
// value-based heuristic), input column/choice record order is preserved, and a
// missing choice language stays missing. Unsupported parity cases are honest
// fallbacks, not claimed SDK parity.
//
// Database indexes continue to travel as `sys_index` records in their own
// update documents (#1388/#1383). Descriptors do not duplicate them: the
// normalized sys_index record has no index name, and duplicating a named index
// declaration would create competing index definitions on install. This module
// makes no claim of byte or full-descriptor parity with SDK artifacts.

import { TABLE_NAME } from './app-project.js';
import { projectRecords } from './app-install-unit.js';
import { escapeXmlAttribute } from './app-build-update-set.js';

export const DICTIONARY_DIR = 'dictionary';

/** `dictionary/<table>.xml` - the inventory path, no leading slash. */
export function dictionaryXmlPath(table) {
  return `${DICTIONARY_DIR}/${table}.xml`;
}

const SYS_ID = /^[a-f0-9]{32}$/i;
// SDK table-plugin columnNameRegex.
const COLUMN_NAME = /^[a-z_][a-z0-9_]*$/;
const ACCESS_FIELDS = ['read_access', 'create_access', 'update_access', 'delete_access'];

function recordLabel(record) {
  if (record.file) return record.child ? `${record.file} (child ${record.table}/${record.sys_id})` : record.file;
  return `${record.table}/${record.sys_id}`;
}

function fieldValue(fields, name) {
  if (!fields || !Object.prototype.hasOwnProperty.call(fields, name)) return undefined;
  const value = fields[name];
  if (value === undefined || value === null) return undefined;
  return String(value);
}

function nonEmpty(fields, name) {
  const value = fieldValue(fields, name);
  return value === undefined || value === '' ? undefined : value;
}

function docValue(record, name) {
  return nonEmpty(record?.fields, name);
}

function columnDocValue(doc, columnFields, name) {
  return docValue(doc, name) ?? nonEmpty(columnFields, name);
}

/** Canonical true/false when the record explicitly carries all four flags. */
function explicitAccessPolicy(fields) {
  const policy = {};
  for (const name of ACCESS_FIELDS) {
    if (!fields || !Object.prototype.hasOwnProperty.call(fields, name)) return null;
    const value = fields[name];
    if (typeof value === 'boolean') policy[name] = value ? 'true' : 'false';
    else if (value === 'true' || value === 'false') policy[name] = value;
    else return null;
  }
  return policy;
}

function appOwnedTableName(app, table) {
  const scope = String(app?.scope ?? '').trim();
  if (!scope) return false;
  const prefix = scope === 'global' ? 'u_' : `${scope}_`;
  return TABLE_NAME.test(table) && table.startsWith(prefix);
}

/**
 * SDK 4.15.0 label-utils `generatePlural`, used only to decide whether a table
 * documentation row's plural is the generated default and should be omitted
 * from the bootstrap descriptor.
 */
function generatePlural(label) {
  const equalsLabel = ['s', 'ed', 'by', 'Active', ')', ' to', ' with', ' for', ' in', ' out', ' use', 'Data', ' data'];
  const yToIes = ['ry', 'ty', 'dy', 'cy', 'fy', 'ly', 'ny'];
  const addEs = ['x', 'ch', 'sh', 'z'];
  for (const suffix of equalsLabel) if (label.endsWith(suffix)) return label;
  for (const suffix of yToIes) if (label.endsWith(suffix)) return `${label.substring(0, label.lastIndexOf('y'))}ies`;
  for (const suffix of addEs) if (label.endsWith(suffix)) return `${label}es`;
  return `${label}s`;
}

function arrayAttribute(fields) {
  const denormalized = fieldValue(fields, 'array_denormalized');
  if (denormalized !== undefined && denormalized.toLowerCase() === 'true') return 'denormalized';
  return nonEmpty(fields, 'array');
}

function referenceFloatsAttribute(fields, type) {
  const value = nonEmpty(fields, 'reference_floats');
  if (value === 'true') return value;
  return type === 'reference' && value !== undefined ? value : undefined;
}

function useReferenceQualifierAttribute(fields) {
  const value = nonEmpty(fields, 'use_reference_qualifier');
  return value === undefined || value === 'simple' ? undefined : value;
}

function virtualTypeAttribute(fields) {
  const value = nonEmpty(fields, 'virtual_type');
  return value === undefined || value === 'script' ? undefined : value;
}

function choiceValueAttribute(fields) {
  return nonEmpty(fields, 'choice') ?? '0';
}

// SDK table-plugin emits use_dependent_field only when dependent_on_field names
// a field; a sys_dictionary row carries its default false even when it does not.
function useDependentFieldAttribute(fields) {
  if (!nonEmpty(fields, 'dependent_on_field')) return undefined;
  return nonEmpty(fields, 'use_dependent_field') ?? 'true';
}

// Only synthesize the SDK convention `0` when the record carries the field as a
// present blank; an absent caller_access stays absent.
function callerAccessAttribute(fields) {
  const value = fieldValue(fields, 'caller_access');
  if (value === undefined) return undefined;
  return value === '' ? '0' : value;
}

function tableAttributes(object, collection, { policy, extendsName, displayColumn, tableDoc }) {
  const fields = object.fields ?? {};
  const collectionFields = collection.fields ?? {};
  const label = nonEmpty(fields, 'label');
  const docPlural = docValue(tableDoc, 'plural');
  const plural = docPlural && label && docPlural !== generatePlural(label) ? docPlural : undefined;
  return [
    ['name', String(fields.name ?? '')],
    ['type', 'collection'],
    ['db_object_id', object.sys_id],
    ['label', label],
    ['extends', extendsName],
    ['is_extendable', nonEmpty(fields, 'is_extendable')],
    ['extension_ignore', nonEmpty(fields, 'extension_ignore')],
    ['text_index', nonEmpty(collectionFields, 'text_index')],
    ['read_only', nonEmpty(collectionFields, 'read_only')],
    ['audit', nonEmpty(collectionFields, 'audit')],
    ['display', displayColumn],
    ['access', nonEmpty(fields, 'access')],
    ['caller_access', callerAccessAttribute(fields)],
    ['base_policy', nonEmpty(fields, 'base_policy')],
    ['ws_access', nonEmpty(fields, 'ws_access')],
    ['read_access', policy.read_access],
    ['alter_access', nonEmpty(fields, 'alter_access')],
    ['create_access', policy.create_access],
    ['update_access', policy.update_access],
    ['delete_access', policy.delete_access],
    ['actions_access', nonEmpty(fields, 'actions_access')],
    ['client_scripts_access', nonEmpty(fields, 'client_scripts_access')],
    ['configuration_access', nonEmpty(fields, 'configuration_access')],
    ['scriptable_table', nonEmpty(fields, 'scriptable_table')],
    ['sizeclass', nonEmpty(collectionFields, 'sizeclass')],
    ['attributes', fieldValue(collectionFields, 'attributes')],
    ['plural', plural],
    ['hint', docValue(tableDoc, 'hint')],
    ['help', docValue(tableDoc, 'help')],
    ['url', docValue(tableDoc, 'url')],
    ['url_target', docValue(tableDoc, 'url_target')],
    ['create_roles', fieldValue(collectionFields, 'create_roles')],
    ['read_roles', fieldValue(collectionFields, 'read_roles')],
    ['write_roles', fieldValue(collectionFields, 'write_roles')],
    ['delete_roles', fieldValue(collectionFields, 'delete_roles')],
  ].filter(([, value]) => value !== undefined);
}

function columnAttributes(column, columnDoc) {
  const fields = column.fields ?? {};
  const type = nonEmpty(fields, 'internal_type');
  const element = String(fields.element ?? '');
  return [
    ['name', element],
    ['type', type],
    ['active', nonEmpty(fields, 'active')],
    ['array', arrayAttribute(fields)],
    ['audit', nonEmpty(fields, 'audit')],
    ['default_value', nonEmpty(fields, 'default_value')],
    ['unique', nonEmpty(fields, 'unique')],
    ['label', nonEmpty(fields, 'column_label')],
    ['max_length', nonEmpty(fields, 'max_length')],
    ['mandatory', nonEmpty(fields, 'mandatory')],
    ['read_only', nonEmpty(fields, 'read_only')],
    ['read_only_option', nonEmpty(fields, 'read_only_option')],
    ['reference_cascade_rule', nonEmpty(fields, 'reference_cascade_rule')],
    ['calculation', nonEmpty(fields, 'calculation')],
    ['choice', choiceValueAttribute(fields)],
    ['choice_table', nonEmpty(fields, 'choice_table')],
    ['choice_field', nonEmpty(fields, 'choice_field')],
    ['display', nonEmpty(fields, 'display')],
    ['function_field', nonEmpty(fields, 'function_field')],
    ['attributes', fieldValue(fields, 'attributes')],
    ['inactive', nonEmpty(fields, 'inactive')],
    ['spell_check', nonEmpty(fields, 'spell_check')],
    ['xml_view', nonEmpty(fields, 'xml_view')],
    ['table_reference', nonEmpty(fields, 'table_reference')],
    ['text_index', nonEmpty(fields, 'text_index')],
    ['element_reference', nonEmpty(fields, 'element_reference')],
    ['primary', nonEmpty(fields, 'primary')],
    ['dependent', nonEmpty(fields, 'dependent')],
    ['dependent_on_field', nonEmpty(fields, 'dependent_on_field')],
    ['use_dependent_field', useDependentFieldAttribute(fields)],
    ['use_dynamic_default', nonEmpty(fields, 'use_dynamic_default')],
    ['reference', nonEmpty(fields, 'reference')],
    ['function_definition', nonEmpty(fields, 'function_definition')],
    ['reference_floats', referenceFloatsAttribute(fields, type)],
    ['reference_key', nonEmpty(fields, 'reference_key')],
    ['mtom', nonEmpty(fields, 'mtom')],
    ['dynamic_creation_script', nonEmpty(fields, 'dynamic_creation_script')],
    ['dynamic_creation', nonEmpty(fields, 'dynamic_creation')],
    ['plural', docValue(columnDoc, 'plural')],
    ['hint', columnDocValue(columnDoc, fields, 'hint')],
    ['help', columnDocValue(columnDoc, fields, 'help')],
    ['url', columnDocValue(columnDoc, fields, 'url')],
    ['url_target', columnDocValue(columnDoc, fields, 'url_target')],
    ['virtual', nonEmpty(fields, 'virtual')],
    ['formula', nonEmpty(fields, 'formula')],
    ['virtual_type', virtualTypeAttribute(fields)],
    ['use_reference_qualifier', useReferenceQualifierAttribute(fields)],
    ['dynamic_ref_qual', nonEmpty(fields, 'dynamic_ref_qual')],
    ['dynamic_default_value', nonEmpty(fields, 'dynamic_default_value')],
    ['widget', nonEmpty(fields, 'widget')],
    ['reference_qual', nonEmpty(fields, 'reference_qual')],
    ['reference_qual_condition', nonEmpty(fields, 'reference_qual_condition')],
    ['create_roles', fieldValue(fields, 'create_roles')],
    ['read_roles', fieldValue(fields, 'read_roles')],
    ['write_roles', fieldValue(fields, 'write_roles')],
    ['delete_roles', fieldValue(fields, 'delete_roles')],
  ].filter(([, value]) => value !== undefined);
}

function choiceAttributes(choice) {
  const fields = choice.fields ?? {};
  return [
    ['value', fieldValue(fields, 'value')],
    ['label', fieldValue(fields, 'label')],
    ['dependent_value', nonEmpty(fields, 'dependent_value')],
    ['inactive', nonEmpty(fields, 'inactive') ?? 'false'],
    ['inactive_on_update', nonEmpty(fields, 'inactive_on_update') ?? 'false'],
    ['sequence', nonEmpty(fields, 'sequence')],
    ['hint', nonEmpty(fields, 'hint')],
    ['synonyms', nonEmpty(fields, 'synonyms')],
    ['language', fieldValue(fields, 'language')],
  ].filter(([, value]) => value !== undefined);
}

function renderElement(name, attributes, children, depth) {
  const pad = '  '.repeat(depth);
  const attrs = attributes
    .map(([key, value]) => ` ${key}="${escapeXmlAttribute(value)}"`)
    .join('');
  if (!children.length) return `${pad}<${name}${attrs}/>`;
  return [
    `${pad}<${name}${attrs}>`,
    ...children,
    `${pad}</${name}>`,
  ].join('\n');
}

function renderTableDescriptor({
  table, object, collection, policy, columns, columnDocs, choices, extendsName, displayColumn, tableDoc,
}) {
  const choiceCoverage = [];
  const columnLines = columns.map(column => {
    const element = String(column.fields?.element ?? '');
    const rows = (choices.get(`${table}\0${element}`) ?? []).slice();
    if (rows.length) {
      choiceCoverage.push({
        element,
        choices: rows.map(choice => ({
          sys_id: String(choice.sys_id),
          attributes: Object.fromEntries(choiceAttributes(choice)),
        })),
      });
    }
    const children = rows.length
      ? [renderElement('choice', [], rows.map(choice => renderElement(
        'element', choiceAttributes(choice), [], 4,
      )), 3)]
      : [];
    const doc = columnDocs.get(`${table}\0${element}`) ?? [];
    const inlineDoc = doc[0];
    return renderElement('element', columnAttributes(column, inlineDoc), children, 2);
  });
  const tableAttrs = tableAttributes(object, collection, { policy, extendsName, displayColumn, tableDoc });
  const body = renderElement('element', tableAttrs, columnLines, 1);
  return {
    xml: ['<?xml version="1.0"?>', '<database>', body, '</database>'].join('\n'),
    choiceCoverage,
  };
}

/**
 * Plan the table bootstrap descriptors a project's package carries.
 *
 * Pure and side-effect free. `errors` are validation diagnostics for
 * validatePackageTarget; invalid tables produce none of `descriptors`.
 * `skipped` names tables deliberately left on the update-document path (for
 * example omitted access policy or external parent).
 *
 * @param {object} project - from readAppProject()
 * @returns {{descriptors: Array<{table: string, sys_id: string, xml: string,
 *   choiceCoverage: Array<{element: string, choices: Array<{sys_id: string, attributes: object}>}>}>,
 *   errors: string[], skipped: Array<{table: string, reason: string}>}}
 */
export function planTableDescriptors(project) {
  const records = projectRecords(project);
  const errors = [];
  const skipped = [];
  const objectRecords = records.filter(record => record.table === 'sys_db_object');
  const dialogRecords = records.filter(record => record.table === 'sys_dictionary');
  const documentationRecords = records.filter(record => record.table === 'sys_documentation');
  const choiceRecords = records.filter(record => record.table === 'sys_choice');

  const objectsByTable = new Map();
  const objectsById = new Map();
  for (const record of objectRecords) {
    const name = fieldValue(record.fields, 'name');
    if (!name || !TABLE_NAME.test(name)) continue;
    const list = objectsByTable.get(name) ?? [];
    list.push(record);
    objectsByTable.set(name, list);
    if (typeof record.sys_id === 'string' && record.sys_id) objectsById.set(record.sys_id, { record, name });
  }

  const dictionaryByTable = new Map();
  for (const record of dialogRecords) {
    const name = fieldValue(record.fields, 'name');
    if (!name) continue;
    const list = dictionaryByTable.get(name) ?? [];
    list.push(record);
    dictionaryByTable.set(name, list);
  }

  const docsByKey = new Map();
  for (const record of documentationRecords) {
    const name = fieldValue(record.fields, 'name');
    if (!name) continue;
    const element = fieldValue(record.fields, 'element') ?? '';
    const key = `${name}\0${element}`;
    const list = docsByKey.get(key) ?? [];
    list.push(record);
    docsByKey.set(key, list);
  }

  const choicesByKey = new Map();
  for (const record of choiceRecords) {
    const name = fieldValue(record.fields, 'name');
    const element = fieldValue(record.fields, 'element');
    if (!name || !element) continue;
    const key = `${name}\0${element}`;
    const list = choicesByKey.get(key) ?? [];
    list.push(record);
    choicesByKey.set(key, list);
  }

  const parentResolves = (object) => {
    const rawParent = nonEmpty(object.fields, 'super_class');
    if (rawParent === undefined) return true;
    if (SYS_ID.test(rawParent)) return objectsById.has(rawParent);
    return TABLE_NAME.test(rawParent);
  };

  const descriptors = [];
  const tables = [...objectsByTable.keys()].sort((left, right) => left.localeCompare(right));
  for (const table of tables) {
    const objects = objectsByTable.get(table);
    const tableDialog = dictionaryByTable.get(table) ?? [];
    const ownRows = tableDialog.filter(record => (
      (fieldValue(record.fields, 'element') ?? '') === ''
      && fieldValue(record.fields, 'internal_type') === 'collection'
    ));
    const wouldDescribe = object => (
      explicitAccessPolicy(object.fields) !== null
      && appOwnedTableName(project.app, table)
      && parentResolves(object)
    );
    if (objects.length > 1) {
      if (ownRows.length === 1 && objects.some(wouldDescribe)) {
        errors.push(`${recordLabel(objects[1])}: sys_db_object table "${table}" collides with ${recordLabel(objects[0])}; `
          + `both would write /dictionary/${table}.xml`);
      }
      continue;
    }
    const object = objects[0];
    // A partial table update (no own collection row) keeps the existing update
    // path; there is no complete definition from which to write a descriptor.
    if (ownRows.length !== 1) continue;
    const collection = ownRows[0];

    // A table whose access policy is not fully and explicitly authored keeps
    // the previous update-document path. The package bootstrap route applies
    // omitted access flags broadly; emitting a guessed descriptor would broaden
    // access.
    const policy = explicitAccessPolicy(object.fields);
    if (!policy) {
      skipped.push({ table, reason: 'access policy not explicitly authored (read/create/update/delete)' });
      continue;
    }

    let extendsName;
    const rawParent = nonEmpty(object.fields, 'super_class');
    if (rawParent !== undefined) {
      if (SYS_ID.test(rawParent)) {
        const target = objectsById.get(rawParent);
        if (!target) {
          skipped.push({ table, reason: 'external parent sys_id is not in this package' });
          continue;
        }
        extendsName = target.name;
      } else if (TABLE_NAME.test(rawParent)) {
        extendsName = rawParent;
      } else {
        errors.push(`${recordLabel(object)}: super_class "${rawParent}" is not a packaged table sys_id `
          + `or a valid table name, so /dictionary/${table}.xml cannot name its parent table`);
        continue;
      }
    }

    if (!appOwnedTableName(project.app, table)) {
      const scope = String(project.app?.scope ?? '');
      const prefix = scope === 'global' ? 'u_' : `${scope}_`;
      errors.push(`${recordLabel(object)}: table "${table}" is not owned by app scope "${scope}" `
        + `(expected a table name starting with "${prefix}"), so it cannot ship /dictionary/${table}.xml`);
      continue;
    }

    const columnRecords = tableDialog.filter(record => (fieldValue(record.fields, 'element') ?? '') !== '');
    const seenElements = new Map();
    let valid = true;
    for (const column of columnRecords) {
      const element = String(column.fields?.element ?? '');
      if (seenElements.has(element)) {
        errors.push(`${recordLabel(column)}: sys_dictionary column ${table}.${element} collides with `
          + `${seenElements.get(element)}; both describe one table column`);
        valid = false;
        continue;
      }
      seenElements.set(element, recordLabel(column));
      if (!COLUMN_NAME.test(element)) {
        errors.push(`${recordLabel(column)}: sys_dictionary column ${table}.${element} is not a valid `
          + `column name for /dictionary/${table}.xml (lowercase letters, digits and "_" only, `
          + 'starting with a letter or "_")');
        valid = false;
        continue;
      }
      if (!nonEmpty(column.fields, 'internal_type')) {
        errors.push(`${recordLabel(column)}: sys_dictionary column ${table}.${element} has no internal_type, `
          + `so /dictionary/${table}.xml cannot preserve its type`);
        valid = false;
      }
    }

    for (const column of columnRecords) {
      const element = String(column.fields?.element ?? '');
      const rows = choicesByKey.get(`${table}\0${element}`) ?? [];
      const seenChoices = new Map();
      for (const choice of rows) {
        const value = fieldValue(choice.fields, 'value') ?? '';
        const language = nonEmpty(choice.fields, 'language') ?? 'en';
        const dependent = fieldValue(choice.fields, 'dependent_value') ?? '';
        const key = `${value}\0${language}\0${dependent}`;
        if (seenChoices.has(key)) {
          errors.push(`${recordLabel(choice)}: duplicate choice for ${table}.${element} `
            + `value "${value}" language "${language}"${dependent ? ` dependent_value "${dependent}"` : ''}; `
            + `first at ${seenChoices.get(key)}`);
          valid = false;
        } else {
          seenChoices.set(key, recordLabel(choice));
        }
      }
    }
    if (!valid) continue;

    const tableDocs = docsByKey.get(`${table}\0`) ?? [];
    const tableDoc = tableDocs.length === 1 ? tableDocs[0] : undefined;
    const columnDocs = new Map();
    for (const column of columnRecords) {
      const element = String(column.fields?.element ?? '');
      const docs = docsByKey.get(`${table}\0${element}`) ?? [];
      if (docs.length) columnDocs.set(`${table}\0${element}`, docs);
    }
    const displayColumn = columnRecords
      .find(column => String(column.fields?.display ?? '').toLowerCase() === 'true')
      ?.fields?.element;
    const { xml, choiceCoverage } = renderTableDescriptor({
      table,
      object,
      collection,
      policy,
      columns: columnRecords,
      columnDocs,
      choices: choicesByKey,
      extendsName,
      displayColumn: displayColumn === undefined ? undefined : String(displayColumn),
      tableDoc,
    });
    descriptors.push({ table, sys_id: object.sys_id, xml, choiceCoverage });
  }

  return { descriptors, errors, skipped };
}
