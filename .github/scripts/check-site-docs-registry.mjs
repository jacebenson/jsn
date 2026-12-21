// Reject unregistered files under site/docs/ before CI change selection.
// Reuses the existing publication registries (site/config/guides.json and
// site/data/showcase-data.json) plus the explicit source-only contributor docs.
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';

const root = process.argv[2] ? path.resolve(process.argv[2]) : process.cwd();
const docsRoot = path.join(root, 'site', 'docs');

const CONTRIBUTOR_ALLOWLIST = new Set([
  'README.md',
  'maintainers/architecture.md',
  'maintainers/domain-model.md',
  'maintainers/feature-videos.md',
  'maintainers/releases.md',
  'maintainers/testing.md',
]);

function readJson(relPath) {
  return JSON.parse(fs.readFileSync(path.join(root, relPath), 'utf8'));
}

function normalizeRel(p) {
  return p.split(path.sep).join('/');
}

function collectFiles(dir, prefix = '') {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...collectFiles(full, rel));
    } else if (entry.isFile()) {
      out.push(normalizeRel(rel));
    }
  }
  return out;
}

const guides = readJson('site/config/guides.json');
const showcase = readJson('site/data/showcase-data.json');

const registered = new Set(CONTRIBUTOR_ALLOWLIST);
const missing = [];

for (const rel of Object.values(guides)) {
  if (typeof rel !== 'string' || !rel.trim()) continue;
  const norm = normalizeRel(rel.trim());
  registered.add(norm);
  if (!fs.existsSync(path.join(docsRoot, norm))) {
    missing.push(`site/docs/${norm} (referenced by site/config/guides.json)`);
  }
}

const showcaseItems = Array.isArray(showcase) ? showcase : (Array.isArray(showcase.features) ? showcase.features : []);
for (const item of showcaseItems) {
  if (typeof item?.docs !== 'string' || !item.docs.trim()) continue;
  const norm = normalizeRel(item.docs.trim());
  registered.add(norm);
  if (!fs.existsSync(path.join(docsRoot, norm))) {
    missing.push(`site/docs/${norm} (referenced by site/data/showcase-data.json)`);
  }
}

const actualFiles = collectFiles(docsRoot);
const unregistered = actualFiles.filter((rel) => !registered.has(rel));

if (unregistered.length > 0 || missing.length > 0) {
  if (unregistered.length > 0) {
    process.stderr.write(
      `Unregistered file(s) under site/docs/:\n` +
      unregistered.map((rel) => `  - site/docs/${rel}`).join('\n') +
      `\nRegister published pages in site/config/guides.json or site/data/showcase-data.json (with maintainer approval), or remove unapproved files.\n`,
    );
  }
  if (missing.length > 0) {
    process.stderr.write(
      `Missing registered documentation file(s):\n` +
      missing.map((entry) => `  - ${entry}`).join('\n') +
      `\n`,
    );
  }
  process.exit(1);
}

process.stdout.write(`Site docs registry check passed: ${actualFiles.length} registered file(s) under site/docs/.\n`);
