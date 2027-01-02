import { BRAND_NAME } from './branding.js';
import { captureRemoteAccess } from './remoteAccessScope.js';

export type SessionDeleteTarget = 'side-chat' | 'task';

export async function patchSessionWithDeleteTarget<T, P extends { status?: string }>(
  patch: P,
  target: SessionDeleteTarget | undefined,
  invoke: (patch: P & { deleteTarget?: SessionDeleteTarget }) => Promise<T>,
): Promise<T> {
  if (patch.status !== 'deleted' || !target) return invoke(patch);
  try {
    return await invoke({ ...patch, deleteTarget: target });
  } catch (err) {
    if (target === 'side-chat' && err instanceof Error &&
        /(?:^|: Error: )\[INVALID_PARAMS\] field not allowed in patch-meta: deleteTarget$/.test(err.message)) {
      return invoke(patch);
    }
    throw err;
  }
}

export const DEVICE_LINK_SUBSCRIBE_CHANNEL = 'device-link:subscribe';
export const DEVICE_LINK_UNSUBSCRIBE_CHANNEL = 'device-link:unsubscribe';
export const DEVICE_LINK_RECONCILIATION_PROBE_MARKER =
  'device-link:sessions-reconciliation-probe';
export const DEVICE_LINK_MEDIA_FETCH_CHANNEL = 'device-link:media:fetch';
export const DEVICE_LINK_VOICE_TRANSCRIBE_CHANNEL = 'device-link:voice:transcribe';
export const DEVICE_LINK_VOICE_CREDENTIAL_SYNC_CHANNEL = 'device-link:voice:credential-sync';
export const DEVICE_LINK_VOICE_DICTIONARY_LEARNING_CHANNEL = 'device-link:voice:dictionary-learning';
export const DEVICE_LINK_VOICE_DICTIONARY_GET_CHANNEL = 'device-link:voice:dictionary:get';
export const DEVICE_LINK_VOICE_DICTIONARY_MUTATE_CHANNEL = 'device-link:voice:dictionary:mutate';
export const DEVICE_LINK_VOICE_DICTIONARY_SNAPSHOT_CHANNEL =
  'device-link:voice:dictionary:snapshot';
export const DEVICE_LINK_USAGE_WIDGET_SNAPSHOT_CHANNEL = 'device-link:usage-widget:snapshot:v1';

export interface MobileUsageWidgetSource {
  id: string;
  kind: 'subscription' | 'balance';
  name: string;
  logo: 'claude' | 'codex' | 'grok' | 'kimi' | 'cindy' | 'google' | 'route' | null;
  monogram: string;
  value: string | null;
  unit: string | null;
  label: string | null;
  level: 'normal' | 'warn' | 'error';
  fill: number;
  cycleFill?: number | null;
  shortFill?: number | null;
  weekFill?: number | null;
  reserve: boolean;
  emphasized: boolean;
  when: string;
  resetsAtMs: number | null;
  stale?: boolean;
  unusedAtReset?: boolean;
  detail?: MobileUsageWidgetDetail;
  accountCount?: number;
}

export interface MobileUsageWidgetRoute extends MobileUsageWidgetSource {
  sourceId?: string;
  title?: string;
  children?: MobileUsageWidgetRoute[];
}

export interface MobileUsageWidgetRouting {
  defaultScope: string;
  scopes: { id: string; label: string; sources: MobileUsageWidgetRoute[] }[];
  allModelsLabel?: string;
}

export interface MobileUsageWidgetDetail {
  title: string;
  plan: string;
  rings: { fraction: number; color: string }[];
  bigValue: string;
  bigUnit: string | null;
  bigColor: string | null;
  bigCompact: boolean;
  bigCaption: string;
  legend: { label: string; color: string }[];
}

export interface MobileUsageWidgetDay {
  money: [number, number, number];
  acpEstimate?: number;
  acpMissingPrice?: boolean;
  paid: number;
  tokens: [number, number, number, ...number[]];
  models?: number[];
  modelTokens?: number[];
}

export interface MobileUsageWidgetProviderBalance {
  providerId: string;
  name: string;
  fetchedAtMs: number;
  currency: string;
  totalBalance: string;
}

