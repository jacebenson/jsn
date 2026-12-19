import { collectCapabilities, declareCapabilities, queryTable } from '../capabilities.js';
import { describeExtensions } from '../extensions.js';
import { isMutationCommand } from '../mutations.js';

declareCapabilities('find', { noInstance: true, skipDailyChecks: true });

// The live registrations supply names, descriptions, aliases, actions, and
// factory configuration. No separate inventory of table commands lives here.
export function discoverCommands(registry, { query = '', table = '' } = {}) {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  return registry.commands.filter(command => {
    const metadata = command.discovery;
    if (table && metadata?.table !== table) return false;
    const haystack = [command.name, ...command.aliases, command.description,
      metadata?.table, ...(metadata?.benefits || []),
      ...(command.actions || []).map(action => `${action.name} ${action.description}`)].join(' ').toLowerCase();
    return words.every(word => haystack.includes(word));
  });
}

const normalize = text => String(text).toLowerCase().replace(/[^a-z0-9_]+/g, ' ').trim();
const filler = new Set(['a', 'an', 'the', 'my', 'is', 'are', 'what', 'which', 'show', 'me', 'please', 'for', 'of', 'to']);
function stem(word) {
  if (word.length < 4) return word;
  if (word.endsWith('ies') && word.length > 4) return `${word.slice(0, -3)}y`;
  if (word.endsWith('ing') && word.length > 5) return word.slice(0, -3);
  if (word.endsWith('ed') && word.length > 4) return word.slice(0, -2);
  if (word.endsWith('es') && word.length > 4) return word.slice(0, -2);
  if (word.endsWith('s') && !word.endsWith('ss')) return word.slice(0, -1);
  return word;
}
const quote = value => /^[a-zA-Z0-9_./:<>=-]+$/.test(value) && !value.includes('=<') ? value : `'${value.replaceAll("'", "'\\''")}'`;

// Task/example args are argv tokens owned by that action, never shell code.
// Fill only parser-declared required inputs, and reject stale/hidden flags.
function invocationArgs(entry, suffix) {
  if (entry.parent) return suffix.length ? null : [...entry.path, '--help'];
  if (entry.hiddenRequired) return null;
  const options = new Map(entry.options.flatMap(spec => [spec.token || spec.name, ...(Array.isArray(spec.alias) ? spec.alias : spec.alias ? [spec.alias] : [])].map(name => [name, spec])));
  const positional = [], flags = [], supplied = new Set();
  for (let i = 0; i < suffix.length; i++) {
    const token = suffix[i];
    if (!token.startsWith('-')) { positional.push(token); continue; }
    // Long options require --; the parser treats -mode as short bundles.
    if (!token.startsWith('--') && !/^-[^-](?:=|$)/.test(token)) return null;
    const name = token.replace(/^-+/, '').split('=')[0];
    const spec = options.get(name) || (name.startsWith('no-') && options.get(name.slice(3))?.type === 'boolean' ? options.get(name.slice(3)) : null);
    if (!spec) return null;
    supplied.add(spec.name);
    flags.push(token);
    let value = token.includes('=') ? token.slice(token.indexOf('=') + 1) : undefined;
    if (spec.type && spec.type !== 'boolean' && value === undefined) {
      value = suffix[++i];
      if (value === undefined || value.startsWith('--')) return null;
      flags.push(value);
    }
    if (value !== undefined && !value.includes('<')) {
      if (spec.choices && !spec.choices.includes(value)) return null;
      if (spec.type === 'number' && (value === '' || !Number.isFinite(Number(value)))) return null;
      if (spec.type === 'boolean' && !['true', 'false'].includes(value)) return null;
    }
  }
  for (const position of entry.positions.slice(positional.length)) {
    if (position.required) positional.push(`<${position.name}>`);
  }
  for (const spec of entry.options) {
    if (spec.demandOption && !supplied.has(spec.name)) {
      flags.push(`--${spec.token || spec.name}`);
      if (spec.type !== 'boolean') flags.push(`<${spec.name}>`);
    }
  }
  return [...entry.path, ...positional, ...flags];
}

const normalizedRegistryCache = new WeakMap();

function indexedEntries(entries) {
  if (!Array.isArray(entries) || entries.length === 0) return [];
  let indexed = normalizedRegistryCache.get(entries);
  if (indexed) return indexed;
  indexed = entries.map(entry => ({
    entry,
    tasks: entry.tasks
      .filter(task => !task.hidden)
      .map(task => ({ task, phrases: task.phrases.map(normalize) })),
    examples: entry.examples
      .filter(example => !example.hidden)
      .map(example => ({ example, text: normalize(`${example.description} ${(example.args || []).join(' ')}`) })),
    options: entry.parent
      ? []
      : entry.options.map(option => ({
        option,
        text: normalize(`${option.name} ${[].concat(option.alias || []).join(' ')} ${option.describe || option.description || ''}`),
      })),
    actionText: normalize(`${entry.path.join(' ')} ${entry.aliases.join(' ')} ${entry.description}`),
    pathWords: new Set(normalize(`${entry.path.join(' ')} ${entry.aliases.join(' ')}`).split(' ')),
    ownNames: entry.parent ? [] : entry.names.map(name => normalize(name).split(' ')),
    groupText: normalize(`${entry.group} ${entry.table}`),
  }));
  normalizedRegistryCache.set(entries, indexed);
  return indexed;
}

