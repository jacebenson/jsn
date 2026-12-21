import process from 'node:process';
import { deferredFamilyDefinition } from '../command-families.js';
import { buildRerunCommand } from '../helpers.js';
import { TOPIC_LIMIT, auditTaxonomy, formatAudit, formatList, formatShow, formatTopic, formatWhere, listTaxonomies, showTaxonomy, showTopic, whereConnected } from '../taxonomy.js';
import { addTopic, changeContributor, connectContent, createTaxonomy, disconnectContent, formatWrite, updateTaxonomy, updateTopic } from '../taxonomy-write.js';

const respond = (app, data, format, summary) => {
  Object.defineProperty(data, '_formatted', { value: format(data), enumerable: false });
  app.ok(data, { summary });
};
const yes = y => y.option('yes', { type: 'boolean', default: false, describe: 'Write it; without --yes, check and preview only' });
const INTENT = 'Needs a writable profile; taxonomies, topics and contributor rows are application files, so the write also needs --expect-scope and --expect-update-set (connections are data and do not).';
// The previewed command with --yes, carrying the flags given, so it can be pasted once approved.
const OPTIONS = ['taxonomy', 'type', 'name', 'description', 'managers', 'parent', 'order', 'icon-url', 'template', 'expect-scope', 'expect-update-set'];
const camel = name => name.replace(/-(\w)/g, (_, c) => c.toUpperCase());
const rerun = (argv, words, positionals) => buildRerunCommand(argv, { rerun: ['taxonomy', ...words,
  ...OPTIONS.filter(name => !positionals.includes(name) && argv[camel(name)] !== undefined).flatMap(name => [`--${name}`, String(argv[camel(name)])]),
  ...(argv.active === true ? ['--active'] : argv.active === false ? ['--no-active'] : []), ...(argv.root ? ['--root'] : []), '--yes'] });

function writeCommand(wrap, { command, describe, options = y => y, notes, run, words, summary }) {
  return { command, describe: `${describe} (preview unless --yes)`,
    builder: y => yes(options(y.strict())).epilogue([...notes, 'Every check runs before the first write; a refusal writes nothing. Afterwards the record is read back, and a difference exits 1.', INTENT].join('\n')),
    handler: wrap(async (argv, app) => {
      app.requireInstance();
      const data = await run(app.sdk, argv, app.mutationContext);
      if (data.dry_run) data.rerun = rerun(argv, words(argv), [...command.matchAll(/<(\w+)>/g)].map(match => match[1]));
      respond(app, data, formatWrite, `${data.dry_run ? 'Preview: ' : ''}${summary(data)}${data.dry_run ? '; nothing written' : '; read back'}`);
      if (!data.dry_run && !data.verified) process.exitCode = 1;
    }) };
}

const topicOptions = y => y.option('description', { type: 'string', describe: 'Description' })
  .option('order', { type: 'number', describe: 'Place among its siblings (lower first)' })
  .option('icon-url', { type: 'string', describe: 'Icon image URL' })
  .option('template', { type: 'string', describe: 'Topic page template: a portal page id or sys_id, such as emp_taxonomy_topic' });

