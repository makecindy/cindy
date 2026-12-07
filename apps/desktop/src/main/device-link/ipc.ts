/**
 * device-link 的 IPC handler 注册。
 *
 * handler 业务体抽成可注入依赖的纯函数(规则:main 业务逻辑默认带测试,
 * ipcMain.handle 只做 adapter),__tests__ 用内存 harness 直接调 handler body。
 */

import { cachedProjectAliases, type CachedProjectAliases } from '@cindy/maker-shared/project-alias-sync';
import { promises as pluginFileFs } from 'node:fs';
import { PLUGIN_MEMBER_UPLOAD_MAX_ARCHIVE_BYTES } from '@cindy/plugin-protocol';
import { capturePluginOauthPeer } from '../plugin-oauth/runtime.js';
import { openRemotePluginSettings, closeRemotePluginSettings, answerRemotePluginSettingsDirectory, answerRemotePluginSettingsModelPicker } from '../cindy-brain/remotePluginSettingsController.js';
import { REMOTE_PLUGIN_SETTINGS_OPEN, REMOTE_PLUGIN_SETTINGS_CLOSE, REMOTE_PLUGIN_SETTINGS_DIRECTORY_ANSWER, REMOTE_PLUGIN_SETTINGS_MODEL_ANSWER } from '../../shared/remotePluginSettings.js';
import {
  decodeModelSpeedPayload,
  confirmRemoteSessionDeletion,
  isScopedPeer,
  remoteSessionDeleteTarget,
  SESSION_DELETE_STATUS_CHANNEL,
  unwrapSessionDeletionInvoke,
  REMOTE_RESOURCE_MANIFEST_CHANNEL,
  REMOTE_RESOURCE_INVOKE_CHANNEL,
  REMOTE_RESOURCE_PROTOCOL_VERSION,
  isProviderSharePeer,
} from '@cindy/device-link';
import { confirmRemoteSkillMutation, isRemoteSkillApproval } from './remoteSkillConfirmation';
import { t } from '../i18n.desktop';
import { createHash, randomBytes } from 'node:crypto';
import { ipcMain, shell, clipboard, dialog, BrowserWindow } from 'electron';
import { MCP_APPS_INVOKE } from '../../shared/mcpApps.js';
import { isGithubPluginWriteInvoke } from '../../shared/githubReadInvoke.js';
import { PLUGIN_ENGINES_INVOKE, parseOfferedPluginEngines } from '../../shared/pluginEngines.js';
import { currentOauthIdentityScope, trustOauthPeer } from '../plugin-oauth/desktopIdentity.js';
import { RemotePluginOauthUnsupportedError, resolveOauthPeerIdentity } from '../plugin-oauth/identityResolver.js';
import { getDeviceId } from '../authManager.js';
import { markStartupMilestone } from '../startupTimeline.js';
import { copyPrivateDeviceCode } from '../plugin-oauth/deviceCodeClipboard.js';
import { PLUGIN_OAUTH_CHANNEL, PLUGIN_OAUTH_LOCAL_CHANNEL, PLUGIN_SECRET_LOCAL_CHANNEL, PLUGIN_CONNECTION_LOCAL_CHANNEL, INPUT_HANDOFF_LOCAL_CHANNEL, INPUT_HANDOFF_REMOTE_LOCAL_CHANNEL, INPUT_HANDOFF_LOCAL_PICTURE_CHANNEL, INPUT_HANDOFF_LOCAL_RAISE_CHANNEL, INPUT_HANDOFF_REMOTE_PICTURE_CHANNEL, INPUT_HANDOFF_REMOTE_PICTURE_ANSWER_CHANNEL } from '@cindy/device-link';
import { handleAssistPluginOauth, handleSubmitPluginSecret, handleSubmitPluginConnection, handleSubmitInputHandoff, handleOpenInputHandoffPicture, handleAnswerInputHandoffPicture, type LocalOauthDeps } from '../plugin-oauth/localIpc.js';
import { LocalDeviceCodeSessions } from '../plugin-oauth/deviceCodeSessions.js';
import { PLUGIN_OAUTH_DEVICE_CODE_CHANNEL } from '../../shared/pluginOauthDeviceCode.js';
import { getActiveAppSession, isAppSessionBoundaryPending, onAppSessionInvalidated } from '../appSessionState.js';
import {
  DL_SESSION_REFERENCE_CAPABILITY_CHANNEL,
  DeviceLinkError,
  readProviderMetadataContinuity,
  type InvokeResultPayload,
  type LinkAcceptPayload,
} from '@cindy/device-link';
import { isMobilePlatform } from '@cindy/maker-shared/device-list';
import { ServerApiError } from '../serverApiClient.desktop';
import { desktopCloudComputerClient } from './cloudComputerClient';
import { deviceLinkApiFetch, resolveDeviceLinkApiBase } from './deviceLinkApi.desktop.js';
import { activeSelfHostedRelay } from './selfHostedRelayRouting.js';
import {
  __resetDirectoryThrottleForTests,
  clearDirectoryRetryDeadline,
  currentDirectoryRetrySequence,
  currentDirectoryThrottleOwner,
  directoryRetryDeadline,
  recordDirectoryRetryDeadline,
} from './directoryThrottle.js';
import { requireString, throwIpcError } from '../utils/ipcValidate';
import { assertTrustedAppRendererEvent } from '../security/trustedAppRenderer';
import { registerSshAccessIpc } from '../ssh-access/ipc.desktop.js';
import { createIpcError, isIpcError, type IpcErrorCode } from '../../shared/ipc-errors';
import { ReviewArtifactAuthorizationError } from '../reviewer/reviewArtifactAuthorization.js';
import { decodeRemoteHistory } from '../../shared/remoteHistoryCache';
import {
  DEVICE_LINK_INVOKE,
  DEVICE_LINK_PUSH,
  type DeviceLinkDeviceView,
  type DeviceLinkPeerPathPreference,
  type DeviceLinkState,
  type DeviceLinkPeerLinksSnapshot,
  type DeviceLinkWolPowerAction,
  type DeviceLinkWolPowerResult,
  type DeviceLinkWolStatusSnapshot,
  type DeviceLinkWolWakeResult,
} from '../../shared/deviceLinkIpc';
import {
  buildWolRelayDirectoryScope,
  configureDesktopWolTransport,
  desktopWolService,
  getDesktopWolAccountScope,
  readTrustedWolProxyIdsForAccount,
  WOL_OFFICIAL_DIRECTORY_SCOPE,
  WOL_WAKE_CHANNEL,
  type WolAccountDevice,
  type WolAccountDirectorySnapshot,
} from './wolService.desktop';
import { resolveWolExplicitlyDisabledOnline } from './controllerPresenceDirectory.js';
import type { AgentNetRejoinOutcome } from './deviceRejoin.js';
import {
  getDeviceLinkStatus,
  getDirectDataDeviceIds,
  hasOfflineDirectPath,
  isDeviceDataPathAvailable,
  isPeerControlAvailable,
  getPeerControlState,
  isPresenceFreshAfterRequest,
  forgetPeerControlState,
  getDeviceLinkConnectionIssue,
  isDeviceLinkStandby,
  getDeviceIdentityConflict,
  replaceDeviceIdentityAndRestart,
  getUnresponsiveDeviceIds,
  clearDeviceResponsiveness,
  setRemoteControlEnabled,
  setKeepAwakeEnabled,
  setRemoteTerminalEnabled,
  setRemotePowerControlEnabled,
  setWolTrustedProxyDevice,
  getSelfDeviceId,
  getRemoteLinkCloseEpoch,
  rejoinThisDevice,
  openRemoteLink,
  closeRemoteLink,
  remoteInvoke,
  providerShareHostInvoke,
  remoteSubscribe,
  remoteUnsubscribe,
  disconnectAllControllers,
  revokeController,
  restoreController,
  broadcast,
  applyControllerDisplayNameListSnapshot,
  noteControllerDisplayName,
  applyControllerPresenceListSnapshot,
  beginControllerDisplayNameDirectoryRefresh,
  captureControllerDisplayNameRequestEpoch,
  captureControllerPresenceRequestEpoch,
  isLatestControllerDisplayNameDirectoryRefresh,
  readControllerDisplayNameFreshnessSince,
  waitForNewerControllerDisplayNameDirectoryRefresh,
  getDeviceLinkPeerLinks,
  captureRemoteControlTargetAccess,
  readDesktopWolPeerLinkIdentity,
} from './index';
import { getActiveControllers } from './dispatch.desktop';
import { rewriteOutboundMedia, withPeerAttachmentUpload } from './outboundMedia';
import { createSentImageRetainer } from './remoteMediaPersistentCache';
import { withOutboundReviewConfirmation } from '../maker-ipc/reviewOutboundInput.js';
import { confirmReviewArtifacts } from '../reviewer/confirmReviewArtifacts.js';
import { tryUploadPeerAttachment } from './filePeer';
import { withAgentNetMediaTarget } from './agentNetMediaRouting.js';
import { withSourceFileAccessRecovery, releaseSourceFileAccessUploads } from './sourceFileAccessRecovery';
import { resolveSendScopeReason, sendScopeReasonI18nKey } from './sendScopeGuard';
import {
  createOptionalReadProbeFence,
  MAX_PROBE_TOKEN_LENGTH,
  type OptionalReadProbeAdmission,
} from './optionalReadProbeFence';
import { parseSharedTaskPeer, scrubSharedProviderCatalog } from '@cindy/device-link';
import { withSharedTaskMedia } from './sharedTaskMediaContext.js';
import {
  isProviderShareRefusal,
  noteProviderShareAccessFailure,
  PROVIDER_SHARE_UNAVAILABLE_MESSAGE,
  parseProviderShareAgentDeviceId,
  providerShareAccessEpoch,
  resolveRemoteAgentTargetWhenReady,
} from './providerShareGuest.js';
import { crossRegionInvoke, isCrossRegionProviderShareTarget } from './providerShareCrossRegion.js';
import { readProviderDirectoryContinuity, invalidateProviderDirectoryContinuity,
  providerDirectoryGeneration } from './providerMetadataContinuity.js';
import {
  outboundSessionReferencesRequested,
  rewriteOutboundSessionReferences,
  stripOutboundSessionReferenceSideChannels,
  type OutboundSessionReferenceRewriteOptions,
} from './outboundSessionReferences';
import {
  forgetLastKnownDeviceName,
  isPlaceholderDeviceName,
  normalizeCachedDeviceName,
  readDeviceLinkSettings,
  readLastKnownDeviceNames,
  rememberLastKnownDeviceName,
  setDeviceControlEnabled,
  setPeerPathPreference,
} from './settings-store.desktop';
import { setAgentNetPeerPathPreference } from './agentNetRuntime.js';
import { activeOwnerScopeKey, ownerScopedUserDataPath } from '../appSessionState';
import { setDirectoryThrottleOwnerSource } from './directoryThrottle.js';

// 目录限流账本按桶身份分桶:登记 scope key 来源(桶身份 = 账号成员,见
// directoryThrottleMembershipOf),让 deviceLinkApiFetch 的检查与 handleListDevices
// 的记账落在同一个桶里(Codex review #9360)。
setDirectoryThrottleOwnerSource(activeOwnerScopeKey);
import {
  coerceCachedSession,
  MAX_CACHED_SESSIONS_PER_DEVICE,
  MAX_CACHED_TEXT_CHARS,
  sessionListActivityTime,
  type CoerceSessionWorkBudget,
} from '../../shared/mirrorCacheSessionList.js';
import {
  getMirrorCache,
  MirrorCachePurgeError,
  type CachedDeviceSessions,
  type MirrorCache,
} from './mirrorCacheStore';
import { getOfflineInboxIntentStore } from './offlineInboxIntentStore';
import { enqueuePurge, hasPendingPurgeRecords } from './mirrorCachePurgeQueue';
import { remotePluginIconCache } from './remotePluginIconCache';
import {
  recordSubscribe,
  recordUnsubscribe,
  recordWindowGone,
  snapshotSubscriptions,
  resetDevice as resetSubscriptionRefcountForDevice,
  resetAll as resetSubscriptionRefcount,
} from './subscriptionRefcount';
import { createLogger } from '../logger';
import { onQuit } from '../lifecycle';
import { createDeviceLinkIpcDiagnostics } from './ipcDiagnostics';
import { getAppCapabilities } from '../appCapabilities.js';

const log = createLogger('device-link:ipc');

function requireDeviceLinkCapability(): void {
  if (!getAppCapabilities().canUseDeviceLink) {
    throwIpcError('PERMISSION_DENIED', 'Device Link requires a Cindy account.');
  }
}

type DeviceLinkServerDeviceView = Omit<DeviceLinkDeviceView, 'controlEnabled'> & {
  controlEnabled?: boolean;
};

/** handler 依赖注入面(测试替身用) */
export interface DeviceLinkIpcDeps {
  /** Authenticated, already-established data path retained through signaling loss. */
  hasOfflineDirectPath?(deviceId: string): boolean;
  /** A current authenticated data path for this target, not a stale directory row. */
  isDeviceDataPathAvailable?(deviceId: string): boolean;
  /** Last verified control availability for a retained target; unknown stays permissive. */
  isPeerControlAvailable?(deviceId: string): boolean;
  /** Current presence authority, separate from the UI display projection. */
  getPeerControlState?(deviceId: string): { online?: boolean; available?: boolean; disabled: boolean; remoteDesktopEnabled?: boolean };
  /** Whether a presence delta is newer than this directory request. */
  isPresenceFreshAfterRequest?(deviceId: string, requestEpoch: number): boolean;
  getState(): DeviceLinkState;
  /** 远程连接拓扑:本机链路快照(只读) */
  getPeerLinks(): DeviceLinkPeerLinksSnapshot;
  /** 远程连接拓扑:持久化并立即应用单台设备的 Agent-Net 选路偏好 */
  setPeerPathPreference?(deviceId: string, preference: DeviceLinkPeerPathPreference): Promise<void>;
  setEnabled(enabled: boolean): Promise<void>;
  setRemoteTerminalEnabled?(enabled: boolean): Promise<void>;
  setKeepAwake(enabled: boolean): Promise<void>;
  setRemotePowerControlEnabled?(enabled: boolean): Promise<void>;
  onDevicesListed?(
    devices: readonly WolAccountDevice[],
    meta?: { accountAuthoritative: boolean; directoryScope?: string },
  ): void;
  onDeviceDeleted?(deviceId: string): void;
  /** 本机被移除后「重新加入」(deviceRejoin.ts)。 */
  rejoin?(): Promise<{ agentNet: AgentNetRejoinOutcome }>;
  /** `signal` 是调用方的期限信号:目录读用它把「fetch + 刷新等待 + 重试」一起框住。 */
  apiFetch<T>(path: string, opts?: { method?: string; body?: unknown; timeoutMs?: number; signal?: AbortSignal }): Promise<T>;
  openLink(deviceId: string): Promise<LinkAcceptPayload>;
  closeLink(deviceId: string, closeToken?: string): number;
  /** 读取目标设备的显式断开取消代次，用于校验 preload 可选只读探测跟随者未跨越 closeLink 边界。 */
  getCloseEpoch?(deviceId: string): number;
  /** 仅限本机主进程按窗口校验并登记可选只读单飞探测的 closeEpoch 围栏，绝不外发到网络。 */
  admitOptionalReadProbe?(
    deviceId: string,
    scheduling: unknown,
  ): OptionalReadProbeAdmission;
  /** 设备身份冲突时用户确认换身份；只在已确认冲突时成功，随后应用重启。 */
  replaceDeviceIdentity?(): { restarting: true };
  invoke(deviceId: string, channel: string, args: unknown[], options?: { background?: boolean; diagnosticSource?: 'renderer'; preSend?: () => void }): Promise<InvokeResultPayload>;
  captureRemoteControlTargetAccess?(target: string): () => void;
  /** 分享者电脑的只读请求：先建后台链路再发(relay 只在建链时登记受邀者的电脑)。缺省时用 invoke。 */
  invokeProviderShareHost?(target: string, channel: string, args: unknown[]): Promise<InvokeResultPayload>;
  subscribe(deviceId: string, topics: string[]): Promise<InvokeResultPayload>;
  unsubscribe(deviceId: string, topics: string[]): Promise<InvokeResultPayload>;
  disconnectAll(): void;
  revoke(deviceId: string): Promise<void>;
  restore(deviceId: string): Promise<void>;
  setDeviceControlEnabled(deviceId: string, enabled: boolean): Promise<string[]>;
  /** 清理本机禁用目标的响应性熔断状态。 */
  clearDeviceResponsiveness?(deviceId: string): void;
  broadcast(channel: string, payload: unknown): void;
  readLastKnownDeviceNames(): Record<string, string>;
  rememberLastKnownDeviceName(deviceId: string, name: string): Promise<boolean>;
  forgetLastKnownDeviceName(deviceId: string): Promise<boolean>;
  applyControllerDisplayNameListSnapshot(
    devices: readonly DeviceLinkServerDeviceView[],
    requestEpoch: number,
  ): void;
  applyControllerPresenceListSnapshot(
    devices: readonly DeviceLinkServerDeviceView[],
    requestEpoch: number,
  ): Map<string, { online: boolean; enabled?: boolean }>;
  beginControllerDisplayNameDirectoryRefresh(): number;
  isLatestControllerDisplayNameDirectoryRefresh(sequence: number): boolean;
  waitForNewerControllerDisplayNameDirectoryRefresh(sequence: number): Promise<void>;
  captureControllerDisplayNameRequestEpoch(): number;
  captureControllerPresenceRequestEpoch(): number;
  readControllerDisplayNameFreshnessSince(
    deviceId: string,
    requestEpoch: number,
  ): { changedAfterRequest: boolean; authoritativeName: string | null };
  /**
   * 出方向附件改写:把消息里的本机附件上传 OSS、替换成引用串(仅 send/steer/enqueue 生效)。
   * 可选 —— 测试可不注入(跳过改写,行为同旧版纯透传)。
   */
  rewriteOutboundMedia?(channel: string, args: unknown[], existing?: ReadonlySet<string>): Promise<unknown[]>;
  /** 控制端 main 在越过 device-link 前把相对引用解析为可信、预算化快照，并补齐来源设备坐标。 */
  rewriteOutboundSessionReferences?(
    channel: string,
    args: unknown[],
    options?: OutboundSessionReferenceRewriteOptions,
  ): Promise<unknown[]>;
  /** 可选:读取控制端本机 deviceId,供出方向引用补齐控制端本地任务来源电脑。 */
  getSelfDeviceId?(): string | null;
}

export function defaultDeps(): DeviceLinkIpcDeps {
  return {
    hasOfflineDirectPath,
    isDeviceDataPathAvailable,
    isPeerControlAvailable,
    getPeerControlState,
    captureRemoteControlTargetAccess,
    isPresenceFreshAfterRequest,
    getState: () => {
      const s = readDeviceLinkSettings();
      return {
        remoteControlEnabled: s.remoteControlEnabled,
        remoteTerminalEnabled: s.remoteTerminalEnabled,
        keepAwake: s.keepAwake,
        ...(s.remotePowerControlEnabled === true ? { remotePowerControlEnabled: true } : {}),
        linkStatus: getDeviceLinkStatus(),
        directDataDeviceIds: getDirectDataDeviceIds(),
        connectionIssue: getDeviceLinkConnectionIssue(),
        standby: isDeviceLinkStandby(),
        identityConflict: getDeviceIdentityConflict(),
        controlledBy: getActiveControllers(),
        revokedControllers: s.revokedControllers,
        disabledControlDeviceIds: s.disabledControlDeviceIds,
        unresponsiveDeviceIds: getUnresponsiveDeviceIds(),
      };
    },
    getPeerLinks: () => getDeviceLinkPeerLinks(true),
    setPeerPathPreference: async (deviceId: string, preference: DeviceLinkPeerPathPreference) => {
      await setPeerPathPreference(deviceId, preference);
      setAgentNetPeerPathPreference(deviceId, preference);
    },
    setEnabled: setRemoteControlEnabled,
    setRemoteTerminalEnabled,
    setKeepAwake: setKeepAwakeEnabled,
    setRemotePowerControlEnabled: (enabled: boolean) => setRemotePowerControlEnabled(enabled),
    onDevicesListed: (devices, meta) => {
      void desktopWolService.syncOnlinePeers({
        devices,
        authoritative: meta?.accountAuthoritative === true,
        ...(meta?.directoryScope ? { directoryScope: meta.directoryScope } : {}),
      }).catch(() => undefined);
    },
    onDeviceDeleted: (deviceId) => {
      desktopWolService.forgetDevice(deviceId);
      void setWolTrustedProxyDevice(deviceId, false).catch(() => undefined);
    },
    rejoin: rejoinThisDevice,
    // 官方中转或自建中转(凭证与 401 语义不同,见 deviceLinkApi.ts)。
    apiFetch: (path, opts) => deviceLinkApiFetch(path, opts),
    openLink: (deviceId: string) => openRemoteLink(deviceId),
    closeLink: closeRemoteLink,
    getCloseEpoch: getRemoteLinkCloseEpoch,
    replaceDeviceIdentity: () => replaceDeviceIdentityAndRestart(),
    invoke: (...args) => {
      requireDeviceLinkCapability();
      return remoteInvoke(...args);
    },
    invokeProviderShareHost: providerShareHostInvoke,
    subscribe: remoteSubscribe,
    unsubscribe: remoteUnsubscribe,
    disconnectAll: disconnectAllControllers,
    revoke: revokeController,
    restore: restoreController,
    setDeviceControlEnabled,
    clearDeviceResponsiveness,
    broadcast,
    readLastKnownDeviceNames,
    rememberLastKnownDeviceName,
    forgetLastKnownDeviceName,
    applyControllerDisplayNameListSnapshot,
    applyControllerPresenceListSnapshot,
    beginControllerDisplayNameDirectoryRefresh,
    captureControllerDisplayNameRequestEpoch,
    captureControllerPresenceRequestEpoch,
    isLatestControllerDisplayNameDirectoryRefresh,
    readControllerDisplayNameFreshnessSince,
    waitForNewerControllerDisplayNameDirectoryRefresh,
    rewriteOutboundMedia,
    rewriteOutboundSessionReferences,
    getSelfDeviceId: () => getSelfDeviceId(),
  };
}