export interface MobileUsageWidgetSnapshot {
  providerBalances?: MobileUsageWidgetProviderBalance[];
  version: 1;
  generatedAtMs: number;
  updatedAtMs: number | null;
  locale: string;
  moneySymbol: string;
  sources: MobileUsageWidgetSource[];
  routing?: MobileUsageWidgetRouting;
  localTokens7d?: number | null;
  usage: {
    scope: 'local' | 'all';
    days: string[];
    daily: MobileUsageWidgetDay[];
    models?: { name: string; harness: 'claude-code' | 'codex' | 'pi' | 'auxiliary' | 'acp' }[];
    otherModelTokens?: { name: string; tokens: number }[];
  };
  strings: Record<string, string>;
}

export type MobileUsageWidgetSnapshotResult =
  | { ok: true; snapshot: MobileUsageWidgetSnapshot }
  | { ok: false; reason: 'unavailable' };

export type MobileVoiceCredentialSyncAsr = {
  provider: string;
  model: string;
  auth: 'api-key' | 'codex';
  mode: string;
  endpointPath?: string;
  pcmSampleRate?: number;
  protocolProfile?: string;
  resourceId?: string;
  litellmHeaderModel?: string;
};

export type MobileVoiceCredentialSyncRefiner = {
  provider: string;
  model: string;
  auth: 'api-key' | 'codex';
  transport: 'litellm-chat-completions' | 'codex-responses';
  endpointPath?: '/v1/chat/completions';
};

export type MobileVoiceCredentialSyncDictionaryEntry = {
  text: string;
  frequency?: number;
  aliases?: Array<{
    text: string;
    count?: number;
  }>;
};

export type MobileVoiceCredentialSyncSettings = {
  language: string;
  refinementEnabled: boolean;
  playInteractionSound: boolean;
  refinementInstructions?: string;
  dictionaryEntries?: MobileVoiceCredentialSyncDictionaryEntry[];
  voiceInputHistory?: string[];
};

export type MobileVoiceCredentialSyncResult = {
  temporary: true;
  credentialVersion: 1;
  issuedAt: string;
  proxyBaseUrl: string;
  proxyApiKey: string;
  asr: MobileVoiceCredentialSyncAsr;
  asrProviderChain?: MobileVoiceCredentialSyncAsr[];
  refiner: MobileVoiceCredentialSyncRefiner;
  refinerProviderChain?: MobileVoiceCredentialSyncRefiner[];
  settings?: MobileVoiceCredentialSyncSettings;
};

export type MobileVoiceDictionarySnapshotResult =
  | {
      ok: true;
      entries: MobileVoiceCredentialSyncDictionaryEntry[];
      stateVector?: Record<string, string>;
      emittedAt?: number;
    }
  | {
      ok: false;
      error: string;
    };

export type MobileVoiceDictionaryMutateRequest =
  | {
      action: 'add';
      text: string;
      aliases?: string[];
    }
  | {
      action: 'edit';
      originalText: string;
      text: string;
      aliases: string[];
    }
  | {
      action: 'delete';
      text: string;
    };

export type MobileVoiceDictionaryMutateResult =
  | {
      ok: true;
      snapshot: MobileVoiceDictionarySnapshotResult;
    }
  | {
      ok: false;
      error: string;
    };

export type MobileVoiceDictionaryLearningRequest = {
  source: 'mobile';
  rawTranscriptText?: string;
  beforeText: string;
  afterText: string;
  context?: {
    uiLanguage?: string;
    sourceLanguage?: string;
    selectionBefore?: string;
    selectionAfter?: string;
  };
};

export type MobileVoiceDictionaryLearningAction = {
  action: 'add_candidate' | 'add_entry' | 'update_entry';
  term: string;
  aliases: string[];
  type:
    | 'product_name'
    | 'project_name'
    | 'technical_term'
    | 'person_name'
    | 'team_name'
    | 'code_name'
    | 'phrase'
    | 'other';
  confidence: 'high' | 'medium' | 'low';
  reason?: string;
};

export type MobileVoiceDictionaryLearningResult =
  | {
      ok: true;
      actions: MobileVoiceDictionaryLearningAction[];
      elapsedMs: number;
      ignoreReason?: string | null;
    }
  | {
      ok: false;
      error: string;
    };

export type MobileGoalStatus = 'active' | 'paused' | 'blocked' | 'complete' | 'budgetLimited' | 'usageLimited';

export interface MobileGoalStatusPayload {
  sessionId: string;
  status: MobileGoalStatus;
  objective: string;
  turnsUsed: number;
  tokensUsed: number;
  maxTurns: number | null;
  noProgressLimit: number | null;
  budgetTokens: number | null;
  usageResetAt: number | null;
  startedAt: number;
  lastReason: string | null;
  waitingSince?: number | null;
}

