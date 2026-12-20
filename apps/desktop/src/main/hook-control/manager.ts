import { createTelegramDownload, type TelegramDispatcherResolver } from './telegramDownloadCore.js';
import { hookInboxTicket, readHookInput, serializeHookInput, reconcileClaimedHookInput, reconcileHookCancellation, recoverUnstartedHookInput } from './inbox.js';
import { cachedHookQueueTarget, fenceHookQueueCancellation, pendingHookQueueCancellations } from './queueCancellation.js';
import type { InboxDeliveryReader, InboxIngressRecord, TaskInboxIngress } from '../localDb/taskInboxIngress.js';
import { createAttachmentUpload, isAttachmentStream } from './attachmentUpload.js';
import { ATTACHMENT_UPLOAD_FEATURE, DISCORD_EXTENDED_UPLOAD_FEATURE, DISCORD_STANDARD_UPLOAD_LIMIT, TELEGRAM_UPLOAD_FEATURE, TELEGRAM_UPLOAD_LIMIT, TELEGRAM_LOCAL_UPLOAD, TELEGRAM_LOCAL_DOWNLOAD, TELEGRAM_DOWNLOAD_CHUNKS, TELEGRAM_LOCAL_LIMIT, IM_OUTBOUND_TOOL_SEND_FILE } from '@cindy/slack-hook-protocol';
import { createIpcError } from '../../shared/ipc-errors.js';
import { registerInboxHookBinding } from './inboxBinding.js';
import {
  FEISHU_GROUP_SETTINGS_SYNC, FEISHU_GROUP_VALIDATE, FEISHU_GROUP_VALIDATION_BATCH_SIZE,
  HOOK_FEATURE_FEISHU_GROUP_SETTINGS, HOOK_FEATURE_FEISHU_GROUP_VALIDATION,
} from '@cindy/slack-hook-protocol';
import { DEFAULT_FEISHU_GROUP_SETTINGS, decideFeishuGroupMessage, feishuGroupDecisionScope, feishuGroupListKey } from '../../shared/feishuGroupSettings.js';
import { registerOfficialBoundTasks, registerScheduledOfficial, FEISHU_CARD_REPLY_FEATURE, createCardReplySender, createOfficialCardRequests, registerOfficialCardRoute } from './taskCards.js';
import { receiveTaskCard, type CardCaller } from '../im/feishu/taskCards.js';
import { HOOK_FEATURE_FEISHU_BOUND_CARD, HOOK_FEATURE_FEISHU_CARDS, makeFeishuCardReceipt } from '@cindy/slack-hook-protocol';

import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { HOOK_STATUS_REACTIONS } from './statusReactions.js';

import {
  HOOK_FEATURE_GROUP_RELAY,
  DEFAULT_TELEGRAM_BEHAVIOR,
  HOOK_FEATURE_IM_OUTBOUND,
  HOOK_FEATURE_IM_OUTBOUND_V2,
  IM_OUTBOUND_TOOL_DELETE_MESSAGE,
  IM_OUTBOUND_TOOL_EDIT_MESSAGE,
  IM_OUTBOUND_TOOL_LIST_TARGETS,
  IM_OUTBOUND_TOOL_PIN_MESSAGE,
  IM_OUTBOUND_TOOL_READ_MESSAGES,
  IM_OUTBOUND_TOOL_SEND_POLL,
  IM_OUTBOUND_TOOL_SET_REACTION,
  HOOK_FEATURE_MESSAGE_OPS,
  HOOK_FEATURE_GROUP_RELAY_RECIPIENT,
  HOOK_FEATURE_LIFECYCLE_ANNOUNCEMENT,
  HOOK_FEATURE_MULTI_TEAM,
  HOOK_FEATURE_SESSION_RESULT,
  HOOK_FEATURE_PROVIDER_BIND,
  HOOK_FEATURE_FEISHU_STORE_MULTI_BIND,
  HOOK_FEATURE_FEISHU_MULTI_APP,
  type FeishuBotAppInfo,
  HOOK_FEATURE_PROVIDER_BEHAVIOR,
  HOOK_FEATURE_PROVIDER_DISCORD,
  HOOK_FEATURE_PROVIDER_FEISHU,
  HOOK_FEATURE_PROVIDER_PREFS,
  HOOK_FEATURE_PROVIDER_TELEGRAM,
  HOOK_FEATURE_PROVIDER_WECOM,
  HOOK_FEATURE_PROVIDER_DINGTALK,
  HOOK_FEATURE_PROVIDER_X,
  HOOK_FEATURE_SESSION_PICKER,
  HOOK_FEATURE_SESSION_NEW,
  HOOK_FEATURE_SLACK_SEND_APPROVAL,
  HOOK_FEATURE_SLACK_TOOLS,
  HOOK_FEATURE_TELEGRAM_CARD_OPS,
  HOOK_FEATURE_TELEGRAM_QUESTION_OPS,
  HOOK_FEATURE_IM_QUESTIONS,
  HOOK_FEATURE_TELEGRAM_COMMANDS,
  HOOK_FEATURE_FEISHU_FINAL_OPS,
  HOOK_FEATURE_FEISHU_PROGRESS_OPS,
  HOOK_FEATURE_TELEGRAM_FINAL_OPS,
  HOOK_FEATURE_TELEGRAM_PROGRESS_OPS,
  HOOK_FEATURE_TURN_DELIVERY,
  HOOK_FEATURE_X_MEDIA_RELAY,
  makeBindRevoke,
  makeBindStart,
  makeHello,
  makeLifecyclePreference,
  makePrefsGet,
  makePrefsSet,
  makeProviderBindCancel,
  makeProviderBindRevoke,
  makeProviderBindSelect,
  PROVIDER_BIND_SELECT_TIMEOUT_MS,
  makeProviderBindStart,
  makeProviderBehaviorGet,
  makeProviderBehaviorSet,
  makeProviderPrefsGet,
  makeProviderPrefsSet,
  makeQueryResponse,
  makeTaskAck,
  makeToolRequest,
  type BindUpdatePayload,
  type GroupMessagePayload,
  type HelloInput,
  type HookMessage,
  type HookProvider,
  type ProviderBindStatusPayload,
  type ProviderBehaviorSetPayload,
  type ProviderBehaviorStatePayload,
  type TelegramEmojiReactions,
  type QuerySessionEntry,
} from '@cindy/slack-hook-protocol';

import {
  HOOK_BIND_REASON_NOT_INSTALLED,
  HOOK_BIND_REASON_ALREADY_BOUND,
  HOOK_BIND_REASON_SUPERSEDED,
  HOOK_CHAT_WORKSPACE_ALIAS,
} from '../../shared/hookControlIpc.js';
import type {
  HookBindingView,
  HookConnectionStatus,
  HookPendingBindView,
  HookPrefsPatch,
  HookPrefsView,
  HookProvider as ClientHookProvider,
  ProviderBindingView,
  ProviderHookView,
  ProviderPrefsView,
  TelegramHookBehaviorPatch,
  TelegramHookBehaviorState,
  TelegramHookGroupActivationMode,
  HookTeamBindingView,
  SlackHookView,
} from '../../shared/hookControlIpc.js';
import {
  DEFAULT_SLACK_LIFECYCLE_ANNOUNCEMENT,
  type ProviderBindingCacheEntry,
  type SlackHookConfigState,
  type SlackHookStore,
} from './store.js';
import type { HookDispatcher } from './dispatcher.js';
import { buildQueryResponse, type AgentModelSource } from './queryResponder.js';
import {
  groupLaneOf,
  recordGroupMessage,
  resetGroupContextCursors,
  resetGroupContextCursorsSafely,
  sweepGroupWindowExpired,
} from './groupWindow.js';
import { parseTelegramConnectUrl } from './telegramDeepLink.js';
import { parseXConnectUrl, xProfileUrlOrNull } from './xDeepLink.js';
import { feishuBotUrlOrNull, parseFeishuConnectUrl } from './feishuDeepLink.js';
import {
  discordAddToServerUrlOrNull,
  discordBotUrlOrNull,
  isDiscordSnowflake,
  parseDiscordConnectUrl,
} from './discordDeepLink.js';
import type { HookIdentityRejection, HookTransport, HookTransportOpts, HookTransportStatus } from './transport.js';
import {
  dingtalkLaneIdentityOf,
  discordLaneIdentityOf,
  feishuLaneIdentityOf,
  providerForExternalKey,
  providerForTaskDispatch,
  wecomLaneIdentityOf,
} from './providerRouting.js';
export { providerForExternalKey, providerForTaskDispatch } from './providerRouting.js';

export const SLACK_HOOK_CONNECTION_ID = 'slack';

export function telegramGroupMessageOwner(
  payload: GroupMessagePayload,
  binding: ProviderBindingView | null,
  recipientCapabilityReady: boolean,
): string | null {
  if (
    payload.provider !== 'telegram' ||
    !recipientCapabilityReady ||
    binding?.state !== 'confirmed' ||
    payload.recipient === undefined ||
    payload.recipient.bindingId !== binding.bindingId ||
    payload.recipient.principalId !== binding.principalId
  ) {
    return null;
  }
  return payload.recipient.principalId;
}

export interface HookControlManagerDeps {
  onSlackBindUpdate?(payload: BindUpdatePayload): void;
  store: SlackHookStore;
  isAvailable?: () => boolean;
  hasRuntimeAdmission?: () => boolean;
  createTransport: (opts: HookTransportOpts) => HookTransport;
  onProviderIdentityRejected?(provider: NeutralHookProvider, failure: HookIdentityRejection): void;
  getTelegramUrl: () => string;
  resolveTelegramDispatcher: TelegramDispatcherResolver;
  getXUrl: () => string;
  getFeishuUrl: () => string;
  explicitFeishuBinding?: boolean;
  getDiscordUrl: () => string;
  explicitDiscordBinding?: boolean;
  getWecomUrl?: () => string;
  explicitWecomBinding?: boolean;
  getDingtalkUrl?: () => string;
  explicitDingtalkBinding?: boolean;
  getAuthToken: () => Promise<string | null>;
  refreshAuthToken: () => Promise<boolean>;
  deviceInfo: () => { deviceId: string; deviceName: string };
  agents: string[];
  notifyStatus: (view: SlackHookView) => void;
  onSlackToolProviderEnabledChanged?: (enabled: boolean) => void;
  notifyPrefs?: (view: HookPrefsView) => void;
  notifyProviderPrefs?: (view: ProviderPrefsView) => void;
  onHookReadyForPrefsMirror?: (provider: ClientHookProvider) => void;
  notifyTelegramBehavior?: (view: TelegramHookBehaviorState) => void;
  prefsTimeoutMs?: number;
  autoBindDeferMs?: number;
  toolTimeoutMs?: number;
  bindPendingTimeoutMs?: number;
  installWaitTimeoutMs?: number;
  dispatcher?: HookDispatcher;
  durableInbox?: () => TaskInboxIngress;
  readInboxDeliveryReceipt?: InboxDeliveryReader;
  cancelQueuedInput?: (sessionId: string, clientId: string, assertCurrent: () => void) => Promise<void>;
  hasQueuedInput?: (sessionId: string, clientId: string) => boolean;
  cancellationSweepDelayMs?: number;
  listAgentModels?: () => AgentModelSource[] | Promise<AgentModelSource[]>;
  listRecentSessions?: () => QuerySessionEntry[] | Promise<QuerySessionEntry[]>;
  syncProjectWorkspaces?: () => Promise<void>;
  getAccountFingerprint?: () => string | null;
  accountInitiallyActive?: boolean;
  openExternalUrl?: (url: string) => void;
  openTelegramUrl?: (url: string) => void | Promise<void>;
  openXUrl?: (url: string) => void | Promise<void>;
  openFeishuUrl?: (url: string) => void | Promise<void>;
  openDiscordUrl?: (url: string) => void | Promise<void>;
  log: { info(msg: string): void; warn(msg: string): void };
}

export interface HookControlManager {
  sync(): void;
  refreshHello(): boolean;
  snapshot(): SlackHookView;
  setLifecycleAnnouncement(enabled: boolean): void;
  bindStart(): boolean;
  armAutoBind(): void;
  bindRevoke(): boolean;
  addBinding(): boolean;
  rebindTeam(teamId: string): boolean;
  revokeTeam(teamId: string, assertCurrent?: () => void, onCommitted?: () => void): boolean | Promise<boolean>;
  setSlackCommunications(teamId: string, enabled: boolean, assertRequest?: () => void): Promise<HookSlackToolResult>;
  cancelPendingBind(): boolean;
  revokeAndDisconnect(): void;
  callSlackTool(
    tool: string,
    args?: Record<string, unknown>,
    teamId?: string | null,
    onDispatched?: () => void,
  ): Promise<HookSlackToolResult>;
  getSlackToolAvailability(): HookSlackToolAvailability;
  callOfficialImTool(
    provider: OfficialImProvider,
    tool: string,
    args?: Record<string, unknown>,
  ): Promise<HookSlackToolResult>;
  syncFeishuGroupSettings?(appId: string): Promise<HookSlackToolResult>;
  validateFeishuGroups?(appId: string, principalId: string, chatIds: string[]): Promise<readonly string[]>;
  getOfficialImAvailability(): Record<OfficialImProvider, OfficialImProviderAvailability>;
  getWorkspacePrefs(): Promise<HookPrefsView>;
  setWorkspacePrefs(
    workspace: string,
    patch: HookPrefsPatch,
    teamId?: string | null,
  ): Promise<HookPrefsView>;
  setProviderEnabled(provider: HookProvider, enabled: boolean): void;
  providerBindingIsCurrent(provider: NeutralHookProvider): boolean;
  providerBindStart(provider: NeutralHookProvider, scopeId?: string): boolean;
  providerBindCancel(provider: NeutralHookProvider): boolean;
  providerBindRevoke(provider: NeutralHookProvider, bindingId?: string): boolean;
  providerBindSelect(provider: NeutralHookProvider, bindingId?: string): Promise<void>;
  openProviderAction(
    provider: NeutralHookProvider,
    action: 'connect' | 'provider' | 'add-to-group',
    scopeId?: string,
  ): Promise<boolean>;
  providerActionUrl(
    provider: NeutralHookProvider,
    action: 'connect' | 'provider' | 'add-to-group',
  ): string | null;
  getProviderWorkspacePrefs(provider: NeutralHookProvider): Promise<ProviderPrefsView>;
  setProviderWorkspacePrefs(
    provider: NeutralHookProvider,
    workspace: string,
    patch: HookPrefsPatch,
  ): Promise<ProviderPrefsView>;
  getTelegramBehavior(bindingId: string): Promise<TelegramHookBehaviorState>;
  setTelegramBehavior(
    bindingId: string,
    patch: TelegramHookBehaviorPatch,
    assertRequest?: () => void,
  ): Promise<TelegramHookBehaviorState>;
  setTelegramGroupActivation(
    bindingId: string,
    chatId: string,
    mode: TelegramHookGroupActivationMode,
    assertRequest?: () => void,
  ): Promise<TelegramHookBehaviorState>;
  activateAccount(): void;
  deactivateAccount(): Promise<void>;
  dispose(): void;
}

export interface HookSlackToolError {
  code: string;
  message: string;
}

export type HookSlackToolResult =
  { ok: true; result: unknown } | { ok: false; error: HookSlackToolError };

export interface HookSlackToolAvailability {
  connected: boolean;
  bound: boolean;
  serverSupportsTools: boolean;
  binding: HookBindingView | null;
  multiTeam: boolean;
  bindings: Array<{ teamId: string; teamName: string | null }>;
}

export type OfficialImProvider = 'telegram' | 'feishu' | 'discord' | 'wecom' | 'dingtalk';

export interface OfficialImProviderAvailability {
  provider: OfficialImProvider;
  enabled: boolean;
  connected: boolean;
  bound: boolean;
  serverSupportsOutbound: boolean;
  serverSupportsOutboundV2: boolean;
  serverSupportsAttachmentUpload?: boolean;
  attachmentMaxBytes?: number;
  bindings: Array<{
    bindingId: string;
    principalId: string;
    principalName: string | null;
    scopeId: string | null;
    scopeName: string | null;
  }>;
}

export class HookNotConnectedError extends Error {
  readonly provider: HookProvider | null;
  constructor(provider: HookProvider | null = null) {
    super(
      provider === 'telegram'
        ? 'telegram provider connection is not connected'
        : provider === 'x'
          ? 'x provider connection is not connected'
          : provider === 'feishu'
            ? 'feishu provider connection is not connected'
            : provider === 'discord'
            ? 'discord provider connection is not connected'
            : provider === 'wecom'
            ? 'wecom provider connection is not connected'
            : provider === 'dingtalk'
            ? 'dingtalk provider connection is not connected'
            : provider === 'slack'
            ? 'slack hook connection is not connected'
            : 'hook connection is not connected',
    );
    this.name = 'HookNotConnectedError';
    this.provider = provider;
  }
}

export function hookNotConnectedIpcMessage(provider: HookProvider | null): string {
  return provider === 'telegram'
    ? 'Telegram provider is not connected'
    : provider === 'x'
      ? 'X provider is not connected'
      : provider === 'feishu'
        ? 'Feishu provider is not connected'
        : provider === 'discord'
        ? 'Discord provider is not connected'
        : provider === 'wecom'
        ? 'WeCom provider is not connected'
        : provider === 'dingtalk'
        ? 'DingTalk provider is not connected'
        : provider === 'slack'
        ? 'slack hook is not connected'
        : 'hook is not connected';
}

export class HookPrefsTimeoutError extends Error {
  constructor() {
    super('hook server did not answer prefs request (server too old or stalled)');
    this.name = 'HookPrefsTimeoutError';
  }
}

const DEFAULT_PREFS_TIMEOUT_MS = 10_000;

const DEFAULT_TOOL_TIMEOUT_MS = 60_000;

const DEFAULT_BIND_PENDING_TIMEOUT_MS = 180_000;

const DEFAULT_INSTALL_WAIT_TIMEOUT_MS = 600_000;

const DEFAULT_PROVIDER_BIND_TIMEOUT_MS = 600_000;
const PROVIDER_BIND_EXPIRY_RETRY_MS = 1_000;

const AUTO_BIND_DEFER_MS = 300;

function toViewStatus(s: HookTransportStatus | null, enabled: boolean): HookConnectionStatus {
  if (!enabled) return 'disabled';
  switch (s) {
    case 'connected':
      return 'connected';
    case 'standby':
      return 'standby';
    case 'error':
      return 'error';
    case 'stopped':
    case 'connecting':
    case null:
    default:
      return 'connecting';
  }
}

type ProviderBindRequest =
  | { kind: 'start'; requestId: string }
  | { kind: 'cancel'; requestId: string; attemptId: string }
  | { kind: 'revoke'; requestId: string; bindingId: string };

export type NeutralHookProvider = Exclude<ClientHookProvider, 'slack'>;

function defaultWorkspaceOf(
  config: Pick<
    SlackHookConfigState,
    | 'telegramDefaultWorkspace'
    | 'xDefaultWorkspace'
    | 'feishuDefaultWorkspace'
    | 'discordDefaultWorkspace'
    | 'wecomDefaultWorkspace'
    | 'dingtalkDefaultWorkspace'
  >,
  provider: HookProvider | undefined,
): string | null {
  if (provider === 'telegram') return config.telegramDefaultWorkspace;
  if (provider === 'x') return config.xDefaultWorkspace;
  if (provider === 'feishu') return config.feishuDefaultWorkspace;
  if (provider === 'discord') return config.discordDefaultWorkspace;
  if (provider === 'wecom') return config.wecomDefaultWorkspace;
  if (provider === 'dingtalk') return config.dingtalkDefaultWorkspace;
  return null;
}

type ProviderOpenAction = 'connect' | 'provider' | 'add-to-group';

interface NeutralProviderConfig {
  provider: NeutralHookProvider;
  label: string;
  getUrl: () => string;
  notConfiguredError: string;
  requiredFeatures: readonly string[];
  helloFeatures: readonly string[];
  isEnabled: () => boolean;
  setEnabled: (enabled: boolean) => void;
  restoreCachedBinding: () => ProviderBindingView | null;
  writeBindingCache: (entry: ProviderBindingCacheEntry | null) => void;
  normalizePendingPayload: (payload: ProviderBindStatusPayload) => ProviderBindStatusPayload;
  normalizeBindingPayload?: (payload: ProviderBindStatusPayload) => ProviderBindStatusPayload;
  actionUrl: (action: ProviderOpenAction, binding: ProviderBindingView) => string | null;
  autoOpenConnectUrl?: boolean;
  openUrl?: (url: string) => void | Promise<void>;
}

interface NeutralProviderLane {
  applications: FeishuBotAppInfo[];
  config: NeutralProviderConfig;
  transport: HookTransport | null;
  status: HookTransportStatus | null;
  lastError: string | null;
  binding: ProviderBindingView | null;
  confirmedBindings: ProviderBindingView[];
  bindingScopeId: string | null;
  revokedBindingIds: Set<string>;
  snapshotChanges: Map<string, ProviderBindingView>;
  autoBindIntent: boolean;
  openRequestId: string | null;
  bindRequest: ProviderBindRequest | null;
  localFeishuAttemptId: string | null;
  awaitingStateSnapshot: boolean;
  bindWatchdog: NodeJS.Timeout | null;
  serverFeatures: string[];
  serverWelcomeReceived: boolean;
  pendingSelection: { requestId: string; bindingId: string; scopeId: string | null;
    resolve: () => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> } | null;
  pendingPrefs: Map<
    string,
    {
      bindingId: string;
      resolve: (v: ProviderPrefsView) => void;
      reject: (e: Error) => void;
      timer: NodeJS.Timeout;
    }
  >;
  pendingBehavior: Map<
    string,
    {
      bindingId: string;
      assertRequest?: () => void;
      resolve: (v: TelegramHookBehaviorState) => void;
      reject: (e: Error) => void;
      timer: NodeJS.Timeout;
    }
  >;
  pendingTools: Map<
    string,
    {
      isWrite: boolean;
      resolve: (r: HookSlackToolResult) => void;
      timer: NodeJS.Timeout;
    }
  >;
}

function connectionUpload(
  provider: 'slack' | OfficialImProvider,
  transport: HookTransport,
  current: () => boolean,
  pending: {
    set(id: string, item: { isWrite: boolean; resolve: (v: HookSlackToolResult) => void; timer: NodeJS.Timeout }): void;
    delete(id: string): boolean;
  },
  maxBytes?: number,
) {
  return createAttachmentUpload((requestId, frame, signal) => new Promise(resolve => {
    if (!current() || !transport.sendBinary?.(frame)) {
      resolve('failed');
      return;
    }
    const abort = () => {
      clearTimeout(timer);
      pending.delete(requestId);
      resolve('failed');
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', abort);
      pending.delete(requestId);
      resolve('retry');
    }, 30_000);
    timer.unref?.();
    pending.set(requestId, { isWrite: false, timer, resolve: response => {
      signal?.removeEventListener('abort', abort);
      if (!response.ok) return resolve('failed');
      const ack = response.result;
      if (ack && typeof ack === 'object' && 'sha256' in ack && typeof ack.sha256 === 'string') {
        return resolve({ sha256: ack.sha256 });
      }
      resolve('ok');
    } });
    if (signal?.aborted) abort();
    else signal?.addEventListener('abort', abort, { once: true });
  }), provider, maxBytes);
}

