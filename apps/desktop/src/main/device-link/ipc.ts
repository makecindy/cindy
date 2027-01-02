import { REMOTE_DESKTOP_CHANNEL, parseRemoteDesktopRequest } from '@cindy/device-link';
import type { ViewerRelay } from '../remote-desktop-viewer/hostRelayCore.js';
import { onceWebContentsEvent, onWebContentsEvent, subscribeWebContentsEvents } from '../webContentsEventHubCore.js';
import { cachedProjectAliases, type CachedProjectAliases } from '@cindy/maker-shared/project-alias-sync';
import { promises as pluginFileFs } from 'node:fs';
import { PLUGIN_MEMBER_UPLOAD_MAX_ARCHIVE_BYTES } from '@cindy/plugin-protocol';
import { capturePluginOauthPeer } from '../plugin-oauth/runtime.js';
import { openRemotePluginSettings, closeRemotePluginSettings, answerRemotePluginSettingsDirectory, answerRemotePluginSettingsModelPicker } from '../cindy-brain/remotePluginSettingsController.js';
import { REMOTE_PLUGIN_SETTINGS_OPEN, REMOTE_PLUGIN_SETTINGS_CLOSE, REMOTE_PLUGIN_SETTINGS_DIRECTORY_ANSWER, REMOTE_PLUGIN_SETTINGS_MODEL_ANSWER } from '../../shared/remotePluginSettings.js';
import { WebGatewayError } from '../loopback-tunnel/webGateway.js';
import { createDesktopWebGateways } from '../loopback-tunnel/webGateway.desktop.js';
import { REMOTE_WEB_PAGE_OPEN } from '../../shared/remoteWebPage.js';
import { closeRemotePluginPreview, openRemotePluginPreview } from '../cindy-brain/remotePluginPreview.js';
import { REMOTE_PLUGIN_PREVIEW_CLOSE, REMOTE_PLUGIN_PREVIEW_OPEN } from '../../shared/remotePluginPreview.js';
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
  WEB_TUNNEL_CHANNEL,
} from '@cindy/device-link';
import { extractIpcError } from '../../shared/ipcError.js';
import { confirmRemoteSkillMutation, isRemoteSkillApproval } from './remoteSkillConfirmation';
import { t } from '../i18n.desktop';
import { confirmInWindow } from '../mainConfirmation.js';
import { createHash, randomBytes } from 'node:crypto';
import { ipcMain, shell, clipboard, dialog, BrowserWindow } from 'electron';
import { MCP_APPS_INVOKE } from '../../shared/mcpApps.js';
import { isGithubPluginWriteInvoke } from '../../shared/githubReadInvoke.js';
import { PLUGIN_ENGINES_INVOKE, parseOfferedPluginEngines } from '../../shared/pluginEngines.js';
import { currentOauthIdentityScope, trustOauthPeer } from '../plugin-oauth/desktopIdentity.js';
import { RemotePluginOauthUnsupportedError, resolveOauthPeerIdentity } from '../plugin-oauth/identityResolver.js';
import { deviceRejoinHints } from './rejoinHints.js';
import { MemberPolicyPublishedError } from './memberWriteFence.js';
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
import { registerRemoteControlConsentIpc } from './remoteControlConsentPrompt.js';
import { createIpcError, isIpcError, type IpcErrorCode } from '../../shared/ipc-errors';
import { ReviewArtifactAuthorizationError } from '../reviewer/reviewArtifactAuthorization.js';
import { decodeRemoteHistory } from '../../shared/remoteHistoryCache';
import {
  DEVICE_LINK_INVOKE,
  DEVICE_LINK_PUSH,
  type DeviceLinkDeviceView,
  type DeviceLinkPeerPathPreference,
  type DeviceLinkState,
  type KeepAwakePowerSource,
  type KeepAwakeState,
  type DeviceLinkPeerLinksSnapshot,
  type DeviceLinkWolPowerAction,
  type DeviceLinkWolPowerResult,
  type DeviceLinkWolStatusSnapshot,
  type DeviceLinkWolWakeResult,
} from '../../shared/deviceLinkIpc';
import { getKeepAwakeState } from './keepAwakePowerMonitor';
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
import { AgentNetRejoinError, type AgentNetRejoinOutcome } from './deviceRejoin.js';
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
  getUntrustedTransportDeviceIds,
  getRevokedByRemoteDeviceIds,
  clearPeerUntrustedTransport,
  clearDeviceResponsiveness,
  confirmMemberSettings,
  setRemoteControlEnabled,
  setKeepAwakeEnabled,
  setRemoteTerminalEnabled,
  setRemotePowerControlEnabled,
  setWolTrustedProxyDevice,
  getSelfDeviceId,
  getRemoteLinkCloseEpoch,
  onRemoteLinkClosed,
  rejoinThisDevice,
  openRemoteLink,
  closeRemoteLink,
  deviceShareCommand,
  remoteInvoke,
  providerShareHostInvoke,
  remoteSubscribe,
  remoteUnsubscribe,
  disconnectAllControllers,
  disconnectOneController,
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
  requestRemoteControlConsent,
} from './index';
import { deviceShareFailureReason } from './deviceShareManagementCore';
import { getActiveControllers } from './dispatch.desktop';
import { rewriteOutboundMedia, withPeerAttachmentUpload } from './outboundMedia';
import { withoutLocalSourceMissing } from '../../shared/attachmentSafety';
import { createDraftAttachmentUploads, readDraftAttachmentRequest, reportInterruptedAdd } from './draftAttachmentUploads.js';
import { createSentImageRetainer } from './remoteMediaPersistentCache';
import { withOutboundReviewConfirmation } from '../maker-ipc/reviewOutboundInput.js';
import { confirmReviewArtifacts } from '../reviewer/confirmReviewArtifacts.js';
import { releaseUploadedPeerAttachment, tryUploadPeerAttachment } from './filePeer';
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
import { agentNetDialEvidence, setAgentNetPeerPathPreference } from './agentNetRuntime.js';
import { activeOwnerScopeKey, ownerScopedUserDataPath } from '../appSessionState';
import { setDirectoryThrottleOwnerSource } from './directoryThrottle.js';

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
  claimRetiredCleanup,
  getWindowGeneration,
  isWindowRegistrationCurrent,
  recordSubscribe,
  recordUnsubscribe,
  recordWindowGone,
  settleRetiredCleanup,
  settleRetiredBatch,
  snapshotSubscriptions,
  topicsStillUnsubscribable,
  type WindowGoneSubscriptionBatch,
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

