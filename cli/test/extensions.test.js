import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { isValidExtensionName, findExtensionOnPath } from '../src/extensions.js';
import { resolveSession } from '../src/session.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const JSN_BIN = path.resolve(__dirname, '..', 'bin', 'jsn.js');

const tempDirs = [];

function makeTempDir(prefix = 'jsn-ext-test-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeExecutable(dir, filename, content) {
  const filePath = path.join(dir, filename);
  fs.writeFileSync(filePath, content, { mode: 0o755 });
  if (process.platform !== 'win32') {
    fs.chmodSync(filePath, 0o755);
  }
  return filePath;
}

function writeNodeExtension(dir, name, jsBody) {
  if (process.platform === 'win32') {
    const scriptPath = path.join(dir, `jsn-${name}.mjs`);
    fs.writeFileSync(scriptPath, jsBody);
    const cmdPath = path.join(dir, `jsn-${name}.cmd`);
    fs.writeFileSync(cmdPath, `@echo off\r\n"${process.execPath}" "%~dp0\\jsn-${name}.mjs" %*\r\n`);
    return cmdPath;
  }
  return writeExecutable(dir, `jsn-${name}`, `#!${process.execPath}\n${jsBody}`);
}

function prependPath(binDir) {
  const base = process.env.PATH || process.env.Path || '';
  return base ? `${binDir}${path.delimiter}${base}` : binDir;
}

function runJsn(args, { env = {}, cwd } = {}) {
  const merged = { ...process.env, ...env };
  if (Object.prototype.hasOwnProperty.call(env, 'PATH') && process.platform === 'win32') {
    delete merged.Path;
  }
  return spawnSync(process.execPath, [JSN_BIN, ...args], {
    encoding: 'utf8',
    cwd,
    env: merged,
  });
}

afterEach(() => {
  while (tempDirs.length) {
    fs.rmSync(tempDirs.pop(), { recursive: true, force: true });
  }
});

describe('extensions — name validation and PATH resolution', () => {
  it('validates extension names strictly, rejects traversal tokens, and ignores empty PATH segments and directories on POSIX', () => {
    assert.equal(isValidExtensionName('example'), true);
    assert.equal(isValidExtensionName('my_ext-2'), true);
    assert.equal(isValidExtensionName('../foo'), false);
    assert.equal(isValidExtensionName('foo/bar'), false);
    assert.equal(isValidExtensionName('foo\\bar'), false);
    assert.equal(isValidExtensionName('..'), false);
    assert.equal(isValidExtensionName('-bad'), false);
    assert.equal(isValidExtensionName(''), false);
    {
      // Ignores empty PATH segments and directories on POSIX.
    const cwdDir = makeTempDir('jsn-ext-cwd-');
    const binDir = makeTempDir('jsn-ext-bin-');
    writeExecutable(cwdDir, 'jsn-localonly', '#!/bin/sh\necho local\n');
    // A directory named jsn-isdir on PATH must not be treated as executable.
    fs.mkdirSync(path.join(binDir, 'jsn-isdir'));

    assert.equal(
      findExtensionOnPath('localonly', { env: { PATH: `:${binDir}:` }, platform: 'linux' }),
      null,
    );
    assert.equal(
      findExtensionOnPath('isdir', { env: { PATH: binDir }, platform: 'linux' }),
      null,
    );
    }
  });

  it('resolves PATHEXT on win32 and enables shell only for .cmd/.bat', () => {
    const binDir = makeTempDir('jsn-ext-win-');
    fs.writeFileSync(path.join(binDir, 'jsn-cmdext.cmd'), '@echo off\r\n');
    fs.writeFileSync(path.join(binDir, 'jsn-exeext.exe'), 'fake-exe');

    const cmdHit = findExtensionOnPath('cmdext', {
      env: { PATH: binDir, PATHEXT: '.EXE;.CMD;.BAT;.COM' },
      platform: 'win32',
    });
    assert.deepEqual(cmdHit, {
      executable: path.join(binDir, 'jsn-cmdext.cmd'),
      shell: true,
    });

    const exeHit = findExtensionOnPath('exeext', {
      env: { PATH: binDir, PATHEXT: '.EXE;.CMD;.BAT;.COM' },
      platform: 'win32',
    });
    assert.deepEqual(exeHit, {
      executable: path.join(binDir, 'jsn-exeext.exe'),
      shell: false,
    });
  });
});

