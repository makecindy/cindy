import type {
  BrowserControlResult,
  BrowserControlRuntime,
} from '@cindy/browser-control-runtime';
import type { AgentKind } from '@cindy/maker-core';
import type { ScheduleUnsupportedReason } from '@cindy/maker-shared/schedule-errors';

import type { Recipe, SiteGuide } from './browser/recipe-loader.js';
import type { ToolCallAuthorizer } from './tool-call-authority.js';

export interface LiziMcpLogger {
  trace(...args: unknown[]): void;
  debug(...args: unknown[]): void;
  info(...args: unknown[]): void;
  warn(...args: unknown[]): void;
  error(...args: unknown[]): void;
  fatal?(...args: unknown[]): void;
}

export interface SavedImage {
  fileId: string;
  filename: string;
  originalPath: string;
  xdtImageUrl: string;
  bytes: number;
}

export const INLINE_IMAGE_TARGET_BYTES = 140_000;

export type CompressInlineImageFn = (
  buffer: Buffer,
  mime: string,
  opts: { targetBytes: number },
) => Promise<{ buffer: Buffer; mime: string } | null>;

export interface MediaToolResultPayload {
  args: Record<string, unknown>;
  resultText: string;
}

export type OnMediaToolResultFn = (payload: MediaToolResultPayload) => void;

export interface SavedVideoRef {
  fileId: string;
  filename: string;
  originalPath: string;
  xdtVideoUrl: string;
  bytes: number;
  mime: string;
}

export interface FeishuBotSendFileResult {
  ok: boolean;
  reason?: string;
}

export interface FeishuBotSendMessageResult {
  ok: boolean;
  messageId?: string;
  sessionLinked?: boolean;
  reason?: string;
}

export interface FeishuBotHostSession {
  sessionId?: string;
  sessionInstanceId?: string;
  vendorOptions?: Readonly<Record<string, unknown>>;
}

export interface FeishuBotLaneTransport {
  getService(): 'feishu' | 'lark';
  getBotAppId(): string | null;
  sendText(userId: string, text: string): Promise<{ messageId: string }>;
  sendMarkdownText(userId: string, markdown: string): Promise<{ messageId: string }>;
  replyText(replyToMessageId: string, text: string): Promise<{ messageId: string }>;
  replyMarkdownText(replyToMessageId: string, markdown: string): Promise<{ messageId: string }>;
  sendFile(userId: string, absPath: string, displayName?: string): Promise<FeishuBotSendFileResult & { messageId?: string }>;
  reactToMessage(messageId: string, emojiType: string): Promise<string | null>;
  removeMessageReaction(messageId: string, reactionId: string): Promise<void>;
  getChatInfo(chatId: string): Promise<Record<string, unknown>>;
  listChatMembers(
    chatId: string,
    opts?: { pageToken?: string; pageSize?: number },
  ): Promise<{
    items: Array<{ memberId: string; name: string }>;
    memberTotal: number | null;
    nextPageToken: string | null;
  }>;
  getMessage(messageId: string): Promise<Record<string, unknown> | null>;
  pinMessage(messageId: string): Promise<void>;
  unpinMessage(messageId: string): Promise<void>;
  recallMessage(messageId: string): Promise<void>;
  callApi(args: {
    method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
    path: string;
    params?: Record<string, unknown>;
    data?: unknown;
  }): Promise<Record<string, unknown>>;
}

export interface FeishuBotLaneScope {
  im: FeishuBotLaneTransport;
  laneUserId: string;
  chatId: string;
  threadId: string;
  chatKind: 'direct' | 'group';
  requesterIsOwner: boolean;
  triggerMessageId: string;
  companion: boolean;
  workingDir?: string;
}

export interface FeishuReplyFileScope {
  sendFile(path: string, displayName?: string): Promise<{ ok: boolean; messageId?: string; reason?: string }>;
}

