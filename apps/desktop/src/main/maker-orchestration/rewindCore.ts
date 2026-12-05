/**
 * rewind-session：消息级 Rewind 业务函数。
 *
 * Stage 2 C2 重构后:SDK 调用全部走 maker-core 的 Session.previewRewindFiles /
 * commitRewindFiles。本文件只剩业务编排:
 *   - Claude: 反向找 prior assistant uuid (跳 subagent / 跳 rewinded);找不到时
 *     只回滚文件并换全新原生会话,目标之前保留的历史作为交接带过去
 *   - Codex: 计算 target 之后要裁掉的完整 user turn 数与原生 turn 边界，交给
 *     maker-core(thread/rollback;不可用时按边界 fork,第一轮换空线程)
 *   - SQLite 事务 (messages.rewind_at + sessions reset tokens + bump userSendAt)
 *
 * Claude 三件套 (resume + resumeSessionAt + forkSession) 重启逻辑封装在
 * ClaudeCodeAgent 内部。Codex 的回退会立即更新 app-server 上下文。
 *
 * 关键 uuid 拆解 (与重构前一致):
 *   - resumeSessionAt 锚点 = **prior assistant uuid** (SDK 类型注释:
 *     "should be from SDKAssistantMessage.uuid")。从 messages 表反向查。
 *   - rewindFiles(userUuid, ...) → preview dryRun 取文件清单;
 *     commit dryRun:false 立即文件回滚。
 *     user uuid 缺失 (老消息) → preview 走 Empty, commit 跳过文件回滚交
 *     forkSession=true 兜底 (功能不残)。
 *   - Codex 没有 message uuid / file checkpoint，preview 永远是 Empty，commit 用
 *     tailTurnsToDrop + 原生边界交给 maker-core。
 */

import { and, asc, desc, eq, getTableColumns, gt, gte, isNull, lt, or, sql } from 'drizzle-orm';
import { createId } from '@paralleldrive/cuid2';

import { getDbClient } from '../localDb/client/current';
import { scheduleNativeHistoryBackupCleanup } from '../remote-agent/controller/nativeHistoryBackup.js';
import { assertTaskActionCurrent, runTaskActionRewindBoundary } from '../maker-ipc/taskActionAuthorization.js';
import { sessions, messages } from '../localDb/schema';
import { sessionToCamel } from '../localDb/mapper';
import { LAST_USER_TURN_FROM_AUTOMATION_SQL } from '../localDb/sessionQueries.js';
import type { listMessagesForAgentHandoff as ListMessagesForAgentHandoffFn } from '../localDb/agentHandoffHistory.js';
import type { MessageDeletedPayload } from '../localDb/ipc/messages.js';
import {
  captureDataOwnerBroadcastScope,
  isDataOwnerBroadcastScopeCurrent,
  type DataOwnerBroadcastScope,
} from '../device-link/broadcast-tap.js';
import type { RewindCommitArgs } from '../localDb/client/tx/types';
import type { AgentKind, Maker } from '@cindy/maker-core';
import { syncBackgroundCommandWork } from '../maker-host/claude-background-command-work-sync.js';
import { buildHandoff, extractPlainText } from '../maker-ipc/agentHandoff.js';
import { readGitSafetySettings } from '../maker-host/git-safety-settings-store.js';
import { ownerScopedUserDataPath } from '../appSessionState';
import { SnapshotAttemptStore } from '../git-snapshot/snapshotAttemptStore';
import type { Session } from '../../renderer/lib/ccAgent.types';
import type { RewindFilesResult } from '@cindy/maker-core';

import { isEditableVisibleUserRow } from '../../shared/interruptedTurn.js';
import { createLogger } from '../logger';
import { recomputePrRefsForSession } from '../git-context/prRefsStore.js';
import { isCodexNativeThreadStart, resolveCodexForkEventTimestamp, resolveCodexTurnAnchor } from './codexNativeBoundary.js';
import {
  buildCodexFileRewindPlan,
  CodexFileRewindPlanError,
  type CodexFileRestorePlan,
  type CodexRewindPlan,
  type CodexRewindSavepoint,
  type CodexRewindUserMessage,
} from '../git-snapshot/codexFileRewindPlanner';
import {
  executeCodexFileRewindPlanWithThreadRollback,
} from '../git-snapshot/codexFileRewindExecutor';
import {
  executeCodexFileRestorePlanWithThreadRollback,
} from '../git-snapshot/codexFileRestoreExecutor';
import { enqueueGitRepoWrite } from '../git-snapshot/gitRepoWriteQueue';
import {
  chunkPathspecArgs,
  getCurrentBranch,
  getHead,
  listShadowSavepoints,
  listSnapshots,
  listUnprotectedPaths,
  writeWorktreeTreeForPaths,
  type SnapshotEntry,
} from '../git-snapshot/gitSnapshotService';
import { detectCwd } from '../worktree/WorktreeManager.js';
import { gitExec } from '../worktree/gitExec';
import { readBoundClaudeConfigDir } from '../subscription-accounts/store.js';
import {
  loadClaudeTranscriptAnchorIndex,
  parseClaudeAgentMeta,
  resolveClaudeRewindAssistantEntry,
} from './claudeTranscriptAnchors';

const log = createLogger('maker-orchestration/rewind');
const messageRowid = sql<number>`rowid`;

/** rewind 内部错误码——由 IPC 层 catch 后映射为 IPC 错误码透传给 renderer。 */
export type RewindErrorCode =
  | 'SESSION_NOT_FOUND'
  | 'MESSAGE_NOT_FOUND'
  | 'NOT_USER_MESSAGE'
  | 'NO_PRIOR_ASSISTANT'
  | 'SESSION_RUNNING'
  | 'NO_LIVE_QUERY'
  | 'REWIND_GIT_CONFLICT'
  | 'REWIND_GIT_FAILED'
  | 'REWIND_UNSUPPORTED_HISTORY'
  | 'REWIND_TARGET_NOT_LATEST';

function rewindError(code: RewindErrorCode, message: string): Error {
  const err = new Error(message);
  (err as { code?: string }).code = code;
  return err;
}

function activeSdkSessionId(value: string | undefined): string | undefined {
  return value && value !== '<pending>' ? value : undefined;
}

/**
 * edit-last-message: main 侧权威校验——target 之后是否存在更新的**可见** user
 * 消息((createdAt, rowid) 严格大于 target,跳过已软删行)。renderer 的
 * isLastUserMessage 判定基于已加载切片,且从校验到 IPC 落地存在 TOCTOU 窗口
 * (自动化任务 / goal runner / 第二控制端可能在间隙追加新 user 消息);这里在
 * SDK 副作用之前查一次做快速失败(整体未发生,renderer 保持编辑态可重试);
 * 最终断言由 rewind.commit 事务在软删同一临界区内完成(worker 单线程同步
 * 执行,见 commitRewindAtMessage 段 2),校验与软删真正原子。仅
 * requireLatestUser(编辑重发)路径启用,普通 Rewind 保持
 * "可回到任意历史消息"语义不受影响。
 */
async function targetHasNewerVisibleUserMessage(
  sessionId: string,
  target: { createdAt: number; rowid: number },
): Promise<boolean> {
  const db = getDbClient().drizzle;
  const newer = await db
    .select({
      rowid: messageRowid,
      clientId: messages.clientId,
      content: messages.content,
      agentMeta: messages.agentMeta,
    })
    .from(messages)
    .where(
      and(
        eq(messages.sessionId, sessionId),
        eq(messages.role, 'user'),
        isNull(messages.rewindAt),
        or(
          gt(messages.createdAt, target.createdAt),
          and(eq(messages.createdAt, target.createdAt), gt(messageRowid, target.rowid)),
        ),
      ),
    );
  return newer.some((row) =>
    isEditableVisibleUserRow({
      role: 'user',
      clientId: row.clientId,
      content: row.content,
      agentMeta: row.agentMeta,
    }),
  );
}

function findDbPreserveMessageUuidForClaudeAnchor(
  visibleAssistants: Array<{ agentMeta: string | null }>,
  anchor: { uuid: string; requestId?: string } | undefined,
): string | undefined {
  if (!anchor) return undefined;
  for (let i = visibleAssistants.length - 1; i >= 0; i--) {
    const meta = parseClaudeAgentMeta(visibleAssistants[i].agentMeta);
    if (meta.uuid === anchor.uuid) return meta.uuid;
    if (anchor.requestId && meta.requestId === anchor.requestId && meta.uuid) {
      return meta.uuid;
    }
  }
  return anchor.uuid;
}

