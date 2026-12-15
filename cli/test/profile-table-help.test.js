import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// These families are named for what people often mean by another table: the
// scheduler's sys_trigger queue, or the sys_email mail log. Their help says
// which table they edit and where the other one is read.
test('scheduledjobs, triggers and email help name their table and point to the one people mean', async () => {
  const execute = promisify(execFile), cli = fileURLToPath(new URL('../bin/jsn.js', import.meta.url));
  const env = { ...process.env, JSN_NO_VERSION_CHECK: '1', JSN_NO_SKILL_CHECK: '1' };
  const help = async args => (await execute(process.execPath, [cli, ...args, '--help'], { env, timeout: 15000 })).stdout;
  for (const args of [['scheduledjobs'], ['scheduledjobs', 'list']]) {
    const text = await help(args);
    assert.match(text, /sysauto_script/, args.join(' '));
    assert.match(text, /sys_trigger[\s\S]*jsn scheduledjobs why <job>[\s\S]*jsn scheduledjobs health/, args.join(' '));
  }
  for (const args of [['triggers'], ['triggers', 'list']]) {
    const text = await help(args);
    assert.match(text, /sysevent_register/, args.join(' '));
    assert.match(text, /sys_trigger[\s\S]*jsn scheduledjobs health/, args.join(' '));
    assert.match(text, /jsn records list --table sysevent .*ORDERBYDESCsys_created_on.* --columns /, args.join(' '));
  }
  for (const args of [['email'], ['email', 'list']]) {
    const text = await help(args);
    assert.match(text, /sysevent_in_email_action/, args.join(' '));
    assert.match(text, /jsn records list --table sys_email .*ORDERBYDESCsys_created_on.* --columns /, args.join(' '));
    assert.match(text, /jsn notifications/, args.join(' '));
  }
  // The commands the help points to must exist: an unknown subcommand prints its parent's help and still exits 0.
  assert.match(await help(['scheduledjobs', 'why']), /^Usage: jsn scheduledjobs why <job>/m);
  assert.match(await help(['scheduledjobs', 'health']), /^Usage: jsn scheduledjobs health/m);
});

// Generated table-family help reads as English, and its one example is built from the family's own
// columns so it runs clean. The example sits in the epilogue: jsn find ranks option help above
// descriptions, and the old option example put "incident" in 45 option helps.
// An empty home, so a developer's saved profiles cannot shape the help under test.
const helpOf = async args => {
  const home = mkdtempSync(path.join(os.tmpdir(), 'jsn-table-help-'));
  try {
    return (await promisify(execFile)(process.execPath, [fileURLToPath(new URL('../bin/jsn.js', import.meta.url)), ...args, '--help'],
      { cwd: home, env: { ...process.env, HOME: home, XDG_CONFIG_HOME: home, XDG_CACHE_HOME: home, JSN_DATA_HOME: home, JSN_NO_VERSION_CHECK: '1', JSN_NO_SKILL_CHECK: '1' }, timeout: 15000 })).stdout;
  } finally { rmSync(home, { recursive: true, force: true }); }
};
const plainListOptions = text => {
  assert.match(text, /--query, -q +Encoded query +\[string\]/);
  assert.match(text, /--columns, -c, --fields +Comma-separated columns +\[string\]/);
  assert.doesNotMatch(text, /nameLIKEincident|super_class|e\.g\./);
};

test('a ticket family names its record in the singular, and its list example uses ticket columns', async () => {
  const family = await helpOf(['incidents']), list = await helpOf(['incidents', 'list']);
  for (const line of ['List incidents ', 'Show a specific incident ', 'Create a new incident\n', 'Update an incident\n', 'Delete an incident\n']) assert.ok(family.includes(line), line);
  assert.ok(list.includes('Example: jsn incidents list --query "active=true^ORDERBYDESCsys_updated_on" --columns number,short_description --limit 5'), list);
  plainListOptions(list);
  const requests = await helpOf(['requests']);
  assert.ok(requests.includes('List requested items ') && requests.includes('Create a new requested item\n'), requests);
});

test('a factory family names its records by label, and its example uses its own columns', async () => {
  const family = await helpOf(['uipolicies']), list = await helpOf(['uipolicies', 'list']);
  assert.match(family, /^Manage UI policies$/m);
  for (const line of ['List UI policies ', 'Show a UI policy ', 'Update a UI policy\n', 'Delete a UI policy\n']) assert.ok(family.includes(line), line);
  const example = 'Example: jsn uipolicies list --query "active=true^ORDERBYDESCsys_updated_on" --columns short_description,table --limit 5';
  assert.ok(family.includes(example), family);
  assert.ok(list.includes(example), list);
  plainListOptions(list);
  // sys_user_role has no active column, so its example does not filter on one.
  assert.ok((await helpOf(['roles', 'list'])).includes('Example: jsn roles list --query "ORDERBYDESCsys_updated_on" --columns name,description --limit 5'));
});

test('list help names --out for a large list, for records and the table shortcuts', async () => {
  const execute = promisify(execFile), cli = fileURLToPath(new URL('../bin/jsn.js', import.meta.url));
  const env = { ...process.env, JSN_NO_VERSION_CHECK: '1', JSN_NO_SKILL_CHECK: '1' };
  const help = async args => (await execute(process.execPath, [cli, ...args, '--help'], { env, timeout: 15000 })).stdout;
  for (const args of [['records', 'list'], ['incidents', 'list'], ['roles', 'list']]) {
    assert.match(await help(args), /For a large list, --out rows\.json saves it and prints a summary and a sample\./, args.join(' '));
  }
});
