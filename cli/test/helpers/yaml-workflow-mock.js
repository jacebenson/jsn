// Offline mock runner for the YAML workflow acceptance scenarios.
//
// The real CLI parser, guards, command handlers and output envelopes run
// in-process. Only the HTTP transport is replaced: generic Table API CRUD is
// backed by small in-memory arrays, and each scenario supplies explicit
// responses for provider-specific endpoints. This is intentionally not a
// ServiceNow engine: no scripts, flows, transforms or ACLs are simulated.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';

export const IDS = Object.freeze({
  user: 'a'.repeat(32),
  scope: 'global',
  updateSet: 'e'.repeat(32),
  workflow: 'f'.repeat(32),
});

export function json(body, { status = 200, headers = {} } = {}) {
  return { status, body: JSON.stringify(body), headers: { 'content-type': 'application/json', ...headers } };
}

export function text(body, { status = 200, headers = {} } = {}) {
  return { status, body: String(body), headers: { 'content-type': 'text/plain', ...headers } };
}

export function html(body, { status = 200, headers = {} } = {}) {
  return { status, body: String(body), headers: { 'content-type': 'text/html', ...headers } };
}

export function binary(body, { status = 200, headers = {} } = {}) {
  return { status, body, headers: { 'content-type': 'application/octet-stream', ...headers } };
}

export function failure(status, message = 'Request denied') {
  return json({ error: { message, detail: message, status: 'failure' } }, { status });
}

const md5 = value => createHash('md5').update(String(value)).digest('hex');

function raw(value) {
  return value && typeof value === 'object' && !Array.isArray(value) && Object.hasOwn(value, 'value')
    ? value.value
    : value;
}

function queryMatches(row, query, context) {
  const normalized = String(query || '')
    .replaceAll('user_name=javascript:gs.getUserName()', `user_name=${context.userName}`)
    .replaceAll('user=javascript:gs.getUserID()', `user=${context.user}`)
    .replaceAll("sys_id=javascript:gs.getPreference('sys_update_set')", `sys_id=${context.updateSet}`);
  if (!normalized) return true;
  return normalized.split('^NQ').some(leg => leg.split('^').filter(Boolean).every(token => {
    if (/^ORDERBY/i.test(token) || token === 'EQ' || token === 'NQ') return true;
    const compare = token.match(/^([A-Za-z0-9_.]+)(!=|=)(.*)$/);
    if (compare) {
      const actual = row[compare[1]];
      const values = [actual, raw(actual), actual && typeof actual === 'object' ? actual.display_value : undefined]
        .filter(value => value !== undefined && value !== null)
        .map(value => String(value));
      return compare[2] === '=' ? values.includes(compare[3]) : !values.includes(compare[3]);
    }
    // Word operators are uppercase suffixes after a lowercase field path. Split
    // there so an unsupported name like fieldCONTAINSx cannot masquerade as IN.
    const operatorAt = token.search(/[A-Z]/);
    if (operatorAt > 0) {
      const field = token.slice(0, operatorAt);
      const predicate = token.slice(operatorAt);
      if (predicate === 'ISNOTEMPTY' || predicate === 'ISEMPTY') {
        const value = raw(row[field]);
        return (value !== undefined && value !== null && String(value) !== '') === (predicate === 'ISNOTEMPTY');
      }
      const inMatch = predicate.match(/^IN(.*)$/);
      if (inMatch) {
        const value = raw(row[field]);
        return inMatch[1].split(',').some(item => String(value ?? '') === item || String(row[field] ?? '') === item);
      }
      const starts = predicate.match(/^STARTSWITH(.*)$/);
      if (starts) return String(raw(row[field]) ?? '').startsWith(starts[1]);
      const without = predicate.match(/^NOT LIKE(.*)$/);
      if (without) return !String(raw(row[field]) ?? '').toLowerCase().includes(without[1].toLowerCase());
    }
    throw new Error(`Unsupported encoded-query predicate in offline YAML mock: "${token}". Supported predicates are =, !=, IN, STARTSWITH, NOT LIKE, ISEMPTY and ISNOTEMPTY; add support or supply an explicit scenario route instead.`);
  }));
}

function defaultNumber(table, row) {
  if (row.number) return row.number;
  if (table === 'incident') return 'INC0010001';
  if (table === 'change_request') return 'CHG0010001';
  if (table === 'sc_req_item') return 'RITM0010001';
  if (table === 'sc_task') return 'SCTASK0010001';
  return undefined;
}