/** DeviceLinkError.code → IpcErrorCode 映射(控制端隧道错误统一编码给 renderer) */
const DEVICE_LINK_CODE_MAP: Record<string, IpcErrorCode> = {
  DEVICE_OFFLINE: 'DEVICE_LINK_DEVICE_OFFLINE',
  REMOTE_DISABLED: 'DEVICE_LINK_REMOTE_DISABLED',
  CHANNEL_NOT_ALLOWED: 'DEVICE_LINK_CHANNEL_NOT_ALLOWED',
  ACCESS_REVOKED: 'DEVICE_LINK_ACCESS_REVOKED',
  INVOKE_TIMEOUT: 'DEVICE_LINK_TIMEOUT',
  DEVICE_UNRESPONSIVE: 'DEVICE_LINK_DEVICE_UNRESPONSIVE',
  VERSION_MISMATCH: 'DEVICE_LINK_VERSION_MISMATCH',
  NOT_CONNECTED: 'DEVICE_LINK_NOT_CONNECTED',
  LINK_NOT_OPEN: 'DEVICE_LINK_NOT_CONNECTED',
  PEER_RESET: 'DEVICE_LINK_NOT_CONNECTED',
  BACKPRESSURE: 'DEVICE_LINK_BUSY',
};

function rethrowDeviceLinkError(err: unknown): never {
  if (err instanceof DeviceLinkError) {
    throwIpcError(DEVICE_LINK_CODE_MAP[err.code] ?? 'INTERNAL', err.message);
  }
  // openRemoteLink / remoteInvoke 在 client 未初始化时抛 `[CODE] message` 形态的普通 Error,
  // 其 code 已是 IpcErrorCode,直接透传给 renderer 解码
  throw err;
}

/** ServerApiError → throwIpcError 映射(REST 管理面共用) */
function rethrowServerError(err: unknown): never {
  if (err instanceof ServerApiError) {
    if (err.statusCode === 503) {
      throwIpcError('DEVICE_LINK_UNAVAILABLE', err.message);
    }
    if (err.statusCode === 404) {
      throwIpcError('NOT_FOUND', err.message);
    }
    if (err.statusCode === 409) {
      throwIpcError('ALREADY_EXISTS', err.message);
    }
    if (err.statusCode === 400) {
      throwIpcError('INVALID_PARAMS', err.message);
    }
    if (err.statusCode === 0) {
      throwIpcError('DEVICE_LINK_UNAVAILABLE', '无法连接服务器');
    }
  }
  throwIpcError('INTERNAL', err instanceof Error ? err.message : String(err));
}

// ─── handler bodies(纯函数,可注入依赖)──────────────────────────────────────

/** 远程连接拓扑快照:纯转发,门禁在注册处(trusted renderer + 账号能力)。 */
export function handleGetPeerLinks(deps: DeviceLinkIpcDeps): DeviceLinkPeerLinksSnapshot {
  return deps.getPeerLinks();
}

export async function handleSetPeerPathPreference(
  deps: DeviceLinkIpcDeps,
  deviceId: unknown,
  preference: unknown,
): Promise<{ deviceId: string; preference: DeviceLinkPeerPathPreference }> {
  const id = requireString(deviceId, 'deviceId');
  if (preference !== 'auto' && preference !== 'direct' && preference !== 'relay') {
    throwIpcError('INVALID_PARAMS', 'preference must be auto, direct, or relay');
  }
  await deps.setPeerPathPreference?.(id, preference);
  return { deviceId: id, preference };
}

export function handleGetState(deps: DeviceLinkIpcDeps): DeviceLinkState {
  const state = deps.getState();
  if (getAppCapabilities().canUseDeviceLink) return state;

  // Keep the local, account-free setting available to Settings while hiding
  // account-scoped Device Link state from signed-out/local sessions.
  return {
    remoteControlEnabled: false,
    remoteTerminalEnabled: false,
    keepAwake: state.keepAwake,
    ...(state.remotePowerControlEnabled === true ? { remotePowerControlEnabled: true } : {}),
    linkStatus: 'stopped',
    connectionIssue: null,
    // 无 device-link 能力(未登录 / 本地会话)不是“被本机另一实例占用”,按 false 上报。
    standby: false,
    controlledBy: [],
    revokedControllers: [],
    disabledControlDeviceIds: [],
    unresponsiveDeviceIds: [],
  };
}

export async function handleSetEnabled(
  deps: DeviceLinkIpcDeps,
  enabled: unknown,
): Promise<{ remoteControlEnabled: boolean }> {
  if (typeof enabled !== 'boolean') {
    throwIpcError('INVALID_PARAMS', 'enabled must be a boolean');
  }
  await deps.setEnabled(enabled);
  return { remoteControlEnabled: enabled };
}

export async function handleSetRemoteTerminalEnabled(
  deps: DeviceLinkIpcDeps,
  enabled: unknown,
): Promise<{ remoteTerminalEnabled: boolean }> {
  if (typeof enabled !== 'boolean') {
    throwIpcError('INVALID_PARAMS', 'enabled must be a boolean');
  }
  if (!deps.setRemoteTerminalEnabled) {
    throwIpcError('INTERNAL', 'remote terminal setting unavailable');
  }
  await deps.setRemoteTerminalEnabled(enabled);
  return { remoteTerminalEnabled: enabled };
}

export async function handleSetKeepAwake(
  deps: DeviceLinkIpcDeps,
  enabled: unknown,
): Promise<{ keepAwake: boolean }> {
  if (typeof enabled !== 'boolean') {
    throwIpcError('INVALID_PARAMS', 'enabled must be a boolean');
  }
  await deps.setKeepAwake(enabled);
  return { keepAwake: enabled };
}

export async function handleSetRemotePowerControlEnabled(
  deps: DeviceLinkIpcDeps,
  enabled: unknown,
): Promise<{ remotePowerControlEnabled: boolean }> {
  if (typeof enabled !== 'boolean') {
    throwIpcError('INVALID_PARAMS', 'enabled must be a boolean');
  }
  if (!deps.setRemotePowerControlEnabled) {
    throwIpcError('INTERNAL', 'remote power control setting unavailable');
  }
  await deps.setRemotePowerControlEnabled(enabled);
  return { remotePowerControlEnabled: enabled };
}

export async function handleGetWolStatus(): Promise<DeviceLinkWolStatusSnapshot> {
  const snapshot = await desktopWolService.getControllerStatusSnapshot();
  const trustedProxyDeviceIds = readTrustedWolProxyIdsForAccount(
    readDeviceLinkSettings().wolTrustedProxyDeviceIdsByAccount,
    getDesktopWolAccountScope(),
  );
  return {
    ...snapshot,
    trustedProxyDeviceIds,
  };
}

export async function handleSetWolTrustedProxy(
  deviceId: unknown,
  trusted: unknown,
): Promise<{ deviceId: string; trusted: boolean; trustedProxyDeviceIds: string[] }> {
  if (typeof deviceId !== 'string' || !deviceId.trim()) {
    throwIpcError('INVALID_PARAMS', 'deviceId is required');
  }
  if (typeof trusted !== 'boolean') {
    throwIpcError('INVALID_PARAMS', 'trusted must be a boolean');
  }
  const normalized = deviceId.trim();
  const trustedProxyDeviceIds = await setWolTrustedProxyDevice(normalized, trusted);
  return { deviceId: normalized, trusted, trustedProxyDeviceIds };
}

export async function handleWakeDevice(
  targetDeviceId: unknown,
  preferredProxyDeviceId?: unknown,
): Promise<DeviceLinkWolWakeResult> {
  if (typeof targetDeviceId !== 'string' || !targetDeviceId.trim()) {
    throwIpcError('INVALID_PARAMS', 'targetDeviceId is required');
  }
  const proxy =
    typeof preferredProxyDeviceId === 'string' && preferredProxyDeviceId.trim()
      ? preferredProxyDeviceId.trim()
      : undefined;
  const result = await desktopWolService.wakeTargetFromController(targetDeviceId.trim(), proxy);
  if (result.ok) {
    return {
      ok: true,
      alreadyOnline: result.reply.alreadyOnline,
      proxyDeviceId: result.reply.proxyDeviceId,
      packetsSent: result.reply.packetsSent,
    };
  }
  return {
    ok: false,
    errorCode: result.errorCode,
    message: result.message,
  };
}

export async function handleRemotePowerDevice(
  targetDeviceId: unknown,
  action: unknown,
): Promise<DeviceLinkWolPowerResult> {
  if (typeof targetDeviceId !== 'string' || !targetDeviceId.trim()) {
    throwIpcError('INVALID_PARAMS', 'targetDeviceId is required');
  }
  if (action !== 'sleep' && action !== 'restart') {
    throwIpcError('INVALID_PARAMS', 'action must be sleep or restart');
  }
  const result = await desktopWolService.requestRemotePowerFromController(
    targetDeviceId.trim(),
    action as DeviceLinkWolPowerAction,
  );
  if (result.ok) {
    return { ok: true, action: result.reply.action };
  }
  return {
    ok: false,
    errorCode: result.errorCode,
    message: result.message,
  };
}

/** 本机被移除后「重新加入」(deviceRejoin.ts):失败按界面要告诉用户的情况归类。 */
export async function handleRejoin(deps: DeviceLinkIpcDeps): Promise<{ agentNet: AgentNetRejoinOutcome }> {
  if (!deps.rejoin) throwIpcError('INTERNAL', 'rejoin unavailable');
  try {
    return await deps.rejoin();
  } catch (error) {
    const message = error instanceof Error ? error.message : '';
    // 服务端还没有这个接口:界面改为提示在本设备退出后重新登录。
    if (message === 'DEVICE_REJOIN_UNSUPPORTED') throwIpcError('NOT_FOUND', message);
    // 「仅使用 Agent-Net」而 Agent-Net 没能回来;Device Link 的登记已经恢复。
    if (message === 'AGENT_NET_REJOIN_FAILED') throwIpcError('PRECONDITION_FAILED', message);
    log.warn('rejoin failed', error);
    throwIpcError('INTERNAL', 'rejoin failed');
  }
}

export async function handleSetDeviceControlEnabled(
  deps: DeviceLinkIpcDeps,
  deviceId: unknown,
  enabled: unknown,
): Promise<{ deviceId: string; enabled: boolean; disabledControlDeviceIds: string[] }> {
  if (typeof deviceId !== 'string' || !deviceId.trim()) {
    throwIpcError('INVALID_PARAMS', 'deviceId is required');
  }
  if (typeof enabled !== 'boolean') {
    throwIpcError('INVALID_PARAMS', 'enabled must be a boolean');
  }
  const normalizedDeviceId = deviceId.trim();
  const disabledControlDeviceIds = await deps.setDeviceControlEnabled(normalizedDeviceId, enabled);
  if (!enabled) {
    resetSubscriptionRefcountForDevice(normalizedDeviceId);
    deps.clearDeviceResponsiveness?.(normalizedDeviceId);
    deps.closeLink(normalizedDeviceId);
  }
  deps.broadcast(DEVICE_LINK_PUSH.CONTROL_TARGET_CHANGED, {
    deviceId: normalizedDeviceId,
    enabled,
    disabledControlDeviceIds,
  });
  return { deviceId: normalizedDeviceId, enabled, disabledControlDeviceIds };
}

type DeviceListResult = {
  devices: DeviceLinkDeviceView[];
  /** This snapshot covers the account, not just a selected relay or transport. */
  accountDirectory?: true;
  /** True only when this is the bounded last-known directory, not a fresh REST answer. */
  stale?: true;
  /**
   * Only one hybrid leg (V1 REST / V2 encrypted) answered this read. The rows it
   * carries are fresh, but its absence proves nothing: a device that lives only on
   * the other leg would look gone. Absence is not an authoritative removal.
   */
  partial?: true;
  /**
   * Local display budget measured from the request start; never a wire
   * authorization. A missing field is an old endpoint (legacy lifecycle);
   * an explicit 0 means the source budget has already ended.
   */
  displayBudget?: { remainingMs: number };
  /**
   * Server-side rate-limit deadline (wall-clock ms) for the next directory read.
   * Present only while the server is throttling this account's directory.
   */
  retryAtMs?: number;
};

/**
 * 所有 renderer 的设备列表入口最终都汇到本 handler。代次刻意跨状态变化与 teardown
 * 单调递增：后发请求代表更新的目录意图，先发请求即使更晚返回也只能跟随最新 promise，
 * 不能进入 reconcile 写回旧名称/空值，也不能把旧列表重新交给 UI。
 */
let deviceListRequestSequence = 0;
let latestDeviceListRequest: {
  owner: string;
  sequence: number;
  promise: Promise<DeviceListResult>;
  startedAt: number;
  /** false once settled or once a directory mutation succeeded after it was sent. */
  joinable: boolean;
} | null = null;

/** A rename / delete changes the directory: later reads must not join a request sent before it. */
function invalidateDeviceListCoalescing(): void {
  invalidateProviderDirectoryContinuity();
  if (latestDeviceListRequest) latestDeviceListRequest.joinable = false;
}
/**
 * 启动与重连时 3–4 个 renderer 入口(侧栏、切换栏、设置页、main 自身)在同一拍里各发一次
 * /devices。在途请求在这个窗口内的后来者直接共用它:目录快照本来就是同一时刻的,
 * 多发只是多占一次往返和服务端查询。窗口外(或已结束)的请求仍代表新的目录意图,照常新发。
 */
const DEVICE_LIST_COALESCE_WINDOW_MS = 300;

/**
 * 目录 REST 读取的上限。一次目录读挂死不能无限期占住连接:重试会叠加,而
 * `serverApiFetch` 默认没有期限(0 = 不超时),挂死的读会让后续每次重读都再开一条。
 * 超时按暂时性失败处理(见 handleListDevices),读者仍能沿用有界旧快照。
 */
const DIRECTORY_READ_TIMEOUT_MS = 8_000;


/** 当前中转身份(官方端点或自建中转地址):限流期限按它分桶。 */
function directoryRelayScope(): string {
  try {
    return resolveDeviceLinkApiBase();
  } catch {
    return '';
  }
}

/** fetch 被中止时抛出的错误:目录读取超时走这条(而不是当成权威拒绝)。 */
function isAbortError(error: unknown): boolean {
  const name = (error as { name?: unknown } | null | undefined)?.name;
  return name === 'AbortError' || name === 'TimeoutError';
}

/** 仅测试:重置合并窗口状态,避免跨用例共用在途 promise。 */
export function __resetDeviceListCoalescingForTests(): void {
  latestDeviceListRequest = null;
  __resetDirectoryThrottleForTests();
  invalidateProviderDirectoryContinuity();
}

const wolDevicesByListResult = new WeakMap<object, WolAccountDirectorySnapshot>();

export function readWolDirectorySnapshotForListResult(
  listed: DeviceListResult,
): WolAccountDirectorySnapshot {
  const cached = wolDevicesByListResult.get(listed);
  if (cached) return cached;
  const authoritative = listed.stale !== true && listed.partial !== true && listed.accountDirectory === true;
  return {
    authoritative,
    ...(listed.accountDirectory === true ? { directoryScope: WOL_OFFICIAL_DIRECTORY_SCOPE } : {}),
    pruneAuthoritative: authoritative,
    devices: listed.devices.map((device) =>
      mapDeviceViewToWolAccountDevice(device, false, listed.stale === true || listed.partial === true)),
  };
}

function mapDeviceViewToWolAccountDevice(
  projectedDevice: DeviceLinkDeviceView,
  explicitlyDisabledOnline: boolean,
  rememberedRow: boolean,
): WolAccountDevice {
  return {
    deviceId: projectedDevice.deviceId,
    online: projectedDevice.online,
    platform: projectedDevice.platform,
    // Stale lists, and partial lists (one leg read plus rows remembered from the last complete list), may carry an
    // older version; only rows of a complete fresh list may re-probe an old WOL peer.
    ...(rememberedRow ? {} : { appVersion: projectedDevice.appVersion ?? null }),
    remoteControlEnabled: projectedDevice.remoteControlEnabled,
    remoteControlExplicitlyDisabled: explicitlyDisabledOnline,
    controlEnabled: projectedDevice.controlEnabled,
    isSelf: projectedDevice.isSelf,
  };
}