// Words that join a phrase together say nothing about which command is meant, so a partial match never rests on one.
const connecting = new Set(['and', 'or', 'on', 'in', 'into', 'by', 'with', 'from', 'this', 'that', 'it', 'i', 'am', 'how', 'do', 'does', 'can', 'want', 'need', 'make', 'be', 'at', 'now', 'when', 'where']);
// A partial match must hold a word as rare as one found in 1 command of 15, or several common words that add up to it.
const PARTIAL_FLOOR = Math.log(15);

// A query word against the start of a text's words, or the whole of one when the query word is short: scheduled finds
// scheduledjobs, roles finds role, acl finds acls, and set does not find setup.
function wordMatcher(word) {
  const forms = [...new Set([word, stem(word), word.replace(/s$/, '')])].map(form => form.length < 4 ? `${form}s?(?![a-z0-9])` : form);
  const pattern = new RegExp(`(?:^|[ _])(?:${forms.join('|')})`);
  return text => pattern.test(text);
}

// One suggestion per action for a search that nothing answers in full, scored by the words it does match: a rare word
// counts for more than a common one, and a word in the action's name for more than the same word in its options.
function partialCandidates({ registry, items, kept, words, extensions, suggest }) {
  const everywhere = new Set((registry.options || []).map(option => option.name));
  const fields = new Map(items.map(item => [item, [
    [1, [...item.pathWords].join(' ')],
    [0.7, normalize(item.entry.description)],
    [0.7, item.tasks.flatMap(({ phrases }) => phrases).join(' ')],
    [0.5, item.examples.map(({ text }) => text).join(' ')],
    [0.5, item.options.filter(({ option }) => !everywhere.has(option.name)).map(({ text }) => text).join(' ')],
    [0.5, item.groupText],
  ]]));
  const terms = [...new Set(words)].filter(word => word.length > 1 && !connecting.has(word)).map(word => {
    const test = wordMatcher(word);
    const found = [...fields.values()].filter(own => own.some(([, text]) => test(text))).length;
    // A name with an underscore that no command mentions may be a table, so it fits a read that only needs --table. It may as
    // well be a field or a property, so it adds nothing to that read's rank.
    return { word, test, weight: Math.log(items.length / Math.max(found, 1)), table: found === 0 && /^[a-z][a-z0-9]*_[a-z0-9_]*[a-z0-9]$/.test(word) };
  });
  const sum = list => list.reduce((total, { weight, share = 1 }) => total + weight * share, 0);
  const rate = (own, takesTable = false) => {
    const found = terms.map(term => ({ ...term, table: term.table && takesTable })).map(term => ({ ...term, share: term.table ? 1 : Math.max(0, ...own.filter(([, text]) => term.test(text)).map(([share]) => share)) }))
      .filter(({ share }) => share > 0);
    // Options and group text add to a match, but one word has to be in what the action is: its name, description or tasks.
    if (!found.some(({ table, share }) => !table && share > 0.5) || (found.length < 2 && terms.length > 2) || sum(found) < PARTIAL_FLOOR) return null;
    return { score: sum(found.filter(({ table }) => !table)), matched: found.map(({ word }) => word), table: found.find(({ table }) => table)?.word };
  };
  const out = [];
  for (const item of kept) {
    const { entry } = item, required = entry.options.filter(option => option.demandOption);
    const rated = rate(fields.get(item), required.length === 1 && required[0].name === 'table' && !isMutationCommand({ _: entry.path }));
    if (!rated) continue;
    const said = texts => sum(terms.filter(({ test }) => texts.some(test)));
    const own = said([[...item.pathWords].join(' '), normalize(entry.description)]);
    const [best] = item.tasks.map(({ task, phrases }) => ({ task, weight: said(phrases) })).sort((a, b) => b.weight - a.weight);
    const task = !rated.table && best?.weight > own ? best.task : null;
    const row = suggest(entry, rated.table ? ['--table', rated.table] : task?.args || [], task?.description || entry.description);
    if (row) out.push({ ...row, score: rated.score, match: 'partial', matched: rated.matched });
  }
  // An extension's partial match comes after every built-in one.
  for (const { name, base, rows } of extensions) {
    for (const row of rows) {
      const rated = rate([[1, normalize(name)], [0.7, `${row.own} ${base}`]]);
      if (rated) out.push({ ...row.result, score: rated.score - 1000, match: 'partial', matched: rated.matched });
    }
  }
  return out;
}

