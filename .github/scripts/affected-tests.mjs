#!/usr/bin/env node
// Deterministic PR test selector for the offline CLI suite.
//
// The mapping is intentionally small and explicit: changed tests run
// themselves, changed runtime files under a mapped command family run that
// family's focused tests, and every affected run also runs all offline mocked
// YAML workflow cases. Anything shared, unknown, deleted, renamed or otherwise
// unsafe falls back to the full suite. Selection errors exit nonzero instead
// of running zero tests.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO_ROOT = path.resolve(fileURLToPath(new URL('../../', import.meta.url)));
const TEST_ROOT = path.join(REPO_ROOT, 'cli', 'test');

export const YAML_WORKFLOW_TEST = 'cli/test/yaml-workflow-mocks.test.js';

const tests = (...names) => names.map(name => `cli/test/${name}.test.js`);

// Explicit command-family family -> focused test mapping. Directory entries end
// with `/`; every other source entry is an exact repository-relative path.
export const COMMAND_FAMILIES = {
  auth: {
    sources: [
      'cli/src/commands/auth.js',
      'cli/src/auth.js',
      'cli/src/auth/',
      'cli/src/auth-recovery.js',
      'cli/src/basic-auth.js',
      'cli/src/basic-auth-report.js',
      'cli/src/browser-auth.js',
      'cli/src/browser-launch.js',
      'cli/src/session.js',
      'cli/src/session-recovery.js',
      'cli/src/impersonation.js',
      'cli/src/elevation.js',
    ],
    tests: tests(
      'auth-credential-coalescing', 'auth-credentials', 'auth-creds', 'auth-escape',
      'auth-logout', 'auth-mfa-v2', 'auth-mfa-v3', 'auth-oauth', 'auth-profile',
      'auth-recovery', 'auth-shared-workflow', 'auth-status-protections-cli',
      'basic-auth-users', 'basic-session-token', 'browser-launch',
      'credential-storage-platform', 'credential-storage-relative-path',
      'credential-store', 'credential-transport-security', 'elevation',
      'impersonation', 'session-cache-cli', 'session-cache-e2e', 'signin-retry',
    ),
  },
  records: {
    sources: [
      'cli/src/commands/records.js',
      'cli/src/records/',
      'cli/src/records-engine.js',
      'cli/src/record-capture.js',
      'cli/src/record-command-profiles.js',
      'cli/src/record-deleted.js',
      'cli/src/record-pipeline.js',
      'cli/src/record-profiles.js',
      'cli/src/record-undelete.js',
      'cli/src/record-watch.js',
      'cli/src/record-xml.js',
      'cli/src/record-xml-write.js',
      'cli/src/query-parse.js',
      'cli/src/query-validate.js',
      'cli/src/constrained-query.js',
      'cli/src/update-set-xml.js',
      'cli/src/import-sets.js',
    ],
    tests: tests(
      'condition-display-text', 'generic-write-validation', 'query-public-cli',
      'query-truncated', 'records-bulk', 'records-delete-many',
      'records-delete-refusal', 'records-export', 'records-import',
      'records-revert', 'records-undelete', 'records-undelete-related',
      'records-update-many', 'records-update-set-delete', 'update-set-import', 'write-back',
      'write-back-sanitizer',
    ),
  },
  flows: {
    sources: [
      'cli/src/commands/flows.js',
      'cli/src/commands/workflows.js',
      'cli/src/flow-clone-capture.js',
      'cli/src/flow-clone.js',
      'cli/src/flow-context.js',
      'cli/src/flow-create.js',
      'cli/src/flow-designer-interactive.js',
      'cli/src/flow-execution.js',
      'cli/src/flow-export.js',
      'cli/src/flow-inspection.js',
      'cli/src/flow-publish.js',
      'cli/src/flow-run-notes.js',
      'cli/src/flow-safe-edit.js',
      'cli/src/flow-search.js',
      'cli/src/flow-settings.js',
      'cli/src/flow-test.js',
      'cli/src/flow-triggers.js',
      'cli/src/flow-trigger-templates.js',
      'cli/src/flow-versioning.js',
      'cli/src/flow-why.js',
      'cli/src/workflow-graph.js',
      'cli/src/workflow-inspection.js',
      'cli/src/workflow-steps.js',
    ],
    tests: tests(
      'flow-authoring-write-guards', 'flow-capture-cross-invocation',
      'flow-trigger-template-create',
    ),
  },
  app: {
    sources: [
      'cli/src/commands/app.js',
      'cli/src/app-build-package.js',
      'cli/src/app-build-update-set.js',
      'cli/src/app-cleanup.js',
      'cli/src/app-convert.js',
      'cli/src/app-deploy.js',
      'cli/src/app-init.js',
      'cli/src/app-install-unit.js',
      'cli/src/app-metadata-link.js',
      'cli/src/app-plan.js',
      'cli/src/app-project.js',
      'cli/src/app-pull.js',
      'cli/src/app-record-js.js',
      'cli/src/app-schema.js',
      'cli/src/app-version.js',
      'cli/src/zip-writer.js',
    ],
    tests: tests('app-build-update-set', 'app-uninstall'),
  },
  docs: {
    sources: ['cli/src/commands/docs/', 'cli/src/docs-links.js'],
    tests: tests('docs-root-containment', 'docs-snapshot-recovery'),
  },
  midservers: {
    sources: [
      'cli/src/commands/midservers.js',
      'cli/src/midserver-direct.js',
      'cli/src/midserver-direct-processes.js',
      'cli/src/midserver-install.js',
      'cli/src/midserver-linux-remote.js',
      'cli/src/midserver-locations.js',
      'cli/src/midserver-queue.js',
      'cli/src/midserver-remote.js',
      'cli/src/midserver-remote-recipe.js',
      'cli/src/midserver-setup.js',
      'cli/src/midserver-windows-remote.js',
      'cli/src/midserver-zip.js',
    ],
    tests: tests(
      'midserver-direct-lifecycle', 'midserver-linux-remote', 'midserver-preflight',
    ),
  },
  access: {
    sources: [
      'cli/src/commands/access-analyzer.js',
      'cli/src/access-analyzer.js',
      'cli/src/access-analyzer-run.js',
      'cli/src/access-check.js',
    ],
    tests: tests('access-analyzer', 'access-check'),
  },
  codesearch: {
    sources: [
      'cli/src/commands/codesearch.js',
      'cli/src/codesearch-catalog.js',
      'cli/src/codesearch-graphql.js',
    ],
    tests: tests('codesearch'),
  },
  inventory: {
    sources: [
      'cli/src/commands/plugins.js',
      'cli/src/plugins.js',
      'cli/src/instance-inventory.js',
    ],
    tests: tests('instance-inventory', 'plugins'),
  },
  choices: {
    sources: ['cli/src/commands/choices.js', 'cli/src/choices.js'],
    tests: tests('choices'),
  },
  decisiontables: {
    sources: [
      'cli/src/commands/decisiontables.js',
      'cli/src/decision-table-crud.js',
      'cli/src/decision-table-evaluate.js',
      'cli/src/decision-table-inspection.js',
    ],
    tests: tests('decision-table-evaluate'),
  },
  layouts: {
    sources: [
      'cli/src/commands/forms.js',
      'cli/src/commands/lists.js',
      'cli/src/layouts.js',
    ],
    tests: tests('layouts-set-capture'),
  },
  updatesets: {
    sources: [
      'cli/src/commands/updatesets.js',
      'cli/src/commands/scopes.js',
      'cli/src/update-set-apply.js',
    ],
    tests: tests(
      'context-picker-retry', 'current-selection', 'updatesets-create-scope',
      'updatesets-set-current',
    ),
  },
  rules: {
    sources: [
      'cli/src/commands/b4rules.js',
      'cli/src/business-rule-warnings.js',
      'cli/src/field-check.js',
      'cli/src/field-behavior.js',
    ],
    tests: tests('field-troubleshooting', 'records-update-many'),
  },
  mcp: {
    sources: ['cli/src/commands/mcp.js', 'cli/src/mcp/'],
    tests: tests('mcp'),
  },
  restmessage: {
    sources: ['cli/src/restmessage-logs.js'],
    tests: tests('restmessage-logs'),
  },
  timewindow: {
    sources: ['cli/src/time-window.js'],
    tests: tests('time-window'),
  },
  extensions: {
    sources: ['cli/src/extensions.js'],
    tests: tests('extensions'),
  },
};

