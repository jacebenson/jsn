import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildCLI } from '../src/cli.js';
import { discoverCommands, rankedDiscoveries } from '../src/commands/discover.js';
import { buildDevCmd } from '../src/commands/_generic.js';
import { buildRecordProfile } from '../src/record-profiles.js';

// A developer's saved profiles change what discovery answers, so this file runs against an
// empty config home: loadConfig() reads $XDG_CONFIG_HOME or ~/.config/servicenow/config.json.
// The spawned CLIs inherit it, and so does the in-process registry, which reads it at call time.
const configHome = mkdtempSync(path.join(os.tmpdir(), 'jsn-discovery-'));
const priorHome = { HOME: process.env.HOME, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME, XDG_CACHE_HOME: process.env.XDG_CACHE_HOME };
Object.assign(process.env, { HOME: configHome, XDG_CONFIG_HOME: configHome, XDG_CACHE_HOME: configHome });
process.on('exit', () => {
  for (const [name, value] of Object.entries(priorHome)) {
    if (value === undefined) delete process.env[name]; else process.env[name] = value;
  }
  rmSync(configHome, { recursive: true, force: true });
});

const env = { ...process.env, JSN_NO_VERSION_CHECK: '1', JSN_NO_SKILL_CHECK: '1', JSN_NO_PROMPTS: '1' };
function run(...args) {
  const result = spawnSync(process.execPath, ['bin/jsn.js', ...args], { encoding: 'utf8', env });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  return result.stdout;
}

test('new and replaced registrations automatically change intent discovery', () => {
  const cli = buildCLI();
  const wrap = fn => fn;
  cli.command(buildDevCmd('newwidgets', 'x_example_widget', ['widgetalias'], ['name', 'active'], wrap));
  let matches = discoverCommands(cli.commandRegistry(), { query: 'widgetalias' });
  assert.equal(matches.length, 1);
  assert.equal(matches[0].discovery.table, 'x_example_widget');
  assert.deepEqual(matches[0].discovery.defaultColumns, ['name', 'active']);
  assert.equal(matches[0].actions.find(action => action.name === 'show').help, 'jsn newwidgets show --help');
  cli.command({ command: 'newwidgets', describe: 'Replacement description' });
  assert.equal(discoverCommands(cli.commandRegistry(), { query: 'widgetalias' })[0].description, 'Replacement description');
  matches = discoverCommands(cli.commandRegistry(), { query: 'replacement description' });
  assert.equal(matches[0].discovery, null);
});

test('live discovery searches action descriptions including enriched request views', () => {
  const commands = discoverCommands(buildCLI().commandRegistry(), { query: 'attachments catalog variables' });
  assert.ok(commands.some(command => command.name === 'requests'));
  assert.ok(commands.find(command => command.name === 'requests').actions.some(action => action.help === 'jsn requests show --help'));
});

test('CLI discovery supports JSON, extraction, text, exact table filtering and custom table fallback', () => {
  const envelope = JSON.parse(run('which', '--table', 'incident', '--json'));
  assert.deepEqual(envelope.data.commands.map(command => command.name), ['incidents']);
  assert.equal(JSON.parse(run('which', '--table', 'incident', '--json', '--get', 'data.commands[0].help')), 'jsn incidents --help');
  assert.equal(JSON.parse(run('find', '--table', 'incident', '--json', '--get', 'data.commands[0].help')), 'jsn incidents --help');
  assert.equal(JSON.parse(run('command', '--table', 'incident', '--json', '--get', 'data.commands[0].help')), 'jsn incidents --help');
  assert.match(run('which', '--table', 'incident', '--markdown'), /Configured list columns/);
  assert.match(run('which', '--table', 'x_unknown', '--markdown'), /jsn records list --help/);
  assert.match(run('which', '--help'), /Cross-table tasks: jsn records list --table task/);
  assert.match(run('which', '--help'), /jsn rest --help/);
});

