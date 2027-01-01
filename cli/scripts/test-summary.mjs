// Validate the final runner counts, shared by the local runner and CI.
export function testSummary(summary) {
  const fields = ['pass', 'fail', 'cancelled', 'skipped', 'todo'];
  if (!Number.isSafeInteger(summary?.tests) || summary.tests < 1 || summary.error
    || fields.some(field => !Number.isSafeInteger(summary[field]) || summary[field] < 0)
    || fields.reduce((total, field) => total + summary[field], 0) !== summary.tests) {
    throw new Error('missing, malformed or incomplete final test summary');
  }
  if (summary.fail !== 0 || summary.cancelled !== 0) {
    throw new Error(`test run was not clean: fail=${summary.fail}, cancelled=${summary.cancelled}`);
  }
  const duration = Number.isFinite(summary.duration_ms) && summary.duration_ms >= 0
    ? `${summary.duration_ms} ms` : 'unavailable';
  return `Offline registered tests: ${summary.tests}; duration: ${duration} (informational)`;
}
