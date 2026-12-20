// Resolve a *built* frontend artifact (index.html + local JS/CSS) into
// deployable record payloads. Dependency-free: bundling (Vite, esbuild, etc.)
// stays with the artifact producer. Unsupported or escaping references fail
// closed before any record is written.
import fs from 'node:fs';
import path from 'node:path';
import { errUsage } from './errors.js';

export const VALID_TARGETS = ['uipage', 'spwidget', 'aiux'];

const SCRIPT_TYPES = new Set(['', 'module', 'text/javascript', 'application/javascript']);
const ASSET_SCHEME = /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i;
const TRAVERSAL = /(?:^|[\\/])\.\.(?:[\\/]|$)/;

function readJsonIfExists(filePath, label) {
  if (!fs.existsSync(filePath)) return null;
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf-8'));
  } catch (error) {
    throw errUsage(`Invalid ${label} JSON at ${filePath}: ${error.message}`);
  }
}

export function sanitizeName(raw) {
  return String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 40);
}

function attrValue(attrs, name) {
  const match = attrs.match(new RegExp(`(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'=<>\`]+))`, 'i'));
  if (!match) return null;
  return match[1] ?? match[2] ?? match[3] ?? '';
}

function relativeToRoot(realRoot, realPath) {
  return path.relative(realRoot, realPath).split(path.sep).join('/');
}

function assertInsideRoot(realRoot, realPath, reference, label) {
  const relative = path.relative(realRoot, realPath);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) {
    throw errUsage(`${label} "${reference}" resolves outside the artifact root; paths and symlinks must stay inside the artifact.`);
  }
}