export interface MobileGoalStatusUpdate {
  sessionId: string;
  goal: MobileGoalStatusPayload | null;
}

export interface MobileGoalLimitsInput {
  maxTurns: number | null;
  budgetTokens: number | null;
  noProgressLimit: number | null;
}

export interface MobileCodexRateLimitWindow {
  usedPercent: number;
  windowMinutes?: number | null;
  resetsAt?: number | null;
}

export interface MobileCodexRateLimitSnapshot {
  limitId?: string | null;
  limitName?: string | null;
  primary?: MobileCodexRateLimitWindow | null;
  secondary?: MobileCodexRateLimitWindow | null;
  planType?: string | null;
  rateLimitReachedType?: string | null;
}

export interface MobileCodexRateLimitAccount {
  email: string | null;
  accountId: string | null;
  planType: string | null;
}

export interface MobileCodexRateLimitResetCredit {
  resetOffer?: MobileCodexRateLimitResetOffer | null;
  status: 'available' | 'redeeming' | 'redeemed' | 'unknown';
  resetType: 'codexRateLimits' | 'unknown';
  grantedAt: number;
  expiresAt: number | null;
  title: string | null;
  description: string | null;
}

export interface MobileCodexRateLimitResetOffer {
  retryOnly?: boolean;
  idempotencyKey: string;
  expiresAt: number | null;
  validUntil: number;
}

export interface MobileCodexRateLimitsResult {
  autoUse?: CodexResetAutoUseState;
  providerId?: string;
  account: MobileCodexRateLimitAccount;
  rateLimits: MobileCodexRateLimitSnapshot;
  rateLimitsByLimitId: Record<string, MobileCodexRateLimitSnapshot> | null;
  rateLimitResetCredits: {
    availableCount: number;
    credits: MobileCodexRateLimitResetCredit[] | null;
  } | null;
  resetOffer: MobileCodexRateLimitResetOffer | null;
}

export interface CodexResetAutoUseSettings {
  enabled: boolean;
  lowQuota: boolean;
  minimumDays: number;
  expiring: boolean;
  expiryMinutes: number;
}

export interface CodexResetAutoUseState {
  accountKey: string;
  settings: CodexResetAutoUseSettings;
  customized: boolean;
  lastUsedAt: number | null;
}

export interface MobileCodexRateLimitResetResult {
  providerId?: string;
  outcome: 'reset' | 'nothingToReset' | 'noCredit' | 'alreadyRedeemed';
  rateLimits: MobileCodexRateLimitsResult | null;
}

export interface MobileSessionAgentSwitchIntent {
  preparation?: 'preparing' | 'failed';
  preparationError?: string;
  targetAgentKind: 'claude-code' | 'codex' | 'pi';
  model: string;
  providerId: string | null;
  effort?: string;
  fastMode?: boolean | 'ultrafast';
}

export interface MobileSessionAgentSwitchResult {
  switched: boolean;
  agentKind: 'claude-code' | 'codex' | 'pi';
  model: string;
  engineReady: boolean;
  deferred?: boolean;
}

export const CREATE_SESSION_AND_ENQUEUE_CHANNEL = 'maker:session:create-and-enqueue';

export interface CreateSessionAndEnqueueModelRoute {
  routeId: string;
  isSourceRoute?: boolean;
  taskEffort?: string;
  hasImages?: boolean;
  keptModelName?: string;
}

export interface CreateSessionAndEnqueueWorktree {
  onDemand?: boolean;
  agentKind?: string;
  sparseProfile?: string;
  workingDir: string;
  baseRepo?: string;
  sourceBranch?: string;
  recoveryKey?: string;
}

export interface CreateSessionAndEnqueueRequest {
  id: string;
  agentKind: 'claude-code' | 'codex' | 'pi' | 'acp';
  model: string;
  workingDir?: string;
  projectDir?: string;
  workspaceKind?: 'project' | 'dialogue';
  title?: string;
  effort?: string;
  displayReasoning?: string;
  permissionMode?: string;
  providerId?: string;
  planMode?: boolean;
  fastMode?: boolean | 'ultrafast';
  deferRuntimeStart?: boolean;
  extraDirs?: string[];
  writableDirs?: string[];
  agentDeviceId?: string;
  remoteHostId?: string;
  modelRoute?: CreateSessionAndEnqueueModelRoute;
  worktree?: CreateSessionAndEnqueueWorktree;
  orcaEnable?: Record<string, unknown>;
  firstMessage: Record<string, unknown>;
  enqueueOpts?: { sendAtMs?: number };
}

