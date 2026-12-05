/**
 * fork-session：消息级 fork 业务函数。
 *
 * 流程：读 source → 校验 target message (user / assistant) → 计算复制边界与
 *      agent 侧截断信息 → 调 SDK fork → SQLite 事务 insert + bulk copy messages。
 *
 * SDK 调用必须在事务外——确定性历史损坏可从 Cindy 消息恢复；其它失败不写 DB。
 * DB 失败时 SDK jsonl 已落盘
 * 变成"孤儿 jsonl"，可接受（数量极少，留给后续清理脚本）。
 */

import { randomUUID } from 'node:crypto';
import type { ForkTarget, ForkOutcome } from '@cindy/maker-shared/fork-request';
import { eq, and, lt, gt, asc, desc, isNull, or, sql, count } from 'drizzle-orm';
import { createId } from '@paralleldrive/cuid2';
import {
  CodexResumePreparationBlockedError,
  isCodexHistoryRecoveryRequired,
  type AgentKind,
  type ForkSdkSessionOptions,
  type ForkSdkSessionResult,
} from '@cindy/maker-core';
import { CODEX_RESUME_NOT_READY_WIRE_MESSAGE } from '@cindy/maker-shared/agent-input-projection';

import { assertCindyMakeSessionAvailable } from '../cindy-make/featureGate.js';
import { isSharedTaskPeer, parseProviderSharePeer, remoteAgentErrorCode } from '@cindy/device-link';
import type { DbClient } from '../localDb/client/DbClient.js';
import { isDbTransportOutcomeUnknown } from '../localDb/client/DbTransport.js';
import type { ForkSessionArgs } from '../localDb/client/tx/types.js';
import { getDbClient } from '../localDb/client/current.js';
import { sessions, messages } from '../localDb/schema.js';
import { sessionToCamel } from '../localDb/mapper.js';
import { computeForkSourceMessagesDigest } from '../localDb/forkRecoverySnapshot.js';
import { inferProviderIdForModel } from '../maker-host/provider-route.js';
import { createBusinessSessionId } from '../sessionIds.js';
import { dbToMakerAgentKind, normalizeDbAgentKind } from '../../shared/agentKindConversion.js';
import { pluginEngineKeyFromProviderId } from '../../shared/pluginEngines.js';
import { copySessionContextWindowBudget, pruneSessionContextWindowBudget } from '../maker-host/session-context-budget-store.js';
import { readBoundClaudeConfigDir } from '../subscription-accounts/store.js';
import type { Session } from '../../renderer/lib/ccAgent.types.js';
import { buildHandoff, handoffPreviewText } from '../maker-ipc/agentHandoff.js';
import { assertTaskActionCurrent } from '../maker-ipc/taskActionAuthorization.js';
import {
  type ClaudeTranscriptAnchorIndex,
  loadClaudeTranscriptAnchorIndex,
  parseClaudeAgentMeta,
  resolveClaudeForkAssistantAnchor,
} from './claudeTranscriptAnchors.js';
import { createLogger } from '../logger.js';

const log = createLogger('maker-orchestration/fork');

export interface ForkRemoteSdkSessionParams {
  ownerRoute: string;
  sourceSessionId: string;
  newSessionId: string;
  agentKind: AgentKind;
  sourceSdkSessionId: string;
  model: string;
  providerId: string | null;
  upToMessageId?: string;
  lastTurnId?: string;
  tailTurnsToDrop?: number;
  forkAtTimestampMs?: number;
  beforeNativeWrite?: () => Promise<void>;
}

export interface ForkOrchestrationPorts {
  forkLocalSdkSession(agentKind: AgentKind, opts: ForkSdkSessionOptions): Promise<ForkSdkSessionResult>;
  forkRemoteSdkSession?: (params: ForkRemoteSdkSessionParams) => Promise<ForkSdkSessionResult>;
  resolveHandoffWindow(
    sessionId: string,
    route: {
      agentKind: AgentKind | 'acp';
      model: string | null | undefined;
      providerId: string | null;
      agentDeviceId?: string | null;
      remoteHostId?: string | null;
      workingBudget?: number | null;
    },
  ): Promise<number | null>;
}

/** fork 内部错误码——由 IPC 层 catch 后映射到对应 IPC 错误码。 */
export type ForkErrorCode =
  | 'SOURCE_NOT_FOUND'
  | 'MESSAGE_NOT_FOUND'
  | 'NOT_USER_MESSAGE'
  | 'NOT_CODEX_SESSION'
  | 'REMOTE_NOT_SUPPORTED'
  | 'SOURCE_NEVER_RAN'
  | 'NO_PRIOR_ASSISTANT'
  | 'CODEX_FORK_STATE_UNAVAILABLE'
  | 'UNSUPPORTED_HISTORY';

const STRIP_FORK_TITLE_PREFIX = '[Fork·已剥离]';

export { listSideChats } from './side-chat-list.js';

// Avoid starting duplicate native forks when a controller retries before a lost reply settles.
const sideChatsInFlight = new Set<string>();

export interface CreateSideChatOptions {
  assertCurrent?: () => Promise<void>;
  beforeNativeWrite?: (scope: 'local' | 'remote') => Promise<void>;
}

/** Shared Electron-free fork & side-chat orchestration used by Desktop and Node Host. */
export function createForkOrchestration(ports: ForkOrchestrationPorts) {
  async function createSideChat(
    sourceSessionId: string,
    childId?: string,
    options?: CreateSideChatOptions,
  ): Promise<Session> {
    if (!childId) return forkSideChat(sourceSessionId, undefined, options);
    if (sideChatsInFlight.has(childId)) throw forkError('UNSUPPORTED_HISTORY', 'Side chat creation is in progress');
    sideChatsInFlight.add(childId);
    try {
      return await forkSideChat(sourceSessionId, childId, options);
    } finally {
      sideChatsInFlight.delete(childId);
    }
  }

  /** Snapshot completed history without waiting for or stopping the parent turn. */
  async function forkSideChat(
    sourceSessionId: string,
    childId?: string,
    options?: CreateSideChatOptions,
  ): Promise<Session> {
    await options?.assertCurrent?.();
    const db = getDbClient().drizzle;
    const [source] = await db.select().from(sessions).where(eq(sessions.id, sourceSessionId)).limit(1);
    if (!source || source.status !== 'active') {
      throw forkError('SOURCE_NOT_FOUND', 'Source task is unavailable');
    }
    // A plugin engine task opens its side chat like a fork: from Cindy's record (forkSessionAtMessage).
    if ((source.source === 'side-chat' && !source.sideChatPromoted) || source.source === 'review' || source.source === 'bot') {
      throw forkError('UNSUPPORTED_HISTORY', 'Open a side chat from the main task');
    }
    if (childId) {
      const [existing] = await db.select().from(sessions).where(eq(sessions.id, childId)).limit(1);
      if (existing) {
        if (existing.source !== 'side-chat' || existing.parentSessionId !== sourceSessionId || existing.status !== 'active' || existing.sideChatPromoted) {
          throw forkError('UNSUPPORTED_HISTORY', 'Side chat ID is unavailable');
        }
        const [history] = await db.select({ total: count() }).from(messages).where(eq(messages.sessionId, childId));
        await assertTaskActionCurrent();
        await options?.assertCurrent?.();
        return sessionToCamel({ ...existing, messageCount: history.total });
      }
    }
    const inFlight = (source.activeTurnStartedAt ?? 0) > (source.lastTurnEndedAt ?? 0);
    const completedBefore = source.lastTurnEndedAt
      ? source.lastTurnEndedAt + 1
      : inFlight ? source.activeTurnStartedAt : undefined;
    // Fork the last completed reply through the next user boundary. Later user
    // rows may be steers; a queued turn's question may also predate its start.
    const [anchor] = await db.select({ clientId: messages.clientId }).from(messages).where(and(
      eq(messages.sessionId, sourceSessionId),
      eq(messages.role, 'assistant'),
      isNull(messages.rewindAt),
      source.clearedAt === null ? undefined : gt(messages.createdAt, source.clearedAt),
      completedBefore ? lt(messages.createdAt, completedBefore) : undefined,
    )).orderBy(desc(messages.createdAt), desc(messageRowid)).limit(1);
    if (!anchor?.clientId) throw forkError('NO_PRIOR_ASSISTANT', 'Wait for the first completed reply');
    return forkSessionAtMessage(sourceSessionId, anchor.clientId, {
      sideChat: true,
      childId,
      assertCurrent: options?.assertCurrent,
      beforeNativeWrite: options?.beforeNativeWrite,
    });
  }

  return {
    createSideChat,
    forkSessionAtMessage: (
      sourceSessionId: string,
      messageClientId: string,
      options?: Parameters<typeof forkSessionAtMessageImpl>[3],
    ) => forkSessionAtMessageImpl(ports, sourceSessionId, messageClientId, options),
    forkSessionStripEncrypted: (sourceSessionId: string) =>
      forkSessionStripEncryptedImpl(ports, sourceSessionId),
  };

  function forkSessionAtMessage(
    sourceSessionId: string,
    messageClientId: string,
    options?: Parameters<typeof forkSessionAtMessageImpl>[3],
  ) {
    return forkSessionAtMessageImpl(ports, sourceSessionId, messageClientId, options);
  }
}

/** 被控端的错误码可能在正文前缀里(桌面 IPC 包装)，也可能直接是 code(中转原样转发)。 */
function isRemoteNativeForkFailure(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return remoteAgentErrorCode(error.message) === 'REMOTE_AGENT_FORK_FAILED'
    || (error as { code?: unknown }).code === 'REMOTE_AGENT_FORK_FAILED';
}

