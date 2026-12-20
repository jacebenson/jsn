import { deferredFamilyDefinition } from '../command-families.js';
import { aiSearchApps, aiSearchProfile, aiSearchStatus, formatApps, formatProfile, formatStatus } from '../aisearch.js';

const paging = (sub, limit) => sub.option('limit', { type: 'number', default: limit, describe: 'Page size (1-200)' })
  .option('offset', { type: 'number', default: 0, describe: 'Nonnegative page offset' });

export function aisearchCmd(wrap) {
  const respond = (app, data, format, summary) => {
    Object.defineProperty(data, '_formatted', { value: format(data), enumerable: false });
    app.ok(data, { summary });
  };
  return {
    ...deferredFamilyDefinition('aisearch'),
    builder: y => y.strict().command({ command: 'status', describe: 'Whether AI Search is on, and each indexed source\'s last ingestion, errors, record count, or that it was never indexed (read-only)',
      discoveryTasks: [{ phrases: ['ai search', 'is ai search enabled', 'ai search status', 'indexed source', 'indexed sources', 'ai search indexing errors', 'never indexed'], args: [], description: 'Show whether AI Search is on and what each indexed source last did' }],
      builder: sub => paging(sub, 100).epilogue([
        'The state is the AI Search Status page\'s: glide.ais.enabled, glide.ais.initialized, and whether AI Search was requested. Times are UTC.',
        'A source with no ingestion row was never indexed; one changed since its last ingestion started needs reindexing. External sources are listed, not read.',
        'Record counts come from the daily AIS Collect Ingestion Stats job (ais_datasource_stats). This command does not index anything.',
      ].join('\n')),
      handler: wrap(async (argv, app) => {
        app.requireInstance();
        const data = await aiSearchStatus(app.sdk, { limit: argv.limit, offset: argv.offset });
        const c = data.counts;
        respond(app, data, formatStatus, `AI Search ${data.ai_search.state.replace('_', ' ')}; ${c.sources} indexed source(s), ${c.never_indexed} never indexed, ${c.with_errors} with errors${data.pagination.has_more ? ', more available' : ''}`);
      }),
    }).command({ command: 'apps', describe: 'Each search application configuration: engine (AI Search or Zing), search profile and its state, result limits, typo handling, exact match (read-only)',
      discoveryTasks: [{ phrases: ['search application', 'search applications', 'search application configuration', 'which search profile', 'zing or ai search'], args: [], description: 'List search applications with their engine and profile' }],
      builder: sub => paging(sub, 100).epilogue('An application on AI Search uses only what its search profile last published; one whose profile is Draft or New is flagged.'),
      handler: wrap(async (argv, app) => {
        app.requireInstance();
        const data = await aiSearchApps(app.sdk, { limit: argv.limit, offset: argv.offset });
        const c = data.counts;
        respond(app, data, formatApps, `${c.applications} search application(s): ${c.ai_search} AI Search, ${c.zing} Zing, ${c.not_set} with no engine; ${c.profile_not_published} on an unpublished profile${data.pagination.has_more ? ', more available' : ''}`);
      }),
    }).command({ command: 'profile <name>', describe: 'One search profile: state and unpublished changes, search sources, dictionaries, result improvement rules, Genius Results and the applications using it (read-only)',
      discoveryTasks: [{ phrases: ['search profile', 'ai search profile', 'unpublished search profile', 'synonym dictionary', 'genius results', 'result improvement rule', 'boost search results'], args: ['<name>'], description: 'Show what a search profile holds and whether it has unpublished changes' }],
      builder: sub => sub.positional('name', { type: 'string', describe: 'Profile sys_id, name or label' })
        .epilogue('A profile in Draft has unpublished changes and one in New was never published: searches use only what was published, and publishing is done on the profile form. This command does not publish or run a search.'),
      handler: wrap(async (argv, app) => {
        app.requireInstance();
        const data = await aiSearchProfile(app.sdk, argv.name);
        const p = data.profile;
        respond(app, data, formatProfile, `${p.label || p.name}: ${p.state}${data.unpublished_changes ? ' (unpublished changes)' : ''}; ${data.sources.length} source(s), ${data.dictionaries.length} dictionar${data.dictionaries.length === 1 ? 'y' : 'ies'}, ${data.rules.length} rule(s), ${data.genius_results.length} Genius Result(s), used by ${data.applications.length} application(s)`);
      }),
    }),
  };
}
