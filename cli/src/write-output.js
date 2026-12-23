// What a create or update prints by default: the record, the fields that were set or changed, and what went wrong.
// App.ok applies it to every command; --full, --get and --out read the whole reply.
const replies = new WeakMap();
// Which record, on which table, in which scope; element, api_name and client_id are names the platform can make up.
const IDENTITY = new Set(['sys_id', 'number', 'name', 'user_name', 'sys_name', 'sys_class_name', 'sys_scope', 'element', 'api_name', 'client_id']);
// Every write moves these, so they are not news.
const BOOKKEEPING = new Set(['sys_updated_on', 'sys_updated_by', 'sys_mod_count']);
const LONG_VALUE = 500, DEPTH = 3;

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const raw = cell => String((isObject(cell) ? cell.value : cell) ?? '');

/** Remember what was sent for a Table API reply, and the record as it was when the command had read it. */
export function noteWrite(reply, sent, before) {
  if (isObject(reply) && isObject(sent)) replies.set(reply, { sent, before, fields: replies.get(reply)?.fields ?? new Set(Object.keys(reply)) });
  return reply;
}

function shortRecord(record, omitted, unconfirmed) {
  const { sent, before, fields } = replies.get(record);
  const out = {};
  let others = 0;
  for (const key of Reflect.ownKeys(record)) {
    const own = Object.getOwnPropertyDescriptor(record, key);
    // A key the instance did not send is the command's own answer: a note, a verdict, the human text.
    if (own.enumerable && fields.has(key) && !IDENTITY.has(key)) {
      const isSent = Object.hasOwn(sent, key);
      if (!isSent && !(before && Object.hasOwn(before, key) && !BOOKKEEPING.has(key) && raw(before[key]) !== raw(own.value))) { others++; continue; }
      const text = raw(own.value);
      if (isSent && text.length > LONG_VALUE && text === raw(sent[key]) && !unconfirmed.has(key) && !unconfirmed.has('(verify)')) {
        omitted.push(`${key} (${text.length} characters, stored as sent)`);
        continue;
      }
    }
    Object.defineProperty(out, key, own);
  }
  for (const key of Object.keys(sent)) if (!Object.hasOwn(record, key)) omitted.push(`${key} (sent, not shown in the reply)`);
  if (others) omitted.push(`${others} other field(s)`);
  return out;
}

/** A copy of a noted reply, such as one with its passwords hidden, keeps the note. */
export function carryWrite(from, to) {
  if (replies.has(from) && isObject(to)) replies.set(to, replies.get(from));
  return to;
}

/** The short form of a command's data, and whether it carries a write's reply; data without one comes back as it is. */
export function shortWrite(data, { omit = [], unconfirmed = [] } = {}) {
  const omitted = [], failed = new Set(unconfirmed.map(mismatch => mismatch.field));
  let wrote = false;
  const visit = (value, depth) => {
    if (value === null || typeof value !== 'object') return value;
    if (replies.has(value)) { wrote = true; return shortRecord(value, omitted, failed); }
    if (depth >= DEPTH) return value;
    let copy = value;
    for (const key of Object.keys(value)) {
      const short = visit(value[key], depth + 1);
      if (short === value[key]) continue;
      if (copy === value) copy = Array.isArray(value) ? [...value] : Object.defineProperties({}, Object.getOwnPropertyDescriptors(value));
      copy[key] = short;
    }
    return copy;
  };
  const dropped = new Map();
  const short = omit.length ? without(visit(data, 0), new Set(omit), dropped) : visit(data, 0);
  for (const [key, size] of dropped) omitted.push(`${key} (${size} characters)`);
  return { data: short, omitted, wrote };
}

// The keys a command names as bulk, wherever they sit: a flow's capture evidence holds its whole XML once per check.
function without(value, keys, dropped) {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(item => without(item, keys, dropped));
  const out = Object.defineProperties({}, Object.getOwnPropertyDescriptors(value));
  for (const key of Object.keys(value)) {
    if (keys.has(key) && value[key] !== undefined) { dropped.set(key, (dropped.get(key) || 0) + JSON.stringify(value[key]).length); delete out[key]; } else out[key] = without(value[key], keys, dropped);
  }
  return out;
}

/** Where the write landed. The flags' own values, the checks' sources and the constants stay in the whole result. */
export function shortMutationContext({ user, scope, application_id, update_set, source, table, verified, approved, diagnostics }) {
  // "updatesets complete <name>" names the set it acts on, which is not the one a write would land in.
  return { ...(user ? { user: { user_name: user.user_name } } : {}), scope, application_id, update_set: { sys_id: update_set?.sys_id, name: update_set?.name }, ...(source === 'named_update_set' ? { source } : {}), ...(table ? { table } : {}), verified, approved, diagnostics };
}

/** A write-back failure as a warning for JSON, whose readers may never see stderr. The values are in data, or masked on stderr. */
export const writeBackWarnings = mismatches => mismatches.map(({ field, got, reason }) => field === '(verify)' ? `The stored values are not confirmed: ${got}.` : reason === 'readable' ? `Field "${field}" was stored as readable text, not encrypted.` : `Field "${field}" was not stored as sent.`);