export function handleListDevices(
  deps: DeviceLinkIpcDeps,
): Promise<DeviceListResult> {
  const owner = activeOwnerScopeKey();
  // 限流桶的身份是**账号成员**(scope key 去掉代次),不是完整 scope key:同账号的
  // projection 修复只 bump 代次,服务端的限流窗口没变,桶键跟着变会让未过期的期限
  // 变得不可达(Codex review #9360「Keep cooldown keys stable across same-owner
  // generations」)。`owner` 仍按完整 scope key 圈住在途结果(换账号 / 换代次都作废)。
  const throttleOwner = currentDirectoryThrottleOwner();
  const relay = directoryRelayScope();
  const inFlight = latestDeviceListRequest;
  if (inFlight && inFlight.owner === owner && inFlight.joinable && Date.now() - inFlight.startedAt < DEVICE_LIST_COALESCE_WINDOW_MS) {
    return inFlight.promise;
  }
  const sequence = ++deviceListRequestSequence;
  const directoryRequestSequence = deps.beginControllerDisplayNameDirectoryRefresh();
  const requestEpoch = deps.captureControllerDisplayNameRequestEpoch();
  const presenceRequestEpoch = deps.captureControllerPresenceRequestEpoch();
  const directoryEpoch = providerDirectoryGeneration();
  /** 这一轮物理读**发起**时的账本序号:成功只清掉序号不晚于它的限流期限(见 directoryThrottle)。 */
  let issuedSeq = 0;
    const request = readProviderDirectoryContinuity(() => {
      // 限流窗口内的「不再发物理读」不在这里拦:这条预检在路由之前抛,会把整条目录读
      // (含 V2 / agent-net 那一腿)一起挡掉,而冷却只约束旧版 REST 那一腿 ——
      // readCurrentDeviceDirectory 的 allSettled 兜底根本没机会跑(Codex review #9360)。
      // REST 腿的窗口内短路由 deviceLinkApi.ts 的 throttledDirectoryRead 负责,它在
      // 发任何物理请求之前就以带期限的 429 拒绝,并且只拒 REST 那一腿。
      // 整条目录读有**总期限**:timeoutMs 只管单次 fetch,401 之后的共享登录刷新不在它
      // 里面(官方端点的刷新端点是轮换的,timeoutMs: 0 = 不超时),于是一次目录读可以
      // 无限期挂着 —— 渲染侧的退避每轮都再开一条这样的等待,越挂越多。用调用方的期限
      // 信号把「fetch + 刷新等待 + 重试」一起框住:超时的按 status 0 的暂时性失败走。
      const controller = new AbortController();
      const deadline = setTimeout(() => {
        controller.abort(Object.assign(new Error('设备目录读取超时'), { name: 'TimeoutError' }));
      }, DIRECTORY_READ_TIMEOUT_MS);
      issuedSeq = currentDirectoryRetrySequence();
      const activeRelay = activeSelfHostedRelay();
      const officialRelay = activeRelay === null;
      const relayDirectoryScope = activeRelay
        ? buildWolRelayDirectoryScope(activeRelay.relayId || activeRelay.baseUrl)
        : WOL_OFFICIAL_DIRECTORY_SCOPE;
      return deps.apiFetch<{ devices: DeviceLinkServerDeviceView[]; partial?: boolean; encryptedOnly?: true }>(
        '/api/device-link/devices',
        { timeoutMs: DIRECTORY_READ_TIMEOUT_MS, signal: controller.signal },
      ).then(result => ({
        ...result,
        accountDirectory: officialRelay && result.encryptedOnly !== true,
        wolSourceDirectoryScope: relayDirectoryScope,
        wolDirectoryScope: result.encryptedOnly === true ? undefined : relayDirectoryScope,
      }))
        .catch((error: unknown) => {
        // 429 的 Retry-After:服务端明确说了多久之后再问。把期限带给调用方(渲染进程的目录
        // 退避要让过它),否则限流窗口里每个挂载的窗口都会继续追问,延长限流并放大共享
        // 目录压力。期限按桶身份(账号成员) + 中转记:换账号不该继承上一个账号的限流期限,
        // 换中转(两个中转是各自独立的限流桶)也不该继承。
        const retryAt = (error as { retryAt?: unknown } | null | undefined)?.retryAt;
        const servedBaseUrl = (error as { servedBaseUrl?: unknown } | null | undefined)?.servedBaseUrl;
        if (typeof retryAt === 'number' && Number.isFinite(retryAt)) {
          // 期限要记在**真正服务了这次响应**的线路的桶里 —— fetch 层把它带出来
          // (servedBaseUrl), 不在这里读全局:
          //  - 401 之后的共享刷新可能把请求换到另一个区域 / 中转,那条重试是往新端点
          //    发的,期限必须记在新端点那个桶,否则下一次读直接撞进同一个限流窗口;
          //  - 线路被换掉时(用户切了中转),在途请求仍然是**旧线路**发出去的(自建中转
          //    的 baseUrl 在发起时就定住了):它的限流期限属于旧线路,记到新线路头上
          //    会把新线路也限住 —— 两个中转是各自独立的限流桶(Codex review #9360)。
          // 拿不到服务方(非本层的错误)时退回发起这条请求的线路。
          // 换账号(成员身份变了)就整个丢弃:那次的响应已经不算数了(下面 then 也会拒)。
          // 同账号只 bump 代次不算换 —— 服务端的窗口没变,期限照记,否则 recovery 之后
          // 这条 429 就丢了(Codex review #9360「Keep cooldown keys stable across
          // same-owner generations」)。
          if (currentDirectoryThrottleOwner() === throttleOwner) {
            const scope =
              typeof servedBaseUrl === 'string' && servedBaseUrl !== '' ? servedBaseUrl : relay;
            recordDirectoryRetryDeadline(throttleOwner, scope, retryAt);
          }
        }
        // 读取超时是**暂时性**失败:让 continuity reader 沿用有界旧快照,而不是把快照一起
        // 丢掉(丢掉的话渲染进程连旧设备都看不到)。statusCode 0 = 连不上,不是权威拒绝。
        // 但响应头已经到了、服务端已经表态(401/403/404/429...)时,正文卡住**不代表**
        // 服务端没拒绝:fetch 层把已知的非 OK 状态贴在中止原因上,这里要把它带出去 ——
        // 否则拒绝被归一成「连不上」,目录失效广播不触发、终态也不停重读,渲染侧的退避
        // 会带着旧快照每 5–60 秒重试那个端点(Codex review #9360「Preserve terminal
        // status across response-body timeouts」)。200 + 卡住的正文仍然是暂时性失败。
        if (isAbortError(error)) {
          // 响应头已表态(400/404/409)、正文卡到总期限:抛出的是调用方自造的 TimeoutError,
          // 只贴 statusCode 过不了 rethrowServerError 的 instanceof ServerApiError ——
          // 终态会被报成 [INTERNAL],渲染侧把终态当暂时性失败按 5–60 秒一直追问
          // (Codex review #9360)。包成真正的 ServerApiError,让既有映射生效
          // (404→NOT_FOUND / 400→INVALID_PARAMS / 409→ALREADY_EXISTS / 503→UNAVAILABLE)。
          const knownStatus = (error as { httpStatus?: unknown } | null | undefined)?.httpStatus;
          if (typeof knownStatus === 'number' && knownStatus >= 400) {
            const cause = error as { message?: unknown; retryAt?: unknown; servedBaseUrl?: unknown };
            throw new ServerApiError(
              'HTTP_' + knownStatus,
              knownStatus,
              typeof cause.message === 'string' ? cause.message : '设备目录读取超时',
              typeof cause.retryAt === 'number' ? cause.retryAt : undefined,
              typeof cause.servedBaseUrl === 'string' ? cause.servedBaseUrl : undefined,
            );
          }
          throw Object.assign(new Error('设备目录读取超时'), { statusCode: 0 });
        }
        throw error;
      }).finally(() => clearTimeout(deadline));
    }).then(
    async ({ value: result, stale, remainingMs }) => {
      if (activeOwnerScopeKey() !== owner) throw new Error('[DEVICE_LINK_NOT_CONNECTED] device directory account changed');
      // A rename/delete supersedes a request that started before it, even when
      // no newer list caller has joined yet. Never install that old snapshot.
      if (directoryEpoch !== providerDirectoryGeneration()) return handleListDevices(deps);
      let latest = latestDeviceListRequest;
      if (latest && latest.sequence > sequence) return latest.promise;
      // 只有一条腿读到时,这份目录**证明不了缺席**:另一条腿上的设备(配对后关掉 V2 只走
      // V1 的,或反过来)会被当成已经不在了。它也不是「服务端没在限流」的证据。
      // (Codex review #9360「Keep one-leg hybrid results non-authoritative」)
      const partial = result.partial === true;
      /** 权威 = 完整且新鲜:只有这样的目录能证明缺席、能清掉限流期限。 */
      const authoritative = !stale && !partial;
      const isLatestDirectorySnapshot = deps.isLatestControllerDisplayNameDirectoryRefresh(
        directoryRequestSequence,
      );
      let appliedEvidence = new Map<string, { online: boolean; enabled?: boolean }>();
      if (isLatestDirectorySnapshot && authoritative) {
        deps.applyControllerDisplayNameListSnapshot(result.devices, requestEpoch);
        appliedEvidence = deps.applyControllerPresenceListSnapshot(result.devices, presenceRequestEpoch) ?? appliedEvidence;
      } else if (!stale && !partial) {
        await deps.waitForNewerControllerDisplayNameDirectoryRefresh(directoryRequestSequence);
        latest = latestDeviceListRequest;
        if (latest && latest.sequence > sequence) return latest.promise;
      }
      // 拿到权威目录 = 服务端没有在限流:这一轮那个桶的限流期限作废。按**当前**中转算:
      // 这次响应可能是 401 刷新之后由另一个中转服务的(见上面的 catch 分支)。
      const currentRelay = directoryRelayScope();
      if (authoritative) {
        // 只清掉**这次读发起之前**就已记下的期限:在途期间(issuedSeq 之后)另一次 429
        // 记下的期限比这次成功更新,抹掉它会让下一次读直接撞进限流窗口,把窗口越推越远
        // (Codex review #9360「Preserve cooldowns newer than the completing request」)。
        clearDirectoryRetryDeadline(throttleOwner, currentRelay, issuedSeq);
      }
      // 服务端限流给出的重试期限:调用方的退避要让过它(见 handleListDevices)。按当前
      // 中转取 —— 下一次读用的就是这个身份。
      const retryDeadlineMs = directoryRetryDeadline(throttleOwner, currentRelay);
      const reconciled = reconcileDeviceNames(
        result,
        deps,
        requestEpoch,
        // A stale snapshot may be shown within its bounded budget, but its names
        // must not become new persistent truth for later cold starts. A partial
        // directory is not persistent truth either: part of it is the last
        // complete read's rows.
        authoritative && isLatestDirectorySnapshot,
        !isLatestDirectorySnapshot,
      );
      const wolRowAuthoritative = authoritative && isLatestDirectorySnapshot && Array.isArray(result.devices);
      // Only a complete, fresh, latest official account directory (not self-hosted relay or
      // encrypted-only transport subset) proves account-wide absence for WOL wake/profile checks.
      const wolAccountAuthoritative = wolRowAuthoritative && result.accountDirectory === true;
      // Preserve the originating directory scope even on partial / stale / encryptedOnly snapshots
      // so wakes admitted from those rows still cancel if that directory subsequently removes the target.
      const wolSourceDirectoryScope = result.wolSourceDirectoryScope;
      // Complete, fresh, latest member directory scope (official or a specific self-hosted relay;
      // undefined for encryptedOnly / partial / stale / superseded) governs scoped profile pruning.
      const wolDirectoryScope = wolRowAuthoritative ? result.wolDirectoryScope : undefined;
      const wolPruneAuthoritative = Boolean(wolDirectoryScope);
      const wolDevices: WolAccountDevice[] = [];
      const projected = {
        devices: reconciled.devices.map(device => {
          const deviceId = device.deviceId;
          const nonMobile = !isMobilePlatform(device.platform);
          const retained = deps.hasOfflineDirectPath?.(deviceId) === true;
          const current = deps.getPeerControlState?.(deviceId);
          const controlAvailable = deps.isPeerControlAvailable?.(deviceId) !== false;
          const presenceFresh = deps.isPresenceFreshAfterRequest?.(deviceId, presenceRequestEpoch) === true;
          const evidence = appliedEvidence.get(deviceId);
          // Separate authoritative explicit online disable from UI reachability (`controlAvailable`),
          // so transient transport/control-path unavailability or superseded snapshots never purge
          // cached WOL profiles.
          const explicitlyDisabledOnline = resolveWolExplicitlyDisabledOnline({
            authoritative: wolRowAuthoritative,
            presenceFresh,
            current,
            evidence,
            retained,
            deviceOnline: device.online === true,
            deviceRemoteControlEnabled: device.remoteControlEnabled,
          });
          const projectDesktopFlag = (
            available: boolean,
            preferCurrent: boolean,
          ): { remoteDesktopEnabled?: boolean } => {
            if (!available) return {};
            const flag = preferCurrent
              ? (typeof current?.remoteDesktopEnabled === 'boolean'
                  ? current.remoteDesktopEnabled
                  : device.remoteDesktopEnabled)
              : (typeof device.remoteDesktopEnabled === 'boolean'
                  ? device.remoteDesktopEnabled
                  : current?.remoteDesktopEnabled);
            return typeof flag === 'boolean' ? { remoteDesktopEnabled: flag } : {};
          };
          const { remoteDesktopEnabled: _deviceDesktopEnabled, ...deviceWithoutDesktop } = device;
          let projectedDevice: DeviceLinkDeviceView;
          if (presenceFresh) {
            const online = current?.online === true || (current?.online !== false && retained);
            const available = current?.available === true && current.disabled !== true && nonMobile;
            projectedDevice = {
              ...deviceWithoutDesktop,
              online,
              remoteControlEnabled: available,
              ...projectDesktopFlag(available, true),
            };
          } else if (evidence) {
            if (!evidence.online) {
              const available = retained && nonMobile && controlAvailable && current?.disabled !== true;
              projectedDevice = retained
                ? { ...deviceWithoutDesktop, online: true, remoteControlEnabled: available, ...projectDesktopFlag(available, false) }
                : { ...deviceWithoutDesktop, remoteControlEnabled: false };
            } else {
              const available = nonMobile && evidence.enabled === true;
              projectedDevice = {
                ...deviceWithoutDesktop,
                online: true,
                remoteControlEnabled: available,
                ...projectDesktopFlag(available, false),
              };
            }
          } else if (stale) {
            // A bounded cached REST row is not new presence/control evidence.
            // Keep only the target whose current authenticated data path is verified.
            // Fresh REST rows still use raw evidence above and retained direct below.
            // This device itself (`isSelf`) never opens an outbound control link to
            // itself, so derive its live stale status from local link/control state.
            if (device.isSelf) {
              const local = deps.getState();
              const online =
                local.standby !== true &&
                local.linkStatus !== 'stopped' &&
                (local.linkStatus === 'online' || (local.directDataDeviceIds?.length ?? 0) > 0);
              const available = online && nonMobile && local.remoteControlEnabled === true;
              projectedDevice = {
                ...deviceWithoutDesktop,
                online,
                remoteControlEnabled: available,
                ...(available && typeof device.remoteDesktopEnabled === 'boolean'
                  ? { remoteDesktopEnabled: device.remoteDesktopEnabled }
                  : {}),
              };
            } else {
              const online = deps.isDeviceDataPathAvailable?.(deviceId) ?? retained;
              projectedDevice = { ...device, online, remoteControlEnabled: nonMobile && controlAvailable && current?.disabled !== true };
            }
          } else if (current?.disabled === true) {
            projectedDevice = { ...deviceWithoutDesktop, online: device.online === true || retained, remoteControlEnabled: false };
          } else if (device.online === true) {
            const available = nonMobile && device.remoteControlEnabled === true && controlAvailable;
            projectedDevice = {
              ...deviceWithoutDesktop,
              remoteControlEnabled: available,
              ...projectDesktopFlag(available, false),
            };
          } else if (retained) {
            const available = nonMobile && controlAvailable;
            projectedDevice = {
              ...deviceWithoutDesktop,
              online: true,
              remoteControlEnabled: available,
              ...projectDesktopFlag(available, false),
            };
          } else {
            projectedDevice = stale ? { ...device, online: false } : device;
          }
          wolDevices.push(mapDeviceViewToWolAccountDevice(projectedDevice, explicitlyDisabledOnline, stale === true || partial));
          return projectedDevice;
        }),
        ...(stale ? { stale: true as const } : {}),
        ...(result.accountDirectory && authoritative ? { accountDirectory: true as const } : {}),
        // 一条腿读到的目录:行是新鲜的,但缺席不算数 —— 渲染侧据此不剪枝、继续追问。
        ...(partial ? { partial: true as const } : {}),
        // Never drop an exhausted budget: absent means an old endpoint with no
        // stamp, while zero means this read is already outside its source window.
        displayBudget: { remainingMs: Math.max(0, remainingMs) },
        // 服务端限流给出的重试期限:调用方的退避要让过它(见 handleListDevices)。
        ...(retryDeadlineMs > 0 ? { retryAtMs: retryDeadlineMs } : {}),
      };
      wolDevicesByListResult.set(projected, {
        devices: wolDevices,
        authoritative: wolAccountAuthoritative,
        ...(wolSourceDirectoryScope ? { directoryScope: wolSourceDirectoryScope } : {}),
        pruneAuthoritative: wolPruneAuthoritative,
      });
      if (wolRowAuthoritative) {
        deps.onDevicesListed?.(wolDevices, {
          accountAuthoritative: wolAccountAuthoritative,
          ...(wolDirectoryScope ? { directoryScope: wolDirectoryScope } : {}),
        });
      }
      return projected;
    },
    (err: unknown) => {
      if (activeOwnerScopeKey() !== owner) throw new Error('[DEVICE_LINK_NOT_CONNECTED] device directory account changed');
      if (directoryEpoch !== providerDirectoryGeneration()) return handleListDevices(deps);
      const latest = latestDeviceListRequest;
      if (latest && latest.sequence > sequence) return latest.promise;
      rethrowServerError(err);
    },
  );
  const entry = { owner, sequence, promise: request, startedAt: Date.now(), joinable: true };
  latestDeviceListRequest = entry;
  void request.then(
    () => { entry.joinable = false; markStartupMilestone('device-directory-first-result'); },
    () => { entry.joinable = false; },
  );
  return request;
}

function reconcileDeviceNames(
  result: { devices: DeviceLinkServerDeviceView[] },
  deps: Pick<
    DeviceLinkIpcDeps,
    | 'getState'
    | 'readLastKnownDeviceNames'
    | 'rememberLastKnownDeviceName'
    | 'forgetLastKnownDeviceName'
    | 'readControllerDisplayNameFreshnessSince'
  >,
  requestEpoch: number,
  writeCache: boolean = true,
  preferCurrentAuthoritativeName: boolean = false,
): { devices: DeviceLinkDeviceView[] } {
  const cachedNames = deps.readLastKnownDeviceNames();
  const disabledControlDeviceIds = new Set(deps.getState().disabledControlDeviceIds ?? []);

  const devices = result.devices.map<DeviceLinkDeviceView>((device) => {
    let name = device.name;
    const selfName = typeof device.selfName === 'string'
      ? normalizeCachedDeviceName(device.selfName)
      : null;
    const freshness = deps.readControllerDisplayNameFreshnessSince(
      device.deviceId,
      requestEpoch,
    );
    if (freshness.changedAfterRequest || preferCurrentAuthoritativeName) {
      name = freshness.authoritativeName ?? selfName ?? device.deviceId.slice(0, 8);
      const controlEnabled = !disabledControlDeviceIds.has(device.deviceId);
      return { ...device, name, controlEnabled };
    }

    const trimmedName = device.name.trim();
    const hasDisplayName = !!trimmedName && !isPlaceholderDeviceName(trimmedName);
    if (hasDisplayName) {
      if (writeCache) {
        void deps.rememberLastKnownDeviceName(device.deviceId, trimmedName); // best-effort,不阻塞列表返回
      }
      if (device.name !== trimmedName) {
        name = trimmedName;
      }
    } else if (!trimmedName) {
      if (writeCache) {
        void deps.forgetLastKnownDeviceName(device.deviceId); // 显式清空与后台目录刷新保持同义
      }
      name = selfName ?? device.deviceId.slice(0, 8);
    } else if (cachedNames[device.deviceId]) {
      name = cachedNames[device.deviceId];
    } else {
      name = selfName ?? device.deviceId.slice(0, 8);
    }

    const controlEnabled = !disabledControlDeviceIds.has(device.deviceId);
    return { ...device, name, controlEnabled };
  });

  return { devices };
}

function assertControlTargetEnabled(
  deps: Pick<DeviceLinkIpcDeps, 'getState'>,
  deviceId: string,
): void {
  if (deps.getState().disabledControlDeviceIds?.includes(deviceId)) {
    throwIpcError('DEVICE_LINK_CONTROL_DISABLED', 'device control is disabled locally');
  }
}

export async function handleRenameDevice(
  deps: DeviceLinkIpcDeps,
  deviceId: unknown,
  name: unknown,
): Promise<{ deviceId: string; name: string; manualName?: string | null }> {
  if (typeof deviceId !== 'string' || !deviceId.trim()) {
    throwIpcError('INVALID_PARAMS', 'deviceId is required');
  }
  let nextName: string | null;
  if (name === null) {
    nextName = null;
  } else if (typeof name === 'string' && name.trim()) {
    nextName = name.trim();
  } else {
    throwIpcError('INVALID_PARAMS', 'name is required');
  }
  const owner = activeOwnerScopeKey();
  try {
    const renamed = await deps.apiFetch<{ deviceId: string; name: string; manualName?: string | null }>(
      `/api/device-link/devices/${encodeURIComponent(deviceId)}`,
      { method: 'PATCH', body: { name: nextName } },
    );
    if (activeOwnerScopeKey() === owner && !isAppSessionBoundaryPending()) {
      noteControllerDisplayName(deviceId, renamed.name, { selfName: null });
    }
    return renamed;
  } catch (err) {
    rethrowServerError(err);
  } finally {
    // A failed dual write may already have changed one directory. Never reuse
    // a list sent before this attempt when the caller reconciles the result.
    invalidateDeviceListCoalescing();
  }
}

export async function handleDeleteDevice(
  deps: DeviceLinkIpcDeps,
  deviceId: unknown,
): Promise<{ deviceId: string; deleted: boolean }> {
  if (typeof deviceId !== 'string' || !deviceId.trim()) {
    throwIpcError('INVALID_PARAMS', 'deviceId is required');
  }
  try {
    const deleted = await deps.apiFetch<{ deviceId: string; deleted: boolean }>(
      `/api/device-link/devices/${encodeURIComponent(deviceId)}`,
      { method: 'DELETE' },
    );
    if (deleted.deleted) {
      forgetPeerControlState(deviceId);
      deps.onDeviceDeleted?.(deviceId);
      handleCloseLink(deps, deviceId);
    }
    return deleted;
  } catch (err) {
    rethrowServerError(err);
  } finally {
    // A failed dual write may already have changed one directory. Never reuse
    // a list sent before this attempt when the caller reconciles the result.
    invalidateDeviceListCoalescing();
  }
}

