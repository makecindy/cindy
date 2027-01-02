import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { ProviderView } from '@cindy/model-providers';
import { createProviderGroupDirectory } from '../provider-group/directory';
import { onProviderDirectoryDenied, providerDirectoryGeneration } from '../device-link/providerMetadataContinuity.js';
import { MemberPolicyPublishedError } from '../device-link/memberWriteFence.js';

const capabilities = vi.hoisted(() => ({ canUseDeviceLink: true }));
const metadataOwner = vi.hoisted(() => ({ key: 'directory-owner-a', generation: 0 }));
const dataPath = vi.hoisted(() => ({ available: vi.fn<(deviceId: string) => boolean>(() => false) }));
vi.mock('../appSessionState.js', async importOriginal => ({
  ...await importOriginal<typeof import('../appSessionState.js')>(), activeOwnerScopeKey: () => `${metadataOwner.key}:${metadataOwner.generation}`,
}));
vi.mock('../clientEndpointsService.js', async importOriginal => ({
  ...await importOriginal<typeof import('../clientEndpointsService.js')>(),
  getClientEndpoint: () => 'https://continuity.test.invalid',
}));

const relayScope = vi.hoisted(() => ({ baseUrl: 'https://relay-a.test.invalid' }));
vi.mock('../device-link/deviceLinkApi.desktop.js', () => ({
  deviceLinkApiFetch: vi.fn(),
  resolveDeviceLinkApiBase: () => relayScope.baseUrl,
}));

vi.mock('../device-link/filePeer', () => ({
  tryUploadPeerAttachment: vi.fn(async () => null),
}));

vi.mock('electron', () => ({
  ipcMain: { handle: vi.fn() },
  app: { getPath: () => '/tmp' },
}));
vi.mock('../serverApiClient.desktop', () => {
  class ServerApiError extends Error {
    constructor(
      public readonly code: string,
      public readonly statusCode: number,
      message: string,
      public readonly retryAt?: number,
      public readonly servedBaseUrl?: string,
    ) {
      super(message);
    }
  }
  return { ServerApiError, serverApiFetch: vi.fn() };
});
vi.mock('./index', () => ({
  getDeviceLinkStatus: () => 'online',
  getDeviceLinkPeerLinks: () => ({ links: [], relayRttMs: null }),
  hasOfflineDirectPath: () => false,
  isDeviceDataPathAvailable: dataPath.available,
  getDirectDataDeviceIds: () => [],
  getDeviceLinkConnectionIssue: () => null,
  isDeviceLinkStandby: () => false,
  getDeviceIdentityConflict: () => null,
  getUnresponsiveDeviceIds: () => [],
  getUntrustedTransportDeviceIds: () => [],
  getRevokedByRemoteDeviceIds: () => [],
  isAccessRevokedByPeer: () => false,
  clearPeerUntrustedTransport: vi.fn(),
  setKeepAwakeEnabled: vi.fn(),
  setRemoteTerminalEnabled: vi.fn(),
  setRemotePowerControlEnabled: vi.fn(),
  setWolTrustedProxyDevice: vi.fn(async () => []),
  getSelfDeviceId: () => 'self',
  rejoinThisDevice: vi.fn(),
  providerShareHostInvoke: vi.fn(),
  revokeController: vi.fn(),
  restoreController: vi.fn(),
  beginControllerDisplayNameDirectoryRefresh: () => 1,
  isLatestControllerDisplayNameDirectoryRefresh: () => true,
  waitForNewerControllerDisplayNameDirectoryRefresh: vi.fn(async () => {}),
  isPeerControlAvailable: () => true,
  getPeerControlState: () => ({ online: true, available: true, disabled: false }),
  captureRemoteControlTargetAccess: () => () => {},
  isPresenceFreshAfterRequest: () => false,
  forgetPeerControlState: () => {},
  clearDeviceResponsiveness: vi.fn(),
  setRemoteControlEnabled: vi.fn(),
  openRemoteLink: vi.fn(),
  closeRemoteLink: vi.fn(),
  getRemoteLinkCloseEpoch: () => 0,
  remoteInvoke: vi.fn(),
  remoteSubscribe: vi.fn(),
  remoteUnsubscribe: vi.fn(),
  disconnectAllControllers: vi.fn(),
  disconnectOneController: vi.fn(),
  broadcast: vi.fn(),
  applyControllerPresenceListSnapshot: vi.fn(),
  captureControllerDisplayNameRequestEpoch: () => 0,
  captureControllerPresenceRequestEpoch: () => 0,
  readControllerDisplayNameFreshnessSince: () => ({
    changedAfterRequest: false,
    authoritativeName: null,
  }),
}));
vi.mock('../device-link/index', () => ({
  onRemoteLinkClosed: () => () => undefined,
  getDeviceLinkStatus: () => 'online',
  noteControllerDisplayName: vi.fn(),
  getDeviceLinkPeerLinks: () => ({ links: [], relayRttMs: null }),
  hasOfflineDirectPath: () => false,
  isDeviceDataPathAvailable: dataPath.available,
  clearDeviceResponsiveness: vi.fn(),
  getDirectDataDeviceIds: () => [],
  getDeviceLinkConnectionIssue: () => null,
  isDeviceLinkStandby: () => false,
  getDeviceIdentityConflict: () => null,
  getUnresponsiveDeviceIds: () => [],
  getUntrustedTransportDeviceIds: () => [],
  getRevokedByRemoteDeviceIds: () => [],
  isAccessRevokedByPeer: () => false,
  clearPeerUntrustedTransport: vi.fn(),
  setKeepAwakeEnabled: vi.fn(),
  setRemoteTerminalEnabled: vi.fn(),
  setRemotePowerControlEnabled: vi.fn(),
  setWolTrustedProxyDevice: vi.fn(async () => []),
  getSelfDeviceId: () => 'self',
  rejoinThisDevice: vi.fn(),
  providerShareHostInvoke: vi.fn(),
  revokeController: vi.fn(),
  restoreController: vi.fn(),
  beginControllerDisplayNameDirectoryRefresh: () => 1,
  isLatestControllerDisplayNameDirectoryRefresh: () => true,
  waitForNewerControllerDisplayNameDirectoryRefresh: vi.fn(async () => {}),
  isPeerControlAvailable: () => true,
  getPeerControlState: () => ({ online: true, available: true, disabled: false }),
  captureRemoteControlTargetAccess: () => () => {},
  isPresenceFreshAfterRequest: () => false,
  forgetPeerControlState: () => {},
  setRemoteControlEnabled: vi.fn(),
  openRemoteLink: vi.fn(),
  closeRemoteLink: vi.fn(),
  getRemoteLinkCloseEpoch: () => 0,
  remoteInvoke: vi.fn(),
  remoteSubscribe: vi.fn(),
  remoteUnsubscribe: vi.fn(),
  disconnectAllControllers: vi.fn(),
  disconnectOneController: vi.fn(),
  broadcast: vi.fn(),
  applyControllerPresenceListSnapshot: vi.fn(),
  applyControllerDisplayNameListSnapshot: vi.fn(),
  captureControllerDisplayNameRequestEpoch: () => 0,
  captureControllerPresenceRequestEpoch: () => 0,
  readControllerDisplayNameFreshnessSince: () => ({
    changedAfterRequest: false,
    authoritativeName: null,
  }),
}));
vi.mock('../device-link/dispatch.desktop', () => ({
  getActiveControllers: () => [],
}));
vi.mock('../device-link/settings-store.desktop', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../device-link/settings-store.desktop')>();
  return {
    ...actual,
    readDeviceLinkSettings: () => ({
      remoteControlEnabled: false,
      keepAwake: false,
      revokedControllers: [],
      disabledControlDeviceIds: [],
      lastKnownDeviceNames: {},
    }),
  };
});
vi.mock('../logger', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));
vi.mock('../appCapabilities.js', () => ({
  getAppCapabilities: () => ({
    canUseDeviceLink: capabilities.canUseDeviceLink,
  }),
}));

import { rejoinRemovedDevice } from '../device-link/deviceRejoin.js';
import {
  handleGetState,
  handleSetEnabled,
  handleSetKeepAwake,
  handleRejoin,
  handleSetDeviceControlEnabled,
  handleListDevices,
  readWolDirectorySnapshotForListResult,
  defaultDeps,
  __resetDeviceListCoalescingForTests,
  handleRenameDevice,
  handleDeleteDevice,
  handleOpenLink,
  handleCloseLink,
  handleInvoke,
  handleSubscribe,
  handleUnsubscribe,
  handleDisconnectOne,
  handleRevoke,
  handleRestore,
  retryUnsubscribeAfterWindowGone,
  isCrossDocumentMainFrameNavigation,
  type DeviceLinkIpcDeps,
} from '../device-link/ipc';
import { DeviceLinkError, PLUGIN_OAUTH_CHANNEL, PLUGIN_SECRET_LOCAL_CHANNEL } from '@cindy/device-link';
import {
  PEER_APP_UNAVAILABLE_REMOTE_ERROR_MARKERS,
  isTransientRemoteError,
  withTransientRemoteRetry,
} from '@cindy/maker-shared/device-link-contract';
import { MCP_APPS_INVOKE } from '../../shared/mcpApps.js';
import { invokeWithClosedLinkRecovery } from '../device-link/linkRecovery';
import { ServerApiError } from '../serverApiClient.desktop';
import { directoryRetryDeadline } from '../device-link/directoryThrottle';

import { createIpcError } from '../../shared/ipc-errors';
import { ReviewArtifactAuthorizationError } from '../reviewer/reviewArtifactAuthorization';
import {
  __testing as settingsTesting,
  normalizeCachedDeviceName,
} from '../device-link/settings-store.desktop';
import { __testing as refcountTesting } from '../device-link/subscriptionRefcount';
import { setSelfHostedRelaySource } from '../device-link/selfHostedRelayRouting';
import { parseLocalSourceMissing } from '../../shared/attachmentSafety';
import { createCachedWorkerAgentLocationsReader } from '../maker-ipc/workerAgentLocations.js';
import { extractIpcError } from '../../shared/ipcError';
import {
  applyControllerDisplayNamePresence,
  createControllerDisplayNameFreshnessTracker,
  getControllerDisplayNameFreshnessSince,
  resetControllerDisplayNameFreshness,
} from '../device-link/controllerDisplayNameFreshness';

function makeDeps(overrides?: Partial<DeviceLinkIpcDeps>): DeviceLinkIpcDeps {
  return {
    getState: () => ({
      remoteControlEnabled: true,
      keepAwake: false,
      linkStatus: 'online',
      connectionIssue: null,
      standby: false,
      controlledBy: [],
      revokedControllers: [],
      disabledControlDeviceIds: [],
      unresponsiveDeviceIds: [],
    }),
    getPeerLinks: vi.fn(() => ({ links: [], relayRttMs: null })),
    setEnabled: vi.fn(),
    setKeepAwake: vi.fn(),
    apiFetch: vi.fn().mockResolvedValue({ devices: [] }),
    openLink: vi.fn().mockResolvedValue({ appVersion: '1.0.0', allowlistHash: 'abc' }),
    closeLink: vi.fn(() => 1),
    invoke: vi.fn().mockResolvedValue({ ok: true, result: null }),
    subscribe: vi.fn().mockResolvedValue({ ok: true, result: { ok: true } }),
    unsubscribe: vi.fn().mockResolvedValue({ ok: true, result: { ok: true } }),
    disconnectAll: vi.fn(),
    disconnectOne: vi.fn(),
    revoke: vi.fn(),
    restore: vi.fn(),
    setDeviceControlEnabled: vi.fn(async () => []),
    clearDeviceResponsiveness: vi.fn(),
    broadcast: vi.fn(),
    readLastKnownDeviceNames: vi.fn(() => ({})),
    rememberLastKnownDeviceName: vi.fn(async () => false),
    forgetLastKnownDeviceName: vi.fn(async () => false),
    applyControllerDisplayNameListSnapshot: vi.fn(),
    applyControllerPresenceListSnapshot: vi.fn(),
    beginControllerDisplayNameDirectoryRefresh: vi.fn(() => 1),
    captureControllerDisplayNameRequestEpoch: vi.fn(() => 0),
    captureControllerPresenceRequestEpoch: vi.fn(() => 0),
    isLatestControllerDisplayNameDirectoryRefresh: vi.fn(() => true),
    waitForNewerControllerDisplayNameDirectoryRefresh: vi.fn(async () => {}),
    readControllerDisplayNameFreshnessSince: vi.fn(() => ({
      changedAfterRequest: false,
      authoritativeName: null,
    })),
    ...overrides,
  };
}

