// Output formatting: JSON, Markdown, Styled, Quiet

import process from 'node:process';
import fs from 'node:fs';
import { errExtractionNotFound } from './errors.js';
import { clip, summarizeResult } from './out-file.js';

export const FormatAuto = 'auto';
export const FormatJSON = 'json';
export const FormatMarkdown = 'markdown';
export const FormatStyled = 'styled';
export const FormatQuiet = 'quiet';
export const FormatCSV = 'csv';
export const FormatTSV = 'tsv';
// The names --format takes, and so the names a default from SERVICENOW_FORMAT or a config file may use.
export const FORMATS = [FormatAuto, FormatJSON, FormatMarkdown, FormatStyled, FormatQuiet, FormatCSV, FormatTSV];

/**
 * Resolve a dotpath (`.data[0].number`, `data.records.0.sys_id`) against an
 * object. Supports dotted keys and `[N]` array indexes. Returns undefined
 * when the path doesn't resolve. Dependency-free — not a jq replacement.
 */
export function resolvePath(obj, path) {
  const s = String(path || '').trim().replace(/^\./, '');
  if (!s) return undefined;
  // Tokenize on dots, '[' and ']'. Pure-integer segments become array indexes.
  const tokens = [];
  let i = 0;
  while (i < s.length) {
    const ch = s[i];
    if (ch === '.' || ch === '[' || ch === ']') { i += 1; continue; }
    let j = i;
    while (j < s.length && s[j] !== '.' && s[j] !== '[' && s[j] !== ']') j += 1;
    const part = s.slice(i, j);
    const n = Number(part);
    tokens.push(Number.isInteger(n) && String(n) === part ? n : part);
    i = j;
  }
  let cur = obj;
  for (const tok of tokens) {
    if (cur == null) return undefined;
    cur = cur[tok];
  }
  return cur;
}

export function hyperlink(text, url) {
  if (!url) return text;
  return `\x1b]8;;${url}\x07${text}\x1b]8;;\x07`;
}

function stripAnsi(str) {
  // eslint-disable-next-line no-control-regex
  return str.replace(/\x1b\[[0-9;]*[a-zA-Z]|\x1b\]8;;[^\x07]*\x07|\x1b\]8;;\x07/g, '');
}

function _visibleWidth(str) {
  return stripAnsi(str).length;
}

export function isTTY(writer) {
  if (!writer) writer = process.stdout;
  return writer.isTTY === true;
}

// Default styled-table column widths for well-known ServiceNow fields.
// Pure presentation defaults — commands can override per envelope via
// `data.columnWidths` (see writeRecordsTable).
const DEFAULT_COLUMN_WIDTHS = {
  number: 14,
  short_description: 48,
  priority: 14,
  state: 10,
  assigned_to: 15,
  risk: 10,
  name: 30,
  user_name: 15,
  email: 30,
  sys_id: 32,
  sys_updated_on: 22,
  sys_created_on: 22,
  opened_at: 22,
  closed_at: 22,
  sys_updated_by: 20,
  sys_created_by: 20,
  opened_by: 20,
  u_category: 20,
  u_subcategory: 20,
};

const warningText = warning => warning?.message ?? (typeof warning === 'string' ? warning : JSON.stringify(warning));
const notShown = opts => opts.meta?.omitted ? `Not shown: ${opts.meta.omitted.join('; ')}\n` : '';
// cutList's warning, which the CSV/TSV pagination line already says.
const isCutWarning = warning => /^Only the first \d+ records are listed;/.test(warning);

// Minimal ANSI colors — replaces chalk (only used for error/hint styling,
// which is already TTY-gated by callers).
const ansi = (code) => (text) => `\x1b[${code}m${text}\x1b[0m`;
const colorRed = ansi('31');
const colorYellow = ansi('33');

// About 5,000 tokens: enough that reading the list whole is worth a second thought.
export const LARGE_LIST_CHARS = 20000;

export class OutputWriter {
  constructor(opts = {}) {
    this.format = opts.format || FormatAuto;
    this.writer = opts.writer || process.stdout;
    this.errorWriter = opts.errorWriter || process.stderr;
    this.jqFilter = opts.jqFilter || '';
    this.verbose = opts.verbose === true;
    this.raw = opts.raw === true;
    this.outFile = '';
    this.outSaved = false;
    this.fullRequested = false;
  }

  getFormat() {
    return this.format;
  }

  setFormat(name) {
    this.format = name;
    return this;
  }

  /**
   * Set a dotpath extractor. When set, successful output is reduced to the
   * value at the path (resolved against the JSON envelope) and printed as-is.
   * Gives pipelines a dependency-free `--get` without needing jq.
   */
  setJqFilter(path) {
    this.jqFilter = path || '';
    return this;
  }

  // Leaving auto also keeps the interactive pickers closed.
  setOutFile(path) {
    this.outFile = path;
    if (this.format === FormatAuto && isTTY(this.writer)) this.format = FormatJSON;
    return this;
  }

