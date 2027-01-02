import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  auth: { isAuthenticated: true, user: { id: 'user-a' } } as { isAuthenticated: boolean; user: { id: string } | null },
  authListeners: [] as Array<(auth: unknown) => void>,
  focusListeners: new Set<() => void>(),
  credentialState: 'ok',
  gatewayKey: 'fixture' as string | null,
  warnings: [] as string[],
  onStatusChange: null as null | ((status: { state: string }) => void),
  requests: [] as Array<{ resolve: (value: unknown) => void; reject: (error: unknown) => void }>,
  guides: [] as Array<{ resolve: (value: unknown) => void; reject: (error: unknown) => void }>,
  windowSends: [] as string[],
  migrateDisabledModels: vi.fn(() => false),
}));

vi.mock('electron', () => ({
  app: {
    on: (event: string, listener: () => void) => { if (event === 'browser-window-focus') h.focusListeners.add(listener); },
    removeListener: (_event: string, listener: () => void) => { h.focusListeners.delete(listener); },
    isPackaged: true,
    getPath: () => '/nonexistent',
  },
  BrowserWindow: { getAllWindows: () => [] },
  ipcMain: { handle: () => {} },
}));
vi.mock('../../logger.js', async importOriginal => ({
  ...await importOriginal<typeof import('../../logger.js')>(),
  createLogger: () => ({ debug: () => {}, info: () => {}, error: () => {}, warn: (message: string) => { h.warnings.push(message); } }),
}));
vi.mock('../../authManager.js', () => ({
  onAuthStateChange: (listener: (auth: unknown) => void) => { h.authListeners.push(listener); },
  getAuthState: () => h.auth,
  getActiveAuthRealm: () => 'global',
}));
vi.mock('../../appSessionState.js', () => ({
  activeOwnerScopeKey: () => `${h.auth.user?.id}:1`,
  activeDataOwnerId: () => h.auth.user?.id ?? null,
  getActiveDataOwnerPushStamp: () => ({ dataOwnerId: h.auth.user?.id ?? null, ownerGeneration: 1 }),
  isAppSessionBoundaryPending: () => false,
}));
vi.mock('../../serverApiClient.desktop.js', () => ({
  serverApiFetch: (path: string) => new Promise((resolve, reject) => {
    (path.includes('/models') ? h.requests : h.guides).push({ resolve, reject });
  }),
  ServerApiError: class ServerApiError extends Error {},
}));
vi.mock('../credentialsSync.js', () => ({
  createCredentialsSync: (deps: { onStatusChange: (status: { state: string }) => void }) => {
    h.onStatusChange = deps.onStatusChange;
    const status = async () => ({ state: h.credentialState });
    return {
      getStatus: () => ({ state: h.credentialState }), sync: status, retry: status, rotate: status,
      resyncAfterKeyRejection: async () => {}, handleAuthChange: () => {}, handleProviderAccessChange: () => {},
    };
  },
}));
vi.mock('../../maker-host/index.js', () => ({
  scheduleCodexGatewayKeyRefresh: () => {}, prepareCodexForCustomProviderHostChange: async () => {},
  finalizeCodexAfterAuthModeChange: () => {}, cancelCodexAuthModeChange: () => {},
}));
vi.mock('../../secrets/providerSecretStore.js', () => ({
  getProviderSecretStore: () => ({ get: () => h.gatewayKey, set: () => true }), byokSnapshotSecretIo: {},
}));
vi.mock('../../clientEndpointsService.js', () => ({ getClientEndpoint: () => 'http://model-access.example.test' }));
vi.mock('../../usage/modelPricing.js', () => ({ replaceGatewayModelPricing: () => ({ xd: {} }), trackGatewayModelPricingSync: () => {} }));
vi.mock('../../usage/referenceModelPricing.js', () => ({ broadcastReferenceModelPricing: () => {} }));
vi.mock('../../cindy-brain/index.js', () => ({ createWindowGhostInstallConsentPrompt: vi.fn(), republishGhostRoster: vi.fn() }));
vi.mock('../../plugin-market/service.js', () => ({
  getPluginMarketService: () => ({ reconcileByokBindings: vi.fn(async () => {}), retryByokBinding: vi.fn() }),
}));
vi.mock('../byokIpc.js', () => ({ registerByokIpc: () => {} }));
vi.mock('../../security/trustedAppRenderer.js', () => ({ assertTrustedAppRendererEvent: () => {} }));
vi.mock('../byokRuntime.js', () => ({ createByokRuntime: () => ({ setOwner: () => {}, sync: async () => {}, getStatus: () => ({}) }) }));
vi.mock('../byokCache.js', () => ({ createByokCache: () => ({}) }));
vi.mock('../credentialsStore.js', () => ({ getModelAccessCredentialsStore: () => ({}) }));
vi.mock('../../appCapabilities.js', () => ({ getAppCapabilities: () => ({ canUseCindyGateway: true }) }));
vi.mock('../gatewayKeyRejection.js', () => ({ installCindyGatewayKeyRejectionReporter: () => {}, noteCindyGatewayKeyReplaced: () => {} }));
vi.mock('../../cindy-brain/ghostSetupChangeBus.js', () => ({ getGhostSetupChangeBus: () => ({ emitAll: () => {} }) }));
vi.mock('../quotaCredentialState.js', () => ({ cloudQuotaOwnerKey: () => 'owner', noteQuotaCredentialStatus: () => {}, setQuotaCredentialStatusReader: () => {} }));
vi.mock('../../maker-host/model-disable-store.js', async importOriginal => ({
  ...await importOriginal<typeof import('../../maker-host/model-disable-store.js')>(),
  migrateLegacyNamespacedModelDisableOverrides: h.migrateDisabledModels,
  onProviderDisableChange: () => () => {},
  readModelDisableOverrides: () => ({}),
}));

