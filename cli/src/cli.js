import { accessAnalyzerCmd, deferredFamily, flowsCmd, workflowsCmd, midserversCmd, subscriptionsCmd, customizationsCmd, skippedUpdatesCmd, docsCmd, perfCmd } from './command-families.js';
import { playbooksCmd } from './commands/playbooks.js';
import { visibleCommandRegistry } from './command-audience.js';
// Root CLI using the local yargs-compatible adapter

import yargs, { hideBin } from './cli-adapter.js';
import process from 'node:process';
import path from 'node:path';
import fs from 'node:fs';
import { loadConfig, globalConfigDir, globalConfigPath, localConfigPath, createConfig } from './config.js';
import { App, resolveFormat } from './app.js';
import { FORMATS } from './output.js';
import { resolveSession, applySession } from './session.js';
import { renderHelp, renderTips } from './help.js';
import { isMutationCommand, refreshMutationCommands } from './mutations.js';
import { impersonationRefusal, confirmImpersonatedWrite, runImpersonated } from './impersonation.js';
import { elevationRefusal, runElevated } from './elevation.js';
import { maybeShowHome } from './welcome.js';
import { isLocalPreview, isExecutionCommand, isReadOnlyAllowedCommand, noInstanceCommands, dailyCheckSkipCommands, collectCapabilities, operationOf, queryTable } from './capabilities.js';
import { resolveRuntimePreferences } from './preferences.js';
import { outFileRefusal } from './out-file.js';
import { guardExit, exitWithError, writeError, AppError, CodeUsage, errUsageHint } from './errors.js';
import { forceConfirms, writesCustomization } from './mutation-context.js';
import { formatCommandList } from './helpers.js';
import { resolveHttpTimeout } from './http-timeout.js';
import { dispatchExtension, listExtensionsOnPath } from './extensions.js';
import { mcpPinViolation } from './mcp/pin.js';

// Command modules. Families register through command-families.js and load
// their implementation on path resolution; only the modules cli.js itself uses
// at build time (discover, version, skill) are imported eagerly.
import { discoverCmd } from './commands/find.js';
import { mcpCmd } from './commands/mcp.js';


import { versionCmd } from './commands/version.js';

import { skillCmd, checkSkill } from './commands/skill.js';
import { getVersion, checkLatest, getReleaseChannel, getInstallCommand } from './commands/version.js';

// Table and platform commands registered at root level for progressive disclosure

/**
 * The output format the caller asked for, resolved from PARSED argv.
 *
 * One policy, two callers: the format middleware applies it once a command
 * parses, and the parse-time failure handler applies it when parsing fails.
 * They used to disagree — the failure path re-scanned the raw tokens (any
 * `--json` anywhere, first `--format` match, no option termination, no values
 * consumed by string options, no `--no-` negation), so the stream and the shape
 * of a failure depended on which layer rejected the command instead of on the
 * command line the caller typed.
 *
 * Precedence is the middleware's, unchanged: the shortcut flags beat `--format`,
 * and among the shortcuts the one applied last wins
 * (tsv > csv > markdown > styled > quiet > json).
 */
export function resolveRequestedFormat(argv) {
  if (!argv) return '';
  if (argv.tsv) return 'tsv';
  if (argv.csv) return 'csv';
  if (argv.markdown) return 'markdown';
  if (argv.styled) return 'styled';
  if (argv.quiet) return 'quiet';
  if (argv.json) return 'json';
  return typeof argv.format === 'string' ? argv.format : '';
}

/**
 * Parent commands owned by another change. The adapter's discovery fallback
 * (which gives a handler-less parent its child list instead of a silent exit 0)
 * is skipped for these families so their own fix owns the behavior.
 */
const DISCOVERY_OWNED_ELSEWHERE = new Set(['auth', 'perf', 'skill', 'groupmembers', 'grouproles']);

import { validateReadQuery, assertWriteQuery } from './query-validate.js';

export const WRAPPED_HANDLER = Symbol('jsn.wrappedHandler');

