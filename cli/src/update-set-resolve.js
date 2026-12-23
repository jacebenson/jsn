// `jsn updatesets resolve`: record one decision, made by a person, about one preview problem.
//
// ServiceNow decides a problem through the "Accept remote update" and "Skip remote update" actions on its
// form; the Table API does not keep a written status. jsn reads the chosen action from the instance, only
// when the problem itself offers it, and runs its script as it is, as `jsn events reprocess` does with the
// action on sysevent. What the script says is not trusted: the problem and the update's proposed action
// are read back. Commit makes the same check of every skipped problem before it starts.

import { AppError, CodeAPI, errNotFound, errUsage } from './errors.js';
import { listPreviewProblems, normalizePreviewProblem, PREVIEW_PROBLEM_TABLE, problemLine } from './update-set-apply.js';

const MARKER = 'JSN_PREVIEW_RESOLVE_RESULT:', SYS_ID = /^[0-9a-f]{32}$/i, UPDATE_CHUNK = 100, PROPOSED_LIMIT = 500;
const DECISIONS = {
  skip: { action: 'Skip remote update', statuses: ['skipped', 'skip_collision'], proposed: ['skip', 'skip_collision'], effect: name => `Commit leaves "${name}" out, so this instance keeps what it has now.` },
  accept: { action: 'Accept remote update', statuses: ['ignored'], proposed: ['commit'], effect: name => `Commit applies the update set's version of "${name}" to this instance, despite the problem.` },
};
const raw = value => String(value?.value ?? value ?? '');
const query = (text, fields) => new URLSearchParams({ sysparm_query: text, sysparm_limit: '50', ...(fields ? { sysparm_fields: fields, sysparm_display_value: 'false' } : { sysparm_display_value: 'all' }) });

/** Which decision was asked for, checked before any request. */
export function readDecision({ problem, skip, accept, yes, force }) {
  if (!problem) {
    if (skip || accept || yes || force) throw errUsage('Name one problem to resolve: jsn updatesets resolve <set> <problem sys_id> --skip (or --accept). jsn decides one problem at a time.');
    return null;
  }
  if (!SYS_ID.test(problem)) throw errUsage('Pass the problem as its 32-character sys_id, from: jsn updatesets resolve <set>');
  if (Boolean(skip) === Boolean(accept)) throw errUsage('Pass --skip (keep what this instance has) or --accept (take the update set\'s version), and only one of them.');
  return skip ? 'skip' : 'accept';
}

const readProblem = async (sdk, setID, problemID) => (await sdk.listStrict(PREVIEW_PROBLEM_TABLE, query(`sys_id=${problemID}^remote_update_set=${setID}`)))[0];

const readProposed = async (sdk, problem) => (await sdk.listStrict('sys_update_preview_xml', query(`remote_update=${problem.remote_update_id}`, 'sys_id,proposed_action'))).map(update => raw(update.proposed_action));
/** What the preview says commit will do with the update; a recorded status alone does not decide that. */
function checkProposed(decision, { sys_id, status, remote_update }, actions) {
  if (actions.length && actions.every(value => DECISIONS[decision].proposed.includes(value))) return actions[0];
  throw new AppError(CodeAPI, `Problem ${sys_id} reads "${status}", but the preview says commit will ${actions.length ? `"${actions.join('", "')}"` : 'do something jsn could not read'} for "${remote_update}".`, 'Check the update in ServiceNow before committing the set.');
}

/**
 * Refuse a commit when a problem reads skipped but the preview does not leave its update out. ServiceNow's own skip
 * sets both; a status written straight to the problem sets only the first, and commit then applies the update.
 */
