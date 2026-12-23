// CMDB commands — CI lookup, relationship traversal, and IRE reconciliation.
//
// relationship BFS walk modeled on @onlyflows/servicenow-mcp
// relationships.ts (hand-rolled, zero extra deps — jsn's sdk already does
// Table API GETs). Direction semantics: parent=current → other is child →
// downstream; child=current → other is parent → upstream. An impact walk goes
// to the parent, or to the child where the parent supplies it (PARENT_SUPPLIES).

import { deferredFamilyDefinition } from '../command-families.js';
import {
  assertSafeExactMatch,
  buildQuerySuffix,
  buildRerunCommand,
  formatCommandList,
  formatRecordForDisplay,
  getStringField,
  interactiveList,
  resolveFieldsParam,
} from '../helpers.js';
import { errAmbiguous, errNotFound, errUsage, errUsageHint } from '../errors.js';
import { formatReconcileResult, loadReconcilePayload, reconcileCMDB, reconcileRows } from '../cmdb-reconcile.js';
import { listRecords, sysIdTieBreak } from '../records-engine.js';

import { cmdbReconciliationCmd } from './cmdb-reconciliation.js';
import { cmdbIdentifiersCmd } from './cmdb-identifiers.js';
import { cmdbSearchCmd } from './cmdb-search.js';

const SYS_ID_RE = /^[0-9a-f]{32}$/i;
const MAX_DEPTH = 5;
const MAX_HOP_LIMIT = 1000;
const SHOW_GROUP_CAP = 4;
const REL_TABLE = 'cmdb_rel_ci';
const SERVICE_TABLE = 'svc_ci_assoc';
// Relationship types, by parent descriptor, whose child relies on the parent.
const PARENT_SUPPLIES = new Set(['used by', 'consumed by', 'provides', 'provides storage for', 'powers', 'feeds', 'cools', 'impacts']);
const SERVICE_LINK = 'Service association';
const DEFAULT_CI_COLUMNS = ['name', 'operational_status', 'ip_address'];

// Curated field set for the cmdb show card — the facts that matter when
// you look at a CI. Empty values are skipped.
const SHOW_FIELDS = [
  'operational_status',
  'install_status',
  'ip_address',
  'fqdn',
  'category',
  'environment',
  'life_cycle_stage',
  'monitored',
  'serial_number',
  'asset_tag',
  'os',
  'os_version',
  'sys_updated_on',
  'sys_updated_by',
];

/**
 * Extract the raw sys_id from a field that may be a string or a
 * {display_value, link, value} object (sysparm_display_value=all shape).
 */
function extractValue(field) {
  if (!field) return '';
  if (typeof field === 'string') return field;
  if (typeof field === 'object') {
    if (field.value && typeof field.value === 'string') return field.value;
    if (field.link && typeof field.link === 'string') {
      const parts = field.link.split('/');
      return parts[parts.length - 1];
    }
  }
  return '';
}

/**
 * Extract the display name from a field, ignoring bare 32-hex sys_ids.
 */
function extractDisplay(field) {
  if (!field) return '';
  if (typeof field === 'string') {
    if (/^[a-f0-9]{32}$/.test(field)) return '';
    return field;
  }
  if (typeof field === 'object' && field.display_value != null) {
    return String(field.display_value);
  }
  return '';
}

/**
 * Resolve a CI identifier (sys_id or name) to {sys_id, name, class, label}:
 * class is the raw sys_class_name (the class table), label its display value.
 * Throws not_found when nothing matches and ambiguous when a name matches
 * more than one CI.
 */
async function resolveCI(app, identifier) {
  const ciParam = String(identifier || '').trim();
  if (!ciParam) throw errUsage('A CI name or sys_id is required');

  // Identifier safety: refuse query metacharacters that could turn the
  // name lookup into a compound query matching more than one CI.
  assertSafeExactMatch(ciParam);

  const bySysId = SYS_ID_RE.test(ciParam);
  const params = new URLSearchParams();
  params.set('sysparm_fields', 'sys_id,name,sys_class_name');
  params.set('sysparm_display_value', 'all');
  params.set('sysparm_query', bySysId ? `sys_id=${ciParam}` : `name=${ciParam}`);
  params.set('sysparm_limit', bySysId ? '1' : '5');
  const rows = await app.sdk.list('cmdb_ci', params);
  if (!rows[0]) throw errNotFound('CMDB CI', ciParam);
  if (rows.length > 1) {
    // resolution (as in resolve-record) makes the renderer print the candidates and the JSON envelope.
    const resolution = { table: 'cmdb_ci', field: 'name', mode: 'exact', matches: rows.length, ...(rows.length >= 5 ? { at_least: true } : {}) };
    throw Object.assign(errAmbiguous('CMDB CIs', rows.map((r) => `${extractValue(r.sys_id)} (${extractValue(r.sys_class_name)})`)), { resolution });
  }

  return {
    sys_id: extractValue(rows[0].sys_id),
    name: getStringField(rows[0], 'name'),
    class: extractValue(rows[0].sys_class_name) || 'unknown',
    label: getStringField(rows[0], 'sys_class_name') || 'unknown',
  };
}