export interface CreateSessionAndEnqueueResult {
  status: 'accepted' | 'archived' | 'deleted';
  sessionId: string;
  agentKind?: string;
  workDir?: string;
  session?: Record<string, unknown>;
  projection?: Record<string, unknown>;
  worktreeProvisioning?: boolean;
  worktreeFallbackToBaseDir?: boolean;
  modelRouteApplied?: boolean;
  resolvedModelRoute?: Record<string, unknown>;
  orcaApplied?: boolean;
  orcaError?: string;
}

export const MOBILE_REMOTE_INVOKE_CHANNELS = [
  'ghosts:composer-list',
  'maker:create-session',
  CREATE_SESSION_AND_ENQUEUE_CHANNEL,
  'maker:get-capabilities',
  'maker:provider:list',
  'local-db:sessions:get',
  'local-db:conversations:search',
  'local-db:sessions:patch-meta',
  'local-db:messages:dismiss-error',
  'local-db:sessions:ack-interrupted',
  'maker:regenerate-title',
  'maker:predict-prompt',
  'local-db:messages:list',
  'local-db:messages:view',
  'local-db:messages:work-details',
  'local-db:messages:view-intent',
  'local-db:messages:around',
  'local-db:messages:around-client-id',
  'local-db:messages:nav-index',
  'maker:send',
  'maker:list-active',
  'maker:set-model',
  'maker:switch-session-agent',
  'maker:get-session-agent-switch-intent',
  'maker:set-effort',
  'maker:set-permission-mode',
  'maker:set-fast-mode',
  'maker:set-thinking-enabled',
  'maker:set-extra-dirs',
  'maker:set-session-model-pref',
  'maker:apply-new-maker-draft-pref',
  'maker:get-new-maker-defaults',
  'maker:composer-draft:get',
  'maker:composer-draft:list',
  'maker:composer-draft:mutate',
  'maker:apply-new-maker-worktree-pref',
  'maker:get-new-maker-worktree-branch-pref',
  'maker:apply-new-maker-worktree-branch-pref',
  'maker:usage:model-pricing',
  'local-db:messages:estimatedSessionValue',
  'maker:usage:codex-rate-limits',
  'maker:usage:codex-rate-limit-reset',
  'maker:usage:codex-reset-auto-use',
  'maker:usage:claude-subscription',
  'maker:usage:xai-subscription',
  'maker:claude-session-route:get',
  DEVICE_LINK_USAGE_WIDGET_SNAPSHOT_CHANNEL,
  'maker:api-key:present',
  'maker:list-agent-commands',
  'maker:list-agent-skills',
  'maker:scan-at-resources',
  DEVICE_LINK_MEDIA_FETCH_CHANNEL,
  DEVICE_LINK_VOICE_TRANSCRIBE_CHANNEL,
  DEVICE_LINK_VOICE_DICTIONARY_LEARNING_CHANNEL,
  DEVICE_LINK_VOICE_DICTIONARY_GET_CHANNEL,
  DEVICE_LINK_VOICE_DICTIONARY_MUTATE_CHANNEL,
  'maker:get-pending-interactions',
  'maker:resolve-interaction',
  'maker:get-context-usage',
  'maker:goal:set',
  'maker:goal:clear',
  'maker:goal:get-status',
  'maker:goal:pause',
  'maker:goal:resume',
  'maker:goal:update',
  'maker:fork',
  'maker:side-chat:v1',
  'maker:side-chat:list:v1',
  'maker:fork-strip-encrypted',
  'maker:get-session-tree',
  'maker:navigate-session-tree',
  'maker:rewind:preview',
  'maker:rewind:commit',
  'maker:message:delete',
  'maker:close-session',
  'maker:plugins:get-state',
  'maker:session:enable-orca',
  'maker:session:disable-orca',
  'maker:worker:create',
  'maker:worker:dispatch-ui-assignment',
  'maker:orca:execution-devices',
  'maker:worker:switch-focus',
  'maker:worker:idle',
  'maker:worker:acknowledge-done',
  'maker:worker:archive',
  'maker:worker:update',
  'maker:collaboration-settings:get',
  'maker:worker-roles:get',
  'maker:worker-roles:apply',
  'maker:worker-permission-preference',
  'local-db:orca-workflows:list-workers-by-lead',
  'local-db:orca-workflows:get-by-worker-session',
  'maker:schedule:list',
  'maker:schedule:get',
  'maker:schedule:list-templates',
  'maker:schedule:create-from-template',
  'maker:schedule:create',
  'maker:schedule:update',
  'maker:schedule:list-runs',
  'maker:schedule:run-now',
  'maker:schedule:pause',
  'maker:schedule:resume',
  'maker:schedule:delete',
  'maker:schedule:get-inflight-count',
  'maker:schedule:mark-run-read',
  'maker:schedule:mark-schedule-runs-read',
  'maker:schedule:delete-run',
  'notification:clear-session-attention',
  'notification:mark-session-unread',
  'maker:project-automation:remove-schedule',
  'maker:input:get-projection',
  'maker:input:enqueue',
  'maker:input:compact',
  'maker:compact-session',
  'maker:input:steer',
  'maker:input:stop',
  'maker:input:resume',
  'maker:input:retry-last-error',
  'maker:input:clear-error',
  'maker:input:cancel-usage-limit-wait',
  'maker:input:remove',
  'maker:input:update-text',
  'maker:input:update-content',
  'maker:input:move',
  'maker:input:set-expanded',
  'maker:input:set-interaction-lock',
  'maker:input:set-edit-lock',
  'maker:input:set-hold',
  'maker:input:clear-session',
  'fs:list-dir',
  'fs:stat-path',
  'fs:mkdir-p',
  'worktree:detect-cwd',
  'worktree:list-branches',
  'worktree:list-sparse-profiles',
  'worktree:suggest-name',
  'worktree:create',
  'worktree:discard-precreated',
  'worktree:cancel-precreated',
  'text-file:read-preview',
  'file-browser:remote-op',
] as const;