  // --get names its path and --out saves a file to read later, so both take a write's whole result, as --full does.
  wantsAll() {
    return this.fullRequested || Boolean(this.jqFilter || this.outFile);
  }

  effectiveFormat() {
    if (this.format === FormatAuto) {
      return isTTY(this.writer) ? FormatStyled : FormatJSON;
    }
    return this.format;
  }

  // Export callers can preflight exactly the extraction that ok() will emit,
  // before creating a local file or performing another irreversible side effect.
  validateExtraction(data, opts = {}) {
    if (!this.jqFilter) return undefined;
    const envelope = { ok: true, data, summary: opts.summary || '', breadcrumbs: opts.breadcrumbs || [], ...(opts.context ? { context: opts.context } : {}) };
    const value = resolvePath(envelope, this.jqFilter);
    if (value === undefined) throw errExtractionNotFound(this.jqFilter);
    return value;
  }

  ok(data, opts = {}) {
    if (!this.outFile) return this.writeList(data, opts);
    const { writer } = this;
    let text = '';
    this.writer = { write: chunk => { text += chunk; } };
    try { this.writeResult(data, opts); } finally { this.writer = writer; }
    this.save(text, this.jqFilter ? this.validateExtraction(data, opts) : data, opts);
  }

  // A list printed into a pipe is usually read whole by whatever ran jsn, often an
  // agent's context. Past LARGE_LIST_CHARS, stderr names --out, which saves the rows
  // and prints a summary. Saving without being asked is left to the caller (#821):
  // a pipe into jq looks the same as an agent's capture.
  writeList(data, opts) {
    if (this.fullRequested || isTTY(this.writer) || !Array.isArray(data?.records)) return this.writeResult(data, opts);
    const { writer } = this;
    let chars = 0;
    this.writer = { write: chunk => { chars += chunk.length; return writer.write(chunk); } };
    try { this.writeResult(data, opts); } finally { this.writer = writer; }
    if (chars > LARGE_LIST_CHARS) this.errorWriter.write(`Hint: this list printed ${chars} characters; --out <file> saves it and prints a summary and a sample.\n`);
  }

  // A command whose result is a document rather than an envelope.
  writeDocument(text, data) {
    if (this.outFile) this.save(text, data, { document: true });
    else this.writer.write(text);
  }

  // The command has already run, so a result that cannot be saved is printed whole.
  save(text, data, opts = {}) {
    const out = this.outFile, first = !this.outSaved;
    this.outSaved = true;
    try {
      fs.writeFileSync(out, text, { flag: first ? 'wx' : 'a', mode: 0o600 });
    } catch (error) {
      let partial = '';
      if (first && error.code !== 'EEXIST') {
        try { fs.rmSync(out, { force: true }); } catch (cleanup) { partial = ` A partial file may remain (${cleanup.message}).`; }
      }
      this.writer.write(text);
      for (const warning of this.heldWarnings || []) this.errorWriter.write(`Warning: ${warningText(warning)}\n`);
      this.errorWriter.write(`Error: the result was not saved to ${out} (${error.message}); it is printed in full above.${partial}\n`);
      process.exitCode = 1;
      return;
    }
    const saved = { out, bytes: Buffer.byteLength(text), ...(opts.document ? {} : this.jqFilter ? { get: this.jqFilter } : { format: this.effectiveFormat() }), ...(opts.summary ? { summary: clip(opts.summary.split('\n')[0], 200) } : {}), ...summarizeResult(data), ...(this.jqFilter && this.heldWarnings?.length ? { warnings: this.heldWarnings } : {}) };
    if (isTTY(this.writer)) {
      this.writer.write(`Saved ${saved.bytes} bytes${saved.rows === undefined ? '' : `, ${saved.rows} row(s),`} to ${out}\n`);
      if (saved.summary) this.writer.write(`${saved.summary}\n`);
      for (const row of saved.sample || (saved.fields ? [saved.fields] : [])) this.writer.write(`  ${JSON.stringify(row)}\n`);
      // Only the styled view printed warnings already; CSV, TSV and Markdown leave them to this list.
      const shown = this.effectiveFormat() === FormatStyled && !this.jqFilter ? (data?.query_validation ? data.warnings : opts.meta?.warnings) || [] : [];
      for (const warning of new Set([...(saved.warnings || []), ...(opts.meta?.warnings || [])])) if (!shown.includes(warning) && !(this.cutShown && isCutWarning(warning))) this.errorWriter.write(`Warning: ${warningText(warning)}\n`);
      return;
    }
    const { notice, context, meta } = opts;
    this.writer.write(JSON.stringify({ ok: true, data: saved, ...(notice ? { notice } : {}), ...(context ? { context } : {}), ...(meta ? { meta } : {}) }) + '\n');
  }

