import { describe, expect, it, vi } from 'vitest';
import {
  DIAGNOSTIC_EVENTS_SLS_TOPIC,
  DIAGNOSTIC_QUEUE_STORAGE_KEY,
  type DiagnosticUploadPermission,
} from '@cindy/maker-shared/diagnostic-events';
import { parseNativeCrashRecords, type StoredCrashDiagnosticsSnapshot } from './nativeCrashDiagnostics';
import { AUTO_DIAGNOSTICS_PREFERENCE_KEY } from './autoDiagnosticsSettingsStore';
import { buildMediaUploadFailureDiagnostic, buildJsErrorDiagnostic, buildNativeCrashDiagnostic } from './structuredDiagnosticEvents';
import {
  createMobileStructuredDiagnostics,
  formatMobileDiagnosticBuildVersion,
  type DiagnosticFetch,
  type DiagnosticFetchResponse,
  type MobileStructuredDiagnosticsDeps,
} from './structuredDiagnostics';

const TARGET = JSON.stringify({
  region: 'cn',
  project: 'cindy-client-logs',
  logstore: 'mobile',
  endpointHost: 'cn-shanghai.log.aliyuncs.com',
});

function memoryStorage(initial: Record<string, string> = {}) {
  const values = new Map(Object.entries(initial));
  const storage = {
    values,
    failReads: false,
    getItem: vi.fn(async (key: string) => {
      if (storage.failReads) throw new Error('read failed');
      return values.get(key) ?? null;
    }),
    setItem: vi.fn(async (key: string, value: string) => {
      values.set(key, value);
    }),
    removeItem: vi.fn(async (key: string) => {
      values.delete(key);
    }),
  };
  return storage;
}

function manualScheduler() {
  let now = 1_700_000_000_000;
  let offset = 0;
  let nextId = 0;
  const tasks = new Map<number, { due: number; run: () => void }>();
  return {
    now: () => now + offset,
    shiftClock(ms: number) { offset += ms; },
    schedule(callback: () => void, delayMs: number) {
      const id = ++nextId;
      tasks.set(id, { due: now + delayMs, run: callback });
      return () => {
        tasks.delete(id);
      };
    },
    async advance(ms: number) {
      now += ms;
      for (const [id, task] of [...tasks].sort((a, b) => a[1].due - b[1].due)) {
        if (task.due > now || !tasks.has(id)) continue;
        tasks.delete(id);
        task.run();
        await flushPromises();
      }
    },
  };
}

async function flushPromises(): Promise<void> {
  for (let index = 0; index < 20; index += 1) await Promise.resolve();
}

function response(status: number, retryAfter: string | null = null): DiagnosticFetchResponse {
  return { status, headers: { get: (name: string) => (name.toLowerCase() === 'retry-after' ? retryAfter : null) } };
}

function setup(options: {
  platform?: 'ios' | 'android';
  channel?: Partial<{ isTestFlight: boolean; isBeta: boolean; isCanary: boolean; appVersion: string | null }>;
  preference?: boolean | null;
  failPreferenceRead?: boolean;
  rawTarget?: string;
  region?: string;
  permission?: DiagnosticUploadPermission;
  readUploadPermission?: () => Promise<DiagnosticUploadPermission>;
  queue?: string;
  channelUnknown?: boolean;
  initialAppState?: string;
  nativeBuildVersion?: string | null;
  readStoredCrashes?: () => Promise<StoredCrashDiagnosticsSnapshot>;
  acknowledgeStoredCrashes?: (ids: { nativeIds?: string[]; jsIds?: string[] }) => Promise<void>;
} = {}) {
  const scheduler = manualScheduler();
  const queueStorage = memoryStorage(options.queue ? { [DIAGNOSTIC_QUEUE_STORAGE_KEY]: options.queue } : {});
  const preferenceStorage = memoryStorage(
    typeof options.preference === 'boolean'
      ? { [AUTO_DIAGNOSTICS_PREFERENCE_KEY]: JSON.stringify({ enabled: options.preference }) }
      : {},
  );
  preferenceStorage.failReads = options.failPreferenceRead === true;
  const channel = { isTestFlight: false, isBeta: false, isCanary: false, appVersion: '1.20.0', ...options.channel };
  const channelState = { known: options.channelUnknown !== true };
  let permission: DiagnosticUploadPermission = options.permission ?? 'allowed';
  let idCounter = 0;
  const fetchMock = vi.fn<DiagnosticFetch>(async () => response(200));
  const stopStall = vi.fn();
  const startStallMonitor = vi.fn((_report: Parameters<MobileStructuredDiagnosticsDeps['startStallMonitor']>[0]) => stopStall);
  const diagnostics = createMobileStructuredDiagnostics({
    queueStorage,
    preferenceStorage,
    rawTarget: options.rawTarget ?? TARGET,
    region: options.region ?? 'cn',
    platform: options.platform ?? 'ios',
    appVersion: channel.appVersion ?? '',
    nativeBuildVersion: options.nativeBuildVersion,
    osVersion: '18.2',
    fetch: fetchMock,
    randomBytes: (size) => Uint8Array.from({ length: size }, (_, index) => (index * 7 + idCounter) % 200),
    randomId: () => `id-${++idCounter}`,
    now: scheduler.now,
    getRoute: () => '/sessions/[sessionId]',
    getAppState: () => options.initialAppState ?? 'active',
    scheduleTimer: scheduler.schedule,
    readChannel: () => (channelState.known ? channel : null),
    readUploadPermission: options.readUploadPermission ?? (async () => permission),
    getLocale: () => 'zh-CN',
    readSnapshotCounters: () => ({ appState: 'active', networkType: 'wifi', status: 'online' }),
    startStallMonitor,
    ...(options.readStoredCrashes ? { readStoredCrashes: options.readStoredCrashes } : {}),
    ...(options.acknowledgeStoredCrashes ? { acknowledgeStoredCrashes: options.acknowledgeStoredCrashes } : {}),
  });
  return {
    diagnostics,
    scheduler,
    queueStorage,
    preferenceStorage,
    channel,
    channelState,
    fetchMock,
    startStallMonitor,
    stopStall,
    setPermission(next: DiagnosticUploadPermission) {
      permission = next;
    },
    bodies: () => fetchMock.mock.calls.map(([, init]) => JSON.parse(init.body) as {
      __topic__: string;
      __source__: string;
      __tags__: Record<string, string>;
      __logs__: Array<Record<string, string>>;
    }),
  };
}

const runtimeError = () => buildJsErrorDiagnostic('uncaught', { name: 'TypeError', line1: 12, column1: 34 });

describe('auto diagnostics default policy', () => {
  it('keeps store releases off until the user opts in', async () => {
    const env = setup();
    await env.diagnostics.start();
    expect(env.diagnostics.getState()).toMatchObject({ ready: true, configured: true, enabled: false, defaultEnabled: false });
    expect(env.diagnostics.record(runtimeError())).toBe(false);
    expect(env.startStallMonitor).not.toHaveBeenCalled();
  });

  it.each([
    ['TestFlight', { isTestFlight: true }],
    ['Beta', { isBeta: true }],
    ['Canary', { isCanary: true }],
    ['prerelease version', { appVersion: '1.21.0-beta.3' }],
  ])('turns on by default for %s builds', async (_label, channel) => {
    const env = setup({ channel });
    await env.diagnostics.start();
    expect(env.diagnostics.getState()).toMatchObject({ enabled: true, defaultEnabled: true, userOverride: null });
    expect(env.diagnostics.record(runtimeError())).toBe(true);
    expect(env.startStallMonitor).toHaveBeenCalledTimes(1);
  });

  it('always respects an explicit user choice over the channel default', async () => {
    const env = setup({ channel: { isBeta: true }, preference: false });
    await env.diagnostics.start();
    expect(env.diagnostics.getState()).toMatchObject({ enabled: false, userOverride: false, defaultEnabled: true });
    const optedIn = setup({ preference: true });
    await optedIn.diagnostics.start();
    expect(optedIn.diagnostics.getState().enabled).toBe(true);
  });

  it('follows live beta or canary channel changes while the user has not chosen', async () => {
    const env = setup();
    await env.diagnostics.start();
    env.channel.isCanary = true;
    env.diagnostics.refreshDefault();
    expect(env.diagnostics.getState().enabled).toBe(true);
    env.channel.isCanary = false;
    env.diagnostics.refreshDefault();
    expect(env.diagnostics.getState().enabled).toBe(false);
    expect(env.stopStall).toHaveBeenCalledTimes(1);
  });

  it('keeps the saved queue while the channel default is still unknown and resumes once it resolves', async () => {
    const seed = setup({ channel: { isTestFlight: true } });
    await seed.diagnostics.start();
    seed.diagnostics.setAuthScope('acct-1');
    seed.diagnostics.record(runtimeError());
    await flushPromises();
    const stored = seed.queueStorage.values.get(DIAGNOSTIC_QUEUE_STORAGE_KEY)!;
    const env = setup({ channel: { isTestFlight: true }, channelUnknown: true, queue: stored });
    await env.diagnostics.start();
    await flushPromises();
    expect(env.diagnostics.getState()).toMatchObject({ ready: true, enabled: false });
    expect(env.diagnostics.record(runtimeError())).toBe(false);
    expect(env.queueStorage.removeItem).not.toHaveBeenCalled();
    expect(env.queueStorage.values.get(DIAGNOSTIC_QUEUE_STORAGE_KEY)).toBe(stored);
    env.channelState.known = true;
    env.diagnostics.refreshDefault();
    await flushPromises();
    env.diagnostics.setAuthScope('acct-1');
    expect(env.diagnostics.getState()).toMatchObject({ enabled: true, pendingCount: 1 });
  });

  it('applies an explicit user choice even before the channel default is known', async () => {
    const env = setup({ preference: true, channelUnknown: true });
    await env.diagnostics.start();
    expect(env.diagnostics.getState().enabled).toBe(true);
  });

  it('stays off and leaves the stored queue untouched when the preference cannot be read', async () => {
    const env = setup({ channel: { isBeta: true }, failPreferenceRead: true, queue: '{"v":1,"entries":[]}' });
    await env.diagnostics.start();
    await flushPromises();
    expect(env.diagnostics.getState()).toMatchObject({ enabled: false, preferenceReadable: false });
    expect(env.queueStorage.removeItem).not.toHaveBeenCalled();
    expect(env.queueStorage.values.has(DIAGNOSTIC_QUEUE_STORAGE_KEY)).toBe(true);
  });

  it('cannot be enabled without a valid single-region upload target', async () => {
    const mismatch = setup({ channel: { isBeta: true }, region: 'global' });
    await mismatch.diagnostics.start();
    expect(mismatch.diagnostics.getState()).toMatchObject({ configured: false, enabled: false });
    expect(await mismatch.diagnostics.uploadRecord()).toEqual({ kind: 'unconfigured' });
    const empty = setup({ channel: { isBeta: true }, rawTarget: '' });
    await empty.diagnostics.start();
    expect(await empty.diagnostics.sendSnapshot()).toEqual({ kind: 'unconfigured' });
    expect(empty.fetchMock).not.toHaveBeenCalled();
  });
});

