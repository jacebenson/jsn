// jsn usercriteria check --article / --kb: can this user read a knowledge article or knowledge base, or contribute to it,
// and which Can and Cannot criteria match them? One background script reads the criteria, asks the evaluator the catalog
// check uses which match, and asks Knowledge's own User Criteria Diagnostics (KBDiagnostics) for the verdict. It only reads.
import { AppError, CodeAPI, errNotFound, errUsage } from './errors.js';
import { findUser } from './impersonation.js';
import { isSysId } from './resolve-record.js';

const MARK = 'JSN_UC_KB:';
const LIMIT = 100;
const KB_LISTS = [['can_read', 'kb_uc_can_read_mtom'], ['cannot_read', 'kb_uc_cannot_read_mtom'], ['can_contribute', 'kb_uc_can_contribute_mtom'], ['cannot_contribute', 'kb_uc_cannot_contribute_mtom']];
const ARTICLE_LISTS = [['article_can_read', 'can_read_user_criteria'], ['article_cannot_read', 'cannot_read_user_criteria']];
const BLOCK = 'glide.knowman.block_access_with_no_user_criteria', ARTICLE_READ = 'glide.knowman.apply_article_read_criteria', ROLES = 'glide.knowman.search.apply_role_based_security';
const PROPERTIES = [BLOCK, ARTICLE_READ, ROLES];
// KBDiagnostics summary codes: 0 owner, manager, admin or ownership group; 1 read; 2 contribute; 3 and 4 no access; 5 another domain.
const ACCESS = ['contribute', 'read', 'contribute', 'none', 'none', 'none'];
const malformed = () => new AppError(CodeAPI, 'The user criteria check returned no readable result.');
const bad = value => !value || /^-|[\^\p{Cc}]/u.test(value);

export function parseKnowledgeArgs({ user, item, article, kb }) {
  const clean = value => typeof value === 'string' ? value.trim() : '';
  const who = clean(user), number = clean(article), base = clean(kb);
  if ([clean(item), number, base].filter(Boolean).length !== 1) throw errUsage('Give one of: a catalog item, --article <number or sys_id>, or --kb <title or sys_id>.');
  if (bad(who)) throw errUsage('<user> must be a user_name or sys_id.');
  if (article !== undefined && !isSysId(number) && !/^[A-Z]+\d+$/i.test(number)) throw errUsage('--article must be a knowledge article number, such as KB0010001, or its sys_id.');
  if (kb !== undefined && bad(base)) throw errUsage('--kb must be a knowledge base title or sys_id.');
  return { user: who, article: article === undefined ? null : isSysId(number) ? number : number.toUpperCase(), kb: kb === undefined ? null : base };
}

