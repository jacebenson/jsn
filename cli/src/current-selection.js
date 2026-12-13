// Read-only: the selection the customization-write guard checks, and whether a write would pass it.
import { readWriteContext } from './intended-context.js';
import { readEffectiveApplication, readEffectiveUpdateSet } from './context.js';
import { quoteShellArg } from './helpers.js';

export async function showCurrentSelection(_argv, app) {
  app.requireInstance();
  const context = await readWriteContext(app.sdk);
  const [sessionApp, sessionSet] = await Promise.allSettled([readEffectiveApplication(app.sdk), readEffectiveUpdateSet(app.sdk)]);
  const { scope, application_id: scopeId, update_set: set, user } = context;
  const problems = [];
  if (scopeId !== set.application_id) problems.push(`Update set "${set.name}" belongs to another application (${set.application_id}) than scope ${scope}. Select a set in this scope with jsn updatesets set, or its scope with jsn scopes set.`);
  if (!['in progress', 'in_progress'].includes(set.state.toLowerCase())) problems.push(`Update set "${set.name}" is ${set.state}, so it cannot capture a write. Create or select an in-progress set with jsn updatesets create or jsn updatesets set.`);
  const unread = [sessionApp, sessionSet].find(result => result.status === 'rejected');
  if (unread) problems.push(`The session picker could not be read (${unread.reason?.message}), so the session selection is unproven.`);
  else if (sessionApp.value.sys_id !== scopeId || sessionSet.value.sys_id !== set.sys_id) problems.push(`The session picker shows scope ${sessionApp.value.sys_id} and update set ${sessionSet.value.sys_id}, not the saved selection. Select it again with jsn updatesets set.`);
  const approvalRequired = scope.toLowerCase() === 'global' && set.name.toLowerCase() === 'default';
  // Every scope has a set named Default, so only its sys_id names one exactly.
  const expect = ['--expect-scope', scope, '--expect-update-set', set.name.toLowerCase() === 'default' ? set.sys_id : set.name];
  const data = {
    scope, scope_sys_id: scopeId,
    update_set: { name: set.name, sys_id: set.sys_id, state: set.state, application: set.application_id },
    user: user.user_name,
    session: { scope_sys_id: sessionApp.value?.sys_id ?? null, update_set_sys_id: sessionSet.value?.sys_id ?? null },
    writes_ready: problems.length === 0, approval_required: approvalRequired, problems,
    ...(problems.length ? {} : { expect_flags: expect }),
  };
  const writes = problems.length ? problems.map(problem => `Refused: ${problem}`)
    : [`If the task intends this selection, pass ${expect.map(quoteShellArg).join(' ')}${approvalRequired ? ', and --force only after the user approves this exact write (Global + Default)' : ''}.`];
  const lines = [
    `Scope:      ${scope} (${scopeId})`,
    `Update set: ${set.name} (${set.sys_id}), ${set.state}`,
    `User:       ${user.user_name}`,
    ...writes.map((line, index) => `${index ? '            ' : 'Writes:     '}${line}`),
  ];
  Object.defineProperty(data, '_formatted', { value: lines.join('\n'), enumerable: false });
  app.ok(data, { summary: `Scope ${scope}; update set "${set.name}" (${set.state})` });
}

// The same reader under both families; only updatesets carries the task phrase, so find lists it once.
export const currentSelectionCommand = (wrap, family) => ({
  command: 'current',
  describe: family === 'scopes'
    ? 'Show the current application scope and capture set (read-only), and whether a customization write would pass the context check'
    : 'Show the current application scope and update set (read-only), and whether a customization write would pass the context check',
  ...(family === 'scopes' ? {} : { discoveryTasks: [{
    phrases: ['current update set and scope', 'which update set am I in', 'which update set is current', 'current scope and update set'],
    args: [], description: 'Show the current scope and update set without changing them, and the --expect-* flags a write in them needs',
  }] }),
  handler: wrap(showCurrentSelection),
});
