// CMDB Identification and Reconciliation Engine (IRE) support.
//
// Preview (default): POST /api/now/identifyreconcile/query  (nothing written),
//                    then bounded reads that compare each matched CI field by field
// Write (--yes):     POST /api/now/identifyreconcile        (writes CIs)
//
// Payload files are validated and size-bounded before any HTTP request is sent.
// POST requests are never retried on timeout or error (enforced by sdk.request).

import fs from 'node:fs';
import { addFieldPreview, formatFieldPreview } from './cmdb-reconcile-preview.js';
import { AppError, errUsage } from './errors.js';

export const MAX_RECONCILE_PAYLOAD_BYTES = 4 * 1024 * 1024; // 4 MiB
export const IRE_QUERY_ENDPOINT = '/api/now/identifyreconcile/query';
export const IRE_WRITE_ENDPOINT = '/api/now/identifyreconcile';
// Brazil's query reply leaves out what reconciliation would hold back, so a simulation is labelled identification only unless the reply carries it.
const SIMULATE_MODE = 'Identification only: the reply reports no reconciliation result, and nothing was written to the CMDB.';
const HELD_BACK_MODE = 'Simulation: the engine reported the fields reconciliation would hold back, and nothing was written to the CMDB.';
const WRITE_MODE = 'Identification and reconciliation: the engine was asked to write.';

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Read and validate an IRE JSON payload file before any network call.
 * Throws errUsage on missing, unreadable, oversized, or malformed payloads.
 */
export function loadReconcilePayload(filePath, { maxBytes = MAX_RECONCILE_PAYLOAD_BYTES } = {}) {
  if (!filePath || typeof filePath !== 'string' || !filePath.trim()) {
    throw errUsage('A path to an IRE JSON payload file is required.');
  }

  let stat;
  try {
    stat = fs.statSync(filePath);
  } catch (err) {
    if (err?.code === 'ENOENT') {
      throw errUsage(`Payload file not found: ${filePath}`);
    }
    throw errUsage(`Cannot read payload file "${filePath}": ${err?.message || String(err)}`);
  }

  if (!stat.isFile()) {
    throw errUsage(`Payload path is not a regular file: ${filePath}`);
  }

  if (stat.size > maxBytes) {
    throw errUsage(`Payload file "${filePath}" is ${stat.size} bytes, exceeding the ${maxBytes}-byte limit.`);
  }

  let raw;
  try {
    raw = fs.readFileSync(filePath, 'utf8');
  } catch (err) {
    throw errUsage(`Cannot read payload file "${filePath}": ${err?.message || String(err)}`);
  }

  if (Buffer.byteLength(raw, 'utf8') > maxBytes) {
    throw errUsage(`Payload file "${filePath}" exceeds the ${maxBytes}-byte limit.`);
  }

  let payload;
  try {
    payload = JSON.parse(raw);
  } catch (err) {
    throw errUsage(`Invalid JSON in payload file "${filePath}": ${err?.message || String(err)}`);
  }

  validateReconcilePayload(payload);
  return payload;
}

/**
 * Validate the IRE payload structure ({ items: [{ className, values }], relations?: [...] }).
 */
export function validateReconcilePayload(payload) {
  if (!isPlainObject(payload)) {
    throw errUsage('IRE payload must be a JSON object with an "items" array.');
  }
  if (!Array.isArray(payload.items) || payload.items.length === 0) {
    throw errUsage('IRE payload must contain a non-empty "items" array.');
  }
  for (let i = 0; i < payload.items.length; i++) {
    const item = payload.items[i];
    if (!isPlainObject(item)) {
      throw errUsage(`IRE payload items[${i}] must be a JSON object.`);
    }
    if (typeof item.className !== 'string' || !item.className.trim()) {
      throw errUsage(`IRE payload items[${i}] must have a non-empty string "className".`);
    }
    if (!isPlainObject(item.values)) {
      throw errUsage(`IRE payload items[${i}] (${item.className}) must have a "values" object.`);
    }
  }
  if (payload.relations !== undefined) {
    if (!Array.isArray(payload.relations)) {
      throw errUsage('IRE payload "relations" must be an array when provided.');
    }
    for (let i = 0; i < payload.relations.length; i++) {
      if (!isPlainObject(payload.relations[i])) {
        throw errUsage(`IRE payload relations[${i}] must be a JSON object.`);
      }
    }
  }
}

