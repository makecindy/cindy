import { sql } from 'drizzle-orm';
import { getDbClient } from './client/current';
import { invalidateSessionGetFlight } from './ipc/sessionGetSingleFlight.js';
import { sessions } from './schema';

type OwnerScope = ReturnType<typeof import('../device-link/broadcast-tap.js').captureDataOwnerBroadcastScope>;

export interface SessionContextSnapshotPorts {
  captureOwnerScope: () => OwnerScope | null;
  isOwnerScopeCurrent: (scope: OwnerScope | null) => boolean;
  broadcastContext: (
    payload: { sessionId: string; contextTokens: number; contextWindow: number },
    ownerScope?: OwnerScope | null,
  ) => void;
  log: { warn(message: string, ...args: unknown[]): void };
}

export async function recordSessionContextSnapshotWith(
  ports: SessionContextSnapshotPorts,
  sessionId: string,
  contextTokens: number,
  contextWindow: number,
): Promise<void> {
  const { captureOwnerScope, isOwnerScopeCurrent, broadcastContext, log } = ports;

  if (!sessionId) return;
  if (!Number.isFinite(contextTokens) || contextTokens < 0) return;
  if (contextTokens === 0 && (!Number.isFinite(contextWindow) || contextWindow <= 0)) return;
  const ownerScope = captureOwnerScope();
  try {
    const db = getDbClient().drizzle;
    const updates: { contextTokens: number; contextWindow?: number; contextWindowRuntime?: number } = {
      contextTokens: Math.floor(contextTokens),
    };
    if (Number.isFinite(contextWindow) && contextWindow > 0) {
      updates.contextWindow = Math.floor(contextWindow);
      updates.contextWindowRuntime = updates.contextWindow;
    }
    invalidateSessionGetFlight(sessionId);
    try {
      await db
        .update(sessions)
        .set(updates)
        .where(sql`${sessions.id} = ${sessionId}`)
        .run();
    } finally {
      invalidateSessionGetFlight(sessionId);
    }
    const row = await db
      .select({
        contextTokens: sessions.contextTokens,
        contextWindow: sessions.contextWindow,
      })
      .from(sessions)
      .where(sql`${sessions.id} = ${sessionId}`)
      .get();
    if (!isOwnerScopeCurrent(ownerScope)) return;
    broadcastContext(
      {
        sessionId,
        contextTokens: row?.contextTokens ?? 0,
        contextWindow: row?.contextWindow ?? 0,
      },
      ownerScope,
    );
  } catch (err) {
    log.warn(
      'recordSessionContextSnapshot failed:',
      err instanceof Error ? err.message : String(err),
    );
  }
}
