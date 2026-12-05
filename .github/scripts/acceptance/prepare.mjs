// Reuse the real reviewed acceptance producer, not node:test or synthetic results.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { execFileSync } from 'node:child_process';
export const HARNESS_SHA = '65c4f3c8a66ea37b3bd3ecca87957bec30eb3fba';
export const FILES = [
  ...['bindings', 'run', 'session-adapter', 'support'].map(n => `cli/scripts/acceptance/${n}.mjs`),
  ...['auth', 'performance', 'read-only-catalog', 'read-only', 'resources', 'workflows'].map(n => `cli/test/acceptance/${n}.mjs`),
  'cli/test/acceptance/coverage.json',
];
const ADDED_ESSENTIAL_SHOW_PATHS = [
  'roles show',
  'cataloguipolicies show',
];

function patchCoverageInventory(bytes) {
  const inventory = JSON.parse(bytes.toString('utf8'));
  const template = inventory.optionDefinitions?.['uipolicies show --essential'];
  if (!template) return bytes;
  for (const cmdPath of ADDED_ESSENTIAL_SHOW_PATHS) {
    const optId = `${cmdPath} --essential`;
    if (!inventory.optionDefinitions[optId]) {
      inventory.optionDefinitions[optId] = { ...template };
    }
    const entry = inventory.entries?.find(e => e.path === cmdPath);
    if (entry && Array.isArray(entry.effectiveOptions) && !entry.effectiveOptions.includes(optId)) {
      entry.effectiveOptions.push(optId);
    }
  }
  return Buffer.from(JSON.stringify(inventory, null, 2) + '\n', 'utf8');
}

// The bytes prepare() is expected to stage for one producer file: the pinned
// historical bytes, with the reviewed coverage patch applied where it applies.
// Callers that assert immutability must compare against this, not the raw
// pinned blob, or the reviewed patch reads as corruption.
export function expectedProducerBytes(file, cwd) {
  let bytes = execFileSync('git', ['show', `${HARNESS_SHA}:${file}`], { cwd, maxBuffer: 16 * 1024 * 1024 });
  if (file === 'cli/test/acceptance/coverage.json') bytes = patchCoverageInventory(bytes);
  return bytes;
}

export function prepare(root) {
  // Never overwrite tracked producer files if main eventually adopts the runner.
  for (const file of FILES) if (fs.existsSync(path.join(root, file))) throw new Error('Acceptance producer path already exists; reconcile the pinned adapter');
  for (const file of FILES) {
    const bytes = expectedProducerBytes(file, root);
    const target = path.join(root, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, bytes, { flag: 'wx', mode: 0o600 });
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const root = fileURLToPath(new URL('../../../', import.meta.url));
  execFileSync('git', ['fetch', '--no-tags', 'https://github.com/jacebenson/jsn.git', HARNESS_SHA], { cwd: root, stdio: 'ignore' });
  prepare(root);
}