/**
 * 共享前置：校验 session live、非 running、target 是 user 消息。
 * Claude 反向找 prior assistant SDK uuid；Codex 计算要裁掉的 tail turn 数。
 */
interface RewindContext {
  /** 不可为 null：前置校验通过后必有 LiveSession entry。 */
  // 业务函数自己读 isRunning / 拿 query；这里只暴露 sessionId 之类的元数据
  targetCreatedAt: number;
  /** target 行的 rowid(同 createdAt 时的次序键);Codex 原生边界查询用。 */
  targetRowid: number;
  targetMessageId: string;
  targetClientId: string;
  /** 当前 agent kind；Claude checkpoint、Codex/Pi rollback 与 ACP 交接重建机制不同。 */
  agentKind: 'claude-code' | 'codex' | 'pi' | 'acp';
  /** ACP 离线回退时仍需用工作目录定位本机 Git 保存点链。 */
  workDir?: string;
  remoteHostId?: string | null;
  /**
   * prior assistant uuid——Claude SDK resumeSessionAt 用。Claude 缺省表示目标之前没有
   * 可续接的回复(首条消息、之前的轮次都被停掉等),改为换全新原生会话。
   */
  assistantUuid?: string;
  /** target user 消息的 SDK uuid——仅 preview 的 rewindFiles dryRun 用，老消息可能 NULL。 */
  userUuid?: string;
  /** Codex thread/rollback 或 Pi fork(entryId) 从尾部裁剪的完整 turn 数。 */
  tailTurnsToDrop?: number;
  queuedBatchMessages?: RewindBatchMessage[];
  codexUserMessages?: CodexRewindUserMessage[];
  /** DB 事务保留用 uuid；旧数据里可能是 synthetic block uuid，和 SDK anchor 不同。 */
  preserveMessageUuid?: string;
  /**
   * Claude Code 在另一台电脑运行：那台没有原生文件检查点，文件用本机保存点链回退(与 Codex /
   * Pi 同一套)，对话只在那台截断。本机 Claude Code 任务不设。
   */
  savepointRewind?: true;
  /**
   * Claude 任务当前没有活动会话也没有原生会话 id(上一次无续接点的回退已关闭会话,下次发送
   * 才会开新会话)。此时没有文件检查点可用,只裁剪对话。
   */
  detached?: true;
}

export interface RewindBatchMessage {
  clientId: string;
  content: string;
}
export type RewindPreviewResult = RewindFilesResult & { queuedBatchMessages?: RewindBatchMessage[] };

function readQueuedBatchHead(agentMeta: string | null): string | undefined {
  try {
    const value: unknown = JSON.parse(agentMeta ?? 'null')?.queuedBatchHeadClientId;
    return typeof value === 'string' && value.length > 0 ? value : undefined;
  } catch { return undefined; }
}

function batchVisibleContent(content: string): string {
  try { return extractPlainText(JSON.parse(content)); }
  catch { return extractPlainText(content); }
}

/** target 及其之后仍可见的 user 消息(按时间线)；不含 target 时说明它已不在当前时间线。 */
async function loadTailUserTurns(
  sessionId: string,
  target: { rowid: number; createdAt: number },
): Promise<Array<{ rowid: number; clientId: string; createdAt: number }>> {
  const db = getDbClient().drizzle;
  const rows = await db
    .select({
      rowid: messageRowid,
      id: messages.id,
      clientId: messages.clientId,
      createdAt: messages.createdAt,
      agentMeta: messages.agentMeta,
    })
    .from(messages)
    .where(
      and(
        eq(messages.sessionId, sessionId),
        eq(messages.role, 'user'),
        or(
          gt(messages.createdAt, target.createdAt),
          and(eq(messages.createdAt, target.createdAt), gte(messageRowid, target.rowid)),
        ),
        isNull(messages.rewindAt),
      ),
    )
    .orderBy(asc(messages.createdAt), asc(messageRowid));
  // Only the new explicit batch marker affects counting. Existing steer rows
  // and legacy rows intentionally keep their previous behavior. Codex steer
  // rewind turn accounting is tracked separately in #15286.
  const countedBatches = new Set<string>();
  return rows.flatMap(row => {
    const head = readQueuedBatchHead(row.agentMeta);
    if (!head) return [row];
    if (countedBatches.has(head)) return [];
    countedBatches.add(head);
    // Deleting the visible head alone must not erase the surviving native turn.
    // Keep its original clientId for the file savepoint lookup.
    return [{ ...row, clientId: head }];
  });
}


export interface RewindOrchestratorPorts {
  getMaker(): Pick<Maker, 'getSession' | 'getSessionMeta' | 'closeSession'>;
  withRehydrateCloseSuppressed<T>(sessionId: string, fn: () => Promise<T>): Promise<T>;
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
  listMessagesForAgentHandoff: typeof ListMessagesForAgentHandoffFn;
  setLastAssistantTranscriptUuid(sessionId: string, uuid: string | undefined): void;
  broadcastMessagesDeleted(payload: MessageDeletedPayload, scope: DataOwnerBroadcastScope): void;
  broadcastSessionPatched(
    sessionId: string,
    patch: { lastUserTurnFromAutomation: boolean },
    scope: DataOwnerBroadcastScope,
  ): void;
}

export interface RewindCommitOptions {
  assertWriteAllowed?: () => void;
  requireLatestUser?: boolean;
  allowFileRestore?: boolean;
  ownerScope?: DataOwnerBroadcastScope;
  /** Echo of the displayed batch members; old controllers fail closed. */
  confirmedBatchClientIds?: readonly string[];
}

