// Data pill names and Flow Logic conditions, checked before a flow is written.
const PILL = /\{\{([^}]+)\}\}/g;

export const replacePills = (value, replace) => String(value).replace(PILL, (match, body) => replace(body.trim(), match));

// `{{Create Record_1.record}}` and `{{Create_Record_1.record}}` both mean the step named Create Record.
const nameKey = name => String(name ?? '').trim().toLowerCase().replace(/[\s_]+/g, '_');

export function stepsNamedBy(key, steps) {
  const name = /^(.+)_\d+$/.exec(key)?.[1];
  return name ? steps.filter(step => (step.names || []).some(candidate => candidate && nameKey(candidate) === nameKey(name))) : [];
}

export function listPills(pills, limit = 20) {
  const names = [...new Set(pills)];
  return names.length > limit ? `${names.slice(0, limit).join(', ')} (+${names.length - limit} more)` : names.join(', ');
}

// Flow Designer stores a condition as `{{pill}}<operator><value>` parts joined by ^ or ^OR. Anything else
// (`{{pill}} is empty`, `{{pill}}.field=1`, a script expression) saves without complaint and never matches, and any other
// encoded-query operator, STARTSWITH or IN for one, stops the flow with "not a valid conditional expression".
const CONDITION_PART = /^\{\{[^{}]+\}\}(?:!=|<=|>=|=(?!=)|<|>|(?:NOT )?LIKE|IS(?:NOT)?EMPTY)/;

export function assertConditionResolves(condition, where) {
  if (!condition) return;
  const parts = condition.replace(/\^\^/g, '').split(/\^(?:NQ|OR|EQ$)?/).filter(Boolean);
  const bad = parts.find(part => !CONDITION_PART.test(part) || /\s(?:&&|\|\|)\s*!?\{\{/.test(part));
  if (parts.length && bad === undefined) return;
  throw new Error(`${where} condition ${JSON.stringify(condition)} will not resolve${bad && bad !== condition ? ` at ${JSON.stringify(bad)}` : ''}. Write each part as a data pill followed directly by =, !=, <, >, <=, >=, LIKE, NOT LIKE, ISEMPTY or ISNOTEMPTY, such as {{step_1.record}}ISNOTEMPTY or {{Created_1.current.priority}}=1, and join parts with ^ or ^OR. No content write attempted.`);
}