function forkError(code: ForkErrorCode, message: string): Error {
  const err = new Error(message);
  (err as { code?: string }).code = code;
  return err;
}

function codexForkFailureDetail(err: unknown): string {
  if (err instanceof CodexResumePreparationBlockedError) {
    return CODEX_RESUME_NOT_READY_WIRE_MESSAGE;
  }
  return err instanceof Error ? err.message : String(err);
}

function normalizePositiveInt(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}

const messageRowid = sql<number>`rowid`;

type DbAgentKind = 'cc' | 'codex' | 'pi';
/**
 * 'acp' = 插件引擎(docs/plans/acp-plugin-bridge.md)。它的原生历史归插件 Agent 所有，Cindy 不能复制，
 * 分叉只从 Cindy 的记录走：复制可见历史，子任务在同一插件引擎上开全新会话，首条消息带交接。
 */
type ForkEngineKind = DbAgentKind | 'acp';

function forkEngineKind(dbKind: string): ForkEngineKind {
  return dbKind === 'acp' ? 'acp' : normalizeDbAgentKind(dbKind);
}

interface MessagePosition {
  createdAt: number;
  rowid: number | null;
}

interface ForkNativeSource {
  agentKind: ForkEngineKind;
  agentDeviceId: string | null;
  sdkSessionId: string | null;
  model: string;
  providerId: string | null;
  /** 目标所在原生 session 离场的位置；copy 不能把这条未来边界带进子会话。 */
  nextSwitch: MessagePosition | null;
  /** false = 原生会话已因同引擎换窗失效，只复制可见历史，首次发送走交接。 */
  reuseVendorSession: boolean;
  rebuildReason?: 'context-overflow' | 'model-window-switch' | 'pi-prompt-timeout' | 'native-session-recovery' | 'idle-gap';
}

interface ForkTimelineMessage {
  id: string;
  clientId: string;
  role: string;
  content: string;
  toolUseId: string | null;
  agentMeta: string | null;
  agentKind: string | null;
  createdAt: number;
  rowid: number;
}

interface ParsedAgentSwitchBoundary {
  fromAgentKind: ForkEngineKind;
  fromAgentDeviceId?: string | null;
  toAgentKind?: ForkEngineKind;
  fromModel: string | null;
  fromProviderId?: string | null;
  toProviderId?: string | null;
  fromSdkSessionId: string | null;
  handoff?: string;
}

function parseJsonContent(content: string): unknown {
  try {
    return JSON.parse(content) as unknown;
  } catch {
    return content;
  }
}

/** 用实际复制的前缀建立交接，和子任务、恢复卡一起原子保存。 */
function buildForkRecoveryMarker(opts: {
  source: { model: string; providerId: string | null; sdkSessionId: string | null };
  agentKind: ForkEngineKind;
  reason: NonNullable<ForkNativeSource['rebuildReason']>;
  rows: Array<Pick<ForkTimelineMessage, 'clientId' | 'role' | 'content' | 'createdAt' | 'toolUseId' | 'agentMeta' | 'agentKind'>>;
  targetContextWindow?: number | null;
  newMessageIds: Array<{ clientId: string }>;
  sessionId: string;
  now: number;
  chatHistoryOnly?: boolean;
}) {
  const label = opts.agentKind === 'codex' ? 'Codex' : opts.agentKind === 'pi' ? 'Pi'
    : opts.agentKind === 'acp' ? 'plugin' : 'Claude Code';
  const nativeCodexRecovery = !opts.chatHistoryOnly && opts.agentKind === 'codex' && opts.reason === 'native-session-recovery';
  const handoffRows = opts.rows.filter((row) => row.role !== 'error'
    && (nativeCodexRecovery || (row.role !== 'context_rebuild' && row.role !== 'agent_switch')));
  const replay = buildHandoff(handoffRows.map((row) => ({
    role: row.role,
    content: parseJsonContent(row.content),
    createdAt: row.createdAt,
    toolUseId: row.toolUseId,
    agentMeta: row.agentMeta,
  })), {
    fromLabel: label,
    toLabel: label,
    targetContextWindow: opts.targetContextWindow,
    sessionId: opts.sessionId,
    // 新任务不知道原来的空闲间隔，沿用通用的新原生会话交接口径。
    reason: opts.reason === 'idle-gap' ? 'native-session-recovery' : opts.reason,
  });
  return {
    id: createId(),
    clientId: createId(),
    sourceMessagesDigest: computeForkSourceMessagesDigest(opts.rows),
    // fork.session shifts inherited future timestamps before this boundary.
    // Keep the fresh handoff at wall time so an immediate remote /clear hides it.
    createdAt: opts.now,
    content: JSON.stringify({
      reason: opts.reason,
      consumed: false,
      sourceAgentKind: opts.agentKind,
      sourceModel: opts.source.model,
      sourceProviderId: opts.source.providerId,
      ...(nativeCodexRecovery ? { sourceSdkSessionId: opts.source.sdkSessionId } : {}),
      sourceUserClientId: opts.newMessageIds[opts.rows.findLastIndex((row) => row.role === 'user')]?.clientId ?? null,
      ...replay,
      handoffPreview: handoffPreviewText(replay.handoff),
    }),
  };
}

interface ParsedContextRebuildBoundary {
  reason: 'context-overflow' | 'model-window-switch' | 'pi-prompt-timeout' | 'native-session-recovery' | 'idle-gap';
  sourceAgentKind?: ForkEngineKind;
  sourceModel?: string | null;
  sourceProviderId?: string | null;
}

function parseContextRebuildBoundary(content: string): ParsedContextRebuildBoundary | null {
  try {
    const parsed = JSON.parse(content) as Record<string, unknown>;
    if (
      parsed.reason !== 'context-overflow' &&
      parsed.reason !== 'model-window-switch' &&
      parsed.reason !== 'pi-prompt-timeout' &&
      parsed.reason !== 'native-session-recovery' &&
      parsed.reason !== 'idle-gap'
    ) {
      return null;
    }
    return {
      reason: parsed.reason,
      ...(parsed.sourceAgentKind === 'cc' ||
      parsed.sourceAgentKind === 'codex' ||
      parsed.sourceAgentKind === 'pi' ||
      parsed.sourceAgentKind === 'acp'
        ? { sourceAgentKind: parsed.sourceAgentKind }
        : {}),
      ...(typeof parsed.sourceModel === 'string' ? { sourceModel: parsed.sourceModel } : {}),
      ...(Object.hasOwn(parsed, 'sourceProviderId')
        ? {
            sourceProviderId:
              typeof parsed.sourceProviderId === 'string' ? parsed.sourceProviderId : null,
          }
        : {}),
    };
  } catch {
    return null;
  }
}

function parseContextRebuildReason(
  content: string,
): 'context-overflow' | 'model-window-switch' | 'pi-prompt-timeout' | 'native-session-recovery' | 'idle-gap' | null {
  return parseContextRebuildBoundary(content)?.reason ?? null;
}

function parseAgentSwitchBoundary(content: string): ParsedAgentSwitchBoundary | null {
  try {
    const parsed = JSON.parse(content) as Record<string, unknown>;
    if (
      parsed.fromAgentKind !== 'cc' &&
      parsed.fromAgentKind !== 'codex' &&
      parsed.fromAgentKind !== 'pi' &&
      parsed.fromAgentKind !== 'acp'
    )
      return null;
    const toAgentKind =
      parsed.toAgentKind === 'cc' ||
      parsed.toAgentKind === 'codex' ||
      parsed.toAgentKind === 'pi' ||
      parsed.toAgentKind === 'acp'
        ? parsed.toAgentKind
        : undefined;
    return {
      fromAgentKind: parsed.fromAgentKind,
      ...(Object.hasOwn(parsed, 'fromAgentDeviceId')
        ? { fromAgentDeviceId: typeof parsed.fromAgentDeviceId === 'string' ? parsed.fromAgentDeviceId : null }
        : {}),
      toAgentKind,
      fromModel: typeof parsed.fromModel === 'string' ? parsed.fromModel : null,
      ...(Object.hasOwn(parsed, 'fromProviderId')
        ? {
            fromProviderId:
              typeof parsed.fromProviderId === 'string' ? parsed.fromProviderId : null,
          }
        : {}),
      ...(Object.hasOwn(parsed, 'toProviderId')
        ? {
            toProviderId: typeof parsed.toProviderId === 'string' ? parsed.toProviderId : null,
          }
        : {}),
      fromSdkSessionId:
        typeof parsed.fromSdkSessionId === 'string' && parsed.fromSdkSessionId
          ? parsed.fromSdkSessionId
          : null,
      handoff: typeof parsed.handoff === 'string' && parsed.handoff ? parsed.handoff : undefined,
    };
  } catch {
    return null;
  }
}

/**
 * The exit boundary of a plugin engine segment (`fromAgentKind: 'acp'`). parseAgentSwitchBoundary
 * still reads only built-in segments, so every other reader of switch boundaries keeps its behavior.
 */
function parsePluginEngineSwitchExit(content: string): {
  fromModel: string | null;
  fromProviderId: string;
  fromAgentDeviceId?: string | null;
} | null {
  try {
    const parsed = JSON.parse(content) as Record<string, unknown>;
    if (parsed.fromAgentKind !== 'acp' || typeof parsed.fromProviderId !== 'string'
      || !pluginEngineKeyFromProviderId(parsed.fromProviderId)) return null;
    return {
      fromModel: typeof parsed.fromModel === 'string' ? parsed.fromModel : null,
      fromProviderId: parsed.fromProviderId,
      ...(Object.hasOwn(parsed, 'fromAgentDeviceId')
        ? { fromAgentDeviceId: typeof parsed.fromAgentDeviceId === 'string' ? parsed.fromAgentDeviceId : null }
        : {}),
    };
  } catch {
    return null;
  }
}

