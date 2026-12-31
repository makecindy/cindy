import { DEVICE_LINK_USAGE_WIDGET_SNAPSHOT_CHANNEL, type MobileUsageWidgetSnapshotResult } from '@cindy/maker-shared/device-link-contract';
import {
  visualPickerAccountPool,
  visualPickerBindRoute,
  visualPickerClaudeUsage,
  visualPickerModelGroups,
  visualPickerPluginEngines,
  visualPickerPluginEngineUsage,
  visualPickerProviders,
  visualPickerRouteBinding,
  visualPickerRouteResolve,
  visualPickerSessionOverlay,
  visualPickerSetPendingRouteEffort,
  visualPickerUnbindRoute,
} from './modelPickerVisualFixture';
import type { ConversationSearchRequest } from '@cindy/maker-shared/conversation-search';
import { searchCachedDeviceSessions } from '@/session/conversationSearch';
import { findRemoteHistoryView } from '@/session/remoteHistoryViews';
import { pluginPreviewFixture } from './pluginPreviewFixture';
import { groupExecutionVisualFixture } from './groupExecutionVisualFixture';
import { attachmentPreviewFixture } from "./attachmentPreviewFixture";
import { AUDIO_ATTACHMENT_FIXTURE, audioAttachmentFixture, audioFixtureTracks } from "./audioAttachmentFixture";
import { githubPrVisualFixture } from './githubPrVisualFixture';
import { groupMaskVisualFixture, personalMentionQaVisualFixture, subscribeMentionQaChanges } from './groupMaskVisualFixture';
import { groupSettingsVisualFixture } from './groupSettingsVisualFixture';
import { groupMentionVisualFixture } from './groupMentionVisualFixture';
import { groupLinkVisualFixture } from './groupLinkVisualFixture';
import { sessionImportVisualFixture } from './sessionImportVisualFixture';
import { SHARED_REMOTE_CONTROL_FIXTURE } from '@cindy/maker-shared/fixtures';
import { buildUiMockRows, UI_MOCK_PI_CONTEXT_USAGE, UI_MOCK_SHOWCASE_PROJECTS, type UiMockSessionRow } from '@cindy/maker-shared/ui-mock';
import { projectHistoryView } from '@cindy/maker-shared/message-window';
import { TASK_TAG_COLORS, type TaskTagRequest, type TaskTagResult } from '@cindy/maker-shared';
import type { ForkReceipt, ForkRequest, ForkTarget } from '@cindy/maker-shared/fork-request';
import { BOT_GROUP_CHAT_PRIMITIVE, BOT_GROUP_REMOTE_COLLECTION_ID, BOT_GROUP_REMOTE_RESOURCE_KIND } from '@cindy/maker-shared/botGroupChat';
import { ApiError, type ApiFetchOptions } from '@/api/client';
import {
  COMPANION_CLOUD_CAPS_CHANNEL,
  COMPANION_CLOUD_TARGETS_CHANNEL,
  COMPANION_CLOUD_VERSION,
  DL_SESSION_REFERENCE_CAPABILITY_CHANNEL,
  DeviceLinkError,
  MACHINE_STATUS_CHANNEL,
  MODEL_FAVORITES_APPLY,
  MODEL_FAVORITES_GET,
  ORCA_EXECUTION_DEVICES_CHANNEL,
  ORCA_WORKER_PERMISSION_PREFERENCE,
  ORCA_WORKER_PREFS_WINDOW_UNAVAILABLE,
  PEER_APP_UPDATE_CHANNEL,
  PEER_APP_UPDATE_VERSION,
  REMOTE_RESOURCE_GET_CHANNEL,
  REMOTE_RESOURCE_MANIFEST_CHANNEL,
  TASK_MIGRATION_CHANNEL,
  parseSharedTaskPeer,
  type DeviceView,
  type LinkAcceptPayload,
  type MachineStatus,
  type ModelFavoriteMutation,
  type OrcaExecutionDeviceView,
  type OrcaRemoteWorkerModelIdentity,
  type PeerAppUpdateStatus,
  type RemoteModelFavorite,
  type RemoteResource,
  type RemoteResourceRef,
  DL_VOICE_CALL_CHANNEL,
} from '@cindy/device-link';
import type { MobileAgentNetSharedTaskTransportBlocker } from '@/device-link/agentNetSharing';
import type { DeviceConnectionReading } from '@/device-link/deviceManagementConnection';
import type { MobileUser } from '@/auth/AuthContext';
import { getMobileAuthOwner, setMobileAuthOwner } from '@/auth/authOwnerGeneration';
import { refreshRemoteProjectAliases, setRemoteProjectAliasesAccount } from '@/session/remoteProjectAliases';
import { PROJECT_ALIASES_LIST_CHANNEL } from '@cindy/maker-shared/mobile-home';
import {
  HOST_PROJECT_SETTINGS_VERSION,
  PROJECT_AUTO_ICON_CHANNEL,
  PROJECT_ICON_IMAGE_CHANNEL,
  isProjectImageDraft,
  PROJECT_ALIASES_GET_CHANNEL,
  PROJECT_SETTINGS_SET_CHANNEL,
  parseProjectDirectories,
  validProjectIcon,
  type ProjectDirectory,
} from '@cindy/maker-shared/project-alias-sync';
import {
  SIDEBAR_APPLY_PROJECT_ORDER_CHANNEL,
  SIDEBAR_GET_PROJECT_ORDER_CHANNEL,
  type SyncedProjectOrderMode,
} from '@cindy/maker-shared/project-order-sync';
import { MOBILE_VISUAL_MOCK_REALDATA_URL } from '@/config/env';
import type { DeviceLinkContextValue, DeviceLinkInvokeOptions } from '@/device-link/DeviceLinkContext';
import type {
  FileBrowserListAllFilesResult,
  FileBrowserReadFileResult,
  FileBrowserSearchCollectResult,
  FileBrowserThumbnailResult,
  FileBrowserCapsResult,
  MobileMakerTransport,
  RemoteDirectoryListResult,
  RemotePathStatResult,
  RemoteTextFilePreviewResult,
} from '@/device-link/mobileMakerTransport';
import { remoteSessionStore } from '@/session/remoteSessionStore';
import { sessionAgentSwitchIntentPatch } from '@/session/sessionAgentSwitch';
import { readRemoteCollectionCache } from '@/device-link/remoteResourceAvailability';
import { pluginVisualFixture } from '@/debug/pluginVisualFixture';
import { PLUGIN_MARKET_VISUAL_SECOND_DEVICE_ID, pluginMarketVisualDeviceScenario, withPluginManagementManifest } from '@/debug/pluginMarketVisualFixture';
import { prCardVisualFixture } from '@/debug/prCardVisualFixture';
import { actionsCardVisualFixture } from '@/debug/actionsCardVisualFixture';
import { mailDraftCardFixture, mailVisualFixture, VISUAL_MAIL_DRAFT_CALL_ID, VISUAL_MAIL_DRAFT_SESSION_ID } from '@/debug/mailVisualFixture';
import {
  isVisualSilentTurnsSession,
  silentTurnsLiveStages,
  silentTurnsLiveVisualMessages,
  silentTurnsTopicVisualMessages,
  silentTurnsVisualMessages,
  VISUAL_SILENT_TURNS_LIVE_SESSION_ID,
  VISUAL_SILENT_TURNS_PAGE_TURNS,
  VISUAL_SILENT_TURNS_SESSION_ID,
  VISUAL_SILENT_TURNS_TOPIC_BOT_ID,
  VISUAL_SILENT_TURNS_TOPIC_SESSION_ID,
} from '@/debug/silentTurnsVisualFixture';
import { teammateVisualFixture, teammateVisualReplyAt, VISUAL_TEAMMATE_SESSION_ID, VISUAL_TEAMMATE_THREAD_ROOT_ID, visualTeammateThreads } from '@/debug/teammateVisualFixture';
import { markdownPreviewFixture } from '@/debug/markdownPreviewFixture';
import { providerShareVisualInvoke, providerShareVisualProviders } from '@/debug/providerShareVisualFixture';
import { visualMockVoiceSettings } from '@/debug/visualMockVoiceSettings';
import type { InputProjection, PendingInteraction, QueuedRemoteMessage, RemoteMessage, RemoteSession } from '@/session/types';

export const VISUAL_MOCK_DEVICE_ID = 'cindy-visual-mock-mac';
export const VISUAL_MOCK_DEVICE_NAME = 'Mac Studio';
export const VISUAL_MOCK_WINDOWS_DEVICE_ID = 'cindy-visual-mock-win';
export const VISUAL_MOCK_LAPTOP_DEVICE_ID = 'cindy-visual-mock-air';
export const VISUAL_MOCK_OFFLINE_DEVICE_ID = 'cindy-visual-mock-offline-mac';
const VISUAL_MOCK_REALDATA_DEVICE_ID = 'cindy-realdata-mac';
const VISUAL_MOCK_REALDATA_DEVICE_NAME = 'CINDY Real Data Mac';
export const VISUAL_MOCK_SESSION_ID = 'session-primary';
const retainedInputSession = 'visual-retained-inputs';
export const VISUAL_REALDATA_TIMEOUT_MS = 5_000;

interface VisualRealDataSnapshot {
  schema: 'cindy-mobile-visual-realdata-v1';
  device: {
    deviceId: string;
    name: string;
    platform?: string;
    appVersion?: string;
  };
  selectedSessionId: string | null;
  sessions: RemoteSession[];
  messagesBySession: Record<string, RemoteMessage[]>;
  pendingInteractionsBySession?: Record<string, PendingInteraction[]>;
  projectionsBySession?: Record<string, InputProjection>;
}

const entryReplayCounts = new Map<string, number>();
function entryReplayMessages(sessionId: string): RemoteMessage[] {
  if (!entryReplayCounts.has(sessionId)) {
    entryReplayCounts.set(sessionId, 0);
    const index = Number(sessionId.split('-').at(-1)) || 0;
    const delay = index >= 60 ? 10_000 : [0, 16, 100, 299, 301, 1200][index % 6];
    for (const [count, at] of [[1, delay], [2, delay + 400], [3, delay + 800]] as const) {
      setTimeout(() => {
        entryReplayCounts.set(sessionId, count);
        findRemoteHistoryView(VISUAL_MOCK_DEVICE_ID, sessionId)?.invalidate();
      }, at);
    }
    if (index >= 20) setTimeout(() => {
      const until = performance.now() + 900;
      while (performance.now() < until) { }
    }, delay + 550);
    return [];
  }
  return [
    message(sessionId, 'replay-user', 'user', 'First message after an empty task', -3000),
    message(sessionId, 'replay-progress', 'assistant', 'The task is running.', -2000),
    message(sessionId, 'replay-result', 'assistant', `Completed replay ${sessionId.split('-').at(-1)}. This result must be visible.`, -1000),
  ].slice(0, entryReplayCounts.get(sessionId));
}
let silentTurnsLive: { openedAt: number; stage: number } | null = null;
function playSilentTurnsLive(): void {
  if (silentTurnsLive) return;
  const live = { openedAt: Date.now(), stage: 0 };
  silentTurnsLive = live;
  silentTurnsLiveStages().forEach((at, index) => setTimeout(() => {
    live.stage = index + 1;
    findRemoteHistoryView(VISUAL_MOCK_DEVICE_ID, VISUAL_SILENT_TURNS_LIVE_SESSION_ID)?.invalidate();
  }, at));
}
const codexQuestionSession = 'visual-codex-questions';
const codexUrlSession = 'visual-codex-url';
const codexFormSession = 'visual-codex-form';
let codexFormAnswers: Record<string, string> | null = null;
const codexFormQuestions = () => [
  { id: 'name', question: 'Name', answerConstraints: { required: true, minLength: 3, maxLength: 5 } },
  { id: 'kind', question: 'Kind', options: [{ label: 'Personal' }, { label: 'Other' }],
    answerConstraints: { required: true, choices: ['Personal', 'Other'] } },
];
const codexQuestionIds = [0, 1].map((i) => JSON.stringify(['request_user_input_async', 'visual-codex', i]));
let codexQuestionAnswers: Record<string, string> | null = null;
let codexUrlCompleted = false;
const pluginInstallCardSession = 'visual-plugin-install-card';
const pluginInstallCardUnverifiedSession = 'visual-plugin-install-card-unverified';
const pluginInstallCardSessions = [pluginInstallCardSession, pluginInstallCardUnverifiedSession];
const pluginInstallCardsAnswered = new Set<string>();
const codexQuestions = () => codexQuestionIds.map((id) => ({ id, question: '验收结果？', options: [{ label: 'A' }, { label: 'B' }] }));
const outboxConfirmationSession = 'visual-outbox-confirmation';
const outboxFailureSession = 'visual-outbox-failure';
const outboxRetrySession = 'visual-outbox-retry';
const outboxConfirmationRows: RemoteMessage[] = [];
const outboxRetryRows: RemoteMessage[] = [];
let unconfirmedVisualRow: RemoteMessage | undefined;
let outboxConfirmationReadMissed = false;
let missedOutboxClientId: string | undefined;
let outboxRetryHostUpgraded = false;
const NOW = Date.parse('2026-07-18T08:00:00.000Z');
const ISO_NOW = new Date(NOW).toISOString();
let uiMockRows: ReturnType<typeof buildUiMockRows> | null = null;
const getUiMockRows = () =>
  (uiMockRows ??= buildUiMockRows({ now: NOW, projectRoot: '/Users/demo/Projects' }));
const IMAGE_DATA_URL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAKAAAABaAgMAAABCqLXBAAAADFBMVEX9/f2BgoIgISTY2NXfCK5xAAAACXBIWXMAAAsTAAALEwEAmpwYAAACCklEQVR42uWXsU7DMBBAk1rqgKyy9xM6nVSJoQv9BJaKlbVh4QcQfEIXWMsQiSZFav8Ao0hMGVhY+IRMmTogVebslsah1Hd0QYKrYrXOq+98Pp99QcAW+bUDPrtF9U5gt8q7kGfmgRwlAwGmxW7zLjdvu931v5lqxYCSU2VY6KWkPNgBIxpMFI7ZSknVg3SOIzZjei7tETa9OQ22jJGdPg2GE2wKjh+n+Aw54PAPguFmUWM/6MSP8oKdCrz2gk6gjbygE3l3vwzWN8doJxjWN0y8E2zUwcmeYFIueKrR5IIzmQS/HXHcE2O+CjngSAaZUUmCNmoKBtjPJECbAdqfBzSYyACEbNLgNMiEyYAM0ORpBmjWM8gaDFBIUEGDqVpybASQ1WRe3fx9UXcPHmKgntdgLdGf1B0uXIf7wD5OZrOEHtXmIJEmtdBhBqvI5gSueuIELnsrmC0UscCbarv6wUtmkkp0wQPv9bvhbklwrJfWABLUWkfGgLOtJcS7hxtmCL6l6Uy/bAUFigPOEET3POrSC0ZIoFgDvKo7htC6mK7B3Ufc1IKLMTbKe2jOLLi8wqb0HsPHuhIvqJmgcEHlAQ9dsPSAronf616Dej9QccHyn1y5aDn/ydWVfRlmX6/ZF3ZWCYDHuWQVFXZcVpmCKV7Rhc/AFj6C48esqtrIoktIQYuE1XhAfgL4ANer/BnN/IZTAAAAAElFTkSuQmCC';

export const visualMockUser: MobileUser = {
  id: 'visual-mock-user',
  name: 'Visual Mock User',
  avatar: null,
  email: 'visual-mock@cindy.local',
  membershipKind: 'personal',
  membershipRole: 'owner',
  orgId: null,
  orgName: null,
  orgLogoUrl: null,
  passportId: 'visual-mock-passport',
};

let realDataSnapshot: VisualRealDataSnapshot | null = null;
let realDataLoadPromise: Promise<VisualRealDataSnapshot | null> | null = null;
let preparedContextPromise: Promise<DeviceLinkContextValue> | null = null;
let didWarnRealDataLoad = false;
const deletedDeviceIds = new Set<string>();
const taskMetaOverrides = new Map<string, Partial<RemoteSession>>();
const renamedDevices = new Map<string, string>();
let workerRoles: Array<{ role: string; [key: string]: unknown }> = [
  { role: 'reviewer' }, { role: 'developer' }, { role: 'tester' },
];
let mockCurrentBranch = 'main';
let mockBranchBehind = 2;
let mockCheckoutDirtyFiles = [
  'apps/mobile/src/session/WorktreeBranchSheet.tsx',
  'apps/mobile/src/session/ProjectSettingsSheet.tsx',
];
let mockCheckoutStashes: Array<{ id: string; branch: string }> = [];
let mockLastReceipt: { id: string; from: string; to: string; strategy: 'carry' | 'stash'; hadChanges: boolean } | null = null;
const mockRestoredWorktreeSessions = new Set<string>();
let mockRecentWorkdirs: Array<{ path: string; lastUsedAt: string; exists: boolean }> = [
  { path: '/Users/demo/Projects/orbit-garden-zh', lastUsedAt: ISO_NOW, exists: true },
  { path: '/Users/demo/Projects/cindy-demo', lastUsedAt: ISO_NOW, exists: true },
  { path: '/Users/demo/Projects/design-system', lastUsedAt: ISO_NOW, exists: true },
  { path: '/Users/demo/Projects/archived-prototype', lastUsedAt: ISO_NOW, exists: false },
];

const managementSamples = [
  { deviceId: 'visual-manage-linux', name: 'Build Station', platform: 'linux', route: { path: 'relay', transport: 'udp', rttMs: 72 } },
  { deviceId: 'visual-manage-windows', name: 'Windows Studio', platform: 'win32', route: { path: 'direct', transport: 'webrtc', rttMs: 156 } },
  { deviceId: 'cloud-device-0102030405060708090a0b0c', name: 'Cloud Runner', platform: 'linux', route: { path: 'relay', transport: 'websocket', rttMs: 286 } },
  { deviceId: 'visual-manage-legacy', name: 'Office Workstation', platform: null, route: { path: 'deviceLink', transport: 'websocket', rttMs: null } },
] satisfies { deviceId: string; name: string; platform: string | null; route: DeviceConnectionReading }[];

const mockConnectionRoutes = new Map<string, DeviceConnectionReading>([
  [VISUAL_MOCK_DEVICE_ID, { path: 'direct', transport: 'udp', rttMs: 18 }],
  [VISUAL_MOCK_WINDOWS_DEVICE_ID, { path: 'relay', transport: 'webrtc', rttMs: 115 }],
  [VISUAL_MOCK_LAPTOP_DEVICE_ID, { path: 'direct', transport: 'udp', rttMs: 26 }],
  ...managementSamples.map(({ deviceId, route }) => [deviceId, route] as const),
]);

const mockPeerUpdatePolicies = new Map<string, {
  autoRelaunchOnIdle: boolean;
  autoUpdateWindow: { startHour: number; durationHours: number } | null;
}>();
const mockUpdatedVersions = new Map<string, string>();
const mockPeerUpdateProgress = new Map<string, { targetVersion: string; startedAt: number }>();
const peerReconnectScenario = process.env.EXPO_PUBLIC_CINDY_MOBILE_PEER_UPDATE_RECONNECT;
const peerReconnectListeners = new Set<() => void>();
let mockTargetOffline = false;
let mockPhoneOffline = false;
let mockPeerEpoch = 1;
let mockPhoneEpoch = 1;

export function subscribeVisualPeerReconnect(listener: () => void): () => void {
  peerReconnectListeners.add(listener);
  return () => { peerReconnectListeners.delete(listener); };
}

function scheduleVisualPeerReconnect(): void {
  if (peerReconnectScenario !== 'target' && peerReconnectScenario !== 'phone') return;
  const setOffline = (offline: boolean) => {
    if (peerReconnectScenario === 'target') {
      mockTargetOffline = offline;
      mockPeerEpoch += 1;
    } else {
      mockPhoneOffline = offline;
      mockPhoneEpoch += 1;
    }
    console.info('[visual-peer-update]', peerReconnectScenario, offline ? 'offline' : 'online', Date.now());
    for (const listener of peerReconnectListeners) listener();
  };
  setTimeout(() => setOffline(true), 7_000);
  setTimeout(() => setOffline(false), 17_000);
}


const GB = 1024 ** 3;