  writeResult(data, opts = {}) {
    if (this.effectiveFormat() === FormatStyled && !this.jqFilter) {
      for (const warning of (data?.query_validation ? data.warnings : opts.meta?.warnings) || [] ) this.errorWriter.write(`Warning: ${warning}\n`);
    }
    // --get extractor: resolve against the JSON envelope and print just that
    // value as JSON. Takes precedence over styling/table formats — a path
    // extract is inherently scriptable, not presentational.
    //
    // A path that does not resolve is an error, not a value. Stringifying
    // `undefined` printed the literal token `undefined` and exited 0, so a
    // typo looked like a successful empty result until the next tool in the
    // pipeline failed to parse it. Present null/false/0/"" still print as-is.
    if (this.jqFilter) {
      const value = this.validateExtraction(data, opts);
      // The extracted rows leave the query's validation behind, so say on stderr that the filter was not verified, unless the path asks for it.
      if (data?.query_validation && !/^\.?data(\.(query_validation|warnings)\b.*)?$/.test(this.jqFilter)) this.writeWarnings(data, opts);
      const indent = this.verbose && !this.raw ? 2 : undefined;
      const text = this.raw && typeof value === 'string' ? value : JSON.stringify(value, null, indent);
      this.writer.write(text + '\n');
      return;
    }

    const format = this.effectiveFormat();
    switch (format) {
      case FormatJSON:
        return this.writeJSON(data, opts);
      case FormatMarkdown:
        return this.writeMarkdown(data, opts);
      case FormatQuiet:
        return this.writeQuiet(data, opts);
      case FormatCSV:
        return this.writeCSV(data, opts);
      case FormatTSV:
        return this.writeDelimited(data, '\t', tsvEscape, 'TSV', opts);
      case FormatStyled:
        return this.writeStyled(data, opts);
      default:
        return this.writeJSON(data, opts);
    }
  }

  err(error) {
    const format = this.effectiveFormat();
    const e = error.code ? error : { code: 'unknown', message: String(error), hint: '' };
    const resp = { ok: false, error: e.message, code: e.code, hint: e.hint || '' };
    if (e.query_validation) resp.query_validation = e.query_validation;
    if (e.resolution) resp.resolution = e.resolution;
    if (e.context) resp.context = e.context;
    // Only for jsn mcp, which puts the approval to a person; the CLI envelope is unchanged.
    if (e.approval && process.env.JSN_MCP_PIN) resp.approval = e.approval;
    if (e.status === 401 || e.status === 403) resp.status = e.status;
    if (e.recovery) {
      resp.recovery = e.recovery;
      if (Object.hasOwn(e, 'profile')) resp.profile = e.profile;
    }
    // Captured browser sessions cannot be renewed, so the machine envelope
    // must carry the same recapture marker the in-process error exposes.
    if (e.recapture_required) resp.recapture_required = true;
    switch (format) {
      case FormatJSON:
      case FormatQuiet:
        this.writer.write(JSON.stringify(resp, null, this.verbose ? 2 : undefined) + '\n');
        break;
      case FormatMarkdown:
        this.writer.write(`**Error (${e.code})**: ${e.message}\n`);
        if (e.hint) this.writer.write(`\n*Hint: ${e.hint}*\n`);
        break;
      default:
        if (isTTY(this.writer)) {
          this.writer.write(colorRed(`Error (${e.code}): ${e.message}\n`));
          if (e.hint) this.writer.write(colorYellow(`Hint: ${e.hint}\n`));
        } else {
          this.writer.write(JSON.stringify(resp, null, this.verbose ? 2 : undefined) + '\n');
        }
    }
  }

  /**
   * Write one item of an event stream (e.g. `records watch`).
   *
   * A stream cannot use the single-envelope `ok()`, so this method emits one
   * compact JSON object per line — newline-delimited JSON, the shape agents
   * and scripts can consume incrementally without buffering the whole run.
   * Human formats print `opts.line` (domain-formatted by the command) and
   * fall back to the JSON line when the command supplied none.
   *
   * `--get` stays meaningful: the path is resolved against each event, and
   * a path that does not resolve emits `null` rather than aborting the
   * stream mid-observation.
   */
  writeEvent(data, opts = {}) {
    const format = this.effectiveFormat();
    if (format === FormatStyled || format === FormatMarkdown) {
      this.writer.write(`${opts.line ?? JSON.stringify(data)}\n`);
      return;
    }
    if (this.jqFilter) {
      const value = resolvePath(data, this.jqFilter);
      this.writer.write(`${JSON.stringify(value === undefined ? null : value)}\n`);
      return;
    }
    this.writer.write(`${JSON.stringify(data)}\n`);
  }

  writeJSON(data, opts) {
    const resp = { ok: true, data };
    if (this.verbose) {
      resp.summary = opts.summary || '';
      resp.breadcrumbs = opts.breadcrumbs || [];
    }
    if (opts.notice) resp.notice = opts.notice;
    if (opts.context) resp.context = opts.context;
    if (opts.meta) resp.meta = opts.meta;
    this.writer.write(JSON.stringify(resp, null, this.verbose ? 2 : undefined) + '\n');
  }

