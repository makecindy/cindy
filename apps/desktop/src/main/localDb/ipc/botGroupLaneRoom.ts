import { eq } from 'drizzle-orm';
import type { getDbClient } from '../client/current.js';
import { botGroupMembers, botGroups } from '../schema.js';

/** Only local lane metadata is written. Chat Server owns the members and messages. */
export async function ensureBotGroupLaneRoom(
  client: ReturnType<typeof getDbClient>,
  room: { id: string; name: string },
  localBotIds: () => string[],
  assertCurrent: () => void,
): Promise<void> {
  const [localRow] = await client.drizzle.select({ id: botGroups.id }).from(botGroups).where(eq(botGroups.id, room.id)).limit(1);
  const botIds = localBotIds();
  assertCurrent();
  if (!localRow) await client.tx('botGroups.create', { groupId: room.id, name: room.name, botIds, origin: 'chat-server', now: Date.now() });
}

export function joinBotGroupLaneRoom(client: ReturnType<typeof getDbClient>, groupId: string, botId: string) {
  return client.drizzle.insert(botGroupMembers).values({
    groupId, botId, position: 0, lastSeenSequence: 0, joinedAt: Date.now(),
  }).onConflictDoNothing();
}
