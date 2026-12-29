import { afterAll, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => {
  type Pending = { resolve: (value: unknown) => void; reject: (error: unknown) => void };
  const state = {
    auth: { isAuthenticated: true, user: { id: 'user-a' } } as { mode?: string; isAuthenticated: boolean; user: { id: string } | null },
    platformDisabled: false,
    byokReady: false,
    byokReadyChanged: undefined as undefined | (() => void),
    authListeners: [] as Array<(auth: { isAuthenticated: boolean; user: { id: string } | null }) => void>,
    onStatusChange: null as null | ((status: { state: string; source?: string }) => void),
    policy: [] as Array<Pending & { signal?: AbortSignal }>,
    pending: [] as Pending[],
  };
  const listExecutableMediaModelsSpy = vi.fn(async () => ({ unavailable: [] }));
  const next = () => new Promise((resolve, reject) => { state.pending.push({ resolve, reject }); });
  return { state, next, listExecutableMediaModelsSpy };
});

vi.mock('electron', () => ({
  app: { on: () => {}, removeListener: () => {}, isPackaged: true, getPath: () => '/nonexistent' },
  BrowserWindow: { getAllWindows: () => [] },
  ipcMain: { handle: () => {} },
}));
vi.mock('../../authManager.js', () => ({
  onAuthStateChange: (listener: (auth: typeof h.state.auth) => void) => { h.state.authListeners.push(listener); },
  getAuthState: () => h.state.auth,
  getActiveAuthRealm: () => 'global',
  isPassiveSharedUserDataInstance: () => false,
}));
vi.mock('../../serverApiClient.desktop.js', () => ({
  serverApiFetch: (path: string, options?: { signal?: AbortSignal }) => path === '/api/model-access/request-delta'
    ? new Promise((resolve, reject) => { h.state.policy.push({ resolve, reject, signal: options?.signal }); })
    : h.next(),
  ServerApiError: class ServerApiError extends Error {},
}));
vi.mock('../credentialsSync.js', () => ({
  createCredentialsSync: (deps: { onStatusChange: (status: { state: string; source?: string }) => void }) => {
    h.state.onStatusChange = deps.onStatusChange;
    return {
      getStatus: () => ({ state: 'ok' }), sync: async () => ({ state: 'ok' }), retry: async () => ({ state: 'ok' }),
      rotate: async () => ({ state: 'ok' }), resyncAfterKeyRejection: async () => {}, handleAuthChange: () => {},
      handleProviderAccessChange: () => {},
    };
  },
}));
vi.mock('../../maker-host/index.js', () => ({
  scheduleCodexGatewayKeyRefresh: () => {}, prepareCodexForCustomProviderHostChange: async () => {},
  finalizeCodexAfterAuthModeChange: () => {}, cancelCodexAuthModeChange: () => {},
}));
vi.mock('../../secrets/providerSecretStore.js', () => ({
  getProviderSecretStore: () => ({ get: () => null, set: () => true }), byokSnapshotSecretIo: {},
}));
vi.mock('../../clientEndpointsService.js', () => ({ getClientEndpoint: () => 'http://model-access.example.test' }));
vi.mock('../../usage/modelPricing.js', () => ({ replaceGatewayModelPricing: () => ({ xd: {} }), trackGatewayModelPricingSync: () => {} }));
vi.mock('../../usage/referenceModelPricing.js', () => ({ broadcastReferenceModelPricing: () => {} }));
vi.mock('../../cindy-brain/index.js', () => ({
  createWindowGhostInstallConsentPrompt: vi.fn(), republishGhostRoster: vi.fn(),
}));
vi.mock('../../plugin-market/service.js', () => ({
  getPluginMarketService: () => ({ reconcileByokBindings: vi.fn(async () => {}), retryByokBinding: vi.fn() }),
}));
vi.mock('../byokIpc.js', () => ({ registerByokIpc: () => {} }));
vi.mock('../../security/trustedAppRenderer.js', () => ({ assertTrustedAppRendererEvent: () => {} }));
vi.mock('../byokRuntime.js', () => ({
  createByokRuntime: (...args: Parameters<typeof import('../byokRuntime.js').createByokRuntime>) => {
    h.state.byokReadyChanged = args[6];
    return { setOwner: () => {}, sync: async () => {}, getStatus: () => ({}), hasReadyCredentials: () => h.state.byokReady };
  },
}));
vi.mock('../byokCache.js', () => ({ createByokCache: () => ({}) }));
vi.mock('../credentialsStore.js', () => ({ getModelAccessCredentialsStore: () => ({ getServerEndpoint: () => 'http://gateway.example.test' }) }));
vi.mock('../../appCapabilities.js', () => ({ getAppCapabilities: () => ({ canUseCindyGateway: true }) }));
vi.mock('../gatewayKeyRejection.js', () => ({ installCindyGatewayKeyRejectionReporter: () => {}, noteCindyGatewayKeyReplaced: () => {} }));
vi.mock('../../cindy-brain/ghostSetupChangeBus.js', () => ({ getGhostSetupChangeBus: () => ({ emitAll: () => {} }) }));
vi.mock('../mediaModels.js', () => ({ listExecutableMediaModels: h.listExecutableMediaModelsSpy, resetExecutableMediaModelCache: () => {} }));
vi.mock('../quotaCredentialState.js', () => ({ cloudQuotaOwnerKey: () => 'owner', noteQuotaCredentialStatus: () => {}, setQuotaCredentialStatusReader: () => {} }));
vi.mock('../../maker-host/model-disable-store.js', () => ({
  migrateLegacyNamespacedModelDisableOverrides: () => {}, onProviderDisableChange: () => () => {}, readModelDisableOverrides: () => ({ disabledProviders: { xd: h.state.platformDisabled } }),
}));

