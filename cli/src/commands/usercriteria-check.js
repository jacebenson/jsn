import { checkUserCriteria, formatUserCriteriaCheck } from '../usercriteria-check.js';
import { checkKnowledgeCriteria, formatKnowledgeCriteriaCheck, parseKnowledgeArgs } from '../usercriteria-knowledge.js';

export function withUserCriteriaCheck(command, wrap) {
  const originalBuilder = command.builder;
  command.builder = (yargs) => originalBuilder(yargs).command({
    command: 'check <user> [item]',
    describe: 'Whether a user can see a catalog item, or read or contribute to a knowledge article or base, and which criteria matched',
    builder: (y) => y
      .positional('user', { type: 'string', describe: 'user_name or sys_id' })
      .positional('item', { type: 'string', describe: 'Catalog item name or sys_id' })
      .option('article', { type: 'string', describe: 'Check a knowledge article instead: its number (KB0010001) or sys_id' })
      .option('kb', { type: 'string', describe: 'Check a knowledge base instead: its title or sys_id' })
      .epilogue([
        'Read-only: one background script reads the item\'s active Available for and Not available for criteria and asks the platform\'s evaluators, as User Criteria Diagnostics does, whether each matches and whether the user can see the item. The script writes nothing and records no rollback context; the instance logs the run in its script execution history, as it does every background script. Needs a profile that can run background scripts.',
        'Not available for overrides Available for. Criteria scripts that read the session (gs.getUserID()) instead of user_id evaluate as you, not as <user>.',
        'Category and catalog criteria are not checked: a category\'s criteria do not apply to the items in it.',
        'With --article or --kb, the script reads the knowledge base\'s Can Read, Cannot Read, Can Contribute and Cannot Contribute criteria, and the article\'s own Can Read, Cannot Read and roles, and takes the verdict from Knowledge\'s User Criteria Diagnostics. Cannot overrides Can; the owner, managers, knowledge_admin (not on a scoped knowledge base) and the article\'s ownership group bypass the criteria. The diagnostics do not check roles or ACLs, so the output names the access-analyzer check that does.',
      ].join('\n')),
    handler: wrap(async (argv, app) => {
      const knowledge = argv.article !== undefined || argv.kb !== undefined;
      if (knowledge || argv.item === undefined) parseKnowledgeArgs(argv);
      app.requireInstance();
      const data = knowledge ? await checkKnowledgeCriteria(app.sdk, argv) : await checkUserCriteria(app.sdk, argv);
      Object.defineProperty(data, '_formatted', { value: (knowledge ? formatKnowledgeCriteriaCheck : formatUserCriteriaCheck)(data), enumerable: false });
      app.ok(data, { summary: data.verdict });
    }),
  });
  return command;
}