describe('queue lifecycle', () => {
  it('clears the pending queue immediately when the user turns diagnostics off', async () => {
    const env = setup({ channel: { isBeta: true } });
    await env.diagnostics.start();
    env.diagnostics.setAuthScope('acct-1');
    env.diagnostics.record(runtimeError());
    await flushPromises();
    expect(env.diagnostics.getState().pendingCount).toBe(1);
    expect(await env.diagnostics.setUserEnabled(false)).toBe(true);
    expect(env.diagnostics.getState()).toMatchObject({ enabled: false, pendingCount: 0, userOverride: false });
    await flushPromises();
    expect(env.queueStorage.values.has(DIAGNOSTIC_QUEUE_STORAGE_KEY)).toBe(false);
    expect(env.preferenceStorage.values.get(AUTO_DIAGNOSTICS_PREFERENCE_KEY)).toBe('{"enabled":false}');
    expect(env.stopStall).toHaveBeenCalled();
  });

  it('keeps events while sign-in is still loading and uploads them once the account is known', async () => {
    const env = setup({ channel: { isBeta: true } });
    await env.diagnostics.start();
    env.diagnostics.record(runtimeError());
    expect(await env.diagnostics.sendSnapshot()).toEqual({ kind: 'auth-pending' });
    expect(env.diagnostics.getState().pendingCount).toBe(2);
    expect(env.fetchMock).not.toHaveBeenCalled();
    env.diagnostics.setAuthScope('acct-1');
    const result = await env.diagnostics.sendSnapshot();
    expect(result.kind).toBe('uploaded');
    expect(env.diagnostics.getState().pendingCount).toBe(0);
  });

  it('clears the queue on sign-out and on account switch', async () => {
    const env = setup({ channel: { isBeta: true } });
    await env.diagnostics.start();
    env.diagnostics.setAuthScope('acct-1');
    env.diagnostics.record(runtimeError());
    env.diagnostics.setAuthScope(null);
    expect(env.diagnostics.getState().pendingCount).toBe(0);
    env.diagnostics.setAuthScope('acct-2');
    env.diagnostics.record(runtimeError());
    expect(env.diagnostics.getState().pendingCount).toBe(1);
    env.diagnostics.setAuthScope(undefined);
    expect(env.diagnostics.getState().pendingCount).toBe(0);
  });

  it('keeps the queue when consent is unknown and clears it when consent is denied', async () => {
    const env = setup({ channel: { isBeta: true }, permission: 'unknown' });
    await env.diagnostics.start();
    env.diagnostics.setAuthScope('acct-1');
    env.diagnostics.record(runtimeError());
    expect(await env.diagnostics.sendSnapshot()).toEqual({ kind: 'consent-unknown' });
    expect(env.diagnostics.getState().pendingCount).toBe(2);
    env.setPermission('denied');
    expect(await env.diagnostics.sendSnapshot()).toEqual({ kind: 'consent-required' });
    expect(env.diagnostics.getState().pendingCount).toBe(0);
    expect(env.fetchMock).not.toHaveBeenCalled();
  });

  it('drains pending events when the app moves to the background', async () => {
    const env = setup({ channel: { isBeta: true } });
    await env.diagnostics.start();
    env.diagnostics.setAuthScope('acct-1');
    env.diagnostics.handleAppStateChange('background');
    await flushPromises();
    expect(env.fetchMock).not.toHaveBeenCalled();
    env.diagnostics.record(runtimeError());
    env.diagnostics.handleAppStateChange('active');
    await flushPromises();
    expect(env.fetchMock).not.toHaveBeenCalled();
    env.diagnostics.handleAppStateChange('background');
    await flushPromises();
    expect(env.fetchMock).toHaveBeenCalledTimes(1);
    expect(env.bodies()[0]!.__tags__.reason).toBe('drain');
  });

  it('holds events while offline and resends them when the network comes back', async () => {
    const env = setup({ channel: { isBeta: true } });
    await env.diagnostics.start();
    env.diagnostics.setAuthScope('acct-1');
    env.diagnostics.setOnline(false);
    env.diagnostics.record(runtimeError());
    expect(await env.diagnostics.sendSnapshot()).toEqual({ kind: 'queued-offline' });
    expect(env.diagnostics.getState()).toMatchObject({ online: false, pendingCount: 2 });
    env.diagnostics.setOnline(true);
    await env.scheduler.advance(0);
    expect(env.fetchMock).toHaveBeenCalledTimes(1);
    expect(env.bodies()[0]!.__tags__.reason).toBe('online');
    expect(env.diagnostics.getState().pendingCount).toBe(0);
  });

  it('persists the bounded queue to storage and restores it on the next launch', async () => {
    const first = setup({ channel: { isBeta: true } });
    await first.diagnostics.start();
    first.diagnostics.setAuthScope('acct-1');
    for (let index = 0; index < 60; index += 1) {
      first.diagnostics.record({ ...runtimeError(), code: `JS_CASE_${index}` });
    }
    await flushPromises();
    const stored = first.queueStorage.values.get(DIAGNOSTIC_QUEUE_STORAGE_KEY)!;
    expect(stored.length).toBeLessThanOrEqual(24 * 1024);
    expect((JSON.parse(stored) as { entries: unknown[] }).entries.length).toBeLessThanOrEqual(40);
    const second = setup({ channel: { isBeta: true }, queue: stored });
    await second.diagnostics.start();
    await flushPromises();
    second.diagnostics.setAuthScope('acct-1');
    expect(second.diagnostics.getState().pendingCount).toBe((JSON.parse(stored) as { entries: unknown[] }).entries.length);
    expect(second.diagnostics.getState().pendingCount).toBeGreaterThan(0);
  });
});

describe('sls transport', () => {
  it('omits the reporting route from restored Android exits and preserves routes on ordinary events', async () => {
    const accountScope = 'acct-1';
    const entries = ['NATIVE_LOW_MEMORY', 'JS_UNCAUGHT_ERROR'].map((code, index) => ({
      id: `old-${index}`, clientSessionId: 'old', buildVersion: '1.1.0', accountScope,
      event: { level: 'error', category: 'runtime-error', code, message: 'error', ts: 1_699_999_999_000, route: '/settings' },
    }));
    const env = setup({ platform: 'android', preference: true, queue: JSON.stringify({ v: 1, entries }) });
    env.diagnostics.setAuthScope(accountScope);
    await env.diagnostics.start();
    await flushPromises();
    await env.diagnostics.sendSnapshot();
    const logs = env.bodies().flatMap(body => body.__logs__);
    const exit = logs.find(log => log.code === 'NATIVE_LOW_MEMORY')!;
    expect(exit.route).toBe('');
    expect(JSON.parse(exit.msg)).not.toHaveProperty('route');
    expect(logs.find(log => log.code === 'JS_UNCAUGHT_ERROR')?.route).toBe('/settings');
  });

  it('sends the batch to the cindy-diag-event topic with a region-matched upload code', async () => {
    const env = setup({ channel: { isBeta: true } });
    await env.diagnostics.start();
    env.diagnostics.setAuthScope('acct-1');
    env.diagnostics.record(runtimeError());
    const result = await env.diagnostics.sendSnapshot();
    expect(result).toMatchObject({ kind: 'uploaded', uploadCode: expect.stringMatching(/^CN-[2-9A-HJKMNP-TV-Z]{4}-[2-9A-HJKMNP-TV-Z]{4}$/) });
    const [url, init] = env.fetchMock.mock.calls[0]!;
    expect(url).toBe('https://cindy-client-logs.cn-shanghai.log.aliyuncs.com/logstores/mobile/track');
    expect(init).toMatchObject({ method: 'POST', credentials: 'omit', redirect: 'error' });
    const body = env.bodies()[0]!;
    expect(body.__topic__).toBe(DIAGNOSTIC_EVENTS_SLS_TOPIC);
    expect(body.__tags__).toMatchObject({ region: 'cn', platform: 'ios', reason: 'manual' });
    expect(body.__tags__.userId).toBeUndefined();
    expect(body.__tags__.deviceId).toBeUndefined();
    expect(body.__logs__.map((log) => log.category)).toEqual(['runtime-error', 'manual-snapshot']);
    expect(env.diagnostics.getState().lastUploadCode).toBe((result as { uploadCode: string }).uploadCode);
  });

  it('includes the native build version in SLS buildVersion while preserving appVersion', async () => {
    expect(formatMobileDiagnosticBuildVersion('0.999.0', '2026121401')).toBe('0.999.0 (2026121401)');
    expect(formatMobileDiagnosticBuildVersion(' 0.999.0 ', ' 2026121401 ')).toBe('0.999.0 (2026121401)');
    expect(formatMobileDiagnosticBuildVersion('0.999.0', null)).toBe('0.999.0');
    expect(formatMobileDiagnosticBuildVersion('0.999.0', '')).toBe('0.999.0');
    expect(formatMobileDiagnosticBuildVersion('0.999.0', '0.999.0')).toBe('0.999.0');
    expect(formatMobileDiagnosticBuildVersion('', '2026121401')).toBe('2026121401');
    expect(formatMobileDiagnosticBuildVersion('', '')).toBe('unknown');
    const longCombined = formatMobileDiagnosticBuildVersion('v'.repeat(75), '2026121401');
    expect(longCombined.length).toBeLessThanOrEqual(80);
    expect(longCombined.endsWith(' (2026121401)')).toBe(true);
    expect(formatMobileDiagnosticBuildVersion('0.999.0', '9'.repeat(90))).toHaveLength(80);

    const queued = setup({
      channel: { isTestFlight: true, appVersion: '0.999.0' },
      nativeBuildVersion: '2026121401',
    });
    await queued.diagnostics.start();
    queued.diagnostics.setAuthScope('acct-1');
    queued.diagnostics.record(runtimeError());
    expect((await queued.diagnostics.sendSnapshot()).kind).toBe('uploaded');
    expect(queued.bodies()[0]!.__tags__).toMatchObject({
      appVersion: '0.999.0',
      buildVersion: '0.999.0 (2026121401)',
    });

    const manual = setup({
      channel: { appVersion: '0.999.0' },
      nativeBuildVersion: '2026121401',
    });
    await manual.diagnostics.start();
    expect((await manual.diagnostics.uploadRecord()).kind).toBe('uploaded');
    expect(manual.bodies()[0]!.__tags__).toMatchObject({
      appVersion: '0.999.0',
      buildVersion: '0.999.0 (2026121401)',
    });
  });

  it('drops a single event the server rejects as too large and backs off on Retry-After', async () => {
    const env = setup({ channel: { isBeta: true } });
    await env.diagnostics.start();
    env.diagnostics.setAuthScope('acct-1');
    env.fetchMock.mockResolvedValueOnce(response(503, '120'));
    env.diagnostics.record(runtimeError());
    expect(await env.diagnostics.sendSnapshot()).toEqual({ kind: 'queued-retry' });
    expect(env.diagnostics.getState().pendingCount).toBe(2);
    expect(await env.diagnostics.sendSnapshot()).toEqual({ kind: 'queued-retry' });
    expect(env.fetchMock).toHaveBeenCalledTimes(1);
    await env.scheduler.advance(120_000);
    expect(env.fetchMock).toHaveBeenCalledTimes(2);

    const poison = setup({ channel: { isBeta: true } });
    await poison.diagnostics.start();
    poison.diagnostics.setAuthScope('acct-1');
    poison.fetchMock.mockResolvedValueOnce(response(413));
    poison.diagnostics.record(runtimeError());
    await poison.scheduler.advance(2_000);
    expect(poison.fetchMock).toHaveBeenCalledTimes(1);
    expect(poison.diagnostics.getState().pendingCount).toBe(0);
  });

  it('never sends file names, paths or tokens from a failed media upload', async () => {
    const env = setup({ channel: { isBeta: true } });
    await env.diagnostics.start();
    env.diagnostics.setAuthScope('acct-1');
    env.diagnostics.record(buildMediaUploadFailureDiagnostic({
      error: Object.assign(new Error('upload /Users/alice/Secret Plan.png failed token=sk-abcdefghijklmnop https://oss.example.com/a.png?sig=xyz'), { status: 403 }),
      uploadKind: 'image',
      mimeType: 'image/png',
      sizeBytes: 12 * 1024 * 1024,
      stage: 'composer',
    }));
    await env.diagnostics.sendSnapshot();
    const raw = env.fetchMock.mock.calls[0]![1].body;
    expect(raw).not.toMatch(/Secret Plan|alice|sk-abcdefghijklmnop|sig=xyz|oss\.example\.com/);
    const media = env.bodies()[0]!.__logs__.find((log) => log.category === 'media-error')!;
    expect(media.code).toBe('UPLOAD_UNAUTHORIZED');
    expect(JSON.parse(media.msg)).toMatchObject({
      message: 'media upload failed',
      meta: { uploadKind: 'image', mediaType: 'image', sizeBucket: '10-50MB', stage: 'composer', httpStatus: 403 },
    });
  });
});