export function rankedDiscoveries(registry, { query = '', table = '', limit = 5, extensions = [] } = {}) {
  const normalized = normalize(query);
  const words = normalized.split(' ').filter(word => word && !filler.has(word));
  const stemmed = words.map(stem);
  const suggest = (entry, suffix, description, match) => {
    const args = invocationArgs(entry, suffix);
    return args && { invocation: `jsn ${args.map(quote).join(' ')}`, args, description, help: entry.help, match,
      required: [...new Set(args.flatMap(arg => arg.match(/<[^>]+>/g) || []))] };
  };
  const runPass = (matcher) => {
    const out = [];
    for (const item of kept) {
      const { entry } = item;
      const add = (score, suffix, description, match) => {
        const row = suggest(entry, suffix, description, match);
        if (row) out.push({ score, ...row });
      };
      if (!normalized) {
        if (entry.path.length === 1) add(1, [], entry.description, 'group');
        continue;
      }
      for (const { task, phrases } of item.tasks) {
        const exact = phrases.some(phrase => phrase === normalized);
        if (exact || phrases.some(matcher)) add(exact ? 400 : outright.has(item) ? 380 : 350, task.args || [], task.description, 'task');
      }
      for (const { example, text } of item.examples) {
        if (matcher(text)) {
          add(275, example.args || [], example.description, 'example');
        }
      }
      for (const { option, text } of item.options) {
        if (matcher(text)) {
          add(250, [`--${option.token || option.name}`, ...(option.type && option.type !== 'boolean' ? [`<${option.name}>`] : [])],
            option.describe || option.description || entry.description, 'option');
        }
      }
      if (outright.has(item)) add(375, [], entry.description, 'action');
      else if (matcher(item.actionText)) {
        add(entry.parent ? 100 : 200, [], entry.description, entry.parent ? 'group' : 'action');
      } else if (matcher(item.groupText)) add(50, [], entry.description, 'group');
    }
    return out;
  };
  const items = indexedEntries(registry.entries), caps = collectCapabilities();
  // Without search words, --table also finds the families that declare it as a table they query.
  const declared = new Set(normalized ? [] : items.filter(({ entry }) => queryTable(caps.get(entry.path[0]) || {}, { _: entry.path }) === table).map(({ entry }) => entry.path[0]));
  const kept = items.filter(({ entry }) => !table || entry.table === table || declared.has(entry.path[0]));
  // An action the query names (its own name or alias, and no word outside its path and aliases) beats a partial task
  // phrase, unless more answer to that name than the list can show or only a top-level command does: root help lists it.
  const said = normalized.split(' ');
  const named = kept.filter(({ pathWords, ownNames }) => said.every(word => pathWords.has(word))
    && ownNames.some(name => name.every(token => said.includes(token))));
  const outright = new Set(named.length <= limit && named.some(({ entry }) => entry.path.length > 1) ? named : []);
  const matches = text => words.length > 0 && words.every(word => text.includes(word));
  let candidates = runPass(matches);
  if (candidates.length === 0 && words.some((word, i) => stemmed[i] !== word)) {
    candidates = runPass(text => words.length > 0 && words.every((word, i) => text.includes(word) || text.includes(stemmed[i])));
  }
  // Extensions on PATH rank one point under the built-in tier each match mirrors, so a built-in wins every tie.
  const searched = [];
  for (const { name, describe } of normalized && !table ? extensions : []) {
    const keywords = describe?.keywords || [], nameWords = normalize(name).split(' ');
    const exact = keywords.some(keyword => normalize(keyword) === normalized);
    const outright = said.every(word => nameWords.includes(word)) && nameWords.every(word => said.includes(word));
    const base = normalize(`${name} ${describe?.describe || ''} ${keywords.join(' ')}`);
    // A name-only row matches on the name alone, never on the words of its stand-in description.
    const rows = describe?.commands.length ? describe.commands
      : [{ invocation: `jsn ${name}`, description: describe?.describe || `jsn-${name} on PATH; it gave no --jsn-describe answer`, bare: !describe }];
    const extension = { name, base, rows: [] };
    searched.push(extension);
    for (const { invocation, description, bare } of rows) {
      const own = bare ? '' : normalize(`${invocation} ${description}`);
      const args = invocation.split(/\s+/).slice(1);
      const result = { invocation, args, description, help: `jsn ${name} --help`, match: 'extension',
        required: [...new Set(args.flatMap(arg => arg.match(/<[^>]+>/g) || []))], source: 'extension' };
      extension.rows.push({ own, result });
      if (!exact && !outright && !matches(`${base} ${own}`)) continue;
      // A row that matches on its own words leads the rows matched only through the extension's keywords or describe.
      candidates.push({ score: (exact ? 399 : outright ? 374 : 199) - (matches(own) ? 0 : 1), ...result });
    }
  }
  if (candidates.length === 0) candidates = partialCandidates({ registry, items, kept, words, extensions: searched, suggest });
  // Equal scores go to the command whose registration matched in more places.
  const places = new Map();
  for (const { help } of candidates) places.set(help, (places.get(help) || 0) + 1);
  candidates.sort((a, b) => b.score - a.score || places.get(b.help) - places.get(a.help)
    || (a.invocation < b.invocation ? -1 : a.invocation > b.invocation ? 1 : 0));
  // Each command's best suggestion comes before any command's second one.
  const seen = new Set(), commands = new Set(), first = [], later = [];
  for (const result of candidates) if (!seen.has(result.invocation) && seen.add(result.invocation)) {
    (commands.has(result.help) ? later : first).push(result);
    commands.add(result.help);
  }
  return [...first, ...later].slice(0, limit).map(({ score: _score, ...result }) => result);
}