describe('device-link IPC handlers', () => {
  it.each([
    [{ isMainFrame: true, isSameDocument: false }, undefined, undefined],
    [{}, false, true],
  ])('recognizes cross-document main-frame navigation from details or legacy arguments', (details, inPlace, isMainFrame) => {
    expect(isCrossDocumentMainFrameNavigation(details, inPlace, isMainFrame)).toBe(true);
  });

  it.each([PLUGIN_OAUTH_CHANNEL, PLUGIN_SECRET_LOCAL_CHANNEL])('never forwards %s from the generic Renderer tunnel', async channel => {
    const deps = makeDeps();
    await expect(handleInvoke(deps, 'cloud', channel, [{ op: 'capabilities' }])).rejects.toThrow('PERMISSION_DENIED');
    expect(deps.invoke).not.toHaveBeenCalled();
  });
  beforeEach(() => {
    refcountTesting.reset();
    capabilities.canUseDeviceLink = true;
    metadataOwner.key = 'directory-owner-a';
    metadataOwner.generation = 0;
    __resetDeviceListCoalescingForTests();
    vi.restoreAllMocks();
    dataPath.available.mockReset().mockReturnValue(false);
  });

  it('getState 透传 deps 状态', () => {
    expect(handleGetState(makeDeps())).toEqual({
      remoteControlEnabled: true,
      keepAwake: false,
      linkStatus: 'online',
      connectionIssue: null,
      standby: false,
      controlledBy: [],
      revokedControllers: [],
      disabledControlDeviceIds: [],
      unresponsiveDeviceIds: [],
    });
  });

  it('getState 透传待命状态', () => {
    const deps = makeDeps({
      getState: () => ({
        remoteControlEnabled: true,
        keepAwake: false,
        linkStatus: 'stopped',
        connectionIssue: null,
        standby: true,
        controlledBy: [],
        revokedControllers: [],
        disabledControlDeviceIds: [],
        unresponsiveDeviceIds: [],
      }),
    });
    expect(handleGetState(deps).standby).toBe(true);
  });

  it('getState 透传 revokedByRemoteDeviceIds 并在登出时清零', () => {
    const deps = makeDeps({
      getState: () => ({
        remoteControlEnabled: true,
        keepAwake: false,
        linkStatus: 'online',
        connectionIssue: null,
        standby: false,
        controlledBy: [],
        revokedControllers: [],
        disabledControlDeviceIds: [],
        revokedByRemoteDeviceIds: ['peer-revoked'],
        unresponsiveDeviceIds: [],
      }),
    });
    expect(handleGetState(deps).revokedByRemoteDeviceIds).toEqual(['peer-revoked']);
    capabilities.canUseDeviceLink = false;
    expect(handleGetState(deps).revokedByRemoteDeviceIds).toEqual([]);
  });

  it('getState: local/signed-out sessions expose sleep settings without device-link account state', () => {
    capabilities.canUseDeviceLink = false;
    const deps = makeDeps({
      getState: () => ({
        remoteControlEnabled: true,
        keepAwake: true,
        keepAwakeOnBattery: false,
        hasBattery: true,
        linkStatus: 'online',
        connectionIssue: {
          kind: 'auth-failed',
          closeCode: 401,
          detail: 'account state',
          at: 123,
        },
        standby: false,
        controlledBy: [{ deviceId: 'controller-1', name: 'Other device' }],
        revokedControllers: ['revoked-1'],
        disabledControlDeviceIds: ['disabled-1'],
        unresponsiveDeviceIds: ['unresponsive-1'],
        untrustedTransportDeviceIds: ['untrusted-1'],
      }),
    });

    expect(handleGetState(deps)).toEqual({
      remoteControlEnabled: false,
      remoteTerminalEnabled: false,
      keepAwake: true,
      keepAwakeOnBattery: false,
      hasBattery: true,
      linkStatus: 'stopped',
      connectionIssue: null,
      standby: false,
      controlledBy: [],
      revokedControllers: [],
      disabledControlDeviceIds: [],
      revokedByRemoteDeviceIds: [],
      unresponsiveDeviceIds: [],
      untrustedTransportDeviceIds: [],
    });
  });

  it('setEnabled:布尔校验 + 调 deps', async () => {
    const deps = makeDeps();
    await expect(handleSetEnabled(deps, true)).resolves.toEqual({ remoteControlEnabled: true });
    expect(deps.setEnabled).toHaveBeenCalledWith(true);

    await expect(handleSetEnabled(deps, 'yes')).rejects.toThrowError(/\[INVALID_PARAMS\]/);
    await expect(handleSetEnabled(deps, undefined)).rejects.toThrowError(/\[INVALID_PARAMS\]/);
  });

  it('setKeepAwake:布尔校验 + 调 deps', async () => {
    const deps = makeDeps();
    await expect(handleSetKeepAwake(deps, true)).resolves.toEqual({ keepAwake: true });
    expect(deps.setKeepAwake).toHaveBeenCalledWith(true);

    await expect(handleSetKeepAwake(deps, false)).resolves.toEqual({ keepAwake: false });
    expect(deps.setKeepAwake).toHaveBeenCalledWith(false);
    await expect(handleSetKeepAwake(deps, true, 'battery')).resolves.toEqual({ keepAwakeOnBattery: true });
    expect(deps.setKeepAwake).toHaveBeenCalledWith(true, 'battery');
    await expect(handleSetKeepAwake(deps, false, 'ac')).resolves.toEqual({ keepAwake: false });
    expect(deps.setKeepAwake).toHaveBeenCalledWith(false, 'ac');

    await expect(handleSetKeepAwake(deps, 'yes')).rejects.toThrowError(/\[INVALID_PARAMS\]/);
    await expect(handleSetKeepAwake(deps, undefined)).rejects.toThrowError(/\[INVALID_PARAMS\]/);
    await expect(handleSetKeepAwake(deps, true, 'both')).rejects.toThrowError(/\[INVALID_PARAMS\]/);
    expect(deps.setKeepAwake).toHaveBeenCalledTimes(4);
  });

  it.each([
    ['DEVICE_REENROLLMENT_REQUIRES_APPROVAL', 'AGENT_NET_REJOIN_REQUIRES_APPROVAL'],
    ['DEVICE_REVOKED', 'PRECONDITION_FAILED'],
  ])('preserves encrypted-only rejection across IPC for %s', async (reason, code) => {
    const restartConnection = vi.fn();
    const deps = makeDeps({
      rejoin: () => rejoinRemovedDevice({
        selfHostedRelaySelected: () => false,
        officialFetch: async () => ({}),
        rejoinAgentNet: async () => { throw Object.assign(new Error('refused'), { code: reason }); },
        agentNetRequired: () => true,
        restartConnection,
        assertCurrent: vi.fn(),
        warn: vi.fn(),
      }),
    });
    await expect(handleRejoin(deps)).rejects.toMatchObject({ code, message: `[${code}] AGENT_NET_REJOIN_FAILED` });
    expect(restartConnection).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['DEVICE_REJOIN_UNSUPPORTED', 'NOT_FOUND'],
    ['AGENT_NET_REJOIN_FAILED', 'PRECONDITION_FAILED'],
    ['socket hang up', 'INTERNAL'],
  ])('rejoin:失败 %s 映射为 [%s]', async (message, code) => {
    const deps = makeDeps({ rejoin: vi.fn(async () => { throw new Error(message); }) });
    await expect(handleRejoin(deps)).rejects.toThrowError(new RegExp(`^\\[${code}\\]`));
  });

  it('setDeviceControlEnabled:维护本机控制偏好,关闭时断开该设备 link 并广播', async () => {
    const deps = makeDeps({
      setDeviceControlEnabled: vi.fn(async () => ['dev-1']),
    });
    await expect(handleSetDeviceControlEnabled(deps, ' dev-1 ', false)).resolves.toEqual({
      deviceId: 'dev-1',
      enabled: false,
      disabledControlDeviceIds: ['dev-1'],
    });
    expect(deps.setDeviceControlEnabled).toHaveBeenCalledWith('dev-1', false);
    expect(deps.clearDeviceResponsiveness).toHaveBeenCalledWith('dev-1');
    expect(deps.closeLink).toHaveBeenCalledWith('dev-1');
    expect(deps.broadcast).toHaveBeenCalledWith('device-link:control-target-changed', {
      deviceId: 'dev-1',
      enabled: false,
      disabledControlDeviceIds: ['dev-1'],
    });
  });

  it('setDeviceControlEnabled:开启时只更新偏好,不主动 closeLink', async () => {
    const deps = makeDeps();
    await expect(handleSetDeviceControlEnabled(deps, 'dev-1', true)).resolves.toEqual({
      deviceId: 'dev-1',
      enabled: true,
      disabledControlDeviceIds: [],
    });
    expect(deps.closeLink).not.toHaveBeenCalled();
    expect(deps.clearDeviceResponsiveness).not.toHaveBeenCalled();
    await expect(handleSetDeviceControlEnabled(deps, '', true)).rejects.toThrowError(/\[INVALID_PARAMS\]/);
    await expect(handleSetDeviceControlEnabled(deps, 'dev-1', 'yes')).rejects.toThrowError(/\[INVALID_PARAMS\]/);
  });

  it('invalidates directory generation and refreshes cached worker locations when remote control toggles', async () => {
    __resetDeviceListCoalescingForTests();
    let disabledIds: string[] = [];
    let localRemoteEnabled = true;
    let apiCalls = 0;
    const deps = makeDeps({
      getState: () => ({
        deviceId: 'self',
        remoteControlEnabled: localRemoteEnabled,
        keepAwake: false,
        linkStatus: 'online',
        connectionIssue: null,
        standby: false,
        controlledBy: [],
        activeControllers: [],
        revokedControllers: [],
        disabledControlDeviceIds: [...disabledIds],
        revokedByRemoteDeviceIds: [],
        unresponsiveDeviceIds: [],
        untrustedTransportDeviceIds: [],
      }),
      setDeviceControlEnabled: vi.fn(async (id: string, enabled: boolean) => {
        disabledIds = enabled ? disabledIds.filter((item) => item !== id) : [...new Set([...disabledIds, id])];
        return [...disabledIds];
      }),
      setEnabled: vi.fn(async (enabled: boolean) => {
        localRemoteEnabled = enabled;
      }),
      apiFetch: vi.fn(async () => {
        apiCalls += 1;
        return {
          devices: [
            {
              deviceId: 'dev-1',
              name: 'Mac Studio',
              platform: 'darwin',
              appVersion: '1.0.0',
              lastSeenAt: null,
              online: true,
              busy: false,
              remoteControlEnabled: true,
              isSelf: false,
            },
          ],
        };
      }) as unknown as DeviceLinkIpcDeps['apiFetch'],
    });

    const now = 10_000;
    const reader = createCachedWorkerAgentLocationsReader({
      captureOwner: () => 'owner-a',
      now: () => now,
      freshMs: 30_000,
      swrMs: 120_000,
      listDevices: () => handleListDevices(deps),
    });

    await expect(reader.read()).resolves.toEqual({
      status: 'complete',
      locations: [{ agentDeviceId: 'dev-1', name: 'Mac Studio' }],
    });
    expect(apiCalls).toBe(1);

    const genBeforeDisable = providerDirectoryGeneration();
    await handleSetDeviceControlEnabled(deps, 'dev-1', false);
    expect(providerDirectoryGeneration()).toBe(genBeforeDisable + 1);
    await expect(reader.read()).resolves.toEqual({ status: 'complete', locations: [] });
    expect(apiCalls).toBe(2);

    const genBeforeEnable = providerDirectoryGeneration();
    await handleSetDeviceControlEnabled(deps, 'dev-1', true);
    expect(providerDirectoryGeneration()).toBe(genBeforeEnable + 1);
    await expect(reader.read()).resolves.toEqual({
      status: 'complete',
      locations: [{ agentDeviceId: 'dev-1', name: 'Mac Studio' }],
    });
    expect(apiCalls).toBe(3);

    const genBeforeLocalToggle = providerDirectoryGeneration();
    await handleSetEnabled(deps, false);
    expect(providerDirectoryGeneration()).toBe(genBeforeLocalToggle + 1);
    await reader.read();
    expect(apiCalls).toBe(4);

    const pendingDeps = makeDeps({
      setEnabled: vi.fn(async () => 'confirm-1'),
    });
    const genBeforePending = providerDirectoryGeneration();
    await expect(handleSetEnabled(pendingDeps, true)).resolves.toEqual({
      remoteControlEnabled: true,
      pending: true,
      confirmationId: 'confirm-1',
    });
    expect(providerDirectoryGeneration()).toBe(genBeforePending + 1);

    const publishedErrDeps = makeDeps({
      setEnabled: vi.fn(async () => {
        throw new MemberPolicyPublishedError('published');
      }),
    });
    const genBeforePublishedErr = providerDirectoryGeneration();
    await expect(handleSetEnabled(publishedErrDeps, false)).rejects.toBeInstanceOf(MemberPolicyPublishedError);
    expect(providerDirectoryGeneration()).toBe(genBeforePublishedErr + 1);

    const unpublishedErrDeps = makeDeps({
      setEnabled: vi.fn(async () => {
        throw new Error('unpublished failure');
      }),
    });
    const genBeforeUnpublishedErr = providerDirectoryGeneration();
    await expect(handleSetEnabled(unpublishedErrDeps, false)).rejects.toThrow('unpublished failure');
    expect(providerDirectoryGeneration()).toBe(genBeforeUnpublishedErr);
  });

  it('listDevices:同一拍里的并发调用共用一个在途请求,结束后再调才重新发', async () => {
    __resetDeviceListCoalescingForTests();
    let resolveFirst: ((value: { devices: unknown[] }) => void) | undefined;
    const apiFetch = vi.fn()
      .mockImplementationOnce(() => new Promise((resolve) => { resolveFirst = resolve; }))
      .mockResolvedValue({ devices: [] });
    const deps = makeDeps({ apiFetch });
    const first = handleListDevices(deps);
    const second = handleListDevices(deps);
    expect(apiFetch).toHaveBeenCalledTimes(1);
    resolveFirst?.({ devices: [] });
    await expect(first).resolves.toEqual({ devices: [], accountDirectory: true,
      displayBudget: { remainingMs: expect.any(Number) } });
    await expect(second).resolves.toEqual({ devices: [], accountDirectory: true,
      displayBudget: { remainingMs: expect.any(Number) } });
    await handleListDevices(deps);
    expect(apiFetch).toHaveBeenCalledTimes(2);
  });

  it('only includes rejoin names from a fresh, complete account directory', async () => {
    const devices = [
      { deviceId: 'local', isSelf: true, name: 'Studio', platform: 'darwin', online: true },
      { deviceId: 'mobile', isSelf: false, name: 'Pocket', platform: 'ios', online: true },
      { deviceId: 'desktop', isSelf: false, name: 'Office', platform: 'win32', online: false },
    ];
    const read = (flags: Record<string, boolean>) => {
      __resetDeviceListCoalescingForTests();
      return handleListDevices(makeDeps({
        apiFetch: vi.fn().mockResolvedValue({ devices, ...flags }),
        hasOfflineDirectPath: id => id === 'desktop',
      }));
    };
    expect((await read({})).rejoinHints).toEqual({
      target: 'Studio', phones: ['Pocket'], computers: [], uncertain: true,
    });
    expect((await read({ encryptedOnly: true })).rejoinHints).toBeUndefined();
    expect((await read({ partial: true })).rejoinHints).toBeUndefined();
  });

  it('does not mark the encrypted-only directory as an account directory', async () => {
    __resetDeviceListCoalescingForTests();
    const apiFetch = vi.fn().mockResolvedValue({ devices: [], encryptedOnly: true });
    const result = await handleListDevices(makeDeps({ apiFetch }));
    expect(result.accountDirectory).toBeUndefined();
    expect(result.partial).toBeUndefined();
  });

  it('does not mark a complete self-hosted directory as an account directory', async () => {
    __resetDeviceListCoalescingForTests();
    setSelfHostedRelaySource(() => ({
      relayId: 'private', name: 'Private', baseUrl: 'https://relay.example.invalid', role: 'member',
      credential: 'test', deviceId: 'local', signingSeed: 'test', ownerPublicKey: 'test',
    }));
    try {
      const result = await handleListDevices(makeDeps({ apiFetch: vi.fn().mockResolvedValue({ devices: [] }) }));
      expect(result).toEqual({ devices: [], displayBudget: { remainingMs: expect.any(Number) } });
    } finally {
      setSelfHostedRelaySource(null);
    }
  });

  it('listDevices:零剩余预算按已过期下发，不退化成旧端无字段', async () => {
    __resetDeviceListCoalescingForTests();
    vi.useFakeTimers({ toFake: ['Date', 'performance'] });
    try {
      let resolveFetch!: (value: { devices: unknown[] }) => void;
      const response = new Promise<{ devices: unknown[] }>((resolve) => { resolveFetch = resolve; });
      const apiFetch: DeviceLinkIpcDeps['apiFetch'] = async <T>() => (await response) as T;
      const deps = makeDeps({ apiFetch });
      const pending = handleListDevices(deps);
      vi.setSystemTime(Date.now() + 30 * 60_000 + 1);
      resolveFetch({ devices: [] });
      await expect(pending).resolves.toMatchObject({ displayBudget: { remainingMs: 0 } });
    } finally {
      vi.useRealTimers();
    }
  });

  it('listDevices:短断沿用目录但不伪造在线状态，直连仍可用，明确撤权不得回退', async () => {
    const device = { deviceId: 'dev-1', name: 'Member', online: true, remoteControlEnabled: true };
    const apiFetch = vi.fn().mockResolvedValueOnce({ devices: [device] })
      .mockRejectedValueOnce(new ServerApiError('UNAVAILABLE', 503, 'temporarily unavailable'))
      .mockRejectedValueOnce(new ServerApiError('PERMISSION_DENIED', 403, 'denied'))
      .mockRejectedValueOnce(new ServerApiError('UNAVAILABLE', 503, 'temporarily unavailable'));
    const deps = makeDeps({ apiFetch, hasOfflineDirectPath: () => true });
    await expect(handleListDevices(deps)).resolves.not.toHaveProperty('stale');
    const stale = await handleListDevices(deps);
    expect(stale).toMatchObject({
      devices: [{ deviceId: 'dev-1', online: true }], stale: true,
    });
    expect(stale.displayBudget?.remainingMs).toBeGreaterThan(0);
    await expect(handleListDevices(deps)).rejects.toThrow('denied');
    await expect(handleListDevices(deps)).rejects.toThrow('temporarily unavailable');
  });

  it('listDevices:目录读带期限，限流时把服务端的重试期限带给调用方', async () => {
    __resetDeviceListCoalescingForTests();
    const retryAt = Date.now() + 60_000;
    const apiFetch = vi.fn()
      .mockResolvedValueOnce({ devices: [{ deviceId: 'dev-1', name: 'Member', online: true }] })
      .mockRejectedValueOnce(new ServerApiError('UNAVAILABLE', 429, 'rate limited', retryAt));
    const deps = makeDeps({ apiFetch });
    await expect(handleListDevices(deps)).resolves.not.toHaveProperty('stale');
    expect(apiFetch).toHaveBeenCalledWith('/api/device-link/devices', {
      timeoutMs: expect.any(Number),
      signal: expect.any(AbortSignal),
    });
    const limited = await handleListDevices(deps);
    expect(limited).toMatchObject({ stale: true });
    expect(limited.retryAtMs).toBe(retryAt);
  });

  it('listDevices:限流窗口内不再发物理读,冷启动也不一路追问', async () => {
    __resetDeviceListCoalescingForTests();
    const retryAt = Date.now() + 60_000;
    const apiFetch = vi.fn()
      .mockRejectedValueOnce(new ServerApiError('UNAVAILABLE', 429, 'rate limited', retryAt));
    const deps = makeDeps({ apiFetch });
    try {
      await expect(handleListDevices(deps)).rejects.toThrow(/rate limited/);
      expect(apiFetch).toHaveBeenCalledTimes(1);
      await expect(handleListDevices(deps)).rejects.toThrow();
      expect(apiFetch).toHaveBeenCalledTimes(2);
    } finally {
      __resetDeviceListCoalescingForTests();
    }
  });

  it('listDevices:换中转后不继承上一个中转的限流期限', async () => {
    __resetDeviceListCoalescingForTests();
    relayScope.baseUrl = 'https://relay-a.test.invalid';
    const retryAt = Date.now() + 60_000;
    const apiFetch = vi.fn()
      .mockRejectedValueOnce(new ServerApiError('UNAVAILABLE', 429, 'rate limited', retryAt))
      .mockResolvedValue({ devices: [] });
    const deps = makeDeps({ apiFetch });
    try {
      await expect(handleListDevices(deps)).rejects.toThrow(/rate limited/);
      expect(apiFetch).toHaveBeenCalledTimes(1);
      relayScope.baseUrl = 'https://relay-b.test.invalid';
      await expect(handleListDevices(deps)).resolves.toMatchObject({ devices: [] });
      expect(apiFetch).toHaveBeenCalledTimes(2);
    } finally {
      relayScope.baseUrl = 'https://relay-a.test.invalid';
      __resetDeviceListCoalescingForTests();
    }
  });

  it('listDevices:中转来回切后回到原中转,原中转的限流期限仍然有效', async () => {
    __resetDeviceListCoalescingForTests();
    relayScope.baseUrl = 'https://relay-a.test.invalid';
    const retryAtA = Date.now() + 60_000;
    const retryAtB = Date.now() + 90_000;
    const retryAtA2 = Date.now() + 120_000;
    const apiFetch = vi.fn()
      .mockRejectedValueOnce(new ServerApiError('UNAVAILABLE', 429, 'rate limited', retryAtA))
      .mockRejectedValueOnce(new ServerApiError('UNAVAILABLE', 429, 'rate limited', retryAtB))
      .mockRejectedValueOnce(new ServerApiError('UNAVAILABLE', 429, 'rate limited', retryAtA2));
    const deps = makeDeps({ apiFetch });
    try {
      await expect(handleListDevices(deps)).rejects.toThrow(/rate limited/);
      expect(apiFetch).toHaveBeenCalledTimes(1);
      relayScope.baseUrl = 'https://relay-b.test.invalid';
      await expect(handleListDevices(deps)).rejects.toThrow(/rate limited/);
      expect(apiFetch).toHaveBeenCalledTimes(2);
      relayScope.baseUrl = 'https://relay-a.test.invalid';
      await expect(handleListDevices(deps)).rejects.toThrow(/rate limited/);
      expect(apiFetch).toHaveBeenCalledTimes(3);
      expect(directoryRetryDeadline('directory-owner-a', 'https://relay-a.test.invalid')).toBe(retryAtA2);
      expect(directoryRetryDeadline('directory-owner-a', 'https://relay-b.test.invalid')).toBe(retryAtB);
    } finally {
      relayScope.baseUrl = 'https://relay-a.test.invalid';
      __resetDeviceListCoalescingForTests();
    }
  });

  it('listDevices:限流期限记在真正服务了这次响应的那个中转上', async () => {
    __resetDeviceListCoalescingForTests();
    relayScope.baseUrl = 'https://relay-a.test.invalid';
    const retryAt = Date.now() + 60_000;
    const apiFetch = vi.fn(async () => {
      relayScope.baseUrl = 'https://relay-b.test.invalid';
      throw new ServerApiError('UNAVAILABLE', 429, 'rate limited', retryAt, 'https://relay-b.test.invalid');
    });
    const deps = makeDeps({ apiFetch });
    try {
      await expect(handleListDevices(deps)).rejects.toThrow(/rate limited/);
      expect(apiFetch).toHaveBeenCalledTimes(1);
      expect(directoryRetryDeadline('directory-owner-a', 'https://relay-b.test.invalid')).toBe(retryAt);
      expect(directoryRetryDeadline('directory-owner-a', 'https://relay-a.test.invalid')).toBe(0);
    } finally {
      relayScope.baseUrl = 'https://relay-a.test.invalid';
      __resetDeviceListCoalescingForTests();
    }
  });

  it('listDevices:换中转后在途请求的限流期限仍记在发起它的那个中转上', async () => {
    __resetDeviceListCoalescingForTests();
    relayScope.baseUrl = 'https://relay-a.test.invalid';
    const retryAt = Date.now() + 60_000;
    const apiFetch = vi.fn()
      .mockImplementationOnce(async () => {
        relayScope.baseUrl = 'https://relay-b.test.invalid';
        throw new ServerApiError('UNAVAILABLE', 429, 'rate limited', retryAt);
      })
      .mockResolvedValue({ devices: [] });
    const deps = makeDeps({ apiFetch });
    try {
      await expect(handleListDevices(deps)).rejects.toThrow(/rate limited/);
      expect(apiFetch).toHaveBeenCalledTimes(1);
      expect(directoryRetryDeadline('directory-owner-a', 'https://relay-a.test.invalid')).toBe(retryAt);
      expect(directoryRetryDeadline('directory-owner-a', 'https://relay-b.test.invalid')).toBe(0);
      await expect(handleListDevices(deps)).resolves.toMatchObject({ devices: [] });
      expect(apiFetch).toHaveBeenCalledTimes(2);
    } finally {
      relayScope.baseUrl = 'https://relay-a.test.invalid';
      __resetDeviceListCoalescingForTests();
    }
  });

  it('listDevices:在途请求的成功不清掉并发请求刚记下的限流期限', async () => {
    __resetDeviceListCoalescingForTests();
    const retryAt = Date.now() + 60_000;
    const settles: Array<{ resolve: (value: unknown) => void; reject: (error: unknown) => void }> = [];
    const apiFetch: DeviceLinkIpcDeps['apiFetch'] = <T>() =>
      new Promise<T>((resolve, reject) => {
        settles.push({ resolve: (value) => resolve(value as T), reject: (error) => reject(error) });
      });
    const deps = makeDeps({ apiFetch });
    try {
      vi.spyOn(Date, 'now').mockReturnValueOnce(0).mockReturnValueOnce(1_000);
      const older = handleListDevices(deps);
      const newer = handleListDevices(deps);
      expect(settles).toHaveLength(2);

      settles[0].reject(new ServerApiError('UNAVAILABLE', 429, 'rate limited', retryAt));
      settles[1].resolve({ devices: [{ deviceId: 'dev-1', name: 'Host.local', online: true }] });
      await expect(newer).resolves.toMatchObject({ devices: [{ name: 'Host.local' }] });
      await expect(older).resolves.toMatchObject({ devices: [{ name: 'Host.local' }] });

      expect(directoryRetryDeadline('directory-owner-a', 'https://relay-a.test.invalid')).toBe(retryAt);
    } finally {
      vi.restoreAllMocks();
      __resetDeviceListCoalescingForTests();
    }
  });

  it('listDevices:在途请求返回时账号已换,限流期限整个丢弃', async () => {
    __resetDeviceListCoalescingForTests();
    const retryAt = Date.now() + 60_000;
    const apiFetch = vi.fn()
      .mockImplementationOnce(async () => {
        metadataOwner.key = 'directory-owner-b';
        throw new ServerApiError('UNAVAILABLE', 429, 'rate limited', retryAt);
      })
      .mockResolvedValue({ devices: [] });
    const deps = makeDeps({ apiFetch });
    try {
      await expect(handleListDevices(deps)).rejects.toThrow(/account changed/);
      expect(apiFetch).toHaveBeenCalledTimes(1);
      await expect(handleListDevices(deps)).resolves.toMatchObject({ devices: [] });
      expect(apiFetch).toHaveBeenCalledTimes(2);
    } finally {
      metadataOwner.key = 'directory-owner-a';
      __resetDeviceListCoalescingForTests();
    }
  });

  it('listDevices:同账号只 bump 代次后,限流期限仍然拦得住', async () => {
    __resetDeviceListCoalescingForTests();
    const retryAt = Date.now() + 60_000;
    const apiFetch = vi.fn()
      .mockRejectedValueOnce(new ServerApiError('UNAVAILABLE', 429, 'rate limited', retryAt))
      .mockResolvedValue({ devices: [] });
    const deps = makeDeps({ apiFetch });
    try {
      await expect(handleListDevices(deps)).rejects.toThrow(/rate limited/);
      expect(apiFetch).toHaveBeenCalledTimes(1);
      metadataOwner.generation += 1;
      expect(directoryRetryDeadline('directory-owner-a', relayScope.baseUrl)).toBe(retryAt);
    } finally {
      metadataOwner.generation = 0;
      metadataOwner.key = 'directory-owner-a';
      __resetDeviceListCoalescingForTests();
    }
  });

  it('listDevices:整条目录读有总期限,挂死的读按暂时性失败收口', async () => {
    __resetDeviceListCoalescingForTests();
    vi.useFakeTimers();
    try {
      const apiFetch = vi.fn((_path: string, opts?: { signal?: AbortSignal }) => new Promise((_yes, no) => {
        opts?.signal?.addEventListener('abort', () => no(opts.signal?.reason), { once: true });
      }));
      const deps = makeDeps({ apiFetch: apiFetch as unknown as DeviceLinkIpcDeps['apiFetch'] });
      const pending = handleListDevices(deps);
      expect(apiFetch).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(9_000);
      await expect(pending).rejects.toThrow(/设备目录读取超时/);
    } finally {
      vi.useRealTimers();
      __resetDeviceListCoalescingForTests();
    }
  });

  it('listDevices:响应头已表态但正文卡到总期限,已知的 401 状态不丢', async () => {
    __resetDeviceListCoalescingForTests();
    vi.useFakeTimers();
    const denials: number[] = [];
    const off = onProviderDirectoryDenied(() => { denials.push(Date.now()); });
    try {
      const apiFetch = vi.fn((_path: string, opts?: { signal?: AbortSignal }) => new Promise((_yes, no) => {
        opts?.signal?.addEventListener('abort', () => {
          no(Object.assign(opts.signal?.reason, { httpStatus: 401 }));
        }, { once: true });
      }));
      const deps = makeDeps({ apiFetch: apiFetch as unknown as DeviceLinkIpcDeps['apiFetch'] });
      const pending = handleListDevices(deps);
      expect(apiFetch).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(9_000);
      await expect(pending).rejects.toThrow();
      expect(denials).toHaveLength(1);
    } finally {
      off();
      vi.useRealTimers();
      __resetDeviceListCoalescingForTests();
    }
  });

  it('listDevices:响应头已表态 404 但正文卡到总期限,按 NOT_FOUND 收口而不是 INTERNAL', async () => {
    __resetDeviceListCoalescingForTests();
    vi.useFakeTimers();
    try {
      const apiFetch = vi.fn((_path: string, opts?: { signal?: AbortSignal }) => new Promise((_yes, no) => {
        opts?.signal?.addEventListener('abort', () => {
          no(Object.assign(opts.signal?.reason, { httpStatus: 404 }));
        }, { once: true });
      }));
      const deps = makeDeps({ apiFetch: apiFetch as unknown as DeviceLinkIpcDeps['apiFetch'] });
      const pending = handleListDevices(deps);
      await vi.advanceTimersByTimeAsync(9_000);
      await expect(pending).rejects.toThrow('[NOT_FOUND]');
    } finally {
      vi.useRealTimers();
      __resetDeviceListCoalescingForTests();
    }
  });

  it('listDevices:200 响应正文卡到总期限,仍按暂时性失败收口', async () => {
    __resetDeviceListCoalescingForTests();
    vi.useFakeTimers();
    const denials: number[] = [];
    const off = onProviderDirectoryDenied(() => { denials.push(Date.now()); });
    try {
      const apiFetch = vi.fn((_path: string, opts?: { signal?: AbortSignal }) => new Promise((_yes, no) => {
        opts?.signal?.addEventListener('abort', () => {
          no(opts.signal?.reason);
        }, { once: true });
      }));
      const deps = makeDeps({ apiFetch: apiFetch as unknown as DeviceLinkIpcDeps['apiFetch'] });
      const pending = handleListDevices(deps);
      expect(apiFetch).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(9_000);
      await expect(pending).rejects.toThrow();
      expect(denials).toHaveLength(0);
    } finally {
      off();
      vi.useRealTimers();
      __resetDeviceListCoalescingForTests();
    }
  });


  it('listDevices: verified target data path survives a transient REST failure into the group directory', async () => {
    const member = {
      deviceId: 'member', name: 'Member', platform: 'darwin', appVersion: '1.0.0',
      lastSeenAt: null, online: true, busy: false, remoteControlEnabled: true,
      controlEnabled: true, isSelf: false,
    };
    const neighbour = { ...member, deviceId: 'neighbour', name: 'Neighbour' };
    const apiFetch = vi.fn()
      .mockResolvedValueOnce({ devices: [member, neighbour] })
      .mockRejectedValueOnce(new ServerApiError('SERVICE_UNAVAILABLE', 503, 'temporarily unavailable'));
    const deps = makeDeps({ apiFetch, isDeviceDataPathAvailable: deviceId => deviceId === 'member' });
    await handleListDevices(deps);
    const listed = await handleListDevices(deps);
    expect(listed.devices).toMatchObject([
      { deviceId: 'member', online: true },
      { deviceId: 'neighbour', online: false },
    ]);
    const provider = {
      id: 'provider', name: 'Provider', agents: ['claude-code'], connected: true,
      models: { 'claude-code': [] }, routing: { 'claude-code': {} },
    } as unknown as ProviderView;
    const directory = createProviderGroupDirectory({
      listLocalProviders: async () => [],
      localDeviceName: () => 'Local',
      listDevices: async () => listed.devices,
      readDeviceProviders: async () => [provider],
      listReceivedShares: () => [],
      isMobilePlatform: platform => platform === 'ios' || platform === 'android',
      now: () => 0,
    });
    const config = { strategy: 'expiring' as const, autoSwitch: true,
      members: [{ key: 'device:member:provider', kind: 'device' as const,
        agentDeviceId: 'member', providerId: 'provider', limit: 1, weight: 1, paused: false }] };
    const resolved = await directory.resolveMembers('provider', config);
    expect(resolved[0]).toMatchObject({ member: { agentDeviceId: 'member' }, state: 'ok' });
  });

  it('listDevices: a fresh server row keeps online=false even when a data path is verified', async () => {
    const member = {
      deviceId: 'member', name: 'Member', platform: 'darwin', appVersion: '1.0.0',
      lastSeenAt: null, online: false, busy: false, remoteControlEnabled: true,
      controlEnabled: true, isSelf: false,
    };
    const deps = makeDeps({
      apiFetch: vi.fn().mockResolvedValue({ devices: [member] }),
      isDeviceDataPathAvailable: () => true,
    });
    const listed = await handleListDevices(deps);
    expect(listed.devices).toMatchObject([{ deviceId: 'member', online: false }]);
  });
  it('listDevices: defaultDeps binds the index data-path helper into the stale projection', async () => {
    const member = {
      deviceId: 'member', name: 'Member', platform: 'darwin', appVersion: '1.0.0',
      lastSeenAt: null, online: true, busy: false, remoteControlEnabled: true,
      controlEnabled: true, isSelf: false,
    };
    const neighbour = { ...member, deviceId: 'neighbour', name: 'Neighbour' };
    dataPath.available.mockImplementation(deviceId => deviceId === 'member');
    const production = defaultDeps();
    expect(production.isDeviceDataPathAvailable).toBe(dataPath.available);
    const apiFetch = vi.fn()
      .mockResolvedValueOnce({ devices: [member, neighbour] })
      .mockRejectedValueOnce(new ServerApiError('SERVICE_UNAVAILABLE', 503, 'temporarily unavailable'));
    const deps: DeviceLinkIpcDeps = {
      ...production,
      apiFetch,
      readLastKnownDeviceNames: vi.fn(() => ({})),
      rememberLastKnownDeviceName: vi.fn(async () => false),
      forgetLastKnownDeviceName: vi.fn(async () => false),
    };
    await handleListDevices(deps);
    const listed = await handleListDevices(deps);
    expect(listed.devices).toMatchObject([
      { deviceId: 'member', online: true },
      { deviceId: 'neighbour', online: false },
    ]);
  });
  it.each([
    [
      'relay online + remote control enabled keeps self available even without a peer data path',
      { linkStatus: 'online' as const, remoteControlEnabled: true, standby: false, directDataDeviceIds: [] },
      { online: true, remoteControlEnabled: true, remoteDesktopEnabled: true },
    ],
    [
      'relay online + remote control disabled strips remoteControlEnabled and remoteDesktopEnabled',
      { linkStatus: 'online' as const, remoteControlEnabled: false, standby: false, directDataDeviceIds: [] },
      { online: true, remoteControlEnabled: false, remoteDesktopEnabled: undefined },
    ],
    [
      'relay reconnecting with active direct peer keeps self available on stale directory',
      { linkStatus: 'connecting' as const, remoteControlEnabled: true, standby: false, directDataDeviceIds: ['member'] },
      { online: true, remoteControlEnabled: true, remoteDesktopEnabled: true },
    ],
    [
      'relay reconnecting without direct peers reports self offline',
      { linkStatus: 'connecting' as const, remoteControlEnabled: true, standby: false, directDataDeviceIds: [] },
      { online: false, remoteControlEnabled: false, remoteDesktopEnabled: undefined },
    ],
    [
      'stopped link reports self offline even if directDataDeviceIds is non-empty',
      { linkStatus: 'stopped' as const, remoteControlEnabled: true, standby: false, directDataDeviceIds: ['member'] },
      { online: false, remoteControlEnabled: false, remoteDesktopEnabled: undefined },
    ],
    [
      'standby instance reports self offline even if cached row was online',
      { linkStatus: 'online' as const, remoteControlEnabled: true, standby: true, directDataDeviceIds: ['member'] },
      { online: false, remoteControlEnabled: false, remoteDesktopEnabled: undefined },
    ],
  ])('listDevices: stale snapshot projects isSelf from local state (%s)', async (_label, localState, expected) => {
    const selfRow = {
      deviceId: 'self-studio', name: 'Mac Studio', platform: 'darwin', appVersion: '1.0.0',
      lastSeenAt: null, online: true, busy: false, remoteControlEnabled: true,
      remoteDesktopEnabled: true, controlEnabled: true, isSelf: true,
    };
    const peerRow = {
      deviceId: 'member', name: 'Member', platform: 'darwin', appVersion: '1.0.0',
      lastSeenAt: null, online: true, busy: false, remoteControlEnabled: true,
      controlEnabled: true, isSelf: false,
    };
    const apiFetch = vi.fn()
      .mockResolvedValueOnce({ devices: [selfRow, peerRow] })
      .mockRejectedValueOnce(new ServerApiError('SERVICE_UNAVAILABLE', 503, 'temporarily unavailable'));
    const deps = makeDeps({
      apiFetch,
      isDeviceDataPathAvailable: deviceId => deviceId === 'member',
      getState: () => ({
        keepAwake: false,
        connectionIssue: null,
        controlledBy: [],
        revokedControllers: [],
        disabledControlDeviceIds: [],
        unresponsiveDeviceIds: [],
        ...localState,
      }),
    });
    await handleListDevices(deps);
    const listed = await handleListDevices(deps);
    expect(listed.stale).toBe(true);
    const self = listed.devices.find(d => d.deviceId === 'self-studio');
    const peer = listed.devices.find(d => d.deviceId === 'member');
    expect(self).toMatchObject({
      deviceId: 'self-studio',
      isSelf: true,
      online: expected.online,
      remoteControlEnabled: expected.remoteControlEnabled,
    });
    expect(self?.remoteDesktopEnabled).toBe(expected.remoteDesktopEnabled);
    expect(peer).toMatchObject({ deviceId: 'member', online: true, remoteControlEnabled: true });
  });
  it.each(['success', 'failure'])('listDevices:账号切换后旧请求的 %s 不得跟随新账号结果', async outcome => {
    let resolve!: (value: unknown) => void, reject!: (error: unknown) => void;
    const apiFetch = vi.fn().mockImplementationOnce(() => new Promise((yes, no) => { resolve = yes; reject = no; }))
      .mockResolvedValue({ devices: [{ deviceId: 'owner-b-only', name: 'B', online: true, remoteControlEnabled: true }] });
    const deps = makeDeps({ apiFetch });
    const old = handleListDevices(deps); void old.catch(() => undefined);
    metadataOwner.key = 'directory-owner-b';
    expect(await handleListDevices(deps)).toMatchObject({ devices: [{ deviceId: 'owner-b-only' }] });
    if (outcome === 'success') resolve({ devices: [] }); else reject(new ServerApiError('UNAVAILABLE', 503, 'network down'));
    await expect(old).rejects.toThrow('account changed');
    expect(apiFetch).toHaveBeenCalledTimes(2);
  });

  it('删除设备成功后终止其保留链路，目录里的手机或单纯离线不会被误关闭', async () => {
    const apiFetch = vi.fn().mockResolvedValueOnce({ devices: [
      { deviceId: 'phone', name: 'Phone', online: true, remoteControlEnabled: false, platform: 'ios' },
      { deviceId: 'signaling-offline', name: 'Member', online: false, remoteControlEnabled: true },
    ] }).mockResolvedValueOnce({ deviceId: 'removed', deleted: true });
    const closeLink = vi.fn();
    const deps = makeDeps({ apiFetch, closeLink, hasOfflineDirectPath: () => true });
    await handleListDevices(deps); expect(closeLink).not.toHaveBeenCalled();
    await handleDeleteDevice(deps, 'removed');
    expect(closeLink.mock.calls.map(([deviceId]) => deviceId)).toEqual(['removed']);
  });

  it.each(['rename', 'delete'] as const)('listDevices:%s 成功后的刷新不复用改动前的在途请求', async (op) => {
    let resolveFirst: ((value: { devices: unknown[] }) => void) | undefined;
    const apiFetch = vi.fn()
      .mockImplementationOnce(() => new Promise((resolve) => { resolveFirst = resolve; }))
      .mockResolvedValue({ deviceId: 'dev-1', name: 'New', deleted: true, devices: [] });
    const deps = makeDeps({ apiFetch });
    const before = handleListDevices(deps);
    if (op === 'rename') await handleRenameDevice(deps, 'dev-1', 'New');
    else await handleDeleteDevice(deps, 'dev-1');
    const after = handleListDevices(deps);
    expect(apiFetch).toHaveBeenCalledTimes(3);
    resolveFirst?.({ devices: [] });
    await Promise.all([before, after]);
  });

  it.each(['rename', 'delete'] as const)('listDevices:%s 失败后补拉不复用旧在途目录', async op => {
    let resolveOld!: (value: { devices: unknown[] }) => void;
    const fresh = { deviceId: 'dev-1', name: 'New', online: true, remoteControlEnabled: true };
    const apiFetch = vi.fn()
      .mockImplementationOnce(() => new Promise(resolve => { resolveOld = resolve; }))
      .mockRejectedValueOnce(new ServerApiError('UNAVAILABLE', 503, 'legacy write failed'))
      .mockResolvedValue({ devices: [fresh] });
    const closeLink = vi.fn();
    const deps = makeDeps({ apiFetch, closeLink });
    const old = handleListDevices(deps);
    const mutation = op === 'rename' ? handleRenameDevice(deps, 'dev-1', 'New') : handleDeleteDevice(deps, 'dev-1');
    await expect(mutation).rejects.toThrow();
    const after = handleListDevices(deps);
    expect(apiFetch).toHaveBeenCalledTimes(3);
    resolveOld({ devices: [{ ...fresh, name: 'Old' }] });
    await expect(after).resolves.toMatchObject({ devices: [{ name: 'New' }] });
    await expect(old).resolves.toMatchObject({ devices: [{ name: 'New' }] });
    expect(closeLink).not.toHaveBeenCalled();
    expect(deps.applyControllerDisplayNameListSnapshot).not.toHaveBeenCalledWith(
      [expect.objectContaining({ name: 'Old' })], expect.anything());
  });

  it.each(['rename', 'delete'] as const)('listDevices:%s 会使变更前发出的在途响应失效且不安装旧目录', async (op) => {
    let resolveOld: ((value: { devices: unknown[] }) => void) | undefined;
    const fresh = { deviceId: 'dev-1', name: 'New', online: true, remoteControlEnabled: true };
    const apiFetch = vi.fn()
      .mockImplementationOnce(() => new Promise((resolve) => { resolveOld = resolve; }))
      .mockResolvedValueOnce(op === 'rename' ? { deviceId: 'dev-1', name: 'New' } : { deviceId: 'dev-1', deleted: true })
      .mockResolvedValue({ devices: [fresh] });
    const deps = makeDeps({ apiFetch });
    const old = handleListDevices(deps);
    if (op === 'rename') await handleRenameDevice(deps, 'dev-1', 'New');
    else await handleDeleteDevice(deps, 'dev-1');
    resolveOld?.({ devices: [{ ...fresh, name: 'Old' }] });
    await expect(old).resolves.toMatchObject({ devices: [{ name: 'New' }] });
    expect(deps.applyControllerDisplayNameListSnapshot).toHaveBeenCalledWith(
      [expect.objectContaining({ name: 'New' })], expect.anything());
    expect(deps.applyControllerDisplayNameListSnapshot).not.toHaveBeenCalledWith(
      [expect.objectContaining({ name: 'Old' })], expect.anything());
  });

  it('listDevices: 只有一条腿读到的目录不按权威目录处理', async () => {
    const device = {
      deviceId: 'dev-1', name: 'Peer', selfName: 'Host.local', platform: 'darwin', lastSeenAt: null,
      online: true, busy: false, remoteControlEnabled: true, controlEnabled: true, isSelf: false,
    };
    const apiFetch: DeviceLinkIpcDeps['apiFetch'] = async <T>() => ({ devices: [device], partial: true }) as T;
    const deps = makeDeps({
      apiFetch,
      rememberLastKnownDeviceName: vi.fn(async () => true),
      applyControllerPresenceListSnapshot: vi.fn(),
    });
    await expect(handleListDevices(deps)).resolves.toMatchObject({
      partial: true,
      devices: [{ deviceId: 'dev-1', name: 'Peer' }],
    });
    expect(deps.applyControllerPresenceListSnapshot).not.toHaveBeenCalled();
    expect(deps.applyControllerDisplayNameListSnapshot).not.toHaveBeenCalled();
    expect(deps.rememberLastKnownDeviceName).not.toHaveBeenCalled();
  });

  it('listDevices: 部分目录的显示预算按并进来的旧行算,不重新给满 30 分钟', async () => {
    const device = {
      deviceId: 'dev-1', name: 'Peer', selfName: 'Host.local', platform: 'darwin', lastSeenAt: null,
      online: true, busy: false, remoteControlEnabled: true, controlEnabled: true, isSelf: false,
    };
    const apiFetch: DeviceLinkIpcDeps['apiFetch'] = async <T>() => ({
      devices: [device], partial: true, rememberedUntilMs: Date.now() + 60_000,
    }) as T;
    const partial = await handleListDevices(makeDeps({ apiFetch }));
    expect(partial.displayBudget?.remainingMs).toBeLessThanOrEqual(60_000);
    expect(partial.displayBudget?.remainingMs).toBeGreaterThan(30_000);
    __resetDeviceListCoalescingForTests();
    const complete = await handleListDevices(makeDeps({
      apiFetch: async <T>() => ({ devices: [device] }) as T,
    }));
    expect(complete.displayBudget?.remainingMs).toBeGreaterThan(29 * 60_000);
  });

  it('listDevices: projects a retained group path as control-ready without granting local control or reviving other devices', async () => {
    const deps = makeDeps({
      apiFetch: vi.fn().mockResolvedValue({ devices: ['executor', 'explicitly-off', 'fresh-off', 'phone', 'other'].map(deviceId => ({
        deviceId, name: deviceId, online: deviceId === 'fresh-off', remoteControlEnabled: false, isSelf: false,
        platform: deviceId === 'phone' ? 'ios' : 'darwin',
      })) }),
      hasOfflineDirectPath: id => id !== 'other',
      isPeerControlAvailable: id => id !== 'explicitly-off',
      getState: () => ({ ...makeDeps().getState(), disabledControlDeviceIds: ['executor'] }),
    });
    await expect(handleListDevices(deps)).resolves.toMatchObject({ devices: [
      { deviceId: 'executor', online: true, remoteControlEnabled: true, controlEnabled: false },
      { deviceId: 'explicitly-off', online: true, remoteControlEnabled: false, controlEnabled: true },
      { deviceId: 'fresh-off', online: true, remoteControlEnabled: false, controlEnabled: true },
      { deviceId: 'phone', online: true, remoteControlEnabled: false, controlEnabled: true },
      { deviceId: 'other', online: false, remoteControlEnabled: false, controlEnabled: true },
    ] });
  });


  it('retained list projection keeps a same-account group member routable through the production directory', async () => {
    const deps = makeDeps({
      apiFetch: vi.fn().mockResolvedValue({ devices: [{
        deviceId: 'executor', name: 'Executor', platform: 'darwin', appVersion: '1',
        online: false, remoteControlEnabled: false, busy: false, isSelf: false,
      }] }),
      hasOfflineDirectPath: id => id === 'executor',
      isPeerControlAvailable: () => true,
    });
    const { devices } = await handleListDevices(deps);
    const provider = { id: 'anthropic', name: 'Anthropic', agents: ['claude-code'], connected: true,
      models: { 'claude-code': [] }, routing: { 'claude-code': {} } } as unknown as ProviderView;
    const readDeviceProviders = vi.fn(async () => [provider]);
    const directory = createProviderGroupDirectory({
      listLocalProviders: async () => [provider],
      localDeviceName: () => 'Owner',
      listDevices: async () => devices,
      readDeviceProviders,
      listReceivedShares: () => [],
      isMobilePlatform: platform => platform === 'ios' || platform === 'android',
      now: () => 0,
    });
    const resolved = await directory.resolveMembers('anthropic', { strategy: 'expiring', autoSwitch: true,
      members: [{ key: 'member', kind: 'device', agentDeviceId: 'executor', providerId: 'anthropic',
        limit: 1, weight: 1, paused: false }] });
    expect(resolved[0].state).toBe('ok');
    expect(readDeviceProviders).toHaveBeenCalledWith('executor', undefined);
  });

  it('listDevices:503 → DEVICE_LINK_UNAVAILABLE,网络错(status 0)同样', async () => {
    const deps503 = makeDeps({
      apiFetch: vi.fn().mockRejectedValue(new ServerApiError('SERVICE_UNAVAILABLE', 503, 'off')),
    });
    await expect(handleListDevices(deps503)).rejects.toThrowError(/\[DEVICE_LINK_UNAVAILABLE\]/);

    const depsNet = makeDeps({
      apiFetch: vi.fn().mockRejectedValue(new ServerApiError('NETWORK_ERROR', 0, 'net down')),
    });
    await expect(handleListDevices(depsNet)).rejects.toThrowError(/\[DEVICE_LINK_UNAVAILABLE\]/);
  });

  it('listDevices: stale directory does not rewrite the last-known name cache', async () => {
    const device = (name: string) => ({
      deviceId: 'dev-1',
      name,
      selfName: 'Host.local',
      platform: 'darwin',
      lastSeenAt: '2026-06-23T00:00:00.000Z',
      online: true,
      busy: false,
      remoteControlEnabled: true,
      controlEnabled: true,
      isSelf: false,
    });
    const rememberLastKnownDeviceName = vi.fn(async () => true);
    const forgetLastKnownDeviceName = vi.fn(async () => true);
    const applyControllerPresenceListSnapshot = vi.fn();
    let offline = false;
    let lastKnownNames: Record<string, string> = { 'dev-1': '旧名字' };
    const apiFetch: DeviceLinkIpcDeps['apiFetch'] = async <T>() => {
      if (offline) throw new ServerApiError('SERVICE_UNAVAILABLE', 503, 'off');
      return { devices: [device('旧目录名')] } as T;
    };
    const deps = makeDeps({
      apiFetch,
      readLastKnownDeviceNames: vi.fn(() => lastKnownNames),
      rememberLastKnownDeviceName,
      forgetLastKnownDeviceName,
      applyControllerPresenceListSnapshot,
    });
    await expect(handleListDevices(deps)).resolves.toMatchObject({ devices: [{ name: '旧目录名' }] });
    expect(rememberLastKnownDeviceName).toHaveBeenCalledWith('dev-1', '旧目录名');
    expect(applyControllerPresenceListSnapshot).toHaveBeenCalledTimes(1);
    rememberLastKnownDeviceName.mockClear();
    forgetLastKnownDeviceName.mockClear();
    applyControllerPresenceListSnapshot.mockClear();
    lastKnownNames = { 'dev-1': '新名字' };
    offline = true;
    await expect(handleListDevices(deps)).resolves.toMatchObject({ devices: [{ name: '旧目录名' }] });
    expect(rememberLastKnownDeviceName).not.toHaveBeenCalled();
    expect(forgetLastKnownDeviceName).not.toHaveBeenCalled();
    expect(applyControllerPresenceListSnapshot).not.toHaveBeenCalled();
  });

  it.each([
    ['旧数据库名', '新数据库名', '新数据库名'],
    ['', '新数据库名', '新数据库名'],
    ['旧数据库名', null, 'Host.local'],
  ] as const)(
    'listDevices:被后台目录淘汰的旧响应(%s)等待后返回当前权威名(%s)',
    async (name, authoritativeName, expectedName) => {
      const applyControllerDisplayNameListSnapshot = vi.fn();
      const applyControllerPresenceListSnapshot = vi.fn();
      const rememberLastKnownDeviceName = vi.fn(async () => true);
      const forgetLastKnownDeviceName = vi.fn(async () => true);
      const waitForNewerControllerDisplayNameDirectoryRefresh = vi.fn(async () => {});
      const deps = makeDeps({
        apiFetch: vi.fn().mockResolvedValue({
          devices: [
            {
              deviceId: 'dev-1',
              name,
              selfName: 'Host.local',
              platform: 'darwin',
              lastSeenAt: '2026-06-23T00:00:00.000Z',
              online: true,
              busy: false,
              remoteControlEnabled: true,
              controlEnabled: true,
              isSelf: false,
            },
          ],
        }),
        applyControllerDisplayNameListSnapshot,
        applyControllerPresenceListSnapshot,
        rememberLastKnownDeviceName,
        forgetLastKnownDeviceName,
        beginControllerDisplayNameDirectoryRefresh: vi.fn(() => 1),
        isLatestControllerDisplayNameDirectoryRefresh: vi.fn(() => false),
        waitForNewerControllerDisplayNameDirectoryRefresh,
        readControllerDisplayNameFreshnessSince: vi.fn(() => ({
          changedAfterRequest: false,
          authoritativeName,
        })),
      });

      await expect(handleListDevices(deps)).resolves.toMatchObject({
        devices: [{ name: expectedName }],
      });

      expect(waitForNewerControllerDisplayNameDirectoryRefresh).toHaveBeenCalledWith(1);
      expect(applyControllerDisplayNameListSnapshot).not.toHaveBeenCalled();
      expect(applyControllerPresenceListSnapshot).not.toHaveBeenCalled();
      expect(rememberLastKnownDeviceName).not.toHaveBeenCalled();
      expect(forgetLastKnownDeviceName).not.toHaveBeenCalled();
    },
  );

  it.each(['旧目录名', ''] as const)(
    'listDevices:并发请求中新响应先返回时，晚到旧响应(%s)跟随新结果且不回写缓存',
    async (oldName) => {
      const resolvers: Array<(value: unknown) => void> = [];
      const apiFetch: DeviceLinkIpcDeps['apiFetch'] = <T>() =>
        new Promise<T>((resolve) => {
          resolvers.push((value) => resolve(value as T));
        });
      const rememberLastKnownDeviceName = vi.fn(async () => true);
      const forgetLastKnownDeviceName = vi.fn(async () => true);
      const applyControllerDisplayNameListSnapshot = vi.fn();
      const applyControllerPresenceListSnapshot = vi.fn();
      const deps = makeDeps({
        apiFetch,
        rememberLastKnownDeviceName,
        forgetLastKnownDeviceName,
        applyControllerDisplayNameListSnapshot,
        applyControllerPresenceListSnapshot,
      });
      const device = (name: string) => ({
        deviceId: 'dev-1',
        name,
        selfName: 'Host.local',
        platform: 'darwin',
        lastSeenAt: '2026-06-23T00:00:00.000Z',
        online: true,
        busy: false,
        remoteControlEnabled: true,
        controlEnabled: true,
        isSelf: false,
      });

      vi.spyOn(Date, 'now').mockReturnValueOnce(0).mockReturnValueOnce(1_000);
      const oldRequest = handleListDevices(deps);
      const newRequest = handleListDevices(deps);
      resolvers[1]?.({ devices: [device('新数据库名')] });
      await expect(newRequest).resolves.toMatchObject({
        devices: [{ name: '新数据库名' }],
      });
      resolvers[0]?.({ devices: [device(oldName)] });
      await expect(oldRequest).resolves.toMatchObject({
        devices: [{ name: '新数据库名' }],
      });

      expect(rememberLastKnownDeviceName).toHaveBeenCalledTimes(1);
      expect(rememberLastKnownDeviceName).toHaveBeenCalledWith('dev-1', '新数据库名');
      expect(forgetLastKnownDeviceName).not.toHaveBeenCalled();
      expect(applyControllerDisplayNameListSnapshot).toHaveBeenCalledTimes(1);
      expect(applyControllerDisplayNameListSnapshot).toHaveBeenCalledWith(
        [expect.objectContaining({ deviceId: 'dev-1', name: '新数据库名' })],
        0,
      );
      expect(applyControllerPresenceListSnapshot).toHaveBeenCalledTimes(1);
      expect(applyControllerPresenceListSnapshot).toHaveBeenCalledWith(
        [expect.objectContaining({ deviceId: 'dev-1', online: true, platform: 'darwin' })],
        0,
      );
    },
  );

  it('listDevices:缓存服务端返回的有效设备名', async () => {
    const rememberLastKnownDeviceName = vi.fn(async () => true);
    const deps = makeDeps({
      apiFetch: vi.fn().mockResolvedValue({
        devices: [
          {
            deviceId: 'dev-1',
            name: 'MacBook Pro',
            selfName: 'Carol-MacBook-Pro',
            deviceInfo: { cpuLabel: 'Apple M3 Pro', memoryGb: 36 },
            platform: 'darwin',
            appVersion: '1.0.0-test',
            lastSeenAt: '2026-06-23T00:00:00.000Z',
            online: true,
            busy: false,
            remoteControlEnabled: true,
            controlEnabled: true,
            isSelf: false,
          },
        ],
      }),
      readLastKnownDeviceNames: vi.fn(() => ({})),
      rememberLastKnownDeviceName,
    });

    await expect(handleListDevices(deps)).resolves.toEqual({
      accountDirectory: true,
      devices: [
        {
          deviceId: 'dev-1',
          name: 'MacBook Pro',
          selfName: 'Carol-MacBook-Pro',
          deviceInfo: { cpuLabel: 'Apple M3 Pro', memoryGb: 36 },
          platform: 'darwin',
          appVersion: '1.0.0-test',
          lastSeenAt: '2026-06-23T00:00:00.000Z',
          online: true,
          busy: false,
          remoteControlEnabled: true,
          controlEnabled: true,
          isSelf: false,
        },
      ],
      displayBudget: { remainingMs: expect.any(Number) },
    });
    expect(rememberLastKnownDeviceName).toHaveBeenCalledWith('dev-1', 'MacBook Pro');
  });

  it.each(['unknown', 'no'])('listDevices:离线设备返回 %s 时用本地 last-known 名字补齐', async (name) => {
    const deps = makeDeps({
      apiFetch: vi.fn().mockResolvedValue({
        devices: [
          {
            deviceId: 'dev-1',
            name,
            platform: 'darwin',
            lastSeenAt: '2026-06-23T00:00:00.000Z',
            online: false,
            busy: false,
            remoteControlEnabled: false,
            controlEnabled: true,
            isSelf: false,
          },
        ],
      }),
      readLastKnownDeviceNames: vi.fn(() => ({ 'dev-1': 'MacBook Pro' })),
      rememberLastKnownDeviceName: vi.fn(async () => false),
    });

    await expect(handleListDevices(deps)).resolves.toEqual({
      accountDirectory: true,
      devices: [
        {
          deviceId: 'dev-1',
          name: 'MacBook Pro',
          platform: 'darwin',
          lastSeenAt: '2026-06-23T00:00:00.000Z',
          online: false,
          busy: false,
          remoteControlEnabled: false,
          controlEnabled: true,
          isSelf: false,
        },
      ],
      displayBudget: { remainingMs: expect.any(Number) },
    });
  });

  it.each([
    ['unknown', 'Host.local', 'Host.local'],
    ['no', null, '12345678'],
  ] as const)(
    'listDevices:目录占位名 %s 无缓存时回退 selfName/设备短 ID(%s)',
    async (name, selfName, expectedName) => {
      const deps = makeDeps({
        apiFetch: vi.fn().mockResolvedValue({
          devices: [
            {
              deviceId: '1234567890abcdef',
              name,
              selfName,
              platform: 'darwin',
              lastSeenAt: '2026-06-23T00:00:00.000Z',
              online: false,
              busy: false,
              remoteControlEnabled: false,
              controlEnabled: true,
              isSelf: false,
            },
          ],
        }),
        readLastKnownDeviceNames: vi.fn(() => ({})),
      });

      const result = await handleListDevices(deps);
      expect(result.devices[0]?.name).toBe(expectedName);
      expect(deps.rememberLastKnownDeviceName).not.toHaveBeenCalled();
      expect(deps.forgetLastKnownDeviceName).not.toHaveBeenCalled();
    },
  );

  it('listDevices:断线重连后的新 presence 阻止断线前旧列表响应删除名称', async () => {
    const freshness = createControllerDisplayNameFreshnessTracker();
    applyControllerDisplayNamePresence({
      deviceId: 'dev-1',
      name: '断线前名称',
      selfName: 'Host.local',
      freshness,
      normalizeName: normalizeCachedDeviceName,
      setDisplayName: vi.fn(),
      setFallbackDisplayName: vi.fn(),
      rememberName: vi.fn(),
      forgetName: vi.fn(),
    });
    const rememberLastKnownDeviceName = vi.fn(async () => true);
    const forgetLastKnownDeviceName = vi.fn(async () => true);
    const apiFetch: DeviceLinkIpcDeps['apiFetch'] = async <T>() => {
      resetControllerDisplayNameFreshness(freshness);
      applyControllerDisplayNamePresence({
        deviceId: 'dev-1',
        name: '重连后名称',
        selfName: 'Host.local',
        freshness,
        normalizeName: normalizeCachedDeviceName,
        setDisplayName: vi.fn(),
        setFallbackDisplayName: vi.fn(),
        rememberName: vi.fn(),
        forgetName: vi.fn(),
      });
      return {
        devices: [
          {
            deviceId: 'dev-1',
            name: '',
            selfName: 'Host.local',
            platform: 'darwin',
            lastSeenAt: '2026-06-23T00:00:00.000Z',
            online: true,
            busy: false,
            remoteControlEnabled: true,
            controlEnabled: true,
            isSelf: false,
          },
        ],
      } as T;
    };
    const deps = makeDeps({
      apiFetch,
      rememberLastKnownDeviceName,
      forgetLastKnownDeviceName,
      captureControllerDisplayNameRequestEpoch: () => freshness.epoch,
      readControllerDisplayNameFreshnessSince: (deviceId, requestEpoch) =>
        getControllerDisplayNameFreshnessSince(freshness, deviceId, requestEpoch),
    });

    const result = await handleListDevices(deps);
    expect(result.devices[0]?.name).toBe('重连后名称');
    expect(rememberLastKnownDeviceName).not.toHaveBeenCalled();
    expect(forgetLastKnownDeviceName).not.toHaveBeenCalled();
  });

  it('listDevices:仅发生 relay reset 时仍采用并缓存有效数据库展示名', async () => {
    const freshness = createControllerDisplayNameFreshnessTracker();
    const rememberLastKnownDeviceName = vi.fn(async () => true);
    const forgetLastKnownDeviceName = vi.fn(async () => true);
    const apiFetch: DeviceLinkIpcDeps['apiFetch'] = async <T>() => {
      resetControllerDisplayNameFreshness(freshness);
      return {
        devices: [
          {
            deviceId: 'dev-1',
            name: '数据库展示名',
            selfName: 'Host.local',
            platform: 'darwin',
            lastSeenAt: '2026-06-23T00:00:00.000Z',
            online: false,
            busy: false,
            remoteControlEnabled: true,
            controlEnabled: true,
            isSelf: false,
          },
        ],
      } as T;
    };
    const deps = makeDeps({
      apiFetch,
      rememberLastKnownDeviceName,
      forgetLastKnownDeviceName,
      captureControllerDisplayNameRequestEpoch: () => freshness.epoch,
      readControllerDisplayNameFreshnessSince: (deviceId, requestEpoch) =>
        getControllerDisplayNameFreshnessSince(freshness, deviceId, requestEpoch),
    });

    const result = await handleListDevices(deps);
    expect(result.devices[0]?.name).toBe('数据库展示名');
    expect(rememberLastKnownDeviceName).toHaveBeenCalledWith('dev-1', '数据库展示名');
    expect(forgetLastKnownDeviceName).not.toHaveBeenCalled();
  });

  it.each([
    ['旧目录名', '新数据库名', 'remember', '新数据库名'],
    ['', '新数据库名', 'forget', '新数据库名'],
    ['旧目录名', '', 'remember', 'Host.local'],
  ] as const)(
    'listDevices:旧目录 %s 在 presence(%s) 后不得触发 %s，并返回当前名称',
    async (directoryName, presenceName, _mutation, expectedName) => {
      const freshness = createControllerDisplayNameFreshnessTracker();
      const rememberLastKnownDeviceName = vi.fn(async () => true);
      const forgetLastKnownDeviceName = vi.fn(async () => true);
      const apiFetch: DeviceLinkIpcDeps['apiFetch'] = async <T>() => {
        applyControllerDisplayNamePresence({
          deviceId: 'dev-1',
          name: presenceName,
          selfName: 'Host.local',
          freshness,
          normalizeName: (value) => normalizeCachedDeviceName(value),
          setDisplayName: vi.fn(),
          setFallbackDisplayName: vi.fn(),
          rememberName: vi.fn(),
          forgetName: vi.fn(),
        });
        return {
          devices: [
            {
              deviceId: 'dev-1',
              name: directoryName,
              selfName: 'Host.local',
              platform: 'darwin',
              lastSeenAt: '2026-06-23T00:00:00.000Z',
              online: true,
              busy: false,
              remoteControlEnabled: true,
              controlEnabled: true,
              isSelf: false,
            },
          ],
        } as T;
      };
      const deps = makeDeps({
        apiFetch,
        rememberLastKnownDeviceName,
        forgetLastKnownDeviceName,
        captureControllerDisplayNameRequestEpoch: () => freshness.epoch,
        readControllerDisplayNameFreshnessSince: (deviceId, requestEpoch) =>
          getControllerDisplayNameFreshnessSince(freshness, deviceId, requestEpoch),
      });

      const result = await handleListDevices(deps);
      expect(result.devices[0]?.name).toBe(expectedName);
      expect(rememberLastKnownDeviceName).not.toHaveBeenCalled();
      expect(forgetLastKnownDeviceName).not.toHaveBeenCalled();
    },
  );

  it.each([
    ['Host.local', 'Host.local'],
    [null, '12345678'],
  ] as const)(
    'listDevices:数据库空名清除 last-known，并回退 selfName/设备短 ID(%s)',
    async (selfName, expectedName) => {
      const forgetLastKnownDeviceName = vi.fn(async () => true);
      const rememberLastKnownDeviceName = vi.fn(async () => false);
      const deps = makeDeps({
        apiFetch: vi.fn().mockResolvedValue({
          devices: [
            {
              deviceId: '1234567890abcdef',
              name: '',
              selfName,
              platform: 'darwin',
              lastSeenAt: '2026-06-23T00:00:00.000Z',
              online: false,
              busy: false,
              remoteControlEnabled: false,
              controlEnabled: true,
              isSelf: false,
            },
          ],
        }),
        readLastKnownDeviceNames: vi.fn(() => ({ '1234567890abcdef': '旧缓存名' })),
        rememberLastKnownDeviceName,
        forgetLastKnownDeviceName,
      });

      const result = await handleListDevices(deps);
      expect(result.devices[0]?.name).toBe(expectedName);
      expect(forgetLastKnownDeviceName).toHaveBeenCalledWith('1234567890abcdef');
      expect(rememberLastKnownDeviceName).not.toHaveBeenCalled();
    },
  );

  it('listDevices:按本机 disabledControlDeviceIds 合成 controlEnabled=false', async () => {
    const deps = makeDeps({
      getState: () => ({
        remoteControlEnabled: true,
        keepAwake: false,
        linkStatus: 'online',
        connectionIssue: null,
        standby: false,
        controlledBy: [],
        revokedControllers: [],
        disabledControlDeviceIds: ['dev-1'],
        unresponsiveDeviceIds: [],
      }),
      apiFetch: vi.fn().mockResolvedValue({
        devices: [
          {
            deviceId: 'dev-1',
            name: 'MacBook Pro',
            platform: 'darwin',
            lastSeenAt: '2026-06-23T00:00:00.000Z',
            online: true,
            busy: false,
            remoteControlEnabled: true,
            isSelf: false,
          },
        ],
      }),
    });

    await expect(handleListDevices(deps)).resolves.toEqual({
      accountDirectory: true,
      devices: [
        {
          deviceId: 'dev-1',
          name: 'MacBook Pro',
          platform: 'darwin',
          lastSeenAt: '2026-06-23T00:00:00.000Z',
          online: true,
          busy: false,
          remoteControlEnabled: true,
          controlEnabled: false,
          isSelf: false,
        },
      ],
      displayBudget: { remainingMs: expect.any(Number) },
    });
  });

  it('renameDevice:参数校验 + 404/400/409 映射', async () => {
    const deps = makeDeps();
    await expect(handleRenameDevice(deps, '', 'x')).rejects.toThrowError(/\[INVALID_PARAMS\]/);
    await expect(handleRenameDevice(deps, 'dev-1', '  ')).rejects.toThrowError(/\[INVALID_PARAMS\]/);

    const deps404 = makeDeps({
      apiFetch: vi.fn().mockRejectedValue(new ServerApiError('NOT_FOUND', 404, 'gone')),
    });
    await expect(handleRenameDevice(deps404, 'dev-1', 'New')).rejects.toThrowError(/\[NOT_FOUND\]/);

    const ok = makeDeps({
      apiFetch: vi.fn().mockResolvedValue({ deviceId: 'dev-1', name: 'New' }),
    });
    await expect(handleRenameDevice(ok, 'dev-1', 'New')).resolves.toEqual({
      deviceId: 'dev-1',
      name: 'New',
    });

    const resetApiFetch = vi.fn().mockResolvedValue({ deviceId: 'dev-1', name: 'Carol-MacBook-Pro', manualName: null });
    await expect(handleRenameDevice(makeDeps({ apiFetch: resetApiFetch }), 'dev-1', null)).resolves.toEqual({
      deviceId: 'dev-1',
      name: 'Carol-MacBook-Pro',
      manualName: null,
    });
    expect(resetApiFetch).toHaveBeenCalledWith('/api/device-link/devices/dev-1', {
      method: 'PATCH',
      body: { name: null },
    });
  });

  it('deleteDevice:在线 409 → ALREADY_EXISTS 映射(renderer 据此提示)', async () => {
    const deps409 = makeDeps({
      apiFetch: vi.fn().mockRejectedValue(new ServerApiError('CONFLICT', 409, 'online')),
    });
    await expect(handleDeleteDevice(deps409, 'dev-1')).rejects.toThrowError(/\[ALREADY_EXISTS\]/);
    await expect(handleDeleteDevice(makeDeps(), 42)).rejects.toThrowError(/\[INVALID_PARAMS\]/);
  });
});