function wrap(handler) {
  const wrapped = async (argv) => {
    try {
      const app = argv.app;
      if (!app) {
        process.stderr.write('Error: App context not initialized.\n');
        process.exit(1);
      }
      if (argv.impersonate !== undefined) await confirmImpersonatedWrite(app, argv);
      const caps = collectCapabilities().get(argv._?.[0]) || {};
      app.queryValidation = null;
      if (((typeof argv.query === 'string' && argv.query.trim()) || caps.filteredMutationSubcommands?.includes(argv._?.[1]))
        && !caps.noInstance && caps.encodedQuery !== false) {
        const options = { table: queryTable(caps, argv), query: argv.query, refresh: argv['refresh-metadata'] };
        app.queryValidation = await (isMutationCommand(argv) ? assertWriteQuery : validateReadQuery)(app, options);
      }
      if (argv.impersonate === undefined) {
        await app.guardMutationContext(argv);
        forceConfirms(argv, app.mutationContext);
        if (argv.elevate === undefined) await handler(argv, app);
        else await runElevated(app, argv, () => handler(argv, app));
      } else {
        // A record write to a sys_metadata table is customization; ancestry is read as the real user, since the target may not read sys_db_object.
        if (await writesCustomization(app.sdk, argv)) throw errUsageHint(`"jsn ${argv._.join(' ')}" cannot run with --impersonate: it writes customization, which would be captured in that user's update set.`, 'Make customization changes as yourself; --impersonate writes ordinary records.');
        forceConfirms(argv);
        await runImpersonated(app, argv.impersonate.trim(), () => handler(argv, app));
      }
    } catch (err) {
      // All error rendering goes through the unified renderer in
      // src/errors.js — exit codes, stream choice, and the JSON envelope
      // for confirmation_required live there, not here.
      // argv._ holds only the command words; the identifier is the last word the user gave.
      const identifier = argv._positionals?.at(-1) || argv.id || argv.name || argv.sysID || '';
      // Return, never process.exit: exiting cut a piped envelope at 64 KiB, and after a request it aborts Node 23 to 26.6
      // on Windows with a libuv assertion (nodejs/node#56645). The process ends once the loop drains, as on success.
      process.exitCode = writeError(err, { app: argv.app, argv, identifier });
    }
  };
  wrapped[WRAPPED_HANDLER] = true;
  return wrapped;
}

function applyOut(app, argv) {
  if (argv.out === '-') app.output.fullRequested = true;
  if (argv.out === undefined || argv.out === '-') return;
  const refusal = outFileRefusal(argv);
  if (refusal) guardExit(argv, { code: 'usage', message: refusal, hint: 'Nothing was sent. Name a new file in an existing directory, for example: --out rows.json' });
  app.output.setOutFile(argv.out);
  process.once('exit', code => {
    if (code || app.output.outSaved) return;
    process.stderr.write(`Error: nothing was saved to ${argv.out}; this command printed no result that --out can save.\n`);
    process.exitCode = 1;
  });
}

// An unreadable config must not make the tool undescribable. Help, version and the
// documentation reader never need the instance profiles a corrupt file would hold;
// every other command still stops before dispatch. Resolution goes through the same
// command-path finder the adapter dispatches with, so leading global flags (--json,
// --format=json) cannot hide the command. Docs and version have no config-writing
// operation, so none of their handlers can slip past the refusal above.
function configIndependentInvocation(raw, cliInstance) {
  // `help` is not a registered command: the adapter special-cases it as the
  // first word, so match that one structural token rather than scanning argv.
  if (raw[0] === 'help') return true;
  let resolved;
  try { resolved = cliInstance._findPath(raw); } catch { return false; }
  const { path, commandArgs } = resolved;
  // Help at any node is answered before dispatch, whatever the leading flags.
  if (commandArgs.includes('--help') || commandArgs.includes('-h')) return true;
  // The root --version flag is only answered without a command path.
  if (!path.length) return commandArgs.includes('--version') || commandArgs.includes('-V');
  // Docs and the version subcommand never read the profiles a corrupt file
  // would hold. Every operational and config-writing family is refused.
  return path[0]?.name === 'docs' || path[0]?.name === 'version';
}

