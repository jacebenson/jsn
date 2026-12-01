import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

let dir;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsn-perf-'));
  process.env.JSN_DATA_HOME = dir;
});

afterEach(() => {
  delete process.env.JSN_DATA_HOME;
  fs.rmSync(dir, { recursive: true, force: true });
});

function sdkFor({ failTable } = {}) {
  return {
    async list(table) {
      if (table === 'sys_cluster_state') return [];
      if (failTable === table) throw new Error(`permission denied for ${table}`);
      return [];
    },
    async get() { return null; },
    async aggregate(table) {
      if (failTable === table) throw new Error(`permission denied for ${table}`);
      return { groups: [] };
    },
    async aggregateCount(table) {
      if (failTable === table) throw new Error(`permission denied for ${table}`);
      return table === 'incident' ? 7 : 0;
    },
  };
}

describe('performance capture execution seam', () => {
  it('returns all eight collectors and isolates a failed collector', async () => {
    const { capturePerformance } = await import('../src/perf-capture.js');
    const result = await capturePerformance({ sdk: sdkFor({ failTable: 'syslog' }) });

    assert.deepEqual(result.collectors.map(c => c.name), [
      'platform_health', 'transactions', 'error_warning_summary', 'event_queue',
      'ecc_queue', 'flow_executions', 'record_counts', 'scheduled_and_cleanup',
    ]);
    assert.equal(result.status, 'incomplete');
    assert.ok(result.collectors.filter(c => c.status === 'success').length >= 7);
    const failed = result.collectors.find(c => c.name === 'error_warning_summary');
    assert.equal(failed.status, 'permission_denied');
    assert.match(failed.reason, /permission denied/);
    assert.equal(failed.data, null);
  });

  it('reports a collector whose request got no answer as a timeout', async () => {
    const { capturePerformance } = await import('../src/perf-capture.js');
    const { errTimeout } = await import('../src/errors.js');
    const sdk = { ...sdkFor(), async aggregate() { throw errTimeout(60000); } };
    const result = await capturePerformance({ sdk });

    const failed = result.collectors.filter(c => c.status !== 'success');
    assert.deepEqual(failed.map(c => c.status), ['timeout', 'timeout', 'timeout', 'timeout']);
    assert.match(failed[0].reason, /did not answer within 60s/);
  });
});

describe('performance capture storage', () => {
  it('releases the capture lock when persistence setup fails', async () => {
    const { captureRun, getPerfDir } = await import('../src/perf.js');
    const perfDir = getPerfDir();
    fs.mkdirSync(perfDir, { recursive: true });
    fs.mkdirSync(path.join(perfDir, 'perf.db'));

    await assert.rejects(
      captureRun({ sdk: sdkFor(), instance: 'https://dev.example', profile: 'admin' }),
      /directory|database/i,
    );

    fs.rmSync(path.join(perfDir, 'perf.db'), { recursive: true, force: true });
    await assert.doesNotReject(
      captureRun({ sdk: sdkFor(), instance: 'https://dev.example', profile: 'admin' }),
    );
  });

  it('round-trips the capture snapshot and explicit run metadata exactly', async () => {
    const { captureRun, getRun } = await import('../src/perf.js');
    const run = await captureRun({
      sdk: sdkFor(), instance: 'https://dev.example', profile: 'admin', username: 'admin',
      label: 'before', options: { window: '1d', include: ['all'] },
    });

    assert.deepEqual(getRun(run.run_id), run);
    assert.deepEqual({
      label: run.label,
      profile: run.profile,
      instance: run.instance,
      username: run.username,
      command_options: run.command_options,
      start_time: run.start_time,
      finish_time: run.finish_time,
      status: run.status,
      capture_schema_version: run.capture_schema_version,
    }, {
      label: 'before',
      profile: 'admin',
      instance: 'https://dev.example',
      username: 'admin',
      command_options: { window: '1d', include: ['all'] },
      start_time: run.start_time,
      finish_time: run.finish_time,
      status: 'complete',
      capture_schema_version: 1,
    });
    assert.deepEqual(run.collectors.map(({ name, status, reason, start_time, finish_time, data }) => ({ name, status, reason, start_time, finish_time, data })), getRun(run.run_id).collectors);
  });

  it('creates a durable complete run with metadata and independent collectors', async () => {
    const { captureRun, getRun, listRuns } = await import('../src/perf.js');
    const run = await captureRun({ sdk: sdkFor(), instance: 'https://dev.example', profile: 'admin', username: 'admin', label: 'before' });
    assert.match(run.run_id, /^\d{8}T\d{6}Z/);
    assert.equal(run.status, 'complete');
    assert.equal(run.label, 'before');
    assert.equal(run.capture_schema_version, 1);
    assert.equal(run.collectors.length, 8);
    assert.ok(run.collectors.every(c => c.status === 'success'));
    assert.deepEqual(getRun(run.run_id).run_id, run.run_id);
    assert.equal(listRuns()[0].run_id, run.run_id);
  });

  it('keeps partial collector failures without invalidating the run', async () => {
    const { captureRun } = await import('../src/perf.js');
    const run = await captureRun({ sdk: sdkFor({ failTable: 'syslog' }), instance: 'https://dev.example' });
    assert.equal(run.status, 'incomplete');
    const logs = run.collectors.find(c => c.name === 'error_warning_summary');
    assert.equal(logs.status, 'permission_denied');
    assert.match(logs.reason, /permission denied/);
    assert.equal(logs.data, null);
  });

  it('fails fast when the same instance and profile is already captured', async () => {
    const { acquireCaptureLock, captureRun } = await import('../src/perf.js');
    const lock = acquireCaptureLock('admin', 'https://dev.example');
    try {
      await assert.rejects(
        captureRun({ sdk: sdkFor(), instance: 'https://dev.example', profile: 'admin' }),
        error => error.code === 'perf_capture_overlap' && /already running/.test(error.message),
      );
    } finally {
      lock.release();
    }
  });
});

