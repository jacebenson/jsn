import { it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const bin = new URL('../bin/jsn.js', import.meta.url);

it('discover falls back to find with a stderr deprecation warning', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'jsn-discover-'));
  try {
    const result = spawnSync(process.execPath, [fileURLToPath(bin), 'discover', 'incidents', '--json'], {
      encoding: 'utf8',
      env: { ...process.env, HOME: home, XDG_CONFIG_HOME: home, PATH: home,
        JSN_NO_VERSION_CHECK: '1', JSN_NO_SKILL_CHECK: '1' },
    });
    assert.equal(result.status, 0, result.stderr);
    const payload = JSON.parse(result.stdout);
    assert.equal(payload.ok, true);
    assert.match(result.stdout, /incidents/);
    assert.match(result.stderr, /jsn discover is deprecated; use jsn find instead\./);
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

it('a discover extension wins and its failure never falls back', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'jsn-discover-'));
  try {
    const script = path.join(home, 'extension.mjs');
    fs.writeFileSync(script, "process.stdout.write(JSON.stringify(process.argv.slice(2))); process.exit(42);\n");
    if (process.platform === 'win32') {
      fs.writeFileSync(path.join(home, 'jsn-discover.cmd'), `@echo off\r\n"${process.execPath}" "${script}" %*\r\n`);
    } else {
      fs.writeFileSync(path.join(home, 'jsn-discover'), `#!${process.execPath}\nimport ${JSON.stringify(pathToFileURL(script).href)};\n`, { mode: 0o755 });
    }
    const result = spawnSync(process.execPath, [fileURLToPath(bin), 'discover', 'some words', '--json'], {
      encoding: 'utf8',
      env: { ...process.env, HOME: home, XDG_CONFIG_HOME: home, PATH: home,
        JSN_NO_VERSION_CHECK: '1', JSN_NO_SKILL_CHECK: '1' },
    });
    assert.equal(result.status, 42, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), ['some words', '--json']);
    assert.doesNotMatch(result.stderr, /deprecated/);
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});
