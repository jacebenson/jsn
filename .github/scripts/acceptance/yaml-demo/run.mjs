#!/usr/bin/env node
import { readFileSync, writeFileSync, mkdtempSync, rmSync, chmodSync, mkdirSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createRequire } from 'node:module';
import { runPreflight } from './preflight.mjs';
const root = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..');
const yaml = createRequire(join(root, 'cli/package.json'))('js-yaml');
const [scenarioArg, ...rest] = process.argv.slice(2);
if (!scenarioArg) throw new Error('Usage: run.mjs <scenario.yaml> [--validate | --profile NAME --expect-instance URL [--expect-user NAME] [--require-admin] [--actors-file PRIVATE_JSON]]');
const scenarioFile = resolve(scenarioArg), scenarioDir = dirname(scenarioFile);
const scenario = yaml.load(readFileSync(scenarioFile, 'utf8'));
const isObj = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const fail = message => { throw new Error(message); };
function parseArgs(argv) {
  const flags = {}, valued = ['profile', 'expect-instance', 'expect-user', 'actors-file'];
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
function loadActors(file) {
  if (!file) fail('--actors-file is required when a step names a profile');
  const actorFile = resolve(file);
  let stat;
  try { stat = statSync(actorFile); } catch (error) { fail(`Cannot read actors file ${actorFile}: ${error.message}`); }
  if (!stat.isFile()) fail(`Actors file must be a regular file: ${actorFile}`);
  if (process.platform !== 'win32' && (stat.mode & 0o077) !== 0) fail('Actors file must be private (mode 0600)');
  let parsed;
  try { parsed = JSON.parse(readFileSync(actorFile, 'utf8')); } catch (error) { fail(`Actors file is not valid JSON: ${error.message}`); }
  if (!isObj(parsed)) fail('Actors file must map actor names to { profile, config_dir }');
  const actors = {};
  for (const [name, entry] of Object.entries(parsed)) {
    if (!/^[a-z][a-z0-9_-]*$/i.test(name)) fail(`Bad actor name: ${name}`);
    if (!isObj(entry) || Object.keys(entry).some(key => !['profile', 'config_dir'].includes(key))) fail(`Actor ${name} must contain only profile and config_dir`);
    if (typeof entry.profile !== 'string' || !entry.profile.trim() || entry.profile.startsWith('-') || /\s/.test(entry.profile)) fail(`Actor ${name}: profile must be a non-empty profile name`);
    if (typeof entry.config_dir !== 'string' || !isAbsolute(entry.config_dir)) fail(`Actor ${name}: config_dir must be an absolute path`);
    const configDir = resolve(entry.config_dir);
    let configStat;
    try { configStat = statSync(configDir); } catch (error) { fail(`Actor ${name}: cannot read config_dir ${configDir}: ${error.message}`); }
    if (!configStat.isDirectory()) fail(`Actor ${name}: config_dir must be a directory`);
    if (process.platform !== 'win32' && (configStat.mode & 0o077) !== 0) fail(`Actor ${name}: config_dir must be private (mode 0700)`);
    actors[name] = { profile: entry.profile, config_dir: configDir };
  }
  return actors;
}
function stepsForScenario() {
  if (scenario.cases) return [...(scenario.setup || []), ...scenario.cases.flatMap(item => item.steps), ...scenario.cleanup];
  return [...scenario.steps, ...scenario.cleanup];
}
function actorEnv(actor) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (/^(SN_|SERVICENOW_)/.test(key)) delete env[key];
  env.XDG_CONFIG_HOME = actor.config_dir;
  env.XDG_CACHE_HOME = join(actor.config_dir, 'cache');
  env.JSN_NO_VERSION_CHECK = env.JSN_NO_VERSION_CHECK ?? '1';
  env.JSN_NO_SKILL_CHECK = env.JSN_NO_SKILL_CHECK ?? '1';
  return env;
}
function validate() {
  const top = new Set(['run', 'steps', 'setup', 'cases', 'cleanup']), stepKeys = new Set(['name', 'argv', 'data_file', 'file', 'poll', 'save', 'expect', 'profile']);
  if (!isObj(scenario) || Object.keys(scenario).some(key => !top.has(key))) fail('scenario must be an object with run, steps (or setup/cases), cleanup');
  const hasSteps = Array.isArray(scenario.steps) && scenario.steps.length > 0;
  const hasCases = Array.isArray(scenario.cases) && scenario.cases.length > 0;
  if (!scenario.run?.prefix || (!hasSteps && !hasCases) || !Array.isArray(scenario.cleanup)) fail('scenario needs run.prefix, steps[] or cases[], and cleanup[]');
  if (hasSteps && hasCases) fail('scenario must use steps[] or setup/cases, not both');
  if (scenario.setup !== undefined && !hasCases) fail('setup requires cases');
  const known = new Set(['profile', 'run.name', 'run.slug', 'run.short', 'runtime.user']);
  const check = step => {
    if (!isObj(step)) fail('step must be an object');
    for (const key of Object.keys(step)) if (!stepKeys.has(key)) fail(`unknown step key: ${key}`);
    if (!step.name || !Array.isArray(step.argv) || !step.argv.length || !step.argv.every(value => typeof value === 'string')) fail(`${step.name || 'step'}: name and non-empty string argv[] required`);
    if (!isObj(step.expect) || !Number.isInteger(step.expect.exit) || !isObj(step.expect.json || {}) || Object.keys(step.expect).some(key => !['exit', 'json', 'ok', 'code'].includes(key))) fail(`${step.name}: expect wants exit and optional ok, code, json`);
    if (step.expect.ok !== undefined && typeof step.expect.ok !== 'boolean') fail(`${step.name}: expect.ok must be a boolean`);
    if (step.expect.code !== undefined && (typeof step.expect.code !== 'string' || !step.expect.code.trim())) fail(`${step.name}: expect.code must be a non-empty string`);
    if (step.profile !== undefined && (typeof step.profile !== 'string' || !/^[a-z][a-z0-9_-]*$/i.test(step.profile))) fail(`${step.name}: profile must be a symbolic actor name`);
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
const stamp = Date.now().toString(36), rand = randomBytes(3).toString('hex');
const runName = `${scenario.run.prefix}-${stamp}-${rand}`;
const vars = { 'run.name': runName, 'run.slug': runName.replaceAll('-', '_'), 'run.short': `${stamp}${rand}` };
const cli = process.env.JSN_YAML_DEMO_CLI || join(root, 'cli/bin/jsn.js');
const outcomes = [];
let failed = false, started = false, errorMessage = null, flags = {}, temp = null, actors = {};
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
      const actor = step.profile ? actors[step.profile] : null;
      if (step.profile && !actor) throw new Error(`Unknown actor profile: ${step.profile}`);
      if (actor) out.actor = step.profile;
      const stepArgs = step.argv.map(value => interpolate(value, scope));
      out.argv = ['--profile', actor ? actor.profile : vars.profile, ...stepArgs, '--json'];
      attemptsRun = attempt;
      const lock = contextLockNeeded(stepArgs) ? acquireContextLock() : null;
      let result;
      try {
        result = spawnSync(process.execPath, [cli, ...out.argv], { encoding: 'utf8', timeout: 120000, maxBuffer: 16 * 1024 * 1024, env: actor ? actorEnv(actor) : process.env });
      } finally {
        if (lock) lock.release();
      }
      out.exit = result.status; out.timed_out = Boolean(result.error); if (result.error) out.error = result.error.message;
      let body = null; try { body = JSON.parse(result.stdout || ''); } catch { /* reported below */ }
      if (!body && result.stdout) out.stdout = result.stdout.trim().slice(0, 1000); if (!body && result.stderr) out.stderr = result.stderr.trim().slice(0, 1000);
      const expectedOk = step.expect.ok ?? true;
      let ok = result.status === step.expect.exit && body !== null && body.ok === expectedOk;
      if (result.status !== step.expect.exit) out.error = out.error || `exit ${result.status} != ${step.expect.exit}`;
      if (!body && !out.error) out.error = 'CLI did not print a JSON envelope';
      if (body && body.ok !== expectedOk && !out.error) out.error = `ok ${body.ok} != ${expectedOk}`;
      if (expectedOk === false && body) {
        out.observed.ok = body.ok;
        if (body.code !== undefined) out.observed.code = body.code;
        if (body.error !== undefined) out.observed.error = String(body.error).slice(0, 300);
      }
      if (step.expect.code !== undefined) {
        const actualCode = body?.code;
        out.observed.code = actualCode;
        if (actualCode !== step.expect.code) { ok = false; out.mismatch = { path: 'code', expected: step.expect.code, actual: actualCode }; }
      }
      if (!ok && body && body.ok === false && body.error) {
        out.error = `${out.error ? `${out.error}; ` : ''}${body.code || 'error'}: ${String(body.error).slice(0, 300)}`;
      }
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
    if (flags['actors-file']) actors = loadActors(flags['actors-file']);
    const actorSteps = stepsForScenario().filter(step => step.profile);
    if (actorSteps.length && !flags['actors-file']) fail('--actors-file is required when a step names a profile');
    for (const step of actorSteps) if (!actors[step.profile]) fail(`${step.name}: actor profile "${step.profile}" is not in the actors file`);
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
  if (started) for (const step of scenario.cleanup) {
    if (runStep(step, 'cleanup')) continue;
    const outcome = outcomes.at(-1);
    if (outcome?.status === 'skipped_unresolved' && !failed && !errorMessage) {
      errorMessage = `cleanup skipped unresolved: ${step.name}: ${outcome.error}`;
    }
    failed = true;
  }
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
  console.log(JSON.stringify({ ok: !failed, error: errorMessage || undefined, scenario: scenarioFile, profile: flags.profile || null, actors: Object.keys(actors), run_name: vars['run.name'], group_id: vars.group_id || null, variables: Object.fromEntries(Object.entries(vars).filter(([key]) => key !== 'profile')), summary, outcomes }, null, 2));
}
process.exitCode = failed ? 1 : 0;
