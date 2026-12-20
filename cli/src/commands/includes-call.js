// `includes call`: run one method of a stored Script Include and print what it returned,
// through the background-script path and the guards `fixscripts run` uses.
import { randomBytes } from 'node:crypto';
import { buildCallScript, checkMethodName, parseCallArgs, readCallOutput, returnedText } from '../includes-call.js';
import { AppError, CodeAPI, CodeUsage, errUsage, guardExit } from '../errors.js';
import { assertMutationScope } from '../intended-context.js';
import { buildRerunCommand } from '../helpers.js';
import { getRecord } from '../records-engine.js';
import { unwrapSysId } from '../resolve-record.js';
import { DEFAULT_TIMEOUT, runInterruptible } from './fixscript-run.js';

const EPILOGUE = [
  'Without --yes, reads the Script Include and shows the script that would run, without running it. With --yes, creates the class with no arguments in the Script Include\'s own scope, calls the method with --args and prints what it returned, its type and anything the script printed. A method on the class itself, or on a plain object, is called there.',
  'jsn cannot tell whether a method writes, so every call is treated as a customization write: it is refused on a read-only profile, needs --expect-scope and --expect-update-set, and the Script Include\'s scope must be that scope. What it writes can be previewed for undoing with jsn eval rollback <execution>.',
  'jsn cancels the call on the instance after --timeout seconds or on Ctrl-C. Past five minutes ServiceNow\'s load balancer drops the request, after which jsn can neither report on nor cancel it.',
  'Arguments are JSON values, so a method that wants a GlideRecord or reads request parameters (AbstractAjaxProcessor) needs jsn eval or an ATF test.',
  'Example: jsn includes call MyUtil getOwner --args \'["INC0010001"]\' --expect-scope global --expect-update-set "My fix" --yes',
].join('\n');

export const checkCall = argv => {
  checkMethodName(argv.method);
  parseCallArgs(argv.args);
  if (!(Number.isInteger(argv.timeout) && argv.timeout >= 1 && argv.timeout <= 86400)) throw errUsage('--timeout must be a whole number of seconds from 1 to 86400. Nothing was run.');
};

const usageGuard = argv => {
  try { checkCall(argv); } catch (error) { guardExit(argv, { code: CodeUsage, message: error.message }); }
};

function callFailure({ answer, printed }, { name, method }, execution) {
  const label = `${name}.${method}`;
  const [message, hint] = {
    not_defined: [`${name} is not defined where its Script Include runs: ${answer?.message}. The method was not called.`, 'The class in the script must have the same name as the Script Include.'],
    create_threw: [`new ${name}() failed, so ${method} was not called: ${answer?.message}`, 'jsn creates the class with no arguments; one that needs them can be called with jsn eval.'],
    no_method: [`${name} has no method ${method}, so no method was called; ${name} itself was loaded.`, answer?.methods?.length ? `Its methods: ${answer.methods.join(', ')}` : ''],
    threw: [`${label} threw: ${answer?.message}`, ''],
  }[answer?.status] || [`The script ran but sent back no readable answer, so whether ${label} finished is not known. Check what it writes before calling it again.`, ''];
  const undo = execution ? `Anything it wrote is kept; preview undoing it with: jsn eval rollback ${execution}` : '';
  return new AppError(CodeAPI, `${message}${printed ? `\nScript output:\n${printed}` : ''}`, [hint, undo].filter(Boolean).join('\n'));
}

const withText = (data, text) => Object.defineProperty(data, '_formatted', { value: text, enumerable: false });

export const withIncludeCall = (command, wrap) => {
  const originalBuilder = command.builder;
  command.builder = yargs => originalBuilder(yargs).command({
    command: 'call <identifier> <method>',
    describe: 'Call a Script Include method and print what it returned; preview by default',
    discoveryTasks: [{ phrases: ['call script include', 'run script include method'], args: [], description: 'Preview calling a Script Include method; --yes calls it' }],
    builder: y => y.strict()
      // Checked before the write-context guard, as fixscripts run does, so a bad value reads nothing.
      .middleware(usageGuard)
      .positional('identifier', { type: 'string', describe: 'Script Include name, API name (x_acme.MyUtil) or sys_id' })
      .positional('method', { type: 'string', describe: 'Method name' })
      .option('args', { type: 'string', default: '[]', describe: 'The arguments as a JSON array, one item per parameter' })
      .option('yes', { type: 'boolean', default: false, describe: 'Call it; without --yes, preview only' })
      .option('timeout', { type: 'number', default: DEFAULT_TIMEOUT, describe: 'Seconds to wait before jsn cancels the script on the instance (Ctrl-C cancels it too)' })
      .epilogue(EPILOGUE),
    handler: wrap(async (argv, app) => {
      app.requireInstance();
      const { method } = argv, args = parseCallArgs(argv.args);
      const record = await getRecord(app.sdk, { table: 'sys_script_include', identifier: argv.identifier, matchField: argv.identifier.includes('.') ? 'api_name' : 'name', resource: 'Script Include', fields: ['name', 'api_name', 'active', 'sys_scope'], displayValue: 'false', partial: false, fieldOption: null });
      const sysId = unwrapSysId(record), { name } = record;
      // A Global record can store an empty sys_scope; the verified context names it 'global'.
      const scope = record.sys_scope?.value ?? (record.sys_scope || 'global');
      assertMutationScope(app.mutationContext, scope, 'Script Include');
      if (record.active !== 'true') throw errUsage(`Script Include ${name} (${sysId}) is not active, so the platform does not load it. Nothing was run.`);
      // Unpredictable, so nothing the method prints can pass for its answer.
      const marker = `JSN_INCLUDES_CALL_${randomBytes(8).toString('hex')}:`;
      const script = buildCallScript({ name, method, args, marker });
      const plan = { include: { sys_id: sysId, name, api_name: record.api_name, scope }, method, args, timeout: argv.timeout };
      if (!argv.yes) {
        const context = [['--expect-scope', argv.expectScope], ['--expect-update-set', argv.expectUpdateSet]].filter(([, value]) => value).flat();
        const cmd = buildRerunCommand(argv, { rerun: ['includes', 'call', sysId, method, '--args', JSON.stringify(args), '--timeout', String(argv.timeout), ...context, '--yes'] });
        const summary = `Dry run: would call ${name}.${method} with ${args.length} argument(s) in its own scope; nothing was run`;
        return app.ok(withText({ ...plan, dry_run: true, script }, `${summary}\n\n${script}`), { summary, breadcrumbs: [{ action: 'call', cmd, description: 'Call this method' }] });
      }
      const { output, execution_id: execution } = await runInterruptible(app.sdk, script, scope, { timeout: argv.timeout, finished: new RegExp(`${marker}\\{`) }, 'Script Include call');
      const result = readCallOutput(output, marker);
      if (result.answer?.status !== 'returned') throw callFailure(result, { name, method }, execution);
      const { returned } = result.answer, text = returnedText(returned);
      const summary = `${name}.${method} returned ${returned.type === 'undefined' ? text : `a value of type ${returned.type}`}`;
      app.ok(withText({ ...plan, returned, output: result.printed, execution }, [summary, text, ...(result.printed ? [`Script output:\n${result.printed}`] : [])].join('\n\n')), {
        summary,
        breadcrumbs: execution ? [{ action: 'rollback', cmd: `jsn eval rollback ${execution}`, description: 'Preview undoing anything this call wrote' }] : [],
      });
    }),
  });
  return command;
};