export function createRewindOrchestrator(ports: RewindOrchestratorPorts) {
  const {
    getMaker,
    withRehydrateCloseSuppressed,
    resolveHandoffWindow,
    listMessagesForAgentHandoff,
    setLastAssistantTranscriptUuid,
    broadcastMessagesDeleted,
    broadcastSessionPatched,
  } = ports;

async function loadRewindContext(
  sessionId: string,
  clientId: string,
  opts?: { requireLatestUser?: boolean },
): Promise<RewindContext> {
  const db = getDbClient().drizzle;

  // 1. session live 校验 + running 守卫 (改走 maker.getSession, 重构前是 agentManager.getLiveSession)
  const maker = getMaker();
  const makerSession = maker.getSession(sessionId);
  let detached = false;
  let detachedRow: {
    agentKind: string | null;
    sdkSessionId: string | null;
    workingDir: string | null;
    remoteHostId: string | null;
  } | undefined;
  if (!makerSession) {
    // session 不在内存中:app 刚启动 / 这条 session 还没在新链路激活过。
    // 例外:
    // 1) Claude 任务上一次回退没有续接点,已关闭会话并清掉原生会话 id——没有原生
    //    会话可回滚,继续回退只需要裁剪对话,不必先发一条无关消息把会话叫起来。
    // 2) ACP 插件引擎没有原生回滚原语,回退本身就是「本机保存点回退 + 交接重建」,
    //    不依赖活跃的外部 CLI 进程。
    const [row] = await db
      .select({
        agentKind: sessions.agentKind,
        sdkSessionId: sessions.sdkSessionId,
        workingDir: sessions.workingDir,
        remoteHostId: sessions.remoteHostId,
      })
      .from(sessions)
      .where(eq(sessions.id, sessionId))
      .limit(1);
    const detachedClaude = row?.agentKind === 'cc' && !activeSdkSessionId(row.sdkSessionId ?? undefined);
    const detachedAcp = row?.agentKind === 'acp';
    if (!detachedClaude && !detachedAcp) {
      throw rewindError(
        'NO_LIVE_QUERY',
        '任务运行环境未能恢复，无法回退',
      );
    }
    detachedRow = row;
    detached = true;
  }
  if (makerSession?.isTurnRunning()) {
    throw rewindError('SESSION_RUNNING', '会话进行中，无法回滚');
  }
  const agentKind: RewindContext['agentKind'] = makerSession
    ? makerSession.agentKind === 'codex'
      ? 'codex'
      : makerSession.agentKind === 'pi'
        ? 'pi'
        : makerSession.agentKind === 'acp'
          ? 'acp'
          : 'claude-code'
    : detachedRow?.agentKind === 'acp'
      ? 'acp'
      : 'claude-code';

  // 2. 取 target user 消息
  let [target] = await db
    .select({
      rowid: messageRowid,
      id: messages.id,
      clientId: messages.clientId,
      role: messages.role,
      content: messages.content,
      agentMeta: messages.agentMeta,
      createdAt: messages.createdAt,
    })
    .from(messages)
    .where(and(eq(messages.sessionId, sessionId), eq(messages.clientId, clientId)))
    .limit(1);
  if (!target) {
    throw rewindError('MESSAGE_NOT_FOUND', `Message ${clientId} 不存在于 ${sessionId}`);
  }
  if (target.role !== 'user') {
    throw rewindError('NOT_USER_MESSAGE', 'rewind 只能在 user 消息上发起');
  }

  const batchHead = readQueuedBatchHead(target.agentMeta);
  let queuedBatchMessages: RewindBatchMessage[] | undefined;
  if (batchHead) {
    let source: unknown;
    try { source = JSON.parse(target.agentMeta ?? 'null')?.origin?.kind; } catch { /* fail closed */ }
    if (source !== 'session') {
      throw rewindError('REWIND_UNSUPPORTED_HISTORY', 'Rewind to a message before this queued collaboration turn');
    }
    if (opts?.requireLatestUser && batchHead !== target.clientId) {
      throw rewindError('REWIND_TARGET_NOT_LATEST', 'This message was sent in the same turn as earlier messages. Rewind the turn before sending again.');
    }
    const batchRows = await db.select({
      rowid: messageRowid, id: messages.id, clientId: messages.clientId, role: messages.role,
      content: messages.content, agentMeta: messages.agentMeta, createdAt: messages.createdAt,
    }).from(messages).where(and(eq(messages.sessionId, sessionId), eq(messages.role, 'user'),
      isNull(messages.rewindAt),
      sql`CASE WHEN json_valid(${messages.agentMeta}) THEN json_extract(${messages.agentMeta}, '$.queuedBatchHeadClientId') END = ${batchHead}`,
    )).orderBy(asc(messages.createdAt), asc(messageRowid));
    if (batchRows[0]?.clientId !== batchHead || !batchRows.some(row => row.clientId === clientId)) {
      throw rewindError('REWIND_UNSUPPORTED_HISTORY', 'The original queued turn is no longer available for rewind');
    }
    if (batchRows.length > 1) queuedBatchMessages = batchRows.map(row => ({
      clientId: row.clientId, content: batchVisibleContent(row.content),
    }));
    target = batchRows[0];
  }

  // edit-last-message: SDK 副作用之前的第一道 main 侧最新校验(见
  // targetHasNewerVisibleUserMessage 注释)。
  if (opts?.requireLatestUser && (await targetHasNewerVisibleUserMessage(sessionId, target))) {
    throw rewindError(
      'REWIND_TARGET_NOT_LATEST',
      'target 之后已有更新的 user 消息,编辑重发拒绝执行(防止误删新轮次)',
    );
  }

  // session-agent-switch:禁止跨引擎切换边界 rewind。target 之后存在未回滚的
  // agent_switch 行 = target 属于上一个引擎时代——当前引擎的原生会话里没有那些
  // turn 的锚点(Claude 的 assistant uuid / Codex 的 tail turn 计数都会错配),
  // 强行执行要么报错要么错删。v1 每次切换重新交接,不保留切回指针,故直接拒绝。
  // Codex / Pi 还要拦 context_rebuild(原生会话重建):重建后的 live thread 里没有
  // 重建前那些 turn,按 tail turn 数 rollback 或按边界 fork 都对不上目标(#4423
  // review P1)。Claude 路径按 assistant uuid 锚点回退,不在此处拦。
  // context_rebuild 的写入契约是 rewind_at 固定非 NULL(schema.ts),与 fork.ts 的
  // 边界查询一样对它豁免可见性过滤,否则守卫永远不命中(review P2)。
  const boundaryRole =
    agentKind === 'claude-code' || agentKind === 'acp'
      ? and(eq(messages.role, 'agent_switch'), isNull(messages.rewindAt))
      : or(
          and(eq(messages.role, 'agent_switch'), isNull(messages.rewindAt)),
          eq(messages.role, 'context_rebuild'),
        );
  const [boundaryAfterTarget] = await db
    .select({ rowid: messageRowid })
    .from(messages)
    .where(
      and(
        eq(messages.sessionId, sessionId),
        boundaryRole,
        or(
          gt(messages.createdAt, target.createdAt),
          and(eq(messages.createdAt, target.createdAt), gt(messageRowid, target.rowid)),
        ),
      ),
    )
    .limit(1);
  if (boundaryAfterTarget) {
    throw rewindError(
      'REWIND_UNSUPPORTED_HISTORY',
      '目标消息在引擎切换或会话重建边界之前,当前引擎的会话历史无法回滚到那里',
    );
  }

  if (agentKind === 'acp') {
    const tailTurns = await loadTailUserTurns(sessionId, target);
    const targetStillVisible = tailTurns.some((row) => row.rowid === target.rowid);
    if (!targetStillVisible) {
      throw rewindError('MESSAGE_NOT_FOUND', `Message ${clientId} 不在当前 agent turn 时间线`);
    }
    const codexUserMessages = tailTurns.map((row) => ({ clientId: row.clientId, createdAt: row.createdAt }));
    log.debug(
      `[rewind] acp sessionId=${sessionId.slice(0, 8)} clientId=${clientId} target.createdAt=${target.createdAt} tailTurns=${tailTurns.length} detached=${detached}`,
    );
    return {
      targetCreatedAt: target.createdAt,
      targetRowid: target.rowid,
      targetMessageId: target.id,
      targetClientId: target.clientId,
      ...(queuedBatchMessages ? { queuedBatchMessages } : {}),
      agentKind: 'acp',
      codexUserMessages,
      workDir: makerSession?.workDir ?? detachedRow?.workingDir ?? undefined,
      remoteHostId: makerSession?.remoteHostId ?? detachedRow?.remoteHostId ?? null,
      ...(detached ? { detached: true as const } : {}),
    };
  }

  if (agentKind === 'codex' || agentKind === 'pi') {
    const tailTurns = await loadTailUserTurns(sessionId, target);
    const targetStillVisible = tailTurns.some((row) => row.rowid === target.rowid);
    if (!targetStillVisible) {
      throw rewindError('MESSAGE_NOT_FOUND', `Message ${clientId} 不在当前 agent turn 时间线`);
    }
    const codexUserMessages = tailTurns.map((row) => ({ clientId: row.clientId, createdAt: row.createdAt }));
    log.debug(
      `[rewind] ${agentKind} sessionId=${sessionId.slice(0, 8)} clientId=${clientId} target.createdAt=${target.createdAt} tailTurnsToDrop=${tailTurns.length}`,
    );
    return {
      targetCreatedAt: target.createdAt,
      targetRowid: target.rowid,
      targetMessageId: target.id,
      targetClientId: target.clientId,
      ...(queuedBatchMessages ? { queuedBatchMessages } : {}),
      agentKind,
      tailTurnsToDrop: tailTurns.length,
      codexUserMessages,
    };
  }

  // 3. 找 resumeSessionAt 锚点：Claude JSONL 可用时以真实 transcript parent
  //    chain 为准；否则再退回 DB 里仍可见的 assistant 候选。
  // （parentUuid 不为空的是 subagent 的 assistant，不能当 resumeSessionAt 锚点；
  // CD 的 rewindSession 同样过滤 `!I.parent_tool_use_id`）。
  // **跳过 rewind_at 已置位的行**：那些是上一次 rewind 软删的消息，再用它们当
  // 锚点会让 resumeSessionAt 指向一条逻辑上已不存在的 assistant，CLI 找不到。
  const targetMeta = parseClaudeAgentMeta(target.agentMeta);
  const currentSessionMeta = await maker.getSessionMeta(sessionId);
  const sdkSessionId = detached
    ? undefined
    : activeSdkSessionId(makerSession?.sdkSessionId) ??
      activeSdkSessionId(currentSessionMeta?.sdkSessionId) ??
      targetMeta.sdkSessionId;
  const anchorIndex = sdkSessionId && makerSession
    ? await loadClaudeTranscriptAnchorIndex({
        sdkSessionId,
        workingDir: makerSession.workDir,
        claudeConfigDir: readBoundClaudeConfigDir(sdkSessionId),
      }).catch(() => null)
    : null;
  const assistantAnchor = resolveClaudeRewindAssistantEntry(targetMeta.uuid, anchorIndex);
  let assistantUuid = assistantAnchor?.uuid;

  // 只有当前原生会话里的回复才能当续接点:上下文重建(溢出、删除消息、上次无续接点的回退)
  // 与 /clear 都会放弃旧原生会话,而旧回复仍留在可见历史里。context_rebuild 行的
  // rewind_at 恒非空,所以这里不能带可见性过滤。
  const latestRebuild = await getDbClient().queryOne<{ created_at: number | null }>(
    "SELECT MAX(created_at) AS created_at FROM messages WHERE session_id = ? AND role = 'context_rebuild'",
    [sessionId],
  );
  const clearedAt = await rereadSessionClearedAt(sessionId);
  const nativeSessionStartedAt = Math.max(latestRebuild?.created_at ?? 0, clearedAt ?? 0);
  const visibleAssistants = (
    await db
      .select()
      .from(messages)
      .where(
        and(
          eq(messages.sessionId, sessionId),
          eq(messages.role, 'assistant'),
          isNull(messages.rewindAt),
        ),
      )
      .orderBy(asc(messages.createdAt))
  ).filter((row) => row.createdAt > nativeSessionStartedAt);
  let preserveMessageUuid = findDbPreserveMessageUuidForClaudeAnchor(visibleAssistants, assistantAnchor);
  if (!assistantUuid && targetMeta.transcriptParentUuid) {
    for (let i = visibleAssistants.length - 1; i >= 0; i--) {
      const meta = parseClaudeAgentMeta(visibleAssistants[i].agentMeta);
      if (meta.uuid === targetMeta.transcriptParentUuid && !meta.parentUuid) {
        assistantUuid = meta.uuid;
        preserveMessageUuid = meta.uuid;
        break;
      }
    }
  }
  for (let i = visibleAssistants.length - 1; !assistantUuid && i >= 0; i--) {
    const row = visibleAssistants[i];
    if (row.createdAt >= target.createdAt) continue;
    const meta = parseClaudeAgentMeta(row.agentMeta);
    if (meta.uuid && !meta.parentUuid) {
      assistantUuid = meta.uuid;
      preserveMessageUuid = meta.uuid;
      break;
    }
  }
  // 没有可续接的回复时不再拒绝：提交时换全新原生会话，目标之前保留下来的历史
  // 作为交接带过去(见 commitRewindAtMessage)。

  const userUuid = targetMeta.uuid;
  log.debug(
    `[rewind] sessionId=${sessionId.slice(0, 8)} clientId=${clientId} target.createdAt=${target.createdAt} userUuid=${userUuid ?? 'NONE'} assistantUuid=${assistantUuid ?? 'NONE (native session restart)'} preserveMessageUuid=${preserveMessageUuid ?? assistantUuid}`,
  );

  // Claude Code 在另一台电脑运行：文件按本机保存点链回退，需要 target 之后的 user 消息时间线。
  let savepointTimeline: Pick<RewindContext, 'savepointRewind' | 'codexUserMessages'> = {};
  if (currentSessionMeta?.agentDeviceId && !currentSessionMeta.remoteHostId) {
    const tailTurns = await loadTailUserTurns(sessionId, target);
    if (!tailTurns.some((row) => row.rowid === target.rowid)) {
      throw rewindError('MESSAGE_NOT_FOUND', `Message ${clientId} 不在当前 agent turn 时间线`);
    }
    savepointTimeline = {
      savepointRewind: true,
      codexUserMessages: tailTurns.map((row) => ({ clientId: row.clientId, createdAt: row.createdAt })),
    };
  }

  return {
    targetCreatedAt: target.createdAt,
    targetRowid: target.rowid,
    targetMessageId: target.id,
    targetClientId: target.clientId,
    ...(queuedBatchMessages ? { queuedBatchMessages } : {}),
    agentKind,
    assistantUuid: detached ? undefined : assistantUuid,
    userUuid,
    preserveMessageUuid: preserveMessageUuid ?? assistantUuid,
    ...savepointTimeline,
    ...(detached ? { detached: true as const } : {}),
  };
}

/**
 * Preview：dry-run 计算 rewind 会动哪些文件。
 *
 * - Claude target user 消息有 SDK uuid → 调 maker session.previewRewindFiles 拿真实文件清单
 *   (内部 q.rewindFiles dryRun:true)
 * - Codex 用 XDT savepoint 预览文件变化；无 savepoint / 老 Claude 消息无 user uuid 时走 Empty 态。
 *
 * SDK 抛错的容错由 maker session 内部处理 (包成 {canRewind:false, error})。
 */
async function previewRewindAtMessage(
  sessionId: string,
  clientId: string,
): Promise<RewindPreviewResult> {
  const ctx = await loadRewindContext(sessionId, clientId);
  const result = await previewRewindContext(sessionId, ctx.targetClientId, ctx);
  return { ...result, ...(ctx.queuedBatchMessages ? { queuedBatchMessages: ctx.queuedBatchMessages } : {}) };
}

async function previewRewindContext(sessionId: string, clientId: string, ctx: RewindContext): Promise<RewindFilesResult> {

  const makerSession = getMaker().getSession(sessionId);
  if (ctx.agentKind === 'acp') {
    const workDir = makerSession?.workDir ?? ctx.workDir;
    if (!workDir) {
      return { canRewind: true, conversationOnly: true, filesChanged: [], insertions: 0, deletions: 0 };
    }
    return previewCodexFileRewindPlan(
      await buildCodexFilePlanForSession(sessionId, clientId, ctx.codexUserMessages ?? [], {
        workDir,
        remoteHostId: makerSession?.remoteHostId ?? ctx.remoteHostId ?? null,
      }),
    );
  }
  if (!makerSession) {
    if (ctx.detached) {
      // 没有原生会话也就没有文件检查点:只裁剪对话。
      return { canRewind: true, conversationOnly: true, filesChanged: [], insertions: 0, deletions: 0 };
    }
    throw rewindError('NO_LIVE_QUERY', '会话未激活');
  }
  if (ctx.agentKind === 'codex' || ctx.agentKind === 'pi' || ctx.savepointRewind) {
    return previewCodexFileRewindPlan(await buildCodexFilePlanForSession(sessionId, clientId, ctx.codexUserMessages ?? [], makerSession));
  }
  if (!ctx.userUuid) {
    // 老 Claude 消息没有 user uuid：文件层面没有可预览 checkpoint，仅截断对话历史。
    return {
      canRewind: true,
      conversationOnly: true,
      filesChanged: [],
      insertions: 0,
      deletions: 0,
    };
  }

  log.info(`[rewind dryRun] sid=${sessionId.slice(0, 8)} userUuid=${ctx.userUuid}`);
  return await makerSession.previewRewindFiles(ctx.userUuid);
}

async function previewCodexFileRewindPlan(plan: CodexRewindPlan): Promise<RewindFilesResult> {
  if (plan.mode === 'file-restore') return previewCodexFileRestorePlan(plan);
  if (plan.mode !== 'file-rewind') {
    const gitSafetyDisabled =
      plan.fallbackReason === 'no-savepoints' && !readGitSafetySettings().autoSnapshotEnabled;
    return {
      canRewind: true,
      conversationOnly: true,
      ...(gitSafetyDisabled ? { gitSafetyDisabled: true } : {}),
      filesChanged: [],
      insertions: 0,
      deletions: 0,
    };
  }
  const files = new Set<string>(); let insertions = 0; let deletions = 0;
  for (const commit of plan.revertCommitsNewestFirst) {
    const { stdout } = await gitExec(['show', '--format=', '--numstat', commit], plan.repoRoot);
    for (const line of stdout.split('\n')) {
      const [added, deleted, file] = line.split('\t');
      if (!file) continue;
      files.add(file); insertions += parseNumstat(deleted); deletions += parseNumstat(added);
    }
  }
  return { canRewind: true, filesChanged: [...files], insertions, deletions };
}

/**
 * Restore preview: diff 当前工作区(受影响文件子集写成临时 tree)→ 目标基线树。
 * 方向就是 rewind 将执行的方向,数字无需对调;经临时 tree 而非 commit-vs-worktree
 * 的 diff,是为了把 untracked 新建文件的删除也计入。
 */
async function previewCodexFileRestorePlan(plan: CodexFileRestorePlan): Promise<RewindFilesResult> {
  return enqueueGitRepoWrite(plan.repoRoot, async () => {
    const affectedPaths = await collectRestoreAffectedPaths(plan);
    if (affectedPaths.length === 0) {
      return { canRewind: true, filesChanged: [], insertions: 0, deletions: 0 };
    }
    // 与执行侧同款的安全过滤前置:受影响文件当前若处于过滤范围(敏感/超限/
    // 嵌套仓库),预览直接报不可回退,不把这些字节写进 Git 对象库(下面的
    // 临时 worktree 树会 hash 受影响路径的当前内容)。null = status 溢出、
    // 脏文件视图未知,同样失败关闭。
    const unprotected = await listUnprotectedPaths(plan.repoRoot, affectedPaths);
    if (unprotected === null) {
      return {
        canRewind: false,
        error: '仓库脏文件过多,无法核实回退安全性(git status 输出超限),请先清理或提交部分改动',
      };
    }
    if (unprotected.length > 0) {
      return {
        canRewind: false,
        error: `受影响文件 ${unprotected.slice(0, 3).join('、')}${unprotected.length > 3 ? ' 等' : ''} 当前处于安全过滤范围(敏感路径/超大文件/嵌套仓库),回退前快照无法完整保护其内容,请先手动备份或移出这些文件`,
      };
    }
    const affectedPathspecs = affectedPaths.map((p) => `:(literal)${p}`);
    const worktreeTree = await writeWorktreeTreeForPaths(plan.repoRoot, affectedPaths);
    const files = new Set<string>(); let insertions = 0; let deletions = 0;
    for (const chunk of chunkPathspecArgs(affectedPathspecs)) {
      const { stdout } = await gitExec(
        ['diff', '--numstat', '--no-renames', '-z', worktreeTree, plan.baselineCommit, '--', ...chunk],
        plan.repoRoot,
      );
      for (const record of stdout.split('\0')) {
        const [added, deleted, file] = record.split('\t');
        if (!file) continue;
        files.add(file); insertions += parseNumstat(added); deletions += parseNumstat(deleted);
      }
    }
    return { canRewind: true, filesChanged: [...files], insertions, deletions };
  });
}

async function collectRestoreAffectedPaths(plan: CodexFileRestorePlan): Promise<string[]> {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const entry of plan.restoreCommitsNewestFirst) {
    const { stdout } = await gitExec(
      ['diff', '--name-only', '--no-renames', '-z', entry.baselineCommit, entry.commit],
      plan.repoRoot,
    );
    for (const rawPath of stdout.split('\0')) {
      if (!rawPath || seen.has(rawPath)) continue;
      seen.add(rawPath);
      out.push(rawPath);
    }
  }
  return out;
}

