import { recordSessionContextSnapshotWith } from '../../../desktop/src/main/localDb/sessionContextSnapshotPersistence.ts';
import * as broadcastTap from '../../../desktop/src/main/device-link/broadcast-tap.js';
import { createLogger } from '../../../desktop/src/main/logger.ts';
import { explicitPorts } from './explicit-ports.ts';

const ports = explicitPorts<Parameters<typeof recordSessionContextSnapshotWith>[0]>({
  captureOwnerScope: () => broadcastTap.captureDataOwnerBroadcastScope?.() ?? null,
  isOwnerScopeCurrent: (scope: ReturnType<typeof broadcastTap.captureDataOwnerBroadcastScope> | null) =>
    scope === null || broadcastTap.isDataOwnerBroadcastScopeCurrent?.(scope) !== false,
  broadcastContext: () => {},
  log: createLogger('host-context-usage'),
});

export function recordHostContextSnapshot(sessionId: string, contextTokens: number, contextWindow: number): Promise<void> {
  return recordSessionContextSnapshotWith(ports, sessionId, contextTokens, contextWindow);
}
