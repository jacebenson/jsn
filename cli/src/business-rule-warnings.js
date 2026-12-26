import { unwrapSysId } from './resolve-record.js';
import { parseEncodedQuery } from './query-parse.js';

const raw = value => String(value?.value ?? value ?? '');
// Comments, strings and regular expressions. shortcut: a regular expression is seen only after ( , = : ! & or |.
const LITERALS = /(?<=[(,=:!&|]\s*)\/(?!\*)(?:\\.|\[(?:\\.|[^\]\\\n])*\]|[^/\\[\n])+\/|\/\/[^\n]*|\/\*[\s\S]*?\*\/|"(?:\\[\s\S]|[^"\\\n])*"|'(?:\\[\s\S]|[^'\\\n])*'|`(?:\\[\s\S]|[^`\\])*`/g;
const SETS_CURRENT = /\bcurrent\s*(?:\.\s*\w+|\[[^\]]*\])\s*[-+*/]?=(?!=)|\bcurrent\s*\.\s*(?:\w+\s*\.\s*)?set(?:Display)?Value\s*\(/;
const SAVES_CURRENT = /\bcurrent\s*\.\s*(?:update\w*|insert\w*)\s*\(/;
const HANDED_ON = /\bcurrent\b(?!\s*[.[])/;
// A template's ${...} is code, so one that may save current counts as handing it on.
const blank = text => /^\/[/*]/.test(text) ? ' ' : text[0] === '`' && text.includes('${') && (SAVES_CURRENT.test(text) || HANDED_ON.test(text)) ? '(current)' : '""';
const OWN_PARAMETERS = /(\bfunction\s*\w*|\}\s*\)?)\s*\(\s*current\s*,\s*previous\s*\)/g;
// Called by name only when the rule's Execute function (execute_function) is on, as it is on older shipped rules.
const CALLED_BY_PLATFORM = /^on(?:Before|After|Async|Display)$/;
// The field, then capitals holding CHANGE. A value after an operator jsn does not know (numberMATCH_PATCHANGE*) is not one.
const CHANGE_WORD = /^([a-z\d_.]+)\s*[A-Z]*CHANGE/;

// Names of the functions when the code declares functions and does nothing else.
function onlyDeclares(code) {
  const names = [];
  let rest = code;
  for (let head; (head = /^[\s;]*function\s+(\w+)\s*\([^)]*\)\s*\{/.exec(rest));) {
    let depth = 1, end = head[0].length;
    for (; depth && end < rest.length; end++) depth += rest[end] === '{' ? 1 : rest[end] === '}' ? -1 : 0;
    if (depth) return [];
    names.push(head[1]);
    rest = rest.slice(end);
  }
  return /^[\s;]*$/.test(rest) ? names : [];
}

/**
 * Warnings for a stored business rule (sys_script) whose script cannot have an
 * effect, or whose condition has a made-up change operator. Anything that might
 * save `current` elsewhere gets no warning.
 */
export function businessRuleWarnings(record) {
  const code = raw(record?.script).replace(LITERALS, blank);
  const warnings = [];
  const handedOn = HANDED_ON.test(code.replace(OWN_PARAMETERS, '$1()'));
  if (raw(record?.when) === 'after' && SETS_CURRENT.test(code) && !SAVES_CURRENT.test(code) && !handedOn) {
    warnings.push(`This after rule sets a field on current without calling current.update(), so the value is not saved. To change the record being saved, make it a before rule: jsn rules update ${unwrapSysId(record)} -f when=before`);
  }
  const collection = raw(record?.collection), names = onlyDeclares(code);
  const calledByPlatform = raw(record?.execute_function) !== 'false' && names.some(name => CALLED_BY_PLATFORM.test(name));
  if (collection && collection !== 'global' && names.length && !calledByPlatform) {
    warnings.push(`The script only declares ${names.join(', ')}, which the platform does not call, so this rule does nothing by itself. Run the code directly: (function executeRule(current, previous) { ... })(current, previous);`);
  }
  // Some rules with such a term run and some do not, so the warning claims neither.
  for (const term of parseEncodedQuery(raw(record?.filter_condition), { changes: true }).terms) {
    const field = term.code === 'missing_operator' && CHANGE_WORD.exec(term.clause)?.[1];
    if (field) warnings.push(`The condition term "${term.clause}" uses an operator ServiceNow does not have. Use ${field}VALCHANGES for any change, or ${field}CHANGESTO<value> or ${field}CHANGESFROM<value> for one value.`);
  }
  return warnings;
}
