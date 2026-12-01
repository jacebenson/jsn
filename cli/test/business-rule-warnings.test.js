import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { captureCommands } from './support/command-test-helpers.js';
import { rulesCmd, asyncrulesCmd } from '../src/commands/_simple.js';
import { businessRuleWarnings } from '../src/business-rule-warnings.js';
import { OutputWriter } from '../src/output.js';

const ID = 'a1b2c3d4e5f60718293a4b5c6d7e8f90';
const rule = (script, when = 'after', extra = {}) => ({ sys_id: ID, name: 'stamp', collection: 'incident', when, script, ...extra });
const UNSAVED = new RegExp(`after rule.*not saved.*jsn rules update ${ID} -f when=before`);
const iife = body => `(function executeRule(current, previous /*null when async*/) {\n  ${body}\n})(current, previous);`;

describe('after rules that set current', () => {
  for (const script of [
    "function onAfter(current, previous) { current.setValue('description', 'x'); }",
    iife("current.description = 'x';"),
    "current.description = 'x';",
    "(function (current, previous) { current.description = 'x'; }(current, previous));",
    'current.reopen_count += 1;',
    "current['description'] = 'x';",
    "current.caller_id.setDisplayValue('Abel Tuter');",
    "current.description = 'call current.update() later'; // current.update();",
    "current.description = a / b; // current.update() / 2",
    "current.description = d.replace(/current.update()/, '');",
    "current.description = 'x'; gs.info(`set on ${current.number} for ${user}`);",
    "current.description = 'x'; gs.info(`current.update() later`);",
  ]) it(`warns: ${script.replace(/\s+/g, ' ').slice(0, 60)}`, () => {
    const warnings = businessRuleWarnings(rule(script));
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], UNSAVED);
  });

  for (const script of [
    iife("current.description = 'x'; current.update();"),
    iife("if (current.priority == 1 || current.state === 2 || current.impact <= 2 || current.urgency != 3) gs.info('x');"),
    iife("var gr = new GlideRecord('task'); gr.get(current.parent); gr.description = current.description; gr.update();"),
    iife("current.description = 'x'; new Saver().save(current);"),
    iife("new Saver().save(current, previous); current.description = 'x';"),
    iife("var same = current; current.description = 'x'; same.update();"),
    '// current.description = 1;\ngs.info("current.description = 2");',
    "current.u_host = u.replace(/^https?:\\/\\//, ''); current.update();",
    'current.description = d.replace(/\'/g, ""); current.update(); gs.info(\'x\');',
    'current.description = d.split(/[/"]/)[0]; current.update(); gs.info("x");',
    'current.u_rate = a / b; current.update(); gs.info(c / d);',
    "current.reopen_count = 1; gs.info(/* a/b's */ 1); current.update(); gs.info('y');",
    "current.description = 'x'; var saved = `${current.update()}`;",
    "current.description = 'x'; gs.info(`saved ${new Saver().save(current)}`);",
    "gs.info(`current.description = ${current.description}`);",
  ]) it(`stays quiet: ${script.replace(/\s+/g, ' ').slice(58, 130)}`, () => assert.deepEqual(businessRuleWarnings(rule(script)), []));

  it('stays quiet for the other timings', () => {
    for (const when of ['before', 'async', 'display', '']) assert.deepEqual(businessRuleWarnings(rule("current.description = 'x';", when)), []);
  });
});