// ─── 控制端 handler bodies ────────────────────────────────────────────────────

export async function handleOpenLink(
  deps: DeviceLinkIpcDeps,
  deviceId: unknown,
): Promise<LinkAcceptPayload> {
  if (typeof deviceId !== 'string' || !deviceId.trim()) {
    throwIpcError('INVALID_PARAMS', 'deviceId is required');
  }
  const normalizedDeviceId = deviceId.trim();
  assertControlTargetEnabled(deps, normalizedDeviceId);
  try {
    return await deps.openLink(normalizedDeviceId);
  } catch (err) {
    rethrowDeviceLinkError(err);
  }
}

export function handleCloseLink(deps: DeviceLinkIpcDeps, deviceId: unknown, closeToken?: unknown): { ok: true; closeEpoch: number } {
  if (typeof deviceId !== 'string' || !deviceId.trim()) {
    throwIpcError('INVALID_PARAMS', 'deviceId is required');
  }
  const normalizedDeviceId = deviceId.trim();
  const normalizedCloseToken =
    typeof closeToken === 'string' && closeToken.length > 0 && closeToken.length <= MAX_PROBE_TOKEN_LENGTH
      ? closeToken
      : undefined;
  // 显式断开 = 撤回对该设备的控制需求。订阅引用表是全部重放入口(ws-online /
  // presence 翻转 / 熔断恢复)共用的需求信号:不清的话,close 后任一恢复事件都会
  // 带着幽灵引用经按需建链把刚关的链路建回来;被控端在 link 关闭时本就丢弃订阅,
  // 这里让控制端账本与之对齐。清引用 + 清熔断 + 关链路,与「禁用设备控制」路径
  // (setDeviceControlEnabled(false))的既有三连一致(review P2)。
  resetSubscriptionRefcountForDevice(normalizedDeviceId);
  deps.clearDeviceResponsiveness?.(normalizedDeviceId);
  const closeEpoch = normalizedCloseToken
    ? deps.closeLink(normalizedDeviceId, normalizedCloseToken)
    : deps.closeLink(normalizedDeviceId);
  return { ok: true, closeEpoch };
}

export function handleDisconnectAll(deps: DeviceLinkIpcDeps): { ok: true } {
  deps.disconnectAll();
  return { ok: true };
}

export async function handleRevoke(
  deps: DeviceLinkIpcDeps,
  deviceId: unknown,
): Promise<{ ok: true }> {
  if (typeof deviceId !== 'string' || !deviceId.trim()) {
    throwIpcError('INVALID_PARAMS', 'deviceId is required');
  }
  await deps.revoke(deviceId);
  return { ok: true };
}

export async function handleRestore(
  deps: DeviceLinkIpcDeps,
  deviceId: unknown,
): Promise<{ ok: true }> {
  if (typeof deviceId !== 'string' || !deviceId.trim()) {
    throwIpcError('INVALID_PARAMS', 'deviceId is required');
  }
  await deps.restore(deviceId);
  return { ok: true };
}

export { createOptionalReadProbeFence, type OptionalReadProbeFence } from './optionalReadProbeFence';

/**
 * 远程 invoke:把 InvokeResultPayload 展开成「resolve 值」或「throwIpcError」,
 * 让控制端 renderer 调用方拿到的语义跟调本地 IPC 完全一致
 * (成功直接拿 result;失败 catch 到带 code 的 Error)。
 */
export async function handleInvoke(
  deps: DeviceLinkIpcDeps,
  deviceId: unknown,
  channel: unknown,
  args: unknown,
  scheduling?: unknown,
): Promise<unknown> {
  if (typeof deviceId !== 'string' || !deviceId.trim()) {
    throwIpcError('INVALID_PARAMS', 'deviceId is required');
  }
  const normalizedDeviceId = deviceId.trim();
  assertControlTargetEnabled(deps, normalizedDeviceId);
  if (typeof channel !== 'string' || !channel.trim()) {
    throwIpcError('INVALID_PARAMS', 'channel is required');
  }
  // App RPCs require the dedicated Main/frame binding, including for remote cards.
  // Never forward Renderer-supplied View IDs through the general preload bridge.
  if (channel === MCP_APPS_INVOKE) throwIpcError('PERMISSION_DENIED', 'MCP_APP_FRAME_REQUIRED');
  if (isGithubPluginWriteInvoke(channel, args))
    throwIpcError('PERMISSION_DENIED', 'GitHub plugin attribution is Host-only');
  if (channel === PLUGIN_OAUTH_CHANNEL || channel === PLUGIN_SECRET_LOCAL_CHANNEL || channel === PLUGIN_CONNECTION_LOCAL_CHANNEL
    || channel === INPUT_HANDOFF_LOCAL_CHANNEL || channel === INPUT_HANDOFF_REMOTE_LOCAL_CHANNEL
    || channel === INPUT_HANDOFF_LOCAL_PICTURE_CHANNEL || channel === INPUT_HANDOFF_LOCAL_RAISE_CHANNEL || channel === INPUT_HANDOFF_REMOTE_PICTURE_CHANNEL
    || channel === INPUT_HANDOFF_REMOTE_PICTURE_ANSWER_CHANNEL)
    throwIpcError('PERMISSION_DENIED', 'Authorization transport is Host-only');
  const probeAdmission = deps.admitOptionalReadProbe?.(normalizedDeviceId, scheduling) ?? {};
  try {
  let callArgs = Array.isArray(args) ? args : [];
  const deletionId = remoteSessionDeleteTarget(channel, callArgs);
  if (deletionId && !isScopedPeer(normalizedDeviceId)) {
    const owner = activeOwnerScopeKey();
    const assertTargetCurrent = deps.captureRemoteControlTargetAccess?.(normalizedDeviceId);
    const assertCurrent = () => {
      assertControlTargetEnabled(deps, normalizedDeviceId);
      if (activeOwnerScopeKey() !== owner || isAppSessionBoundaryPending()) {
        throwIpcError('DEVICE_LINK_NOT_CONNECTED', 'Remote task account changed');
      }
      assertTargetCurrent?.();
    };
    const invoke = async (requestChannel: string, requestArgs: unknown[]) =>
      unwrapSessionDeletionInvoke(await deps.invoke(normalizedDeviceId, requestChannel, requestArgs, { preSend: assertCurrent }));
    try {
      return await confirmRemoteSessionDeletion(deletionId, {
        write: () => invoke(channel, callArgs),
        readStatus: () => invoke(SESSION_DELETE_STATUS_CHANNEL, [deletionId]),
        assertCurrent,
      });
    } catch (error) {
      rethrowDeviceLinkError(error);
    }
  }

  // Resolve controller-relative references first. If the source session is
  // foreign or unavailable, the rewrite drops only the optional reference
  // side channel and preserves the raw link text. Recompute the capability
  // need afterwards so that plain-link fallback also works with older targets.
  if (deps.rewriteOutboundSessionReferences) {
    try {
      callArgs = await deps.rewriteOutboundSessionReferences(channel, callArgs, {
        targetDeviceId: normalizedDeviceId,
        selfDeviceId: deps.getSelfDeviceId?.() ?? undefined,
      });
    } catch (err) {
      throwIpcError(
        'SESSION_REFERENCE_UNAVAILABLE',
        err instanceof Error ? err.message : String(err),
      );
    }
    assertControlTargetEnabled(deps, normalizedDeviceId);
  }

  if (outboundSessionReferencesRequested(channel, callArgs)) {
    let capability: InvokeResultPayload;
    try {
      capability = await deps.invoke(
        normalizedDeviceId,
        DL_SESSION_REFERENCE_CAPABILITY_CHANNEL,
        [],
      );
    } catch (err) {
      rethrowDeviceLinkError(err);
    }
    if (!capability.ok) {
      if (capability.error.code === 'CHANNEL_NOT_ALLOWED') {
        log.warn('target does not support session references; sending raw link text', {
          channel,
        });
        callArgs = stripOutboundSessionReferenceSideChannels(channel, callArgs);
      } else if (capability.error.code === 'IPC_ERROR') {
        throwIpcError(
          'SESSION_REFERENCE_UNAVAILABLE',
          '目标设备仍在启动，任务引用暂不可用，请稍后重试',
        );
      } else {
        throwIpcError(
          DEVICE_LINK_CODE_MAP[capability.error.code] ?? 'INTERNAL',
          capability.error.message,
        );
      }
    } else {
      const capabilityVersion =
        capability.result &&
        typeof capability.result === 'object' &&
        !Array.isArray(capability.result)
          ? (capability.result as { version?: unknown }).version
          : undefined;
      if (
        !capability.result ||
        typeof capability.result !== 'object' ||
        Array.isArray(capability.result) ||
        (capability.result as { supported?: unknown }).supported !== true ||
        typeof capabilityVersion !== 'number' ||
        !Number.isFinite(capabilityVersion) ||
        capabilityVersion < 1
      ) {
        log.warn('target does not support session references; sending raw link text', {
          channel,
        });
        callArgs = stripOutboundSessionReferenceSideChannels(channel, callArgs);
      }
    }
  }

  // 出方向附件:发往远程前先把本机附件上传 OSS、替换成引用串(bytes 不内联进 relay)。
  // 上传失败 → MEDIA_TRANSFER_FAILED,整条消息不发(产品决策:不静默丢附件)。
  if (deps.rewriteOutboundMedia) {
    try {
      const peer = parseSharedTaskPeer(normalizedDeviceId);
      let existing: ReadonlySet<string> | undefined;
      let projectionUnavailable = false;
      if ((!peer || peer.role === 'host') && channel === 'maker:input:update-content') {
        const projection = await deps.invoke(normalizedDeviceId, 'maker:input:get-projection', [callArgs[0]]);
        if (projection.ok) {
          const value = projection.result as { sessionId?: string; pendingQueue?: Array<{ clientId: string; files?: Array<{ path?: string; url?: string }> }> };
          if (value?.sessionId !== callArgs[0] || !Array.isArray(value.pendingQueue)) throw new Error('Invalid input projection');
          const item = value.pendingQueue.find((row) => row.clientId === callArgs[1]);
          if (!item) throw new Error('Queued message is no longer pending');
          existing = new Set((item.files ?? []).flatMap((file) => [file.path, file.url].filter((ref): ref is string => typeof ref === 'string')));
          assertControlTargetEnabled(deps, normalizedDeviceId);
        } else if (projection.error.code !== 'CHANNEL_NOT_ALLOWED') {
          throw new Error(projection.error.message);
        } else {
          projectionUnavailable = true;
        }
      }
      if (projectionUnavailable) {
        throwIpcError('DEVICE_LINK_CHANNEL_NOT_ALLOWED', 'Queued content editing is not supported by the target device');
      }
      callArgs = await withPeerAttachmentUpload((source, mime, signal) => peer ? Promise.resolve(null) : tryUploadPeerAttachment(normalizedDeviceId, source, mime, deps.invoke, undefined, signal), () =>
        withAgentNetMediaTarget(normalizedDeviceId, () => withSharedTaskMedia(peer?.role === 'host' ? peer.sharedTaskId : undefined,
          () => existing ? deps.rewriteOutboundMedia!(channel, callArgs, existing) : deps.rewriteOutboundMedia!(channel, callArgs))),
        createSentImageRetainer(normalizedDeviceId));
     } catch (err) {
       if (isIpcError(err) && (err.code === 'DEVICE_LINK_CHANNEL_NOT_ALLOWED'
         || err.code === 'DEVICE_LINK_MEDIA_ACCESS_DENIED')) {
         throw err;
       }
       // Review 走同一条出方向改写管线, 但它的授权/校验拒绝不是媒体传输失败:
       // PERMISSION_DENIED(凭证/密钥附件拒绝、授权不可用)、INVALID_PARAMS(整批
       // 请求校验)与用户取消外部成果授权对话框, 保留原错误码/原语义, 消费端才
       // 不会把"有意拒绝"当成可重试的传输故障。上传/压缩等真传输路径只抛普通
       // Error, 不受影响。
       if (isIpcError(err) && (err.code === 'PERMISSION_DENIED' || err.code === 'INVALID_PARAMS')) {
         throw err;
       }
       if (err instanceof ReviewArtifactAuthorizationError) {
         throwIpcError('PERMISSION_DENIED', err.message);
       }
       // 包装会丢掉中止的 name/code(#10906 review P2):作用域作废掐断在途传输时,
       // readFile 的 signal 中止被包成这层之后消息里一个标记都不剩。原错误挂到 cause,
       // 让「这是不是作用域拆坏的症状」能按结构化判据认出来,而不是猜文案。
       const transferFailure = createIpcError(
         'DEVICE_LINK_MEDIA_TRANSFER_FAILED',
         err instanceof Error ? err.message : String(err),
       );
       transferFailure.cause = err;
       throw transferFailure;
    }
    assertControlTargetEnabled(deps, normalizedDeviceId);
  }

  let result: InvokeResultPayload;
  try {
    // Local admission hint only: never forward this field or change authorization.
    const background = scheduling && typeof scheduling === 'object'
      && 'background' in scheduling && scheduling.background === true;
    const probePreSend =
      probeAdmission.capturedCloseEpoch !== undefined && deps.getCloseEpoch
        ? () => {
            if (deps.getCloseEpoch!(normalizedDeviceId) !== probeAdmission.capturedCloseEpoch) {
              throw new DeviceLinkError('LINK_NOT_OPEN', 'link closed while waiting for capability probe');
            }
          }
        : undefined;
    probePreSend?.();
    const invokeOpts = {
      ...(background ? { background: true } : {}),
      ...(probePreSend ? { preSend: probePreSend } : {}),
    };
    result = Object.keys(invokeOpts).length > 0
      ? await deps.invoke(normalizedDeviceId, channel, callArgs, invokeOpts)
      : await deps.invoke(normalizedDeviceId, channel, callArgs);
  } catch (err) {
    rethrowDeviceLinkError(err);
  }

  if (result.ok) return decodeModelSpeedPayload(channel, result.result);
  // 被控端透传回来的错误:IPC_ERROR 的 message 已是 `[CODE] message` 形态,
  // 直接抛原样 Error 让 renderer extractIpcError 解码;其余隧道码走映射
  if (result.error.code === 'IPC_ERROR') {
    if (channel === 'local-db:messages:around-client-id' && scheduling && typeof scheduling === 'object'
        && 'requireStructuredHistoryMiss' in scheduling && scheduling.requireStructuredHistoryMiss === true) {
      // The renderer must distinguish an exact wire miss from a legacy error
      // containing the same prefix before using it as resend evidence.
      throwIpcError('INTERNAL', result.error.message);
    }
    throw new Error(result.error.message);
  }
  if (channel === 'local-db:messages:around-client-id' && result.error.code === 'NOT_FOUND') {
    throwIpcError('NOT_FOUND', result.error.message.replace(/^\[NOT_FOUND\]\s*/, ''));
  }
  throwIpcError(DEVICE_LINK_CODE_MAP[result.error.code] ?? 'INTERNAL', result.error.message);
  } finally {
    probeAdmission.release?.();
  }
}

/**
 * 分享来的供应商(`share:<id>`)的 Renderer 只读请求：模型列表与发送前检查要读的那几项
 * (模型目录、Agent 能力、可用 Agent、Agent 就绪)，分享者电脑已按分享的供应商收窄。
 * Agent 本身由主进程的远程 Agent 客户端连接，不经这里。
 */
const PROVIDER_SHARE_RENDERER_CHANNELS: ReadonlySet<string> = new Set([
  'maker:provider:list',
  'maker:get-capabilities',
  'maker:list-available-agents',
  'maker:agent:status',
  PLUGIN_ENGINES_INVOKE.LIST,
  PLUGIN_ENGINES_INVOKE.REFRESH,
]);

function projectProviderShareResult(channel: string, value: unknown): unknown {
  // 分享者电脑已去掉账号身份；受邀者这边再过一遍，旧版本分享者也不会把登录邮箱带进界面。
  if (channel === 'maker:provider:list') return scrubSharedProviderCatalog(value);
  if (channel === PLUGIN_ENGINES_INVOKE.LIST) {
    return parseOfferedPluginEngines(value).map(({ reportsUsage: _reportsUsage, ...rest }) => rest);
  }
  if (channel === 'maker:agent:status') {
    // 只认 Agent 是否装好：就绪以分享的模型目录为准，不带对方的登录状态、本机路径与身份。
    const status = value && typeof value === 'object' ? value as { binaryReady?: unknown } : {};
    const continuity = readProviderMetadataContinuity(value);
    return { binaryReady: status.binaryReady === true,
      ...(continuity ? { providerContinuity: continuity } : {}) };
  }
  return value;
}

/**
 * 分享来的供应商读不到时在本机日志记下错误(同一分享、同一请求、同一错误每分钟最多一条)。
 * 界面只能说「暂时读不到」，排查要靠这里和分享者电脑上的拒绝原因。
 */
const providerShareReadFailureLoggedAt = new Map<string, number>();
function logProviderShareReadFailure(agentDeviceId: string, channel: string, code: string, message: string): void {
  const key = `${agentDeviceId}\u0000${channel}\u0000${code}`;
  const now = Date.now();
  if (now - (providerShareReadFailureLoggedAt.get(key) ?? 0) < 60_000) return;
  if (providerShareReadFailureLoggedAt.size >= 256) providerShareReadFailureLoggedAt.clear();
  providerShareReadFailureLoggedAt.set(key, now);
  log.warn(`provider share read failed: ${channel} on ${agentDeviceId}: ${code} ${message.slice(0, 200)}`);
}

export async function handleProviderShareInvoke(
  deps: Pick<DeviceLinkIpcDeps, 'invoke' | 'invokeProviderShareHost' | 'captureRemoteControlTargetAccess'>,
  agentDeviceId: string,
  channel: unknown,
  args: unknown,
): Promise<unknown> {
  if (typeof channel !== 'string' || !PROVIDER_SHARE_RENDERER_CHANNELS.has(channel)) {
    throwIpcError('DEVICE_LINK_CHANNEL_NOT_ALLOWED', 'Not available for shared providers');
  }
  const owner = activeOwnerScopeKey();
  let target: string;
  try {
    target = await resolveRemoteAgentTargetWhenReady(agentDeviceId);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    logProviderShareReadFailure(agentDeviceId, channel, 'RESOLVE', message);
    throw err;
  }
  const callArgs = Array.isArray(args) ? args : [];
  const read = () => deps.invokeProviderShareHost
    ? deps.invokeProviderShareHost(target, channel, callArgs)
    : isCrossRegionProviderShareTarget(target)
      ? crossRegionInvoke(target, channel, callArgs)
      : deps.invoke(target, channel, callArgs);
  const shareId = parseProviderShareAgentDeviceId(agentDeviceId);
  const access = shareId ? providerShareAccessEpoch(shareId) : undefined;
  const assertTarget = deps.captureRemoteControlTargetAccess?.(target);
  let result: InvokeResultPayload;
  try {
    result = await read().catch(async (error: unknown) => {
      // Discard the interrupted reply. Only the two catalog reads may start a new
      // request, after resolving the original membership under the same account.
      if (!(error instanceof Error) || error.message !== 'Metadata scope changed' || !shareId
        || (channel !== 'maker:provider:list' && channel !== 'maker:get-capabilities')) throw error;
      const current = () => !isAppSessionBoundaryPending() && activeOwnerScopeKey() === owner
        && providerShareAccessEpoch(shareId) === access;
      if (!current()) throw error;
      if (await resolveRemoteAgentTargetWhenReady(agentDeviceId) !== target || !current()) throw error;
      assertTarget?.();
      const replacement = await read();
      // The host adapter sanitizes an explicit refusal and advances the access
      // epoch before returning it. Preserve that verdict for the original owner.
      if (!replacement.ok && replacement.error.code === 'IPC_ERROR'
        && replacement.error.message === PROVIDER_SHARE_UNAVAILABLE_MESSAGE
        && !isAppSessionBoundaryPending() && activeOwnerScopeKey() === owner) return replacement;
      if (!current()) throw error;
      assertTarget?.();
      return replacement;
    });
  } catch (err) {
    logProviderShareReadFailure(
      agentDeviceId,
      channel,
      err instanceof DeviceLinkError ? err.code : 'THROWN',
      err instanceof Error ? err.message : String(err),
    );
    if (err instanceof DeviceLinkError && isProviderShareRefusal(err.code, err.message)) refuseProviderShare(parseProviderShareAgentDeviceId(agentDeviceId) ?? undefined);
    rethrowDeviceLinkError(err);
  }
  if (result.ok) return projectProviderShareResult(channel, result.result);
  logProviderShareReadFailure(agentDeviceId, channel, result.error.code, result.error.message);
  // 分享者电脑拒绝了(暂停、关了远程控制或这个供应商的「允许被远程调用」)：分享专属原因。
  if (isProviderShareRefusal(result.error.code, result.error.message)) refuseProviderShare(parseProviderShareAgentDeviceId(agentDeviceId) ?? undefined);
  if (result.error.code === 'IPC_ERROR') throw new Error(result.error.message);
  throwIpcError(DEVICE_LINK_CODE_MAP[result.error.code] ?? 'INTERNAL', result.error.message);
}