describe('performance formatter', () => {
  it('rounds human values and shortens named metric paths', async () => {
    const { formatComparisonDetailed } = await import('../src/perf.js');
    const output = formatComparisonDetailed({
      status: 'complete', baseline_run_id: 'A', new_run_id: 'B',
      baseline: { profile: 'dev', instance: 'https://a.example' }, new: { profile: 'dev', instance: 'https://b.example' },
      metrics: [
        { metric: 'transactions.transaction_types[type=rest].avg_response_time_ms', availability: 'available', baseline: 71.1538, new: 71.156, delta: 0.0022 },
        { metric: 'platform_health.nodes[sys_id=123456789].stats.semaphores[name=Default].available', availability: 'available', baseline: 16, new: 15, delta: -1 },
        { metric: 'platform_health.nodes[sys_id=123456789].stats.semaphores[name=Default].borrowed', availability: 'available', baseline: 0, new: 1, delta: 1 },
        { metric: 'platform_health.nodes[sys_id=123456789].stats.semaphores[name=Default].maximum_concurrency', availability: 'available', baseline: 16, new: 16, delta: 0 },
        { metric: 'platform_health.nodes[sys_id=123456789].stats.semaphores[name=Default].queue_depth', availability: 'available', baseline: 2, new: 3, delta: 1 },
        { metric: 'platform_health.nodes[sys_id=123456789].stats.semaphores[name=Default].queue_depth_limit', availability: 'available', baseline: 50, new: 50, delta: 0 },
      ],
    });
    assert.match(output, /tx\[rest\]\.avg_ms\s+71\.15\s+71\.16\s+0\.00/);
    assert.match(output, /node\[12345678\]\.sem\[Default\]\s+16 0 16 2 50\s+\|\s+15 1 16 3 50\s+\|\s+-1 1 0 1 0/);
    assert.match(output, /BASELINE \[avail borrow max qd qlim\] \| NEW \[avail borrow max qd qlim\] \| DELTA \[avail borrow max qd qlim\]/);
    assert.equal(output.match(/node\[12345678\]\.sem\[Default\]/g).length, 1);
  });
});

describe('performance comparison', () => {
  it('marks missing metrics unavailable and does not calculate a delta', async () => {
    const { compareRuns } = await import('../src/perf.js');
    const baseline = { run_id: 'A', collectors: [{ name: 'one', data: { metrics: { count: 2, old_metric: 9 } } }] };
    const newer = { run_id: 'B', collectors: [{ name: 'one', data: { metrics: { count: 5, new_metric: 11 } } }] };
    const result = compareRuns(baseline, newer);
    assert.equal(result.status, 'incomplete');
    assert.deepEqual(result.metrics.find(m => m.metric === 'one.count'), { metric: 'one.count', availability: 'available', baseline: 2, new: 5, delta: 3, percent_change: 150 });
    assert.equal(result.metrics.find(m => m.metric === 'one.old_metric').availability, 'missing_from_new');
    assert.equal(result.metrics.find(m => m.metric === 'one.new_metric').availability, 'missing_from_baseline');
    assert.equal(result.metrics.find(m => m.metric === 'one.old_metric').delta, null);
  });
});
