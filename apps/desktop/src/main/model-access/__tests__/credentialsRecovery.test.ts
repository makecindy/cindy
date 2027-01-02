import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  boundaryPending: false,
  focus: null as null | (() => void),
  key: null as string | null,
  fetch: vi.fn<(path: string) => Promise<unknown>>(),
}));

vi.mock('electron', () => ({
  app: {
    on: (event: string, listener: () => void) => { if (event === 'browser-window-focus') h.focus = listener; },
    removeListener: () => {}, isPackaged: true, getPath: () => '/nonexistent',
  },
  BrowserWindow: { getAllWindows: () => [] },
  ipcMain: { handle: () => {} },
}));
vi.mock('../../authManager.js', () => ({
  onAuthStateChange: () => {}, getActiveAuthRealm: () => 'global', isPassiveSharedUserDataInstance: () => false,
  getAuthState: () => ({ isAuthenticated: true, user: { id: 'user-a' } }),
}));
vi.mock('../../appSessionState.js', () => ({
  activeOwnerScopeKey: () => 'user-a', isAppSessionBoundaryPending: () => h.boundaryPending,
}));
vi.mock('../../serverApiClient.desktop.js', () => ({
  serverApiFetch: h.fetch, ServerApiError: class ServerApiError extends Error {},
}));
vi.mock('../../maker-host/index.js', () => ({
  scheduleCodexGatewayKeyRefresh: () => {}, prepareCodexForCustomProviderHostChange: async () => {},
  finalizeCodexAfterAuthModeChange: () => {}, cancelCodexAuthModeChange: () => {},
}));
vi.mock('../../secrets/providerSecretStore.js', () => ({
  getProviderSecretStore: () => ({ get: () => h.key, set: (_id: string, key: string) => { h.key = key; return true; } }),
  byokSnapshotSecretIo: {},
}));
vi.mock('../../clientEndpointsService.js', () => ({ getClientEndpoint: () => 'http://model-access.example.test' }));
vi.mock('../../usage/modelPricing.js', () => ({ replaceGatewayModelPricing: () => ({ xd: {} }), trackGatewayModelPricingSync: () => {} }));
vi.mock('../../usage/referenceModelPricing.js', () => ({ broadcastReferenceModelPricing: () => {} }));
vi.mock('../../cindy-brain/index.js', () => ({ createWindowGhostInstallConsentPrompt: vi.fn(), republishGhostRoster: vi.fn() }));
vi.mock('../../plugin-market/service.js', () => ({ getPluginMarketService: () => ({}) }));
vi.mock('../byokIpc.js', () => ({ registerByokIpc: () => {} }));
vi.mock('../../security/trustedAppRenderer.js', () => ({ assertTrustedAppRendererEvent: () => {} }));
vi.mock('../byokRuntime.js', () => ({ createByokRuntime: () => ({ setOwner: () => {}, sync: async () => {}, getStatus: () => ({}) }) }));
vi.mock('../byokCache.js', () => ({ createByokCache: () => ({}) }));
vi.mock('../credentialsStore.js', () => ({
  getModelAccessCredentialsStore: () => ({ getSource: () => 'server', getServerEndpoint: () => null, setServerCredentials: () => {} }),
}));
vi.mock('../../appCapabilities.js', () => ({ getAppCapabilities: () => ({ canUseCindyGateway: true }) }));
vi.mock('../gatewayKeyRejection.js', () => ({ installCindyGatewayKeyRejectionReporter: () => {}, noteCindyGatewayKeyReplaced: () => {} }));
vi.mock('../../cindy-brain/ghostSetupChangeBus.js', () => ({ getGhostSetupChangeBus: () => ({ emitAll: () => {} }) }));
vi.mock('../mediaModels.js', () => ({ listExecutableMediaModels: async () => ({ unavailable: [] }), resetExecutableMediaModelCache: () => {} }));
vi.mock('../quotaCredentialState.js', () => ({ cloudQuotaOwnerKey: () => 'owner', noteQuotaCredentialStatus: () => {}, setQuotaCredentialStatusReader: () => {} }));
vi.mock('../../maker-host/model-disable-store.js', () => ({
  migrateLegacyNamespacedModelDisableOverrides: () => {}, onProviderDisableChange: () => () => {}, readModelDisableOverrides: () => ({}),
}));

import { getModelAccessStatus, initModelAccess, requestByokPickerRefresh, resetModelAccessForTest } from '../index.js';
import { getXdGatewayModels } from '../../maker-host/active-catalog.js';

const CREDENTIALS = '/api/model-access/credentials';
const model = {
  id: 'claude-sonnet-4-5', name: 'claude-sonnet-4-5', contextWindow: 200_000, currency: 'USD', agents: ['claude-code'], mode: 'chat',
  icon: 'anthropic', modalities: { input: ['text'], output: ['text'] }, availability: 'available',
  perAgent: { 'claude-code': { wireProtocol: 'anthropic-messages' } },
};
const credentialRequests = () => h.fetch.mock.calls.filter(([path]) => path === CREDENTIALS).length;

beforeEach(async () => {
  vi.useFakeTimers();
  h.boundaryPending = false;
  h.key = null;
  h.fetch.mockReset().mockRejectedValue(Object.assign(new Error('fixture'), { code: 'GATEWAY_ERROR', statusCode: 502 }));
  initModelAccess();
  await vi.advanceTimersByTimeAsync(10_000);
  expect(getModelAccessStatus()).toMatchObject({ state: 'failed', errorCode: 'SYNC_FAILED' });
  expect(credentialRequests()).toBe(3);
  h.fetch.mockImplementation(async (path) => path === CREDENTIALS
    ? { endpoint: 'https://gateway.example.test', apiKey: 'fixture-key' }
    : { schemaVersion: 5, accountTier: 'paid', models: [model] });
});
afterEach(() => {
  resetModelAccessForTest();
  vi.useRealTimers();
});

it.each([
  ['the window regains focus', () => h.focus!()],
  ['the model picker opens', () => requestByokPickerRefresh()],
])('restores the model list after failed credentials when %s', async (_name, trigger) => {
  trigger();
  await vi.advanceTimersByTimeAsync(0);
  expect(credentialRequests()).toBe(3);

  await vi.advanceTimersByTimeAsync(60_000);
  for (let i = 0; i < 5; i += 1) trigger();
  await vi.advanceTimersByTimeAsync(1_000);
  expect(credentialRequests()).toBe(4);
  expect(getModelAccessStatus().state).toBe('ok');
  expect(getXdGatewayModels().map(({ id }) => id)).toEqual([model.id]);
});

it('does not retry while the account is being switched', async () => {
  await vi.advanceTimersByTimeAsync(60_000);
  h.boundaryPending = true;
  h.focus!();
  requestByokPickerRefresh();
  await vi.advanceTimersByTimeAsync(0);
  expect(credentialRequests()).toBe(3);
});
