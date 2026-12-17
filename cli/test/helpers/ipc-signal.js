// Windows child.kill('SIGINT') force-terminates the child instead of delivering
// SIGINT, so the child's signal handler and cleanup never run. Tests spawn with
// an IPC channel and this preload, then send { signal: 'SIGINT' } to invoke the
// child's own Node signal event and the exact handler path POSIX gets.
if (typeof process.send === 'function') {
  process.on('message', message => {
    if (message?.signal === 'SIGINT' || message?.signal === 'SIGTERM') {
      process.emit(message.signal, message.signal);
    }
  });
}