#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseVersion, PRODUCTION_TAG_PATTERN, assertSha } from './release-contract.mjs';

const CANONICAL_REPOSITORY = 'https://github.com/jacebenson/jsn';
const PUBLISH_WORKFLOW = '.github/workflows/publish-prod.yml';
const REGISTRY = 'https://registry.npmjs.org';

function encodePackage(name) {
  return name.startsWith('@') ? `@${encodeURIComponent(name.slice(1))}` : encodeURIComponent(name);
}

function compareVersions(left, right) {
  const a = parseVersion(left, 'version');
  const b = parseVersion(right, 'version');
  for (let index = 0; index < 3; index += 1) {
    if (a[index] !== b[index]) return a[index] < b[index] ? -1 : 1;
  }
  return 0;
}

async function fetchJson(fetchImpl, url, label, { allow404 = false } = {}) {
  let response;
  try {
    response = await fetchImpl(url, { headers: { accept: 'application/json' } });
  } catch (error) {
    throw new Error(`Could not read npm ${label} from ${url}: ${error.message}`);
  }
  if (response.status === 404 && allow404) return null;
  if (!response.ok) {
    throw new Error(`npm ${label} request ${url} failed with status ${response.status}`);
  }
  try {
    return await response.json();
  } catch (error) {
    throw new Error(`npm ${label} response from ${url} was not valid JSON: ${error.message}`);
  }
}

function validateProvenanceStatement(statement, { name, version, integrity }) {
  if (statement?.predicateType !== 'https://slsa.dev/provenance/v1') {
    throw new Error('npm provenance statement has an unexpected predicateType');
  }
  const subjects = Array.isArray(statement.subject) ? statement.subject : [];
  const subject = subjects.find(entry => {
    if (typeof entry?.name !== 'string') return false;
    let decoded = entry.name;
    try { decoded = decodeURIComponent(entry.name); } catch { /* keep original */ }
    return decoded.endsWith(`${name}@${version}`);
  });
  if (!subject) throw new Error(`npm provenance statement does not name ${name}@${version}`);
  const workflow = statement.predicate?.buildDefinition?.externalParameters?.workflow;
  if (workflow?.path !== PUBLISH_WORKFLOW) {
    throw new Error(`npm provenance workflow path must be ${PUBLISH_WORKFLOW}`);
  }
  if (workflow?.repository !== CANONICAL_REPOSITORY) {
    throw new Error(`npm provenance workflow repository must be ${CANONICAL_REPOSITORY}`);
  }
  const eventName = statement.predicate?.buildDefinition?.internalParameters?.github?.event_name;
  if (!['workflow_dispatch', 'push'].includes(eventName)) {
    throw new Error('npm provenance must come from a canonical production publishing event');
  }
  const dependencies = statement.predicate?.buildDefinition?.resolvedDependencies;
  if (!Array.isArray(dependencies) || !dependencies.some(dep =>
    typeof dep?.uri === 'string' &&
    dep.uri.startsWith(`git+${CANONICAL_REPOSITORY}@`) &&
    /^[a-f0-9]{40}$/.test(dep?.digest?.gitCommit ?? ''))) {
    throw new Error('npm provenance does not include a canonical source commit');
  }
  if (typeof integrity === 'string' && integrity.startsWith('sha512-')) {
    const expectedHex = Buffer.from(integrity.slice('sha512-'.length), 'base64').toString('hex');
    const actualHex = subject.digest?.sha512;
    if (actualHex !== expectedHex) {
      throw new Error('npm provenance subject digest does not match the published package integrity');
    }
  } else {
    throw new Error('Published npm package metadata is missing sha512 integrity');
  }
}

