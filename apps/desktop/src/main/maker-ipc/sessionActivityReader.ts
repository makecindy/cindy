import {
  projectSessionActivity,
  type SessionActivitySnapshot,
  type SessionRecordStatus,
} from '@cindy/maker-shared/session-activity';

import type { WorktreeProvisioningSnapshot } from '../../shared/worktreeProvisioning.js';
import type { SessionTerminalHint } from '../localDb/sessionTerminal.js';

export interface PersistedSessionActivityFacts {
  status: SessionRecordStatus;
  title: string | null;
  startedAt: number | null;
  endedAt: number | null;
  clearedAt: number | null;
}

export interface SessionActivityReaderDeps {
  getLiveSnapshot(sessionId: string): SessionActivitySnapshot | null;
  getProvisioningSnapshot?(sessionId: string): WorktreeProvisioningSnapshot | null;
  getPersistedFacts(sessionId: string): Promise<PersistedSessionActivityFacts | null>;
  getLatestTerminal(
    sessionId: string,
    clearedAt: number | null,
  ): Promise<SessionTerminalHint | undefined>;
}

/**
 * Build a canonical reader from the existing live and durable authorities.
 * This is a projection only: it never persists or owns another status copy.
 */
export function createSessionActivityReader(deps: SessionActivityReaderDeps) {
  return async (sessionId: string): Promise<SessionActivitySnapshot> => {
    const live = deps.getLiveSnapshot(sessionId);
    if (live) return live;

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

    const terminal = await deps.getLatestTerminal(sessionId, row.clearedAt);
    const visibilityBoundary = Math.max(row.endedAt ?? 0, row.clearedAt ?? 0);
    const deleted = row.status === 'deleted';
    const interrupted = !deleted && row.startedAt !== null && row.startedAt > visibilityBoundary;
    const completed =
      !deleted
      && row.endedAt !== null
      && row.endedAt > (row.clearedAt ?? 0)
      && (row.startedAt === null || row.endedAt >= row.startedAt);
    const failed = !deleted && (terminal !== undefined || interrupted);

    return projectSessionActivity({
      sessionId,
      recordStatus: row.status,
      title: row.title,
      source: 'persisted',
      terminal: failed ? 'error' : completed ? 'completed' : null,
      startedAtMs: row.startedAt,
      lastActivityAtMs: terminal?.createdAt ?? (interrupted ? row.startedAt : row.endedAt ?? row.startedAt),
      currentActionSummary: failed && terminal
        ? '上次运行出错'
        : interrupted
          ? '上次运行未正常结束'
          : completed
            ? '上次运行已正常结束'
            : null,
      attention: failed,
    });
  };
}
