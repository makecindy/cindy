/** Unit OS-response fixtures. These do not establish Linux/macOS device verification. */
import assert from 'node:assert/strict';
import test from 'node:test';
import { parseLinuxStat, parseProcStatus, parsePsCpuTime, parseDarwinPs, readProcessCounters, cpuInterval } from './process-resource-platform.mjs';
import { captureProcessResources } from './process-resource-observation.mjs';
import { summarizeProbe } from './windows-working-set-native.mjs';
const stat = (pid = 10, start = 123, user = 200, sys = 50) => {
  const f = Array(22).fill('0'); f[0] = 'S'; f[11] = String(user); f[12] = String(sys); f[19] = String(start);
  return `${pid} (a ) spaced name) ${f.join(' ')}`;
};
test('Linux stat locates comm closing boundary and uses runtime tick frequency', async () => {
  assert.deepEqual(parseLinuxStat(stat()), { pid: 10, startTicks: '123', cpuTicks: 250 });
  assert.deepEqual(parseProcStatus('VmRSS:\t20 kB\nVmHWM: 30 kB\n'), { workingSetBytes: 20480, peakWorkingSetBytes: 30720 });
  const rows = await readProcessCounters([10], { platform: 'linux', execFile: async () => ({ stdout: '250\n' }),
    readFile: async file => file.endsWith('boot_id') ? '12345678-1234-1234-1234-123456789abc' : file.endsWith('stat') ? stat() : 'VmRSS: 20 kB\nVmHWM: 30 kB\n' });
  assert.equal(rows[0].cpuSeconds, 1); assert.equal(rows[0].privateBytes, null); assert.equal(rows[0].workingSetBytes, 20480);
});
test('Linux denied RSS preserves cumulative CPU; missing tick frequency preserves RSS', async () => {
  const readFile = async file => {
    if (file.endsWith('boot_id')) return '12345678-1234-1234-1234-123456789abc';
    if (file.endsWith('/stat')) return stat();
    throw Object.assign(Error('PRIVATE'), { code: 'EACCES' });
  };
  const [r] = await readProcessCounters([10], { platform: 'linux', readFile, execFile: async () => ({ stdout: '100' }) });
  assert.equal(r.cpuSeconds, 2.5); assert.equal(r.workingSetBytes, null); assert.equal(r.fieldStatus.workingSetBytes.reason, 'permission-denied');
  assert(!JSON.stringify(r).includes('PRIVATE'));
  const [missingTicks] = await readProcessCounters([10], { platform: 'linux', execFile: async () => { throw Error('not installed'); },
    readFile: async file => file.endsWith('boot_id') ? '12345678-1234-1234-1234-123456789abc' : file.endsWith('stat') ? stat() : 'VmRSS: 1 kB\nVmHWM: 2 kB\n' });
  assert.equal(missingTicks.cpuSeconds, null); assert.equal(missingTicks.workingSetBytes, 1024);
});
test('Linux identity changing within a read refuses mixed-generation values', async () => {
  let reads = 0;
  const [r] = await readProcessCounters([10], { platform: 'linux', execFile: async () => ({ stdout: '100' }),
    readFile: async file => file.endsWith('boot_id') ? '12345678-1234-1234-1234-123456789abc' : file.endsWith('stat') ? stat(10, ++reads) : 'VmRSS: 1 kB\n' });
  assert.equal(r.createdAt, null); assert.equal(r.cpuSeconds, null); assert.equal(r.fieldStatus.cpuSeconds.reason, 'identity-changed-during-read');
});
test('macOS cumulative times parse seconds, hours, days and reject impossible counters', () => {
  assert.equal(parsePsCpuTime('02:03.25'), 123.25); assert.equal(parsePsCpuTime('01:02:03.45'), 3723.45);
  assert.equal(parsePsCpuTime('2-03:04:05.5'), 183845.5);
  for (const s of ['bad', '00:60', '-1:02', '2-25:00:00']) assert.equal(parsePsCpuTime(s), null);
  assert.equal(parseDarwinPs(' 10 Tue Nov 24 01:02:03 2026 02:03.25 100', 10).workingSetBytes, 102400);
});
test('macOS fixed locale, identity check, null unsupported memory; never ps %cpu', async () => {
  const calls = [];
  const [r] = await readProcessCounters([10], { platform: 'darwin', execFile: async (program, args, opts) => {
    calls.push({ program, args, opts }); return { stdout: args.at(-1) === 'lstart=' ? 'Tue Nov 24 01:02:03 2026\n' : '10 Tue Nov 24 01:02:03 2026 00:01.25 50\n' };
  } });
  assert.equal(r.cpuSeconds, 1.25); assert.equal(r.workingSetBytes, 51200); assert.equal(r.privateBytes, null); assert.equal(r.peakWorkingSetBytes, null);
  assert.equal(r.identityResolution, 'seconds');
  assert.equal(r.fieldStatus.createdAt.reason, 'second-resolution-pid-reuse-not-excluded');
  assert.equal(cpuInterval(r, { ...r, cpuSeconds: 0 }, 2000, 1000).reason, 'identity-resolution-insufficient');
  assert(calls.every(c => c.opts.env.LC_ALL === 'C' && c.opts.env.TZ === 'UTC' && !c.args.join(' ').includes('%cpu')));
});
test('macOS malformed CPU retains RSS; a changed creation identity rejects a mixed sample', async () => {
  const response = async (_program, args) => ({ stdout: args.at(-1) === 'lstart=' ? 'Tue Nov 24 01:02:03 2026' : '10 Tue Nov 24 01:02:03 2026 bad 50' });
  const [r] = await readProcessCounters([10], { platform: 'darwin', execFile: response });
  assert.equal(r.cpuSeconds, null); assert.equal(r.workingSetBytes, 51200);
  const [changed] = await readProcessCounters([10], { platform: 'darwin', execFile: async (_p, args) => ({
    stdout: args.at(-1) === 'lstart=' ? 'Tue Nov 24 01:02:04 2026' : '10 Tue Nov 24 01:02:03 2026 00:01 50' }) });
  assert.equal(changed.cpuSeconds, null); assert.equal(changed.fieldStatus.createdAt.reason, 'identity-changed-during-read');
});
test('Windows partial getter failure preserves other fields and missing PID', async () => {
  const rows = await readProcessCounters([10, 20], { platform: 'win32', execFile: async () => ({ stdout: JSON.stringify([
    { pid: 10, receipt: 'sampled', createdAt: '2026-11-24T00:00:00Z', cpuSeconds: 1.5, workingSetBytes: 100, privateBytes: null,
      peakWorkingSetBytes: 200, errors: { privateBytes: 'permission-denied-or-query-failed' } },
    { pid: 20, receipt: 'not-running', reason: 'process-exited-or-unavailable' },
  ]) }) });
  assert.equal(rows[0].cpuSeconds, 1.5); assert.equal(rows[0].privateBytes, null); assert.equal(rows[1].receipt, 'not-running');
  assert.equal(rows[0].fieldStatus.privateBytes.reason, 'permission-denied-or-query-failed');
});
test('query failures, bad JSON, absent process and unsupported OS return nullable receipts', async () => {
  for (const error of [Object.assign(Error(), { code: 'EACCES' }), Object.assign(Error(), { code: 'ESRCH' }), Object.assign(Error(), { code: 'ETIMEDOUT' })]) {
    const [r] = await readProcessCounters([10], { platform: 'win32', execFile: async () => { throw error; } });
    assert.equal(r.cpuSeconds, null); assert.equal(r.workingSetBytes, null); assert(r.fieldStatus.cpuSeconds.reason);
  }
  const [bad] = await readProcessCounters([10], { platform: 'win32', execFile: async () => ({ stdout: 'not json' }) }); assert.equal(bad.cpuSeconds, null);
  const [unsupported] = await readProcessCounters([10], { platform: 'freebsd' }); assert.equal(unsupported.fieldStatus.cpuSeconds.reason, 'unsupported-platform');
});
test('CPU interval uses same incarnation and one-core percent, not host core count', () => {
  const prev = { pid: 1, createdAt: 'same', cpuSeconds: 1 }, next = { ...prev, cpuSeconds: 4 };
  assert.equal(cpuInterval(next, prev, 2000, 1000).cpuPercentOneCore, 300);
  for (const row of [{ ...next, createdAt: 'other' }, { ...next, cpuSeconds: null }, { ...next, cpuSeconds: 0 }])
    assert.equal(cpuInterval(row, prev, 2000, 1000).cpuPercentOneCore, null);
  assert.equal(cpuInterval(next, prev, 1000, 1000).cpuPercentOneCore, null);
  assert.equal(cpuInterval(next, undefined, 2000, undefined).reason, 'no-baseline');
});
test('capture survives one denied process, retains healthy process and does not expose another PID heap', async () => {
  const sample = await captureProcessResources([{ pid: 10, role: 'native-engine-child' }, { pid: 20, role: 'driver-node-host' }], 'fixture', {
    platform: 'win32', previous: new Map(), execFile: async () => ({ stdout: JSON.stringify([
      { pid: 10, receipt: 'sampled', createdAt: 'identity', cpuSeconds: 1, workingSetBytes: 100, peakWorkingSetBytes: 100, privateBytes: 100 },
      { pid: 20, receipt: 'unavailable', reason: 'permission-denied' },
    ]) }),
  });
  assert.equal(sample.processes.length, 2); assert.equal(sample.processes[0].cpuSeconds, 1);
  assert.equal(sample.processes[1].cpuSeconds, null); assert.equal(sample.processes[1].heap.usedBytes, null);
});

