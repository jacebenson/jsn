import { flowsCmdDefinition } from '../command-families.js';
import { searchFlows, formatFlowSearch, searchFlowNames, formatFlowNameSearch } from '../flow-search.js';
import fs from 'node:fs';
import { prepareFlowClone, cloneFlow } from '../flow-clone.js';
import { canUsePicker, CONFIRM_FLAG, confirmFlag, quoteShellArg } from '../helpers.js';
import { formatRecordForDisplay, formatCommandList, getStringField, interactiveList, lookaheadLimit, cutList } from '../helpers.js';
import { showFlowExecution, formatFlowExecution } from '../flow-execution.js';
import { requestedLevels, requestedRunAs, setFlowSettings, flowSettingsSummary, formatFlowSettings } from '../flow-settings.js';
import { childTables } from '../flow-run-notes.js';
import { discoverFlowContextFields, normalizeFlowContext, summarizeFlowContexts, formatFlowContextSummary, aggregateFlowContextMappings, mergeFlowContextStats, buildFlowContextQuery, instanceClock, utcStamp } from '../flow-context.js';
import { docLink } from '../docs-links.js';
import { inspectFlow } from '../flow-inspection.js';
import { exportFlowToManifest, formatFlowExport } from '../flow-export.js';
import { exportForCreate, unwrapFlowExport } from '../flow-round-trip.js';
import { publishFlows, publishFlowLifecycle, publishDoctor, flowStatus } from '../flow-publish.js';
import { flowWhy, formatFlowWhy } from '../flow-why.js';
import { parseRecordArgument } from '../why-checks.js';
import { FormatAuto, FormatStyled } from '../output.js';
import { BACKGROUND_SCRIPT_TIMEOUT_SECONDS } from '../sdk.js';
import { resolveRecord, unwrapSysId } from '../resolve-record.js';
import { createFlowFromManifest, updateFlowFromManifest, readCurrentUpdateSet, readCatalogItemVariables } from '../flow-create.js';
import { alignUpdateSetCapture } from '../context.js';
import { assertMutationScope, assertMutationRecordScope } from '../intended-context.js';
import { EXCLUDED_TRIGGER_TYPES, SUPPORTED_TRIGGER_TYPES, readTriggerCatalog, readTriggerInputDefinitions } from '../flow-triggers.js';
import { listFlowTriggers, readFlowTrigger, resolveFlowTriggerId, createFlowTrigger, publishFlowTrigger } from '../flow-trigger-templates.js';
import { testFlow } from '../flow-test.js';
import { releaseOwnFlowSafeEdit } from '../flow-safe-edit.js';
import { AppError, CodeAPI, CodeForbidden, errUsage, errUsageHint } from '../errors.js';
import { cancelled, pickDesignerRecord, guidedFlowCreate, guidedFlowEdit, guidedFlowTestRecord, hasDefinitionData, confirmDesignerMutation } from '../flow-designer-interactive.js';

const pickFlow = (argv, app, query = '') => pickDesignerRecord(argv, app, argv.action ? 'sys_hub_action_type_definition' : 'sys_hub_flow', argv.action ? 'action' : 'flow', query);

// Rows the provider cascades when the sys_hub_flow record is deleted. Counted
// before and after so the command reports what went with the flow.
const FLOW_OWNED_TABLES = [
  { table: 'sys_hub_flow_version', label: 'version', query: id => `flow=${id}` },
  { table: 'sys_hub_action_instance_v2', label: 'action instance', query: id => `flow=${id}` },
  { table: 'sys_hub_flow_logic_instance_v2', label: 'logic block', query: id => `flow=${id}` },
  { table: 'sys_hub_flow_stage', label: 'stage', query: id => `flow=${id}` },
  // Flow variables hang off `model`, not `flow`.
  { table: 'sys_hub_flow_variable', label: 'flow variable', query: id => `model=${id}` },
];

const FLOW_MANIFEST_EXAMPLE = `{
  "name": "Open a problem for a critical incident",
  "scope": "global",
  "trigger": { "type": "record_create", "table": "incident", "condition": "priority=1" },
  "actions": [
    { "order": 1, "type": "Create Record", "inputs": {
      "table_name": "problem",
      "values": { "short_description": "{{Created_1.current.short_description}}" } } },
    { "order": 3, "type": "Update Record", "parentOrder": 2, "inputs": {
      "table_name": "incident",
      "record": "{{Created_1.current}}",
      "values": { "parent": "{{step_1.record}}" } } }
  ],
  "logic": [
    { "order": 2, "type": "If", "condition": "{{step_1.record}}ISNOTEMPTY" }
  ]
}`;

// Edits the flow that manifest makes; the flows update help prints it.
const FLOW_UPDATE_EXAMPLE = `{
  "trigger": { "condition": "priority=2" },
  "actions": [
    { "order": 1, "inputs": {
      "values": { "short_description": "Review {{Created_1.current.number}}" } } },
    { "order": 4, "type": "Update Record", "inputs": {
      "table_name": "problem",
      "record": "{{step_1.record}}",
      "values": { "urgency": "1" } } }
  ],
  "logic": [
    { "order": 2, "condition": "{{step_1.record}}ISNOTEMPTY^{{Created_1.current.active}}=true" }
  ]
}`;

const leaseNote = result => (result.safe_edit_lease?.warning ? `; WARNING: ${result.safe_edit_lease.warning}` : '');

function describeOwned(counts) {
  const parts = Object.entries(counts)
    .filter(([, count]) => count)
    .map(([table, count]) => `${count} ${FLOW_OWNED_TABLES.find(entry => entry.table === table)?.label ?? table}${count === 1 ? '' : 's'}`);
  return parts.length ? parts.join(', ') : 'nothing';
}

const FLOW_COMMANDS = [
  { name: 'schemas', description: 'Read live trigger catalog and input schemas' },
  { name: 'catalog-variables [identifier]', description: 'List a catalog item\'s variables for a Get Catalog Variables step' },
  { name: 'search <term>', description: 'Search flow names and descriptions; --content reads every definition and searches its text' },
  { name: 'list', description: 'List flows' },
  { name: 'executions', description: 'List flow executions from sys_flow_context; executions show <context> for one run' },
  { name: 'show [identifier]', description: 'Show a flow: structure, inputs, steps and conditions' },
  { name: 'export [identifier]', description: 'Export a flow or subflow into a replayable JSON manifest' },
  { name: 'status [identifier]', description: 'Check whether a flow is actually able to run' },
  { name: 'settings [identifier]', description: 'Show or set a flow\'s reporting and logging levels and who it runs as; preview by default, --yes writes' },
  { name: 'why <identifier>', description: 'Say why a flow did not run for one record (read-only)' },
  { name: 'publish [identifier]', description: 'Publish (activate) a flow, or a custom action with --action' },
  { name: 'test [identifier]', description: 'Execute a record-triggered flow against one record, or a subflow with --inputs' },
  { name: 'clone [identifier]', description: 'Duplicate an inactive Draft flow using native Designer copy (alias: copy)' },
  { name: 'subflows <action>', description: 'Create Flow Designer subflows (subflows create)' },
  { name: 'create', description: 'Create a draft flow: guided in a terminal, JSON manifest in scripts' },
  { name: 'update [identifier]', description: 'Update a draft, or a published flow whose definition reports write access (alias: edit)' },
  { name: 'doctor', description: 'Check whether this instance can publish flows at all' },
  { name: 'unlock [identifier]', description: 'Release this user\'s stale safe-edit session (orphaned lease) after a failed update' },
  { name: 'delete [identifier]', description: 'Delete a flow and the versions, actions, logic and stages it owns' },
];

function flowInspectionAdapter(app) {
  return {
    inspectFlow: app.sdk.inspectFlow.bind(app.sdk),
    inspectCustomAction: app.sdk.inspectCustomAction.bind(app.sdk),
    aggregateCount: app.sdk.aggregateCount.bind(app.sdk),
  };
}

// The picker is driven by the instance's own trigger definitions, but this CLI
// can only create the families it has verified. State both plainly so a created
// flow never surprises the operator with a trigger that was not really set.
function triggerGuidance(trigger) {
  return {
    supported_families: [...SUPPORTED_TRIGGER_TYPES].sort(),
    excluded_families: [...EXCLUDED_TRIGGER_TYPES.entries()].map(([type, reason]) => ({ type, reason })).sort((a, b) => a.type.localeCompare(b.type)),
    created_trigger: trigger ? { id: trigger.id, type: trigger.type, name: trigger.name, triggerDefinitionId: trigger.triggerDefinitionId } : null,
    note: 'The trigger picker lists only families this CLI can create and verify. Families the picker omits are reported in excluded_families.',
  };
}