function parseNumstat(value: string): number {
  const n = Number.parseInt(value, 10); return Number.isFinite(n) ? n : 0;
}

async function buildCodexFilePlanForSession(sessionId: string, targetMessageClientId: string, userMessages: readonly CodexRewindUserMessage[], makerSession: { workDir: string; remoteHostId?: string | null }) {
  try {
    const attempts = new SnapshotAttemptStore(ownerScopedUserDataPath()).read(sessionId);
    const [repo, snapshotAttempts] = await Promise.all([loadCodexFileRewindRepoContext(makerSession, sessionId), attempts]);
    return buildCodexFileRewindPlan({ sessionId, targetMessageClientId, userMessages, repo, snapshotAttempts });
  } catch (err) {
    if (err instanceof CodexFileRewindPlanError) {
      if (err.code === 'MESSAGE_NOT_FOUND') throw rewindError('MESSAGE_NOT_FOUND', err.message);
      throw rewindError('REWIND_UNSUPPORTED_HISTORY', err.message);
    }
    throw err;
  }
}

function toPlannerSavepoint(snapshot: SnapshotEntry): CodexRewindSavepoint {
  return {
    commit: snapshot.commit,
    sessionId: snapshot.sessionId,
    kind: snapshot.kind,
    source: snapshot.source === 'cindy' ? 'shadow' : 'legacy',
    branch: snapshot.branch ?? '',
    parentCount: snapshot.parentCount,
    ...(snapshot.anchor ? { anchor: snapshot.anchor } : {}),
    ...(snapshot.label ? { label: snapshot.label } : {}),
    ...(snapshot.baselineCommit ? { baselineCommit: snapshot.baselineCommit } : {}),
    ...(snapshot.attemptId ? { attemptId: snapshot.attemptId } : {}),
  };
}