import { initModelAccess, resetModelAccessForTest } from '../index.js';
import { desktopRequestDeltaStatus } from '../requestDeltaStatus.desktop.js';
import { parseModelsSyncPayload } from '../modelsSyncRefresh.js';
import {
  getActiveCatalog, getXdGatewayModelAccessSnapshot, getXdGatewayModels, markXdGatewayModelAccessUnknown, setXdGatewayModels,
} from '../../maker-host/active-catalog.js';

type HostProviders = { createProviderCatalog: (ports: Record<string, unknown>) =>
  (options: { gateway?: { endpoint: string; credential: string }; ownerId: string; force?: boolean }) => Promise<unknown> };
const hostModule = '../../../../../host/src/agent/providers.mjs';

const model = (id: string, availability: 'available' | 'requires_payment') => ({
  id, name: id, contextWindow: 200_000, currency: 'USD', agents: ['claude-code', 'codex'], mode: 'chat',
  icon: 'anthropic', modalities: { input: ['text'], output: ['text'] }, availability,
  perAgent: { 'claude-code': { wireProtocol: 'anthropic-messages' }, codex: { wireProtocol: 'openai-responses' } },
});
const payload = { schemaVersion: 5, accountTier: 'paid', models: [model('claude-sonnet-4-5', 'available'), model('claude-opus-4-1', 'requires_payment')] };

const snapshot = () => {
  const value = getXdGatewayModelAccessSnapshot();
  const xd = getActiveCatalog().providers.find(provider => provider.id === 'xd');
  return {
    authoritative: value.authoritative, models: value.models.map(m => m.id), paid: [...value.paymentRequiredModelIds].sort(),
    embedding: (xd?.embeddingModels ?? []).length > 0,
  };
};
const settle = async () => { for (let i = 0; i < 25; i += 1) await new Promise(resolve => setTimeout(resolve, 0)); };
const answer = (outcome: 'ok' | 'fail') => {
  const pending = h.state.pending.shift();
  if (!pending) throw new Error('no /models request is pending');
  if (outcome === 'ok') pending.resolve(payload); else pending.reject(new Error('fixture /models failure'));
};

type Snapshot = ReturnType<typeof snapshot>;
const desktopRun = async (steps: (record: () => void) => Promise<void>): Promise<Snapshot[]> => {
  const out: Snapshot[] = [];
  h.state.auth = { isAuthenticated: true, user: { id: 'user-a' } };
  h.state.authListeners = [];
  initModelAccess();
  await steps(() => { out.push(snapshot()); });
  expect(h.state.pending).toEqual([]);
  resetModelAccessForTest();
  return out;
};
const credentialsReady = async () => { h.state.onStatusChange!({ state: 'ok' }); await settle(); };
const switchAccount = async (id: string) => {
  h.state.auth = { isAuthenticated: true, user: { id } };
  for (const listener of h.state.authListeners) listener(h.state.auth);
  await settle();
};

