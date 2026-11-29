// `choices`: read a field's sys_choice rows and change one, with the same
// safeguards as every other jsn write.
//
// The read side reuses the resolver and read shape `columns show` (#588) uses,
// so inheritance means exactly one thing in the CLI. The write side takes the
// existing scope guard (the dictionary row's scope), the mutation-context guard
// the middleware already ran, a preview unless --yes, and a read-back of the
// row it wrote. Choice rows carry no update name of their own: a change is
// captured through the set, whose update name is sys_choice_<table>_<element>,
// so every write reports the set it landed in.
import process from 'node:process';
import { deferredFamilyDefinition } from '../command-families.js';
import { assertSafeExactMatch } from '../helpers.js';
import { errNotFoundHint, errUsage, errUsageHint } from '../errors.js';
import { FormatAuto, FormatStyled } from '../output.js';
import {
  CHOICE_FIELDS_WITH_ID, choiceSetUpdateName, rawChoiceValue as raw,
  readChoiceSets, resolveChoiceColumn,
} from '../choices.js';
import { guardScope } from './_generic.js';

const SEQUENCE = /^-?\d{1,9}$/;

const human = (app) => [FormatAuto, FormatStyled].includes(app.output.getFormat());

function exactValueQuery(table, element, value) {
  return `name=${table}^element=${element}^language=en^value=${value}`;
}

/** Read one value back from one set: the write's own evidence. */
async function readBack(sdk, set, element, value) {
  const rows = await sdk.listStrict('sys_choice', new URLSearchParams({
    sysparm_query: exactValueQuery(set, element, value),
    sysparm_fields: CHOICE_FIELDS_WITH_ID,
    sysparm_limit: '2',
    sysparm_display_value: 'false',
  }));
  return rows.map((row) => ({
    sys_id: raw(row.sys_id), value: raw(row.value), label: raw(row.label), sequence: raw(row.sequence),
    dependent_value: raw(row.dependent_value), inactive: raw(row.inactive) === 'true',
  }));
}

/**
 * Read the row back from the transport that just wrote it. A read-back that
 * fails, or that disagrees, is reported and exits 1: a successful request is
 * not evidence that the row says what was asked.
 */
async function verifiedWrite(sdk, { set, element, value, expect }) {
  let readback = [];
  let verificationError;
  try { readback = await readBack(sdk, set, element, value); }
  catch (err) { verificationError = err.message || String(err); }
  const verified = !verificationError && expect(readback);
  if (!verified) process.exitCode = 1;
  return { readback, verified, ...(verificationError ? { verification_error: verificationError } : {}) };
}

function requiredValue(value) {
  const text = typeof value === 'string' ? value.trim() : '';
  if (!text) throw errUsage('--value is required and may not be blank. No request was sent.');
  try { assertSafeExactMatch(text); }
  catch (err) { throw errUsage(`--value ${JSON.stringify(text)} cannot be used in an exact sys_choice query: ${err.message} No request was sent.`); }
  return text;
}

function requiredLabel(label) {
  const text = typeof label === 'string' ? label.trim() : '';
  if (!text) throw errUsage('--label is required and may not be blank. No request was sent.');
  if (/[\r\n]/.test(text)) throw errUsage('--label may not contain a line break. No request was sent.');
  return text;
}

function sequenceValue(value) {
  if (value === undefined) return undefined;
  const text = String(value).trim();
  if (!SEQUENCE.test(text)) throw errUsage(`--sequence must be a whole number, for example 100 or -1; got ${JSON.stringify(value)}. No request was sent.`);
  return text;
}

/** Resolve the field and read every set in its hierarchy. */
async function load(app, argv) {
  const field = await resolveChoiceColumn(app.sdk, {
    table: argv.table, element: argv.field, identifier: `${argv.table}.${argv.field}`,
  });
  const choiceTable = raw(field.dictionary.choice_table);
  if (choiceTable) {
    throw errUsageHint(`${argv.table}.${field.element} takes its choices from the choice table ${choiceTable}.${raw(field.dictionary.choice_field)}.`,
      `Run: jsn choices list ${choiceTable} ${raw(field.dictionary.choice_field)}`);
  }
  const reading = await readChoiceSets(app.sdk, {
    table: field.table, element: field.element, hierarchy: field.hierarchy, all: true, fields: CHOICE_FIELDS_WITH_ID,
  });
  return { ...field, reading };
}