export interface DeviceLinkIpcDeps {
  hasOfflineDirectPath?(deviceId: string): boolean;
  isDeviceDataPathAvailable?(deviceId: string): boolean;
  isPeerControlAvailable?(deviceId: string): boolean;
  getPeerControlState?(deviceId: string): { online?: boolean; available?: boolean; disabled: boolean; remoteDesktopEnabled?: boolean };
  isPresenceFreshAfterRequest?(deviceId: string, requestEpoch: number): boolean;
  getState(): DeviceLinkState;
  getPeerLinks(): DeviceLinkPeerLinksSnapshot;
  setPeerPathPreference?(deviceId: string, preference: DeviceLinkPeerPathPreference): Promise<void>;
  setEnabled(enabled: boolean): Promise<void | string>;
  setRemoteTerminalEnabled?(enabled: boolean): Promise<void>;
  setKeepAwake(enabled: boolean, source?: KeepAwakePowerSource): Promise<void>;
  setRemotePowerControlEnabled?(enabled: boolean): Promise<void>;
  onDevicesListed?(
    devices: readonly WolAccountDevice[],
    meta?: { accountAuthoritative: boolean; directoryScope?: string },
  ): void;
  onDeviceDeleted?(deviceId: string): void;
  rejoin?(): Promise<{ agentNet: AgentNetRejoinOutcome }>;
  apiFetch<T>(path: string, opts?: { method?: string; body?: unknown; timeoutMs?: number; signal?: AbortSignal }): Promise<T>;
  openLink(deviceId: string): Promise<LinkAcceptPayload>;
  closeLink(deviceId: string, closeToken?: string): number;
  getCloseEpoch?(deviceId: string): number;
  admitOptionalReadProbe?(
    deviceId: string,
    scheduling: unknown,
  ): OptionalReadProbeAdmission;
  replaceDeviceIdentity?(): { restarting: true };
  invoke(deviceId: string, channel: string, args: unknown[], options?: { background?: boolean; diagnosticSource?: 'renderer'; preSend?: () => void; noResultCache?: boolean }): Promise<InvokeResultPayload>;
  onLinkClosed?(deviceId: string, listener: () => void): () => void;
  captureRemoteControlTargetAccess?(target: string): () => void;
  invokeProviderShareHost?(target: string, channel: string, args: unknown[]): Promise<InvokeResultPayload>;
  subscribe(deviceId: string, topics: string[]): Promise<InvokeResultPayload>;
  unsubscribe(deviceId: string, topics: string[]): Promise<InvokeResultPayload>;
  disconnectAll(): void;
  disconnectOne(deviceId: string): void;
  revoke(deviceId: string): Promise<void | string>;
  restore(deviceId: string): Promise<void | string>;
  setDeviceControlEnabled(deviceId: string, enabled: boolean): Promise<string[]>;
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
  rewriteOutboundMedia?(channel: string, args: unknown[], existing?: ReadonlySet<string>, signal?: AbortSignal): Promise<unknown[]>;
  onPeerAttachmentUploaded?(deviceId: string, ref: string): void;
  rewriteOutboundSessionReferences?(
    channel: string,
    args: unknown[],
    options?: OutboundSessionReferenceRewriteOptions,
  ): Promise<unknown[]>;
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
        ...getKeepAwakeState(s),
        ...(s.remotePowerControlEnabled === true ? { remotePowerControlEnabled: true } : {}),
        linkStatus: getDeviceLinkStatus(),
        directDataDeviceIds: getDirectDataDeviceIds(),
        connectionIssue: getDeviceLinkConnectionIssue(),
        standby: isDeviceLinkStandby(),
        identityConflict: getDeviceIdentityConflict(),
        controlledBy: getActiveControllers(),
        revokedControllers: s.revokedControllers,
        disabledControlDeviceIds: s.disabledControlDeviceIds,
        revokedByRemoteDeviceIds: getRevokedByRemoteDeviceIds(),
        unresponsiveDeviceIds: getUnresponsiveDeviceIds(),
        untrustedTransportDeviceIds: getUntrustedTransportDeviceIds(),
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
      clearPeerUntrustedTransport(deviceId);
      desktopWolService.forgetDevice(deviceId);
      void setWolTrustedProxyDevice(deviceId, false).catch(() => undefined);
    },
    rejoin: rejoinThisDevice,
    apiFetch: (path, opts) => deviceLinkApiFetch(path, opts),
    openLink: (deviceId: string) => openRemoteLink(deviceId, { explicit: true }),
    closeLink: closeRemoteLink,
    getCloseEpoch: getRemoteLinkCloseEpoch,
    onLinkClosed: onRemoteLinkClosed,
    replaceDeviceIdentity: () => replaceDeviceIdentityAndRestart(),
    invoke: (...args) => {
      requireDeviceLinkCapability();
      return remoteInvoke(...args);
    },
    invokeProviderShareHost: providerShareHostInvoke,
    subscribe: remoteSubscribe,
    unsubscribe: remoteUnsubscribe,
    disconnectAll: disconnectAllControllers,
    disconnectOne: disconnectOneController,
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

function remoteWebPageErrorCode(error: unknown): IpcErrorCode {
  if (error instanceof DeviceLinkError) return DEVICE_LINK_CODE_MAP[error.code] ?? 'INTERNAL';
  if (!(error instanceof WebGatewayError)) return extractIpcError(error)?.code ?? 'INTERNAL';
  switch (error.code) {
    case 'CHANNEL_NOT_ALLOWED': return 'DEVICE_LINK_CHANNEL_NOT_ALLOWED';
    case 'INVALID_TARGET':
    case 'WEB_TUNNEL_INVALID': return 'INVALID_PARAMS';
    case 'LINK_FAILED': return DEVICE_LINK_CODE_MAP[error.message] ?? 'DEVICE_LINK_UNAVAILABLE';
    default: return error.code;
  }
}

function rethrowDeviceLinkError(err: unknown): never {
  if (err instanceof DeviceLinkError) {
    throwIpcError(DEVICE_LINK_CODE_MAP[err.code] ?? 'INTERNAL', err.message);
  }
  throw err;
}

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

  return {
    remoteControlEnabled: false,
    remoteTerminalEnabled: false,
    keepAwake: state.keepAwake,
    ...(state.keepAwakeOnBattery !== undefined ? { keepAwakeOnBattery: state.keepAwakeOnBattery } : {}),
    ...(state.hasBattery !== undefined ? { hasBattery: state.hasBattery } : {}),
    ...(state.remotePowerControlEnabled === true ? { remotePowerControlEnabled: true } : {}),
    linkStatus: 'stopped',
    connectionIssue: null,
    standby: false,
    controlledBy: [],
    revokedControllers: [],
    disabledControlDeviceIds: [],
    revokedByRemoteDeviceIds: [],
    unresponsiveDeviceIds: [],
    untrustedTransportDeviceIds: [],
  };
}

