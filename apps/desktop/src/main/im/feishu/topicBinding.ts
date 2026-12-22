import { and, desc, eq, isNull } from 'drizzle-orm';
import { getCurrentDbClientSnapshot } from '../../localDb/client/current.js';
import { botSessionLinks, imBindings, sessions } from '../../localDb/schema.js';
import { feishuLaneFromRoute } from '../shared/imBotBindingRoute.js';

export async function readTopicBindingCreatedAt(sessionId: string, appId: string, lane: string): Promise<number | undefined> {
  const snapshot = getCurrentDbClientSnapshot();
  if (!snapshot) return;
  const [row] = await snapshot.client.drizzle.select({
    source: sessions.source,
    nativeAppId: sessions.feishuBotAppId,
    nativeLane: sessions.feishuOpenId,
    nativeCreatedAt: sessions.createdAt,
    attachedAt: imBindings.attachedAt,
    attachedAppId: imBindings.botContextId,
    attachedLane: imBindings.userId,
    companionRoute: botSessionLinks.routeKey,
    companionCreatedAt: botSessionLinks.createdAt,
  }).from(sessions)
    .leftJoin(imBindings, and(eq(imBindings.targetSessionId, sessions.id), eq(imBindings.channel, 'feishu')))
    .leftJoin(botSessionLinks, and(eq(botSessionLinks.sessionId, sessions.id), eq(botSessionLinks.role, 'channel'),
      isNull(botSessionLinks.archivedAt)))
    .where(and(eq(sessions.id, sessionId), eq(sessions.status, 'active')))
    .orderBy(desc(imBindings.attachedAt))
    .limit(1);
  if (snapshot !== getCurrentDbClientSnapshot() || !row) return;
  if (row.attachedAt !== null) {
    if (row.attachedAppId === appId && row.attachedLane === lane) return row.attachedAt;
    return;
  }
  if (row.source === 'bot' && row.companionRoute && feishuLaneFromRoute(appId, row.companionRoute) === lane)
    return row.companionCreatedAt ?? undefined;
  if (row.source === 'feishu' && row.nativeAppId === appId && row.nativeLane === lane) return row.nativeCreatedAt;
}
