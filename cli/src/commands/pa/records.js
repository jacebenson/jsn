import process from 'node:process';
import { buildRerunCommand } from '../../helpers.js';
import { applyWrite, camel, listNoun, nameOf, planWrite, showNoun } from '../../pa-records.js';

// The commands every noun of pa-records gets: list, show, create (or add, for a link) and update, from its description.
const formatted = (data, text) => Object.defineProperty(data, '_formatted', { value: text, enumerable: false, configurable: true });
const warnText = warnings => warnings?.length ? `\n${warnings.map(w => `Warning: ${w}`).join('\n')}` : '';
const an = what => `${/^[aeiou]/i.test(what) ? 'an' : 'a'} ${what}`;
const value = v => v === null || v === undefined || v === '' ? '-' : typeof v === 'object' ? v.name || v.sys_id : String(v);
export const recordLine = (spec, r) => spec.line ? spec.line(r) : `${nameOf(spec, r)} [${r.sys_id}]`;
export const recordText = (spec, r) => [recordLine(spec, r), ...Object.entries(r).filter(([k]) => k !== 'sys_id' && k !== spec.name).map(([k, v]) => `  ${k}: ${Array.isArray(v) ? v.map(value).join(', ') : value(v)}`)].join('\n');

function optionsFor(y, spec, verb) {
  for (const [flag, def] of Object.entries(spec.write)) {
    if (verb === 'update' && def.fixed) continue;
    y.option(flag, { type: def.type === 'bool' ? 'boolean' : 'string', describe: def.describe, ...(verb !== 'update' && def.required ? { demandOption: true } : {}) });
  }
  return y.option('yes', { type: 'boolean', default: false, describe: 'Write it; without --yes, preview only' });
}

function rerunTokens(spec, verb, plan, argv) {
  const tokens = ['pa', spec.noun, verb, ...(verb === 'update' ? [plan.sys_id] : [])];
  for (const [flag, def] of Object.entries(spec.write)) {
    const given = argv[camel(flag)];
    if (given === undefined) continue;
    if (def.type === 'bool') tokens.push(given ? `--${flag}` : `--no-${flag}`);
    else if (def.type === 'ref') tokens.push(`--${flag}`, plan.refs[flag].sys_id?.value ?? plan.refs[flag].sys_id);
    else if (def.type === 'refs') tokens.push(`--${flag}`, plan.refs[flag].map(row => row.sys_id?.value ?? row.sys_id).join(','));
    else tokens.push(`--${flag}`, String(given).trim());
  }
  if (argv.expectScope !== undefined) tokens.push('--expect-scope', argv.expectScope);
  if (argv.expectUpdateSet !== undefined) tokens.push('--expect-update-set', argv.expectUpdateSet);
  return [...tokens, '--yes'];
}

export function writeCommand(spec, verb, wrap) {
  const create = verb !== 'update';
  return { command: create ? verb : 'update <id>', describe: `${create ? (spec.createDescribe || `Create ${an(spec.what)}`) : `Change ${an(spec.what)}`} (preview unless --yes)`,
    builder: y => {
      if (!create) y.positional('id', { type: 'string', describe: `The ${spec.what}'s ${spec.byName ? 'name or ' : ''}sys_id` });
      return optionsFor(y.strict(), spec, verb).epilogue([spec.writeNote, `Checks every flag and the references it names before writing, and writes nothing when one fails. With --yes it ${create ? 'inserts' : 'updates'} the record through the Table API, so the platform's business rules run, then reads it back and exits 1 when it does not match.`, spec.example?.[verb]].filter(Boolean).join('\n'));
    },
    handler: wrap(async (argv, app) => {
      app.requireInstance();
      const plan = await planWrite(app.sdk, spec, verb, argv);
      const label = Object.entries(plan.shown).map(([flag, v]) => `${flag} ${Array.isArray(v) ? v.join(', ') : v}`).join(', ');
      const data = { dry_run: argv.yes !== true, table: plan.table, action: plan.action, ...(plan.sys_id ? { sys_id: plan.sys_id } : {}), fields: plan.body, warnings: plan.warnings };
      const target = create ? an(spec.what) : spec.name === 'sys_id' ? spec.what : `${spec.what} ${nameOf(spec, { sys_id: plan.sys_id, [spec.name]: plan.before[spec.name]?.display_value ?? plan.before[spec.name] })}`;
      if (plan.unchanged) {
        formatted(data, `${target} already has ${label}. ${'Nothing was written.'}${warnText(plan.warnings)}`);
        return app.ok({ ...data, unchanged: true }, { summary: `No change: ${target} already has those values` });
      }
      if (data.dry_run) {
        data.rerun = buildRerunCommand(argv, { rerun: rerunTokens(spec, verb, plan, argv) });
        formatted(data, `Would ${plan.action} ${target} in ${plan.table}: ${Object.entries(plan.body).map(([f, v]) => `${f}=${Array.isArray(v) ? v.join(',') : v}`).join(', ')}\nNothing was written. To write it:\n  ${data.rerun}${warnText(plan.warnings)}`);
        return app.ok(data, { summary: `Preview: would ${plan.action} ${target}; nothing written`, breadcrumbs: [{ action: plan.action, cmd: data.rerun, description: `${plan.action} it` }] });
      }
      const result = await applyWrite(app.sdk, plan);
      Object.assign(data, { sys_id: result.sys_id, verified: result.verified, ...(result.differ.length ? { differ: result.differ } : {}) });
      formatted(data, `${result.verified ? `${plan.action === 'update' ? 'Updated' : 'Created'} ${target} [${result.sys_id}]: ${label}` : `${plan.action === 'update' ? 'Updated' : 'Created'} ${target} [${result.sys_id}], but it reads back different: ${result.differ.map(d => `${d.field} sent ${d.sent}, got ${d.got || '(empty)'}`).join('; ')}`}${warnText(plan.warnings)}`);
      app.ok(data, { summary: result.verified ? `${plan.action === 'update' ? 'Updated' : 'Created'} ${target} [${result.sys_id}]` : `${plan.action} did not read back as sent`,
        breadcrumbs: [{ action: 'show', cmd: `jsn pa ${spec.noun} show ${result.sys_id}`, description: 'Show it' }] });
      if (!result.verified) process.exitCode = 1;
    }) };
}