function visualMockMachineStatus(deviceId: string): MachineStatus {
  const capturedAt = new Date().toISOString();
  if (deviceId === VISUAL_MOCK_WINDOWS_DEVICE_ID) {
    return {
      capturedAt,
      cpu: { logicalCores: 16, busyPercent: 88, loadAverage1m: null },
      memory: { totalBytes: 32 * GB, availableBytes: Math.round(5.2 * GB) },
      disk: { freeBytes: 186 * GB, totalBytes: 1024 * GB },
      idleSeconds: 480,
      onBattery: false,
      runningTasks: 1,
    };
  }
  if (deviceId === VISUAL_MOCK_LAPTOP_DEVICE_ID) {
    return {
      capturedAt,
      cpu: { logicalCores: 8, busyPercent: 11, loadAverage1m: 0.9 },
      memory: { totalBytes: 16 * GB, availableBytes: Math.round(11.4 * GB) },
      disk: { freeBytes: 218 * GB, totalBytes: 512 * GB },
      idleSeconds: 1500,
      onBattery: true,
      runningTasks: 0,
    };
  }
  return {
    capturedAt,
    cpu: { logicalCores: 24, busyPercent: 38, loadAverage1m: 3.2 },
    memory: { totalBytes: 64 * GB, availableBytes: Math.round(41.2 * GB) },
    disk: { freeBytes: 412 * GB, totalBytes: 1024 * GB },
    idleSeconds: 12,
    onBattery: false,
    runningTasks: 2,
  };
}

function visualMockPeerUpdateStatus(deviceId: string): PeerAppUpdateStatus {
  const platform = deviceId === VISUAL_MOCK_WINDOWS_DEVICE_ID ? 'win32' : 'darwin';
  const progress = mockPeerUpdateProgress.get(deviceId);
  if (progress) {
    const elapsed = Date.now() - progress.startedAt;
    if (elapsed < 3_500) {
      return {
        version: PEER_APP_UPDATE_VERSION,
        state: 'downloading',
        currentVersion: '2.3.1',
        targetVersion: progress.targetVersion,
        platform,
      };
    }
    if (elapsed < 7_000) {
      return {
        version: PEER_APP_UPDATE_VERSION,
        state: 'relaunching',
        currentVersion: '2.3.1',
        targetVersion: progress.targetVersion,
        platform,
      };
    }
    mockPeerUpdateProgress.delete(deviceId);
    mockUpdatedVersions.set(deviceId, progress.targetVersion);
  }
  const currentVersion =
    mockUpdatedVersions.get(deviceId)
    ?? (deviceId === VISUAL_MOCK_LAPTOP_DEVICE_ID ? '2.4.0' : '2.3.1');
  if (currentVersion === '2.4.0') {
    return {
      version: PEER_APP_UPDATE_VERSION,
      state: 'up-to-date',
      currentVersion,
      platform,
    };
  }
  return {
    version: PEER_APP_UPDATE_VERSION,
    state: 'available',
    currentVersion,
    targetVersion: '2.4.0',
    busy: deviceId === VISUAL_MOCK_DEVICE_ID,
    platform,
  };
}

const VISUAL_ORCA_REMOTE_DEVICE_ID = VISUAL_MOCK_WINDOWS_DEVICE_ID;
const VISUAL_ORCA_REMOTE_DEVICE_NAME = 'Windows Work PC';
const VISUAL_ORCA_REMOTE_WORKER_SESSION_ID = 'visual-orca-remote-worker';

interface VisualMockOrcaWorker {
  id: string;
  sessionId: string;
  role: string;
  label: string;
  agentKind: 'claude-code' | 'codex' | 'pi';
  model: string;
  modelIdentity?: OrcaRemoteWorkerModelIdentity;
  status: 'idle' | 'running' | 'done' | 'error';
  executionDevice?: {
    deviceId: string;
    deviceName: string;
    remoteSessionId: string;
    workingDir?: string;
    reachable?: boolean;
  };
}

let visualOrcaWorkers: VisualMockOrcaWorker[] = [
  {
    id: 'w-local-dev',
    sessionId: SHARED_REMOTE_CONTROL_FIXTURE.sessions.orcaWorker.id,
    role: 'developer',
    label: 'frontend',
    agentKind: 'codex',
    model: 'gpt-5.5',
    modelIdentity: { agentKind: 'codex', model: 'gpt-6.2-astra', effort: 'high' },
    status: 'running',
  },
  {
    id: 'w-remote-win',
    sessionId: 'proxy-remote-win',
    role: 'tester',
    label: 'win-e2e',
    agentKind: 'claude-code',
    model: 'claude-sonnet-4-6',
    modelIdentity: { agentKind: 'claude-code', model: 'claude-opus-4-7', effort: 'high' },
    status: 'done',
    executionDevice: {
      deviceId: VISUAL_ORCA_REMOTE_DEVICE_ID,
      deviceName: VISUAL_ORCA_REMOTE_DEVICE_NAME,
      remoteSessionId: VISUAL_ORCA_REMOTE_WORKER_SESSION_ID,
      workingDir: 'D:\\projects\\cindy',
      reachable: true,
    },
  },
  {
    id: 'w-local-rev',
    sessionId: 'visual-orca-worker-review',
    role: 'reviewer',
    label: 'api-review',
    agentKind: 'codex',
    model: 'gpt-5.5',
    status: 'error',
  },
];

export function visualMockDevices(includeManagementSamples = false): DeviceView[] {
  const realData = realDataSnapshot;
  const awaitingRealData = MOBILE_VISUAL_MOCK_REALDATA_URL && !didWarnRealDataLoad;
  const desktopDevice = realData
    ? {
        deviceId: realData.device.deviceId,
        name: realData.device.name,
        platform: realData.device.platform ?? 'darwin',
        appVersion: realData.device.appVersion ?? '0.0.0-realdata-preview',
      }
    : {
        deviceId: awaitingRealData ? VISUAL_MOCK_REALDATA_DEVICE_ID : VISUAL_MOCK_DEVICE_ID,
        name: awaitingRealData ? VISUAL_MOCK_REALDATA_DEVICE_NAME : VISUAL_MOCK_DEVICE_NAME,
        platform: 'darwin',
        appVersion: awaitingRealData
          ? '0.0.0-realdata-preview'
          : (mockUpdatedVersions.get(VISUAL_MOCK_DEVICE_ID) ?? '2.3.1'),
      };
  return [
    {
      deviceId: 'visual-mock-phone',
      name: 'iPhone 17 Pro',
      platform: 'ios',
      appVersion: '1.0.0',
      lastSeenAt: ISO_NOW,
      online: true,
      busy: false,
      remoteControlEnabled: false,
      isSelf: true,
    },
    {
      deviceId: desktopDevice.deviceId,
      name: desktopDevice.name,
      platform: desktopDevice.platform,
      appVersion: desktopDevice.appVersion,
      deviceInfo: {
        modelLabel: 'Mac Studio (M2 Ultra)',
        osVersion: 'macOS 15.4',
        cpuLabel: 'Apple M2 Ultra',
        memoryGb: 64,
      },
      lastSeenAt: ISO_NOW,
      online: true,
      busy: true,
      remoteControlEnabled: true,
      isSelf: false,
    },
    ...(!realData && !awaitingRealData ? [
      {
        deviceId: VISUAL_MOCK_WINDOWS_DEVICE_ID,
        name: 'Workstation PC',
        platform: 'win32',
        appVersion: mockUpdatedVersions.get(VISUAL_MOCK_WINDOWS_DEVICE_ID) ?? '2.3.1',
        deviceInfo: {
          modelLabel: 'Workstation PC',
          osVersion: 'Windows 11 Pro',
          cpuLabel: 'AMD Ryzen 9 7950X',
          memoryGb: 32,
        },
        lastSeenAt: ISO_NOW,
        online: true,
        busy: true,
        remoteControlEnabled: true,
        isSelf: false,
      },
      {
        deviceId: VISUAL_MOCK_LAPTOP_DEVICE_ID,
        name: 'MacBook Air',
        platform: 'darwin',
        appVersion: mockUpdatedVersions.get(VISUAL_MOCK_LAPTOP_DEVICE_ID) ?? '2.4.0',
        deviceInfo: {
          modelLabel: 'MacBook Air (M3)',
          osVersion: 'macOS 15.4',
          cpuLabel: 'Apple M3',
          memoryGb: 16,
        },
        lastSeenAt: ISO_NOW,
        online: true,
        busy: false,
        remoteControlEnabled: true,
        isSelf: false,
      },
    ] : []),
    ...(includeManagementSamples && !realData && !awaitingRealData ? managementSamples.map(({ deviceId, name, platform }) => ({
      deviceId, name, platform, appVersion: '0.0.0-visual-mock', lastSeenAt: ISO_NOW,
      online: true, busy: false, remoteControlEnabled: true, isSelf: false,
    })) : []),
    ...(!realData && !awaitingRealData && process.env.EXPO_PUBLIC_CINDY_GLANCE_MULTI_DEVICE_DEMO === '1'
      ? ['Studio', 'MacBook Pro', 'Windows PC', 'Mac mini', 'Linux Desktop'].map((name, index) => ({
        deviceId: `visual-glance-computer-${index}`, name: `Demo ${name}`,
        platform: 'darwin', appVersion: '2.4.0', lastSeenAt: ISO_NOW,
        online: true, busy: false, remoteControlEnabled: true, isSelf: false,
      })) : []),
    {
      deviceId: VISUAL_MOCK_OFFLINE_DEVICE_ID,
      name: 'CINDY Offline Mock Mac',
      platform: 'darwin',
      appVersion: '2.2.0',
      lastSeenAt: ISO_NOW,
      online: false,
      busy: false,
      remoteControlEnabled: !realData && pluginMarketVisualDeviceScenario() === 'offline',
      isSelf: false,
    },
    ...(!realData && pluginMarketVisualDeviceScenario() === 'twoComputers' ? [{
      deviceId: PLUGIN_MARKET_VISUAL_SECOND_DEVICE_ID, name: 'CINDY Second Mock Mac', platform: 'darwin',
      appVersion: '0.0.0-visual-mock', lastSeenAt: ISO_NOW, online: true, busy: false, remoteControlEnabled: true, isSelf: false,
    }] : []),
  ].filter((device) => !deletedDeviceIds.has(device.deviceId))
    .map((device) => ({ ...device, name: renamedDevices.get(device.deviceId) ?? device.name }));
}

const VISUAL_PROJECT_CREATION_ROOT = '/Users/demo/Projects';
const visualProjectNames = new Map<string, string>();
const visualProjectIcons = new Map<string, string>();
const visualProjectImages = new Map<string, string>();
const visualProjectDirectories = new Map<string, readonly ProjectDirectory[]>();
let visualProjectImageRevision = 0;
let visualProjectCreateSeq = 0;
let visualProjectOrderMode: SyncedProjectOrderMode = 'activity';
let visualManualProjectOrder: string[] = [];
const visualProjectPins = new Map<string, string[]>();
const visualModelFavorites: RemoteModelFavorite[] = [];
let visualModelFavoriteSeq = 0;
let visualWorktreeEnabled = false;
const visualWorktreeBranchPrefs = new Map<string, { sourceBranch: string; revision: number }>();
let visualWorktreeSuggestSeq = 0;
const visualMockGitRoots = new Set<string>([
  '/repo/xdt-maker',
  '/Users/demo/Projects/cindy-demo',
  '/Users/demo/Projects/design-system',
  ...UI_MOCK_SHOWCASE_PROJECTS.map((item) => `${VISUAL_PROJECT_CREATION_ROOT}/${item.name}`),
]);

function resolveVisualMockGitRoot(rawCwd: string): string | null {
  const trimmed = rawCwd.trim();
  if (!trimmed || !(trimmed.startsWith('/') || /^[A-Za-z]:[\\/]/.test(trimmed))) return null;
  const normalized = normalizeVisualPosixPath(trimmed);
  const candidates = new Set<string>(visualMockGitRoots);
  for (const session of visualMockSessions('all')) {
    if (session.workspaceKind === 'project' && session.workingDir) {
      const dir = normalizeVisualPosixPath(session.workingDir);
      if (!dir.includes('/.cindy-worktrees/')) candidates.add(dir);
    }
  }
  let matched: string | null = null;
  for (const root of candidates) {
    if (normalized === root || normalized.startsWith(`${root}/`)) {
      if (!matched || root.length > matched.length) matched = root;
    }
  }
  return matched;
}
const visualForkReceipts = new Map<string, { fingerprint: string; receipt: ForkReceipt<RemoteSession> }>();
const visualForkedSessions = new Map<string, { session: RemoteSession; messages: RemoteMessage[] }>();
let visualForkSeq = 0;

function forkVisualSession(
  sourceSessionId: string,
  messageClientId?: string,
  target?: ForkTarget,
): RemoteSession {
  const source = visualMockSession(sourceSessionId);
  const history = visualMockMessages(sourceSessionId);
  const anchor = messageClientId ? history.findIndex(row => row.clientId === messageClientId) : history.length - 1;
  if (messageClientId && anchor < 0) throw new DeviceLinkError('NOT_FOUND', 'Fork message not found');
  const id = `visual-fork-${++visualForkSeq}`;
  const messages = history.slice(0, anchor + 1).map((row, index) => ({ ...row, id: `${id}:${index}`, sessionId: id }));
  const nowIso = new Date().toISOString();
  const agentKind: RemoteSession['agentKind'] = target
    ? (target.agentKind === 'claude-code' ? 'cc' : target.agentKind)
    : source.agentKind;
  const forked: RemoteSession = {
    ...source,
    id,
    title: `Fork of ${source.title}`,
    parentSessionId: source.id,
    _count: { messages: messages.length },
    ...(messageClientId ? { forkedAtMessageId: messageClientId } : {}),
    agentKind,
    ...(target?.model ? { model: target.model } : {}),
    ...(target && 'providerId' in target ? { providerId: target.providerId } : {}),
    ...(target?.effort !== undefined ? { effort: target.effort } : {}),
    ...(target?.fastMode !== undefined ? { fastMode: target.fastMode } : {}),
    ...(target && 'agentDeviceId' in target ? { agentDeviceId: target.agentDeviceId } : {}),
    createdAt: nowIso,
    updatedAt: nowIso,
  };
  visualForkedSessions.set(id, { session: forked, messages });
  return forked;
}

function handleVisualForkRequest(req: Partial<ForkRequest>): ForkReceipt<RemoteSession> {
  const requestId = typeof req.requestId === 'string' ? req.requestId : '';
  const sourceSessionId = typeof req.sourceSessionId === 'string' && req.sourceSessionId
    ? req.sourceSessionId
    : VISUAL_MOCK_SESSION_ID;
  const messageClientId = typeof req.messageClientId === 'string' ? req.messageClientId : '';
  const target = req.target;
  const fingerprint = JSON.stringify([sourceSessionId, messageClientId, target ?? null]);
  const existing = requestId ? visualForkReceipts.get(requestId) : undefined;
  if (existing) {
    if (existing.fingerprint !== fingerprint) {
      throw Object.assign(
        new Error('[INVALID_PARAMS] Fork request does not match its original source, message or target'),
        { code: 'INVALID_PARAMS' },
      );
    }
    return existing.receipt;
  }
  if (req.action === 'status') return { state: 'not-sent' };
  const session = forkVisualSession(sourceSessionId, messageClientId, target);
  const receipt: ForkReceipt<RemoteSession> = {
    state: 'complete',
    session,
    outcome: target ? 'history-handoff' : 'native',
  };
  if (requestId) visualForkReceipts.set(requestId, { fingerprint, receipt });
  return receipt;
}

function visualProjectFolder(repositoryUrl: string | undefined, name: string | undefined): string {
  let slug = typeof name === 'string' ? name.trim() : '';
  if (repositoryUrl) {
    const url = repositoryUrl.trim();
    let end = url.length;
    while (end > 0 && url[end - 1] === '/') end -= 1;
    const path = url.slice(0, end);
    const start = Math.max(path.lastIndexOf('/'), path.lastIndexOf(':')) + 1;
    slug = path.slice(start).replace(/\.git$/i, '');
  }

  const folder = slug.replace(/[^a-zA-Z0-9._-]+/g, '-');
  let start = 0;
  let end = folder.length;
  while (start < end && folder[start] === '-') start += 1;
  while (end > start && folder[end - 1] === '-') end -= 1;
  return folder.slice(start, end) || `project-${++visualProjectCreateSeq}`;
}

function visualProjectInfo() {
  return {
    aliases: Array.from(visualProjectNames, ([projectKey, alias]) => ({ projectKey, alias })),
    icons: Object.fromEntries(visualProjectIcons),
    directories: Object.fromEntries(visualProjectDirectories),
    creationRoot: VISUAL_PROJECT_CREATION_ROOT,
    platform: 'darwin',
    settingsSupported: true,
    settingsVersion: HOST_PROJECT_SETTINGS_VERSION,
    ownerStamp: { dataOwnerId: visualMockUser.id, ownerGeneration: 1 },
  };
}

export function seedVisualMockStore(): void {
  setMobileAuthOwner(visualMockUser.id);
  const seededRealData = seedRealDataStore(realDataSnapshot);
  if (seededRealData) return;
  setRemoteProjectAliasesAccount(visualMockUser.id, getMobileAuthOwner().generation);
  void refreshRemoteProjectAliases(VISUAL_MOCK_DEVICE_ID, async () => visualProjectInfo());

  if (process.env.EXPO_PUBLIC_CINDY_GLANCE_MULTI_DEVICE_DEMO === '1')
    readRemoteCollectionCache(`${visualMockUser.id}:0`, 'teammates');
  const sessions = visualMockSessions();
  remoteSessionStore.setDeviceIdentity(visualMockDevices().map((device) => ({
    deviceId: device.deviceId,
    name: device.name,
  })));
  remoteSessionStore.setDeviceSessions(VISUAL_MOCK_DEVICE_ID, VISUAL_MOCK_DEVICE_NAME, sessions);
  remoteSessionStore.setOrcaWorkerActivityHost(VISUAL_MOCK_DEVICE_ID, true);
  for (const session of sessions) {
    remoteSessionStore.setMessages(session.id, visualMockMessages(session.id));
    remoteSessionStore.setInputProjection(session.id, visualMockProjection(session.id));
    remoteSessionStore.setPendingInteractions(session.id, visualMockPendingInteractions(session.id));
  }
  remoteSessionStore.setActiveSessionSnapshots(VISUAL_MOCK_DEVICE_ID, [
    { sessionId: 'visual-running', isTurnRunning: true, activityPhase: 'running', activityAttention: false },
    { sessionId: 'visual-automation-running', isTurnRunning: true, activityPhase: 'running', activityAttention: false },
    { sessionId: 'visual-pending', isTurnRunning: true, activityPhase: 'needs-interaction', activityAttention: true },
  ]);
  remoteSessionStore.applyMakerEvent('visual-running', {
    type: 'status',
    data: {
      isRunning: true, status: 'Generating', tokenUsage: 1176,
      outputTokens: 648, generationDurationMs: 18000, generationReliable: true, generationActive: true,
      tokenSpeed: { tokens: 648, elapsedMs: 18000, rate: 42, average: 36, streaming: true, totalOutputTokens: 648 },
    },
  }, undefined, VISUAL_MOCK_DEVICE_ID);
  void loadVisualRealDataSnapshot().then((snapshot) => {
    seedRealDataStore(snapshot);
  });
}

export function prepareVisualMockDeviceLinkContext(): Promise<DeviceLinkContextValue> {
  preparedContextPromise ??= loadVisualRealDataSnapshot().then(() => {
    seedVisualMockStore();
    return createVisualMockDeviceLinkContext();
  });
  return preparedContextPromise;
}

export function createVisualMockDeviceLinkContext(): DeviceLinkContextValue {
  const realData = realDataSnapshot;
  const awaitingRealData = MOBILE_VISUAL_MOCK_REALDATA_URL && !didWarnRealDataLoad;
  const deviceId = realData?.device.deviceId
    ?? (awaitingRealData ? VISUAL_MOCK_REALDATA_DEVICE_ID : VISUAL_MOCK_DEVICE_ID);
  const deviceName = realData?.device.name
    ?? (awaitingRealData ? VISUAL_MOCK_REALDATA_DEVICE_NAME : VISUAL_MOCK_DEVICE_NAME);
  return {
    status: mockPhoneOffline ? 'connecting' : 'online',
    sharedTaskAvailable: true,
    recoveringDeviceIds: new Set(),
    readDeviceList: async () => ({ devices: visualMockDevices() }),
    getDeviceConnections(ids) {
      const readings = new Map<string, DeviceConnectionReading>();
      if (realData || awaitingRealData) return readings;
      for (const id of ids) {
        const route = mockConnectionRoutes.get(id);
        if (route) readings.set(id, route);
      }
      return readings;
    },
    connectionIssue: null,
    presenceVersion: 1,
    connectionEpoch: mockPhoneEpoch,
    getDevicePresenceEpoch: (candidate) => candidate === VISUAL_MOCK_DEVICE_ID ? mockPeerEpoch : 1,
    rosterVersion: 0,
    getSubscriptionIdentity: () => 1,
    lastPresenceSnapshot: {
      deviceId,
      deviceName,
      platform: realData?.device.platform ?? 'darwin',
      appVersion: realData?.device.appVersion ?? '0.0.0-visual-mock',
      online: true,
      remoteControlEnabled: true,
      busy: false,
      lastSeenAt: NOW,
    },
    getPresenceAvailability: (candidateDeviceId: string) =>
      candidateDeviceId === deviceId ? !mockTargetOffline
        : visualMockDevices().find(device => device.deviceId === candidateDeviceId)?.online === true ? true : null,
    openLink: async (targetDeviceId: string): Promise<LinkAcceptPayload> => {
      const sharedPeer = parseSharedTaskPeer(targetDeviceId);
      if (sharedPeer) {
        if (sharedPeer.deviceId === VISUAL_MOCK_OFFLINE_DEVICE_ID) {
          throw Object.assign(new Error('DEVICE_OFFLINE'), { code: 'DEVICE_OFFLINE' });
        }
        if (visualMockSharedTaskTransportBlocker(sharedPeer.sharedTaskId) !== null) {
          throw Object.assign(new Error('DEVICE_LINK_NOT_CONNECTED'), { code: 'DEVICE_LINK_NOT_CONNECTED' });
        }
      }
      return {
        appVersion: '0.0.0-visual-mock',
        allowlistHash: 'visual-mock',
      };
    },
    reopenLink: async (): Promise<LinkAcceptPayload> => ({
      appVersion: '0.0.0-visual-mock',
      allowlistHash: 'visual-mock',
    }),
    recoverWaitingPeer: async () => true,
    closeLink: () => undefined,
    invoke: visualMockInvoke,
    subscribe: async () => undefined,
    unsubscribe: async () => undefined,
    onAgentsChanged: () => () => undefined,
    onRemoteResourceChanged: subscribeMentionQaChanges,
  };
}