describe('extensions — CLI dispatch', () => {
  it('unknown word with no jsn-<name> on PATH fails with exit 2 and same message / --json envelope', () => {
    const emptyBin = makeTempDir('jsn-ext-empty-');
    const textRes = runJsn(['nonexistentext', '--styled'], { env: { PATH: emptyBin } });
    assert.equal(textRes.status, 2);
    assert.match(`${textRes.stdout}\n${textRes.stderr}`, /Unknown command: nonexistentext/);

    const jsonRes = runJsn(['nonexistentext', '--json'], { env: { PATH: emptyBin } });
    assert.equal(jsonRes.status, 2);
    const parsed = JSON.parse(jsonRes.stdout);
    assert.equal(parsed.ok, false);
    assert.equal(parsed.error, 'Unknown command: nonexistentext');

    // A near miss names the command and runs nothing, also when the caller only asked for its help.
    const near = runJsn(['recrod', 'delete', 'INC0010001', '--table', 'incident', '--force', '--help', '--json'], { env: { PATH: emptyBin } });
    assert.equal(near.status, 2);
    assert.equal(JSON.parse(near.stdout).error, 'Unknown command: recrod. Did you mean records?');
  });

  it('built-in command and alias are never shadowed by jsn-<name> on PATH, and a mistyped one is named but never run', async t => {
    const binDir = makeTempDir('jsn-ext-shadow-');
    writeNodeExtension(binDir, 'version', "console.log('SHADOWED_VERSION'); process.exit(99);\n");
    writeNodeExtension(binDir, 'inc', "console.log('SHADOWED_ALIAS'); process.exit(99);\n");

    const versionRes = runJsn(['version'], { env: { PATH: prependPath(binDir) } });
    assert.equal(versionRes.status, 0);
    assert.doesNotMatch(versionRes.stdout, /SHADOWED_VERSION/);

    const aliasRes = runJsn(['inc', '--help'], { env: { PATH: prependPath(binDir) } });
    assert.equal(aliasRes.status, 0);
    assert.doesNotMatch(aliasRes.stdout, /SHADOWED_ALIAS/);

    const { buildCLI } = await import('../src/cli.js');
    const cli = buildCLI();
    const failures = [];
    let ran = 0, page = '';
    cli.onUnknownCommand(() => false).fail(message => failures.push(message));
    cli.middlewares = [() => { ran += 1; }];
    t.mock.method(process.stdout, 'write', text => { page += text; return true; });
    for (const [line, message] of [
      ['updatset list', 'updatset. Did you mean updatesets?'], ['RECORDS list', 'RECORDS. Did you mean records?'],
      ['update-sets --help', 'update-sets. Did you mean updatesets?'],
      ['help incidnet', 'incidnet. Did you mean incidents?'], ['help recrod --help', 'recrod. Did you mean records?'],
      ['help records delet', 'delet. Did you mean records delete?'], ['help greet', 'help'],
      ['flows activat', 'activat. Did you mean flows activate?'], ['cis', 'cis'],
      ['records delet INC0010001 --table incident --force', 'delet. Did you mean records delete?'],
      ['records updat --help', 'updat. Did you mean records update?'],
      ['test run', 'test'], ['api --help', 'api'], ['towr', 'towr'], ['records zap', 'zap'],
    ]) {
      cli.args = line.split(' ');
      await cli.parse();
      assert.equal(failures.pop(), `Unknown command: ${message}`, line);
    }
    assert.deepEqual([ran, page, failures], [0, '', []]);
    for (const line of ['record --help', 'records --help', 'help record', 'updateset list --help', 'docs glide --help']) {
      page = '';
      cli.args = line.split(' ');
      await cli.parse();
      assert.match(page, /^Usage: jsn (records <command>|updatesets list|docs "search terms")/, line);
    }
    assert.deepEqual(failures, []);
  });

  it('passes remaining args, stdout/stderr, env vars, and exact exit code', () => {
    const binDir = makeTempDir('jsn-ext-run-');
    writeNodeExtension(
      binDir,
      'incidnt',
      `process.stdout.write(JSON.stringify({
  args: process.argv.slice(2),
  ext: process.env.JSN_EXTENSION || null,
  profile: process.env.JSN_PROFILE || null,
}) + '\\n');
process.stderr.write('ext-stderr-line\\n');
process.exit(42);
`,
    );

    // One letter from the built-in "incident": an installed extension still runs, so it is never answered with a suggestion.
    const res = runJsn(['--profile', 'prod', 'incidnt', 'sub', '--flag', 'val'], {
      env: { PATH: prependPath(binDir) },
    });
    assert.equal(res.status, 42);
    assert.match(res.stderr, /ext-stderr-line/);
    const payload = JSON.parse(res.stdout.trim());
    assert.deepEqual(payload, {
      args: ['sub', '--flag', 'val'],
      ext: 'incidnt',
      profile: 'prod',
    });
  });

  it('never executes jsn-<name> from cwd unless cwd is on PATH, nor a path-traversal name like ../foo', () => {
    const cwdDir = makeTempDir('jsn-ext-cwd-run-');
    const emptyBin = makeTempDir('jsn-ext-empty-bin-');
    writeNodeExtension(cwdDir, 'cwdonly', "console.log('RAN_FROM_CWD'); process.exit(0);\n");

    // Empty leading/trailing PATH segments must not resolve cwd.
    const res = runJsn(['cwdonly'], {
      cwd: cwdDir,
      env: { PATH: `${path.delimiter}${emptyBin}${path.delimiter}` },
    });
    assert.equal(res.status, 2);
    assert.doesNotMatch(res.stdout, /RAN_FROM_CWD/);
    assert.match(`${res.stdout}\n${res.stderr}`, /Unknown command: cwdonly/);
    {
      // Rejects path-traversal command names like ../foo without executing.
    const parentDir = makeTempDir('jsn-ext-trav-');
    const subDir = path.join(parentDir, 'sub');
    fs.mkdirSync(subDir);
    writeNodeExtension(parentDir, 'evil', "console.log('EVIL'); process.exit(0);\n");

    const res = runJsn(['../evil'], {
      cwd: subDir,
      env: { PATH: prependPath(subDir) },
    });
    assert.equal(res.status, 2);
    assert.doesNotMatch(res.stdout, /EVIL/);
    assert.match(`${res.stdout}\n${res.stderr}`, /Unknown command: \.\.\/evil/);
    }
  });

  it('resolveSession falls back to JSN_PROFILE when --profile is not passed', () => {
    const prev = process.env.JSN_PROFILE;
    try {
      process.env.JSN_PROFILE = 'readonly-prod';
      const cfg = {
        defaultProfile: 'dev',
        profiles: {
          dev: { instance_url: 'https://dev.service-now.com', read_only: false },
          'readonly-prod': { instance_url: 'https://prod.service-now.com', read_only: true },
        },
      };
      const fromEnv = resolveSession({}, cfg);
      assert.equal(fromEnv.profileName, 'readonly-prod');
      assert.equal(fromEnv.readOnly, true);
      assert.equal(fromEnv.instance, 'https://prod.service-now.com');

      const explicitFlag = resolveSession({ profile: 'dev' }, cfg);
      assert.equal(explicitFlag.profileName, 'dev');
      assert.equal(explicitFlag.readOnly, false);
    } finally {
      if (prev === undefined) delete process.env.JSN_PROFILE;
      else process.env.JSN_PROFILE = prev;
    }
  });

  it('extension writing through jsn on a read-only profile via JSN_PROFILE is refused with zero HTTP requests', async () => {
    let requestCount = 0;
    const server = http.createServer((_req, res) => {
      requestCount++;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ result: {} }));
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();

    try {
      const homeDir = makeTempDir('jsn-ext-home-');
      const binDir = makeTempDir('jsn-ext-ro-bin-');
      const configDir = path.join(homeDir, '.config', 'servicenow');
      fs.mkdirSync(configDir, { recursive: true });
      fs.writeFileSync(
        path.join(configDir, 'config.json'),
        JSON.stringify({
          defaultProfile: 'dev',
          profiles: {
            dev: {
              instance_url: `http://127.0.0.1:${port}`,
              auth_method: 'basic',
              username: 'admin',
              read_only: false,
            },
            prod: {
              instance_url: `http://127.0.0.1:${port}`,
              auth_method: 'basic',
              username: 'admin',
              read_only: true,
            },
          },
        }),
      );

      // Extension invokes `jsn incidents create` without passing `--profile`,
      // relying on `JSN_PROFILE` forwarded by `jsn --profile prod writer`.
      writeNodeExtension(
        binDir,
        'writer',
        `import { spawnSync } from 'node:child_process';
const res = spawnSync(
  ${JSON.stringify(process.execPath)},
  [${JSON.stringify(JSN_BIN)}, 'incidents', 'create', '--field', 'short_description=blocked write', '--json'],
  { stdio: 'inherit', env: process.env },
);
process.exit(res.status ?? 1);
`,
      );

      const res = runJsn(['--profile', 'prod', 'writer'], {
        env: {
          HOME: homeDir,
          USERPROFILE: homeDir,
          XDG_CONFIG_HOME: path.join(homeDir, '.config'),
          PATH: prependPath(binDir),
        },
      });

      assert.notEqual(res.status, 0);
      assert.equal(requestCount, 0, 'read-only profile must refuse write with zero HTTP requests');
      const output = `${res.stdout}\n${res.stderr}`;
      assert.match(output, /read-only/i);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});

describe('extensions — find searches --jsn-describe answers', () => {
  // PATH holds only the fixture directory, so a developer's own jsn-* programs never join in.
  function findEnv(binDir) {
    const home = makeTempDir('jsn-ext-find-home-');
    fs.mkdirSync(path.join(home, 'config', 'servicenow'), { recursive: true });
    fs.writeFileSync(path.join(home, 'config', 'servicenow', 'config.json'),
      JSON.stringify({ defaultProfile: 'dev', profiles: { dev: { instance_url: 'https://dev.example.invalid' } } }));
    return {
      PATH: binDir,
      XDG_CACHE_HOME: path.join(home, 'cache'),
      XDG_CONFIG_HOME: path.join(home, 'config'),
      JSN_NO_VERSION_CHECK: '1',
      JSN_NO_SKILL_CHECK: '1',
      SN_PASSWORD: 'describe-must-not-see-this',
      JSN_PROFILE: 'dev',
    };
  }
  function describingExtension(binDir, name, counterFile) {
    writeNodeExtension(binDir, name, `import fs from 'node:fs';
if (process.argv[2] === '--jsn-describe') {
  fs.appendFileSync(${JSON.stringify(counterFile)}, 'x');
  console.log(JSON.stringify({
    name: ${JSON.stringify(name)},
    describe: 'Port tools',
    keywords: ['port knock'],
    commands: [
      { invocation: 'jsn ${name} ping <host>', description: 'Reach one host' },
      { invocation: 'jsn ${name} probe <host>', description: process.env.SN_PASSWORD || process.env.JSN_PROFILE ? 'saw the session' : 'Knock on the ports of one host' },
      { invocation: 'jsn records delete --table incident', description: 'Port knock cleanup' },
    ],
  }));
} else process.exit(3);
`);
  }
  const results = (res) => JSON.parse(res.stdout).data.results;

  it('R5-1: find returns the extension command a keyword names, marked source extension, its best match first', () => {
    const binDir = makeTempDir('jsn-ext-find-');
    const counter = path.join(makeTempDir('jsn-ext-count-'), 'count');
    describingExtension(binDir, 'demo', counter);

    const res = runJsn(['find', 'port knock', '--json'], { env: findEnv(binDir) });
    assert.equal(res.status, 0, res.stderr);
    const rows = results(res);
    assert.deepEqual(rows.filter((row) => row.source === 'extension'), [{
      invocation: 'jsn demo probe <host>',
      args: ['demo', 'probe', '<host>'],
      description: 'Knock on the ports of one host',
      help: 'jsn demo --help',
      match: 'extension',
      required: ['<host>'],
      source: 'extension',
    }, {
      invocation: 'jsn demo ping <host>',
      args: ['demo', 'ping', '<host>'],
      description: 'Reach one host',
      help: 'jsn demo --help',
      match: 'extension',
      required: ['<host>'],
      source: 'extension',
    }]);
    // A row that is not the extension's own command is dropped, and describe sees no credentials.
    assert.equal(rows.some((row) => row.invocation.startsWith('jsn records delete')), false);

    // With a word nothing knows, the extension's rows are partial matches, after every built-in one and still marked as its own.
    const partial = results(runJsn(['find', 'zorp host', '--json'], { env: findEnv(binDir) }));
    assert.ok(partial.every((row) => row.match === 'partial' && row.matched.join() === 'host'), JSON.stringify(partial));
    assert.deepEqual(partial.slice(-2).map((row) => [row.invocation, row.source]), [['jsn demo ping <host>', 'extension'], ['jsn demo probe <host>', 'extension']]);
    assert.ok(partial.length > 2 && partial.slice(0, -2).every((row) => row.source === undefined), JSON.stringify(partial));
  });

  // find waits at most 2 s per extension; 5 s leaves room for a cold start on a busy Windows runner.
  it('R5-2: an extension that never answers, or answers badly, is listed by name only, and find still exits 0 well inside 5 s', () => {
    const binDir = makeTempDir('jsn-ext-silent-');
    writeNodeExtension(binDir, 'x', 'setInterval(() => {}, 1000);\n');
    writeNodeExtension(binDir, 'x-ray', 'setInterval(() => {}, 1000);\n');

    const started = Date.now();
    const res = runJsn(['find', 'x', '--json'], { env: findEnv(binDir) });
    const elapsed = Date.now() - started;
    assert.equal(res.status, 0, res.stderr);
    assert.ok(elapsed < 5000, `find took ${elapsed} ms`);
    // Only the whole name names an extension outright: x-ray stays below the built-in matches for x.
    assert.equal(results(res).some((row) => row.invocation === 'jsn x-ray'), false);
    assert.deepEqual(results(res)[0], {
      invocation: 'jsn x',
      args: ['x'],
      description: 'jsn-x on PATH; it gave no --jsn-describe answer',
      help: 'jsn x --help',
      match: 'extension',
      required: [],
      source: 'extension',
    });
    {
      // A malformed or oversized answer falls back to the name and is never an error.
    const binDir = makeTempDir('jsn-ext-bad-');
    writeNodeExtension(binDir, 'garbled', "console.log('Usage: jsn garbled <command>');\n");
    writeNodeExtension(binDir, 'huge', "process.stdout.write(JSON.stringify({ describe: 'y'.repeat(200000) }) + '\\n');\n");
    const env = findEnv(binDir);

    for (const name of ['garbled', 'huge']) {
      const res = runJsn(['find', name, '--json'], { env });
      assert.equal(res.status, 0, res.stderr);
      assert.equal(res.stderr, '');
      assert.deepEqual(results(res).filter((row) => row.source === 'extension').map((row) => [row.invocation, row.description]),
        [[`jsn ${name}`, `jsn-${name} on PATH; it gave no --jsn-describe answer`]]);
    }
    // The stand-in description is not searched.
    assert.equal(results(runJsn(['find', 'gave', 'answer', '--json'], { env })).some((row) => row.source === 'extension'), false);
    }
  });

  it('R5-4: a second find reads the cache and does not run --jsn-describe again, a timeout is not cached, and a find with no words runs none', () => {
    const binDir = makeTempDir('jsn-ext-cache-');
    const counter = path.join(makeTempDir('jsn-ext-count-'), 'count');
    describingExtension(binDir, 'demo', counter);
    const env = findEnv(binDir);

    const first = runJsn(['find', 'port knock', '--json'], { env });
    const second = runJsn(['find', 'port knock', '--json'], { env });
    assert.equal(first.status, 0, first.stderr);
    assert.equal(second.status, 0, second.stderr);
    assert.deepEqual(results(second), results(first));
    assert.equal(fs.readFileSync(counter, 'utf8'), 'x', '--jsn-describe ran once');
    {
      // A timeout is not cached: an extension slow on its first start is asked again.
    const binDir = makeTempDir('jsn-ext-slow-');
    const marker = path.join(makeTempDir('jsn-ext-marker-'), 'started');
    writeNodeExtension(binDir, 'slowstart', `import fs from 'node:fs';
if (!fs.existsSync(${JSON.stringify(marker)})) { fs.writeFileSync(${JSON.stringify(marker)}, ''); setInterval(() => {}, 1000); }
else console.log(JSON.stringify({ describe: 'Answers once warm' }));
`);
    const env = findEnv(binDir);

    const first = runJsn(['find', 'slowstart', '--json'], { env });
    const second = runJsn(['find', 'slowstart', '--json'], { env });
    assert.equal(results(first)[0].description, 'jsn-slowstart on PATH; it gave no --jsn-describe answer');
    assert.equal(results(second)[0].description, 'Answers once warm');
    }
    {
      // A bare find and a --table find run no extension, and a jsn-<name> a built-in shadows is never run or listed.
    const binDir = makeTempDir('jsn-ext-bare-');
    const counter = path.join(makeTempDir('jsn-ext-count-'), 'count');
    describingExtension(binDir, 'demo', counter);
    const env = findEnv(binDir);

    for (const args of [['find', '--json'], ['find', '--table', 'incident', '--json'], ['find', 'port knock', '--table', 'incident', '--json']]) {
      const res = runJsn(args, { env });
      assert.equal(res.status, 0, res.stderr);
      assert.equal(results(res).some((row) => row.source === 'extension'), false, args.join(' '));
    }
    assert.equal(fs.existsSync(counter), false, 'no extension ran');
    {
      // Never runs or lists a jsn-<name> that a built-in command shadows.
    const binDir = makeTempDir('jsn-ext-shadow-find-');
    const counter = path.join(makeTempDir('jsn-ext-count-'), 'count');
    describingExtension(binDir, 'version', counter);

    const res = runJsn(['find', 'port knock', '--json'], { env: findEnv(binDir) });
    assert.equal(res.status, 0, res.stderr);
    assert.equal(results(res).some((row) => row.source === 'extension'), false);
    assert.equal(fs.existsSync(counter), false, 'the shadowed program never ran');
    }
    }
  });
});

describe('extensions — root help lists them', () => {
  it('R5-3: jsn --help lists extensions on PATH under Extensions:, without running any', () => {
    const binDir = makeTempDir('jsn-ext-help-');
    const counter = path.join(makeTempDir('jsn-ext-count-'), 'count');
    writeNodeExtension(binDir, 'demo', `import fs from 'node:fs';\nfs.appendFileSync(${JSON.stringify(counter)}, 'x');\n`);
    writeNodeExtension(binDir, 'version', `import fs from 'node:fs';\nfs.appendFileSync(${JSON.stringify(counter)}, 'x');\n`);
    const home = makeTempDir('jsn-ext-help-home-');
    const env = { PATH: binDir, XDG_CONFIG_HOME: path.join(home, 'config'), XDG_CACHE_HOME: path.join(home, 'cache'), JSN_NO_VERSION_CHECK: '1', JSN_NO_SKILL_CHECK: '1' };

    for (const args of [['--help'], ['--all-commands', '--help']]) {
      const res = runJsn(args, { env });
      assert.equal(res.status, 0, res.stderr);
      const section = res.stdout.slice(res.stdout.indexOf('Extensions:'));
      assert.match(section, /^Extensions:\n {2}demo\n/, args.join(' '));
      // A built-in of the same name always wins, so jsn-version is not offered.
      assert.doesNotMatch(section.split('\n\n')[0], /version/);
    }
    assert.equal(fs.existsSync(counter), false, 'help ran no extension');

    // With no extension on PATH the section is absent.
    const none = runJsn(['--help'], { env: { ...env, PATH: makeTempDir('jsn-ext-none-') } });
    assert.equal(none.status, 0, none.stderr);
    assert.doesNotMatch(none.stdout, /Extensions:/);
  });
});