const hostRun = async (steps: (list: (options: { credential: string; ownerId: string; force?: boolean }) => Promise<unknown>, record: () => void) => Promise<void>): Promise<Snapshot[]> => {
  const out: Snapshot[] = [];
  const { createProviderCatalog } = await import(hostModule) as HostProviders;
  const list = createProviderCatalog({
    readProviders: async () => [],
    applyModels: (models: never, options: never) => setXdGatewayModels(models, options),
    readModels: () => getXdGatewayModels(),
    markModelsUnknown: () => markXdGatewayModelAccessUnknown(),
    fetchModels: async () => {
      const parsed = parseModelsSyncPayload(await h.next());
      if (!parsed.ok) throw new Error('HOST_MODEL_ACCESS_INVALID_RESPONSE');
      return parsed.models;
    },
  });
  await steps(({ credential, ownerId, force }) => list({ gateway: { endpoint: 'http://gateway.example.test', credential }, ownerId, force }), () => { out.push(snapshot()); });
  expect(h.state.pending).toEqual([]);
  resetModelAccessForTest();
  return out;
};
const inFlight = async (record: () => void) => { await settle(); record(); };

const both = ['claude-sonnet-4-5', 'claude-opus-4-1'];
const paid = ['claude-opus-4-1'];

describe('Host XD snapshot authority matches the desktop', () => {
  afterAll(() => { resetModelAccessForTest(); });

  it('leaves the same snapshot through success, refresh, failure and account changes', async () => {
    const STATES = ['first round in flight', 'success', 'next round in flight', 'failure after a success', 'account change', 'failure, never succeeded'] as const;
    const desktop = await desktopRun(async (record) => {
      await credentialsReady(); record();
      answer('ok'); await settle(); record();
      await credentialsReady(); record();
      answer('fail'); await settle(); record();
      await switchAccount('user-b'); record();
      await credentialsReady(); answer('fail'); await settle(); record();
    });
    const host = await hostRun(async (list, record) => {
      let call = list({ credential: 'key-a', ownerId: 'owner-a' });
      await inFlight(record); answer('ok'); await call; record();
      call = list({ credential: 'key-a', ownerId: 'owner-a', force: true });
      await inFlight(record); answer('fail'); await call; record();
      call = list({ credential: 'key-b', ownerId: 'owner-b' });
      await inFlight(record); answer('fail'); await call; record();
    });
    expect(Object.fromEntries(STATES.map((state, i) => [state, host[i]])))
      .toEqual(Object.fromEntries(STATES.map((state, i) => [state, desktop[i]])));
    expect(desktop).toEqual([
      { authoritative: false, models: [], paid: [], embedding: true },
      { authoritative: true, models: both, paid, embedding: false },
      { authoritative: false, models: both, paid, embedding: false },
      { authoritative: false, models: ['claude-sonnet-4-5'], paid, embedding: false },
      { authoritative: false, models: [], paid: [], embedding: false },
      { authoritative: false, models: [], paid: [], embedding: false },
    ]);
  });

  it('keeps the bundled embedding fallback through a failed first round after a cold start', async () => {
    const STATES = ['first round in flight', 'first round failed', 'second round in flight', 'first success'] as const;
    const desktop = await desktopRun(async (record) => {
      await credentialsReady(); record();
      answer('fail'); await settle(); record();
      await credentialsReady(); record();
      answer('ok'); await settle(); record();
    });
    const host = await hostRun(async (list, record) => {
      let call = list({ credential: 'key-a', ownerId: 'owner-a' });
      await inFlight(record); answer('fail'); await call; record();
      call = list({ credential: 'key-a', ownerId: 'owner-a' });
      await inFlight(record); answer('ok'); await call; record();
    });
    expect(Object.fromEntries(STATES.map((state, i) => [state, host[i]])))
      .toEqual(Object.fromEntries(STATES.map((state, i) => [state, desktop[i]])));
    expect(desktop).toEqual([
      { authoritative: false, models: [], paid: [], embedding: true },
      { authoritative: false, models: [], paid: [], embedding: true },
      { authoritative: false, models: [], paid: [], embedding: true },
      { authoritative: true, models: both, paid, embedding: false },
    ]);
  });

  it('keeps the last list and payment refusals, non-authoritative, when the same account rotates its key', async () => {
    const STATES = ['success', 'rotated key in flight', 'failure after the rotation', 'success with the rotated key'] as const;
    const desktop = await desktopRun(async (record) => {
      await credentialsReady(); answer('ok'); await settle(); record();
      await credentialsReady(); record();
      answer('fail'); await settle(); record();
      await credentialsReady(); answer('ok'); await settle(); record();
    });
    const host = await hostRun(async (list, record) => {
      let call = list({ credential: 'key-a', ownerId: 'owner-a' });
      await settle(); answer('ok'); await call; record();
      call = list({ credential: 'key-b', ownerId: 'owner-a' });
      await inFlight(record); answer('fail'); await call; record();
      call = list({ credential: 'key-b', ownerId: 'owner-a' });
      await settle(); answer('ok'); await call; record();
    });
    expect(Object.fromEntries(STATES.map((state, i) => [state, host[i]])))
      .toEqual(Object.fromEntries(STATES.map((state, i) => [state, desktop[i]])));
    expect(desktop).toEqual([
      { authoritative: true, models: both, paid, embedding: false },
      { authoritative: false, models: both, paid, embedding: false },
      { authoritative: false, models: ['claude-sonnet-4-5'], paid, embedding: false },
      { authoritative: true, models: both, paid, embedding: false },
    ]);
  });

  it('passes synced gateway models to media Guide preflight instead of re-fetching /models', async () => {
    h.listExecutableMediaModelsSpy.mockClear();
    await desktopRun(async () => {
      await credentialsReady();
      answer('ok');
      await settle();
    });
    expect(h.listExecutableMediaModelsSpy).toHaveBeenCalledWith([], {
      includeDisabled: true,
      forceRefresh: true,
      includeSharedImages: false,
      gatewayModels: payload.models,
    });
  });
});


