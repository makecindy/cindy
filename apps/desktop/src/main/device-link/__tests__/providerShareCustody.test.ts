import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  beginAppSessionBoundary,
  commitVolatileAppSession,
} from '../../appSessionState.js';
import { createServerApiClient, type ApiFetchOptions } from '../../serverApiClient.js';

const hoisted = vi.hoisted(() => ({
  authState: {
    mode: 'cloud' as 'cloud' | 'local' | 'signed-out',
    isAuthenticated: true,
    user: { id: 'user-a', membershipKind: 'org' as 'org' | 'personal' },
  },
  realm: 'global' as 'global' | 'cn',
  authBaseUrl: 'https://auth-a.example',
  deviceId: 'dev-a',
  authListeners: new Set<(state: unknown) => void>(),
  serverApiFetch: vi.fn<(path: string, options: ApiFetchOptions) => Promise<unknown>>(),
}));

vi.mock('../../authManager.js', () => ({
  getAuthState: () => hoisted.authState,
  getActiveAuthRealm: () => hoisted.realm,
  getDeviceId: () => hoisted.deviceId,
  onAuthStateChange: (listener: (state: unknown) => void) => {
    hoisted.authListeners.add(listener);
    return () => { hoisted.authListeners.delete(listener); };
  },
}));

vi.mock('../../clientEndpointsService.js', () => ({
  getClientEndpoint: () => hoisted.authBaseUrl,
}));

vi.mock('../../serverApiClient.desktop.js', () => ({
  serverApiFetch: (path: string, options: ApiFetchOptions) => hoisted.serverApiFetch(path, options),
}));

vi.mock('../../maker-host/createDesktopProviderService.js', () => ({
  getDesktopProviderService: () => ({
    listProviders: async () => [{
      id: 'anthropic',
      name: 'Anthropic',
      connected: true,
      agents: [{ id: 'claude' }],
      removed: false,
      suspended: false,
    }],
  }),
}));

vi.mock('../../maker-host/pluginEngineRemoteUse.js', () => ({
  isPluginEngineOfferedToGuests: () => false,
}));

vi.mock('../../maker-host/remote-provider-access-store.js', () => ({
  isRemoteProviderInvocationAllowed: () => true,
}));

vi.mock('../../maker-ipc/pluginEnginesIpc.js', () => ({
  listPluginEngineViews: () => [],
}));

vi.mock('../../provider-group/store.js', () => ({
  readProviderGroup: () => null,
}));

vi.mock('../agentNetRuntime.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../agentNetRuntime.js')>(),
  agentNetAllowsLegacy: () => true,
}));

vi.mock('../settings-store.desktop.js', () => ({
  readDeviceLinkSettings: () => ({ remoteControlEnabled: true }),
}));

vi.mock('../../cindy-brain/pluginHarnesses.js', () => ({
  onPluginHarnessActivity: () => () => undefined,
}));

vi.mock('../../usage/providerPartyUsageStore.js', () => ({
  onProviderPartyUsageRecorded: () => () => undefined,
}));

vi.mock('../providerShareUsageStore.js', () => ({
  onProviderShareUsageRecorded: () => () => undefined,
}));

vi.mock('../deviceName.js', () => ({
  deviceName: () => 'DeskA',
}));

vi.mock('../providerShareHost.js', () => ({
  markProviderShareHostActive: vi.fn(),
  refreshProviderShareHost: vi.fn(async () => undefined),
}));

vi.mock('../providerShareQuota.js', () => ({
  readProviderShareQuotaAccounts: vi.fn(async () => []),
}));

vi.mock('../../consoleHandoff.js', () => ({
  buildConsolePageUrl: vi.fn(async () => 'https://auth-a.example/console/personal/provider-shares'),
}));

import { createDesktopProviderShareCustodyService } from '../providerShareCustody.js';

