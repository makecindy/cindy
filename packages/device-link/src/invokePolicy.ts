import { DL_SESSION_HANDOFF_CHANNEL, INVOKE_TIMEOUT_OVERRIDES_MS } from './allowlist.js';
import { REMOTE_DESKTOP_CHANNEL, REMOTE_DESKTOP_HEARTBEAT_TIMEOUT_MS } from './remoteDesktop.js';
import { REMOTE_DESKTOP_THUMBNAIL_CHANNEL } from './remoteDesktopThumbnail.js';
import { REMOTE_DESKTOP_ICE_CONFIG_TIMEOUT_MS } from './remoteDesktopIce.js';
import {
  TASK_MIGRATION_CHANNEL,
  TASK_MIGRATION_ESTIMATE_TIMEOUT_MS,
  TASK_MIGRATION_RECEIVE_TIMEOUT_MS,
} from './taskMigration.js';
import type { InvokePayload } from './protocol.js';
import { REMOTE_AGENT_CHANNEL, isRemoteAgentReadInvoke, remoteAgentInvokeHoldMs } from './remoteAgent.js';
import { FILE_PEER_CHANNEL, FILE_PEER_STREAM_RPC_MAX_TIMEOUT_MS } from './filePeer.js';
import { PROVIDER_GROUP_REMOTE_CHANNEL } from './providerGroup.js';
import { SSH_ACCESS_CHANNEL } from './sshAccess.js';
import {
  DL_VOICE_CALL_CHANNEL,
  REMOTE_VOICE_CALL_AUDIO_TIMEOUT_MS,
  REMOTE_REPLY_SEGMENT_TIMEOUT_MS,
  REMOTE_VOICE_CALL_START_TIMEOUT_MS,
} from './voiceCall.js';
import {
  DL_REMOTE_TERMINAL_CHANNEL,
  REMOTE_TERMINAL_OPEN_TIMEOUT_MS,
  REMOTE_TERMINAL_OP_TIMEOUT_MS,
} from './remoteTerminal.js';

/** These reads may wait behind current-task work. Not a retry or authorization policy.
 * sessions:list also serves initial loading and recovery probes, so it stays foreground.
 */
const BACKGROUND_INVOKE_CHANNELS = new Set([
  // Shared/device model pickers preload these together (including one capability
  // read per engine). They must use the existing background cap rather than fill
  // all ordinary slots and delay navigation or live model/context mutations.
  'maker:provider:list',
  'maker:get-capabilities',
  // 同一批模型选择器预读：插件引擎列表与刷新请求。
  'maker:list-plugin-engines',
  // 同一批模型选择器预读：经被控电脑代读的远程/分享模型目录与插件引擎清单。
  'maker:model-catalog:read',
  // 同一批预读：被控电脑的模型组列表与任务托管状态/换源提议(只读)。
  'model-groups:get',
  'model-groups:get-session-binding',
  'model-groups:switch-offer',
  'maker:refresh-plugin-engines',
  'maker:get-plugin-engine-usage',
  'maker:list-available-agents',
  'maker:agent:status',
  'maker:model-context-limit:get',
  'git-context:pr-refs:list',
  'git-context:pr-status',
  'git-context:mr-status',
  'maker:remote-resources:manifest',
  'maker:remote-resources:list',
  'maker:schedule:list-sidebar-index-runs',
  'maker:usage:device-rows',
  'maker:usage:zhipu-coding-plan',
  // Authorized display-only quota/history; never starts a model task.
  'provider-share:insights:v1',
  // A guest moving a Device Link share to Agent-Net in the background; nobody waits on it.
  'provider-share:agent-net-link:v1',
  // 远程任务状态栏的定时复查(每 15 秒两次只读);后台任务面板挂载水合同用,可让位于用户操作。
  'maker:session-background-activity',
  'maker:session-background-tasks:list',
  // Next-prompt suggestion after a turn completes: a model request the host answers in
  // ~2 s. Nobody waits on it, so it must not hold a foreground slot while the user sends.
  'maker:predict-prompt',
  'sidebar-settings:get-project-order',
  'sidebar-settings:get-project-auto-icon',
  'sidebar-settings:get-project-icon-image',
  // 打字时的 Agent 预热是尽力而为的提示，排在用户正在等待的请求之后。
  'maker:session:prewarm',
  // SSH access status reads and key enrolment run in the background after an announce; nobody waits on them.
  SSH_ACCESS_CHANNEL,
  // Monitor wall thumbnails yield to active task interactions and live controls.
  REMOTE_DESKTOP_THUMBNAIL_CHANNEL,
]);