const visualAgentSwitchIntents = new Map<string, Record<string, unknown>>();

function setVisualAgentSwitchIntent(sessionId: string, intent: Record<string, unknown> | null): void {
  if (!sessionId) return;
  if (intent) visualAgentSwitchIntents.set(sessionId, intent);
  else visualAgentSwitchIntents.delete(sessionId);
  taskMetaOverrides.set(sessionId, { ...taskMetaOverrides.get(sessionId), ...sessionAgentSwitchIntentPatch(intent) });
}

function pushVisualModelChoice(deviceId: string, sessionId: string): void {
  if (!sessionId) return;
  remoteSessionStore.applySessionPatch(deviceId, sessionId, {
    modelGroupBinding: visualPickerRouteBinding(sessionId),
    ...sessionAgentSwitchIntentPatch(visualAgentSwitchIntents.get(sessionId) ?? null),
  } as Partial<RemoteSession>);
}

async function visualMockInvoke<T = unknown>(
  _deviceId: string,
  channel: string,
  args: unknown[] = [],
  opts?: DeviceLinkInvokeOptions,
): Promise<T> {
  if (_deviceId === VISUAL_MOCK_OFFLINE_DEVICE_ID && pluginMarketVisualDeviceScenario() === 'offline') {
    opts?.onNotSent?.();
    throw Object.assign(new Error('DEVICE_OFFLINE'), { code: 'DEVICE_OFFLINE' });
  }
  try { opts?.preSend?.(); } catch (error) { opts?.onNotSent?.(); throw error; }
  opts?.onRequestWritten?.();
  if (channel === DL_VOICE_CALL_CHANNEL) return visualMockVoiceSettings(_deviceId, args[0]) as T;
  if (channel === MACHINE_STATUS_CHANNEL) {
    return visualMockMachineStatus(_deviceId) as T;
  }
  if (channel === PEER_APP_UPDATE_CHANNEL) {
    const request = args[0] as import('@cindy/device-link').PeerAppUpdateRequest | undefined;
    if (_deviceId === VISUAL_MOCK_DEVICE_ID) {
      if (peerReconnectScenario === 'target' || peerReconnectScenario === 'phone') {
        console.info('[visual-peer-update]', Date.now(), JSON.stringify(request));
        if (mockPhoneOffline) throw new DeviceLinkError('NOT_CONNECTED', 'Visual phone link is reconnecting');
        if (mockTargetOffline) throw new DeviceLinkError('DEVICE_OFFLINE', 'Visual target is restarting');
      }
      const stored = mockPeerUpdatePolicies.get(_deviceId) ?? { autoRelaunchOnIdle: false, autoUpdateWindow: null };
      if (request?.action === 'set-policy') {
        const { action, ...patch } = request;
        mockPeerUpdatePolicies.set(_deviceId, { ...stored, ...patch });
      }
      if (request?.action !== 'install') {
        const progress = mockPeerUpdateProgress.get(_deviceId);
        const elapsed = progress ? Date.now() - progress.startedAt : 0;
        if (elapsed >= 7_000 && elapsed < 17_000) {
          throw new DeviceLinkError('DEVICE_OFFLINE', 'Restarting the visual mock device');
        }
        const status = visualMockPeerUpdateStatus(_deviceId);
        const live = request?.action === 'status' && request.forceRefresh && status.currentVersion === '2.4.0'
          ? { ...status, state: 'available', targetVersion: '2.5.0' }
          : status;
        return {
          ...live,
          ...(_deviceId === VISUAL_MOCK_DEVICE_ID && request?.action === 'status' && request.forceRefresh
            && live.state !== 'downloading' && live.state !== 'relaunching' ? { channelChecked: true } : {}),
          ...(mockPeerUpdatePolicies.get(_deviceId) ?? stored),
          canManageAutoUpdate: true,
          unattendedInstallSupported: true,
          timeZone: 'Asia/Shanghai',
        } as T;
      }
    }
    if (request?.action === 'install') {
      const targetVersion = request.expectedVersion ?? '2.4.0';
      mockPeerUpdateProgress.set(_deviceId, { targetVersion, startedAt: Date.now() });
      if (_deviceId === VISUAL_MOCK_DEVICE_ID && targetVersion === '2.4.0') scheduleVisualPeerReconnect();
      return {
        version: PEER_APP_UPDATE_VERSION,
        accepted: true,
        state: 'downloading',
        targetVersion,
      } as T;
    }
    return visualMockPeerUpdateStatus(_deviceId) as T;
  }
  if (channel === 'provider-group:remote') {
    const reply = providerShareVisualInvoke(_deviceId, args[0]);
    if (reply !== undefined) return reply as T;
  }
  if (channel === 'maker:usage:device-rows') {
    const { gzip } = await import('pako');
    const now = new Date();
    const today = Date.UTC(now.getFullYear(), now.getMonth(), now.getDate());
    const modelRows = Array.from({length: _deviceId === VISUAL_MOCK_DEVICE_ID ? 75 : 3}, (_, i) => {
      const day = new Date(today-i*86400000).toISOString().slice(0,10);
      return ['gpt-5.4','claude-opus-4-6','gemini-2.5-pro','gpt-5.3-codex','deepseek-chat'].map((model,j) => ({
        day,model,agentKind:['codex','claude-code','pi','codex','pi'][j],
        inputTokens:Math.round(81000*(1.2+Math.sin(i/7+j*2))**2/(j+1)),outputTokens:2300,cacheReadTokens:47090,cacheCreateTokens:0,
      }));
    }).flat();
    return {format:'usage-device-rows-v1',sinceDay:null,todayKey:modelRows[0].day,rowsGz:btoa(String.fromCharCode(...gzip(JSON.stringify({modelRows}))))} as T;
  }
  if (channel === DEVICE_LINK_USAGE_WIDGET_SNAPSHOT_CHANNEL && _deviceId === VISUAL_MOCK_DEVICE_ID) {
    const now = new Date();
    const readings = [
      { id: 'claude', name: 'Claude Pro', value: '68', fill: 0.68, resetMinutes: 7210, when: '5天' },
      { id: 'codex', name: 'ChatGPT Plus', value: '42', fill: 0.42, resetMinutes: 2162, when: '1天12时' },
      { id: 'grok', name: 'SuperGrok', value: '22', fill: 0.22, resetMinutes: 43, when: '42分' },
      { id: 'cindy', name: 'Cindy AI 余额', value: '¥128.50', fill: 1, resetMinutes: null, when: '' },
    ] as const;
    return { ok: true, snapshot: {
      version: 1, generatedAtMs: now.getTime(), updatedAtMs: now.getTime(), locale: 'zh-CN', moneySymbol: '¥',
      sources: readings.map(reading => ({
        id: reading.id, name: reading.name, value: reading.value, fill: reading.fill,
        monogram: reading.name[0]!, logo: reading.id,
        kind: reading.id === 'cindy' ? 'balance' : 'subscription',
        label: null, unit: reading.id === 'cindy' ? null : '%',
        level: reading.fill <= 0.3 ? 'warn' : 'normal',
        when: reading.when, resetsAtMs: reading.resetMinutes == null ? null : now.getTime() + reading.resetMinutes * 60_000,
        reserve: false, emphasized: reading.id === 'claude', unusedAtReset: reading.id === 'grok',
      })),
      usage: { scope: 'local',
        days: Array.from({ length: 30 }, (_, i) => {
          const date = new Date(now);
          date.setDate(date.getDate() - 29 + i);
          return date.toLocaleDateString('sv-SE');
        }),
        daily: Array.from({ length: 30 }, (_, i) => ({
          tokens: [32000 + (i * 19731 % 156000), 21000 + (i * 27651 % 93000), 6000 + (i * 11721 % 38000)],
          money: [8.12, 5.18, 1.20], paid: 1.20,
        })),
      },
      strings: { today: '今日用量', scopeLocal: '这台电脑', dailyAverage: '日均', resetsIn: '{{duration}}后重置',
        'durationShort.days': '{{d}}天', 'durationShort.hours': '{{h}}时', 'durationShort.minutes': '{{m}}分',
        'durationShort.daysHours': '{{d}}天{{h}}时', 'durationShort.hoursMinutes': '{{h}}时{{m}}分',
        updatedHours: '{{n}} 小时前更新', updatedDays: '{{n}} 天前更新' },
    } } satisfies MobileUsageWidgetSnapshotResult as T;
  }
  if (_deviceId.startsWith('visual-glance-computer-')) {
    if (channel === 'local-db:sessions:list') return [] as T;
    if (channel === 'local-db:history:query') return { ok: true, sessions: [], hasMore: false } as T;
    if (channel === 'maker:bot-delegations:list') return { ok: true, delegations: [] } as T;
  }
  if (channel === 'local-db:messages:around-client-id' && typeof args[0] === 'string' && args[0].startsWith('qa-process-')) {
    if (args[0] === 'qa-process-unavailable') throw new Error('Process unavailable');
    return [
      { clientId: 'qa-source', role: 'user', content: 'Weather request' },
      ...(args[0] === 'qa-process-tools' ? [
        { clientId: 'qa-note', role: 'assistant', content: '我先查询天气。', agentMeta: { assistantPhase: 'commentary' } },
        { clientId: 'qa-tool', role: 'tool_use', content: { toolName: 'Weather', toolUseId: 'qa-tool', input: { city: 'Shanghai' } } },
        { clientId: 'qa-result', role: 'tool_result', toolUseId: 'qa-tool', content: 'Sunny, 20°C' },
      ] : []),
      { clientId: 'qa-final', role: 'assistant', content: 'Final answer', agentMeta: { assistantPhase: 'final_answer', turnCompleted: true } },
    ] as T;
  }
  if (channel === 'device-link:remote-desktop:v1') return new Promise<T>(() => {});
  const execution = groupExecutionVisualFixture(channel, args);
  if (execution !== undefined) return execution as T;
  const github = githubPrVisualFixture(channel, args[0]);
  if (github !== undefined) return github as T;
  const personalMention = personalMentionQaVisualFixture(channel, args[0]);
  if (personalMention !== undefined) return personalMention as T;
  const mask = groupMaskVisualFixture(channel, args[0]);
  if (mask !== undefined) return mask as T;
  const groupSettings = groupSettingsVisualFixture(channel, args[0]);
  if (groupSettings !== undefined) return groupSettings as T;
  const groupMention = groupMentionVisualFixture(channel, args[0]);
  if (groupMention !== undefined) return groupMention as T;
  const groupLinks = groupLinkVisualFixture(channel, args[0]);
  if (groupLinks !== undefined) return groupLinks as T;
  const sessionImport = sessionImportVisualFixture(channel, args[0]);
  if (sessionImport !== undefined) return sessionImport as T;
  if (channel === REMOTE_RESOURCE_GET_CHANNEL) {
    const ref = (args[0] as { ref?: RemoteResourceRef } | undefined)?.ref;
    if (ref?.collectionId === 'teammates' && ref.kind === 'bot' && ref.id === AUDIO_ATTACHMENT_FIXTURE) {
      return {
        ref, revision: '1', display: { title: 'Audio Attachment QA',
          avatar: { kind: 'asset', value: 'cindy://avatar/preset/cindy', fallbackText: 'C' } },
        links: [{ rel: 'conversation', target: { kind: 'session', sessionId: AUDIO_ATTACHMENT_FIXTURE } }],
        actions: [], blocks: [],
      } satisfies RemoteResource as T;
    }
  }
  if (process.env.EXPO_PUBLIC_CINDY_GROUP_TABLE_DEMO === '1'
    && channel === 'maker:remote-resources:get'
    && (args[0] as { ref?: { collectionId?: string; id?: string } })?.ref?.collectionId === BOT_GROUP_REMOTE_COLLECTION_ID
    && (args[0] as { ref?: { id?: string } })?.ref?.id === 'table-qa') {
    const content = [
      '窄屏表格：短表铺满正文，宽表横向滑动。',
      '', '| A | B |', '| --- | --- |', '| 1 | 2 |', '| 3 | [链接](https://example.com) |',
      '', '| ![x](https://example.com/a.png) | ![](https://example.com/b.png) |', '| --- | --- |',
      '| ![](https://example.com/b.png) | ![y](https://example.com/a.png) |',
      '', '| 项目 | 说明 | 状态 | 最后一列 |', '| --- | --- | --- | --- |',
      '| A | **长说明在单元格内换行，行高应随内容增加，下一行仍按相同列宽对齐。** | 完成 | 末列可见 |',
      '| B | | 进行中 | 末列第二行 |',
      '', '~~~text', 'code | unchanged', '~~~',
      '', '表格后正文：上下滚动仍可阅读。',
      '', '| 城市 | 一月 | 二月 | 三月 | 四月 | 五月 | 六月 | 合计 |', '| --- | --- | --- | --- | --- | --- | --- | --- |',
      '| 北城 | 12 | 15 | 18 | 21 | 24 | 27 | 117 |', '| 南港 | 9 | 11 | 13 | 15 | 17 | 19 | 84 |',
      '', '$$', 'f(x)=a_0+a_1x+a_2x^2+a_3x^3+a_4x^4+a_5x^5+a_6x^6+a_7x^7+a_8x^8+a_9x^9+a_{10}x^{10}', '$$',
      '', '宽表下方的正文：在这里左滑引用。',
    ].join('\n');
    const richContent = [
      '富文本消息里的宽表：',
      '', '| 编号 | 名称 | 颜色 | 尺寸 | 产地 | 库存 | 单价 | 备注 |', '| --- | --- | --- | --- | --- | --- | --- | --- |',
      '| A1 | [样品甲](https://example.com/a) | 蓝 | 中 | 东岸 | 40 | 12 | 无 |', '| B2 | 样品乙 | 绿 | 大 | 西岸 | 25 | 18 | 无 |',
      '', '```cindy-ui',
      JSON.stringify({ version: 1, seq: 1, op: 'create', id: 'note', kind: 'markdown', props: { text: '富文本块：这里左滑引用。' } }),
      '```',
    ].join('\n');
    return {
      ref: { collectionId: BOT_GROUP_REMOTE_COLLECTION_ID, kind: BOT_GROUP_REMOTE_RESOURCE_KIND, id: 'table-qa' }, revision: '1',
      display: { title: 'Table QA · Synthetic data' }, actions: [], links: [],
      blocks: [{ id: 'chat', primitive: BOT_GROUP_CHAT_PRIMITIVE, fallbackMarkdown: content, data: {
        id: 'table-qa', name: 'Table QA · Synthetic data', serverBacked: true,
        members: [{ botId: 'table-bot', name: 'QA Partner', status: 'active' }],
        messages: [{ id: 'table-message', sequence: 1, kind: 'message', authorKind: 'bot',
          authorBotId: 'table-bot', authorName: 'QA Partner', content, createdAt: NOW },
        { id: 'rich-table-message', sequence: 2, kind: 'message', authorKind: 'bot',
          authorBotId: 'table-bot', authorName: 'QA Partner', content: richContent, createdAt: NOW + 60_000 }],
        plans: [], createdAt: NOW, updatedAt: NOW,
      } }],
    } as T;
  }
  if (channel === "device-link:media:fetch") {
    const request = (args[0] ?? {}) as { url?: string; skipCache?: boolean };
    const fixture = await audioAttachmentFixture(request) ?? attachmentPreviewFixture(request.url ?? "");
    if (fixture) return fixture as T;
  }
  const answeredCard = pluginInstallCardSessions.find((id) => args[0] === `${id}-request`);
  if (channel === 'maker:resolve-interaction' && answeredCard) {
    pluginInstallCardsAnswered.add(answeredCard);
    remoteSessionStore.setPendingInteractions(answeredCard, []);
    return { accepted: true } as T;
  }
  if (channel === 'maker:resolve-interaction' && ['visual-codex-question-request', 'visual-codex-url-request', 'visual-codex-form-request'].includes(String(args[0]))) {
    const decision = args[1] as { kind?: string; answers?: Record<string, string>; behavior?: string; inProgress?: boolean };
    if (decision.inProgress) return { accepted: true } as T;
    const id = args[0] === 'visual-codex-form-request' ? codexFormSession : args[0] === 'visual-codex-question-request' ? codexQuestionSession : codexUrlSession;
    if (id === codexFormSession) codexFormAnswers = decision.answers ?? {};
    else if (id === codexQuestionSession) codexQuestionAnswers = decision.answers ?? {};
    else codexUrlCompleted = true;
    remoteSessionStore.setPendingInteractions(id, []);
    findRemoteHistoryView(VISUAL_MOCK_DEVICE_ID, id)?.invalidate();
    return { accepted: true } as T;
  }
  const realData = await loadVisualRealDataSnapshot();
  const previewResult = realData ? undefined : pluginPreviewFixture(channel, args);
  if (previewResult !== undefined) return previewResult as T;
  const mailResult = realData ? undefined : (mailVisualFixture(channel, args) ?? mailDraftCardFixture(channel, args));
  if (mailResult !== undefined) return mailResult as T;
  const pluginResult = realData ? undefined : pluginVisualFixture(channel, args);
  if (pluginResult !== undefined) return pluginResult as T;
  const prCardResult = realData ? undefined : prCardVisualFixture(channel, args);
  if (prCardResult !== undefined) return prCardResult as T;
  const actionsCardResult = realData ? undefined : actionsCardVisualFixture(channel, args);
  if (actionsCardResult !== undefined) return actionsCardResult as T;
  const teammateResult = realData ? undefined : teammateVisualFixture(channel, args);
  if (teammateResult !== undefined)
    return (channel === REMOTE_RESOURCE_MANIFEST_CHANNEL ? withPluginManagementManifest(teammateResult) : teammateResult) as T;
  if (channel === 'local-db:conversations:search') {
    const deviceId = realData?.device.deviceId ?? VISUAL_MOCK_DEVICE_ID;
    const sessions = _deviceId === deviceId ? realData?.sessions ?? visualMockSessions('all') : [];
    return searchCachedDeviceSessions(
      { deviceId: _deviceId, deviceName: realData?.device.name ?? VISUAL_MOCK_DEVICE_NAME, reachable: true },
      args[0] as ConversationSearchRequest,
      sessions.map(session => ({ ...session, deviceLinkDeviceId: deviceId })),
    ) as T;
  }
  if (channel === 'local-db:task-tags:execute') {
    const request = args[0] as TaskTagRequest;
    if (request.action !== 'list' && request.action !== 'get') {
      throw new Error('Task tag mutations are not implemented in visual mock');
    }
    const sessions = realData?.sessions ?? visualMockSessions();
    const tags = [...new Map(sessions.flatMap((session) => session.tags ?? [])
      .map((tag) => [tag.id, tag])).values()];
    return {
      tags,
      supportedColors: [...TASK_TAG_COLORS],
      sessions: request.action === 'get'
        ? sessions.filter((session) => request.sessionIds.includes(session.id))
          .map((session) => ({ sessionId: session.id, tags: session.tags ?? [] }))
        : [],
    } satisfies TaskTagResult as T;
  }
  if (realData && channel === 'local-db:sessions:patch-meta') throw new Error('UNSUPPORTED_CAPABILITY');
  if (realData) {
    switch (channel) {
      case 'local-db:sessions:list':
        return realDataSessions(realData, args[0] as string | undefined) as T;
      case 'local-db:sessions:get':
        return realDataSession(realData, String(args[0] ?? realData.selectedSessionId ?? '')) as T;
      case 'local-db:messages:list':
        return (realData.messagesBySession[String(args[0] ?? realData.selectedSessionId ?? '')] ?? []) as T;
      case 'local-db:messages:view': {
        const sessionId = String(args[0] ?? realData.selectedSessionId ?? '');
        return { version: 1, items: projectHistoryView(realData.messagesBySession[sessionId] ?? [], false),
          hasMore: false, nextCursor: null } as T;
      }
      case 'maker:get-pending-interactions':
        return (realData.pendingInteractionsBySession?.[String(args[0] ?? realData.selectedSessionId ?? '')] ?? []) as T;
      case 'maker:input:get-projection':
        return realDataProjection(realData, String(args[0] ?? realData.selectedSessionId ?? '')) as T;
      case 'maker:list-active':
        return [] as T;
    }
  }
  if (!realData && _deviceId === VISUAL_MOCK_DEVICE_ID) {
    if (args[0] === outboxFailureSession && channel === 'maker:input:get-projection'
      && (args[1] as { deliveryClientIds?: string[] } | undefined)?.deliveryClientIds?.length) {
      throw new Error('Visual fixture: delivery refused before enqueue');
    }
    if (args[0] === outboxRetrySession) {
      opts?.preSend?.();
      switch (channel) {
        case 'maker:input:enqueue': {
          const input = args[1] as QueuedRemoteMessage;
          if (!missedOutboxClientId) {
            missedOutboxClientId = input.clientId;
            throw new DeviceLinkError('INVOKE_TIMEOUT', 'Visual fixture: first reply lost');
          }
          if ((!outboxRetryRows.length && missedOutboxClientId !== input.clientId)
            || outboxRetryRows.some(row => row.clientId === input.clientId)) {
            throw new Error('Visual fixture: invalid retry');
          }
          outboxRetryRows.push(message(outboxRetrySession, input.clientId, 'user', input.persistedContent,
            Date.now() - NOW, { rowid: outboxRetryRows.length + 1 }));
          findRemoteHistoryView(VISUAL_MOCK_DEVICE_ID, outboxRetrySession)?.invalidate();
          return visualMockProjection(outboxRetrySession) as T;
        }
        case 'local-db:messages:around-client-id': {
          if (!outboxRetryHostUpgraded) throw new DeviceLinkError('CHANNEL_NOT_ALLOWED', 'Visual fixture: old peer');
          const found = outboxRetryRows.filter(row => row.clientId === args[1]);
          if (!found.length) throw new DeviceLinkError('NOT_FOUND', 'Visual fixture: no such message');
          return found as T;
        }
        case 'local-db:messages:view':
          if (opts?.legacyHistoryConfirmation) outboxRetryHostUpgraded = true;
          break;
      }
    }
    if (args[0] === outboxConfirmationSession) {
      switch (channel) {
        case 'maker:input:enqueue': {
          opts?.preSend?.();
          const input = args[1] as QueuedRemoteMessage;
          const row = message(outboxConfirmationSession, input.clientId, 'user', input.persistedContent,
            Date.now() - NOW, { rowid: outboxConfirmationRows.length + 1 });
          if (!unconfirmedVisualRow && !outboxConfirmationRows.length) {
            unconfirmedVisualRow = row;
          } else if (input.clientId === unconfirmedVisualRow?.clientId
            || outboxConfirmationRows.some((saved) => saved.clientId === input.clientId)) {
            throw new Error('Visual fixture: duplicate input');
          } else {
            outboxConfirmationRows.push(row);
            findRemoteHistoryView(VISUAL_MOCK_DEVICE_ID, outboxConfirmationSession)?.invalidate();
          }
          return visualMockProjection(outboxConfirmationSession) as T;
        }
        case 'local-db:messages:around-client-id':
          throw new DeviceLinkError('CHANNEL_NOT_ALLOWED', 'Visual fixture: old peer');
        case 'local-db:messages:view':
          if (opts?.legacyHistoryConfirmation && unconfirmedVisualRow) {
            opts?.preSend?.();
            if (outboxConfirmationReadMissed) {
              outboxConfirmationRows.push(unconfirmedVisualRow);
              unconfirmedVisualRow = undefined;
              findRemoteHistoryView(VISUAL_MOCK_DEVICE_ID, outboxConfirmationSession)?.invalidate();
            } else outboxConfirmationReadMissed = true;
          }
          break;
      }
    }
  }
  switch (channel) {
    case PROJECT_ALIASES_GET_CHANNEL:
      return visualProjectInfo() as T;
    case PROJECT_ALIASES_LIST_CHANNEL:
      return Array.from(visualProjectNames, ([projectKey, alias]) => ({ projectKey, alias })) as T;
    case PROJECT_AUTO_ICON_CHANNEL:
      return {image:null,source:'',kind:'none',candidate:false} as T;
    case PROJECT_ICON_IMAGE_CHANNEL:
      return (visualProjectImages.get((args[0] as { projectKey: string }).projectKey) ?? null) as T;
    case PROJECT_SETTINGS_SET_CHANNEL: {
      const request = args[0] as {
        create?: boolean;
        repositoryUrl?: string;
        projectKey: string;
        field: string;
        value: string | null | { name?: string; icon?: string | null; directories?: unknown };
        dataOwnerId: string;
        ownerGeneration: number;
      };
      if (request.dataOwnerId !== visualMockUser.id || request.ownerGeneration !== 1) throw new Error('Project account changed');
      const changes = request.field === 'profile' ? request.value as { name?: string; icon?: string | null; directories?: unknown }
        : request.field === 'name' ? { name: request.value as string } : { icon: request.value as string | null };
      let projectKey = request.projectKey;
      if (request.create && (projectKey === 'local:' || request.repositoryUrl)) {
        const folder = visualProjectFolder(request.repositoryUrl, changes.name);
        const baseDir = projectKey === 'local:' ? `${VISUAL_PROJECT_CREATION_ROOT}/${folder}` : projectKey.slice(6);
        projectKey = `local:${baseDir}`;
        recordVisualCreatedDir(baseDir);
        if (request.repositoryUrl) visualMockGitRoots.add(normalizeVisualPosixPath(baseDir));
        if (!mockRecentWorkdirs.some((row) => row.path === baseDir)) {
          mockRecentWorkdirs = [{ path: baseDir, lastUsedAt: ISO_NOW, exists: true }, ...mockRecentWorkdirs];
        }
      }
      if ('name' in changes) {
        if (typeof changes.name !== 'string' || changes.name.trim().length > 80) throw new Error('Invalid name');
        const name = changes.name.trim();
        if (name) visualProjectNames.set(projectKey, name); else visualProjectNames.delete(projectKey);
      }
      if ('icon' in changes) {
        if (isProjectImageDraft(changes.icon)) {
          visualProjectImages.set(projectKey, changes.icon);
          visualProjectIcons.set(projectKey, `cindy-media://blobs/${(++visualProjectImageRevision).toString(16).padStart(64, '0')}.png`);
        } else if (changes.icon === null || validProjectIcon(changes.icon)) {
          if (changes.icon) visualProjectIcons.set(projectKey, changes.icon); else visualProjectIcons.delete(projectKey);
          visualProjectImages.delete(projectKey);
        } else throw new Error('Invalid icon');
      }
      if ('directories' in changes && changes.directories !== undefined) {
        const parsed = parseProjectDirectories(changes.directories);
        if (parsed === null) throw new Error('Invalid project directories');
        if (parsed.length > 0) visualProjectDirectories.set(projectKey, parsed);
        else visualProjectDirectories.delete(projectKey);
      }
      return {
        ...visualProjectInfo(),
        ...(request.create ? { createdProjectKey: projectKey } : {}),
      } as T;
    }
    case SIDEBAR_GET_PROJECT_ORDER_CHANNEL:
      return {
        authoritative: true,
        available: true,
        pinnedProjectKeys: visualProjectPins.get(_deviceId) ?? [],
        manualProjectOrder: [...visualManualProjectOrder],
        projectOrder: visualProjectOrderMode,
        ownerStamp: { dataOwnerId: visualMockUser.id, ownerGeneration: 1 },
      } as T;
    case SIDEBAR_APPLY_PROJECT_ORDER_CHANNEL: {
      const request = (args[0] ?? {}) as {
        projectOrder?: SyncedProjectOrderMode;
        manualProjectOrder?: unknown;
        projectPin?: { projectKey: string; pinned: boolean };
      };
      if (request.projectPin) {
        const { projectKey, pinned } = request.projectPin;
        const other = (visualProjectPins.get(_deviceId) ?? []).filter(key => key !== projectKey);
        visualProjectPins.set(_deviceId, pinned ? [projectKey, ...other] : other);
        return visualMockInvoke<T>(_deviceId, SIDEBAR_GET_PROJECT_ORDER_CHANNEL);
      }
      if (request.projectOrder === 'activity' || request.projectOrder === 'custom') {
        visualProjectOrderMode = request.projectOrder;
      }
      if (Array.isArray(request.manualProjectOrder)) {
        visualManualProjectOrder = request.manualProjectOrder.filter((item): item is string => typeof item === 'string');
      }
      return {
        authoritative: true,
        available: true,
        pinnedProjectKeys: visualProjectPins.get(_deviceId) ?? [],
        manualProjectOrder: [...visualManualProjectOrder],
        projectOrder: visualProjectOrderMode,
        ownerStamp: { dataOwnerId: visualMockUser.id, ownerGeneration: 1 },
      } as T;
    }
    case MODEL_FAVORITES_GET:
      return [...visualModelFavorites] as T;
    case MODEL_FAVORITES_APPLY: {
      const mutation = args[0] as ModelFavoriteMutation | undefined;
      if (mutation?.kind === 'add') {
        visualModelFavorites.push({ ...mutation.item, uid: `visual-fav-${++visualModelFavoriteSeq}` });
      } else if (mutation?.kind === 'update') {
        const index = visualModelFavorites.findIndex((item) => item.uid === mutation.expected.uid);
        if (index >= 0) visualModelFavorites[index] = { ...mutation.item, uid: mutation.expected.uid };
      } else if (mutation?.kind === 'remove') {
        const index = visualModelFavorites.findIndex((item) => item.uid === mutation.expected.uid);
        if (index >= 0) visualModelFavorites.splice(index, 1);
      }
      return [...visualModelFavorites] as T;
    }
    case DL_SESSION_REFERENCE_CAPABILITY_CHANNEL:
      return { supported: true, version: 1 } as T;
    case COMPANION_CLOUD_CAPS_CHANNEL:
      return { companionCloud: COMPANION_CLOUD_VERSION } as T;
    case COMPANION_CLOUD_TARGETS_CHANNEL:
      return visualMockDevices()
        .filter((device) => !device.isSelf && device.deviceId !== _deviceId && device.online && device.remoteControlEnabled)
        .map((device) => ({ deviceId: device.deviceId, name: device.name, online: true })) as T;
    case ORCA_EXECUTION_DEVICES_CHANNEL: {
      const devices: OrcaExecutionDeviceView[] = visualMockDevices()
        .filter((device) => !device.isSelf && device.deviceId !== _deviceId && device.online && device.remoteControlEnabled)
        .map((device) => ({
          deviceId: device.deviceId,
          name: device.name,
          platform: device.platform ?? null,
          supported: true,
          supportsAgentDevice: true,
          supportsModelGroup: true,
        }));
      return { devices } as T;
    }
    case TASK_MIGRATION_CHANNEL: {
      const req = (args[0] ?? {}) as { action?: string; sessionId?: string; workingDir?: string | null };
      const knownProjects = Array.from(new Set(
        visualMockSessions('all')
          .filter((session) => session.workspaceKind === 'project')
          .map((session) => session.workingDir)
          .filter((dir): dir is string => typeof dir === 'string' && dir.length > 0),
      ));
      if (req.action === 'caps') {
        return {
          supported: true,
          deviceId: _deviceId,
          projects: knownProjects,
          teamMigration: true,
          externalTranscripts: true,
          copyEstimate: true,
          agents: ['cc', 'codex', 'pi'],
        } as T;
      }
      if (req.action === 'move-project' && req.sessionId) {
        const workingDir = typeof req.workingDir === 'string' && req.workingDir.trim() ? req.workingDir.trim() : null;
        const workspaceKind = workingDir ? 'project' : 'dialogue';
        const next = { ...taskMetaOverrides.get(req.sessionId), workingDir, workspaceKind } as Partial<RemoteSession>;
        taskMetaOverrides.set(req.sessionId, next);
        return {
          supported: true,
          deviceId: _deviceId,
          projectMove: { sessionId: req.sessionId, workingDir, workspaceKind },
        } as T;
      }
      return { supported: true, deviceId: _deviceId } as T;
    }
    case 'maker:get-context-usage':
      return UI_MOCK_PI_CONTEXT_USAGE as T;
    case 'maker:regenerate-title': {
      const id = (args[0] as { sessionId: string }).sessionId;
      const title = id === 'visual-running' || id === 'ui-mock-rich-answer' ? '修复窄窗口登录表单'
        : id === 'visual-pending' ? '清理构建目录中的旧缓存'
        : id === 'visual-queue' ? '补齐设置页深色模式截图'
        : visualMockMessages(id).find(message => message.role === 'user')?.content;
      await new Promise(resolve => setTimeout(resolve, 480));
      return { title: typeof title === 'string' ? title.trim().split('\n')[0]?.slice(0, 36) : null } as T;
    }
    case 'maker:predict-prompt':
      return { prompt: (args[0] as { sessionId?: string } | undefined)?.sessionId === 'visual-prompt-recommendation'
        ? '继续跟进 PR #4670' : null } as T;
    case 'local-db:sessions:patch-meta': {
      const id = String(args[0]);
      const original = visualMockSessions('all').find(session => session.id === id);
      if (!original) throw new Error('NOT_FOUND');
      const patch = args[1] as Partial<RemoteSession>;
      const until = patch.status !== undefined ? null : patch.snoozedUntil;
      const next = { ...taskMetaOverrides.get(id), ...patch,
        ...(until !== undefined ? { snoozedUntil: until, snoozedAt: until ? new Date().toISOString() : null } : {}) };
      taskMetaOverrides.set(id, next);
      return { ...original, ...next } as T;
    }
    case 'local-db:sessions:list':
      return visualMockSessions((typeof args[0] === 'string' ? args[0] : args[1]) as string | undefined) as T;
    case 'local-db:history:query':
      return { ok: true, sessions: visualMockSessions('all').filter(
          (row) => row.source === 'bot'), hasMore: false } as T;
    case 'local-db:sessions:get-many':
      return (args[0] as string[]).map(visualMockSession) as T;
    case 'local-db:sessions:get':
      return visualMockSession(String(args[0] ?? VISUAL_MOCK_SESSION_ID)) as T;
    case 'local-db:messages:work-details': {
      const rows = visualMockMessages(String(args[0]));
      const ref = args[1] as { firstMessageId: string; lastMessageId: string };
      const first = rows.findIndex((row) => row.id === ref.firstMessageId);
      const last = rows.findIndex((row) => row.id === ref.lastMessageId);
      return { version: 1, messages: first >= 0 && last >= first ? rows.slice(first, last + 1) : [], hasMore: false, nextCursor: null } as T;
    }
    case 'local-db:messages:view-intent': return undefined as T;
    case 'local-db:messages:around-client-id': {
      const rows = visualMockMessages(String(args[0]));
      const index = rows.findIndex((row) => row.clientId === args[1]);
      const radius = Math.max(0, Number((args[2] as { radius?: number } | undefined)?.radius ?? 0));
      return (index < 0 ? [] : rows.slice(Math.max(0, index - radius), index + radius + 1)) as T;
    }
    case 'local-db:messages:list':
      return visualMockMessages(String(args[0] ?? VISUAL_MOCK_SESSION_ID)) as T;
    case 'local-db:messages:view': {
      const sessionId = String(args[0] ?? VISUAL_MOCK_SESSION_ID);
      if (sessionId === VISUAL_SILENT_TURNS_LIVE_SESSION_ID) playSilentTurnsLive();
      const rows = visualMockMessages(sessionId);
      if (sessionId === 'ui-mock-my-questions') {
        const before = (args[1] as { before?: string } | undefined)?.before;
        const end = before ? rows.findIndex(row => row.id === before) : rows.length;
        const start = Math.max(0, end - 34);
        return { version: 1, items: projectHistoryView(rows.slice(start, end), false),
          hasMore: start > 0, nextCursor: start > 0 ? rows[start].id : null } as T;
      }
      if (sessionId === VISUAL_SILENT_TURNS_SESSION_ID) {
        const before = (args[1] as { before?: string } | undefined)?.before;
        const end = before ? rows.findIndex(row => row.id === before) : rows.length;
        const starts = rows.slice(0, end).flatMap((row, index) => row.role === 'user' ? [index] : []);
        const start = starts.at(-VISUAL_SILENT_TURNS_PAGE_TURNS) ?? 0;
        return { version: 1, items: projectHistoryView(rows.slice(start, end), false),
          hasMore: start > 0, nextCursor: start > 0 ? rows[start].id : null } as T;
      }
      return { version: 1, items: projectHistoryView(rows,
        sessionId.includes('running')), hasMore: false, nextCursor: null } as T;
    }
    case 'maker:get-pending-interactions':
      return visualMockPendingInteractions(String(args[0] ?? VISUAL_MOCK_SESSION_ID)) as T;
    case 'maker:input:get-projection':
      return visualMockProjection(String(args[0] ?? VISUAL_MOCK_SESSION_ID)) as T;
    case 'maker:list-active':
      return [
        { sessionId: 'visual-running', agentKind: 'cc', isTurnRunning: true },
        { sessionId: 'visual-automation-running', agentKind: 'cc', isTurnRunning: true },
      ] as T;
    case 'maker:get-capabilities':
      return visualMockCapabilities() as T;
    case 'maker:list-available-agents':
      return ['claude-code', 'codex', 'pi'] as T;
    case 'maker:provider:list':
      {
        const listed = realDataSnapshot ? [] : visualPickerProviders();
        const shared = providerShareVisualProviders() as Array<{ id: string }>;
        return { providers: [
          ...listed.map((provider) => shared.find((entry) => entry.id === provider.id) ?? provider),
          ...shared.filter((entry) => !listed.some((provider) => provider.id === entry.id)),
        ] } as T;
      }
    case 'model-groups:get':
      return visualPickerModelGroups() as T;
    case 'model-groups:resolve':
      return visualPickerRouteResolve(args[0]) as T;
    case 'model-groups:bind-session': {
      const sessionId = String((args[0] as { sessionId?: unknown } | undefined)?.sessionId ?? '');
      const bound = visualPickerBindRoute(args[0]);
      if (bound.changed) {
        setVisualAgentSwitchIntent(sessionId, null);
        pushVisualModelChoice(_deviceId, sessionId);
      }
      return bound.response as T;
    }
    case 'model-groups:get-session-binding':
      return visualPickerRouteBinding(String((args[0] as { sessionId?: unknown } | undefined)?.sessionId ?? '')) as T;
    case 'model-groups:unbind-session': {
      const sessionId = String((args[0] as { sessionId?: unknown } | undefined)?.sessionId ?? '');
      const unbound = visualPickerUnbindRoute(sessionId);
      if (unbound) pushVisualModelChoice(_deviceId, sessionId);
      return { ok: true, unbound } as T;
    }
    case 'maker:set-model': {
      const sessionId = String(args[0] ?? '');
      visualPickerUnbindRoute(sessionId);
      setVisualAgentSwitchIntent(sessionId, null);
      pushVisualModelChoice(_deviceId, sessionId);
      return {} as T;
    }
    case 'maker:switch-session-agent': {
      const sessionId = String(args[0] ?? '');
      const [, targetAgentKind, model, providerId, effort, fastMode, options] = args as [
        unknown, string, string, string | null | undefined, string | null | undefined,
        boolean | 'ultrafast' | null | undefined, { agentDeviceId?: string | null } | undefined,
      ];
      const current = visualMockSessions('all').find((session) => session.id === sessionId);
      const sameAsRunning = !!current
        && (current.agentKind === 'cc' ? 'claude-code' : current.agentKind) === targetAgentKind
        && current.model === model
        && (current.providerId ?? null) === (providerId ?? null)
        && (options?.agentDeviceId === undefined || (current.agentDeviceId ?? null) === options.agentDeviceId);
      visualPickerUnbindRoute(sessionId);
      setVisualAgentSwitchIntent(sessionId, sameAsRunning ? null : {
        targetAgentKind,
        model,
        providerId: providerId ?? null,
        ...(typeof effort === 'string' && effort ? { effort } : {}),
        ...(fastMode === true || fastMode === 'ultrafast' ? { fastMode } : {}),
        ...(options?.agentDeviceId !== undefined ? { agentDeviceId: options.agentDeviceId } : {}),
      });
      pushVisualModelChoice(_deviceId, sessionId);
      return (sameAsRunning ? {} : { deferred: true }) as T;
    }
    case 'maker:get-session-agent-switch-intent':
      return (visualAgentSwitchIntents.get(String(args[0] ?? '')) ?? null) as T;
    case 'maker:set-effort': {
      const sessionId = String(args[0] ?? '');
      if ((args[2] as { taskChoice?: unknown } | undefined)?.taskChoice === true
        && visualPickerSetPendingRouteEffort(sessionId, String(args[1] ?? ''))) {
        pushVisualModelChoice(_deviceId, sessionId);
      }
      return {} as T;
    }
    case 'maker:set-plan-mode': {
      const id = String(args[0] ?? '');
      const enabled = args[1] === true;
      if (id) {
        taskMetaOverrides.set(id, { ...taskMetaOverrides.get(id), planModeEnabled: enabled });
      }
      return undefined as T;
    }
    case 'maker:fork': {
      const first = args[0];
      if (first && typeof first === 'object') {
        const req = first as Omit<Partial<ForkRequest>, 'action'> & { action?: unknown };
        if (req.action === 'capabilities') {
          return { forkRequestVersion: 1, historyHandoff: true } as T;
        }
        if (req.action === 'create' || req.action === 'status') {
          return handleVisualForkRequest({ ...req, action: req.action }) as T;
        }
        throw Object.assign(new Error('[INVALID_PARAMS] Invalid fork request'), { code: 'INVALID_PARAMS' });
      }
      return forkVisualSession(
        typeof first === 'string' && first ? first : VISUAL_MOCK_SESSION_ID,
        typeof args[1] === 'string' ? args[1] : undefined,
      ) as T;
    }
    case 'maker:get-new-maker-defaults':
      return { worktreeEnabled: visualWorktreeEnabled } as T;
    case 'maker:apply-new-maker-worktree-pref': {
      const input = args[0] as { worktreeEnabled?: unknown } | undefined;
      if (typeof input?.worktreeEnabled === 'boolean') visualWorktreeEnabled = input.worktreeEnabled;
      return { worktreeEnabled: visualWorktreeEnabled } as T;
    }
    case 'maker:get-new-maker-worktree-branch-pref': {
      const baseRepo = String((args[0] as { baseRepo?: unknown } | undefined)?.baseRepo ?? '');
      const pref = visualWorktreeBranchPrefs.get(baseRepo);
      return (pref ? { baseRepo, ...pref } : null) as T;
    }
    case 'maker:apply-new-maker-worktree-branch-pref': {
      const input = (args[0] ?? {}) as { baseRepo?: unknown; sourceBranch?: unknown };
      const baseRepo = String(input.baseRepo ?? '');
      const sourceBranch = String(input.sourceBranch ?? 'main');
      const next = { sourceBranch, revision: (visualWorktreeBranchPrefs.get(baseRepo)?.revision ?? 0) + 1 };
      if (baseRepo) visualWorktreeBranchPrefs.set(baseRepo, next);
      return { baseRepo, ...next } as T;
    }
    case 'worktree:detect-cwd': {
      const cwd = String((args[0] as { cwd?: unknown } | undefined)?.cwd ?? '').trim();
      const repoRoot = resolveVisualMockGitRoot(cwd);
      if (!repoRoot) {
        return {
          isGitRepo: false,
          isInsideWorktree: false,
          gitInstalled: true,
          supportsRecoveryKeyDiscard: true,
        } as T;
      }
      const normalized = normalizeVisualPosixPath(cwd);
      return {
        isGitRepo: true,
        isInsideWorktree: normalized.includes('/.cindy-worktrees/'),
        gitInstalled: true,
        repoRoot,
        currentBranch: mockCurrentBranch,
        supportsRecoveryKeyDiscard: true,
        supportsCheckout: true,
      } as T;
    }
    case 'worktree:list-branches': {
      const rawBaseRepo = (args[0] as { baseRepo?: unknown } | undefined)?.baseRepo;
      if (rawBaseRepo !== undefined && !resolveVisualMockGitRoot(String(rawBaseRepo ?? ''))) {
        throw Object.assign(new Error('[NOT_GIT_REPO] baseRepo is not a known mock git repository'), {
          code: 'NOT_GIT_REPO',
        });
      }
      return {
        branches: ['main', 'feat/mobile-worktree', 'release/mobile'],
        current: mockCurrentBranch,
        remoteDefaultBranch: 'refs/remotes/origin/main',
      } as T;
    }
    case 'worktree:suggest-name':
      return { name: `demo-worktree-${++visualWorktreeSuggestSeq}` } as T;
    case 'worktree:create': {
      const req = (args[0] ?? {}) as {
        sessionId?: string;
        baseRepo?: string;
        name?: string;
        sourceBranch?: string;
        recoveryKey?: string;
      };
      const name = String(req.name ?? `demo-worktree-${++visualWorktreeSuggestSeq}`);
      const requestedBaseRepo = String(req.baseRepo ?? '/repo/xdt-maker');
      const repoRoot = resolveVisualMockGitRoot(requestedBaseRepo);
      if (!repoRoot) {
        return {
          ok: false,
          error: {
            kind: 'not_git_repo',
            message: '所选目录不是 Git 仓库',
          },
        } as T;
      }
      const sourceBranch = String(req.sourceBranch ?? 'main');
      return {
        ok: true,
        meta: {
          sessionId: String(req.sessionId ?? VISUAL_MOCK_SESSION_ID),
          name,
          path: `${repoRoot}/.cindy-worktrees/${name}`,
          baseRepo: requestedBaseRepo,
          branch: `cindy/${name}`,
          sourceBranch,
          createdAt: ISO_NOW,
          ...(req.recoveryKey ? { recoveryKey: req.recoveryKey } : {}),
        },
      } as T;
    }
    case 'worktree:discard-precreated':
    case 'worktree:cancel-precreated':
      return { discarded: true, branchDeleted: true } as T;
    case 'worktree:removal-preview': {
      const sid = String(args[0] ?? '');
      return {
        hasWorktree: sid === 'ui-mock-showcase-review-zh',
        dirty: sid === 'ui-mock-showcase-review-zh',
      } as T;
    }
    case 'maker:list-plugin-engines':
      return visualPickerPluginEngines() as T;
    case 'maker:get-plugin-engine-usage':
      return visualPickerPluginEngineUsage() as T;
    case 'maker:subscription-accounts': {
      const command = args[0] as { action?: string; providerId?: string } | undefined;
      return (command?.action === 'read' && command.providerId ? visualPickerAccountPool(command.providerId) : {}) as T;
    }
    case 'maker:usage:claude-subscription':
      return visualPickerClaudeUsage() as T;
    case 'maker:api-key:present':
      return { present: true } as T;
    case 'maker:usage:model-pricing':
      return {
        'claude-sonnet-4-6': { inputUsdPerMtok: 3, outputUsdPerMtok: 15 },
        'gpt-5.5': { inputUsdPerMtok: 2, outputUsdPerMtok: 10 },
      } as T;
    case 'maker:usage:account':
      return {
        windows: [
          { label: '5h', used: 42, limit: 100 },
          { label: 'weekly', used: 180, limit: 500 },
        ],
      } as T;
    case 'maker:usage:codex-rate-limits':
      return { account: {}, rateLimits: {}, rateLimitsByLimitId: null,
        rateLimitResetCredits: null, resetOffer: null } as T;
    case 'maker:schedule:list':
      return getVisualMockSchedules() as T;
    case 'maker:schedule:get':
      return (getVisualMockSchedules().find((item) => item.id === args[0]) ?? getVisualMockSchedules()[0]) as T;
    case 'maker:schedule:list-runs':
      return getVisualMockScheduleRuns(String(args[0] ?? 'visual-schedule-1')) as T;
    case 'maker:schedule:list-sidebar-index-runs': {
      const schedule = getVisualMockSchedules()[0];
      return { runs: getVisualMockScheduleRuns(schedule.id).map(run => ({
        ...run, runId: run.id, scheduleName: schedule.name, scheduleStatus: schedule.status,
      })) } as T;
    }
    case 'maker:schedule:get-inflight-count':
      return getVisualMockScheduleRuns(String(args[0] ?? '')).filter((r) => r.status === 'running').length as T;
    case 'maker:schedule:pause':
      return updateVisualMockScheduleStatus(String(args[0] ?? ''), 'paused') as T;
    case 'maker:schedule:resume':
      return updateVisualMockScheduleStatus(String(args[0] ?? ''), 'active') as T;
    case 'maker:schedule:run-now': {
      const sid = String(args[0] ?? 'visual-schedule-1');
      const now = Date.now();
      const runs = ensureVisualMockRunsMap().get(sid) ?? [];
      runs.unshift({
        id: `visual-run-${now}`,
        scheduleId: sid,
        sessionId: 'visual-automation-running',
        status: 'running',
        firedAt: now,
      });
      ensureVisualMockRunsMap().set(sid, runs);
      const target = getVisualMockSchedules().find((item) => item.id === sid);
      if (target) target.lastFiredAt = now;
      return undefined as T;
    }
    case 'maker:schedule:create': {
      const input = (args[0] ?? {}) as Record<string, unknown>;
      const now = Date.now();
      const created = {
        id: `visual-schedule-${now}`,
        name: String(input.name ?? 'New Automation'),
        prompt: String(input.prompt ?? ''),
        status: 'active' as const,
        recurring: Boolean(input.recurring ?? false),
        manual: Boolean(input.manual ?? false),
        cronExpr: typeof input.cronExpr === 'string' ? input.cronExpr : undefined,
        timezone: typeof input.timezone === 'string' ? input.timezone : 'Asia/Shanghai',
        agentKind: 'claude-code' as const,
        workspaceKind: input.workspaceKind === 'project' ? ('project' as const) : ('dialogue' as const),
        workingDir: typeof input.workingDir === 'string' ? input.workingDir : undefined,
        persistentSession: Boolean(input.persistentSession ?? false),
        silentWhenIdle: Boolean(input.silentWhenIdle ?? false),
        updatedAt: now,
        lastFiredAt: null,
        nextFireAt: input.manual ? null : now + 3_600_000,
      };
      getVisualMockSchedules().push(created);
      return created as T;
    }
    case 'maker:schedule:update': {
      const sid = String(args[0] ?? '');
      const patch = (args[1] ?? {}) as Record<string, unknown>;
      const list = getVisualMockSchedules();
      const target = list.find((item) => item.id === sid);
      if (target) {
        Object.assign(target, patch, { updatedAt: Date.now() });
      }
      return (target ?? list[0]) as T;
    }
    case 'maker:schedule:delete': {
      const sid = String(args[0] ?? '');
      const list = getVisualMockSchedules();
      const idx = list.findIndex((item) => item.id === sid);
      if (idx >= 0) list.splice(idx, 1);
      return undefined as T;
    }
    case 'maker:schedule:mark-run-read': {
      const runId = String(args[0] ?? '');
      const now = Date.now();
      for (const runs of ensureVisualMockRunsMap().values()) {
        const hit = runs.find((r) => r.id === runId);
        if (hit) hit.readAt = now;
      }
      return undefined as T;
    }
    case 'maker:schedule:mark-schedule-runs-read': {
      const sid = String(args[0] ?? '');
      const now = Date.now();
      for (const run of ensureVisualMockRunsMap().get(sid) ?? []) {
        run.readAt = now;
      }
      return undefined as T;
    }
    case 'maker:schedule:delete-run': {
      const runId = String(args[0] ?? '');
      for (const [sid, runs] of ensureVisualMockRunsMap().entries()) {
        const next = runs.filter((r) => r.id !== runId);
        if (next.length !== runs.length) ensureVisualMockRunsMap().set(sid, next);
      }
      return undefined as T;
    }
    case 'maker:schedule:list-templates':
      return visualMockScheduleTemplates() as T;
    case 'file-browser:remote-op':
      return handleVisualMockFileBrowser(args[0]) as T;
    case 'fs:list-dir': {
      const req = (args[0] ?? {}) as { path?: string; showHidden?: boolean };
      return visualMockDirectory(req.path, req.showHidden === true) as T;
    }
    case 'fs:stat-path': {
      const req = (args[0] ?? {}) as { path?: string };
      return visualMockStatPath(req.path) as T;
    }
    case 'fs:mkdir-p': {
      const req = (args[0] ?? {}) as { path?: string };
      return { resolvedPath: recordVisualCreatedDir(req.path ?? '/repo/xdt-maker') } as T;
    }
    case 'text-file:read-preview': {
      const path = String((args[0] as { filePath?: string })?.filePath ?? "");
      const fixture = attachmentPreviewFixture(
        `xdt-file://open?path=${encodeURIComponent(path)}`,
      );
      if (fixture && /\.(mmd|mermaid|md|json)$/.test(path))
        return {
          success: true,
          data: globalThis.atob(fixture.inlineBase64),
          size: fixture.size,
        } as T;
      return visualMockTextPreview() as T;
    }
    case 'maker:list-agent-commands':
      return { success: true, commands: [{ kind: 'agent-builtin', name: 'status', description: 'Show status' }] } as T;
    case 'maker:list-agent-skills':
      return { success: true, skills: [{ kind: 'agent-skill', name: 'visual-check', source: 'skill' }] } as T;
    case 'maker:scan-at-resources': {
      const { workingDir } = (args[1] ?? {}) as { workingDir?: string };
      if (workingDir === '/Users/demo/Library/Application Support/Cindy/dialogues/visual-prompt-recommendation') {
        return { success: false, error: 'Register this project directory to scan resources', items: [], truncated: false } as T;
      }
      return { success: true, items: [{ type: 'file', name: 'README.md', relPath: 'README.md' }] } as T;
    }
    case 'maker:goal:get-status':
      return null as T;
    case 'maker:plugins:get-state':
      return (args[0] === 'collab' ? { effectiveEnabled: true, collabWorkspaceKind: args[2] } : {}) as T;
    case ORCA_WORKER_PERMISSION_PREFERENCE:
      if (args.length > 0) throw new Error(`[PRECONDITION_FAILED] ${ORCA_WORKER_PREFS_WINDOW_UNAVAILABLE}`);
      return { defaultMode: 'bypassPermissions', override: 'bypassPermissions', canSkipFullAccessConfirmation: true } as T;
    case 'maker:worker-roles:get':
      return { roles: workerRoles } as T;
    case 'maker:worker-roles:apply': {
      const { kind, ...entry } = args[0] as { kind: string; role: string };
      const rest = workerRoles.filter((item) => item.role !== entry.role);
      workerRoles = kind === 'remember' ? [entry, ...rest] : rest;
      return { ok: true } as T;
    }
    case 'worktree:branch-sync-status': {
      const req = (args[0] ?? {}) as { branch?: string };
      const branch = req.branch || mockCurrentBranch;
      const remoteOnly = branch.startsWith('refs/remotes/');
      const cleanName = branch.replace(/^refs\/remotes\/origin\//, '');
      return {
        branch,
        remote: 'origin',
        remoteBranch: cleanName,
        remoteRef: `refs/remotes/origin/${cleanName}`,
        remoteOnly,
        ahead: 0,
        behind: mockBranchBehind,
        dirtyFiles: branch === mockCurrentBranch ? mockCheckoutDirtyFiles.length : 0,
        checkoutPath: branch === mockCurrentBranch ? '/Users/demo/Projects/orbit-garden-zh' : undefined,
      } as T;
    }
    case 'worktree:sync-branch': {
      const req = (args[0] ?? {}) as { branch?: string };
      const branch = req.branch || mockCurrentBranch;
      const updated = mockBranchBehind;
      mockBranchBehind = 0;
      const cleanName = branch.replace(/^refs\/remotes\/origin\//, '');
      return {
        updated,
        status: {
          branch,
          remote: 'origin',
          remoteBranch: cleanName,
          remoteRef: `refs/remotes/origin/${cleanName}`,
          remoteOnly: branch.startsWith('refs/remotes/'),
          ahead: 0,
          behind: 0,
          dirtyFiles: branch === mockCurrentBranch ? mockCheckoutDirtyFiles.length : 0,
          checkoutPath: branch === mockCurrentBranch ? '/Users/demo/Projects/orbit-garden-zh' : undefined,
        },
      } as T;
    }
    case 'worktree:checkout': {
      const req = (args[0] ?? {}) as {
        action: 'status' | 'switch' | 'undo' | 'restore' | 'result';
        branch?: string;
        strategy?: 'carry' | 'stash';
        stashId?: string;
        operationId?: string;
      };
      if (req.action !== 'status' && !/^[a-f0-9-]{36}$/.test(String(req.operationId ?? ''))) {
        throw new Error('INVALID_PARAMS: Invalid operation');
      }
      const buildStatus = () => ({
        current: mockCurrentBranch,
        head: 'a1b2c3d',
        files: [...mockCheckoutDirtyFiles],
        fileDetails: {
          'apps/mobile/src/session/WorktreeBranchSheet.tsx': { added: 42, removed: 6 },
          'apps/mobile/src/session/ProjectSettingsSheet.tsx': { added: 28, removed: 2 },
        },
        fingerprint: `${mockCurrentBranch}:${mockCheckoutDirtyFiles.length}`,
        sessions: [{ id: 'ui-mock-showcase-review-zh', name: '代码审查演示', running: false }],
        occupied: [],
        carryAllowed: true,
        stashes: [...mockCheckoutStashes],
      });
      if (req.action === 'switch' && req.branch) {
        const from = mockCurrentBranch;
        const to = req.branch.replace(/^refs\/remotes\/origin\//, '');
        const hadChanges = mockCheckoutDirtyFiles.length > 0;
        const strategy = req.strategy ?? 'carry';
        if (hadChanges && strategy === 'stash') {
          mockCheckoutStashes = [
            { id: `stash-${Date.now()}`, branch: from },
            ...mockCheckoutStashes,
          ];
          mockCheckoutDirtyFiles = [];
        }
        mockCurrentBranch = to;
        mockLastReceipt = { id: `rcpt-${Date.now()}`, from, to, strategy, hadChanges };
        return {
          status: buildStatus(),
          receipt: {
            ...mockLastReceipt,
            sessions: [{ id: 'ui-mock-showcase-review-zh', name: '代码审查演示', running: false }],
          },
        } as T;
      }
      if (req.action === 'undo' && mockLastReceipt) {
        mockCurrentBranch = mockLastReceipt.from;
        mockLastReceipt = null;
        return { status: buildStatus(), undoApplied: true } as T;
      }
      if (req.action === 'restore' && req.stashId) {
        mockCheckoutStashes = mockCheckoutStashes.filter((s) => s.id !== req.stashId);
        return { status: buildStatus() } as T;
      }
      return { status: buildStatus() } as T;
    }
    case 'worktree:restore-status': {
      const sid = String(args[0] ?? '');
      if (sid === 'ui-mock-showcase-review-zh' && !mockRestoredWorktreeSessions.has(sid)) {
        return {
          state: 'restorable',
          worktreePath: '/Users/demo/Projects/orbit-garden-zh/.cindy-worktrees/review-branch',
          hasSnapshot: true,
        } as T;
      }
      return { state: 'no-worktree' } as T;
    }
    case 'worktree:restore-for-session': {
      const sid = String(args[0] ?? '');
      mockRestoredWorktreeSessions.add(sid);
      return { ok: true, snapshotApplied: true } as T;
    }
    case 'local-db:recent-workdirs:list':
      return [...mockRecentWorkdirs] as T;
    case 'local-db:recent-workdirs:remove': {
      const targetPath = String((args[0] as { path?: string } | undefined)?.path ?? '');
      mockRecentWorkdirs = mockRecentWorkdirs.filter((row) => row.path !== targetPath);
      return { removed: true } as T;
    }
    case 'local-db:sessions:project-archive': {
      const req = (args[0] ?? {}) as {
        operation: 'preview' | 'apply';
        directory: string;
        action: 'archive' | 'unarchive';
        sessionId?: string;
      };
      const all = visualMockSessions('all');
      const targetStatus = req.action === 'archive' ? 'active' : 'archived';
      const matching = all.filter(
        (s) => s.workspaceKind === 'project' && s.workingDir === req.directory && s.status === targetStatus,
      );
      if (req.operation === 'preview') {
        return matching.map((s) => ({
          id: s.id,
          blocked: req.action === 'archive' && s.pinnedAt ? 'pinned' : null,
          hasWorktree: Boolean(s.worktreePath),
        })) as T;
      }
      if (req.operation === 'apply' && req.sessionId) {
        const target = matching.find((s) => s.id === req.sessionId);
        if (!target) return 'changed' as T;
        if (req.action === 'archive' && target.pinnedAt) return 'pinned' as T;
        taskMetaOverrides.set(target.id, {
          ...taskMetaOverrides.get(target.id),
          status: req.action === 'archive' ? 'archived' : 'active',
        });
        return 'updated' as T;
      }
      return 'changed' as T;
    }
    case 'maker:orca:execution-devices':
      return {
        devices: [
          {
            deviceId: VISUAL_ORCA_REMOTE_DEVICE_ID,
            name: VISUAL_ORCA_REMOTE_DEVICE_NAME,
            platform: 'win32',
            supported: true,
            supportsAgentDevice: true,
            supportsModelGroup: true,
          },
          {
            deviceId: 'cindy-visual-mock-linux',
            name: 'Ubuntu Build Box',
            platform: 'linux',
            supported: true,
          },
        ],
      } as T;
    case 'maker:collaboration-settings:get':
      return { workerSoftLimit: 3, workerHardLimit: 6 } as T;
    case 'local-db:orca-workflows:list-workers-by-lead':
      return visualOrcaWorkers.map((worker) => ({
        ...worker,
        session: {
          agentKind: worker.agentKind,
          model: worker.model,
        },
      })) as T;
    case 'local-db:orca-workflows:get-by-worker-session':
      return { leadSessionId: SHARED_REMOTE_CONTROL_FIXTURE.sessions.orcaLead.id } as T;
    case 'maker:worker:create': {
      const body = args[0] as {
        role?: string;
        label?: string;
        agent?: 'claude-code' | 'codex' | 'pi';
        model?: string;
        executionDeviceId?: string;
        workingDir?: string;
      };
      const id = `w-created-${Date.now()}`;
      const sessionId = `visual-orca-created-${Date.now()}`;
      const created: VisualMockOrcaWorker = {
        id,
        sessionId,
        role: body.role || 'developer',
        label: body.label || 'worker',
        agentKind: body.agent || 'codex',
        model: body.model || 'gpt-5.5',
        status: 'idle',
        ...(body.executionDeviceId ? {
          executionDevice: {
            deviceId: body.executionDeviceId,
            deviceName: body.executionDeviceId === VISUAL_ORCA_REMOTE_DEVICE_ID
              ? VISUAL_ORCA_REMOTE_DEVICE_NAME
              : 'Ubuntu Build Box',
            remoteSessionId: VISUAL_ORCA_REMOTE_WORKER_SESSION_ID,
            ...(body.workingDir ? { workingDir: body.workingDir } : {}),
            reachable: true,
          },
        } : {}),
      };
      visualOrcaWorkers = [...visualOrcaWorkers, created];
      return { ok: true, workerId: id, workerSessionId: sessionId } as T;
    }
    case 'maker:worker:update': {
      const body = args[0] as { workerId: string; role?: string; label?: string };
      visualOrcaWorkers = visualOrcaWorkers.map((worker) =>
        worker.id === body.workerId
          ? {
              ...worker,
              ...(body.role !== undefined ? { role: body.role } : {}),
              ...(body.label !== undefined ? { label: body.label } : {}),
            }
          : worker,
      );
      return { ok: true, workerId: body.workerId } as T;
    }
    case 'maker:worker:idle':
    case 'maker:worker:acknowledge-done': {
      const body = args[0] as { workerId: string };
      visualOrcaWorkers = visualOrcaWorkers.map((worker) =>
        worker.id === body.workerId ? { ...worker, status: 'idle' } : worker,
      );
      return { ok: true, workerId: body.workerId } as T;
    }
    case 'maker:worker:dispatch-ui-assignment': {
      const targetSessionId = String(args[1] ?? '');
      visualOrcaWorkers = visualOrcaWorkers.map((worker) =>
        worker.sessionId === targetSessionId ? { ...worker, status: 'running' } : worker,
      );
      return { ok: true } as T;
    }
    case 'maker:worker:archive': {
      const body = args[0] as { workerId: string };
      visualOrcaWorkers = visualOrcaWorkers.filter((worker) => worker.id !== body.workerId);
      return { ok: true, workerId: body.workerId } as T;
    }
    case 'maker:session:enable-orca':
    case 'maker:session:disable-orca':
      return { ok: true } as T;
    default:
      return {} as T;
  }
}

const VISUAL_MOCK_SHARED_AGENT_NET_ID = 'visual-mock-shared-agent-net';
const VISUAL_MOCK_SHARED_LEGACY_ID = 'visual-mock-shared-legacy';
const VISUAL_MOCK_SHARED_OFFLINE_ID = 'visual-mock-shared-offline';

let visualMockAgentNetPreferences = { enabled: false, onlyEncrypted: false };
const visualMockAgentNetListeners = new Set<() => void>();
const leftVisualMockSharedTaskIds = new Set<string>();

export function getVisualMockAgentNetPreferences(): { enabled: boolean; onlyEncrypted: boolean } {
  return visualMockAgentNetPreferences;
}

export function setVisualMockAgentNetPreferences(patch: { enabled?: boolean; onlyEncrypted?: boolean }): void {
  visualMockAgentNetPreferences = { ...visualMockAgentNetPreferences, ...patch };
  for (const listener of visualMockAgentNetListeners) listener();
}

export function subscribeVisualMockAgentNetPreferences(listener: () => void): () => void {
  visualMockAgentNetListeners.add(listener);
  return () => { visualMockAgentNetListeners.delete(listener); };
}

export function visualMockSharedTaskTransportBlocker(
  sharedTaskId: string,
  options?: { isOwner?: boolean },
): MobileAgentNetSharedTaskTransportBlocker | null {
  if (sharedTaskId === VISUAL_MOCK_SHARED_AGENT_NET_ID) {
    return visualMockAgentNetPreferences.enabled ? null : 'agent-net-disabled';
  }
  if (sharedTaskId === VISUAL_MOCK_SHARED_LEGACY_ID && !options?.isOwner
    && visualMockAgentNetPreferences.enabled && visualMockAgentNetPreferences.onlyEncrypted) {
    return 'only-encrypted-blocks-legacy';
  }
  return null;
}

function visualMockSharedTaskSnapshots() {
  const guests = [{
    memberId: 'visual-mock-member',
    accountId: visualMockUser.id,
    deviceIds: ['visual-mock-phone'],
    version: 1,
    displayName: visualMockUser.name,
    joinedAt: NOW - 600_000,
  }];
  const all = [
    {
      sharedTaskId: VISUAL_MOCK_SHARED_AGENT_NET_ID,
      sessionId: VISUAL_MOCK_SESSION_ID,
      title: 'Agent-Net 共享任务验收',
      ownerAccountId: 'visual-mock-colleague',
      hostDeviceId: VISUAL_MOCK_DEVICE_ID,
      sessionSource: 'desktop',
      revision: 1,
      status: 'active',
      guests,
    },
    {
      sharedTaskId: VISUAL_MOCK_SHARED_LEGACY_ID,
      sessionId: VISUAL_MOCK_SESSION_ID,
      title: '旧版通道共享任务验收',
      ownerAccountId: 'visual-mock-colleague',
      hostDeviceId: VISUAL_MOCK_DEVICE_ID,
      sessionSource: 'desktop',
      revision: 1,
      status: 'active',
      guests,
    },
    {
      sharedTaskId: VISUAL_MOCK_SHARED_OFFLINE_ID,
      sessionId: VISUAL_MOCK_SESSION_ID,
      title: '房主离线共享任务验收',
      ownerAccountId: 'visual-mock-colleague',
      hostDeviceId: VISUAL_MOCK_OFFLINE_DEVICE_ID,
      sessionSource: 'desktop',
      revision: 1,
      status: 'active',
      guests,
    },
  ];
  return all.filter(item => !leftVisualMockSharedTaskIds.has(item.sharedTaskId));
}

export async function visualMockApiFetch<T>(path: string, options?: Omit<ApiFetchOptions, 'token'>, includeManagementSamples = false): Promise<T> {
  if (process.env.EXPO_PUBLIC_CINDY_THREAD_QUOTE_DEMO === '1' && path.startsWith('/v1/')) {
    const { groupThreadVisualFixture } = await import('./groupThreadVisualFixture');
    return groupThreadVisualFixture(path, options?.body) as T;
  }
  await loadVisualRealDataSnapshot();
  if (path === '/api/device-link/shared-tasks' && (!options?.method || options.method === 'GET')) {
    return { sharedTasks: visualMockSharedTaskSnapshots() } as T;
  }
  const sharedTaskMatch = /^\/api\/device-link\/shared-tasks\/([^/]+)(\/leave)?$/.exec(path);
  if (sharedTaskMatch) {
    const sharedTaskId = decodeURIComponent(sharedTaskMatch[1]);
    if (sharedTaskMatch[2] === '/leave' && options?.method === 'POST') {
      leftVisualMockSharedTaskIds.add(sharedTaskId);
      return { memberId: 'visual-mock-member', status: 'left' } as T;
    }
    const detail = visualMockSharedTaskSnapshots().find(task => task.sharedTaskId === sharedTaskId);
    if (!detail) throw new ApiError('NOT_FOUND', 404, 'Shared task not found');
    return detail as T;
  }
  if (path === '/api/device-link/devices') return { devices: visualMockDevices(includeManagementSamples) } as T;
  if (path.startsWith('/api/device-link/devices/')) {
    const device = visualMockDevices(includeManagementSamples).find((item) => path === `/api/device-link/devices/${encodeURIComponent(item.deviceId)}`);
    if (!device) throw new ApiError('NOT_FOUND', 404, 'Device not found');
    if (options?.method === 'DELETE') {
      if (device.online) throw new ApiError('ALREADY_EXISTS', 409, 'Device is online');
      deletedDeviceIds.add(device.deviceId);
      renamedDevices.delete(device.deviceId);
      return { deviceId: device.deviceId, deleted: true } as T;
    }
    if (options?.method === 'PATCH') {
      const name = (options.body as { name?: unknown } | undefined)?.name;
      if (typeof name !== 'string' || !name.trim()) throw new ApiError('INVALID_ARGUMENT', 400, 'Device name is required');
      renamedDevices.set(device.deviceId, name.trim());
    }
    return { deviceId: device.deviceId, name: renamedDevices.get(device.deviceId) ?? device.name } as T;
  }
  if (path === '/api/device-link/media/presign-get') return { url: IMAGE_DATA_URL } as T;
  if (path === '/api/device-link/media/presign-put') return { url: IMAGE_DATA_URL, key: 'visual-mock-upload' } as T;
  if (path === '/api/device-link/media') return { url: IMAGE_DATA_URL } as T;
  return {} as T;
}

async function loadVisualRealDataSnapshot(): Promise<VisualRealDataSnapshot | null> {
  if (!MOBILE_VISUAL_MOCK_REALDATA_URL) return null;
  if (realDataSnapshot) return realDataSnapshot;
  if (!realDataLoadPromise) {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        reject(new Error('Visual snapshot load timed out'));
        controller.abort();
      }, VISUAL_REALDATA_TIMEOUT_MS);
    });
    const request = (async () => {
      const response = await fetch(MOBILE_VISUAL_MOCK_REALDATA_URL, {
        cache: 'no-store', signal: controller.signal,
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      return normalizeRealDataSnapshot(await response.json());
    })();
    realDataLoadPromise = Promise.race([request, timeout])
      .then((snapshot) => {
        realDataSnapshot = snapshot;
        return snapshot;
      })
      .catch((error) => {
        if (!didWarnRealDataLoad) {
          didWarnRealDataLoad = true;
          console.warn('[visualMock] failed to load real data snapshot', error);
        }
        return null;
      })
      .finally(() => clearTimeout(timer));
  }
  return realDataLoadPromise;
}

function normalizeRealDataSnapshot(raw: unknown): VisualRealDataSnapshot {
  const snapshot = raw as Partial<VisualRealDataSnapshot> | null;
  if (
    !snapshot
    || snapshot.schema !== 'cindy-mobile-visual-realdata-v1'
    || !snapshot.device
    || typeof snapshot.device.deviceId !== 'string'
    || typeof snapshot.device.name !== 'string'
    || !Array.isArray(snapshot.sessions)
    || !snapshot.messagesBySession
  ) {
    throw new Error('invalid real data snapshot');
  }
  return {
    schema: 'cindy-mobile-visual-realdata-v1',
    device: snapshot.device,
    selectedSessionId: typeof snapshot.selectedSessionId === 'string' ? snapshot.selectedSessionId : null,
    sessions: snapshot.sessions,
    messagesBySession: snapshot.messagesBySession,
    pendingInteractionsBySession: snapshot.pendingInteractionsBySession ?? {},
    projectionsBySession: snapshot.projectionsBySession ?? {},
  };
}

function seedRealDataStore(snapshot: VisualRealDataSnapshot | null): boolean {
  if (!snapshot) return false;
  remoteSessionStore.setDeviceIdentity(visualMockDevices().map((device) => ({
    deviceId: device.deviceId,
    name: device.name,
  })));
  remoteSessionStore.setDeviceSessions(snapshot.device.deviceId, snapshot.device.name, snapshot.sessions);
  for (const session of snapshot.sessions) {
    remoteSessionStore.setMessages(session.id, snapshot.messagesBySession[session.id] ?? []);
    remoteSessionStore.setInputProjection(session.id, realDataProjection(snapshot, session.id));
    remoteSessionStore.setPendingInteractions(
      session.id,
      snapshot.pendingInteractionsBySession?.[session.id] ?? [],
    );
  }
  remoteSessionStore.setActiveSessionSnapshots(snapshot.device.deviceId, []);
  return true;
}

function realDataSessions(snapshot: VisualRealDataSnapshot, statusFilter?: string): RemoteSession[] {
  if (statusFilter === 'automation') return snapshot.sessions.filter((session) => session.source === 'scheduler');
  if (statusFilter === 'archived') return snapshot.sessions.filter((session) => session.status === 'archived');
  return snapshot.sessions;
}

function realDataSession(snapshot: VisualRealDataSnapshot, sessionId: string): RemoteSession {
  return (
    snapshot.sessions.find((session) => session.id === sessionId)
    ?? snapshot.sessions.find((session) => session.id === snapshot.selectedSessionId)
    ?? snapshot.sessions[0]
  );
}

function realDataProjection(snapshot: VisualRealDataSnapshot, sessionId: string): InputProjection {
  return (
    snapshot.projectionsBySession?.[sessionId] ?? {
    ...visualMockProjection(sessionId),
    pendingQueue: [],
    queueExpanded: false,
  }
  );
}

function visualMockSessions(statusFilter?: string): RemoteSession[] {
  const catalogBase = getUiMockRows().sessions.map(catalogSession);
  const richBase = catalogBase.find(session => session.id === 'ui-mock-rich-answer')!;
  const allSessions = [
    ...[...visualForkedSessions.values()].reverse().map(fork => fork.session),
    visualMockSession(AUDIO_ATTACHMENT_FIXTURE),
    { ...richBase, id: retainedInputSession,
      title: '评审记录', preview: '先核对今天的交付时间。', _count: { messages: 2 } },
    ...['visual-teammate-process', 'visual-teammate-handoff', VISUAL_SILENT_TURNS_SESSION_ID, VISUAL_SILENT_TURNS_LIVE_SESSION_ID].map(id => ({
      ...richBase, id, source: 'bot' as const, title: 'Cindy', companion: { id: 'cindy-default', role: 'canonical' as const },
    })),
    ...catalogBase,
    sessionFromShared(SHARED_REMOTE_CONTROL_FIXTURE.sessions.primary, {
      preview: '请检查手机版远程控制的 shared core 迁移。',
    }),
    sessionFromShared(SHARED_REMOTE_CONTROL_FIXTURE.sessions.orcaLead, {
      preview: 'Lead 正在分配移动端 UI 检查任务。',
    }),
    sessionFromShared(SHARED_REMOTE_CONTROL_FIXTURE.sessions.orcaWorker, {
      preview: 'Worker 正在回传截图证据。',
    }),
  ].map(session => ({ ...session, ...taskMetaOverrides.get(session.id) }));
  if (statusFilter === 'archived') return allSessions.filter((session) => session.status === 'archived');
  if (statusFilter === 'automation') return allSessions.filter((session) => session.source === 'scheduler' && session.status === 'active');
  if (statusFilter === 'all') return allSessions;
  return allSessions.filter((session) => session.status === 'active');
}

function catalogSession(row: UiMockSessionRow): RemoteSession {
  const iso = (ms: number) => new Date(ms).toISOString();
  return {
    id: row.id,
    userId: visualMockUser.id,
    title: row.title,
    workingDir: row.workingDir ?? `/Users/demo/Library/Application Support/Cindy/dialogues/${row.id}`,
    workspaceKind: row.workspaceKind,
    model: row.model,
    effort: row.effort,
    permissionMode: row.permissionMode,
    fastMode: row.fastMode,
    status: row.status,
    agentKind: row.agentKind,
    source: row.source,
    ...(row.id === 'visual-automation-running' ? { source: 'bot', companion: { id: 'cindy-default', role: 'routine' } } : {}),
    ...(row.id === 'ui-mock-long-title' ? { source: 'bot', companion: { id: 'visual-bot-lizi', role: 'channel', channel: 'telegram' } } : {}),
    ...(row.id === 'ui-mock-showcase-review-zh' ? { worktreePath: '/Users/demo/Projects/orbit-garden-zh/.cindy-worktrees/review-branch' } : {}),
    pinnedAt: row.pinnedAt === null ? null : iso(row.pinnedAt),
    userSendAt: iso(row.userSendAt),
    createdAt: iso(row.createdAt),
    updatedAt: iso(row.updatedAt),
    preview: row.preview,
    _count: { messages: row.messageCount },
    ...visualPickerSessionOverlay(row.id),
    ...(row.id === 'visual-prompt-recommendation' ? { lastTurnEndedAt: row.updatedAt } : {}),
  };
}

function visualMockSession(id: string): RemoteSession {
  const forked = visualForkedSessions.get(id)?.session;
  if (forked) return { ...forked, ...taskMetaOverrides.get(id) };
  if (id === outboxConfirmationSession || id === outboxFailureSession || id === outboxRetrySession) {
    return { ...visualMockSession('ui-mock-rich-answer'), id,
      title: id === outboxConfirmationSession ? 'Delivery confirmation'
        : id === outboxRetrySession ? 'Delivery retry' : 'Send failure',
      _count: { messages: visualMockMessages(id).length } };
  }
  if (id === AUDIO_ATTACHMENT_FIXTURE) {
    const row = getUiMockRows().sessions.find(session => session.id === 'ui-mock-rich-answer')!;
    return { ...catalogSession(row), id, source: 'bot', title: 'Audio Attachment QA',
      companion: { id, role: 'canonical' } };
  }
  if (id === codexQuestionSession || id === codexUrlSession || id === codexFormSession) return { ...visualMockSession('ui-mock-rich-answer'), id,
    title: id === codexFormSession ? 'Codex 表单验收' : id === codexQuestionSession ? 'Codex 提问验收' : 'Codex 链接确认验收', agentKind: 'codex', _count: { messages: 3 } };
  if (id.startsWith('visual-entry-replay-')) return { ...visualMockSession('ui-mock-rich-answer'), id, title: id, _count: { messages: 0 } };
  if (pluginInstallCardSessions.includes(id)) return { ...visualMockSession('ui-mock-rich-answer'), id,
    title: id === pluginInstallCardSession ? 'Agent 安装插件确认' : 'Agent 安装插件确认（缺来源）', _count: { messages: 1 } };
  if (id === 'visual-teammate-b2b') return { ...visualMockSession('ui-mock-rich-answer'), id, source: 'bot', title: 'Cindy · 内部通讯',
    companion: { id: 'visual-bot-b2b', role: 'canonical' } };
  if (id === 'visual-teammate-process' || id === 'visual-teammate-handoff' || isVisualSilentTurnsSession(id)) return { ...visualMockSession('ui-mock-rich-answer'), id, source: 'bot', title: 'Cindy',
    companion: { id: id === VISUAL_SILENT_TURNS_TOPIC_SESSION_ID ? VISUAL_SILENT_TURNS_TOPIC_BOT_ID : 'cindy-default', role: 'canonical' } };
  if (id === VISUAL_MAIL_DRAFT_SESSION_ID) return { ...visualMockSession('ui-mock-rich-answer'), id, title: '回复试玩反馈' };
  if (id === VISUAL_TEAMMATE_SESSION_ID || id.startsWith(`${VISUAL_TEAMMATE_SESSION_ID}:`)
    || [...visualTeammateThreads.values()].some(
      (thread) => thread.sessionId === id)) return {
    ...visualMockSession('ui-mock-rich-answer'), id, source: 'bot', title: 'Cindy · 演示群任务',
  };
  if (id === VISUAL_ORCA_REMOTE_WORKER_SESSION_ID) {
    return {
      ...sessionFromShared(SHARED_REMOTE_CONTROL_FIXTURE.sessions.orcaWorker),
      id: VISUAL_ORCA_REMOTE_WORKER_SESSION_ID,
      title: 'Windows E2E 回归验收',
      workingDir: 'D:\\projects\\cindy',
      orcaRole: null,
      orcaRemoteLead: {
        leadDeviceId: VISUAL_MOCK_DEVICE_ID,
        leadDeviceName: VISUAL_MOCK_DEVICE_NAME,
        leadSessionId: SHARED_REMOTE_CONTROL_FIXTURE.sessions.orcaLead.id,
        leadTitle: SHARED_REMOTE_CONTROL_FIXTURE.sessions.orcaLead.title,
        workerLabel: 'win-e2e',
      },
      preview: '已完成 Windows 端 E2E 回归并回报 Lead。',
    };
  }
  return (
    visualMockSessions('all').find((session) => session.id === id) ?? visualMockSessions()[0]
  );
}

function sessionFromShared(
  source: typeof SHARED_REMOTE_CONTROL_FIXTURE.sessions.primary,
  patch: Partial<RemoteSession> = {},
): RemoteSession {
  return {
    ...source,
    userId: visualMockUser.id,
    source: source.orcaRole ? 'orca' : 'desktop',
    pinnedAt: null,
    userSendAt: new Date(NOW - 30_000).toISOString(),
    createdAt: new Date(NOW - 300_000).toISOString(),
    updatedAt: new Date(NOW - 20_000).toISOString(),
    _count: { messages: source.id === VISUAL_MOCK_SESSION_ID ? SHARED_REMOTE_CONTROL_FIXTURE.rawMessages.length : 2 },
    ...patch,
  };
}

function visualMockMessages(sessionId: string): RemoteMessage[] {
  const forked = visualForkedSessions.get(sessionId);
  if (forked) return forked.messages;
  if (sessionId === VISUAL_SILENT_TURNS_SESSION_ID) return silentTurnsVisualMessages(NOW);
  if (sessionId === VISUAL_SILENT_TURNS_TOPIC_SESSION_ID) return silentTurnsTopicVisualMessages(NOW);
  if (sessionId === VISUAL_SILENT_TURNS_LIVE_SESSION_ID) {
    return silentTurnsLiveVisualMessages(silentTurnsLive?.openedAt ?? NOW, silentTurnsLive?.stage ?? 0);
  }
  if (sessionId === 'visual-teammate-handoff') {
    const target = 'ui-mock-showcase-feedback-zh';
    const title = '试玩反馈整理';
    return [
      message(sessionId, 'ask', 'user', '帮我整理这轮试玩的反馈。', -95000),
      message(sessionId, 'work', 'tool_use', { toolName: 'send_to_session', toolUseId: 'start', input: {} }, -90000),
      message(sessionId, 'receipt', 'tool_result', { ok: true, target_session_id: target, target_title: title, wake_kind: 'created' }, -42000, { toolUseId: 'start' }),
      message(sessionId, 'answer', 'assistant', `已在 [${title}](cindy://session/${target}) 开始整理。整理完会把需要跟进的问题发回这里。`, -40000, { agentMeta: { assistantPhase: 'final_answer', turnCompleted: true } }),
      message(sessionId, 'letter', 'user', '收到了三条试玩反馈，其中两条关于操作引导。', -20000, { agentMeta: { origin: { kind: 'session', senderSessionId: target, senderSessionTitle: title } } }),
    ];
  }
  if (sessionId === retainedInputSession) return [
    message(sessionId, 'new-input', 'user', '先核对今天的交付时间。', -2000),
    message(sessionId, 'new-reply', 'assistant', '今天下午四点交付。', -1000),
  ];
  if (sessionId === outboxConfirmationSession) return [...outboxConfirmationRows];
  if (sessionId === outboxRetrySession) return [...outboxRetryRows];
  if (sessionId === outboxFailureSession) return [];
  if (sessionId === codexFormSession) return [
    message(sessionId, 'codex-form-context', 'assistant', 'MCP 表单验收：必填、长度限制和精确枚举。', -3000),
    ...(codexFormAnswers === null ? [] : [message(sessionId, 'codex-form-result', 'assistant', JSON.stringify(codexFormAnswers), -1000)]),
  ];
  if (sessionId === codexQuestionSession) return [
    message(sessionId, 'codex-user', 'user', '请分别核对文字与文件的结果。', -3000),
    message(sessionId, 'codex-context', 'assistant', '文字与文件需要分别确认。两道题的标题相同，请第一题选 A，第二题选 B。你可以先收起回答区，继续阅读或输入消息。', -2000),
    message(sessionId, 'codex-ask', 'ask_user', { requestId: 'visual-codex-question-request', questions: codexQuestions(),
      status: codexQuestionAnswers === null ? 'pending' : 'answered', answers: codexQuestionAnswers }, -1000),
  ];
  if (sessionId === codexUrlSession) return [message(sessionId, 'codex-url-context', 'assistant',
    codexUrlCompleted ? '链接请求已回传。' : '服务请求你打开链接，完成后再确认。', -1000)];
  if (sessionId.startsWith('visual-entry-replay-')) return entryReplayMessages(sessionId);
  if (pluginInstallCardSessions.includes(sessionId)) return [message(sessionId, 'plugin-install-card-context', 'assistant',
    pluginInstallCardsAnswered.has(sessionId) ? '已回传安装决定。' : '需要安装一个插件来继续，请确认。', -1000)];
  if (sessionId === 'visual-teammate-b2b') {
    const trace = (direction: 'received' | 'sent', sequence: number) => ({ botDirectMessage: {
      v: 1, threadId: 'visual-b2b-thread', viewerBotId: 'visual-bot-b2b', peerBotId: 'visual-bot-lizi',
      peerBotName: 'LiZi', direction, sequence, preview: sequence === 1 ? '请核对版式。' : '已核对，入口左对齐。',
    } });
    return [
      message(sessionId, 'b2b-received', 'assistant', '', -90000, { agentMeta: trace('received', 1) }),
      message(sessionId, 'bot-dm:visual-b2b-thread:delivery', 'user', '[UI_ACTION_TRIGGER]请核对版式。', -89000),
      message(sessionId, 'b2b-thinking', 'thinking', { text: '核对版式', durationMs: 1000 }, -80000, { agentMeta: { botPrivateReply: true } }),
      message(sessionId, 'b2b-send', 'tool_use', { toolName: 'mcp:cindy_helper:send_to_agent', toolUseId: 'b2b-send', input: { target_id: 'visual-bot-lizi', message: '已核对，入口左对齐。' } }, -75000, { agentMeta: { botPrivateReply: true } }),
      message(sessionId, 'b2b-sent', 'assistant', '', -70000, { agentMeta: trace('sent', 2) }),
      message(sessionId, 'b2b-send-result', 'tool_result', { ok: true, accepted: true }, -69000, { toolUseId: 'b2b-send', agentMeta: { botPrivateReply: true } }),
      message(sessionId, 'b2b-internal', 'assistant', 'B2B-INTERNAL-HIDDEN', -65000, { agentMeta: { botPrivateReply: true, assistantPhase: 'final_answer', turnCompleted: true } }),
      message(sessionId, 'b2b-owner', 'user', '把核对结果告诉我。', -30000),
      message(sessionId, 'b2b-owner-answer', 'assistant', '入口已经左对齐，完整往来可以点开查看。', -20000, { agentMeta: { assistantPhase: 'final_answer', turnCompleted: true } }),
    ];
  }
  if (sessionId === VISUAL_MAIL_DRAFT_SESSION_ID) return [
    message(sessionId, 'mail-draft-user', 'user', '帮我回复 Avery，说两个问题都记下了，约下周二或周三下午通话。', -60000),
    message(sessionId, 'mail-draft-call', 'tool_use', { toolName: 'mcp__cindy__ghost_call', input: { ghost_id: 'google-gmail', tool: 'gmail_run' }, toolUseId: 'mail-draft-call' }, -50000),
    message(sessionId, 'mail-draft-result', 'tool_result', JSON.stringify({ ok: true, result: { draft: 'saved', xdt_card_id: VISUAL_MAIL_DRAFT_CALL_ID } }), -49000, { toolUseId: 'mail-draft-call' }),
    message(sessionId, 'mail-draft-answer', 'assistant', '草稿已经写好，抄送了 Sam 和试玩团队。确认没问题就点发送。', -45000, { agentMeta: { assistantPhase: 'final_answer', turnCompleted: true } }),
  ];
  if (sessionId === AUDIO_ATTACHMENT_FIXTURE) return [
    message(sessionId, 'fixture-audio-user', 'user', 'Preview the audio samples.', -10_000),
    message(sessionId, 'fixture-audio-tool', 'tool_use', { toolName: 'mcp:cindy:ghost_call', toolUseId: 'fixture-audio-tool' }, -9_000),
    message(sessionId, 'fixture-audio-result', 'tool_result', { xdt_audio_tracks: audioFixtureTracks }, -8_000, { toolUseId: 'fixture-audio-tool' }),
    message(sessionId, 'fixture-audio-done', 'assistant', 'Here are the audio samples.', -7_000, {
      agentMeta: { assistantPhase: 'final_answer', turnCompleted: true },
    }),
  ];
  if (sessionId === 'visual-teammate-process') return [
    message(sessionId, 'fixture-process-source', 'user', '帮我整理任务和 PR 的进展。', -420_000),
    message(sessionId, 'fixture-first-work', 'thinking', { text: '核对任务记录', durationMs: 1000 }, -80000),
    message(sessionId, 'fixture-note1', 'assistant', '我先核对任务的最近进展，再看未完成 PR 的阻塞点。', -70000, { agentMeta: { assistantPhase: 'commentary' } }),
    message(sessionId, 'fixture-read', 'tool_use', { toolName: 'Read', input: { file_path: '/repo/tasks.md' }, toolUseId: 'fixture-read' }, -65000),
    message(sessionId, 'fixture-read-result', 'tool_result', 'Error: file not found', -64000, { toolUseId: 'fixture-read' }),
    message(sessionId, 'fixture-note2', 'assistant', '刚才的读取没有完成。我会保留已有记录，换一种方式继续核对。', -60000, { agentMeta: { assistantPhase: 'commentary' } }),
    message(sessionId, 'fixture-model-switch', 'agent_switch', { fromAgentKind: 'pi', toAgentKind: 'codex', fromModel: 'quota-test', toModel: 'gpt-6.1-sol' }, -55000),
    message(sessionId, 'fixture-second-work', 'thinking', { text: '继续核对当前状态', durationMs: 1000 }, -50000),
    message(sessionId, 'fixture-search', 'tool_use', { toolName: 'Grep', input: { pattern: 'task', path: '/repo' }, toolUseId: 'fixture-search' }, -45000),
    message(sessionId, 'fixture-search-result', 'tool_result', 'Found task records', -44000, { toolUseId: 'fixture-search' }),
    message(sessionId, 'fixture-note3', 'assistant', '任务与 PR 的信息已核对，正在整理摘要。', -40000, { agentMeta: { assistantPhase: 'commentary' } }),
    message(sessionId, 'fixture-result', 'assistant', '任务与 PR 的进展已整理，需要跟进的两项工作已列出。', -30000, { agentMeta: { assistantPhase: 'final_answer', turnCompleted: true } }),
  ];
  const topic = [...visualTeammateThreads.values()].find(
    (thread) => thread.sessionId === sessionId);
  if (topic) return topic.replyCount ? [
    message(sessionId, 'visual-topic-user', 'user', '把移动端和群聊的话题入口统一起来。', -180_000),
    message(sessionId, 'visual-topic-reply', 'assistant', '两处都会使用堆叠头像，回复数和时间保持同一字号。', -120_000),
  ] : [];
  if (sessionId === VISUAL_TEAMMATE_SESSION_ID || sessionId.startsWith(`${VISUAL_TEAMMATE_SESSION_ID}:`)) {
    const rows = visualMockMessages('ui-mock-rich-answer');
    const messages = rows.map((row, index) => ({
      ...row, id: `${sessionId}-${row.id}`, clientId: `${sessionId}-${row.clientId}`, sessionId,
      createdAt: new Date(teammateVisualReplyAt(sessionId) - (rows.length - 1 - index) * 1_000).toISOString(),
    }));
    return sessionId === VISUAL_TEAMMATE_SESSION_ID ? [...messages,
      message(sessionId, VISUAL_TEAMMATE_THREAD_ROOT_ID, 'assistant', '我们在话题里确认移动端样式，主聊天继续处理其他事情。', -300_000)] : messages;
  }
  if (sessionId === VISUAL_ORCA_REMOTE_WORKER_SESSION_ID) {
    return [
      message(
        sessionId,
        'remote-worker-lead-msg',
        'user',
        JSON.stringify({
          orcaSource: 'lead',
          content: '请在 Windows Work PC 上运行移动端 Orca 团队编排与跨机跳转的 E2E 回归，并回报检查结果。',
        }),
        -90_000,
      ),
      message(
        sessionId,
        'remote-worker-reply',
        'assistant',
        '已完成 Windows Work PC 侧编译与回归检查：\n- 团队面板、派发任务、编辑身份与置闲操作全部通过\n- 跨机返回 Lead 导航栈回退正常，无白屏或状态漂移\n\n已通过 `send_to_lead` 自动回报给 Mac Studio 的 Lead。',
        -30_000,
        { agentMeta: { assistantPhase: 'final_answer', turnCompleted: true } },
      ),
    ];
  }
  if (sessionId === VISUAL_MOCK_SESSION_ID) {
    return SHARED_REMOTE_CONTROL_FIXTURE.rawMessages.map((message) => ({
      ...message,
      sessionId,
      role: message.role === 'tool_use' ? 'tool_use' : message.role,
    }) as RemoteMessage,
    );
  }
  if (sessionId === "ui-mock-showcase-feedback-zh")
    return [
      message(
        sessionId,
        "attachment-preview-mixed",
        "user",
        {
          text: "附件预览验收：图片、视频、PDF、文本使用同一条消息的集合。",
          images: [
            {
              name: "sample.webp",
              url: "xdt-file://open?path=%2Fattachment-preview%2Fsample.webp",
              mimeType: "image/webp",
            },
          ],
          files: [
            "sample.mp4",
            "sample.pdf",
            "code.json",
            "large.json",
            "cube.gltf",
            "flow.mmd",
          ].map((name) => ({ name, path: `/attachment-preview/${name}` })),
        },
        0,
      ),
    ];
  const running = sessionId.includes('running');
  const catalog = getUiMockRows().messages.filter((row) => row.sessionId === sessionId);
  if (catalog.length > 0) {
    const lastAssistant = catalog.map((row) => row.role).lastIndexOf('assistant');
    return catalog.map((row, index) => {
      const streaming = running && index === lastAssistant;
      return {
        id: row.id,
        clientId: row.clientId,
        sessionId: row.sessionId,
        role: row.role,
        content: streaming ? { text: row.content, isStreaming: true } : row.content,
        toolUseId: row.toolUseId,
        agentMeta: streaming ? { isStreaming: true } : (row.agentMeta ?? null),
        createdAt: new Date(row.createdAt).toISOString(),
      } as RemoteMessage;
    });
  }
  const title = visualMockSession(sessionId).title;
  return [
    message(sessionId, `${sessionId}-user`, 'user', `Open ${title} on iOS.`, -50_000),
    message(sessionId, `${sessionId}-assistant`, 'assistant', `Mock desktop fixture for ${title}.`, -30_000),
  ];
}

function message(
  sessionId: string,
  clientId: string,
  role: RemoteMessage['role'],
  content: unknown,
  offsetMs: number,
  patch: Partial<RemoteMessage> = {},
): RemoteMessage {
  return {
    id: clientId,
    clientId,
    sessionId,
    role,
    content,
    toolUseId: null,
    agentMeta: null,
    createdAt: new Date(NOW + offsetMs).toISOString(),
    ...patch,
  };
}

function visualMockPendingInteractions(sessionId: string): PendingInteraction[] {
  if (sessionId === 'visual-input-handoff') return [{ request: {
    kind: 'input_handoff', requestId: 'visual-input-handoff-request', revision: 1, phase: 'ready',
    purpose: 'Sign in to your mail account so the app can finish syncing your inbox',
    note: 'Use the same account you added on your other devices.',
    requester: 'Set up the Mac mail app',
    source: { app: 'Mail' }, stepNumber: 1, remoteInput: true,
    controls: [
      { id: 'c0', kind: 'text', label: 'Email address', contentType: 'email' },
      { id: 'c1', kind: 'text', label: 'Password', contentType: 'password' },
    ],
  } }];
  if (sessionId === 'visual-issue-confirm') return [{ request: {
    kind: 'issue_confirm', requestId: 'visual-issue-confirm-request', remoteConfirmSupported: true,
    draft: { title: '手机无法完成问题反馈确认', type: 'bug',
      body: '## 问题描述\n在 iPhone 上反馈问题时，确认卡提示只能回电脑处理。\n\n## 预期行为\n可以直接在手机上检查内容、确认并提交反馈。' },
    env: { appVersion: '开发预览', platform: 'darwin', arch: 'arm64', osVersion: 'macOS',
      harness: 'Claude Code', modelId: 'claude-sonnet-5', region: 'global' },
    submissionIdentity: { kind: 'platform', login: 'cindy-bot' },
    githubUserIdentity: { kind: 'github-user', login: 'demo-user' }, suggestedPublicName: '匿名用户',
  } }];
  if (sessionId === codexFormSession) return codexFormAnswers === null ? [{ request: {
    kind: 'ask_user_question', requestId: 'visual-codex-form-request', questions: codexFormQuestions(),
  } }] : [];
  if (sessionId === codexQuestionSession) return codexQuestionAnswers === null ? [{ persistId: 'codex-ask', request: {
    kind: 'ask_user_question', requestId: 'visual-codex-question-request', delivery: 'async', questions: codexQuestions(),
  } }] : [];
  if (sessionId === pluginInstallCardUnverifiedSession) return pluginInstallCardsAnswered.has(sessionId) ? [] : [{ request: {
    kind: 'permission', requestId: `${pluginInstallCardUnverifiedSession}-request`, toolName: 'cindy.plugin.install',
    metadata: { hostOwnedConfirmation: 'plugin_install' },
    description: '安装插件 Demo Legacy Tools 1.4.2\n来自自定义市场「Demo Legacy Market」\n这个插件会获得以下权限：\n- 访问 legacy.example.com',
    input: { ghost_id: 'demo-legacy-tools', version: '1.4.2', operation: 'install', origin: 'custom-market' },
  } }];
  if (sessionId === pluginInstallCardSession) return pluginInstallCardsAnswered.has(sessionId) ? [] : [{ request: {
    kind: 'permission', requestId: 'visual-plugin-install-card-request', toolName: 'cindy.plugin.install',
    metadata: { hostOwnedConfirmation: 'plugin_install' },
    description: '安装插件 Demo Long Repository Tools 1.4.2\n来自自定义市场「Demo Long Repository Market」\n这个插件会获得以下权限：\n- 运行随包 Node 程序\n- 本机 Node 程序可获得已保存凭证',
    input: { ghost_id: 'demo-long-repo-tools', version: '1.4.2', operation: 'install', origin: 'custom-market',
      source: { kind: 'git', ref: 'release/2026-11', sourceId: 'DemoLongMarketSource01',
        repository: 'github.com/demo-organization-with-a-long-name/demo-plugin-marketplace-with-a-very-long-repository-name' } },
  } }];
  if (sessionId === codexUrlSession) return codexUrlCompleted ? [] : [{ request: {
    kind: 'permission', requestId: 'visual-codex-url-request', toolName: 'mcp_url',
    description: '在网页完成操作后返回并确认。', input: { url: 'https://example.com/connect', serverName: 'Example' },
  } }];
  if (sessionId !== 'visual-pending') return [];
  return [
    {
      request: {
        kind: 'permission',
        requestId: 'visual-permission-1',
        toolName: 'Bash',
        input: { command: 'pnpm --filter mobile test:e2e:visual' },
      },
    },
    {
      request: {
        kind: 'ask_user_question',
        requestId: 'visual-ask-1',
        header: '测试计划',
        questions: [{
          question: 'iOS 视觉回归先覆盖哪一类交互?',
          options: [
            { label: 'Pending 队列', description: '覆盖当前和后续待处理请求。' },
            { label: '消息渲染', description: '覆盖会话内容的展示模型。' },
          ],
        }],
      },
    },
  ];
}

function visualMockProjection(sessionId: string): InputProjection {
  const queueExample: QueuedRemoteMessage = {
    clientId: 'visual-queue-1',
    text: 'Review the visual baseline queue item before sending.',
    persistedContent: 'Review the visual baseline queue item before sending.',
    model: 'claude-sonnet-4-6',
    effort: 'medium',
    permissionMode: 'ask',
    workingDir: '/repo/xdt-maker',
    createOpts: {
      agentKind: 'claude-code',
      workingDir: '/repo/xdt-maker',
      model: 'claude-sonnet-4-6',
      effort: 'medium',
      permissionMode: 'ask',
    },
    chatMessage: {
      clientId: 'visual-queue-1',
      role: 'user',
      content: 'Review the visual baseline queue item before sending.',
      createdAt: ISO_NOW,
    },
  };
  const unsentText = '把评审记录整理成三条待办。';
  return {
    sessionId,
    pendingQueue: sessionId === 'visual-queue' ? [queueExample] : [],
    ...(sessionId === retainedInputSession ? { unsentInputs: [{
      generation: 'fixture-generation', receivedAt: Date.parse(ISO_NOW) - 4000,
      item: { ...queueExample, clientId: 'failed-input', text: unsentText, persistedContent: unsentText,
        chatMessage: { ...queueExample.chatMessage, clientId: 'failed-input', content: unsentText } },
    }] } : {}),
    steeringQueueClientIds: [],
    queuePaused: false,
    queueExpanded: sessionId === 'visual-queue',
    queueInteractionLocks: [],
    queueEditLocks: [],
    queueAbortPending: false,
    error: null,
    errorRetryText: null,
    credentialSwitchWait: null,
  };
}

function visualMockCapabilities(): unknown {
  return {
    availableModels: [
      {
        id: 'claude-sonnet-4-6',
        displayName: 'Claude Sonnet 4.6',
        description: 'Default remote Claude model',
        contextWindow: 200000,
        efforts: ['low', 'medium', 'high', 'xhigh'],
        effortDisplayNames: { xhigh: 'Max' },
        defaultEffort: 'medium',
        supportsFastMode: true,
      },
      {
        id: 'gpt-5.5',
        displayName: 'GPT-5.5',
        contextWindow: 200000,
        efforts: ['low', 'medium', 'high'],
        defaultEffort: 'medium',
        supportsFastMode: true,
      },
    ],
    hasFastMode: true,
    planMode: { supported: true },
    effortLevels: [
      { id: 'low', displayName: 'Low' },
      { id: 'medium', displayName: 'Medium' },
      { id: 'high', displayName: 'High' },
      { id: 'xhigh', displayName: 'Extra High' },
    ],
    permissionModes: [
      { id: 'ask', displayName: 'Ask' },
      { id: 'acceptEdits', displayName: 'Accept Edits' },
      { id: 'auto', displayName: 'Auto Approval' },
      { id: 'bypassPermissions', displayName: 'Full Access' },
    ],
    supportsSessionAgentSwitch: true,
    supportsModelWindowSwitchGuard: true,
    supportsSessionAgentSwitchCas: true,
    supportsRemoteModelWindowRebuild: true,
    supportsQueueHeadRetry: true,
    supportsOrcaWorkerPermissionMode: true,
    supportsOrcaWorkerUpdate: true,
    supportsDeferredOrcaUiAssignment: true,
    supportsOrcaWorkerAgentDevice: true,
    supportsOrcaWorkerModelGroup: true,
    supportsSideChatChildId: true,
    supportsOrcaAgentRelocation: true,
    supportsOrcaRemoteWorkerAgentRelocation: true,
    supportsScheduleIntervalNullClear: true,
    supportsSchedulePreRunHook: true,
    supportsScheduleDesktopNotification: true,
    supportsScheduleModelSelection: true,
    supportsScheduleAgentDeviceSelection: true,
    supportsSchedulePrTrigger: true,
    supportsScheduleWebhookTrigger: true,
    supportsSchedulePluginEventTrigger: true,
    supportsScheduleWebhookMaxRuns: true,
    supportsScheduleModelGroup: true,
    supportsRemoteScheduleDirectoryCheck: true,
  };
}

type VisualMockSchedule = (ReturnType<MobileMakerTransport['schedule']['list']> extends Promise<infer T> ? T : never)[number];
type VisualMockScheduleRun = (ReturnType<MobileMakerTransport['schedule']['listRuns']> extends Promise<infer T> ? T : never)[number];

let visualMockSchedulesState: VisualMockSchedule[] | null = null;
let visualMockScheduleRunsState: Map<string, VisualMockScheduleRun[]> | null = null;

function getVisualMockSchedules(): VisualMockSchedule[] {
  if (!visualMockSchedulesState) {
    visualMockSchedulesState = visualMockSchedules();
  }
  return visualMockSchedulesState;
}

function ensureVisualMockRunsMap(): Map<string, VisualMockScheduleRun[]> {
  if (!visualMockScheduleRunsState) {
    visualMockScheduleRunsState = new Map([
      ['visual-schedule-1', visualMockScheduleRuns('visual-schedule-1')],
      [
        'visual-schedule-2',
        [
          {
            id: 'visual-run-daily-1',
            scheduleId: 'visual-schedule-2',
            sessionId: 'ui-mock-showcase-feedback-zh',
            status: 'success',
            firedAt: NOW - 3_600_000,
            finishedAt: NOW - 3_562_000,
            resultText: '已完成 240 条试玩反馈汇总并更新日报',
          },
          {
            id: 'visual-run-daily-2',
            scheduleId: 'visual-schedule-2',
            sessionId: 'ui-mock-showcase-plan-zh',
            status: 'success',
            firedAt: NOW - 90_000_000,
            finishedAt: NOW - 89_955_000,
            readAt: NOW - 80_000_000,
            resultText: '前一日巡检无异常',
          },
        ],
      ],
      ['visual-schedule-3', []],
    ]);
  }
  return visualMockScheduleRunsState;
}

function getVisualMockScheduleRuns(scheduleId: string): VisualMockScheduleRun[] {
  return [...(ensureVisualMockRunsMap().get(scheduleId) ?? [])];
}

function updateVisualMockScheduleStatus(scheduleId: string, status: 'active' | 'paused'): VisualMockSchedule {
  const list = getVisualMockSchedules();
  const target = list.find((item) => item.id === scheduleId) ?? list[0];
  if (target) {
    target.status = status;
    target.updatedAt = Date.now();
  }
  return target;
}

function visualMockSchedules(): ReturnType<MobileMakerTransport['schedule']['list']> extends Promise<infer T> ? T : never {
  return [
    {
      id: 'visual-schedule-1',
      name: 'Visual Baseline Schedule',
      prompt: 'Keep visual fixtures fresh',
      status: 'active',
      recurring: false,
      manual: true,
      agentKind: 'claude-code',
      workspaceKind: 'project',
      workingDir: '/repo/xdt-maker',
      updatedAt: NOW,
      lastFiredAt: NOW - 120000,
      nextFireAt: null,
    },
    {
      id: 'visual-schedule-2',
      name: '每日工作区巡检',
      prompt: '汇总最新试玩反馈、检查未解决的阻塞项并整理成简报',
      status: 'active',
      recurring: true,
      manual: false,
      cronExpr: '0 9 * * *',
      timezone: 'Asia/Shanghai',
      agentKind: 'claude-code',
      workspaceKind: 'project',
      workingDir: '/Users/demo/Projects/orbit-garden-zh',
      updatedAt: NOW - 1800000,
      lastFiredAt: NOW - 3600000,
      nextFireAt: NOW + 7200000,
    },
    {
      id: 'visual-schedule-3',
      name: '周报草稿整理',
      prompt: '按本周提交记录和任务进展生成周报草稿',
      status: 'paused',
      recurring: true,
      manual: false,
      cronExpr: '0 18 * * 1-5',
      timezone: 'Asia/Shanghai',
      agentKind: 'claude-code',
      workspaceKind: 'dialogue',
      persistentSession: true,
      targetSessionId: 'ui-mock-showcase-plan-zh',
      silentWhenIdle: true,
      updatedAt: NOW - 86400000,
      lastFiredAt: NOW - 86400000,
      nextFireAt: null,
    },
  ];
}

function visualMockScheduleRuns(_scheduleId: string): ReturnType<MobileMakerTransport['schedule']['listRuns']> extends Promise<infer T> ? T : never {
  return [
    {
      id: 'visual-run-snapshot-failed',
      scheduleId: 'visual-schedule-1',
      sessionId: 'ui-mock-rich-answer',
      status: 'failed',
      firedAt: NOW - 30000,
      finishedAt: NOW - 14000,
      errorMsg: 'Snapshot operation deadline exceeded',
    },
    {
      id: 'visual-run-quota-failed',
      scheduleId: 'visual-schedule-1',
      sessionId: 'visual-automation-unread',
      status: 'failed',
      firedAt: NOW - 60000,
      finishedAt: NOW - 44000,
      errorMsg: "You've hit your usage limit. Try again later.",
    },
    {
      id: 'visual-run-running',
      scheduleId: 'visual-schedule-1',
      sessionId: 'visual-automation-running',
      status: 'running',
      firedAt: NOW - 90000,
    },
    {
      id: 'visual-run-unread',
      scheduleId: 'visual-schedule-1',
      sessionId: 'visual-automation-unread',
      status: 'success',
      firedAt: NOW - 180000,
      finishedAt: NOW - 170000,
      resultText: 'Visual automation completed',
    },
  ];
}

function visualMockScheduleTemplates(): ReturnType<MobileMakerTransport['schedule']['listTemplates']> extends Promise<infer T> ? T : never {
  return [
    {
      id: 'visual-template',
      name: 'Mobile visual check',
      description: 'Run iOS UI parity checks',
      category: 'quality',
      source: 'builtin',
      prompt: 'Check {{target}}',
      cronExpr: '0 10 * * *',
      timezone: 'Asia/Shanghai',
      recurring: true,
      agentKind: 'claude-code',
      parameters: [{ key: 'target', label: 'Target', type: 'string', required: true, default: 'mobile' }],
    },
  ];
}

const VISUAL_MOCK_FILE_BROWSER_CAPS = {
  ok: true,
  gzip: true,
  showIgnoredDirs: true,
  completeDirectoryListing: true,
  fileRead: true,
  dirExport: true,
  folderAttachment: true,
} as const satisfies FileBrowserCapsResult & {
  showIgnoredDirs: boolean;
  fileRead: boolean;
  dirExport: boolean;
  folderAttachment: boolean;
};

function handleVisualMockFileBrowser(input: unknown): unknown {
  const op = input && typeof input === 'object' && 'op' in input ? String(input.op) : '';
  const shared = sharedUiMockFiles(input);
  if (shared !== undefined) return shared;
  if (op === 'caps') return { ...VISUAL_MOCK_FILE_BROWSER_CAPS };
  if (op === 'fileUrl' && (input as { relPath?: string }).relPath === 'quarterly-report.pdf')
    return { ok: true, url: 'xdt-file://open?path=%2Fattachment-preview%2Fsample.pdf' };
  if (op === 'listDir') return visualMockFileBrowserEntries();
  if (op === 'listAllFiles') {
    return {
      files: ['README.md', 'apps/mobile/app/_layout.tsx', 'packages/maker-shared/src/fixtures.ts'],
      truncated: false,
      elapsedMs: 8,
    } satisfies FileBrowserListAllFilesResult;
  }
  if (op === 'readFile') return visualMockReadFile(input);
  if (op === 'searchCollect') {
    return {
      matches: [
        { relPath: 'README.md', lineNumber: 1, lineText: '# CINDY visual mock fixture' },
        { relPath: 'apps/mobile/app/_layout.tsx', lineNumber: 18, lineText: 'DeviceLinkProvider' },
      ],
      truncated: false,
      totalMatches: 2,
      totalFiles: 3,
    } satisfies FileBrowserSearchCollectResult;
  }
  if (op === 'thumbnail') {
    return {
      ok: true,
      dataBase64: IMAGE_DATA_URL.replace(/^data:image\/png;base64,/, ''),
      mimeType: 'image/webp',
      width: 160,
      height: 90,
      size: 512,
      mtimeMs: NOW,
    } satisfies FileBrowserThumbnailResult;
  }
  return visualMockFileBrowserEntries();
}

function sharedUiMockFiles(input: unknown): unknown {
  if (!input || typeof input !== 'object') return undefined;
  const request = input as Record<string, unknown>;
  const workdir = String(request.workdir ?? '').replace(/\\/g, '/').replace(/\/$/, '');
  const project = UI_MOCK_SHOWCASE_PROJECTS.find(
    (item) => workdir === `/Users/demo/Projects/${item.name}`);
  if (!project) return undefined;
  const relPath = String(request.relPath ?? '').replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/$/, '');
  const paths = Object.keys(project.files).sort();
  if (request.op === 'caps') return { ...VISUAL_MOCK_FILE_BROWSER_CAPS };
  if (request.op === 'listAllFiles') {
    const cap = typeof request.cap === 'number' && request.cap > 0 ? request.cap : paths.length;
    return { files: paths.slice(0, cap), truncated: paths.length > cap, elapsedMs: 0 } satisfies FileBrowserListAllFilesResult;
  }
  if (request.op === 'listDir') {
    const prefix = relPath ? `${relPath}/` : '';
    const entries = new Map<string, { type: 'file' | 'directory'; name: string; relPath: string; size: number; mtimeMs: number;
      }>();
    for (const path of paths) {
      if (!path.startsWith(prefix)) continue;
      const remainder = path.slice(prefix.length);
      const name = remainder.split('/')[0];
      const directory = remainder.includes('/');
      entries.set(name, { type: directory ? 'directory' : 'file', name, relPath: `${prefix}${name}`, size: directory ? 0 : new TextEncoder().encode(project.files[path]).byteLength, mtimeMs: NOW });
    }
    return [...entries.values()].sort((a, b) => Number(b.type === 'directory') - Number(a.type === 'directory') || a.name.localeCompare(b.name));
  }
  if (request.op === 'readFile') {
    if (!Object.hasOwn(project.files, relPath)) return { ok: false, code: 'READ_FAILED', message: 'File not found in the demo project.' } satisfies FileBrowserReadFileResult;
    const content = project.files[relPath];
    return { ok: true, data: { relPath, content, size: new TextEncoder().encode(content).byteLength, mtimeMs: NOW } } satisfies FileBrowserReadFileResult;
  }
  if (request.op === 'searchCollect') {
    const normalize = (value: string) => request.caseSensitive === true ? value : value.toLowerCase();
    const query = normalize(String(request.query ?? ''));
    const found = query ? paths.flatMap((path) => project.files[path].split('\n').flatMap((line, index) =>
      normalize(line).includes(query) ? [{ relPath: path, lineNumber: index + 1, lineText: line }] : [],
    )) : [];
    const cap = typeof request.maxMatches === 'number' && request.maxMatches > 0 ? Math.min(500, request.maxMatches) : 500;
    const matches = found.slice(0, cap);
    return { matches, truncated: found.length > cap, totalMatches: matches.length, totalFiles: new Set(matches.map((item) => item.relPath)).size } satisfies FileBrowserSearchCollectResult;
  }
  if (request.op === 'thumbnail') return { ok: false, code: 'THUMB_UNSUPPORTED' } satisfies FileBrowserThumbnailResult;
  return { ok: false, message: 'Unsupported demo file operation.' };
}

