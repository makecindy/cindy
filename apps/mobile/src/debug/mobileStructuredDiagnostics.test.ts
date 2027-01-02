import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { RuntimeHealthSignal, StallTiming } from './jsStallWatchdog';

const env = vi.hoisted(() => {
  let resolveTestFlight: (value: boolean) => void = () => undefined;
  return {
    consent: 'allowed',
    consentListeners: new Set<() => void>(),
    appStateListeners: new Set<(state: string) => void>(),
    removeAppState: vi.fn(),
    networkRemove: vi.fn(),
    store: new Map<string, string>(),
    testFlight: new Promise<boolean>((resolve) => {
      resolveTestFlight = resolve;
    }),
    resolveTestFlight: (value: boolean) => resolveTestFlight(value),
    stall: null as null | { severe(stalledMs: number, timing?: StallTiming): void; burst(signal: RuntimeHealthSignal): void },
    heapMiBTotal: 0,
  };
});

vi.mock('react-native', () => ({
  AppState: {
    currentState: 'active',
    addEventListener: (_event: string, listener: (state: string) => void) => {
      env.appStateListeners.add(listener);
      return {
        remove: () => {
          env.appStateListeners.delete(listener);
          env.removeAppState();
        },
      };
    },
  },
  Platform: { get OS() { return 'ios'; }, Version: '18.2' },
}));
vi.mock('@react-native-async-storage/async-storage', () => ({
  default: {
    getItem: async (key: string) => env.store.get(key) ?? null,
    setItem: async (key: string, value: string) => {
      env.store.set(key, value);
    },
    removeItem: async (key: string) => {
      env.store.delete(key);
    },
  },
}));
vi.mock('expo-updates', () => ({ updateId: null, isEmbeddedLaunch: true, runtimeVersion: '1' }));
vi.mock('expo-application', () => ({
  nativeApplicationVersion: '1.2.3',
  nativeBuildVersion: '2026121401',
}));
vi.mock('expo-crypto', () => ({
  getRandomBytes: (size: number) => new Uint8Array(size).fill(3),
  randomUUID: () => 'uuid',
}));
vi.mock('expo/fetch', () => ({ fetch: vi.fn(async () => ({ status: 200, headers: { get: () => null } })) }));
vi.mock('expo-network', () => ({
  addNetworkStateListener: () => ({ remove: env.networkRemove }),
  getNetworkStateAsync: async () => ({ isConnected: true, isInternetReachable: true, type: 'WIFI' }),
}));
vi.mock('@/analytics/analyticsConsentStore', () => ({
  getAnalyticsConsentState: () => ({ consent: env.consent === 'allowed' }),
  readPrivacyConsentPermission: async () => env.consent,
  subscribeAnalyticsConsent: (listener: () => void) => {
    env.consentListeners.add(listener);
    return () => env.consentListeners.delete(listener);
  },
}));
vi.mock('@/config/env', () => ({ APP_BINARY_VERSION: '1.20.0', AUTH_REGION: 'cn', IS_TESTFLIGHT_BUILD: false }));
vi.mock('@/platform/appDistribution', () => ({ isTestFlightBuild: () => env.testFlight }));
vi.mock('@/update/betaChannelStore', () => ({
  hydrateBetaChannel: async () => false,
  isBetaChannel: () => false,
  subscribeBetaChannel: () => () => undefined,
}));
vi.mock('@/update/canaryChannelStore', () => ({
  hydrateCanaryChannel: async () => false,
  isCanaryChannel: () => false,
  subscribeCanaryChannel: () => () => undefined,
}));

vi.mock('./jsStallWatchdog', async (importOriginal) => {
  const original = await importOriginal<typeof import('./jsStallWatchdog')>();
  return {
    ...original,
    startSevereJsStallMonitor: (...args: Parameters<typeof original.startSevereJsStallMonitor>) => {
      env.stall = { severe: args[0], burst: args[2]!.reportHealth };
      return original.startSevereJsStallMonitor(...args);
    },
  };
});
vi.mock('./runtimePressure', () => ({ readJsStallContext: () => ({ heapMiBTotal: env.heapMiBTotal, storeSubscriberCount: 7 }) }));