it('keeps the Desktop delta gate off with cached credentials until authenticated credentials are confirmed', async () => {
  h.state.auth = { mode: 'cloud', isAuthenticated: true, user: { id: 'rollout-user' } };
  h.state.authListeners = [];
  initModelAccess();
  try {
    h.state.onStatusChange!({ state: 'failed', source: 'server' });
    await settle();
    expect(h.state.policy).toHaveLength(0);
    expect(desktopRequestDeltaStatus.isEnabled()).toBe(false);

    h.state.onStatusChange!({ state: 'ok', source: 'server' });
    await settle();
    expect(h.state.policy).toHaveLength(1);
    expect(desktopRequestDeltaStatus.isEnabled()).toBe(false);
    h.state.policy.shift()!.resolve({ enabled: true });
    answer('ok');
    await settle();
    expect(desktopRequestDeltaStatus.isEnabled()).toBe(true);

    h.state.auth = { mode: 'local', isAuthenticated: false, user: null };
    for (const listener of h.state.authListeners) listener(h.state.auth);
    expect(desktopRequestDeltaStatus.isEnabled()).toBe(false);
  } finally {
    resetModelAccessForTest();
  }
});

it('looks up delta rollout from BYOK readiness alone when the Desktop platform provider is disabled', async () => {
  h.state.auth = { mode: 'cloud', isAuthenticated: true, user: { id: 'rollout-user' } };
  h.state.authListeners = [];
  h.state.platformDisabled = true;
  initModelAccess();
  try {
    h.state.onStatusChange!({ state: 'disabled', source: 'server' });
    h.state.byokReadyChanged?.();
    await Promise.resolve();
    expect(h.state.policy).toHaveLength(0);

    h.state.byokReady = true;
    h.state.byokReadyChanged?.();
    h.state.byokReadyChanged?.();
    await Promise.resolve();
    expect(h.state.policy).toHaveLength(1);
    expect(desktopRequestDeltaStatus.isEnabled()).toBe(false);
    h.state.policy.shift()!.resolve({ enabled: true });
    await Promise.resolve();
    expect(desktopRequestDeltaStatus.isEnabled()).toBe(true);

    h.state.byokReady = false;
    h.state.byokReadyChanged?.();
    expect(desktopRequestDeltaStatus.isEnabled()).toBe(false);
  } finally {
    h.state.platformDisabled = false;
    h.state.byokReady = false;
    h.state.byokReadyChanged = undefined;
    resetModelAccessForTest();
  }
});