export interface FeishuBotMcpHostDeps {
  readReplyFileScope?(session: FeishuBotHostSession): FeishuReplyFileScope | null;
  interactiveCard?(input: import('./feishuCardTool.js').FeishuCardToolInput, session: FeishuBotHostSession): Promise<unknown>;
  hasScheduledCardDelivery?(session: FeishuBotHostSession): boolean;
  readLaneScope?(session: FeishuBotHostSession): FeishuBotLaneScope | null;
  sendFile(
    chatId: string,
    absPath: string,
    displayName?: string,
    session?: FeishuBotHostSession,
  ): Promise<FeishuBotSendFileResult>;
  sendMessage(
    chatId: string,
    markdown: string,
    notificationSessionId?: string,
    session?: FeishuBotHostSession,
  ): Promise<FeishuBotSendMessageResult>;
  getOwnerOpenId(session?: FeishuBotHostSession): string | null | Promise<string | null>;
  logger?: LiziMcpLogger;
}

export interface WechatBotSendMessageResult {
  ok: boolean;
  messageId?: string;
  reason?: string;
}

export interface WechatBotSendFileResult {
  ok: boolean;
  messageId?: string;
  reason?: string;
}

export interface WechatBotMcpHostDeps {
  getActivePeerIdForSession(
    sessionId: string | undefined,
  ): Promise<string | null> | string | null;
  getMostRecentPeerId(): Promise<string | null> | string | null;
  sendMessage(peerId: string, text: string): Promise<WechatBotSendMessageResult>;
  sendFile(
    peerId: string,
    absPath: string,
    displayName?: string,
  ): Promise<WechatBotSendFileResult>;
  logger?: LiziMcpLogger;
}

export interface SlackToolBridgeError {
  code: string;
  message: string;
}

export type SlackToolBridgeResult =
  | { ok: true; result: unknown }
  | { ok: false; error: SlackToolBridgeError };

export type SlackUploadConsentResult = 'authorized' | 'denied' | 'expired' | 'cancelled' | 'account_changed' | 'unavailable';
export interface SlackUploadConsent {
  current(): boolean;
  sessionId: string;
  teamId: string;
  slackUserId: string;
  filename?: string;
  channelId?: string;
  channelName?: string;
  threadTs?: string;
  signal: AbortSignal;
}

export interface SlackToolBridgeLike {
  authorizeUpload?(input: SlackUploadConsent): Promise<SlackUploadConsentResult>;
  availability(): {
    connected: boolean;
    bound: boolean;
    serverSupportsTools: boolean;
    multiTeam?: boolean;
    bindings?: Array<{ teamId: string; teamName: string | null }>;
  };
  callTool(
    tool: string,
    args?: Record<string, unknown>,
    teamId?: string | null,
  ): Promise<SlackToolBridgeResult>;
}

export interface SlackShareJournal {
  lookup(key: string): Promise<string | null>;
  claim(key: string): Promise<boolean>;
  confirm(key: string, fileId: string): Promise<void>;
}

export interface SlackHookMcpDeps {
  outboundFetch?: import('@cindy/remote-file-service/slack-upload').SlackUploadFetch;
  remoteFile?: {
    inspect(host: string, root: string, file: string, beforeSend: () => Promise<void>): Promise<import('@cindy/remote-file-service/slack-upload').SlackFileSnapshot>;
    post(host: string, root: string, file: string, snapshot: import('@cindy/remote-file-service/slack-upload').SlackFileSnapshot, url: string, beforeSend: () => Promise<void>): Promise<void>;
  };
  captureFileAction?(context: LiziMcpSessionContext): { key: string; current(): boolean; journal?: SlackShareJournal };
  compressInlineImage?: CompressInlineImageFn;
  withAccountDataAccess?: import('./account-data-access.js').AccountDataAccess;
  getSessionContext?: () => LiziMcpSessionContext;
  getBridge(): SlackToolBridgeLike | null;
  isSupersededByPlugin?: (workingDir?: string) => boolean;
  workingDir?: string;
  logger?: LiziMcpLogger;
}

export interface DedicatedScheduleSessionRequest {
  sourceSessionId: string;
  title?: string;
  useWorktree?: boolean | 'auto';
  workingDir?: string;
  baseRef?: string;
  expectedRepo?: string;
  modelGroup?: string;
  modelRoute?: {
    agentKind?: 'claude-code' | 'codex' | 'pi' | 'acp';
    model?: string;
    providerId?: string;
    effort?: string;
    fastMode?: boolean | 'ultrafast';
    agentDeviceId?: string;
    localOnly?: boolean;
  };
}

