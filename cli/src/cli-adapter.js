import { parseArgs } from 'node:util';
import process from 'node:process';
import { renderSubcommandHelp } from './help.js';
import { resolveDocLink } from './docs-links.js';
import { collectCapabilities } from './capabilities.js';
import { isMutationCommand } from './mutations.js';
import { mutationContextHelp } from './customization-guidance.js';
import { levenshtein } from './query-parse.js';

const camel = (name) => name.replace(/-([a-z])/g, (_, c) => c.toUpperCase());
const names = (x) => typeof x === 'string' ? [x] : (x || []);

/**
 * Whether this exact command path can require capture context.
 *
 * Mirrors needsMutationContext() without a parsed argv: help is rendered for
 * the resolved command path, before a flag like `--method GET` is known, so the
 * page states the requirement for writes rather than deciding per invocation.
 */
function requiresMutationContext(path) {
  if (!path.length) return false;
  const caps = collectCapabilities().get(path[0]) || {};
  // Operational writes are not customizations and never ask for a capture set.
  if (caps.mutationContext === 'operational') return false;
  // --force always writes, so a subcommand that previews until --yes still states what its write needs.
  if (!isMutationCommand({ _: path, force: true })) return false;
  const exempt = caps.mutationContextExemptSubcommands || [];
  // A flag that needs the context (flows settings --run-as) puts its options on the page.
  if (caps.mutationContextFlags?.[path.slice(1).join(' ')]?.length) return true;
  return !exempt.some((sub) => sub.split(' ').every((part, index) => path[index + 1] === part));
}
const mutationContextNote = path => {
  if (!requiresMutationContext(path)) return '';
  const caps = collectCapabilities().get(path[0]) || {};
  // A command that is itself the write needs the flags on every run, or on those with the flag that makes it write (eval rollback --yes). The note leaves out an exempt flag (eval --sandbox): that run prints nothing, so it cannot replace a real one.
  const writes = caps.mutationWriteFlags?.[path.slice(1).join(' ')];
  const runs = caps.mutationSubcommands?.includes('') && (caps.mutationContextReadMethods ? 'POST, PUT, PATCH or DELETE' : writes ? `run with --${writes.join(' or --')}` : 'run');
  // A command given the update set it acts on (updatesets complete <name>) selects nothing.
  return mutationContextHelp({ runs, selects: !caps.mutationContextNamedSetSubcommands?.includes(path[1]) });
};
// --full is global, so the pages of creates and updates name it.
const printsShortWrite = (node, path) => ['create', 'update'].includes(path.at(-1)) && !node.options.has('full') && isMutationCommand({ _: path });
// Query shorthand belongs only to commands that declare the query option.
const optionSpec = (name, config = {}) => ({ ...config, name,
  ...(name === 'query' ? { alias: [...new Set([...names(config.alias), 'q'])] } : {}),
});

/**
 * A repeatable option may be declared either way: `type: 'array'` (this
 * adapter's historic spelling) or `array: true` (the yargs spelling most
 * contributors reach for). Both must accumulate; honoring only the first
 * silently kept the LAST value of `-f a=1 -f b=2` and dropped the rest.
 */
const isArrayOption = (spec) => spec?.type === 'array' || spec?.array === true;
// Accepted undeclared: --yes on a command that asks for nothing has nothing to confirm, and cli.js reads --no-skill-check.
const UNDECLARED_OK = new Set(['yes', 'no-skill-check']);
const commandName = (command) => command.trim().split(/\s+/)[0];
const positionSpec = (command) => [...command.matchAll(/([<[])([^>\]]+)[>\]]/g)].map((m) => ({ name: m[2].replace(/\.\.$/, ''), array: m[2].endsWith('..'), required: m[1] === '<' }));

// A plural or a capital is not a spelling mistake: "Incident" and "incidents" are one name.
const plainName = (name) => name.toLowerCase().replace(/s$/, '');
const letters = (name) => [...name].sort().join('');
// Two swapped letters count as one edit.
const nameDistance = (a, b) => {
  const edits = levenshtein(a, b);
  return edits === 2 && letters(a) === letters(b) ? 1 : edits;
};
/**
 * The visible commands closest to a mistyped word, each by the name or alias that matched; [] when none is close.
 * Short names allow fewer edits, and the first letter must match ("test" is not "rest").
 */
