// `jsn aiux deploy`: deploy a built frontend artifact to a UI Page or a
// Service Portal widget graph using the in-process SDK, output writer and
// command capability/guard middleware. No child jsn process is spawned and no
// bundler is embedded; Vite or another tool produces the artifact first.
import { deferredFamilyDefinition } from '../command-families.js';
import {
  VALID_TARGETS,
  planAiuxDeploy,
  wrapForJellyUiPage,
  wrapForUiPageClientScript,
  wrapForSpWidgetClientScript,
} from '../aiux-artifact.js';
import { errUsage } from '../errors.js';

const SP_PAGE_CSS = 'section.page, main.body, .container-fluid, .row, .col-md-12 { padding: 0 !important; margin: 0 !important; border: 0 !important; }';
// Live sp_widget.name keeps 40 characters; the full metadata description lives
// in the separate sp_widget.description field.
const SP_WIDGET_NAME_MAX = 40;
const raw = (record, field) => record?.[field]?.value ?? record?.[field];

function boundedWidgetName(description, fallback) {
  return String(description || fallback || '').slice(0, SP_WIDGET_NAME_MAX);
}

function withScopeFields(fields) {
  const tokens = String(fields || 'sys_id').split(',').map((field) => field.trim()).filter(Boolean);
  for (const required of ['sys_id', 'sys_scope']) {
    if (!tokens.includes(required)) tokens.push(required);
  }
  return [...new Set(tokens)].join(',');
}

function snippet(value) {
  const text = value === undefined ? 'missing' : String(value);
  return JSON.stringify(text.length > 120 ? `${text.slice(0, 117)}...` : text);
}

async function findExact(sdk, table, query, fields = 'sys_id,sys_scope') {
  const rows = await sdk.listStrict(table, new URLSearchParams({
    sysparm_query: query,
    sysparm_fields: withScopeFields(fields),
    sysparm_limit: '3',
    sysparm_display_value: 'false',
  }));
  if (rows.length > 1) {
    const ids = rows.map((row) => raw(row, 'sys_id') || 'unknown').join(', ');
    throw errUsage(`Ambiguous ${table} target for "${query}": ${ids}. Refusing to guess which record to update.`);
  }
  return rows[0] || null;
}

function assertExistingScope(context, row, table) {
  if (!row || !context?.verified) return;
  const scope = raw(row, 'sys_scope');
  if (!scope || scope !== context.application_id) {
    throw errUsage(`${table} ${raw(row, 'sys_id')} belongs to scope ${scope || 'unknown'}, not verified intended scope ${context.application_id}; refusing to modify a foreign or unscoped record.`);
  }
}

async function verifyReadback(sdk, table, sysId, payload) {
  let stored;
  try {
    stored = await sdk.get(table, sysId);
  } catch (error) {
    throw errUsage(`Readback verification failed for ${table} ${sysId}: ${error.message}`);
  }
  if (!stored) throw errUsage(`Readback verification failed for ${table} ${sysId}: the record could not be read back.`);
  for (const [field, expected] of Object.entries(payload)) {
    const actual = raw(stored, field) ?? '';
    if (String(actual) !== String(expected)) {
      throw errUsage(`Readback verification failed for ${table} ${sysId}: field ${field} did not persist as written (wrote ${snippet(expected)}, read ${snippet(actual)}). Inspect the record before retrying.`);
    }
  }
}

async function upsertVerified(sdk, table, query, payload, { context, written, lookupFields = 'sys_id,sys_scope' }) {
  const existing = await findExact(sdk, table, query, lookupFields);
  assertExistingScope(context, existing, table);
  const existingId = raw(existing, 'sys_id');
  const record = existingId
    ? await sdk.update(table, existingId, payload)
    : await sdk.create(table, payload);
  const sysId = raw(record, 'sys_id') || existingId;
  if (!sysId) throw errUsage(`The ${table} ${existingId ? 'update' : 'create'} returned no sys_id; inspect the record before retrying.`);
  const entry = { table, sys_id: sysId, action: existingId ? 'updated' : 'created' };
  written.push(entry);
  await verifyReadback(sdk, table, sysId, payload);
  return entry;
}

function verifyGraphFields(table, row, expected) {
  for (const [field, value] of Object.entries(expected)) {
    const actual = raw(row, field) ?? '';
    if (String(actual) !== String(value)) {
      throw errUsage(`${table} ${raw(row, 'sys_id')} graph verification failed: field ${field} is ${snippet(actual)}, expected ${snippet(value)}.`);
    }
  }
}

async function ensureGraphRow(sdk, table, query, payload, { context, written }) {
  const fields = ['sys_id', ...Object.keys(payload)].join(',');
  const existing = await findExact(sdk, table, query, withScopeFields(fields));
  if (!existing) {
    const entry = await upsertVerified(sdk, table, query, payload, { context, written, lookupFields: fields });
    return { sys_id: entry.sys_id, ...payload };
  }
  assertExistingScope(context, existing, table);
  verifyGraphFields(table, existing, payload);
  return existing;
}