export function isBackgroundInvoke(channel: string, args?: readonly unknown[]): boolean {
  if (BACKGROUND_INVOKE_CHANNELS.has(channel)) return true;
  if (channel === REMOTE_DESKTOP_CHANNEL) {
    const request = args?.[0];
    if (!request || typeof request !== 'object' || Array.isArray(request)) return false;
    const op = (request as { op?: unknown }).op;
    return op === 'screens';
  }
  if (channel !== PROVIDER_GROUP_REMOTE_CHANNEL) return false;
  const request = args?.[0];
  if (!request || typeof request !== 'object' || Array.isArray(request)) return false;
  const row = request as { action?: unknown; display?: unknown; command?: { action?: unknown } };
  // Live routing views, pick, leases, permission decisions and writes retain
  // their existing priority. Only explicit settings/display reads can wait.
  return (row.action === 'view' && row.display !== undefined)
    || (row.action === 'manage-share' && row.command?.action === 'quota-account');
}

/**
 * Writes the person is actively waiting on: sending, steering or stopping a turn and
 * answering an interaction. Every relay round trip costs ~0.5 s, so one of these queued
 * behind a dozen history/list reads is exactly the slowness users feel. Both ends grant
 * them a small admission allowance beyond the ordinary limits (InvokeScheduler on the
 * controller, dispatch admission on the host); nothing here changes authorization,
 * retries or timeouts, and a listed channel still needs its allowlist entry.
 * Queue-management edits (reorder, expand, rename) stay foreground: the UI applies them
 * optimistically and nobody waits on their round trip.
 */
const INTERACTIVE_INVOKE_CHANNELS = new Set([
  'maker:create-session',
  'maker:send',
  'maker:abort-session',
  'maker:input:enqueue',
  'maker:input:steer',
  'maker:input:stop',
  'maker:input:resume',
  'maker:input:retry-last-error',
  'maker:input:remove',
  'maker:resolve-interaction',
  'maker:agent-task:stop',
]);

export function isInteractiveInvoke(channel: string, args?: readonly unknown[]): boolean {
  if (INTERACTIVE_INVOKE_CHANNELS.has(channel)) return true;
  if (channel === DL_VOICE_CALL_CHANNEL) {
    const request = args?.[0];
    if (!request || typeof request !== 'object' || Array.isArray(request)) return false;
    const op = (request as { op?: unknown }).op;
    return op === 'start' || op === 'play-opening-greeting' || op === 'audio'
      || op === 'finish-utterance' || op === 'set-muted'
      || op === 'interrupt' || op === 'set-question' || op === 'ping' || op === 'end';
  }
  if (channel === DL_REMOTE_TERMINAL_CHANNEL) {
    const request = args?.[0];
    if (!request || typeof request !== 'object' || Array.isArray(request)) return false;
    const op = (request as { op?: unknown }).op;
    return op === 'open' || op === 'write' || op === 'resize'
      || op === 'read' || op === 'ping' || op === 'restart' || op === 'close';
  }
  if (channel !== REMOTE_AGENT_CHANNEL) return false;
  const request = args?.[0];
  if (!request || typeof request !== 'object' || Array.isArray(request)) return false;
  const { op, method, payload } = request as { op?: unknown; method?: unknown; payload?: unknown };
  // Keep bulk HTTP replies, execution frames, uploads and polls out of the
  // control allowance. Inspect only inline reply metadata, never decompress
  // or resolve uploaded bodies here. Host validation/authorization is unchanged.
  if (op === 'reply' && payload && typeof payload === 'object' && 'json' in payload) {
    const reply = payload.json;
    return !!reply && typeof reply === 'object' && 'type' in reply
      && (reply.type === 'interaction' || reply.type === 'callback' || reply.type === 'error');
  }
  if (op === 'close') return true;
  return op === 'call' && (method === 'send' || method === 'steer' || method === 'abort'
    || method === 'requestGracefulStop' || method === 'stopBackgroundTask');
}

