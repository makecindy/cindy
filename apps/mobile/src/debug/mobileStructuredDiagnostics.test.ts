import { beforeEach, describe, expect, it, vi } from 'vitest';

const env = vi.hoisted(() => {
  let resolveTestFlight: (value: boolean) => void = () => undefined;
  return {
    appStateListeners: new Set<(state: string) => void>(),
    removeAppState: vi.fn(),
    networkRemove: vi.fn(),
    store: new Map<string, string>(),
    testFlight: new Promise<boolean>((resolve) => {
      resolveTestFlight = resolve;
    }),
    resolveTestFlight: (value: boolean) => resolveTestFlight(value),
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
  Platform: { OS: 'ios', Version: '18.2' },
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
vi.mock('expo-crypto', () => ({
  getRandomBytes: (size: number) => new Uint8Array(size).fill(3),
  randomUUID: () => 'uuid',
}));
vi.mock('expo/fetch', () => ({ fetch: vi.fn(async () => ({ status: 200, headers: { get: () => null } })) }));
vi.mock('expo-network', () => ({
  addNetworkStateListener: () => ({ remove: env.networkRemove }),
  getNetworkStateAsync: async () => ({ isConnected: true, isInternetReachable: true, type: 'WIFI' }),
}));
vi.mock('@/analytics/analyticsConsentStore', () => ({ readPrivacyConsentPermission: async () => 'allowed' }));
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

async function settle(): Promise<void> {
  for (let index = 0; index < 30; index += 1) await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 0));
}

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
    const stop = wiring.startMobileStructuredDiagnostics();
    await settle();
    expect(env.store.get(DIAGNOSTIC_QUEUE_STORAGE_KEY)).toBe(saved);
    env.resolveTestFlight(true);
    await settle();
    wiring.setMobileDiagnosticsAuthScope('acct-1');
    events.recordJsErrorDiagnostic('uncaught', { name: 'TypeError' });
    await settle();
    const persisted = JSON.parse(env.store.get(DIAGNOSTIC_QUEUE_STORAGE_KEY) ?? '{"entries":[]}') as { entries: Array<{ id: string }> };
    expect(persisted.entries.map((entry) => entry.id)).toContain('e1');
    expect(persisted.entries.length).toBe(2);
    expect(env.appStateListeners.size).toBe(2);
    stop();
    expect(env.removeAppState).toHaveBeenCalledTimes(1);
    expect(env.networkRemove).toHaveBeenCalledTimes(1);
    expect(env.appStateListeners.size).toBe(1);
    await wiring.setAutoDiagnosticsEnabled(false);
    expect(env.appStateListeners.size).toBe(0);
    expect(env.store.has(DIAGNOSTIC_QUEUE_STORAGE_KEY)).toBe(false);
  });
});
