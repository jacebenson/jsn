import { test } from 'node:test';
import assert from 'node:assert/strict';
import { recordsCmd } from '../src/commands/records.js';

const ROW = '072d16e4c3cd9b5068353eec05013105';
const GROUP = 'a'.repeat(32);
const USER = 'b'.repeat(32);
const ROLE = 'c'.repeat(32);
const ref = (value) => ({ link: `https://example.service-now.com/api/now/table/x/${value}`, value });

function fixture(rows, { failRead = false } = {}) {
  const commands = [];
  const builder = { command(c) { commands.push(c); return this; } };
  recordsCmd(fn => fn).builder(builder);
  const handler = commands.find(c => c.command === 'delete [record]').handler;
  const reads = [];
  const deletes = [];
  const app = {
    config: {},
    sdk: {
      list: async (table, params) => {
        reads.push({ table, ...Object.fromEntries(params) });
        if (failRead) throw Object.assign(new Error('API error (status 403): ACL'), { status: 403 });
        return rows;
      },
      delete: async (table, id) => { deletes.push({ table, id }); },
    },
    ok() {},
  };
  return { reads, deletes, run: (args) => handler({ _: ['records', 'delete'], 'sys-id': ROW, force: false, ...args }, app) };
}

async function refusal(f, args) {
  const previous = process.env.JSN_NO_PROMPTS;
  process.env.JSN_NO_PROMPTS = '1';
  try {
    let caught;
    await assert.rejects(f.run(args), (error) => { caught = error; return error.code === 'confirmation_required'; });
    return caught;
  } finally {
    if (previous === undefined) delete process.env.JSN_NO_PROMPTS; else process.env.JSN_NO_PROMPTS = previous;
  }
}

test('records delete on a group membership refuses, names groupmembers remove for that row, and deletes nothing; with --force it deletes that row', async () => {
  const f = fixture([{ sys_id: ROW, group: ref(GROUP), user: ref(USER) }]);
  const error = await refusal(f, { table: 'sys_user_grmember', profile: 'dev' });
  assert.equal(error.message, `Delete record from sys_user_grmember (${ROW}) — confirmation required. Pass --yes only after your user approves this operation.`);
  assert.equal(error.hint, 'sys_user_grmember rows have their own command, which previews before it writes:\n'
    + `  jsn groupmembers remove --group ${GROUP} --user ${USER} --profile dev\n`
    + 'Show your user its preview, then run the --yes command it prints once they approve.\n'
    + 'This is a destructive action. Ask your user to approve this exact command, then re-run:\n'
    + `  jsn records delete --profile dev --yes`);
  assert.deepEqual(f.reads, [{ table: 'sys_user_grmember', sysparm_query: `sys_id=${ROW}`, sysparm_limit: '2',
    sysparm_display_value: 'false', sysparm_fields: 'sys_id,group,user' }]);
  assert.deepEqual(f.deletes, []);

  const forced = fixture([{ sys_id: ROW, group: ref(GROUP), user: ref(USER) }]);
  await forced.run({ table: 'sys_user_grmember', force: true });
  assert.deepEqual(forced.deletes, [{ table: 'sys_user_grmember', id: ROW }]);
});

test('records delete on a direct user role names userroles remove; an inherited row gets no pointer', async () => {
  const direct = fixture([{ sys_id: ROW, role: ref(ROLE), user: ref(USER), inherited: 'false' }]);
  const error = await refusal(direct, { table: 'sys_user_has_role' });
  assert.match(error.hint, new RegExp(`^sys_user_has_role rows have their own command, which previews before it writes:\n  jsn userroles remove --role ${ROLE} --user ${USER}\n`));
  assert.equal(direct.reads[0].sysparm_fields, 'sys_id,role,user,inherited');
  assert.deepEqual(direct.deletes, []);

  // userroles remove deletes only inherited=false rows, so it cannot delete this one.
  const inherited = fixture([{ sys_id: ROW, role: ref(ROLE), user: ref(USER), inherited: 'true' }]);
  const plain = await refusal(inherited, { table: 'sys_user_has_role' });
  assert.match(plain.hint, /^This is a destructive action\./);
  assert.deepEqual(inherited.deletes, []);
});

test('records delete keeps the plain refusal on a table no command owns (no read), a blank reference, and a row it cannot read, and --force on a group membership still deletes that row', async () => {
  const other = fixture([{ sys_id: ROW }]);
  const error = await refusal(other, { table: 'incident' });
  assert.equal(error.hint, 'This is a destructive action. Ask your user to approve this exact command, then re-run:\n  jsn records delete --yes');
  assert.deepEqual(other.reads, []);
  assert.deepEqual(other.deletes, []);

  // A blank reference (a field ACL, an orphan row) cannot build the command.
  const blank = fixture([{ sys_id: ROW, group: '', user: ref(USER) }]);
  assert.match((await refusal(blank, { table: 'sys_user_grmember' })).hint, /^This is a destructive action\./);
  assert.deepEqual(blank.deletes, []);

  const denied = fixture([], { failRead: true });
  const plain = await refusal(denied, { table: 'sys_user_grmember' });
  assert.match(plain.hint, /^This is a destructive action\./);
  assert.deepEqual(denied.deletes, []);
  // --force on a group membership still deletes that row.
  const forced = fixture([{ sys_id: ROW, group: ref(GROUP), user: ref(USER) }]);
  await forced.run({ table: 'sys_user_grmember', force: true });
  assert.deepEqual(forced.deletes, [{ table: 'sys_user_grmember', id: ROW }]);
});
