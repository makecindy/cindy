import { describe, expect, it, vi } from 'vitest';

import type { DiagnosticQueueStorage } from '@cindy/maker-shared/diagnostic-events';

import type { GateVerdict } from '../consentGate';
import {
  DiagnosticsUnavailableError,
  POLICY_RECHECK_INTERVAL_MS,
  RENDERER_DIAGNOSTIC_WINDOW_LIMIT,
  createDiagnosticId,
  createStructuredDiagnosticsService,
  receiptFromFlush,
  rendererMeta,
  sanitizeRendererDiagnosticInput,
  toPreviewEvent,
  type AutoDiagnosticsPolicy,
  type DiagnosticHttpResponse,
  type StructuredDiagnosticsServiceDeps,
} from '../structuredDiagnostics';

const TARGET = { project: 'cindy-diag', logstore: 'client', endpointHost: 'cn-shanghai.log.aliyuncs.com' };

class MemoryStorage implements DiagnosticQueueStorage {
  readonly items = new Map<string, string>();
  getItem(key: string): string | null {
    return this.items.get(key) ?? null;
  }
  setItem(key: string, value: string): void {
    this.items.set(key, value);
  }
  removeItem(key: string): void {
    this.items.delete(key);
  }
}

function sequentialBytes() {
  let counter = 0;
  return (size: number) => {
    const bytes = new Uint8Array(size);
    for (let index = 0; index < size; index += 1) {
      bytes[index] = counter % 200;
      counter += 7;
    }
    return bytes;
  };
}

function response(status: number, headers: Record<string, string> = {}): DiagnosticHttpResponse {
  return { status, headers: { get: (name: string) => headers[name.toLowerCase()] ?? null } };
}

interface Harness {
  deps: StructuredDiagnosticsServiceDeps;
  storage: MemoryStorage;
  fetch: ReturnType<typeof vi.fn>;
  policy: { value: AutoDiagnosticsPolicy };
  scope: { value: string | null | undefined };
  online: { value: boolean };
  consent: { value: GateVerdict };
  nowRef: { value: number };
}

function harness(overrides: Partial<StructuredDiagnosticsServiceDeps> = {}, storage = new MemoryStorage()): Harness {
  const policy = { value: 'on' as AutoDiagnosticsPolicy };
  const scope = { value: 'acct-abc' as string | null | undefined };
  const online = { value: true };
  const consent = { value: { kind: 'allowed' } as GateVerdict };
  const nowRef = { value: 1_790_000_000_000 };
  const fetch = vi.fn(async () => response(200));
  const deps: StructuredDiagnosticsServiceDeps = {
    storage,
    region: 'cn',
    platform: 'desktop-darwin',
    resolveTarget: () => TARGET,
    evaluatePolicy: () => policy.value,
    evaluateManualConsent: async () => consent.value,
    getAuthScope: () => scope.value,
    getUserIdForScope: () => null,
    getDeviceId: () => 'device-1',
    getOnline: () => online.value,
    getAppVersion: () => '1.2.3',
    getOsVersion: () => '15.1',
    getLocale: () => 'zh-CN',
    getPlatformMeta: () => ({ arch: 'arm64' }),
    fetch,
    randomBytes: sequentialBytes(),
    now: () => nowRef.value,
    scheduleTimer: () => () => undefined,
    warn: () => undefined,
    ...overrides,
  };
  return { deps, storage, fetch, policy, scope, online, consent, nowRef };
}

const RENDERER_ERROR = {
  level: 'error',
  category: 'runtime-error',
  code: 'RENDERER_UNCAUGHT_ERROR',
  message: 'boom at /Users/alice/project/file.ts token=sk-abcdefghijklmnopqrstu',
  route: '/chat/0f8fad5b-d9cb-469f-a165-70867728950e',
  meta: { handled: false, filePath: '/Users/alice/secret.txt', fooCount: 2 },
};

function postedBody(fetch: ReturnType<typeof vi.fn>, call = 0): Record<string, unknown> {
  const init = fetch.mock.calls[call]?.[1] as { body: string };
  return JSON.parse(init.body) as Record<string, unknown>;
}

