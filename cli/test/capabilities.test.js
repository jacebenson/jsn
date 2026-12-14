// Tests for the capability registry (src/capabilities.js) — the single
// source of truth for command metadata. Command modules declare their
// capabilities once at the definition site; cli.js derives its middleware
// skip-lists and the mutation guard from the registry.

import { describe, it } from 'node:test';
import assert from 'node:assert';

// Importing cli.js runs buildCLI() at module scope, which runs every command
// factory — that is what populates the capability registry.
import { buildCLI, WRAPPED_HANDLER } from '../src/cli.js';
import {
  collectCapabilities,
  mutationPaths,
  noInstanceCommands,
  dailyCheckSkipCommands,
  contextHeaderSkipCommands,
  queryTable,
  isExecutionCommand,
  isReadOnlyAllowedCommand,
  validateCapabilities,
} from '../src/capabilities.js';

describe('capabilities registry', () => {
  it('collects capabilities declared by command modules', () => {
    const caps = collectCapabilities();
    // Spot-check a factory-built CRUD command
    assert.deepStrictEqual(caps.get('incidents'), {
      queryTable: 'incident',
      mutationContext: 'operational',
      mutationSubcommands: ['create', 'update', 'delete'],
      operations: { create: 'create', update: 'update', delete: 'delete' },
    });
    // A read-only factory command declares no mutations
    assert.deepStrictEqual(caps.get('sppages'), { mutationContext: 'table', table: 'sp_page', mutationSubcommands: [] });
    // `eval --sandbox` evaluates one expression and writes nothing, so the
    // command declares the flag that exempts it from capture context.
    assert.deepStrictEqual(caps.get('eval'), { transactionScopeOption: 'scope', mutationSubcommands: [''], executionSubcommands: [''], mutationContextReadOnlyFlags: ['sandbox'], operations: { '': 'update' } });
    // No-instance commands declare themselves
    assert.deepStrictEqual(caps.get('auth'), { noInstance: true, skipContextHeader: true });
    assert.deepStrictEqual(caps.get('setup'), { noInstance: true, skipContextHeader: true });
    assert.deepStrictEqual(caps.get('skill'), { noInstance: true, skipDailyChecks: true });
    assert.deepStrictEqual(caps.get('docs'), { noInstance: true, skipDailyChecks: true });
    // Built-ins
    assert.deepStrictEqual(caps.get('help'), { noInstance: true, skipDailyChecks: true });
  });

  it('resolves the table a command declares that it queries', () => {
    const caps = collectCapabilities();
    assert.strictEqual(queryTable(caps.get('flows'), { _: ['flows', 'executions'] }), 'sys_flow_context');
    assert.strictEqual(queryTable(caps.get('flows'), { _: ['flows', 'list'] }), 'sys_hub_flow');
    assert.strictEqual(queryTable(caps.get('records'), { _: ['records', 'list'], table: 'incident' }), 'incident');
    assert.strictEqual(queryTable({ queryTable: 'incident', table: 'task' }, { _: ['x'], table: 'problem' }), 'incident');
    assert.strictEqual(queryTable({ table: 'task' }, { _: ['x'], table: 'problem' }), 'task');
    assert.strictEqual(queryTable({}, { _: ['x'], table: 'problem' }), 'problem');
    assert.strictEqual(queryTable({}, { _: ['x'] }), undefined);
    // A write that takes no query names no table, so a stray --query on it is refused.
    const writes = mutationPaths().filter(p => ['actions', 'scan'].includes(p[0]));
    assert.ok(writes.length > 2);
    for (const path of writes) assert.strictEqual(queryTable(caps.get(path[0]), { _: path }), undefined, path.join(' '));
  });

  it('marks the real catalogitems create as a mutation (regression: mutations.js registered catalog create-item)', () => {
    const mutations = mutationPaths();
    assert.ok(
      mutations.some((p) => p[0] === 'catalogitems' && p[1] === 'create'),
      `expected ['catalogitems','create'] in mutation paths, got: ${JSON.stringify(mutations.filter((p) => p[0] === 'catalogitems' || p[0] === 'catalog'))}`
    );
    // And the stale hand-maintained spelling is gone
    assert.ok(!mutations.some((p) => p[0] === 'catalog' && p[1] === 'create-item'));
  });

  it('does not include the unregistered restmethods command (dead entry)', () => {
    const caps = collectCapabilities();
    assert.ok(!caps.has('restmethods'), 'restmethods must not be in the capability registry');
    const mutations = mutationPaths(caps);
    assert.ok(!mutations.some((p) => p.includes('restmethods')));
  });

  it('uipolicies resolves to a single registered command', async () => {
    const { buildCLI } = await import('../src/cli.js');
    const cli = buildCLI();
    const handlers = cli.getInternalMethods().getCommandInstance().getCommandHandlers();
    assert.ok('uipolicies' in handlers);
    const caps = collectCapabilities();
    assert.deepStrictEqual(caps.get('uipolicies'), {
      mutationContext: 'table', table: 'sys_ui_policy',
      mutationSubcommands: ['create', 'update', 'delete'],
      operations: { create: 'create', update: 'update', delete: 'delete' },
    });
  });

  it('derives noInstanceCommands with the exact legacy skip-list semantics', () => {
    const skip = noInstanceCommands();
    for (const cmd of ['help', 'version', 'setup', 'auth', 'skill', 'docs']) {
      assert.ok(skip.has(cmd), `expected ${cmd} in noInstance skip set`);
    }
    // And nothing instance-bound leaks in
    assert.ok(!skip.has('incidents'));
    assert.ok(!skip.has('records'));
  });

  it('declares customization local review, read-only capture and revert as its only mutation', () => {
    assert.deepStrictEqual(collectCapabilities().get('customizations'), { noInstance: true, skipDailyChecks: true, mutationSubcommands: ['revert'], executionSubcommands: ['revert'], operations: { revert: null } });
    assert.ok(noInstanceCommands().has('customizations'));
    assert.deepStrictEqual(mutationPaths().filter(path => path[0] === 'customizations'), [['customizations', 'revert']]);
  });

  it('derives dailyCheckSkipCommands including offline customization reports', () => {
    const skip = dailyCheckSkipCommands();
    assert.deepStrictEqual([...skip].sort(), ['app', 'customizations', 'docs', 'document', 'find', 'help', 'mcp', 'preferences', 'skill', 'subscriptions', 'update', 'upgrade', 'version']);
  });

  it('derives mutation paths for root CRUD commands', () => {
    const mutations = mutationPaths();
    const has = (path) => mutations.some((p) => p.join('') === path.join(''));
    // Factory CRUD: root
    assert.ok(has(['includes', 'create']));
    assert.ok(has(['rules', 'update']));
    // Read-only factory commands are absent
    assert.ok(!has(['sppages', 'create']));
    assert.ok(!has(['import', 'create']));
    // eval + rest
    assert.ok(has(['eval']));
    assert.ok(has(['rest']));
    // scopes / domains / updatesets specials
    assert.ok(has(['scopes', 'set']));
    assert.ok(has(['domains', 'set']));
    assert.ok(has(['updatesets', 'complete']));
    // tickets, users, groups, catalogitems
    assert.ok(has(['tickets', 'create']));
    assert.ok(has(['users', 'delete']));
    assert.ok(has(['groups', 'update']));
    // records bulk + standalone attachment uploads
    assert.ok(has(['records', 'bulk']));
    assert.ok(has(['attachments', 'upload']));
    assert.ok(has(['attachments', 'add']));
    assert.ok(!has(['records', 'attachments', 'add']));
    // atf + approvals
    assert.ok(has(['atf', 'run']));
    assert.ok(has(['atf', 'run-suite']));
    assert.ok(has(['approvals', 'approve']));
    assert.ok(has(['approvals', 'reject']));
    assert.ok(has(['approvals', 'submit']));
  });
});

