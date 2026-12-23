import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  online: true,
  pending: 1,
  claimAll: vi.fn(),
  runUpload: vi.fn(),
}));

vi.mock('electron', () => ({
  app: { getPath: () => '/tmp/cindy-test-user-data', getVersion: () => '0.1.0', getLocale: () => 'en' },
  BrowserWindow: { getAllWindows: () => [] },
  ipcMain: { handle: vi.fn() },
  net: { isOnline: () => mocks.online },
}));
vi.mock('../../authManager', () => ({ getAuthState: () => ({}), getDeviceId: () => 'test-device' }));
vi.mock('../../analytics-settings-store', () => ({
  isAnalyticsConsentRecordReadable: vi.fn(() => true),
  readAnalyticsConsentFromDisk: vi.fn(async () => true),
  readAnalyticsSettings: vi.fn(() => ({ privacyConsentAccepted: true })),
  refreshAnalyticsSettingsFromDisk: vi.fn(),
}));
vi.mock('../../lifecycle', () => ({ isFatalShutdownReason: vi.fn(), onFatalShutdown: vi.fn(), onQuit: vi.fn() }));
vi.mock('../../logger', () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
  getLogDir: () => 'mock-logs',
}));
vi.mock('../../startup-diagnostics', () => ({ getPreviousRunReports: vi.fn(() => []) }));
vi.mock('../../maker-host/outbound-fetch.desktop', () => ({ outboundFetch: vi.fn() }));
vi.mock('../../security/trustedAppRenderer.js', () => ({ assertTrustedAppRendererEvent: vi.fn() }));
vi.mock('../../appSessionState', () => ({ activeOwnerScopeKey: vi.fn() }));
vi.mock('../../performance-trace/upload', () => ({ submitPerformanceReport: vi.fn() }));
vi.mock('../collectRuntime', () => ({ collectLogsFromDisk: vi.fn() }));
vi.mock('../logSink', () => ({ sendLogs: vi.fn() }));
vi.mock('../logUploadTarget', () => ({ resolveLogUploadTarget: vi.fn(() => ({})) }));
vi.mock('../uploadRunner', () => ({ runUpload: mocks.runUpload }));
vi.mock('../structuredDiagnosticsRuntime', () => ({
  getDesktopStructuredDiagnostics: vi.fn(() => null),
  initDesktopStructuredDiagnostics: vi.fn(),
  noteStructuredDiagnosticsAuthSettled: vi.fn(),
}));
vi.mock('../pendingMarkers', () => ({
  PendingMarkerStore: class {
    claimAll() {
      return mocks.claimAll();
    }
    countPending() {
      return mocks.pending;
    }
    clearAll() {
      return 0;
    }
    write() {
      return null;
    }
  },
}));

import {
  CRASH_BACKFILL_MAX_RETRIES,
  CRASH_BACKFILL_RETRY_DELAYS_MS,
  __testing,
  crashBackfillRetryDelayMs,
  notifyCrashBackfillNetworkOnline,
} from '../index';

const CLAIMED = [
  {
    marker: { v: 1, token: 't1', kind: 'crash', crashAtMs: 1_790_000_000_000, appVersion: '0.1.0', pid: 1, createdAt: '' },
    claimPath: '/tmp/a.claim',
    originalPath: '/tmp/a.json',
  },
];

beforeEach(() => {
  vi.useFakeTimers();
  __testing.resetForTests();
  mocks.online = true;
  mocks.pending = 1;
  mocks.claimAll.mockReset().mockReturnValue(CLAIMED);
  mocks.runUpload.mockReset().mockResolvedValue({ kind: 'uploaded', uploadCode: 'X', records: 1, batches: 1 });
});

afterEach(() => {
  __testing.resetForTests();
  vi.useRealTimers();
});

