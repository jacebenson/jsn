import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loopbackCredentialArgs, loopbackFixtureEnv } from './support/loopback-credential-fixture.mjs';
import { buildDevCmd } from '../src/commands/_generic.js';
import { noteWrite, shortWrite } from '../src/write-output.js';
import { captureCommands, findHandler } from './support/command-test-helpers.js';
import { makeApp } from './support/app-test-helpers.js';

const INC = '1'.repeat(32), ABEL = 'a'.repeat(32), BETH = 'b'.repeat(32);
const STATES = { 1: 'New', 2: 'In Progress', 6: 'Resolved' };
const REFERENCES = new Set(['assigned_to', 'manager']);
const JOURNALS = new Set(['work_notes', 'comments']);

// A fake instance that answers writes the way the Table API does: 200 and the stored record, with an unknown
// field dropped, a state that is neither a choice value nor its label kept as it was, a reference resolved from
// a sys_id, name or user name, one that matches no user left as it was, and a journal entry kept apart and read
// back with an empty raw value.
function instance() {
  const db = {
    incident: [{ sys_id: INC, number: 'INC0010001', state: '2', assigned_to: ABEL, short_description: 'Printer', resolved_at: '', work_notes: '', comments: '' }],
    sys_user: [{ sys_id: ABEL, user_name: 'abel.tuter', name: 'Abel Tuter', manager: '', sys_created_by: 'admin' }, { sys_id: BETH, user_name: 'beth.anglin', name: 'Beth Anglin', manager: '', sys_created_by: 'admin' }],
    sys_user_group: [],
  };
  const defaults = { incident: { state: '1', assigned_to: '', short_description: '', work_notes: '', comments: '' }, sys_user: { user_name: '', name: '', manager: '' }, sys_user_group: { name: '', manager: '' } };
  const journal = [], calls = [], deny = new Set();
  const display = (field, value) => field === 'state' ? STATES[value] ?? value : REFERENCES.has(field) ? db.sys_user.find(user => user.sys_id === value)?.name ?? '' : value;
  const store = (row, sent) => {
    for (const [field, value] of Object.entries(sent)) {
      if (JOURNALS.has(field)) { journal.push(value); continue; }
      if (!Object.hasOwn(row, field)) continue;
      if (field === 'state') { const code = /^\d+$/.test(value) ? value : Object.keys(STATES).find(key => STATES[key] === value); if (code) row.state = code; if (code === '6' && 'resolved_at' in row) row.resolved_at = '2026-12-06 10:00:00'; continue; }
      if (REFERENCES.has(field)) { row[field] = db.sys_user.find(user => [user.sys_id, user.name, user.user_name].includes(value))?.sys_id ?? row[field]; continue; }
      row[field] = value;
    }
    return row;
  };
  const matches = (row, query) => !query || query.split('^').filter(part => part && !part.startsWith('ORDERBY')).every(part => {
    const [field, value] = part.replace(/^OR/, '').split('=');
    return String(row[field] ?? '') === value;
  });
  const server = createServer((req, res) => {
    const chunks = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      const url = new URL(req.url, 'http://fixture.invalid');
      const send = result => { res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify({ result })); };
      const named = /^name=(\w+)$/.exec(url.searchParams.get('sysparm_query') || '')?.[1];
      // records update checks that the table is an operational one before it writes.
      if (url.pathname === '/api/now/table/sys_db_object' && db[named]) return send([{ sys_id: 'd'.repeat(32), name: named, super_class: '', sys_scope: 'global', sys_package: 'global', sys_class_name: 'sys_db_object' }]);
      const m = /^\/api\/now\/table\/(incident|sys_user|sys_user_group)(?:\/(\w+))?$/.exec(url.pathname);
      if (!m) return send([]);
      const [, table, id] = m;
      const fields = url.searchParams.get('sysparm_fields');
      calls.push({ method: req.method, table, ...(fields ? { fields } : {}), ...(req.method === 'GET' && table === 'sys_user' ? { query: url.searchParams.get('sysparm_query'), limit: url.searchParams.get('sysparm_limit') } : {}) });
      if (req.method === 'GET' && deny.has(table)) { res.statusCode = 403; res.setHeader('Content-Type', 'application/json'); return res.end(JSON.stringify({ error: { message: 'Operation Failed', detail: 'ACL Exception Read Failed' }, status: 'failure' })); }
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : {};
      if (req.method === 'POST') {
        const row = store({ sys_id: String(db[table].length + 2).repeat(32).slice(0, 32), ...(table === 'incident' ? { number: 'INC0010002' } : {}), ...defaults[table] }, body);
        db[table].push(row);
        return send(row);
      }
      if (req.method === 'PUT' || req.method === 'PATCH') return send(store(db[table].find(row => row.sys_id === id), body));
      const all = url.searchParams.get('sysparm_display_value') === 'all', links = url.searchParams.get('sysparm_exclude_reference_link') !== 'true';
      const link = (field, value) => links && REFERENCES.has(field) && value ? { link: `http://${req.headers.host}/api/now/table/sys_user/${value}` } : {};
      const rows = db[table].filter(row => (!id || row.sys_id === id) && matches(row, url.searchParams.get('sysparm_query')))
        .map(row => Object.fromEntries(Object.entries(row).filter(([field]) => !fields || fields.split(',').includes(field))
          .map(([field, value]) => [field, all ? { value: JOURNALS.has(field) ? '' : value, display_value: JOURNALS.has(field) ? journal.map(note => `2026-12-06 10:00:00 - Fixture (Work notes)\n${note}\n\n`).join('') : display(field, value), ...link(field, value) } : value])));
      return send(id ? rows[0] : rows);
    });
  });
  return { server, db, journal, calls, deny };
}