function uploadFor(
  lane: NeutralProviderLane, transport: HookTransport,
  download?: Pick<HookControlManagerDeps, 'getAuthToken' | 'resolveTelegramDispatcher'>,
) {
  const { provider } = lane.config;
  if (provider === 'x') return;
  const features = lane.serverFeatures;
  if (!transport.sendBinary || !features.includes(provider === 'telegram' ? TELEGRAM_UPLOAD_FEATURE : ATTACHMENT_UPLOAD_FEATURE)) return;
  const current = () => lane.transport === transport && lane.serverFeatures === features
    && lane.status === 'connected' && lane.config.isEnabled();
  const upload = connectionUpload(provider, transport, current, lane.pendingTools,
    provider === 'telegram' && features.includes(TELEGRAM_LOCAL_UPLOAD) ? TELEGRAM_LOCAL_LIMIT :
    provider === 'discord' && !features.includes(DISCORD_EXTENDED_UPLOAD_FEATURE) ? DISCORD_STANDARD_UPLOAD_LIMIT : undefined);
  if (download && provider === 'telegram' && features.includes(TELEGRAM_LOCAL_DOWNLOAD)) {
    upload.download = createTelegramDownload(
      lane.config.getUrl(), download.getAuthToken, current, download.resolveTelegramDispatcher,
      features.includes(TELEGRAM_DOWNLOAD_CHUNKS),
    );
  }
  return upload;
}