export type MobileRemoteInvokeChannel = (typeof MOBILE_REMOTE_INVOKE_CHANNELS)[number];
export type DeviceLinkRelayStatus = 'online' | 'connecting' | 'stopped';

const PERMANENT_REMOTE_ERROR_MARKERS = [
  'REMOTE_DISABLED',
  'CHANNEL_NOT_ALLOWED',
  'DEVICE_UNRESPONSIVE',
] as const;

export const PEER_APP_UNAVAILABLE_REMOTE_ERROR_MARKERS = [
  'CINDY_APP_UPGRADING',
  'CINDY_UPSTREAM_DISCONNECTED',
  'CINDY_UPSTREAM_SUPERSEDED',
  'CINDY_DAEMON_UPGRADING',
  'REMOTE_DAEMON_STOPPED',
] as const;

export const PEER_APP_NOT_RUNNING_REMOTE_ERROR_MARKER = 'CINDY_UPSTREAM_DISCONNECTED';

const TRANSIENT_REMOTE_ERROR_MARKERS = [
  ...PEER_APP_UNAVAILABLE_REMOTE_ERROR_MARKERS,
  'DbClient not ready',
  'NOT_CONNECTED',
  'LINK_NOT_OPEN',
  'BACKPRESSURE',
  'DEVICE_LINK_BUSY',
  'DEVICE_OFFLINE',
  'DEVICE_LINK_TIMEOUT',
  'INVOKE_TIMEOUT',
  'REQUEST_TIMEOUT',
  'NETWORK_UNAVAILABLE',
  'Network request failed',
] as const;

const DEFAULT_MAX_ATTEMPTS = 6;

export interface RemoteRetryOptions {
  maxAttempts?: number;
  sleep?: (ms: number) => Promise<void>;
  shouldRetry?: (error: unknown) => boolean;
}

export function isMobileRemoteInvokeChannel(channel: string): channel is MobileRemoteInvokeChannel {
  return (MOBILE_REMOTE_INVOKE_CHANNELS as readonly string[]).includes(channel);
}

export function relayStatusLabel(status: DeviceLinkRelayStatus): string {
  switch (status) {
    case 'online':
      return 'Relay 已连接';
    case 'connecting':
      return '正在连接 Relay';
    case 'stopped':
      return 'Relay 未连接';
  }
}

