// `includes call`: the script that runs one method of a stored Script Include, and how its answer is read back.
import { errUsage } from './errors.js';

const IDENTIFIER = /^[A-Za-z_$][\w$]*$/;

// Printable ASCII with no HTML characters: the script page strips tags and decodes entities in what a script prints,
// and a raw line separator would end a string literal in the script.
const plain = json => json.replace(/[^\x20-\x7e]|[<>&]/g, char => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`);

export function parseCallArgs(text = '[]') {
  let args;
  try { args = JSON.parse(text); } catch { /* refused below */ }
  if (!Array.isArray(args)) throw errUsage('--args must be a JSON array, one item per parameter, such as --args \'["INC0010001", 3]\'. Nothing was run.');
  return args;
}

export function checkMethodName(method) {
  if (!IDENTIFIER.test(method || '')) throw errUsage('The method must be one JavaScript name, such as getOwner. Nothing was run.');
}

/** The name reaches the script only after this check; the method and arguments only as JSON string literals. */
export function buildCallScript({ name, method, args, marker }) {
  if (!IDENTIFIER.test(name || '')) throw errUsage(`The Script Include name "${name}" is not a JavaScript name, so no class can be called by it. Nothing was run.`);
  return `(function () {
  // A field (gr.number) or a Java object inside a result would stringify as {}; its text is what the method's caller reads.
  function readable(key, item) { return item && typeof item === 'object' && !/^\\[object (Object|Array)\\]$/.test(Object.prototype.toString.call(item)) ? String(item) : item; }
  function describe(value) {
    if (value === undefined) return { type: 'undefined' };
    if (value === null) return { type: 'null', value: null };
    if (typeof value === 'string' || typeof value === 'boolean') return { type: typeof value, value: value };
    if (typeof value === 'number') return isFinite(value) ? { type: 'number', value: value } : { type: 'number', text: String(value) };
    var kind = Object.prototype.toString.call(value).slice(8, -1), out = { type: kind.toLowerCase() };
    if (kind === 'Object' || kind === 'Array') {
      try { out.value = JSON.parse(JSON.stringify(value, readable)); return out; } catch (e) { out.reason = String(e); }
    }
    out.type = kind;
    out.text = String(value);
    if (kind === 'GlideRecord' || kind === 'GlideRecordSecure') { out.table = String(value.getTableName()); out.sys_id = String(value.getUniqueValue()); }
    return out;
  }
  function call() {
    var method = ${plain(JSON.stringify(method))}, args = JSON.parse(${plain(JSON.stringify(plain(JSON.stringify(args))))}), target, owner, value;
    try { target = ${name}; } catch (e) { return { status: 'not_defined', message: String(e) }; }
    try { owner = typeof target === 'function' ? new target() : target; } catch (e) { return { status: 'create_threw', message: String(e) }; }
    if ((!owner || typeof owner[method] !== 'function') && target && typeof target[method] === 'function') owner = target;
    if (!owner || typeof owner[method] !== 'function') {
      var names = [];
      for (var key in owner) if (typeof owner[key] === 'function' && names.length < 50) names.push(key);
      return { status: 'no_method', methods: names };
    }
    try { value = owner[method].apply(owner, args); } catch (e) { return { status: 'threw', message: String(e) }; }
    try { return { status: 'returned', returned: describe(value) }; } catch (e) { return { status: 'returned', returned: { type: typeof value, reason: String(e) } }; }
  }
  var json = JSON.stringify(call()).replace(/[^\\x20-\\x7e]|[<>&]/g, function (c) { return '\\\\u' + ('000' + c.charCodeAt(0).toString(16)).slice(-4); });
  gs.print('${marker}' + json);
})();`;
}

/** The call's answer, and what else the script printed. No readable answer is an error, since the method may have run. */
export function readCallOutput(output, marker) {
  const lines = String(output ?? '').split(/\r?\n/);
  const at = lines.findIndex(line => line.includes(marker));
  let answer;
  try { answer = JSON.parse(lines[at].slice(lines[at].indexOf(marker) + marker.length)); } catch { /* reported by the caller */ }
  const known = answer && ['not_defined', 'create_threw', 'no_method', 'threw', 'returned'].includes(answer.status) && (answer.status !== 'returned' || typeof answer.returned?.type === 'string');
  return { answer: known ? answer : null, printed: lines.filter((line, index) => index !== at).join('\n') };
}

/** One line for the terminal and the summary. */
export function returnedText({ type, value, text, reason, table, sys_id: sysId }) {
  if (type === 'undefined') return 'nothing (undefined)';
  if (table) return `a ${type} on ${table}, at ${sysId || 'no record'}`;
  if (value !== undefined) return typeof value === 'string' ? value : JSON.stringify(value, null, 2);
  return `${text ?? `a ${type}`} (a ${type}, shown as text${reason ? `: ${reason}` : ''})`;
}
