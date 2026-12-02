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
  it('validates extension names strictly and rejects traversal tokens', () => {
    assert.equal(isValidExtensionName('example'), true);
    assert.equal(isValidExtensionName('my_ext-2'), true);
    assert.equal(isValidExtensionName('../foo'), false);
    assert.equal(isValidExtensionName('foo/bar'), false);
    assert.equal(isValidExtensionName('foo\\bar'), false);
    assert.equal(isValidExtensionName('..'), false);
    assert.equal(isValidExtensionName('-bad'), false);
    assert.equal(isValidExtensionName(''), false);
  });

  it('ignores empty PATH segments and directories on POSIX', () => {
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
    assert.match(String(parsed.error?.message || parsed.error || ''), /Unknown command: nonexistentext/);
  });

  it('built-in command and alias are never shadowed by jsn-<name> on PATH', () => {
    const binDir = makeTempDir('jsn-ext-shadow-');
    writeNodeExtension(binDir, 'version', "console.log('SHADOWED_VERSION'); process.exit(99);\n");
    writeNodeExtension(binDir, 'inc', "console.log('SHADOWED_ALIAS'); process.exit(99);\n");

    const versionRes = runJsn(['version'], { env: { PATH: prependPath(binDir) } });
    assert.equal(versionRes.status, 0);
    assert.doesNotMatch(versionRes.stdout, /SHADOWED_VERSION/);

    const aliasRes = runJsn(['inc', '--help'], { env: { PATH: prependPath(binDir) } });
    assert.equal(aliasRes.status, 0);
    assert.doesNotMatch(aliasRes.stdout, /SHADOWED_ALIAS/);
  });

  it('passes remaining args, stdout/stderr, env vars, and exact exit code', () => {
    const binDir = makeTempDir('jsn-ext-run-');
    writeNodeExtension(
      binDir,
      'echoext',
      `process.stdout.write(JSON.stringify({
  args: process.argv.slice(2),
  ext: process.env.JSN_EXTENSION || null,
  profile: process.env.JSN_PROFILE || null,
}) + '\\n');
process.stderr.write('ext-stderr-line\\n');
process.exit(42);
`,
    );

    const res = runJsn(['--profile', 'prod', 'echoext', 'sub', '--flag', 'val'], {
      env: { PATH: prependPath(binDir) },
    });
    assert.equal(res.status, 42);
    assert.match(res.stderr, /ext-stderr-line/);
    const payload = JSON.parse(res.stdout.trim());
    assert.deepEqual(payload, {
      args: ['sub', '--flag', 'val'],
      ext: 'echoext',
      profile: 'prod',
    });
  });

  it('never executes jsn-<name> from cwd unless cwd is on PATH (and ignores empty PATH segments)', () => {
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
  });

  it('rejects path-traversal command names like ../foo without executing', () => {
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