function normalizeVisualPosixPath(raw: string): string {
  const cleaned = raw.trim().replace(/\\/g, '/').replace(/\/+/g, '/');
  if (!cleaned || cleaned === '~') return '/repo/xdt-maker';
  return cleaned.length > 1 ? cleaned.replace(/\/$/, '') : cleaned;
}

const VISUAL_MOCK_DIR_TREE: Record<string, Array<{ kind: 'dir' | 'file'; name: string }>> = {
  '/': [
    { kind: 'dir', name: 'Users' },
    { kind: 'dir', name: 'repo' },
  ],
  '/Users': [{ kind: 'dir', name: 'demo' }],
  '/Users/demo': [{ kind: 'dir', name: 'Projects' }],
  '/Users/demo/Projects': [
    { kind: 'dir', name: 'cindy-demo' },
    { kind: 'dir', name: 'design-system' },
    { kind: 'dir', name: 'orbit-garden-zh' },
    { kind: 'dir', name: 'orbit-garden-en' },
  ],
  '/repo': [{ kind: 'dir', name: 'xdt-maker' }],
  '/repo/xdt-maker': [
    { kind: 'dir', name: '.git' },
    { kind: 'dir', name: 'apps' },
    { kind: 'dir', name: 'packages' },
    { kind: 'file', name: 'README.md' },
    { kind: 'file', name: 'visual-report.md' },
    { kind: 'file', name: 'chart.png' },
    { kind: 'file', name: 'quarterly-report.pdf' },
    { kind: 'file', name: 'demo.mp4' },
  ],
  '/repo/xdt-maker/apps': [
    { kind: 'dir', name: 'desktop' },
    { kind: 'dir', name: 'mobile' },
  ],
  '/repo/xdt-maker/packages': [
    { kind: 'dir', name: 'device-link' },
    { kind: 'dir', name: 'maker-core' },
    { kind: 'dir', name: 'maker-shared' },
  ],
};