function formatErrorEntry(err) {
  if (typeof err === 'string') return err;
  if (isPlainObject(err)) {
    const code = err.error ? `${err.error}: ` : '';
    const msg = err.message || err.detail || JSON.stringify(err);
    return `${code}${msg}`;
  }
  return String(err);
}

function describeInputItem(item, index, payloadItems) {
  const inputIndex = Array.isArray(item.inputIndices) && typeof item.inputIndices[0] === 'number'
    ? item.inputIndices[0]
    : index;
  const input = payloadItems?.[inputIndex];
  const className = item.className || input?.className || 'unknown';
  const name = input?.values?.name || input?.values?.fqdn || input?.values?.ip_address || null;
  const sysId = item.sysId || item.sys_id || null;
  if (name) return `${className} "${name}"`;
  if (sysId) return `${className} (${sysId})`;
  return `${className} (item #${inputIndex})`;
}

// The documentation shows searchOnTable both as text and as a list, and one sample misspells identifierName.
const names = value => (Array.isArray(value) ? value : value ? [value] : []).map(name => (typeof name === 'string' ? name : JSON.stringify(name)));

function normalizeAttempt(attempt) {
  return {
    rule: attempt.identifierName || attempt.identiferName || null,
    attributes: names(attempt.attributes),
    hybrid_attributes: names(attempt.hybridEntryCiAttributes),
    table: names(attempt.searchOnTable).join(',') || null,
    result: attempt.attemptResult || 'UNKNOWN',
    info: attempt.info ? names(attempt.info).join('; ') : null,
  };
}

// The cmdb_identifier_entry the engine matched on, "Unknown" when none did, and each attempt in the engine's order. null means the reply did not say.
const identification = entry => ({
  identifier_entry: entry.identifierEntrySysId || null,
  attempts: Array.isArray(entry.identificationAttempts) ? entry.identificationAttempts.map(attempt => normalizeAttempt(isPlainObject(attempt) ? attempt : {})) : null,
});