export async function assertSkipsHold(sdk, { problems }) {
  const skipped = problems.filter(problem => DECISIONS.skip.statuses.includes(problem.status)), actions = new Map();
  const updates = [...new Set(skipped.map(problem => problem.remote_update_id).filter(Boolean))];
  for (let at = 0; at < updates.length; at += UPDATE_CHUNK) {
    const rows = await sdk.listStrict('sys_update_preview_xml', new URLSearchParams({ sysparm_query: `remote_updateIN${updates.slice(at, at + UPDATE_CHUNK).join(',')}`, sysparm_fields: 'remote_update,proposed_action', sysparm_display_value: 'false', sysparm_limit: String(PROPOSED_LIMIT) }));
    if (rows.length >= PROPOSED_LIMIT) throw errUsage('Refusing to commit: the list of what commit would do with the skipped updates is truncated. Review and commit this set in ServiceNow; jsn cannot establish that every skipped update is left out.');
    for (const row of rows) actions.set(raw(row?.remote_update), [...(actions.get(raw(row?.remote_update)) || []), raw(row?.proposed_action)]);
  }
  const wrong = skipped.map(problem => ({ problem, proposed: actions.get(problem.remote_update_id) || [''] })).filter(({ proposed }) => !proposed.every(value => DECISIONS.skip.proposed.includes(value)));
  if (!wrong.length) return;
  const lines = wrong.slice(0, 10).map(({ problem, proposed }) => `${problemLine(problem)}: ${proposed.every(Boolean) ? `commit will "${proposed.find(value => !DECISIONS.skip.proposed.includes(value))}" it` : 'jsn could not read what commit will do with it'}`);
  throw errUsage(`Refusing to commit: ${wrong.length} preview problem(s) read as skipped, but the preview does not show their updates being left out.\n`
    + `${[...lines, ...(wrong.length > 10 ? [`… and ${wrong.length - 10} more`] : [])].join('\n')}\n`
    + [wrong.some(({ proposed }) => proposed.some(Boolean)) && 'Writing a problem\'s status does not skip its update. Have your user set the update\'s Proposed action to Skip in ServiceNow, or preview the set again, which discards every decision on it, and skip each problem with jsn updatesets resolve <set> <problem sys_id> --skip.',
      wrong.some(({ proposed }) => !proposed.every(Boolean)) && 'Where jsn could not read it, check that this account can read sys_update_preview_xml, or review and commit the set in ServiceNow.'].filter(Boolean).join('\n'));
}

/** Everything a person needs before they say yes. Reads only. */
export async function planProblemDecision(sdk, setID, problemID, decision) {
  const row = await readProblem(sdk, setID, problemID);
  if (!row) throw errNotFound('Preview problem of this update set', problemID);
  const problem = normalizePreviewProblem(row), { action: name, statuses, effect } = DECISIONS[decision];
  const plan = { decision, problem, effect: effect(problem.remote_update || problem.description) };
  if (!problem.remote_update_id) throw errUsage(`Problem ${problemID} names no update, so jsn could not check what commit would do with it. Nothing was changed.\nResolve it in ServiceNow.`);
  if (statuses.includes(problem.status)) return { ...plan, decided: true, proposed_action: checkProposed(decision, problem, await readProposed(sdk, problem)) };
  if (problem.status) throw errUsage(`Problem ${problemID} was already decided (${problem.status}). Nothing was changed.\nChange it in ServiceNow, or preview the set again, which discards every decision on it.`);
  const offered = raw(row.available_actions).split(',').filter(id => SYS_ID.test(id));
  const actions = offered.length ? await sdk.listStrict('sys_ui_action', query(`sys_idIN${offered.join(',')}^table=${PREVIEW_PROBLEM_TABLE}^active=true^name=${name}`, 'sys_id,name,script,condition')) : [];
  const script = raw(actions[0]?.script);
  if (actions.length !== 1 || !script.trim()) throw errUsage(`ServiceNow does not offer one active "${name}" action for problem ${problemID} (it offers: ${problem.available_actions || 'nothing'}). Nothing was changed.\nResolve it in ServiceNow.`);
  const others = (await listPreviewProblems(sdk, setID)).problems.filter(other => other.sys_id !== problem.sys_id && other.remote_update_id === problem.remote_update_id);
  // Commit acts on the update, not the problem: a skip on any of its problems leaves it out, and accepting another does not bring it back.
  const proposed = decision === 'accept' ? await readProposed(sdk, problem) : [];
  if (proposed.some(value => !DECISIONS.accept.proposed.includes(value))) {
    throw errUsage(`Accepting problem ${problemID} would not bring "${problem.remote_update}" in: the preview says commit will "${proposed.join('", "')}" it${others.some(other => DECISIONS.skip.statuses.includes(other.status)) ? ', because another problem on it was skipped' : ''}. Nothing was changed.\nSkip this problem too, or preview the set again, which discards every decision on it.`);
  }
  return { ...plan, decided: false, same_update: others, action: { sys_id: raw(actions[0].sys_id), name, script, condition: raw(actions[0].condition) } };
}

