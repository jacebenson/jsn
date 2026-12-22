import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import { createYamlWorkflowMock } from './helpers/yaml-workflow-mock.js';

const id = character => character.repeat(32), PATTERN = id('a'), OTHER = id('b'), SET = id('c'), LOG = id('d'), ALONE = id('e'), HIDDEN = id('f');
const NDL = `pattern {\n  name = "Linux a/b:c"\n${'  step { name = "Read hostname" cmd = "echo \\"{ é }\\"" }\r\n'.repeat(700)}}\n`;
const profile = { instance_url: 'https://fixture.invalid', auth_method: 'basic', username: 'fixture.user', skip_confirmations: true };
const NOTE = 'Add --expect-scope and --expect-update-set to each write-back command, unless your project config names them.';
const script = 'var rtrn = {};\nrtrn = { status: "success" };\n';

test('discovery patterns pull writes the NDL and every linked script to files whose write-back commands work, and never replaces one unasked', async t => {
  const patterns = [{ sys_id: PATTERN, name: 'Linux a/b:c', ndl: NDL, sys_scope: 'global' }, { sys_id: ALONE, name: 'Fixture alone', ndl: '' }, { sys_id: HIDDEN, name: 'Fixture hidden' }];
  // The link is a list, so a script shared with another pattern is found only by looking inside it.
  const scripts = [{ sys_id: SET, name: 'set/host', pattern: `${OTHER},${PATTERN}`, script }, { sys_id: LOG, name: 'SET:HOST', pattern: PATTERN, script: `${script}// second` }, { sys_id: OTHER, name: 'Unrelated', pattern: OTHER, script: 'no' }];
  let linkedRows;
  const mock = await createYamlWorkflowMock(t, { profiles: { writer: { ...profile, read_only: false }, reader: { ...profile, read_only: true } }, tables: { sa_pattern: patterns, sa_pattern_prepost_script: scripts,
    // Both tables extend Application File, so the write guard asks which scope and update set the write is meant for.
    sys_db_object: [{ sys_id: id('1'), name: 'sys_metadata', super_class: '' }, ...['sa_pattern', 'sa_pattern_prepost_script'].map((name, index) => ({ sys_id: id(String(index + 2)), name, super_class: id('1') }))] },
    route: ({ pathname, query }) => {
      const linked = pathname.endsWith('/sa_pattern_prepost_script') && query.match(/^patternLIKE([a-f0-9]{32})/);
      return linked ? { body: JSON.stringify({ result: linkedRows ?? scripts.filter(row => row.pattern.includes(linked[1])) }) } : undefined;
    } });
  const dir = path.join(mock.directory, 'patterns'), pull = (...args) => mock.run(['discovery', 'patterns', 'pull', ...args, '--dir', dir], { profile: 'reader' });
  const reply = await pull('Linux a/b:c');
  assert.equal(reply.exit, 0, reply.stdout);
  const expected = [['Linux a_b_c.ndl', NDL, 'sa_pattern', 'ndl', PATTERN], ['Linux a_b_c.set_host.prepost.js', script, 'sa_pattern_prepost_script', 'script', SET, { pattern_count: 2 }],
    ['Linux a_b_c.SET_HOST.prepost (2).js', `${script}// second`, 'sa_pattern_prepost_script', 'script', LOG, { pattern_count: 1 }]];
  assert.deepEqual(reply.data, { pattern: { sys_id: PATTERN, name: 'Linux a/b:c' }, files: expected.map(([name, text, table, field, sysId, shared]) => ({ path: path.join(dir, name), bytes: Buffer.byteLength(text), table, field, ...shared,
    write_back: `jsn records update --table ${table} --sys-id ${sysId} -f '${field}=@${path.join(dir, name)}' --strict --profile reader` })),
    write_back_note: NOTE,
    warnings: ['Profile "reader" is read-only and refuses the write-back commands. Run them with a --profile that can write to the same instance.'] });
  assert.deepEqual(fs.readdirSync(dir).sort(), expected.map(([name]) => name).sort());
  for (const [name, text] of expected) assert.equal(fs.readFileSync(path.join(dir, name), 'utf8'), text);
  assert.doesNotMatch(reply.stdout, /step \{|rtrn/);

  // The command a pull on a writable profile prints writes back the file, whole.
  const edited = path.join(dir, expected[0][0]), { data: writable } = await mock.run(['discovery', 'patterns', 'pull', PATTERN, '--dir', dir, '--overwrite'], { profile: 'writer' });
  assert.equal(writable.warnings, undefined);
  fs.writeFileSync(edited, `${NDL}// edited\n`);
  const words = writable.files[0].write_back.match(/'[^']*'|"[^"]*"|\S+/g).map(word => word.replace(/^(['"])(.*)\1$/, '$2'));
  assert.deepEqual([words[0], ...words.slice(-2)], ['jsn', '--profile', 'writer']);
  const bare = await mock.run(words.slice(1, -2), { profile: 'writer' });
  assert.deepEqual([bare.exit, bare.envelope.code, mock.writes().length], [2, 'usage_error', 0], bare.stdout);
  assert.equal(writable.write_back_note, NOTE);
  const written = await mock.run([...words.slice(1, -2), '--expect-scope', 'global', '--expect-update-set', 'Fixture Set'], { profile: 'writer' });
  assert.equal(written.exit, 0, written.stdout);
  assert.deepEqual(mock.writes().map(({ json }) => json().ndl === `${NDL}// edited\n`), [true]);

  fs.writeFileSync(edited, 'not saved to the instance yet');
  const again = await pull(PATTERN);
  assert.deepEqual([again.exit, again.envelope.code], [2, 'usage_error']);
  assert.match(again.envelope.error, /3 file\(s\) already there.*Nothing was written/);
  assert.equal(fs.readFileSync(edited, 'utf8'), 'not saved to the instance yet');
  assert.equal((await pull(PATTERN, '--overwrite')).exit, 0);
  assert.equal(fs.readFileSync(edited, 'utf8'), `${NDL}// edited\n`);

  assert.deepEqual((await pull('Fixture alone')).data.files.map(file => [path.basename(file.path), file.bytes]), [['Fixture alone.ndl', 0]]);
  // A body the instance withholds is an error, never an empty file to write back over the real one.
  const hidden = await pull('Fixture hidden');
  assert.deepEqual([hidden.exit, hidden.envelope.code, fs.readdirSync(dir).length], [1, 'field_not_returned', 4]);
  assert.equal((await pull('No such pattern')).envelope.code, 'not_found');
  // A script of another pattern, or more scripts than are read, writes nothing.
  for (const [rows, code] of [[[scripts[2]], 'api_error'], [Array.from({ length: 51 }, () => ({ ...scripts[0], pattern: ALONE })), 'too_many_scripts']]) {
    linkedRows = rows;
    const refused = await pull('Fixture alone', '--overwrite');
    assert.deepEqual([refused.exit, refused.envelope.code, fs.readdirSync(dir).length], [1, code, 4], refused.stdout);
  }
  // A folder that cannot be one is refused before the first request.
  const asked = mock.requests.length;
  for (const [folder, message] of [['', /needs a folder/], [edited, /is a file, not a folder/]]) {
    const refused = await mock.run(['discovery', 'patterns', 'pull', PATTERN, '--dir', folder], { profile: 'reader' });
    assert.deepEqual([refused.exit, refused.envelope.code, message.test(refused.envelope.error)], [2, 'usage_error', true], refused.stdout);
  }
  assert.deepEqual([mock.requests.length, mock.writes().length], [asked, 1]);
});
