import process from 'node:process';
import { buildRerunCommand } from '../helpers.js';
import { BLOCK_LIMIT, auditBlocks, blockAuditSummary, createBlock, embedBlock, enableBlocks, formatBlockAudit, formatBlocks, formatBlockWrite, formatEmbed, formatEnable, readBlocks, updateBlock } from '../knowledge-blocks.js';

const AS_USER = 'The script runs as the profile\'s user, so the platform checks that user\'s rights; it needs a write profile that can run background scripts (admin).';
const formatted = (data, format) => Object.defineProperty(data, '_formatted', { value: format(data), enumerable: false });
const fieldOptions = p => p
  .option('title', { type: 'string', describe: 'Block title (short_description)' })
  .option('category', { type: 'string', describe: 'Category in the block\'s base: its name, full path (IT / Email) or sys_id' })
  .option('text-file', { type: 'string', describe: 'File holding the block body as HTML' })
  .option('can-read', { type: 'string', describe: 'User criteria who can read it, by name or sys_id, comma-separated; \'\' clears it' })
  .option('cannot-read', { type: 'string', describe: 'User criteria who cannot read it, by name or sys_id, comma-separated; \'\' clears it' })
  .option('valid-to', { type: 'string', describe: 'Last day articles show it, YYYY-MM-DD' })
  .option('yes', { type: 'boolean', default: false, describe: 'Write it; without --yes, preview only' });
// The rerun names the category and user criteria by the sys_ids the preview resolved.
const fieldArgs = (argv, data) => [...(data.category ? ['--category', data.category.sys_id] : []), ...(argv.textFile !== undefined ? ['--text-file', argv.textFile] : []),
  ...(argv.validTo !== undefined ? ['--valid-to', argv.validTo] : []), ...(argv.canRead !== undefined ? ['--can-read', data.can_read.map(c => c.sys_id).join(',')] : []),
  ...(argv.cannotRead !== undefined ? ['--cannot-read', data.cannot_read.map(c => c.sys_id).join(',')] : [])];

export const blocksReadCommand = wrap => ({ command: 'blocks [block]', describe: 'List knowledge blocks and the articles that hold each, or show one block',
  builder: p => p.strict().positional('block', { type: 'string', describe: 'Block number (KBB0010001) or sys_id; all when omitted' })
    .option('kb', { type: 'string', describe: 'Only blocks in this knowledge base (title or sys_id)' })
    .option('state', { type: 'string', describe: 'Only blocks in this state: draft, review, published, retired' })
    .option('limit', { type: 'number', default: 50, describe: `Maximum blocks (1–${BLOCK_LIMIT})` })
    .epilogue([
      'Blocks need the Knowledge Blocks plugin (com.snc.knowledge_blocks). A block is a kb_knowledge_block row, so jsn knowledge publish, checkout, recall and retire act on blocks too.',
      'The articles come from m2m_kb_to_block_history, the record the platform keeps of which article versions hold each block. Table API reads: they show what this profile can read.',
      'Example: jsn knowledge blocks --kb IT --state published; jsn knowledge blocks KBB0010001',
    ].join('\n')),
  handler: wrap(async (argv, app) => {
    app.requireInstance();
    const data = formatted(await readBlocks(app.sdk, { block: argv.block, kb: argv.kb, state: argv.state, limit: argv.limit }), formatBlocks);
    const crumbs = data.block ? [data.block.state === 'draft' ? { action: 'update', cmd: `jsn knowledge block-update ${data.block.number} --title <title>`, description: 'Preview a change to it' }
      : { action: 'checkout', cmd: `jsn knowledge checkout ${data.block.number}`, description: 'Preview checking it out to edit' }]
      : [{ action: 'audit', cmd: 'jsn knowledge block-audit', description: 'Find unused, retired or expired blocks' }];
    app.ok(data, { summary: data.block ? `${data.block.number}: ${data.block.state}, in ${data.block.embedded_in} current article version(s)` : `${data.blocks.length} knowledge block(s)${data.has_more ? ' (more exist)' : ''}`, breadcrumbs: crumbs });
  }) });