// Verify every existing target/graph row this deploy would reuse, before the
// first write. Ambiguous rows, foreign scopes and a graph whose stored edges
// or order disagree with the deploy refuse with zero writes.
async function preflightSpGraph(sdk, plan, context) {
  const widget = await findExact(sdk, 'sp_widget', `id=${plan.name}`, 'sys_id,sys_scope');
  assertExistingScope(context, widget, 'sp_widget');
  const page = await findExact(sdk, 'sp_page', `id=${plan.name}`, 'sys_id,sys_scope');
  assertExistingScope(context, page, 'sp_page');
  if (!page) return;
  const pageId = raw(page, 'sys_id');
  const container = await findExact(sdk, 'sp_container', `sp_page=${pageId}`, 'sys_id,sys_scope,sp_page,order,width');
  if (!container) return;
  assertExistingScope(context, container, 'sp_container');
  const containerId = raw(container, 'sys_id');
  verifyGraphFields('sp_container', container, { sp_page: pageId, order: '1', width: 'container-fluid' });
  const row = await findExact(sdk, 'sp_row', `sp_container=${containerId}`, 'sys_id,sys_scope,sp_container,order');
  if (!row) return;
  assertExistingScope(context, row, 'sp_row');
  const rowId = raw(row, 'sys_id');
  verifyGraphFields('sp_row', row, { sp_container: containerId, order: '1' });
  const col = await findExact(sdk, 'sp_column', `sp_row=${rowId}`, 'sys_id,sys_scope,sp_row,order,size');
  if (!col) return;
  assertExistingScope(context, col, 'sp_column');
  const colId = raw(col, 'sys_id');
  verifyGraphFields('sp_column', col, { sp_row: rowId, order: '1', size: '12' });
  if (!widget) return;
  const widgetId = raw(widget, 'sys_id');
  const instance = await findExact(sdk, 'sp_instance', `sp_column=${colId}^sp_widget=${widgetId}`, 'sys_id,sys_scope,sp_column,sp_widget,order');
  if (instance) {
    assertExistingScope(context, instance, 'sp_instance');
    verifyGraphFields('sp_instance', instance, { sp_column: colId, sp_widget: widgetId, order: '1' });
  }
}

async function ensureSpPage(sdk, plan, widgetSysId, { context, written, isPublic = false }) {
  const pagePayload = {
    id: plan.name,
    title: plan.description || plan.name,
    css: SP_PAGE_CSS,
    ...(isPublic ? { public: 'true' } : {}),
  };
  const page = await upsertVerified(sdk, 'sp_page', `id=${plan.name}`, pagePayload, { context, written });

  const container = await ensureGraphRow(sdk, 'sp_container', `sp_page=${page.sys_id}`, {
    sp_page: page.sys_id,
    order: '1',
    width: 'container-fluid',
  }, { context, written });
  const row = await ensureGraphRow(sdk, 'sp_row', `sp_container=${container.sys_id}`, {
    sp_container: container.sys_id,
    order: '1',
  }, { context, written });
  const col = await ensureGraphRow(sdk, 'sp_column', `sp_row=${row.sys_id}`, {
    sp_row: row.sys_id,
    order: '1',
    size: '12',
  }, { context, written });
  const inst = await upsertVerified(
    sdk,
    'sp_instance',
    `sp_column=${col.sys_id}^sp_widget=${widgetSysId}`,
    { sp_column: col.sys_id, sp_widget: widgetSysId, order: '1' },
    { context, written },
  );
  return { page_sys_id: page.sys_id, instance_sys_id: inst.sys_id, path: `/sp?id=${plan.name}` };
}