/** A denied or malformed read cannot prove a row is absent, so writes refuse. */
function assertReadable(field) {
  if (!field.reading.error) return;
  throw errUsageHint(`Cannot read sys_choice for ${field.reading.searched.at(-1)}.${field.element}: ${field.reading.error}. No change was made.`,
    'A row ACL can hide choice rows, so an empty result would not prove the value is absent. Ask for sys_choice read access, then retry.');
}

function findSet(field, name) {
  const wanted = String(name).trim().toLowerCase();
  const set = field.reading.sets.find((candidate) => candidate.name === wanted);
  if (!set) {
    throw errUsage(`--set ${name} is not in this field's choice hierarchy (${field.reading.searched.join(', ')}). Nothing was written.`);
  }
  return set;
}

/**
 * A write decides uniqueness and ambiguity from a bounded read. When a set was
 * cut short, a seeded value past the limit is invisible, so the write could
 * duplicate it (create) or miss a second match (update/delete). Refuse before
 * writing; a read-back afterwards is too late.
 */
function assertComplete(field, set) {
  if (!set.truncated) return;
  throw errUsageHint(
    `${set.name}.${field.element} has more than the ${field.reading.limit} choice rows jsn reads, so a duplicate or a second matching row could be hidden. Nothing was written.`,
    `List every row before retrying: jsn records list --table sys_choice --query "name=${set.name}^element=${field.element}^language=en" --json`);
}

/**
 * The dictionary read is raw (`sysparm_display_value=false`), so `sys_scope`
 * is a sys_id; `guardScope` only resolves a `{value}` reference. Resolve the
 * id to its scope name here so a non-Global scope can be compared correctly.
 */
async function guardDictionaryScope(sdk, field) {
  const id = raw(field.dictionary.sys_scope);
  let scope = id;
  if (id) {
    try { scope = (await sdk.get('sys_scope', id))?.scope || id; }
    catch { scope = id; }
  }
  await guardScope(sdk, { sys_scope: scope });
}

function inheritedRefusal(field, set, verb, value) {
  return errUsageHint(
    `${field.table}.${field.element} inherits this choice from ${set.name}'s set, so changing it there changes every table that inherits ${set.name}. Refusing to edit the parent set without naming it.`,
    `Name the set explicitly: jsn choices ${verb} ${field.table} ${field.element}${value === undefined ? '' : ` ${value}`} --set ${set.name} ...`);
}

/** The set a create lands in, or a refusal that makes the choice explicit. */
function targetForCreate(field, argv, value) {
  if (argv.set) {
    const set = findSet(field, argv.set);
    assertComplete(field, set);
    if (set.choices.some((choice) => choice.value === value)) {
      throw errUsage(`${set.name}.${field.element} already has a choice with value ${JSON.stringify(value)}; use jsn choices update. No request was sent.`);
    }
    return set;
  }
  const owned = field.reading.sets.find((set) => set.name === field.table);
  if (field.reading.source && field.reading.source !== field.table) {
    throw errUsageHint(
      `${field.table}.${field.element} inherits its choices from ${field.reading.source}. Refusing to add a choice without naming the set.`,
      `Add it to the shared set: --set ${field.reading.source} (changes every table that inherits ${field.reading.source}), or give ${field.table} its own set: --set ${field.table} (replaces the inherited list on ${field.table}). Nothing was written.`);
  }
  assertComplete(field, owned);
  if (owned.choices.some((choice) => choice.value === value)) {
    throw errUsage(`${owned.name}.${field.element} already has a choice with value ${JSON.stringify(value)}; use jsn choices update. No request was sent.`);
  }
  return owned;
}