export async function handleSetEnabled(
  deps: DeviceLinkIpcDeps,
  enabled: unknown,
): Promise<{ remoteControlEnabled: boolean; pending?: true; confirmationId?: string }> {
  if (typeof enabled !== 'boolean') {
    throwIpcError('INVALID_PARAMS', 'enabled must be a boolean');
  }
  let id: void | string;
  try {
    id = await deps.setEnabled(enabled);
  } catch (error) {
    if (error instanceof MemberPolicyPublishedError) {
      invalidateDeviceListCoalescing();
    }
    throw error;
  }
  invalidateDeviceListCoalescing();
  return id ? { remoteControlEnabled: enabled, pending: true, confirmationId: id } : { remoteControlEnabled: enabled };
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
  source?: unknown,
): Promise<Partial<KeepAwakeState>> {
  if (typeof enabled !== 'boolean') {
    throwIpcError('INVALID_PARAMS', 'enabled must be a boolean');
  }
  if (source !== undefined && source !== 'ac' && source !== 'battery') {
    throwIpcError('INVALID_PARAMS', 'source must be ac or battery');
  }
  if (source === undefined) await deps.setKeepAwake(enabled);
  else await deps.setKeepAwake(enabled, source);
  if (source === 'battery') return { keepAwakeOnBattery: enabled };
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
  if (action !== 'sleep' && action !== 'restart' && action !== 'shutdown') {
    throwIpcError('INVALID_PARAMS', 'action must be sleep, restart, or shutdown');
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

export async function handleRejoin(deps: DeviceLinkIpcDeps): Promise<{ agentNet: AgentNetRejoinOutcome }> {
  if (!deps.rejoin) throwIpcError('INTERNAL', 'rejoin unavailable');
  try {
    return await deps.rejoin();
  } catch (error) {
    const message = error instanceof Error ? error.message : '';
    if (message === 'DEVICE_REJOIN_UNSUPPORTED') throwIpcError('NOT_FOUND', message);
    if (error instanceof AgentNetRejoinError && error.outcome === 'requires-approval') {
      throwIpcError('AGENT_NET_REJOIN_REQUIRES_APPROVAL', message);
    }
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
  let disabledControlDeviceIds: string[];
  try {
    disabledControlDeviceIds = await deps.setDeviceControlEnabled(normalizedDeviceId, enabled);
  } catch (error) {
    if (error instanceof MemberPolicyPublishedError) {
      invalidateDeviceListCoalescing();
    }
    throw error;
  }
  invalidateDeviceListCoalescing();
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
  rejoinHints?: import('../../shared/deviceLinkIpc.js').DeviceRejoinHints;
  devices: DeviceLinkDeviceView[];
  accountDirectory?: true;
  stale?: true;
  partial?: true;
  displayBudget?: { remainingMs: number };
  retryAtMs?: number;
};

let deviceListRequestSequence = 0;
let latestDeviceListRequest: {
  owner: string;
  sequence: number;
  promise: Promise<DeviceListResult>;
  startedAt: number;
  joinable: boolean;
} | null = null;

function invalidateDeviceListCoalescing(): void {
  invalidateProviderDirectoryContinuity();
  if (latestDeviceListRequest) latestDeviceListRequest.joinable = false;
}
const DEVICE_LIST_COALESCE_WINDOW_MS = 300;

const DIRECTORY_READ_TIMEOUT_MS = 8_000;


function directoryRelayScope(): string {
  try {
    return resolveDeviceLinkApiBase();
  } catch {
    return '';
  }
}

function isAbortError(error: unknown): boolean {
  const name = (error as { name?: unknown } | null | undefined)?.name;
  return name === 'AbortError' || name === 'TimeoutError';
}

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
  let issuedSeq = 0;
    const request = readProviderDirectoryContinuity(() => {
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
        const retryAt = (error as { retryAt?: unknown } | null | undefined)?.retryAt;
        const servedBaseUrl = (error as { servedBaseUrl?: unknown } | null | undefined)?.servedBaseUrl;
        if (typeof retryAt === 'number' && Number.isFinite(retryAt)) {
          if (currentDirectoryThrottleOwner() === throttleOwner) {
            const scope =
              typeof servedBaseUrl === 'string' && servedBaseUrl !== '' ? servedBaseUrl : relay;
            recordDirectoryRetryDeadline(throttleOwner, scope, retryAt);
          }
        }
        if (isAbortError(error)) {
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
      if (directoryEpoch !== providerDirectoryGeneration()) return handleListDevices(deps);
      let latest = latestDeviceListRequest;
      if (latest && latest.sequence > sequence) return latest.promise;
      const partial = result.partial === true;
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
      const currentRelay = directoryRelayScope();
      if (authoritative) {
        clearDirectoryRetryDeadline(throttleOwner, currentRelay, issuedSeq);
      }
      const retryDeadlineMs = directoryRetryDeadline(throttleOwner, currentRelay);
      const reconciled = reconcileDeviceNames(
        result,
        deps,
        requestEpoch,
        authoritative && isLatestDirectorySnapshot,
        !isLatestDirectorySnapshot,
      );
      const wolRowAuthoritative = authoritative && isLatestDirectorySnapshot && Array.isArray(result.devices);
      const wolAccountAuthoritative = wolRowAuthoritative && result.accountDirectory === true;
      const wolSourceDirectoryScope = result.wolSourceDirectoryScope;
      const wolDirectoryScope = wolRowAuthoritative ? result.wolDirectoryScope : undefined;
      const wolPruneAuthoritative = Boolean(wolDirectoryScope);
      const wolDevices: WolAccountDevice[] = [];
      const projected: DeviceListResult = {
        devices: reconciled.devices.map(device => {
          const deviceId = device.deviceId;
          const nonMobile = !isMobilePlatform(device.platform);
          const retained = deps.hasOfflineDirectPath?.(deviceId) === true;
          const current = deps.getPeerControlState?.(deviceId);
          const controlAvailable = deps.isPeerControlAvailable?.(deviceId) !== false;
          const presenceFresh = deps.isPresenceFreshAfterRequest?.(deviceId, presenceRequestEpoch) === true;
          const evidence = appliedEvidence.get(deviceId);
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
        ...(partial ? { partial: true as const } : {}),
        displayBudget: { remainingMs: Math.max(0, remainingMs) },
        ...(retryDeadlineMs > 0 ? { retryAtMs: retryDeadlineMs } : {}),
      };
      if (authoritative && isLatestDirectorySnapshot && result.accountDirectory && remainingMs > 0
        && projected.devices.some(row => row.isSelf) && activeOwnerScopeKey() === owner && !isAppSessionBoundaryPending()) {
        projected.rejoinHints = deviceRejoinHints(result.devices, projected.devices);
      }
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
        void deps.rememberLastKnownDeviceName(device.deviceId, trimmedName);
      }
      if (device.name !== trimmedName) {
        name = trimmedName;
      }
    } else if (!trimmedName) {
      if (writeCache) {
        void deps.forgetLastKnownDeviceName(device.deviceId);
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
    invalidateDeviceListCoalescing();
  }
}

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

export function handleDisconnectOne(deps: DeviceLinkIpcDeps, deviceId: unknown): { ok: true } {
  if (typeof deviceId !== 'string' || !deviceId.trim()) {
    throwIpcError('INVALID_PARAMS', 'deviceId is required');
  }
  deps.disconnectOne(deviceId.trim());
  return { ok: true };
}

export async function handleRevoke(
  deps: DeviceLinkIpcDeps,
  deviceId: unknown,
): Promise<{ ok: true } | { ok: false; pending: true; confirmationId: string }> {
  if (typeof deviceId !== 'string' || !deviceId.trim()) {
    throwIpcError('INVALID_PARAMS', 'deviceId is required');
  }
  const id = await deps.revoke(deviceId);
  return id ? { ok: false, pending: true, confirmationId: id } : { ok: true };
}

export async function handleRestore(
  deps: DeviceLinkIpcDeps,
  deviceId: unknown,
): Promise<{ ok: true } | { ok: false; pending: true; confirmationId: string }> {
  if (typeof deviceId !== 'string' || !deviceId.trim()) {
    throwIpcError('INVALID_PARAMS', 'deviceId is required');
  }
  const id = await deps.restore(deviceId);
  return id ? { ok: false, pending: true, confirmationId: id } : { ok: true };
}

export { createOptionalReadProbeFence, type OptionalReadProbeFence } from './optionalReadProbeFence';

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
      callArgs = await withPeerAttachmentUpload(async (source, mime, signal) => {
        if (peer) return null;
        const ref = await tryUploadPeerAttachment(normalizedDeviceId, source, mime, deps.invoke, undefined, signal);
        if (ref) deps.onPeerAttachmentUploaded?.(normalizedDeviceId, ref);
        return ref;
      }, () =>
        withAgentNetMediaTarget(normalizedDeviceId, () => withSharedTaskMedia(peer?.role === 'host' ? peer.sharedTaskId : undefined,
          () => existing ? deps.rewriteOutboundMedia!(channel, callArgs, existing) : deps.rewriteOutboundMedia!(channel, callArgs))),
        createSentImageRetainer(normalizedDeviceId));
     } catch (err) {
       if (isIpcError(err) && (err.code === 'DEVICE_LINK_CHANNEL_NOT_ALLOWED'
         || err.code === 'DEVICE_LINK_MEDIA_ACCESS_DENIED')) {
         throw err;
       }
       if (isIpcError(err) && (err.code === 'PERMISSION_DENIED' || err.code === 'INVALID_PARAMS')) {
         throw err;
       }
       if (err instanceof ReviewArtifactAuthorizationError) {
         throwIpcError('PERMISSION_DENIED', err.message);
       }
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
    const background = scheduling && typeof scheduling === 'object'
      && 'background' in scheduling && typeof scheduling.background === 'boolean'
      ? scheduling.background
      : undefined;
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
      ...(background !== undefined ? { background } : {}),
      ...(probePreSend ? { preSend: probePreSend } : {}),
    };
    result = Object.keys(invokeOpts).length > 0
      ? await deps.invoke(normalizedDeviceId, channel, callArgs, invokeOpts)
      : await deps.invoke(normalizedDeviceId, channel, callArgs);
  } catch (err) {
    rethrowDeviceLinkError(err);
  }

  if (result.ok) return decodeModelSpeedPayload(channel, result.result);
  if (result.error.code === 'IPC_ERROR') {
    if (channel === 'local-db:messages:around-client-id' && scheduling && typeof scheduling === 'object'
        && 'requireStructuredHistoryMiss' in scheduling && scheduling.requireStructuredHistoryMiss === true) {
      throwIpcError('INTERNAL', result.error.message);
    }
    throw new Error(withoutLocalSourceMissing(result.error.message));
  }
  if (channel === 'local-db:messages:around-client-id' && result.error.code === 'NOT_FOUND') {
    throwIpcError('NOT_FOUND', result.error.message.replace(/^\[NOT_FOUND\]\s*/, ''));
  }
  throwIpcError(DEVICE_LINK_CODE_MAP[result.error.code] ?? 'INTERNAL', result.error.message);
  } finally {
    probeAdmission.release?.();
  }
}

const PROVIDER_SHARE_RENDERER_CHANNELS: ReadonlySet<string> = new Set([
  'maker:provider:list',
  'maker:get-capabilities',
  'maker:list-available-agents',
  'maker:agent:status',
  PLUGIN_ENGINES_INVOKE.LIST,
  PLUGIN_ENGINES_INVOKE.REFRESH,
]);

function projectProviderShareResult(channel: string, value: unknown): unknown {
  if (channel === 'maker:provider:list') return scrubSharedProviderCatalog(value);
  if (channel === PLUGIN_ENGINES_INVOKE.LIST) {
    return parseOfferedPluginEngines(value).map(({ reportsUsage: _reportsUsage, ...rest }) => rest);
  }
  if (channel === 'maker:agent:status') {
    const status = value && typeof value === 'object' ? value as { binaryReady?: unknown } : {};
    const continuity = readProviderMetadataContinuity(value);
    return { binaryReady: status.binaryReady === true,
      ...(continuity ? { providerContinuity: continuity } : {}) };
  }
  return value;
}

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
      if (!(error instanceof Error) || error.message !== 'Metadata scope changed' || !shareId
        || (channel !== 'maker:provider:list' && channel !== 'maker:get-capabilities')) throw error;
      const current = () => !isAppSessionBoundaryPending() && activeOwnerScopeKey() === owner
        && providerShareAccessEpoch(shareId) === access;
      if (!current()) throw error;
      if (await resolveRemoteAgentTargetWhenReady(agentDeviceId) !== target || !current()) throw error;
      assertTarget?.();
      const replacement = await read();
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
  if (isProviderShareRefusal(result.error.code, result.error.message)) refuseProviderShare(parseProviderShareAgentDeviceId(agentDeviceId) ?? undefined);
  if (result.error.code === 'IPC_ERROR') throw new Error(result.error.message);
  throwIpcError(DEVICE_LINK_CODE_MAP[result.error.code] ?? 'INTERNAL', result.error.message);
}

function refuseProviderShare(shareId?: string): never {
  noteProviderShareAccessFailure(shareId);
  throwIpcError('REMOTE_AGENT_SHARE_UNAVAILABLE', 'The shared provider is not available right now');
}

function normalizeTopics(topics: unknown): string[] {
  return Array.isArray(topics) ? topics.filter((t): t is string => typeof t === 'string') : [];
}

function unwrapSubscribeResult(result: InvokeResultPayload): { ok: true } {
  if (result.ok) return { ok: true };
  if (result.error.code === 'IPC_ERROR') throw new Error(result.error.message);
  throwIpcError(DEVICE_LINK_CODE_MAP[result.error.code] ?? 'INTERNAL', result.error.message);
}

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
  const registration = Symbol();
  const generation = getWindowGeneration(windowId);
  recordSubscribe(windowId, normalizedDeviceId, topicList, registration);
  let result: InvokeResultPayload;
  try {
    result = await deps.subscribe(normalizedDeviceId, topicList);
  } catch (err) {
    recordUnsubscribe(windowId, normalizedDeviceId, topicList, registration);
    for (const batch of settleRetiredCleanup(windowId, normalizedDeviceId, topicList, registration, false)) {
      void retryUnsubscribeAfterWindowGone(
        deps.unsubscribe,
        batch.deviceId,
        batch.topics,
        { batch },
      );
    }
    rethrowDeviceLinkError(err);
  }
  if (!result.ok) {
    recordUnsubscribe(windowId, normalizedDeviceId, topicList, registration);
    for (const batch of settleRetiredCleanup(windowId, normalizedDeviceId, topicList, registration, false)) {
      void retryUnsubscribeAfterWindowGone(
        deps.unsubscribe,
        batch.deviceId,
        batch.topics,
        { batch },
      );
    }
  } else {
    const resumed = settleRetiredCleanup(windowId, normalizedDeviceId, topicList, registration, true);
    const retrying = new Set<string>();
    for (const batch of resumed) {
      for (const topic of topicsStillUnsubscribable(batch)) retrying.add(topic);
      void retryUnsubscribeAfterWindowGone(deps.unsubscribe, batch.deviceId, batch.topics, { batch });
    }
    const staleTopics = isWindowRegistrationCurrent(
      windowId, normalizedDeviceId, topicList, generation, registration,
    ) ? [] : topicList.filter((topic) => !retrying.has(topic) && !snapshotSubscriptions(normalizedDeviceId)
      .find((ref) => ref.deviceId === normalizedDeviceId)?.topics.includes(topic));
    if (staleTopics.length > 0) {
      void deps.unsubscribe(normalizedDeviceId, staleTopics).catch(() => undefined);
    }
  }
  return unwrapSubscribeResult(result);
}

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
  if (toUnsub.length === 0) return { ok: true };
  let result: InvokeResultPayload;
  try {
    result = await deps.unsubscribe(deviceId, toUnsub);
  } catch (err) {
    rethrowDeviceLinkError(err);
  }
  return unwrapSubscribeResult(result);
}