export function relayStatusHint(status: DeviceLinkRelayStatus, lastSyncedAt: number | null): string {
  if (status === 'online') {
    return lastSyncedAt ? `上次同步 ${formatClock(lastSyncedAt)}` : '可以同步远程任务。';
  }
  if (status === 'connecting') return '网络恢复后会自动重新订阅远程任务。';
  return '回到前台或重新登录后会恢复连接。';
}

export type DeviceLinkConnectionIssueKind =
  | 'auth-failed'
  | 'device-removed'
  | 'replaced'
  | 'too-many-connections'
  | 'version-mismatch'
  | 'unstable';

export function connectionIssueTitle(kind: DeviceLinkConnectionIssueKind): string {
  switch (kind) {
    case 'auth-failed':
      return '登录已失效';
    case 'device-removed':
      return '设备已移除';
    case 'replaced':
      return '连接被顶替';
    case 'too-many-connections':
      return '连接数已达上限';
    case 'version-mismatch':
      return '版本不匹配';
    case 'unstable':
      return '连接反复断开';
  }
}

export function connectionIssueHint(kind: DeviceLinkConnectionIssueKind): string {
  switch (kind) {
    case 'auth-failed':
      return '登录状态已过期，请退出后重新登录。';
    case 'device-removed':
      return '请退出后重新登录，以重新加入设备列表。';
    case 'replaced':
      return '本设备的连接被另一处相同设备顶替，正在重新连接。';
    case 'too-many-connections':
      return '当前账号同时在线的设备过多，请断开其它设备后重试。';
    case 'version-mismatch':
      return '当前 App 版本与服务端协议不一致，请升级到最新版本。';
    case 'unstable':
      return '本机连接反复断开又重连，远程操作可能一直超时。请检查网络；若持续如此，重启 App 后重试。';
  }
}

const AGENT_NOT_AUTHENTICATED_RE = /^(?:\[[A-Z_]+\] )?(claude-code|codex|pi) not authenticated: ?(.*)$/;

export function describeAgentAuthError(error: string | null | undefined): string | null {
  if (!error) return null;
  const matched = AGENT_NOT_AUTHENTICATED_RE.exec(error.trim());
  if (!matched) return null;
  const agentLabel = matched[1] === 'claude-code' ? 'Claude' : matched[1] === 'pi' ? 'Pi' : 'Codex';
  const goSettings = `请在电脑端 ${BRAND_NAME} 的「设置 → 模型供应商」`;
  switch (matched[2]) {
    case 'no_key':
      return `${agentLabel} 无法使用：电脑端还没有配置可用的 API Key。${goSettings}完成配置后再试。`;
    case 'no_oauth':
      return `${agentLabel} 无法使用：电脑端尚未完成账号授权。${goSettings}重新连接账号后再试。`;
    case 'no_credentials':
      return `${agentLabel} 无法使用：电脑端尚未登录 ${agentLabel}。${goSettings}完成登录后再试。`;
    case 'no_encryption':
      return `${agentLabel} 无法使用：电脑端系统安全存储不可用，读取不到已保存的密钥。请在电脑端检查系统钥匙串（macOS）或系统账户加密（Windows）后重启 ${BRAND_NAME}。`;
    case 'proxy_not_ready':
      return `${agentLabel} 暂时无法使用：电脑端组件尚未就绪。请稍候重试；若持续出现，请重启电脑端 ${BRAND_NAME}。`;
    default:
      return `${agentLabel} 无法使用：电脑端登录凭证不可用。${goSettings}重新登录后再试。（${matched[2] || 'unknown'}）`;
  }
}

export const TASK_BUSY_ARCHIVE_BLOCKED_MESSAGE =
  'Task is still running or preparing to run and cannot be archived.';

