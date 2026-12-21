import { deferredFamilyDefinition } from '../command-families.js';
import { formatCommandList, quoteShellArg } from '../helpers.js';
import { AppError, CodeAPI, errAPI, errUsage } from '../errors.js';
import { AUDIT_LIMIT, auditKnowledge, formatKnowledgeAudit, formatKnowledgeBases, knowledgeAuditSummary, knowledgeBasesSummary, readKnowledgeBases } from '../knowledge-admin.js';
import { blockAddCommand, blockAuditCommand, blockCreateCommand, blockEnableCommand, blockRemoveCommand, blockUpdateCommand, blocksReadCommand } from './knowledge-blocks.js';
import { knowledgeCreateCommand, knowledgeLifecycleCommand, knowledgeUpdateCommand } from './knowledge-write.js';
import { templateCreateCommand, templateFieldCommand, templateUpdateCommand } from './knowledge-template-write.js';
import { formatKnowledgeTemplates, knowledgeTemplatesSummary, readKnowledgeTemplates } from '../knowledge-templates.js';

const API = '/api/sn_km_api/knowledge/articles';
const KM_API_APP_ID = '19d067c3b7160010dc250bedce11a9f0';
const MISSING_KNOWLEDGE_API_RE = /requested uri does not represent any resource/i;
const sysId = /^[a-f0-9]{32}$/i;
const articleId = value => typeof value === 'string' && (sysId.test(value) || /^KB\d+$/i.test(value));

const NAMED_ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
function decodeEntities(text) {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (match, entity) => {
    const lower = entity.toLowerCase();
    if (lower in NAMED_ENTITIES) return NAMED_ENTITIES[lower];
    if (lower.startsWith('#x')) return String.fromCodePoint(parseInt(lower.slice(2), 16));
    if (lower.startsWith('#')) return String.fromCodePoint(parseInt(lower.slice(1), 10));
    return match;
  });
}

function stripTags(html) {
  return decodeEntities(html.replace(/<[^>]+>/g, ''));
}

function htmlToMarkdown(html) {
  const blocks = [];
  const hold = value => {
    const token = `@@JSNBLOCK${blocks.length}@@`;
    blocks.push(value);
    return token;
  };
  let out = String(html || '')
    .replace(/\r\n?/g, '\n')
    .replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, '')
    .replace(/<pre\b[^>]*>\s*(?:<code\b[^>]*>)?([\s\S]*?)(?:<\/code>)?\s*<\/pre>/gi,
      (_, code) => `\n\n${hold(`\`\`\`\n${stripTags(code).replace(/^\n+|\n+$/g, '')}\n\`\`\``)}\n\n`)
    .replace(/<code\b[^>]*>([\s\S]*?)<\/code>/gi, (_, code) => hold(`\`${stripTags(code)}\``))
    .replace(/<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1>/gi,
      (_, level, inner) => `\n\n${'#'.repeat(Number(level))} ${inner.trim()}\n\n`)
    .replace(/<hr\b[^>]*\/?>/gi, '\n\n---\n\n')
    .replace(/<blockquote\b[^>]*>([\s\S]*?)<\/blockquote>/gi, (_, inner) => {
      const quoted = htmlToMarkdown(inner).split('\n').map(line => (line ? `> ${line}` : '>')).join('\n');
      return `\n\n${hold(quoted)}\n\n`;
    })
    .replace(/<ol\b[^>]*>([\s\S]*?)<\/ol>/gi, (_, inner) => {
      let n = 0;
      const items = inner.replace(/<li\b[^>]*>([\s\S]*?)<\/li>/gi,
        (__, item) => `${++n}. ${htmlToMarkdown(item).replace(/\n+/g, '\n   ')}\n`);
      return `\n\n${hold(items.trimEnd())}\n\n`;
    })
    .replace(/<ul\b[^>]*>([\s\S]*?)<\/ul>/gi, (_, inner) => {
      const items = inner.replace(/<li\b[^>]*>([\s\S]*?)<\/li>/gi,
        (__, item) => `- ${htmlToMarkdown(item).replace(/\n+/g, '\n  ')}\n`);
      return `\n\n${hold(items.trimEnd())}\n\n`;
    })
    .replace(/<a\b[^>]*\bhref=(?:"([^"]*)"|'([^']*)'|([^\s>]+))[^>]*>([\s\S]*?)<\/a>/gi,
      (_, h1, h2, h3, label) => {
        const href = decodeEntities(h1 ?? h2 ?? h3 ?? '').trim();
        const text = label.trim();
        return href ? `[${text || href}](${href})` : text;
      })
    .replace(/<(strong|b)\b[^>]*>([\s\S]*?)<\/\1>/gi, (_, __, inner) => `**${inner}**`)
    .replace(/<(em|i)\b[^>]*>([\s\S]*?)<\/\1>/gi, (_, __, inner) => `_${inner}_`)
    .replace(/<br\b[^>]*\/?>/gi, '\n')
    .replace(/<\/(p|div|tr)>/gi, '\n\n')
    .replace(/<[^>]+>/g, '');
  out = decodeEntities(out).replace(/@@JSNBLOCK(\d+)@@/g, (_, idx) => blocks[Number(idx)]);
  return out.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}

