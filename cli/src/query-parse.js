// Encoded-query tokenizer. This module classifies; it never rewrites,
// re-encodes, substitutes or drops any part of the caller's string.
//
// The parser understands the surface jsn users type, not the whole platform:
// ^-separated clauses, ^OR / ^NQ / ^EQ connectors, ORDERBY / ORDERBYDESC,
// symbolic and canonical word operators, and dot-walk paths. Anything dynamic
// (`javascript:`, `js:`) or otherwise outside that surface is reported as
// unsupported, never invalid — the platform may accept it.

const SYMBOLIC = ['>=', '<=', '!=', '=', '>', '<'];
const WORD = ['ISNOTEMPTY', 'INSTANCEOF', 'STARTSWITH', 'ENDSWITH',
  'NOT LIKE', 'NOT IN', 'BETWEEN', 'NSAMEAS', 'SAMEAS', 'ISEMPTY', 'LIKE', 'IN'];
const CANONICAL = new Set([...SYMBOLIC, ...WORD]);
// Spellings the platform does not know: it drops the condition, so every row matches.
const IGNORED = { NOTLIKE: 'NOT LIKE', NOTIN: 'NOT IN' };
// Compare a record with its version before the save, so only a condition saved on a record can use them.
export const CHANGE_OPERATORS = Object.freeze(['VALCHANGES', 'CHANGESFROM', 'CHANGESTO']);
const NO_VALUE = new Set(['ISEMPTY', 'ISNOTEMPTY', 'VALCHANGES']);
const CONNECTOR = /^(OR(?!DERBY)|NQ|EQ|AND)/;
// DYNAMIC takes a dynamic filter option's sys_id; IN_HIERARCHY_DYNAMIC a hierarchy's and an option's,
// joined by @. The instance answers any other value with no rows, not an error. Legacy ids are alphanumeric.
const DYNAMIC = /^([\w.]+?)(IN_HIERARCHY_DYNAMIC|DYNAMIC)/;
const DYNAMIC_VALUE = { DYNAMIC: /^[0-9a-zA-Z]{32}$/, IN_HIERARCHY_DYNAMIC: /^[0-9a-zA-Z]{32}(?:@|%40)[0-9a-zA-Z]{32}(?:(?:@|%40)\w+)*$/ };
const DYNAMIC_TAKES = { DYNAMIC: 'the sys_id of a dynamic filter option', IN_HIERARCHY_DYNAMIC: 'a record hierarchy\'s sys_id and a dynamic filter option\'s, joined by @' };

const raw = value => String(value && typeof value === 'object' ? value.value ?? '' : value ?? '');