export function describeRemoteError(error: string | null): string | null {
  if (!error) return null;
  const agentAuth = describeAgentAuthError(error);
  if (agentAuth) return agentAuth;
  if (error.includes('REMOTE_DISABLED')) return '被控电脑已关闭允许远程控制。';
  if (error.includes('CHANNEL_NOT_ALLOWED')) return '当前电脑端版本不支持这个远程能力。';
  if (error.includes('ACCESS_REVOKED')) return '这台电脑已撤销手机访问权限。';
  if (error.includes('DEVICE_UNRESPONSIVE')) return '电脑端未响应，正在自动重试，请稍后再试。';
  if (error.includes('VERSION_MISMATCH')) return '与服务端协议版本不一致，请升级 App 后重试。';
  if (error.includes('PAYLOAD_TOO_LARGE')) return '这次传输的内容过大，请拆分后重试。';
  if (error.includes('MEDIA_FETCH_FAILED')) return '获取电脑端文件失败，可以稍后重试。';
  if (error.includes('VOICE_TRANSCRIBE_FAILED')) return '语音转写失败，可以重试或改用键盘输入。';
  if (error.includes('LINK_NOT_OPEN')) return '与被控电脑的控制链路已断开，正在重新建立。';
  if (error.includes('PRECONDITION_FAILED')) {
    if (error.includes('ACCOUNT_CHANGED')) return 'Codex 账号或工作区已变化，请刷新额度后重新确认。';
    if (error.includes('OFFER_EXPIRED')) return 'Codex 重置凭证已失效，请刷新额度后重新确认。';
    if (error.includes(TASK_BUSY_ARCHIVE_BLOCKED_MESSAGE)) return '当前任务仍在运行或有后台工作未结束，请先停止后再归档。';
    return '操作条件已变化，请刷新后重新确认。';
  }
  if (error.includes('BACKPRESSURE') || error.includes('DEVICE_LINK_BUSY')) {
    return '远端繁忙，请稍后重试。';
  }
  if (TRANSIENT_REMOTE_ERROR_MARKERS.some((marker) => error.includes(marker))) {
    return '网络或被控端暂时不可用，可以稍后重新同步。';
  }
  if (error.includes('BAD_REQUEST') || error.includes('INTERNAL')) {
    return `远程调用失败，可以稍后重试。（${error}）`;
  }
  return error;
}

function isAsciiErrorCode(value: string): boolean {
  if (value.length === 0) return false;
  for (let i = 0; i < value.length; i += 1) {
    const ch = value.charCodeAt(i);
    const upper = ch >= 65 && ch <= 90;
    const digit = ch >= 48 && ch <= 57;
    if (!upper && !digit && ch !== 95) return false;
  }
  return true;
}

function isAsciiWhitespace(ch: string | undefined): boolean {
  return ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r';
}

export function extractRemoteIpcErrorCode(error: unknown): string | null {
  const structuredCode = readStringField(error, 'code');
  if (structuredCode && structuredCode !== 'IPC_ERROR') {
    return structuredCode;
  }
  const rawMessage = error instanceof Error
    ? error.message
    : readStringField(error, 'message') ?? (typeof error === 'string' ? error : '');
  let rest = rawMessage.trimStart();
  const electronPrefix = "Error invoking remote method '";
  if (rest.startsWith(electronPrefix)) {
    const endQuote = rest.indexOf("':", electronPrefix.length);
    if (endQuote > electronPrefix.length) {
      rest = rest.slice(endQuote + 2).trimStart();
    }
  }
  if (rest.startsWith('Error:')) {
    rest = rest.slice('Error:'.length).trimStart();
  }
  if (rest.startsWith('[IPC_ERROR]')) {
    const after = rest.slice('[IPC_ERROR]'.length);
    if (after.length === 0 || isAsciiWhitespace(after[0])) {
      rest = after.trimStart();
    }
  }
  if (!rest.startsWith('[')) return null;
  const close = rest.indexOf(']');
  if (close <= 1) return null;
  const code = rest.slice(1, close);
  const trailing = rest[close + 1];
  if (!isAsciiErrorCode(code)) return null;
  if (trailing !== undefined && !isAsciiWhitespace(trailing)) return null;
  return code;
}

export function formatRemoteError(error: unknown): string {
  const code = readStringField(error, 'code');
  const message = error instanceof Error ? error.message : String(error);
  if (!code || message.includes(code)) return message;
  return `[${code}] ${message}`;
}

export function humanizeRemoteError(error: unknown): string {
  const text = formatRemoteError(error);
  return describeRemoteError(text) ?? text;
}

export function isAccessRevokedRemoteError(error: unknown): boolean {
  const code = readStringField(error, 'code');
  if (code === 'ACCESS_REVOKED') return true;
  const message = error instanceof Error ? error.message : typeof error === 'string' ? error : '';
  return message.includes('ACCESS_REVOKED') || message.includes('DEVICE_LINK_ACCESS_REVOKED');
}

export function isDeviceUnresponsiveRemoteError(error: unknown): boolean {
  const code = readStringField(error, 'code');
  if (code === 'DEVICE_UNRESPONSIVE') return true;
  const message = error instanceof Error ? error.message : typeof error === 'string' ? error : '';
  return message.includes('DEVICE_UNRESPONSIVE');
}

