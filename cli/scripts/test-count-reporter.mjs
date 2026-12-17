// Writes one machine-readable summary line after Node's test runner finishes.
// Used by scripts/test.mjs so the offline test budget is based on tests the
// runner registered and ran, not on a source-text estimate.
export default async function* countReporter(source) {
  let summary = null;
  for await (const event of source) {
    if (event.type === 'test:summary' && !event.data.file && event.data.counts) summary = event.data.counts;
  }
  const tests = summary?.tests;
  yield `${JSON.stringify({
    tests: Number.isInteger(tests) ? tests : null,
    pass: summary?.passed ?? null,
    fail: summary?.failed ?? null,
    skipped: summary?.skipped ?? null,
    cancelled: summary?.cancelled ?? null,
    todo: summary?.todo ?? null,
    error: Number.isInteger(tests) ? undefined : 'final test summary missing',
  })}\n`;
}
