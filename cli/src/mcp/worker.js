// Worker entry for one MCP command. A worker thread gives the command its own
// stdout/exit/timer/signal lifecycle, so a stray poller, prompt or process.exit
// cannot corrupt the MCP transport after the request returns. The command still
// uses the shared CLI implementation and guards.

import { parentPort, workerData } from 'node:worker_threads';

const args = workerData?.args || [];
const pin = workerData?.pin || null;

class ExitSignal extends Error {
  constructor(code) { super(`exit ${code}`); this.name = 'ExitSignal'; this.code = code; }
}

const originalExit = process.exit;
process.argv = [process.execPath, 'jsn', ...args];
process.exitCode = 0;
if (pin) process.env.JSN_MCP_PIN = JSON.stringify(pin);
process.env.JSN_NO_PROMPTS = '1';
process.env.JSN_NO_VERSION_CHECK = '1';
process.env.JSN_NO_SKILL_CHECK = '1';
process.env.JSN_NO_HEADER = '1';
process.exit = code => { throw new ExitSignal(Number.isFinite(Number(code)) ? Number(code) : 0); };

let code;
try {
  const module = await import('../cli.js');
  await module.cli.parse();
  code = process.exitCode ?? 0;
  try { module.cancelBackgroundChecks?.(); } catch { /* non-fatal */ }
} catch (error) {
  code = error instanceof ExitSignal ? error.code : 1;
  if (!(error instanceof ExitSignal)) process.stderr.write('jsn mcp worker: command failed before producing an envelope\n');
}

parentPort.postMessage({ code });
// End the worker, including any timers or listeners the command left behind.
originalExit(0);
