import process from 'node:process';
import { deferredFamilyDefinition } from '../command-families.js';
import { buildRerunCommand } from '../helpers.js';
import { assertMutationRecordScope } from '../intended-context.js';
import { CLEANUP_TABLE, formatPreview, formatRule, formatRules, formatUpdate, listRules, planUpdate, previewRule, showRule, writeUpdate } from '../cleanup.js';

const RULE = 'Rule sys_id, name, or a table that has one rule';
const runNote = data => data.will_run === false ? '; it will not run' : data.will_run === null ? '; whether it runs is unknown' : '';

export function cleanupCmd(wrap) {
  const respond = (app, data, format, options) => {
    Object.defineProperty(data, '_formatted', { value: format(data), enumerable: false });
    app.ok(data, options);
  };
  return {
    ...deferredFamilyDefinition('cleanup'),
    builder: y => y.strict().command({ command: 'list', describe: 'List table cleanup rules with their age in plain units, conditions and whether each will run (read-only)',
      discoveryTasks: [{ phrases: ['table cleaner', 'table cleanup rules', 'auto flush', 'data retention', 'retention policy', 'why are old records deleted'], args: [], description: 'List the rules that delete old records' }],
      builder: sub => sub.option('table', { type: 'string', describe: 'Only rules that reach this table, on it or on a table it extends' })
        .option('active', { type: 'boolean', describe: 'Only active rules (--no-active: only inactive)' })
        .option('limit', { type: 'number', default: 50, describe: 'Page size (1-200)' })
        .option('offset', { type: 'number', default: 0, describe: 'Nonnegative page offset' }),
      handler: wrap(async (argv, app) => {
        app.requireInstance();
        const data = await listRules(app.sdk, { table: argv.table, active: argv.active, limit: argv.limit, offset: argv.offset });
        const idle = data.rules.filter(rule => rule.will_run === false).length;
        respond(app, data, formatRules, { summary: `${data.count} readable cleanup rule(s)${idle ? `, ${idle} that will not run` : ''}${data.pagination.has_more ? ', more available' : ''}` });
      }),
    }).command({ command: 'show <rule>', describe: 'Show one cleanup rule: age, conditions, what else it deletes, and whether it will run (read-only)',
      builder: sub => sub.positional('rule', { type: 'string', describe: RULE })
        .epilogue('A rule does not run while it is inactive, has a match field but no age, or its table\'s data management policy (sys_dm_policy) is off. The last run comes from the cleaner\'s log (sys_dm_run). With Cascade delete on, a record that refers to a deleted one is deleted too only where that reference field\'s own delete rule says so.'),
      handler: wrap(async (argv, app) => {
        app.requireInstance();
        const data = await showRule(app.sdk, argv.rule);
        respond(app, data, formatRule, { summary: `${data.name || data.table}: ${data.conditions_only ? 'no age, conditions alone' : `${data.missing_age ? 'no age' : `${data.age?.text ?? 'unreadable age'} after ${data.match_field}`}`}${runNote(data)}`,
          breadcrumbs: [{ action: 'preview', cmd: `jsn cleanup preview ${data.sys_id}`, description: 'Count the records it matches now' }] });
      }),
    }).command({ command: 'preview <rule>', describe: 'Count the records a cleanup rule matches now, by class, with the oldest as examples (read-only)',
      builder: sub => sub.positional('rule', { type: 'string', describe: RULE })
        .option('limit', { type: 'number', default: 5, describe: 'Examples to show (1-50)' })
        .epilogue('Runs the rule\'s conditions and age as a query, on the instance\'s clock, whether or not the rule is on. It deletes nothing and does not start the cleaner.'),
      handler: wrap(async (argv, app) => {
        app.requireInstance();
        const data = await previewRule(app, argv.rule, { limit: argv.limit, refresh: argv['refresh-metadata'] });
        respond(app, data, formatPreview, { summary: `${data.count} ${data.rule.table} record(s) match now${runNote(data)}` });
      }),
    }).command({ command: 'update <rule>', describe: 'Change a cleanup rule\'s age, match field or conditions; preview by default',
      discoveryTasks: [{ phrases: ['change retention', 'change cleanup age', 'set table cleaner age', 'keep records longer'], args: ['<rule>', '--age', '90d', '--dry-run'], description: 'Preview a change to what the cleaner deletes; --yes in place of --dry-run writes it' }],
      builder: sub => sub.positional('rule', { type: 'string', describe: RULE })
        .option('age', { type: 'string', describe: 'Age with its unit: 90d, 12h, 30m or 45s' })
        .option('match-field', { type: 'string', describe: 'Date/Time field the age counts from, e.g. sys_created_on' })
        .option('conditions', { type: 'string', describe: 'Encoded query a record must match; \'\' removes the conditions' })
        .option('limit', { type: 'number', default: 5, describe: 'Examples to show (1-50)' })
        .option('yes', { type: 'boolean', default: false, describe: 'Write the change; without it, preview only' })
        .option('dry-run', { type: 'boolean', default: false, describe: 'Preview only, even with --yes; works on a read-only profile' })
        .epilogue([
          'Without --yes, shows each old and new value and how many records match now and with the change, and writes nothing. With --yes, writes only the fields that differ, reads the rule back, and exits 1 when a value did not hold.',
          'Conditions replace the old ones in full. Every field and operator in them is checked first, because the platform ignores a condition it cannot read and deletes by the rest.',
          'It does not create or delete a rule, or change whether it is active. Cleanup rules are captured in update sets, so run it with --expect-scope and --expect-update-set. Only --dry-run needs neither: it previews and leaves the selected update set alone.',
        ].join('\n')),
      handler: wrap(async (argv, app) => {
        app.requireInstance();
        const { payload, proposed, ...plan } = await planUpdate(app, argv.rule, { age: argv.age, matchField: argv.matchField, conditions: argv.conditions, limit: argv.limit, refresh: argv['refresh-metadata'] });
        const data = { ...plan, match_field: proposed.match_field, dry_run: !argv.yes || argv.dryRun === true, writes_performed: false };
        const name = data.rule.name || data.rule.table;
        if (!data.changes.length) return respond(app, data, formatUpdate, { summary: `${name} already has these values; nothing was written${runNote(data)}` });
        if (data.dry_run) {
          const flags = [['--age', argv.age], ['--match-field', argv.matchField], ['--conditions', argv.conditions], ['--expect-scope', argv.expectScope], ['--expect-update-set', argv.expectUpdateSet], ['--expect-domain', argv.expectDomain]];
          data.rerun = buildRerunCommand(argv, { rerun: ['cleanup', 'update', data.rule.sys_id, ...flags.filter(([, value]) => value !== undefined).flat(), '--yes'] });
          if (argv.expectScope === undefined || argv.expectUpdateSet === undefined) data.rerun_note = 'Add --expect-scope and --expect-update-set to the write, unless your project config names them.';
          return respond(app, data, formatUpdate, { summary: `Dry run: ${name} would match ${data.effect.after.count} record(s) now, against ${data.effect.now.count ?? (data.rule.missing_age ? 'none, as it does not run,' : 'an unknown number')} today; nothing was written${runNote(data)}`,
            breadcrumbs: [{ action: 'update', cmd: data.rerun, description: `Write this change after your user approves it${data.rerun_note ? `. ${data.rerun_note}` : ''}` }] });
        }
        await assertMutationRecordScope(app, CLEANUP_TABLE, data.rule.sys_id);
        Object.assign(data, await writeUpdate(app.sdk, { rule: data.rule, payload, policy: data.policy }), { writes_performed: true });
        respond(app, data, formatUpdate, { summary: data.verified ? `Updated ${name} and read it back: it matches ${data.effect.after.count} record(s) now${runNote(data)}` : `${name} was sent the update, but it did not check out` });
        if (!data.verified) process.exitCode = 1;
      }),
    }),
  };
}
