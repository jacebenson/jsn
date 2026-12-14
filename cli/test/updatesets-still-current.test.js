import { it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { updateSetsCmd } from '../src/commands/updatesets.js';

const SET = 'a'.repeat(32);
const OTHER = 'b'.repeat(32);
const XML = '<?xml version="1.0" encoding="UTF-8"?><unload unload_date="2026-12-11 00:00:00"></unload>';

// movesTo: the set the picker shows once the selected set is complete (dev485581 shows Global's Default, 11 Dec 2026).
function fixture({ current = SET, state = 'in progress', pickerFails = false, movesTo = null } = {}) {
  const calls = [];
  let output, description = '';
  const row = () => ({ sys_id: { value: SET, display_value: SET }, name: { value: 'Feature', display_value: 'Feature' }, application: { value: 'global', display_value: 'Global' },
    state: { value: state, display_value: state }, description: { value: description, display_value: description }, is_default: { value: 'false', display_value: 'false' } });
  const app = {
    config: {},
    requireInstance() {},
    sdk: {
      baseURL: 'https://example.invalid',
      async list(table, params) {
        calls.push({ table, query: params.get('sysparm_query') });
        if (table === 'sys_update_set' && params.get('sysparm_query') === `sys_id=${OTHER}`) return [{ sys_id: OTHER, name: { value: 'Default', display_value: 'Default' } }];
        return table === 'sys_update_set' ? [row()] : [];
      },
      async request(endpoint, options = {}) {
        calls.push({ picker: new URL(endpoint).pathname.split('/').at(-1), method: options.method });
        if (pickerFails) throw new Error('picker unavailable');
        return { result: { current: { sysId: current, name: 'Feature [Global]' } } };
      },
      async update(table, id, data) { calls.push({ update: table, id, data }); ({ state = state, description = description } = data); if (movesTo && state === 'complete' && current === id) current = movesTo; return { sys_id: id, ...data }; },
      async exportUpdateSet(id) { calls.push({ export: id }); return XML; },
    },
    ok(data, options) { output = { data, ...options }; },
  };
  const commands = [];
  const cli = { epilogue() { return cli; }, command(value) { commands.push(value); return cli; } };
  updateSetsCmd(fn => fn).builder(cli);
  const run = (name, argv) => commands.find(value => value.command === name).handler(argv, app);
  return { calls, run, output: () => output };
}

const complete = f => f.run('complete [name]', { name: 'Feature', notes: 'Adds the form', json: true });

it('complete says when the completed set is still the current selection', async () => {
  const f = fixture({ current: SET });
  await complete(f);
  assert.equal(f.output().data.state, 'complete');
  assert.equal(f.output().data.note, '"Feature" is complete but still your current update set, and changes made now are not tracked in it. Select the set to work in next, or put back the set that was current before with the switch_back command create or set reported: jsn updatesets set <previous_update_set.sys_id>.');
  assert.ok(f.output().summary.endsWith(f.output().data.note));
  // The checks before and after the write only read.
  assert.deepEqual(f.calls.filter(call => call.picker), [{ picker: 'updateset', method: 'GET' }, { picker: 'updateset', method: 'GET' }]);
});

it('complete says where the selection went when completing the current set moved it', async () => {
  const f = fixture({ current: SET, movesTo: OTHER });
  await complete(f);
  assert.equal(f.output().data.note, 'Completing "Feature" moved your current update set to "Default", so changes made now are captured there. Next, put back the set that was current before with the switch_back command create or set reported: jsn updatesets set <previous_update_set.sys_id>.');
  assert.equal(f.calls.some(call => call.method === 'PUT'), false);
});

it('complete adds no note when another set is current or the selection cannot be read', async () => {
  for (const options of [{ current: OTHER }, { pickerFails: true }]) {
    const f = fixture(options);
    await complete(f);
    assert.equal(f.output().data.state, 'complete');
    assert.equal(Object.hasOwn(f.output().data, 'note'), false);
    assert.equal(f.output().summary, 'Update set marked complete: Feature');
  }
});

it('export says when the set is still In progress and still current', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsn-us-export-'));
  try {
    const f = fixture({ current: SET, state: 'in progress' });
    await f.run('export <name>', { name: 'Feature', out: path.join(dir, 'feature.xml') });
    assert.equal(fs.readFileSync(path.join(dir, 'feature.xml'), 'utf8'), XML);
    assert.equal(f.output().data.note, '"Feature" is still In progress, so it is not ready to transfer: ServiceNow marks a set Complete before it goes to another instance, and changes captured after this export are not in this file. '
      + 'If this file is going to another instance, complete the set now: jsn updatesets complete "Feature" --notes "<what it delivers>". '
      + '"Feature" is also still your current update set, so what you change next is captured in it. When the work is done, put back the set that was current before with the switch_back command create or set reported: jsn updatesets set <previous_update_set.sys_id>.');
    assert.ok(f.output().summary.endsWith(f.output().data.note));
    // The data says the set is not complete and names the command that completes it.
    assert.equal(f.output().data.state, 'in progress');
    assert.equal(f.output().data.complete_command, 'jsn updatesets complete "Feature" --notes "<what it delivers>"');
    assert.deepEqual(f.output().breadcrumbs, [{ action: 'complete', cmd: 'jsn updatesets complete "Feature" --notes "<what it delivers>"', description: 'Mark the set Complete before it goes to another instance' }]);
    assert.equal(f.calls.some(call => call.update || call.method === 'PUT'), false);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

it('export of a complete set that is still selected says changes are no longer tracked in it', async () => {
  const f = fixture({ current: SET, state: 'complete' });
  await f.run('export <name>', { name: 'Feature', json: true });
  assert.equal(f.output().data.note, '"Feature" is complete but still your current update set, and changes made now are not tracked in it. Select the set to work in next, or put back the set that was current before with the switch_back command create or set reported: jsn updatesets set <previous_update_set.sys_id>.');
});

it('export adds no note for a complete set that is not current', async () => {
  const f = fixture({ current: OTHER, state: 'complete' });
  await f.run('export <name>', { name: 'Feature', json: true });
  assert.equal(f.output().data.xml, XML);
  assert.equal(Object.hasOwn(f.output().data, 'note'), false);
  assert.equal(f.output().data.state, 'complete');
  assert.equal(Object.hasOwn(f.output().data, 'complete_command'), false);
});

it('export to stdout keeps the XML clean and puts the note on stderr', async () => {
  const f = fixture({ current: OTHER, state: 'in progress' });
  const out = [], err = [];
  const [stdout, stderr] = [process.stdout.write, process.stderr.write];
  process.stdout.write = chunk => { out.push(String(chunk)); return true; };
  process.stderr.write = chunk => { err.push(String(chunk)); return true; };
  try { await f.run('export <name>', { name: 'Feature', stdout: true }); }
  finally { process.stdout.write = stdout; process.stderr.write = stderr; }
  assert.equal(out.join(''), `${XML}\n`);
  assert.match(err.join(''), /^"Feature" is still In progress, so it is not ready to transfer: .* complete the set now: jsn updatesets complete "Feature" --notes "<what it delivers>"\.\n$/);
  assert.doesNotMatch(err.join(''), /current update set/);
});