function nearestCommands(nodes, word) {
  const typed = plainName(word);
  const near = nodes.filter((node) => !node.definition.hidden).map((node) => [node.name, ...node.aliases].map((name) => {
    const plain = plainName(name), shorter = Math.min(plain.length, typed.length), edits = nameDistance(typed, plain);
    const close = name.length > 2 && typed[0] === plain[0] && edits <= (shorter < 4 ? 0 : shorter < 7 ? 1 : 2);
    return { name, edits: close ? edits : Infinity };
  }).reduce((best, match) => match.edits < best.edits ? match : best)).filter((match) => match.edits < Infinity);
  const best = Math.min(...near.map((match) => match.edits));
  return near.filter((match) => match.edits === best).map((match) => match.name).slice(0, 3);
}

class CommandNode {
  constructor(definition) {
    this.definition = typeof definition === 'string' ? { command: definition } : definition;
    this.name = commandName(this.definition.command || '');
    // A command that lists its canonical name as its own alias publishes one
    // token twice: the registry then has two entries for it and dispatch can
    // resolve it through the alias table instead of the command table. An alias
    // is an ALTERNATE name, so a self-alias is dropped at the source.
    this.aliases = names(this.definition.aliases || this.definition.alias).filter((alias) => alias !== this.name);
    this.children = [];
    this.options = new Map();
    this.positionals = new Map();
    this.middlewares = [];
    this.built = false;
  }

  build() {
    if (this.built) return;
    if (this.definition.load) {
      const definition = this.definition.load();
      // Root identity is lightweight and authoritative. Implementations only
      // supply builders/handlers; loading must not change token ownership.
      this.definition = { ...definition, ...this.definition, load: undefined };
    }
    this.built = true;
    if (typeof this.definition.builder === 'function') this.definition.builder(this.api());
  }

  /**
   * Register a child, replacing any existing registration that claims the same
   * canonical name (or that the new child claims as an alias).
   *
   * yargs semantics are last-registration-wins: a command module re-registers a
   * subcommand to layer a specialized handler over the base one (see
   * `requests show`). Appending instead of replacing left the base registration
   * first in the list and reachable by dispatch/help while the duplicate was
   * invisible to the registry (child counts, inventory).
   *
   * Registration order is preserved (the slot is replaced in place) and the
   * replaced node's aliases are carried over so layered commands keep resolving
   * through the alias that the base registration published.
   *
   * A token must resolve to exactly ONE command. Two registrations can also
   * collide without sharing a canonical name: an alias that another command
   * already published (or already claims as its alias) is the same kind of
   * claim, and registration order decides it — the later registration owns the
   * token and the earlier one stops advertising it. The earlier command keeps
   * its canonical name, so nothing becomes unreachable.
   */
  register(child) {
    const index = this.children.findIndex((existing) => existing.name === child.name
      || existing.aliases.includes(child.name)
      || child.aliases.includes(existing.name));
    if (index === -1) {
      for (const sibling of this.children) {
        sibling.aliases = sibling.aliases.filter((alias) => !child.aliases.includes(alias));
      }
      this.children.push(child);
      return child;
    }
    // Carry the replaced node's aliases over — minus any alias that is now the
    // replacement's own canonical name, which would advertise the command as
    // its own alias.
    child.aliases = [...new Set([...child.aliases, ...this.children[index].aliases])]
      .filter((alias) => alias !== child.name);
    for (const sibling of this.children) {
      if (sibling === this.children[index]) continue;
      sibling.aliases = sibling.aliases.filter((alias) => !child.aliases.includes(alias));
    }
    this.children[index] = child;
    return child;
  }

  api() {
    const node = this;
    return {
      command(definition, builder, handler) {
        node.register(new CommandNode(typeof definition === 'string' ? { command: definition, builder, handler } : definition));
        return this;
      },
      option(name, config = {}) { node.options.set(name, optionSpec(name, config)); return this; },
      options(config = {}) { for (const [name, value] of Object.entries(config)) this.option(name, value); return this; },
      positional(name, config = {}) { node.positionals.set(name, { ...config, name }); return this; },
      demandCommand(count, message) { node.demand = { count, message }; return this; },
      middleware(fn) { node.middlewares.push(...(Array.isArray(fn) ? fn : [fn])); return this; },
      strict() { node.strict = true; return this; },
      check() { return this; },
      usage(value) { node.usageText = value; return this; },
      epilogue(value) { node.epilogueText = value; return this; },
      help() { return this; },
    };
  }
}