export type InvokePriority = 'interactive' | 'foreground' | 'background';

/** A caller's background hint never demotes an interactive write. */
export function resolveInvokePriority(channel: string, backgroundHint?: boolean, args?: readonly unknown[]): InvokePriority {
  if (isInteractiveInvoke(channel, args)) return 'interactive';
  return (backgroundHint ?? isBackgroundInvoke(channel, args)) ? 'background' : 'foreground';
}

/** Control traffic must not wait behind business operations to maintain a link/lease. */
export function bypassInvokeScheduling(payload: InvokePayload): boolean {
  if (payload.channel === 'device-link:subscribe' || payload.channel === 'device-link:unsubscribe') return true;
  const request = payload.args?.[0];
  if (payload.channel === DL_VOICE_CALL_CHANNEL && !!request &&
    typeof request === 'object' && 'op' in request && (request.op === 'ping' || request.op === 'interrupt' || request.op === 'end')) {
    return true;
  }
  if (payload.channel === DL_REMOTE_TERMINAL_CHANNEL && !!request &&
    typeof request === 'object' && 'op' in request && (request.op === 'ping' || request.op === 'close')) {
    return true;
  }
  return payload.channel === 'device-link:remote-desktop:v1' && !!request &&
    typeof request === 'object' && 'op' in request && request.op === 'heartbeat';
}