export function taxonomyCmd(wrap) {
  return {
    ...deferredFamilyDefinition('taxonomy'),
    builder: y => y.strict()
      .command({ command: 'list', describe: 'Each taxonomy with the portals that show it, its managers and contributors, and its topic count (read-only)',
        discoveryTasks: [{ phrases: ['taxonomy', 'employee center taxonomy', 'portal taxonomy', 'which portal uses which taxonomy', 'taxonomy contributors'], args: [], description: 'List taxonomies with their portals and who manages them' }],
        builder: sub => sub.epilogue('A portal shows one taxonomy (m2m_sp_portal_taxonomy). Managers change topics; contributors connect content.'),
        handler: wrap(async (_argv, app) => { app.requireInstance(); const data = await listTaxonomies(app.sdk); respond(app, data, formatList, `${data.taxonomies.length} taxonom${data.taxonomies.length === 1 ? 'y' : 'ies'}${data.has_more ? ', more available' : ''}`); }) })
      .command({ command: 'show <taxonomy>', describe: 'A taxonomy as a topic tree, with how much content is connected to each topic and below it (read-only)',
        discoveryTasks: [{ phrases: ['topic tree', 'taxonomy topics', 'employee center topics', 'browse topics'], args: ['<taxonomy>'], description: 'Show a taxonomy as a topic tree with content counts' }],
        builder: sub => sub.positional('taxonomy', { type: 'string', describe: 'Taxonomy sys_id or exact name' })
          .epilogue(`Counts come from the Stats API, so they include connections the portal hides (inactive or unpublished records). The first ${TOPIC_LIMIT} topics are read. Topics whose parent is missing or in a loop are listed apart.\nExample: jsn taxonomy show Employee`),
        handler: wrap(async (argv, app) => { app.requireInstance(); const data = await showTaxonomy(app.sdk, argv.taxonomy); respond(app, data, formatShow, `${data.taxonomy.name}: ${data.counts.topics} topic(s), ${data.counts.connections} connection(s)`); }) })
      .command({ command: 'topic <topic>', describe: 'One taxonomy topic: its place in the tree, template, managers and user criteria, subtopics and connected content (read-only)',
        discoveryTasks: [{ phrases: ['taxonomy topic', 'topic connected content', 'what is on a topic page'], args: ['<topic>'], description: 'Show one topic with its connected content' }],
        builder: sub => sub.positional('topic', { type: 'string', describe: 'Topic sys_id, path ("Technology services / Hardware") or name' })
          .option('taxonomy', { type: 'string', describe: 'Taxonomy to look in, when the name is used in more than one' })
          .epilogue('These are portal taxonomy topics, not Virtual Agent topics.\nExample: jsn taxonomy topic "Technology services / Hardware"'),
        handler: wrap(async (argv, app) => { app.requireInstance(); const data = await showTopic(app.sdk, argv.topic, { taxonomy: argv.taxonomy }); respond(app, data, formatTopic, `${data.topic.name}: ${data.connections.length} connection(s), ${data.children.length} subtopic(s)`); }) })
      .command({ command: 'where <record>', describe: 'The taxonomy topics a knowledge article, catalog item or quick link is connected to (read-only)',
        discoveryTasks: [{ phrases: ['which topic is this article in', 'topics for a catalog item', 'where is this content connected'], args: ['<record>'], description: 'List the topics a record is connected to' }],
        builder: sub => sub.positional('record', { type: 'string', describe: 'KB number, sys_id, or with --type an exact name' })
          .option('type', { type: 'string', describe: 'Content type name or table, such as Knowledge, "Catalog Item" or sc_cat_item' })
          .epilogue('A knowledge number covers every version of the article.\nExample: jsn taxonomy where KB0000011'),
        handler: wrap(async (argv, app) => { app.requireInstance(); const data = await whereConnected(app.sdk, argv.record, { type: argv.type }); respond(app, data, formatWhere, `${data.record.name || data.record.sys_id}: ${data.connections.length} topic(s)`); }) })
      .command({ command: 'audit [taxonomy]', describe: 'Find empty topics, inactive topics with content, connections to outdated or deleted records, duplicates and topics outside the tree (read-only)',
        discoveryTasks: [{ phrases: ['taxonomy audit', 'empty topics', 'outdated connected content', 'retired articles on topics', 'duplicate connected content'], args: [], description: 'Audit taxonomies for empty topics and outdated content' }],
        builder: sub => sub.positional('taxonomy', { type: 'string', describe: 'Taxonomy sys_id or exact name; every active taxonomy when left out' })
          .epilogue('Outdated is each content type\'s own condition (for knowledge: retired or outdated; for catalog items: inactive), the one the instance\'s outdated content cleanup uses. An active topic with nothing in or below it is hidden on the portal.\nExample: jsn taxonomy audit Employee'),
        handler: wrap(async (argv, app) => { app.requireInstance(); const data = await auditTaxonomy(app.sdk, argv.taxonomy); respond(app, data, formatAudit, `${data.findings} finding(s) in ${data.taxonomies.length} taxonom${data.taxonomies.length === 1 ? 'y' : 'ies'}`); }) })
      .command(writeCommand(wrap, { command: 'create', describe: 'Create a taxonomy',
        options: y => y.option('name', { type: 'string', demandOption: true, describe: 'Name, unique' }).option('description', { type: 'string', describe: 'Description' })
          .option('managers', { type: 'string', describe: 'User criteria (sys_id or exact name) whose members manage it' }),
        notes: ['Example: jsn taxonomy create --name "Contractors" --managers "Content managers" --expect-scope global --expect-update-set "Taxonomy"'],
        run: (sdk, argv) => createTaxonomy(sdk, { name: argv.name, description: argv.description, managers: argv.managers, yes: argv.yes }),
        words: () => ['create'], summary: data => `${data.dry_run ? 'would create' : 'created'} taxonomy ${data.taxonomy.name}` }))
      .command(writeCommand(wrap, { command: 'update <taxonomy>', describe: 'Rename a taxonomy, or change its description, managers or whether it is active',
        options: y => y.positional('taxonomy', { type: 'string', describe: 'Taxonomy sys_id or exact name' }).option('name', { type: 'string', describe: 'New name' }).option('description', { type: 'string', describe: 'Description' })
          .option('managers', { type: 'string', describe: 'User criteria (sys_id or exact name); "" clears it' }).option('active', { type: 'boolean', describe: 'Make it active (--no-active: inactive)' }),
        notes: ['Example: jsn taxonomy update Contractors --no-active --expect-scope global --expect-update-set "Taxonomy"'],
        run: (sdk, argv, context) => updateTaxonomy(sdk, argv.taxonomy, { name: argv.name, description: argv.description, managers: argv.managers, active: argv.active, context, yes: argv.yes }),
        words: argv => ['update', argv.taxonomy], summary: data => `${data.dry_run ? 'would change' : 'changed'} ${Object.keys(data.changes).join(', ')} on ${data.taxonomy.name}` }))
      .command(writeCommand(wrap, { command: 'add-topic <taxonomy>', describe: 'Add a topic to a taxonomy, at the top level or under a parent topic',
        options: y => topicOptions(y.positional('taxonomy', { type: 'string', describe: 'Taxonomy sys_id or exact name' }).option('name', { type: 'string', demandOption: true, describe: 'Topic name, no slash' })
          .option('parent', { type: 'string', describe: 'Parent topic: sys_id, path or name in the same taxonomy' })),
        notes: ['Without --order it goes last among its siblings; without --template it takes the parent\'s.', 'Example: jsn taxonomy add-topic Employee --parent "Technology services" --name "Collaboration" --expect-scope global --expect-update-set "Taxonomy"'],
        run: (sdk, argv) => addTopic(sdk, argv.taxonomy, { name: argv.name, parent: argv.parent, order: argv.order, description: argv.description, iconUrl: argv.iconUrl, template: argv.template, yes: argv.yes }),
        words: argv => ['add-topic', argv.taxonomy], summary: data => `${data.dry_run ? 'would add' : 'added'} topic ${data.topic.name} to ${data.taxonomy.name}` }))
      .command(writeCommand(wrap, { command: 'update-topic <topic>', describe: 'Rename, move, reorder, restyle, activate or deactivate a topic',
        options: y => topicOptions(y.positional('topic', { type: 'string', describe: 'Topic sys_id, path or name' }).option('taxonomy', { type: 'string', describe: 'Taxonomy to look in, when the name is used in more than one' })
          .option('name', { type: 'string', describe: 'New name, no slash' }).option('parent', { type: 'string', describe: 'Move under this topic (same taxonomy)' }).option('root', { type: 'boolean', default: false, describe: 'Move to the top level' }).option('active', { type: 'boolean', describe: 'Make it active (--no-active: inactive)' })),
        notes: ['A move under the topic itself or anything below it is refused, and so is reactivating a topic whose name another active topic in the taxonomy has.', 'Example: jsn taxonomy update-topic "Technology services / Network" --parent "Technology services / Hardware" --order 50 --expect-scope global --expect-update-set "Taxonomy"'],
        run: (sdk, argv, context) => updateTopic(sdk, argv.topic, { taxonomy: argv.taxonomy, name: argv.name, parent: argv.parent, root: argv.root, order: argv.order, description: argv.description, iconUrl: argv.iconUrl, template: argv.template, active: argv.active, context, yes: argv.yes }),
        words: argv => ['update-topic', argv.topic], summary: data => `${data.dry_run ? 'would change' : 'changed'} ${Object.keys(data.changes).join(', ')} on ${data.topic.name}` }))
      .command(writeCommand(wrap, { command: 'connect <topic> <record>', describe: 'Connect a knowledge article, catalog item or quick link to a topic',
        options: y => y.positional('topic', { type: 'string', describe: 'Topic sys_id, path or name' }).positional('record', { type: 'string', describe: 'KB number (its latest version), sys_id, or with --type an exact name' })
          .option('taxonomy', { type: 'string', describe: 'Taxonomy to look in' }).option('type', { type: 'string', describe: 'Content type name or table' }).option('order', { type: 'number', describe: 'Order on the topic page' }),
        notes: ['Refuses an inactive topic and a record already connected to it. The preview says when the record fails the content type\'s display filter, so the page would not show it.', 'Example: jsn taxonomy connect "Technology services / Network / VPN" KB0000011 --yes'],
        run: (sdk, argv) => connectContent(sdk, argv.topic, argv.record, { taxonomy: argv.taxonomy, type: argv.type, order: argv.order, yes: argv.yes }),
        words: argv => ['connect', argv.topic, argv.record], summary: data => `${data.dry_run ? 'would connect' : 'connected'} ${data.record.name || data.record.sys_id} to ${data.topic.name}` }))
      .command(writeCommand(wrap, { command: 'disconnect <topic> <record>', describe: 'Take a record off a topic; the record itself is not changed',
        options: y => y.positional('topic', { type: 'string', describe: 'Topic sys_id, path or name' }).positional('record', { type: 'string', describe: 'KB number (any version), sys_id, or with --type an exact name' })
          .option('taxonomy', { type: 'string', describe: 'Taxonomy to look in' }).option('type', { type: 'string', describe: 'Content type name or table' }),
        notes: ['Removes every connection between the two, so a duplicate goes too.', 'Example: jsn taxonomy disconnect "Technology services / Network / VPN" KB0000011 --yes'],
        run: (sdk, argv) => disconnectContent(sdk, argv.topic, argv.record, { taxonomy: argv.taxonomy, type: argv.type, yes: argv.yes }),
        words: argv => ['disconnect', argv.topic, argv.record], summary: data => `${data.dry_run ? 'would disconnect' : 'disconnected'} ${data.record.name || data.record.sys_id} from ${data.topic.name}` }))
      .command(writeCommand(wrap, { command: 'add-contributor <taxonomy> <criteria>', describe: 'Let the people who match a user criteria contribute to a taxonomy',
        options: y => y.positional('taxonomy', { type: 'string', describe: 'Taxonomy sys_id or exact name' }).positional('criteria', { type: 'string', describe: 'User criteria sys_id or exact name' }),
        notes: ['Managers are one user criteria on the taxonomy: change them with jsn taxonomy update <taxonomy> --managers <criteria>.'],
        run: (sdk, argv, context) => changeContributor(sdk, 'add-contributor', argv.taxonomy, argv.criteria, { context, yes: argv.yes }),
        words: argv => ['add-contributor', argv.taxonomy, argv.criteria], summary: data => `${data.dry_run ? 'would add' : 'added'} ${data.criteria.name} to ${data.taxonomy.name}'s contributors` }))
      .command(writeCommand(wrap, { command: 'remove-contributor <taxonomy> <criteria>', describe: 'Take a user criteria off a taxonomy\'s contributors',
        options: y => y.positional('taxonomy', { type: 'string', describe: 'Taxonomy sys_id or exact name' }).positional('criteria', { type: 'string', describe: 'User criteria sys_id or exact name' }),
        notes: ['The user criteria record itself is not changed.'],
        run: (sdk, argv, context) => changeContributor(sdk, 'remove-contributor', argv.taxonomy, argv.criteria, { context, yes: argv.yes }),
        words: argv => ['remove-contributor', argv.taxonomy, argv.criteria], summary: data => `${data.dry_run ? 'would remove' : 'removed'} ${data.criteria.name} from ${data.taxonomy.name}'s contributors` })),
  };
}
