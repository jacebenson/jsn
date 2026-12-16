#!/usr/bin/env node
import { readFileSync, writeFileSync, mkdtempSync, rmSync, chmodSync, mkdirSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createRequire } from 'node:module';
import { runPreflight } from './preflight.mjs';
const root = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..');
const yaml = createRequire(join(root, 'cli/package.json'))('js-yaml');
const [scenarioArg, ...rest] = process.argv.slice(2);
if (!scenarioArg) throw new Error('Usage: run.mjs <scenario.yaml> [--validate | --profile NAME --expect-instance URL [--expect-user NAME] [--require-admin]]');
const scenarioFile = resolve(scenarioArg), scenarioDir = dirname(scenarioFile);
const scenario = yaml.load(readFileSync(scenarioFile, 'utf8'));
const isObj = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const fail = message => { throw new Error(message); };
function parseArgs(argv) {
  const flags = {}, valued = ['profile', 'expect-instance', 'expect-user'];
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i], name = flag.slice(2);
    if (flag === '--validate') flags.validate = true;
    else if (flag === '--require-admin') flags.requireAdmin = true;
    else if (!valued.includes(name)) fail(`Unknown option: ${flag}`);
    else if (!argv[i + 1] || argv[i + 1].startsWith('--')) fail(`${flag} needs a value`);
    else flags[name] = argv[++i];
  }
  return flags;
}
function validate() {
  const top = new Set(['run', 'steps', 'setup', 'cases', 'cleanup']), stepKeys = new Set(['name', 'argv', 'data_file', 'file', 'poll', 'save', 'expect']);
  if (!isObj(scenario) || Object.keys(scenario).some(key => !top.has(key))) fail('scenario must be an object with run, steps (or setup/cases), cleanup');
  const hasSteps = Array.isArray(scenario.steps) && scenario.steps.length > 0;
  const hasCases = Array.isArray(scenario.cases) && scenario.cases.length > 0;
  if (!scenario.run?.prefix || (!hasSteps && !hasCases) || !Array.isArray(scenario.cleanup)) fail('scenario needs run.prefix, steps[] or cases[], and cleanup[]');
  if (hasSteps && hasCases) fail('scenario must use steps[] or setup/cases, not both');
  if (scenario.setup !== undefined && !hasCases) fail('setup requires cases');
  const known = new Set(['profile', 'run.name', 'run.slug', 'runtime.user']);
  const check = step => {
    if (!isObj(step)) fail('step must be an object');
    for (const key of Object.keys(step)) if (!stepKeys.has(key)) fail(`unknown step key: ${key}`);
    if (!step.name || !Array.isArray(step.argv) || !step.argv.length || !step.argv.every(value => typeof value === 'string')) fail(`${step.name || 'step'}: name and non-empty string argv[] required`);
    if (!isObj(step.expect) || !Number.isInteger(step.expect.exit) || !isObj(step.expect.json || {}) || Object.keys(step.expect).some(key => !['exit', 'json'].includes(key))) fail(`${step.name}: expect wants exit and optional json`);
    const texts = [...step.argv, ...Object.values(step.expect.json || {}).filter(value => typeof value === 'string')];
    if (step.data_file && step.file) fail(`${step.name}: use data_file or file, not both`);
    if (step.data_file) {
      const asset = resolve(scenarioDir, step.data_file), body = readFileSync(asset, 'utf8');
      if (!asset.startsWith(scenarioDir + sep) || !isObj(yaml.load(body)) || !step.argv.includes('${data_file}')) fail(`${step.name}: data_file must stay in scenario dir, parse as an object, and be used as \${data_file}`);
      texts.push(body);
    }
    if (step.file) {
      const asset = resolve(scenarioDir, step.file), body = readFileSync(asset, 'utf8');
      if (!asset.startsWith(scenarioDir + sep) || !body.trim() || !step.argv.includes('${file}')) fail(`${step.name}: file must stay in scenario dir, be nonempty text, and be used as \${file}`);
      texts.push(body);
    }
    if (step.poll !== undefined) {
      if (!isObj(step.poll) || Object.keys(step.poll).some(key => !['attempts', 'delay_ms'].includes(key))) fail(`${step.name}: poll wants optional attempts and delay_ms`);
      if (step.poll.attempts !== undefined && !(Number.isInteger(step.poll.attempts) && step.poll.attempts >= 1 && step.poll.attempts <= 120)) fail(`${step.name}: poll.attempts must be 1..120`);
      if (step.poll.delay_ms !== undefined && !(Number.isInteger(step.poll.delay_ms) && step.poll.delay_ms >= 0 && step.poll.delay_ms <= 30000)) fail(`${step.name}: poll.delay_ms must be 0..30000`);
    }
    for (const text of texts) for (const [, key] of String(text).matchAll(/\$\{([^}]+)\}/g)) if (!((key === 'data_file' && step.data_file) || (key === 'file' && step.file)) && !known.has(key)) fail(`${step.name}: unknown variable \${${key}}`);
    if (step.save !== undefined && !isObj(step.save)) fail(`${step.name}: save must be an object`);
    for (const [key, path] of Object.entries(step.save || {})) {
      if (!/^[a-z_][a-z0-9_]*$/i.test(key) || typeof path !== 'string') fail(`${step.name}: bad save ${key}`);
      known.add(key);
    }
  };
  if (hasCases) {
    if (scenario.setup !== undefined) {
      if (!Array.isArray(scenario.setup)) fail('setup must be an array');
      scenario.setup.forEach(step => check(step));
    }
    const caseNames = new Set();
    for (const item of scenario.cases) {
      if (!isObj(item) || Object.keys(item).some(key => !['name', 'steps'].includes(key)) || !item.name || typeof item.name !== 'string' || !Array.isArray(item.steps) || !item.steps.length) fail('each case needs name and non-empty steps[]');
      if (caseNames.has(item.name)) fail(`duplicate case name: ${item.name}`);
      caseNames.add(item.name);
      item.steps.forEach(step => check(step));
    }
  } else scenario.steps.forEach(step => check(step));
  scenario.cleanup.forEach(step => check(step));
}
const runName = `${scenario.run.prefix}-${Date.now().toString(36)}-${randomBytes(3).toString('hex')}`;
const vars = { 'run.name': runName, 'run.slug': runName.replaceAll('-', '_') };
const cli = process.env.JSN_YAML_DEMO_CLI || join(root, 'cli/bin/jsn.js');
const outcomes = [];
let failed = false, started = false, errorMessage = null, flags = {}, temp = null;
const reportStarted = process.hrtime.bigint();
const elapsedMs = start => Math.round(Number(process.hrtime.bigint() - start) / 1e3) / 1000;
const CONTEXT_LOCK = process.env.JSN_YAML_CONTEXT_LOCK || join(tmpdir(), 'jsn-yaml-context.lock');
const sleepSync = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
function acquireContextLock() {
  const deadline = Date.now() + 120000;
  for (;;) {
    try {
      mkdirSync(CONTEXT_LOCK, { mode: 0o700 });
      return { release() { try { rmSync(CONTEXT_LOCK, { recursive: true, force: true }); } catch { /* best effort */ } } };
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error;
      try { if (Date.now() - statSync(CONTEXT_LOCK).mtimeMs > 120000) rmSync(CONTEXT_LOCK, { recursive: true, force: true }); } catch { /* stale lock cleanup is best effort */ }
      if (Date.now() > deadline) throw new Error(`Timed out waiting for shared context lock: ${CONTEXT_LOCK}`);
      sleepSync(50);
    }
  }
}
// ServiceNow's session picker endpoint is not safe for concurrent reads from
// the same authenticated profile. Serialize steps that read or assert capture
// context across parallel scenario processes.
function contextLockNeeded(args) {
  const [first, second] = args;
  if ((first === 'scopes' || first === 'updatesets') && ['current', 'set', 'ignore', 'complete'].includes(second)) return true;
  return args.includes('--expect-scope') || args.includes('--expect-update-set') || args.includes('--impersonate') || args.includes('--write-mode');
}
function interpolate(value, scope = vars) {
  return String(value).replace(/\$\{([^}]+)\}/g, (_, key) => {
    if (!(key in scope)) throw new Error(`Unresolved variable \${${key}}`);
    return String(scope[key]);
  });
}
function expectedValue(value, scope) {
  if (typeof value !== 'string') return value;
  const exact = value.match(/^\$\{([^}]+)\}$/);
  if (!exact) return interpolate(value, scope);
  if (!(exact[1] in scope)) throw new Error(`Unresolved variable \${${exact[1]}}`);
  return scope[exact[1]];
}
const getPath = (value, path) => path.split('.').reduce((current, key) => current == null ? undefined : current[key], value);
function runStep(step, kind, caseName) {
  const out = { kind, name: step.name }; if (caseName) out.case = caseName; outcomes.push(out);
  const startedAt = process.hrtime.bigint();
  let attemptsRun = 0;
  const finish = passed => { out.calls = attemptsRun; out.duration_ms = elapsedMs(startedAt); out.status = passed ? 'passed' : 'failed'; return passed; };
  const attempts = step.poll ? (step.poll.attempts ?? 1) : 1;
  const delay = step.poll ? (step.poll.delay_ms ?? 0) : 0;
  try {
    let scope = vars;
    if (step.data_file) {
      const asset = yaml.load(interpolate(readFileSync(resolve(scenarioDir, step.data_file), 'utf8')));
      temp ||= mkdtempSync(join(tmpdir(), 'jsn-yaml-demo-')); const rendered = join(temp, `${outcomes.length}-${kind}.json`);
      writeFileSync(rendered, JSON.stringify(asset), { mode: 0o600 }); chmodSync(rendered, 0o600);
      out.data_file = { asset: step.data_file, json: rendered, mode: '0600' }; scope = { ...vars, data_file: rendered };
    }
    if (step.file) {
      const text = interpolate(readFileSync(resolve(scenarioDir, step.file), 'utf8'), scope);
      temp ||= mkdtempSync(join(tmpdir(), 'jsn-yaml-demo-'));
      const rendered = join(temp, `${outcomes.length}-${kind}-${step.file.split('/').pop()}`);
      writeFileSync(rendered, text, { mode: 0o600 }); chmodSync(rendered, 0o600);
      out.file = { asset: step.file, path: rendered, mode: '0600' }; scope = { ...scope, file: rendered };
    }
    for (let attempt = 1; attempt <= attempts; attempt++) {
      delete out.error; delete out.mismatch; out.observed = {}; out.status = undefined;
      const stepArgs = step.argv.map(value => interpolate(value, scope));
      out.argv = ['--profile', vars.profile, ...stepArgs, '--json'];
      attemptsRun = attempt;
      const lock = contextLockNeeded(stepArgs) ? acquireContextLock() : null;
      let result;
      try {
        result = spawnSync(process.execPath, [cli, ...out.argv], { encoding: 'utf8', timeout: 120000, maxBuffer: 16 * 1024 * 1024 });
      } finally {
        if (lock) lock.release();
      }
      out.exit = result.status; out.timed_out = Boolean(result.error); if (result.error) out.error = result.error.message;
      let body = null; try { body = JSON.parse(result.stdout || ''); } catch { /* reported below */ }
      if (!body && result.stdout) out.stdout = result.stdout.trim().slice(0, 1000); if (!body && result.stderr) out.stderr = result.stderr.trim().slice(0, 1000);
      let ok = result.status === step.expect.exit && body?.ok === true;
      if (result.status !== step.expect.exit) out.error = out.error || `exit ${result.status} != ${step.expect.exit}`;
      if (!body && !out.error) out.error = 'CLI did not print a JSON envelope';
      if (out.exit === 0 && body?.ok === true && step.save) for (const [key, path] of Object.entries(step.save)) {
        const value = getPath(body, path);
        if (value === undefined || value === null || value === '') { ok = false; out.error = out.error || `Unresolved save ${key}: ${path}`; }
        else { vars[key] = value; out.observed[path] = value; }
      }
      for (const [path, expectedRaw] of Object.entries(step.expect.json || {})) {
        const actual = getPath(body, path), expected = expectedValue(expectedRaw, scope);
        out.observed[path] = actual; if (JSON.stringify(actual) !== JSON.stringify(expected)) { ok = false; out.mismatch = { path, expected, actual }; }
      }
      if (attempts > 1) out.attempts = attempt;
      if (ok) return finish(true);
      if (attempt < attempts) { const delayBuffer = new Int32Array(new SharedArrayBuffer(4)); Atomics.wait(delayBuffer, 0, 0, delay); }
      else return finish(false);
    }
  } catch (error) {
    out.calls = attemptsRun; out.duration_ms = elapsedMs(startedAt);
    out.status = kind === 'cleanup' ? 'skipped_unresolved' : 'failed'; out.error = error.message; return false;
  }
}