export interface ProvisionedDedicatedScheduleSession {
  sessionId: string;
  title: string | null;
  worktreeStatus?: 'ready' | 'skipped-non-git' | 'skipped-repo-mismatch';
  worktreePath?: string | null;
  commit?: () => Promise<void> | void;
  rollback: () => Promise<void>;
}

export interface SchedulerMcpDeps {
  withReplyOrigin?<T>(sessionId: string, work: () => Promise<T>): Promise<T>;
  getSessionProject?: (sessionId: string) => Promise<{ projectDir: string | null; remoteHostId: string | null }>;
  provisionDedicatedSession?: (
    request: DedicatedScheduleSessionRequest,
  ) => Promise<ProvisionedDedicatedScheduleSession>;
  withAccountDataAccess?: import('./account-data-access.js').AccountDataAccess;
  authorizeCall?: import('./tool-call-authority.js').ToolCallAuthorizer;
  captureFeishuDeliveryOwner?(context: LiziMcpSessionContext): ((plan: import('@cindy/maker-scheduler').Schedule) => Promise<void>) | undefined;
  captureCindyGroupDeliveryOwner?(context: LiziMcpSessionContext): ((plan: import('@cindy/maker-scheduler').Schedule) => Promise<'authorized' | 'confirm' | undefined>) | undefined;
  resolveCallerCompanionBotId?(sessionId: string): Promise<string | undefined>;
  isWechatCaller?(context: LiziMcpSessionContext): boolean;
  getScheduler(): import('@cindy/maker-scheduler').Scheduler;
  getLocalDeviceId?: () => string | null;
  supportsScheduleDesktopNotification?: boolean;
  describeUnsupportedReason?: (reason: ScheduleUnsupportedReason) => string;
  getApprovedScheduleGuard?: () => import('@cindy/maker-scheduler').ScheduleMutationGuard | undefined;
  getPluginPendingCallSessionIds?: (pluginId: string) => readonly string[];
  remote?: import('./scheduler/_devices.js').SchedulerRemoteDeps;
  hookScript?: SchedulerHookScriptService;
  webhookStatus?: (schedule: import('@cindy/maker-scheduler').Schedule) => {
    receiver: string;
    url?: string;
    hasSecret: boolean;
    lastReceivedAt?: number;
    received: number;
    ignored: number;
    dispatched?: number;
    maxRuns?: number;
    limitReachedAt?: number;
    connected?: boolean;
    problem?: string;
    quotaLimit?: number;
    quotaResetAt?: number;
    plugins?: Array<{ plugin: string; state: string; reportedAt?: number; lastEventAt?: number }>;
  } | null;
  pluginEventSources?: () => Promise<Array<{
    plugin: string;
    name: string;
    state: string;
    events: Array<{ type: string; name: string; fields: string[] }>;
  }>>;
  webhookReceiver?: () => 'cloud' | 'local' | 'signed-out' | 'unavailable';
  webhookManagement?: {
    list(): Promise<unknown>;
    release(id: string): Promise<void>;
    restore(scheduleId: string): Promise<void>;
  };
  listModels?: import('./xdt-helper/list_available_models.js').ListAvailableModelsDeps['listAvailableModels'];
  logger?: LiziMcpLogger;
}

export interface SchedulerHookScriptService {
  resolveSessionWorkDir?(sessionId: string): Promise<string | undefined>;
  isSessionAgentOnOtherDevice?(sessionId: string): Promise<boolean>;
  stabilizeCommand?(input: { command: string; workingDir?: string }): Promise<string>;
  install?(input: {
    script?: string;
    description?: string;
    scheduleName?: string;
    workingDir?: string;
    currentCommand?: string;
    keepCurrentLocation?: boolean;
    timeoutMs?: number;
    providerId?: string;
    agentKind?: AgentKind;
    model?: string;
  }): Promise<{
    command: string;
    filePath: string;
    content: string;
    test: import('@cindy/maker-scheduler').PreRunHookRunResult;
  }>;
}

