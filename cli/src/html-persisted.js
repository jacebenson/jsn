// Compare HTML field values the way the service's HTML sanitizer changes them,
// without erasing real content or markup differences.
//
// The sanitizer may re-encode characters as entities, add rel tokens to links,
// and reformat whitespace between tags. Those are representation changes. A
// changed tag, attribute, link target or text character is not: text and tags
// stay separate tokens so `&lt;script&gt;` (text) never compares equal to
// `<script>` (an element), and attributes other than the sanitizer's rel tokens
// must still match exactly.

export const HTML_PERSISTED_TYPES = new Set(['html', 'translated_html']);

const NAMED_ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: '\u00a0' };
const SANITIZER_REL_TOKENS = new Set(['noopener', 'noreferrer', 'nofollow']);

function decodeEntities(value) {
  return value.replace(/&(?:#(\d+)|#[xX]([0-9a-fA-F]+)|([a-zA-Z][a-zA-Z0-9]+));/g, (match, decimal, hex, named) => {
    if (decimal || hex) {
      const code = Number.parseInt(decimal ?? hex, decimal ? 10 : 16);
      if (!Number.isSafeInteger(code) || code <= 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) return match;
      return String.fromCodePoint(code);
    }
    const entity = NAMED_ENTITIES[named.toLowerCase()];
    return entity ?? match;
  });
}

function escapeText(value) {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

// Keep text and tags as distinct tokens while decoding character references
// inside each, so escaping cannot make text look like markup (or the reverse).
function tokenize(value) {
  const tokens = [];
  let index = 0;
  while (index < value.length) {
    const start = value.indexOf('<', index);
    if (start === -1) { tokens.push({ text: value.slice(index) }); break; }
    if (start > index) tokens.push({ text: value.slice(index, start) });
    if (!/[a-zA-Z/!]/.test(value[start + 1] || '')) { tokens.push({ text: '<' }); index = start + 1; continue; }
    let cursor = start + 1;
    let quote = '';
    while (cursor < value.length) {
      const char = value[cursor];
      if (quote) {
        if (char === quote) quote = '';
      } else if (char === '"' || char === "'") {
        quote = char;
      } else if (char === '>') {
        cursor++;
        break;
      }
      cursor++;
    }
    if (cursor <= value.length && value[cursor - 1] === '>') {
      tokens.push({ tag: value.slice(start, cursor) });
      index = cursor;
    } else {
      tokens.push({ text: value.slice(start) });
      break;
    }
  }
  return tokens;
}

function canonicalTag(raw) {
  const match = /^<\s*(\/?)\s*([a-zA-Z][\w:.-]*)/.exec(raw);
  if (!match || !raw.endsWith('>')) return raw;
  const closing = Boolean(match[1]);
  const name = match[2].toLowerCase();
  const end = raw.length - 1;
  let index = match[0].length;
  if (closing) return raw.slice(index, end).trim() ? raw : `</${name}>`;

  const attributes = [];
  let selfClosing = false;
  while (index < end) {
    while (index < end && /\s/.test(raw[index])) index++;
    if (index >= end) break;
    if (raw[index] === '/') {
      if (!raw.slice(index + 1, end).trim()) { selfClosing = true; break; }
      // Keep malformed slash placement conservative rather than guessing.
      return raw;
    }
    const nameStart = index;
    while (index < end && !/[\s=/>]/.test(raw[index])) index++;
    if (index === nameStart) return raw;
    const attrName = raw.slice(nameStart, index).toLowerCase();
    while (index < end && /\s/.test(raw[index])) index++;
    let rawValue = null;
    if (raw[index] === '=') {
      index++;
      while (index < end && /\s/.test(raw[index])) index++;
      if (raw[index] === '"' || raw[index] === "'") {
        const quote = raw[index++];
        const valueStart = index;
        while (index < end && raw[index] !== quote) index++;
        if (raw[index] !== quote) return raw;
        rawValue = raw.slice(valueStart, index++);
      } else {
        const valueStart = index;
        while (index < end && !/\s/.test(raw[index])) index++;
        rawValue = raw.slice(valueStart, index);
      }
    }
    const value = rawValue == null ? null : decodeEntities(rawValue);
    if (name === 'a' && attrName === 'rel' && value != null) {
      const tokens = value.trim().split(/\s+/).filter(Boolean)
        .filter(token => !SANITIZER_REL_TOKENS.has(token.toLowerCase()));
      if (!tokens.length) continue;
      attributes.push(`rel=${JSON.stringify(tokens.join(' '))}`);
      continue;
    }
    attributes.push(value == null ? attrName : `${attrName}=${JSON.stringify(value)}`);
  }
  return `<${name}${attributes.length ? ` ${attributes.join(' ')}` : ''}${selfClosing ? '/' : ''}>`;
}

export function normalizePersistedHtml(value) {
  const canonical = tokenize(String(value ?? ''))
    .map(token => token.tag !== undefined ? canonicalTag(token.tag) : escapeText(decodeEntities(token.text)))
    .join('');
  return canonical.replace(/>[ \t\r\n\f]+</g, '><');
}