/**
 * mobile 侧 invoke 超时解析(优先级:mobile 精确表 → schedule 前缀规则 →
 * 协议契约表 → undefined = client 默认 15s)。
 *
 * 背景:mobile 把默认请求超时从 30s 收紧到 15s 后,凡是桌面端有更长执行预算的
 * 通道都必须在这里保住原有窗口,否则合法慢操作会被提前掐断(review 三轮反馈):
 *  - media:fetch:桌面拉文件传 OSS,最大 2GB;
 *  - file-browser:remote-op:searchCollect 桌面执行预算 20s(SEARCH_COLLECT_TIMEOUT_MS);
 *  - maker:schedule:*:桌面 handler 会等 scheduler 就绪(READINESS_TIMEOUT_MS=30s,
 *    冷启动 / 登出登录窗口内就绪可能落在 15-30s),40s = 就绪上限 + 执行余量;
 *  - voice:dictionary-learning:桌面 advisor 走 managed refiner,单次尝试空闲窗
 *    12s(VOICE_INPUT_MANAGED_REFINER_IDLE_TIMEOUT_MS)且主模型卡住会换备选
 *    profile 再试,合法执行可超 15s;误超时会让后台学习白白计入熔断失败;
 *  - voice:transcribe:桌面端先 downloadToBuffer 从 OSS 拉音频再走批量网关转写,
 *    两段都无更短的执行 deadline,中速/慢网络下合法执行可超 15s,且连续几条
 *    语音误超时就会错误打开设备级熔断;
 *  - maker:fork:桌面端 forkSessionAtMessage 载入完整可见消息前缀 + SDK fork +
 *    事务内批量拷贝,大会话可落在 15-30s;且该操作**非幂等**——误超时后桌面端
 *    仍会建出并广播新会话,用户重试会分叉出重复副本;
 *  - maker:rewind:commit:transcript/DB 读 + SDK/Codex 线程回滚 + Git 文件回退 +
 *    收尾 SQLite 事务,同样非幂等——误超时后对话与文件已被回退,重试会作用在
 *    已变更的历史上;
 *  - maker:get-context-usage:非运行中会话走 lazy-create 分支
 *    (ensureRemoteReadyForSessionStart + bootstrapSession),SSH 工作区仅就绪
 *    等待就允许 20s,再叠会话拉起;15s 会在桌面端继续启动时提前掐断,反复
 *    尝试还会误开设备级熔断;
 *  - maker:usage:codex-rate-limits / codex-rate-limit-reset:账号 app-server
 *    冷启动或 RPC 慢时无更短 deadline;reset 还串行做消耗 + 身份校验 + 额度
 *    刷新且有真实副作用,误超时后桌面会继续完成消耗,重试有重复扣减风险;
 *  - maker:send:makerSendTransaction 接收消息前会等
 *    ensureRemoteReadyForSessionStart(SSH 就绪窗口 20s)再落库/派发;误超时后
 *    桌面仍会接收并发出该消息,用户重试会把同一条消息发两遍;
 *  - maker:regenerate-title:桌面路径先读取来源凭证(可能要刷新 token,最长 ~10s)
 *    再发标题请求(自身 TITLE_TIMEOUT_MS=12s),合法总预算 ~22s;
 *  - maker:message:delete:桌面提交删除前先读 handoff 历史并 await
 *    maker.closeSession(Claude 远端 close 的 cc-manager RPC 自带 15s 超时),
 *    合法可贴着 15s 边界;破坏性操作,误超时后删除实际已生效,mobile 却报失败;
 *  - maker:goal:set / goal:resume:GoalController.ensureSession 的
 *    restoreSessionForGoal 同样 await createSession 重启持久化 agent,冷启动
 *    可超 15s;两者都有真实副作用(set 落库目标并发首轮,resume 先标 active),
 *    误超时后重试会改动/重启已在跑的 goal。
 *  - maker:session:enable-orca / maker:worker:create:建 Worker 前被控端要等 SSH 远端
 *    就绪(ensureRemoteReadyForSessionStart)再启动 agent,冷启动可超 30s;误超时后
 *    被控端仍会建成 Worker,手机重试会建出第二个。预算与桌面 dispatch-ui-assignment
 *    同为 65s,超时后手机按 Worker 列表回查,不当作失败。
 * 新增合法慢通道优先登记协议契约表(桌面控制端共用),仅 mobile 特有差异放这里。
 */
export const MOBILE_INVOKE_TIMEOUT_OVERRIDES_MS: Record<string, number> = {
  // Even a small row count can contain one large message: the Android weak-link
  // regression took ~18s to deliver 200KB. Do not enqueue another copy at 15s.
  'local-db:messages:list': 30_000,
  'local-db:messages:view': 30_000,
  'local-db:messages:work-details': 30_000,
  'device-link:media:fetch': 30_000,
  'device-link:voice:dictionary-learning': 30_000,
  'device-link:voice:transcribe': 30_000,
  'file-browser:remote-op': 30_000,
  'maker:fork': 30_000,
  // Readable-history recovery also loads history, may start Codex, and copies messages.
  // Keep the normal fork window; a timeout does not cancel the host-side operation.
  'maker:fork-strip-encrypted': 30_000,
  'maker:get-context-usage': 30_000,
  'maker:goal:resume': 30_000,
  'maker:goal:set': 30_000,
  'maker:message:delete': 30_000,
  'maker:regenerate-title': 30_000,
  'maker:rewind:commit': 30_000,
  'maker:session:disable-orca': 65_000,
  'maker:session:enable-orca': 65_000,
  'maker:worker:acknowledge-done': 65_000,
  'maker:worker:archive': 65_000,
  'maker:worker:create': 65_000,
  'maker:worker:idle': 65_000,
  'maker:worker:switch-focus': 65_000,
  'maker:send': 30_000,
  'maker:usage:codex-rate-limit-reset': 30_000,
  'maker:usage:codex-rate-limits': 30_000,
};

export const MOBILE_SCHEDULE_CHANNEL_TIMEOUT_MS = 40_000;