function parseCodexNativeForkAnchor(raw: string | null): {
  sdkSessionId: string;
  turnId: string;
} | null {
  if (!raw) return null;
  try {
    const meta = JSON.parse(raw) as Record<string, unknown>;
    if (meta.turnCompleted !== true) return null;
    const anchor = meta.nativeForkAnchor;
    if (!anchor || typeof anchor !== 'object' || Array.isArray(anchor)) return null;
    const candidate = anchor as Record<string, unknown>;
    if (
      candidate.agentKind !== 'codex' ||
      candidate.kind !== 'turn' ||
      typeof candidate.sdkSessionId !== 'string' ||
      !candidate.sdkSessionId ||
      typeof candidate.id !== 'string' ||
      !candidate.id
    ) {
      return null;
    }
    return { sdkSessionId: candidate.sdkSessionId, turnId: candidate.id };
  } catch {
    return null;
  }
}

function isBefore(left: MessagePosition, right: MessagePosition): boolean {
  if (left.createdAt !== right.createdAt) return left.createdAt < right.createdAt;
  if (left.rowid === null) return false;
  if (right.rowid === null) return true;
  return left.rowid < right.rowid;
}

/**
 * 找出目标消息真正所属的 vendor session。
 *
 * - 目标之后第一条 agent_switch = 该片段的离场边界，from* 正好描述目标片段；
 * - 没有后续切换 = 目标位于当前片段，直接使用 sessions 当前绑定；
 * - context_rebuild 或 /clear 已让旧 transcript 失效时 fail closed，避免把已删除
 *   的上下文通过历史 vendor session 带回新分支。
 */
async function resolveForkNativeSource(
  sourceSessionId: string,
  source: {
    agentKind: string;
    agentDeviceId?: string | null;
    sdkSessionId: string | null;
    model: string;
    providerId: string | null;
    clearedAt: number | null;
  },
  target: { createdAt: number; rowid: number },
  historyTarget?: ForkTarget,
): Promise<ForkNativeSource> {
  if (source.clearedAt !== null && target.createdAt <= source.clearedAt) {
    throw forkError('UNSUPPORTED_HISTORY', '目标消息位于已清除的上下文中');
  }
  const client = getDbClient();
  const positionParams = [sourceSessionId, target.createdAt, target.createdAt, target.rowid];
  const invalidated = await client.queryOne<{
    id: string;
    content: string;
    created_at: number;
    rowid: number;
  }>(
    `SELECT id, content, created_at, rowid FROM messages
      WHERE session_id = ?
        AND role = 'context_rebuild'
        AND (created_at > ? OR (created_at = ? AND rowid > ?))
      ORDER BY created_at ASC, rowid ASC
      LIMIT 1`,
    positionParams,
  );
  const rebuildBoundary = invalidated ? parseContextRebuildBoundary(invalidated.content) : null;
  const rebuildReason = rebuildBoundary?.reason ?? null;
  if (!historyTarget && invalidated && !rebuildBoundary) {
    throw forkError('UNSUPPORTED_HISTORY', '目标消息对应的历史引擎会话已因上下文重建失效');
  }
  const nextSwitch = await client.queryOne<{
    content: string;
    created_at: number;
    rowid: number;
  }>(
    `SELECT content, created_at, rowid FROM messages
      WHERE session_id = ?
        AND role = 'agent_switch'
        AND rewind_at IS NULL
        AND (created_at > ? OR (created_at = ? AND rowid > ?))
      ORDER BY created_at ASC, rowid ASC
      LIMIT 1`,
    positionParams,
  );
  // An explicitly admitted target starts a fresh engine from Cindy's visible prefix.
  // Only the segment's exit position matters; missing native metadata cannot block it.
  // /clear, rewind, owner checks and the frozen message digest still apply upstream.
  if (historyTarget) {
    return {
      ...historyTarget,
      agentKind: historyTarget.agentKind === 'claude-code' ? 'cc' : historyTarget.agentKind,
      sdkSessionId: null,
      nextSwitch: nextSwitch ? { createdAt: nextSwitch.created_at, rowid: nextSwitch.rowid } : null,
      reuseVendorSession: false,
      rebuildReason: 'native-session-recovery',
    };
  }
  const parsedNextSwitch = nextSwitch ? parseAgentSwitchBoundary(nextSwitch.content) : null;
  const pluginEngineExit = nextSwitch && !parsedNextSwitch
    ? parsePluginEngineSwitchExit(nextSwitch.content)
    : null;
  const exitBoundary = parsedNextSwitch ?? pluginEngineExit;
  // Device ownership belongs to the historical segment, even when a rebuild
  // invalidated its native session. Explicit null means local; legacy records
  // without the field retain the current task's device.
  const agentDeviceId = exitBoundary && Object.hasOwn(exitBoundary, 'fromAgentDeviceId')
    ? exitBoundary.fromAgentDeviceId ?? null : source.agentDeviceId ?? null;
  if (
    nextSwitch &&
    (!invalidated ||
      isBefore(
        { createdAt: nextSwitch.created_at, rowid: nextSwitch.rowid },
        { createdAt: invalidated.created_at, rowid: invalidated.rowid },
      ))
  ) {
    if (pluginEngineExit) {
      // The target sits in a plugin engine segment the task later left: fork it on that engine
      // from Cindy's record (the engine's own history cannot be copied).
      return {
        agentKind: 'acp',
        agentDeviceId,
        sdkSessionId: null,
        model: pluginEngineExit.fromModel ?? source.model,
        providerId: pluginEngineExit.fromProviderId,
        nextSwitch: { createdAt: nextSwitch.created_at, rowid: nextSwitch.rowid },
        reuseVendorSession: false,
        rebuildReason: 'native-session-recovery',
      };
    }
    const parsed = parsedNextSwitch;
    if (!parsed) {
      throw forkError('UNSUPPORTED_HISTORY', '目标消息对应的历史引擎会话不可用');
    }
    // Harness 切换边界可能没有留下可恢复的原生会话编号，例如旧版本
    // 创建的边界、会话迁移或引擎从未真正启动的片段；ACP 插件引擎也无原生分叉。
    // 可见消息仍然是完整的，这时复制历史并在新任务中重建交接，比直接让用户无法 fork 更可靠。
    if (!parsed.fromSdkSessionId || parsed.fromAgentKind === 'acp') {
      const model = parsed.fromModel ?? source.model;
      let providerId: string | null;
      if (Object.hasOwn(parsed, 'fromProviderId')) {
        providerId = parsed.fromProviderId ?? null;
      } else {
        const previousSwitch = await client.queryOne<{ content: string }>(
          `SELECT content FROM messages
            WHERE session_id = ?
              AND role = 'agent_switch'
              AND rewind_at IS NULL
              AND (created_at < ? OR (created_at = ? AND rowid < ?))
            ORDER BY created_at DESC, rowid DESC
            LIMIT 1`,
          positionParams,
        );
        const previousBoundary = previousSwitch
          ? parseAgentSwitchBoundary(previousSwitch.content)
          : null;
        if (
          previousBoundary?.toAgentKind === parsed.fromAgentKind &&
          Object.hasOwn(previousBoundary, 'toProviderId')
        ) {
          providerId = previousBoundary.toProviderId ?? null;
        } else if (parsed.fromAgentKind === forkEngineKind(source.agentKind)) {
          providerId = source.providerId;
        } else if (parsed.fromAgentKind === 'codex') {
          providerId = inferProviderIdForModel(model, 'codex');
        } else {
          providerId = null;
        }
      }
      return {
        agentKind: parsed.fromAgentKind,
        agentDeviceId,
        sdkSessionId: null,
        model,
        providerId,
        nextSwitch: { createdAt: nextSwitch.created_at, rowid: nextSwitch.rowid },
        reuseVendorSession: false,
        rebuildReason: 'native-session-recovery',
      };
    }
    const model = parsed.fromModel ?? source.model;
    let providerId: string | null;
    if (Object.hasOwn(parsed, 'fromProviderId')) {
      providerId = parsed.fromProviderId ?? null;
    } else {
      const previousSwitch = await client.queryOne<{ content: string }>(
        `SELECT content FROM messages
          WHERE session_id = ?
            AND role = 'agent_switch'
            AND rewind_at IS NULL
            AND (created_at < ? OR (created_at = ? AND rowid < ?))
          ORDER BY created_at DESC, rowid DESC
          LIMIT 1`,
        positionParams,
      );
      const previousBoundary = previousSwitch
        ? parseAgentSwitchBoundary(previousSwitch.content)
        : null;
      if (
        previousBoundary?.toAgentKind === parsed.fromAgentKind &&
        Object.hasOwn(previousBoundary, 'toProviderId')
      ) {
        providerId = previousBoundary.toProviderId ?? null;
      } else if (parsed.fromAgentKind === normalizeDbAgentKind(source.agentKind)) {
        providerId = source.providerId;
      } else if (parsed.fromAgentKind === 'codex') {
        providerId = inferProviderIdForModel(model, 'codex');
      } else {
        providerId = null;
      }
    }
    return {
      agentKind: parsed.fromAgentKind,
      agentDeviceId,
      sdkSessionId: parsed.fromSdkSessionId,
      model,
      providerId,
      nextSwitch: { createdAt: nextSwitch.created_at, rowid: nextSwitch.rowid },
      reuseVendorSession: true,
    };
  }
  if (rebuildReason) {
    if (rebuildBoundary?.sourceAgentKind) {
      return {
        agentKind: rebuildBoundary.sourceAgentKind,
        agentDeviceId,
        sdkSessionId: null,
        model: rebuildBoundary.sourceModel ?? source.model,
        providerId: Object.hasOwn(rebuildBoundary, 'sourceProviderId')
          ? (rebuildBoundary.sourceProviderId ?? null)
          : source.providerId,
        nextSwitch: null,
        reuseVendorSession: false,
        rebuildReason,
      };
    }
    // Legacy rebuild markers predate the source engine metadata. They are safe
    // only while the session stayed on the same engine after rebuilding; if a
    // later switch exists, fail closed instead of forking with the current engine.
    if (nextSwitch) {
      throw forkError('UNSUPPORTED_HISTORY', '无法确认目标消息对应的历史引擎');
    }
    return {
      agentKind: forkEngineKind(source.agentKind),
      agentDeviceId,
      sdkSessionId: null,
      model: source.model,
      providerId: source.providerId,
      nextSwitch: null,
      reuseVendorSession: false,
      rebuildReason,
    };
  }
  if (source.agentKind === 'acp') {
    // The current segment runs on a plugin engine: fork it on the same engine from Cindy's record.
    return {
      agentKind: 'acp',
      agentDeviceId,
      sdkSessionId: null,
      model: source.model,
      providerId: source.providerId,
      nextSwitch: null,
      reuseVendorSession: false,
      rebuildReason: 'native-session-recovery',
    };
  }
  if (!source.sdkSessionId) {
    throw forkError('SOURCE_NEVER_RAN', '原会话尚未运行，无法 fork');
  }
  if (source.agentKind === 'acp') {
    // ACP plugin engines have no native fork primitive; copy the visible prefix
    // and seed a handoff rebuild so the child opens a fresh native ACP session.
    return {
      agentKind: 'acp',
      agentDeviceId,
      sdkSessionId: null,
      model: source.model,
      providerId: source.providerId,
      nextSwitch: null,
      reuseVendorSession: false,
      rebuildReason: 'native-session-recovery',
    };
  }
  return {
    agentKind: normalizeDbAgentKind(source.agentKind),
    agentDeviceId,
    sdkSessionId: source.sdkSessionId,
    model: source.model,
    providerId: source.providerId,
    nextSwitch: null,
    reuseVendorSession: true,
  };
}