async function loadCodexFileRewindRepoContext(makerSession: { workDir: string; remoteHostId?: string | null }, sessionId: string) {
  if (makerSession.remoteHostId) return { kind: 'remote-session' as const };
  const cwd = await detectCwd(makerSession.workDir);
  if (!cwd.gitInstalled || !cwd.isGitRepo || !cwd.repoRoot || cwd.isInsideWorktree) return { kind: 'non-git-workdir' as const };

  const repoRoot = cwd.repoRoot;
  return enqueueGitRepoWrite(repoRoot, async () => {
    // 两个来源:隐藏引用链上的 shadow savepoint(新)+ 分支历史里的 legacy
    // savepoint(旧版本写进用户分支的,升级后仍要可回退)。planner 分桶处理,
    // 不要求两者之间有全局时间序。
    const [shadowResult, legacySnapshots] = await Promise.all([
      listShadowSavepoints(repoRoot, sessionId),
      listSnapshots(repoRoot),
    ]);
    const savepointsNewestFirst = [
      ...shadowResult.entries.map(toPlannerSavepoint),
      ...legacySnapshots.map(toPlannerSavepoint),
    ];
    if (savepointsNewestFirst.length === 0 && !shadowResult.truncated) return { kind: 'local-git' as const, repoRoot, currentHead: '', currentBranch: '', savepointsNewestFirst: [] };

    // unborn HEAD(空仓库首轮)下 shadow 链可能已存在;HEAD/branch 只影响 legacy
    // 桶的过滤与展示,取不到就退化为空串。
    const [currentHead, currentBranch] = await Promise.all([
      getHead(repoRoot).catch(() => ''),
      getCurrentBranch(repoRoot).catch(() => ''),
    ]);

    return {
      kind: 'local-git' as const,
      repoRoot,
      currentHead,
      currentBranch,
      savepointsNewestFirst,
      ...(shadowResult.truncated ? { shadowSavepointsTruncated: true } : {}),
    };
  });
}

/**
 * Commit：真执行 rewind。
 *
 * Stage 2 C2 后 agent 那一刀全部封装在 maker session.commitRewindFiles 里:
 *   - Claude: rewindFiles(userUuid, dryRun:false) + close + pendingRewindTo
 *   - Codex: thread/rollback(numTurns)
 *
 * 本函数额外负责:
 *   ④ SQLite 事务: messages.rewind_at + sessions reset tokens + bump userSendAt
 *      + 可选 sdk_session_id replacement thread id 同步写回。
 *
 * Claude 的 SDK 重启发生在用户下一次 send 时；Codex 的 thread/rollback 立即
 * 更新 app-server 里的 thread history。
 *
 * 已知 Claude V1 限制 (与重构前一致): pendingRewindTo 仅存内存, commit 后立即关 app
 * → 标记丢失, 下次启动 resume 走老 jsonl 模型仍能看到被 hide 的消息。建议用户
 * commit 后立即发一条消息把 rewind 应用掉。后续可持久化到 sessions 表新列。
 */
/**
 * Codex 回退的原生边界(#4421 / #4994):thread/rollback 不可用(分页线程,或 0.156.0 起
 * 运行时已移除该方法)时 maker-core 按它 fork。target 之前的时间线里,最近一个已完成
 * turn 的持久化 nativeForkAnchor(lastTurnId);没有锚点(旧数据/上一轮失败)时退到最近
 * 一条真实模型/工具输出的时间戳,由 maker-core 经 thread/turns/list 解析。两者都没有且
 * target 是当前原生线程的第一轮时标记 rewindsToNativeThreadStart,由 maker-core 换成空
 * 线程;否则什么都不传。判定逻辑与 fork 共用,原生 turn 计数含失败/重试轮次,不能拿
 * 可见 user 消息数去数。
 */
async function readSessionClearedAt(sessionId: string): Promise<number | null> {
  const [sessionRow] = await getDbClient()
    .drizzle
    .select({ clearedAt: sessions.clearedAt })
    .from(sessions)
    .where(eq(sessions.id, sessionId))
    .limit(1);
  return sessionRow?.clearedAt ?? null;
}

async function rereadSessionClearedAt(sessionId: string): Promise<number | null> {
  // SDK 副作用前的代次复核必须独立于 rewind.test.ts 的 drizzle select 队列。
  const row = await getDbClient().queryOne<{ cleared_at: number | null }>(
    'SELECT cleared_at FROM sessions WHERE id = ?',
    [sessionId],
  );
  return row?.cleared_at ?? null;
}

