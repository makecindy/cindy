import { eq } from 'drizzle-orm';

import { getDbClient } from '../../localDb/client/current';
import {
  archiveBotChannelLanes,
  ensureBotChannelLaneSession,
  findBotChannelLaneSession,
} from '../../localDb/ipc/bots';
import { botProfiles, sessions } from '../../localDb/schema';
import { resolveBotCanonicalSession } from '../../maker-ipc/botCanonicalSessionRegistry';
import { broadcastSessionCreated, prepareBotSessionForImSend } from '../../maker-ipc/register';
import { ensureBotCanonicalSession } from '../../maker-ipc/botCanonicalSessionEnsure.js';
import type { ImCompanionRouteDeps, ImCompanionSessionResult } from './imBotBindingRoute';

async function readProfileStatus(botId: string): Promise<string | null> {
  const [row] = await getDbClient()
    .drizzle.select({ status: botProfiles.status })
    .from(botProfiles)
    .where(eq(botProfiles.id, botId))
    .limit(1);
  return row?.status ?? null;
}

async function isActiveSession(sessionId: string): Promise<boolean> {
  const [row] = await getDbClient()
    .drizzle.select({ status: sessions.status, source: sessions.source })
    .from(sessions)
    .where(eq(sessions.id, sessionId))
    .limit(1);
  return row?.status === 'active' && row.source === 'bot';
}

export function createImCompanionRouteDeps(ownerBotId: string | ((chatId?: string) => string | null)): ImCompanionRouteDeps {
  return {
    readBinding: (_contextId, chatId) => typeof ownerBotId === 'function' ? ownerBotId(chatId) : ownerBotId,

    async resolveSession({ botId, target, create }): Promise<ImCompanionSessionResult | null> {
      if (!create) {
        const status = await readProfileStatus(botId);
        if (status !== 'active') {
          return { ok: false, errorCode: 'BOT_UNAVAILABLE', message: `bot status ${status ?? 'missing'}` };
        }
        if (target.kind === 'canonical') {
          const registered = await resolveBotCanonicalSession(botId);
          if (registered.status !== 'resolved') return null;
          return (await isActiveSession(registered.sessionId))
            ? { ok: true, sessionId: registered.sessionId, created: false }
            : null;
        }
        const sessionId = await findBotChannelLaneSession(botId, target.routeKey);
        return sessionId ? { ok: true, sessionId, created: false } : null;
      }
      if (target.kind === 'canonical') {
        const ensured = await ensureBotCanonicalSession(botId, { onCreated: broadcastSessionCreated });
        return ensured.ok
          ? { ok: true, sessionId: ensured.sessionId, created: false }
          : { ok: false, errorCode: ensured.errorCode, message: ensured.message };
      }
      const lane = await ensureBotChannelLaneSession({
        botId,
        routeKey: target.routeKey,
        title: target.title,
      });
      return lane.ok
        ? { ok: true, sessionId: lane.sessionId, created: lane.created }
        : { ok: false, errorCode: lane.errorCode, message: lane.message };
    },

    archiveLane: (routeKey, botId) => archiveBotChannelLanes({ routeKey, botId }),

    prepareSend: (sessionId, signal) => prepareBotSessionForImSend(sessionId, signal),
  };
}