function refuseProviderShare(shareId?: string): never {
  noteProviderShareAccessFailure(shareId);
  throwIpcError('REMOTE_AGENT_SHARE_UNAVAILABLE', 'The shared provider is not available right now');
}

/** subscribe/unsubscribe 共用:校验 + 解包 invoke-result(失败按隧道错误码抛给 renderer)。 */
function normalizeTopics(topics: unknown): string[] {
  return Array.isArray(topics) ? topics.filter((t): t is string => typeof t === 'string') : [];
}

function unwrapSubscribeResult(result: InvokeResultPayload): { ok: true } {
  if (result.ok) return { ok: true };
  // 老被控端不识别 device-link:subscribe → CHANNEL_NOT_ALLOWED;控制端据此回退 poll(Phase 6)。
  if (result.error.code === 'IPC_ERROR') throw new Error(result.error.message);
  throwIpcError(DEVICE_LINK_CODE_MAP[result.error.code] ?? 'INTERNAL', result.error.message);
}

/**
 * 控制端:订阅被控端某 topic 的变更推送。topics 必填(空列表无意义)。
 * windowId = 发起窗口 WebContents.id;subscribe **总是转发**(幂等),只额外记一笔引用计数,
 * 供 unsubscribe / 窗口销毁时判断「是否还有其它窗口在用」(见 subscriptionRefcount)。
 */
export async function handleSubscribe(
  deps: DeviceLinkIpcDeps,
  deviceId: unknown,
  topics: unknown,
  windowId: number,
): Promise<{ ok: true }> {
  if (typeof deviceId !== 'string' || !deviceId.trim()) {
    throwIpcError('INVALID_PARAMS', 'deviceId is required');
  }
  const normalizedDeviceId = deviceId.trim();
  assertControlTargetEnabled(deps, normalizedDeviceId);
  const topicList = normalizeTopics(topics);
  if (topicList.length === 0) {
    throwIpcError('INVALID_PARAMS', 'topics is required');
  }
  // 先同步记引用(在 await deps.subscribe **之前**):这样 await 期间并发的 unsubscribe
  // (同 windowId 快速切会话 / 关订阅)能看到本窗口的 ref 并正确降计数。否则会有 TOCTOU——
  // unsubscribe 先跑见不到 ref → no-op,subscribe 回来后才记下一个**永不被释放的 phantom ref**
  // (后续其它窗口对同 (deviceId, topic) 的 unsubscribe 因计数非零而不向 relay 转发 → 被控端
  // 持续推送 → 推送泄漏,直到窗口销毁)。
  const registration = Symbol();
  recordSubscribe(windowId, normalizedDeviceId, topicList, registration);
  let result: InvokeResultPayload;
  try {
    result = await deps.subscribe(normalizedDeviceId, topicList);
  } catch (err) {
    // 失败只撤掉本次登记；并发退订或更新的 subscribe 已替换它时不动当前 ref。
    // 失败时本就没订上,忽略降零返回(不向 relay 转发 unsubscribe)。
    recordUnsubscribe(windowId, normalizedDeviceId, topicList, registration);
    rethrowDeviceLinkError(err);
  }
  // 错误结果(非异常,如 ACCESS_REVOKED / REMOTE_DISABLED / CHANNEL_NOT_ALLOWED)同样视作未订上 → 撤 ref。
  if (!result.ok) {
    recordUnsubscribe(windowId, normalizedDeviceId, topicList, registration);
  } else {
    // 并发退订竞态兜底:若 subscribe 在途期间所有持有窗口都已退订(引用已降 0),
    // 被控端可能后收到 subscribe 而残留订阅;补发一次 best-effort unsubscribe 收尾。
    const liveTopics = new Set(
      snapshotSubscriptions(normalizedDeviceId).find((ref) => ref.deviceId === normalizedDeviceId)?.topics ?? [],
    );
    const staleTopics = topicList.filter((topic) => !liveTopics.has(topic));
    if (staleTopics.length > 0) {
      void deps.unsubscribe(normalizedDeviceId, staleTopics).catch(() => undefined);
    }
  }
  return unwrapSubscribeResult(result);
}

/**
 * 控制端:取消订阅被控端某 topic。只有当该 topic 的引用降到 0(本窗口是最后一个持有者)
 * 才真正向 relay 发 unsubscribe;否则别的窗口还在用,直接返回 ok 不发帧。
 */
export async function handleUnsubscribe(
  deps: DeviceLinkIpcDeps,
  deviceId: unknown,
  topics: unknown,
  windowId: number,
): Promise<{ ok: true }> {
  if (typeof deviceId !== 'string' || !deviceId.trim()) {
    throwIpcError('INVALID_PARAMS', 'deviceId is required');
  }
  const topicList = normalizeTopics(topics);
  if (topicList.length === 0) {
    throwIpcError('INVALID_PARAMS', 'topics is required');
  }
  const toUnsub = recordUnsubscribe(windowId, deviceId, topicList);
  if (toUnsub.length === 0) return { ok: true }; // 仍有其它窗口持有,不向 relay 发 unsubscribe
  let result: InvokeResultPayload;
  try {
    result = await deps.unsubscribe(deviceId, toUnsub);
  } catch (err) {
    // 不把已离开的窗口重新塞回活跃订阅表:recordUnsubscribe 对未登记 topic 本就幂等返回降零,
    // 重试仍会转发到对端;若重新 recordSubscribe,不仅在调用方不重试时变成永久 phantom ref,
    // 还会让断线重连后的 subscriptionReplayScheduler 反复把用户已离开的 session 订阅回去。
    rethrowDeviceLinkError(err);
  }
  // 错误结果(非异常):ACCESS_REVOKED / REMOTE_DISABLED / CHANNEL_NOT_ALLOWED / IPC_ERROR 都是终态 ——
  // 被控端要么已清掉本控制端订阅表(撤销 / 关被控),要么根本不支持该 channel,远端无存活订阅可重试。
  // 直接按码抛,不保留残留引用。
  return unwrapSubscribeResult(result);
}

// ─── 远程会话镜像的本地冷缓存(纯本机,不进隧道)────────────────────────────────

/**
 * renderer 一次能塞进来的最大条数(store 内部还会按时间截到 MAX_CACHED_MESSAGES)。
 * IPC payload 不可信,先在这里挡住异常大的数组,别让 main 白做序列化。
 *
 * 截断取**数组开头**:`local-db:messages:list` 的页是 newest-first(最新在前,
 * 见首拉的 mergeMessages(..., 'newest-first')),取前 N 才是留最新的那批。
 * 正常一页 ≤ MAX_LIMIT(100),这条上限只是防御。
 */
const MIRROR_CACHE_MAX_INBOUND_MESSAGES = 500;
const MIRROR_CACHE_MAX_INBOUND_DEVICES = 64;
/** 每设备入站扫描的会话条数硬上限(随后按活跃度去重收敛到 MAX_CACHED_SESSIONS_PER_DEVICE)。 */
const MIRROR_CACHE_MAX_INBOUND_SESSIONS_PER_DEVICE = 500;
/** 单条(一条消息 / 一台设备)序列化后的字节上限。 */
/**
 * 单条允许的**字符**总量(键名 + 字符串值)。取 512K 字符:与单条字节上限同量级,而字符数
 * 在遍历时就能累加,不必先序列化(见 withinStructuralBudget)。
 */
const MIRROR_CACHE_MAX_ITEM_CHARS = 512 * 1024;
const MIRROR_CACHE_MAX_ITEM_BYTES = 512 * 1024;
/** 整批 payload 序列化后的字节上限。 */
const MIRROR_CACHE_MAX_TOTAL_BYTES = 4 * 1024 * 1024;
/** 结构深度与节点数上限:在**序列化之前**挡住病态嵌套 / 超宽对象。 */
const MIRROR_CACHE_MAX_DEPTH = 16;
const MIRROR_CACHE_MAX_NODES_PER_ITEM = 20_000;

interface StructuralBudget {
  readonly maxDepth: number;
  readonly maxNodes: number;
  readonly maxChars: number;
}

const DEFAULT_ITEM_STRUCTURAL_BUDGET: StructuralBudget = {
  maxDepth: MIRROR_CACHE_MAX_DEPTH,
  maxNodes: MIRROR_CACHE_MAX_NODES_PER_ITEM,
  maxChars: MIRROR_CACHE_MAX_ITEM_CHARS,
};

/**
 * 单条投影会话的独立预算:在单条级别隔离病态/超大项,不连坐整台设备。
 * 合法投影会话至多 ~51 个节点、数 KB;100 条 × 128 节点 + 4000 别名节点 < 20_000,
 * 且累计字节严格卡在 MIRROR_CACHE_MAX_ITEM_BYTES 内,保证合法大设备不会在整台预检中被误丢。
 */
const MIRROR_CACHE_MAX_SESSION_BYTES = 32 * 1024;
const MIRROR_CACHE_SESSION_STRUCTURAL_BUDGET: StructuralBudget = {
  maxDepth: 6,
  maxNodes: 128,
  maxChars: MIRROR_CACHE_MAX_SESSION_BYTES,
};

/** 单台设备项目别名表的独立预算:防止异常大别名表挤占或连坐整台设备的会话。 */
const MIRROR_CACHE_MAX_PROJECT_ALIASES_BYTES = 64 * 1024;
const MIRROR_CACHE_PROJECT_ALIASES_STRUCTURAL_BUDGET: StructuralBudget = {
  maxDepth: 4,
  maxNodes: 4_000,
  maxChars: MIRROR_CACHE_MAX_PROJECT_ALIASES_BYTES,
};

/**
 * 单次 putSessionList IPC 允许同步解析、结构遍历与序列化的总扫描工作预算。
 * 设为输出上限的 2 倍(8MB):既能让 8 台 500 条真实会话(~4.4MB)的直调输入完整扫描,
 * 又在受损 Renderer 通过 V8 structuredClone 共享引用发送 64×500 膨胀载荷(含前置清洗或结构拒绝)时
 * 将同步 CPU 与序列化总量封顶在 ~8MB 内。
 */
const MIRROR_CACHE_MAX_SESSION_LIST_SCAN_BYTES = 2 * MIRROR_CACHE_MAX_TOTAL_BYTES;
/** 单个结构节点与无效/被拒条目的最小扫描工作折算，避免零预算遍历 64×500 病态载荷。 */
const MIRROR_CACHE_SCAN_NODE_WORK_BYTES = 64;
const MIRROR_CACHE_MIN_SESSION_SCAN_WORK_BYTES = 64;
const MIRROR_CACHE_MIN_REJECTED_WORK_BYTES = 256;

interface SessionListScanState {
  remainingScanBytes: number;
  droppedSessions: number;
  droppedAliases: number;
  scanBudgetReached: boolean;
}

interface StructuralBudgetResult {
  readonly ok: boolean;
  readonly nodes: number;
  readonly chars: number;
}

/**
 * 预扣累计扫描预算(用于 `JSON.parse` / `sanitizeSourceName` / `cachedProjectAliases` 等前置工作):
 * 剩余预算不足以覆盖本次预估开销时立刻标记达顶并返回 `false`，由调用方跳过后续同步工作。
 */
function reserveScanBudget(scanState: SessionListScanState, units: number): boolean {
  if (units <= 0) return scanState.remainingScanBytes > 0;
  if (units > scanState.remainingScanBytes) {
    scanState.remainingScanBytes = 0;
    scanState.scanBudgetReached = true;
    return false;
  }
  scanState.remainingScanBytes -= units;
  return true;
}

/**
 * 记账已发生的扫描/拒绝/序列化工作量:即使条目最终被结构或体积校验拒绝也照样扣减,
 * 防止受损 Renderer 通过共享引用零成本遍历或绕过前置工作核算。
 */
function chargeScanBudget(scanState: SessionListScanState, units: number): void {
  if (units <= 0) return;
  scanState.remainingScanBytes = Math.max(0, scanState.remainingScanBytes - units);
}

function structuralWorkBytes(
  result: StructuralBudgetResult,
  budget: StructuralBudget,
  minBytes: number,
): number {
  const estimated = Math.max(
    result.chars,
    result.nodes * MIRROR_CACHE_SCAN_NODE_WORK_BYTES,
    minBytes,
  );
  // 单条工作量封顶在单条预算内:单条携带数 MB 标量的病态项只被隔离丢弃,不会一口气打光 8MB 预算连坐同设备合法条目。
  return Math.min(budget.maxChars, estimated);
}

/**
 * 结构体量预检:不序列化,只走一遍计数。深度、节点数或标量字符数超限即判不合格,并返回已遍历计数供调用方计入预算。
 *
 * 顺序很重要 —— 先做这一步再 `JSON.stringify`:对病态嵌套 / 超宽对象直接序列化,本身就是
 * 那个「一次调用拖住 main 进程」的攻击面(review: codex P1)。
 */
function measureStructuralBudget(
  value: unknown,
  budget: StructuralBudget = DEFAULT_ITEM_STRUCTURAL_BUDGET,
): StructuralBudgetResult {
  let nodes = 0;
  // 标量字符预算:一条里塞一个超大字符串(或超长键名)时,结构预检只把它算作**一个节点**,
  // 于是随后的 JSON.stringify 要先把整份分配 + 走完才撞上 512KB 上限 —— 那时内存已经吃进去了
  // (review: codex P1)。所以在遍历时就累计字符数,超预算立刻短路,绝不进序列化。
  let chars = 0;
  const withinChars = (text: string): boolean => {
    chars += text.length;
    return chars <= budget.maxChars;
  };
  const walk = (node: unknown, depth: number): boolean => {
    if (depth > budget.maxDepth) return false;
    if (++nodes > budget.maxNodes) return false;
    if (typeof node === 'string') return withinChars(node);
    if (Array.isArray(node)) {
      for (const child of node) if (!walk(child, depth + 1)) return false;
      return true;
    }
    if (node && typeof node === 'object') {
      // 刻意用 `for...in` + hasOwnProperty 而不是 `Object.values(node)`:后者会**先分配**
      // 一份包含全部可枚举值的数组,于是「一个几十万键的宽对象」在预算生效之前就已经让
      // main 吃了一次大分配 —— 而这个函数存在的意义正是在此之前挡住它(review: copilot)。
      // 逐键遍历可以在超限的第一个键上就短路返回。
      for (const key in node) {
        if (!Object.prototype.hasOwnProperty.call(node, key)) continue;
        // 键名同样计入(超长键名也是要序列化的字节)。
        if (!withinChars(key)) return false;
        if (!walk((node as Record<string, unknown>)[key], depth + 1)) return false;
      }
      return true;
    }
    return true;
  };
  const ok = walk(value, 0);
  return { ok, nodes, chars };
}

function withinStructuralBudget(
  value: unknown,
  budget: StructuralBudget = DEFAULT_ITEM_STRUCTURAL_BUDGET,
): boolean {
  return measureStructuralBudget(value, budget).ok;
}

/**
 * 逐条做有界筛选:超限的**单条丢弃**、累计字节到顶就停止收后续条目。
 *
 * 只限数组长度是不够的:一条消息里可以塞进任意大的字符串或深嵌套对象,而 main 侧随后要
 * 遍历 + 反复 `JSON.stringify` 才会撞上 512KB 的输出上限 —— 那时内存已经吃进去了。
 * 这里在归一化之前就把总量卡住,单条超限只丢那一条(缓存是纯优化,少一条无所谓)。
 */
function boundedItems<T>(items: readonly T[], maxItems: number, label: string): T[] {
  const out: T[] = [];
  let totalBytes = 0;
  for (const item of items.slice(0, maxItems)) {
    if (!withinStructuralBudget(item)) {
      log.warn(`mirror cache ${label}: dropping structurally oversized item`);
      continue;
    }
    let bytes: number;
    try {
      bytes = Buffer.byteLength(JSON.stringify(item) ?? '', 'utf8');
    } catch {
      log.warn(`mirror cache ${label}: dropping unserializable item`);
      continue;
    }
    if (bytes > MIRROR_CACHE_MAX_ITEM_BYTES) {
      log.warn(`mirror cache ${label}: dropping item of ${bytes} bytes`);
      continue;
    }
    if (totalBytes + bytes > MIRROR_CACHE_MAX_TOTAL_BYTES) {
      log.warn(`mirror cache ${label}: payload budget reached, ignoring the rest`);
      break;
    }
    totalBytes += bytes;
    out.push(item);
  }
  return out;
}

/**
 * 「启动时那次 purge drain 还没跑完」的闸门。
 *
 * 上一次登出 / 撤销留下的待清文件在 drain 完成前仍在盘上,而缓存读 IPC 在 `registerDeviceLinkIpc`
 * 之后立刻可用 —— renderer 的 hydrate 可能正好读到那份本该消失的明文,并且被控端离线时它会
 * 一直留在 renderer 内存里(drain 完成也不会把屏上的行收回去)(review: codex P1)。
 * 所以**读**路径等这次 drain 落定;写与清理不受影响(它们只会让盘上更干净)。
 */
let mirrorCacheReadGate: Promise<unknown> = Promise.resolve();

export function setMirrorCacheReadGate(gate: Promise<unknown>): void {
  // 闸门只用来"等一下",本身失败不该让读路径抛错(drain 失败会自己记日志与重试)。
  mirrorCacheReadGate = gate.catch(() => undefined);
}

async function awaitMirrorCacheReadGate(): Promise<void> {
  await mirrorCacheReadGate;
}

/**
 * 读之前的最后一道:上一次 drain 之后仍有待清条目时**一律不命中**。
 *
 * drain 是 best-effort 的 —— 它可能返回 `pending > 0`(某个 session-list / 消息文件因文件锁
 * 或权限删不掉)。此时那份内容还在盘上,照读就把「本该消失的被撤销设备 / 上一个账号的正文」
 * 交回 renderer,而 renderer 一旦画上去就收不回了(review: codex P1)。
 * 代价只是失去首屏加速,且仅限于这种失败状态;下一次 drain 成功即恢复。
 */
async function mirrorCacheReadsBlocked(): Promise<boolean> {
  return hasPendingPurgeRecords();
}

/** 每个 main 进程随机生成:renderer 只需要等值令牌,不应获知 owner 的绝对存储路径。 */
const MIRROR_CACHE_OWNER_TOKEN_SECRET = randomBytes(32);

function ownerTokenForScope(scopeKey: string): string {
  return createHash('sha256')
    .update(MIRROR_CACHE_OWNER_TOKEN_SECRET)
    .update('\0')
    .update(scopeKey)
    .digest('base64url');
}

/**
 * 缓存 owner 的 opaque 身份标记。读路径要在**返回之前**再取一次比对:闸门等待 / 文件读
 * 期间账号边界可能已经走完,那时返回的既可能是上一个账号的明文,也可能是新账号的快照
 * 被交给旧账号发起的那次请求(review: codex P1)。变了就当未命中。
 */
function cacheOwnerToken(): string {
  return ownerTokenForScope(activeOwnerScopeKey());
}

/**
 * 所有异步读 / purge 检查完成后的**最后同步安全门**。调用后到返回 renderer 之间不允许再 await:
 * scope token 挡 A→B→A(generation 每次 commit 都变化),readOwnerRoot 再绑定 store 实际读取的
 * 命名空间,避免把中间账号的数据错配到首尾账号(review: Greptile P1 Security)。
 */
function finalMirrorCacheReadOwnerToken(
  ownerTokenAtStart: string,
  readOwnerRoot: string,
): string | undefined {
  const currentToken = cacheOwnerToken();
  const currentRoot = ownerScopedUserDataPath('device-link-mirror-cache');
  if (currentToken !== ownerTokenAtStart || readOwnerRoot !== currentRoot) return undefined;
  return currentToken;
}

/**
 * 缓存 id 的长度上界。renderer 被 XSS 时可以塞进任意长的 deviceId / sessionId,而 store 随后
 * 会对**完整字符串**做 trim + 正则改写 + sha256(messageFileName / clearDevice),这些都是同步
 * 的 —— 一次调用就能拖住 main(数组与单条字节预算管不到标量字段)(review: codex P1)。
 * 普通 id 保持 256 上限;共享连接标识包含 JSON 转义后的物理设备 id,由其 parser 单独限长。
 */
