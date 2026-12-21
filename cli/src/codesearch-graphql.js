import { AppError, CodeNetwork, errAuth, errForbidden, errUsage } from './errors.js';
import { CODESEARCH_CATALOG, CODESEARCH_PAGE_SIZE, CODESEARCH_UX_PAGES } from './codesearch-catalog.js';
import { boundedReads } from './bounded-reads.js';
import { COUNT_TIMEOUT, MAX_SLOW } from './records/references.js';

// Each table is one query on the instance, so a request never asks for more than this many.
const GROUP_SIZE = 10;

const identifier = /^[a-zA-Z_][a-zA-Z0-9_]*$/;
const value = (v) => v && typeof v === 'object' ? v.value : v;
const isAccessFailure = (error) => ['auth_error', 'forbidden', 'mfa_required', 'mfa_code_rejected'].includes(error.code)
  || /\b401\b|\b403\b|access denied|not authorized|\bforbidden\b|\bunauthorized\b|\bunauthenticated\b/i.test(`${error.status || ''} ${error.message}`);
function literal(text, label) {
  // Glide encoded-query has no reliable literal escape for separators or eval.
  if (/[\^\r\n\0]/.test(text) || /javascript:/i.test(text)) {
    throw errUsage(`${label} cannot contain encoded-query separators or javascript:`);
  }
  return text;
}
function fail(message, code = 'api_error') {
  return new AppError(code, message);
}
const MAX_PATHS = 50;
// A long line (a minified bundle, a JSON value) shows the text around its first match, not its start.
const excerpt = (line, needle) => {
  const text = line.trim();
  if (text.length <= 240) return text;
  const start = Math.max(0, Math.min(text.toLowerCase().indexOf(needle) - 80, text.length - 240));
  return `${start ? '...' : ''}${text.slice(start, start + 240)}${start + 240 < text.length ? '...' : ''}`;
};
// UI Builder records keep their pages as JSON: name each key or value that holds the term by its path.
function jsonPaths(text, needle) {
  if (!/^\s*[[{]/.test(text)) return [];
  let tree;
  try { tree = JSON.parse(text); } catch { return []; }
  const paths = [];
  const walk = (node, path) => {
    if (node && typeof node === 'object') {
      for (const [key, child] of Object.entries(node)) {
        const next = Array.isArray(node) ? `${path}[${key}]` : identifier.test(key) ? `${path}.${key}` : `${path}[${JSON.stringify(key)}]`;
        if (!Array.isArray(node) && key.toLowerCase().includes(needle)) paths.push({ path: next, context: excerpt(typeof child === 'string' ? child.split(/\r?\n/)[0] : JSON.stringify(child), needle) });
        else if (child === null || typeof child !== 'object') {
          const line = String(child).split(/\r?\n/).find((part) => part.toLowerCase().includes(needle));
          if (line !== undefined) paths.push({ path: next, context: excerpt(line, needle) });
        }
        walk(child, next);
      }
    }
  };
  walk(tree, '');
  return paths;
}
export function matchingRows(record, table, fields, term) {
  if (!term) throw errUsage('A search term is required');
  const rows = [];
  const needle = term.toLowerCase();
  for (const field of fields) {
    const text = String(value(record[field]) ?? '');
    let matches = 0;
    const lines = [];
    let context = '';
    for (const [index, line] of text.split(/\r?\n/).entries()) {
      const lower = line.toLowerCase();
      let position = 0;
      let count = 0;
      while ((position = lower.indexOf(needle, position)) !== -1) {
        count++;
        position += needle.length;
      }
      if (count) {
        matches += count;
        lines.push(index + 1);
        if (!context) context = excerpt(line, needle);
      }
    }
    if (!matches) continue;
    // A field that does not parse, or matches only across its JSON punctuation, keeps the line view.
    // Paths are capped like the excerpt, so a common term cannot return more than the source; pathCount keeps the total.
    const found = jsonPaths(text, needle);
    const paths = found.slice(0, MAX_PATHS).map((hit) => ({ ...hit, path: `${field}${hit.path}` }));
    rows.push({ table, name: String(value(record.name) ?? value(record.label) ?? value(record.short_description) ?? value(record.sys_id)),
      field, lines: lines.join(','), matches, context: paths.length ? `${paths[0].path}: ${paths[0].context}` : context, sys_id: value(record.sys_id), ...(paths.length ? { paths, pathCount: found.length } : {}) });
  }
  return rows;
}

export async function searchGraphQL(app, options) {
  const { term, table, scope, allScopes = true, includeUx = false, searchGroup = 'sn_devstudio.Studio Search Group',
    limit = 100, pageSize = 250, maxPages = 20, maxRequests = 1000 } = options;
  if (!term?.trim()) throw errUsage('A search term is required');
  literal(term, 'Search term');
  if (scope) literal(scope, 'Scope');
  if (table && !identifier.test(table)) throw errUsage('Invalid table identifier');
  for (const [name, number, max] of [['limit', limit, 100000], ['page-size', pageSize, 1000],
    ['max-pages', maxPages, 1000], ['max-requests', maxRequests, 10000]]) {
    if (!Number.isInteger(number) || number < 1 || number > max) throw errUsage(`${name} must be an integer from 1 to ${max}`);
  }
  if (!allScopes && !scope) throw errUsage('--no-all-scopes requires an explicit --scope');
  const base = app.getEffectiveInstance();
  let requests = 0;
  const coverage = [];
  const records = [];
  const definitions = new Map(Object.entries(CODESEARCH_CATALOG).map(([name, fields]) => [name, { fields: [...fields], filters: [] }]));
  // Search-group configuration is additive; never silently omit configured fields.
  let configuration = { status: 'complete' };
  try {
    const params = new URLSearchParams({ sysparm_query: `search_group.name=${literal(searchGroup, 'Search group')}^ORDERBYsys_id`,
      sysparm_limit: '1001', sysparm_fields: 'table,search_fields,additional_filter', sysparm_display_value: 'false' });
    requests++;
    const payload = await app.sdk.request(`${base}/api/now/table/sn_codesearch_table?${params}`);
    if (!Array.isArray(payload?.result)) throw fail('Unreadable sn_codesearch_table response');
    if (payload.result.length > 1000) throw fail('Search configuration exceeds 1000 rows');
    for (const row of payload.result) {
      const name = value(row.table);
      const fields = String(value(row.search_fields) ?? '').split(/[,\s]+/).filter(Boolean);
      if (!identifier.test(name) || !fields.length || fields.some((f) => !identifier.test(f)) || !Object.hasOwn(row, 'additional_filter')) {
        throw fail('Invalid configured table or search fields');
      }
      const definition = definitions.get(name) || { fields: [], filters: [] };
      definition.fields = [...new Set([...definition.fields, ...fields])];
      const filter = String(value(row.additional_filter) ?? '').replace(/\^EQ$/, '');
      if (/javascript:|(?:^|\^)ORDERBY|(?:^|\^)GROUPBY|(?:^|\^)EQ(?:\^|$)|[\r\n\0]/i.test(filter)) {
        // Configuration is data, not permission to execute scripts or reorder.
        definition.invalidFilter = 'Configured additional_filter contains script or query control directives';
      }
      if (filter) definition.filters.push(filter);
      definitions.set(name, definition);
    }
  } catch (error) {
    if (isAccessFailure(error)) throw error;
    configuration = { status: 'partial', reason: error.message };
  }
  if (table && !definitions.has(table)) throw errUsage(`No curated or configured fields for ${table}`);
  const skipped = table || includeUx ? [] : CODESEARCH_UX_PAGES.filter((name) => definitions.has(name));
  const targets = table ? [[table, definitions.get(table)]] : [...definitions].filter(([name]) => !skipped.includes(name));
  const sources = targets.map(([name, definition]) => {
    const status = { table: name, fields: definition.fields, status: 'partial', pages: 0, fetched: 0, reason: definition.invalidFilter || 'request budget' };
    coverage.push(status);
    return { name, definition, status, fields: [...definition.fields], size: Math.min(pageSize, CODESEARCH_PAGE_SIZE[name] ?? pageSize), seen: new Set(), previous: '', page: 0, hits: [], done: Boolean(definition.invalidFilter) };
  });
  const finish = (source, reason) => { source.done = true; source.status.reason = reason; };
  const selectionFor = ({ name, definition, fields, page, size }) => {
    // Distribute restrictions into every OR/NQ branch so filters cannot escape scope.
    const branches = definition.filters.length ? definition.filters.flatMap((filter) => filter.split('^NQ')) : [''];
    const query = branches.map((filter) => [filter, scope ? `sys_scope.scope=${scope}` : '',
      fields.map((field) => `${field}LIKE${term}`).join('^OR')].filter(Boolean).join('^')).join('^NQ') + '^ORDERBYsys_id';
    const selection = [...new Set(['sys_id', ...(scope ? ['sys_scope'] : []), ...fields])].map((field) => `${field} { value }`).join(' ');
    return `${name}(queryConditions: ${JSON.stringify(query)}, pagination: {limit: ${size}, offset: ${page * size}}) { _results { ${selection} } }`;
  };
  const request = async (group) => {
    const payload = await app.sdk.request(`${base}/api/now/graphql`, { method: 'POST', ...(table ? {} : { timeout: COUNT_TIMEOUT }),
      body: JSON.stringify({ query: `query { GlideRecord_Query { ${group.map(selectionFor).join(' ')} } }` }) });
    const envelope = payload?.result ?? payload;
    if (payload?.errors?.length || envelope?.errors?.length) {
      const errors = payload.errors || envelope.errors;
      if (errors.some((error) => /UNAUTHENTICATED/i.test(error.extensions?.code || ''))) {
        throw errAuth(`GraphQL authentication rejected: ${errors.map((error) => error.message).join('; ')}`);
      }
      if (errors.some((error) => /FORBIDDEN|ACCESS_DENIED/i.test(error.extensions?.code || ''))) {
        throw errForbidden(`GraphQL access denied: ${errors.map((error) => error.message).join('; ')}`);
      }
      throw fail(errors.map((e) => e.message || String(e)).join('; '), 'graphql_error');
    }
    if (payload?.ok === false || envelope?.error) throw fail(JSON.stringify(envelope.error || payload.error));
    return envelope?.data?.GlideRecord_Query;
  };
  const readPage = (source, rows) => {
    const { name, status, fields, seen } = source;
    if (!Array.isArray(rows)) return finish(source, 'GraphQL response is missing _results');
    status.pages++;
    source.page++;
    if (!rows.length) {
      const gaps = [status.unsupportedFields?.length && `Unsupported fields: ${status.unsupportedFields.join(', ')}`,
        status.unreadable && `${status.unreadable} record(s) with a field that could not be read: ${status.unreadableFields.join(', ')}`].filter(Boolean);
      status.status = gaps.length ? 'partial' : 'complete';
      finish(source, gaps.join('; '));
      if (!gaps.length) delete status.reason;
      return;
    }
    for (const row of rows) {
      if (!row || typeof row !== 'object') return finish(source, 'GraphQL returned an unreadable row');
      const id = value(row.sys_id);
      if (!id || seen.has(id) || (source.previous && id <= source.previous)) return finish(source, 'Unstable pagination: missing, duplicate or unordered sys_id');
      if ([...fields, ...(scope ? ['sys_scope'] : [])].some((field) => !Object.hasOwn(row, field)) || (scope && row.sys_scope == null)) return finish(source, 'GraphQL omitted a requested field (schema or access restriction)');
      // A protected script reads as null: one unreadable record, not the end of the table.
      const unread = fields.filter((field) => row[field] == null);
      if (unread.length) {
        status.unreadable = (status.unreadable || 0) + 1;
        status.unreadableFields = [...new Set([...(status.unreadableFields || []), ...unread])];
      }
      source.previous = id;
      seen.add(id);
      status.fetched++;
      const hits = matchingRows(row, name, fields, term);
      if (hits.length) source.hits.push(hits);
      if (source.hits.length >= limit) return finish(source, 'record limit');
    }
    if (source.page >= maxPages) finish(source, 'page budget');
  };
  let slow = 0;
  let denied = false;
  const readGroup = async (group) => {
    if (denied) return;
    const spent = slow >= MAX_SLOW ? `Stopped: ${MAX_SLOW} requests were rate limited, or were for one table and took over ${COUNT_TIMEOUT / 1000}s, so the search stopped to spare the instance` : requests >= maxRequests ? 'request budget' : '';
    if (spent) { for (const source of group) finish(source, spent); return; }
    requests++;
    let data;
    try { data = await request(group); } catch (error) {
      if (isAccessFailure(error)) {
        denied = true;
        if (error.code === 'graphql_error') {
          throw /\b401\b|unauthorized|unauthenticated/i.test(error.message) ? errAuth(error.message) : errForbidden(error.message);
        }
        throw error;
      }
      // A rate-limit refusal (429) means the instance wants fewer requests, so it counts as slow.
      const isSlow = (error.code === CodeNetwork && /did not answer within|timed out/i.test(error.message)) || error.status === 429 || /maximum execution time|transaction cancel/i.test(error.message);
      // A slow group says nothing about its tables yet: only a table that is slow on its own counts.
      if (isSlow && (group.length === 1 || error.status === 429)) slow++;
      if (group.length > 1) {
        // One table can fail the whole request. Halve to find it; after a slow one go straight to single tables, to find it in one step.
        const size = isSlow ? 1 : Math.ceil(group.length / 2);
        if (isSlow) for (const source of group) source.alone = true;
        for (let start = 0; start < group.length; start += size) await readGroup(group.slice(start, start + size));
        return;
      }
      const [source] = group;
      // Only explicit schema-validation failures may narrow the selection.
      // Never reinterpret ACL errors or missing data as nonexistent fields.
      const missing = [...error.message.matchAll(/Cannot query field ["'](\w+)["']/g)]
        .map((match) => match[1]).filter((field) => source.fields.includes(field));
      if (missing.length && error.code === 'graphql_error') {
        source.status.unsupportedFields = [...new Set([...(source.status.unsupportedFields || []), ...missing])];
        source.fields = source.fields.filter((field) => !missing.includes(field));
        if (source.fields.length) return readGroup(group);
      }
      source.status.status = /Cannot query field|Unknown field|Unknown type/i.test(error.message) ? 'unsupported' : 'partial';
      return finish(source, error.message);
    }
    for (const source of group) readPage(source, data?.[source.name]?._results);
  };
  for (;;) {
    // Records are reported in catalog order, so a table can be skipped only when the tables before it fill the limit.
    let before = 0;
    const pending = sources.filter((source) => {
      if (!source.done && before >= limit) finish(source, 'record limit');
      before += source.hits.length;
      return !source.done;
    });
    if (!pending.length) break;
    const groups = [];
    const together = pending.filter((source) => !source.alone);
    for (let start = 0; start < together.length; start += GROUP_SIZE) groups.push(together.slice(start, start + GROUP_SIZE));
    groups.push(...pending.filter((source) => source.alone).map((source) => [source]));
    await boundedReads(groups, readGroup);
  }
  let matchedRecords = 0;
  for (const { hits, status } of sources) {
    const kept = hits.slice(0, limit - matchedRecords);
    for (const hit of kept) records.push(...hit);
    matchedRecords += kept.length;
    if (hits.length && matchedRecords >= limit) Object.assign(status, { status: 'partial', reason: 'record limit' });
  }
  const state = configuration.status === 'complete' && coverage.every((item) => item.status === 'complete') ? 'complete' :
    coverage.every((item) => item.status === 'unsupported') ? 'unsupported' : 'partial';
  return { term, count: records.length, records, recordCount: matchedRecords, fieldCount: records.length,
    matchCount: records.reduce((sum, row) => sum + row.matches, 0), status: state,
    coverage, configuration, requests, ...(skipped.length ? { skipped } : {}), hint: 'Flow internals require separate jsn flows search; no flow downloads are performed.' };
}