/**
 * Breadcrumbs that lead out of a CI record into the traversal commands.
 */
function relationshipsBreadcrumbs(sysId, ciClass) {
  return [
    {
      action: 'relationships',
      cmd: `jsn cmdb relationships --ci ${sysId}`,
      description: 'Traverse relationships (BFS graph walk)',
    },
    {
      action: 'impact',
      cmd: `jsn cmdb relationships --ci ${sysId} --impact`,
      description: 'Impact analysis: what relies on this CI',
    },
    {
      action: 'list',
      cmd: ciClass ? `jsn cmdb list --query "sys_class_name=${ciClass}"` : 'jsn cmdb list',
      description: 'Other CIs of the same class',
    },
  ];
}

/**
 * Fetch one hop of relationships for a CI and map them to row shape
 * {name, class, type, direction, sys_id} (depth assigned by the caller).
 * Applies direction/type filters at the walk level; the class filter is
 * display-only and stays with the caller so traversal can recurse through
 * filtered nodes.
 */
async function fetchRelRows(app, currentId, { direction = 'both', type, hopLimit = 100, classCache = new Map(), relCache = new Map(), impact } = {}) {
  // Cache only successful reads, before direction/type filtering. A failed hop
  // must still be retried if another direction requests it later in this call.
  let records = impact?.via === 'associations' ? [] : relCache.get(currentId);
  if (!records) {
    try {
      const params = new URLSearchParams();
      params.set('sysparm_query', `parent=${currentId}^ORchild=${currentId}`);
      params.set('sysparm_fields', 'parent,child,type');
      params.set('sysparm_display_value', 'all');
      params.set('sysparm_limit', String(hopLimit));
      records = await app.sdk[impact ? 'listStrict' : 'list']('cmdb_rel_ci', params);
      relCache.set(currentId, records);
      if (impact) impact.walked += 1;
    } catch (error) {
      if (!impact) return []; // hop fetch failed — report what we have
      impact.unread.push(error.message || String(error));
      impact.failure ??= error;
      records = [];
    }
  }

  const rows = [];
  const seen = new Set();
  for (const rec of records) {
    const parentId = extractValue(rec.parent);
    const childId = extractValue(rec.child);
    const parentName = extractDisplay(rec.parent);
    const childName = extractDisplay(rec.child);
    const typeName = extractDisplay(rec.type) || 'Related to';
    const wanted = !impact ? direction : PARENT_SUPPLIES.has(typeName.split('::')[0].trim().toLowerCase()) ? 'downstream' : 'upstream';

    let otherId;
    let otherName;
    let relDir;
    if (parentId === currentId) {
      otherId = childId;
      otherName = childName;
      relDir = 'downstream';
    } else if (childId === currentId) {
      otherId = parentId;
      otherName = parentName;
      relDir = 'upstream';
    } else {
      continue;
    }

    if (otherId === currentId) continue;
    if (wanted !== 'both' && relDir !== wanted) continue;
    if (type && !typeName.toLowerCase().includes(type.toLowerCase())) continue;

    const pairKey = impact ? otherId : `${otherId}:${relDir}`;
    if (seen.has(pairKey)) continue;
    seen.add(pairKey);

    rows.push({
      name: otherName || otherId,
      class: '', // Filled after filtering/deduplication, without changing row order.
      type: typeName,
      direction: relDir,
      sys_id: otherId,
      parent: currentId,
    });
  }
  if (impact) {
    for (const row of rows) row.source = REL_TABLE;
    const links = impact.via === 'relationships' ? [] : await fetchServiceRows(app, currentId, impact, hopLimit);
    const added = links.filter((link) => {
      const same = rows.find((row) => row.sys_id === link.sys_id);
      if (same) same.source = `${REL_TABLE}, ${SERVICE_TABLE}`;
      return !same;
    });
    rows.push(...added);
  }
  await hydrateRows(app, rows, classCache, Boolean(impact));
  return rows;
}

/**
 * Services linked to a CI in svc_ci_assoc, the table a service's map fills. A
 * service can be there with no cmdb_rel_ci path to the CI. `impact` is one
 * walk's state: after the first failure it stops asking, and the reason is told.
 */