const MIRROR_CACHE_MAX_ID_LENGTH = 256;

/** opaque owner token 是 32-byte digest 的 base64url(43 字符);宽松上限防异常 renderer。 */
const MIRROR_CACHE_MAX_OWNER_TOKEN_LENGTH = 128;

function isCacheIdWithinLimit(id: string, name: 'deviceId' | 'sessionId'): boolean {
  return id.length <= MIRROR_CACHE_MAX_ID_LENGTH
    || (name === 'deviceId' && parseSharedTaskPeer(id) !== null);
}

function requireCacheId(value: unknown, name: 'deviceId' | 'sessionId'): string {
  const id = requireString(value, name);
  if (!isCacheIdWithinLimit(id, name)) {
    throwIpcError('INVALID_PARAMS', `${name} is too long`);
  }
  return id;
}

export async function handleMirrorCacheGetMessages(
  cache: MirrorCache,
  deviceId: unknown,
  sessionId: unknown,
): Promise<{
  messages: Record<string, unknown>[];
  historyView?: string;
  invalidation?: number;
  ownerToken?: string;
  accountCounter?: number;
}> {
  const device = requireCacheId(deviceId, 'deviceId');
  const session = requireCacheId(sessionId, 'sessionId');
  const owner = cacheOwnerToken();
  await awaitMirrorCacheReadGate();
  if (await mirrorCacheReadsBlocked()) {
    log.warn('mirror cache read suppressed: purge queue still has pending entries');
    return { messages: [] };
  }
  const read = await cache.readMessagesWithInvalidation(device, session);
  const messages = read.messages;
  // 读**之后**再复核一次待清状态:另一个共享 userData 的实例(或本进程里一次失败的清理)
  // 可能刚好在预检之后、读完成之前登记了待清 —— 那份正文已经被标记为"必须删掉",不能再交出去
  // (review: codex P1)。这是与 owner 复核并列的"返回前再验一次"。
  if (await mirrorCacheReadsBlocked()) {
    log.warn('mirror cache read discarded: purge enqueued while reading');
    return { messages: [] };
  }
  // 最后一个 await 已结束:从这里到 return 只做同步 owner/root 绑定,不再打开竞态窗口。
  const ownerToken = finalMirrorCacheReadOwnerToken(owner, read.ownerRoot);
  if (!ownerToken) {
    log.warn('mirror cache read discarded: account boundary moved while reading');
    return { messages: [] };
  }
  // 带回**主进程侧**的会话级作废计数:renderer 缓存它,下一次写入用它当"我取到内容时的
  // 计数",于是另一个窗口 / 另一个进程的作废也能挡住这次写(review: codex P1)。
  //
  // 同时带回 opaque owner token 与账号代际计数:renderer 原样回传,写入侧在落盘前比对
  // 「取到内容时的 owner」与「当前 owner」。绝不把 store 内部的绝对路径 `read.ownerRoot`
  // 暴露给不可信 renderer(review: codex P2)。账号代际再区分同账号登出重登。
  return {
    messages,
    ...(read.historyView !== undefined ? { historyView: read.historyView } : {}),
    invalidation: read.invalidation,
    ownerToken,
    accountCounter: read.accountCounter,
  };
}

export async function handleMirrorCachePutMessages(
  cache: MirrorCache,
  deviceId: unknown,
  sessionId: unknown,
  messages: unknown,
  enqueueRetry: (
    root: string,
    paths?: readonly string[],
    barriers?: readonly string[],
    tombstones?: readonly string[],
  ) => Promise<void> = enqueuePurge,
  expectedInvalidation?: unknown,
  expectedOwnerToken?: unknown,
  expectedAccountCounter?: unknown,
  historyView?: unknown,
  mergeListMessage?: unknown,
): Promise<{ ok: true; invalidation?: number }> {
  const device = requireCacheId(deviceId, 'deviceId');
  const session = requireCacheId(sessionId, 'sessionId');
  if (!Array.isArray(messages)) throwIpcError('INVALID_PARAMS', 'messages must be an array');
  if (historyView !== undefined && !decodeRemoteHistory(historyView)) throwIpcError('INVALID_PARAMS', 'Invalid history view cache');
  const bounded = boundedItems(messages, MIRROR_CACHE_MAX_INBOUND_MESSAGES, 'messages');
  const expected =
    typeof expectedInvalidation === 'number'
    && Number.isInteger(expectedInvalidation)
    && expectedInvalidation >= 0
      ? expectedInvalidation
      : undefined;
  // renderer 只回传 opaque token。main 用**当前 root 的 token**验证后才把内部 root 交给
  // store;token 不匹配 / 超长一律按缺失,落到 store fail-closed。若验证后账号又切换,
  // store 仍会用自己提交时捕获的 root 再比对一次,不会穿透边界(review: codex P2)。
  const ownerRootAtHandler = ownerScopedUserDataPath('device-link-mirror-cache');
  const expectedOwner =
    typeof expectedOwnerToken === 'string'
    && expectedOwnerToken.length > 0
    && expectedOwnerToken.length <= MIRROR_CACHE_MAX_OWNER_TOKEN_LENGTH
    && expectedOwnerToken === cacheOwnerToken()
      ? ownerRootAtHandler
      : undefined;
  const expectedAccount =
    typeof expectedAccountCounter === 'number'
    && Number.isInteger(expectedAccountCounter)
    && expectedAccountCounter >= 0
      ? expectedAccountCounter
      : undefined;
  try {
    const historyArgs: [historyView?: string, mergeListMessage?: boolean] = mergeListMessage === true
      ? [historyView as string | undefined, true] : historyView !== undefined ? [historyView as string] : [];
    const result = await cache.writeMessages(
      device,
      session,
      bounded,
      expected,
      expectedOwner,
      expectedAccount,
      ...historyArgs,
    );
    return { ok: true, invalidation: result.invalidation };
  } catch (err) {
    // 空写(被控端 /clear、rewind、会话删除)删不掉旧文件时同样要能重试:
    // 权威侧已经没有这些消息了,本机留着就会在下次离线冷启动被 hydrate 出来。
    await queuePurgeRetry(err, enqueueRetry, 'writeMessages');
  }
  return { ok: true };
}

export async function handleMirrorCacheGetSessionList(
  cache: MirrorCache,
): Promise<{ devices: CachedDeviceSessions[]; ownerToken?: string; accountCounter?: number }> {
  const owner = cacheOwnerToken();
  await awaitMirrorCacheReadGate();
  if (await mirrorCacheReadsBlocked()) {
    log.warn('mirror cache read suppressed: purge queue still has pending entries');
    return { devices: [] };
  }
  const read = await cache.readSessionListWithInvalidation();
  // 同 messages:读完再复核待清状态(见那边的说明)。
  if (await mirrorCacheReadsBlocked()) {
    log.warn('mirror cache read discarded: purge enqueued while reading');
    return { devices: [] };
  }
  const ownerToken = finalMirrorCacheReadOwnerToken(owner, read.ownerRoot);
  if (!ownerToken) {
    log.warn('mirror cache read discarded: account boundary moved while reading');
    return { devices: [] };
  }
  // 同 messages:只带 opaque owner token 与账号代际;store 的绝对路径不跨 renderer 边界。
  return {
    devices: read.devices,
    ownerToken,
    accountCounter: read.accountCounter,
  };
}

function sanitizeInboundProjectAliases(
  raw: unknown,
  scanState: SessionListScanState,
): { projectAliases?: CachedProjectAliases; chargedBytes: number } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { chargedBytes: 0 };
  const source = raw as {
    platform?: unknown;
    aliases?: unknown;
    mutedProjects?: unknown;
    icons?: unknown;
    settingsVersion?: unknown;
  };
  if (
    typeof source.platform !== 'string'
    || source.platform.length > 64
    || !Array.isArray(source.aliases)
    || (source.mutedProjects !== undefined && !Array.isArray(source.mutedProjects))
    || (source.icons !== undefined && (!source.icons || typeof source.icons !== 'object' || Array.isArray(source.icons)))
    || (source.settingsVersion !== undefined && (
      typeof source.settingsVersion !== 'number'
      || !Number.isInteger(source.settingsVersion)
      || source.settingsVersion < 1
      || source.settingsVersion > 10_000
    ))
  ) {
    return { chargedBytes: 0 };
  }
  if (scanState.remainingScanBytes <= 0) {
    scanState.scanBudgetReached = true;
    return { chargedBytes: 0 };
  }
  const structural = measureStructuralBudget(
    source.mutedProjects !== undefined || source.icons !== undefined
      ? {
          aliases: source.aliases,
          ...(source.mutedProjects !== undefined ? { mutedProjects: source.mutedProjects } : {}),
          ...(source.icons !== undefined ? { icons: source.icons } : {}),
        }
      : source.aliases,
    MIRROR_CACHE_PROJECT_ALIASES_STRUCTURAL_BUDGET,
  );
  const structuralWork = structuralWorkBytes(
    structural,
    MIRROR_CACHE_PROJECT_ALIASES_STRUCTURAL_BUDGET,
    MIRROR_CACHE_MIN_REJECTED_WORK_BYTES,
  );
  if (!structural.ok) {
    chargeScanBudget(scanState, structuralWork);
    scanState.droppedAliases += 1;
    return { chargedBytes: structuralWork };
  }
  if (!reserveScanBudget(scanState, structuralWork)) {
    return { chargedBytes: 0 };
  }
  const parsed = cachedProjectAliases({
    platform: source.platform,
    aliases: source.aliases,
    ...(source.mutedProjects !== undefined ? { mutedProjects: source.mutedProjects } : {}),
    ...(source.icons !== undefined ? { icons: source.icons } : {}),
    ...(source.settingsVersion !== undefined ? { settingsVersion: source.settingsVersion } : {}),
  });
  if (!parsed) return { chargedBytes: structuralWork };
  let bytes: number;
  try {
    bytes = Buffer.byteLength(JSON.stringify(parsed) ?? '', 'utf8');
  } catch {
    const extra = Math.max(0, MIRROR_CACHE_MAX_PROJECT_ALIASES_BYTES - structuralWork);
    chargeScanBudget(scanState, extra);
    scanState.droppedAliases += 1;
    return { chargedBytes: structuralWork + extra };
  }
  const extra = Math.max(0, bytes - structuralWork);
  chargeScanBudget(scanState, extra);
  if (bytes > MIRROR_CACHE_MAX_PROJECT_ALIASES_BYTES) {
    scanState.droppedAliases += 1;
    return { chargedBytes: structuralWork + extra };
  }
  return { projectAliases: parsed, chargedBytes: Math.max(structuralWork, bytes) };
}

/**
 * 单设备入站会话的有界筛选与活跃度收敛:
 *  1. 先按 MIRROR_CACHE_MAX_INBOUND_SESSIONS_PER_DEVICE 截断扫描(不触碰超限元素),
 *     并与整次 IPC 共享扫描工作预算(覆盖前置 JSON 解析/名字清洗、结构拒绝分支与序列化,防 64×500 共享引用放大);
 *  2. 逐条白名单投影并做单条结构/字节预算,病态或超大单条只丢自身、不连坐整台设备;
 *  3. 按 id 去重并按活跃度降序收敛到 MAX_CACHED_SESSIONS_PER_DEVICE,同时确保整台设备
 *     序列化体积不超 MIRROR_CACHE_MAX_ITEM_BYTES,避免合法大设备在进入 store 缩容前被整台丢弃。
 */
function boundedDeviceSessions(
  rawSessions: readonly unknown[],
  baseDeviceBytes: number,
  scanState: SessionListScanState,
): { sessions: Record<string, unknown>[]; sessionsBytes: number } {
  const byId = new Map<
    string,
    { session: Record<string, unknown>; bytes: number; activityAt: number }
  >();
  const workBudget: CoerceSessionWorkBudget = {
    consume: (units) => reserveScanBudget(scanState, units),
  };
  for (
    const rawSession of rawSessions.slice(0, MIRROR_CACHE_MAX_INBOUND_SESSIONS_PER_DEVICE)
  ) {
    if (scanState.remainingScanBytes <= 0) {
      scanState.scanBudgetReached = true;
      break;
    }
    const session = coerceCachedSession(rawSession, workBudget);
    if (!session) {
      if (scanState.scanBudgetReached) break;
      chargeScanBudget(scanState, MIRROR_CACHE_MIN_SESSION_SCAN_WORK_BYTES);
      continue;
    }
    const structural = measureStructuralBudget(session, MIRROR_CACHE_SESSION_STRUCTURAL_BUDGET);
    if (!structural.ok) {
      chargeScanBudget(
        scanState,
        structuralWorkBytes(
          structural,
          MIRROR_CACHE_SESSION_STRUCTURAL_BUDGET,
          MIRROR_CACHE_MIN_REJECTED_WORK_BYTES,
        ),
      );
      scanState.droppedSessions += 1;
      continue;
    }
    // 结构校验通过时同样按已遍历节点/键名字符预扣工作预算(对齐 sanitizeInboundProjectAliases)，
    // 防止含大量 undefined 属性的宽对象经 JSON.stringify 折叠成几十字节后绕过 8MB 扫描上限。
    const structuralWork = structuralWorkBytes(
      structural,
      MIRROR_CACHE_SESSION_STRUCTURAL_BUDGET,
      MIRROR_CACHE_MIN_SESSION_SCAN_WORK_BYTES,
    );
    if (!reserveScanBudget(scanState, structuralWork)) {
      break;
    }
    let bytes: number;
    try {
      bytes = Buffer.byteLength(JSON.stringify(session) ?? '', 'utf8');
    } catch {
      chargeScanBudget(scanState, Math.max(0, MIRROR_CACHE_MAX_SESSION_BYTES - structuralWork));
      scanState.droppedSessions += 1;
      continue;
    }
    chargeScanBudget(scanState, Math.max(0, bytes - structuralWork));
    if (bytes > MIRROR_CACHE_MAX_SESSION_BYTES) {
      scanState.droppedSessions += 1;
      continue;
    }
    byId.set(session.id as string, {
      session,
      bytes,
      activityAt: sessionListActivityTime(session),
    });
  }
  const sorted = [...byId.values()]
    .sort((a, b) => b.activityAt - a.activityAt)
    .slice(0, MAX_CACHED_SESSIONS_PER_DEVICE);
  const maxSessionArrayBytes = Math.max(0, MIRROR_CACHE_MAX_ITEM_BYTES - baseDeviceBytes);
  const sessions: Record<string, unknown>[] = [];
  let sessionsBytes = 0;
  for (const entry of sorted) {
    const added = entry.bytes + (sessions.length > 0 ? 1 : 0);
    if (sessionsBytes + added > maxSessionArrayBytes) break;
    sessionsBytes += added;
    sessions.push(entry.session);
  }
  return { sessions, sessionsBytes };
}

export async function handleMirrorCachePutSessionList(
  cache: MirrorCache,
  devices: unknown,
  enqueueRetry: (
    root: string,
    paths?: readonly string[],
    barriers?: readonly string[],
    tombstones?: readonly string[],
  ) => Promise<void> = enqueuePurge,
  expectedOwnerToken?: unknown,
  expectedAccountCounter?: unknown,
): Promise<{ ok: true }> {
  if (!Array.isArray(devices)) throwIpcError('INVALID_PARAMS', 'devices must be an array');
  // 先把外层数组截断,再在单遍显式循环里逐台按活跃度、扫描工作量与总输出字节预算收敛。
  // 顺序很重要:遍历前必须先 slice —— 否则超长 devices 数组会让 main 同步遍历全量并分配新数组,
  // 截断之后才是「设备数不多但某台带着几十万个 session」这一层(review: codex P1)。
  // 逐台**只挑需要的四个字段**,不做对象展开,同时共享总扫描工作预算(8MB,覆盖前置清洗/解析、
  // 结构拒绝分支与序列化)与总输出预算(4MB)并在达顶时早停 + 聚合告警,既消除 500 条合法会话(~540KB)
  // 被 512KB 单项预检整台丢弃的缺陷,又防止恶意 Renderer 借共享引用在 64×500 规模上放大 CPU 或日志写入。
  const boundedDevices: Array<{
    deviceId: string | undefined;
    deviceName: string | undefined;
    projectAliases?: CachedProjectAliases;
    sessions: Record<string, unknown>[];
  }> = [];
  const scanState: SessionListScanState = {
    remainingScanBytes: MIRROR_CACHE_MAX_SESSION_LIST_SCAN_BYTES,
    droppedSessions: 0,
    droppedAliases: 0,
    scanBudgetReached: false,
  };
  let totalBytes = 0;
  let payloadBudgetReached = false;
  for (const device of devices.slice(0, MIRROR_CACHE_MAX_INBOUND_DEVICES)) {
    if (scanState.remainingScanBytes <= 0) {
      scanState.scanBudgetReached = true;
      break;
    }
    if (!device || typeof device !== 'object' || Array.isArray(device)) continue;
    const source = device as {
      deviceId?: unknown;
      deviceName?: unknown;
      projectAliases?: unknown;
      sessions?: unknown;
    };
    const deviceId =
      typeof source.deviceId === 'string' && isCacheIdWithinLimit(source.deviceId, 'deviceId')
        ? source.deviceId
        : undefined;
    const aliasResult =
      deviceId !== undefined
        ? sanitizeInboundProjectAliases(source.projectAliases, scanState)
        : { chargedBytes: 0 };
    if (scanState.scanBudgetReached) break;
    const projectAliases = aliasResult.projectAliases;
    const header: {
      deviceId: string | undefined;
      deviceName: string | undefined;
      projectAliases?: CachedProjectAliases;
      sessions: Record<string, unknown>[];
    } = {
      deviceId,
      deviceName:
        typeof source.deviceName === 'string'
          ? source.deviceName.slice(0, MAX_CACHED_TEXT_CHARS)
          : undefined,
      ...(projectAliases ? { projectAliases } : {}),
      sessions: [],
    };
    const baseBytes = Buffer.byteLength(JSON.stringify(header) ?? '', 'utf8');
    chargeScanBudget(scanState, Math.max(0, baseBytes - aliasResult.chargedBytes));
    if (totalBytes + baseBytes > MIRROR_CACHE_MAX_TOTAL_BYTES) {
      payloadBudgetReached = true;
      break;
    }
    let sessionsBytes = 0;
    if (deviceId !== undefined && Array.isArray(source.sessions)) {
      const bounded = boundedDeviceSessions(source.sessions, baseBytes, scanState);
      header.sessions = bounded.sessions;
      sessionsBytes = bounded.sessionsBytes;
    }
    const deviceBytes = baseBytes + sessionsBytes;
    if (totalBytes + deviceBytes > MIRROR_CACHE_MAX_TOTAL_BYTES) {
      payloadBudgetReached = true;
      break;
    }
    totalBytes += deviceBytes;
    boundedDevices.push(header);
    if (scanState.scanBudgetReached) break;
  }
  if (scanState.droppedAliases > 0) {
    log.warn(
      `mirror cache session-list: dropped oversized projectAliases on ${scanState.droppedAliases} device(s)`,
    );
  }
  if (scanState.droppedSessions > 0) {
    log.warn(
      `mirror cache session-list: dropped ${scanState.droppedSessions} oversized or invalid session(s)`,
    );
  }
  if (scanState.scanBudgetReached) {
    log.warn('mirror cache session-list: scan budget reached, ignoring the rest');
  }
  if (payloadBudgetReached) {
    log.warn('mirror cache session-list: payload budget reached, ignoring the rest');
  }
  const ownerRootAtHandler = ownerScopedUserDataPath('device-link-mirror-cache');
  const expectedOwner =
    typeof expectedOwnerToken === 'string'
    && expectedOwnerToken.length > 0
    && expectedOwnerToken.length <= MIRROR_CACHE_MAX_OWNER_TOKEN_LENGTH
    && expectedOwnerToken === cacheOwnerToken()
      ? ownerRootAtHandler
      : undefined;
  const expectedAccount =
    typeof expectedAccountCounter === 'number'
    && Number.isInteger(expectedAccountCounter)
    && expectedAccountCounter >= 0
      ? expectedAccountCounter
      : undefined;
  try {
    await cache.writeSessionList(boundedDevices, expectedOwner, expectedAccount);
  } catch (err) {
    // 快照写空(最后一台设备离场)或清理期间的补偿删除失败时,盘上会留着本该消失的设备
    // 元数据 —— 登记重试,而不是把失败咽下去。
    await queuePurgeRetry(err, enqueueRetry, 'writeSessionList');
  }
  return { ok: true };
}

