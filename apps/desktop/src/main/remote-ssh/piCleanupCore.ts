import type { RemoteHost } from '@cindy/maker-remote-ssh';
import type * as rpc from '../maker-host/piManagerRpcCore.js';

const PI_MANAGER_IDLE_TIMEOUT_MS = 1_800_000;

export async function cleanupPiDaemons(host: Pick<RemoteHost, 'id' | 'exec' | 'execStream'>,
  log: Parameters<typeof rpc.piManagerList>[1], activeSessions: () => readonly { id: string; agentKind?: string }[],
  { piManagerList, piManagerKill }: Pick<typeof rpc, 'piManagerList' | 'piManagerKill'>): Promise<void> {
  try {
    const list = await piManagerList(host, log);
    const activePiIds = new Set(
      activeSessions()
        .filter((s) => s.agentKind === 'pi')
        .map((s) => s.id),
    );
    for (const session of list.sessions) {
      if (activePiIds.has(session.sessionId)) continue;
      if (session.isAttached) {
        log.debug('cleanup skips attached session (in use by another window)', {
          hostId: host.id,
          sessionId: session.sessionId,
        });
        continue;
      }
      if (typeof session.ageMs !== 'number' || !Number.isFinite(session.ageMs)) {
        log.debug('cleanup skips session with unknown age (idle timeout will reclaim)', {
          hostId: host.id,
          sessionId: session.sessionId,
        });
        continue;
      }
      if (session.ageMs < 30_000) {
        log.debug('cleanup skips young session (may still be registering)', {
          hostId: host.id,
          sessionId: session.sessionId,
          ageMs: session.ageMs,
        });
        continue;
      }
      if (
        typeof session.lastActivityMs === 'number'
        && Number.isFinite(session.lastActivityMs)
        && session.lastActivityMs < PI_MANAGER_IDLE_TIMEOUT_MS
      ) {
        log.debug('cleanup skips recently-active session (daemon child still running)', {
          hostId: host.id,
          sessionId: session.sessionId,
          lastActivityMs: session.lastActivityMs,
        });
        continue;
      }
      try {
        await piManagerKill(host, log, session.sessionId);
      } catch (err) {
        log.warn('cleanup pi-manager session kill failed (idle timeout will reclaim)', {
          hostId: host.id,
          sessionId: session.sessionId,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  } catch (err) {
    log.warn('pi-manager cleanup unavailable (idle timeout will reclaim)', {
      hostId: host.id,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}