async function fetchServiceRows(app, currentId, impact, hopLimit) {
  if (impact.reason) return [];
  try {
    const params = new URLSearchParams();
    params.set('sysparm_query', `ci_id=${currentId}^ORDERBYsys_id`);
    params.set('sysparm_fields', 'ci_id,service_id');
    params.set('sysparm_display_value', 'all');
    params.set('sysparm_limit', String(hopLimit + 1));
    const records = await app.sdk.listStrict(SERVICE_TABLE, params);
    if (records.some((rec) => extractValue(rec?.ci_id) !== currentId)) throw new Error(`${SERVICE_TABLE} returned associations of another CI.`);
    if (records.some((rec) => rec.service_id === undefined)) throw new Error(`${SERVICE_TABLE} returned associations without service_id.`);
    impact.read += 1;
    if (records.length > hopLimit) impact.cut += 1;
    const services = new Map(records.slice(0, hopLimit).map((rec) => [extractValue(rec.service_id), extractDisplay(rec.service_id)]));
    return [...services].filter(([id]) => id && id !== currentId).map(([id, name]) => ({
      name: name || id, class: '', type: SERVICE_LINK, direction: 'upstream', sys_id: id, parent: currentId, source: SERVICE_TABLE,
    }));
  } catch (error) {
    impact.reason = error.message || String(error);
    impact.failure ??= error;
    return [];
  }
}

/** What an --impact walk could not read. */
function impactWarnings(impact, hopLimit) {
  return [
    ...(impact.unread.length ? [`Relationships (${REL_TABLE}) of ${impact.unread.length} CI(s) could not be read, so CIs and services above them may be missing: ${impact.unread[0]}`] : []),
    ...(impact.reason ? [`Service associations (${SERVICE_TABLE}) are ${impact.read ? 'incomplete' : 'not included'}: ${impact.reason}`] : []),
    ...(impact.cut ? [`${impact.cut} CI(s) have more than ${hopLimit} service association(s) (${SERVICE_TABLE}); only the first ${hopLimit} of each were read (--limit, at most ${MAX_HOP_LIMIT}).`] : []),
  ];
}

/**
 * Set each row's class, and its operational status when asked. Reads each
 * distinct, uncached CI once, a few at a time, and keeps the row order.
 */
async function hydrateRows(app, rows, classCache, status) {
  const read = async (id) => {
    try {
      const params = new URLSearchParams();
      params.set('sysparm_fields', status ? 'sys_class_name,operational_status' : 'sys_class_name');
      params.set('sysparm_display_value', 'true');
      params.set('sysparm_query', `sys_id=${id}`);
      params.set('sysparm_limit', '1');
      const [record] = await app.sdk.list('cmdb_ci', params);
      classCache.set(id, record ? { class: getStringField(record, 'sys_class_name'), status: record.operational_status === undefined ? 'unknown' : getStringField(record, 'operational_status') } : { class: 'unknown', status: 'unknown' });
    } catch {
      classCache.set(id, { class: 'unknown', status: 'unknown' });
    }
  };
  const ids = [...new Set(rows.map((row) => row.sys_id))].filter((id) => !classCache.has(id));
  const chunkSize = 4;
  for (let offset = 0; offset < ids.length; offset += chunkSize) {
    await Promise.all(ids.slice(offset, offset + chunkSize).map(read));
  }
  for (const row of rows) {
    row.class = classCache.get(row.sys_id).class;
    if (status) row.operational_status = classCache.get(row.sys_id).status;
  }
}

const linkSource = (row) => row.source === SERVICE_TABLE ? ` (${SERVICE_TABLE})` : row.source?.includes(SERVICE_TABLE) ? ` (also ${SERVICE_TABLE})` : '';

/**
 * Hourglass layout for a relationship walk (styled "flow-like" UI):
 *
 *   ▶ PARENTS            ← ancestor chain, growing upward
 *   **YOU ARE HERE**     ← the CI the walk started from
 *   ▶ CHILDREN           ← descendant chain, growing downward
 *
 * Built from flat rows carrying `parent` (the CI each row was discovered
 * from). Each CI renders once per section — repeats (cycles) collapse to a
 * ↺ marker instead of re-expanding. An impact walk has one section, of what
 * relies on the CI: ↑ is a parent, ↓ a child.
 */
