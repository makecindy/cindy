import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { PreviousRunReport } from '../startup-diagnostics';
const mocks = vi.hoisted(() => ({ handle: vi.fn(), trust: vi.fn(), getPath: vi.fn(() => '/tmp/cindy-test-user-data') }));
vi.mock('electron', () => ({ app: { getPath: mocks.getPath }, ipcMain: { handle: mocks.handle } }));
vi.mock('../startup-diagnostics', () => ({ getPreviousRunReports: () => [] }));
vi.mock('../log-upload/collectRuntime', () => ({ collectLogsFromDisk: vi.fn() }));
vi.mock('../security/trustedAppRenderer', () => ({ assertTrustedAppRendererEvent: mocks.trust }));
import { createCrashDiagnosisService, initCrashDiagnosisService } from '../crash-diagnosis';
import { requestStartupInterruptedResumeMarker } from '../maker-host/startupInterruptedResume';

const at = '2026-11-07T01:00:00.000Z';
function report(kind: PreviousRunReport['kind'], reason?: string): PreviousRunReport {
  return { kind, file: '/private/run-10.json', marker: {
    pid: 10, version: '1.2.3', startedAt: at, heartbeatAt: at,
    heartbeatIntervalMs: 30000, state: 'running', shutdownReason: reason,
  } };
}