  writeQuiet(data, opts = {}) {
    this.writer.write(JSON.stringify(data, null, 2) + '\n');
    if (notShown(opts)) this.errorWriter.write(notShown(opts));
  }

  writeMarkdown(data, opts) {
    if (opts.summary) {
      this.writer.write(opts.summary + '\n\n');
    }

    let block = false;
    if (Array.isArray(data)) {
      this.writeMarkdownTable(data);
    } else if (data && typeof data === 'object') {
      if (Array.isArray(data.records) && data.records.length > 0) {
        this.writeMarkdownTable(data.records);
      } else {
        block = true;
        this.writer.write('```json\n');
        this.writer.write(JSON.stringify(data, null, 2));
        this.writer.write('\n```\n');
      }
    } else {
      this.writer.write(String(data) + '\n');
    }
    // The JSON block already carries data.warnings.
    this.writeWarnings(block ? {} : data, opts);
    if (notShown(opts)) this.writer.write(`\n${notShown(opts)}`);

    if (opts.breadcrumbs && opts.breadcrumbs.length > 0) {
      this.writer.write('\n### Hints\n');
      for (const bc of opts.breadcrumbs) {
        this.writer.write(`- **${bc.action}**: \`${bc.cmd}\` — ${bc.description}\n`);
      }
    }
  }

  writeMarkdownTable(rows) {
    if (!Array.isArray(rows) || rows.length === 0) {
      this.writer.write('(no results)\n');
      return;
    }
    const columns = Object.keys(rows[0]);
    // Header
    this.writer.write('| ' + columns.join(' | ') + ' |\n');
    // Separator
    this.writer.write('| ' + columns.map(c => '-'.repeat(c.length)).join(' | ') + ' |\n');
    // Rows
    for (const row of rows) {
      const cells = columns.map(col => {
        const val = row[col];
        if (val == null) return '';
        if (typeof val === 'object') {
          if (val.display_value != null) return String(val.display_value);
          if (val.value != null) return String(val.value);
          return JSON.stringify(val);
        }
        return String(val);
      });
      this.writer.write('| ' + cells.join(' | ') + ' |\n');
    }
  }

  writeCSV(data, opts) {
    return this.writeDelimited(data, ',', csvEscape, 'CSV', opts);
  }

  // CSV, TSV and Markdown carry no envelope, so the command's warnings go to stderr, once each; --out lists them itself, or prints them with a result it cannot save.
  writeWarnings(data, opts = {}, skip = () => false) {
    const warnings = [...new Set([...(Array.isArray(data?.warnings) ? data.warnings : []), ...(opts.meta?.warnings || [])])].filter(warning => !skip(warning));
    if (this.outFile) this.heldWarnings = warnings;
    else for (const warning of warnings) this.errorWriter.write(`Warning: ${warningText(warning)}\n`);
  }

  writeDelimited(data, delimiter, escape, label, opts = {}) {
    let cut = false;
    // Delimited stdout contains only the table, even on a terminal. Pagination is
    // diagnostic output, not an extra row that spreadsheet readers must skip.
    if (Array.isArray(data)) {
      this.writeDelimitedTable(data, delimiter, escape);
    } else if (data && typeof data === 'object' && Array.isArray(data.records)) {
      // An empty list still names its columns, sys_id first as formatRecordForDisplay writes them.
      const header = !data.records.length && Array.isArray(data.columns) && data.columns.length && data.columns.every(column => typeof column === 'string' && column !== '*') ? [...new Set(['sys_id', ...data.columns])] : null;
      if (header) this.writer.write(header.map(escape).join(delimiter) + '\n');
      else this.writeDelimitedTable(data.records, delimiter, escape);
      const page = data.pagination;
      // Hand-written lists spell the flag has_more.
      if (page?.hasMore === true || page?.has_more === true) {
        cut = true;
        const count = data.records.length;
        const total = Number.isSafeInteger(page.total) && page.total >= 0
          ? ` of ${page.total}` : '';
        const unknown = total ? '' : '; total unknown';
        // List commands advance the requested window, including short pages.
        // Do not guess an offset when the envelope lacks that context.
        const nextOffset = Number.isSafeInteger(page.offset) && page.offset >= 0
          && Number.isSafeInteger(page.limit) && page.limit > 0
          && Number.isSafeInteger(page.offset + page.limit)
          ? `; next offset ${page.offset + page.limit}` : '';
        this.errorWriter.write(`${label} pagination: returned ${count}${total} records${unknown}; more available${nextOffset}.\n`);
      }
    } else {
      this.writeDelimitedTable([data], delimiter, escape);
    }
    this.cutShown = cut;
    this.writeWarnings(data, opts, warning => cut && isCutWarning(warning));
    if (notShown(opts)) this.errorWriter.write(notShown(opts));
  }

