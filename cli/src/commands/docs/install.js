import fs from 'node:fs';
import path from 'node:path';
import { docsReaderLease } from './locks.js';
import { resolveDocsDbPath, resolveDocsRelease, getDocsSourceDir } from './db.js';
import { fetchReleaseManifest, installSnapshot, snapshotEstimate, validateDatabase, installDatabase, DEFAULT_MANIFEST_URL } from './snapshot.js';
import { errUsageHint } from '../../errors.js';

export async function installDocumentation(source, options = {}) {
  const release = resolveDocsRelease(options.release);
  const target = resolveDocsDbPath(release);
  if (source === 'skip') return { source, release, skipped: true };
  if (source === 'snapshot') {
    const { manifestURL, manifest } = options.manifest ? { manifest: options.manifest, manifestURL: options.manifestURL || DEFAULT_MANIFEST_URL } : await fetchReleaseManifest({ ...options, release });
    process.stderr.write(`Prebuilt searchable database: ${snapshotEstimate(manifest)}.\n`);
    return installSnapshot({ manifestURL, manifest, release, dbPath: target });
  }
  if (source !== 'github') throw errUsageHint('Choose a documentation source.', 'Use jsn docs install --source snapshot|github|skip');
  process.stderr.write('Raw GitHub source: approximately 51,000 files plus local indexing; estimated 5–25 minutes including semantic indexing (prior runs ~5 minutes; validation full build ~21 minutes; actual time and size vary).\n');
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const staging = fs.mkdtempSync(path.join(path.dirname(target), '.github-install-'));
  try {
    const { syncDocs } = await import('./sync.js');
    const { ingestDocs } = await import('./ingest.js');
    const repoDir = getDocsSourceDir(release), dbPath = path.join(staging, 'docs.db');
    syncDocs({ release, repoDir, markdownDir: path.join(repoDir, 'markdown'), noIngest: true, embed: false });
    const releaseSource = docsReaderLease(repoDir);
    let result;
    try { result = ingestDocs({ dbPath, roots: [{ dir: path.join(repoDir, 'markdown'), prefix: '' }], embed: true }); }
    finally { releaseSource(); }
    if (result.errors) throw new Error('Raw documentation indexing failed; existing index retained');
    validateDatabase(dbPath);
    installDatabase(dbPath, target, { afterInstall: () => fs.rmSync(`${target}.snapshot.json`, { force: true }) });
    return { source, release, documents: result.count, dbPath: target };
  } finally { fs.rmSync(staging, { recursive: true, force: true }); }
}