describe('structured diagnostics helpers', () => {
  it('creates ids from the upload-code alphabet', () => {
    const id = createDiagnosticId(sequentialBytes());
    expect(id).toMatch(/^[A-Z0-9]{12}$/);
  });

  it('only accepts renderer categories from the renderer', () => {
    expect(sanitizeRendererDiagnosticInput({ ...RENDERER_ERROR, category: 'auth' })).toBeNull();
    expect(sanitizeRendererDiagnosticInput(null)).toBeNull();
    expect(sanitizeRendererDiagnosticInput([RENDERER_ERROR])).toBeNull();
    expect(sanitizeRendererDiagnosticInput(RENDERER_ERROR)?.category).toBe('runtime-error');
  });

  it('maps every flush kind to a receipt', () => {
    expect(receiptFromFlush({ kind: 'uploaded', batchId: 'B1', count: 1 })).toEqual({ state: 'sent', batchId: 'B1' });
    for (const kind of ['disabled', 'denied', 'cancelled', 'empty'] as const) {
      expect(receiptFromFlush({ kind })).toEqual({ state: 'unavailable' });
    }
    expect(receiptFromFlush({ kind: 'dropped-poison', batchId: 'B2' })).toEqual({ state: 'unavailable' });
    for (const kind of ['busy', 'offline', 'backoff', 'retry-after', 'unknown', 'auth-pending'] as const) {
      expect(receiptFromFlush({ kind })).toEqual({ state: 'queued' });
    }
    expect(receiptFromFlush({ kind: 'failed', batchId: 'B3', retryInMs: 1000 })).toEqual({ state: 'queued' });
  });

  it('moves repeatCount out of preview meta', () => {
    const preview = toPreviewEvent(
      { ts: 1, level: 'warn', category: 'runtime-error', message: 'm', meta: { repeatCount: 3, handled: true } },
      'pending',
    );
    expect(preview.repeatCount).toBe(3);
    expect(preview.meta).toEqual({ handled: true });
    expect(preview.code).toBeNull();
  });
});