const visualCreatedDirs = new Set<string>();

function recordVisualCreatedDir(rawPath: string): string {
  const resolved = normalizeVisualPosixPath(rawPath);
  let cur = resolved;
  while (cur && cur !== '/') {
    visualCreatedDirs.add(cur);
    const slash = cur.lastIndexOf('/');
    cur = slash > 0 ? cur.slice(0, slash) : '';
  }
  return resolved;
}

function visualMockDirectory(requestedPath?: string, showHidden = false): RemoteDirectoryListResult {
  const resolvedPath = normalizeVisualPosixPath(requestedPath ?? '/repo/xdt-maker');
  const slash = resolvedPath.lastIndexOf('/');
  const parent = resolvedPath === '/' ? null : (slash <= 0 ? '/' : resolvedPath.slice(0, slash));
  const rawEntries = [...(VISUAL_MOCK_DIR_TREE[resolvedPath] ?? [])];
  const seen = new Set(rawEntries.map((entry) => entry.name));
  const prefix = resolvedPath === '/' ? '/' : `${resolvedPath}/`;
  for (const dir of visualCreatedDirs) {
    if (!dir.startsWith(prefix)) continue;
    const rest = dir.slice(prefix.length);
    if (!rest || rest.includes('/') || seen.has(rest)) continue;
    seen.add(rest);
    rawEntries.push({ kind: 'dir', name: rest });
  }
  const entries = rawEntries
    .filter((entry) => showHidden || !entry.name.startsWith('.'))
    .map((entry) => ({
      kind: entry.kind,
      name: entry.name,
      path: resolvedPath === '/' ? `/${entry.name}` : `${resolvedPath}/${entry.name}`,
    }));
  return { resolvedPath, parent, entries };
}