export const BOT_GROUP_SEND_TIMEOUT_MS = 180_000;
export const PI_KERNEL_INSTALL_TIMEOUT_MS = 210_000;
// MCP Apps Host bounds loading at 90s (connection + discovery + HTML). Leave
// room for response delivery without changing other MCP App operation budgets.
export const MCP_APP_OPEN_TIMEOUT_MS = 120_000;

const PROJECT_CLONE_INVOKE_TIMEOUT_MS = 61 * 60_000; // Full clone plus profile persistence.

/**
 * Every action-specific desktop budget `resolveRemoteInvokeTimeoutMs` can return beyond
 * INVOKE_TIMEOUT_OVERRIDES_MS. Hosts size their global orphan/outbox ceilings from both,
 * so a host never gives up before the controller stops waiting.
 */
export const ACTION_INVOKE_TIMEOUTS_MS: readonly number[] = [
  PROJECT_CLONE_INVOKE_TIMEOUT_MS,
  BOT_GROUP_SEND_TIMEOUT_MS,
  MCP_APP_OPEN_TIMEOUT_MS,
  TASK_MIGRATION_ESTIMATE_TIMEOUT_MS,
  TASK_MIGRATION_RECEIVE_TIMEOUT_MS,
];

export function resolveRemoteInvokeTimeoutMs(
  channel: string,
  args?: unknown[],
  platform: 'desktop' | 'mobile' = 'desktop',
): number | undefined {
  const projectRequest = args?.[0] as { create?: unknown; repositoryUrl?: unknown } | undefined;
  if (channel === 'sidebar-settings:set-project-info' && projectRequest?.create === true && projectRequest.repositoryUrl) return PROJECT_CLONE_INVOKE_TIMEOUT_MS;
  const appRequest = args?.[1] as { op?: unknown } | undefined;
  if (channel === 'maker:mcp-apps:v1' && (appRequest?.op === 'open' || appRequest?.op === 'open-session')) return MCP_APP_OPEN_TIMEOUT_MS;
  // A file connection's RPC on the invoke channel waits as long as it did on the data channel (up to 1 hour for a
  // large attachment's finish); the request names its own wait, bounded here.
  const fileRequest = args?.[0] as { action?: unknown; timeoutMs?: unknown } | undefined;
  if (channel === FILE_PEER_CHANNEL && fileRequest?.action === 'stream-rpc' && Number.isSafeInteger(fileRequest.timeoutMs)
    && (fileRequest.timeoutMs as number) > 15_000) return Math.min(fileRequest.timeoutMs as number, FILE_PEER_STREAM_RPC_MAX_TIMEOUT_MS);
  // Group sends can materialize phone attachments, upload media and then submit the message.
  // Only this action gets the larger window; a timeout still means an unconfirmed result.
  const groupRequest = args?.[0] as { collectionId?: unknown; actionId?: unknown } | undefined;
  if (channel === 'maker:remote-resources:invoke' && groupRequest?.collectionId === 'bot-groups' && groupRequest.actionId === 'send')
    return BOT_GROUP_SEND_TIMEOUT_MS;
  if (channel === 'maker:remote-resources:invoke' && groupRequest?.collectionId === 'pi-kernel' && groupRequest.actionId === 'install')
    return PI_KERNEL_INSTALL_TIMEOUT_MS;
  if (channel === TASK_MIGRATION_CHANNEL) {
    const request = args?.[0];
    const action = request && typeof request === 'object' && 'action' in request ? request.action : undefined;
    if (action === 'receive') return TASK_MIGRATION_RECEIVE_TIMEOUT_MS;
    // Read-only inventory of a large project (dependencies included) can legitimately exceed 30s.
    if (action === 'estimate') return TASK_MIGRATION_ESTIMATE_TIMEOUT_MS;
    return 30_000;
  }
  const handoffRequest = args?.[0] as { action?: unknown; control?: { action?: unknown } } | undefined;
  if (channel === DL_SESSION_HANDOFF_CHANNEL && handoffRequest?.action === 'control-session'
    && handoffRequest.control?.action === 'compact') {
    return INVOKE_TIMEOUT_OVERRIDES_MS['maker:compact-session'];
  }
  const request = args?.[0];
  if (channel === REMOTE_DESKTOP_CHANNEL && request && typeof request === 'object' && 'op' in request) {
    if (request.op === 'ice' && 'retire' in request && request.retire === true)
      return REMOTE_DESKTOP_ICE_CONFIG_TIMEOUT_MS;
    // Renewals must settle before the 12s lease, independently of slow media offers.
    if (platform === 'mobile' && request.op === 'heartbeat') return REMOTE_DESKTOP_HEARTBEAT_TIMEOUT_MS;
  }
  if (platform === 'desktop') return INVOKE_TIMEOUT_OVERRIDES_MS[channel];
  if (channel === DL_VOICE_CALL_CHANNEL && request && typeof request === 'object' && 'op' in request) {
    const op = (request as { op?: unknown }).op;
    if (op === 'read-segment') return REMOTE_REPLY_SEGMENT_TIMEOUT_MS;
    if (op === 'start') return REMOTE_VOICE_CALL_START_TIMEOUT_MS;
    if (op === 'audio' || op === 'ping') return REMOTE_VOICE_CALL_AUDIO_TIMEOUT_MS;
    return undefined;
  }
  if (channel === DL_REMOTE_TERMINAL_CHANNEL && request && typeof request === 'object' && 'op' in request) {
    const op = (request as { op?: unknown }).op;
    if (op === 'open' || op === 'restart') return REMOTE_TERMINAL_OPEN_TIMEOUT_MS;
    if (op === 'write' || op === 'resize' || op === 'ping' || op === 'close' || op === 'read') {
      return REMOTE_TERMINAL_OP_TIMEOUT_MS;
    }
    return undefined;
  }
  const exact = MOBILE_INVOKE_TIMEOUT_OVERRIDES_MS[channel];
  if (exact !== undefined) return exact;
  if (channel.startsWith('maker:schedule:')) return MOBILE_SCHEDULE_CHANNEL_TIMEOUT_MS;
  return INVOKE_TIMEOUT_OVERRIDES_MS[channel];
}

