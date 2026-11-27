import type { SessionActivitySnapshot } from '@cindy/maker-shared/session-activity';

import type { WorktreeProvisioningSnapshot } from '../../shared/worktreeProvisioning.js';
import { getAgentIslandService } from '../agent-island/service.js';
import { readPersistedSessionActivityFacts, type PersistedSessionActivityFacts } from '../localDb/sessionActivityFacts.js';
import { readLatestSessionTerminal } from '../localDb/sessionTerminal.js';
import { createSessionActivityReader } from './sessionActivityReader.js';

export type { PersistedSessionActivityFacts } from '../localDb/sessionActivityFacts.js';
export { createSessionActivityReader } from './sessionActivityReader.js';
export type { SessionActivityReaderDeps } from './sessionActivityReader.js';

type ProvisioningLookup = (sessionId: string) => WorktreeProvisioningSnapshot | null;
let provisioningSnapshotLookup: ProvisioningLookup | null = null;

/** Composition-root injection (Desktop register.ts) avoids circular imports with register.ts. */
export function setSessionActivityProvisioningLookup(lookup: ProvisioningLookup | null): void {
  provisioningSnapshotLookup = lookup;
}

/**
 * 默认探针：maker-core 里这一轮的实时状态，与 `maker:list-active` 的 isTurnRunning 同一来源。
 * 懒加载避免模块初始化时就依赖 maker 宿主；Host 客户端模式下拿不到就按「没在跑」。
 */
async function defaultIsTurnRunning(sessionId: string): Promise<boolean> {
  try {
    const { getMaker } = await import('../maker-host/index.js');
    return getMaker().getSession(sessionId)?.isTurnRunning() === true;
  } catch {
    return false;
  }
}

const readDefaultSessionActivity = createSessionActivityReader({
  getLiveSnapshot: (sessionId) =>
    getAgentIslandService()?.getSessionActivitySnapshot(sessionId) ?? null,
  getProvisioningSnapshot: (sessionId) => provisioningSnapshotLookup?.(sessionId) ?? null,
  getPersistedFacts: readPersistedSessionActivityFacts,
  getLatestTerminal: readLatestSessionTerminal,
  isTurnRunning: defaultIsTurnRunning,
});

/** Main-owned canonical activity read shared by UI-backed state and MCP probes. */
export function readCanonicalSessionActivity(
  sessionId: string,
): Promise<SessionActivitySnapshot> {
  return readDefaultSessionActivity(sessionId);
}

/**
 * Batch read for list views: one live projection pass, with persisted facts
 * supplied by the caller's own query, so each session does not rebuild the live list.
 */
export function createCanonicalSessionActivityBatchReader(
  persisted: ReadonlyMap<string, PersistedSessionActivityFacts>,
  getLatestTerminal: typeof readLatestSessionTerminal = readLatestSessionTerminal,
) {
  const live = new Map(
    (getAgentIslandService()?.getSessionActivitySnapshots() ?? []).map((item) => [item.sessionId, item]),
  );
  return createSessionActivityReader({
    getLiveSnapshot: (sessionId) => live.get(sessionId) ?? null,
    getProvisioningSnapshot: (sessionId) => provisioningSnapshotLookup?.(sessionId) ?? null,
    getPersistedFacts: async (sessionId) => persisted.get(sessionId) ?? null,
    getLatestTerminal,
    isTurnRunning: defaultIsTurnRunning,
  });
}
