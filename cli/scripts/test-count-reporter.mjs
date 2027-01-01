// Writes one machine-readable summary line after Node's test runner finishes.
// Used by scripts/test.mjs to validate outcomes and report measurements.
export default async function* countReporter(source) {
  let summary = null;
  for await (const event of source) {
    if (event.type === 'test:summary' && !event.data.file && event.data.counts) summary = event.data;
  }
  const counts = summary?.counts;
  const tests = counts?.tests;
  yield `${JSON.stringify({
    tests: Number.isInteger(tests) ? tests : null,
    pass: counts?.passed ?? null,
    fail: counts?.failed ?? null,
    skipped: counts?.skipped ?? null,
    cancelled: counts?.cancelled ?? null,
    todo: counts?.todo ?? null,
    duration_ms: summary?.duration_ms ?? null,
    error: Number.isInteger(tests) ? undefined : 'final test summary missing',
  })}\n`;
}
