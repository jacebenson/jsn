import fs from 'node:fs';
import path from 'node:path';

export function scrubText(text, { origin = null, secrets = [] } = {}) {
  let value = String(text ?? '');
  for (const secret of secrets) {
    if (typeof secret === 'string' && secret.length >= 8) value = value.split(secret).join('[secret]');
  }
  if (origin) {
    value = value.split(origin).join('[instance-origin]');
    try {
      const host = new URL(origin).host;
      if (host && host !== origin) value = value.split(host).join('[instance-host]');
    } catch { /* origin was already validated by caller */ }
  }
  return value;
}

export function scrubValue(value, options) {
  if (typeof value === 'string') return scrubText(value, options);
  if (Array.isArray(value)) return value.map(item => scrubValue(item, options));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, scrubValue(item, options)]));
  }
  return value;
}

export function writeSanitizedArtifacts({ sourceDir, targetDir, origin = null, secrets = [], gate = null }) {
  fs.mkdirSync(targetDir, { recursive: true, mode: 0o700 });
  const written = [];
  const copyText = (sourceName, targetName) => {
    const from = path.join(sourceDir, sourceName);
    if (!fs.existsSync(from)) return;
    const content = scrubText(fs.readFileSync(from, 'utf8'), { origin, secrets });
    fs.writeFileSync(path.join(targetDir, targetName), content, { mode: 0o600 });
    written.push(targetName);
  };
  copyText('aggregate.md', 'aggregate.md');
  const aggregatePath = path.join(sourceDir, 'aggregate.json');
  if (fs.existsSync(aggregatePath)) {
    const parsed = scrubValue(JSON.parse(fs.readFileSync(aggregatePath, 'utf8')), { origin, secrets });
    fs.writeFileSync(path.join(targetDir, 'aggregate.json'), JSON.stringify(parsed, null, 2) + '\n', { mode: 0o600 });
    written.push('aggregate.json');
  }
  if (gate !== null) {
    fs.writeFileSync(path.join(targetDir, 'gate.json'), JSON.stringify(scrubValue(gate, { origin, secrets }), null, 2) + '\n', { mode: 0o600 });
    written.push('gate.json');
  }
  const reportNames = fs.readdirSync(sourceDir).filter(name => /^report-.*\.json$/.test(name)).sort();
  if (reportNames.length) {
    const reportsDir = path.join(targetDir, 'sanitized-reports');
    fs.mkdirSync(reportsDir, { recursive: true, mode: 0o700 });
    for (const name of reportNames) {
      try {
        const parsed = scrubValue(JSON.parse(fs.readFileSync(path.join(sourceDir, name), 'utf8')), { origin, secrets });
        fs.writeFileSync(path.join(reportsDir, name), JSON.stringify(parsed, null, 2) + '\n', { mode: 0o600 });
        written.push(`sanitized-reports/${name}`);
      } catch { /* skip an unreadable report; gate still reflects the aggregate */ }
    }
  }
  return { targetDir, files: written };
}
