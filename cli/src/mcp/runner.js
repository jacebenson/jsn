// Execute one CLI command in a worker thread. The CLI still parses and guards
// the command, but the worker owns stdout, stderr, exit codes, timers and
// signal listeners, so a poller or prompt cannot leak into the MCP transport or
// keep the server alive after the request. The parent can terminate the worker
// on a deadline or a client cancellation.

import { Worker } from 'node:worker_threads';

const WORKER_URL = new URL('./worker.js', import.meta.url);
const MAX_OUTPUT = 4 * 1024 * 1024;
export const DEFAULT_TIMEOUT_MS = 120_000;

/**
 * @param {string[]} args — raw CLI argv after `jsn`
 * @param {{pin?: object, timeoutMs?: number, signal?: AbortSignal}} opts
 * @returns {Promise<{code:number, stdout:string, stderr:string, truncated:boolean, timedOut?:boolean, cancelled?:boolean}>}
 */
export function runCli(args, { pin = null, timeoutMs = DEFAULT_TIMEOUT_MS, signal = null } = {}) {
  if (signal?.aborted) return Promise.resolve(cancelledResult());
  return new Promise(resolve => {
    let settled = false;
    let timer = null;
    let worker;
    let message = null;
    let stdout = '';
    let stderr = '';
    let truncated = false;
    const append = (current, chunk) => {
      if (current.length >= MAX_OUTPUT) return { text: current, truncated: true };
      const text = String(chunk);
      return { text: current + text.slice(0, MAX_OUTPUT - current.length), truncated: current.length + text.length > MAX_OUTPUT };
    };
    const finish = (result) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      worker?.terminate().catch(() => {});
      resolve(result);
    };
    const onAbort = () => finish(cancelledResult());
    try {
      worker = new Worker(WORKER_URL, {
        workerData: { args, pin },
        stdout: true,
        stderr: true,
        execArgv: [],
      });
    } catch {
      finish({ code: 1, stdout: '', stderr: '', truncated: false });
      return;
    }
    worker.stdout?.on('data', chunk => {
      const next = append(stdout, chunk);
      stdout = next.text;
      truncated = truncated || next.truncated;
    });
    worker.stderr?.on('data', chunk => {
      const next = append(stderr, chunk);
      stderr = next.text;
      truncated = truncated || next.truncated;
    });
    worker.once('message', value => { message = value; });
    worker.once('error', () => finish({ code: 1, stdout, stderr, truncated }));
    worker.once('exit', exitCode => finish({
      code: message?.code ?? exitCode ?? 1,
      stdout,
      stderr,
      truncated,
    }));
    signal?.addEventListener('abort', onAbort, { once: true });
    timer = setTimeout(() => finish({ code: 124, stdout, stderr, truncated, timedOut: true }), timeoutMs);
  });
}

function cancelledResult() {
  return { code: 130, stdout: '', stderr: '', truncated: false, cancelled: true };
}