  writeCSVTable(rows) {
    return this.writeDelimitedTable(rows, ',', csvEscape);
  }

  writeDelimitedTable(rows, delimiter, escape) {
    if (!Array.isArray(rows) || rows.length === 0) {
      this.writer.write('');
      return;
    }
    // Every row's keys, first seen first: a later row's extra column still gets a header.
    const columns = [...new Set(rows.flatMap(row => Object.keys(row)))];
    this.writer.write(columns.map(escape).join(delimiter) + '\n');
    for (const row of rows) {
      const cells = columns.map((col) => {
        const val = Object.hasOwn(row, col) ? row[col] : undefined;
        if (val == null) return '';
        if (typeof val === 'object') {
          if (val.display_value != null) return escape(val.display_value);
          if (val.value != null) return escape(val.value);
          return escape(JSON.stringify(val));
        }
        return escape(val);
      });
      this.writer.write(cells.join(delimiter) + '\n');
    }
  }

  writeStyled(data, opts) {
    // ── The `_formatted` interface ──────────────────────────────────────
    // Commands may ship a pre-rendered styled view as `data._formatted`
    // (a plain string). The writer ensures a trailing newline and suppresses both
    // opts.summary and the records table / field-dump renderers — the
    // curated visual IS the output. JSON/quiet/markdown/csv formats ignore
    // `_formatted` entirely and serialize the full envelope as usual, so
    // scripting (`--json`, `--get`) is unaffected.
    //
    // This is the documented escape hatch for command-curated visuals
    // (auth status, cmdb show cards/trees, docs search results, …). View
    // logic belongs in the command that owns the domain — output.js stays
    // generic. Other underscore-prefixed side-channel keys commands may
    // attach: `_context` ({instance_url, table} consumed by the record
    // renderer), `_attachments`, `_variables`, `_choices`, `_audit`, `_variable_sets` (record card sections), plus
    // `records`/`columns`/`table`/`relationships` for the generic table and
    // record views below.
    // `_methods`, `_functions`, `_connections` and `_import_rows` are read by scripts; the card skips them.
    const hasFormatted = data && typeof data === 'object' && data._formatted;

    // Lines an onShow hook returned (restmessage, soapmessages, aliases, import show).
    if (opts.details) this.writer.write(opts.details.join('\n') + '\n');

    if (opts.summary && !hasFormatted) {
      this.writer.write(opts.summary + '\n\n');
    }

    if (Array.isArray(data)) {
      for (const row of data) {
        const firstVal = Object.values(row)[0];
        this.writer.write(String(firstVal) + '\n');
      }
    } else if (data && typeof data === 'object') {
      if (data._formatted) {
        this.writer.write(data._formatted.endsWith('\n') ? data._formatted : data._formatted + '\n');
      }

      const { isRecord, tableName } = detectRecord(data);
      if (isRecord && !data._formatted) {
        // _formatted (e.g. cmdb show card) replaces the raw field dump —
        // the visual is the curated view; JSON/quiet keep full data.
        this.writeFormattedRecord(data, tableName);
        this.writer.write(notShown(opts));
      }

      if (Array.isArray(data.warnings) && data.warnings.length > 0 && !data._formatted) {
        for (const w of data.warnings) {
          this.writer.write(colorYellow(`⚠ ${w}\n`));
        }
      }

      if (Array.isArray(data.records) && data.records.length > 0) {
        // A _formatted visual (e.g. cmdb relationship tree) replaces the
        // flat table in styled mode — showing both is noise.
        if (!data._formatted) {
          this.writeRecordsTable(data);
        }
      }
    } else {
      if (!opts.summary) {
        this.writer.write(String(data) + '\n');
      }
    }

    if (opts.breadcrumbs && opts.breadcrumbs.length > 0) {
      this.writer.write('\n');
      for (const bc of opts.breadcrumbs) {
        this.writer.write(`  → ${bc.action}: ${bc.cmd} — ${bc.description}\n`);
      }
    }
  }

