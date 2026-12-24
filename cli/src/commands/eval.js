import fs from 'node:fs';
import { deferredFamilyDefinition } from '../command-families.js';
import { getCurrentUser, getCurrentApplication } from '../context.js';
import { runRepl } from '../eval-repl.js';
import { guardExit, CodeUsage } from '../errors.js';
import { previewRollback, runRollback } from '../eval-rollback.js';
import { IMPERSONATE_HELP } from '../impersonation.js';

// The whole command is a mutation surface (runs arbitrary server-side JS):
// command-families.js declares `mutationSubcommands: ['']` so `jsn eval` itself
// is gated.

export function evalCmd(wrap) {
  return {
    ...deferredFamilyDefinition('eval'),
    defaultPositionals: true, // a stray word is refused as an extra argument, not reported as an unknown subcommand
    describe: 'Execute background scripts on the instance (--repl for interactive mode)',
    builder: (yargs) => {
      return yargs
        .usage('Usage: jsn eval [rollback <execution>] [options]') // the subcommand is optional, unlike the adapter's default <command>
        .middleware(argv => {
          if (!(Number.isInteger(argv.timeout) && argv.timeout >= 1 && argv.timeout <= 86400)) guardExit(argv, { code: CodeUsage, message: '--timeout must be a whole number of seconds from 1 to 86400' });
          if (!argv.repl) return;
          const conflicts = ['script', 'file', 'stdin'].filter(key => argv[key]).map(key => `--${key}`);
          if (conflicts.length) throw new Error(`--repl cannot be combined with ${conflicts.join(', ')}`);
          if (!process.stdin.isTTY || !process.stdout.isTTY) throw new Error('--repl needs an interactive terminal. Use --script, --file or --stdin for scripts and agents.');
        })
        .option('script', { alias: 's', type: 'string', describe: 'JavaScript code to execute (single-quote the script, double quotes inside: --script \'gs.log("Hello")\')' })
        .option('file', { alias: 'f', type: 'string', describe: 'Read script from file (avoids shell quoting issues)' })
        .option('stdin', { type: 'boolean', describe: 'Read script from stdin (pipe-friendly, e.g. cat script.js | jsn eval --stdin)' })
        .option('repl', { type: 'boolean', default: false, describe: 'Interactive mode: type a script, submit with .exec (requires a terminal)' })
        .option('scope', { alias: null, type: 'string', describe: 'Scope name or sys_id to run the script under (default: verified intended scope)' })
        // Script-mode flags (issue #177) — map to the Script Background form checkboxes
        .option('rollback', { type: 'boolean', default: true, describe: 'Record rollback context (--no-rollback to skip)' })
        // Not passed down: rollback ignores it, and the context guard takes it for a run that writes nothing.
        .option('sandbox', { type: 'boolean', default: false, global: false, describe: 'Sandbox mode (KittyScript: one expression, no DB writes). It prints nothing and refuses gs.print, so it shows only whether the expression runs; a rejected one is an error' })
        .option('scriptlet', { type: 'boolean', default: false, describe: 'Run as scriptlet with global server-side objects' })
        .option('quota-managed-transaction', { type: 'boolean', default: true, describe: 'Managed transaction limits (--no-quota-managed-transaction to skip)' })
        .option('timeout', { type: 'number', default: 30, describe: 'Seconds to wait for the script before jsn cancels it on the instance (outside --repl, Ctrl-C cancels it too). On a hosted instance the load balancer drops the request at 300, and the script runs on without jsn' })
        .epilogue(IMPERSONATE_HELP)
        .command({
          command: 'rollback <execution>',
          describe: 'Undo what a background script wrote, from its rollback context; preview by default',
          builder: (y) => y
            .positional('execution', { type: 'string', describe: 'Execution history sys_id, as jsn eval reports it' })
            .option('yes', { type: 'boolean', default: false, describe: 'Run the rollback' })
            .epilogue('Without --yes, shows the operations its rollback context recorded, by table, without writes; --json adds the script.\nWith --yes, starts the platform rollback (AJAXRollbackWorker, as the Rollback Script Execution action does), waits up to two minutes, and succeeds only when the context reads Rolled back. Records changed by anything else since are left as they are. Needs admin.'),
          handler: wrap(async (argv, app) => {
            app.requireInstance();
            const plan = await previewRollback(app.sdk, argv.execution);
            const { number } = plan.rollback_context;
            if (!argv.yes) {
              return app.ok({ ...plan, rolled_back: false }, {
                summary: `Preview: rolling back ${number} (script run by ${plan.executed_by} at ${plan.started}) reverts ${plan.total} recorded operation(s): ${plan.operations.map(op => `${op.table} ${op.operation} ${op.count}`).join(', ')}`,
                breadcrumbs: [{ action: 'rollback', cmd: `jsn eval rollback ${argv.execution} --yes`, description: 'Run this rollback, with --expect-scope and --expect-update-set unless your project config names them' }],
              });
            }
            app.ok(await runRollback(app.sdk, plan), { summary: `Rolled back ${number}: its context now reads Rolled back (${plan.total} operation(s) recorded; records changed since by anything else are left as they are)` });
          }),
        });
    },
    handler: wrap(async (argv, app) => {
      const timeout = argv.timeout * 1000;
      let script;
      let scopeSysId = app.mutationContext?.application_id || null;

      // Resolve execution scope: explicit --scope wins; otherwise use the
      // active scope from apps.current_app (same source as the banner);
      // fall back to global only when no active scope exists.
      let scope = app.mutationContext?.scope || argv.scope || '';
      if (!scope) {
        try {
          const user = await getCurrentUser(app.sdk);
          if (user && user.sys_id) {
            const currentApp = await getCurrentApplication(app.sdk, user.sys_id);
            if (currentApp && currentApp.scope && currentApp.scope !== 'global') {
              scope = currentApp.scope;
            }
          }
        } catch {
          // ignore — fall back to global
        }
      }

      if (scope && !scopeSysId) {
        scopeSysId = await app.sdk.resolveScope(scope);
        if (!scopeSysId) {
          throw new Error(`Scope not found: ${scope}`);
        }
      }

      if (argv.repl) {
        const conflicts = [];
        if (argv.script) conflicts.push('--script');
        if (argv.file) conflicts.push('--file');
        if (argv.stdin) conflicts.push('--stdin');
        if (conflicts.length) {
          throw new Error(`--repl cannot be combined with ${conflicts.join(', ')}`);
        }
        if (!process.stdin.isTTY || !process.stdout.isTTY) {
          throw new Error('--repl needs an interactive terminal. Use --script, --file or --stdin for scripts and agents.');
        }
        await runRepl({
          instance: app.getEffectiveInstance(),
          scope: scope || 'global',
          runScript: (text) => {
            const withScope = scopeSysId && !argv.sandbox ? `var $scopeSysId = '${scopeSysId}';\n${text}` : text;
            return app.sdk.executeScript(withScope, scopeSysId || '', {
              rollback: argv.rollback,
              quotaManagedTransaction: argv.quotaManagedTransaction,
              sandbox: argv.sandbox,
              scriptlet: argv.scriptlet,
              timeout,
              timeoutFlag: '--timeout <seconds>',
            });
          },
        });
        return;
      }

      if (argv.file) {
        script = fs.readFileSync(argv.file, 'utf-8');
      } else if (argv.stdin) {
        script = await new Promise((resolve, reject) => {
          let data = '';
          process.stdin.setEncoding('utf-8');
          process.stdin.on('data', (chunk) => { data += chunk; });
          process.stdin.on('end', () => resolve(data));
          process.stdin.on('error', reject);
        });
      } else if (argv.script) {
        script = argv.script;
      } else {
        throw new Error('--script, --file, or --stdin is required');
      }

      // Sandbox mode uses the KittyScript evaluator, which only accepts a
      // single expression — multi-statement scripts fail server-side. Warn
      // early, on the user's raw script (before the $scopeSysId prepend).
      if (argv.sandbox) {
        const statements = script.split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('//'));
        const multiLine = statements.length > 1;
        const hasTerminator = /;[\s\S]*\S/.test(script);
        if (multiLine || hasTerminator) {
          process.stderr.write('Warning: --sandbox runs a single expression (KittyScript). Multi-statement scripts will fail.\n\n');
        }
      }

      // $scopeSysId is for records a script inserts; a sandbox run inserts none, and KittyScript refuses a statement before its expression.
      const prefixed = Boolean(scopeSysId) && !argv.sandbox;
      if (prefixed) {
        script = `var $scopeSysId = '${scopeSysId}';\n${script}`;
      }

      const warning = prefixed
        ? ` ⚠️ Records without explicit sys_scope will land in global. Use $scopeSysId variable.`
        : '';
      // Pass the resolved sys_id (not the name) — sys.scripts.do only
      // honors selectable scope values, which are sys_ids.
      // Ctrl-C stops the script on the instance too; a second Ctrl-C exits at once.
      const controller = new AbortController();
      const interrupt = () => {
        process.stderr.write('\nCancelling the background script on the instance...\n');
        controller.abort();
      };
      process.once('SIGINT', interrupt);
      process.once('SIGTERM', interrupt);
      let output;
      let execution;
      try {
        ({ output, execution_id: execution } = await app.sdk.runBackgroundScript(script, scopeSysId || '', {
          rollback: argv.rollback,
          quotaManagedTransaction: argv.quotaManagedTransaction,
          sandbox: argv.sandbox,
          scriptlet: argv.scriptlet,
          timeout,
          timeoutFlag: '--timeout <seconds>',
          signal: controller.signal,
        }));
      } finally {
        process.removeListener('SIGINT', interrupt);
        process.removeListener('SIGTERM', interrupt);
      }
      app.ok({
        script,
        output,
        scope: scope || 'global',
        instance: app.getEffectiveInstance(),
        execution,
        // The platform evaluates a sandbox expression and discards the value; gs.print is refused there and gs.info prints nothing.
        ...(argv.sandbox && !output && { warnings: ['The sandbox returned nothing: the platform discards an expression\'s value there and refuses gs.print. For the instance\'s time, run jsn platform time.'] }),
      }, {
        summary: 'Script executed' + warning,
        breadcrumbs: [{
          action: 'eval',
          cmd: 'jsn eval --script \'...\'',
          description: 'Execute a background script on the ServiceNow instance',
        }, ...(execution && argv.rollback ? [{
          action: 'rollback',
          cmd: `jsn eval rollback ${execution}`,
          description: 'Preview undoing what this script wrote',
        }] : [])],
      });
    }),
  };
}