const setupReport = { steps: 0, duration_ms: 0 };
const caseReports = [];
try {
  flags = parseArgs(rest); validate();
  if (!flags.validate) {
    if (!flags.profile || !flags['expect-instance']) fail('--profile and --expect-instance are required');
    vars.profile = flags.profile;
    const preflight = runPreflight({ cli, profile: flags.profile, expectInstance: flags['expect-instance'], expectUser: flags['expect-user'], requireAdmin: flags.requireAdmin === true });
    outcomes.push(...preflight.outcomes); if (!preflight.ok) fail(`preflight refused: ${preflight.error}`);
    Object.assign(vars, preflight.vars); started = true;
    if (scenario.cases) {
      if (scenario.setup?.length) {
        const setupStarted = process.hrtime.bigint();
        setupReport.steps = scenario.setup.length;
        for (const step of scenario.setup) if (!runStep(step, 'setup')) { failed = true; break; }
        setupReport.duration_ms = elapsedMs(setupStarted);
      }
      if (!failed) for (const item of scenario.cases) {
        const caseStarted = process.hrtime.bigint();
        let passed = true;
        for (const step of item.steps) if (!runStep(step, 'step', item.name)) { passed = false; break; }
        caseReports.push({ name: item.name, steps: item.steps.length, status: passed ? 'passed' : 'failed', duration_ms: elapsedMs(caseStarted) });
        if (!passed) { failed = true; break; }
      }
    } else for (const step of scenario.steps) if (!runStep(step, 'step')) { failed = true; break; }
  }
} catch (error) { failed = true; errorMessage = error.message;
} finally {
  if (started) for (const step of scenario.cleanup) if (!runStep(step, 'cleanup') && outcomes.at(-1).status !== 'skipped_unresolved') failed = true;
  if (temp) rmSync(temp, { recursive: true, force: true });
}
if (flags.validate) {
  if (failed) console.error(errorMessage || outcomes.at(-1)?.error || 'validation failed');
  else {
    const steps = scenario.cases ? (scenario.setup?.length || 0) + scenario.cases.reduce((total, item) => total + item.steps.length, 0) : scenario.steps.length;
    console.log(JSON.stringify({ valid: true, scenario: scenarioFile, steps, cleanup: scenario.cleanup.length, ...(scenario.cases ? { cases: scenario.cases.length } : {}) }, null, 2));
  }
} else {
  const summary = {
    duration_ms: elapsedMs(reportStarted),
    cli_calls: outcomes.reduce((total, outcome) => total + (outcome.status === 'skipped_unresolved' ? 0 : (outcome.calls ?? 1)), 0),
    setup: setupReport,
    cases: caseReports,
    cleanup: { steps: scenario.cleanup.length, outcomes: outcomes.filter(outcome => outcome.kind === 'cleanup').length },
  };
  console.log(JSON.stringify({ ok: !failed, error: errorMessage || undefined, scenario: scenarioFile, profile: flags.profile || null, run_name: vars['run.name'], group_id: vars.group_id || null, variables: Object.fromEntries(Object.entries(vars).filter(([key]) => key !== 'profile')), summary, outcomes }, null, 2));
}
process.exitCode = failed ? 1 : 0;