function assertTargetVisibleAfterClear(targetCreatedAt: number, clearedAt: number | null): void {
  if (clearedAt !== null && targetCreatedAt <= clearedAt) {
    throw rewindError(
      'REWIND_UNSUPPORTED_HISTORY',
      '目标消息在 /clear 边界之前,当前引擎的会话历史无法回滚到那里',
    );
  }
}

async function assertClearGenerationUnchanged(
  sessionId: string,
  expectedClearedAt: number | null,
  targetCreatedAt: number,
): Promise<void> {
  const clearedAt = await rereadSessionClearedAt(sessionId);
  if ((clearedAt ?? -1) !== (expectedClearedAt ?? -1)) {
    throw rewindError(
      'REWIND_UNSUPPORTED_HISTORY',
      '会话在回退判定后被 /clear，当前引擎的会话历史无法回滚到原目标',
    );
  }
  assertTargetVisibleAfterClear(targetCreatedAt, clearedAt);
}

async function loadCodexRewindNativeBoundary(
  sessionId: string,
  ctx: Pick<RewindContext, 'targetCreatedAt' | 'targetRowid'>,
  liveSdkSessionId: string | undefined,
): Promise<{
  sdkSessionId?: string;
  lastTurnId?: string;
  forkAtTimestampMs?: number;
  rewindsToNativeThreadStart?: true;
  expectedClearedAt: number | null;
}> {
  const currentSessionMeta = await getMaker().getSessionMeta(sessionId);
  const sdkSessionId =
    activeSdkSessionId(liveSdkSessionId) ??
    activeSdkSessionId(currentSessionMeta?.sdkSessionId ?? undefined);
  if (!sdkSessionId) return { expectedClearedAt: null };
  const db = getDbClient().drizzle;
  const clearedAt = await readSessionClearedAt(sessionId);
  // /clear 之后旧 target 已不在当前原生线程。空时间线不能当成第一轮,否则会换空
  // 线程并把 clear 之后的新消息一并软删(#4994 review P1)。
  assertTargetVisibleAfterClear(ctx.targetCreatedAt, clearedAt);
  const beforeTarget = or(
    lt(messages.createdAt, ctx.targetCreatedAt),
    and(eq(messages.createdAt, ctx.targetCreatedAt), lt(messageRowid, ctx.targetRowid)),
  );
  // /clear 与 context_rebuild 之后是新的原生线程,之前的行不能拿来当锚点或时间戳。
  // context_rebuild 的写入契约是 rewind_at 固定非 NULL,需豁免可见性过滤才能看到边界。
  const inTimeline = and(
    eq(messages.sessionId, sessionId),
    sql`${messages.createdAt} > ${clearedAt ?? -1}`,
    beforeTarget,
  );
  // 只需回看到上一条 user / 引擎切换边界;取最近 200 行足够覆盖一轮的工具输出。
  const recent = await db
    .select({
      role: messages.role,
      content: messages.content,
      agentMeta: messages.agentMeta,
      createdAt: messages.createdAt,
    })
    .from(messages)
    .where(and(inTimeline, or(isNull(messages.rewindAt), eq(messages.role, 'context_rebuild'))))
    .orderBy(desc(messages.createdAt), desc(messageRowid))
    .limit(200);
  const rows = [...recent].reverse();
  const lastTurnId = resolveCodexTurnAnchor(rows, sdkSessionId);
  if (lastTurnId) return { sdkSessionId, lastTurnId, expectedClearedAt: clearedAt };
  const forkAtTimestampMs = resolveCodexForkEventTimestamp(rows);
  if (forkAtTimestampMs !== undefined) return { sdkSessionId, forkAtTimestampMs, expectedClearedAt: clearedAt };
  // 第一轮判定要看完整时间线:切回停泊线程时,更早的片段仍属于当前线程。只取 user 与
  // 边界行,user 正文不参与判定,不读出来。
  const timeline = await db
    .select({
      role: messages.role,
      content: sql<string>`CASE WHEN ${messages.role} = 'agent_switch' THEN ${messages.content} ELSE '' END`,
      createdAt: messages.createdAt,
    })
    .from(messages)
    .where(
      and(
        inTimeline,
        or(
          and(eq(messages.role, 'user'), isNull(messages.rewindAt)),
          and(eq(messages.role, 'agent_switch'), isNull(messages.rewindAt)),
          eq(messages.role, 'context_rebuild'),
        ),
      ),
    )
    .orderBy(asc(messages.createdAt), asc(messageRowid));
  return isCodexNativeThreadStart(
    timeline.map((row) => ({ ...row, agentMeta: null })),
    sdkSessionId,
  )
    ? { sdkSessionId, rewindsToNativeThreadStart: true, expectedClearedAt: clearedAt }
    : { sdkSessionId, expectedClearedAt: clearedAt };
}

/**
 * Claude 目标之前没有可续接的回复时，目标之前仍保留的可见历史(例如发出后被停掉、
 * 没有回复的消息)只存在于即将放弃的原生会话里。把它们做成交接写进隐藏标记，
 * 下次任意入口发送时注入全新原生会话；没有 user 历史时交接为空，不注入。
 */
async function buildNativeContextReset(
  sessionId: string,
  ctx: Pick<RewindContext, 'targetCreatedAt' | 'targetRowid' | 'agentKind'>,
): Promise<NonNullable<RewindCommitArgs['nativeContextReset']>> {
  // The rewind target may be earlier than the last page of durable history.
  const kept = await listMessagesForAgentHandoff(sessionId, 2000, undefined, 'replay', {
    createdAt: ctx.targetCreatedAt, rowid: ctx.targetRowid,
  });
  const label =
    ctx.agentKind === 'codex'
      ? 'Codex'
      : ctx.agentKind === 'pi'
        ? 'Pi'
        : ctx.agentKind === 'acp'
          ? 'the plugin engine'
          : 'Claude Code';
  const hasUserHistory = kept.some((message) => message.role === 'user');
  const route = hasUserHistory ? await getMaker().getSessionMeta(sessionId) : null;
  let targetContextWindow: number | null = null;
  if (hasUserHistory) {
    if (ctx.agentKind === 'acp') {
      const [row] = await getDbClient()
        .drizzle.select({ contextWindow: sessions.contextWindow })
        .from(sessions)
        .where(eq(sessions.id, sessionId))
        .limit(1);
      targetContextWindow = row?.contextWindow && row.contextWindow > 0 ? row.contextWindow : null;
    } else if (route) {
      targetContextWindow = await resolveHandoffWindow(sessionId, { ...route, providerId: route.providerId ?? null });
    }
  }
  const replay = hasUserHistory ? buildHandoff(kept, {
        fromLabel: label,
        toLabel: label,
        targetContextWindow,
        sessionId,
        reason: 'message-rewind',
      })
    : { handoff: '' };
  return {
    markerId: createId(),
    markerClientId: `context-rebuild:${createId()}`,
    markerContent: JSON.stringify({
      ...replay,
      consumed: false,
      reason: 'message-rewind',
      ...(ctx.agentKind === 'acp' ? { sourceAgentKind: 'acp' } : {}),
    }),
  };
}

/** 与消息删除同口径：关闭期间抑制 onClose 副作用(worktree 收尾等)，任务本身仍在继续。 */
async function closeSessionForNativeRestart(sessionId: string, clientId: string): Promise<undefined> {
  await runTaskActionRewindBoundary(sessionId, clientId, 'native-close', () =>
    withRehydrateCloseSuppressed(sessionId, () => getMaker().closeSession(sessionId)));
  return undefined;
}