import type { Envelope, InvokeResultPayload } from '@cindy/device-link';
import {
  getActiveCatalog, isXdSilentSwitchPreviewSettled, setActiveCatalogChangedListener, setXdGatewayModels,
} from '../../maker-host/active-catalog.js';
import { createSelectableModelsBroadcast } from '../../maker-host/selectableModelsBroadcastCore.js';
import { setBroadcastTapListener, tapWindowBroadcast } from '../../device-link/broadcast-tap.js';
import {
  handleProviderMetadataSourcePush,
  invalidateProviderMetadataContinuity,
  invokeProviderMetadataContinuity,
} from '../../device-link/providerMetadataContinuity.js';
import { initModelAccess, resetModelAccessForTest, XD_MODELS_FOREGROUND_REFRESH_INTERVAL_MS } from '../index.js';
import { isMediaModelExecutable, resetExecutableMediaModelCache } from '../mediaModels.js';

const SOURCE = 'model-computer';
const VIDEO = 'studio/video-one';

const chat = (id: string, extra: Record<string, unknown> = {}) => ({
  id, name: id, contextWindow: 200_000, currency: 'USD', agents: ['claude-code', 'codex'], mode: 'chat',
  icon: 'anthropic', modalities: { input: ['text'], output: ['text'] }, availability: 'available',
  perAgent: { 'claude-code': { wireProtocol: 'anthropic-messages' }, codex: { wireProtocol: 'openai-responses' } },
  ...extra,
});
const auto = chat('auto', { agents: ['pi'], silentSwitch: true, perAgent: { pi: { wireProtocol: 'openai-responses' } } });
const video = {
  id: VIDEO, name: 'Video One', currency: 'USD', agents: [], mode: 'video_generation', availability: 'available',
  modalities: { input: ['text'], output: ['video'] },
};
const catalog = (...models: unknown[]) => ({ schemaVersion: 5, accountTier: 'paid', models: structuredClone(models) });

const settle = async () => { for (let i = 0; i < 25; i += 1) await vi.advanceTimersByTimeAsync(0); };
const take = (queue: typeof h.requests) => {
  const pending = queue.shift();
  if (!pending) throw new Error('no request is pending');
  return pending;
};

let pushes: string[];
let failures: unknown[];
let reads: number;

const xdModel = (agent: 'pi', id: string) =>
  getActiveCatalog().providers.find(provider => provider.id === 'xd')?.models[agent]?.find(model => model.id === id);