export class LocalCLI {
  constructor(args = []) {
    this.args = [...args];
    this.root = new CommandNode({ command: '' });
    this.root.build = () => {};
    this.root.api = this.root.api.bind(this.root);
    this.middlewares = [];
    this.failHandler = null;
    this.script = 'jsn';
  }

  scriptName(value) { this.script = value; return this; }
  usage(value) { this.root.usageText = value; return this; }
  epilogue(value) { this.root.epilogueText = value; return this; }
  middleware(fn) { this.middlewares.push(...(Array.isArray(fn) ? fn : [fn])); return this; }
  option(name, config) { this.root.options.set(name, optionSpec(name, config)); return this; }
  options(config) { for (const [name, value] of Object.entries(config)) this.option(name, value); return this; }
  command(definition, builder, handler) {
    this.root.register(new CommandNode(typeof definition === 'string' ? { command: definition, builder, handler } : definition));
    return this;
  }
  /**
   * Register the fallback used when a parent command (a node with children) is
   * invoked with no subcommand and declares no handler of its own. Without it
   * those parents exited 0 having printed nothing, which reads as success to a
   * script and as a hang to a human.
   */
  onParentDiscovery(fn) { this.parentDiscovery = fn; return this; }
  onUnknownCommand(fn) { this.unknownCommandHandler = fn; return this; }
  demandCommand(count, message) { this.root.demand = { count, message }; return this; }
  help() { this.helpEnabled = true; return this; }
  /**
   * `--version`: print the tool's version and exit.
   *
   * A command's own version comes from the package manifest, so the root flag
   * has to be answered by the parser before dispatch. `.version(false)` (used
   * by the previous `jsn --version` wiring) silently removed the flag, so the
   * token was tolerated as an unknown option and the page fell through to the
   * root help — a script or agent asking "what version is this?" got 2 KB of
   * help text instead of a version string.
   */
  version(value = false) {
    this.versionText = value === false ? undefined : String(value);
    return this;
  }
  strictCommands() { this.strictCmd = true; return this; }
  strictOptions(value = true) { this.strictOpts = value; return this; }
  fail(fn) { this.failHandler = fn; return this; }
  getInternalMethods() {
    const all = this.root.children;
    return { getCommandInstance: () => ({
      getCommands: () => all.flatMap((n) => [n.name, ...n.aliases]),
      getCommandHandlers: () => Object.fromEntries(all.map((n) => [n.name, n.definition.handler])),
    }) };
  }
  _lookup(list, value) { return list.find((n) => n.name === value || n.aliases.includes(value)); }
  _knownOptions(nodes) {
    const map = new Map(), chain = [this.root, ...nodes];
    chain.forEach((node, index) => { for (const [name, spec] of node.options) {
      if (spec.global === false && index < chain.length - 1) continue; // yargs: not passed down to subcommands
      map.set(name, spec); for (const alias of names(spec.alias)) map.set(alias, spec);
    } });
    return map;
  }
  _findPath(args) {
    const path = [], nodes = [this.root], consumed = new Set(), discoveryConsumed = new Set(); let i = 0;
    while (i < args.length) {
      const token = args[i];
      if (token === '--') break;
      if (token.startsWith('-')) {
        const key = token.replace(/^-+/, '').split('=')[0];
        const spec = this._knownOptions(path).get(key);
        if (!token.includes('=') && (!spec || spec.type !== 'boolean') && args[i + 1] && !args[i + 1].startsWith('-')) {
          discoveryConsumed.add(i + 1);
          i++;
        }
        discoveryConsumed.add(i);
        i++; continue;
      }
      const node = this._lookup(nodes[nodes.length - 1].children, token);
      if (!node) break;
      consumed.add(i);
      path.push(node); nodes.push(node); node.build(); i++;
    }
    return {
      path,
      commandArgs: args.filter((_, index) => !consumed.has(index)),
      discoveryConsumed: new Set([...consumed, ...discoveryConsumed]),
    };
  }
  _optionConfig(path) { return this._knownOptions(path); }
  _specFor(options, key, value) {
    return options.get(key) || [...options.values()].find((spec) => spec.name === key || names(spec.alias).includes(key))
      || { name: key, type: typeof value === 'boolean' ? 'boolean' : 'string' };
  }
  /**
   * Assign one parsed value to argv.
   *
   * `validate: false` (tolerant mode, used by parseGlobalOptions) skips the
   * choice/number checks so a value that will be thrown away anyway cannot
   * abort a parse whose only purpose is reading the global output flags.
   */
  _assign(argv, key, value, spec, opts = {}) {
    const validate = opts.validate !== false;
    const actual = spec?.name || key;
    const values = isArrayOption(spec) ? (Array.isArray(value) ? value : [value]) : [value];
    if (validate && spec?.choices && values.some((item) => !spec.choices.includes(item))) {
      this._fail(`Invalid value for --${actual}: ${value}. Choose from: ${spec.choices.join(', ')}`);
      return false;
    }
    if (validate && spec?.type === 'number' && values.some((item) => item === '' || !Number.isFinite(Number(item)))) {
      this._fail(`Invalid number for --${actual}: ${value}`);
      return false;
    }
    const converted = spec?.type === 'boolean'
      ? (value === 'true' ? true : value === 'false' ? false : value)
      : spec?.type === 'number' ? Number(value) : value;
    if (isArrayOption(spec)) argv[actual] = [...(argv[actual] || []), ...values];
    else argv[actual] = converted;
    argv[camel(actual)] = argv[actual];
    for (const alias of names(spec?.alias)) argv[alias] = argv[actual];
  }
  // What a refusal names: the command's own arguments, subcommands and options.
  _takes(path) {
    const { definition, children, options: own } = path.at(-1) || this.root;
    const subcommands = children.filter(child => !child.definition.hidden && !positionSpec(child.name).length).map(child => child.name);
    return [...(subcommands.length && !definition.defaultPositionals ? [] : definition.command.trim().split(/\s+/).slice(1)), ...subcommands, ...[...own.values()].filter(spec => !spec.hidden).map(spec => `--${spec.name}`)];
  }
  _parseOptions(args, path, opts = {}) {
    const options = this._optionConfig(path);
    const defs = {};
    for (const [key, spec] of options) defs[key] = {
      type: spec.type === 'number' || isArrayOption(spec) ? 'string' : (spec.type || 'boolean'),
      multiple: isArrayOption(spec),
    };
    args = args.map((arg) => {
      if (/^-[^-]=/.test(arg)) return `--${arg.slice(1)}`;
      if (!arg.startsWith('--no-')) return arg;
      const [key, rawValue] = arg.slice(5).split('=', 2);
      const spec = this._specFor(options, key);
      if (spec.type !== 'boolean') return arg;
      const value = rawValue === undefined ? 'false' : rawValue === 'false' ? 'true' : 'false';
      return `--${key}=${value}`;
    });
    for (const [key, spec] of options) for (const alias of names(spec.alias)) if (!defs[alias]) defs[alias] = defs[key];
    let parsed;
    try { parsed = parseArgs({ args, options: defs, allowPositionals: true, strict: false, tokens: true }); }
    catch (err) { this._fail(err.message, err); return { values: {}, positionals: [] }; }
    const argv = { _: path.map((n) => n.name) };
    for (const [key, value] of Object.entries(parsed.values)) {
      if (opts.validate !== false && key === 'q' && !options.has('q')) {
        this._fail('Option -q (--query) is not supported by this command.');
        return null;
      }
      if (opts.validate !== false && !Object.hasOwn(defs, key) && (path.some(node => node.strict) || this.strictOpts && !UNDECLARED_OK.has(key))) {
        const typed = parsed.tokens.find(token => token.name === key).rawName;
        const takes = this._takes(path);
        this._fail(`Unknown option: ${typed}${takes.length ? `. This command takes ${takes.join(', ')}.` : ''}`);
        return null;
      }
      const spec = this._specFor(options, key, value);
      if (this._assign(argv, key, value, spec, opts) === false) return null;
    }
    for (const [key, spec] of options) if (argv[spec.name] === undefined && spec.default !== undefined) this._assign(argv, key, spec.default, spec, opts);
    return { values: argv, positionals: parsed.positionals };
  }

