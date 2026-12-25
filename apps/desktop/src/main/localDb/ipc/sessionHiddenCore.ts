import { and, eq, exists, inArray, isNotNull, isNull, ne, or } from 'drizzle-orm';
import type { DbClient } from '../client/DbClient.js';
import { getCurrentDbClientSnapshot, getDbClient } from '../client/current.js';
import { pluginTaskRequests, sessions } from '../schema.js';
import { noteSessionHidden } from '../sessionFlagRegistry.js';

export interface SetSessionHiddenInput {
  sessionId: string;
  hidden: boolean;
  db?: DbClient;
  assertCurrent?: () => void;
  now?: number;
  expectedPluginTask?: Pick<typeof pluginTaskRequests.$inferSelect, 'pluginId' | 'revision' | 'payload' | 'requestKey' | 'fingerprint' | 'targetId' | 'createdAt'>;
}

export function createSetSessionHidden(
  publish: (sessionId: string, hidden: boolean, time: string, status: string) => void,
) {
  return async function setSessionHidden(input: SetSessionHiddenInput): Promise<boolean> {
    const client = input.db ?? getDbClient();
    const now = input.now ?? Date.now();
    const expected = input.expectedPluginTask;
    const receipt = pluginTaskRequests;
    const stillOwned = expected && and(
      eq(sessions.source, 'plugin'),
      isNull(sessions.remoteHostId),
      or(isNull(sessions.orcaRole), eq(sessions.orcaRole, 'lead')),
      inArray(sessions.agentKind, ['cc', 'codex', 'pi', 'acp']),
      exists(client.drizzle.select({ id: receipt.id }).from(receipt).where(and(
        eq(receipt.id, input.sessionId),
        eq(receipt.pluginId, expected.pluginId),
        eq(receipt.operation, 'create'),
        eq(receipt.targetId, expected.targetId),
        eq(receipt.createdAt, expected.createdAt),
        eq(receipt.requestKey, expected.requestKey),
        eq(receipt.fingerprint, expected.fingerprint),
        eq(receipt.revision, expected.revision),
        eq(receipt.payload, expected.payload),
      ))),
    );
    input.assertCurrent?.();
    const updated = await client.drizzle
      .update(sessions)
      .set(input.hidden ? { hiddenAt: now } : { hiddenAt: null, updatedAt: now })
      .where(and(
        eq(sessions.id, input.sessionId),
        ne(sessions.status, 'deleted'),
        stillOwned,
        input.hidden ? isNull(sessions.hiddenAt) : isNotNull(sessions.hiddenAt),
      ))
      .returning({ id: sessions.id, status: sessions.status });
    if (!updated.length) return false;
    noteSessionHidden(input.sessionId, input.hidden, client);
    if (getCurrentDbClientSnapshot()?.client !== client) return true;
    const iso = new Date(now).toISOString();
    publish(input.sessionId, input.hidden, iso, updated[0]!.status);
    return true;
  };
}
