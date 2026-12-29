import type { Session } from '@cindy/maker-core';
import type { GhostContextUsageResult, InstalledGhost } from '../../shared/ghost.js';

export function readBoundContextUsage(
  payload: unknown,
  ports: {
    boundSession(callId: string): string | null;
    subscriber(): Pick<InstalledGhost, 'enabled' | 'approval' | 'manifest'> | null;
    session(id: string): Pick<Session, 'agentKind' | 'readCurrentContext'> | undefined;
  },
): GhostContextUsageResult {
  const denied = { ok: false, errorCode: 'PERMISSION_DENIED' } as const;
  if (!payload || typeof payload !== 'object' || !('callId' in payload) ||
    typeof payload.callId !== 'string' || !payload.callId || 'sessionId' in payload) return denied;
  const id = ports.boundSession(payload.callId);
  if (!id) return denied;
  const ghost = ports.subscriber();
  if (!ghost?.enabled || ghost.approval.state !== 'approved' || !ghost.manifest.subscribe?.topics?.includes('turn')) {
    return denied;
  }
  const session = ports.session(id);
  if (!session) return { ok: false, errorCode: 'UNAVAILABLE' };
  const reading = session.agentKind === 'codex' ? session.readCurrentContext() : undefined;
  if (!reading) return { ok: false, errorCode: 'UNSUPPORTED' };
  const { routeGeneration, sample } = reading;
  if (!sample) return { ok: true, status: 'waiting', routeGeneration };
  const { usedTokens, sampledAt, contextWindow } = sample;
  const result = { ok: true, status: 'available', source: 'codex-last-input', routeGeneration, usedTokens, sampledAt } as const;
  if (contextWindow === undefined || contextWindow < usedTokens || !Number.isSafeInteger(contextWindow) || contextWindow <= 0) {
    return { ...result, windowTrusted: false };
  }
  return { ...result, windowTrusted: true, contextWindow, percentage: usedTokens / contextWindow * 100 };
}
