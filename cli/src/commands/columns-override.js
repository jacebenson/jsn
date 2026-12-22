import { buildRerunCommand } from '../helpers.js';
import { columnOverrideSummary, formatColumnOverride, planColumnOverride, writeColumnOverride } from '../column-override.js';

export const overrideCommand = wrap => ({
  command: 'override <column>',
  describe: 'Change an inherited column on one table only (sys_dictionary_override); previews without --yes',
  discoveryTasks: [{ phrases: ['dictionary override', 'override inherited field', 'different default value on child table', 'make inherited field mandatory on one table'], args: [], description: 'Give one table its own default, mandatory, reference qualifier or attributes for an inherited column' }],
  builder: y => y.strict()
    .positional('column', { type: 'string', describe: 'The column as <table>.<column>, with the table that should differ' })
    .option('default', { type: 'string', describe: 'Default value on this table; "" for none' })
    .option('mandatory', { type: 'boolean', describe: 'Mandatory on this table; --no-mandatory for optional' })
    .option('reference-qual', { type: 'string', describe: 'Reference qualifier on this table' })
    .option('attributes', { type: 'string', describe: 'Attributes on this table; they replace all the inherited ones, which "" leaves in force' })
    .option('yes', { type: 'boolean', default: false, describe: 'Write the override; without it, show what would change' })
    .epilogue([
      'Works out the base table, turns on the override flag for each value given, and adds to the table\'s existing override instead of making a second. Values not given are left alone.',
      'Refuses a column the table defines itself or does not have. The table must be in the scope you write in. The override is read back; a difference exits nonzero.',
      'Read-only, calculation and dependent-field overrides are not covered; set those on the platform\'s Dictionary Override form.',
      'Example: jsn columns override incident.priority --default 5 --expect-scope global --expect-update-set "My changes"',
    ].join('\n')),
  handler: wrap(async (argv, app) => {
    app.requireInstance();
    const plan = await planColumnOverride(app.sdk, argv, app.mutationContext);
    const { payload: _payload, ...report } = plan;
    const data = { ...report, dry_run: !argv.yes && plan.action !== 'none' };
    if (data.dry_run) {
      const flags = [['--default', argv.default], ['--reference-qual', argv.referenceQual], ['--attributes', argv.attributes]].flatMap(([flag, value]) => value === undefined ? [] : value.startsWith('-') ? [`${flag}=${value}`] : [flag, value]);
      data.rerun = buildRerunCommand(argv, { rerun: ['columns', 'override', argv.column, ...flags, ...(argv.mandatory === undefined ? [] : [argv.mandatory ? '--mandatory' : '--no-mandatory']),
        ...[['--expect-scope', argv.expectScope], ['--expect-update-set', argv.expectUpdateSet]].filter(([, value]) => value).flat(), '--yes'] });
    } else if (plan.action !== 'none') Object.assign(data, { override: await writeColumnOverride(app.sdk, plan), verified: true });
    Object.defineProperty(data, '_formatted', { value: formatColumnOverride(data), enumerable: false });
    app.ok(data, { summary: columnOverrideSummary(data) });
  }),
});
