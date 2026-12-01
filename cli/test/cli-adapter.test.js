import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { yargs } from '../src/cli-adapter.js';

describe('local CLI adapter', () => {
  it('supports nested commands, aliases, typed options, defaults, and positionals', async () => {
    const seen = [];
    const cli = yargs(['users', 'ls', '--limit', '3', '-c', 'name', 'alice'])
      .option('verbose', { type: 'boolean', default: false })
      .command({
        command: 'users [subcommand]', aliases: ['user'],
        builder: (y) => y.command({
          command: 'list [name]', aliases: ['ls'],
          builder: (y) => y.option('limit', { alias: 'l', type: 'number', default: 20 })
            .option('columns', { alias: ['c', 'fields'], type: 'string' }),
          handler: (argv) => { seen.push(argv); },
        }),
      });
    await cli.parse();
    assert.equal(seen[0].limit, 3);
    assert.equal(seen[0].columns, 'name');
    assert.equal(seen[0].name, 'alice');
    assert.deepEqual(seen[0]._, ['users', 'list']);
    assert.equal(seen[0].verbose, false);
  });

  it('supports --no booleans and demandOption failures', async () => {
    const seen = [];
    const cli = yargs(['run', '--no-wait'])
      .command({ command: 'run', builder: (y) => y.option('wait', { type: 'boolean', default: true }), handler: (argv) => seen.push(argv) });
    await cli.parse();
    assert.equal(seen[0].wait, false);

    const failures = [];
    await yargs(['create']).command({ command: 'create', builder: (y) => y.option('name', { type: 'string', demandOption: true }), handler: () => {} }).fail((msg) => failures.push(msg)).parse();
    assert.match(failures[0], /--name/);
  });

  it('keeps a parent option marked global: false out of its subcommands', async () => {
    const seen = [], failures = [];
    const parent = (argv) => yargs(argv).command({
      command: 'transactions', builder: (y) => y.option('query', { type: 'string', global: false })
        .command({ command: 'active', builder: (y) => y.strict().option('user', { type: 'string' }), handler: (argv) => seen.push(argv) }),
      handler: (argv) => seen.push(argv),
    }).fail((msg) => failures.push(msg));
    await parent(['transactions', '--query', 'type=rest']).parse();
    assert.equal(seen[0].query, 'type=rest');
    await parent(['transactions', 'active', '--query', 'type=rest']).parse();
    assert.equal(seen.length, 1);
    assert.match(failures[0], /Unknown option: --query/);
  });

  describe('strictOptions', () => {
    const run = async (args, setup = cli => cli.strictOptions()) => {
      const seen = [], failures = [];
      await setup(yargs(args).option('json', { type: 'boolean' })).command({
        command: 'groups [subcommand]', builder: (y) => y.option('scope', { type: 'string' }).option('limit', { type: 'number', global: false })
          .command({ command: 'list [name]', builder: (y) => y.option('columns', { type: 'string', alias: 'c' }).option('old', { type: 'string', hidden: true }), handler: (argv) => seen.push(argv) })
          .command({ command: 'sync', builder: (y) => y.strict(), handler: (argv) => seen.push(argv) })
          .command({ command: 'legacy', hidden: true, handler: (argv) => seen.push(argv) })
          .command({ command: '<name> logs', handler: (argv) => seen.push(argv) }),
        handler: (argv) => seen.push(argv),
      }).command({
        command: 'audit <table>', defaultPositionals: true, handler: (argv) => seen.push(argv),
        builder: (y) => y.option('field', { type: 'string' }).command({ command: 'enable <table>', handler: (argv) => seen.push(argv) }),
      }).command({ command: 'version', handler: (argv) => seen.push(argv) }).fail((msg) => failures.push(msg)).parse();
      return { seen, failures };
    };

    it('refuses an undeclared option as typed, names what the command itself takes, and runs nothing', async () => {
      for (const [args, failure] of [
        [['groups', 'list', '--group', 'x'], 'Unknown option: --group. This command takes [name], --columns.'],
        [['groups', 'list', '--group=x', '--json'], 'Unknown option: --group. This command takes [name], --columns.'],
        [['groups', 'list', '-z'], 'Unknown option: -z. This command takes [name], --columns.'],
        [['groups', 'list', '--no-group'], 'Unknown option: --no-group. This command takes [name], --columns.'],
        [['groups', '--group', 'x'], 'Unknown option: --group. This command takes list, sync, --scope, --limit.'],
        [['audit', 'x', '--group', 'x'], 'Unknown option: --group. This command takes <table>, enable, --field.'],
        [['version', '--group', 'x'], 'Unknown option: --group'],
        [['--group', 'x'], 'Unknown option: --group. This command takes groups, audit, version, --json.'],
        [['version', '-q', 'x'], 'Option -q (--query) is not supported by this command.'],
      ]) assert.deepEqual(await run(args), { seen: [], failures: [failure] }, args.join(' '));
    });

    it('accepts declared options, --yes and --no-skill-check, and keeps --yes refused where a command is strict', async () => {
      for (const args of [['groups', 'list', '--scope', 'x', '-c', 'name', '--old', 'x', '--json'], ['groups', 'list', '--yes'], ['groups', 'list', '--no-skill-check']]) {
        const { seen, failures } = await run(args);
        assert.deepEqual([seen.length, failures], [1, []], args.join(' '));
      }
      assert.deepEqual(await run(['groups', 'sync', '--yes']), { seen: [], failures: ['Unknown option: --yes'] });
    });

    it('stays off until asked for, and never fails the tolerant global parse', async () => {
      for (const setup of [cli => cli, cli => cli.strictOptions(false)]) {
        assert.equal((await run(['groups', 'list', '--group', 'x'], setup)).seen.length, 1);
      }
      const values = yargs([]).option('json', { type: 'boolean' }).strictOptions().command({ command: 'groups' }).parseGlobalOptions(['groups', '--group', 'x', '--json']);
      assert.equal(values.json, true);
    });
  });

  it('preserves repeated array options as a flat array', async () => {
    let seen;
    await yargs(['catalogitems', 'create', '--name', 'Laptop', '--variable', 'model:string:Model', '-v', 'serial:string:Serial'])
      .command({ command: 'catalogitems', builder: (y) => y.command({
        command: 'create',
        builder: (y) => y.option('name', { type: 'string' }).option('variable', { alias: 'v', type: 'array' }),
        handler: (argv) => { seen = argv; },
      }) })
      .parse();
    assert.deepEqual(seen.variable, ['model:string:Model', 'serial:string:Serial']);
    assert.deepEqual(seen.v, seen.variable);
  });

  it('coerces boolean equals values for names, aliases, and negated names', async () => {
    const seen = [];
    for (const args of [['--json=false'], ['--json=true'], ['-j=false'], ['--no-json'], ['--no-json=false'], ['--no-json=true']]) {
      await yargs(['run', ...args])
        .command({ command: 'run', builder: (y) => y.option('json', { alias: 'j', type: 'boolean' }), handler: (argv) => seen.push(argv.json) })
        .parse();
    }
    assert.deepEqual(seen, [false, true, false, false, true, false]);
  });

  it('consumes global option values while discovering a nested command path', async () => {
    const seen = [];
    await yargs(['--profile', 'dev', 'records', 'list'])
      .option('profile', { type: 'string' })
      .command({ command: 'records', builder: (y) => y.command({
        command: 'list', handler: (argv) => seen.push(argv),
      }) })
      .parse();
    assert.equal(seen[0].profile, 'dev');
    assert.deepEqual(seen[0]._, ['records', 'list']);
  });

  it('renders nested help with the complete command path', async () => {
    const output = [];
    const original = process.stdout.write;
    process.stdout.write = (text) => { output.push(text); return true; };
    try {
      await yargs(['records', 'list', '--help'])
        .command({ command: 'records', builder: (y) => y.command({ command: 'list', handler: () => {} }) })
        .parse();
    } finally {
      process.stdout.write = original;
    }
    assert.match(output.join(''), /Usage: jsn records list/);
  });

  it('rejects invalid choices and numeric values', async () => {
    const failures = [];
    let handled = false;
    await yargs(['run', '--format', 'xml', '--limit', 'nope'])
      .option('format', { type: 'string', choices: ['json'] })
      .command({ command: 'run', builder: (y) => y.option('limit', { type: 'number' }), handler: () => { handled = true; } })
      .fail((message) => failures.push(message))
      .parse();
    assert.equal(handled, false);
    assert.match(failures.join('\\n'), /Invalid value for --format|Invalid number for --limit/);
  });

  it('supports help targeting by command name', async () => {
    const output = [];
    const original = process.stdout.write;
    process.stdout.write = (text) => { output.push(text); return true; };
    try {
      await yargs(['help', 'records'])
        .command({ command: 'records', describe: 'Record commands' })
        .parse();
    } finally {
      process.stdout.write = original;
    }
    assert.match(output.join(''), /Usage: jsn records/);
    assert.match(output.join(''), /Record commands/);
  });
});

it('allows variadic default docs queries while retaining strict handling elsewhere', async () => {
  let seen;
  const cli = yargs(['docs', 'business', 'rules']).strictCommands().command({
    command: 'docs [query..]', defaultPositionals: true,
    builder: y => y.command({ command: 'search <query..>', hidden: true, handler: argv => { seen = argv.query; } }),
    handler: argv => { seen = argv.query; },
  });
  await cli.parse();
  assert.deepEqual(seen, ['business', 'rules']);
  assert.equal(cli.subcommandsOf(cli.root.children[0]).length, 0);
  const failures = [];
  await yargs(['users', 'typo']).strictCommands().command({ command: 'users', builder: y => y.command({ command: 'list', handler() {} }) })
    .fail(message => failures.push(message)).parse();
  assert.match(failures[0], /Unknown command/);
});