describe('manual upload', () => {
  it('sends a one-off status snapshot when automatic diagnostics are off', async () => {
    const env = setup();
    await env.diagnostics.start();
    const result = await env.diagnostics.uploadRecord();
    expect(result).toMatchObject({ kind: 'uploaded', uploadCode: expect.stringMatching(/^CN-/) });
    const body = env.bodies()[0]!;
    expect(body.__topic__).toBe('cindy-diag-event');
    expect(body.__logs__).toHaveLength(1);
    expect(JSON.parse(body.__logs__[0]!.msg)).toMatchObject({
      category: 'manual-snapshot',
      meta: { appState: 'active', networkType: 'wifi', status: 'online', online: true, kind: 'manual' },
    });
    expect(env.queueStorage.setItem).not.toHaveBeenCalled();
  });

  it('refuses a one-off upload without privacy consent or network', async () => {
    const env = setup({ permission: 'denied' });
    await env.diagnostics.start();
    expect(await env.diagnostics.uploadRecord()).toEqual({ kind: 'consent-required' });
    env.setPermission('unknown');
    expect(await env.diagnostics.uploadRecord()).toEqual({ kind: 'consent-unknown' });
    env.setPermission('allowed');
    env.diagnostics.setOnline(false);
    expect(await env.diagnostics.uploadRecord()).toEqual({ kind: 'offline' });
    expect(env.fetchMock).not.toHaveBeenCalled();
  });

  it('reports the snapshot action as disabled while automatic diagnostics are off', async () => {
    const env = setup();
    await env.diagnostics.start();
    expect(await env.diagnostics.sendSnapshot()).toEqual({ kind: 'disabled' });
  });

  it('runs the stall monitor only while enabled', async () => {
    const off = setup();
    await off.diagnostics.start();
    expect(off.startStallMonitor).not.toHaveBeenCalled();
    const env = setup({ channel: { isBeta: true } });
    await env.diagnostics.start();
    expect(env.startStallMonitor).toHaveBeenCalledTimes(1);
    await env.diagnostics.setUserEnabled(false);
    expect(env.stopStall).toHaveBeenCalledTimes(1);
    await env.diagnostics.setUserEnabled(true);
    expect(env.startStallMonitor).toHaveBeenCalledTimes(2);
  });

  it('aborts an upload in flight on disable, sign-out or privacy consent revocation', async () => {
    for (const stop of ['disable', 'sign-out', 'revoke'] as const) {
      const env = setup({ channel: { isBeta: true } });
      await env.diagnostics.start();
      env.diagnostics.setAuthScope('acct-1');
      let signal: AbortSignal | undefined;
      env.fetchMock.mockImplementationOnce((_url, init) => {
        signal = init.signal;
        return new Promise(() => undefined);
      });
      env.diagnostics.record(runtimeError());
      void env.diagnostics.sendSnapshot();
      await flushPromises();
      expect(signal?.aborted).toBe(false);
      if (stop === 'disable') await env.diagnostics.setUserEnabled(false);
      else if (stop === 'sign-out') env.diagnostics.setAuthScope(null);
      else {
        env.setPermission('denied');
        env.diagnostics.refreshCrashPermission(false);
      }
      expect(signal?.aborted).toBe(true);
    }
  });

  it('ignores a pending upload permission result after privacy consent was revoked', async () => {
    let finish!: (value: DiagnosticUploadPermission) => void;
    const readUploadPermission = vi.fn(() => new Promise<DiagnosticUploadPermission>(resolve => { finish = resolve; }));
    const env = setup({ preference: true, platform: 'android', readUploadPermission });
    await env.diagnostics.start();
    env.diagnostics.setAuthScope('acct-1');
    env.diagnostics.record(runtimeError());
    env.diagnostics.handleAppStateChange('background');
    await flushPromises();
    expect(readUploadPermission).toHaveBeenCalledOnce();
    env.diagnostics.refreshCrashPermission(false);
    finish('allowed');
    await flushPromises();
    expect(env.fetchMock).not.toHaveBeenCalled();
    expect(env.diagnostics.getState().uploading).toBe(false);
  });

  it('returns the reference code of the batch that carries the snapshot', async () => {
    const env = setup({ channel: { isBeta: true } });
    await env.diagnostics.start();
    env.diagnostics.setAuthScope('acct-1');
    for (let index = 0; index < 60; index += 1) env.diagnostics.record({ ...runtimeError(), code: `JS_CASE_${index}` });
    const result = await env.diagnostics.sendSnapshot();
    expect(result.kind).toBe('uploaded');
    const bodies = env.bodies();
    const carrying = bodies.find((body) => body.__logs__.some((log) => log.category === 'manual-snapshot'))!;
    expect(carrying.__tags__.uploadCode).toBe((result as { uploadCode: string }).uploadCode);
  });

  it.each([
    ['background', false, undefined],
    ['active', true, 30],
  ] as const)('measures stalls across foreground transitions from %s', async (initialAppState, resume, elapsed) => {
    const env = setup({ channel: { isBeta: true }, initialAppState });
    await env.diagnostics.start();
    env.diagnostics.setAuthScope('account');
    await env.scheduler.advance(100);
    if (resume) {
      env.diagnostics.handleAppStateChange('inactive');
      await env.scheduler.advance(100);
      env.diagnostics.handleAppStateChange('active');
      await env.scheduler.advance(30);
    }
    env.startStallMonitor.mock.calls[0]![0](6500);
    await env.diagnostics.sendSnapshot();
    const stall = env.bodies()[0]!.__logs__.find(log => log.code === 'JS_STALL_SEVERE')!;
    expect(JSON.parse(stall.msg).meta.foregroundElapsedMs).toBe(elapsed);
  });

  it('records severe JS stalls through the stall monitor', async () => {
    const env = setup({ channel: { isBeta: true } });
    await env.diagnostics.start();
    env.diagnostics.setAuthScope('acct-1');
    const report = env.startStallMonitor.mock.calls[0]![0];
    await env.scheduler.advance(50);
    env.diagnostics.handleAppStateChange('active');
    const context = {
      heapMiBTotal: 1572, heapSizeMiBTotal: 1740, externalMiBTotal: 22, gcCount: 64,
      historyConsumerCount: 3, storeSubscriberCount: 25, mountedWebViewCount: 1,
    };
    report(7_500, context);
    expect(env.diagnostics.getState().pendingCount).toBe(1);
    await env.diagnostics.sendSnapshot();
    const stall = env.bodies()[0]!.__logs__.find((log) => log.code === 'JS_STALL_SEVERE')!;
    expect(JSON.parse(stall.msg)).toMatchObject({
      route: '/sessions/[sessionId]', meta: { durationMs: 7500, appState: 'active', foregroundElapsedMs: 50, ...context },
    });
  });

  it('acknowledges unreported native and launch JS crashes only after upload confirms delivery, preserving them across consent denial and disable', async () => {
    const stored: StoredCrashDiagnosticsSnapshot = {
      nativeCrashes: [
        {
          id: 'exit:1:99',
          source: 'exit_info',
          timestampMs: 1_750_000_000_000 - 30_000,
          pid: 99,
          reason: 'native_crash',
          status: 11,
          foreground: true,
          pssBucket: '512m-1g',
          detailTrace: 'should-not-leak',
          autoReported: false,
        },
      ],
      launchJsCrashes: [
        {
          id: 'launch-js:1:uncaught:TypeError:1:42',
          timestampMs: 1_750_000_000_000 - 20_000,
          kind: 'uncaught',
          name: 'TypeError',
          line1: 1,
          column1: 42,
          autoReported: false,
        },
      ],
    };
    const acknowledge = vi.fn(async ({ nativeIds, jsIds }: { nativeIds?: string[]; jsIds?: string[] }) => {
      for (const item of stored.nativeCrashes) if (nativeIds?.includes(item.id)) item.autoReported = true;
      for (const item of stored.launchJsCrashes) if (jsIds?.includes(item.id)) item.autoReported = true;
    });
    const env = setup({
      channel: { isBeta: true },
      permission: 'denied',
      readStoredCrashes: async () => ({
        nativeCrashes: stored.nativeCrashes.map((item) => ({ ...item })),
        launchJsCrashes: stored.launchJsCrashes.map((item) => ({ ...item })),
      }),
      acknowledgeStoredCrashes: acknowledge,
    });
    await env.diagnostics.start();
    env.diagnostics.setAuthScope('acct-1');
    await flushPromises();
    expect(acknowledge).not.toHaveBeenCalled();
    expect(env.diagnostics.getState().pendingCount).toBe(0);
    expect(env.queueStorage.values.has(DIAGNOSTIC_QUEUE_STORAGE_KEY)).toBe(false);

    await env.scheduler.advance(2_000);
    await flushPromises();
    expect(env.diagnostics.getState().pendingCount).toBe(0);
    expect(acknowledge).not.toHaveBeenCalled();

    env.setPermission('allowed');
    await env.diagnostics.setUserEnabled(false);
    await env.diagnostics.setUserEnabled(true);
    await flushPromises();
    expect(env.diagnostics.getState().pendingCount).toBe(2);
    expect(acknowledge).not.toHaveBeenCalled();

    const result = await env.diagnostics.sendSnapshot();
    expect(result.kind).toBe('uploaded');
    expect(acknowledge).toHaveBeenCalledExactlyOnceWith({
      nativeIds: ['exit:1:99'],
      jsIds: ['launch-js:1:uncaught:TypeError:1:42'],
    });
    const logs = env.bodies()[0]!.__logs__;
    expect(logs.map((log) => log.code)).toContain('NATIVE_PROCESS_CRASH');
    expect(logs.map((log) => log.code)).toContain('JS_LAUNCH_UNCAUGHT_ERROR');
    expect(JSON.stringify(logs)).not.toContain('should-not-leak');
  });

  it('includes stored native and launch JS crashes in manual uploadRecord even when auto-diagnostics is off', async () => {
    const env = setup({
      readStoredCrashes: async () => ({
        nativeCrashes: [
          {
            id: 'java:1:88',
            source: 'uncaught_java',
            timestampMs: 1_750_000_000_000 - 5_000,
            pid: 88,
            reason: 'java_crash',
            status: 0,
            foreground: true,
            exceptionClass: 'java.lang.NullPointerException',
            autoReported: false,
          },
        ],
        launchJsCrashes: [],
      }),
    });
    await env.diagnostics.start();
    expect(env.diagnostics.getState().enabled).toBe(false);
    const result = await env.diagnostics.uploadRecord();
    expect(result.kind).toBe('uploaded');
    const logs = env.bodies()[0]!.__logs__;
    expect(logs.map((log) => log.code)).toEqual(['NATIVE_JAVA_CRASH', 'MANUAL_SNAPSHOT']);
    expect(JSON.parse(logs[0]!.msg).meta).toMatchObject({
      source: 'uncaught_java',
      reason: 'java_crash',
      errorName: 'java.lang.NullPointerException',
      fatal: true,
    });
    expect(JSON.parse(logs[1]!.msg).meta.crashCount).toBe(1);
  });

  it('re-attaches recent stored crash summaries when user explicitly taps uploadRecord while enabled', async () => {
    const env = setup({
      channel: { isBeta: true },
      readStoredCrashes: async () => ({
        nativeCrashes: [
          {
            id: 'exit:2:77',
            source: 'exit_info',
            timestampMs: 1_750_000_000_000 - 10_000,
            pid: 77,
            reason: 'anr',
            status: 0,
            foreground: true,
            pssBucket: '256m-512m',
            autoReported: true,
          },
        ],
        launchJsCrashes: [],
      }),
    });
    await env.diagnostics.start();
    env.diagnostics.setAuthScope('acct-1');
    await flushPromises();
    expect(env.diagnostics.getState().pendingCount).toBe(0);
    const result = await env.diagnostics.uploadRecord();
    expect(result.kind).toBe('uploaded');
    const logs = env.bodies()[0]!.__logs__;
    expect(logs.map((log) => log.code)).toEqual(['NATIVE_ANR', 'MANUAL_SNAPSHOT']);
  });

  it('does not record or acknowledge crashes if diagnostics are disabled while reading stored crashes', async () => {
    let resolveRead!: (value: StoredCrashDiagnosticsSnapshot) => void;
    const acknowledge = vi.fn(async () => undefined);
    const env = setup({
      channel: { isBeta: true },
      readStoredCrashes: () => new Promise((resolve) => { resolveRead = resolve; }),
      acknowledgeStoredCrashes: acknowledge,
    });
    await env.diagnostics.start();
    await flushPromises();
    await env.diagnostics.setUserEnabled(false);
    resolveRead({
      nativeCrashes: [
        {
          id: 'exit:3:66',
          source: 'exit_info',
          timestampMs: 1_750_000_000_000 - 2_000,
          pid: 66,
          reason: 'low_memory',
          status: 9,
          foreground: true,
          autoReported: false,
        },
      ],
      launchJsCrashes: [],
    });
    await flushPromises();
    expect(env.diagnostics.getState().pendingCount).toBe(0);
    expect(acknowledge).not.toHaveBeenCalled();
  });
});

