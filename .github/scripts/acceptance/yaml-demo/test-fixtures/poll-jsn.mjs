#!/usr/bin/env node
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
const args = process.argv.slice(2);
if (process.env.JSN_YAML_DEMO_TEST_LOG) appendFileSync(process.env.JSN_YAML_DEMO_TEST_LOG, JSON.stringify({ args }) + '\n');
const profileAt = args.indexOf('--profile');
const selected = profileAt >= 0 ? args[profileAt + 1] : '';
const isAuth = args.includes('auth') && args.includes('status');
const out = data => process.stdout.write(JSON.stringify({ ok: true, data }) + '\n');
if (isAuth) {
  out({ profiles: [{ name: selected, instance: 'https://dev.example.com', verified: !args.includes('--local'), verified_as: 'admin', read_only: false }] });
} else if (args.includes('probe')) {
  const file = process.env.JSN_YAML_DEMO_POLL_FILE;
  const n = (existsSync(file) ? Number(readFileSync(file, 'utf8')) : 0) + 1;
  writeFileSync(file, String(n));
  out({ attempts: n });
} else {
  { const i = args.indexOf('--file'); const file = i >= 0 ? args[i + 1] : ''; out({ copied: file, content: file ? readFileSync(file, 'utf8') : '' }); }
}