function beforePosition(position: MessagePosition) {
  return position.rowid === null
    ? lt(messages.createdAt, position.createdAt)
    : or(
        lt(messages.createdAt, position.createdAt),
        and(eq(messages.createdAt, position.createdAt), lt(messageRowid, position.rowid)),
      );
}

function findFirstUserAfterSwitchBoundary(
  rows: ForkTimelineMessage[],
  targetRole: string,
  targetAgentKind: ForkEngineKind,
): string | null {
  // A plugin engine fork carries its own handoff of the whole copied record.
  if (targetRole !== 'user' || targetAgentKind === 'acp') return null;
  let boundaryIndex = -1;
  for (let i = rows.length - 1; i >= 0; i -= 1) {
    if (rows[i].role === 'agent_switch') {
      boundaryIndex = i;
      break;
    }
  }
  if (boundaryIndex < 0 || rows.slice(boundaryIndex + 1).some((row) => row.role === 'user')) {
    return null;
  }
  const boundary = parseAgentSwitchBoundary(rows[boundaryIndex].content);
  return boundary?.toAgentKind === targetAgentKind && boundary.handoff
    ? rows[boundaryIndex].clientId
    : null;
}

function resolveClaudeAssistantAnchor(
  rows: ForkTimelineMessage[],
  sourceSdkSessionId: string,
  index: ClaudeTranscriptAnchorIndex | null,
): string | undefined {
  let timelineSdkSessionId: string | null = sourceSdkSessionId;
  for (let i = rows.length - 1; i >= 0; i -= 1) {
    const row = rows[i];
    if (row.role === 'context_rebuild') {
      timelineSdkSessionId = null;
      continue;
    }
    if (row.role === 'agent_switch') {
      timelineSdkSessionId = parseAgentSwitchBoundary(row.content)?.fromSdkSessionId ?? null;
      continue;
    }
    if (row.role !== 'assistant' || timelineSdkSessionId !== sourceSdkSessionId) continue;
    const resolved = resolveClaudeForkAssistantAnchor(parseClaudeAgentMeta(row.agentMeta), index);
    if (resolved) return resolved;
  }
  return undefined;
}

/** resolveCodexTurnAnchor / resolveCodexForkEventTimestamp 只读这几列;rewind 复用同一套边界判定(#4421)。 */
export type CodexNativeBoundaryRow = Pick<ForkTimelineMessage, 'role' | 'content' | 'agentMeta' | 'createdAt'>;

/**
 * 宿主合成的 UI 卡片（模型组路由提示、上下文重建卡、模型切换分隔卡、MCP App 卡、
 * Goal / 评审 / 语音 / 伙伴 / 导入 / Cindy Make 卡片等）也以 role='assistant' 落库，
 * 但不是底层 Codex turn 的真实模型输出；在解析原生 turn 锚点或事件时间戳时必须跳过，
 * 否则会遮蔽上一轮真实锚点，或把首轮/重建后的系统提示卡误判成上一轮输出导致回退/
 * 分叉找不到原生 turn 边界。
 */
function isSyntheticCodexAssistantRow(
  row: Pick<CodexNativeBoundaryRow, 'content' | 'agentMeta'>,
): boolean {
  if (row.agentMeta) {
    try {
      const meta = JSON.parse(row.agentMeta) as Record<string, unknown> | null;
      if (meta && typeof meta === 'object' && !Array.isArray(meta)) {
        if (
          Boolean(meta.pluginModelRoute) ||
          Boolean(meta.contextRebuild) ||
          Boolean(meta.modelChange) ||
          Boolean(meta.mcpApp) ||
          Boolean(meta.systemCardType) ||
          Boolean(meta.goalCompletion) ||
          Boolean(meta.goalNotice) ||
          Boolean(meta.cindyMakeCompletion) ||
          Boolean(meta.reviewRun) ||
          Boolean(meta.scheduleSkip) ||
          Boolean(meta.voiceCall) ||
          Boolean(meta.botCollaboration) ||
          Boolean(meta.botDirectMessage) ||
          Boolean(meta.botAuthorization) ||
          Boolean(meta.botStarterOptions) ||
          Boolean(meta.sessionImport)
        ) {
          return true;
        }
      }
    } catch {
      return false;
    }
  }
  if (row.content && row.content.includes('__cindyMakeCard')) {
    try {
      const parsed = JSON.parse(row.content) as Record<string, unknown> | null;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && Boolean(parsed.__cindyMakeCard)) {
        return true;
      }
    } catch {
      return false;
    }
  }
  return false;
}

export function resolveCodexTurnAnchor(
  rows: CodexNativeBoundaryRow[],
  sourceSdkSessionId: string,
): string | undefined {
  let timelineSdkSessionId: string | null = sourceSdkSessionId;
  for (let i = rows.length - 1; i >= 0; i -= 1) {
    const row = rows[i];
    if (row.role === 'context_rebuild') {
      // 重建之后是新的原生线程;不能从更早片段借 turn 锚点。
      return undefined;
    }
    if (row.role === 'agent_switch') {
      timelineSdkSessionId = parseAgentSwitchBoundary(row.content)?.fromSdkSessionId ?? null;
      continue;
    }
    if (row.role === 'user' && timelineSdkSessionId === sourceSdkSessionId) {
      return undefined;
    }
    if (
      row.role !== 'assistant' ||
      timelineSdkSessionId !== sourceSdkSessionId ||
      isSyntheticCodexAssistantRow(row)
    ) {
      continue;
    }
    const anchor = parseCodexNativeForkAnchor(row.agentMeta);
    // The newest assistant in this native segment is the requested boundary.
    // If that row predates anchors, belongs to a failed turn, or is malformed,
    // fall back for the whole fork instead of silently truncating at an older turn.
    return anchor?.sdkSessionId === sourceSdkSessionId ? anchor.turnId : undefined;
  }
  return undefined;
}

export function resolveCodexForkEventTimestamp(rows: CodexNativeBoundaryRow[]): number | undefined {
  for (let i = rows.length - 1; i >= 0; i -= 1) {
    const row = rows[i]!;
    // A new native segment has no event to anchor yet. Never borrow time from
    // an earlier engine or the host's handoff marker.
    if (row.role === 'agent_switch' || row.role === 'context_rebuild' || row.role === 'user') return undefined;
    if (row.role === 'assistant' && isSyntheticCodexAssistantRow(row)) continue;
    // Error rows can be backdated to user.createdAt + 1; user persistence may
    // precede turn/start. Only actual model/tool output proves the turn began.
    if (['assistant', 'tool_use', 'tool_result', 'thinking'].includes(row.role)) {
      return row.createdAt;
    }
  }
  return undefined;
}

/**
 * rows 之内是否没有属于 sourceSdkSessionId 原生线程的 user 行,即目标是该线程的第一轮。
 * 归属判定与 resolveCodexTurnAnchor 一致:agent_switch 之前的片段属于其 fromSdkSessionId
 * (切回停泊线程时仍是同一条线程);最近的 context_rebuild 截断更早历史,重建前的
 * agent_switch 不能把归属设回当前线程。
 * 不可解析的 switch 直接返回 false;合法但 fromSdkSessionId 为空(例如首轮发送前就
 * 触发了模型组跨引擎切换,原引擎尚未运行过任何轮次)的 switch 只把该片段记为归属不明,
 * 若该片段内确实存在 user 行才 fail-closed 返回 false,前面没有任何 user 行时仍判定
 * 为当前原生线程的第一轮。
 * rows 必须完整覆盖当前时间线(/clear 之后的可见行 + context_rebuild 标记);窗口被截断时
 * 调用方不得据此判定。
 */