function resolveAsset({ realRoot, baseDir, reference, label }) {
  const ref = String(reference || '').trim();
  if (!ref) throw errUsage(`${label} reference is empty.`);
  if (ASSET_SCHEME.test(ref)) {
    throw errUsage(`Unsupported remote ${label} reference "${ref}"; built artifacts must use local files only.`);
  }
  if (/[?#]/.test(ref)) {
    throw errUsage(`Unsupported ${label} reference "${ref}" with a query or fragment; reference the built file path directly.`);
  }
  let decoded;
  try {
    decoded = decodeURIComponent(ref);
  } catch {
    throw errUsage(`Invalid ${label} reference "${ref}".`);
  }
  if (decoded.includes('\0') || TRAVERSAL.test(decoded)) {
    throw errUsage(`Unsupported ${label} reference "${ref}": path traversal outside the artifact is not allowed.`);
  }
  // Vite emits leading "/" for assets relative to the build output directory.
  const relativeRef = decoded.replace(/^\/+/, '');
  const candidate = path.resolve(baseDir, relativeRef);
  let realPath;
  try {
    realPath = fs.realpathSync(candidate);
  } catch {
    throw errUsage(`${label} "${ref}" was not found in the artifact (${candidate}).`);
  }
  assertInsideRoot(realRoot, realPath, ref, label);
  let stat;
  try {
    stat = fs.statSync(realPath);
  } catch {
    throw errUsage(`${label} "${ref}" could not be read (${realPath}).`);
  }
  if (!stat.isFile()) throw errUsage(`${label} "${ref}" is not a regular file.`);
  return { realPath, relative: relativeToRoot(realRoot, realPath) };
}

function assertNoModuleReferences(code, label) {
  if (/(^|[;\n])\s*import\s+(?:[\w*{'"$]|from\b)/m.test(code)
    || /(^|[;\n])\s*export\s+(?:\*|\{[^}]*\})\s+from\s*['"]/m.test(code)
    || /\bimport\s*\(\s*['"`]/.test(code)) {
    throw errUsage(`${label} contains unresolved module imports; bundle the artifact (for example with Vite) before deploying so it is self-contained.`);
  }
}

function assertCssSelfContained(css, label) {
  const withoutComments = String(css).replace(/\/\*[\s\S]*?\*\//g, '');
  if (/@import\b/i.test(withoutComments)) {
    throw errUsage(`Unsupported CSS @import in ${label}; bundle or inline the stylesheet so the deployed record is self-contained.`);
  }
  const urlPattern = /url\(\s*(?:"([^"]*)"|'([^']*)'|([^)\s]*))\s*\)/gi;
  for (const match of withoutComments.matchAll(urlPattern)) {
    const value = (match[1] ?? match[2] ?? match[3] ?? '').trim();
    if (!/^(?:data:|#)/i.test(value)) {
      throw errUsage(`Unsupported CSS url(${value || 'empty'}) in ${label}; inline or pre-bundle assets so the deployed record is self-contained.`);
    }
  }
}

function assertHtmlSelfContained(html, entryLabel) {
  const forbidden = html.match(/<(img|iframe|video|audio|source|object|embed|link|script)\b/i);
  if (forbidden) {
    throw errUsage(`Unsupported HTML <${forbidden[1]}> in ${entryLabel}; built artifacts may contain only inline HTML, local CSS and local/inline JavaScript.`);
  }
  const attr = html.match(/\b(src|srcset|poster)\s*=/i);
  if (attr) {
    throw errUsage(`Unsupported HTML ${attr[1]} attribute in ${entryLabel}; built artifacts must be self-contained with local JS/CSS only.`);
  }
  for (const match of html.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style\s*>/gi)) {
    assertCssSelfContained(match[1], `${entryLabel} inline style`);
  }
  for (const match of html.matchAll(/\bstyle\s*=\s*(?:"([^"]*)"|'([^']*)')/gi)) {
    assertCssSelfContained(match[1] ?? match[2] ?? '', `${entryLabel} style attribute`);
  }
}

export function resolveBuiltArtifact(dirPath) {
  const rootDir = path.resolve(String(dirPath || '.'));
  if (!fs.existsSync(rootDir)) throw errUsage(`Directory not found: ${rootDir}`);
  if (!fs.statSync(rootDir).isDirectory()) throw errUsage(`Not a directory: ${rootDir}`);
  const realRoot = fs.realpathSync(rootDir);

  const aiuxJson = readJsonIfExists(path.join(rootDir, 'aiux.json'), 'aiux.json');
  const pkgJson = readJsonIfExists(path.join(rootDir, 'package.json'), 'package.json');
  const candidates = [
    path.join(rootDir, 'dist', 'index.html'),
    path.join(rootDir, 'index.html'),
    path.join(rootDir, 'src', 'client', 'index.html'),
  ];
  let entryCandidate = null;
  for (const candidate of candidates) {
    if (!fs.existsSync(candidate)) continue;
    if (!fs.statSync(candidate).isFile()) continue;
    entryCandidate = candidate;
    break;
  }
  if (!entryCandidate) {
    throw errUsage(`No index.html found in ${rootDir}. Build the frontend first (for example with Vite) and pass the directory containing dist/index.html or index.html.`);
  }
  const entryPath = fs.realpathSync(entryCandidate);
  assertInsideRoot(realRoot, entryPath, entryCandidate, 'Entry file');
  const baseDir = path.dirname(entryPath);
  let html = fs.readFileSync(entryPath, 'utf-8');
  const entryLabel = relativeToRoot(realRoot, entryPath);
  const inlinedAssets = [];
  const scriptChunks = [];
  const styleChunks = [];

  // Scripts first, so literal "<link>" text inside JavaScript is not mistaken
  // for a document stylesheet.
  html = html.replace(/<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi, (match, attrs, body) => {
    const src = attrValue(attrs, 'src');
    const type = (attrValue(attrs, 'type') || '').trim().toLowerCase();
    if (!SCRIPT_TYPES.has(type)) {
      throw errUsage(`Unsupported <script type="${type}"> in ${entryLabel}; only JavaScript module/classic scripts can be deployed.`);
    }
    if (src !== null) {
      const asset = resolveAsset({ realRoot, baseDir, reference: src, label: 'Script asset' });
      const code = fs.readFileSync(asset.realPath, 'utf-8');
      assertNoModuleReferences(code, `Script asset "${asset.relative}"`);
      scriptChunks.push({ source: asset.relative, code });
      inlinedAssets.push(asset.relative);
      return '';
    }
    if (!body.trim()) return '';
    const label = `Inline script #${scriptChunks.length + 1} in ${entryLabel}`;
    assertNoModuleReferences(body, label);
    scriptChunks.push({ source: label, code: body });
    return '';
  });

  html = html.replace(/<link\b([^>]*?)\/?>/gi, (match, attrs) => {
    const rel = (attrValue(attrs, 'rel') || '').trim().toLowerCase();
    const href = attrValue(attrs, 'href');
    if (rel.split(/\s+/).includes('stylesheet')) {
      if (href === null || !href.trim()) throw errUsage(`Stylesheet <link> in ${entryLabel} is missing href.`);
      const asset = resolveAsset({ realRoot, baseDir, reference: href, label: 'Stylesheet asset' });
      const css = fs.readFileSync(asset.realPath, 'utf-8');
      assertCssSelfContained(css, `Stylesheet asset "${asset.relative}"`);
      styleChunks.push({ source: asset.relative, css });
      inlinedAssets.push(asset.relative);
      return `<style>\n/*<![CDATA[*/\n${css}\n/*]]>*/\n</style>`;
    }
    throw errUsage(`Unsupported <link rel="${rel || 'unknown'}"> in ${entryLabel}; only local stylesheets are supported. Remove other asset links or bundle them into the artifact.`);
  });

  assertHtmlSelfContained(html, entryLabel);
  if (!scriptChunks.length) {
    throw errUsage(`No local or inline JavaScript found in ${entryLabel}; the artifact must include its built script.`);
  }

  const htmlWithoutLocalScripts = html.trim();
  const bodyMatch = htmlWithoutLocalScripts.match(/<body\b[^>]*>([\s\S]*?)<\/body>/i);
  const bodyHtml = (bodyMatch ? bodyMatch[1] : htmlWithoutLocalScripts).trim();
  const styles = styleChunks.map((chunk) => chunk.css).join('\n\n');
  const clientScript = scriptChunks.map((chunk) => chunk.code).join('\n\n');

  const defaultName = sanitizeName(aiuxJson?.name || pkgJson?.name || path.basename(rootDir));
  const description = String(aiuxJson?.description || pkgJson?.description || 'Deployed by jsn-aiux');

  return {
    rootDir,
    entryPath,
    html: htmlWithoutLocalScripts,
    htmlWithoutLocalScripts,
    bodyHtml,
    styles,
    clientScript,
    scriptChunks,
    inlinedAssets,
    hasAiuxJson: Boolean(aiuxJson),
    defaultName,
    description,
    bytes: Buffer.byteLength(htmlWithoutLocalScripts, 'utf-8') + scriptChunks.reduce((total, chunk) => total + Buffer.byteLength(chunk.code, 'utf-8'), 0),
  };
}

function scriptCodes(chunks) {
  const list = Array.isArray(chunks) ? chunks : [chunks];
  return list.map((chunk) => (typeof chunk === 'string' ? chunk : String(chunk?.code ?? ''))).filter((code) => code.length > 0);
}

export function wrapForSpWidgetClientScript(name, js, tagName = null) {
  const guardKey = `__jsn_aiux_loaded_${sanitizeName(name)}`;
  const codes = scriptCodes(js);
  const bindData = tagName
    ? [
        '  var c = this;',
        `  setTimeout(function() {`,
        `    var el = document.querySelector("${tagName}");`,
        '    if (el && c && c.data) el.data = c.data;',
        '  }, 0);',
      ]
    : [];
  if (codes.length <= 1) {
    const b64 = Buffer.from(codes[0] || '', 'utf-8').toString('base64');
    return [
      'api.controller = function() {',
      ...bindData,
      `  if (window.${guardKey}) return;`,
      `  window.${guardKey} = true;`,
      `  var bin = atob("${b64}");`,
      '  var bytes = new Uint8Array(bin.length);',
      '  for (var i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);',
      '  var code = new TextDecoder("utf-8").decode(bytes);',
      '  var s = document.createElement("script");',
      '  s.type = "module";',
      '  s.textContent = code;',
      '  document.head.appendChild(s);',
      '};',
    ].join('\n');
  }
  const chunks = JSON.stringify(codes.map((code) => Buffer.from(code, 'utf-8').toString('base64')));
  return [
    'api.controller = function() {',
    ...bindData,
    `  if (window.${guardKey}) return;`,
    `  window.${guardKey} = true;`,
    `  var chunks = ${chunks};`,
    '  for (var n = 0; n < chunks.length; n++) {',
    '    var bin = atob(chunks[n]);',
    '    var bytes = new Uint8Array(bin.length);',
    '    for (var i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);',
    '    var code = new TextDecoder("utf-8").decode(bytes);',
    '    var s = document.createElement("script");',
    '    s.type = "module";',
    '    s.textContent = code;',
    '    document.head.appendChild(s);',
    '  }',
    '};',
  ].join('\n');
}

export function wrapForUiPageClientScript(name, js) {
  const guardKey = `__jsn_aiux_loaded_${sanitizeName(name)}`;
  const codes = scriptCodes(js);
  if (codes.length <= 1) {
    const b64 = Buffer.from(codes[0] || '', 'utf-8').toString('base64');
    return [
      '(function() {',
      `  if (window.${guardKey}) return;`,
      `  window.${guardKey} = true;`,
      `  var bin = atob("${b64}");`,
      '  var bytes = new Uint8Array(bin.length);',
      '  var i = 0;',
      '  while (i !== bin.length) { bytes[i] = bin.charCodeAt(i); i += 1; }',
      '  var code = new TextDecoder("utf-8").decode(bytes);',
      '  var s = document.createElement("script");',
      '  s.type = "module";',
      '  s.textContent = code;',
      '  document.head.appendChild(s);',
      '})();',
    ].join('\n');
  }
  const chunks = JSON.stringify(codes.map((code) => Buffer.from(code, 'utf-8').toString('base64')));
  return [
    '(function() {',
    `  if (window.${guardKey}) return;`,
    `  window.${guardKey} = true;`,
    `  var chunks = ${chunks};`,
    '  for (var n = 0; n < chunks.length; n++) {',
    '    var bin = atob(chunks[n]);',
    '    var bytes = new Uint8Array(bin.length);',
    '    var i = 0;',
    '    while (i !== bin.length) { bytes[i] = bin.charCodeAt(i); i += 1; }',
    '    var code = new TextDecoder("utf-8").decode(bytes);',
    '    var s = document.createElement("script");',
    '    s.type = "module";',
    '    s.textContent = code;',
    '    document.head.appendChild(s);',
    '  }',
    '})();',
  ].join('\n');
}

export function wrapForJellyUiPage(html) {
  const withoutDoctype = html.replace(/<!DOCTYPE\s+html\s*>/i, '').trim();
  const xmlSafe = withoutDoctype.replace(/<(meta|link|input|br|hr)\b([^>]*?)(?<!\/)>/gi, '<$1$2 />');
  return `<?xml version="1.0" encoding="utf-8" ?>\n<j:jelly trim="false" xmlns:j="jelly:core" xmlns:g="glide" xmlns:j2="null" xmlns:g2="null">\n${xmlSafe}\n</j:jelly>`;
}

export function planAiuxDeploy({ dir = '.', target = 'uipage', name, description } = {}) {
  const normalizedTarget = String(target || 'uipage').toLowerCase();
  if (!VALID_TARGETS.includes(normalizedTarget)) {
    throw errUsage(`Invalid --target "${target}". Expected one of: ${VALID_TARGETS.join(', ')}`);
  }
  const bundle = resolveBuiltArtifact(dir);
  const resolvedName = sanitizeName(name || bundle.defaultName);
  if (!resolvedName) throw errUsage('Could not determine a valid --name (1-40 chars of letters, digits, _).');
  return {
    target: normalizedTarget,
    name: resolvedName,
    description: description || bundle.description,
    bundle,
  };
}
