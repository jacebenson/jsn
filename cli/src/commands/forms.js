import { getStringField, interactiveList, lookaheadLimit, cutList } from '../helpers.js';
import { deferredFamilyDefinition } from '../command-families.js';

import { createRecordMetadataReader } from '../metadata/records.js';
import { FORM_ELEMENT_TYPES, SPLITS, checkNames, layoutTable, parseFields, previewOrWrite, readElements, readOwn, replaceElements, resolveView, single } from '../layouts.js';
import { rawFieldValue as raw } from '../query-parse.js';
import { guardScope } from './_generic.js';
import { errUsage } from '../errors.js';

export function formatFormMetadata(metadata) {
  const lines = [`Form: ${metadata.table} → ${metadata.requested_view}`];
  if (metadata.form?.inherited) lines.push(`  Inherited layout: ${metadata.form.table}`);
  if (!metadata.form) lines.push('  No unambiguous shared form layout is visible.');
  for (const section of metadata.form?.sections || []) {
    lines.push('', `── ${section.caption || '(unnamed)'} ──`);
    for (const element of section.elements) lines.push(`  ${element.label || element.element || '(unnamed)'}${element.type ? ` (${element.type})` : ''}`);
    if (!section.elements.length) lines.push('  (no visible elements)');
  }
  const configured = metadata.related_lists.filter(item => item.configured);
  if (configured.length) {
    lines.push('', 'Configured related lists:');
    for (const list of configured) lines.push(`  ${list.label || list.id} (${list.query_status})`);
  }
  lines.push('', metadata.coverage.scope);
  for (const warning of metadata.coverage.warnings) lines.push(`  ${warning.source}: ${warning.reason}`);
  return lines.join('\n');
}

async function showForm(app, table, view) {
  const metadata = await createRecordMetadataReader(app.sdk).read({ table, view });
  app.ok({ ...metadata, _formatted: formatFormMetadata(metadata) }, { summary: `Form metadata for ${table}` });
}