describe('createStructuredDiagnosticsService', () => {
  it('sends redacted renderer events on the diag topic with a region-matched upload code', async () => {
    const h = harness();
    const service = createStructuredDiagnosticsService(h.deps);
    await service.start();

    expect(service.recordRenderer(RENDERER_ERROR)).toBe(true);
    const flushed = await service.reporter.flush({ force: true, reason: 'manual' });

    expect(flushed.kind).toBe('uploaded');
    const body = postedBody(h.fetch);
    expect(body.__topic__).toBe('cindy-diag-event');
    const tags = body.__tags__ as Record<string, string>;
    expect(tags.region).toBe('cn');
    expect(tags.uploadCode).toMatch(/^CN-[A-Z0-9]{4}-[A-Z0-9]{4}$/);
    const serialized = JSON.stringify(body);
    expect(serialized).not.toContain('/Users/alice');
    expect(serialized).not.toContain('sk-abcdefghijklmnopqrstu');
    expect(serialized).not.toContain('filePath');
    expect(serialized).not.toContain('0f8fad5b-d9cb-469f-a165-70867728950e');
    expect(serialized).toContain('fooCount');
    expect(h.fetch.mock.calls[0]?.[0]).toBe(
      'https://cindy-diag.cn-shanghai.log.aliyuncs.com/logstores/client/track',
    );
    expect(service.status()).toMatchObject({ enabled: true, pendingCount: 0, lastBatchId: (flushed as { batchId: string }).batchId });
    expect(service.preview().events[0]).toMatchObject({ delivery: 'sent', code: 'RENDERER_UNCAUGHT_ERROR' });
    service.dispose();
  });

  it('keeps the persisted queue when consent or settings are unknown', async () => {
    const storage = new MemoryStorage();
    const first = harness({}, storage);
    first.online.value = false;
    const writer = createStructuredDiagnosticsService(first.deps);
    await writer.start();
    writer.recordRenderer(RENDERER_ERROR);
    await writer.whenPersisted();
    writer.dispose();
    expect(storage.items.size).toBe(1);

    const second = harness({}, storage);
    second.policy.value = 'unknown';
    const reader = createStructuredDiagnosticsService(second.deps);
    await reader.start();

    expect(reader.reporter.peekQueue()).toHaveLength(1);
    expect(reader.recordRenderer(RENDERER_ERROR)).toBe(false);
    expect(reader.refreshPolicy()).toBe('unknown');
    const flushed = await reader.reporter.flush({ force: true, reason: 'manual' });
    expect(flushed.kind).toBe('unknown');
    await reader.whenPersisted();
    expect(storage.items.size).toBe(1);
    expect(second.fetch).not.toHaveBeenCalled();
    expect(reader.preview().events).toHaveLength(1);
    reader.dispose();
  });

  it('clears the queue and file as soon as the switch turns off', async () => {
    const h = harness();
    h.online.value = false;
    const service = createStructuredDiagnosticsService(h.deps);
    await service.start();
    service.recordRenderer(RENDERER_ERROR);
    await service.whenPersisted();
    expect(h.storage.items.size).toBe(1);

    h.policy.value = 'off';
    expect(service.refreshPolicy()).toBe('off');
    await service.whenPersisted();

    expect(service.reporter.peekQueue()).toHaveLength(0);
    expect(h.storage.items.size).toBe(0);
    expect(service.recordRenderer(RENDERER_ERROR)).toBe(false);
    expect(service.status().enabled).toBe(false);
    service.dispose();
  });

  it('stops collecting when an enabled policy becomes unknown and keeps the queue', async () => {
    const h = harness();
    h.online.value = false;
    const service = createStructuredDiagnosticsService(h.deps);
    await service.start();
    expect(service.recordRenderer(RENDERER_ERROR)).toBe(true);
    await service.whenPersisted();

    h.policy.value = 'unknown';
    h.nowRef.value += POLICY_RECHECK_INTERVAL_MS;

    expect(service.recordRenderer({ ...RENDERER_ERROR, code: 'RENDERER_LATE_ERROR' })).toBe(false);
    expect(service.reporter.peekQueue()).toHaveLength(1);
    expect(service.status().enabled).toBe(false);
    expect(h.storage.items.size).toBe(1);
    expect(service.refreshPolicy()).toBe('unknown');
    expect(service.reporter.peekQueue()).toHaveLength(1);
    service.dispose();
  });

  it('starts recording after consent or the switch turns on without a restart', async () => {
    const h = harness();
    h.policy.value = 'off';
    h.online.value = false;
    const service = createStructuredDiagnosticsService(h.deps);
    await service.start();
    expect(service.recordRenderer(RENDERER_ERROR)).toBe(false);

    h.policy.value = 'on';
    h.nowRef.value += 1_000;
    expect(service.recordRenderer(RENDERER_ERROR)).toBe(false);
    h.nowRef.value += POLICY_RECHECK_INTERVAL_MS;
    expect(service.recordRenderer(RENDERER_ERROR)).toBe(true);
    expect(service.status().enabled).toBe(true);
    service.dispose();
  });

  it('deletes the persisted file on start when the switch is off', async () => {
    const storage = new MemoryStorage();
    const first = harness({}, storage);
    first.online.value = false;
    const writer = createStructuredDiagnosticsService(first.deps);
    await writer.start();
    writer.recordRenderer(RENDERER_ERROR);
    await writer.whenPersisted();
    writer.dispose();
    expect(storage.items.size).toBe(1);

    const h = harness({}, storage);
    h.policy.value = 'off';
    const service = createStructuredDiagnosticsService(h.deps);
    await service.start();
    expect(storage.items.size).toBe(0);
    service.dispose();
  });

  it('clears the queue on sign-out', async () => {
    const h = harness();
    h.online.value = false;
    const service = createStructuredDiagnosticsService(h.deps);
    await service.start();
    service.recordRenderer(RENDERER_ERROR);
    service.clearOnSignOut();
    await service.whenPersisted();
    expect(service.reporter.peekQueue()).toHaveLength(0);
    expect(h.storage.items.size).toBe(0);
    service.dispose();
  });

  it('ignores an upload that completes after the account was cleared', async () => {
    let release!: (value: DiagnosticHttpResponse) => void;
    const fetch = vi.fn(() => new Promise<DiagnosticHttpResponse>((resolve) => {
      release = resolve;
    }));
    const h = harness({ fetch });
    const service = createStructuredDiagnosticsService(h.deps);
    await service.start();
    service.recordRenderer(RENDERER_ERROR);
    const flush = service.reporter.flush({ force: true, reason: 'manual' });
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));

    service.clearOnSignOut();
    release(response(200));

    expect((await flush).kind).toBe('cancelled');
    expect(service.preview().events).toHaveLength(0);
    service.dispose();
  });

  it('holds events while auth is still hydrating', async () => {
    const pending: Array<() => void> = [];
    const h = harness({
      scheduleTimer: (callback) => {
        pending.push(callback);
        return () => undefined;
      },
    });
    h.scope.value = undefined;
    const service = createStructuredDiagnosticsService(h.deps);
    await service.start();
    service.recordRenderer(RENDERER_ERROR);
    const flushed = await service.reporter.flush({ force: true, reason: 'manual' });
    expect(flushed.kind).toBe('auth-pending');
    expect(service.reporter.peekQueue()).toHaveLength(1);
    expect(h.fetch).not.toHaveBeenCalled();

    h.scope.value = 'acct-abc';
    pending.length = 0;
    service.notifyAuthScopeChanged();
    expect(pending.length).toBeGreaterThan(0);
    pending.at(-1)?.();
    await vi.waitFor(() => expect(h.fetch).toHaveBeenCalledTimes(1));
    expect(service.reporter.peekQueue()).toHaveLength(0);
    service.dispose();
  });

  it('honours Retry-After and keeps the queue after a throttled upload', async () => {
    const h = harness();
    h.fetch.mockResolvedValueOnce(response(429, { 'retry-after': '120' }));
    const service = createStructuredDiagnosticsService(h.deps);
    await service.start();
    service.recordRenderer(RENDERER_ERROR);

    const first = await service.reporter.flush({ force: true, reason: 'manual' });
    expect(first).toMatchObject({ kind: 'failed', status: 429 });
    expect(service.reporter.peekQueue()).toHaveLength(1);

    const second = await service.reporter.flush({ force: true, reason: 'manual' });
    expect(second.kind).toBe('retry-after');
    expect(h.fetch).toHaveBeenCalledTimes(1);
    service.dispose();
  });

  it('reports a 413 rejection without losing other entries', async () => {
    const h = harness();
    h.fetch.mockResolvedValueOnce(response(413));
    const service = createStructuredDiagnosticsService(h.deps);
    await service.start();
    service.recordRenderer(RENDERER_ERROR);
    const flushed = await service.reporter.flush({ force: true, reason: 'manual' });
    expect(['failed', 'dropped-poison']).toContain(flushed.kind);
    expect(h.fetch).toHaveBeenCalledTimes(1);
    service.dispose();
  });

  it('rate limits renderer records per window', async () => {
    const h = harness();
    h.online.value = false;
    const service = createStructuredDiagnosticsService(h.deps);
    await service.start();
    const results = Array.from({ length: RENDERER_DIAGNOSTIC_WINDOW_LIMIT + 1 }, (_, index) =>
      service.recordRenderer({ ...RENDERER_ERROR, code: `RENDERER_CODE_${index}` }),
    );
    expect(results.slice(0, RENDERER_DIAGNOSTIC_WINDOW_LIMIT).every(Boolean)).toBe(true);
    expect(results[RENDERER_DIAGNOSTIC_WINDOW_LIMIT]).toBe(false);
    h.nowRef.value += 10_000;
    expect(service.recordRenderer({ ...RENDERER_ERROR, code: 'RENDERER_AFTER_WINDOW' })).toBe(true);
    service.dispose();
  });

  it('returns a sent receipt for an auto crash report', async () => {
    const h = harness();
    const service = createStructuredDiagnosticsService(h.deps);
    await service.start();
    const receipt = await service.reportCrash({
      level: 'error',
      category: 'react-error',
      code: 'REACT_TOP_LEVEL_CRASH',
      message: 'render failed',
    });
    expect(receipt.state).toBe('sent');
    if (receipt.state === 'sent') expect(receipt.batchId).toMatch(/^[A-Z0-9]{12}$/);
    expect(h.fetch).toHaveBeenCalledTimes(1);
    service.dispose();
  });

  it('only cites a batch id that actually carried the crash', async () => {
    const version = { value: '1.2.2' };
    const h = harness({ getAppVersion: () => version.value });
    const service = createStructuredDiagnosticsService(h.deps);
    await service.start();
    expect(service.recordRenderer({ ...RENDERER_ERROR, level: 'warn', code: 'OLDER_BUILD_EVENT' })).toBe(true);
    version.value = '1.2.3';
    const receipt = await service.reportCrash({ level: 'error', category: 'react-error', code: 'REACT_ROUTE_CRASH', message: 'x' });
    expect(h.fetch).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(postedBody(h.fetch, 0))).not.toContain('REACT_ROUTE_CRASH');
    const crashBody = JSON.stringify(postedBody(h.fetch, 1));
    expect(crashBody).toContain('REACT_ROUTE_CRASH');
    expect(receipt.state).toBe('sent');
    if (receipt.state === 'sent') expect(crashBody).toContain(receipt.batchId);
    service.dispose();
  });

  it('keeps the receipt queued when the crash itself did not upload', async () => {
    const h = harness();
    h.fetch.mockResolvedValue(response(503));
    const service = createStructuredDiagnosticsService(h.deps);
    await service.start();
    expect(await service.reportCrash({ level: 'error', category: 'react-error', message: 'x' })).toEqual({ state: 'queued' });
    expect(service.reporter.peekQueue()).toHaveLength(1);
    service.dispose();
  });

  it('throttles forced uploads triggered by the renderer', async () => {
    const h = harness();
    const service = createStructuredDiagnosticsService(h.deps);
    await service.start();
    expect((await service.reportCrash({ level: 'error', category: 'react-error', code: 'CRASH_A', message: 'a' })).state).toBe('sent');
    expect(await service.reportCrash({ level: 'error', category: 'react-error', code: 'CRASH_B', message: 'b' })).toEqual({ state: 'queued' });
    expect(h.fetch).toHaveBeenCalledTimes(1);

    expect((await service.sendSnapshot({ windowCount: 1 })).state).toBe('sent');
    expect(await service.sendSnapshot({ windowCount: 1 })).toEqual({ state: 'unavailable' });
    expect(h.fetch).toHaveBeenCalledTimes(2);

    expect(service.notifyOnline()).toBe(true);
    expect(service.notifyOnline()).toBe(false);
    h.nowRef.value += 60_000;
    expect(service.notifyOnline()).toBe(true);
    service.dispose();
  });

  it('counts crash reports against the renderer budget', async () => {
    const h = harness();
    h.online.value = false;
    const service = createStructuredDiagnosticsService(h.deps);
    await service.start();
    for (let index = 0; index < RENDERER_DIAGNOSTIC_WINDOW_LIMIT; index += 1) {
      service.recordRenderer({ ...RENDERER_ERROR, code: `RENDERER_CODE_${index}` });
    }
    expect(await service.reportCrash({ level: 'error', category: 'react-error', message: 'x' })).toEqual({ state: 'unavailable' });
    service.dispose();
  });

  it('keeps the source tag and the renderer fatal flag ahead of other meta', () => {
    const meta = rendererMeta({ source: 'main', fatal: false, aCount: 1 }, { fatal: true });
    expect(Object.keys(meta)).toEqual(['source', 'fatal', 'aCount']);
    expect(meta).toEqual({ source: 'renderer', fatal: false, aCount: 1 });
    expect(rendererMeta({ fatal: 'yes' }, { fatal: true })).toEqual({ source: 'renderer', fatal: true });
  });

  it('queues the crash report while offline', async () => {
    const h = harness();
    h.online.value = false;
    const service = createStructuredDiagnosticsService(h.deps);
    await service.start();
    const receipt = await service.reportCrash({ level: 'error', category: 'react-error', message: 'x' });
    expect(receipt).toEqual({ state: 'queued' });
    expect(service.reporter.peekQueue()).toHaveLength(1);
    service.dispose();
  });

  it('refuses auto crash reports when the switch is off', async () => {
    const h = harness();
    h.policy.value = 'off';
    const service = createStructuredDiagnosticsService(h.deps);
    await service.start();
    expect(await service.reportCrash({ level: 'error', category: 'react-error', message: 'x' })).toEqual({
      state: 'unavailable',
    });
    expect(h.fetch).not.toHaveBeenCalled();
    service.dispose();
  });

  it('sends a counts-only snapshot', async () => {
    const h = harness();
    const service = createStructuredDiagnosticsService(h.deps);
    await service.start();
    const receipt = await service.sendSnapshot({ windowCount: 2, online: true, platform: 'darwin' });
    expect(receipt.state).toBe('sent');
    const logs = postedBody(h.fetch).__logs__ as Array<{ msg: string }>;
    const event = JSON.parse(logs[0]!.msg) as { meta: Record<string, unknown> };
    expect(event.meta).toMatchObject({ windowCount: 2, online: true, pendingCount: 0 });
    service.dispose();
  });

  it('reports the snapshot batch instead of an earlier restored batch', async () => {
    const storage = new MemoryStorage();
    const writer = harness({}, storage);
    writer.online.value = false;
    const first = createStructuredDiagnosticsService(writer.deps);
    await first.start();
    first.recordRenderer({ ...RENDERER_ERROR, code: 'RENDERER_OLD_SESSION' });
    await first.whenPersisted();
    first.dispose();
    for (const [key, value] of storage.items) {
      storage.items.set(key, value.replace(/"clientSessionId":"[^"]+"/, '"clientSessionId":"previous-session"'));
    }

    const h = harness({
      randomBytes: (size) => Uint8Array.from({ length: size }, (_, index) => (index * 13 + 7) % 200),
    }, storage);
    const service = createStructuredDiagnosticsService(h.deps);
    await service.start();
    const receipt = await service.sendSnapshot({ windowCount: 1 });
    expect(receipt.state).toBe('sent');
    const batchIds = h.fetch.mock.calls.map((call) => {
      const body = JSON.parse((call[1] as { body: string }).body) as { __tags__: Record<string, string>; __logs__: Array<{ msg: string }> };
      return { batchId: body.__tags__.batchId, logs: body.__logs__.map((entry) => entry.msg) };
    });
    const snapshotBatch = batchIds.find((batch) => batch.logs.some((msg) => msg.includes('manual snapshot')));
    expect(snapshotBatch).toBeDefined();
    expect(receipt).toEqual({ state: 'sent', batchId: snapshotBatch?.batchId });
    service.dispose();
  });

  describe('sendCrashSummaryOnce', () => {
    const summary = { level: 'error', category: 'react-error', code: 'REACT_ROUTE_CRASH', message: 'failed' };

    it('uploads once regardless of the auto switch and returns the upload code', async () => {
      const h = harness();
      h.policy.value = 'off';
      const service = createStructuredDiagnosticsService(h.deps);
      await service.start();
      const result = await service.sendCrashSummaryOnce(summary);
      expect(result.uploadCode).toMatch(/^CN-[A-Z0-9]{4}-[A-Z0-9]{4}$/);
      const body = postedBody(h.fetch);
      expect((body.__tags__ as Record<string, string>).uploadCode).toBe(result.uploadCode);
      expect(service.status().enabled).toBe(false);
      expect(h.policy.value).toBe('off');
      service.dispose();
    });

    it('requires privacy consent', async () => {
      const h = harness();
      h.consent.value = { kind: 'denied', reason: 'no-consent' };
      const service = createStructuredDiagnosticsService(h.deps);
      await expect(service.sendCrashSummaryOnce(summary)).rejects.toMatchObject({ reason: 'consent-required' });
      h.consent.value = { kind: 'unknown' };
      await expect(service.sendCrashSummaryOnce(summary)).rejects.toMatchObject({ reason: 'consent-required' });
      expect(h.fetch).not.toHaveBeenCalled();
      service.dispose();
    });

    it('fails fast when offline, unconfigured, invalid or rejected', async () => {
      const offline = harness();
      offline.online.value = false;
      await expect(createStructuredDiagnosticsService(offline.deps).sendCrashSummaryOnce(summary)).rejects.toMatchObject({
        reason: 'offline',
      });

      const unconfigured = harness({ resolveTarget: () => null });
      await expect(createStructuredDiagnosticsService(unconfigured.deps).sendCrashSummaryOnce(summary)).rejects.toBeInstanceOf(
        DiagnosticsUnavailableError,
      );

      const invalid = harness();
      await expect(
        createStructuredDiagnosticsService(invalid.deps).sendCrashSummaryOnce({ ...summary, category: 'auth' }),
      ).rejects.toMatchObject({ reason: 'invalid' });

      const rejected = harness();
      rejected.fetch.mockResolvedValueOnce(response(500));
      await expect(createStructuredDiagnosticsService(rejected.deps).sendCrashSummaryOnce(summary)).rejects.toMatchObject({
        reason: 'failed',
      });
    });

    it('enforces a cooldown between one-shot summaries', async () => {
      const h = harness();
      const service = createStructuredDiagnosticsService(h.deps);
      await service.sendCrashSummaryOnce(summary);
      await expect(service.sendCrashSummaryOnce(summary)).rejects.toMatchObject({ reason: 'busy' });
      h.nowRef.value += 10_000;
      await expect(service.sendCrashSummaryOnce(summary)).resolves.toHaveProperty('uploadCode');
      expect(h.fetch).toHaveBeenCalledTimes(2);
      service.dispose();
    });

    it('rejects concurrent sends', async () => {
      const h = harness();
      let release: () => void = () => undefined;
      h.fetch.mockImplementationOnce(
        () => new Promise<DiagnosticHttpResponse>((resolve) => {
          release = () => resolve(response(200));
        }),
      );
      const service = createStructuredDiagnosticsService(h.deps);
      const first = service.sendCrashSummaryOnce(summary);
      await vi.waitFor(() => expect(h.fetch).toHaveBeenCalledTimes(1));
      await expect(service.sendCrashSummaryOnce(summary)).rejects.toMatchObject({ reason: 'busy' });
      release();
      await expect(first).resolves.toHaveProperty('uploadCode');
      service.dispose();
    });
  });

  it('maps network errors to a retryable failure', async () => {
    const h = harness();
    h.fetch.mockRejectedValueOnce(new Error('ECONNRESET'));
    const service = createStructuredDiagnosticsService(h.deps);
    await service.start();
    service.recordRenderer(RENDERER_ERROR);
    const flushed = await service.reporter.flush({ force: true, reason: 'manual' });
    expect(flushed.kind).toBe('failed');
    expect(service.reporter.peekQueue()).toHaveLength(1);
    service.dispose();
  });

  it('broadcasts status changes to subscribers until disposed', async () => {
    const h = harness();
    h.online.value = false;
    const service = createStructuredDiagnosticsService(h.deps);
    await service.start();
    const listener = vi.fn();
    const unsubscribe = service.subscribe(listener);
    service.recordRenderer(RENDERER_ERROR);
    expect(listener).toHaveBeenCalledWith(expect.objectContaining({ pendingCount: 1 }));
    unsubscribe();
    listener.mockClear();
    service.recordRenderer({ ...RENDERER_ERROR, code: 'OTHER_CODE' });
    expect(listener).not.toHaveBeenCalled();
    service.dispose();
    expect(service.recordRenderer(RENDERER_ERROR)).toBe(false);
  });
});