/** The action's own script, unchanged, given the problem as `current` and no form `action`, with its own condition checked first. */
const wrapAction = ({ script, condition }, setID, problemID) => [
  'var jsnResult = { status: "not_found" };',
  'function jsnOffered(current) {', condition.trim() ? `return (${condition.trim().replace(/;+$/, '')}\n);` : 'return true;', '}',
  'function jsnDecide(current, action) {', script.replace(/\r\n/g, '\n'), '}',
  '(function () {',
  `  var problem = new GlideRecord("${PREVIEW_PROBLEM_TABLE}");`,
  `  if (!problem.get("${problemID}") || String(problem.getValue("remote_update_set")) !== "${setID}") return;`,
  '  if (problem.getValue("status")) { jsnResult.status = "already_decided"; return; }',
  '  try {',
  '    if (!jsnOffered(problem)) { jsnResult.status = "not_offered"; return; }',
  '    jsnDecide(problem, null); jsnResult.status = "ran";',
  '  } catch (e) { jsnResult = { status: "script_error", error: String(e && e.message ? e.message : e) }; }',
  '})();',
  `gs.print("${MARKER}" + JSON.stringify(jsnResult));`,
].join('\n');
const REFUSED = { not_found: 'it is no longer there', already_decided: 'it was decided in the meantime', not_offered: 'the condition on ServiceNow\'s own action refused it for this account' };

function readResult(output) {
  const line = String(output ?? '').split(/\r?\n/).find(item => item.includes(MARKER));
  try { return JSON.parse(line.slice(line.indexOf(MARKER) + MARKER.length)); } catch { return { error: 'the script printed no result' }; }
}

/** Run the action once, then read what ServiceNow recorded. */
export async function recordProblemDecision(sdk, setID, { decision, problem, action }) {
  const { statuses } = DECISIONS[decision], id = problem.sys_id;
  // A dropped response can follow a write that worked. Only the records settle it.
  let result, thrown;
  try { result = readResult(await sdk.executeScript(wrapAction(action, setID, id), 'global', { finished: /JSN_PREVIEW_RESOLVE_RESULT:\{/ })); } catch (error) { thrown = error; result = { error: error.message }; }
  if (REFUSED[result.status]) throw errUsage(`Problem ${id} was not resolved: ${REFUSED[result.status]}. jsn changed nothing.`);
  const because = result.error ? ` (${result.error})` : '', look = `Look before trying again: jsn updatesets problems ${setID} --include-resolved`;
  let row, actions, remaining;
  try {
    row = await readProblem(sdk, setID, id);
    actions = await readProposed(sdk, problem);
    remaining = await listPreviewProblems(sdk, setID);
  } catch (error) { throw new AppError(CodeAPI, `jsn ran "${action.name}" for problem ${id}${because}, but could not read the result back: ${error.message}. The outcome is unknown.`, look); }
  const status = row ? normalizePreviewProblem(row).status : 'unreadable';
  if (thrown && !status) throw thrown;
  if (!statuses.includes(status)) throw new AppError(CodeAPI, `jsn ran "${action.name}", but problem ${id} ${status ? `reads "${status}"` : 'is still undecided'}${because}.`, look);
  return { problem: normalizePreviewProblem(row), status, proposed_action: checkProposed(decision, { ...problem, status }, actions), remaining: remaining.unresolved, truncated: remaining.truncated };
}