describe('Android process exit delivery', () => {
  const timestampMs = 1_699_999_990_000;
  const scene = 'active>background|home>session|heap=critical|age=4s';
  function crash(pid: number): StoredCrashDiagnosticsSnapshot['nativeCrashes'][number] {
    return {
      id: `exit:${timestampMs}:${pid}`, timestampMs, pid, source: 'exit_info', reason: 'java_crash', status: 1,
      foreground: false, scene, exceptionClass: 'java.lang.OutOfMemoryError', pssBucket: '512m-1g',
      threadName: 'private-thread', autoReported: false,
      detailTrace: 'private message\nAuthorization: Bearer private\nat app.cindy.Screen.draw(Screen.kt:42)\nat android.os.Looper.loop(Looper.java:22)',
    };
  }

  it('reconciles restored events, keeps simultaneous exits distinct and only acknowledges delivered records', async () => {
    const nativeCrashes = Array.from({ length: 20 }, (_, index) => crash(100 + index));
    const readStoredCrashes = async () => ({ nativeCrashes, launchJsCrashes: [] });
    const acknowledgeStoredCrashes = vi.fn(async (ids: { nativeIds?: string[] }) => {
      for (const record of nativeCrashes) if (ids.nativeIds?.includes(record.id)) record.autoReported = true;
    });
    const options = { platform: 'android' as const, preference: true, readStoredCrashes, acknowledgeStoredCrashes };
    const first = setup(options);
    await first.diagnostics.start();
    first.diagnostics.setAuthScope('acct-1');
    await flushPromises();
    expect(first.diagnostics.getState().pendingCount).toBe(20);
    first.fetchMock.mockResolvedValueOnce(response(503));
    await first.scheduler.advance(2000);
    expect(acknowledgeStoredCrashes).not.toHaveBeenCalled();
    const queue = first.queueStorage.values.get(DIAGNOSTIC_QUEUE_STORAGE_KEY)!;
    expect(queue).not.toMatch(/private|Screen\.kt|sessions/);
    expect(JSON.parse(queue).entries.length).toBe(20);
    first.diagnostics.dispose();
    const second = setup({ ...options, queue });
    await second.diagnostics.start();
    second.diagnostics.setAuthScope('acct-1');
    await flushPromises();
    expect(second.diagnostics.getState().pendingCount).toBe(20);
    await second.diagnostics.sendSnapshot();
    expect(second.bodies()[0]!.__source__).toBe('android');
    const exits = second.bodies().flatMap(body => body.__logs__).filter(log => log.code === 'NATIVE_JAVA_CRASH');
    expect(exits).toHaveLength(20);
    expect(new Set(exits.map(log => JSON.parse(log.msg).meta.code)).size).toBe(20);
    const event = JSON.parse(exits[0]!.msg);
    expect(event).toMatchObject({
      ts: timestampMs,
      stack: 'at app.cindy.Screen.draw(SourceFile:42)\nat android.os.Looper.loop(SourceFile:22)',
      meta: { kind: 'java_frames', code: nativeCrashes[0]!.id, action: scene, foreground: false, errorName: 'java.lang.OutOfMemoryError' },
    });
    expect(event).not.toHaveProperty('route');
    expect(event.meta).not.toHaveProperty('repeatCount');
    expect(acknowledgeStoredCrashes).toHaveBeenCalledExactlyOnceWith({ nativeIds: nativeCrashes.map(item => item.id), jsIds: [] });
    await second.diagnostics.sendSnapshot();
    expect(second.bodies().flatMap(body => body.__logs__).filter(log => log.code === 'NATIVE_JAVA_CRASH')).toHaveLength(20);
  });

  it.each(['java_crash', 'anr'] as const)('preserves full %s evidence and the current send time after repeat, retry and restore', async reason => {
    const version = '1.2.3(42)@12345678123412341234123456789abc|start=u|sample=u';
    const action = 'active>background|home>session|heap=critical|age=u';
    const stage = 'trace=available|timeout=input|wait=monitor|owner=matched';
    const phase = 'cpu=100/1000|bg=1|svc=chat|link=online|win=1000|q=0/1|rc=0|retry=1|io=100|to=0';
    const record = {
      ...crash(42), reason, origin: version, scene: action, work: phase, summaryMs: timestampMs + 1000,
      anr: reason === 'anr' ? stage : undefined,
    };
    const first = setup({ platform: 'android', preference: true });
    first.diagnostics.setAuthScope('acct-1');
    await first.diagnostics.start();
    const input = buildNativeCrashDiagnostic(record);
    first.diagnostics.record(input);
    first.diagnostics.record(input);
    first.fetchMock.mockResolvedValueOnce(response(503));
    await first.scheduler.advance(2000);
    const queue = first.queueStorage.values.get(DIAGNOSTIC_QUEUE_STORAGE_KEY)!;
    const storedMeta = JSON.parse(queue).entries[0].event.meta;
    expect(Object.keys(storedMeta)).toHaveLength(12);
    expect(storedMeta.repeatCount).toBe(2);
    first.diagnostics.dispose();

    const acknowledge = vi.fn();
    const retry = setup({ platform: 'android', preference: true, queue, acknowledgeStoredCrashes: acknowledge,
      readStoredCrashes: async () => ({ nativeCrashes: [record], launchJsCrashes: [] }) });
    await retry.scheduler.advance(48 * 3600_000);
    retry.diagnostics.setAuthScope('acct-1');
    await retry.diagnostics.start();
    await flushPromises();
    await retry.diagnostics.sendSnapshot();
    for (const env of [first, retry]) {
      const logs = env.bodies().flatMap(body => body.__logs__).filter(log => log.code === input.code);
      expect(logs).toHaveLength(1);
      const event = JSON.parse(logs[0]!.msg);
      expect(Object.keys(event.meta)).toHaveLength(12);
      expect(event.meta).toMatchObject({
        code: record.id, component: version + '|summary=' + record.summaryMs, reportMs: env.scheduler.now(),
        repeatCount: 2, errorName: record.exceptionClass, reason, status: 1, foreground: false,
        action, phase, kind: reason === 'anr' ? 'anr_frames' : 'java_frames',
        ...(reason === 'anr' ? { stage } : { sizeBucket: record.pssBucket }),
      });
      expect(event.stack).toContain('at app.cindy.Screen.draw(SourceFile:42)');
      expect(logs[0]!.repeatCount).toBe('2');
      expect(event.meta).not.toHaveProperty('source');
      expect(JSON.stringify(event)).not.toContain('private');
    }
    expect(acknowledge).toHaveBeenCalledExactlyOnceWith({ nativeIds: [record.id], jsIds: [] });
    retry.diagnostics.dispose();
  });

  it('rechecks consent after reading native history for a one-shot upload', async () => {
    const env = setup({
      preference: false, platform: 'android',
      readStoredCrashes: async (): Promise<StoredCrashDiagnosticsSnapshot> => {
        env.setPermission('denied');
        return { nativeCrashes: [crash(42)], launchJsCrashes: [] };
      },
    });
    await env.diagnostics.start();
    expect(await env.diagnostics.uploadRecord()).toEqual({ kind: 'consent-required' });
    expect(env.fetchMock).not.toHaveBeenCalled();
  });

  it('sends only exit-time evidence for signal deaths, ANR and native crashes on one-shot upload', async () => {
    const stack = 'native-fault: tid=71 signal=11 code=1\n#0 pc 100 libhermes.so (BuildId: 112233445566778899aabbccddeeff0011223344)';
    const env = setup({
      platform: 'android', preference: false,
      readStoredCrashes: async () => ({ launchJsCrashes: [], nativeCrashes: [
        { ...crash(10), reason: 'signaled', status: 9, exceptionClass: undefined },
        { ...crash(11), reason: 'anr', anr: 'trace=available|timeout=unknown|wait=unknown|owner=unknown', scene: undefined },
        { ...crash(12), reason: 'native_crash', detailTrace: 'native-tombstone-libs: libhermes.so\nprivate' },
        { ...crash(13), reason: 'signaled', status: 11, detailTrace: stack + '\nprivate' },
        { ...crash(14), reason: 'signaled', status: 11, detailTrace: undefined },
        { ...crash(15), reason: 'native_crash', status: 0, detailTrace: stack },
        { ...crash(16), reason: 'signaled', status: 11, detailTrace: 'native-trace: missing' },
        { ...crash(17), reason: 'native_crash', status: 0, detailTrace: 'native-trace: truncated\nnative-tombstone-libs: libhermes.so' },
      ] }),
    });
    await env.diagnostics.start();
    expect((await env.diagnostics.uploadRecord()).kind).toBe('uploaded');
    const logs = env.bodies()[0]!.__logs__.map(log => JSON.parse(log.msg));
    expect(logs[0]).toMatchObject({ code: 'NATIVE_SIGNALED', meta: { status: 9, kind: 'unavailable', action: scene } });
    expect(logs[0]).not.toHaveProperty('stack');
    expect(logs[0].meta.stage).toBe('SIGKILL');
    expect(logs[3]).toMatchObject({ code: 'NATIVE_SIGNALED', stack, meta: { stage: 'SIGSEGV', kind: 'native_frames' } });
    expect(logs[4].meta).toMatchObject({ stage: 'SIGSEGV', kind: 'unavailable' });
    expect(logs[5]).toMatchObject({ code: 'NATIVE_PROCESS_CRASH', stack, meta: { kind: 'native_frames' } });
    expect(logs[6].meta).toMatchObject({ stage: 'SIGSEGV', kind: 'native_trace_missing' });
    expect(logs[6]).not.toHaveProperty('stack');
    expect(logs[7]).toMatchObject({ meta: { kind: 'native_trace_truncated' }, stack: 'native-tombstone-libs: libhermes.so' });
    expect(logs[1].meta).not.toHaveProperty('action');
    expect(logs[1].meta.kind).toBe('anr_frames');
    expect(logs[2]).toMatchObject({ stack: 'native-tombstone-libs: libhermes.so', meta: { kind: 'native_tokens' } });
    expect(JSON.stringify(logs)).not.toMatch(/private|Screen\.kt/);
  });
});