export function levenshtein(a, b) {
  const rows = Array.from({ length: a.length + 1 }, (_, i) => [i]);
  for (let j = 1; j <= b.length; j++) rows[0][j] = j;
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      rows[i][j] = Math.min(rows[i - 1][j] + 1, rows[i][j - 1] + 1,
        rows[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
  }
  return rows[a.length][b.length];
}

/** Close canonical operators for an unrecognised term (labels only). */
export function operatorSuggestions(token) {
  const upper = String(token || '').toUpperCase();
  if (!upper) return [];
  return [...CANONICAL]
    .map(op => ({ op, distance: levenshtein(upper, op) }))
    .filter(item => item.distance <= Math.max(2, Math.floor(upper.length / 3)))
    .sort((a, b) => a.distance - b.distance)  // closest first, labels only
    .slice(0, 3)
    .map(item => item.op);
}

// Scan every suffix window so `nameSTARTWITHfoo` still suggests STARTSWITH
// without guessing where the field ends.
function closestOperators(clause) {
  const upper = clause.toUpperCase();
  const found = new Map();
  for (const op of CANONICAL) {
    for (let start = 1; start + op.length <= upper.length + 2; start++) {
      const window = upper.slice(start, start + op.length);
      const distance = levenshtein(window, op);
      if (distance > 2 || distance >= op.length) continue;
      const previous = found.get(op);
      if (previous === undefined || distance < previous) found.set(op, distance);
    }
  }
  return [...found].sort((a, b) => a[1] - b[1] || b[0].length - a[0].length).slice(0, 3).map(([op]) => op);
}

function splitClauses(query) {
  const clauses = [];
  let current = '';
  let escaped = false;
  for (let i = 0; i < query.length; i++) {
    const char = query[i];
    if (char === '^') {
      if (query[i + 1] === '^') { current += '^^'; i++; continue; }
      clauses.push(current); current = ''; continue;
    }
    if (escaped) { current += char; escaped = false; continue; }
    current += char;
  }
  clauses.push(current);
  return clauses;
}

function findOperator(clause, changes) {
  let symbol = -1;
  for (let i = 0; i < clause.length && symbol < 0; i++) {
    for (const op of SYMBOLIC) {
      if (clause.startsWith(op, i)) { symbol = i; break; }
    }
  }
  let word = -1;
  let wordOp = '';
  for (const op of [...WORD, ...Object.keys(IGNORED), ...(changes ? CHANGE_OPERATORS : [])]) {
    for (let i = 1; i + op.length <= clause.length; i++) {
      const token = clause.slice(i, i + op.length);
      if (token !== op) continue; // canonical uppercase only: `caller_in` stays a field
      const next = clause[i + op.length];
      if (next && /[=!<>]/.test(next)) continue; // `caller_in=x` is a field, not IN
      if (word < 0 || i < word || (i === word && op.length > wordOp.length)) { word = i; wordOp = op; }
      break;
    }
  }
  const at = symbol >= 0 && (word < 0 || symbol < word) ? symbol : word;
  if (at < 0) return null;
  if (at === symbol) {
    const op = SYMBOLIC.find(candidate => clause.startsWith(candidate, at));
    return { field: clause.slice(0, at), operator: op, value: clause.slice(at + op.length).replaceAll('^^', '^'), index: at };
  }
  return { field: clause.slice(0, word), operator: wordOp, value: clause.slice(word + wordOp.length).replaceAll('^^', '^'), index: word };
}

// A shell can remove part of an argument before jsn ever sees it: cmd.exe reads
// an unquoted > or < as redirection and cuts the value exactly there, leaving a
// fragment that is still ordinary text. Only two shapes come out of that cut, and
// neither is a usable encoded query, so they are refused before any request
// rather than passed through with a warning and run unfiltered.
const FIELD_PATH = /^[a-zA-Z0-9_]+(?:\.[a-zA-Z0-9_]+)*$/;
const COMPARISON = new Set(['>', '>=', '<', '<=']);
const TRUNCATED_HINT = 'Quote the whole filter so your shell keeps it, or use an operator that needs no >: --query "sys_created_onRELATIVEGT@day@ago@7" (relative, after).';

function truncationDiagnostic(terms) {
  const lone = terms.length === 1 && terms[0].kind === 'ambiguous'
    ? terms[0].clause.replace(/^["']+|["']+$/g, '')
    : '';
  if (FIELD_PATH.test(lone)) {
    return { code: 'truncated_query', severity: 'error', term: terms[0].raw,
      message: `"${lone}" is a lone field name with no operator, so nothing would be filtered; Windows cmd.exe leaves exactly this when it reads an unquoted > in the filter as output redirection and drops the rest.`,
      hint: TRUNCATED_HINT };
  }
  const last = [...terms].reverse().find(term => term.kind === 'clause');
  if (last && COMPARISON.has(last.operator) && last.value === '') {
    return { code: 'truncated_query', severity: 'error', term: last.raw, field: last.field,
      message: `"${last.raw}" ends at ${last.operator} with no value, so "${last.field}" would not be compared; a shell that removed the rest of the filter leaves exactly this (Windows cmd.exe reads an unquoted ${last.operator[0]} as output redirection).`,
      hint: TRUNCATED_HINT };
  }
  return null;
}

/**
 * Parse an encoded query. `changes` also reads the change operators of a saved condition.
 * @returns {{original: string, terms: object[], diagnostics: object[],
 *   unsupported: boolean, invalid: boolean}}
 */
export function parseEncodedQuery(query, { changes = false } = {}) {
  const original = typeof query === 'string' ? query : '';
  const terms = [];
  const diagnostics = [];
  if (!original.trim()) return { original, terms, diagnostics, unsupported: false, invalid: false };

  for (const rawClause of splitClauses(original)) {
    if (rawClause === '') continue;
    let clause = rawClause;
    let connector = '';

    // Directives are checked before connector stripping: ORDERBY starts with OR.
    // The platform ignores the sort unless ORDERBY and DESC are in capitals.
    if (/^ORDERBY/i.test(clause)) {
      const match = clause.match(/^ORDERBY(DESC)?([a-zA-Z0-9_]+(?:\.[a-zA-Z0-9_]+)*)$/);
      if (match) {
        terms.push({ kind: 'directive', raw: rawClause, connector, directive: match[1] ? 'ORDERBYDESC' : 'ORDERBY', field: match[2] });
        continue;
      }
      diagnostics.push({ code: 'malformed_directive', severity: 'error', term: rawClause,
        message: `"${rawClause}" is not a valid ORDERBY directive.`,
        hint: 'Use ORDERBYfield or ORDERBYDESCfield, in capitals.' });
      continue;
    }

    const connected = clause.match(CONNECTOR);
    if (connected) { connector = connected[1]; clause = clause.slice(connected[0].length); }
    if (clause.trim() === '') {
      if (connector !== 'EQ') {
        terms.push({ kind: 'invalid', raw: rawClause, connector });
        diagnostics.push({ code: 'empty_branch', severity: 'error', term: rawClause,
          message: `${connector} requires a complete query term.`, hint: 'Supply a condition after every OR, NQ or AND branch. See jsn records list --help.' });
      }
      continue;
    }

    // Before the dynamic check: a capital value such as PRODUCTION holds ON.
    const found = findOperator(clause, changes);
    const change = CHANGE_OPERATORS.includes(found?.operator);
    if (IGNORED[found?.operator]) {
      terms.push({ kind: 'invalid', raw: rawClause, connector, code: 'invalid_operator', field: found.field.trim(), operator: found.operator });
      diagnostics.push({ code: 'invalid_operator', severity: 'error', term: rawClause, field: found.field.trim(),
        message: `"${rawClause}" uses ${found.operator}, which ServiceNow ignores, so the condition would match every row.`,
        hint: `Use ${IGNORED[found.operator]}, with a space: ${connector}${clause.slice(0, found.index)}${IGNORED[found.operator]}${clause.slice(found.index + found.operator.length)}.` });
      continue;
    }

    // DYNAMIC is the operator only where it follows the field, before any other operator.
    const dynamic = clause.match(DYNAMIC);
    if (dynamic && (!found || dynamic[1].length <= found.index) && !DYNAMIC_VALUE[dynamic[2]].test(clause.slice(dynamic[0].length))) {
      const [, field, operator] = dynamic;
      const value = clause.slice(dynamic[0].length);
      terms.push({ kind: 'invalid', raw: rawClause, connector, code: 'invalid_dynamic_value', field, operator });
      diagnostics.push({ code: 'invalid_dynamic_value', severity: 'error', term: rawClause, field,
        message: `"${rawClause}" uses ${operator}, which takes ${DYNAMIC_TAKES[operator]}, not "${value}", so the instance would answer with no rows rather than an error.`,
        hint: value.startsWith('.') ? `To filter on a field of the referenced record, dot-walk without ${operator}: ${connector}${field}${value}.`
          : `Use an option's sys_id (jsn records list --table sys_filter_option_dynamic --query "table=<referenced table>" --columns sys_id,label), or dot-walk to a field of the referenced record, for example ${field}.nameLIKE<text>.` });
      continue;
    }

    if (/^(?:javascript|js):/i.test(clause) || /(?:javascript|js):/i.test(clause)
      || /^(?:RLQUERY|ENDRLQUERY|GROUPBY|HAVING)/.test(clause)
      || /(?:NOTON|ON|RELATIVE[A-Z]*|DYNAMIC)/.test(change ? found.field : clause.split(/[=!<>]/, 1)[0])) {
      terms.push({ kind: 'unsupported', raw: rawClause, connector, reason: 'dynamic_script' });
      diagnostics.push({ code: 'unsupported_dynamic_query', severity: 'warning', term: rawClause,
        message: 'This term uses platform dynamic/script syntax, which jsn does not evaluate.',
        hint: 'The query is left byte-identical; validation is unverified for this term.' });
      continue;
    }

    if (!found) {
      const misspelt = changes && clause.includes('CHANGE');
      const suggestions = misspelt ? CHANGE_OPERATORS : closestOperators(clause);
      terms.push({ kind: misspelt ? 'invalid' : 'ambiguous', raw: rawClause, clause, connector, code: 'missing_operator', field: clause });
      diagnostics.push({ code: 'missing_operator', severity: 'warning', term: rawClause,
        message: `"${rawClause}" has no recognised operator.`,
        ...(suggestions.length ? { suggestions } : {}),
        hint: suggestions.length ? `Did you mean a canonical operator such as ${suggestions.join(', ')}?` : 'Use fieldOPERATORvalue, for example active=true.' });
      continue;
    }

    const field = change ? found.field : found.field.trim();
    if (!field) {
      terms.push({ kind: 'invalid', raw: rawClause, connector, code: 'empty_field', operator: found.operator });
      diagnostics.push({ code: 'empty_field', severity: 'error', term: rawClause,
        message: `"${rawClause}" has an operator but no field name.` });
      continue;
    }
    if (!/^[a-zA-Z0-9_]+(?:\.[a-zA-Z0-9_]+)*$/.test(field)) {
      terms.push({ kind: 'invalid', raw: rawClause, connector, code: 'invalid_field_syntax', field, operator: found.operator });
      diagnostics.push({ code: 'invalid_field_syntax', severity: 'error', term: rawClause,
        message: `"${field}" is not a valid field path.`,
        hint: 'Field paths contain letters, numbers, underscores and dots (for reference walks).' });
      continue;
    }
    if (found.operator === 'VALCHANGES' && found.value) {
      terms.push({ kind: 'invalid', raw: rawClause, connector, code: 'unexpected_value', field, operator: found.operator });
      diagnostics.push({ code: 'unexpected_value', severity: 'error', term: rawClause, field,
        message: `"${rawClause}" has text after VALCHANGES, but VALCHANGES takes no value.`,
        hint: `Use ${field}VALCHANGES for any change, ${field}CHANGESTO<value> or ${field}CHANGESFROM<value> for one, and join conditions with ^.` });
      continue;
    }
    if (!NO_VALUE.has(found.operator) && found.value === '') {
      diagnostics.push({ code: 'empty_value', severity: 'warning', term: rawClause, field,
        message: `"${rawClause}" supplies an empty value for ${found.operator}.`,
        hint: 'The query is unchanged; confirm this is intentional.' });
    }
    terms.push({
      kind: 'clause', raw: rawClause, clause, connector, field, operator: found.operator, value: found.value,
      path: field.split('.'), inherited: false,
    });
  }

  const truncated = truncationDiagnostic(terms);
  if (truncated) {
    // The fragment is evidence of the cut, not text the caller meant; its own
    // missing-operator or empty-value warnings would suggest otherwise.
    for (let index = diagnostics.length - 1; index >= 0; index--) {
      const item = diagnostics[index];
      if (item.term === truncated.term && ['missing_operator', 'empty_value'].includes(item.code)) diagnostics.splice(index, 1);
    }
    diagnostics.push(truncated);
  }

  if (!terms.length) diagnostics.push({ code: 'empty_filter', severity: 'error', term: original,
    message: 'A nonempty encoded query must contain a condition or directive, not only separators or connectors.',
    hint: 'Supply a complete filter. See jsn records list --help.' });

  const invalid = terms.some(term => term.kind === 'invalid') || diagnostics.some(d => d.severity === 'error');
  const unsupported = terms.some(term => term.kind === 'unsupported' || term.kind === 'ambiguous');
  return { original, terms, diagnostics, unsupported, invalid };
}

export const CANONICAL_OPERATORS = Object.freeze([...CANONICAL]);
export { raw as rawFieldValue };