export function formatCMDBGraph(root, rows, notes = [], impact = false) {
  const lines = [];
  lines.push('');
  lines.push(`CMDB: ${root.name} (${root.class})`);
  lines.push(`Sys ID: ${root.sys_id}`);
  lines.push('─'.repeat(56));

  if (rows.length === 0) {
    lines.push('▶ RELATIONSHIPS (0)');
    lines.push('─'.repeat(56));
    lines.push('  (no relationships found)');
    lines.push('');
    lines.push(...notes.map((note) => `⚠ ${note}`));
    return lines.join('\n') + '\n';
  }

  const edges = new Map();
  for (const r of rows) {
    if (!edges.has(r.parent)) edges.set(r.parent, []);
    edges.get(r.parent).push(r);
  }
  const ancestorsOf = (id) => (edges.get(id) || []).filter((r) => impact || r.direction === 'upstream');
  const descendantsOf = (id) => (edges.get(id) || []).filter((r) => r.direction === 'downstream');

  lines.push(`▶ RELATIONSHIPS (${rows.length})`);
  lines.push('─'.repeat(56));

  // ── Parents: the ancestor chain, nested upward ──
  lines.push(impact ? '▶ RELIES ON THIS CI' : '▶ PARENTS');
  const parents = ancestorsOf(root.sys_id);
  if (parents.length === 0) {
    lines.push('  (none)');
  } else {
    const seen = new Set([root.sys_id]);
    const renderAncestors = (id, prefix) => {
      ancestorsOf(id).forEach((p, i) => {
        const last = i === ancestorsOf(id).length - 1;
        const dup = seen.has(p.sys_id);
        lines.push(`${prefix}${last ? '└─ ' : '├─ '}${p.direction === 'downstream' ? '↓' : '↑'} ${p.name} (${p.class}${p.operational_status ? `, ${p.operational_status}` : ''}) — ${p.type}${linkSource(p)}${dup ? '  ↺' : ''}`);
        if (!dup) {
          seen.add(p.sys_id);
          renderAncestors(p.sys_id, prefix + (last ? '   ' : '│  '));
        }
      });
    };
    renderAncestors(root.sys_id, '');
  }

  // ── The CI itself ──
  lines.push('');
  lines.push(`**YOU ARE HERE** ${root.name} (${root.class})`);
  lines.push('');

  if (impact) return [...lines, ...notes.map((note) => `⚠ ${note}`)].join('\n') + '\n';

  // ── Children: the descendant chain, nested downward ──
  lines.push('▶ CHILDREN');
  const kids = descendantsOf(root.sys_id);
  if (kids.length === 0) {
    lines.push('  (none)');
  } else {
    const seen = new Set([root.sys_id]);
    const renderDescendants = (id, prefix) => {
      descendantsOf(id).forEach((k, i) => {
        const last = i === descendantsOf(id).length - 1;
        const dup = seen.has(k.sys_id);
        lines.push(`${prefix}${last ? '└─ ' : '├─ '}↓ ${k.name} (${k.class}) — ${k.type}${dup ? '  ↺' : ''}`);
        if (!dup) {
          seen.add(k.sys_id);
          renderDescendants(k.sys_id, prefix + (last ? '   ' : '│  '));
        }
      });
    };
    renderDescendants(root.sys_id, '');
  }

  lines.push('');
  lines.push(...notes.map((note) => `⚠ ${note}`));
  return lines.join('\n') + '\n';
}

/**
 * Curated styled card for `cmdb show`: header + key fields + relationship
 * groups (parents / siblings / children), each capped at SHOW_GROUP_CAP with
 * the true total. Replaces the raw field dump in styled mode.
 */
export function formatCMDBShow(root, groups, { instanceURL = '', record } = {}) {
  const { parents = [], siblings = [], children = [], counts = {} } = groups;
  const lines = [];
  lines.push('');
  lines.push(`${root.name} (${root.class})`);
  lines.push(`Sys ID: ${root.sys_id}`);
  if (instanceURL && root.sys_id) {
    lines.push(`Link: ${instanceURL}/cmdb_ci.do?sys_id=${root.sys_id}`);
  }
  lines.push('─'.repeat(56));

  // Key fields — only populated values, aligned label column
  if (record && typeof record === 'object') {
    const fieldLines = SHOW_FIELDS
      .map((f) => [f, getStringField(record, f)])
      .filter(([, v]) => v !== '');
    if (fieldLines.length > 0) {
      const labelWidth = Math.max(...fieldLines.map(([k]) => k.length));
      lines.push('▶ Fields');
      for (const [k, v] of fieldLines) {
        lines.push(`  ${k.padEnd(labelWidth)}  ${v}`);
      }
      lines.push('');
    }
  }

  const renderGroup = (label, rows, total, arrow, viaKey) => {
    const totalN = total ?? rows.length;
    lines.push(`▶ ${label} (${totalN})`);
    if (rows.length === 0) {
      lines.push('  (none)');
    } else {
      for (const r of rows) {
        const via = viaKey && r[viaKey] ? ` (via ${r[viaKey]})` : '';
        lines.push(`  ${arrow} ${r.name} (${r.class}) — ${r.type}${via}`);
      }
      if (totalN > rows.length) {
        lines.push(`  … ${totalN - rows.length} more — run: jsn cmdb relationships --ci ${root.sys_id}`);
      }
    }
    lines.push('');
  };

  renderGroup('Parents', parents, counts.parents, '↑');
  renderGroup('Siblings', siblings, counts.siblings, '↔', 'via');
  renderGroup('Children', children, counts.children, '↓');

  if (lines[lines.length - 1] === '') lines.pop();
  return lines.join('\n') + '\n';
}

const reconcileTokens = argv => ['cmdb', 'reconcile', argv.payload, ...(argv.source ? ['--source', String(argv.source).trim()] : []), '--yes'];