export function remoteCreateEngineFailureReason(error: string, code?: string): 'binary_not_ready' | 'pi_selection_invalid' | null {
  if (code !== undefined && code !== 'PRECONDITION_FAILED') return null;
  const envelope = /^(?:\[IPC_ERROR\]\s*)?\[PRECONDITION_FAILED\]\s*/.exec(error);
  if (!envelope && code === undefined) return null;
  const message = envelope ? error.slice(envelope[0].length) : error;
  if (message.startsWith('binary_not_ready:')) return 'binary_not_ready';
  if (message.startsWith('pi_selection_invalid:')) return 'pi_selection_invalid';
  return null;
}

export function isTaskBusyArchiveBlockedError(error: unknown): boolean {
  const code = readStringField(error, 'code');
  const message = error instanceof Error ? error.message : typeof error === 'string' ? error : '';
  if (code === 'PRECONDITION_FAILED') return message.includes(TASK_BUSY_ARCHIVE_BLOCKED_MESSAGE);
  return message.includes(`[PRECONDITION_FAILED] ${TASK_BUSY_ARCHIVE_BLOCKED_MESSAGE}`);
}

export function isPreconditionFailedRemoteError(error: unknown): boolean {
  const code = readStringField(error, 'code');
  if (code === 'PRECONDITION_FAILED') return true;
  const message = error instanceof Error ? error.message : typeof error === 'string' ? error : '';
  return message.includes('PRECONDITION_FAILED');
}

export function isTransientRemoteError(error: unknown): boolean {
  const text = formatRemoteError(error);
  if (PERMANENT_REMOTE_ERROR_MARKERS.some((marker) => text.includes(marker))) return false;
  return TRANSIENT_REMOTE_ERROR_MARKERS.some((marker) => text.includes(marker));
}

const PEER_APP_NOT_RUNNING_PATTERN = new RegExp(
  `(?:^|[\\[\\]:：(（\\n])\\s*${PEER_APP_NOT_RUNNING_REMOTE_ERROR_MARKER}(?![\\w/-]|\\.\\w)`,
);

export function isPeerAppNotRunningError(error: unknown): boolean {
  const code = readStringField(error, 'code');
  const message = readStringField(error, 'message') ?? String(error);
  const text = code ? `[${code}] ${message}` : message;
  return PEER_APP_NOT_RUNNING_PATTERN.test(text) && isTransientRemoteError(text);
}

export const SHARED_TASK_APP_NOT_RUNNING_MARKER = '[SHARED_TASK_CODE_APP_NOT_RUNNING]';

export function appNotRunningTarget(error: unknown): 'peer' | 'agent' | null {
  const message = readStringField(error, 'message') ?? String(error);
  if (message.includes(SHARED_TASK_APP_NOT_RUNNING_MARKER)) return 'agent';
  if (!isPeerAppNotRunningError(error)) return null;
  return message.includes('[REMOTE_AGENT_') ? 'agent' : 'peer';
}

export async function withTransientRemoteRetry<T>(
  operation: () => Promise<T>,
  opts: RemoteRetryOptions = {},
): Promise<T> {
  const maxAttempts = opts.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
  const sleep = opts.sleep ?? realSleep;
  const accessContinues = captureRemoteAccess();
  let lastError: unknown;

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      return await operation();
    } catch (err) {
      lastError = err;
      const canRetry = attempt < maxAttempts - 1
        && isTransientRemoteError(err)
        && accessContinues(err)
        && (opts.shouldRetry ? opts.shouldRetry(err) : true);
      if (!canRetry) throw err;
      await sleep(backoffMs(attempt));
      if (!accessContinues(err)) throw err;
    }
  }

  throw lastError;
}

function backoffMs(attempt: number): number {
  return Math.min(250 * 2 ** attempt, 3000);
}

function realSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function formatClock(timestamp: number): string {
  const date = new Date(timestamp);
  return [
    date.getHours().toString().padStart(2, '0'),
    date.getMinutes().toString().padStart(2, '0'),
    date.getSeconds().toString().padStart(2, '0'),
  ].join(':');
}

function readStringField(value: unknown, key: string): string | null {
  if (!value || typeof value !== 'object') return null;
  const raw = (value as Record<string, unknown>)[key];
  return typeof raw === 'string' ? raw : null;
}
