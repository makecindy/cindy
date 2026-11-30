import type { SessionActivitySnapshot } from '@cindy/maker-shared/session-activity';

import type { WorktreeProvisioningSnapshot } from '../../shared/worktreeProvisioning.js';
import { getAgentIslandService } from '../agent-island/service.js';
import { readPersistedSessionActivityFacts, type PersistedSessionActivityFacts } from '../localDb/sessionActivityFacts.js';
import {
  readLatestSessionTerminal,
  readLatestSessionTerminals,
  type SessionTerminalHint,
} from '../localDb/sessionTerminal.js';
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

const readDefaultSessionActivity = createSessionActivityReader({
  getLiveSnapshot: (sessionId) =>
    getAgentIslandService()?.getSessionActivitySnapshot(sessionId) ?? null,
  getProvisioningSnapshot: (sessionId) => provisioningSnapshotLookup?.(sessionId) ?? null,
  getPersistedFacts: readPersistedSessionActivityFacts,
  getLatestTerminal: readLatestSessionTerminal,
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
) {
  const live = new Map(
    (getAgentIslandService()?.getSessionActivitySnapshots() ?? []).map((item) => [item.sessionId, item]),
  );
  let terminalsPromise: Promise<ReadonlyMap<string, SessionTerminalHint>> | undefined;
  const getBatchTerminals = () => {
    if (!terminalsPromise) {
      const coldSessionIds: string[] = [];
      for (const [id, row] of persisted) {
        if (live.has(id)) continue;
        if (
          provisioningSnapshotLookup?.(id) &&
          row.status !== 'deleted' &&
          row.status !== 'archived'
        ) {
          continue;
        }
        coldSessionIds.push(id);
      }
      terminalsPromise = readLatestSessionTerminals(coldSessionIds);
    }
    return terminalsPromise;
  };
  return createSessionActivityReader({
    getLiveSnapshot: (sessionId) => live.get(sessionId) ?? null,
    getProvisioningSnapshot: (sessionId) => provisioningSnapshotLookup?.(sessionId) ?? null,
    getPersistedFacts: async (sessionId) => persisted.get(sessionId) ?? null,
    getLatestTerminal: async (sessionId, clearedAt) => {
      if (!persisted.has(sessionId)) return readLatestSessionTerminal(sessionId, clearedAt);
      return (await getBatchTerminals()).get(sessionId);
    },
  });
}