  /**
   * Resolve the global options from raw tokens WITHOUT dispatching a command and
   * without failing.
   *
   * The format middleware never runs when parsing fails, so the parse-time
   * failure renderer has to know the format the caller asked for. Rather than
   * re-scanning argv with a second, approximate tokenizer (any `--json`
   * anywhere, first `--format` wins, no option termination, no value
   * consumption, no `--no-` negation), it asks the SAME parser the successful
   * path uses. Tolerant mode keeps a value error (`--format xml`, the very
   * failure being rendered) from aborting the resolution.
   *
   * Returns null when the tokens cannot be parsed at all — the caller then
   * falls back to the pipe/TTY default, exactly as it did before.
   */
  parseGlobalOptions(args) {
    const saved = this.failHandler;
    this.failHandler = null; // errors here are not the failure being reported
    try {
      const { path, commandArgs } = this._findPath(args);
      const parsed = this._parseOptions(commandArgs, path, { validate: false });
      return parsed ? parsed.values : null;
    } catch {
      return null;
    } finally {
      this.failHandler = saved;
    }
  }
  _fail(message, error) {
    if (this.failHandler) return this.failHandler(message, error);
    throw error || new Error(message);
  }
  /** The word after a resolved path that should name a command there and does not; undefined when there is none. */
  _unregisteredWord(args, { path, discoveryConsumed }) {
    const node = path.at(-1) || this.root;
    const word = args.find((arg, index) => !discoveryConsumed.has(index) && !arg.startsWith('-'));
    return this.strictCmd && word && !this._lookup(node.children, word)
      && (!path.length || node.children.length && !node.definition.defaultPositionals) ? word : undefined;
  }
  /** Refuse a word that names no command, with the closest names when there are any. The guess is only ever printed, never run. */
  _unknownCommand(word, path) {
    const near = nearestCommands((path.at(-1) || this.root).children, word).map((name) => [...path.map((n) => n.name), name].join(' '));
    return this._fail(`Unknown command: ${word}${near.length ? `. Did you mean ${near.join(' or ')}?` : ''}`);
  }
  /**
   * Describe the registered command surface: root commands (canonical name,
   * aliases, describe, child names) and the global option declarations.
   *
   * This is the single source both the grouped root help and the machine
   * discovery output are generated from, so neither can drift away from the
   * commands that actually exist. Builders run here (idempotently) because a
   * parent's children are only registered when its builder is invoked.
   *
   * `summaries: true` adds the command's short summary for the concise human
   * help page. Machine discovery leaves it out, so the JSON schema and bytes
   * stay unchanged.
   */
  commandRegistry({ summaries = false, shallow = false, details = false } = {}) {
    const visible = (node) => !node.definition.hidden;
    const serialize = (node) => {
      if (!shallow) node.build();
      const entry = {
        name: node.name,
        command: node.definition.command || node.name,
        aliases: [...node.aliases],
        description: node.definition.describe || '',
        subcommands: node.children.filter(visible).map((child) => child.name),
        discovery: node.definition.discovery || null,
        help: `jsn ${node.name} --help`,
        actions: node.children.filter(visible).map((child) => ({
          name: child.name,
          description: child.definition.describe || '',
          help: `jsn ${node.name} ${child.name} --help`,
        })),
      };
      if (summaries) entry.summary = node.definition.summary || '';
      return entry;
    };
    const registry = {
      commands: this.root.children.filter(visible).map(serialize),
      options: [...this.root.options.values()].map((spec) => ({
        name: spec.name,
        alias: names(spec.alias),
        description: spec.description || spec.describe || '',
        choices: spec.choices || [],
        type: spec.type || 'boolean',
      })),
    };
    // Opt-in action detail leaves the legacy command/group projection intact.
    // Build every visible descendant, using dispatch's signatures and option
    // inheritance less a self-running parent's options (below), so every
    // advertised invocation still dispatches. Hidden subtrees are never indexed.
    if (details) {
      registry.entries = [];
      const visit = (node, ancestors = [], aliases = []) => {
        if (!visible(node)) return;
        // Dispatch resolves names as literal tokens, not positional patterns.
        // A positional-headed declaration cannot yield a fixed canonical path
        // after placeholder substitution. Keep it only in the legacy projection.
        if (positionSpec(node.name).length) return;
        node.build();
        const nodes = [...ancestors, node];
        const path = nodes.map(value => value.name);
        // A node that takes its own positionals (eval, docs) runs itself: it is an action, and
        // its options are its own job's, so its children do not advertise them.
        const bindings = this._optionConfig(nodes.filter(value => value === node || !value.definition.defaultPositionals));
        // Group binding tokens by spec once instead of rescanning every binding
        // for each inherited option, keeping the map's insertion order.
        const tokensBySpec = new Map();
        for (const [name, bound] of bindings) {
          const tokens = tokensBySpec.get(bound);
          if (tokens) tokens.push(name);
          else tokensBySpec.set(bound, [name]);
        }
        let hiddenRequired = false;
        const options = [];
        for (const spec of tokensBySpec.keys()) {
          if (spec.hidden) {
            if (spec.demandOption) hiddenRequired = true;
            continue;
          }
          // An inherited alias can now belong to a different, hidden option.
          // Advertise only tokens that still resolve to this visible spec.
          const tokens = tokensBySpec.get(spec);
          options.push({ ...spec, token: tokens.includes(spec.name) ? spec.name : tokens[0],
            alias: tokens.filter(name => name !== spec.name) });
        }
        const positions = positionSpec(node.definition.command || '').map(position => ({
          ...position, ...node.positionals.get(position.name), name: position.name,
        }));
        registry.entries.push({
          path, names: [node.name, ...node.aliases], aliases: [...aliases, ...node.aliases],
          description: node.definition.describe || '',
          group: nodes[0].definition.describe || '',
          table: nodes[0].definition.discovery?.table || '',
          help: `jsn ${path.join(' ')} --help`,
          parent: !node.definition.defaultPositionals && node.children.some(visible),
          options, positions,
          hiddenRequired,
          tasks: node.definition.discoveryTasks || [],
          examples: node.definition.examples || [],
        });
        for (const child of node.children) visit(child, nodes, [...aliases, ...node.aliases]);
      };
      for (const node of this.root.children) visit(node);
    }
    return registry;
  }