const MIRROR_CACHE_MAX_INBOUND_MESSAGES = 500;
const MIRROR_CACHE_MAX_INBOUND_DEVICES = 64;
const MIRROR_CACHE_MAX_INBOUND_SESSIONS_PER_DEVICE = 500;
const MIRROR_CACHE_MAX_ITEM_CHARS = 512 * 1024;
const MIRROR_CACHE_MAX_ITEM_BYTES = 512 * 1024;
const MIRROR_CACHE_MAX_TOTAL_BYTES = 4 * 1024 * 1024;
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

const MIRROR_CACHE_MAX_SESSION_BYTES = 32 * 1024;
const MIRROR_CACHE_SESSION_STRUCTURAL_BUDGET: StructuralBudget = {
  maxDepth: 6,
  maxNodes: 128,
  maxChars: MIRROR_CACHE_MAX_SESSION_BYTES,
};

const MIRROR_CACHE_MAX_PROJECT_ALIASES_BYTES = 64 * 1024;
const MIRROR_CACHE_PROJECT_ALIASES_STRUCTURAL_BUDGET: StructuralBudget = {
  maxDepth: 4,
  maxNodes: 4_000,
  maxChars: MIRROR_CACHE_MAX_PROJECT_ALIASES_BYTES,
};

const MIRROR_CACHE_MAX_SESSION_LIST_SCAN_BYTES = 2 * MIRROR_CACHE_MAX_TOTAL_BYTES;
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
  return Math.min(budget.maxChars, estimated);
}