export const blockCreateCommand = wrap => ({ command: 'block-create', describe: 'Create a draft knowledge block in a knowledge base (preview unless --yes)',
  builder: p => fieldOptions(p.strict().option('kb', { type: 'string', demandOption: true, describe: 'Knowledge base title or sys_id' }))
    .epilogue([
      'One Table API insert into kb_knowledge_block. The instance sets the number, the draft state, the first version and Valid to; jsn reads the block back and exits 1 when it does not match.',
      'Refuses, writing nothing, when the plugin is not active, the base has Enable blocks off (jsn knowledge block-enable), the base or category is missing, inactive or ambiguous, a user criteria is missing or inactive, or the file is missing or empty.',
      'Publish it (jsn knowledge publish <number>) before an article can take it.',
      'Example: jsn knowledge block-create --kb IT --title "Sydney office hours" --text-file hours.html --can-read "Sydney staff" --yes',
    ].join('\n')),
  handler: wrap(async (argv, app) => {
    app.requireInstance();
    const data = await createBlock(app.sdk, { kb: argv.kb, title: argv.title, category: argv.category, textFile: argv.textFile, canRead: argv.canRead, cannotRead: argv.cannotRead, validTo: argv.validTo, yes: argv.yes === true });
    if (data.dry_run) data.rerun = buildRerunCommand(argv, { rerun: ['knowledge', 'block-create', '--kb', data.knowledge_base.sys_id, '--title', data.title, ...fieldArgs(argv, data), '--yes'] });
    formatted(data, formatBlockWrite);
    if (data.dry_run) return app.ok(data, { summary: `Preview: would create a draft block in ${data.knowledge_base.title}; nothing written`, breadcrumbs: [{ action: 'create', cmd: data.rerun, description: 'Create this block' }] });
    app.ok(data, { summary: data.verified ? `Created ${data.block.number}, a draft block in ${data.knowledge_base.title}` : 'Created a block that did not read back as sent',
      breadcrumbs: data.block ? [{ action: 'publish', cmd: buildRerunCommand(argv, { rerun: ['knowledge', 'publish', data.block.sys_id] }), description: 'Preview publishing it' }] : [] });
    if (!data.verified) process.exitCode = 1;
  }) });

export const blockUpdateCommand = wrap => ({ command: 'block-update <block>', describe: 'Change a draft knowledge block\'s title, category, body, criteria or Valid to (preview unless --yes)',
  builder: p => fieldOptions(p.strict().positional('block', { type: 'string', describe: 'Block number (its latest version) or the version\'s sys_id' }))
    .epilogue([
      'One Table API PATCH of kb_knowledge_block, then a read back; exits 1 when a field did not read back as sent.',
      'Edits a draft. A published block is edited by checking it out first (jsn knowledge checkout <number> --yes), as the form requires with versioning on; with glide.knowman.versioning.enabled false it is edited in place, as the form does.',
      'Example: jsn knowledge block-update KBB0010001 --valid-to 2027-06-30 --cannot-read Contractors --yes',
    ].join('\n')),
  handler: wrap(async (argv, app) => {
    app.requireInstance();
    const data = await updateBlock(app.sdk, { block: argv.block, title: argv.title, category: argv.category, textFile: argv.textFile, canRead: argv.canRead, cannotRead: argv.cannotRead, validTo: argv.validTo, yes: argv.yes === true });
    if (data.dry_run) data.rerun = buildRerunCommand(argv, { rerun: ['knowledge', 'block-update', data.block.sys_id, ...(data.title !== null ? ['--title', data.title] : []), ...fieldArgs(argv, data), '--yes'] });
    formatted(data, formatBlockWrite);
    if (data.dry_run) return app.ok(data, { summary: `Preview: would change ${data.block.number}; nothing written`, breadcrumbs: [{ action: 'update', cmd: data.rerun, description: 'Change this block' }] });
    app.ok(data, { summary: data.verified ? `Updated ${data.block.number}` : `Updated ${data.block.number}, but it did not read back as sent` });
    if (!data.verified) process.exitCode = 1;
  }) });

