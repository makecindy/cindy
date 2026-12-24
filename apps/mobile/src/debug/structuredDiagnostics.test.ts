import { describe, expect, it, vi } from 'vitest';
import {
  DIAGNOSTIC_EVENTS_SLS_TOPIC,
  DIAGNOSTIC_QUEUE_STORAGE_KEY,
  type DiagnosticUploadPermission,
} from '@cindy/maker-shared/diagnostic-events';
import type { StoredCrashDiagnosticsSnapshot } from './nativeCrashDiagnostics';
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
  let nextId = 0;
  const tasks = new Map<number, { due: number; run: () => void }>();
  return {
    now: () => now,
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
  const threaded = `${work}|thr=net|js=100|by=native`;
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

it('suppresses and acknowledges a bare synthetic native tombstone duplicate of an already-reported crash while deduplicating manual snapshots', async () => {
  const crashAt = 1_699_999_950_000;
  const stack = 'native-fault: tid=10630 signal=5 code=1\n#0 pc 31118f8 libmonochrome_64.so (BuildId: d015e4a38cd2eefc8c8d853b2972bb0d599114d1)';
  const stored: StoredCrashDiagnosticsSnapshot = {
    nativeCrashes: [
      {
        id: `exit:${crashAt}:10630`,
        source: 'exit_info',
        timestampMs: crashAt,
        pid: 10630,
        reason: 'native_crash',
        status: 5,
        foreground: true,
        pssBucket: '256m-512m',
        scene: 'active>background>active|other>home>session>home|heap=low|age=4s',
        detailTrace: 'native-tombstone-signals: SIGTRAP',
        autoReported: true,
      },
      {
        id: `exit:${crashAt - 418}:10630`,
        source: 'exit_info',
        timestampMs: crashAt - 418,
        pid: 10630,
        reason: 'native_crash',
        status: 0,
        foreground: false,
        detailTrace: stack,
        autoReported: false,
      },
    ],
    launchJsCrashes: [],
  };
  const acknowledge = vi.fn(async ({ nativeIds }: { nativeIds?: string[] }) => {
    for (const item of stored.nativeCrashes) if (nativeIds?.includes(item.id)) item.autoReported = true;
  });
  const env = setup({
    platform: 'android',
    preference: true,
    readStoredCrashes: async () => ({
      nativeCrashes: stored.nativeCrashes.map((item) => ({ ...item })),
      launchJsCrashes: [],
    }),
    acknowledgeStoredCrashes: acknowledge,
  });
  await env.diagnostics.start();
  env.diagnostics.setAuthScope('acct-1');
  await flushPromises();
  expect(env.diagnostics.getState().pendingCount).toBe(0);
  expect(env.fetchMock).not.toHaveBeenCalled();
  expect(acknowledge).toHaveBeenCalledExactlyOnceWith({
    nativeIds: [`exit:${crashAt - 418}:10630`],
  });

  const snapshotResult = await env.diagnostics.uploadRecord();
  expect(snapshotResult.kind).toBe('uploaded');
  const crashLogs = env.bodies().flatMap((body) => body.__logs__).filter((log) => log.code === 'NATIVE_PROCESS_CRASH');
  expect(crashLogs).toHaveLength(1);
  expect(JSON.parse(crashLogs[0]!.msg)).toMatchObject({
    ts: crashAt,
    stack,
    meta: {
      code: `exit:${crashAt}:10630`,
      status: 5,
      foreground: true,
      kind: 'native_frames',
      sizeBucket: '256m-512m',
    },
  });
  env.diagnostics.dispose();

  const oneShotEnv = setup({
    platform: 'android',
    preference: false,
    readStoredCrashes: async () => ({
      nativeCrashes: stored.nativeCrashes.map((item) => ({ ...item })),
      launchJsCrashes: [],
    }),
  });
  await oneShotEnv.diagnostics.start();
  expect((await oneShotEnv.diagnostics.uploadRecord()).kind).toBe('uploaded');
  const oneShotCrashes = oneShotEnv.bodies()[0]!.__logs__.filter((log) => log.code === 'NATIVE_PROCESS_CRASH');
  expect(oneShotCrashes).toHaveLength(1);
  expect(JSON.parse(oneShotCrashes[0]!.msg)).toMatchObject({
    ts: crashAt,
    stack,
    meta: { code: `exit:${crashAt}:10630`, foreground: true, status: 5 },
  });
  oneShotEnv.diagnostics.dispose();
});

it('coalesces an unreported bare tombstone twin into its richer same-pid crash, upgrades trace, and acknowledges both ids on upload', async () => {
  const crashAt = 1_699_999_960_000;
  const stack = 'native-fault: tid=17348 signal=5 code=1\n#0 pc 31118f8 libmonochrome_64.so (BuildId: d015e4a38cd2eefc8c8d853b2972bb0d599114d1)';
  const stored: StoredCrashDiagnosticsSnapshot = {
    nativeCrashes: [
      {
        id: `exit:${crashAt - 248}:17348`,
        source: 'exit_info',
        timestampMs: crashAt - 248,
        pid: 17348,
        reason: 'native_crash',
        status: 0,
        foreground: false,
        detailTrace: stack,
        autoReported: false,
      },
      {
        id: `exit:${crashAt}:17348`,
        source: 'exit_info',
        timestampMs: crashAt,
        pid: 17348,
        reason: 'native_crash',
        status: 5,
        foreground: true,
        pssBucket: '512m-1g',
        detailTrace: 'native-trace: missing',
        autoReported: false,
      },
      {
        id: `exit:${crashAt - 100}:22001`,
        source: 'exit_info',
        timestampMs: crashAt - 100,
        pid: 22001,
        reason: 'native_crash',
        status: 0,
        foreground: false,
        detailTrace: 'native-tombstone-signals: SIGABRT',
        autoReported: false,
      },
    ],
    launchJsCrashes: [],
  };
  const acknowledge = vi.fn(async ({ nativeIds }: { nativeIds?: string[] }) => {
    for (const item of stored.nativeCrashes) if (nativeIds?.includes(item.id)) item.autoReported = true;
  });
  const env = setup({
    platform: 'android',
    preference: true,
    readStoredCrashes: async () => ({
      nativeCrashes: stored.nativeCrashes.map((item) => ({ ...item })),
      launchJsCrashes: [],
    }),
    acknowledgeStoredCrashes: acknowledge,
  });
  await env.diagnostics.start();
  env.diagnostics.setAuthScope('acct-1');
  await flushPromises();
  expect(env.diagnostics.getState().pendingCount).toBe(2);
  expect(acknowledge).not.toHaveBeenCalled();

  await env.diagnostics.sendSnapshot();
  const crashLogs = env.bodies().flatMap((body) => body.__logs__).filter((log) => log.code === 'NATIVE_PROCESS_CRASH');
  expect(crashLogs).toHaveLength(2);
  const byCode = new Map(crashLogs.map((log) => {
    const parsed = JSON.parse(log.msg);
    return [parsed.meta.code as string, parsed];
  }));
  expect(byCode.get(`exit:${crashAt}:17348`)).toMatchObject({
    ts: crashAt,
    stack,
    meta: { foreground: true, status: 5, kind: 'native_frames', sizeBucket: '512m-1g' },
  });
  expect(byCode.get(`exit:${crashAt - 100}:22001`)).toMatchObject({
    ts: crashAt - 100,
    meta: { foreground: false, status: 0, kind: 'native_tokens' },
  });
  expect(acknowledge).toHaveBeenCalledOnce();
  expect(new Set(acknowledge.mock.calls[0]![0].nativeIds)).toEqual(new Set([
    `exit:${crashAt}:17348`,
    `exit:${crashAt - 248}:17348`,
    `exit:${crashAt - 100}:22001`,
  ]));
  env.diagnostics.dispose();
});

it('does not acknowledge a bare synthetic tombstone duplicate when consent is revoked before the crash read resolves', async () => {
  const crashAt = 1_699_999_970_000;
  let finish!: (stored: StoredCrashDiagnosticsSnapshot) => void;
  const acknowledge = vi.fn();
  const env = setup({
    platform: 'android',
    preference: true,
    readStoredCrashes: () => new Promise((resolve) => { finish = resolve; }),
    acknowledgeStoredCrashes: acknowledge,
  });
  await env.diagnostics.start();
  env.diagnostics.setAuthScope('acct-1');
  await flushPromises();
  env.setPermission('denied');
  env.diagnostics.refreshCrashPermission(false);
  finish({
    nativeCrashes: [
      {
        id: `exit:${crashAt}:31348`,
        source: 'exit_info',
        timestampMs: crashAt,
        pid: 31348,
        reason: 'native_crash',
        status: 5,
        foreground: true,
        pssBucket: '512m-1g',
        autoReported: true,
      },
      {
        id: `exit:${crashAt - 369}:31348`,
        source: 'exit_info',
        timestampMs: crashAt - 369,
        pid: 31348,
        reason: 'native_crash',
        status: 0,
        foreground: false,
        autoReported: false,
      },
    ],
    launchJsCrashes: [],
  });
  await flushPromises();
  expect(env.diagnostics.getState().pendingCount).toBe(0);
  expect(acknowledge).not.toHaveBeenCalled();
  env.diagnostics.dispose();
});

it('upgrades an already-queued unreported native crash with stronger frames from a late bare tombstone twin before upload and acknowledges both ids', async () => {
  const crashAt = 1_699_999_965_000;
  const stack = 'native-fault: tid=29075 signal=5 code=1\n#0 pc 31118f8 libmonochrome_64.so (BuildId: d015e4a38cd2eefc8c8d853b2972bb0d599114d1)';
  const primary = {
    id: `exit:${crashAt}:29075`,
    source: 'exit_info' as const,
    timestampMs: crashAt,
    pid: 29075,
    reason: 'native_crash' as const,
    status: 5,
    foreground: true,
    pssBucket: '512m-1g' as const,
    detailTrace: 'native-trace: missing',
    autoReported: false,
  };
  const twin = {
    id: `exit:${crashAt - 350}:29075`,
    source: 'exit_info' as const,
    timestampMs: crashAt - 350,
    pid: 29075,
    reason: 'native_crash' as const,
    status: 0,
    foreground: false,
    detailTrace: stack,
    autoReported: false,
  };

  const first = setup({
    platform: 'android',
    preference: true,
    readStoredCrashes: async () => ({ nativeCrashes: [{ ...primary }], launchJsCrashes: [] }),
  });
  first.diagnostics.setAuthScope('acct-1');
  await first.diagnostics.start();
  await flushPromises();
  expect(first.diagnostics.getState().pendingCount).toBe(1);
  first.fetchMock.mockResolvedValueOnce(response(503));
  await first.scheduler.advance(2_000);
  const savedQueue = first.queueStorage.values.get(DIAGNOSTIC_QUEUE_STORAGE_KEY)!;
  first.diagnostics.dispose();

  const stored = [{ ...primary }, { ...twin }];
  const acknowledge = vi.fn(async ({ nativeIds }: { nativeIds?: string[] }) => {
    for (const item of stored) if (nativeIds?.includes(item.id)) item.autoReported = true;
  });
  const second = setup({
    platform: 'android',
    preference: true,
    queue: savedQueue,
    readStoredCrashes: async () => ({ nativeCrashes: stored.map((item) => ({ ...item })), launchJsCrashes: [] }),
    acknowledgeStoredCrashes: acknowledge,
  });
  second.diagnostics.setAuthScope('acct-1');
  await second.diagnostics.start();
  await flushPromises();
  expect(second.diagnostics.getState().pendingCount).toBe(1);
  expect(acknowledge).not.toHaveBeenCalled();

  const result = await second.diagnostics.sendSnapshot();
  expect(result.kind).toBe('uploaded');
  const crashLogs = second.bodies().flatMap((body) => body.__logs__).filter((log) => log.code === 'NATIVE_PROCESS_CRASH');
  expect(crashLogs).toHaveLength(1);
  expect(JSON.parse(crashLogs[0]!.msg)).toMatchObject({
    ts: crashAt,
    stack,
    meta: {
      code: primary.id,
      status: 5,
      foreground: true,
      kind: 'native_frames',
      sizeBucket: '512m-1g',
    },
  });
  expect(acknowledge).toHaveBeenCalledOnce();
  expect(new Set(acknowledge.mock.calls[0]![0].nativeIds)).toEqual(new Set([primary.id, twin.id]));
  second.diagnostics.dispose();
});

it('keeps an incompatible earlier bare crash with the same pid independent instead of swallowing or acknowledging it', async () => {
  const crashAt = 1_699_999_975_000;
  const trapStack = 'native-fault: tid=10630 signal=5 code=1\n#0 pc 31118f8 libmonochrome_64.so (BuildId: d015e4a38cd2eefc8c8d853b2972bb0d599114d1)';
  const segvStack = 'native-fault: tid=10630 signal=11 code=1\n#0 pc 100 libhermes.so (BuildId: 112233445566778899aabbccddeeff0011223344)';
  const acknowledge = vi.fn();
  const env = setup({
    platform: 'android',
    preference: true,
    readStoredCrashes: async () => ({
      nativeCrashes: [
        {
          id: `exit:${crashAt}:10630`,
          source: 'exit_info',
          timestampMs: crashAt,
          pid: 10630,
          reason: 'native_crash',
          status: 5,
          foreground: true,
          origin: `0.1.81(89)@embedded|start=${crashAt - 4_000}|sample=${crashAt - 1_000}`,
          detailTrace: trapStack,
          autoReported: true,
        },
        {
          id: `exit:${crashAt - 9_000}:10630`,
          source: 'exit_info',
          timestampMs: crashAt - 9_000,
          pid: 10630,
          reason: 'native_crash',
          status: 0,
          foreground: false,
          detailTrace: segvStack,
          autoReported: false,
        },
      ],
      launchJsCrashes: [],
    }),
    acknowledgeStoredCrashes: acknowledge,
  });
  env.diagnostics.setAuthScope('acct-1');
  await env.diagnostics.start();
  await flushPromises();
  expect(env.diagnostics.getState().pendingCount).toBe(1);
  expect(acknowledge).not.toHaveBeenCalled();

  await env.diagnostics.sendSnapshot();
  const crashLogs = env.bodies().flatMap((body) => body.__logs__).filter((log) => log.code === 'NATIVE_PROCESS_CRASH');
  expect(crashLogs).toHaveLength(1);
  expect(JSON.parse(crashLogs[0]!.msg)).toMatchObject({
    ts: crashAt - 9_000,
    stack: segvStack,
    meta: { code: `exit:${crashAt - 9_000}:10630`, foreground: false },
  });
  expect(acknowledge).toHaveBeenCalledExactlyOnceWith({
    nativeIds: [`exit:${crashAt - 9_000}:10630`],
    jsIds: [],
  });
  env.diagnostics.dispose();
});

it('reconciles persisted 503 queues across restarts for already-reported primary, bare-twin-first, and twin-already-reported cases', async () => {
  const crashAt = 1_699_999_980_000;
  const stack = 'native-fault: tid=17348 signal=5 code=1\n#0 pc 31118f8 libmonochrome_64.so (BuildId: d015e4a38cd2eefc8c8d853b2972bb0d599114d1)';
  const primary = {
    id: `exit:${crashAt}:17348`,
    source: 'exit_info' as const,
    timestampMs: crashAt,
    pid: 17348,
    reason: 'native_crash' as const,
    status: 5,
    foreground: true,
    pssBucket: '512m-1g' as const,
    detailTrace: 'native-trace: missing',
    autoReported: false,
  };
  const twin = {
    id: `exit:${crashAt - 248}:17348`,
    source: 'exit_info' as const,
    timestampMs: crashAt - 248,
    pid: 17348,
    reason: 'native_crash' as const,
    status: 0,
    foreground: false,
    detailTrace: stack,
    autoReported: false,
  };

  const seed = setup({
    platform: 'android',
    preference: true,
    readStoredCrashes: async () => ({ nativeCrashes: [{ ...twin }], launchJsCrashes: [] }),
  });
  seed.diagnostics.setAuthScope('acct-1');
  await seed.diagnostics.start();
  await flushPromises();
  seed.diagnostics.record(runtimeError());
  seed.fetchMock.mockResolvedValueOnce(response(503));
  await seed.scheduler.advance(2_000);
  const persistedTwinQueue = seed.queueStorage.values.get(DIAGNOSTIC_QUEUE_STORAGE_KEY)!;
  seed.diagnostics.dispose();

  const ackCaseA = vi.fn();
  const caseA = setup({
    platform: 'android',
    preference: true,
    queue: persistedTwinQueue,
    readStoredCrashes: async () => ({
      nativeCrashes: [{ ...primary, autoReported: true }, { ...twin, autoReported: false }],
      launchJsCrashes: [],
    }),
    acknowledgeStoredCrashes: ackCaseA,
  });
  caseA.diagnostics.setAuthScope('acct-1');
  await caseA.diagnostics.start();
  await flushPromises();
  expect(caseA.diagnostics.getState().pendingCount).toBe(1);
  expect(ackCaseA).toHaveBeenCalledExactlyOnceWith({ nativeIds: [twin.id] });
  caseA.diagnostics.handleAppStateChange('background');
  await flushPromises();
  const caseALogs = caseA.bodies().flatMap((body) => body.__logs__);
  expect(caseALogs.filter((log) => log.code === 'NATIVE_PROCESS_CRASH')).toHaveLength(0);
  expect(caseALogs.filter((log) => log.code === 'JS_UNCAUGHT_ERROR')).toHaveLength(1);
  caseA.diagnostics.dispose();

  const ackCaseB = vi.fn();
  const caseB = setup({
    platform: 'android',
    preference: true,
    queue: persistedTwinQueue,
    readStoredCrashes: async () => ({
      nativeCrashes: [{ ...primary, autoReported: false }, { ...twin, autoReported: false }],
      launchJsCrashes: [],
    }),
    acknowledgeStoredCrashes: ackCaseB,
  });
  caseB.diagnostics.setAuthScope('acct-1');
  await caseB.diagnostics.start();
  await flushPromises();
  expect(caseB.diagnostics.getState().pendingCount).toBe(2);
  expect(ackCaseB).not.toHaveBeenCalled();
  caseB.diagnostics.handleAppStateChange('background');
  await flushPromises();
  const caseBCrashes = caseB.bodies().flatMap((body) => body.__logs__).filter((log) => log.code === 'NATIVE_PROCESS_CRASH');
  expect(caseBCrashes).toHaveLength(1);
  expect(JSON.parse(caseBCrashes[0]!.msg)).toMatchObject({
    ts: crashAt,
    stack,
    meta: { code: primary.id, foreground: true, status: 5, kind: 'native_frames', sizeBucket: '512m-1g' },
  });
  expect(ackCaseB).toHaveBeenCalledOnce();
  expect(new Set(ackCaseB.mock.calls[0]![0].nativeIds)).toEqual(new Set([primary.id, twin.id]));
  caseB.diagnostics.dispose();

  const ackCaseC = vi.fn();
  const caseC = setup({
    platform: 'android',
    preference: true,
    readStoredCrashes: async () => ({
      nativeCrashes: [{ ...primary, autoReported: false }, { ...twin, autoReported: true }],
      launchJsCrashes: [],
    }),
    acknowledgeStoredCrashes: ackCaseC,
  });
  caseC.diagnostics.setAuthScope('acct-1');
  await caseC.diagnostics.start();
  await flushPromises();
  expect(caseC.diagnostics.getState().pendingCount).toBe(0);
  expect(caseC.fetchMock).not.toHaveBeenCalled();
  expect(ackCaseC).toHaveBeenCalledExactlyOnceWith({ nativeIds: [primary.id] });
  caseC.diagnostics.dispose();
});

it.each(['background', 'online'] as const)('waits for slow readStoredCrashes reconciliation before flushing a restored crash on %s', async (trigger) => {
  const crashAt = 1_699_999_985_000;
  const stack = 'native-fault: tid=29075 signal=5 code=1\n#0 pc 31118f8 libmonochrome_64.so (BuildId: d015e4a38cd2eefc8c8d853b2972bb0d599114d1)';
  const primary = {
    id: `exit:${crashAt}:29075`,
    source: 'exit_info' as const,
    timestampMs: crashAt,
    pid: 29075,
    reason: 'native_crash' as const,
    status: 5,
    foreground: true,
    pssBucket: '512m-1g' as const,
    detailTrace: 'native-trace: missing',
    autoReported: false,
  };
  const twin = {
    id: `exit:${crashAt - 350}:29075`,
    source: 'exit_info' as const,
    timestampMs: crashAt - 350,
    pid: 29075,
    reason: 'native_crash' as const,
    status: 0,
    foreground: false,
    detailTrace: stack,
    autoReported: false,
  };

  const first = setup({
    platform: 'android',
    preference: true,
    readStoredCrashes: async () => ({ nativeCrashes: [{ ...primary }], launchJsCrashes: [] }),
  });
  first.diagnostics.setAuthScope('acct-1');
  await first.diagnostics.start();
  await flushPromises();
  first.fetchMock.mockResolvedValueOnce(response(503));
  await first.scheduler.advance(2_000);
  const savedQueue = first.queueStorage.values.get(DIAGNOSTIC_QUEUE_STORAGE_KEY)!;
  first.diagnostics.dispose();

  let releaseRead!: (stored: StoredCrashDiagnosticsSnapshot) => void;
  const acknowledge = vi.fn();
  const second = setup({
    platform: 'android',
    preference: true,
    queue: savedQueue,
    readStoredCrashes: () => new Promise((resolve) => { releaseRead = resolve; }),
    acknowledgeStoredCrashes: acknowledge,
  });
  if (trigger === 'online') second.diagnostics.setOnline(false);
  second.diagnostics.setAuthScope('acct-1');
  await second.diagnostics.start();
  await flushPromises();
  expect(second.diagnostics.getState().pendingCount).toBe(1);

  if (trigger === 'background') {
    second.diagnostics.handleAppStateChange('background');
    await flushPromises();
  } else {
    second.diagnostics.setOnline(true);
    await second.scheduler.advance(0);
    await flushPromises();
  }
  expect(second.fetchMock).not.toHaveBeenCalled();

  releaseRead({ nativeCrashes: [{ ...primary }, { ...twin }], launchJsCrashes: [] });
  await flushPromises();

  const crashLogs = second.bodies().flatMap((body) => body.__logs__).filter((log) => log.code === 'NATIVE_PROCESS_CRASH');
  expect(crashLogs).toHaveLength(1);
  expect(JSON.parse(crashLogs[0]!.msg)).toMatchObject({
    ts: crashAt,
    stack,
    meta: { code: primary.id, foreground: true, status: 5, kind: 'native_frames' },
  });
  expect(acknowledge).toHaveBeenCalledOnce();
  expect(new Set(acknowledge.mock.calls[0]![0].nativeIds)).toEqual(new Set([primary.id, twin.id]));
  second.diagnostics.dispose();
});

it('isolates one-shot manual uploadRecord from automatic crash ack tracking and drops late 200 acks after consent revocation', async () => {
  const crashAt = 1_699_999_990_000;
  const primary = {
    id: `exit:${crashAt}:31348`,
    source: 'exit_info' as const,
    timestampMs: crashAt,
    pid: 31348,
    reason: 'native_crash' as const,
    status: 5,
    foreground: true,
    pssBucket: '512m-1g' as const,
    autoReported: false,
  };
  const twin = {
    id: `exit:${crashAt - 369}:31348`,
    source: 'exit_info' as const,
    timestampMs: crashAt - 369,
    pid: 31348,
    reason: 'native_crash' as const,
    status: 0,
    foreground: false,
    autoReported: false,
  };

  let resolveOneShot!: (res: DiagnosticFetchResponse) => void;
  const ackOneShot = vi.fn();
  const envA = setup({
    platform: 'android',
    preference: false,
    readStoredCrashes: async () => ({ nativeCrashes: [{ ...primary }, { ...twin }], launchJsCrashes: [] }),
    acknowledgeStoredCrashes: ackOneShot,
  });
  await envA.diagnostics.start();
  envA.fetchMock.mockImplementationOnce(() => new Promise((resolve) => { resolveOneShot = resolve; }));
  const manualPromise = envA.diagnostics.uploadRecord();
  await flushPromises();

  envA.diagnostics.setAuthScope('acct-1');
  await envA.diagnostics.setUserEnabled(true);
  await flushPromises();
  expect(envA.diagnostics.getState().pendingCount).toBe(1);

  resolveOneShot(response(200));
  expect((await manualPromise).kind).toBe('uploaded');
  expect(ackOneShot).not.toHaveBeenCalled();
  expect(envA.diagnostics.getState().pendingCount).toBe(1);

  envA.diagnostics.handleAppStateChange('background');
  await flushPromises();
  expect(ackOneShot).toHaveBeenCalledOnce();
  expect(new Set(ackOneShot.mock.calls[0]![0].nativeIds)).toEqual(new Set([primary.id, twin.id]));
  envA.diagnostics.dispose();

  let resolveLateAuto!: (res: DiagnosticFetchResponse) => void;
  const ackLate = vi.fn();
  const envB = setup({
    platform: 'android',
    preference: true,
    readStoredCrashes: async () => ({ nativeCrashes: [{ ...primary }, { ...twin }], launchJsCrashes: [] }),
    acknowledgeStoredCrashes: ackLate,
  });
  envB.diagnostics.setAuthScope('acct-1');
  await envB.diagnostics.start();
  await flushPromises();
  expect(envB.diagnostics.getState().pendingCount).toBe(1);

  envB.fetchMock.mockImplementationOnce(() => new Promise((resolve) => { resolveLateAuto = resolve; }));
  envB.diagnostics.handleAppStateChange('background');
  await flushPromises();

  envB.setPermission('denied');
  envB.diagnostics.refreshCrashPermission(false);
  resolveLateAuto(response(200));
  await flushPromises();
  expect(ackLate).not.toHaveBeenCalled();
  envB.diagnostics.dispose();
});
