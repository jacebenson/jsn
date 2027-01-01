// Validate the offline CLI runner summary. Count and duration are informational.
// Usage: node .github/scripts/check-test-budget.mjs <summary.json>
import fs from 'node:fs';
import { testSummary } from '../../cli/scripts/test-summary.mjs';

try {
  if (!process.argv[2]) throw new Error('usage: node .github/scripts/check-test-budget.mjs <summary.json>');
  console.log(testSummary(JSON.parse(fs.readFileSync(process.argv[2], 'utf8'))));
} catch (error) {
  console.error(`check-test-budget: ${error.message}`);
  process.exitCode = 1;
}