export function listCommand(spec, wrap) {
  return { command: 'list', aliases: ['ls'], describe: spec.listDescribe || `List ${spec.what}s`,
    builder: y => {
      y.strict().option('limit', { alias: 'l', type: 'number', default: 20, describe: 'Page size (1-100)' }).option('offset', { type: 'number', default: 0, describe: 'Starting result offset' })
        .option('query', { type: 'string', describe: `Extra encoded query on ${spec.table}` });
      if (spec.name !== 'sys_id') y.option('name', { type: 'string', describe: `Only ${spec.name} containing this text` });
      for (const [flag, filter] of Object.entries(spec.filters || {})) y.option(flag, { type: filter.type === 'bool' ? 'boolean' : 'string', describe: filter.describe });
      return y;
    },
    handler: wrap(async (argv, app) => {
      app.requireInstance();
      const data = await listNoun(app.sdk, spec, argv);
      formatted(data, `${data.records.length ? data.records.map(r => recordLine(spec, r)).join('\n') : `No ${spec.what}s.`}${data.pagination.has_more ? `\n(more: --offset ${data.pagination.next_offset})` : ''}${warnText(data.warnings)}`);
      app.ok(data, { summary: `${data.count} ${spec.what}${data.count === 1 ? '' : 's'}${data.pagination.has_more ? ', more available' : ''}`,
        breadcrumbs: data.records.slice(0, 2).map(r => ({ action: 'show', cmd: `jsn pa ${spec.noun} show ${r.sys_id}`, description: spec.name === 'sys_id' ? `Show this ${spec.what}` : `Show ${nameOf(spec, r)}` })) });
    }) };
}

export function showCommand(spec, wrap) {
  return { command: 'show <id>', aliases: ['get'], describe: spec.showDescribe || `Show ${an(spec.what)}`,
    builder: y => y.strict().positional('id', { type: 'string', describe: `The ${spec.what}'s ${spec.byName ? 'name or ' : ''}sys_id` }),
    handler: wrap(async (argv, app) => {
      app.requireInstance();
      const data = await showNoun(app.sdk, spec, argv.id);
      formatted(data, `${spec.format ? spec.format(data) : recordText(spec, data.record)}${warnText(data.warnings)}`);
      app.ok(data, { summary: spec.summary ? spec.summary(data) : `${spec.what} ${nameOf(spec, data.record)}` });
    }) };
}

// One noun: `jsn pa <noun> <verb>`, with the verbs its description allows and any extra commands it brings.
export function nounCommand(spec, wrap) {
  const verbs = spec.verbs || ['list', 'show', 'create', 'update'];
  const subs = [
    ...(verbs.includes('list') ? [listCommand(spec, wrap)] : []),
    ...(verbs.includes('show') ? [showCommand(spec, wrap)] : []),
    ...verbs.filter(verb => !['list', 'show'].includes(verb)).map(verb => writeCommand(spec, verb, wrap)),
    ...(spec.extra ? spec.extra(wrap) : []),
  ];
  return { command: `${spec.noun} <subcommand>`, describe: spec.describe,
    builder: y => { y.strict(); for (const sub of subs) y.command(sub); return y.demandCommand(1, `Specify a pa ${spec.noun} subcommand: ${[...verbs, ...(spec.extraVerbs || [])].join(', ')}.`); } };
}