const embedCommand = (mode, wrap) => ({ command: `block-${mode} <block>`, describe: mode === 'add' ? 'Add a published knowledge block to the end of a draft article\'s Text (preview unless --yes)' : 'Take a knowledge block out of a draft article\'s Text (preview unless --yes)',
  builder: p => p.strict().positional('block', { type: 'string', describe: 'Block number (its latest version) or sys_id' })
    .option('article', { type: 'string', demandOption: true, describe: 'Article number (its latest version) or the version\'s sys_id' })
    .option('yes', { type: 'boolean', default: false, describe: `${mode === 'add' ? 'Add' : 'Remove'} it; without --yes, only check` })
    .epilogue([
      mode === 'add' ? 'There is no REST API for this. One background script asks what the article form\'s Add Blocks button asks (Enable blocks on the base, glide.knowman.blocks.enable, a draft when versioning is on, the user can edit the article) and what its list offers (a published, active, current block in the same base and language), then appends the snippet KBBlock.insertBlockSnippet makes and saves the article.'
        : 'There is no REST API for this. One background script asks what the article form asks before an edit, then takes the block\'s snippet out of the Text and saves the article.',
      'The save runs the platform\'s business rules, which validate the blocks and record them in m2m_kb_to_block_history. Without --yes the script only checks and records no rollback context; with --yes it runs with one, and exits 1 when the article does not read back as changed.',
      `Refuses, changing nothing, when the platform would, naming the reason. Only Standard (kb_knowledge) HTML articles; ${mode === 'add' ? 'a block already in the article is refused rather than added twice' : 'every copy of the block in the Text is removed'}.`,
      AS_USER,
      `Example: jsn knowledge block-${mode} KBB0010001 --article KB0010001 --yes`,
    ].join('\n')),
  handler: wrap(async (argv, app) => {
    app.requireInstance();
    const data = await embedBlock(app.sdk, mode, { block: argv.block, article: argv.article, yes: argv.yes === true });
    if (data.dry_run) data.rerun = buildRerunCommand(argv, { rerun: ['knowledge', `block-${mode}`, data.block.sys_id, '--article', data.article.sys_id, '--yes'] });
    formatted(data, formatEmbed);
    if (data.dry_run) return app.ok(data, { summary: `Preview: ${data.user} may ${mode} ${data.block.number} ${mode === 'add' ? 'to' : 'from'} ${data.article.number}; nothing written`, breadcrumbs: [{ action: mode, cmd: data.rerun, description: `${mode} it` }] });
    app.ok(data, { summary: data.ok ? `${mode === 'add' ? 'Added' : 'Removed'} ${data.block.number} ${mode === 'add' ? 'to' : 'from'} ${data.article.number}` : `block-${mode} did not change ${data.article.number}` });
    if (!data.ok) process.exitCode = 1;
  }) });
export const blockAddCommand = wrap => embedCommand('add', wrap);
export const blockRemoveCommand = wrap => embedCommand('remove', wrap);

export const blockEnableCommand = wrap => ({ command: 'block-enable <kb>', describe: 'Turn knowledge blocks on, or off with --off, in a knowledge base (preview unless --yes)',
  builder: p => p.strict().positional('kb', { type: 'string', describe: 'Knowledge base title or sys_id' })
    .option('off', { type: 'boolean', default: false, describe: 'Turn blocks off instead' })
    .option('yes', { type: 'boolean', default: false, describe: 'Change it; without --yes, preview only' })
    .epilogue([
      'One Table API PATCH of the base\'s Enable blocks (enable_blocks), then a read back. Needs knowledge_admin, or the base\'s owner or a manager; the instance refuses anyone else.',
      'Refuses, changing nothing, when the plugin is not active, it is already so, glide.knowman.blocks.enable is false (on), or the base still has a block (off: the platform asks for every block in it to be deleted first).',
      'Example: jsn knowledge block-enable IT --yes',
    ].join('\n')),
  handler: wrap(async (argv, app) => {
    app.requireInstance();
    const data = await enableBlocks(app.sdk, { kb: argv.kb, off: argv.off === true, yes: argv.yes === true });
    if (data.dry_run) data.rerun = buildRerunCommand(argv, { rerun: ['knowledge', 'block-enable', data.knowledge_base.sys_id, ...(argv.off ? ['--off'] : []), '--yes'] });
    formatted(data, formatEnable);
    if (data.dry_run) {
      return app.ok(data, { summary: `Preview: would turn blocks ${data.enable_blocks ? 'on' : 'off'} in ${data.knowledge_base.title}; nothing written`, breadcrumbs: [{ action: 'enable', cmd: data.rerun, description: 'Change it' }] });
    }
    app.ok(data, { summary: data.verified ? `Blocks are ${data.enable_blocks ? 'on' : 'off'} in ${data.knowledge_base.title}` : 'Enable blocks did not read back as sent' });
    if (!data.verified) process.exitCode = 1;
  }) });

export const blockAuditCommand = wrap => ({ command: 'block-audit', describe: 'Count published blocks in no article, retired or expired blocks still in current articles, and bases with blocks on and none made',
  builder: p => p.strict()
    .option('kb', { type: 'string', describe: 'Knowledge base title or sys_id; all when omitted' })
    .option('limit', { type: 'number', default: 10, describe: `Sample rows per check (1–${BLOCK_LIMIT})` })
    .epilogue('Counts every match with the Stats API, then shows up to --limit rows of each. Current articles are drafts, articles in review and published ones.\nExample: jsn knowledge block-audit --kb IT'),
  handler: wrap(async (argv, app) => {
    app.requireInstance();
    const data = formatted(await auditBlocks(app.sdk, { kb: argv.kb, limit: argv.limit }), formatBlockAudit);
    app.ok(data, { summary: blockAuditSummary(data), breadcrumbs: [{ action: 'blocks', cmd: 'jsn knowledge blocks', description: 'List blocks and their articles' }] });
  }) });
