import { AsyncLocalStorage } from 'node:async_hooks';
import { and, asc, desc, eq, gt, gte, isNull, lt, or, sql, type SQL } from 'drizzle-orm';
import { createId } from '@paralleldrive/cuid2';

import { getDbClient } from '../localDb/client/current';
import { hasPendingMessageRewind } from '../localDb/agentHandoffPendingQueries.js';
import type { resolveDesktopHandoffWindow } from '../maker-host/model-context-settings.js';
import { scheduleNativeHistoryBackupCleanup } from '../remote-agent/controller/nativeHistoryBackup.js';
import { assertTaskActionCurrent, runTaskActionRewindBoundary } from '../maker-ipc/taskActionAuthorization.js';
import { sessions, messages } from '../localDb/schema';
import { sessionToCamel } from '../localDb/mapper';
import { readReplayHistoryPage } from '../localDb/agentHandoffHistory.js';
import type { MessageDeletedPayload } from '../localDb/ipc/messages.js';
import {
  captureDataOwnerBroadcastScope,
  isDataOwnerBroadcastScopeCurrent,
  tapWindowBroadcast,
  type DataOwnerBroadcastScope,
} from '../device-link/broadcast-tap.js';
import type { RewindCommitArgs } from '../localDb/client/tx/types';
import { withRehydrateCloseSuppressed } from '../maker-host/rehydrateCloseSuppression.js';
import { syncBackgroundCommandWork } from '../maker-host/claude-background-command-work-sync.js';
import { buildHandoff, extractPlainText } from '../maker-ipc/agentHandoff.js';
import { readGitSafetySettings } from '../maker-host/git-safety-settings-store.js';
import { ownerScopedUserDataPath } from '../appSessionState';
import type { Session } from '../../renderer/lib/ccAgent.types';
import { NotSupportedError, type ActiveNativeTurn, type Maker, type RewindFilesResult, type SessionTreeNode, type SessionTreeSnapshot } from '@cindy/maker-core';
import { hasSubagentParent } from '@cindy/maker-shared/message-render';

import { parseAgentMetaRecord } from '../localDb/messageMutations.js';
import { isEditableVisibleUserRow } from '../../shared/interruptedTurn.js';
import { createLogger } from '../logger';
import { recomputePrRefsForSession } from '../git-context/prRefsStore.js';
import {
  isCodexNativeThreadStart,
  isSyntheticAssistantRow,
  readQueuedBatchHead,
  resolveCodexForkEventTimestamp,
  resolveCodexTurnAnchor,
} from './fork';
import type { CodexFileRestorePlan, CodexRewindPlan, CodexRewindUserMessage } from '../git-snapshot/codexFileRewindPlanner';
import { buildSessionRewindPlan, collectRestoreAffectedPaths, executeSessionRewindPlan } from './sessionRewindWorkspaceCore.js';
import { enqueueGitRepoWrite } from '../git-snapshot/gitRepoWriteQueue';
import {
  chunkPathspecArgs,
  listUnprotectedPaths,
  writeWorktreeTreeForPaths,
} from '../git-snapshot/gitSnapshotService';
import { listPathsHiddenFromSnapshot } from '../git-snapshot/snapshotIgnoreRules';
import { detectCwd } from '../worktree/WorktreeManager.js';
import { withWorktreeGitAdmission, gitExec } from '../worktree/gitExec';
import { readBoundClaudeConfigDir } from '../subscription-accounts/store.js';
import {
  loadClaudeTranscriptAnchorIndex,
  parseClaudeAgentMeta,
  resolveClaudeRewindAssistantEntry,
} from './claudeTranscriptAnchors';

const log = createLogger('maker-orchestration/rewind');

export interface RewindOrchestrationPorts {
  getMaker(): Pick<Maker, 'getSession' | 'getSessionMeta' | 'closeSession'>;
  resolveHandoffWindow: typeof resolveDesktopHandoffWindow;
  setLastAssistantTranscriptUuid(sessionId: string, uuid: string | undefined): void;
}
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

export function isIntactNativeRelocationBoundary(row: { role: string; content: string }): boolean {
  if (row.role !== 'agent_switch') return false;
  try {
    const parsed = JSON.parse(row.content) as { nativeHistory?: unknown; resumed?: unknown } | null;
    return parsed?.nativeHistory === 'restored' && parsed.resumed === true;
  } catch {
    return false;
  }
}

export function isIntactParkedReturnBoundary(row: { role: string; content: string }): boolean {
  if (row.role !== 'agent_switch') return false;
  try {
    const parsed = JSON.parse(row.content) as {
      resumed?: unknown;
      nativeHistory?: unknown;
      handoff?: unknown;
      handoffChars?: unknown;
      parkedReplayWatermark?: unknown;
      consumed?: unknown;
    } | null;
    if (!parsed || parsed.resumed !== true) return false;
    if (typeof parsed.nativeHistory === 'string' && parsed.nativeHistory.length > 0) return false;
    if (typeof parsed.handoff === 'string' && parsed.handoff.length > 0) return false;
    if (typeof parsed.handoffChars === 'number' && parsed.handoffChars > 0) return false;
    if (parsed.parkedReplayWatermark !== undefined && parsed.parkedReplayWatermark !== null) return false;
    return parsed.consumed !== false;
  } catch {
    return false;
  }
}

export function isMainThreadUserRow(row: { agentMeta: string | null }): boolean {
  const meta = parseAgentMetaRecord(row.agentMeta);
  return !(meta && hasSubagentParent({ agentMeta: meta }));
}

export function readLinkedPiUserEntryId(row: { agentMeta: string | null }): string | null {
  const meta = parseAgentMetaRecord(row.agentMeta);
  return typeof meta?.piEntryId === 'string' && meta.piEntryId.length > 0 ? meta.piEntryId : null;
}

export function hasLinkedPiUserEntry(row: { agentMeta: string | null }): boolean {
  return readLinkedPiUserEntryId(row) !== null;
}