  /** Structured child signatures for a parent node, built on demand. */
  subcommandsOf(node) {
    return node.children
      .filter((child) => !child.definition.hidden)
      .map((child) => {
        child.build();
        return {
          name: child.name,
          command: child.definition.command || child.name,
          aliases: [...child.aliases],
          description: child.definition.describe || '',
        };
      });
  }

  /**
   * Usage line for a command page, derived from the node's own declared
   * command. Subcommand pages printed only the path (`Usage: jsn flows`,
   * `Usage: jsn flows show`), which hid the positionals the command accepts and
   * never mentioned options at all.
   */
  _usageLine(node, path, hasChildren) {
    if (node.usageText) return node.usageText;
    const declared = (node.definition.command || '').trim().split(/\s+/).slice(1)
      .filter((token) => !(hasChildren && /^\[sub-?commands?\]$/i.test(token)));
    const parts = [this.script, ...path, ...(hasChildren ? ['<command>'] : []), ...declared, '[options]'];
    return `Usage: ${parts.join(' ')}`;
  }

  _commandRows(node) {
    return node.children
      .filter((child) => !child.definition.hidden)
      .map((child) => ({
        label: child.definition.command || child.name,
        description: child.definition.describe || '',
        note: child.aliases.length ? `[aliases: ${child.aliases.join(', ')}]` : '',
      }));
  }