/** The one row a value names, or a refusal rather than a guess. */
function targetRow(field, argv, value) {
  let matches = field.reading.sets.flatMap((set) => set.choices
    .filter((choice) => choice.value === value)
    .map((choice) => ({ set, choice })));
  if (argv.set) {
    const set = findSet(field, argv.set);
    assertComplete(field, set);
    matches = matches.filter((match) => match.set === set);
    if (!matches.length) {
      throw errNotFoundHint('choice', `${set.name}.${field.element}=${value}`,
        `List this field's choices: jsn choices list ${field.table} ${field.element}`);
    }
    if (matches.length > 1) {
      throw errUsageHint(`${set.name}.${field.element} has ${matches.length} rows with value ${JSON.stringify(value)}. Refusing to guess which one.`,
        `Inspect them: jsn records list --table sys_choice --query "name=${set.name}^element=${field.element}^value=${value}" --json`);
    }
    return matches[0];
  }
  // Without --set the decision spans every set, so any cut-short set could hide
  // the second row this refusal exists to find.
  for (const set of field.reading.sets) assertComplete(field, set);
  const sets = [...new Set(matches.map((match) => match.set.name))];
  if (!matches.length) {
    throw errNotFoundHint('choice', `${field.table}.${field.element}=${value}`,
      `List this field's choices: jsn choices list ${field.table} ${field.element}`);
  }
  if (sets.length > 1) {
    throw errUsageHint(`${JSON.stringify(value)} is defined on more than one choice set: ${sets.join(', ')}. Refusing to guess.`,
      `Name the set with --set <table>, for example --set ${sets[0]}. Nothing was written.`);
  }
  if (matches.length > 1) {
    throw errUsageHint(`${sets[0]}.${field.element} has ${matches.length} rows with value ${JSON.stringify(value)}. Refusing to guess which one.`,
      `Inspect them: jsn records list --table sys_choice --query "name=${sets[0]}^element=${field.element}^value=${value}" --json`);
  }
  const [target] = matches;
  if (target.set.name !== field.table) throw inheritedRefusal(field, target.set, 'update', value);
  return target;
}

function updateSetOf(app) {
  const context = app.mutationContext;
  return context?.update_set ? { name: context.update_set.name, sys_id: context.update_set.sys_id } : null;
}

function rerunFor(argv, action) {
  const parts = ['jsn', 'choices', action, argv.table, argv.field];
  if (argv.value !== undefined) parts.push(argv.value);
  if (argv.label !== undefined) parts.push('--label', argv.label);
  if (argv.sequence !== undefined) parts.push('--sequence', String(argv.sequence));
  if (argv.inactive === true) parts.push('--inactive');
  if (argv.inactive === false) parts.push('--no-inactive');
  if (argv.set !== undefined) parts.push('--set', argv.set);
  parts.push('--yes');
  return parts;
}

function formatChoices(field) {
  const { reading } = field;
  const title = reading.source
    ? `${reading.choices.length} choice(s) for ${field.table}.${field.element} from ${reading.source}${reading.source === field.table ? '' : ` (inherited by ${field.table})`}`
    : `No active choices found for ${field.table}.${field.element}`;
  const lines = [title, ''];
  for (const set of reading.sets) {
    const state = [set.owned ? 'owned' : `inherited${reading.source === set.name ? ', effective' : ''}`];
    if (set.error) state.push(`unavailable: ${set.error}`);
    else if (!set.active) state.push('no active choice');
    lines.push(`  Set ${set.name} (${state.join('; ')}) — update name ${set.update_name}`);
    for (const choice of set.choices) {
      lines.push(`    ${choice.value}  ${choice.label || '(no label)'}`
        + `${choice.sequence ? `  seq ${choice.sequence}` : ''}`
        + `${choice.dependent_value ? `  after ${choice.dependent_value}` : ''}`
        + `${choice.inactive ? '  (inactive)' : ''}`);
    }
    if (set.truncated) lines.push(`    … first ${reading.limit} rows only; see jsn records list --table sys_choice --query "name=${set.name}^element=${field.element}^language=en"`);
  }
  if (!reading.source && !reading.error) {
    lines.push('', '  Row ACLs can hide sys_choice rows, so this does not prove the field has none.');
  }
  if (reading.error) lines.push('', `  Unavailable: ${reading.error}`);
  return lines.join('\n');
}

function positionals(y, ...fields) {
  return fields.reduce((chain, [name, describe]) => chain.positional(name, { type: 'string', describe }), y);
}