function emit(app, argv, data, summary, breadcrumbs = []) {
  const connection = argv.profile ? ` --profile ${quoteShellArg(argv.profile)}`
    : argv.instance ? ` --instance ${quoteShellArg(argv.instance)}` : '';
  app.ok(data, { summary, breadcrumbs: breadcrumbs.map(h => ({ ...h, cmd: h.cmd + connection })) });
}

async function read(sdk, path, params) {
  let response;
  try {
    response = await sdk.request(`${sdk.baseURL}${API}${path}?${params}`, { method: 'GET' });
  } catch (error) {
    if (error?.status === 400 && MISSING_KNOWLEDGE_API_RE.test(error.message || '')) {
      const appManagerUrl = `${String(sdk.baseURL || '').replace(/\/+$/, '')}/now/app-manager/home/app/id/${KM_API_APP_ID}/`;
      throw new AppError(
        CodeAPI,
        'The Knowledge API (sn_km_api) is not installed or enabled on this instance.',
        `Install or enable it in App Manager: ${appManagerUrl} (knowledge does not fall back to kb_knowledge table reads because sn_km_api enforces Knowledge Management access checks). To read the table directly anyway: jsn records list --table kb_knowledge; for ServiceNow product documentation: jsn docs "<search terms>"`,
        400,
        error
      );
    }
    throw error;
  }
  const result = response?.result;
  if (!result || typeof result !== 'object' || Array.isArray(result)) throw errAPI(200, 'Malformed Knowledge API response.');
  const code = result.meta?.status?.code;
  if (code !== undefined && Number(code) !== 200) throw errAPI(Number(code) || 500, 'Knowledge API rejected the request.');
  return result;
}