it('encodes resource and ANR evidence from the old process across a two-day delayed upload', async () => {
  const timestampMs = 1_700_000_000_000 - 172_800_000;
  const summaryMs = timestampMs + 5000;
  const origin = `1.2.3(1234)@12345678123412341234123456789abc|start=${timestampMs - 90_000}|sample=${timestampMs - 2000}`;
  const work = 'cpu=1000/5000|bg=15000|svc=chat|link=online|win=5000|q=4/8|rc=2|retry=1|io=100|to=2';
  const anr = 'trace=available|timeout=input|wait=monitor|owner=matched';
  const scene = 'active>background|home>session|heap=low|age=2s';
  const base = { source: 'exit_info' as const, timestampMs, status: 0, foreground: false, pssBucket: '1g+' as const,
    origin, work, scene, summaryMs, autoReported: false };
  const threaded = `${work}|thr=inherit|js=100|by=native|top=75/25`;
  const resource = 'main|cpu=31%|win=300s|bg=601s|limit=25%';
  const env = setup({
    platform: 'android', preference: true, nativeBuildVersion: '9977',
    readStoredCrashes: async () => ({ launchJsCrashes: [], nativeCrashes: [
      { ...base, reason: 'excessive_resource', id: `exit:${timestampMs}:11`, pid: 11, work: threaded, resource },
      { ...base, reason: 'anr', anr, id: `exit:${timestampMs}:12`, pid: 12, resource,
        detailTrace: 'private description\nat app.cindy.Block.waitForWork(Block.kt:21)\nowner: at app.cindy.Work.run(Work.kt:42)\n/data/private' },
      { ...base, reason: 'anr', id: `exit:${timestampMs}:13`, pid: 13, work: 'private', scene: 'private',
        origin: 'private', anr: 'trace=failed|timeout=unknown|wait=unknown|owner=unknown' },
    ] }),
  });
  await env.diagnostics.start();
  env.diagnostics.setAuthScope('acct-1');
  await env.diagnostics.sendSnapshot();
  const logs = env.bodies()[0]!.__logs__.map(log => JSON.parse(log.msg)).filter(event => event.code.startsWith('NATIVE_'));
  expect(logs).toHaveLength(3);
  expect(logs[0]).toMatchObject({ ts: timestampMs, code: 'NATIVE_EXCESSIVE_RESOURCE', meta: {
    phase: threaded, stage: resource, component: `${origin}|summary=${summaryMs}`, action: scene,
    reportMs: env.scheduler.now(), kind: 'unavailable', reason: 'excessive_resource', status: 0, foreground: false,
    code: `exit:${timestampMs}:11`, sizeBucket: '1g+', source: 'exit_info',
  } });
  expect(Object.keys(logs[0].meta)).toHaveLength(12);
  expect(logs[0]).not.toHaveProperty('stack');
  expect(logs[1]).toMatchObject({ code: 'NATIVE_ANR', ts: timestampMs,
    stack: 'at app.cindy.Block.waitForWork(SourceFile:21)\nowner: at app.cindy.Work.run(SourceFile:42)',
    meta: { stage: anr, phase: work, component: `${origin}|summary=${summaryMs}`, reportMs: env.scheduler.now() } });
  expect(logs[2].meta.component).toBe(`unknown|summary=${summaryMs}`);
  expect(logs[2].meta.stage).toContain('trace=failed');
  expect(logs[2].meta).not.toHaveProperty('phase');
  expect(logs[2]).not.toHaveProperty('stack');
  expect(JSON.stringify(logs)).not.toMatch(/private|9977|1\.20\.0|sessions|elapsedMs/);
});

it('discards a crash read started under a previous account without queuing or acknowledging it', async () => {
  let finish!: (stored: StoredCrashDiagnosticsSnapshot) => void;
  const acknowledge = vi.fn();
  const env = setup({
    preference: true, readStoredCrashes: () => new Promise(resolve => { finish = resolve; }),
    acknowledgeStoredCrashes: acknowledge,
  });
  env.diagnostics.setAuthScope('first');
  await env.diagnostics.start();
  await flushPromises();
  env.diagnostics.setAuthScope('second');
  finish({ launchJsCrashes: [], nativeCrashes: [{
    id: 'exit:10:1', pid: 1, reason: 'low_memory', status: 9, timestampMs: 10, source: 'exit_info', autoReported: false,
  }] });
  await flushPromises();
  expect(env.diagnostics.getState().pendingCount).toBe(0);
  expect(acknowledge).not.toHaveBeenCalled();
  expect(env.fetchMock).not.toHaveBeenCalled();
});

it('acknowledges hydrated native crashes flushed before crash sync finishes and prevents stale re-queue', async () => {
  const timestampMs = 1_700_000_000_000 - 10_000;
  const record: StoredCrashDiagnosticsSnapshot['nativeCrashes'][number] = {
    id: `exit:${timestampMs}:20882`,
    source: 'exit_info',
    timestampMs,
    pid: 20882,
    reason: 'anr',
    status: 0,
    foreground: false,
    anr: 'trace=available|timeout=service|wait=idle|owner=unknown|state=native',
    detailTrace: 'at android.os.MessageQueue.nativePollOnce(Native method)',
    autoReported: false,
  };
  const first = setup({
    platform: 'android',
    preference: true,
    readStoredCrashes: async () => ({ nativeCrashes: [record], launchJsCrashes: [] }),
  });
  first.diagnostics.setAuthScope('acct-1');
  await first.diagnostics.start();
  await flushPromises();
  first.fetchMock.mockResolvedValueOnce(response(503));
  await first.scheduler.advance(2000);
  const queue = first.queueStorage.values.get(DIAGNOSTIC_QUEUE_STORAGE_KEY)!;
  first.diagnostics.dispose();

  let resolveSlowRead!: (value: StoredCrashDiagnosticsSnapshot) => void;
  const acknowledge = vi.fn(async () => undefined);
  const second = setup({
    platform: 'android',
    preference: true,
    queue,
    readStoredCrashes: () => new Promise(resolve => { resolveSlowRead = resolve; }),
    acknowledgeStoredCrashes: acknowledge,
  });
  second.diagnostics.setAuthScope('acct-1');
  await second.diagnostics.start();
  await flushPromises();
  second.diagnostics.handleAppStateChange('background');
  await flushPromises();
  expect(acknowledge).toHaveBeenCalledExactlyOnceWith({ nativeIds: [record.id], jsIds: [] });
  resolveSlowRead({ nativeCrashes: [{ ...record, autoReported: false }], launchJsCrashes: [] });
  await flushPromises();
  expect(second.diagnostics.getState().pendingCount).toBe(0);
  expect(second.bodies().flatMap(body => body.__logs__).filter(log => log.code === 'NATIVE_ANR')).toHaveLength(1);
  second.diagnostics.dispose();
});

it('does not acknowledge stored crashes on one-shot upload or after disable/sign-out races', async () => {
  const timestampMs = 1_700_000_000_000 - 5_000;
  const record: StoredCrashDiagnosticsSnapshot['nativeCrashes'][number] = {
    id: `exit:${timestampMs}:30001`,
    source: 'exit_info',
    timestampMs,
    pid: 30001,
    reason: 'anr',
    status: 0,
    foreground: false,
    autoReported: false,
  };
  const oneShotAck = vi.fn(async () => undefined);
  const disabled = setup({
    platform: 'android',
    preference: false,
    readStoredCrashes: async () => ({ nativeCrashes: [record], launchJsCrashes: [] }),
    acknowledgeStoredCrashes: oneShotAck,
  });
  await disabled.diagnostics.start();
  expect((await disabled.diagnostics.uploadRecord()).kind).toBe('uploaded');
  expect(oneShotAck).not.toHaveBeenCalled();
  disabled.diagnostics.dispose();

  let resolveFetch!: (res: DiagnosticFetchResponse) => void;
  const raceAck = vi.fn(async () => undefined);
  const racing = setup({
    platform: 'android',
    preference: true,
    readStoredCrashes: async () => ({ nativeCrashes: [record], launchJsCrashes: [] }),
    acknowledgeStoredCrashes: raceAck,
  });
  racing.fetchMock.mockImplementationOnce(() => new Promise(resolve => { resolveFetch = resolve; }));
  racing.diagnostics.setAuthScope('acct-1');
  await racing.diagnostics.start();
  await flushPromises();
  await racing.scheduler.advance(2000);
  racing.diagnostics.setAuthScope(null);
  resolveFetch(response(200));
  await flushPromises();
  expect(raceAck).not.toHaveBeenCalled();
  racing.diagnostics.dispose();

  let resolveRevokedFetch!: (res: DiagnosticFetchResponse) => void;
  const revokedAck = vi.fn(async () => undefined);
  const revoked = setup({
    platform: 'android',
    preference: true,
    readStoredCrashes: async () => ({ nativeCrashes: [record], launchJsCrashes: [] }),
    acknowledgeStoredCrashes: revokedAck,
  });
  revoked.fetchMock.mockImplementationOnce(() => new Promise(resolve => { resolveRevokedFetch = resolve; }));
  revoked.diagnostics.setAuthScope('acct-1');
  await revoked.diagnostics.start();
  await flushPromises();
  await revoked.scheduler.advance(2000);
  revoked.setPermission('denied');
  revoked.diagnostics.refreshCrashPermission(false);
  resolveRevokedFetch(response(200));
  await flushPromises();
  expect(revokedAck).not.toHaveBeenCalled();
  revoked.diagnostics.dispose();
});

it('backfills disk ack for hydrated launch JS crashes flushed before crash sync and prevents duplicate upload on restart', async () => {
  const timestampMs = 1_700_000_000_000 - 8_000;
  const storedJs: StoredCrashDiagnosticsSnapshot['launchJsCrashes'] = [{
    id: `launch-js:${timestampMs}:uncaught:Error:12:4`,
    timestampMs,
    kind: 'uncaught',
    name: 'Error',
    line1: 12,
    column1: 4,
    autoReported: false,
  }];
  const first = setup({
    platform: 'android',
    preference: true,
    readStoredCrashes: async () => ({ nativeCrashes: [], launchJsCrashes: storedJs.map(item => ({ ...item })) }),
  });
  first.diagnostics.setAuthScope('acct-1');
  await first.diagnostics.start();
  await flushPromises();
  first.fetchMock.mockResolvedValueOnce(response(503));
  await first.scheduler.advance(2000);
  const queue = first.queueStorage.values.get(DIAGNOSTIC_QUEUE_STORAGE_KEY)!;
  first.diagnostics.dispose();

  let resolveSlowRead!: (value: StoredCrashDiagnosticsSnapshot) => void;
  const acknowledge = vi.fn(async (ids: { nativeIds?: string[]; jsIds?: string[] }) => {
    for (const item of storedJs) {
      if (ids.jsIds?.includes(item.id)) item.autoReported = true;
    }
  });
  const second = setup({
    platform: 'android',
    preference: true,
    queue,
    readStoredCrashes: () => new Promise(resolve => { resolveSlowRead = resolve; }),
    acknowledgeStoredCrashes: acknowledge,
  });
  second.diagnostics.setAuthScope('acct-1');
  await second.diagnostics.start();
  await flushPromises();
  second.diagnostics.handleAppStateChange('background');
  await flushPromises();
  expect(acknowledge).not.toHaveBeenCalled();
  expect(second.bodies().flatMap(body => body.__logs__).filter(log => log.code === 'JS_LAUNCH_UNCAUGHT_ERROR')).toHaveLength(1);
  resolveSlowRead({ nativeCrashes: [], launchJsCrashes: storedJs.map(item => ({ ...item })) });
  await flushPromises();
  expect(acknowledge).toHaveBeenCalledExactlyOnceWith({ nativeIds: [], jsIds: [storedJs[0]!.id] });
  expect(storedJs[0]!.autoReported).toBe(true);
  expect(second.diagnostics.getState().pendingCount).toBe(0);
  const queueAfterSecond = second.queueStorage.values.get(DIAGNOSTIC_QUEUE_STORAGE_KEY);
  second.diagnostics.dispose();

  const third = setup({
    platform: 'android',
    preference: true,
    queue: queueAfterSecond,
    readStoredCrashes: async () => ({ nativeCrashes: [], launchJsCrashes: storedJs.map(item => ({ ...item })) }),
    acknowledgeStoredCrashes: acknowledge,
  });
  third.diagnostics.setAuthScope('acct-1');
  await third.diagnostics.start();
  await flushPromises();
  expect(third.diagnostics.getState().pendingCount).toBe(0);
  expect(third.fetchMock).not.toHaveBeenCalled();
  third.diagnostics.dispose();
});