describe('mobile structured diagnostics wiring', () => {
  beforeEach(() => {
    vi.stubEnv('EXPO_PUBLIC_CINDY_LOG_UPLOAD_TARGET', JSON.stringify({
      region: 'cn',
      project: 'cindy-client-logs',
      logstore: 'mobile',
      endpointHost: 'cn-shanghai.log.aliyuncs.com',
    }));
  });

  it('waits for the native TestFlight check before applying the default and cleans up its listeners', async () => {
    const wiring = await import('./mobileStructuredDiagnostics');
    const events = await import('./structuredDiagnosticEvents');
    const { DIAGNOSTIC_QUEUE_STORAGE_KEY } = await import('@cindy/maker-shared/diagnostic-events');
    const saved = '{"v":1,"entries":[{"id":"e1","buildVersion":"1.20.0","clientSessionId":"old","accountScope":"acct-1","event":{"ts":1,"level":"error","category":"runtime-error","message":"uncaught error"}}]}';
    env.store.set(DIAGNOSTIC_QUEUE_STORAGE_KEY, saved);
    const local = await import('./mobileDebugLog');
    const status = vi.fn();
    local.setMobileDebugSink(status);
    const stop = wiring.startMobileStructuredDiagnostics();
    try {
      await vi.dynamicImportSettled();
      expect(env.store.get(DIAGNOSTIC_QUEUE_STORAGE_KEY)).toBe(saved);
      env.resolveTestFlight(true);
      await vi.waitFor(() => expect(env.appStateListeners.size).toBe(2));
      wiring.setMobileDiagnosticsAuthScope('acct-1');
      events.recordJsErrorDiagnostic('uncaught', { name: 'TypeError' });
      await vi.waitFor(() => {
        const persisted = JSON.parse(env.store.get(DIAGNOSTIC_QUEUE_STORAGE_KEY) ?? '{"entries":[]}') as {
          entries: Array<{ id: string; buildVersion: string }>;
        };
        expect(persisted.entries.map((entry) => entry.id)).toContain('e1');
        expect(persisted.entries).toHaveLength(2);
        const recorded = persisted.entries.find((entry) => entry.id !== 'e1');
        expect(recorded?.buildVersion).toBe('1.20.0 (2026121401)');
      });
      expect(status).toHaveBeenCalledWith('info', 'lifecycle', [
        'automatic diagnostics status', expect.objectContaining({ configured: true, enabled: true }),
      ]);
      expect(JSON.stringify(status.mock.calls)).not.toContain('acct-1');
    } finally {
      local.setMobileDebugSink(undefined);
      stop();
    }
    expect(env.removeAppState).toHaveBeenCalledTimes(1);
    expect(env.networkRemove).toHaveBeenCalledTimes(1);
    expect(env.appStateListeners.size).toBe(1);
    await wiring.setAutoDiagnosticsEnabled(false);
    expect(env.appStateListeners.size).toBe(0);
    expect(env.store.has(DIAGNOSTIC_QUEUE_STORAGE_KEY)).toBe(false);
  });

  it('attaches what the runtime held at that moment to both kinds of stall', async () => {
    const wiring = await import('./mobileStructuredDiagnostics');
    const { DIAGNOSTIC_QUEUE_STORAGE_KEY } = await import('@cindy/maker-shared/diagnostic-events');
    env.consent = 'allowed';
    const stop = wiring.startMobileStructuredDiagnostics();
    try {
      await wiring.setAutoDiagnosticsEnabled(true);
      wiring.setMobileDiagnosticsAuthScope('acct-1');
      await vi.waitFor(() => expect(env.stall).not.toBeNull());
      env.heapMiBTotal = 900;
      env.stall!.severe(6_000, {
        longTaskMs: 5_500, frameHandleMs: 0, messageBuildMs: 40, cryptoMs: 0, home_restore: 0, home_build: 0,
        store_notify: 0, code_lex: 0, history_fit: 0, history_json: 0, history_fs: 5_400, history_compare: 0, react_render: 0,
        longestCallMs: { messageBuildMs: 40, history_fs: 5_300 },
      });
      env.heapMiBTotal = 1_200;
      env.stall!.burst({ code: 'JS_STALL_BURST', durationMs: 2_000, stallCount: 3, foregroundElapsedMs: 9_000 });
      await vi.waitFor(() => {
        const { entries } = JSON.parse(env.store.get(DIAGNOSTIC_QUEUE_STORAGE_KEY) ?? '{"entries":[]}') as {
          entries: Array<{ event: { code?: string; meta?: Record<string, unknown> } }>;
        };
        expect(entries.map(({ event }) => event)).toEqual([
          expect.objectContaining({ code: 'JS_STALL_SEVERE', meta: expect.objectContaining({
            durationMs: 6_000, heapMiBTotal: 900,
            longTaskMs: 5_500, messageBuildMs: 40, phase: 'history_fs', phaseMs: 5_400, phaseLongestMs: 5_300,
          }) }),
          expect.objectContaining({ code: 'JS_STALL_BURST', meta: expect.objectContaining({
            stallCount: 3, heapMiBTotal: 1_200, storeSubscriberCount: 7,
          }) }),
        ]);
      });
      await wiring.setAutoDiagnosticsEnabled(false);
    } finally {
      stop();
    }
  });

  it('only samples Android scenes with consent and auto diagnostics, clearing on revocation', async () => {
    const { Platform } = await import('react-native');
    const native = await import('./nativeCrashDiagnostics');
    const wiring = await import('./mobileStructuredDiagnostics');
    const update = vi.fn(async () => undefined);
    const os = vi.spyOn(Platform, 'OS', 'get');
    os.mockReturnValue('android');
    native.setCrashDiagnosticsTestOverrides({ nativeModule: () => ({ updateCrashScene: update }) });
    env.consent = 'denied';
    wiring.setMobileDiagnosticsRoute('/sessions/[sessionId]');
    const stop = wiring.startMobileStructuredDiagnostics();
    try {
      await wiring.setAutoDiagnosticsEnabled(true);
      await vi.dynamicImportSettled();
      expect(update).not.toHaveBeenCalled();
      env.consent = 'allowed';
      env.consentListeners.forEach(listener => listener());
      await vi.waitFor(() => expect(update).toHaveBeenCalledWith('active', 'session', '1.2.3(2026121401)@embedded', expect.any(String)));
      env.consent = 'denied';
      env.consentListeners.forEach(listener => listener());
      expect(update).toHaveBeenLastCalledWith('', '', expect.any(String), '3uuuuuuu');
      wiring.setMobileDiagnosticsRoute('/plugins');
      await vi.dynamicImportSettled();
      expect(update).toHaveBeenCalledTimes(2);
      await wiring.setAutoDiagnosticsEnabled(false);
      env.consent = 'allowed';
      env.consentListeners.forEach(listener => listener());
      wiring.setMobileDiagnosticsRoute('/settings');
      await vi.dynamicImportSettled();
      expect(update).toHaveBeenCalledTimes(2);
    } finally {
      stop();
      os.mockRestore();
      native.setCrashDiagnosticsTestOverrides({ nativeModule: null });
    }
    expect(env.consentListeners.size).toBe(0);
  });

  it('publishes the background scene with the latest link state without waiting for paused timers', async () => {
    const { Platform } = await import('react-native');
    const native = await import('./nativeCrashDiagnostics');
    const wiring = await import('./mobileStructuredDiagnostics');
    const update = vi.fn(async () => undefined);
    const os = vi.spyOn(Platform, 'OS', 'get');
    os.mockReturnValue('android');
    native.setCrashDiagnosticsTestOverrides({ nativeModule: () => ({ updateCrashScene: update }) });
    env.consent = 'allowed';
    const realNow = Date.now.bind(Date);
    let skew = 0;
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => realNow() + skew);
    wiring.setMobileDiagnosticsRoute('/plugins');
    const stop = wiring.startMobileStructuredDiagnostics();
    try {
      await wiring.setAutoDiagnosticsEnabled(true);
      await vi.waitFor(() => expect(update).toHaveBeenCalledWith('active', 'plugins', expect.any(String), expect.any(String)));
      wiring.setMobileDiagnosticsDeviceLinkStatus('online');
      skew += 2_000;
      env.appStateListeners.forEach(listener => listener('background'));
      expect(update).toHaveBeenLastCalledWith('active>background', 'plugins', expect.any(String), expect.stringMatching(/^2[0-9u]{7}:\d+$/));
      const calls = update.mock.calls.length;
      skew += 2_500;
      wiring.setMobileDiagnosticsDeviceLinkStatus('stopped');
      expect(update).toHaveBeenCalledTimes(calls + 1);
      expect(update).toHaveBeenLastCalledWith('active>background', 'plugins', expect.any(String), expect.stringMatching(/^0[0-9u]{7}:\d+$/));
    } finally {
      stop();
      clock.mockRestore();
      os.mockRestore();
      native.setCrashDiagnosticsTestOverrides({ nativeModule: null });
      wiring.setMobileDiagnosticsDeviceLinkStatus(null);
    }
  });

  it('queues a pending iOS launch crash when consent is granted during the same run', async () => {
    const wiring = await import('./mobileStructuredDiagnostics');
    const native = await import('./nativeCrashDiagnostics');
    const { DIAGNOSTIC_QUEUE_STORAGE_KEY } = await import('@cindy/maker-shared/diagnostic-events');
    const crash = { id: 'launch-js:1', timestampMs: Date.now(), kind: 'uncaught', name: 'TypeError' };
    const readAsync = vi.fn(async () => JSON.stringify([crash]));
    const updateCrashScene = vi.fn(async () => undefined);
    native.setCrashDiagnosticsTestOverrides({
      nativeModule: () => ({ updateCrashScene }),
      launchStorage: { readAsync, readSync: () => null, writeSync: vi.fn(), remove: vi.fn() },
    });
    env.consent = 'denied';
    const stop = wiring.startMobileStructuredDiagnostics();
    try {
      await wiring.setAutoDiagnosticsEnabled(true);
      wiring.setMobileDiagnosticsAuthScope('ios-account');
      await vi.dynamicImportSettled();
      expect(readAsync).not.toHaveBeenCalled();
      env.consent = 'allowed';
      env.consentListeners.forEach(listener => listener());
      await vi.waitFor(() => expect(env.store.get(DIAGNOSTIC_QUEUE_STORAGE_KEY)).toContain('JS_LAUNCH_UNCAUGHT_ERROR'));
      expect(updateCrashScene).not.toHaveBeenCalled();
    } finally {
      stop();
      await wiring.setAutoDiagnosticsEnabled(false);
      native.setCrashDiagnosticsTestOverrides({ nativeModule: null, launchStorage: null });
    }
    expect(env.consentListeners.size).toBe(0);
  });
});