  writeRecordsTable(data) {
    const records = data.records;
    const columns = data.columns || (records.length > 0 ? Object.keys(records[0]) : []);
    const table = data.table || '';
    const instanceURL = data.context?.instance_url || '';

    // Default per-column widths for known ServiceNow fields; unknown columns
    // fall back to 20. Commands may override/extend per call by attaching
    // `data.columnWidths = { <col>: <width> }` — hints win over defaults.
    const colWidths = { ...DEFAULT_COLUMN_WIDTHS, ...(data.columnWidths || {}) };

    this.writer.write('\n');

    // Header
    for (const col of columns) {
      const width = colWidths[col] || 20;
      this.writer.write(col + ' '.repeat(Math.max(0, width - col.length)) + '  ');
    }
    this.writer.write('\n');

    // Separator
    for (const col of columns) {
      const width = colWidths[col] || 20;
      this.writer.write('-'.repeat(width) + '  ');
    }
    this.writer.write('\n');

    // Rows (limit to 20)
    const limit = Math.min(records.length, 20);
    for (let i = 0; i < limit; i++) {
      const row = records[i];
      for (let j = 0; j < columns.length; j++) {
        const col = columns[j];
        // Coerce to string — rows can carry ServiceNow reference objects
        // ({display_value, value}) and numeric cells (e.g. cmdb depth)
        let val = getDisplayValue(row[col]);
        const width = colWidths[col] || 20;

        if (j === 0 && instanceURL && table && row.sys_id && isTTY(this.writer)) {
          const url = getTableURL(instanceURL, table, row.sys_id);
          val = hyperlink(val, url);
        }

        const visible = stripAnsi(val);
        let display = val;
        if (visible.length > width) {
          display = visible.slice(0, width - 3) + '...';
          if (val !== visible) {
            if (j === 0 && instanceURL && table && row.sys_id) {
              const url = getTableURL(instanceURL, table, row.sys_id);
              display = hyperlink(display, url);
            }
          }
        }

        this.writer.write(display);
        this.writer.write(' '.repeat(Math.max(0, width - stripAnsi(display).length)) + '  ');
      }
      this.writer.write('\n');
    }

    if (records.length > limit) {
      this.writer.write(`\n... and ${records.length - limit} more\n`);
    }
  }