export function isCodexNativeThreadStart(
  rows: CodexNativeBoundaryRow[],
  sourceSdkSessionId: string,
): boolean {
  let timelineSdkSessionId: string | null = sourceSdkSessionId;
  for (let i = rows.length - 1; i >= 0; i -= 1) {
    const row = rows[i]!;
    if (row.role === 'context_rebuild') {
      // 重建之后是新的原生线程;更早的 agent_switch 不能把归属设回当前线程。
      break;
    }
    if (row.role === 'agent_switch') {
      const boundary = parseAgentSwitchBoundary(row.content);
      if (!boundary) return false;
      timelineSdkSessionId = boundary.fromSdkSessionId;
      continue;
    }
    if (
      row.role === 'user' &&
      (timelineSdkSessionId === null || timelineSdkSessionId === sourceSdkSessionId)
    ) {
      return false;
    }
  }
  return true;
}

async function countCodexTailTurns(
  sourceSessionId: string,
  sourceCurrentSdkSessionId: string | null,
  forkSourceSdkSessionId: string,
  sourceClearedAt: number | null,
  boundary: MessagePosition,
): Promise<number> {
  const rowPredicate =
    boundary.rowid === null
      ? 'created_at >= ?'
      : '(created_at > ? OR (created_at = ? AND rowid >= ?))';
  const rowParams =
    boundary.rowid === null
      ? [boundary.createdAt]
      : [boundary.createdAt, boundary.createdAt, boundary.rowid];
  const rows = await getDbClient().query<{
    role: string;
    content: string;
  }>(
    `SELECT role, content FROM messages
      WHERE session_id = ?
        AND (? IS NULL OR created_at > ?)
        AND ${rowPredicate}
        AND (role = 'user' OR role = 'agent_switch' OR role = 'context_rebuild')
        AND (role = 'context_rebuild' OR rewind_at IS NULL)
      ORDER BY created_at DESC, rowid DESC`,
    [sourceSessionId, sourceClearedAt, sourceClearedAt, ...rowParams],
  );
  let timelineSdkSessionId = sourceCurrentSdkSessionId;
  let count = 0;
  for (const row of rows) {
    if (row.role === 'context_rebuild') {
      timelineSdkSessionId = null;
    } else if (row.role === 'agent_switch') {
      timelineSdkSessionId = parseAgentSwitchBoundary(row.content)?.fromSdkSessionId ?? null;
    } else if (timelineSdkSessionId === forkSourceSdkSessionId) {
      count += 1;
    }
  }
  return count;
}

/** SDK 副作用前拒绝复制任何跨过 agent_switch 的混合引擎历史。 */
async function assertForkRangeDoesNotCrossAgentSwitch(
  sourceSessionId: string,
  clearedAt: number | null,
  boundaryCreatedAt: number,
): Promise<void> {
  const boundary = await getDbClient().queryOne<{ id: string }>(
    `SELECT id FROM messages
      WHERE session_id = ?
        AND role = 'agent_switch'
        AND rewind_at IS NULL
        AND created_at < ?
        AND (? IS NULL OR created_at > ?)
      ORDER BY created_at DESC, rowid DESC
      LIMIT 1`,
    [sourceSessionId, boundaryCreatedAt, clearedAt, clearedAt],
  );
  if (boundary) {
    throw forkError(
      'UNSUPPORTED_HISTORY',
      '目标消息之前包含引擎切换边界,无法把混合引擎历史复制到单一原生会话',
    );
  }
}

function augmentClaudeForkUuidMapForSyntheticRows(
  rows: Array<{ agentMeta: string | null }>,
  uuidMap: Map<string, string>,
  anchorIndex: ClaudeTranscriptAnchorIndex | null,
): Map<string, string> {
  if (!anchorIndex || uuidMap.size === 0) return uuidMap;
  const augmented = new Map(uuidMap);
  for (const row of rows) {
    const meta = parseClaudeAgentMeta(row.agentMeta);
    if (!meta.uuid || augmented.has(meta.uuid)) continue;
    const realSourceUuid = resolveClaudeForkAssistantAnchor(meta, anchorIndex);
    if (!realSourceUuid || realSourceUuid === meta.uuid) continue;
    const newUuid = augmented.get(realSourceUuid);
    if (newUuid) augmented.set(meta.uuid, newUuid);
  }
  return augmented;
}

/**
 * Identify legacy Claude rows whose `parentUuid` actually stores transcript
 * parentage. The source transcript lets us distinguish those rows from real
 * tool-owned assistant output before the fork transaction copies metadata.
 */
function collectLegacyClaudeTranscriptParentUuids(
  rows: Array<{ agentMeta: string | null }>,
  index: ClaudeTranscriptAnchorIndex | null,
): string[] {
  if (!index) return [];
  const uuids = new Set<string>();
  for (const row of rows) {
    const meta = parseClaudeAgentMeta(row.agentMeta);
    if (!meta.uuid || !meta.parentUuid || meta.transcriptParentUuid) continue;
    // Imported Claude rows may use a synthetic per-content-block UUID. The
    // assistant request id is the stable bridge back to the real transcript
    // entry in that case; keep the database UUID as the migration key below.
    const entry =
      index.byUuid.get(meta.uuid) ??
      (meta.requestId ? index.assistantByRequestId.get(meta.requestId) : undefined);
    if (!entry) continue;
    // Top-level assistants and every non-assistant transcript record use
    // parentUuid as the legacy transcript edge. A legacy subagent assistant
    // can also have both edges in JSONL; when its stored parentUuid matches
    // the transcript edge, it is safe to recover that edge before copying.
    // sourceToolAssistantUUID is represented as both parent edges for legacy
    // assistant rows. It is a tool parent, not a transcript parent, so leave
    // it for the tool-parent remap instead of migrating it away.
    if (entry.type === 'assistant' && entry.toolParentUuid === meta.parentUuid) continue;
    if (
      entry.type !== 'assistant' ||
      index.assistantByUuid.has(entry.uuid) ||
      meta.parentUuid === entry.parentUuid
    ) {
      uuids.add(meta.uuid);
    }
  }
  return [...uuids];
}

function collectClaudeToolParentUuids(
  rows: Array<{ agentMeta: string | null }>,
  index: ClaudeTranscriptAnchorIndex | null,
): string[] {
  if (!index) return [];
  const uuids = new Set<string>();
  for (const row of rows) {
    const meta = parseClaudeAgentMeta(row.agentMeta);
    if (!meta.parentUuid) continue;
    const entry =
      (meta.uuid ? index.byUuid.get(meta.uuid) : undefined) ??
      (meta.requestId ? index.assistantByRequestId.get(meta.requestId) : undefined);
    if (entry?.toolParentUuid === meta.parentUuid) uuids.add(meta.parentUuid);
  }
  return [...uuids];
}

async function commitForkSession<T extends ForkSessionArgs>(client: DbClient, inheritedBudget: number | null, args: T) {
  const child = args.newSession;
  const readChild = async () => {
    const [row] = await client.drizzle.select().from(sessions).where(eq(sessions.id, child.id));
    return row;
  };
  try {
    await client.tx('fork.session', args);
  } catch (error) {
    if (isDbTransportOutcomeUnknown(error)) {
      // A lost receipt can arrive before the write finishes. A missing or unreadable
      // child is inconclusive, so keep its preference and never replay the transaction.
      const row = await readChild().catch(() => undefined);
      if (row?.id === child.id && row.parentSessionId === child.parentSessionId
        && row.sdkSessionId === child.sdkSessionId && row.forkedAtMessageId === child.forkedAtMessageId) {
        return row;
      }
      log.warn('fork: transaction outcome could not be confirmed', {
        sourceSessionId: args.sourceSessionId, childSessionId: child.id, sdkSessionId: child.sdkSessionId,
      });
      throw error;
    }
    if (inheritedBudget !== null) pruneSessionContextWindowBudget(child.id);
    if (child.sdkSessionId) {
      log.error('fork: native session created but DB transaction failed', {
        sourceSessionId: args.sourceSessionId, childSessionId: child.id, sdkSessionId: child.sdkSessionId,
      });
    }
    throw error;
  }
  return readChild();
}

/**
 * 把 source 会话在 messageClientId 处 fork 成新会话。fork 点支持两种 role：
 *
 *   - user 消息：复制该提问 **之前** 的所有内容（不含提问本身）——经典
 *     "改写这条提问" 流，renderer 会把提问文本预填进新会话 composer。
 *   - assistant 消息：复制到该回复 **所在 turn 的末尾**（含该回复）——
 *     "从这条 AI 回复分叉" 流。取 turn 粒度而非精确到该消息，是因为
 *     Claude 锚点 / Codex rollback 都是 turn 级能力，截到 turn 中间会留下
 *     dangling tool_use（API 要求 tool_use 必跟 tool_result）。
 *
 * `messageClientId` 即 messages 表的 **clientId**（renderer 这一侧的 ChatMessage
 * 只暴露 clientId，不暴露 DB 主键 id；`(sessionId, clientId)` 已是 unique 索引，
 * 用它定位行同样安全且不向 renderer 泄露主键。）
 *
 * - 用复制边界之前最近一条 assistant 的 `agentMeta.uuid` 作为 SDK
 *   `upToMessageId`（SDK 仅接受 SDK 自己分配的 uuid）。
 * - 新会话：reset cost/token/cleared/pinned；user_send_at = now（让 sidebar 立刻置顶）。
 * - 复制 messages：保留 createdAt 原值，重新生成 id + clientId 避免 unique 冲突。
 */
