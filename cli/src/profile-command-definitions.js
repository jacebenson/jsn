// Root identity and capability policy for the record-profile command families.
//
// `record-command-profiles.js` is the data those families are configured from.
// Deriving their signature, aliases, description, summary and mutation policy
// here keeps one authoritative declaration: the registration table in
// `command-families.js` and the CRUD factories in `commands/_generic.js` and
// `commands/_ticket.js` both use these functions instead of restating values.
import profiles from './record-command-profiles.js';

const kindOf = profile => profile.kind || 'dev';
const readOnly = profile => profile.options?.readOnly === true;

// "a UI policy", "an ACL": UI, UX and US read as "you".
export const article = word => /^(?!u[ixs])[aeiou]/i.test(word) ? 'an' : 'a';
export const plural = word => /[^aeiou]y$/i.test(word) ? `${word.slice(0, -1)}ies` : /(s|x|ch|sh)$/i.test(word) ? `${word}es` : `${word}s`;

/**
 * The example on a table family's help, built from its own default columns so
 * it runs clean on its table. It belongs in an epilogue: jsn find ranks option
 * help above descriptions, so an example there floods searches for its words.
 */
export const LARGE_LIST_HELP = 'For a large list, --out rows.json saves it and prints a summary and a sample.';

export const listExample = (name, columns, active = columns.includes('active')) =>
  `Example: jsn ${name} list --query "${active ? 'active=true^' : ''}ORDERBYDESCsys_updated_on" --columns ${columns.slice(0, 2).join(',')} --limit 5\n${LARGE_LIST_HELP}`;

/**
 * Root identity for a profile-backed command. Tickets keep their priority
 * example, which every task table answers; developer records are named by
 * label, with their example in the help epilogue.
 */
export function profileCommandDefinition(name, profile = profiles[name]) {
  if (!profile) throw new Error(`Unknown record command profile: ${name}`);
  return {
    command: `${name} [subcommand]`,
    aliases: [...(profile.aliases || [])],
    describe: kindOf(profile) === 'ticket' ? `Manage ${name} (e.g. "${name} list --query priority=1")` : `Manage ${plural(profile.options?.singular || name)}`,
    ...(profile.summary ? { summary: profile.summary } : {}),
  };
}

/**
 * Capability declaration for a profile-backed command. Tickets keep their
 * operational mutation context; developer records follow the table, and a
 * read-only profile publishes no mutating verbs.
 */
export function profileCommandCapabilities(profile) {
  return kindOf(profile) === 'ticket'
    ? { queryTable: profile.table, mutationContext: 'operational', mutationSubcommands: ['create', 'update', 'delete'] }
    : { mutationContext: 'table', table: profile.table, mutationSubcommands: readOnly(profile) ? [] : ['create', 'update', 'delete'] };
}