test('--table alone also finds the families that declare that table', () => {
  const registry = buildCLI().commandRegistry({ details: true });
  const families = table => rankedDiscoveries(registry, { table, limit: 99 }).map(result => result.invocation);
  assert.deepEqual(families('sys_user'), ['jsn users --help']);
  assert.deepEqual(families('sysevent_email_action'), ['jsn notifications --help']);
  // A family that picks its table by subcommand answers for each of them.
  assert.deepEqual(families('sys_hub_flow'), ['jsn flows --help']);
  assert.deepEqual(families('sys_flow_context'), ['jsn flows --help']);
  assert.deepEqual(families('sys_audit_delete'), ['jsn records --help']);
  assert.deepEqual(families('incident'), ['jsn incidents --help']);
  assert.deepEqual(families('sys_hub_action_type_definition'), ['jsn actions --help']);
  assert.deepEqual(families('x_unknown'), []);
  assert.equal(rankedDiscoveries(registry, { query: '!!!', table: 'sys_user' })[0].invocation, 'jsn users --help');
  // Search words keep to configured actions, so "delete" never reaches flows delete through a flow context.
  for (const [query, table] of [['list', 'sys_user'], ['delete', 'sys_flow_context']]) assert.deepEqual(rankedDiscoveries(registry, { query, table }), []);
  assert.equal(rankedDiscoveries(registry, { query: 'list', table: 'incident' })[0].args[0], 'incidents');
  assert.equal(JSON.parse(run('which', '--table', 'sys_user', '--json', '--get', 'data.results[0].help')), 'jsn users --help');
  // data.commands keeps its legacy matching: configured tables only.
  assert.deepEqual(discoverCommands(registry, { table: 'sys_user' }), []);
});

test('root help avoids the inaccurate universal picker/query claim and explains discovery', () => {
  const help = run('--all-commands', '--help');
  assert.match(help, /jsn which --table incident/);
  assert.match(help, /Some list commands offer a picker/);
  assert.match(help, /search fields vary by command/);
  assert.doesNotMatch(help, /--query is available on every list command/);
});


test('discovery follows changed profile output and essential relationships without another command map', () => {
  const cli = buildCLI();
  const definition = { name: 'profilefixture', table: 'x_profile_fixture', aliases: [], columns: ['name'],
    output: { references: 'raw', listProjection: 'full' },
    relationships: { essential: [{ name: 'actions', table: 'x_fixture_action', foreignKey: 'parent' }] } };
  cli.command(buildRecordProfile(definition, fn => fn));
  let matches = discoverCommands(cli.commandRegistry(), { query: 'x_fixture_action' });
  assert.equal(matches.length, 1);
  assert.ok(matches[0].discovery.benefits.includes('Reference output: raw; list projection: full'));
  assert.ok(matches[0].discovery.benefits.some(value => value.includes('--no-essential')));
  assert.ok(matches[0].actions.some(action => action.help === 'jsn profilefixture show --help'));
  cli.command(buildRecordProfile({ ...definition, output: { references: 'both' },
    relationships: { essential: [{ name: 'details', table: 'x_fixture_detail', foreignKey: 'owner' }] } }, fn => fn));
  assert.equal(discoverCommands(cli.commandRegistry(), { query: 'x_fixture_action' }).length, 0);
  matches = discoverCommands(cli.commandRegistry(), { query: 'x_fixture_detail' });
  assert.equal(matches.length, 1);
  assert.ok(matches[0].discovery.benefits.includes('Reference output: both; list projection: display'));
});

test('CLI shows the configured essential UI policy action benefit', () => {
  const result = JSON.parse(run('which', '--table', 'sys_ui_policy', '--json'));
  assert.ok(result.data.commands[0].discovery.benefits.some(value => value.includes('sys_ui_policy_action')));
  assert.match(run('which', '--table', 'sys_ui_policy', '--markdown'), /--no-essential/);
});


test('bundled skill delegates command choice to help rather than preferring specialized commands', () => {
  const skill = readFileSync(new URL('../skills/servicenow/SKILL.md', import.meta.url), 'utf8');
  assert.match(skill, /jsn which/);
  assert.match(skill, /jsn <command> --help/);
  assert.doesNotMatch(skill, /prefer[^.\n]*(?:specialized|table-specific)[^.\n]*(?:records|REST)/i);
  assert.doesNotMatch(skill, /(?:records|REST)[^.\n]*(?:inferior|last resort)/i);
});
