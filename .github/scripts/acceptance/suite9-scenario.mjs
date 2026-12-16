// Small, readable suite 9 command array: metadata fixture -> isolated capture ->
// complete/export -> load/preview/commit -> verify name/value on both instances.
// The executor (pilots.mjs) journals intents, restores contexts and cleans exact IDs.
import fs from 'node:fs';
import { inspectUpdateSetXML } from '../../../cli/src/update-set-xml.js';
const ID = /^[a-f0-9]{32}$/i;
const raw = v => (v && typeof v === 'object' ? v.value ?? v.sys_id ?? v : v);
const rows = data => { if (!Array.isArray(data.records)) throw Error('records array missing'); return data.records; };
const snap = (key, data, ctx) => {
  const s = { profile: key, application: String(data.scope_sys_id || ''), updateset: String(raw(data.update_set?.sys_id) || ''),
    name: String(data.update_set?.name || ''), state: String(data.update_set?.state || '').toLowerCase() };
  if (!/^(global|[a-f0-9]{32})$/i.test(s.application) || !ID.test(s.updateset) || !s.name || !['in progress', 'in_progress'].includes(s.state)
    || data.update_set?.application !== s.application || data.session?.scope_sys_id !== s.application || data.session?.update_set_sys_id !== s.updateset) {
    throw Error(`original ${key} context cannot be restored exactly`);
  }
  ctx.snapshots[key] = s;
};
const prop = (data, ctx, initial) => {
  const value = initial ? ctx.fixture.initialData.value : ctx.fixture.updated.value;
  const description = initial ? ctx.fixture.initialData.description : ctx.fixture.updated.description;
  if (String(raw(data.name)) !== ctx.fixture.propertyName || String(raw(data.value)) !== value
    || String(raw(data.description)) !== description || String(raw(data.type)) !== 'string') throw Error('property readback mismatch');
};
const oneCapture = (data, ctx) => {
  const list = rows(data);
  if (list.length !== 1 || String(raw(list[0].action)) !== 'INSERT_OR_UPDATE') throw Error('expected exactly one captured INSERT_OR_UPDATE row');
  return String(raw(list[0].payload) || '');
};
export function suite9Commands() {
  const data = (ctx, obj) => JSON.stringify(obj);
  return [
    { label: 'local profiles and distinct origins', argv: () => ['auth', 'status', '--local', '--details', '--json'],
      assert: (d, ctx) => { const p = Object.fromEntries((d.profiles || []).map(x => [x.name, x.instance]));
        let s, t; try { s = new URL(p[ctx.source]).origin; t = new URL(p[ctx.target]).origin; } catch { throw Error('profile instance URL unavailable'); }
        if (s === t) throw Error('source and target profiles must be different origins'); } },
    { label: 'snapshot source context', argv: ctx => ['updatesets', 'current', '--profile', ctx.source, '--json'], save: (d, ctx) => snap('source', d, ctx) },
    { label: 'snapshot target context', argv: ctx => ['updatesets', 'current', '--profile', ctx.target, '--json'], save: (d, ctx) => snap('target', d, ctx) },
    { label: 'create isolated source capture set', write: true, identity: true,
      argv: ctx => ['updatesets', 'create', '--name', ctx.fixture.captureName, '--scope', 'global', '--profile', ctx.source, '--json'],
      save: (d, ctx) => { ctx.ids.sourceCapture = raw(d.sys_id); return ctx.ids.sourceCapture; },
      assert: (d, ctx) => { if (d.name !== ctx.fixture.captureName || d.state !== 'in progress') throw Error('capture create mismatch'); } },
    { label: 'verify capture set is selected source context', argv: ctx => ['updatesets', 'current', '--profile', ctx.source, '--json'],
      assert: (d, ctx) => { if (d.scope_sys_id !== 'global' || raw(d.update_set?.sys_id) !== ctx.ids.sourceCapture
        || d.session?.scope_sys_id !== 'global' || d.session?.update_set_sys_id !== ctx.ids.sourceCapture) throw Error('capture not selected'); } },
    { label: 'read capture set record', argv: ctx => ['records', 'get', '--table', 'sys_update_set', '--sys-id', ctx.ids.sourceCapture, '--profile', ctx.source, '--json'],
      assert: (d, ctx) => { if (raw(d.name) !== ctx.fixture.captureName || raw(d.application) !== 'global'
        || !['in progress', 'in_progress'].includes(String(raw(d.state)).toLowerCase())) throw Error('capture record mismatch'); } },
    { label: 'metadata create without --yes is refused', expectFailure: true,
      argv: ctx => ['records', 'create', '--table', 'sys_properties', '--write-mode', 'metadata', '--expect-scope', 'global',
        '--expect-update-set', ctx.fixture.captureName, '--data', data(ctx, { ...ctx.fixture.initialData, name: ctx.fixture.propertyName }), '--profile', ctx.source, '--json'] },
    { label: 'refused create wrote no property', argv: ctx => ['records', 'list', '--table', 'sys_properties', '--query', `name=${ctx.fixture.propertyName}`,
        '--columns', 'sys_id', '--limit', '2', '--display-values', 'raw', '--profile', ctx.source, '--json'], assert: d => { if (rows(d).length) throw Error('refused create wrote property'); } },
    { label: 'refused create wrote no capture row', argv: ctx => ['records', 'list', '--table', 'sys_update_xml', '--query', `update_set=${ctx.ids.sourceCapture}`,
        '--columns', 'sys_id', '--limit', '5', '--display-values', 'raw', '--profile', ctx.source, '--json'], assert: d => { if (rows(d).length) throw Error('refused create captured row'); } },
    { label: 'create metadata property with --yes and expect guards', write: true, identity: true,
      argv: ctx => ['records', 'create', '--table', 'sys_properties', '--write-mode', 'metadata', '--yes', '--strict',
        '--expect-scope', 'global', '--expect-update-set', ctx.fixture.captureName, '--data', data(ctx, { ...ctx.fixture.initialData, name: ctx.fixture.propertyName }),
        '--profile', ctx.source, '--json'],
      save: (d, ctx) => { ctx.ids.sourceRecordId = raw(d.sys_id); return ctx.ids.sourceRecordId; },
      assert: (d, ctx) => prop(d, ctx, true) },
    { label: 'source property readback after create', argv: ctx => ['records', 'get', '--table', 'sys_properties', '--sys-id', ctx.ids.sourceRecordId,
        '--profile', ctx.source, '--json'], assert: (d, ctx) => prop(d, ctx, true) },
    { label: 'capture row after create', argv: ctx => ['records', 'list', '--table', 'sys_update_xml', '--query', `update_set=${ctx.ids.sourceCapture}`,
        '--columns', 'sys_id,name,action,payload', '--limit', '2', '--display-values', 'raw', '--profile', ctx.source, '--json'],
      save: (d, ctx) => { const r = rows(d); if (r.length !== 1 || String(raw(r[0].action)) !== 'INSERT_OR_UPDATE') throw Error('expected one capture row');
        ctx.updateName = String(raw(r[0].name) || ''); ctx.beforePayload = String(raw(r[0].payload) || '');
        if (!ctx.updateName) throw Error('missing captured update name'); } },
    { label: 'update metadata property with --yes and expect guards', write: true,
      argv: ctx => ['records', 'update', '--table', 'sys_properties', '--sys-id', ctx.ids.sourceRecordId, '--write-mode', 'metadata', '--yes', '--strict',
        '--expect-scope', 'global', '--expect-update-set', ctx.fixture.captureName, '--data', data(ctx, ctx.fixture.updated), '--profile', ctx.source, '--json'],
      assert: (d, ctx) => { prop(d, ctx, false); if (String(raw(d.name)) !== ctx.fixture.propertyName || String(raw(d.type)) !== 'string') throw Error('update changed untouched fields'); } },
    { label: 'source property readback after update', argv: ctx => ['records', 'get', '--table', 'sys_properties', '--sys-id', ctx.ids.sourceRecordId,
        '--profile', ctx.source, '--json'], assert: (d, ctx) => prop(d, ctx, false) },
    { label: 'capture payload changed after update', argv: ctx => ['records', 'list', '--table', 'sys_update_xml', '--query', `update_set=${ctx.ids.sourceCapture}^name=${ctx.updateName}`,
        '--columns', 'sys_id,action,payload', '--limit', '2', '--display-values', 'raw', '--profile', ctx.source, '--json'],
      assert: (d, ctx) => { const p = oneCapture(d, ctx); if (p === ctx.beforePayload || !p) throw Error('capture payload stale'); ctx.afterPayload = p; } },
    { label: 'complete owned capture set with named expect guards', write: true,
      argv: ctx => ['updatesets', 'complete', ctx.fixture.captureName, '--notes', `Owned acceptance fixture ${ctx.fixture.marker}`,
        '--expect-scope', 'global', '--expect-update-set', ctx.fixture.captureName, '--profile', ctx.source, '--json'],
      save: (d, ctx) => { ctx.sourceCompleted = d.state === 'complete'; if (!ctx.sourceCompleted) throw Error('capture did not complete'); },
      assert: (d, ctx) => { if (d.state !== 'complete' || d.update_set !== ctx.fixture.captureName) throw Error('complete mismatch'); } },
    { label: 'export completed capture set and strictly inspect XML', argv: ctx => ['updatesets', 'export', ctx.fixture.captureName, '--out', ctx.fixture.xmlFile, '--profile', ctx.source, '--json'],
      assert: (d, ctx) => { if (d.out !== ctx.fixture.xmlFile) throw Error('export out mismatch');
        const xml = fs.readFileSync(ctx.fixture.xmlFile, 'utf8'); const i = inspectUpdateSetXML(xml);
        if (i.name !== ctx.fixture.captureName || i.count !== 1 || !i.summary.some(s => s.table === 'sys_properties' && s.action === 'INSERT_OR_UPDATE')
          || !i.members.some(m => m.name === ctx.updateName && m.action === 'INSERT_OR_UPDATE')) throw Error('strict update-set inspection failed'); } },
    { label: 'import without --yes is refused target', expectFailure: true, argv: ctx => ['updatesets', 'import', ctx.fixture.xmlFile, '--profile', ctx.target, '--json'] },
    { label: 'refused import wrote no retrieved set', argv: ctx => ['records', 'list', '--table', 'sys_remote_update_set', '--query', `name=${ctx.fixture.captureName}`,
        '--columns', 'sys_id', '--limit', '2', '--display-values', 'raw', '--profile', ctx.target, '--json'], assert: d => { if (rows(d).length) throw Error('refused import wrote set'); } },
    { label: 'import exported set once with --yes', write: true, identity: true,
      argv: ctx => ['updatesets', 'import', ctx.fixture.xmlFile, '--yes', '--profile', ctx.target, '--json'],
      save: (d, ctx) => { ctx.ids.targetRemoteSet = raw(d.sys_id); return ctx.ids.targetRemoteSet; },
      assert: (d, ctx) => { if (d.name !== ctx.fixture.captureName || d.state !== 'loaded' || d.committed !== false || d.already_loaded === true) throw Error('import mismatch'); } },
    { label: 'retrieved set readback loaded target', argv: ctx => ['records', 'get', '--table', 'sys_remote_update_set', '--sys-id', ctx.ids.targetRemoteSet,
        '--profile', ctx.target, '--json'], assert: (d, ctx) => { if (raw(d.name) !== ctx.fixture.captureName || String(raw(d.state)).toLowerCase() !== 'loaded') throw Error('retrieved set mismatch'); } },
    { label: 'preview retrieved set with --yes', write: true,
      argv: ctx => ['updatesets', 'preview', ctx.ids.targetRemoteSet, '--yes', '--timeout', '60', '--profile', ctx.target, '--json'],
      assert: d => { if (d.state !== 'previewed' || d.unresolved !== 0 || d.truncated !== false) throw Error('preview unresolved/truncated'); } },
    { label: 'preview problems clean target', argv: ctx => ['updatesets', 'problems', ctx.ids.targetRemoteSet, '--profile', ctx.target, '--json'],
      assert: d => { if (d.unresolved !== 0 || d.truncated !== false) throw Error('preview problems'); } },
    { label: 'commit without --yes is refused target', expectFailure: true, argv: ctx => ['updatesets', 'commit', ctx.ids.targetRemoteSet, '--profile', ctx.target, '--json'] },
    { label: 'refused commit kept previewed state', argv: ctx => ['records', 'get', '--table', 'sys_remote_update_set', '--sys-id', ctx.ids.targetRemoteSet,
        '--profile', ctx.target, '--json'], assert: d => { if (String(raw(d.state)).toLowerCase() !== 'previewed') throw Error('refused commit changed state'); } },
    { label: 'commit previewed set once with --yes', write: true,
      argv: ctx => ['updatesets', 'commit', ctx.ids.targetRemoteSet, '--yes', '--timeout', '60', '--profile', ctx.target, '--json'],
      save: (d, ctx) => { ctx.commitSucceeded = d.state === 'committed';
        const local = String(raw(d.local_update_set?.sys_id) || '');
        ctx.ids.targetLocalSet = ID.test(local) ? local : ''; if (!ctx.ids.targetLocalSet) ctx.localUnreconciled = true; },
      assert: d => { if (d.state !== 'committed') throw Error('commit not verified committed'); } },
    { label: 'retrieved set readback committed target', argv: ctx => ['records', 'get', '--table', 'sys_remote_update_set', '--sys-id', ctx.ids.targetRemoteSet,
        '--profile', ctx.target, '--json'], assert: d => { if (String(raw(d.state)).toLowerCase() !== 'committed') throw Error('committed state mismatch'); } },
    { label: 'target property readback name/value', argv: ctx => ['records', 'get', '--table', 'sys_properties', '--sys-id', ctx.ids.sourceRecordId,
        '--profile', ctx.target, '--json'], assert: (d, ctx) => prop(d, ctx, false) },
    { label: 'target property identity unique by name+sys_id', argv: ctx => ['records', 'list', '--table', 'sys_properties', '--query', `name=${ctx.fixture.propertyName}`,
        '--columns', 'sys_id', '--limit', '2', '--display-values', 'raw', '--profile', ctx.target, '--json'],
      assert: (d, ctx) => { const r = rows(d); if (r.length !== 1 || String(raw(r[0].sys_id)) !== ctx.ids.sourceRecordId) throw Error('target identity not unique'); } },
  ];
}