export function extractPiActiveBranchUserEntryIds(tree: SessionTreeSnapshot): string[] {
  const byId = new Map<string, SessionTreeNode>();
  const stack = [...tree.roots];
  while (stack.length > 0) {
    const node = stack.pop()!;
    byId.set(node.id, node);
    for (const child of node.children) {
      stack.push(child);
    }
  }
  const userIds: string[] = [];
  for (const id of tree.activePathIds) {
    const node = byId.get(id);
    if (node?.kind === 'message' && node.role === 'user') {
      userIds.push(node.id);
    }
  }
  return userIds;
}

export type PiActiveBranchUserEntryProbe =
  | { status: 'ok'; entryIds: string[] }
  | { status: 'unsupported' }
  | { status: 'failed'; error: unknown };

function isNotSupportedError(error: unknown): boolean {
  return error instanceof NotSupportedError || (error instanceof Error && error.name === 'NotSupportedError');
}

export async function readPiActiveBranchUserEntryIds(
  session:
    | {
        getActiveBranchUserEntryIds?: () => Promise<string[]>;
        getSessionTree?: () => Promise<SessionTreeSnapshot>;
      }
    | undefined,
): Promise<PiActiveBranchUserEntryProbe> {
  if (typeof session?.getActiveBranchUserEntryIds === 'function') {
    try {
      return { status: 'ok', entryIds: await session.getActiveBranchUserEntryIds() };
    } catch (error) {
      if (!isNotSupportedError(error)) {
        return { status: 'failed', error };
      }
    }
  }
  if (typeof session?.getSessionTree === 'function') {
    try {
      const tree = await session.getSessionTree();
      return { status: 'ok', entryIds: extractPiActiveBranchUserEntryIds(tree) };
    } catch (error) {
      if (isNotSupportedError(error)) {
        return { status: 'unsupported' };
      }
      return { status: 'failed', error };
    }
  }
  return { status: 'unsupported' };
}

export function hasRetainedPiNativeUserBeforeTail(
  activeUserEntryIds: readonly string[] | null | undefined,
  tailTurnsToDrop: number,
  targetAgentMeta: string | null,
): boolean {
  if (!activeUserEntryIds || tailTurnsToDrop <= 0 || activeUserEntryIds.length <= tailTurnsToDrop) {
    return false;
  }
  const targetPiEntryId = readLinkedPiUserEntryId({ agentMeta: targetAgentMeta });
  if (targetPiEntryId) {
    const targetIndex = activeUserEntryIds.indexOf(targetPiEntryId);
    if (targetIndex >= 0) {
      return targetIndex > 0;
    }
  }
  return true;
}

export type CodexActiveNativeTurnsProbe =
  | { status: 'ok'; turns: ActiveNativeTurn[] }
  | { status: 'unsupported' }
  | { status: 'failed'; error: unknown };

export async function readCodexActiveNativeTurns(
  session:
    | {
        getActiveNativeTurns?: () => Promise<ActiveNativeTurn[]>;
      }
    | undefined,
): Promise<CodexActiveNativeTurnsProbe> {
  if (typeof session?.getActiveNativeTurns === 'function') {
    try {
      return { status: 'ok', turns: await session.getActiveNativeTurns() };
    } catch (error) {
      if (isNotSupportedError(error)) {
        return { status: 'unsupported' };
      }
      return { status: 'failed', error };
    }
  }
  return { status: 'unsupported' };
}

export function readLiveCodexFailedSamplingTurnId(
  row: { role: string; content: string; agentMeta: string | null },
  liveSdkSessionId?: string,
): string | null {
  if (!liveSdkSessionId || row.role !== 'assistant' || isSyntheticAssistantRow(row)) {
    return null;
  }
  const meta = parseAgentMetaRecord(row.agentMeta);
  if (!meta || hasSubagentParent({ agentMeta: meta })) return null;
  const failed = meta.failedSamplingAttempt;
  if (!failed || typeof failed !== 'object' || Array.isArray(failed)) {
    return null;
  }
  const record = failed as { threadId?: unknown; turnId?: unknown };
  if (
    record.threadId === liveSdkSessionId &&
    typeof record.turnId === 'string' &&
    record.turnId.length > 0
  ) {
    return record.turnId;
  }
  return null;
}

export function collectCodexRowTurnIds(
  rows: ReadonlyArray<{ role: string; content: string; agentMeta: string | null }>,
  liveSdkSessionId: string,
): Set<string> {
  const turnIds = new Set<string>();
  for (const row of rows) {
    const failedTurnId = readLiveCodexFailedSamplingTurnId(row, liveSdkSessionId);
    if (failedTurnId) {
      turnIds.add(failedTurnId);
    }
    if (row.role !== 'assistant' || isSyntheticAssistantRow(row)) continue;
    const meta = parseAgentMetaRecord(row.agentMeta);
    if (!meta || hasSubagentParent({ agentMeta: meta })) continue;
    const anchor = meta.nativeForkAnchor;
    if (!anchor || typeof anchor !== 'object' || Array.isArray(anchor)) continue;
    const candidate = anchor as {
      agentKind?: unknown;
      kind?: unknown;
      sdkSessionId?: unknown;
      id?: unknown;
    };
    if (
      candidate.agentKind === 'codex' &&
      candidate.kind === 'turn' &&
      candidate.sdkSessionId === liveSdkSessionId &&
      typeof candidate.id === 'string' &&
      candidate.id.length > 0
    ) {
      turnIds.add(candidate.id);
    }
  }
  return turnIds;
}

export interface CodexRetainedTurnResolution {
  status: 'retained' | 'none' | 'ambiguous';
  lastTurnId?: string;
  tailTurnsToDrop?: number;
}

