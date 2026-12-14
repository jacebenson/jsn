import { declareCapabilities } from '../capabilities.js';
import { errUsageHint } from '../errors.js';
import { createMcpServer, serveStdio } from '../mcp/server.js';

declareCapabilities('mcp', { noInstance: true, skipDailyChecks: true, skipContextHeader: true });

export const mcpCmdDefinition = {
  command: 'mcp',
  describe: 'Run a local stdio MCP server over the pinned profile (three tools: search, describe, execute)',
  summary: 'Expose JSN to a local MCP client over stdio',
};

export function mcpCmd(wrap, { surface, buildCLI, cancelBackgroundChecks, version = '' } = {}) {
  return {
    ...mcpCmdDefinition,
    builder: y => y,
    handler: wrap(async (argv, app) => {
      const profile = app.session?.profileName;
      if (!profile || !app.session?.instance) {
        throw errUsageHint('jsn mcp needs a configured profile and instance.',
          'Start it with: jsn mcp --profile <name>. Run "jsn auth status" to list profiles.');
      }
      // MCP is never a terminal. Keep the CLI's expensive daily checks and every
      // interactive prompt out of the protocol process.
      process.env.JSN_NO_PROMPTS = '1';
      process.env.JSN_NO_VERSION_CHECK = '1';
      process.env.JSN_NO_SKILL_CHECK = '1';
      process.env.JSN_NO_HEADER = '1';
      const server = createMcpServer({
        profile,
        readOnly: app.session.readOnly === true,
        aiAccess: app.session.aiAccess,
        surface: typeof surface === 'function' ? surface() : surface,
        buildCLI,
        cancelBackgroundChecks,
        version,
      });
      await serveStdio(server);
    }),
  };
}
