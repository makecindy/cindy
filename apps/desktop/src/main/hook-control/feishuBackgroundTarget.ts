import path from 'node:path';
import { and, eq, isNull } from 'drizzle-orm';
import { isAppSessionBoundaryPending } from '../appSessionState.js';
import { isCompanionShadowed } from '../companion-cloud/homes.js';
import { projectOutboundImText } from '../im/shared/outboundRichAnswer.js';
import { getCurrentDbClientSnapshot } from '../localDb/client/current.js';
import { botProfiles, botSessionLinks, imBindings, sessions } from '../localDb/schema.js';
import type { OfficialFeishuBackgroundTarget } from './backgroundResults.js';
import { scheduledOfficialChannel } from './taskCards.js';

async function readActiveOfficialFeishuRow(
  owner: NonNullable<ReturnType<typeof getCurrentDbClientSnapshot>>,
  sessionId: string,
) {
  const rows = await owner.client.drizzle.select({
    dir: sessions.workingDir,
    status: sessions.status,
    botId: botSessionLinks.botId,
    routeKey: botSessionLinks.routeKey,
    linkedAt: botSessionLinks.createdAt,
    profile: botProfiles.status,
    personal: imBindings.botContextId,
  }).from(sessions)
    .leftJoin(botSessionLinks, and(eq(botSessionLinks.sessionId, sessions.id), isNull(botSessionLinks.archivedAt)))
    .leftJoin(botProfiles, eq(botProfiles.id, botSessionLinks.botId))
    .leftJoin(imBindings, and(eq(imBindings.targetSessionId, sessions.id), eq(imBindings.channel, 'feishu')))
    .where(eq(sessions.id, sessionId)).limit(2);
  if (owner !== getCurrentDbClientSnapshot() || isAppSessionBoundaryPending()) return null;
  if (rows.length !== 1) return null;
  const row = rows[0]!;
  if (!row.dir || row.status !== 'active' || row.personal) return null;
  if (row.botId && (row.profile !== 'active' || isCompanionShadowed(row.botId))) return null;
  return row;
}

export async function resolveOfficialFeishuBackgroundTarget(
  connectionId: string,
  externalKey: string,
  sessionId: string,
  workingDir: string,
): Promise<OfficialFeishuBackgroundTarget | null> {
  const owner = getCurrentDbClientSnapshot();
  if (!owner || isAppSessionBoundaryPending()) return null;
  const row = await readActiveOfficialFeishuRow(owner, sessionId);
  if (!row || path.resolve(row.dir!) !== path.resolve(workingDir)) return null;
  const channel = scheduledOfficialChannel(
    sessionId,
    row.dir!,
    row.botId ? { botId: row.botId, routeKey: row.routeKey } : undefined,
  );
  if (!channel || channel.connectionId !== connectionId || channel.route.conversation !== externalKey) return null;
  try {
    channel.assertCurrent();
  } catch {
    return null;
  }
  const verifyCurrent = async () => {
    if (owner !== getCurrentDbClientSnapshot() || isAppSessionBoundaryPending()) {
      throw new Error('CARD_ACCOUNT_CHANGED');
    }
    const current = await readActiveOfficialFeishuRow(owner, sessionId);
    if (
      !current ||
      current.dir !== row.dir ||
      current.botId !== row.botId ||
      current.routeKey !== row.routeKey ||
      current.linkedAt !== row.linkedAt
    ) {
      throw new Error('CARD_ROUTE_CHANGED');
    }
    channel.assertCurrent();
  };
  return {
    async send(text: string, idempotencyKey: string) {
      const projected = projectOutboundImText(text, { final: true, hideLocalImages: true }).trim();
      if (!projected) return;
      await channel.sendText(projected, idempotencyKey, verifyCurrent);
    },
  };
}
