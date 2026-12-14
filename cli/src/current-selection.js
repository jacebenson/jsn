// Read-only: the selection the customization-write guard checks, and what it would refuse.
// Intended values still come from the task: this names the selection, never flags to copy.
import { readWriteContext } from './intended-context.js';
import { readEffectiveApplication, readEffectiveUpdateSet } from './context.js';
import { needsApproval, selectionProblems } from './mutation-context.js';

export async function showCurrentSelection(_argv, app) {
  app.requireInstance();
  const context = await readWriteContext(app.sdk);
  const [sessionApp, sessionSet] = await Promise.allSettled([readEffectiveApplication(app.sdk), readEffectiveUpdateSet(app.sdk)]);
  const { scope, application_id: scopeId, update_set: set, user } = context;
  const unread = [sessionApp, sessionSet].find(result => result.status === 'rejected');
  // Each of these is fixed by selecting another set; read-only and an unread picker are not.
  const selection = [
    ...selectionProblems(context),
    ...(!unread && (sessionApp.value.sys_id !== scopeId || sessionSet.value.sys_id !== set.sys_id) ? ['Effective session context differs from the selected preferences.'] : []),
    ...(needsApproval(context) ? ['Mutation in Global scope + Default update set requires explicit approval for each write.'] : []),
  ];
  const problems = [
    ...(app.session?.readOnly === true ? [`Profile "${app.session.profileName}" is read-only. Mutations are blocked.`] : []),
    ...(unread ? [`The session picker could not be read (${unread.reason?.message}), so the effective session context is unknown.`] : []),
    ...selection,
  ];
  const data = {
    scope, scope_sys_id: scopeId,
    update_set: { name: set.name, sys_id: set.sys_id, state: set.state, application: set.application_id },
    user: user.user_name,
    session: { scope_sys_id: sessionApp.value?.sys_id ?? null, update_set_sys_id: sessionSet.value?.sys_id ?? null },
    writes_ready: problems.length === 0, approval_required: needsApproval(context), problems,
  };
  const writes = problems.length
    ? [...problems.map(problem => `Refused: ${problem}`), ...(selection.length ? ['Select a dedicated in-progress set with jsn updatesets set "<name>" (it selects its scope too), then check again.'] : [])]
    : ['The context check passes when --expect-scope and --expect-update-set from the task name this selection.'];
  const lines = [
    `Scope:      ${scope} (${scopeId})`,
    `Update set: ${set.name} (${set.sys_id}), ${set.state}`,
    `User:       ${user.user_name}`,
    ...writes.map((line, index) => `${index ? '            ' : 'Writes:     '}${line}`),
  ];
  Object.defineProperty(data, '_formatted', { value: lines.join('\n'), enumerable: false });
  app.ok(data, { summary: `Scope ${scope}; update set "${set.name}" (${set.state})` });
  // A picker that answered with an error or nothing readable is not a checked selection.
  if (unread) process.exitCode = 1;
}

// The same reader under both families; only updatesets carries the task phrase, so find lists it once.
export const currentSelectionCommand = (wrap, family) => ({
  command: 'current',
  describe: family === 'scopes'
    ? 'Show the current application scope and capture set (read-only), and what the customization-write context check would refuse'
    : 'Show the current application scope and update set (read-only), and what the customization-write context check would refuse',
  ...(family === 'scopes' ? {} : { discoveryTasks: [{
    phrases: ['current update set and scope', 'which update set am I in', 'which update set is current', 'current scope and update set'],
    args: [], description: 'Show the current scope and update set without changing them, and whether a customization write would pass the context check',
  }] }),
  handler: wrap(showCurrentSelection),
});
