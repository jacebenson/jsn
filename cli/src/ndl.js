// A small reader for a Discovery pattern's body (NDL): nested `word { … }` and `key = word { … }` blocks and quoted
// strings. It finds what each step runs; it does not judge whether the pattern is right.
const TOKEN = /\s*(?:("[^"\\]*(?:\\[\s\S][^"\\]*)*")|([{}=])|([^\s{}="]+))/y;

/** The body as nested blocks: { key, word, start, end, values, blocks }. Throws when quotes or braces do not close. */
export function parseNdl(text) {
  const root = { values: {}, blocks: [] };
  const open = [root];
  const end = text.trimEnd().length;
  let key = null, word = null, wordAt = 0;
  TOKEN.lastIndex = 0;
  while (TOKEN.lastIndex < end) {
    const at = TOKEN.lastIndex;
    const token = TOKEN.exec(text);
    if (!token) throw new Error(`a quote opened near character ${at} is never closed`);
    const [, string, mark, bare] = token;
    const block = open.at(-1);
    if (bare !== undefined) {
      if (word !== null) key = null; // the word before this one was a plain value, as in strategy = LISTENING_PORT
      word = bare;
      wordAt = TOKEN.lastIndex - bare.length;
      if (key) block.values[key] ??= bare;
    } else if (mark === '=') {
      key = word;
      word = null;
    } else {
      if (string !== undefined && key && word === null) block.values[key] ??= string.slice(1, -1).replace(/\\([\s\S])/g, '$1');
      if (mark === '{') {
        const inner = { key, word: word ?? '', start: word === null ? TOKEN.lastIndex - 1 : wordAt, end: 0, values: {}, blocks: [] };
        block.blocks.push(inner);
        open.push(inner);
      } else if (mark === '}') {
        if (open.length === 1) throw new Error(`a brace near character ${at} closes nothing`);
        block.end = TOKEN.lastIndex;
        open.pop();
      }
      key = word = null;
    }
  }
  if (open.length > 1) throw new Error(`${open.length - 1} brace(s) are never closed`);
  return root;
}

const is = (block, name) => block.word.toLowerCase() === name;

// An IF is not an operation, what it runs is; nop does nothing.
function* operationsIn(blocks) {
  for (const block of blocks) {
    if (is(block, 'nop')) continue;
    if (!is(block, 'if')) { if (block.word) yield block; else yield* operationsIn(block.blocks.filter(b => !b.key)); continue; }
    for (const branch of block.blocks) {
      if (['on_true', 'on_false'].includes(branch.key)) yield* operationsIn([branch]);
      else if (!branch.key && ['on_true', 'on_false'].includes(branch.word)) yield* operationsIn(branch.blocks.filter(b => !b.key));
    }
  }
}

function* strategiesIn(block) {
  for (const inner of block.blocks) {
    if (inner.key === 'parsing_strategy' && inner.word) yield inner;
    yield* strategiesIn(inner);
  }
}

/** Every operation or parsing strategy the steps of a body use: { word, id, step, text }; id is a custom one's sys_id. */
export function* usesIn(text, what) {
  const walk = function* (block) {
    for (const inner of block.blocks) {
      if (!is(inner, 'step')) { yield* walk(inner); continue; }
      for (const use of what === 'operations' ? operationsIn(inner.blocks.filter(b => !b.key)) : strategiesIn(inner)) {
        const custom = is(use, what === 'operations' ? 'custom_operation' : 'custom_parsing_strategy');
        yield { word: use.word, id: custom ? use.values[what === 'operations' ? 'sys_id_op' : 'sys_id'] || null : null, step: inner.values.name || null, text: dedent(text, use) };
      }
    }
  };
  yield* walk(parseNdl(text));
}

/** The block's own text, with the indentation of the line it starts on taken off its other lines. Quoted text is left as it is. */
function dedent(text, { start, end }) {
  const indent = text.slice(text.lastIndexOf('\n', start - 1) + 1, start).match(/^[ \t]*/)[0];
  return text.slice(start, end).replace(/\r\n/g, '\n').replace(/"[^"\\]*(?:\\[\s\S][^"\\]*)*"|\n([ \t]*)/g, (match, spaces) => spaces === undefined ? match : `\n${spaces.startsWith(indent) ? spaces.slice(indent.length) : spaces}`);
}