export interface MemoryMcpDeps {
  searchProviders?: (query: string, opts: { type?: 'user' | 'feedback' | 'project' | 'reference'; limit?: number },
    context: LiziMcpSessionContext | undefined) => Promise<MemoryProviderHit[] | MemoryProviderSearchResult> | undefined;
  withAccountDataAccess?: import('./account-data-access.js').AccountDataAccess;
  beginWrite?: (context: LiziMcpSessionContext | undefined) => ((receipt: {
    key: string;
    title: string;
    action: 'created' | 'updated';
    scope?: 'user' | 'project';
  }) => void);
  beginRead?: (context: LiziMcpSessionContext | undefined) => ((receipt: {
    key: string;
    title: string;
    scope?: 'user' | 'project';
  }) => void);

  getManager(): import('@cindy/maker-core').MakerMemoryManager;
  workdir: string;
  getSessionContext?: () => LiziMcpSessionContext;
  searchSessions?: SessionSearchFn;
  logger?: LiziMcpLogger;
}

export interface MemoryProviderHit {
  id: string;
  title: string;
  content: string;
  type?: 'user' | 'feedback' | 'project' | 'reference';
  sourcePlugin: { id: string; name: string };
  truncated?: boolean;
}

export interface MemoryProviderSearchResult { hits: MemoryProviderHit[]; truncated?: boolean }

export interface LspMcpDeps {
  workdir: string;
  pool: import('./lsp/server/lsp-server-pool.js').LspServerPool;
  logger?: LiziMcpLogger;
}

export interface SshHostSnapshotLike {
  config: {
    displayName?: string;
    id: string;
    hostname: string;
    port: number;
    user: string;
    authMethod: 'agent' | 'key';
    identityFile?: string;
    sshAuthentication?: {
      identityAgent?: string;
      configuredIdentityFiles?: string[];
    };
    source: 'ssh-config' | 'manual';
  };
  status:
    | 'disconnected'
    | 'connecting'
    | 'authenticating'
    | 'ready'
    | 'reconnecting'
    | 'failed';
  lastError?: string;
  lastAuthLabel?: string;
  statusChangedAt: number;
}

export interface SshRemoteHostLike {
  exec(
    cmd: string,
    opts?: {
      input?: string;
      timeoutMs?: number;
      label?: string;
      maxOutputBytes?: number;
    },
  ): Promise<{
    stdout: string;
    stderr: string;
    exitCode: number | null;
    signal: string | null;
    truncated?: boolean;
  }>;
}

export interface SshPoolLike {
  list(): SshHostSnapshotLike[];
  get(id: string): SshRemoteHostLike | undefined;
}

export interface SshAddHostInput {
  id: string;
  hostname: string;
  port?: number;
  user: string;
  authMethod?: 'agent' | 'key';
  identityFile?: string;
  displayName?: string;
}

export interface SshMcpDeps {
  getPool(): Promise<SshPoolLike>;
  ensureReady(id: string): Promise<void>;
  addHost(input: SshAddHostInput): Promise<void>;
  updateHost?(input: { id: string } & Partial<Omit<SshAddHostInput, 'id'>>): Promise<SshHostSnapshotLike>;
  removeHost?(id: string): Promise<void>;
  listHosts?(): Promise<SshHostSnapshotLike[]>;
  reloadConfig(): Promise<{ diagnostic: string | null; warningCount: number }>;
  redactSensitiveText(snapshot: SshHostSnapshotLike, text: string): string;
  authorizeCall?: ToolCallAuthorizer;
  logger?: LiziMcpLogger;
}

export interface SessionSearchOptions {
  currentSessionOnly?: boolean;
  sessionId?: string;
  role?: 'user' | 'assistant' | 'system';
  limit?: number;
  callerSessionId?: string;
  callerMemoryScopeKey?: string;
}

export interface SessionSearchHit {
  sessionId: string;
  sessionUrl: string;
  messageId: string;
  role: string;
  snippet: string;
  excerpt?: string;
  ts: number;
  score: number;
}

export type SessionSearchFn = (
  query: string,
  options?: SessionSearchOptions,
) => Promise<SessionSearchHit[]>;