function measureStructuralBudget(
  value: unknown,
  budget: StructuralBudget = DEFAULT_ITEM_STRUCTURAL_BUDGET,
): StructuralBudgetResult {
  let nodes = 0;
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
      for (const key in node) {
        if (!Object.prototype.hasOwnProperty.call(node, key)) continue;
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

let mirrorCacheReadGate: Promise<unknown> = Promise.resolve();

export function setMirrorCacheReadGate(gate: Promise<unknown>): void {
  mirrorCacheReadGate = gate.catch(() => undefined);
}

async function awaitMirrorCacheReadGate(): Promise<void> {
  await mirrorCacheReadGate;
}

async function mirrorCacheReadsBlocked(): Promise<boolean> {
  return hasPendingPurgeRecords();
}

const MIRROR_CACHE_OWNER_TOKEN_SECRET = randomBytes(32);

function ownerTokenForScope(scopeKey: string): string {
  return createHash('sha256')
    .update(MIRROR_CACHE_OWNER_TOKEN_SECRET)
    .update('\0')
    .update(scopeKey)
    .digest('base64url');
}

function cacheOwnerToken(): string {
  return ownerTokenForScope(activeOwnerScopeKey());
}

function finalMirrorCacheReadOwnerToken(
  ownerTokenAtStart: string,
  readOwnerRoot: string,
): string | undefined {
  const currentToken = cacheOwnerToken();
  const currentRoot = ownerScopedUserDataPath('device-link-mirror-cache');
  if (currentToken !== ownerTokenAtStart || readOwnerRoot !== currentRoot) return undefined;
  return currentToken;
}

const MIRROR_CACHE_MAX_ID_LENGTH = 256;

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
  if (await mirrorCacheReadsBlocked()) {
    log.warn('mirror cache read discarded: purge enqueued while reading');
    return { messages: [] };
  }
  const ownerToken = finalMirrorCacheReadOwnerToken(owner, read.ownerRoot);
  if (!ownerToken) {
    log.warn('mirror cache read discarded: account boundary moved while reading');
    return { messages: [] };
  }
  return {
    messages,
    ...(read.historyView !== undefined ? { historyView: read.historyView } : {}),
    invalidation: read.invalidation,
    ownerToken,
    accountCounter: read.accountCounter,
  };
}

function resolveMirrorCacheExpectedOwner(
  expectedOwnerToken: unknown,
): { ok: true; ownerRoot: string | undefined } | { ok: false } {
  if (expectedOwnerToken === undefined) {
    return { ok: true, ownerRoot: undefined };
  }
  if (
    typeof expectedOwnerToken === 'string'
    && expectedOwnerToken.length > 0
    && expectedOwnerToken.length <= MIRROR_CACHE_MAX_OWNER_TOKEN_LENGTH
    && expectedOwnerToken === cacheOwnerToken()
  ) {
    return { ok: true, ownerRoot: ownerScopedUserDataPath('device-link-mirror-cache') };
  }
  return { ok: false };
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
  const ownerResolution = resolveMirrorCacheExpectedOwner(expectedOwnerToken);
  if (!ownerResolution.ok) return { ok: true };
  const expectedOwner = ownerResolution.ownerRoot;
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
  if (await mirrorCacheReadsBlocked()) {
    log.warn('mirror cache read discarded: purge enqueued while reading');
    return { devices: [] };
  }
  const ownerToken = finalMirrorCacheReadOwnerToken(owner, read.ownerRoot);
  if (!ownerToken) {
    log.warn('mirror cache read discarded: account boundary moved while reading');
    return { devices: [] };
  }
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
  const ownerResolution = resolveMirrorCacheExpectedOwner(expectedOwnerToken);
  if (!ownerResolution.ok) return { ok: true };
  const expectedOwner = ownerResolution.ownerRoot;
  const expectedAccount =
    typeof expectedAccountCounter === 'number'
    && Number.isInteger(expectedAccountCounter)
    && expectedAccountCounter >= 0
      ? expectedAccountCounter
      : undefined;
  try {
    await cache.writeSessionList(boundedDevices, expectedOwner, expectedAccount);
  } catch (err) {
    await queuePurgeRetry(err, enqueueRetry, 'writeSessionList');
  }
  return { ok: true };
}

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
  await enqueueRetry(err.root, err.remaining, err.barriers, err.tombstones).catch(
    (queueErr: unknown) => {
      log.error(`failed to queue ${where} purge retry`, queueErr);
    },
  );
}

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
    await queuePurgeRetry(err, enqueueRetry, 'clearDevice');
  }
  return { ok: true };
}