// identify and reconcile without --yes are the same simulation, so they share this path and its label.
async function runReconcile(argv, app) {
  // Validate payload file and options before any network call.
  if (argv.source !== undefined && !String(argv.source).trim()) {
    throw errUsage('--source must be a non-empty data source name.');
  }
  const payload = loadReconcilePayload(argv.payload);
  app.requireInstance();

  const result = await reconcileCMDB(app.sdk, payload, {
    source: argv.source,
    yes: argv.yes === true,
  });

  const rerun = result.dry_run ? buildRerunCommand(argv, { rerun: reconcileTokens(argv) }) : null;

  const data = { ...result, ...(rerun ? { rerun } : {}) };
  Object.defineProperty(data, '_formatted', { value: formatReconcileResult(data), enumerable: false });
  if (['csv', 'tsv'].includes(app.output.getFormat())) Object.defineProperty(data, 'records', { value: reconcileRows(data), enumerable: false });

  const erroredNames = data.errored_items.map((e) => e.label).join(', ');
  let summary;
  if (data.has_error) {
    const prefix = data.dry_run ? 'Identification found errors, nothing written' : 'IRE reconcile completed with errors';
    const writtenPart = data.written && data.written_sys_ids.length > 0
      ? `; written: ${data.written_sys_ids.join(', ')}`
      : '';
    summary = `${prefix}: ${erroredNames || 'unknown item'}${writtenPart}`;
  } else if (data.dry_run) {
    summary = `${data.items.length} item(s) checked, 0 errors. ${data.mode}`;
  } else {
    summary = `IRE reconcile: ${data.items.length} item(s) processed (${data.written_sys_ids.length} written), 0 errors`;
  }

  const breadcrumbs = data.dry_run && !data.has_error && rerun
    ? [{ action: 'reconcile', cmd: rerun, description: 'Write CIs through IRE' }]
    : [];

  app.ok(data, { summary, breadcrumbs });
  if (data.has_error) process.exitCode = 1;
}