export function createHookControlManager(deps: HookControlManagerDeps): HookControlManager {
  const cardReplies = createCardReplySender();
  const cardRequests = createOfficialCardRequests();
  const {
    store,
    isAvailable = () => true,
    hasRuntimeAdmission = () => true,
    createTransport,
    onProviderIdentityRejected,
    getTelegramUrl,
    getXUrl,
    getFeishuUrl,
    explicitFeishuBinding = false,
    getDiscordUrl,
    explicitDiscordBinding = false,
    getWecomUrl = () => '',
    explicitWecomBinding = false,
    getDingtalkUrl = () => '',
    explicitDingtalkBinding = false,
    getAuthToken,
    refreshAuthToken,
    deviceInfo,
    agents,
    notifyStatus,
    onSlackToolProviderEnabledChanged,
    notifyPrefs,
    onHookReadyForPrefsMirror,
    notifyTelegramBehavior,
    prefsTimeoutMs,
    autoBindDeferMs = AUTO_BIND_DEFER_MS,
    toolTimeoutMs,
    bindPendingTimeoutMs,
    installWaitTimeoutMs,
    dispatcher,
    listAgentModels,
    listRecentSessions,
    syncProjectWorkspaces,
    getAccountFingerprint,
    accountInitiallyActive,
    openExternalUrl,
    openTelegramUrl,
    openXUrl,
    openFeishuUrl,
    openDiscordUrl,
    log,
  } = deps;
  const id = SLACK_HOOK_CONNECTION_ID;

  let transport: HookTransport | null = null;
  let status: HookTransportStatus | null = null;
  let lastError: string | null = null;
  let binding: HookBindingView | null = null;
  let multiBindings: HookTeamBindingView[] = store
    .get()
    .bindingsCache.map((e) => ({ ...e, displaced: false }));
  let pendingBind: HookPendingBindView | null = null;
  const pendingSlackUnlinks = new Set<string>();
  const uncertainCommunicationRemovals = new Set<string>();

  const telegramProviderBaseFeatures = [
    HOOK_FEATURE_PROVIDER_BIND,
    HOOK_FEATURE_PROVIDER_PREFS,
    HOOK_FEATURE_SESSION_PICKER,
    HOOK_FEATURE_PROVIDER_TELEGRAM,
  ] as const;

  const telegramConfig: NeutralProviderConfig = {
    provider: 'telegram',
    label: 'Telegram',
    getUrl: getTelegramUrl,
    notConfiguredError: 'Telegram service endpoint is not configured',
    requiredFeatures: telegramProviderBaseFeatures,
    helloFeatures: [
      ...telegramProviderBaseFeatures,
      TELEGRAM_UPLOAD_FEATURE,
      TELEGRAM_LOCAL_UPLOAD,
      TELEGRAM_LOCAL_DOWNLOAD,
      TELEGRAM_DOWNLOAD_CHUNKS,
      HOOK_FEATURE_SESSION_RESULT,
      HOOK_FEATURE_GROUP_RELAY,
      HOOK_FEATURE_GROUP_RELAY_RECIPIENT,
      HOOK_FEATURE_PROVIDER_BEHAVIOR,
      HOOK_FEATURE_MESSAGE_OPS,
      HOOK_FEATURE_TELEGRAM_PROGRESS_OPS,
      HOOK_FEATURE_TELEGRAM_FINAL_OPS,
      HOOK_FEATURE_TELEGRAM_CARD_OPS,
      HOOK_FEATURE_TELEGRAM_QUESTION_OPS,
      HOOK_FEATURE_TELEGRAM_COMMANDS,
      HOOK_FEATURE_SESSION_NEW,
      HOOK_FEATURE_IM_OUTBOUND,
      HOOK_FEATURE_IM_OUTBOUND_V2,
    ],
    isEnabled: () => store.get().telegramEnabled,
    setEnabled: (enabled) => {
      store.setProviderEnabled('telegram', enabled);
    },
    restoreCachedBinding: () => {
      const cached = store.get().telegramBindingCache;
      if (cached === null) return null;
      return {
        provider: 'telegram',
        state: 'confirmed',
        attemptId: null,
        bindingId: cached.bindingId,
        principalId: cached.principalId,
        principalName: cached.principalName,
        scopeId: cached.scopeId,
        scopeName: cached.scopeName,
        connectUrl: null,
        bindCode: null,
        expiresAt: null,
        reason: null,
        remediationUrl: `https://t.me/${cached.scopeName}`,
        actions: ['revoke', 'open_provider', 'add_to_group'],
      };
    },
    writeBindingCache: (entry) => {
      store.setProviderBindingCache('telegram', entry);
    },
    normalizePendingPayload: (payload) => {
      const connectLink = parseTelegramConnectUrl(payload.connectUrl ?? '');
      if (
        payload.scopeName !== null &&
        connectLink.botUsername.toLowerCase() !== payload.scopeName.toLowerCase()
      ) {
        throw new Error('Telegram binding bot does not match the negotiated scope');
      }
      return {
        ...payload,
        scopeName: payload.scopeName ?? connectLink.botUsername,
        connectUrl: connectLink.url,
      };
    },
    actionUrl: (action, bindingView) => {
      if (action === 'connect' && bindingView.actions.includes('open_connect_url')) {
        return bindingView.connectUrl;
      }
      if (bindingView.scopeName) {
        if (action === 'add-to-group' && bindingView.actions.includes('add_to_group')) {
          return `https://t.me/${bindingView.scopeName}?startgroup=true`;
        }
        if (action === 'provider' && bindingView.actions.includes('open_provider')) {
          return `https://t.me/${bindingView.scopeName}`;
        }
      }
      return null;
    },
    openUrl: openTelegramUrl,
  };

  const xConfig: NeutralProviderConfig = {
    provider: 'x',
    label: 'X',
    getUrl: getXUrl,
    notConfiguredError: 'X service endpoint is not configured',
    requiredFeatures: [
      HOOK_FEATURE_PROVIDER_BIND,
      HOOK_FEATURE_PROVIDER_PREFS,
      HOOK_FEATURE_SESSION_PICKER,
      HOOK_FEATURE_PROVIDER_X,
    ],
    helloFeatures: [
      HOOK_FEATURE_PROVIDER_BIND,
      HOOK_FEATURE_PROVIDER_PREFS,
      HOOK_FEATURE_SESSION_PICKER,
      HOOK_FEATURE_TURN_DELIVERY,
    ],
    isEnabled: () => store.get().xEnabled,
    setEnabled: (enabled) => {
      store.setProviderEnabled('x', enabled);
    },
    restoreCachedBinding: () => {
      const cached = store.get().xBindingCache;
      if (cached === null) return null;
      return {
        provider: 'x',
        state: 'confirmed',
        attemptId: null,
        bindingId: cached.bindingId,
        principalId: cached.principalId,
        principalName: cached.principalName,
        scopeId: cached.scopeId,
        scopeName: cached.scopeName,
        connectUrl: null,
        bindCode: null,
        expiresAt: null,
        reason: null,
        remediationUrl: xProfileUrlOrNull(cached.scopeName),
        actions: ['revoke', 'open_provider'],
      };
    },
    writeBindingCache: (entry) => {
      store.setProviderBindingCache('x', entry);
    },
    normalizePendingPayload: (payload) => {
      const connectLink = parseXConnectUrl(payload.connectUrl ?? '');
      return { ...payload, connectUrl: connectLink.url };
    },
    actionUrl: (action, bindingView) => {
      if (action === 'connect' && bindingView.actions.includes('open_connect_url')) {
        return bindingView.connectUrl;
      }
      if (action === 'provider' && bindingView.actions.includes('open_provider')) {
        return xProfileUrlOrNull(bindingView.scopeName);
      }
      return null;
    },
    ...(openXUrl !== undefined ? { openUrl: openXUrl } : {}),
  };

  const feishuProviderFeatures = [
    HOOK_FEATURE_PROVIDER_BIND,
    HOOK_FEATURE_PROVIDER_PREFS,
    HOOK_FEATURE_PROVIDER_FEISHU,
  ] as const;

  const feishuConfig: NeutralProviderConfig = {
    provider: 'feishu',
    label: 'Feishu',
    getUrl: getFeishuUrl,
    notConfiguredError: 'Feishu service endpoint is not configured',
    requiredFeatures: feishuProviderFeatures,
    helloFeatures: [
      ...feishuProviderFeatures,
      ATTACHMENT_UPLOAD_FEATURE,
      HOOK_FEATURE_FEISHU_STORE_MULTI_BIND,
      HOOK_FEATURE_FEISHU_MULTI_APP,
      HOOK_FEATURE_FEISHU_GROUP_SETTINGS,
      HOOK_FEATURE_FEISHU_GROUP_VALIDATION,
      HOOK_FEATURE_MESSAGE_OPS,
      HOOK_FEATURE_FEISHU_PROGRESS_OPS,
      HOOK_FEATURE_FEISHU_FINAL_OPS,
      HOOK_FEATURE_FEISHU_CARDS,
      FEISHU_CARD_REPLY_FEATURE,
      HOOK_FEATURE_FEISHU_BOUND_CARD,
      HOOK_FEATURE_IM_QUESTIONS,
      HOOK_FEATURE_IM_OUTBOUND,
      HOOK_FEATURE_IM_OUTBOUND_V2,
    ],

    isEnabled: () => store.get().feishuEnabled,
    setEnabled: (enabled) => {
      store.setProviderEnabled('feishu', enabled);
    },
    restoreCachedBinding: () => {
      const cached = store.get().feishuBindingCache;
      if (cached === null) return null;
      return {
        provider: 'feishu',
        state: 'confirmed',
        attemptId: null,
        bindingId: cached.bindingId,
        principalId: cached.principalId,
        principalName: cached.principalName,
        scopeId: cached.scopeId,
        scopeName: cached.scopeName,
        connectUrl: null,
        bindCode: null,
        expiresAt: null,
        reason: null,
        remediationUrl: null,
        actions: ['revoke'],
      };
    },
    writeBindingCache: (entry) => {
      store.setProviderBindingCache('feishu', entry);
    },
    normalizePendingPayload: (payload) => {
      const connectLink = parseFeishuConnectUrl(payload.connectUrl ?? '');
      if (connectLink.appId !== payload.scopeId) throw new Error('Feishu binding app does not match the negotiated scope');
      return { ...payload, connectUrl: connectLink.url };
    },
    normalizeBindingPayload: (payload) => {
      const remediationUrl = feishuBotUrlOrNull(payload.remediationUrl, payload.scopeId);
      return {
        ...payload,
        remediationUrl,
        actions: remediationUrl === null ? payload.actions.filter((action) => action !== 'open_provider') : payload.actions,
      };
    },
    actionUrl: (action, bindingView) => {
      if (action === 'connect' && bindingView.actions.includes('open_connect_url')) {
        return bindingView.connectUrl;
      }
      if (action === 'provider' && bindingView.actions.includes('open_provider')) {
        return feishuBotUrlOrNull(bindingView.remediationUrl, bindingView.scopeId);
      }
      return null;
    },
    ...(openFeishuUrl !== undefined ? { openUrl: openFeishuUrl } : {}),
  };

  const discordProviderFeatures = [
    HOOK_FEATURE_PROVIDER_BIND,
    HOOK_FEATURE_PROVIDER_PREFS,
    HOOK_FEATURE_PROVIDER_DISCORD,
  ] as const;

  function discordLinkActions(scopeId: string | null, actions: readonly string[]): string[] {
    return isDiscordSnowflake(scopeId)
      ? [...actions]
      : actions.filter((action) => action !== 'open_provider' && action !== 'add_to_group');
  }

  const discordConfig: NeutralProviderConfig = {
    provider: 'discord',
    label: 'Discord',
    getUrl: getDiscordUrl,
    notConfiguredError: 'Discord service endpoint is not configured',
    requiredFeatures: discordProviderFeatures,
    helloFeatures: [...discordProviderFeatures, ATTACHMENT_UPLOAD_FEATURE, DISCORD_EXTENDED_UPLOAD_FEATURE, HOOK_FEATURE_IM_OUTBOUND, HOOK_FEATURE_IM_OUTBOUND_V2],
    isEnabled: () => store.get().discordEnabled,
    setEnabled: (enabled) => {
      store.setProviderEnabled('discord', enabled);
    },
    restoreCachedBinding: () => {
      const cached = store.get().discordBindingCache;
      if (cached === null) return null;
      return {
        provider: 'discord',
        state: 'confirmed',
        attemptId: null,
        bindingId: cached.bindingId,
        principalId: cached.principalId,
        principalName: cached.principalName,
        scopeId: cached.scopeId,
        scopeName: cached.scopeName,
        connectUrl: null,
        bindCode: null,
        expiresAt: null,
        reason: null,
        remediationUrl: null,
        actions: discordLinkActions(cached.scopeId, ['revoke', 'open_provider', 'add_to_group']),
      };
    },
    writeBindingCache: (entry) => {
      store.setProviderBindingCache('discord', entry);
    },
    normalizePendingPayload: (payload) => {
      const connectLink = parseDiscordConnectUrl(payload.connectUrl ?? '');
      if (connectLink.applicationId !== payload.scopeId) {
        throw new Error('Discord binding app does not match the negotiated scope');
      }
      return { ...payload, connectUrl: connectLink.url };
    },
    normalizeBindingPayload: (payload) => ({
      ...payload,
      remediationUrl: null,
      actions: discordLinkActions(payload.scopeId, payload.actions),
    }),
    actionUrl: (action, bindingView) => {
      if (action === 'connect' && bindingView.actions.includes('open_connect_url')) {
        return bindingView.connectUrl;
      }
      if (action === 'provider' && bindingView.actions.includes('open_provider')) {
        return discordBotUrlOrNull(bindingView.scopeId);
      }
      if (action === 'add-to-group' && bindingView.actions.includes('add_to_group')) {
        return discordAddToServerUrlOrNull(bindingView.scopeId);
      }
      return null;
    },
    autoOpenConnectUrl: false,
    ...(openDiscordUrl !== undefined ? { openUrl: openDiscordUrl } : {}),
  };

  const wecomProviderFeatures = [
    HOOK_FEATURE_PROVIDER_BIND,
    HOOK_FEATURE_PROVIDER_PREFS,
    HOOK_FEATURE_PROVIDER_WECOM,
  ] as const;

  const bindCodeOnlyLinkActions = new Set(['open_connect_url', 'copy_connect_url', 'open_provider', 'add_to_group']);

  function withoutBindCodeOnlyLinks(payload: ProviderBindStatusPayload): ProviderBindStatusPayload {
    return {
      ...payload,
      connectUrl: null,
      remediationUrl: null,
      actions: payload.actions.filter((action) => !bindCodeOnlyLinkActions.has(action)),
    };
  }

  const wecomConfig: NeutralProviderConfig = {
    provider: 'wecom',
    label: 'WeCom',
    getUrl: getWecomUrl,
    notConfiguredError: 'WeCom service endpoint is not configured',
    requiredFeatures: wecomProviderFeatures,
    helloFeatures: [...wecomProviderFeatures, ATTACHMENT_UPLOAD_FEATURE],
    isEnabled: () => store.get().wecomEnabled,
    setEnabled: (enabled) => {
      store.setProviderEnabled('wecom', enabled);
    },
    restoreCachedBinding: () => {
      const cached = store.get().wecomBindingCache;
      if (cached === null) return null;
      return {
        provider: 'wecom',
        state: 'confirmed',
        attemptId: null,
        bindingId: cached.bindingId,
        principalId: cached.principalId,
        principalName: cached.principalName,
        scopeId: cached.scopeId,
        scopeName: cached.scopeName,
        connectUrl: null,
        bindCode: null,
        expiresAt: null,
        reason: null,
        remediationUrl: null,
        actions: ['revoke'],
      };
    },
    writeBindingCache: (entry) => {
      store.setProviderBindingCache('wecom', entry);
    },
    normalizePendingPayload: (payload) => {
      if (payload.bindCode === null || payload.bindCode === undefined) {
        throw new Error('WeCom binding attempt carries no bind code');
      }
      return withoutBindCodeOnlyLinks(payload);
    },
    normalizeBindingPayload: withoutBindCodeOnlyLinks,
    actionUrl: () => null,
    autoOpenConnectUrl: false,
  };

  const dingtalkProviderFeatures = [
    HOOK_FEATURE_PROVIDER_BIND,
    HOOK_FEATURE_PROVIDER_PREFS,
    HOOK_FEATURE_PROVIDER_DINGTALK,
  ] as const;

  const dingtalkConfig: NeutralProviderConfig = {
    provider: 'dingtalk',
    label: 'DingTalk',
    getUrl: getDingtalkUrl,
    notConfiguredError: 'DingTalk service endpoint is not configured',
    requiredFeatures: dingtalkProviderFeatures,
    helloFeatures: [...dingtalkProviderFeatures, ATTACHMENT_UPLOAD_FEATURE],
    isEnabled: () => store.get().dingtalkEnabled,
    setEnabled: (enabled) => {
      store.setProviderEnabled('dingtalk', enabled);
    },
    restoreCachedBinding: () => {
      const cached = store.get().dingtalkBindingCache;
      if (cached === null) return null;
      return {
        provider: 'dingtalk',
        state: 'confirmed',
        attemptId: null,
        bindingId: cached.bindingId,
        principalId: cached.principalId,
        principalName: cached.principalName,
        scopeId: cached.scopeId,
        scopeName: cached.scopeName,
        connectUrl: null,
        bindCode: null,
        expiresAt: null,
        reason: null,
        remediationUrl: null,
        actions: ['revoke'],
      };
    },
    writeBindingCache: (entry) => {
      store.setProviderBindingCache('dingtalk', entry);
    },
    normalizePendingPayload: (payload) => {
      if (payload.bindCode === null || payload.bindCode === undefined) {
        throw new Error('DingTalk binding attempt carries no bind code');
      }
      return withoutBindCodeOnlyLinks(payload);
    },
    normalizeBindingPayload: withoutBindCodeOnlyLinks,
    actionUrl: () => null,
    autoOpenConnectUrl: false,
  };

  function createNeutralLane(config: NeutralProviderConfig): NeutralProviderLane {
    return {
      config,
      transport: null,
      status: null,
      lastError: null,
      binding: config.restoreCachedBinding(),
      confirmedBindings: [],
      applications: [],
      bindingScopeId: null,
      revokedBindingIds: new Set(),
      snapshotChanges: new Map(),
      autoBindIntent: false,
      openRequestId: null,
      bindRequest: null,
      localFeishuAttemptId: null,
      awaitingStateSnapshot: false,
      bindWatchdog: null,
      serverFeatures: [],
      serverWelcomeReceived: false,
      pendingPrefs: new Map(),
      pendingSelection: null,
      pendingBehavior: new Map(),
      pendingTools: new Map(),
    };
  }

  const telegramLane = createNeutralLane(telegramConfig);
  const xLane = createNeutralLane(xConfig);
  const feishuLane = createNeutralLane(feishuConfig);
  const discordLane = createNeutralLane(discordConfig);
  const wecomLane = createNeutralLane(wecomConfig);
  const dingtalkLane = createNeutralLane(dingtalkConfig);
  restoreFeishuBindings();
  const lanes: readonly NeutralProviderLane[] = [telegramLane, xLane, feishuLane, discordLane, wecomLane, dingtalkLane];
  const laneByProvider = new Map<NeutralHookProvider, NeutralProviderLane>(
    lanes.map((lane) => [lane.config.provider, lane]),
  );
  function neutralLaneFor(provider: HookProvider): NeutralProviderLane | null {
    return lanes.find((lane) => lane.config.provider === provider) ?? null;
  }
  let autoBindDefer: NodeJS.Timeout | null = null;
  let openAuthorizeOnNextPending = false;
  let autoBindIntent = false;
  let bindWatchdog: NodeJS.Timeout | null = null;
  let installWatchdog: NodeJS.Timeout | null = null;
  const pendingPrefs = new Map<
    string,
    { resolve: (v: HookPrefsView) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }
  >();
  const pendingTools = new Map<
    string,
    { resolve: (v: HookSlackToolResult) => void; timer: NodeJS.Timeout }
  >();
  let serverFeatures: string[] = [];
  let serverWelcomeReceived = false;
  let slackInboxBindingConfirmed = false;
  let slackToolProviderEnabled = false;
  let disposed = false;
  let accountActive = accountInitiallyActive ?? true;
  let accountGeneration = 0;
  const pendingAccountOps = new Set<Promise<void>>();
  let accountDeactivation: Promise<void> | null = null;

  function trackAccountOp(operation: Promise<void>): void {
    const settled = operation.catch((err: unknown) => {
      log.warn(
        `account-bound hook operation failed (${err instanceof Error ? err.name : 'unknown'})`,
      );
    });
    pendingAccountOps.add(settled);
    void settled.finally(() => pendingAccountOps.delete(settled));
  }

  function serverMultiTeam(): boolean {
    return serverFeatures.includes(HOOK_FEATURE_MULTI_TEAM);
  }

  function laneCapabilityReady(lane: NeutralProviderLane): boolean {
    return lane.config.requiredFeatures.every((f) => lane.serverFeatures.includes(f));
  }

  function usesBindCodeOnlyBinding(provider: NeutralHookProvider): boolean {
    return (provider === 'discord' && explicitDiscordBinding) || (provider === 'wecom' && explicitWecomBinding) ||
      (provider === 'dingtalk' && explicitDingtalkBinding);
  }

  function usesExplicitBinding(provider: NeutralHookProvider): boolean {
    return (provider === 'feishu' && explicitFeishuBinding) || usesBindCodeOnlyBinding(provider);
  }

  function laneNegotiated(lane: NeutralProviderLane, feature: string): boolean {
    return lane.config.helloFeatures.includes(feature) && lane.serverFeatures.includes(feature);
  }

  function lifecycleAnnouncementEnabled(): boolean {
    return store.get().lifecycleAnnouncementOverride ?? DEFAULT_SLACK_LIFECYCLE_ANNOUNCEMENT;
  }

  function dispatchId(provider: HookProvider): string {
    const account = getAccountFingerprint?.() ?? 'no-account';
    return `${id}:${account}:${provider}`;
  }

  let unregisterInboxBinding: (() => void) | undefined;
  const registerBoundTasks = () => {
    registerOfficialBoundTasks(id =>
      accountActive && !disposed && !!dispatcher?.hasBoundFeishuTask?.(dispatchId('feishu'), id));
    unregisterInboxBinding = registerInboxHookBinding((sessionId, location) => {
      if (!accountActive || disposed || !dispatcher?.hasBoundFeishuTask) return false;
      if (dispatcher.hasBoundFeishuTask(dispatchId('slack'), sessionId, location)) return true;
      return lanes.some(lane =>
        dispatcher.hasBoundFeishuTask?.(dispatchId(lane.config.provider), sessionId, location));
    });
  };
  if (accountActive) registerBoundTasks();

  function activateCurrentAccount(): void {
    if (accountActive || disposed) return;
    accountActive = true;
    resetTelegramEmojiReactions();
    trackAccountOp(sweepGroupWindowExpired());
    dispatcher?.activateAccount();
    resumeQueueCancellations();
    registerBoundTasks();
    multiBindings = store.get().bindingsCache.map((entry) => ({ ...entry, displaced: false }));
    for (const lane of lanes) {
      lane.binding = lane.config.restoreCachedBinding();
      lane.confirmedBindings = [];
      lane.applications = [];
      lane.bindingScopeId = null;
      lane.revokedBindingIds.clear();
      lane.snapshotChanges.clear();
    }
    restoreFeishuBindings();
    startEnabledProviders();
    notifyStatus(toView());
  }

  function multiTeamKnown(): boolean {
    return serverMultiTeam() || multiBindings.length > 0;
  }

  function activeBindings(): HookTeamBindingView[] {
    return multiBindings.filter((b) => !b.displaced);
  }

  function hasRetainedSlackConnection(): boolean {
    const communicationsSupported = serverFeatures.includes('slack-communications');
    return multiBindings.some((row) =>
      !row.displaced || (communicationsSupported && row.communicationsEnabled !== undefined),
    );
  }

  function stopSlackIfUnlinked(): void {
    if (
      hasRetainedSlackConnection() || autoBindIntent || pendingSlackUnlinks.size > 0 ||
      pendingBind?.state === 'pending' ||
      (pendingBind?.state === 'failed' && pendingBind.reason === HOOK_BIND_REASON_NOT_INSTALLED)
    ) return;
    store.setEnabled(false);
    openAuthorizeOnNextPending = false;
    notifySlackToolProviderEnabledIfChanged();
    stopSlack();
  }

  function communicationBindings(): HookTeamBindingView[] {
    return serverFeatures.includes('slack-communications')
      ? multiBindings.filter((b) => b.communicationsEnabled === true)
      : activeBindings();
  }

  function slackBoundForPrefsMirror(): boolean {
    return multiTeamKnown() ? activeBindings().length > 0 : binding?.state === 'confirmed';
  }

  function maybeMirrorSlackPrefs(): void {
    if (slackBoundForPrefsMirror()) onHookReadyForPrefsMirror?.('slack');
  }

  function notifySlackToolProviderEnabledIfChanged(): void {
    const bound = multiTeamKnown()
      ? communicationBindings().length > 0 && store.get().enabled
      : binding?.state === 'confirmed';
    const next = bound && serverFeatures.includes(HOOK_FEATURE_SLACK_TOOLS);
    if (next === slackToolProviderEnabled) return;
    slackToolProviderEnabled = next;
    onSlackToolProviderEnabledChanged?.(next);
  }

  function drainPendingPrefs(): void {
    for (const [, pending] of pendingPrefs) {
      clearTimeout(pending.timer);
      pending.reject(new HookNotConnectedError('slack'));
    }
    pendingPrefs.clear();
  }

  function rejectPendingSelection(lane: NeutralProviderLane, error: Error): void {
    const pending = lane.pendingSelection;
    if (pending === null) return;
    lane.pendingSelection = null;
    clearTimeout(pending.timer);
    pending.reject(error);
  }

  function drainLanePendingTools(lane: NeutralProviderLane): void {
    for (const [, pending] of lane.pendingTools) {
      clearTimeout(pending.timer);
      pending.resolve({
        ok: false,
        error: pending.isWrite
          ? {
              code: 'DELIVERY_UNKNOWN',
              message: `${lane.config.label} 连接在发送过程中断开，请先核对聊天记录后再决定是否重试`,
            }
          : {
              code: 'HOOK_NOT_CONNECTED',
              message: `${lane.config.label} 连接已断开，请稍后重试`,
            },
      });
    }
    lane.pendingTools.clear();
  }

  function drainLanePendingRequests(lane: NeutralProviderLane): void {
    rejectPendingSelection(lane, new HookNotConnectedError(lane.config.provider));
    for (const [, pending] of lane.pendingPrefs) {
      clearTimeout(pending.timer);
      pending.reject(new HookNotConnectedError(lane.config.provider));
    }
    lane.pendingPrefs.clear();
    drainLanePendingTools(lane);
  }

  function drainLanePendingBehavior(lane: NeutralProviderLane): void {
    for (const [, pending] of lane.pendingBehavior) {
      clearTimeout(pending.timer);
      pending.reject(new HookNotConnectedError(lane.config.provider));
    }
    lane.pendingBehavior.clear();
  }

  function drainPendingTools(): void {
    for (const [, pending] of pendingTools) {
      clearTimeout(pending.timer);
      pending.resolve({
        ok: false,
        error: { code: 'HOOK_NOT_CONNECTED', message: 'Slack 连接已断开, 请稍后重试' },
      });
    }
    pendingTools.clear();
  }

  function sendPrefsRequest(build: (requestId: string) => HookMessage): Promise<HookPrefsView> {
    const t = transport;
    if (t === null || status !== 'connected') {
      return Promise.reject(new HookNotConnectedError('slack'));
    }
    const requestId = randomUUID();
    const frame = build(requestId);
    return new Promise<HookPrefsView>((resolve, reject) => {
      if (!t.send(frame)) {
        reject(new HookNotConnectedError('slack'));
        return;
      }
      const timer = setTimeout(() => {
        pendingPrefs.delete(requestId);
        reject(new HookPrefsTimeoutError());
      }, prefsTimeoutMs ?? DEFAULT_PREFS_TIMEOUT_MS);
      timer.unref?.();
      pendingPrefs.set(requestId, { resolve, reject, timer });
    });
  }

  function sendLanePrefsRequest(
    lane: NeutralProviderLane,
    build: (requestId: string, bindingId: string) => HookMessage,
  ): Promise<ProviderPrefsView> {
    const t = lane.transport;
    const bindingId = confirmedLaneBindings(lane)[0]?.bindingId ?? null;
    if (
      t === null ||
      lane.status !== 'connected' ||
      !laneCapabilityReady(lane) ||
      !lane.config.isEnabled() ||
      bindingId === null
    ) {
      return Promise.reject(new HookNotConnectedError(lane.config.provider));
    }
    const requestId = randomUUID();
    return new Promise<ProviderPrefsView>((resolve, reject) => {
      if (!t.send(build(requestId, bindingId))) {
        reject(new HookNotConnectedError(lane.config.provider));
        return;
      }
      const timer = setTimeout(() => {
        lane.pendingPrefs.delete(requestId);
        reject(new HookPrefsTimeoutError());
      }, prefsTimeoutMs ?? DEFAULT_PREFS_TIMEOUT_MS);
      timer.unref?.();
      lane.pendingPrefs.set(requestId, { bindingId, resolve, reject, timer });
    });
  }

  function sendTelegramBehaviorRequest(
    expectedBindingId: string,
    build: (requestId: string, bindingId: string) => HookMessage,
    assertRequest?: () => void,
  ): Promise<TelegramHookBehaviorState> {
    const lane = telegramLane;
    const transport = lane.transport;
    const bindingId = lane.binding?.state === 'confirmed' ? lane.binding.bindingId : null;
    if (
      transport === null ||
      lane.status !== 'connected' ||
      !laneCapabilityReady(lane) ||
      !lane.serverFeatures.includes(HOOK_FEATURE_PROVIDER_BEHAVIOR) ||
      !lane.config.isEnabled() ||
      bindingId === null ||
      bindingId !== expectedBindingId
    ) {
      return Promise.reject(new HookNotConnectedError('telegram'));
    }
    const requestId = randomUUID();
    return new Promise<TelegramHookBehaviorState>((resolve, reject) => {
      if (!transport.send(build(requestId, bindingId))) {
        reject(new HookNotConnectedError('telegram'));
        return;
      }
      const timer = setTimeout(() => {
        lane.pendingBehavior.delete(requestId);
        reject(new HookPrefsTimeoutError());
      }, prefsTimeoutMs ?? DEFAULT_PREFS_TIMEOUT_MS);
      timer.unref?.();
      lane.pendingBehavior.set(requestId, { bindingId, resolve, reject, timer, assertRequest });
    });
  }

  let telegramEmojiReactions: TelegramEmojiReactions | null = null;
  let telegramEmojiReactionsBindingId: string | null = null;

  function adoptTelegramEmojiReactions(
    next: TelegramEmojiReactions | null,
    bindingId: string | null = null,
  ): void {
    telegramEmojiReactions = next;
    telegramEmojiReactionsBindingId = next === null ? null : bindingId;
    dispatcher?.setEmojiReactionsMode(next);
  }

  function resetTelegramEmojiReactions(): void {
    adoptTelegramEmojiReactions(null);
  }

  function primeTelegramEmojiReactions(bindingIdOverride?: string | null): void {
    const bindingId =
      bindingIdOverride ??
      (telegramLane.binding?.state === 'confirmed' ? telegramLane.binding.bindingId : null);
    if (bindingId === null) return;
    if (!telegramLane.serverFeatures.includes(HOOK_FEATURE_PROVIDER_BEHAVIOR)) {
      adoptTelegramEmojiReactions(DEFAULT_TELEGRAM_BEHAVIOR.emojiReactions, bindingId);
      return;
    }
    void sendTelegramBehaviorRequest(bindingId, (requestId, currentBindingId) =>
      makeProviderBehaviorGet({
        requestId,
        provider: 'telegram',
        bindingId: currentBindingId,
      }),
    )
      .then((view) => adoptTelegramEmojiReactions(view.emojiReactions, view.bindingId))
      .catch(() => {
      });
  }

  function telegramBehaviorView(payload: ProviderBehaviorStatePayload): TelegramHookBehaviorState {
    return {
      bindingId: payload.bindingId,
      bound: payload.bound,
      emojiReactions: payload.emojiReactions,
      replyQuoteDm: payload.replyQuoteDm,
      replyQuoteGroup: payload.replyQuoteGroup,
      groupActivation: { ...payload.groupActivation },
    };
  }

  function legacyBindingView(): HookBindingView | null {
    if (pendingBind !== null) {
      return {
        state: pendingBind.state,
        slackUserId: null,
        slackUserName: null,
        message: pendingBind.message,
        authorizeUrl: pendingBind.authorizeUrl,
        reason: pendingBind.reason,
        installUrl: pendingBind.installUrl,
        teamName: null,
      };
    }
    const first = activeBindings()[0];
    if (first !== undefined) {
      return {
        state: 'confirmed',
        slackUserId: first.slackUserId,
        slackUserName: first.slackUserName,
        message: null,
        authorizeUrl: null,
        reason: null,
        installUrl: null,
        teamName: first.teamName,
      };
    }
    return {
      state: 'none',
      slackUserId: null,
      slackUserName: null,
      message: null,
      authorizeUrl: null,
      reason: null,
      installUrl: null,
      teamName: null,
    };
  }

  function multiAppReady(lane: NeutralProviderLane): boolean {
    return lane.config.provider === 'feishu' && laneCapabilityReady(lane) && lane.serverFeatures.includes(HOOK_FEATURE_FEISHU_MULTI_APP);
  }

  function storeMultiBindReady(lane: NeutralProviderLane): boolean {
    return lane.config.provider === 'feishu' && laneCapabilityReady(lane)
      && (multiAppReady(lane) || lane.serverFeatures.includes(HOOK_FEATURE_FEISHU_STORE_MULTI_BIND));
  }

  function confirmedLaneBindings(lane: NeutralProviderLane): ProviderBindingView[] {
    return storeMultiBindReady(lane) ? lane.confirmedBindings : lane.binding?.state === 'confirmed' ? [lane.binding] : [];
  }

  function restoreFeishuBindings(): void {
    const base = feishuConfig.restoreCachedBinding();
    const saved = store.get();
    const rows = saved.feishuBindingsCache ?? (saved.feishuBindingCache ? [saved.feishuBindingCache] : []);
    feishuLane.confirmedBindings = base === null ? [] : rows.map((row) => ({ ...base, ...row, state: 'confirmed' as const }));
  }

  function persistFeishuBindings(lane: NeutralProviderLane): void {
    try {
      store.setFeishuBindingsCache(lane.confirmedBindings.flatMap((row) =>
        row.bindingId && row.principalId && row.scopeId ? [{
          bindingId: row.bindingId, principalId: row.principalId, principalName: row.principalName,
          scopeId: row.scopeId, scopeName: row.scopeName, tenantKey: row.tenantKey,
        }] : []));
    } catch (error) {
      log.warn(`persist Feishu binding list failed (${error instanceof Error ? error.name : 'unknown'})`);
    }
  }

  const feishuGroupSyncs = new Map<string, Promise<HookSlackToolResult>>();

  function syncFeishuBindings(lane: NeutralProviderLane): void {
    if (lane.config.provider !== 'feishu' || !lane.serverFeatures.includes(HOOK_FEATURE_FEISHU_GROUP_SETTINGS)) return;
    const apps = new Set(confirmedLaneBindings(lane).map(row => row.scopeId));
    for (const appId of apps) {
      if (appId) void syncFeishuApp(appId);
    }
  }

  function syncFeishuApp(scopeId: string): Promise<HookSlackToolResult> {
    const generation = accountGeneration;
    const previous = feishuGroupSyncs.get(scopeId) ?? Promise.resolve();
    const pending = previous.then((): HookSlackToolResult | Promise<HookSlackToolResult> => {
      if (!accountActive || generation !== accountGeneration) {
        return { ok: false, error: { code: 'NOT_BOUND', message: 'Feishu group settings changed.' } };
      }
      const settings = store.get().feishuGroupSettings?.[scopeId] ?? DEFAULT_FEISHU_GROUP_SETTINGS;
      return manager.callOfficialImTool('feishu', FEISHU_GROUP_SETTINGS_SYNC, {
        scopeId, ...feishuGroupDecisionScope(settings),
      });
    });
    feishuGroupSyncs.set(scopeId, pending);
    const clear = () => {
      if (feishuGroupSyncs.get(scopeId) === pending) feishuGroupSyncs.delete(scopeId);
    };
    void pending.then(clear, clear);
    return pending;
  }

  const feishuGroupValidations = new Map<string, {
    at: number; lastChatId: string; pending: Promise<readonly string[]> | null;
  }>();

  function validateFeishuGroups(scopeId: string, principalId: string, chatIds: string[]): Promise<readonly string[]> {
    const lane = laneByProvider.get('feishu');
    if (!lane?.serverFeatures.includes(HOOK_FEATURE_FEISHU_GROUP_VALIDATION) || chatIds.length === 0) {
      return Promise.resolve([]);
    }
    const key = feishuGroupListKey(scopeId, principalId);
    const previous = feishuGroupValidations.get(key);
    if (previous?.pending) return previous.pending;
    const now = Date.now();
    if (previous && now - previous.at < 60_000) return Promise.resolve([]);
    const sorted = [...chatIds].sort();
    const next = sorted.findIndex(id => id > (previous?.lastChatId ?? ''));
    const start = Math.max(0, next);
    const batch = [...sorted.slice(start), ...sorted.slice(0, start)].slice(0, FEISHU_GROUP_VALIDATION_BATCH_SIZE);
    const generation = accountGeneration;
    const pending = manager.callOfficialImTool('feishu', FEISHU_GROUP_VALIDATE, {
      scopeId, principalId, chatIds: batch,
    }).then(result => {
      if (!accountActive || generation !== accountGeneration || !result.ok) return [];
      const removed = (result.result as { removedChatIds?: unknown } | null)?.removedChatIds;
      return Array.isArray(removed) ? batch.filter(id => removed.includes(id)) : [];
    });
    const entry: { at: number; lastChatId: string; pending: Promise<readonly string[]> | null } = {
      at: now, lastChatId: batch[batch.length - 1], pending,
    };
    feishuGroupValidations.set(key, entry);
    const clear = () => { entry.pending = null; };
    void pending.then(clear, clear);
    return pending;
  }

  function laneView(lane: NeutralProviderLane): ProviderHookView {
    const enabled = lane.config.isEnabled();
    const url = lane.config.getUrl().trim();
    const selectionReady = accountActive && !disposed && enabled && lane.status === 'connected'
      && laneCapabilityReady(lane) && !lane.awaitingStateSnapshot && lane.bindRequest?.kind !== 'revoke';
    return {
      enabled,
      url,
      status: enabled && url.length === 0 ? 'error' : toViewStatus(lane.status, enabled),
      lastError:
        enabled && url.length === 0
          ? lane.config.notConfiguredError
          : enabled
            ? lane.lastError
            : null,
      available: laneCapabilityReady(lane) && !(multiAppReady(lane) && !lane.awaitingStateSnapshot && lane.applications.length === 0),
      ...(lane.config.provider === 'feishu' ? {
        ...((lane.applications.length || (multiAppReady(lane) && !lane.awaitingStateSnapshot)) ? { applications: lane.applications.map((app) => ({ ...app })) } : {}),
        bindings: lane.confirmedBindings.map((row) => ({ ...row, actions: row.actions.filter(
          (action) => action !== 'select_device' || selectionReady) })),
        multiBindAvailable: storeMultiBindReady(lane),
        ...(lane.serverFeatures.includes(HOOK_FEATURE_FEISHU_GROUP_SETTINGS) ? {
          feishuGroupSettingsAvailable: true,
          feishuGroupSettings: store.get().feishuGroupSettings ?? {},
        } : {}),
      } : {}),
      capabilityPending: enabled && url.length > 0 && !lane.serverWelcomeReceived,
      behaviorAvailable:
        lane.config.provider === 'telegram' &&
        lane.serverFeatures.includes(HOOK_FEATURE_PROVIDER_BEHAVIOR),
      binding:
        lane.binding === null ? null : { ...lane.binding, actions: lane.binding.actions.filter(
          (action) => action !== 'select_device' || selectionReady) },
      defaultWorkspace: defaultWorkspaceOf(store.get(), lane.config.provider),
      companionBotId: lane.config.provider === 'x'
        ? store.get().xCompanionBotId ?? null
        : store.get().companionBotIds?.[lane.config.provider as 'telegram' | 'feishu' | 'discord' | 'wecom' | 'dingtalk'] ?? null,
    };
  }

  function toView(): SlackHookView {
    const config = store.get();
    return {
      enabled: config.enabled,
      companionBotId: config.companionBotIds?.slack ?? null,
      lifecycleAnnouncement:
        config.lifecycleAnnouncementOverride ?? DEFAULT_SLACK_LIFECYCLE_ANNOUNCEMENT,
      url: store.effectiveUrl(),
      workspaces: { ...config.workspaces },
      status: toViewStatus(status, config.enabled),
      lastError: config.enabled ? lastError : null,
      binding: multiTeamKnown() ? legacyBindingView() : binding,
      bindings: multiBindings.map((b) => ({ ...b })),
      pendingBind: pendingBind !== null ? { ...pendingBind } : null,
      serverMultiTeam: serverMultiTeam(),
      serverSlackCommunications: serverFeatures.includes('slack-communications'),
      telegram: laneView(telegramLane),
      x: laneView(xLane),
      feishu: laneView(feishuLane),
      discord: laneView(discordLane),
      wecom: laneView(wecomLane),
      dingtalk: laneView(dingtalkLane),
    };
  }

  function persistBindingsCache(rows = multiBindings, strict = false): void {
    try {
      store.setBindingsCache(
        rows.map((b) => ({
          teamId: b.teamId,
          teamName: b.teamName,
          slackUserId: b.slackUserId,
          slackUserName: b.slackUserName,
        })),
      );
    } catch (err) {
      if (strict) throw err;
      log.warn(
        `persist bindings cache failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  function markBindingPending(): void {
    binding = {
      state: 'pending',
      slackUserId: binding?.slackUserId ?? null,
      slackUserName: binding?.slackUserName ?? null,
      message: null,
      authorizeUrl: null,
      reason: null,
      installUrl: null,
      teamName: binding?.teamName ?? null,
    };
  }

  function clearBindWatchdog(): void {
    if (bindWatchdog !== null) {
      clearTimeout(bindWatchdog);
      bindWatchdog = null;
    }
  }

  function clearInstallWatchdog(): void {
    if (installWatchdog !== null) {
      clearTimeout(installWatchdog);
      installWatchdog = null;
    }
  }

  function clearLaneBindWatchdog(lane: NeutralProviderLane): void {
    if (lane.bindWatchdog !== null) {
      clearTimeout(lane.bindWatchdog);
      lane.bindWatchdog = null;
    }
  }

  function armLaneBindWatchdog(lane: NeutralProviderLane, expiresAt: number): void {
    clearLaneBindWatchdog(lane);
    const delay = Math.min(DEFAULT_PROVIDER_BIND_TIMEOUT_MS, Math.max(0, expiresAt - Date.now()));
    function expire() {
      lane.bindWatchdog = null;
      if (lane.binding?.state !== 'pending' && lane.binding?.state !== 'awaiting_confirmation') {
        return;
      }
      if (!hasRuntimeAdmission()) {
        lane.bindWatchdog = setTimeout(expire, PROVIDER_BIND_EXPIRY_RETRY_MS);
        lane.bindWatchdog.unref?.();
        return;
      }
      lane.localFeishuAttemptId = null;
      lane.binding = {
        ...lane.binding,
        state: 'expired',
        connectUrl: null,
        bindCode: null,
        expiresAt: null,
        reason: 'expired',
        actions: ['retry'],
      };
      notifyStatus(toView());
    }
    lane.bindWatchdog = setTimeout(expire, delay);
    lane.bindWatchdog.unref?.();
  }

  function providerBindingView(
    provider: NeutralHookProvider,
    payload: ProviderBindStatusPayload,
  ): ProviderBindingView {
    return {
      provider,
      ...(payload.workingDevice === undefined ? {} : { workingDevice: { ...payload.workingDevice } }),
      state: payload.state,
      attemptId: payload.attemptId,
      bindingId: payload.bindingId,
      principalId: payload.principalId,
      principalName: payload.principalName,
      ...(payload.tenantKey === undefined ? {} : { tenantKey: payload.tenantKey }),
      ...(payload.appInfo?.tenantName === undefined ? {} : { tenantName: payload.appInfo.tenantName }),
      scopeId: payload.scopeId,
      scopeName: payload.scopeName,
      connectUrl: payload.connectUrl,
      bindCode: payload.bindCode ?? null,
      expiresAt: payload.expiresAt,
      reason: payload.reason,
      remediationUrl: payload.remediationUrl,
      actions: [...payload.actions],
    };
  }

  function persistLaneBinding(lane: NeutralProviderLane, view: ProviderBindingView): void {
    if (lane.config.provider === 'telegram') {
      if (view.state === 'confirmed') {
        if ((view.bindingId ?? null) !== telegramEmojiReactionsBindingId) {
          adoptTelegramEmojiReactions(null);
        }
        primeTelegramEmojiReactions(view.bindingId ?? null);
        onHookReadyForPrefsMirror?.('telegram');
      } else if (view.state === 'revoked' || view.state === 'none' || view.state === 'superseded') {
        resetTelegramEmojiReactions();
      }
    } else if (
      (lane.config.provider === 'x' || lane.config.provider === 'feishu') &&
      view.state === 'confirmed'
    ) {
      onHookReadyForPrefsMirror?.(lane.config.provider);
    }
    try {
      if (
        view.state === 'confirmed' &&
        view.bindingId &&
        view.principalId &&
        view.scopeId &&
        (view.scopeName || lane.config.provider === 'discord' || lane.config.provider === 'wecom' ||
          lane.config.provider === 'dingtalk')
      ) {
        lane.config.writeBindingCache({
          bindingId: view.bindingId,
          principalId: view.principalId,
          principalName: view.principalName,
          scopeId: view.scopeId,
          scopeName: view.scopeName,
        });
      } else if (view.state === 'revoked' || view.state === 'none' || view.state === 'superseded') {
        lane.config.writeBindingCache(null);
      }
    } catch (err) {
      log.warn(
        `persist ${lane.config.label} binding cache failed (${err instanceof Error ? err.name : 'unknown'})`,
      );
    }
  }

  function isProviderAttemptState(state: ProviderBindStatusPayload['state']): boolean {
    return (
      state === 'pending' ||
      state === 'awaiting_confirmation' ||
      state === 'denied' ||
      state === 'expired' ||
      state === 'failed'
    );
  }

  function shouldApplyProviderBindStatus(
    lane: NeutralProviderLane,
    payload: ProviderBindStatusPayload,
    isStateSnapshot: boolean,
  ): boolean {
    if (storeMultiBindReady(lane) && (payload.state === 'revoked' || payload.state === 'superseded')) {
      return payload.bindingId !== null;
    }
    if (payload.replyTo !== null) {
      const request = lane.bindRequest;
      if (request === null || request.requestId !== payload.replyTo) {
        log.warn(`stale ${lane.config.label} bind reply dropped`);
        return false;
      }
      lane.bindRequest = null;
      if (request.kind === 'start') {
        return payload.state !== 'revoked' && payload.state !== 'superseded';
      }
      if (request.kind === 'cancel') {
        const ownsCurrentAttempt = lane.binding?.attemptId === request.attemptId;
        if (payload.state === 'confirmed') return ownsCurrentAttempt;
        return ownsCurrentAttempt && payload.attemptId === request.attemptId;
      }
      if (isProviderAttemptState(payload.state)) {
        log.warn(`${lane.config.label} revoke failure kept the confirmed binding`);
        return false;
      }
      return (
        confirmedLaneBindings(lane).some((row) => row.bindingId === request.bindingId) && payload.bindingId === request.bindingId
      );
    }

    if (isStateSnapshot && (lane.awaitingStateSnapshot || storeMultiBindReady(lane))) {
      lane.awaitingStateSnapshot = false;
      if (!storeMultiBindReady(lane) || (!multiAppReady(lane) && lane.bindingScopeId !== payload.scopeId)) lane.bindRequest = null;
      return true;
    }

    const current = lane.binding;
    if (usesBindCodeOnlyBinding(lane.config.provider) &&
        current?.state === 'failed' && current.reason === 'connection-changed' && current.attemptId !== null) {
      return payload.state === 'none' || (lane.awaitingStateSnapshot &&
        payload.state === 'awaiting_confirmation' && payload.attemptId === current.attemptId);
    }
    if (storeMultiBindReady(lane)) {
      if (payload.state === 'confirmed') {
        const completesCurrentAttempt = current?.attemptId != null
          && payload.completedAttemptId === current.attemptId;
        return completesCurrentAttempt || (!lane.revokedBindingIds.has(payload.bindingId!) && !lane.awaitingStateSnapshot &&
          lane.confirmedBindings.some((row) => row.bindingId === payload.bindingId));
      }
    }
    if (current === null) {
      return (
        payload.state === 'none' ||
        payload.state === 'pending' ||
        payload.state === 'awaiting_confirmation' ||
        payload.state === 'confirmed'
      );
    }
    if (payload.state === 'none') {
      return (
        current.state === 'none' ||
        current.state === 'denied' ||
        current.state === 'expired' ||
        current.state === 'failed'
      );
    }
    if (isProviderAttemptState(payload.state)) {
      if (lane.bindRequest?.kind === 'cancel') return false;
      return payload.attemptId !== null && current.attemptId === payload.attemptId;
    }
    if (payload.state === 'confirmed') {
      if (current.state === 'confirmed') return current.bindingId === payload.bindingId;
      return current.state === 'none' || current.attemptId !== null;
    }
    if (payload.state === 'revoked' || payload.state === 'superseded') {
      return current.bindingId !== null && current.bindingId === payload.bindingId;
    }
    return false;
  }

  function initiateProviderBind(lane: NeutralProviderLane, scopeId?: string): boolean {
    if (
      lane.transport === null ||
      lane.status !== 'connected' ||
      !laneCapabilityReady(lane) ||
      !lane.config.isEnabled() || (storeMultiBindReady(lane) && lane.awaitingStateSnapshot)
    ) {
      return false;
    }
    if (lane.binding?.state === 'confirmed' && !storeMultiBindReady(lane)) return false;
    const appId = multiAppReady(lane) ? scopeId ?? lane.binding?.scopeId ?? lane.bindingScopeId ?? lane.applications[0]?.appId : scopeId;
    if (multiAppReady(lane)) {
      const app = lane.applications.find((entry) => entry.appId === appId);
      if (!app || (app.appType === 'self_built' && lane.confirmedBindings.some((row) => row.scopeId === app.appId))) return false;
      if ((lane.binding?.state === 'pending' || lane.binding?.state === 'awaiting_confirmation') && lane.binding.scopeId !== appId) return false;
    }

    const requestId = randomUUID();
    if (
      !lane.transport.send(makeProviderBindStart({ requestId, provider: lane.config.provider, ...(appId ? { scopeId: appId } : {}) }))
    ) {
      return false;
    }
    lane.awaitingStateSnapshot = false;
    lane.localFeishuAttemptId = null;
    lane.bindRequest = { kind: 'start', requestId };
    lane.openRequestId = requestId;
    lane.binding = {
      provider: lane.config.provider,
      state: 'pending',
      attemptId: null,
      bindingId: null,
      principalId: null,
      principalName: null,
      scopeId: appId ?? null,
      scopeName: null,
      connectUrl: null,
      bindCode: null,
      expiresAt: null,
      reason: null,
      remediationUrl: null,
      actions: [],
    };
    notifyStatus(toView());
    return true;
  }

  function handleProviderBindStatus(
    lane: NeutralProviderLane,
    payload: ProviderBindStatusPayload,
    isStateSnapshot: boolean,
  ): void {
    const { label } = lane.config;
    if (payload.provider !== lane.config.provider) {
      log.warn(`provider bind state for ${payload.provider} dropped on ${label} lane`);
      return;
    }
    if (!laneCapabilityReady(lane)) {
      log.warn(`provider bind state dropped before ${label} capability negotiation`);
      return;
    }
    if (storeMultiBindReady(lane)) {
      if (isStateSnapshot && (multiAppReady(lane) ? payload.applications === undefined : payload.bindings === undefined)) return;
      if (!isStateSnapshot && !lane.awaitingStateSnapshot && (multiAppReady(lane)
        ? !lane.applications.some((app) => app.appId === payload.scopeId)
        : lane.bindingScopeId !== null && payload.scopeId !== lane.bindingScopeId)) return;
    }
    const completesStartReply = !isStateSnapshot && lane.bindRequest?.kind === 'start'
      && payload.replyTo === lane.bindRequest.requestId;
    if (!shouldApplyProviderBindStatus(lane, payload, isStateSnapshot)) {
      if (payload.replyTo !== null && payload.replyTo === lane.openRequestId) {
        lane.openRequestId = null;
      }
      return;
    }
    let acceptedPayload = payload;
    if (payload.state === 'pending') {
      try {
        acceptedPayload = lane.config.normalizePendingPayload(payload);
      } catch {
        lane.openRequestId = null;
        lane.autoBindIntent = false;
        clearLaneBindWatchdog(lane);
        lane.binding = {
          provider: lane.config.provider,
          state: 'failed',
          attemptId: payload.attemptId,
          bindingId: null,
          principalId: null,
          principalName: null,
          scopeId: payload.scopeId,
          scopeName: payload.scopeName,
          connectUrl: null,
          bindCode: null,
          expiresAt: null,
          reason: 'invalid-connect-url',
          remediationUrl: null,
          actions: ['retry'],
        };
        log.warn(`invalid ${label} binding URL dropped`);
        notifyStatus(toView());
        return;
      }
    }
    if (lane.config.normalizeBindingPayload !== undefined) {
      acceptedPayload = lane.config.normalizeBindingPayload(acceptedPayload);
    }
    if (!isStateSnapshot && !storeMultiBindReady(lane)) lane.awaitingStateSnapshot = false;
    if (isStateSnapshot && lane.config.provider === 'feishu') {
      lane.applications = multiAppReady(lane) ? acceptedPayload.applications!.map((entry) => ({ ...entry.app })) : [];
      if (multiAppReady(lane)) acceptedPayload = { ...acceptedPayload, bindings: acceptedPayload.applications!.flatMap((entry) => entry.bindings) };
    }
    const previousBindingId = lane.binding?.state === 'confirmed' ? lane.binding.bindingId : null;
    const view = providerBindingView(lane.config.provider, acceptedPayload);
    if (lane.config.provider === 'feishu') {
      if (storeMultiBindReady(lane)) {
        if (isStateSnapshot) {
          lane.bindingScopeId = payload.scopeId;
          lane.confirmedBindings = acceptedPayload.bindings!.filter((row) => !lane.revokedBindingIds.has(row.bindingId!)).map((row) =>
            providerBindingView('feishu', lane.config.normalizeBindingPayload?.(row) ?? row));
          for (const [id, change] of lane.snapshotChanges) {
            lane.confirmedBindings = lane.confirmedBindings.filter((row) => row.bindingId !== id);
            if (change.state === 'confirmed' && (multiAppReady(lane) ? lane.applications.some((app) => app.appId === change.scopeId) : change.scopeId === payload.scopeId) && !lane.revokedBindingIds.has(id)) lane.confirmedBindings.push(change);
            else lane.revokedBindingIds.add(id);
          }
          lane.snapshotChanges.clear();
          if (multiAppReady(lane)) {
            lane.confirmedBindings = [
              ...lane.confirmedBindings.filter((row) => row.scopeId === payload.scopeId),
              ...lane.confirmedBindings.filter((row) => row.scopeId !== payload.scopeId),
            ];
          }
        } else if (view.state === 'confirmed' && view.bindingId) {
          lane.revokedBindingIds.delete(view.bindingId);
          const index = lane.confirmedBindings.findIndex((row) => row.bindingId === view.bindingId);
          if (index < 0) lane.confirmedBindings.push(view);
          else lane.confirmedBindings[index] = view;
        } else if ((view.state === 'revoked' || view.state === 'superseded') && view.bindingId) {
          lane.revokedBindingIds.add(view.bindingId);
          lane.confirmedBindings = lane.confirmedBindings.filter((row) => row.bindingId !== view.bindingId);
        }
      } else {
        lane.confirmedBindings = view.state === 'confirmed' ? [view] : [];
      }
    }
    if (storeMultiBindReady(lane) && !isStateSnapshot && lane.awaitingStateSnapshot && view.bindingId) {
      lane.snapshotChanges.set(view.bindingId, view);
    }
    if (storeMultiBindReady(lane)) {
      const ids = new Set(lane.confirmedBindings.map((row) => row.bindingId));
      for (const [id, pending] of lane.pendingPrefs) {
        if (ids.has(pending.bindingId)) continue;
        lane.pendingPrefs.delete(id);
        clearTimeout(pending.timer);
        pending.reject(new HookNotConnectedError(lane.config.provider));
      }
      if (lane.pendingSelection !== null && !ids.has(lane.pendingSelection.bindingId)) {
        rejectPendingSelection(lane, new HookNotConnectedError(lane.config.provider));
      }
    }
    const previous = lane.binding;
    const awaitingStart = lane.bindRequest?.kind === 'start';
    const activeAttempt = previous?.state === 'pending' || previous?.state === 'awaiting_confirmation';
    const localFeishuAttempt = activeAttempt && lane.localFeishuAttemptId !== null
      && previous.attemptId === lane.localFeishuAttemptId;
    const preserveLegacyFeishuAttempt = localFeishuAttempt && isStateSnapshot && !storeMultiBindReady(lane)
      && view.state === 'none' && view.scopeId === previous.scopeId;
    const preserveAttempt = preserveLegacyFeishuAttempt || (storeMultiBindReady(lane) && !completesStartReply && (
      isStateSnapshot
        ? activeAttempt && (!localFeishuAttempt || acceptedPayload.completedAttemptId !== previous.attemptId)
          && ((multiAppReady(lane) ? lane.applications.some((app) => app.appId === previous?.scopeId) : previous?.scopeId === payload.scopeId) || (awaitingStart && previous?.scopeId === null))
        : (activeAttempt || awaitingStart)
          && (view.state === 'confirmed' || view.state === 'revoked' || view.state === 'superseded')
          && (awaitingStart || acceptedPayload.completedAttemptId !== previous?.attemptId)));
    if (preserveAttempt) {
      if (storeMultiBindReady(lane)) persistFeishuBindings(lane);
      syncFeishuBindings(lane);
      if (view.state === 'confirmed' || (isStateSnapshot && lane.confirmedBindings.length > 0)) onHookReadyForPrefsMirror?.('feishu');
      if (previous?.expiresAt && activeAttempt) armLaneBindWatchdog(lane, previous.expiresAt);
      notifyStatus(toView());
      return;
    }
    if (isStateSnapshot && (activeAttempt || awaitingStart)) {
      lane.bindRequest = null;
      lane.openRequestId = null;
    }
    lane.binding = storeMultiBindReady(lane) && (view.state === 'revoked' || view.state === 'superseded')
      ? lane.confirmedBindings[0] ?? view : view;
    if (storeMultiBindReady(lane) && isStateSnapshot) {
      lane.binding = lane.confirmedBindings[0] ?? { ...view, state: 'none', bindingId: null,
        principalId: null, principalName: null, actions: [] };
    }
    if (lane.config.provider === 'feishu' && explicitFeishuBinding) {
      const active = (view.state === 'pending' || view.state === 'awaiting_confirmation')
        && lane.binding.attemptId === view.attemptId;
      lane.localFeishuAttemptId = active && (completesStartReply ||
        (localFeishuAttempt && previous.scopeId === view.scopeId && previous.attemptId === view.attemptId))
        ? view.attemptId : null;
    }
    const currentBindingId = view.state === 'confirmed' ? view.bindingId : null;
    if (!storeMultiBindReady(lane) && previousBindingId !== null && previousBindingId !== currentBindingId
      && !confirmedLaneBindings(lane).some((row) => row.bindingId === previousBindingId)) {
      drainLanePendingRequests(lane);
      drainLanePendingBehavior(lane);
      if (lane.config.provider === 'telegram') {
        resetGroupContextCursorsSafely();
      }
    }
    if (storeMultiBindReady(lane)) {
      persistFeishuBindings(lane);
      if (view.state === 'confirmed' || (isStateSnapshot && lane.confirmedBindings.length > 0)) onHookReadyForPrefsMirror?.('feishu');
    } else persistLaneBinding(lane, view);
    syncFeishuBindings(lane);
    if (
      (view.state === 'pending' || view.state === 'awaiting_confirmation') &&
      view.expiresAt !== null
    ) {
      armLaneBindWatchdog(lane, view.expiresAt);
    } else {
      clearLaneBindWatchdog(lane);
    }
    if (
      lane.openRequestId !== null &&
      acceptedPayload.replyTo === lane.openRequestId &&
      view.state === 'pending' &&
      view.connectUrl &&
      view.actions.includes('open_connect_url')
    ) {
      lane.openRequestId = null;
      if (lane.config.autoOpenConnectUrl !== false) {
        void Promise.resolve()
          .then(() => lane.config.openUrl?.(view.connectUrl!))
          .catch((err: unknown) => {
            log.warn(
              `open ${label} binding URL failed (${err instanceof Error ? err.name : 'unknown'})`,
            );
          });
      }
    }
    if (view.state !== 'pending' && view.state !== 'none') lane.openRequestId = null;
    if (
      view.state === 'confirmed' ||
      view.state === 'revoked' ||
      view.state === 'superseded' ||
      view.state === 'none'
    ) {
      lane.bindRequest = null;
    }
    if (
      lane.autoBindIntent &&
      view.state === 'none' &&
      !(storeMultiBindReady(lane) && lane.confirmedBindings.length > 0) &&
      lane.config.isEnabled() && !(multiAppReady(lane) && lane.applications.length > 1)
    ) {
      if (initiateProviderBind(lane)) lane.autoBindIntent = false;
      else notifyStatus(toView());
      return;
    }
    lane.autoBindIntent = false;
    if (
      (view.state === 'revoked' || view.state === 'superseded' || view.state === 'none')
      && !usesExplicitBinding(lane.config.provider)
      && !(multiAppReady(lane) && (lane.applications.length > 0 || view.state === 'none' || view.reason === 'app_changed'))
      && !(storeMultiBindReady(lane) && (lane.confirmedBindings.length > 0 || lane.awaitingStateSnapshot))
    ) {
      lane.config.setEnabled(false);
      stopLane(lane);
    }
    notifyStatus(toView());
  }

  function armInstallWatchdog(): void {
    clearInstallWatchdog();
    installWatchdog = setTimeout(() => {
      installWatchdog = null;
      if (!store.get().enabled) return;
      if (multiTeamKnown()) {
        if (
          pendingBind?.state !== 'failed' ||
          pendingBind.reason !== HOOK_BIND_REASON_NOT_INSTALLED
        ) {
          return;
        }
        autoBindIntent = false;
        openAuthorizeOnNextPending = false;
        if (hasRetainedSlackConnection()) {
          if (transport !== null && status === 'connected') {
            transport.send(makeBindRevoke({ pendingOnly: true }));
          }
          pendingBind = null;
          notifyStatus(toView());
          log.info('multi-team add-binding install wait timed out, pending cleared');
        } else {
          store.setEnabled(false);
          stopSlack();
          notifyStatus(toView());
          log.info('slack hook auto-disabled: app install not completed in time (multi-team)');
        }
        return;
      }
      if (binding?.state !== 'failed' || binding.reason !== HOOK_BIND_REASON_NOT_INSTALLED) return;
      autoBindIntent = false;
      openAuthorizeOnNextPending = false;
      store.setEnabled(false);
      stopSlack();
      notifyStatus(toView());
      log.info('slack hook auto-disabled: app install not completed in time');
    }, installWaitTimeoutMs ?? DEFAULT_INSTALL_WAIT_TIMEOUT_MS);
    installWatchdog.unref?.();
  }

  function armBindWatchdog(): void {
    clearBindWatchdog();
    bindWatchdog = setTimeout(() => {
      bindWatchdog = null;
      if (!store.get().enabled) return;
      if (multiTeamKnown()) {
        if (pendingBind?.state !== 'pending') return;
        autoBindIntent = false;
        openAuthorizeOnNextPending = false;
        if (hasRetainedSlackConnection()) {
          if (transport !== null && status === 'connected') {
            transport.send(makeBindRevoke({ pendingOnly: true }));
          }
          pendingBind = null;
          notifyStatus(toView());
          log.info('multi-team add-binding authorize timed out, pending cleared');
        } else {
          pendingBind = { ...pendingBind, state: 'expired', authorizeUrl: null };
          store.setEnabled(false);
          stopSlack();
          notifyStatus(toView());
          log.info('slack hook auto-disabled: first authorize timed out (multi-team)');
        }
        return;
      }
      if (binding?.state !== 'pending') return;
      autoBindIntent = false;
      openAuthorizeOnNextPending = false;
      binding = {
        state: 'expired',
        slackUserId: null,
        slackUserName: null,
        message: null,
        authorizeUrl: null,
        reason: null,
        installUrl: null,
        teamName: null,
      };
      store.setEnabled(false);
      stopSlack();
      notifyStatus(toView());
      log.info('slack hook auto-disabled: authorize timed out (browser closed or idle)');
    }, bindPendingTimeoutMs ?? DEFAULT_BIND_PENDING_TIMEOUT_MS);
    bindWatchdog.unref?.();
  }

  function initiateBind(): boolean {
    if (transport === null || status !== 'connected') return false;
    if (!transport.send(makeBindStart({}))) return false;
    openAuthorizeOnNextPending = true;
    if (multiTeamKnown()) {
      pendingBind = {
        state: 'pending',
        message: null,
        authorizeUrl: null,
        reason: null,
        installUrl: null,
        teamId: null,
        intent: 'add',
      };
    } else {
      markBindingPending();
    }
    armBindWatchdog();
    notifyStatus(toView());
    return true;
  }

  function initiateMultiBind(teamId: string | null, purpose?: 'communications'): boolean {
    if (transport === null || status !== 'connected') return false;
    const request = makeBindStart({
      ...(teamId !== null ? { teamId } : {}),
      ...(purpose ? { purpose } : {}),
    });
    if (!transport.send(request)) return false;
    openAuthorizeOnNextPending = true;
    pendingBind = {
      state: 'pending',
      message: null,
      authorizeUrl: null,
      reason: null,
      installUrl: null,
      teamId,
      intent: teamId !== null ? 'rebind' : 'add',
      ...(purpose ? { purpose } : {}),
    };
    armBindWatchdog();
    notifyStatus(toView());
    return true;
  }

  function clearAutoBindDefer(): void {
    if (autoBindDefer !== null) {
      clearTimeout(autoBindDefer);
      autoBindDefer = null;
    }
  }

  const SLACK_HELLO_FEATURES: readonly string[] = [
    ATTACHMENT_UPLOAD_FEATURE,
    HOOK_FEATURE_SESSION_RESULT,
    HOOK_FEATURE_MULTI_TEAM,
    HOOK_FEATURE_IM_QUESTIONS,
    HOOK_FEATURE_SESSION_PICKER,
    HOOK_FEATURE_SLACK_SEND_APPROVAL,
  ];

  function buildHello(
    features: readonly string[],
    includeLifecycleAnnouncement = false,
    provider?: NeutralHookProvider,
  ): HelloInput {
    const device = deviceInfo();
    const config = store.get();
    const defaultWorkspace = defaultWorkspaceOf(config, provider);
    return {
      deviceId: device.deviceId,
      deviceName: device.deviceName,
      workspaces: [...new Set([HOOK_CHAT_WORKSPACE_ALIAS, ...Object.keys(config.workspaces)])],
      agents,
      features: [...features],
      ...(provider === undefined || provider === 'telegram'
        ? { statusReactions: HOOK_STATUS_REACTIONS[provider ?? 'slack'] }
        : {}),
      ...(includeLifecycleAnnouncement
        ? { lifecycleAnnouncement: lifecycleAnnouncementEnabled() }
        : {}),
      ...(defaultWorkspace !== null ? { defaultWorkspace } : {}),
    };
  }

  function handleMultiBindUpdate(payload: BindUpdatePayload): void {
    const state = payload.state;
    if (state === 'confirmed') {
      const pendingBefore = pendingBind;
      clearBindWatchdog();
      clearInstallWatchdog();
      clearAutoBindDefer();
      autoBindIntent = false;
      openAuthorizeOnNextPending = false;
      pendingBind = null;
      const teamId = payload.teamId ?? null;
      if (teamId !== null && payload.slackUserId !== null && payload.purpose !== 'communications') {
        const row: HookTeamBindingView = {
          teamId,
          teamName: payload.teamName ?? null,
          slackUserId: payload.slackUserId,
          slackUserName: payload.slackUserName,
          displaced: false,
        };
        const idx = multiBindings.findIndex((b) => b.teamId === teamId);
        if (
          idx >= 0 &&
          !multiBindings[idx].displaced &&
          pendingBefore !== null &&
          pendingBefore.teamId !== teamId
        ) {
          pendingBind = {
            state: 'failed',
            message: null,
            authorizeUrl: null,
            reason: HOOK_BIND_REASON_ALREADY_BOUND,
            installUrl: null,
            teamId,
            intent: 'add',
          };
        }
        if (idx >= 0) multiBindings[idx] = row;
        else multiBindings.push(row);
        persistBindingsCache();
      }
      notifySlackToolProviderEnabledIfChanged();
      notifyStatus(toView());
      maybeMirrorSlackPrefs();
      return;
    }
    if (state === 'revoked') {
      const teamId = payload.teamId ?? null;
      if (teamId !== null) {
        const idx = multiBindings.findIndex((b) => b.teamId === teamId);
        if (idx >= 0) {
          if ((payload.reason ?? null) === HOOK_BIND_REASON_SUPERSEDED) {
            multiBindings[idx] = { ...multiBindings[idx], displaced: true };
          } else {
            multiBindings.splice(idx, 1);
          }
          persistBindingsCache();
        }
      } else {
        multiBindings = [];
        persistBindingsCache();
      }
      notifySlackToolProviderEnabledIfChanged();
      notifyStatus(toView());
      return;
    }
    if (state === 'none') {
      clearBindWatchdog();
      clearInstallWatchdog();
      pendingBind = null;
      if (autoBindIntent) {
        clearAutoBindDefer();
        if (initiateMultiBind(null)) {
          autoBindIntent = false;
          return;
        }
        log.info('multi-team bind.start send failed mid-frame, keeping auto-bind intent');
      }
      stopSlackIfUnlinked();
      notifyStatus(toView());
      return;
    }
    const authorizeUrl = payload.authorizeUrl ?? null;
    if (payload.purpose === 'communications') autoBindIntent = false;
    pendingBind = {
      purpose: payload.purpose ?? pendingBind?.purpose,
      state,
      message: payload.message,
      authorizeUrl,
      reason: payload.reason ?? null,
      installUrl: payload.installUrl ?? null,
      teamId: payload.teamId ?? pendingBind?.teamId ?? null,
      intent: pendingBind?.intent ?? 'add',
    };
    if (state !== 'pending') clearBindWatchdog();
    else if (bindWatchdog === null) armBindWatchdog();
    const awaitingInstall =
      state === 'failed' && (payload.reason ?? null) === HOOK_BIND_REASON_NOT_INSTALLED;
    if (awaitingInstall && store.get().enabled) {
      if (installWatchdog === null) armInstallWatchdog();
    } else {
      clearInstallWatchdog();
    }
    if (state === 'pending' && autoBindIntent) {
      clearAutoBindDefer();
      if (initiateMultiBind(null)) {
        autoBindIntent = false;
        return;
      }
      log.info('multi-team bind.start send failed mid-frame, keeping auto-bind intent');
      notifyStatus(toView());
      return;
    }
    if (state === 'pending' && authorizeUrl !== null && openAuthorizeOnNextPending) {
      openAuthorizeOnNextPending = false;
      try {
        openExternalUrl?.(authorizeUrl);
      } catch (err) {
        log.warn(`openExternal(authorizeUrl) failed: ${String(err)}`);
      }
    }
    const terminal =
      state === 'denied' || state === 'expired' || (state === 'failed' && !awaitingInstall);
    if (terminal) {
      autoBindIntent = false;
      clearAutoBindDefer();
      if (!hasRetainedSlackConnection() && store.get().enabled) {
        store.setEnabled(false);
        stopSlack();
        log.info(`slack hook auto-disabled on first-bind ${state} (multi-team)`);
      }
    }
    notifyStatus(toView());
  }

  function feishuOutbound(lane: NeutralProviderLane, route: CardCaller['route']) {
    const generation = accountGeneration;
    const assertCurrent = () => {
      if (!accountActive || generation !== accountGeneration || lane.status !== 'connected' ||
          lane.awaitingStateSnapshot || !laneCapabilityReady(lane)) throw new Error('CARD_CONNECTION_UNAVAILABLE');
      if (store.get().feishuCardGeneration !== route.companionGeneration || (store.get().companionBotIds?.feishu ?? null) !== route.companion ||
          !confirmedLaneBindings(lane).some(b => b.scopeId === route.scopeId && b.bindingId === route.bindingId &&
            b.principalId === route.respondent)) throw new Error('CARD_ROUTE_CHANGED');
    };
    const sendReply = (text: string, key: string, checkFeature?: () => void, beforeChunk?: () => Promise<void>) => cardReplies.send({ route }, text, key, frame => {
      assertCurrent();
      checkFeature?.();
      if (!lane.serverFeatures.includes(FEISHU_CARD_REPLY_FEATURE)) throw new Error('CARD_UNSUPPORTED');
      return lane.transport?.send(frame) ?? false;
    }, beforeChunk);
    return { assertCurrent, sendReply };
  }

  const inboxOwner = randomUUID();
  const retainingRequests = new Map<string, number>();
  const retainingKey = (source: string, requestId: string) => JSON.stringify([source, requestId]);
  const cancellationSweeps = new Map<string, { timer: ReturnType<typeof setTimeout>; watched: Set<string> }>();
  const cancellationResolutions = new Map<string, { timer: ReturnType<typeof setTimeout> | null; active: boolean }>();

  function resolveInactiveCancellation(provider: HookProvider, source: string, requestId: string, active = false): void {
    if (!dispatcher || !deps.durableInbox || !dispatcher.fenceCancellation) return;
    const key = retainingKey(source, requestId);
    const existing = cancellationResolutions.get(key);
    if (existing) {
      if (active) { existing.active = true; fenceHookQueueCancellation(source, requestId, true); }
      return;
    }
    const generation = accountGeneration;
    const resolution = { timer: null as ReturnType<typeof setTimeout> | null, active };
    cancellationResolutions.set(key, resolution);
    const releaseQueueFence = fenceHookQueueCancellation(source, requestId, active);
    dispatcher.fenceCancellation(source, requestId);
    let delay = 250;
    const current = () => !disposed && accountActive && generation === accountGeneration
      && source === dispatchId(provider) && cancellationResolutions.get(key) === resolution;
    const assertCurrent = () => { if (!current()) throw new Error('Hook account changed'); };
    const finish = () => {
      if (!current()) return;
      cancellationResolutions.delete(key);
      dispatcher.releaseCancellationFence?.(source, requestId);
      releaseQueueFence();
    };
    const attempt = () => {
      resolution.timer = null;
      if (!current()) return;
      trackAccountOp((async () => {
        try {
          const inbox = deps.durableInbox!();
          if (resolution.active) {
            const target = cachedHookQueueTarget(source, requestId) ?? await inbox.deliveryTarget(source, requestId);
            assertCurrent();
            if (target && deps.cancelQueuedInput) {
              await deps.cancelQueuedInput(target.sessionId, target.clientId, assertCurrent);
              finish();
              return;
            }
            dispatcher.releaseCancellationFence?.(source, requestId);
            if (dispatcher.cancellationStatus?.(source, requestId) !== 'cancelled') dispatcher.cancel(source, requestId, true);
            if (dispatcher.cancellationStatus?.(source, requestId) !== 'cancelled') throw new Error('Hook cancellation persistence unavailable');
            finish();
            return;
          }
          const row = await inbox.read(source, requestId);
          assertCurrent();
          if (resolution.active) throw new Error('Hook cancellation became active');
          if (!row) {
            if (retainingRequests.has(key)) throw new Error('Hook input retention pending');
            finish();
            return;
          }
          const target = await inbox.deliveryTarget(source, requestId);
          assertCurrent();
          if (resolution.active) throw new Error('Hook cancellation became active');
          if (row.phase === 'settled') {
            if (!target || !deps.readInboxDeliveryReceipt) throw new Error('Hook input receipt unavailable');
            const receipt = await deps.readInboxDeliveryReceipt(target.sessionId, target.clientId);
            assertCurrent();
            if (resolution.active) throw new Error('Hook cancellation became active');
            if (receipt === 'unknown') throw new Error('Hook input receipt unavailable');
            if (receipt !== 'pending') { finish(); return; }
          }
          dispatcher.releaseCancellationFence?.(source, requestId);
          dispatcher.cancel(source, requestId, true);
          if (target && deps.cancelQueuedInput && dispatcher.cancellationStatus?.(source, requestId) !== 'clear') {
            await deps.cancelQueuedInput(target.sessionId, target.clientId, assertCurrent);
          } else if (dispatcher.cancellationStatus?.(source, requestId) === 'unavailable') {
            throw new Error('Hook cancellation persistence unavailable');
          }
          finish();
        } catch {
          if (!current()) return;
          log.warn('hook cancellation lookup unavailable; retrying');
          dispatcher.fenceCancellation?.(source, requestId);
          resolution.timer = setTimeout(attempt, delay);
          resolution.timer.unref?.();
          delay = Math.min(delay * 2, 10_000);
        }
      })());
    };
    attempt();
  }

  function resumeQueueCancellations(): void {
    if (!accountActive || disposed) return;
    for (const pending of pendingHookQueueCancellations()) {
      for (const provider of ['slack', 'telegram', 'x', 'feishu', 'discord'] as const) {
        if (pending.source === dispatchId(provider)) {
          resolveInactiveCancellation(provider, pending.source, pending.requestId, pending.active);
          break;
        }
      }
    }
  }
  queueMicrotask(resumeQueueCancellations);

  function scheduleCancellationSweep(source: string, requestId?: string): void {
    if (!deps.durableInbox || !deps.readInboxDeliveryReceipt || !deps.hasQueuedInput
      || !dispatcher?.listCancellations || !dispatcher.reclaimCancellation || !dispatcher.hasActiveRequest) return;
    const existing = cancellationSweeps.get(source);
    if (existing) { if (requestId) existing.watched.add(requestId); return; }
    const generation = accountGeneration;
    const watched = new Set(requestId ? [requestId] : []);
    const timer = setTimeout(() => {
      cancellationSweeps.delete(source);
      if (disposed || !accountActive || generation !== accountGeneration) return;
      trackAccountOp((async () => {
        const check = (id: string) => {
          if (disposed || !accountActive || generation !== accountGeneration || retainingRequests.has(retainingKey(source, id))
            || dispatcher.hasActiveRequest?.(source, id)) throw new Error('Hook cancellation recovery changed');
        };
        const ids = dispatcher.listCancellations?.(source);
        if (ids === null || ids === undefined) { scheduleCancellationSweep(source, requestId); return; }
        const inbox = deps.durableInbox!();
        for (const id of ids) {
          try {
            check(id);
            const row = await inbox.read(source, id);
            check(id);
            if (row?.phase !== 'settled') continue;
            const target = await inbox.deliveryTarget(source, id);
            check(id);
            if (!target || deps.hasQueuedInput?.(target.sessionId, target.clientId)) continue;
            const receipt = await deps.readInboxDeliveryReceipt!(target.sessionId, target.clientId);
            check(id);
            if ((receipt !== 'removed' && receipt !== 'accepted') || deps.hasQueuedInput?.(target.sessionId, target.clientId)) continue;
            dispatcher.reclaimCancellation?.(source, id, () => check(id));
          } catch { }
        }
        const remaining = dispatcher.listCancellations?.(source);
        const unavailable = [...watched].some(id => dispatcher.cancellationStatus?.(source, id) === 'unavailable');
        if (remaining === null || remaining === undefined || remaining.length || unavailable) {
          for (const id of watched) scheduleCancellationSweep(source, id);
          if (!watched.size) scheduleCancellationSweep(source);
        }
      })());
    }, Math.max(1, deps.cancellationSweepDelayMs ?? 10_000));
    timer.unref?.();
    cancellationSweeps.set(source, { timer, watched });
  }

  async function recoverClaimed(inbox: TaskInboxIngress, row: InboxIngressRecord, assertAuthorized: () => void): Promise<InboxIngressRecord | undefined> {
    const assertAuthority = assertAuthorized;
    const check = () => {
      assertAuthority();
      if ((dispatcher?.cancellationStatus?.(row.source, row.messageId) ?? 'clear') !== 'clear') throw new Error('Hook cancellation blocks recovery');
    };
    if ((dispatcher?.cancellationStatus?.(row.source, row.messageId) ?? 'clear') !== 'clear') return;
    assertAuthorized = check;
    if (readHookInput(row.payload)?.reservation?.owner === inboxOwner) return;
    if (deps.readInboxDeliveryReceipt && await reconcileClaimedHookInput(inbox, row, deps.readInboxDeliveryReceipt, assertAuthorized)) return;
    return recoverUnstartedHookInput(inbox, row, inboxOwner, assertAuthorized);
  }

  function inboxAuthority(provider: HookProvider, payload: Extract<HookMessage, { type: 'task.dispatch' }>['payload']): string | undefined {
    const lane = neutralLaneFor(provider);
    if (provider === 'slack') {
      if (!slackInboxBindingConfirmed || !store.get().enabled) return;
      const teams = activeBindings();
      const teamId = payload.source?.teamId ?? (teams.length === 1 ? teams[0].teamId : undefined);
      if (teamId && pendingSlackUnlinks.has(teamId)) return;
      const team = teams.find(b => b.teamId === teamId);
      const principalId = team?.slackUserId ?? (!serverMultiTeam() && binding?.state === 'confirmed' ? binding.slackUserId : null);
      if (principalId) return JSON.stringify(['transport-only', provider, teamId ?? null, principalId]);
      return;
    }
    if (!lane || !lane.config.isEnabled() || lane.awaitingStateSnapshot || lane.bindRequest?.kind === 'revoke') return;
    const feishu = provider === 'feishu' ? feishuLaneIdentityOf(payload.externalKey) : null;
    const discord = provider === 'discord' ? discordLaneIdentityOf(payload.externalKey) : null;
    const group = provider === 'telegram' ? groupLaneOf(payload.externalKey) : null;
    const telegram = provider === 'telegram' ? payload.externalKey.split(':') : null;
    const matched = confirmedLaneBindings(lane).find(b => (!feishu || b.scopeId === feishu.appId && b.principalId === feishu.openId)
      && (!discord || b.scopeId === discord.appId && b.principalId === discord.userId)
      && (!telegram || b.scopeId === telegram[2] && b.principalId === (group?.principalId ?? telegram[3])));
    if (matched?.principalId && matched.scopeId) return matched.bindingId
      ? JSON.stringify([provider, matched.bindingId, matched.scopeId, matched.principalId])
      : JSON.stringify(['transport-only', provider, matched.scopeId, matched.principalId]);
  }

  function inboxTransport(provider: HookProvider): HookTransport | null {
    return provider === 'slack' ? transport : (neutralLaneFor(provider)?.transport ?? null);
  }

  function restoreInbox(provider: HookProvider, send: (m: HookMessage) => boolean): void {
    if (!deps.durableInbox || !accountActive || disposed) return;
    const generation = accountGeneration;
    const source = dispatchId(provider);
    scheduleCancellationSweep(source);
    const connection = inboxTransport(provider);
    trackAccountOp((async () => {
      const inbox = deps.durableInbox!();
      for (let row of await inbox.pending(source, true)) {
        if (disposed || !accountActive || generation !== accountGeneration || inboxTransport(provider) !== connection || dispatchId(provider) !== source) return;
        if (row.authority.startsWith('["transport-only",')) continue;
        const input = readHookInput(row.payload);
        if (!input || input.frame.payload.requestId !== row.messageId || row.authority !== inboxAuthority(provider, input.frame.payload)) continue;
        if (await reconcileHookCancellation(inbox, row,
          () => dispatcher?.cancellationStatus?.(source, row.messageId) ?? 'clear',
          () => dispatcher?.hasActiveRequest?.(source, row.messageId) ?? false,
          () => {
            if (disposed || !accountActive || generation !== accountGeneration || inboxTransport(provider) !== connection
              || dispatchId(provider) !== source || row.authority !== inboxAuthority(provider, input.frame.payload)) throw new Error('Hook inbox authority changed');
          }, () => dispatcher?.hasCancelledTerminal?.(source, row.messageId) ?? false)) continue;
        if (row.phase === 'claimed') {
          const restored = await recoverClaimed(inbox, row, () => {
            if (disposed || !accountActive || generation !== accountGeneration || inboxTransport(provider) !== connection
              || dispatchId(provider) !== source || row.authority !== inboxAuthority(provider, input.frame.payload)) throw new Error('Hook inbox authority changed');
          });
          if (!restored) continue;
          row = restored;
        }
        handleBusinessMessage(provider, input.frame, send, { inbox, row });
      }
    })());
  }

  function handleBusinessMessage(
    expectedProvider: HookProvider,
    msg: HookMessage,
    send: (m: HookMessage) => boolean,
    retained?: { inbox: TaskInboxIngress; row: InboxIngressRecord } | null,
  ): void {
    if (!accountActive) {
      if (msg.type === 'task.dispatch') {
        log.info(
          `task.dispatch rejected after account ingress closed: requestId=${msg.payload.requestId}`,
        );
        send(
          makeTaskAck({
            requestId: msg.payload.requestId,
            result: 'rejected',
            reason: 'disabled',
            sessionId: null,
            queuePosition: null,
          }),
        );
        return;
      }
      log.info(`hook frame dropped after account ingress closed: ${msg.type}`);
      return;
    }
    const lane = neutralLaneFor(expectedProvider);
    const neutralOnly =
      msg.type === 'provider.bind.selection' ||
      msg.type === 'provider.bind.update' ||
      msg.type === 'provider.bind.state' ||
      msg.type === 'provider.prefs.state' ||
      msg.type === 'provider.behavior.state';
    if (expectedProvider === 'feishu' && msg.type === 'tool.response') {
      if (cardReplies.result(msg.payload)) return;
    }
    const slackOnly =
      msg.type === 'bind.state' ||
      msg.type === 'bind.update' ||
      msg.type === 'prefs.state';
    if (
      (expectedProvider === 'slack' && neutralOnly) ||
      (expectedProvider !== 'slack' && slackOnly) ||
      (expectedProvider === 'x' && msg.type === 'tool.response')
    ) {
      log.warn(`${msg.type} dropped on wrong ${expectedProvider} transport`);
      return;
    }
    const transportReady =
      expectedProvider === 'slack'
        ? status === 'connected'
        : lane !== null && lane.status === 'connected' && laneCapabilityReady(lane);
    if (!transportReady) {
      if (msg.type === 'query.request') {
        send(
          makeQueryResponse({
            queryId: msg.payload.queryId,
            kind: msg.payload.kind,
            ok: false,
            error: `${expectedProvider} transport handshake required`,
          }),
        );
      } else if (msg.type === 'task.dispatch') {
        send(
          makeTaskAck({
            requestId: msg.payload.requestId,
            result: 'rejected',
            reason: 'invalid',
            sessionId: null,
            queuePosition: null,
          }),
        );
      }
      log.warn(`${msg.type} dropped before ${expectedProvider} transport handshake`);
      return;
    }
    if (msg.type === 'provider.bind.update' || msg.type === 'provider.bind.state') {
      if (lane !== null) {
        handleProviderBindStatus(lane, msg.payload, msg.type === 'provider.bind.state');
        if (expectedProvider === 'feishu') registerScheduledOfficial((sessionId, directory, link) => {
          const connection = dispatchId('feishu');
          const conversation = () => dispatcher?.boundFeishuConversation?.(connection, sessionId, directory, link);
          const bound = conversation();
          const key = bound?.key;
          const identity = key && feishuLaneIdentityOf(key);
          if (!key || !identity) return;
          const binding = confirmedLaneBindings(lane).find(row =>
            row.scopeId === identity.appId && row.principalId === identity.openId);
          if (!binding?.bindingId) return;
          const route = { channel: 'official' as const, scopeId: identity.appId, respondent: identity.openId,
            bindingId: binding.bindingId, conversation: key, group: key.startsWith('feishu:topic:'),
            companion: store.get().companionBotIds?.feishu ?? null, companionGeneration: store.get().feishuCardGeneration };
          const outbound = feishuOutbound(lane, route);
          const assertCurrent = () => {
            outbound.assertCurrent();
            const live = conversation();
            if (live?.key !== key || live.generation !== bound.generation) throw new Error('CARD_ROUTE_CHANGED');
          };
          const transmit = (frame: HookMessage) => { assertCurrent(); return lane.transport?.send(frame) ?? false; };
          return { route, assertCurrent, botName: binding.scopeName ?? undefined, bindingGeneration: bound.generation, caller: requestId => ({ route, requestId, assertCurrent, apply: (_row, req) => {
            assertCurrent();
            if (!lane.serverFeatures.includes(HOOK_FEATURE_FEISHU_CARDS) ||
                (req.op === 'create' && !lane.serverFeatures.includes(HOOK_FEATURE_FEISHU_BOUND_CARD))) throw new Error('CARD_SCHEDULE_UNSUPPORTED');
            return req.op === 'create' ? cardReplies.createBound(route, req, transmit) : cardRequests.send(req, transmit, true);
          } }), sendText: (text, id, check) => outbound.sendReply(text, id, undefined, check) };
        });
        if (expectedProvider === 'feishu') registerOfficialCardRoute(row => {
          const outbound = feishuOutbound(lane, row.route);
          const checkCards = () => {
            if (!lane.serverFeatures.includes(HOOK_FEATURE_FEISHU_CARDS)) throw new Error('CARD_UNSUPPORTED');
          };
          const assertCurrent = () => { outbound.assertCurrent(); checkCards(); };
          return { requestId: row.requestId, route: row.route, assertCurrent, sendReply(text, key) {
            return outbound.sendReply(text, key, checkCards);
          }, apply: (_state, req) => {
            assertCurrent(); return cardRequests.send(req, frame => lane.transport?.send(frame) ?? false);
          } };
        });
        if (!lane.awaitingStateSnapshot) restoreInbox(expectedProvider, send);
      }
      return;
    }
    if (msg.type === 'bind.state') {
      slackInboxBindingConfirmed = true;
      uncertainCommunicationRemovals.clear();
      const snap = msg.payload.bindings;
      const communications = serverFeatures.includes('slack-communications') ? msg.payload.communications ?? [] : [];
      const grants = new Map(communications.map((e) => [e.teamId, e]));
      const snapIds = new Set([...snap, ...communications].map((e) => e.teamId));
      const next: HookTeamBindingView[] = snap.map((e) => ({
        teamId: e.teamId,
        teamName: e.teamName,
        slackUserId: e.slackUserId,
        slackUserName: e.slackUserName,
        displaced: false,
        communicationsEnabled: grants.get(e.teamId)?.slackUserId === e.slackUserId ? grants.get(e.teamId)?.enabled : undefined,
      }));
      for (const grant of communications) {
        if (!next.some((row) => row.teamId === grant.teamId)) {
          next.push({ ...grant, displaced: true, communicationsEnabled: grant.enabled });
        }
      }
      for (const row of multiBindings) {
        if (!snapIds.has(row.teamId)) next.push({ ...row, displaced: true, communicationsEnabled: undefined });
      }
      multiBindings = next;
      persistBindingsCache();
      notifySlackToolProviderEnabledIfChanged();
      let unlinkAcknowledged = false;
      for (const teamId of pendingSlackUnlinks) {
        if (!snap.some((entry) => entry.teamId === teamId)) {
          pendingSlackUnlinks.delete(teamId);
          unlinkAcknowledged = true;
        }
      }
      if (unlinkAcknowledged) stopSlackIfUnlinked();
      if (autoBindIntent) {
        if (hasRetainedSlackConnection()) {
          autoBindIntent = false;
        } else if (autoBindDefer === null) {
          autoBindDefer = setTimeout(() => {
            autoBindDefer = null;
            if (!autoBindIntent || !store.get().enabled) return;
            if (pendingBind !== null) return;
            if (initiateMultiBind(null)) autoBindIntent = false;
          }, autoBindDeferMs);
          autoBindDefer.unref?.();
        }
      }
      notifyStatus(toView());
      maybeMirrorSlackPrefs();
      log.info(`bind.state: ${snap.length} bindings`);
      return;
    }
    if (msg.type === 'msg.op.result') {
      dispatcher?.onMessageOpResult(msg.payload);
      return;
    }
    if (msg.type === 'tool.response') {
      const table = expectedProvider === 'slack' ? pendingTools : lane?.pendingTools;
      const pending = table?.get(msg.payload.replyTo);
      if (table === undefined || pending === undefined) {
        log.warn(`tool.response for unknown requestId=${msg.payload.replyTo}, dropped (late?)`);
        return;
      }
      table.delete(msg.payload.replyTo);
      clearTimeout(pending.timer);
      if (msg.payload.ok) {
        pending.resolve({ ok: true, result: msg.payload.result });
      } else {
        const err = msg.payload.error ?? {
          code: 'INTERNAL',
          message: 'server returned no error detail',
        };
        pending.resolve({ ok: false, error: { code: err.code, message: err.message } });
      }
      return;
    }
    if (msg.type === 'prefs.state') {
      const view: HookPrefsView = {
        bound: msg.payload.bound,
        prefs: msg.payload.prefs.map((p) => ({ ...p })),
      };
      if (msg.payload.replyTo !== null) {
        const pending = pendingPrefs.get(msg.payload.replyTo);
        if (pending !== undefined) {
          pendingPrefs.delete(msg.payload.replyTo);
          clearTimeout(pending.timer);
          pending.resolve(view);
        }
        return;
      }
      notifyPrefs?.(view);
      return;
    }
    if (msg.type === 'provider.bind.selection') {
      if (lane === null || msg.payload.provider !== lane.config.provider) return;
      if (msg.payload.ok && msg.payload.workingDevice && !lane.awaitingStateSnapshot) {
        const known = confirmedLaneBindings(lane).find((row) => row.bindingId === msg.payload.bindingId);
        if (known) {
          const workingDevice = { ...msg.payload.workingDevice };
          lane.confirmedBindings = lane.confirmedBindings.map((row) => row.bindingId === known.bindingId ? { ...row, workingDevice } : row);
          if (lane.binding?.state === 'confirmed' && lane.binding.bindingId === known.bindingId) lane.binding = { ...lane.binding, workingDevice };
          if (expectedProvider === 'feishu' && known.scopeId && workingDevice.isCurrent &&
            lane.serverFeatures.includes(HOOK_FEATURE_FEISHU_GROUP_SETTINGS)) {
            void syncFeishuApp(known.scopeId);
          }
          notifyStatus(toView());
        }
      }
      const pending = lane.pendingSelection;
      if (pending === null || msg.payload.requestId !== pending.requestId || msg.payload.bindingId !== pending.bindingId) return;
      lane.pendingSelection = null;
      clearTimeout(pending.timer);
      if (msg.payload.ok && confirmedLaneBindings(lane).some((row) => row.bindingId === pending.bindingId
        && row.scopeId === pending.scopeId)) pending.resolve();
      else pending.reject(new Error('Working computer selection failed'));
      return;
    }
    if (msg.type === 'provider.prefs.state') {
      if (lane === null) {
        log.warn(`provider prefs state dropped before ${expectedProvider} transport handshake`);
        return;
      }
      if (msg.payload.provider !== lane.config.provider) {
        log.warn(
          `provider prefs state for ${msg.payload.provider} dropped on ${lane.config.label} lane`,
        );
        return;
      }
      const view: ProviderPrefsView = {
        provider: lane.config.provider,
        bindingId: msg.payload.bindingId,
        scopeId: msg.payload.scopeId,
        bound: msg.payload.bound,
        prefs: msg.payload.prefs.map((pref) => ({ ...pref })),
      };
      if (msg.payload.replyTo !== null) {
        const pending = lane.pendingPrefs.get(msg.payload.replyTo);
        if (pending === undefined) {
          log.warn('provider prefs state for unknown requestId, dropped (late?)');
          return;
        }
        if (msg.payload.bindingId !== pending.bindingId) {
          lane.pendingPrefs.delete(msg.payload.replyTo);
          clearTimeout(pending.timer);
          pending.reject(new HookNotConnectedError(lane.config.provider));
          log.warn('provider prefs state bindingId mismatch, dropped');
          return;
        }
        const currentBindingId = confirmedLaneBindings(lane).find((row) => row.bindingId === pending.bindingId)?.bindingId ?? null;
        if (msg.payload.bindingId !== currentBindingId) {
          lane.pendingPrefs.delete(msg.payload.replyTo);
          clearTimeout(pending.timer);
          pending.reject(new HookNotConnectedError(lane.config.provider));
          log.warn('provider prefs reply for a superseded binding, dropped');
          return;
        }
        lane.pendingPrefs.delete(msg.payload.replyTo);
        clearTimeout(pending.timer);
        pending.resolve(view);
        return;
      }
      const currentBindingId = confirmedLaneBindings(lane).find((row) => row.bindingId === msg.payload.bindingId)?.bindingId ?? null;
      if (msg.payload.bindingId !== currentBindingId) {
        log.warn('stale provider prefs push for a different binding, dropped');
        return;
      }
      if (storeMultiBindReady(lane) && confirmedLaneBindings(lane)[0]?.bindingId !== msg.payload.bindingId) return;
      deps.notifyProviderPrefs?.(view);
      return;
    }
    if (msg.type === 'provider.behavior.state') {
      if (
        lane === null ||
        lane.config.provider !== 'telegram' ||
        msg.payload.provider !== 'telegram' ||
        !lane.serverFeatures.includes(HOOK_FEATURE_PROVIDER_BEHAVIOR)
      ) {
        log.warn(`provider behavior state dropped on ${expectedProvider} lane`);
        return;
      }
      const currentBindingId = lane.binding?.state === 'confirmed' ? lane.binding.bindingId : null;
      if (msg.payload.replyTo !== null) {
        const pending = lane.pendingBehavior.get(msg.payload.replyTo);
        if (pending === undefined) {
          log.warn('provider behavior state for unknown requestId, dropped (late?)');
          return;
        }
        lane.pendingBehavior.delete(msg.payload.replyTo);
        clearTimeout(pending.timer);
        if (
          msg.payload.bindingId !== pending.bindingId ||
          msg.payload.bindingId !== currentBindingId
        ) {
          pending.reject(new HookNotConnectedError('telegram'));
          log.warn('provider behavior state bindingId mismatch, dropped');
          return;
        }
        try {
          pending.assertRequest?.();
        } catch {
          pending.reject(new HookNotConnectedError('telegram'));
          return;
        }
        const view = telegramBehaviorView(msg.payload);
        adoptTelegramEmojiReactions(view.emojiReactions, view.bindingId);
        pending.resolve(view);
        notifyTelegramBehavior?.(view);
        return;
      }
      if (msg.payload.bindingId !== currentBindingId) {
        log.warn('stale provider behavior push for a different binding, dropped');
        return;
      }
      const pushedView = telegramBehaviorView(msg.payload);
      adoptTelegramEmojiReactions(pushedView.emojiReactions, pushedView.bindingId);
      notifyTelegramBehavior?.(pushedView);
      return;
    }
    if (msg.type === 'bind.update') {
      if (serverMultiTeam()) {
        handleMultiBindUpdate(msg.payload);
        deps.onSlackBindUpdate?.(msg.payload);
        log.info(`bind.update(multi): ${msg.payload.state}`);
        return;
      }
      slackInboxBindingConfirmed = msg.payload.state === 'confirmed';
      const authorizeUrl = msg.payload.authorizeUrl ?? null;
      binding = {
        state: msg.payload.state,
        slackUserId: msg.payload.slackUserId,
        slackUserName: msg.payload.slackUserName,
        message: msg.payload.message,
        authorizeUrl,
        reason: msg.payload.reason ?? null,
        installUrl: msg.payload.installUrl ?? null,
        teamName: msg.payload.teamName ?? null,
      };
      notifySlackToolProviderEnabledIfChanged();
      if (msg.payload.state !== 'pending') {
        clearBindWatchdog();
      } else if (bindWatchdog === null) {
        armBindWatchdog();
      }
      const awaitingInstall =
        msg.payload.state === 'failed' &&
        (msg.payload.reason ?? null) === HOOK_BIND_REASON_NOT_INSTALLED;
      if (awaitingInstall && store.get().enabled) {
        if (installWatchdog === null) armInstallWatchdog();
      } else {
        clearInstallWatchdog();
      }
      if (msg.payload.state === 'pending' && authorizeUrl !== null && openAuthorizeOnNextPending) {
        openAuthorizeOnNextPending = false;
        try {
          openExternalUrl?.(authorizeUrl);
        } catch (err) {
          log.warn(`openExternal(authorizeUrl) failed: ${String(err)}`);
        }
      }
      if (autoBindIntent) {
        if (msg.payload.state === 'none' || msg.payload.state === 'pending') {
          if (initiateBind()) {
            autoBindIntent = false;
            return;
          }
          log.info(
            'bind.start send failed mid-frame, keeping auto-bind intent for reconnect replay',
          );
          notifyStatus(toView());
          return;
        }
        autoBindIntent = false;
      }
      const autoDisable =
        msg.payload.state === 'revoked' ||
        msg.payload.state === 'denied' ||
        msg.payload.state === 'expired' ||
        msg.payload.state === 'none' ||
        (msg.payload.state === 'failed' && !awaitingInstall);
      if (autoDisable && store.get().enabled) {
        autoBindIntent = false;
        store.setEnabled(false);
        stopSlack();
        log.info(`slack hook auto-disabled on bind.update=${msg.payload.state}`);
      }
      notifyStatus(toView());
      if (msg.payload.state === 'confirmed') maybeMirrorSlackPrefs();
      log.info(`bind.update: ${msg.payload.state}`);
      return;
    }
    if (msg.type === 'query.request') {
      log.info(`query.request received: kind=${msg.payload.kind} queryId=${msg.payload.queryId}`);
      if (expectedProvider === 'feishu') {
        const recipient = msg.payload.recipient;
        const binding = lane && recipient ? confirmedLaneBindings(lane).find((row) => row.scopeId === recipient.scopeId && row.principalId === recipient.principalId) : null;
        if (
          recipient === undefined ||
          lane === null ||
          lane.awaitingStateSnapshot ||
          binding?.state !== 'confirmed' ||
          binding.scopeId !== recipient.scopeId ||
          binding.principalId !== recipient.principalId
        ) {
          log.warn(`query.request rejected: not for the confirmed Feishu binding (kind=${msg.payload.kind})`);
          send(
            makeQueryResponse({
              queryId: msg.payload.queryId,
              kind: msg.payload.kind,
              ok: false,
              error: 'query is not for the confirmed binding',
            }),
          );
          return;
        }
      }
      if (msg.payload.kind === 'feishu-group-decision') {
        const scopeId = msg.payload.recipient?.scopeId;
        if (expectedProvider !== 'feishu' || !lane?.serverFeatures.includes(HOOK_FEATURE_FEISHU_GROUP_SETTINGS) || !scopeId) return;
        const settings = store.get().feishuGroupSettings?.[scopeId];
        send(makeQueryResponse({
          queryId: msg.payload.queryId, kind: msg.payload.kind, error: null, ok: true,
          feishuGroupDecision: decideFeishuGroupMessage(settings, msg.payload.feishuGroup),
        }));
        return;
      }
      const admittedGeneration = accountGeneration;
      trackAccountOp(
        buildQueryResponse(
          {
            listWorkspaces: async () => {
              await syncProjectWorkspaces?.();
              const config = store.get();
              return {
                workspaces: [...new Set([HOOK_CHAT_WORKSPACE_ALIAS, ...Object.keys(config.workspaces)])],
                ...(expectedProvider === 'slack' && config.companionBotIds?.slack ? { replyTarget: 'companion' as const } : {}),
              };
            },
            listAgentModels: () => listAgentModels?.() ?? [],
            listSessions: () =>
              (
                lane !== null
                  ? lane.config.helloFeatures.includes(HOOK_FEATURE_SESSION_PICKER) &&
                    lane.serverFeatures.includes(HOOK_FEATURE_SESSION_PICKER)
                  : serverFeatures.includes(HOOK_FEATURE_SESSION_PICKER)
              )
                ? (listRecentSessions?.() ?? [])
                : Promise.reject(new Error('session-picker-v1 was not negotiated')),
            createSession: (request) => {
              if (
                expectedProvider !== 'telegram' ||
                lane === null ||
                !lane.serverFeatures.includes(HOOK_FEATURE_SESSION_NEW) ||
                !dispatcher
              ) {
                return Promise.reject(new Error('session-new-v1 was not negotiated'));
              }
              return dispatcher.createSession(dispatchId('telegram'), request);
            },
          },
          msg.payload,
        ).then((response) => {
          if (!accountActive || admittedGeneration !== accountGeneration) return;
          send(makeQueryResponse(response));
        }),
      );
      return;
    }
    if (msg.type === 'x.media.result') {
      if (expectedProvider !== 'x' || lane?.serverFeatures.includes(HOOK_FEATURE_X_MEDIA_RELAY) !== true) {
        log.warn('x.media.result ignored without negotiated X media relay capability');
        return;
      }
      dispatcher?.handleXMediaResult(dispatchId('x'), msg.payload);
      return;
    }
    if (msg.type === 'turn.delivery') {
      if (
        expectedProvider !== 'x' ||
        lane?.serverFeatures.includes(HOOK_FEATURE_TURN_DELIVERY) !== true
      ) {
        log.warn('turn.delivery ignored without negotiated X delivery ACK capability');
        return;
      }
      if (dispatcher) {
        dispatcher.handleTurnDelivery(dispatchId('x'), msg.payload);
      } else {
        log.warn('turn.delivery ignored (no dispatcher)');
      }
      return;
    }
    if (msg.type === 'task.cancel') {
      log.info(`task.cancel received: requestId=${msg.payload.requestId}`);
      if (dispatcher) {
        const source = dispatchId(expectedProvider);
        const requestId = msg.payload.requestId;
        scheduleCancellationSweep(source, requestId);
        const candidate = cachedHookQueueTarget(source, requestId);
        const cached = candidate && deps.hasQueuedInput?.(candidate.sessionId, candidate.clientId) ? candidate : undefined;
        const retaining = retainingRequests.has(retainingKey(source, requestId));
        if (dispatcher.hasActiveRequest?.(source, requestId) || retaining || cached || !deps.durableInbox || !dispatcher.fenceCancellation) {
          dispatcher.cancel(source, requestId, retaining || !!cached);
          if (deps.durableInbox && dispatcher.cancellationStatus?.(source, requestId) !== 'clear') {
            resolveInactiveCancellation(expectedProvider, source, requestId, true);
          }
        } else {
          resolveInactiveCancellation(expectedProvider, source, requestId);
        }
      } else {
        log.warn('task.cancel ignored (no dispatcher)');
      }
      return;
    }
    if (msg.type === 'session.archive') {
      if (dispatcher) {
        const provider = providerForExternalKey(msg.payload.externalKey);
        if (provider !== expectedProvider || (lane !== null && !laneCapabilityReady(lane))) {
          log.warn(
            `session.archive ignored for unsupported or mismatched provider: ${provider ?? 'unknown'}`,
          );
          return;
        }
        dispatcher.handleSessionArchive(dispatchId(provider), msg.payload.externalKey);
      } else {
        log.warn('session.archive ignored (no dispatcher)');
      }
      return;
    }
    if (msg.type === 'interaction.decision') {
      log.info(
        `interaction.decision received: interactionId=${msg.payload.interactionId} button=${msg.payload.buttonId}`,
      );
      if (dispatcher) {
        dispatcher.handleInteractionDecision(dispatchId(expectedProvider), msg.payload);
      } else {
        log.warn('interaction.decision ignored (no dispatcher)');
      }
      return;
    }
    const cardsReady = () => expectedProvider === 'feishu' && lane?.status === 'connected' &&
      laneCapabilityReady(lane) && !lane.awaitingStateSnapshot && lane.serverFeatures.includes(HOOK_FEATURE_FEISHU_CARDS);
    if (msg.type === 'feishu.card.result') {
      if (cardsReady()) cardRequests.result(msg.payload);
      return;
    }
    if (msg.type === 'feishu.card.submit') {
      if (!cardsReady() || !lane) return;
      const p = msg.payload;
      void receiveTaskCard(p, row => cardsReady() && row.route.channel === 'official' && row.requestId === p.requestId &&
        row.route.scopeId === p.scopeId && row.route.bindingId === p.bindingId &&
        row.route.companionGeneration === store.get().feishuCardGeneration && row.route.companion === (store.get().companionBotIds?.feishu ?? null) &&
        confirmedLaneBindings(lane).some(b => b.bindingId === p.bindingId && b.scopeId === p.scopeId && b.principalId === row.route.respondent))
        .then(outcome => {
          if (cardsReady()) send(makeFeishuCardReceipt({ cardId: p.cardId, revision: p.revision, requestId: p.requestId,
            submissionId: p.submissionId, ...outcome }));
        }).catch(() => { });
      return;
    }
    if (msg.type === 'task.dispatch') {
      const provider = providerForTaskDispatch(msg.payload);
      const telegramGroupLane =
        provider === 'telegram' ? groupLaneOf(msg.payload.externalKey) : null;
      const telegramGroupPrincipalMismatch =
        telegramGroupLane !== null &&
        (lane?.binding?.state !== 'confirmed' ||
          lane.binding.principalId !== telegramGroupLane.principalId);
      const feishuLane =
        provider === 'feishu' ? feishuLaneIdentityOf(msg.payload.externalKey) : null;
      const feishuBindingMismatch =
        provider === 'feishu' &&
        (feishuLane === null ||
          lane === null ||
          lane.awaitingStateSnapshot ||
          !confirmedLaneBindings(lane).some((row) => row.scopeId === feishuLane.appId && row.principalId === feishuLane.openId));
      const discordIdentity =
        provider === 'discord' ? discordLaneIdentityOf(msg.payload.externalKey) : null;
      const discordBindingMismatch =
        provider === 'discord' &&
        (discordIdentity === null ||
          lane === null ||
          lane.awaitingStateSnapshot ||
          lane.binding?.state !== 'confirmed' ||
          lane.binding.scopeId !== discordIdentity.appId ||
          lane.binding.principalId !== discordIdentity.userId);
      const wecomIdentity =
        provider === 'wecom' ? wecomLaneIdentityOf(msg.payload.externalKey) : null;
      const wecomBindingMismatch =
        provider === 'wecom' &&
        (wecomIdentity === null ||
          lane === null ||
          lane.awaitingStateSnapshot ||
          lane.binding?.state !== 'confirmed' ||
          lane.binding.scopeId !== wecomIdentity.botId ||
          lane.binding.principalId !== wecomIdentity.userId);
      const dingtalkIdentity =
        provider === 'dingtalk' ? dingtalkLaneIdentityOf(msg.payload.externalKey) : null;
      const dingtalkBindingMismatch =
        provider === 'dingtalk' &&
        (dingtalkIdentity === null ||
          lane === null ||
          lane.awaitingStateSnapshot ||
          lane.binding?.state !== 'confirmed' ||
          lane.binding.scopeId !== dingtalkIdentity.scopeId ||
          lane.binding.principalId !== dingtalkIdentity.staffId);
      log.info(
        `task.dispatch received: requestId=${msg.payload.requestId} provider=${provider ?? 'unknown'} sessionId=${msg.payload.sessionId ?? '(new/bound)'}`,
      );
      if (
        provider !== expectedProvider ||
        (lane !== null && !laneCapabilityReady(lane)) ||
        telegramGroupPrincipalMismatch ||
        feishuBindingMismatch ||
        discordBindingMismatch ||
        wecomBindingMismatch ||
        dingtalkBindingMismatch
      ) {
        log.warn(
          `task.dispatch rejected for unsupported or mismatched provider: requestId=${msg.payload.requestId}`,
        );
        send(
          makeTaskAck({
            requestId: msg.payload.requestId,
            result: 'rejected',
            reason: 'invalid',
            sessionId: null,
            queuePosition: null,
          }),
        );
        return;
      }
      const group = msg.payload.source?.feishuGroup;
      if (feishuLane && lane?.serverFeatures.includes(HOOK_FEATURE_FEISHU_GROUP_SETTINGS) &&
        group?.chatId === feishuLane.chatId && group.chatMode !== null) {
        try {
          store.observeFeishuGroup?.(feishuLane.appId, feishuLane.openId, group, msg.payload.source?.channelName);
        } catch {
          log.warn('Could not save the local Feishu group');
        }
      }
      if (dispatcher) {
        const authority = inboxAuthority(provider, msg.payload);
        const generation = accountGeneration;
        const source = dispatchId(provider);
        const assertAuthorized = () => {
          if (disposed || !accountActive || generation !== accountGeneration || source !== dispatchId(provider)
            || !authority || authority !== inboxAuthority(provider, msg.payload)) throw new Error('Hook inbox authority changed');
        };
        if (deps.durableInbox && retained === undefined) {
          const connection = inboxTransport(provider);
          const key = retainingKey(source, msg.payload.requestId);
          if (authority) retainingRequests.set(key, (retainingRequests.get(key) ?? 0) + 1);
          trackAccountOp((async () => {
            const inbox = deps.durableInbox!();
            if (!authority) {
              const existing = await inbox.read(source, msg.payload.requestId);
              if (disposed || !accountActive || generation !== accountGeneration || source !== dispatchId(provider)
                || inboxTransport(provider) !== connection) return;
              if (existing) return;
              if (!inboxAuthority(provider, msg.payload)) {
                handleBusinessMessage(provider, msg, send, null);
              } else handleBusinessMessage(provider, msg, send);
              return;
            }
            assertAuthorized();
            let row = await inbox.retain(source, msg.payload.requestId, authority, serializeHookInput(msg));
            assertAuthorized();
            if (inboxTransport(provider) !== connection) return;
            if (await reconcileHookCancellation(inbox, row,
              () => dispatcher.cancellationStatus?.(source, msg.payload.requestId) ?? 'clear',
              () => dispatcher.hasActiveRequest?.(source, msg.payload.requestId) ?? false,
              assertAuthorized, () => dispatcher.hasCancelledTerminal?.(source, msg.payload.requestId) ?? false)) return;
            const input = readHookInput(row.payload);
            if (row.phase === 'pending' && (!input || input.frame.payload.requestId !== row.messageId)) throw new Error('Invalid stored Hook input');
            if (row.authority.startsWith('["transport-only",') && input && !isDeepStrictEqual(input.frame.payload, msg.payload)) return;
            if (row.phase === 'claimed') row = await recoverClaimed(inbox, row, assertAuthorized) ?? row;
            handleBusinessMessage(provider, input?.frame ?? msg, send, { inbox, row });
          })().finally(() => {
            if (!authority) return;
            const remaining = (retainingRequests.get(key) ?? 1) - 1;
            if (remaining > 0) retainingRequests.set(key, remaining);
            else retainingRequests.delete(key);
          }));
          return;
        }
        if (retained && (retained.row.authority !== authority || retained.row.source !== source || retained.row.messageId !== msg.payload.requestId)) return;
        const input = retained ? readHookInput(retained.row.payload) : undefined;
        const ticket = retained ? hookInboxTicket(retained.inbox, retained.row, input, assertAuthorized, inboxOwner) : undefined;
        let cardCaller: CardCaller | undefined;
        let sendQuestionReply: ((text: string, key: string) => Promise<void>) | undefined;
        if (provider === 'feishu' && feishuLane && lane) {
          const identity = feishuLane;
          const bound = confirmedLaneBindings(lane).find(b => b.scopeId === identity.appId && b.principalId === identity.openId);
          if (bound?.bindingId) {
            const companion = store.get().companionBotIds?.feishu ?? null;
            const companionGeneration = store.get().feishuCardGeneration;
            const route = { channel: 'official' as const, scopeId: identity.appId,
              respondent: identity.openId, conversation: msg.payload.externalKey, bindingId: bound.bindingId,
              group: msg.payload.externalKey.startsWith('feishu:topic:'), companion, companionGeneration };
            const outbound = feishuOutbound(lane, route);
            if (lane.serverFeatures.includes(FEISHU_CARD_REPLY_FEATURE)) sendQuestionReply = outbound.sendReply;
            const assertCurrent = () => { outbound.assertCurrent(); if (!cardsReady()) throw new Error('CARD_UNSUPPORTED'); };
            if (cardsReady()) cardCaller = { requestId: msg.payload.requestId, route, assertCurrent,
              apply: (_row, req) => { assertCurrent(); return cardRequests.send(req, send); },
            };
          }
        }
        if (ticket) {
          const payload = input?.target
            ? { ...msg.payload, sessionId: input.target.sessionId } : msg.payload;
          dispatcher.handleDispatch(source, payload, send, cardCaller, sendQuestionReply, ticket);
        } else dispatcher.handleDispatch(source, msg.payload, send, cardCaller, sendQuestionReply);
        return;
      }
      log.info(`dispatch received (requestId=${msg.payload.requestId}) — no dispatcher, rejecting`);
      send(
        makeTaskAck({
          requestId: msg.payload.requestId,
          result: 'rejected',
          reason: 'disabled',
          sessionId: null,
          queuePosition: null,
        }),
      );
      return;
    }
    if (msg.type === 'group.message') {
      if (msg.payload.provider !== expectedProvider) {
        log.warn(
          `group.message ignored: provider=${msg.payload.provider} on ${expectedProvider} transport`,
        );
        return;
      }
      const ownerId = telegramGroupMessageOwner(
        msg.payload,
        lane?.config.provider === 'telegram' ? lane.binding : null,
        lane?.serverFeatures.includes(HOOK_FEATURE_GROUP_RELAY_RECIPIENT) === true,
      );
      trackAccountOp(
        (async () => {
          if (ownerId === null) {
            log.warn('group.message ignored: Telegram binding principal is unavailable');
            return;
          }
          await recordGroupMessage(msg.payload, ownerId);
        })().catch((err) => log.warn(`group window record failed: ${String(err)}`)),
      );
      return;
    }
    log.warn(`unexpected message type=${msg.type}, ignored`);
  }

  function stopSlack(): void {
    slackInboxBindingConfirmed = false;
    clearBindWatchdog();
    clearInstallWatchdog();
    clearAutoBindDefer();
    pendingSlackUnlinks.clear();
    uncertainCommunicationRemovals.clear();
    if (transport === null) return;
    const t = transport;
    transport = null;
    status = null;
    lastError = null;
    dispatcher?.onDisconnected(dispatchId('slack'));
    drainPendingPrefs();
    drainPendingTools();
    t.dispose();
  }

  function invalidateLaneBindAttempt(lane: NeutralProviderLane, reconnecting = false): void {
    lane.openRequestId = null;
    lane.bindRequest = null;
    const current = lane.binding;
    if (reconnecting && lane.localFeishuAttemptId !== null && current?.attemptId === lane.localFeishuAttemptId
        && (current.state === 'pending' || current.state === 'awaiting_confirmation')
        && current.expiresAt !== null && current.expiresAt > Date.now()) {
      lane.binding = { ...current, connectUrl: null, bindCode: null, remediationUrl: null,
        actions: current.actions.filter(action => action === 'cancel') };
      return;
    }
    lane.localFeishuAttemptId = null;
    clearLaneBindWatchdog(lane);
    const bindCodeOnly = usesBindCodeOnlyBinding(lane.config.provider);
    if ((storeMultiBindReady(lane) || bindCodeOnly || (lane.config.provider === 'feishu' && explicitFeishuBinding))
        && current !== null && isProviderAttemptState(current.state)) {
      const retainedId = reconnecting && bindCodeOnly && (current.state === 'pending' || current.state === 'awaiting_confirmation' ||
        current.reason === 'connection-changed') ? current.attemptId : null;
      lane.binding = { ...current, state: 'failed', attemptId: retainedId, connectUrl: null,
        bindCode: null, expiresAt: null, reason: 'connection-changed', actions: ['retry'] };
    }
  }

  function stopLane(lane: NeutralProviderLane): void {
    invalidateLaneBindAttempt(lane);
    lane.awaitingStateSnapshot = false;
    const t = lane.transport;
    lane.transport = null;
    lane.status = null;
    lane.lastError = null;
    dispatcher?.onDisconnected(dispatchId(lane.config.provider));
    lane.serverFeatures = [];
    lane.serverWelcomeReceived = false;
    drainLanePendingRequests(lane);
    drainLanePendingBehavior(lane);
    t?.dispose();
  }

  function stopAll(): void {
    stopSlack();
    for (const lane of lanes) stopLane(lane);
  }

  function connectSlackDispatcher(t: HookTransport) {
    const features = serverFeatures;
    const upload = t.sendBinary && features.includes(ATTACHMENT_UPLOAD_FEATURE)
      ? connectionUpload('slack', t, () => transport === t && features === serverFeatures
        && status === 'connected' && store.get().enabled, pendingTools)
      : undefined;
    dispatcher?.onConnected(dispatchId('slack'), (m) => t.send(m), features, ...(upload ? [upload] as const : []));
  }

  function startSlack(): void {
    if (
      !accountActive ||
      disposed ||
      !isAvailable() ||
      !store.get().enabled ||
      transport !== null
    ) {
      return;
    }
    serverWelcomeReceived = false;
    let created: HookTransport | null = null;
    created = createTransport({
      url: store.effectiveUrl(),
      getAuthToken,
      refreshAuthToken,
      buildHello: () => buildHello(SLACK_HELLO_FEATURES, true),
      onMessage: (msg, send) => {
        if (created === null || (transport !== created && accountActive && !disposed)) return;
        handleBusinessMessage('slack', msg, send);
      },
      onWelcome: (payload) => {
        if (created === null || transport !== created) return;
        serverFeatures = [...payload.features];
        serverWelcomeReceived = true;
        slackInboxBindingConfirmed = false;
        if (status === 'connected') connectSlackDispatcher(created);
        if (serverFeatures.includes(HOOK_FEATURE_LIFECYCLE_ANNOUNCEMENT)) {
          created.send(
            makeLifecyclePreference({
              enabled: lifecycleAnnouncementEnabled(),
            }),
          );
        }
        if (!serverMultiTeam()) {
          pendingBind = null;
          if (multiBindings.length > 0) {
            multiBindings = [];
            persistBindingsCache();
          }
        }
        notifySlackToolProviderEnabledIfChanged();
        notifyStatus(toView());
      },
      onStatus: (s, err) => {
        if (created === null || transport !== created) return;
        if (s === 'connected' && !hasRuntimeAdmission()) return;
        status = s;
        lastError = err;
        if (s !== 'connected') {
          serverWelcomeReceived = false;
          slackInboxBindingConfirmed = false;
          dispatcher?.onDisconnected(dispatchId('slack'));
          drainPendingPrefs();
          drainPendingTools();
        }
        if (s === 'connected') {
          const t = created;
          connectSlackDispatcher(t);
          scheduleCancellationSweep(dispatchId('slack'));
        }
        notifyStatus(toView());
      },
      log,
    });
    transport = created;
    status = 'connecting';
  }

  function startLane(lane: NeutralProviderLane): void {
    if (
      !accountActive ||
      disposed ||
      !isAvailable() ||
      !lane.config.isEnabled() ||
      lane.transport !== null
    ) {
      return;
    }
    const { provider, label } = lane.config;
    const url = lane.config.getUrl().trim();
    if (url.length === 0) {
      lane.serverFeatures = [];
      lane.serverWelcomeReceived = true;
      lane.status = 'error';
      lane.lastError = lane.config.notConfiguredError;
      notifyStatus(toView());
      return;
    }
    lane.serverWelcomeReceived = false;
    let created: HookTransport | null = null;
    created = createTransport({
      url,
      getAuthToken,
      refreshAuthToken,
      buildHello: () => buildHello(lane.config.helloFeatures, false, lane.config.provider),
      ...(onProviderIdentityRejected && {
        onIdentityRejected(failure) {
          if (created === null || lane.transport !== created) return;
          if (provider === 'feishu' && explicitFeishuBinding) invalidateLaneBindAttempt(lane);
          onProviderIdentityRejected(provider, failure);
        },
      }),
      onMessage: (msg, send) => {
        if (created === null || (lane.transport !== created && accountActive && !disposed)) return;
        handleBusinessMessage(provider, msg, send);
      },
      onWelcome: (payload) => {
        if (created === null || lane.transport !== created) return;
        const hasRequiredFeatures = lane.config.requiredFeatures.every(feature => payload.features.includes(feature));
        const lostFeishuMultiBind = storeMultiBindReady(lane) &&
          ![HOOK_FEATURE_FEISHU_STORE_MULTI_BIND, HOOK_FEATURE_FEISHU_MULTI_APP].some(feature => payload.features.includes(feature));
        const lostFeishuApplicationScope = lane.localFeishuAttemptId !== null && multiAppReady(lane)
          && !payload.features.includes(HOOK_FEATURE_FEISHU_MULTI_APP);
        if (((storeMultiBindReady(lane) || lane.localFeishuAttemptId !== null) && !hasRequiredFeatures)
          || lostFeishuMultiBind || lostFeishuApplicationScope) {
          invalidateLaneBindAttempt(lane);
        }
        if (!payload.features.includes(HOOK_FEATURE_FEISHU_MULTI_APP)) lane.applications = [];
        lane.serverFeatures = [...payload.features];
        lane.serverWelcomeReceived = true;
        const supported = laneCapabilityReady(lane);
        lane.awaitingStateSnapshot = supported;
        lane.snapshotChanges.clear();
        if (!supported) {
          lane.openRequestId = null;
          lane.bindRequest = null;
          clearLaneBindWatchdog(lane);
          drainLanePendingRequests(lane);
          drainLanePendingBehavior(lane);
          dispatcher?.onDisconnected(dispatchId(provider));
          log.warn(
            `${label} provider unavailable because ${label} service capability negotiation failed`,
          );
        } else if (lane.status === 'connected') {
          const t = created;
          const upload = uploadFor(lane, t, deps);
          dispatcher?.onConnected(dispatchId(provider), (m) => t.send(m), lane.serverFeatures, ...(upload ? [upload] as const : []));
          scheduleCancellationSweep(dispatchId(provider));
          if (provider === 'telegram') primeTelegramEmojiReactions();
        }
        notifyStatus(toView());
      },
      onStatus: (s, err) => {
        if (created === null || lane.transport !== created) return;
        const admitted = hasRuntimeAdmission();
        if (!admitted && s === 'connected') return;
        const bindCodeOnly = usesBindCodeOnlyBinding(provider);
        if (admitted && s !== 'connected' && (storeMultiBindReady(lane) || bindCodeOnly || (provider === 'feishu' && explicitFeishuBinding))) {
          invalidateLaneBindAttempt(lane, bindCodeOnly || s === 'connecting' || s === 'error');
        }
        lane.status = s;
        lane.lastError = err;
        if (s !== 'connected' || !laneCapabilityReady(lane)) {
          dispatcher?.onDisconnected(dispatchId(provider));
          drainLanePendingRequests(lane);
          drainLanePendingBehavior(lane);
        }
        if (s === 'connected' && laneCapabilityReady(lane)) {
          const t = created;
          const upload = uploadFor(lane, t, deps);
          dispatcher?.onConnected(dispatchId(provider), (m) => t.send(m), lane.serverFeatures, ...(upload ? [upload] as const : []));
          scheduleCancellationSweep(dispatchId(provider));
          if (provider === 'telegram') primeTelegramEmojiReactions();
        }
        notifyStatus(toView());
      },
      log,
    });
    lane.transport = created;
    lane.status = 'connecting';
    lane.lastError = null;
  }

  function startEnabledProviders(): void {
    if (!accountActive || disposed) return;
    if (store.get().enabled) startSlack();
    for (const lane of lanes) {
      if (lane.config.isEnabled()) startLane(lane);
    }
  }

  const manager: HookControlManager = {
    sync() {
      stopAll();
      startEnabledProviders();
      notifySlackToolProviderEnabledIfChanged();
      notifyStatus(toView());
    },
    snapshot: () => toView(),
    setLifecycleAnnouncement(enabled) {
      store.setLifecycleAnnouncementOverride(enabled);
      if (
        transport !== null &&
        status === 'connected' &&
        serverWelcomeReceived &&
        serverFeatures.includes(HOOK_FEATURE_LIFECYCLE_ANNOUNCEMENT)
      ) {
        const sent = transport.send(makeLifecyclePreference({ enabled }));
        if (!sent) {
          log.warn('lifecycle preference send failed; reconnecting to resync persisted value');
          stopSlack();
          startSlack();
        }
      }
      notifyStatus(toView());
    },
    refreshHello() {
      let attempted = false;
      let sent = true;
      if (transport !== null && status === 'connected') {
        attempted = true;
        sent = transport.send(makeHello(buildHello(SLACK_HELLO_FEATURES, true))) && sent;
      }
      for (const lane of lanes) {
        if (lane.transport !== null && lane.status === 'connected') {
          attempted = true;
          sent =
            lane.transport.send(
              makeHello(buildHello(lane.config.helloFeatures, false, lane.config.provider)),
            ) && sent;
        }
      }
      return attempted && sent;
    },
    bindStart() {
      return initiateBind();
    },
    armAutoBind() {
      autoBindIntent = true;
      if (binding !== null && binding.state !== 'confirmed') binding = null;
      pendingBind = null;
    },
    bindRevoke() {
      if (transport === null || status !== 'connected') return false;
      return transport.send(makeBindRevoke());
    },
    addBinding() {
      if (!serverMultiTeam()) return false;
      if (pendingBind?.state === 'pending') return true;
      return initiateMultiBind(null);
    },
    rebindTeam(teamId) {
      if (!serverMultiTeam()) return false;
      return initiateMultiBind(teamId);
    },
    revokeTeam(teamId, assertCurrent, onCommitted) {
      const strict = onCommitted !== undefined;
      assertCurrent?.();
      const idx = multiBindings.findIndex((b) => b.teamId === teamId);
      if (idx < 0) return true;
      let dispatched = false;
      const uncertain = () => createIpcError('RESULT_UNKNOWN', 'The official Hook did not confirm the team update');
      if (strict && (pendingSlackUnlinks.has(teamId) || uncertainCommunicationRemovals.has(teamId))) throw uncertain();
      const target = multiBindings[idx];
      const remove = (stopIfUnlinked: boolean, notifyTools: boolean) => {
        const next = multiBindings.filter(row => row.teamId !== teamId || (target.displaced &&
          (!row.displaced || row.slackUserId !== target.slackUserId)));
        const commit = () => {
          if (strict) persistBindingsCache(next, true);
          multiBindings = next;
          if (!strict) persistBindingsCache();
          onCommitted?.();
          if (strict) assertCurrent?.();
          if (notifyTools) notifySlackToolProviderEnabledIfChanged();
          if (stopIfUnlinked) stopSlackIfUnlinked();
          if (strict) assertCurrent?.();
          notifyStatus(toView());
          return true;
        };
        if (!strict) return commit();
        try {
          assertCurrent?.();
          if (!assertCurrent || !store.withWriteAdmission) throw createIpcError('PRECONDITION_FAILED', 'Official Hook writer unavailable');
          return store.withWriteAdmission(assertCurrent, commit);
        } catch (error) { if (dispatched) throw uncertain(); throw error; }
      };
      if (target.displaced && serverFeatures.includes('slack-communications')) {
        return this.callSlackTool('communications.remove', {}, teamId, () => { dispatched = true; }).then(result => {
          if (strict && dispatched && (!result.ok && ['TIMEOUT', 'HOOK_NOT_CONNECTED'].includes(result.error.code))) {
            uncertainCommunicationRemovals.add(teamId);
            throw uncertain();
          }
          if (strict && dispatched && (result.ok || result.error.code === 'NOT_BOUND')) uncertainCommunicationRemovals.add(teamId);
          assertCurrent?.();
          if (!result.ok && result.error.code !== 'NOT_BOUND') return false;
          const removed = remove(true, true);
          uncertainCommunicationRemovals.delete(teamId);
          return removed;
        });
      }
      if (target.displaced) return remove(true, false);
      if (!serverMultiTeam() || transport === null || status !== 'connected') return false;
      if (!transport.send(makeBindRevoke({ teamId }))) return false;
      dispatched = true;
      pendingSlackUnlinks.add(teamId);
      return remove(false, true);
    },
    cancelPendingBind() {
      clearBindWatchdog();
      clearInstallWatchdog();
      clearAutoBindDefer();
      autoBindIntent = false;
      openAuthorizeOnNextPending = false;
      const hadPending = pendingBind !== null;
      pendingBind = null;
      if (serverMultiTeam() && transport !== null && status === 'connected' && hadPending) {
        transport.send(makeBindRevoke({ pendingOnly: true }));
      }
      notifyStatus(toView());
      return true;
    },
    async setSlackCommunications(teamId, enabled, assertRequest) {
      if (!serverFeatures.includes('slack-communications')) {
        return { ok: false, error: { code: 'SERVER_TOO_OLD', message: 'Slack server does not support device communications' } };
      }
      const target = multiBindings.find((b) => b.teamId === teamId);
      if (!target) return { ok: false, error: { code: 'NOT_BOUND', message: 'Unknown Slack workspace' } };
      const pendingBefore = pendingBind;
      if (pendingBefore?.state === 'pending') {
        return { ok: false, error: { code: 'BUSY', message: 'Slack authorization is in progress' } };
      }
      const result = await this.callSlackTool('communications.set', { enabled }, teamId);
      if (
        !result.ok && enabled &&
        ['NOT_BOUND', 'NO_USER_TOKEN', 'TOKEN_EXPIRED'].includes(result.error.code) &&
        pendingBind === pendingBefore &&
        multiBindings.some((b) => b.teamId === teamId && b.slackUserId === target.slackUserId)
      ) {
        assertRequest?.();
        if (initiateMultiBind(teamId, 'communications')) {
          return { ok: true, result: { authorizing: true } };
        }
      }
      return result;
    },
    callSlackTool(tool, args, teamId, onDispatched) {
      const fail = (code: string, message: string): Promise<HookSlackToolResult> =>
        Promise.resolve({ ok: false, error: { code, message } });
      const t = transport;
      if (t === null || status !== 'connected') {
        return fail('HOOK_NOT_CONNECTED', 'Slack 连接不在线, 请检查 设置 → Slack 开关与网络');
      }
      const isCommunicationControl = serverFeatures.includes('slack-communications') && (tool === 'communications.set' || tool === 'communications.remove');
      const bound = multiTeamKnown() ? communicationBindings().length > 0 : binding?.state === 'confirmed';
      if (!bound && !isCommunicationControl && !(tool === 'status' && serverFeatures.includes('slack-communications'))) {
        return fail('NOT_BOUND', '本设备未绑定 Slack, 请先到 设置 → Slack 完成绑定');
      }
      if (!serverFeatures.includes(HOOK_FEATURE_SLACK_TOOLS)) {
        return fail('SERVER_TOO_OLD', 'Slack 服务端版本过旧, 不支持 Slack 工具, 请联系管理员升级');
      }
      const requestId = randomUUID();
      const withTeam = teamId != null && serverMultiTeam() ? { teamId } : {};
      return new Promise<HookSlackToolResult>((resolve) => {
        if (
          !t.send(
            makeToolRequest({
              requestId,
              tool,
              ...(args !== undefined ? { args } : {}),
              ...withTeam,
            }),
          )
        ) {
          resolve({
            ok: false,
            error: { code: 'HOOK_NOT_CONNECTED', message: 'Slack 连接不在线, 请稍后重试' },
          });
          return;
        }
        onDispatched?.();
        const timer = setTimeout(() => {
          pendingTools.delete(requestId);
          resolve({
            ok: false,
            error: { code: 'TIMEOUT', message: 'Slack 工具请求超时(服务端无应答), 请稍后重试' },
          });
        }, toolTimeoutMs ?? DEFAULT_TOOL_TIMEOUT_MS);
        timer.unref?.();
        pendingTools.set(requestId, { resolve, timer });
      });
    },
    getSlackToolAvailability() {
      const multi = multiTeamKnown();
      return {
        connected: status === 'connected',
        bound: multi
          ? store.get().enabled && communicationBindings().length > 0
          : binding?.state === 'confirmed',
        serverSupportsTools: serverFeatures.includes(HOOK_FEATURE_SLACK_TOOLS),
        binding: multi ? legacyBindingView() : binding,
        multiTeam: serverMultiTeam(),
        bindings: communicationBindings().map((b) => ({ teamId: b.teamId, teamName: b.teamName })),
      };
    },
    async callOfficialImTool(provider, tool, args) {
      const fail = (code: string, message: string): Promise<HookSlackToolResult> =>
        Promise.resolve({ ok: false, error: { code, message } });
      const lane = laneByProvider.get(provider);
      if (lane === undefined) {
        return fail('UNSUPPORTED', `Unsupported official IM provider: ${provider}`);
      }
      const t = lane.transport;
      if (!lane.config.isEnabled() || t === null || lane.status !== 'connected' || !laneCapabilityReady(lane)) {
        return fail('HOOK_NOT_CONNECTED', `官方 ${lane.config.label} 连接不在线，请检查设置中的开关与网络`);
      }
      if (confirmedLaneBindings(lane).length === 0) {
        return fail('NOT_BOUND', `本设备未绑定官方 ${lane.config.label}，请先在设置中完成关联`);
      }
      if (tool === FEISHU_GROUP_VALIDATE && (provider !== 'feishu' || !lane.serverFeatures.includes(HOOK_FEATURE_FEISHU_GROUP_VALIDATION))) {
        return fail('SERVER_TOO_OLD', 'Feishu group validation was not negotiated.');
      }
      if (provider === 'feishu' && tool === FEISHU_GROUP_SETTINGS_SYNC) {
        if (!lane.serverFeatures.includes(HOOK_FEATURE_FEISHU_GROUP_SETTINGS)) {
          return fail('SERVER_TOO_OLD', 'Feishu group settings were not negotiated.');
        }
      }
      if (!lane.config.helloFeatures.includes(HOOK_FEATURE_IM_OUTBOUND)) {
        return fail('UNSUPPORTED', `官方 ${lane.config.label} 暂不支持主动外发`);
      }
      if (!lane.serverFeatures.includes(HOOK_FEATURE_IM_OUTBOUND)) {
        return fail('SERVER_TOO_OLD', `官方 ${lane.config.label} 服务端尚未升级支持主动外发（im-outbound-v1）`);
      }
      const isV2OnlyTool =
        tool === IM_OUTBOUND_TOOL_EDIT_MESSAGE ||
        tool === IM_OUTBOUND_TOOL_DELETE_MESSAGE ||
        tool === IM_OUTBOUND_TOOL_SET_REACTION ||
        tool === IM_OUTBOUND_TOOL_PIN_MESSAGE ||
        tool === IM_OUTBOUND_TOOL_READ_MESSAGES ||
        tool === IM_OUTBOUND_TOOL_SEND_POLL;
      if (isV2OnlyTool && !lane.serverFeatures.includes(HOOK_FEATURE_IM_OUTBOUND_V2)) {
        return fail('SERVER_TOO_OLD', `官方 ${lane.config.label} 服务端尚未升级支持此操作（需要 im-outbound-v2）`);
      }
      let localTransfer = false;
      if (tool === IM_OUTBOUND_TOOL_SEND_FILE && (Buffer.isBuffer(args?.attachmentBytes) ||
          (provider === 'telegram' && isAttachmentStream(args?.attachmentBytes)))) {
        const { attachmentBytes, checkUpload, ...rest } = args;
        const upload = uploadFor(lane, t);
        localTransfer = provider === 'telegram' && attachmentBytes.length > TELEGRAM_UPLOAD_LIMIT;
        if (!upload && !Buffer.isBuffer(attachmentBytes)) return fail('SERVER_TOO_OLD', 'Telegram 文件上传能力已变更。');
        const legacyLimit = provider === 'discord' ? 8 : 20;
        if (upload?.maxBytes && attachmentBytes.length > upload.maxBytes) {
          const limit = upload.maxBytes === TELEGRAM_LOCAL_LIMIT ? '2,000 MB' : Math.ceil(upload.maxBytes / 1024 ** 2) + ' MiB';
          return fail('FILE_TOO_LARGE', `当前连接仅支持 ${limit} 以内的文件。`);
        }
        if (!upload && attachmentBytes.length > legacyLimit * 1024 * 1024) {
          return fail('SERVER_TOO_OLD', `${lane.config.label} 服务端升级前仅支持 ${legacyLimit} MiB 以内的文件。`);
        }
        try {
          args = upload
            ? { ...rest, [provider === 'telegram' ? 'telegramUploadId' : 'attachmentUploadId']: await upload(attachmentBytes, undefined, () => {
                if (typeof checkUpload === 'function') checkUpload();
              }) }
            : { ...rest, dataBase64: (attachmentBytes as Buffer).toString('base64') };
          if (typeof checkUpload === 'function') checkUpload();
        } catch {
          return fail('UPLOAD_FAILED', '附件上传未完成，未发送，可单独重试该文件。');
        }
      }
      const requestId = randomUUID();
      const isWrite = tool !== IM_OUTBOUND_TOOL_LIST_TARGETS && tool !== IM_OUTBOUND_TOOL_READ_MESSAGES
        && tool !== FEISHU_GROUP_VALIDATE;
      return new Promise<HookSlackToolResult>((resolve) => {
        if (
          !t.send(
            makeToolRequest({
              requestId,
              tool,
              ...(args !== undefined ? { args } : {}),
            }),
          )
        ) {
          resolve({
            ok: false,
            error: { code: 'HOOK_NOT_CONNECTED', message: `官方 ${lane.config.label} 连接不在线，请稍后重试` },
          });
          return;
        }
        const timer = setTimeout(() => {
          lane.pendingTools.delete(requestId);
          resolve({
            ok: false,
            error: isWrite
              ? {
                  code: 'DELIVERY_UNKNOWN',
                  message: `官方 ${lane.config.label} 发送超时，无法确认是否已送达，请先核对聊天记录后再决定是否重试`,
                }
              : {
                  code: 'TIMEOUT',
                  message: `官方 ${lane.config.label} 请求超时（服务端无应答），请稍后重试`,
                },
          });
        }, toolTimeoutMs ?? (localTransfer ? 65 * 60_000 : args?.telegramUploadId || args?.attachmentUploadId ? 240_000 : DEFAULT_TOOL_TIMEOUT_MS));
        timer.unref?.();
        lane.pendingTools.set(requestId, { isWrite, resolve, timer });
      });
    },
    syncFeishuGroupSettings: syncFeishuApp,
    validateFeishuGroups,
    getOfficialImAvailability() {
      const describe = (provider: OfficialImProvider): OfficialImProviderAvailability => {
        const lane = laneByProvider.get(provider)!;
        const enabled = lane.config.isEnabled();
        const connected = enabled && lane.status === 'connected' && laneCapabilityReady(lane);
        const upload = connected && lane.transport ? uploadFor(lane, lane.transport) : undefined;
        const bindings = confirmedLaneBindings(lane)
          .filter((b): b is ProviderBindingView & { bindingId: string; principalId: string } =>
            typeof b.bindingId === 'string' && b.bindingId.length > 0 &&
            typeof b.principalId === 'string' && b.principalId.length > 0)
          .map((b) => ({
            bindingId: b.bindingId,
            principalId: b.principalId,
            principalName: b.principalName,
            scopeId: b.scopeId,
            scopeName: b.scopeName,
          }));
        return {
          provider,
          enabled,
          connected,
          bound: enabled && bindings.length > 0,
          serverSupportsOutbound: connected && laneNegotiated(lane, HOOK_FEATURE_IM_OUTBOUND),
          serverSupportsAttachmentUpload: !!upload,
          ...(upload ? { attachmentMaxBytes: upload.maxBytes } : {}),
          serverSupportsOutboundV2: connected && laneNegotiated(lane, HOOK_FEATURE_IM_OUTBOUND_V2),
          bindings,
        };
      };
      return {
        telegram: describe('telegram'),
        feishu: describe('feishu'),
        discord: describe('discord'),
        wecom: describe('wecom'),
        dingtalk: describe('dingtalk'),
      };
    },
    getWorkspacePrefs() {
      return sendPrefsRequest((requestId) => makePrefsGet({ requestId }));
    },
    setWorkspacePrefs(workspace, patch, teamId) {
      return sendPrefsRequest((requestId) =>
        makePrefsSet({
          requestId,
          workspace,
          ...(patch.model !== undefined ? { model: patch.model } : {}),
          ...(patch.effort !== undefined ? { effort: patch.effort } : {}),
          ...(patch.agentKind !== undefined ? { agentKind: patch.agentKind } : {}),
          ...(patch.permissionMode !== undefined ? { permissionMode: patch.permissionMode } : {}),
          ...(teamId != null && serverMultiTeam() ? { teamId } : {}),
        }),
      );
    },
    setProviderEnabled(provider, enabled) {
      if (provider === 'slack') {
        store.setEnabled(enabled);
        if (!enabled) {
          notifySlackToolProviderEnabledIfChanged();
          stopSlack();
        } else if (transport === null) startSlack();
        else if (status === 'connected' && serverWelcomeReceived) {
          if (serverMultiTeam()) {
            if (hasRetainedSlackConnection()) autoBindIntent = false;
            else if (initiateMultiBind(null)) autoBindIntent = false;
          } else if (binding?.state === 'confirmed') {
            autoBindIntent = false;
          } else if (initiateBind()) {
            autoBindIntent = false;
          }
        }
        notifyStatus(toView());
        return;
      }
      const lane = neutralLaneFor(provider);
      if (lane === null) return;
      const explicitBinding = usesExplicitBinding(provider);
      lane.config.setEnabled(enabled);
      if (!enabled) {
        lane.autoBindIntent = false;
        lane.openRequestId = null;
        lane.bindRequest = null;
        clearLaneBindWatchdog(lane);
        const attemptId = lane.binding?.attemptId;
        if (
          attemptId &&
          !explicitBinding &&
          lane.transport !== null &&
          lane.status === 'connected' &&
          laneCapabilityReady(lane)
        ) {
          lane.transport.send(
            makeProviderBindCancel({
              requestId: randomUUID(),
              provider: lane.config.provider,
              attemptId,
            }),
          );
        }
        stopLane(lane);
        notifyStatus(toView());
        return;
      }
      lane.autoBindIntent = !explicitBinding;
      if (lane.transport === null) {
        startLane(lane);
      } else if (lane.autoBindIntent && lane.status === 'connected' && laneCapabilityReady(lane)) {
        if (lane.binding?.state === 'confirmed') lane.autoBindIntent = false;
        else if (initiateProviderBind(lane)) lane.autoBindIntent = false;
      }
      notifyStatus(toView());
    },
    providerBindingIsCurrent(provider) {
      const lane = laneByProvider.get(provider);
      return accountActive && !disposed && lane?.status === 'connected' &&
        lane.config.isEnabled() && laneCapabilityReady(lane) && !lane.awaitingStateSnapshot;
    },
    providerBindStart(provider, scopeId) {
      const lane = laneByProvider.get(provider);
      if (lane === undefined) return false;
      lane.autoBindIntent = false;
      return initiateProviderBind(lane, scopeId);
    },
    providerBindCancel(provider) {
      const lane = laneByProvider.get(provider);
      if (lane === undefined) return false;
      const current = lane.binding;
      const attemptId = current?.attemptId;
      if (
        current === null ||
        !attemptId ||
        !current.actions.includes('cancel') ||
        lane.transport === null ||
        lane.status !== 'connected' ||
        !laneCapabilityReady(lane)
      ) {
        return false;
      }
      const requestId = randomUUID();
      const sent = lane.transport.send(
        makeProviderBindCancel({ requestId, provider: lane.config.provider, attemptId }),
      );
      if (sent) {
        lane.bindRequest = { kind: 'cancel', requestId, attemptId };
        lane.localFeishuAttemptId = null;
        clearLaneBindWatchdog(lane);
        lane.openRequestId = null;
        lane.binding = {
          ...current,
          state: 'failed',
          connectUrl: null,
          bindCode: null,
          expiresAt: null,
          reason: 'cancelled',
          actions: ['retry'],
        };
        notifyStatus(toView());
      }
      return sent;
    },
    providerBindRevoke(provider, selectedBindingId) {
      const lane = laneByProvider.get(provider);
      if (lane === undefined) return false;
      const selected = confirmedLaneBindings(lane).find((row) => selectedBindingId === undefined || row.bindingId === selectedBindingId);
      const bindingId = selected?.bindingId ?? null;
      if (
        !bindingId ||
        !selected?.actions.includes('revoke') ||
        lane.transport === null ||
        lane.status !== 'connected' ||
        !laneCapabilityReady(lane)
      ) {
        return false;
      }
      const requestId = randomUUID();
      const sent = lane.transport.send(
        makeProviderBindRevoke({ requestId, provider: lane.config.provider, bindingId }),
      );
      if (sent) {
        if (!storeMultiBindReady(lane) || lane.pendingSelection?.bindingId === bindingId) {
          rejectPendingSelection(lane, new Error('Working computer selection cancelled by unlink'));
        }
        if (!storeMultiBindReady(lane)) lane.bindRequest = { kind: 'revoke', requestId, bindingId };
        notifyStatus(toView());
      }
      return sent;
    },
    async providerBindSelect(provider, selectedBindingId) {
      const lane = laneByProvider.get(provider);
      const binding = lane ? confirmedLaneBindings(lane).find((row) => selectedBindingId === undefined || row.bindingId === selectedBindingId) : null;
      if (provider !== 'feishu' || !lane || !accountActive || disposed || lane.status !== 'connected'
        || !lane.config.isEnabled() || !laneCapabilityReady(lane) || lane.awaitingStateSnapshot || lane.bindRequest?.kind === 'revoke'
        || lane.transport === null || binding?.state !== 'confirmed' || !binding.bindingId
        || !binding.actions.includes('select_device')) throw new HookNotConnectedError(provider);
      if (lane.pendingSelection !== null) throw new Error('Working computer selection is already pending');
      const requestId = randomUUID();
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
          lane.pendingSelection = null;
          reject(new Error('Working computer selection timed out'));
        }, PROVIDER_BIND_SELECT_TIMEOUT_MS);
        timer.unref?.();
        lane.pendingSelection = { requestId, bindingId: binding.bindingId!, scopeId: binding.scopeId, resolve, reject, timer };
        try {
          if (!lane.transport!.send(makeProviderBindSelect({ requestId, provider, bindingId: binding.bindingId! }))) {
            drainLanePendingRequests(lane);
          }
        } catch (error) {
          clearTimeout(timer); lane.pendingSelection = null;
          reject(error);
        }
      });
    },
    async openProviderAction(provider, action, scopeId) {
      const lane = laneByProvider.get(provider);
      if (lane === undefined || !lane.config.openUrl) return false;
      if (provider === 'feishu' && scopeId && multiAppReady(lane)) {
        const app = lane.applications.find((entry) => entry.appId === scopeId);
        if (!app) return false;
        if (action === 'provider') {
          const url = feishuBotUrlOrNull(`https://applink.${app.brand === 'lark' ? 'larksuite.com' : 'feishu.cn'}/client/bot/open?appId=${encodeURIComponent(app.appId)}`, app.appId);
          if (!url) return false; await lane.config.openUrl(url); return true;
        }
        if (action === 'connect' && lane.binding?.scopeId !== scopeId) return false;
      }
      const binding = action === 'connect' ? lane.binding : confirmedLaneBindings(lane).find((row) => scopeId === undefined || row.scopeId === scopeId) ?? lane.binding;
      if (binding === null) return false;
      const url = lane.config.actionUrl(action, binding);
      if (!url) return false;
      await lane.config.openUrl(url);
      return true;
    },
    providerActionUrl(provider, action) {
      const lane = laneByProvider.get(provider);
      if (lane === undefined || lane.binding === null) return null;
      return lane.config.actionUrl(action, lane.binding) || null;
    },
    getProviderWorkspacePrefs(provider) {
      const lane = laneByProvider.get(provider);
      if (lane === undefined) return Promise.reject(new HookNotConnectedError(provider));
      return sendLanePrefsRequest(lane, (requestId, bindingId) =>
        makeProviderPrefsGet({
          requestId,
          provider,
          bindingId,
          scopeId: null,
        }),
      );
    },
    async setProviderWorkspacePrefs(provider, workspace, patch) {
      const lane = laneByProvider.get(provider);
      if (lane === undefined) return Promise.reject(new HookNotConnectedError(provider));
      return sendLanePrefsRequest(lane, (requestId, bindingId) =>
        makeProviderPrefsSet({
          requestId,
          provider,
          bindingId,
          scopeId: null,
          workspace,
          ...(patch.model !== undefined ? { model: patch.model } : {}),
          ...(patch.effort !== undefined ? { effort: patch.effort } : {}),
          ...(patch.agentKind !== undefined ? { agentKind: patch.agentKind } : {}),
          ...(patch.permissionMode !== undefined ? { permissionMode: patch.permissionMode } : {}),
        }),
      );
    },
    getTelegramBehavior(bindingId) {
      return sendTelegramBehaviorRequest(bindingId, (requestId, currentBindingId) =>
        makeProviderBehaviorGet({
          requestId,
          provider: 'telegram',
          bindingId: currentBindingId,
        }),
      );
    },
    setTelegramBehavior(bindingId, patch, assertRequest) {
      return sendTelegramBehaviorRequest(bindingId, (requestId, currentBindingId) => {
        const payload: ProviderBehaviorSetPayload = {
          requestId,
          provider: 'telegram',
          bindingId: currentBindingId,
          ...(patch.emojiReactions !== undefined ? { emojiReactions: patch.emojiReactions } : {}),
          ...(patch.replyQuoteDm !== undefined ? { replyQuoteDm: patch.replyQuoteDm } : {}),
          ...(patch.replyQuoteGroup !== undefined
            ? { replyQuoteGroup: patch.replyQuoteGroup }
            : {}),
        };
        return makeProviderBehaviorSet(payload);
      }, assertRequest);
    },
    setTelegramGroupActivation(bindingId, chatId, mode, assertRequest) {
      return sendTelegramBehaviorRequest(bindingId, (requestId, currentBindingId) =>
        makeProviderBehaviorSet({
          requestId,
          provider: 'telegram',
          bindingId: currentBindingId,
          groupActivation: { chatId, value: mode === 'always' ? 'always' : null },
        }), assertRequest,
      );
    },
    activateAccount() {
      if (accountDeactivation !== null) {
        const generation = accountGeneration;
        void accountDeactivation.then(() => {
          if (generation === accountGeneration) activateCurrentAccount();
        });
        return;
      }
      activateCurrentAccount();
    },
    async deactivateAccount() {
      accountActive = false;
      unregisterInboxBinding?.();
      accountGeneration += 1;
      for (const entry of cancellationSweeps.values()) clearTimeout(entry.timer);
      cancellationSweeps.clear();
      for (const entry of cancellationResolutions.values()) if (entry.timer) clearTimeout(entry.timer);
      cancellationResolutions.clear();
      feishuGroupValidations.clear();
      dispatcher?.settleAckReactions();
      resetTelegramEmojiReactions();
      for (const lane of lanes) {
        lane.openRequestId = null;
        lane.bindRequest = null;
        lane.autoBindIntent = false;
      }
      if (accountDeactivation !== null) {
        await accountDeactivation;
        return;
      }
      stopAll();
      const drain = (async (): Promise<void> => {
        const dispatcherDrain = dispatcher?.deactivateAccount();
        await Promise.allSettled([
          ...(dispatcherDrain ? [dispatcherDrain] : []),
          ...pendingAccountOps,
        ]);
        binding = null;
        multiBindings = [];
        pendingBind = null;
        serverFeatures = [];
        serverWelcomeReceived = false;
        for (const lane of lanes) {
          lane.binding = null;
          lane.confirmedBindings = [];
      lane.applications = [];
          lane.bindingScopeId = null;
          lane.revokedBindingIds.clear();
          lane.snapshotChanges.clear();
          lane.serverFeatures = [];
          lane.serverWelcomeReceived = false;
        }
        await resetGroupContextCursors({ clearPersisted: false });
        notifySlackToolProviderEnabledIfChanged();
        notifyStatus(toView());
      })();
      accountDeactivation = drain.finally(() => {
        accountDeactivation = null;
      });
      await accountDeactivation;
    },
    revokeAndDisconnect() {
      if (serverMultiTeam()) {
        if (transport !== null && status === 'connected' && pendingBind !== null) {
          transport.send(makeBindRevoke({ pendingOnly: true }));
        }
        autoBindIntent = false;
        openAuthorizeOnNextPending = false;
        pendingBind = null;
        stopSlack();
        notifySlackToolProviderEnabledIfChanged();
        return;
      }
      if (transport !== null && status === 'connected') {
        transport.send(makeBindRevoke());
      }
      autoBindIntent = false;
      openAuthorizeOnNextPending = false;
      pendingBind = null;
      binding = {
        state: 'none',
        slackUserId: null,
        slackUserName: null,
        message: null,
        authorizeUrl: null,
        reason: null,
        installUrl: null,
        teamName: null,
      };
      notifySlackToolProviderEnabledIfChanged();
      stopSlack();
    },
    dispose() {
      disposed = true;
      for (const entry of cancellationSweeps.values()) clearTimeout(entry.timer);
      cancellationSweeps.clear();
      for (const entry of cancellationResolutions.values()) if (entry.timer) clearTimeout(entry.timer);
      cancellationResolutions.clear();
      unregisterInboxBinding?.();
      stopAll();
      dispatcher?.dispose();
    },
  };
  return manager;
}

