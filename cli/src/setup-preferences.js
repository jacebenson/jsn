import * as prompts from './prompts.js';
const { confirm, select, input } = prompts;
import { saveConfig } from './config.js';

export const AI_ACCESS_LEVELS = ['AI:0', 'AI:R', 'AI:W', 'AI:X'];

export const AI_ACCESS_CHOICES = [
  { name: 'AI:0 — No AI (human-only CLI)', value: 'AI:0' },
  { name: 'AI:R — AI Read-only (inspect, query, explain; block all changes)', value: 'AI:R' },
  { name: 'AI:W — AI Read & Write (guarded changes; block script execution)', value: 'AI:W' },
  { name: 'AI:X — AI Execute (full read, write, and script/test execution)', value: 'AI:X' },
];

export function normalizeAiAccess(value) {
  if (value === undefined || value === null || value === '') return null;
  const upper = String(value).trim().toUpperCase();
  return AI_ACCESS_LEVELS.includes(upper) ? upper : null;
}

export function aiAccessDefaults(level) {
  const normalized = normalizeAiAccess(level);
  if (normalized === 'AI:R') return { ai_access: 'AI:R', read_only: true, skip_confirmations: false, include_counts: true };
  if (normalized === 'AI:W') return { ai_access: 'AI:W', read_only: false, skip_confirmations: false, include_counts: true };
  if (normalized === 'AI:X') return { ai_access: 'AI:X', read_only: false, skip_confirmations: false, include_counts: true };
  if (normalized === 'AI:0') return { ai_access: 'AI:0', read_only: false, skip_confirmations: false, include_counts: true };
  return null;
}

export async function askAiAccess(defaultLevel = 'AI:R', promptFns = { select }) {
  return promptFns.select({
    message: 'How will AI use this connection? (0rwx.com)',
    choices: AI_ACCESS_CHOICES,
    default: normalizeAiAccess(defaultLevel) || 'AI:R',
  });
}

export function connectionPreferences(config, existing = {}, flags = {}) {
  const saved = { read_only: false, skip_confirmations: false, include_counts: true, ai_access: null };
  // Legacy profiles retain their historical defaults when a field is absent.
  const source = Object.keys(existing).length ? existing : (config.connectionDefaults || {});
  if (normalizeAiAccess(source.ai_access)) saved.ai_access = normalizeAiAccess(source.ai_access);
  for (const key of ['read_only', 'skip_confirmations', 'include_counts']) {
    if (typeof source[key] === 'boolean') saved[key] = source[key];
  }
  const flagAi = normalizeAiAccess(flags['ai-access'] ?? flags.aiAccess);
  if (flagAi) {
    Object.assign(saved, aiAccessDefaults(flagAi));
  }
  for (const key of ['read_only', 'skip_confirmations', 'include_counts']) {
    const flag = key.replaceAll('_', '-');
    if (typeof flags[flag] === 'boolean') saved[key] = flags[flag];
  }
  return {
    read_only: Boolean(saved.read_only),
    skip_confirmations: Boolean(saved.skip_confirmations),
    include_counts: Boolean(saved.include_counts),
    ...(saved.ai_access ? { ai_access: saved.ai_access } : {}),
  };
}

export async function askConnectionPreferences(defaults, promptFns = { confirm, select }) {
  const ai_access = promptFns.select
    ? await askAiAccess(defaults.ai_access || (defaults.read_only ? 'AI:R' : 'AI:W'), promptFns)
    : (defaults.ai_access || null);
  const preset = aiAccessDefaults(ai_access) || defaults;
  if (ai_access === 'AI:R') {
    return {
      ai_access,
      read_only: true,
      skip_confirmations: false,
      include_counts: await promptFns.confirm({ message: 'Include result totals on list commands?', default: preset.include_counts }),
    };
  }
  return {
    ...(ai_access ? { ai_access } : {}),
    read_only: ai_access ? false : await promptFns.confirm({ message: 'Read-only connections (block changes)?', default: defaults.read_only }),
    skip_confirmations: !(await promptFns.confirm({ message: 'Confirm before deleting records?', default: !preset.skip_confirmations })),
    include_counts: await promptFns.confirm({ message: 'Include result totals on list commands?', default: preset.include_counts }),
  };
}

export async function chooseConnectionPreferences(config, flags = {}, promptFns = { confirm, select }) {
  const defaults = connectionPreferences(config, {}, flags);
  const tier = defaults.ai_access ? `${defaults.ai_access} · ` : '';
  const summary = `${tier}${defaults.read_only ? 'read-only' : 'writes allowed'} · delete confirmations ${defaults.skip_confirmations ? 'off' : 'on'} · result totals ${defaults.include_counts ? 'on' : 'off'}`;
  if (await promptFns.confirm({ message: `Accept defaults? ${summary}`, default: true })) return defaults;
  return connectionPreferences(config, await askConnectionPreferences(defaults, promptFns), flags);
}

export async function configureDocumentation(config, prompts = { input, confirm }) {
  const { docsServiceUrl, DEFAULT_DOCS_URL } = await import('./commands/docs/client.js');
  const current = config.docs || { source: 'hosted', url: DEFAULT_DOCS_URL };
  const hosted = await prompts.confirm({ message: 'Use JSN-hosted documentation?', default: current.source === 'hosted' });
  const next = { source: hosted ? 'hosted' : 'custom', url: DEFAULT_DOCS_URL };
  if (!hosted && await prompts.confirm({ message: 'Run a local documentation server for you?', default: current.source !== 'custom' })) {
    next.source = 'local';
    const { ensureLocalDocumentation } = await import('./commands/docs/local.js');
    next.url = (await ensureLocalDocumentation()).url;
  } else if (!hosted) {
    next.url = await prompts.input({ message: 'Docs service base URL:', default: current.source === 'custom' ? current.url : 'http://127.0.0.1:3000',
      validate: value => { try { docsServiceUrl(value); return true; } catch (error) { return error.message; } } });
    next.url = docsServiceUrl(next.url);
  }
  config.docs = next;
  saveConfig(config);
  return next;
}

export async function configureGlobalDefaults(config, { documentation = true, prompts = { confirm, select, input } } = {}) {
  const preferences = await askConnectionPreferences(connectionPreferences(config), prompts);
  config.connectionDefaults = preferences;
  saveConfig(config);
  if (documentation) await configureDocumentation(config, prompts);
  return preferences;
}