export type LiziMcpId =
  | 'android'
  | 'browser'
  | 'computer'
  | 'cindy_feishu_bot'
  | 'cindy_wechat'
  | 'cindy_slack'
  | 'cindy_scheduler'
  | 'cindy_ssh'
  | 'cindy_memory'
  | 'cindy_helper'
  | 'cindy_orca'
  | 'cindy_docs'
  | 'cindy_lsp';

export type ControlOkResult<T extends object = object> = { ok: true } & T;

export type ControlErrResult<E extends string = never> = {
  ok: false;
  errorCode: E | 'HOST_NOT_READY' | 'INTERNAL';
  message: string;
};

export type ControlResult<T extends object = object, E extends string = never> =
  | ControlOkResult<T>
  | ControlErrResult<E>;

export type ControlWorkerAgent = 'claude-code' | 'codex' | 'pi';
export type ControlWorkerEngine = ControlWorkerAgent | 'acp';

export interface ResolvedBrowserScreenshot {
  buffer: Buffer;
  mimeType: 'image/png' | 'image/jpeg';
}

export interface BrowserRenderShotSpec {
  name?: string;
  viewport: { width: number; height: number };
  deviceScaleFactor: number;
  fullPage: boolean;
  selector?: string;
  scrollY?: number;
  colorScheme?: 'light' | 'dark';
  waitMs: number;
  type: 'png' | 'jpeg';
  quality?: number;
}

export type BrowserRenderSource =
  | { kind: 'html'; htmlBytes: Uint8Array }
  | { kind: 'loopback-url'; url: string };

export interface BrowserRenderScreenshotInput {
  source: BrowserRenderSource;
  shots: BrowserRenderShotSpec[];
  timeoutMs: number;
  fontTimeoutMs: number;
}

export interface BrowserRenderShotOutput {
  name?: string;
  buffer: Buffer;
  mimeType: 'image/png' | 'image/jpeg';
  width: number;
  height: number;
  deviceScaleFactor: number;
  truncated?: boolean;
  contentSize?: { width: number; height: number };
}

export interface BrowserRenderScreenshotOutput {
  shots: BrowserRenderShotOutput[];
  fontsReady: boolean;
  blockedRequests: number;
}

export type RenderHtmlScreenshotFn = (
  input: BrowserRenderScreenshotInput,
) => Promise<BrowserRenderScreenshotOutput>;

export type BrowserBackendKind = 'external' | 'rsb-webview' | 'user-browser';

export interface BrowserBackendCapabilities {
  evaluate?: boolean;
  screenshot?: boolean;
  network?: boolean;
  upload?: boolean;
  dialog?: boolean;
  console?: boolean;
  pdf?: boolean;
  focus?: boolean;
  close?: boolean;
  trustedInput?: boolean;
  pointer?: boolean;
  rawProtocol?: boolean;
}

export interface BrowserMcpDeps {
  experienceStore?: import('./browser/experience.js').BrowserExperienceStore;
  getRuntime(): BrowserControlRuntime;
  resolveProfile?(profile?: string): string | undefined;
  getBackendScope?(): { lifecycle: object; backend: object };
  getBackendKind?(): BrowserBackendKind;
  resolveScreenshot?(
    result: BrowserControlResult,
  ): Promise<ResolvedBrowserScreenshot>;
  compressInlineImage?: CompressInlineImageFn;
  renderHtmlScreenshot?: RenderHtmlScreenshotFn;
  writeRenderOutput?: import('./cindy-docs/types.js').WriteDocsOutputFn;
  getSessionContext?(): LiziMcpSessionContext;
  setBackend?(backend: BrowserBackendKind): Promise<BrowserBackendKind>;
  backendCapabilities?(): BrowserBackendCapabilities;
  supportsResourceDownloads?(): boolean;
  supportsSemanticQueries?(): boolean;
  pluginMarketSearchAvailable?(context?: LiziMcpSessionContext): boolean;
  recipeSecrets?: { read(key: string): string | null; write(key: string, value: string): boolean };
  recipeFiles?: (sessionId?: string) => Promise<{ read(file: string): Buffer; open(file: string): number }>;
  pageReadsRestricted?(target: { profile?: string; targetId?: string }): Promise<boolean>;
  logger?: LiziMcpLogger;
  getUserRecipes?(): Promise<{
    recipes: Map<string, Recipe>;
    siteGuides: Map<string, SiteGuide>;
    version: string;
  }>;
  saveUserRecipe?(input: {
    site: string;
    recipe: Recipe;
    siteGuide?: SiteGuide;
  }): Promise<{ ok: boolean; path?: string; message?: string }>;
}