function normalizeEntry(entry, index, kind, payloadItems, parentLabel) {
  const errors = Array.isArray(entry.errors) ? entry.errors.map(formatErrorEntry) : [];
  const rawErrorCount = typeof entry.errorCount === 'number' ? entry.errorCount : errors.length;
  const errorCount = Math.max(rawErrorCount, errors.length);
  const sysId = entry.sysId || entry.sys_id || null;
  const className = entry.className || (kind === 'relation' ? 'cmdb_rel_ci' : 'unknown');
  const operation = entry.operation || 'UNKNOWN';
  const label = kind === 'relation'
    ? `${className}${sysId ? ` (${sysId})` : ` (relation #${index})`}`
    : kind === 'related_item' ? `${className} (related item #${entry.inputIndices?.[0]?.subIndex ?? index} of ${parentLabel})`
      : describeInputItem(entry, index, payloadItems);

  return {
    kind,
    index,
    label,
    className,
    operation,
    sys_id: sysId,
    errorCount,
    errors,
    hasError: errorCount > 0,
    // Documented for the IdentificationEngine script API, not for REST: null means the reply did not say, never "none".
    ...(kind === 'item' ? { held_back: Array.isArray(entry.maskedAttributes) ? names(entry.maskedAttributes) : null } : {}),
    ...(kind === 'relation' ? {} : identification(entry)),
    ...(kind === 'item' ? { related_items: (Array.isArray(entry.relatedItems) ? entry.relatedItems : []).map((related, i) => normalizeEntry(isPlainObject(related) ? related : {}, i, 'related_item', payloadItems, label)) } : {}),
  };
}

/**
 * Send an IRE payload to /api/now/identifyreconcile/query (preview) or
 * /api/now/identifyreconcile (write when yes=true).
 */
export async function reconcileCMDB(sdk, payload, { source, yes = false } = {}) {
  if (source !== undefined) {
    if (typeof source !== 'string' || !source.trim()) {
      throw errUsage('--source must be a non-empty data source name.');
    }
  }

  const basePath = yes ? IRE_WRITE_ENDPOINT : IRE_QUERY_ENDPOINT;
  const query = source ? `?sysparm_data_source=${encodeURIComponent(source.trim())}` : '';
  const endpoint = `${sdk.baseURL}${basePath}${query}`;

  let response;
  try {
    response = await sdk.request(endpoint, {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  } catch (err) {
    if (err instanceof AppError) throw err;
    throw new AppError('api_error', `IRE request failed: ${err?.message || String(err)}`, undefined, 0, err);
  }

  if (!isPlainObject(response) || !isPlainObject(response.result) || !Array.isArray(response.result.items)) {
    throw new AppError(
      'api_error',
      'Malformed IRE response: expected a JSON object with result.items array.',
      'Check that the instance supports /api/now/identifyreconcile and that the profile has IRE access.',
    );
  }

  const result = response.result;
  const items = result.items.map((item, i) => normalizeEntry(isPlainObject(item) ? item : {}, i, 'item', payload.items));
  const rawRelations = Array.isArray(result.relations) ? result.relations : [];
  const relations = rawRelations.map((rel, i) => normalizeEntry(isPlainObject(rel) ? rel : {}, i, 'relation', payload.items));

  const warnings = yes ? [] : await addFieldPreview(sdk, items, result.items, payload.items);

  const erroredItems = items.flatMap((i) => [i, ...i.related_items]).filter((i) => i.hasError);
  const erroredRelations = relations.filter((r) => r.hasError);
  const hasError = Boolean(result.hasError) || erroredItems.length > 0 || erroredRelations.length > 0;
  const writtenSysIds = yes
    ? items.filter((i) => i.sys_id && !i.hasError).map((i) => i.sys_id)
    : [];

  return {
    dry_run: !yes,
    written: Boolean(yes),
    mode: yes ? WRITE_MODE : items.some(item => item.held_back) ? HELD_BACK_MODE : SIMULATE_MODE,
    endpoint: `${basePath}${query}`,
    source: source ? source.trim() : null,
    has_error: hasError,
    has_warning: Boolean(result.hasWarning),
    log_context_id: result.logContextId || null,
    ...(warnings.length ? { warnings } : {}),
    items,
    relations,
    written_sys_ids: writtenSysIds,
    errored_items: [...erroredItems, ...erroredRelations].map((e) => ({
      kind: e.kind,
      label: e.label,
      className: e.className,
      operation: e.operation,
      errorCount: e.errorCount,
      errors: e.errors,
    })),
  };
}

/**
 * One row per identification attempt for CSV and TSV. An entry with no attempts, and each relation, keeps one row with those columns empty.
 */
export function reconcileRows(data) {
  return [...data.items.flatMap(item => [item, ...item.related_items]), ...data.relations].flatMap(entry => (entry.attempts?.length ? entry.attempts : [null]).map((attempt, i) => ({
    kind: entry.kind, item: entry.label, class: entry.className, operation: entry.operation, sys_id: entry.sys_id, identifier_entry: entry.identifier_entry ?? null,
    attempt: attempt && i + 1, rule: attempt?.rule, attributes: attempt?.attributes.join(','), hybrid_attributes: attempt?.hybrid_attributes.join(','), table: attempt?.table, result: attempt?.result, info: attempt?.info,
    errors: entry.errors.join('; ') || (entry.hasError ? `${entry.errorCount} error(s)` : ''), held_back: entry.held_back?.join(','), dry_run: data.dry_run,
  })));
}

const ATTEMPT_NOTES = { SKIPPED: 'the payload lacks an attribute it needs', MULTI_MATCH: 'more than one CI matched' };

function formatIdentification(entry) {
  const attempts = entry.attempts;
  if (!entry.identifier_entry && !attempts) return entry.kind === 'item' ? ['      Identification: not reported'] : [];
  const describe = ({ rule, attributes, hybrid_attributes, table }) => `${rule || (attributes.length ? '' : 'no rule named')}${attributes.length ? `${rule ? ' ' : ''}by ${attributes.join(', ')}` : ''}${hybrid_attributes.length ? ` with CI attributes ${hybrid_attributes.join(', ')}` : ''}${table ? ` on ${table}` : ''}`;
  const matched = attempts?.find(attempt => attempt.result === 'MATCHED');
  const known = entry.identifier_entry && entry.identifier_entry !== 'Unknown';
  // Dynamic IRE matches a hardware class with its own algorithms. The reply says "dynamic" for it, and says so when nothing matched too.
  const dynamic = entry.identifier_entry === 'dynamic';
  const found = !matched ? (known && !dynamic ? '' : 'none') : dynamic ? 'Dynamic IRE, which uses no identification rule' : matched.rule ? describe(matched) : matched.info || describe(matched);
  return [
    `      Matched entry: ${found}${known ? `${found ? ' ' : ''}[${entry.identifier_entry}]` : ''}`,
    ...(attempts || []).map((attempt, i) => {
      const notes = [ATTEMPT_NOTES[attempt.result], attempt.info].filter(Boolean).join('; ');
      return `      Attempt ${i + 1}: ${describe(attempt)}: ${attempt.result}${notes ? ` (${notes})` : ''}`;
    }),
  ];
}

/**
 * Format IRE preview or write results for human-readable terminal output.
 */
export function formatReconcileResult(data) {
  const lines = [];
  lines.push('');
  lines.push(`Mode: ${data.mode}`);
  if (data.source) lines.push(`Data source: ${data.source}`);
  lines.push(`Endpoint: ${data.endpoint}`);
  lines.push('─'.repeat(56));

  lines.push(`Items (${data.items.length}):`);
  for (const item of data.items) {
    const idPart = item.sys_id ? ` [${item.sys_id}]` : '';
    const status = item.hasError ? `ERROR (${item.errorCount})` : 'OK';
    lines.push(`  • ${item.label} — ${item.operation}${idPart} (${status})`);
    for (const err of item.errors) {
      lines.push(`      ! ${err}`);
    }
    lines.push(...formatIdentification(item), ...formatFieldPreview(item));
    for (const related of item.related_items) {
      // The documented query reply names a related item's class and position only: no operation is "not reported", never OK.
      const outcome = related.operation === 'UNKNOWN' && !related.hasError ? 'operation not reported' : `${related.operation}${related.sys_id ? ` [${related.sys_id}]` : ''} (${related.hasError ? `ERROR (${related.errorCount})` : 'OK'})`;
      lines.push(`      Related item: ${related.label} — ${outcome}`);
      for (const err of related.errors) lines.push(`          ! ${err}`);
      lines.push(...formatIdentification(related).map(line => `    ${line}`));
    }
  }

  if (data.relations.length > 0) {
    lines.push('');
    lines.push(`Relations (${data.relations.length}):`);
    for (const rel of data.relations) {
      const idPart = rel.sys_id ? ` [${rel.sys_id}]` : '';
      const status = rel.hasError ? `ERROR (${rel.errorCount})` : 'OK';
      lines.push(`  • ${rel.label} — ${rel.operation}${idPart} (${status})`);
      for (const err of rel.errors) {
        lines.push(`      ! ${err}`);
      }
    }
  }

  if (data.written && data.written_sys_ids.length > 0) {
    lines.push('');
    lines.push(`Written sys_ids (${data.written_sys_ids.length}): ${data.written_sys_ids.join(', ')}`);
  }

  for (const warning of data.warnings || []) lines.push('', `⚠ ${warning}`);

  if (data.dry_run && data.rerun) {
    lines.push('');
    lines.push(`To write: ${data.rerun}`);
  }

  return lines.join('\n') + '\n';
}