  /**
   * Option rows carry the alias, type and default a user needs to type the
   * command. The old line dropped all three and printed long aliases with a
   * single dash (`-fields`), which is not a flag.
   */
  _optionRows(node, path = []) {
    const rows = [];
    // The intent flags are global, but a command whose write needs them lists them with its own.
    const intent = requiresMutationContext(path) ? ['expect-scope', 'expect-update-set'].map(name => this.root.options.get(name)).filter(Boolean) : [];
    for (const spec of [...node.options.values(), ...intent].filter(option => !option.hidden)) {
      const aliases = names(spec.alias).map((alias) => (alias.length === 1 ? `-${alias}` : `--${alias}`));
      const type = isArrayOption(spec) ? 'array' : spec.type;
      const meta = [];
      if (names(spec.choices).length) meta.push(`${type || 'string'}: ${names(spec.choices).join(', ')}`);
      else if (type && type !== 'boolean') meta.push(type);
      if (spec.default !== undefined && spec.default !== false && spec.default !== '') meta.push(`default: ${spec.default}`);
      rows.push({
        label: [`--${spec.name}`, ...aliases].join(', '),
        description: spec.describe || spec.description || '',
        note: meta.map((part) => `[${part}]`).join(' '),
      });
    }
    return rows;
  }

  _help(node, path = []) {
    if (!path.length && this.rootHelpRenderer) {
      process.stdout.write(this.rootHelpRenderer() + "\n");
      return;
    }
    const commands = this._commandRows(node);
    process.stdout.write(renderSubcommandHelp({
      usage: this._usageLine(node, path, commands.length > 0),
      description: [node.definition.describe, mutationContextNote(path)].filter(Boolean).join('\n\n'),
      commands,
      options: [...this._optionRows(node, path), ...(printsShortWrite(node, path) ? [{ label: '--full', description: 'Print the whole result; what the default leaves out is named in meta.omitted' }] : [])],
      epilogue: this._docsEpilogue(node, path),
    }));
  }

