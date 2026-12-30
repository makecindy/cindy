import { eq } from 'drizzle-orm';
import { getCurrentDbClientSnapshot } from '../../../desktop/src/main/localDb/client/current.js';
import { sessions } from '../../../desktop/src/main/localDb/schema.js';
import { markSessionTurnEndedDurable } from '../../../desktop/src/main/localDb/sessionActiveTurn.js';
import type { HostHeldTurnEndPorts } from '../agent/wave4/providerGroup/heldTurnEndCore.js';

export const HOST_HELD_TURN_MARKER_NOTES = {
  read: 'The marker is read from the sessions row on the database client that is current when the read starts. With no client, or no row, there is nothing to close.',
  write: 'The end is written through the same durable turn-end writer the queue uses, which checks the client again before and after the write and never moves the marker back.',
} as const;

export function hostHeldTurnMarkers(): Pick<HostHeldTurnEndPorts, 'readMarker' | 'markEnded'> {
  return {
    async readMarker(sessionId) {
      const client = getCurrentDbClientSnapshot();
      if (!client) return null;
      const [row] = await client.client.drizzle
        .select({ activeTurnStartedAt: sessions.activeTurnStartedAt, lastTurnEndedAt: sessions.lastTurnEndedAt })
        .from(sessions).where(eq(sessions.id, sessionId)).limit(1);
      return row ?? null;
    },
    markEnded: (sessionId, endedAt, assertCurrent) => markSessionTurnEndedDurable(sessionId, endedAt, assertCurrent),
  };
}