const PEER_RESET_RETRYABLE_READ_CHANNELS = new Set([
  'worktree:restore-status',
  'local-db:sessions:list',
  'local-db:sessions:get',
  'local-db:sessions:get-many',
  'local-db:conversations:search',
  'local-db:history:messages',
  'local-db:messages:list',
  'local-db:messages:view',
  'local-db:messages:work-details',
  'local-db:messages:around',
  'local-db:messages:around-client-id',
  'local-db:messages:estimatedSessionValue',
  'local-db:recent-workdirs:list',
  'local-db:subagent-runs:list',
  'local-db:subagent-runs:detail',
  'local-db:subagent-runs:transcript',
  'local-db:bots:list',
  'local-db:bots:get',
  'local-db:orca-workflows:get-by-lead',
  'local-db:orca-workflows:get-by-worker-session',
  'local-db:orca-workflows:list-workers-by-lead',
]);

/** Safe to retry after a peer reset; this does not grant permission or allow coalescing. */
/**
 * peer reset 后可重试的边界(按 op 判断)。远程 Agent 的 poll 按游标幂等，重拉不会重复执行；
 * 它的其它 op(open / call / reply / push / close)仍不可重试。
 */
export function isPeerResetRetryableInvoke(channel: string, args?: unknown[]): boolean {
  return isPeerResetRetryableReadChannel(channel) || isRemoteAgentReadInvoke(channel, args);
}

/**
 * 被控端按协议可能刻意挂起这次调用多久才回(长轮询)。两端的慢请求 / 慢执行诊断
 * 在阈值上加上它：一轮 10 秒的空 poll 是正常节奏，不是慢请求；超出挂起上限的
 * 部分、超时与失败仍照常记录。只影响诊断，不改超时、重试或调度。长轮询通道都在
 * 这里登记，不在各处散落通道名判断。
 */