describe('device-link controller handlers', () => {
  it('openLink:参数校验 + DeviceLinkError 映射到 IpcError', async () => {
    await expect(handleOpenLink(makeDeps(), '')).rejects.toThrowError(/\[INVALID_PARAMS\]/);

    const offline = makeDeps({
      openLink: vi.fn().mockRejectedValue(new DeviceLinkError('DEVICE_OFFLINE', 'gone')),
    });
    await expect(handleOpenLink(offline, 'dev-2')).rejects.toThrowError(
      /\[DEVICE_LINK_DEVICE_OFFLINE\]/,
    );
  });

  it('openLink/invoke/subscribe:本机已关闭控制的目标直接拦截,不发远程调用且不标记为被撤权', async () => {
    const deps = makeDeps({
      getState: () => ({
        remoteControlEnabled: true,
        keepAwake: false,
        linkStatus: 'online',
        connectionIssue: null,
        standby: false,
        controlledBy: [],
        revokedControllers: [],
        disabledControlDeviceIds: ['dev-2'],
        unresponsiveDeviceIds: [],
      }),
    });

    await expect(handleOpenLink(deps, 'dev-2')).rejects.toThrowError(
      /\[DEVICE_LINK_CONTROL_DISABLED\]/,
    );
    await expect(handleInvoke(deps, 'dev-2', 'maker:send', [])).rejects.toThrowError(
      /\[DEVICE_LINK_CONTROL_DISABLED\]/,
    );
    await expect(handleSubscribe(deps, 'dev-2', ['sessions'], 1)).rejects.toThrowError(
      /\[DEVICE_LINK_CONTROL_DISABLED\]/,
    );
    expect(deps.openLink).not.toHaveBeenCalled();
    expect(deps.invoke).not.toHaveBeenCalled();
    expect(deps.subscribe).not.toHaveBeenCalled();
  });

  it('invoke:成功直接返回 result(语义同本地 IPC)', async () => {
    const deps = makeDeps({
      invoke: vi.fn().mockResolvedValue({ ok: true, result: ['s1', 's2'] }),
    });
    await expect(handleInvoke(deps, 'dev-2', 'maker:list-active', [])).resolves.toEqual([
      's1',
      's2',
    ]);
  });

  it('keeps background admission local and preserves the remote argument list', async () => {
    const deps = makeDeps({ invoke: vi.fn().mockResolvedValue({ ok: true, result: [] }) });
    const args = [200, 'active'];
    await handleInvoke(deps, 'dev-2', 'local-db:sessions:list', args, { background: true });
    expect(deps.invoke).toHaveBeenCalledWith('dev-2', 'local-db:sessions:list', args, { background: true });
    await handleInvoke(deps, 'dev-2', 'maker:schedule:list-sidebar-index-runs', [], { background: false });
    expect(deps.invoke).toHaveBeenLastCalledWith('dev-2', 'maker:schedule:list-sidebar-index-runs', [], { background: false });
    await handleInvoke(deps, 'dev-2', 'local-db:sessions:list', args, { background: 'true' });
    expect(deps.invoke).toHaveBeenLastCalledWith('dev-2', 'local-db:sessions:list', args);
  });

  it('invoke:CHANNEL_NOT_ALLOWED → 映射 IpcError', async () => {
    const deps = makeDeps({
      invoke: vi.fn().mockResolvedValue({
        ok: false,
        error: { code: 'CHANNEL_NOT_ALLOWED', message: 'nope' },
      }),
    });
    await expect(handleInvoke(deps, 'dev-2', 'shell:open', [])).rejects.toThrowError(
      /\[DEVICE_LINK_CHANNEL_NOT_ALLOWED\]/,
    );
  });

  it('invoke:被控端 IPC_ERROR 原样透传 [CODE] message(renderer 自行解码)', async () => {
    const deps = makeDeps({
      invoke: vi.fn().mockResolvedValue({
        ok: false,
        error: { code: 'IPC_ERROR', message: '[SESSION_RUNNING] busy' },
      }),
    });
    await expect(handleInvoke(deps, 'dev-2', 'maker:send', [])).rejects.toThrowError(
      /\[SESSION_RUNNING\] busy/,
    );
  });

  it('invoke:超时 DeviceLinkError → DEVICE_LINK_TIMEOUT', async () => {
    const deps = makeDeps({
      invoke: vi.fn().mockRejectedValue(new DeviceLinkError('INVOKE_TIMEOUT', 'slow')),
    });
    await expect(handleInvoke(deps, 'dev-2', 'maker:send', [])).rejects.toThrowError(
      /\[DEVICE_LINK_TIMEOUT\]/,
    );
  });

  it('invoke:本地传输背压 → DEVICE_LINK_BUSY', async () => {
    const deps = makeDeps({
      invoke: vi.fn().mockRejectedValue(new DeviceLinkError('BACKPRESSURE', 'buffer full')),
    });
    await expect(handleInvoke(deps, 'dev-2', 'maker:send', [])).rejects.toThrowError(
      /\[DEVICE_LINK_BUSY\]/,
    );
  });

  it('invoke: remote admission backpressure remains busy rather than disconnected', async () => {
    const deps = makeDeps({
      invoke: vi.fn().mockResolvedValue({
        ok: false, error: { code: 'BACKPRESSURE', message: 'remote invoke execution queue is full' },
      }),
    });
    await expect(handleInvoke(deps, 'dev-2', 'local-db:task-tags:execute', []))
      .rejects.toMatchObject({ code: 'DEVICE_LINK_BUSY' });
  });

  it.each(PEER_APP_UNAVAILABLE_REMOTE_ERROR_MARKERS)(
    'invoke: keepalive refusal %s while the peer app is away is retried as transient',
    async (marker) => {
      const invoke = vi.fn()
        .mockResolvedValueOnce({ ok: false, error: { code: 'IPC_ERROR', message: marker } })
        .mockResolvedValueOnce({ ok: false, error: { code: 'IPC_ERROR', message: marker } })
        .mockResolvedValueOnce({ ok: true, result: ['s1'] });
      const deps = makeDeps({ invoke });
      const refusal = await handleInvoke(deps, 'dev-2', 'maker:list-active', []).catch((error: unknown) => error);
      expect(refusal).toBeInstanceOf(Error);
      expect(isTransientRemoteError(refusal)).toBe(true);
      await expect(withTransientRemoteRetry(
        () => handleInvoke(deps, 'dev-2', 'maker:list-active', []),
        { sleep: async () => {} },
      )).resolves.toEqual(['s1']);
      expect(invoke).toHaveBeenCalledTimes(3);
    },
  );

  it('invoke: a second peer reset stops retrying and becomes a disconnected IPC error', async () => {
    const reset = new DeviceLinkError('PEER_RESET', 'peer reset during read');
    reset.inFlight = true;
    const invoke = vi.fn().mockRejectedValue(reset);
    const reopen = vi.fn().mockResolvedValue(undefined);
    const deps = makeDeps({ invoke: () => invokeWithClosedLinkRecovery(invoke, reopen) });
    await expect(handleInvoke(deps, 'dev-2', 'local-db:messages:list', ['session'])).rejects.toMatchObject({
      code: 'DEVICE_LINK_NOT_CONNECTED', message: '[DEVICE_LINK_NOT_CONNECTED] peer reset during read',
    });
    expect(invoke).toHaveBeenCalledTimes(2);
    expect(reopen).toHaveBeenCalledTimes(1);
  });

  it('invoke: a peer reset result envelope uses the same IPC mapping', async () => {
    const deps = makeDeps({ invoke: vi.fn().mockResolvedValue({
      ok: false, error: { code: 'PEER_RESET', message: 'peer reset' },
    }) });
    await expect(handleInvoke(deps, 'dev-2', 'local-db:messages:list', ['session'])).rejects.toMatchObject({
      code: 'DEVICE_LINK_NOT_CONNECTED', message: '[DEVICE_LINK_NOT_CONNECTED] peer reset',
    });
  });

  it('invoke:Review 授权/校验拒绝保留原错误码,不再误标为媒体传输失败', async () => {
    const invoke = vi.fn().mockResolvedValue({ ok: true, result: null });
    for (const rejection of [
      createIpcError('PERMISSION_DENIED', 'Review refused a credential or key attachment'),
      createIpcError('INVALID_PARAMS', 'review attachments must be an array'),
      Object.assign(new ReviewArtifactAuthorizationError('Review of external artifacts was cancelled')),
    ]) {
      const deps = makeDeps({
        invoke,
        rewriteOutboundMedia: vi.fn().mockRejectedValue(rejection),
      });
      await expect(handleInvoke(deps, 'dev-2', 'maker:review:start', [{ sourceSessionId: 's' }]))
        .rejects.toThrowError(rejection instanceof ReviewArtifactAuthorizationError
          ? /\[PERMISSION_DENIED\] Review of external artifacts was cancelled/
          : new RegExp(`\\[${rejection.code}\\]`));
      expect(invoke).not.toHaveBeenCalled();
    }
    const deps = makeDeps({
      invoke,
      rewriteOutboundMedia: vi.fn().mockRejectedValue(new Error('OSS PUT 失败 (403)')),
    });
    await expect(handleInvoke(deps, 'dev-2', 'maker:review:start', [{ sourceSessionId: 's' }]))
      .rejects.toThrowError(/\[DEVICE_LINK_MEDIA_TRANSFER_FAILED\]/);
    expect(invoke).not.toHaveBeenCalled();
  });

  it('invoke:出方向附件改写失败 → DEVICE_LINK_MEDIA_TRANSFER_FAILED,不发 invoke(整条不发)', async () => {
    const invoke = vi.fn().mockResolvedValue({ ok: true, result: null });
    const deps = makeDeps({
      invoke,
      rewriteOutboundMedia: vi.fn().mockRejectedValue(new Error('OSS PUT 失败 (403)')),
    });
    await expect(handleInvoke(deps, 'dev-2', 'maker:send', ['s', {}])).rejects.toThrowError(
      /\[DEVICE_LINK_MEDIA_TRANSFER_FAILED\]/,
    );
    expect(invoke).not.toHaveBeenCalled();
  });

  it('keeps attachment access guidance and does not dispatch a partial message', async () => {
    const invoke = vi.fn();
    const error = createIpcError('DEVICE_LINK_MEDIA_ACCESS_DENIED', 'Cannot read the source attachment.');
    const deps = makeDeps({ invoke, rewriteOutboundMedia: vi.fn().mockRejectedValue(error) });
    await expect(handleInvoke(deps, 'dev-2', 'maker:send', ['s', {}])).rejects.toBe(error);
    expect(invoke).not.toHaveBeenCalled();
  });

  it('does not let the other computer report a file as missing from this one', async () => {
    const deps = makeDeps({ invoke: vi.fn().mockResolvedValue({ ok: false, error: {
      code: 'IPC_ERROR', message: '[DEVICE_LINK_MEDIA_TRANSFER_FAILED] Attachment transfer failed (source_missing:0)',
    } }) });
    const error = await handleInvoke(deps, 'dev-2', 'maker:input:enqueue', ['s', {}]).catch((failure) => failure);
    expect(extractIpcError(error)?.code).toBe('DEVICE_LINK_MEDIA_TRANSFER_FAILED');
    expect(parseLocalSourceMissing(extractIpcError(error))).toBeNull();
  });

  it('invoke:出方向改写成功 → 改写后的 args 才发给 invoke', async () => {
    const invoke = vi.fn().mockResolvedValue({ ok: true, result: null });
    const rewritten = ['s', { type: 'user', content: [{ type: 'image', path: 'cindy-oss-attach://m/xxx' }] }];
    const deps = makeDeps({
      invoke,
      rewriteOutboundMedia: vi.fn().mockResolvedValue(rewritten),
    });
    await handleInvoke(deps, 'dev-2', 'maker:send', ['s', { type: 'user', content: [] }]);
    expect(invoke).toHaveBeenCalledWith('dev-2', 'maker:send', rewritten);
  });

  it('invoke:附件改写期间关闭目标控制 → 改写后重新拦截,不发 invoke', async () => {
    const invoke = vi.fn().mockResolvedValue({ ok: true, result: null });
    let disabled = false;
    const deps = makeDeps({
      getState: () => ({
        remoteControlEnabled: true,
        keepAwake: false,
        linkStatus: 'online',
        connectionIssue: null,
        standby: false,
        controlledBy: [],
        revokedControllers: [],
        disabledControlDeviceIds: disabled ? ['dev-2'] : [],
        unresponsiveDeviceIds: [],
      }),
      invoke,
      rewriteOutboundMedia: vi.fn().mockImplementation(async (_channel, args) => {
        disabled = true;
        return args as unknown[];
      }),
    });

    await expect(handleInvoke(deps, 'dev-2', 'maker:send', ['s', {}])).rejects.toThrowError(
      /\[DEVICE_LINK_CONTROL_DISABLED\]/,
    );
    expect(invoke).not.toHaveBeenCalled();
  });

  it('invoke:参数校验', async () => {
    await expect(handleInvoke(makeDeps(), '', 'maker:send', [])).rejects.toThrowError(
      /\[INVALID_PARAMS\]/,
    );
    await expect(handleInvoke(makeDeps(), 'dev-2', '', [])).rejects.toThrowError(
      /\[INVALID_PARAMS\]/,
    );
  });
  it.each(['open', 'message', 'poll', 'context', 'authorize-link', 'teardown'])(
    'forbids the general Renderer bridge from bypassing remote App frame authentication: %s', async (op) => {
      const deps = makeDeps();
      await expect(handleInvoke(deps, 'dev-2', MCP_APPS_INVOKE, ['task', { op, viewId: 'forged' }]))
        .rejects.toThrow('MCP_APP_FRAME_REQUIRED');
      expect(deps.invoke).not.toHaveBeenCalled();
    },
  );

  it('subscribe:校验 + 成功 + 转发 topics', async () => {
    const deps = makeDeps();
    await expect(handleSubscribe(deps, 'dev-2', ['sessions'], 1)).resolves.toEqual({ ok: true });
    expect(deps.subscribe).toHaveBeenCalledWith('dev-2', ['sessions']);
    await expect(handleSubscribe(deps, '', ['sessions'], 1)).rejects.toThrowError(/\[INVALID_PARAMS\]/);
    await expect(handleSubscribe(deps, 'dev-2', [], 1)).rejects.toThrowError(/\[INVALID_PARAMS\]/);
    await expect(handleSubscribe(deps, 'dev-2', 'sessions', 1)).rejects.toThrowError(/\[INVALID_PARAMS\]/);
  });

  it('subscribe:老被控端 CHANNEL_NOT_ALLOWED → 映射 IpcError(控制端据此回退 poll)', async () => {
    const deps = makeDeps({
      subscribe: vi.fn().mockResolvedValue({
        ok: false,
        error: { code: 'CHANNEL_NOT_ALLOWED', message: 'nope' },
      }),
    });
    await expect(handleSubscribe(deps, 'dev-2', ['sessions'], 1)).rejects.toThrowError(
      /\[DEVICE_LINK_CHANNEL_NOT_ALLOWED\]/,
    );
  });

  it('unsubscribe:校验 + 转发 topics', async () => {
    const deps = makeDeps();
    await expect(handleUnsubscribe(deps, 'dev-2', ['session:s1'], 1)).resolves.toEqual({ ok: true });
    expect(deps.unsubscribe).toHaveBeenCalledWith('dev-2', ['session:s1']);
    await expect(handleUnsubscribe(deps, 'dev-2', [], 1)).rejects.toThrowError(/\[INVALID_PARAMS\]/);
  });

  it('多窗口引用计数:两窗口订阅同 topic,前一窗口 unsubscribe 不向 relay 发帧,后一窗口才发', async () => {
    const deps = makeDeps();
    await handleSubscribe(deps, 'dev-2', ['sessions'], 1);
    await handleSubscribe(deps, 'dev-2', ['sessions'], 2);
    expect(deps.subscribe).toHaveBeenCalledTimes(2);

    await expect(handleUnsubscribe(deps, 'dev-2', ['sessions'], 1)).resolves.toEqual({ ok: true });
    expect(deps.unsubscribe).not.toHaveBeenCalled();

    await expect(handleUnsubscribe(deps, 'dev-2', ['sessions'], 2)).resolves.toEqual({ ok: true });
    expect(deps.unsubscribe).toHaveBeenCalledWith('dev-2', ['sessions']);
  });

  it('unsubscribe 失败不残留 phantom ref：仍允许后续重试转发，但不再被重连重放复活', async () => {
    const deps = makeDeps({
      unsubscribe: vi
        .fn()
        .mockRejectedValueOnce(new DeviceLinkError('INVOKE_TIMEOUT', 'slow'))
        .mockResolvedValue({ ok: true, result: { ok: true } }),
    });
    await handleSubscribe(deps, 'dev-2', ['sessions'], 1);
    await expect(handleUnsubscribe(deps, 'dev-2', ['sessions'], 1)).rejects.toThrowError(
      /\[DEVICE_LINK_TIMEOUT\]/,
    );
    expect(deps.unsubscribe).toHaveBeenCalledTimes(1);
    expect(refcountTesting.refCount('dev-2', 'sessions')).toBe(0);
    expect(refcountTesting.snapshotSubscriptions('dev-2')).toEqual([]);
    await expect(handleUnsubscribe(deps, 'dev-2', ['sessions'], 1)).resolves.toEqual({ ok: true });
    expect(deps.unsubscribe).toHaveBeenCalledTimes(2);
  });

  it('unsubscribe 本地背压时不残留 phantom ref，且后续重试照常转发', async () => {
    const deps = makeDeps({
      unsubscribe: vi
        .fn()
        .mockRejectedValueOnce(new DeviceLinkError('BACKPRESSURE', 'buffer full'))
        .mockResolvedValue({ ok: true, result: { ok: true } }),
    });
    await handleSubscribe(deps, 'dev-2', ['sessions'], 1);
    await expect(handleUnsubscribe(deps, 'dev-2', ['sessions'], 1)).rejects.toThrowError(
      /\[DEVICE_LINK_BUSY\]/,
    );
    expect(refcountTesting.refCount('dev-2', 'sessions')).toBe(0);
    await expect(handleUnsubscribe(deps, 'dev-2', ['sessions'], 1)).resolves.toEqual({ ok: true });
    expect(deps.unsubscribe).toHaveBeenCalledTimes(2);
  });

  it('CLOSE_LINK 清空该设备订阅引用与熔断状态:恢复事件不再带幽灵引用重建刚关的链路', async () => {
    const deps = makeDeps();
    await handleSubscribe(deps, 'dev-2', ['session:s1'], 1);
    expect(refcountTesting.refCount('dev-2', 'session:s1')).toBe(1);
    handleCloseLink(deps, 'dev-2');
    expect(deps.closeLink).toHaveBeenCalledWith('dev-2');
    expect(deps.clearDeviceResponsiveness).toHaveBeenCalledWith('dev-2');
    expect(refcountTesting.refCount('dev-2', 'session:s1')).toBe(0);
  });

  it('unsubscribe 链路已断(NOT_CONNECTED)→ 不恢复引用(link-close clearController 兜底,避免 phantom ref)', async () => {
    const deps = makeDeps({
      unsubscribe: vi.fn().mockRejectedValue(new DeviceLinkError('NOT_CONNECTED', 'down')),
    });
    await handleSubscribe(deps, 'dev-2', ['session:s1'], 1);
    await expect(handleUnsubscribe(deps, 'dev-2', ['session:s1'], 1)).rejects.toThrowError(
      /\[DEVICE_LINK_NOT_CONNECTED\]/,
    );
    expect(refcountTesting.refCount('dev-2', 'session:s1')).toBe(0);
  });

  it('unsubscribe 终态结果(ACCESS_REVOKED / REMOTE_DISABLED)→ 不恢复引用(被控端已清订阅表,避免 phantom ref)', async () => {
    for (const code of ['ACCESS_REVOKED', 'REMOTE_DISABLED']) {
      refcountTesting.reset();
      const deps = makeDeps({
        unsubscribe: vi.fn().mockResolvedValue({ ok: false, error: { code, message: 'x' } }),
      });
      await handleSubscribe(deps, 'dev-2', ['session:s1'], 1);
      await expect(handleUnsubscribe(deps, 'dev-2', ['session:s1'], 1)).rejects.toThrow();
      expect(refcountTesting.refCount('dev-2', 'session:s1')).toBe(0);
    }
  });

  it('[New-C] subscribe 在途时同窗口 unsubscribe 先跑 → subscribe 回来不留 phantom ref', async () => {
    let resolveSub!: (v: { ok: true; result: { ok: true } }) => void;
    const subP = new Promise<{ ok: true; result: { ok: true } }>((r) => (resolveSub = r));
    const deps = makeDeps({
      subscribe: vi.fn().mockReturnValue(subP),
      unsubscribe: vi.fn().mockResolvedValue({ ok: true, result: { ok: true } }),
    });
    const subPromise = handleSubscribe(deps, 'dev-2', ['sessions'], 1);
    await handleUnsubscribe(deps, 'dev-2', ['sessions'], 1);
    expect(deps.unsubscribe).toHaveBeenCalledWith('dev-2', ['sessions']);
    resolveSub({ ok: true, result: { ok: true } });
    await subPromise;
    expect(refcountTesting.refCount('dev-2', 'sessions')).toBe(0);
    expect(deps.unsubscribe).toHaveBeenCalledTimes(2);
  });

  it.each(['throw', 'result'])('旧 subscribe 迟到失败不撤销恢复后的新订阅 (%s)', async failure => {
    let failOld!: () => void;
    const old = new Promise<Awaited<ReturnType<DeviceLinkIpcDeps['subscribe']>>>((resolve, reject) => {
      failOld = () => failure === 'throw'
        ? reject(new DeviceLinkError('INVOKE_TIMEOUT', 'old request'))
        : resolve({ ok: false, error: { code: 'INVOKE_TIMEOUT', message: 'old request' } });
    });
    const deps = makeDeps({ subscribe: vi.fn().mockReturnValueOnce(old)
      .mockResolvedValue({ ok: true, result: { ok: true } }) });
    const oldResult = handleSubscribe(deps, 'dev-2', ['session:s1'], 1).catch(error => error);
    handleCloseLink(deps, 'dev-2');
    await handleSubscribe(deps, 'dev-2', ['session:s1'], 1);
    await handleSubscribe(deps, 'dev-2', ['session:s1'], 2);
    failOld();
    expect(await oldResult).toBeInstanceOf(Error);
    expect(refcountTesting.refCount('dev-2', 'session:s1')).toBe(2);
    expect(refcountTesting.snapshotSubscriptions('dev-2')).toEqual([{ deviceId: 'dev-2', topics: ['session:s1'] }]);
    await handleUnsubscribe(deps, 'dev-2', ['session:s1'], 2);
    expect(deps.unsubscribe).not.toHaveBeenCalled();
    await handleUnsubscribe(deps, 'dev-2', ['session:s1'], 1);
    expect(deps.unsubscribe).toHaveBeenCalledExactlyOnceWith('dev-2', ['session:s1']);
  });

  it('订阅失败不留残留 ref:失败窗口不计数,后续成功窗口 unsubscribe 仍正常转发', async () => {
    const deps = makeDeps({
      subscribe: vi
        .fn()
        .mockResolvedValueOnce({ ok: false, error: { code: 'ACCESS_REVOKED', message: 'revoked' } })
        .mockResolvedValue({ ok: true, result: { ok: true } }),
    });
    await expect(handleSubscribe(deps, 'dev-2', ['sessions'], 1)).rejects.toThrowError(
      /\[DEVICE_LINK_ACCESS_REVOKED\]/,
    );

    await handleSubscribe(deps, 'dev-2', ['sessions'], 2);

    await expect(handleUnsubscribe(deps, 'dev-2', ['sessions'], 2)).resolves.toEqual({ ok: true });
    expect(deps.unsubscribe).toHaveBeenCalledWith('dev-2', ['sessions']);
  });
});