function renderChecks(checks) {
  return checks.map((c) => {
    const mark = c.skipped ? '➖' : c.warning ? '⚠️' : (c.ok ? '✅' : '❌');
    return `  ${mark} ${c.name}: ${c.detail}`;
  }).join('\n');
}

export function flowsCmd(wrap) {
  const originalWrap = wrap;
  wrap = handler => originalWrap((argv, app) => cancelled(() => handler(argv, app)));
  return {
    ...flowsCmdDefinition,
    builder: (yargs) => {
      return yargs
        .command({
          command: 'search <term>',
          describe: 'Search flow names and descriptions on the instance; --content downloads every visible definition and searches its text too',
          builder: y => y
            .positional('term', { type: 'string', describe: 'Case-insensitive literal text' })
            .option('content', { type: 'boolean', default: false, describe: 'Also search step, action, script and variable text: downloads and decodes every visible flow definition (long on large instances)' })
            .option('limit', { type: 'number', default: 50, describe: 'Name/description match cap; --content reports every match' })
            .option('refresh', { type: 'boolean', describe: '(--content only) Rebuild the decoded cache; warm searches still revalidate source access' })
            .option('concurrency', { type: 'number', describe: '(--content only) Parallel definition downloads, default 6; instance reads still happen for every visible flow' })
            .epilogue(`Names and descriptions are searched on the instance, so nothing is downloaded. Content lives in the definitions, so --content reads every visible one.\nExamples:\n  jsn flows search approval\n  jsn flows search 'current.number' --content\n  jsn flows search approval --content --refresh\nInteractive use can pick a flow; scripts pass the term.\nDocumentation: ${docLink('flows')}`),
          handler: wrap(async (argv, app) => {
            app.requireInstance();
            const session = app.session || {};
            const progress = message => {
              if (!argv.json && !argv.get && (!argv.format || ['auto', 'pretty', 'styled'].includes(argv.format))) process.stderr.write(`${message}\n`);
            };
            if (!argv.content) {
              // Both flags exist only to tune the definition scan. Silently
              // ignoring one would look like it had been applied.
              const wrong = ['refresh', 'concurrency'].filter(name => argv[name] !== undefined);
              if (wrong.length) {
                throw errUsageHint(`--${wrong.join(' and --')} ${wrong.length > 1 ? 'apply' : 'applies'} only to --content, which reads flow definitions.`,
                  'Drop the flag to search names and descriptions, or add --content.');
              }
              const result = await searchFlowNames({ sdk: app.sdk, term: argv.term, limit: argv.limit });
              Object.defineProperty(result, '_formatted', { value: formatFlowNameSearch(result), enumerable: false });
              app.ok(result, { summary: `${result.match_count} flow(s) match "${result.term}" in name or description; ${result.searched.rows_scanned} row(s) read, no definitions downloaded. Use --content to search step and action text.` });
              return;
            }
            const result = await searchFlows({
              sdk: app.sdk, term: argv.term, refresh: argv.refresh === true, concurrency: argv.concurrency ?? 6,
              context: { profile: session.profileName, username: session.username, domain: session.domain, authMethod: session.profile?.auth_method },
              progress,
            });
            Object.defineProperty(result, '_formatted', { value: formatFlowSearch(result), enumerable: false });
            app.ok(result, { summary: `${result.match_count} matching line(s) in ${result.matching_flows} flow(s); ${result.coverage.decoded}/${result.coverage.inventoried} definitions decoded${result.coverage.complete_visible_inventory ? '' : '; PARTIAL/UNKNOWN coverage'}` });
          }),
        })
        .command({
          command: 'schemas',
          describe: 'Read live trigger catalog and input schemas',
          handler: wrap(async (_argv, app) => {
            app.requireInstance();
            const catalog = await readTriggerCatalog(app.sdk);
            for (const category of catalog.categories) {
              for (const trigger of category.triggers) {
                if (trigger.supported) trigger.inputs = await readTriggerInputDefinitions(app.sdk, trigger.sysId);
              }
            }
            for (const trigger of catalog.ungrouped) {
              if (trigger.supported) trigger.inputs = await readTriggerInputDefinitions(app.sdk, trigger.sysId);
            }
            const data = { ...catalog, structural_contract: 'Manifest keys and persistence shape are code-owned; trigger definitions and input metadata are instance-derived.' };
            data._formatted = [...catalog.categories.flatMap(c => c.triggers.map(t => `${c.name}: ${t.name} [${t.type}] ${t.supported ? 'supported' : 'not supported'}; inputs: ${(t.inputs || []).map(i => i.name + ':' + i.type).join(', ')}`)), ...catalog.ungrouped.map(t => `${t.name} [${t.type}] ungrouped${t.supported ? '; supported' : '; not supported'}; inputs: ${(t.inputs || []).map(i => i.name + ':' + i.type).join(', ')}`)].join('\n');
            app.ok(data, { summary: 'Live Flow trigger schemas' });
          }),
        })
        .command({
          command: 'catalog-variables [identifier]',
          describe: 'List a catalog item\'s variables for a Get Catalog Variables step',
          builder: (y) => y
            .option('catalog-item', { type: 'string', describe: 'Catalog item name or sys_id (the step\'s template_catalog_item)' })
            .option('scope', { type: 'string', describe: 'Transaction scope sys_id (default: the flow\'s own scope)' })
            .epilogue('Put both values on the step in a flow manifest. Create Catalog Task has the same two inputs;\n'
              + 'a service_catalog trigger has neither.\n'
              + '  { "type": "Get Catalog Variables", "inputs": { "requested_item": "{{Service Catalog_1.request_item}}",\n'
              + '    "template_catalog_item": "<catalog_item>", "catalog_variables": "<catalog_variables_input>" } }\n'
              + 'Labels, containers and rich text labels hold no answer, so they are named in layout_rows and left\n'
              + 'out, as in Flow Designer.'),
          handler: wrap(async (argv, app) => {
            app.requireInstance();
            const catalogItem = argv.catalogItem ?? argv['catalog-item'];
            if (!String(catalogItem || '').trim()) throw errUsage('--catalog-item <name or sys_id> is required: the catalog item whose variables to list');
            const identifier = await pickFlow(argv, app);
            if (identifier === undefined) return;
            const record = await resolveRecord(app.sdk, { table: 'sys_hub_flow', identifier, matchField: 'name', resource: 'Flow' });
            const flowId = unwrapSysId(record);
            // resolveRecord reads display values; sending `Global` as a
            // transaction scope is not a scope id. Prefer the raw value.
            const rawScope = record?.sys_scope && typeof record.sys_scope === 'object' ? record.sys_scope.value : record?.sys_scope;
            const flowScope = rawScope || 'global';
            const item = await resolveRecord(app.sdk, { table: 'sc_cat_item', identifier: catalogItem, matchField: 'name', resource: 'Catalog item', fields: ['sys_id', 'name'], fieldOption: null });
            const result = await readCatalogItemVariables(app.sdk, app.getEffectiveInstance(), flowId, unwrapSysId(item), { flowScope, scope: argv.scope || flowScope });
            const name = getStringField(item, 'name') || catalogItem;
            const summary = result.count
              ? `${result.count} catalog variable(s) on ${name}; catalog_variables input: ${result.catalog_variables_input}`
              : `No variables were readable on ${name}: the item has no active ones, or ACLs hide them.`;
            const lines = [summary, ...result.variables.map(v => `  ${v.name}  ${v.type}${v.mandatory ? ', mandatory' : ''}  ${v.label}`)];
            if (result.layout_rows.length) lines.push(`Layout only, left out: ${result.layout_rows.join(', ')}`);
            Object.defineProperty(result, '_formatted', { value: lines.join('\n'), enumerable: false });
            app.ok(result, { summary });
          }),
        })
        .command({
          command: 'list',
          aliases: ['ls'],
          describe: 'List flows',
          builder: (y) => y
            .option('query', { type: 'string', describe: 'Encoded query (e.g. "nameLIKEincident" or "active=true")' })
            .option('columns', { alias: ['c', 'fields'], type: 'string', describe: 'Comma-separated columns (e.g. "number,short_description")' })
            .option('limit', { alias: 'l', type: 'number', default: 50, describe: 'Max records' })
            .option('depth', {
              type: 'number',
              default: 2,
              describe: 'Expand nested subflows to this depth (1 = subflow names only, 2 = one level, 3+ = deeper)',
            }),
          handler: wrap(async (argv, app) => {
            app.requireInstance();
            const columns = argv.columns ? argv.columns.split(',') : ['name', 'active', 'description', 'sys_created_by', 'sys_updated_on'];
            const query = argv.query || '';

            // Interactive picker
            const picked = await interactiveList({
              app, table: 'sys_hub_flow', singular: 'flow', columns, limit: argv.limit, query, labelField: 'name',
              formatLabel: r => `${getStringField(r, 'active') === 'true' ? '🟢' : '🔴'} ${getStringField(r, 'name')}`,
              promptFn: app.promptFn,
            });
            if (picked === undefined) return; // user cancelled
            if (picked) {
              const inspection = await inspectFlow({
                adapter: flowInspectionAdapter(app),
                identifier: getStringField(picked, 'sys_id'),
                instanceURL: app.getEffectiveInstance(),
                depth: argv.depth,
              });
              return app.ok(inspection, {
                summary: `Flow: ${inspection.flow.name}`,
                breadcrumbs: [{ action: 'list', cmd: 'jsn flows list', description: 'Back to all flows' }],
              });
            }

            // Text/table fallback
            const params = new URLSearchParams();
            params.set('sysparm_limit', String(lookaheadLimit(argv.limit)));
            params.set('sysparm_display_value', 'all');
            params.set('sysparm_fields', ['sys_id', ...columns].join(','));
            const q = argv.query ? argv.query + '^ORDERBYDESCsys_updated_on' : 'ORDERBYDESCsys_updated_on';
            params.set('sysparm_query', q);
            const { records, cut, more } = cutList(await app.sdk.list('sys_hub_flow', params), argv.limit);
            app.ok({
              table: 'sys_hub_flow',
              count: records.length,
              columns,
              ...cut,
              records: records.map(r => formatRecordForDisplay(r, columns)),
              context: { instance_url: app.getEffectiveInstance() },
            }, { summary: `${records.length} flow(s)${more}` });
          }),
        })
        .command({
          command: 'executions',
          aliases: ['runs', 'contexts'],
          describe: 'Show Flow Designer executions from sys_flow_context, each with its age on the instance clock',
          builder: (y) => y
            .usage('Usage: jsn flows executions [show <context>] [options]')
            .epilogue("Every run carries age_seconds since it started, waiting_age_seconds while it is queued, waiting\n"
              + "or paused, and execution_age_seconds while it runs. Each is measured to the instance's clock, read\n"
              + 'from the same response and given as context.as_of (UTC) with context.clock instance, so no script\n'
              + "is needed to read the time. executions show <context> gives one run's age the same way, and\n"
              + 'jsn platform time prints the clock itself. In a single run, run_time is in milliseconds\n'
              + 'and run_time_seconds is the same time in seconds.')
            .command({
              command: 'show <context>',
              describe: 'Show one execution: its age on the instance clock, its version, reporting level and the failed step from sys_flow_log',
              builder: sub => sub.strict().positional('context', { type: 'string', describe: 'Execution sys_id (sys_flow_context)' }),
              handler: wrap(async (argv, app) => {
                app.requireInstance();
                const data = await showFlowExecution(app.sdk, argv.context);
                Object.defineProperty(data, '_formatted', { value: formatFlowExecution(data), enumerable: false });
                const { values_recorded: values, reporting } = data.step_data;
                app.ok(data, { summary: `${data.execution.name}: ${data.execution.state_label}; ${data.failed_steps.length} failed step(s) from ${data.log.count} Error row(s) in the flow log; reporting ${reporting ?? 'unknown'}, ${values ? 'inputs and outputs kept' : values === false ? 'no inputs or outputs kept' : 'inputs and outputs unknown'}` });
              }),
            })
            .option('query', { type: 'string', describe: 'Encoded query (e.g. "state=WAITING" or "source_record=<sys_id>")' })
            .option('record', { type: 'string', describe: 'Only executions for this source record sys_id' })
            .option('since', { type: 'string', describe: 'Only contexts created on or after a relative window (30m, 2h, 7d) or UTC date/time (YYYY-MM-DD[ HH:MM:SS])' })
            .option('until', { type: 'string', describe: 'Only contexts created on or before a relative window (30m, 2h, 7d) or UTC date/time (YYYY-MM-DD[ HH:MM:SS])' })
            .option('limit', { alias: 'l', type: 'number', default: 50, describe: 'Max executions' })
            .option('summary', { type: 'boolean', default: false, describe: 'Return local counts and duration metrics by flow' })
            .option('active', { type: 'boolean', default: false, describe: 'Only unfinished executions: queued, in progress, continue sync, waiting, paused or debugging' })
            .option('all', { type: 'boolean', default: false, describe: 'Compatibility flag; all states are now shown by default' }),
          handler: wrap(async (argv, app) => {
            app.requireInstance();
            const query = buildFlowContextQuery({
              record: argv.record,
              since: argv.since,
              until: argv.until,
              query: [argv.active && 'stateINQUEUED,IN_PROGRESS,CONTINUE_SYNC,WAITING,PAUSED,PAUSED_IN_DEBUG', argv.query].filter(Boolean).join('^'),
            });
            const fields = await discoverFlowContextFields(app.sdk);
            const params = new URLSearchParams();
            params.set('sysparm_query', query);
            // --summary measures a sample and says so; only the plain list can be cut.
            params.set('sysparm_limit', String(argv.summary ? argv.limit : lookaheadLimit(argv.limit)));
            params.set('sysparm_fields', [...fields].join(','));
            params.set('sysparm_display_value', 'all');
            const receipt = {};
            const { records, cut, more } = cutList(await app.sdk.list('sys_flow_context', params, { responseClock: receipt }), argv.limit);
            // Ages run to the instance's clock, read off the same response; this machine's clock only when it sent none.
            const instanceNow = instanceClock(receipt.date);
            const now = instanceNow || new Date();
            const executions = records.map(record => normalizeFlowContext(record, { now }));
            const sampledSummary = summarizeFlowContexts(executions);
            let executionSummary = sampledSummary;
            if (argv.summary) {
              const [totalCount, stats] = await Promise.all([
                app.sdk.aggregateCount('sys_flow_context', query).catch(() => null),
                app.sdk.aggregate('sys_flow_context', { query, groupBy: ['name', 'state'], count: true }).catch(() => null),
              ]);
              executionSummary = mergeFlowContextStats(stats?.groups || stats?.stats || [], sampledSummary, totalCount);
            }
            const data = {
              table: 'sys_flow_context',
              count: argv.summary ? executionSummary.total_count ?? executions.length : executions.length,
              sample_count: executions.length,
              query,
              fields: [...fields],
              field_mapping: aggregateFlowContextMappings(executions),
              missing_fields: [...new Set(executions.flatMap(execution => execution.missing_fields))],
              summary: executionSummary,
              executions: argv.summary ? undefined : executions,
              _formatted: argv.summary ? formatFlowContextSummary(executionSummary) : undefined,
              context: { instance_url: app.getEffectiveInstance(), timezone: 'UTC', as_of: utcStamp(now), clock: instanceNow ? 'instance' : 'local' },
              // Last, so CSV columns keep their places; a terminal lists no rows here, so the warning says read.
              ...(more && { ...cut, warnings: [`Only the first ${argv.limit} executions were read; raise --limit for the rest.`] }),
            };
            app.ok(data, { summary: argv.summary
              ? `${executionSummary.total_count ?? executions.length} matching flow execution(s), ${executions.length} sampled`
              : `${executions.length} flow execution(s)${more}; ages measured to ${utcStamp(now)} UTC on ${instanceNow ? 'the instance clock' : "this machine's clock (the instance sent no time)"}` });
          }),
        })
        .command({
          command: 'show [identifier]',
          aliases: ['get'],
          describe: 'Show flow details by name or sys_id',
          builder: (y) => y
            .option('depth', {
              type: 'number',
              default: 2,
              describe: 'Expand nested subflows to this depth (1 = subflow names only, 2 = one level, 3+ = deeper)',
            })
            .option('raw-payload', {
              type: 'boolean',
              default: false,
              describe: 'Include the raw ProcessFlow document (large; it duplicates the extracted steps)',
            }),
          handler: wrap(async (argv, app) => {
            const identifier = await pickFlow(argv, app);
            if (identifier === undefined) return;
            const inspection = await inspectFlow({
              adapter: flowInspectionAdapter(app),
              identifier,
              instanceURL: app.getEffectiveInstance(),
              depth: argv.depth,
              includePayload: argv.rawPayload === true,
            });
            app.ok(inspection, {
              summary: `Flow: ${inspection.flow.name}`,
              breadcrumbs: [
                { action: 'list', cmd: 'jsn flows list', description: 'Back to all flows' },
              ],
            });
          }),
        })
        .command({
          command: 'export [identifier]',
          describe: 'Export an existing flow or subflow into a replayable JSON manifest',
          builder: (y) => y
            .option('out', {
              alias: 'o',
              type: 'string',
              describe: 'Write the replayable JSON manifest to this file (ready for --data-file)',
            })
            .epilogue('Reads the flow definition via ProcessFlow API (read-only) and serializes it into a clean\n'
              + 'JSON manifest compatible with `jsn flows create --data-file` and `jsn flows update --data-file`.\n'
              + 'Unsupported trigger types or flow logic blocks are reported in `unsupported`\n'
              + 'and `warnings` rather than silently dropped.\n'
              + `Documentation: ${docLink('flows')}`),
          handler: wrap(async (argv, app) => {
            app.requireInstance();
            const identifier = await pickFlow(argv, app);
            if (identifier === undefined) return;
            const inspection = await app.sdk.inspectFlow(identifier);
            const exported = exportFlowToManifest(inspection);
            const outPath = argv.out ? String(argv.out).trim() : '';
            if (outPath) {
              fs.writeFileSync(outPath, `${JSON.stringify(exported.manifest, null, 2)}\n`, 'utf8');
            }
            const data = {
              ...exported,
              ...(outPath ? { written_to: outPath } : {}),
            };
            Object.defineProperty(data, '_formatted', {
              value: formatFlowExport(data),
              enumerable: false,
              configurable: true,
            });
            const warnNote = exported.warnings.length ? ` (${exported.warnings.length} warning${exported.warnings.length === 1 ? '' : 's'})` : '';
            const outNote = outPath ? ` -> ${outPath}` : '';
            app.ok(data, {
              summary: `Exported ${exported.flow.type} "${exported.flow.name}" (${exported.flow.id})${outNote}${warnNote}`,
              breadcrumbs: [
                { action: 'show', cmd: `jsn flows show ${exported.flow.id}`, description: 'Inspect the flow' },
              ],
            });
          }),
        })
        .command({
          command: 'publish [identifier]',
          aliases: ['activate'],
          describe: 'Publish (activate) a flow so it can actually run',
          builder: (y) => y
            .option('action', { type: 'boolean', default: false, describe: 'Treat the identifier as a custom action rather than a flow' })
            .option('yes', CONFIRM_FLAG)
            .option('timeout', { type: 'number', default: BACKGROUND_SCRIPT_TIMEOUT_SECONDS, describe: 'Seconds to wait; when the wait ends jsn cancels the script on the instance (Ctrl-C cancels it too)' }),
          handler: wrap(async (argv, app) => {
            app.requireInstance();
            const timeout = argv.timeout ?? BACKGROUND_SCRIPT_TIMEOUT_SECONDS;
            if (!Number.isInteger(timeout) || timeout < 1 || timeout > 14400) throw errUsage('--timeout must be a whole number of seconds from 1 to 14400. Nothing was published.');
            const identifier = await pickFlow(argv, app);
            if (identifier === undefined) return;
            const sysID = unwrapSysId(await resolveRecord(app.sdk, {
                table: argv.action ? 'sys_hub_action_type_definition' : 'sys_hub_flow',
                identifier,
                matchField: 'name',
                resource: argv.action ? 'Custom action' : 'Flow', partial: false,
              }));

            await assertMutationRecordScope(app, argv.action ? 'sys_hub_action_type_definition' : 'sys_hub_flow', sysID);
            await confirmDesignerMutation(argv, app, `Publish and activate ${argv.action ? 'action' : 'flow'} ${sysID}?`);
            if (!argv.action) {
              const lifecycle = await publishFlowLifecycle(app.sdk, app.getEffectiveInstance(), sysID);
              return app.ok(lifecycle, {
                summary: `Published ${sysID}; active=${lifecycle.active}; version=${lifecycle.version?.sys_id ?? lifecycle.version?.id ?? 'read back'}`,
                breadcrumbs: [{ action: 'status', cmd: `jsn flows status ${sysID}`, description: 'Verify the flow will run' }],
              });
            }
            const result = await publishFlows(app.sdk, [], [sysID], { timeout: timeout * 1000, timeoutFlag: '--timeout <seconds>' });

            const { summary, results, via } = result;
            const lines = results.map(r => `  ${r.status === 'success' ? '✅' : '❌'} ${r.flow_name ?? r.sys_id}: ${r.message ?? r.status}${r.errorMessage ? ` — ${r.errorMessage}` : ''}`);

            app.ok({ summary, results, via }, {
              summary: `Published ${summary.succeeded}/${summary.total} (via ${via})\n${lines.join('\n')}`,
              breadcrumbs: [{ action: 'status', cmd: `jsn flows status ${sysID}`, description: 'Verify the flow will run' }],
            });
            if (summary.failed > 0) process.exitCode = 1;
          }),
        })
        .command({
          command: 'status [identifier]',
          describe: 'Check whether a flow is actually able to run',
          handler: wrap(async (argv, app) => {
            app.requireInstance();
            const identifier = await pickFlow(argv, app);
            if (identifier === undefined) return;
            const sysID = unwrapSysId(await resolveRecord(app.sdk, {
              table: 'sys_hub_flow', identifier, matchField: 'name', resource: 'Flow',
            }));
            const status = await flowStatus(app.sdk, sysID);
            const warned = status.checks.some(check => check.warning);

            return app.ok(status, {
              summary: `${!status.ok ? '❌' : warned ? '⚠️' : '✅'} ${status.flow.name} (${status.flow.type})\n${renderChecks(status.checks)}`,
              breadcrumbs: status.ok && !warned ? [] : [{ action: 'publish', cmd: `jsn flows publish ${sysID}`, description: 'Publish this flow' }],
            });
          }),
        })
        .command({
          command: 'why <identifier>',
          extraPositionals: true, // `--record <table> <id>`: the id arrives as an extra word
          describe: 'Say why a flow did not run for one record (read-only)',
          builder: (y) => y
            .option('record', {
              type: 'string', array: true,
              describe: 'Record to explain as "<table>:<number|sys_id>" (or --record <table> <id>)',
            })
            .epilogue([
              'Read-only. Combines the flow runnability checks, the trigger table/condition and sys_flow_context executions for the record.',
              'The trigger condition is tested by the platform query engine with sys_id=<id>^<condition>; each ^NQ group is tested separately.',
              'Script conditions and CHANGESTO/CHANGESFROM/VALCHANGES operators describe things that cannot be proven against current state and are reported as untested.',
              'Example: jsn flows why "Facilities incident follow-up work order" --record incident:INC0000060 --json',
            ].join('\n')),
          handler: wrap(async (argv, app) => {
            app.requireInstance();
            if (!argv.record) throw errUsage('--record is required: pass --record <table>:<number|sys_id> (or --record "<table> <number|sys_id>").');
            const rawRecord = Array.isArray(argv.record) ? argv.record : [argv.record];
            const extra = argv._extraPositionals || [];
            const bareTable = rawRecord.length === 1 && typeof rawRecord[0] === 'string' && !/[:\s]/.test(rawRecord[0]);
            const recordInput = bareTable && extra.length === 1 ? [rawRecord[0], extra[0]] : argv.record;
            // After `--record <table> <id>` the last word is the record id, not part of the flow name.
            const stray = bareTable ? extra.slice(0, -1) : extra;
            if (stray.length) throw errUsage(`Unexpected argument${stray.length > 1 ? 's' : ''}: ${stray.join(' ')}. Quote a flow name that has spaces: "${[argv.identifier, ...stray].join(' ')}".`);
            const identifier = await pickFlow(argv, app);
            if (identifier === undefined) return;
            const record = parseRecordArgument(recordInput);
            const data = await flowWhy(app.sdk, {
              flowIdentifier: identifier,
              recordTable: record.table,
              recordIdentifier: record.identifier,
            });
            const human = [FormatAuto, FormatStyled].includes(app.output.getFormat());
            return app.ok(human ? { ...data, _formatted: formatFlowWhy(data) } : data, {
              summary: `${data.verdict.replaceAll('_', ' ')}: ${data.flow.name || data.flow.sys_id} on ${record.table} ${data.record.label}`,
              breadcrumbs: [
                { action: 'status', cmd: `jsn flows status ${data.flow.sys_id}`, description: 'Check the flow runnability gates' },
                { action: 'executions', cmd: `jsn flows executions --record ${data.record.sys_id}`, description: 'List all flow executions for this record' },
              ],
            });
          }),
        })
        .command({
          command: 'test [identifier]',
          describe: 'Execute a record-triggered flow against one record, or a subflow with --inputs (may cause side effects)',
          builder: (y) => y
            .option('record', { type: 'string', describe: 'Trigger record sys_id to test against (flows)' })
            .option('inputs', { type: 'string', describe: 'Subflow inputs as inline JSON object' })
            .option('inputs-file', { type: 'string', describe: 'Read subflow inputs JSON object from a file' })
            .option('yes', CONFIRM_FLAG),
          handler: wrap(async (argv, app) => {
            app.requireInstance();
            const inputsFile = argv.inputsFile ?? argv['inputs-file'];
            if (argv.inputs !== undefined && inputsFile !== undefined) {
              throw errUsage('Pass either --inputs or --inputs-file, not both.');
            }
            let inputs;
            if (argv.inputs !== undefined || inputsFile !== undefined) {
              try {
                const raw = inputsFile ? fs.readFileSync(inputsFile, 'utf8') : argv.inputs;
                inputs = JSON.parse(raw.charCodeAt?.(0) === 0xFEFF ? raw.slice(1) : raw);
              } catch (error) {
                throw errUsage(`Invalid subflow --inputs JSON: ${error.message}`);
              }
              if (!inputs || typeof inputs !== 'object' || Array.isArray(inputs)) {
                throw errUsage('--inputs must be a JSON object.');
              }
              if (argv.record !== undefined) {
                throw errUsage('Cannot combine --record with --inputs or --inputs-file.');
              }
            }
            const identifier = await pickFlow(argv, app);
            if (identifier === undefined) return;
            argv.identifier = identifier;
            let result;
            if (inputs !== undefined) {
              await confirmDesignerMutation(argv, app, `Execute subflow test for ${identifier}; actions may cause side effects`);
              result = await testFlow(app.sdk, app.getEffectiveInstance(), identifier, { inputs });
            } else if (argv.record !== undefined) {
              await confirmDesignerMutation(argv, app, `Execute flow test for ${identifier} against record ${argv.record}; actions may cause side effects`);
              result = await testFlow(app.sdk, app.getEffectiveInstance(), identifier, argv.record);
            } else {
              const target = await resolveRecord(app.sdk, { table: 'sys_hub_flow', identifier, matchField: 'name', resource: 'Flow', fields: ['name', 'type'] });
              if (getStringField(target, 'type').toLowerCase() === 'subflow') {
                await confirmDesignerMutation(argv, app, `Execute subflow test for ${identifier}; actions may cause side effects`);
                result = await testFlow(app.sdk, app.getEffectiveInstance(), identifier, { inputs: {} });
              } else {
                const record = await guidedFlowTestRecord(argv, app);
                if (record === undefined) return;
                await confirmDesignerMutation(argv, app, `Execute flow test for ${identifier} against record ${record}; actions may cause side effects`);
                result = await testFlow(app.sdk, app.getEffectiveInstance(), identifier, record);
              }
            }
            const isSubflow = result.flow?.type === 'subflow';
            const outputsNote = isSubflow && result.outputs && Object.keys(result.outputs).length
              ? `; outputs: ${JSON.stringify(result.outputs)}`
              : '';
            const label = isSubflow ? 'Subflow' : 'Flow';
            app.ok(result, {
              summary: result.status === 'completed'
                ? `${label} test completed (${result.success ? 'success' : 'failed'})${outputsNote}`
                : `${label} test accepted for execution${result.context_id ? ` (context ${result.context_id})` : ''}`,
            });
            if (result.success === false) process.exitCode = 1;
          }),
        })
        .command({
          command: 'doctor',
          describe: 'Check whether this instance can publish flows at all',
          handler: wrap(async (_argv, app) => {
            app.requireInstance();
            const report = await publishDoctor(app.sdk);
            const hint = report.ok
              ? ''
              : '\n\nFlow publishing is unavailable. Deploys may report success while leaving flows inert.';
            return app.ok(report, {
              summary: `${report.ok ? '✅' : '❌'} Flow publishing\n${renderChecks(report.checks)}${hint}`,
            });
          }),
        })
        .command({
          command: 'clone [identifier]',
          aliases: ['copy'],
          describe: 'Duplicate a supported inactive Draft through native Designer copy',
          builder: y => y
            .option('name', { type: 'string', describe: 'New unique name; required in automation, defaults to source name + copy interactively' })
            .option('yes', CONFIRM_FLAG)
            .epilogue('Same source scope and security/domain policy. Never publishes, activates or executes.\n'
              + 'Select an aligned named in-progress update set first. Unsupported graph categories fail before allocation.\n'
              + 'Live acceptance is pending. Partial failures retain the new identity; reconcile before retrying.'),
          handler: wrap(async (argv, app) => {
            app.requireInstance();
            const identifier = await pickFlow(argv, app);
            if (identifier === undefined) return;
            if (app.mutationContext?.verified) {
              const source = await resolveRecord(app.sdk, { table: 'sys_hub_flow', identifier, matchField: 'name', resource: 'Flow', partial: false });
              assertMutationScope(app.mutationContext, source.sys_scope, 'Flow clone source');
            }
            const plan = await prepareFlowClone(app.sdk, app.getEffectiveInstance(), identifier, { ...argv, interactive: canUsePicker(app, argv) });
            assertMutationScope(app.mutationContext, plan.scope, 'Flow clone');
            await confirmDesignerMutation(argv, app,
              `Clone ${plan.source.name} (${plan.source.id}) as ${JSON.stringify(plan.name)} in ${plan.scope}; inactive Draft, source unchanged`,
              ['flows', 'clone', plan.source.id, '--name', plan.name]);
            const result = await cloneFlow(app.sdk, app.getEffectiveInstance(), plan);
            return app.ok(result, { summary: `Cloned inactive Draft ${result.flow.name} (${result.flow.id}); source unchanged; capture verified`,
              breadcrumbs: [{ action: 'show', cmd: `jsn flows show ${result.flow.id}`, description: 'Inspect the cloned Draft' }] });
          }),
        })
        .command({
          command: 'create',
          describe: 'Create a draft flow from a JSON manifest or guided prompts',
          builder: (y) => y
            .option('data', { type: 'string', describe: 'Flow manifest as inline JSON' })
            .option('data-file', { type: 'string', describe: 'Read the flow manifest from a JSON file' })
            .option('scope', { type: 'string', describe: 'Transaction scope sys_id or global for the guided picker' })
            .epilogue('Manifest structure is code-owned. Use `jsn flows schemas` for trigger and input schemas, and\n'
              + '`jsn actions action-type-schema --id <actionTypeId> --scope <scopeId>` for provider action inputs.\n'
              + 'A complete manifest, with a later step using an earlier one:\n'
              + `${FLOW_MANIFEST_EXAMPLE}\n`
              + 'Orders are unique across `actions`, `logic` and `subflows`. Use a step\'s output with\n'
              + '`{{step_<order>.<output>}}`, or `{{<Step Name>_1.<output>}}` when one step has that name. An If\n'
              + 'condition is a pill followed directly by an encoded-query operator. A pill or condition that does\n'
              + 'not resolve is refused before anything is written, and the pills that do are listed. If creation\n'
              + 'fails part way, the draft is removed, or the command that deletes it is printed.\n'
              + 'A trigger condition is an encoded query: join terms with ^ (and) or ^OR (or). A record_update or\n'
              + 'record_create_or_update trigger can also test a change: stateVALCHANGES (any change),\n'
              + 'stateCHANGESFROM1 or stateCHANGESTO6, as in "stateCHANGESTO6^priority=1".\n'
              + 'For template_value inputs (e.g. Update Record `values` / "Fields"), supply either a ServiceNow\n'
              + 'encoded-query string ("work_notes=Note^description=Text") or a flat key-value object\n'
              + '({"work_notes": "Note", "description": "Text"}). Record-trigger data pills use\n'
              + '`{{<TriggerName>_1.<output>}}` (for example `{{Created or Updated_1.current}}`).\n'
              + 'A `flowVariables` array (`{name, label, type, order, mandatory, readonly}`) is written in the same\n'
              + 'creation patch as the trigger and actions and verified on read-back.\n'
              + 'To create a subflow, use `jsn flows subflows create`.'),
          handler: wrap(async (argv, app) => {
            app.requireInstance();
            const dataFile = argv.dataFile ?? argv['data-file'];
            let manifest;
            if (!hasDefinitionData(argv)) manifest = await guidedFlowCreate(argv, app);
            else try {
              const raw = dataFile ? fs.readFileSync(dataFile, 'utf8') : argv.data;
              manifest = exportForCreate(JSON.parse(raw.charCodeAt?.(0) === 0xFEFF ? raw.slice(1) : raw));
            } catch (error) {
              throw new Error(`Invalid flow manifest JSON: ${error.message}`, { cause: error });
            }
            assertMutationScope(app.mutationContext, manifest.scope, 'Flow creation manifest');
            const result = await createFlowFromManifest(app.sdk, app.getEffectiveInstance(), manifest, {
              readUpdateSet: () => readCurrentUpdateSet(app.sdk),
              ensureCapture: intended => alignUpdateSetCapture(app.sdk, intended),
            });
            const captureNote = result.update_set_capture && result.update_set_capture.status !== 'captured'
              && (result.update_set_capture.available || result.update_set_capture.verification_failed)
              ? `; WARNING: update-set capture ${result.update_set_capture.status}${result.update_set_capture.diagnosis ? ` (${result.update_set_capture.diagnosis})` : ''}`
              : '';
            const reach = await childTables(app.sdk, result.processflow, result.flow.id);
            app.ok({ ...result, trigger_guidance: triggerGuidance(result.trigger), ...(reach ? { child_tables: reach } : {}) }, {
              omit: ['processflow', 'payload', 'inputs', 'outputs'],
              summary: `Created draft flow "${result.flow.name}" (${result.flow.id}) with trigger ${result.trigger?.type ?? 'unknown'} (${result.trigger?.id ?? 'no trigger id'}) without activation${captureNote}${leaseNote(result)}${reach ? `. ${reach.message}` : ''}`,
              breadcrumbs: [{ action: 'show', cmd: `jsn flows show ${result.flow.id}`, description: 'Inspect the draft flow' }],
            });
          }),
        })
        .command({
          command: 'update [identifier]',
          aliases: ['edit'],
          describe: 'Update a draft, or a published flow that reports write access',
          builder: (y) => y
            .option('data', { type: 'string', describe: 'Update manifest as inline JSON' })
            .option('data-file', { type: 'string', describe: 'Read the update manifest from a JSON file' })
            .option('preview', { type: 'boolean', default: false, describe: 'Validate and show exact before/after input values without saving or versioning' })
            .option('yes', confirmFlag(argv => !argv.preview))
            .epilogue('Takes the manifest `jsn flows export` prints and writes only what differs from the saved flow:\n\n'
              + '  jsn flows export <flow> --out flow.json\n'
              + '  jsn flows update <flow> --data-file flow.json --preview\n'
              + '  jsn flows update <flow> --data-file flow.json\n\n'
              + 'An unchanged export writes nothing. A manifest may also hold just the changes. A saved step is\n'
              + 'found by its order, or by its exported type when only one step has it; an order no step has\n'
              + 'adds a step. Steps left out are kept: remove one with "deleteSteps": [3]. This edits the flow\n'
              + 'from the `jsn flows create --help` example, changing three parts and adding step 4:\n\n'
              + `${FLOW_UPDATE_EXAMPLE}\n\n`
              + 'The flow\'s name, description, type and runAs are not editable here.\n'
              + 'Editable: any supported trigger family\'s declared inputs (`trigger.inputs`), plus the\n'
              + 'record trigger table/condition shortcuts (`jsn flows create --help` shows how to write a\n'
              + 'condition); changing the trigger family is refused because it would replace the trigger\n'
              + 'instance. Action inputs/inserts/deletes,\n'
              + 'subflow steps (`subflows`: append a new one after the last step, update an existing one by\n'
              + 'its order, or place a new one at an occupied order with `insert: true` to shift later steps up),\n'
              + 'flow variables,\n'
              + 'Flow Logic (If/Else If/Else, Try/Catch, For Each, Do the following until,\n'
              + 'Do the following in Parallel, Make a decision, Set Flow Variables, End Flow, Wait for a\n'
              + 'duration of time), error handling, and stage placement (add a stage, or move flow steps onto\n'
              + 'one with componentIndexes). A service_catalog trigger takes no catalog item: put it on a Get\n'
              + 'Catalog Variables step (see `jsn flows catalog-variables`). A published flow is edited as its working\n'
              + 'definition; the published snapshot and runtime pointers must stay unchanged, and the command\n'
              + 'fails loudly if they do not. A flow without write access is refused before any lock or\n'
              + 'content write, naming the permission. Subflows support inputs/outputs and Assign Subflow Outputs. Never publishes or\n'
              + 'executes; omitted values are preserved.\n'
              + 'Live schemas: `jsn flows schemas` and `jsn actions action-type-schema --id <actionTypeId>\n'
              + '--scope <scopeId>`.'),
          handler: wrap(async (argv, app) => {
            app.requireInstance();
            const dataFile = argv.dataFile ?? argv['data-file'];
            // No lifecycle filter: published flows are editable when their own
            // definition reports write access, and a non-writable target is
            // refused with a permission message rather than a lifecycle label.
            const identifier = await pickFlow(argv, app);
            if (identifier === undefined) return;
            argv.identifier = identifier;
            let manifest;
            if (!hasDefinitionData(argv)) manifest = await guidedFlowEdit(argv, app);
            else try {
              const raw = dataFile ? fs.readFileSync(dataFile, 'utf8') : argv.data;
              manifest = unwrapFlowExport(JSON.parse(raw.charCodeAt?.(0) === 0xFEFF ? raw.slice(1) : raw));
            } catch (error) {
              throw new Error(`Invalid flow update manifest JSON: ${error.message}`, { cause: error });
            }
            if (!argv.preview && app.mutationContext?.verified) {
              const target = await resolveRecord(app.sdk, { table: 'sys_hub_flow', identifier, matchField: 'name', resource: 'Flow', partial: false });
              assertMutationScope(app.mutationContext, target.sys_scope, 'Flow update target');
              if (manifest.scope !== undefined) assertMutationScope(app.mutationContext, manifest.scope, 'Flow update manifest');
            }
            if (!argv.preview) await confirmDesignerMutation(argv, app, `Update flow ${identifier}; unspecified components and inputs are preserved. A published flow is edited as its working definition: the published snapshot must stay unchanged.`);
            const result = await updateFlowFromManifest(app.sdk, app.getEffectiveInstance(), argv.identifier, manifest, {
              preview: argv.preview,
              readUpdateSet: () => readCurrentUpdateSet(app.sdk),
              ensureCapture: intended => alignUpdateSetCapture(app.sdk, intended),
            });
            const diff = result.changes.map(change => `${change.component}${change.order ? ` ${change.order}` : ''}.${change.input}: ${JSON.stringify(change.before)} -> ${JSON.stringify(change.after)}`).join('\n');
            const state = `${result.flow.status}${result.flow.active ? ', active' : ''}`;
            const preservation = result.lifecycle?.published && !result.preview
              ? `; published snapshot ${result.runtime_preservation?.before?.published_definition?.snapshot_id ?? ''} unchanged`
              : '';
            const captureNote = !result.preview && result.update_set_capture && result.update_set_capture.status !== 'captured'
              && (result.update_set_capture.available || result.update_set_capture.verification_failed)
              ? `; WARNING: update-set capture ${result.update_set_capture.status}${result.update_set_capture.diagnosis ? ` (${result.update_set_capture.diagnosis})` : ''}`
              : '';
            const keptNote = result.kept_steps?.length ? `. Kept ${result.kept_steps.length} step(s) the manifest leaves out (order ${result.kept_steps.map(step => step.order).join(', ')}); list them in deleteSteps to remove them` : '';
            const keptValues = result.kept_values?.length ? `. Kept values the manifest leaves out: ${result.kept_values.join(', ')}` : '';
            // A preview's changes are not saved yet, so only a saved or unchanged flow is judged.
            const reach = result.processflow && (!result.preview || result.unchanged) ? await childTables(app.sdk, result.processflow, result.flow.id) : null;
            return app.ok({ ...result, ...(reach ? { child_tables: reach } : {}), _formatted: [diff || (result.unchanged ? 'No changes' : ''), `${keptNote}${keptValues}`.slice(2), reach?.message].filter(Boolean).join('\n') }, {
              omit: ['processflow', 'payload'],
              summary: result.unchanged
                ? `Flow "${result.flow.name}" (${result.flow.id}) ${keptNote || keptValues ? 'holds every value in' : 'already matches'} the manifest; nothing written${keptNote}${keptValues}`
                : `${result.preview ? 'Preview for' : 'Updated'} flow "${result.flow.name}" (${result.flow.id}) in state ${state}${preservation} without activation${captureNote}${keptNote}${keptValues}`,
              breadcrumbs: [{ action: 'show', cmd: `jsn flows show ${result.flow.id}`, description: 'Inspect the updated flow' }],
            });
          }),
        })
        .command({
          command: 'unlock [identifier]',
          describe: 'Release this user\'s stale safe-edit lease after a failed update',
          builder: (y) => y
            .option('yes', CONFIRM_FLAG)
            .epilogue('Recovery for an orphaned lease left by a failed update: the provider only releases the calling\n'
              + 'user\'s own session, the before/after canUserEdit and currentEditor values are printed, and an\n'
              + 'unconfirmed release fails instead of reporting success. Does not edit content, publish, or touch\n'
              + 'another user\'s session.'),
          handler: wrap(async (argv, app) => {
            app.requireInstance();
            const identifier = await pickFlow(argv, app);
            if (identifier === undefined) return;
            const sysID = unwrapSysId(await resolveRecord(app.sdk, {
              table: 'sys_hub_flow', identifier, matchField: 'name', resource: 'Flow', partial: false,
            }));
            await confirmDesignerMutation(argv, app, `Release your Flow Designer safe-edit session on flow ${identifier}? If this flow is open in Flow Designer, that editor's next save will fail.`);
            const result = await releaseOwnFlowSafeEdit(app.sdk, app.getEffectiveInstance(), sysID);
            const state = status => `canUserEdit=${status.canUserEdit}, currentEditor=${JSON.stringify(status.currentEditor ?? null)}`;
            return app.ok({ ...result, flow: { id: sysID, name: identifier } }, {
              summary: result.released
                ? `Released this user's safe edit session on flow ${identifier} (${sysID}): ${state(result.before)} -> ${state(result.after)}`
                : `No safe edit session to release on flow ${identifier} (${sysID}): ${state(result.before)}`,
              breadcrumbs: result.released
                ? [{ action: 'update', cmd: `jsn flows update ${sysID}`, description: 'Retry the edit' }]
                : [{ action: 'show', cmd: `jsn flows show ${sysID}`, description: 'Inspect the flow' }],
            });
          }),
        })
        .command({
          command: 'settings [identifier]',
          describe: 'Show or set a flow\'s reporting and logging levels and who it runs as (preview by default)',
          builder: (y) => y
            .option('reporting', { type: 'string', describe: 'Reporting level: OFF, BASIC, FULL or TRACE' })
            .option('logging', { type: 'string', describe: 'Logging level: DEBUG, INFO, WARN or ERROR' })
            .option('run-as', { type: 'string', describe: 'Run the flow as user (the user who started it) or system (the system user)' })
            .option('action', { type: 'boolean', default: false, describe: 'Target a custom action instead of a flow' })
            .option('yes', { type: 'boolean', default: false, describe: 'Write the change; without it nothing is written' })
            .epilogue('Reads and writes the flow\'s one sys_flow_execution_setting row (source = the flow), which\n'
              + 'overrides com.snc.process_flow.reporting.level for that flow, as Workflow Studio\'s Reporting\n'
              + 'settings do. With no level given it shows the current row. --yes creates or updates only the\n'
              + 'fields that change, then reads the row back; an unconfirmed write exits 1. A subflow or action\n'
              + 'called from a flow runs at the parent flow\'s setting.\n'
              + '--run-as sets the flow record\'s run_as, Flow Designer\'s Run As property: user (the default) runs\n'
              + 'it as the user who started it, within that user\'s access; system runs it as the system user. That\n'
              + 'write is captured in an update set, so it needs the intended scope and update set, as flows update\n'
              + 'does. A published flow runs its published snapshot, which takes the new value only when the flow\'s\n'
              + 'steps are next saved and it is published; the output says so. Inbound email flows always run as\n'
              + 'the user who started them.'),
          handler: wrap(async (argv, app) => {
            app.requireInstance();
            const requested = requestedLevels(argv);
            const runAs = requestedRunAs(argv);
            if (runAs && argv.action) throw errUsage('--run-as applies to flows and subflows, not custom actions. Nothing was written.');
            const identifier = await pickFlow(argv, app);
            if (identifier === undefined) return;
            const table = argv.action ? 'sys_hub_action_type_definition' : 'sys_hub_flow';
            const record = await resolveRecord(app.sdk, { table, identifier, matchField: 'name', resource: argv.action ? 'Action' : 'Flow', fields: ['name', 'type', 'sys_scope'], partial: !Object.keys(requested).length && !runAs });
            if (runAs && argv.yes && app.mutationContext?.verified) assertMutationScope(app.mutationContext, record.sys_scope, 'Flow run-as target');
            const flow = { sys_id: unwrapSysId(record), name: getStringField(record, 'name'), type: argv.action ? 'action' : (getStringField(record, 'type').toLowerCase() || 'flow'), table };
            const data = await setFlowSettings(app.sdk, { flow, requested, runAs, write: argv.yes, rerunFlags: [...(argv.action ? ['--action'] : []), ...(runAs ? ['expect-scope', 'expect-update-set'].filter(flag => argv[flag]).flatMap(flag => [`--${flag}`, quoteShellArg(String(argv[flag]))]) : [])] });
            Object.defineProperty(data, '_formatted', { value: formatFlowSettings(data), enumerable: false });
            app.ok(data, { summary: flowSettingsSummary(data),
              breadcrumbs: data.rerun ? [{ action: 'write', cmd: data.rerun, description: 'Write this change' }] : [] });
            if (data.written && !data.verified) process.exitCode = 1;
          }),
        })
        .command({
          command: 'delete [identifier]',
          describe: 'Delete a flow and everything that belongs to it',
          builder: y => y.option('yes', CONFIRM_FLAG),
          handler: wrap(async (argv, app) => {
            app.requireInstance();
            const identifier = await pickFlow(argv, app);
            if (identifier === undefined) return;
            const sysID = unwrapSysId(await resolveRecord(app.sdk, {
              table: 'sys_hub_flow', identifier, matchField: 'name', resource: 'Flow', partial: false,
            }));
            const [flow] = await app.sdk.list('sys_hub_flow', new URLSearchParams({
              sysparm_query: `sys_id=${sysID}`,
              sysparm_display_value: 'all',
              sysparm_fields: 'sys_id,name,status,active,sys_scope',
              sysparm_limit: '1',
            }));
            if (!flow) throw errUsage(`Flow ${identifier} (${sysID}) was not found`);
            assertMutationScope(app.mutationContext, flow.sys_scope, 'Flow deletion target');
            const name = getStringField(flow, 'name');
            const active = getStringField(flow, 'active') === 'true';
            const counted = async () => {
              const counts = {};
              for (const { table, query } of FLOW_OWNED_TABLES) {
                counts[table] = await app.sdk.aggregateCount(table, query(sysID)).catch(() => null);
              }
              return counts;
            };
            const before = await counted();
            const scopeName = getStringField(flow, 'sys_scope');
            await confirmDesignerMutation(argv, app, `Delete flow "${name}" (${sysID})${active ? ', which is ACTIVE' : ''} and ${describeOwned(before)}? This cannot be undone.`);
            try {
              await app.sdk.delete('sys_hub_flow', sysID);
            } catch (error) {
              // The provider only deletes flows in the session's application scope.
              if (/\b403\b|forbidden/i.test(error.message || '')) {
                throw new AppError(CodeForbidden, `Flow "${name}" is in application scope ${scopeName ? `"${scopeName}"` : 'another scope'}; the provider refused the delete with HTTP 403. Switch to that scope first (jsn scopes), then retry. No delete was applied.`);
              }
              throw error;
            }
            const [stillThere] = await app.sdk.list('sys_hub_flow', new URLSearchParams({
              sysparm_query: `sys_id=${sysID}`, sysparm_fields: 'sys_id', sysparm_limit: '1',
            }));
            if (stillThere) throw new AppError(CodeAPI, `Flow ${sysID} is still present after the delete request; nothing is reported as removed`);
            const remaining = await counted();
            const orphans = Object.entries(remaining).filter(([, count]) => count);
            const removedText = describeOwned(before);
            return app.ok({ flow: { id: sysID, name, active }, removed: before, remaining }, {
              summary: `Deleted flow "${name}" (${sysID})${removedText === 'nothing' ? '' : ` with ${removedText}`}${orphans.length ? `; ${orphans.map(([table, count]) => `${count} ${table} row(s) remain`).join(', ')}` : ''}`,
              breadcrumbs: [{ action: 'list', cmd: 'jsn flows list', description: 'List the remaining flows' }],
            });
          }),
        })
        .command({
          command: 'triggers <action>',
          describe: 'Manage Flow Designer reusable triggers (sys_hub_trigger_template)',
          builder: ty => ty
            .command({
              command: 'list',
              aliases: ['ls'],
              describe: 'List Flow Designer reusable triggers',
              builder: y => y
                .option('query', { alias: 'q', type: 'string', default: '', describe: 'Encoded query' })
                .option('limit', { alias: 'l', type: 'number', default: 50, describe: 'Max records' }),
              handler: wrap(async (argv, app) => {
                app.requireInstance();
                const rows = await listFlowTriggers(app.sdk, { query: argv.query, limit: argv.limit });
                app.ok({ count: rows.length, triggers: rows }, {
                  summary: `${rows.length} reusable trigger(s)`,
                });
              }),
            })
            .command({
              command: 'show <identifier>',
              aliases: ['get'],
              describe: 'Show a Flow Designer reusable trigger by name or sys_id',
              builder: y => y.positional('identifier', { type: 'string', describe: 'Trigger name or sys_id' }),
              handler: wrap(async (argv, app) => {
                app.requireInstance();
                const trigger = await readFlowTrigger(app.sdk, app.getEffectiveInstance(), argv.identifier);
                app.ok({ trigger }, {
                  summary: `Trigger "${trigger.name}" (${trigger.id}) — ${trigger.state || 'unknown'}`,
                });
              }),
            })
            .command({
              command: 'create',
              describe: 'Create a Flow Designer reusable trigger from JSON manifest or flags',
              builder: y => y
                .option('data', { type: 'string', describe: 'Trigger manifest as inline JSON' })
                .option('data-file', { type: 'string', describe: 'Read trigger manifest from a JSON file' })
                .option('name', { type: 'string', describe: 'Trigger name' })
                .option('type', { type: 'string', default: 'record_create', describe: 'Base trigger type (record_create, record_update, record_create_or_update)' })
                .option('table', { type: 'string', describe: 'Target table name (used when --publish is set)' })
                .option('condition', { type: 'string', default: '', describe: 'Encoded query condition' })
                .option('scope', { type: 'string', describe: 'Application scope (default: global)' })
                .option('publish', { type: 'boolean', default: false, describe: 'Publish immediately after creation' }),
              handler: wrap(async (argv, app) => {
                app.requireInstance();
                const dataFile = argv.dataFile ?? argv['data-file'];
                let manifest;
                if (argv.data || dataFile) {
                  manifest = JSON.parse(dataFile ? fs.readFileSync(dataFile, 'utf8') : argv.data);
                } else {
                  manifest = {
                    name: argv.name,
                    type: argv.type,
                    table: argv.table,
                    condition: argv.condition,
                    scope: argv.scope,
                    publish: argv.publish,
                  };
                }
                // An explicit --scope is the transaction scope the guard proved; a manifest or the Global default is checked here.
                if (argv.data || dataFile || argv.scope === undefined) assertMutationScope(app.mutationContext, manifest.scope || 'global', 'Trigger manifest');
                const trigger = await createFlowTrigger(app.sdk, app.getEffectiveInstance(), manifest);
                app.ok({ trigger }, {
                  summary: `${trigger.state === 'published' ? 'Created and published' : 'Created draft'} trigger "${trigger.name}" (${trigger.id})`,
                });
              }),
            })
            .command({
              command: 'publish <identifier>',
              describe: 'Publish a Flow Designer reusable trigger',
              builder: y => y
                .positional('identifier', { type: 'string', describe: 'Trigger name or sys_id' })
                .option('table', { type: 'string', describe: 'Target table name' })
                .option('condition', { type: 'string', describe: 'Encoded query condition' }),
              handler: wrap(async (argv, app) => {
                app.requireInstance();
                const id = await resolveFlowTriggerId(app.sdk, argv.identifier);
                await assertMutationRecordScope(app, 'sys_hub_trigger_template', id);
                const trigger = await publishFlowTrigger(app.sdk, app.getEffectiveInstance(), id, {
                  table: argv.table,
                  condition: argv.condition,
                });
                app.ok({ trigger }, {
                  summary: `Published trigger "${trigger.name}" (${trigger.id}) -> publishedTriggerId ${trigger.publishedTriggerId || 'unknown'}`,
                });
              }),
            })
            .demandCommand(1, 'Specify a triggers action: list, show, create, or publish'),
        })
        .command({
          command: 'subflows <action>',
          describe: 'Create Flow Designer subflows (sys_hub_flow type=subflow)',
          builder: sy => sy
            .command({
              command: 'create',
              describe: 'Create a draft subflow from a JSON manifest (no trigger; supports inputs, outputs, and assign subflow outputs)',
              builder: y => y
                .option('data', { type: 'string', describe: 'Subflow manifest as inline JSON' })
                .option('data-file', { type: 'string', describe: 'Read the subflow manifest from a JSON file' })
                .option('scope', { type: 'string', describe: 'Application scope sys_id or global (used when manifest.scope is omitted)' })
                .epilogue('Subflow manifests forbid `trigger` (hard error if present) and support optional `inputs` / `outputs`\n'
                  + 'arrays (each entry needs `name`), `assign subflow outputs` actions (`values: {...}`), and\n'
                  + '`{{subflow.<inputName>}}` input pills.'),
              handler: wrap(async (argv, app) => {
                app.requireInstance();
                const dataFile = argv.dataFile ?? argv['data-file'];
                if (!argv.data && !dataFile) {
                  throw errUsage('Provide a subflow manifest with --data <json> or --data-file <path>.');
                }
                let manifest;
                try {
                  const raw = dataFile ? fs.readFileSync(dataFile, 'utf8') : argv.data;
                  manifest = exportForCreate(JSON.parse(raw.charCodeAt?.(0) === 0xFEFF ? raw.slice(1) : raw));
                } catch (error) {
                  throw new Error(`Invalid subflow manifest JSON: ${error.message}`, { cause: error });
                }
                if (manifest.type !== undefined && String(manifest.type).toLowerCase() !== 'subflow') {
                  throw errUsage(`jsn flows subflows create only accepts type "subflow" (got "${manifest.type}").`);
                }
                manifest = {
                  ...manifest,
                  type: 'subflow',
                  ...(manifest.scope === undefined && argv.scope ? { scope: argv.scope } : {}),
                };
                assertMutationScope(app.mutationContext, manifest.scope, 'Subflow creation manifest');
                const result = await createFlowFromManifest(app.sdk, app.getEffectiveInstance(), manifest, {
                  readUpdateSet: () => readCurrentUpdateSet(app.sdk),
                  ensureCapture: intended => alignUpdateSetCapture(app.sdk, intended),
                });
                const captureNote = result.update_set_capture && result.update_set_capture.status !== 'captured'
                  && (result.update_set_capture.available || result.update_set_capture.verification_failed)
                  ? `; WARNING: update-set capture ${result.update_set_capture.status}${result.update_set_capture.diagnosis ? ` (${result.update_set_capture.diagnosis})` : ''}`
                  : '';
                app.ok({ ...result }, {
                  omit: ['processflow', 'payload'],
                  summary: `Created draft subflow "${result.flow.name}" (${result.flow.id}) without activation${captureNote}${leaseNote(result)}`,
                  breadcrumbs: [{ action: 'show', cmd: `jsn flows show ${result.flow.id}`, description: 'Inspect the draft subflow' }],
                });
              }),
            })
            .demandCommand(1, 'Specify a subflows action: create'),
        })
        .epilogue('Run "jsn flows <command> --help" for details. In a terminal you can omit the target and pick\n'
          + `one; scripts use explicit identifiers and manifests.\nDocumentation: ${docLink('flows')}`);
    },
    handler: wrap(async (_argv, app) => {
      const summary = 'Manage Flow Designer flows from the sys_hub_flow table. Flow structure comes from the ProcessFlow API, so V1, V2 and subflow definitions all render in full.';
      app.ok({
        commands: FLOW_COMMANDS.map(command => command.name),
        _formatted: formatCommandList({
          title: summary,
          commands: FLOW_COMMANDS,
          footer: 'Run "jsn flows <command> --help" for details. In a terminal you can omit the target and pick one; scripts use explicit identifiers and manifests.',
        }),
      }, { summary });
    }),
  };
}