describe('restart diagnosis', () => {
  it('groups unexpected exits, excludes expected exits and live instances, and only collects on prepare', async () => {
    const collect = vi.fn().mockResolvedValue({ records: [
      { ts: at, level: 'error', src: 'main', scope: 'process', msg: 'crashed' },
      { ts: '2026-11-06T01:00:00.000Z', msg: 'unrelated' },
      { ts: '2026-11-07T01:00:02.000Z', msg: 'new startup, not crash evidence' },
    ] });
    const service = createCrashDiagnosisService({ collect, currentRunStartedAt: Date.parse(at) + 1000, reports: () => [
      report('clean'), report('still-running'), report('crash-exit', 'signal:SIGTERM'),
      report('shutdown-incomplete', 'update-relaunch'), report('shutdown-incomplete', 'session-end'), report('ended-asleep'), report('abnormal'),
      report('crash-exit', 'uncaughtException'), report('shutdown-incomplete', 'render-process-gone:crashed'),
    ] });
    expect(service.summary()?.count).toBe(3);
    expect(service.summary()?.details).not.toContain('/private');
    expect(collect).not.toHaveBeenCalled();
    const evidence = await service.prepare();
    expect(evidence?.logs).toContain('crashed');
    expect(evidence?.logs).not.toContain('unrelated');
    expect(evidence?.logs).not.toContain('new startup');
    expect(collect).toHaveBeenCalledWith({ reason: 'manual', anchors: expect.any(Array) });
    expect(await service.prepare()).toEqual(evidence);
    expect(collect).toHaveBeenCalledTimes(1);
    service.dismiss();
    expect(service.summary()).toBeNull();
  });

  it('selects the closest 100 records before ordering the excerpt by time', async () => {
    const anchor = Date.parse(at);
    const records = Array.from({ length: 101 }, (_, index) => ({
      ts: new Date(anchor - index * 1000).toISOString(), msg: String(index),
    }));
    const service = createCrashDiagnosisService({
      collect: vi.fn().mockResolvedValue({ records }), currentRunStartedAt: anchor + 1, reports: () => [report('abnormal')],
    });

    const evidence = await service.prepare();
    expect(evidence?.logs).toBe(records.slice(0, 100).reverse().map(record => JSON.stringify(record)).join('\n'));
  });

  it('keeps proximity priority under the character limit and preserves ties across the anchor', async () => {
    const anchor = Date.parse(at);
    const earlier = { ts: new Date(anchor - 2000).toISOString(), msg: 'before' };
    const first = { ts: new Date(anchor + 1000).toISOString(), msg: 'first' };
    const second = { ...first, msg: 'second' };
    const large = { ts: new Date(anchor - 3000).toISOString(), msg: 'x'.repeat(15_900) };
    const service = createCrashDiagnosisService({
      collect: vi.fn().mockResolvedValue({ records: [large, first, earlier, second] }),
      currentRunStartedAt: anchor + 5000, reports: () => [report('abnormal')],
    });

    const evidence = await service.prepare();
    expect(evidence?.logs).toBe([earlier, first, second].map(record => JSON.stringify(record)).join('\n'));
  });

  it('classifies a previous run whose main renderer was killed externally', () => {
    const killed = createCrashDiagnosisService({ collect: vi.fn(), currentRunStartedAt: Date.parse(at) + 1000, reports: () => [
      report('crash-exit', 'render-process-gone:killed'),
    ] });
    expect(killed.summary()).toMatchObject({ count: 1, cause: 'window-process-killed' });

    const abnormal = createCrashDiagnosisService({ collect: vi.fn(), currentRunStartedAt: Date.parse(at) + 1000, reports: () => [
      report('abnormal'),
    ] });
    expect(abnormal.summary()).toMatchObject({ count: 1 });
    expect(abnormal.summary()?.cause).toBeUndefined();

    const uncaught = createCrashDiagnosisService({ collect: vi.fn(), currentRunStartedAt: Date.parse(at) + 1000, reports: () => [
      report('crash-exit', 'uncaughtException'),
    ] });
    expect(uncaught.summary()).toMatchObject({ count: 1 });
    expect(uncaught.summary()?.cause).toBeUndefined();
  });

  it('classifies a previous run that exited because the main renderer crashed', () => {
    const incomplete = createCrashDiagnosisService({ collect: vi.fn(), currentRunStartedAt: Date.parse(at) + 1000, reports: () => [
      report('shutdown-incomplete', 'render-process-gone:crashed'),
    ] });
    expect(incomplete.summary()).toMatchObject({ count: 1, cause: 'renderer-crashed' });

    const crashExit = createCrashDiagnosisService({ collect: vi.fn(), currentRunStartedAt: Date.parse(at) + 1000, reports: () => [
      report('crash-exit', 'render-process-gone:crashed'),
    ] });
    expect(crashExit.summary()).toMatchObject({ count: 1, cause: 'renderer-crashed' });

    const launchFailed = createCrashDiagnosisService({ collect: vi.fn(), currentRunStartedAt: Date.parse(at) + 1000, reports: () => [
      report('shutdown-incomplete', 'render-process-gone:launch-failed'),
    ] });
    expect(launchFailed.summary()).toMatchObject({ count: 1 });
    expect(launchFailed.summary()?.cause).toBeUndefined();
  });

  it('classifies a previous run that exited because a renderer ran out of memory', () => {
    const incomplete = createCrashDiagnosisService({ collect: vi.fn(), currentRunStartedAt: Date.parse(at) + 1000, reports: () => [
      report('shutdown-incomplete', 'render-process-gone:oom'),
    ] });
    expect(incomplete.summary()).toMatchObject({ count: 1, cause: 'renderer-oom' });

    const crashExit = createCrashDiagnosisService({ collect: vi.fn(), currentRunStartedAt: Date.parse(at) + 1000, reports: () => [
      report('crash-exit', 'render-process-gone:oom'),
    ] });
    expect(crashExit.summary()).toMatchObject({ count: 1, cause: 'renderer-oom' });

    const unknown = createCrashDiagnosisService({ collect: vi.fn(), currentRunStartedAt: Date.parse(at) + 1000, reports: () => [
      report('crash-exit', 'render-process-gone:integrity-failure'),
    ] });
    expect(unknown.summary()).toMatchObject({ count: 1 });
    expect(unknown.summary()?.cause).toBeUndefined();
  });

  it('keeps diagnosis usable without logs, and never reads arbitrary recent logs for a corrupt marker', async () => {
    const collect = vi.fn().mockRejectedValue(new Error('unreadable'));
    const service = createCrashDiagnosisService({ collect, currentRunStartedAt: Date.parse(at) + 1000, reports: () => [report('abnormal')] });
    expect(await service.prepare()).toMatchObject({ count: 1, logs: '', logsUnavailable: true });
    collect.mockClear();
    const corrupt = createCrashDiagnosisService({ collect, currentRunStartedAt: Date.parse(at) + 1000, reports: () => [{ kind: 'corrupt', file: '/private' }] });
    expect(await corrupt.prepare()).toMatchObject({ count: 1, logsUnavailable: true });
    expect(collect).not.toHaveBeenCalled();
    corrupt.dismiss();
    expect(corrupt.summary()).toBeNull();
  });

  it('leaves the update marker to the Host when attached and hands it to the window once otherwise', () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'cindy-update-marker-'));
    mocks.getPath.mockReturnValue(root);
    try {
      requestStartupInterruptedResumeMarker(root);
      const consume = (hostClientMode: boolean) => {
        mocks.handle.mockClear();
        initCrashDiagnosisService(hostClientMode);
        return mocks.handle.mock.calls.find(([channel]) => channel === 'startup:consume-resume-interrupted-tasks')![1]({});
      };
      expect(consume(true)).toBe(false);
      expect(existsSync(path.join(root, 'resume-interrupted-tasks-on-startup.json'))).toBe(true);
      expect(consume(false)).toBe(true);
      expect(consume(false)).toBe(false);
    } finally {
      mocks.getPath.mockReturnValue('/tmp/cindy-test-user-data');
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('all local IPC handlers reject an untrusted sender before reading or dismissing', () => {
    mocks.handle.mockClear();
    initCrashDiagnosisService();
    const denied = new Error('untrusted');
    mocks.trust.mockImplementation(() => { throw denied; });
    expect(mocks.handle.mock.calls).toHaveLength(4);
    for (const [, handler] of mocks.handle.mock.calls) {
      expect(() => handler({})).toThrow(denied);
    }
  });
});