export async function deployArtifactPlan(sdk, plan, options = {}) {
  const context = options.context || sdk.mutationContext;
  const written = [];
  try {
    if (plan.target === 'aiux') {
      const row = await findExact(sdk, 'sys_db_object', 'name=sys_aix_experience', 'sys_id,name');
      if (!row) {
        throw errUsage('Target instance lacks sys_aix_experience (AIUX/Lux runtime requires Zurich P12+ / Australia P5+). Re-run with --target uipage or --target spwidget.');
      }
      throw errUsage('Instance supports native AIUX (sys_aix_experience found). Run `now-sdk build && now-sdk install` for native AIUX, or use `--target uipage` for a standalone UI Page.');
    }

    const isSp = plan.target === 'spwidget';
    const table = isSp ? 'sp_widget' : 'sys_ui_page';
    if (isSp) await preflightSpGraph(sdk, plan, context);
    const keyField = isSp ? 'id' : 'name';
    const widgetDescription = plan.description || plan.name;
    const spCss = `${plan.bundle.styles.replace(/:root\b|\bbody\b/g, '.jsn-aiux-root')}\n.jsn-aiux-root h1, .jsn-aiux-root h2, .jsn-aiux-root h3, .jsn-aiux-root strong { color: inherit; }`;
    const payload = isSp
      ? {
          id: plan.name,
          name: boundedWidgetName(widgetDescription, plan.name),
          description: widgetDescription,
          ...(options.isPublic ? { public: 'true' } : {}),
          template: `<style>\n${spCss}\n</style>\n<div class="jsn-aiux-root">\n${plan.bundle.bodyHtml}\n</div>`,
          css: '',
          ...(plan.bundle.serverScript ? { script: plan.bundle.serverScript } : {}),
          client_script: wrapForSpWidgetClientScript(plan.name, plan.bundle.scriptChunks, plan.bundle.tagName || null),
        }
      : {
          name: plan.name,
          description: plan.description,
          direct: 'true',
          html: wrapForJellyUiPage(plan.bundle.htmlWithoutLocalScripts),
          client_script: wrapForUiPageClientScript(plan.name, plan.bundle.scriptChunks),
        };

    const entry = await upsertVerified(sdk, table, `${keyField}=${plan.name}`, payload, { context, written });
    const result = {
      target: plan.target,
      action: entry.action,
      table,
      sys_id: entry.sys_id,
      name: plan.name,
      bytes: plan.bundle.bytes,
      inlined_assets: plan.bundle.inlinedAssets,
    };
    if (isSp) result.sp_page = await ensureSpPage(sdk, plan, entry.sys_id, { context, written, isPublic: options.isPublic });
    return result;
  } catch (error) {
    if (written.length) {
      const summary = written.map((item) => `${item.table}/${item.sys_id} (${item.action})`).join(', ');
      const suffix = ` Partial writes on the instance: ${summary}.`;
      if (error && typeof error.message === 'string' && !error.message.includes('Partial writes on the instance')) {
        error.message = `${error.message}${suffix}`;
      }
      if (error && typeof error === 'object') error.written = written;
    }
    throw error;
  }
}

export function aiuxCmd(wrap) {
  return {
    ...deferredFamilyDefinition('aiux'),
    builder: (yargs) => yargs.command({
      command: 'deploy [dir]',
      describe: 'Deploy a built frontend artifact (Vite output) to a UI Page or Service Portal widget graph',
      builder: (y) => y
        .positional('dir', { type: 'string', default: '.', describe: 'Built artifact directory (dist/index.html or index.html plus local CSS/JS; default: .)' })
        .option('target', { alias: 't', type: 'string', default: 'uipage', choices: VALID_TARGETS, describe: 'uipage (default), spwidget, or aiux (refused)' })
        .option('name', { alias: 'n', type: 'string', describe: 'Target record name/id (default: sanitized aiux.json or package.json name)' })
        .option('description', { alias: 'd', type: 'string', describe: 'Record description' })
        .option('public', { type: 'boolean', default: false, describe: 'SP widget/page only: publish the page publicly' })
        .option('dry-run', { type: 'boolean', default: false, describe: 'Resolve the artifact and print the plan; write nothing' })
        .epilogue([
          'The artifact must already be built. Bundling (Vite, esbuild, etc.) stays outside jsn core.',
          'Local CSS/JS is inlined; missing, remote, escaping or unresolvable asset references are refused before writing.',
          'Writes run through the active profile, read-only guard, and intended scope/update-set context guard.',
          'Example: npx vite build && jsn aiux deploy ./dist --target spwidget --expect-scope x_acme --expect-update-set "AIUX" --json',
        ].join('\n')),
      handler: wrap(async (argv, app) => {
        const plan = planAiuxDeploy({
          dir: argv.dir,
          target: argv.target,
          name: argv.name,
          description: argv.description,
        });
        if (argv.dryRun === true || argv['dry-run'] === true) {
          const out = {
            dry_run: true,
            target: plan.target,
            name: plan.name,
            entry: plan.bundle.entryPath,
            bytes: plan.bundle.bytes,
            inlined_assets: plan.bundle.inlinedAssets,
            has_aiux_json: plan.bundle.hasAiuxJson,
          };
          return app.ok(out, { summary: `Dry run: ${plan.name} (${plan.bundle.bytes} bytes) -> ${plan.target}` });
        }
        app.requireInstance();
        const result = await deployArtifactPlan(app.sdk, plan, { isPublic: argv.public === true, context: app.mutationContext });
        const pageNote = result.sp_page ? ` -> ${result.sp_page.path}` : '';
        app.ok(result, {
          summary: `${result.action} ${result.table} "${result.name}" (${result.bytes} bytes, sys_id: ${result.sys_id})${pageNote}`,
        });
      }),
    }),
  };
}