function visualMockStatPath(requestedPath?: string): RemotePathStatResult {
  const resolvedPath = normalizeVisualPosixPath(requestedPath ?? '/repo/xdt-maker');
  if (
    Object.hasOwn(VISUAL_MOCK_DIR_TREE, resolvedPath)
    || visualCreatedDirs.has(resolvedPath)
    || visualMockGitRoots.has(resolvedPath)
  ) {
    return { kind: 'dir', resolvedPath };
  }
  const slash = resolvedPath.lastIndexOf('/');
  const parent = slash <= 0 ? '/' : resolvedPath.slice(0, slash);
  const name = resolvedPath.slice(slash + 1);
  const hit = VISUAL_MOCK_DIR_TREE[parent]?.find((entry) => entry.name === name);
  return { kind: hit?.kind ?? 'missing', resolvedPath };
}

function visualMockFileBrowserEntries() {
  return [
    { type: 'directory', name: 'apps', relPath: 'apps', size: 0, mtimeMs: NOW - 1_800_000 },
    { type: 'directory', name: 'packages', relPath: 'packages', size: 0, mtimeMs: NOW - 1_500_000 },
    { type: 'file', name: 'README.md', relPath: 'README.md', size: 4820, mtimeMs: NOW - 900_000 },
    { type: 'file', name: 'visual-report.md', relPath: 'visual-report.md', size: 78, mtimeMs: NOW - 300_000 },
    { type: 'file', name: 'chart.png', relPath: 'chart.png', size: 48_112, mtimeMs: NOW - 240_000 },
    { type: 'file', name: 'quarterly-report.pdf', relPath: 'quarterly-report.pdf', size: 248_000, mtimeMs: NOW - 180_000 },
    { type: 'file', name: 'demo.mp4', relPath: 'demo.mp4', size: 4_820_000, mtimeMs: NOW - 120_000 },
  ];
}

function visualMockReadFile(input: unknown): FileBrowserReadFileResult {
  const relPath = input && typeof input === 'object' && 'relPath' in input
    ? String(input.relPath) : 'visual-report.md';
  const content = relPath === 'README.md' ? markdownPreviewFixture
    : '# Next file\n\nSwipe right to return to the Markdown reading fixture.';
  return {
    ok: true,
    data: {
      relPath,
      content,
      size: content.length,
      mtimeMs: NOW,
    },
  };
}

function visualMockTextPreview(): RemoteTextFilePreviewResult {
  return { success: true, data: '# Visual mock\n\nPreview text from fixture.', size: 42, limitMb: 5 };
}