export function invokeIntendedHoldMs(channel: string, args?: unknown[]): number {
  return remoteAgentInvokeHoldMs(channel, args);
}

export function isPeerResetRetryableReadChannel(channel: string): boolean {
  return PEER_RESET_RETRYABLE_READ_CHANNELS.has(channel);
}

/**
 * A completed invocation whose result authorization failed is a separate retry
 * boundary from peer reset, snapshot coalescing, and Host DB admission. Keep
 * this list explicit: list/get names do not prove the handler is read-only.
 * Bot and remote-resource reads can provision, migrate, or reconcile data.
 * The session list's derived backfills are guarded/idempotent; the other
 * entries only read stored session state or the active runtime snapshot.
 */
const COMPLETED_INVOKE_RETRYABLE_READ_CHANNELS: ReadonlySet<string> = new Set([
  'local-db:sessions:list',
  'local-db:sessions:get',
  'local-db:sessions:get-many',
  'local-db:sessions:interrupted-pending',
  'maker:list-active',
]);

export function isCompletedInvokeRetryableReadChannel(channel: string | undefined): boolean {
  return channel !== undefined && COMPLETED_INVOKE_RETRYABLE_READ_CHANNELS.has(channel);
}

const COALESCIBLE_LISTING_CHANNELS: ReadonlySet<string> = new Set([
  'local-db:sessions:list',
  'maker:get-capabilities',
  'maker:provider:list',
  'maker:git-safety:get',
  'maker:schedule:list-sidebar-index-runs',
]);

/**
 * Controller-side single-flight coalescing targets idempotent listing,
 * capability and catalog reads (`local-db:sessions:list`, `maker:get-capabilities`,
 * `maker:provider:list`, `maker:schedule:list-sidebar-index-runs`).
 * Multi-window Desktop renderers, Mobile views, and live-only / non-cached paths
 * all converge at `DeviceLinkClient.invoke` / `AgentNetSessionLinks.invoke`,
 * where `RemoteListingReadCoalescer` deduplicates concurrent identical in-flight
 * reads without introducing a completed-result cache.
 */
export const CONTROLLER_COALESCIBLE_LISTING_CHANNELS: ReadonlySet<string> = new Set([
  'local-db:sessions:list',
  'maker:get-capabilities',
  'maker:provider:list',
  'maker:schedule:list-sidebar-index-runs',
]);

export function isControllerCoalescibleListingChannel(channel: string | undefined): boolean {
  return channel !== undefined && CONTROLLER_COALESCIBLE_LISTING_CHANNELS.has(channel);
}

const MAX_LISTING_KEY_CHARS = 4 * 1024;
const SESSION_LIST_DEFAULT_LIMIT = 20;
const SESSION_LIST_MAX_LIMIT = 1_000;

/**
 * Normalize listing arguments so semantically identical reads share one key while
 * distinct limits, status filters, pinned flags, cursors or extra options stay
 * strictly isolated. When `preserveWireEncodingFlags` is true (transfer/delta
 * caches), wire-shaping options such as `tagCatalog` remain part of the key.
 */