export type ComputerMcpToolName =
  | 'status'
  | 'check_permissions'
  | 'get_accessibility_tree'
  | 'launch_app'
  | 'list_apps'
  | 'list_windows'
  | 'get_window_state'
  | 'get_desktop_state'
  | 'verify_state'
  | 'click'
  | 'double_click'
  | 'right_click'
  | 'drag'
  | 'type_text'
  | 'set_value'
  | 'press_key'
  | 'hotkey'
  | 'scroll'
  | 'invoke_menu'
  | 'bring_to_front'
  | 'set_window_frame'
  | 'run_steps'
  | 'zoom'
  | 'get_screen_size'
  | 'get_cursor_position'
  | 'move_cursor'
  | 'get_agent_cursor_state'
  | 'start_recording'
  | 'stop_recording'
  | 'replay_trajectory'
  | 'start_session'
  | 'end_session';

export interface ComputerDriverStatus {
  installed: boolean;
  executablePath: string | null;
  version: string | null;
  daemonRunning: boolean;
  daemonStatus?: string;
  doctor?: unknown;
  permissions?: unknown;
  permissionState?: ComputerDriverPermissionState;
  installCommand: string;
  docsUrl: string;
  error?: string;
}

export type ComputerDriverPermissionPlatform = 'macos' | 'windows' | 'linux' | 'unsupported';
export type ComputerDriverPermissionStatus = 'granted' | 'missing' | 'unknown' | 'not_required';
export type ComputerDriverPermissionGrant = 'granted' | 'missing' | 'unknown' | 'not_required';

export interface ComputerDriverPermissionState {
  platform: ComputerDriverPermissionPlatform;
  required: boolean;
  status: ComputerDriverPermissionStatus;
  accessibility?: ComputerDriverPermissionGrant;
  screenRecording?: ComputerDriverPermissionGrant;
  screenRecordingCapturable?: ComputerDriverPermissionGrant;
  source?: string;
  reason?: string;
  canGrant: boolean;
}

export interface ComputerMcpCallContext {
  windowReadId?: string;
  sessionId?: string;
  hostCaller?: Extract<import('./tool-call-authority.js').HostToolCaller, { kind: 'plugin' }>;
  assertCurrent?: () => void;
  observationPurpose?: 'recovery';
  onManagedScreenshot?: (png: string) => void;
  signal?: AbortSignal;
  agentKind?: string;
}

export interface ComputerMcpDeps {
  getStatus(): Promise<ComputerDriverStatus>;
  closeContext?(context?: ComputerMcpCallContext): Promise<void>;
  callTool(
    name: ComputerMcpToolName,
    args: Record<string, unknown>,
    context?: ComputerMcpCallContext,
  ): Promise<unknown>;
  checksSecureFocusOnDispatch?: true;
  isSecureTarget?(target: { pid: number; point?: { x: number; y: number } }): Promise<boolean>;
  describeDesktop?(): Promise<{ screen_locked?: boolean }>;
  logger?: LiziMcpLogger;
}

export const ANDROID_MCP_ERROR_CODES = [
  'ADB_NOT_FOUND',
  'NO_DEVICE',
  'MULTIPLE_DEVICES',
  'DEVICE_UNAUTHORIZED',
  'DEVICE_OFFLINE',
  'UI_DUMP_FAILED',
  'SCREENSHOT_FAILED',
  'INVALID_NODE',
  'ANDROID_DRIVER_ERROR',
] as const;

export type AndroidMcpErrorCode = (typeof ANDROID_MCP_ERROR_CODES)[number];

export type AndroidMcpToolName =
  | 'status'
  | 'list_devices'
  | 'get_device_state'
  | 'tap'
  | 'swipe'
  | 'input_text'
  | 'press_key'
  | 'launch_app';

