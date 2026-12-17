import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';

const root = fileURLToPath(new URL('../', import.meta.url));
const TEST_BUDGET = 1000;

// Ambient state a developer's shell can carry into the suite. Tests that want one
// of these set it explicitly, so inheriting one only makes a result depend on the
// machine it ran on.
const AMBIENT_PERSONAL = [
  'SERVICENOW_OAUTH_TOKEN', 'SERVICENOW_OAUTH_CLIENT_ID', 'SERVICENOW_INSTANCE_URL', 'SERVICENOW_FORMAT',
  'SN_USERNAME', 'SN_PASSWORD', 'JSN_PROFILE', 'JSN_ALWAYS_WARM_SESSION', 'BW_SESSION', 'JSN_BW_BIN',
  'DOCS_STORAGE_DIR', 'JSN_DOCS_URL', 'JSN_SCHEDULES_MANIFEST_URL',
];

/**
 * The environment every suite child gets: task-owned home, config, cache and data
 * directories, and no inherited credential, session or instance.
 *
 * Isolation belongs here, once, rather than in each fixture: a test that no longer
 * overrides HOME/XDG still cannot read the developer's profiles. A test that wants
 * ambient behavior (an injected HOME, a broken config, a credential) passes its own
 * `base`, exactly as the environment-variable suites already do.
 */
export function suiteEnv({ base = process.env, home, tmp = os.tmpdir(), overrides = {} } = {}) {
  const env = { ...base };
  for (const name of AMBIENT_PERSONAL) delete env[name];
  const isolatedHome = home ?? path.join(tmp, 'home');
  return {
    ...env,
    HOME: isolatedHome,
    // Windows resolves os.homedir() from USERPROFILE, not HOME.
    USERPROFILE: isolatedHome,
    XDG_CONFIG_HOME: path.join(isolatedHome, '.config'),
    XDG_CACHE_HOME: path.join(isolatedHome, '.cache'),
    JSN_DATA_HOME: path.join(isolatedHome, '.jsn'),
    // A test that deliberately exercises an injected home, config or credential
    // overrides the defaults here rather than re-creating them.
    ...overrides,
  };
}

function collect(directory) {
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const filename = path.join(directory, entry.name);
    if (entry.isDirectory()) return collect(filename);
    return entry.isFile() && entry.name.endsWith('.test.js') ? [filename] : [];
  });
}

/**
 * Resolve the suite's test files. Normal runs use every offline test. PR CI
 * passes JSN_SELECTED_TESTS_FILE from the affected-test selector; that list
 * must be non-empty and stay inside cli/test. JSN_FULL_SUITE=1 explicitly
 * overrides a selection and runs the complete suite.
 */
function resolveTestFiles(root, allTests) {
  if (/^(1|true)$/i.test(process.env.JSN_FULL_SUITE || '')) {
    console.log('Full CLI test suite requested by JSN_FULL_SUITE override.');
    return allTests;
  }
  const selectionFile = process.env.JSN_SELECTED_TESTS_FILE;
  if (!selectionFile) return allTests;
  let selection;
  try {
    selection = JSON.parse(fs.readFileSync(selectionFile, 'utf8'));
  } catch (error) {
    throw new Error(`could not read selected-test file ${selectionFile}: ${error.message}`);
  }
  const files = selection?.selected;
  if (!Array.isArray(files) || files.length === 0) {
    throw new Error(`selected-test file ${selectionFile} contains no tests`);
  }
  const repoRoot = path.resolve(root, '..');
  const testRoot = path.join(root, 'test');
  const resolved = files.map((file) => {
    if (typeof file !== 'string' || !file) throw new Error(`invalid selected test entry: ${JSON.stringify(file)}`);
    const absolute = path.resolve(repoRoot, file);
    const relative = path.relative(testRoot, absolute);
    if (relative.startsWith('..') || path.isAbsolute(relative) || !absolute.endsWith('.test.js')) {
      throw new Error(`selected test escapes cli/test: ${file}`);
    }
    if (!fs.existsSync(absolute) || !fs.statSync(absolute).isFile()) {
      throw new Error(`selected test does not exist: ${file}`);
    }
    return absolute;
  });
  return [...new Set(resolved)].sort();
}

function main() {
  // macOS puts os.tmpdir() under the /var symlink, which the path guards refuse, so tests get its
  // real path. Node ignores TMPDIR on Windows.
  const realTmp = process.platform === 'win32' ? {} : { TMPDIR: fs.realpathSync(os.tmpdir()) };
  // One task-owned directory holds the suite's home, config, cache and data, so no
  // child can reach the developer's own. Removed when the run ends.
  const taskRoot = fs.mkdtempSync(path.join(realTmp.TMPDIR ?? os.tmpdir(), 'jsn-suite-'));
  const home = path.join(taskRoot, 'home');
  for (const directory of [home, path.join(home, '.config'), path.join(home, '.cache')]) {
    fs.mkdirSync(directory, { recursive: true });
  }
  // A caller-supplied path lets CI verify the runner's own summary in a later
  // step; otherwise the summary is private to this task directory.
  const countPath = process.env.JSN_TEST_COUNT_FILE || path.join(taskRoot, 'test-count.json');
  try {
    const allTests = collect(path.join(root, 'test')).sort();
    let testFiles;
    try {
      testFiles = resolveTestFiles(root, allTests);
    } catch (error) {
      console.error(`Test selection failed: ${error.message}`);
      process.exitCode = 1;
      return;
    }
    const result = spawnSync(process.execPath, [
      '--experimental-test-module-mocks', '--test', `--test-concurrency=${Math.max(4, os.availableParallelism())}`,
      '--test-reporter=spec', '--test-reporter-destination=stdout',
      `--test-reporter=${pathToFileURL(fileURLToPath(new URL('./test-count-reporter.mjs', import.meta.url))).href}`,
      `--test-reporter-destination=${countPath}`,
      ...process.argv.slice(2), ...testFiles,
      // Login now preflights credential storage. The suite runs on machines with
      // no unlocked keyring and in CI with none at all, so it declares the
      // documented plaintext opt-in once here; storage-specific suites override
      // this with their own injected stores and isolated environments.
    ], {
      cwd: root,
      stdio: 'inherit',
      env: {
        ...suiteEnv({ home }),
        ...realTmp,
        // The suite owns its credential store; a real keyring must never be reached.
        JSN_NO_SESSION_CACHE: '1',
        JSN_ALLOW_PLAINTEXT_CREDENTIAL_STORAGE: '1',
      },
    });
    if (result.error) throw result.error;
    let exitCode = result.status ?? 1;
    let countError = null;
    let tests = null;
    try {
      const summary = JSON.parse(fs.readFileSync(countPath, 'utf8'));
      if (Number.isInteger(summary.tests) && summary.tests > 0) tests = summary.tests;
      else countError = summary.error || `invalid registered test count: ${JSON.stringify(summary.tests)}`;
    } catch (error) {
      countError = `could not read runner summary ${countPath}: ${error.message}`;
    }
    if (tests === null) {
      console.error(`Test count budget check failed: ${countError}`);
      exitCode = exitCode || 1;
    } else {
      console.log(`Offline registered tests: ${tests} / ${TEST_BUDGET}`);
      if (tests > TEST_BUDGET) {
        console.error(`Test count budget failed: ${tests} registered tests exceeds the ${TEST_BUDGET} ceiling. Prefer extending existing workflow coverage over adding tests.`);
        exitCode = exitCode || 1;
      }
    }
    process.exitCode = exitCode;
  } finally {
    fs.rmSync(taskRoot, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