export function resolveRetainedCodexTurnBeforeTarget(
  nativeTurns: readonly ActiveNativeTurn[],
  targetCreatedAt: number,
  options?: {
    tailKnownTurnIds?: ReadonlySet<string>;
    minRetainedStartedAtSec?: number;
    excludeMinRetainedSecond?: boolean;
  },
): CodexRetainedTurnResolution {
  if (nativeTurns.length === 0) {
    return { status: 'none' };
  }
  let tailStartIndex = nativeTurns.length;
  if (options?.tailKnownTurnIds && options.tailKnownTurnIds.size > 0) {
    for (let i = 0; i < nativeTurns.length; i += 1) {
      if (options.tailKnownTurnIds.has(nativeTurns[i]!.id)) {
        tailStartIndex = i;
        break;
      }
    }
  }
  if (tailStartIndex === 0) {
    return { status: 'none' };
  }
  if (!Number.isFinite(targetCreatedAt) || targetCreatedAt <= 0) {
    return { status: 'ambiguous' };
  }
  const targetSecond = Math.floor(targetCreatedAt / 1000);
  for (let i = tailStartIndex; i < nativeTurns.length; i += 1) {
    const startedAt = nativeTurns[i]!.startedAt;
    if (typeof startedAt === 'number' && Number.isFinite(startedAt) && startedAt < targetSecond) {
      return { status: 'ambiguous' };
    }
  }
  const candidates = nativeTurns.slice(0, tailStartIndex);
  const minSec = options?.minRetainedStartedAtSec;
  const excludeMin = options?.excludeMinRetainedSecond === true;
  let lastStrictlyBeforeIndex = -1;
  let hasAmbiguousTargetSecond = false;
  let hasAmbiguousBoundarySecond = false;
  let prevStartedAt: number | undefined;
  for (let i = 0; i < candidates.length; i += 1) {
    const startedAt = candidates[i]!.startedAt;
    if (typeof startedAt !== 'number' || !Number.isFinite(startedAt)) {
      return { status: 'ambiguous' };
    }
    if (prevStartedAt !== undefined && startedAt < prevStartedAt) {
      return { status: 'ambiguous' };
    }
    prevStartedAt = startedAt;
    if (startedAt < targetSecond) {
      if (minSec === undefined) {
        lastStrictlyBeforeIndex = i;
      } else if (excludeMin ? startedAt > minSec : startedAt >= minSec) {
        lastStrictlyBeforeIndex = i;
      } else if (excludeMin && startedAt === minSec) {
        hasAmbiguousBoundarySecond = true;
      }
    } else if (startedAt === targetSecond) {
      hasAmbiguousTargetSecond = true;
    }
  }
  if (hasAmbiguousTargetSecond) {
    return { status: 'ambiguous' };
  }
  if (lastStrictlyBeforeIndex >= 0) {
    const nativeTailTurnsToDrop = nativeTurns.length - (lastStrictlyBeforeIndex + 1);
    if (nativeTailTurnsToDrop <= 0) {
      return { status: 'ambiguous' };
    }
    return {
      status: 'retained',
      lastTurnId: candidates[lastStrictlyBeforeIndex]!.id,
      tailTurnsToDrop: nativeTailTurnsToDrop,
    };
  }
  if (hasAmbiguousBoundarySecond) {
    return { status: 'ambiguous' };
  }
  return { status: 'none' };
}

export function isCompletedMainThreadAssistantRow(row: {
  role: string;
  content: string;
  agentMeta: string | null;
}): boolean {
  if (row.role !== 'assistant' || isSyntheticAssistantRow(row)) return false;
  const meta = parseAgentMetaRecord(row.agentMeta);
  if (meta && hasSubagentParent({ agentMeta: meta })) return false;
  const pending = meta?.samplingAttemptPending;
  return !(meta?.failedSamplingAttempt || (pending !== undefined && pending !== false));
}

export function isUnattributedReplayAssistantRow(row: {
  role: string;
  content: string;
  agentMeta: string | null;
}): boolean {
  if (row.role !== 'assistant' || isSyntheticAssistantRow(row)) return false;
  const meta = parseAgentMetaRecord(row.agentMeta);
  if (!meta || hasSubagentParent({ agentMeta: meta })) return false;
  const pending = meta.samplingAttemptPending;
  return Boolean(meta.failedSamplingAttempt || (pending !== undefined && pending !== false));
}

export function isNativeTurnOutputRow(
  row: { role: string; content: string; agentMeta: string | null },
  liveSdkSessionId?: string,
): boolean {
  if (
    row.role !== 'assistant' &&
    row.role !== 'tool_use' &&
    row.role !== 'tool_result' &&
    row.role !== 'thinking'
  ) {
    return false;
  }
  const meta = parseAgentMetaRecord(row.agentMeta);
  if (meta && hasSubagentParent({ agentMeta: meta })) return false;
  if (row.role === 'assistant') {
    if (isSyntheticAssistantRow(row)) return false;
    const pending = meta?.samplingAttemptPending;
    if (meta?.failedSamplingAttempt || (pending !== undefined && pending !== false)) return false;
    const anchor = meta?.nativeForkAnchor;
    if (
      liveSdkSessionId &&
      anchor &&
      typeof anchor === 'object' &&
      !Array.isArray(anchor) &&
      typeof (anchor as { sdkSessionId?: unknown }).sdkSessionId === 'string' &&
      (anchor as { sdkSessionId: string }).sdkSessionId !== liveSdkSessionId
    ) {
      return false;
    }
  }
  return true;
}

interface NativeBoundaryRewindCheck {
  rebuild: boolean;
  retainedCodexAnchor?: { sdkSessionId: string; lastTurnId: string; tailTurnsToDrop?: number };
}