// The ids are validated sys_ids, so they are safe inside quotes. ES5, as background scripts run.
// Only active criteria count, as in Knowledge's User Criteria Diagnostics.
function checkScript(userSysId, kbSysId, articleSysId) {
  return `(function () {
  var U = '${userSysId}', out = { lists: {}, properties: {} }, ids = [], i, gr, rows;
  var user = GlideUser.getUserByID(U), kb = new GlideRecord('kb_knowledge_base');
  if (!kb.get('${kbSysId}')) return;
  var keep = function (name, row) { out.lists[name].push(row); if (out.lists[name].length <= ${LIMIT}) ids.push(row.sys_id); };
  out.scoped = !!new SNC.KnowledgeHelper().isKnowledgeBaseScoped(kb);
  out.owner = kb.getValue('owner') == U;
  out.manager = (',' + (kb.getValue('kb_managers') || '') + ',').indexOf(',' + U + ',') >= 0;
  out.admin = !!user.hasRole('admin');
  out.knowledge_admin = !!user.hasRole('knowledge_admin');
  var lists = ${JSON.stringify(KB_LISTS)};
  for (var l = 0; l < lists.length; l++) {
    out.lists[lists[l][0]] = [];
    gr = new GlideRecord(lists[l][1]);
    gr.addQuery('kb_knowledge_base', kb.getUniqueValue());
    gr.addNotNullQuery('user_criteria');
    gr.addQuery('user_criteria.active', true);
    gr.orderBy('user_criteria.name');
    gr.setLimit(${LIMIT + 1});
    gr.query();
    while (gr.next()) keep(lists[l][0], { sys_id: gr.getValue('user_criteria'), name: gr.getDisplayValue('user_criteria') });
  }
  out.ownership_group = false; out.roles = []; out.has_role = false; out.state = null;
  var article = ${articleSysId ? `'${articleSysId}'` : 'null'};
  var fields = ${JSON.stringify(ARTICLE_LISTS)};
  for (l = 0; l < fields.length; l++) out.lists[fields[l][0]] = [];
  if (article) {
    var a = new GlideRecord('kb_knowledge');
    if (!a.get(article)) return;
    out.state = a.getValue('workflow_state');
    if (a.getValue('ownership_group')) out.ownership_group = !!user.isMemberOf(a.getValue('ownership_group')) || String(a.ownership_group.manager) == U;
    rows = (a.getValue('roles') || '').split(',');
    for (i = 0; i < rows.length; i++) if (rows[i]) { out.roles.push(rows[i]); if (user.hasRole(rows[i])) out.has_role = true; }
    for (l = 0; l < fields.length; l++) {
      if (!a.getValue(fields[l][1])) continue;
      gr = new GlideRecord('user_criteria');
      gr.addQuery('sys_id', 'IN', a.getValue(fields[l][1]));
      gr.addActiveQuery();
      gr.orderBy('name');
      gr.setLimit(${LIMIT + 1});
      gr.query();
      while (gr.next()) keep(fields[l][0], { sys_id: gr.getUniqueValue(), name: gr.getValue('name') });
    }
  }
  var matched = ids.length ? SNC.UserCriteriaLoader.getMatchingCriteria(U, ids) : [];
  out.matched = [];
  for (i = 0; matched && i < matched.length; i++) out.matched.push(String(matched[i]));
  var names = ${JSON.stringify(PROPERTIES)};
  for (i = 0; i < names.length; i++) { var v = gs.getProperty(names[i]); out.properties[names[i]] = v == null ? null : String(v); }
  out.summary = new KBDiagnostics(${Boolean(articleSysId)}, '${userSysId}', '${articleSysId || kbSysId}').getDiagnostics().summary;
  gs.print('${MARK}' + JSON.stringify(out));
})();`;
}

async function readOne(sdk, table, query, fields, limit) {
  return sdk.listStrict(table, new URLSearchParams({ sysparm_query: query, sysparm_fields: fields, sysparm_limit: String(limit), sysparm_display_value: 'false' }));
}

async function resolveArticle(sdk, article) {
  // Versions of an article share its number. Readers see the published one; a checked-out draft is the latest, so it comes second.
  const query = isSysId(article) ? `sys_id=${article}` : `number=${article}^workflow_state=published^NQnumber=${article}^latest=true`;
  const rows = await readOne(sdk, 'kb_knowledge', query, 'sys_id,number,short_description,workflow_state,kb_knowledge_base,latest', 3);
  if (!rows.length) throw errNotFound('knowledge article', article);
  const pick = test => rows.filter(row => row && test(row));
  const published = pick(row => row.workflow_state === 'published'), latest = pick(row => row.latest === 'true' || row.latest === true);
  const chosen = rows.length === 1 ? rows : published.length === 1 ? published : latest;
  if (chosen.length !== 1) throw errUsage(`More than one version of ${article} could be meant; give the article's sys_id.`);
  const [row] = chosen;
  if (!isSysId(row?.sys_id) || typeof row.number !== 'string' || !isSysId(row.kb_knowledge_base)
    || (isSysId(article) ? row.sys_id !== article : row.number.toUpperCase() !== article)) throw malformed();
  return { sys_id: row.sys_id, number: row.number, short_description: typeof row.short_description === 'string' ? row.short_description : '', kb: row.kb_knowledge_base };
}

async function resolveBase(sdk, kb) {
  const rows = await readOne(sdk, 'kb_knowledge_base', `${isSysId(kb) ? 'sys_id' : 'title'}=${kb}`, 'sys_id,title,active', 2);
  if (!rows.length) throw errNotFound('knowledge base', kb);
  if (rows.length > 1) throw errUsage(`More than one knowledge base is titled "${kb}"; give its sys_id.`);
  const [row] = rows;
  if (!isSysId(row?.sys_id) || typeof row.title !== 'string' || (isSysId(kb) ? row.sys_id !== kb : row.title.toLowerCase() !== kb.toLowerCase())) throw malformed();
  return { sys_id: row.sys_id, title: row.title, active: row.active === 'true' || row.active === true };
}

