import { and, eq, isNull, ne } from 'drizzle-orm';
import type { HandoffCoverage, UserReplayHandoff } from '../maker-ipc/agentHandoff.js';
import type { DbClient } from './client/DbClient.js';
import type { ContextRebuildArgs } from './client/tx/types.js';
import { sessions } from './schema.js';

export interface ContextRebuildPersistencePorts {
  now(): number;
  createId(): string;
  tx(name: 'context.rebuild', args: ContextRebuildArgs): Promise<unknown>;
}

export async function commitContextRebuildWithPorts(
  ports: ContextRebuildPersistencePorts,
  sessionId: string,
  handoff: string,
  meta: {
    reason:
      | 'context-overflow'
      | 'model-window-switch'
      | 'pi-prompt-timeout'
      | 'native-session-recovery'
      | 'idle-gap'
      | 'canonical-rotation';
    sourceUserClientId: string | null;
    handoffCoverage?: HandoffCoverage;
    accountReplay?: UserReplayHandoff;
    sourceAgentKind?: 'cc' | 'codex' | 'pi' | 'acp';
    sourceModel?: string | null;
    sourceProviderId?: string | null;
    expectedClearedAt?: number | null;
    expectedSdkSessionId?: string;
    replacementRoute?: ContextRebuildArgs['replacementRoute'];
    expectedRoute?: ContextRebuildArgs['expectedRoute'];
    restoredModelRoute?: ContextRebuildArgs['restoredModelRoute'];
  },
): Promise<{ updatedAt: number }> {
  const now = ports.now();
  await ports.tx('context.rebuild', {
    sessionId,
    markerId: ports.createId(),
    markerClientId: `context-rebuild:${ports.createId()}`,
    markerContent: JSON.stringify({
      handoff,
      handoffCoverage: meta.handoffCoverage,
      accountReplay: meta.accountReplay,
      consumed: false,
      reason: meta.reason,
      sourceUserClientId: meta.sourceUserClientId,
      ...(meta.replacementRoute || meta.expectedSdkSessionId
        ? { sourceSdkSessionId: meta.replacementRoute?.expectedSdkSessionId ?? meta.expectedSdkSessionId }
        : {}),
      ...(meta.sourceAgentKind ? { sourceAgentKind: meta.sourceAgentKind } : {}),
      ...(meta.sourceModel !== undefined ? { sourceModel: meta.sourceModel } : {}),
      ...(meta.sourceProviderId !== undefined ? { sourceProviderId: meta.sourceProviderId } : {}),
    }),
    markerCreatedAt: now,
    updatedAt: now,
    expectedClearedAt: meta.expectedClearedAt ?? null,
    ...(meta.replacementRoute ? { replacementRoute: meta.replacementRoute } : {}),
    ...(meta.expectedRoute ? { expectedRoute: meta.expectedRoute } : {}),
    ...(meta.restoredModelRoute ? { restoredModelRoute: meta.restoredModelRoute } : {}),
    ...(meta.expectedSdkSessionId !== undefined ? { expectedSdkSessionId: meta.expectedSdkSessionId } : {}),
  });
  return { updatedAt: now };
}

export async function clearUnusedNativeSessionInDrizzle(
  db: DbClient['drizzle'],
  sessionId: string,
  expectedClearedAt: number | null,
  expectedSdkSessionId: string,
  now = Date.now(),
): Promise<{ updatedAt: number }> {
  const rows = await db
    .update(sessions)
    .set({ sdkSessionId: null, contextTokens: 0, updatedAt: now })
    .where(
      and(
        eq(sessions.id, sessionId),
        expectedClearedAt === null
          ? isNull(sessions.clearedAt)
          : eq(sessions.clearedAt, expectedClearedAt),
        eq(sessions.sdkSessionId, expectedSdkSessionId),
        ne(sessions.status, 'deleted'),
      ),
    )
    .returning({ id: sessions.id })
    .all();
  if (rows.length !== 1) {
    throw Object.assign(new Error('Session missing or clear-boundary changed: ' + sessionId), {
      code: 'PRECONDITION_FAILED',
    });
  }
  return { updatedAt: now };
}
