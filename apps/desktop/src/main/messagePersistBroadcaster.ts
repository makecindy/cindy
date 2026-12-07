import { createHash } from 'node:crypto';
import type { materializeToolProcessMedia } from './cindy-media/toolProcessMedia.js';
import {
  withToolProcessMedia,
  type ProcessMediaRef,
  type NativeToolMedia,
} from '@cindy/maker-shared/tool-process-media';
import { readTaskResultsForReply } from './botTaskReplyResults.js';
/**
 * messagePersistBroadcaster — 把 agent 消息的持久化从 renderer 收口到 main 单点。
 * ---------------------------------------------------------------------------
 * 背景(post-merge 数据正确性 HIGH bug):多窗下每个 renderer 各用各自随机
 * clientId 各落一份 assistant/tool 消息 → DB 重复行 + UI 重复 + 重开历史翻倍。根因
 * 是消息持久化留在 per-window 的 makerChatStore reducer 里。main 的 session.onEvent
 * 每会话只触发一次(Maker 是进程级单例)→ 把落库搬进 main = 天然单写,根除重复。
 * 对标已落地的 sessionSpendBroadcaster(把 status/cost 持久化从 renderer 收口到 main)。
 *
 * 本模块(Phase 2)先收口 **assistant 文本**:
 *   - 在 assistant 'text' 事件流上为一条 assistant message 分配 / 复用一个 persistId,
 *     贯穿该 block 的所有 delta;由 register.ts onEvent 把 persistId 盖到广播 payload,
 *     让 renderer 的在途流式气泡一开始就用同一个 id 当 clientId;
 *   - block 完成(text isFinal)或遇到边界(tool_use / done / error / 任一 interaction
 *     请求)时,把累积的全文落库(createMessage,(sessionId, clientId) 幂等);
 *   - createMessage 落库后会 broadcast local-db:messages:created,renderer 据此把在途
 *     气泡 hydrate 成权威内容(同 persistId 命中现有 dedup,替换而非新增一行)。
 *
 * clientId 由 main 用仓库现有 cuid(createId)生成,vendor 无关、不依赖 SDK uuid
 * (Codex assistant 无 uuid 的难题被自生成 id 直接消解);SDK uuid 仍按现状写进
 * agent_meta 列(rewind / fork 锚点)。
 *
 * 热路径约束(CLAUDE.md 规则19):session.onEvent 是**每事件**热路径,better-sqlite3
 * 是同步写。本模块在 onEvent 同步路径上只做 O(1) 的 persistId 查表 / 文本累积,**不
 * 落库**;真正的落库一律走 enqueueWrite 的串行异步队列(microtask drain),绝不在
 * onEvent 同步栈里执行 createMessage —— 它的首个 SELECT 是同步 sqlite,直接调会卡
 * 事件循环。调用方需保证"先 broadcastToAllWindows 再让本模块入队落库"。
 */

import {
  isAskUserDecisionCancelled,
  normalizeAskQuestionResponder,
  normalizeAskSkippedKeys,
  parseOutputLimitDetails,
  type OutputLimitDetails,
} from '@cindy/maker-shared';

import { createId } from '@paralleldrive/cuid2';
import { isSuccessfulClaudeDoneEventData as sharedIsSuccessfulClaudeDoneEventData } from '@cindy/maker-shared/agent-done-status';
import type {
  assistantSamplingSettlements,
  PendingSamplingSettlement,
} from './assistantSamplingSettlement.js';

import { desc, eq } from 'drizzle-orm';

import type {
  broadcastMessageRow,
  broadcastMessageDeleted,
  discardPersistedAssistantMessage,
  broadcastMessageAgentMetaUpdate,
  createMessage as createDbMessage,
  findVisibleToolUseMessageByAliases,
  patchMessageAgentMetaWithResult,
  updateMessageContent as updateDbMessageContent,
} from './localDb/ipc/messages.js';
import { getDbClient } from './localDb/client/current.js';
import {
  markCodexPlanInterrupted,
  parseCodexPlanTerminal,
  parseSessionPlanUpdate,
  readCodexPlanState,
  writeCodexPlanTerminal,
  writeCodexPlanUpdate,
} from './localDb/codexPlanState.js';
import { isTopLevelTitleAssistant } from './localDb/latestMessageText.logic.js';
import { messages as messagesTable } from './localDb/schema.js';
import { getSubagentRunDetail } from './localDb/subagentRuns.js';
import { createLogger } from './logger.js';
import type * as broadcastTap from './device-link/broadcast-tap.js';
import type { commitMessageMediaRefs } from './cindy-media/chatAttachments.js';
import { takeMediaToolResult } from './mcp-integrations/mediaToolResultFallback.js';
import {
  clearHostMcpPresentationReceipts,
  recoverHostMcpPresentationResult,
} from './mcp-integrations/hostMcpPresentationStore.js';
import { capToolResultTextForPersist } from '../shared/toolResultPersistCap.js';
import { snapshotTurnStallDiagnostics, type TurnStallDiagnostics } from './turnStallDiagnostics.js';
import { redactSensitiveText } from '@cindy/maker-shared/error-redaction';
import { redactToolInputForUntrustedBoundary } from './toolInputRedaction.js';
import {
  isAgentTaskToolName,
  normalizeAgentTaskTerminalStatus,
  normalizeAgentTaskUpdate,
  type AgentTaskTerminalStatus,
} from '@cindy/maker-shared/agent-task';
import { normalizeSubagentObservation } from '@cindy/maker-shared/subagent-observation';
import { stripInternalWebCitations } from '@cindy/maker-shared/internal-citation';
import { getSessionProvider } from './maker-host/session-provider-store.js';
import type { AgentMeta, Message } from '../renderer/lib/ccAgent.types';
import { parseToolLoopErrorDetails, type ToolLoopErrorDetails } from '@cindy/maker-core';

export interface MessagePersistencePorts {
  /** A runtime that can pause dispatch retains failed writes for explicit retry. */
  onPersistenceError?: (error: unknown) => void;
  assistantSamplingSettlements: typeof assistantSamplingSettlements;
  broadcastTap: Pick<
    typeof broadcastTap,
    'captureDataOwnerBroadcastScope' | 'isDataOwnerBroadcastScopeCurrent'
  >;
  commitMessageMediaRefs: typeof commitMessageMediaRefs;
  broadcastMessageRow: typeof broadcastMessageRow;
  broadcastMessageDeleted: typeof broadcastMessageDeleted;
  discardPersistedAssistantMessage: typeof discardPersistedAssistantMessage;
  broadcastMessageAgentMetaUpdate: typeof broadcastMessageAgentMetaUpdate;
  createDbMessage: typeof createDbMessage;
  findVisibleToolUseMessageByAliases: typeof findVisibleToolUseMessageByAliases;
  patchMessageAgentMetaWithResult: typeof patchMessageAgentMetaWithResult;
  updateDbMessageContent: typeof updateDbMessageContent;
  materializeToolProcessMedia: typeof materializeToolProcessMedia;
  onErrorPersisted: (
    sessionId: string,
    persistId: string,
    ownerScope: ReturnType<typeof broadcastTap.captureDataOwnerBroadcastScope> | null,
  ) => void;
}

type TurnErrorData = Partial<Record<
  | 'message' | 'reason' | 'sdkError' | 'toolLoop' | 'outputLimit' | 'reconnectHandoff'
  | keyof TurnStallDiagnostics,
  unknown
>>;

export interface DeferredTurnErrorRow {
  content: Record<string, unknown>;
  agentMeta: AgentMeta | null;
  agentKind: 'cc' | 'codex' | 'pi' | 'acp' | undefined;
  turnStartedAt: number;
  occurredAt: number;
}