function verdict(user, data, out) {
  const { access, article, knowledge_base: kb } = data;
  const target = article ? `${article.number} in ${kb.title}` : `the knowledge base ${kb.title}`;
  const said = access === 'contribute' ? `can read and contribute to ${target}` : access === 'read' ? `can read ${target}, but cannot contribute` : `cannot read ${target}`;
  const lines = [`Knowledge's user criteria diagnostics say ${user} ${said}.`];
  if (out.summary === 5) lines.push(`Domain separation keeps ${user} out.`);
  const bypass = [out.owner && 'owns the knowledge base', out.manager && 'manages the knowledge base', out.ownership_group && 'is in the article\'s ownership group',
    out.knowledge_admin && !out.scoped && `has the ${out.admin ? 'admin' : 'knowledge_admin'} role`].filter(Boolean);
  if (bypass.length) lines.push(`${user} ${bypass.join(' and ')}, which bypasses its user criteria.`);
  if (out.knowledge_admin && out.scoped) lines.push(`${user} has the ${out.admin ? 'admin' : 'knowledge_admin'} role, which ServiceNow documents as not opening a scoped knowledge base.`);
  const names = rows => rows.filter(row => row.matched).map(row => row.name).join(', ');
  const level = (can, cannot, label, empty) => {
    if (names(cannot)) return `${user} matches ${label.replace('Can', 'Cannot')}: ${names(cannot)}, which overrides ${label}.`;
    if (names(can)) return `${user} matches ${label}: ${names(can)}.`;
    return can.length ? `${user} matches none of the ${label} criteria.` : empty;
  };
  const block = out.properties[BLOCK] === 'true';
  const c = data.knowledge_base_criteria;
  if (!bypass.length) {
    lines.push(level(c.can_read, c.cannot_read, 'Can Read', `The knowledge base has no Can Read criteria, and ${BLOCK} is ${out.properties[BLOCK] ?? 'not set'}, so ${block ? 'only its contributors can read it' : 'everyone can read it'}.`));
    lines.push(level(c.can_contribute, c.cannot_contribute, 'Can Contribute', `The knowledge base has no Can Contribute criteria, and ${BLOCK} is ${out.properties[BLOCK] ?? 'not set'}, so ${block ? 'nobody but its owner, managers and knowledge admins can contribute' : 'every user with a role other than snc_internal can contribute'}.`));
    if (article) lines.push(level(data.article_criteria.can_read, data.article_criteria.cannot_read, 'the article\'s Can Read', ''));
  }
  if (article && out.roles.length) {
    lines.push(out.properties[ROLES] === 'false' ? `The article lists the role ${out.roles.join(', ')}, but ${ROLES} is false, so roles do not limit reading it.`
      : `The article also needs the role ${out.roles.join(' or ')}, which ${user} ${out.has_role ? 'has' : 'does not have'}; the diagnostics do not check roles, but the read ACL does.`);
  }
  if (article && out.state && !['published', 'outdated'].includes(out.state)) lines.push(`The article is ${out.state}, not published, so readers who cannot contribute may not see it.`);
  const threw = Object.values(c).concat(article ? Object.values(data.article_criteria) : []).flat().filter(row => row.script_error).map(row => row.name).join(', ');
  if (threw) lines.push(`The script of ${threw} threw an error, which the platform counts as no match.`);
  if (!kb.active) lines.push('The knowledge base is inactive.');
  return lines.filter(Boolean).join(' ');
}