export const choicesCmd = (wrap) => {
  const definition = deferredFamilyDefinition('choices');
  return {
    ...definition,
    builder: (yargs) => yargs
      .command({
        command: 'list <table> <field>',
        aliases: ['ls'],
        describe: "List a field's choices, which table supplies them, and the update name of each set (read-only)",
        builder: (y) => positionals(y, ['table', 'Table name (e.g. incident)'], ['field', 'Field (dictionary element) whose choices to list'])
          .strict()
          .epilogue([
            'Read-only. Resolves the column through the table hierarchy the way jsn columns show does, then reads sys_choice for every table in that hierarchy.',
            'The most specific table with an active choice supplies the effective list; parents are not merged. Rows are marked owned or inherited.',
            'Row ACLs can hide sys_choice rows, so an empty list does not prove the field has no choices.',
            'Example: jsn choices list incident priority --json',
          ].join('\n')),
        handler: wrap(async (argv, app) => {
          app.requireInstance();
          const field = await load(app, argv);
          const data = {
            table: field.table, field: field.element, column: `${field.columnTable}.${field.element}`,
            dictionary_sys_id: raw(field.dictionary.sys_id), source: field.reading.source,
            searched: field.reading.searched, limit: field.reading.limit, truncated: field.reading.truncated,
            update_names: Object.fromEntries(field.reading.sets.map((set) => [set.name, choiceSetUpdateName(set.name, field.element)])),
            sets: field.reading.sets,
            ...(field.reading.error ? { error: field.reading.error } : {}),
          };
          return app.ok(human(app) ? { ...data, _formatted: formatChoices(field) } : data, {
            summary: field.reading.error
              ? `Choices unavailable for ${field.table}.${field.element}: ${field.reading.error}`
              : `${field.reading.choices.length} choice(s) for ${field.table}.${field.element}${field.reading.source && field.reading.source !== field.table ? ` (inherited from ${field.reading.source})` : ''}`,
            breadcrumbs: [
              { action: 'show', cmd: `jsn columns show ${field.columnTable}.${field.element}`, description: 'The dictionary entry that owns these choices' },
              { action: 'list', cmd: `jsn records list --table sys_choice --query "name=${field.reading.source || field.table}^element=${field.element}^language=en"`, description: 'Raw sys_choice rows' },
            ],
          });
        }),
      })
      .command({
        command: 'create <table> <field>',
        describe: "Add one choice to a field's choice set (preview unless --yes)",
        builder: (y) => positionals(y, ['table', 'Table name (e.g. incident)'], ['field', 'Field (dictionary element)'])
          .option('value', { type: 'string', demandOption: true, describe: 'Stored value (the string records hold)' })
          .option('label', { type: 'string', demandOption: true, describe: 'Label shown in the UI' })
          .option('sequence', { type: 'number', describe: 'Order in the list (may be negative)' })
          .option('set', { type: 'string', describe: 'Choice set (table name) to write when the field inherits its choices' })
          .option('yes', { type: 'boolean', default: false, describe: 'Write the choice; without it, preview only' })
          .strict()
          .epilogue([
            'Writes sys_choice. Needs a write-enabled profile and the capture context any customization write needs; a read-only profile refuses it.',
            'A new row is captured through its choice set, whose update name is sys_choice_<table>_<element>; the result names the set and update set.',
            'When the field inherits its choices, --set names the set to change: the parent (changes every table that inherits it) or this table (its own set replaces the inherited list).',
            'The write is read back from sys_choice; an unverified write exits 1.',
            'Example: jsn choices create incident priority --value 5 --label Planning --sequence 500 --yes',
          ].join('\n')),
        handler: wrap(async (argv, app) => {
          app.requireInstance();
          const value = requiredValue(argv.value);
          const label = requiredLabel(argv.label);
          const sequence = sequenceValue(argv.sequence);
          const field = await load(app, argv);
          assertReadable(field);
          const set = targetForCreate(field, argv, value);
          await guardDictionaryScope(app.sdk, field);
          const body = { name: set.name, element: field.element, value, label, language: 'en', ...(sequence !== undefined ? { sequence } : {}) };
          const plan = { table: field.table, field: field.element, action: 'create', value,
            choice_set: { name: set.name, update_name: set.update_name, inherited: set.inherited },
            write: body, update_set: updateSetOf(app) };
          if (!argv.yes) {
            const rerun = rerunFor(argv, 'create');
            return app.ok(human(app) ? { ...plan, dry_run: true, rerun, _formatted: `Dry run: would create ${set.name}.${field.element}=${value} "${label}"${sequence !== undefined ? ` sequence ${sequence}` : ''} in set ${set.name} (update name ${set.update_name}).\nRerun with --yes to write: ${rerun.join(' ')}` } : { ...plan, dry_run: true, rerun },
              { summary: `Dry run: would add ${value} to ${set.name}.${field.element}`, breadcrumbs: [{ action: 'create', cmd: rerun.join(' '), description: 'Write this choice' }] });
          }
          const created = await app.sdk.create('sys_choice', body);
          const evidence = await verifiedWrite(app.sdk, { set: set.name, element: field.element, value,
            expect: (rows) => rows.length === 1 && rows[0].label === label && (sequence === undefined || rows[0].sequence === sequence) });
          const out = { ...plan, written: created, ...evidence };
          return app.ok(human(app) ? { ...out, _formatted: `${evidence.verified ? 'Created' : 'Created, but the read-back disagrees:'} ${set.name}.${field.element}=${value} "${label}" in set ${set.name} (update name ${set.update_name})${plan.update_set ? `; update set ${plan.update_set.name}` : ''}` } : out,
            { summary: evidence.verified ? `Added choice ${value} to ${set.name}.${field.element} (update name ${set.update_name})` : `Choice write unverified for ${set.name}.${field.element}`, breadcrumbs: [{ action: 'list', cmd: `jsn choices list ${field.table} ${field.element}`, description: 'Read the field\'s choices back' }] });
        }),
      })
      .command({
        command: 'update <table> <field> <value>',
        describe: "Change one choice's label, sequence or active state (preview unless --yes)",
        builder: (y) => positionals(y, ['table', 'Table name (e.g. incident)'], ['field', 'Field (dictionary element)'], ['value', 'Value of the choice to change'])
          .option('label', { type: 'string', describe: 'New label' })
          .option('sequence', { type: 'number', describe: 'New sequence (may be negative)' })
          .option('inactive', { type: 'boolean', describe: 'Hide the choice (--no-inactive shows it again)' })
          .option('set', { type: 'string', describe: 'Choice set (table name) to change when the value is inherited' })
          .option('yes', { type: 'boolean', default: false, describe: 'Write the change; without it, preview only' })
          .strict()
          .epilogue([
            'Writes sys_choice. Needs a write-enabled profile and the capture context any customization write needs; a read-only profile refuses it.',
            'With no --label, --sequence or --inactive, nothing is changed and no request is sent. When the requested values already match, nothing is written.',
            'A value defined on more than one set is refused; name the set with --set. A value that exists only on a parent set is refused unless --set names that parent: changing it there changes every table that inherits it.',
            'A change is captured through the set, whose update name is sys_choice_<table>_<element>; the result names the set and update set and reads the row back.',
            'Example: jsn choices update incident priority 5 --label Planning --sequence 500 --yes',
          ].join('\n')),
        handler: wrap(async (argv, app) => {
          app.requireInstance();
          const value = requiredValue(argv.value);
          const changes = {};
          if (argv.label !== undefined) changes.label = requiredLabel(argv.label);
          if (argv.sequence !== undefined) changes.sequence = sequenceValue(argv.sequence);
          if (argv.inactive !== undefined) changes.inactive = argv.inactive ? 'true' : 'false';
          if (!Object.keys(changes).length) throw errUsage('Nothing to change: pass --label, --sequence or --inactive/--no-inactive. No request was sent.');
          const field = await load(app, argv);
          assertReadable(field);
          const { set, choice } = targetRow(field, argv, value);
          const current = { label: choice.label, sequence: choice.sequence, inactive: choice.inactive ? 'true' : 'false' };
          const written = Object.fromEntries(Object.entries(changes).filter(([key, next]) => current[key] !== next));
          const plan = { table: field.table, field: field.element, action: 'update', value,
            choice_set: { name: set.name, update_name: set.update_name, inherited: set.inherited },
            sys_id: choice.sys_id, current, changes, write: written, update_set: updateSetOf(app) };
          if (!Object.keys(written).length) {
            return app.ok({ ...plan, already: true, verified: true, readback: [choice] },
              { summary: `No change: ${set.name}.${field.element}=${value} already matches`, breadcrumbs: [{ action: 'list', cmd: `jsn choices list ${field.table} ${field.element}`, description: 'Read the field\'s choices back' }] });
          }
          await guardDictionaryScope(app.sdk, field);
          if (!argv.yes) {
            const rerun = rerunFor(argv, 'update');
            const line = `Dry run: would update ${set.name}.${field.element}=${value} ${Object.entries(written).map(([key, next]) => `${key}=${JSON.stringify(next)}`).join(' ')} in set ${set.name} (update name ${set.update_name}).`;
            return app.ok(human(app) ? { ...plan, dry_run: true, rerun, _formatted: `${line}\nRerun with --yes to write: ${rerun.join(' ')}` } : { ...plan, dry_run: true, rerun },
              { summary: `Dry run: would update ${value} on ${set.name}.${field.element}`, breadcrumbs: [{ action: 'update', cmd: rerun.join(' '), description: 'Write this change' }] });
          }
          const updated = await app.sdk.update('sys_choice', choice.sys_id, written);
          const evidence = await verifiedWrite(app.sdk, { set: set.name, element: field.element, value,
            expect: (rows) => rows.length === 1 && Object.entries(written).every(([key, next]) => rows[0][key] === (key === 'inactive' ? next === 'true' : next)) });
          const out = { ...plan, written: updated, ...evidence };
          return app.ok(human(app) ? { ...out, _formatted: `${evidence.verified ? 'Updated' : 'Updated, but the read-back disagrees:'} ${set.name}.${field.element}=${value} in set ${set.name} (update name ${set.update_name})${plan.update_set ? `; update set ${plan.update_set.name}` : ''}` } : out,
            { summary: evidence.verified ? `Updated choice ${value} on ${set.name}.${field.element} (update name ${set.update_name})` : `Choice write unverified for ${set.name}.${field.element}`, breadcrumbs: [{ action: 'list', cmd: `jsn choices list ${field.table} ${field.element}`, description: 'Read the field\'s choices back' }] });
        }),
      })
      .command({
        command: 'delete <table> <field> <value>',
        describe: "Remove one choice from a field's choice set (preview unless --yes)",
        builder: (y) => positionals(y, ['table', 'Table name (e.g. incident)'], ['field', 'Field (dictionary element)'], ['value', 'Value of the choice to delete'])
          .option('set', { type: 'string', describe: 'Choice set (table name) to change when the value is inherited' })
          .option('yes', { type: 'boolean', default: false, describe: 'Delete the choice; without it, preview only' })
          .strict()
          .epilogue([
            'Deletes one sys_choice row. Needs a write-enabled profile and the capture context any customization write needs; a read-only profile refuses it.',
            'A value defined on more than one set is refused; name the set with --set. A value that exists only on a parent set is refused unless --set names that parent: deleting it there removes it from every table that inherits it.',
            'The row is read back after the delete; a row that is still readable exits 1.',
            'Example: jsn choices delete incident priority 5 --yes',
          ].join('\n')),
        handler: wrap(async (argv, app) => {
          app.requireInstance();
          const value = requiredValue(argv.value);
          const field = await load(app, argv);
          assertReadable(field);
          const { set, choice } = targetRow(field, argv, value);
          const plan = { table: field.table, field: field.element, action: 'delete', value,
            choice_set: { name: set.name, update_name: set.update_name, inherited: set.inherited },
            sys_id: choice.sys_id, choice, update_set: updateSetOf(app) };
          await guardDictionaryScope(app.sdk, field);
          if (!argv.yes) {
            const rerun = rerunFor(argv, 'delete');
            return app.ok(human(app) ? { ...plan, dry_run: true, rerun, _formatted: `Dry run: would delete ${set.name}.${field.element}=${value} "${choice.label}" from set ${set.name} (update name ${set.update_name}).\nRerun with --yes to delete: ${rerun.join(' ')}` } : { ...plan, dry_run: true, rerun },
              { summary: `Dry run: would delete ${value} from ${set.name}.${field.element}`, breadcrumbs: [{ action: 'delete', cmd: rerun.join(' '), description: 'Delete this choice' }] });
          }
          await app.sdk.delete('sys_choice', choice.sys_id);
          const evidence = await verifiedWrite(app.sdk, { set: set.name, element: field.element, value, expect: (rows) => rows.length === 0 });
          const out = { ...plan, deleted: choice.sys_id, ...evidence };
          return app.ok(human(app) ? { ...out, _formatted: `${evidence.verified ? 'Deleted' : 'Delete unverified: the row is still readable:'} ${set.name}.${field.element}=${value} (update name ${set.update_name})${plan.update_set ? `; update set ${plan.update_set.name}` : ''}` } : out,
            { summary: evidence.verified ? `Deleted choice ${value} from ${set.name}.${field.element} (update name ${set.update_name})` : `Delete unverified for ${set.name}.${field.element}`, breadcrumbs: [{ action: 'list', cmd: `jsn choices list ${field.table} ${field.element}`, description: 'Read the field\'s choices back' }] });
        }),
      }),
  };
};