  writeFormattedRecord(data, table) {
    // Get instance URL from _context
    let instanceURL = '';
    if (data._context && typeof data._context === 'object') {
      instanceURL = data._context.instance_url || '';
      delete data._context;
    }

    let title = '';
    if (data.number) {
      title = getDisplayValue(data.number);
    }
    if (!title && data.name) {
      title = getDisplayValue(data.name);
    }
    if (!title && table) title = table;

    this.writer.write(`\n${title} (${table})\n\n`);

    const groups = {
      Core: ['number', 'sys_id', 'sys_class_name', 'state', 'active', 'short_description', 'description', 'priority', 'urgency', 'impact', 'risk', 'type'],
      People: ['opened_by', 'assigned_to', 'assignment_group', 'closed_by', 'requested_by', 'additional_assignee_list', 'watch_list'],
      'Status': ['approval', 'approval_set', 'approval_history', 'escalation', 'made_sla', 'on_hold', 'on_hold_reason'],
      'Dates & Times': ['opened_at', 'sys_created_on', 'sys_updated_on', 'closed_at', 'work_start', 'work_end', 'due_date', 'expected_start', 'sla_due', 'activity_due'],
      System: ['sys_domain', 'sys_domain_path', 'sys_created_by', 'sys_updated_by', 'sys_mod_count', 'sys_tags'],
    };

    const displayed = new Set();

    for (const [groupName, fields] of Object.entries(groups)) {
      let hasFields = false;
      let groupContent = '';
      for (const field of fields) {
        if (field in data) {
          displayed.add(field);
          const displayVal = getDisplayValue(data[field]);
          if (displayVal !== '' || field === 'description' || field === 'short_description') {
            if (!hasFields) {
              hasFields = true;
              groupContent = `─ ${groupName} ─\n`;
            }
            if (displayVal.includes('\n')) {
              groupContent += `  ${field}:\n`;
              for (const line of displayVal.split('\n')) {
                groupContent += `    ${line}\n`;
              }
            } else {
              groupContent += `  ${field}:  ${displayVal}\n`;
            }
          }
        }
      }
      if (hasFields) {
        this.writer.write(groupContent);
        this.writer.write('\n');
      }
    }

    const otherFields = Object.keys(data).filter(f => !displayed.has(f) && !f.startsWith('_') && f !== 'relationships').sort();
    if (otherFields.length > 0) {
      this.writer.write('─ Other ─\n');
      for (const field of otherFields) {
        const displayVal = getDisplayValue(data[field]);
        if (displayVal.includes('\n')) {
          this.writer.write(`  ${field}:\n`);
          for (const line of displayVal.split('\n')) {
            this.writer.write(`    ${line}\n`);
          }
        } else {
          this.writer.write(`  ${field}:  ${displayVal}\n`);
        }
      }
      this.writer.write('\n');
    }

    // Inline relationships (e.g. cmdb show). Grouped shape:
    // { parents: [], siblings: [], children: [], counts: {} } renders as
    // sections; a flat array renders as one compact list.
    if (data.relationships && typeof data.relationships === 'object' && !Array.isArray(data.relationships)) {
      const renderGroup = (label, rows, total, arrow, viaKey) => {
        if ((!rows || rows.length === 0) && !total) return;
        const capNote = total && total > (rows?.length || 0) ? ` (showing ${rows.length} of ${total})` : '';
        this.writer.write(`─ ${label}${capNote} ─\n`);
        for (const rel of rows || []) {
          const via = viaKey && rel[viaKey] ? ` (via ${rel[viaKey]})` : '';
          this.writer.write(`  ${arrow} ${rel.name} (${rel.class}) — ${rel.type}${via}\n`);
        }
        this.writer.write('\n');
      };
      const counts = data.relationships.counts || {};
      renderGroup('Parents', data.relationships.parents, counts.parents, '↑');
      renderGroup('Siblings', data.relationships.siblings, counts.siblings, '↔', 'via');
      renderGroup('Children', data.relationships.children, counts.children, '↓');
    } else if (Array.isArray(data.relationships) && data.relationships.length > 0) {
      this.writer.write('─ Relationships ─\n');
      for (const rel of data.relationships) {
        const arrow = rel.direction === 'upstream' ? '↑' : '↓';
        this.writer.write(`  ${arrow} ${rel.name} (${rel.class}) — ${rel.type}\n`);
      }
      this.writer.write('\n');
    }

    // Column choices (columns show): which table's sys_choice list applies.
    if (data._choices && typeof data._choices === 'object') {
      const c = data._choices;
      const own = c.source === c.table;
      const count = c.truncated ? `first ${c.choices.length}` : c.choices?.length;
      const others = (c.searched || []).filter(name => name !== c.source).join(', ');
      const title = c.error || c.choice_table ? '' : !c.source ? ` (none active found on ${others})`
        : own ? ` (${count} on ${c.source})` : ` (${count} inherited from ${c.source}; none active on ${others})`;
      this.writer.write(`─ Choices${title} ─\n`);
      if (c.error) this.writer.write(`  Unavailable: ${c.error}\n`);
      if (!c.error && !c.choice_table && !c.source) this.writer.write('  Row ACLs can hide sys_choice rows, so this does not prove the field has none.\n');
      if (c.choice_table) {
        const from = [c.choice_table, c.choice_field].filter(Boolean).join('.');
        this.writer.write(`  Defined by the choice table ${from}${c.choice_field ? `: jsn columns show ${from}` : ''}\n`);
      }
      for (const row of c.choices || []) {
        this.writer.write(`  value: ${row.value} | label: ${row.label} | sequence: ${row.sequence}${row.dependent_value ? ` | dependent_value: ${row.dependent_value}` : ''}${row.inactive ? ' | inactive: true' : ''}\n`);
      }
      if (c.truncated) this.writer.write(`  All: jsn records list --table sys_choice --query "name=${c.source}^element=${c.element}^language=en" --limit 1000\n`);
      this.writer.write('\n');
    }

    // Audit verdict (columns show): whether changes to the column reach sys_audit.
    if (data._audit && typeof data._audit === 'object') {
      const a = data._audit;
      this.writer.write('─ Audit ─\n');
      this.writer.write(a.error ? `  Unavailable: ${a.error}\n` : `  ${a.table}.${a.field}: ${a.audited ? 'audited' : 'not audited'}. ${a.reason}\n`);
      for (const item of a.attribute_disagreements || []) this.writer.write(`  Disagreement: ${item.table}.${item.field} ${item.attribute}: attributes string ${item.attributes_string ?? 'absent'}, sys_schema_attribute_m2m ${item.attribute_row ?? 'absent'}\n`);
      this.writer.write('\n');
    }

    if (data._essential && typeof data._essential === 'object') {
      for (const [name, related] of Object.entries(data._essential)) {
        this.writer.write(`─ Essential: ${name} (${related.loaded} loaded${related.has_more ? ', more available' : ''}) ─\n`);
        if (related.status !== 'loaded') this.writer.write(`  Unavailable: ${related.error?.message || 'Read could not be completed.'}\n`);
        for (const row of related.records || []) {
          const fields = Object.entries(row).filter(([field]) => field !== 'sys_id').map(([field, value]) => `${field}: ${getDisplayValue(value)}`);
          this.writer.write(`  ${fields.join(' | ')}\n`);
        }
        this.writer.write(`  ${related.visibility}\n`);
        if (related.command) this.writer.write(`  Retrieve: ${related.command}\n`);
        this.writer.write('\n');
      }
    }

    if (data._related && typeof data._related === 'object') {
      this.writer.write('─ Related lists ─\n');
      for (const list of data._related.nonempty || []) {
        this.writer.write(`  ${list.label}: ${list.count}\n`);
        if (list.command) this.writer.write(`  Retrieve: ${list.command}\n`);
      }
      this.writer.write(`  Coverage: ${data._related.coverage?.state || 'unknown'}; counts reflect aggregate API access and visible metadata.\n`);
      for (const warning of data._related.coverage?.warnings || []) this.writer.write(`  Unknown (${warning.source}): ${warning.reason}\n`);
      this.writer.write('\n');
    }

    // ── Attachments ──
    if (data._attachments && Array.isArray(data._attachments) && data._attachments.length > 0) {
      this.writer.write('─ Attachments ─\n');
      for (const att of data._attachments) {
        const fileName = getDisplayValue(att.file_name);
        const createdBy = getDisplayValue(att.sys_created_by);
        const createdOn = getDisplayValue(att.sys_created_on);
        this.writer.write(`  ${fileName}  (by ${createdBy}, ${createdOn})\n`);
      }
      this.writer.write('\n');
    }

    // ── Catalog Variables ──
    const writeVariable = (v, indent) => {
      const q = v.question || '';
      const val = v.value || '';
      if (val.includes('\n')) {
        this.writer.write(`${indent}${q}:\n`);
        for (const line of val.split('\n')) {
          this.writer.write(`${indent}  ${line}\n`);
        }
      } else {
        this.writer.write(`${indent}${q}:  ${val}\n`);
      }
    };
    if (data._variables && Array.isArray(data._variables) && data._variables.length > 0) {
      this.writer.write('─ Catalog Variables ─\n');
      for (const v of data._variables) writeVariable(v, '  ');
      this.writer.write('\n');
    }
    for (const variableSet of Array.isArray(data._variable_sets) ? data._variable_sets : []) {
      this.writer.write(`─ Variable set: ${variableSet.set} ─\n`);
      variableSet.rows.forEach((row, index) => {
        this.writer.write(`  Row ${index + 1}\n`);
        for (const v of row) writeVariable(v, '    ');
      });
      this.writer.write('\n');
    }

    if (instanceURL && table) {
      const sysID = getDisplayValue(data.sys_id);
      if (sysID) {
        const urlTable = table.toLowerCase().replace(/\s+/g, '_');
        const recordURL = getTableURL(instanceURL, urlTable, sysID);
        this.writer.write(`Link:  ${recordURL}\n\n`);
      }
    }
  }
}