export async function checkKnowledgeCriteria(sdk, input) {
  const options = parseKnowledgeArgs(input);
  const user = await findUser(sdk, `${isSysId(options.user) ? 'sys_id' : 'user_name'}=${options.user}`, options.user);
  const article = options.article ? await resolveArticle(sdk, options.article) : null;
  const kb = await resolveBase(sdk, article ? article.kb : options.kb);

  const output = String(await sdk.executeScript(checkScript(user.sys_id, kb.sys_id, article?.sys_id), 'global', { rollback: false, finished: /JSN_UC_KB:\{/ }));
  const line = output.match(/JSN_UC_KB:(\{[^\r\n]*\})/);
  if (!line) throw malformed();
  let out;
  try { out = JSON.parse(line[1]); } catch { throw malformed(); }
  const rowsOk = rows => Array.isArray(rows) && rows.every(r => r && isSysId(r.sys_id) && typeof r.name === 'string');
  const flags = ['scoped', 'owner', 'manager', 'admin', 'knowledge_admin', 'ownership_group', 'has_role'];
  if (!flags.every(flag => typeof out[flag] === 'boolean') || ![...KB_LISTS, ...ARTICLE_LISTS].every(([name]) => rowsOk(out.lists?.[name]))
    || !Array.isArray(out.matched) || !out.matched.every(isSysId) || !Array.isArray(out.roles) || !out.roles.every(role => typeof role === 'string')
    || !PROPERTIES.every(name => out.properties?.[name] === null || typeof out.properties?.[name] === 'string')
    || !Number.isInteger(out.summary) || !ACCESS[out.summary]) throw malformed();

  // As the catalog check: a criteria script that throws is logged and counts as no match; any other logged error fails the check.
  const stray = output.match(/^Script execution error: (?!Script Identifier: user_criteria\.[0-9a-f]{32})[^\n]*/m);
  if (stray) throw new Error(`Background script failed: ${stray[0]}`);
  const matched = new Set(out.matched), threw = new Set([...output.matchAll(/Script Identifier: user_criteria\.([0-9a-f]{32})/g)].map(m => m[1]));
  const rows = name => out.lists[name].slice(0, LIMIT).map(r => ({ sys_id: r.sys_id, name: r.name, matched: matched.has(r.sys_id), ...(threw.has(r.sys_id) ? { script_error: true } : {}) }));
  const data = {
    user, knowledge_base: kb,
    ...(article ? { article: { sys_id: article.sys_id, number: article.number, short_description: article.short_description, workflow_state: out.state } } : {}),
    access: ACCESS[out.summary], can_read: ACCESS[out.summary] !== 'none', can_contribute: ACCESS[out.summary] === 'contribute',
    knowledge_base_criteria: Object.fromEntries(KB_LISTS.map(([name]) => [name, rows(name)])),
    ...(article ? { article_criteria: { can_read: rows('article_can_read'), cannot_read: rows('article_cannot_read') }, roles: out.roles, has_role: out.has_role } : {}),
    bypass: { owner: out.owner, manager: out.manager, admin: out.admin, knowledge_admin: out.knowledge_admin, scoped: out.scoped, ...(article ? { ownership_group: out.ownership_group } : {}) },
    properties: out.properties,
    more: [...KB_LISTS, ...ARTICLE_LISTS].some(([name]) => out.lists[name].length > LIMIT),
    acl_check: `jsn access-analyzer check --user ${user.user_name} --table ${article ? 'kb_knowledge' : 'kb_knowledge_base'} --record ${article?.sys_id || kb.sys_id} --operations read`,
  };
  data.verdict = verdict(user.user_name, data, out);
  return data;
}

export function formatKnowledgeCriteriaCheck(data) {
  const list = (label, rows) => [`${label}: ${rows.length ? '' : 'none'}`.trimEnd(),
    ...rows.map(row => `  ${row.matched ? 'matches' : row.script_error ? 'script error' : 'no match'}: ${row.name} [${row.sys_id}]`)];
  const c = data.knowledge_base_criteria, a = data.article_criteria;
  const target = data.article ? `${data.article.number} in ${data.knowledge_base.title} [${data.article.sys_id}]` : `${data.knowledge_base.title} [${data.knowledge_base.sys_id}]`;
  return [`User criteria check for ${data.user.user_name} on ${target} (read-only background script)`,
    ...list('Knowledge base Can Read', c.can_read), ...list('Knowledge base Cannot Read', c.cannot_read),
    ...list('Knowledge base Can Contribute', c.can_contribute), ...list('Knowledge base Cannot Contribute', c.cannot_contribute),
    ...(a ? [...list('Article Can Read', a.can_read), ...list('Article Cannot Read', a.cannot_read)] : []),
    ...(data.more ? [`  More than ${LIMIT} criteria in a list; only the first ${LIMIT} of each were evaluated.`] : []),
    'Properties:', ...PROPERTIES.map(name => `  ${name}: ${data.properties[name] ?? 'not set'}`),
    data.verdict,
    `The read ACL can still decide otherwise; for its answer: ${data.acl_check}`].join('\n');
}