it.each([
  ['render', 'JS_RENDER_ERROR'],
  ['uncaught', 'JS_UNCAUGHT_ERROR'],
] as const)(
  'backfills disk ack for hydrated runtime-stage %s JS crashes flushed before crash sync and prevents duplicate upload on restart',
  async (kind, expectedCode) => {
    const timestampMs = 1_700_000_000_000 - 8_000;
    const storedJs: StoredCrashDiagnosticsSnapshot['launchJsCrashes'] = [{
      id: `launch-js:${timestampMs}:${kind}:RangeError:12:4`,
      timestampMs,
      kind,
      name: 'RangeError',
      stage: 'runtime',
      reason: 'invalid_time_value',
      line1: 12,
      column1: 4,
      autoReported: false,
    }];
    const first = setup({
      platform: 'android',
      preference: true,
      readStoredCrashes: async () => ({ nativeCrashes: [], launchJsCrashes: storedJs.map(item => ({ ...item })) }),
    });
    first.diagnostics.setAuthScope('acct-1');
    await first.diagnostics.start();
    await flushPromises();
    first.fetchMock.mockResolvedValueOnce(response(503));
    await first.scheduler.advance(2000);
    const queue = first.queueStorage.values.get(DIAGNOSTIC_QUEUE_STORAGE_KEY)!;
    first.diagnostics.dispose();

    let resolveSlowRead!: (value: StoredCrashDiagnosticsSnapshot) => void;
    const acknowledge = vi.fn(async (ids: { nativeIds?: string[]; jsIds?: string[] }) => {
      for (const item of storedJs) {
        if (ids.jsIds?.includes(item.id)) item.autoReported = true;
      }
    });
    const second = setup({
      platform: 'android',
      preference: true,
      queue,
      readStoredCrashes: () => new Promise(resolve => { resolveSlowRead = resolve; }),
      acknowledgeStoredCrashes: acknowledge,
    });
    second.diagnostics.setAuthScope('acct-1');
    await second.diagnostics.start();
    await flushPromises();
    second.diagnostics.handleAppStateChange('background');
    await flushPromises();
    expect(acknowledge).not.toHaveBeenCalled();
    expect(second.bodies().flatMap(body => body.__logs__).filter(log => log.code === expectedCode)).toHaveLength(1);
    resolveSlowRead({ nativeCrashes: [], launchJsCrashes: storedJs.map(item => ({ ...item })) });
    await flushPromises();
    expect(acknowledge).toHaveBeenCalledExactlyOnceWith({ nativeIds: [], jsIds: [storedJs[0]!.id] });
    expect(storedJs[0]!.autoReported).toBe(true);
    expect(second.diagnostics.getState().pendingCount).toBe(0);
    await second.scheduler.advance(2000);
    expect(second.bodies().flatMap(body => body.__logs__).filter(log => log.code === expectedCode)).toHaveLength(1);
    const queueAfterSecond = second.queueStorage.values.get(DIAGNOSTIC_QUEUE_STORAGE_KEY);
    second.diagnostics.dispose();

    const third = setup({
      platform: 'android',
      preference: true,
      queue: queueAfterSecond,
      readStoredCrashes: async () => ({ nativeCrashes: [], launchJsCrashes: storedJs.map(item => ({ ...item })) }),
      acknowledgeStoredCrashes: acknowledge,
    });
    third.diagnostics.setAuthScope('acct-1');
    await third.diagnostics.start();
    await flushPromises();
    expect(third.diagnostics.getState().pendingCount).toBe(0);
    expect(third.fetchMock).not.toHaveBeenCalled();
    third.diagnostics.dispose();
  },
);

it('retries unpersisted disk ack on subsequent sync in the same session without re-uploading', async () => {
  const timestampMs = 1_700_000_000_000 - 6_000;
  const storedNative: StoredCrashDiagnosticsSnapshot['nativeCrashes'] = [{
    id: `exit:${timestampMs}:40001`,
    source: 'exit_info',
    timestampMs,
    pid: 40001,
    reason: 'anr',
    status: 0,
    foreground: false,
    autoReported: false,
  }];
  const storedJs: StoredCrashDiagnosticsSnapshot['launchJsCrashes'] = [{
    id: `launch-js:${timestampMs}:render:TypeError:3:9`,
    timestampMs,
    kind: 'render',
    name: 'TypeError',
    line1: 3,
    column1: 9,
    autoReported: false,
  }];
  let ackCalls = 0;
  const acknowledge = vi.fn(async (ids: { nativeIds?: string[]; jsIds?: string[] }) => {
    ackCalls += 1;
    if (ackCalls === 1) throw new Error('disk busy');
    if (ackCalls === 2) return;
    for (const item of storedNative) if (ids.nativeIds?.includes(item.id)) item.autoReported = true;
    for (const item of storedJs) if (ids.jsIds?.includes(item.id)) item.autoReported = true;
  });
  const env = setup({
    platform: 'android',
    preference: true,
    readStoredCrashes: async () => ({
      nativeCrashes: storedNative.map(item => ({ ...item })),
      launchJsCrashes: storedJs.map(item => ({ ...item })),
    }),
    acknowledgeStoredCrashes: acknowledge,
  });
  env.diagnostics.setAuthScope('acct-1');
  await env.diagnostics.start();
  await flushPromises();
  await env.scheduler.advance(2000);
  expect(acknowledge).toHaveBeenCalledTimes(1);
  expect(storedNative[0]!.autoReported).toBe(false);
  expect(storedJs[0]!.autoReported).toBe(false);

  env.diagnostics.refreshCrashPermission(true);
  await flushPromises();
  expect(acknowledge).toHaveBeenCalledTimes(2);
  expect(acknowledge).toHaveBeenLastCalledWith({ nativeIds: [storedNative[0]!.id], jsIds: [storedJs[0]!.id] });
  expect(storedNative[0]!.autoReported).toBe(false);
  expect(env.diagnostics.getState().pendingCount).toBe(0);

  env.diagnostics.refreshCrashPermission(true);
  await flushPromises();
  expect(acknowledge).toHaveBeenCalledTimes(3);
  expect(acknowledge).toHaveBeenLastCalledWith({ nativeIds: [storedNative[0]!.id], jsIds: [storedJs[0]!.id] });
  expect(storedNative[0]!.autoReported).toBe(true);
  expect(storedJs[0]!.autoReported).toBe(true);

  env.diagnostics.refreshCrashPermission(true);
  await flushPromises();
  expect(acknowledge).toHaveBeenCalledTimes(3);
  const uploadedCodes = env.bodies().flatMap(body => body.__logs__).map(log => log.code);
  expect(uploadedCodes).toEqual(['NATIVE_ANR', 'JS_LAUNCH_RENDER_ERROR']);
  env.diagnostics.dispose();
});

it('still acknowledges and avoids duplicate upload when permission refreshes or anonymous signs in mid-upload', async () => {
  const timestampMs = 1_700_000_000_000 - 4_000;

  const nativePermission: StoredCrashDiagnosticsSnapshot['nativeCrashes'] = [{
    id: `exit:${timestampMs}:50001`,
    source: 'exit_info',
    timestampMs,
    pid: 50001,
    reason: 'anr',
    status: 0,
    foreground: false,
    autoReported: false,
  }];
  let resolvePermFetch!: (res: DiagnosticFetchResponse) => void;
  const permAck = vi.fn(async (ids: { nativeIds?: string[] }) => {
    for (const item of nativePermission) if (ids.nativeIds?.includes(item.id)) item.autoReported = true;
  });
  const permEnv = setup({
    platform: 'android',
    preference: true,
    readStoredCrashes: async () => ({ nativeCrashes: nativePermission.map(item => ({ ...item })), launchJsCrashes: [] }),
    acknowledgeStoredCrashes: permAck,
  });
  permEnv.fetchMock.mockImplementationOnce(() => new Promise(resolve => { resolvePermFetch = resolve; }));
  permEnv.diagnostics.setAuthScope('acct-1');
  await permEnv.diagnostics.start();
  await flushPromises();
  await permEnv.scheduler.advance(2000);
  permEnv.diagnostics.refreshCrashPermission(true);
  await flushPromises();
  resolvePermFetch(response(200));
  await flushPromises();
  await permEnv.scheduler.advance(2000);
  expect(permAck).toHaveBeenCalledExactlyOnceWith({ nativeIds: [nativePermission[0]!.id], jsIds: [] });
  expect(nativePermission[0]!.autoReported).toBe(true);
  expect(permEnv.bodies().flatMap(body => body.__logs__).filter(log => log.code === 'NATIVE_ANR')).toHaveLength(1);
  permEnv.diagnostics.dispose();

  const nativeSignIn: StoredCrashDiagnosticsSnapshot['nativeCrashes'] = [{
    id: `exit:${timestampMs}:50002`,
    source: 'exit_info',
    timestampMs,
    pid: 50002,
    reason: 'anr',
    status: 0,
    foreground: false,
    autoReported: false,
  }];
  let resolveSignInFetch!: (res: DiagnosticFetchResponse) => void;
  const signInAck = vi.fn(async (ids: { nativeIds?: string[] }) => {
    for (const item of nativeSignIn) if (ids.nativeIds?.includes(item.id)) item.autoReported = true;
  });
  const signInEnv = setup({
    platform: 'android',
    preference: true,
    readStoredCrashes: async () => ({ nativeCrashes: nativeSignIn.map(item => ({ ...item })), launchJsCrashes: [] }),
    acknowledgeStoredCrashes: signInAck,
  });
  signInEnv.fetchMock.mockImplementationOnce(() => new Promise(resolve => { resolveSignInFetch = resolve; }));
  signInEnv.diagnostics.setAuthScope(null);
  await signInEnv.diagnostics.start();
  await flushPromises();
  await signInEnv.scheduler.advance(2000);
  signInEnv.diagnostics.setAuthScope('acct-1');
  await flushPromises();
  resolveSignInFetch(response(200));
  await flushPromises();
  await signInEnv.scheduler.advance(2000);
  expect(signInAck).toHaveBeenCalledExactlyOnceWith({ nativeIds: [nativeSignIn[0]!.id], jsIds: [] });
  expect(nativeSignIn[0]!.autoReported).toBe(true);
  expect(signInEnv.bodies().flatMap(body => body.__logs__).filter(log => log.code === 'NATIVE_ANR')).toHaveLength(1);
  signInEnv.diagnostics.dispose();
});

it('attaches processClass into meta.stage within the 12-key budget for low_memory, signaled, and native_crash', async () => {
  const timestampMs = 1_700_000_000_000 - 30_000;
  const summaryMs = timestampMs + 2_000;
  const origin = `1.2.3(98)@embedded|start=${timestampMs - 40_000}|sample=${timestampMs - 1_000}`;
  const work = 'cpu=1000/5000|bg=0|svc=chat|link=online|win=5000|q=0/0|rc=0|retry=0|io=10|to=0';
  const scene = 'active|session|heap=low|age=1s';
  const base = {
    source: 'exit_info' as const,
    timestampMs,
    foreground: true,
    pssBucket: '256m-512m' as const,
    origin,
    work,
    scene,
    summaryMs,
    autoReported: false,
  };
  const env = setup({
    platform: 'android',
    preference: true,
    readStoredCrashes: async () => ({
      launchJsCrashes: [],
      nativeCrashes: [
        { ...base, id: `exit:${timestampMs}:61001`, pid: 61001, reason: 'low_memory', status: 9, foreground: false, processClass: 'webview' },
        { ...base, id: `exit:${timestampMs}:61002`, pid: 61002, reason: 'signaled', status: 11, processClass: 'main', detailTrace: 'native-trace: missing' },
        { ...base, id: `exit:${timestampMs}:61003`, pid: 61003, reason: 'signaled', status: 9, processClass: 'webview' },
        { ...base, id: `exit:${timestampMs}:61004`, pid: 61004, reason: 'native_crash', status: 11, processClass: 'other' },
      ],
    }),
  });
  await env.diagnostics.start();
  env.diagnostics.setAuthScope('acct-1');
  await env.diagnostics.sendSnapshot();
  const logs = env.bodies()[0]!.__logs__.map(log => JSON.parse(log.msg)).filter(event => event.code.startsWith('NATIVE_'));
  expect(logs).toHaveLength(4);
  expect(logs[0].meta.stage).toBe('process=webview');
  expect(logs[1].meta.stage).toBe('SIGSEGV|process=main');
  expect(logs[2].meta.stage).toBe('SIGKILL|process=webview');
  expect(logs[3].meta.stage).toBe('process=other');
  for (const log of logs) expect(Object.keys(log.meta).length).toBeLessThanOrEqual(12);
  env.diagnostics.dispose();
});