/** Shared message state and ordering; launchers supply durable IO and presentation. */
export function createMessagePersistence(deps: MessagePersistencePorts) {
  const {
    broadcastMessageRow,
    broadcastMessageDeleted,
    discardPersistedAssistantMessage,
    broadcastMessageAgentMetaUpdate,
    createDbMessage,
    findVisibleToolUseMessageByAliases,
    patchMessageAgentMetaWithResult,
    updateDbMessageContent,
    materializeToolProcessMedia,
    assistantSamplingSettlements,
    broadcastTap,
    commitMessageMediaRefs,
  } = deps;
  const log = createLogger('messagePersistBroadcaster');

  /** 每会话当前在飞的 assistant 文本 block:分配一次 persistId、累积全文,边界落库后清。 */
  interface AssistantBlock {
    persistId: string;
    text: string;
    /** Provider message identity; a changed identity is an assistant block boundary. */
    agentMessageId?: string;
    agentMeta: AgentMeta | null;
    /** Deferred plugin progress input stamped when a mid-turn tool boundary flushes this block. */
    pluginProgressInputId?: string;
    createdAt: number;
  }

  interface PendingPluginProgressCandidate {
    persistId: string;
    inputId: string;
    persisted: boolean;
  }

  const assistantBlocks = new Map<string, AssistantBlock>();
  const pendingPluginProgressBySession = new Map<string, PendingPluginProgressCandidate>();

  function clearPluginProgressState(sessionId: string): void {
    pendingPluginProgressBySession.delete(sessionId);
  }

  function notePluginProgressCandidate(
    sessionId: string,
    persistId: string,
    inputId: string | undefined,
    persisted: boolean,
    text: string,
  ): void {
    const block = assistantBlocks.get(sessionId);
    if (!inputId) {
      if (block?.persistId === persistId) block.pluginProgressInputId = undefined;
      if (pendingPluginProgressBySession.get(sessionId)?.persistId === persistId) {
        pendingPluginProgressBySession.delete(sessionId);
      }
      return;
    }
    if (text.trim() && (block?.persistId !== persistId || !block.pluginProgressInputId)) {
      pendingPluginProgressBySession.set(sessionId, { persistId, inputId, persisted });
    }
  }

  function promotePluginProgress(
    sessionId: string,
    inputId: string,
  ): void {
    const candidate = pendingPluginProgressBySession.get(sessionId);
    if (!candidate || candidate.inputId !== inputId) return;
    pendingPluginProgressBySession.delete(sessionId);
    const block = assistantBlocks.get(sessionId);
    if (block?.persistId === candidate.persistId) {
      if (
        block.agentMeta?.parentUuid ||
        block.agentMeta?.botPrivateReply ||
        block.agentMeta?.botTaskCoordination ||
        block.agentMeta?.pluginProgressInputId
      ) {
        return;
      }
      block.pluginProgressInputId = inputId;
      return;
    }
    if (!candidate.persisted) return;
    const clearBoundary = clearBoundaryBySession.get(sessionId);
    const isCurrentBoundary = () => clearBoundaryBySession.get(sessionId) === clearBoundary;
    const persistId = candidate.persistId;
    enqueueWrite(`plugin_progress_meta:${sessionId}:${persistId}`, async (ownerScope) => {
      if (!isCurrentBoundary() || !isOwnerScopeCurrent(ownerScope)) return;
      const patched = await patchMessageAgentMetaWithResult(
        sessionId,
        persistId,
        { pluginProgressInputId: inputId },
      );
      if (patched && isCurrentBoundary() && isOwnerScopeCurrent(ownerScope)) {
        await broadcastMessageAgentMetaUpdate(sessionId, persistId, ownerScope);
      }
    });
  }
  /** Exact provider item → durable row links, scoped to the current product turn. */
  const assistantItemPersistIds = new Map<string, Map<string, string>>();
  /** Native items whose response can still be invalidated by a sampling disconnect. */
  const pendingSamplingItems = new Map<string, Set<string>>();
  /** A closed native runtime no longer owns an unresolved item from its old history. */
  const samplingRuntimeIds = new Map<string, string>();
  function getAssistantSamplingRuntimeId(sessionId: string): string | null {
    return samplingRuntimeIds.get(sessionId) ?? null;
  }
  /** Persist the outcome before enqueueing its DB patch, so close/account switch
   * cannot erase the only proof that an item was accepted or failed. */
  function queueSamplingMetaPatch(
    sessionId: string,
    persistId: string,
    patch: Record<string, unknown>,
  ): void {
    queueSamplingSettlement(assistantSamplingSettlements.put({ sessionId, persistId, patch }));
  }

  function queueSamplingSettlement(entry: PendingSamplingSettlement): void {
    enqueueWrite(
      `assistant_sampling_meta:${entry.sessionId}:${entry.persistId}`,
      async (ownerScope) => {
        const patched = await patchMessageAgentMetaWithResult(
          entry.sessionId,
          entry.persistId,
          entry.patch,
        );
        // A resolved null means the row was removed. A rejection leaves the intent intact.
        assistantSamplingSettlements.acknowledge(entry);
        if (patched)
          await broadcastMessageAgentMetaUpdate(entry.sessionId, entry.persistId, ownerScope);
      },
    );
  }

  /** Replay only the active owner's durable intents, including after process restart. */
  async function flushAssistantSamplingMetadata(sessionId: string): Promise<boolean> {
    await drainPersistQueue();
    for (const entry of assistantSamplingSettlements.list(sessionId))
      queueSamplingSettlement(entry);
    await drainPersistQueue();
    return assistantSamplingSettlements.list(sessionId).length === 0;
  }

  /** Release only SDK-proven accepted items (or the remaining items at a terminal boundary). */
  function onAssistantSamplingAccepted(sessionId: string, itemIds?: readonly string[]): void {
    const pending = pendingSamplingItems.get(sessionId);
    if (!pending) return;
    const links = assistantItemPersistIds.get(sessionId);
    for (const itemId of itemIds ?? [...pending]) {
      if (!pending.delete(itemId)) continue;
      const persistId = links?.get(itemId);
      if (!persistId) continue;
      const block = assistantBlocks.get(sessionId);
      if (block?.persistId === persistId) {
        block.agentMeta = {
          ...(block.agentMeta ?? lastAgentMetaBySession.get(sessionId)),
          samplingAttemptPending: false,
        };
      } else {
        queueSamplingMetaPatch(sessionId, persistId, { samplingAttemptPending: false });
      }
    }
    if (!pending.size) pendingSamplingItems.delete(sessionId);
  }

  /** Mark an SDK-proven failed sampling attempt without changing or deleting its prose. */
  function onAssistantAttemptFailure(sessionId: string, data: unknown): void {
    if (!data || typeof data !== 'object') return;
    const failure = (data as { assistantAttemptFailure?: unknown }).assistantAttemptFailure;
    if (!failure || typeof failure !== 'object') return;
    const { threadId, turnId, attempt, agentMessageIds } = failure as Record<string, unknown>;
    if (
      typeof threadId !== 'string' ||
      typeof turnId !== 'string' ||
      !Number.isSafeInteger(attempt) ||
      typeof attempt !== 'number' ||
      attempt < 1 ||
      !Array.isArray(agentMessageIds)
    )
      return;
    const links = assistantItemPersistIds.get(sessionId);
    if (!links) return;
    for (const itemId of agentMessageIds) {
      if (typeof itemId !== 'string') continue;
      const persistId = links.get(itemId);
      if (!persistId) continue;
      const message = (data as { message?: unknown }).message;
      const marker = {
        threadId,
        turnId,
        attempt,
        itemId,
        ...(typeof message === 'string' ? { error: redactSensitiveText(message) } : {}),
      };
      links.delete(itemId);
      pendingSamplingItems.get(sessionId)?.delete(itemId);
      const block = assistantBlocks.get(sessionId);
      if (block?.persistId === persistId) {
        block.agentMeta = {
          ...(block.agentMeta ?? lastAgentMetaBySession.get(sessionId)),
          failedSamplingAttempt: marker,
          samplingAttemptPending: false,
          turnCompleted: false,
        };
        flushAssistantBlock(sessionId);
      } else {
        queueSamplingMetaPatch(sessionId, persistId, {
          failedSamplingAttempt: marker,
          samplingAttemptPending: false,
          turnCompleted: false,
        });
      }
      if (lastTopLevelAssistantPersistIdBySession.get(sessionId) === persistId) {
        lastTopLevelAssistantPersistIdBySession.delete(sessionId);
      }
    }
  }

  /**
   * 本轮 prompt 之前到达的非 final text（运行时就绪 / 重连期间的提示文本）会先建一个 block，
   * 它的 createdAt 早于本轮的 user 行。这样的 block 一旦被本轮写入（delta 或本轮全文快照），
   * 就把起点夹到本轮起点之后；否则落库的回复会排在触发它的 user 消息之前
   * （renderer 按 (createdAt, rowid) 排序）。本轮自己建的 block 起点就在本轮起点之后，不进这里。
   * 后台 turn 的文本不属于当前前台 turn，不抬（turnScope === 'background'）。
   */
  function stampBlockAfterTurnStart(
    sessionId: string,
    block: AssistantBlock,
    turnScope: 'turn' | 'background' | undefined,
  ): void {
    if (turnScope === 'background') return;
    const turnStartedAt = _turnStartedAtBySession.get(sessionId);
    if (turnStartedAt === undefined || turnStartedAt <= block.createdAt) return;
    // /clear 之前的 block 不抬升：抬上去会让 pre-clear 文本跟着漏进清空后的历史
    // （messages 按 createdAt > clearedAt 过滤、广播也用同一个边界）。
    const clearBoundary = clearBoundaryBySession.get(sessionId);
    if (clearBoundary !== undefined && block.createdAt <= clearBoundary) return;
    block.createdAt = turnStartedAt;
  }
  // In-flight thinking is not in SQLite until final. Keep one recoverable snapshot
  // so expanding midway does not depend on deltas a collapsed controller never received.
  const historyThinkingBlocks = new Map<string, Map<string, Message>>();
  // blockIds whose `final` arrived while its queued write has not settled yet, mapped
  // to the exact snapshot entry that write persists. Those snapshots survive turn
  // boundaries (the write's release callback owns them); a snapshot without a final
  // belongs to a dead attempt and is dropped on turn settle. Identity compare (not a
  // bare blockId set) keeps a stale write's release from unmarking a newer snapshot
  // re-created under the same blockId after a history cleanup.
  const historyThinkingFinalBlocks = new Map<string, Map<string, Message>>();
  const historyThinkingOwners = new Map<string, OwnerScope>();
  function clearSessionThinkingSnapshots(sessionId: string): void {
    historyThinkingBlocks.delete(sessionId);
    historyThinkingFinalBlocks.delete(sessionId);
    historyThinkingOwners.delete(sessionId);
  }
  function getSessionThinkingSnapshots(sessionId: string): Message[] {
    if (!isOwnerScopeCurrent(historyThinkingOwners.get(sessionId) ?? null)) {
      clearSessionThinkingSnapshots(sessionId);
      return [];
    }
    return [...(historyThinkingBlocks.get(sessionId)?.values() ?? [])];
  }

  /** Read the in-flight block without flushing or changing its persistence identity. */
  function getSessionTextSnapshot(sessionId: string) {
    const block = assistantBlocks.get(sessionId);
    if (!block?.text) return null;
    return {
      sessionId,
      persistId: block.persistId,
      event: {
        type: 'text',
        data: {
          text: block.text,
          isFinal: false,
          isFullText: true,
          createdAt: new Date(block.createdAt).toISOString(),
        },
        agentMeta: block.agentMeta,
      },
    };
  }
  interface SealedAssistantLateFinalCandidate {
    persistId: string;
    text: string;
    agentMessageId?: string;
    requestId?: string;
    uuid?: string;
  }

  /**
   * A stale-idle reconcile may persist a half-open block before the SDK's final
   * snapshot drains. Keep that exact SDK identity outside per-turn reset state so
   * the late snapshot can update/reuse the same row instead of creating another.
   */
  const sealedAssistantLateFinalBySession = new Map<string, SealedAssistantLateFinalCandidate>();

  /**
   * 最近一次边界(tool_use / interaction / done)flush 掉的 assistant block 身份。
   *
   * 交互边界会先 flushAssistantBlock 再落 ask_user / plan_review 行,而交互行会把
   * lastPersistedMsgBySession 刷成非 assistant —— 紧随其后的 message_end 全文快照
   * (isFinal + isFullText)看到的上一条已是交互行,相邻 DUP-SKIP 失效,于是同一段
   * 正文落第二行(现象:回复 → 提问卡 → 同一条回复)。这里单独记住这块已落库的身份,
   * 让同源快照复用它。
   *
   * 复用只发生在"交互行仍是最后一条已落库消息"的窗口内(见 onAssistantTextEvent):
   * 窗口内到达的全文快照按构造属于刚 flush 的同一块。新 assistant 行落库、开始新的
   * delta block、turn reset / clear 时都作废记录,避免吞掉合法的同文本新消息。
   * 交互被回答(onInteractionResolved)**不**作废记录:message_end 的全文快照与交互
   * 回答是两条竞速路径,用户可能在快照被消费前就答完,此时记录必须还活着,否则同一块
   * 正文会再落一行;窗口改由紧随其后的 tool_result 行(ask_user 工具结果)自然关闭 ——
   * 下一条 assistant 消息只可能在 tool_result 之后产生。复用命中后也不消费记录:终态
   * 快照可能重复投递,而交互行还占着 lastPersistedMsgBySession 时相邻 DUP-SKIP 看不到
   * 已落库的 assistant 行,删早了第二次投递就会再落一行。
   * 记录只在"flush 与交互行紧邻"时成立:flush 之后任何非交互消息先落库都会作废它
   * (见 notePersistedMessage),否则更晚到达的交互行会仅凭角色把陈旧记录重新激活,
   * 把当前这条 assistant 的终态全文写到更早那一行上。
   */
  const lastBoundaryFlushedAssistantBySession = new Map<
    string,
    { persistId: string; text: string; agentMessageId?: string }
  >();

  function matchesSealedAssistantIdentity(
    candidate: SealedAssistantLateFinalCandidate,
    agentMeta: AgentMeta | null,
    agentMessageId: string | undefined,
  ): boolean {
    if (
      candidate.agentMessageId !== undefined &&
      agentMessageId !== undefined &&
      candidate.agentMessageId !== agentMessageId
    ) {
      return false;
    }
    if (!agentMeta) return false;
    if (candidate.requestId !== undefined && agentMeta.requestId !== undefined) {
      return candidate.requestId === agentMeta.requestId;
    }
    return (
      candidate.uuid !== undefined &&
      agentMeta.uuid !== undefined &&
      candidate.uuid === agentMeta.uuid
    );
  }

  const clearBoundaryBySession = new Map<string, number>();

  function noteSessionClearBoundary(
    sessionId: string,
    clearedAt: string | number | null | undefined,
  ): void {
    if (clearedAt === null || clearedAt === undefined) {
      clearBoundaryBySession.delete(sessionId);
      return;
    }
    const parsed = typeof clearedAt === 'number' ? clearedAt : new Date(clearedAt).getTime();
    if (!Number.isFinite(parsed)) return;
    const current = clearBoundaryBySession.get(sessionId);
    if (current === undefined || parsed > current) {
      assistantItemPersistIds.delete(sessionId);
      pendingSamplingItems.delete(sessionId);
      clearSessionThinkingSnapshots(sessionId);
      clearBoundaryBySession.set(sessionId, parsed);
      sealedAssistantLateFinalBySession.delete(sessionId);
      lastBoundaryFlushedAssistantBySession.delete(sessionId);
      clearPluginProgressState(sessionId);
      // A cleared transcript must not be revived by a late terminal update from an
      // older background task. New tool calls repopulate this linkage after the boundary.
      clearAgentTaskPersistState(sessionId);
    }
  }

  /**
   * Background work belongs to an earlier provider turn, so its local turn-start
   * time—not the late event's arrival time—decides whether a /clear boundary
   * hides it. Missing/non-finite ownership is fail-closed only when a clear
   * boundary exists; sessions that were never cleared keep the legacy behavior.
   */
  function backgroundTurnPredatesSessionClear(sessionId: string, turnStartedAt: unknown): boolean {
    const clearBoundary = clearBoundaryBySession.get(sessionId);
    if (clearBoundary === undefined) return false;
    return (
      typeof turnStartedAt !== 'number' ||
      !Number.isFinite(turnStartedAt) ||
      turnStartedAt <= clearBoundary
    );
  }

  type CreateDbMessageBody = Parameters<typeof createDbMessage>[1];
  type OwnerScope = ReturnType<typeof broadcastTap.captureDataOwnerBroadcastScope> | null;

  /**
   * session-agent-switch:每会话当前 agent 引擎('cc'/'codex'),由 register.ts
   * wireSessionToIpc 在 session 建立时登记。broadcaster 落库的 SDK 事件行
   * (assistant/tool/thinking/error)逐行 stamp 到 messages.agent_kind——切换后
   * session.agent_kind 只代表"当前引擎",历史行的 agent_meta 必须按写入时引擎解析。
   * clearSessionPersistState 时清理。
   */
  // 'acp' = plugin engine task (docs/plans/acp-plugin-bridge.md); its rows carry no vendor meta.
  const dbAgentKindBySession = new Map<string, 'cc' | 'codex' | 'pi' | 'acp'>();

  function noteSessionAgentKind(sessionId: string, dbAgentKind: 'cc' | 'codex' | 'pi' | 'acp'): void {
    // Called once per newly bound Session instance; beginBinding filters repeat wiring.
    // A replacement can have the same business id AND agent kind, but owns no old items.
    if (dbAgentKindBySession.get(sessionId) === 'codex' || dbAgentKind === 'codex') {
      flushAssistantBlock(sessionId); // Preserve old buffered prose with its old pending epoch.
      assistantItemPersistIds.delete(sessionId);
      pendingSamplingItems.delete(sessionId);
      lastBoundaryFlushedAssistantBySession.delete(sessionId);
      sealedAssistantLateFinalBySession.delete(sessionId);
      lastPersistedMsgBySession.delete(sessionId);
      lastAssistantPersistIdBySession.delete(sessionId);
      lastTopLevelAssistantPersistIdBySession.delete(sessionId);
    }
    clearPluginProgressState(sessionId);
    samplingRuntimeIds.set(sessionId, createId());
    dbAgentKindBySession.set(sessionId, dbAgentKind);
  }

  function getSessionDbAgentKind(sessionId: string): 'cc' | 'codex' | 'pi' | 'acp' | null {
    return dbAgentKindBySession.get(sessionId) ?? null;
  }

  function withAgentKindStamp(sessionId: string, body: CreateDbMessageBody): CreateDbMessageBody {
    if (body.agentKind !== undefined) return body;
    const kind = dbAgentKindBySession.get(sessionId);
    return kind ? { ...body, agentKind: kind } : body;
  }

  function createVisibleDbMessage(
    sessionId: string,
    body: CreateDbMessageBody,
    ownerScope: OwnerScope,
  ): ReturnType<typeof createDbMessage> {
    const createdAt =
      typeof body.createdAt === 'number' && Number.isFinite(body.createdAt)
        ? body.createdAt
        : undefined;
    return createDbMessage(sessionId, body, {
      ...(createdAt === undefined
        ? {}
        : {
            shouldBroadcast: () => {
              const latestBoundary = clearBoundaryBySession.get(sessionId);
              return latestBoundary === undefined || createdAt > latestBoundary;
            },
          }),
      broadcastOwnerScope: ownerScope,
    });
  }

  /**
   * 每会话最近一次见到的非空 agentMeta(镜像 renderer 的 state.lastAgentMeta)。
   * 用于 flush 落库时的最后一级兜底:interaction(ask_user / plan_review / permission)
   * 边界不携带 agentMeta、且其前的 assistant text delta 携带的 meta 可能是 null / 上一条
   * 的陈旧 meta,若只用 block.agentMeta 会让该 assistant 以 null agent_meta 落库 →
   * rewind / fork 找锚点丢(不可回退项④)。renderer 老逻辑正是用 state.lastAgentMeta
   * 兜底,这里 1:1 对齐。
   */
  const lastAgentMetaBySession = new Map<string, AgentMeta>();

  /** 每会话当前 turn 的开始时刻(由 register.ts 在 status:isRunning=true 时调用)。
   * 用于 onTurnErrorEvent 判断 error 是否属于 /clear 之前的旧 turn(stale pre-clear turn)：
   * 若 turnStartedAt <= clearBoundary，该 error 行必须 cap 在 clear 边界之下，防止出现在清空后的新会话。
   * resetTurnPersistState / clearSessionPersistState 时清除。 */
  const _turnStartedAtBySession = new Map<string, number>();
  const _turnAttemptTokenBySession = new Map<string, number>();
  const _turnDedupIdBySession = new Map<string, string>();
  let _turnDedupSeq = 0;

  /** 远程 auth retry 的 deferred 路径专用：在 resetTurnPersistState 清掉 _turnStartedAtBySession
   * 之前保存一份 turn 开始时刻，供 persistTurnErrorDeferred IPC 晚到时仍能正确做 /clear cap。
   * noteTurnStarted / clearSessionPersistState 时清除（新 turn 开始或会话关闭时旧值失效）。 */
  const _savedTurnStartedAtForDeferred = new Map<string, number>();
  const _savedTurnDedupIdForDeferred = new Map<string, string>();

  /** register.ts 在 status:isRunning=true 时调用，记录新 turn 开始时刻。
   * 只在首次调用（Map 中无条目）时写入，忽略后续 isRunning:true 的覆盖，
   * 防止 Claude 工具进度 / Codex stage 等 mid-turn 进度事件在 /clear 之后
   * 用 post-clear 时间戳覆盖原始 pre-clear 起点，导致 /clear 竞态 cap 失效。 */
  function noteTurnStarted(sessionId: string, turnAttemptToken?: number): void {
    if (!_turnStartedAtBySession.has(sessionId)) {
      const now = Date.now();
      _turnStartedAtBySession.set(sessionId, now);
      if (typeof turnAttemptToken === 'number') {
        _turnAttemptTokenBySession.set(sessionId, turnAttemptToken);
      }
      _turnDedupIdBySession.set(sessionId, `${now}:${++_turnDedupSeq}`);
      // 新 turn 第一次记录时，旧的 deferred 保存值已无效，清掉防止 deferred IPC 用到旧 turn 的时刻。
      _savedTurnStartedAtForDeferred.delete(sessionId);
      _savedTurnDedupIdForDeferred.delete(sessionId);
    }
  }

  /** register.ts 在 isRemoteAuthRetry=true 时调用，把当前 turn 开始时刻保存到 deferred 专用 Map，
   * 使 persistTurnErrorDeferred IPC 在 resetTurnPersistState 清掉主 Map 后仍能取到正确时刻。 */
  function saveTurnStartedAtForDeferred(sessionId: string): void {
    const ts = _turnStartedAtBySession.get(sessionId);
    if (ts !== undefined) _savedTurnStartedAtForDeferred.set(sessionId, ts);
    const dedupId = _turnDedupIdBySession.get(sessionId);
    if (dedupId !== undefined) _savedTurnDedupIdForDeferred.set(sessionId, dedupId);
  }

  /** 记录最近一次非空 agentMeta(由 register.ts onEvent 在每个带 meta 的事件上调用)。 */
  function noteAgentMeta(sessionId: string, meta: AgentMeta): void {
    lastAgentMetaBySession.set(sessionId, meta);
  }

  /**
   * 每会话最近一条顶层 assistant 的 SDK uuid。不要在 turn 结束时清：
   * 下一条 user 消息需要把它写成 transcriptParentUuid，形成可用于 rewind 的因果链。
   */
  const lastAssistantTranscriptUuidBySession = new Map<string, string>();

  function noteAssistantTranscriptUuid(sessionId: string, meta: AgentMeta | null): void {
    const uuid = typeof meta?.uuid === 'string' && meta.uuid ? meta.uuid : undefined;
    const parentToolUseId =
      typeof meta?.parentUuid === 'string' && meta.parentUuid ? meta.parentUuid : undefined;
    if (uuid && !parentToolUseId) lastAssistantTranscriptUuidBySession.set(sessionId, uuid);
  }

  function getLastAssistantTranscriptUuid(sessionId: string): string | undefined {
    return lastAssistantTranscriptUuidBySession.get(sessionId);
  }

  function setLastAssistantTranscriptUuid(sessionId: string, uuid: string | undefined): void {
    if (uuid) {
      lastAssistantTranscriptUuidBySession.set(sessionId, uuid);
    } else {
      lastAssistantTranscriptUuidBySession.delete(sessionId);
    }
  }

  /**
   * 每会话"最后一条已入队落库的消息"(role + 内容 + persistId)。镜像 renderer 老 reducer
   * 的 isFinal burst DUP-SKIP(makerChatStore 旧 757-762:"最后一条是内容相同的非流式
   * assistant 就跳过 create")—— 落库收口 main 后,这道去重必须在 main 对称存在,否则重复
   * isFinal(translator 兜底边缘 / result 补推在 block 已 flush 后又来同内容)会让 main 落
   * 第二行、renderer DUP-SKIP 只挡显示不挡库 → 重开会话 assistant 翻倍(正是本 MR 要消灭
   * 的重复行)。
   *
   * 只去重"相邻、内容相同且 provider item 身份相同"的 assistant:任何其它消息
   * (tool_use / tool_result / thinking / ask_user / plan_review)入队都会刷新这条记录；不同
   * agentMessageId 即使文本相同也必须保留为两条消息。
   */
  const lastPersistedMsgBySession = new Map<
    string,
    { role: string; text: string; persistId: string; agentMessageId?: string }
  >();

  function notePersistedMessage(
    sessionId: string,
    role: string,
    persistId: string,
    text = '',
    agentMessageId?: string,
  ): void {
    // 边界复用候选只在"交互行紧随 flush 落库"时有效:flushAssistantBlock 与
    // onInteractionMessage 在同一段同步代码里先后落库,所以 flush 之后第一条落库的不是
    // 交互行,就说明这次 flush 不是交互边界(或交互行不是紧邻的那条)。立即作废候选,
    // 防止更晚到达的 ask_user / plan_review 行仅凭角色把陈旧候选重新激活,把当前这条
    // assistant 的终态全文写到更早那一行上。
    if (role !== 'ask_user' && role !== 'plan_review') {
      lastBoundaryFlushedAssistantBySession.delete(sessionId);
    }
    lastPersistedMsgBySession.set(sessionId, { role, text, persistId, agentMessageId });
  }

  /**
   * 每会话"本 turn 最后一条已入队落库的 assistant 文本"的 persistId。turn 结束(done)
   * 时由 register.ts 经 consumeLastAssistantPersistId 取走,用于把 per-turn 费用挂到该
   * 条消息的 agent_meta 上。consume 即清(get + delete):纯 tool 轮取到 undefined 不挂;
   * terminal error 调用方用同一 id 写失败边界，并可交接给稍后的 paired done。
   */
  const lastAssistantPersistIdBySession = new Map<string, string>();
  /**
   * 标题 turn seal 必须落在最后一条顶层 Assistant；Subagent 行会被标题选择器过滤，
   * 若 seal 写到它上面，顶层施工播报仍会退回 legacy final。
   */
  const lastTopLevelAssistantPersistIdBySession = new Map<string, string>();
  const EMPTY_TOOL_USE_IDS: ReadonlySet<string> = new Set<string>();

  /** 取出并清除本 turn 最后一条 assistant 的 persistId(没有则 undefined)。 */
  function consumeLastAssistantPersistId(sessionId: string): string | undefined {
    const id = lastAssistantPersistIdBySession.get(sessionId);
    lastAssistantPersistIdBySession.delete(sessionId);
    return id;
  }

  /** 取出并清除本 turn 最后一条顶层 Assistant 的 persistId。 */
  function consumeLastTopLevelAssistantPersistId(sessionId: string): string | undefined {
    const id = lastTopLevelAssistantPersistIdBySession.get(sessionId);
    lastTopLevelAssistantPersistIdBySession.delete(sessionId);
    return id;
  }

  function markAssistantTurnBoundary(
    sessionId: string,
    clientId: string | undefined,
    completed: boolean,
    metaPatch?: Pick<AgentMeta, 'nativeForkAnchor'>,
    taskResultInputIds?: readonly string[],
  ): Promise<boolean> {
    if (!sessionId || !clientId) return Promise.resolve(false);
    return enqueueDurableWrite(
      `turn-boundary:${sessionId}:${clientId}:${completed}`,
      async (ownerScope) => {
        const botTaskResults =
          completed && taskResultInputIds?.length
            ? await readTaskResultsForReply(sessionId, clientId, taskResultInputIds).catch(() => {
                log.warn('Could not attach teammate results; standalone receipts remain available');
                return [];
              })
            : [];
        const patched = await patchMessageAgentMetaWithResult(sessionId, clientId, {
          ...metaPatch,
          ...(botTaskResults.length ? { botTaskResults } : {}),
          turnCompleted: completed,
        });
        if (!patched) return false;
        return broadcastMessageAgentMetaUpdate(sessionId, clientId, ownerScope);
      },
    );
  }

  /**
   * SDK done 是比 user 消息更细的真实 turn 边界。把它盖到本 turn 的收尾 assistant
   * 上，供 Desktop / Mobile 在后台任务自动续跑新 SDK turn 时分别保留两轮正式回复。
   * 返回 false 表示本轮没有 assistant 文本；调用方无需广播。
   */
  function markAssistantTurnCompleted(
    sessionId: string,
    clientId: string | undefined,
    metaPatch?: Pick<AgentMeta, 'nativeForkAnchor'>,
    taskResultInputIds?: readonly string[],
  ): Promise<boolean> {
    return markAssistantTurnBoundary(sessionId, clientId, true, metaPatch, taskResultInputIds);
  }

  /**
   * Terminal error 没有可选作正式答复的 Assistant，但仍需留下现代 turn 边界，
   * 防止后续成功轮次出现后把失败轮的最后一条施工播报误当成 legacy final。
   */
  function markAssistantTurnFailed(
    sessionId: string,
    clientId: string | undefined,
  ): Promise<boolean> {
    return markAssistantTurnBoundary(sessionId, clientId, false);
  }

  /**
   * Codex emits `done` for every terminal turn, including user interruption and
   * failure. Only the successful variant may create a persisted completion seal;
   * otherwise historical plan recovery would later treat partial work as done.
   */
  function isSuccessfulCodexDoneEventData(data: unknown): boolean {
    if (!data || typeof data !== 'object' || Array.isArray(data)) return false;
    const done = data as { cancelled?: unknown; raw?: unknown };
    if (done.cancelled === true) return false;
    if (!done.raw || typeof done.raw !== 'object' || Array.isArray(done.raw)) return false;
    const status = (done.raw as { status?: unknown }).status;
    return status === 'completed';
  }

  /**
   * Claude 的 done 没有显式状态字段:非静默停止、且结果不是 error 即成功。
   * 只有成功变体才能给 canonical 快照盖完成章;否则历史计划恢复会把
   * 半截工作当成已收口。
   */
  function isSuccessfulClaudeDoneEventData(data: unknown): boolean {
    return sharedIsSuccessfulClaudeDoneEventData(data);
  }

  /**
   * 给一条自动续跑（中断自愈）的 user 消息补上**结果**。
   *
   * 为什么必须有这一步:那条消息在「续跑指令发出去」的瞬间就落库了,而那时还完全不知道
   * 有没有真的连上。只按落库渲染就会出现「明明重连失败了,历史里却写着已重新连接」——
   * 连续 5 次全失败会留下 5 句假话。所以结果由后续事件回填:
   *  - `succeeded`:模型产出了实质内容(text / tool_use),这才是"连上了"的证据。
   *  - `failed`:又被打断、或最终落到 error。
   * 未回填(两者都没发生)= 还在等结果,renderer 继续显示"重新连接中"。
   */
  function markAutoResumeOutcome(
    sessionId: string,
    clientId: string | undefined,
    outcome: 'succeeded' | 'failed',
  ): Promise<boolean> {
    if (!sessionId || !clientId) return Promise.resolve(false);
    return enqueueDurableWrite(
      `auto-resume-outcome:${sessionId}:${clientId}`,
      async (ownerScope) => {
        const patched = await patchMessageAgentMetaWithResult(sessionId, clientId, {
          autoResumeOutcome: outcome,
        });
        if (!patched) return false;
        return broadcastMessageAgentMetaUpdate(sessionId, clientId, ownerScope);
      },
    );
  }

  /**
   * 串行异步写队列。把同步 sqlite 写挪出 onEvent 同步栈(microtask 才 drain),且天然
   * 序列化(sqlite 本就单写者)。每个 link 单独 catch,失败只 warn、不打断后续写。
   */
  let writeChain: Promise<unknown> = Promise.resolve();
  const MAX_FAILED_WRITES = 512;
  const failedWrites: {
    label: string;
    ownerScope: OwnerScope;
    canStart?: () => boolean;
    perform: (scope: OwnerScope) => Promise<unknown>;
  }[] = [];
  let droppedFailedWritesCount = 0;
  const OWNER_SCOPE_SUPERSEDED = 'OWNER_SCOPE_SUPERSEDED';

  function pushFailedWrite(entry: (typeof failedWrites)[number]): void {
    // Reclaim entries whose app-session owner is already superseded before enforcing the cap.
    for (let i = failedWrites.length - 1; i >= 0; i -= 1) {
      const existing = failedWrites[i]!;
      const valid = existing.canStart ? existing.canStart() : isOwnerScopeCurrent(existing.ownerScope);
      if (!valid) failedWrites.splice(i, 1);
    }
    while (failedWrites.length >= MAX_FAILED_WRITES) {
      failedWrites.shift();
      droppedFailedWritesCount += 1;
      if (droppedFailedWritesCount === 1 || droppedFailedWritesCount % 100 === 0) {
        log.warn('failedWrites queue reached cap; dropping oldest pending write', {
          cap: MAX_FAILED_WRITES,
          droppedTotal: droppedFailedWritesCount,
        });
      }
    }
    failedWrites.push(entry);
  }

  function captureOwnerScope(): ReturnType<
    typeof broadcastTap.captureDataOwnerBroadcastScope
  > | null {
    return broadcastTap.captureDataOwnerBroadcastScope?.() ?? null;
  }

  function isOwnerScopeCurrent(
    scope: ReturnType<typeof broadcastTap.captureDataOwnerBroadcastScope> | null,
  ): boolean {
    return scope === null || broadcastTap.isDataOwnerBroadcastScopeCurrent?.(scope) !== false;
  }

  function ownerScopeSupersededError(): Error & { code: string } {
    return Object.assign(new Error('durable write superseded by an app-session boundary'), {
      code: OWNER_SCOPE_SUPERSEDED,
    });
  }

  function isOwnerScopeSupersededError(error: unknown): boolean {
    return (
      error !== null &&
      typeof error === 'object' &&
      (error as { code?: unknown }).code === OWNER_SCOPE_SUPERSEDED
    );
  }

  function enqueueWrite(label: string, fn: (ownerScope: OwnerScope) => Promise<unknown>): void {
    const ownerScope = captureOwnerScope();
    writeChain = writeChain
      .then(() => {
        if (!isOwnerScopeCurrent(ownerScope)) {
          log.debug('message persist skipped after app-session boundary', { label });
          return;
        }
        if (deps.onPersistenceError && failedWrites.length) {
          pushFailedWrite({ label, ownerScope, perform: fn });
          return;
        }
        return fn(ownerScope);
      })
      .catch((err) => {
        if (deps.onPersistenceError && isOwnerScopeCurrent(ownerScope)) {
          pushFailedWrite({ label, ownerScope, perform: fn });
          deps.onPersistenceError(err);
        }
        log.warn('message persist failed', {
          label,
          error: err instanceof Error ? err.message : String(err),
        });
      });
  }

  /**
   * error 行写入专用队列：owner-scope 跳过或写入失败时也必须解开预留 waiter，
   * 否则 dismiss-error 会一直等这条预留 id 落库。
   */
  function enqueueTurnErrorWrite(
    sessionId: string,
    persistId: string,
    fn: (ownerScope: OwnerScope) => Promise<unknown>,
  ): void {
    const ownerScope = captureOwnerScope();
    const label = `turn_error:${sessionId}:${persistId}`;
    writeChain = writeChain
      .then(async () => {
        try {
          if (!isOwnerScopeCurrent(ownerScope)) {
            log.debug('message persist skipped after app-session boundary', { label });
            return;
          }
          if (deps.onPersistenceError && failedWrites.length) {
            pushFailedWrite({ label, ownerScope, perform: fn });
          } else await fn(ownerScope);
        } finally {
          resolveTurnErrorWaiter(sessionId, persistId);
        }
      })
      .catch((err) => {
        if (deps.onPersistenceError && isOwnerScopeCurrent(ownerScope)) {
          pushFailedWrite({ label, ownerScope, perform: fn });
          deps.onPersistenceError(err);
        }
        log.warn('message persist failed', {
          label,
          error: err instanceof Error ? err.message : String(err),
        });
      });
  }

  /** 在事件入队时冻结 agent_kind，避免 writeChain 延迟执行时读到切换后的可变 Map。 */
  function enqueueVisibleDbMessage(
    label: string,
    sessionId: string,
    body: CreateDbMessageBody,
    onPersisted?: () => void,
  ): void {
    const stamped = withAgentKindStamp(sessionId, body);
    enqueueWrite(label, async (ownerScope) => {
      const result = await createVisibleDbMessage(sessionId, stamped, ownerScope);
      onPersisted?.();
      return result;
    });
  }

  /**
   * 把外部 db write 串到同一 writeChain FIFO, 返回 typed 结果。给 session storage /
   * 其他 desktop-side 持久化用 — 让它们跟 message + cursor 写共享 FIFO 序列化,
   * 消除"两本帐"race (典型: 旧版 cursor 写跟 sdkSessionId 写 storage.update 不在同
   * FIFO, init event 已推 cursor 但 sdkSessionId 没落盘时 crash → 下次 reattach
   * 从 cursor 起跳, init event 永远丢, sdkSessionId 空)。
   *
   * `fn` 在 microtask 里跑, 内部用 sync drizzle write OK; reject 透传给调用方, 单
   * 个 link reject 不打断后续 chain (跟 enqueueWrite 的吞错语义对齐, log.warn 即可)。
   */
  function enqueueDurableWrite<T>(
    label: string,
    fn: (ownerScope: OwnerScope) => Promise<T> | T,
    canStart?: () => boolean,
  ): Promise<T> {
    const ownerScope = captureOwnerScope();
    const current = canStart ?? (() => isOwnerScopeCurrent(ownerScope));
    return new Promise<T>((resolve, reject) => {
      writeChain = writeChain
        .then(async () => {
          if (!current()) {
            reject(ownerScopeSupersededError());
            return;
          }
          if (deps.onPersistenceError && failedWrites.length) {
            pushFailedWrite({ label, ownerScope, canStart, perform: async (scope) => fn(scope) });
            reject(new Error('Message persistence is paused'));
            return;
          }
          try {
            const value = await fn(ownerScope);
            // The durable side effect may have committed just before an app
            // session boundary becomes observable.  Keep that commit's result:
            // callers must not retry or compensate a row/ledger write merely
            // because its owner-scoped broadcast is now stale.  Each fn owns
            // suppressing its old-owner broadcast via ownerScope.
            resolve(value);
          } catch (err) {
            if (deps.onPersistenceError && current()) {
              pushFailedWrite({ label, ownerScope, canStart, perform: async (scope) => fn(scope) });
              deps.onPersistenceError(err);
            }
            if (!isOwnerScopeSupersededError(err)) {
              log.warn('durable write failed', {
                label,
                error: err instanceof Error ? err.message : String(err),
              });
            }
            reject(err);
          }
        })
        // 防止单个 reject 把 writeChain 整条 promise 弄 rejected (后续 .then 不跑),
        // 跟内部 enqueueWrite 同款防御。
        .catch(() => undefined);
    });
  }

  /**
   * 等当前 chain 上排队的所有写完成。给 cc-remote seq cursor 持久化用:
   * cursor flush 前先 await drain, 保证 DB 里 message 已落到对应 seq 才推 cursor,
   * desktop crash 时不会出现 cursor 已推但 message 没存的 hole。
   * 只 await 调用瞬间的 chain snapshot — 之后新 enqueue 的写不算 (那些是后续 seq,
   * 下一次 flush 时再 drain)。
   */
  async function drainPersistQueue(): Promise<void> {
    // capture snapshot — 后面 enqueueWrite 重新赋值 writeChain 不影响这次 await
    const snapshot = writeChain;
    try {
      await snapshot;
    } catch {
      // 每个 link 自己 catch 过了, 这里不会抛; 兜底防御。
    }
  }

  /** Retry the captured write, never a model/tool execution or a new owner's IO. */
  async function retryFailedWrites(): Promise<void> {
    const retry = writeChain.then(async () => {
      while (failedWrites.length) {
        const entry = failedWrites[0]!;
        if (entry.canStart ? entry.canStart() : isOwnerScopeCurrent(entry.ownerScope)) await entry.perform(entry.ownerScope);
        failedWrites.shift();
      }
    });
    writeChain = retry.catch(() => undefined);
    await retry;
  }

  function enqueuePersistAssistant(
    sessionId: string,
    clientId: string,
    content: string,
    agentMeta: AgentMeta | null,
    createdAt: number,
    agentMessageId?: string,
  ): void {
    // 有新的 assistant 行要落库:上一条边界 flush 身份作废,防止迟到的全文快照
    // 误复用到更早的消息上。flushAssistantBlockInternal 在本函数返回后重新登记。
    lastBoundaryFlushedAssistantBySession.delete(sessionId);
    noteAssistantTranscriptUuid(sessionId, agentMeta);
    enqueueVisibleDbMessage(`assistant:${sessionId}:${clientId}`, sessionId, {
      clientId,
      role: 'assistant',
      content,
      // Add identity only after the caller has resolved model/usage fallbacks.
      agentMeta: agentMessageId
        ? {
            ...agentMeta,
            agentMessageId,
            ...(pendingSamplingItems.get(sessionId)?.has(agentMessageId)
              ? { samplingAttemptPending: { runtimeId: samplingRuntimeIds.get(sessionId)! } }
              : {}),
          }
        : (agentMeta ?? null),
      createdAt,
    });
    notePersistedMessage(sessionId, 'assistant', clientId, content, agentMessageId);
    lastAssistantPersistIdBySession.set(sessionId, clientId);
    if (
      isTopLevelTitleAssistant(
        agentMeta as Record<string, unknown> | null,
        knownToolUseIdsBySession.get(sessionId) ?? EMPTY_TOOL_USE_IDS,
      )
    ) {
      lastTopLevelAssistantPersistIdBySession.set(sessionId, clientId);
    }
  }

  /**
   * 每会话已落库过的 tool_use 的 toolUseId 集合。tool_result_full 早到(无对应
   * tool_result 映射)时,用它判断"tool_use 是否已到"决定 eager-create 还是 buffer
   * (对齐 renderer 老逻辑的 hasKnownToolUse 检查)。Phase 3 先填充,Phase 4 消费。
   */
  const knownToolUseIdsBySession = new Map<string, Set<string>>();
  const toolUseCreatedAtBySession = new Map<string, Map<string, number>>();
  /**
   * 每会话 toolUseId → { toolName, input }。媒体 echo 兜底用:flushOrphanToolResults
   * 需要按 tool_use 的 input.args 去 mediaToolResultFallback 池里认领结果。
   */
  /**
   * Codex 计划行的持久化引用,按 `plan:<turnId>` 存活到**产品 turn** 结束。
   *
   * 为什么不能复用 toolUseInfoBySession / updatableToolUsePersistIdBySession:
   * 那两张表是 per-SDK-segment 的,每个 continuation boundary 都会被
   * resetTurnPersistState 清空。分段 turn(S1 产出计划 → continuation done →
   * S2 最终 done)在最终 done 时已经查不到计划行,既不写终态章也不写
   * turnCompleted:false,重载后胶囊走旧版全勾完兜底 → 永久钉住(review P1-1)。
   * 计划行的归属键是 turnId,与 SDK 分段无关,所以单独存一张按 turnId 的表,
   * 只在同一 turnId 被新计划覆盖或 finalize 后清理。
   */
  const codexPlanRowByTurnToolUseId = new Map<
    string,
    Map<string, { persistId: string; input: unknown }>
  >();

  const MAX_RETAINED_TOOL_USE_INPUT_CHARS = 64 * 1024;
  const MAX_TOOL_USE_INFO_PER_SESSION = 2000;
  const toolUseInfoBySession = new Map<
    string,
    Map<string, { toolName: string; mcpToolName?: string; input?: unknown; isSnapshot?: boolean }>
  >();

  function retainToolUseInputForTurn(
    toolName: string,
    input: unknown,
    mcpToolName?: string,
  ): unknown {
    if (toolName === 'update_plan') return input;
    const isMcpTool =
      Boolean(mcpToolName) ||
      toolName.startsWith('mcp__') ||
      toolName.startsWith('mcp:');
    if (!isMcpTool) {
      return undefined;
    }
    try {
      const serialized = JSON.stringify(input);
      if (serialized && serialized.length <= MAX_RETAINED_TOOL_USE_INPUT_CHARS) return input;
    } catch {
      // Unserializable input cannot match fallback receipt pools anyway.
    }
    return undefined;
  }

  function rememberToolUseInfo(
    sessionId: string,
    toolUseId: string,
    toolName: string,
    input: unknown,
    isSnapshot = false,
    mcpToolName?: string,
  ): void {
    const map = getOrCreateSessionMap(toolUseInfoBySession, sessionId);
    map.set(toolUseId, {
      toolName,
      ...(mcpToolName ? { mcpToolName } : {}),
      input: retainToolUseInputForTurn(toolName, input, mcpToolName),
      ...(isSnapshot ? { isSnapshot: true } : {}),
    });
    if (map.size > MAX_TOOL_USE_INFO_PER_SESSION) {
      for (const [id, info] of map) {
        if (map.size <= MAX_TOOL_USE_INFO_PER_SESSION) break;
        if (info.isSnapshot || info.toolName === 'update_plan' || info.toolName.startsWith('collab:')) continue;
        map.delete(id);
      }
    }
  }

  function releaseToolUseInputOnResult(sessionId: string, toolUseIds: readonly string[]): void {
    const map = toolUseInfoBySession.get(sessionId);
    if (!map) return;
    for (const id of toolUseIds) {
      const info = map.get(id);
      if (info && info.input !== undefined && info.toolName !== 'update_plan') {
        info.input = undefined;
      }
    }
  }
  function getHistoryToolName(sessionId: string, toolUseId: string): string {
    return toolUseInfoBySession.get(sessionId)?.get(toolUseId)?.toolName ?? '';
  }

  const updatableToolUsePersistIdBySession = new Map<string, Map<string, string>>();
  /**
   * Agent/Task terminal events are live-only, while the originating tool_use is durable.
   * Keep their row id beyond per-turn resets so late background completion can patch the
   * original row. Session cleanup owns reclamation.
   */
  const agentTaskToolUsePersistIdBySession = new Map<string, Map<string, string>>();
  const pendingAgentTaskStatusBySession = new Map<string, Map<string, AgentTaskTerminalStatus>>();
  const agentTaskPersistScopeBySession = new Map<string, object>();

  type AgentTaskPersistLink = { alias: string; persistId: string };

  function clearAgentTaskPersistState(sessionId: string): void {
    agentTaskToolUsePersistIdBySession.delete(sessionId);
    pendingAgentTaskStatusBySession.delete(sessionId);
    // An in-flight database recovery must not restore links after /clear or
    // session cleanup. Deleting this identity invalidates its captured scope.
    agentTaskPersistScopeBySession.delete(sessionId);
  }

  function captureAgentTaskPersistScope(sessionId: string): object {
    const existing = agentTaskPersistScopeBySession.get(sessionId);
    if (existing) return existing;
    const scope = {};
    agentTaskPersistScopeBySession.set(sessionId, scope);
    return scope;
  }

  function findAgentTaskPersistLink(
    sessionId: string,
    aliases: readonly string[],
  ): AgentTaskPersistLink | undefined {
    const persistIds = agentTaskToolUsePersistIdBySession.get(sessionId);
    for (const alias of aliases) {
      const persistId = persistIds?.get(alias);
      if (persistId) return { alias, persistId };
    }
    return undefined;
  }

  function rememberAgentTaskAliases(
    sessionId: string,
    aliases: readonly string[],
    persistId: string,
  ): void {
    const persistIds = getOrCreateSessionMap(agentTaskToolUsePersistIdBySession, sessionId);
    for (const alias of aliases) persistIds.set(alias, persistId);
  }

  async function patchAgentTaskTerminalStatus(
    sessionId: string,
    link: AgentTaskPersistLink,
    status: AgentTaskTerminalStatus,
    ownerScope: OwnerScope,
  ): Promise<void> {
    const isLinkCurrent = () =>
      agentTaskToolUsePersistIdBySession.get(sessionId)?.get(link.alias) === link.persistId;
    // /clear and session cleanup synchronously discard the linkage. Recheck at
    // both async boundaries so an already-queued terminal update cannot patch
    // or rebroadcast a row that no longer belongs to the visible transcript.
    if (!isLinkCurrent()) return;
    const patched = await patchMessageAgentMetaWithResult(sessionId, link.persistId, {
      agentTaskStatus: status,
    });
    if (patched && isLinkCurrent()) {
      await broadcastMessageAgentMetaUpdate(sessionId, link.persistId, ownerScope);
    }
  }

  function clearRecoveredPendingAgentTaskStatus(
    sessionId: string,
    aliases: readonly string[],
    status: AgentTaskTerminalStatus,
  ): void {
    const pending = pendingAgentTaskStatusBySession.get(sessionId);
    if (!pending) return;
    for (const alias of aliases) {
      if (pending.get(alias) === status) pending.delete(alias);
    }
    if (pending.size === 0) pendingAgentTaskStatusBySession.delete(sessionId);
  }

  function agentTaskMetaForToolUse(
    sessionId: string,
    toolUseId: string,
    toolName: string,
    agentMeta: AgentMeta | null,
  ): AgentMeta | null {
    if (!toolUseId || !isAgentTaskToolName(toolName)) return agentMeta;
    const pendingStatus = pendingAgentTaskStatusBySession.get(sessionId)?.get(toolUseId);
    if (!pendingStatus) return agentMeta;
    pendingAgentTaskStatusBySession.get(sessionId)?.delete(toolUseId);
    return { ...(agentMeta ?? {}), agentTaskStatus: pendingStatus };
  }

  function rememberAgentTaskToolUse(
    sessionId: string,
    toolUseId: string,
    toolName: string,
    persistId: string,
  ): void {
    if (!toolUseId || !isAgentTaskToolName(toolName)) return;
    rememberAgentTaskAliases(sessionId, [toolUseId], persistId);
  }

  /** Persist an exact terminal lifecycle fact for history replay. */
  function onAgentTaskUpdateEvent(sessionId: string, data: unknown): boolean {
    const update = normalizeAgentTaskUpdate(data);
    if (!update || update.taskType === 'local_bash' || update.taskType === 'local_workflow') {
      return false;
    }

    const aliases = [update.parentToolUseId, update.taskId].filter(
      (value): value is string => typeof value === 'string' && value.length > 0,
    );
    let link = findAgentTaskPersistLink(sessionId, aliases);

    // A provider may introduce taskId beside parentToolUseId on a running update,
    // then send a terminal update with taskId alone. Learn every alias as soon as
    // any one of them resolves; running progress remains live-only.
    if (link) rememberAgentTaskAliases(sessionId, aliases, link.persistId);

    const observation =
      data && typeof data === 'object' && !Array.isArray(data)
        ? normalizeSubagentObservation((data as Record<string, unknown>).subagentObservation)
        : null;
    // Codex spawn/control items can report `completed` while their descendants
    // are still running. Only the harness-neutral terminal marker is lifecycle
    // authority; status-only summaries remain live progress and must not win
    // over later running updates during history replay.
    const status =
      observation?.kind === 'terminal'
        ? normalizeAgentTaskTerminalStatus(update.status)
        : undefined;
    if (!status) return false;
    if (!link) {
      const pending = getOrCreateSessionMap(pendingAgentTaskStatusBySession, sessionId);
      const pendingAlias = update.parentToolUseId ?? update.taskId;
      pending.set(pendingAlias, status);
      const persistScope = captureAgentTaskPersistScope(sessionId);
      const isTerminalStillPending = () =>
        pendingAgentTaskStatusBySession.get(sessionId)?.get(pendingAlias) === status;
      const isRecoveryCurrent = () =>
        agentTaskPersistScopeBySession.get(sessionId) === persistScope && isTerminalStillPending();
      enqueueWrite(
        `agent_task_terminal_rehydrate:${sessionId}:${aliases.join(':')}`,
        async (ownerScope) => {
          if (!isRecoveryCurrent()) return;

          link = findAgentTaskPersistLink(sessionId, aliases);
          if (!link) {
            let resolvedAliases = aliases;
            let persisted = await findVisibleToolUseMessageByAliases(sessionId, resolvedAliases);
            if (!isRecoveryCurrent()) return;

            // Claude task_updated events may carry only the runtime taskId. After
            // restart, recover its durable parent tool-use alias from the existing
            // Subagent projection before looking up the originating message row.
            if (!persisted) {
              const run = await getSubagentRunDetail(sessionId, update.provider, update.taskId);
              if (!isRecoveryCurrent()) return;
              if (run?.parentToolUseId && !resolvedAliases.includes(run.parentToolUseId)) {
                resolvedAliases = [...resolvedAliases, run.parentToolUseId];
                persisted = await findVisibleToolUseMessageByAliases(sessionId, resolvedAliases);
                if (!isRecoveryCurrent()) return;
              }
            }
            if (!persisted) return;
            rememberAgentTaskAliases(
              sessionId,
              [...resolvedAliases, persisted.toolUseId],
              persisted.clientId,
            );
            link = { alias: persisted.toolUseId, persistId: persisted.clientId };
          } else {
            rememberAgentTaskAliases(sessionId, aliases, link.persistId);
          }

          clearRecoveredPendingAgentTaskStatus(sessionId, aliases, status);
          await patchAgentTaskTerminalStatus(sessionId, link, status, ownerScope);
        },
      );
      return true;
    }

    const linkedTask = link;
    enqueueWrite(`agent_task_terminal:${sessionId}:${linkedTask.persistId}`, async (ownerScope) => {
      await patchAgentTaskTerminalStatus(sessionId, linkedTask, status, ownerScope);
    });
    return true;
  }

  interface BackgroundTurnPersistState {
    createdAt: number;
    agentMeta: AgentMeta | null;
    knownToolUseIds: Set<string>;
    pendingToolUseIds: Set<string>;
    toolUseCreatedAt: Map<string, number>;
    toolUseInfo?: Map<string, { toolName: string; mcpToolName?: string; input?: unknown }>;
    toolResultIdByToolUseId: Map<string, string>;
    pendingFullTextByToolUseId: Map<string, { text: string; createdAt: number }>;
    toolResultContentByClientId: Map<string, string>;
  }

  const MAX_BACKGROUND_TURN_STATES_PER_SESSION = 16;
  const BACKGROUND_TURN_STATE_TTL_MS = 30 * 60 * 1000;

  /**
   * Late child results are still useful after a parent turn has ended, but must
   * not borrow the next turn's persistence context. Keep snapshots keyed by the
   * in-flight collab tool ids for events explicitly marked `turnScope=background`.
   * Plugin engines (ACP) keep a call they have not finished open past `end_turn`
   * and report its result between turns, so every pending call of theirs is kept.
   */
  const backgroundTurnPersistStatesBySession = new Map<string, BackgroundTurnPersistState[]>();

  function pruneBackgroundTurnPersistStates(sessionId: string, now = Date.now()): void {
    const snapshots = backgroundTurnPersistStatesBySession.get(sessionId);
    if (!snapshots || snapshots.length === 0) return;
    const cutoff = now - BACKGROUND_TURN_STATE_TTL_MS;
    let writeIdx = 0;
    for (let i = 0; i < snapshots.length; i += 1) {
      const state = snapshots[i]!;
      if (state.createdAt > cutoff) {
        snapshots[writeIdx++] = state;
      }
    }
    snapshots.length = writeIdx;
    if (snapshots.length > MAX_BACKGROUND_TURN_STATES_PER_SESSION) {
      snapshots.splice(0, snapshots.length - MAX_BACKGROUND_TURN_STATES_PER_SESSION);
    }
    if (snapshots.length === 0) {
      backgroundTurnPersistStatesBySession.delete(sessionId);
    }
  }

  function pushBackgroundTurnPersistState(
    sessionId: string,
    snapshot: BackgroundTurnPersistState,
  ): void {
    const snapshots = backgroundTurnPersistStatesBySession.get(sessionId) ?? [];
    snapshots.push(snapshot);
    backgroundTurnPersistStatesBySession.set(sessionId, snapshots);
    pruneBackgroundTurnPersistStates(sessionId, snapshot.createdAt);
  }

  function preserveTurnPersistStateForBackground(sessionId: string): void {
    const knownToolUseIds = knownToolUseIdsBySession.get(sessionId) ?? new Set<string>();
    const toolUseInfo = toolUseInfoBySession.get(sessionId);
    const pluginEngine = getSessionDbAgentKind(sessionId) === 'acp';
    const collabToolUseIds = new Set(
      [...knownToolUseIds].filter((toolUseId) => {
        const info = toolUseInfo?.get(toolUseId);
        // Display-only snapshots (e.g. ACP `plan` / `plan_update` → `update_plan`)
        // never emit a paired tool_result; do not retain a background persist context for them.
        if (info?.isSnapshot) return false;
        return pluginEngine || info?.toolName.startsWith('collab:') === true;
      }),
    );
    const resultIds = toolResultIdByToolUseId.get(sessionId) ?? new Map<string, string>();
    const pendingToolUseIds = new Set(
      [...collabToolUseIds].filter((toolUseId) => !resultIds.has(toolUseId)),
    );
    // Only retain contexts that can still receive a late background result. A
    // completed collab result already has its normal persistence row and needs
    // no snapshot; this also keeps the state bounded by in-flight tool ids.
    if (pendingToolUseIds.size === 0) return;
    const collabResultIds = new Map(
      [...resultIds].filter(([toolUseId]) => collabToolUseIds.has(toolUseId)),
    );
    const collabPersistIds = new Set(collabResultIds.values());
    const snapshot: BackgroundTurnPersistState = {
      createdAt: Date.now(),
      agentMeta: lastAgentMetaBySession.get(sessionId) ?? null,
      knownToolUseIds: new Set(collabToolUseIds),
      pendingToolUseIds,
      toolUseCreatedAt: new Map(
        [...(toolUseCreatedAtBySession.get(sessionId) ?? [])].filter(([toolUseId]) =>
          collabToolUseIds.has(toolUseId),
        ),
      ),
      toolUseInfo: new Map(
        [...(toolUseInfo ?? [])].filter(([toolUseId]) => collabToolUseIds.has(toolUseId)),
      ),
      toolResultIdByToolUseId: collabResultIds,
      pendingFullTextByToolUseId: new Map(
        [...(pendingFullTextByToolUseId.get(sessionId) ?? [])].filter(([toolUseId]) =>
          collabToolUseIds.has(toolUseId),
        ),
      ),
      toolResultContentByClientId: new Map(
        [...(toolResultContentByClientId.get(sessionId) ?? [])].filter(([persistId]) =>
          collabPersistIds.has(persistId),
        ),
      ),
    };
    pushBackgroundTurnPersistState(sessionId, snapshot);
  }

  function backgroundStateForToolUse(
    sessionId: string,
    toolUseIds: string[],
  ): BackgroundTurnPersistState | null {
    pruneBackgroundTurnPersistStates(sessionId);
    const snapshots = backgroundTurnPersistStatesBySession.get(sessionId);
    if (!snapshots || snapshots.length === 0) return null;
    for (let i = snapshots.length - 1; i >= 0; i -= 1) {
      const state = snapshots[i];
      if (
        toolUseIds.some(
          (id) =>
            state.knownToolUseIds.has(id) ||
            state.toolResultIdByToolUseId.has(id) ||
            state.pendingFullTextByToolUseId.has(id),
        )
      ) {
        return state;
      }
    }
    return null;
  }

  function backgroundResultPredatesSessionClear(
    sessionId: string,
    state: BackgroundTurnPersistState,
    toolUseIds: string[],
  ): boolean {
    const clearBoundary = clearBoundaryBySession.get(sessionId);
    if (clearBoundary === undefined) return false;
    return toolUseIds.some((toolUseId) => {
      const toolUseCreatedAt = state.toolUseCreatedAt.get(toolUseId);
      return toolUseCreatedAt !== undefined && toolUseCreatedAt <= clearBoundary;
    });
  }

  function releaseBackgroundStateForToolUses(
    sessionId: string,
    state: BackgroundTurnPersistState,
    toolUseIds: string[],
  ): void {
    for (const toolUseId of toolUseIds) state.pendingToolUseIds.delete(toolUseId);
    if (state.pendingToolUseIds.size !== 0 || state.pendingFullTextByToolUseId.size !== 0) return;
    const snapshots = backgroundTurnPersistStatesBySession.get(sessionId);
    if (!snapshots) return;
    const index = snapshots.indexOf(state);
    if (index >= 0) snapshots.splice(index, 1);
    if (snapshots.length === 0) backgroundTurnPersistStatesBySession.delete(sessionId);
  }

  function rememberToolUseId(sessionId: string, toolUseId: string, createdAt: number): void {
    let set = knownToolUseIdsBySession.get(sessionId);
    if (!set) {
      set = new Set();
      knownToolUseIdsBySession.set(sessionId, set);
    }
    set.add(toolUseId);
    let createdAtMap = toolUseCreatedAtBySession.get(sessionId);
    if (!createdAtMap) {
      createdAtMap = new Map();
      toolUseCreatedAtBySession.set(sessionId, createdAtMap);
    }
    createdAtMap.set(toolUseId, createdAt);
  }

  function clampAfterToolUse(
    sessionId: string,
    toolUseId: string,
    createdAt: number,
    createdAtMap = toolUseCreatedAtBySession.get(sessionId),
  ): number {
    const toolUseCreatedAt = createdAtMap?.get(toolUseId);
    if (toolUseCreatedAt === undefined || createdAt > toolUseCreatedAt) return createdAt;
    return toolUseCreatedAt + 1;
  }

  function clampAfterLatestToolUse(
    sessionId: string,
    toolUseIds: string[],
    createdAt: number,
    createdAtMap = toolUseCreatedAtBySession.get(sessionId),
  ): number {
    if (!createdAtMap) return createdAt;
    let latestToolUseCreatedAt: number | undefined;
    for (const toolUseId of toolUseIds) {
      const toolUseCreatedAt = createdAtMap.get(toolUseId);
      if (toolUseCreatedAt === undefined) continue;
      if (latestToolUseCreatedAt === undefined || toolUseCreatedAt > latestToolUseCreatedAt) {
        latestToolUseCreatedAt = toolUseCreatedAt;
      }
    }
    if (latestToolUseCreatedAt === undefined || createdAt > latestToolUseCreatedAt)
      return createdAt;
    return latestToolUseCreatedAt + 1;
  }

  function isUpdatableToolUse(toolName: string): boolean {
    return toolName === 'update_plan' || toolName === 'web_search' || toolName === 'sleep';
  }

  /**
   * 计划行进按 turnId 的表:它要活过 continuation boundary 的 map 清空,直到产品
   * turn 真正结束才用得上(review P1-1)。**每次 update_plan 都要调**——同一 turn 的
   * 重复更新走 onToolUseEvent 的复用分支,只在首次记录会让终态写入拿首版快照覆盖
   * 已更新的计划(review P1)。
   */
  function rememberCodexPlanRow(
    sessionId: string,
    toolName: string,
    toolUseId: string,
    persistId: string,
    input: unknown,
  ): void {
    if (toolName !== 'update_plan' || !toolUseId) return;
    getOrCreateSessionMap(codexPlanRowByTurnToolUseId, sessionId).set(toolUseId, {
      persistId,
      input,
    });
  }

  function rememberUpdatableToolUsePersistId(
    sessionId: string,
    toolUseId: string,
    persistId: string,
  ): void {
    let idMap = updatableToolUsePersistIdBySession.get(sessionId);
    if (!idMap) {
      idMap = new Map();
      updatableToolUsePersistIdBySession.set(sessionId, idMap);
    }
    idMap.set(toolUseId, persistId);
  }

  /**
   * 处理 tool_use 事件:生成 persistId(cuid)、落库 tool_use 消息,返回 persistId 供
   * onEvent 盖进广播 payload(renderer 在途 tool_use 气泡用同一 id → onCreated dedup)。
   * agentMeta:tool_use 与前面 assistant 同属一条 SDK message,事件自带 meta 即正确;
   * 兜底用会话最近一次非空 meta(与 renderer 老逻辑 incomingMeta ?? lastAgentMeta 对齐)。
   */
  function onToolUseEvent(
    sessionId: string,
    data: {
      toolUseId?: unknown;
      toolName?: unknown;
      input?: unknown;
      mcpToolName?: unknown;
      acpInputPatch?: unknown;
      acpKind?: unknown;
      acpLocations?: unknown;
      runtimeActivity?: unknown;
    },
    agentMeta: AgentMeta | null,
    scope: 'turn' | 'background' = 'turn',
    backgroundTurnStartedAt?: number,
    turnAttemptToken?: number,
    acpTool = false,
  ): string | undefined {
    const createdAt = Date.now();
    const toolUseId = typeof data.toolUseId === 'string' ? data.toolUseId : '';
    const toolName = typeof data.toolName === 'string' ? data.toolName : '';
    const isSnapshot = data.runtimeActivity === 'snapshot';
    const mcpToolName = acpTool && typeof data.mcpToolName === 'string' ? data.mcpToolName : undefined;
    const persistedInput = redactToolInputForUntrustedBoundary(toolName, data.input);
    const content = {
      toolUseId, toolName, input: persistedInput,
      ...(mcpToolName ? { mcpToolName } : {}),
      ...(acpTool && typeof data.acpKind === 'string' ? { acpKind: data.acpKind } : {}),
      ...(acpTool && Array.isArray(data.acpLocations) ? { acpLocations: data.acpLocations } : {}),
    };

    if (acpTool && data.acpInputPatch === true) {
      const persistId = updatableToolUsePersistIdBySession.get(sessionId)?.get(toolUseId);
      if (!persistId || (scope === 'background' && backgroundTurnPredatesSessionClear(sessionId, backgroundTurnStartedAt))) {
        return undefined;
      }
      const tools = toolUseInfoBySession.get(sessionId);
      if (tools?.has(toolUseId)) {
        tools.set(toolUseId, {
          toolName,
          ...(mcpToolName ? { mcpToolName } : {}),
          input: retainToolUseInputForTurn(toolName, persistedInput, mcpToolName),
        });
      }
      enqueueWrite(`tool_use_update:${sessionId}:${persistId}`, async (ownerScope) => {
        const updated = await updateDbMessageContent(sessionId, persistId, content);
        if (updated) broadcastMessageRow(sessionId, updated, ownerScope);
      });
      return persistId;
    }

    if (scope === 'turn') {
      // 规范化会话计划快照:任意引擎(codex update_plan / pi+claude TodoWrite)
      // 的主线程计划写都落同一份 codexPlanJson,最新写入胜出,引擎切换不需要
      // 读侧门控;子代理行由 parseSessionPlanUpdate 按 parentUuid 一次性拒绝。
      const planUpdate = parseSessionPlanUpdate(data, agentMeta);
      const currentTurnAttemptToken = _turnAttemptTokenBySession.get(sessionId);
      const turnStartedAt =
        currentTurnAttemptToken !== undefined && currentTurnAttemptToken !== turnAttemptToken
          ? undefined
          : _turnStartedAtBySession.get(sessionId);
      if (planUpdate && !backgroundTurnPredatesSessionClear(sessionId, turnStartedAt)) {
        const clearBoundaryAtEnqueue = clearBoundaryBySession.get(sessionId);
        enqueueWrite(`codex_plan_state_update:${sessionId}:${planUpdate.turnId}`, () => {
          if (
            clearBoundaryBySession.get(sessionId) !== clearBoundaryAtEnqueue ||
            backgroundTurnPredatesSessionClear(sessionId, turnStartedAt)
          ) {
            return Promise.resolve();
          }
          return writeCodexPlanUpdate(sessionId, planUpdate);
        });
      }
    }

    if (scope === 'background') {
      if (backgroundTurnPredatesSessionClear(sessionId, backgroundTurnStartedAt)) {
        return undefined;
      }
      // A late completed-only collab item has no live-turn tool_use to snapshot.
      // Give its background result an isolated context instead of touching the
      // next turn's maps, metadata, or adjacent-message dedup state.
      if (toolUseId && !isSnapshot) {
        const state: BackgroundTurnPersistState = {
          createdAt,
          agentMeta,
          knownToolUseIds: new Set([toolUseId]),
          pendingToolUseIds: new Set([toolUseId]),
          toolUseCreatedAt: new Map([[toolUseId, createdAt]]),
          toolUseInfo: new Map([
            [
              toolUseId,
              {
                toolName,
                ...(mcpToolName ? { mcpToolName } : {}),
                input: retainToolUseInputForTurn(toolName, persistedInput, mcpToolName),
              },
            ],
          ]),
          toolResultIdByToolUseId: new Map(),
          pendingFullTextByToolUseId: new Map(),
          toolResultContentByClientId: new Map(),
        };
        pushBackgroundTurnPersistState(sessionId, state);
      }
      const persistId = createId();
      const persistedMeta = agentTaskMetaForToolUse(sessionId, toolUseId, toolName, agentMeta);
      rememberAgentTaskToolUse(sessionId, toolUseId, toolName, persistId);
      if (acpTool && toolUseId) rememberUpdatableToolUsePersistId(sessionId, toolUseId, persistId);
      enqueueVisibleDbMessage(`tool_use:${sessionId}:${persistId}`, sessionId, {
        clientId: persistId,
        role: 'tool_use',
        content,
        toolUseId: toolUseId || undefined,
        agentMeta: persistedMeta,
        createdAt,
      });
      return persistId;
    }

    if (toolUseId) {
      rememberToolUseId(sessionId, toolUseId, createdAt);
      rememberToolUseInfo(sessionId, toolUseId, toolName, persistedInput, isSnapshot, mcpToolName);
    }
    const existingPersistId =
      !acpTool && isUpdatableToolUse(toolName) && toolUseId
        ? updatableToolUsePersistIdBySession.get(sessionId)?.get(toolUseId)
        : undefined;
    if (existingPersistId) {
      const content = { toolUseId, toolName, input: persistedInput };
      enqueueWrite(`tool_use_update:${sessionId}:${existingPersistId}`, () =>
        updateDbMessageContent(sessionId, existingPersistId, content),
      );
      // 同一 turn 的第二次 update_plan 走这条复用分支,按-turn 缓存必须跟着刷新:
      // 终态写入优先读它,停在首版快照会把已更新的计划整行盖回第一版(review P1)。
      rememberCodexPlanRow(sessionId, toolName, toolUseId, existingPersistId, persistedInput);
      notePersistedMessage(sessionId, 'tool_use', existingPersistId);
      return existingPersistId;
    }
    const persistId = createId();
    const meta = agentTaskMetaForToolUse(
      sessionId,
      toolUseId,
      toolName,
      agentMeta ?? lastAgentMetaBySession.get(sessionId) ?? null,
    );
    rememberAgentTaskToolUse(sessionId, toolUseId, toolName, persistId);
    noteAssistantTranscriptUuid(sessionId, meta);
    enqueueVisibleDbMessage(`tool_use:${sessionId}:${persistId}`, sessionId, {
      clientId: persistId,
      role: 'tool_use',
      content,
      toolUseId: toolUseId || undefined,
      agentMeta: meta,
      createdAt,
    });
    if ((acpTool || isUpdatableToolUse(toolName)) && toolUseId) {
      rememberUpdatableToolUsePersistId(sessionId, toolUseId, persistId);
    }
    rememberCodexPlanRow(sessionId, toolName, toolUseId, persistId, persistedInput);
    notePersistedMessage(sessionId, 'tool_use', persistId);
    return persistId;
  }

  /**
   * Persist the same terminal Codex plan convergence that the renderer applies
   * immediately on `done`. Without this DB update, switching tasks or reloading
   * the renderer resurrects the last in-progress snapshot and leaves the pinned
   * plan visible forever even though the turn completed successfully.
   *
   * The turn id is the ownership boundary: only `plan:<raw.id>` may be updated.
   * Failed, interrupted, or unrelated turns never infer completion. A matching
   * failed turn still stamps `turnCompleted: false` on its plan row because the
   * turn may have ended before any assistant row existed to carry that seal.
   */
  function persistCodexPlanOnDone(
    sessionId: string,
    data:
      | { cancelled?: unknown; plan?: unknown; raw?: { id?: unknown; status?: unknown } }
      | null
      | undefined,
  ): boolean {
    const planTerminal = parseCodexPlanTerminal(data);
    if (planTerminal) {
      enqueueWrite(`codex_plan_state_terminal:${sessionId}:${planTerminal.turnId}`, () =>
        writeCodexPlanTerminal(sessionId, planTerminal),
      );
    }
    const turnId = typeof data?.raw?.id === 'string' ? data.raw.id : null;
    if (!turnId) return false;

    const toolUseId = `plan:${turnId}`;
    // 归属键是 turnId,与 SDK 分段无关:优先读活过 continuation boundary 的
    // 按-turn 表,per-segment 表仅作兼容兜底(review P1-1)。
    const planRowMap = codexPlanRowByTurnToolUseId.get(sessionId);
    const planRow = planRowMap?.get(toolUseId);
    const infoMap = toolUseInfoBySession.get(sessionId);
    const info = infoMap?.get(toolUseId);
    const persistId =
      planRow?.persistId ?? updatableToolUsePersistIdBySession.get(sessionId)?.get(toolUseId);
    const rawInput = planRow?.input ?? (info?.toolName === 'update_plan' ? info.input : undefined);
    if (!persistId) return false;

    const input =
      rawInput && typeof rawInput === 'object' && !Array.isArray(rawInput)
        ? (rawInput as Record<string, unknown>)
        : null;
    if (!input || !Array.isArray(input.plan)) return false;

    const isSuccessfulTerminal = isSuccessfulCodexDoneEventData(data);
    // Only an explicit snapshot from Codex may change step statuses. A successful
    // turn that left items open is recorded as-is and closed by the seal below —
    // ticking them here would make the stored plan claim work the agent never
    // reported doing.
    const nextPlan = Array.isArray(data?.plan) ? data.plan : input.plan;
    // Even when Codex already emitted the exact completed/empty plan, stamp the
    // durable row at done. Renderer must distinguish this authoritative write
    // from an older ordinary DB echo that merely happens to look completed.
    const terminalPlanAtMs = Date.now();
    const nextInput = { ...input, plan: nextPlan };
    if (info) infoMap?.set(toolUseId, { ...info, input: nextInput });
    // 终态已定,这份计划行不再需要跨段引用;同时保留最新 input 供同 turn 的
    // 重复 done(罕见)幂等复用。
    planRowMap?.set(toolUseId, { persistId, input: nextInput });
    enqueueWrite(`codex_plan_done:${sessionId}:${persistId}`, async (ownerScope) => {
      const updated = await updateDbMessageContent(sessionId, persistId, {
        toolUseId,
        toolName: 'update_plan',
        input: nextInput,
        ...(isSuccessfulTerminal
          ? { terminalPlanSnapshot: true, terminalPlanAtMs }
          : { turnCompleted: false }),
      });
      // Reuse the existing upsert-style row broadcast so a renderer that mounts
      // between `done` and this queued write, plus remote mirrors, receives the
      // durable terminal snapshot instead of keeping its stale local copy.
      if (updated) broadcastMessageRow(sessionId, updated, ownerScope);
    });
    return true;
  }

  /**
   * Codex can end a turn with a terminal `error` that never gets a `done` (the
   * agent explicitly suppresses a late `turnCompleted` after a terminal error).
   * That path used to leave the turn's plan row with neither a seal nor a
   * `turnCompleted:false` stamp, so plan-liveness consumers (the pinned capsule)
   * had no durable evidence the task is still alive and could retire an all-done
   * plan as if it were legacy history. Stamp the failure marker here — the
   * per-turn maps only ever hold rows belonging to the current turn, so the scope
   * is exact. Never seals, never touches step statuses.
   */
  function persistCodexPlanOnTerminalError(sessionId: string, turnId?: string | null): boolean {
    // 按-turn 表跨 continuation 存活,是这里的首选来源(同 persistCodexPlanOnDone)。
    const planRowMap = codexPlanRowByTurnToolUseId.get(sessionId);
    if (!planRowMap || planRowMap.size === 0) return false;
    // turn 归属边界:调用方给出 turnId 时只盖该 turn 的计划行,不误伤同会话里
    // 其它 turn 的行(review P2)。拿不到 turnId(Codex 的 terminal error 常不带)
    // 时退回全表——本会话的未收口计划行本就只应有当前 turn 的那一份。
    const expectedToolUseId = typeof turnId === 'string' && turnId ? `plan:${turnId}` : null;
    let stamped = false;
    for (const [toolUseId, planRow] of planRowMap) {
      if (expectedToolUseId && toolUseId !== expectedToolUseId) continue;
      const persistId = planRow.persistId;
      if (!persistId) continue;
      const input =
        planRow.input && typeof planRow.input === 'object' && !Array.isArray(planRow.input)
          ? (planRow.input as Record<string, unknown>)
          : null;
      if (!input || !Array.isArray(input.plan)) continue;
      const ownedTurnId = toolUseId.startsWith('plan:') ? toolUseId.slice('plan:'.length) : '';
      if (ownedTurnId) {
        enqueueWrite(`codex_plan_state_error:${sessionId}:${ownedTurnId}`, () =>
          markCodexPlanInterrupted(sessionId, ownedTurnId),
        );
      }
      enqueueWrite(`codex_plan_terminal_error:${sessionId}:${persistId}`, async (ownerScope) => {
        const updated = await updateDbMessageContent(sessionId, persistId, {
          toolUseId,
          toolName: 'update_plan',
          input,
          turnCompleted: false,
        });
        if (updated) broadcastMessageRow(sessionId, updated, ownerScope);
      });
      stamped = true;
    }
    return stamped;
  }

  /**
   * Pi 快照的轮终收敛:Pi 的 done 事件不带计划载荷(Codex 的带),按现有快照内容
   * 收敛——全部完成才 seal(与 Codex done→sealed 同义),仍有未完成步骤保持
   * active,交由下轮对账继续提醒;terminal error 一律 interrupted(失败轮的全
   * 完成收口提醒不丢)。幂等:状态一致或快照为空时 no-op。(code review P2 Acy6K)
   */
  async function persistSessionPlanTerminal(
    sessionId: string,
    terminal: 'interrupted' | 'sealed',
  ): Promise<boolean> {
    const snapshot = await readCodexPlanState(sessionId);
    if (!snapshot || snapshot.plan.length === 0) return false;
    // 已消费的收口是历史事实:后续无关请求的成功/失败都不属于它,不得改写
    // (否则旧计划会被新失败改写回 interrupted 而重新提醒,CoU)。
    if (snapshot.consumed) return false;
    if (snapshot.state === terminal) return false;
    if (terminal === 'sealed') {
      // 失败印记优先:同轮内 terminal error 已把快照记成 interrupted 时(典型:
      // Claude 纯工具轮 + 无 is_error 的合成 done),后续再干净样子的 done 也不得
      // 改写成 sealed——全部完成的计划要保留失败后的确认提醒(Greptile P1)。
      if (snapshot.state === 'interrupted') return false;
      if (!snapshot.plan.every((entry) => entry.status === 'completed')) {
        return false;
      }
    }
    await writeCodexPlanUpdate(
      sessionId,
      { turnId: snapshot.turnId, plan: snapshot.plan },
      terminal,
    );
    return true;
  }

  function persistSessionPlanOnDone(sessionId: string, data: unknown): void {
    // Pi 的 done 覆盖全部轮终形态(translator: status ∈ completed/failed/cancelled):
    // 只有确实成功才允许 seal;失败/用户取消一律收敛为 interrupted,保住全完成
    // 计划的收口提醒(不能把刚写入的 interrupted 改写成「已完成并收口」)。
    // status 缺失按失败兜底(宁可多提醒)。(Greptile P1: 失败计划被当作完成)
    const doneStatus = (data as { status?: string } | null)?.status;
    enqueueWrite(`session_plan_terminal:${sessionId}:done`, () =>
      persistSessionPlanTerminal(sessionId, doneStatus === 'completed' ? 'sealed' : 'interrupted'),
    );
  }

  /**
   * Claude 的 done 无 status 字段:成败判定在 sessionEventTerminal 完成
   * (isSuccessfulClaudeDoneEventData + error/paired 检查),这里只接收结论。
   */
  function persistSessionPlanOnTurnEnd(sessionId: string, success: boolean): void {
    enqueueWrite(`session_plan_terminal:${sessionId}:done`, () =>
      persistSessionPlanTerminal(sessionId, success ? 'sealed' : 'interrupted'),
    );
  }

  function persistSessionPlanOnTerminalError(sessionId: string): void {
    enqueueWrite(`session_plan_terminal:${sessionId}:error`, () =>
      persistSessionPlanTerminal(sessionId, 'interrupted'),
    );
  }

  /**
   * Main 侧合成 tool 事件也必须遵守 renderer 的展示契约:
   * tool_result / tool_result_full 只有带 persistId + resolvedContent 才会渲染。
   *
   * 普通 agent 事件在 maker-ipc/register.ts 的 session.onEvent 热路径里逐类调用
   * onToolUseEvent / onToolResultFullEvent / onToolResultEvent 后再 broadcast；但 Codex
   * imageGeneration、Mivo button action 等本地合成事件不一定经过那段分支。这个 helper
   * 把同一套持久化 / 内容归并逻辑暴露给合成事件,避免直接 broadcast 后 renderer no-op。
   */
  function prepareSyntheticToolEventForBroadcast(
    sessionId: string,
    event: { type: 'tool_use' | 'tool_result' | 'tool_result_full'; data: unknown },
    agentMeta: AgentMeta | null,
  ): { persistId?: string; resolvedContent?: string } {
    if (agentMeta) noteAgentMeta(sessionId, agentMeta);

    if (event.type === 'tool_use') {
      flushAssistantBlock(sessionId, agentMeta);
      return {
        persistId: onToolUseEvent(
          sessionId,
          event.data as { toolUseId?: unknown; toolName?: unknown; input?: unknown },
          agentMeta,
        ),
      };
    }

    if (event.type === 'tool_result_full') {
      const r = onToolResultFullEvent(
        sessionId,
        event.data as { toolUseId?: unknown; fullText?: unknown; isError?: unknown },
        agentMeta,
      );
      return { persistId: r?.persistId, resolvedContent: r?.content };
    }

    const r = onToolResultEvent(
      sessionId,
      event.data as { summary?: unknown; toolUseIds?: unknown },
      agentMeta,
    );
    return { persistId: r?.persistId, resolvedContent: r?.content };
  }

  /**
   * 处理 thinking 事件,在 final / redacted 阶段落库(write-once)。clientId 用 SDK 稳定
   * 的 blockId(本就跨窗幂等,renderer 也用 data.blockId 当气泡 id,main/renderer 同源,
   * 无需 persistId 回传)。start / delta 阶段不落库(纯 UI 流式)。
   */
  function onThinkingEvent(
    sessionId: string,
    data: {
      stage?: unknown;
      blockId?: unknown;
      text?: unknown;
      durationMs?: unknown;
      startedAt?: unknown;
    },
    agentMeta: AgentMeta | null,
  ): void {
    const blockId = typeof data.blockId === 'string' ? data.blockId : '';
    if (!blockId) return;
    const receivedAt = Date.now();
    const meta = agentMeta ?? lastAgentMetaBySession.get(sessionId) ?? null;
    noteAssistantTranscriptUuid(sessionId, meta);

    getSessionThinkingSnapshots(sessionId);
    const blocks = historyThinkingBlocks.get(sessionId) ?? new Map<string, Message>();
    const previous = blocks.get(blockId);
    if (data.stage === 'start' || data.stage === 'delta' || data.stage === 'final') {
      const previousText = (previous?.content as { text?: string } | undefined)?.text ?? '';
      const text = typeof data.text === 'string' ? data.text : '';
      blocks.set(blockId, {
        id: `history-live:${blockId}`,
        clientId: blockId,
        sessionId,
        role: 'thinking',
        toolUseId: null,
        agentMeta: meta,
        createdAt:
          previous?.createdAt ??
          new Date(typeof data.startedAt === 'number' ? data.startedAt : receivedAt).toISOString(),
        content: {
          kind: 'thinking',
          text: data.stage === 'delta' ? previousText + text : text,
          durationMs: typeof data.durationMs === 'number' ? data.durationMs : 0,
        },
      });
      historyThinkingBlocks.set(sessionId, blocks);
      historyThinkingOwners.set(sessionId, captureOwnerScope());
    }
    const finalSnapshot = blocks.get(blockId);
    const releaseSnapshot = () => {
      if (blocks.get(blockId) !== finalSnapshot) return;
      blocks.delete(blockId);
      const finals = historyThinkingFinalBlocks.get(sessionId);
      if (
        finals !== undefined &&
        finalSnapshot !== undefined &&
        finals.get(blockId) === finalSnapshot
      ) {
        finals.delete(blockId);
        if (finals.size === 0) historyThinkingFinalBlocks.delete(sessionId);
      }
      if (blocks.size === 0 && historyThinkingBlocks.get(sessionId) === blocks) {
        historyThinkingBlocks.delete(sessionId);
        historyThinkingOwners.delete(sessionId);
      }
    };

    if (data.stage === 'final') {
      const finals = historyThinkingFinalBlocks.get(sessionId) ?? new Map<string, Message>();
      // The entry was just set above for this same blockId, so it is defined at runtime;
      // the guard only satisfies the checker.
      const marked = blocks.get(blockId);
      if (marked) {
        finals.set(blockId, marked);
        historyThinkingFinalBlocks.set(sessionId, finals);
      }
      const finishedAt = receivedAt;
      const text = typeof data.text === 'string' ? data.text : '';
      const durationMs = typeof data.durationMs === 'number' ? data.durationMs : 0;
      enqueueVisibleDbMessage(
        `thinking:${sessionId}:${blockId}`,
        sessionId,
        {
          clientId: blockId,
          role: 'thinking',
          content: { kind: 'thinking', text, durationMs, isRedacted: false, finishedAt },
          agentMeta: meta,
          // 行在此刻才写入,但排序锚点用块的真实起点:按落库时刻排的话,一个跨过最终
          // 回复的思考块会落到回复之后,渲染层就为它多折出一段「已工作」。
          createdAt: finishedAt - Math.max(0, durationMs),
        },
        releaseSnapshot,
      );
      notePersistedMessage(sessionId, 'thinking', blockId);
    } else if (data.stage === 'redacted') {
      releaseSnapshot();
      const finishedAt = receivedAt;
      enqueueVisibleDbMessage(`thinking_redacted:${sessionId}:${blockId}`, sessionId, {
        clientId: blockId,
        role: 'thinking',
        content: { kind: 'thinking', text: '', durationMs: 0, isRedacted: true, finishedAt },
        agentMeta: meta,
        createdAt: finishedAt,
      });
      notePersistedMessage(sessionId, 'thinking', blockId);
    }
  }

  // ── tool_result 内容重排状态机(Option C:全在 main 一份,renderer 纯展示)──────
  // 三个 per-session Map,语义对齐被收口前的 renderer reducer:
  //   toolResultIdByToolUseId: toolUseId → 这条 tool_result 消息的 persistId(clientId)
  //   pendingFullTextByToolUseId: toolUseId → 早到的全文 buffer(对应 tool_result/tool_use 还没到)
  //   toolResultContentByClientId: persistId → 当前已解析内容(判断是否需要 update / 是否变化)
  const toolResultIdByToolUseId = new Map<string, Map<string, string>>();
  const pendingFullTextByToolUseId = new Map<
    string,
    Map<string, { text: string; createdAt: number }>
  >();
  const MAX_TOOL_RESULT_CONTENT_ENTRIES_PER_SESSION = 64;
  const MAX_TOOL_RESULT_CONTENT_ENTRY_CHARS = 64 * 1024;
  const toolResultContentByClientId = new Map<string, Map<string, string>>();
  const toolResultMetaByContentMap = new WeakMap<
    Map<string, string>,
    Map<string, { fullLength: number; fullHash: string; capped: string }>
  >();

  function hashToolResultText(text: string): string {
    return createHash('sha256').update(text).digest('hex');
  }

  function getToolResultMetaMap(
    contentMap: Map<string, string>,
  ): Map<string, { fullLength: number; fullHash: string; capped: string }> {
    let meta = toolResultMetaByContentMap.get(contentMap);
    if (!meta) {
      meta = new Map();
      toolResultMetaByContentMap.set(contentMap, meta);
    }
    return meta;
  }

  /**
   * Store bounded tool_result content for in-turn growth / dedup checks without holding
   * unbounded multi-MB tool outputs in main-process RAM for hours-long turns.
   */
  function storeToolResultContent(
    contentMap: Map<string, string>,
    persistId: string,
    fullText: string,
    capped: string,
  ): void {
    const retained =
      fullText.length <= MAX_TOOL_RESULT_CONTENT_ENTRY_CHARS ? fullText : capped;
    // Refresh insertion order for LRU eviction.
    contentMap.delete(persistId);
    contentMap.set(persistId, retained);
    const metaMap = getToolResultMetaMap(contentMap);
    metaMap.delete(persistId);
    metaMap.set(persistId, {
      fullLength: fullText.length,
      fullHash: fullText.length > MAX_TOOL_RESULT_CONTENT_ENTRY_CHARS ? hashToolResultText(fullText) : '',
      capped,
    });
    while (contentMap.size > MAX_TOOL_RESULT_CONTENT_ENTRIES_PER_SESSION) {
      const oldestKey = contentMap.keys().next().value;
      if (oldestKey === undefined) break;
      contentMap.delete(oldestKey);
      metaMap.delete(oldestKey);
      processMediaByContentMap.get(contentMap)?.delete(oldestKey);
    }
  }
  // Tied to the exact turn's content map; pending imports keep their old map alive
  // without polluting the next turn or retaining completed sessions globally.
  const processMediaByContentMap = new WeakMap<
    Map<string, string>,
    Map<string, ProcessMediaRef[]>
  >();
  function contentWithProcessMedia(map: Map<string, string>, id: string, text: string): string {
    const media = processMediaByContentMap.get(map)?.get(id);
    return media?.length ? withToolProcessMedia(text, media) : text;
  }

  function getOrCreateSessionMap<V>(
    outer: Map<string, Map<string, V>>,
    sessionId: string,
  ): Map<string, V> {
    let m = outer.get(sessionId);
    if (!m) {
      m = new Map<string, V>();
      outer.set(sessionId, m);
    }
    return m;
  }

  function toolResultMeta(sessionId: string, agentMeta: AgentMeta | null): AgentMeta | null {
    return agentMeta ?? lastAgentMetaBySession.get(sessionId) ?? null;
  }

  /**
   * tool_result 的落库正文:超限截到 8KB(toolResultPersistCap)。渲染端在途气泡
   * 与本函数的返回值(resolvedContent)继续用全文,只有 DB 行有界——重开任务时
   * 才会看到截断标记。
   *
   * 截断前必须对**原文**扫媒体 URL 挂账:createMessage / updateMessageContent 的
   * 挂账钩子只能看到截断后的内容,被截掉的尾部若含首次出现的 cindy-media blob URL,
   * 不在这里补挂就会被 recycler 判零引用回收(聊天历史永久缺图)。幂等(hasRef
   * 跳过),失败仅 warn,不阻断落库。
   */
  function persistableToolResultContent(sessionId: string, fullText: string): string {
    const capped = capToolResultTextForPersist(fullText);
    if (capped !== fullText) {
      void commitMessageMediaRefs({ sessionId, role: 'tool_result', content: fullText }).catch(
        (err) => {
          log.warn('tool_result media ref commit failed (pre-truncation)', {
            sessionId,
            error: err instanceof Error ? err.message : String(err),
          });
        },
      );
    }
    return capped;
  }

  /**
   * 处理 tool_result 事件(摘要 + toolUseIds[]),解析出这条 tool_result 的
   * { persistId, content } 供 onEvent 盖进 payload 让 renderer 即时显示,并落库(create
   * 或 content 增长时 update)。返回 null 仅当无任何 toolUseId 可定位(理论不出现)。
   *
   * 内容解析对齐老 renderer:摘要为底,若 buffer 里有更长的全文则用全文并消费 buffer;
   * 多 toolUseId 命中已有消息则归并到同一条(content 增长才 update)。
   */
  function onToolResultEvent(
    sessionId: string,
    data: { summary?: unknown; toolUseIds?: unknown },
    agentMeta: AgentMeta | null,
    scope: 'turn' | 'background' = 'turn',
  ): { persistId: string; content: string } | null {
    const summary = typeof data.summary === 'string' ? data.summary : '';
    const ids = Array.isArray(data.toolUseIds)
      ? data.toolUseIds.filter((x): x is string => typeof x === 'string' && x.length > 0)
      : [];
    if (scope === 'background' && ids.length === 0) return null;

    const backgroundState =
      scope === 'background' ? backgroundStateForToolUse(sessionId, ids) : null;
    if (scope === 'background' && !backgroundState) return null;
    if (backgroundState && backgroundResultPredatesSessionClear(sessionId, backgroundState, ids)) {
      releaseBackgroundStateForToolUses(sessionId, backgroundState, ids);
      return null;
    }
    const idMap =
      backgroundState?.toolResultIdByToolUseId ??
      getOrCreateSessionMap(toolResultIdByToolUseId, sessionId);
    const pending =
      backgroundState?.pendingFullTextByToolUseId ??
      getOrCreateSessionMap(pendingFullTextByToolUseId, sessionId);
    const contentMap =
      backgroundState?.toolResultContentByClientId ??
      getOrCreateSessionMap(toolResultContentByClientId, sessionId);
    const createdAtMap =
      backgroundState?.toolUseCreatedAt ?? toolUseCreatedAtBySession.get(sessionId);
    let createdAt = Date.now();
    let usedBufferedContent = false;

    // 摘要 vs buffer 全文:取更长者;消费 buffer。
    let content = summary;
    for (const id of ids) {
      const buffered = pending.get(id);
      if (buffered && buffered.text.length > content.length) {
        content = buffered.text;
        createdAt = clampAfterToolUse(sessionId, id, buffered.createdAt, createdAtMap);
        usedBufferedContent = true;
      }
      pending.delete(id);
    }
    if (usedBufferedContent) {
      createdAt = clampAfterLatestToolUse(sessionId, ids, createdAt, createdAtMap);
    }
    const primaryToolUseId = ids[0];

    // 已有映射(多 toolUseId 归并到同一条)?
    let existing: string | undefined;
    for (const id of ids) {
      const c = idMap.get(id);
      if (c) {
        existing = c;
        break;
      }
    }

    if (existing) {
      for (const id of ids) idMap.set(id, existing);
      releaseToolUseInputOnResult(sessionId, ids);
      const prev = contentMap.get(existing);
      const prevMeta = toolResultMetaByContentMap.get(contentMap)?.get(existing);
      const prevLength = prevMeta?.fullLength ?? prev?.length;
      // 内容没增长 → 不写库;renderer 已显示该条。若上次接受的是 >64KB 原文(contentMap
      // 仅保留 8KB 截断版)或已被 LRU 淘汰，返回 null(与 onToolResultFullEvent 幂等无变更
      // 同契约)，防止 renderer 的 upsertToolResultMessage 用截断缓存或短摘要覆盖完整展示。
      if (prevLength === undefined || content.length <= prevLength) {
        if (backgroundState) releaseBackgroundStateForToolUses(sessionId, backgroundState, ids);
        if (
          prev === undefined ||
          (prevMeta !== undefined && prevMeta.fullLength > MAX_TOOL_RESULT_CONTENT_ENTRY_CHARS)
        ) {
          return null;
        }
        return {
          persistId: existing,
          content: contentWithProcessMedia(contentMap, existing, prev),
        };
      }
      // contentMap 存有界内容 + fullLength/capped 元信息;DB 只落有界内容。
      // 截断后内容没变(全文都在 8KB 之外增长)就跳过 UPDATE——省掉重复写同一
      // 前缀,也省掉 messages 表 UPDATE 附带的 FTS 触发器开销。
      const cappedPrev = prevMeta?.capped ?? capToolResultTextForPersist(prev!);
      const capped = persistableToolResultContent(sessionId, content);
      storeToolResultContent(contentMap, existing, content, capped);
      if (capped !== cappedPrev) {
        enqueueWrite(`tool_result_update:${sessionId}:${existing}`, () =>
          updateDbMessageContent(
            sessionId,
            existing!,
            contentWithProcessMedia(contentMap, existing!, capped),
          ),
        );
      }
      if (scope !== 'background') notePersistedMessage(sessionId, 'tool_result', existing);
      if (backgroundState) releaseBackgroundStateForToolUses(sessionId, backgroundState, ids);
      return {
        persistId: existing,
        content: contentWithProcessMedia(contentMap, existing, content),
      };
    }

    const persistId = createId();
    for (const id of ids) idMap.set(id, persistId);
    if (usedBufferedContent) releaseToolUseInputOnResult(sessionId, ids);
    const capped = persistableToolResultContent(sessionId, content);
    storeToolResultContent(contentMap, persistId, content, capped);
    enqueueVisibleDbMessage(`tool_result:${sessionId}:${persistId}`, sessionId, {
      clientId: persistId,
      role: 'tool_result',
      content: capped,
      toolUseId: primaryToolUseId,
      agentMeta: backgroundState ? backgroundState.agentMeta : toolResultMeta(sessionId, agentMeta),
      createdAt,
    });
    if (scope !== 'background') notePersistedMessage(sessionId, 'tool_result', persistId);
    if (backgroundState) releaseBackgroundStateForToolUses(sessionId, backgroundState, ids);
    return { persistId, content };
  }

  /** Fetch outside the global write queue; only the final row update is serialized. */
  async function persistToolProcessMedia(
    sessionId: string,
    persistId: string,
    text: string,
    items: NativeToolMedia[],
    origin?: import('./cindy-media/toolProcessMedia').ToolMediaOrigin,
    scope: 'turn' | 'background' = 'turn',
  ): Promise<void> {
    if (!items.length) return;
    const ownerScope = captureOwnerScope();
    const assertStillValid = () => {
      if (!isOwnerScopeCurrent(ownerScope)) throw ownerScopeSupersededError();
    };
    // Capture the accepted result's map before fetching: a background summary
    // may release its state while media is still being materialized.
    const contentMap =
      scope === 'background'
        ? backgroundTurnPersistStatesBySession
            .get(sessionId)
            ?.find((state) => state.toolResultContentByClientId.has(persistId))
            ?.toolResultContentByClientId
        : (toolResultContentByClientId.get(sessionId) ?? new Map([[persistId, text]]));
    if (!contentMap) return;
    try {
      assertStillValid();
      const db = getDbClient().drizzle;
      const media = await materializeToolProcessMedia(items, db, assertStillValid, origin);
      assertStillValid();
      if (!media.length) return;
      let mediaMap = processMediaByContentMap.get(contentMap);
      if (!mediaMap) processMediaByContentMap.set(contentMap, (mediaMap = new Map()));
      mediaMap.set(persistId, [
        ...new Map(
          [...(mediaMap.get(persistId) ?? []), ...media].map((item) => [
            item.kind + ':' + item.url,
            item,
          ]),
        ).values(),
      ]);
      enqueueWrite(`tool_media:${sessionId}:${persistId}`, async () => {
        assertStillValid();
        const content = contentWithProcessMedia(
          contentMap,
          persistId,
          contentMap.get(persistId) ?? text,
        );
        const updated = await updateDbMessageContent(sessionId, persistId, content);
        if (updated) broadcastMessageRow(sessionId, updated, ownerScope);
      });
    } catch (error) {
      if (!isOwnerScopeSupersededError(error))
        log.warn('Native tool media persistence failed', { sessionId, persistId });
    }
  }

  function markFailedToolResultText(text: string, isError: boolean): string {
    if (!isError || text.includes('<tool_use_error>')) return text;
    return `<tool_use_error>${text}</tool_use_error>`;
  }

  /**
   * 处理 tool_result_full 事件(toolUseId + 全文)。返回 { persistId, content } 让
   * renderer 把对应 tool_result 气泡内容更新成全文;返回 null 表示无需显示变更
   * (已 buffer 等 tool_result / tool_use,或内容未变)。
   *
   * 对齐老 renderer:有映射 → 覆盖更新;无映射但 tool_use 已到 → eager-create;
   * tool_use 也没到 → buffer。
   */
  function onToolResultFullEvent(
    sessionId: string,
    data: { toolUseId?: unknown; fullText?: unknown; isError?: unknown },
    agentMeta: AgentMeta | null,
    scope: 'turn' | 'background' = 'turn',
  ): { persistId: string; content: string } | null {
    const toolUseId = typeof data.toolUseId === 'string' ? data.toolUseId : '';
    const rawText = typeof data.fullText === 'string' ? data.fullText : null;
    const isError = data.isError === true;
    if (!toolUseId || rawText === null) return null; // guard,对齐老 renderer

    const backgroundState =
      scope === 'background' ? backgroundStateForToolUse(sessionId, [toolUseId]) : null;
    if (scope === 'background' && !backgroundState) return null;
    if (
      backgroundState &&
      backgroundResultPredatesSessionClear(sessionId, backgroundState, [toolUseId])
    ) {
      releaseBackgroundStateForToolUses(sessionId, backgroundState, [toolUseId]);
      return null;
    }
    const toolInfo =
      backgroundState?.toolUseInfo?.get(toolUseId) ??
      toolUseInfoBySession.get(sessionId)?.get(toolUseId);
    const recoveredText =
      recoverHostMcpPresentationResult({
        sessionId,
        toolUseId,
        toolName: toolInfo?.toolName,
        mcpToolName: toolInfo?.mcpToolName,
        input: toolInfo?.input,
        content: rawText,
        isError,
      }) ?? rawText;
    const fullText = markFailedToolResultText(recoveredText, isError);
    const idMap =
      backgroundState?.toolResultIdByToolUseId ??
      getOrCreateSessionMap(toolResultIdByToolUseId, sessionId);
    const pending =
      backgroundState?.pendingFullTextByToolUseId ??
      getOrCreateSessionMap(pendingFullTextByToolUseId, sessionId);
    const contentMap =
      backgroundState?.toolResultContentByClientId ??
      getOrCreateSessionMap(toolResultContentByClientId, sessionId);
    const createdAt = Date.now();

    const target = idMap.get(toolUseId);
    if (!target) {
      const known = backgroundState?.knownToolUseIds ?? knownToolUseIdsBySession.get(sessionId);
      if (known?.has(toolUseId)) {
        // tool_use 已到但还没 tool_result 摘要 → 直接建一条带全文的 tool_result。
        const persistId = createId();
        idMap.set(toolUseId, persistId);
        releaseToolUseInputOnResult(sessionId, [toolUseId]);
        pending.delete(toolUseId);
        const capped = persistableToolResultContent(sessionId, fullText);
        storeToolResultContent(contentMap, persistId, fullText, capped);
        enqueueVisibleDbMessage(`tool_result_eager:${sessionId}:${persistId}`, sessionId, {
          clientId: persistId,
          role: 'tool_result',
          content: capped,
          toolUseId,
          agentMeta: backgroundState
            ? backgroundState.agentMeta
            : toolResultMeta(sessionId, agentMeta),
          createdAt: clampAfterToolUse(
            sessionId,
            toolUseId,
            createdAt,
            backgroundState?.toolUseCreatedAt ?? toolUseCreatedAtBySession.get(sessionId),
          ),
        });
        if (scope !== 'background') notePersistedMessage(sessionId, 'tool_result', persistId);
        return { persistId, content: fullText };
      }
      // tool_use 也没到 → buffer,等 tool_result 摘要 / done 兜底消费;renderer 不显示。
      pending.set(toolUseId, { text: fullText, createdAt });
      return null;
    }

    releaseToolUseInputOnResult(sessionId, [toolUseId]);
    const prev = contentMap.get(target);
    const prevMeta = toolResultMetaByContentMap.get(contentMap)?.get(target);
    const isSameContent =
      prev === fullText ||
      (prevMeta !== undefined &&
        prevMeta.fullHash !== '' &&
        prevMeta.fullLength === fullText.length &&
        prevMeta.fullHash === hashToolResultText(fullText));
    if (isSameContent) return null; // 幂等:内容没变,renderer 无需更新。
    // 同 onToolResultEvent 增长分支:contentMap 有界缓存 + 元信息,DB 只落有界内容,
    // 截断后内容不变则跳过 UPDATE(renderer 仍拿全文刷新显示)。
    const cappedPrev =
      prevMeta?.capped ?? (prev === undefined ? undefined : capToolResultTextForPersist(prev));
    const capped = persistableToolResultContent(sessionId, fullText);
    storeToolResultContent(contentMap, target, fullText, capped);
    if (capped !== cappedPrev) {
      enqueueWrite(`tool_result_full:${sessionId}:${target}`, () =>
        updateDbMessageContent(
          sessionId,
          target,
          contentWithProcessMedia(contentMap, target, capped),
        ),
      );
    }
    if (scope !== 'background') notePersistedMessage(sessionId, 'tool_result', target);
    return { persistId: target, content: contentWithProcessMedia(contentMap, target, fullText) };
  }

  /**
   * 处理 interaction 请求里需要落库的 chat 消息(ask_user_question / plan_review)。
   * 这两类不走 session.onEvent、而走 setInteractionListener,且今天也是各窗各 create
   * (随机 clientId)→ 同属 F1 重复家族,这里收口 main 单点:生成 persistId、落库 pending
   * 消息,返回 persistId 供 onEvent 盖进 INTERACTION_REQUEST payload,让 renderer 用同一
   * id 建气泡(onCreated dedup;answered 回写也命中这条 persistId 单行)。
   *
   * permission 不建 chat 消息 → 返回 undefined。plan_review 缺 plan → 返回 undefined
   * (对齐 renderer 老 guard)。agentMeta 用会话最近一次非空 meta(对齐老 renderer 的
   * state.lastAgentMeta 兜底)。
   */
  function onInteractionMessage(
    sessionId: string,
    req: {
      kind?: unknown;
      requestId?: unknown;
      questions?: unknown;
      plan?: unknown;
      planFilePath?: unknown;
    },
  ): string | undefined {
    const createdAt = Date.now();
    const requestId = typeof req.requestId === 'string' ? req.requestId : '';
    if (!requestId) return undefined;
    const meta: AgentMeta & { autoReviewUserText?: unknown; parentUuid?: unknown; parentToolUseId?: unknown } = {
      ...lastAgentMetaBySession.get(sessionId),
      // Host-owned pending marker so restoration skips unanswered cards without losing earlier authorization.
      autoReviewUserText: { kind: 'pending' },
    };
    // Top-level interaction prompts must never inherit a preceding subagent's
    // parentUuid/parentToolUseId, or history/mobile subagent grouping hides the card.
    delete meta.parentUuid;
    delete meta.parentToolUseId;

    if (req.kind === 'ask_user_question') {
      const persistId = createId();
      enqueueVisibleDbMessage(`ask_user:${sessionId}:${persistId}`, sessionId, {
        clientId: persistId,
        role: 'ask_user',
        content: { requestId, questions: req.questions ?? [], status: 'pending', answers: null },
        agentMeta: meta,
        createdAt,
      });
      notePersistedMessage(sessionId, 'ask_user', persistId);
      return persistId;
    }

    if (req.kind === 'plan_review') {
      if (typeof req.plan !== 'string' || !req.plan) return undefined;
      const planFilePath = typeof req.planFilePath === 'string' ? req.planFilePath : '';
      const persistId = createId();
      enqueueVisibleDbMessage(`plan_review:${sessionId}:${persistId}`, sessionId, {
        clientId: persistId,
        role: 'plan_review',
        content: { requestId, plan: req.plan, planFilePath, status: 'pending', feedback: null },
        agentMeta: meta,
        createdAt,
      });
      notePersistedMessage(sessionId, 'plan_review', persistId);
      return persistId;
    }

    return undefined; // permission 等:不建 chat 消息
  }

  /**
   * interaction 被解决(answered / approved / revised)时,把 `onInteractionMessage` 落的那条
   * pending 行回写成最终状态 —— **被控端单点权威落库**,对称于 onInteractionMessage。
   *
   * 背景:answered 状态过去纯靠 renderer 调 `local-db:messages:updateContent` 写库,而该 channel
   * 不在 device-link allowlist;远程会话被控端的 row 因此永留 pending,reload 经 mapServerMessages
   * 被映射成 expired → 用户回答/批准记录丢失。这里在 RESOLVE_INTERACTION(任何调用方:本机 renderer /
   * 远程控制端隧道 / 未来手机)成功后由 main 落库,使被控端 DB 成为真相,所有端 reload 拿到正确状态。
   * 复用 onInteractionMessage 同款 enqueueWrite 串行写队列；写入完成后广播权威行，
   * 让本机及远程历史投影接管最终状态，不依赖后续 turn。
   *
   * 仅 ask_user_question / plan_review 落库(permission 无 chat 消息,persistId 为空时直接跳过)。
   */
  const finalizedInteractionPersistIdsBySession = new Map<string, Set<string>>();

  function claimInteractionPersistId(sessionId: string, persistId: string): boolean {
    let claimed = finalizedInteractionPersistIdsBySession.get(sessionId);
    if (!claimed) {
      claimed = new Set<string>();
      finalizedInteractionPersistIdsBySession.set(sessionId, claimed);
    }
    if (claimed.has(persistId)) return false;
    claimed.add(persistId);
    return true;
  }

  function onInteractionResolved(
    sessionId: string,
    persistId: string | undefined,
    kind: 'ask_user_question' | 'plan_review',
    request: { requestId?: unknown; questions?: unknown; plan?: unknown; planFilePath?: unknown },
    decision: Record<string, unknown>,
    replyClientId?: string,
  ): void {
    if (!persistId) return;
    const requestId = typeof request.requestId === 'string' ? request.requestId : '';
    if (!requestId) return;
    if (!claimInteractionPersistId(sessionId, persistId)) return;
    // 刻意不动 lastBoundaryFlushedAssistantBySession:回答完成不等于 message_end 的
    // 全文快照已被消费(见该 map 的注释)。交互行本身不刷新 lastPersistedMsgBySession,
    // 复用窗口仍然成立;等 ask_user 的 tool_result 行落库后窗口自然关闭。
    const acceptedAt = Date.now();

    if (kind === 'ask_user_question') {
      const answers = (decision.answers as Record<string, string> | undefined) ?? {};
      const skippedKeys = normalizeAskSkippedKeys(decision.skippedKeys);
      const answeredBy = normalizeAskQuestionResponder(decision.answeredBy);
      const rawImages = Array.isArray(decision.attachments) ? decision.attachments : [];
      // Shared with the Mobile optimistic copy so both sides agree on "closed".
      const cancelled = isAskUserDecisionCancelled(decision);
      const images = cancelled
        ? []
        : rawImages.flatMap((entry) => {
            if (!entry || typeof entry !== 'object') return [];
            const item = entry as Record<string, unknown>;
            const url = typeof item.url === 'string' && item.url ? item.url : '';
            const mimeType = typeof item.mimeType === 'string' && item.mimeType ? item.mimeType : '';
            if (!url || !mimeType) return [];
            const originalName = typeof item.originalName === 'string' && item.originalName
              ? item.originalName
              : typeof item.name === 'string' && item.name
                ? item.name
                : undefined;
            const annotationSourceUrl = typeof item.annotationSourceUrl === 'string' && item.annotationSourceUrl
              ? item.annotationSourceUrl
              : undefined;
            const annotationStrokes = annotationSourceUrl && Array.isArray(item.annotationStrokes) && item.annotationStrokes.length > 0
              ? item.annotationStrokes
              : undefined;
            return [{
              url,
              mimeType,
              ...(originalName ? { originalName } : {}),
              ...(annotationSourceUrl && annotationStrokes ? { annotationSourceUrl, annotationStrokes } : {}),
            }];
          });
      // Match the harness clarification projection, including an empty answer.
      const lines = Object.entries(answers)
        .filter(([, answer]) => typeof answer === 'string' && answer.trim())
        .map(([question, answer]) =>
          question.trim() ? `- ${question.trim()} → ${answer.trim()}` : `- ${answer.trim()}`,
        );
      enqueueWrite(`ask_user_resolved:${sessionId}:${persistId}`, async (ownerScope) => {
        const updated = await updateDbMessageContent(
          sessionId,
          persistId,
          {
            requestId,
            questions: request.questions ?? [],
            status: cancelled ? 'cancelled' : 'answered',
            ...(cancelled && typeof decision.withdrawalReason === 'string' ? { withdrawalReason: decision.withdrawalReason } : {}),
            answers,
            ...(!cancelled && skippedKeys?.length ? { skippedKeys } : {}),
            ...(!cancelled && answeredBy ? { answeredBy } : {}),
            ...(images.length ? { images } : {}),
          },
          {
            acceptedAt,
            text: cancelled || !lines.length ? '' : `Clarifications:\n${lines.join('\n')}`,
            ...(!cancelled && replyClientId ? { replyClientId } : {}),
          },
        );
        if (updated) broadcastMessageRow(sessionId, updated, ownerScope);
      });
      return;
    }

    // plan_review:approve → approved + editedPlan(用户改过的版本);reject → revised + feedback;
    // deny + dismissed 标记 → cancelled(「取消本次审阅」/ 系统兜底 deny,reason 是系统代码
    // 而非用户反馈,不落 feedback,见 maker-core InteractionDecision.dismissed)。
    const behavior = decision.behavior === 'allow' ? 'allow' : 'deny';
    const dismissed = behavior === 'deny' && decision.dismissed === true;
    const status = behavior === 'allow' ? 'approved' : dismissed ? 'cancelled' : 'revised';
    const plan =
      typeof decision.editedPlan === 'string'
        ? decision.editedPlan
        : typeof request.plan === 'string'
          ? request.plan
          : '';
    const planFilePath = typeof request.planFilePath === 'string' ? request.planFilePath : '';
    const feedback =
      behavior === 'deny' && !dismissed ? ((decision.reason as string | undefined) ?? null) : null;
    enqueueWrite(`plan_review_resolved:${sessionId}:${persistId}`, async (ownerScope) => {
      const updated = await updateDbMessageContent(
        sessionId,
        persistId,
        {
          requestId,
          plan,
          planFilePath,
          status,
          feedback,
        },
        {
          acceptedAt,
          text:
            behavior === 'allow'
              ? plan.trim()
                ? `Approved plan:\n${plan.trim()}`
                : ''
              : dismissed
                ? ''
                : (feedback ?? ''),
        },
      );
      if (updated) broadcastMessageRow(sessionId, updated, ownerScope);
    });
  }

  /**
   * turn 结束(done)时把残留 pendingFullText flush 成 orphan tool_result(典型:返回
   * image content block、SDK 不发摘要的 MCP 工具)。orphan 落库后经 onCreated append 到
   * renderer(turn 末、边缘场景,不需即时)。
   */
  function flushOrphanToolResults(sessionId: string, agentMeta: AgentMeta | null): void {
    const idMap = getOrCreateSessionMap(toolResultIdByToolUseId, sessionId);
    const contentMap = getOrCreateSessionMap(toolResultContentByClientId, sessionId);
    const meta = toolResultMeta(sessionId, agentMeta);
    const persistOrphan = (toolUseId: string, text: string, createdAt: number): void => {
      const persistId = createId();
      idMap.set(toolUseId, persistId);
      releaseToolUseInputOnResult(sessionId, [toolUseId]);
      const capped = persistableToolResultContent(sessionId, text);
      storeToolResultContent(contentMap, persistId, text, capped);
      enqueueVisibleDbMessage(`tool_result_orphan:${sessionId}:${persistId}`, sessionId, {
        clientId: persistId,
        role: 'tool_result',
        content: capped,
        toolUseId,
        agentMeta: meta,
        createdAt: clampAfterToolUse(sessionId, toolUseId, createdAt),
      });
      notePersistedMessage(sessionId, 'tool_result', persistId);
    };

    const pending = pendingFullTextByToolUseId.get(sessionId);
    if (pending && pending.size > 0) {
      for (const [toolUseId, fullText] of pending) {
        persistOrphan(toolUseId, fullText.text, fullText.createdAt);
      }
      pending.clear();
    }

    // 媒体 echo 兜底:本 turn 已落库 tool_use、但 echo(tool_result/full)始终没到
    // 的 lizi_art / lizi_mivo 调用,按 input.args 去 mediaToolResultFallback 池认领
    // 工具在 main 内产出的结果直接落库(stdout echo 被日志污染损坏的场景;见
    // mcp-integrations/mediaToolResultFallback.ts)。echo 正常时 idMap 已有映射,
    // 这里不会触发,不产生重复。
    const known = knownToolUseIdsBySession.get(sessionId);
    const infoMap = toolUseInfoBySession.get(sessionId);
    if (known && infoMap) {
      for (const toolUseId of known) {
        if (idMap.has(toolUseId)) continue;
        const info = infoMap.get(toolUseId);
        if (!info) continue;
        if (
          !info.toolName.startsWith('mcp__lizi_art__') &&
          !info.toolName.startsWith('mcp__lizi_mivo__')
        ) {
          continue;
        }
        const reclaimed = takeMediaToolResult(info.input);
        if (reclaimed !== null) {
          log.info('media tool_result reclaimed via fallback pool (echo lost)', {
            sessionId,
            toolUseId,
            toolName: info.toolName,
          });
          persistOrphan(toolUseId, reclaimed, Date.now());
        }
      }
    }
  }

  /**
   * 逻辑 turn 终态时丢弃从未收到 final/redacted 的在途思考快照。
   *
   * 这些块属于中途死掉的尝试(连接断开 / 供应商失败 / 用户中断):final 永远不会来,
   * 永远不会落库,而快照若留着,历史视图读取会把它们当 live 行追加到时间线末尾,
   * 运行中工作组的「正在工作…」预览就被钉死在这些早已结束的历史思考上
   * (实测:一次 pi-gateway 断连后,5 条泄漏快照长期霸占预览)。仍在流式的块每条
   * delta 都会重新 set 回缓存,清掉只会影响已死块。已收到 final 的块不受影响:
   * 它们的写已入队,由写完成的 release 回调收口;写失败时的保留是既有契约
   * (messagePersistBroadcaster.test.ts 'keeps failed final thinking until explicit cleanup')。
   */
  function releaseUnfinalizedThinkingSnapshots(sessionId: string): void {
    const blocks = historyThinkingBlocks.get(sessionId);
    if (!blocks) return;
    const finals = historyThinkingFinalBlocks.get(sessionId);
    for (const [blockId, entry] of [...blocks]) {
      // Only the exact generation whose final-write is still queued is protected;
      // a stale entry under the same blockId is a dead attempt, not this marker.
      if (finals?.get(blockId) === entry) continue;
      blocks.delete(blockId);
    }
    if (blocks.size === 0 && historyThinkingBlocks.get(sessionId) === blocks) {
      historyThinkingBlocks.delete(sessionId);
      historyThinkingFinalBlocks.delete(sessionId);
      historyThinkingOwners.delete(sessionId);
    }
  }

  /**
   * turn 结束(done)时重置 per-turn 状态(对齐老 renderer 在 done case 把两个 Map 置空 +
   * lastAgentMeta 清空)。assistant block 已在 done 边界 flush;此处清 tool_result 相关 Map
   * + knownToolUseIds + lastAgentMeta。必须在 flushOrphanToolResults 之后调用。
   */
  function resetTurnPersistState(sessionId: string): void {
    assistantItemPersistIds.delete(sessionId);
    pendingSamplingItems.delete(sessionId);
    // Event-stream completion is not a persistence barrier. Snapshots that already
    // saw `final` survive until their queued write settles (or an explicit
    // history/owner cleanup); blocks that never saw one belong to a dead attempt —
    // keeping them would let the history view read them as live rows forever.
    releaseUnfinalizedThinkingSnapshots(sessionId);
    toolResultIdByToolUseId.delete(sessionId);
    pendingFullTextByToolUseId.delete(sessionId);
    toolResultContentByClientId.delete(sessionId);
    knownToolUseIdsBySession.delete(sessionId);
    toolUseCreatedAtBySession.delete(sessionId);
    toolUseInfoBySession.delete(sessionId);
    updatableToolUsePersistIdBySession.delete(sessionId);
    // 刻意不清 codexPlanRowByTurnToolUseId:它按 turnId 归属,必须活过每个
    // continuation boundary 的 per-segment 清空(review P1-1)。由
    // clearCodexPlanRowsForSession(逻辑 turn 结束 / 会话清理)负责回收。
    lastAgentMetaBySession.delete(sessionId);
    _turnStartedAtBySession.delete(sessionId);
    _turnAttemptTokenBySession.delete(sessionId);
    _turnDedupIdBySession.delete(sessionId);
    // turn 边界必须清 lastPersistedMsgBySession:within-turn 的重复 isFinal / result 兜底
    // 补推都在 done 之前已去重(translator fallback isFinal@translator.ts:897 早于 done@922,
    // 补推那条 burst 在本次 reset 之前就 dedup 过了,清掉不漏接)。**跨 turn 绝不复用**:
    // main 的 lastPersistedMsg 不含用户消息(用户消息走 renderer 落库 makerChatStore:2129、
    // 不经 notePersistedMessage),若跨 turn 保留,turn1 burst "X" → 用户发消息(不更新 main
    // tracker)→ turn2 又 burst "X" 会被误判重复、跳 create → turn2 回复丢失。清在这里堵死。
    lastPersistedMsgBySession.delete(sessionId);
    lastBoundaryFlushedAssistantBySession.delete(sessionId);
    lastTopLevelAssistantPersistIdBySession.delete(sessionId);
    clearPluginProgressState(sessionId);
  }

  /**
   * Extension notices are already complete. Keep them out of assistantBlocks,
   * reply dedup/fork anchors and per-turn usage targets, including when a notice
   * arrives between model deltas. The normal durable-row broadcast works for
   * both local windows and older device-link clients without a new stream flag.
   */
  function onStandaloneTextEvent(
    sessionId: string,
    text: string,
    agentMeta: Pick<AgentMeta, 'botPrivateReply'> | null = null,
  ): string | undefined {
    if (!text.trim()) return undefined;
    const persistId = createId();
    enqueueVisibleDbMessage(`standalone_text:${sessionId}:${persistId}`, sessionId, {
      clientId: persistId,
      role: 'assistant',
      content: text,
      agentMeta,
      createdAt: Date.now(),
    });
    return persistId;
  }

  /**
   * 处理 assistant 'text' 事件,返回该消息的 persistId 供 onEvent 盖进广播 payload。
   *
   *  - delta(isFinal=false):首 delta 分配 persistId、建 block;后续累积全文。**不落库**。
   *  - isFinal 且有在飞 block(流式确认):**不在此落库**,把全文留给边界(done / tool_use /
   *    interaction)flush —— 对齐 renderer 老逻辑的落库时机与 agentMeta 取法(boundary
   *    事件携带这条 assistant 的 uuid;text delta 往往不带 meta,在此落会丢 agent_meta)。
   *  - isFinal 且无在飞 block(非流式 isFinal burst):新 persistId **立即落库**(对齐
   *    renderer 老逻辑在 isFinal burst 处的即时落库),agentMeta 用事件自带的。
   *
   * 返回 undefined 表示这条 text 不对应任何持久化消息(空 isFinal),renderer 走原逻辑。
   */
  function onAssistantTextEvent(
    sessionId: string,
    data: {
      text?: unknown;
      isFinal?: unknown;
      isFullText?: unknown;
      agentMessageId?: unknown;
      phase?: string;
      runtimeRecovery?: boolean;
    },
    agentMeta: AgentMeta | null,
    turnScope?: 'turn' | 'background',
    pluginProgressInputId?: string,
  ): string | undefined {
    if (
      getSessionDbAgentKind(sessionId) === 'codex' &&
      turnScope !== 'background' &&
      typeof data.agentMessageId === 'string'
    ) {
      const itemId = data.agentMessageId;
      let pending = pendingSamplingItems.get(sessionId);
      const accepted = assistantItemPersistIds.get(sessionId)?.has(itemId) && !pending?.has(itemId);
      if (!accepted) {
        if (!pending) {
          pending = new Set();
          pendingSamplingItems.set(sessionId, pending);
        }
        pending.add(itemId);
      }
    }
    const persistId = assembleAssistantTextEvent(sessionId, data, agentMeta, turnScope, pluginProgressInputId);
    if (persistId && typeof data.agentMessageId === 'string' && turnScope !== 'background') {
      let links = assistantItemPersistIds.get(sessionId);
      if (!links) {
        links = new Map();
        assistantItemPersistIds.set(sessionId, links);
      }
      links.set(data.agentMessageId, persistId);
    }
    return persistId;
  }

  function assembleAssistantTextEvent(
    sessionId: string,
    data: {
      text?: unknown;
      isFinal?: unknown;
      isFullText?: unknown;
      agentMessageId?: unknown;
      phase?: string;
      runtimeRecovery?: boolean;
    },
    agentMeta: AgentMeta | null,
    turnScope?: 'turn' | 'background',
    pluginProgressInputId?: string,
  ): string | undefined {
    if (typeof data.phase === 'string' || data.runtimeRecovery === true) {
      agentMeta = {
        ...agentMeta,
        assistantPhase: data.runtimeRecovery === true ? 'commentary' : (data.phase as string),
      };
    }
    const rawText = typeof data.text === 'string' ? data.text : '';
    const isFinal = data.isFinal === true;
    const isFullText = data.isFullText === true;
    const agentMessageId =
      typeof data.agentMessageId === 'string' && data.agentMessageId
        ? data.agentMessageId
        : undefined;

    const activeBlock = assistantBlocks.get(sessionId);
    const linkedPersistId =
      agentMessageId && turnScope !== 'background'
        ? assistantItemPersistIds.get(sessionId)?.get(agentMessageId)
        : undefined;
    // Codex can finish an item after tool events already flushed its text, or
    // after a newer item started streaming. Calibrate that exact durable row
    // before the item-boundary logic can flush the newer stream. Text equality
    // cannot identify an item: separate messages may legitimately say the same thing.
    if (isFinal && isFullText && linkedPersistId && activeBlock?.persistId !== linkedPersistId) {
      const visible = stripInternalWebCitations(rawText);
      const clearBoundary = clearBoundaryBySession.get(sessionId);
      const isCurrentBoundary = () => clearBoundaryBySession.get(sessionId) === clearBoundary;
      enqueueWrite(`assistant_item_final:${sessionId}:${linkedPersistId}`, async (ownerScope) => {
        if (!isCurrentBoundary()) return;
        if (!visible) {
          const discarded = await discardPersistedAssistantMessage(
            sessionId,
            linkedPersistId,
            () => isCurrentBoundary() && isOwnerScopeCurrent(ownerScope),
          );
          if (discarded && isCurrentBoundary() && isOwnerScopeCurrent(ownerScope)) {
            broadcastMessageDeleted(
              { sessionId, clientId: linkedPersistId, clientIds: [linkedPersistId] },
              ownerScope,
            );
          }
          return;
        }
        const updated = await updateDbMessageContent(
          sessionId,
          linkedPersistId,
          visible,
          undefined,
          {
            isCurrent: () => isCurrentBoundary() && isOwnerScopeCurrent(ownerScope),
          },
        );
        if (!isCurrentBoundary() || !isOwnerScopeCurrent(ownerScope)) return;
        if (updated) {
          broadcastMessageRow(sessionId, updated, ownerScope);
        }
        if (agentMeta) {
          const patched = await patchMessageAgentMetaWithResult(sessionId, linkedPersistId, {
            ...agentMeta,
          });
          if (patched && isCurrentBoundary()) {
            await broadcastMessageAgentMetaUpdate(sessionId, linkedPersistId, ownerScope);
          }
        }
      });
      if (!visible && lastTopLevelAssistantPersistIdBySession.get(sessionId) === linkedPersistId) {
        lastTopLevelAssistantPersistIdBySession.delete(sessionId);
      }
      if (!visible && lastAssistantPersistIdBySession.get(sessionId) === linkedPersistId) {
        lastAssistantPersistIdBySession.delete(sessionId);
      }
      if (!visible && pendingPluginProgressBySession.get(sessionId)?.persistId === linkedPersistId) {
        pendingPluginProgressBySession.delete(sessionId);
      }
      // Preserve the newer stream and its completion/cost target.
      return linkedPersistId;
    }
    const visible = isFinal ? stripInternalWebCitations(rawText) : '';
    if (isFinal) {
      const lateFinalCandidate = sealedAssistantLateFinalBySession.get(sessionId);
      if (
        lateFinalCandidate &&
        visible.length > 0 &&
        matchesSealedAssistantIdentity(lateFinalCandidate, agentMeta, agentMessageId) &&
        (isFullText ||
          visible === lateFinalCandidate.text ||
          visible.startsWith(lateFinalCandidate.text))
      ) {
        const contentChanged = visible !== lateFinalCandidate.text;
        if (contentChanged) {
          const clearBoundary = clearBoundaryBySession.get(sessionId);
          const isCurrentBoundary = () => clearBoundaryBySession.get(sessionId) === clearBoundary;
          enqueueWrite(
            `assistant_late_final:${sessionId}:${lateFinalCandidate.persistId}`,
            async (ownerScope) => {
              if (!isCurrentBoundary()) return;
              const updated = await updateDbMessageContent(
                sessionId,
                lateFinalCandidate.persistId,
                visible,
                undefined,
                { isCurrent: () => isCurrentBoundary() && isOwnerScopeCurrent(ownerScope) },
              );
              if (updated && isCurrentBoundary() && isOwnerScopeCurrent(ownerScope)) {
                lateFinalCandidate.text = visible;
                broadcastMessageRow(sessionId, updated, ownerScope);
              }
            },
          );
        }
        // Do not restore the consumed per-turn Assistant ids here. A paired late
        // done must keep the stale-idle failure seal instead of changing it to a
        // successful turn merely because its final text snapshot arrived late.
        return lateFinalCandidate.persistId;
      }
    }

    if (
      activeBlock?.agentMessageId &&
      agentMessageId &&
      activeBlock.agentMessageId !== agentMessageId
    ) {
      flushAssistantBlock(sessionId);
    }

    if (isFinal) {
      const block = assistantBlocks.get(sessionId);
      if (block) {
        // 流式确认:不落库,留给边界 flush。显式 isFullText 表示 SDK 权威全文；
        // Claude Code 的 local text block 没有该标记，但在 text_delta 丢失时仍可能携带
        // 已完整的、更长前缀文本。只接受以当前增量为前缀的更长文本，避免同一 assistant
        // 消息中相邻 text block 互相覆盖。
        const acceptedLongerPrefix =
          rawText.length > block.text.length && rawText.startsWith(block.text);
        // 校时必须能确认这条 final 属于当前 block：权威全文、等长同文，或上面已接受的
        // 更长前缀。内容不同的非 isFullText final 可能属于相邻 text block（写入条件会
        // 拒绝覆盖），不能因此把 turn 前提示的 createdAt 抬到本轮起点。
        const finalBelongsToBlock = isFullText || rawText === block.text || acceptedLongerPrefix;
        if (isFullText || acceptedLongerPrefix) {
          block.text = rawText;
        }
        if (finalBelongsToBlock) {
          stampBlockAfterTurnStart(sessionId, block, turnScope);
          notePluginProgressCandidate(sessionId, block.persistId, pluginProgressInputId, false, visible);
        }
        if (agentMeta && (finalBelongsToBlock || agentMeta.pluginProgressInputId ||
          pendingPluginProgressBySession.get(sessionId)?.persistId !== block.persistId)) {
          block.agentMeta = agentMeta;
        }
        return block.persistId;
      }
      // 边界 flush 后同源的全文快照:交互边界(ask_user / plan_review)会先落
      // assistant 行、再落交互行,交互行把 lastPersistedMsgBySession 刷成非
      // assistant,相邻 DUP-SKIP 看不到刚落库的行 —— 这里按身份复用,不落第二行。
      //
      // 复用窗口严格限定在"交互行紧随本次 flush 落库"期间:flush 之后先落库了任何非
      // 交互消息(如 tool_use / tool_result)记录即作废(见 notePersistedMessage),所以
      // 这里看到 lastPersisted 是交互行,就说明它就是紧邻本次 flush 的那条,不会把更早
      // 的陈旧记录重新激活;又开始新 delta block 后同样失效,合法的同文本新消息不会被
      // 吞。交互被回答本身不作废窗口:终态全文可能与回答竞速,迟到的那条仍要更新这一
      // 行;一份快照重复投递时也走这里(否则第二次会另起一行)。
      const boundaryFlushed = lastBoundaryFlushedAssistantBySession.get(sessionId);
      const lastPersisted = lastPersistedMsgBySession.get(sessionId);
      const atInteractionBoundary =
        lastPersisted?.role === 'ask_user' || lastPersisted?.role === 'plan_review';
      if (
        boundaryFlushed &&
        visible &&
        atInteractionBoundary &&
        (!agentMessageId || boundaryFlushed.agentMessageId === agentMessageId) &&
        (boundaryFlushed.text === visible || isFullText)
      ) {
        // 命中后不删记录:同一份终态快照可能被重复投递(对齐紧邻 DUP-SKIP 的存在意义),
        // 而此时上一条已落库消息是交互行,相邻 DUP-SKIP 挡不住第二次 —— 记录留到窗口
        // 被推进(tool_result 等其它消息落库 / 新 delta block / reset)再失效。
        // message_end 的 isFullText 是权威全文:边界 flush 可能只攒到部分文本(尾部
        // delta 未消费 / 流式纠错),此时用全文更新既有行,而不是要求逐字相等后另起
        // 一行(否则仍是"部分文本 + 提问卡 + 完整文本"两行)。
        if (isFullText && boundaryFlushed.text !== visible) {
          // Eligibility ends at the next block, but an already accepted correction
          // still owns its durable row. Only clear/account changes invalidate it.
          const clearBoundary = clearBoundaryBySession.get(sessionId);
          const isCurrentBoundary = () => clearBoundaryBySession.get(sessionId) === clearBoundary;
          enqueueWrite(
            `boundary_flushed_content:${sessionId}:${boundaryFlushed.persistId}`,
            async (ownerScope) => {
              const updated = await updateDbMessageContent(
                sessionId,
                boundaryFlushed.persistId,
                visible,
                undefined,
                { isCurrent: () => isCurrentBoundary() && isOwnerScopeCurrent(ownerScope) },
              );
              if (updated && isCurrentBoundary() && isOwnerScopeCurrent(ownerScope)) {
                // 缓存已落库的全文:重复投递同一份快照时不再重复 UPDATE。
                boundaryFlushed.text = visible;
                broadcastMessageRow(sessionId, updated, ownerScope);
              }
            },
          );
        }
        // 交互边界 flush 时 delta 往往还没带 model / usage / stopReason,message_end 的
        // 全文快照才是权威终态 meta;复用旧行时必须把这些字段合并回去,否则 reload 与
        // 费用统计会读到不完整记录。
        if (agentMeta) {
          enqueueWrite(
            `boundary_flushed_meta:${sessionId}:${boundaryFlushed.persistId}`,
            async (ownerScope) => {
              const patched = await patchMessageAgentMetaWithResult(
                sessionId,
                boundaryFlushed.persistId,
                { ...agentMeta },
              );
              if (patched) {
                // 与其它 agent-meta 落库路径一致 await:广播内部要回查行,DB worker 正在
                // 关停/替换时它会 reject;不 await 的话这个 promise 会逃出 enqueueWrite
                // 的错误处理,变成 main 进程的 unhandled rejection。
                await broadcastMessageAgentMetaUpdate(
                  sessionId,
                  boundaryFlushed.persistId,
                  ownerScope,
                );
              }
            },
          );
        }
        return boundaryFlushed.persistId;
      }
      // 非流式 isFinal burst(result 兜底补推也走这):无在飞 block,立即落库。
      if (visible) {
        // DUP-SKIP(对齐 renderer 老 757-762):若紧邻的上一条已落库消息正是内容完全
        // 相同的 assistant(典型:重复 isFinal / block flush 后又来同内容补推),复用其
        // persistId、不再 create,把重复行挡在 main 落库层。中间夹过别的消息则 last.role
        // 不是 assistant,不会误删合法的相同文本回复。
        const last = lastPersistedMsgBySession.get(sessionId);
        if (
          last &&
          last.role === 'assistant' &&
          last.text === visible &&
          (!agentMessageId || last.agentMessageId === agentMessageId)
        ) {
          return last.persistId;
        }
        const persistId = createId();
        enqueuePersistAssistant(
          sessionId,
          persistId,
          visible,
          agentMeta,
          Date.now(),
          agentMessageId,
        );
        notePluginProgressCandidate(sessionId, persistId, pluginProgressInputId, true, visible);
        return persistId;
      }
      return undefined;
    }

    // delta: accumulate the raw snapshot; strip only the completed block.
    let block = assistantBlocks.get(sessionId);
    if (!block) {
      // 新的 delta block 已开始:上一条边界 flush 的身份不再可复用(它的全文快照
      // 已经过去,或会走 block 分支),避免吞掉这条新消息。
      lastBoundaryFlushedAssistantBySession.delete(sessionId);
      block = {
        persistId: createId(),
        text: rawText,
        agentMessageId,
        agentMeta,
        createdAt: Date.now(),
      };
      assistantBlocks.set(sessionId, block);
    } else {
      block.text += rawText;
      stampBlockAfterTurnStart(sessionId, block, turnScope);
      if (agentMeta) block.agentMeta = agentMeta;
    }
    notePluginProgressCandidate(sessionId, block.persistId, pluginProgressInputId, false, rawText);
    return block.persistId;
  }

  /**
   * block 边界(tool_use / done / error / 任一 interaction 请求)落库在飞的 assistant。
   * 与 text isFinal 互斥幂等:isFinal 已落库则 block 已清,这里 no-op。无累积文本(纯
   * 边界、前面没 assistant 文本)也 no-op。
   *
   * agentMetaFallback:边界事件自带的 agentMeta(如 tool_use 与前面 assistant 同属一条
   * SDK message),仅在 block 自身没攒到 meta 时兜底。
   */
  function flushAssistantBlock(
    sessionId: string,
    agentMetaFallback: AgentMeta | null = null,
  ): void {
    flushAssistantBlockInternal(sessionId, agentMetaFallback);
  }

  function flushAssistantBlockInternal(
    sessionId: string,
    agentMetaFallback: AgentMeta | null,
  ):
    | {
        persistId: string;
        text: string;
        agentMessageId?: string;
        agentMeta: AgentMeta | null;
      }
    | undefined {
    const block = assistantBlocks.get(sessionId);
    if (!block) return undefined;
    assistantBlocks.delete(sessionId);
    const visible = stripInternalWebCitations(block.text);
    if (!visible) {
      if (pendingPluginProgressBySession.get(sessionId)?.persistId === block.persistId) {
        pendingPluginProgressBySession.delete(sessionId);
      }
      // No row was queued for this block, so a later full snapshot must create
      // one rather than treating the discarded item as an already durable row.
      if (block.agentMessageId) {
        const links = assistantItemPersistIds.get(sessionId);
        if (links?.get(block.agentMessageId) === block.persistId)
          links.delete(block.agentMessageId);
      }
      return undefined;
    }
    // 三级兜底,对齐 renderer 老逻辑:本 block 自带 meta → 边界事件 meta(tool_use/done
    // 同属或携带这条 assistant 的 meta)→ 会话最近一次非空 meta(interaction 边界靠这级)。
    const pendingCandidate = pendingPluginProgressBySession.get(sessionId);
    const candidateInputId = block.pluginProgressInputId ??
      (pendingCandidate?.persistId === block.persistId ? pendingCandidate.inputId : undefined);
    const fallback = agentMetaFallback ?? lastAgentMetaBySession.get(sessionId) ?? null;
    const incompatibleFallback = candidateInputId && (fallback?.parentUuid || fallback?.botPrivateReply ||
      fallback?.botTaskCoordination || fallback?.pluginProgressInputId ||
      (fallback?.replyToClientId && fallback.replyToClientId !== candidateInputId));
    const baseMeta = block.agentMeta ?? (incompatibleFallback ? null : fallback);
    const meta = block.pluginProgressInputId
      ? { ...baseMeta, pluginProgressInputId: block.pluginProgressInputId }
      : baseMeta;
    enqueuePersistAssistant(
      sessionId,
      block.persistId,
      visible,
      meta,
      block.createdAt,
      block.agentMessageId,
    );
    if (pendingCandidate?.persistId === block.persistId) {
      if (
        meta?.pluginProgressInputId ||
        meta?.parentUuid ||
        meta?.botPrivateReply ||
        meta?.botTaskCoordination
      ) {
        pendingPluginProgressBySession.delete(sessionId);
      } else {
        pendingCandidate.persisted = true;
      }
    }
    // 登记这次边界 flush 的身份,供随后到达的同源 isFinal 全文快照复用(见
    // onAssistantTextEvent 的 burst 分支)。
    lastBoundaryFlushedAssistantBySession.set(sessionId, {
      persistId: block.persistId,
      text: visible,
      ...(block.agentMessageId ? { agentMessageId: block.agentMessageId } : {}),
    });
    return {
      persistId: block.persistId,
      text: visible,
      ...(block.agentMessageId ? { agentMessageId: block.agentMessageId } : {}),
      agentMeta: meta,
    };
  }

  /**
   * Flush a lost-terminal streaming block while retaining its SDK identity for a
   * possible late final snapshot. resetTurnPersistState intentionally leaves this
   * candidate intact; /clear and full session cleanup invalidate it.
   */
  function sealAssistantBlockForLateFinal(
    sessionId: string,
    agentMetaFallback: AgentMeta | null = null,
  ): void {
    const flushed = flushAssistantBlockInternal(sessionId, agentMetaFallback);
    if (!flushed) return;
    sealedAssistantLateFinalBySession.delete(sessionId);
    const requestId = flushed.agentMeta?.requestId;
    const uuid = flushed.agentMeta?.uuid;
    if (!requestId && !uuid) return;
    sealedAssistantLateFinalBySession.set(sessionId, {
      persistId: flushed.persistId,
      text: flushed.text,
      ...(flushed.agentMessageId ? { agentMessageId: flushed.agentMessageId } : {}),
      ...(requestId ? { requestId } : {}),
      ...(uuid ? { uuid } : {}),
    });
  }

  /**
   * 查询 session 中最新一条消息的 createdAt（任意 role），作为 error 行时间戳 fallback。
   * 写队列 FIFO，此刻本轮所有 tool_use / tool_result / assistant 均已入库，
   * 取最新值可让 error 行排在本轮末尾而非 user 消息之后（user 消息是全轮最早的时间戳）。
   * 确保 /clear 后 messages:list 能正确过滤该行（error 行时间 <= 本轮最新已入库时间 <= clearedAt）。
   */
  async function latestMessageCreatedAt(sessionId: string): Promise<number | undefined> {
    try {
      const [row] = await getDbClient()
        .drizzle.select({ createdAt: messagesTable.createdAt })
        .from(messagesTable)
        .where(eq(messagesTable.sessionId, sessionId))
        .orderBy(desc(messagesTable.createdAt))
        .limit(1);
      return row?.createdAt ?? undefined;
    } catch {
      return undefined;
    }
  }

  /**
   * 多窗 dedup:多个 BrowserWindow 可能为同一次失败各自触发 persistTurnErrorDeferred IPC,
   * onTurnErrorEvent 在每次调用里用 createId() 生成新 clientId,不限制就会落多条相同 error 行。
   *
   * key 策略:
   *   - 优先用 agentMeta.requestId/uuid 唯一标识 turn(不同 turn 即便 message 相同也不会误 dedup)。
   *   - 无 agentMeta 但有 noteTurnStarted 记录时,用本进程单调 turnDedupId + message 前 100 字;
   *     同 turn 多窗/隧道重复会 dedup,快速 retry 进入新 turn 后不会误 dedup。
   *   - 完全没有 turn identity 时才回退 message前100字 + 短窗口(300ms),仅防多窗近乎同时的并发。
   *
   * clearSessionPersistState 时一并清理。
   */
  interface RecentTurnErrorPersistClaim {
    capturedAt: number;
    persistId?: string;
  }

  const _recentErrorPersistKeys = new Map<string, RecentTurnErrorPersistClaim>();
  /** message-only fallback 窗口:完全无 turn identity 时仅防多窗近乎同时(<100ms)并发。 */
  const DEDUP_WINDOW_MS_MESSAGE = 300;

  interface TurnErrorPersistWaiter {
    promise: Promise<void>;
    resolve: () => void;
  }

  /** 预留后、写库前即可 await；key = `${sessionId}:${persistId}`。 */
  const _turnErrorPersistWaiters = new Map<string, TurnErrorPersistWaiter>();
  /** 预留后尚未 enqueue 写库的 id，供 onTurnErrorEvent 复用。 */
  const _reservedTurnErrorPersistIds = new Set<string>();
  /** 已消费（写库或 release）的预留 id，防止同一 persistId 双写。 */
  const _consumedTurnErrorPersistIds = new Set<string>();

  function turnErrorPersistKey(sessionId: string, persistId: string): string {
    return `${sessionId}:${persistId}`;
  }

  function createTurnErrorWaiter(sessionId: string, persistId: string): void {
    const key = turnErrorPersistKey(sessionId, persistId);
    if (_turnErrorPersistWaiters.has(key)) return;
    let resolve!: () => void;
    const promise = new Promise<void>((r) => {
      resolve = r;
    });
    _turnErrorPersistWaiters.set(key, { promise, resolve });
  }

  function resolveTurnErrorWaiter(sessionId: string, persistId: string): void {
    const key = turnErrorPersistKey(sessionId, persistId);
    const waiter = _turnErrorPersistWaiters.get(key);
    if (!waiter) return;
    waiter.resolve();
    _turnErrorPersistWaiters.delete(key);
  }

  function dropSessionTurnErrorReservations(sessionId: string): void {
    const prefix = `${sessionId}:`;
    // 只解开尚未 enqueue 的预留。已入队的 waiter 必须等到 writeChain finally,
    // 否则 dismiss 会在 createMessage 前得到 NOT_FOUND,迟到写入留下未忽略行。
    for (const key of [..._reservedTurnErrorPersistIds]) {
      if (!key.startsWith(prefix)) continue;
      _reservedTurnErrorPersistIds.delete(key);
      resolveTurnErrorWaiter(sessionId, key.slice(prefix.length));
    }
    for (const key of [..._consumedTurnErrorPersistIds]) {
      if (!_turnErrorPersistWaiters.has(key) && key.startsWith(prefix)) {
        _consumedTurnErrorPersistIds.delete(key);
      }
    }
  }

  /**
   * terminal error(turn 失败终态)持久化 —— 让失败在会话历史里留下可追溯的痕迹。
   *
   * 背景:error 此前只存内存(coordinator projection + renderer store.error),
   * 用户没开着会话时发生的失败(scheduler 后台 run 等),事后点进会话 / 重启 app
   * 只剩提示音和红点,消息流里毫无出错迹象(2026-07-03 PR #471 心跳事故实锤)。
   * 这里在 register 的 isTerminalTurnErrorEvent 分支落一条 role='error' 行,
   * mapServerMessages 历史加载时渲染成静态错误卡。
   *
   * **不走 messages:created 广播**:live 会话的错误展示由既有 ErrorBanner
   * (store.error + coordinator projection)负责,若广播,messages:created 会把这行
   * push 进 live 消息流,与 banner 双显示同一段文案。error 行的使命是"事后可追溯"。
   *
   * **发送 local-db:session:error-persisted 脏信号**:对于已加载历史(historyLoaded=true)
   * 但当前不在流式中的后台会话,renderer 收到信号后将 historyLoaded 置 false,
   * 下次用户打开该会话时 ensureInitialMessages 从 DB 重拉,error 行正常浮现。
   * payload 含 persistId,让 live 横幅与持久化行绑定同一 id。
   *
   * 先 flushAssistantBlock:error 是 turn 终结边界,在飞 assistant 文本必须先落库,
   * 否则 error 行会排在它产出的正文之前(时序错乱),与 tool_use / interaction 边界
   * 的 flush 语义对齐。本函数在 register.ts 里于 flushAssistantBlock + flushOrphanToolResults
   * 之后调用(保证 orphan tool_result 排在 error 行之前);agentMeta 显式透传,
   * 兜底"失败轮只有 error 边界携带 SDK uuid"场景的 rewind/fork 锚点(greptile P1)。
   *
   * persistId 可在广播前经 reserveTurnErrorPersistId 预留(O(1),不 flush、不写库);
   * 真正写库仍必须保持在广播后。用户若在落库前点关闭/重试,dismiss-error 会先等
   * whenTurnErrorPersisted(等到写入、跳过或释放,不以墙钟超时当作已落库)再按同一
   * id 标记 ignored。
   *
   * content 存结构化 { message, reason?, sdkError?, toolLoop? }:reason 是 maker-core 的稳定
   * key('empty-response' / 'turn-failed' 等),renderer 渲染时按它走 i18n(规则 18),
   * message 是给非 renderer 消费方(IM / orca / 旧版本客户端)的兜底文案。
   */
  function turnErrorDedupKey(
    sessionId: string,
    message: string,
    agentMeta: AgentMeta | null,
  ): { dedupKey: string; hasTurnIdentity: boolean } {
    const turnDedupId =
      _turnDedupIdBySession.get(sessionId) ?? _savedTurnDedupIdForDeferred.get(sessionId) ?? null;
    const turnId = agentMeta?.requestId ?? agentMeta?.uuid ?? null;
    const messageKey = message.slice(0, 100);
    return {
      dedupKey: `${sessionId}:${turnId ?? (turnDedupId ? `turn:${turnDedupId}:${messageKey}` : `message:${messageKey}`)}`,
      hasTurnIdentity: turnId !== null || turnDedupId !== null,
    };
  }

  function claimTurnErrorDedup(
    sessionId: string,
    message: string,
    agentMeta: AgentMeta | null,
    capturedAt: number,
  ): boolean {
    const { dedupKey, hasTurnIdentity } = turnErrorDedupKey(sessionId, message, agentMeta);
    const last = _recentErrorPersistKeys.get(dedupKey);
    if (
      last !== undefined &&
      (hasTurnIdentity || capturedAt - last.capturedAt < DEDUP_WINDOW_MS_MESSAGE)
    ) {
      return false;
    }
    _recentErrorPersistKeys.set(dedupKey, { capturedAt });
    return true;
  }

  function rememberTurnErrorPersistId(
    sessionId: string,
    message: string,
    agentMeta: AgentMeta | null,
    persistId: string,
  ): void {
    const { dedupKey } = turnErrorDedupKey(sessionId, message, agentMeta);
    const last = _recentErrorPersistKeys.get(dedupKey);
    if (last) {
      last.persistId = persistId;
      return;
    }
    _recentErrorPersistKeys.set(dedupKey, { capturedAt: Date.now(), persistId });
  }

  function lookupTurnErrorPersistId(
    sessionId: string,
    message: string,
    agentMeta: AgentMeta | null,
  ): string | undefined {
    const { dedupKey } = turnErrorDedupKey(sessionId, message, agentMeta);
    return _recentErrorPersistKeys.get(dedupKey)?.persistId;
  }

  /**
   * 广播前预留 error 行 clientId。只做 dedup + createId + 登记 waiter,不 flush、不写库。
   * 随后必须调用 onTurnErrorEvent(..., persistId) 或 releaseReservedTurnErrorPersistId。
   */
  function reserveTurnErrorPersistId(
    sessionId: string,
    data:
      | {
          message?: unknown;
          reason?: unknown;
          sdkError?: unknown;
          toolLoop?: unknown;
          outputLimit?: unknown;
          reconnectHandoff?: unknown;
        }
      | null
      | undefined,
    agentMeta: AgentMeta | null = null,
  ): string | undefined {
    const message = typeof data?.message === 'string' ? redactSensitiveText(data.message) : '';
    if (!message) return undefined;
    if (!claimTurnErrorDedup(sessionId, message, agentMeta, Date.now())) return undefined;
    const persistId = createId();
    rememberTurnErrorPersistId(sessionId, message, agentMeta, persistId);
    _reservedTurnErrorPersistIds.add(turnErrorPersistKey(sessionId, persistId));
    createTurnErrorWaiter(sessionId, persistId);
    return persistId;
  }

  /** 预留后决定不写库时解开 waiter,并标记已消费以免同一 id 再写一次。 */
  function releaseReservedTurnErrorPersistId(sessionId: string, persistId: string): void {
    const key = turnErrorPersistKey(sessionId, persistId);
    _reservedTurnErrorPersistIds.delete(key);
    _consumedTurnErrorPersistIds.add(key);
    resolveTurnErrorWaiter(sessionId, persistId);
  }

  /**
   * dismiss-error 在写库完成前点关闭时,先等这条预留 id 落库(或被释放)。
   * 没有 waiter(已写完/从未预留)立即返回。有 waiter 就必须等到写入、owner-scope
   * 跳过或 release —— 不能墙钟超时后按「已落库」去查询,否则会 NOT_FOUND,迟到的
   * 写入留下未忽略行,重启又弹出同一张卡。会话清理只解开尚未入队的预留 waiter;
   * 已入队的等到 writeChain finally。
   */
  function whenTurnErrorPersisted(sessionId: string, persistId: string): Promise<void> {
    const waiter = _turnErrorPersistWaiters.get(turnErrorPersistKey(sessionId, persistId));
    if (!waiter) return Promise.resolve();
    return waiter.promise;
  }

  function onTurnErrorEvent(
    sessionId: string,
    data: TurnErrorData | null | undefined,
    agentMeta: AgentMeta | null = null,
    reservedPersistId?: string,
  ): string | undefined {
    const message = typeof data?.message === 'string' ? redactSensitiveText(data.message) : '';
    if (!message) return undefined;
    const capturedAt = Date.now();
    const recordedTurnStartedAt =
      _turnStartedAtBySession.get(sessionId) ?? _savedTurnStartedAtForDeferred.get(sessionId);
    const turnStartedAtSnapshot = recordedTurnStartedAt ?? capturedAt;

    let persistId: string;
    if (reservedPersistId) {
      const key = turnErrorPersistKey(sessionId, reservedPersistId);
      if (_consumedTurnErrorPersistIds.has(key) || !_reservedTurnErrorPersistIds.has(key)) {
        return reservedPersistId;
      }
      _reservedTurnErrorPersistIds.delete(key);
      _consumedTurnErrorPersistIds.add(key);
      persistId = reservedPersistId;
    } else {
      // 多窗 dedup:防止多个 BrowserWindow 各自触发 persistTurnErrorDeferred 导致重复 error 行。
      // 优先用 agentMeta.requestId/uuid 作 turn 级 key(唯一,不同 turn 不误 dedup);
      // 无 agentMeta 时优先使用 register 记录的 turnDedupId,最后才回退 message 短窗口。
      // Electron main 单线程:claim + createId + remember 在同一次调用里完成,输家
      // 再进来时 lookup 一定能拿到赢家的 persistId,不必另造 pending-dismiss。
      if (!claimTurnErrorDedup(sessionId, message, agentMeta, capturedAt)) {
        return lookupTurnErrorPersistId(sessionId, message, agentMeta);
      }
      persistId = createId();
      rememberTurnErrorPersistId(sessionId, message, agentMeta, persistId);
      _consumedTurnErrorPersistIds.add(turnErrorPersistKey(sessionId, persistId));
      createTurnErrorWaiter(sessionId, persistId);
    }

    // 同步捕获当前时刻作为上界，防止异步写入延迟时 latestMessageCreatedAt
    // 取到 /clear 之后的新消息时间戳，导致 error 行出现在清空后的会话里。
    // 同步捕获 turn 开始时刻，防止 enqueueWrite 异步回调执行时 register.ts 已调
    // resetTurnPersistState 删掉 _turnStartedAtBySession 条目，导致 /clear 竞态 cap 失效。
    // 与 capturedAt / blockCreatedAt 同样在入队前同步取值，让 async 回调拿到的是快照。
    // 主路径：_turnStartedAtBySession 在同步阶段（入队前）取值。
    // deferred 路径：register.ts 在 isRemoteAuthRetry=true 时调用 saveTurnStartedAtForDeferred，
    // 在 resetTurnPersistState 清掉主 Map 之前保留一份；此处优先取保留值，防 /clear 竞态 cap 失效。
    // 在 flush 前取 block.createdAt 作为 turn 开始时间戳。
    // 有 block 时：error 行用 blockCreatedAt + 1 确保时间戳严格晚于 assistant 行。
    //   desktop 按 (createdAt, rowid) 排序，同 createdAt 可靠；但 mobile 排序无
    //   rowid tie-breaker，同 createdAt 时依赖 server 响应原始顺序，不可控，+1ms 消除歧义。
    //   /clear 语义不受影响：blockCreatedAt 在 /clear 之前产生，+1 仍满足 error.createdAt <= clearedAt。
    // 无 block 时：enqueueWrite 内异步查最新消息时间戳（=本轮最后入库时间），
    //   避免 Date.now() 落在 /clear 之后导致 error 行在清空后的历史中浮现。
    const blockCreatedAt = assistantBlocks.get(sessionId)?.createdAt;
    flushAssistantBlock(sessionId, agentMeta);
    enqueueTurnErrorRow(sessionId, persistId, {
      content: buildTurnErrorContent(sessionId, data, message),
      agentMeta: agentMeta ?? lastAgentMetaBySession.get(sessionId) ?? null,
      agentKind: getSessionDbAgentKind(sessionId) ?? undefined,
      orderedAt: capturedAt,
      turnStartedAt: turnStartedAtSnapshot,
      blockCreatedAt,
    });
    notePersistedMessage(sessionId, 'error', persistId);
    return persistId;
  }

  /** 在入队前同步捕获错误内容及适用于该原因的诊断字段。 */
  function buildTurnErrorContent(
    sessionId: string,
    data: TurnErrorData | null | undefined,
    message: string,
  ): Record<string, unknown> {
    const content: Record<string, unknown> = { message };
    if (typeof data?.reason === 'string' && data.reason) content.reason = data.reason;
    if (typeof data?.sdkError === 'string' && data.sdkError) {
      content.sdkError = redactSensitiveText(data.sdkError);
    }
    if (data?.reason === 'codex_reconnect_stalled' && (data.reconnectHandoff === 'disabled' || data.reconnectHandoff === 'exhausted')) {
      content.reconnectHandoff = data.reconnectHandoff;
    }
    Object.assign(content, snapshotTurnStallDiagnostics(data));
    const toolLoop = parseToolLoopErrorDetails(data?.toolLoop);
    const outputLimit = parseOutputLimitDetails(data?.outputLimit);
    if (toolLoop) content.toolLoop = toolLoop satisfies ToolLoopErrorDetails;
    if (outputLimit) content.outputLimit = outputLimit satisfies OutputLimitDetails;
    // 错误来源 provider 的**同步**快照(session-provider-store 内存态):错误分类必须
    // 绑定到错误发生时的 provider —— session.providerId 可在任务中途切换并持久化,
    // 恢复历史错误时用它会把别家 provider 的 insufficient_quota 误判成 Cindy AI 余额
    // 不足(或反向丢失充值入口)。在入队前取值,写队列延迟消费不影响快照语义。
    // null(未显式选择,走默认路由)时不写字段:来源不明确的错误行,读侧一律不启用
    // 余额分类(fail-closed),与 live 路径「显式 providerId 才分类」同一判据。
    const providerIdAtError = getSessionProvider(sessionId);
    if (providerIdAtError) content.providerId = providerIdAtError;
    return content;
  }

  /** 入队写一条 error 行。除 blockCreatedAt 外的字段都是调用方在入队前同步取好的快照。 */
  function enqueueTurnErrorRow(
    sessionId: string,
    persistId: string,
    row: {
      content: Record<string, unknown>;
      agentMeta: AgentMeta | null;
      agentKind: 'cc' | 'codex' | 'pi' | 'acp' | undefined;
      /** 行的排序时间上界(通常是错误到达的时刻)。 */
      orderedAt: number;
      turnStartedAt: number;
      blockCreatedAt?: number;
    },
  ): void {
    const {
      content,
      agentMeta: meta,
      agentKind: dbAgentKindSnapshot,
      orderedAt,
      turnStartedAt,
      blockCreatedAt,
    } = row;
    enqueueTurnErrorWrite(sessionId, persistId, async (ownerScope) => {
      // 两个分支统一 +1：保证 error.createdAt 严格晚于本轮所有已入库行。
      // 注意：register.ts 在 flushAssistantBlock 之后调本函数，blockCreatedAt
      // 在生产路径恒为 undefined（block 已 delete）；latestMessageCreatedAt
      // 返回本轮最后入库行的 createdAt，与 error 行同值会让 mobile 排序不可控
      // （mobile 无 rowid tie-breaker，同 createdAt 依赖 server 响应原始顺序）。
      // 统一 +1 确保 error 行始终排在本轮所有正文/工具行之后。
      // Math.min(..., orderedAt)：把异步查询结果的上界锁定在 onTurnErrorEvent 调用时刻(延后补落时是错误
      // 实际发生的时刻)，防止写队列延迟消费时（用户已 /clear 或发了新消息）取到之后的时间戳，
      // 使 error.createdAt > clearedAt 从而出现在清空后的新会话历史里，或排到用户新消息之后。
      const rawLatestTs =
        blockCreatedAt != null ? blockCreatedAt : await latestMessageCreatedAt(sessionId);
      const latestTs = rawLatestTs != null ? Math.min(rawLatestTs, orderedAt) : orderedAt;
      // /clear 边界 cap:防止 pre-clear 旧 turn 的 error 行在清空后的新会话中浮现。
      // 用 turnStartedAt（入队前同步捕获，不受 resetTurnPersistState 影响）
      // 判定 "stale pre-clear turn"，而非 rawLatestTs（异步查询，write queue 延迟消费时可能返回
      // post-clear 新消息时间戳，导致误判竞态：旧 turn error 在 /clear 后且用户已发新消息后才入队，
      // rawLatestTs > clearBoundary → 跳过 cap → error.createdAt > clearedAt → 串入新会话）。
      // turnStartedAt <= clearBoundary：turn 在 /clear 之前启动 → stale → cap。
      // turnStartedAt > clearBoundary：turn 在 /clear 之后启动 → 新 turn → 不 cap。
      // 无 noteTurnStarted：回退到 capturedAt 作保守锚，行为等价于
      //   "error 事件到达时刻" 作 stale 判定（边缘 case，如 status:isRunning=true 未发的 agent）。
      const clearBoundary = clearBoundaryBySession.get(sessionId);
      const createdAt =
        clearBoundary != null && turnStartedAt <= clearBoundary
          ? Math.min(latestTs + 1, clearBoundary)
          : latestTs + 1;
      await createDbMessage(
        sessionId,
        {
          clientId: persistId,
          role: 'error',
          content,
          agentMeta: meta,
          agentKind: dbAgentKindSnapshot,
          createdAt,
        },
        { shouldBroadcast: () => false },
      );
      if (!isOwnerScopeCurrent(ownerScope)) return;
      deps.onErrorPersisted(sessionId, persistId, ownerScope);
    });
  }

  /**
   * 延后补落的 error 行(供应商组换电脑期间先暂存，provider-group/heldTurnErrors.ts)：错误发生那一刻取好写库要用的
   * 一切——内容(含错误来源 provider)、agentMeta、agentKind、turn 开始时刻与出错时刻。
   *
   * 补落发生在之后任意时刻：那时任务可能已开始新的一轮(用户中途接手)，旧会话也可能已在交接时关闭、按会话的
   * 持久化状态已清空，所以补落不能再读任何按会话的「当前一轮」状态。
   */

  /** 在失败那一轮里(错误到达时)同步调用，取好补落要用的 error 行；没有错误文案时返回 null。 */
  function captureDeferredTurnError(
    sessionId: string,
    data: TurnErrorData | null | undefined,
    agentMeta: AgentMeta | null = null,
  ): DeferredTurnErrorRow | null {
    const message = typeof data?.message === 'string' ? redactSensitiveText(data.message) : '';
    if (!message) return null;
    const occurredAt = Date.now();
    return {
      content: buildTurnErrorContent(sessionId, data, message),
      agentMeta: agentMeta ?? lastAgentMetaBySession.get(sessionId) ?? null,
      agentKind: getSessionDbAgentKind(sessionId) ?? undefined,
      turnStartedAt:
        _turnStartedAtBySession.get(sessionId) ??
        _savedTurnStartedAtForDeferred.get(sessionId) ??
        occurredAt,
      occurredAt,
    };
  }

  /**
   * 补落 `captureDeferredTurnError` 取好的 error 行：只写这一行，不碰补落时正在进行的那一轮——不 flush 在飞正文
   * (失败那一轮的正文在终态边界已经落库)、不占用去重键(当前一轮同样的错误照常落库)、不改相邻行记录。
   * 行按出错的时刻排序：用户在这期间发的新消息仍排在它后面。返回行 id。
   */
  function persistDeferredTurnError(sessionId: string, row: DeferredTurnErrorRow): string {
    const persistId = createId();
    enqueueTurnErrorRow(sessionId, persistId, {
      content: row.content,
      agentMeta: row.agentMeta,
      agentKind: row.agentKind,
      orderedAt: Math.min(row.occurredAt, Date.now()),
      turnStartedAt: row.turnStartedAt,
    });
    return persistId;
  }

  /** session 关闭时清掉该会话所有 per-session 持久化状态,避免 Map 泄漏 / 跨会话串状态。 */
  /**
   * 回收按-turn 的计划行引用。逻辑 turn 真正结束(非 continuation boundary 的
   * done / 终止 error 之后)与会话清理时调用——只有到那时跨段引用才不再需要。
   */
  function clearCodexPlanRowsForSession(sessionId: string): void {
    codexPlanRowByTurnToolUseId.delete(sessionId);
  }

  function clearSessionPersistState(sessionId: string): void {
    samplingRuntimeIds.delete(sessionId);
    assistantItemPersistIds.delete(sessionId);
    pendingSamplingItems.delete(sessionId);
    clearSessionThinkingSnapshots(sessionId);
    clearCodexPlanRowsForSession(sessionId);
    assistantBlocks.delete(sessionId);
    sealedAssistantLateFinalBySession.delete(sessionId);
    backgroundTurnPersistStatesBySession.delete(sessionId);
    lastAgentMetaBySession.delete(sessionId);
    knownToolUseIdsBySession.delete(sessionId);
    toolUseCreatedAtBySession.delete(sessionId);
    toolUseInfoBySession.delete(sessionId);
    updatableToolUsePersistIdBySession.delete(sessionId);
    clearAgentTaskPersistState(sessionId);
    clearHostMcpPresentationReceipts(sessionId);
    toolResultIdByToolUseId.delete(sessionId);
    pendingFullTextByToolUseId.delete(sessionId);
    toolResultContentByClientId.delete(sessionId);
    lastPersistedMsgBySession.delete(sessionId);
    lastBoundaryFlushedAssistantBySession.delete(sessionId);
    lastAssistantPersistIdBySession.delete(sessionId);
    lastTopLevelAssistantPersistIdBySession.delete(sessionId);
    clearPluginProgressState(sessionId);
    lastAssistantTranscriptUuidBySession.delete(sessionId);
    finalizedInteractionPersistIdsBySession.delete(sessionId);
    dbAgentKindBySession.delete(sessionId);
    _turnStartedAtBySession.delete(sessionId);
    _turnAttemptTokenBySession.delete(sessionId);
    _turnDedupIdBySession.delete(sessionId);
    _savedTurnStartedAtForDeferred.delete(sessionId);
    _savedTurnDedupIdForDeferred.delete(sessionId);
    // dedup 守卫:清本 session 相关的所有 key(前缀 `${sessionId}:`)
    for (const key of _recentErrorPersistKeys.keys()) {
      if (key.startsWith(`${sessionId}:`)) _recentErrorPersistKeys.delete(key);
    }
    dropSessionTurnErrorReservations(sessionId);
  }
  return {
    retryFailedWrites,
    hasFailedWrites: () => failedWrites.length > 0,
    redactToolInputForUntrustedBoundary,
    getAssistantSamplingRuntimeId,
    flushAssistantSamplingMetadata,
    onAssistantSamplingAccepted,
    onAssistantAttemptFailure,
    clearSessionThinkingSnapshots,
    getSessionThinkingSnapshots,
    getSessionTextSnapshot,
    noteSessionClearBoundary,
    backgroundTurnPredatesSessionClear,
    noteSessionAgentKind,
    getSessionDbAgentKind,
    noteTurnStarted,
    saveTurnStartedAtForDeferred,
    noteAgentMeta,
    getLastAssistantTranscriptUuid,
    setLastAssistantTranscriptUuid,
    consumeLastAssistantPersistId,
    consumeLastTopLevelAssistantPersistId,
    markAssistantTurnCompleted,
    markAssistantTurnFailed,
    isSuccessfulCodexDoneEventData,
    isSuccessfulClaudeDoneEventData,
    markAutoResumeOutcome,
    enqueueDurableWrite,
    drainPersistQueue,
    getHistoryToolName,
    onAgentTaskUpdateEvent,
    preserveTurnPersistStateForBackground,
    onToolUseEvent,
    persistCodexPlanOnDone,
    persistCodexPlanOnTerminalError,
    persistSessionPlanOnDone,
    persistSessionPlanOnTurnEnd,
    persistSessionPlanOnTerminalError,
    prepareSyntheticToolEventForBroadcast,
    onThinkingEvent,
    onToolResultEvent,
    persistToolProcessMedia,
    onToolResultFullEvent,
    onInteractionMessage,
    onInteractionResolved,
    flushOrphanToolResults,
    resetTurnPersistState,
    onStandaloneTextEvent,
    onAssistantTextEvent,
    promotePluginProgress,
    flushAssistantBlock,
    sealAssistantBlockForLateFinal,
    reserveTurnErrorPersistId,
    releaseReservedTurnErrorPersistId,
    whenTurnErrorPersisted,
    onTurnErrorEvent,
    captureDeferredTurnError,
    persistDeferredTurnError,
    clearCodexPlanRowsForSession,
    clearSessionPersistState,
  };
}