async function commitRewindAtMessage(
  sessionId: string,
  clientId: string,
  opts?: RewindCommitOptions,
): Promise<Session> {
  await assertTaskActionCurrent(sessionId, clientId);
  const dbClient = getDbClient();
  const ownerScope = opts?.ownerScope ?? captureDataOwnerBroadcastScope();
  const assertCommitWriteAllowed = async () => {
    await assertTaskActionCurrent();
    opts?.assertWriteAllowed?.();
  };
  const ctx = await loadRewindContext(sessionId, clientId, opts);
  if (ctx.queuedBatchMessages && (ctx.queuedBatchMessages.length !== opts?.confirmedBatchClientIds?.length ||
    !ctx.queuedBatchMessages.every((row, index) => row.clientId === opts?.confirmedBatchClientIds?.[index]))) {
    throw rewindError('REWIND_UNSUPPORTED_HISTORY', 'Preview and confirm every message of this queued turn before rewinding');
  }
  if (clientId !== ctx.targetClientId) {
    clientId = ctx.targetClientId;
    await assertTaskActionCurrent(sessionId, clientId);
  }
  await assertCommitWriteAllowed();

  // makerSession 必有 (loadRewindContext 已 guard); 这里只为类型收紧。
  const makerSession = getMaker().getSession(sessionId);
  if (!makerSession && !ctx.detached) {
    throw rewindError('NO_LIVE_QUERY', '会话未激活');
  }

  // ── 段 1: SDK 副作用全部委托给 maker-core ──
  // userUuid 缺失 (老消息) 时跳 SDK 文件回滚, 直接进 DB 段; ctx.assistantUuid 设进
  // pendingRewindTo, 下次 send 仍走三件套 (forkSession=true CLI 端兜底回滚)。
  let rewindResult: Awaited<ReturnType<NonNullable<typeof makerSession>['commitRewindFiles']>> | undefined;
  let nativeForkAnchorSessionMap: Array<[string, string]> | undefined;
  let nativeContextReset: RewindCommitArgs['nativeContextReset'];
  let expectedClearedAt: number | null = null;
  if (ctx.agentKind === 'acp') {
    // ACP 插件引擎没有原生回滚原语：先按本机保存点链回退文件（若有），再关闭当前
    // 活跃运行时；DB 事务清掉 sdk_session_id 并写入交接标记，下次发送开全新原生会话。
    expectedClearedAt = await rereadSessionClearedAt(sessionId);
    await assertClearGenerationUnchanged(sessionId, expectedClearedAt, ctx.targetCreatedAt);
    nativeContextReset = await buildNativeContextReset(sessionId, ctx);
    const workDir = makerSession?.workDir ?? ctx.workDir;
    const commitConversationRewind = async () => {
      await assertCommitWriteAllowed();
      if (makerSession) await closeSessionForNativeRestart(sessionId, clientId);
      return undefined;
    };
    if (opts?.allowFileRestore === false || !workDir) {
      rewindResult = await commitConversationRewind();
    } else {
      const filePlan = await buildCodexFilePlanForSession(sessionId, clientId, ctx.codexUserMessages ?? [], {
        workDir,
        remoteHostId: makerSession?.remoteHostId ?? ctx.remoteHostId ?? null,
      });
      await assertCommitWriteAllowed();
      const onCompensationError = (compErr: unknown, execution: { rollbackCommit: string | null }) => {
        log.error('[rewind commit] acp file rewind compensation failed', {
          sessionId,
          rollbackCommit: execution.rollbackCommit,
          error: compErr instanceof Error ? compErr.message : String(compErr),
        });
      };
      const result =
        filePlan.mode === 'file-restore'
          ? await executeCodexFileRestorePlanWithThreadRollback(filePlan, sessionId, {
              commitThreadRollback: commitConversationRewind,
              onCompensationError,
              assertWriteAllowed: opts?.assertWriteAllowed,
            })
          : await executeCodexFileRewindPlanWithThreadRollback(filePlan, sessionId, {
              commitThreadRollback: commitConversationRewind,
              onCompensationError,
              assertWriteAllowed: opts?.assertWriteAllowed,
            });
      rewindResult = result.threadRollback;
    }
  } else if (!makerSession) {
    // 脱离会话(见 RewindContext.detached):没有原生会话和文件检查点,只裁剪对话并留下交接。
    expectedClearedAt = await rereadSessionClearedAt(sessionId);
    await assertClearGenerationUnchanged(sessionId, expectedClearedAt, ctx.targetCreatedAt);
    nativeContextReset = await buildNativeContextReset(sessionId, ctx);
  } else if (ctx.agentKind === 'codex' || ctx.agentKind === 'pi') {
    // thread/rollback 不可用(分页线程 #4421、0.156.0 起已移除 #4994):把 target 之前的
    // 原生 turn 边界(持久化锚点、事件时间戳或线程第一轮标记)一并交给 maker-core,
    // 由它改走 thread/fork 或换空线程。
    const {
      sdkSessionId: previousSdkSessionId,
      expectedClearedAt: codexExpectedClearedAt,
      ...nativeBoundary
    } =
      ctx.agentKind === 'codex'
        ? await loadCodexRewindNativeBoundary(sessionId, ctx, makerSession.sdkSessionId)
        : { expectedClearedAt: await rereadSessionClearedAt(sessionId) };
    expectedClearedAt = codexExpectedClearedAt ?? null;
    // /clear 可能在读完时间线之后、SDK 换空线程之前落库。副作用前再核一次代次,
    // 最终 rewind.commit 事务再 CAS 同一值(#4994 review P1)。
    await assertClearGenerationUnchanged(sessionId, expectedClearedAt, ctx.targetCreatedAt);
    const commitThreadRollback = async () => {
      await assertCommitWriteAllowed();
      return makerSession.commitRewindFiles('', '', { tailTurnsToDrop: ctx.tailTurnsToDrop, ...nativeBoundary });
    };
    const logCompensationError = (compErr: unknown, rollbackCommit: string | null) => {
      log.error(`[rewind commit] ${ctx.agentKind} file rewind compensation failed`, {
        sessionId,
        rollbackCommit,
        error: compErr instanceof Error ? compErr.message : String(compErr),
      });
    };
    // Preview that told the user files would not change must not later restore
    // them if a savepoint appears between preview and confirm.
    if (opts?.allowFileRestore === false) {
      rewindResult = await commitThreadRollback();
    } else {
      const filePlan = await buildCodexFilePlanForSession(sessionId, clientId, ctx.codexUserMessages ?? [], makerSession);
      // shadow 保存点走文件恢复执行器,legacy 保存点走原 revert 执行器;
      await assertCommitWriteAllowed();
      // conversation-only 计划两个执行器都会直接透传 thread rollback。
      const result =
        filePlan.mode === 'file-restore'
          ? await executeCodexFileRestorePlanWithThreadRollback(filePlan, sessionId, {
              assertWriteAllowed: opts?.assertWriteAllowed,
              commitThreadRollback,
              onCompensationError: (compErr, execution) =>
                logCompensationError(compErr, execution.rollbackCommit),
            })
          : await executeCodexFileRewindPlanWithThreadRollback(filePlan, sessionId, {
              assertWriteAllowed: opts?.assertWriteAllowed,
              commitThreadRollback,
              onCompensationError: (compErr, execution) =>
                logCompensationError(compErr, execution.rollbackCommit),
            });
      rewindResult = result.threadRollback;
    }
    // thread/rollback 或分页 fork 换出新 thread id 时,保留消息里的 nativeForkAnchor
    // 仍指向旧 thread,下一次回退/fork 会把它们判为异线程锚点丢弃(#4423 review
    // P2)。与 fork.session 一样在同一事务里把 sdkSessionId 重映射到新 thread。
    if (
      ctx.agentKind === 'codex' &&
      previousSdkSessionId &&
      rewindResult?.sdkSessionId &&
      rewindResult.sdkSessionId !== previousSdkSessionId
    ) {
      nativeForkAnchorSessionMap = [[previousSdkSessionId, rewindResult.sdkSessionId]];
    }
  } else if (ctx.savepointRewind) {
    // Claude Code 在另一台电脑运行：先用本机保存点链回退文件，再让那台的 Claude Code 只截断
    // 对话(空 userUuid = 不碰它那边并不存在的文件检查点)；截断失败时撤回文件回退。
    // 没有可续接的回复时改为关闭会话，下次发送开全新原生会话。
    expectedClearedAt = await rereadSessionClearedAt(sessionId);
    await assertClearGenerationUnchanged(sessionId, expectedClearedAt, ctx.targetCreatedAt);
    if (!ctx.assistantUuid) nativeContextReset = await buildNativeContextReset(sessionId, ctx);
    const priorAssistantUuid = ctx.assistantUuid;
    const commitConversationRewind = async () => {
      await assertCommitWriteAllowed();
      return priorAssistantUuid ? makerSession.commitRewindFiles('', priorAssistantUuid) : closeSessionForNativeRestart(sessionId, clientId);
    };
    if (opts?.allowFileRestore === false) {
      rewindResult = await commitConversationRewind();
    } else {
      const filePlan = await buildCodexFilePlanForSession(sessionId, clientId, ctx.codexUserMessages ?? [], makerSession);
      await assertCommitWriteAllowed();
      const onCompensationError = (compErr: unknown, execution: { rollbackCommit: string | null }) => {
        log.error('[rewind commit] claude-code (other computer) file rewind compensation failed', {
          sessionId,
          rollbackCommit: execution.rollbackCommit,
          error: compErr instanceof Error ? compErr.message : String(compErr),
        });
      };
      const result =
        filePlan.mode === 'file-restore'
          ? await executeCodexFileRestorePlanWithThreadRollback(filePlan, sessionId, {
              assertWriteAllowed: opts?.assertWriteAllowed,
              commitThreadRollback: commitConversationRewind,
              onCompensationError,
            })
          : await executeCodexFileRewindPlanWithThreadRollback(filePlan, sessionId, {
              assertWriteAllowed: opts?.assertWriteAllowed,
              commitThreadRollback: commitConversationRewind,
              onCompensationError,
            });
      rewindResult = result.threadRollback;
    }
  } else if (!ctx.assistantUuid) {
    // 目标之前没有可续接的回复：原生会话里没有可回到的时点。文件照常按原生检查点
    // 回滚，然后关闭会话；事务清掉 sdk_session_id 并留下交接，下次发送开全新原生会话。
    expectedClearedAt = await rereadSessionClearedAt(sessionId);
    await assertClearGenerationUnchanged(sessionId, expectedClearedAt, ctx.targetCreatedAt);
    nativeContextReset = await buildNativeContextReset(sessionId, ctx);
    await assertCommitWriteAllowed();
    if (ctx.userUuid && opts?.allowFileRestore !== false) {
      await makerSession.commitRewindFiles(ctx.userUuid, '', { rewindsToNativeThreadStart: true });
    }
    await closeSessionForNativeRestart(sessionId, clientId);
  } else {
    expectedClearedAt = await rereadSessionClearedAt(sessionId);
    await assertClearGenerationUnchanged(sessionId, expectedClearedAt, ctx.targetCreatedAt);
    await assertCommitWriteAllowed();
    if (ctx.userUuid && opts?.allowFileRestore !== false) {
      rewindResult = await makerSession.commitRewindFiles(ctx.userUuid, ctx.assistantUuid!);
    } else {
      log.info(
        opts?.allowFileRestore === false
          ? `[rewind commit] sid=${sessionId.slice(0, 8)} allowFileRestore=false — skip SDK rewindFiles`
          : `[rewind commit] sid=${sessionId.slice(0, 8)} userUuid missing — skip SDK rewindFiles, only set pendingRewindTo via empty userUuid path`,
      );
      // 走一遍仅为了让 maker-core 设 pendingRewindTo. 它内部 rewindFiles('') 会 SDK 报错,
      // 我们 catch 了 warn + 继续 (close + 设标记仍执行)。这与老链路 "userUuid 缺时跳过
      // 文件回滚但保留三件套重启" 行为一致。
      rewindResult = await makerSession.commitRewindFiles('', ctx.assistantUuid!);
    }
  }

  // 回退提交会关闭旧 Query,连同它的后台命令一起终止,任务表被不带事件地清空:
  // 刷新「后台命令仍在工作」,任务列表才不会一直显示已不存在的命令在跑。
  if (makerSession) syncBackgroundCommandWork(makerSession);

  // ── 段 2：SQLite 事务（软删消息 + 同步写回 replacement sdk_session_id）──
  // edit-last-message 的第二道最新校验直接下沉进 worker 事务临界区(payload 带
  // requireLatestUser 标志,worker 在软删同一同步临界区内断言"target 之后无
  // 更新可见 user 消息"),覆盖"段 1 SDK 副作用执行期间(可达数百 ms)乃至
  // 事务排队期间落库"的全部窗口——校验与软删真正原子(bot review P2 的诉求)。
  // 命中时文件回滚可能已发生,但**对话历史仍完好**:宁可留下"文件已回退、
  // 对话未裁剪"的可恢复态并报错,也不静默软删刚追加的新轮次。
  const now = Date.now();
  let rewoundClientIds: string[];
  try {
    await assertCommitWriteAllowed();
    rewoundClientIds = await dbClient.tx('rewind.commit', {
      sessionId,
      targetCreatedAt: ctx.targetCreatedAt,
      targetMessageId: ctx.targetMessageId,
      targetClientId: ctx.targetClientId,
      targetMessageUuid: ctx.userUuid,
      preserveMessageUuid: ctx.preserveMessageUuid,
      sdkSessionId: rewindResult?.sdkSessionId,
      now,
      expectedClearedAt,
      ...(opts?.requireLatestUser ? { requireLatestUser: true } : {}),
      ...(nativeForkAnchorSessionMap ? { nativeForkAnchorSessionMap } : {}),
      ...(nativeContextReset ? { nativeContextReset } : {}),
    });
    if (ctx.assistantUuid || nativeContextReset) {
      // 换全新原生会话时清掉旧会话的父节点，下一条 user 不能挂到已放弃的会话上。
      setLastAssistantTranscriptUuid(sessionId, ctx.assistantUuid);
    }
  } catch (err) {
    // 原子守卫命中:软删未发生(并发落库的新消息被保住)。必须向上抛而不能
    // 沿用"warn + 继续"——继续会让编辑链路误以为 rewind 成功并触发重发。
    if (err instanceof Error && err.message.includes('CLEAR_GENERATION_CHANGED')) {
      log.error(
        `[rewind commit] sid=${sessionId.slice(0, 8)} /clear 代次在软删临界区内已变——事务未执行(文件回滚可能已发生)`,
      );
      throw rewindError(
        'REWIND_UNSUPPORTED_HISTORY',
        '会话在回退判定后被 /clear，当前引擎的会话历史无法回滚到原目标',
      );
    }
    if (err instanceof Error && err.message.includes('REWIND_TARGET_NOT_LATEST')) {
      log.error(
        `[rewind commit] sid=${sessionId.slice(0, 8)} target 在软删临界区内被新 user 消息超越——事务未执行(文件回滚可能已发生)`,
      );
      throw rewindError(
        'REWIND_TARGET_NOT_LATEST',
        'target 之后已有更新的 user 消息,编辑重发拒绝执行(防止误删新轮次)',
      );
    }
    // 轮 40-w4-t13 HIGH:一般 DB 事务失败(SQLite 锁/IO 等)同样必须上抛 ——
    // SDK 侧 rewind 已把 Pi 运行态切到新 session/sdkSessionId, 若 DB 停在旧
    // 身份, 调用方误以为 rewind 成功, 重启后会恢复错分支(运行态与持久化
    // 分叉)。fail-closed: 显式报错, 不把旧 row 当成功结果返回。
    log.error(
      `[rewind commit] sid=${sessionId.slice(0, 8)} DB 事务失败——SDK 已切新身份但持久化未落, rewind 状态分叉`,
      err,
    );
    throw rewindError(
      'REWIND_GIT_FAILED',
      `rewind 持久化失败(运行态已切换但 DB 未提交): ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  // Remote controllers can hold cached history even after SQLite committed.
  // Keep the initiating renderer's reload and edit-and-resend on their existing paths.
  const [firstRewoundClientId] = rewoundClientIds;
  if (isDataOwnerBroadcastScopeCurrent(ownerScope)) scheduleNativeHistoryBackupCleanup(sessionId);
  if (!opts?.requireLatestUser && firstRewoundClientId && isDataOwnerBroadcastScopeCurrent(ownerScope)) {
    const payload: MessageDeletedPayload = {
      sessionId,
      clientId: rewoundClientIds.includes(ctx.targetClientId) ? ctx.targetClientId : firstRewoundClientId,
      clientIds: rewoundClientIds,
    };
    broadcastMessagesDeleted(payload, ownerScope);
  }

  const [row] = await dbClient.drizzle.select({
    ...getTableColumns(sessions),
    lastUserTurnFromAutomation: LAST_USER_TURN_FROM_AUTOMATION_SQL,
  }).from(sessions).where(eq(sessions.id, sessionId));
  if (!row) {
    throw new Error('Rewind session 更新后查询失败');
  }
  const lastUserTurnFromAutomation = Boolean(row.lastUserTurnFromAutomation);
  if (firstRewoundClientId && isDataOwnerBroadcastScopeCurrent(ownerScope)) {
    broadcastSessionPatched(sessionId, { lastUserTurnFromAutomation }, ownerScope);
  }
  const session = sessionToCamel({ ...row, lastUserTurnFromAutomation, messageCount: 0 });
  // session-git-pr-context:rewind 软删消息后重算 PR 引用——只出现在被
  // 回滚段里的 PR 不该再挂在会话徽标上。fire-and-forget,失败仅 warn。
  // 放在返回值查询之后，避免辅助重算抢占主流程的 DB 读路径。
  void recomputePrRefsForSession(sessionId).catch(() => undefined);
  return session;
}

  return { previewRewindAtMessage, commitRewindAtMessage };
}
