import { getStringField, formatRecordForDisplay, findOmittedColumns, interactiveList, resolveItemOptionType, formatCommandList, quoteShellArg, lookaheadLimit, cutList, buildRerunCommand } from '../helpers.js';
import { deferredFamilyDefinition } from '../command-families.js';
import { accessCommand } from './catalog-access.js';
import { catalogOrderCommands } from './catalog-order.js';
import { resolveSysId, unwrapSysId } from '../resolve-record.js';
import { errUsage, errNotFoundHint } from '../errors.js';
import { enrichCatalogItem, buildCatalogFormatted, resolveCatalogItemForShow } from './catalog/enrich.js';
import { readCatalogVariables, formatCatalogVariables, addCatalogVariable, formatCatalogVariableAdd } from '../catalog-variables.js';

export function catalogCmd(wrap) {
  return {
    ...deferredFamilyDefinition('catalogitems'),
    builder: (yargs) => {
      for (const command of catalogOrderCommands(wrap)) yargs.command(command);
      return yargs
        .command({
          command: 'create',
          aliases: ['new'],
          describe: 'Create a catalog item',
          builder: (y) => y
            .option('name', { alias: 'n', type: 'string', demandOption: true })
            .option('short-description', { alias: 'd', type: 'string' })
            .option('category', { alias: 'c', type: 'string', describe: 'Title of an existing category' })
            .option('variable', { alias: 'v', type: 'array', describe: 'Variable: "name:type:label" (created not mandatory)' })
            .option('variables', { type: 'string', describe: 'Submit the record producer in --name with these answers (submit_producer), as JSON: {"key":"value"}' }),
          handler: wrap(async (argv, app) => {
            app.requireInstance();

            // submit_producer path
            if (argv.variables) {
              let varsObj;
              try { varsObj = JSON.parse(argv.variables); } catch { throw new Error('--variables must be valid JSON'); }
              const itemSysID = await resolveSysId(app.sdk, { table: 'sc_cat_item', identifier: argv.name, matchField: 'name', resource: 'Catalog item', partial: false });
              const endpoint = `${app.sdk.baseURL}/api/sn_sc/servicecatalog/items/${itemSysID}/submit_producer`;
              const result = await app.sdk.request(endpoint, { method: 'POST', body: JSON.stringify({ variables: varsObj }) });
              const { sys_id: recordID, number, table } = result?.result || {};
              const reqID = recordID || number || '';
              if (!reqID) throw new Error(`submit_producer returned no created record for ${argv.name}; check it is a record producer.`);
              app.ok({ requested_item: reqID, item_id: itemSysID, variables: varsObj, number: number || null, table: table || null },
                { summary: `Request: ${number || reqID}` });
              return;
            }

            // Parse every spec before the first write, so a bad one writes nothing.
            const variables = (argv.variable || []).map((v) => {
              const parts = String(v).split(':');
              const sysName = parts[0].replace(/[^a-zA-Z0-9_]/g, '_').toLowerCase();
              if (parts.length < 2 || !sysName) throw errUsage(`Invalid --variable "${v}": expected "name:type:label".`);
              return { spec: String(v), sysName, typeName: parts[1], label: parts.length >= 3 ? parts.slice(2).join(':') : parts[0] };
            });

            let categoryID = '';
            if (argv.category) {
              const cp = new URLSearchParams();
              cp.set('sysparm_query', `title=${argv.category}`);
              cp.set('sysparm_limit', '1');
              cp.set('sysparm_fields', 'sys_id');
              const cats = await app.sdk.list('sc_category', cp);
              if (!cats.length) throw errNotFoundHint('Catalog category', argv.category, 'Use an existing category title, or create it first: jsn records create --table sc_category -f title=<title>');
              categoryID = unwrapSysId(cats[0]);
            }
            const item = await app.sdk.create('sc_cat_item', {
              name: argv.name,
              short_description: argv['short-description'] || '',
              category: categoryID || undefined,
              active: true,
              type: 'item',
            });
            const itemID = item.sys_id?.value || item.sys_id;

            let varCount = 0;
            const failed = [];
            for (const { spec, sysName, typeName, label } of variables) {
              try {
                await app.sdk.create('item_option_new', {
                  name: sysName, question_text: label, type: resolveItemOptionType(typeName),
                  order: (varCount + 1) * 100, cat_item: itemID, active: true,
                });
                varCount++;
              } catch (error) { failed.push({ variable: spec, error: error.message || String(error) }); }
            }

            app.ok({ sys_id: itemID, name: argv.name, variables_created: varCount, variables_failed: failed }, {
              summary: failed.length
                ? `Create incomplete: ${argv.name} (${itemID}) created, ${failed.length} of ${variables.length} variable(s) failed: ${failed.map(f => `${f.variable}: ${f.error}`).join('; ')}`
                : `Created: ${argv.name}${varCount ? ` (${varCount} variable(s))` : ''}`,
            });
            if (failed.length) process.exitCode = 1;
          }),
        })
        .command({
          command: 'list',
          aliases: ['ls'],
          describe: 'List catalog items',
          builder: (y) => y
            .option('limit', { alias: 'l', type: 'number', default: 50 })
            .option('category', { type: 'string', describe: 'Only items whose category title contains this text' })
            .option('query', { type: 'string', describe: 'Encoded query (e.g. active=true)' })
            .option('columns', { alias: ['fields'], type: 'string', describe: 'Comma-separated columns (e.g. "sys_id,name,sys_scope") or "*" for all' }),
          handler: wrap(async (argv, app) => {
            app.requireInstance();
            const query = [argv.category && `category.titleLIKE${argv.category}`, argv.query].filter(Boolean).join('^');
            const columns = argv.columns ? argv.columns.split(',') : ['name', 'short_description', 'category', 'active'];

            const picked = await interactiveList({
              app,
              table: 'sc_cat_item',
              singular: 'catalog item',
              columns,
              limit: argv.limit,
              query,
              labelField: 'name',
              formatLabel: (r) => {
                const n = getStringField(r, 'name') || '';
                const c = getStringField(r, 'category') || '';
                return c ? `${n} [${c}]` : n;
              },
            });

            if (picked === undefined) return;
            if (picked) {
              await showItem(app, getStringField(picked, 'sys_id') || '');
              return;
            }

            // Fallback — non-TTY / --json / --styled
            const p = new URLSearchParams();
            p.set('sysparm_query', query ? `${query}^ORDERBYname` : 'ORDERBYname');
            p.set('sysparm_limit', String(lookaheadLimit(argv.limit)));
            p.set('sysparm_display_value', 'all');
            if (argv.columns) {
              const fields = columns.includes('*') ? null : [...new Set(['sys_id', ...columns])].join(',');
              if (fields) p.set('sysparm_fields', fields);
              const { records, cut, more } = cutList(await app.sdk.list('sc_cat_item', p), argv.limit);
              const missingColumns = fields ? findOmittedColumns(records, columns) : [];
              const presentColumns = columns.filter(c => !missingColumns.includes(c));
              const warnings = [
                ...(missingColumns.length ? [`Column(s) not returned by ServiceNow (non-existent or restricted on sc_cat_item): ${missingColumns.join(', ')}. Run \`jsn columns list --table sc_cat_item\` to inspect valid fields.`] : []),
                ...(cut.warnings || []),
              ];
              return app.ok({
                table: 'sc_cat_item', count: records.length, columns, ...cut,
                ...(missingColumns.length ? { missing_columns: missingColumns } : {}),
                ...(warnings.length ? { warnings } : {}),
                records: fields ? records.map(r => formatRecordForDisplay(r, presentColumns)) : records,
                context: { instance_url: app.getEffectiveInstance() },
              }, { summary: `${records.length} catalog item(s)${more}` });
            }
            p.set('sysparm_fields', 'name,short_description,category,active');
            const { records, cut, more } = cutList(await app.sdk.list('sc_cat_item', p), argv.limit);
            // Map reference fields to strings for styled/table renderer
            const safe = records.map(r => ({
              name: getStringField(r, 'name'),
              short_description: getStringField(r, 'short_description'),
              category: getStringField(r, 'category'),
              active: getStringField(r, 'active'),
            }));
            app.ok({
              table: 'sc_cat_item',
              count: safe.length,
              columns: ['name', 'short_description', 'category', 'active'],
              ...cut,
              records: safe,
              context: { instance_url: app.getEffectiveInstance() },
            }, { summary: `${safe.length} catalog item(s)${more}` });
          }),
        })
        .command({
          command: 'show <id>',
          aliases: ['get', 'describe', 'inputs'],
          describe: 'Show a catalog item, its questions and required answers',
          handler: wrap(async (argv, app) => {
            app.requireInstance();
            // Requester first: the catalog API is what the account can order.
            // A definition read is only the admin fallback inside the resolver.
            await showItem(app, argv.id);
          }),
        })
        .command(accessCommand(wrap))
        .command({
          command: 'variables <item>',
          // `variables <item>` reads; `variables add` is its mutation subcommand.
          defaultPositionals: true,
          usageText: 'Usage: jsn catalogitems variables <item> [options]',
          describe: 'List every variable on an item, its variable sets\' too, with type, order, reference and choices; variables add <item> adds one',
          builder: (y) => y.strict()
            .positional('item', { describe: 'Catalog item sys_id or exact name', type: 'string' })
            .command({
              command: 'add <item>',
              describe: 'Add a variable, with its choices, to an item or a variable set on it; previews without --yes',
              builder: (a) => a.strict()
                .positional('item', { describe: 'Catalog item sys_id or exact name', type: 'string' })
                .option('name', { type: 'string', demandOption: true, describe: 'Variable name: a letter, then letters, digits or _' })
                .option('type', { type: 'string', demandOption: true, describe: 'single_line_text, multi_line_text, select_box, multiple_choice, check_box, yes_no, reference, list_collector, date, date_time, email, ... or a type code' })
                .option('label', { type: 'string', demandOption: true, describe: 'The question the requester sees' })
                .option('mandatory', { type: 'boolean', default: false, describe: 'Require an answer' })
                .option('choice', { type: 'string', array: true, describe: 'value=label for a select_box or multiple_choice; repeat in order' })
                .option('reference', { type: 'string', describe: 'Table a reference or list_collector variable points at' })
                .option('order', { type: 'number', describe: 'Form position; default 100 after the last variable in the item or set' })
                .option('set', { type: 'string', describe: 'Add to this variable set on the item: title, internal name or sys_id' })
                .option('yes', { type: 'boolean', default: false, describe: 'Write the variable; without it, show what would be written' })
                .epilogue('Checks every option and resolves the item, set and table before writing anything, and refuses a name already used on the item or any of its sets. Then writes one item_option_new row and a question_choice row per --choice, reads them back, and exits nonzero unless all of it is there.'),
              handler: wrap(async (argv, app) => {
                app.requireInstance();
                const data = await addCatalogVariable(app.sdk, { item: argv.item, name: argv.name, type: argv.type, label: argv.label, mandatory: argv.mandatory, choice: argv.choice, reference: argv.reference, order: argv.order, set: argv.set, yes: argv.yes });
                if (data.dry_run) {
                  data.rerun = buildRerunCommand(argv, { rerun: ['catalogitems', 'variables', 'add', argv.item, '--name', argv.name, '--type', argv.type, '--label', argv.label, ...(argv.mandatory ? ['--mandatory'] : []),
                    ...(argv.choice || []).flatMap(c => ['--choice', c]), ...(argv.reference ? ['--reference', argv.reference] : []), '--order', data.variable.order, ...(argv.set ? ['--set', argv.set] : []),
                    ...[['--expect-scope', argv.expectScope], ['--expect-update-set', argv.expectUpdateSet], ['--expect-domain', argv.expectDomain]].filter(([, value]) => value).flat(), '--yes'] });
                }
                Object.defineProperty(data, '_formatted', { value: formatCatalogVariableAdd(data), enumerable: false });
                const where = data.target.table === 'sc_cat_item' ? data.item.name : `set ${data.target.name} on ${data.item.name}`;
                app.ok(data, { summary: data.dry_run ? `Preview: add ${argv.name} to ${where}; nothing written. Re-run with --yes to write it.`
                  : data.verified ? `Added ${argv.name} to ${where}` : `Add incomplete: ${argv.name} on ${where} was not fully written or did not read back` });
                if (!data.dry_run && !data.verified) process.exitCode = 1;
              }),
            }),
          handler: wrap(async (argv, app) => {
            app.requireInstance();
            const data = await readCatalogVariables(app.sdk, argv.item);
            Object.defineProperty(data, '_formatted', { value: formatCatalogVariables(data), enumerable: false });
            app.ok(data, { summary: `${data.item.name}: ${data.count} variable(s), ${data.variable_sets.count} variable set(s)` });
          }),
        });
    },
    handler: wrap(async (argv, app) => app.ok({ subcommands: argv.subcommands || [],
      _formatted: formatCommandList({ title: 'Service Catalog', commands: argv.subcommands || [] }) },
    { summary: 'Service Catalog: search, describe and order items; manage definitions with create/list/show',
      breadcrumbs: [{ action: 'search', cmd: 'jsn catalogitems search <text>' + (argv.profile ? ` --profile ${quoteShellArg(argv.profile)}` : argv.instance ? ` --instance ${quoteShellArg(argv.instance)}` : ''), description: 'Find requestable items' }] })),
  };
}

async function showItem(app, identifier) {
  const { sysID, item, apiItem, apiError } = await resolveCatalogItemForShow(app.sdk, identifier);
  const { data, variables, totalVars, source } = await enrichCatalogItem({
    sdk: app.sdk,
    instanceUrl: app.getEffectiveInstance(),
    sysID,
    item,
    apiItem,
    apiError,
  });

  // Styled-mode rendering (non-enumerable so JSON output stays clean)
  Object.defineProperty(data, '_formatted', {
    value: buildCatalogFormatted(data, variables, source),
    enumerable: false,
    configurable: true,
  });

  const provenance = source === 'catalog_api' ? 'the catalog API' : 'item_option_new';
  app.ok(data, {
    summary: data.variables_reported
      ? `${data.name} — ${totalVars} question(s) from ${provenance}`
      : `${data.name} — questions unavailable; no readable question list was returned`,
    breadcrumbs: [
      { action: 'list', cmd: 'jsn catalogitems list', description: 'Back to all catalog items' },
      ...(totalVars ? [{ action: 'order', cmd: `jsn catalogitems order ${sysID} --dry-run`, description: 'Preview an order without submitting' }] : []),
    ],
  });
}