async function rewindsFirstVisibleUserAfterNativeBoundary(
  sessionId: string,
  target: { createdAt: number; rowid: number; agentMeta: string | null },
  boundaryRole: SQL | undefined,
  agentKind: 'codex' | 'pi',
  liveSdkSessionId: string | undefined,
  makerSession:
    | {
        getActiveBranchUserEntryIds?: () => Promise<string[]>;
        getActiveNativeTurns?: () => Promise<ActiveNativeTurn[]>;
        getSessionTree?: () => Promise<SessionTreeSnapshot>;
      }
    | undefined,
): Promise<NativeBoundaryRewindCheck> {
  const db = getDbClient().drizzle;
  const clearedAt = await rereadSessionClearedAt(sessionId);
  if (clearedAt !== null && target.createdAt <= clearedAt) {
    return { rebuild: false };
  }
  const afterClear = clearedAt === null ? undefined : gt(messages.createdAt, clearedAt);
  const notIntactNativeRelocation = sql`CASE WHEN ${messages.role} = 'agent_switch'
    AND json_valid(${messages.content})
    AND COALESCE(json_extract(${messages.content}, '$.nativeHistory'), '') = 'restored'
    AND COALESCE(json_type(${messages.content}, '$.resumed'), '') = 'true'
    THEN 0 ELSE 1 END = 1`;
  const [latestBoundary] = await db
    .select({
      rowid: messageRowid,
      role: messages.role,
      createdAt: messages.createdAt,
      intactParkedReturn: sql<number>`CASE WHEN ${messages.role} = 'agent_switch'
        AND json_valid(${messages.content})
        AND COALESCE(json_type(${messages.content}, '$.resumed'), '') = 'true'
        AND COALESCE(json_extract(${messages.content}, '$.nativeHistory'), '') = ''
        AND COALESCE(json_extract(${messages.content}, '$.handoff'), '') = ''
        AND COALESCE(json_extract(${messages.content}, '$.handoffChars'), 0) = 0
        AND COALESCE(json_type(${messages.content}, '$.parkedReplayWatermark'), 'null') = 'null'
        AND COALESCE(json_type(${messages.content}, '$.consumed'), '') != 'false'
        THEN 1 ELSE 0 END`,
      boundaryResumed: sql<number>`CASE WHEN ${messages.role} = 'agent_switch' AND json_valid(${messages.content}) AND json_type(${messages.content}, '$.resumed') = 'true' THEN 1 ELSE 0 END`,
      consumed: sql<number>`CASE WHEN ${messages.role} IN ('agent_switch', 'context_rebuild') AND json_valid(${messages.content}) AND json_type(${messages.content}, '$.consumed') = 'true' THEN 1 ELSE 0 END`,
      sourceUserClientId: sql<string | null>`CASE WHEN ${messages.role} IN ('agent_switch', 'context_rebuild') AND json_valid(${messages.content}) AND json_type(${messages.content}, '$.sourceUserClientId') = 'text' THEN json_extract(${messages.content}, '$.sourceUserClientId') ELSE NULL END`,
      boundaryReason: sql<string | null>`CASE WHEN ${messages.role} = 'context_rebuild' AND json_valid(${messages.content}) AND json_type(${messages.content}, '$.reason') = 'text' THEN json_extract(${messages.content}, '$.reason') ELSE NULL END`,
      fallbackNativeHistory: sql<number>`CASE WHEN ${messages.role} = 'agent_switch' AND json_valid(${messages.content}) AND COALESCE(json_extract(${messages.content}, '$.nativeHistory'), '') = 'fallback' THEN 1 ELSE 0 END`,
      hasSwitchReplayMeta: sql<number>`CASE WHEN ${messages.role} = 'agent_switch' AND json_valid(${messages.content}) AND (
        (json_type(${messages.content}, '$.refusedTurnClientId') = 'text' AND length(json_extract(${messages.content}, '$.refusedTurnClientId')) > 0)
        OR json_type(${messages.content}, '$.accountReplay') = 'object'
        OR COALESCE(json_extract(${messages.content}, '$.switchReason'), '') = 'quota-rebalance'
      ) THEN 1 ELSE 0 END`,
    })
    .from(messages)
    .where(
      and(
        eq(messages.sessionId, sessionId),
        boundaryRole,
        notIntactNativeRelocation,
        afterClear,
        or(
          lt(messages.createdAt, target.createdAt),
          and(eq(messages.createdAt, target.createdAt), lt(messageRowid, target.rowid)),
        ),
      ),
    )
    .orderBy(desc(messages.createdAt), desc(messageRowid))
    .limit(1);
  if (!latestBoundary || latestBoundary.intactParkedReturn === 1) {
    return { rebuild: false };
  }

  const usersAfterBoundary = await db
    .select({
      rowid: messageRowid,
      createdAt: messages.createdAt,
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
          gt(messages.createdAt, latestBoundary.createdAt),
          and(eq(messages.createdAt, latestBoundary.createdAt), gt(messageRowid, latestBoundary.rowid)),
        ),
        or(
          lt(messages.createdAt, target.createdAt),
          and(eq(messages.createdAt, target.createdAt), lt(messageRowid, target.rowid)),
        ),
      ),
    )
    .orderBy(asc(messages.createdAt), asc(messageRowid));
  if (
    usersAfterBoundary.some((row) =>
      isEditableVisibleUserRow({
        role: 'user',
        clientId: row.clientId,
        content: row.content,
        agentMeta: row.agentMeta,
      }),
    )
  ) {
    return { rebuild: false };
  }

  if (
    agentKind === 'pi' &&
    latestBoundary.consumed === 1 &&
    usersAfterBoundary.some((row) => isMainThreadUserRow(row) && hasLinkedPiUserEntry(row))
  ) {
    return { rebuild: false };
  }

  const earliestHiddenMainThreadUser = usersAfterBoundary.find((row) => isMainThreadUserRow(row));
  const hasExplicitSourceReplay =
    latestBoundary.consumed === 1 &&
    ((typeof latestBoundary.sourceUserClientId === 'string' && latestBoundary.sourceUserClientId.length > 0) ||
      (latestBoundary.role === 'context_rebuild' && latestBoundary.boundaryReason === 'native-session-recovery') ||
      (latestBoundary.role === 'agent_switch' && latestBoundary.hasSwitchReplayMeta === 1));
  const hasConsumedHiddenUser = latestBoundary.consumed === 1 && Boolean(earliestHiddenMainThreadUser);
  let hasUnattributedReplayAssistantAfterBoundary = false;
  if (latestBoundary.consumed === 1) {
    const replayOutputs = await db
      .select({
        rowid: messageRowid,
        createdAt: messages.createdAt,
        role: messages.role,
        content: sql<string>`CASE WHEN ${messages.role} = 'assistant' THEN ${messages.content} ELSE '' END`,
        agentMeta: messages.agentMeta,
      })
      .from(messages)
      .where(
        and(
          eq(messages.sessionId, sessionId),
          isNull(messages.rewindAt),
          sql`${messages.role} IN ('assistant', 'tool_use', 'tool_result', 'thinking')`,
          or(
            gt(messages.createdAt, latestBoundary.createdAt),
            and(eq(messages.createdAt, latestBoundary.createdAt), gt(messageRowid, latestBoundary.rowid)),
          ),
          or(
            lt(messages.createdAt, target.createdAt),
            and(eq(messages.createdAt, target.createdAt), lt(messageRowid, target.rowid)),
          ),
        ),
      )
      .orderBy(asc(messages.createdAt), asc(messageRowid));
    if (replayOutputs.some((row) => isNativeTurnOutputRow(row, liveSdkSessionId))) {
      return { rebuild: false };
    }
    if (agentKind === 'codex' && liveSdkSessionId) {
      const lastUserAfterBoundary = usersAfterBoundary.at(-1);
      for (let i = replayOutputs.length - 1; i >= 0; i -= 1) {
        const row = replayOutputs[i]!;
        const failedTurnId = readLiveCodexFailedSamplingTurnId(row, liveSdkSessionId);
        if (!failedTurnId) continue;
        const hasLaterUser = Boolean(
          lastUserAfterBoundary &&
            (lastUserAfterBoundary.createdAt > row.createdAt ||
              (lastUserAfterBoundary.createdAt === row.createdAt &&
                lastUserAfterBoundary.rowid > row.rowid)),
        );
        return hasLaterUser
          ? { rebuild: false }
          : {
              rebuild: false,
              retainedCodexAnchor: { sdkSessionId: liveSdkSessionId, lastTurnId: failedTurnId },
            };
      }
    }
    hasUnattributedReplayAssistantAfterBoundary = replayOutputs.some((row) =>
      isUnattributedReplayAssistantRow(row),
    );
  }

  const priorUsers = await db
    .select({
      rowid: messageRowid,
      createdAt: messages.createdAt,
      agentMeta: messages.agentMeta,
    })
    .from(messages)
    .where(
      and(
        eq(messages.sessionId, sessionId),
        eq(messages.role, 'user'),
        isNull(messages.rewindAt),
        afterClear,
        or(
          lt(messages.createdAt, latestBoundary.createdAt),
          and(eq(messages.createdAt, latestBoundary.createdAt), lt(messageRowid, latestBoundary.rowid)),
        ),
      ),
    )
    .orderBy(desc(messages.createdAt), desc(messageRowid))
    .limit(latestBoundary.consumed === 1 && latestBoundary.fallbackNativeHistory === 1 ? 20 : 1);
  if (priorUsers.length === 0) {
    return { rebuild: false };
  }

  let hasFallbackSwitchSourceReplay = false;
  if (
    latestBoundary.consumed === 1 &&
    latestBoundary.fallbackNativeHistory === 1 &&
    !hasExplicitSourceReplay &&
    !hasConsumedHiddenUser &&
    !hasUnattributedReplayAssistantAfterBoundary
  ) {
    const latestPriorMainUser = priorUsers.find((row) => isMainThreadUserRow(row));
    if (latestPriorMainUser) {
      const priorAssistants = await db
        .select({
          role: messages.role,
          content: messages.content,
          agentMeta: messages.agentMeta,
        })
        .from(messages)
        .where(
          and(
            eq(messages.sessionId, sessionId),
            eq(messages.role, 'assistant'),
            isNull(messages.rewindAt),
            or(
              gt(messages.createdAt, latestPriorMainUser.createdAt),
              and(
                eq(messages.createdAt, latestPriorMainUser.createdAt),
                gt(messageRowid, latestPriorMainUser.rowid),
              ),
            ),
            or(
              lt(messages.createdAt, latestBoundary.createdAt),
              and(
                eq(messages.createdAt, latestBoundary.createdAt),
                lt(messageRowid, latestBoundary.rowid),
              ),
            ),
          ),
        );
      hasFallbackSwitchSourceReplay = !priorAssistants.some((row) =>
        isCompletedMainThreadAssistantRow(row),
      );
    }
  }

  const hasConsumedSourceReplay =
    hasExplicitSourceReplay ||
    hasUnattributedReplayAssistantAfterBoundary ||
    hasFallbackSwitchSourceReplay;

  if (
    (agentKind === 'pi' || agentKind === 'codex') &&
    (hasConsumedSourceReplay || hasConsumedHiddenUser) &&
    liveSdkSessionId
  ) {
    if (agentKind === 'pi') {
      const probe = await readPiActiveBranchUserEntryIds(makerSession);
      if (probe.status !== 'ok') {
        throw rewindError(
          'REWIND_UNSUPPORTED_HISTORY',
          'Unable to inspect live Pi session history before rewind',
        );
      }
      if (probe.entryIds.length > 0) {
        const tailTurns = await loadTailUserTurns(sessionId, target);
        if (hasRetainedPiNativeUserBeforeTail(probe.entryIds, tailTurns.length, target.agentMeta)) {
          return { rebuild: false };
        }
      }
    } else {
      const probe = await readCodexActiveNativeTurns(makerSession);
      if (probe.status !== 'ok') {
        throw rewindError(
          'REWIND_UNSUPPORTED_HISTORY',
          'Unable to inspect live Codex session history before rewind',
        );
      }
      const tailRows = await db
        .select({
          role: messages.role,
          content: sql<string>`CASE WHEN ${messages.role} = 'assistant' THEN ${messages.content} ELSE '' END`,
          agentMeta: messages.agentMeta,
        })
        .from(messages)
        .where(
          and(
            eq(messages.sessionId, sessionId),
            isNull(messages.rewindAt),
            sql`${messages.role} IN ('assistant', 'tool_use', 'tool_result', 'thinking')`,
            or(
              gt(messages.createdAt, target.createdAt),
              and(eq(messages.createdAt, target.createdAt), gte(messageRowid, target.rowid)),
            ),
          ),
        );
      const tailKnownTurnIds = collectCodexRowTurnIds(tailRows, liveSdkSessionId);
      const resolution = resolveRetainedCodexTurnBeforeTarget(probe.turns, target.createdAt, {
        tailKnownTurnIds,
        ...(latestBoundary.boundaryResumed === 1
          ? {
              minRetainedStartedAtSec: Math.floor(latestBoundary.createdAt / 1000),
              excludeMinRetainedSecond: true,
            }
          : {}),
      });
      if (resolution.status === 'ambiguous') {
        throw rewindError(
          'REWIND_UNSUPPORTED_HISTORY',
          'Unable to determine Codex native turn cutoff before rewind',
        );
      }
      if (resolution.status === 'retained' && resolution.lastTurnId) {
        return {
          rebuild: false,
          retainedCodexAnchor: {
            sdkSessionId: liveSdkSessionId,
            lastTurnId: resolution.lastTurnId,
            ...(resolution.tailTurnsToDrop !== undefined
              ? { tailTurnsToDrop: resolution.tailTurnsToDrop }
              : {}),
          },
        };
      }
    }
  }

  return { rebuild: true };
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
  retainedCodexAnchor?: { sdkSessionId: string; lastTurnId: string; tailTurnsToDrop?: number };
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