it('suppresses the old instance header for auth/setup without disabling daily checks', () => {
  for (const command of ['auth', 'setup']) {
    assert.ok(contextHeaderSkipCommands().has(command));
    assert.ok(!dailyCheckSkipCommands().has(command));
  }
  assert.ok(!contextHeaderSkipCommands().has('incidents'));
});

// Architectural invariant (AGENTS.md): every executable leaf handler must go
// through wrap(handler) so mutation-context guards, impersonation checks,
// query validation, and unified JSON error envelopes cannot be bypassed.
it('routes every registered leaf command handler through wrap(handler)', () => {
  const cli = buildCLI();
  const unwrapped = [];
  let leafCount = 0;

  function walk(node, trail) {
    node.build();
    const handler = node.definition.handler;
    if (typeof handler === 'function' && node.children.length === 0) {
      leafCount++;
      if (handler[WRAPPED_HANDLER] !== true) unwrapped.push(trail.join(' '));
    }
    for (const child of node.children) walk(child, [...trail, child.name]);
  }

  for (const child of cli.root.children) walk(child, [child.name]);
  assert.ok(leafCount > 0, 'expected registered leaf command handlers');
  assert.deepStrictEqual(unwrapped, [], `unwrapped leaf command handlers bypass wrap(): ${unwrapped.join(', ')}`);
});