it('reports delayed trace backfill once as info NATIVE_EXIT_TRACE without double-counting the crash or losing traces across 503 slow-read races', async () => {
  const timestampMs = 1_700_000_000_000 - 120_000;
  const stack = 'native-fault: tid=62001 signal=11 code=1\n#0 pc 100 libhermes.so (BuildId: 1122334455667788)';
  const id = `exit:${timestampMs}:62001`;
  const missingRecord: StoredCrashDiagnosticsSnapshot['nativeCrashes'][number] = {
    id,
    source: 'exit_info',
    timestampMs,
    pid: 62001,
    reason: 'signaled',
    status: 11,
    foreground: true,
    processClass: 'main',
    detailTrace: 'native-trace: missing',
    autoReported: false,
  };

  const first = setup({
    platform: 'android',
    preference: true,
    readStoredCrashes: async () => ({ nativeCrashes: [missingRecord], launchJsCrashes: [] }),
  });
  first.diagnostics.setAuthScope('acct-1');
  await first.diagnostics.start();
  await flushPromises();
  first.fetchMock.mockResolvedValueOnce(response(503));
  await first.scheduler.advance(2000);
  const queue = first.queueStorage.values.get(DIAGNOSTIC_QUEUE_STORAGE_KEY)!;
  first.diagnostics.dispose();

  let resolveSlowRead!: (value: StoredCrashDiagnosticsSnapshot) => void;
  const ackCalls: string[][] = [];
  const acknowledge = vi.fn(async (ids: { nativeIds?: string[] }) => {
    ackCalls.push([...(ids.nativeIds ?? [])]);
  });
  const second = setup({
    platform: 'android',
    preference: true,
    queue,
    readStoredCrashes: () => new Promise(resolve => { resolveSlowRead = resolve; }),
    acknowledgeStoredCrashes: acknowledge,
  });
  second.diagnostics.setAuthScope('acct-1');
  await second.diagnostics.start();
  await flushPromises();
  second.diagnostics.handleAppStateChange('background');
  await flushPromises();
  expect(ackCalls[0]).toEqual([id, `missing:${id}`]);

  resolveSlowRead({
    nativeCrashes: [{ ...missingRecord, detailTrace: stack, autoReported: false }],
    launchJsCrashes: [],
  });
  await flushPromises();
  await second.scheduler.advance(30_000);
  await flushPromises();

  const allLogs = second.bodies().flatMap(body => body.__logs__).map(log => JSON.parse(log.msg));
  const crashEvents = allLogs.filter(event => event.message === 'android process exit');
  const backfillEvents = allLogs.filter(event => event.code === 'NATIVE_EXIT_TRACE');
  expect(crashEvents).toHaveLength(1);
  expect(backfillEvents).toHaveLength(1);
  expect(backfillEvents[0]).toMatchObject({
    level: 'info',
    code: 'NATIVE_EXIT_TRACE',
    message: 'android process exit trace',
    stack,
    meta: {
      reason: 'signaled',
      status: 11,
      code: id,
      kind: 'native_frames',
      stage: 'SIGSEGV|process=main',
    },
  });
  expect(ackCalls.flat()).toContain(`trace:${id}`);
  second.diagnostics.dispose();
});

it('does not double-emit NATIVE_EXIT_TRACE during manual uploadRecord when auto-diagnostics is enabled and acknowledges trace backfill', async () => {
  const timestampMs = 1_700_000_000_000 - 180_000;
  const stack = 'native-fault: tid=63001 signal=11 code=1\n#0 pc 100 libhermes.so (BuildId: aabbccdd)';
  const id = `exit:${timestampMs}:63001`;
  let tracePending = false;
  let detailTrace = 'native-trace: missing';
  let reads = 0;
  const acknowledge = vi.fn(async (ids: { nativeIds?: string[] }) => {
    if (ids.nativeIds?.includes(`trace:${id}`)) tracePending = false;
  });
  const env = setup({
    platform: 'android',
    preference: true,
    readStoredCrashes: async () => {
      reads += 1;
      if (reads === 2) {
        detailTrace = stack;
        tracePending = true;
      }
      return {
        launchJsCrashes: [],
        nativeCrashes: [{
          id,
          source: 'exit_info',
          timestampMs,
          pid: 63001,
          reason: 'signaled',
          status: 11,
          foreground: true,
          processClass: 'main',
          detailTrace,
          autoReported: true,
          tracePendingReport: tracePending,
        }],
      };
    },
    acknowledgeStoredCrashes: acknowledge,
  });
  env.diagnostics.setAuthScope('acct-1');
  await env.diagnostics.start();
  await flushPromises();
  expect((await env.diagnostics.uploadRecord()).kind).toBe('uploaded');
  await flushPromises();
  const logs = env.bodies().flatMap(body => body.__logs__).map(log => JSON.parse(log.msg));
  expect(logs.filter(event => event.code === 'NATIVE_EXIT_TRACE')).toHaveLength(0);
  expect(logs.filter(event => event.code === 'NATIVE_SIGNALED')).toHaveLength(1);
  expect(tracePending).toBe(false);
  expect(acknowledge).toHaveBeenCalledWith({ nativeIds: [id, `trace:${id}`], jsIds: [] });
  env.diagnostics.dispose();
});

it('acknowledges hydrated NATIVE_EXIT_TRACE without touching main crash autoReported ack', async () => {
  const timestampMs = 1_700_000_000_000 - 90_000;
  const stack = 'native-fault: tid=64001 signal=11 code=1\n#0 pc 100 libhermes.so (BuildId: aabbccdd)';
  const id = `exit:${timestampMs}:64001`;
  const record: StoredCrashDiagnosticsSnapshot['nativeCrashes'][number] = {
    id,
    source: 'exit_info',
    timestampMs,
    pid: 64001,
    reason: 'signaled',
    status: 11,
    foreground: true,
    detailTrace: stack,
    autoReported: true,
    tracePendingReport: true,
  };
  const first = setup({
    platform: 'android',
    preference: true,
    readStoredCrashes: async () => ({ nativeCrashes: [record], launchJsCrashes: [] }),
  });
  first.diagnostics.setAuthScope('acct-1');
  await first.diagnostics.start();
  await flushPromises();
  first.fetchMock.mockResolvedValueOnce(response(503));
  await first.scheduler.advance(30_000);
  const queue = first.queueStorage.values.get(DIAGNOSTIC_QUEUE_STORAGE_KEY)!;
  first.diagnostics.dispose();

  const acknowledge = vi.fn(async () => undefined);
  const second = setup({
    platform: 'android',
    preference: true,
    queue,
    readStoredCrashes: async () => ({ nativeCrashes: [record], launchJsCrashes: [] }),
    acknowledgeStoredCrashes: acknowledge,
  });
  second.diagnostics.setAuthScope('acct-1');
  await second.diagnostics.start();
  await flushPromises();
  second.diagnostics.handleAppStateChange('background');
  await flushPromises();
  expect(acknowledge).toHaveBeenCalledExactlyOnceWith({ nativeIds: [`trace:${id}`], jsIds: [] });
  const logs = second.bodies().flatMap(body => body.__logs__).map(log => JSON.parse(log.msg));
  expect(logs.filter(event => event.code === 'NATIVE_EXIT_TRACE')).toHaveLength(1);
  expect(logs.filter(event => event.code === 'NATIVE_SIGNALED')).toHaveLength(0);
  second.diagnostics.dispose();
});

it('uploads NATIVE_EXIT_TRACE during manual uploadRecord when a queued missing-trace exit resolves on retry', async () => {
  const timestampMs = 1_700_000_000_000 - 150_000;
  const stack = 'native-fault: tid=65001 signal=11 code=1\n#0 pc 100 libhermes.so (BuildId: aabbccdd)';
  const id = `exit:${timestampMs}:65001`;
  let detailTrace = 'native-trace: missing';
  let reads = 0;
  const ackCalls: string[][] = [];
  const acknowledge = vi.fn(async (ids: { nativeIds?: string[] }) => {
    ackCalls.push([...(ids.nativeIds ?? [])]);
  });
  const env = setup({
    platform: 'android',
    preference: true,
    readStoredCrashes: async () => {
      reads += 1;
      if (reads >= 2) detailTrace = stack;
      return {
        launchJsCrashes: [],
        nativeCrashes: [{
          id,
          source: 'exit_info',
          timestampMs,
          pid: 65001,
          reason: 'signaled',
          status: 11,
          foreground: true,
          processClass: 'main',
          detailTrace,
          autoReported: false,
        }],
      };
    },
    acknowledgeStoredCrashes: acknowledge,
  });
  env.diagnostics.setAuthScope('acct-1');
  await env.diagnostics.start();
  await flushPromises();
  env.fetchMock.mockResolvedValueOnce(response(503));
  await env.scheduler.advance(2000);
  await flushPromises();

  expect((await env.diagnostics.uploadRecord()).kind).toBe('uploaded');
  await flushPromises();

  const logs = env.bodies().slice(1).flatMap(body => body.__logs__).map(log => JSON.parse(log.msg));
  expect(logs.filter(event => event.code === 'NATIVE_SIGNALED')).toHaveLength(1);
  expect(logs.filter(event => event.code === 'NATIVE_EXIT_TRACE')).toHaveLength(1);
  expect(logs.find(event => event.code === 'NATIVE_EXIT_TRACE')).toMatchObject({
    level: 'info',
    message: 'android process exit trace',
    stack,
    meta: { code: id, kind: 'native_frames' },
  });
  const flatAcks = ackCalls.flat();
  expect(flatAcks).toContain(id);
  expect(flatAcks).toContain(`missing:${id}`);
  expect(flatAcks).toContain(`trace:${id}`);
  env.diagnostics.dispose();
});

