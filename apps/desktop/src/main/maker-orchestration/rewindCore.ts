import { and, asc, desc, eq, gt, gte, isNull, lt, or, sql } from 'drizzle-orm';
import { createId } from '@paralleldrive/cuid2';

import { getDbClient } from '../localDb/client/current';
import { hasPendingMessageRewind } from '../localDb/agentHandoffPendingQueries.js';
import { scheduleNativeHistoryBackupCleanup } from '../remote-agent/controller/nativeHistoryBackup.js';
import { assertTaskActionCurrent, runTaskActionRewindBoundary } from '../maker-ipc/taskActionAuthorization.js';
import { sessions, messages } from '../localDb/schema';
import { sessionToCamel } from '../localDb/mapper';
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

interface RewindContext {
  targetCreatedAt: number;
  targetRowid: number;
  targetMessageId: string;
  targetClientId: string;
  agentKind: 'claude-code' | 'codex' | 'pi' | 'acp';
  workDir?: string;
  remoteHostId?: string | null;
  assistantUuid?: string;
  userUuid?: string;
  tailTurnsToDrop?: number;
  queuedBatchMessages?: RewindBatchMessage[];
  codexUserMessages?: CodexRewindUserMessage[];
  preserveMessageUuid?: string;
  savepointRewind?: true;
  rebuildNativeContext?: true;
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
  const countedBatches = new Set<string>();
  return rows.flatMap(row => {
    const head = readQueuedBatchHead(row.agentMeta);
    if (!head) return [row];
    if (countedBatches.has(head)) return [];
    countedBatches.add(head);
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
}

export interface RewindCommitOptions {
  assertWriteAllowed?: () => void;
  requireLatestUser?: boolean;
  allowFileRestore?: boolean;
  ownerScope?: DataOwnerBroadcastScope;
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
  } = ports;

  async function loadRewindContext(
    sessionId: string,
    clientId: string,
    opts?: { requireLatestUser?: boolean },
  ): Promise<RewindContext> {
    const db = getDbClient().drizzle;

    const maker = getMaker();
    const makerSession = maker.getSession(sessionId);
    let detached = false;
    let detachedResetEngine: 'codex' | 'pi' | undefined;
    let detachedRow: {
      agentKind: string | null;
      sdkSessionId: string | null;
      workingDir: string | null;
      remoteHostId: string | null;
    } | undefined;
    if (!makerSession) {
      const [row] = await db
        .select({
          agentKind: sessions.agentKind,
          sdkSessionId: sessions.sdkSessionId,
          workingDir: sessions.workingDir,
          remoteHostId: sessions.remoteHostId,
          clearedAt: sessions.clearedAt,
        })
        .from(sessions)
        .where(eq(sessions.id, sessionId))
        .limit(1);
      const detachedClaude = row?.agentKind === 'cc' && !activeSdkSessionId(row.sdkSessionId ?? undefined);
      const detachedAcp = row?.agentKind === 'acp';
      if (
        row?.sdkSessionId === null && (row.agentKind === 'codex' || row.agentKind === 'pi') &&
        await hasPendingMessageRewind(sessionId, row.clearedAt)
      ) {
        detachedResetEngine = row.agentKind;
      }
      if (!detachedClaude && !detachedAcp && !detachedResetEngine) {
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
      : detachedResetEngine ?? (detachedRow?.agentKind === 'acp' ? 'acp' : 'claude-code');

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
      try { source = JSON.parse(target.agentMeta ?? 'null')?.origin?.kind; } catch { }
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

    if (opts?.requireLatestUser && (await targetHasNewerVisibleUserMessage(sessionId, target))) {
      throw rewindError(
        'REWIND_TARGET_NOT_LATEST',
        'target 之后已有更新的 user 消息,编辑重发拒绝执行(防止误删新轮次)',
      );
    }

    const boundaryRole =
      agentKind === 'claude-code' || agentKind === 'acp'
        ? and(eq(messages.role, 'agent_switch'), isNull(messages.rewindAt))
        : or(
            and(eq(messages.role, 'agent_switch'), isNull(messages.rewindAt)),
            eq(messages.role, 'context_rebuild'),
          );
    const [boundaryAfterTarget] = detachedResetEngine ? [] : await db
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

    if (agentKind === 'acp' || detachedResetEngine || boundaryAfterTarget) {
      const tailTurns = await loadTailUserTurns(sessionId, target);
      const targetStillVisible = tailTurns.some((row) => row.rowid === target.rowid);
      if (!targetStillVisible) {
        throw rewindError('MESSAGE_NOT_FOUND', `Message ${clientId} 不在当前 agent turn 时间线`);
      }
      const codexUserMessages = tailTurns.map((row) => ({ clientId: row.clientId, createdAt: row.createdAt }));
      log.debug(
        `[rewind] native context rebuild agent=${agentKind} sessionId=${sessionId.slice(0, 8)} clientId=${clientId} target.createdAt=${target.createdAt} tailTurns=${tailTurns.length} crossesNativeBoundary=${Boolean(boundaryAfterTarget)} detached=${detached}`,
      );
      return {
        targetCreatedAt: target.createdAt,
        targetRowid: target.rowid,
        targetMessageId: target.id,
        targetClientId: target.clientId,
        ...(queuedBatchMessages ? { queuedBatchMessages } : {}),
        agentKind,
        rebuildNativeContext: true,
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

    const userUuid = targetMeta.uuid;
    log.debug(
      `[rewind] sessionId=${sessionId.slice(0, 8)} clientId=${clientId} target.createdAt=${target.createdAt} userUuid=${userUuid ?? 'NONE'} assistantUuid=${assistantUuid ?? 'NONE (native session restart)'} preserveMessageUuid=${preserveMessageUuid ?? assistantUuid}`,
    );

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
    if (ctx.rebuildNativeContext) {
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
        return { canRewind: true, conversationOnly: true, filesChanged: [], insertions: 0, deletions: 0 };
      }
      throw rewindError('NO_LIVE_QUERY', '会话未激活');
    }
    if (ctx.agentKind === 'codex' || ctx.agentKind === 'pi' || ctx.savepointRewind) {
      return previewCodexFileRewindPlan(await buildCodexFilePlanForSession(sessionId, clientId, ctx.codexUserMessages ?? [], makerSession));
    }
    if (!ctx.userUuid) {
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

  async function previewCodexFileRestorePlan(plan: CodexFileRestorePlan): Promise<RewindFilesResult> {
    return enqueueGitRepoWrite(plan.repoRoot, async () => {
      const affectedPaths = await collectRestoreAffectedPaths(plan);
      if (affectedPaths.length === 0) {
        return { canRewind: true, filesChanged: [], insertions: 0, deletions: 0 };
      }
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
      const [shadowResult, legacySnapshots] = await Promise.all([
        listShadowSavepoints(repoRoot, sessionId),
        listSnapshots(repoRoot),
      ]);
      const savepointsNewestFirst = [
        ...shadowResult.entries.map(toPlannerSavepoint),
        ...legacySnapshots.map(toPlannerSavepoint),
      ];
      if (savepointsNewestFirst.length === 0 && !shadowResult.truncated) return { kind: 'local-git' as const, repoRoot, currentHead: '', currentBranch: '', savepointsNewestFirst: [] };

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
    assertTargetVisibleAfterClear(ctx.targetCreatedAt, clearedAt);
    const beforeTarget = or(
      lt(messages.createdAt, ctx.targetCreatedAt),
      and(eq(messages.createdAt, ctx.targetCreatedAt), lt(messageRowid, ctx.targetRowid)),
    );
    const inTimeline = and(
      eq(messages.sessionId, sessionId),
      sql`${messages.createdAt} > ${clearedAt ?? -1}`,
      beforeTarget,
    );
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

  async function buildNativeContextReset(
    sessionId: string,
    ctx: Pick<RewindContext, 'targetCreatedAt' | 'targetRowid' | 'agentKind'>,
  ): Promise<NonNullable<RewindCommitArgs['nativeContextReset']>> {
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

    const makerSession = getMaker().getSession(sessionId);
    if (!makerSession && !ctx.detached) {
      throw rewindError('NO_LIVE_QUERY', '会话未激活');
    }

    let rewindResult: Awaited<ReturnType<NonNullable<typeof makerSession>['commitRewindFiles']>> | undefined;
    let nativeForkAnchorSessionMap: Array<[string, string]> | undefined;
    let nativeContextReset: RewindCommitArgs['nativeContextReset'];
    let expectedClearedAt: number | null = null;
    if (ctx.rebuildNativeContext) {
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
          log.error(`[rewind commit] ${ctx.agentKind} native context rebuild file rewind compensation failed`, {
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
    } else if (!makerSession) {
      expectedClearedAt = await rereadSessionClearedAt(sessionId);
      await assertClearGenerationUnchanged(sessionId, expectedClearedAt, ctx.targetCreatedAt);
      nativeContextReset = await buildNativeContextReset(sessionId, ctx);
    } else if (ctx.agentKind === 'codex' || ctx.agentKind === 'pi') {
      const {
        sdkSessionId: previousSdkSessionId,
        expectedClearedAt: codexExpectedClearedAt,
        ...nativeBoundary
      } =
        ctx.agentKind === 'codex'
          ? await loadCodexRewindNativeBoundary(sessionId, ctx, makerSession.sdkSessionId)
          : { expectedClearedAt: await rereadSessionClearedAt(sessionId) };
      expectedClearedAt = codexExpectedClearedAt ?? null;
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
      if (opts?.allowFileRestore === false) {
        rewindResult = await commitThreadRollback();
      } else {
        const filePlan = await buildCodexFilePlanForSession(sessionId, clientId, ctx.codexUserMessages ?? [], makerSession);
        await assertCommitWriteAllowed();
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
      if (
        ctx.agentKind === 'codex' &&
        previousSdkSessionId &&
        rewindResult?.sdkSessionId &&
        rewindResult.sdkSessionId !== previousSdkSessionId
      ) {
        nativeForkAnchorSessionMap = [[previousSdkSessionId, rewindResult.sdkSessionId]];
      }
    } else if (ctx.savepointRewind) {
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
      expectedClearedAt = await rereadSessionClearedAt(sessionId);
      await assertClearGenerationUnchanged(sessionId, expectedClearedAt, ctx.targetCreatedAt);
      nativeContextReset = await buildNativeContextReset(sessionId, ctx);
      await assertCommitWriteAllowed();
      if (ctx.userUuid && opts?.allowFileRestore !== false) {
        await makerSession.commitRewindFiles(ctx.userUuid, '', { rewindsToNativeThreadStart: true });
      }
      await assertCommitWriteAllowed();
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
        rewindResult = await makerSession.commitRewindFiles('', ctx.assistantUuid!);
      }
    }

    if (makerSession) syncBackgroundCommandWork(makerSession);

    const now = Date.now();
    let rewoundClientIds: string[];
    await assertCommitWriteAllowed();
    try {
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
        setLastAssistantTranscriptUuid(sessionId, ctx.assistantUuid);
      }
    } catch (err) {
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
      log.error(
        `[rewind commit] sid=${sessionId.slice(0, 8)} DB 事务失败——SDK 已切新身份但持久化未落, rewind 状态分叉`,
        err,
      );
      throw rewindError(
        'REWIND_GIT_FAILED',
        `rewind 持久化失败(运行态已切换但 DB 未提交): ${err instanceof Error ? err.message : String(err)}`,
      );
    }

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

    const [row] = await dbClient.drizzle.select().from(sessions).where(eq(sessions.id, sessionId));
    if (!row) {
      throw new Error('Rewind session 更新后查询失败');
    }
    const session = sessionToCamel({ ...row, messageCount: 0 });
    void recomputePrRefsForSession(sessionId).catch(() => undefined);
    return session;
  }

  return { previewRewindAtMessage, commitRewindAtMessage };
}
