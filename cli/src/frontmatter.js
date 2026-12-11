const DEFAULT_DELIMITERS = ['---', '---'];

function delimiters(options = {}) {
  const value = options.delimiters || DEFAULT_DELIMITERS;
  if (!Array.isArray(value) || value.length !== 2 || value.some((item) => typeof item !== 'string')) {
    throw new TypeError('delimiters must be a two-item string array');
  }
  return value;
}

function parseScalar(raw) {
  const value = raw.trim();
  if (value === '' || value === 'null' || value === '~') return null;
  if (value === 'true') return true;
  if (value === 'false') return false;
  if (/^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(value)) return Number(value);
  if (value.startsWith('"') && value.endsWith('"') && value.length >= 2) {
    try { return JSON.parse(value); } catch { return value.slice(1, -1); }
  }
  if (value.startsWith("'") && value.endsWith("'") && value.length >= 2) {
    return value.slice(1, -1).replace(/''/g, "'");
  }
  if (value.startsWith('[') && value.endsWith(']')) {
    const inner = value.slice(1, -1).trim();
    if (!inner) return [];
    return inner.split(',').map(part => parseScalar(part));
  }
  return value;
}

function parseYamlMapping(raw) {
  const data = {};
  const lines = raw.split(/\r\n|\n|\r/);
  let activeListKey = null;
  let blockKey = null;
  let blockIndent = 0;
  let blockLines = [];

  const flushBlock = () => {
    if (blockKey !== null) {
      data[blockKey] = blockLines.join('\n').trimEnd();
      blockKey = null;
      blockLines = [];
    }
  };

  for (const line of lines) {
    if (blockKey !== null) {
      if (/^[ \t]*$/.test(line)) { blockLines.push(''); continue; }
      const indent = line.match(/^[ ]*/)[0].length;
      if (indent >= blockIndent && indent > 0) {
        blockLines.push(line.slice(blockIndent));
        continue;
      }
      flushBlock();
    }

    if (/^[ \t]*(?:#.*)?$/.test(line)) continue;

    if (activeListKey !== null) {
      const item = line.match(/^[ \t]+-[ \t]+(.*)$/);
      if (item) {
        data[activeListKey].push(parseScalar(item[1]));
        continue;
      }
      activeListKey = null;
    }

    const pair = line.match(/^([A-Za-z0-9_.-]+)[ \t]*:[ \t]*(.*)$/);
    if (!pair) continue;
    const [, key, rest] = pair;
    if (rest === '' || rest.startsWith('#')) {
      data[key] = [];
      activeListKey = key;
    } else if (/^[|>][+-]?$/.test(rest.trim())) {
      blockKey = key;
      blockIndent = 2;
      blockLines = [];
    } else {
      data[key] = parseScalar(rest.replace(/[ \t]+#.*$/, ''));
    }
  }
  flushBlock();
  return data;
}

/** Parse the YAML frontmatter format used by the docs commands. */
export function parseFrontmatter(input, options = {}) {
  const source = String(input).replace(/^\uFEFF/, '');
  const [open, close] = delimiters(options);
  const empty = { data: {}, content: source };

  if (!source.startsWith(open) || source.charAt(open.length) === open.slice(-1)) return empty;

  let frontmatter = source.slice(open.length);
  // gray-matter accepts an optional language suffix, which is only relevant
  // here for the YAML spelling (`---yaml`).
  if (frontmatter.startsWith('yaml\r\n') || frontmatter.startsWith('yaml\n')) {
    frontmatter = frontmatter.slice(4);
  }

  const closeIndex = frontmatter.indexOf(`\n${close}`);
  const raw = closeIndex === -1 ? frontmatter : frontmatter.slice(0, closeIndex);
  const data = raw.trim() === '' ? {} : parseYamlMapping(raw);

  if (closeIndex === -1) return { data, content: '' };

  let content = frontmatter.slice(closeIndex + close.length + 1);
  if (content.startsWith('\r')) content = content.slice(1);
  if (content.startsWith('\n')) content = content.slice(1);
  return { data, content };
}