export function buildCLI() {
  let cfg, configError;
  try { cfg = loadConfig(); } catch (err) {
    if (err?.code !== CodeUsage) throw err;
    configError = err;
    cfg = createConfig();
  }
  const app = new App(cfg);
  // A bad default is reported, not refused: stdout keeps the auto format a --json caller expects.
  if (cfg.format && !resolveFormat(cfg.format)) process.stderr.write(`Warning: ${cfg.sources.format === 'env' ? 'SERVICENOW_FORMAT' : `"format" in ${cfg.sources.format === 'local' ? localConfigPath() : globalConfigPath()}`} is ${JSON.stringify(cfg.format)}, which is not an output format; using auto. Use one of ${FORMATS.join(', ')}.\n`);

  const cliInstance = yargs(hideBin(process.argv))
    .scriptName('jsn')
    .usage('Usage: jsn <command> [options]')
    .middleware([
      // Attach App instance to every command
      (argv) => {
        argv.app = app;
      },
      // Resolve the HTTP budget once: --timeout > JSN_HTTP_TIMEOUT > defaults.
      // Validated here so a bad value is a usage error, never a silent fallback.
      // A command that declares its own --timeout (a poll or script budget)
      // keeps it: the flag is not the HTTP knob there, so only the env applies.
      (argv) => {
        let ownsTimeout;
        try {
          ownsTimeout = cliInstance._findPath(hideBin(process.argv))
            .path.some(node => node.options.has('timeout'));
        } catch { ownsTimeout = false; }
        try {
          const resolved = resolveHttpTimeout(ownsTimeout ? undefined : argv.timeout);
          app.setHttpTimeout(resolved ? resolved.ms : undefined);
        } catch (err) {
          // Only a rejected VALUE is a usage error; a real bug must surface.
          if (err?.code !== 'usage_error') throw err;
          guardExit(argv, { code: err.code, message: err.message, hint: err.hint });
        }
      },
    ])
    .options({
      'refresh-metadata': { type: 'boolean', describe: 'Refresh query metadata instead of reusing the five-minute cache' },
      'all-commands': { type: 'boolean', describe: 'Show the full command list, including admin and developer tools' },

      'expect-scope': { type: 'string', description: 'Intended customization scope, exact scope/name or sys_id' },
      'expect-update-set': { type: 'string', description: 'Intended in-progress capture set, exact name or sys_id' },
      'expect-domain': { type: 'string', description: 'Intended domain; refuses writes when effective domain cannot be proven' },
      force: {
        type: 'boolean',
        description: 'Approve a Global + Default write, only after user approval; also confirms like --yes, so a command that previews without --yes writes',
      },
      instance: {
        type: 'string',
        description: 'ServiceNow instance URL',
        alias: 'i',
      },
      profile: {
        type: 'string',
        description: 'Configuration profile to use',
        alias: 'p',
      },
      format: {
        type: 'string',
        description: 'Output format: auto, json, markdown, styled, quiet, csv, tsv',
        choices: FORMATS,
      },
      json: {
        type: 'boolean',
        description: 'Output in JSON format (shortcut for --format=json)',
      },
      csv: {
        type: 'boolean',
        description: 'CSV output for compact, flat record lists',
      },
      tsv: {
        type: 'boolean',
        description: 'TSV output for compact, tab-separated record lists',
      },
      get: {
        alias: 'select',
        type: 'string',
        description: 'Extract a JSON path from the output envelope (e.g. --get "data.records.0.number"); no jq needed',
      },
      quiet: {
        type: 'boolean',
        description: 'Output only data, no envelope (shortcut for --format=quiet)',
        alias: 'S',
      },
      verbose: { type: 'boolean', description: 'Keep machine-output coaching and pretty-print JSON' },
      out: { type: 'string', description: 'Save the result to this new file and print a short summary; "-" prints it all' },
      full: { type: 'boolean', description: 'On a create or update, print the whole record and every check instead of the id, the fields set or changed, the update set and any warnings' },
      raw: { type: 'boolean', description: 'Print extracted strings without JSON quotes' },
      'include-reference-links': { type: 'boolean', description: 'Include Table API reference links on reads' },
      impersonate: { type: 'string', description: 'Run this command as another user (user_name or sys_id) on a private session' },
      'impersonate-writes': { type: 'boolean', description: 'Allow a write under --impersonate once your user has approved it' },
      elevate: { type: 'string', description: 'Hold an elevated role, such as security_admin, for this command only; it is turned off afterwards' },
      'elevate-yes': { type: 'boolean', description: 'Allow --elevate without asking, once your user has approved it' },
      timeout: {
        type: 'string',
        description: 'HTTP request budget in seconds for REST and auth requests (default 60; env JSN_HTTP_TIMEOUT); commands with their own --timeout keep that meaning',
      },
      styled: {
        type: 'boolean',
        description: 'Force styled output even when piped',
      },
      markdown: {
        type: 'boolean',
        description: 'Output in Markdown table format',
      },
    })
    .middleware([
      // Apply format option overrides. The resolution lives in
      // resolveRequestedFormat so the parse-time failure path applies the
      // identical policy instead of approximating it from raw tokens.
      (argv) => {
        app.output.verbose = argv.verbose === true;
        app.output.raw = argv.raw === true;
        app.output.fullRequested = argv.full === true;
        const requested = resolveRequestedFormat(argv);
        if (requested) {
          argv.format = requested;
          app.output.setFormat(requested);
        }
        if (argv.get) {
          app.output.setJqFilter(argv.get);
          if (!requested || requested === 'auto') {
            app.output.setFormat('json');
            argv.format = 'json';
          }
        }
        // A command with its own --out keeps its meaning.
        if (!cliInstance._findPath(hideBin(process.argv)).path.some(node => node.options.has('out'))) applyOut(app, argv);
      },
      // MCP startup errors belong on stderr even if a client passed --json;
      // stdout is the protocol transport once the server starts.
      (argv) => {
        if (argv._?.[0] === 'mcp') app.output.setFormat('styled');
      },
      // --profile / --instance resolve through the SESSION (src/session.js).
      // resolveSession is pure; applySession is the ONLY place cfg.activeProfile
      // / app._overrideInstance change — no more argv._overrideInstance mirror
      // or duplicated --instance branches across middlewares.
      (argv) => {
        try {
          // Commands the mutation guard skips (auth, setup) pick their own profile for an instance argument.
          const cmd = (argv._[0] || '').toString();
          const session = resolveSession(argv, cfg, { matchInstance: Boolean(cmd) && !(noInstanceCommands().has(cmd) && !isMutationCommand(argv)) });
          if (session.unknownProfile) {
            guardExit(argv, {
              code: 'unknown_profile',
              message: `Unknown profile "${session.unknownProfile}"`,
              hint: 'Run "jsn auth status" to list profiles.',
            });
          }
          app._authArgv = argv;
          applySession(app, session);
          if (app.sdk) app.sdk.includeReferenceLinks = argv.includeReferenceLinks === true;
        } catch (err) {
          guardExit(argv, { code: err.code || 'usage', message: err.message, hint: err.hint });
        }
        const pinViolation = mcpPinViolation(app.session);
        if (pinViolation) {
          guardExit(argv, {
            code: 'mcp_profile_mismatch',
            message: pinViolation,
            hint: 'Restart jsn mcp with the intended --profile. MCP tool input cannot change the pinned profile, instance or permissions.',
          });
        }
      },
      // Guard mutation commands: require an instance, block read-only profiles
      function guardCommand(argv) {
        const cmd = (argv._[0] || '').toString();
        // Skip-list is derived from command capability declarations
        // (noInstance: true), not a hand-maintained name list. A no-instance
        // family's mutation (customizations revert) still needs this guard.
        if (!cmd || (noInstanceCommands().has(cmd) && !isMutationCommand(argv))) {
          return;
        }
        if (app.session?.aiAccess === 'AI:0' && !process.stdin.isTTY) {
          guardExit(argv, {
            code: 'ai_access_denied',
            message: `Profile "${app.session.profileName}" is set to AI:0 (human-only). Non-interactive access is blocked.`,
            hint: 'Run this command in an interactive terminal, or ask a person to change the profile AI access level.',
          });
        }
        if (app.session?.aiAccess === 'AI:W' && isExecutionCommand(argv)) {
          guardExit(argv, {
            code: 'ai_access_denied',
            message: `Profile "${app.session.profileName}" is set to AI:W (write-only). Execution commands require AI:X.`,
            hint: `Ask a person to upgrade this profile to AI:X in an interactive terminal:\n  jsn auth modify --profile ${app.session.profileName} --ai-access AI:X`,
          });
        }
        if (isMutationCommand(argv)) {
          try {
            app.requireInstance();
          } catch (err) {
            // requireInstance throws errUsage; format it cleanly (the yargs
            // fail handler re-throws middleware errors, which would print a
            // raw stack trace).
            guardExit(argv, { code: err.code || 'usage', message: err.message, hint: err.hint });
          }
          const operation = operationOf(argv);
          if (app.session?.readOnly === true && !isReadOnlyAllowedCommand(argv)) {
            guardExit(argv, {
              code: 'read_only',
              message: cmd === 'rest' && operation === null
                ? `Profile "${app.session.profileName}" is read-only. Raw REST is blocked on read-only profiles for every method, including GET; use \`jsn records list\` / \`get\` instead.`
                : `Profile "${app.session.profileName}" is read-only. Mutations are blocked.`,
              hint: 'Switch to a write-enabled profile first:\n  jsn auth switch <name>',
            });
          }
          // Workflow preferences gate known JSN operations after the
          // read-only policy (which keeps precedence). --force/--yes cannot
          // bypass this: it is a preference, not a confirmation.
          if (operation) {
            const { preferences, profile } = resolveRuntimePreferences(argv, app.config);
            if (preferences.operations?.[operation] === false) {
              guardExit(argv, {
                code: 'operation_denied',
                message: `${operation} operations are disabled by JSN preferences${profile ? ` for profile "${profile}"` : ''}.`,
                hint: `Re-enable with: jsn preferences set operations.${operation} true${profile ? ` --profile ${profile}` : ''}\nNo request was sent.`,
              });
            }
          }
        }
        // --elevate changes the session the way jsn elevate enable does, so that command's guards apply as well.
        if (argv.elevate !== undefined) guardCommand({ ...argv, _: ['elevate', 'enable'], elevate: undefined });
      },
      (argv) => {
        const refusal = argv.impersonate === undefined ? null : impersonationRefusal(argv);
        if (refusal) guardExit(argv, { code: 'usage', message: `"jsn ${argv._.join(' ')}" cannot run with --impersonate: ${refusal}.`, hint: 'Impersonation runs one instance command as another user, for example: jsn records list --table incident --impersonate abel.tuter' });
        const elevation = argv.elevate === undefined ? null : elevationRefusal(argv);
        if (elevation) guardExit(argv, { code: 'usage', message: `"jsn ${argv._.join(' ')}" cannot run with --elevate: ${elevation}.`, hint: '--elevate holds a role for one instance command, for example: jsn acls create --data <json> --elevate security_admin' });
      },
    ])
    .middleware(async (argv) => {
      // Session (incl. --instance/--profile overrides) was already applied
      // by the middleware above — nothing to re-apply here.
      if (isLocalPreview(argv)) return;
      const cmd = (argv._[0] || '').toString();
      // Daily-check + context-header skip-list is derived from command
      // capability declarations (skipDailyChecks: true).
      const dailySkips = dailyCheckSkipCommands();

      // Daily npm version check (fire-and-forget, non-blocking)
      // Checks npm for newer jsn releases, at most once per 24 hours.
      const skipNpmCheck = dailySkips.has(cmd)
        || process.env.JSN_NO_VERSION_CHECK === '1'
        || argv.json
        || argv.quiet;

      // Auto-check skill on every command (once per 24h, non-blocking)
      const skipSkillCheck = dailySkips.has(cmd)
        || process.env.JSN_NO_SKILL_CHECK === '1'
        || argv['no-skill-check'];
      if (!skipSkillCheck) {
        const skillCacheFile = path.join(globalConfigDir(), '.last-skill-check');
        let shouldCheckSkill = true;
        try {
          const mtime = fs.statSync(skillCacheFile).mtimeMs;
          if (Date.now() - mtime < 86400000) shouldCheckSkill = false;
        } catch {
          // File doesn't exist — check
        }

        if (shouldCheckSkill) {
          try {
            checkSkill();
          } catch {
            // Non-fatal — don't crash the CLI if skill check fails
          }

          try {
            fs.mkdirSync(globalConfigDir(), { recursive: true });
            fs.writeFileSync(skillCacheFile, String(Date.now()), 'utf-8');
          } catch {
            // Non-fatal
          }
        }
      }
      if (!skipNpmCheck) {
        const cacheFile = path.join(globalConfigDir(), `.last-npm-check-${getReleaseChannel()}`);
        let shouldCheck = true;
        try {
          const mtime = fs.statSync(cacheFile).mtimeMs;
          const elapsed = Date.now() - mtime;
          // Only check if >= 24 hours since last check
          if (elapsed < 86400000) shouldCheck = false;
        } catch {
          // File doesn't exist — check
        }

        if (shouldCheck) {
          const version = getVersion();
          checkLatest({ background: true, version }).then(latest => {
            if (latest && version !== latest) {
              process.stderr.write(`\n⚠ jsn ${latest} available (you have ${version}) — run "${getInstallCommand(version)}" to update\n\n`);
            }
          }).catch(() => {});

          // Stamp the cache file (write async, don't block)
          try {
            fs.mkdirSync(globalConfigDir(), { recursive: true });
            fs.writeFileSync(cacheFile, String(Date.now()), 'utf-8');
          } catch {
            // Non-fatal
          }
        }
      }

      // Reads never probe or print runtime context. Writes use the guard result.
    })
    // CONFIGURATION
    .command(deferredFamily('setup', wrap))
    .command(deferredFamily('preferences', wrap))
    .command(deferredFamily('auth', wrap))
    .command(deferredFamily('updatesets', wrap))
    .command(deferredFamily('app', wrap))
    .command(deferredFamily('scopes', wrap))
    .command(deferredFamily('domains', wrap))
    .command(deferredFamily('elevate', wrap))
    // CORE
    .command(deferredFamily('incidents', wrap))
    .command(deferredFamily('changes', wrap))
    .command(deferredFamily('requests', wrap))
    .command(deferredFamily('tasks', wrap))
    .command(deferredFamily('slas', wrap))
    .command(deferredFamily('catalogitems', wrap))
    .command(deferredFamily('cases', wrap))
    // AUTOMATION — Async
    .command(flowsCmd(wrap))
    .command(playbooksCmd(wrap))
    .command(workflowsCmd(wrap))
    .command(accessAnalyzerCmd(wrap))
    .command(deferredFamily('actions', wrap))
    .command(deferredFamily('scriptactions', wrap))
    .command(deferredFamily('scheduledjobs', wrap))
    .command(deferredFamily('schedules', wrap))
    .command(deferredFamily('asyncrules', wrap))
    .command(deferredFamily('triggers', wrap))
    .command(deferredFamily('events', wrap))
    // AUTOMATION — In Memory
    .command(deferredFamily('rules', wrap))
    .command(deferredFamily('decisiontables', wrap))
    .command(deferredFamily('assignments', wrap))
    // AUTOMATION — Inbound
    .command(deferredFamily('scrapi', wrap))
    .command(deferredFamily('email', wrap))
    // AUTOMATION — Outbound
    .command(deferredFamily('notifications', wrap))
    .command(deferredFamily('restmessage', wrap))
    .command(deferredFamily('soapmessages', wrap))
    // ACCESS
    .command(deferredFamily('acls', wrap))
    .command(deferredFamily('b4rules', wrap))
    .command(deferredFamily('roles', wrap))
    .command(deferredFamily('oauthclients', wrap))
    .command(deferredFamily('privileges', wrap))
    .command(deferredFamily('certs', wrap))
    .command(deferredFamily('oidc', wrap))
    .command(deferredFamily('jwt', wrap))
    .command(deferredFamily('usercriteria', wrap))
    .command(deferredFamily('apikeys', wrap))
    .command(deferredFamily('apipolicies', wrap))
    .command(deferredFamily('aliases', wrap))
    .command(deferredFamily('connections', wrap))
    .command(deferredFamily('basicauth', wrap))
    .command(deferredFamily('groups', wrap))
    .command(deferredFamily('groupmembers', wrap))
    .command(deferredFamily('grouproles', wrap))
    .command(deferredFamily('userroles', wrap))
    .command(deferredFamily('users', wrap))
    .command(deferredFamily('userprefs', wrap))
    // USER EXPERIENCE — Shared
    .command(deferredFamily('forms', wrap))
    .command(deferredFamily('lists', wrap))
    .command(deferredFamily('clientscripts', wrap))
    .command(deferredFamily('uipolicies', wrap))
    .command(deferredFamily('datapolicies', wrap))
    .command(deferredFamily('uiactions', wrap))
    .command(deferredFamily('views', wrap))
    .command(deferredFamily('catalogscripts', wrap))
    .command(deferredFamily('cataloguipolicies', wrap))
    // USER EXPERIENCE — Core UI
    .command(deferredFamily('uipages', wrap))
    .command(deferredFamily('uimacros', wrap))
    .command(deferredFamily('pamigration', wrap))
    .command(deferredFamily('listcontrols', wrap))
    .command(deferredFamily('coreuidashboards', wrap))
    // USER EXPERIENCE — Service Portal
    .command(deferredFamily('sppages', wrap))
    .command(deferredFamily('spwidgets', wrap))
    .command(deferredFamily('taxonomy', wrap))
    .command(deferredFamily('portals', wrap))
    // USER EXPERIENCE — Next Experience
    .command(deferredFamily('uxscripts', wrap))
    .command(deferredFamily('uxlists', wrap))
    .command(deferredFamily('uxapplicability', wrap))
    .command(deferredFamily('workspaces', wrap))
    .command(deferredFamily('announcements', wrap))
    .command(deferredFamily('dashboards', wrap))
    .command(deferredFamily('visualizations', wrap))
    .command(deferredFamily('analytics-exports', wrap))
    .command(deferredFamily('pa', wrap))
    .command(deferredFamily('pawidgets', wrap))
    // USER EXPERIENCE — Navigation
    .command(deferredFamily('appmenu', wrap))
    .command(deferredFamily('appmodules', wrap))
    // DATA — DB Schema
    .command(deferredFamily('tables', wrap))
    .command(deferredFamily('columns', wrap))
    .command(deferredFamily('choices', wrap))
    .command(deferredFamily('relationships', wrap))
    // DATA — Shared Code, Transforms, Logs
    .command(deferredFamily('includes', wrap))
    .command(deferredFamily('import', wrap))
    .command(deferredFamily('logs', wrap))
    .command(deferredFamily('properties', wrap))
    // DATA
    .command(deferredFamily('cmdb', wrap))
    .command(deferredFamily('discovery', wrap))
    .command(deferredFamily('cleanup', wrap))
    .command(deferredFamily('knowledge', wrap))
    .command(deferredFamily('records', wrap))
    .command(deferredFamily('reports', wrap))
    .command(deferredFamily('attachments', wrap))
    .command(deferredFamily('transactions', wrap))

    .command(deferredFamily('platform', wrap))
    .command(deferredFamily('aiagents', wrap))
    .command(deferredFamily('mcpservers', wrap))
    .command(deferredFamily('aisearch', wrap))
    .command(deferredFamily('nowassist', wrap))
    .command(deferredFamily('assistants', wrap))
    .command(deferredFamily('ailogs', wrap))
    .command(deferredFamily('vatopics', wrap))
    .command(deferredFamily('snippets', wrap))
    .command(deferredFamily('tickets', wrap))
    .command(deferredFamily('codesearch', wrap))
    // DEVELOPER
    .command(deferredFamily('atf', wrap))
    .command(deferredFamily('scan', wrap))
    .command(deferredFamily('store', wrap))
    .command(deferredFamily('plugins', wrap))
    .command(deferredFamily('compare', wrap))
    .command(subscriptionsCmd(wrap))
    .command(deferredFamily('approvals', wrap))
    .command(skippedUpdatesCmd(wrap))
    .command(perfCmd(wrap))
    .command(customizationsCmd(wrap))
    .command(midserversCmd(wrap))
    .command(deferredFamily('diff', wrap))
    .command(deferredFamily('graphql', wrap))
    .command(deferredFamily('eval', wrap))
    .command(deferredFamily('fixscripts', wrap))
    .command(deferredFamily('rest', wrap))
    .command(deferredFamily('aiux', wrap))
    .command(skillCmd(wrap))
    .command(docsCmd(wrap))
    .command(mcpCmd(wrap, { surface: () => cliInstance, version: getVersion() }))
    .command(versionCmd(wrap))
    .command(deferredFamily('upgrade', wrap))
    .command(deferredFamily('document', wrap))
    .command(deferredFamily('tower', wrap))
    .command(discoverCmd(wrap, (argv) => visibleCommandRegistry(cliInstance.commandRegistry({ details: true }), app.config, argv), isBuiltIn))
    .demandCommand(1, 'You must specify a command')
    .onUnknownCommand(async ({ command, args, preArgs, globalOptions }) => {
      if (dispatchExtension({
        command,
        args,
        profile: typeof globalOptions?.profile === 'string' ? globalOptions.profile : undefined,
      })) return true;
      // Compatibility fallback, not a registered alias: jsn-discover keeps the name.
      if (command !== 'discover') return false;
      process.stderr.write('jsn discover is deprecated; use jsn find instead.\n');
      cliInstance.args = [...preArgs, 'find', ...args];
      await cliInstance.parse();
      return true;
    })
    .onParentDiscovery((argv, { path, subcommands }) => {
      // Reached only for a parent command that declares no default handler of
      // its own (attachments and any future parent) —
      // the adapter used to fall through and exit 0 having printed nothing.
      // Children come from the registry, description included, so this list
      // cannot drift from the registrations the way a hand-written one did.
      if (DISCOVERY_OWNED_ELSEWHERE.has(path[0])) return;
      const canonical = path.join(' ');
      const summary = `jsn ${canonical} — available subcommands.`;
      // Same error boundary as every registered handler (AGENTS.md: handlers go
      // through wrap()). Discovery runs outside any command handler, and the
      // shared extractor throws on a `--get` path that does not resolve — an
      // unwrapped callback rejected parse() into an entry point with no
      // rejection handler, so a missing path printed a Node stack instead of the
      // extraction_not_found envelope.
      return wrap(async () => {
        (argv.app || app).ok({
          command: canonical,
          subcommands,
          _formatted: formatCommandList({
            title: `jsn ${canonical}`,
            commands: subcommands,
            footer: `Run "jsn ${canonical} <command> --help" for details.`,
          }),
        }, { summary });
      })(argv);
    })
    .epilogue(renderTips())
    .option('version', { type: 'boolean', alias: 'V', describe: 'Show the jsn version' })
    .help('help', 'Show help')
    .version(getVersion())
    .strictCommands()
    .strictOptions()
    .fail((msg, err) => {
      if (err) throw err;
      const raw = process.argv.slice(2);
      // A parse-time failure never reaches the format middleware, so resolve the
      // requested format with the adapter's OWN tokenizer (same option specs,
      // option termination, consumed values, repeated options, `--no-`
      // negation) instead of re-scanning raw argv — one policy, one answer for
      // this command line no matter which layer rejects it.
      const formatArgv = cliInstance.parseGlobalOptions(raw);
      app.output.verbose = formatArgv?.verbose === true;
      app.output.raw = formatArgv?.raw === true;
      const requestedFormat = resolveRequestedFormat(formatArgv);
      if (msg === 'You must specify a command') {
        const hasLoneProfile = raw.some((a, i, arr) => {
          if (a !== '--profile' && a !== '-p') return false;
          const next = arr[i + 1];
          return !next || next.startsWith('-');
        });
        if (hasLoneProfile) {
          const cfg = loadConfig();
          const activeName = cfg.activeProfile || cfg.defaultProfile;
          process.stdout.write('Profiles:\n');
          for (const [name, p] of Object.entries(cfg.profiles || {})) {
            const isActive = name === activeName;
            process.stdout.write(`  ${isActive ? '*' : ' '} ${name}  → ${p.instance_url || '(no url)'}\n`);
          }
          process.exit(0);
        }
        // No command is a discovery request, not a failure: the human view
        // stays exactly as it was (exit 0 + grouped help), and an explicit
        // --json gets the same surface as machine-readable data instead of
        // prose that a parser cannot read.
        if (requestedFormat === 'json') {
          app.output.setFormat('json');
          // `--get` is jsn's jq substitute for every JSON shape (AGENTS.md), so
          // the root discovery envelope honours it too: extract when the path
          // resolves, and fail with the structured envelope when it does not,
          // instead of always dumping the whole envelope.
          if (typeof formatArgv?.get === 'string' && formatArgv.get) {
            app.output.setJqFilter(formatArgv.get);
          }
          applyOut(app, { ...formatArgv, app });
          const { commands } = visibleCommandRegistry(cliInstance.commandRegistry(), loadConfig(formatArgv), formatArgv);
          try {
            app.ok({ commands }, {
              summary: `${commands.length} registered commands — run "jsn <command> --json" for a command's subcommands.`,
            });
          } catch (discoveryError) {
            exitWithError(discoveryError, { app });
          }
          // Return, never process.exit: a pipe takes stdout asynchronously, and exiting here cut the surface at 64 KiB.
          return;
        }
        // Human terminals always get the compact local home. Machine and
        // non-interactive discovery retain their existing reference output.
        const config = loadConfig(formatArgv);
        const welcome = maybeShowHome({ argv: formatArgv, requestedFormat, cfg: config });
        if (!welcome) {
          const registry = visibleCommandRegistry(
            cliInstance.commandRegistry({ summaries: true, shallow: true }), config, formatArgv);
          process.stdout.write(renderHelp(config, registry, { full: formatArgv?.allCommands === true, extensions: extensionNames() }) + '\n');
        }
        return;
      }
      // Every other failure here (unknown command, missing required argument,
      // invalid choice/number) is a usage failure. Route it through the same
      // renderer as handler and guard failures: exit 2, and the documented
      // error envelope on stdout when the caller is in JSON mode. Previously
      // this wrote raw prose to stderr and exited 1, so the exit code and the
      // output shape depended on which layer rejected the command.
      // --get answers in JSON unless a format flag was typed, as the format middleware does once a command parses.
      if (formatArgv?.get && (!requestedFormat || requestedFormat === 'auto')) app.output.setFormat('json');
      else if (requestedFormat) app.output.setFormat(requestedFormat);
      let hint;
      try {
        const path = cliInstance._findPath(raw).path.map((n) => n.name).join(' ');
        hint = `Run "jsn ${path ? `${path} ` : ''}--help" for usage.`;
      } catch {
        hint = 'Run "jsn --help" for the command list.';
      }
      exitWithError(new AppError(CodeUsage, msg, hint), { app });
    });

  // Dispatch reaches a jsn-<name> only when no built-in command or alias takes the name.
  function isBuiltIn(name) { return Boolean(cliInstance._lookup(cliInstance.root.children, name)); }
  function extensionNames() { return listExtensionsOnPath().map((ext) => ext.name).filter((name) => !isBuiltIn(name)); }

  cliInstance.rootHelpRenderer = () => {
    const options = cliInstance.parseGlobalOptions(process.argv.slice(2));
    // With a corrupt config the only way to reach root help is the bypass above,
    // so render the registry against the empty config instead of re-reading it.
    const config = configError ? app.config : loadConfig(options);
    const registry = visibleCommandRegistry(
      cliInstance.commandRegistry({ summaries: true, shallow: true }), config, options);
    return renderHelp(config, registry, { full: options?.allCommands === true, extensions: extensionNames() });
  };

  // The capability registry is fully populated now that every command
  // factory has run — generate the mutation guard's path list.
  refreshMutationCommands();

  // A client launches `jsn mcp` with piped stdout, where the ordinary error
  // renderer chooses JSON. Startup failures must not put a CLI envelope on the
  // MCP transport before initialize; route them as human diagnostics on stderr.
  let isMcpInvocation = false;
  try {
    isMcpInvocation = cliInstance._findPath(process.argv.slice(2)).path[0]?.name === 'mcp';
    if (isMcpInvocation) app.output.setFormat('styled');
  } catch { /* path resolution failure keeps the normal renderer */ }

  // A config file that will not parse stops every command except the surfaces that
  // never use it: help, version and docs. Normal operations and every config write
  // still refuse before dispatch, and the file is never read as "no profiles".
  if (configError && !configIndependentInvocation(process.argv.slice(2), cliInstance)) {
    const requested = resolveRequestedFormat(cliInstance.parseGlobalOptions(process.argv.slice(2)));
    if (requested && !isMcpInvocation) app.output.setFormat(requested);
    exitWithError(configError, { app });
  }
  return cliInstance;
}

// Run if invoked directly (bin/jsn.js calls cli.parse())
export const cli = buildCLI();

export { cancelBackgroundChecks } from './commands/version.js';
export { impersonating } from './impersonation.js';
export { elevating } from './elevation.js';