describe('Android foreground trace retry', () => {
  const start = 1_700_000_000_000;
  const id = 'exit:1699999998000:42';
  const missing = {
    id, source: 'exit_info', timestampMs: start - 2000, pid: 42, reason: 'signaled', status: 11,
    detailTrace: 'native-trace: missing', traceRetryAtMs: start + 60_000, autoReported: false,
  };
  async function launch(options: Parameters<typeof setup>[0] = {}, rows: object[] = [missing]) {
    let records = rows;
    const read = vi.fn(async (): Promise<StoredCrashDiagnosticsSnapshot> => ({
      nativeCrashes: parseNativeCrashRecords(JSON.stringify(records), start), launchJsCrashes: [],
    }));
    const acknowledge = vi.fn(async (_ids: { nativeIds?: string[] }) => {});
    const env = setup({
      platform: 'android', preference: true, readStoredCrashes: read, acknowledgeStoredCrashes: acknowledge, ...options,
    });
    env.diagnostics.setAuthScope('first');
    await env.diagnostics.start();
    await flushPromises();
    await env.scheduler.advance(2000);
    function resume() {
      env.diagnostics.handleAppStateChange('background');
      env.diagnostics.handleAppStateChange('active');
    }
    return { ...env, read, acknowledge, resume, replace: (next: object[]) => { records = next; } };
  }

  it.each([
    'native-fault: tid=42 signal=11 code=1\n#0 pc 100 libhermes.so (BuildId: aabbccdd)',
    'native-trace: invalid_wire',
  ])('automatically backfills once in the same process for %s', async detailTrace => {
    const env = await launch();
    expect(env.read).toHaveBeenCalledTimes(1);
    await env.scheduler.advance(57_999);
    expect(env.read).toHaveBeenCalledTimes(1);
    env.replace([{ ...missing, traceRetryAtMs: undefined, detailTrace, tracePendingReport: true, autoReported: true }]);
    await env.scheduler.advance(60_000);
    expect(env.read).toHaveBeenCalledTimes(2);
    await env.scheduler.advance(30_000);
    env.resume();
    await env.scheduler.advance(180_000);
    expect(env.read).toHaveBeenCalledTimes(2);
    const logs = env.bodies().flatMap(body => body.__logs__).map(log => JSON.parse(log.msg));
    expect(logs.filter(event => event.code === 'NATIVE_SIGNALED')).toHaveLength(1);
    const traces = logs.filter(event => event.code === 'NATIVE_EXIT_TRACE');
    expect(traces).toHaveLength(1);
    expect(traces[0].meta).toMatchObject({ code: id, kind: detailTrace.includes('invalid') ? 'native_trace_invalid_wire' : 'native_frames' });
    expect(env.acknowledge).toHaveBeenCalledWith({ nativeIds: ['trace:' + id], jsIds: [] });
    env.diagnostics.dispose();
  });

  it('checks due time on resume, throttles rapid transitions and never polls', async () => {
    const env = await launch();
    env.resume();
    await env.scheduler.advance(55_000);
    expect(env.read).toHaveBeenCalledTimes(1);
    env.diagnostics.handleAppStateChange('background');
    await env.scheduler.advance(180_000);
    expect(env.read).toHaveBeenCalledTimes(1);
    env.diagnostics.handleAppStateChange('active');
    await flushPromises();
    expect(env.read).toHaveBeenCalledTimes(2);
    for (let i = 0; i < 5; i++) {
      env.resume();
      await flushPromises();
    }
    expect(env.read).toHaveBeenCalledTimes(2);
    await env.scheduler.advance(180_000);
    const count = env.read.mock.calls.length;
    await env.scheduler.advance(180_000);
    expect(env.read).toHaveBeenCalledTimes(count);
    env.diagnostics.dispose();
  });

  it('rechecks foreground after asynchronous permission and preserves remaining retries on resume', async () => {
    let release!: (permission: DiagnosticUploadPermission) => void;
    let pause = false;
    const env = await launch({
      readUploadPermission: () => pause
        ? new Promise(resolve => { release = resolve; })
        : Promise.resolve('allowed'),
    });
    pause = true;
    await env.scheduler.advance(150_000);
    env.diagnostics.handleAppStateChange('background');
    pause = false;
    release('allowed');
    await flushPromises();
    expect(env.read).toHaveBeenCalledTimes(1);
    env.diagnostics.handleAppStateChange('active');
    await flushPromises();
    expect(env.read).toHaveBeenCalledTimes(2);
    await env.scheduler.advance(300_000);
    expect(env.read).toHaveBeenCalledTimes(2);
    env.resume();
    await flushPromises();
    expect(env.read).toHaveBeenCalledTimes(2);
    env.diagnostics.dispose();
  });

  it.each(['throw', 'native'])('recovers once from a failed due read (%s) and stops on an empty history', async mode => {
    const env = await launch();
    if (mode === 'throw') env.read.mockRejectedValueOnce(new Error('read failed'));
    else env.read.mockResolvedValueOnce({ nativeReadFailed: true, nativeCrashes: [], launchJsCrashes: [] });
    await env.scheduler.advance(58_000);
    env.replace([]);
    await env.scheduler.advance(59_999);
    expect(env.read).toHaveBeenCalledTimes(2);
    await env.scheduler.advance(1);
    expect(env.read).toHaveBeenCalledTimes(3);
    env.resume();
    await env.scheduler.advance(180_000);
    expect(env.read).toHaveBeenCalledTimes(3);
    env.diagnostics.dispose();
  });

  it('keeps the original deadline when the second manual snapshot read fails', async () => {
    const env = await launch();
    env.read.mockResolvedValueOnce({ nativeCrashes: parseNativeCrashRecords([missing], start), launchJsCrashes: [] })
      .mockRejectedValueOnce(new Error('read failed'));
    await env.diagnostics.uploadRecord();
    await env.scheduler.advance(57_999);
    expect(env.read).toHaveBeenCalledTimes(3);
    await env.scheduler.advance(1);
    expect(env.read).toHaveBeenCalledTimes(4);
    env.diagnostics.dispose();
  });

  it.each(['unknown', 'allowed', 'revoked'] as const)('settles a timer absorbed by an ongoing sync (%s)', async mode => {
    const permission = vi.fn(async (): Promise<DiagnosticUploadPermission> => 'allowed');
    const env = await launch({ readUploadPermission: permission });
    let release!: (value: DiagnosticUploadPermission) => void;
    permission.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    await env.diagnostics.setUserEnabled(true);
    await env.scheduler.advance(58_000);
    expect(env.read).toHaveBeenCalledTimes(1);
    if (mode === 'revoked') env.diagnostics.refreshCrashPermission(false);
    env.replace([{ ...missing, autoReported: true, tracePendingReport: true, traceRetryAtMs: undefined,
      detailTrace: 'native-trace: no_frames' }]);
    release(mode === 'allowed' ? 'allowed' : 'unknown');
    await flushPromises();
    await env.scheduler.advance(59_999);
    expect(env.read).toHaveBeenCalledTimes(mode === 'allowed' ? 2 : 1);
    await env.scheduler.advance(1);
    await env.scheduler.advance(180_000);
    expect(env.read).toHaveBeenCalledTimes(mode === 'revoked' ? 1 : 2);
    const logs = env.bodies().flatMap(body => body.__logs__).map(log => JSON.parse(log.msg));
    expect(logs.filter(event => event.code === 'NATIVE_EXIT_TRACE')).toHaveLength(mode === 'revoked' ? 0 : 1);
    env.diagnostics.dispose();
  });

  it('runs a newly due check once after the previous sync finishes acknowledging records', async () => {
    const env = await launch();
    let release!: () => void;
    env.acknowledge.mockImplementationOnce(() => new Promise<void>(resolve => { release = resolve; }));
    await env.diagnostics.setUserEnabled(true);
    await flushPromises();
    await env.scheduler.advance(58_000);
    expect(env.read).toHaveBeenCalledTimes(2);
    env.replace([]);
    release();
    await flushPromises();
    await env.scheduler.advance(0);
    expect(env.read).toHaveBeenCalledTimes(3);
    env.diagnostics.dispose();
  });

  it.each(['unknown', 'failure'])('bounds consecutive %s checks until the next foreground transition', async mode => {
    const permission = vi.fn(async (): Promise<DiagnosticUploadPermission> => 'allowed');
    const env = await launch({ readUploadPermission: permission });
    permission.mockClear();
    if (mode === 'unknown') permission.mockResolvedValue('unknown');
    else env.read.mockRejectedValueOnce(new Error('failed')).mockRejectedValueOnce(new Error('failed again'));
    await env.scheduler.advance(58_000);
    await env.scheduler.advance(60_000);
    await env.scheduler.advance(180_000);
    expect(permission).toHaveBeenCalledTimes(mode === 'unknown' ? 2 : 4);
    const count = mode === 'unknown' ? 1 : 3;
    expect(env.read).toHaveBeenCalledTimes(count);
    permission.mockResolvedValue('allowed');
    env.resume();
    await flushPromises();
    expect(env.read).toHaveBeenCalledTimes(count + 1);
    env.diagnostics.dispose();
  });

  it('uses each native deadline to reach the third opportunity without polling past the budget', async () => {
    const env = await launch();
    const stack = 'native-fault: tid=42 signal=11 code=1\n#0 pc 100 libhermes.so (BuildId: aabbccdd)';
    for (let attempt = 1; attempt <= 3; attempt++) {
      const next = attempt < 3
        ? { traceRetryAtMs: start + (attempt + 1) * 60_000 }
        : { traceRetryAtMs: undefined, detailTrace: stack, tracePendingReport: true };
      env.replace([{ ...missing, ...next, autoReported: true }]);
      await env.scheduler.advance(attempt === 1 ? 57_999 : 59_999);
      expect(env.read).toHaveBeenCalledTimes(attempt);
      await env.scheduler.advance(1);
      expect(env.read).toHaveBeenCalledTimes(attempt + 1);
    }
    await env.scheduler.advance(300_000);
    expect(env.read).toHaveBeenCalledTimes(4);
    const events = env.bodies().flatMap(body => body.__logs__).map(log => JSON.parse(log.msg));
    expect(events.filter(event => event.code === 'NATIVE_EXIT_TRACE')).toMatchObject([{ stack }]);
    env.diagnostics.dispose();
  });

  it.each(['late timer', 'resume', 'stale native deadline'])('delivers the retained failure at window end on %s', async mode => {
    const row = { ...missing, timestampMs: start - 72 * 3600_000 + 70_000 };
    const env = await launch({}, [row]);
    if (mode === 'resume') env.diagnostics.handleAppStateChange('background');
    if (mode === 'stale native deadline') {
      await env.scheduler.advance(58_000);
      expect(env.read).toHaveBeenCalledTimes(2);
    }
    env.replace([{ ...row, traceRetryAtMs: undefined, autoReported: true, tracePendingReport: true,
      detailTrace: 'native-trace: invalid_gzip' }]);
    await env.scheduler.advance(70_001);
    if (mode === 'resume') {
      expect(env.read).toHaveBeenCalledTimes(1);
      env.diagnostics.handleAppStateChange('active');
      await flushPromises();
    }
    await env.scheduler.advance(30_000);
    const logs = env.bodies().flatMap(body => body.__logs__).map(log => JSON.parse(log.msg));
    expect(logs.filter(event => event.code === 'NATIVE_EXIT_TRACE')).toMatchObject([{ meta: { kind: 'native_trace_invalid_gzip' } }]);
    env.diagnostics.dispose();
  });

  it('reschedules the native deadline after a wall clock rollback', async () => {
    const env = await launch();
    env.scheduler.shiftClock(-120_000);
    await env.scheduler.advance(150_000);
    expect(env.read).toHaveBeenCalledTimes(1);
    await env.scheduler.advance(28_000);
    expect(env.read).toHaveBeenCalledTimes(2);
    env.diagnostics.dispose();
  });

  it('does not reset the recheck budget when the clock rolls back during permission lookup', async () => {
    const permission = vi.fn(async (): Promise<DiagnosticUploadPermission> => 'allowed');
    const env = await launch({ readUploadPermission: permission });
    permission.mockClear().mockResolvedValue('unknown').mockResolvedValueOnce('unknown')
      .mockImplementationOnce(async () => {
        env.scheduler.shiftClock(-70_000);
        return 'allowed';
      });
    await env.scheduler.advance(58_000);
    await env.scheduler.advance(60_000);
    await env.scheduler.advance(10_000);
    await env.scheduler.advance(60_000);
    expect(permission).toHaveBeenCalledTimes(3);
    expect(env.read).toHaveBeenCalledTimes(1);
    env.diagnostics.dispose();
  });

  it.each(['before', 'after'])('preserves the check when consent is temporarily unknown %s reading', async phase => {
    let checksUntilUnknown = 0;
    const env = await launch({
      readUploadPermission: async () => --checksUntilUnknown === 0 ? 'unknown' : 'allowed',
    });
    checksUntilUnknown = phase === 'before' ? 1 : 2;
    env.replace([{ ...missing, autoReported: true, tracePendingReport: true, traceRetryAtMs: undefined,
      detailTrace: 'native-trace: no_frames' }]);
    await env.scheduler.advance(150_000);
    expect(env.read).toHaveBeenCalledTimes(phase === 'before' ? 1 : 2);
    await env.scheduler.advance(60_000);
    await env.scheduler.advance(30_000);
    expect(env.acknowledge).toHaveBeenCalledWith({ nativeIds: ['trace:' + id], jsIds: [] });
    env.diagnostics.dispose();
  });

  it.each(['iOS', 'empty', 'expired', 'no-budget', 'denied', 'disabled', 'revoked', 'dispose', 'switch', 'lost-permission'])(
    'does not retry on %s', async mode => {
      const env = await launch({
        platform: mode === 'iOS' ? 'ios' : 'android', preference: mode !== 'disabled',
        permission: mode === 'denied' ? 'denied' : 'allowed',
      }, mode === 'empty' ? [] : [{
        ...missing, traceRetryAtMs: mode === 'no-budget' ? undefined : missing.traceRetryAtMs,
        timestampMs: mode === 'expired' ? start - 72 * 3600_000 + 5_000 : missing.timestampMs,
      }]);
      if (mode === 'revoked') env.diagnostics.refreshCrashPermission(false);
      if (mode === 'lost-permission') env.setPermission('denied');
      if (mode === 'dispose') env.diagnostics.dispose();
      if (mode === 'switch') env.diagnostics.setAuthScope('second');
      await env.scheduler.advance(180_000);
      env.resume();
      await flushPromises();
      expect(env.read).toHaveBeenCalledTimes(['denied', 'disabled'].includes(mode) ? 0 : 1);
      env.diagnostics.dispose();
    },
  );
});
