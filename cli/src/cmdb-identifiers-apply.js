// Write a planned identification rule, and plan and make its removal. cmdb-identifiers-plan.js reads and checks the file.
import { boundedReads } from './bounded-reads.js';
import { showIdentifiers } from './cmdb-identifiers.js';
import { className, ENTRY, planIdentifiers, readOwnRule, RELATED, RULE, scopesOf, toFile } from './cmdb-identifiers-plan.js';
import { raw, read, readOrFail, unique } from './cmdb-reconcile-preview.js';
import { deletion } from './cmdb-rule-plan.js';
import { readDescendants, warnOfSaved, writeChanges } from './cmdb-rule-write.js';
import { errNotFoundHint } from './errors.js';

const MAX_ROWS = 2000;
const SPECS = [RULE, ENTRY, RELATED];

/** Who relies on a class's rule: classes that inherit it, and classes contained by or hosted on this one. */
async function readUsers(sdk, name, warnings) {
  const withOwn = new Set((await read(sdk, 'cmdb_identifier_entry', 'active=true^identifier.active=true', ['identifier.applies_to'], MAX_ROWS)).map(row => raw(row['identifier.applies_to'])));
  const [{ chains, unread }, contained, hosted] = await Promise.all([readDescendants(sdk, name),
    read(sdk, 'cmdb_metadata_containment', `parent_id.ci_type=${name}`, ['ci_type'], MAX_ROWS), read(sdk, 'cmdb_metadata_hosting', `child_type=${name}`, ['parent_type'], MAX_ROWS)]);
  if (unread) warnings.push(`${unread} class(es) that extend ${name} could not be checked, so more may inherit this rule.`);
  return { inherited_by: withOwn.has(name) ? [...chains].filter(([, chain]) => !chain.slice(0, chain.indexOf(name)).some(item => withOwn.has(item))).map(([child]) => child).sort() : [],
    dependent_classes: unique([...contained.map(row => raw(row.ci_type)), ...hosted.map(row => raw(row.parent_type))]).filter(Boolean).sort() };
}

const some = rows => `${rows.slice(0, 5).join(', ')}${rows.length > 5 ? ` and ${rows.length - 5} more` : ''}`;

export function planRemoval(sdk, given) {
  const name = className(given);
  return readOrFail(async () => {
    const stored = await readOwnRule(sdk, name), before = await showIdentifiers(sdk, name);
    if (!stored) throw errNotFoundHint('Own identification rule', name, before.rule ? `${name} inherits its rule from ${before.rule.class}. Removing that one would change every class that uses it.` : 'The class has no rule that you can read, own or inherited.');
    const after = await showIdentifiers(sdk, name, { planned: { class: name, rule: null } }), warnings = [];
    const users = await readUsers(sdk, name, warnings);
    if (!after.rule) warnings.push(`${name} would have no identification rule at all${after.dynamic_ire ? '. Dynamic IRE is on and identifies it without one' : ', so IRE could not identify it'}.`);
    if (users.inherited_by.length) warnings.push(`${users.inherited_by.length} class(es) inherit this rule and would change with it: ${some(users.inherited_by)}.`);
    if (users.dependent_classes.length) warnings.push(`${users.dependent_classes.length} dependent class(es) name ${name} as a parent, so IRE would look for that parent CI differently: ${some(users.dependent_classes)}.`);
    const rows = [...stored.entries.map(row => deletion(ENTRY, row)), ...stored.related.map(row => deletion(RELATED, row))], removed = toFile(name, stored);
    await warnOfSaved(planIdentifiers(sdk, removed, { gone: true }), warnings);
    return { class: name, action: 'remove', rule_sys_id: stored.sys_id, scopes: scopesOf(stored), counts: { added: 0, changed: 0, deleted: rows.length },
      changes: [deletion(RULE, stored), ...rows].map(({ op, kind, table, sys_id, change }) => ({ op, kind, table, sys_id, change })), falls_back_to: after.rule?.class ?? null, used_by: users, removed, after, warnings };
  });
}

export const writeIdentifiers = (sdk, plan, suffix) => writeChanges(sdk, SPECS, plan.changes, { parent: plan.rule_sys_id, suffix });

/** Delete the rule; the platform deletes its entries with it. Then confirm that no row of it is left. */
export async function removeIdentifiers(sdk, plan) {
  const unsure = text => ({ verified: false, error: `The ${plan.class} identification rule may not be deleted: ${text}` });
  try { await sdk.delete(RULE.table, plan.rule_sys_id); } catch (error) { return unsure(error.message); }
  try {
    const left = await boundedReads(SPECS, async spec => (await read(sdk, spec.table, `${spec.parent || 'sys_id'}=${plan.rule_sys_id}`, ['sys_id'], MAX_ROWS)).map(row => `${spec.table} ${raw(row.sys_id)}`));
    return left.flat().length ? unsure(`still there after the delete: ${left.flat().join(', ')}`) : { verified: true };
  } catch (error) { return unsure(`the delete was accepted, but could not be read back: ${error.message}`); }
}