export async function retryUnsubscribeAfterWindowGone(
  unsubscribe: (deviceId: string, topics: string[]) => Promise<InvokeResultPayload>,
  deviceId: string,
  topics: string[],
  opts: { attempts?: number; sleep?: (ms: number) => Promise<void>; batch?: WindowGoneSubscriptionBatch } = {},
): Promise<void> {
  const attempts = opts.attempts ?? 3;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const eligible = opts.batch ? claimRetiredCleanup(opts.batch) : () => topics;
  for (let i = 0; i < attempts; i++) {
    const eligibleTopics = eligible();
    if (eligibleTopics.length === 0) return;
    try {
      const r = await unsubscribe(deviceId, eligibleTopics);
      if (r.ok) {
        if (opts.batch) settleRetiredBatch(opts.batch, eligibleTopics);
        return;
      }
    } catch {
    }
    if (i < attempts - 1) await sleep(Math.min(500 * 2 ** i, 3000));
  }
  if (opts.batch) settleRetiredBatch(opts.batch, eligible());
  log.debug(`unsubscribe after window-gone gave up: ${deviceId} topics=${topics.join(',')}`);
}

export function isCrossDocumentMainFrameNavigation(
  detailsOrEvent: unknown,
  inPlace?: unknown,
  isMainFrame?: unknown,
): boolean {
  const details = detailsOrEvent as { isMainFrame?: unknown; isSameDocument?: unknown } | null | undefined;
  const mainFrame = typeof details?.isMainFrame === 'boolean' ? details.isMainFrame : isMainFrame;
  const sameDocument = typeof details?.isSameDocument === 'boolean' ? details.isSameDocument : inPlace;
  return Boolean(mainFrame) && !sameDocument;
}

