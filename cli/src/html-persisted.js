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
  const match = /^<\s*(\/?)\s*([a-zA-Z][\w:.-]*)([\s\S]*?)\s*(\/?)>$/.exec(raw);
  if (!match) return raw;
  const [, closing, rawName, rawAttributes, selfClosing] = match;
  const name = rawName.toLowerCase();
  const attributes = [];
  const attributePattern = /([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g;
  let attribute;
  while ((attribute = attributePattern.exec(rawAttributes))) {
    const attrName = attribute[1].toLowerCase();
    const rawValue = attribute[2] ?? attribute[3] ?? attribute[4];
    const value = rawValue == null ? null : decodeEntities(rawValue);
    if (name === 'a' && attrName === 'rel' && value != null) {
      const tokens = value.trim().toLowerCase().split(/\s+/).filter(Boolean);
      if (tokens.length && tokens.every(token => SANITIZER_REL_TOKENS.has(token))) continue;
    }
    attributes.push(value == null ? attrName : `${attrName}=${JSON.stringify(value)}`);
  }
  return `<${closing ? '/' : ''}${name}${attributes.length ? ` ${attributes.join(' ')}` : ''}${selfClosing ? '/' : ''}>`;
}

export function normalizePersistedHtml(value) {
  const canonical = tokenize(String(value ?? ''))
    .map(token => token.tag !== undefined ? canonicalTag(token.tag) : escapeText(decodeEntities(token.text)))
    .join('');
  return canonical.replace(/>[ \t\r\n\f]+</g, '><');
}
