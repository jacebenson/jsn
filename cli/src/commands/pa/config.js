import { CONFIG_CHECKS, CONFIG_NOUNS } from '../../pa-config.js';
import { errUsage } from '../../errors.js';
import { LINK_CHECKS, LINK_NOUNS } from '../../pa-links.js';
import { nounCommand } from './records.js';

// Performance Analytics configuration: indicator groups and members, units, scripts, bucket groups and buckets, time
// series, chart and target colour schemes, business calendar retention, and the configuration audit.
const formatted = (data, text) => Object.defineProperty(data, '_formatted', { value: text, enumerable: false, configurable: true });

export const auditCommand = (checks, wrap) => ({ command: 'config-audit', describe: 'Audit PA configuration: bucket gaps and overlaps, groups with no indicators, scripts nothing uses, element filters that leave nothing, exclusions that do nothing',
  builder: y => y.strict().option('check', { type: 'string', describe: `Only these checks, comma-separated: ${Object.keys(checks).join(', ')}` })
    .epilogue(['Each check reads its tables whole, up to a cap, and refuses rather than judging a partial page.', ...Object.entries(checks).map(([name, check]) => `  ${name}: ${check.describe}`), 'Example: jsn pa config-audit --check buckets,groups'].join('\n')),
  handler: wrap(async (argv, app) => {
    app.requireInstance();
    const names = argv.check === undefined ? Object.keys(checks) : [...new Set(String(argv.check).split(',').map(name => name.trim()).filter(Boolean))];
    const unknown = names.filter(name => !Object.hasOwn(checks, name));
    if (!names.length || unknown.length) throw errUsage(`--check takes ${Object.keys(checks).join(', ')}${unknown.length ? `; not ${unknown.join(', ')}` : ''}.`);
    const results = {};
    for (const name of names) results[name] = await checks[name].run(app.sdk);
    const count = Object.values(results).reduce((sum, findings) => sum + findings.length, 0);
    const data = { checks: names, findings: results, count };
    formatted(data, names.map(name => [`${name}: ${results[name].length ? `${results[name].length} finding(s)` : 'clean'}`, ...results[name].map(f => `  ${f.name} [${f.sys_id}]: ${f.finding}`)].join('\n')).join('\n'));
    app.ok(data, { summary: count ? `${count} finding(s) in ${names.filter(name => results[name].length).join(', ')}` : `Clean: ${names.join(', ')}` });
  }) });

export function paConfigNouns(wrap) {
  return [...CONFIG_NOUNS.map(spec => nounCommand(spec, wrap)), auditCommand({ ...CONFIG_CHECKS, ...LINK_CHECKS }, wrap)];
}

// Links between indicators, breakdowns, time series and jobs, manual breakdown elements and element filters.
export function paLinkNouns(wrap) {
  return LINK_NOUNS.map(spec => nounCommand(spec, wrap));
}