export interface AndroidConnectedDevice {
  device_serial: string;
  state: string;
  product?: string;
  model?: string;
  device?: string;
  transport_id?: string;
  usb?: string;
}

export type AndroidAdbPathSource =
  | 'custom'
  | 'env'
  | 'prepared'
  | 'bundled'
  | 'sdk'
  | 'path'
  | 'fallback';

export interface AndroidAdbPreparationState {
  supported: boolean;
  ready: boolean;
  platform: string;
  path: string | null;
  source: AndroidAdbPathSource | null;
  error?: string;
}

export interface AndroidUiBounds {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
}

export interface AndroidUiNode {
  index: number;
  text?: string;
  content_desc?: string;
  class_name?: string;
  resource_id?: string;
  package?: string;
  bounds: AndroidUiBounds;
  clickable: boolean;
  enabled: boolean;
  focusable?: boolean;
  long_clickable?: boolean;
  scrollable?: boolean;
  checked?: boolean;
  selected?: boolean;
}

export interface AndroidScreenState {
  width: number;
  height: number;
  density: number | null;
}

export interface AndroidCurrentAppState {
  package: string | null;
  activity: string | null;
}

export interface AndroidStatusSummary {
  adb_available: boolean;
  adb_path: string | null;
  adb_path_source?: AndroidAdbPathSource | null;
  adb_preparation?: AndroidAdbPreparationState;
  version: string | null;
  devices: AndroidConnectedDevice[];
  default_device_serial?: string | null;
  configured_default_device_serial?: string | null;
  issue?: AndroidMcpErrorCode | null;
  error?: string;
}

export interface AndroidDeviceStateResult {
  device_serial: string;
  screen: AndroidScreenState;
  current_app: AndroidCurrentAppState;
  screenshot_file_path: string;
  screenshot_base64: string;
  screenshot_mime_type: 'image/png';
  nodes: AndroidUiNode[];
  nodes_truncated?: boolean;
  raw_ui_dump_file_path?: string;
  ui_dump_error?: string;
}

export interface AndroidMcpCallContext {
  sessionId?: string;
  agentKind?: string;
}

export interface AndroidMcpDeps {
  callTool(
    name: AndroidMcpToolName,
    args: Record<string, unknown>,
    context?: AndroidMcpCallContext,
  ): Promise<unknown>;
  logger?: LiziMcpLogger;
}

export type LiziMcpCallerKind = 'root' | 'descendant' | 'unknown';

export interface LiziMcpSessionContext {
  agentKind: string;
  providerId?: string;
  claudeToolSearch?: string;
  workingDir: string;
  deviceId?: string;
  startupCatalogKey?: object;
  hostCaller?: Extract<import('./tool-call-authority.js').HostToolCaller, { kind: 'plugin' }>;
  memoryScopeKey?: string;
  memoryProjectOnly?: boolean;
  isMemoryAccessAllowed?: () => boolean;
  getSessionContext?: () => LiziMcpSessionContext | undefined;
  remoteHostId?: string;
  vendorOptions?: Record<string, unknown>;
  sessionId?: string;
  sessionInstanceId?: string;
  mcpCallerKind?: LiziMcpCallerKind;
  mcpCallerAttested?: boolean;
  systemGhostRosterPrompt?: string;
}

export interface CodexHttpMcpConfig {
  type: 'http';
  url: string;
  bearerTokenEnvVar?: string;
}

export interface LiziMcpProvider {
  name: string;
  readonly compactWhenClaudeToolSearchDisabled?: boolean;
  capability?: {
    title: string;
    description: string;
    source: 'builtin' | 'plugin' | 'custom';
    discovery?: { tool: string; args?: Record<string, unknown> };
  };
  isEnabled?(context: LiziMcpSessionContext): boolean;
  toClaudeSdkConfig(context: LiziMcpSessionContext): unknown | null;
  toHostTools?(context: LiziMcpSessionContext): import('./host-tool-runtime.js').HostToolRuntime;
  toCodexMcpConfig?(context: LiziMcpSessionContext): CodexHttpMcpConfig | null;
  getExtraEnv?(context: LiziMcpSessionContext): Promise<Record<string, string> | null> | Record<string, string> | null;
}