  /**
   * Every help page names the maintained documentation for its command family.
   * The family comes from the parser's canonical resolved path, so aliases
   * (`jsn flow`) and nested commands (`jsn records list`) reach the same
   * registered topic without a per-subcommand footer. A page whose authored
   * epilogue already prints that URL keeps its own wording rather than repeating
   * it, and a family with no migrated guide gains no invented URL.
   */
  _docsEpilogue(node, path) {
    const base = typeof node.epilogueText === 'function'
      ? node.epilogueText(this.parseGlobalOptions(this.args) || {}) : node.epilogueText;
    const link = path.length ? resolveDocLink(path[0]) : null;
    if (!link || (base && base.includes(link))) return base;
    const line = `Documentation: ${link}`;
    return base ? `${base}\n${line}` : line;
  }
  async parse() {
    // Reject stale installed shell snippets instead of dispatching their words
    // as ordinary commands (for example the `r` alias).
    if (this.args.some(arg => arg.split('=')[0] === '--get-yargs-completions')) {
      return this._fail('Unknown option: --get-yargs-completions');
    }
    if (this.args[0] === 'help') {
      const words = this.args.slice(1), target = this._findPath(words), unknown = this._unregisteredWord(words, target);
      // A root word that is close to nothing may be an installed extension, so it is not called unknown here.
      if (unknown && (target.path.length || nearestCommands(this.root.children, unknown).length)) return this._unknownCommand(unknown, target.path);
      if (this.args.length === 1 || target.path.length) {
        const node = target.path.at(-1) || this.root;
        node.build();
        this._help(node, target.path.map((n) => n.name));
        return;
      }
    }
    const { path, commandArgs, discoveryConsumed } = this._findPath(this.args);
    const node = path.at(-1) || this.root;
    node.build();
    const firstWordIndex = this.args.findIndex((arg, index) => !discoveryConsumed.has(index) && !arg.startsWith('-'));
    const firstWord = firstWordIndex === -1 ? undefined : this.args[firstWordIndex];
    if (this.unknownCommandHandler && !path.length && firstWord && !this._lookup(this.root.children, firstWord)) {
      const preArgs = this.args.slice(0, firstWordIndex);
      if (!preArgs.includes('--help') && !preArgs.includes('-h')
        && !preArgs.includes('--version') && !preArgs.includes('-V')
        && !preArgs.includes('--')) {
        const handled = await this.unknownCommandHandler({
          command: firstWord,
          args: this.args.slice(firstWordIndex + 1),
          preArgs,
          globalOptions: this.parseGlobalOptions(preArgs) || {},
        });
        if (handled) return;
      }
    }
    // Before help: the page of the command above a mistyped one reads as an answer about the word that was typed.
    const unknown = this._unregisteredWord(this.args, { path, discoveryConsumed });
    const asksHelp = commandArgs.includes('--help') || commandArgs.includes('-h');
    if (unknown && asksHelp) return this._unknownCommand(unknown, path);
    if (asksHelp) { this._help(node, path.map((n) => n.name)); return; }
    // The root `--version` flag is answered here, before any command dispatch
    // or demand-command failure, so `jsn --version` is a one-line answer.
    if (this.versionText !== undefined && !path.length
      && (commandArgs.includes('--version') || commandArgs.includes('-V'))) {
      process.stdout.write(`${this.versionText}\n`);
      return;
    }
    if (unknown) return this._unknownCommand(unknown, path);
    if (!path.length && this.root.demand) return this._fail(this.root.demand.message);
    const parsed = this._parseOptions(commandArgs, path);
    if (!parsed) return;
    const argv = parsed.values;
    // Preserve raw CLI tokens non-enumerably so confirmation hints can reconstruct
    // the exact invocation without losing flags or positional arguments.
    Object.defineProperty(argv, '_rawArgs', { value: [...this.args], enumerable: false, configurable: true });
    Object.defineProperty(argv, '_positionals', { value: parsed.positionals, enumerable: false, configurable: true });
    // What an unattended run of this command needs, so a guard that refuses it first can report that as well.
    Object.defineProperty(argv, '_asks', { value: { confirms: node.options.get('yes')?.confirms, unattendedFlags: node.definition.unattendedFlags }, enumerable: false, configurable: true });
    // A parent command's own children are registry-derived, so a default
    // handler can list exactly what is registered instead of repeating a
    // hand-written list that drifts (see the records parent, which advertised
    // an `inspect` description the registration disagreed with).
    if (node.children.length) argv.subcommands = this.subcommandsOf(node);
    const specs = [...this._optionConfig(path).values()];
    const positions = positionSpec(node.definition.command || '').map((position) => ({
      ...position, ...node.positionals.get(position.name), name: position.name,
    }));
    let positionalIndex = 0;
    for (const position of positions) {
      if (position.array) {
        const values = parsed.positionals.slice(positionalIndex);
        if (values.length) argv[position.name] = values;
        positionalIndex = parsed.positionals.length;
      } else if (parsed.positionals[positionalIndex] !== undefined) argv[position.name] = parsed.positionals[positionalIndex++];
    }
    const extraPositionals = parsed.positionals.slice(positionalIndex);
    if (extraPositionals.length) {
      Object.defineProperty(argv, '_extraPositionals', { value: extraPositionals, enumerable: false, configurable: true });
    }
    // A command that takes extra words checks its own flags, since a word can stand for a required one.
    if (!node.definition.extraPositionals) for (const spec of specs) if (spec.demandOption && argv[spec.name] === undefined) return this._fail(`Missing required argument: --${spec.name}`);
    for (const pos of positions) if (pos.required && argv[pos.name] === undefined) return this._fail(`Missing required argument: ${pos.name}`);
    // An unquoted name with spaces arrives as extra words; dropping them acted on another record.
    if (extraPositionals.length && (path.some(commandNode => commandNode.strict) || this.strictCmd && !node.definition.extraPositionals)) {
      const takes = this._takes(path);
      // With one argument the space can only belong to it; with several or none, say so without guessing.
      const quote = positions.length === 1 ? `Quote a value that has spaces: "${[argv[positions[0].name], ...extraPositionals].join(' ')}".` : 'Quote any value that has spaces.';
      return this._fail(`Unexpected argument${extraPositionals.length > 1 ? 's' : ''}: ${extraPositionals.join(' ')}. This command takes ${takes.length ? takes.join(', ') : 'no arguments'}. ${quote}`);
    }
    for (const middleware of this.middlewares) await middleware(argv);
    for (const commandNode of path) for (const middleware of commandNode.middlewares) await middleware(argv);
    if (node.definition.handler) await node.definition.handler(argv);
    // A parent with no handler of its own used to fall through and exit 0
    // with no output — indistinguishable from a command that ran and found
    // nothing. The registered discovery hook (cli.js) prints the child
    // surface instead: a JSON envelope in machine mode, a list for humans.
    else if (path.length && argv.subcommands?.length && this.parentDiscovery) {
      await this.parentDiscovery(argv, { path: path.map((n) => n.name), subcommands: argv.subcommands });
    } else if (node.demand?.count && !path.length) return this._fail(node.demand.message);
  }
}

export function yargs(args = []) { return new LocalCLI(args); }
export function hideBin(argv) { return argv.slice(2); }
export default yargs;