describe('desktop providerShareCustody request fencing', () => {
  beforeEach(() => {
    hoisted.authState = {
      mode: 'cloud',
      isAuthenticated: true,
      user: { id: 'user-a', membershipKind: 'org' },
    };
    hoisted.realm = 'global';
    hoisted.authBaseUrl = 'https://auth-a.example';
    hoisted.deviceId = 'dev-a';
    hoisted.authListeners.clear();
    hoisted.serverApiFetch.mockReset();
    commitVolatileAppSession('cloud', 'user-a', true);
  });

  afterEach(() => {
    commitVolatileAppSession('signed-out', null, true);
  });

  it('prevents 401 refresh and retry under account B when the account switches mid-request', async () => {
    let activeToken = 'token-a';
    const seenAuthHeaders: string[] = [];
    const refresh = vi.fn(async () => true);
    const invalidateSession = vi.fn(async () => undefined);
    const realClient = createServerApiClient({
      fetch: async (_url, init) => {
        const headers = (init?.headers ?? {}) as Record<string, string>;
        seenAuthHeaders.push(headers.Authorization ?? '');
        hoisted.authState = {
          mode: 'cloud',
          isAuthenticated: true,
          user: { id: 'user-b', membershipKind: 'org' },
        };
        hoisted.authBaseUrl = 'https://auth-b.example';
        activeToken = 'token-b';
        commitVolatileAppSession('cloud', 'user-b', true);
        return new Response(JSON.stringify({ code: 'UNAUTHORIZED', message: 'expired' }), {
          status: 401,
          headers: { 'content-type': 'application/json' },
        });
      },
      auth: {
        getAccessToken: () => activeToken,
        refresh,
        invalidateSession,
      },
      locale: () => 'en',
      log: { debug: vi.fn(), warn: vi.fn(), error: vi.fn() },
    });
    hoisted.serverApiFetch.mockImplementation((path, options) => realClient(path, options));

    const service = createDesktopProviderShareCustodyService({
      requireRunning: () => undefined,
      ownedChanged: () => undefined,
    });
    await expect(service.setCustody('anthropic', true)).rejects.toMatchObject({
      code: 'PRECONDITION_FAILED',
    });
    expect(seenAuthHeaders).toEqual(['Bearer token-a']);
    expect(refresh).not.toHaveBeenCalled();
    expect(invalidateSession).not.toHaveBeenCalled();
    service.stop();
  });

  it('fences retry hops on account boundary pending, auth drift, and endpoint drift', async () => {
    hoisted.serverApiFetch.mockImplementation(async (_path, options) => {
      const rawBase = options.baseUrl;
      const resolveBaseUrl = typeof rawBase === 'function' ? rawBase : () => rawBase;
      expect(resolveBaseUrl()).toBe('https://auth-a.example');
      options.beforeHop?.('https://auth-a.example');
      options.beforeDispatch?.();
      expect(options.signal?.aborted).toBe(false);

      const endBoundary = beginAppSessionBoundary();
      try {
        expect(options.signal?.aborted).toBe(true);
        expect(() => resolveBaseUrl()).toThrow('Provider share custody scope changed');
        expect(() => options.beforeHop?.('https://auth-a.example')).toThrow('Provider share custody scope changed');
        expect(() => options.beforeDispatch?.()).toThrow('Provider share custody scope changed');
      } finally {
        endBoundary();
      }
      hoisted.authBaseUrl = 'https://auth-other.example';
      options.beforeHop?.('https://auth-other.example');
      return {};
    });

    const service = createDesktopProviderShareCustodyService({
      requireRunning: () => undefined,
      ownedChanged: () => undefined,
    });
    await expect(service.getCustody('anthropic')).rejects.toMatchObject({
      code: 'PRECONDITION_FAILED',
    });
    service.stop();
  });

  it('aborts in-flight requests when auth state loses org membership without a session switch', async () => {
    hoisted.serverApiFetch.mockImplementation(async (_path, options) => {
      expect(options.signal?.aborted).toBe(false);
      hoisted.authState = {
        mode: 'cloud',
        isAuthenticated: true,
        user: { id: 'user-a', membershipKind: 'personal' },
      };
      for (const listener of hoisted.authListeners) listener(hoisted.authState);
      expect(options.signal?.aborted).toBe(true);
      throw options.signal?.reason;
    });

    const service = createDesktopProviderShareCustodyService({
      requireRunning: () => undefined,
      ownedChanged: () => undefined,
    });
    await expect(service.getCustody('anthropic')).rejects.toMatchObject({
      code: 'PRECONDITION_FAILED',
    });
    service.stop();
  });
});