async function withCli(test) {
  const fake = instance();
  fake.server.listen(0, '127.0.0.1');
  await once(fake.server, 'listening');
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'jsn-write-back-')));
  fs.mkdirSync(path.join(dir, 'servicenow'));
  fs.writeFileSync(path.join(dir, 'servicenow/config.json'), JSON.stringify({ default_profile: 'fixture', profiles: { fixture: { instance_url: `http://127.0.0.1:${fake.server.address().port}`, auth_method: 'basic' } } }));
  const env = loopbackFixtureEnv({ HOME: dir, XDG_CONFIG_HOME: dir, XDG_CACHE_HOME: dir, JSN_DATA_HOME: path.join(dir, 'data'), SN_USERNAME: 'fixture', SN_PASSWORD: 'fixture-secret', JSN_NO_VERSION_CHECK: '1', JSN_NO_SKILL_CHECK: '1', JSN_NO_HEADER: '1', JSN_NO_PROMPTS: '1' });
  const cli = fileURLToPath(new URL('../bin/jsn.js', import.meta.url));
  const run = (args, format = 'json') => new Promise(resolve => {
    const before = fake.calls.length;
    execFile(process.execPath, [...loopbackCredentialArgs, cli, ...args, `--${format}`], { env, cwd: dir, timeout: 20000 }, (error, stdout, stderr) =>
      resolve({ code: error ? error.code : 0, instance: `http://127.0.0.1:${fake.server.address().port}`, stdout, stderr, json: stdout && format === 'json' ? JSON.parse(stdout) : null, calls: fake.calls.slice(before) }));
  });
  try { await test(run, fake); }
  finally {
    fake.server.closeAllConnections();
    await new Promise(resolve => fake.server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const fieldLines = lines => lines.map(([field, sent, got]) => `⚠ field "${field}" was not persisted (sent: "${sent}", got: "${got}")\n`).join('');
// records and table families also offer the XML import; ticket, user and group writes are operational data and do not.
const notPersisted = (table, id, action, lines) => fieldLines(lines)
  + `⚠ ${table}: the Table API does not write ${lines.length} of these field(s). ${action === 'create' ? 'Repair this record with' : 'Retry with'}: jsn records update --table ${table} --sys-id ${id} --write-mode metadata (the write goes through the instance's XML import; a tracked record is recaptured with a background script). That import needs a UI session from a Basic profile with a password or an OAuth profile; a browser-session (gck) or token profile is refused before any sign-in, and --yes does not bypass it.\n`;

describe('ticket, user and group writes check what the instance stored', () => {
  it('a ticket update the instance answers with a dropped and a kept field warns with the lines records update prints', () => withCli(async (run) => {
    const payload = ['-f', 'asigned_to=beth.anglin', '-f', 'state=Fixed'];
    const ticket = await run(['incidents', 'update', 'INC0010001', ...payload]);
    const records = await run(['records', 'update', '--table', 'incident', '--sys-id', INC, ...payload]);
    const lines = [['asigned_to', 'beth.anglin', ''], ['state', 'Fixed', '2']];
    assert.equal(ticket.stderr, fieldLines(lines));
    // records update also names a column the table does not have, when it can read the dictionary.
    assert.ok(records.stderr.endsWith(notPersisted('incident', INC, 'update', lines)), records.stderr);
    assert.equal(ticket.code, 0);
    // JSON carries both failures too, beside the stored values and the field the reply does not have.
    assert.deepEqual(ticket.json, { ok: true, data: { sys_id: INC, number: 'INC0010001', state: '2' }, context: { instance_url: ticket.instance },
      meta: { warnings: ['Field "asigned_to" was not stored as sent.', 'Field "state" was not stored as sent.'], omitted: ['asigned_to (sent, not shown in the reply)', '5 other field(s)'] } });
    assert.deepEqual(ticket.json.data, records.json.data);
    assert.deepEqual(ticket.calls.filter(call => call.method !== 'GET').length, 1);
  }));

  it('a ticket create warns on a field the new record did not keep', () => withCli(async (run) => {
    const result = await run(['incidents', 'create', '--description', 'VPN down', '-f', 'state=Fixed']);
    assert.equal(result.stderr, fieldLines([['state', 'Fixed', '1']]));
    assert.equal(result.code, 0);
    assert.equal(result.json.data.number, 'INC0010002');
  }));

  it('a clean write reads nothing back; a choice label that landed is confirmed with one read', () => withCli(async (run, fake) => {
    const clean = await run(['incidents', 'update', 'INC0010001', '-f', 'state=6', '-f', 'short_description=Printer jammed']);
    assert.equal(clean.stderr, '');
    assert.deepEqual(clean.calls.map(call => call.method), ['GET', 'PUT']);
    assert.deepEqual([clean.json.data, clean.json.meta], [{ sys_id: INC, number: 'INC0010001', state: '6', short_description: 'Printer jammed' }, { omitted: ['4 other field(s)'] }]);
    // --full prints the whole reply, and --get reads from it.
    const full = await run(['incidents', 'update', 'INC0010001', '-f', 'state=6', '--full']);
    assert.deepEqual([full.json.data, full.json.meta], [fake.db.incident[0], undefined]);
    assert.equal((await run(['incidents', 'update', 'INC0010001', '-f', 'state=6', '--get', 'data.assigned_to'])).json, ABEL);
    // records update read the record first, so a field the platform moved shows; so does the human output, with what it leaves out.
    fake.db.incident[0] = { ...fake.db.incident[0], state: '2', resolved_at: '' };
    const moved = await run(['records', 'update', '--table', 'incident', '--sys-id', INC, '-f', 'state=6']);
    assert.deepEqual(moved.json.data, { sys_id: INC, number: 'INC0010001', state: '6', resolved_at: '2026-12-06 10:00:00' });
    // A long value that landed as sent is counted; one that landed differently is shown.
    const long = 'x'.repeat(501);
    const stored = await run(['incidents', 'update', 'INC0010001', '-f', `short_description=${long}`]);
    assert.deepEqual([stored.json.data.short_description, stored.json.meta.omitted[0]], [undefined, 'short_description (501 characters, stored as sent)']);
    const styled = await run(['incidents', 'update', 'INC0010001', '-f', 'state=2'], 'styled');
    assert.match(styled.stdout, /Not shown: 5 other field\(s\)/);
    assert.doesNotMatch(styled.stdout, /assigned_to|Assigned to/);
    // Formats without an envelope say so on stderr.
    for (const format of ['quiet', 'csv']) assert.equal((await run(['incidents', 'update', 'INC0010001', '-f', 'state=2'], format)).stderr, 'Not shown: 5 other field(s)\n', format);
    const created = await run(['incidents', 'create', '--description', 'VPN down']);
    assert.equal(created.stderr, '');
    assert.deepEqual(created.calls.map(call => call.method), ['POST']);
    const label = await run(['incidents', 'update', 'INC0010001', '-f', 'state=Resolved']);
    assert.equal(label.stderr, '');
    assert.deepEqual(label.calls.map(call => [call.method, call.fields]), [['GET', 'sys_id'], ['PUT', undefined], ['GET', 'sys_id,state']]);
  }));

  it('a work note or comment gives no false warning on records update or the ticket commands', () => withCli(async (run, fake) => {
    for (const args of [
      ['records', 'update', '--table', 'incident', '--sys-id', INC, '-f', 'work_notes=Called the user, no answer'],
      ['incidents', 'update', 'INC0010001', '-f', 'work_notes=Second call'],
      ['incidents', 'create', '--description', 'VPN down', '-f', 'comments=We are looking'],
    ]) {
      const result = await run(args);
      assert.equal(result.stderr, '', args.join(' '));
      assert.equal(result.code, 0, args.join(' ') + result.stdout);
      assert.ok(!result.calls.some(call => call.fields?.includes('work_notes') || call.fields?.includes('comments')), args.join(' '));
    }
    assert.deepEqual(fake.journal, ['Called the user, no answer', 'Second call', 'We are looking']);
  }));

  it('a user update, a user create and a group create the instance answers with an empty reference warn', () => withCli(async (run, fake) => {
    const update = await run(['users', 'update', 'abel.tuter', '-f', 'manager=Nobody Atall']);
    assert.equal(update.stderr, fieldLines([['manager', 'Nobody Atall', '']]));
    assert.equal(update.code, 0);
    assert.equal(update.json.data.user_name, 'abel.tuter');
    const user = await run(['users', 'create', '--username', 'new.user', '-f', 'manager=Nobody Atall']);
    assert.equal(user.stderr, fieldLines([['manager', 'Nobody Atall', '']]));
    assert.equal(fake.db.sys_user.at(-1).user_name, 'new.user');
    const group = await run(['groups', 'create', '--name', 'Payroll', '--manager', 'Nobody Atall']);
    assert.equal(group.stderr, fieldLines([['manager', 'Nobody Atall', '']]));
    assert.equal(group.code, 0);
    const named = await run(['groups', 'create', '--name', 'Facilities', '--manager', 'Beth Anglin']);
    assert.equal(named.stderr, '');
    assert.equal(fake.db.sys_user_group.at(-1).manager, BETH);
  }));
});

describe('a reference the instance resolved is not reported as dropped', () => {
  it('a user name resolved to its sys_id passes with one read of that user; a name the instance did not take still warns', () => withCli(async (run, fake) => {
    const created = await run(['records', 'create', '--table', 'incident', '-f', 'assigned_to=beth.anglin']);
    assert.equal(created.stderr, '');
    assert.equal(created.code, 0);
    assert.equal(fake.db.incident.at(-1).assigned_to, BETH);
    assert.deepEqual(created.calls.map(call => [call.method, call.table, call.fields ?? call.query, call.limit]), [['POST', 'incident', undefined, undefined], ['GET', 'incident', 'sys_id,assigned_to', undefined], ['GET', 'sys_user', `sys_id=${BETH}`, '1']]);
    // Abel was created by admin, so admin appears on his record, but only in a system column.
    const kept = await run(['records', 'update', '--table', 'incident', '--sys-id', INC, '-f', 'assigned_to=admin']);
    assert.ok(kept.stderr.endsWith(notPersisted('incident', INC, 'update', [['assigned_to', 'admin', ABEL]])), kept.stderr);
    assert.equal(kept.calls.filter(call => call.method !== 'GET').length, 1);
    assert.equal(kept.calls.filter(call => call.table === 'sys_user').length, 1);
    fake.deny.add('sys_user');
    const denied = await run(['records', 'create', '--table', 'incident', '-f', 'assigned_to=beth.anglin']);
    assert.ok(denied.stderr.endsWith(notPersisted('incident', fake.db.incident.at(-1).sys_id, 'create', [['assigned_to', 'beth.anglin', BETH]])), denied.stderr);
    assert.equal(denied.calls.filter(call => call.method !== 'GET').length, 1);
  }));
});

describe('generic factory writes check what the instance stored', () => {
  const commands = captureCommands(buildDevCmd('writebackwidgets', 'x_writeback_widget', [], ['name', 'active'], fn => fn));
  const fixture = (stored, omit) => {
    const reads = [];
    const app = makeApp({ sdk: {
      list: async (table, params) => {
        if (table !== 'x_writeback_widget') return [];
        reads.push(params.get('sysparm_fields'));
        return [{ sys_id: { value: 'w'.repeat(32), display_value: 'w'.repeat(32) }, name: { value: 'Gauge', display_value: 'Gauge' }, ...Object.fromEntries(Object.entries(stored).map(([k, v]) => [k, { value: v, display_value: v }])) }];
      },
      create: async (table, body) => ({ sys_id: 'w'.repeat(32), ...body, ...stored }),
      update: async (table, id, body) => { const reply = { sys_id: id, name: 'Gauge', ...body, ...stored }; delete reply[omit]; return reply; },
    } });
    return { app, reads };
  };
  const stderrOf = async fn => {
    const write = process.stderr.write, lines = [];
    process.stderr.write = chunk => { lines.push(String(chunk)); return true; };
    try { await fn(); } finally { process.stderr.write = write; }
    return lines.join('');
  };

  it('update and create warn on a field the reply shows was kept, and a clean write reads nothing back', async () => {
    const id = 'w'.repeat(32);
    const kept = fixture({ active: 'true' });
    const updateErr = await stderrOf(() => findHandler(commands, 'update')({ identifier: 'Gauge', field: ['active=false'] }, kept.app));
    assert.equal(updateErr, notPersisted('x_writeback_widget', id, 'update', [['active', 'false', 'true']]));
    assert.equal(kept.app.lastOk.data.active, 'true');
    const created = fixture({ active: 'true' });
    const createErr = await stderrOf(() => findHandler(commands, 'create')({ field: ['name=Dial', 'active=false'] }, created.app));
    assert.equal(createErr, notPersisted('x_writeback_widget', id, 'create', [['active', 'false', 'true']]));
    assert.deepEqual(created.reads, ['sys_id,active']);
    const clean = fixture({});
    assert.equal(await stderrOf(() => findHandler(commands, 'update')({ identifier: 'Gauge', field: ['active=false'] }, clean.app)), '');
    assert.equal(clean.reads.length, 1, 'only the lookup of the record to update');
  });

  it('a field the reply leaves out is read back, not taken as stored', async () => {
    const omitted = fixture({ active: 'true' }, 'active');
    const err = await stderrOf(() => findHandler(commands, 'update')({ identifier: 'Gauge', field: ['active='] }, omitted.app));
    assert.equal(err, notPersisted('x_writeback_widget', 'w'.repeat(32), 'update', [['active', '', 'true']]));
    assert.equal(omitted.reads.at(-1), 'sys_id,active');
    // A long value the reply echoed is still shown when the read back found another, or could not be made.
    const script = 'x'.repeat(501), short = field => shortWrite(noteWrite({ sys_id: 'w'.repeat(32), script }, { script }), { unconfirmed: [{ field }] });
    assert.deepEqual([short('script').data.script, short('(verify)').data.script, short('active').data.script], [script, script, undefined]);
    // A name the platform made up for a new record is shown; the caller needs it next.
    assert.deepEqual(shortWrite(noteWrite({ element: 'u_new', max_length: '40' }, { column_label: 'New' })).data, { element: 'u_new' });
  });
});