async function forkSessionAtMessageImpl(
  ports: ForkOrchestrationPorts,
  sourceSessionId: string,
  messageClientId: string,
  options: {
    sideChat?: boolean; childId?: string; target?: ForkTarget;
    admitTarget?: (target: ForkTarget) => Promise<ForkTarget>;
    assertCurrent?: () => Promise<void>;
    onPrepared?: (snapshot: string) => Promise<void>;
    onOutcome?: (outcome: ForkOutcome) => Promise<void>;
    beforeNativeWrite?: (scope: 'local' | 'remote') => Promise<void>;
  } = {},
): Promise<Session & { forkOutcome: ForkOutcome }> {
  await assertTaskActionCurrent();
  await options.assertCurrent?.();
  const dbClient = getDbClient();
  const db = dbClient.drizzle;

  // 1. 读 source session
  const [source] = await db
    .select()
    .from(sessions)
    .where(eq(sessions.id, sourceSessionId))
    .limit(1);
  if (!source || source.status === 'deleted') {
    throw forkError('SOURCE_NOT_FOUND', `Source session ${sourceSessionId} 不存在`);
  }
  // Plugin engine segments fork from Cindy's record (resolveForkNativeSource): the child starts a
  // fresh session on the same engine and its first message carries the copied history.

  assertCindyMakeSessionAvailable(source.source);

  // 轮 26 发现 5 防御深度:远端会话 fork 由 SDK 层拒绝(pi forkSdkSession 抛
  // NotSupportedError remoteFork;cc/codex 由 daemon 远端执行)。host 层显式
  // 守卫兜底 —— 若未来某 agent 的 SDK 守卫漏掉,这里阻止 DB 写入产生
  // 「remoteHostId 丢失的本地化僵尸会话」(轮 26 HIGH-1 同源)。
  if (source.remoteHostId) {
    throw forkError('REMOTE_NOT_SUPPORTED', '远端会话暂不支持在本地 fork');
  }

  // 2. 读 target message + rowid —— 同毫秒边界必须按真实插入顺序判断。
  const [target] = await db
    .select({
      id: messages.id,
      clientId: messages.clientId,
      role: messages.role,
      createdAt: messages.createdAt,
      rowid: messageRowid,
    })
    .from(messages)
    .where(and(eq(messages.sessionId, sourceSessionId), eq(messages.clientId, messageClientId),
      isNull(messages.rewindAt), source.clearedAt === null ? undefined : gt(messages.createdAt, source.clearedAt)))
    .limit(1);
  if (!target) {
    throw forkError('MESSAGE_NOT_FOUND', `Message ${messageClientId} 不存在于 ${sourceSessionId}`);
  }
  if (target.role !== 'user' && target.role !== 'assistant') {
    throw forkError('NOT_USER_MESSAGE', 'fork 只能在 user 或 assistant 消息上发起');
  }

  let selectedTarget: ForkTarget | undefined;
  if (options.target) {
    if (!options.admitTarget) throw forkError('UNSUPPORTED_HISTORY', 'History handoff is not supported by this host');
    selectedTarget = await options.admitTarget(options.target);
    await options.assertCurrent?.();
  }
  const nativeSource = await resolveForkNativeSource(sourceSessionId, source, target, selectedTarget);
  const forkSource = nativeSource;
  // Plugin engine forks open a fresh session on the same engine (sdkSessionId = null) with a
  // copied-history handoff; when the engine lives on another computer or a received share, that
  // host still runs its full admission on the child's first turn (open / send). Only reject
  // missing engine identity or invalid peer targets here (same boundary as createUserSession).
  if (forkSource.agentKind === 'acp') {
    if (!pluginEngineKeyFromProviderId(forkSource.providerId)) {
      throw forkError('UNSUPPORTED_HISTORY', 'Plugin engine task is missing its engine identity');
    }
    if (
      forkSource.agentDeviceId
      && (isSharedTaskPeer(forkSource.agentDeviceId) || Boolean(parseProviderSharePeer(forkSource.agentDeviceId)))
    ) {
      throw forkError('UNSUPPORTED_HISTORY', 'Invalid plugin engine target device');
    }
  }

  // 2.5 复制边界(exclusive)：user 不含自身；assistant 带完整 turn，到下一条 user
  // 为止。若目标片段先离场，则在 agent_switch 之前截断，不能把未来切换带进子分支。
  let copyBoundary: MessagePosition;
  if (target.role === 'user') {
    copyBoundary = { createdAt: target.createdAt, rowid: target.rowid };
  } else {
    const [nextUser] = await db
      .select({ createdAt: messages.createdAt, rowid: messageRowid })
      .from(messages)
      .where(
        and(
          eq(messages.sessionId, sourceSessionId),
          eq(messages.role, 'user'),
          or(
            gt(messages.createdAt, target.createdAt),
            and(eq(messages.createdAt, target.createdAt), gt(messageRowid, target.rowid)),
          ),
          isNull(messages.rewindAt),
        ),
      )
      .orderBy(asc(messages.createdAt), asc(messageRowid))
      .limit(1);
    copyBoundary = nextUser
      ? { createdAt: nextUser.createdAt, rowid: nextUser.rowid }
      : { createdAt: Number.MAX_SAFE_INTEGER, rowid: null };
  }
  if (forkSource.nextSwitch && isBefore(forkSource.nextSwitch, copyBoundary)) {
    copyBoundary = forkSource.nextSwitch;
  }

  // SQLite 可见历史与 vendor transcript 分层：UI 仍复制完整可见前缀；agent 侧只
  // fork 目标所属的原生 session。/clear 前缀不属于当前上下文，不能在子会话复活。
  const sourceMessages = await db
    .select({
      id: messages.id,
      clientId: messages.clientId,
      role: messages.role,
      content: messages.content,
      toolUseId: messages.toolUseId,
      agentMeta: messages.agentMeta,
      agentKind: messages.agentKind,
      createdAt: messages.createdAt,
      rowid: messageRowid,
    })
    .from(messages)
    .where(
      and(
        eq(messages.sessionId, sourceSessionId),
        source.clearedAt === null ? undefined : gt(messages.createdAt, source.clearedAt),
        beforePosition(copyBoundary),
        isNull(messages.rewindAt),
      ),
    )
    .orderBy(asc(messages.createdAt), asc(messageRowid));

  const sourceMessagesDigest = computeForkSourceMessagesDigest(sourceMessages);
  await options.onPrepared?.(JSON.stringify([source.clearedAt, target.id, sourceMessagesDigest, nativeSource]));
  await options.assertCurrent?.();

  // 3. 计算 agent 侧截断信息。
  //
  // Claude: 反向找最近一条 assistant 且 agentMeta.uuid 存在 + **不是 subagent**
  // （parentUuid 不为空的是 subagent 的 assistant，不能当 fork 锚点；
  // CD 的 rewindSession 同样过滤 `!I.parent_tool_use_id`）
  // **跳过 rewind_at 已置位的行**：那些是上一次 rewind 软删的消息，再用它们当
  // 锚点会让 SDK upToMessageId 指向一条逻辑上已不存在的 assistant，jsonl 里找不到。
  //
  // Codex: 从当前时间线倒扫 agent_switch，把 copy boundary 之后、确实写入所选
  // 原生 thread 的 user turn 计为 rollback 数；其它引擎片段不能混算。
  const isCodex = forkSource.agentKind === 'codex';
  // pi 复用 codex 的粗粒度 tail-turn fork:countCodexTailTurns 只按 sdkSessionId
  // 数边界后的 user turn(引擎无关),pi 的 forkSdkSession 按 tailTurnsToDrop rewind
  // 到目标 user 消息。acp 走交接重建、无 Claude transcript 锚点，同样跳过 Claude 专用分支。
  const usesTailTurnFork = isCodex || forkSource.agentKind === 'pi' || forkSource.agentKind === 'acp';
  let assistantUuid: string | undefined;
  let lastTurnId: string | undefined;
  let forkAtTimestampMs: number | undefined;
  let tailTurnsToDrop: number | undefined;
  let claudeAnchorIndex: ClaudeTranscriptAnchorIndex | null = null;
  /** Claude 原生分叉不可用时，子任务从复制的聊天记录交接开始。 */
  let claudeHistoryHandoff = false;
  const resetHandoffBoundaryClientId = findFirstUserAfterSwitchBoundary(
    sourceMessages,
    target.role,
    forkSource.agentKind,
  );
  if (!usesTailTurnFork && forkSource.sdkSessionId) {
    claudeAnchorIndex = forkSource.agentDeviceId ? null : await loadClaudeTranscriptAnchorIndex({
      sdkSessionId: forkSource.sdkSessionId,
      workingDir: source.workingDir,
      claudeConfigDir: readBoundClaudeConfigDir(forkSource.sdkSessionId),
    }).catch(() => null);
    assistantUuid = resolveClaudeAssistantAnchor(
      sourceMessages,
      forkSource.sdkSessionId,
      claudeAnchorIndex,
    );
    // 切换后的首条 user 自身不进子分支。fresh Claude session 在它之前没有可 fork
    // 的 assistant 锚点，此时创建未绑定的新会话，并把复制边界恢复为 pending handoff。
    if (!assistantUuid && !resetHandoffBoundaryClientId) {
      // 有 AI 回复、只是原生记录里找不到(典型：压缩后底层对话换了编号，旧回复不在当前记录里)：
      // 用复制的聊天记录交接给新的原生对话，而不是让用户无法分叉。
      if (!sourceMessages.some((row) => row.role === 'assistant')) {
        throw forkError('NO_PRIOR_ASSISTANT', '请在 AI 回复之后的提问上 fork');
      }
      claudeHistoryHandoff = true;
    }
  } else if (forkSource.reuseVendorSession && forkSource.sdkSessionId) {
    if (isCodex) {
      lastTurnId = resolveCodexTurnAnchor(sourceMessages, forkSource.sdkSessionId);
      if (!lastTurnId) forkAtTimestampMs = resolveCodexForkEventTimestamp(sourceMessages);
    }
    tailTurnsToDrop = await countCodexTailTurns(
      sourceSessionId,
      source.sdkSessionId,
      forkSource.sdkSessionId,
      source.clearedAt,
      copyBoundary,
    );
  }

  // 4. 调 SDK forkSession (事务外)。fresh Claude 首条 user 特例没有合法的 prior
  // assistant 锚点：保留 pending handoff、让新会话首次发送时 lazy-create 即可。
  const newTitle = source.title.startsWith('[Fork') ? source.title : `[Fork] ${source.title}`;
  const newSessionId = options.childId ?? createBusinessSessionId();
  await assertTaskActionCurrent();
  let newSdkSessionId: string | null = null;
  let uuidMap = new Map<string, string>();
  let initialContextTokens: number | undefined;
  let usedNativeForkAnchor = false;
  let needsHistoryRecovery = isCodex
    && !forkSource.reuseVendorSession
    && forkSource.rebuildReason === 'native-session-recovery';
  if (
    forkSource.reuseVendorSession &&
    forkSource.sdkSessionId &&
    (usesTailTurnFork || assistantUuid)
  ) {
    const agentKind = dbToMakerAgentKind(forkSource.agentKind);
    const sourceSdkSessionId = forkSource.sdkSessionId;
    const forkOptions = {
      sourceSdkSessionId,
      model: forkSource.model,
      providerId: forkSource.providerId,
      upToMessageId: assistantUuid,
      ...(lastTurnId ? { lastTurnId } : {}),
      ...(forkAtTimestampMs !== undefined ? { forkAtTimestampMs } : {}),
      ...(tailTurnsToDrop !== undefined ? { tailTurnsToDrop } : {}),
      title: newTitle,
      workingDir: source.workingDir ?? undefined,
      // Pi 的 fork 守卫判定源 session 是否远端(用 DB 的 remoteHostId, 不用
      // agent 实例字段 —— R4 竞态 #1)。
      remoteHostId: source.remoteHostId ?? null,
    };
    const forkRemote = async () => {
      if (!ports.forkRemoteSdkSession) {
        throw forkError('REMOTE_NOT_SUPPORTED', 'Native history is on another execution host');
      }
      return ports.forkRemoteSdkSession({
        ownerRoute: forkSource.agentDeviceId!,
        sourceSessionId,
        newSessionId,
        agentKind,
        sourceSdkSessionId,
        model: forkSource.model,
        providerId: forkSource.providerId,
        upToMessageId: assistantUuid,
        lastTurnId,
        tailTurnsToDrop,
        forkAtTimestampMs,
        beforeNativeWrite: options.beforeNativeWrite ? () => options.beforeNativeWrite!('remote') : undefined,
      });
    };
    const forkResult = await (forkSource.agentDeviceId
      ? forkRemote()
      : (async () => {
          await options.beforeNativeWrite?.('local');
          await options.assertCurrent?.();
          return ports.forkLocalSdkSession(agentKind, forkOptions);
        })())
      .catch((err: unknown) => {
        // 运行 Agent 的电脑明确回「原生分叉失败」(多为锚点已不在当前原生记录里)：电脑在线、
        // 也有权限，只是原生历史接不上，用聊天记录交接。连不上、无权限等其它错误照常上抛。
        if (forkSource.agentDeviceId && forkSource.agentKind === 'cc' && isRemoteNativeForkFailure(err)) {
          claudeHistoryHandoff = true;
          return {
            newSdkSessionId: null,
            uuidMap: new Map<string, string>(),
            initialContextTokens: undefined,
            usedNativeForkAnchor: false,
          };
        }
        // 这里刻意用 isCodex(非 usesTailTurnFork):CODEX_FORK_STATE_UNAVAILABLE 是 codex 专属
        // 错误码 + 文案,只有真 codex 失败才包装。pi 与 cc 一样裸抛原始错误(不会拿到指名道姓
        // 错对象的 "Codex 状态不可用" 提示)。改成 usesTailTurnFork 会让 pi 误报成 codex 错误。
        if (!isCodex || forkSource.agentDeviceId) throw err;
        if (isCodexHistoryRecoveryRequired(err) && (sourceMessages.length > 0 || target.role === 'user')) {
          // 首条 user 之前的空前缀也是合法 fork；其它错误不得变成丢上下文的新任务。
          needsHistoryRecovery = true;
          return {
            newSdkSessionId: null,
            uuidMap: new Map<string, string>(),
            initialContextTokens: undefined,
            usedNativeForkAnchor: false,
          };
        }
        const detail = codexForkFailureDetail(err);
        throw forkError('CODEX_FORK_STATE_UNAVAILABLE', detail);
      });
    ({ newSdkSessionId, uuidMap, initialContextTokens, usedNativeForkAnchor = false } = forkResult);
  }
  // Native tail clones can include new turns. Keep the original transaction
  // range unless the native history was anchored or there is no native child.
  const canCopyFrozenPrefix = !newSdkSessionId || !usesTailTurnFork || usedNativeForkAnchor;
  const lastSourceMessage = sourceMessages.at(-1);
  const snapshotBoundary = canCopyFrozenPrefix
    && copyBoundary.createdAt === Number.MAX_SAFE_INTEGER && lastSourceMessage
    ? { createdAt: lastSourceMessage.createdAt, rowid: lastSourceMessage.rowid + 1 }
    : copyBoundary;
  const forkContextTokens = normalizePositiveInt(initialContextTokens);
  const pluginEngineFork = forkSource.agentKind === 'acp';
  const handoffReason = needsHistoryRecovery || claudeHistoryHandoff
    ? 'native-session-recovery' as const
    : !forkSource.reuseVendorSession ? forkSource.rebuildReason : undefined;
  // A plugin fork before its first message has no history to hand over.
  const needsHandoff = handoffReason && (!pluginEngineFork || sourceMessages.length > 0);
  const forkContextWindow = needsHandoff || selectedTarget ? 0 : normalizePositiveInt(source.contextWindow);
  const sameContextRoute = forkSource.agentKind === forkEngineKind(source.agentKind) &&
    forkSource.model === source.model && forkSource.providerId === source.providerId;

  // 5. SQLite 事务：insert 新 session + bulk copy messages
  const now = Date.now();

  // A long prefix needs two fresh opaque IDs per row. Use native UUIDs to
  // avoid hashing twice per row on the main thread before the DB worker runs.
  const newMessageIds = sourceMessages.map(() => ({ id: randomUUID(), clientId: randomUUID() }));
  // Prepare before creating the child: prefix, pending handoff and recovery card must
  // commit together. A model-window lookup or any insert failure leaves no partial task.
  const recoveryMarker = needsHandoff ? buildForkRecoveryMarker({
    source: forkSource, rows: sourceMessages, newMessageIds, sessionId: newSessionId, now,
    agentKind: forkSource.agentKind,
    chatHistoryOnly: Boolean(selectedTarget),
    reason: handoffReason,
    targetContextWindow: pluginEngineFork
      ? (selectedTarget ? null : source.contextWindow && source.contextWindow > 0 ? source.contextWindow : null)
      : await ports.resolveHandoffWindow(sourceSessionId, {
          ...forkSource, agentKind: dbToMakerAgentKind(forkSource.agentKind), remoteHostId: source.remoteHostId,
        }),
  }) : undefined;
  // pi 与 codex 一样:uuidMap 空、无 Claude transcript 锚点,跳过 Claude 专用的
  // synthetic uuid 补全 / parentUuid 采集(只有 Claude cc 需要)。
  const txUuidMap = usesTailTurnFork
    ? uuidMap
    : augmentClaudeForkUuidMapForSyntheticRows(sourceMessages, uuidMap, claudeAnchorIndex);
  const legacyTranscriptParentUuids = usesTailTurnFork
    ? []
    : collectLegacyClaudeTranscriptParentUuids(sourceMessages, claudeAnchorIndex);
  const toolParentUuids = usesTailTurnFork
    ? []
    : collectClaudeToolParentUuids(sourceMessages, claudeAnchorIndex);
  // 6. 任务级窗口档位随 fork 继承（同一任务意图）；启动时仍会按新路由重新收敛，
  // 所以跨 agent / 跨模型的 fork 不会残留超出目标上限的值。它是偏好文件里的条目，
  // 不是会话列，所以不在上面的行插入里。
  //
  // 写在事务**之前**：写失败时调用方拿到的失败与「任务还没建出来」是一致的
  // （否则 DB 已提交、调用方却认为整体失败，会留下一个“报了错但存在”的任务）；
  // 事务失败则把刚写的条目撤掉，不留指向不存在任务的孤儿条目。
  await options.onOutcome?.(newSdkSessionId ? 'native' : 'history-handoff');
  await assertTaskActionCurrent();
  await options.assertCurrent?.();
  const inheritedBudget = copySessionContextWindowBudget(sourceSessionId, newSessionId);
  const row = await commitForkSession(
    dbClient,
    inheritedBudget,
    {
      sourceSessionId,
      ...((options.onPrepared || options.target) ? { sourceAnchorClientId: messageClientId } : {}),
      sourceClearedAt: source.clearedAt,
      targetCreatedAt: snapshotBoundary.createdAt,
      targetRowid: snapshotBoundary.rowid,
      sourceMessagesDigest,
      newSession: {
        id: newSessionId,
        ...(options.sideChat ? { source: 'side-chat' as const } : {}),
        title: newTitle,
        workingDir: source.workingDir,
        model: forkSource.model,
        // 同一 agent 的 fork 继承 providerId，避免凭证形态漂移；历史跨 agent 片段
        // 没有可靠的 provider 快照，使用 null 跟随目标 agent 的默认 provider。
        providerId: forkSource.providerId,
        effort: selectedTarget?.effort === undefined ? source.effort : selectedTarget.effort as typeof source.effort,
        permissionMode: source.permissionMode,
        status: 'active',
        sdkSessionId: newSdkSessionId,
        totalTokenUsage: 0,
        totalCostUsd: 0,
        contextTokens: forkContextTokens,
        contextWindow: forkContextWindow,
        contextWindowRuntime: sameContextRoute && forkContextWindow > 0 && source.contextWindowRuntime === forkContextWindow
          ? forkContextWindow : null,
        fastMode: selectedTarget?.fastMode ?? (forkSource.agentKind === source.agentKind ? source.fastMode : false),
        clearedAt: null,
        pinnedAt: null,
        userSendAt: now,
        agentKind: forkSource.agentKind,
        workspaceKind: source.workspaceKind,
        // 轮 26 HIGH-1:远端会话 fork 必须继承 remoteHostId —— 缺失会落成
        // NULL, 子会话被下游当成本地会话处理(本地 transport/MCP 全错)。
        remoteHostId: source.remoteHostId ?? null,
        agentDeviceId: forkSource.agentDeviceId,
        codexHistoryHasProductPrompt: selectedTarget ? false : source.codexHistoryHasProductPrompt,
        parentSessionId: source.id,
        forkedAtMessageId: messageClientId,
        createdAt: now,
        updatedAt: now,
      },
      uuidMap: Array.from(txUuidMap.entries()),
      ...(usedNativeForkAnchor && forkSource.sdkSessionId && newSdkSessionId
        ? { nativeForkAnchorSessionMap: [[forkSource.sdkSessionId, newSdkSessionId]] }
        : {}),
      ...(legacyTranscriptParentUuids.length > 0 ? { legacyTranscriptParentUuids } : {}),
      ...(toolParentUuids.length > 0 ? { toolParentUuids } : {}),
      detachAgentSwitchSessions: true,
      resetHandoffBoundaryClientId,
      newMessageIds,
      recoveryMarker,
    },
  );
  if (!row) {
    throw new Error('Fork session 创建后查询失败');
  }
  if (claudeHistoryHandoff) {
    log.warn('fork: Claude native anchor unavailable, handing off from chat history', {
      sourceSessionId,
      remote: Boolean(forkSource.agentDeviceId),
      copiedMessages: sourceMessages.length,
    });
  }
  return { ...sessionToCamel({ ...row, messageCount: sourceMessages.length + (recoveryMarker ? 1 : 0) }),
    forkOutcome: newSdkSessionId ? 'native' : 'history-handoff' };
}

