/**
 * device-link IPC handler 业务体单测(内存 harness 直接调 handler body,不起 Electron)。
 * 覆盖:参数校验、ServerApiError → IpcError 映射、settings normalize。
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { ProviderView } from '@cindy/model-providers';
import { createProviderGroupDirectory } from '../provider-group/directory';
import { onProviderDirectoryDenied } from '../device-link/providerMetadataContinuity.js';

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

// 中转身份:限流期限按它分桶(官方中转与自建中转是各自独立的限流桶)。
const relayScope = vi.hoisted(() => ({ baseUrl: 'https://relay-a.test.invalid' }));
vi.mock('../device-link/deviceLinkApi.desktop.js', () => ({
  deviceLinkApiFetch: vi.fn(),
  resolveDeviceLinkApiBase: () => relayScope.baseUrl,
}));

// Transport windows are outside this in-memory IPC handler harness.
vi.mock('../device-link/filePeer', () => ({
  tryUploadPeerAttachment: vi.fn(async () => null),
}));

// electron / serverApiClient / device-link host 全部替换为测试替身,
// 只测 handler 纯函数体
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
      // 与真身一致:真正服务了这次响应的 base URL(见 serverApiClient)。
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
  handleRevoke,
  handleRestore,
  retryUnsubscribeAfterWindowGone,
  type DeviceLinkIpcDeps,
} from '../device-link/ipc';
import { DeviceLinkError, PLUGIN_OAUTH_CHANNEL, PLUGIN_SECRET_LOCAL_CHANNEL } from '@cindy/device-link';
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
  it.each([PLUGIN_OAUTH_CHANNEL, PLUGIN_SECRET_LOCAL_CHANNEL])('never forwards %s from the generic Renderer tunnel', async channel => {
    const deps = makeDeps();
    await expect(handleInvoke(deps, 'cloud', channel, [{ op: 'capabilities' }])).rejects.toThrow('PERMISSION_DENIED');
    expect(deps.invoke).not.toHaveBeenCalled();
  });
  beforeEach(() => {
    refcountTesting.reset(); // 多窗口订阅引用计数:每个用例独立
    capabilities.canUseDeviceLink = true;
    metadataOwner.key = 'directory-owner-a';
    metadataOwner.generation = 0;
    __resetDeviceListCoalescingForTests(); // /devices 合并窗口:不让上一用例的在途请求漏到下一个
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

  it('getState: local/signed-out sessions only expose keepAwake', () => {
    capabilities.canUseDeviceLink = false;
    const deps = makeDeps({
      getState: () => ({
        remoteControlEnabled: true,
        keepAwake: true,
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
      }),
    });

    expect(handleGetState(deps)).toEqual({
      remoteControlEnabled: false,
      remoteTerminalEnabled: false,
      keepAwake: true,
      linkStatus: 'stopped',
      connectionIssue: null,
      standby: false,
      controlledBy: [],
      revokedControllers: [],
      disabledControlDeviceIds: [],
      unresponsiveDeviceIds: [],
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

    // 关闭开关的正向路径:透传 false + 返回 { keepAwake: false }
    await expect(handleSetKeepAwake(deps, false)).resolves.toEqual({ keepAwake: false });
    expect(deps.setKeepAwake).toHaveBeenCalledWith(false);

    await expect(handleSetKeepAwake(deps, 'yes')).rejects.toThrowError(/\[INVALID_PARAMS\]/);
    await expect(handleSetKeepAwake(deps, undefined)).rejects.toThrowError(/\[INVALID_PARAMS\]/);
  });

  // 「重新加入」(2026-11-23):设置页只凭 IPC code 告诉用户为什么没能回来(旧服务端 → 退出后重新登录;
  // 「仅使用 Agent-Net」而 Agent-Net 没回来 → 先关掉它),其余失败不把内部原因带给界面。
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

  // 启动 / 重连时侧栏、切换栏、设置页、main 在同一拍里各发一次 /devices。同一在途请求
  // 300ms 内的后来者共用它(目录快照是同一时刻的);请求结束后的新调用才再次发请求。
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

  // PR #15182: a complete encrypted-only snapshot covers a transport subset.
  it('does not mark the encrypted-only directory as an account directory', async () => {
    __resetDeviceListCoalescingForTests();
    const apiFetch = vi.fn().mockResolvedValue({ devices: [], encryptedOnly: true });
    const result = await handleListDevices(makeDeps({ apiFetch }));
    expect(result.accountDirectory).toBeUndefined();
    expect(result.partial).toBeUndefined();
  });

  // PR #15182: a successful private directory only proves membership of that relay.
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

  // A directory read that consumes its whole display window (sleep / clock jump
  // / one clock crossing) returns remainingMs 0. That is an expired source, not
  // an old endpoint without a stamp: the field must survive so the consumer can
  // retire the rows instead of showing them as an unlimited legacy directory.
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

  // Review (#8381): a refresh issued right after a rename / delete must not join a list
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

  // 目录读要有期限:serverApiFetch 默认不超时,挂死的一条读会让每次重读都再开一条。
  // 限流期限要带给调用方:否则渲染进程的退避会在限流窗口里继续追问,延长限流。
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
      // 调用方的期限信号:把「fetch + 401 之后的共享登录刷新 + 重试」一起框住。
      signal: expect.any(AbortSignal),
    });
    const limited = await handleListDevices(deps);
    expect(limited).toMatchObject({ stale: true });
    expect(limited.retryAtMs).toBe(retryAt);
  });

  // 冷启动(没有旧快照可沿用)时,限流窗口里的每次追问都会让服务端把窗口重新推后。
  // 期限按 owner 记在 main 侧:窗口内的物理读一律不发,只回一个暂时性失败。
  it('listDevices:限流窗口内不再发物理读,冷启动也不一路追问', async () => {
    __resetDeviceListCoalescingForTests();
    const retryAt = Date.now() + 60_000;
    const apiFetch = vi.fn()
      .mockRejectedValueOnce(new ServerApiError('UNAVAILABLE', 429, 'rate limited', retryAt));
    const deps = makeDeps({ apiFetch });
    try {
      // 第一次读撞上限流:没有旧快照可沿用,这次读以失败告终,期限记进共享账本。
      await expect(handleListDevices(deps)).rejects.toThrow(/rate limited/);
      expect(apiFetch).toHaveBeenCalledTimes(1);
      // 「窗口内不再发物理读」由路由层的共享闸门负责(deviceLinkApi.test.ts 的
      // directory cooldown gate),不在 IPC 预检里拦:预检挡在路由之前会把 V2 那一腿
      // 一起挡掉(Codex review #9360)。这里的 apiFetch 是路由层的替身,所以第二次读
      // 仍然到达它 —— 判据是「IPC 不再自己短路」。
      await expect(handleListDevices(deps)).rejects.toThrow();
      expect(apiFetch).toHaveBeenCalledTimes(2);
    } finally {
      // 限流期限是模块级状态:留给下一个用例就等于替它限流。
      __resetDeviceListCoalescingForTests();
    }
  });

  // 限流期限按**中转**分桶:官方中转与自建中转是各自独立的限流桶。同一账号换中转
  // 之后,上一个中转给的期限不该拦住新中转上的第一次读 —— 否则换中转之后目录一直读
  // 不出去,恢复被一个已经无关的期限拖住(Codex review #9360)。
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
      // 换中转:新的限流桶,期限记在旧中转上,新中转立刻发物理读。
      relayScope.baseUrl = 'https://relay-b.test.invalid';
      await expect(handleListDevices(deps)).resolves.toMatchObject({ devices: [] });
      expect(apiFetch).toHaveBeenCalledTimes(2);
    } finally {
      relayScope.baseUrl = 'https://relay-a.test.invalid';
      __resetDeviceListCoalescingForTests();
    }
  });

  // 每个中转桶的期限要**各自留着**:中转 A → B → A 来回切时,只留最后一个桶的话,A 的
  // 期限会被 B 覆盖,切回 A 之后就在 A 仍然有效的限流窗口里又发了一次物理读
  // (Codex review #9360)。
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
      // 换到中转 B:B 是另一个限流桶,立刻发物理读,并记下 B 自己的期限。
      relayScope.baseUrl = 'https://relay-b.test.invalid';
      await expect(handleListDevices(deps)).rejects.toThrow(/rate limited/);
      expect(apiFetch).toHaveBeenCalledTimes(2);
      // 切回中转 A 再撞一次更新的期限:A 的桶必须还在(没有被 B 覆盖),新期限落在 A 上。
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

  // 限流期限要记在**真正服务了这次响应**的身份上:401 之后的共享刷新可能把会话换到
  // 另一个区域 / 中转,那条重试是往新的端点发的。记在进请求时的身份上,新端点那个桶里
  // 就没有冷却,下一次读直接撞进同一个限流窗口(Codex review #9360)。
  it('listDevices:限流期限记在真正服务了这次响应的那个中转上', async () => {
    __resetDeviceListCoalescingForTests();
    relayScope.baseUrl = 'https://relay-a.test.invalid';
    const retryAt = Date.now() + 60_000;
    const apiFetch = vi.fn(async () => {
      // 401 之后的共享刷新把这次重试送到了另一个中转:服务这次响应的是新中转。
      relayScope.baseUrl = 'https://relay-b.test.invalid';
      throw new ServerApiError('UNAVAILABLE', 429, 'rate limited', retryAt, 'https://relay-b.test.invalid');
    });
    const deps = makeDeps({ apiFetch });
    try {
      await expect(handleListDevices(deps)).rejects.toThrow(/rate limited/);
      expect(apiFetch).toHaveBeenCalledTimes(1);
      // 期限记在真正服务了这次响应的新中转上,发起时的旧中转桶是干净的。
      // (窗口内不再发物理读由路由层闸门负责,见 deviceLinkApi.test.ts。)
      expect(directoryRetryDeadline('directory-owner-a', 'https://relay-b.test.invalid')).toBe(retryAt);
      expect(directoryRetryDeadline('directory-owner-a', 'https://relay-a.test.invalid')).toBe(0);
    } finally {
      relayScope.baseUrl = 'https://relay-a.test.invalid';
      __resetDeviceListCoalescingForTests();
    }
  });

  // 反过来:用户**换了中转**之后,在途的那条请求仍然是旧线路发出去的(自建中转的 baseUrl
  // 在发起时就定住了)。它迟到的 429 期限属于旧线路 —— 读全局会把期限记到新线路上,把
  // 没限流的新中转也限住;两个中转是各自独立的限流桶(Codex review #9360)。
  it('listDevices:换中转后在途请求的限流期限仍记在发起它的那个中转上', async () => {
    __resetDeviceListCoalescingForTests();
    relayScope.baseUrl = 'https://relay-a.test.invalid';
    const retryAt = Date.now() + 60_000;
    const apiFetch = vi.fn()
      .mockImplementationOnce(async () => {
        // 请求发出去之后用户切了中转;在途请求的响应(错误没携带服务方身份时)只能
        // 退回发起它时的线路,不能读全局。
        relayScope.baseUrl = 'https://relay-b.test.invalid';
        throw new ServerApiError('UNAVAILABLE', 429, 'rate limited', retryAt);
      })
      .mockResolvedValue({ devices: [] });
    const deps = makeDeps({ apiFetch });
    try {
      await expect(handleListDevices(deps)).rejects.toThrow(/rate limited/);
      expect(apiFetch).toHaveBeenCalledTimes(1);
      // 期限记在发起它的旧中转 A 上,当前中转 B 的桶是干净的。
      expect(directoryRetryDeadline('directory-owner-a', 'https://relay-a.test.invalid')).toBe(retryAt);
      expect(directoryRetryDeadline('directory-owner-a', 'https://relay-b.test.invalid')).toBe(0);
      // B 的桶干净:立刻发物理读。
      await expect(handleListDevices(deps)).resolves.toMatchObject({ devices: [] });
      expect(apiFetch).toHaveBeenCalledTimes(2);
    } finally {
      relayScope.baseUrl = 'https://relay-a.test.invalid';
      __resetDeviceListCoalescingForTests();
    }
  });

  // 两条目录读同时在途:先发的那条先撞上限流记下期限,后发的那条随后才成功。成功只证明
  // 「服务端处理**我这次**请求时没在限流」,不证明它之后没有 —— 无条件清掉会把并发请求
  // 刚记下的期限一起抹掉,下一次读直接撞进限流窗口,把窗口越推越远
  // (Codex review #9360「Preserve cooldowns newer than the completing request」)。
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
      // 两次调用间隔要超过合并窗口(否则会共用同一在途请求):前两拍 Date.now 分别是
      // 第一次的 startedAt 与第二次的合并检查。
      vi.spyOn(Date, 'now').mockReturnValueOnce(0).mockReturnValueOnce(1_000);
      const older = handleListDevices(deps);
      const newer = handleListDevices(deps);
      expect(settles).toHaveLength(2);

      // 先发的那条先撞上限流:期限在后发那条**已经发出之后**才被记下。
      settles[0].reject(new ServerApiError('UNAVAILABLE', 429, 'rate limited', retryAt));
      settles[1].resolve({ devices: [{ deviceId: 'dev-1', name: 'Host.local', online: true }] });
      await expect(newer).resolves.toMatchObject({ devices: [{ name: 'Host.local' }] });
      // 旧响应跟随新结果(既有的让位规则),不会自己再走一遍收尾。
      await expect(older).resolves.toMatchObject({ devices: [{ name: 'Host.local' }] });

      // 期限还在:后发那条的成功只清掉它发起之前的期限,并发请求刚记下的不动。
      // (窗口内不再发物理读由路由层闸门负责;这里 apiFetch 是替身,判据直接看账本。)
      expect(directoryRetryDeadline('directory-owner-a', 'https://relay-a.test.invalid')).toBe(retryAt);
    } finally {
      vi.restoreAllMocks();
      __resetDeviceListCoalescingForTests();
    }
  });

  // 账号在请求在途时换过:那次响应已经不算数(then 分支也会拒),它的限流期限**整个丢弃**
  // —— 记到新账号头上会让新账号的第一次目录读被一个它从没见过的期限拦住
  // (Codex review #9360)。
  it('listDevices:在途请求返回时账号已换,限流期限整个丢弃', async () => {
    __resetDeviceListCoalescingForTests();
    const retryAt = Date.now() + 60_000;
    const apiFetch = vi.fn()
      .mockImplementationOnce(async () => {
        // 请求发出去之后换了账号。
        metadataOwner.key = 'directory-owner-b';
        throw new ServerApiError('UNAVAILABLE', 429, 'rate limited', retryAt);
      })
      .mockResolvedValue({ devices: [] });
    const deps = makeDeps({ apiFetch });
    try {
      // 在途期间账号已换:这次响应不算数,读以「账号已换」收口。
      await expect(handleListDevices(deps)).rejects.toThrow(/account changed/);
      expect(apiFetch).toHaveBeenCalledTimes(1);
      // 新账号的桶里不该有任何冷却:第一次读立刻发物理读。
      await expect(handleListDevices(deps)).resolves.toMatchObject({ devices: [] });
      expect(apiFetch).toHaveBeenCalledTimes(2);
    } finally {
      metadataOwner.key = 'directory-owner-a';
      __resetDeviceListCoalescingForTests();
    }
  });

  // 测试价值
  // - 生产入口与可观察结果:`handleListDevices` 的限流预检(窗口内不发物理读)——
  //   同账号只 bump 会话代次(projection 修复 / 同账号重登)之后,未过期的期限必须
  //   仍然拦得住,`apiFetch` 不再被调用。
  // - Bug/规则依据:Codex review #9360「Keep cooldown keys stable across same-owner
  //   generations」—— 桶键按 `activeOwnerScopeKey()`(含代次)记时,同 owner 的
  //   generation bump 会让旧期限不可达,另一个 `/devices` 读者直接撞进同一个服务端
  //   限流窗口,把窗口越推越远。
  // - 现有覆盖缺口:既有用例只覆盖换账号(整个身份换掉)与换中转,没覆盖「同账号、
  //   只 bump 代次」这条 recovery 路径。
  // - 最小失败输入:先撞一次 429 记下期限,再把 `metadataOwner.generation` +1(账号不变)。
  // - tier:unit(内存 harness + 假计时无关的墙钟期限)。
  it('listDevices:同账号只 bump 代次后,限流期限仍然拦得住', async () => {
    __resetDeviceListCoalescingForTests();
    const retryAt = Date.now() + 60_000;
    const apiFetch = vi.fn()
      .mockRejectedValueOnce(new ServerApiError('UNAVAILABLE', 429, 'rate limited', retryAt))
      .mockResolvedValue({ devices: [] });
    const deps = makeDeps({ apiFetch });
    try {
      // 第一次读撞上限流:期限记进共享账本。
      await expect(handleListDevices(deps)).rejects.toThrow(/rate limited/);
      expect(apiFetch).toHaveBeenCalledTimes(1);
      // 同账号只 bump 代次:服务端的限流桶没变,期限仍按账号成员记在同一个桶里。
      metadataOwner.generation += 1;
      expect(directoryRetryDeadline('directory-owner-a', relayScope.baseUrl)).toBe(retryAt);
    } finally {
      metadataOwner.generation = 0;
      metadataOwner.key = 'directory-owner-a';
      __resetDeviceListCoalescingForTests();
    }
  });

  // 目录读要有**总期限**:timeoutMs 只管单次 fetch,401 之后的共享登录刷新不在它里面
  // (官方端点的刷新端点是轮换的,timeoutMs: 0 = 不超时)—— 一次目录读可以无限期挂着,
  // 渲染侧的退避每轮都再开一条等待,越挂越多。调用方的期限信号把整条链路框住。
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
      // 8 秒期限到点:整条读(含 401 之后的共享登录刷新等待)一起收口。
      await vi.advanceTimersByTimeAsync(9_000);
      // 超时是**暂时性**失败:statusCode 0 = 连不上,不是权威拒绝(旧快照仍可用)。
      await expect(pending).rejects.toThrow(/设备目录读取超时/);
    } finally {
      vi.useRealTimers();
      __resetDeviceListCoalescingForTests();
    }
  });

  // 测试价值
  // - 生产入口与可观察结果:`handleListDevices` 在「响应头已到、正文卡到总期限」时,
  //   已知的非 OK 状态必须原样进到目录失效广播(`onProviderDirectoryDenied`)——
  //   401 必须触发,200 卡住只按暂时性失败走、不触发。
  // - Bug/规则依据:Codex review #9360「Preserve terminal status across response-body
  //   timeouts」—— 状态被归一成 0 后 `MetadataContinuityReader.onDenied` 看不到 401/403,
  //   缓存目录不失效,渲染侧新加的退避带着旧快照每 5–60 秒重试那个端点。
  // - 现有覆盖缺口:上面的超时用例的 apiFetch 直接 reject,从未走到「fetch 已 resolve 出
  //   响应、只有 json() 挂着」这条中止路径,所以没有任何用例覆盖状态保留。
  // - 最小失败输入:apiFetch 在调用方期限到点时 reject 一个带着 httpStatus:401 的中止原因。
  // - tier:unit(fake timers + 进程内假响应)。
  it('listDevices:响应头已表态但正文卡到总期限,已知的 401 状态不丢', async () => {
    __resetDeviceListCoalescingForTests();
    vi.useFakeTimers();
    const denials: number[] = [];
    const off = onProviderDirectoryDenied(() => { denials.push(Date.now()); });
    try {
      // 模拟 fetch 层的行为:响应头到了(401)、正文挂着,调用方期限到点时它重新抛出
      // 中止原因,并把已知的非 OK 状态贴上去(由 serverApiClient 的测试覆盖这里怎么贴)。
      const apiFetch = vi.fn((_path: string, opts?: { signal?: AbortSignal }) => new Promise((_yes, no) => {
        opts?.signal?.addEventListener('abort', () => {
          no(Object.assign(opts.signal?.reason, { httpStatus: 401 }));
        }, { once: true });
      }));
      const deps = makeDeps({ apiFetch: apiFetch as unknown as DeviceLinkIpcDeps['apiFetch'] });
      const pending = handleListDevices(deps);
      expect(apiFetch).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(9_000);
      // 401 没有专门的 IPC code,照旧落 INTERNAL。
      await expect(pending).rejects.toThrow();
      // 真正的可观察结果:401 是权威拒绝,目录失效广播必须触发,渲染侧才会清掉旧快照
      // 重读,而不是带着旧快照一直重试那个被拒的端点。
      expect(denials).toHaveLength(1);
    } finally {
      off();
      vi.useRealTimers();
      __resetDeviceListCoalescingForTests();
    }
  });

  // 测试价值(#9360 review)
  // - 生产入口与可观察结果:`handleListDevices` 在「响应头已表态 404、正文卡到总期限」时
  //   抛出的是调用方自造的 TimeoutError,必须映射成 `[NOT_FOUND]` 而不是 `[INTERNAL]`。
  // - Bug/规则依据:Codex review #9360「Preserve terminal status across response-body
  //   timeouts」—— 只贴 statusCode 过不了 rethrowServerError 的 instanceof ServerApiError,
  //   渲染侧不把 [INTERNAL] 当终态,按 5–60 秒一直追问一个已经不存在的端点。
  // - 现有覆盖缺口:上面的 401 用例只断言目录失效广播,404/400/409 不走广播、只靠 IPC code,
  //   没有任何用例覆盖这条映射。
  // - 最小失败输入:apiFetch 在期限到点 reject 一个带 httpStatus:404 的中止原因。
  // - 反向验证:把 ServerApiError 包装撤掉,这条用例变红。
  // - tier:unit(fake timers + 进程内假响应)。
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

  // 反例:200 + 卡住的正文仍旧是暂时性失败。带了状态上去会把一次超时当成权威响应,
  // 有界旧快照会被一起丢掉(Codex review #9360 同一处)。
  it('listDevices:200 响应正文卡到总期限,仍按暂时性失败收口', async () => {
    __resetDeviceListCoalescingForTests();
    vi.useFakeTimers();
    const denials: number[] = [];
    const off = onProviderDirectoryDenied(() => { denials.push(Date.now()); });
    try {
      const apiFetch = vi.fn((_path: string, opts?: { signal?: AbortSignal }) => new Promise((_yes, no) => {
        opts?.signal?.addEventListener('abort', () => {
          // 200 不贴状态:fetch 层只带非 OK 的响应状态。
          no(opts.signal?.reason);
        }, { once: true });
      }));
      const deps = makeDeps({ apiFetch: apiFetch as unknown as DeviceLinkIpcDeps['apiFetch'] });
      const pending = handleListDevices(deps);
      expect(apiFetch).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(9_000);
      await expect(pending).rejects.toThrow();
      // 暂时性失败不广播失效:旧快照仍可用,不必清掉重来。
      expect(denials).toHaveLength(0);
    } finally {
      off();
      vi.useRealTimers();
      __resetDeviceListCoalescingForTests();
    }
  });


  // Integration: a stale REST directory row is marked online only through the
  // target's current verified data path; the real provider-group directory
  // consumer then sees that M as controllable while the neighbour stays offline.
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

  // A fresh REST answer is the directory authority. The verified-path helper
  // only rescues a bounded stale row; it must not turn a current offline row
  // into an available member.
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
  // R1: bootstrap-electron.ts constructs registerDeviceLinkIpc() with
  // defaultDeps(); the stale projection must use the imported production helper.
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
      // Self never opens an outbound peer data path to itself; only peer has one.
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

  // Review (#8381): a refresh issued right after a rename / delete must not join a list
  // request sent before it, or the removed device / old name comes back until the next poll.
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

  // #10671: V2 may commit before V1 rejects. A failed mutation must also
  // invalidate a pre-write list, without claiming deletion or closing a link.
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

  // Unit: relay presence is not the group data-path state. Projection may keep
  // an authenticated path online and control-ready, but must not grant local control.
  // 只有一条腿读到的目录(混合发现):行是新鲜的,但「缺席」证明不了另一条腿上的设备已经
  // 不在了(配对的设备可以关掉 V2 只走 V1)。权威动作一概不做:不按缺席剪 presence 视图、
  // 不把名字当成持久真相(Codex review #9360「Keep one-leg hybrid results
  // non-authoritative」)。
  // 最小失败输入:apiFetch 返回 { devices:[...], partial:true }。tier:unit(同一 harness)。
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

  // 部分目录并进来的**旧行**只在上一次完整目录的 30 分钟预算内可信。连续性缓存必须按
  // 这份旧期限算预算:按「刚读到的」算,就是「完整目录 29 分钟前 → 部分读 → 两条腿都
  // 失败」之后旧设备还能再显示约 30 分钟(Greptile review #9360「旧目录被重新计时」)。
  // 最小失败输入:apiFetch 返回 { devices:[...], partial:true, rememberedUntilMs: 60 秒后 }。
  // tier:unit(同一 harness + 真实连续性读取层)。
  it('listDevices: 部分目录的显示预算按并进来的旧行算,不重新给满 30 分钟', async () => {
    const device = {
      deviceId: 'dev-1', name: 'Peer', selfName: 'Host.local', platform: 'darwin', lastSeenAt: null,
      online: true, busy: false, remoteControlEnabled: true, controlEnabled: true, isSelf: false,
    };
    const apiFetch: DeviceLinkIpcDeps['apiFetch'] = async <T>() => ({
      devices: [device], partial: true, rememberedUntilMs: Date.now() + 60_000,
    }) as T;
    const partial = await handleListDevices(makeDeps({ apiFetch }));
    // 旧行只剩 1 分钟预算 → 下发的显示预算就是 1 分钟,不是重新给满 30 分钟。
    expect(partial.displayBudget?.remainingMs).toBeLessThanOrEqual(60_000);
    expect(partial.displayBudget?.remainingMs).toBeGreaterThan(30_000);
    // 对照:完整目录的每一行都是刚读到的 → 满额 30 分钟。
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
      // A fresh online row's false is explicit, even while a direct path is retained.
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

  // Test value
  // - Production entry/observable result: handleListDevices; a directory outage must not
  //   turn an old snapshot into a fresh last-known-name write for the next cold start.
  // - Rule: bounded read continuity may serve the stale directory, but stale online/name
  //   fields are not authoritative (provider-groups short-outage section).
  // - Coverage gap: existing name tests cover fresh responses and superseded in-flight
  //   responses, but not the 30-minute stale continuation.
  // - Minimal failing input: a fresh read caches "旧目录名", then a 503 returns that stale row.
  // - Tier: unit (in-memory IPC harness), same file as the other listDevices cases.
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
    // Simulate a newer last-known name arriving after the fresh directory read.
    lastKnownNames = { 'dev-1': '新名字' };
    offline = true;
    await expect(handleListDevices(deps)).resolves.toMatchObject({ devices: [{ name: '旧目录名' }] });
    expect(rememberLastKnownDeviceName).not.toHaveBeenCalled();
    expect(forgetLastKnownDeviceName).not.toHaveBeenCalled();
    // The bounded stale projection is display-only; it must not feed the
    // presence/control-enabled adapter or clear a newer explicit control gate.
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

      // 两次调用间隔超过合并窗口(否则会共用同一在途请求,见上面的合并用例)。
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
    // 回归:maker:review:start 与附件上传共用 rewriteOutboundMedia, 其 PERMISSION_DENIED
    // (凭证/密钥附件拒绝)、INVALID_PARAMS(整批请求校验)与用户取消授权对话框
    // (ReviewArtifactAuthorizationError)曾被 catch 一律折叠成
    // DEVICE_LINK_MEDIA_TRANSFER_FAILED —— 消费端会把"有意拒绝"当可重试传输故障。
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
    // 真传输失败(普通 Error)仍折叠为 MEDIA_TRANSFER_FAILED。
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

  // #6530: preserve the source-access classification at the actual send boundary.
  it('keeps attachment access guidance and does not dispatch a partial message', async () => {
    const invoke = vi.fn();
    const error = createIpcError('DEVICE_LINK_MEDIA_ACCESS_DENIED', 'Cannot read the source attachment.');
    const deps = makeDeps({ invoke, rewriteOutboundMedia: vi.fn().mockRejectedValue(error) });
    await expect(handleInvoke(deps, 'dev-2', 'maker:send', ['s', {}])).rejects.toBe(error);
    expect(invoke).not.toHaveBeenCalled();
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
    // 非法参数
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
    await handleSubscribe(deps, 'dev-2', ['sessions'], 1); // 窗口 1
    await handleSubscribe(deps, 'dev-2', ['sessions'], 2); // 窗口 2
    expect(deps.subscribe).toHaveBeenCalledTimes(2); // subscribe 幂等总转发

    // 窗口 1 取消:窗口 2 还在用 → 不向 relay 发 unsubscribe,但 handler 仍返回 ok
    await expect(handleUnsubscribe(deps, 'dev-2', ['sessions'], 1)).resolves.toEqual({ ok: true });
    expect(deps.unsubscribe).not.toHaveBeenCalled();

    // 窗口 2 取消:最后一个 → 真正向 relay 发 unsubscribe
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
    // 第一次:relay 退订超时 → 抛错，同时本地引用降 0（避免重连时被 replayScheduler 反复复活）
    await expect(handleUnsubscribe(deps, 'dev-2', ['sessions'], 1)).rejects.toThrowError(
      /\[DEVICE_LINK_TIMEOUT\]/,
    );
    expect(deps.unsubscribe).toHaveBeenCalledTimes(1);
    expect(refcountTesting.refCount('dev-2', 'sessions')).toBe(0);
    expect(refcountTesting.snapshotSubscriptions('dev-2')).toEqual([]);
    // 第二次(重试):recordUnsubscribe 对未登记 topic 幂等返回降零 → 仍向 relay 转发并成功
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
    // 引用表是 ws-online / presence 翻转 / 熔断恢复全部重放入口共用的需求信号。
    // 显式断开若不清引用,close 后任一恢复事件都会经按需建链把链路建回来
    // (被控端在 link 关闭时已丢弃订阅,控制端账本必须对齐)。
    const deps = makeDeps();
    await handleSubscribe(deps, 'dev-2', ['session:s1'], 1);
    expect(refcountTesting.refCount('dev-2', 'session:s1')).toBe(1);
    handleCloseLink(deps, 'dev-2');
    expect(deps.closeLink).toHaveBeenCalledWith('dev-2');
    expect(deps.clearDeviceResponsiveness).toHaveBeenCalledWith('dev-2');
    expect(refcountTesting.refCount('dev-2', 'session:s1')).toBe(0);
  });

  it('unsubscribe 链路已断(NOT_CONNECTED)→ 不恢复引用(link-close clearController 兜底,避免 phantom ref)', async () => {
    // 断连期间组件卸载切会话:relay 发不出 unsubscribe → 抛 NOT_CONNECTED。被控端 link-close 会
    // clearController 清掉本控制端整张订阅表,远端不残留订阅 → 引用应**真正释放**(不恢复)。
    const deps = makeDeps({
      unsubscribe: vi.fn().mockRejectedValue(new DeviceLinkError('NOT_CONNECTED', 'down')),
    });
    await handleSubscribe(deps, 'dev-2', ['session:s1'], 1);
    await expect(handleUnsubscribe(deps, 'dev-2', ['session:s1'], 1)).rejects.toThrowError(
      /\[DEVICE_LINK_NOT_CONNECTED\]/,
    );
    // 关键:引用降到 0、不留 phantom ref —— 否则后续别的窗口对同 topic 的 unsubscribe 被计数吞掉,
    // 被控端 reconnect 后对已无 UI 订阅者的 topic 继续推送(推送泄漏)。
    expect(refcountTesting.refCount('dev-2', 'session:s1')).toBe(0);
  });

  it('unsubscribe 终态结果(ACCESS_REVOKED / REMOTE_DISABLED)→ 不恢复引用(被控端已清订阅表,避免 phantom ref)', async () => {
    // 被控端撤销 / 关被控后会清掉本控制端整张订阅表,远端无存活订阅 → 这类 !ok 结果是终态,
    // 恢复引用只会留下 phantom ref 阻断别窗口真实退订。
    for (const code of ['ACCESS_REVOKED', 'REMOTE_DISABLED']) {
      refcountTesting.reset();
      const deps = makeDeps({
        unsubscribe: vi.fn().mockResolvedValue({ ok: false, error: { code, message: 'x' } }),
      });
      await handleSubscribe(deps, 'dev-2', ['session:s1'], 1);
      await expect(handleUnsubscribe(deps, 'dev-2', ['session:s1'], 1)).rejects.toThrow();
      expect(refcountTesting.refCount('dev-2', 'session:s1')).toBe(0); // 不留 phantom ref
    }
  });

  it('[New-C] subscribe 在途时同窗口 unsubscribe 先跑 → subscribe 回来不留 phantom ref', async () => {
    // deps.subscribe 卡在 in-flight,期间同窗口 unsubscribe 先完成;subscribe 回来后不得留下
    // 永不释放的 phantom ref(record-before-await 保证 unsubscribe 期间能看到并降零)。
    let resolveSub!: (v: { ok: true; result: { ok: true } }) => void;
    const subP = new Promise<{ ok: true; result: { ok: true } }>((r) => (resolveSub = r));
    const deps = makeDeps({
      subscribe: vi.fn().mockReturnValue(subP),
      unsubscribe: vi.fn().mockResolvedValue({ ok: true, result: { ok: true } }),
    });
    const subPromise = handleSubscribe(deps, 'dev-2', ['sessions'], 1); // 窗口 1 订阅,卡 in-flight
    await handleUnsubscribe(deps, 'dev-2', ['sessions'], 1); // 在途期间窗口 1 退订
    expect(deps.unsubscribe).toHaveBeenCalledWith('dev-2', ['sessions']); // 看得到 ref → 真转发退订
    resolveSub({ ok: true, result: { ok: true } });
    await subPromise;
    // 关键:无残留 phantom ref，且晚到的 subscribe 成功后再补发一次 best-effort 退订清理被控端残留。
    expect(refcountTesting.refCount('dev-2', 'sessions')).toBe(0);
    expect(deps.unsubscribe).toHaveBeenCalledTimes(2);
  });

  // #8979 r4523117284 / unit: renderer ACK reuse depends on Main retaining the
  // newer registration. Existing single-request failures miss this ordering.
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
    // 窗口 1 订阅失败(ACCESS_REVOKED):handler 抛错,且**不应**记引用计数。
    const deps = makeDeps({
      subscribe: vi
        .fn()
        .mockResolvedValueOnce({ ok: false, error: { code: 'ACCESS_REVOKED', message: 'revoked' } })
        .mockResolvedValue({ ok: true, result: { ok: true } }),
    });
    await expect(handleSubscribe(deps, 'dev-2', ['sessions'], 1)).rejects.toThrowError(
      /\[DEVICE_LINK_ACCESS_REVOKED\]/,
    );

    // 窗口 2 订阅成功 → 记 ref(count=1;窗口 1 的失败订阅没留残留)。
    await handleSubscribe(deps, 'dev-2', ['sessions'], 2);

    // 窗口 2 取消:它是唯一持有者 → 必须真正向 relay 转发 unsubscribe。
    // 若窗口 1 的失败订阅残留了 ref,这里计数非零会被吞掉,被控端将继续推送(回归点)。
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

  // Regression (PR #15380): handleListDevices must separate UI control reachability
  // (`isPeerControlAvailable === false`) from authoritative explicit online disable
  // when invoking `onDevicesListed`, so transient transport unavailability never purges
  // cached WOL profiles while explicit online disable does.
  // #15747 异构审查 P2：部分目录会并入上次完整目录记住的旧行，旧行上的版本号不能作为新版本证据，让 WOL 旧版结论提前作废。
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

    // Explicit online disable from server MUST set remoteControlExplicitlyDisabled: true.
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

    // Partial directory returned by handleListDevices MUST preserve authoritative: false
    // in readWolDirectorySnapshotForListResult so WOL op:profile returns retryable WOL_UNAVAILABLE
    // instead of WOL_PROFILE_FORBIDDEN when an authorized proxy is temporarily omitted.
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
    expect(listedBatches).toHaveLength(2); // non-authoritative list does not invoke onDevicesListed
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

    // Background refresh started AFTER an older IPC handleListDevices and completed FIRST:
    // `isLatestControllerDisplayNameDirectoryRefresh` is false while `latestDeviceListRequest`
    // is NOT replaced. The superseded IPC snapshot MUST be marked `authoritative: false`
    // so omitting a newly-registered proxy cannot trigger explicit [WOL_PROFILE_FORBIDDEN] revocation.
    __resetDeviceListCoalescingForTests();
    let resolveOldApiFetch!: (value: unknown) => void;
    let latestSeq = 0;
    const depsSuperseded = makeDeps({
      beginControllerDisplayNameDirectoryRefresh: () => ++latestSeq,
      isLatestControllerDisplayNameDirectoryRefresh: (seq) => seq === latestSeq,
      waitForNewerControllerDisplayNameDirectoryRefresh: async () => { /* newer bg refresh already finished */ },
      apiFetch: vi.fn(
        () => new Promise((resolve) => { resolveOldApiFetch = resolve; }),
      ) as unknown as DeviceLinkIpcDeps['apiFetch'],
      onDevicesListed: (devices) => { listedBatches.push(devices); },
    });
    const oldListPromise = handleListDevices(depsSuperseded);
    // Simulate background refresh starting later (advancing sequence) and finishing before old IPC fetch.
    latestSeq += 1;
    resolveOldApiFetch({
      devices: [
        { deviceId: 'self-mac', name: 'Self', platform: 'darwin', online: true, remoteControlEnabled: true, isSelf: true },
      ],
    });
    const supersededResult = await oldListPromise;
    expect(listedBatches).toHaveLength(2); // superseded snapshot does not trigger onDevicesListed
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

    // Real background directory refresh (runAuthoritativeBackgroundDirectoryRefresh) starting AFTER
    // an older IPC handleListDevices and finishing FIRST with an authoritative empty directory MUST
    // purge already-persisted profiles AND invalidate first-time in-flight profile syncs even though
    // the superseded IPC call skips onDevicesListed.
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
      // Seed an existing persisted profile for target-existing.
      await bgWol.syncOnlinePeers([
        { deviceId: 'self-mac', online: true, platform: 'darwin', remoteControlEnabled: true, controlEnabled: true, isSelf: true },
        { deviceId: 'target-existing', online: true, platform: 'win32', remoteControlEnabled: true, controlEnabled: true, isSelf: false },
      ]);
      expect(freshReader.getDevice('global:user-1', 'target-existing')).not.toBeNull();

      // Start a first-time in-flight profile sync for peer-first-inflight (no prior disk record).
      const inFlightFirst = bgWol.syncOnlinePeers([
        { deviceId: 'self-mac', online: true, platform: 'darwin', remoteControlEnabled: true, controlEnabled: true, isSelf: true },
        { deviceId: 'target-existing', online: true, platform: 'win32', remoteControlEnabled: true, controlEnabled: true, isSelf: false },
        { deviceId: 'peer-first-inflight', online: true, platform: 'win32', remoteControlEnabled: true, controlEnabled: true, isSelf: false },
      ]);
      await Promise.resolve();
      await Promise.resolve();

      // Start old IPC handleListDevices FIRST (seq = 1).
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

      // Start background refresh SECOND (seq = 2) and finish FIRST with authoritative empty directory.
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
      // Persisted profile must already be purged by the background refresh.
      expect(freshReader.getDevice('global:user-1', 'target-existing')).toBeNull();

      // Now old IPC resolves (superseded -> skips onDevicesListed) and late first-time profile resolves.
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

      // Regression (PR #15380):
      // 1) A hung background directory fetch whose stale row says online+disabled MUST NOT purge
      //    a cached WOL profile after a newer real-time presence already confirmed remoteControlEnabled: true.
      // 2) Missing/malformed `devices` payloads ({} or non-array) MUST NOT be treated as an
      //    authoritative empty list, whereas explicit `devices: []` DOES purge.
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

      // Newer real-time presence lands while background directory request is still pending:
      // target-fresh is online with remote control ENABLED.
      markControllerPresenceFresh(freshness, 'target-fresh');
      presenceState.set('target-fresh', { online: true, available: true, disabled: false });

      // Stale background directory response arrives claiming target-fresh is online+disabled.
      resolveStaleBg({
        devices: [
          { deviceId: 'self-mac', online: true, platform: 'darwin', remoteControlEnabled: true },
          { deviceId: 'target-fresh', online: true, platform: 'win32', remoteControlEnabled: false },
        ],
      });
      await staleBgPromise;
      expect(freshReader.getDevice('global:user-1', 'target-fresh')).not.toBeNull();

      // Missing `devices` ({}) and non-array `devices` MUST NOT wipe cached WOL profiles.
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

      // Explicit empty array (`devices: []`) DOES purge cached WOL profiles.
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

  // Regression (PR #15380): switching to a self-hosted relay or receiving an `encryptedOnly`
  // transport-subset directory (`accountDirectory !== true`) must NOT prune cached WOL profiles
  // for sleeping devices on another relay/transport, while still invalidating returned rows that
  // are explicitly online+disabled and returning retryable `[WOL_UNAVAILABLE]` for absent proxies.
  // Minimal failing input: self-hosted relay & encryptedOnly directory omitting sleeping-official-pc.
  // Tier: unit.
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

      // 1) Self-hosted relay returns only devices on that private relay (omits sleeping-official-pc,
      //    includes relay-peer-disabled which is online with remoteControlEnabled=false).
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
        // Absent sleeping device on official relay MUST be preserved; online-disabled peer on this relay IS invalidated.
        expect(freshReader.getDevice('global:user-1', 'sleeping-official-pc')).not.toBeNull();
        expect(freshReader.getDevice('global:user-1', 'relay-peer-disabled')).toBeNull();
        // Absent authorized proxy calling op:profile during relay-scoped view gets retryable WOL_UNAVAILABLE.
        await expect(
          wolService.handleRemoteRequest({ version: 1, op: 'profile' }, 'sleeping-official-pc'),
        ).rejects.toThrow('[WOL_UNAVAILABLE]');
      } finally {
        setSelfHostedRelaySource(null);
      }

      // 2) Official relay returning an `encryptedOnly` transport subset also must NOT prune sleeping-official-pc.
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

      // 3) Full official account directory omitting sleeping-official-pc DOES prune it.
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

  // Regression (PR #15380): collecting a peer's WOL profile on a self-hosted relay, letting it
  // sleep, switching to the official relay (whose complete directory omits that self-hosted-only
  // device), and switching back to the original self-hosted relay MUST preserve the profile and
  // still wake the sleeping target; only removal from its own relay prunes it.
  // Minimal failing input: self-hosted sync -> sleep -> official directory refresh -> switch back -> wake.
  // Tier: unit.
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

      // 1) Collect online self-hosted-only-pc profile via private self-hosted relay.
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

      // 2) Target sleeps; user switches to official relay whose complete directory does NOT contain self-hosted-only-pc.
      __resetDeviceListCoalescingForTests();
      latestListResult = await runList([
        { deviceId: 'self-mac', name: 'Self', platform: 'darwin', appVersion: '1.0.0', lastSeenAt: '2026-04-17T00:00:00Z', online: true, busy: false, remoteControlEnabled: true, isSelf: true },
      ]);
      await Promise.all(syncTasks.splice(0));
      expect(readWolDirectorySnapshotForListResult(latestListResult).authoritative).toBe(true);
      expect(freshReader.getDevice('global:user-1', 'self-hosted-only-pc')).not.toBeNull();

      // 3) User switches back to the original private relay while self-hosted-only-pc is STILL sleeping -> wake MUST succeed.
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

        // 4) Once removed from its own private relay directory, it IS pruned.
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

  // Regression (PR #15380):
  // (1) Desktop `handleListDevices` synchronously fires `onDevicesListed` BEFORE returning its
  //     snapshot. When `executeLocalWake` itself reads an empty directory via `handleListDevices`,
  //     official absence MUST return `[WOL_TARGET_NOT_REGISTERED]` and self-hosted absence MUST
  //     return retryable `[WOL_UNAVAILABLE]` (never misreported as `[WOL_TARGET_UNKNOWN]`).
  // (2) A `partial: true` snapshot from `handleListDevices` retains its originating `directoryScope`
  //     (with `pruneAuthoritative: false`), so a wake admitted by that partial snapshot still aborts
  //     in `beforeSend` with 0 packets sent if a complete official directory subsequently removes
  //     the target even when another relay's profile remains on disk.
  // Tier: unit.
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

      // 1) Official empty directory via real handleListDevices callback order -> WOL_TARGET_NOT_REGISTERED.
      nextApiResponse = { devices: [] };
      await expect(
        wolService.executeLocalWake('target-pc', 'controller-ios'),
      ).rejects.toThrow('[WOL_TARGET_NOT_REGISTERED]');

      // 2) Self-hosted empty directory via real handleListDevices callback order -> retryable WOL_UNAVAILABLE.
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

      // 3) Partial official directory admits wake into UDP wait -> complete official empty directory
      //    arrives -> beforeSend aborts with 0 packets sent even while relay:other-private profile stays on disk.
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

    // Follower bound to pre-close leader token is rejected by handleInvoke before deps.invoke runs.
    await expect(
      handleInvoke(deps, 'peer-1', 'local-db:history:query', [], {
        optionalReadProbe: { followToken: 'win-b:1' },
      }),
    ).rejects.toThrow('[DEVICE_LINK_NOT_CONNECTED]');
    expect(invoke).toHaveBeenCalledTimes(1);
  });
});