describe('[New-D] retryUnsubscribeAfterWindowGone — 窗口销毁后退订有限重试', () => {
  const noSleep = () => Promise.resolve();

  it('首次抛错后重试,成功即停', async () => {
    const unsub = vi
      .fn()
      .mockRejectedValueOnce(new DeviceLinkError('INVOKE_TIMEOUT', 'slow'))
      .mockResolvedValue({ ok: true, result: { ok: true } });
    await retryUnsubscribeAfterWindowGone(unsub, 'dev-2', ['session:s1'], { sleep: noSleep });
    expect(unsub).toHaveBeenCalledTimes(2);
  });

  it('旧退役批次在新窗口代际重新订阅后不发起迟到退订', async () => {
    const registration = Symbol();
    refcountTesting.reset();
    const { recordSubscribe, recordWindowGone } = await import('../device-link/subscriptionRefcount');
    recordSubscribe(1, 'dev-2', ['session:s1'], registration);
    const [batch] = recordWindowGone(1);
    recordSubscribe(1, 'dev-2', ['session:s1']);
    const unsub = vi.fn().mockResolvedValue({ ok: true, result: null });
    await retryUnsubscribeAfterWindowGone(unsub, 'dev-2', batch.topics, { batch, sleep: noSleep });
    expect(unsub).not.toHaveBeenCalled();
  });

  it('退役退订遇 pending 替换订阅失败回滚后仍触发远端退订', async () => {
    const registration = Symbol();
    refcountTesting.reset();
    const { recordSubscribe, recordWindowGone } = await import('../device-link/subscriptionRefcount');
    recordSubscribe(1, 'dev-2', ['session:s1'], registration);
    recordWindowGone(1);
    const deps = makeDeps({
      subscribe: vi.fn().mockResolvedValue({ ok: false, error: { code: 'INVOKE_TIMEOUT', message: 'replacement failed' } }),
      unsubscribe: vi.fn().mockResolvedValue({ ok: true, result: null }),
    });

    await expect(handleSubscribe(deps, 'dev-2', ['session:s1'], 1)).rejects.toThrowError(/DEVICE_LINK_TIMEOUT/);
    await Promise.resolve();
    expect(deps.unsubscribe).toHaveBeenCalledWith('dev-2', ['session:s1']);
  });

  it('替换订阅在成功回包前已退订，恢复退役批次并在重试成功后回收', async () => {
    refcountTesting.reset();
    const { recordSubscribe, recordWindowGone } = await import('../device-link/subscriptionRefcount');
    recordSubscribe(1, 'dev-2', ['session:s1']);
    const [batch] = recordWindowGone(1);
    const reply = Promise.withResolvers<Awaited<ReturnType<DeviceLinkIpcDeps['subscribe']>>>();
    const unsubscribe = vi.fn()
      .mockRejectedValueOnce(new DeviceLinkError('INVOKE_TIMEOUT', 'explicit'))
      .mockRejectedValueOnce(new DeviceLinkError('INVOKE_TIMEOUT', 'compensation'))
      .mockResolvedValue({ ok: true, result: null });
    const deps = makeDeps({ subscribe: vi.fn().mockReturnValue(reply.promise), unsubscribe });
    vi.useFakeTimers();
    try {
      const pending = handleSubscribe(deps, 'dev-2', batch.topics, 1);
      await expect(handleUnsubscribe(deps, 'dev-2', batch.topics, 1)).rejects.toThrow(/DEVICE_LINK_TIMEOUT/);
      await retryUnsubscribeAfterWindowGone(unsubscribe, 'dev-2', batch.topics, { batch, sleep: noSleep });
      expect(unsubscribe).toHaveBeenCalledTimes(1);

      reply.resolve({ ok: true, result: { ok: true } });
      await pending;
      expect(unsubscribe).toHaveBeenCalledTimes(2);
      expect(refcountTesting.retiredBatchCount()).toBe(1);
      await vi.runAllTimersAsync();
      expect(unsubscribe).toHaveBeenCalledTimes(3);
      expect(unsubscribe).toHaveBeenLastCalledWith('dev-2', ['session:s1']);
      expect(refcountTesting.retiredBatchCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('连续重载后退订重试耗尽，不累积已无交接的批次', async () => {
    refcountTesting.reset();
    const { recordWindowGone } = await import('../device-link/subscriptionRefcount');
    const unsubscribe = vi.fn().mockRejectedValue(new DeviceLinkError('NOT_CONNECTED', 'down'));
    const deps = makeDeps({ unsubscribe });
    const sleep = vi.fn(noSleep);
    for (let i = 0; i < 3; i++) {
      await handleSubscribe(deps, 'dev-2', [`session:s${i}`], 1);
      const [batch] = recordWindowGone(1);
      await retryUnsubscribeAfterWindowGone(unsubscribe, batch.deviceId, batch.topics, { batch, sleep });
    }
    expect(unsubscribe).toHaveBeenCalledTimes(9);
    expect(sleep.mock.calls).toEqual([[500], [1000], [500], [1000], [500], [1000]]);
    expect(refcountTesting.retiredBatchCount()).toBe(0);
  });

  it('末次退订期间发生交接，仅为回滚的主题恢复清理', async () => {
    refcountTesting.reset();
    const { recordWindowGone } = await import('../device-link/subscriptionRefcount');
    const deps = makeDeps();
    await handleSubscribe(deps, 'dev-2', ['sessions', 'session:s1', 'session:s2'], 1);
    await handleSubscribe(deps, 'dev-3', ['sessions'], 2);
    const [batch] = recordWindowGone(1);
    const reply = Promise.withResolvers<Awaited<ReturnType<DeviceLinkIpcDeps['subscribe']>>>();
    const cleanup = retryUnsubscribeAfterWindowGone(async () => {
      await handleSubscribe(deps, 'dev-2', ['session:s2'], 1);
      return { ok: false, error: { code: 'NOT_CONNECTED', message: 'down' } };
    }, batch.deviceId, batch.topics, { batch, attempts: 1 });
    const replacement = handleSubscribe({ ...deps, subscribe: () => reply.promise }, 'dev-2', ['session:s1'], 2);
    try {
      await cleanup;
      reply.resolve({ ok: false, error: { code: 'INVOKE_TIMEOUT', message: 'slow' } });
      await expect(replacement).rejects.toThrow(/DEVICE_LINK_TIMEOUT/);
      expect(deps.unsubscribe).toHaveBeenCalledExactlyOnceWith('dev-2', ['session:s1']);
      expect(refcountTesting.refCount('dev-2', 'session:s2')).toBe(1);
      expect(refcountTesting.refCount('dev-3', 'sessions')).toBe(1);
      expect(refcountTesting.retiredBatchCount()).toBe(0);
    } finally {
      reply.resolve({ ok: true, result: null });
      await Promise.allSettled([cleanup, replacement]);
      refcountTesting.reset();
    }
  });

  it('旧退订耗尽时不截断交接回滚后已经启动的新重试', async () => {
    refcountTesting.reset();
    const { recordWindowGone } = await import('../device-link/subscriptionRefcount');
    const unsubscribe = vi.fn()
      .mockRejectedValueOnce(new DeviceLinkError('NOT_CONNECTED', 'down'))
      .mockResolvedValue({ ok: true, result: null });
    const deps = makeDeps({ unsubscribe });
    await handleSubscribe(deps, 'dev-2', ['sessions'], 1);
    const [batch] = recordWindowGone(1);
    vi.useFakeTimers();
    try {
      const last = Promise.withResolvers<Awaited<ReturnType<DeviceLinkIpcDeps['unsubscribe']>>>();
      const cleanup = retryUnsubscribeAfterWindowGone(() => last.promise, batch.deviceId, batch.topics, { batch, attempts: 1 });
      try {
        const subscribe = vi.fn().mockRejectedValue(new DeviceLinkError('INVOKE_TIMEOUT', 'slow'));
        await expect(handleSubscribe({ ...deps, subscribe }, 'dev-2', ['sessions'], 2)).rejects.toThrow(/DEVICE_LINK_TIMEOUT/);
      } finally {
        last.reject(new DeviceLinkError('NOT_CONNECTED', 'down'));
        await cleanup;
      }
      expect(unsubscribe).toHaveBeenCalledTimes(1);
      await vi.runAllTimersAsync();
      expect(unsubscribe).toHaveBeenCalledTimes(2);
      expect(refcountTesting.retiredBatchCount()).toBe(0);
    } finally {
      vi.clearAllTimers();
      vi.useRealTimers();
      refcountTesting.reset();
    }
  });

  it('返回 !ok 也算失败继续重试', async () => {
    const unsub = vi
      .fn()
      .mockResolvedValueOnce({ ok: false, error: { code: 'NOT_CONNECTED', message: 'x' } })
      .mockResolvedValue({ ok: true, result: { ok: true } });
    await retryUnsubscribeAfterWindowGone(unsub, 'dev-2', ['session:s1'], { sleep: noSleep });
    expect(unsub).toHaveBeenCalledTimes(2);
  });

  it('全程失败用尽 attempts 后不抛(best-effort,link-close 兜底)', async () => {
    const unsub = vi.fn().mockRejectedValue(new DeviceLinkError('NOT_CONNECTED', 'down'));
    await expect(
      retryUnsubscribeAfterWindowGone(unsub, 'dev-2', ['session:s1'], { attempts: 3, sleep: noSleep }),
    ).resolves.toBeUndefined();
    expect(unsub).toHaveBeenCalledTimes(3);
  });
});

describe('device-link revoke / restore handlers', () => {
  it('revoke:校验 deviceId + 调 deps.revoke', async () => {
    const deps = makeDeps();
    await expect(handleRevoke(deps, 'dev-x')).resolves.toEqual({ ok: true });
    expect(deps.revoke).toHaveBeenCalledWith('dev-x');
  });
  it('restore:校验 deviceId + 调 deps.restore', async () => {
    const deps = makeDeps();
    await expect(handleRestore(deps, 'dev-x')).resolves.toEqual({ ok: true });
    expect(deps.restore).toHaveBeenCalledWith('dev-x');
  });
  it('空 / 非法 deviceId → INVALID_PARAMS,不调 deps', async () => {
    const deps = makeDeps();
    await expect(handleRevoke(deps, '')).rejects.toThrowError(/\[INVALID_PARAMS\]/);
    await expect(handleRestore(deps, 42)).rejects.toThrowError(/\[INVALID_PARAMS\]/);
    expect(deps.revoke).not.toHaveBeenCalled();
    expect(deps.restore).not.toHaveBeenCalled();
  });

  it('disconnectOne 只把指定设备交给断开端口，空 id 直接拒绝', () => {
    const deps = makeDeps();
    expect(handleDisconnectOne(deps, ' dev-x ')).toEqual({ ok: true });
    expect(deps.disconnectOne).toHaveBeenCalledExactlyOnceWith('dev-x');
    expect(() => handleDisconnectOne(deps, '')).toThrowError(/\[INVALID_PARAMS\]/);
    expect(deps.disconnectAll).not.toHaveBeenCalled();
  });
});

describe('device-link settings normalize', () => {
  it('非法输入回落默认值,布尔严格校验', () => {
    expect(settingsTesting.normalize(null)).toEqual({
      agentNetEnabled: true,
      agentNetOnlyEncrypted: false,
      remoteDesktopEnabled: false,
      remoteTerminalEnabled: false,
      remoteControlEnabled: false,
      keepAwake: false,
      revokedControllers: [],
      disabledControlDeviceIds: [],
      lastKnownDeviceNames: {},
    });
    expect(settingsTesting.normalize({})).toEqual({
      agentNetEnabled: true,
      agentNetOnlyEncrypted: false,
      remoteDesktopEnabled: false,
      remoteTerminalEnabled: false,
      remoteControlEnabled: false,
      keepAwake: false,
      revokedControllers: [],
      disabledControlDeviceIds: [],
      lastKnownDeviceNames: {},
    });
    expect(settingsTesting.normalize({ agentNetEnabled: false })).toEqual({
      agentNetEnabled: false,
      agentNetOnlyEncrypted: false,
      remoteDesktopEnabled: false,
      remoteTerminalEnabled: false,
      remoteControlEnabled: false,
      keepAwake: false,
      revokedControllers: [],
      disabledControlDeviceIds: [],
      lastKnownDeviceNames: {},
    });
    expect(settingsTesting.normalize({ remoteControlEnabled: 'true' })).toEqual({
      agentNetEnabled: true,
      agentNetOnlyEncrypted: false,
      remoteDesktopEnabled: false,
      remoteTerminalEnabled: false,
      remoteControlEnabled: false,
      keepAwake: false,
      revokedControllers: [],
      disabledControlDeviceIds: [],
      lastKnownDeviceNames: {},
    });
    expect(settingsTesting.normalize({ remoteControlEnabled: true })).toEqual({
      agentNetEnabled: true,
      agentNetOnlyEncrypted: false,
      remoteDesktopEnabled: false,
      remoteTerminalEnabled: false,
      remoteControlEnabled: true,
      keepAwake: false,
      revokedControllers: [],
      disabledControlDeviceIds: [],
      lastKnownDeviceNames: {},
    });
  });

  it('disabledControlDeviceIds 只保留非空去重字符串', () => {
    expect(
      settingsTesting.normalize({
        disabledControlDeviceIds: [' dev-1 ', 'dev-1', '', 42, 'dev-2'],
      }),
    ).toEqual({
      agentNetEnabled: true,
      agentNetOnlyEncrypted: false,
      remoteDesktopEnabled: false,
      remoteTerminalEnabled: false,
      remoteControlEnabled: false,
      keepAwake: false,
      revokedControllers: [],
      disabledControlDeviceIds: ['dev-1', 'dev-2'],
      lastKnownDeviceNames: {},
    });
  });

  it('lastKnownDeviceNames 只保留非空字符串名', () => {
    expect(
      settingsTesting.normalize({
        lastKnownDeviceNames: {
          'dev-1': ' MacBook Pro ',
          'dev-2': '',
          'dev-3': 123,
          '': 'No Id',
        },
      }),
    ).toEqual({
      agentNetEnabled: true,
      agentNetOnlyEncrypted: false,
      remoteDesktopEnabled: false,
      remoteTerminalEnabled: false,
      remoteControlEnabled: false,
      keepAwake: false,
      revokedControllers: [],
      disabledControlDeviceIds: [],
      lastKnownDeviceNames: { 'dev-1': 'MacBook Pro' },
    });
  });

  it('handleListDevices gives WOL the directory version only from complete fresh lists', async () => {
    const row = { deviceId: 'legacy-pc', name: 'Legacy', platform: 'win32', appVersion: '0.1.157', online: true, remoteControlEnabled: true, isSelf: false };
    __resetDeviceListCoalescingForTests();
    const complete = await handleListDevices(makeDeps({
      apiFetch: vi.fn(async () => ({ devices: [row] })) as unknown as DeviceLinkIpcDeps['apiFetch'],
    }));
    expect(readWolDirectorySnapshotForListResult(complete).devices.find((d) => d.deviceId === 'legacy-pc')?.appVersion).toBe('0.1.157');
    __resetDeviceListCoalescingForTests();
    const partial = await handleListDevices(makeDeps({
      apiFetch: vi.fn(async () => ({ partial: true, devices: [row] })) as unknown as DeviceLinkIpcDeps['apiFetch'],
    }));
    const partialRow = readWolDirectorySnapshotForListResult(partial).devices.find((d) => d.deviceId === 'legacy-pc');
    expect(partialRow?.online).toBe(true);
    expect(partialRow).not.toHaveProperty('appVersion');
  });

  it('handleListDevices preserves WOL profile on transient control-path unavailability and marks explicit online disable', async () => {
    const listedBatches: Array<readonly import('../device-link/wolServiceCore.js').WolAccountDevice[]> = [];
    const depsTransient = makeDeps({
      apiFetch: vi.fn(async () => ({
        devices: [
          { deviceId: 'self-mac', name: 'Self', platform: 'darwin', online: true, remoteControlEnabled: true, isSelf: true },
          { deviceId: 'target-pc', name: 'Target', platform: 'win32', online: true, remoteControlEnabled: true, isSelf: false },
        ],
      })) as unknown as DeviceLinkIpcDeps['apiFetch'],
      isPeerControlAvailable: () => false,
      onDevicesListed: (devices) => { listedBatches.push(devices); },
    });

    const uiTransient = await handleListDevices(depsTransient);
    expect(uiTransient.devices.find(d => d.deviceId === 'target-pc')?.remoteControlEnabled).toBe(false);
    expect(listedBatches).toHaveLength(1);
    expect(listedBatches[0]!.find(d => d.deviceId === 'target-pc')?.remoteControlExplicitlyDisabled).toBe(false);

    __resetDeviceListCoalescingForTests();
    const depsExplicitOff = makeDeps({
      apiFetch: vi.fn(async () => ({
        devices: [
          { deviceId: 'self-mac', name: 'Self', platform: 'darwin', online: true, remoteControlEnabled: true, isSelf: true },
          { deviceId: 'target-pc', name: 'Target', platform: 'win32', online: true, remoteControlEnabled: false, isSelf: false },
          { deviceId: 'offline-pc', name: 'Offline', platform: 'win32', online: false, remoteControlEnabled: false, isSelf: false },
        ],
      })) as unknown as DeviceLinkIpcDeps['apiFetch'],
      onDevicesListed: (devices) => { listedBatches.push(devices); },
    });

    await handleListDevices(depsExplicitOff);
    expect(listedBatches).toHaveLength(2);
    expect(listedBatches[1]!.find(d => d.deviceId === 'target-pc')?.remoteControlExplicitlyDisabled).toBe(true);
    expect(listedBatches[1]!.find(d => d.deviceId === 'offline-pc')?.remoteControlExplicitlyDisabled).toBe(false);

    __resetDeviceListCoalescingForTests();
    const depsPartial = makeDeps({
      apiFetch: vi.fn(async () => ({
        partial: true,
        devices: [
          { deviceId: 'self-mac', name: 'Self', platform: 'darwin', online: true, remoteControlEnabled: true, isSelf: true },
        ],
      })) as unknown as DeviceLinkIpcDeps['apiFetch'],
      onDevicesListed: (devices) => { listedBatches.push(devices); },
    });
    const partialResult = await handleListDevices(depsPartial);
    expect(listedBatches).toHaveLength(2);
    const partialSnapshot = readWolDirectorySnapshotForListResult(partialResult);
    expect(partialSnapshot.authoritative).toBe(false);
    const [{ createWolService }, osMod] = await Promise.all([
      import('../device-link/wolServiceCore.js'),
      import('node:os'),
    ]);
    const targetWol = createWolService({
      readPeerLinkIdentity: () => null,
      getUserDataDir: () => osMod.tmpdir(),
      getAccountScope: () => 'global:user-1',
      getSelfDeviceId: () => 'self-mac',
      listAccountDevices: async () => partialSnapshot,
      isRemotePowerControlEnabled: () => false,
      isControllerAuthorized: () => true,
      isProfileProxyAuthorized: (id) => id === 'proxy-pc',
      invokePeerWol: async () => { throw new Error('unused'); },
    });
    await expect(
      targetWol.handleRemoteRequest({ op: 'profile' }, 'proxy-pc', { controllerPlatform: 'darwin', isMobileController: false }),
    ).rejects.toThrow(/\[WOL_UNAVAILABLE\]/);

    __resetDeviceListCoalescingForTests();
    let resolveOldApiFetch!: (value: unknown) => void;
    let latestSeq = 0;
    const depsSuperseded = makeDeps({
      beginControllerDisplayNameDirectoryRefresh: () => ++latestSeq,
      isLatestControllerDisplayNameDirectoryRefresh: (seq) => seq === latestSeq,
      waitForNewerControllerDisplayNameDirectoryRefresh: async () => { },
      apiFetch: vi.fn(
        () => new Promise((resolve) => { resolveOldApiFetch = resolve; }),
      ) as unknown as DeviceLinkIpcDeps['apiFetch'],
      onDevicesListed: (devices) => { listedBatches.push(devices); },
    });
    const oldListPromise = handleListDevices(depsSuperseded);
    latestSeq += 1;
    resolveOldApiFetch({
      devices: [
        { deviceId: 'self-mac', name: 'Self', platform: 'darwin', online: true, remoteControlEnabled: true, isSelf: true },
      ],
    });
    const supersededResult = await oldListPromise;
    expect(listedBatches).toHaveLength(2);
    const supersededSnapshot = readWolDirectorySnapshotForListResult(supersededResult);
    expect(supersededSnapshot.authoritative).toBe(false);
    const targetWolSuperseded = createWolService({
      readPeerLinkIdentity: () => null,
      getUserDataDir: () => osMod.tmpdir(),
      getAccountScope: () => 'global:user-1',
      getSelfDeviceId: () => 'self-mac',
      listAccountDevices: async () => supersededSnapshot,
      isRemotePowerControlEnabled: () => false,
      isControllerAuthorized: () => true,
      isProfileProxyAuthorized: (id) => id === 'proxy-pc',
      invokePeerWol: async () => { throw new Error('unused'); },
    });
    await expect(
      targetWolSuperseded.handleRemoteRequest({ op: 'profile' }, 'proxy-pc', { controllerPlatform: 'darwin', isMobileController: false }),
    ).rejects.toThrow(/\[WOL_UNAVAILABLE\]/);

    __resetDeviceListCoalescingForTests();
    const [fsMod, pathMod, { createWolRegistryStore }, { runAuthoritativeBackgroundDirectoryRefresh }] = await Promise.all([
      import('node:fs'),
      import('node:path'),
      import('../device-link/wolRegistryStore.js'),
      import('../device-link/controllerPresenceDirectory.js'),
    ]);
    const wolTempDir = fsMod.mkdtempSync(pathMod.join(osMod.tmpdir(), 'cindy-ipc-bg-wol-'));
    try {
      let releaseFirstInFlight!: (value: unknown) => void;
      const bgWol = createWolService({
        readPeerLinkIdentity: () => null,
        getUserDataDir: () => wolTempDir,
        getAccountScope: () => 'global:user-1',
        getSelfDeviceId: () => 'self-mac',
        listAccountDevices: async () => [],
        isRemotePowerControlEnabled: () => false,
        invokePeerWol: (deviceId) => {
          if (deviceId === 'peer-first-inflight') {
            return new Promise((resolve) => { releaseFirstInFlight = resolve; });
          }
          return Promise.resolve({
            version: 1,
            interfaces: [{ mac: 'A4:83:E7:12:34:56', broadcastAddress: '192.168.1.255', subnetCidr: '192.168.1.0/24' }],
            remotePowerEnabled: false,
          });
        },
      });
      const freshReader = createWolRegistryStore({ getUserDataDir: () => wolTempDir });
      await bgWol.syncOnlinePeers([
        { deviceId: 'self-mac', online: true, platform: 'darwin', remoteControlEnabled: true, controlEnabled: true, isSelf: true },
        { deviceId: 'target-existing', online: true, platform: 'win32', remoteControlEnabled: true, controlEnabled: true, isSelf: false },
      ]);
      expect(freshReader.getDevice('global:user-1', 'target-existing')).not.toBeNull();

      const inFlightFirst = bgWol.syncOnlinePeers([
        { deviceId: 'self-mac', online: true, platform: 'darwin', remoteControlEnabled: true, controlEnabled: true, isSelf: true },
        { deviceId: 'target-existing', online: true, platform: 'win32', remoteControlEnabled: true, controlEnabled: true, isSelf: false },
        { deviceId: 'peer-first-inflight', online: true, platform: 'win32', remoteControlEnabled: true, controlEnabled: true, isSelf: false },
      ]);
      await Promise.resolve();
      await Promise.resolve();

      let resolveOldIpc!: (value: unknown) => void;
      let bgSeq = 0;
      let bgPromise: Promise<boolean> | null = null;
      const ipcListedAfterBg: unknown[] = [];
      const depsRace = makeDeps({
        beginControllerDisplayNameDirectoryRefresh: () => ++bgSeq,
        isLatestControllerDisplayNameDirectoryRefresh: (seq) => seq === bgSeq,
        waitForNewerControllerDisplayNameDirectoryRefresh: async () => { await bgPromise; },
        apiFetch: vi.fn(
          () => new Promise((resolve) => { resolveOldIpc = resolve; }),
        ) as unknown as DeviceLinkIpcDeps['apiFetch'],
        onDevicesListed: (devices) => {
          ipcListedAfterBg.push(devices);
          void bgWol.syncOnlinePeers(devices);
        },
      });
      const oldIpcPromise = handleListDevices(depsRace);

      const bgRefreshSeq = ++bgSeq;
      bgPromise = runAuthoritativeBackgroundDirectoryRefresh({
        fetchDirectory: async (): Promise<{
          devices: Array<{ deviceId: string; online?: boolean; platform?: string | null; remoteControlEnabled?: boolean }>;
        }> => ({ devices: [] }),
        getOwnerScope: () => 'directory-owner-a:0',
        isGenerationStale: () => false,
        isSuperseded: () => bgRefreshSeq !== bgSeq,
        isLinkOnline: () => true,
        onAuthoritativeResult: (result) => {
          void bgWol.syncOnlinePeers({
            authoritative: true,
            devices: (result.devices ?? []).map((d) => ({
              deviceId: d.deviceId,
              online: d.online === true,
              platform: d.platform ?? null,
              remoteControlEnabled: d.remoteControlEnabled === true,
              remoteControlExplicitlyDisabled: d.online === true && d.remoteControlEnabled === false,
              controlEnabled: true,
              isSelf: d.deviceId === 'self-mac',
            })),
          });
        },
      });
      expect(await bgPromise).toBe(true);
      expect(freshReader.getDevice('global:user-1', 'target-existing')).toBeNull();

      resolveOldIpc({
        devices: [
          { deviceId: 'self-mac', name: 'Self', platform: 'darwin', online: true, remoteControlEnabled: true, isSelf: true },
          { deviceId: 'target-existing', name: 'Existing', platform: 'win32', online: true, remoteControlEnabled: true, isSelf: false },
          { deviceId: 'peer-first-inflight', name: 'First', platform: 'win32', online: true, remoteControlEnabled: true, isSelf: false },
        ],
      });
      await oldIpcPromise;
      releaseFirstInFlight({
        version: 1,
        interfaces: [{ mac: 'A4:83:E7:12:34:99', broadcastAddress: '192.168.1.255', subnetCidr: '192.168.1.0/24' }],
        remotePowerEnabled: false,
      });
      await inFlightFirst;

      expect(ipcListedAfterBg).toHaveLength(0);
      expect(freshReader.getDevice('global:user-1', 'target-existing')).toBeNull();
      expect(freshReader.getDevice('global:user-1', 'peer-first-inflight')).toBeNull();

      const {
        applyControllerPresenceDirectorySnapshot,
        createControllerPresenceFreshnessTracker,
        markControllerPresenceFresh,
        resolveWolExplicitlyDisabledOnline,
      } = await import('../device-link/controllerPresenceDirectory.js');

      await bgWol.syncOnlinePeers([
        { deviceId: 'self-mac', online: true, platform: 'darwin', remoteControlEnabled: true, controlEnabled: true, isSelf: true },
        { deviceId: 'target-fresh', online: true, platform: 'win32', remoteControlEnabled: true, controlEnabled: true, isSelf: false },
      ]);
      expect(freshReader.getDevice('global:user-1', 'target-fresh')).not.toBeNull();

      const freshness = createControllerPresenceFreshnessTracker();
      const presenceRequestEpoch = freshness.epoch;
      const presenceState = new Map<string, { online: boolean; available: boolean; disabled: boolean }>();
      type BgRow = { deviceId: string; online?: boolean; platform?: string | null; remoteControlEnabled?: boolean };
      let resolveStaleBg!: (value: { devices?: BgRow[] }) => void;

      const staleBgPromise = runAuthoritativeBackgroundDirectoryRefresh({
        fetchDirectory: () => new Promise<{ devices?: BgRow[] }>((resolve) => { resolveStaleBg = resolve; }),
        getOwnerScope: () => 'directory-owner-a:0',
        isGenerationStale: () => false,
        isSuperseded: () => false,
        isLinkOnline: () => true,
        onAuthoritativeResult: (result, hasDeviceList) => {
          const appliedEvidence = new Map<string, { online: boolean; enabled?: boolean }>();
          applyControllerPresenceDirectorySnapshot({
            devices: result.devices ?? [],
            requestEpoch: presenceRequestEpoch,
            selfDeviceId: 'self-mac',
            freshness,
            getOnline: (id) => presenceState.get(id)?.online,
            setOnline: (id, online) => {
              const prev = presenceState.get(id) ?? { online, available: online, disabled: false };
              presenceState.set(id, { ...prev, online });
            },
            forgetOnline: (id) => { presenceState.delete(id); },
            setPlatform: () => {},
            setName: () => {},
            shouldNotifyPeerOnline: () => false,
            onPeerBecameOnline: () => {},
            onPeerControlEvidence: (id, ev) => { appliedEvidence.set(id, ev); },
          });
          if (!hasDeviceList || !Array.isArray(result.devices)) return;
          const wolDevices = result.devices.map((d) => {
            const presenceFresh = (freshness.epochByDevice.get(d.deviceId) ?? 0) > presenceRequestEpoch;
            const current = presenceState.get(d.deviceId);
            const evidence = appliedEvidence.get(d.deviceId);
            return {
              deviceId: d.deviceId,
              online: presenceFresh ? current?.online === true : evidence ? evidence.online : d.online === true,
              platform: d.platform ?? null,
              remoteControlEnabled: presenceFresh
                ? current?.online === true && current?.available === true && current?.disabled !== true
                : evidence
                  ? evidence.online && evidence.enabled === true
                  : d.remoteControlEnabled === true,
              remoteControlExplicitlyDisabled: resolveWolExplicitlyDisabledOnline({
                authoritative: true,
                presenceFresh,
                current,
                evidence,
                deviceOnline: d.online === true,
                deviceRemoteControlEnabled: d.remoteControlEnabled,
              }),
              controlEnabled: true,
              isSelf: d.deviceId === 'self-mac',
            };
          });
          void bgWol.syncOnlinePeers({ devices: wolDevices, authoritative: true });
        },
      });

      markControllerPresenceFresh(freshness, 'target-fresh');
      presenceState.set('target-fresh', { online: true, available: true, disabled: false });

      resolveStaleBg({
        devices: [
          { deviceId: 'self-mac', online: true, platform: 'darwin', remoteControlEnabled: true },
          { deviceId: 'target-fresh', online: true, platform: 'win32', remoteControlEnabled: false },
        ],
      });
      await staleBgPromise;
      expect(freshReader.getDevice('global:user-1', 'target-fresh')).not.toBeNull();

      for (const malformed of [{} as { devices?: never[] }, { devices: 'invalid' as unknown as never[] }]) {
        await runAuthoritativeBackgroundDirectoryRefresh({
          fetchDirectory: async () => malformed,
          getOwnerScope: () => 'directory-owner-a:0',
          isGenerationStale: () => false,
          isSuperseded: () => false,
          isLinkOnline: () => true,
          onAuthoritativeResult: (result, hasDeviceList) => {
            if (!hasDeviceList || !Array.isArray(result.devices)) return;
            void bgWol.syncOnlinePeers({ devices: [], authoritative: true });
          },
        });
        expect(freshReader.getDevice('global:user-1', 'target-fresh')).not.toBeNull();
      }

      await runAuthoritativeBackgroundDirectoryRefresh({
        fetchDirectory: async () => ({ devices: [] as Array<{ deviceId: string }> }),
        getOwnerScope: () => 'directory-owner-a:0',
        isGenerationStale: () => false,
        isSuperseded: () => false,
        isLinkOnline: () => true,
        onAuthoritativeResult: (result, hasDeviceList) => {
          if (!hasDeviceList || !Array.isArray(result.devices)) return;
          void bgWol.syncOnlinePeers({ devices: [], authoritative: true });
        },
      });
      expect(freshReader.getDevice('global:user-1', 'target-fresh')).toBeNull();
    } finally {
      fsMod.rmSync(wolTempDir, { recursive: true, force: true });
    }
  });

  it('preserves sleeping WOL profiles across self-hosted relay and encryptedOnly subsets while applying explicit per-device disables', async () => {
    const fsMod = await import('node:fs');
    const osMod = await import('node:os');
    const pathMod = await import('node:path');
    const { createWolRegistryStore } = await import('../device-link/wolRegistryStore.js');
    const { createWolService } = await import('../device-link/wolServiceCore.js');
    const wolTempDir = fsMod.mkdtempSync(pathMod.join(osMod.tmpdir(), 'cindy-ipc-wol-relay-scope-'));
    try {
      const seedStore = createWolRegistryStore({ getUserDataDir: () => wolTempDir });
      seedStore.upsertDevice('global:user-1', 'sleeping-official-pc', [
        { mac: 'A4:83:E7:44:55:66', broadcastAddress: '192.168.1.255', subnetCidr: '192.168.1.0/24' },
      ], undefined, { directoryScope: 'official' });
      seedStore.upsertDevice('global:user-1', 'relay-peer-disabled', [
        { mac: 'A4:83:E7:77:88:99', broadcastAddress: '192.168.1.255', subnetCidr: '192.168.1.0/24' },
      ]);

      let latestListResult: Awaited<ReturnType<typeof handleListDevices>> | null = null;
      const wolService = createWolService({
        readPeerLinkIdentity: () => null,
        getUserDataDir: () => wolTempDir,
        getAccountScope: () => 'global:user-1',
        getSelfDeviceId: () => 'self-mac',
        listAccountDevices: async () => (
          latestListResult
            ? readWolDirectorySnapshotForListResult(latestListResult)
            : { devices: [], authoritative: false }
        ),
        isRemotePowerControlEnabled: () => false,
        isControllerAuthorized: () => true,
        isProfileProxyAuthorized: (id) => id === 'sleeping-official-pc',
        invokePeerWol: async () => ({
          version: 1,
          interfaces: [],
          remotePowerEnabled: false,
        }),
        readNetworkInterfaces: () => ({
          en0: [{ address: '192.168.1.10', netmask: '255.255.255.0', family: 'IPv4', mac: '00:11:22:33:44:55', internal: false, cidr: '192.168.1.10/24' }],
        }),
      });
      const freshReader = createWolRegistryStore({ getUserDataDir: () => wolTempDir });

      __resetDeviceListCoalescingForTests();
      setSelfHostedRelaySource(() => ({
        relayId: 'private-lan', name: 'Private LAN', baseUrl: 'https://private-relay.example.invalid', role: 'member',
        credential: 'test', deviceId: 'self-mac', signingSeed: 'test', ownerPublicKey: 'test',
      }));
      try {
        const listedCalls: Array<{ accountAuthoritative?: boolean }> = [];
        latestListResult = await handleListDevices(makeDeps({
          apiFetch: vi.fn().mockResolvedValue({
            devices: [
              { deviceId: 'self-mac', name: 'Self', platform: 'darwin', appVersion: '1.0.0', lastSeenAt: '2026-04-17T00:00:00Z', online: true, busy: false, remoteControlEnabled: true, isSelf: true },
              { deviceId: 'relay-peer-disabled', name: 'Relay Peer', platform: 'win32', appVersion: '1.0.0', lastSeenAt: '2026-04-17T00:00:00Z', online: true, busy: false, remoteControlEnabled: false, isSelf: false },
            ],
          }),
          onDevicesListed: (devices, meta) => {
            listedCalls.push({ accountAuthoritative: meta?.accountAuthoritative });
            void wolService.syncOnlinePeers({
              devices,
              authoritative: meta?.accountAuthoritative === true,
              ...(meta?.directoryScope ? { directoryScope: meta.directoryScope } : {}),
            });
          },
        }));
        expect(listedCalls).toEqual([{ accountAuthoritative: false }]);
        expect(readWolDirectorySnapshotForListResult(latestListResult).authoritative).toBe(false);
        await Promise.resolve();
        await Promise.resolve();
        expect(freshReader.getDevice('global:user-1', 'sleeping-official-pc')).not.toBeNull();
        expect(freshReader.getDevice('global:user-1', 'relay-peer-disabled')).toBeNull();
        await expect(
          wolService.handleRemoteRequest({ version: 1, op: 'profile' }, 'sleeping-official-pc'),
        ).rejects.toThrow('[WOL_UNAVAILABLE]');
      } finally {
        setSelfHostedRelaySource(null);
      }

      __resetDeviceListCoalescingForTests();
      let encryptedMeta: { accountAuthoritative: boolean; directoryScope?: string } | undefined;
      latestListResult = await handleListDevices(makeDeps({
        apiFetch: vi.fn().mockResolvedValue({
          encryptedOnly: true,
          devices: [
            { deviceId: 'self-mac', name: 'Self', platform: 'darwin', appVersion: '1.0.0', lastSeenAt: '2026-04-17T00:00:00Z', online: true, busy: false, remoteControlEnabled: true, isSelf: true },
          ],
        }),
        onDevicesListed: (devices, meta) => {
          encryptedMeta = meta;
          void wolService.syncOnlinePeers({
            devices,
            authoritative: meta?.accountAuthoritative === true,
            ...(meta?.directoryScope ? { directoryScope: meta.directoryScope } : {}),
          });
        },
      }));
      expect(encryptedMeta).toEqual({ accountAuthoritative: false });
      expect(readWolDirectorySnapshotForListResult(latestListResult).authoritative).toBe(false);
      await Promise.resolve();
      expect(freshReader.getDevice('global:user-1', 'sleeping-official-pc')).not.toBeNull();

      __resetDeviceListCoalescingForTests();
      let officialMeta: { accountAuthoritative: boolean; directoryScope?: string } | undefined;
      latestListResult = await handleListDevices(makeDeps({
        apiFetch: vi.fn().mockResolvedValue({
          devices: [
            { deviceId: 'self-mac', name: 'Self', platform: 'darwin', appVersion: '1.0.0', lastSeenAt: '2026-04-17T00:00:00Z', online: true, busy: false, remoteControlEnabled: true, isSelf: true },
          ],
        }),
        onDevicesListed: (devices, meta) => {
          officialMeta = meta;
          void wolService.syncOnlinePeers({
            devices,
            authoritative: meta?.accountAuthoritative === true,
            ...(meta?.directoryScope ? { directoryScope: meta.directoryScope } : {}),
          });
        },
      }));
      expect(officialMeta).toEqual({ accountAuthoritative: true, directoryScope: 'official' });
      expect(readWolDirectorySnapshotForListResult(latestListResult).authoritative).toBe(true);
      await Promise.resolve();
      expect(freshReader.getDevice('global:user-1', 'sleeping-official-pc')).toBeNull();
    } finally {
      fsMod.rmSync(wolTempDir, { recursive: true, force: true });
    }
  });

  it('preserves self-hosted-only sleeping WOL profile across switching to official relay and back, and wakes it', async () => {
    const fsMod = await import('node:fs');
    const osMod = await import('node:os');
    const pathMod = await import('node:path');
    const { createWolRegistryStore } = await import('../device-link/wolRegistryStore.js');
    const { createWolService } = await import('../device-link/wolServiceCore.js');
    const wolTempDir = fsMod.mkdtempSync(pathMod.join(osMod.tmpdir(), 'cindy-ipc-wol-roundtrip-'));
    try {
      let latestListResult: Awaited<ReturnType<typeof handleListDevices>> | null = null;
      const sentPackets: Array<{ broadcast: string; port: number; bytes: number }> = [];
      const wolService = createWolService({
        readPeerLinkIdentity: () => null,
        getUserDataDir: () => wolTempDir,
        getAccountScope: () => 'global:user-1',
        getSelfDeviceId: () => 'self-mac',
        listAccountDevices: async () => (
          latestListResult
            ? readWolDirectorySnapshotForListResult(latestListResult)
            : { devices: [], authoritative: false }
        ),
        isRemotePowerControlEnabled: () => false,
        isControllerAuthorized: () => true,
        isProfileProxyAuthorized: () => true,
        invokePeerWol: async (peerId, req) => {
          if (peerId === 'self-hosted-only-pc' && req.op === 'profile') {
            return {
              version: 1,
              interfaces: [{ mac: 'A4:83:E7:AA:BB:CC', broadcastAddress: '192.168.1.255', subnetCidr: '192.168.1.0/24' }],
              remotePowerEnabled: false,
            };
          }
          throw new Error('unexpected invokePeerWol');
        },
        readNetworkInterfaces: () => ({
          en0: [{ address: '192.168.1.10', netmask: '255.255.255.0', family: 'IPv4', mac: '00:11:22:33:44:55', internal: false, cidr: '192.168.1.10/24' }],
        }),
        sendUdpPacket: async (packet, broadcast, port, beforeSend) => {
          beforeSend?.();
          sentPackets.push({ broadcast, port, bytes: packet.length });
        },
      });
      const freshReader = createWolRegistryStore({ getUserDataDir: () => wolTempDir });
      const privateRelayConfig = {
        relayId: 'private-office',
        name: 'Private Office',
        baseUrl: 'https://private-office.example.invalid',
        role: 'member' as const,
        credential: 'test',
        deviceId: 'self-mac',
        signingSeed: 'test',
        ownerPublicKey: 'test',
      };

      const syncTasks: Array<Promise<void>> = [];
      const runList = (devices: Array<Record<string, unknown>>) => handleListDevices(makeDeps({
        apiFetch: vi.fn().mockResolvedValue({ devices }),
        onDevicesListed: (wolDevices, meta) => {
          syncTasks.push(wolService.syncOnlinePeers({
            devices: wolDevices,
            authoritative: meta?.accountAuthoritative === true,
            ...(meta?.directoryScope ? { directoryScope: meta.directoryScope } : {}),
          }));
        },
      }));

      __resetDeviceListCoalescingForTests();
      setSelfHostedRelaySource(() => privateRelayConfig);
      try {
        latestListResult = await runList([
          { deviceId: 'self-mac', name: 'Self', platform: 'darwin', appVersion: '1.0.0', lastSeenAt: '2026-04-17T00:00:00Z', online: true, busy: false, remoteControlEnabled: true, isSelf: true },
          { deviceId: 'self-hosted-only-pc', name: 'Office PC', platform: 'win32', appVersion: '1.0.0', lastSeenAt: '2026-04-17T00:00:00Z', online: true, busy: false, remoteControlEnabled: true, isSelf: false },
        ]);
        await Promise.all(syncTasks.splice(0));
        const storedAfterCollect = freshReader.getDevice('global:user-1', 'self-hosted-only-pc');
        expect(storedAfterCollect?.interfaces[0]?.mac).toBe('A4:83:E7:AA:BB:CC');
        expect(storedAfterCollect?.directoryScopes?.[0]).toMatch(/^relay:/);
      } finally {
        setSelfHostedRelaySource(null);
      }

      __resetDeviceListCoalescingForTests();
      latestListResult = await runList([
        { deviceId: 'self-mac', name: 'Self', platform: 'darwin', appVersion: '1.0.0', lastSeenAt: '2026-04-17T00:00:00Z', online: true, busy: false, remoteControlEnabled: true, isSelf: true },
      ]);
      await Promise.all(syncTasks.splice(0));
      expect(readWolDirectorySnapshotForListResult(latestListResult).authoritative).toBe(true);
      expect(freshReader.getDevice('global:user-1', 'self-hosted-only-pc')).not.toBeNull();

      __resetDeviceListCoalescingForTests();
      setSelfHostedRelaySource(() => privateRelayConfig);
      try {
        latestListResult = await runList([
          { deviceId: 'self-mac', name: 'Self', platform: 'darwin', appVersion: '1.0.0', lastSeenAt: '2026-04-17T00:00:00Z', online: true, busy: false, remoteControlEnabled: true, isSelf: true },
          { deviceId: 'self-hosted-only-pc', name: 'Office PC', platform: 'win32', appVersion: '1.0.0', lastSeenAt: '2026-04-17T00:00:00Z', online: false, busy: false, remoteControlEnabled: true, isSelf: false },
        ]);
        await Promise.all(syncTasks.splice(0));
        const wakeReply = await wolService.executeLocalWake('self-hosted-only-pc', 'controller-ios');
        expect(wakeReply.alreadyOnline).toBe(false);
        expect(wakeReply.packetsSent).toBe(1);
        expect(sentPackets).toEqual([{ broadcast: '192.168.1.255', port: 9, bytes: 102 }]);

        __resetDeviceListCoalescingForTests();
        latestListResult = await runList([
          { deviceId: 'self-mac', name: 'Self', platform: 'darwin', appVersion: '1.0.0', lastSeenAt: '2026-04-17T00:00:00Z', online: true, busy: false, remoteControlEnabled: true, isSelf: true },
        ]);
        await Promise.all(syncTasks.splice(0));
        expect(freshReader.getDevice('global:user-1', 'self-hosted-only-pc')).toBeNull();
      } finally {
        setSelfHostedRelaySource(null);
      }
    } finally {
      fsMod.rmSync(wolTempDir, { recursive: true, force: true });
    }
  });

  it('preserves absence error codes across Desktop onDevicesListed callback order and cancels wakes admitted by partial IPC snapshots', async () => {
    const fsMod = await import('node:fs');
    const osMod = await import('node:os');
    const pathMod = await import('node:path');
    const { createWolRegistryStore } = await import('../device-link/wolRegistryStore.js');
    const { createWolService } = await import('../device-link/wolServiceCore.js');
    const wolTempDir = fsMod.mkdtempSync(pathMod.join(osMod.tmpdir(), 'cindy-ipc-wol-callback-order-'));
    try {
      const seedStore = createWolRegistryStore({ getUserDataDir: () => wolTempDir });
      seedStore.upsertDevice('global:user-1', 'target-pc', [
        { mac: 'A4:83:E7:12:34:56', broadcastAddress: '192.168.1.255', subnetCidr: '192.168.1.0/24' },
      ], undefined, { directoryScope: 'relay:other-private' });

      let nextApiResponse: { devices: Array<Record<string, unknown>>; partial?: boolean } = { devices: [] };
      let suspendNextUdp = false;
      let markUdpEntered!: () => void;
      const udpEntered = new Promise<void>((resolve) => {
        markUdpEntered = resolve;
      });
      let releaseUdpSend!: () => void;
      let packetsSent = 0;

      const listViaDesktopIpc = async () => {
        __resetDeviceListCoalescingForTests();
        const listed = await handleListDevices(makeDeps({
          apiFetch: vi.fn().mockResolvedValue(nextApiResponse),
          onDevicesListed: (wolDevices, meta) => {
            void wolService.syncOnlinePeers({
              devices: wolDevices,
              authoritative: meta?.accountAuthoritative === true,
              ...(meta?.directoryScope ? { directoryScope: meta.directoryScope } : {}),
            });
          },
        }));
        return readWolDirectorySnapshotForListResult(listed);
      };

      const wolService = createWolService({
        readPeerLinkIdentity: () => null,
        getUserDataDir: () => wolTempDir,
        getAccountScope: () => 'global:user-1',
        getSelfDeviceId: () => 'self-mac',
        listAccountDevices: listViaDesktopIpc,
        isRemotePowerControlEnabled: () => false,
        isControllerAuthorized: () => true,
        isProfileProxyAuthorized: () => true,
        invokePeerWol: async () => ({ version: 1, interfaces: [], remotePowerEnabled: false }),
        readNetworkInterfaces: () => ({
          en0: [{ address: '192.168.1.10', netmask: '255.255.255.0', family: 'IPv4', mac: '00:11:22:33:44:55', internal: false, cidr: '192.168.1.10/24' }],
        }),
        sendUdpPacket: async (_packet, _broadcast, _port, beforeSend) => {
          if (suspendNextUdp) {
            suspendNextUdp = false;
            markUdpEntered();
            await new Promise<void>((resolve) => {
              releaseUdpSend = resolve;
            });
          }
          beforeSend?.();
          packetsSent += 1;
        },
      });

      nextApiResponse = { devices: [] };
      await expect(
        wolService.executeLocalWake('target-pc', 'controller-ios'),
      ).rejects.toThrow('[WOL_TARGET_NOT_REGISTERED]');

      setSelfHostedRelaySource(() => ({
        relayId: 'private-empty',
        name: 'Private Empty',
        baseUrl: 'https://private-empty.example.invalid',
        role: 'member',
        credential: 'test',
        deviceId: 'self-mac',
        signingSeed: 'test',
        ownerPublicKey: 'test',
      }));
      try {
        nextApiResponse = { devices: [] };
        await expect(
          wolService.executeLocalWake('target-pc', 'controller-ios'),
        ).rejects.toThrow('[WOL_UNAVAILABLE]');
      } finally {
        setSelfHostedRelaySource(null);
      }

      nextApiResponse = {
        partial: true,
        devices: [
          { deviceId: 'self-mac', name: 'Self', platform: 'darwin', appVersion: '1.0.0', lastSeenAt: '2026-04-17T00:00:00Z', online: true, busy: false, remoteControlEnabled: true, isSelf: true },
          { deviceId: 'target-pc', name: 'Target PC', platform: 'win32', appVersion: '1.0.0', lastSeenAt: '2026-04-17T00:00:00Z', online: false, busy: false, remoteControlEnabled: true, isSelf: false },
        ],
      };
      suspendNextUdp = true;
      const wakeFromPartial = wolService.executeLocalWake('target-pc', 'controller-ios');
      await udpEntered;

      nextApiResponse = { devices: [] };
      const completeOfficialSnapshot = await listViaDesktopIpc();
      expect(completeOfficialSnapshot.authoritative).toBe(true);
      expect(seedStore.getDevice('global:user-1', 'target-pc')?.directoryScopes).toEqual(['relay:other-private']);

      releaseUdpSend();
      await expect(wakeFromPartial).rejects.toThrow('[WOL_TARGET_UNKNOWN]');
      expect(packetsSent).toBe(0);
    } finally {
      fsMod.rmSync(wolTempDir, { recursive: true, force: true });
    }
  });

  it('handleInvoke + handleCloseLink: forwards closeToken and rejects stale optionalReadProbe follower across closeEpoch', async () => {
    let closeEpoch = 0;
    const closeLink = vi.fn((_deviceId: string, _closeToken?: string) => ++closeEpoch);
    const invoke = vi.fn(async (_deviceId: string, _channel: string, _args: unknown[], opts?: { preSend?: () => void }) => {
      opts?.preSend?.();
      return { ok: true as const, result: { epoch: closeEpoch } };
    });
    const { createOptionalReadProbeFence } = await import('../device-link/optionalReadProbeFence');
    const fence = createOptionalReadProbeFence(() => closeEpoch);
    const deps = makeDeps({
      closeLink,
      invoke,
      getCloseEpoch: () => closeEpoch,
      admitOptionalReadProbe: (deviceId, scheduling) => fence.admit(1, deviceId, scheduling),
    });

    await expect(
      handleInvoke(deps, 'peer-1', 'local-db:history:query', [], {
        optionalReadProbe: { token: 'win-b:1' },
      }),
    ).resolves.toEqual({ epoch: 0 });
    expect(invoke).toHaveBeenCalledTimes(1);

    expect(handleCloseLink(deps, 'peer-1', 'win-a:c:1')).toEqual({ ok: true, closeEpoch: 1 });
    expect(closeLink).toHaveBeenCalledWith('peer-1', 'win-a:c:1');

    await expect(
      handleInvoke(deps, 'peer-1', 'local-db:history:query', [], {
        optionalReadProbe: { followToken: 'win-b:1' },
      }),
    ).rejects.toThrow('[DEVICE_LINK_NOT_CONNECTED]');
    expect(invoke).toHaveBeenCalledTimes(1);
  });
});