describe('scripts that only declare a function', () => {
  it('warns, naming the functions', () => {
    const [warning, ...rest] = businessRuleWarnings(rule('// stamp\nfunction stamp(current, previous) { if (current.active) { current.x = "}"; } }\nfunction helper() {};', 'before'));
    assert.deepEqual(rest, []);
    assert.match(warning, /only declares stamp, helper, which the platform does not call, so this rule does nothing by itself/);
    assert.match(warning, /\(function executeRule\(current, previous\) \{ \.\.\. \}\)\(current, previous\);/);
  });

  it('warns for onBefore and the like unless Execute function is on or unread', () => {
    const off = { execute_function: 'false' };
    for (const name of ['onBefore', 'onAfter', 'onAsync', 'onDisplay']) {
      const script = `function ${name}(current, previous) { gs.info('x'); }`;
      assert.match(businessRuleWarnings(rule(script, 'before', off))[0], new RegExp(`only declares ${name},`));
      for (const extra of [{ execute_function: 'true' }, { execute_function: { value: 'true', display_value: 'true' } }, {}, { execute_function: '' }]) assert.deepEqual(businessRuleWarnings(rule(script, 'before', extra)), []);
    }
  });

  it('warns for any other name even when Execute function is on', () => {
    assert.match(businessRuleWarnings(rule("function stamp(current, previous) { gs.info('x'); }", 'before', { execute_function: 'true' }))[0], /only declares stamp,/);
  });

  it('warns both ways for an after rule that only declares onAfter', () => {
    const [unsaved, uncalled, ...rest] = businessRuleWarnings(rule("function onAfter(current, previous) { current.setValue('description', 'x'); }", 'after', { execute_function: 'false' }));
    assert.deepEqual(rest, []);
    assert.match(unsaved, UNSAVED);
    assert.match(uncalled, /only declares onAfter,/);
  });

  it('stays quiet when the script calls it, wraps it, or is a global rule', () => {
    for (const script of ['function stamp() { gs.info(1); }\nstamp();', iife("gs.info('x');"), '', '   ', 'function broken() { {']) assert.deepEqual(businessRuleWarnings(rule(script, 'before')), []);
    for (const collection of ['global', '', { value: 'global', display_value: 'Global [global]' }]) assert.deepEqual(businessRuleWarnings(rule('function shared() { return 1; }', 'before', { collection })), []);
  });
});

it('reads value and display objects, and says nothing about fields it was not given', () => {
  const both = value => ({ value, display_value: value });
  assert.equal(businessRuleWarnings(rule(both("current.x = 'y';"), both('after'), { sys_id: both(ID) })).length, 1);
  for (const record of [null, undefined, {}, { sys_id: ID, when: 'after' }, { script: 'current.x = 1;' }]) assert.deepEqual(businessRuleWarnings(record), []);
});

describe('jsn rules create and update', () => {
  async function run(factory, command, record, format = 'json') {
    const handler = captureCommands(factory(fn => fn)).find(c => c.command.startsWith(command)).handler;
    const out = [], err = [], writes = [];
    const output = new OutputWriter({ format, writer: { write: text => out.push(text) }, errorWriter: { write: text => err.push(text) } });
    await handler({ identifier: ID, field: ['name=stamp'] }, {
      sdk: {
        create: async (table, data) => { writes.push(['create', table, data]); return record; },
        update: async (table, id, data) => { writes.push(['update', table, id, data]); return record; },
        get: async () => record, list: async () => [record], listStrict: async () => [record],
      },
      output, getEffectiveInstance: () => 'https://fixture.invalid', ok: (data, opts) => output.ok(data, opts),
    });
    return { out: out.join(''), err: err.join(''), writes };
  }

  it('create stores the rule and carries the warning beside it', async () => {
    const { out, writes } = await run(rulesCmd, 'create', rule("current.description = 'x';"));
    assert.deepEqual(writes, [['create', 'sys_script', { name: 'stamp' }]]);
    const envelope = JSON.parse(out);
    assert.equal(envelope.ok, true);
    assert.equal(envelope.data.sys_id, ID);
    assert.equal(envelope.meta.warnings.length, 1);
    assert.match(envelope.meta.warnings[0], UNSAVED);
  });

  it('create warns on stderr in human output', async () => {
    const { err } = await run(rulesCmd, 'create', rule("current.description = 'x';"), 'styled');
    assert.match(err, /^Warning: .*not saved/);
  });

  it('update warns on the stored rule, not only on the fields sent', async () => {
    const { out, writes } = await run(rulesCmd, 'update', rule("current.description = 'x';", 'after', { sys_scope: 'global' }));
    assert.deepEqual(writes, [['update', 'sys_script', ID, { name: 'stamp' }]]);
    assert.match(JSON.parse(out).meta.warnings[0], UNSAVED);
  });

  it('a sound rule has no meta, and other profiles are unchanged', async () => {
    for (const command of ['create', 'update']) assert.equal(Object.hasOwn(JSON.parse((await run(rulesCmd, command, rule("current.description = 'x';", 'before', { sys_scope: 'global' }))).out), 'meta'), false);
    assert.equal(Object.hasOwn(JSON.parse((await run(asyncrulesCmd, 'create', rule("current.description = 'x';"))).out), 'meta'), false);
  });
});