async function forkSessionStripEncryptedImpl(
  ports: ForkOrchestrationPorts,
  sourceSessionId: string,
): Promise<Session> {
  const dbClient = getDbClient();
  const db = dbClient.drizzle;

  const [source] = await db
    .select()
    .from(sessions)
    .where(eq(sessions.id, sourceSessionId))
    .limit(1);
  if (!source) {
    throw forkError('SOURCE_NOT_FOUND', `Source session ${sourceSessionId} 不存在`);
  }

  assertCindyMakeSessionAvailable(source.source);

  // 先校验"类型"再校验"运行状态":non-codex 会话(可能 sdkSessionId 也为空)应拿到
  // 更准确的 NOT_CODEX_SESSION 而不是 SOURCE_NEVER_RAN。
  if (source.agentKind !== 'codex') {
    throw forkError('NOT_CODEX_SESSION', '仅 Codex 会话支持剥离协议加密内容');
  }
  // 远端 Codex 会话的 rollout 在远端机器上,本地 forkSdkSession 走本地 host 找不到,
  // 会失败或建出指向远端 workdir 的本地会话。本期不支持 → 显式拒绝(UI 也已隐藏入口)。
  if (source.remoteHostId) {
    throw forkError(
      'REMOTE_NOT_SUPPORTED',
      '远端 Codex 会话暂不支持剥离 fork(rollout 在远端,本地无法剥离)',
    );
  }
  if (source.agentDeviceId) {
    throw forkError('REMOTE_NOT_SUPPORTED', '这个任务的 Agent 在另一台电脑运行，暂不支持分叉');
  }
  if (!source.sdkSessionId) {
    throw forkError('SOURCE_NEVER_RAN', '原会话尚未运行，无法 fork');
  }

  const childRows = await db
    .select()
    .from(sessions)
    .where(
      and(eq(sessions.parentSessionId, sourceSessionId), isNull(sessions.forkedAtMessageId)),
    );
  const reused = childRows.reduce<(typeof childRows)[number] | null>((latest, row) => {
    if (row.status === 'deleted' || !String(row.title).startsWith(STRIP_FORK_TITLE_PREFIX)) {
      return latest;
    }
    if (!latest || Number(row.createdAt ?? 0) > Number(latest.createdAt ?? 0)) return row;
    return latest;
  }, null);

  const sourceMessages = await db
    .select()
    .from(messages)
    .where(
      and(
        eq(messages.sessionId, sourceSessionId),
        source.clearedAt === null ? undefined : gt(messages.createdAt, source.clearedAt),
        isNull(messages.rewindAt),
      ),
    )
    .orderBy(asc(messages.createdAt), asc(messageRowid));
  const maxCreatedAt = sourceMessages.reduce(
    (max, message) => Math.max(max, Number(message.createdAt ?? 0)),
    0,
  );
  if (reused) {
    const [latestCopied] = await db
      .select({ createdAt: messages.createdAt })
      .from(messages)
      .where(
        and(
          eq(messages.sessionId, reused.id),
          isNull(messages.rewindAt),
          lt(messages.createdAt, Number(reused.createdAt ?? 0)),
        ),
      )
      .orderBy(desc(messages.createdAt), desc(messageRowid))
      .limit(1);
    if (Number(latestCopied?.createdAt ?? 0) >= maxCreatedAt) {
      return sessionToCamel({ ...reused, messageCount: 0 });
    }
  }
  const copyBeforeCreatedAt = maxCreatedAt + 1;

  await assertForkRangeDoesNotCrossAgentSwitch(
    sourceSessionId,
    source.clearedAt,
    copyBeforeCreatedAt,
  );

  const newTitle = source.title.startsWith(STRIP_FORK_TITLE_PREFIX)
    ? source.title
    : `${STRIP_FORK_TITLE_PREFIX} ${source.title}`;
  const { newSdkSessionId, uuidMap } = await ports
    .forkLocalSdkSession('codex', {
      sourceSdkSessionId: source.sdkSessionId,
      model: source.model,
      providerId: source.providerId,
      upToMessageId: undefined,
      title: newTitle,
      workingDir: source.workingDir ?? undefined,
      stripEncryptedReasoning: true,
      // 轮 26:与 forkSessionAtMessage 对齐 —— 源必为本地(上方已拒远端), 显式
      // 传 null 保持 forkSdkSession 参数形态一致。
      remoteHostId: source.remoteHostId ?? null,
    })
    .catch((err: unknown) => {
      if (isCodexHistoryRecoveryRequired(err) && (sourceMessages.length > 0 || source.contextTokens === 0)) {
        return { newSdkSessionId: null, uuidMap: new Map<string, string>() };
      }
      const detail = codexForkFailureDetail(err);
      throw forkError('CODEX_FORK_STATE_UNAVAILABLE', detail);
    });

  const now = Date.now();
  const newSessionId = createBusinessSessionId();
  const newMessageIds = sourceMessages.map(() => ({ id: createId(), clientId: createId() }));
  const recoveryMarker = newSdkSessionId === null ? buildForkRecoveryMarker({
    source, rows: sourceMessages, newMessageIds, sessionId: newSessionId, now,
    agentKind: 'codex', reason: 'native-session-recovery',
    targetContextWindow: await ports.resolveHandoffWindow(sourceSessionId, { ...source, agentKind: 'codex' }),
  }) : undefined;
  // 任务级窗口档位与普通 fork 同口径继承（同一条任务意图）；这是偏好文件里的条目，
  // 与普通 fork 一样先写后提交：写失败时任务还没建出来，事务失败则撤掉条目。
  const inheritedBudget = copySessionContextWindowBudget(sourceSessionId, newSessionId);
  const row = await commitForkSession(
    dbClient,
    inheritedBudget,
    {
      sourceSessionId,
      sourceClearedAt: source.clearedAt,
      targetCreatedAt: copyBeforeCreatedAt,
      targetRowid: null,
      newSession: {
        id: newSessionId,
        title: newTitle,
        workingDir: source.workingDir,
        model: source.model,
        // 同 forkSessionAtMessage:providerId 必须继承,防止凭证形态漂移。
        providerId: source.providerId,
        effort: source.effort,
        permissionMode: source.permissionMode,
        status: 'active',
        sdkSessionId: newSdkSessionId,
        totalTokenUsage: 0,
        totalCostUsd: 0,
        contextTokens: 0,
        contextWindow: 0,
        fastMode: source.fastMode,
        clearedAt: null,
        pinnedAt: null,
        userSendAt: now,
        agentKind: source.agentKind,
        workspaceKind: source.workspaceKind,
        codexHistoryHasProductPrompt: source.codexHistoryHasProductPrompt,
        parentSessionId: source.id,
        forkedAtMessageId: null,
        createdAt: now,
        updatedAt: now,
      },
      uuidMap: Array.from(uuidMap.entries()),
      newMessageIds,
      recoveryMarker,
    },
  );
  if (!row) {
    throw new Error('Fork session 创建后查询失败');
  }
  return sessionToCamel({ ...row, messageCount: sourceMessages.length + (recoveryMarker ? 1 : 0) });
}