// Unit: new research API summary must expose skipped slots and identity/field
// failures. Existing OS parser tests do not cover native helper scheduling rows.
const probeRow = (slot, birth = 'birth', ws = 1024) => ({ slot, status: 'sampled', createdAt: birth,
  startedMs: slot * 2, endedMs: slot * 2 + 0.01, nativeReadWallMs: 0.01,
  schedulingLatenessMs: 0, workingSetBytes: ws, cpuSeconds: 1 });
const probeResult = rows => ({ requestedSlots: 4, attemptedSlots: rows.length, skippedSlots: 4 - rows.length,
  sampled: rows.length, failed: 0, rows });
test('native probe keeps missed slots in denominator and rejects duplicate/out-of-range slots', () => {
  const good = summarizeProbe(probeResult([probeRow(0), probeRow(2)]));
  assert.deepEqual(good.issues, []); assert.equal(good.skippedSlots, 2); assert.equal(good.rawRowsRetained, 2);
  for (const rows of [[probeRow(0), probeRow(0)], [probeRow(0), probeRow(4)]])
    assert(summarizeProbe(probeResult(rows)).issues.includes('slot-denominator-mismatch'));
});
test('native probe rejects changed birth and reversed read bounds', () => {
  assert(summarizeProbe(probeResult([probeRow(0), probeRow(1, 'different')])).issues.includes('birth-continuity-invalid'));
  const row = probeRow(0); row.endedMs = -1;
  assert(summarizeProbe(probeResult([row])).issues.includes('read-bounds-invalid'));
});
test('native memory failure preserves row/CPU and makes working-set coverage explicit', () => {
  const row = { ...probeRow(0, 'birth', null), memoryReason: 'permission-denied' };
  const result = probeResult([row]); const summary = summarizeProbe(result);
  assert(summary.issues.includes('working-set-field-unavailable'));
  assert.equal(summary.rawRowsRetained, 1); assert.equal(result.rows[0].cpuSeconds, 1);
  assert.equal(result.rows[0].memoryReason, 'permission-denied'); assert.equal(summary.nativeHeap, null);
});