/** 清理类失败 → 登记持久重试;其它错误照常抛。 */
async function queuePurgeRetry(
  err: unknown,
  enqueueRetry: (
    root: string,
    paths?: readonly string[],
    barriers?: readonly string[],
    tombstones?: readonly string[],
  ) => Promise<void>,
  where: string,
): Promise<void> {
  if (!(err instanceof MirrorCachePurgeError)) throw err;
  log.error(`${where} left ${err.remaining.length} path(s) behind; queued for retry`, err);
  // barriers = 自增失败的作废计数器 key:队列在补删前替我们自增,否则"内容取自清理之前、
  // put 迟到"的写入会在消化之后通过比对(见 MirrorCachePurgeError.barriers)。
  // tombstones = 还挂着的"清理没确认完成"墓碑 scope:补删成功后由队列撤掉,否则一次瞬时失败
  // 会让整个账号的缓存读永久不命中(见 MirrorCachePurgeError.tombstones)。
  await enqueueRetry(err.root, err.remaining, err.barriers, err.tombstones).catch(
    (queueErr: unknown) => {
      log.error(`failed to queue ${where} purge retry`, queueErr);
    },
  );
}

/**
 * 清掉**一台设备**的缓存(设备撤销访问 / 关闭被控 / 本机禁用控制)。
 *
 * 刻意只支持逐设备、**不提供**「整体清」入口:renderer 没有任何合法的无参调用方 ——
 * 登出清理是 main 内部直接调 `clearAll()`(见 teardownAuthAccountBoundary)。把
 * `deviceId` 缺失当成「授权抹掉整个 owner 缓存」,等于给一个固定的 preload 方法配上
 * 不必要的破坏力:renderer 若被 XSS,顶层 frame 的 sender 闸挡不住它(review: codex P1)。
 * 所以缺失 / 空白 / 非字符串一律 INVALID_PARAMS。
 */
const mirrorCacheDeviceClearListeners = new Set<(deviceId: string) => Promise<void> | void>();

export function registerMirrorCacheDeviceClearListener(
  listener: (deviceId: string) => Promise<void> | void,
): () => void {
  mirrorCacheDeviceClearListeners.add(listener);
  return () => {
    mirrorCacheDeviceClearListeners.delete(listener);
  };
}

export async function handleMirrorCacheClear(
  cache: MirrorCache,
  deviceId: unknown,
  enqueueRetry: (
    root: string,
    paths?: readonly string[],
    barriers?: readonly string[],
    tombstones?: readonly string[],
  ) => Promise<void> = enqueuePurge,
): Promise<{ ok: true }> {
  const device = requireCacheId(deviceId, 'deviceId');
  try {
    await cache.clearDevice(device);
  } catch (err) {
    // 文件删不掉(文件锁 / 权限)时登记重试:被撤销的对端正文不能就这么留在盘上,
    // 而 renderer 侧的清理是 fire-and-forget、没人会重试(review: codex P1)。
    await queuePurgeRetry(err, enqueueRetry, 'clearDevice');
  }
  return { ok: true };
}

/**
 * 窗口销毁后的退订重试(best-effort)。窗口已销毁、refcount 已无该窗口的 ref,无处「恢复引用」
 * 留给后续重试(那是普通 unsubscribe 路径 handleUnsubscribe 的做法,且恢复死窗口的 ref 会让它
 * 永久挂着、阻断其它窗口的 unsubscribe)。故这里改用**有限退避主动重试**:
 *  - timeout(链路在、帧丢)→ 重试多半成功,堵住「被控端继续推送已无 UI 订阅的 topic」的泄漏;
 *  - NOT_CONNECTED(链路断)→ 重试也失败,但被控端会在 link-close 时 clearController 清掉本控制端
 *    整张订阅表兜底,故用尽即放弃可接受。
 * sleep 可注入便于单测。
 */
export async function retryUnsubscribeAfterWindowGone(
  unsubscribe: (deviceId: string, topics: string[]) => Promise<InvokeResultPayload>,
  deviceId: string,
  topics: string[],
  opts: { attempts?: number; sleep?: (ms: number) => Promise<void> } = {},
): Promise<void> {
  const attempts = opts.attempts ?? 3;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  for (let i = 0; i < attempts; i++) {
    try {
      const r = await unsubscribe(deviceId, topics);
      if (r.ok) return;
    } catch {
      // 落到退避重试
    }
    if (i < attempts - 1) await sleep(Math.min(500 * 2 ** i, 3000));
  }
  log.debug(`unsubscribe after window-gone gave up: ${deviceId} topics=${topics.join(',')}`);
}

// ─── 注册(Electron adapter)──────────────────────────────────────────────────