const focus = async () => {
  await vi.advanceTimersByTimeAsync(XD_MODELS_FOREGROUND_REFRESH_INTERVAL_MS);
  for (const listener of h.focusListeners) listener();
  await settle();
};
const answerModels = async (payload: unknown) => { take(h.requests).resolve(payload); await settle(); };
const videoGuide = (capabilities: string[]) => ({ modelId: VIDEO, guide: {
  schemaVersion: 1, guideId: 'guide-video-one', revision: '1',
  operations: capabilities.map(capability => ({
    capability,
    request: { method: 'POST', path: '/videos', timeoutMs: 1_000, maxRequestBytes: 1_024, maxResponseBytes: 1_024 },
    response: { mode: 'sync', media: [{ path: ['url'], encoding: 'url', kind: 'video', allowedUrlHosts: ['example.com'] }] },
    instructions: 'Send the request.', exampleBody: {}, inputSchema: { type: 'object' },
  })),
} });
const answerGuides = async (guides: unknown[] = [videoGuide(['video.generate'])]) => {
  while (h.guides.length) take(h.guides).resolve({ guides });
  await settle();
};
const start = async (payload: unknown) => {
  initModelAccess();
  h.onStatusChange!({ state: 'ok' });
  await settle();
  await answerModels(payload);
  await answerGuides();
  pushes.length = 0;
  h.windowSends.length = 0;
};
const beginRead = () => {
  let finish: () => void = () => {};
  const request = () => new Promise<InvokeResultPayload>(resolve => {
    reads += 1;
    finish = () => resolve({ ok: true, result: {
      providers: [{ id: 'xd' }], providerContinuity: { stale: false, remainingMs: 30 * 60_000 },
    } });
  });
  const result = invokeProviderMetadataContinuity(SOURCE, 'maker:provider:list', [], request)
    .catch(error => { failures.push(error); });
  return { finish: async () => { finish(); await settle(); }, result };
};

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] });
  h.auth = { isAuthenticated: true, user: { id: 'user-a' } };
  h.credentialState = 'ok';
  h.gatewayKey = 'fixture';
  h.warnings.length = 0;
  h.migrateDisabledModels.mockReset().mockReturnValue(false);
  pushes = [];
  failures = [];
  reads = 0;
  invalidateProviderMetadataContinuity();
  setBroadcastTapListener((channel, payload) => {
    pushes.push(channel);
    handleProviderMetadataSourcePush({ v: 1, kind: 'push', src: SOURCE, payload: { channel, payload } } as Envelope);
  });
  const broadcast = createSelectableModelsBroadcast({
    refreshCapabilities: () => {}, refreshModelGroups: () => {}, refreshProviderAccess: () => {},
    windows: () => [{ isDestroyed: () => false, webContents: { send: channel => { h.windowSends.push(channel); } } }],
    notifyRemote: (channel, payload) => { tapWindowBroadcast(channel, payload); },
    notifyLocalProviders: () => {}, refreshReferencePricing: () => {}, warn: () => {},
  });
  setActiveCatalogChangedListener((revision, ...scope) => broadcast({ revision }, ...scope));
});

afterEach(async () => {
  h.requests.length = 0;
  h.guides.length = 0;
  resetModelAccessForTest();
  setActiveCatalogChangedListener(null);
  setBroadcastTapListener(null);
  setXdGatewayModels([]);
  h.authListeners.length = 0;
  h.focusListeners.clear();
  vi.useRealTimers();
});