function detectRecord(data) {
  let hasSysID = false;
  let hasSysClass = false;
  let tableName = '';

  if (data.sys_id) hasSysID = true;
  if (data.sys_class_name) {
    hasSysClass = true;
    const sc = data.sys_class_name;
    if (typeof sc === 'object') {
      tableName = sc.display_value || sc.value || '';
    } else {
      tableName = sc;
    }
  }

  if (!tableName && data.number) {
    const num = data.number;
    const numStr = typeof num === 'object' ? (num.display_value || num.value) : num;
    if (numStr && numStr.length > 3) {
      const prefix = numStr.slice(0, 3);
      const map = { INC: 'incident', CHG: 'change_request', RIT: 'sc_req_item', SCT: 'sc_task', PRB: 'problem' };
      if (map[prefix]) tableName = map[prefix];
    }
  }

  // Explicit table stamp set by command handlers (e.g. _context.table on
  // cmdb_rel_ci rows, which have neither sys_class_name nor number).
  if (!tableName && data._context && typeof data._context === 'object' && data._context.table) {
    tableName = data._context.table;
  }

  return { isRecord: hasSysID && (hasSysClass || tableName), tableName };
}

export function getTableURL(instance, table, sysID) {
  const mapped = {
    sys_decision: `now/workflow-studio/builder?table=sys_decision&sysId=${sysID}`,
    sys_rest_message: `nav_to.do?uri=sys_rest_message.do?sys_id=${sysID}`,
    sysevent_email_action: `nav_to.do?uri=sysevent_email_action.do?sys_id=${sysID}`,
    sysevent_in_email_action: `nav_to.do?uri=sysevent_in_email_action.do?sys_id=${sysID}`,
    soap_message: `nav_to.do?uri=soap_message.do?sys_id=${sysID}`,
    sys_security_acl: `nav_to.do?uri=sys_security_acl.do?sys_id=${sysID}`,
    sys_user_role: `nav_to.do?uri=sys_user_role.do?sys_id=${sysID}`,
    sys_db_object: `nav_to.do?uri=sys_db_object.do?sys_id=${sysID}`,
  };
  const path = mapped[table] || `${table}.do?sys_id=${sysID}`;
  return `${instance}/${path}`;
}

export function getDisplayValue(val) {
  if (val == null) return '';
  if (typeof val === 'string') return val;
  if (typeof val === 'object') {
    if (val.display_value != null) return String(val.display_value);
    if (val.value != null) return String(val.value);
    return JSON.stringify(val);
  }
  return String(val);
}

// Backslash escapes keep each TSV record on one physical line, including headers.
export function tsvEscape(val) {
  return String(val ?? '').replace(/[\\\t\n\r]/g, ch => ({ '\\': '\\\\', '\t': '\\t', '\n': '\\n', '\r': '\\r' })[ch]);
}

/** Escape a single CSV field: quote when it contains a delimiter, quote, or newline. */
export function csvEscape(val) {
  if (val == null) return '';
  const s = String(val);
  if (/[",\n\r]/.test(s)) {
    return '"' + s.replace(/"/g, '""') + '"';
  }
  return s;
}