describe('crash backfill retry', () => {
  it('walks the 15s / 60s / 300s backoff ladder', () => {
    expect(CRASH_BACKFILL_RETRY_DELAYS_MS).toEqual([15_000, 60_000, 300_000]);
    expect([0, 1, 2, 3, 9].map(crashBackfillRetryDelayMs)).toEqual([15_000, 60_000, 300_000, 300_000, 300_000]);
  });

  it('waits for the network without claiming markers or burning retries', async () => {
    mocks.online = false;
    expect(await __testing.attemptCrashBackfill('startup')).toBe('offline');
    expect(mocks.claimAll).not.toHaveBeenCalled();
    expect(__testing.crashBackfillState()).toEqual({ retries: 0, awaitingRetry: true, timerArmed: true });

    mocks.online = true;
    notifyCrashBackfillNetworkOnline();
    await vi.waitFor(() => expect(mocks.runUpload).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(__testing.crashBackfillState()).toEqual({ retries: 0, awaitingRetry: false, timerArmed: false }));
  });

  it('retries failed uploads with backoff while markers remain', async () => {
    mocks.runUpload.mockResolvedValue({ kind: 'failed', status: 0 });
    expect(await __testing.attemptCrashBackfill('startup')).toBe('failed');
    expect(__testing.crashBackfillState()).toMatchObject({ retries: 1, awaitingRetry: true, timerArmed: true });

    await vi.advanceTimersByTimeAsync(14_999);
    expect(mocks.runUpload).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(mocks.runUpload).toHaveBeenCalledTimes(2);
    expect(__testing.crashBackfillState().retries).toBe(2);

    mocks.runUpload.mockResolvedValue({ kind: 'uploaded', uploadCode: 'X', records: 1, batches: 1 });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(mocks.runUpload).toHaveBeenCalledTimes(3);
    expect(__testing.crashBackfillState()).toEqual({ retries: 0, awaitingRetry: false, timerArmed: false });
  });

  it('does not retry once no pending markers remain', async () => {
    mocks.runUpload.mockResolvedValue({ kind: 'failed', status: 500 });
    mocks.pending = 0;
    await __testing.attemptCrashBackfill('startup');
    expect(__testing.crashBackfillState()).toMatchObject({ awaitingRetry: false, timerArmed: false });
  });

  it('does not retry outcomes that are final', async () => {
    mocks.runUpload.mockResolvedValue({ kind: 'skipped-no-consent' });
    await __testing.attemptCrashBackfill('startup');
    expect(__testing.crashBackfillState()).toMatchObject({ awaitingRetry: false, timerArmed: false });
  });

  it('gives up after the retry budget but keeps markers for the next launch', async () => {
    mocks.runUpload.mockResolvedValue({ kind: 'failed', status: 503 });
    await __testing.attemptCrashBackfill('startup');
    for (let index = 0; index < CRASH_BACKFILL_MAX_RETRIES; index += 1) {
      await vi.advanceTimersByTimeAsync(300_000);
    }
    expect(mocks.runUpload).toHaveBeenCalledTimes(CRASH_BACKFILL_MAX_RETRIES + 1);
    expect(__testing.crashBackfillState()).toMatchObject({ awaitingRetry: false, timerArmed: false });
    notifyCrashBackfillNetworkOnline();
    expect(mocks.runUpload).toHaveBeenCalledTimes(CRASH_BACKFILL_MAX_RETRIES + 1);
  });

  it('ignores overlapping attempts', async () => {
    let release: (value: unknown) => void = () => undefined;
    mocks.runUpload.mockReturnValueOnce(new Promise((resolve) => {
      release = resolve;
    }));
    const first = __testing.attemptCrashBackfill('startup');
    expect(await __testing.attemptCrashBackfill('online')).toBe('none');
    release({ kind: 'uploaded', uploadCode: 'X', records: 1, batches: 1 });
    expect(await first).toBe('uploaded');
    expect(mocks.runUpload).toHaveBeenCalledTimes(1);
  });

  it('waits out upload throttling without burning retries', async () => {
    mocks.runUpload.mockResolvedValue({ kind: 'skipped-throttled' });
    for (let index = 0; index < CRASH_BACKFILL_MAX_RETRIES + 2; index += 1) {
      await __testing.attemptCrashBackfill('online');
    }
    expect(__testing.crashBackfillState()).toEqual({ retries: 0, awaitingRetry: true, timerArmed: true });
    mocks.runUpload.mockResolvedValue({ kind: 'uploaded', uploadCode: 'X', records: 1, batches: 1 });
    await vi.advanceTimersByTimeAsync(CRASH_BACKFILL_RETRY_DELAYS_MS[CRASH_BACKFILL_RETRY_DELAYS_MS.length - 1]);
    expect(__testing.crashBackfillState()).toEqual({ retries: 0, awaitingRetry: false, timerArmed: false });
  });

  it('does not re-arm a retry when an in-flight attempt finishes after quit', async () => {
    let release: (value: unknown) => void = () => undefined;
    mocks.runUpload.mockReturnValueOnce(new Promise((resolve) => {
      release = resolve;
    }));
    const attempt = __testing.attemptCrashBackfill('startup');
    __testing.shutdownLogUpload();
    release({ kind: 'failed', status: 503 });
    expect(await attempt).toBe('failed');
    expect(__testing.crashBackfillState()).toEqual({ retries: 0, awaitingRetry: false, timerArmed: false });
    await vi.advanceTimersByTimeAsync(300_000);
    expect(mocks.runUpload).toHaveBeenCalledTimes(1);
  });

  it('clears a pending retry on reset', async () => {
    mocks.runUpload.mockResolvedValue({ kind: 'failed', status: 0 });
    await __testing.attemptCrashBackfill('startup');
    __testing.resetForTests();
    await vi.advanceTimersByTimeAsync(300_000);
    expect(mocks.runUpload).toHaveBeenCalledTimes(1);
  });
});