function isMappedSource(file, source) {
  return source.endsWith('/') ? file.startsWith(source) : file === source;
}

export function classifyPath(file) {
  if (file.startsWith('cli/test/')) {
    if (file.endsWith('.test.js')) return { kind: 'test', tests: [file] };
    return { kind: 'fallback', reason: `test harness or fixture path: ${file}` };
  }
  if (file === 'cli/package.json' || file === 'cli/package-lock.json') {
    return { kind: 'fallback', reason: `CLI dependency/config path: ${file}` };
  }
  if (file.startsWith('cli/scripts/') || file.startsWith('cli/bin/')) {
    return { kind: 'fallback', reason: `shared CLI tooling path: ${file}` };
  }
  if (file.startsWith('cli/src/')) {
    for (const [name, family] of Object.entries(COMMAND_FAMILIES)) {
      if (!family.sources.some(source => isMappedSource(file, source))) continue;
      if (!family.tests.length) return { kind: 'fallback', reason: `command family ${name} has no mapped tests: ${file}` };
      return { kind: 'family', family: name, tests: family.tests };
    }
    return { kind: 'fallback', reason: `shared or unknown CLI source path: ${file}` };
  }
  if (file.startsWith('.github/')) {
    return { kind: 'fallback', reason: `shared CI/tooling path: ${file}` };
  }
  if (file.startsWith('cli/')) {
    return { kind: 'fallback', reason: `unmapped CLI path: ${file}` };
  }
  if (file.startsWith('site/')) {
    return { kind: 'fallback', reason: `website path: ${file}` };
  }
  return { kind: 'fallback', reason: `unknown repository path: ${file}` };
}