export function cmdbCmd(wrap) {
  return {
    ...deferredFamilyDefinition('cmdb'),
    // Parent discovery. Without a handler `jsn cmdb` exited 0 having printed
    // nothing: a script reads that as success and a human as a hang. The child
    // list comes from the registry (argv.subcommands), so it cannot drift from
    // what is registered; the styled view is a side channel that JSON ignores.
    handler: wrap(async (argv, app) => {
      const subcommands = argv.subcommands || [];
      const summary = 'Query and reconcile the Configuration Management Database (CMDB): CI lookup, relationship traversal, and IRE reconciliation.';
      app.ok({
        command: 'cmdb',
        subcommands,
        _formatted: formatCommandList({
          title: summary,
          commands: subcommands,
          footer: 'Run "jsn cmdb <command> --help" for details.',
        }),
      }, { summary });
    }),
    builder: (yargs) => {
      return yargs
        .command(cmdbSearchCmd(wrap))
        .command(cmdbReconciliationCmd(wrap, resolveCI))
        .command(cmdbIdentifiersCmd(wrap))
        .command({
          command: 'list',
          describe: 'List CIs from the CMDB (cmdb_ci)',
          builder: (y) => y
            .option('query', { type: 'string', describe: 'Encoded query (e.g. "sys_class_name=cmdb_ci_server" or "nameLIKEweb")' })
            .option('columns', { alias: ['c', 'fields'], type: 'string', describe: 'Comma-separated columns (e.g. "name,operational_status,ip_address")' })
            .option('limit', { type: 'number', default: 20, describe: 'Max CIs' })
            .option('offset', { type: 'number', default: 0, describe: 'Offset' })
            .option('count', { type: 'boolean', default: true, describe: 'Include the total-matching count (use --no-count to opt out)' }),
          handler: wrap(async (argv, app) => {
            const columns = argv.columns ? argv.columns.split(',') : DEFAULT_CI_COLUMNS;

            // Interactive picker in TTY with auto format and no explicit query/offset
            if (!argv.query && argv.offset === 0) {
              const picked = await interactiveList({
                app, table: 'cmdb_ci', singular: 'CI', columns, limit: argv.limit, labelField: 'name',
                formatLabel: (r) => {
                  const name = getStringField(r, 'name');
                  const op = getStringField(r, 'operational_status');
                  const ip = getStringField(r, 'ip_address');
                  return `${name || '?'}${op ? ` | ${op}` : ''}${ip ? ` | ${ip}` : ''}`;
                },
              });
              if (picked) {
                picked._context = { instance_url: app.getEffectiveInstance(), table: 'cmdb_ci' };
                const sysId = getStringField(picked, 'sys_id');
                const ciClass = getStringField(picked, 'sys_class_name');
                return app.ok(picked, {
                  summary: `${getStringField(picked, 'name') || sysId}${ciClass ? ` (${ciClass})` : ''}`,
                  breadcrumbs: relationshipsBreadcrumbs(sysId, ciClass),
                });
              }
            }

            const params = new URLSearchParams();
            params.set('sysparm_limit', String(argv.limit));
            params.set('sysparm_offset', String(argv.offset));
            params.set('sysparm_display_value', 'all');
            const fields = resolveFieldsParam(columns);
            if (fields) params.set('sysparm_fields', fields);
            if (argv.query) params.set('sysparm_query', sysIdTieBreak(argv.query));
            const records = await listRecords(app.sdk, { table: 'cmdb_ci', params });
            const displayRecords = fields ? records.map((r) => formatRecordForDisplay(r, columns)) : records;

            let total;
            if (argv.count !== false) {
              try { total = await app.sdk.aggregateCount('cmdb_ci', argv.query); } catch { total = undefined; }
            }

            const breadcrumbs = [
              {
                action: 'show',
                cmd: 'jsn cmdb show <name-or-sys-id>',
                description: 'Get full details for a CI',
              },
              {
                action: 'relationships',
                cmd: 'jsn cmdb relationships --ci <sys-id>',
                description: 'Traverse relationships from a CI',
              },
            ];
            if (records.length === argv.limit) {
              breadcrumbs.push({
                action: 'next',
                cmd: `jsn cmdb list --limit ${argv.limit} --offset ${argv.offset + argv.limit}${buildQuerySuffix(argv.query)}`,
                description: 'Next page',
              });
            }
            if (argv.offset > 0) {
              breadcrumbs.push({
                action: 'prev',
                cmd: `jsn cmdb list --limit ${argv.limit} --offset ${Math.max(0, argv.offset - argv.limit)}${buildQuerySuffix(argv.query)}`,
                description: 'Previous page',
              });
            }

            app.ok({
              table: 'cmdb_ci',
              count: records.length,
              columns,
              records: displayRecords,
              pagination: { limit: argv.limit, offset: argv.offset, ...(total != null ? { total, hasMore: argv.offset + argv.limit < total } : {}) },
              context: { instance_url: app.getEffectiveInstance() },
            }, {
              summary: `${records.length} CI(s) from cmdb_ci${total != null ? ` of ${total}` : ''}`,
              breadcrumbs,
            });
          }),
        })
        .command({
          command: 'show <ci>',
          describe: 'Show a CI by name or sys_id',
          builder: (y) => y
            .option('columns', { alias: ['c', 'fields'], type: 'string', describe: 'Comma-separated columns (e.g. "name,sys_class_name,ip_address") or "*" for all' }),
          handler: wrap(async (argv, app) => {
            const root = await resolveCI(app, argv.ci);
            const params = new URLSearchParams();
            params.set('sysparm_query', `sys_id=${root.sys_id}`);
            params.set('sysparm_limit', '1');
            params.set('sysparm_display_value', 'true');
            if (argv.columns && argv.columns !== '*') params.set('sysparm_fields', `sys_id,${argv.columns}`);
            // The class table holds the class's own fields (os, os_version); cmdb_ci has only the base ones.
            const records = await app.sdk.list(root.class, params);
            if (records.length === 0) throw errNotFound('CMDB CI', argv.ci);
            const record = records[0];
            record.sys_class_name = root.class;
            record._context = { instance_url: app.getEffectiveInstance(), table: root.class };

            // Viewing a CI should answer "what does this connect to" without a
            // second command: parents (upstream), children (downstream), and
            // siblings (other children of this CI's parents). Each group is
            // capped at 4 — the relationships command shows everything.
            const caches = { classCache: new Map(), relCache: new Map() };
            const parents = await fetchRelRows(app, root.sys_id, { direction: 'upstream', ...caches });
            const children = await fetchRelRows(app, root.sys_id, { direction: 'downstream', ...caches });
            const siblings = [];
            const seenSib = new Set();
            for (const p of parents) {
              if (siblings.length >= SHOW_GROUP_CAP) break;
              const kids = await fetchRelRows(app, p.sys_id, { direction: 'downstream', ...caches });
              for (const k of kids) {
                if (k.sys_id === root.sys_id || seenSib.has(k.sys_id)) continue;
                seenSib.add(k.sys_id);
                siblings.push({ ...k, via: p.name });
                if (siblings.length >= SHOW_GROUP_CAP) break;
              }
            }

            record.relationships = {
              parents: parents.slice(0, SHOW_GROUP_CAP).map((r) => ({ ...r, depth: 1 })),
              siblings: siblings.slice(0, SHOW_GROUP_CAP).map((r) => ({ ...r, depth: 1 })),
              children: children.slice(0, SHOW_GROUP_CAP).map((r) => ({ ...r, depth: 1 })),
              counts: { parents: parents.length, siblings: siblings.length, children: children.length },
            };
            record._formatted = formatCMDBShow(
              { name: getStringField(record, 'name') || root.name, class: getStringField(record, 'sys_class_name') || root.class, sys_id: root.sys_id },
              record.relationships,
              { instanceURL: app.getEffectiveInstance(), record }
            );

            const breadcrumbs = [
              {
                action: 'relationships',
                cmd: `jsn cmdb relationships --ci ${root.sys_id}`,
                description: 'Show ALL relationships (parents, children, deep traversal)',
              },
              {
                action: 'impact',
                cmd: `jsn cmdb relationships --ci ${root.sys_id} --impact`,
                description: 'Impact analysis: what relies on this CI',
              },
              {
                action: 'list',
                cmd: `jsn cmdb list --query "sys_class_name=${root.class}"`,
                description: 'Other CIs of the same class',
              },
            ];

            app.ok(record, {
              summary: `${record.name || record.sys_id} (${record.sys_class_name || 'unknown class'}) — `
                + `${parents.length} parent(s), ${siblings.length} sibling(s), ${children.length} child(ren)`,
              breadcrumbs,
            });
          }),
        })
        .command({
          command: 'relationships',
          describe: 'Traverse CMDB CI relationships (BFS graph walk) — impact analysis and dependency mapping',
          builder: (y) => y
            .option('ci', { type: 'string', demandOption: true, describe: 'Root CI: sys_id or name' })
            .option('direction', { type: 'string', choices: ['upstream', 'downstream', 'both'], default: 'both', describe: 'Traversal direction: upstream is to parents, downstream to children' })
            .option('depth', { type: 'number', default: 3, describe: 'How many levels deep to traverse (1-5)' })
            .option('type', { type: 'string', describe: 'Filter by relationship type name (substring match)' })
            .option('class', { type: 'string', describe: 'Filter CIs by class name (substring match)' })
            .option('impact', { type: 'boolean', default: false, describe: 'Impact analysis mode: walks only to what relies on the CI, which is the parent in most relationship types and the child in types such as Used by::Uses; adds services linked in svc_ci_assoc (see --via), and shows operational status' })
            .option('via', { type: 'string', choices: ['relationships', 'associations', 'both'], describe: 'With --impact, how to find services: CI relationships (cmdb_rel_ci), service associations (svc_ci_assoc), or both, the default' })
            .option('limit', { type: 'number', default: 100, describe: 'Max relationships to fetch per hop' }),
          handler: wrap(async (argv, app) => {
            const ciParam = String(argv.ci || '').trim();
            if (!ciParam) throw errUsage('--ci is required (sys_id or name of the root CI)');

            const depth = argv.depth == null ? 3 : Math.floor(argv.depth);
            if (depth < 1 || depth > MAX_DEPTH) {
              throw errUsage(`--depth must be between 1 and ${MAX_DEPTH} (got ${argv.depth})`);
            }
            if (argv.via && !argv.impact) throw errUsage('--via needs --impact: it picks how an impact walk finds services.');
            if (argv.via === 'associations' && argv.type) throw errUsage(`--type picks ${REL_TABLE} relationship types, which --via associations does not read. Leave one out.`);
            const direction = argv.impact ? 'impact' : argv.direction;
            const hopLimit = Math.max(1, Math.min(Math.floor(argv.limit) || 100, MAX_HOP_LIMIT));

            // ── Resolve root CI (by sys_id or by name) ──
            const root = await resolveCI(app, ciParam);
            const rootId = root.sys_id;
            const rootName = root.name;
            const rootClass = root.label;

            // ── Traverse ──
            const visited = new Set([rootId]);
            const classCache = new Map(argv.impact ? [] : [[rootId, { class: rootClass }]]);
            const relationships = [];
            const impact = argv.impact ? { via: argv.via || 'both', listed: new Set(), queue: [], unread: [], walked: 0, read: 0, cut: 0, failure: null,
              reason: argv.type && argv.via !== 'relationships' ? `--type picks ${REL_TABLE} relationship types. Leave it out to include them.` : '' } : undefined;

            const traverse = async (currentId, currentDepth) => {
              if (currentDepth > depth) return;

              const rows = await fetchRelRows(app, currentId, { direction, type: argv.type, hopLimit, classCache, impact });

              for (const row of rows) {
                // Every CI in a service's map is associated with it, so the
                // association is listed once, on the first CI it is found on.
                const repeat = row.source === SERVICE_TABLE && impact.listed.has(row.sys_id);
                if (row.source === SERVICE_TABLE) impact.listed.add(row.sys_id);
                // Class filter applies to the displayed rows; traversal still
                // recurses through the CI (matches the reference behavior).
                if (!repeat && (!argv.class || row.class.toLowerCase().includes(argv.class.toLowerCase()))) {
                  relationships.push({ ...row, depth: currentDepth });
                }

                if (currentDepth < depth && !visited.has(row.sys_id)) {
                  visited.add(row.sys_id);
                  if (impact) impact.queue.push([row.sys_id, currentDepth + 1]);
                  else await traverse(row.sys_id, currentDepth + 1);
                }
              }
            };

            await traverse(rootId, 1);
            // An impact walk goes level by level, so each CI is walked from where it is nearest.
            for (let next; (next = impact?.queue.shift());) await traverse(...next);
            // Nothing read from any source asked for is a failure, not an answer that nothing is affected.
            if (impact?.failure && !impact.walked && !impact.read) throw impact.failure;

            const breadcrumbs = [
              {
                action: 'show',
                cmd: `jsn cmdb show ${rootId}`,
                description: 'Full record for the root CI',
              },
              {
                action: 'impact',
                cmd: `jsn cmdb relationships --ci ${rootId} --impact`,
                description: 'Impact analysis: what relies on this CI',
              },
              {
                action: 'deeper',
                cmd: `jsn cmdb relationships --ci ${rootId} --depth ${MAX_DEPTH}`,
                description: `Traverse deeper (max depth ${MAX_DEPTH})`,
              },
              {
                action: 'filter',
                cmd: `jsn cmdb relationships --ci ${rootId} --type "<rel type>" --class "<ci class>"`,
                description: 'Filter by relationship type or CI class',
              },
            ];

            const services = relationships.filter((row) => row.source === SERVICE_TABLE).length;
            const warnings = impact ? impactWarnings(impact, hopLimit) : [];

            app.ok({
              root: { name: rootName, class: rootClass, sys_id: rootId },
              records: relationships,
              meta: { depth, direction, total: relationships.length, ...(impact ? { via: impact.via, service_associations: { included: impact.via !== 'relationships' && !impact.reason, count: services } } : {}) },
              table: 'cmdb_rel_ci',
              count: relationships.length,
              columns: impact ? ['name', 'class', 'operational_status', 'type', 'source', 'direction', 'sys_id', 'depth'] : ['name', 'class', 'type', 'direction', 'sys_id', 'depth'],
              ...(warnings.length ? { warnings } : {}),
              context: { instance_url: app.getEffectiveInstance() },
              _formatted: formatCMDBGraph({ name: rootName, class: rootClass, sys_id: rootId }, relationships, warnings, Boolean(impact)),
            }, {
              summary: `${relationships.length - services} relationship(s)${services ? ` and ${services} service association(s)` : ''} for ${rootName} (${rootClass}) — depth ${depth}, ${direction}`,
              breadcrumbs,
            });
          }),
        })
        .command({
          command: 'identify <payload>',
          describe: 'Simulate which CI each payload item matches or would create, and why, through the Identification and Reconciliation Engine (IRE); never writes',
          discoveryTasks: [{ phrases: ['identify ci', 'identification simulator', 'duplicate ci'], args: [], description: 'Simulate which CI each payload item matches or would create, and why; never writes' }],
          builder: (y) => y
            .strict()
            .positional('payload', { type: 'string', describe: 'Path to an IRE JSON payload file' })
            .option('source', { type: 'string', describe: 'Data source name to identify as (sysparm_data_source)' })
            // Declared so the refusal can name the command that writes, not call the flag unknown.
            .option('yes', { type: 'boolean', hidden: true })
            .epilogue(
              'jsn cmdb identify payload.json\n'
              + 'jsn cmdb identify payload.json --source ServiceNow\n'
              + 'The same request and output as jsn cmdb reconcile <payload> without --yes. A field shown as different may still be held back by a reconciliation rule. To write: jsn cmdb reconcile <payload> --yes',
            ),
          handler: wrap((argv, app) => {
            if (argv.yes === true) throw errUsageHint('cmdb identify always simulates and never writes.', `To write the CIs: ${buildRerunCommand(argv, { rerun: reconcileTokens(argv) })}`);
            return runReconcile(argv, app);
          }),
        })
        .command({
          command: 'reconcile <payload>',
          describe: 'Write CIs through the Identification and Reconciliation Engine (IRE) with --yes; without it, the same simulation as identify',
          builder: (y) => y
            .strict()
            .positional('payload', { type: 'string', describe: 'Path to an IRE JSON payload file' })
            .option('source', { type: 'string', describe: 'CMDB data source name (sysparm_data_source)' })
            .option('yes', { type: 'boolean', default: false, describe: 'Write CIs via POST /api/now/identifyreconcile; without it, previews via /query' })
            .epilogue(
              'jsn cmdb reconcile payload.json\n'
              + 'jsn cmdb reconcile payload.json --source ServiceNow\n'
              + 'jsn cmdb reconcile payload.json --source ServiceNow --yes\n'
              + 'Without --yes or --force, sends POST /api/now/identifyreconcile/query (nothing written, so a read-only profile can run it), then reads each matched CI and lists the sent fields that differ, their recorded source (cmdb_datasource_last_update) and the static reconciliation rules that cover them. It warns when two or more sources have a rule for a value with no recorded source, because the lower-priority one can overwrite it.\n'
              + 'Each item shows the identifier entry it matched (a cmdb_identifier_entry sys_id) and every identification attempt: rule, attributes, table and MATCHED, NO_MATCH, SKIPPED or MULTI_MATCH. Related items show theirs when the reply includes them. --csv and --tsv print one row per attempt, without the field comparison; use --json for both.\n'
              + 'With --yes or --force, sends POST /api/now/identifyreconcile and reports written sys_ids and any fields a reconciliation rule held back. Any item, related item or relation error exits non-zero.',
            ),
          handler: wrap(runReconcile),
        });
    },
  };
}
