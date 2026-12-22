// jsn discovery patterns operations and strategies: what the steps of an instance's Discovery patterns run, counted from
// the pattern bodies, with real blocks to copy from. A body is often 20 to 40 KB, so they are read a page at a time and
// only the counts, or the few blocks asked for, are kept.
import { AppError, CodeAPI, CodeNotFound, errUsage } from './errors.js';
import { absent, nameArg, raw, read, relatedRows, shown, SYS_ID } from './discovery-core.js';
import { usesIn } from './ndl.js';

const PAGE = 100, MAX_PATTERNS = 5000;
const MAX_LINES = 20, MAX_LINE = 200, MAX_NAME = 30;
const WHAT = {
  operations: { one: 'operation', custom: 'sa_custom_operation' },
  strategies: { one: 'parsing strategy', custom: 'sa_custom_parsing_strategy' },
};
const count = (value, fallback, max, what) => {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || value < 1 || value > max) throw errUsage(`--limit must be a whole number from 1 to ${max} for ${what}.`);
  return value;
};
const encoded = query => {
  if (query === undefined) return '';
  if (typeof query !== 'string' || !query.trim() || /[\r\n]/.test(query)) throw errUsage('--query must be an encoded query on one line.');
  return `${query.trim()}^`;
};
const cut = (text, max) => text.length > max ? `${text.slice(0, max - 1)}…` : text;
const block = text => {
  const lines = text.split('\n');
  const kept = lines.slice(0, MAX_LINES).map(line => line.length > MAX_LINE ? `${line.slice(0, MAX_LINE)}… ${line.length - MAX_LINE} more characters` : line);
  return [...kept, ...(lines.length > MAX_LINES ? [`… ${lines.length - MAX_LINES} more lines`] : [])].join('\n');
};

// Reads bodies page by page and hands each pattern's uses to visit, which returns true once it has enough.
async function scan(sdk, noun, where, visit) {
  const seen = { scanned: 0, bodies: 0, failed: [], stopped: false };
  for (let offset = 0; ; offset += PAGE) {
    const rows = await read(sdk, 'sa_pattern', `${where}ORDERBYsys_id`, 'sys_id,name,ndl', PAGE, offset, 'false');
    for (const row of rows) {
      const pattern = { sys_id: raw(row.sys_id), name: shown(row.name) };
      seen.scanned += 1;
      if (!raw(row.ndl).trim()) continue;
      seen.bodies += 1;
      let uses;
      try { uses = [...usesIn(raw(row.ndl), noun)]; } catch (error) { seen.failed.push({ ...pattern, reason: error.message }); continue; }
      if (visit(pattern, uses)) return seen;
    }
    // A page can come back short because some of its rows are not readable, so only an empty one ends the scan.
    if (!rows.length) break;
    if (offset + PAGE >= MAX_PATTERNS) { seen.stopped = true; break; }
  }
  // Nothing counted is not the same as nothing in use.
  if (!seen.scanned) throw new AppError(CodeNotFound, `No Discovery pattern ${where ? 'matches --query' : 'is on this instance'}, or the signed-in user may not read them.`, 'See the ones you can read: jsn discovery patterns list');
  if (!seen.bodies) throw new AppError(CodeAPI, `The ndl field of all ${seen.scanned} pattern(s) read came back empty, so there is nothing to count.`, 'Check that the signed-in user can read sa_pattern.ndl.');
  if (seen.bodies === seen.failed.length) throw new AppError(CodeAPI, `None of the ${seen.bodies} pattern bodies read could be parsed, so there is nothing to count: ${reasons(seen)}.`);
  return seen;
}
const reasons = seen => `${seen.failed.slice(0, 3).map(f => `${f.name} [${f.sys_id}] (${f.reason})`).join(', ')}${seen.failed.length > 3 ? ', …' : ''}`;
const notes = seen => [
  ...(seen.stopped ? [`Stopped after ${seen.scanned} patterns; narrow them with --query.`] : []),
  ...(seen.scanned > seen.bodies ? [`${seen.scanned - seen.bodies} pattern(s) have no readable body.`] : []),
  ...(seen.failed.length ? [`${seen.failed.length} pattern(s) could not be parsed and are not counted: ${reasons(seen)}.`] : []),
];

/** Each operation or strategy in use: { name, uses, patterns, example }, most used first. */
export async function catalogue(sdk, noun, { query, limit }) {
  const most = count(limit, 25, 100, 'the list'), where = encoded(query);
  const found = new Map();
  const seen = await scan(sdk, noun, where, (pattern, uses) => {
    for (const { word, id, step } of uses) {
      const key = id ?? word;
      const row = found.get(key) ?? found.set(key, { word, id, uses: 0, patterns: new Set(), example: `${cut(pattern.name, MAX_NAME)} > ${cut(step ?? '(unnamed step)', MAX_NAME)}` }).get(key);
      row.uses += 1;
      row.patterns.add(pattern.sys_id);
    }
  });
  const rows = [...found.values()].sort((a, b) => b.uses - a.uses || b.patterns.size - a.patterns.size || a.word.localeCompare(b.word));
  const shownRows = rows.slice(0, most);
  const related = relatedRows(sdk, 100);
  const names = new Map((await related.byId(`custom_${noun}`, WHAT[noun].custom, shownRows.map(r => r.id).filter(id => SYS_ID.test(id ?? '')), 'name', { denied: true }) ?? []).map(r => [raw(r.sys_id), shown(r.name)]));
  const { warnings = [], ...missing } = related.notes();
  return { records: shownRows.map(r => ({ name: r.id ? `${names.get(r.id) || r.id} (custom)` : r.word, uses: r.uses, patterns: r.patterns.size, example: r.example })),
    total: rows.length, patterns_scanned: seen.scanned, ...missing, ...(notes(seen).length || warnings.length ? { warnings: [...notes(seen), ...warnings] } : {}) };
}

/** Real blocks of one operation or strategy, one per pattern. A custom one goes by its record's name or its sys_id. */
export async function examples(sdk, noun, input, { query, limit }) {
  const { one, custom } = WHAT[noun];
  const text = nameArg(input, `The ${one}`);
  const most = count(limit, 3, 10, 'examples'), where = encoded(query);
  const onlyCustom = /\s*\(custom\)$/i.test(text);
  const name = text.replace(/\s*\(custom\)$/i, '');
  const ids = new Set(), unread = [];
  if (SYS_ID.test(name)) ids.add(name);
  else {
    try { for (const row of await read(sdk, custom, `name=${name}^ORDERBYsys_id`, 'sys_id,name', 100)) if (shown(row.name).toLowerCase() === name.toLowerCase()) ids.add(raw(row.sys_id)); } catch (error) {
      if (error.status === 403) unread.push(`${custom} was not read, so no custom one was looked for: ${error.message}`);
      else if (!absent(error.cause)) throw error;
    }
  }
  const found = [];
  const seen = await scan(sdk, noun, where, (pattern, uses) => {
    const use = uses.find(u => u.id ? ids.has(u.id) : !onlyCustom && u.word.toLowerCase() === name.toLowerCase());
    if (use) found.push({ pattern, step: use.step, block: block(use.text) });
    return found.length > most;
  });
  const warnings = [...notes(seen), ...unread];
  if (!found.length) throw new AppError(CodeNotFound, `No ${one} "${text}" in the steps of the ${seen.scanned} pattern(s) read.${warnings.length ? ` ${warnings.join(' ')}` : ''}`, `List the ones in use: jsn discovery patterns ${noun}`);
  return { name: text, examples: found.slice(0, most), more: found.length > most, ...(warnings.length ? { warnings } : {}) };
}