describe('remote notices from a gateway model sync', () => {
  const directory = () => catalog(chat('claude-sonnet-4-5'), auto, video);

  it('lets a remote read finish when a window focus re-syncs an unchanged directory', async () => {
    await start(directory());
    expect(isMediaModelExecutable(VIDEO, 'video.generate')).toBe(true);

    const read = beginRead();
    await focus();
    await read.finish();
    await answerModels(directory());
    expect(isMediaModelExecutable(VIDEO, 'video.generate')).toBe(true);
    await read.finish();
    await answerGuides();
    await read.finish();
    await read.result;

    expect({ pushes: pushes.length, reads, failures: failures.length }).toEqual({ pushes: 0, reads: 1, failures: 0 });
    expect(h.windowSends).toHaveLength(3);
  });

  it('announces one real chat change once and lets the remote read recover', async () => {
    await start(directory());

    const read = beginRead();
    await focus();
    await answerModels(catalog(chat('claude-sonnet-4-5'), chat('claude-opus-5-6'), auto, video));
    expect(pushes).toEqual(['maker:provider:changed']);
    await read.finish();
    await answerGuides();
    await read.finish();
    await read.result;

    expect({ pushes: pushes.length, reads, failures: failures.length }).toEqual({ pushes: 1, reads: 2, failures: 0 });
  });

  it('withdraws the silent switch preview locally while remote readers keep the settled one', async () => {
    await start(directory());
    expect(xdModel('pi', 'auto')?.silentSwitch).toBe(true);
    await focus();
    expect(xdModel('pi', 'auto')?.silentSwitch).toBeUndefined();
    expect(isXdSilentSwitchPreviewSettled('xd', 'pi', 'auto')).toBe(true);
    expect(isXdSilentSwitchPreviewSettled('xd', 'pi', 'claude-sonnet-4-5')).toBe(false);
    expect(isXdSilentSwitchPreviewSettled('other', 'pi', 'auto')).toBe(false);

    take(h.requests).reject(new Error('directory unavailable'));
    await settle();
    expect(pushes).toHaveLength(1);
    expect(isXdSilentSwitchPreviewSettled('xd', 'pi', 'auto')).toBe(false);
    expect(xdModel('pi', 'auto')?.silentSwitch).toBeUndefined();

    await focus();
    await answerModels(directory());
    expect(pushes).toHaveLength(2);
    expect(xdModel('pi', 'auto')?.silentSwitch).toBe(true);
  });

  it('announces a media capability change that leaves the model list untouched', async () => {
    await start(directory());
    await focus();
    await answerModels(directory());
    expect(pushes).toEqual([]);
    await answerGuides([]);
    expect(isMediaModelExecutable(VIDEO, 'video.generate')).toBe(false);
    expect(pushes).toHaveLength(1);
  });

  it('announces recovered media after a failed preflight', async () => {
    initModelAccess();
    h.onStatusChange!({ state: 'ok' });
    await settle();
    await answerModels(directory());
    take(h.guides).reject(new Error('guide directory unavailable'));
    await settle();
    pushes.length = 0;
    await focus();
    await answerModels(directory());
    await answerGuides();
    expect(isMediaModelExecutable(VIDEO, 'video.generate')).toBe(true);
    expect(pushes).toHaveLength(1);
  });

  it.each(['answered', 'failed'])('announces a removed gateway key when the next directory request is %s', async (outcome) => {
    await start(catalog(chat('claude-sonnet-4-5')));
    h.gatewayKey = null;
    h.onStatusChange!({ state: 'ok' });
    await settle();
    if (outcome === 'answered') await answerModels(catalog(chat('claude-sonnet-4-5')));
    else {
      take(h.requests).reject(new Error('directory unavailable'));
      await settle();
    }
    expect(pushes).toHaveLength(1);
  });

  it('announces media restored after another entry point cleared the verified guides', async () => {
    await start(directory());
    resetExecutableMediaModelCache();
    expect(isMediaModelExecutable(VIDEO, 'video.generate')).toBe(false);
    await focus();
    await answerModels(directory());
    await answerGuides();
    expect(isMediaModelExecutable(VIDEO, 'video.generate')).toBe(true);
    expect(pushes).toHaveLength(1);
    await focus();
    await answerModels(directory());
    await answerGuides();
    expect(pushes).toHaveLength(1);
  });

  it('announces cleared media once while guide refreshes fail and again when they recover', async () => {
    await start(directory());
    resetExecutableMediaModelCache();
    const counts: number[] = [];
    for (const outcome of ['rejected', 'rejected', 'answered']) {
      await focus();
      await answerModels(directory());
      if (outcome === 'answered') await answerGuides();
      else {
        take(h.guides).reject(new Error('guide directory unavailable'));
        await settle();
      }
      counts.push(pushes.length);
    }
    expect(counts).toEqual([1, 1, 2]);
    expect(isMediaModelExecutable(VIDEO, 'video.generate')).toBe(true);
    expect(xdModel('pi', 'auto')?.silentSwitch).toBe(true);
  });

  it('keeps verified media and logs once while guide refreshes keep failing', async () => {
    await start(directory());
    for (let round = 0; round < 2; round += 1) {
      await focus();
      await answerModels(directory());
      take(h.guides).reject(new Error('guide directory unavailable'));
      await settle();
      expect(isMediaModelExecutable(VIDEO, 'video.generate')).toBe(true);
    }
    expect(h.warnings.filter(message => message.includes('keeping last verified Guides'))).toHaveLength(1);
    await focus();
    await answerModels(directory());
    await answerGuides();
    expect(pushes).toEqual([]);
  });

  it('announces a completed model access migration even when the directory is unchanged', async () => {
    await start(directory());
    h.migrateDisabledModels.mockReturnValueOnce(true);
    await focus();
    await answerModels(directory());
    expect(pushes).toHaveLength(1);
  });

  it.each(['credential failure', 'account change', 'empty directory'])('announces %s without waiting for media', async (boundary) => {
    await start(directory());
    if (boundary === 'credential failure') {
      h.credentialState = 'failed';
      h.onStatusChange!({ state: 'failed' });
    } else if (boundary === 'account change') {
      h.auth = { isAuthenticated: true, user: { id: 'user-b' } };
      for (const listener of h.authListeners) listener(h.auth);
    } else {
      await focus();
      await answerModels(catalog());
    }
    expect(pushes).toHaveLength(1);
    expect(xdModel('pi', 'auto')).toBeUndefined();
    expect(isMediaModelExecutable(VIDEO, 'video.generate')).toBe(false);
  });

  it('announces the restored directory when an older sync lands after a credential failure', async () => {
    await start(directory());
    await focus();
    h.onStatusChange!({ state: 'failed' });
    expect(pushes).toHaveLength(1);
    await answerModels(directory());
    expect(pushes).toHaveLength(2);
  });
});