describe('centralized safety policies & capability validation (#1068)', () => {
  it('derives execution commands (including records find and customizations revert) from capabilities', () => {
    const execCases = [
      ['eval'],
      ['rest'],
      ['graphql'],
      ['app', 'deploy'],
      ['atf', 'run'],
      ['atf', 'run-suite'],
      ['fixscripts', 'run'],
      ['midservers', 'execute'],
      ['scan', 'run'],
      ['flows', 'test'],
      ['actions', 'test'],
      ['records', 'find'],
      ['customizations', 'revert'],
    ];
    for (const tokens of execCases) {
      assert.strictEqual(isExecutionCommand({ _: tokens }), true, `expected ${tokens.join(' ')} to be an execution command`);
    }
    assert.strictEqual(isExecutionCommand({ _: ['incidents', 'list'] }), false);
    assert.strictEqual(isExecutionCommand({ _: ['records', 'list'] }), false);
    assert.strictEqual(isExecutionCommand({ _: ['app', 'build'] }), false);
  });

  it('derives intentional read-only exceptions from capabilities', () => {
    for (const sub of ['set', 'session-set', 'session-reset']) {
      assert.strictEqual(isReadOnlyAllowedCommand({ _: ['domains', sub] }), true, `expected domains ${sub} to be read-only allowed`);
    }
    assert.strictEqual(isReadOnlyAllowedCommand({ _: ['records', 'create'] }), false);
    assert.strictEqual(isReadOnlyAllowedCommand({ _: ['domains', 'list'] }), false);
  });

  it('validates that every registered root has a valid capability declaration', () => {
    const cli = buildCLI();
    const errors = validateCapabilities(cli);
    assert.deepStrictEqual(errors, []);
    const caps = collectCapabilities();
    for (const root of ['codesearch', 'knowledge', 'snippets']) {
      assert.ok(caps.has(root), `expected explicit capability declaration for ${root}`);
    }
  });

  it('rejects unknown policy keys, wrong types, missing roots, and invalid mutation paths', () => {
    const cli = buildCLI();
    const badCaps = new Map(collectCapabilities());
    badCaps.delete('knowledge');
    badCaps.set('eval', { ...badCaps.get('eval'), bogusKey: true, noInstance: 'yes' });
    badCaps.set('incidents', { ...badCaps.get('incidents'), mutationSubcommands: ['nonexistent-verb'] });

    const errors = validateCapabilities(cli, badCaps);
    assert.ok(errors.some(e => /missing capability declaration.*knowledge/i.test(e)), `expected missing root error, got: ${errors.join('\n')}`);
    assert.ok(errors.some(e => /eval.*unknown capability key.*bogusKey/i.test(e)), `expected unknown key error, got: ${errors.join('\n')}`);
    assert.ok(errors.some(e => /eval.*noInstance.*boolean/i.test(e)), `expected type error, got: ${errors.join('\n')}`);
    assert.ok(errors.some(e => /incidents.*nonexistent-verb/i.test(e)), `expected invalid mutation path error, got: ${errors.join('\n')}`);
  });
});