/**
 * Create an in-process CLI fixture backed by a scripted HTTP transport.
 *
 * Options:
 *   profiles: optional config profiles (defaults to a writable `fixture` basic profile)
 *   defaultProfile: profile used for `run()` when none is passed
 *   context: { scope, scopeName, updateSet, updateSetName, updateSetState, user, userName }
 *   tables: initial table rows, e.g. { sys_user_group: [{ sys_id, name }] }
 *   route(req): optional scenario route handler. Returns a response spec
 *     from json()/text()/html()/binary()/failure(), or undefined to fall
 *     through to the generic table fixture.
 */
export async function createYamlWorkflowMock(t, options = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'jsn-yaml-mock-'));
  const context = {
    scope: options.context?.scope ?? IDS.scope,
    scopeName: options.context?.scopeName ?? 'global',
    updateSet: options.context?.updateSet ?? IDS.updateSet,
    updateSetName: options.context?.updateSetName ?? 'Fixture Set',
    updateSetState: options.context?.updateSetState ?? 'in progress',
    user: options.context?.user ?? IDS.user,
    userName: options.context?.userName ?? 'fixture',
  };
  const tables = new Map();
  for (const [table, rows] of Object.entries(options.tables || {})) {
    tables.set(table, rows.map(row => ({ ...row })));
  }
  const seed = (table, rows) => {
    if (!tables.has(table)) tables.set(table, []);
    tables.get(table).push(...rows.map(row => ({ ...row })));
  };
  seed('sys_user', [{ sys_id: context.user, user_name: context.userName, name: 'Fixture User' }]);
  seed('sys_scope', [{ sys_id: context.scope, scope: context.scopeName, name: 'Global' }]);
  seed('sys_update_set', [{
    sys_id: context.updateSet, name: context.updateSetName, state: context.updateSetState,
    application: context.scope, description: 'Fixture update set',
  }]);
  seed('sys_user_preference', [
    { sys_id: '0'.repeat(32), user: context.user, name: 'apps.current_app', value: context.scope },
    { sys_id: '1'.repeat(32), user: context.user, name: 'sys_update_set', value: context.updateSet },
  ]);

  const requests = [];
  let sequence = 0;
  const nextId = prefix => md5(`${prefix}-${++sequence}`);

  function addRow(table, row) {
    if (!tables.has(table)) tables.set(table, []);
    tables.get(table).push({ ...row });
    return row;
  }

  function generic(req) {
    const { method, pathname, urlObject: url } = req;
    const tableMatch = pathname.match(/^\/api\/now\/table\/([^/]+)(?:\/([^/]+))?$/);
    if (!tableMatch) return undefined;
    const table = decodeURIComponent(tableMatch[1]);
    const id = tableMatch[2] === undefined ? undefined : decodeURIComponent(tableMatch[2]);
    const query = url.searchParams.get('sysparm_query') || '';
    const limit = Number(url.searchParams.get('sysparm_limit') || 0);
    const offset = Number(url.searchParams.get('sysparm_offset') || 0);

    if (table === 'sys_db_object' && !id) {
      const seeded = (tables.get('sys_db_object') || []).filter(row => queryMatches(row, query, context));
      let rows = seeded;
      if (!rows.length) {
        const direct = query.match(/^name=([^^]+)(?:\^|$)/);
        if (direct && !/^javascript:/.test(direct[1])) {
          const name = direct[1];
          rows = [{ sys_id: md5(`boot:${name}`), name, super_class: '' }];
        }
      }
      return json({ result: rows }, { headers: { 'X-Total-Count': String(rows.length) } });
    }

    const rows = tables.get(table) || [];
    if (method === 'GET' && id === undefined) {
      const filtered = rows.filter(row => queryMatches(row, query, context));
      const paged = filtered.slice(offset, limit > 0 ? offset + limit : undefined)
        // The one dot-walked field the write guard reads: an update set's own scope.
        .map(row => table === 'sys_update_set' ? { 'application.scope': tables.get('sys_scope').find(scope => scope.sys_id === row.application)?.scope, ...row } : row);
      return json({ result: paged }, { headers: { 'X-Total-Count': String(filtered.length) } });
    }
    if (method === 'GET') {
      const row = rows.find(item => String(item.sys_id?.value ?? item.sys_id) === id);
      return row ? json({ result: row }) : failure(404, `No ${table} record ${id}`);
    }
    if (method === 'POST' && id === undefined) {
      const body = req.json() || {};
      const created = {
        ...body,
        sys_id: body.sys_id || nextId(table),
      };
      if (['incident', 'change_request', 'sc_req_item', 'sc_task'].includes(table)) {
        created.sys_class_name = created.sys_class_name || table;
        created.number = defaultNumber(table, created) || created.number;
      }
      if (table === 'sys_update_set' && created.is_default === undefined) created.is_default = 'false';
      rows.push(created);
      if (!tables.has(table)) tables.set(table, rows);
      if (['incident', 'change_request', 'sc_req_item', 'sc_task'].includes(table)) {
        addRow('task', { ...created });
      }
      return json({ result: created }, { status: 201 });
    }
    if ((method === 'PATCH' || method === 'PUT') && id !== undefined) {
      const body = req.json() || {};
      const index = rows.findIndex(item => String(item.sys_id?.value ?? item.sys_id) === id);
      if (index === -1) return failure(404, `No ${table} record ${id}`);
      const updated = { ...rows[index], ...body };
      rows[index] = updated;
      if (['incident', 'change_request', 'sc_req_item', 'sc_task'].includes(table)) {
        const mirror = (tables.get('task') || []).findIndex(item => String(item.sys_id) === id);
        if (mirror !== -1) tables.get('task')[mirror] = { ...tables.get('task')[mirror], ...body };
      }
      return json({ result: updated });
    }
    if (method === 'DELETE' && id !== undefined) {
      const index = rows.findIndex(item => String(item.sys_id?.value ?? item.sys_id) === id);
      if (index === -1) return failure(404, `No ${table} record ${id}`);
      const [removed] = rows.splice(index, 1);
      if (['incident', 'change_request', 'sc_req_item', 'sc_task'].includes(table)) {
        const taskRows = tables.get('task');
        if (taskRows) {
          const mirror = taskRows.findIndex(item => String(item.sys_id) === id);
          if (mirror !== -1) taskRows.splice(mirror, 1);
        }
      }
      return json({ result: removed });
    }
    return undefined;
  }

  function base(req) {
    const { method, pathname, urlObject: url } = req;
    if (pathname === '/angular.do') {
      if (url.searchParams.get('sysparm_type') === 'get_user') {
        return json({ result: { user_name: context.userName } }, { headers: { 'x-usertoken-response': 'fixture-token' } });
      }
      return json({ status: 'success', message: 'Login successful', session_token: 'fixture-token' }, {
        headers: { 'Set-Cookie': 'JSESSIONID=fixture; Path=/', 'x-usertoken-response': 'fixture-token' },
      });
    }
    if (pathname === '/api/now/ui/concoursepicker/application') {
      if (method === 'PUT') {
        const body = req.json() || {};
        if (typeof body.current === 'string') context.scope = body.current;
        if (body.sysId) context.scope = body.sysId;
        if (body.app_id) context.scope = body.app_id;
        const pref = (tables.get('sys_user_preference') || []).find(row => row.name === 'apps.current_app');
        if (pref) pref.value = context.scope;
      }
      return json({ result: { current: context.scope } });
    }
    if (pathname === '/api/now/ui/concoursepicker/updateset') {
      if (method === 'PUT') {
        const body = req.json() || {};
        if (body.sysId) context.updateSet = body.sysId;
        if (body.name) context.updateSetName = body.name;
        const pref = (tables.get('sys_user_preference') || []).find(row => row.name === 'sys_update_set');
        if (pref) pref.value = context.updateSet;
      }
      return json({ result: { current: { sysId: context.updateSet, name: context.updateSetName } } });
    }
    if (pathname === '/api/now/ui/user/current_user' && method === 'GET') {
      return json({ result: { user_sys_id: context.user, user_name: context.userName } });
    }
    if (pathname === '/api/now/table/sys_user_preference' && method === 'GET') {
      const query = url.searchParams.get('sysparm_query') || '';
      const rows = (tables.get('sys_user_preference') || []).filter(row => queryMatches(row, query, context));
      return json({ result: rows }, { headers: { 'X-Total-Count': String(rows.length) } });
    }
    return generic(req);
  }

  function responseFor(spec) {
    if (!spec) return new Response(JSON.stringify({ error: { message: 'No mock route for request' } }), { status: 404, headers: { 'content-type': 'application/json' } });
    return new Response(spec.body, { status: spec.status ?? 200, headers: spec.headers || {} });
  }

  const fetchMock = async (input, init = {}) => {
    const request = input instanceof Request ? input : new Request(input, init);
    let buffer = Buffer.alloc(0);
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      buffer = Buffer.from(await request.arrayBuffer());
    }
    const bodyText = buffer.toString('utf8');
    let parsedBody;
    if (bodyText) {
      try { parsedBody = JSON.parse(bodyText); } catch { /* non-JSON body */ }
    }
    const url = new URL(request.url);
    const entry = {
      method: request.method,
      url: request.url,
      pathname: url.pathname,
      urlObject: url,
      searchParams: url.searchParams,
      query: url.searchParams.get('sysparm_query') || '',
      headers: Object.fromEntries(request.headers.entries()),
      bodyText,
      bodyBuffer: buffer,
      json: () => parsedBody,
    };
    requests.push(entry);
    const spec = options.route?.(entry) ?? base(entry);
    return responseFor(spec);
  };

  const savedFetch = globalThis.fetch;
  globalThis.fetch = fetchMock;

  const envKeys = ['XDG_CONFIG_HOME', 'XDG_CACHE_HOME', 'JSN_DATA_HOME', 'HOME', 'JSN_NO_VERSION_CHECK', 'JSN_NO_SKILL_CHECK', 'JSN_NO_PROMPTS', 'JSN_NO_HEADER', 'JSN_NO_SESSION_CACHE', 'SN_USERNAME', 'SN_PASSWORD'];
  const savedEnv = Object.fromEntries(envKeys.map(key => [key, process.env[key]]));
  const configDir = path.join(directory, 'config');
  fs.mkdirSync(path.join(configDir, 'servicenow'), { recursive: true });
  const profiles = options.profiles || {
    fixture: { instance_url: 'https://fixture.invalid', auth_method: 'basic', username: context.userName, skip_confirmations: true, read_only: false },
  };
  const defaultProfile = options.defaultProfile || Object.keys(profiles)[0];
  fs.writeFileSync(path.join(configDir, 'servicenow', 'config.json'), JSON.stringify({ default_profile: defaultProfile, profiles }));
  Object.assign(process.env, {
    HOME: directory,
    XDG_CONFIG_HOME: configDir,
    XDG_CACHE_HOME: path.join(directory, 'cache'),
    JSN_DATA_HOME: path.join(directory, 'data'),
    JSN_NO_VERSION_CHECK: '1',
    JSN_NO_SKILL_CHECK: '1',
    JSN_NO_PROMPTS: '1',
    JSN_NO_HEADER: '1',
    JSN_NO_SESSION_CACHE: '1',
    SN_USERNAME: context.userName,
    SN_PASSWORD: 'fixture-secret',
  });

  let cli;
  let activeOut = null;
  let activeErr = null;
  let activeSetupApp = null;
  const restore = () => {
    globalThis.fetch = savedFetch;
    for (const key of envKeys) {
      if (savedEnv[key] === undefined) delete process.env[key];
      else process.env[key] = savedEnv[key];
    }
  };
  t.after(() => {
    restore();
    fs.rmSync(directory, { recursive: true, force: true });
  });

  // json: false leaves the format to jsn, which writes JSON to a pipe.
  async function run(argv, { profile, json = true, setupApp } = {}) {
    if (!cli) {
      process.argv = ['node', 'jsn'];
      const { buildCLI } = await import('../../src/cli.js');
      cli = buildCLI();
      // Capture through the real OutputWriter instead of replacing
      // process.stdout: node --test uses stdout for its reporter protocol.
      cli.middlewares.splice(1, 0, argv => {
        // One app serves every run, so an option from the last one must not carry over.
        Object.assign(argv.app.output, { writer: activeOut, errorWriter: activeErr, format: 'auto', jqFilter: '', outFile: '' });
        activeSetupApp?.(argv.app);
      });
    }
    const fullArgs = ['--profile', profile || defaultProfile, ...argv, ...(json ? ['--json'] : [])];
    process.argv = ['node', 'jsn', ...fullArgs];
    cli.args = fullArgs;
    const out = [];
    const err = [];
    const previousExit = process.exitCode;
    process.exitCode = undefined;
    activeOut = { write: chunk => { out.push(String(chunk)); return true; } };
    activeErr = { write: chunk => { err.push(String(chunk)); return true; } };
    activeSetupApp = setupApp ?? null;
    try {
      await cli.parse();
    } finally {
      activeOut = null;
      activeErr = null;
      activeSetupApp = null;
    }
    const exit = process.exitCode ?? 0;
    process.exitCode = previousExit;
    const stdout = out.join('');
    const stderr = err.join('');
    let envelope = null;
    try { envelope = JSON.parse(stdout); } catch { /* expected denial/non-JSON checks inspect stdout */ }
    return { argv: fullArgs, exit, stdout, stderr, envelope, ok: envelope?.ok === true, data: envelope?.data };
  }

  return {
    directory, configDir, context, tables, requests, run, add: addRow,
    writes: () => requests.filter(req => req.method !== 'GET' && req.method !== 'HEAD' && req.pathname !== '/angular.do'),
    requestsTo: (method, fragment) => requests.filter(req => req.method === method && req.pathname.includes(fragment)),
    table: table => tables.get(table) || [],
  };
}
