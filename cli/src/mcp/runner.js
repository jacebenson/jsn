// Execute one CLI command in this process, but with process-global CLI state
// saved/restored around it and stdout/stderr captured. MCP is the only caller:
// the CLI remains the parser, guard pipeline and implementation, while a
// single JSON-RPC request gets an isolated exit code and output envelope.
//
// A child process would isolate harder, but the issue asks for shared
// implementation and in-process execution. Swapping the streams the CLI writes
// to is enough because MCP serializes requests. The test runner may hold the
// original process.stdout object, so replace the property rather than its
// write method.

import { Readable } from 'node:stream';

export const MAX_OUTPUT = 4 * 1024 * 1024;

class ExitSignal extends Error {
  constructor(code) {
    super(`exit ${code}`);
    this.name = 'ExitSignal';
    this.code = code;
  }
}

function captureStream(sink, original) {
  return {
    write(chunk) {
      if (sink.truncated) return true;
      const text = String(chunk);
      const room = MAX_OUTPUT - sink.length;
      if (text.length > room) {
        sink.text += text.slice(0, Math.max(0, room));
        sink.length = MAX_OUTPUT;
        sink.truncated = true;
      } else {
        sink.text += text;
        sink.length += text.length;
      }
      return true;
    },
    isTTY: original?.isTTY === true,
    columns: original?.columns,
    fd: original?.fd,
    on() { return this; },
    once() { return this; },
    emit() { return false; },
    end() {},
  };
}

/**
 * @param {string[]} args — raw CLI argv after `jsn`
 * @param {{buildCLI: Function}} deps
 * @returns {Promise<{code:number, stdout:string, stderr:string, truncated:boolean}>}
 */
export async function runCliInProcess(args, { buildCLI } = {}) {
  if (typeof buildCLI !== 'function') throw new Error('MCP runner needs buildCLI');
  const saved = {
    argv: process.argv,
    exit: process.exit,
    exitCode: process.exitCode,
    stdout: process.stdout,
    stderr: process.stderr,
    stdin: process.stdin,
  };
  const outSink = { text: '', length: 0, truncated: false };
  const errSink = { text: '', length: 0, truncated: false };
  const out = captureStream(outSink, saved.stdout);
  const err = captureStream(errSink, saved.stderr);
  const stdin = Readable.from([]);
  Object.defineProperty(stdin, 'isTTY', { value: false, configurable: true });
  Object.defineProperty(stdin, 'fd', { value: undefined, configurable: true });

  process.argv = [saved.argv[0] || process.execPath, 'jsn', ...args];
  process.exitCode = 0;
  process.exit = code => { throw new ExitSignal(Number.isFinite(Number(code)) ? Number(code) : 0); };
  Object.defineProperty(process, 'stdout', { value: out, configurable: true, enumerable: true });
  Object.defineProperty(process, 'stderr', { value: err, configurable: true, enumerable: true });
  Object.defineProperty(process, 'stdin', { value: stdin, configurable: true, enumerable: true });

  let code;
  try {
    // Do not clear the capability registry: lazy families declare once at module
    // load, so clearing it would leave the nested build without their mutation,
    // execution and no-instance policy. buildCLI re-registers eager commands
    // into the same registry, and Map.set is idempotent.
    const cli = buildCLI();
    await cli.parse();
    code = process.exitCode ?? 0;
  } catch (error) {
    if (error instanceof ExitSignal) {
      code = error.code;
    } else {
      code = 1;
      // Do not echo the error: it may carry data from an unplanned failure.
      // The server turns an unstructured failure into a bounded refusal.
      err.write('jsn mcp: command failed before producing an envelope\n');
    }
  } finally {
    process.argv = saved.argv;
    process.exit = saved.exit;
    process.exitCode = saved.exitCode;
    Object.defineProperty(process, 'stdout', { value: saved.stdout, configurable: true, enumerable: true });
    Object.defineProperty(process, 'stderr', { value: saved.stderr, configurable: true, enumerable: true });
    Object.defineProperty(process, 'stdin', { value: saved.stdin, configurable: true, enumerable: true });
  }
  const stdout = outSink.truncated ? outSink.text.slice(0, MAX_OUTPUT) : outSink.text;
  const stderr = errSink.truncated ? errSink.text.slice(0, MAX_OUTPUT) : errSink.text;
  return { code, stdout, stderr, truncated: outSink.truncated || errSink.truncated };
}