export function knowledgeCmd(wrap) {
  return {
    ...deferredFamilyDefinition('knowledge'),
    handler: wrap(async (argv, app) => emit(app, argv,
      { subcommands: argv.subcommands || [], _formatted: formatCommandList({ title: 'Knowledge articles', commands: argv.subcommands || [] }) },
      'Knowledge articles, bases, blocks and stale articles', [{ action: 'search', cmd: 'jsn knowledge search <text>', description: 'Find accessible articles' }])),
    builder: y => y
      .epilogue('search and show require the Knowledge API (sn_km_api) and use its access checks; no fallback to direct knowledge-table reads. Reading does not request view-count updates. bases and audit are Table API reads for knowledge administrators. blocks and the block- commands need the Knowledge Blocks plugin; publish, checkout, recall and retire act on blocks too.')
      .command({ command: 'search <text>', describe: 'Search accessible knowledge articles',
        builder: p => p.positional('text', { type: 'string', describe: 'Search text; quote multiple words' })
          .option('limit', { type: 'number', default: 20, describe: 'Maximum articles (1–100)' })
          .option('offset', { type: 'number', default: 0, describe: 'Starting result offset' })
          .option('kb', { type: 'string', describe: 'Comma-separated knowledge-base sys_ids' })
          .option('language', { type: 'string', describe: 'Two-letter language codes, comma-separated, or all' }),
        handler: wrap(async (argv, app) => {
          if (typeof argv.text !== 'string' || !argv.text.trim()) throw errUsage('Provide nonempty search text.');
          if (!Number.isInteger(argv.limit) || argv.limit < 1 || argv.limit > 100) throw errUsage('--limit must be from 1 to 100.');
          if (!Number.isInteger(argv.offset) || argv.offset < 0) throw errUsage('--offset must be a nonnegative integer.');
          if (argv.kb !== undefined && !String(argv.kb).split(',').every(id => sysId.test(id))) throw errUsage('--kb requires knowledge-base sys_ids.');
          if (argv.language !== undefined && !/^(all|[a-z]{2}(,[a-z]{2})*)$/i.test(argv.language)) throw errUsage('Use two-letter --language codes or all.');
          const params = new URLSearchParams({ query: argv.text.trim(), limit: String(argv.limit), offset: String(argv.offset) });
          if (argv.kb) params.set('kb', argv.kb);
          if (argv.language) params.set('language', argv.language);
          const result = await read(app.sdk, '', params);
          if (!Array.isArray(result.articles) || result.articles.some(a => !a || typeof a !== 'object' || Array.isArray(a))) throw errAPI(200, 'Knowledge API returned no valid article list.');
          const breadcrumbs = result.articles.flatMap(a => {
            const id = articleId(a.number) ? a.number : String(a.id || '').replace(/^kb_knowledge:/, '');
            return articleId(id) ? [{ action: 'show', cmd: `jsn knowledge show ${id}`, description: a.title || id }] : [];
          });
          const base = `jsn knowledge search ${quoteShellArg(argv.text.trim())} --limit ${argv.limit}`
            + (argv.kb ? ` --kb ${quoteShellArg(argv.kb)}` : '') + (argv.language ? ` --language ${quoteShellArg(argv.language)}` : '');
          const total = result.meta?.count;
          const hasMore = typeof total === 'number' ? argv.offset + result.articles.length < total : result.articles.length === argv.limit;
          if (hasMore) breadcrumbs.push({ action: 'next', cmd: `${base} --offset ${argv.offset + argv.limit}`, description: 'Next result page' });
          emit(app, argv, { ...result, count: result.articles.length,
            _formatted: result.articles.map(a => `${a.number || a.id || ''}  ${a.title || ''}\n${a.snippet || ''}`).join('\n\n') || 'No accessible articles matched.' },
          `${result.articles.length} knowledge article(s)`, breadcrumbs);
        }) })
      .command({ command: 'show <id>', describe: 'Read an article by KB number or sys_id',
        builder: p => p.positional('id', { type: 'string' }),
        handler: wrap(async (argv, app) => {
          if (!articleId(argv.id)) throw errUsage('Use a KB number or full article sys_id.');
          const article = await read(app.sdk, `/${encodeURIComponent(argv.id)}`, new URLSearchParams());
          if (!sysId.test(article.sys_id || '') || typeof article.content !== 'string') throw errAPI(200, 'Knowledge API returned no readable article content.');
          emit(app, argv, { ...article, _formatted: `${article.number || argv.id}: ${article.short_description || ''}\n\n${htmlToMarkdown(article.content)}` },
            article.short_description || article.number || argv.id,
            [{ action: 'search', cmd: 'jsn knowledge search <text>', description: 'Find more articles' }]);
        }) })
      .command({ command: 'bases [kb]', describe: 'Show each knowledge base\'s owner, managers, publish and retire process, article validity and user criteria',
        builder: p => p.strict().positional('kb', { type: 'string', describe: 'Knowledge base sys_id or exact title; all when omitted' })
          .epilogue('Warns when a base has no Can Read or Can Contribute criteria, and says what that means under glide.knowman.block_access_with_no_user_criteria.\nExample: jsn knowledge bases IT'),
        handler: wrap(async (argv, app) => {
          app.requireInstance();
          const data = await readKnowledgeBases(app.sdk, { kb: argv.kb });
          Object.defineProperty(data, '_formatted', { value: formatKnowledgeBases(data), enumerable: false });
          emit(app, argv, data, knowledgeBasesSummary(data), [{ action: 'audit', cmd: 'jsn knowledge audit', description: 'Find articles hidden from search or left in draft' }]);
        }) })
      .command({ command: 'audit', describe: 'Count published articles past or without Valid to, stale drafts and reviews, and published translations of retired articles',
        builder: p => p.strict()
          .option('kb', { type: 'string', describe: 'Knowledge base sys_id or exact title; all when omitted' })
          .option('older-than', { type: 'number', default: 90, describe: 'Days since a draft or review was last updated (1–3650)' })
          .option('limit', { type: 'number', default: 10, describe: `Sample rows per check (1–${AUDIT_LIMIT})` })
          .epilogue(`Counts every match, then shows up to --limit rows of each. Published articles past Valid to, or with it blank, do not appear in search, and nothing retires them.\nExample: jsn knowledge audit --kb IT --limit ${AUDIT_LIMIT} --out audit.json`),
        handler: wrap(async (argv, app) => {
          app.requireInstance();
          const data = await auditKnowledge(app.sdk, { kb: argv.kb, olderThan: argv.olderThan, limit: argv.limit });
          Object.defineProperty(data, '_formatted', { value: formatKnowledgeAudit(data), enumerable: false });
          emit(app, argv, data, knowledgeAuditSummary(data), [{ action: 'bases', cmd: 'jsn knowledge bases', description: 'Show knowledge bases and their criteria' }]);
        }) })
      .command({ command: 'templates [template]', describe: 'List article templates: their table, the fields each adds, and the bases that offer it',
        builder: p => p.strict().positional('template', { type: 'string', describe: 'Template name, table or sys_id; all when omitted' })
          .option('kb', { type: 'string', describe: 'Only the templates the article form offers in this base (title or sys_id)' })
          .epilogue('Templates come with Knowledge Management Advanced (com.snc.knowledge_advanced). A base that lists templates offers only those; a base that lists none offers every active template, as the form\'s template picker does.\nExample: jsn knowledge templates --kb IT\nExample: jsn knowledge templates "How To"'),
        handler: wrap(async (argv, app) => {
          app.requireInstance();
          const data = await readKnowledgeTemplates(app.sdk, { template: argv.template, kb: argv.kb });
          Object.defineProperty(data, '_formatted', { value: formatKnowledgeTemplates(data), enumerable: false });
          emit(app, argv, data, knowledgeTemplatesSummary(data), data.templates.filter(t => t.active).slice(0, 1).map(t => ({ action: 'create', cmd: `jsn knowledge create --kb ${data.knowledge_base?.sys_id ?? '<kb>'} --template ${t.sys_id} --title <title>${t.fields.filter(f => f.active).map(f => ` -f ${f.column}=<value>`).join('')}`, description: `Preview an article from ${t.name}` })));
        }) })
      .command(templateCreateCommand(wrap))
      .command(templateUpdateCommand(wrap))
      .command(templateFieldCommand(wrap))
      .command(knowledgeCreateCommand(wrap))
      .command(knowledgeUpdateCommand(wrap))
      .command(knowledgeLifecycleCommand('checkout', wrap))
      .command(knowledgeLifecycleCommand('publish', wrap))
      .command(knowledgeLifecycleCommand('retire', wrap))
      .command(knowledgeLifecycleCommand('republish', wrap))
      .command(knowledgeLifecycleCommand('recall', wrap))
      .command(blocksReadCommand(wrap))
      .command(blockCreateCommand(wrap))
      .command(blockUpdateCommand(wrap))
      .command(blockAddCommand(wrap))
      .command(blockRemoveCommand(wrap))
      .command(blockEnableCommand(wrap))
      .command(blockAuditCommand(wrap)),
  };
}