export function normalizeRemoteListingArgsKey(
  channel: string | undefined,
  args: readonly unknown[] | undefined,
  options?: {
    preserveWireEncodingFlags?: boolean;
    allowedChannels?: ReadonlySet<string>;
  },
): { key: string; fresh: boolean } | null {
  const allowed = options?.allowedChannels ?? COALESCIBLE_LISTING_CHANNELS;
  if (!channel || !allowed.has(channel)) return null;
  const rawArgs = args ?? [];
  if (channel === 'maker:schedule:list-sidebar-index-runs') {
    if (rawArgs.length === 0) {
      return { key: `${channel}\u0000[]`, fresh: false };
    }
    const rawOptions = rawArgs[0];
    const plainOptions =
      rawOptions === undefined || rawOptions === null
        ? undefined
        : typeof rawOptions === 'object' && !Array.isArray(rawOptions)
          ? (rawOptions as Record<string, unknown>)
          : null;
    if (rawArgs.length === 1 && plainOptions !== null) {
      const entries: Array<[string, unknown]> = [];
      if (plainOptions) {
        for (const key of Object.keys(plainOptions).sort()) {
          const value = plainOptions[key];
          if (value === undefined) continue;
          // compact:false is semantically identical to omitting the option; compact:true changes the
          // response projection/row set and must stay isolated for both coalescing and delta bases.
          if (key === 'compact' && value === false) continue;
          entries.push([key, value]);
        }
      }
      let serialized: string;
      try {
        serialized = entries.length > 0 ? JSON.stringify([Object.fromEntries(entries)]) : '[]';
      } catch {
        return null;
      }
      const key = `${channel}\u0000${serialized}`;
      return key.length <= MAX_LISTING_KEY_CHARS ? { key, fresh: false } : null;
    }
  }
  if (channel !== 'local-db:sessions:list') {
    let serialized: string;
    try {
      serialized = JSON.stringify(rawArgs);
    } catch {
      return null;
    }
    const key = `${channel}\u0000${serialized}`;
    return key.length <= MAX_LISTING_KEY_CHARS ? { key, fresh: false } : null;
  }

  const rawLimit = rawArgs[0];
  const rawStatus = rawArgs[1];
  const rawOptions = rawArgs[2];
  const validLimit = rawLimit === undefined || rawLimit === null || typeof rawLimit === 'number';
  const validStatus = rawStatus === undefined || rawStatus === null || typeof rawStatus === 'string';
  const plainOptions =
    rawOptions === undefined || rawOptions === null
      ? undefined
      : typeof rawOptions === 'object' && !Array.isArray(rawOptions)
        ? (rawOptions as Record<string, unknown>)
        : null;
  if (rawArgs.length > 3 || !validLimit || !validStatus || plainOptions === null) {
    return null;
  }

  const limit =
    rawLimit === undefined || rawLimit === null
      ? SESSION_LIST_DEFAULT_LIMIT
      : Number.isFinite(rawLimit) && rawLimit > 0
        ? Math.min(Math.max(Math.floor(rawLimit), 1), SESSION_LIST_MAX_LIMIT)
        : rawLimit;
  const status =
    rawStatus === 'active' || rawStatus === 'archived'
      ? rawStatus
      : rawStatus === undefined || rawStatus === null || rawStatus === 'all'
        ? 'all'
        : rawStatus;
  const fresh = plainOptions?.fresh === true;
  const includePinned = plainOptions?.includePinned === true;

  const extraEntries: Array<[string, unknown]> = [];
  if (plainOptions) {
    for (const key of Object.keys(plainOptions).sort()) {
      const value = plainOptions[key];
      if (value === undefined) continue;
      if (key === 'fresh' && typeof value === 'boolean') continue;
      if (key === 'includePinned' && typeof value === 'boolean') continue;
      if (!options?.preserveWireEncodingFlags && key === 'tagCatalog' && value === 1) continue;
      extraEntries.push([key, value]);
    }
  }
  let serialized: string;
  try {
    serialized = JSON.stringify(
      extraEntries.length > 0
        ? [limit, status, includePinned, Object.fromEntries(extraEntries)]
        : [limit, status, includePinned],
    );
  } catch {
    return null;
  }
  const key = `${channel}\u0000${serialized}`;
  return key.length <= MAX_LISTING_KEY_CHARS ? { key, fresh } : null;
}

/**
 * Read freshness is independent of retry safety and Host background admission.
 * sessions:get is a read-after-write recovery boundary, so it never shares an
 * earlier read. A fresh list likewise must not join a snapshot begun before a write.
 */
export function canCoalesceRemoteListing(payload: InvokePayload | undefined): payload is InvokePayload {
  if (!payload || !COALESCIBLE_LISTING_CHANNELS.has(payload.channel)) return false;
  const options = payload.args?.[2];
  return !(payload.channel === 'local-db:sessions:list'
    && options && typeof options === 'object' && !Array.isArray(options)
    && (options as { fresh?: unknown }).fresh === true);
}