export function discoverCmd(wrap, getRegistry, isBuiltIn = () => false) {
  return {
    command: 'find [query..]',
    aliases: ['which', 'command'],
    describe: 'Find commands by words in their names, aliases, descriptions, or configured table',
    summary: 'Find commands by task word or table',
    builder: y => y
      .positional('query', { type: 'string', describe: 'Search words' })
      .option('table', { type: 'string', describe: 'Find specialized commands configured for this exact table' })
      .epilogue([
        'Choose by intent:',
        '  Cross-table tasks: jsn records list --table task --query "active=true" --json',
        '  Custom tables: jsn records list --table x_example_record --limit 5 --json',
        '  Table-specific defaults and views: jsn find --table incident',
        '  Rich request views (attachments and variables): jsn requests show --help',
        '  Raw endpoints when needed: jsn rest --help',
        'Generic records supports any accessible table; specialized commands provide configured defaults and table-specific behavior.',
        'Ranked suggestions use local task phrases, action/option help and registered examples; exact task phrases rank first, then an action named outright, with stable ties and at most 5 results, one per command before any repeats.',
        'When no command matches the whole search, the closest ones are listed as partial matches: match is "partial" and matched names the words found.',
        'Extensions: a jsn-<name> program on PATH may answer --jsn-describe with one JSON line ({name, describe, keywords, commands: [{invocation, description}]}); search words also run against it (2 s limit, cached by path and modification time), one step below built-in commands, and its results carry source: "extension".',
        'Suggestions never run commands. Replace every <placeholder> before use; discovery does not infer record IDs or authorize writes.',
        'Compatibility: data.commands retains legacy unranked group matching unchanged. Additive data.results contains ranked action suggestions.',
        'Use --json --get data.results for ranked suggestions, or --json --get data.commands for legacy matches.',
      ].join('\n')),
    handler: wrap(async (argv, app) => {
      const registry = getRegistry(argv);
      const search = { query: Array.isArray(argv.query) ? argv.query.join(' ') : argv.query, table: argv.table };
      const commands = discoverCommands(registry, search);
      // Extensions run only for a search with words, never for a bare or --table find.
      const extensions = normalize(search.query || '') && !argv.table ? await describeExtensions({ isBuiltIn }) : [];
      const results = rankedDiscoveries(registry, { ...search, extensions });
      const partial = results[0]?.match === 'partial';
      const lines = results.flatMap(result => [
        result.invocation,
        `  ${result.description}`,
        `  Help: ${result.help}${result.required.length ? `; required: ${result.required.join(', ')}` : ''}${result.source ? `; ${result.source} on PATH` : ''}${partial ? `; matches: ${result.matched.join(', ')}` : ''}`,
      ]);
      if (partial) lines.unshift('Partial matches: no command matches the whole search, so each one names the words it does match.');
      // Exact-table discovery keeps its existing configured-view details.
      if (argv.table) lines.push(...commands.flatMap(command => [
        `${command.name}: ${command.description}`,
        ...(command.discovery ? [
          `  Table: ${command.discovery.table}; default columns: ${command.discovery.defaultColumns.join(', ')}`,
          ...command.discovery.benefits.map(benefit => `  ${benefit}`),
        ] : []),
        `  ${command.help}`,
        ...(command.actions || []).map(action => `  ${action.help} — ${action.description}`),
      ]));
      if (!lines.length) lines.push('No registered matches. Try fewer words or use generic records for any accessible table: jsn records list --help');
      app.ok({ commands, results, _formatted: lines.join('\n') }, {
        summary: `${results.length} ${partial ? 'partial match(es), as no command matches the whole search' : 'ranked suggestion(s)'}; ${commands.length} legacy matching command(s). Use jsn find --help for guidance by intent.`,
      });
    }),
  };
}
