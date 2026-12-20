import { buildRerunCommand } from '../helpers.js';
import { catalogAccessSummary, changeCatalogAccess, formatCatalogAccess, readCatalogAccess } from '../catalog-access.js';

const report = (app, data) => {
  Object.defineProperty(data, '_formatted', { value: formatCatalogAccess(data), enumerable: false });
  app.ok(data, { summary: catalogAccessSummary(data) });
};

const changeCommand = (wrap, action) => ({
  command: `${action} <item> <criteria>`,
  describe: action === 'add' ? 'Let the people who match a user criteria see an item, or with --not-available keep them out; previews without --yes'
    : 'Take a user criteria off an item\'s Available for, or with --not-available its Not available for; previews without --yes',
  builder: y => {
    y.strict()
      .positional('item', { type: 'string', describe: 'Catalog item sys_id or exact name' })
      .positional('criteria', { type: 'string', describe: 'User criteria sys_id or exact name' })
      .option('not-available', { type: 'boolean', default: false, describe: 'Change the Not available for list instead of Available for' })
      .option('yes', { type: 'boolean', default: false, describe: 'Write the change; without it, show both lists and what would change' });
    if (action === 'remove') y.option('allow-everyone', { type: 'boolean', default: false, describe: 'Allow removing the last active Available for criteria, which opens the item to everyone' });
    return y.epilogue(`${action === 'add' ? 'Refuses a criteria already in the list.' : 'Refuses a criteria that is not in the list, and the last active Available for one unless --allow-everyone is given.'} Both lists are read back afterwards; a difference exits nonzero.\n`
      + `Example: jsn catalogitems access ${action} "Request a laptop" "Service desk only" --expect-scope global --expect-update-set "Catalog access"`);
  },
  handler: wrap(async (argv, app) => {
    app.requireInstance();
    const data = await changeCatalogAccess(app.sdk, { action, item: argv.item, criteria: argv.criteria, notAvailable: argv.notAvailable, allowEveryone: argv.allowEveryone, yes: argv.yes, context: app.mutationContext });
    // The preview already needed the capture context, so the rerun carries it.
    if (data.dry_run) data.rerun = buildRerunCommand(argv, { rerun: ['catalogitems', 'access', action, argv.item, argv.criteria, ...(argv.notAvailable ? ['--not-available'] : []), ...(argv.allowEveryone ? ['--allow-everyone'] : []),
      ...[['--expect-scope', argv.expectScope], ['--expect-update-set', argv.expectUpdateSet]].filter(([, value]) => value).flat(), '--yes'] });
    report(app, data);
  }),
});

export const accessCommand = wrap => ({
  command: 'access <item>',
  // `access <item>` reads; `access add` and `access remove` are its mutation subcommands.
  defaultPositionals: true,
  usageText: 'Usage: jsn catalogitems access <item> [options]',
  describe: 'Show who can see an item: its Available for and Not available for user criteria; access add and access remove change them',
  discoveryTasks: [{ phrases: ['who can see a catalog item', 'catalog item user criteria', 'restrict catalog item to a group', 'available for not available for'], args: ['<item>'], description: 'Show or change the user criteria on a catalog item' }],
  builder: y => y.strict()
    .positional('item', { type: 'string', describe: 'Catalog item sys_id or exact name' })
    .command(changeCommand(wrap, 'add'))
    .command(changeCommand(wrap, 'remove'))
    .epilogue('Not available for wins over Available for, and an item with no active Available for criteria is open to everyone else. Whether one user can see it, and why: jsn usercriteria check <user> <item>'),
  handler: wrap(async (argv, app) => {
    app.requireInstance();
    report(app, await readCatalogAccess(app.sdk, argv.item));
  }),
});