export function registerDeviceLinkIpc(deps: DeviceLinkIpcDeps = defaultDeps()): void {
  // 「允许我的其他设备 SSH 到这台电脑」的设置入口(ssh-access/ipc.desktop.ts)，与远程连接设置同一页。
  registerSshAccessIpc();
  const diagnosticsLog = createLogger('device-link:ipc-diagnostics');
  const diagnostics = createDeviceLinkIpcDiagnostics((event, fields, level) =>
    level === 'debug' ? diagnosticsLog.debug(event, fields) : diagnosticsLog.info(event, fields),
  );
  // Submit the final partial interval at shutdown start, giving the async log
  // writer the subsequent cleanup phases to drain before app.exit().
  onQuit('device-link-ipc-diagnostics', diagnostics.flush, 'sync');
  const deviceCodes = new LocalDeviceCodeSessions();
  const deviceCodeScope = (event: import('electron').IpcMainInvokeEvent): string => {
    assertTrustedAppRendererEvent(event);
    requireDeviceLinkCapability();
    if (isAppSessionBoundaryPending() || getActiveAppSession().mode !== 'cloud' || event.sender.isDestroyed())
      throwIpcError('PRECONDITION_FAILED', 'Remote authorization unavailable');
    const frame = event.senderFrame!;
    return JSON.stringify([activeOwnerScopeKey(), event.sender.id, frame.processId, frame.routingId]);
  };
  // Local-only reads from the initiating frame; never a broadcast, mirror or remote invoke.
  ipcMain.handle(PLUGIN_OAUTH_DEVICE_CODE_CHANNEL, async (event, raw: unknown) => {
    const scope = deviceCodeScope(event);
    try { return await deviceCodes.handle(scope, raw); }
    catch { throwIpcError('PRECONDITION_FAILED', 'Authorization code unavailable; retry from the current card'); }
  });
  const skillConfirmations = new Set<number>();
  ipcMain.handle('device-link:confirm-skill-mutation', async (event, raw: unknown) => {
    assertTrustedAppRendererEvent(event);
    requireDeviceLinkCapability();
    const request = (raw ?? {}) as { deviceId?: unknown; operationId?: unknown };
    const deviceId = requireString(request.deviceId, 'deviceId');
    const operationId = requireString(request.operationId, 'operationId');
    if (
      deviceId.length > 256 || operationId.length > 64 || parseSharedTaskPeer(deviceId) ||
      isProviderSharePeer(deviceId) || deviceId === getDeviceId()
    ) throwIpcError('INVALID_PARAMS', 'Expected a same-account computer');
    const owner = activeOwnerScopeKey();
    const peerCurrent = capturePluginOauthPeer(deviceId);
    const parent = BrowserWindow.fromWebContents(event.sender);
    if (!parent || parent.isDestroyed() || skillConfirmations.has(event.sender.id)) {
      throwIpcError('PRECONDITION_FAILED', 'Skill confirmation unavailable');
    }
    let navigated = false;
    const invalidate = () => { navigated = true; };
    event.sender.on('did-start-navigation', invalidate);
    const current = () => {
      peerCurrent();
      assertTrustedAppRendererEvent(event);
      assertControlTargetEnabled(deps, deviceId);
      if (
        navigated || parent.isDestroyed() || event.sender.isDestroyed() ||
        isAppSessionBoundaryPending() || owner !== activeOwnerScopeKey()
      ) throwIpcError('PRECONDITION_FAILED', 'Skill confirmation expired');
    };
    skillConfirmations.add(event.sender.id);
    try {
      return await confirmRemoteSkillMutation({
        current,
        invoke: async (action, input) => {
          const response = await deps.invoke(deviceId, REMOTE_RESOURCE_INVOKE_CHANNEL, [{
            collectionId: 'skills', actionId: `management:${action}`,
            client: { protocolVersion: REMOTE_RESOURCE_PROTOCOL_VERSION, primitives: [] }, input,
          }]);
          if (!response.ok) throwIpcError('PRECONDITION_FAILED', 'Skill confirmation unavailable');
          return (response.result as { result?: unknown })?.result;
        },
        prompt: async facts => {
          const device = deps.readLastKnownDeviceNames()[deviceId] ?? deviceId;
          const message = t(`skillhub.remote.confirm.${facts.kind}`)
            .replace('{{name}}', () => facts.name)
            .replace('{{device}}', () => device)
            .replace('{{version}}', () => facts.version ?? '');
          const detail = facts.kind === 'uninstall'
            ? t(facts.linkOnly ? 'skillhub.management.unlinkDescription' : 'skillhub.management.trashDescription')
            : t('skillhub.remote.confirm.installDescription');
          const { response } = await dialog.showMessageBox(parent, {
            type: 'warning', title: message, message, detail,
            buttons: [t('commonUi.confirmDialog.confirm'), t('commonUi.confirmDialog.cancel')],
            defaultId: 1, cancelId: 1, noLink: true,
          });
          return response === 0;
        },
      }, operationId);
    } finally {
      skillConfirmations.delete(event.sender.id);
      event.sender.removeListener('did-start-navigation', invalidate);
    }
  });
  // The native picker grants only this file; no renderer-supplied filesystem path.
  ipcMain.handle('device-link:pick-plugin-package', async (event, raw: unknown) => {
    assertTrustedAppRendererEvent(event);
    requireDeviceLinkCapability();
    const deviceId = requireString(raw, 'deviceId');
    if (parseSharedTaskPeer(deviceId) || isProviderSharePeer(deviceId) || deviceId === getDeviceId()) throwIpcError('INVALID_PARAMS', 'Expected a same-account target computer');
    const owner = activeOwnerScopeKey(), peerCurrent = capturePluginOauthPeer(deviceId);
    const assertCurrent = () => {
      peerCurrent(); assertTrustedAppRendererEvent(event);
      if (event.sender.isDestroyed() || isAppSessionBoundaryPending() || owner !== activeOwnerScopeKey())
        throwIpcError('PRECONDITION_FAILED', 'Plugin upload is no longer current');
      assertControlTargetEnabled(deps, deviceId);
    };
    assertCurrent();
    await deps.openLink(deviceId);
    assertCurrent();
    const caps = await deps.invoke(deviceId, REMOTE_RESOURCE_MANIFEST_CHANNEL, [{ client: { protocolVersion: REMOTE_RESOURCE_PROTOCOL_VERSION, primitives: [] } }]);
    assertCurrent();
    const manifest = caps.ok ? caps.result as { collections?: Array<{ id: string; actions?: Array<{ id: string }> }> } : null;
    if (!manifest?.collections?.some(c => c.id === 'plugins' && c.actions?.some(a => a.id === 'management:snapshot')))
      throwIpcError('UNSUPPORTED_CAPABILITY', 'Update Cindy on the target computer');
    const win = BrowserWindow.fromWebContents(event.sender);
    const options = { filters: [{ name: t('settings.ghosts.detail.exportFileType'), extensions: ['cindy'] }], properties: ['openFile' as const] };
    const picked = win ? await dialog.showOpenDialog(win, options) : await dialog.showOpenDialog(options);
    assertCurrent();
    if (picked.canceled || picked.filePaths.length !== 1) return null;
    const file = picked.filePaths[0];
    const stat = await pluginFileFs.lstat(file);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > PLUGIN_MEMBER_UPLOAD_MAX_ARCHIVE_BYTES) throwIpcError('GHOST_FILE_INVALID', 'Invalid plugin file');
    assertCurrent();
    const attachment = await tryUploadPeerAttachment(deviceId, file, 'application/octet-stream', deps.invoke, undefined, undefined, 'plugin-package');
    assertCurrent();
    if (!attachment) throwIpcError('UNSUPPORTED_CAPABILITY', 'Secure plugin file transfer is unavailable');
    return { attachment };
  });
  const localOauthDeps = (event: import('electron').IpcMainInvokeEvent): LocalOauthDeps => ({
    owner: () => !isAppSessionBoundaryPending() && getActiveAppSession().mode === 'cloud' ? activeOwnerScopeKey() : null,
    assertTarget: deviceId => {
      if (event.sender.isDestroyed()) throw new Error('OAUTH_BRIDGE_UNAVAILABLE');
      assertTrustedAppRendererEvent(event);
      assertControlTargetEnabled(deps, deviceId);
    },
    invoke: deps.invoke,
    localDeviceId: getDeviceId,
    identity: (deviceId, assertCurrent) => resolveOauthPeerIdentity({scope: currentOauthIdentityScope, invoke: deps.invoke}, deviceId, assertCurrent),
    trustIdentity: trustOauthPeer,
    openExternal: url => shell.openExternal(url),
    copyDeviceCode: code => copyPrivateDeviceCode(clipboard, code),
    presentBrowserAuthorization: (target, expiresAt, assertCurrent, reopen) =>
      deviceCodes.presentBrowser(deviceCodeScope(event), target, expiresAt, assertCurrent, reopen),
    presentDeviceCode: (target, prompt, assertCurrent, clearClipboard) => deviceCodes.present(deviceCodeScope(event), target, prompt, {
      assertCurrent,
      clearClipboard,
      copy: code => { copyPrivateDeviceCode(clipboard, code); },
      openExternal: url => shell.openExternal(url),
    }),
  });
  const authorizationFailed = (error: unknown): never => {
    if (error instanceof RemotePluginOauthUnsupportedError)
      throwIpcError('UNSUPPORTED_CAPABILITY', 'Update Cindy on the remote device to use remote plugin authorization');
    throwIpcError('PRECONDITION_FAILED', 'Remote authorization unavailable; retry from the current card');
  };
  ipcMain.handle(REMOTE_PLUGIN_SETTINGS_OPEN, async (event, raw: unknown) => {
    assertTrustedAppRendererEvent(event);
    try {
      return await openRemotePluginSettings(event.sender, localOauthDeps(event), raw);
    } catch {
      throwIpcError('PRECONDITION_FAILED', 'Remote plugin settings unavailable');
    }
  });
  ipcMain.handle(REMOTE_PLUGIN_SETTINGS_CLOSE, (event, id: unknown) => {
    assertTrustedAppRendererEvent(event);
    closeRemotePluginSettings(event.sender, id);
  });
  ipcMain.handle(REMOTE_PLUGIN_SETTINGS_DIRECTORY_ANSWER, async (event, raw: unknown) => {
    assertTrustedAppRendererEvent(event);
    try { await answerRemotePluginSettingsDirectory(event.sender, raw); }
    catch { throwIpcError('PRECONDITION_FAILED', 'Remote plugin directory request unavailable'); }
  });
  ipcMain.handle(REMOTE_PLUGIN_SETTINGS_MODEL_ANSWER, async (event, raw: unknown) => {
    assertTrustedAppRendererEvent(event);
    try { return await answerRemotePluginSettingsModelPicker(event.sender, raw); }
    catch { throwIpcError('PRECONDITION_FAILED', 'Remote plugin model picker unavailable'); }
  });
  const authorizationHandler = (mode: 'oauth' | 'secret' | 'connection' | 'input') => async (event: import('electron').IpcMainInvokeEvent, raw: unknown) => {
    assertTrustedAppRendererEvent(event);
    requireDeviceLinkCapability();
    try {
      return await (mode === 'input' ? handleSubmitInputHandoff : mode === 'connection' ? handleSubmitPluginConnection : mode === 'secret' ? handleSubmitPluginSecret : handleAssistPluginOauth)(localOauthDeps(event), raw);
    } catch (error) {
      return authorizationFailed(error);
    }
  };
  ipcMain.handle(PLUGIN_OAUTH_LOCAL_CHANNEL, authorizationHandler('oauth'));
  ipcMain.handle(PLUGIN_SECRET_LOCAL_CHANNEL, authorizationHandler('secret'));
  ipcMain.handle(PLUGIN_CONNECTION_LOCAL_CHANNEL, authorizationHandler('connection'));
  ipcMain.handle(INPUT_HANDOFF_REMOTE_LOCAL_CHANNEL, authorizationHandler('input'));
  // 代输入 screenshot step on another computer: the sealed picture returns to this window only.
  ipcMain.handle(INPUT_HANDOFF_REMOTE_PICTURE_CHANNEL, async (event, raw: unknown) => {
    assertTrustedAppRendererEvent(event);
    requireDeviceLinkCapability();
    try {
      return await handleOpenInputHandoffPicture(localOauthDeps(event), raw, event.sender.id);
    } catch (error) {
      return authorizationFailed(error);
    }
  });
  ipcMain.handle(INPUT_HANDOFF_REMOTE_PICTURE_ANSWER_CHANNEL, (event, raw: unknown) => {
    assertTrustedAppRendererEvent(event);
    return handleAnswerInputHandoffPicture(raw, event.sender.id);
  });
  const gated =
    <T extends unknown[]>(handler: (...args: T) => unknown) =>
    (...args: T) => {
      requireDeviceLinkCapability();
      return handler(...args);
    };
  // Keep the local keep-awake setting available without a Cindy account. The
  // setting is local-only and does not expose any remote-control capability.
  ipcMain.handle(DEVICE_LINK_INVOKE.GET_STATE, () => handleGetState(deps));
  ipcMain.handle(DEVICE_LINK_INVOKE.SET_ENABLED, (e, enabled: unknown) => {
    // Account capability does not identify the local page making a grant.
    // This rejects foreign frames; it is not proof of a human click within
    // a compromised app renderer.
    assertTrustedAppRendererEvent(e);
    return gated(handleSetEnabled)(deps, enabled);
  });
  ipcMain.handle(DEVICE_LINK_INVOKE.SET_REMOTE_TERMINAL_ENABLED, (e, enabled: unknown) => {
    assertTrustedAppRendererEvent(e);
    return gated(handleSetRemoteTerminalEnabled)(deps, enabled);
  });
  ipcMain.handle(DEVICE_LINK_INVOKE.SET_KEEP_AWAKE, (_e, enabled: unknown) =>
    handleSetKeepAwake(deps, enabled),
  );
  ipcMain.handle(DEVICE_LINK_INVOKE.SET_DEVICE_CONTROL_ENABLED, (e, payload: unknown) => {
    assertTrustedAppRendererEvent(e);
    requireDeviceLinkCapability();
    const p = (payload ?? {}) as { deviceId?: unknown; enabled?: unknown };
    return handleSetDeviceControlEnabled(deps, p.deviceId, p.enabled);
  });
  ipcMain.handle(DEVICE_LINK_INVOKE.CLOUD_COMPUTER_ENTRY, async event => {
    assertTrustedAppRendererEvent(event);
    return desktopCloudComputerClient.entry();
  });
  ipcMain.handle(DEVICE_LINK_INVOKE.CLOUD_COMPUTER_LIST, async (event) => {
    assertTrustedAppRendererEvent(event);
    return desktopCloudComputerClient.list();
  });
  ipcMain.handle(DEVICE_LINK_INVOKE.CLOUD_COMPUTER_POWER, async (event, payload: unknown) => {
    assertTrustedAppRendererEvent(event);
    return desktopCloudComputerClient.power(payload);
  });
  ipcMain.handle(DEVICE_LINK_INVOKE.CLOUD_COMPUTER_RECONNECT, async (event, payload: unknown) => {
    assertTrustedAppRendererEvent(event);
    const computerId =
      payload && typeof payload === 'object' && !Array.isArray(payload)
        ? (payload as { computerId?: unknown }).computerId
        : undefined;
    return desktopCloudComputerClient.reconnect(computerId);
  });
  ipcMain.handle(
    DEVICE_LINK_INVOKE.LIST_DEVICES,
    gated(() => handleListDevices(deps)),
  );
  ipcMain.handle(DEVICE_LINK_INVOKE.GET_PEER_LINKS, (e) => {
    // 新增的特权只读(本账号设备的链路拓扑):先拒外来 frame,再看账号能力。
    assertTrustedAppRendererEvent(e);
    return gated(() => handleGetPeerLinks(deps))();
  });
  ipcMain.handle(DEVICE_LINK_INVOKE.SET_PEER_PATH_PREFERENCE, (e, payload: unknown) => {
    assertTrustedAppRendererEvent(e);
    requireDeviceLinkCapability();
    const p = (payload ?? {}) as { deviceId?: unknown; preference?: unknown };
    return handleSetPeerPathPreference(deps, p.deviceId, p.preference);
  });
  ipcMain.handle(DEVICE_LINK_INVOKE.RENAME_DEVICE, (_e, payload: unknown) => {
    requireDeviceLinkCapability();
    const p = (payload ?? {}) as { deviceId?: unknown; name?: unknown };
    return handleRenameDevice(deps, p.deviceId, p.name);
  });
  ipcMain.handle(DEVICE_LINK_INVOKE.REJOIN, (e) => {
    // Brings this device back into the account's network: only the local app page may ask.
    assertTrustedAppRendererEvent(e);
    requireDeviceLinkCapability();
    return handleRejoin(deps);
  });
  ipcMain.handle(DEVICE_LINK_INVOKE.DELETE_DEVICE, (_e, payload: unknown) => {
    requireDeviceLinkCapability();
    const p = (payload ?? {}) as { deviceId?: unknown };
    return handleDeleteDevice(deps, p.deviceId);
  });
  ipcMain.handle(DEVICE_LINK_INVOKE.REPLACE_DEVICE_IDENTITY, (e) => {
    // 改的是本机身份并重启应用：只接受应用自己的页面，且只在已确认冲突时生效(由 deps 校验)。
    assertTrustedAppRendererEvent(e);
    requireDeviceLinkCapability();
    if (!deps.replaceDeviceIdentity) throwIpcError('PRECONDITION_FAILED', 'Device identity replacement is unavailable');
    return deps.replaceDeviceIdentity();
  });
  ipcMain.handle(DEVICE_LINK_INVOKE.OPEN_LINK, (e, payload: unknown) => {
    requireDeviceLinkCapability();
    const p = (payload ?? {}) as { deviceId?: unknown };
    return handleOpenLink(diagnostics.forWindow(deps, e.sender.id), p.deviceId);
  });
  ipcMain.handle(DEVICE_LINK_INVOKE.CLOSE_LINK, (_e, payload: unknown) => {
    requireDeviceLinkCapability();
    const p = (payload ?? {}) as { deviceId?: unknown; closeToken?: unknown };
    return handleCloseLink(deps, p.deviceId, p.closeToken);
  });
  // 多窗口订阅引用计数与可选读探测围栏:每个发起订阅或可选读探测的窗口(WebContents)挂一次 'destroyed' 清理,
  // 窗口关闭时释放它持有的全部引用与围栏表项,聚合出降零 topics 才向 relay 发 unsubscribe
  // (避免关一个窗口拆掉其它窗口还在用的订阅)。
  const optionalReadProbeFence = deps.getCloseEpoch
    ? createOptionalReadProbeFence(deps.getCloseEpoch)
    : null;
  const destroyedAttached = new Set<number>();
  const attachWindowCleanup = (sender: Electron.WebContents): void => {
    const windowId = sender.id;
    if (destroyedAttached.has(windowId)) return;
    destroyedAttached.add(windowId);
    sender.once('destroyed', () => {
      destroyedAttached.delete(windowId);
      optionalReadProbeFence?.clearWindow(windowId);
      for (const { deviceId, topics } of recordWindowGone(windowId)) {
        // 窗口已销毁、无 ref 可恢复 → 用有限退避主动重试,堵住 unsubscribe 一次失败后被控端
        // 对已无 UI 订阅的 topic 持续推送的泄漏(见 retryUnsubscribeAfterWindowGone)。
        if (topics.length > 0) {
          void retryUnsubscribeAfterWindowGone(
            diagnostics.forWindow(deps, windowId).unsubscribe,
            deviceId,
            topics,
          );
        }
      }
    });
  };
  const invokeDepsForWindow = (sender: Electron.WebContents): DeviceLinkIpcDeps => {
    const scoped = diagnostics.forWindow(deps, sender.id);
    if (!optionalReadProbeFence) return scoped;
    return {
      ...scoped,
      admitOptionalReadProbe: (deviceId, scheduling) => {
        if (scheduling && typeof scheduling === 'object' && 'optionalReadProbe' in scheduling) {
          attachWindowCleanup(sender);
        }
        return optionalReadProbeFence.admit(sender.id, deviceId, scheduling);
      },
    };
  };
  ipcMain.handle(DEVICE_LINK_INVOKE.INVOKE, (e, payload: unknown) => {
    requireDeviceLinkCapability();
    const p = (payload ?? {}) as { deviceId?: unknown; channel?: unknown; args?: unknown; scheduling?: unknown };
    if (isRemoteSkillApproval(p.channel, p.args)) throwIpcError('PERMISSION_DENIED', 'Skill approval requires the native confirmation');
    if (typeof p.deviceId === 'string' && parseProviderShareAgentDeviceId(p.deviceId)) {
      assertTrustedAppRendererEvent(e);
      return handleProviderShareInvoke(deps, p.deviceId, p.channel, p.args);
    }
    if (p.channel === 'maker:review:start') {
      assertTrustedAppRendererEvent(e);
      return withOutboundReviewConfirmation(
        (items) => confirmReviewArtifacts(e, items),
        () => handleInvoke(invokeDepsForWindow(e.sender), p.deviceId, p.channel, p.args),
      );
    }
    const interactiveAttachmentSend = ['maker:send', 'maker:steer', 'maker:input:enqueue', 'maker:input:steer', 'maker:input:update-content'].includes(String(p.channel))
      && !(p.scheduling && typeof p.scheduling === 'object' && 'background' in p.scheduling && p.scheduling.background === true);
    if (interactiveAttachmentSend) {
      assertTrustedAppRendererEvent(e);
      const owner = getActiveAppSession();
      const transfer = new AbortController();
      const cancel = () => transfer.abort();
      const frame = e.senderFrame;
      const targetWindow = BrowserWindow.fromWebContents(e.sender);
      const assertCurrent = () => {
        const current = getActiveAppSession();
        // 命中条件要能从日志反推(#10852 P1):守卫覆盖所有前台发送通道,
        // 不能再说「附件确认」——没有附件确认的发送也会走到这里。
        // sender 已销毁就不再读 frame / window:原来的 `||` 链在 isDestroyed()
        // 处就停住,销毁后再读 detached / mainFrame / isDestroyed() 可能直接抛
        // Electron 的「对象已失效」,把一次中止变成莫名失败(#10906 review)。
        // 这些条件在 resolveSendScopeReason 里都排在上面的项目之后,跳过不改变命中项。
        const senderDestroyed = e.sender.isDestroyed();
        const reason = resolveSendScopeReason({
          aborted: transfer.signal.aborted,
          boundaryPending: isAppSessionBoundaryPending(),
          ownerDataOwnerId: owner.dataOwnerId,
          ownerGeneration: owner.generation,
          currentDataOwnerId: current.dataOwnerId,
          currentGeneration: current.generation,
          senderDestroyed,
          frameMissing: !frame,
          frameDetached: senderDestroyed ? false : frame?.detached ?? false,
          frameIsMainFrame: senderDestroyed || !frame ? false : e.sender.mainFrame === frame,
          windowMissing: !targetWindow,
          windowDestroyed: senderDestroyed ? false : targetWindow?.isDestroyed() ?? false,
        });
        if (reason) {
          log.warn('device-link send scope is no longer current', {
            reason,
            channel: String(p.channel),
          });
          // 文案走 i18n(#10906 review P1):渲染层对未登记的码只能回落原文,硬编码英文
          // 会让所有语言都看到英文。命中条件仍只进上面的日志。
          throwIpcError('PERMISSION_DENIED', t(sendScopeReasonI18nKey(reason)));
        }
        assertTrustedAppRendererEvent(e);
      };
      const scopedDeps = invokeDepsForWindow(e.sender);
      // This guard also runs immediately before final message dispatch, after all file awaits.
      const guardedDeps: DeviceLinkIpcDeps = {
        ...scopedDeps,
        invoke: (...args) => {
          assertCurrent();
          if (args[1] === p.channel) releaseSourceFileAccessUploads();
          return scopedDeps.invoke(...args);
        },
      };
      const unsubscribe = onAppSessionInvalidated(cancel);
      e.sender.on('destroyed', cancel);
      const onNavigation = (_event: unknown, _url: string, inPlace: boolean, isMainFrame: boolean) => {
        // HashRouter task switches keep the same trusted document and must not
        // cancel its in-flight sends. Replacing that document still revokes the
        // transfer, alongside the owner/window/frame checks in assertCurrent.
        if (isMainFrame && !inPlace) cancel();
      };
      e.sender.on('did-start-navigation', onNavigation);
      return withSourceFileAccessRecovery({
        assertCurrent,
        signal: transfer.signal,
        selectFile: async (source) => {
          assertCurrent();
          const selected = await dialog.showOpenDialog(targetWindow!, {
            title: t('attachmentAccessConfirmation.title'),
            message: t('attachmentAccessConfirmation.message'),
            buttonLabel: t('attachmentAccessConfirmation.button'),
            defaultPath: source,
            properties: ['openFile'],
          });
          assertCurrent();
          return selected.canceled || selected.filePaths.length !== 1 ? null : selected.filePaths[0];
        },
      }, () => handleInvoke(guardedDeps, p.deviceId, p.channel, p.args, p.scheduling)).finally(() => {
        unsubscribe();
        e.sender.removeListener('destroyed', cancel);
        e.sender.removeListener('did-start-navigation', onNavigation);
      });
    }
    return handleInvoke(invokeDepsForWindow(e.sender), p.deviceId, p.channel, p.args, p.scheduling);
  });
  ipcMain.handle(DEVICE_LINK_INVOKE.SUBSCRIBE, (e, payload: unknown) => {
    requireDeviceLinkCapability();
    const p = (payload ?? {}) as { deviceId?: unknown; topics?: unknown };
    attachWindowCleanup(e.sender);
    return handleSubscribe(diagnostics.forWindow(deps, e.sender.id), p.deviceId, p.topics, e.sender.id);
  });
  ipcMain.handle(DEVICE_LINK_INVOKE.UNSUBSCRIBE, (e, payload: unknown) => {
    requireDeviceLinkCapability();
    const p = (payload ?? {}) as { deviceId?: unknown; topics?: unknown };
    return handleUnsubscribe(
      diagnostics.forWindow(deps, e.sender.id), p.deviceId, p.topics, e.sender.id,
    );
  });
  ipcMain.handle(DEVICE_LINK_INVOKE.DISCONNECT_ALL, (e) => {
    assertTrustedAppRendererEvent(e);
    requireDeviceLinkCapability();
    resetSubscriptionRefcount(); // 整体断开 → 清空引用,后续重连各窗口重订阅
    return handleDisconnectAll(deps);
  });
  ipcMain.handle(DEVICE_LINK_INVOKE.REVOKE, (e, payload: unknown) => {
    assertTrustedAppRendererEvent(e);
    requireDeviceLinkCapability();
    const p = (payload ?? {}) as { deviceId?: unknown };
    return handleRevoke(deps, p.deviceId);
  });
  ipcMain.handle(DEVICE_LINK_INVOKE.RESTORE, (e, payload: unknown) => {
    assertTrustedAppRendererEvent(e);
    requireDeviceLinkCapability();
    const p = (payload ?? {}) as { deviceId?: unknown };
    return handleRestore(deps, p.deviceId);
  });
  // 远程会话镜像缓存。三道闸:
  //  1. assertTrustedAppRendererEvent:必须来自 Cindy 自己登记过的应用窗口**顶层页面**。
  //     capability 只证明「当前登着云账号」,不证明调用者是可信 frame —— 带 preload 的窗口被
  //     导航到不可信内容时,读 handler 能吐出缓存的聊天正文,put/clear 能改写或抹掉
  //     owner 作用域的数据(review: codex P1)。
  //  2. requireDeviceLinkCapability:没账号就不存在远程会话,读写一律不放行。
  //  3. **clear 只过第 1 道** —— 设备被撤销 / 关掉控制时要能清,而那可能发生在 capability
  //     已经掉下去之后。它只接受非空 deviceId(逐设备),不提供「清全部」入口:登出清理
  //     由 main 内部直接调 clearAll,renderer 不需要这个破坏力。
  ipcMain.handle(DEVICE_LINK_INVOKE.MIRROR_CACHE_GET_MESSAGES, (e, payload: unknown) => {
    assertTrustedAppRendererEvent(e);
    requireDeviceLinkCapability();
    const p = (payload ?? {}) as { deviceId?: unknown; sessionId?: unknown };
    return handleMirrorCacheGetMessages(getMirrorCache(), p.deviceId, p.sessionId);
  });
  ipcMain.handle(DEVICE_LINK_INVOKE.MIRROR_CACHE_PUT_MESSAGES, (e, payload: unknown) => {
    assertTrustedAppRendererEvent(e);
    requireDeviceLinkCapability();
    const p = (payload ?? {}) as {
      deviceId?: unknown;
      sessionId?: unknown;
      messages?: unknown;
      expectedInvalidation?: unknown;
      expectedOwnerToken?: unknown;
      expectedAccountCounter?: unknown;
      historyView?: unknown;
      mergeListMessage?: unknown;
    };
    return handleMirrorCachePutMessages(
      getMirrorCache(),
      p.deviceId,
      p.sessionId,
      p.messages,
      undefined,
      p.expectedInvalidation,
      p.expectedOwnerToken,
      p.expectedAccountCounter,
      p.historyView,
      p.mergeListMessage,
    );
  });
  ipcMain.handle(DEVICE_LINK_INVOKE.MIRROR_CACHE_GET_SESSION_LIST, (e) => {
    assertTrustedAppRendererEvent(e);
    requireDeviceLinkCapability();
    return handleMirrorCacheGetSessionList(getMirrorCache());
  });
  ipcMain.handle(DEVICE_LINK_INVOKE.MIRROR_CACHE_PUT_SESSION_LIST, (e, payload: unknown) => {
    assertTrustedAppRendererEvent(e);
    requireDeviceLinkCapability();
    const p = (payload ?? {}) as {
      devices?: unknown;
      expectedOwnerToken?: unknown;
      expectedAccountCounter?: unknown;
    };
    return handleMirrorCachePutSessionList(
      getMirrorCache(),
      p.devices,
      undefined,
      p.expectedOwnerToken,
      p.expectedAccountCounter,
    );
  });
  ipcMain.handle(DEVICE_LINK_INVOKE.MIRROR_CACHE_CLEAR, async (e, payload: unknown) => {
    assertTrustedAppRendererEvent(e);
    const p = (payload ?? {}) as { deviceId?: unknown };
    const result = await handleMirrorCacheClear(getMirrorCache(), p.deviceId);
    if (typeof p.deviceId === 'string' && p.deviceId.trim()) {
      const device = p.deviceId.trim();
      await Promise.all([
        remotePluginIconCache.clearDevice(device).catch(() => undefined),
        ...[...mirrorCacheDeviceClearListeners].map((listener) =>
          Promise.resolve(listener(device)).catch(() => undefined),
        ),
      ]);
    }
    return result;
  });
  ipcMain.handle(DEVICE_LINK_INVOKE.MIRROR_CACHE_GET_PLUGIN_ICONS, (e, payload: unknown) => {
    assertTrustedAppRendererEvent(e);
    requireDeviceLinkCapability();
    const p = (payload ?? {}) as { deviceId?: unknown };
    const device = requireCacheId(p.deviceId, 'deviceId');
    return remotePluginIconCache.getForDevice(device);
  });
  ipcMain.handle(DEVICE_LINK_INVOKE.MIRROR_CACHE_PUT_PLUGIN_ICONS, async (e, payload: unknown) => {
    assertTrustedAppRendererEvent(e);
    requireDeviceLinkCapability();
    const p = (payload ?? {}) as { deviceId?: unknown; refs?: unknown; icons?: unknown };
    const device = requireCacheId(p.deviceId, 'deviceId');
    const refs = Array.isArray(p.refs) ? p.refs.filter((r): r is string => typeof r === 'string') : [];
    const icons: Record<string, string> = {};
    if (p.icons && typeof p.icons === 'object' && !Array.isArray(p.icons)) {
      for (const [ref, dataUrl] of Object.entries(p.icons as Record<string, unknown>)) {
        if (typeof dataUrl === 'string') icons[ref] = dataUrl;
      }
    }
    await remotePluginIconCache.putForDevice(device, refs, icons);
    return { ok: true as const };
  });

  ipcMain.handle(DEVICE_LINK_INVOKE.OFFLINE_INBOX_INTENTS_LIST, (e) => {
    assertTrustedAppRendererEvent(e);
    requireDeviceLinkCapability();
    return getOfflineInboxIntentStore().list();
  });
  ipcMain.handle(DEVICE_LINK_INVOKE.OFFLINE_INBOX_INTENTS_UPSERT, async (e, payload: unknown) => {
    assertTrustedAppRendererEvent(e);
    requireDeviceLinkCapability();
    const p = (payload ?? {}) as { intent?: unknown };
    const intents = await getOfflineInboxIntentStore().upsert(p.intent);
    deps.broadcast(DEVICE_LINK_PUSH.OFFLINE_INBOX_INTENTS_CHANGED, { intents });
    return intents;
  });
  ipcMain.handle(DEVICE_LINK_INVOKE.OFFLINE_INBOX_INTENTS_REMOVE, async (e, payload: unknown) => {
    assertTrustedAppRendererEvent(e);
    requireDeviceLinkCapability();
    const p = (payload ?? {}) as { deviceId?: unknown; sessionId?: unknown };
    const deviceId = requireString(p.deviceId, 'deviceId');
    const sessionId = requireString(p.sessionId, 'sessionId');
    const intents = await getOfflineInboxIntentStore().remove(deviceId, sessionId);
    deps.broadcast(DEVICE_LINK_PUSH.OFFLINE_INBOX_INTENTS_CHANGED, { intents });
    return intents;
  });
  ipcMain.handle(DEVICE_LINK_INVOKE.OFFLINE_INBOX_INTENTS_CLEAR_DEVICE, async (e, payload: unknown) => {
    assertTrustedAppRendererEvent(e);
    const p = (payload ?? {}) as { deviceId?: unknown };
    const deviceId = requireString(p.deviceId, 'deviceId');
    const intents = await getOfflineInboxIntentStore().clearDevice(deviceId);
    deps.broadcast(DEVICE_LINK_PUSH.OFFLINE_INBOX_INTENTS_CHANGED, { intents });
    return intents;
  });

  configureDesktopWolTransport({
    getSelfDeviceId: () => getSelfDeviceId(),
    listAccountDevices: async () => readWolDirectorySnapshotForListResult(await handleListDevices(deps)),
    invokePeerWol: async (deviceId, request) => {
      const result = await deps.invoke(deviceId, WOL_WAKE_CHANNEL, [request], { background: true });
      if (result.ok) return result.result;
      throw Object.assign(new Error(result.error.message || result.error.code), {
        code: result.error.code,
      });
    },
    readPeerLinkIdentity: (deviceId) => readDesktopWolPeerLinkIdentity(deviceId),
  });

  ipcMain.handle(DEVICE_LINK_INVOKE.WOL_GET_STATUS, (e) => {
    assertTrustedAppRendererEvent(e);
    requireDeviceLinkCapability();
    return handleGetWolStatus();
  });
  ipcMain.handle(DEVICE_LINK_INVOKE.WOL_WAKE_DEVICE, (e, payload: unknown) => {
    assertTrustedAppRendererEvent(e);
    requireDeviceLinkCapability();
    const p = (payload ?? {}) as { targetDeviceId?: unknown; preferredProxyDeviceId?: unknown };
    return handleWakeDevice(p.targetDeviceId, p.preferredProxyDeviceId);
  });
  ipcMain.handle(DEVICE_LINK_INVOKE.WOL_SET_REMOTE_POWER_ENABLED, (e, enabled: unknown) => {
    assertTrustedAppRendererEvent(e);
    return handleSetRemotePowerControlEnabled(deps, enabled);
  });
  ipcMain.handle(DEVICE_LINK_INVOKE.WOL_REMOTE_POWER_DEVICE, (e, payload: unknown) => {
    assertTrustedAppRendererEvent(e);
    requireDeviceLinkCapability();
    const p = (payload ?? {}) as { targetDeviceId?: unknown; action?: unknown };
    return handleRemotePowerDevice(p.targetDeviceId, p.action);
  });
  ipcMain.handle(DEVICE_LINK_INVOKE.WOL_SET_TRUSTED_PROXY, (e, payload: unknown) => {
    assertTrustedAppRendererEvent(e);
    const p = (payload ?? {}) as { deviceId?: unknown; trusted?: unknown };
    return handleSetWolTrustedProxy(p.deviceId, p.trusted);
  });
}
