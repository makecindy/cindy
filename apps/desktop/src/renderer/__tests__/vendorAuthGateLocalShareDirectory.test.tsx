// @vitest-environment jsdom
import { renderHook } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const { confirm, cachedProviders, receivedShare } = vi.hoisted(() => ({
  confirm: vi.fn(async (_options: Record<string, unknown>) => true),
  cachedProviders: vi.fn((): unknown => null),
  receivedShare: vi.fn((): unknown => null),
}));
vi.mock('electron', () => ({
  app: { getPath: () => '/fixture', getVersion: () => '0.0.0-test' },
  ipcMain: { handle: vi.fn() },
  powerMonitor: { on: vi.fn() },
}));
vi.mock('../../main/logger.js', () => ({
  createLogger: () => ({ info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));
vi.mock('react-router-dom', () => ({ useNavigate: () => vi.fn() }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/components/ui/confirm-dialog-provider', () => ({ useConfirmDialog: () => ({ confirm }) }));
vi.mock('@/hooks/useVendorReadiness', () => ({ useVendorReadiness: () => ({ revalidate: vi.fn() }) }));
vi.mock('@/features/device-link/remoteProjectsStore', () => ({
  remoteProjectsStore: { getDeviceName: () => 'Fixture' },
}));
vi.mock('@/hooks/useDeviceProviders', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/hooks/useDeviceProviders')>()),
  getCachedDeviceProviders: () => cachedProviders(),
}));
vi.mock('@/features/provider-share/providerShareStore', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/features/provider-share/providerShareStore')>()),
  getReceivedProviderShare: () => receivedShare(),
}));

import { useVendorAuthGate } from '@/hooks/useVendorAuthGate';
import { createProviderShareGuestCore, type ProviderShareGuestPorts } from '../../main/device-link/providerShareGuestCore';
import { modelCatalogKey } from '../../shared/controlledModelCatalog';

const SHARE = 'share:selected';
const NEUTRAL = 'logic.confirm.remoteModelUnavailableDescription';
const OWNER_UNAVAILABLE = 'chat.remoteError.REMOTE_AGENT_SHARE_UNAVAILABLE';
const SERVICE_DOWN = '[DEVICE_LINK_NOT_CONNECTED] shared provider service is unavailable';
const catalog = { providers: [{ id: 'shared', name: 'Shared', connected: true, agents: ['pi'], routing: { pi: {} },
  models: { pi: [{ id: 'model', name: 'Model', contextWindow: 32_000, efforts: [] }] } }] };

beforeEach(() => {
  cachedProviders.mockReturnValue(null);
  receivedShare.mockReturnValue(null);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

async function directoryFailure(state: 'stopped' | 'never-loaded' | 'outage'): Promise<Error> {
  const listReceived = vi.fn<() => Promise<unknown>>().mockRejectedValue({ status: 503 });
  if (state === 'outage') {
    listReceived.mockResolvedValueOnce([{ shareId: 'selected', memberId: 'member', providerId: 'shared', providerLabel: 'Shared',
      hostDeviceId: 'owner', deviceName: 'Owner', owner: { displayName: 'Owner', avatarUrl: null, region: 'global' },
      status: 'active', hostOnline: true, hostCapable: true }]);
  }
  const core = createProviderShareGuestCore({
    isAuthenticated: () => true, authRealm: () => 'global', isBoundaryPending: () => false,
    ownerScopeKey: () => 'guest', ownerLifetime: () => 1, shareOwnerKey: () => 'guest',
    ownerPushStamp: () => ({ dataOwnerId: 'guest', ownerGeneration: 1 }),
    hiddenByEncryptedOnly: () => false, hasGuestRoute: () => false,
    listReceived, onAuthorityObservation: () => () => {},
    crossRegion: {
      received: () => [], unavailableShareIds: () => [], isShareListUnavailable: () => false,
      hasUnconfirmedReceivedList: () => false, isReceivedComplete: () => true, isReceivedReady: () => true,
      confirmedRegions: () => ['cn'], membershipConfirmedRegions: () => ['cn'], confirmedRegionBudgets: () => ({}),
      waitForReceived: async () => true, start: () => {}, stop: () => {},
    },
    prefs: { isCredentialConsentSkipped: () => false, retryRemovals: () => {} },
    invalidateMetadata: () => {}, resetStandbyBackoff: () => {},
  } as unknown as ProviderShareGuestPorts);
  try {
    if (state !== 'stopped') {
      core.startProviderShareGuest({ changed: () => {}, settled: () => {} });
      await core.refreshReceivedShares('initial');
      if (state === 'outage') await core.refreshReceivedShares('outage');
    }
    return await core.resolveRemoteAgentTargetWhenReady(SHARE).then(
      () => { throw new Error('directory unexpectedly ready'); },
      (error: Error) => error,
    );
  } finally {
    core.stopProviderShareGuest();
  }
}

async function check(status: () => unknown, providers: () => unknown, deviceId = SHARE) {
  const invoke = vi.fn(async (_device: string, channel: string, args: unknown[]) => {
    const operation = channel === 'maker:model-catalog:read' ? (args[0] as { channel: string }).channel : channel;
    return operation === 'maker:agent:status' ? status() : providers();
  });
  vi.stubGlobal('electronAPI', { deviceLink: { invoke } });
  const { result } = renderHook(() => useVendorAuthGate());
  const outcome = await result.current.checkAndConfirm('pi', { deviceId, existingSessionRoute: true });
  return { ...outcome, reads: invoke.mock.calls.length };
}
const fail = (message: string) => () => { throw new Error(message); };
function expectDialog(description: string) {
  expect(confirm).toHaveBeenCalledExactlyOnceWith({
    title: 'logic.confirm.remoteModelUnavailableTitle', description,
    confirmText: 'logic.confirm.gotIt', showCancel: false, autoFocusConfirm: true,
  });
}

it.each(['stopped', 'never-loaded', 'outage'] as const)(
  'does not blame the owner when this computer cannot read its share directory (%s)', async state => {
    const { message } = await directoryFailure(state);
    const wrapped = fail(`Error invoking remote method 'device-link:invoke': Error: ${message}`);
    await expect(check(wrapped, wrapped)).resolves.toEqual({ proceed: false, reads: 2 });
    expectDialog(NEUTRAL);
  },
);

it.each([
  ['generic disconnect', '[DEVICE_LINK_NOT_CONNECTED] link closed'],
  ['longer text', `${SERVICE_DOWN} for upstream`],
  ['nested text', `[DEVICE_LINK_NOT_CONNECTED] ${SERVICE_DOWN}`],
  ['different case', '[DEVICE_LINK_NOT_CONNECTED] Provider sharing is not ready'],
  ['different code', '[DEVICE_LINK_DEVICE_OFFLINE] shared provider service is unavailable'],
])('keeps the existing text for an unrecognized failure (%s)', async (_name, message) => {
  await expect(check(fail(message), fail(message))).resolves.toMatchObject({ proceed: false });
  expectDialog(OWNER_UNAVAILABLE);
});

it('keeps the existing text for a failure relayed by another task computer', async () => {
  const key = modelCatalogKey(SHARE, 'task-host')!;
  await expect(check(fail(SERVICE_DOWN), fail(SERVICE_DOWN), key)).resolves.toMatchObject({ proceed: false });
  expectDialog(OWNER_UNAVAILABLE);
});

it.each([
  ['DEVICE_LINK_DEVICE_OFFLINE', OWNER_UNAVAILABLE],
  ['REMOTE_AGENT_SHARE_REMOVED', 'chat.remoteError.REMOTE_AGENT_SHARE_REMOVED'],
  ['REMOTE_AGENT_SHARE_PAUSED', 'chat.remoteError.REMOTE_AGENT_SHARE_PAUSED'],
])('prefers what the other read confirmed (%s)', async (code, description) => {
  await check(fail(`[${code}] confirmed`), fail(SERVICE_DOWN));
  expectDialog(description);
  confirm.mockClear();
  await check(fail(SERVICE_DOWN), fail(`[${code}] confirmed`));
  expectDialog(description);
});

it('keeps the owner reason when the share is already known to be offline', async () => {
  receivedShare.mockReturnValue({ shareId: 'selected', status: 'active', hostOnline: false });
  await check(fail(SERVICE_DOWN), fail(SERVICE_DOWN));
  expectDialog(OWNER_UNAVAILABLE);
});

it.each([
  ['paused', OWNER_UNAVAILABLE],
  ['active', NEUTRAL],
])('keeps the possible owner reasons only when the last known state is paused (%s)', async (status, description) => {
  receivedShare.mockReturnValue({ shareId: 'selected', status, hostOnline: true });
  const { message } = await directoryFailure('outage');
  await expect(check(fail(message), fail(message))).resolves.toEqual({ proceed: false, reads: 2 });
  expectDialog(description);
});

it('still queues a known source during a directory outage', async () => {
  cachedProviders.mockReturnValue(catalog);
  await expect(check(fail(SERVICE_DOWN), fail(SERVICE_DOWN))).resolves.toEqual({ proceed: true, reads: 2 });
  expect(confirm).not.toHaveBeenCalled();
});
