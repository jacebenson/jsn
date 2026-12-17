// Enforce the offline CLI test-count ceiling from a Node test-runner summary.
// Usage: node .github/scripts/check-test-budget.mjs <summary.json> [budget]
// The count comes from the actual runner summary; a missing or malformed
// summary fails instead of looking like a small test suite.
import fs from 'node:fs';

const budget = Number(process.argv[3] ?? 1000);
const summaryPath = process.argv[2];

function fail(message) {
  console.error(`check-test-budget: ${message}`);
  process.exit(1);
}

if (!Number.isInteger(budget) || budget < 1) fail(`invalid budget: ${process.argv[3] ?? ''}`);
if (!summaryPath) fail('usage: node .github/scripts/check-test-budget.mjs <summary.json> [budget]');

let summary;
try {
  summary = JSON.parse(fs.readFileSync(summaryPath, 'utf8'));
} catch (error) {
  fail(`cannot read test summary ${summaryPath}: ${error.message}`);
}

const tests = summary?.tests;
if (!Number.isInteger(tests) || tests < 1) fail(`invalid or missing registered test count in ${summaryPath}: ${JSON.stringify(tests)}`);
if (summary.fail !== 0 || summary.cancelled !== 0) fail(`test run was not clean in ${summaryPath}: fail=${summary.fail}, cancelled=${summary.cancelled}`);
if (tests > budget) fail(`offline test suite has ${tests} registered tests, over the ${budget} budget`);

console.log(`Offline registered tests: ${tests} / ${budget}`);
