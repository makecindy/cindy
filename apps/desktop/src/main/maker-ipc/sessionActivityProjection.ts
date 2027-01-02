import { readLatestTurnEndRecord } from '../localDb/turnEndRecords.js';
import { projectSessionActivity, resolveSessionRightStatus, type SessionActivitySnapshot } from '@cindy/maker-shared/session-activity';

import { DESKTOP_TASK_LIST_SESSION_SOURCES, type SessionSource } from '../../shared/sessionSource.js';
import type { WorktreeProvisioningSnapshot } from '../../shared/worktreeProvisioning.js';
import { getAgentIslandService } from '../agent-island/current.js';
import { getIssueConfirmBridge } from '../github-issue/issueConfirmBridge.js';
import type { DbClient } from '../localDb/client/DbClient.js';
import { readPersistedSessionActivityFacts, type PersistedSessionActivityFacts } from '../localDb/sessionActivityFacts.js';
import { getHostInterruptedTurnStartedAt } from '../localDb/sessionInterruptionBoot.js';
import { readLatestSessionTerminal, readSidebarErrorTailIds } from '../localDb/sessionTerminal.js';
import { createSessionActivityReader } from './sessionActivityReader.js';

export type { PersistedSessionActivityFacts } from '../localDb/sessionActivityFacts.js';
export { createSessionActivityReader } from './sessionActivityReader.js';
export type { SessionActivityReaderDeps } from './sessionActivityReader.js';

type ProvisioningLookup = (sessionId: string) => WorktreeProvisioningSnapshot | null;
let provisioningSnapshotLookup: ProvisioningLookup | null = null;

export function setSessionActivityProvisioningLookup(lookup: ProvisioningLookup | null): void {
  provisioningSnapshotLookup = lookup;
}

type TurnRunningLookup = (sessionId: string) => boolean;
let turnRunningLookup: TurnRunningLookup | null = null;

export function setSessionActivityTurnRunningLookup(lookup: TurnRunningLookup | null): void {
  turnRunningLookup = lookup;
}

let hasPendingWorkerPermission: ((sessionId: string) => boolean) | null = null;

export function setSessionActivityWorkerPermissionLookup(lookup: typeof hasPendingWorkerPermission): void {
  hasPendingWorkerPermission = lookup;
}

export interface PersistedSidebarActivityFacts extends PersistedSessionActivityFacts {
  source: SessionSource;
  remoteHostId: string | null;
  hiddenAt: number | null;
  scheduleUnread?: 'error' | 'done' | null;
}

export type ReadSessionActivityFlags = (ids: Iterable<string>) =>
  ReadonlyMap<string, Pick<SessionActivitySnapshot, 'phase' | 'attention'>> | undefined;

const readDefaultSessionActivity = createSessionActivityReader({
  getLiveSnapshot: (sessionId) =>
    getAgentIslandService()?.getSessionActivitySnapshot(sessionId) ?? null,
  getProvisioningSnapshot: (sessionId) => provisioningSnapshotLookup?.(sessionId) ?? null,
  getPersistedFacts: readPersistedSessionActivityFacts,
  getLatestTerminal: readLatestSessionTerminal,
  getLatestTurnEnd: readLatestTurnEndRecord,
  isTurnRunning: (sessionId) => turnRunningLookup?.(sessionId) === true,
});

export function readCanonicalSessionActivity(
  sessionId: string,
): Promise<SessionActivitySnapshot> {
  return readDefaultSessionActivity(sessionId);
}

export function createCanonicalSessionRightStatusBatchReader(
  persisted: ReadonlyMap<string, PersistedSidebarActivityFacts>,
  db: DbClient['drizzle'],
  readLive?: ReadSessionActivityFlags,
) {
  const live = readLive
    ? readLive(persisted.keys())
    : getAgentIslandService()?.getSessionActivityFlags(persisted.keys());
  const pendingIssues = readLive ? undefined : getIssueConfirmBridge()?.pendingSessionIds(persisted.keys());
  const workerPermission = readLive ? null : hasPendingWorkerPermission;
  let errorTailIds: Promise<Set<string>> | undefined;
  return async (id: string) => {
    const row = persisted.get(id);
    if (!row) return 'time';
    const activity = live?.get(id);
    const provisioning = row.status === 'active' ? provisioningSnapshotLookup?.(id)?.status : undefined;
    const interrupted = getHostInterruptedTurnStartedAt(row.source, {
      status: row.status,
      activeTurnStartedAt: row.startedAt,
      lastTurnEndedAt: row.endedAt,
      clearedAt: row.clearedAt == null ? null : new Date(row.clearedAt).toISOString(),
      hiddenAt: row.hiddenAt == null ? null : new Date(row.hiddenAt).toISOString(),
    }, id);
    let error = interrupted !== null || row.scheduleUnread === 'error' || provisioning === 'failed';
    if (!error && row.status === 'active') {
      errorTailIds ??= readSidebarErrorTailIds(db, [...persisted]
        .filter(([, facts]) => facts.status === 'active' && facts.scheduleUnread !== 'error'
          && DESKTOP_TASK_LIST_SESSION_SOURCES.includes(facts.source))
        .map(([key, facts]) => [key, facts.clearedAt]));
      error = (await errorTailIds).has(id);
    }
    return resolveSessionRightStatus(projectSessionActivity({
      sessionId: id,
      livePhase: activity?.phase,
      running: provisioning === 'provisioning',
      waitingForUser: workerPermission?.(id) || (!row.remoteHostId && pendingIssues?.has(id)),
      terminal: error ? 'error' : row.scheduleUnread === 'done' ? 'completed' : null,
      attention: error || !!row.scheduleUnread || activity?.attention,
    }));
  };
}

export function createCanonicalSessionActivityBatchReader(
  persisted: ReadonlyMap<string, PersistedSessionActivityFacts>,
  getLatestTerminal: typeof readLatestSessionTerminal = readLatestSessionTerminal,
  getLatestTurnEnd: typeof readLatestTurnEndRecord = readLatestTurnEndRecord,
) {
  const live = new Map(
    (getAgentIslandService()?.getSessionActivitySnapshots() ?? []).map((item) => [item.sessionId, item]),
  );
  return createSessionActivityReader({
    getLiveSnapshot: (sessionId) => live.get(sessionId) ?? null,
    getProvisioningSnapshot: (sessionId) => provisioningSnapshotLookup?.(sessionId) ?? null,
    getPersistedFacts: async (sessionId) => persisted.get(sessionId) ?? null,
    getLatestTerminal,
    getLatestTurnEnd,
    isTurnRunning: (sessionId) => turnRunningLookup?.(sessionId) === true,
  });
}
