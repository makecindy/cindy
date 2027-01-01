import { projectSessionActivity, type SessionActivitySnapshot } from '@cindy/maker-shared/session-activity';

import type { WorktreeProvisioningSnapshot } from '../../shared/worktreeProvisioning.js';
import type { PersistedSessionActivityFacts } from '../localDb/sessionActivityFacts.js';
import type { TurnEndRecord } from '@cindy/maker-shared/turn-end';
import type { SessionTerminalHint } from '../localDb/sessionTerminal.js';
import { summarizeTurnEnd } from './turnEndSummary.js';

export interface SessionActivityReaderDeps {
  getLiveSnapshot(sessionId: string): SessionActivitySnapshot | null;
  getProvisioningSnapshot?(sessionId: string): WorktreeProvisioningSnapshot | null;
  getPersistedFacts(sessionId: string): Promise<PersistedSessionActivityFacts | null>;
  getLatestTerminal(
    sessionId: string,
    clearedAt: number | null,
  ): Promise<SessionTerminalHint | undefined>;
  getLatestTurnEnd?(sessionId: string, turnStartedAt: number | null): Promise<TurnEndRecord | null>;
  isTurnRunning?(sessionId: string): Promise<boolean> | boolean;
}

const SETTLED_SNAPSHOT_END_RECORD_TOLERANCE_MS = 5_000;

function isSettledLiveSnapshot(snapshot: SessionActivitySnapshot): boolean {
  return snapshot.phase === 'completed' && snapshot.currentTurnActive !== true && snapshot.lastActivityAtMs !== null;
}

export function createSessionActivityReader(deps: SessionActivityReaderDeps) {
  return async (sessionId: string): Promise<SessionActivitySnapshot> => {
    const live = deps.getLiveSnapshot(sessionId);
    if (live) {
      if (!isSettledLiveSnapshot(live)) return live;
      const settledAtMs = live.lastActivityAtMs as number;
      const turnEnd = await deps.getLatestTurnEnd?.(sessionId, settledAtMs - SETTLED_SNAPSHOT_END_RECORD_TOLERANCE_MS)
        .catch(() => null);
      const latest = deps.getLiveSnapshot(sessionId);
      if (!latest || !isSettledLiveSnapshot(latest) || latest.lastActivityAtMs !== settledAtMs) return latest ?? live;
      return turnEnd && turnEnd.reason !== 'completed'
        ? { ...latest, currentActionSummary: summarizeTurnEnd(turnEnd) }
        : latest;
    }

    const provisioning = deps.getProvisioningSnapshot?.(sessionId) ?? null;
    if (provisioning) {
      const row = await deps.getPersistedFacts(sessionId);
      if (row && row.status !== 'deleted' && row.status !== 'archived') {
        const failed = provisioning.status === 'failed';
        return projectSessionActivity({
          sessionId,
          recordStatus: row.status,
          title: row.title,
          source: 'live',
          livePhase: failed ? 'error' : 'provisioning',
          terminal: failed ? 'error' : null,
          startedAtMs: provisioning.startedAt,
          lastActivityAtMs: provisioning.startedAt,
          currentActionSummary: failed
            ? 'Worktree 创建失败'
            : provisioning.stage === 'queued'
              ? '排队等待创建 worktree'
              : '正在创建 worktree',
          attention: failed,
        });
      }
    }

    const row = await deps.getPersistedFacts(sessionId);
    if (!row) return projectSessionActivity({ sessionId, source: 'fallback' });

    const [terminal, turnRunning] = await Promise.all([
      deps.getLatestTerminal(sessionId, row.clearedAt),
      deps.isTurnRunning?.(sessionId) ?? false,
    ]);
    const visibilityBoundary = Math.max(row.endedAt ?? 0, row.clearedAt ?? 0);
    const deleted = row.status === 'deleted';
    const interrupted = !deleted && !turnRunning && row.startedAt !== null && row.startedAt > visibilityBoundary;
    const completed =
      !deleted
      && row.endedAt !== null
      && row.endedAt > (row.clearedAt ?? 0)
      && (row.startedAt === null || row.endedAt >= row.startedAt);
    const failed = !deleted && (terminal !== undefined || interrupted);
    const turnEnd = completed && !failed && !turnRunning
      ? await deps.getLatestTurnEnd?.(sessionId, row.startedAt).catch(() => null)
      : null;

    return projectSessionActivity({
      sessionId,
      recordStatus: row.status,
      title: row.title,
      source: 'persisted',
      running: turnRunning,
      terminal: failed ? 'error' : completed ? 'completed' : null,
      startedAtMs: row.startedAt,
      lastActivityAtMs: terminal?.createdAt ?? (interrupted ? row.startedAt : row.endedAt ?? row.startedAt),
      currentActionSummary: failed && terminal
        ? '上次运行出错'
        : interrupted
          ? '上次运行未正常结束'
          : completed
            ? summarizeTurnEnd(turnEnd)
            : null,
      attention: failed,
    });
  };
}