export function parseNameStatus(output) {
  const tokens = output.split('\0');
  const entries = [];
  for (let index = 0; index < tokens.length;) {
    const status = tokens[index++];
    if (!status) continue;
    if (status.startsWith('R') || status.startsWith('C')) {
      const oldPath = tokens[index++];
      const newPath = tokens[index++];
      if (!oldPath || !newPath) throw new Error(`Malformed git diff entry: ${status}`);
      entries.push({ status, oldPath, path: newPath });
    } else {
      const file = tokens[index++];
      if (!file) throw new Error(`Malformed git diff entry: ${status}`);
      entries.push({ status, path: file });
    }
  }
  return entries.sort((left, right) => left.path.localeCompare(right.path) || left.status.localeCompare(right.status));
}

export function listAllTests(root = REPO_ROOT) {
  const collected = [];
  const visit = directory => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const full = path.join(directory, entry.name);
      if (entry.isDirectory()) visit(full);
      else if (entry.isFile() && entry.name.endsWith('.test.js')) {
        collected.push(path.relative(root, full).split(path.sep).join('/'));
      }
    }
  };
  visit(path.join(root, 'cli', 'test'));
  return collected.sort();
}

export function readDiff(base, head, root = REPO_ROOT) {
  let output;
  try {
    output = execFileSync('git', ['diff', '--name-status', '-z', '-M', base, head], {
      cwd: root,
      encoding: 'utf8',
      maxBuffer: 16 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (error) {
    const detail = String(error.stderr || error.message || error).trim();
    throw new Error(`could not diff ${base}..${head}: ${detail}`);
  }
  return parseNameStatus(output);
}

export function selectAffectedTests(entries, { fullTestFiles = listAllTests() } = {}) {
  const full = [...new Set(fullTestFiles)].sort();
  const reasons = [];
  const selected = new Set([YAML_WORKFLOW_TEST]);
  const families = new Set();

  if (entries.length === 0) reasons.push('no changed paths in diff');
  for (const entry of entries) {
    const status = entry.status || '';
    if (status.startsWith('D')) {
      reasons.push(`deleted path: ${entry.path}`);
      continue;
    }
    if (status.startsWith('R')) {
      reasons.push(`renamed path: ${entry.oldPath ?? '?'} -> ${entry.path}`);
      continue;
    }
    if (status.startsWith('C')) {
      reasons.push(`copied path: ${entry.oldPath ?? '?'} -> ${entry.path}`);
      continue;
    }
    if (!status.startsWith('A') && !status.startsWith('M')) {
      reasons.push(`unhandled diff status ${status || '?'}: ${entry.path}`);
      continue;
    }
    const result = classifyPath(entry.path);
    if (result.kind === 'fallback') {
      reasons.push(result.reason);
      continue;
    }
    if (result.kind === 'family') families.add(result.family);
    for (const test of result.tests) selected.add(test);
  }

  if (reasons.length) {
    return {
      mode: 'full',
      families: [],
      fallbackReason: [...new Set(reasons)].join('; '),
      selected: full,
    };
  }
  return {
    mode: 'affected',
    families: [...families].sort(),
    fallbackReason: null,
    selected: [...selected].sort(),
  };
}

function validateSelected(selection, root) {
  if (!selection.selected.includes(YAML_WORKFLOW_TEST)) {
    throw new Error(`selection must always include ${YAML_WORKFLOW_TEST}`);
  }
  if (!selection.selected.length) throw new Error('selection produced zero tests');
  const testRoot = path.join(root, 'cli', 'test');
  for (const test of selection.selected) {
    const absolute = path.resolve(root, test);
    const relative = path.relative(testRoot, absolute);
    if (relative.startsWith('..') || path.isAbsolute(relative) || !test.endsWith('.test.js')) {
      throw new Error(`selected test escapes cli/test: ${test}`);
    }
    if (!fs.existsSync(absolute) || !fs.statSync(absolute).isFile()) {
      throw new Error(`selected test does not exist: ${test}`);
    }
  }
}

function formatChanged(entry) {
  if (entry.oldPath) return `${entry.status} ${entry.oldPath} -> ${entry.path}`;
  return `${entry.status} ${entry.path}`;
}

export function runSelection({
  base, head, all = false, outFile, root = REPO_ROOT, log = console.log,
} = {}) {
  const fullTests = listAllTests(root);
  if (!fullTests.includes(YAML_WORKFLOW_TEST)) {
    throw new Error(`missing offline mocked YAML workflow test: ${YAML_WORKFLOW_TEST}`);
  }
  let entries = [];
  let selection;
  if (all) {
    selection = {
      mode: 'full',
      families: [],
      fallbackReason: 'explicit full-suite override',
      selected: fullTests,
    };
    log('Affected test selector override: running the full CLI test suite.');
  } else {
    if (!base || !head) throw new Error('both --base and --head (or BASE_SHA and HEAD_SHA) are required unless --all is used');
    entries = readDiff(base, head, root);
    selection = selectAffectedTests(entries, { fullTestFiles: fullTests });
  }
  validateSelected(selection, root);
  if (selection.selected.length === 0) throw new Error('selection produced zero tests');

  if (!all) {
    log(`Changed paths (${entries.length}):`);
    for (const entry of entries) log(`  ${formatChanged(entry)}`);
  }
  log(`Selection mode: ${selection.mode}`);
  if (selection.fallbackReason) log(`Fallback reason: ${selection.fallbackReason}`);
  if (selection.families.length) log(`Families: ${selection.families.join(', ')}`);
  log(`Selected tests (${selection.selected.length}):`);
  for (const test of selection.selected) log(`  ${test}`);

  if (outFile) {
    fs.mkdirSync(path.dirname(outFile), { recursive: true });
    fs.writeFileSync(outFile, `${JSON.stringify({
      mode: selection.mode,
      base: base ?? null,
      head: head ?? null,
      changedPaths: entries,
      families: selection.families,
      fallbackReason: selection.fallbackReason,
      selected: selection.selected,
    }, null, 2)}\n`);
  }
  return selection;
}

function parseArgs(argv) {
  const parsed = {
    base: process.env.BASE_SHA,
    head: process.env.HEAD_SHA,
    outFile: process.env.JSN_SELECTED_TESTS_FILE,
    all: /^(1|true)$/i.test(process.env.JSN_FULL_SUITE || ''),
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--all') parsed.all = true;
    else if (arg === '--base' || arg === '--head' || arg === '--out') {
      const value = argv[++index];
      if (!value || value.startsWith('--')) throw new Error(`missing value for ${arg}`);
      if (arg === '--base') parsed.base = value;
      else if (arg === '--head') parsed.head = value;
      else parsed.outFile = value;
    } else throw new Error(`unknown argument: ${arg}`);
  }
  return parsed;
}

function main() {
  try {
    const options = parseArgs(process.argv.slice(2));
    runSelection(options);
  } catch (error) {
    console.error(`affected-tests: ${error.message}`);
    process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) main();
