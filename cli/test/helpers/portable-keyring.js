// Subprocess-only portable keyring transport for E2E tests.
//
// Intercepts the exact process boundary production uses (PowerShell on Windows,
// secret-tool on Linux, security on macOS) and backs all three with one JSON
// file. It never reads or writes the operator's real vault. Load with
// --import and set JSN_TEST_KEYRING_FILE.
import childProcess from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';

const original = childProcess.execFileSync;
const storeFile = process.env.JSN_TEST_KEYRING_FILE;

function readStore() {
  try { return JSON.parse(fs.readFileSync(storeFile, 'utf8')); } catch { return {}; }
}
function writeStore(entries) {
  fs.writeFileSync(storeFile, JSON.stringify(entries), { mode: 0o600 });
}
function nameOf(command) {
  return String(command).split(/[\\/]/).at(-1).toLowerCase();
}
function option(args, flag) {
  const index = args.indexOf(flag);
  return index === -1 ? null : args[index + 1];
}

childProcess.execFileSync = function portableKeyring(command, args = [], options = {}) {
  if (!storeFile) return original.call(this, command, args, options);
  const name = nameOf(command);
  const entries = readStore();

  if (name === 'powershell.exe' || name === 'pwsh.exe') {
    const request = JSON.parse(options.input);
    if (request.operation === 'read_many') {
      return JSON.stringify({ status: 'ok', values: request.targets.map(target => ({ target, value: entries[target] ?? null })) });
    }
    if (request.operation === 'read') {
      return Object.hasOwn(entries, request.target)
        ? JSON.stringify({ status: 'ok', value: entries[request.target] })
        : '{"status":"missing"}';
    }
    if (request.operation === 'write') {
      entries[request.target] = request.value;
      writeStore(entries);
      return '{"status":"ok"}';
    }
    if (request.operation === 'delete') {
      delete entries[request.target];
      writeStore(entries);
      return '{"status":"ok"}';
    }
    throw new Error('Unsupported synthetic credential operation');
  }

  if (name === 'secret-tool') {
    const key = args.at(-1);
    if (args[0] === 'lookup') {
      if (!Object.hasOwn(entries, key)) throw Object.assign(new Error('not found'), { status: 1 });
      return entries[key];
    }
    if (args[0] === 'store') {
      entries[key] = String(options.input ?? '');
      writeStore(entries);
      return '';
    }
    if (args[0] === 'clear') {
      delete entries[key];
      writeStore(entries);
      return '';
    }
    throw new Error('Unsupported synthetic keyring operation');
  }

  if (name === 'security') {
    const account = option(args, '-a');
    const service = option(args, '-s') || 'servicenow-cli';
    const key = `${service}|${account}`;
    if (args[0] === 'find-generic-password') {
      if (!Object.hasOwn(entries, key)) throw Object.assign(new Error('not found'), { status: 44 });
      return entries[key];
    }
    if (args[0] === 'add-generic-password') {
      entries[key] = option(args, '-w');
      writeStore(entries);
      return '';
    }
    if (args[0] === 'delete-generic-password') {
      if (!Object.hasOwn(entries, key)) throw Object.assign(new Error('not found'), { status: 44 });
      delete entries[key];
      writeStore(entries);
      return '';
    }
    throw new Error('Unsupported synthetic keychain operation');
  }

  return original.call(this, command, args, options);
};
syncBuiltinESMExports();
