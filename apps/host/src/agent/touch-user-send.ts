import type { DbClient } from '../../../desktop/src/main/localDb/client/DbClient.ts';
import { touchUserSendRow } from '../../../desktop/src/main/localDb/sessionQueries.ts';
import { touchRecentWorkdir } from '../../../desktop/src/main/localDb/ipc/recentWorkdirsCore.ts';
import { recordRecentWorkdirForSend } from '../../../desktop/src/main/localDb/ipc/touchUserSendRecentWorkdir.ts';

export function createHostTouchUserSend<Owner extends { client: DbClient }>(deps: {
  getOwner(): Owner | null;
  publish(event: Record<string, unknown>): void;
  broadcastRecentWorkdirsChanged(path: string): void;
}) {
  return async (sessionId: string, atMs?: number) => {
    const owner = deps.getOwner();
    if (!owner) throw new Error('DbClient not ready');
    const ts = typeof atMs === 'number' && Number.isFinite(atMs) && atMs > 0 ? Math.floor(atMs) : Date.now();
    const updated = await touchUserSendRow(owner.client.drizzle, sessionId, ts);
    if (updated.length === 0) return;
    const [row] = updated;
    if (deps.getOwner() === owner) deps.publish({ type: 'session_changed', sessionId,
      patch: { userSendAt: new Date(row.userSendAt!).toISOString(),
        lastActivityAt: new Date(row.lastActivityAt!).toISOString(), updatedAt: new Date(row.updatedAt).toISOString() } });
    await recordRecentWorkdirForSend({
      updated, ts, dbClient: owner.client, ownerScope: owner, touchRecentWorkdir,
      broadcastRecentWorkdirsChanged: (path, scope) => {
        if (deps.getOwner() === scope) deps.broadcastRecentWorkdirsChanged(path);
      },
    });
  };
}