export async function loadRewindContext(
  ports: RewindOrchestrationPorts,
  sessionId: string,
  clientId: string,
  opts?: { requireLatestUser?: boolean },
): Promise<RewindContext> {
  const db = getDbClient().drizzle;

  const maker = ports.getMaker();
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

  const boundaryCheck: NativeBoundaryRewindCheck =
    !detachedResetEngine && !boundaryAfterTarget && (agentKind === 'codex' || agentKind === 'pi')
      ? await rewindsFirstVisibleUserAfterNativeBoundary(
          sessionId,
          target,
          boundaryRole,
          agentKind,
          activeSdkSessionId(makerSession?.sdkSessionId),
          makerSession,
        )
      : { rebuild: false };
  const rewindsAfterNativeBoundary = boundaryCheck.rebuild;

  if (agentKind === 'acp' || detachedResetEngine || boundaryAfterTarget || rewindsAfterNativeBoundary) {
    const tailTurns = await loadTailUserTurns(sessionId, target);
    const targetStillVisible = tailTurns.some((row) => row.rowid === target.rowid);
    if (!targetStillVisible) {
      throw rewindError('MESSAGE_NOT_FOUND', `Message ${clientId} 不在当前 agent turn 时间线`);
    }
    const codexUserMessages = tailTurns.map((row) => ({ clientId: row.clientId, createdAt: row.createdAt }));
    log.debug(
      `[rewind] native context rebuild agent=${agentKind} sessionId=${sessionId.slice(0, 8)} clientId=${clientId} target.createdAt=${target.createdAt} tailTurns=${tailTurns.length} crossesNativeBoundary=${Boolean(boundaryAfterTarget)} rewindsAfterNativeBoundary=${rewindsAfterNativeBoundary} detached=${detached}`,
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
      tailTurnsToDrop: boundaryCheck.retainedCodexAnchor?.tailTurnsToDrop ?? tailTurns.length,
      ...(boundaryCheck.retainedCodexAnchor ? { retainedCodexAnchor: boundaryCheck.retainedCodexAnchor } : {}),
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
    `SELECT MAX(created_at) AS created_at FROM messages WHERE session_id = ?
      AND role IN ('context_rebuild', 'agent_switch') AND (role = 'context_rebuild' OR rewind_at IS NULL)`,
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
  ports: RewindOrchestrationPorts,
  sessionId: string,
  clientId: string,
  check?: () => void,
  verifyAnchor?: (messageId: string, clientId: string, createdAt: number) => void,
): Promise<RewindPreviewResult> {
  check?.();
  const ctx = await loadRewindContext(ports, sessionId, clientId);
  const assertCurrent = () => {
    check?.();
    verifyAnchor?.(ctx.targetMessageId, ctx.targetClientId, ctx.targetCreatedAt);
  };
  assertCurrent();
  const preview = () => previewRewindContext(ports, sessionId, ctx.targetClientId, ctx);
  const result = await (check ? withWorktreeGitAdmission(assertCurrent, preview) : preview());
  assertCurrent();
  return { ...result, ...(ctx.queuedBatchMessages ? { queuedBatchMessages: ctx.queuedBatchMessages } : {}) };
}

async function previewRewindContext(ports: RewindOrchestrationPorts, sessionId: string, clientId: string, ctx: RewindContext): Promise<RewindFilesResult> {
  const makerSession = ports.getMaker().getSession(sessionId);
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

const isolatedPreview = new AsyncLocalStorage<boolean>();

export function withIsolatedRewindPreview<T>(run: () => Promise<T>): Promise<T> {
  return isolatedPreview.run(true, run);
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
    const inspect = async (tree: string, diff: (args: string[]) => Promise<string>) => {
      const changes: Array<{ file: string; added: number; deleted: number }> = [];
      for (const chunk of chunkPathspecArgs(affectedPathspecs)) {
        const stdout = await diff(['--numstat', '--no-renames', '-z', tree, plan.baselineCommit, '--', ...chunk]);
        for (const record of stdout.split('\0')) {
          const [added, deleted, file] = record.split('\t');
          if (file) changes.push({ file, added: parseNumstat(added), deleted: parseNumstat(deleted) });
        }
      }
      const kept = await listPathsHiddenFromSnapshot(plan.repoRoot, plan.baselineCommit, changes.map(({ file }) => file));
      const applied = changes.filter(({ file }) => !kept.has(file));
      return {
        canRewind: true,
        filesChanged: [...new Set(applied.map(({ file }) => file))],
        insertions: applied.reduce((total, { added }) => total + added, 0),
        deletions: applied.reduce((total, { deleted }) => total + deleted, 0),
      };
    };
    if (isolatedPreview.getStore()) return writeWorktreeTreeForPaths(plan.repoRoot, affectedPaths, inspect);
    const tree = await writeWorktreeTreeForPaths(plan.repoRoot, affectedPaths);
    return inspect(tree, async args => (await gitExec(['diff', ...args], plan.repoRoot)).stdout);
  });
}

function parseNumstat(value: string): number {
  const n = Number.parseInt(value, 10); return Number.isFinite(n) ? n : 0;
}

async function buildCodexFilePlanForSession(sessionId: string, targetMessageClientId: string, userMessages: readonly CodexRewindUserMessage[], makerSession: { workDir: string; remoteHostId?: string | null }) {
  return buildSessionRewindPlan(ownerScopedUserDataPath(), detectCwd, sessionId, targetMessageClientId, userMessages, makerSession);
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
  ports: RewindOrchestrationPorts,
  sessionId: string,
  ctx: Pick<RewindContext, 'targetCreatedAt' | 'targetRowid' | 'retainedCodexAnchor'>,
  liveSdkSessionId: string | undefined,
): Promise<{
  sdkSessionId?: string;
  lastTurnId?: string;
  forkAtTimestampMs?: number;
  rewindsToNativeThreadStart?: true;
  expectedClearedAt: number | null;
}> {
  const currentSessionMeta = await ports.getMaker().getSessionMeta(sessionId);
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
  const retainedLastTurnId =
    ctx.retainedCodexAnchor?.sdkSessionId === sdkSessionId ? ctx.retainedCodexAnchor.lastTurnId : undefined;
  const lastTurnId = resolveCodexTurnAnchor(rows, sdkSessionId) ?? retainedLastTurnId;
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

export async function buildNativeContextReset(
  ports: RewindOrchestrationPorts,
  sessionId: string,
  ctx: Pick<RewindContext, 'targetCreatedAt' | 'targetRowid' | 'agentKind'>,
): Promise<NonNullable<RewindCommitArgs['nativeContextReset']>> {
  const { messages: kept, complete } = await readReplayHistoryPage(sessionId, {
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
  const needsReplay = !complete || kept.some((message) => message.role === 'user');
  const route = needsReplay ? await ports.getMaker().getSessionMeta(sessionId) : null;
  let targetContextWindow: number | null = null;
  let acpRow: { contextWindow: number | null; model: string | null; providerId: string | null } | undefined;
  if (needsReplay) {
    if (ctx.agentKind === 'acp') {
      [acpRow] = await getDbClient()
        .drizzle.select({
          contextWindow: sessions.contextWindow,
          model: sessions.model,
          providerId: sessions.providerId,
        })
        .from(sessions)
        .where(eq(sessions.id, sessionId))
        .limit(1);
      targetContextWindow = acpRow?.contextWindow && acpRow.contextWindow > 0 ? acpRow.contextWindow : null;
    } else if (route) {
      targetContextWindow = await ports.resolveHandoffWindow(sessionId, { ...route, providerId: route.providerId ?? null });
    }
  }
  const replay = needsReplay ? buildHandoff(kept, {
        fromLabel: label,
        toLabel: label,
        targetContextWindow,
        sessionId,
        sqlTruncated: !complete,
        reason: 'message-rewind',
      })
    : { handoff: '' };
  const sourceAgentKind = ctx.agentKind === 'claude-code' ? 'cc' : ctx.agentKind;
  const sourceModel = acpRow?.model ?? route?.model;
  const hasSourceProvider = acpRow
    ? Object.hasOwn(acpRow, 'providerId')
    : Boolean(route && Object.hasOwn(route, 'providerId'));
  const sourceProviderId = acpRow ? (acpRow.providerId ?? null) : (route?.providerId ?? null);
  return {
    markerId: createId(),
    markerClientId: `context-rebuild:${createId()}`,
    markerContent: JSON.stringify({
      ...replay,
      consumed: false,
      reason: 'message-rewind',
      sourceAgentKind,
      ...(typeof sourceModel === 'string' && sourceModel ? { sourceModel } : {}),
      ...(hasSourceProvider ? { sourceProviderId } : {}),
    }),
  };
}

async function closeSessionForNativeRestart(ports: RewindOrchestrationPorts, sessionId: string, clientId: string): Promise<undefined> {
  await runTaskActionRewindBoundary(sessionId, clientId, 'native-close', () =>
    withRehydrateCloseSuppressed(sessionId, () => ports.getMaker().closeSession(sessionId)));
  return undefined;
}

export interface RewindCommitOptions {
  requireLatestUser?: boolean;
  allowFileRestore?: boolean;
  ownerScope?: DataOwnerBroadcastScope;
  confirmedBatchClientIds?: readonly string[];
}

async function commitRewindAtMessage(
  ports: RewindOrchestrationPorts,
  sessionId: string,
  clientId: string,
  opts?: RewindCommitOptions,
): Promise<Session> {
  await assertTaskActionCurrent(sessionId, clientId);
  const dbClient = getDbClient();
  const ownerScope = opts?.ownerScope ?? captureDataOwnerBroadcastScope();
  const ctx = await loadRewindContext(ports, sessionId, clientId, opts);
  if (ctx.queuedBatchMessages && (ctx.queuedBatchMessages.length !== opts?.confirmedBatchClientIds?.length ||
    !ctx.queuedBatchMessages.every((row, index) => row.clientId === opts?.confirmedBatchClientIds?.[index]))) {
    throw rewindError('REWIND_UNSUPPORTED_HISTORY', 'Preview and confirm every message of this queued turn before rewinding');
  }
  if (clientId !== ctx.targetClientId) {
    clientId = ctx.targetClientId;
    await assertTaskActionCurrent(sessionId, clientId);
  }
  await assertTaskActionCurrent();

  const makerSession = ports.getMaker().getSession(sessionId);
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
    nativeContextReset = await buildNativeContextReset(ports, sessionId, ctx);
    const workDir = makerSession?.workDir ?? ctx.workDir;
    const commitConversationRewind = async () => {
      await assertTaskActionCurrent();
      if (makerSession) await closeSessionForNativeRestart(ports, sessionId, clientId);
      return undefined;
    };
    if (opts?.allowFileRestore === false || !workDir) {
      rewindResult = await commitConversationRewind();
    } else {
      const filePlan = await buildCodexFilePlanForSession(sessionId, clientId, ctx.codexUserMessages ?? [], {
        workDir,
        remoteHostId: makerSession?.remoteHostId ?? ctx.remoteHostId ?? null,
      });
      await assertTaskActionCurrent();
      const onCompensationError = (compErr: unknown, execution: { rollbackCommit: string | null }) => {
        log.error(`[rewind commit] ${ctx.agentKind} native context rebuild file rewind compensation failed`, {
          sessionId,
          rollbackCommit: execution.rollbackCommit,
          error: compErr instanceof Error ? compErr.message : String(compErr),
        });
      };
      rewindResult = await executeSessionRewindPlan(filePlan, commitConversationRewind, onCompensationError);
    }
  } else if (!makerSession) {
    expectedClearedAt = await rereadSessionClearedAt(sessionId);
    await assertClearGenerationUnchanged(sessionId, expectedClearedAt, ctx.targetCreatedAt);
    nativeContextReset = await buildNativeContextReset(ports, sessionId, ctx);
  } else if (ctx.agentKind === 'codex' || ctx.agentKind === 'pi') {
    const {
      sdkSessionId: previousSdkSessionId,
      expectedClearedAt: codexExpectedClearedAt,
      ...nativeBoundary
    } =
      ctx.agentKind === 'codex'
        ? await loadCodexRewindNativeBoundary(ports, sessionId, ctx, makerSession.sdkSessionId)
        : { expectedClearedAt: await rereadSessionClearedAt(sessionId) };
    expectedClearedAt = codexExpectedClearedAt ?? null;
    await assertClearGenerationUnchanged(sessionId, expectedClearedAt, ctx.targetCreatedAt);
    const commitThreadRollback = async () => {
      await assertTaskActionCurrent();
      return makerSession.commitRewindFiles('', '', { tailTurnsToDrop: ctx.tailTurnsToDrop, ...nativeBoundary });
    };
    const onCompensationError = (compErr: unknown, { rollbackCommit }: { rollbackCommit: string | null }) => {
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
      await assertTaskActionCurrent();
      rewindResult = await executeSessionRewindPlan(filePlan, commitThreadRollback, onCompensationError);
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
    if (!ctx.assistantUuid) nativeContextReset = await buildNativeContextReset(ports, sessionId, ctx);
    const priorAssistantUuid = ctx.assistantUuid;
    const commitConversationRewind = async () => {
      await assertTaskActionCurrent();
      return priorAssistantUuid ? makerSession.commitRewindFiles('', priorAssistantUuid) : closeSessionForNativeRestart(ports, sessionId, clientId);
    };
    if (opts?.allowFileRestore === false) {
      rewindResult = await commitConversationRewind();
    } else {
      const filePlan = await buildCodexFilePlanForSession(sessionId, clientId, ctx.codexUserMessages ?? [], makerSession);
      await assertTaskActionCurrent();
      const onCompensationError = (compErr: unknown, execution: { rollbackCommit: string | null }) => {
        log.error('[rewind commit] claude-code (other computer) file rewind compensation failed', {
          sessionId,
          rollbackCommit: execution.rollbackCommit,
          error: compErr instanceof Error ? compErr.message : String(compErr),
        });
      };
      rewindResult = await executeSessionRewindPlan(filePlan, commitConversationRewind, onCompensationError);
    }
  } else if (!ctx.assistantUuid) {
    expectedClearedAt = await rereadSessionClearedAt(sessionId);
    await assertClearGenerationUnchanged(sessionId, expectedClearedAt, ctx.targetCreatedAt);
    nativeContextReset = await buildNativeContextReset(ports, sessionId, ctx);
    await assertTaskActionCurrent();
    if (ctx.userUuid && opts?.allowFileRestore !== false) {
      await makerSession.commitRewindFiles(ctx.userUuid, '', { rewindsToNativeThreadStart: true });
    }
    await closeSessionForNativeRestart(ports, sessionId, clientId);
  } else {
    expectedClearedAt = await rereadSessionClearedAt(sessionId);
    await assertClearGenerationUnchanged(sessionId, expectedClearedAt, ctx.targetCreatedAt);
    await assertTaskActionCurrent();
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
  try {
    await assertTaskActionCurrent();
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
    if ((ctx.assistantUuid || nativeContextReset) && isDataOwnerBroadcastScopeCurrent(ownerScope)) {
      ports.setLastAssistantTranscriptUuid(sessionId, ctx.assistantUuid);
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
    tapWindowBroadcast('local-db:messages:deleted', payload, ownerScope.ownerStamp);
  }

  const [row] = await dbClient.drizzle.select().from(sessions).where(eq(sessions.id, sessionId));
  if (!row) {
    throw new Error('Rewind session 更新后查询失败');
  }
  const session = sessionToCamel({ ...row, messageCount: 0 });
  if (isDataOwnerBroadcastScopeCurrent(ownerScope)) void recomputePrRefsForSession(sessionId).catch(() => undefined);
  return session;
}

type BoundToPorts<F> = F extends (ports: RewindOrchestrationPorts, ...args: infer A) => infer R ? (...args: A) => R : never;

export interface RewindOrchestration {
  previewRewindAtMessage: BoundToPorts<typeof previewRewindAtMessage>;
  commitRewindAtMessage: BoundToPorts<typeof commitRewindAtMessage>;
}

export function createRewindOrchestration(ports: RewindOrchestrationPorts): RewindOrchestration {
  return {
    previewRewindAtMessage: (...args) => previewRewindAtMessage(ports, ...args),
    commitRewindAtMessage: (...args) => commitRewindAtMessage(ports, ...args),
  };
}