async function verifyPublishedVersion({ fetchImpl, registry, name, version, metadata }) {
  if (!metadata || metadata.name !== name || metadata.version !== version) {
    throw new Error(`npm metadata for ${name}@${version} does not match the requested package version`);
  }
  const attestations = metadata.dist?.attestations;
  if (!attestations?.url) {
    throw new Error(`Published ${name}@${version} is missing npm provenance attestations`);
  }
  const expectedPrefix = `${registry}/-/npm/v1/attestations/`;
  if (typeof attestations.url !== 'string' || !attestations.url.startsWith(expectedPrefix)) {
    throw new Error('npm provenance attestation URL is not from the configured registry');
  }
  const payload = await fetchJson(fetchImpl, attestations.url, 'attestations');
  const list = Array.isArray(payload?.attestations) ? payload.attestations : null;
  if (!list) throw new Error('npm attestations response is missing an attestations array');
  const provenance = list.find(entry => entry?.predicateType === 'https://slsa.dev/provenance/v1');
  if (!provenance) throw new Error(`Published ${name}@${version} has no SLSA provenance attestation`);
  let statement;
  try {
    const encoded = provenance.bundle?.dsseEnvelope?.payload;
    if (typeof encoded !== 'string' || !encoded) throw new Error('missing DSSE payload');
    statement = JSON.parse(Buffer.from(encoded, 'base64').toString('utf8'));
  } catch (error) {
    throw new Error(`Published ${name}@${version} provenance payload is malformed: ${error.message}`);
  }
  validateProvenanceStatement(statement, { name, version, integrity: metadata.dist?.integrity });
}

export async function releasePublishPlan({
  cwd = process.cwd(), tag, sha, registry = REGISTRY, fetch: fetchImpl = globalThis.fetch,
}) {
  if (!PRODUCTION_TAG_PATTERN.test(tag ?? '')) {
    throw new Error(`Production tag must be vMAJOR.MINOR.PATCH without leading zeroes: ${tag}`);
  }
  assertSha(sha, 'Release SHA');
  const version = tag.slice(1);
  const manifest = JSON.parse(fs.readFileSync(path.join(cwd, 'package.json'), 'utf8'));
  if (manifest.name !== '@jacebenson/jsn') throw new Error(`Unexpected package name: ${manifest.name}`);
  if (manifest.version !== version) {
    throw new Error(`Package version ${manifest.version} does not match release tag ${tag}`);
  }
  if (typeof fetchImpl !== 'function') throw new Error('A fetch implementation is required to inspect the npm registry');

  const registryBase = String(registry).replace(/\/+$/, '');
  if (!/^https?:\/\//.test(registryBase)) throw new Error(`npm registry must be an HTTP(S) URL: ${registry}`);
  const encoded = encodePackage(manifest.name);
  const tags = await fetchJson(
    fetchImpl,
    `${registryBase}/-/package/${encoded}/dist-tags`,
    'dist-tags',
    { allow404: true },
  );
  if (tags !== null && (typeof tags !== 'object' || Array.isArray(tags))) {
    throw new Error('npm dist-tags response must be a JSON object');
  }
  const latest = tags?.latest ?? null;
  if (latest !== null) parseVersion(latest, 'npm latest dist-tag');

  const metadata = await fetchJson(
    fetchImpl,
    `${registryBase}/${encoded}/${encodeURIComponent(version)}`,
    'version metadata',
    { allow404: true },
  );

  if (metadata !== null) {
    await verifyPublishedVersion({
      fetchImpl, registry: registryBase, name: manifest.name, version, metadata,
    });
    if (!latest) {
      throw new Error(`Version ${version} is already published but npm has no latest dist-tag; manual review required`);
    }
    const comparison = compareVersions(version, latest);
    if (comparison === 0) {
      return { publish: false, reason: 'already-published-current-latest', version, latest };
    }
    if (comparison < 0) {
      return { publish: false, reason: 'already-published-newer-latest', version, latest };
    }
    throw new Error(`Version ${version} is published but npm latest is older (${latest}); refusing automatic dist-tag repair`);
  }

  if (latest) {
    if (compareVersions(version, latest) <= 0) {
      throw new Error(`Refusing to publish ${version}: npm latest is already ${latest}; keeping latest from moving backwards`);
    }
  }
  return { publish: true, reason: 'new-version', version, latest };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const result = await releasePublishPlan({
      cwd: process.cwd(),
      tag: process.env.RELEASE_TAG,
      sha: process.env.RELEASE_SHA,
      registry: process.env.NPM_REGISTRY || REGISTRY,
    });
    if (process.env.GITHUB_OUTPUT) {
      fs.appendFileSync(process.env.GITHUB_OUTPUT,
        `publish=${result.publish}\nreason=${result.reason}\nversion=${result.version}\nlatest=${result.latest ?? ''}\n`);
    }
    console.log(result.publish
      ? `Publishing ${result.version} to latest (${result.reason})`
      : `Skipping npm publish for ${result.version}: ${result.reason}; latest remains ${result.latest}`);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