export function formsCmd(wrap) {
  return {
    ...deferredFamilyDefinition('forms'),
    builder: (yargs) => {
      return yargs
        .command({
          command: 'list [table]',
          aliases: ['ls'],
          describe: 'List form views',
          builder: (y) => y
            .positional('table', { describe: 'Table name (e.g. incident, change_request)', type: 'string' })
            .option('limit', { alias: 'l', type: 'number', default: 50, describe: 'Max records' }),
          handler: wrap(async (argv, app) => {
            app.requireInstance();
            const table = argv.table || '';
            const query = table ? `name=${table}` : '';

            const picked = await interactiveList({
              app, table: 'sys_ui_form', singular: 'form', columns: ['name', 'view'], limit: argv.limit, query, labelField: 'name',
              formatLabel: r => {
                const t = getStringField(r, 'name') || '';
                const v = getStringField(r, 'view') || '';
                return `${t} — ${v}`;
              },
            });
            if (picked === undefined) return;
            if (picked) {
              const t = getStringField(picked, 'name') || '';
              const v = getStringField(picked, 'view') || 'Default view';
              // Show full form layout using the show logic
              await showForm(app, t, v);
              return;
            }

            // Fallback
            const params = new URLSearchParams();
            params.set('sysparm_limit', String(lookaheadLimit(argv.limit)));
            params.set('sysparm_fields', 'name,view,sys_id');
            params.set('sysparm_display_value', 'all');
            params.set('sysparm_query', (query || '') + '^ORDERBYname');
            const { records, cut, more } = cutList(await app.sdk.list('sys_ui_form', params), argv.limit);

            const desc = table ? `for ${table}` : 'across all tables';
            app.ok({
              table: table || 'sys_ui_form',
              count: records.length,
              columns: ['name', 'view'],
              ...cut,
              records,
              context: { instance_url: app.getEffectiveInstance() },
            }, {
              summary: `${records.length} form(s) ${desc}${more}`,
              ...(table ? { breadcrumbs: [{ action: 'show', cmd: `jsn forms show ${table} --view "Default view"`, description: 'Show Default view layout' }] } : {}),
            });
          }),
        })
        .command({
          command: 'show <table>',
          aliases: ['get'],
          describe: 'Show form layout',
          builder: (y) => y
            .option('view', { type: 'string', default: 'Default view', describe: 'Shared view name, title or sys_id' })
            .epilogue('Discovers shared layouts, inherited forms and related-list metadata. JSON includes coverage limits; custom relationship scripts are never executed. Generic records get presentation is unchanged.'),
          handler: wrap(async (argv, app) => {
            app.requireInstance();
            await showForm(app, argv.table, argv.view);
          }),
        })
        .command({
          command: 'set <table>',
          describe: "Replace one form section's fields for a view (preview unless --yes)",
          builder: (y) => y
            .positional('table', { describe: 'Table name (e.g. incident)', type: 'string' })
            .option('fields', { type: 'string', demandOption: true, describe: 'Comma-separated, in order: fields (dot-walks allowed), .begin_split, .split, .end_split, and formatters such as activity.xml' })
            .option('section', { type: 'string', default: '', describe: 'Section caption; empty for the main section' })
            .option('view', { type: 'string', default: 'Default view', describe: 'View name, title or sys_id' })
            .option('yes', { type: 'boolean', default: false, describe: 'Write the section; without it, preview only' })
            .epilogue([
              'Writes sys_ui_element rows (and sys_ui_section, plus its sys_ui_form_section link, when the section is new). Needs a write-enabled profile and the capture context any customization write needs.',
              'Every field is checked against the dictionary of the table and the tables it extends, and each dot-walk hop must be a reference, before anything is written. Formatters must be active sys_ui_formatter rows for the table, a parent, or global.',
              'The new rows go in first and the old ones are deleted only when every insert landed; the section is read back, and anything short of the order asked for exits 1. Other sections are left alone.',
              'Then a GlideUpdateManager2 background script captures the section and its elements into the selected update set (ServiceNow\'s form designer is not the only writer that can); it refuses unless the session set is the selected one and never moves a row from another set. jsn parses the update XML and requires the exact section and ordered elements, types and positions; a capture that cannot run, lands elsewhere or differs exits 1. Re-running the same layout still passes.',
              'Example: jsn forms set incident --section Notes --fields "work_notes,.split,comments,activity.xml" --yes',
            ].join('\n')),
          handler: wrap(async (argv, app) => {
            app.requireInstance();
            const table = layoutTable(argv.table);
            const names = parseFields(argv.fields);
            const caption = String(argv.section ?? '').trim();
            const view = await resolveView(app.sdk, argv.view);
            const rows = await checkNames(app.sdk, table, names, { form: true });
            const scope = `name=${table}^view=${view.sys_id}^sys_userISEMPTY`;
            const sections = await readOwn(app.sdk, 'sys_ui_section', scope, 'sys_ui_section');
            const section = single(sections.filter(row => raw(row.caption) === caption), `${table} sections captioned "${caption}"`);
            const nearMiss = !section && sections.find(row => raw(row.caption).toLowerCase() === caption.toLowerCase());
            if (nearMiss) throw errUsage(`${table} has a section captioned "${raw(nearMiss.caption)}" in this view, not "${caption}". Pass --section "${raw(nearMiss.caption)}" to change it. No layout was written.`);
            if (section) await guardScope(app.sdk, section);
            const form = single(await readOwn(app.sdk, 'sys_ui_form', scope, 'sys_ui_form'), `${table} forms for this view`);
            const formId = form ? raw(form.sys_id) : '';
            // A fresh view gets the sys_ui_form a designer save makes; sections that exist without one are left as they are.
            const newForm = !section && !formId && !sections.length;
            const links = !section && formId ? await readOwn(app.sdk, 'sys_ui_form_section', `sys_ui_form=${formId}`, 'sys_ui_form_section') : [];
            const sectionId = section ? raw(section.sys_id) : '';
            const old = section ? await readElements(app.sdk, 'sys_ui_element', 'sys_ui_section', sectionId) : [];
            const kept = old.filter(row => !FORM_ELEMENT_TYPES.includes(row.type));
            if (kept.length) throw errUsage(`This section holds ${kept.map(row => `${row.type} ${row.element}`).join(', ')}, which --fields cannot name, so replacing it would delete them. Change it in Form Builder. No layout was written.`);
            const others = sections.filter(row => row !== section).map(row => raw(row.sys_id));
            const elsewhere = others.length ? await app.sdk.listStrict('sys_ui_element', new URLSearchParams({
              sysparm_query: `sys_ui_sectionIN${others.join(',')}^elementIN${names.join(',')}`, sysparm_fields: 'element', sysparm_limit: '1001', sysparm_display_value: 'false',
            })) : [];
            const twice = [...new Set(elsewhere.map(row => raw(row.element)).filter(name => !SPLITS.includes(name)))];
            if (twice.length) throw errUsage(`${twice.join(', ')} already ${twice.length > 1 ? 'sit' : 'sits'} in another section of this form; a field goes on a form once. Take it out of that section first. No layout was written.`);
            const what = `${caption ? `section "${caption}"` : 'the main section'} of ${table}'s form`;
            const plan = {
              table, view: view.title || view.name || view.sys_id, view_sys_id: view.sys_id, section: caption, section_sys_id: sectionId || null,
              before: section ? old.map(row => row.element) : null, after: names,
              creates: section ? [] : [...(newForm ? ['sys_ui_form'] : []), 'sys_ui_section', ...(formId || newForm ? ['sys_ui_form_section'] : [])],
              ...(sections.length ? {} : { note: `${table} has no form section of its own in this view, so it now shows an inherited or default-view form. Writing creates one with only this section.` }),
            };
            await previewOrWrite(app, argv, {
              plan, what,
              rerun: ['jsn', 'forms', 'set', table, '--view', argv.view, ...(caption ? ['--section', caption] : []), '--fields', names.join(','), '--yes'],
              show: `jsn forms show ${table} --view "${argv.view}"`,
              layout: { table: 'sys_ui_section', sys_id: sectionId, elements: rows },
              write: async (created) => {
                let parent = sectionId;
                const make = async (target, body) => {
                  const id = raw((await app.sdk.create(target, body))?.sys_id);
                  if (!id) throw new Error(`The new ${target} came back without a sys_id; no elements were written.`);
                  created.push({ table: target, sys_id: id });
                  return id;
                };
                if (!section) {
                  const owner = newForm ? await make('sys_ui_form', { name: table, view: view.sys_id }) : formId;
                  parent = await make('sys_ui_section', { name: table, view: view.sys_id, caption });
                  if (owner) {
                    const position = links.reduce((max, link) => Math.max(max, Number(raw(link.position)) || 0), -1) + 1;
                    await make('sys_ui_form_section', { sys_ui_form: owner, sys_ui_section: parent, position });
                  }
                }
                const result = await replaceElements(app.sdk, { table: 'sys_ui_element', parentField: 'sys_ui_section', parentId: parent, old, rows });
                return { ...result, parent: { sys_id: parent } };
              },
            });
          }),
        });
    },
    handler: () => {
      console.log('Manage UI form layouts.');
      console.log('');
      console.log('Available subcommands:');
      console.log('  list [table]         List form views (shows table — view name)');
      console.log('  show <table>          Show form layout for a table');
      console.log('  set <table>           Replace one form section\'s fields for a view');
      console.log('');
      console.log('Run "jsn forms <command> --help" for details.');
    },
  };
}