export function registerDeviceLinkIpc(deps: DeviceLinkIpcDeps = defaultDeps(), viewerRelay?: ViewerRelay): void {
  registerSshAccessIpc();
  registerRemoteControlConsentIpc();
  const diagnosticsLog = createLogger('device-link:ipc-diagnostics');
  const diagnostics = createDeviceLinkIpcDiagnostics((event, fields, level) =>
    level === 'debug' ? diagnosticsLog.debug(event, fields) : diagnosticsLog.info(event, fields),
  undefined, agentNetDialEvidence);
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
  ipcMain.handle(PLUGIN_OAUTH_DEVICE_CODE_CHANNEL, async (event, raw: unknown) => {
    const scope = deviceCodeScope(event);
    try { return await deviceCodes.handle(scope, raw); }
    catch { throwIpcError('PRECONDITION_FAILED', 'Authorization code unavailable; retry from the current card'); }
  });
  const manageDeviceShare = async (event: import('electron').IpcMainInvokeEvent, raw: unknown) => {
    const scope = deviceCodeScope(event);
    try {
      if (scope !== deviceCodeScope(event)) throw new Error('DEVICE_SHARE_OWNER_CHANGED');
      const result = await deviceShareCommand(raw, remoteInvoke);
      if (scope !== deviceCodeScope(event)) throw new Error('DEVICE_SHARE_OWNER_CHANGED');
      return result;
    } catch (error) {
      log.warn(`device share command failed: ${deviceShareFailureReason(error)}`);
      throwIpcError('PRECONDITION_FAILED', 'Device sharing unavailable');
    }
  };
  ipcMain.handle('device-share:manage', manageDeviceShare);
  ipcMain.handle('device-share:prepare-project', manageDeviceShare);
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
    const offNavigation = onWebContentsEvent(event.sender, 'did-start-navigation', invalidate);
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
          return confirmInWindow(parent, {
            title: message,
            message,
            detail,
            confirmText: t('commonUi.confirmDialog.confirm'),
            cancelText: t('commonUi.confirmDialog.cancel'),
            confirmVariant: facts.kind === 'uninstall' ? 'destructive' : 'default',
          });
        },
      }, operationId);
    } finally {
      skillConfirmations.delete(event.sender.id);
      offNavigation();
    }
  });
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
  ipcMain.handle(REMOTE_PLUGIN_PREVIEW_OPEN, async (event, raw: unknown) => {
    assertTrustedAppRendererEvent(event);
    requireDeviceLinkCapability();
    const oauth = localOauthDeps(event);
    try {
      return await openRemotePluginPreview({
        owner: oauth.owner,
        assertTarget: oauth.assertTarget,
        invoke: deps.invoke,
        expiredPage: () => ({ title: t('chat.ghostPreview.remoteExpiredTitle'), body: t('chat.ghostPreview.remoteExpiredBody') }),
      }, raw);
    } catch {
      throwIpcError('PRECONDITION_FAILED', 'Remote plugin preview unavailable');
    }
  });
  const webGateways = createDesktopWebGateways({
    owner: () => (isAppSessionBoundaryPending() || !getAppCapabilities().canUseDeviceLink ? null : activeOwnerScopeKey()),
    assertTarget: deviceId => {
      if (isScopedPeer(deviceId) || deviceId === getDeviceId()) throwIpcError('INVALID_PARAMS', 'Expected a same-account target computer');
      assertControlTargetEnabled(deps, deviceId);
    },
    invoke: (deviceId, request) => deps.invoke(deviceId, WEB_TUNNEL_CHANNEL, [request], { noResultCache: true }),
    onLinkClosed: (deviceId, listener) => deps.onLinkClosed?.(deviceId, listener) ?? (() => undefined),
    page: kind => ({ title: t(`chat.remoteWebPage.${kind}Title`), body: t(`chat.remoteWebPage.${kind}Body`) }),
  });
  ipcMain.handle(REMOTE_WEB_PAGE_OPEN, async (event, raw: unknown) => {
    assertTrustedAppRendererEvent(event);
    requireDeviceLinkCapability();
    try {
      return await webGateways.open(raw);
    } catch (error) {
      const code = remoteWebPageErrorCode(error);
      log.warn('remote web page could not open', { code });
      throwIpcError(code, 'Remote web page unavailable');
    }
  });
  ipcMain.handle(REMOTE_PLUGIN_PREVIEW_CLOSE, (event, url: unknown) => {
    assertTrustedAppRendererEvent(event);
    return closeRemotePluginPreview(requireString(url, 'url'));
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
  ipcMain.handle(DEVICE_LINK_INVOKE.GET_STATE, () => handleGetState(deps));
  ipcMain.handle(DEVICE_LINK_INVOKE.SET_ENABLED, (e, enabled: unknown, id?: unknown) => {
    assertTrustedAppRendererEvent(e);
    if (enabled === 'confirm-published') {
      requireDeviceLinkCapability();
      return confirmMemberSettings(id).then(status => {
        if (!status) invalidateDeviceListCoalescing();
        return { pending: Boolean(status) };
      });
    }
    return gated(handleSetEnabled)(deps, enabled);
  });
  ipcMain.handle(DEVICE_LINK_INVOKE.SET_REMOTE_TERMINAL_ENABLED, (e, enabled: unknown) => {
    assertTrustedAppRendererEvent(e);
    return gated(handleSetRemoteTerminalEnabled)(deps, enabled);
  });
  ipcMain.handle(DEVICE_LINK_INVOKE.SET_KEEP_AWAKE, (e, enabled: unknown, source?: unknown) => {
    assertTrustedAppRendererEvent(e);
    return handleSetKeepAwake(deps, enabled, source);
  });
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
  ipcMain.handle(DEVICE_LINK_INVOKE.CLOUD_COMPUTER_RESTORED_MODEL, async (event, previous: unknown) => {
    assertTrustedAppRendererEvent(event);
    return desktopCloudComputerClient.restoredModel(previous);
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
  ipcMain.handle(DEVICE_LINK_INVOKE.CLOUD_COMPUTER_HOST_UPDATE_STATUS, async (event, payload: unknown) => {
    assertTrustedAppRendererEvent(event);
    const computerId =
      payload && typeof payload === 'object' && !Array.isArray(payload)
        ? (payload as { computerId?: unknown }).computerId
        : undefined;
    return desktopCloudComputerClient.hostUpdateStatus(computerId);
  });
  ipcMain.handle(DEVICE_LINK_INVOKE.CLOUD_COMPUTER_HOST_UPDATE, async (event, payload: unknown) => {
    assertTrustedAppRendererEvent(event);
    return desktopCloudComputerClient.requestHostUpdate(payload);
  });
  ipcMain.handle(
    DEVICE_LINK_INVOKE.LIST_DEVICES,
    gated(() => handleListDevices(deps)),
  );
  ipcMain.handle(DEVICE_LINK_INVOKE.GET_PEER_LINKS, (e) => {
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
  const optionalReadProbeFence = deps.getCloseEpoch
    ? createOptionalReadProbeFence(deps.getCloseEpoch)
    : null;
  const destroyedAttached = new Set<number>();
  const attachWindowCleanup = (sender: Electron.WebContents): void => {
    const windowId = sender.id;
    if (destroyedAttached.has(windowId)) return;
    destroyedAttached.add(windowId);
    const retireWindowSubscriptions = () => {
      for (const batch of recordWindowGone(windowId)) {
        if (batch.topics.length > 0) {
          void retryUnsubscribeAfterWindowGone(
            diagnostics.forWindow(deps, windowId).unsubscribe,
            batch.deviceId,
            batch.topics,
            { batch },
          );
        }
      }
    };
    const offNavigation = onWebContentsEvent(sender, 'did-start-navigation', (
      detailsOrEvent: unknown,
      _url: string,
      inPlace: boolean,
      isMainFrame: boolean,
    ) => {
      if (isCrossDocumentMainFrameNavigation(detailsOrEvent, inPlace, isMainFrame)) retireWindowSubscriptions();
    });
    const offRenderProcessGone = onWebContentsEvent(sender, 'render-process-gone', retireWindowSubscriptions);
    onceWebContentsEvent(sender, 'destroyed', () => {
      offNavigation();
      offRenderProcessGone();
      destroyedAttached.delete(windowId);
      optionalReadProbeFence?.clearWindow(windowId);
      retireWindowSubscriptions();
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
  const draftAttachmentUploads = createDraftAttachmentUploads();
  ipcMain.handle(DEVICE_LINK_INVOKE.INVOKE, (e, payload: unknown) => {
    requireDeviceLinkCapability();
    const p = (payload ?? {}) as { deviceId?: unknown; channel?: unknown; args?: unknown; scheduling?: unknown };
    if (viewerRelay && p.channel === REMOTE_DESKTOP_CHANNEL) {
      assertTrustedAppRendererEvent(e);
      if (!Array.isArray(p.args) || p.args.length !== 1) throwIpcError('INVALID_PARAMS', 'Invalid viewer probe');
      const probe = parseRemoteDesktopRequest(p.args[0]);
      if (
        probe.op !== 'capabilities'
        && probe.op !== 'screens'
        && probe.op !== 'sessions'
        && probe.op !== 'forceStop'
        && probe.op !== 'lockScreen'
      ) {
        throwIpcError('PERMISSION_DENIED', 'Viewer window required');
      }
      const scoped = invokeDepsForWindow(e.sender);
      return handleInvoke({ ...scoped, invoke: (peer, _channel, _args, options) =>
        viewerRelay(e.sender, peer, probe, () => {
          requireDeviceLinkCapability();
          options?.preSend?.();
        }) }, p.deviceId, p.channel, [probe], p.scheduling);
    }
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
          throwIpcError('PERMISSION_DENIED', t(sendScopeReasonI18nKey(reason)));
        }
        assertTrustedAppRendererEvent(e);
      };
      const scopedDeps = invokeDepsForWindow(e.sender);
      const guardedDeps: DeviceLinkIpcDeps = {
        ...scopedDeps,
        invoke: (...args) => {
          assertCurrent();
          if (args[1] === p.channel) releaseSourceFileAccessUploads();
          return scopedDeps.invoke(...args);
        },
      };
      const unsubscribe = onAppSessionInvalidated(cancel);
      const onNavigation = (_event: unknown, _url: string, inPlace: boolean, isMainFrame: boolean) => {
        if (isMainFrame && !inPlace) cancel();
      };
      const dispose = subscribeWebContentsEvents(e.sender,
        ['destroyed', cancel],
        ['did-start-navigation', onNavigation],
      );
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
        dispose();
      });
    }
    const forward = (scoped = invokeDepsForWindow(e.sender)) =>
      handleInvoke(scoped, p.deviceId, p.channel, p.args, p.scheduling);
    const draftAttachment = readDraftAttachmentRequest(p.channel, p.args);
    if (!draftAttachment || typeof p.deviceId !== 'string') return forward();
    const owner = activeOwnerScopeKey();
    const uploadKey = JSON.stringify([
      e.sender.id, owner, p.deviceId.trim(), draftAttachment.sessionKey, draftAttachment.attachmentId,
    ]);
    if (draftAttachment.op === 'removeAttachment') {
      return draftAttachmentUploads.remove(uploadKey, (isSuperseded, waited) => {
        if (waited && (activeOwnerScopeKey() !== owner || isAppSessionBoundaryPending())) {
          throwIpcError('DEVICE_LINK_NOT_CONNECTED', 'Draft account changed');
        }
        const scoped = invokeDepsForWindow(e.sender);
        return forward({
          ...scoped,
          invoke: async (...args) => args[1] === p.channel && isSuperseded()
            ? { ok: true, result: { applied: false, draft: null, revision: 0 } }
            : scoped.invoke(...args),
        });
      });
    }
    const unsent: Array<() => void> = [];
    return draftAttachmentUploads.run(uploadKey, (signal) => {
      const scoped = invokeDepsForWindow(e.sender);
      return forward({
        ...scoped,
        ...(scoped.rewriteOutboundMedia ? {
          rewriteOutboundMedia: (channel: string, args: unknown[], existing?: ReadonlySet<string>) =>
            scoped.rewriteOutboundMedia!(channel, args, existing, signal),
        } : {}),
        onPeerAttachmentUploaded: (deviceId, ref) => {
          unsent.push(() => { void releaseUploadedPeerAttachment(deviceId, ref); });
        },
        invoke: (...args) => {
          if (args[1] === p.channel) {
            signal.throwIfAborted();
            unsent.length = 0;
            draftAttachmentUploads.markAddSent(uploadKey);
            return scoped.invoke(...args).catch(reportInterruptedAdd);
          }
          return scoped.invoke(...args);
        },
      }).finally(() => {
        if (activeOwnerScopeKey() !== owner || isAppSessionBoundaryPending()) return;
        for (const release of unsent) release();
      });
    });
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
  ipcMain.handle(DEVICE_LINK_INVOKE.DISCONNECT_ALL, (e, payload: unknown) => {
    assertTrustedAppRendererEvent(e);
    requireDeviceLinkCapability();
    if (payload !== undefined) return handleDisconnectOne(deps, (payload as { deviceId?: unknown } | null)?.deviceId);
    resetSubscriptionRefcount();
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
      const background = request.op === 'profile' || request.op === 'probe';
      const result = await deps.invoke(deviceId, WOL_WAKE_CHANNEL, [request], { background });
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
  ipcMain.handle(
    DEVICE_LINK_INVOKE.REQUEST_REMOTE_CONTROL_CONSENT,
    async (e, deviceId: unknown, purpose: unknown) => {
      assertTrustedAppRendererEvent(e);
      requireDeviceLinkCapability();
      const targetDeviceId = requireString(deviceId, 'deviceId').trim();
      const reason = requireString(purpose, 'purpose').trim();
      if (!targetDeviceId || targetDeviceId.length > 200) {
        throwIpcError('INVALID_PARAMS', 'deviceId is invalid');
      }
      if (!reason || reason.length > 500) {
        throwIpcError('INVALID_PARAMS', 'purpose is invalid');
      }
      if (isAppSessionBoundaryPending()) return 'unavailable' as const;
      return requestRemoteControlConsent(targetDeviceId, reason);
    },
  );
}
